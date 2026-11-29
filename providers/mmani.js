import { getMedia } from "../core/anilist.js";
import {
  UA,
  buildTitleSearchQueries,
  buildTitles,
  decodeEntities,
  episodeMeta,
  expectedCount,
  findTopSlugs,
  getPrequelOffset,
  json,
  selectSeries,
  stripTags,
} from "../core/new-provider-utils.js";
import { get, set, isFresh, SHOW_IDENTITY_TTL } from "../core/smartcache.js";

const DEFAULT_BASE = "https://mmani.bluesagenaturals.com";
const DEFAULT_HLS_BASE = "https://play.anien.top/hls/mmani2";
const REQUEST_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 8_000;
const SEARCH_CACHE_TTL = 2 * 60_000;

function base() {
  return (process.env.MMANI_BASE_URL || DEFAULT_BASE).replace(/\/+$/, "");
}

function servers() {
  const list = String(process.env.MMANI_SERVERS || "10").split(",").map((value) => value.trim()).filter(Boolean);
  return list.length ? list : ["10"];
}

function manualId(anilistId) {
  for (const pair of String(process.env.MMANI_ID_MAP || "").split(",")) {
    const [anilist, mmani] = pair.split(":").map((part) => part.trim());
    if (anilist === String(anilistId) && /^\d+$/.test(mmani ?? "")) return mmani;
  }
  return null;
}

const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

function mmaniError(response, path, body) {
  const error = new Error(`MMani HTTP ${response.status}: ${path}`);
  error.status = response.status;
  error.rawBody = String(body ?? "").slice(0, 1200);
  return error;
}

