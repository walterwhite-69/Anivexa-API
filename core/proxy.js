// Optional outbound proxy.
//
// Set PROXY_URL and every request this server makes to upstream providers goes
// through it, so providers see the proxy's IP instead of the server's. Leave it
// empty to connect directly.
//
// Supported schemes:
//   socks5://[user:pass@]host:port   SOCKS5 (hostnames are resolved by the proxy)
//   socks5h://[user:pass@]host:port  same as socks5:// (kept for compatibility)
//   http://  / https://              HTTP(S) proxy (CONNECT tunnelling)
// SOCKS4 is not supported.
//
// Two HTTP stacks are in use, and both are covered:
//   - global fetch()  -> routed by installGlobalProxy() below (undici dispatcher)
//   - wreq-js         -> core/wreq.js reads getProxyUrl() when it creates a session
//
// Fail-closed on purpose: an invalid PROXY_URL throws at startup, and if the proxy is
// down, requests fail instead of silently falling back to a direct connection
// (which would expose the real IP).

let cachedRaw;
let cachedUrl = null;
let installing = null;

const SOCKS_PROTOCOLS = new Set(["socks5:", "socks5h:"]);
const HTTP_PROTOCOLS = new Set(["http:", "https:"]);

// Returns the proxy URL to use, or null when PROXY_URL is unset.
// socks5:// is normalised to socks5h:// so wreq-js also resolves hostnames on the
// proxy side (otherwise it would look them up locally and leak the DNS query).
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
      "PROXY_URL is set but is not a valid URL. Expected socks5://host:port (or http(s)://host:port), optionally with user:pass@."
    );
  }
  if (!SOCKS_PROTOCOLS.has(parsed.protocol) && !HTTP_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `PROXY_URL must start with socks5://, http:// or https:// (got "${parsed.protocol}//"). SOCKS4 is not supported.`
    );
  }
  if (SOCKS_PROTOCOLS.has(parsed.protocol) && (!parsed.hostname || !parsed.port)) {
    throw new Error("PROXY_URL must include a host and a port, e.g. socks5://host:1080.");
  }

  cachedRaw = raw;
  cachedUrl = raw.replace(/^socks5:\/\//i, "socks5h://");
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

const decode = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

// undici `connect` function that opens each connection through a SOCKS5 proxy,
// then upgrades to TLS for https:// targets. The destination hostname is sent to the
// proxy as a name (not resolved here), so DNS happens on the proxy side.
async function createSocksConnector(proxyUrl) {
  const { buildConnector } = await import("undici");
  const { SocksClient } = await import("socks");

  const parsed = new URL(proxyUrl);
  const proxy = {
    host: parsed.hostname.replace(/^\[|\]$/g, ""),
    port: Number(parsed.port),
    type: 5,
    ...(parsed.username ? { userId: decode(parsed.username), password: decode(parsed.password) } : {}),
  };

  const tlsConnect = buildConnector({});

  return (opts, callback) => {
    const isHttps = opts.protocol === "https:";
    const hostname = String(opts.hostname).replace(/^\[|\]$/g, "");
    const port = Number(opts.port) || (isHttps ? 443 : 80);

    SocksClient.createConnection({
      proxy,
      command: "connect",
      destination: { host: hostname, port },
      timeout: 30_000,
    })
      .then(({ socket }) => {
        if (!isHttps) return callback(null, socket);
        // TLS over the SOCKS tunnel, with the real target as SNI / certificate name.
        tlsConnect({ ...opts, httpSocket: socket }, (err, tlsSocket) => {
          if (err) socket.destroy();
          callback(err, tlsSocket);
        });
      })
      .catch((err) => callback(err));
  };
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
    const { protocol, port } = new URL(url);

    const proxied = SOCKS_PROTOCOLS.has(protocol)
      ? new Agent({ connect: await createSocksConnector(url) })
      : new ProxyAgent(url);

    // Sends each request through the proxy unless its host is on the bypass list.
    class ProxyRouter extends Dispatcher {
      constructor(proxiedAgent, bypass) {
        super();
        this.direct = new Agent();
        this.proxied = proxiedAgent;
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

    setGlobalDispatcher(new ProxyRouter(proxied, bypassHosts()));

    // Never print the full URL: it can contain credentials or an access token.
    console.log(`Outbound proxy enabled (${protocol}//…${port ? ":" + port : ""}) — credentials hidden`);
    return true;
  })();

  // Allow a retry if setup failed, rather than caching the rejection forever.
  installing.catch(() => {
    installing = null;
  });
  return installing;
}
