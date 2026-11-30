// Central CORS layer for the Node entry points (server.js, api/index.js).
//
// CORS_ORIGIN   "*" (default) or a comma-separated allow-list of origins,
//               e.g. "https://anivexa.app,http://localhost:3000".
//               With a list, the request's Origin is echoed back only if it matches.
// CORS_ENABLED  set to false/0/off/no to disable this layer entirely.

const ENABLED = !["false", "0", "off", "no"].includes(
  String(process.env.CORS_ENABLED ?? "true").trim().toLowerCase()
);

const ALLOWED = String(process.env.CORS_ORIGIN ?? "*")
  .split(",")
  .map((s) => s.trim().replace(/\/$/, ""))
  .filter(Boolean);
const ALLOW_ALL = ALLOWED.length === 0 || ALLOWED.includes("*");

const EXPOSE = "Content-Length, Content-Range, Content-Type, Accept-Ranges, ETag";
const MAX_AGE = "86400";

function addVary(res, value) {
  const current = String(res.getHeader("Vary") ?? "");
  if (current.split(",").some((v) => v.trim().toLowerCase() === value.toLowerCase())) return;
  res.setHeader("Vary", current ? `${current}, ${value}` : value);
}

// Sets CORS headers on a Node ServerResponse. Safe to call more than once
// (call it again after copying a worker Response's headers so ours win).
export function applyCors(req, res) {
  if (!ENABLED) return;

  if (ALLOW_ALL) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else {
    const origin = String(req.headers.origin ?? "").replace(/\/$/, "");
    addVary(res, "Origin");
    if (origin && ALLOWED.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
    } else {
      res.removeHeader("Access-Control-Allow-Origin");
    }
  }

  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    req.headers["access-control-request-headers"] || "*"
  );
  res.setHeader("Access-Control-Expose-Headers", EXPOSE);
  res.setHeader("Access-Control-Max-Age", MAX_AGE);
  if (req.headers["access-control-request-headers"]) addVary(res, "Access-Control-Request-Headers");
}

// Answers a preflight. Returns true if the request was handled.
export function handlePreflight(req, res) {
  if (!ENABLED || req.method !== "OPTIONS") return false;
  applyCors(req, res);
  res.statusCode = 204;
  res.setHeader("Content-Length", "0");
  res.end();
  return true;
}
