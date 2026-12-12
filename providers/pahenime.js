import { getMedia } from "../core/anilist.js";
import {
  buildTitleSearchQueries,
  buildTitles,
  episodeMeta,
  json,
  titleIdentityScore,
  titleMarkersConflict,
} from "../core/new-provider-utils.js";
import { del, get, isFresh, set, SHOW_IDENTITY_TTL } from "../core/smartcache.js";
import { wreqFetch } from "../core/wreq.js";

const SITE = "https://pahenime.com";
const sourceCache = new Map();
const sourceInflight = new Map();
const SOURCE_TTL = 2 * 60_000;

async function fetchJson(url, referer = `${SITE}/`, init = {}) {
  const { headers: extraHeaders = {}, ...requestOptions } = init;
  const response = await wreqFetch(url, {
    session: "pahenime",
    ...requestOptions,
    headers: {
      Accept: "application/json",
      Referer: referer,
      Origin: SITE,
      "X-Requested-With": "XMLHttpRequest",
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "same-origin",
      ...extraHeaders,
    },
  });
  const raw = await response.text();
  if (!response.ok) {
    const error = new Error(`Pahenime HTTP ${response.status}: ${url}`);
    error.status = response.status;
    error.rawBody = raw.slice(0, 1200);
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch {
    const error = new Error(`Pahenime returned invalid JSON: ${url}`);
    error.rawBody = raw.slice(0, 1200);
    throw error;
  }
}

function catalogAniListId(item) {
  for (const value of [item?.anilist_id, item?.anilistId, item?.series?.anilist_id]) {
    const id = Number(value);
    if (Number.isInteger(id) && id > 0) return id;
  }
  try {
    const path = new URL(String(item?.cover_image ?? ""), SITE).pathname;
    const match = path.match(/(?:^|\/)bx(\d+)(?:[-/.]|$)/i);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function candidateTitles(item) {
  return [item?.english_title, item?.name, item?.native_title, item?.romaji_title]
    .filter((value) => typeof value === "string" && value.trim());
}

async function search(query, page = 1) {
  const endpoint = new URL("/api/catalog/find", SITE);
  const referer = new URL("/search", SITE);
  referer.searchParams.set("q", query);
  const data = await fetchJson(endpoint.href, referer.href, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ q: query, page }),
  });
  return {
    results: Array.isArray(data?.data) ? data.data : [],
    totalPages: Math.max(1, Number(data?.pagination?.total_pages) || 1),
  };
}

async function fetchSeries(uuid) {
  const data = await fetchJson(`${SITE}/api/anime/${encodeURIComponent(uuid)}`);
  if (!data?.series || !Array.isArray(data.episodes)) throw new Error("Pahenime returned an incomplete anime record");
  return { series: data.series, episodes: data.episodes };
}

