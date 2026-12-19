import assert from "node:assert/strict";
import { test } from "node:test";

import animeonsen, { getEpisodes } from "../../providers/animeonsen.js";

test("animeonsen exposes catalog and worker entrypoints with a working preflight", async () => {
  assert.equal(typeof getEpisodes, "function");
  assert.equal(typeof animeonsen, "object");
  assert.equal(typeof animeonsen.fetch, "function");

  const response = await animeonsen.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});
