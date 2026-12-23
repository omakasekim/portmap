import { parseDocument } from 'yaml';
import type { EnvVarEntry } from './types.ts';

const SECRET_KEY_RE =
  /(secret|token|passw|passphrase|passwd|pwd|api_?key|private|auth|credential|cookie|jwt|signing|master_key|webhook|dsn$|(?:^|_)(?:pass|salt|pin|pat)$|(?:^|_)keys?$)/i;
// Values that are credentials whatever the variable is called.
const SECRET_VALUE_RE =
  /-----BEGIN |^(?:sk|pk|rk)[-_]|^gh[pousr]_|^github_pat_|^glpat-|^xox[a-z]-|^(?:AKIA|ASIA)[A-Z0-9]{12}|^AIza[\w-]{20}|^npm_|^eyJ[\w-]+\.|hooks\.slack\.com\/services\/|discord(?:app)?\.com\/api\/webhooks\//;
const SECRET_PARAM_RE =
  /((?:^|[?&;\s])(?:[\w.-]*(?:password|passwd|pwd|secret|token|api_?key|access_?key|signature|sig|auth))\s*=\s*)("[^"]*"|'[^']*'|[^&;\s#]+)/gi;
const MASK = '••••••••';
const DEFAULT_PORTS: Record<string, number> = {
  http: 80, https: 443, ws: 80, wss: 443, postgres: 5432, postgresql: 5432, redis: 6379, rediss: 6379,
  mysql: 3306, mariadb: 3306, mongodb: 27017, amqp: 5672, amqps: 5671, nats: 4222,
};
const LOCAL_HOST = String.raw`(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|host\.docker\.internal)`;
const PORT_KEY_RE = /(?:^|_)PORT$/i;

/**
 * Masks the user info of every URL in the text. A password may contain an
 * unencoded '@', '/' or '?', so for databases and queues everything up to the
 * last '@' counts as credentials. Web addresses may carry an '@' in their path:
 * there this holds only if the part before the first '/' is not host[:port].
 */
function maskUrlCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]{0,30}:\/\/)([^\s'"]*)/gi, (whole, scheme: string, rest: string) => {
    const web = /^(?:https?|wss?|git\+https):/i.test(scheme);
    const end = rest.search(/[/?#]/);
    const authority = end < 0 ? rest : rest.slice(0, end);
    let at = authority.lastIndexOf('@');
    const last = rest.lastIndexOf('@');
    if (!web) at = last;
    else if (at < 0 && authority.includes(':') && !/:\d{1,5}$|^\[[^\]]*\]$/.test(authority)) at = last;
    if (at < 0) return whole;
    const user = rest.slice(0, at);
    const colon = user.indexOf(':');
    if (colon >= 0) return `${scheme}${user.slice(0, colon)}:${MASK}${rest.slice(at)}`;
    // "https://token@host" carries a token; "postgres://user@host" only a name.
    return web ? `${scheme}${MASK}${rest.slice(at)}` : whole;
  });
}

export function maskSecretValue(key: string, value: string): { masked: string; isSecret: boolean } {
  if (value === '') return { masked: '', isSecret: false };
  const inText = maskUrlCredentials(value).replace(SECRET_PARAM_RE, `$1${MASK}`);
  if (SECRET_VALUE_RE.test(value) || (SECRET_KEY_RE.test(key) && !isPlainLocalAddress(key, value) && (inText === value || !/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(value)))) {
    // Showing characters of a short secret gives most of it away.
    return { masked: value.length < 20 || /\s/.test(value) || value.includes('://') ? '••••••' : `${value.slice(0, 3)}••••••${value.slice(-2)}`, isSecret: true };
  }
  return { masked: inText, isSecret: inText !== value };
}

/** AUTH_URL=http://localhost:8091/v1 and AUTH_PORT=8091 are addresses, not secrets. */
function isPlainLocalAddress(key: string, value: string): boolean {
  return new RegExp(`^[a-z][a-z0-9+.-]*://${LOCAL_HOST}(?::\\d{1,5})?(?:/[\\w./-]*)?$`, 'i').test(value) || (PORT_KEY_RE.test(key) && /^\d{1,5}$/.test(value));
}

