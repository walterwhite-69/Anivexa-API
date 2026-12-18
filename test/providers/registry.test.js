import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const EXPECTED_PROVIDERS = [
  "anihq", "reanime", "anikoto", "animegg", "animenosub", "anizone",
  "pahenime", "animesalt", "kaa", "animedunya", "animeonsen", "anipm", "animeheaven", "mmani",
];

const PROVIDER_FILES = {
  anihq: "anihq.js",
  reanime: "reanime.js",
  anikoto: "anikoto.js",
  animegg: "animegg.js",
  animenosub: "animenosub.js",
  anizone: "anizone.js",
  pahenime: "pahenime.js",
  animesalt: "animesalt.js",
  kaa: "kickassanime.js",
  animedunya: "animedunya.js",
  animeonsen: "animeonsen.js",
  anipm: "anipm.js",
  animeheaven: "animeheaven.js",
  mmani: "mmani.js",
};

test("the API provider registry, modules, docs, and live cases stay aligned", async () => {
  const { default: worker } = await import("../../index.js");
  const response = await worker.fetch(new Request("https://anivexa.local/"), { API_VERSION: "2.3" });
  const registry = await response.json();
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  const htmlDocs = readFileSync(new URL("../../docs/index.html", import.meta.url), "utf8");
  const providerCases = JSON.parse(readFileSync(new URL("../../scripts/provider-cases.json", import.meta.url), "utf8"));
  const documentedNames = [...readme.matchAll(/^\| .+ \| `([a-z]+)` \|$/gm)].map((match) => match[1]);
  const documentedHtmlNames = [...htmlDocs.matchAll(/href="#watch-([a-z]+)"/g)].map((match) => match[1]);

  assert.deepEqual(registry.providers, EXPECTED_PROVIDERS);
  assert.deepEqual(Object.keys(PROVIDER_FILES), EXPECTED_PROVIDERS);
  for (const file of Object.values(PROVIDER_FILES)) {
    assert.ok(existsSync(new URL(`../../providers/${file}`, import.meta.url)), `${file} should exist`);
  }
  assert.deepEqual(documentedNames, EXPECTED_PROVIDERS);
  assert.deepEqual(documentedHtmlNames, EXPECTED_PROVIDERS);
  assert.deepEqual(Object.keys(providerCases), EXPECTED_PROVIDERS);
  for (const provider of EXPECTED_PROVIDERS) {
    assert.match(providerCases[provider].anilistId, /^\d+$/);
    assert.ok(providerCases[provider].title);
  }
});
