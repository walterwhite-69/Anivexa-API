import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { findVideoExtractor } from "../../extractors/index.js";

const EXTRACTOR_FIXTURES = [
  ["byse", "https://bysesayeveum.com/e/health-fixture"],
  ["datasv", "https://play.echovideo.ru/embed-20/health-fixture"],
  ["megaplay", "https://megaplay.example/stream/health-fixture"],
  ["vidplay", "https://play.echovideo.ru/embed-1/health-fixture"],
  ["vidmoly", "https://vidmoly.net/health-fixture"],
  ["voe", "https://voe.sx/e/health-fixture"],
  ["nova", "https://upn.one/#health-fixture"],
];

const EXTRACTOR_FILES = [
  "byse.js", "datasv.js", "flixcloud.js", "megaplay.js",
  "nova.js", "vidmoly.js", "vidplay.js", "voe.js",
];

test("all extractors are present and representative URLs map to the right extractor", () => {
  for (const file of EXTRACTOR_FILES) {
    assert.ok(existsSync(new URL(`../../extractors/${file}`, import.meta.url)), `${file} should exist`);
  }

  for (const [name, url] of EXTRACTOR_FIXTURES) {
    assert.equal(findVideoExtractor(url)?.name, name, `${name} should match ${url}`);
  }
  assert.equal(findVideoExtractor("https://unknown.example/embed/health-fixture"), null);

  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  const documentedExtractors = [...readme.matchAll(/^\| ([^|]+) \| (.+) \|$/gm)]
    .map((match) => match[1].trim())
    .filter((name) => ["Byse", "DataSV", "FlixCloud", "MegaPlay", "Nova", "Vidmoly", "Vidplay", "VOE"].includes(name));
  assert.deepEqual(documentedExtractors, ["Byse", "DataSV", "FlixCloud", "MegaPlay", "Nova", "Vidmoly", "Vidplay", "VOE"]);
});
