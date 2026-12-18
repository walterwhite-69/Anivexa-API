import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { test } from "node:test";

import { extractMegaPlayDetails } from "../../extractors/megaplay.js";

function jsonResponse(value) {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

test("MegaPlay decrypts an AES-CBC source using keys discovered in its script", async () => {
  const textKey = "health-test-key";
  const key = Buffer.alloc(32);
  Buffer.from(textKey).copy(key);
  const iv = Buffer.from("0123456789abcdef");
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify({ file: "https://media.example/megaplay.m3u8" })),
    cipher.final(),
  ]);
  const script = `const legacy = "stream/getSources"; const modern = "stream/getSourcesV2"; const key = "${textKey}"; const iv = "${iv.toString()}"; const cipher = "AES-CBC";`;

  const result = await extractMegaPlayDetails("https://megaplay.example/stream/health-fixture", {
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/stream/health-fixture") {
        return new Response('<div data-id="fixture"></div><script src="/player.js"></script>');
      }
      if (url.pathname === "/player.js") return new Response(script);
      if (url.pathname.startsWith("/stream/getSources")) return jsonResponse({ enc: base64url(encrypted) });
      return new Response("Not found", { status: 404 });
    },
  });

  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].url, "https://media.example/megaplay.m3u8");
});
