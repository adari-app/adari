import { spawn, spawnSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { MemoryPinStore, PinningHostKeyPolicy } from "../src/main/herdr/host-key-pinning";
import { SshHerdrTransport } from "../src/main/herdr/ssh";
import { bootstrapKeyBlob, bootstrapLine, localKeys, remoteKeys, sshTimestamp, type PairingExec } from "../src/main/qr-pairing-keys";
import { localFingerprint, localMachine, QrPairingSession } from "../src/main/qr-pairing-session";
import { IPC } from "../src/shared/ipc-contract";
import { decodePairingV2 } from "../src/shared/qr-pairing";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  ipcMain: { handle: (name: string, fn: (...args: unknown[]) => unknown) => handlers.set(name, fn), on: () => undefined },
}));
const { registerIpc } = await import("../src/main/ipc");
const { APP_ORIGIN } = await import("../src/main/protocol");

let home: string;
let dir: string;
let file: string;
const epoch = Date.UTC(2026, 11, 19, 15, 32) / 1000;
const now = sshTimestamp(epoch);
const userKey = "ssh-ed25519 AAAA user-\xff\r\n# adari-pair-pending:abcdef0123456789\n";
const old = bootstrapLine(epoch - 1, "1".repeat(16), Buffer.alloc(32));
const future = bootstrapLine(epoch + 500, "2".repeat(16), Buffer.alloc(32));
const local = { id: "this-mac", moshAuto: false };
const mini = { id: "mini", moshAuto: true };
const localFp = "SHA256:" + "A".repeat(42) + "8";
const miniFp = "SHA256:" + "B".repeat(42) + "8";
const machine = localMachine(["100.64.0.5"], "dev", localFp)!;
const contents = () => readFileSync(file, "latin1");
const fakeExecFor = (targetHome: string): PairingExec => async (command, stdin) => {
  if (command !== "python3 -I -S -") throw Error("Unexpected argv");
  const run = spawnSync("python3", ["-I", "-S", "-"], {
    input: stdin, encoding: "utf8", cwd: targetHome, env: { HOME: targetHome, PATH: "/usr/bin:/bin" },
  });
  return run.status === 0 ? run.stdout : null;
};
const fakeExec: PairingExec = (command, stdin) => fakeExecFor(home)(command, stdin);

function service(exec: PairingExec = fakeExec) {
  return new QrPairingSession({
    home,
    local: async () => ({ machine, moshInstalled: false, remoteLoginEnabled: true }),
    remote: id => id === mini.id ? { machine: { ...machine, label: "Mini", host: "mini.local", hostKeyFp: miniFp }, exec } : null,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  home = mkdtempSync(join(process.cwd(), ".pair-test-"));
  dir = join(home, ".ssh");
  file = join(dir, "authorized_keys");
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

it("writes the exact restricted UTC line atomically with the public key matching the in-memory seed", async () => {
  mkdirSync(dir, { mode: 0o755 });
  writeFileSync(file, userKey + old + "\n" + future, "latin1");
  const original = statSync(file);
  const pairing = service();
  await pairing.thisMacInfo();
  const { code } = await pairing.start([local]);
  const payload = decodePairingV2(code!.uri)!;
  expect(payload.exp).toBe(epoch + 300);
  expect(payload.pid).toMatch(/^[a-f0-9]{16}$/);
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(payload.k, "base64url")]);
  const pub = createPublicKey(createPrivateKey({ key: der, type: "pkcs8", format: "der" })).export({ type: "spki", format: "der" });
  const wire = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), pub.subarray(-32)]);
  const line = 'expiry-time="20261219153700Z",no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty ssh-ed25519 '
    + wire.toString("base64") + " adari-pair-pending:" + payload.pid;
  expect(contents()).toBe(userKey + future + "\n" + line + "\n");
  expect(statSync(file).ino).not.toBe(original.ino);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(readdirSync(dir)).toEqual(["authorized_keys"]);
  expect(await pairing.status(payload.pid)).toEqual({ hosts: [{ id: local.id, consumed: false }], paired: false });
  await pairing.cancel();
  expect(contents()).toBe(userKey + future + "\n");
  expect(await pairing.status(payload.pid)).toBeNull();
});

it("sweeps expired pending lines only and never creates a home on startup or poll", async () => {
  const pairing = service();
  pairing.sweepLocal();
  expect(readdirSync(home)).toEqual([]);
  mkdirSync(dir);
  const kept = userKey + future + "\n" + old.replace("adari-pair-pending:", "phone:") + "\n";
  writeFileSync(file, old + "\n" + kept, "latin1");
  pairing.sweepLocal();
  expect(contents()).toBe(kept);
  const inode = statSync(file).ino;
  pairing.sweepLocal();
  expect(statSync(file).ino).toBe(inode);
  writeFileSync(file, old + "\n" + kept, "latin1");
  await pairing.sweepRemote("mini");
  expect(contents()).toBe(kept);
});

it.each(["directory", "file", "hardlink"])("refuses unsafe %s locally and on the remote", async kind => {
  const victim = join(home, "victim");
  writeFileSync(victim, "untouched", { mode: 0o644 });
  if (kind === "directory") symlinkSync(home, dir);
  else {
    mkdirSync(dir);
    if (kind === "file") symlinkSync(victim, file);
    else linkSync(victim, file);
  }
  const edit = { action: "add", line: future, pid: "2".repeat(16) } as const;
  expect(() => localKeys(home, edit, now)).toThrow();
  await expect(remoteKeys(fakeExec, edit, now)).rejects.toThrow();
  expect(readFileSync(victim, "utf8")).toBe("untouched");
  expect(statSync(victim).mode & 0o777).toBe(0o644);
  expect(readdirSync(home).sort()).toEqual([".ssh", "victim"]);
});

