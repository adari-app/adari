import { expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MachineIdentity, normalizedHostKey, ReconnectBackoffLadder, RouteUpgradeController } from "../src/shared/machine-identity";
import { FilePinStore, PinningHostKeyPolicy, PinningHostKeyValidator, sshHostKeyFingerprintSHA256, HostKeyRejectedError } from "../src/main/herdr/host-key-pinning";
import { HostStore, SavedHosts } from "../src/main/host-store";
import { SecretStore } from "../src/main/secret-store";
import { fakeCipher } from "./support/fake-cipher";

const key = { algorithm: "ssh-ed25519", fingerprint: "SHA256:" + "A".repeat(43) };
const machine = () => new MachineIdentity("mini", key, "mini.local");

it("binds legacy pins on edit, persists alternate routes and rejects changed keys and conflicting pins", () => {
  const path = join(mkdtempSync(join(tmpdir(), "adari-pins-")), "pins.json");
  const policy = () => new PinningHostKeyPolicy(new FilePinStore(path));
  const wire = Buffer.from("fixture");
  const pin = sshHostKeyFingerprintSHA256(wire);
  policy().trustNewKey("mini.local", 22, pin);
  policy().bindSavedRoute("mini", "mini.local", 22);
  const route = new PinningHostKeyValidator("100.64.1.2", 22, policy(), "mini");
  expect(route.verify(Buffer.from("changed"))).toBe(false);
  expect(route.lastRejection).toBeInstanceOf(HostKeyRejectedError);
  expect(route.verify(wire)).toBe(true);
  expect(policy().pinnedFingerprint("100.64.1.2")).toBe(pin);
  expect(policy().evaluate("new", 22, pin, "other")).toBe("ask");
  expect(policy().trustNewKey("new", 22, "c".repeat(64), "mini")).toBe("reject");
  expect(policy().pinnedFingerprint("new")).toBeUndefined();
  policy().trustNewKey("public", 22, "b".repeat(64));
  expect(policy().evaluate("public", 22, pin, "mini")).toBe("reject");
});

it("normalizes algorithm and padding but preserves digest case", () => {
  const id = machine();
  expect(id.verify("tail", { algorithm: " SSH-ED25519 ", fingerprint: key.fingerprint + "=" })).toBe(true);
  expect(id.verify("bad", { ...key, algorithm: "ssh-rsa" })).toBe(false);
  expect(id.verify("bad", { ...key, fingerprint: key.fingerprint.toLowerCase() })).toBe(false);
  expect(id.routes).toEqual(["mini.local", "tail"]);
  expect(() => normalizedHostKey({ ...key, fingerprint: "" })).toThrow();
});

it("probes at 60 seconds, deduplicates, discards stale results and promotes only the same identity", async () => {
  let now = 0;
  const controller = new RouteUpgradeController(machine(), 60_000, () => now);
  const probe = vi.fn(async () => key);
  controller.update("tail", "mini.local");
  now = 59999;
  await controller.tick(probe);
  expect(probe).not.toHaveBeenCalled();
  now++;
  const first = controller.tick(probe);
  const duplicate = controller.tick(probe);
  controller.update(null, "mini.local");
  expect(await duplicate).toBeNull();
  expect(await first).toBeNull();
  now += 60000;
  expect(await controller.tick(probe)).toBeNull();
  controller.update("tail", "mini.local");
  now += 60000;
  expect(await controller.tick(async () => ({ ...key, algorithm: "other" }))).toBeNull();
  now += 60000;
  expect(await controller.tick(async () => { throw new Error("offline"); })).toBeNull();
  now += 60000;
  expect(await controller.tick(probe)).toBe("mini.local");
  now += 60000;
  expect(await controller.tick(probe)).toBeNull();
  expect(probe).toHaveBeenCalledTimes(2);
});

it("caps reconnects with bounded jitter and resets immediately for all four events", () => {
  const ladder = new ReconnectBackoffLadder(() => 0.5);
  expect(Array.from({ length: 7 }, () => ladder.nextDelayMs())).toEqual([2000, 4000, 8000, 15000, 30000, 60000, 60000]);
  for (const reason of ["manual", "wake", "connected", "routeChange"] as const) {
    ladder.reset(reason);
    expect(ladder.nextDelayMs()).toBe(2000);
  }
  expect(new ReconnectBackoffLadder(() => 0).nextDelayMs()).toBe(1600);
  expect(new ReconnectBackoffLadder(() => 1).nextDelayMs()).toBe(2400);
});

