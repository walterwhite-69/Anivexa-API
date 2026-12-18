import assert from "node:assert/strict";
import { test } from "node:test";
import { validateCandidate } from "../../providers/anizone.js";

const media = {
  format: "ONA",
  status: "FINISHED",
  startDate: { year: 2026 },
  title: {
    english: "Overgeared",
    romaji: "Tempal: Item no Chikara",
    native: "テムパル～アイテムの力～",
  },
};

const titles = [
  "Overgeared",
  "Tempal: Item no Chikara",
  "テムパル～アイテムの力～",
];

const aniZoneCandidate = {
  slug: "uc2kcdgr",
  title: "Tempal: Item no Chikara",
  titles: ["Tempal: Item no Chikara", "Overgeared"],
  type: "tv",
  year: 2026,
  episodeCount: 12,
};

test("matches AniList ONA to AniZone TV when title, year, and episode count agree", () => {
  const match = validateCandidate(aniZoneCandidate, media, titles, 12);

  assert.ok(match);
  assert.equal(match.slug, "uc2kcdgr");
  assert.equal(match.type, "tv");
  assert.equal(match.year, 2026);
  assert.equal(match.episodeCount, 12);
  assert.equal(match.exactEpisodeCount, true);
  assert.ok(match.score >= 0.82);
});

test("keeps rejecting a candidate with a genuinely incompatible format", () => {
  const movieCandidate = {
    ...aniZoneCandidate,
    type: "movie",
  };

  assert.equal(validateCandidate(movieCandidate, media, titles, 12), null);
});

test("keeps matching when either catalog omits its format", () => {
  const candidateWithoutFormat = {
    ...aniZoneCandidate,
    type: "",
  };
  const mediaWithoutFormat = { ...media, format: undefined };

  assert.ok(validateCandidate(candidateWithoutFormat, media, titles, 12));
  assert.ok(validateCandidate(aniZoneCandidate, mediaWithoutFormat, titles, 12));
});
