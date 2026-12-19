import assert from "node:assert/strict";
import { test } from "node:test";

import { chooseEpisodes, testProvider, testWatch } from "../../scripts/provider-check.js";
import {
  collectAudioTracks,
  collectSubtitleTracks,
  describeStreamServer,
  displayUrl,
} from "../../test-support/provider-test-utils.js";

test("scenario selection covers sub and dub episodes returned by a provider", () => {
  const provider = { episodes: {
    sub: [{ number: 1, id: "sub-1" }, { number: 2, id: "sub-2" }],
    dub: [{ number: 1, id: "dub-1" }],
  } };

  assert.deepEqual(chooseEpisodes(provider, "fixture", "all"), [
    { audio: "sub", number: "1", id: "sub-1" },
    { audio: "dub", number: "1", id: "dub-1" },
  ]);
  assert.deepEqual(chooseEpisodes(provider, "fixture", "dub"), [
    { audio: "dub", number: "1", id: "dub-1" },
  ]);
});

test("response inspection retains each server type, audio mode, and subtitle option", () => {
  const payload = {
    streams: [{
      server: "Ravok",
      type: "hls",
      url: "https://media.example/master.m3u8?signature=secret",
      audio: "Portuguese",
      isActive: true,
      subtitles: [{ url: "https://captions.example/pt.vtt", label: "Português", srclang: "pt-BR", format: "vtt", default: true }],
    }],
    audioTracks: [{ name: "Portuguese", language: "pt-BR", codec: "AAC" }],
  };

  assert.deepEqual(describeStreamServer(payload.streams[0], 0, "https://anivexa.test"), {
    name: "Ravok",
    type: "hls",
    audio: "Portuguese",
    active: true,
    priority: null,
    urls: [{ ok: true, display: "https://media.example/master.m3u8" }],
  });
  assert.deepEqual(collectSubtitleTracks(payload).map(({ label, language, format, isDefault }) => ({ label, language, format, isDefault })), [
    { label: "Português", language: "pt-BR", format: "vtt", isDefault: true },
  ]);
  assert.deepEqual(collectAudioTracks(payload), [{ label: "Portuguese", language: "pt-BR", codec: "AAC" }]);
  assert.equal(displayUrl("https://media.example/master.m3u8?token=secret", "https://anivexa.test"), "https://media.example/master.m3u8");
  assert.equal(
    displayUrl("https://media.example/v1/object/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJleHAiOjE3MDAwMDAwMDB9.signature/master.m3u8", "https://anivexa.test"),
    "https://media.example/v1/object/[redacted]/master.m3u8",
  );
  assert.equal(
    displayUrl("https://media.example/hls/MjAyNjEwMTAxODMwMDY3MjBwNTU4MjQ0NDM0MDEwMjczMjY=/index.m3u8", "https://anivexa.test"),
    "https://media.example/hls/[redacted]/index.m3u8",
  );
  assert.equal(
    displayUrl("https://anivexa.test/stream/pahenime", "https://anivexa.test"),
    "[in-process API route] /stream/pahenime",
  );
});

test("watch scenario invokes the Anivexa worker route and never fetches returned source URLs", async () => {
  const requests = [];
  const worker = {
    async fetch(request) {
      const url = new URL(request.url);
      requests.push(url.pathname);
      return Response.json({ streams: [{
        server: "Fixture HLS",
        type: "hls",
        url: "https://media.example/master.m3u8",
        audio: "sub",
        subtitles: [{ url: "https://captions.example/episode.ass", language: "pt-BR", format: "ass" }],
      }] });
    },
  };

  const result = await testWatch(worker, "fixture", "123", { audio: "sub", number: "1" });
  assert.equal(result.status, "passed");
  assert.equal(result.servers[0].type, "hls");
  assert.equal(result.subtitles[0].format, "ass");
  assert.deepEqual(requests, ["/watch/fixture/123/sub/fixture-1"]);
});

test("provider scenario fetches episode listings and watch responses for each available audio mode", async () => {
  const requests = [];
  const worker = {
    async fetch(request) {
      const url = new URL(request.url);
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/episodes/fixture/123") {
        return Response.json({ fixture: { episodes: {
          sub: [{ number: 1, id: "sub-1" }],
          dub: [{ number: 1, id: "dub-1" }],
        } } });
      }
      const audio = url.pathname.includes("/dub/") ? "dub" : "sub";
      return Response.json({ streams: [{
        server: `${audio} source`,
        type: "hls",
        url: `https://media.example/${audio}.m3u8`,
        audio,
      }] });
    },
  };

  const result = await testProvider(worker, "fixture", "123", "all");
  assert.equal(result.catalog, "passed");
  assert.deepEqual(result.watches.map(({ audio, status }) => [audio, status]), [
    ["sub", "passed"],
    ["dub", "passed"],
  ]);
  assert.deepEqual(requests, [
    "/episodes/fixture/123?map=false",
    "/watch/fixture/123/sub/fixture-1",
    "/watch/fixture/123/dub/fixture-1",
  ]);
});