it("executes the remote program only over stdin, preserves bytes, and reports rotation and partial failure", async () => {
  mkdirSync(dir);
  writeFileSync(file, userKey + old + "\n", "latin1");
  const exec = vi.fn(fakeExec);
  const pairing = service(exec);
  const { hosts, code } = await pairing.start([mini, { id: "offline", moshAuto: false }]);
  expect(hosts).toContainEqual(expect.objectContaining({ id: "offline", status: "failed" }));
  const payload = decodePairingV2(code!.uri)!;
  expect(payload.machines).toEqual([{ label: "Mini", host: "mini.local", user: "dev", backend: "auto", hostKeyFp: miniFp, terminalTransport: "moshAuto" }]);
  const [command, stdin] = exec.mock.calls[0]!;
  expect(command).toBe("python3 -I -S -");
  expect(stdin).toContain(payload.pid);
  expect(stdin.includes(payload.k)).toBe(false);
  expect(contents().startsWith(userKey)).toBe(true);
  expect(contents()).not.toContain(old);
  expect(contents()).toContain(payload.pid);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect((await pairing.status(payload.pid))?.paired).toBe(false);
  exec.mockRejectedValueOnce(Error("untrusted remote text"));
  expect((await pairing.status(payload.pid))?.hosts).toEqual([{ id: "mini", consumed: false, unavailable: true }]);
  writeFileSync(file, userKey + "ssh-ed25519 AAAA phone\n", "latin1");
  expect(await pairing.status(payload.pid)).toEqual({ paired: true, hosts: [{ id: "mini", consumed: true }] });
  await pairing.cancel();
  expect(contents()).toBe(userKey + "ssh-ed25519 AAAA phone\n");
});

it("regenerates once, removes old grants, expires without a renderer, and drains before quit", async () => {
  const pairing = service();
  await pairing.thisMacInfo();
  const first = (await pairing.start([local])).code!;
  const second = (await pairing.start([local])).code!;
  expect(second.pid).not.toBe(first.pid);
  expect(contents()).not.toContain(first.pid);
  expect(contents()).toContain(second.pid);
  expect(await pairing.status(first.pid)).toBeNull();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(contents()).toBe("");
  expect(await pairing.status(second.pid)).toBeNull();
  await pairing.start([mini]);
  await pairing.shutdown();
  expect(contents()).toBe("");
  expect((await pairing.start([local])).code).toBeNull();
});

it("cancels during provisioning and cleans up a lost success reply", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const exec = vi.fn(fakeExec).mockImplementationOnce(async (command, stdin) => {
    await gate;
    return fakeExec(command, stdin);
  });
  const pairing = service(exec);
  const start = pairing.start([mini]);
  await Promise.resolve();
  await Promise.resolve();
  expect(exec).toHaveBeenCalledOnce();
  const cancelled = pairing.cancel();
  release();
  expect((await start).code).toBeNull();
  await cancelled;
  expect(contents()).toBe("");
  exec.mockImplementationOnce(async (command, stdin) => {
    await fakeExec(command, stdin);
    throw Error("untrusted remote text");
  });
  const failed = await pairing.start([mini]);
  expect(failed.code).toBeNull();
  expect(JSON.stringify(failed)).not.toContain("untrusted remote text");
  expect(contents()).toBe("");
});

it("uses the first available host public key and prioritizes Tailscale, private LAN and mDNS", async () => {
  const blob = Buffer.from(future.split(" ")[2]!, "base64");
  const expected = "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
  expect(await localFingerprint(home)).toBeUndefined();
  writeFileSync(join(home, "ssh_host_rsa_key.pub"), "ssh-ed25519 " + blob.toString("base64") + " host\n");
  expect(await localFingerprint(home)).toBe(expected);
  const addresses = ["localhost", "::1", "100.128.1.1", "host.local", "192.168.1.2", "10.0.0.2", "100.127.0.5"];
  expect(localMachine(addresses, "dev", expected)).toEqual({
    label: "This Mac", user: "dev", host: "100.127.0.5", backend: "auto",
    routes: ["192.168.1.2", "10.0.0.2", "host.local"], hostKeyFp: expected,
  });
  expect(localMachine(["127.0.0.1", "::1"], "dev")).toBeNull();
});

it("accepts only trusted, bounded, unique selections and exact method arguments over IPC", async () => {
  const qrPairing = service();
  const info = { demo: false };
  registerIpc({ info, qrPairing } as never);
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ senderFrame: { url: APP_ORIGIN } }, ...args);
  expect(() => handlers.get(IPC.qrPairingStart)!({ senderFrame: { url: "https://invalid.test" } }, [local])).toThrow();
  for (const bad of [null, [], [local, local], Array(9).fill(local), [null], [{ ...local, k: "x" }],
    [{ ...local, moshAuto: 1 }], [{ ...local, id: "x\n" }], [{ id: "../bad", moshAuto: false }]]) {
    expect(() => call(IPC.qrPairingStart, bad)).toThrow();
  }
  expect(() => call(IPC.qrPairingStart, [mini], "extra")).toThrow();
  expect(() => call(IPC.qrPairingStatus, "x")).toThrow();
  expect(() => call(IPC.qrPairingThisMacInfo, 1)).toThrow();
  expect(() => call(IPC.qrPairingCancel, null)).toThrow();
  await call(IPC.qrPairingThisMacInfo);
  await call(IPC.qrPairingStart, [local]);
  expect(contents()).toContain("adari-pair-pending:");
  await call(IPC.qrPairingCancel);
  expect(contents()).toBe("");
  info.demo = true;
  expect(() => call(IPC.qrPairingStart, [mini])).toThrow();
});