function parseEpisodeNumber(value) {
  const match = String(value ?? "").trim().match(/^(\d+(?:\.\d+)?)(?:\s|$)/);
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function normalizeEpisodeRows(rows) {
  const byNumber = new Map();
  for (const row of rows ?? []) {
    const number = parseEpisodeNumber(row?.episode_number ?? row?.number);
    const id = String(row?.id ?? "").trim();
    if (number === null || !id) continue;
    const item = {
      id,
      number,
      title: String(row?.title ?? row?.name ?? `Episode ${number}`).trim(),
      isDualAudio: row?.is_dual_audio === true,
      thumbnail: [row?.thumbnail, row?.thumbnail_url, row?.image, row?.image_url]
        .find((value) => typeof value === "string" && value.trim()) ?? null,
      raw: row,
    };
    const existing = byNumber.get(number);
    if (!existing || Number(item.isDualAudio) > Number(existing.isDualAudio)) byNumber.set(number, item);
  }
  return [...byNumber.values()].sort((left, right) => left.number - right.number);
}

async function findExactSeries(anilistId, media, anizip) {
  const id = Number(anilistId);
  const cacheKey = `np:pahenime:v1:${id}`;
  const cached = get(cacheKey);
  if (isFresh(cached) && cached.data?.uuid) {
    try {
      const result = await fetchSeries(cached.data.uuid);
      if (Number(result.series.anilist_id) === id) {
        const episodes = normalizeEpisodeRows(result.episodes);
        if (episodes.length) return { ...result, episodes, uuid: String(result.series.uuid ?? cached.data.uuid) };
      }
    } catch {}
    del(cacheKey);
  }

  const titles = buildTitles(media, anizip);
  const queries = buildTitleSearchQueries(titles, 20);
  const candidates = new Map();
  const queryPages = [];
  const searchErrors = [];

  const addResults = (results) => {
    for (const item of results) {
      if (item?.id && !candidates.has(String(item.id))) candidates.set(String(item.id), item);
    }
  };

  for (const query of queries) {
    try {
      const page = await search(query);
      queryPages.push({ query, totalPages: page.totalPages, firstPage: page.results });
      addResults(page.results);
      const exact = page.results.find((item) => catalogAniListId(item) === id);
      if (exact) {
        const result = await fetchSeries(exact.id);
        if (Number(result.series.anilist_id) === id) {
          const episodes = normalizeEpisodeRows(result.episodes);
          if (episodes.length) {
            const resolved = { ...result, episodes, uuid: String(result.series.uuid ?? exact.id) };
            set(cacheKey, { uuid: resolved.uuid }, SHOW_IDENTITY_TTL);
            return resolved;
          }
        }
      }
    } catch (error) {
      searchErrors.push(error);
      if (error.status === 403 || error.status === 429) break;
    }
  }

  const scoreCandidate = (item) => {
    const itemTitles = candidateTitles(item);
    return titleMarkersConflict(titles, itemTitles, media?.format)
      ? 0
      : titleIdentityScore(titles, itemTitles);
  };
  const ranked = [...candidates.values()].map((item) => ({ item, score: scoreCandidate(item) }))
    .filter((candidate) => candidate.score >= 0.42)
    .sort((left, right) => right.score - left.score);

  const verify = async (item) => {
    try {
      const result = await fetchSeries(item.id);
      if (Number(result.series.anilist_id) !== id) return null;
      const episodes = normalizeEpisodeRows(result.episodes);
      if (!episodes.length) return null;
      const resolved = { ...result, episodes, uuid: String(result.series.uuid ?? item.id) };
      set(cacheKey, { uuid: resolved.uuid }, SHOW_IDENTITY_TTL);
      return resolved;
    } catch {
      return null;
    }
  };

  for (const { item } of ranked) {
    const result = await verify(item);
    if (result) return result;
  }

  for (const { query, totalPages, firstPage } of queryPages) {
    if (totalPages < 2 || !firstPage.some((item) => scoreCandidate(item) >= 0.42)) continue;
    for (let pageNumber = 2; pageNumber <= totalPages; pageNumber++) {
      try {
        const page = await search(query, pageNumber);
        addResults(page.results);
        const exact = page.results.find((item) => catalogAniListId(item) === id);
        if (exact) {
          const result = await verify(exact);
          if (result) return result;
        }
        const pageCandidates = page.results
          .map((item) => ({ item, score: scoreCandidate(item) }))
          .filter((candidate) => candidate.score >= 0.42)
          .sort((left, right) => right.score - left.score);
        for (const { item } of pageCandidates) {
          const result = await verify(item);
          if (result) return result;
        }
      } catch (error) {
        searchErrors.push(error);
        if (error.status === 403 || error.status === 429) break;
      }
    }
  }

  const rateLimit = searchErrors.find((error) => error.status === 429);
  if (rateLimit) throw rateLimit;
  const accessError = searchErrors.find((error) => error.status === 403);
  if (accessError) throw accessError;
  throw new Error(`Pahenime has no verified catalog match for AniList ${id}`);
}

function thumbnailUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value, SITE);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function episodeLists(anilistId, episodes, ctx, fallbackImage) {
  const sub = [];
  const dub = [];
  for (const episode of episodes) {
    const meta = episodeMeta(episode.number, ctx);
    const base = {
      number: episode.number,
      title: meta.title ?? episode.title,
      duration: meta.duration,
      filler: meta.filler,
      uncensored: false,
      description: meta.description,
      image: thumbnailUrl(episode.thumbnail) ?? thumbnailUrl(meta.image) ?? thumbnailUrl(fallbackImage),
      airDate: meta.airDate,
    };
    sub.push({
      id: `watch/pahenime/${anilistId}/sub/pahenime-${episode.number}`,
      ...base,
      audio: "sub",
    });
    if (episode.isDualAudio) {
      dub.push({
        id: `watch/pahenime/${anilistId}/dub/pahenime-${episode.number}`,
        ...base,
        audio: "dub",
      });
    }
  }
  return { sub, dub };
}

