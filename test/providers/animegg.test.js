import assert from "node:assert/strict";
import { test } from "node:test";

import animegg, { getEpisodes } from "../../providers/animegg.js";

test("animegg exposes catalog and worker entrypoints with a working preflight", async () => {
  assert.equal(typeof getEpisodes, "function");
  assert.equal(typeof animegg, "object");
  assert.equal(typeof animegg.fetch, "function");

  const response = await animegg.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});
