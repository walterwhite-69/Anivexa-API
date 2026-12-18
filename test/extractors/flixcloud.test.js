import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { test } from "node:test";

import { extractFlixcloud } from "../../extractors/flixcloud.js";

function base64(value) {
  return Buffer.from(value).toString("base64");
}

async function sha256hex(value) {
  const digest = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (item) => item.toString(16).padStart(2, "0")).join("");
}

async function flixFields(seed) {
  let first = seed;
  for (let index = 0; index < 3; index++) first = await sha256hex(`${first}${index}`);
  let second = first;
  for (let index = 0; index < 3; index++) second = await sha256hex(`${second}${index}`);
  return {
    keyField: `kf_${first.substring(8, 16)}`,
    ivField: `ivf_${first.substring(16, 24)}`,
    containerName: `cd_${first.substring(24, 32)}`,
    arrayName: `ad_${first.substring(32, 40)}`,
    objectName: `od_${first.substring(40, 48)}`,
    tokenField: `${first.substring(48, 64)}_${first.substring(56, 64)}`,
    keyFrag2Field: `${second.substring(0, 16)}_${second.substring(16, 24)}`,
  };
}

function leb(value) {
  const output = [];
  do {
    let byte = value & 127;
    value >>>= 7;
    if (value) byte |= 128;
    output.push(byte);
  } while (value);
  return output;
}

function wasmSection(id, payload) {
  return [id, ...leb(payload.length), ...payload];
}

function makeFlixWasm() {
  const segment = Uint8Array.from({ length: 64 }, (_, index) => index);
  const dataEntry = [0, 65, 0, 11, ...leb(segment.length), ...segment];
  const data = wasmSection(11, [1, ...dataEntry]);
  const xorEnd = [32, 2, 32, 5, 106, 45, 0, 0, 115, 33, 6];
  const body = [0, ...xorEnd, 32, 6, 33, 6, 32, 5, 65, 0, 108];
  const code = wasmSection(10, [2, 1, 0, ...leb(body.length), ...body]);
  return { wasm: Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, ...data, ...code]), segment };
}

test("FlixCloud derives the playlist key and decrypts its AES-CBC payload", async () => {
  const seed = "00000000";
  const token = "health-token";
  const iv = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const fragment = Buffer.alloc(32);
  const keyFragment = Buffer.alloc(32);
  const { wasm, segment } = makeFlixWasm();
  const material = await webcrypto.subtle.importKey("raw", fragment, { name: "PBKDF2" }, false, ["deriveBits"]);
  const derived = new Uint8Array(await webcrypto.subtle.deriveBits({
    name: "PBKDF2", salt: new TextEncoder().encode(seed), iterations: 1000, hash: "SHA-256",
  }, material, 256));
  for (let index = 0; index < derived.length; index++) derived[index] ^= seed.charCodeAt(index % seed.length);
  const aesKeyBytes = new Uint8Array(await webcrypto.subtle.digest("SHA-256", derived));
  const aesKey = await webcrypto.subtle.importKey("raw", aesKeyBytes, { name: "AES-CBC" }, false, ["encrypt"]);
  const videoBytes = await webcrypto.subtle.encrypt(
    { name: "AES-CBC", iv },
    aesKey,
    new TextEncoder().encode("https://media.example/flixcloud.m3u8"),
  );
  const fields = await flixFields(seed);
  const object = { [fields.keyField]: base64(fragment), [fields.ivField]: base64(iv) };
  const data = {
    obfuscation_seed: seed,
    obfuscated_crypto_data: {
      [fields.containerName]: { [fields.arrayName]: [{ [fields.objectName]: object }] },
    },
    [fields.keyFrag2Field]: base64(keyFragment),
    [fields.tokenField]: token,
    w_payload: base64(wasm),
  };
  const embedHtml = `<script>window.payload={type:"data",data:${JSON.stringify(data)}}</script>`;
  const tokenData = {
    [(await sha256hex(`${token}vid`)).substring(0, 10)]: base64(videoBytes),
    [(await sha256hex(`${token}key`)).substring(0, 10)]: base64(Buffer.alloc(32)),
  };

  const result = await extractFlixcloud(embedHtml, {
    apiBase: "https://fixture.flixcloud",
    fetchImpl: async (input) => new URL(String(input)).pathname === `/api/m3u8/${token}`
      ? new Response(JSON.stringify(tokenData), { headers: { "Content-Type": "application/json" } })
      : new Response("Not found", { status: 404 }),
  });

  const expectedKey = Buffer.from(segment.subarray(0, 32).map((value, index) => value ^ segment[index + 32])).toString("base64");
  assert.equal(result.url, "https://media.example/flixcloud.m3u8");
  assert.equal(result.playlist_key, expectedKey);
  assert.equal(result.key, result.playlist_key);
});
