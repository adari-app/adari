import { afterEach, expect, it, vi } from "vitest";

import { decodePairing, type PairingMachine } from "../src/shared/qr-pairing";
import { elements, HookHost } from "./support/fake-hooks";
import { one, page, text } from "./support/manage-page";
import { loadSettings, mountSettings, settingsBridge, sshHost, thisMac } from "./support/settings-page";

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
  const machineCheckboxes = () =>
    elements(view.tree).filter(
      item => item.type === "input" && item.props.type === "checkbox" && item.props["data-pair-mosh-include"] === undefined,
    );
  // Select the second and third machines as well (first is selected by default).
  (machineCheckboxes()[1]!.props.onChange as () => void)();
  (machineCheckboxes()[2]!.props.onChange as () => void)();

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
