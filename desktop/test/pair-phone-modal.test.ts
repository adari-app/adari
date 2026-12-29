import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { decodePairing, encodePairingV2, type PairingMachine } from "../src/shared/qr-pairing";
import type { MoshStatus, QrPairingEvent, ThisMacPairingInfo } from "../src/shared/ipc-contract";
import { localMachine as buildLocalMachine, QrPairingSession } from "../src/main/qr-pairing-session";
import { parseMachineDoctorOutput, doctorBeginMarker, doctorEndMarker } from "../src/shared/backends/doctor";
import { qrSvg } from "../src/shared/qr-svg";
import { elements, HookHost } from "./support/fake-hooks";
import { one, page, text } from "./support/manage-page";
import { flush, loadSettings, mountSettings, settingsBridge, sshHost, thisMac } from "./support/settings-page";

vi.mock("react", async importOriginal => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});
vi.mock("electron", () => ({ ipcMain: { handle: () => undefined, on: () => undefined } }));

const { PairPhoneModal } = await import("../src/renderer/components/PairPhoneModal");
const { Sidebar } = await import("../src/renderer/components/Sidebar");
const { buildPaletteEntries } = await import("../src/renderer/components/CommandPalette");
await loadSettings();

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mount(component: (props: never) => unknown, props: object) {
  const view = new HookHost(component as (props: object) => unknown, props);
  view.render();
  cleanups.push(() => view.unmount());
  return view;
}

function click(tree: unknown, label: string) {
  const button = elements(tree).find(item => item.type === "button" && text(item) === label);
  return (button!.props.onClick as () => void)();
}

it("pairs only saved remote SSH addresses from the sidebar and copies only the allowed fields", async () => {
  const addresses = ["local", "localhost", "LOCALHOST.", "127.0.0.1", "127.1.2.3", "::1", "[::1]", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "2130706433", "mini.local"];
  const hosts = [thisMac, sshHost("demo", "Demo", { kind: "demo" }), ...addresses.map((name, i) => sshHost(String(i), name, { state: "offline" }))];
  const hostSettings = vi.fn(async (id: string) => ({
    id, name: "Mini", username: "dev", host: addresses[Number(id)], port: 2222, backendPreference: "tmux", proxyJump: "ops@gateway",
    auth: "key", keyPath: "private", herdrSession: "private", secretSaved: true, password: "private", passphrase: "private",
    token: "private", privateKey: "private", env: { CODEX_HOME: "private" },
  }));
  const copyText = vi.fn();
  const p = await page({ hosts, bridge: { hostSettings, copyText } });
  cleanups.push(p.unmount);
  const sidebar = mount(Sidebar, p.sidebar());
  await click(sidebar.tree, "Pair iPhone or iPad");
  expect(hostSettings.mock.calls.flat()).toEqual(addresses.map((_, index) => String(index)));
  const modal = one(p.app.tree, "PairPhoneModal")!;
  const machine: PairingMachine = { label: "Mini", user: "dev", host: "mini.local", port: 2222, backend: "tmux", proxyJump: "ops@gateway" };
  expect(modal.props.machines).toStrictEqual([{ id: String(addresses.length - 1), machine }]);
  expect(modal.props.appStoreUrl).toBe("https://adari.ai/ios");
  const view = mount(PairPhoneModal, modal.props);
  click(view.tree, "Copy pairing link");
  const payload = decodePairing(copyText.mock.calls[0]![0]);
  expect(JSON.parse(JSON.stringify(payload))).toStrictEqual({ v: 1, machines: [machine] });
});

it("covers Machines settings and opens Add a machine directly when no remote is available", async () => {
  const p = await page({ hosts: [thisMac] });
  cleanups.push(p.unmount);
  (p.sidebar().onOpenSettings as () => void)();
  const settings = () => one(p.app.tree, "SettingsPage")!.props;
  const run = mountSettings("machines", { bridge: settingsBridge().bridge, extra: { onPairPhone: settings().onPairPhone } });
  cleanups.push(() => run.view.unmount());
  await click(run.view.tree, "Pair iPhone or iPad");
  expect(settings().covered).toBe(true);
  const modal = mount(PairPhoneModal, one(p.app.tree, "PairPhoneModal")!.props);
  expect(text(modal.tree)).toContain("remote SSH address");
  expect(text(modal.tree)).not.toContain("Copy pairing link");
  expect(elements(modal.tree).some(item => item.props.role === "img")).toBe(false);
  click(modal.tree, "Add a machine…");
  expect(one(p.app.tree, "PairPhoneModal")).toBeUndefined();
  expect(one(p.app.tree, "AddHostDialog")?.props.editing).toBeNull();
});