it("waits for every provisioned host and refuses a new grant until the previous one can be revoked", async () => {
  let available = true;
  let pending = false;
  const pairing = service(async (_, input) => {
    if (!available) return null;
    const action = JSON.parse(input.split("\n")[0]!.split(" = ")[1]!)[0];
    if (action === "status") return pending ? "present\n" : "absent\n";
    pending = action === "add";
    return "ok\n";
  });
  await pairing.thisMacInfo();
  const code = (await pairing.start([local, mini])).code!;
  expect(decodePairingV2(code.uri)?.machines.map(item => item.label)).toEqual(["This Mac", "Mini"]);
  writeFileSync(file, userKey, "latin1");
  expect(await pairing.status(code.pid)).toEqual({
    hosts: [{ id: local.id, consumed: true }, { id: mini.id, consumed: false }], paired: false,
  });
  available = false;
  await expect(pairing.start([local])).rejects.toThrow("revoke");
  expect(contents()).toBe(userKey);
  available = true;
  await pairing.cancel();
  expect(pending).toBe(false);
  expect(contents()).toBe(userKey);
});

it("sends stdin over the held command channel only and rejects a failed exit even with valid stdout", async () => {
  let exitCode = 0;
  const sent = vi.fn();
  const client = Object.assign(new EventEmitter(), {
    end: vi.fn(),
    exec(command: string, callback: (error: undefined, channel: unknown) => void) {
      const channel = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(), close: vi.fn(),
        end(input: string) {
          sent(command, input);
          channel.emit("data", Buffer.from("ok\n"));
          channel.emit("exit", exitCode);
          channel.emit("close");
        },
      });
      callback(undefined, channel);
      if (command !== "python3 -I -S -") {
        channel.emit("data", Buffer.from('{"id":"1","result":{"agents":[]}}\n'));
        channel.emit("exit", 0);
        channel.emit("close");
      }
    },
  });
  const connect = vi.fn(async () => client as never);
  const transport = new SshHerdrTransport({
    host: "mini.invalid", port: 22, username: "dev", privateKeyPath: "", herdrSession: "default",
  }, new PinningHostKeyPolicy(new MemoryPinStore()), { connect, relayScript: "" });
  const exec: PairingExec = (command, stdin) => transport.execConnected(command, 4000, stdin);
  await expect(remoteKeys(exec, { action: "sweep" }, now)).rejects.toThrow();
  expect(connect).not.toHaveBeenCalled();
  await transport.roundTrip(JSON.stringify({ id: "1", method: "agent.list", params: {} }));
  await remoteKeys(exec, { action: "add", line: future, pid: "2".repeat(16) }, now);
  expect(sent).toHaveBeenCalledWith("python3 -I -S -", expect.stringContaining(JSON.stringify(future)));
  exitCode = 1;
  await expect(remoteKeys(exec, { action: "sweep" }, now)).rejects.toThrow();
  expect(connect).toHaveBeenCalledOnce();
  transport.close();
});

it("withholds the seed, revokes the local host, blocks replacement, and recovers after a lost remote add reply and failed cleanup", async () => {
  const remoteHome = mkdtempSync(join(process.cwd(), ".pair-remote-"));
  const remoteFile = join(remoteHome, ".ssh", "authorized_keys");
  try {
    const remoteExec = fakeExecFor(remoteHome);
    let dropReplies = true;
    let firstAdd = true;
    const pendingEvents: number[] = [];
    const pairing = new QrPairingSession({
      home,
      local: async () => ({ machine, moshInstalled: false, remoteLoginEnabled: true }),
      remote: id => id === mini.id
        ? {
            machine: { label: "Mini", host: "mini.local", user: "dev", backend: "auto", hostKeyFp: miniFp },
            exec: async (command, stdin) => {
              if (firstAdd) {
                firstAdd = false;
                // Remote write succeeds on disk, then reply is lost.
                await remoteExec(command, stdin);
                return null;
              }
              if (dropReplies) return null;
              return remoteExec(command, stdin);
            },
          }
        : null,
      onPendingChange: state => pendingEvents.push(state.pendingCount),
    });

    const first = await pairing.start([local, mini]);
    expect(first.code).toBeNull();
    expect(first.revocationPending).toBe(true);
    // Local grant was rolled back while remote grant still awaits cleanup.
    expect(contents()).toBe("");
    expect(readFileSync(remoteFile, "latin1")).toContain("adari-pair-pending:");
    expect(pendingEvents.at(-1)).toBe(1);

    // Replacement is blocked while cleanup remains unconfirmed before expiry.
    await expect(pairing.start([local])).rejects.toThrow("revoke");
    expect(contents()).toBe("");

    // Once SSH recovers, reconnecting retries exact removal and unlocks a fresh session.
    dropReplies = false;
    await pairing.hostConnected(mini.id);
    expect(readFileSync(remoteFile, "latin1")).toBe("");
    expect((await pairing.pendingState()).pendingCount).toBe(0);
    expect(pendingEvents.at(-1)).toBe(0);

    const recovered = await pairing.start([local, mini]);
    expect(recovered.code).not.toBeNull();
    expect(decodePairingV2(recovered.code!.uri)?.machines.map(item => item.label)).toEqual(["This Mac", "Mini"]);
    expect(contents()).toContain(recovered.code!.pid);
    expect(readFileSync(remoteFile, "latin1")).toContain(recovered.code!.pid);

    // Expiry also unblocks replacement if the remote stays unreachable past exp.
    dropReplies = true;
    await expect(pairing.cancel()).rejects.toThrow("revoke");
    expect((await pairing.pendingState()).pendingCount).toBe(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect((await pairing.pendingState()).pendingCount).toBe(0);
    const afterExpiry = await pairing.start([local]);
    expect(afterExpiry.code).not.toBeNull();
    await pairing.cancel();
  } finally {
    rmSync(remoteHome, { recursive: true, force: true });
  }
});

it("retries exact pending removal on reconnect independently of startup sweeps and does not memoize failed sweeps", async () => {
  const remoteHome = mkdtempSync(join(process.cwd(), ".pair-remote-"));
  const remoteDir = join(remoteHome, ".ssh");
  const remoteFile = join(remoteDir, "authorized_keys");
  try {
    mkdirSync(remoteDir, { mode: 0o700 });
    writeFileSync(remoteFile, userKey + old + "\n", "latin1");
    const remoteExec = fakeExecFor(remoteHome);
    let online = false;
    const pairing = new QrPairingSession({
      home,
      local: async () => ({ machine, moshInstalled: false, remoteLoginEnabled: true }),
      remote: id => id === mini.id
        ? {
            machine: { label: "Mini", host: "mini.local", user: "dev", backend: "auto", hostKeyFp: miniFp },
            exec: async (command, stdin) => (online ? remoteExec(command, stdin) : null),
          }
        : null,
    });

    // First startup sweep fails while offline; it must not be permanently memoized.
    await pairing.sweepRemote(mini.id);
    expect(readFileSync(remoteFile, "latin1")).toContain(old);

    // Coming online retries the sweep and removes the expired line.
    online = true;
    await pairing.hostConnected(mini.id);
    expect(readFileSync(remoteFile, "latin1")).toBe(userKey);

    // Provision a fresh grant, then drop SSH before cancelling.
    const started = await pairing.start([mini]);
    const pid = started.code!.pid;
    expect(readFileSync(remoteFile, "latin1")).toContain(pid);

    online = false;
    await expect(pairing.cancel()).rejects.toThrow("revoke");
    expect((await pairing.pendingState()).pendingCount).toBe(1);
    expect(readFileSync(remoteFile, "latin1")).toContain(pid);

    // Reconnecting immediately retries exact pid removal even though the startup sweep already succeeded.
    online = true;
    await pairing.hostConnected(mini.id);
    expect(readFileSync(remoteFile, "latin1")).toBe(userKey);
    expect((await pairing.pendingState()).pendingCount).toBe(0);
  } finally {
    rmSync(remoteHome, { recursive: true, force: true });
  }
});

it("rejects start when the window is hidden locally or over IPC", async () => {
  let visible = false;
  const qrPairing = new QrPairingSession({
    home,
    local: async () => ({ machine, moshInstalled: false, remoteLoginEnabled: true }),
    remote: () => null,
    isWindowVisible: () => visible,
  });
  await expect(qrPairing.start([local])).rejects.toThrow("not visible");
  expect(readdirSync(home)).toEqual([]);

  const info = { demo: false };
  registerIpc({ info, qrPairing, isQrPairingVisible: () => visible } as never);
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ senderFrame: { url: APP_ORIGIN } }, ...args);
  expect(() => call(IPC.qrPairingStart, [local])).toThrow("not visible");
  expect(readdirSync(home)).toEqual([]);

  visible = true;
  const started = await call(IPC.qrPairingStart, [local]) as { code: { pid: string } | null };
  expect(started.code).not.toBeNull();
  expect(contents()).toContain(started.code!.pid);
  visible = false;
  await qrPairing.windowHidden();
  expect(contents()).toBe("");
});

