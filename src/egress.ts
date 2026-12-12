/**
 * Optional fixed-IP egress for Tiendanube API calls (Tiendanube IP Allowlist).
 *
 * Tiendanube requires apps to call the API from IPs registered in the app's allowlist. Workers have no fixed
 * IP, so when TN_EGRESS_ORIGIN is set every call to api.tiendanube.com goes through a reverse proxy with a
 * fixed IP (upstream fixed to https://api.tiendanube.com), authenticated with the X-Egress-Key header.
 *
 * - TN_EGRESS_ORIGIN unset → direct calls (previous behavior).
 * - TN_EGRESS_ORIGIN / TN_EGRESS_KEY invalid → every API call fails with EgressConfigError; never falls back
 *   to direct (with the allowlist block on, a direct call would be a 403).
 * - The OAuth token exchange (www.tiendanube.com) is not covered by the allowlist and always goes direct.
 * - 403 + X-Ip-Allowlist: blocked → IpBlockedError. Tiendanube asks not to retry these automatically.
 * - Proxy's own rejections carry X-Egress-Denied (key|route) → EgressDeniedError.
 */

export const TN_API_HOST = "api.tiendanube.com";

type Active = { protocol: string; host: string; key: string } | { broken: string } | null;
let active: Active = null;

export class EgressConfigError extends Error {
  constructor(reason: string) {
    super(`tiendanube_egress_misconfigured: ${reason}`);
    this.name = "EgressConfigError";
  }
}

export class IpBlockedError extends Error {
  readonly clientIp: string | null;
  constructor(path: string, clientIp: string | null) {
    super(`tiendanube_ip_blocked: ${path} from ${clientIp ?? "unknown ip"}`);
    this.name = "IpBlockedError";
    this.clientIp = clientIp;
  }
}

export class EgressDeniedError extends Error {
  readonly reason: string;
  constructor(path: string, reason: string, status: number) {
    super(`tiendanube_egress_denied: ${reason} (HTTP ${status}) ${path}`);
    this.name = "EgressDeniedError";
    this.reason = reason;
  }
}

export const isEgressError = (err: unknown): err is IpBlockedError | EgressDeniedError | EgressConfigError =>
  err instanceof IpBlockedError || err instanceof EgressDeniedError || err instanceof EgressConfigError;

function invalid(reason: string): void {
  active = { broken: reason };
  // Never log the key.
  console.error(JSON.stringify({ level: "error", event: "tiendanube_egress_config_invalid", reason }));
}

/** Never throws. */
export function configureEgress(cfg: { origin?: unknown; key?: unknown }): void {
  const origin = typeof cfg.origin === "string" ? cfg.origin.trim() : "";
  if (!origin) {
    active = null;
    return;
  }
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return invalid("TN_EGRESS_ORIGIN is not a valid URL");
  }
  if (u.protocol !== "https:") return invalid("TN_EGRESS_ORIGIN must be https");
  if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash || u.username || u.password) {
    return invalid("TN_EGRESS_ORIGIN must be scheme and host only");
  }
  if (typeof cfg.key !== "string" || cfg.key.length < 32) {
    return invalid("TN_EGRESS_KEY missing or shorter than 32 chars");
  }
  active = { protocol: u.protocol, host: u.host, key: cfg.key };
}

export function egressActive(): boolean {
  return active !== null && !("broken" in active);
}

/** Transport URL (a new URL; the original is untouched) plus extra headers for the proxy. */
export function toEgress(url: URL): { url: URL; headers: Record<string, string> } {
  if (active === null) return { url: new URL(url.href), headers: {} };
  if ("broken" in active) throw new EgressConfigError(active.broken);
  if (url.host !== TN_API_HOST) throw new Error(`toEgress: unexpected host ${url.host}`);
  const u = new URL(url.href);
  u.protocol = active.protocol;
  u.host = active.host;
  return { url: u, headers: { "X-Egress-Key": active.key } };
}

let counts: Record<string, number> = {};
let lastClientIp: string | null = null;
let lastRoute: string | null = null;

export function checkAllowlist(res: Response, url: URL): void {
  const denied = res.headers.get("x-egress-denied");
  if (denied) throw new EgressDeniedError(url.pathname, denied, res.status);
  const status = res.headers.get("x-ip-allowlist");
  const clientIp = res.headers.get("x-ip-allowlist-client-ip");
  const route = res.headers.get("x-egress-route");
  if (route) lastRoute = route;
  // Without the allowlist header we still count it: Tiendanube omits it when the app's list is empty.
  const k = status || "no_header";
  counts[k] = (counts[k] ?? 0) + 1;
  if (clientIp) lastClientIp = clientIp;
  if (status === "would-block" || status === "blocked") {
    console.log(JSON.stringify({ ipAllowlist: status, path: url.pathname, clientIp }));
  }
  if (res.status === 403 && status === "blocked") throw new IpBlockedError(url.pathname, clientIp);
}

export function flushAllowlistStats(): void {
  if (Object.keys(counts).length > 0) {
    console.log(JSON.stringify({ ipAllowlist: counts, clientIp: lastClientIp, egressRoute: lastRoute, egress: egressActive() }));
  }
  counts = {};
  lastClientIp = null;
  lastRoute = null;
}

/**
 * fetch() for api.tiendanube.com. Configures egress from env, does not follow redirects (following one could
 * send the token directly, outside the registered IP) and throws the egress errors above.
 */
export async function tnFetch(
  env: { TN_EGRESS_ORIGIN?: unknown; TN_EGRESS_KEY?: unknown },
  url: string | URL,
  init: RequestInit = {},
): Promise<Response> {
  configureEgress({ origin: env.TN_EGRESS_ORIGIN, key: env.TN_EGRESS_KEY });
  const target = new URL(typeof url === "string" ? url : url.href);
  const egress = toEgress(target);
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(egress.headers)) headers.set(name, value);
  const res = await fetch(egress.url.href, { ...init, headers, redirect: "manual" });
  try {
    checkAllowlist(res, target);
  } catch (err) {
    await res.body?.cancel().catch(() => {});
    throw err;
  }
  return res;
}
