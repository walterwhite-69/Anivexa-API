// Optional outbound proxy.
//
// Set PROXY_URL (e.g. https://host:port or http://user:pass@host:port) and every
// request this server makes to upstream providers goes through it, so providers
// see the proxy's IP instead of the server's. Leave it empty to connect directly.
//
// Two HTTP stacks are in use, and both are covered:
//   - global fetch()  -> routed by installGlobalProxy() below (undici dispatcher)
//   - wreq-js         -> core/wreq.js reads getProxyUrl() when it creates a session
//
// Fail-closed on purpose: an invalid PROXY_URL throws at startup, and if the proxy
// is down, requests fail instead of silently falling back to a direct connection
// (which would expose the real IP).

let cachedRaw;
let cachedUrl = null;
let installing = null;

export function getProxyUrl() {
  const raw = (process.env.PROXY_URL ?? "").trim();
  if (raw === cachedRaw) return cachedUrl;

  if (!raw) {
    cachedRaw = raw;
    cachedUrl = null;
    return null;
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      "PROXY_URL is set but is not a valid URL. Expected http://host:port or https://host:port (optionally with user:pass@)."
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `PROXY_URL must start with http:// or https:// (got "${parsed.protocol}//").`
    );
  }

  cachedRaw = raw;
  cachedUrl = raw;
  return cachedUrl;
}

// Hosts that must never go through the proxy: local traffic and the Redis cache
// (no reason to send cache reads/writes through a metered proxy).
function bypassHosts() {
  const hosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  try {
    const redis = process.env.UPSTASH_REDIS_REST_URL;
    if (redis) hosts.add(new URL(redis).hostname.toLowerCase());
  } catch {
    /* ignore a malformed Redis URL here; smartcache reports it */
  }
  return hosts;
}

// Route all global fetch() calls through the proxy. Idempotent; a no-op when
// PROXY_URL is unset. Call once at startup (server.js) or before the first
// request (serverless handler).
export function installGlobalProxy() {
  if (installing) return installing;

  installing = (async () => {
    const url = getProxyUrl();
    if (!url) return false;

    const { Agent, ProxyAgent, Dispatcher, setGlobalDispatcher } = await import("undici");

    // Sends each request through the proxy unless its host is on the bypass list.
    class ProxyRouter extends Dispatcher {
      constructor(proxyUrl, bypass) {
        super();
        this.direct = new Agent();
        this.proxied = new ProxyAgent(proxyUrl);
        this.bypass = bypass;
      }
      dispatch(opts, handler) {
        let host = "";
        try {
          host = new URL(String(opts.origin)).hostname.toLowerCase();
        } catch {
          /* unknown origin -> use the proxy (fail closed) */
        }
        const target = this.bypass.has(host) ? this.direct : this.proxied;
        return target.dispatch(opts, handler);
      }
      async close() {
        await Promise.all([this.direct.close(), this.proxied.close()]);
      }
      async destroy(err) {
        await Promise.all([this.direct.destroy(err), this.proxied.destroy(err)]);
      }
    }

    setGlobalDispatcher(new ProxyRouter(url, bypassHosts()));

    // Never print the full URL: it can contain credentials or an access token.
    const { protocol, port } = new URL(url);
    console.log(`Outbound proxy enabled (${protocol}//…${port ? ":" + port : ""}) — credentials hidden`);
    return true;
  })();

  // Allow a retry if setup failed, rather than caching the rejection forever.
  installing.catch(() => {
    installing = null;
  });
  return installing;
}
