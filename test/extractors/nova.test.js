import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { test } from "node:test";

import { extractNova } from "../../extractors/nova.js";

test("Nova decrypts an AES-128-CBC source using its configured key and IV", async () => {
  const key = Buffer.from("6b69656d7469656e6d75613931316361", "hex");
  const iv = Buffer.from("313233343536373839306f6975797472", "hex");
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify({ source: "https://media.example/fixture.m3u8" })),
    cipher.final(),
  ]);

  const result = await extractNova("https://upn.one/#health-fixture", {
    fetchImpl: async () => new Response(encrypted.toString("hex")),
  });

  assert.deepEqual(result, ["https://media.example/fixture.m3u8"]);
});