it("opens and closes pairing from the > actions", async () => {
  const p = await page({ hosts: [thisMac] });
  cleanups.push(p.unmount);
  (p.sidebar().onOpenPalette as () => void)();
  const palette = one(p.app.tree, "CommandPalette")!.props;
  const [entry] = buildPaletteEntries([], palette.actions as Parameters<typeof buildPaletteEntries>[1], "> pair iphone");
  if (entry?.kind !== "action") throw new Error("Missing pairing command");
  expect(entry.action.label).toBe("Pair iPhone or iPad");
  (palette.onClose as () => void)();
  await entry.action.onRun();
  const modal = one(p.app.tree, "PairPhoneModal")!;
  (modal.props.onClose as () => void)();
  expect(one(p.app.tree, "PairPhoneModal")).toBeUndefined();
});

it("rejects dotted, hex, uppercase, and bracketed IPv4-mapped zero on host and proxyJump while allowing mapped remote addresses", async () => {
  const candidates: readonly { readonly host: string; readonly proxyJump?: string }[] = [
    { host: "::ffff:0.0.0.0" },
    { host: "[::ffff:0.0.0.0]" },
    { host: "::FFFF:0.0.0.0" },
    { host: "::ffff:0:0" },
    { host: "[::ffff:0:0]" },
    { host: "[::FFFF:0:0]" },
    { host: "0.0.0.0" },
    { host: "[::]" },
    { host: "mini.local", proxyJump: "ops@[::ffff:0.0.0.0]:22" },
    { host: "mini.local", proxyJump: "ops@[::ffff:0:0]" },
    { host: "mini.local", proxyJump: "[::FFFF:0.0.0.0]:2222" },
    { host: "mini.local", proxyJump: "[::ffff:0:0]:22" },
    { host: "mini.local", proxyJump: "ops@localhost:22" },
    { host: "mini.local", proxyJump: "ops@127.0.0.1" },
    { host: "mini.local", proxyJump: "ops@0.0.0.0" },
    { host: "mini.local", proxyJump: "ops@[::1]:22" },
    { host: "mini.local", proxyJump: "ops@[::ffff:127.0.0.1]:22" },
    // Positive control: IPv4-mapped remote address on both host and proxyJump.
    { host: "::ffff:203.0.113.10", proxyJump: "ops@[::ffff:203.0.113.10]:2222" },
  ];
  const hosts = candidates.map((entry, index) => sshHost(String(index), entry.host, { state: "offline" }));
  const hostSettings = vi.fn(async (id: string) => {
    const entry = candidates[Number(id)]!;
    return {
      id,
      name: `Host ${id}`,
      username: "dev",
      host: entry.host,
      port: 22,
      backendPreference: "auto",
      ...(entry.proxyJump === undefined ? {} : { proxyJump: entry.proxyJump }),
    };
  });
  const p = await page({ hosts, bridge: { hostSettings } });
  cleanups.push(p.unmount);
  const sidebar = mount(Sidebar, p.sidebar());
  await click(sidebar.tree, "Pair iPhone or iPad");
  const modal = one(p.app.tree, "PairPhoneModal")!;
  const expectedIndex = String(candidates.length - 1);
  expect(modal.props.machines).toStrictEqual([
    {
      id: expectedIndex,
      machine: {
        label: `Host ${expectedIndex}`,
        user: "dev",
        host: "::ffff:203.0.113.10",
        port: 22,
        backend: "auto",
        proxyJump: "ops@[::ffff:203.0.113.10]:2222",
      },
    },
  ]);

  // With only a mapped zero address saved, Pair iPhone or iPad shows the empty state.
  const onlyZero = await page({
    hosts: [sshHost("z", "::ffff:0.0.0.0", { state: "offline" })],
    bridge: { hostSettings: async () => ({ id: "z", name: "Zero", username: "dev", host: "::ffff:0.0.0.0", port: 22, backendPreference: "auto" }) },
  });
  cleanups.push(onlyZero.unmount);
  const zeroSidebar = mount(Sidebar, onlyZero.sidebar());
  await click(zeroSidebar.tree, "Pair iPhone or iPad");
  const zeroModal = mount(PairPhoneModal, one(onlyZero.app.tree, "PairPhoneModal")!.props);
  expect(text(zeroModal.tree)).toContain("remote SSH address");
  expect(text(zeroModal.tree)).not.toContain("Copy pairing link");
  expect(elements(zeroModal.tree).some(item => item.props.role === "img")).toBe(false);
});

