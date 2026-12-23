import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractLocalPorts, maskSecretValue, parseDockerCompose, parseEnvContent } from '../src/core/envParser.ts';
import { buildTopologySnapshot, buildDemoPreset, exportSanitizedEnvExample, snapshotToSvg, suggestNextFreePort, type ListeningSocket } from '../src/core/scanner.ts';
import { buildNewWorktreeCmd, buildWorktreeCommands, parseGitWorktreePorcelain } from '../src/core/worktreeAndBloat.ts';
import { parseLsof, parsePs, parseSs } from '../src/cli/sockets.ts';
import { scanLocalEnvFiles } from '../src/cli/localFiles.ts';
import { listWorktrees, measureBloat } from '../src/cli/localGitAndDisk.ts';

const sock = (pid: number, port: number, address: string, command = 'node'): ListeningSocket => ({ pid, port, address, command, cpuPct: 0, memMb: 0 });
const snap = (sockets: ListeningSocket[], files: Parameters<typeof buildTopologySnapshot>[0]['files'] = [], extra = {}) =>
  buildTopologySnapshot({ scanDir: '/x', isDemo: false, sockets, containers: [], files, ...extra });
const env = (serviceHint: string, content: string) => ({ relativePath: `${serviceHint}/.env`, serviceHint, kind: 'env' as const, content });

describe('secrets never reach the screen', () => {
  it('reads a quoted multi-line private key as one masked value', () => {
    const body = 'MIIEowIBAAKCAQEA7bq0PrivateBase64Body\nZm9vYmFyYmF6cXV4LastLineOfTheKey==';
    const entries = parseEnvContent(`TLS_PEM="-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----"\nPORT=3000\n`, '.env', 'a');
    expect(entries.map((e) => e.key)).toEqual(['TLS_PEM', 'PORT']);
    expect(JSON.stringify(entries)).not.toContain('Zm9vYmFy');
    expect(entries[0].isSecret).toBe(true);
  });
  it('does not take stray base64 lines as keys', () => {
    expect(JSON.stringify(parseEnvContent('KEYDATA=abc\nZm9v+YmFy/YmF6==\n', '.env', 'a'))).not.toContain('Zm9v');
  });
  it.each([
    ['DATABASE_URL', 'postgres://app:pa/ss?w#rd@localhost:5432/app', 'ss?w'],
    ['REPO', 'https://ghtokenvalue123@github.com/a/b', 'ghtokenvalue123'],
    ['HOOK_URL', 'https://api.example.com/x?api_key=Zq81kd02ms&b=1', 'Zq81kd02ms'],
    ['DB_PASS', 'correcthorse', 'correct'],
    ['CONN', 'Server=db;User Id=sa;Password=Tr0ub4dor;', 'Tr0ub4dor'],
    ['ARGS', '--url postgres://u:sekrit99@db/x', 'sekrit99'],
    ['X', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'abcdefghijkl'],
    ['SLACK_WEBHOOK_URL', 'https://hooks.slack.com/services/T0/B0/XyZsecretpart', 'XyZsecret'],
  ])('masks %s=%s', (key, value, leak) => {
    const r = maskSecretValue(key, value);
    expect(r.isSecret).toBe(true);
    expect(r.masked).not.toContain(leak);
  });
  it('shows no characters of a short secret (7 characters used to show 5)', () => {
    expect(maskSecretValue('DB_PASSWORD', 'hunter2').masked).toBe('••••••');
  });
  it('a numeric password is not reported as a port', () => {
    expect(extractLocalPorts('postgres://postgres:54321@localhost:5432/x')).toEqual([5432]);
  });
  it('leaves a plain local URL readable', () => {
    expect(maskSecretValue('AUTH_URL', 'http://localhost:8091/v1').isSecret).toBe(false);
  });
});

describe('port references', () => {
  it('needs the whole number', () => expect(extractLocalPorts('http://localhost:655350')).toEqual([]));
  it('knows the default port of a scheme', () => {
    expect(extractLocalPorts('redis://localhost')).toEqual([6379]);
    expect(extractLocalPorts('postgres://a:b@127.0.0.1/app')).toEqual([5432]);
    expect(extractLocalPorts('https://localhost/x')).toEqual([443]);
  });
  it('plain numbers count only for port keys, in compose files too', () => {
    const [s] = parseDockerCompose('services:\n  a:\n    environment:\n      MAX_CONNECTIONS: 1000\n      METRICS_PORT: 9100\n', 'c.yml');
    expect(s.envVars.map((e) => e.referencedPorts)).toEqual([[], [9100]]);
    expect(parseEnvContent('CACHE_HOST=1000', '.env', 'a')[0].referencedPorts).toEqual([]);
  });
});