async function playbackSource(episode, audio, playerUrl) {
  const metadata = await fetchJson(`${SITE}/stream/metadata/${encodeURIComponent(episode.id)}`, playerUrl);
  const tracks = Array.isArray(metadata.audioTracks) ? metadata.audioTracks : [];
  const wantedLanguage = audio === "dub" ? /^(en|eng|english)$/i : /^(ja|jpn|jp|japanese)$/i;
  const audioTrack = tracks.find((track) => wantedLanguage.test(String(track.lang ?? track.language ?? "")))
    ?? (audio === "sub" ? tracks[0] : null);
  const qualities = Array.isArray(metadata.resolutions) ? metadata.resolutions : [];
  const quality = [...qualities].sort((left, right) => {
    const leftValue = Number(String(left.quality ?? "").match(/\d+(?:\.\d+)?/)?.[0]) || 0;
    const rightValue = Number(String(right.quality ?? "").match(/\d+(?:\.\d+)?/)?.[0]) || 0;
    return rightValue - leftValue;
  })[0]?.quality;
  const servers = Array.isArray(metadata.servers) ? metadata.servers : [];
  if (!audioTrack || !quality) return null;

  for (const [serverIndex, server] of servers.entries()) {
    if (typeof server?.url !== "string") continue;
    const response = await fetchJson(`${SITE}/stream/start/${encodeURIComponent(episode.id)}`, playerUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({
        quality,
        audioIndex: Number(audioTrack.index) || 0,
        serverUrl: server.url,
      }),
    }).catch(() => null);
    let sourceUrl;
    try {
      sourceUrl = new URL(response?.streamUrl);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(sourceUrl.protocol)) continue;

    const manifestResponse = await wreqFetch(sourceUrl.href, {
      session: "pahenime",
      headers: {
        Accept: "*/*",
        Referer: playerUrl,
        Range: "bytes=0-65535",
      },
    }).catch(() => null);
    if (!manifestResponse?.ok) continue;
    const rawManifest = Buffer.from(await manifestResponse.arrayBuffer());
    const manifestOffset = rawManifest.indexOf(Buffer.from("#EXTM3U"));
    if (manifestOffset < 0) continue;
    const manifest = rawManifest.subarray(manifestOffset).toString("utf8");
    const firstUri = manifest.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith("#"));
    let segmentOffset = null;

    if (firstUri) {
      const segmentUrl = new URL(firstUri, sourceUrl);
      const segmentResponse = await wreqFetch(segmentUrl, {
        session: "pahenime",
        headers: {
          Accept: "*/*",
          Referer: playerUrl,
          Range: "bytes=0-255",
        },
      }).catch(() => null);
      if (segmentResponse?.ok) {
        const rawSegment = Buffer.from(await segmentResponse.arrayBuffer());
        segmentOffset = mediaPayloadOffset(rawSegment);
      }
    }
    if (segmentOffset === null) continue;

    const result = {
      url: sourceUrl.href,
      server: String(server.name ?? "Pahenime"),
      serverIndex,
      quality: String(quality),
      audioTrack: {
        index: Number(audioTrack.index) || 0,
        language: String(audioTrack.lang ?? audioTrack.language ?? ""),
      },
      manifestOffset,
      segmentOffset,
    };
    cacheSource(episode.id, result);
    return result;
  }
  return null;
}

function mediaPayloadOffset(data) {
  const types = ["ftyp", "styp", "moof", "moov", "sidx"];
  let earliest = null;
  for (const type of types) {
    const marker = Buffer.from(type);
    let index = data.indexOf(marker);
    while (index >= 4) {
      const offset = index - 4;
      const size = data.readUInt32BE(offset);
      if (size >= 8 && (size === 0 || offset + size <= data.length)) {
        if (earliest === null || offset < earliest) earliest = offset;
        break;
      }
      index = data.indexOf(marker, index + 1);
    }
  }
  return earliest;
}

function cacheSource(episodeId, source) {
  const key = `${episodeId}:${source.quality}:${source.audioTrack.index}:${source.serverIndex}`;
  sourceCache.delete(key);
  sourceCache.set(key, { source, expiresAt: Date.now() + SOURCE_TTL });
  while (sourceCache.size > 256) sourceCache.delete(sourceCache.keys().next().value);
}

