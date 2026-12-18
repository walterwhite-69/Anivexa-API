import assert from "node:assert/strict";
import { test } from "node:test";

import anipm, { getEpisodes } from "../../providers/anipm.js";

test("anipm exposes catalog and worker entrypoints with a working preflight", async () => {
  assert.equal(typeof getEpisodes, "function");
  assert.equal(typeof anipm, "object");
  assert.equal(typeof anipm.fetch, "function");

  const response = await anipm.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});
