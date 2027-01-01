import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readdir, stat } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { parseGitWorktreePorcelain, shellQuote, type BloatEntry, type WorktreeEntry } from '../core/worktreeAndBloat.ts';

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await run('git', ['--no-optional-locks', '-C', cwd, ...args], { timeout: 8000, maxBuffer: 32 * 1024 * 1024 })).stdout;

const STALE_HOURS = 24 * 30;
// Ignored paths that a tool or the system writes again. Everything else that is ignored may exist only here.
const WRITTEN_AGAIN_RE =
  /(?:^|\/)(?:node_modules|target|\.next|\.turbo|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.venv|venv|\.gradle|\.DS_Store|Thumbs\.db|[^/]+\.pyc)\/?$/;

/** The real worktrees of the repository around `dir`, or null when there is none. */
export async function listWorktrees(dir: string): Promise<WorktreeEntry[] | null> {
  let list: WorktreeEntry[];
  try {
    list = parseGitWorktreePorcelain(await git(dir, 'worktree', 'list', '--porcelain'));
  } catch {
    return null;
  }
  const mainHead = list[0]?.headSha;
  const base = list[0] && !list[0].branch.startsWith('(') ? `refs/heads/${list[0].branch}` : mainHead;
  await Promise.all(
    list.map(async (wt) => {
      if (wt.status === 'bare' || !existsSync(wt.path)) return;
      try {
        // -z keeps names with spaces and non-ASCII letters unquoted; a rename is followed by its old name.
        // The user's own status.showUntrackedFiles=no would hide new files, so the mode is given.
        const parts = (await git(wt.path, 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored')).split('\0');
        wt.dirtyFiles = [];
        wt.ignoredFiles = [];
        for (let i = 0; i < parts.length; i++) {
          if (!parts[i]) continue;
          if (parts[i].startsWith('!! ')) {
            if (!WRITTEN_AGAIN_RE.test(parts[i].slice(3))) wt.ignoredFiles.push(parts[i].slice(3));
            continue;
          }
          wt.dirtyFiles.push(parts[i].slice(3));
          if (/^[RC]|^.[RC]/.test(parts[i])) i++;
        }
      } catch {
        /* stays unknown */
      }
      try {
        const [behind, ahead] = (await git(wt.path, 'rev-list', '--left-right', '--count', `${base}...HEAD`)).trim().split(/\s+/).map(Number);
        Object.assign(wt, { ahead, behind });
      } catch {
        /* no common history or no commit yet */
      }
      try {
        const seconds = Number((await git(wt.path, 'log', '-1', '--format=%ct')).trim());
        wt.lastActiveHours = Math.max(0, Math.round((Date.now() / 1000 - seconds) / 360) / 10);
      } catch {
        /* no commit yet */
      }
      if (wt.status === 'detached' && !wt.isMain) {
        try {
          wt.looseCommits = Number((await git(wt.path, 'rev-list', '--count', 'HEAD', '--not', '--branches', '--tags', '--remotes')).trim());
        } catch {
          /* no commit yet */
        }
      }
      if (wt.status === 'active') {
        if (wt.dirtyFiles?.length) wt.status = 'dirty';
        else if (!wt.isMain && (wt.lastActiveHours ?? 0) > STALE_HOURS) wt.status = 'stale';
        else if (wt.dirtyFiles) wt.status = 'clean';
      }
    }),
  );
  return list;
}

// Folders that a tool writes again, with the file that proves whose they are.
const REBUILDABLE: Record<string, { proof: string[]; kind: BloatEntry['kind']; hint: string }> = {
  node_modules: {
    proof: ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'npm-shrinkwrap.json'],
    kind: 'package-store',
    hint: 'Comes back with a package install from the lock file next to it.',
  },
  target: { proof: ['Cargo.toml', 'pom.xml'], kind: 'build-cache', hint: 'Build output. The next build starts from zero.' },
  '.next': { proof: ['package.json'], kind: 'build-cache', hint: 'Next.js output and cache. Comes back with the next build.' },
  '.turbo': { proof: ['package.json', 'turbo.json'], kind: 'build-cache', hint: 'Turborepo cache.' },
  __pycache__: { proof: [], kind: 'build-cache', hint: 'Compiled Python files. Python writes them again.' },
  '.pytest_cache': { proof: [], kind: 'build-cache', hint: 'pytest cache.' },
};
const MAX_DEPTH = 4;
const MAX_FILES = 400_000;

async function folderBytes(dir: string, budget: { files: number }): Promise<number> {
  let bytes = 0;
  // Hard links: Cargo links files twice inside target/, which are freed once all links are inside;
  // files that pnpm shares with its store keep a link outside and free nothing.
  const linked = new Map<string, { missing: number; size: number }>();
  const open = [dir];
  while (open.length > 0 && budget.files > 0) {
    const cur = open.pop()!;
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isDirectory()) open.push(full);
      else if (e.isFile() && budget.files-- > 0) {
        try {
          const st = await lstat(full);
          const size = st.blocks !== undefined ? st.blocks * 512 : st.size;
          if (st.nlink <= 1) bytes += size;
          else {
            const id = `${st.dev}:${st.ino}`;
            const seen = linked.get(id) ?? { missing: st.nlink, size };
            seen.missing--;
            linked.set(id, seen);
          }
        } catch {
          /* vanished */
        }
      }
    }
  }
  for (const { missing, size } of linked.values()) if (missing <= 0) bytes += size;
  return bytes;
}

