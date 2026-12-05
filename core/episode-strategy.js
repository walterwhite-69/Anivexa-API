import {
  getAsync, setAsync, isFresh, needsRefresh,
  episodeTTL,
} from "./smartcache.js";
import { getEpisodes as anihqEpisodes } from "../providers/anihq.js";
import { getEpisodes as reanimeEpisodes } from "../providers/reanime.js";
import { getEpisodes as anikotoEpisodes } from "../providers/anikoto.js";
import { getEpisodes as animeggEpisodes } from "../providers/animegg.js";
import { getEpisodes as animenosubEpisodes } from "../providers/animenosub.js";
import { getEpisodes as anizoneEpisodes } from "../providers/anizone.js";
import { getEpisodes as aniwavesEpisodes } from "../providers/aniwaves.js";
import { getEpisodes as pahenimeEpisodes } from "../providers/pahenime.js";
import { getEpisodes as kaaEpisodes    } from "../providers/kickassanime.js";
import { getEpisodes as animedunyaEpisodes } from "../providers/animedunya.js";
import { getEpisodes as animeonsenEpisodes } from "../providers/animeonsen.js";
import { getEpisodes as anipmEpisodes } from "../providers/anipm.js";
import { getEpisodes as animeheavenEpisodes } from "../providers/animeheaven.js";
import { getEpisodes as mmaniEpisodes } from "../providers/mmani.js";
import { getEpisodes as animesaltEpisodes } from "../providers/animesalt.js";
const inflight  = new Map();
const bgRunning = new Set();