async function resolveSource(episodeId, quality, audioIndex, serverIndex, playerUrl) {
  const key = `${episodeId}:${quality}:${audioIndex}:${serverIndex}`;
  const cached = sourceCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.source;
  if (sourceInflight.has(key)) return sourceInflight.get(key);

  const pending = (async () => {
    const metadata = await fetchJson(`${SITE}/stream/metadata/${encodeURIComponent(episodeId)}`, playerUrl);
    const qualities = Array.isArray(metadata.resolutions) ? metadata.resolutions : [];
    const tracks = Array.isArray(metadata.audioTracks) ? metadata.audioTracks : [];
    const servers = Array.isArray(metadata.servers) ? metadata.servers : [];
    if (!qualities.some((item) => String(item.quality) === quality)) throw new Error("Pahenime quality is no longer available");
    if (!tracks.some((item) => Number(item.index) === audioIndex)) throw new Error("Pahenime audio track is no longer available");
    const server = servers[serverIndex];
    if (!server || typeof server.url !== "string") throw new Error("Pahenime server is no longer available");
    const result = await fetchJson(`${SITE}/stream/start/${encodeURIComponent(episodeId)}`, playerUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ quality, audioIndex, serverUrl: server.url }),
    });
    let sourceUrl;
    try {
      sourceUrl = new URL(result?.streamUrl);
    } catch {
      throw new Error("Pahenime returned an invalid stream URL");
    }
    if (sourceUrl.protocol !== "https:") throw new Error("Pahenime returned an unsupported stream URL");
    const source = { url: sourceUrl.href, server: String(server.name ?? "Pahenime"), serverIndex, quality, audioIndex };
    cacheSource(episodeId, { ...source, audioTrack: { index: audioIndex } });
    return source;
  })();

  sourceInflight.set(key, pending);
  try {
    return await pending;
  } finally {
    sourceInflight.delete(key);
  }
}

function proxyUrl(requestUrl, context, resource) {
  const url = new URL("/stream/pahenime", requestUrl);
  url.searchParams.set("episode", context.episode);
  url.searchParams.set("quality", context.quality);
  url.searchParams.set("audioIndex", String(context.audioIndex));
  url.searchParams.set("serverIndex", String(context.serverIndex));
  if (resource) url.searchParams.set("resource", resource);
  return url.href;
}

function rewriteManifest(text, baseUrl, requestUrl, context) {
  return text.split(/\r?\n/).map((line) => {
    if (line.startsWith("#")) {
      return line.replace(/URI="([^"]+)"/g, (_, uri) => {
        const target = new URL(uri, baseUrl);
        return `URI="${proxyUrl(requestUrl, context, target.href)}"`;
      });
    }
    const uri = line.trim();
    return uri ? proxyUrl(requestUrl, context, new URL(uri, baseUrl).href) : line;
  }).join("\n");
}

function streamResponse(body, contentType, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
      "Access-Control-Allow-Headers": "Range",
      "Cache-Control": "private, max-age=30",
      "Content-Type": contentType,
    },
  });
}

async function handleStream(request) {
  const requestUrl = new URL(request.url);
  const episode = requestUrl.searchParams.get("episode") ?? "";
  const quality = requestUrl.searchParams.get("quality") ?? "";
  const audioIndex = Number(requestUrl.searchParams.get("audioIndex"));
  const serverIndex = Number(requestUrl.searchParams.get("serverIndex"));
  const resource = requestUrl.searchParams.get("resource") ?? "";
  if (!/^[\w-]{8,128}$/.test(episode) || !/^\d{2,4}p$/i.test(quality)
    || !Number.isInteger(audioIndex) || audioIndex < 0
    || !Number.isInteger(serverIndex) || serverIndex < 0) {
    return streamResponse("Invalid Pahenime stream parameters", "text/plain; charset=utf-8", 400);
  }

  const playerUrl = new URL("/player", SITE);
  playerUrl.searchParams.set("id", episode);
  const context = { episode, quality, audioIndex, serverIndex };
  try {
    const source = await resolveSource(episode, quality, audioIndex, serverIndex, playerUrl.href);
    let upstreamUrl = new URL(source.url);
    if (resource) {
      upstreamUrl = new URL(resource, source.url);
      const sourceBase = new URL("./", source.url);
      if (upstreamUrl.origin !== sourceBase.origin || !upstreamUrl.pathname.startsWith(sourceBase.pathname)) {
        return streamResponse("Invalid Pahenime media path", "text/plain; charset=utf-8", 400);
      }
    }

    const upstream = await wreqFetch(upstreamUrl, {
      session: "pahenime",
      headers: { Accept: "*/*", Referer: playerUrl.href },
    });
    if (!upstream.ok) return streamResponse("Pahenime media request failed", "text/plain; charset=utf-8", upstream.status);
    const raw = Buffer.from(await upstream.arrayBuffer());
    const manifestOffset = raw.indexOf(Buffer.from("#EXTM3U"));
    if (manifestOffset >= 0) {
      const text = raw.subarray(manifestOffset).toString("utf8");
      const rewritten = rewriteManifest(text, upstreamUrl.href, requestUrl, context);
      return streamResponse(rewritten, "application/vnd.apple.mpegurl; charset=utf-8");
    }

    const offset = mediaPayloadOffset(raw);
    if (offset !== null) return streamResponse(raw.subarray(offset), "video/mp4");
    return streamResponse(raw, upstream.headers.get("content-type") ?? "application/octet-stream");
  } catch (error) {
    return streamResponse(error.message, "text/plain; charset=utf-8", error.status ?? 502);
  }
}