/** Measures rebuildable folders under `root` and, if asked, Docker's own disk report. */
export async function measureBloat(root: string, withDocker = true): Promise<BloatEntry[]> {
  const items: BloatEntry[] = [];
  const budget = { files: MAX_FILES };
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = join(dir, e.name);
      const rule = Object.hasOwn(REBUILDABLE, e.name) ? REBUILDABLE[e.name] : undefined;
      if (rule) {
        if (rule.proof.length > 0 && !rule.proof.some((f) => existsSync(join(dirname(full), f)))) continue;
        const mb = Math.round(((await folderBytes(full, budget)) / 1048576) * 10) / 10;
        if (mb < 1) continue;
        items.push({ id: full, name: relative(root, full), kind: rule.kind, sizeMb: mb, reclaimableMb: mb, safeCleanupCmd: `rm -rf ${shellQuote(full)}`, hint: rule.hint });
      } else if (depth < MAX_DEPTH && !e.name.startsWith('.')) await walk(full, depth + 1);
    }
  };
  if ((await stat(root)).isDirectory()) await walk(root, 0);
  if (withDocker) items.push(...(await dockerUsage()));
  return items.sort((a, b) => b.sizeMb - a.sizeMb);
}

/** Docker prints decimal units: "1.94GB", "512kB (40%)". */
export function dockerSizeToMb(text: string): number {
  const m = /^([\d.]+)\s*([kKMGT]?)B/.exec(text.trim());
  if (!m) return 0;
  const bytes = Number(m[1]) * ({ '': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12 }[m[2]] ?? 1);
  return Math.round((bytes / 1048576) * 10) / 10;
}

async function dockerUsage(): Promise<BloatEntry[]> {
  const known: Record<string, { cmd: string; hint: string }> = {
    Images: { cmd: 'docker image prune -f', hint: 'Removes untagged images only. The reclaimable figure also counts tagged images that no container uses.' },
    'Build Cache': { cmd: 'docker builder prune -f --filter "until=168h"', hint: 'Removes build cache that was not used for 7 days, so it can free less than the figure.' },
  };
  try {
    const { stdout } = await run('docker', ['system', 'df', '--format', '{{json .}}'], { timeout: 8000 });
    return stdout.split('\n').filter((l) => l.trim()).flatMap((l) => {
      const row = JSON.parse(l) as { Type?: string; Size?: string; Reclaimable?: string };
      const k = known[row.Type ?? ''];
      const sizeMb = dockerSizeToMb(row.Size ?? '');
      if (!k || sizeMb < 1) return [];
      return [{ id: `docker:${row.Type}`, name: `Docker: ${row.Type}`, kind: 'docker-layer' as const, sizeMb, reclaimableMb: dockerSizeToMb(row.Reclaimable ?? ''), safeCleanupCmd: k.cmd, hint: k.hint }];
    });
  } catch {
    return [];
  }
}
