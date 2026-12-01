import worker from "../index.js";
import { installGlobalProxy } from "../core/proxy.js";
import { applyCors, handlePreflight } from "../core/cors.js";

export default async function handler(req, res) {
  applyCors(req, res);
  if (handlePreflight(req, res)) return;
  await installGlobalProxy(); // no-op unless PROXY_URL is set

  const host = req.headers["host"] ?? "localhost";
  const url = `https://${host}${req.url}`;

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : null;

  const request = new Request(url, {
    method: req.method,
    headers: req.headers,
    body: body?.length ? body : undefined,
    duplex: "half",
  });

  const response = await worker.fetch(request, {});

  res.statusCode = response.status;
  for (const [k, v] of response.headers) res.setHeader(k, v);
  applyCors(req, res); // re-assert: worker headers must not override CORS policy

  const buf = await response.arrayBuffer();
  res.end(Buffer.from(buf));
}
