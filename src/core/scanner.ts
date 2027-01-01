import { NO_VARS, parseEnvContent, parseDockerCompose, readEnvVars, type ComposeService, type EnvVars } from './envParser.ts';
import type { EnvVarEntry, PortConflict, ServiceEdge, ServiceNode, TopologySnapshot } from './types.ts';

export interface ListeningSocket {
  pid: number;
  port: number;
  address: string;
  command: string;
  cpuPct: number;
  memMb: number;
}

export interface DockerContainerInfo {
  id: string;
  name: string;
  image: string;
  ports: number[];
}

export interface DiscoveredFile {
  relativePath: string;
  serviceHint: string;
  kind: 'env' | 'compose';
  content: string;
}

/** Do two listening addresses both answer for "localhost" (or shadow each other)? */
function addressesOverlap(a: string, b: string): boolean {
  if (a === b) return false; // One address, several processes: workers sharing a socket.
  const wild = (x: string) => x === '0.0.0.0' || x === '::';
  const local = (x: string) => wild(x) || x === '::1' || x.startsWith('127.');
  if (local(a) && local(b)) return true;
  const v6 = (x: string) => x.includes(':');
  return (wild(a) || wild(b)) && v6(a) === v6(b);
}

function findConflict(list: ListeningSocket[]): ListeningSocket[] {
  const known = list.filter((s) => s.pid > 0 && s.command !== 'docker-proxy');
  const addressesOf = (pid: number) => new Set(known.filter((s) => s.pid === pid).map((s) => s.address));
  const clash = known.filter((a) =>
    known.some((b) => {
      if (a.pid === b.pid || !addressesOverlap(a.address, b.address)) return false;
      const other = addressesOf(b.pid);
      return ![...addressesOf(a.pid)].some((x) => other.has(x));
    }),
  );
  return clash.filter((s, i) => clash.findIndex((x) => x.pid === s.pid) === i);
}

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** "api" names the service "api" or the container "shop-api-1", but not "rapid". */
export function namesService(hint: string, name: string): boolean {
  if (hint.toLowerCase() === name.toLowerCase()) return true;
  const h = words(hint).join(' ');
  return h !== '' && ` ${words(name).join(' ')} `.includes(` ${h} `);
}

