import crypto from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { decryptPushAlert, encryptPushAlert, type PushAlertPayload } from "../src/shared/push-crypto";

// Synthetic X25519 seeds wrapped in RFC 8410 PKCS#8. Same fixtures as PushCryptoTests.
function fixed(byte: number) {
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.alloc(32, byte)]),
    type: "pkcs8", format: "der",
  });
  return { privateKey, publicKey: crypto.createPublicKey(privateKey) };
}

const recipient = fixed(1);
const alert: PushAlertPayload = {
  kind: "needs_you", machineId: "9054ae0e-18e4-4fa3-a38c-50e116e002cd", paneId: "w7:pZ",
  title: "Needs input", body: "Approve / skip? 🔒", sentAt: 1800000000,
};
const done: PushAlertPayload = {
  ...alert, kind: "turn_done", paneId: "%7", title: "Complete", body: "Tests passed ✓", sentAt: 1800000001,
};
const nodeWire = Buffer.from('{"ct":"CF-kGhWq7ThGcP0I2OTv4QY-Jfv3b2BH3UeLlZgTwuhP8_Ufg6QVMng06MFdMoqB7HG71stRaeC_lhIIEXDpbmCAu4KWxeOQO2vXy6I2wix3vB6x9y_OWOOjVItPJvNzgF_xubDqKwZ_r73WrDxj5-4KKH3IXD0ziyDZZhdXw5Z9Qbb6ySI3gKmLBQVqFIaAc8oleSftLbB2cNOrzOkA-jafPSF7-vPcRTOV1zpsS24","epk":"zo060cy2M-x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk","iv":"AwMDAwMDAwMDAwMD","ts":1800000000,"v":1}');
const swiftWire = Buffer.from('{"ct":"ce6yBhrICLJ0d-HZI6jFVJt1WRp2nfODbJZBsBkk0e40IcyNXzsDkFoJRrnCmXKBdhLuGG_CNQuuBfxDpi-n79gX7rdwclxruVTn1-i6JG-1ujDeCYoV9Vo3uzyS01V98219TgaVtjPTlzyz9v-TgAFT2TOypgBpFzhUazXMSfhzcaos5DUuwNdc8xz4i7cbkLfTjoSTIAtYICKPF6zrbtanFrEIxQ","epk":"rAGyIJ6GNU-4UyN7XeD0-rE8f8v0M6YcAZNpYX_s8Qs","iv":"BQUFBQUFBQUFBQUF","ts":1800000001,"v":1}');

afterEach(() => { vi.restoreAllMocks(); });

it("reproduces and opens both Node and CryptoKit envelopes byte for byte", () => {
  for (const [input, wire, seed] of [[alert, nodeWire, 2], [done, swiftWire, 4]] as const) {
    vi.spyOn(crypto, "generateKeyPairSync").mockReturnValueOnce(fixed(seed));
    vi.spyOn(crypto, "randomBytes").mockImplementationOnce(() => Buffer.alloc(12, seed + 1));
    expect(encryptPushAlert(input, recipient.publicKey)).toEqual(wire);
    expect(decryptPushAlert(wire, recipient.privateKey, input.sentAt)).toEqual(input);
  }
});

it("uses fresh ephemeral keys and IVs, exposes only wire fields and caps complete graphemes", () => {
  const input = { ...alert, title: "👩🏽‍💻".repeat(81), body: "e\u0301".repeat(161) };
  const first = encryptPushAlert(alert, recipient.publicKey);
  const second = encryptPushAlert(alert, recipient.publicKey);
  const fields = JSON.parse(first.toString());
  expect(Object.keys(fields)).toEqual(["ct", "epk", "iv", "ts", "v"]);
  expect(fields.epk).not.toBe(JSON.parse(second.toString()).epk);
  expect(fields.iv).not.toBe(JSON.parse(second.toString()).iv);
  for (const text of [alert.title, alert.body, alert.machineId, alert.paneId]) {
    expect(first.includes(text)).toBe(false);
  }
  const wire = encryptPushAlert({ ...input, title: "🚀".repeat(81), kind: "error" }, recipient.publicKey);
  expect(wire.length).toBeLessThanOrEqual(1800);
  expect(decryptPushAlert(wire, recipient.privateKey)).toEqual({
    ...alert, kind: "error", title: "🚀".repeat(80), body: "e\u0301".repeat(160),
  });
  expect(() => encryptPushAlert(input, recipient.publicKey)).toThrow();
});

it("rejects wrong keys, version, timestamp, key substitution, IV, ciphertext and tag changes", () => {
  expect(() => decryptPushAlert(nodeWire, fixed(9).privateKey)).toThrow();
  const original = JSON.parse(nodeWire.toString());
  function flip(field: string, last = false) {
    const bytes = Buffer.from(original[field], "base64url");
    const index = last ? bytes.length - 1 : 0;
    bytes[index] = bytes[index]! ^ 1;
    return bytes.toString("base64url");
  }
  for (const patch of [
    { v: 2 }, { ts: alert.sentAt + 1 }, { epk: flip("epk") }, { iv: flip("iv") },
    { ct: flip("ct") }, { ct: flip("ct", true) }, { ct: "AA" }, { epk: "AA" }, { iv: "AA" },
    { epk: Buffer.alloc(32).toString("base64url") }, { ct: original.ct + "=" },
    { ct: Buffer.alloc(2049).toString("base64url") },
  ]) {
    const wire = Buffer.from(JSON.stringify({ ...original, ...patch }));
    expect(() => decryptPushAlert(wire, recipient.privateKey)).toThrow();
  }
});

it("bounds the entire serialized message and requires an opaque machine UUID", () => {
  expect(() => encryptPushAlert({ ...alert, machineId: "lab.local" }, recipient.publicKey)).toThrow();
  expect(() => encryptPushAlert({ ...alert, body: "\ud800" }, recipient.publicKey)).toThrow();
  expect(() => encryptPushAlert({ ...alert, paneId: "p".repeat(1200) }, recipient.publicKey)).toThrow();
  expect(() => decryptPushAlert(Buffer.from(nodeWire.toString().padEnd(1801)), recipient.privateKey)).toThrow();
});

it("checks both sides of the inclusive replay window only when a clock is provided", () => {
  for (const sign of [-1, 1]) {
    const open = (age: number, skew?: number) =>
      decryptPushAlert(nodeWire, recipient.privateKey, alert.sentAt + sign * age, skew);
    expect(open(600)).toEqual(alert);
    expect(() => open(601)).toThrow();
    expect(() => open(1, 0)).toThrow();
    expect(open(601, 601)).toEqual(alert);
  }
});
