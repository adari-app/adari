import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AdaptiveMachineBackend, isHerdrAbsentError } from "../src/main/backends/adaptive-backend";
import { checkMachineDoctor, sanitizeDoctorStderr } from "../src/main/backends/doctor-service";
import type { ExecCommandResult, SshCommandExecutor } from "../src/main/backends/ssh-exec";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { officialRequestCommand, socketPermissionDeniedSentinel } from "../src/main/herdr/commands";
import { meansNoTUI } from "../src/main/herdr/core-host-transport";
import { AuthenticationFailedError, HerdrNotInstalledError, RemoteSocketFailedError } from "../src/main/herdr/errors";
import { HostKeyRejectedError, MemoryPinStore, PinningHostKeyPolicy } from "../src/main/herdr/host-key-pinning";
import type { SshHostConfig } from "../src/main/herdr/ssh";
import { classifySocketFailure, socketMissingDetail } from "../src/main/herdr/transport";
import type { SessionTopology } from "../src/main/herdr/wire";
import { HostStore, SavedHosts, isCosmeticHostEdit, validateAddHost } from "../src/main/host-store";
import { HostRegistry } from "../src/main/hosts";
import { SecretStore } from "../src/main/secret-store";
import { fakeCipher } from "./support/fake-cipher";
import {
  doctorBeginMarker,
  doctorEndMarker,
  machineDoctorCommand,
  parseMachineDoctorOutput,
} from "../src/shared/backends/doctor";
import { platformLabelForOs, resolveBackendKind } from "../src/shared/backends/types";
import type { AddHostRequest } from "../src/shared/ipc-contract";

const sampleConfig: SshHostConfig = {
  host: "vps.example.com",
  port: 22,
  username: "ubuntu",
  auth: "password",
  privateKeyPath: "",
  herdrSession: "default",
};

const samplePolicy = new PinningHostKeyPolicy(new MemoryPinStore());

const emptyTopology: SessionTopology = { version: "1", protocolVersion: 1, workspaces: [], tabs: [], panes: [], agents: [] };

function makeDoctorOutput(kv: Record<string, string>): string {
  return [
    "Last login: Mon Jan 1 00:00:00 from 10.0.0.1",
    doctorBeginMarker,
    ...Object.entries(kv).map(([k, v]) => `${k}=${v}`),
    doctorEndMarker,
  ].join("\n");
}

function makeFakeBackend(
  kind: "ssh" | "tmux" | "demo",
  snapshotFn: () => Promise<SessionTopology>,
  closeSpy = vi.fn(),
): HerdrHostBackend & { close: ReturnType<typeof vi.fn> } {
  return {
    kind,
    snapshot: snapshotFn,
    sendInput: () => Promise.resolve(),
    prompt: () => Promise.resolve(),
    sendText: () => Promise.resolve(),
    agentKeys: () => Promise.resolve(),
    transcripts: () => null,
    openTerminal: () => Promise.reject(new Error("unused")),
    close: closeSpy,
  };
}

function makeFakeExecutor(execFn: SshCommandExecutor["exec"]): SshCommandExecutor {
  return {
    connectionEpoch: () => 1,
    connectedAt: () => 1000,
    exec: execFn,
    close: vi.fn(),
  };
}

