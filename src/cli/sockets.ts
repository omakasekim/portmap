export interface RawSocket {
  /** 0 when the owner is not visible to this user. */
  pid: number;
  port: number;
  address: string;
  command: string;
}

function splitAddress(text: string, anyAddress: string): { address: string; port: number } | null {
  const m = /^(?:\[([^\]]+)\]|(.*)):(\d+)$/.exec(text);
  if (!m) return null;
  const host = (m[1] ?? m[2]).replace(/%.*$/, '');
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return null;
  return { address: host === '*' || host === '' ? anyAddress : host, port };
}

/** Parses `lsof -F pctn` output. */
export function parseLsof(text: string): RawSocket[] {
  const out: RawSocket[] = [];
  let pid = 0;
  let command = 'process';
  let any = '0.0.0.0';
  for (const line of text.split('\n')) {
    const value = line.slice(1);
    if (line[0] === 'p') [pid, command] = [Number(value) || 0, 'process'];
    else if (line[0] === 'c') command = value.trim() || 'process';
    else if (line[0] === 'f') any = '0.0.0.0';
    else if (line[0] === 't') any = value === 'IPv6' ? '::' : '0.0.0.0';
    else if (line[0] === 'n' && pid > 0) {
      const at = splitAddress(value.trim(), any);
      if (at) out.push({ pid, port: at.port, address: at.address, command });
    }
  }
  return out;
}

/** Parses `ss -tlnp` output. Rows of other users carry no process. */
export function parseSs(text: string): RawSocket[] {
  const out: RawSocket[] = [];
  for (const line of text.split('\n')) {
    const m = /^LISTEN\s+\d+\s+\d+\s+(\S+)\s+\S+\s*(.*)$/.exec(line.trim());
    const at = m && splitAddress(m[1], '::');
    if (!m || !at) continue;
    const users = Array.from(m[2].matchAll(/\("([^"]*)",pid=(\d+)/g));
    if (users.length === 0) out.push({ pid: 0, port: at.port, address: at.address, command: 'unknown process' });
    for (const u of users) out.push({ pid: Number(u[2]), port: at.port, address: at.address, command: u[1] });
  }
  return out;
}

export interface ProcessMetrics {
  cpuPct: number;
  memMb: number;
  command: string;
}

/** Parses `ps -o pid=,pcpu=,rss=,comm=`. Some locales print a decimal comma. */
export function parsePs(text: string): Map<number, ProcessMetrics> {
  const out = new Map<number, ProcessMetrics>();
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+([\d.,]+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    out.set(Number(m[1]), {
      cpuPct: Number(m[2].replace(',', '.')) || 0,
      memMb: Math.round(Number(m[3]) / 1024),
      command: m[4].trim().split('/').pop() || m[4].trim(),
    });
  }
  return out;
}

/** The TCP host ports in the Ports column of `docker ps`: "0.0.0.0:8000-8002->8000-8002/tcp, 0.0.0.0:53->53/udp". */
export function parseDockerPorts(text: string): number[] {
  const ports = new Set<number>();
  for (const m of text.matchAll(/:(\d{1,5})(?:-(\d{1,5}))?->[\d-]+(?:\/(\w+))?/g)) {
    if (m[3] !== undefined && m[3] !== 'tcp') continue;
    for (let p = Number(m[1]); p <= Math.min(65535, Number(m[2] ?? m[1])); p++) ports.add(p);
  }
  return [...ports];
}
