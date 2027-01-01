export interface WorktreeEntry {
  id: string;
  path: string;
  branch: string;
  headSha: string;
  isMain: boolean;
  /** The following are undefined when they are not known; `git worktree list` does not contain them. */
  ahead?: number;
  behind?: number;
  dirtyFiles?: string[];
  /** Ignored files and folders that no tool writes again, such as ".env": git deletes them without asking. */
  ignoredFiles?: string[];
  /** Commits of a detached HEAD that no branch, tag or remote branch holds. */
  looseCommits?: number;
  linkedPort?: number;
  lastActiveHours?: number;
  locked?: boolean;
  status: 'active' | 'clean' | 'dirty' | 'stale' | 'detached' | 'bare';
}

export function parseGitWorktreePorcelain(raw: string): WorktreeEntry[] {
  const blocks = raw.replace(/\r\n/g, '\n').split(/\n{2,}/).map((b) => b.replace(/^\n+/, '')).filter((b) => b.startsWith('worktree '));
  return blocks.map((block, idx) => {
    const entry: WorktreeEntry = { id: `wt_${idx}`, path: '', branch: '(unknown)', headSha: '', isMain: idx === 0, status: 'active' };
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) entry.path = line.slice(9);
      else if (line.startsWith('HEAD ')) entry.headSha = line.slice(5, 12);
      else if (line.startsWith('branch ')) entry.branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'detached') Object.assign(entry, { branch: '(detached HEAD)', status: 'detached' });
      else if (line === 'bare') Object.assign(entry, { branch: '(bare repository)', status: 'bare' });
      else if (/^locked( |$)/.test(line)) entry.locked = true;
      else if (/^prunable( |$)/.test(line)) entry.status = 'stale';
    }
    return entry;
  });
}

export const DEMO_WORKTREES: WorktreeEntry[] = [
  {
    id: 'wt_main',
    path: './workspace/main',
    branch: 'main',
    headSha: '9a4f12e',
    isMain: true,
    ahead: 0,
    behind: 0,
    dirtyFiles: [],
    ignoredFiles: [],
    linkedPort: 3000,
    lastActiveHours: 0.2,
    status: 'active',
  },
  {
    id: 'wt_auth',
    path: './workspace/wt-keyring-auth',
    branch: 'feat/keyring-rotation',
    headSha: '4c82bd1',
    isMain: false,
    ahead: 4,
    behind: 1,
    dirtyFiles: ['src/auth/verifyToken.ts', 'tests/auth.spec.ts'],
    ignoredFiles: ['.env.local'],
    linkedPort: 3001,
    lastActiveHours: 1.5,
    status: 'dirty',
  },
  {
    id: 'wt_perf',
    path: './workspace/wt-sql-index',
    branch: 'perf/invoice-index',
    headSha: 'e1209fa',
    isMain: false,
    ahead: 2,
    behind: 0,
    dirtyFiles: [],
    ignoredFiles: [],
    linkedPort: 8081,
    lastActiveHours: 6,
    status: 'active',
  },
  {
    id: 'wt_stale',
    path: './workspace/wt-legacy-spike',
    branch: 'spike/old-graphql',
    headSha: '71bd009',
    isMain: false,
    ahead: 1,
    behind: 19,
    dirtyFiles: ['schema.graphql'],
    ignoredFiles: [],
    lastActiveHours: 184,
    status: 'stale',
  },
];

/** POSIX single-quoting: the result is always one literal shell word. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Quotes a path that git would otherwise read as an option. */
const pathArg = (p: string) => shellQuote(p.startsWith('-') ? `./${p}` : p);

/** What `git worktree remove` takes with it. Git itself refuses for changed files only, and says nothing about the rest. */
function removeLabel(wt: WorktreeEntry): string {
  const some = (list: string[]) => `${list.slice(0, 3).join(', ')}${list.length > 3 ? ', …' : ''}`;
  const lost: string[] = [];
  if (wt.dirtyFiles?.length) lost.push(`its ${wt.dirtyFiles.length} uncommitted file(s)`);
  if (wt.ignoredFiles?.length) lost.push(`${wt.ignoredFiles.length} ignored item(s) that git does not warn about (${some(wt.ignoredFiles)})`);
  if (wt.looseCommits) lost.push(`${wt.looseCommits} commit(s) that are on no branch`);
  const locked = wt.locked ? ' It is locked: git refuses until you run git worktree unlock.' : '';
  if (lost.length > 0) return `Remove the worktree and DELETE ${lost.join(' and ')}.${locked}`;
  const known = wt.dirtyFiles !== undefined && wt.ignoredFiles !== undefined;
  return `Remove the worktree (git refuses if it has changes${known ? '' : ', but deletes ignored files such as .env without asking'}).${locked}`;
}

/**
 * `remove` carries --force only when uncommitted files are known to exist, because
 * git refuses otherwise. It then deletes them, and ignored files in any case:
 * `removeLabel` says what is lost and belongs next to the command.
 */
