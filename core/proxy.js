



















let cachedRaw;
let cachedUrl = null;
let installing = null;

const SOCKS_PROTOCOLS = new Set(["socks5:", "socks5h:"]);
const HTTP_PROTOCOLS = new Set(["http:", "https:"]);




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



function bypassHosts() {
  const hosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  try {
    const redis = process.env.UPSTASH_REDIS_REST_URL;
    if (redis) hosts.add(new URL(redis).hostname.toLowerCase());
  } catch {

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

        tlsConnect({ ...opts, httpSocket: socket }, (err, tlsSocket) => {
          if (err) socket.destroy();
          callback(err, tlsSocket);
        });
      })
      .catch((err) => callback(err));
  };
}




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


    console.log(`Outbound proxy enabled (${protocol}//…${port ? ":" + port : ""}) — credentials hidden`);
    return true;
  })();


  installing.catch(() => {
    installing = null;
  });
  return installing;
}
