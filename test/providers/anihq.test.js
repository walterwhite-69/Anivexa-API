import assert from "node:assert/strict";
import { test } from "node:test";

import { parseAnimePostPage } from "../../providers/anihq.js";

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
