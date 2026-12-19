import assert from "node:assert/strict";
import { test } from "node:test";

import { decodePayload } from "../../extractors/voe.js";

test("VOE decodes its layered source payload", () => {
  const config = { source: "https://media.example/voe.m3u8", title: "Fixture" };
  const first = Buffer.from(JSON.stringify(config)).toString("base64").split("").reverse().join("");
  const shifted = [...first].map((character) => String.fromCharCode(character.charCodeAt(0) + 3)).join("");
  const second = Buffer.from(shifted, "binary").toString("base64");
  const encoded = second.replace(/[a-zA-Z]/g, (character) => {
    const base = character <= "Z" ? 65 : 97;
    return String.fromCharCode(((character.charCodeAt(0) - base + 13) % 26) + base);
  });

  assert.deepEqual(decodePayload(encoded), config);
});
