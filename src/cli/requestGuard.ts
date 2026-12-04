/**
 * Guards the local portmap API (`/api/*`) against requests made by other
 * websites open in the same browser:
 *
 * - DNS rebinding: a hostile domain re-pointed at 127.0.0.1 still sends its own
 *   name in the Host header, so only loopback names on our port are accepted.
 * - CSRF: browsers let any page send "simple" cross-origin POSTs (e.g.
 *   `text/plain`) without a preflight. Cross-origin requests are rejected via the
 *   Origin header, and state-changing requests must be `application/json`, which
 *   a cross-site page cannot send without a CORS preflight we never approve.
 */
export interface LocalApiRequestInfo {
  method: string;
  host?: string;
  origin?: string;
  contentType?: string;
}

export interface LocalApiGuardResult {
  ok: boolean;
  status: number;
  reason?: string;
}

const LOOPBACK_HOSTNAMES = ['127.0.0.1', 'localhost', '[::1]'] as const;
const SAFE_METHODS = new Set(['GET', 'HEAD']);

export function checkLocalApiRequest(req: LocalApiRequestInfo, port: number): LocalApiGuardResult {
  const allowedHosts = LOOPBACK_HOSTNAMES.map((h) => `${h}:${port}`);
  const host = (req.host ?? '').trim().toLowerCase();
  if (!allowedHosts.includes(host)) {
    return { ok: false, status: 403, reason: 'Host header must be a loopback address on the portmap port' };
  }

  if (req.origin !== undefined && req.origin !== '') {
    const allowedOrigins = allowedHosts.map((h) => `http://${h}`);
    if (!allowedOrigins.includes(req.origin.trim().toLowerCase())) {
      return { ok: false, status: 403, reason: 'Cross-origin requests to the portmap API are not allowed' };
    }
  }

  if (!SAFE_METHODS.has(req.method.toUpperCase())) {
    const mediaType = (req.contentType ?? '').split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      return { ok: false, status: 415, reason: 'State-changing requests must use Content-Type: application/json' };
    }
  }

  return { ok: true, status: 200 };
}
