import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import {
  collectAudioTracks,
  collectSubtitleTracks,
  describeStreamServer,
  displayUrl,
  validateReferenceUrl,
} from "../test-support/provider-test-utils.js";

const API_ORIGIN = "https://anivexa.test";
const API_ENV = { API_VERSION: "2.3" };
const PROVIDER_CASES = JSON.parse(readFileSync(new URL("./provider-cases.json", import.meta.url), "utf8"));
const RUN_TIMEOUT_MS = 12 * 60_000;
const reportLog = console.log.bind(console);
const reportError = console.error.bind(console);

function usage() {
  return [
    "Exercise provider episodes and watch routes by calling the Anivexa worker in-process.",
    "No API server needs to be running. Provider websites and AniList still need internet access.",
    "",
    "Usage:",
    "  npm run test:providers",
    "  npm run test:providers -- --provider reanime",
    "  npm run test:providers -- --provider reanime,anihq",
    "  npm run test:providers -- --anime-id 16498 --audio sub",
    "",
    "Options:",
    "  --anime-id <id>       Override configured sample IDs",
    "  --provider <names>    Comma-separated API provider names; repeatable",
    "  --audio <mode>        sub, dub, or all (default: all available modes)",
    "  --help                Show this help",
    "",
    "The check reads episode and watch responses only. It reports servers, source types,",
    "audio metadata, and subtitle tracks; it never requests stream or subtitle URLs.",
  ].join("\n");
}

function parseArguments(args) {
  let anilistId = null;
  let audio = "all";
  const requestedProviders = [];
  let help = false;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    const option = arg.startsWith("--") ? arg.split("=", 1)[0] : null;
    const inlineValue = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : null;
    if (option === "--anime-id") {
      anilistId = inlineValue ?? args[++index];
      if (!anilistId) throw new Error("--anime-id requires a value.");
      continue;
    }
    if (option === "--provider") {
      const value = inlineValue ?? args[++index];
      if (!value) throw new Error("--provider requires one or more API names.");
      const names = value.split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
      if (!names.length) throw new Error("--provider requires at least one API name.");
      requestedProviders.push(...names);
      continue;
    }
    if (option === "--audio") {
      audio = (inlineValue ?? args[++index] ?? "").toLowerCase();
      if (!["all", "sub", "dub"].includes(audio)) throw new Error("--audio must be sub, dub, or all.");
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (anilistId !== null && (!/^\d+$/.test(String(anilistId)) || !Number.isSafeInteger(Number(anilistId)) || Number(anilistId) < 1)) {
    throw new Error("AniList ID must be a positive integer.");
  }
  return { anilistId: anilistId === null ? null : String(anilistId), audio, requestedProviders, help };
}

function safeFailureDetail(message, status) {
  if (status) return `HTTP ${status}`;
  const value = String(message ?? "");
  const httpStatus = value.match(/\bHTTP\s+(\d{3})\b/i)?.[1];
  if (httpStatus) return `HTTP ${httpStatus}`;
  if (/timeout|timed out|abort/i.test(value)) return "request timed out";
  if (/fetch failed|ECONN|ENOTFOUND|network|socket|TLS/i.test(value)) return "upstream network request failed";
  if (/could not confidently match|match not found|no title match/i.test(value)) return "provider did not match the configured title";
  if (/no .*episodes/i.test(value)) return "provider returned no episodes";
  if (/no .*servers|no .*streams/i.test(value)) return "provider returned no stream servers";
  return "provider request failed";
}

async function fetchWorkerJson(worker, path) {
  let response;
  try {
    response = await worker.fetch(new Request(new URL(path, API_ORIGIN)), API_ENV);
  } catch (error) {
    throw new Error(safeFailureDetail(error.message));
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`HTTP ${response.status}: worker response was not valid JSON`);
  }
  return { response, payload };
}

function countEpisodes(providerResult) {
  const episodes = providerResult?.episodes;
  if (!episodes || typeof episodes !== "object") return null;
  return {
    sub: Array.isArray(episodes.sub) ? episodes.sub.length : 0,
    dub: Array.isArray(episodes.dub) ? episodes.dub.length : 0,
  };
}

function routeEpisodeNumber(episode, provider) {
  const value = Number(episode?.number ?? episode?.sourceNumber);
  if (!Number.isFinite(value)) return null;
  if (!Number.isInteger(value) && !["anihq", "pahenime"].includes(provider)) return null;
  return String(value);
}

function chooseEpisodes(providerResult, providerName, audioMode) {
  const modes = audioMode === "all" ? ["sub", "dub"] : [audioMode];
  const selected = [];
  for (const audio of modes) {
    const episodes = providerResult?.episodes?.[audio];
    if (!Array.isArray(episodes)) continue;
    const episode = episodes.find((item) => routeEpisodeNumber(item, providerName) !== null);
    if (episode) selected.push({ audio, number: routeEpisodeNumber(episode, providerName), id: episode.id });
  }
  return selected;
}