it("enforces Instant eligibility before writing any grant and refreshes local metadata live on regenerate", async () => {
  const remoteExecs = new Map<string, ReturnType<typeof vi.fn>>();
  const makeExec = (id: string) => {
    const fn = vi.fn(fakeExec);
    remoteExecs.set(id, fn);
    return fn;
  };
  let remoteLoginEnabled = false;
  let hostKeyFp: string | undefined = undefined;
  const goodFp = "SHA256:" + "C".repeat(42) + "8";
  const jumpFp = "SHA256:" + "D".repeat(42) + "8";
  const tmuxFp = "SHA256:" + "E".repeat(42) + "8";
  const sshFp = "SHA256:" + "F".repeat(42) + "8";

  const pairing = new QrPairingSession({
    home,
    local: async () => ({
      machine: localMachine(["100.64.0.5", "192.168.1.5", "mac.local"], "dev", hostKeyFp)!,
      moshInstalled: false,
      remoteLoginEnabled,
    }),
    remote: id => {
      if (id === "good") return { machine: { label: "Good", host: "good.local", user: "dev", backend: "herdr", hostKeyFp: goodFp }, exec: makeExec(id) };
      if (id === "unpinned") return { machine: { label: "Unpinned", host: "unpinned.local", user: "dev", backend: "auto" }, exec: makeExec(id) };
      if (id === "jump") return { machine: { label: "Jump", host: "jump.local", user: "dev", backend: "auto", proxyJump: "ops@bastion.example", hostKeyFp: jumpFp }, exec: makeExec(id) };
      if (id === "tmux") return { machine: { label: "Tmux", host: "tmux.local", user: "dev", backend: "tmux", hostKeyFp: tmuxFp }, exec: makeExec(id) };
      if (id === "plain-ssh") return { machine: { label: "Plain", host: "plain.local", user: "dev", backend: "ssh", hostKeyFp: sshFp }, exec: makeExec(id) };
      return null;
    },
  });

  // Initial start: This Mac has Remote Login off and no hostKeyFp; four remotes are ineligible; only "good" is eligible.
  const first = await pairing.start([
    local,
    { id: "good", moshAuto: false },
    { id: "unpinned", moshAuto: false },
    { id: "jump", moshAuto: false },
    { id: "tmux", moshAuto: false },
    { id: "plain-ssh", moshAuto: false },
  ]);
  expect(first.code).not.toBeNull();
  expect(decodePairingV2(first.code!.uri)?.machines.map(item => item.label)).toEqual(["Good"]);
  expect(first.hosts).toContainEqual(expect.objectContaining({ id: "this-mac", status: "failed", reason: expect.stringContaining("Remote Login") }));
  expect(first.hosts).toContainEqual(expect.objectContaining({ id: "unpinned", status: "failed", reason: expect.stringContaining("host key") }));
  expect(first.hosts).toContainEqual(expect.objectContaining({ id: "jump", status: "failed", reason: expect.stringContaining("ProxyJump") }));
  expect(first.hosts).toContainEqual(expect.objectContaining({ id: "tmux", status: "failed", reason: expect.stringContaining("tmux") }));
  expect(first.hosts).toContainEqual(expect.objectContaining({ id: "plain-ssh", status: "failed", reason: expect.stringContaining("Plain SSH") }));
  // Zero add writes ever reached any ineligible account.
  expect(remoteExecs.get("good")).toHaveBeenCalledTimes(1);
  for (const bad of ["unpinned", "jump", "tmux", "plain-ssh"]) {
    expect(remoteExecs.get(bad)).not.toHaveBeenCalled();
  }

  // Enable Remote Login without hostKeyFp yet: still refused for This Mac with zero local write.
  remoteLoginEnabled = true;
  const noPin = await pairing.start([local]);
  expect(noPin.code).toBeNull();
  expect(noPin.hosts).toContainEqual(expect.objectContaining({ id: "this-mac", status: "failed", reason: expect.stringContaining("fingerprint") }));
  expect(noPin.thisMac?.remoteLoginEnabled).toBe(true);

  // Now host key fingerprint becomes available; start() re-probes live and succeeds with routes preserved in v=2.
  hostKeyFp = localFp;
  const ready = await pairing.start([local]);
  expect(ready.code).not.toBeNull();
  const payload = decodePairingV2(ready.code!.uri)!;
  expect(payload.machines).toEqual([{
    label: "This Mac",
    user: "dev",
    host: "100.64.0.5",
    routes: ["192.168.1.5", "mac.local"],
    backend: "auto",
    hostKeyFp: localFp,
  }]);
  await pairing.cancel();
});

