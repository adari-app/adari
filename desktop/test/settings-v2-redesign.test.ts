// Halo v2 Mac Settings redesign: 232 px rail, 680 px column, fixed 248 px right control column,
// 5 sections (General, Machines, Agents, Usage & Quotas, Advanced), live search, instant Saved tick,
// progressive disclosure for multi-profile usage & worktree fan-out, Mosh toggle, PairPhoneModal v2,
// additive settings schema normalization, and hygiene guards.

import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});
vi.mock("electron", () => ({ ipcMain: { handle: () => undefined, on: () => undefined } }));

import type { HostView } from "../src/shared/ipc-contract";
import {
  defaultSettingsPreferences,
  filterSettingsSearch,
  isSettingsSection,
  loadSettingsPreferences,
  normalizeSettingsPreferences,
  resolveSettingsSection,
  saveSettingsPreferences,
  settingsPreferencesStorageKey,
  settingsSections,
  validateWorktreeBranchPrefix,
  validateWorktreeFolderPattern,
} from "../src/shared/settings";
import { defaultUsageDeckPrefs } from "../src/shared/usage-quota";
import { PairPhoneModal } from "../src/renderer/components/PairPhoneModal";
import { HookHost, elements } from "./support/fake-hooks";
import { MemoryStorage } from "./support/manage-page";
import { flush, loadSettings, mountSettings, settingsBridge, sshHost, thisMac } from "./support/settings-page";

const { escapeOwners, keyOwners } = await import("../src/renderer/components/escape-owners");
const { uploadsStore } = await import("../src/renderer/settings/uploads-store");
const { composerSettings } = await import("../src/renderer/components/composer-settings");
await loadSettings();

