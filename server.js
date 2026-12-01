import "dotenv/config";
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import worker from "./index.js";
import { compress, applyCompression } from "./core/compress.js";
import { installGlobalProxy } from "./core/proxy.js";
import { applyCors, handlePreflight } from "./core/cors.js";

const PORT  = Number(process.env.PORT) || 4000;
const BASE  = process.env.BASE_PATH ?? "";
const API_VERSION = "2.3";
const __dir = dirname(fileURLToPath(import.meta.url));

const STATIC = {
  "/":           { file: "docs/landing.html", mime: "text/html" },
  "/docs":       { file: "docs/index.html",   mime: "text/html" },
  "/style.css":  { file: "docs/style.css",    mime: "text/css"  },
  "/logo.svg":   { file: "docs/logo.svg",     mime: "image/svg+xml" },
};

async function serveStatic(req, res, entry) {
  try {
    const text = readFileSync(join(__dir, entry.file), "utf8").replaceAll("{{API_VERSION}}", API_VERSION);
    const contentType = entry.mime + "; charset=utf-8";
    const out = await compress({
      acceptEncoding: req.headers["accept-encoding"],
      method: req.method,
      status: 200,
      contentType,
      body: Buffer.from(text, "utf8"),
    });
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "no-cache");
    applyCompression(res, out);
    res.writeHead(200);
    res.end(out.body);
  } catch {
    if (res.headersSent) return res.end();
    res.writeHead(404);
    res.end("Not found");
  }
}

async function nodeToRequest(req) {
  const host     = req.headers["host"] ?? `localhost:${PORT}`;
  const stripped = BASE && req.url.startsWith(BASE) ? req.url.slice(BASE.length) || "/" : req.url;
  const url      = `http://${host}${stripped}`;

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : null;

  return new Request(url, {
    method:  req.method,
    headers: req.headers,
    body:    body?.length ? body : undefined,
    duplex:  "half",
  });
}

const server = http.createServer(async (req, res) => {
  console.log(`→ ${req.method} ${req.url}`);

  applyCors(req, res);
  if (handlePreflight(req, res)) return;

  const pathname = req.url.split("?")[0];
  const staticEntry = STATIC[pathname];

  if (req.method === "GET" && staticEntry) {
    return serveStatic(req, res, staticEntry);
  }

  try {
    const request  = await nodeToRequest(req);
    const response = await worker.fetch(request, { API_VERSION });

    const buf = Buffer.from(await response.arrayBuffer());
    const out = await compress({
      acceptEncoding: req.headers["accept-encoding"],
      method: req.method,
      status: response.status,
      contentType: response.headers.get("content-type"),
      contentEncoding: response.headers.get("content-encoding"),
      body: buf,
    });

    res.statusCode = response.status;
    for (const [k, v] of response.headers) {
      if (out.encoding && k === "content-length") continue;
      res.setHeader(k, v);
    }
    applyCors(req, res); // re-assert: worker headers must not override CORS policy
    applyCompression(res, out);
    res.end(out.body);
  } catch (err) {
    console.error("Unhandled error:", err);
    res.statusCode = 500;
    applyCors(req, res);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: err.message }));
  }
});

try {
  await installGlobalProxy();
} catch (err) {
  // Refuse to start rather than silently connect directly and expose the real IP.
  console.error(`Proxy setup failed: ${err.message}`);
  process.exit(1);
}

server.listen(PORT, () => {
  console.log(`Anivexa dev server → http://localhost:${PORT}`);
});
