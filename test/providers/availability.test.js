import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const PROVIDER_MODULES = {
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

const PROVIDER_CASES = JSON.parse(readFileSync(new URL("../../scripts/provider-cases.json", import.meta.url), "utf8"));

for (const [providerName, filename] of Object.entries(PROVIDER_MODULES)) {
  test(`${providerName} exposes catalog and worker entrypoints for its configured scenario`, async () => {
    const provider = await import(`../../providers/${filename}`);
    const providerCase = PROVIDER_CASES[providerName];

    assert.equal(typeof provider.getEpisodes, "function", `${providerName} should expose getEpisodes`);
    assert.equal(typeof provider.default?.fetch, "function", `${providerName} should expose a worker fetch handler`);
    assert.match(providerCase?.anilistId ?? "", /^\d+$/, `${providerName} should have an AniList test case`);
    assert.ok(providerCase?.title, `${providerName} should have a representative title`);

    const response = await provider.default.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
    assert.equal(response.status, 204, `${providerName} should accept the worker preflight request`);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
  });
}