function dedupe(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = Promise.resolve().then(fn).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

function bg(key, fn) {
  if (bgRunning.has(key)) return;
  bgRunning.add(key);
  Promise.resolve()
    .then(fn)
    .catch(e => console.error(`[bg:${key}]`, e.message))
    .finally(() => bgRunning.delete(key));
}

async function withCache(key, status, fetchFn) {
  const [ttl, refreshAfter] = episodeTTL(status);
  const entry = await getAsync(key);

  if (isFresh(entry)) {
    if (needsRefresh(entry)) {
      bg(key, async () => {
        const data = await fetchFn();
        await setAsync(key, data, ttl, refreshAfter);
      });
    }
    return entry.data;
  }

  const data = await fetchFn();
  await setAsync(key, data, ttl, refreshAfter);
  return data;
}

function orderEpisodeFields(data) {
  if (!data?.episodes || typeof data.episodes !== "object") return data;
  const episodes = Object.fromEntries(Object.entries(data.episodes).map(([audio, list]) => [
    audio,
    Array.isArray(list)
      ? list.map(({ id, audio: itemAudio, sourceNumber, ...episode }) => ({
        ...(id === undefined ? {} : { id }),
        ...(sourceNumber === undefined ? {} : { sourceNumber }),
        ...(itemAudio === undefined ? {} : { audio: itemAudio }),
        ...episode,
      }))
      : list,
  ]));
  return { ...data, episodes };
}

async function safe(label, fn) {
  try   { return { ok: true,  data: orderEpisodeFields(await fn()) }; }
  catch (e) { console.error(`[ep:${label}]`, e.message); return { ok: false, error: e.message, stack: e.stack }; }
}

const PROVIDER_ALIASES = {
  anihq: "anihq",
  reanime:  "reanime",
  anikoto:  "anikoto",
  animegg:  "animegg",
  animenosub: "animenosub",
  anizone: "anizone",
  aniwaves: "aniwaves",
  pahenime: "pahenime",
  kaa:    "kaa",
  animedunya: "animedunya",
  animeonsen: "animeonsen",
  anipm: "anipm",
  animeheaven: "animeheaven",
  mmani: "mmani",
  animesalt: "animesalt",
};

export function resolveProviders(rawNames) {
  const resolved = new Set();
  const unknown  = [];
  for (const raw of rawNames) {
    const name = PROVIDER_ALIASES[raw.toLowerCase()];
    if (name) resolved.add(name);
    else unknown.push(raw);
  }
  return { resolved, unknown };
}

function providerFns(anilistId, status, ctx) {
  return {
    anihq: () => withCache(`epv:match4:anihq:${anilistId}`, status, () => anihqEpisodes(anilistId, ctx)),
    reanime:  () => withCache(`epv:match4:reanime:${anilistId}`, status, () => reanimeEpisodes(anilistId, ctx)),
    anikoto:  () => withCache(`epv:match4:anikoto:${anilistId}`, status, () => anikotoEpisodes(anilistId, ctx)),
    animegg:  () => withCache(`epv:match4:animegg:${anilistId}`, status, () => animeggEpisodes(anilistId, ctx)),
    animenosub: () => withCache(`epv:match4:animenosub:${anilistId}`, status, () => animenosubEpisodes(anilistId, ctx)),
    anizone: () => withCache(`epv:match4:anizone:${anilistId}`, status, () => anizoneEpisodes(anilistId, ctx)),
    aniwaves: () => withCache(`epv:match4:aniwaves:${anilistId}`, status, () => aniwavesEpisodes(anilistId, ctx)),
    pahenime: () => withCache(`epv:match4:pahenime:${anilistId}`, status, () => pahenimeEpisodes(anilistId, ctx)),
    kaa:    () => withCache(`epv:match4:kaa:${anilistId}`, status, () => kaaEpisodes(anilistId, ctx)),
    animedunya: () => withCache(`epv:animedunya:${anilistId}`, status, () => animedunyaEpisodes(anilistId, ctx)),
    animeonsen: () => withCache(`epv:match4:animeonsen:${anilistId}`, status, () => animeonsenEpisodes(anilistId, ctx)),
    anipm: () => withCache(`epv:match3:anipm:${anilistId}`, status, () => anipmEpisodes(anilistId, ctx)),
    animeheaven: () => withCache(`epv:match1:animeheaven:${anilistId}`, status, () => animeheavenEpisodes(anilistId, ctx)),
    mmani: () => withCache(`epv:match1:mmani:${anilistId}`, status, () => mmaniEpisodes(anilistId, ctx)),
    animesalt: () => withCache(`epv:match4:animesalt:${anilistId}`, status, () => animesaltEpisodes(anilistId, ctx)),
  };
}

export async function buildFilteredEpisodesWithCache(anilistId, providers, media, anizip) {
  const status = media?.status ?? "RELEASING";
  const ctx  = { media, anizip, maxPages: undefined };
  const fns  = providerFns(anilistId, status, ctx);

  const pairs = await Promise.all(
    [...providers].map(async (name) => {
      const result = await safe(name, fns[name]);
      return [name, result.ok ? result.data : { error: result.error, stack: result.stack }];
    })
  );

  return Object.fromEntries(pairs);
}

export async function buildEpisodesWithCache(anilistId, media, anizip) {
  const status = media?.status ?? "RELEASING";
  const ctx = { media, anizip, maxPages: undefined };

  const [anihq, reanime, anikoto, animegg, animenosub, anizone, aniwaves, pahenime, kaa, animedunya, animeonsen, anipm, animeheaven, mmani, animesalt] = await Promise.all([
    safe("anihq",      () => withCache(`epv:match4:anihq:${anilistId}`,      status, () => anihqEpisodes(anilistId, ctx))),
    safe("reanime",    () => withCache(`epv:match4:reanime:${anilistId}`,    status, () => reanimeEpisodes(anilistId, ctx))),
    safe("anikoto",    () => withCache(`epv:match4:anikoto:${anilistId}`,    status, () => anikotoEpisodes(anilistId, ctx))),
    safe("animegg",    () => withCache(`epv:match4:animegg:${anilistId}`,    status, () => animeggEpisodes(anilistId, ctx))),
    safe("animenosub", () => withCache(`epv:match4:animenosub:${anilistId}`, status, () => animenosubEpisodes(anilistId, ctx))),
    safe("anizone",    () => withCache(`epv:match4:anizone:${anilistId}`,    status, () => anizoneEpisodes(anilistId, ctx))),
    safe("aniwaves",   () => withCache(`epv:match4:aniwaves:${anilistId}`,   status, () => aniwavesEpisodes(anilistId, ctx))),
    safe("pahenime",   () => withCache(`epv:match4:pahenime:${anilistId}`, status, () => pahenimeEpisodes(anilistId, ctx))),
    safe("kaa",        () => withCache(`epv:match4:kaa:${anilistId}`,        status, () => kaaEpisodes(anilistId, ctx))),
    safe("animedunya", () => withCache(`epv:animedunya:${anilistId}`, status, () => animedunyaEpisodes(anilistId, ctx))),
    safe("animeonsen", () => withCache(`epv:match4:animeonsen:${anilistId}`, status, () => animeonsenEpisodes(anilistId, ctx))),
    safe("anipm",      () => withCache(`epv:match3:anipm:${anilistId}`,      status, () => anipmEpisodes(anilistId, ctx))),
    safe("animeheaven", () => withCache(`epv:match1:animeheaven:${anilistId}`, status, () => animeheavenEpisodes(anilistId, ctx))),
    safe("mmani",      () => withCache(`epv:match1:mmani:${anilistId}`,      status, () => mmaniEpisodes(anilistId, ctx))),
    safe("animesalt",  () => withCache(`epv:match4:animesalt:${anilistId}`, status, () => animesaltEpisodes(anilistId, ctx))),
  ]);

  return {
    anihq:       anihq.ok       ? anihq.data       : { error: anihq.error,       stack: anihq.stack },
    reanime:     reanime.ok     ? reanime.data     : { error: reanime.error,     stack: reanime.stack },
    anikoto:     anikoto.ok     ? anikoto.data     : { error: anikoto.error,     stack: anikoto.stack },
    animegg:     animegg.ok     ? animegg.data     : { error: animegg.error,     stack: animegg.stack },
    animenosub:  animenosub.ok  ? animenosub.data  : { error: animenosub.error,  stack: animenosub.stack },
    anizone:     anizone.ok     ? anizone.data     : { error: anizone.error,     stack: anizone.stack },
    aniwaves:    aniwaves.ok    ? aniwaves.data    : { error: aniwaves.error,    stack: aniwaves.stack },
    pahenime:    pahenime.ok    ? pahenime.data    : { error: pahenime.error,    stack: pahenime.stack },
    kaa:         kaa.ok         ? kaa.data         : { error: kaa.error,         stack: kaa.stack },
    animedunya:  animedunya.ok  ? animedunya.data  : { error: animedunya.error,  stack: animedunya.stack },
    animeonsen:  animeonsen.ok  ? animeonsen.data  : { error: animeonsen.error,  stack: animeonsen.stack },
    anipm:       anipm.ok       ? anipm.data       : { error: anipm.error,       stack: anipm.stack },
    animeheaven: animeheaven.ok ? animeheaven.data : { error: animeheaven.error, stack: animeheaven.stack },
    mmani:       mmani.ok       ? mmani.data       : { error: mmani.error,       stack: mmani.stack },
    animesalt:   animesalt.ok   ? animesalt.data   : { error: animesalt.error,   stack: animesalt.stack },
  };
}