describe('compose files are read as YAML', () => {
  it('accepts any indentation, inline lists, comments, anchors and variables', () => {
    const s = parseDockerCompose(
      `x-env: &e
    API: http://localhost:7001
services: # all
    web: # front
        ports: ["\${WEB_PORT:-3100}:3000", "127.0.0.1:9229:9229/tcp"]
        environment: { <<: *e }
        depends_on: [db]
    db:
        ports: ['5432']
    many:
        ports: ["6000-6002:7000-7002"]
`,
      'compose.yaml',
    );
    expect(s.map((x) => [x.name, x.ports, x.dependsOn])).toEqual([
      ['web', [3100, 9229], ['db']],
      ['db', [], []],
      ['many', [6000, 6001, 6002], []],
    ]);
    expect(s[0].envVars[0].referencedPorts).toEqual([7001]);
  });
  it('gives nothing for broken or hostile files', () => {
    for (const t of ['services: [', 'services:\n  a: 3', '- 1', '', 'services: null', 'a: &a [x,x]\nb: &b [*a,*a]\nservices: {q: {ports: [*b]}}']) {
      expect(() => parseDockerCompose(t, 'c')).not.toThrow();
    }
  });
  it('draws depends_on links and names services in the map', () => {
    const files = [{ relativePath: 'compose.yaml', serviceHint: 'x', kind: 'compose' as const, content: 'services:\n  web:\n    ports: ["3000:3000"]\n    depends_on: [db]\n  db:\n    ports: ["15432:5432"]\n    environment: [A=1]\n' }];
    const r = snap([sock(5, 3000, '127.0.0.1')], files);
    expect(r.nodes.find((n) => n.port === 3000)!.name).toBe('web');
    expect(r.edges.map((e) => [e.source, e.target, e.envKey, e.dead])).toEqual([['port:3000', 'dead:15432', 'depends_on', true]]);
  });
  it('resolves a service name to its published port', () => {
    const files = [{ relativePath: 'compose.yaml', serviceHint: 'x', kind: 'compose' as const, content: 'services:\n  web:\n    environment: ["REDIS_URL=redis://redis:6379"]\n  redis:\n    ports: ["16379:6379"]\n' }];
    expect(snap([sock(5, 16379, '127.0.0.1')], files).deadTargets).toEqual([]);
  });
});

describe('conflicts and links', () => {
  it('workers that share one listening address are not a collision', () => {
    expect(snap([sock(1, 80, '0.0.0.0', 'nginx'), sock(2, 80, '0.0.0.0', 'nginx')]).conflicts).toEqual([]);
  });
  it('two addresses that both answer for localhost are', () => {
    expect(snap([sock(1, 80, '0.0.0.0'), sock(2, 80, '127.0.0.1')]).conflicts).toHaveLength(1);
    expect(snap([sock(1, 80, '127.0.0.1'), sock(2, 80, '::1')]).conflicts).toHaveLength(1);
    expect(snap([sock(1, 80, '127.0.0.1'), sock(2, 80, '192.168.0.4')]).conflicts).toEqual([]);
  });
  it('a folder called "a" is not linked to every process with an a in its name', () => {
    const r = snap([sock(1, 7000, '127.0.0.1', 'whatsapp')], [env('a', 'X_URL=http://localhost:7001')]);
    expect(r.edges[0].source).toBe('env:a');
  });
  it('a port that answers although its owner is hidden is not called dead', () => {
    const r = snap([], [env('a', 'X_URL=http://localhost:5432')], { reachablePorts: [5432] });
    expect(r.deadTargets).toEqual([]);
    expect(r.nodes.find((n) => n.port === 5432)).toMatchObject({ status: 'healthy', pid: null });
  });
  it('says so when no port is free', () => {
    expect(suggestNextFreePort([65535], 65535)).toBeNull();
  });
});