export function buildTopologySnapshot(input: {
  scanDir: string;
  isDemo: boolean;
  sockets: ListeningSocket[];
  containers: DockerContainerInfo[];
  files: DiscoveredFile[];
  /** Ports that accepted a connection although no listener was listed (owned by another user). */
  reachablePorts?: number[];
  warnings?: string[];
}): TopologySnapshot {
  const envVars: EnvVarEntry[] = [];
  const composeServices: ComposeService[] = [];
  const warnings = [...(input.warnings ?? [])];
  const folderOf = (p: string) => p.replace(/[^/\\]*$/, '');

  /** The variables of the .env file next to this one. */
  const neighbours = (f: DiscoveredFile): EnvVars => {
    const sibling = input.files.find((x) => x !== f && x.kind === 'env' && x.relativePath === `${folderOf(f.relativePath)}.env`);
    return sibling ? readEnvVars(sibling.content) : NO_VARS;
  };
  for (const f of input.files) {
    if (f.kind === 'env') {
      envVars.push(...parseEnvContent(f.content, f.relativePath, f.serviceHint, neighbours(f)));
    } else {
      const parsed = parseDockerCompose(f.content, f.relativePath, neighbours(f), (m) => warnings.push(m));
      composeServices.push(...parsed);
      for (const s of parsed) envVars.push(...s.envVars);
    }
  }

  const socketsByPort = new Map<number, ListeningSocket[]>();
  for (const sock of input.sockets) {
    const arr = socketsByPort.get(sock.port) ?? [];
    if (!arr.some((s) => s.pid === sock.pid && s.address === sock.address)) arr.push(sock);
    socketsByPort.set(sock.port, arr);
  }
  for (const port of input.reachablePorts ?? []) {
    if (!socketsByPort.has(port)) {
      socketsByPort.set(port, [{ pid: 0, port, address: '127.0.0.1', command: 'owner not visible', cpuPct: 0, memMb: 0 }]);
    }
  }

  const conflicts: PortConflict[] = [];
  const nodes: ServiceNode[] = [];
  const livePortMap = new Map<number, ServiceNode>();
  const place = () => ({ x: 90 + (nodes.length % 3) * 320, y: 90 + Math.floor(nodes.length / 3) * 200 });

  const containerByPort = new Map<number, DockerContainerInfo>();
  for (const c of input.containers) {
    for (const p of c.ports) containerByPort.set(p, c);
  }

  for (const port of Array.from(socketsByPort.keys()).sort((a, b) => a - b)) {
    const list = socketsByPort.get(port)!;
    const primary = list[0];
    const clash = findConflict(list);
    if (clash.length > 0) conflicts.push({ port, pids: clash.map((x) => x.pid), commands: clash.map((x) => x.command) });
    const docker = containerByPort.get(port);
    // Several folders with PORT=3000 say nothing about which of them is running.
    const owners = new Set(envVars.filter((ev) => ev.key === 'PORT' && ev.referencedPorts.includes(port)).map((ev) => ev.serviceHint));
    const compose = composeServices.filter((s) => s.ports.includes(port));
    const name =
      docker?.name ||
      (owners.size === 1 ? [...owners][0] : '') ||
      (compose.length === 1 ? compose[0].name : '') ||
      `${primary.command}:${port}`;

    const node: ServiceNode = {
      id: `port:${port}`,
      name,
      kind: docker ? 'docker' : 'process',
      port,
      protocol: 'tcp',
      address: primary.address,
      pid: primary.pid > 0 ? primary.pid : null,
      command: Array.from(new Set(list.map((s) => s.command))).join(' + '),
      cpuPct: primary.cpuPct,
      memMb: primary.memMb,
      containerId: docker?.id,
      image: docker?.image,
      status: clash.length > 0 ? 'conflict' : 'healthy',
      envCount: envVars.filter((ev) => namesService(ev.serviceHint, name)).length,
      ...place(),
    };
    nodes.push(node);
    livePortMap.set(port, node);
  }

  const edges: ServiceEdge[] = [];
  const edgeKeys = new Set<string>();
  const deadTargets = new Set<number>();

  const sourceNode = (hint: string, command: string): ServiceNode => {
    const own = envVars.find((ev) => ev.serviceHint === hint && ev.key === 'PORT' && ev.referencedPorts[0])?.referencedPorts[0];
    const published = composeServices.find((s) => s.name === hint)?.ports.find((p) => livePortMap.has(p));
    const found =
      nodes.find((n) => n.name.toLowerCase() === hint.toLowerCase()) ??
      (published !== undefined ? livePortMap.get(published) : undefined) ??
      nodes.find((n) => n.kind === 'docker' && namesService(hint, n.name)) ??
      (own !== undefined ? livePortMap.get(own) : undefined);
    if (found) return found;
    const node: ServiceNode = {
      id: `env:${hint}`,
      name: hint,
      kind: 'env-only',
      port: 0,
      protocol: 'tcp',
      address: '127.0.0.1',
      pid: null,
      command,
      cpuPct: 0,
      memMb: 0,
      status: 'healthy',
      envCount: envVars.filter((x) => x.serviceHint === hint).length,
      ...place(),
    };
    nodes.push(node);
    return node;
  };

  const portNode = (port: number): ServiceNode => {
    const live = livePortMap.get(port);
    if (live) return live;
    deadTargets.add(port);
    const id = `dead:${port}`;
    const existing = nodes.find((n) => n.id === id);
    if (existing) return existing;
    const expected = composeServices.find((s) => s.ports.includes(port));
    const node: ServiceNode = {
      id,
      name: expected ? `${expected.name} :${port}` : `Unbound :${port}`,
      kind: 'dead-target',
      port,
      protocol: 'tcp',
      address: '127.0.0.1',
      pid: null,
      command: 'no listener',
      cpuPct: 0,
      memMb: 0,
      status: 'dead',
      envCount: 0,
      ...place(),
    };
    nodes.push(node);
    return node;
  };

  const connect = (src: ServiceNode, dst: ServiceNode, key: string) => {
    const id = `${src.id}->${dst.id}:${key}`;
    if (src.id === dst.id || edgeKeys.has(id)) return;
    edgeKeys.add(id);
    const dead = dst.status === 'dead';
    edges.push({ id, source: src.id, target: dst.id, envKey: key, targetPort: dst.port, dead, label: `${key} → ${dst.port ? `:${dst.port}` : dst.name}${dead ? ' (DEAD)' : ''}` });
  };

  for (const ev of envVars) {
    if (ev.key === 'PORT') continue;
    for (const port of ev.referencedPorts) {
      // Nothing listens on TCP for a port that is published for UDP only: that is no dead target.
      const udp = livePortMap.has(port) || composeServices.some((s) => s.ports.includes(port)) ? undefined : composeServices.find((s) => s.udpPorts.includes(port));
      connect(sourceNode(ev.serviceHint, ev.sourceFile), udp ? sourceNode(udp.name, 'compose service, UDP port') : portNode(port), ev.key);
    }
  }
  for (const svc of composeServices) {
    for (const dep of svc.dependsOn) {
      const target = composeServices.find((s) => s.name === dep);
      if (!target) continue;
      const src = sourceNode(svc.name, 'compose service');
      connect(src, target.ports.length > 0 ? portNode(target.ports[0]) : sourceNode(dep, 'compose service, no published port'), 'depends_on');
    }
  }

  return {
    scannedAt: new Date().toISOString(),
    scanDir: input.scanDir,
    isDemo: input.isDemo,
    nodes,
    edges,
    envVars,
    conflicts,
    deadTargets: Array.from(deadTargets).sort((a, b) => a - b),
    warnings,
  };
}