/** Ports of this machine that a value points to: "localhost:8080", or "redis://localhost" with the scheme's own port. */
export function extractLocalPorts(value: string): number[] {
  const ports = new Set<number>();
  const re = new RegExp(`(?:([a-z][a-z0-9+.-]{0,30})://(?:[^\\s'"/]*@)?|(?<![\\w.-]))${LOCAL_HOST}(?::(\\d+)|(?![\\w.:-]))`, 'gi');
  for (const m of value.matchAll(re)) {
    const port = m[2] !== undefined ? Number(m[2]) : DEFAULT_PORTS[(m[1] ?? '').toLowerCase().split('+')[0]] ?? 0;
    if (port > 0 && port <= 65535) ports.add(port);
  }
  return Array.from(ports);
}

function portsForVariable(key: string, value: string): number[] {
  const plain = value.trim();
  if (PORT_KEY_RE.test(key) && /^\d{1,5}$/.test(plain)) {
    const port = Number(plain);
    return port > 0 && port <= 65535 ? [port] : [];
  }
  return extractLocalPorts(value);
}

function makeEntry(key: string, value: string, sourceFile: string, serviceHint: string): EnvVarEntry {
  const { masked, isSecret } = maskSecretValue(key, value);
  return { key, maskedValue: masked, isSecret, sourceFile, serviceHint, referencedPorts: portsForVariable(key, value) };
}

/**
 * Reads .env text as Docker Compose does: quoted values may span lines and keep
 * '#', unquoted values end at a '#' that follows white space. (The npm package
 * "dotenv" ends unquoted values at any '#'.) Lines without a valid variable name
 * are skipped, so stray lines of a pasted key file never show up as names.
 */