it("marks only positively identified direct This Mac SSH endpoints with isThisMac and leaves unrelated remotes untouched", async () => {
  const hosts = [
    thisMac,
    sshHost("self-direct", "100.64.0.5", { state: "offline" }),
    sshHost("self-via-jump", "100.64.0.5", { state: "offline" }),
    sshHost("remote-office", "dev-0.office.example.com", { state: "offline" }),
  ];
  const hostSettings = vi.fn(async (id: string) => {
    if (id === "self-direct") {
      return { id, name: "This Mac TS", username: "dev", host: "100.64.0.5", port: 22, backendPreference: "auto" };
    }
    if (id === "self-via-jump") {
      return {
        id,
        name: "Via Jump",
        username: "dev",
        host: "100.64.0.5",
        port: 22,
        backendPreference: "auto",
        proxyJump: "ops@bastion.example.com",
      };
    }
    return {
      id,
      name: "Office Box",
      username: "dev",
      host: "dev-0.office.example.com",
      port: 22,
      backendPreference: "auto",
    };
  });
  const copyText = vi.fn();
  const p = await page({
    hosts,
    bridge: {
      appInfo: async () => ({
        version: "0.0.0",
        platform: "darwin",
        demo: false,
        capture: false,
        updates: { enabled: false, feedUrl: "" },
        thisMacAddresses: ["100.64.0.5", "my-mini.local"],
      }),
      hostSettings,
      copyText,
    },
  });
  cleanups.push(p.unmount);
  const sidebar = mount(Sidebar, p.sidebar());
  await click(sidebar.tree, "Pair iPhone or iPad");
  const modal = one(p.app.tree, "PairPhoneModal")!;
  expect(modal.props.machines).toStrictEqual([
    {
      id: "self-direct",
      machine: { label: "This Mac TS", host: "100.64.0.5", port: 22, user: "dev", backend: "auto" },
      isThisMac: true,
    },
    {
      id: "self-via-jump",
      machine: {
        label: "Via Jump",
        host: "100.64.0.5",
        port: 22,
        user: "dev",
        backend: "auto",
        proxyJump: "ops@bastion.example.com",
      },
    },
    {
      id: "remote-office",
      machine: { label: "Office Box", host: "dev-0.office.example.com", port: 22, user: "dev", backend: "auto" },
    },
  ]);

  // Mount PairPhoneModal with Mosh ready, select all three machines, and opt in to Mosh Auto.
  const readyStatus = {
    installed: true,
    path: "/opt/homebrew/bin/mosh-server",
    version: "1.4.0",
    brewAvailable: true,
    installInProgress: false,
    lastError: null,
  };
  const view = mount(PairPhoneModal, { ...modal.props, initialMoshStatus: readyStatus });
  expect(elements(view.tree).filter(item => item.props["data-pair-id"] && item.props.checked)).toHaveLength(3);

  // Default OFF: all 3 machines omit "t".
  click(view.tree, "Copy pairing link");
  const defaultDecoded = decodePairing(copyText.mock.calls[0]![0]);
  expect(defaultDecoded?.machines.map(m => m.terminalTransport)).toEqual([undefined, undefined, undefined]);

  // Opt in ON: ONLY self-direct gets moshAuto; self-via-jump and remote-office remain untouched.
  const optIn = elements(view.tree).find(item => item.props["data-pair-mosh-include"] !== undefined)!;
  (optIn.props.onChange as (event: { target: { checked: boolean } }) => void)({ target: { checked: true } });
  click(view.tree, "Copy pairing link");
  const optInDecoded = decodePairing(copyText.mock.calls[1]![0]);
  expect(optInDecoded?.machines.map(m => m.terminalTransport)).toEqual(["moshAuto", undefined, undefined]);
});

const localMachine: PairingMachine = { label: "This Mac", user: "dev", host: "100.64.0.7", backend: "auto" };
const miniMachine: PairingMachine = { label: "Mini", user: "dev", host: "mini.local", backend: "auto" };