export function buildDemoTopology(scanDir = './demo-stack'): TopologySnapshot {
  const sockets: ListeningSocket[] = [
    { pid: 41012, port: 3000, address: '127.0.0.1', command: 'next-server', cpuPct: 2.4, memMb: 184 },
    { pid: 41088, port: 8080, address: '0.0.0.0', command: 'api-gateway', cpuPct: 6.1, memMb: 242 },
    { pid: 39811, port: 8080, address: '127.0.0.1', command: 'legacy-proxy', cpuPct: 0.4, memMb: 38 },
    { pid: 41150, port: 8091, address: '127.0.0.1', command: 'auth-worker', cpuPct: 1.8, memMb: 96 },
    { pid: 1842, port: 5432, address: '127.0.0.1', command: 'postgres', cpuPct: 1.2, memMb: 148 },
  ];

  const containers: DockerContainerInfo[] = [
    { id: 'c8f102ab', name: 'chronos-postgres', image: 'postgres:16-alpine', ports: [5432] },
  ];

  const files: DiscoveredFile[] = [
    {
      relativePath: 'web/.env.local',
      serviceHint: 'next-server',
      kind: 'env',
      content: [
        'PORT=3000',
        'NEXT_PUBLIC_API_URL=http://localhost:8080/v1',
        'NEXT_PUBLIC_AUTH_URL=http://localhost:8091',
        'SESSION_SECRET=sk_live_991828172abcdef',
      ].join('\n'),
    },
    {
      relativePath: 'api/.env',
      serviceHint: 'api-gateway',
      kind: 'env',
      content: [
        'PORT=8080',
        'DATABASE_URL=postgres://chronos:supersecretpass@localhost:5432/vault',
        'REDIS_URL=redis://localhost:6379',
        'AUTH_RPC_URL=http://127.0.0.1:8091/verify',
        'STRIPE_SECRET_KEY=sk_test_51Pxy82910abc91',
      ].join('\n'),
    },
    {
      relativePath: 'worker/.env',
      serviceHint: 'auth-worker',
      kind: 'env',
      content: [
        'PORT=8091',
        'DATABASE_URL=postgres://chronos:supersecretpass@127.0.0.1:5432/vault',
        'METRICS_SINK=http://localhost:9090/ingest',
      ].join('\n'),
    },
  ];

  return buildTopologySnapshot({
    scanDir,
    isDemo: true,
    sockets,
    containers,
    files,
  });
}