describe("Machine Doctor probe, isolation, exit status, and parser", () => {
  it("runs cleanly in an isolated temp HOME/XDG_CONFIG_HOME and parses a valid report", () => {
    const tmpHome = mkdtempSync(path.join(tmpdir(), "adari-doctor-home-"));
    try {
      const cmd = machineDoctorCommand("default");
      expect(cmd.startsWith("/bin/sh -c '")).toBe(true);
      expect(cmd.endsWith("'")).toBe(true);
      const inner = cmd.slice("/bin/sh -c '".length, -1);
      expect(inner).not.toContain("'");
      expect(inner).not.toContain("\\");
      expect(inner).not.toContain("!");
      expect(inner).not.toContain("\n");

      const stdout = execFileSync("/bin/sh", ["-c", inner], {
        encoding: "utf8",
        env: {
          HOME: tmpHome,
          XDG_CONFIG_HOME: path.join(tmpHome, ".config"),
          PATH: "/usr/bin:/bin",
          SHELL: "/bin/sh",
        },
      });
      const report = parseMachineDoctorOutput(stdout);
      expect(report).not.toBeNull();
      expect(["Darwin", "Linux"]).toContain(report!.os);
      expect(report!.home).toBe(tmpHome);
      expect(report!.herdr.running).toBe(false);
      expect(report!.tools.base64).toBe(true);
      expect(["herdr", "tmux", "ssh"]).toContain(report!.recommendedBackend);
      expect(report!.summary.length).toBeGreaterThan(0);
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("rejects nonzero exit status even when framed stdout exists and sanitizes stderr", async () => {
    const framed = makeDoctorOutput({
      os: "Linux",
      arch: "x86_64",
      shell: "/bin/sh",
      home: "/tmp/isolated",
      herdr_installed: "0",
      herdr_running: "0",
      tmux_installed: "0",
      tmux_running: "0",
      tmux_sessions: "0",
    });
    const exec = makeFakeExecutor(async () => ({
      stdout: framed,
      stderr: "\x1b[31mpermission\x07\ndenied\x1b[0m",
      exitCode: 2,
    }));
    await expect(checkMachineDoctor(exec)).rejects.toThrow("Machine probe exited with code 2: permission denied");
    expect(sanitizeDoctorStderr("\x1b[31merr\x00\x07line\x1b[0m")).toBe("err line");
  });

  it("parses macOS+Herdr, Ubuntu+tmux, tmux-installed-idle, and minimal Alpine SSH fixtures", () => {
    const macHerdr = parseMachineDoctorOutput(
      makeDoctorOutput({
        os: "Darwin",
        arch: "arm64",
        shell: "/bin/zsh",
        home: "/Users/dev",
        herdr_installed: "1",
        herdr_version: "herdr 0.9.1",
        herdr_running: "1",
        herdr_core_installed: "1",
        tmux_installed: "1",
        tmux_version: "tmux 3.4",
        tmux_running: "1",
        tmux_sessions: "2",
        tool_perl: "1",
        tool_gzip: "1",
        tool_base64: "1",
        tool_base64_flag: "-D",
        tool_socat: "0",
        tool_nc: "1",
        tool_git: "1",
        cli_claude: "1",
        cli_codex: "1",
        cli_opencode: "0",
        cli_agy: "1",
        cli_grok: "0",
      }),
    );
    expect(macHerdr?.recommendedBackend).toBe("herdr");
    expect(platformLabelForOs(macHerdr?.os ?? "")).toBe("macOS");
    expect(macHerdr?.herdr).toMatchObject({ installed: true, running: true, version: "herdr 0.9.1" });
    expect(macHerdr?.clis).toMatchObject({ claude: true, codex: true, agy: true, opencode: false, grok: false });

    const ubuntuTmux = parseMachineDoctorOutput(
      makeDoctorOutput({
        os: "Linux",
        arch: "x86_64",
        shell: "/bin/bash",
        home: "/home/ubuntu",
        herdr_installed: "0",
        herdr_version: "",
        herdr_running: "0",
        herdr_core_installed: "0",
        tmux_installed: "1",
        tmux_version: "tmux 3.4",
        tmux_running: "1",
        tmux_sessions: "3",
        tool_perl: "1",
        tool_gzip: "1",
        tool_base64: "1",
        tool_base64_flag: "-d",
        tool_socat: "1",
        tool_nc: "1",
        tool_git: "1",
        cli_claude: "1",
        cli_codex: "1",
        cli_opencode: "1",
        cli_agy: "0",
        cli_grok: "0",
      }),
    );
    expect(ubuntuTmux?.recommendedBackend).toBe("tmux");
    expect(platformLabelForOs(ubuntuTmux?.os ?? "")).toBe("Linux");
    expect(ubuntuTmux?.tmux).toMatchObject({ installed: true, running: true, sessionCount: 3 });
    expect(ubuntuTmux?.tools.base64Flag).toBe("-d");

    const tmuxInstalledNotRunning = parseMachineDoctorOutput(
      makeDoctorOutput({
        os: "Linux",
        arch: "aarch64",
        shell: "/usr/bin/fish",
        home: "/home/dev",
        herdr_installed: "0",
        herdr_running: "0",
        tmux_installed: "1",
        tmux_version: "tmux 3.3a",
        tmux_running: "0",
        tmux_sessions: "0",
        tool_perl: "0",
        tool_gzip: "1",
        tool_base64: "1",
        tool_base64_flag: "-d",
        tool_socat: "0",
        tool_nc: "0",
        tool_git: "1",
        cli_claude: "0",
        cli_codex: "0",
        cli_opencode: "0",
        cli_agy: "0",
        cli_grok: "0",
      }),
    );
    expect(tmuxInstalledNotRunning?.recommendedBackend).toBe("tmux");
    expect(resolveBackendKind("auto", tmuxInstalledNotRunning!.recommendedBackend)).toBe("tmux");
    expect(resolveBackendKind("ssh", tmuxInstalledNotRunning!.recommendedBackend)).toBe("ssh");

    const alpineSsh = parseMachineDoctorOutput(
      makeDoctorOutput({
        os: "Linux",
        arch: "x86_64",
        shell: "/bin/sh",
        home: "/root",
        herdr_installed: "0",
        herdr_running: "0",
        tmux_installed: "0",
        tmux_running: "0",
        tmux_sessions: "0",
        tool_perl: "0",
        tool_gzip: "1",
        tool_base64: "1",
        tool_base64_flag: "-d",
        tool_socat: "0",
        tool_nc: "0",
        tool_git: "1",
        cli_claude: "0",
        cli_codex: "0",
        cli_opencode: "0",
        cli_agy: "0",
        cli_grok: "0",
      }),
    );
    expect(alpineSsh?.recommendedBackend).toBe("ssh");
    expect(alpineSsh?.summary).toContain("Plain SSH");
  });
});

describe("AdaptiveMachineBackend auto-detection, error propagation, and recovery", () => {
  it("keeps Herdr hosts on the zero-extra-RTT fast path without running doctor", async () => {
    const execSpy = vi.fn<SshCommandExecutor["exec"]>();
    const executor = makeFakeExecutor(execSpy);
    const herdrBackend = makeFakeBackend("ssh", () => Promise.resolve(emptyTopology));

    const adaptive = new AdaptiveMachineBackend(sampleConfig, samplePolicy, {
      preference: "auto",
      executor,
      makeHerdr: () => herdrBackend,
    });

    const snap = await adaptive.snapshot();
    expect(snap).toEqual(emptyTopology);
    expect(adaptive.activeBackendKind()).toBe("herdr");
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("does NOT fall back on permission errors, missing bridge, or when Doctor recommends Herdr", async () => {
    expect(isHerdrAbsentError(new HerdrNotInstalledError("vps.example.com"))).toBe(true);
    expect(isHerdrAbsentError(new RemoteSocketFailedError("herdr.sock", socketMissingDetail, true))).toBe(true);
    expect(isHerdrAbsentError(new RemoteSocketFailedError("herdr.sock", "Permission denied", false))).toBe(false);
    expect(isHerdrAbsentError(new RemoteSocketFailedError("herdr.sock", "no Unix socket client", false))).toBe(false);

    // (a) Permission error never triggers Doctor or fallback
    const permExec = vi.fn<SshCommandExecutor["exec"]>();
    const tmuxSpy = vi.fn();
    const sshSpy = vi.fn();
    const permAdaptive = new AdaptiveMachineBackend(sampleConfig, samplePolicy, {
      preference: "auto",
      executor: makeFakeExecutor(permExec),
      makeHerdr: () => makeFakeBackend("ssh", () => Promise.reject(new RemoteSocketFailedError("herdr.sock", "Permission denied", false))),
      makeTmux: tmuxSpy,
      makePlainSsh: sshSpy,
    });
    await expect(permAdaptive.snapshot()).rejects.toThrow(/Permission denied/);
    expect(permExec).not.toHaveBeenCalled();
    expect(tmuxSpy).not.toHaveBeenCalled();
    expect(sshSpy).not.toHaveBeenCalled();

    // (b) Confirmed missing socket + Doctor reports Herdr running -> surfaces Herdr error, never drops to Plain SSH
    const herdrRunningDoctor = makeDoctorOutput({
      os: "Darwin",
      arch: "arm64",
      shell: "/bin/zsh",
      home: "/Users/dev",
      herdr_installed: "1",
      herdr_running: "1",
      tmux_installed: "0",
      tmux_running: "0",
      tmux_sessions: "0",
    });
    const doctorRecHerdr = new AdaptiveMachineBackend(sampleConfig, samplePolicy, {
      preference: "auto",
      executor: makeFakeExecutor(async () => ({ stdout: herdrRunningDoctor, stderr: "", exitCode: 0 })),
      makeHerdr: () => makeFakeBackend("ssh", () => Promise.reject(new RemoteSocketFailedError("herdr.sock", socketMissingDetail, true))),
      makeTmux: tmuxSpy,
      makePlainSsh: sshSpy,
    });
    await expect(doctorRecHerdr.snapshot()).rejects.toBeInstanceOf(RemoteSocketFailedError);
    expect(doctorRecHerdr.activeBackendKind()).toBe("herdr");
    expect(tmuxSpy).not.toHaveBeenCalled();
    expect(sshSpy).not.toHaveBeenCalled();
  });

  it("propagates HostKeyRejectedError and AuthenticationFailedError from Doctor with zero fallback calls", async () => {
    const tmuxFactory = vi.fn();
    const sshFactory = vi.fn();

    const hostKeyErr = new HostKeyRejectedError("vps.example.com", 22, "deadbeef", "SHA256:bad");
    const hkAdaptive = new AdaptiveMachineBackend(sampleConfig, samplePolicy, {
      preference: "auto",
      executor: makeFakeExecutor(async () => {
        throw hostKeyErr;
      }),
      makeHerdr: () => makeFakeBackend("ssh", () => Promise.reject(new RemoteSocketFailedError("herdr.sock", socketMissingDetail, true))),
      makeTmux: tmuxFactory,
      makePlainSsh: sshFactory,
    });
    await expect(hkAdaptive.snapshot()).rejects.toBe(hostKeyErr);
    expect(tmuxFactory).not.toHaveBeenCalled();
    expect(sshFactory).not.toHaveBeenCalled();

    const authErr = new AuthenticationFailedError("vps.example.com", "password");
    const authAdaptive = new AdaptiveMachineBackend(sampleConfig, samplePolicy, {
      preference: "auto",
      executor: makeFakeExecutor(async () => {
        throw authErr;
      }),
      makeHerdr: () => makeFakeBackend("ssh", () => Promise.reject(new HerdrNotInstalledError("vps.example.com"))),
      makeTmux: tmuxFactory,
      makePlainSsh: sshFactory,
    });
    await expect(authAdaptive.snapshot()).rejects.toBe(authErr);
    expect(tmuxFactory).not.toHaveBeenCalled();
    expect(sshFactory).not.toHaveBeenCalled();
  });

  it("commits fallback atomically (keeps old backend open if candidate fails) and re-evaluates to Herdr on retry", async () => {
    const tmuxDoctorOut = makeDoctorOutput({
      os: "Linux",
      arch: "x86_64",
      shell: "/bin/bash",
      home: "/home/ubuntu",
      herdr_installed: "0",
      herdr_running: "0",
      tmux_installed: "1",
      tmux_version: "tmux 3.4",
      tmux_running: "1",
      tmux_sessions: "1",
    });

    // Atomic commit check: if tmux candidate snapshot throws, original Herdr backend is NOT closed
    const origHerdr = makeFakeBackend("ssh", () => Promise.reject(new HerdrNotInstalledError("vps.example.com")));
    const failingTmuxClose = vi.fn();
    const atomicAdaptive = new AdaptiveMachineBackend(sampleConfig, samplePolicy, {
      preference: "auto",
      executor: makeFakeExecutor(async () => ({ stdout: tmuxDoctorOut, stderr: "", exitCode: 0 })),
      makeHerdr: () => origHerdr,
      makeTmux: () => makeFakeBackend("tmux", () => Promise.reject(new Error("tmux snap boom")), failingTmuxClose),
    });
    await expect(atomicAdaptive.snapshot()).rejects.toThrow("tmux snap boom");
    expect(origHerdr.close).not.toHaveBeenCalled();
    expect(failingTmuxClose).toHaveBeenCalledOnce();
    expect(atomicAdaptive.activeBackendKind()).toBe("herdr");

    // Temporary Herdr absence -> fallback to tmux -> Herdr returns -> retry re-evaluates back to Herdr
    let herdrOnline = false;
    const tmuxTopo: SessionTopology = {
      version: "tmux",
      protocolVersion: 0,
      workspaces: [{ workspaceID: "tmux:ws:$0", label: "vps", number: 1, focused: true, activeTabID: "tmux:tab:@1", paneCount: 0, tabCount: 0, agentStatus: "idle" }],
      tabs: [],
      panes: [],
      agents: [],
    };
    const herdrTopo: SessionTopology = {
      version: "1",
      protocolVersion: 1,
      workspaces: [{ workspaceID: "w1", label: "Herdr", number: 1, focused: true, activeTabID: "t1", paneCount: 0, tabCount: 0, agentStatus: "idle" }],
      tabs: [],
      panes: [],
      agents: [],
    };
    const recoveryAdaptive = new AdaptiveMachineBackend(sampleConfig, samplePolicy, {
      preference: "auto",
      executor: makeFakeExecutor(async () => ({ stdout: tmuxDoctorOut, stderr: "", exitCode: 0 })),
      makeHerdr: () =>
        makeFakeBackend("ssh", () =>
          herdrOnline ? Promise.resolve(herdrTopo) : Promise.reject(new RemoteSocketFailedError("herdr.sock", socketMissingDetail, true)),
        ),
      makeTmux: () => makeFakeBackend("tmux", () => Promise.resolve(tmuxTopo)),
    });

    expect(await recoveryAdaptive.snapshot()).toEqual(tmuxTopo);
    expect(recoveryAdaptive.activeBackendKind()).toBe("tmux");

    // Herdr comes back online; explicit retry resets backend detection and upgrades back to Herdr
    herdrOnline = true;
    recoveryAdaptive.resetBackendDetection();
    expect(await recoveryAdaptive.snapshot()).toEqual(herdrTopo);
    expect(recoveryAdaptive.activeBackendKind()).toBe("herdr");
  });

  it("falls back to plain SSH when neither Herdr nor tmux is available and honors explicit overrides", async () => {
    const doctorOut = makeDoctorOutput({
      os: "Linux",
      arch: "x86_64",
      shell: "/bin/sh",
      home: "/root",
      herdr_installed: "0",
      herdr_running: "0",
      tmux_installed: "0",
      tmux_running: "0",
      tmux_sessions: "0",
    });

    const executor = makeFakeExecutor(
      vi.fn(async (): Promise<ExecCommandResult> => ({ stdout: doctorOut, stderr: "", exitCode: 0 })),
    );
    const sshTopo: SessionTopology = {
      version: "1",
      protocolVersion: 1,
      workspaces: [
        { workspaceID: "ssh:ws:default", label: "VPS", number: 1, focused: true, activeTabID: "ssh:tab:1", paneCount: 0, tabCount: 0, agentStatus: "idle" },
      ],
      tabs: [],
      panes: [],
      agents: [],
    };

    const adaptive = new AdaptiveMachineBackend(sampleConfig, samplePolicy, {
      preference: "auto",
      executor,
      makeHerdr: () => makeFakeBackend("ssh", () => Promise.reject(new RemoteSocketFailedError("herdr.sock", socketMissingDetail, true))),
      makePlainSsh: () => makeFakeBackend("ssh", () => Promise.resolve(sshTopo)),
    });

    expect(await adaptive.snapshot()).toEqual(sshTopo);
    expect(adaptive.activeBackendKind()).toBe("ssh");

    const forcedExec = vi.fn<SshCommandExecutor["exec"]>();
    const forcedHerdr = new AdaptiveMachineBackend(sampleConfig, samplePolicy, {
      preference: "herdr",
      executor: makeFakeExecutor(forcedExec),
      makeHerdr: () => makeFakeBackend("ssh", () => Promise.reject(new HerdrNotInstalledError("vps.example.com"))),
    });
    await expect(forcedHerdr.snapshot()).rejects.toBeInstanceOf(HerdrNotInstalledError);
    expect(forcedExec).not.toHaveBeenCalled();
  });
});

describe("HostStore, SavedHosts edit preservation, and HostRegistry integration", () => {
  it("preserves explicit tmux/ssh backendPreference on label-only edit and resets on explicit auto", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "adari-saved-hosts-"));
    try {
      const store = new HostStore(path.join(dir, "hosts.json"));
      const secrets = new SecretStore(path.join(dir, "host-secrets.json"), fakeCipher());
      const book = new SavedHosts(store, secrets, () => true);

      const tmuxHost = book.add({
        name: "Ubuntu VPS",
        host: "10.0.0.5",
        port: 22,
        username: "ubuntu",
        auth: "password",
        keyPath: "",
        herdrSession: "default",
        backendPreference: "tmux",
        secret: "pw",
      });
      expect(tmuxHost.backendPreference).toBe("tmux");

      const sshHost = book.add({
        name: "Alpine Box",
        host: "10.0.0.6",
        port: 22,
        username: "root",
        auth: "password",
        keyPath: "",
        herdrSession: "default",
        backendPreference: "ssh",
        secret: "pw",
      });
      expect(sshHost.backendPreference).toBe("ssh");

      // Label-only edit omitting backendPreference MUST preserve "tmux" and "ssh"
      const renamedTmux = book.update({
        id: tmuxHost.id,
        name: "Ubuntu Prod",
        host: "10.0.0.5",
        port: 22,
        username: "ubuntu",
        auth: "password",
        keyPath: "",
        herdrSession: "default",
        secret: null,
      });
      expect(renamedTmux.name).toBe("Ubuntu Prod");
      expect(renamedTmux.backendPreference).toBe("tmux");

      const renamedSsh = book.update({
        id: sshHost.id,
        name: "Alpine Edge",
        host: "10.0.0.6",
        port: 22,
        username: "root",
        auth: "password",
        keyPath: "",
        herdrSession: "default",
        secret: null,
      });
      expect(renamedSsh.backendPreference).toBe("ssh");

      // Explicit reset to "auto" clears stored backendPreference
      const resetAuto = book.update({
        id: tmuxHost.id,
        name: "Ubuntu Prod",
        host: "10.0.0.5",
        port: 22,
        username: "ubuntu",
        auth: "password",
        keyPath: "",
        herdrSession: "default",
        backendPreference: "auto",
        secret: null,
      });
      expect(resetAuto.backendPreference).toBeUndefined();
      expect(book.settings(tmuxHost.id)?.backendPreference).toBeUndefined();
      expect(book.settings(sshHost.id)?.backendPreference).toBe("ssh");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists explicit backendPreference in hosts.json and omits default auto", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "adari-hosts-"));
    try {
      const file = path.join(dir, "hosts.json");
      const store = new HostStore(file);
      const reqBase: AddHostRequest = {
        name: "Ubuntu VPS",
        host: "10.0.0.5",
        port: 22,
        username: "ubuntu",
        auth: "password",
        keyPath: "",
        herdrSession: "default",
        secret: "pw",
      };

      const autoSaved = validateAddHost({ ...reqBase, backendPreference: "auto" }, () => false);
      expect(autoSaved.backendPreference).toBeUndefined();

      const tmuxSaved = validateAddHost({ ...reqBase, name: "Tmux Box", backendPreference: "tmux" }, () => false);
      expect(tmuxSaved.backendPreference).toBe("tmux");

      store.save([autoSaved, tmuxSaved]);
      const loaded = store.load();
      expect(loaded[0]?.backendPreference).toBeUndefined();
      expect(loaded[1]?.backendPreference).toBe("tmux");
      expect(readFileSync(file, "utf8")).toContain('"backendPreference": "tmux"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes activeBackend, doctor report, and Linux platform via HostRegistry.list()", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "adari-reg-"));
    try {
      const file = path.join(dir, "hosts.json");
      const store = new HostStore(file);
      const saved = validateAddHost(
        {
          name: "Hetzner Box",
          host: "hetzner.internal",
          port: 22,
          username: "root",
          auth: "password",
          keyPath: "",
          herdrSession: "default",
          backendPreference: "tmux",
          secret: "pw",
        },
        () => false,
      );
      store.save([saved]);

      const doctor = parseMachineDoctorOutput(
        makeDoctorOutput({
          os: "Linux",
          arch: "x86_64",
          shell: "/bin/bash",
          home: "/root",
          herdr_installed: "0",
          herdr_running: "0",
          tmux_installed: "1",
          tmux_version: "tmux 3.4",
          tmux_running: "1",
          tmux_sessions: "2",
        }),
      )!;

      const registry = new HostRegistry(() => {});
      registry.add(
        {
          id: saved.id,
          name: saved.name,
          address: `${saved.username}@${saved.host}`,
          kind: "ssh",
          platform: null,
        },
        {
          kind: "tmux",
          activeBackendKind: () => "tmux",
          backendPreference: () => "tmux",
          doctorReport: () => doctor,
          checkDoctor: () => Promise.resolve(doctor),
          snapshot: () => Promise.resolve(emptyTopology),
          sendInput: () => Promise.resolve(),
          prompt: () => Promise.resolve(),
          sendText: () => Promise.resolve(),
          agentKeys: () => Promise.resolve(),
          transcripts: () => null,
          openTerminal: () => Promise.reject(new Error("unused")),
          close: () => {},
        },
      );

      const backend = registry.backend(saved.id);
      expect(backend).not.toBeNull();
      const checked = await backend!.checkDoctor!();
      expect(checked.os).toBe("Linux");
      const [view] = registry.list();
      expect(view?.activeBackend).toBe("tmux");
      expect(view?.backendPreference).toBe("tmux");
      expect(view?.platform).toBe("Linux");
      expect(view?.doctor?.tmux.sessionCount).toBe(2);
      registry.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves healthy Plain SSH fallback backend across auto retry when Herdr is still absent", async () => {
    const sshDoctor = makeDoctorOutput({
      os: "Linux",
      arch: "x86_64",
      shell: "/bin/bash",
      home: "/home/ubuntu",
      herdr_installed: "0",
      herdr_running: "0",
      tmux_installed: "0",
      tmux_running: "0",
    });
    const exec: SshCommandExecutor = {
      connectionEpoch: () => 1,
      connectedAt: () => 1000,
      exec: vi.fn(async (): Promise<ExecCommandResult> => ({ stdout: sshDoctor, stderr: "", exitCode: 0 })),
      close: vi.fn(),
    };

    const sshCloseSpy = vi.fn();
    let sshFactoryCalls = 0;
    const sshBackend = makeFakeBackend("ssh", async () => emptyTopology, sshCloseSpy);
    const adaptive = new AdaptiveMachineBackend(sampleConfig, samplePolicy, {
      preference: "auto",
      executor: exec,
      makeHerdr: () => makeFakeBackend("ssh", () => Promise.reject(new HerdrNotInstalledError("vps"))),
      makePlainSsh: () => {
        sshFactoryCalls += 1;
        return sshBackend;
      },
    });

    await adaptive.snapshot();
    expect(adaptive.activeBackendKind()).toBe("ssh");
    expect(sshFactoryCalls).toBe(1);

    // Explicit retry with Herdr still absent MUST reuse the existing live Plain SSH backend (zero close, zero rebuild)
    adaptive.resetBackendDetection();
    await adaptive.snapshot();
    expect(adaptive.activeBackendKind()).toBe("ssh");
    expect(sshFactoryCalls).toBe(1);
    expect(sshCloseSpy).not.toHaveBeenCalled();

    adaptive.close();
  });

  it("updates label-only cosmetic edits in place without closing or replacing the live backend", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "adari-cosmetic-"));
    try {
      const store = new HostStore(path.join(dir, "hosts.json"));
      const secrets = new SecretStore(path.join(dir, "host-secrets.json"), fakeCipher());
      const book = new SavedHosts(store, secrets, () => true);
      const added = book.add({
        name: "VPS 1",
        host: "10.0.0.10",
        port: 22,
        username: "ubuntu",
        auth: "password",
        keyPath: "",
        herdrSession: "default",
        backendPreference: "ssh",
        secret: "pw",
      });
      const edited = book.update({
        id: added.id,
        name: "VPS Production",
        host: "10.0.0.10",
        port: 22,
        username: "ubuntu",
        auth: "password",
        keyPath: "",
        herdrSession: "default",
        secret: null,
      });
      expect(isCosmeticHostEdit(added, edited)).toBe(true);

      const closeSpy = vi.fn();
      const liveBackend = makeFakeBackend("ssh", async () => emptyTopology, closeSpy);
      const registry = new HostRegistry(() => {});
      registry.add(
        { id: added.id, name: added.name, address: "ubuntu@10.0.0.10:22", kind: "ssh", platform: null },
        liveBackend,
      );
      expect(registry.updateDescriptor({ id: edited.id, name: edited.name, address: "ubuntu@10.0.0.10:22", kind: "ssh", platform: null })).toBe(true);
      expect(closeSpy).not.toHaveBeenCalled();
      expect(registry.backend(added.id)).toBe(liveBackend);
      expect(registry.list()[0]?.name).toBe("VPS Production");
      registry.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("distinguishes EACCES on a chmod 000 socket directory from confirmed ENOENT socketMissing", () => {
    const tmpHome = mkdtempSync(path.join(tmpdir(), "adari-perm-"));
    const lockedDir = path.join(tmpHome, ".config", "herdr");
    mkdirSync(lockedDir, { recursive: true });
    chmodSync(lockedDir, 0o000);
    try {
      const cmd = officialRequestCommand('{"id":"1","method":"session.snapshot"}', "default");
      const inner = cmd.slice("/bin/sh -c '".length, -1);
      const run = spawnSync("/bin/sh", ["-c", inner], {
        encoding: "utf8",
        env: { HOME: tmpHome, XDG_CONFIG_HOME: path.join(tmpHome, ".config"), PATH: "/usr/bin:/bin" },
      });
      // When running as non-root, chmod 000 triggers EACCES -> exit 67 + permission sentinel (NOT exit 66)
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        expect(run.status).toBe(67);
        expect(run.stderr).toContain(socketPermissionDeniedSentinel);
        const classified = classifySocketFailure(run.stderr, run.status ?? 67, ".config/herdr/herdr.sock");
        expect(classified).toBeInstanceOf(RemoteSocketFailedError);
        expect((classified as RemoteSocketFailedError).socketMissing).toBe(false);
        expect(isHerdrAbsentError(classified)).toBe(false);
        expect(meansNoTUI(classified)).toBe(false);
      }
    } finally {
      chmodSync(lockedDir, 0o700);
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
