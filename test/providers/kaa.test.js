import assert from "node:assert/strict";
import { test } from "node:test";

import kaa, { getEpisodes } from "../../providers/kickassanime.js";

test("kaa exposes catalog and worker entrypoints with a working preflight", async () => {
  assert.equal(typeof getEpisodes, "function");
  assert.equal(typeof kaa, "object");
  assert.equal(typeof kaa.fetch, "function");

  const response = await kaa.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});
