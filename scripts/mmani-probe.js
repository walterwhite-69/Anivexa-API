// Diagnoses what MMani serves to this machine and where the JavaScript-built
// parts (search results, episode list, player) get their data.
//
//   node scripts/mmani-probe.js "Horror Collector" [seriesId=411725] [episode=01] [server=10]
//
// Prints a report and saves it to mmani-probe.txt - paste that file back.
import "dotenv/config";
import { writeFileSync } from "node:fs";
import {
  describePage,
  extractTokenCandidates,
  fetchSearch,
  mmaniFetch,
  parseEpisodes,
  parseSearchResponse,
  parseServers,
  watchPath,
} from "../providers/mmani.js";

const [query = "Horror Collector", seriesId = "411725", episode = "01", server = "10"] = process.argv.slice(2);
const out = [];
const log = (...parts) => { const line = parts.join(" "); out.push(line); console.log(line); };
// Raw pages are small (~15-50 KB) and contain every inline script, so embed them: one file answers everything.
const raw = (label, html, max = 60_000) => {
  out.push(`\n----- RAW ${label} (${Math.min(html.length, max)} of ${html.length} chars) -----`);
  out.push(html.slice(0, max));
  out.push(`----- END RAW ${label} -----`);
};
const embeddedScripts = new Set();
const clip = (value, max = 220) => String(value).replace(/\s+/g, " ").slice(0, max);

const IGNORED_SCRIPT_HOSTS = /googlesyndication|googletagmanager|google-analytics|doubleclick|adsbygoogle|cloudflareinsights|histats|cdnjs|jsdelivr|unpkg|gstatic|facebook|twitter|yandex|disqus/i;
const HINTS = [
  /fetch\s*\([^)]{0,200}\)/g,
  /\.(?:get|post|ajax|getJSON|load)\s*\(\s*[^)]{0,200}\)/g,
  /["'`](?:https?:)?\/\/[^"'`\s]+\.json[^"'`\s]*["'`]/g,
  /["'`][^"'`\s]*(?:wp-json|admin-ajax|\/api\/|\/ajax\/|search\.php|\/search\?)[^"'`\s]*["'`]/g,
  /["'`][^"'`\s]*(?:episodes?|playsub|sources?)[^"'`\s]*\.(?:php|json)[^"'`\s]*["'`]/g,
];

async function safeFetch(label, path, options) {
  try {
    const body = await mmaniFetch(path, options);
    log(`[ok] ${label}: ${describePage(body).bytes} bytes`);
    return body;
  } catch (error) {
    log(`[FAIL] ${label}: ${error.message}`);
    if (error.rawBody) log(`       body: ${clip(error.rawBody, 300)}`);
    return null;
  }
}

function scriptsOf(html, pageUrl) {
  const external = [];
  for (const match of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    try { external.push(new URL(match[1], pageUrl).href); } catch { /* ignore */ }
  }
  const inline = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1]).filter((text) => text.trim());
  return { external: [...new Set(external)].filter((url) => !IGNORED_SCRIPT_HOSTS.test(url)), inline };
}

async function endpointHints(label, html, pageUrl) {
  const { external, inline } = scriptsOf(html, pageUrl);
  log(`  ${label}: ${inline.length} inline script(s), ${external.length} external script(s)`);
  for (const url of external) log(`    script: ${url}`);
  const sources = inline.map((text, index) => [`inline#${index + 1}`, text]);
  for (const url of external.slice(0, 14)) {
    try {
      const text = await mmaniFetch(url, { headers: { Accept: "*/*", "Sec-Fetch-Dest": "script", "Sec-Fetch-Mode": "no-cors" } });
      if (text.length < 600_000) sources.push([new URL(url).pathname, text]);
      // the site's own scripts (not ad/analytics libraries) are what builds the grid/episodes/player: embed them whole
      if (/\/(?:template|static|js)\//.test(new URL(url).pathname) && !embeddedScripts.has(new URL(url).pathname) && embeddedScripts.size < 4) {
        embeddedScripts.add(new URL(url).pathname);
        raw(`SCRIPT ${url}`, text, 150_000);
      }
    } catch (error) { log(`    (could not read ${url}: ${error.message})`); }
  }
  const seen = new Set();
  for (const [name, text] of sources) {
    for (const pattern of HINTS) {
      for (const match of text.matchAll(pattern)) {
        const hint = clip(match[0]);
        if (seen.has(hint) || seen.size >= 60) continue;
        seen.add(hint);
        log(`    hint [${name}] ${hint}`);
      }
    }
  }
  if (!seen.size) log("    (no fetch/ajax/json hints found in the scripts)");
}