function instantBridge() {
  const pid = "a".repeat(16);
  const exp = Math.floor(Date.now() / 1000) + 300;
  const uri = encodePairingV2({ v: 2, exp, pid, k: "A".repeat(43), machines: [localMachine, miniMachine] })!;
  const result = { hosts: [], code: { uri, pid, exp } };
  const api = {
    thisMacInfo: vi.fn(async () => ({ machine: localMachine, remoteLoginEnabled: false, moshInstalled: true })),
    start: vi.fn(async () => result),
    status: vi.fn(async () => ({ paired: false, hosts: [] })),
    cancel: vi.fn(async () => undefined),
  };
  return { api, uri };
}

it("opens with This Mac first, scopes its Mosh card, tags ready remote hosts and revokes for address only", async () => {
  const { api, uri } = instantBridge();
  const copyText = vi.fn();
  const doctor = parseMachineDoctorOutput([doctorBeginMarker, "mosh_installed=1", doctorEndMarker].join("\n"))!;
  const ready = { installed: true, version: "1.4.0", path: "/bin/mosh-server", lastError: null, brewAvailable: true, installInProgress: false };
  const p = await page({
    hosts: [thisMac, sshHost("mini", "Mini", { doctor })],
    bridge: {
      qrPairing: api, copyText,
      moshStatus: async () => ready,
      hostSettings: async () => ({ id: "mini", name: "Mini", username: "dev", port: 22, host: "mini.local" }),
    },
  });
  cleanups.push(p.unmount);
  await click(mount(Sidebar, p.sidebar()).tree, "Pair iPhone or iPad");
  const modal = mount(PairPhoneModal, one(p.app.tree, "PairPhoneModal")!.props);
  await flush();
  const inputs = () => elements(modal.tree).filter(item => item.props["data-pair-id"]);
  expect(inputs().map(item => [item.props["data-pair-id"], item.props.checked])).toEqual([["this-mac", true], ["mini", true]]);
  expect(text(modal.tree)).toContain("Mosh ready on This Mac");
  expect(text(modal.tree)).toContain("Turn on Remote Login");
  expect(text(modal.tree)).toContain("One-time 5-minute SSH key.");
  expect(text(modal.tree)).not.toContain("Copy pairing link");
  expect(elements(modal.tree).find(item => item.props.role === "img")!.props.dangerouslySetInnerHTML).toEqual({ __html: qrSvg(uri) });
  (inputs()[0]!.props.onChange as () => void)();
  expect(text(modal.tree)).not.toContain("Mosh ready on This Mac");
  expect(text(modal.tree)).not.toContain("Turn on Remote Login");
  const opt = elements(modal.tree).find(item => item.props["data-pair-mosh-include"] !== undefined)!;
  (opt.props.onChange as (event: object) => void)({ target: { checked: true } });
  expect(api.start).toHaveBeenLastCalledWith([{ id: "mini", moshAuto: true }]);
  const toggle = elements(modal.tree).find(item => item.type === "label" && text(item).includes("Address only"))!;
  const count = api.cancel.mock.calls.length;
  (elements(toggle).find(item => item.type === "input")!.props.onChange as (event: object) => void)({ target: { checked: true } });
  expect(api.cancel).toHaveBeenCalledTimes(count + 1);
  await flush();
  expect(text(modal.tree)).toContain("Names and addresses only.");
  click(modal.tree, "Copy pairing link");
  expect(decodePairing(copyText.mock.calls[0]![0])).toEqual({ v: 1, machines: [{ ...miniMachine, terminalTransport: "moshAuto" }] });
  (inputs()[0]!.props.onChange as () => void)();
  expect(text(modal.tree)).toContain("Mosh ready on This Mac");
});