export function readEnvPairs(content: string): Array<[string, string]> {
  const text = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const pairs: Array<[string, string]> = [];
  const lineRe = /[^\S\n]*(?:export[^\S\n]+)?([A-Za-z_][\w.-]*)[^\S\n]*=[^\S\n]*/y;
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const eol = nl < 0 ? text.length : nl;
    lineRe.lastIndex = pos;
    const m = lineRe.exec(text);
    if (!m) {
      pos = eol + 1;
      continue;
    }
    const start = lineRe.lastIndex;
    const quote = text[start];
    let end = -1;
    if (quote === '"' || quote === "'") {
      for (let i = start + 1; i < text.length; i++) {
        if (quote === '"' && text[i] === '\\') i++;
        else if (text[i] === quote) {
          end = i;
          break;
        }
      }
    }
    if (end >= 0) {
      const raw = text.slice(start + 1, end);
      pairs.push([m[1], quote === '"' ? raw.replace(/\\([nrt"\\$])/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c) : raw]);
      const next = text.indexOf('\n', end);
      pos = next < 0 ? text.length : next + 1;
    } else {
      const raw = text.slice(start, eol);
      const comment = raw.startsWith('#') && /[^\S\n]$/.test(m[0]) ? 0 : raw.search(/\s#/);
      pairs.push([m[1], (comment >= 0 ? raw.slice(0, comment) : raw).trim()]);
      pos = eol + 1;
    }
  }
  return pairs;
}

export function parseEnvContent(content: string, sourceFile: string, serviceHint: string): EnvVarEntry[] {
  return readEnvPairs(content).map(([key, value]) => makeEntry(key, value, sourceFile, serviceHint));
}

export interface ComposeService {
  name: string;
  /** Host ports the service publishes. */
  ports: number[];
  /** container port -> published host port */
  published: Record<number, number>;
  dependsOn: string[];
  envVars: EnvVarEntry[];
}

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const asText = (v: unknown): string => (v === null || v === undefined || typeof v === 'object' ? '' : String(v));

/** ${NAME}, ${NAME:-default}, ${NAME-default}, $NAME and $$, as Compose reads them. */
function interpolate(text: string, vars: ReadonlyMap<string, string>): string {
  return text.replace(/\$(?:\$|\{([A-Za-z_]\w*)(?:(:?[-?+])([^{}]*))?\}|([A-Za-z_]\w*))/g, (whole, braced?: string, op?: string, arg = '', bare?: string) => {
    if (whole === '$$') return '$';
    const value = vars.get((braced ?? bare)!);
    const present = value !== undefined && !(op?.startsWith(':') && value === '');
    if (op?.endsWith('-')) return present ? value! : arg;
    if (op?.endsWith('+')) return present ? arg : '';
    return value ?? '';
  });
}

function portRange(text: string): number[] {
  const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(text.trim());
  if (!m) return [];
  const from = Number(m[1]);
  const to = Number(m[2] ?? m[1]);
  if (from < 1 || to > 65535 || to < from || to - from > 1000) return [];
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

export function parseDockerCompose(
  content: string,
  sourceFile: string,
  vars: ReadonlyMap<string, string> = new Map(),
  onProblem: (message: string) => void = () => {},
): ComposeService[] {
  let root: unknown;
  try {
    const doc = parseDocument(content, { merge: true, logLevel: 'silent' });
    if (doc.errors.length > 0) throw doc.errors[0];
    root = doc.toJS({ maxAliasCount: 100 });
  } catch (e) {
    onProblem(`${sourceFile} is not valid YAML and was skipped: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]}`);
    return [];
  }
  if (!isDict(root) || !isDict(root.services)) return [];
  const services: ComposeService[] = [];
  const values: Array<[EnvVarEntry, string]> = [];
  for (const [name, def] of Object.entries(root.services)) {
    if (!isDict(def)) continue;
    const svc: ComposeService = { name, ports: [], published: {}, dependsOn: [], envVars: [] };
    services.push(svc);

    for (const item of Array.isArray(def.ports) ? def.ports : []) {
      let host = '';
      let container = '';
      if (isDict(item)) {
        host = interpolate(asText(item.published), vars);
        container = interpolate(asText(item.target), vars);
      } else {
        // [ip:]host:container[/protocol]; a single number publishes on a random host port.
        const m = /^(?:.*:)?([\d-]*):([\d-]+)(?:\/\w+)?$/.exec(interpolate(asText(item), vars).trim());
        if (m) [, host, container] = m;
      }
      const hostPorts = portRange(host);
      const containerPorts = portRange(container);
      hostPorts.forEach((p, i) => {
        if (!svc.ports.includes(p)) svc.ports.push(p);
        const inside = containerPorts[i];
        if (inside !== undefined) svc.published[inside] ??= p;
      });
    }

    if (Array.isArray(def.depends_on)) svc.dependsOn = def.depends_on.map(asText).filter(Boolean);
    else if (isDict(def.depends_on)) svc.dependsOn = Object.keys(def.depends_on);

    const pairs: Array<[string, string]> = Array.isArray(def.environment)
      ? def.environment.map(asText).filter(Boolean).map((t) => {
          const eq = t.indexOf('=');
          return eq < 0 ? [t, ''] : [t.slice(0, eq), t.slice(eq + 1)];
        })
      : isDict(def.environment)
        ? Object.entries(def.environment).map(([k, v]) => [k, asText(v)])
        : [];
    for (const [k, v] of pairs) {
      const value = interpolate(v, vars);
      const entry = makeEntry(k, value, sourceFile, name);
      svc.envVars.push(entry);
      values.push([entry, value]);
    }
  }

  // "redis:6379" inside Compose means the service "redis"; show the host port it is published on.
  const byName = new Map(services.map((s) => [s.name.toLowerCase(), s]));
  for (const [entry, value] of values) {
    for (const m of value.matchAll(/(?:\/\/(?:[^\s'"/]*@)?|^|[\s,])([\w-]+):(\d{1,5})(?!\d)/g)) {
      const port = byName.get(m[1].toLowerCase())?.published[Number(m[2])];
      if (port !== undefined && !entry.referencedPorts.includes(port)) entry.referencedPorts.push(port);
    }
  }
  return services;
}