export type DemoPresetId = 'chronos' | 'ai-rag' | 'payments';

export function buildDemoPreset(preset: DemoPresetId): TopologySnapshot {
  if (preset === 'chronos') return buildDemoTopology('./chronos-stack');

  if (preset === 'ai-rag') {
    const sockets: ListeningSocket[] = [
      { pid: 52010, port: 5173, address: '127.0.0.1', command: 'vite-ui', cpuPct: 1.9, memMb: 128 },
      { pid: 52044, port: 8000, address: '0.0.0.0', command: 'fastapi-orchestrator', cpuPct: 11.4, memMb: 412 },
      { pid: 52099, port: 11434, address: '127.0.0.1', command: 'ollama-runtime', cpuPct: 38.2, memMb: 3840 },
      { pid: 52120, port: 6333, address: '127.0.0.1', command: 'qdrant', cpuPct: 3.1, memMb: 512 },
    ];
    const containers: DockerContainerInfo[] = [
      { id: 'qd9912fa', name: 'qdrant-vector-db', image: 'qdrant/qdrant:v1.12', ports: [6333] },
    ];
    const files: DiscoveredFile[] = [
      {
        relativePath: 'frontend/.env.local',
        serviceHint: 'vite-ui',
        kind: 'env',
        content: 'PORT=5173\nVITE_API_ENDPOINT=http://localhost:8000/api\nVITE_TELEMETRY_URL=http://localhost:4318/v1/traces',
      },
      {
        relativePath: 'orchestrator/.env',
        serviceHint: 'fastapi-orchestrator',
        kind: 'env',
        content: [
          'PORT=8000',
          'OLLAMA_HOST=http://127.0.0.1:11434',
          'QDRANT_URL=http://localhost:6333',
          'REDIS_CACHE_URL=redis://localhost:6379/0',
          'OPENAI_API_KEY=sk-proj-998811223344aabbccdd',
        ].join('\n'),
      },
    ];
    return buildTopologySnapshot({ scanDir: './ai-rag-pipeline', isDemo: true, sockets, containers, files });
  }

  // Event-driven payments stack
  const sockets: ListeningSocket[] = [
    { pid: 61001, port: 3001, address: '127.0.0.1', command: 'checkout-web', cpuPct: 1.5, memMb: 145 },
    { pid: 61022, port: 4000, address: '0.0.0.0', command: 'ledger-api', cpuPct: 4.8, memMb: 210 },
    { pid: 61028, port: 4000, address: '127.0.0.1', command: 'webhook-relay', cpuPct: 0.9, memMb: 64 },
    { pid: 61089, port: 5433, address: '127.0.0.1', command: 'postgres', cpuPct: 2.3, memMb: 260 },
    { pid: 61110, port: 6379, address: '127.0.0.1', command: 'redis-server', cpuPct: 0.7, memMb: 54 },
  ];
  const containers: DockerContainerInfo[] = [
    { id: 'pg7720cc', name: 'payments-pg', image: 'postgres:16', ports: [5433] },
    { id: 'rd4410aa', name: 'payments-redis', image: 'redis:7-alpine', ports: [6379] },
  ];
  const files: DiscoveredFile[] = [
    {
      relativePath: 'checkout/.env',
      serviceHint: 'checkout-web',
      kind: 'env',
      content: 'PORT=3001\nLEDGER_API_URL=http://localhost:4000\nSTRIPE_PUBLISHABLE_KEY=pk_test_51abc',
    },
    {
      relativePath: 'ledger/.env',
      serviceHint: 'ledger-api',
      kind: 'env',
      content: [
        'PORT=4000',
        'DATABASE_URL=postgres://pay:secret_ledger_pw@localhost:5433/ledger',
        'REDIS_URL=redis://localhost:6379',
        'KAFKA_BROKER=127.0.0.1:9092',
        'WEBHOOK_SIGNING_SECRET=whsec_991188227733',
      ].join('\n'),
    },
  ];
  return buildTopologySnapshot({ scanDir: './payments-stack', isDemo: true, sockets, containers, files });
}

