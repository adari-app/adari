import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Client, ClientChannel } from "ssh2";
import { describe, expect, it, vi } from "vitest";

import { PlainSshHostBackend } from "../src/main/backends/plain-ssh-backend";
import type { ExecCommandResult, SshCommandExecutor } from "../src/main/backends/ssh-exec";
import { MemoryPinStore, PinningHostKeyPolicy } from "../src/main/herdr/host-key-pinning";
import type { SshHostConfig } from "../src/main/herdr/ssh";
import {
  parsePlainSshHomeDiscovery,
  plainSshDiscoveryBegin,
  plainSshDiscoveryEnd,
  plainSshHomeDiscoveryCommand,
  plainSshInteractiveShellCommand,
  PlainSshSessionStore,
  plainSshWorkspaceId,
} from "../src/shared/backends/plain-ssh";

const sampleConfig: SshHostConfig = {
  host: "vps.example.com",
  port: 22,
  username: "deploy",
  auth: "password",
  privateKeyPath: "",
  herdrSession: "default",
};

const samplePolicy = new PinningHostKeyPolicy(new MemoryPinStore());

class FakePtyChannel extends EventEmitter {
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  readonly resizes: { rows: number; cols: number }[] = [];
  closed = false;

  write(data: Buffer): boolean {
    this.writes.push(data.toString("utf8"));
    return true;
  }

  setWindow(rows: number, cols: number): void {
    this.resizes.push({ rows, cols });
  }

  close(): void {
    this.closed = true;
    this.emit("close");
  }
}

class FakePtyClient extends EventEmitter {
  readonly channels: FakePtyChannel[] = [];
  ended = false;

  exec(_command: string, _opts: unknown, cb: (err: Error | undefined, ch: ClientChannel) => void): this {
    const ch = new FakePtyChannel();
    this.channels.push(ch);
    cb(undefined, ch as unknown as ClientChannel);
    return this;
  }

  end(): this {
    this.ended = true;
    this.emit("close");
    return this;
  }
}

