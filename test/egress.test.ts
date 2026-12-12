import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

import { configureEgress, flushAllowlistStats, tnFetch, toEgress } from "../src/egress.ts";

const ORIGIN = "https://egress.example.test";
const KEY = "k".repeat(40);
const env = { TN_EGRESS_ORIGIN: ORIGIN, TN_EGRESS_KEY: KEY };

type Seen = { url: string; init: RequestInit };

async function withFetch<T>(respond: () => Response, fn: () => Promise<T>): Promise<{ seen: Seen[]; logs: string[]; result: T | unknown }> {
  const seen: Seen[] = [];
  const logs: string[] = [];
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  const realErr = console.error;
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    seen.push({ url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init });
    return respond();
  }) as typeof fetch;
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => logs.push(a.map(String).join(" "));
  try {
    let result: T | unknown;
    try {
      result = await fn();
    } catch (err) {
      result = err;
    }
    return { seen, logs, result };
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
    console.error = realErr;
  }
}

test("without TN_EGRESS_ORIGIN the URL is unchanged and no header is added", () => {
  configureEgress({});
  const url = new URL("https://api.tiendanube.com/2025-03/1/webhooks?event=order%2Fpaid&per_page=200");
  const out = toEgress(url);
  assert.equal(out.url.href, url.href);
  assert.notEqual(out.url, url);
  assert.deepEqual(out.headers, {});
});

test("with egress only the host changes and the query is kept as is", () => {
  configureEgress({ origin: ORIGIN, key: KEY });
  const url = new URL("https://api.tiendanube.com/2025-03/1/webhooks?event=order%2Fpaid&url=https%3A%2F%2Fx.test%2Fw");
  const out = toEgress(url);
  assert.equal(out.url.href, "https://egress.example.test/2025-03/1/webhooks?event=order%2Fpaid&url=https%3A%2F%2Fx.test%2Fw");
  assert.equal(out.headers["X-Egress-Key"], KEY);
  assert.equal(url.host, "api.tiendanube.com");
  assert.throws(() => toEgress(new URL("https://www.tiendanube.com/apps/authorize/token")));
  configureEgress({});
});

test("invalid config never goes direct and never logs the key", async () => {
  for (const bad of [
    { TN_EGRESS_ORIGIN: "http://egress.example.test", TN_EGRESS_KEY: KEY },
    { TN_EGRESS_ORIGIN: `${ORIGIN}/path`, TN_EGRESS_KEY: KEY },
    { TN_EGRESS_ORIGIN: ORIGIN, TN_EGRESS_KEY: "short" },
    { TN_EGRESS_ORIGIN: ORIGIN },
  ]) {
    const r = await withFetch(() => new Response("{}"), () => tnFetch(bad, "https://api.tiendanube.com/2025-03/1/orders/2"));
    assert.equal((r.result as Error).name, "EgressConfigError");
    assert.equal(r.seen.length, 0);
    assert.ok(r.logs.some((l) => l.includes("tiendanube_egress_config_invalid")));
    assert.ok(!r.logs.some((l) => l.includes(KEY)));
  }
  configureEgress({});
});

test("tnFetch goes through the proxy with the key, keeps auth and does not follow redirects", async () => {
  const r = await withFetch(
    () => new Response("{}", { headers: { "X-Ip-Allowlist": "allowed", "X-Ip-Allowlist-Client-Ip": "203.0.113.7", "X-Egress-Route": "openai-48465" } }),
    () => tnFetch(env, "https://api.tiendanube.com/2025-03/1/orders/2", { headers: { authorization: "Bearer T" } }),
  );
  assert.ok(r.result instanceof Response);
  assert.equal(r.seen[0].url, `${ORIGIN}/2025-03/1/orders/2`);
  const h = new Headers(r.seen[0].init.headers);
  assert.equal(h.get("x-egress-key"), KEY);
  assert.equal(h.get("authorization"), "Bearer T");
  assert.equal(r.seen[0].init.redirect, "manual");
  const s = await withFetch(() => new Response(""), async () => flushAllowlistStats());
  assert.ok(s.logs.some((l) => l.includes('"allowed":1') && l.includes("203.0.113.7") && l.includes('"egressRoute":"openai-48465"') && l.includes('"egress":true')));
  configureEgress({});
});

test("403 blocked → IpBlockedError after a single call", async () => {
  const r = await withFetch(
    () => new Response("", { status: 403, headers: { "X-Ip-Allowlist": "blocked", "X-Ip-Allowlist-Client-Ip": "198.51.100.1" } }),
    () => tnFetch(env, "https://api.tiendanube.com/2025-03/1/orders/2"),
  );
  assert.equal((r.result as Error).name, "IpBlockedError");
  assert.equal(r.seen.length, 1);
  await withFetch(() => new Response(""), async () => flushAllowlistStats());
  configureEgress({});
});

test("proxy rejections are EgressDeniedError, a Tiendanube 401 is just a response", async () => {
  const denied = await withFetch(
    () => new Response("", { status: 401, headers: { "X-Egress-Denied": "key" } }),
    () => tnFetch(env, "https://api.tiendanube.com/2025-03/1/orders/2"),
  );
  assert.equal((denied.result as Error).name, "EgressDeniedError");
  const tn = await withFetch(
    () => new Response("{}", { status: 401 }),
    () => tnFetch(env, "https://api.tiendanube.com/2025-03/1/orders/2"),
  );
  assert.ok(tn.result instanceof Response && tn.result.status === 401);
  await withFetch(() => new Response(""), async () => flushAllowlistStats());
  configureEgress({});
});

test("api.tiendanube.com calls only go through tnFetch", async () => {
  const dir = new URL("../src/", import.meta.url);
  for (const f of await readdir(dir)) {
    if (!f.endsWith(".ts") || f === "egress.ts") continue;
    const src = await readFile(new URL(f, dir), "utf8");
    // Every literal API URL has to be the argument of tnFetch(env, ...) or a URL built and passed to it.
    for (const m of src.matchAll(/await fetch\(\s*([^,]+)/g)) {
      assert.ok(!m[1].includes("api.tiendanube.com"), `${f}: direct fetch to the API`);
    }
    if (src.includes("api.tiendanube.com")) assert.ok(src.includes("tnFetch("), `${f}: API URL without tnFetch`);
  }
});