function watchPath(providerName, anilistId, selected) {
  if (providerName === "animesalt" && typeof selected.id === "string") {
    return selected.id.startsWith("/") ? selected.id : `/${selected.id}`;
  }
  return `/watch/${providerName}/${anilistId}/${selected.audio}/${providerName}-${encodeURIComponent(selected.number)}`;
}

async function testWatch(worker, providerName, anilistId, selected) {
  const path = watchPath(providerName, anilistId, selected);
  const result = {
    audio: selected.audio,
    episode: selected.number,
    path,
    status: "failed",
    servers: [],
    subtitles: [],
    audioTracks: [],
    otherServers: [],
    failedServers: [],
    error: "",
  };

  let response;
  let payload;
  try {
    ({ response, payload } = await fetchWorkerJson(worker, path));
  } catch (error) {
    result.error = error.message;
    return result;
  }
  if (!response.ok) {
    result.error = safeFailureDetail(payload?.error, response.status);
    return result;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    result.error = "watch response was not an object";
    return result;
  }
  if (!Array.isArray(payload.streams) || payload.streams.length === 0) {
    result.error = "watch response contained no stream servers";
    return result;
  }

  result.status = "passed";
  result.responseKeys = Object.keys(payload).sort();
  result.audioTracks = collectAudioTracks(payload);
  result.subtitles = collectSubtitleTracks(payload);
  result.servers = payload.streams.map((stream, index) => describeStreamServer(stream, index, API_ORIGIN));
  result.otherServers = [
    ...(Array.isArray(payload.allServers) ? payload.allServers : []),
    ...(Array.isArray(payload.embeds) ? payload.embeds : []),
  ].map((server, index) => describeStreamServer(server, index, API_ORIGIN));
  result.failedServers = (Array.isArray(payload.failedServers) ? payload.failedServers : []).map((failure) => ({
    name: String(failure?.name ?? failure?.server?.serverName ?? failure?.server?.name ?? "unnamed server"),
    error: safeFailureDetail(failure?.error),
  }));

  const invalidReferences = result.servers.flatMap((server) => server.urls).filter((reference) => !reference.ok);
  const missingReferences = result.servers.filter((server) => server.urls.length === 0);
  const invalidSubtitleReferences = result.subtitles.filter((track) => !track.url || !validateReferenceUrl(track.url, API_ORIGIN));
  if (invalidReferences.length || missingReferences.length || invalidSubtitleReferences.length) {
    result.status = "failed";
    result.error = [
      invalidReferences.length ? `${invalidReferences.length} source URL(s) are invalid` : "",
      missingReferences.length ? `${missingReferences.length} stream server(s) have no source URL` : "",
      invalidSubtitleReferences.length ? `${invalidSubtitleReferences.length} subtitle track(s) have no valid reference URL` : "",
    ].filter(Boolean).join("; ");
  }
  if (result.failedServers.length && result.status === "passed") result.status = "partial";
  return result;
}

async function testProvider(worker, providerName, anilistId, audioMode, sampleTitle = "") {
  const row = {
    provider: providerName,
    anilistId,
    title: sampleTitle,
    catalog: "failed",
    episodes: { sub: 0, dub: 0 },
    watches: [],
    error: "",
  };
  const catalogPath = `/episodes/${encodeURIComponent(providerName)}/${anilistId}?map=false`;
  let response;
  let payload;
  try {
    ({ response, payload } = await fetchWorkerJson(worker, catalogPath));
  } catch (error) {
    row.error = `episodes: ${error.message}`;
    return row;
  }
  if (!response.ok) {
    row.error = `episodes: ${safeFailureDetail(payload?.error, response.status)}`;
    return row;
  }

  const providerResult = payload?.[providerName];
  if (!providerResult || providerResult.error) {
    row.error = `episodes: ${safeFailureDetail(providerResult?.error ?? "provider missing from response")}`;
    return row;
  }
  row.episodes = countEpisodes(providerResult);
  if (!row.episodes) {
    row.error = "episodes: response is missing the episodes object";
    return row;
  }
  row.catalog = "passed";
  if (row.episodes.sub + row.episodes.dub === 0) {
    row.catalog = "failed";
    row.error = "episodes: configured sample did not resolve to any episodes";
    return row;
  }

  const selected = chooseEpisodes(providerResult, providerName, audioMode);
  if (!selected.length) {
    row.error = `episodes: no route-compatible ${audioMode} episode was returned`;
    return row;
  }
  for (const episode of selected) {
    row.watches.push(await testWatch(worker, providerName, anilistId, episode));
  }
  return row;
}

