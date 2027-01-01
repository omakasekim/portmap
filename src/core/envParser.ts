import { parseDocument } from 'yaml';
import type { EnvVarEntry } from './types.ts';

const SECRET_KEY_RE =
  /(secret|token|passw|passphrase|passwd|pwd|api_?key|private|auth|credential|cookie|jwt|signing|master_key|webhook|dsn$|(?:^|_)(?:pass|pw|salt|pin|pat|creds?|passcode|mnemonic)$|(?:pg|db|my|sql|redis|smtp|mail|user|root|admin)pass$|(?:wallet|master|recovery)_(?:seed|phrase)$|seed_phrase$|(?:^|_)keys?$)/i;
// Values that are credentials whatever the variable is called.
const SECRET_VALUE_RE =
  /-----BEGIN |^(?:sk|pk|rk)[-_]|^gh[pousr]_|^github_pat_|^glpat-|^xox[a-z]-|^(?:AKIA|ASIA)[A-Z0-9]{12}|^AIza[\w-]{20}|^npm_|^hf_\w{20}|^SG\.[\w-]{16,}\.|^whsec_|^shp(?:at|ca|pa|ss)_|^do[opr]_v1_|^lin_api_|^sq0\w{3}-|^AGE-SECRET-KEY-|^ya29\.|^xapp-|^eyJ[\w-]+\.|hooks\.slack\.com\/services\/|discord(?:app)?\.com\/api\/webhooks\//;
const SECRET_PARAM_RE =
  /((?:^|[?&;\s])(?:[\w.-]*(?:password|passwd|pwd|secret|token|api_?key|access_?key|account_?key|signature|sig|auth))\s*=\s*)("[^"]*"|'[^']*'|[^&;\s#]+)/gi;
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

/** `expanded` is the value with its variables filled in. It is used to find ports and never shown. */
function makeEntry(key: string, value: string, sourceFile: string, serviceHint: string, expanded = value): EnvVarEntry {
  const { masked, isSecret } = maskSecretValue(key, value);
  return { key, maskedValue: masked, isSecret, sourceFile, serviceHint, referencedPorts: portsForVariable(key, expanded) };
}

/**
 * Reads .env text as Docker Compose does: quoted values may span lines and keep
 * '#', unquoted values end at a '#' that follows white space. (The npm package
 * "dotenv" ends unquoted values at any '#'.) Lines without a valid variable name
 * are skipped, so stray lines of a pasted key file never show up as names.
 */
export function readEnvPairs(content: string): Array<[string, string]> {
  return readEnv(content).map(({ key, value }) => [key, value]);
}

interface EnvLine {
  key: string;
  value: string;
  /** The value with its $variables still to be filled in; null when single quotes make it literal. */
  template: string | null;
}

