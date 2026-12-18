import assert from "node:assert/strict";
import { test } from "node:test";

import anihq, { getEpisodes, parseAnimePostPage } from "../../providers/anihq.js";

test("AniHQ exposes its catalog and worker entrypoints with a working preflight", async () => {
  assert.equal(typeof getEpisodes, "function");
  const response = await anihq.fetch(new Request("https://anivexa.test/", { method: "OPTIONS" }));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});

test("AniHQ resolves anime IDs and audio capabilities from public post pages", () => {
  assert.deepEqual(
    parseAnimePostPage(
      { audio: "sub" },
      '<body class="single-anime postid-10385"><span class="anime_attribute-sub">English Sub</span></body>',
    ),
    { id: "10385", hasSub: true, hasDub: false },
  );
  assert.deepEqual(
    parseAnimePostPage(
      { audio: "dub" },
      '<body data-post-id="77"><span class="anime_attribute-dub">English Dub</span></body>',
    ),
    { id: "77", hasSub: false, hasDub: true },
  );
  assert.equal(parseAnimePostPage({ audio: "sub" }, '<body class="single-anime"></body>'), null);
});