it("counts down, hides expired codes, refreshes and replaces a consumed code with confirmation", async () => {
  vi.useFakeTimers();
  const { api } = instantBridge();
  vi.stubGlobal("window", { herdrDesktop: { qrPairing: api } });
  const view = mount(PairPhoneModal, { machines: [{ id: "this-mac", machine: localMachine }], onClose: vi.fn() });
  await flush();
  await vi.advanceTimersByTimeAsync(1000);
  expect(text(view.tree)).toContain("Expires in 4:59");
  await vi.advanceTimersByTimeAsync(299_000);
  expect(text(view.tree)).toContain("Code expired");
  expect(elements(view.tree).some(item => item.props.role === "img")).toBe(false);
  expect(api.cancel).toHaveBeenCalledOnce();
  api.start.mockImplementation(instantBridge().api.start);
  api.status.mockResolvedValue({ paired: true, hosts: [] });
  click(view.tree, "Refresh code");
  await flush();
  expect(elements(view.tree).some(item => item.props.role === "img")).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(text(view.tree)).toContain("Paired! One-time key deactivated.");
  expect(elements(view.tree).some(item => item.props.role === "img")).toBe(false);
});

it.each(["Done", "Escape"])("cancels immediately on %s and ignores a late start response", async reason => {
  const { api } = instantBridge();
  vi.stubGlobal("window", { herdrDesktop: { qrPairing: api } });
  const onClose = vi.fn();
  const view = mount(PairPhoneModal, { machines: [{ id: "mini", machine: miniMachine }], onClose });
  if (reason === "Done") click(view.tree, reason);
  else (elements(view.tree).find(item => item.type === "dialog")!.props.onCancel as () => void)();
  expect(api.cancel).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();
  await flush();
  expect(elements(view.tree).some(item => item.props.role === "img")).toBe(false);
});