export function suggestNextFreePort(usedPorts: number[], desired: number): number | null {
  const used = new Set(usedPorts);
  for (let port = desired; port <= 65535; port++) if (!used.has(port)) return port;
  return null;
}

export function exportSanitizedEnvExample(envVars: EnvVarEntry[]): string {
  const byFile = new Map<string, EnvVarEntry[]>();
  for (const ev of envVars) {
    const arr = byFile.get(ev.sourceFile) ?? [];
    arr.push(ev);
    byFile.set(ev.sourceFile, arr);
  }
  const chunks: string[] = ['# Generated by portmap. Values it recognised as secrets are redacted: read the file before you share it.'];
  for (const [file, list] of byFile) {
    chunks.push('', `# --- ${file.replace(/[\r\n]/g, ' ')} ---`);
    for (const ev of list) {
      const plain = /[\n\r"\\]|\s#|^\s|\s$|^'/.test(ev.maskedValue)
        ? `"${ev.maskedValue.replace(/[\\"$]/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`
        : ev.maskedValue;
      chunks.push(`${ev.key}=${ev.isSecret ? '<REDACTED_SECRET>' : plain}`);
    }
  }
  return chunks.join('\n') + '\n';
}

const xml = (s: string) =>
  s.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function snapshotToSvg(nodes: ServiceNode[], edges: ServiceEdge[]): string {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const left = Math.min(0, ...nodes.map((n) => n.x - 20));
  const top = Math.min(0, ...nodes.map((n) => n.y - 20));
  const width = Math.max(1040, ...nodes.map((n) => n.x + 290)) - left;
  const height = Math.max(620, ...nodes.map((n) => n.y + 140)) - top;
  const cut = (s: string, n: number) => (Array.from(s).length > n ? `${Array.from(s).slice(0, n - 1).join('')}…` : s);
  const lines = edges.map((e) => {
    const s = byId.get(e.source);
    const t = byId.get(e.target);
    if (!s || !t) return '';
    return `<line x1="${s.x + 130}" y1="${s.y + 55}" x2="${t.x + 130}" y2="${t.y + 55}" stroke="${e.dead ? '#f43f5e' : '#10b981'}" stroke-width="2"${e.dead ? ' stroke-dasharray="6 5"' : ''}><title>${xml(e.label)}</title></line>`;
  });
  const cards = nodes.map((n) => {
    const stroke = n.status === 'dead' ? '#f43f5e' : n.status === 'conflict' ? '#f59e0b' : '#10b981';
    return `<g transform="translate(${n.x},${n.y})"><rect width="260" height="110" rx="12" fill="#111827" stroke="${stroke}" stroke-width="2"/><text x="14" y="28" fill="#f8fafc" font-family="monospace" font-size="13" font-weight="700">${xml(cut(`${n.port ? `:${n.port} ` : ''}${n.name}`, 29))}</text><text x="14" y="54" fill="#94a3b8" font-family="monospace" font-size="11">${xml(cut(n.image || n.command, 35))}</text></g>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${left} ${top} ${width} ${height}" width="${width}" height="${height}"><rect x="${left}" y="${top}" width="100%" height="100%" fill="#0B0F17"/>${lines.join('')}${cards.join('')}</svg>`;
}
