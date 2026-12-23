import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildDemoTopology, buildTopologySnapshot, type DockerContainerInfo, type ListeningSocket } from '../core/scanner.ts';
import type { TopologySnapshot } from '../core/types.ts';
import { parsePortArg, scanLocalEnvFiles } from './localFiles.ts';
import { listWorktrees, measureBloat } from './localGitAndDisk.ts';
import { checkLocalApiRequest } from './requestGuard.ts';
import { parseLsof, parsePs, parseSs, type ProcessMetrics, type RawSocket } from './sockets.ts';

const execFileAsync = promisify(execFile);
const C_LOCALE = { ...process.env, LC_ALL: 'C' };

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const HELP = `Usage: portmap [folder] [options]

Maps listening TCP ports, their processes, Docker containers and the .env and
compose files of a folder (default: the current one).

Options:
  --json        print one scan as JSON and exit (secrets are masked)
  --demo        show a sample stack instead of this machine
  --port <n>    port of the local page (default 4322)
  --no-open     do not open the browser
  --help        show this text
  --version     show the version
`;

function fail(message: string, code: number): never {
  console.error(`portmap: ${message}`);
  process.exit(code);
}

function parseArgs(argv: string[]) {
  const opts = { scanDir: process.cwd(), demo: false, port: 4322, noOpen: false, json: false };
  let folders = 0;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--demo') opts.demo = true;
    else if (a === '--no-open') opts.noOpen = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (a === '--version' || a === '-v') {
      const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
      console.log((JSON.parse(readFileSync(pkg, 'utf8')) as { version: string }).version);
      process.exit(0);
    } else if (a === '--port' || a.startsWith('--port=')) {
      const raw = a === '--port' ? argv[++i] ?? '' : a.slice(7);
      const parsed = parsePortArg(raw);
      if (parsed === null) fail(`--port must be an integer from 1 to 65535 (got "${raw}")`, 2);
      opts.port = parsed;
    } else if (a.startsWith('-')) fail(`unknown option ${a} (see --help)`, 2);
    else {
      if (++folders > 1) fail('give one folder only', 2);
      opts.scanDir = resolve(a);
    }
  }
  if (!statSync(opts.scanDir, { throwIfNoEntry: false })?.isDirectory()) fail(`not a folder: ${opts.scanDir}`, 2);
  return opts;
}

async function queryProcessMetrics(pids: number[]): Promise<Map<number, ProcessMetrics>> {
  if (pids.length === 0) return new Map();
  try {
    const { stdout } = await execFileAsync('ps', ['-p', pids.join(','), '-o', 'pid=,pcpu=,rss=,comm='], { timeout: 3000, env: C_LOCALE });
    return parsePs(stdout);
  } catch {
    return new Map();
  }
}

/** null when the tool is missing or failed without output (lsof exits 1 also for partial results). */
async function toolOutput(cmd: string, args: string[]): Promise<string | null> {
  try {
    return (await execFileAsync(cmd, args, { timeout: 5000, env: C_LOCALE, maxBuffer: 16 * 1024 * 1024 })).stdout;
  } catch (e) {
    const err = e as { stdout?: string; code?: number | string };
    return err.stdout || (err.code === 1 ? '' : null);
  }
}

async function queryListeningSockets(warnings: string[]): Promise<ListeningSocket[]> {
  let raw: RawSocket[] | null = null;
  // On Linux ss also lists sockets of other users; lsof hides them.
  if (process.platform === 'linux') {
    const out = await toolOutput('ss', ['-tlnp']);
    if (out !== null) raw = parseSs(out);
  }
  if (raw === null) {
    const out = await toolOutput('lsof', ['-iTCP', '-sTCP:LISTEN', '-n', '-P', '-F', 'pctn']);
    if (out !== null) raw = parseLsof(out);
  }
  if (raw === null) {
    warnings.push('Listening ports could not be read: neither lsof nor ss works here.');
    return [];
  }
  const metrics = await queryProcessMetrics(Array.from(new Set(raw.map((e) => e.pid).filter((p) => p > 0))));
  return raw.map((e) => {
    const meta = metrics.get(e.pid);
    return { ...e, command: meta?.command || e.command, cpuPct: meta?.cpuPct ?? 0, memMb: meta?.memMb ?? 0 };
  });
}

async function queryDockerContainers(): Promise<DockerContainerInfo[]> {
  try {
    const { stdout } = await execFileAsync('docker', ['ps', '--format', '{{json .}}'], { timeout: 2500 });
    return stdout.split('\n').filter((l) => l.trim()).map((line) => {
      const obj = JSON.parse(line) as { ID?: string; Names?: string; Image?: string; Ports?: string };
      const ports = new Set<number>();
      for (const m of (obj.Ports ?? '').matchAll(/:(\d+)(?:-(\d+))?->/g)) {
        for (let p = Number(m[1]); p <= Number(m[2] ?? m[1]); p++) ports.add(p);
      }
      return { id: obj.ID ?? 'container', name: obj.Names ?? 'container', image: obj.Image ?? 'unknown', ports: [...ports] };
    });
  } catch {
    return [];
  }
}

/** Does something on this machine accept connections on the port? */
async function answers(port: number): Promise<boolean> {
  const attempt = (host: string) =>
    new Promise<boolean>((done) => {
      const s = connect({ port, host });
      const end = (ok: boolean) => {
        s.destroy();
        done(ok);
      };
      s.setTimeout(500, () => end(false));
      s.once('connect', () => end(true));
      s.once('error', () => end(false));
    });
  return (await Promise.all([attempt('127.0.0.1'), attempt('::1')])).some(Boolean);
}

