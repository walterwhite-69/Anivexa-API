import assert from "node:assert/strict";
import { test } from "node:test";

import reanime, { getEpisodes } from "../../providers/reanime.js";

test("reanime exposes catalog and worker entrypoints with a working preflight", async () => {
  assert.equal(typeof getEpisodes, "function");
  assert.equal(typeof reanime, "object");
  assert.equal(typeof reanime.fetch, "function");

  const response = await reanime.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});