let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  escapeOwners.reset();
  keyOwners.reset();
  uploadsStore.reset();
  vi.stubGlobal("window", {
    localStorage: storage,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  composerSettings.reset();
  composerSettings.setMac(true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const textOf = (node: unknown): string =>
  elements(node)
    .map((el) => {
      const children = el.props["children"];
      return (Array.isArray(children) ? children : [children])
        .filter((child): child is string | number => typeof child === "string" || typeof child === "number")
        .map(String)
        .join("");
    })
    .filter((chunk) => chunk !== "")
    .join(" ");

describe("shared/settings.ts Halo v2 schema & sanitizer", () => {
  it("exposes the five canonical sections and resolves legacy section aliases safely", () => {
    expect(settingsSections.map((s) => [s.id, s.title])).toEqual([
      ["general", "General"],
      ["machines", "Machines"],
      ["agents", "Agents"],
      ["usage", "Usage & Quotas"],
      ["advanced", "Advanced"],
    ]);
    for (const section of ["general", "machines", "agents", "usage", "advanced", "chat", "uploads", "appearance", "notifications", "updates", "about"]) {
      expect(isSettingsSection(section)).toBe(true);
    }
    expect(isSettingsSection("unknown")).toBe(false);
    expect(resolveSettingsSection("appearance")).toBe("general");
    expect(resolveSettingsSection("notifications")).toBe("general");
    expect(resolveSettingsSection("updates")).toBe("general");
    expect(resolveSettingsSection("chat")).toBe("agents");
    expect(resolveSettingsSection("uploads")).toBe("advanced");
    expect(resolveSettingsSection("about")).toBe("advanced");
  });

  it("normalizes partial, legacy, or malformed preferences without migration breakage", () => {
    expect(normalizeSettingsPreferences(null)).toEqual(defaultSettingsPreferences);
    expect(normalizeSettingsPreferences(["bad"])).toEqual(defaultSettingsPreferences);
    expect(
      normalizeSettingsPreferences({
        worktreeFanoutEnabled: true,
        worktreeFolderPattern: "  ../wt/{repo}  ",
        worktreeBranchPrefix: "team/",
        worktreeMaxLanes: 4,
        worktreeCleanupAfterMerge: false,
        additionalProfilesExpanded: true,
        launcherProfileMode: "auto",
        moshExperimentalEnabled: true,
        interfaceSize: "large",
        highContrast: true,
        copyOnSelect: false,
      }),
    ).toEqual({
      ...defaultSettingsPreferences,
      worktreeFanoutEnabled: true,
      worktreeFolderPattern: "../wt/{repo}",
      worktreeBranchPrefix: "team/",
      worktreeMaxLanes: 4,
      worktreeCleanupAfterMerge: false,
      additionalProfilesExpanded: true,
      launcherProfileMode: "auto",
      moshExperimentalEnabled: true,
      interfaceSize: "large",
      highContrast: true,
      copyOnSelect: false,
    });

    // Rejects invalid shell metacharacters, bad branch prefixes, and invalid lane numbers.
    const sanitized = normalizeSettingsPreferences({
      worktreeFolderPattern: "../wt; rm -rf /",
      worktreeBranchPrefix: "bad prefix..",
      worktreeMaxLanes: 99,
      launcherProfileMode: "invalid",
      interfaceSize: "huge",
    });
    expect(sanitized.worktreeFolderPattern).toBe("../{repo}-worktrees");
    expect(sanitized.worktreeBranchPrefix).toBe("fanout/");
    expect(sanitized.worktreeMaxLanes).toBe(3);
    expect(sanitized.launcherProfileMode).toBe("ask");
    expect(sanitized.interfaceSize).toBe("default");
  });

  it("validates worktree folder pattern and branch prefix and persists via Storage", () => {
    expect(validateWorktreeFolderPattern("../{repo}-worktrees")).toBeNull();
    expect(validateWorktreeFolderPattern("")).not.toBeNull();
    expect(validateWorktreeFolderPattern("../a;b")).not.toBeNull();
    expect(validateWorktreeFolderPattern("../{repo}*")).not.toBeNull();
    expect(validateWorktreeFolderPattern('../"repo"')).not.toBeNull();
    expect(validateWorktreeFolderPattern("../my folder/{repo}")).not.toBeNull();

    expect(validateWorktreeBranchPrefix("fanout/")).toBeNull();
    expect(validateWorktreeBranchPrefix("team/fanout-")).toBeNull();
    expect(validateWorktreeBranchPrefix("bad space/")).not.toBeNull();
    expect(validateWorktreeBranchPrefix("a..b/")).not.toBeNull();
    expect(validateWorktreeBranchPrefix("feat:/")).not.toBeNull();
    expect(validateWorktreeBranchPrefix("a//b/")).not.toBeNull();
    expect(validateWorktreeBranchPrefix(".hidden/")).not.toBeNull();
    expect(validateWorktreeBranchPrefix("team.lock/")).not.toBeNull();

    saveSettingsPreferences(storage, { ...defaultSettingsPreferences, moshExperimentalEnabled: true, worktreeMaxLanes: 4 });
    expect(loadSettingsPreferences(storage)).toMatchObject({ moshExperimentalEnabled: true, worktreeMaxLanes: 4 });

    storage.setItem(settingsPreferencesStorageKey, "{broken json");
    expect(loadSettingsPreferences(storage)).toEqual(defaultSettingsPreferences);
  });

  it("filters the live in-Settings search catalog across sections and row aliases", () => {
    expect(filterSettingsSearch("")).toEqual([]);
    expect(filterSettingsSearch("mosh").map((r) => r.section)).toContain("advanced");
    expect(filterSettingsSearch("worktree").map((r) => r.section)).toContain("advanced");
    expect(filterSettingsSearch("profiles").map((r) => r.section)).toContain("usage");
    expect(filterSettingsSearch("font").map((r) => r.section)).toContain("general");
    expect(filterSettingsSearch("runway").map((r) => r.section)).toContain("usage");
    expect(filterSettingsSearch("branch prefix").map((r) => r.section)).toContain("advanced");
    expect(filterSettingsSearch("worktree folder").map((r) => r.section)).toContain("advanced");
    expect(filterSettingsSearch("uploads").map((r) => r.section)).toContain("advanced");
    expect(filterSettingsSearch("open usage").map((r) => r.section)).toContain("usage");
  });
});

describe("Halo v2 SettingsPage rail, live search, and Saved tick", () => {
  it("renders the 5-section rail, Back to agents, offline rose dot only when offline, and live search", () => {
    const events: unknown[][] = [];
    const { bridge } = settingsBridge();
    const run = mountSettings("general", {
      bridge,
      events,
      hosts: [thisMac, sshHost("studio", "Studio"), sshHost("vps", "VPS", { state: "offline" } as Partial<HostView>)],
    });

    const navButtons = run.all((el) => el.type === "button" && typeof el.props["data-section"] === "string");
    expect(navButtons.map((el) => el.props["data-section"])).toEqual(["general", "machines", "agents", "usage", "advanced"]);
    expect(run.find((el) => el.props["data-rail-offline-dot"] !== undefined)).toBeDefined();
    expect(textOf(run.find((el) => el.props["data-rail-footer"] !== undefined)).replace(/\s+/g, " ")).toContain("Adari 0.1.0");

    // Live search across rows/sections
    const search = run.find((el) => el.props["aria-label"] === "Search settings")!;
    (search.props["onChange"] as (e: { target: { value: string } }) => void)({ target: { value: "mosh" } });
    expect(run.find((el) => el.props["data-settings-search-results"] !== undefined)).toBeDefined();
    const hit = run.find((el) => el.props["data-search-hit"] === "advanced-mosh")!;
    (hit.props["onClick"] as () => void)();
    expect(events).toContainEqual(["onSection", "advanced"]);

    // No offline dot when all machines are online
    run.rerender({ hosts: [thisMac, sshHost("studio", "Studio")] });
    expect(run.find((el) => el.props["data-rail-offline-dot"] !== undefined)).toBeUndefined();
    run.view.unmount();
  });

  it("flashes the fading Saved tick immediately on wired control change and clears after ~1.2 s", () => {
    vi.useFakeTimers();
    const { bridge } = settingsBridge();
    const run = mountSettings("general", { bridge });
    expect(run.find((el) => el.props["data-settings-saved"] === "false")).toBeDefined();

    (run.find((el) => el.props["data-send-with"] === "mod-return")!.props["onClick"] as () => void)();
    expect(run.find((el) => el.props["data-settings-saved"] === "true")).toBeDefined();
    expect(composerSettings.sendPressesReturn()).toBe(false);

    vi.advanceTimersByTime(1300);
    expect(run.find((el) => el.props["data-settings-saved"] === "false")).toBeDefined();
    run.view.unmount();
  });

  it("clears active search when external section changes or an overlay uncovers Settings", () => {
    const { bridge } = settingsBridge();
    const run = mountSettings("general", { bridge });
    const search = () => run.find((el) => el.props["aria-label"] === "Search settings")!;
    (search().props["onChange"] as (e: { target: { value: string } }) => void)({ target: { value: "mosh" } });
    expect(run.find((el) => el.props["data-settings-search-results"] !== undefined)).toBeDefined();

    // External navigation to notifications clears search instead of masking deep link
    run.rerender({ section: "notifications" });
    expect(run.find((el) => el.props["data-settings-search-results"] !== undefined)).toBeUndefined();

    // Same-section Cmd+K flow (covered true -> false) also clears active search
    (search().props["onChange"] as (e: { target: { value: string } }) => void)({ target: { value: "mosh" } });
    expect(run.find((el) => el.props["data-settings-search-results"] !== undefined)).toBeDefined();
    run.rerender({ covered: true });
    run.rerender({ covered: false });
    expect(run.find((el) => el.props["data-settings-search-results"] !== undefined)).toBeUndefined();
    run.view.unmount();
  });

  it("guards Cmd+F against composition, editable inputs, key owners, and open confirmations, and wraps Shift+Tab", () => {
    const listeners: ((event: KeyboardEvent) => void)[] = [];
    let searchFocused = 0;
    vi.stubGlobal("window", {
      localStorage: storage,
      addEventListener: (name: string, fn: (event: KeyboardEvent) => void) => {
        if (name === "keydown") listeners.push(fn);
      },
      removeEventListener: () => undefined,
    });
    const firstBtn = { focus: vi.fn() };
    const lastBtn = { focus: vi.fn() };
    vi.stubGlobal("document", { activeElement: firstBtn });

    const { bridge } = settingsBridge();
    const run = mountSettings("machines", { bridge, hosts: [sshHost("studio", "Studio")] });
    const searchEl = run.find((el) => el.props["aria-label"] === "Search settings")!;
    (searchEl.props["ref"] as { current: unknown }).current = {
      focus: () => {
        searchFocused += 1;
      },
      select: () => undefined,
    };

    const fireKey = (overrides: Record<string, unknown>) => {
      let prevented = false;
      const event = {
        key: "f",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        defaultPrevented: false,
        isComposing: false,
        keyCode: 70,
        target: null,
        preventDefault: () => {
          prevented = true;
        },
        ...overrides,
      } as unknown as KeyboardEvent;
      for (const fn of listeners) fn(event);
      return prevented;
    };

    // Ignored during IME composition
    expect(fireKey({ isComposing: true })).toBe(false);
    expect(searchFocused).toBe(0);

    // Ignored inside an editable input
    expect(fireKey({ target: { tagName: "INPUT" } })).toBe(false);
    expect(searchFocused).toBe(0);

    // Ignored when external key owner is active
    const releaseKey = keyOwners.hold();
    expect(fireKey({})).toBe(false);
    releaseKey();
    keyOwners.reset();

    // Ignored while Remove confirmation is open
    const removeBtn = run.all((el) => el.type === "button" && textOf(el).includes("Remove"))[0]!;
    (removeBtn.props["onClick"] as () => void)();
    expect(fireKey({})).toBe(false);
    expect(searchFocused).toBe(0);

    // Close confirm with Escape, then Cmd+F works normally
    expect(fireKey({ key: "Escape", metaKey: false, keyCode: 27 })).toBe(true);
    expect(fireKey({})).toBe(true);
    expect(searchFocused).toBe(1);

    // Shift+Tab from first focusable element wraps to last focusable element inside Settings overlay
    const rootEl = run.find((el) => el.props["className"] === "settings-page")!;
    (rootEl.props["ref"] as { current: unknown }).current = {
      querySelectorAll: () => [firstBtn, lastBtn],
      contains: () => true,
    };
    expect(fireKey({ key: "Tab", metaKey: false, shiftKey: true, keyCode: 9 })).toBe(true);
    expect(lastBtn.focus).toHaveBeenCalledTimes(1);

    run.view.unmount();
  });
});

describe("Halo v2 sections: General, Machines, Agents, Usage & Quotas, Advanced", () => {
  it("General: Halo Dark theme, Interface size, Contrast, Terminal preview + Reset, Send with, Updates", () => {
    const uiUpdates: unknown[] = [];
    const { bridge } = settingsBridge();
    const run = mountSettings("general", {
      bridge,
      extra: {
        uiPrefs: { scale: 100, contrast: "standard" },
        onUiPrefs: (next: unknown) => uiUpdates.push(next),
      },
    });
    expect(run.find((el) => el.props["data-theme-value"] === "halo-dark")).toBeDefined();
    expect(run.find((el) => el.props["data-terminal-preview"] !== undefined)).toBeDefined();

    // Change interface size to Large and contrast to Higher
    (run.find((el) => el.props["data-ui-size-opt"] === "large")!.props["onClick"] as () => void)();
    (run.find((el) => el.props["data-ui-contrast-opt"] === "high")!.props["onClick"] as () => void)();
    expect(uiUpdates).toEqual([
      { scale: 110, contrast: "standard" },
      { scale: 100, contrast: "high" },
    ]);

    // Switch Send with to Cmd+Return
    (run.find((el) => el.props["data-send-with"] === "mod-return")!.props["onClick"] as () => void)();
    expect(composerSettings.sendPressesReturn()).toBe(false);

    // Unbacked switches and hold-to-insert claims are withheld; accurate note is shown
    expect(run.part("Switch", (p) => p["label"] === "Copy on select")).toBeUndefined();
    expect(run.part("Switch", (p) => p["label"] === "Send presses Return in the agent")).toBeUndefined();
    const words = textOf(run.view.tree);
    expect(words).toContain("Terminal copies automatically on select.");
    expect(words).not.toContain("Hold Send");

    // Legacy 120% scale and Elevated contrast display accurately and remain reachable
    run.rerender({ uiPrefs: { scale: 120, contrast: "elevated" }, onUiPrefs: (next: unknown) => uiUpdates.push(next) });
    expect(run.find((el) => el.props["data-ui-size-opt"] === "120")?.props["aria-pressed"]).toBe(true);
    expect(run.find((el) => el.props["data-ui-size-opt"] === "large")?.props["aria-pressed"]).toBe(false);
    expect(run.find((el) => el.props["data-ui-contrast-opt"] === "elevated")?.props["aria-pressed"]).toBe(true);
    expect(run.find((el) => el.props["data-ui-contrast-opt"] === "standard")?.props["aria-pressed"]).toBe(false);
    run.view.unmount();
  });

  it("Machines: shows Pair iPhone or iPad button opening PairPhoneModal", () => {
    let paired = 0;
    const { bridge } = settingsBridge();
    const run = mountSettings("machines", {
      bridge,
      extra: { onPairPhone: () => (paired += 1) },
    });
    const pairBtn = run.find((el) => el.props["data-settings-pair-phone"] !== undefined)!;
    expect(textOf(pairBtn)).toContain("Pair iPhone or iPad");
    (pairBtn.props["onClick"] as () => void)();
    expect(paired).toBe(1);
    run.view.unmount();
  });

  it("Agents: collapses custom start commands by default, lets Done collapse saved commands, scopes updates by machine, and uses a compact select for >3 machines", async () => {
    const { bridge: base } = settingsBridge();
    const bridge = {
      ...base,
      startCommands: (hostId: string) =>
        Promise.resolve({
          status: { type: "read" as const },
          commands: hostId === "studio" ? { claude: "claude --fast" } : {},
          refused: {},
          updates: {},
        }),
    };
    const hostA = sshHost("studio", "Studio", {
      topology: { workspaces: [], agents: [{ paneID: "p1", workspaceID: "w1", agent: "claude", name: "Claude A" }] },
    } as unknown as Partial<HostView>);
    const hostB = sshHost("mini", "Mini", {
      topology: { workspaces: [], agents: [{ paneID: "p2", workspaceID: "w2", agent: "claude", name: "Claude B" }] },
    } as unknown as Partial<HostView>);
    const run = mountSettings("agents", {
      bridge,
      hosts: [hostA, hostB],
      extra: {
        updateReady: [{ hostId: "mini", paneId: "p2", name: "Claude B", place: "Mini", kind: "claude", workspaceId: "w2" }],
      },
    });
    await flush();

    // Saved custom command on Studio starts expanded, and clicking Done collapses it cleanly
    expect(run.find((el) => el.props["data-start-input"] === "studio/claude")).toBeDefined();
    const toggle = () => run.find((el) => el.props["data-start-commands-toggle"] !== undefined)!;
    (toggle().props["onClick"] as () => void)();
    expect(run.find((el) => el.props["data-start-input"] === "studio/claude")).toBeUndefined();

    // Filter to Studio only: Mini's update mark and Mini's CLI update rows must NOT appear
    const studioBtn = run.all((el) => el.type === "button" && el.props["aria-label"] === "Studio")[0]!;
    (studioBtn.props["onClick"] as () => void)();
    expect(textOf(run.find((el) => el.props["data-update-kind"] === "claude"))).toContain("None now");
    expect(run.find((el) => el.props["data-update-command"] === "mini/codex")).toBeUndefined();
    expect(run.find((el) => el.props["data-update-command"] === "studio/codex")).toBeDefined();

    // Filter to Mini only: Mini's update mark and Open action appear
    const miniBtn = run.all((el) => el.type === "button" && el.props["aria-label"] === "Mini")[0]!;
    (miniBtn.props["onClick"] as () => void)();
    expect(textOf(run.find((el) => el.props["data-update-kind"] === "claude"))).toContain("1 agent");
    expect(run.find((el) => el.props["data-update-command"] === "mini/codex")).toBeDefined();
    expect(run.find((el) => el.props["data-update-command"] === "studio/codex")).toBeUndefined();

    // With 8 machines, switches to compact <select> preserving all full machine names
    const eightHosts = Array.from({ length: 8 }, (_, idx) => sshHost(`prod-${idx}`, `Production server ${idx}`));
    run.rerender({ hosts: eightHosts });
    const hostSelect = run.find((el) => el.props["data-agent-host-select"] !== undefined)!;
    expect(hostSelect).toBeDefined();
    expect(textOf(hostSelect)).toContain("Production server 7");
    run.view.unmount();
  });

  it("Usage & Quotas: Additional profiles & seats is OFF by default and reveals profiles + launcher mode when toggled ON", async () => {
    const savedPatches: unknown[] = [];
    const { bridge: base } = settingsBridge();
    const initialPrefs = defaultUsageDeckPrefs();
    const bridge = {
      ...base,
      usagePrefs: () => Promise.resolve(initialPrefs),
      setUsagePrefs: (patch: Record<string, unknown>) => {
        savedPatches.push(patch);
        return Promise.resolve({ ...initialPrefs, ...patch });
      },
      usageSnapshot: () =>
        Promise.resolve({
          checkedAt: "2026-12-13T10:00:00Z",
          providers: [],
          discoveredProfiles: [
            {
              id: "disc-1",
              provider: "codex",
              label: "work",
              configDir: "~/agent-profiles/codex-work",
              hostId: "studio",
              hostLabel: "Studio",
              kind: "folder",
            },
          ],
        }),
    };
    const run = mountSettings("usage", { bridge });
    await flush();

    // Collapsed by default
    const profilesSwitch = () => run.part("Switch", (p) => p["label"] === "Additional profiles & seats")!;
    expect(profilesSwitch().props["on"]).toBe(false);
    expect(run.find((el) => el.props["data-usage-profiles-body"] !== undefined)).toBeUndefined();
    expect(textOf(run.find((el) => el.props["data-usage-profiles-row"] !== undefined))).toContain(
      "Off. One account per provider. Turn on if you use more than one sign-in for the same agent.",
    );

    // Toggle Hide emails & Auto-refresh cadence
    const hideEmails = run.part("Switch", (p) => p["label"] === "Hide emails")!;
    (hideEmails.props["onChange"] as (on: boolean) => void)(false);
    const cadence = run.find((el) => el.props["data-usage-refresh-select"] !== undefined)!;
    (cadence.props["onChange"] as (e: { target: { value: string } }) => void)({ target: { value: "30" } });
    expect(savedPatches).toContainEqual({ hideEmails: false });
    expect(savedPatches).toContainEqual({ autoRefreshMinutes: 30 });

    // Toggle Additional profiles & seats ON
    (profilesSwitch().props["onChange"] as (on: boolean) => void)(true);
    expect(run.find((el) => el.props["data-usage-profiles-body"] !== undefined)).toBeDefined();
    expect(run.find((el) => el.props["data-usage-discovered-callout"] !== undefined)).toBeDefined();
    expect(textOf(run.find((el) => el.props["data-usage-profiles-body"] !== undefined))).toContain("default sign-in");

    // Open Add profile folder form and verify generic placeholder + Escape closes from label field
    (run.find((el) => el.props["data-usage-add-profile"] !== undefined)!.props["onClick"] as () => void)();
    const dirInput = run.find((el) => el.props["aria-label"] === "Profile folder")!;
    expect(dirInput.props["placeholder"]).toBe("~/agent-profiles/claude-work");
    const addForm = run.find((el) => el.props["data-usage-add-profile-form"] !== undefined)!;
    let formStopped = false;
    (addForm.props["onKeyDown"] as (e: unknown) => void)({
      key: "Escape",
      nativeEvent: { isComposing: false },
      preventDefault: () => undefined,
      stopPropagation: () => {
        formStopped = true;
      },
    });
    expect(formStopped).toBe(true);
    expect(run.find((el) => el.props["data-usage-add-profile-form"] !== undefined)).toBeUndefined();

    // Switch Launcher profile mode to Auto
    (run.find((el) => el.props["data-launcher-profile-mode"] === "auto")!.props["onClick"] as () => void)();
    expect(loadSettingsPreferences(storage).launcherProfileMode).toBe("auto");
    run.view.unmount();
  });

  it("Usage & Quotas: prevents stale overwrite across UsageModal, redacts email paths/labels, renders Cursor/Grok, disambiguates work vs work2, and preserves custom refresh cadence", async () => {
    const profileA = { id: "claude:a", provider: "claude" as const, label: "dev@example.test", hostId: "studio", configDir: "~/dev@example.test" };
    const profileB = { id: "claude:work2", provider: "claude" as const, label: "work2", hostId: "studio", configDir: "~/agent-profiles/claude-work2" };
    const profileWork = { id: "claude:work", provider: "claude" as const, label: "work", hostId: "studio", configDir: "~/agent-profiles/claude-work" };
    const profileCursor = { id: "cursor:team", provider: "cursor" as const, label: "team", hostId: "mini", configDir: "~/agent-profiles/cursor-team" };
    const profileGrok = { id: "grok:alt", provider: "grok" as const, label: "alt", hostId: "mini", configDir: "~/agent-profiles/grok-alt" };

    let storePrefs = {
      ...defaultUsageDeckPrefs(),
      hideEmails: true,
      autoRefreshMinutes: 17,
      extraProfiles: [profileA, profileB, profileWork, profileCursor, profileGrok],
    };
    let failNextSave = false;
    const { bridge: base } = settingsBridge();
    const bridge = {
      ...base,
      usagePrefs: () => Promise.resolve(storePrefs),
      setUsagePrefs: (patch: Record<string, unknown>) => {
        if (failNextSave) {
          failNextSave = false;
          return Promise.reject(new Error("disk error"));
        }
        storePrefs = { ...storePrefs, ...patch };
        return Promise.resolve(storePrefs);
      },
      usageSnapshot: () =>
        Promise.resolve({
          checkedAt: "2026-12-13T10:00:00Z",
          providers: [
            {
              id: "studio:claude:claude:work2",
              provider: "claude" as const,
              label: "work2",
              hostId: "studio",
              profileKey: "claude:work2",
              checkedAt: "2026-12-13T10:00:00Z",
              status: "ok" as const,
              windows: [{ id: "5h", label: "5h", windowKind: "5h" as const, remainingPercent: 12, usedPercent: 88 }],
            },
            {
              id: "studio:claude:claude:work",
              provider: "claude" as const,
              label: "work",
              hostId: "studio",
              profileKey: "claude:work",
              checkedAt: "2026-12-13T10:00:00Z",
              status: "ok" as const,
              windows: [{ id: "5h", label: "5h", windowKind: "5h" as const, remainingPercent: 88, usedPercent: 12 }],
            },
          ],
          discoveredProfiles: [
            // Same configDir as profileWork on studio, but on mini: must NOT be hidden!
            {
              id: "disc-mini",
              provider: "claude" as const,
              label: "work",
              configDir: "~/agent-profiles/claude-work",
              hostId: "mini",
              hostLabel: "Mini",
              kind: "folder" as const,
            },
          ],
        }),
    };

    const run = mountSettings("usage", {
      bridge,
      hosts: [sshHost("studio", "Studio"), sshHost("mini", "Mini")],
    });
    await flush();

    // Custom 17-minute refresh cadence renders accurately (never Manual only)
    const refreshSelect = run.find((el) => el.props["data-usage-refresh-select"] !== undefined)!;
    expect(refreshSelect.props["value"]).toBe("17");
    expect(textOf(refreshSelect)).toContain("17 minutes (custom)");

    // Hide emails masks ~/dev@example.test path, label, and Remove button aria-label
    const profileARow = run.find((el) => el.props["data-usage-extra-profile"] === "claude:a")!;
    const profileAText = textOf(profileARow);
    expect(profileAText).toContain("hidden path");
    expect(profileAText).not.toContain("dev@example.test");
    const removeABtn = run.find((el) => el.props["data-usage-remove-profile"] === "claude:a")!;
    expect(String(removeABtn.props["aria-label"])).not.toContain("dev@example.test");

    // Cursor & Grok are rendered from canonical usageAccountProviderKinds
    expect(run.find((el) => el.props["data-usage-provider-profiles"] === "cursor")).toBeDefined();
    expect(run.find((el) => el.props["data-usage-provider-profiles"] === "grok")).toBeDefined();
    expect(run.find((el) => el.props["data-usage-extra-profile"] === "cursor:team")).toBeDefined();
    expect(run.find((el) => el.props["data-usage-extra-profile"] === "grok:alt")).toBeDefined();

    // Exact quota disambiguation: Default is Unknown (not 12%), work2 is 12%, work is 88%
    expect(textOf(run.find((el) => el.props["data-usage-default-profile"] === "claude")!)).toContain("Unknown");
    expect(textOf(run.find((el) => el.props["data-usage-extra-profile"] === "claude:work2")!)).toContain("12%");
    expect(textOf(run.find((el) => el.props["data-usage-extra-profile"] === "claude:work")!)).toContain("88%");

    // Host-scoped discovery: Mini's ~/agent-profiles/claude-work is still shown and clearly named
    const callout = run.find((el) => el.props["data-usage-discovered-callout"] !== undefined)!;
    expect(textOf(callout)).toContain("Mini");
    expect(textOf(callout)).toContain("hidden path");

    // Simulate UsageModal opening (covered=true), removing profile A externally, then closing (covered=false)
    run.rerender({ covered: true });
    storePrefs = { ...storePrefs, extraProfiles: storePrefs.extraProfiles.filter((item) => item.id !== "claude:a") };
    run.rerender({ covered: false });
    await flush();
    expect(run.find((el) => el.props["data-usage-extra-profile"] === "claude:a")).toBeUndefined();

    // Now simulate an external removal of cursor:team right before removing claude:work2 in Settings -> cursor:team must NOT be resurrected
    storePrefs = { ...storePrefs, extraProfiles: storePrefs.extraProfiles.filter((item) => item.id !== "cursor:team") };
    const removeWork2 = run.find((el) => el.props["data-usage-remove-profile"] === "claude:work2")!;
    (removeWork2.props["onClick"] as () => void)();
    await flush();
    expect(storePrefs.extraProfiles.map((p) => p.id)).toEqual(["claude:work", "grok:alt"]);

    // Rejected async write reverts switch state and does NOT flash Saved
    failNextSave = true;
    const hideSwitch = () => run.part("Switch", (p) => p["label"] === "Hide emails")!;
    (hideSwitch().props["onChange"] as (on: boolean) => void)(false);
    await flush();
    expect(hideSwitch().props["on"]).toBe(true);
    run.view.unmount();
  });

  it("Advanced: Worktree fan-out is OFF by default, reveals sub-settings with validation when ON, and persists Mosh toggle", () => {
    const { bridge } = settingsBridge();
    const run = mountSettings("advanced", { bridge });

    const fanoutSwitch = () => run.part("Switch", (p) => p["label"] === "Worktree fan-out")!;
    expect(fanoutSwitch().props["on"]).toBe(false);
    expect(run.find((el) => el.props["data-worktree-folder-input"] !== undefined)).toBeUndefined();

    // Toggle Worktree fan-out ON
    (fanoutSwitch().props["onChange"] as (on: boolean) => void)(true);
    expect(loadSettingsPreferences(storage).worktreeFanoutEnabled).toBe(true);
    const folderInput = () => run.find((el) => el.props["data-worktree-folder-input"] !== undefined)!;
    const prefixInput = () => run.find((el) => el.props["data-worktree-prefix-input"] !== undefined)!;
    expect(folderInput().props["value"]).toBe("../{repo}-worktrees");
    expect(prefixInput().props["value"]).toBe("fanout/");

    // Invalid worktree pattern shows inline error and does not save
    (folderInput().props["onChange"] as (e: { target: { value: string } }) => void)({ target: { value: "../bad;cmd" } });
    expect(folderInput().props["aria-invalid"]).toBe(true);
    (folderInput().props["onBlur"] as () => void)();
    expect(loadSettingsPreferences(storage).worktreeFolderPattern).toBe("../{repo}-worktrees");

    // Escape reverts the invalid draft (consuming Escape), then a clean Escape propagates to close Settings
    let dirtyStopped = false;
    (folderInput().props["onKeyDown"] as (e: unknown) => void)({
      key: "Escape",
      nativeEvent: { isComposing: false },
      preventDefault: () => undefined,
      stopPropagation: () => {
        dirtyStopped = true;
      },
    });
    expect(dirtyStopped).toBe(true);
    expect(folderInput().props["value"]).toBe("../{repo}-worktrees");

    let cleanStopped = false;
    (folderInput().props["onKeyDown"] as (e: unknown) => void)({
      key: "Escape",
      nativeEvent: { isComposing: false },
      preventDefault: () => undefined,
      stopPropagation: () => {
        cleanStopped = true;
      },
    });
    expect(cleanStopped).toBe(false);

    // Change lanes to 4 and cleanup to Keep
    (run.find((el) => el.props["data-worktree-lanes"] === "4")!.props["onClick"] as () => void)();
    (run.find((el) => el.props["data-worktree-cleanup-select"] !== undefined)!.props["onChange"] as (e: { target: { value: string } }) => void)({
      target: { value: "keep" },
    });
    expect(loadSettingsPreferences(storage)).toMatchObject({ worktreeMaxLanes: 4, worktreeCleanupAfterMerge: false });

    // Mosh experimental toggle
    const moshSwitch = run.part("Switch", (p) => p["label"] === "Mosh for terminals")!;
    expect(moshSwitch.props["on"]).toBe(false);
    (moshSwitch.props["onChange"] as (on: boolean) => void)(true);
    expect(loadSettingsPreferences(storage).moshExperimentalEnabled).toBe(true);
    run.view.unmount();
  });
});

describe("PairPhoneModal v2 layout & hygiene guards", () => {
  it("renders Halo v2 dialog with 3 numbered steps and privacy footer", () => {
    const view = new HookHost<object>(PairPhoneModal as (props: object) => unknown, {
      machines: [{ id: "studio", machine: { label: "Mac Studio", host: "studio.local", user: "dev", backend: "herdr" } }],
      appStoreUrl: "https://adari.ai/ios",
      onClose: () => undefined,
    });
    view.render();
    const words = textOf(view.tree);
    expect(elements(view.tree).some((el) => typeof el.props["className"] === "string" && el.props["className"].includes("pair-dlg"))).toBe(true);
    expect(words).toContain("Pair iPhone or iPad");
    expect(words).toContain("Open Adari on your iPhone or iPad.");
    expect(words).toContain("Open Settings > Add a Mac -> Scan QR Code from Mac (or scan with Camera).");
    expect(words).toContain("Point it here. The machines below appear on the phone.");
    expect(words).toContain("Machines in this code");
    expect(words).toContain("Names and addresses only. No passwords or keys.");
    view.unmount();
  });

  it("enforces zero em dashes, zero personal paths, and zero external-product references across owned source files, plus 232 px / 248 px CSS geometry", () => {
    const root = path.resolve(__dirname, "..");
    const ownedSourceFiles = [
      "src/shared/settings.ts",
      "src/renderer/settings/SettingsPage.tsx",
      "src/renderer/styles/settings.css",
      "src/renderer/components/PairPhoneModal.tsx",
    ];
    const disallowedProductPattern = new RegExp(["T", "3", "\\s*Code"].join(""), "i");
    for (const rel of ownedSourceFiles) {
      const content = readFileSync(path.join(root, rel), "utf8");
      expect(content, `${rel} must not contain em dashes`).not.toContain("\u2014");
      expect(content, `${rel} must not mention disallowed external product names`).not.toMatch(disallowedProductPattern);
      expect(content, `${rel} must not contain personal paths`).not.toMatch(/\.claude-seats|\/Users\/|\/Volumes\/Work/i);
    }
    const css = readFileSync(path.join(root, "src/renderer/styles/settings.css"), "utf8");
    expect(css).toContain("width: 232px;");
    expect(css).toContain("grid-template-columns: minmax(0, 1fr) 248px;");
    expect(css).toContain("var(--s1, #0A0A0C)");
    expect(css).toContain("var(--l2, rgba(255, 255, 255, 0.11))");
    expect(css).toContain(".app.settings-open > .sb");
  });
});