function printProviderReport(row) {
  reportLog(`\n${row.provider} · AniList ${row.anilistId}${row.title ? ` · ${row.title}` : ""}`);
  reportLog(`  EPISODES ${row.catalog.toUpperCase()} · sub ${row.episodes.sub ?? "—"}, dub ${row.episodes.dub ?? "—"}`);
  if (row.error) reportLog(`  FAIL ${row.error}`);
  for (const watch of row.watches) {
    reportLog(`  WATCH ${watch.status.toUpperCase()} · ${watch.audio} episode ${watch.episode} · ${watch.servers.length} server(s)`);
    if (watch.error) reportLog(`    FAIL ${watch.error}`);
    for (const server of watch.servers) {
      reportLog(`    SERVER ${server.name} · ${server.type}${server.audio ? ` · audio ${server.audio}` : ""}${server.active ? " · active" : ""}`);
      for (const reference of server.urls) reportLog(`      SOURCE ${reference.ok ? "OK" : "INVALID"} · ${reference.display}`);
    }
    for (const track of watch.audioTracks) {
      reportLog(`    AUDIO TRACK ${track.label || "unnamed"} · ${track.language || "language unavailable"}${track.codec ? ` · ${track.codec}` : ""}`);
    }
    for (const track of watch.subtitles) {
      reportLog(`    SUBTITLE ${track.label || "unnamed"} · ${track.language || "language unavailable"} · ${track.format || "format unavailable"}${track.isDefault ? " · default" : ""} · ${displayUrl(track.url, API_ORIGIN)}`);
    }
    if (!watch.subtitles.length) reportLog("    SUBTITLES none returned in this watch response");
    for (const server of watch.otherServers) reportLog(`    OTHER SERVER ${server.name} · ${server.type}`);
    for (const failure of watch.failedServers) reportLog(`    SERVER ERROR ${failure.name} · ${failure.error}`);
    if (watch.responseKeys?.length) reportLog(`    RESPONSE FIELDS ${watch.responseKeys.join(", ")}`);
  }
}

function printSummary(rows, suppressedProviderLogs) {
  const failed = rows.filter((row) => row.catalog !== "passed" || row.error || !row.watches.length || row.watches.some((watch) => watch.status !== "passed"));
  reportLog(`\nSummary: ${rows.length - failed.length} passed · ${failed.length} failed · ${suppressedProviderLogs} provider log line(s) suppressed`);
}

async function mapLimit(items, limit, callback) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await callback(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  const selectedProviders = options.requestedProviders.length
    ? [...new Set(options.requestedProviders)]
    : Object.keys(PROVIDER_CASES);
  const unknown = selectedProviders.filter((name) => !Object.hasOwn(PROVIDER_CASES, name));
  if (unknown.length) throw new Error(`Unknown provider API name(s): ${unknown.join(", ")}.`);

  process.env.CACHE_ENABLED = "false";
  const { default: worker } = await import("../index.js");
  reportLog(`Anivexa in-process provider scenario report · ${selectedProviders.length} provider(s)`);
  reportLog("This run only reads Anivexa worker responses. Returned media/subtitle URLs are not fetched.");
  const deadline = setTimeout(() => {
    reportError(`Provider scenario run exceeded ${Math.round(RUN_TIMEOUT_MS / 60_000)} minutes and was stopped.`);
    process.exit(2);
  }, RUN_TIMEOUT_MS);
  const originalLog = console.log;
  const originalError = console.error;
  let suppressedProviderLogs = 0;
  console.log = () => { suppressedProviderLogs++; };
  console.error = () => { suppressedProviderLogs++; };
  try {
    const rows = await mapLimit(selectedProviders, 2, async (providerName) => {
      const sample = PROVIDER_CASES[providerName] ?? {};
      const anilistId = options.animeId ?? String(sample.anilistId ?? "");
      if (!/^\d+$/.test(anilistId) || Number(anilistId) < 1) {
        const row = { provider: providerName, anilistId: anilistId || "—", title: "", catalog: "failed", episodes: { sub: 0, dub: 0 }, watches: [], error: "configured sample has no valid AniList ID" };
        printProviderReport(row);
        return row;
      }
      let row;
      try {
        row = await testProvider(worker, providerName, anilistId, options.audio, options.animeId === null ? String(sample.title ?? "") : "");
      } catch (error) {
        row = { provider: providerName, anilistId, title: String(sample.title ?? ""), catalog: "failed", episodes: { sub: 0, dub: 0 }, watches: [], error: safeFailureDetail(error.message) };
      }
      printProviderReport(row);
      return row;
    });
    printSummary(rows, suppressedProviderLogs);
    if (rows.some((row) => row.catalog !== "passed" || row.error || !row.watches.length || row.watches.some((watch) => watch.status !== "passed"))) {
      process.exitCode = 1;
    }
  } finally {
    console.log = originalLog;
    console.error = originalError;
    clearTimeout(deadline);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Provider scenario could not complete: ${safeFailureDetail(error.message)}`);
    process.exitCode = 1;
  });
}

export { chooseEpisodes, parseArguments, testProvider, testWatch };
