// Main process only. Keep the complete wire bytes opaque through the relay.
// X25519 protects the recipient. Sender authorization belongs at pairing time.
import crypto, { type KeyObject } from "node:crypto";

export interface PushAlertPayload {
  kind: "needs_you" | "turn_done" | "error";
  machineId: string;
  paneId: string;
  title: string;
  body: string;
  sentAt: number;
}

const maxBytes = 1800;
const domain = Buffer.from("adari-push-v1");
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid push alert");
}

function prefix(text: string, limit: number): string {
  check(typeof text === "string" && !/\p{Cs}/u.test(text));
  for (const { index } of graphemes.segment(text)) {
    if (limit-- === 0) return text.slice(0, index);
  }
  return text;
}

// Project onto exactly six fields. Callers supply a summary, never a transcript.
function payload(input: PushAlertPayload): PushAlertPayload {
  const { kind, machineId, paneId, sentAt, title, body } = input;
  check(kind === "needs_you" || kind === "turn_done" || kind === "error");
  check(typeof machineId === "string" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/iu.test(machineId));
  check(typeof paneId === "string" && paneId.length > 0 && !/[\p{Cc}\p{Cs}]/u.test(paneId));
  check(Number.isSafeInteger(sentAt) && sentAt >= 0);
  return { body: prefix(body, 160), kind, machineId, paneId, sentAt, title: prefix(title, 80) };
}

function publicBytes(key: KeyObject): Buffer {
  check(key.type === "public" && key.asymmetricKeyType === "x25519");
  return Buffer.from(key.export({ format: "jwk" }).x!, "base64url");
}

function decode(value: unknown, length?: number): Buffer {
  check(typeof value === "string");
  const data = Buffer.from(value, "base64url");
  check(data.toString("base64url") === value && (length === undefined || data.length === length));
  return data;
}

// HKDF salt = domain, info = epk || recipient. AAD = 0x01 || info || u64be(ts).
function derive(privateKey: KeyObject, publicKey: KeyObject, epk: Buffer, recipient: Buffer, ts: number) {
  const info = Buffer.concat([epk, recipient]);
  const secret = crypto.diffieHellman({ privateKey, publicKey });
  const key = Buffer.from(crypto.hkdfSync("sha256", secret, domain, info, 32));
  const time = Buffer.alloc(8);
  time.writeBigUInt64BE(BigInt(ts));
  return { key, aad: Buffer.concat([Buffer.from([1]), info, time]) };
}

export function encryptPushAlert(input: PushAlertPayload, recipientKey: KeyObject): Buffer {
  const alert = payload(input);
  const plaintext = Buffer.from(JSON.stringify(alert));
  check(plaintext.length <= maxBytes);
  const recipient = publicBytes(recipientKey);
  const ephemeral = crypto.generateKeyPairSync("x25519");
  const epk = publicBytes(ephemeral.publicKey);
  const iv = crypto.randomBytes(12);
  const ts = alert.sentAt;
  const { key, aad } = derive(ephemeral.privateKey, recipientKey, epk, recipient, ts);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const wire = Buffer.from(JSON.stringify({
    ct: ct.toString("base64url"), epk: epk.toString("base64url"), iv: iv.toString("base64url"), ts, v: 1,
  }));
  check(wire.length <= maxBytes);
  return wire;
}

// Times and skew are in whole Unix seconds. A freshness window alone cannot
// deduplicate legitimate retries delivered within that window.
export function decryptPushAlert(
  wire: Uint8Array, recipientKey: KeyObject, now?: number, maxSkew = 600,
): PushAlertPayload {
  check(wire.byteLength <= maxBytes);
  const { v, epk, iv, ct, ts } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(wire));
  check(v === 1 && Number.isSafeInteger(ts) && ts >= 0);
  if (now !== undefined) {
    check(Number.isSafeInteger(now) && Number.isSafeInteger(maxSkew) && maxSkew >= 0 && Math.abs(now - ts) <= maxSkew);
  }
  const sender = decode(epk, 32);
  const nonce = decode(iv, 12);
  const sealed = decode(ct);
  check(sealed.length >= 16 && sealed.length <= 2048);
  const ephemeralKey = crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: epk }, format: "jwk" });
  const recipient = publicBytes(crypto.createPublicKey(recipientKey));
  const { key, aad } = derive(recipientKey, ephemeralKey, sender, recipient, ts);
  const cipher = crypto.createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  cipher.setAAD(aad);
  cipher.setAuthTag(sealed.subarray(-16));
  const plaintext = Buffer.concat([cipher.update(sealed.subarray(0, -16)), cipher.final()]);
  const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
  const alert = payload(raw);
  check(alert.sentAt === ts && alert.title === raw.title && alert.body === raw.body);
  return alert;
}