describe('scanner output parsers', () => {
  it('reads lsof fields', () => {
    expect(parseLsof('p10\ncnode\nf3\nn*:3000\nf4\nn[::1]:3001\np11\ncred is\nf1\nn127.0.0.1:6379\n')).toEqual([
      { pid: 10, port: 3000, address: '0.0.0.0', command: 'node' },
      { pid: 10, port: 3001, address: '::1', command: 'node' },
      { pid: 11, port: 6379, address: '127.0.0.1', command: 'red is' },
    ]);
    expect(parseLsof('p10\ncnode\nf3\ntIPv6\nn*:3000\n')[0].address).toBe('::');
  });
  it('reads ss rows with real addresses and every process', () => {
    const text = `State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=12,fd=18),("node",pid=13,fd=18))
LISTEN 0 4096 [::1]:631 [::]:*
LISTEN 0 4096 192.168.1.5%eth0:53 0.0.0.0:*
LISTEN 0 4096 *:8080 *:* users:(("java",pid=99,fd=1))`;
    expect(parseSs(text)).toEqual([
      { pid: 12, port: 3000, address: '127.0.0.1', command: 'node' },
      { pid: 13, port: 3000, address: '127.0.0.1', command: 'node' },
      { pid: 0, port: 631, address: '::1', command: 'unknown process' },
      { pid: 0, port: 53, address: '192.168.1.5', command: 'unknown process' },
      { pid: 99, port: 8080, address: '::', command: 'java' },
    ]);
  });
  it('reads ps rows with a decimal comma', () => {
    expect(parsePs(' 12  1,5 2048 /usr/bin/my app\n').get(12)).toEqual({ cpuPct: 1.5, memMb: 2, command: 'my app' });
  });
});

describe('worktrees', () => {
  it('leaves facts that the list does not contain unknown', () => {
    const [a, b] = parseGitWorktreePorcelain('worktree /r\nHEAD 1234567890\nbranch refs/heads/trunk\n\nworktree /r2 \nHEAD 1234567890\nbranch refs/heads/x\nlocked usb disk\n');
    expect(b.ahead).toBeUndefined();
    expect(b.dirtyFiles).toBeUndefined();
    expect(b.lastActiveHours).toBeUndefined();
    expect(b.path).toBe('/r2 ');
    expect(b.locked).toBe(true);
    expect(buildWorktreeCommands(b, a.branch).sync).toContain('rebase origin/trunk');
  });
  it('gives nothing for text that is not a worktree list', () => {
    expect(parseGitWorktreePorcelain('hello\n\nworld')).toEqual([]);
  });
  it('keeps valid branch names and refuses option-like folders', () => {
    expect(buildNewWorktreeCmd('release/1.2', '../w')).toContain('-b release/1.2 ');
    expect(buildNewWorktreeCmd('x', '-f')).toContain(` './-f' `);
    for (const b of ['a..b', 'a.lock', '/a//b/', '.a', 'a/.b', '한글', 'a@{b', '-', 'x.']) {
      const name = / -b (\S+) /.exec(buildNewWorktreeCmd(b, 'd'))![1];
      expect(() => execFileSync('git', ['check-ref-format', '--branch', name], { stdio: 'pipe' })).not.toThrow();
    }
  });
});

describe('SVG export', () => {
  it('escapes names', () => {
    const s = buildDemoPreset('chronos');
    s.nodes[0].name = 'a<b>&"c"\u0001';
    const svg = snapshotToSvg(s.nodes, s.edges);
    expect(svg).toContain('a&lt;b&gt;&amp;&quot;c&quot;');
    expect(svg).not.toContain('\u0001');
  });
});

describe('.env.example export', () => {
  it('keeps one line per variable', () => {
    const out = exportSanitizedEnvExample(parseEnvContent('A="x\ny # z"\nB=1', '.env', 'a'));
    expect(out).toContain('A="x\\ny # z"\nB=1\n');
  });
});