it("coalesces saved self-SSH aliases and multi-route aliases for the same pinned account while preserving distinct users", async () => {
  const remoteHomeA = mkdtempSync(join(process.cwd(), ".pair-alias-a-"));
  const remoteHomeB = mkdtempSync(join(process.cwd(), ".pair-alias-b-"));
  try {
    const execSelf = vi.fn(fakeExecFor(home));
    const execLan = vi.fn(fakeExecFor(remoteHomeA));
    const execTs = vi.fn(fakeExecFor(remoteHomeA));
    const execOtherUser = vi.fn(fakeExecFor(remoteHomeB));

    const pairing = new QrPairingSession({
      home,
      local: async () => ({
        machine: localMachine(["100.64.0.5", "my-mac.local"], "dev", localFp)!,
        moshInstalled: false,
        remoteLoginEnabled: true,
      }),
      localAddresses: () => ["100.64.0.5", "my-mac.local"],
      remote: id => {
        if (id === "saved-self") return { machine: { label: "My Mac Saved", host: "100.64.0.5", user: "dev", backend: "auto", hostKeyFp: localFp }, exec: execSelf };
        if (id === "mini-lan") return { machine: { label: "Mini LAN", host: "192.168.1.9", user: "dev", backend: "auto", hostKeyFp: miniFp }, exec: execLan };
        if (id === "mini-ts") return { machine: { label: "Mini TS", host: "100.64.0.9", user: "dev", backend: "auto", hostKeyFp: miniFp }, exec: execTs };
        if (id === "mini-ops") return { machine: { label: "Mini Ops", host: "100.64.0.9", user: "ops", backend: "auto", hostKeyFp: miniFp }, exec: execOtherUser };
        return null;
      },
    });

    const started = await pairing.start([
      local,
      { id: "saved-self", moshAuto: false },
      { id: "mini-lan", moshAuto: false },
      { id: "mini-ts", moshAuto: false },
      { id: "mini-ops", moshAuto: false },
    ]);
    expect(started.code).not.toBeNull();
    const payload = decodePairingV2(started.code!.uri)!;
    expect(payload.machines.map(item => `${item.user}@${item.host}`)).toEqual([
      "dev@100.64.0.5",
      "dev@192.168.1.9",
      "ops@100.64.0.9",
    ]);
    expect(execSelf).not.toHaveBeenCalled();
    expect(execLan).toHaveBeenCalledTimes(1);
    expect(execTs).not.toHaveBeenCalled();
    expect(execOtherUser).toHaveBeenCalledTimes(1);
    // Exactly one pending line in each distinct account's authorized_keys.
    expect(contents().split("\n").filter(line => line.includes(started.code!.pid))).toHaveLength(1);
    expect(readFileSync(join(remoteHomeA, ".ssh", "authorized_keys"), "latin1").split("\n").filter(line => line.includes(started.code!.pid))).toHaveLength(1);
    expect(readFileSync(join(remoteHomeB, ".ssh", "authorized_keys"), "latin1").split("\n").filter(line => line.includes(started.code!.pid))).toHaveLength(1);
    await pairing.cancel();
  } finally {
    rmSync(remoteHomeA, { recursive: true, force: true });
    rmSync(remoteHomeB, { recursive: true, force: true });
  }
});

