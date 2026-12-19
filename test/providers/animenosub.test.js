import assert from "node:assert/strict";
import { test } from "node:test";

import animenosub, { getEpisodes } from "../../providers/animenosub.js";

test("animenosub exposes catalog and worker entrypoints with a working preflight", async () => {
  assert.equal(typeof getEpisodes, "function");
  assert.equal(typeof animenosub, "object");
  assert.equal(typeof animenosub.fetch, "function");

  const response = await animenosub.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});
