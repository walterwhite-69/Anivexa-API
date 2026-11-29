// Response compression for the Node dev server (server.js).
// Brotli when the client accepts it, gzip otherwise.
//
//   COMPRESSION=true          turn it on (anything else = off)
//   COMPRESSION_QUALITY=6     Brotli 0-11 / gzip 1-9 (clamped per algorithm)
import { brotliCompress, gzip, constants } from "node:zlib";
import { promisify } from "node:util";

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const MIN_BYTES = 1024;
const DEFAULT_QUALITY = 6;
const COMPRESSIBLE = /^(?:text\/|application\/(?:json|javascript|xml)|image\/svg\+xml)/i;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function compressionEnabled() {
  return String(process.env.COMPRESSION ?? "").trim().toLowerCase() === "true";
}

export function compressionQuality() {
  const value = Number.parseInt(process.env.COMPRESSION_QUALITY ?? "", 10);
  return Number.isFinite(value) ? value : DEFAULT_QUALITY;
}

// "gzip, br;q=0.8, *;q=0" -> "br" | "gzip" | null. Honors q=0 (refused).
export function pickEncoding(header = "") {
  const weights = new Map();
  for (const part of String(header).split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";").map((piece) => piece.trim());
    if (!name) continue;
    const q = params.find((param) => param.startsWith("q="));
    weights.set(name, q ? Number(q.slice(2)) : 1);
  }
  const accepts = (name) => (weights.get(name) ?? weights.get("*") ?? 0) > 0;
  if (accepts("br")) return "br";
  if (accepts("gzip")) return "gzip";
  return null;
}

// Never throws: on any problem the original body is returned untouched.
// `vary` is true whenever the response *could* differ by Accept-Encoding,
// so shared caches keep compressed and plain copies apart.
export async function compress({ acceptEncoding, method, status, contentType, contentEncoding, body }) {
  const plain = { body, encoding: null, vary: false };
  if (!compressionEnabled() || !COMPRESSIBLE.test(contentType ?? "")) return plain;

  const varied = { ...plain, vary: true };
  if (method === "HEAD" || status === 204 || status === 304) return varied;
  if (contentEncoding || body.length < MIN_BYTES) return varied;

  const encoding = pickEncoding(acceptEncoding);
  if (!encoding) return varied;

  try {
    const quality = compressionQuality();
    const out = encoding === "br"
      ? await brotliAsync(body, {
          params: {
            [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
            [constants.BROTLI_PARAM_QUALITY]: clamp(quality, 0, 11),
            [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
          },
        })
      : await gzipAsync(body, { level: clamp(quality, 1, 9) });
    return out.length < body.length ? { body: out, encoding, vary: true } : varied;
  } catch {
    return varied;
  }
}

// Sets Content-Encoding / Vary / Content-Length on a node:http response.
export function applyCompression(res, result) {
  if (result.vary) {
    const existing = String(res.getHeader("Vary") ?? "");
    if (!/(^|,)\s*accept-encoding\s*(,|$)/i.test(existing)) {
      res.setHeader("Vary", existing ? `${existing}, Accept-Encoding` : "Accept-Encoding");
    }
  }
  if (result.encoding) {
    res.setHeader("Content-Encoding", result.encoding);
    res.setHeader("Content-Length", result.body.length);
  }
}
