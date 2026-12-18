import assert from "node:assert/strict";
import { test } from "node:test";

import anikoto, { getEpisodes } from "../../providers/anikoto.js";

test("anikoto exposes catalog and worker entrypoints with a working preflight", async () => {
  assert.equal(typeof getEpisodes, "function");
  assert.equal(typeof anikoto, "object");
  assert.equal(typeof anikoto.fetch, "function");

  const response = await anikoto.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});