describe("PlainSshSessionStore and command builders", () => {
  it("parses home discovery output and ignores MOTD banners outside markers", () => {
    const raw = [
      "Welcome to Ubuntu 24.04.1 LTS (GNU/Linux 6.8.0-45-generic x86_64)",
      plainSshDiscoveryBegin,
      "home=/home/ubuntu",
      "cwd=/home/ubuntu/work",
      "shell=/bin/bash",
      "os=Linux",
      plainSshDiscoveryEnd,
      "trailing line",
    ].join("\n");

    expect(parsePlainSshHomeDiscovery(raw)).toEqual({
      home: "/home/ubuntu",
      cwd: "/home/ubuntu/work",
      shell: "/bin/bash",
      os: "Linux",
    });
    expect(parsePlainSshHomeDiscovery("no markers here")).toBeNull();
  });

  it("produces single-quoted POSIX commands for home discovery and interactive shells", () => {
    const cmds = [
      plainSshHomeDiscoveryCommand(),
      plainSshInteractiveShellCommand(),
      plainSshInteractiveShellCommand("/srv/my app's dir"),
    ];
    for (const cmd of cmds) {
      expect(cmd.startsWith("/bin/sh -c '")).toBe(true);
      expect(cmd.endsWith("'")).toBe(true);
      const inner = cmd.slice("/bin/sh -c '".length, -1);
      expect(inner).not.toContain("'");
      expect(inner).not.toContain("\\");
      expect(inner).not.toContain("!");
      expect(inner).not.toContain("\n");
    }
  });

  it("fails closed on missing working directory instead of opening login shell in $HOME", () => {
    const tmpHome = mkdtempSync(path.join(tmpdir(), "adari-plain-ssh-cd-"));
    try {
      const missingDir = path.join(tmpHome, "does-not-exist");
      const cmd = plainSshInteractiveShellCommand(missingDir);
      const inner = cmd.slice("/bin/sh -c '".length, -1);
      const res = spawnSync("/bin/sh", ["-c", inner], {
        encoding: "utf8",
        env: { HOME: tmpHome, PATH: "/usr/bin:/bin", SHELL: "/bin/sh" },
        input: "pwd\nexit\n",
      });
      expect(res.status).not.toBe(0);
      expect(res.stdout).not.toContain(tmpHome);
      expect(res.stderr).toContain("missing or inaccessible");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("manages spawn, rename, cwd updates, focus, close, and SessionTopology projection", () => {
    const store = new PlainSshSessionStore("VPS", "/home/ubuntu");
    const first = store.ensureDefaultSession(1000);
    expect(first).toMatchObject({ id: "ssh:pane:1", label: "Shell 1", cwd: "/home/ubuntu" });

    const second = store.spawn("Logs", "/var/log", 2000);
    expect(second).toMatchObject({ id: "ssh:pane:2", label: "Logs", cwd: "/var/log" });

    expect(store.rename("ssh:tab:1", "Build")?.label).toBe("Build");
    expect(store.setCwd("ssh:pane:1", "/srv/api")).toBe(true);

    const topo = store.toTopology();
    expect(topo.workspaces).toHaveLength(1);
    expect(topo.workspaces[0]).toMatchObject({
      workspaceID: plainSshWorkspaceId,
      label: "VPS",
      activeTabID: "ssh:tab:2",
    });
    expect(topo.tabs).toHaveLength(2);
    expect(topo.panes).toHaveLength(2);
    expect(topo.panes[0]?.cwd).toBe("/srv/api");

    expect(store.close("ssh:pane:2")).toBe(true);
    expect(store.toTopology().tabs).toHaveLength(1);
    expect(store.toTopology().workspaces[0]?.activeTabID).toBe("ssh:tab:1");
  });
});

describe("PlainSshHostBackend", () => {
  it("rejects incomplete home discovery output instead of fabricating a synthetic shell", async () => {
    const fakeExec: SshCommandExecutor = {
      connectionEpoch: () => 1,
      connectedAt: () => 1000,
      exec: vi.fn(async (): Promise<ExecCommandResult> => ({
        stdout: "partial MOTD without markers",
        stderr: "",
        exitCode: 0,
      })),
      close: vi.fn(),
    };
    const backend = new PlainSshHostBackend(sampleConfig, samplePolicy, { executor: fakeExec });
    await expect(backend.snapshot()).rejects.toThrow(/incomplete|no markers/i);
    expect(backend.sessions().list()).toHaveLength(0);
  });

  it("keeps live PTY alive across tab switches, replays bounded output on return, and closes only on explicit close", async () => {
    const clients: FakePtyClient[] = [];
    const connectSpy = vi.fn(async () => {
      const client = new FakePtyClient();
      clients.push(client);
      return client as unknown as Client;
    });
    const fakeExec: SshCommandExecutor = {
      connectionEpoch: () => 1,
      connectedAt: () => 1000,
      exec: vi.fn(async (): Promise<ExecCommandResult> => ({
        stdout: [
          plainSshDiscoveryBegin,
          "home=/home/deploy",
          "cwd=/home/deploy",
          "shell=/bin/bash",
          "os=Linux",
          plainSshDiscoveryEnd,
        ].join("\n"),
        stderr: "",
        exitCode: 0,
      })),
      close: vi.fn(),
    };

    const backend = new PlainSshHostBackend(sampleConfig, samplePolicy, {
      hostLabel: "Ubuntu VPS",
      executor: fakeExec,
      connect: connectSpy,
    });
    const snap = await backend.snapshot();
    const paneA = snap.panes[0]!;
    const tabB = await backend.workspaceActions().createTerminalTab(plainSshWorkspaceId, "Shell B", "/home/deploy");
    const paneB = tabB.rootPane;

    // 1. Open Shell A and stream output
    const viewAData1: string[] = [];
    const handleA1 = await backend.openTerminal(
      paneA,
      { cols: 80, rows: 24 },
      { data: (b) => viewAData1.push(Buffer.from(b).toString("utf8")), exit: () => {} },
    );
    expect(connectSpy).toHaveBeenCalledTimes(1);
    const clientA = clients[0]!;
    const channelA = clientA.channels[0]!;
    channelA.emit("data", Buffer.from("shell-A-prompt$ "));
    await new Promise((r) => setTimeout(r, 25));
    expect(viewAData1.join("")).toContain("shell-A-prompt$ ");

    // 2. Switch tab away from Shell A (disposes view handle A1) and open Shell B
    handleA1.close();
    expect(clientA.ended).toBe(false);
    expect(channelA.closed).toBe(false);

    // Output arriving while Shell A is detached is still captured in its replay buffer
    channelA.emit("data", Buffer.from("bg-job-output\n"));
    await new Promise((r) => setTimeout(r, 25));

    const handleB = await backend.openTerminal(
      paneB,
      { cols: 80, rows: 24 },
      { data: () => {}, exit: () => {} },
    );
    expect(connectSpy).toHaveBeenCalledTimes(2);
    handleB.close();

    // 3. Switch back to Shell A: MUST reuse live PTY (no 3rd connect), replay buffered output, and accept input
    const viewAData2: string[] = [];
    const handleA2 = await backend.openTerminal(
      paneA,
      { cols: 110, rows: 36 },
      { data: (b) => viewAData2.push(Buffer.from(b).toString("utf8")), exit: () => {} },
    );
    expect(connectSpy).toHaveBeenCalledTimes(2);
    expect(viewAData2.join("")).toContain("shell-A-prompt$ ");
    expect(viewAData2.join("")).toContain("bg-job-output\n");

    await backend.sendText(paneA.paneID, "echo alive");
    expect(channelA.writes).toContain("echo alive");
    handleA2.close();
    expect(channelA.closed).toBe(false);

    // 4. Explicit closePane terminates the live PTY cleanly
    await backend.paneActions().closePane(paneA.paneID);
    expect(channelA.closed).toBe(true);
    expect(clientA.ended).toBe(true);

    backend.close();
  });

  it("discovers remote home, creates tabs, renames, and closes cleanly", async () => {
    const fakeExec: SshCommandExecutor = {
      connectionEpoch: () => 1,
      connectedAt: () => 1000,
      exec: vi.fn(async (): Promise<ExecCommandResult> => ({
        stdout: [
          plainSshDiscoveryBegin,
          "home=/home/deploy",
          "cwd=/home/deploy",
          "shell=/bin/zsh",
          "os=Linux",
          plainSshDiscoveryEnd,
        ].join("\n"),
        stderr: "",
        exitCode: 0,
      })),
      close: vi.fn(),
    };

    const backend = new PlainSshHostBackend(sampleConfig, samplePolicy, {
      hostLabel: "Ubuntu VPS",
      executor: fakeExec,
    });
    const snap = await backend.snapshot();
    expect(snap.workspaces).toHaveLength(1);
    expect(snap.workspaces[0]).toMatchObject({
      workspaceID: plainSshWorkspaceId,
      label: "Ubuntu VPS",
    });
    expect(snap.panes[0]?.cwd).toBe("/home/deploy");
    const firstPaneId = snap.panes[0]!.paneID;

    const wsActions = backend.workspaceActions();
    const created = await wsActions.createTerminalTab(plainSshWorkspaceId, "Deploy", "/srv/app");
    expect(created.rootPane.paneID).toBe("ssh:pane:2");
    await backend.paneActions().renameTab!(created.tab.tabID, "Release");
    expect((await backend.snapshot()).tabs[1]?.label).toBe("Release");

    expect(await backend.homeFolder()).toBe("/home/deploy");

    await backend.paneActions().closePane(firstPaneId);
    expect((await backend.snapshot()).tabs).toHaveLength(1);

    backend.close();
  });

  it("shares pending readiness across concurrent opens, buffers writes during connect, and isolates subscriber detach", async () => {
    const fakeExec: SshCommandExecutor = {
      connectionEpoch: () => 1,
      connectedAt: () => 1000,
      exec: vi.fn(async (): Promise<ExecCommandResult> => ({
        stdout: [
          plainSshDiscoveryBegin,
          "home=/home/deploy",
          "cwd=/home/deploy",
          "shell=/bin/bash",
          "os=Linux",
          plainSshDiscoveryEnd,
        ].join("\n"),
        stderr: "",
        exitCode: 0,
      })),
      close: vi.fn(),
    };

    const client = new FakePtyClient();
    let resolveConnect!: (c: Client) => void;
    const connectSpy = vi.fn(
      async (): Promise<Client> =>
        new Promise<Client>((resolve) => {
          resolveConnect = resolve;
        }),
    );

    const backend = new PlainSshHostBackend(sampleConfig, samplePolicy, {
      hostLabel: "Ubuntu VPS",
      executor: fakeExec,
      connect: connectSpy,
    });
    const snap = await backend.snapshot();
    const pane = snap.panes[0]!;

    const sink1Data: string[] = [];
    const sink2Data: string[] = [];

    // Open view 1 (pending while connect is unresolved)
    const open1 = backend.openTerminal(
      pane,
      { cols: 80, rows: 24 },
      { data: (b) => sink1Data.push(Buffer.from(b).toString("utf8")), exit: () => {} },
    );
    // Open view 2 concurrently BEFORE connect resolves
    const open2 = backend.openTerminal(
      pane,
      { cols: 100, rows: 30 },
      { data: (b) => sink2Data.push(Buffer.from(b).toString("utf8")), exit: () => {} },
    );
    // Send input BEFORE connect resolves (must buffer and flush on readiness, never drop!)
    const pendingSend = backend.sendText(pane.paneID, "echo early\n");

    resolveConnect(client as unknown as Client);
    const [h1, h2] = await Promise.all([open1, open2]);
    await pendingSend;

    expect(connectSpy).toHaveBeenCalledTimes(1);
    const channel = client.channels[0]!;
    expect(channel.writes.join("")).toContain("echo early\n");

    // Closing the older view 1 handle MUST NOT detach the newer view 2 subscriber!
    h1.close();
    channel.emit("data", Buffer.from("for-view-2\n"));
    await new Promise((r) => setTimeout(r, 25));
    expect(sink2Data.join("")).toContain("for-view-2\n");

    h2.close();
    backend.close();
  });
});
