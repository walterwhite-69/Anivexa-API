import assert from "node:assert/strict";
import { test } from "node:test";

import animedunya, { getEpisodes } from "../../providers/animedunya.js";

test("animedunya exposes catalog and worker entrypoints with a working preflight", async () => {
  assert.equal(typeof getEpisodes, "function");
  assert.equal(typeof animedunya, "object");
  assert.equal(typeof animedunya.fetch, "function");

  const response = await animedunya.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});