it("tolerates OpenSSH field whitespace on pending markers, flags ambiguous key blobs, and refuses group or world writable files", async () => {
  mkdirSync(dir, { mode: 0o700 });
  const pid = "abcdef0123456789";
  const longerPid = pid + "00";
  const keyA = Buffer.alloc(32, 7);
  const keyB = Buffer.alloc(32, 9);
  const blobA = bootstrapKeyBlob(keyA);
  const lineA = bootstrapLine(epoch + 300, pid, keyA);
  const lineLonger = bootstrapLine(epoch + 300, longerPid, keyB);
  const spacedLine = "  " + lineA.replace(" ssh-ed25519 ", "\t  ssh-ed25519   ").replace(" adari-pair-pending:", "   adari-pair-pending:") + "  \r\n";

  // Extra whitespace around fields and before marker is still detected and removed without touching longer IDs.
  writeFileSync(file, userKey + spacedLine + lineLonger + "\n", { mode: 0o600, encoding: "latin1" });
  expect(localKeys(home, { action: "status", pid, keyBlob: blobA }, now)).toBe(true);
  expect(await remoteKeys(fakeExec, { action: "status", pid, keyBlob: blobA }, now)).toBe(true);

  localKeys(home, { action: "remove", pid, keyBlob: blobA }, now);
  expect(contents()).toBe(userKey + lineLonger + "\n");

  writeFileSync(file, userKey + spacedLine + lineLonger + "\n", { mode: 0o600, encoding: "latin1" });
  await remoteKeys(fakeExec, { action: "remove", pid, keyBlob: blobA }, now);
  expect(contents()).toBe(userKey + lineLonger + "\n");

  // Ambiguous record holding the same public key blob (e.g. altered comment/options) reports present and fails removal.
  writeFileSync(file, userKey + `ssh-ed25519 ${blobA} edited-comment\n`, { mode: 0o600, encoding: "latin1" });
  expect(localKeys(home, { action: "status", pid, keyBlob: blobA }, now)).toBe(true);
  expect(await remoteKeys(fakeExec, { action: "status", pid, keyBlob: blobA }, now)).toBe(true);
  expect(() => localKeys(home, { action: "remove", pid, keyBlob: blobA }, now)).toThrow("Unconfirmed");
  await expect(remoteKeys(fakeExec, { action: "remove", pid, keyBlob: blobA }, now)).rejects.toThrow("Unconfirmed");
  expect(contents()).toContain(blobA);

  // Refuse group-writable and world-writable authorized_keys or .ssh before importing existing contents.
  const editAdd = { action: "add", pid, line: lineA } as const;
  for (const badFileMode of [0o664, 0o660, 0o602, 0o666]) {
    writeFileSync(file, userKey, "latin1");
    chmodSync(file, badFileMode);
    expect(() => localKeys(home, editAdd, now)).toThrow();
    await expect(remoteKeys(fakeExec, editAdd, now)).rejects.toThrow();
    expect(contents()).toBe(userKey);
    expect(statSync(file).mode & 0o777).toBe(badFileMode);
  }
  chmodSync(file, 0o644);
  for (const badDirMode of [0o775, 0o770, 0o702, 0o777]) {
    chmodSync(dir, badDirMode);
    expect(() => localKeys(home, editAdd, now)).toThrow();
    await expect(remoteKeys(fakeExec, editAdd, now)).rejects.toThrow();
    expect(contents()).toBe(userKey);
  }
  // Ordinary owner-writable 0o755 / 0o644 files are still accepted and tightened to 0o700 / 0o600.
  chmodSync(dir, 0o755);
  chmodSync(file, 0o644);
  localKeys(home, editAdd, now);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(contents()).toContain(pid);
});

it("keeps healthy hosts working when another host refuses pre-write and bounds shutdown cleanup", async () => {
  const badRemoteHome = mkdtempSync(join(process.cwd(), ".pair-badperm-"));
  try {
    mkdirSync(join(badRemoteHome, ".ssh"), { mode: 0o700 });
    writeFileSync(join(badRemoteHome, ".ssh", "authorized_keys"), "ssh-ed25519 AAAA existing\n", { mode: 0o664 });
    chmodSync(join(badRemoteHome, ".ssh", "authorized_keys"), 0o664);

    const pairing = new QrPairingSession({
      home,
      local: async () => ({ machine, moshInstalled: false, remoteLoginEnabled: true }),
      remote: id => id === mini.id
        ? { machine: { label: "Mini", host: "mini.local", user: "dev", backend: "auto", hostKeyFp: miniFp }, exec: fakeExecFor(badRemoteHome) }
        : null,
    });
    const started = await pairing.start([local, mini]);
    expect(started.code).not.toBeNull();
    expect(decodePairingV2(started.code!.uri)?.machines.map(item => item.label)).toEqual(["This Mac"]);
    expect(started.hosts).toContainEqual(expect.objectContaining({ id: mini.id, status: "failed" }));
    expect((await pairing.pendingState()).pendingCount).toBe(0);
    await pairing.cancel();

    // Bounded shutdown does not hang if a remote remove stalls.
    const stalled = new QrPairingSession({
      home,
      local: async () => ({ machine, moshInstalled: false, remoteLoginEnabled: true }),
      remote: id => id === mini.id
        ? {
            machine: { label: "Mini", host: "mini.local", user: "dev", backend: "auto", hostKeyFp: miniFp },
            exec: async (_, stdin) => {
              const action = JSON.parse(stdin.split("\n")[0]!.split(" = ")[1]!)[0];
              if (action === "add") return "ok\n";
              return new Promise(() => undefined);
            },
          }
        : null,
    });
    await stalled.start([mini]);
    let finished = false;
    const drain = stalled.shutdown(200).then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(200);
    await drain;
    expect(finished).toBe(true);
  } finally {
    rmSync(badRemoteHome, { recursive: true, force: true });
  }
});

