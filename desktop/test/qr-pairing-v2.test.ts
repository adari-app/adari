import { expect, it } from "vitest";
import {
  coalescePairingEntries, decodePairing, decodePairingAny, decodePairingV2, encodePairing, encodePairingV2,
  isThisMacPairingHost, pairingByteLimit, pairingV2ByteLimit, type PairingPayload, type PairingPayloadV2,
} from "../src/shared/qr-pairing";
import { qrMatrix } from "../src/shared/qr-svg";

const head = "adari://pair?v=2&p=";
const machine = { user: "dev", label: "Mini", host: "mini.local", backend: "auto" } as const;
const valid: PairingPayloadV2 = {
  v: 2, pid: "abcdef0123456789", machines: [machine], k: Buffer.alloc(32, 255).toString("base64url"), exp: 1797681000,
};
const wire = (input: unknown) => head + Buffer.from(JSON.stringify(input)).toString("base64url");

it("encodes sorted Swift wire fields, default port and Mosh shorthand", () => {
  const fp = "SHA256:" + "A".repeat(43);
  const input = { ...valid, machines: [{ ...machine, port: 22, hostKeyFp: fp, terminalTransport: "moshAuto" as const }] };
  const expected = wire({
    exp: valid.exp, k: valid.k,
    machines: [{ backend: "auto", host: "mini.local", hostKeyFp: fp, label: "Mini", t: "moshAuto", user: "dev" }],
    pid: valid.pid, v: 2,
  });
  expect(encodePairingV2(input)).toBe(expected);
  expect(decodePairingAny(expected)).toEqual(decodePairingV2(expected));
  expect(encodePairingV2(decodePairingV2(expected)!)).toBe(expected);
  expect(decodePairing(expected)).toBeNull();
  const legacy = encodePairing({ v: 1, machines: [machine] })!;
  expect(decodePairingAny(legacy)?.v).toBe(1);
  expect(decodePairingV2(legacy)).toBeNull();
  expect(decodePairingAny(legacy.replace("v=1", "v=2"))).toBeNull();
  expect(decodePairingAny(expected.replace("v=2", "v=1"))).toBeNull();
  for (const key of ["k", "pid", "exp"] as const) {
    const mixed = { v: 1, machines: [machine], [key]: valid[key] };
    expect(encodePairing(mixed as PairingPayload)).toBeNull();
    expect(decodePairingAny(wire(mixed).replace("v=2", "v=1"))).toBeNull();
  }
});

it("rejects noncanonical seeds, unsafe timestamps, invalid IDs and extra fields in either direction", () => {
  for (const patch of [
    ...["", "a".repeat(42), "a".repeat(44), "a".repeat(43), valid.k + "=", "\n" + valid.k.slice(1),
      "-----BEGIN" + "A".repeat(33), "+".repeat(43), 12, null].map(k => ({ k })),
    ...[0, -1, Number.MAX_SAFE_INTEGER + 1, 1.5, "123", null, true].map(exp => ({ exp })),
    ...["a".repeat(15), "b".repeat(33), "G".repeat(16), valid.pid + "\n", null, 1].map(pid => ({ pid })),
    { v: 1 }, { v: "2" }, { unknown: false }, { machines: [] }, { machines: Array(9).fill(machine) },
    { machines: [{ ...machine, password: "no" }] }, { machines: [{ ...machine, label: "-----BEGIN PRIVATE KEY-----" }] },
  ]) {
    const input = { ...valid, ...patch };
    expect(encodePairingV2(input as PairingPayloadV2)).toBeNull();
    expect(decodePairingAny(wire(input))).toBeNull();
  }
  const upper = { ...valid, exp: Number.MAX_SAFE_INTEGER, pid: "f".repeat(32), machines: Array(8).fill(machine) };
  expect(decodePairingV2(encodePairingV2(upper)!)).toEqual(upper);
});

it("bounds the entire URI and renders every larger level M symbol through 1600 bytes", () => {
  expect(pairingByteLimit).toBe(1200);
  expect(pairingV2ByteLimit).toBe(1600);
  const machines = Array.from({ length: 8 }, () => ({ ...machine, label: "m".repeat(64) }));
  const large = { ...valid, machines };
  expect(wire(large).length).toBeGreaterThan(1200);
  expect(decodePairingV2(encodePairingV2(large)!)).toEqual(large);
  const overflow = { ...valid, machines: machines.map(item => ({ ...item, user: "a".repeat(64) })) };
  expect(encodePairingV2(overflow)).toBeNull();
  expect(decodePairingAny(wire(overflow))).toBeNull();
  for (const [length, version] of [[1265, 30], [1371, 31], [1453, 32], [1539, 33], [1600, 33]] as const) {
    expect(qrMatrix("x".repeat(length))).toHaveLength(17 + 4 * version);
  }
});

it("keeps forwarded-port and distinctly pinned SSH servers on local addresses separate from This Mac", () => {
  const localFp = "SHA256:" + "A".repeat(42) + "8";
  const vmFp = "SHA256:" + "B".repeat(42) + "8";
  const otherFp = "SHA256:" + "C".repeat(42) + "8";
  const localAddresses = ["100.64.0.5", "mac.local"];

  expect(isThisMacPairingHost("mac.local", undefined, localAddresses, 22)).toBe(true);
  expect(isThisMacPairingHost("mac.local", undefined, localAddresses)).toBe(true);
  expect(isThisMacPairingHost("mac.local", undefined, localAddresses, 2222)).toBe(false);

  const coalesced = coalescePairingEntries(
    [
      {
        id: "this-mac",
        isThisMac: true,
        machine: { label: "This Mac", host: "100.64.0.5", routes: ["mac.local"], user: "dev", backend: "auto", hostKeyFp: localFp },
      },
      // Built-in port 22 saved-self alias coalesces into This Mac.
      {
        id: "saved-self-22",
        machine: { label: "Mac Saved", host: "mac.local", port: 22, user: "dev", backend: "auto" },
      },
      // Separately pinned forwarded port on local address stays separate.
      {
        id: "vm-2222-pinned",
        machine: { label: "Linux VM", host: "mac.local", port: 2222, user: "dev", backend: "auto", hostKeyFp: vmFp },
      },
      // Unpinned forwarded port on local address stays separate (requires matching pin to coalesce).
      {
        id: "vm-2223-unpinned",
        machine: { label: "Unpinned VM", host: "mac.local", port: 2223, user: "dev", backend: "auto" },
      },
      // Forwarded port with positive matching verified hostKeyFp + user coalesces into This Mac.
      {
        id: "self-2224-same-pin",
        machine: { label: "Mac Alt Port", host: "mac.local", port: 2224, user: "dev", backend: "auto", hostKeyFp: localFp },
      },
      // Distinct verified fingerprint even on port 22 must never merge into This Mac.
      {
        id: "distinct-22",
        machine: { label: "Other Server", host: "mac.local", port: 22, user: "dev", backend: "auto", hostKeyFp: otherFp },
      },
      // Distinct user on This Mac stays separate.
      {
        id: "self-ops",
        machine: { label: "Mac Ops", host: "mac.local", port: 22, user: "ops", backend: "auto", hostKeyFp: localFp },
      },
    ],
    localAddresses,
  );

  expect(coalesced.map(entry => entry.id)).toEqual([
    "this-mac",
    "vm-2222-pinned",
    "vm-2223-unpinned",
    "distinct-22",
    "self-ops",
  ]);
});