function extraHeaders() {
  try {
    const parsed = JSON.parse(process.env.MMANI_HEADERS || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch { return {}; }
}

async function transport(url, headers, warm = [], plain = false) {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  if (!plain && (process.env.MMANI_TRANSPORT || "wreq") !== "fetch") {
    try {
      const { wreqFetch } = await import("../core/wreq.js");

      return await wreqFetch(url.href, { session: "mmani", headers, signal, warm: warm.map((item) => ({ url: item, headers: NAVIGATION_HEADERS() })) });
    } catch (error) {
      if (process.env.MMANI_DEBUG) console.error("[mmani] wreq failed, falling back to fetch:", error.message);
    }
  }
  return fetch(url, { headers, signal });
}

const NAVIGATION_HEADERS = () => ({
  "User-Agent": BROWSER_UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Upgrade-Insecure-Requests": "1",
  ...extraHeaders(),
});

function setCookiesOf(response) {
  try {
    return (response.headers?.getSetCookie?.() ?? []).map((cookie) => String(cookie).split(";")[0].trim()).filter(Boolean);
  } catch { return []; }
}

export async function mmaniRequest(pathOrUrl, { params, headers = {}, xhr = false, exact = false, plain = false, warm = [] } = {}) {
  const url = new URL(pathOrUrl, `${base()}/`);
  for (const [name, value] of Object.entries(params ?? {})) url.searchParams.set(name, String(value));
  let requestHeaders;
  if (exact) {
    requestHeaders = { ...headers };
  } else if (xhr) {
    requestHeaders = {
      "User-Agent": BROWSER_UA,
      Accept: "application/json, text/javascript, text/html, */*; q=0.01",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: `${base()}/`,
      "X-Requested-With": "XMLHttpRequest",
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "same-origin",
      ...headers,
    };
  } else {
    requestHeaders = {
      "User-Agent": BROWSER_UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: `${base()}/`,
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "same-origin",
      "Upgrade-Insecure-Requests": "1",
      ...headers,
    };
  }
  Object.assign(requestHeaders, extraHeaders());
  const response = await transport(url, requestHeaders, warm, plain);
  const body = await response.text();
  if (!response.ok) throw mmaniError(response, url.pathname, body);
  return { body, cookies: setCookiesOf(response) };
}

export async function mmaniFetch(pathOrUrl, options) {
  return (await mmaniRequest(pathOrUrl, options)).body;
}

const ATTRS = `((?:[^>"']|"[^"]*"|'[^']*')*)`;

function attribute(attributes, name) {
  const match = String(attributes).match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
  return match ? decodeEntities(match[1] ?? match[2] ?? "") : "";
}

function slugify(value) {
  return String(value).toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function classText(inner, className) {
  const match = inner.match(new RegExp(`<([a-z][a-z0-9]*)\\b[^>]*class=["'][^"']*\\b${className}\\b[^"']*["'][^>]*>([\\s\\S]*?)</\\1>`, "i"));
  return match ? stripTags(match[2]) : "";
}

export function anilistIdFromImage(src) {
  const match = String(src ?? "").match(/anilistcdn\/media\/anime\/cover\/[^/]+\/bx?(\d+)-/i);
  return match ? Number(match[1]) : null;
}

export function parseSearchResults(html) {
  const results = [];
  const seen = new Set();
  for (const match of String(html).matchAll(new RegExp(`<a\\b${ATTRS}>([\\s\\S]*?)</a>`, "gi"))) {
    const href = attribute(match[1], "href");

    const id = href.match(/\/up\/(\d+)\/?(?:[?#].*)?$/)?.[1];
    if (!id || seen.has(id)) continue;
    const inner = match[2];
    const imgTag = inner.match(new RegExp(`<img\\b${ATTRS}>`, "i"))?.[1] ?? "";
    const title = classText(inner, "ext-json-name") || attribute(match[1], "title").trim() || stripTags(inner);
    if (!title) continue;
    const badge = classText(inner, "ext-json-noti").match(/(\d+)\s*\/\s*(\d+|\?)/);
    const src = attribute(imgTag, "src");
    seen.add(id);
    results.push({
      id,
      title,
      image: src || undefined,
      anilistId: anilistIdFromImage(src),
      released: badge ? Number(badge[1]) : null,
      total: badge && /^\d+$/.test(badge[2]) ? Number(badge[2]) : null,
      year: Number(classText(inner, "ext-json-year")) || null,
      format: classText(inner, "ext-json-season") || null,
    });
  }
  return results;
}

const TITLE_KEYS = ["postname", "title", "name", "title_en", "titleEn", "english", "romaji", "anime_title"];
const ID_KEYS = ["postid", "id", "ID", "post_id", "postId", "series_id", "seriesId"];
const URL_KEYS = ["url", "link", "href", "permalink", "path"];
const IMAGE_KEYS = ["ani_cover_large", "image", "img", "thumb", "thumbnail", "cover", "poster", "poster_url", "cover_url", "coverImage"];
const ANILIST_KEYS = ["anilist_id", "anilistId", "al_id", "aniId", "anilist"];

function pick(object, keys) {
  for (const key of keys) if (object[key] != null && object[key] !== "") return object[key];
  return undefined;
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (value && typeof value === "object") {
    return value.english ?? value.romaji ?? value.userPreferred ?? value.extraLarge ?? value.large ?? value.medium ?? null;
  }
  return null;
}

export function parseSearchJson(value) {
  const results = [];
  const seen = new Set();
  const push = (result) => { if (!seen.has(result.id)) { seen.add(result.id); results.push(result); } };
  const visit = (node) => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (typeof node === "string") {
      if (node.includes("<") && /ext-json-item|\/up\/\d+/.test(node)) parseSearchResults(node).forEach(push);
      return;
    }
    if (!node || typeof node !== "object") return;
    const title = textOf(pick(node, TITLE_KEYS));
    const link = textOf(pick(node, URL_KEYS)) ?? "";
    const rawId = pick(node, ID_KEYS);
    const id = link.match(/\/up\/(\d+)/)?.[1] ?? (/^\d+$/.test(String(rawId ?? "")) ? String(rawId) : null);
    if (title && id) {
      const image = textOf(pick(node, IMAGE_KEYS)) ?? undefined;
      const alRaw = Number(pick(node, ANILIST_KEYS));

      const badge = Object.values(node).find((entry) => typeof entry === "string" && /^\s*\d+\s*\/\s*(?:\d+|\?)\s*$/.test(entry))?.match(/(\d+)\s*\/\s*(\d+|\?)/);
      push({
        id,
        title: stripTags(title),
        image,
        anilistId: alRaw > 0 ? alRaw : anilistIdFromImage(image),
        released: badge ? Number(badge[1]) : null,
        total: badge && /^\d+$/.test(badge[2]) ? Number(badge[2]) : null,
        year: Number(node.postyear ?? node.year) || null,
        format: textOf(node.anitypes ?? node.format ?? node.type) || null,
      });
      return;
    }
    Object.values(node).forEach(visit);
  };
  visit(value);
  return results;
}

export function parseSearchResponse(text) {
  const body = String(text ?? "").trim();
  if (/^[[{]/.test(body)) {
    try { return parseSearchJson(JSON.parse(body)); } catch {  }
  }
  return parseSearchResults(body);
}

export function describePage(html) {
  const text = String(html ?? "");
  return {
    bytes: text.length,
    title: stripTags(text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").slice(0, 100),
    resultMarkup: /ext-json-item/.test(text),
    gridContainer: /ext-json-grid|results-grid/.test(text),
    playerMarkup: /video-server-button|playsub\.php/.test(text),
    episodeLinks: (text.match(/\/watch\/\?[^"'\s<>]*slug=/g) ?? []).length,
    looksBlocked: /just a moment|cf-challenge|attention required|captcha|access denied/i.test(text),
  };
}

export function watchPath(id, slug, server) {
  return `/up/${id}/watch/?server=${encodeURIComponent(server)}&slug=${encodeURIComponent(slug)}`;
}

function padSlug(number) {
  return String(number).padStart(2, "0");
}

export function parseEpisodes(html, id) {
  const byNumber = new Map();
  const pattern = /\/up\/(\d+)\/watch\/?\?([^"'\s<>]+)/gi;
  for (const match of String(html).matchAll(pattern)) {
    if (String(match[1]) !== String(id)) continue;
    const query = new URLSearchParams(decodeEntities(match[2]));
    const slug = query.get("slug");
    if (!slug || !/^\d+$/.test(slug)) continue;
    const number = Number(slug);
    if (!Number.isInteger(number) || number < 1 || byNumber.has(number)) continue;
    byNumber.set(number, { number, slug, title: `Episode ${number}`, hasSub: true });
  }
  return [...byNumber.values()].sort((a, b) => a.number - b.number);
}

const FILE_ID = /\b(\d{14}(?:2160|1440|1080|720|480|360)p\d{6,})\b/;
const FILE_ID_GLOBAL = new RegExp(FILE_ID.source, "g");

export function playlistUrlFromFileId(fileId, hlsBase = process.env.MMANI_HLS_BASE || DEFAULT_HLS_BASE) {
  return `${String(hlsBase).replace(/\/+$/, "")}/${Buffer.from(String(fileId), "utf8").toString("base64")}/index.m3u8`;
}

export function fileIdFromPlaylistUrl(url) {
  const encoded = String(url).match(/\/hls\/[^/]+\/([A-Za-z0-9+_=-]+)\/[^/]+\.m3u8/i)?.[1];
  if (!encoded) return null;
  try {
    const decoded = Buffer.from(encoded.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return FILE_ID.test(decoded) ? decoded : null;
  } catch { return null; }
}

function unescapePage(text) {
  return decodeEntities(String(text ?? "").replace(/\\u0026/g, "&").replace(/\\\//g, "/"));
}

export function playerEntry(src, label, pageUrl = base()) {
  let player;
  try { player = new URL(src, pageUrl); } catch { return null; }
  const fileId = player.searchParams.get("url") ?? "";
  if (!FILE_ID.test(fileId)) return null;
  const folder = player.searchParams.get("id") || "mmani2";
  return {
    key: `${player.origin}|${player.searchParams.get("id")}|${fileId}`,
    label: label || null,
    fileId,
    quality: Number(fileId.match(/^\d{14}(\d{3,4})p/)?.[1]) || null,
    playerUrl: player.href,
    origin: player.origin,
    url: playlistUrlFromFileId(fileId, `${player.origin}/hls/${folder}`),
  };
}

export function parseServers(html, pageUrl = base()) {
  const text = unescapePage(html);
  const found = new Map();
  const add = (src, label) => {
    const entry = playerEntry(src, label, pageUrl);
    if (!entry) return;
    const existing = found.get(entry.key);
    if (existing) { if (label && !existing.label) existing.label = label; return; }
    const { key, origin, ...item } = entry;
    found.set(key, item);
  };
  for (const match of text.matchAll(new RegExp(`<button\\b${ATTRS}>([\\s\\S]*?)</button>`, "gi"))) {
    const src = attribute(match[1], "data-src");
    if (/playsub\.php/i.test(src)) add(src, stripTags(match[2]));
  }
  for (const match of text.matchAll(/(?:https?:)?\/\/[^\s"'<>\\]+?playsub\.php\?[^\s"'<>\\]+/gi)) add(match[0], null);
  return [...found.values()].sort((a, b) => (b.quality ?? 0) - (a.quality ?? 0));
}

export function extractPlaylistUrls(text, pageUrl = base()) {
  const normalized = unescapePage(text);
  const urls = [];
  for (const match of normalized.matchAll(/(?:https?:)?\/\/[^\s"'<>\\)]+?\.m3u8(?:\?[^\s"'<>\\)]*)?/gi)) {
    try { urls.push(new URL(match[0], pageUrl).href); } catch {  }
  }
  if (!urls.length) {
    for (const match of normalized.matchAll(FILE_ID_GLOBAL)) urls.push(playlistUrlFromFileId(match[1]));
  }

  const unique = [...new Set(urls)];
  return unique.sort((a, b) => Number(/(?:index|master)\.m3u8/i.test(b)) - Number(/(?:index|master)\.m3u8/i.test(a)));
}

export function extractIframeUrls(html, pageUrl = base()) {
  const urls = [];
  for (const match of String(html).matchAll(new RegExp(`<iframe\\b${ATTRS}>`, "gi"))) {
    const src = attribute(match[1], "src") || attribute(match[1], "data-src");
    if (!src || /^(?:about:|javascript:)/i.test(src)) continue;
    try { urls.push(new URL(src, pageUrl).href); } catch {  }
  }
  return [...new Set(urls)];
}

export function parsePlaylist(text) {
  const body = String(text ?? "");
  if (!body.trimStart().startsWith("#EXTM3U")) return null;
  const lines = body.split(/\r?\n/).map((line) => line.trim());
  const segments = lines.filter((line) => line && !line.startsWith("#"));
  const duration = lines
    .filter((line) => line.startsWith("#EXTINF:"))
    .reduce((sum, line) => sum + (Number.parseFloat(line.slice(8)) || 0), 0);
  const extensions = [...new Set(segments.map((url) => url.split(/[?#]/)[0].split(".").pop()?.toLowerCase()).filter(Boolean))];
  return {
    variant: segments.some((line) => /\.m3u8(?:$|\?)/i.test(line)) || lines.some((line) => line.startsWith("#EXT-X-STREAM-INF")),
    segments: segments.length,
    duration: Math.round(duration),
    segmentExtensions: extensions,
  };
}

const searchCache = new Map();
const searchDiagnostics = new Map();

function queryKey(query) {
  return String(query).trim().replace(/\s+/g, " ").toLowerCase();
}

const DEFAULT_SEARCH = "/ajax.php?search&keyword={q}&page=1&limit=20";
const ALT_BASE = "https://mmani.com";

const TOKEN_HEADER = "X-KF-Req";
const SESSION_TTL = 15 * 60_000;
const siteSessions = new Map();

export function resetMmaniState() {
  siteSessions.clear();
  searchCache.clear();
  searchDiagnostics.clear();
}

export function extractTokenCandidates(html) {
  const text = String(html ?? "");
  const found = [];
  const add = (value) => { if (value && !found.includes(value)) found.push(value); };

  for (const match of text.matchAll(/(?:kf[-_ ]?req|kfreq|req[-_]?(?:id|token)|csrf|nonce|token|x-kf)\W{1,24}([0-9a-f]{24})\b/gi)) add(match[1]);

  const config = text.match(/AppConfig\s*=\s*\{[\s\S]{0,4000}?\}\s*;?/)?.[0] ?? "";
  for (const match of config.matchAll(/\b([0-9a-f]{24})\b/gi)) add(match[1]);

  for (const match of text.matchAll(/["'=]\s*([0-9a-f]{24})\s*["'<]/gi)) add(match[1]);
  return found.slice(0, 6);
}

const VARIANTS = [
  { name: "browser", plain: false, cookie: false },
  { name: "browser+cookie", plain: false, cookie: true },
  { name: "node-fetch+cookie", plain: true, cookie: true },
  { name: "xhr-style", legacy: true },
];

function ajaxRequest(variant, { target, pageUrl, token, cookie }) {
  if (variant.legacy) {
    return mmaniFetch(target, { xhr: true, headers: { Referer: pageUrl, ...(token ? { [TOKEN_HEADER]: token } : {}) } });
  }
  return mmaniFetch(target, {
    exact: true,
    plain: variant.plain,
    headers: {
      "User-Agent": BROWSER_UA,
      Accept: "*/*",
      "Accept-Language": "en-US,en;q=0.9",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      DNT: "1",
      Priority: "u=1, i",
      Referer: pageUrl,
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "same-origin",
      ...(token ? { [TOKEN_HEADER]: token } : {}),
      ...(variant.cookie && cookie ? { Cookie: cookie } : {}),
    },
  });
}

async function ajaxVia(origin, target, pageUrl) {
  const state = siteSessions.get(origin) ?? { working: null, at: 0, loaded: null, pageError: null, failedAt: 0, trace: "" };
  siteSessions.set(origin, state);
  const input = (extra) => ({ target, pageUrl, ...extra });

  if (state.working && Date.now() - state.at < SESSION_TTL) {
    try { return await ajaxRequest(state.working.variant, input(state.working)); } catch (error) {
      if (error.status !== 403) throw error;
      state.working = null;
      state.loaded = null;
    }
  }

  if (!state.loaded) state.pageError = null;
  state.loaded ??= mmaniRequest(pageUrl).then(({ body, cookies }) => ({
    tokens: extractTokenCandidates(body),
    cookie: cookies.join("; "),
    cookieNames: cookies.map((cookie) => cookie.split("=")[0]),
  }), (error) => {
    state.pageError = `page HTTP ${error.status ?? error.message}`;
    return { tokens: [], cookie: "", cookieNames: [] };
  });
  const page = await state.loaded;

  const quick = Date.now() - state.failedAt < 30_000;
  const variants = quick ? VARIANTS.slice(0, 1) : VARIANTS;
  const tokens = quick ? [page.tokens[0] ?? null] : [...page.tokens, null];
  const trace = [];
  let lastError;
  for (const variant of variants) {
    for (const token of tokens) {
      try {
        const body = await ajaxRequest(variant, input({ variant, token, cookie: page.cookie }));
        state.working = { variant, token, cookie: page.cookie };
        state.at = Date.now();
        state.failedAt = 0;
        return body;
      } catch (error) {
        lastError = error;
        trace.push(`${variant.name}${token ? "" : "/no-token"}:${error.status ?? error.message}`);
        if (error.status !== 403) throw error;
      }
    }
  }
  if (!quick) { state.failedAt = Date.now(); state.trace = trace.join(", "); }
  state.loaded = null;
  lastError.message += ` (tried ${state.trace || trace.join(", ")}; ${TOKEN_HEADER} candidate(s) in page: ${page.tokens.length}; page cookies: ${page.cookieNames.join("+") || "none"}${state.pageError ? `; ${state.pageError}` : ""})`;
  throw lastError;
}

async function searchVia(origin, target, encoded) {
  return ajaxVia(origin, target, `${origin}/search/?wd=${encoded}`);
}

export async function fetchAjax(path, pagePath = "/") {
  const run = (origin) => ajaxVia(origin, new URL(path, `${origin}/`).href, new URL(pagePath, `${origin}/`).href);
  try {
    return await run(base());
  } catch (error) {
    if (base() === ALT_BASE) throw error;
    return run(ALT_BASE);
  }
}

export async function fetchSearch(query) {
  const encoded = encodeURIComponent(query).replace(/%20/g, "+");
  const custom = process.env.MMANI_SEARCH_URL;
  const target = (custom || DEFAULT_SEARCH).replaceAll("{q}", encoded);
  try {
    return await searchVia(base(), target, encoded);
  } catch (error) {
    if (custom || base() === ALT_BASE) throw error;
    return searchVia(ALT_BASE, new URL(target, `${ALT_BASE}/`).href, encoded);
  }
}

function cachedSearch(query) {
  const key = queryKey(query);
  const cached = searchCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.promise.then((results) => results.map((result) => ({ ...result })));
  const promise = fetchSearch(query).then((body) => {
    const results = parseSearchResponse(body);
    searchDiagnostics.set(key, { format: /^\s*[[{]/.test(body) ? "json" : "html", parsed: results.length, ...describePage(body), excerpt: String(body).replace(/\s+/g, " ").slice(0, 220) });
    return results;
  }, (error) => {
    searchDiagnostics.set(key, { error: error.message, status: error.status ?? null, excerpt: String(error.rawBody ?? "").slice(0, 160) });
    throw error;
  });
  promise.catch(() => { if (searchCache.get(key)?.promise === promise) searchCache.delete(key); });
  searchCache.set(key, { promise, expiresAt: Date.now() + SEARCH_CACHE_TTL });
  while (searchCache.size > 160) searchCache.delete(searchCache.keys().next().value);
  return promise.then((results) => results.map((result) => ({ ...result })));
}

async function search(query) {
  const results = await cachedSearch(query);
  const bySlug = new Map();
  for (const result of results) {
    const slug = slugify(result.title) || result.id;
    const existing = bySlug.get(slug);

    const key = existing && existing.id !== result.id ? `${slug}-${result.id}` : slug;
    if (!bySlug.has(key)) bySlug.set(key, { ...result, slug: key, text: result.title });
  }
  return [...bySlug.values()];
}

function airedHint(media) {
  const next = Number(media?.nextAiringEpisode?.episode);
  if (next > 1) return next - 1;
  return Number(media?.episodes) || 0;
}

async function scrapeSeries(info, hint = 0) {
  const listed = parseEpisodes(await mmaniFetch(`/up/${info.id}`), info.id);

  const count = Number(info.released) || Number(hint) || 0;
  const upper = Math.max(count, listed.at(-1)?.number ?? 0);
  const byNumber = new Map(listed.map((episode) => [episode.number, episode]));
  for (let number = 1; number <= upper; number++) {
    if (!byNumber.has(number)) {
      byNumber.set(number, { number, slug: padSlug(number), title: `Episode ${number}`, hasSub: true });
    }
  }
  return [...byNumber.values()].sort((a, b) => a.number - b.number);
}

function explainFailure(anilistId, queries) {
  const seen = queries.slice(0, 3).map((query) => `"${query}" -> ${JSON.stringify(searchDiagnostics.get(queryKey(query)) ?? "not searched")}`);
  return [
    `MMani match not found for AniList ${anilistId} on ${base()}.`,
    `Search diagnostics: ${seen.join("; ")}.`,
    `parsed=0 with a JSON/HTML excerpt means the search API changed shape; status 403 "Forbidden" means ajax.php rejected the session cookie / X-KF-Req token (copy the browser's into MMANI_HEADERS to test); other errors mean it is blocked or the domain moved (MMANI_BASE_URL).`,
    `Run "node scripts/mmani-probe.js" for details, or pin the series with MMANI_ID_MAP=${anilistId}:<mmani id>.`,
  ].join(" ");
}

async function resolveSeries(anilistId, ctx = {}) {
  const pinned = manualId(anilistId);
  if (pinned) {
    return { id: pinned, slug: `mmani-${pinned}`, title: `MMani #${pinned}`, mode: "local", offset: 0, score: 1, matchedBy: "manual", released: null };
  }

  const cacheKey = `np:match1:mmani:${anilistId}`;
  const cached = get(cacheKey);
  if (isFresh(cached)) return cached.data;

  const media = ctx.media ?? await getMedia(anilistId);
  const titles = buildTitles(media, ctx.anizip);
  const hint = airedHint(media);
  const wanted = Number(anilistId);

  const exactQueries = buildTitleSearchQueries(titles, 6);
  for (const query of exactQueries) {
    const results = await search(query).catch(() => []);
    const exact = results.find((result) => result.anilistId === wanted);
    if (!exact) continue;
    const episodes = await scrapeSeries(exact, hint).catch(() => []);
    if (!episodes.length) continue;
    const data = { id: exact.id, slug: exact.slug, title: exact.title, mode: "local", offset: 0, score: 1, matchedBy: "anilist-id", released: exact.released, anilistId: exact.anilistId };
    set(cacheKey, data, SHOW_IDENTITY_TTL);
    return data;
  }

  const candidates = await findTopSlugs(titles, search);
  const infoBySlug = new Map(candidates.map((candidate) => [candidate.slug, candidate]));
  const expected = expectedCount(media, ctx.anizip);
  const offset = await getPrequelOffset(anilistId).catch(() => 0);
  const selected = await selectSeries(candidates, (slug) => scrapeSeries(infoBySlug.get(slug), hint), expected, media?.status, offset);
  if (!selected) throw new Error(explainFailure(anilistId, exactQueries));
  const data = {
    id: selected.id, slug: selected.slug, title: selected.title, mode: selected.mode,
    offset, score: selected.score, matchedBy: "fuzzy", released: selected.released ?? null,
    anilistId: selected.anilistId ?? null,
  };
  set(cacheKey, data, SHOW_IDENTITY_TTL);
  return data;
}

function buildEpisodeLists(anilistId, series, providerEpisodes, ctx, expected) {
  const sub = [];
  for (const src of providerEpisodes) {
    const number = series.mode === "offset" ? src.number - series.offset : src.number;
    if (number < 1) continue;
    if (expected && number > expected) continue;
    const meta = episodeMeta(number, ctx);
    sub.push({
      number,
      title: meta.title ?? src.title ?? `Episode ${number}`,
      duration: meta.duration,
      filler: meta.filler,

      uncensored: true,
      description: meta.description,
      image: meta.image,
      airDate: meta.airDate,
      sourceNumber: src.number,
      id: `watch/mmani/${anilistId}/sub/mmani-${number}`,
      audio: "sub",
    });
  }
  return { sub };
}

export async function getEpisodes(anilistId, ctx = {}) {
  const media = ctx.media ?? await getMedia(anilistId);
  const localCtx = { ...ctx, media };
  const series = await resolveSeries(anilistId, localCtx);
  const episodes = await scrapeSeries(series, airedHint(media));
  const expected = expectedCount(media, ctx.anizip);
  return {
    meta: {
      id: series.id,
      title: series.title,
      source: "mmani",
      matchedBy: series.matchedBy,
      matchScore: Number(series.score.toFixed(3)),
      numbering: series.mode,
      episodeOffset: series.mode === "offset" ? series.offset : 0,
    },
    episodes: buildEpisodeLists(anilistId, series, episodes, localCtx, expected),
  };
}

function ajaxJson(body, what) {
  let value;
  try { value = JSON.parse(String(body ?? "").trim()); } catch {
    const error = new Error(`MMani ${what} did not return JSON`);
    error.rawBody = String(body ?? "").slice(0, 1200);
    throw error;
  }
  if (value && !Array.isArray(value) && value.status === false) {
    const error = new Error(`MMani ${what} was rejected: ${value.msg ?? "unknown reason"}`);
    error.rawBody = String(body).slice(0, 1200);
    throw error;
  }
  return value;
}

const listOf = (value) => Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : [];

export function parseEpisodeServers(value) {
  return listOf(value)
    .filter((server) => server && Array.isArray(server.server_data))
    .map((server) => ({
      id: String(server.id),
      name: String(server.server_name ?? `#${server.id}`),
      episodes: server.server_data
        .filter((episode) => episode && episode.slug != null && episode.link)
        .map((episode) => ({ slug: String(episode.slug), name: String(episode.name ?? episode.slug), link: String(episode.link) })),
    }));
}

export function parseEpisodeSources(value) {
  return listOf(value)
    .filter((source) => source && typeof source.link === "string" && source.link)
    .map((source) => ({ link: source.link, label: source.server ? String(source.server) : null }));
}

export function chooseServers(all, wanted = servers()) {
  const picked = wanted.map((id) => all.find((server) => server.id === String(id))).filter(Boolean);
  return picked.length ? picked : all;
}

export function findEpisodeLink(server, number) {
  const slug = padSlug(number);
  const numeric = (value) => /^\d+$/.test(value) && Number(value) === Number(number);
  return server.episodes.find((episode) => episode.slug === slug)
    ?? server.episodes.find((episode) => numeric(episode.slug))
    ?? server.episodes.find((episode) => numeric(episode.name));
}

async function filesFromSource(source, watchUrl) {
  const entry = playerEntry(source.link, source.label, watchUrl);
  if (entry) return [{ url: entry.url, label: entry.label, quality: entry.quality, fileId: entry.fileId, referer: `${entry.origin}/` }];
  if (/\.m3u8(?:[?#]|$)/i.test(source.link)) {
    const url = new URL(source.link, watchUrl);
    return [{ url: url.href, label: source.label, quality: null, fileId: fileIdFromPlaylistUrl(url.href), referer: `${url.origin}/` }];
  }
  const page = new URL(source.link, watchUrl).href;
  const html = await mmaniFetch(page, { headers: { Referer: watchUrl } });
  const buttons = parseServers(html, page);
  const origin = new URL(page).origin;
  if (buttons.length) return buttons.map((item) => ({ url: item.url, label: item.label ?? source.label, quality: item.quality, fileId: item.fileId, referer: `${new URL(item.playerUrl).origin}/` }));
  return extractPlaylistUrls(html, page).map((url) => ({ url, label: source.label, quality: null, fileId: fileIdFromPlaylistUrl(url), referer: `${origin}/` }));
}

export function subtitleUrlFor(fileId, playlistUrl, playlistText) {
  if (!fileId) return null;
  const first = String(playlistText ?? "").split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith("#"));
  if (!first) return null;
  try {
    const segment = new URL(first, playlistUrl);
    if (!segment.pathname.includes(`/${fileId}/`)) return null;
    return new URL("sub.vtt", segment.href.slice(0, segment.href.lastIndexOf("/") + 1)).href;
  } catch { return null; }
}

function playerHeaders(referer) {
  return { "User-Agent": BROWSER_UA, Referer: referer, Origin: new URL(referer).origin };
}

async function probePlaylist(item) {
  try {
    const response = await fetch(item.url, { headers: playerHeaders(item.referer), signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!response.ok) return { playlist: { ok: false, status: response.status }, subtitleUrl: null };
    const text = await response.text();
    const summary = parsePlaylist(text);
    if (!summary) return { playlist: { ok: false, status: response.status, error: "not an m3u8 playlist" }, subtitleUrl: null };
    return { playlist: { ok: true, status: response.status, ...summary }, subtitleUrl: subtitleUrlFor(item.fileId, item.url, text) };
  } catch (error) {
    return { playlist: { ok: false, error: error.message }, subtitleUrl: null };
  }
}

async function probeSubtitle(url, referer) {
  if (!url) return false;
  try {
    const response = await fetch(url, { headers: playerHeaders(referer), signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return response.ok && (await response.text()).replace(/^\uFEFF/, "").trimStart().startsWith("WEBVTT");
  } catch { return false; }
}

async function handleWatch(anilistId, audio, epNum, ctx = {}) {
  if (audio !== "sub") return json({ error: "MMani only provides sub streams" }, 404);
  const series = await resolveSeries(anilistId, ctx);
  const providerEp = series.mode === "offset" ? Number(epNum) + series.offset : Number(epNum);

  const epid = series.anilistId || anilistId;
  const pagePath = watchPath(series.id, padSlug(providerEp), servers()[0]);
  const watchUrl = new URL(pagePath, `${base()}/`).href;

  const listing = parseEpisodeServers(ajaxJson(await fetchAjax(`/ajax.php?episodes&epid=${encodeURIComponent(epid)}`, pagePath), "episode list"));
  if (!listing.length) {
    const error = new Error(`MMani episode list for AniList ${epid} is empty`);
    error.rawBody = JSON.stringify(listing);
    throw error;
  }

  const wanted = chooseServers(listing)
    .map((server) => ({ server, episode: findEpisodeLink(server, providerEp) }))
    .filter((item) => item.episode);
  if (!wanted.length) {
    return json({
      error: `MMani has no episode ${providerEp} on server(s) ${chooseServers(listing).map((server) => server.id).join(", ")}`,
      available: listing.map((server) => ({ server: server.id, name: server.name, episodes: server.episodes.map((episode) => episode.slug) })),
    }, 404);
  }

  const attempts = await Promise.allSettled(wanted.map(async ({ server, episode }) => {
    const sources = parseEpisodeSources(ajaxJson(await fetchAjax(`/ajax.php?eplink&data=${encodeURIComponent(episode.link)}`, pagePath), "episode link"));
    if (!sources.length) {
      const error = new Error(`MMani eplink for server ${server.id} returned no sources`);
      error.rawBody = `data=${episode.link}`;
      throw error;
    }
    const files = (await Promise.all(sources.map((source) => filesFromSource(source, watchUrl).catch(() => [])))).flat();
    if (!files.length) {
      const error = new Error(`MMani sources for server ${server.id} held no playlist URL`);
      error.rawBody = JSON.stringify(sources).slice(0, 600);
      throw error;
    }
    return files.map((file) => ({ ...file, server: server.id }));
  }));

  const found = attempts.flatMap((attempt) => attempt.status === "fulfilled" ? attempt.value : []);
  if (!found.length) {
    const failure = attempts.find((attempt) => attempt.status === "rejected")?.reason;
    return json({
      error: failure?.message ?? `MMani returned no playable source for episode ${providerEp}`,
      "Raw-ERROR": failure?.rawBody ?? null,
    }, 404);
  }

  const unique = [...new Map(found.map((item) => [item.url, item])).values()]
    .sort((a, b) => (b.quality ?? 0) - (a.quality ?? 0));
  const probes = await Promise.all(unique.map((item) => probePlaylist(item)));
  const hasSubtitle = await Promise.all(unique.map((item, index) => probeSubtitle(probes[index].subtitleUrl, item.referer)));
  return json({
    anilistId: Number(anilistId),
    episode: Number(epNum),
    providerEpisode: providerEp,
    audio,
    streams: unique.map((item, index) => ({
      url: item.url,
      type: "hls",
      server: item.label ? `MMani ${item.label}` : `MMani #${item.server}`,
      ...(item.quality ? { quality: `${item.quality}p` } : {}),
      audio,

      referer: item.referer,
      ...(hasSubtitle[index] ? { subtitles: [{ url: probes[index].subtitleUrl, label: "English", srclang: "en", format: "vtt", default: true }] } : {}),
      priority: unique.length - index,
      isActive: index === 0,
      playlist: probes[index].playlist,
    })),
  });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,OPTIONS", "Access-Control-Allow-Headers": "*" } });
    }
    try {
      const m = url.pathname.match(/^\/watch\/mmani\/(\d+)\/(sub|dub)\/mmani-(\d+)\/?$/);
      if (m) return await handleWatch(m[1], m[2], m[3]);
      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err.message, "Raw-ERROR": err.rawBody ?? null, stack: err.stack }, 500);
    }
  },
};