async function scanLive(scanDir: string): Promise<TopologySnapshot> {
  const warnings: string[] = [];
  const [sockets, containers] = await Promise.all([queryListeningSockets(warnings), queryDockerContainers()]);
  const input = { scanDir, isDemo: false, sockets, containers, files: scanLocalEnvFiles(scanDir), warnings };
  const first = buildTopologySnapshot(input);
  // lsof shows only this user's processes: ask the port itself before calling it dead.
  const candidates = first.deadTargets.slice(0, 200);
  const alive = await Promise.all(candidates.map(answers));
  const reachablePorts = candidates.filter((_, i) => alive[i]);
  return reachablePorts.length > 0 ? buildTopologySnapshot({ ...input, reachablePorts }) : first;
}

function openBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => console.log('portmap: no browser could be opened; open the address yourself.'));
  child.unref();
}

const DOCKER_PROCESS_RE = /docker|orbstack|limactl|podman|colima/i;

async function stopProcess(body: string): Promise<{ status: number; reply: Record<string, unknown> }> {
  let parsed: { pid?: unknown; port?: unknown; confirm?: unknown } | null;
  try {
    parsed = JSON.parse(body || '{}');
  } catch {
    return { status: 400, reply: { error: 'The body is not JSON' } };
  }
  const { pid, port, confirm } = parsed ?? {};
  if (confirm !== true || !Number.isInteger(pid) || (pid as number) <= 1 || pid === process.pid || !Number.isInteger(port)) {
    return { status: 400, reply: { error: 'Give the pid, its port and confirm: true' } };
  }
  // The page may be old and the number reused: look again before sending a signal.
  const owner = (await queryListeningSockets([])).find((s) => s.pid === pid && s.port === port);
  if (!owner) return { status: 409, reply: { error: `PID ${pid} no longer listens on port ${port}` } };
  if (DOCKER_PROCESS_RE.test(owner.command)) {
    return { status: 409, reply: { error: `${owner.command} serves all containers. Stop the container instead: docker stop <name>` } };
  }
  try {
    process.kill(pid as number, 'SIGTERM');
    return { status: 200, reply: { signalled: pid } };
  } catch (e) {
    return { status: 500, reply: { error: e instanceof Error ? e.message : 'the signal could not be sent' } };
  }
}

export async function startCli(argv: string[]) {
  const { scanDir, demo, port, noOpen, json } = parseArgs(argv);
  const scan = async () => (demo ? buildDemoTopology(scanDir) : scanLive(scanDir));
  if (json) {
    process.stdout.write(`${JSON.stringify(await scan(), null, 2)}\n`);
    return;
  }

  const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), 'client');
  const sendJson = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname);
    } catch {
      return sendJson(res, 400, { error: 'Bad request address' });
    }
    if (path.startsWith('/api/')) {
      const guard = checkLocalApiRequest(
        { method: req.method ?? 'GET', host: req.headers.host, origin: req.headers.origin, contentType: req.headers['content-type'] },
        port,
      );
      if (!guard.ok) return sendJson(res, guard.status, { error: guard.reason });
      if (path === '/api/snapshot') return sendJson(res, 200, await scan());
      if (path === '/api/worktrees') return sendJson(res, 200, { worktrees: demo ? null : await listWorktrees(scanDir) });
      if (path === '/api/bloat') return sendJson(res, 200, { items: demo ? null : await measureBloat(scanDir) });
      if (path === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        let timer: NodeJS.Timeout | undefined;
        let open = true;
        res.on('close', () => {
          open = false;
          clearTimeout(timer);
        });
        const push = async () => {
          try {
            const snap = await scan();
            if (open) res.write(`data: ${JSON.stringify(snap)}\n\n`);
          } catch (e) {
            console.error(`portmap: scan failed: ${e instanceof Error ? e.message : e}`);
          }
          // The next scan starts after this one ended, so slow scans never pile up.
          if (open) timer = setTimeout(push, 2500);
        };
        return push();
      }
      if (path === '/api/kill' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 4096) return sendJson(res, 413, { error: 'Body too large' });
        }
        if (demo) return sendJson(res, 409, { error: 'The demo has no real processes' });
        const { status, reply } = await stopProcess(body);
        return sendJson(res, status, reply);
      }
      return sendJson(res, 404, { error: 'Unknown API path' });
    }

    const target = resolve(clientDir, path === '/' ? 'index.html' : path.replace(/^\/+/, ''));
    const inside = !path.includes('\0') && target.startsWith(clientDir + sep) && existsSync(target) && statSync(target).isFile();
    if (!inside) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return void res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(target)] ?? 'application/octet-stream' });
    res.end(readFileSync(target));
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error(`portmap: ${e instanceof Error ? e.message : e}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' });
      else res.end();
    });
  });
  server.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EADDRINUSE') fail(`port ${port} is already in use; choose another with --port`, 1);
    if (e.code === 'EACCES') fail(`no permission to listen on port ${port}; choose one above 1023 with --port`, 1);
    fail(e.message, 1);
  });

  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  const listenUrl = `http://127.0.0.1:${port}`;
  console.log(`portmap listening at ${listenUrl} (${demo ? 'sample stack' : `folder ${scanDir}`})`);
  if (!noOpen) openBrowser(listenUrl);
}