async function main() {
  log(`MMani probe  ${new Date().toISOString()}  node ${process.version}`);
  log(`transport: ${process.env.MMANI_TRANSPORT || "wreq (browser fingerprint)"}  base: ${process.env.MMANI_BASE_URL || "default"}`);

  log("\n=== 1. SEARCH PAGE ===");
  const searchHtml = await safeFetch(`search "${query}"`, "/search/", { params: { wd: query } });
  if (searchHtml) {
    log(`  page: ${JSON.stringify(describePage(searchHtml))}`);
    raw("SEARCH PAGE", searchHtml);
    log(`  X-KF-Req token candidates found in the page: ${JSON.stringify(extractTokenCandidates(searchHtml))}`);
    log(`  AppConfig: ${clip(searchHtml.match(/AppConfig\s*=\s*\{[\s\S]{0,4000}?\}\s*;?/)?.[0] ?? "(not found in the HTML)", 700)}`);
    const results = parseSearchResponse(searchHtml);
    log(`  parsed results: ${results.length}`);
    for (const result of results.slice(0, 5)) log(`    ${JSON.stringify(result)}`);
    if (!results.length) {
      log("  -> results are not in the HTML. Looking for the request that fills them in:");
      await endpointHints("search page", searchHtml, `${process.env.MMANI_BASE_URL || "https://mmani.bluesagenaturals.com"}/search/`);
      log(`  first 700 chars of the page body: ${clip(searchHtml, 700)}`);
    }
  }

  log("\n=== 1b. SEARCH API (ajax.php) ===");
  try {
    const body = await fetchSearch(query);
    const results = parseSearchResponse(body);
    log(`  [ok] ${body.length} bytes, parsed ${results.length} result(s)`);
    for (const result of results.slice(0, 5)) log(`    ${JSON.stringify(result)}`);
    if (!results.length) log(`  body: ${clip(body, 400)}`);
  } catch (error) {
    log(`  [FAIL] ${error.message}`);
    if (error.rawBody) log(`  body: ${clip(error.rawBody, 300)}`);
    log("  -> ajax.php rejects this client. In the browser: DevTools > Network > the ajax.php request > right-click > Copy > Copy as cURL (bash), and send it (cookie values can be blanked).");
  }

  log(`\n=== 2. SERIES PAGE /up/${seriesId} ===`);
  const seriesHtml = await safeFetch("series page", `/up/${seriesId}`);
  if (seriesHtml) {
    log(`  page: ${JSON.stringify(describePage(seriesHtml))}`);
    raw("SERIES PAGE", seriesHtml);
    log(`  episode links in the HTML: ${parseEpisodes(seriesHtml, seriesId).length}`);
    if (!parseEpisodes(seriesHtml, seriesId).length) await endpointHints("series page", seriesHtml, `/up/${seriesId}`);
  }

  log(`\n=== 3. WATCH PAGE ep ${episode} server ${server} ===`);
  const watch = watchPath(seriesId, episode, server);
  const watchHtml = await safeFetch("watch page", watch);
  if (watchHtml) {
    log(`  page: ${JSON.stringify(describePage(watchHtml))}`);
    raw("WATCH PAGE", watchHtml);
    const servers = parseServers(watchHtml);
    log(`  player buttons parsed: ${servers.length}`);
    for (const item of servers) log(`    ${item.label ?? "(no label)"} ${item.quality ?? "?"}p -> ${item.url}`);
    if (!servers.length) {
      log("  -> no playsub.php buttons in the HTML. Looking for the request that fills them in:");
      await endpointHints("watch page", watchHtml, watch);
      log(`  first 700 chars of the page body: ${clip(watchHtml, 700)}`);
    }
  }

  writeFileSync("mmani-probe.txt", `${out.join("\n")}\n`);
  console.log("\nSaved to mmani-probe.txt - send that file back.");
}

main().catch((error) => { console.error(error); process.exit(1); });
