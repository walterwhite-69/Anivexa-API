import { getMedia } from "../core/anilist.js";
import {
  attr,
  buildTitles,
  buildTitleSearchQueries,
  decodeEntities,
  episodeMeta,
  expectedCount,
  fetchHtml,
  json,
  stripTags,
  titleIdentityScore,
  titleMarkersConflict,
} from "../core/new-provider-utils.js";
import { get, set, isFresh, SHOW_IDENTITY_TTL } from "../core/smartcache.js";

const SITE = "https://animesalt.cx";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
const searchCache = new Map();
const sourceCache = new Map();
const sourceInflight = new Map();
const SOURCE_TTL = 60_000;

async function requestText(url, headers = {}, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml,application/json,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      ...headers,
    },
  });
  const body = await response.text();
  if (!response.ok) {
    const error = new Error(`AnimeSalt HTTP ${response.status}: ${url}`);
    error.status = response.status;
    error.rawBody = body.slice(0, 1500);
    throw error;
  }
  return body;
}

function absoluteUrl(value, base = SITE) {
  try {
    const url = new URL(decodeEntities(value), base);
    return /^https?:$/.test(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

function parseSearchResults(html) {
  const results = [];
  for (const match of html.matchAll(/<article\b[^>]*>[\s\S]*?<\/article>/gi)) {
    const block = match[0];
    const linkTag = block.match(/<a\b[^>]*href=["'][^"']*\/series\/[^"']+["'][^>]*>/i)?.[0];
    if (!linkTag) continue;
    const href = absoluteUrl(attr(linkTag, "href"));
    const slug = new URL(href).pathname.match(/\/series\/([^/]+)/)?.[1];
    if (!slug) continue;
    const heading = block.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i)?.[1];
    const title = stripTags(heading ?? attr(linkTag, "title") ?? "") || slug.replace(/-/g, " ");
    results.push({ slug, title });
  }
  return results;
}

async function search(query) {
  const key = String(query).trim().toLowerCase();
  const cached = searchCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.results.map((item) => ({ ...item }));
  const url = new URL("/", SITE);
  url.searchParams.set("s", query);
  const results = parseSearchResults(await fetchHtml(url.href));
  searchCache.set(key, { results, expiresAt: Date.now() + 120_000 });
  while (searchCache.size > 160) searchCache.delete(searchCache.keys().next().value);
  return results.map((item) => ({ ...item }));
}

function extractNumberMarker(titles, marker) {
  const words = { one: 1, first: 1, two: 2, second: 2, three: 3, third: 3, four: 4, fourth: 4, five: 5, fifth: 5, six: 6, sixth: 6, seven: 7, seventh: 7, eight: 8, eighth: 8, nine: 9, ninth: 9, ten: 10, tenth: 10 };
  const token = "(\\d+(?:st|nd|rd|th)?|one|first|two|second|three|third|four|fourth|five|fifth|six|sixth|seven|seventh|eight|eighth|nine|ninth|ten|tenth|[ivxlcdm]+)";
  const expressions = [
    new RegExp(`\\b${marker}\\s*${token}\\b`, "i"),
    new RegExp(`\\b${token}\\s+${marker}\\b`, "i"),
  ];
  for (const title of titles) {
    for (const expression of expressions) {
      const value = title.match(expression)?.[1]?.toLowerCase();
      if (!value) continue;
      if (words[value]) return words[value];
      const number = value.replace(/(?:st|nd|rd|th)$/i, "");
      if (/^\d+$/.test(number)) return Number(number);
      const romanValues = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
      if (romanValues[value]) return romanValues[value];
    }
  }
  return null;
}

function baseSearchTitle(title) {
  const token = "(?:\\d+(?:st|nd|rd|th)?|one|first|two|second|three|third|four|fourth|five|fifth|six|sixth|seven|seventh|eight|eighth|nine|ninth|ten|tenth|[ivxlcdm]+)";
  return String(title ?? "")
    .replace(/\bthe\s+final\s+season\b/gi, " ")
    .replace(/\bfinal\s+season\b/gi, " ")
    .replace(/\b(?:the\s+)?final\s+chapters?\b/gi, " ")
    .replace(new RegExp(`\\b(?:season|part|cour|stage)\\s*${token}\\b`, "gi"), " ")
    .replace(new RegExp(`\\b${token}\\s+(?:season|part|cour|stage)\\b`, "gi"), " ")
    .replace(/\b(?:special|ova|ona)\s*(?:\d+|one|two|three|four|five)?\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function fullPrequelOffset(anilistId, media) {
  const cacheKey = `np:animesalt-offset:${anilistId}`;
  const cached = get(cacheKey);
  if (isFresh(cached)) return cached.data;
  const includeShort = String(media?.format ?? "").toUpperCase() === "SPECIAL";
  const visited = new Set([Number(anilistId)]);
  let currentId = Number(anilistId);
  let offset = 0;
  for (let depth = 0; depth < 12; depth++) {
    const response = await fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        query: "query($id:Int){Media(id:$id,type:ANIME){relations{edges{relationType node{id type format episodes}}}}}",
        variables: { id: currentId },
      }),
    });
    if (!response.ok) throw new Error(`AniList HTTP ${response.status} loading episode relations`);
    const data = await response.json();
    if (data.errors?.length) throw new Error(data.errors[0].message);
    const prequel = data.data?.Media?.relations?.edges?.find((edge) =>
      edge.relationType === "PREQUEL" && edge.node?.type === "ANIME" && Number(edge.node.episodes) > 0
    )?.node;
    if (!prequel || visited.has(Number(prequel.id))) break;
    const count = Number(prequel.episodes) || 0;
    if (count >= 5 || includeShort && prequel.format === "SPECIAL") offset += count;
    currentId = Number(prequel.id);
    visited.add(currentId);
  }
  set(cacheKey, offset, SHOW_IDENTITY_TTL);
  return offset;
}

function parseSeasonOptions(html) {
  const options = [];
  for (const match of html.matchAll(/<a\b[^>]*class=["'][^"']*\bseason-btn\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const tag = match[0].match(/<a\b[^>]*>/i)?.[0] ?? "";
    const season = Number(attr(tag, "data-season"));
    const post = attr(tag, "data-post");
    const label = stripTags(match[1]);
    const count = Number(label.match(/\((\d+)\)/)?.[1]) || 0;
    if (!post || !Number.isInteger(season) || season < 0) continue;
    options.push({ season, post, label, count });
  }
  return options;
}

function parseEpisodeLinks(html) {
  const episodes = new Map();
  for (const match of html.matchAll(/<a\b[^>]*>/gi)) {
    const tag = match[0];
    const href = absoluteUrl(attr(tag, "href"));
    const slug = new URL(href || SITE).pathname.match(/\/episode\/([^/]+)/)?.[1];
    if (!slug || episodes.has(slug)) continue;
    const articleStart = html.lastIndexOf("<article", match.index);
    const articleEnd = html.indexOf("</article>", match.index);
    const article = articleStart >= 0 && articleEnd >= 0 ? html.slice(articleStart, articleEnd) : "";
    const coordinates = slug.match(/(?:^|[-/])(\d+)x(\d+(?:\.\d+)?)(?:$|[-/])/i);
    const number = coordinates ? Number(coordinates[2]) : null;
    const title = stripTags(article.match(/<h[1-6]\b[^>]*class=["'][^"']*\bentry-title\b[^"']*["'][^>]*>([\s\S]*?)<\/h[1-6]>/i)?.[1] ?? attr(tag, "title"));
    const imageTag = article.match(/<img\b[^>]*>/i)?.[0] ?? "";
    episodes.set(slug, {
      slug,
      url: href,
      season: coordinates ? Number(coordinates[1]) : null,
      sourceNumber: number,
      title,
      image: absoluteUrl(attr(imageTag, "src") || attr(imageTag, "data-src")),
    });
  }
  return [...episodes.values()];
}

function ajaxDetails(html) {
  const action = html.match(/\?action=([a-z0-9_]+)&season=/i)?.[1];
  const configured = html.match(/["']url["']\s*:\s*["']([^"']*admin-ajax\.php[^"']*)/i)?.[1];
  return {
    action: action || "action_select_season",
    url: absoluteUrl(configured || "/wp-admin/admin-ajax.php"),
  };
}

async function fetchSeasonEpisodes(option, ajax, pageUrl, fallbackHtml) {
  if (option.season === 0 || !option.post) return parseEpisodeLinks(fallbackHtml);
  const url = new URL(ajax.url);
  url.search = new URLSearchParams({
    action: ajax.action,
    season: String(option.season),
    post: option.post,
  });
  const html = await requestText(url.href, {
    Referer: pageUrl,
    "X-Requested-With": "XMLHttpRequest",
  });
  return parseEpisodeLinks(html);
}

async function loadSeries(candidate) {
  const pageUrl = absoluteUrl(`/series/${encodeURIComponent(candidate.slug)}/`);
  const html = await fetchHtml(pageUrl);
  const pageTitle = stripTags(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "")
    || candidate.title;
  let options = parseSeasonOptions(html);
  if (!options.length) options = [{ season: 0, post: "", label: pageTitle, count: 0 }];
  const ajax = ajaxDetails(html);
  const lists = await Promise.all(options.map(async (option) => ({
    ...option,
    episodes: await fetchSeasonEpisodes(option, ajax, pageUrl, html),
  })));
  for (const season of lists) season.episodes.sort((left, right) => (left.sourceNumber ?? 0) - (right.sourceNumber ?? 0));
  return { slug: candidate.slug, title: pageTitle, pageUrl, seasons: lists };
}

function mapAniListInstallment(series, media, titles, expected, relationOffset) {
  const seasonMarker = extractNumberMarker(titles, "season");
  const partMarker = extractNumberMarker(titles, "part") ?? extractNumberMarker(titles, "cour");
  const sorted = series.seasons.map((season) => ({ ...season, count: season.episodes.length || season.count }))
    .filter((season) => season.count > 0);
  let total = 0;
  for (const season of sorted) {
    season.globalStart = total + 1;
    season.globalEnd = total + season.count;
    total = season.globalEnd;
  }
  let selected = seasonMarker === null ? null : sorted.find((season) => season.season === seasonMarker);
  let offset = Number.isFinite(relationOffset) ? relationOffset : null;
  if (!selected && offset !== null) {
    selected = sorted.find((season) => offset + 1 >= season.globalStart && offset + 1 <= season.globalEnd);
  }
  if (!selected && /\bfinal\s+season\b/i.test(titles.join(" "))) selected = sorted.at(-1) ?? null;
  if (!selected && expected) {
    selected = [...sorted].sort((left, right) =>
      Math.abs(left.count - expected) - Math.abs(right.count - expected)
    )[0] ?? null;
  }
  selected ??= sorted[0] ?? null;
  if (!selected) return [];
  if (relationOffset === null && partMarker && expected && selected.count > expected) return [];
  if (relationOffset === null && String(media?.format ?? "").toUpperCase() === "SPECIAL" && sorted.length > 1) return [];
  if (offset === null || offset === 0 && selected.globalStart > 1) offset = selected.globalStart - 1;
  const count = expected > 0 ? expected : selected.count;
  return selected.episodes.map((episode, index) => {
    const globalNumber = selected.globalStart + index;
    const number = globalNumber - offset;
    return { ...episode, number, globalNumber, providerSeason: selected.season };
  }).filter((episode) => episode.number >= 1 && episode.number <= count)
    .sort((left, right) => left.number - right.number);
}

async function resolveSeries(anilistId, ctx = {}) {
  const cacheKey = `np:match4:animesalt:${anilistId}`;
  const cached = get(cacheKey);
  if (isFresh(cached)) return cached.data;
  const media = ctx.media ?? await getMedia(anilistId);
  if (!media) throw new Error(`Could not resolve AniList ID ${anilistId}`);
  const titles = buildTitles(media, ctx.anizip);
  const broadQueries = titles.slice(0, 6).map(baseSearchTitle).filter(Boolean);
  const queries = [...new Set([...broadQueries, ...buildTitleSearchQueries(titles, 18)])].slice(0, 24);
  const candidates = new Map();
  for (let index = 0; index < queries.length; index += 4) {
    const groups = await Promise.all(queries.slice(index, index + 4).map(async (query) => {
      try { return await search(query); } catch { return []; }
    }));
    for (const results of groups) {
      for (const item of results) {
        if (!candidates.has(item.slug)) candidates.set(item.slug, item);
      }
    }
  }
  const ranked = [...candidates.values()].map((candidate) => {
    const candidateTitles = [candidate.title, candidate.slug.replace(/-/g, " ")];
    if (titleMarkersConflict(titles, candidateTitles, media.format, { allowMissing: true })) return null;
    const score = titleIdentityScore(titles, candidateTitles);
    const baseScore = titleIdentityScore(titles.map(baseSearchTitle).filter(Boolean), candidateTitles);
    return { candidate, score, baseScore };
  }).filter((item) => item && item.score >= 0.52 && item.baseScore >= 0.75)
    .sort((left, right) => right.baseScore - left.baseScore || right.score - left.score);
  const expected = expectedCount(media, ctx.anizip);
  let relationOffset = null;
  try { relationOffset = await fullPrequelOffset(anilistId, media); } catch {}
  for (const { candidate } of ranked) {
    try {
      const series = await loadSeries(candidate);
      const episodes = mapAniListInstallment(series, media, titles, expected, relationOffset);
      if (!episodes.length) continue;
      const resolved = { ...series, episodes, mediaTitle: media.title?.english ?? media.title?.romaji ?? candidate.title };
      set(cacheKey, resolved, SHOW_IDENTITY_TTL);
      return resolved;
    } catch {}
  }
  throw new Error(`AnimeSalt could not confidently map AniList ${anilistId}`);
}

function parseServerFrames(html) {
  const serverNames = new Map();
  for (const match of html.matchAll(/<div\b[^>]*class=["'][^"']*\bserver-btn\b[^"']*["'][^>]*>/gi)) {
    const index = Number(match[0].match(/changeServer\((\d+)\)/i)?.[1]);
    const nextIndex = html.indexOf('class="server-btn', match.index + match[0].length);
    const block = html.slice(match.index, nextIndex < 0 ? match.index + 1500 : nextIndex);
    const name = stripTags(block.match(/<div\b[^>]*class=["'][^"']*\bserver-info\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "");
    if (Number.isInteger(index)) serverNames.set(index, name || `Server ${index + 1}`);
  }
  const options = [...html.matchAll(/<div\b[^>]*id=["']options-(\d+)["'][^>]*>/gi)];
  return options.flatMap((match, position) => {
    const index = Number(match[1]);
    const start = match.index + match[0].length;
    const end = options[position + 1]?.index ?? html.length;
    const block = html.slice(start, end);
    const iframe = block.match(/<iframe\b[^>]*>/i)?.[0];
    if (!iframe) return [];
    const url = absoluteUrl(attr(iframe, "data-src") || attr(iframe, "src"));
    if (!url) return [];
    return [{ index, server: serverNames.get(index) ?? `Server ${index + 1}`, url, languages: parseEmbedLanguages(url) }];
  });
}

function parseEmbedLanguages(embedUrl) {
  let data;
  try {
    const encoded = new URL(embedUrl).searchParams.get("data");
    if (!encoded) return [];
    data = JSON.parse(Buffer.from(encoded, "base64").toString("utf8").replace(/\\\//g, "/"));
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  return data.map((item) => ({
    language: String(item?.language ?? "").trim(),
    url: absoluteUrl(item?.link, embedUrl),
  })).filter((item) => item.language && item.url);
}

function parseScriptRequest(js, embedUrl) {
  const endpoint = [...js.matchAll(/url\s*:\s*["']([^"']+)["']\s*\+\s*ID\s*\+\s*["']([^"']+)["']/gi)]
    .find((match) => /getVideo/i.test(match[2]));
  const endpointCode = endpoint ? js.slice(endpoint.index) : "";
  const fieldsBlock = endpointCode.match(/data\s*:\s*\{([^}]+)\}\s*,\s*success\s*:/i)?.[1] ?? "";
  const fields = [...fieldsBlock.matchAll(/(?:^|,)\s*([\w$]+)\s*:\s*(ID|document\.referrer)/g)]
    .map((match) => [match[1], match[2]]);
  if (!endpoint || !fields.some(([, value]) => value === "ID")) return null;
  return {
    url: (id) => new URL(`${endpoint[1]}${encodeURIComponent(id)}${endpoint[2]}`, embedUrl).href,
    fields,
  };
}

function parseHlsAudioTracks(manifest, manifestUrl) {
  const tracks = [];
  for (const line of manifest.split(/\r?\n/)) {
    if (!/^#EXT-X-MEDIA:/i.test(line) || !/\bTYPE=AUDIO\b/i.test(line)) continue;
    const attrs = {};
    const body = line.slice(line.indexOf(":") + 1);
    for (const match of body.matchAll(/([A-Z0-9-]+)=((?:"[^"]*")|[^,]*)/gi)) {
      attrs[match[1].toLowerCase()] = match[2].replace(/^"|"$/g, "");
    }
    const language = String(attrs.language ?? "").trim();
    const name = String(attrs.name ?? language).trim();
    const url = attrs.uri ? absoluteUrl(attrs.uri, manifestUrl) : "";
    if (!language && !name) continue;
    tracks.push({ language, name, url, group: attrs["group-id"] ?? null });
  }
  return tracks;
}

function isJapanese(language) {
  return /^(?:ja|jpn|jp|japanese)(?:[-_].*)?$/i.test(String(language ?? "").trim())
    || /japanese/i.test(String(language ?? ""));
}

function filterLanguages(languages, audio) {
  return languages.filter((item) => {
    const japanese = isJapanese(item.language) || isJapanese(item.name);
    return audio === "sub" ? japanese : !japanese;
  });
}

function preferredLanguage(languages, audio) {
  const eligible = filterLanguages(languages, audio);
  if (audio === "sub") return eligible.find((item) => isJapanese(item.language) || isJapanese(item.name)) ?? null;
  return eligible.find((item) => /^(?:en|eng|english)(?:[-_].*)?$/i.test(`${item.language} ${item.name}`)) ?? eligible[0] ?? null;
}

async function episodePage(slug) {
  const url = absoluteUrl(`/episode/${encodeURIComponent(slug)}/`);
  return { url, html: await fetchHtml(url) };
}

async function resolveRavokSource(slug) {
  const cached = sourceCache.get(slug);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  if (sourceInflight.has(slug)) return sourceInflight.get(slug);
  const pending = (async () => {
    const page = await episodePage(slug);
    const frames = parseServerFrames(page.html);
    const frame = frames.find((item) => /ravok/i.test(new URL(item.url).hostname));
    if (!frame) throw new Error("AnimeSalt episode has no Ravok server");
    const embedHtml = await requestText(frame.url, { Referer: page.url });
    const scriptUrls = [...embedHtml.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>/gi)]
      .map((match) => absoluteUrl(match[1], frame.url))
      .filter((url) => url && new URL(url).origin === new URL(frame.url).origin);
    let api = null;
    for (const scriptUrl of scriptUrls) {
      const js = await requestText(scriptUrl, { Referer: frame.url }).catch(() => "");
      api = parseScriptRequest(js, frame.url);
      if (api) break;
    }
    if (!api) throw new Error("AnimeSalt Ravok player request could not be parsed");
    const videoId = new URL(frame.url).pathname.split("/").filter(Boolean).at(-1);
    const body = new URLSearchParams();
    for (const [key, value] of api.fields) body.set(key, value === "ID" ? videoId : page.url);
    const raw = await requestText(api.url(videoId), {
      Referer: frame.url,
      Origin: new URL(frame.url).origin,
      Accept: "application/json, text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    }, { method: "POST", body });
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error("AnimeSalt Ravok returned invalid source data"); }
    const manifestUrl = absoluteUrl(data?.videoSource ?? data?.securedLink, frame.url);
    if (!manifestUrl || data?.hls === false) throw new Error("AnimeSalt Ravok did not return HLS");
    const manifestResponse = await fetch(manifestUrl, {
      headers: { "User-Agent": UA, Accept: "application/vnd.apple.mpegurl,*/*", Referer: frame.url },
    });
    const manifest = await manifestResponse.text();
    if (!manifestResponse.ok || !manifest.trimStart().startsWith("#EXTM3U")) {
      throw new Error(`AnimeSalt Ravok manifest is invalid (HTTP ${manifestResponse.status})`);
    }
    const audioTracks = parseHlsAudioTracks(manifest, manifestUrl);
    const expires = Number(new URL(manifestUrl).searchParams.get("expires")) * 1000;
    const dataResult = {
      episodeUrl: page.url,
      embedUrl: frame.url,
      manifestUrl,
      manifest,
      audioTracks,
      frames,
      allowedOrigins: new Set([new URL(manifestUrl).origin]),
    };
    sourceCache.set(slug, { data: dataResult, expiresAt: expires > Date.now() ? expires - 15_000 : Date.now() + SOURCE_TTL });
    while (sourceCache.size > 128) sourceCache.delete(sourceCache.keys().next().value);
    return dataResult;
  })();
  sourceInflight.set(slug, pending);
  try { return await pending; }
  finally { sourceInflight.delete(slug); }
}

function streamUrl(requestUrl, slug, audio, language, resource = "") {
  const url = new URL(`/stream/animesalt/${encodeURIComponent(slug)}/${audio}`, requestUrl);
  if (language) url.searchParams.set("lang", language);
  if (resource) url.searchParams.set("resource", Buffer.from(resource).toString("base64url"));
  return url.href;
}

function rewriteManifest(manifest, source, baseUrl, requestUrl, slug, audio, language) {
  const chosen = source.audioTracks.find((track) => track.language === language || track.name === language);
  const rewriteResource = (uri) => {
    const target = new URL(uri, baseUrl);
    if (target.protocol !== "https:" || target.username || target.password) throw new Error("AnimeSalt returned an invalid media URL");
    source.allowedOrigins.add(target.origin);
    return streamUrl(requestUrl, slug, audio, language, target.href);
  };
  return manifest.split(/\r?\n/).map((line) => {
    if (/^#EXT-X-MEDIA:/i.test(line) && /\bTYPE=AUDIO\b/i.test(line)) {
      const attrs = {};
      for (const match of line.slice(line.indexOf(":") + 1).matchAll(/([A-Z0-9-]+)=((?:"[^"]*")|[^,]*)/gi)) {
        attrs[match[1].toLowerCase()] = match[2].replace(/^"|"$/g, "");
      }
      const selected = chosen
        && (attrs.language || attrs.name) === (chosen.language || chosen.name)
        && (!attrs.name || attrs.name === chosen.name);
      const defaultFlag = selected ? "YES" : "NO";
      line = /\bDEFAULT=(?:YES|NO)/i.test(line)
        ? line.replace(/\bDEFAULT=(?:YES|NO)/i, `DEFAULT=${defaultFlag}`)
        : `${line},DEFAULT=${defaultFlag}`;
    }
    if (line.startsWith("#")) {
      return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${rewriteResource(uri)}"`);
    }
    const uri = line.trim();
    return uri ? rewriteResource(uri) : line;
  }).join("\n");
}

function mediaResponse(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
      "Access-Control-Allow-Headers": "Range",
      "Cache-Control": "private, max-age=30",
      ...headers,
    },
  });
}

function isTransportStream(data) {
  const packetSize = 188;
  if (data.length < packetSize * 3) return false;
  for (let offset = 0; offset + packetSize <= data.length; offset += packetSize) {
    if (data[offset] !== 0x47) return false;
  }
  return true;
}

async function handleStream(request, slug, audio) {
  const requestUrl = new URL(request.url);
  const resourceParam = requestUrl.searchParams.get("resource") ?? "";
  try {
    const source = await resolveRavokSource(slug);
    const preferred = preferredLanguage(source.audioTracks, audio);
    const requested = requestUrl.searchParams.get("lang") || preferred?.language || preferred?.name;
    const selected = source.audioTracks.find((track) => track.language === requested || track.name === requested);
    if (!selected) return mediaResponse("Requested AnimeSalt audio track is unavailable", 404, { "Content-Type": "text/plain; charset=utf-8" });
    let upstreamUrl = source.manifestUrl;
    if (resourceParam) {
      let target;
      try { target = new URL(Buffer.from(resourceParam, "base64url").toString("utf8")); }
      catch { return mediaResponse("Invalid media URL", 400, { "Content-Type": "text/plain; charset=utf-8" }); }
      if (target.protocol !== "https:" || !source.allowedOrigins.has(target.origin) || target.username || target.password) {
        return mediaResponse("Invalid media URL", 400, { "Content-Type": "text/plain; charset=utf-8" });
      }
      upstreamUrl = target.href;
    }
    const headers = { "User-Agent": UA, Accept: "*/*", Referer: source.embedUrl };
    const range = request.headers.get("range");
    if (range) headers.Range = range;
    const upstream = await fetch(upstreamUrl, { headers });
    if (!upstream.ok) return mediaResponse("AnimeSalt media request failed", upstream.status, { "Content-Type": "text/plain; charset=utf-8" });
    const raw = Buffer.from(await upstream.arrayBuffer());
    const text = raw.toString("utf8").replace(/^\uFEFF/, "").trimStart();
    if (text.startsWith("#EXTM3U")) {
      const rewritten = rewriteManifest(text, source, upstreamUrl, requestUrl, slug, audio, selected.language || selected.name);
      return mediaResponse(rewritten, 200, { "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8" });
    }
    const responseHeaders = {
      "Content-Type": isTransportStream(raw) ? "video/mp2t" : upstream.headers.get("content-type") ?? "application/octet-stream",
    };
    for (const name of ["content-range", "accept-ranges", "etag", "last-modified"]) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders[name] = value;
    }
    return mediaResponse(raw, upstream.status, responseHeaders);
  } catch (error) {
    return mediaResponse(error.message, error.status ?? 502, { "Content-Type": "text/plain; charset=utf-8" });
  }
}

function selectedForAudio(language, audio) {
  const japanese = isJapanese(language);
  return audio === "sub" ? japanese : !japanese;
}

async function supportsAudio(episode) {
  try {
    const page = await episodePage(episode.slug);
    const frames = parseServerFrames(page.html);
    const languages = frames.flatMap((frame) => frame.languages.map((item) => item.language));
    if (languages.length) return {
      sub: languages.some(isJapanese),
      dub: languages.some((language) => !isJapanese(language)),
    };
    const source = await resolveRavokSource(episode.slug);
    return {
      sub: source.audioTracks.some((track) => isJapanese(track.language) || isJapanese(track.name)),
      dub: source.audioTracks.some((track) => !isJapanese(track.language) && !isJapanese(track.name)),
    };
  } catch {
    return { sub: true, dub: true };
  }
}

export async function getEpisodes(anilistId, ctx = {}) {
  const media = ctx.media ?? await getMedia(anilistId);
  const series = await resolveSeries(anilistId, { ...ctx, media });
  const firstEpisode = series.episodes[0];
  const availability = firstEpisode ? await supportsAudio(firstEpisode) : { sub: false, dub: false };
  const sub = [];
  const dub = [];
  for (const episode of series.episodes) {
    const meta = episodeMeta(episode.number, ctx);
    const base = {
      number: episode.number,
      sourceNumber: episode.sourceNumber ? `${episode.providerSeason}x${episode.sourceNumber}` : episode.slug,
      title: meta.title ?? episode.title ?? `Episode ${episode.number}`,
      duration: meta.duration,
      filler: meta.filler,
      uncensored: false,
      description: meta.description,
      image: meta.image ?? episode.image ?? null,
      airDate: meta.airDate,
    };
    if (availability.sub) sub.push({
      id: `watch/animesalt/${anilistId}/sub/animesalt-${episode.slug}`,
      ...base,
      audio: "sub",
    });
    if (availability.dub) dub.push({
      id: `watch/animesalt/${anilistId}/dub/animesalt-${episode.slug}`,
      ...base,
      audio: "dub",
    });
  }
  return {
    meta: { id: series.slug, title: series.title, source: "animesalt", numbering: "aniList-installment" },
    episodes: { sub, dub },
  };
}

async function handleWatch(request, anilistId, audio, slug) {
  if (audio !== "sub" && audio !== "dub") return json({ error: "audio must be sub or dub" }, 400);
  const media = await getMedia(anilistId);
  const series = await resolveSeries(anilistId, { media });
  const episode = series.episodes.find((item) => item.slug === slug);
  if (!episode) return json({ error: `AnimeSalt episode ${slug} does not match AniList ${anilistId}` }, 404);
  const page = await episodePage(slug);
  const frames = parseServerFrames(page.html);
  let ravok;
  try { ravok = await resolveRavokSource(slug); } catch {}
  const streams = [];
  const ravokTracks = ravok?.audioTracks ?? [];
  const ravokEligible = filterLanguages(ravokTracks.map((track) => ({ ...track, language: track.language || track.name })), audio);
  const activeRavok = preferredLanguage(ravokTracks.map((track) => ({ ...track, language: track.language || track.name })), audio);
  for (const track of ravokEligible) {
    const language = track.language || track.name;
    streams.push({
      url: streamUrl(request.url, slug, audio, language),
      type: "hls",
      server: "Ravok",
      referer: new URL(request.url).origin + "/",
      priority: 5,
      isActive: Boolean(activeRavok && (activeRavok.language || activeRavok.name) === language),
      language: track.name || track.language,
      languageCode: track.language || null,
    });
  }
  const ravokFrame = frames.find((frame) => /ravok/i.test(new URL(frame.url).hostname));
  if (ravokFrame && ravokEligible.length) {
    streams.push({
      url: ravokFrame.url,
      type: "embed",
      server: "Ravok",
      referer: page.url,
      priority: 4,
      isActive: false,
      ...(activeRavok ? { language: activeRavok.name || activeRavok.language, languageCode: activeRavok.language || null } : {}),
      availableLanguages: ravokTracks.map((track) => ({ name: track.name, code: track.language })),
    });
  }
  for (const frame of frames) {
    if (frame === ravokFrame) continue;
    const variants = frame.languages.filter((item) => selectedForAudio(item.language, audio));
    if (variants.length) {
      const preferred = variants.find((item) => /english/i.test(item.language)) ?? variants[0];
      for (const variant of variants) streams.push({
        url: variant.url,
        type: "embed",
        server: frame.server,
        referer: page.url,
        priority: 3,
        isActive: !ravokEligible.length && variant === preferred,
        language: variant.language,
        languageCode: null,
        availableLanguages: frame.languages.map((item) => item.language),
      });
    } else if (!frame.languages.length) {
      streams.push({
        url: frame.url,
        type: "embed",
        server: frame.server,
        referer: page.url,
        priority: 3,
        isActive: false,
      });
    }
  }
  return json({
    anilistId: Number(anilistId),
    episode: Number(episode.number),
    providerEpisode: episode.number,
    audio,
    streams,
  });
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
          "Access-Control-Allow-Headers": "Range",
        },
      });
    }
    const url = new URL(request.url);
    const streamMatch = url.pathname.match(/^\/stream\/animesalt\/([a-z0-9-]+)\/(sub|dub)\/?$/i);
    if (streamMatch) return handleStream(request, streamMatch[1], streamMatch[2]);
    const watchMatch = url.pathname.match(/^\/watch\/animesalt\/(\d+)\/(sub|dub)\/animesalt-([a-z0-9-]+)\/?$/i);
    try {
      if (watchMatch) return await handleWatch(request, watchMatch[1], watchMatch[2], watchMatch[3]);
      const episodesMatch = url.pathname.match(/^\/episodes\/animesalt\/(\d+)\/?$/i);
      if (episodesMatch) return json(await getEpisodes(Number(episodesMatch[1])));
      return json({ error: "Not found" }, 404);
    } catch (error) {
      return json({ error: error.message, "Raw-ERROR": error.rawBody ?? null, stack: error.stack }, error.status ?? 500);
    }
  },
};
