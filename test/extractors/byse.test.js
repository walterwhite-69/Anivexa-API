import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { test } from "node:test";

import { extractByse } from "../../extractors/byse.js";

function jsonResponse(value) {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

test("Byse verifies a challenge and decrypts its AES-GCM playback payload", async () => {
  const aesKey = Buffer.from("00112233445566778899aabbccddeeffffeeddccbbaa99887766554433221100", "hex");
  const iv = Buffer.from("aabbccddeeff001122334455", "hex");
  const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify({ sources: [{ url: "https://media.example/byse.m3u8" }] })),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const fetchImpl = async (input) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname.endsWith("/embed/details")) return jsonResponse({ embed_frame_url: "https://frame.example/e/health-fixture" });
    if (pathname.endsWith("/access/challenge")) return jsonResponse({ nonce: "fixture-nonce", challenge_id: "fixture-challenge" });
    if (pathname.endsWith("/access/attest")) return jsonResponse({ viewer_id: "viewer", device_id: "device", token: "attest", confidence: 1 });
    if (pathname.endsWith("/embed/captcha")) return jsonResponse({ pow_token: "pow", pow_nonce: "nonce", pow_difficulty: 0 });
    if (pathname.endsWith("/embed/captcha/verify")) return jsonResponse({ token: "verified" });
    if (pathname.endsWith("/embed/playback")) {
      return jsonResponse({ playback: {
        key_parts: [base64url(aesKey.subarray(0, 16)), base64url(aesKey.subarray(16))],
        iv: base64url(iv),
        payload: base64url(ciphertext),
      } });
    }
    return new Response("Not found", { status: 404 });
  };

  const result = await extractByse("https://bysesayeveum.com/e/health-fixture", { fetchImpl });
  assert.deepEqual(result, ["https://media.example/byse.m3u8"]);
});