it("blocks editing machine A to conflicting pinned endpoint B and recovers A -> B -> A across restart without replacing pins", () => {
  const dir = mkdtempSync(join(tmpdir(), "adari-edit-pins-"));
  const hostsPath = join(dir, "hosts.json");
  const secretsPath = join(dir, "secrets.json");
  const pinsPath = join(dir, "pins.json");
  const openStores = () => ({
    book: new SavedHosts(new HostStore(hostsPath), new SecretStore(secretsPath, fakeCipher())),
    policy: new PinningHostKeyPolicy(new FilePinStore(pinsPath)),
  });

  const pinA = sshHostKeyFingerprintSHA256(Buffer.from("host-a"));
  const pinB = sshHostKeyFingerprintSHA256(Buffer.from("host-b"));

  const first = openStores();
  const machineA = first.book.add({
    name: "Machine A",
    host: "a.local",
    port: 22,
    username: "dev",
    herdrSession: "default",
    auth: "key",
    keyPath: "",
    useSshAgent: true,
    secret: "",
  });
  first.policy.trustNewKey("a.local", 22, pinA);
  first.policy.trustNewKey("b.local", 22, pinB);

  const editHost = (
    book: SavedHosts,
    policy: PinningHostKeyPolicy,
    host: string,
    port = 22,
  ) => {
    const previous = book.list().find((c) => c.id === machineA.id)!;
    const nextHost = host.trim();
    if (previous.host !== nextHost || previous.port !== port) {
      policy.prepareRouteChange(previous.id, previous.host, previous.port, nextHost, port);
    }
    return book.update({
      id: machineA.id,
      name: previous.name,
      host: nextHost,
      port,
      username: previous.username,
      herdrSession: previous.herdrSession,
      auth: previous.auth,
      keyPath: previous.privateKeyPath,
      useSshAgent: previous.useSshAgent,
      secret: null,
    });
  };

  // Editing A directly to conflicting pinned endpoint B is rejected BEFORE hosts.json commits.
  expect(() => editHost(first.book, first.policy, "b.local")).toThrow(/different SSH host key/);
  expect(new HostStore(hostsPath).load()[0]?.host).toBe("a.local");
  expect(first.policy.pinnedFingerprint("a.local", 22)).toBe(pinA);
  expect(first.policy.pinnedFingerprint("b.local", 22)).toBe(pinB);

  // Editing A to an unpinned route C seeds machine pin A, then editing C -> conflicting B is rejected,
  // and editing C back to A works across store reload/restart.
  editHost(first.book, first.policy, "c.local");
  const afterRestart1 = openStores();
  expect(afterRestart1.book.list()[0]?.host).toBe("c.local");
  expect(() => editHost(afterRestart1.book, afterRestart1.policy, "b.local")).toThrow(/different SSH host key/);
  expect(afterRestart1.book.list()[0]?.host).toBe("c.local");

  // Simulate an already conflicting saved record on disk (machine A saved at b.local while machine pin is pinA
  // and b.local is pinned to pinB), then restart and recover back to a.local through Edit.
  afterRestart1.book.update({
    id: machineA.id,
    name: "Machine A",
    host: "b.local",
    port: 22,
    username: "dev",
    herdrSession: "default",
    auth: "key",
    keyPath: "",
    useSshAgent: true,
    secret: null,
  });

  const afterRestart2 = openStores();
  expect(afterRestart2.book.list()[0]?.host).toBe("b.local");
  expect(afterRestart2.policy.evaluate("b.local", 22, pinB, machineA.id)).toBe("reject");
  expect(afterRestart2.policy.evaluate("b.local", 22, pinA, machineA.id)).toBe("reject");

  // Recovery from conflicting B back to A succeeds without throwing or replacing either pin.
  const recovered = editHost(afterRestart2.book, afterRestart2.policy, "a.local");
  expect(recovered.host).toBe("a.local");

  const afterRestart3 = openStores();
  expect(afterRestart3.book.list()[0]?.host).toBe("a.local");
  expect(afterRestart3.policy.pinnedFingerprint("a.local", 22)).toBe(pinA);
  expect(afterRestart3.policy.pinnedFingerprint("b.local", 22)).toBe(pinB);
  expect(afterRestart3.policy.evaluate("a.local", 22, pinA, machineA.id)).toBe("trust");
  expect(afterRestart3.policy.evaluate("b.local", 22, pinB)).toBe("trust");
  expect(afterRestart3.policy.evaluate("b.local", 22, pinA)).toBe("reject");
});