function buildProxiedStream(request, episode, source) {
  return proxyUrl(request.url, {
    episode: episode.id,
    quality: source.quality,
    audioIndex: source.audioTrack.index,
    serverIndex: source.serverIndex,
  });
}

export async function getEpisodes(anilistId, ctx = {}) {
  const media = ctx.media ?? await getMedia(anilistId);
  if (!media) throw new Error(`Could not resolve AniList ID ${anilistId}`);
  const result = await findExactSeries(anilistId, media, ctx.anizip);
  return {
    meta: {
      id: result.uuid,
      title: result.series.english_title ?? result.series.name ?? null,
      malId: result.series.mal_id ?? media.idMal ?? null,
      source: "pahenime",
    },
    episodes: episodeLists(anilistId, result.episodes, { ...ctx, media }, result.series.cover_image),
  };
}

async function handleWatch(anilistId, audio, episodeNumber, request) {
  if (audio !== "sub" && audio !== "dub") return json({ error: "audio must be sub or dub" }, 400);
  const media = await getMedia(anilistId);
  if (!media) return json({ error: `Could not resolve AniList ID ${anilistId}` }, 400);
  const result = await findExactSeries(anilistId, media, null);
  const episode = result.episodes.find((item) => item.number === Number(episodeNumber));
  if (!episode || audio === "dub" && !episode.isDualAudio) {
    return json({ error: `Pahenime ${audio} episode ${episodeNumber} not found` }, 404);
  }

  const player = new URL("/player", SITE);
  player.searchParams.set("id", episode.id);
  const streams = [{
    url: player.href,
    type: "embed",
    server: "Pahenime",
    referer: `${SITE}/`,
    priority: 5,
    isActive: true,
  }];

  try {
    const source = await playbackSource(episode, audio, player.href);
    if (source) streams.push({
      url: buildProxiedStream(request, episode, source),
      type: "hls",
      server: source.server,
      referer: new URL(request.url).origin + "/",
      priority: 4,
      isActive: false,
      quality: source.quality,
      audioTrack: source.audioTrack,
      proxied: true,
    });
  } catch {}

  return json({
    anilistId: Number(anilistId),
    episode: Number(episodeNumber),
    providerEpisode: episode.number,
    audio,
    intro: null,
    outro: null,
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
          "Access-Control-Allow-Methods": "GET,OPTIONS",
          "Access-Control-Allow-Headers": "*",
        },
      });
    }

    const path = new URL(request.url).pathname;
    if (path === "/stream/pahenime") return handleStream(request);
    let match = path.match(/^\/watch\/pahenime\/(\d+)\/(sub|dub)\/pahenime-(\d+(?:\.\d+)?)\/?$/);
    try {
      if (match) return await handleWatch(match[1], match[2], match[3], request);
      match = path.match(/^\/episodes\/pahenime\/(\d+)\/?$/);
      if (match) return json(await getEpisodes(Number(match[1])));
      return json({ error: "Not found" }, 404);
    } catch (error) {
      return json({ error: error.message, "Raw-ERROR": error.rawBody ?? null, stack: error.stack }, error.status ?? 500);
    }
  },
};