function readEnv(content: string): EnvLine[] {
  const text = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const pairs: EnvLine[] = [];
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
      const unescape = (dollar: string) => raw.replace(/\\([nrt"\\$])/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t', $: dollar })[c] ?? c);
      pairs.push(quote === '"' ? { key: m[1], value: unescape('$'), template: unescape('$$') } : { key: m[1], value: raw, template: null });
      const next = text.indexOf('\n', end);
      pos = next < 0 ? text.length : next + 1;
    } else {
      const raw = text.slice(start, eol);
      const comment = raw.startsWith('#') && /[^\S\n]$/.test(m[0]) ? 0 : raw.search(/\s#/);
      const value = (comment >= 0 ? raw.slice(0, comment) : raw).trim();
      pairs.push({ key: m[1], value, template: value.replaceAll('\\$', '$$$$') });
      pos = eol + 1;
    }
  }
  return pairs;
}

/** Variables with their values filled in, and which of them hold a secret. */
export interface EnvVars {
  values: ReadonlyMap<string, string>;
  secrets: ReadonlySet<string>;
}
export const NO_VARS: EnvVars = { values: new Map(), secrets: new Set() };

/** Fills in the variables of a .env file from the lines above them, as Compose does, or from `outer`. */
function expandLines(lines: EnvLine[], outer: EnvVars): { expanded: string[]; vars: EnvVars } {
  const values = new Map(outer.values);
  const secrets = new Set(outer.secrets);
  const vars = { values, secrets };
  const expanded = lines.map(({ key, value, template }) => {
    const used = new Set<string>();
    const full = template === null || !template.includes('$') ? value : interpolate(template, vars, used);
    values.set(key, full);
    if (maskSecretValue(key, full).isSecret || [...used].some((name) => secrets.has(name))) secrets.add(key);
    else secrets.delete(key);
    return full;
  });
  return { expanded, vars };
}

export function readEnvVars(content: string, outer: EnvVars = NO_VARS): EnvVars {
  return expandLines(readEnv(content), outer).vars;
}

export function parseEnvContent(content: string, sourceFile: string, serviceHint: string, outer: EnvVars = NO_VARS): EnvVarEntry[] {
  const lines = readEnv(content);
  const { expanded } = expandLines(lines, outer);
  return lines.map(({ key, value }, i) => makeEntry(key, value, sourceFile, serviceHint, expanded[i]));
}

export interface ComposeService {
  name: string;
  /** Host ports the service publishes. */
  ports: number[];
  /** Host ports it publishes for UDP only. No TCP listener is to be expected there. */
  udpPorts: number[];
  /** container port -> published host port */
  published: Record<number, number>;
  dependsOn: string[];
  envVars: EnvVarEntry[];
}

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const asText = (v: unknown): string => (v === null || v === undefined || typeof v === 'object' ? '' : String(v));

// A few short lines that repeat each other's variables can grow without limit.
const MAX_EXPANDED = 65536;

/**
 * ${NAME}, ${NAME:-default}, ${NAME-default}, ${NAME:+other}, $NAME and $$, as Compose
 * reads them; a default may hold variables of its own. Names whose value went
 * into the result are added to `used`. Text that grows too long is returned as it was.
 */
function interpolate(text: string, { values }: EnvVars, used: Set<string> = new Set()): string {
  let budget = MAX_EXPANDED;
  let depth = 0;
  const expand = (from: string): string => {
    let out = '';
    let pos = 0;
    const add = (part: string) => {
      budget -= part.length;
      out += part;
    };
    while (pos < from.length && budget >= 0) {
      const at = from.indexOf('$', pos);
      if (at < 0) {
        add(from.slice(pos));
        break;
      }
      add(from.slice(pos, at));
      if (from[at + 1] === '$') {
        add('$');
        pos = at + 2;
        continue;
      }
      const bare = /^\w*/.exec(from.slice(at + 1, at + 257))![0];
      if (/^[A-Za-z_]/.test(bare)) {
        take(bare);
        pos = at + 1 + bare.length;
        continue;
      }
      const end = from[at + 1] === '{' ? closingBrace(from, at + 2) : -1;
      const m = end < 0 ? null : /^([A-Za-z_]\w*)(?:(:?[-?+])([^]*))?$/.exec(from.slice(at + 2, end));
      if (!m) {
        add('$');
        pos = at + 1;
        continue;
      }
      const [, name, op, arg = ''] = m;
      const value = values.get(name);
      const present = value !== undefined && !(op?.startsWith(':') && value === '');
      if (op?.endsWith('+')) add(present ? nested(arg) : '');
      else if (present || !op?.endsWith('-')) take(name);
      else add(nested(arg));
      pos = end + 1;
    }
    return out;

    function take(name: string) {
      const value = values.get(name) ?? '';
      if (value !== '') used.add(name);
      add(value);
    }
    function nested(arg: string): string {
      if (!arg.includes('$')) return arg;
      if (depth >= 20) return '';
      depth++;
      const before = budget;
      const result = expand(arg);
      if (budget >= 0) budget = before;
      depth--;
      return result;
    }
  };
  const result = expand(text);
  return budget < 0 ? text : result;
}

/** The index of the "}" that closes the "${" before `from`, or -1. */
function closingBrace(text: string, from: number): number {
  let open = 1;
  for (let i = from; i < text.length && i < from + 1024; i++) {
    if (text[i] === '$' && text[i + 1] === '$') i++;
    else if (text[i] === '$' && text[i + 1] === '{') {
      open++;
      i++;
    } else if (text[i] === '}' && --open === 0) return i;
  }
  return -1;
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
  vars: EnvVars = NO_VARS,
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
    const svc: ComposeService = { name, ports: [], published: {}, udpPorts: [], dependsOn: [], envVars: [] };
    services.push(svc);

    for (const item of Array.isArray(def.ports) ? def.ports : []) {
      let host = '';
      let container = '';
      let protocol: string | undefined;
      if (isDict(item)) {
        protocol = interpolate(asText(item.protocol), vars);
        host = interpolate(asText(item.published), vars);
        container = interpolate(asText(item.target), vars);
      } else {
        // [ip:]host:container[/protocol]; a single number publishes on a random host port.
        const m = /^(?:.*:)?([\d-]*):([\d-]+)(?:\/(\w+))?$/.exec(interpolate(asText(item), vars).trim());
        if (m) [, host, container, protocol] = m;
      }
      const hostPorts = portRange(host);
      const containerPorts = portRange(container);
      if (protocol?.toLowerCase() === 'udp') {
        svc.udpPorts.push(...hostPorts);
        continue;
      }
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
      const used = new Set<string>();
      const value = interpolate(v, vars, used);
      // A secret that a variable brings in must not show under a harmless name: show the variable's name instead.
      const leaks = [...used].some((u) => vars.secrets.has(u));
      const entry = makeEntry(k, leaks ? v : value, sourceFile, name, value);
      if (leaks) entry.isSecret = true;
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