it("treats an empty compensating remove after a timed-out add as inconclusive until the delayed commit is revoked or expires", async () => {
  const remoteHome = mkdtempSync(join(process.cwd(), ".pair-delayed-"));
  const remoteFile = join(remoteHome, ".ssh", "authorized_keys");
  const releaseGate = join(remoteHome, ".writer-release");
  let delayedChild: Promise<number | null> | null = null;
  try {
    const remoteExec = fakeExecFor(remoteHome);
    let firstAdd = true;
    const pairing = new QrPairingSession({
      home,
      local: async () => ({ machine, moshInstalled: false, remoteLoginEnabled: true }),
      remote: id => id === mini.id
        ? {
            machine: { label: "Mini", host: "mini.local", user: "dev", backend: "auto", hostKeyFp: miniFp },
            exec: async (command, stdin) => {
              const action = JSON.parse(stdin.split("\n")[0]!.split(" = ")[1]!)[0];
              if (firstAdd && action === "add") {
                firstAdd = false;
                // Pause the real Python add right after fsync and before its final checks + os.replace.
                const pausedScript = stdin.replace(
                  "os.fsync(fd)",
                  `os.fsync(fd)\n                import time\n                print("ready", flush=True)\n                while not os.path.exists(${JSON.stringify(releaseGate)}): time.sleep(0.01)`,
                );
                expect(pausedScript).not.toBe(stdin);
                const child = spawn("python3", ["-I", "-S", "-"], {
                  cwd: remoteHome,
                  env: { HOME: remoteHome, PATH: "/usr/bin:/bin" },
                  stdio: ["pipe", "pipe", "pipe"],
                });
                const reachedPause = new Promise<void>((resolve, reject) => {
                  child.stdout.once("data", () => resolve());
                  child.once("exit", code => reject(new Error(`Paused writer exited early (${String(code)})`)));
                });
                delayedChild = new Promise(resolve => {
                  child.once("exit", code => resolve(code));
                });
                child.stdin.end(pausedScript);
                await reachedPause;
                // Simulate the 4s SSH exec deadline closing the channel before the remote writer finishes.
                return null;
              }
              return remoteExec(command, stdin);
            },
          }
        : null,
    });

    // Compensating remove runs against an empty destination while the delayed writer is paused.
    // Start must treat that empty scan as inconclusive, withhold the seed, roll back This Mac, and keep Mini pending.
    const first = await pairing.start([local, mini]);
    expect(first.code).toBeNull();
    expect(first.revocationPending).toBe(true);
    expect(contents()).toBe("");
    expect(existsSync(remoteFile)).toBe(false);
    expect((await pairing.pendingState()).pendingCount).toBe(1);

    // Premature reconnect while the delayed writer still has not committed must not clear pending.
    await pairing.hostConnected(mini.id);
    expect((await pairing.pendingState()).pendingCount).toBe(1);
    await expect(pairing.start([local])).rejects.toThrow("revoke");
    expect(contents()).toBe("");

    // Release the delayed Python writer so its grant commits late to remote authorized_keys.
    writeFileSync(releaseGate, "go");
    expect(await delayedChild).toBe(0);
    expect(readFileSync(remoteFile, "latin1")).toContain("adari-pair-pending:");

    // Reconnect now finds and definitively deletes the exact late-committed grant, unblocking fresh pairing.
    await pairing.hostConnected(mini.id);
    expect(readFileSync(remoteFile, "latin1")).toBe("");
    expect((await pairing.pendingState()).pendingCount).toBe(0);

    const recovered = await pairing.start([local, mini]);
    expect(recovered.code).not.toBeNull();
    expect(contents()).toContain(recovered.code!.pid);
    expect(readFileSync(remoteFile, "latin1")).toContain(recovered.code!.pid);
    await pairing.cancel();

    // Interrupted start with an uncertain add also keeps the uncertain target pending until expiry.
    let releaseTimeout!: () => void;
    let markAddStarted!: () => void;
    const addStarted = new Promise<void>(resolve => { markAddStarted = resolve; });
    const timeoutGate = new Promise<void>(resolve => { releaseTimeout = resolve; });
    let interruptAdd = true;
    const interrupted = new QrPairingSession({
      home,
      local: async () => ({ machine, moshInstalled: false, remoteLoginEnabled: true }),
      remote: id => id === mini.id
        ? {
            machine: { label: "Mini", host: "mini.local", user: "dev", backend: "auto", hostKeyFp: miniFp },
            exec: async (command, stdin) => {
              const action = JSON.parse(stdin.split("\n")[0]!.split(" = ")[1]!)[0];
              if (interruptAdd && action === "add") {
                interruptAdd = false;
                markAddStarted();
                await timeoutGate;
                return null;
              }
              return remoteExec(command, stdin);
            },
          }
        : null,
    });
    const pendingStart = interrupted.start([local, mini]);
    await addStarted;
    const cancelRun = interrupted.cancel();
    releaseTimeout();
    expect((await pendingStart).code).toBeNull();
    await expect(cancelRun).rejects.toThrow("revoke");
    expect(contents()).toBe("");
    expect((await interrupted.pendingState()).pendingCount).toBe(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect((await interrupted.pendingState()).pendingCount).toBe(0);
  } finally {
    if (delayedChild) {
      try { writeFileSync(releaseGate, "go"); } catch { /* ignore */ }
      await delayedChild;
    }
    rmSync(remoteHome, { recursive: true, force: true });
  }
});

it("enforces original hostKeyFp and user on every queued removal across same-ID edits and allows matching alias cleanup", async () => {
  const origHome = mkdtempSync(join(process.cwd(), ".pair-orig-"));
  const otherHome = mkdtempSync(join(process.cwd(), ".pair-other-"));
  const origFile = join(origHome, ".ssh", "authorized_keys");
  const otherFp = "SHA256:" + "D".repeat(42) + "8";
  try {
    const origExec = vi.fn(fakeExecFor(origHome));
    const otherExec = vi.fn(fakeExecFor(otherHome));
    type RemoteEntry = { machine: typeof machine; exec: PairingExec };
    const remotes = new Map<string, RemoteEntry | null>();
    remotes.set(mini.id, {
      machine: { label: "Mini", host: "mini.local", user: "dev", backend: "auto", hostKeyFp: miniFp },
      exec: origExec,
    });

    const pairing = new QrPairingSession({
      home,
      local: async () => ({ machine, moshInstalled: false, remoteLoginEnabled: true }),
      remote: id => remotes.get(id) ?? null,
    });

    // Provision original account, disconnect it, and cancel so one pending removal is queued.
    const started = await pairing.start([mini]);
    const pid = started.code!.pid;
    expect(readFileSync(origFile, "latin1")).toContain(pid);
    remotes.set(mini.id, null);
    await expect(pairing.cancel()).rejects.toThrow("revoke");
    expect((await pairing.pendingState()).pendingCount).toBe(1);

    const removeCalls = (fn: ReturnType<typeof vi.fn>) =>
      fn.mock.calls.filter(([, stdin]) => JSON.parse((stdin as string).split("\n")[0]!.split(" = ")[1]!)[0] === "remove");

    // Case 1: Same hostId edited to a different user under the same pinned hostKeyFp.
    remotes.set(mini.id, {
      machine: { label: "Mini Ops", host: "mini.local", user: "ops", backend: "auto", hostKeyFp: miniFp },
      exec: otherExec,
    });
    await pairing.hostConnected(mini.id);
    expect(removeCalls(otherExec)).toHaveLength(0);
    expect((await pairing.pendingState()).pendingCount).toBe(1);
    await expect(pairing.start([local])).rejects.toThrow("revoke");
    expect(removeCalls(otherExec)).toHaveLength(0);
    expect(readFileSync(origFile, "latin1")).toContain(pid);

    // Case 2: Same hostId edited to a different endpoint and different hostKeyFp with the same username.
    remotes.set(mini.id, {
      machine: { label: "Other Box", host: "other.local", user: "dev", backend: "auto", hostKeyFp: otherFp },
      exec: otherExec,
    });
    await pairing.hostConnected(mini.id);
    expect(removeCalls(otherExec)).toHaveLength(0);
    expect((await pairing.pendingState()).pendingCount).toBe(1);
    await expect(pairing.start([local])).rejects.toThrow("revoke");
    expect(removeCalls(otherExec)).toHaveLength(0);
    expect(readFileSync(origFile, "latin1")).toContain(pid);

    // Case 3 (control): A new hostId with the exact original (hostKeyFp, user) revokes cleanly.
    remotes.set("mini-alias", {
      machine: { label: "Mini Alias", host: "100.64.0.9", user: "dev", backend: "auto", hostKeyFp: miniFp },
      exec: origExec,
    });
    await pairing.hostConnected("mini-alias");
    expect(readFileSync(origFile, "latin1")).toBe("");
    expect((await pairing.pendingState()).pendingCount).toBe(0);

    // Case 4 (control): Restoring the original (hostKeyFp, user) on the same hostId also revokes cleanly.
    remotes.delete("mini-alias");
    remotes.set(mini.id, {
      machine: { label: "Mini", host: "mini.local", user: "dev", backend: "auto", hostKeyFp: miniFp },
      exec: origExec,
    });
    const second = await pairing.start([mini]);
    const pid2 = second.code!.pid;
    remotes.set(mini.id, null);
    await expect(pairing.cancel()).rejects.toThrow("revoke");
    expect((await pairing.pendingState()).pendingCount).toBe(1);
    remotes.set(mini.id, {
      machine: { label: "Mini", host: "mini.local", user: "dev", backend: "auto", hostKeyFp: miniFp },
      exec: origExec,
    });
    await pairing.hostConnected(mini.id);
    expect(readFileSync(origFile, "latin1")).toBe("");
    expect((await pairing.pendingState()).pendingCount).toBe(0);
    expect(pid2).not.toBe(pid);
  } finally {
    rmSync(origHome, { recursive: true, force: true });
    rmSync(otherHome, { recursive: true, force: true });
  }
});

it("provisions a separately pinned forwarded-port SSH server on a local address alongside This Mac", async () => {
  const vmHome = mkdtempSync(join(process.cwd(), ".pair-vm-"));
  const altHome = mkdtempSync(join(process.cwd(), ".pair-alt-"));
  const vmFp = "SHA256:" + "C".repeat(42) + "8";
  const altFp = "SHA256:" + "D".repeat(42) + "8";
  try {
    const vmExec = vi.fn(fakeExecFor(vmHome));
    const altExec = vi.fn(fakeExecFor(altHome));
    const samePinExec = vi.fn(fakeExecFor(home));
    const pairing = new QrPairingSession({
      home,
      local: async () => ({
        machine: localMachine(["100.64.0.5", "mac.local"], "dev", localFp)!,
        moshInstalled: false,
        remoteLoginEnabled: true,
      }),
      localAddresses: () => ["100.64.0.5", "mac.local"],
      remote: id => {
        if (id === "vm-2222") {
          return {
            machine: { label: "Linux VM", host: "mac.local", port: 2222, user: "dev", backend: "auto", hostKeyFp: vmFp },
            exec: vmExec,
          };
        }
        if (id === "alt-22") {
          return {
            machine: { label: "Alt Server", host: "mac.local", port: 22, user: "dev", backend: "auto", hostKeyFp: altFp },
            exec: altExec,
          };
        }
        if (id === "self-2224") {
          return {
            machine: { label: "Mac Forward", host: "mac.local", port: 2224, user: "dev", backend: "auto", hostKeyFp: localFp },
            exec: samePinExec,
          };
        }
        return null;
      },
    });

    const started = await pairing.start([
      local,
      { id: "vm-2222", moshAuto: false },
      { id: "alt-22", moshAuto: false },
      { id: "self-2224", moshAuto: false },
    ]);
    expect(started.code).not.toBeNull();
    const payload = decodePairingV2(started.code!.uri)!;
    expect(payload.machines.map(item => `${item.label}:${item.host}:${item.port ?? 22}`)).toEqual([
      "This Mac:100.64.0.5:22",
      "Linux VM:mac.local:2222",
      "Alt Server:mac.local:22",
    ]);
    expect(vmExec).toHaveBeenCalledTimes(1);
    expect(altExec).toHaveBeenCalledTimes(1);
    expect(samePinExec).not.toHaveBeenCalled();
    expect(contents()).toContain(started.code!.pid);
    expect(readFileSync(join(vmHome, ".ssh", "authorized_keys"), "latin1")).toContain(started.code!.pid);
    expect(readFileSync(join(altHome, ".ssh", "authorized_keys"), "latin1")).toContain(started.code!.pid);
    await pairing.cancel();
  } finally {
    rmSync(vmHome, { recursive: true, force: true });
    rmSync(altHome, { recursive: true, force: true });
  }
});
