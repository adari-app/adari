import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});
vi.mock("electron", () => ({ ipcMain: { handle: () => undefined, on: () => undefined } }));

import type { MoshStatus } from "../src/shared/ipc-contract";
import { decodePairing, type PairingMachine } from "../src/shared/qr-pairing";
import {
  classifyExecFileError,
  collectLocalPairingAddresses,
  createMoshInstallService,
  MOSH_INSTALL_TIMEOUT_MS,
  moshSearchDirectories,
  parseMoshServerVersion,
  sanitizeErrorSummary,
  type MoshCommandResult,
  type MoshCommandRunner,
} from "../src/main/mosh-install";
import { PairPhoneModal } from "../src/renderer/components/PairPhoneModal";
import { MOSH_INSTALL_POLL_MS } from "../src/renderer/components/use-mosh-status";
import { qrSvg } from "../src/shared/qr-svg";
import { HookHost, elements } from "./support/fake-hooks";
import { text } from "./support/manage-page";
import { appInfo, flush, loadSettings, mountSettings, settingsBridge } from "./support/settings-page";

await loadSettings();

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("mosh-install", () => {
  it("parses mosh-server --version output from stdout or stderr", () => {
    expect(parseMoshServerVersion("mosh-server (mosh 1.4.0) [build mosh-1.4.0]\nCopyright 2012\n")).toBe("1.4.0");
    expect(parseMoshServerVersion("", "mosh-server (mosh 1.3.2)\n")).toBe("1.3.2");
    expect(parseMoshServerVersion("mosh-server 1.4.1-rc1")).toBe("1.4.1-rc1");
    expect(parseMoshServerVersion("")).toBeNull();
    expect(parseMoshServerVersion("unexpected text without version")).toBeNull();
  });

  it("checks standard macOS search directories in priority order", () => {
    expect(moshSearchDirectories("/tmp/fake-home")).toEqual([
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/tmp/fake-home/.local/bin",
      "/usr/bin",
      "/bin",
    ]);
  });

  it("detects installed mosh-server with version and Homebrew availability", async () => {
    const bins = new Set(["/opt/homebrew/bin/mosh-server", "/opt/homebrew/bin/brew"]);
    const runner = vi.fn<MoshCommandRunner>(async () => ({
      stdout: "mosh-server (mosh 1.4.0) [build mosh-1.4.0]\n",
      stderr: "",
      exitCode: 0,
    }));

    const service = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async (candidate) => bins.has(candidate),
      runner,
    });

    const status = await service.detectMoshStatus();
    expect(status).toEqual({
      installed: true,
      path: "/opt/homebrew/bin/mosh-server",
      version: "1.4.0",
      brewAvailable: true,
      installInProgress: false,
      lastError: null,
    });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith(
      "/opt/homebrew/bin/mosh-server",
      ["--version"],
      expect.objectContaining({ timeoutMs: 5_000 }),
    );
  });

  it("detects missing mosh-server with brew available without running brew", async () => {
    const bins = new Set(["/usr/local/bin/brew"]);
    const runner = vi.fn<MoshCommandRunner>();

    const service = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async (candidate) => bins.has(candidate),
      runner,
    });

    const status = await service.detectMoshStatus();
    expect(status).toEqual({
      installed: false,
      path: null,
      version: null,
      brewAvailable: true,
      installInProgress: false,
      lastError: null,
    });
    expect(runner).not.toHaveBeenCalled();
  });

  it("detects missing mosh-server without brew", async () => {
    const runner = vi.fn<MoshCommandRunner>();
    const service = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async () => false,
      runner,
    });

    const status = await service.detectMoshStatus();
    expect(status).toEqual({
      installed: false,
      path: null,
      version: null,
      brewAvailable: false,
      installInProgress: false,
      lastError: null,
    });
    expect(runner).not.toHaveBeenCalled();
  });

  it("runs brew install mosh via direct binary args, guards concurrent calls, and re-detects on completion", async () => {
    const bins = new Set(["/opt/homebrew/bin/brew"]);
    const installGate = deferred<MoshCommandResult>();
    const runner = vi.fn<MoshCommandRunner>(async (file, args) => {
      if (file === "/opt/homebrew/bin/brew" && args[0] === "install") {
        const result = await installGate.promise;
        bins.add("/opt/homebrew/bin/mosh-server");
        return result;
      }
      if (file === "/opt/homebrew/bin/mosh-server" && args[0] === "--version") {
        return { stdout: "mosh-server (mosh 1.4.0)\n", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${file} ${args.join(" ")}`);
    });

    const service = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async (candidate) => bins.has(candidate),
      runner,
    });

    const first = service.installMoshViaHomebrew();
    const second = service.installMoshViaHomebrew();

    // Status during in-flight install reports installInProgress: true.
    const during = await service.detectMoshStatus();
    expect(during.installInProgress).toBe(true);
    expect(during.installed).toBe(false);

    installGate.resolve({ stdout: "==> Pouring mosh--1.4.0.arm64_sonoma.bottle.tar.gz\n", stderr: "", exitCode: 0 });
    const [resultA, resultB] = await Promise.all([first, second]);

    const expected = {
      installed: true,
      path: "/opt/homebrew/bin/mosh-server",
      version: "1.4.0",
      brewAvailable: true,
      installInProgress: false,
      lastError: null,
    };
    expect(resultA).toEqual(expected);
    expect(resultB).toEqual(expected);

    // Concurrent clicks coalesced into a single brew invocation with exact execFile args and 180s timeout.
    const brewCalls = runner.mock.calls.filter(([file]) => file === "/opt/homebrew/bin/brew");
    expect(brewCalls).toHaveLength(1);
    expect(brewCalls[0]?.[1]).toEqual(["install", "mosh"]);
    expect(brewCalls[0]?.[2]?.timeoutMs).toBe(MOSH_INSTALL_TIMEOUT_MS);

    // Follow-up status check shows installInProgress cleared and mosh installed.
    expect(await service.detectMoshStatus()).toEqual(expected);
  });

  it("returns a clean error summary when brew fails or times out", async () => {
    const bins = new Set(["/opt/homebrew/bin/brew"]);
    const runner = vi.fn<MoshCommandRunner>(async () => ({
      stdout: "",
      stderr: "\u001b[31mError: No available formula with the name \"mosh\".\u001b[0m\n",
      exitCode: 1,
    }));

    const service = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async (candidate) => bins.has(candidate),
      runner,
    });

    const failed = await service.installMoshViaHomebrew();
    expect(failed.installed).toBe(false);
    expect(failed.installInProgress).toBe(false);
    expect(failed.brewAvailable).toBe(true);
    expect(failed.lastError).toBe('Error: No available formula with the name "mosh".');

    // Timeout case
    runner.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1, timedOut: true });
    const timedOut = await service.installMoshViaHomebrew();
    expect(timedOut.installed).toBe(false);
    expect(timedOut.installInProgress).toBe(false);
    expect(timedOut.lastError).toContain("timed out");

    // Max-buffer kill is distinguished from a 180s timeout.
    runner.mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1, timedOut: false, maxBufferExceeded: true });
    const maxBuf = await service.installMoshViaHomebrew();
    expect(maxBuf.installed).toBe(false);
    expect(maxBuf.lastError).toContain("too much output");
    expect(maxBuf.lastError).not.toContain("timed out");

    // classifyExecFileError separates ERR_CHILD_PROCESS_STDIO_MAXBUFFER (with killed: true) from SIGKILL timeout.
    const classifiedMaxBuf = classifyExecFileError(
      Object.assign(new Error("stdout maxBuffer length exceeded"), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        killed: true,
        signal: "SIGKILL",
      }),
      "",
      "",
    );
    expect(classifiedMaxBuf.maxBufferExceeded).toBe(true);
    expect(classifiedMaxBuf.timedOut).toBe(false);

    const classifiedTimeout = classifyExecFileError(
      Object.assign(new Error("Command timed out"), { killed: true, signal: "SIGKILL" }),
      "",
      "",
    );
    expect(classifiedTimeout.maxBufferExceeded).toBe(false);
    expect(classifiedTimeout.timedOut).toBe(true);
  });

  it("strips VT sequences, U+009B C1 CSI, and remaining C0/C1 control characters before truncation", () => {
    const dirty = `\u001b]0;window-title\u0007\u009b31mError: broken\u0007\u009b\u0085${"x".repeat(230)}\u009b0m`;
    const summary = sanitizeErrorSummary(dirty);
    expect(summary).toMatch(/^Error: brokenx+\.\.\.$/);
    expect(summary.length).toBeLessThanOrEqual(200);
    expect(/\p{Cc}/u.test(summary)).toBe(false);
  });

  it("does not advertise Mosh ready when mosh-server --version fails, crashes, or times out, while allowing unfamiliar clean output", async () => {
    const bins = new Set(["/opt/homebrew/bin/mosh-server", "/opt/homebrew/bin/brew"]);

    // Non-zero exit code -> not ready, actionable error.
    const crashService = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async (candidate) => bins.has(candidate),
      runner: async () => ({ stdout: "", stderr: "dyld: Library not loaded", exitCode: 134 }),
    });
    const crashed = await crashService.detectMoshStatus();
    expect(crashed.installed).toBe(false);
    expect(crashed.version).toBeNull();
    expect(crashed.lastError).toContain("failed to run");
    expect(crashed.lastError).toContain("dyld: Library not loaded");

    // Version check timeout -> not ready, actionable error.
    const hangService = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async (candidate) => bins.has(candidate),
      runner: async () => ({ stdout: "", stderr: "", exitCode: 1, timedOut: true }),
    });
    const hung = await hangService.detectMoshStatus();
    expect(hung.installed).toBe(false);
    expect(hung.lastError).toContain("timed out");

    // Runner throws spawn error -> not ready, actionable error.
    const throwService = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async (candidate) => bins.has(candidate),
      runner: async () => {
        throw new Error("spawn ENOEXEC");
      },
    });
    const thrown = await throwService.detectMoshStatus();
    expect(thrown.installed).toBe(false);
    expect(thrown.lastError).toContain("ENOEXEC");

    // Clean exit 0 with unfamiliar version string -> still ready, version null, no error.
    const unfamiliarService = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async (candidate) => bins.has(candidate),
      runner: async () => ({ stdout: "custom mosh build\n", stderr: "", exitCode: 0 }),
    });
    const unfamiliar = await unfamiliarService.detectMoshStatus();
    expect(unfamiliar.installed).toBe(true);
    expect(unfamiliar.version).toBeNull();
    expect(unfamiliar.lastError).toBeNull();
  });

  it("collects non-internal, non-link-local pairing addresses and hostname for This Mac", () => {
    const addresses = collectLocalPairingAddresses({
      hostname: "Studio-Mini.local.",
      interfaces: {
        lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
        en0: [
          { address: "192.168.1.42", netmask: "255.255.255.0", family: "IPv4", mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.1.42/24" },
          { address: "169.254.10.20", netmask: "255.255.0.0", family: "IPv4", mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "169.254.10.20/16" },
          { address: "fe80::1%en0", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "aa:bb:cc:dd:ee:ff", internal: false, scopeid: 4, cidr: "fe80::1/64" },
        ],
        utun4: [
          { address: "100.64.0.12", netmask: "255.255.255.255", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "100.64.0.12/32" },
          { address: "fd7a:115c:a1e0::12", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "00:00:00:00:00:00", internal: false, scopeid: 0, cidr: "fd7a:115c:a1e0::12/128" },
        ],
      },
    });
    expect(addresses).toEqual(["100.64.0.12", "192.168.1.42", "fd7a:115c:a1e0::12", "studio-mini.local"]);
  });

  it("fails cleanly without running brew when Homebrew is missing or on non-macOS", async () => {
    const runner = vi.fn<MoshCommandRunner>();
    const noBrew = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async () => false,
      runner,
    });
    const missingBrewResult = await noBrew.installMoshViaHomebrew();
    expect(missingBrewResult.installed).toBe(false);
    expect(missingBrewResult.brewAvailable).toBe(false);
    expect(missingBrewResult.installInProgress).toBe(false);
    expect(missingBrewResult.lastError).toContain("Homebrew is not installed");
    expect(runner).not.toHaveBeenCalled();

    const linux = createMoshInstallService({
      platform: "linux",
      homeDir: "/tmp/home",
      isExecutable: async (candidate) => candidate === "/opt/homebrew/bin/brew",
      runner,
    });
    const linuxResult = await linux.installMoshViaHomebrew();
    expect(linuxResult.installed).toBe(false);
    expect(linuxResult.lastError).toContain("macOS");
    expect(runner).not.toHaveBeenCalled();
  });

  it("PairPhoneModal keeps legacy-compatible QR by default after install and includes moshAuto only when opted in for This Mac", async () => {
    const installGate = deferred<MoshStatus>();
    const copyText = vi.fn();
    const moshStatus = vi.fn(async (): Promise<MoshStatus> => ({
      installed: false,
      path: null,
      version: null,
      brewAvailable: true,
      installInProgress: false,
      lastError: null,
    }));
    const installMosh = vi.fn(() => installGate.promise);

    vi.stubGlobal("window", {
      herdrDesktop: { copyText, moshStatus, installMosh },
    });

    const machine: PairingMachine = { label: "Mini", host: "mini.local", user: "dev", backend: "auto" };
    const view = new HookHost<object>(PairPhoneModal as (props: object) => unknown, {
      machines: [{ id: "mini", machine, isThisMac: true }],
      onClose: () => undefined,
    });
    view.render();
    await flush();

    expect(moshStatus).toHaveBeenCalledTimes(1);
    expect(text(view.tree)).toContain("Mobile roaming (Mosh) not installed on This Mac");

    // Before install, copied QR omits terminalTransport.
    const copyBefore = elements(view.tree).find((el) => el.type === "button" && text(el) === "Copy pairing link");
    expect(copyBefore).toBeDefined();
    (copyBefore!.props["onClick"] as () => void)();
    expect(decodePairing(copyText.mock.calls[0]![0] as string)).toEqual({ v: 1, machines: [machine] });

    // Clicking Install via Homebrew shows Installing... while in flight.
    const installBtn = elements(view.tree).find((el) => el.props["data-pair-mosh-install"] !== undefined);
    expect(installBtn).toBeDefined();
    (installBtn!.props["onClick"] as () => void)();
    expect(installMosh).toHaveBeenCalledTimes(1);
    expect(text(view.tree)).toContain("Installing...");

    // Completing install updates UI to Mosh ready on This Mac; QR stays legacy v1 compatible until user opts in.
    installGate.resolve({
      installed: true,
      path: "/opt/homebrew/bin/mosh-server",
      version: "1.4.0",
      brewAvailable: true,
      installInProgress: false,
      lastError: null,
    });
    await flush();

    expect(text(view.tree)).toContain("Mosh ready on This Mac (1.4.0)");
    const copyCompatible = elements(view.tree).find((el) => el.type === "button" && text(el) === "Copy pairing link");
    (copyCompatible!.props["onClick"] as () => void)();
    const compatibleUri = copyText.mock.calls[1]![0] as string;
    expect(decodePairing(compatibleUri)).toEqual({ v: 1, machines: [machine] });
    const compatibleRaw = JSON.parse(
      Buffer.from(compatibleUri.slice("adari://pair?v=1&p=".length), "base64url").toString("utf8"),
    ) as { machines: Record<string, unknown>[] };
    expect(Object.keys(compatibleRaw.machines[0]!).sort()).toEqual(["backend", "host", "label", "user"]);

    // Opting in via the checkbox updates both the rendered QR SVG and Copy pairing link to the exact same moshAuto URI.
    const optInCheckbox = elements(view.tree).find((el) => el.props["data-pair-mosh-include"] !== undefined);
    expect(optInCheckbox).toBeDefined();
    expect(optInCheckbox!.props["checked"]).toBe(false);
    (optInCheckbox!.props["onChange"] as (event: { target: { checked: boolean } }) => void)({ target: { checked: true } });

    const copyOptIn = elements(view.tree).find((el) => el.type === "button" && text(el) === "Copy pairing link");
    (copyOptIn!.props["onClick"] as () => void)();
    const optInUri = copyText.mock.calls[2]![0] as string;
    expect(decodePairing(optInUri)).toEqual({
      v: 1,
      machines: [{ ...machine, terminalTransport: "moshAuto" }],
    });
    const qrImg = elements(view.tree).find((el) => el.props["role"] === "img");
    expect((qrImg!.props["dangerouslySetInnerHTML"] as { __html: string }).__html).toBe(qrSvg(optInUri));

    view.unmount();
  });

  it("settles reopened PairPhoneModal and cross-view SettingsPage via 1,500 ms read-only polling on both success and failure", async () => {
    vi.useFakeTimers();

    // --- Scenario A: Pair -> close -> reopen -> settles on success ---
    const binsSuccess = new Set(["/opt/homebrew/bin/brew"]);
    const successGate = deferred<MoshCommandResult>();
    const successService = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async (candidate) => binsSuccess.has(candidate),
      runner: async (file) => {
        if (file === "/opt/homebrew/bin/brew") {
          const res = await successGate.promise;
          binsSuccess.add("/opt/homebrew/bin/mosh-server");
          return res;
        }
        return { stdout: "mosh-server (mosh 1.4.0)\n", stderr: "", exitCode: 0 };
      },
    });
    const statusSpyA = vi.fn(() => successService.detectMoshStatus());
    const installSpyA = vi.fn(() => successService.installMoshViaHomebrew());
    vi.stubGlobal("window", {
      herdrDesktop: { copyText: vi.fn(), moshStatus: statusSpyA, installMosh: installSpyA },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });

    const machine: PairingMachine = { label: "Mini", host: "mini.local", user: "dev", backend: "auto" };
    const firstModal = new HookHost<object>(PairPhoneModal as (props: object) => unknown, {
      machines: [{ id: "mini", machine, isThisMac: true }],
      onClose: () => undefined,
    });
    firstModal.render();
    await flush();

    // Start install, then close the modal before Homebrew finishes.
    const installBtnA = elements(firstModal.tree).find((el) => el.props["data-pair-mosh-install"] !== undefined);
    (installBtnA!.props["onClick"] as () => void)();
    expect(installSpyA).toHaveBeenCalledTimes(1);
    firstModal.unmount();

    // Reopen PairPhoneModal while install is still in progress.
    const reopenedModal = new HookHost<object>(PairPhoneModal as (props: object) => unknown, {
      machines: [{ id: "mini", machine, isThisMac: true }],
      onClose: () => undefined,
    });
    reopenedModal.render();
    await flush();
    expect(text(reopenedModal.tree)).toContain("Installing...");
    // Must NEVER call installMosh merely to observe an in-flight install.
    expect(installSpyA).toHaveBeenCalledTimes(1);

    // One poll tick while still running stays on Installing...
    const statusCallsBeforePoll = statusSpyA.mock.calls.length;
    await vi.advanceTimersByTimeAsync(MOSH_INSTALL_POLL_MS);
    await flush();
    expect(statusSpyA.mock.calls.length).toBeGreaterThan(statusCallsBeforePoll);
    expect(text(reopenedModal.tree)).toContain("Installing...");
    expect(installSpyA).toHaveBeenCalledTimes(1);

    // Complete Homebrew install; next poll settles reopened modal cleanly.
    successGate.resolve({ stdout: "ok\n", stderr: "", exitCode: 0 });
    await flush();
    await vi.advanceTimersByTimeAsync(MOSH_INSTALL_POLL_MS);
    await flush();
    expect(text(reopenedModal.tree)).toContain("Mosh ready on This Mac (1.4.0)");

    // Polling stops after settlement.
    const callsAfterSettle = statusSpyA.mock.calls.length;
    await vi.advanceTimersByTimeAsync(MOSH_INSTALL_POLL_MS * 3);
    await flush();
    expect(statusSpyA.mock.calls.length).toBe(callsAfterSettle);
    reopenedModal.unmount();

    // --- Scenario B: Pair starts install -> cross-view SettingsPage observes & settles on failure ---
    const binsFail = new Set(["/opt/homebrew/bin/brew"]);
    const failGate = deferred<MoshCommandResult>();
    const failService = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async (candidate) => binsFail.has(candidate),
      runner: async () => failGate.promise,
    });
    const statusSpyB = vi.fn(() => failService.detectMoshStatus());
    const installSpyB = vi.fn(() => failService.installMoshViaHomebrew());
    vi.stubGlobal("window", {
      herdrDesktop: { copyText: vi.fn(), moshStatus: statusSpyB, installMosh: installSpyB },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });

    const pairStarter = new HookHost<object>(PairPhoneModal as (props: object) => unknown, {
      machines: [{ id: "mini", machine, isThisMac: true }],
      onClose: () => undefined,
    });
    pairStarter.render();
    await flush();
    (elements(pairStarter.tree).find((el) => el.props["data-pair-mosh-install"] !== undefined)!.props["onClick"] as () => void)();
    expect(installSpyB).toHaveBeenCalledTimes(1);
    pairStarter.unmount();

    const { bridge: base } = settingsBridge();
    const settingsRun = mountSettings("machines", {
      bridge: { ...base, moshStatus: statusSpyB, installMosh: installSpyB },
    });
    await flush();
    expect(text(settingsRun.find((el) => el.props["data-mosh-install"] !== undefined))).toContain("Installing...");
    expect(settingsRun.find((el) => el.props["data-mosh-install"] !== undefined)!.props["disabled"]).toBe(true);
    expect(installSpyB).toHaveBeenCalledTimes(1);

    // Fail the Homebrew install; SettingsPage settles on next poll, shows error, and re-enables button.
    failGate.resolve({ stdout: "", stderr: "Error: network unreachable\n", exitCode: 1 });
    await flush();
    await vi.advanceTimersByTimeAsync(MOSH_INSTALL_POLL_MS);
    await flush();
    expect(text(settingsRun.view.tree)).toContain("Error: network unreachable");
    const retryBtn = settingsRun.find((el) => el.props["data-mosh-install"] !== undefined);
    expect(text(retryBtn)).toContain("Install via Homebrew");
    expect(retryBtn!.props["disabled"]).toBe(false);
    settingsRun.view.unmount();

    // --- Scenario C: Unmounting during active poll cancels timer cleanly ---
    const binsCancel = new Set(["/opt/homebrew/bin/brew"]);
    const cancelGate = deferred<MoshCommandResult>();
    const cancelService = createMoshInstallService({
      platform: "darwin",
      homeDir: "/tmp/home",
      isExecutable: async (candidate) => binsCancel.has(candidate),
      runner: async () => cancelGate.promise,
    });
    void cancelService.installMoshViaHomebrew();
    const statusSpyC = vi.fn(() => cancelService.detectMoshStatus());
    vi.stubGlobal("window", {
      herdrDesktop: { copyText: vi.fn(), moshStatus: statusSpyC, installMosh: vi.fn() },
    });
    const transient = new HookHost<object>(PairPhoneModal as (props: object) => unknown, {
      machines: [{ id: "mini", machine, isThisMac: true }],
      onClose: () => undefined,
    });
    transient.render();
    await flush();
    const callsBeforeUnmount = statusSpyC.mock.calls.length;
    transient.unmount();
    await vi.advanceTimersByTimeAsync(MOSH_INSTALL_POLL_MS * 3);
    await flush();
    expect(statusSpyC.mock.calls.length).toBe(callsBeforeUnmount);
    cancelGate.resolve({ stdout: "", stderr: "cancelled", exitCode: 1 });
    await flush();
  });

  it("hides Mosh row/section when unavailable or in demo mode and clarifies no-brew copy in Settings", async () => {
    const { bridge: base } = settingsBridge();
    vi.stubGlobal("window", {
      herdrDesktop: { copyText: vi.fn(), moshStatus: vi.fn(async () => null) },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });

    // PairPhoneModal hides Mosh section when bridge returns null.
    const machine: PairingMachine = { label: "Mini", host: "mini.local", user: "dev", backend: "auto" };
    const pairView = new HookHost<object>(PairPhoneModal as (props: object) => unknown, {
      machines: [{ id: "mini", machine }],
      onClose: () => undefined,
    });
    pairView.render();
    await flush();
    expect(elements(pairView.tree).find((el) => el.props["data-pair-mosh"] !== undefined)).toBeUndefined();
    pairView.unmount();

    // SettingsPage hides Mosh row when moshStatus returns null.
    const nullRun = mountSettings("machines", {
      bridge: { ...base, moshStatus: vi.fn(async () => null) },
    });
    await flush();
    expect(nullRun.find((el) => el.props["data-mosh-row"] !== undefined)).toBeUndefined();
    nullRun.view.unmount();

    // SettingsPage hides Mosh row in demo mode without querying moshStatus.
    const demoStatusSpy = vi.fn(async () => ({
      installed: false,
      path: null,
      version: null,
      brewAvailable: false,
      installInProgress: false,
      lastError: null,
    }));
    const demoRun = mountSettings("machines", {
      bridge: { ...base, moshStatus: demoStatusSpy },
      extra: { info: { ...appInfo, demo: true } },
    });
    await flush();
    expect(demoRun.find((el) => el.props["data-mosh-row"] !== undefined)).toBeUndefined();
    expect(demoStatusSpy).not.toHaveBeenCalled();
    demoRun.view.unmount();

    // SettingsPage clarifies Homebrew is required first when brewAvailable is false.
    const noBrewRun = mountSettings("machines", {
      bridge: {
        ...base,
        moshStatus: vi.fn(async () => ({
          installed: false,
          path: null,
          version: null,
          brewAvailable: false,
          installInProgress: false,
          lastError: null,
        })),
      },
    });
    await flush();
    expect(text(noBrewRun.view.tree)).toContain("Homebrew is required on This Mac first");
    expect(text(noBrewRun.view.tree)).toContain("brew install mosh");
    noBrewRun.view.unmount();
  });

  it("Settings Machines renders Mosh status and explicit Homebrew install row for This Mac", async () => {
    const installGate = deferred<MoshStatus>();
    const { bridge: base } = settingsBridge();
    const moshStatus = vi.fn(async (): Promise<MoshStatus> => ({
      installed: false,
      path: null,
      version: null,
      brewAvailable: true,
      installInProgress: false,
      lastError: null,
    }));
    const installMosh = vi.fn(() => installGate.promise);

    vi.stubGlobal("window", {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });

    const run = mountSettings("machines", {
      bridge: { ...base, moshStatus, installMosh },
    });
    await flush();

    expect(moshStatus).toHaveBeenCalledTimes(1);
    expect(run.find((el) => el.props["data-mosh-row"] !== undefined)).toBeDefined();
    const installBtn = run.find((el) => el.props["data-mosh-install"] !== undefined);
    expect(installBtn).toBeDefined();
    expect(text(installBtn)).toContain("Install via Homebrew");

    (installBtn!.props["onClick"] as () => void)();
    expect(installMosh).toHaveBeenCalledTimes(1);
    expect(text(run.find((el) => el.props["data-mosh-install"] !== undefined))).toContain("Installing...");

    installGate.resolve({
      installed: true,
      path: "/opt/homebrew/bin/mosh-server",
      version: "1.4.0",
      brewAvailable: true,
      installInProgress: false,
      lastError: null,
    });
    await flush();

    expect(text(run.view.tree)).toContain("Mosh ready (1.4.0)");
    expect(run.find((el) => el.props["data-mosh-ready"] !== undefined)).toBeDefined();
    run.view.unmount();
  });
});
