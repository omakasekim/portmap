import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { listWorktrees, measureBloat } from '../src/cli/localGitAndDisk.ts';
import { maskSecretValue } from '../src/core/envParser.ts';
import { buildTopologySnapshot, exportSanitizedEnvExample, type DiscoveredFile } from '../src/core/scanner.ts';
import { buildWorktreeCommands, parseGitWorktreePorcelain } from '../src/core/worktreeAndBloat.ts';
import * as sockets from '../src/cli/sockets.ts';

const file = (relativePath: string, content: string): DiscoveredFile => ({
  relativePath,
  serviceHint: relativePath.split('/')[0],
  kind: /compose/.test(relativePath) ? 'compose' : 'env',
  content,
});
const scan = (...files: DiscoveredFile[]) => buildTopologySnapshot({ scanDir: '/x', isDemo: false, sockets: [], containers: [], files });
const entry = (snap: ReturnType<typeof scan>, key: string) => snap.envVars.find((e) => e.key === key)!;

const root = mkdtempSync(join(tmpdir(), 'portmap-rm-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe', encoding: 'utf8' });

function repoWithWorktrees(name: string) {
  const repo = join(root, name);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), '.env\nnode_modules\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', '1');
  return repo;
}

describe('what removing a worktree takes with it', () => {
  it('names an ignored .env that git deletes without asking, but not node_modules', async () => {
    const repo = repoWithWorktrees('ignored');
    const wt = join(root, 'ignored-wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt);
    writeFileSync(join(wt, '.env'), 'ONLY_HERE=1\n');
    mkdirSync(join(wt, 'node_modules'));
    writeFileSync(join(wt, 'node_modules', 'a.js'), '');
    const found = (await listWorktrees(repo))![1];
    expect(found).toMatchObject({ dirtyFiles: [], ignoredFiles: ['.env'], status: 'clean' });
    const { remove, removeLabel } = buildWorktreeCommands(found);
    expect(removeLabel).toContain('DELETE 1 ignored item(s) that git does not warn about (.env)');
    // Git does just that.
    execFileSync('bash', ['-c', remove], { cwd: repo, stdio: 'pipe' });
    expect(existsSync(wt)).toBe(false);
  });
  it('counts commits of a detached HEAD that no branch holds', async () => {
    const repo = repoWithWorktrees('loose');
    const wt = join(root, 'loose-wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt);
    expect((await listWorktrees(repo))![1].looseCommits).toBe(0);
    git(wt, 'commit', '-q', '--allow-empty', '-m', 'only here');
    git(wt, 'commit', '-q', '--allow-empty', '-m', 'and this');
    const found = (await listWorktrees(repo))![1];
    expect(found.looseCommits).toBe(2);
    expect(buildWorktreeCommands(found).removeLabel).toContain('DELETE 2 commit(s) that are on no branch');
    git(repo, 'branch', 'kept', git(wt, 'rev-parse', 'HEAD').trim());
    expect((await listWorktrees(repo))![1].looseCommits).toBe(0);
  });
  it('sees new files although the user told git status not to list them', async () => {
    const repo = repoWithWorktrees('quiet');
    git(repo, 'config', 'status.showUntrackedFiles', 'no');
    writeFileSync(join(repo, 'new.ts'), '');
    expect((await listWorktrees(repo))![0]).toMatchObject({ dirtyFiles: ['new.ts'], status: 'dirty' });
  });
  it('says what it does not know about a pasted list, and that a locked worktree stays', () => {
    const [, wt] = parseGitWorktreePorcelain('worktree /a\nHEAD 1234567\nbranch refs/heads/main\n\nworktree /b\nHEAD 1234567\nbranch refs/heads/x\nlocked\n');
    const { removeLabel } = buildWorktreeCommands(wt);
    expect(removeLabel).toContain('deletes ignored files such as .env without asking');
    expect(removeLabel).toContain('git worktree unlock');
  });
});

describe('disk use', () => {
  it('counts files that Cargo links twice inside target, once', async () => {
    const dir = join(root, 'cargo');
    mkdirSync(join(dir, 'target', 'debug', 'deps'), { recursive: true });
    writeFileSync(join(dir, 'Cargo.toml'), '');
    writeFileSync(join(dir, 'target', 'debug', 'deps', 'app-1a2b'), Buffer.alloc(3 * 1024 * 1024, 1));
    linkSync(join(dir, 'target', 'debug', 'deps', 'app-1a2b'), join(dir, 'target', 'debug', 'app'));
    expect((await measureBloat(dir, false)).map((i) => i.sizeMb)).toEqual([3]);
    // A third link outside keeps the space taken.
    linkSync(join(dir, 'target', 'debug', 'app'), join(dir, 'installed'));
    expect(await measureBloat(dir, false)).toEqual([]);
  });
});

describe('UDP ports', () => {
  it.each(['"8125:8125/udp"', '{ target: 8125, published: "8125", protocol: udp }'])('%s is no dead TCP target', (port) => {
    const snap = scan(
      file('shop/compose.yaml', `services:\n  statsd:\n    image: statsd\n    ports: [${port}]\n  api:\n    image: api\n`),
      file('api/.env', 'STATSD_ADDR=localhost:8125\n'),
    );
    expect(snap.deadTargets).toEqual([]);
    expect(snap.edges.map((e) => [e.envKey, e.dead, snap.nodes.find((n) => n.id === e.target)!.name])).toEqual([['STATSD_ADDR', false, 'statsd']]);
  });
  it('a port published for both stays a TCP target', () => {
    const snap = scan(file('dns/compose.yaml', 'services:\n  dns:\n    ports: ["5353:53/udp", "5353:53/tcp"]\n'), file('api/.env', 'DNS=localhost:5353\n'));
    expect(snap.deadTargets).toEqual([5353]);
  });
  it('reads only the TCP ports of docker ps', () => {
    expect(sockets.parseDockerPorts('0.0.0.0:53->53/udp, [::]:53->53/udp, 0.0.0.0:8000-8002->9000-9002/tcp, 443/tcp, :::8443->443/tcp')).toEqual([8000, 8001, 8002, 8443]);
  });
});

describe('variables inside values', () => {
  it('finds the port of a URL that names it with a variable', () => {
    const snap = scan(
      file('api/.env', 'API_PORT=4100\nBASE=http://localhost:${API_PORT}\nAPI_URL="$BASE/v1"\nRAW=\'http://localhost:${API_PORT}\'\nESC="http://localhost:\\${API_PORT}"\n'),
      file('api/.env.local', 'LOCAL_URL=http://127.0.0.1:${API_PORT:-1}/x\nOTHER=http://localhost:${NOT_SET:-4200}\n'),
    );
    expect(Object.fromEntries(snap.envVars.map((e) => [e.key, e.referencedPorts]))).toEqual({
      API_PORT: [4100], BASE: [4100], API_URL: [4100], RAW: [], ESC: [], LOCAL_URL: [4100], OTHER: [4200],
    });
    expect(entry(snap, 'API_URL').maskedValue).toBe('$BASE/v1');
  });
  it('reads a default that holds another variable, as Compose does', () => {
    const yaml = (v: string) => `services:\n  a:\n    environment:\n      X: "${v}"\n`;
    const value = (v: string, env = '') => entry(scan(file('a/.env', env), file('a/compose.yaml', yaml(v))), 'X').maskedValue;
    expect(value('${A:-${B:-deep}}')).toBe('deep');
    expect(value('${A:-${B:-deep}}', 'B=two')).toBe('two');
    expect(value('${A:-x${B}y}/$$HOME/${A+set}', 'B=1')).toBe('x1y/$HOME/');
    expect(value('${A:?must be set}', 'A=ok')).toBe('ok');
    expect(value('${not closed')).toBe('${not closed');
  });
  it('never shows a secret that a variable brings under a harmless name', () => {
    const snap = scan(
      file('a/.env', 'DB_PASSWORD=hunter2hunter2\nALIAS=${DB_PASSWORD}\nHOST=db.internal\n'),
      file('a/compose.yaml', 'services:\n  a:\n    environment:\n      PGX: ${DB_PASSWORD}\n      INDIRECT: "x-${ALIAS}"\n      DEFAULTED: ${NOPE:-${DB_PASSWORD}}\n      H: ${HOST}\n'),
    );
    expect(JSON.stringify(snap)).not.toContain('hunter2');
    expect(exportSanitizedEnvExample(snap.envVars)).not.toContain('hunter2');
    expect(entry(snap, 'PGX')).toMatchObject({ isSecret: true, maskedValue: '${DB_PASSWORD}' });
    expect(entry(snap, 'H')).toMatchObject({ isSecret: false, maskedValue: 'db.internal' });
  });
  it('stays fast and small when variables repeat each other', () => {
    const lines = ['V0=aaaaaaaaaa', ...Array.from({ length: 60 }, (_, i) => `V${i + 1}=${`\${V${i}}`.repeat(10)}`), `OPEN=${'${'.repeat(200_000)}`];
    const start = Date.now();
    scan(file('a/.env', lines.join('\n')), file('a/compose.yaml', 'services:\n  a:\n    environment: { X: "${V60}" }\n'));
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe('more secrets are recognised', () => {
  it.each([
    ['PGPASS', 'correcthorse'],
    ['DB_PW', 'correcthorse'],
    ['AWS_CREDS', 'correcthorse'],
    ['MNEMONIC', 'correct horse battery'],
    ['X', `hf_${'aB3'.repeat(10)}`],
    ['X', `SG.${'aB3'.repeat(7)}.${'aB3'.repeat(14)}`],
    ['X', `shpat_${'0a1b'.repeat(8)}`],
    ['X', `dop_v1_${'0a1b'.repeat(16)}`],
    ['STORAGE', `DefaultEndpointsProtocol=https;AccountName=x;AccountKey=${'aB3'.repeat(8)}==;EndpointSuffix=core`],
  ])('%s', (key, value) => {
    const r = maskSecretValue(key, value);
    expect(r.isSecret).toBe(true);
    expect(r.masked).not.toMatch(/correcthorse|battery|aB3aB3aB3|0a1b0a1b/);
  });
  it.each([['BYPASS', 'true'], ['COMPASS', 'north'], ['RANDOM_SEED', '42'], ['PASSENGERS', '4']])('%s is not one', (key, value) => {
    expect(maskSecretValue(key, value)).toEqual({ masked: value, isSecret: false });
  });
});
