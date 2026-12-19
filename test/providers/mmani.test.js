import assert from "node:assert/strict";
import { test } from "node:test";

import mmani, { getEpisodes } from "../../providers/mmani.js";

test("mmani exposes catalog and worker entrypoints with a working preflight", async () => {
  assert.equal(typeof getEpisodes, "function");
  assert.equal(typeof mmani, "object");
  assert.equal(typeof mmani.fetch, "function");

  const response = await mmani.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});
