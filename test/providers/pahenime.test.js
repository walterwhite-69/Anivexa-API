import assert from "node:assert/strict";
import { test } from "node:test";

import pahenime, { getEpisodes } from "../../providers/pahenime.js";

test("pahenime exposes catalog and worker entrypoints with a working preflight", async () => {
  assert.equal(typeof getEpisodes, "function");
  assert.equal(typeof pahenime, "object");
  assert.equal(typeof pahenime.fetch, "function");

  const response = await pahenime.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});
