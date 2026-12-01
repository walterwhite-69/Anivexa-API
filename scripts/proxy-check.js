// Usage: npm run proxy:check
// Prints the IP seen directly vs. through PROXY_URL (for both fetch and wreq-js),
// so you can confirm providers no longer see this machine's IP.
import "dotenv/config";
import { getProxyUrl, installGlobalProxy } from "../core/proxy.js";
import { wreqFetch, closeWreqSessions } from "../core/wreq.js";

const CHECK_URL = process.env.IP_CHECK_URL || "https://api.ipify.org";
const ip = async (get) => {
  try {
    return (await (await get()).text()).trim();
  } catch (e) {
    return `error: ${e.cause?.code ?? e.message}`;
  }
};

try {
  if (!getProxyUrl()) {
    console.log("PROXY_URL is not set — requests use this machine's own IP.");
    process.exit(0);
  }
  const direct = await ip(() => fetch(CHECK_URL)); // measured before the proxy is installed
  await installGlobalProxy();
  const viaFetch = await ip(() => fetch(CHECK_URL));
  const viaWreq = await ip(() => wreqFetch(CHECK_URL));
  await closeWreqSessions();

  console.log(`Direct IP:              ${direct}`);
  console.log(`Via proxy (fetch):      ${viaFetch}`);
  console.log(`Via proxy (wreq-js):    ${viaWreq}`);

  const bad = (v) => v.startsWith("error:");
  if (bad(viaFetch) || bad(viaWreq)) {
    console.log("\n✖ The proxy did not work — check PROXY_URL and that the proxy is reachable.");
    process.exitCode = 1;
  } else if (viaFetch === direct || viaWreq === direct) {
    console.log("\n✖ A request still shows your real IP.");
    process.exitCode = 1;
  } else {
    console.log("\n✔ Providers see the proxy's IP, not yours.");
  }
} catch (e) {
  console.error(`Proxy check failed: ${e.message}`);
  process.exitCode = 1;
}