export function buildWorktreeCommands(
  wt: WorktreeEntry,
  base = 'main',
): { sync: string; remove: string; removeLabel: string; prune: string; discards: number } {
  const dir = pathArg(wt.path);
  const target = /^[\w./-]+$/.test(base) && !base.startsWith('-') ? base : 'HEAD';
  const discards = wt.dirtyFiles?.length ?? 0;
  return {
    sync: `git -C ${dir} fetch origin && git -C ${dir} rebase origin/${target}`,
    remove: `git worktree remove ${discards > 0 ? '--force ' : ''}${dir}`,
    removeLabel: removeLabel(wt),
    prune: 'git worktree prune --verbose',
    discards,
  };
}

export interface BloatEntry {
  id: string;
  name: string;
  kind: 'docker-layer' | 'build-cache' | 'package-store';
  sizeMb: number;
  reclaimableMb: number;
  instruction?: string;
  cached?: boolean;
  safeCleanupCmd: string;
  /** safeCleanupCmd is advice to follow by hand, not a shell command. */
  manual?: boolean;
  hint: string;
}

export const DEMO_BLOAT_ITEMS: BloatEntry[] = [
  {
    id: 'b1',
    name: 'RUN npm install (unpruned devDependencies)',
    kind: 'docker-layer',
    sizeMb: 486,
    reclaimableMb: 310,
    instruction: 'RUN npm install && npm run build',
    cached: false,
    safeCleanupCmd: 'Use multi-stage Dockerfile + npm ci --omit=dev in runtime stage',
    manual: true,
    hint: 'Copy only dist/ + production node_modules into final slim image.',
  },
  {
    id: 'b2',
    name: 'Rust cargo target/debug artifacts',
    kind: 'build-cache',
    sizeMb: 3420,
    reclaimableMb: 2890,
    safeCleanupCmd: 'cargo clean --profile dev',
    hint: 'Incremental debug symbols accumulate across feature branches.',
  },
  {
    id: 'b3',
    name: 'Docker BuildKit cache & dangling images',
    kind: 'docker-layer',
    sizeMb: 2180,
    reclaimableMb: 1940,
    instruction: 'BUILDKIT_CACHE_MOUNT',
    cached: true,
    safeCleanupCmd: 'docker builder prune -f --filter "until=168h" && docker image prune -f',
    hint: 'Prune build layers older than 7 days while keeping recent base layers warm.',
  },
  {
    id: 'b4',
    name: 'node_modules + .next/cache across worktrees',
    kind: 'package-store',
    sizeMb: 1640,
    reclaimableMb: 1120,
    safeCleanupCmd: 'pnpm store prune && rm -rf .next/cache',
    hint: 'Switch duplicate worktrees to pnpm content-addressable store hardlinks.',
  },
  {
    id: 'b5',
    name: 'RUN apt-get install build-essential python3',
    kind: 'docker-layer',
    sizeMb: 312,
    reclaimableMb: 265,
    instruction: 'RUN apt-get update && apt-get install -y build-essential',
    cached: true,
    safeCleanupCmd: 'Append && rm -rf /var/lib/apt/lists/* and move compilers to builder stage',
    manual: true,
    hint: 'C/C++ toolchains should never ship in the final production container.',
  },
  {
    id: 'b6',
    name: 'Python ~/.cache/uv & pip wheels',
    kind: 'package-store',
    sizeMb: 740,
    reclaimableMb: 520,
    safeCleanupCmd: 'uv cache prune && pip cache purge',
    hint: 'Safe to prune stale wheels; active virtualenvs stay intact.',
  },
];

export function summarizeBloat(items: BloatEntry[]) {
  const totalMb = items.reduce((a, b) => a + b.sizeMb, 0);
  const reclaimableMb = items.reduce((a, b) => a + b.reclaimableMb, 0);
  return {
    totalMb,
    reclaimableMb,
    reclaimPct: totalMb > 0 ? Math.round((reclaimableMb / totalMb) * 100) : 0,
  };
}

export function buildNewWorktreeCmd(branch: string, dirPath: string, base = 'main'): string {
  // git check-ref-format: no part may start with '.' or end with '.lock', no '..', no trailing '.'.
  const safeBranch =
    branch
      .trim()
      .replace(/[^a-zA-Z0-9/_.-]/g, '-')
      .replace(/\.{2,}/g, '-')
      .split('/')
      .map((part) => part.replace(/^[.-]+/, '').replace(/(?:\.lock|\.)+$/, ''))
      .filter(Boolean)
      .join('/') || 'feat/new-branch';
  const safeDir = dirPath.trim() || `../wt-${safeBranch.split('/').pop()}`;
  const from = /^[\w./-]+$/.test(base) && !base.startsWith('-') ? base : 'HEAD';
  return `git worktree add -b ${safeBranch} ${pathArg(safeDir)} ${from}`;
}

export function buildBatchCleanupScript(items: BloatEntry[]): string {
  if (items.length === 0) return '# Select one or more bloat entries to generate a cleanup script.';
  const lines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `# portmap cleanup plan — est. ${(items.reduce((a, b) => a + b.reclaimableMb, 0) / 1024).toFixed(2)} GB reclaimable`,
    '',
    ...items.flatMap((it) => [
      `# ${it.name.replace(/[\r\n]+/g, ' ')} (~${it.reclaimableMb} MB)`,
      it.manual ? `# MANUAL: ${it.safeCleanupCmd}` : it.safeCleanupCmd,
      '',
    ]),
  ];
  return lines.join('\n');
}