describe('the real CLI', () => {
  const root = mkdtempSync(join(tmpdir(), 'portmap-cli-'));
  const bin = join(__dirname, '..', 'bin', 'portmap.js');
  const port = 9862;
  let child: ChildProcess;
  let other: Server;
  let otherPort = 0;
  const base = `http://127.0.0.1:${port}`;
  const run = (...args: string[]) => {
    try {
      return { code: 0, out: execFileSync('node', [bin, ...args], { encoding: 'utf8', stdio: 'pipe' }) };
    } catch (e) {
      const x = e as { status: number; stdout: string; stderr: string };
      return { code: x.status, out: x.stdout + x.stderr };
    }
  };
  beforeAll(async () => {
    execFileSync('npm', ['run', 'build:cli'], { cwd: join(__dirname, '..'), stdio: 'pipe' });
    other = createServer((_, r) => r.end('x')).listen(0, '127.0.0.1');
    await new Promise((r) => other.once('listening', r));
    otherPort = (other.address() as { port: number }).port;
    writeFileSync(join(root, '.env'), `X_URL=http://localhost:${otherPort}\n`);
    child = spawn('node', [bin, '--no-open', '--port', String(port), root], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => child.stdout!.once('data', r));
  }, 30000);
  afterAll(() => {
    child.kill();
    other.close();
    rmSync(root, { recursive: true, force: true });
  });
  it('survives a request that is not a valid URL', async () => {
    const { request } = await import('node:http');
    const status = await new Promise((r, no) => request({ port, host: '127.0.0.1', path: '//' }, (x) => r(x.statusCode)).on('error', no).end());
    expect(status).toBe(400);
    expect((await fetch(`${base}/api/snapshot`)).status).toBe(200);
  });
  it('stops only processes that listen on the given port', async () => {
    const victim = spawn('sleep', ['30']);
    const post = (body: unknown) => fetch(`${base}/api/kill`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await post({ pid: victim.pid, port: 1, confirm: true })).status).toBe(409);
    expect((await post({ pid: victim.pid, confirm: true })).status).toBe(400);
    expect(victim.exitCode).toBeNull();
    victim.kill();
    const own = spawn('node', ['-e', 'require("http").createServer().listen(9863,"127.0.0.1",()=>console.log(1))']);
    await new Promise((r) => own.stdout.once('data', r));
    const gone = new Promise((r) => own.once('exit', (_c, s) => r(s)));
    expect((await post({ pid: own.pid, port: 9863, confirm: true })).status).toBe(200);
    expect(await gone).toBe('SIGTERM');
  });
  it('answers 404 for an unknown API path and forbids framing', async () => {
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
    expect((await fetch(`${base}/api/snapshot`)).headers.get('x-frame-options')).toBe('DENY');
  });
  it('--json prints the scan and never sample data', () => {
    const r = run('--json', root);
    const s = JSON.parse(r.out);
    expect(s.isDemo).toBe(false);
    expect(s.edges[0]).toMatchObject({ targetPort: otherPort, dead: false });
  });
  it('reports wrong use with exit code 2 and a taken port with 1', () => {
    expect(run('--nope').code).toBe(2);
    expect(run('--json', join(root, 'missing')).code).toBe(2);
    const taken = run('--no-open', '--port', String(port), root);
    expect(taken.code).toBe(1);
    expect(taken.out).toMatch(/already in use/);
    expect(run('--help').out).toContain('--json');
    expect(run('--version').out.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it('finds compose.yaml and skips a named pipe', () => {
    writeFileSync(join(root, 'compose.yaml'), 'services: {}');
    execFileSync('mkfifo', [join(root, '.env.pipe')]);
    expect(scanLocalEnvFiles(root).map((f) => f.relativePath).sort()).toEqual(['.env', 'compose.yaml']);
  });
});

describe('live worktrees and disk use', () => {
  const root = mkdtempSync(join(tmpdir(), 'portmap-git-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  it('counts real commits and changed files', async () => {
    const repo = join(root, 'r');
    mkdirSync(repo);
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'pipe' });
    git('init', '-q', '-b', 'trunk');
    git('commit', '-q', '--allow-empty', '-m', '1');
    git('worktree', 'add', '-q', '-b', 'feat', '../w');
    git('commit', '-q', '--allow-empty', '-m', '2');
    execFileSync('git', ['-C', join(root, 'w'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', '3']);
    writeFileSync(join(root, 'w', 'ü new.txt'), 'x');
    const l = await listWorktrees(repo);
    expect(l).toHaveLength(2);
    expect(l![1]).toMatchObject({ branch: 'feat', ahead: 1, behind: 1, dirtyFiles: ['ü new.txt'], status: 'dirty' });
    expect(l![0].dirtyFiles).toEqual([]);
  });
  it('returns null outside a repository', async () => {
    expect(await listWorktrees(tmpdir())).toBeNull();
  });
  it('measures only folders that a tool can recreate', async () => {
    const p = join(root, "it's");
    mkdirSync(join(p, 'node_modules', 'm'), { recursive: true });
    mkdirSync(join(p, 'target'), { recursive: true });
    writeFileSync(join(p, 'package.json'), '{}');
    writeFileSync(join(p, 'package-lock.json'), '{}');
    writeFileSync(join(p, 'node_modules', 'm', 'x'), Buffer.alloc(3 * 1024 * 1024));
    writeFileSync(join(p, 'target', 'x'), Buffer.alloc(3 * 1024 * 1024));
    const items = await measureBloat(root, false);
    expect(items.map((i) => i.name)).toEqual([join("it's", 'node_modules')]);
    expect(items[0].sizeMb).toBeCloseTo(3, 0);
    execFileSync('sh', ['-c', items[0].safeCleanupCmd]);
    expect((await measureBloat(root, false))).toEqual([]);
  });
});