it("invalidates in-flight pairing opens on window dismiss and keeps revocation warning visible without stale SVG on reopen", async () => {
  const listeners = new Set<(event: QrPairingEvent) => void>();
  const emit = (event: QrPairingEvent) => {
    for (const listener of listeners) listener(event);
  };
  let resolveInfo!: (value: ThisMacPairingInfo | null) => void;
  const infoPromise = new Promise<ThisMacPairingInfo | null>(resolve => { resolveInfo = resolve; });
  const fp = "SHA256:" + "A".repeat(42) + "8";
  const multiLocal = buildLocalMachine(["100.64.0.7", "192.168.1.7", "mac.local"], "dev", fp)!;
  const { api: baseApi } = instantBridge();
  const api = {
    ...baseApi,
    thisMacInfo: vi.fn(() => infoPromise),
    pendingState: vi.fn(async () => ({ pendingCount: 0, labels: [], earliestExp: null })),
    onEvent: vi.fn((listener: (event: QrPairingEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }),
  };

  const p = await page({
    hosts: [thisMac],
    bridge: { qrPairing: api },
  });
  cleanups.push(p.unmount);

  // Start opening pairing, then close/hide the window BEFORE thisMacInfo resolves.
  const openRun = click(mount(Sidebar, p.sidebar()).tree, "Pair iPhone or iPad");
  emit({ kind: "dismiss" });
  resolveInfo({ machine: multiLocal, remoteLoginEnabled: true, moshInstalled: false });
  await openRun;
  await flush();
  // Late metadata resolution must never mount PairPhoneModal or call start().
  expect(one(p.app.tree, "PairPhoneModal")).toBeUndefined();
  expect(api.start).not.toHaveBeenCalled();

  // Now open normally, mount modal, and simulate window close with a failed remote revoke.
  api.thisMacInfo.mockResolvedValue({ machine: multiLocal, remoteLoginEnabled: true, moshInstalled: false });
  await click(mount(Sidebar, p.sidebar()).tree, "Pair iPhone or iPad");
  const modalNode = one(p.app.tree, "PairPhoneModal")!;
  expect(modalNode).toBeDefined();
  const view = mount(PairPhoneModal, modalNode.props);
  await flush();
  expect(elements(view.tree).some(item => item.props.role === "img")).toBe(true);

  emit({ kind: "dismiss" });
  emit({ kind: "pending", state: { pendingCount: 1, labels: ["Mini"], earliestExp: Math.floor(Date.now() / 1000) + 250 } });
  await flush();
  // Modal is immediately dismissed and app-level persistent revocation warning stays visible.
  expect(one(p.app.tree, "PairPhoneModal")).toBeUndefined();
  expect(elements(view.tree).some(item => item.props.role === "img")).toBe(false);
  const banner = elements(p.app.tree).find(item => item.props["data-pairing-revocation-warning"] !== undefined);
  expect(banner).toBeDefined();
  expect(text(banner)).toContain("Mini");

  // Reopening while revocation is pending refuses new code, shows warning, and renders no stale SVG.
  api.start.mockRejectedValueOnce(new Error("Could not revoke the previous key. Reconnect or wait for expiry."));
  await click(mount(Sidebar, p.sidebar()).tree, "Pair iPhone or iPad");
  const reopened = mount(PairPhoneModal, one(p.app.tree, "PairPhoneModal")!.props);
  await flush();
  expect(elements(reopened.tree).some(item => item.props.role === "img")).toBe(false);
  expect(text(reopened.tree)).toContain("Could not revoke the previous key.");

  // Once reconnect retry clears pending revocation, the app-level warning disappears.
  emit({ kind: "pending", state: { pendingCount: 0, labels: [], earliestExp: null } });
  await flush();
  expect(elements(p.app.tree).find(item => item.props["data-pairing-revocation-warning"] !== undefined)).toBeUndefined();
});

it("projects multi-address This Mac without alternate routes in Address-only v=1 mode", async () => {
  const fp = "SHA256:" + "A".repeat(42) + "8";
  const multiLocal = buildLocalMachine(["100.64.0.7", "192.168.1.7", "studio.local"], "dev", fp)!;
  expect(multiLocal.routes).toEqual(["192.168.1.7", "studio.local"]);
  const { api } = instantBridge();
  api.thisMacInfo.mockResolvedValue({ machine: multiLocal, remoteLoginEnabled: true, moshInstalled: false });
  const copyText = vi.fn();
  const p = await page({
    hosts: [thisMac],
    bridge: { qrPairing: api, copyText },
  });
  cleanups.push(p.unmount);

  await click(mount(Sidebar, p.sidebar()).tree, "Pair iPhone or iPad");
  const modal = mount(PairPhoneModal, one(p.app.tree, "PairPhoneModal")!.props);
  await flush();

  // Switch to Address only (v=1).
  const toggle = elements(modal.tree).find(item => item.type === "label" && text(item).includes("Address only"))!;
  (elements(toggle).find(item => item.type === "input")!.props.onChange as (event: object) => void)({ target: { checked: true } });
  await flush();
  click(modal.tree, "Copy pairing link");
  const decoded = decodePairing(copyText.mock.calls[0]![0])!;
  expect(decoded.v).toBe(1);
  expect(decoded.machines).toHaveLength(1);
  expect(decoded.machines[0]!.host).toBe("100.64.0.7");
  expect(decoded.machines[0]!.routes).toBeUndefined();
});

it("coalesces saved self-SSH and duplicate pinned route aliases in the modal while keeping distinct users separate", async () => {
  const localFp = "SHA256:" + "A".repeat(42) + "8";
  const miniFp = "SHA256:" + "B".repeat(42) + "8";
  const builtInLocal = buildLocalMachine(["100.64.0.7", "my-mac.local"], "dev", localFp)!;
  const { api } = instantBridge();
  api.thisMacInfo.mockResolvedValue({ machine: builtInLocal, remoteLoginEnabled: true, moshInstalled: false });

  const hosts = [
    thisMac,
    sshHost("saved-self", "100.64.0.7", { state: "offline" }),
    sshHost("mini-offline", "192.168.1.9", { state: "offline" }),
    sshHost("mini-online", "100.64.0.9", { state: "connected" }),
    sshHost("mini-ops", "100.64.0.9", { state: "connected" }),
  ];
  const hostSettings = vi.fn(async (id: string) => {
    if (id === "saved-self") return { id, name: "My Mac Saved", username: "dev", host: "100.64.0.7", port: 22, backendPreference: "auto", hostKeyFp: localFp };
    if (id === "mini-offline") return { id, name: "Mini LAN", username: "dev", host: "192.168.1.9", port: 22, backendPreference: "auto", hostKeyFp: miniFp };
    if (id === "mini-online") return { id, name: "Mini TS", username: "dev", host: "100.64.0.9", port: 22, backendPreference: "auto", hostKeyFp: miniFp };
    return { id, name: "Mini Ops", username: "ops", host: "100.64.0.9", port: 22, backendPreference: "auto", hostKeyFp: miniFp };
  });

  const p = await page({
    hosts,
    bridge: {
      appInfo: async () => ({
        version: "0.0.0",
        platform: "darwin",
        demo: false,
        capture: false,
        updates: { enabled: false, feedUrl: "" },
        thisMacAddresses: ["100.64.0.7", "my-mac.local"],
      }),
      qrPairing: api,
      hostSettings,
    },
  });
  cleanups.push(p.unmount);

  await click(mount(Sidebar, p.sidebar()).tree, "Pair iPhone or iPad");
  const modalProps = one(p.app.tree, "PairPhoneModal")!.props as { machines: readonly { id: string; machine: PairingMachine }[] };
  expect(modalProps.machines.map(entry => `${entry.id}:${entry.machine.user}@${entry.machine.host}`)).toEqual([
    "this-mac:dev@100.64.0.7",
    "mini-online:dev@100.64.0.9",
    "mini-ops:ops@100.64.0.9",
  ]);
});

it("keeps a forwarded-port SSH server on a local address visible in both Instant and Address-only modes", async () => {
  const localFp = "SHA256:" + "A".repeat(42) + "8";
  const vmFp = "SHA256:" + "B".repeat(42) + "8";
  const builtInLocal = buildLocalMachine(["100.64.0.7", "my-mac.local"], "dev", localFp)!;
  const { api } = instantBridge();
  api.thisMacInfo.mockResolvedValue({ machine: builtInLocal, remoteLoginEnabled: true, moshInstalled: true });
  const copyText = vi.fn();

  const p = await page({
    hosts: [
      thisMac,
      sshHost("vm-2222", "my-mac.local", { state: "connected" }),
    ],
    bridge: {
      appInfo: async () => ({
        version: "0.0.0",
        platform: "darwin",
        demo: false,
        capture: false,
        updates: { enabled: false, feedUrl: "" },
        thisMacAddresses: ["100.64.0.7", "my-mac.local"],
      }),
      qrPairing: api,
      copyText,
      hostSettings: async () => ({
        id: "vm-2222",
        name: "Linux VM",
        username: "dev",
        host: "my-mac.local",
        port: 2222,
        backendPreference: "auto",
        hostKeyFp: vmFp,
      }),
    },
  });
  cleanups.push(p.unmount);

  await click(mount(Sidebar, p.sidebar()).tree, "Pair iPhone or iPad");
  const modalProps = one(p.app.tree, "PairPhoneModal")!.props as { machines: readonly { id: string; machine: PairingMachine }[] };
  expect(modalProps.machines.map(entry => `${entry.id}:${entry.machine.host}:${entry.machine.port ?? 22}`)).toEqual([
    "this-mac:100.64.0.7:22",
    "vm-2222:my-mac.local:2222",
  ]);

  const modal = mount(PairPhoneModal, modalProps);
  await flush();
  expect(api.start).toHaveBeenCalledWith([
    { id: "this-mac", moshAuto: false },
    { id: "vm-2222", moshAuto: false },
  ]);

  // Switch to Address only and verify both This Mac and the forwarded VM are exported.
  const toggle = elements(modal.tree).find(item => item.type === "label" && text(item).includes("Address only"))!;
  (elements(toggle).find(item => item.type === "input")!.props.onChange as (event: object) => void)({ target: { checked: true } });
  await flush();
  click(modal.tree, "Copy pairing link");
  const decoded = decodePairing(copyText.mock.calls[0]![0])!;
  expect(decoded.machines.map(item => `${item.label}:${item.host}:${item.port ?? 22}`)).toEqual([
    "This Mac:100.64.0.7:22",
    "Linux VM:my-mac.local:2222",
  ]);
});

it("preserves the displayed QR code and active grant across delayed unchanged Mosh status replies while still regenerating on real changes", async () => {
  vi.useFakeTimers();
  const tempHome = mkdtempSync(join(process.cwd(), ".pair-modal-mosh-"));
  const authKeysFile = join(tempHome, ".ssh", "authorized_keys");
  cleanups.push(() => rmSync(tempHome, { recursive: true, force: true }));

  const localFp = "SHA256:" + "A".repeat(42) + "8";
  const builtInLocal = buildLocalMachine(["100.64.0.7", "my-mac.local"], "dev", localFp)!;
  const realSession = new QrPairingSession({
    home: tempHome,
    local: async () => ({ machine: builtInLocal, remoteLoginEnabled: true, moshInstalled: false }),
    localAddresses: () => ["100.64.0.7", "my-mac.local"],
    remote: () => null,
  });
  const startSpy = vi.fn(selection => realSession.start(selection));
  const cancelSpy = vi.fn(() => realSession.cancel());
  const qrBridge = {
    thisMacInfo: () => realSession.thisMacInfo(),
    start: startSpy,
    status: (pid: string) => realSession.status(pid),
    cancel: cancelSpy,
  };

  let resolveMosh!: (status: MoshStatus) => void;
  const moshStatus = vi.fn(() => new Promise<MoshStatus>(resolve => { resolveMosh = resolve; }));
  vi.stubGlobal("window", { herdrDesktop: { qrPairing: qrBridge, moshStatus } });

  const view = mount(PairPhoneModal, {
    machines: [
      { id: "this-mac", machine: builtInLocal, isThisMac: true, remoteLoginEnabled: true, moshInstalled: false },
      { id: "mini", machine: miniMachine },
    ],
    onClose: vi.fn(),
  });
  await flush();

  expect(startSpy).toHaveBeenCalledTimes(1);
  expect(cancelSpy).toHaveBeenCalledTimes(0);
  const initialSvg = (elements(view.tree).find(item => item.props.role === "img")!.props.dangerouslySetInnerHTML as { __html: string }).__html;
  const initialKeys = readFileSync(authKeysFile, "latin1");
  expect(initialKeys).toContain("adari-pair-pending:");

  // Resolve a delayed production-shaped Mosh status reply carrying a fresh localAddresses array with Mosh still off.
  resolveMosh({
    installed: false,
    path: null,
    version: null,
    brewAvailable: true,
    installInProgress: true,
    lastError: null,
    localAddresses: ["100.64.0.7", "my-mac.local"],
  });
  await flush();

  expect(startSpy).toHaveBeenCalledTimes(1);
  expect(cancelSpy).toHaveBeenCalledTimes(0);
  const afterReplySvg = (elements(view.tree).find(item => item.props.role === "img")!.props.dangerouslySetInnerHTML as { __html: string }).__html;
  expect(afterReplySvg).toBe(initialSvg);
  expect(readFileSync(authKeysFile, "latin1")).toBe(initialKeys);

  // A follow-up poll returning another fresh localAddresses array and Mosh installed still preserves the QR while Mosh Auto opt-in is off.
  moshStatus.mockResolvedValueOnce({
    installed: true,
    path: "/opt/homebrew/bin/mosh-server",
    version: "1.4.0",
    brewAvailable: true,
    installInProgress: false,
    lastError: null,
    localAddresses: ["100.64.0.7", "my-mac.local"],
  });
  await vi.advanceTimersByTimeAsync(1_500);
  await flush();

  expect(moshStatus).toHaveBeenCalledTimes(2);
  expect(startSpy).toHaveBeenCalledTimes(1);
  expect(cancelSpy).toHaveBeenCalledTimes(0);
  expect(readFileSync(authKeysFile, "latin1")).toBe(initialKeys);

  // A real transport change (opting into Mosh Auto) cancels and regenerates immediately.
  const optIn = elements(view.tree).find(item => item.props["data-pair-mosh-include"] !== undefined)!;
  (optIn.props.onChange as (event: { target: { checked: boolean } }) => void)({ target: { checked: true } });
  expect(cancelSpy).toHaveBeenCalledTimes(1);
  expect(startSpy).toHaveBeenCalledTimes(2);
  await startSpy.mock.results[1]!.value;
  await flush();
  expect(startSpy).toHaveBeenLastCalledWith([
    { id: "this-mac", moshAuto: true },
    { id: "mini", moshAuto: false },
  ]);
  const transportKeys = readFileSync(authKeysFile, "latin1");
  expect(transportKeys).toContain("adari-pair-pending:");
  expect(transportKeys).not.toBe(initialKeys);

  // A real selection change (unchecking Mini) also cancels and regenerates immediately.
  const miniCheckbox = elements(view.tree).find(item => item.props["data-pair-id"] === "mini")!;
  (miniCheckbox.props.onChange as () => void)();
  expect(cancelSpy).toHaveBeenCalledTimes(2);
  expect(startSpy).toHaveBeenCalledTimes(3);
  await startSpy.mock.results[2]!.value;
  await flush();
  expect(startSpy).toHaveBeenLastCalledWith([{ id: "this-mac", moshAuto: true }]);
  const updatedKeys = readFileSync(authKeysFile, "latin1");
  expect(updatedKeys).toContain("adari-pair-pending:");
  expect(updatedKeys).not.toBe(transportKeys);

  await realSession.cancel();
});
