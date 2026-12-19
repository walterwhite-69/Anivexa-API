import assert from "node:assert/strict";
import { test } from "node:test";

import animesalt, { getEpisodes } from "../../providers/animesalt.js";

test("animesalt exposes catalog and worker entrypoints with a working preflight", async () => {
  assert.equal(typeof getEpisodes, "function");
  assert.equal(typeof animesalt, "object");
  assert.equal(typeof animesalt.fetch, "function");

  const response = await animesalt.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});
