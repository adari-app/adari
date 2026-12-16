import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Client, ClientChannel } from "ssh2";
import { describe, expect, it, vi } from "vitest";

import { SshCommandPool, type ExecCommandResult, type SshCommandExecutor } from "../src/main/backends/ssh-exec";
import { TmuxHostBackend } from "../src/main/backends/tmux-backend";
import { RequestTimedOutError } from "../src/main/herdr/errors";
import { MemoryPinStore, PinningHostKeyPolicy } from "../src/main/herdr/host-key-pinning";
import type { SshHostConfig } from "../src/main/herdr/ssh";
import { HostRegistry } from "../src/main/hosts";
import {
  inferTmuxAgent,
  inferTmuxAgentStatus,
  parseTmuxListPanes,
  tmuxAttachCommand,
  tmuxCapturePaneCommand,
  tmuxKillPaneCommand,
  tmuxListPanesCommand,
  tmuxNewSessionCommand,
  tmuxNewWindowCommand,
  tmuxNoServerSentinel,
  tmuxPanesToTopology,
  tmuxRenameSessionCommand,
  tmuxRenameWindowCommand,
  tmuxSendKeysCommand,
  tmuxSplitPaneCommand,
  tmuxZoomPaneCommand,
  type TmuxPaneRecord,
} from "../src/shared/backends/tmux";

const sampleConfig: SshHostConfig = {
  host: "vps.example.com",
  port: 22,
  username: "ubuntu",
  auth: "password",
  privateKeyPath: "",
  herdrSession: "default",
};

const samplePolicy = new PinningHostKeyPolicy(new MemoryPinStore());

function row(sep: string, fields: string[]): string {
  return fields.join(sep);
}

/** Creates an isolated fake `tmux` binary in a per-test temp dir to test exact shell behavior. */
function makeFakeTmuxEnv(state: {
  panes: Record<string, string>; // paneId -> "session|window|pane"
  allowGrouped?: boolean;
}) {
  const dir = mkdtempSync(path.join(tmpdir(), "adari-tmux-stub-"));
  const binDir = path.join(dir, "bin");
  const logFile = path.join(dir, "tmux.log");
  const bufDir = path.join(dir, "bufs");
  const deliveredFile = path.join(dir, "delivered.bin");
  const keysFile = path.join(dir, "keys.log");
  const stateFile = path.join(dir, "state.json");
  spawnSync("mkdir", ["-p", binDir, bufDir]);
  writeFileSync(stateFile, JSON.stringify({ panes: state.panes, allowGrouped: state.allowGrouped ?? true }), "utf8");

  const scriptPath = path.join(binDir, "tmux");
  const stub = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
const cmd = args[0];
if (cmd === "display-message") {
  const ti = args.indexOf("-t");
  const target = ti >= 0 ? args[ti + 1] : "";
  const val = state.panes[target];
  if (!val) { process.stderr.write("can't find pane: " + target + "\\n"); process.exit(1); }
  process.stdout.write(val + "\\n");
  process.exit(0);
}
if (cmd === "load-buffer") {
  const bi = args.indexOf("-b");
  const bname = bi >= 0 ? args[bi + 1] : "default";
  const data = fs.readFileSync(0);
  fs.writeFileSync(path.join(${JSON.stringify(bufDir)}, bname), data);
  process.exit(0);
}
if (cmd === "paste-buffer") {
  const bi = args.indexOf("-b");
  const bname = bi >= 0 ? args[bi + 1] : "default";
  const ti = args.indexOf("-t");
  const target = ti >= 0 ? args[ti + 1] : "";
  if (!state.panes[target]) { process.stderr.write("can't find pane\\n"); process.exit(1); }
  const bpath = path.join(${JSON.stringify(bufDir)}, bname);
  const data = fs.readFileSync(bpath);
  fs.appendFileSync(${JSON.stringify(deliveredFile)}, data);
  if (args.includes("-d")) fs.unlinkSync(bpath);
  process.exit(0);
}
if (cmd === "delete-buffer") {
  const bi = args.indexOf("-b");
  const bname = bi >= 0 ? args[bi + 1] : "default";
  try { fs.unlinkSync(path.join(${JSON.stringify(bufDir)}, bname)); } catch {}
  process.exit(0);
}
if (cmd === "send-keys") {
  const ti = args.indexOf("-t");
  const target = ti >= 0 ? args[ti + 1] : "";
  if (!state.panes[target]) { process.stderr.write("can't find pane\\n"); process.exit(1); }
  fs.appendFileSync(${JSON.stringify(keysFile)}, args.slice(ti + 2).join(" ") + "\\n");
  process.exit(0);
}
if (cmd === "new-session") {
  if (!state.allowGrouped) process.exit(1);
  process.exit(0);
}
if (cmd === "set-option" || cmd === "select-window" || cmd === "select-pane" || cmd === "attach-session" || cmd === "kill-session") {
  process.exit(0);
}
process.exit(0);
`;
  writeFileSync(scriptPath, stub, "utf8");
  chmodSync(scriptPath, 0o755);

  const run = (posixCmd: string) => {
    const inner = posixCmd.slice("/bin/sh -c '".length, -1);
    return spawnSync("/bin/sh", ["-c", inner], {
      encoding: "utf8",
      env: {
        HOME: dir,
        XDG_CONFIG_HOME: path.join(dir, ".config"),
        PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      },
    });
  };

  return {
    dir,
    run,
    readDelivered: () => {
      try {
        return readFileSync(deliveredFile);
      } catch {
        return Buffer.alloc(0);
      }
    },
    readKeys: () => {
      try {
        return readFileSync(keysFile, "utf8");
      } catch {
        return "";
      }
    },
    readLog: () => {
      try {
        return readFileSync(logFile, "utf8");
      } catch {
        return "";
      }
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("tmux parser and topology mapping", () => {
  it("parses unit-separator and tab-delimited tmux list-panes output including spaces and dead panes", () => {
    const sep = "\x1f";
    const stdout = [
      row(sep, ["$0", "api server", "1", "@1", "0", "claude", "1", "%1", "0", "1", "0", "120", "40", "claude", "/srv/my app", "Claude Code"]),
      row(sep, ["$0", "api server", "1", "@1", "0", "claude", "1", "%2", "1", "0", "0", "120", "40", "zsh", "/srv/my app", "shell"]),
      row(sep, ["$1", "ops", "0", "@2", "0", "deploy", "1", "%3", "0", "1", "1", "80", "24", "codex", "/var/log/ops", "Codex CLI"]),
    ].join("\n");

    const parsed = parseTmuxListPanes(stdout);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({
      sessionId: "$0",
      sessionName: "api server",
      sessionAttached: true,
      windowId: "@1",
      windowIndex: 0,
      windowName: "claude",
      windowActive: true,
      paneId: "%1",
      paneIndex: 0,
      paneActive: true,
      paneDead: false,
      width: 120,
      height: 40,
      currentCommand: "claude",
      currentPath: "/srv/my app",
      title: "Claude Code",
    });
    expect(parsed[2]?.paneDead).toBe(true);

    const tabLine = row("\t", ["$2", "dev", "0", "@3", "1", "main", "1", "%9", "0", "1", "0", "100", "30", "opencode", "/home/ubuntu", "opencode"]);
    const tabParsed = parseTmuxListPanes(tabLine);
    expect(tabParsed).toHaveLength(1);
    expect(tabParsed[0]?.paneId).toBe("%9");
    expect(tabParsed[0]?.currentCommand).toBe("opencode");
  });

  it("handles the no-server sentinel and empty output cleanly", () => {
    expect(parseTmuxListPanes(`${tmuxNoServerSentinel}\n`)).toEqual([]);
    expect(parseTmuxListPanes("   \n")).toEqual([]);
  });

  it("infers AI agents from currentCommand, paneTitle, and screen tail", () => {
    expect(inferTmuxAgent("claude", "")).toBe("claude");
    expect(inferTmuxAgent("node", "Claude Code - api")).toBe("claude");
    expect(inferTmuxAgent("codex", "")).toBe("codex");
    expect(inferTmuxAgent("opencode", "")).toBe("opencode");
    expect(inferTmuxAgent("agy", "")).toBe("agy");
    expect(inferTmuxAgent("grok", "")).toBe("grok");
    expect(inferTmuxAgent("bash", "ubuntu@vps")).toBeUndefined();
    expect(inferTmuxAgent("node", "work", "Claude Code\nShift+Tab to cycle")).toBe("claude");
  });

  it("infers working, blocked, idle, and exited status from pane screen text", () => {
    expect(inferTmuxAgentStatus(true, "done")).toBe("exited");
    expect(inferTmuxAgentStatus(false, "\x1b[33mDo you want to run this command? [y/N]\x1b[0m")).toBe("blocked");
    expect(inferTmuxAgentStatus(false, "⠙ Thinking...")).toBe("working");
    expect(inferTmuxAgentStatus(false, "Ready.\n❯ ")).toBe("idle");
  });

  it("maps tmux sessions, windows, and panes into SessionTopology", () => {
    const panes: TmuxPaneRecord[] = [
      {
        sessionId: "$0",
        sessionName: "backend",
        sessionAttached: true,
        windowId: "@1",
        windowIndex: 0,
        windowName: "api",
        windowActive: true,
        paneId: "%1",
        paneIndex: 0,
        paneActive: true,
        paneDead: false,
        width: 120,
        height: 40,
        currentCommand: "claude",
        currentPath: "/srv/api",
        title: "Claude Code",
      },
      {
        sessionId: "$0",
        sessionName: "backend",
        sessionAttached: true,
        windowId: "@1",
        windowIndex: 0,
        windowName: "api",
        windowActive: true,
        paneId: "%2",
        paneIndex: 1,
        paneActive: false,
        paneDead: false,
        width: 120,
        height: 40,
        currentCommand: "bash",
        currentPath: "/srv/api",
        title: "shell",
      },
    ];

    const topo = tmuxPanesToTopology(panes, new Map([["%1", "Thinking..."]]));
    expect(topo.workspaces).toHaveLength(1);
    expect(topo.workspaces[0]).toMatchObject({
      workspaceID: "tmux:ws:$0",
      label: "backend",
      activeTabID: "tmux:tab:@1",
    });
    expect(topo.panes[0]?.cwd).toBe("/srv/api");
    expect(topo.tabs).toHaveLength(1);
    expect(topo.panes).toHaveLength(2);
    expect(topo.panes[0]).toMatchObject({
      paneID: "%1",
      agent: "claude",
      agentStatus: "working",
    });
    expect(topo.panes[1]?.agent).toBeUndefined();
    expect(topo.agents).toHaveLength(1);
    expect(topo.agents[0]).toMatchObject({ agent: "claude", paneID: "%1", agentStatus: "working" });
  });
});

describe("tmux command builders, fail-closed targeting, and byte-exact delivery", () => {
  it("builds safe single-quoted POSIX commands for all tmux operations", () => {
    const cmds = [
      tmuxListPanesCommand(),
      tmuxCapturePaneCommand("%1", 120),
      tmuxSendKeysCommand("%1", "hello", ["Enter", "C-c", "Escape"], { sessionId: "$0", windowId: "@1" }),
      tmuxNewSessionCommand("my work", "/srv/my app"),
      tmuxNewWindowCommand("$0", "tests", "/srv/my app"),
      tmuxSplitPaneCommand("%1", "right", "/srv/my app"),
      tmuxRenameSessionCommand("$0", "prod box"),
      tmuxRenameWindowCommand("@1", "logs"),
      tmuxKillPaneCommand("%2"),
      tmuxZoomPaneCommand("%1"),
      tmuxAttachCommand({ sessionId: "$0", windowId: "@1", paneId: "%1" }),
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

  it("rejects invalid tmux target IDs and disallowed key names", () => {
    expect(() => tmuxCapturePaneCommand("%1; rm -rf /")).toThrow();
    expect(() => tmuxKillPaneCommand("$(whoami)")).toThrow();
    expect(() => tmuxNewWindowCommand("$0;id")).toThrow();
    expect(() => tmuxRenameWindowCommand("@1\nid", "ok")).toThrow();
    expect(() => tmuxSendKeysCommand("%1", "", ["NotARealKey;id"])).toThrow();
  });

  it("fails closed on vanished panes and mismatched session/window bindings with zero bytes written", () => {
    const env = makeFakeTmuxEnv({
      panes: {
        "%2": "$0|@2|%2", // %1 vanished; %2 is in window @2
      },
    });
    try {
      // Vanished pane attach -> nonzero exit, never calls attach-session
      const vanishedAttach = env.run(tmuxAttachCommand({ sessionId: "$0", windowId: "@1", paneId: "%1" }));
      expect(vanishedAttach.status).not.toBe(0);
      expect(env.readLog()).not.toContain("attach-session");

      // Vanished pane send -> nonzero exit, zero bytes delivered
      const vanishedSend = env.run(tmuxSendKeysCommand("%1", "secret payload", ["Enter"], { sessionId: "$0", windowId: "@1" }));
      expect(vanishedSend.status).not.toBe(0);
      expect(env.readDelivered().length).toBe(0);
      expect(env.readKeys()).toBe("");

      // Mismatched window binding (requested @1, pane %2 is actually in @2) -> fails closed, zero bytes
      const mismatchAttach = env.run(tmuxAttachCommand({ sessionId: "$0", windowId: "@1", paneId: "%2" }));
      expect(mismatchAttach.status).not.toBe(0);
      const mismatchSend = env.run(tmuxSendKeysCommand("%2", "wrong window", ["Enter"], { sessionId: "$0", windowId: "@1" }));
      expect(mismatchSend.status).not.toBe(0);
      expect(env.readDelivered().length).toBe(0);
      expect(env.readKeys()).toBe("");

      // Matching pane attach uses grouped session so another client changing focus does not redirect our view
      const okAttach = env.run(tmuxAttachCommand({ sessionId: "$0", windowId: "@2", paneId: "%2" }));
      expect(okAttach.status).toBe(0);
      const log = env.readLog();
      expect(log).toContain('"new-session","-d","-t","$0"');
      expect(log).toContain("destroy-unattached");
      expect(log).toContain("attach-session");
    } finally {
      env.cleanup();
    }
  });

  it("delivers literal bytes verbatim for semicolons, trailing newlines, quotes, backslashes, and $()", () => {
    const cases: { name: string; text: string; keys: string[] }[] = [
      { name: "single semicolon", text: ";", keys: [] },
      { name: "trailing semicolon", text: "echo hi;", keys: [] },
      { name: "multiline trailing LF", text: "line 1\nline 2\n", keys: [] },
      { name: "quotes backslashes $() + Enter", text: 'it\'s "quoted" \\ $(whoami)\n', keys: ["Enter"] },
    ];

    for (const tc of cases) {
      const env = makeFakeTmuxEnv({ panes: { "%1": "$0|@1|%1" } });
      try {
        const res = env.run(tmuxSendKeysCommand("%1", tc.text, tc.keys, { sessionId: "$0", windowId: "@1" }));
        expect(res.status, `${tc.name}: ${res.stderr}`).toBe(0);
        expect(env.readDelivered().toString("utf8"), tc.name).toBe(tc.text);
        if (tc.keys.length > 0) {
          expect(env.readKeys().trim(), tc.name).toBe("Enter");
        } else {
          expect(env.readKeys(), tc.name).toBe("");
        }
      } finally {
        env.cleanup();
      }
    }
  });
});

describe("SshCommandPool exit status, channel-open isolation, and bounded concurrency", () => {
  it("rejects statusless close, signal termination, and post-dispatch timeout (mayHaveLanded=true)", async () => {
    class MockClient extends EventEmitter {
      ended = false;
      mode: "statusless" | "signal" | "hang" | "refuse" = "statusless";
      exec(_cmd: string, cb: (err: Error | undefined, ch: ClientChannel) => void): this {
        if (this.mode === "refuse") {
          const err = Object.assign(new Error("Channel open failure"), { reason: 1 });
          cb(err, undefined as unknown as ClientChannel);
          return this;
        }
        const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: vi.fn() });
        cb(undefined, ch as unknown as ClientChannel);
        if (this.mode === "statusless") {
          queueMicrotask(() => ch.emit("close"));
        } else if (this.mode === "signal") {
          queueMicrotask(() => {
            ch.emit("exit", null, "TERM");
            ch.emit("close");
          });
        }
        return this;
      }
      end(): this {
        this.ended = true;
        return this;
      }
    }

    const client = new MockClient();
    const pool = new SshCommandPool(sampleConfig, samplePolicy, async () => client as unknown as Client);

    // 1. Statusless channel close -> must reject (never resolve exitCode: 0)
    client.mode = "statusless";
    await expect(pool.exec("echo hi", 2000)).rejects.toThrow(/without an exit status/i);

    // 2. Signal termination -> must reject
    client.mode = "signal";
    await expect(pool.exec("echo hi", 2000)).rejects.toThrow(/signal TERM/i);

    // 3. CHANNEL_OPEN_FAILURE -> rejects only this exec, does NOT destroy healthy SSH client
    client.mode = "refuse";
    await expect(pool.exec("echo hi", 2000)).rejects.toThrow(/Channel open failure/i);
    expect(client.ended).toBe(false);
    expect(pool.connectionEpoch()).toBe(1);

    // 4. Post-dispatch timeout -> RequestTimedOutError with mayHaveLanded === true
    client.mode = "hang";
    try {
      await pool.exec("sleep 10", 40);
      expect.unreachable("should have timed out");
    } catch (error) {
      expect(error).toBeInstanceOf(RequestTimedOutError);
      expect((error as RequestTimedOutError).mayHaveLanded).toBe(true);
    }
    pool.close();
  });

  it("caps capture-pane concurrency <= 4 across 12 panes on a 10-channel-limit server and publishes non-null connectionEpoch", async () => {
    let activeChannels = 0;
    let peakChannels = 0;
    const maxServerChannels = 10;

    const rows = Array.from({ length: 12 }, (_, idx) =>
      row("\t", [
        "$0", "vps", "1", "@1", "0", "agents", "1", `%${idx + 1}`, String(idx), idx === 0 ? "1" : "0", "0",
        "100", "30", "claude", "/srv/app", `Claude ${idx + 1}`,
      ]),
    ).join("\n");

    class LimitedClient extends EventEmitter {
      ended = false;
      exec(cmd: string, cb: (err: Error | undefined, ch: ClientChannel) => void): this {
        if (activeChannels >= maxServerChannels) {
          cb(Object.assign(new Error("MaxSessions reached"), { reason: 1 }), undefined as unknown as ClientChannel);
          return this;
        }
        activeChannels += 1;
        peakChannels = Math.max(peakChannels, activeChannels);
        const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: vi.fn() });
        cb(undefined, ch as unknown as ClientChannel);
        setTimeout(() => {
          const out = cmd.includes("list-panes") ? rows : "Thinking...\n";
          ch.emit("data", Buffer.from(out));
          ch.emit("exit", 0);
          ch.emit("close", 0);
          activeChannels -= 1;
        }, 10);
        return this;
      }
      end(): this {
        this.ended = true;
        return this;
      }
    }

    const limitedClient = new LimitedClient();
    const pool = new SshCommandPool(sampleConfig, samplePolicy, async () => limitedClient as unknown as Client);
    const backend = new TmuxHostBackend(sampleConfig, samplePolicy, { executor: pool });

    const registry = new HostRegistry(() => {});
    registry.add(
      { id: "h-vps", name: "Linux VPS", address: "ubuntu@vps.example.com", kind: "ssh", platform: null },
      backend,
    );
    await registry.refresh("h-vps");

    expect(peakChannels).toBeLessThanOrEqual(4);
    expect(limitedClient.ended).toBe(false);
    const [view] = registry.list();
    expect(view?.state).toBe("connected");
    expect(view?.topology?.panes).toHaveLength(12);
    // First connected HostView must carry a real non-null connection epoch
    expect(registry.connection("h-vps")).toBe(1);
    expect(view?.connection).toBe(1);

    registry.stop();
    pool.close();
  });
});

describe("TmuxHostBackend", () => {
  it("rejects empty/incomplete list-panes output without the no-server sentinel", async () => {
    const fakeExec: SshCommandExecutor = {
      connectionEpoch: () => 1,
      connectedAt: () => 1000,
      exec: vi.fn(async (): Promise<ExecCommandResult> => ({ stdout: "   \n", stderr: "", exitCode: 0 })),
      close: vi.fn(),
    };
    const backend = new TmuxHostBackend(sampleConfig, samplePolicy, { executor: fakeExec });
    await expect(backend.snapshot()).rejects.toThrow(/incomplete/i);
  });

  it("drives snapshot, screen capture, prompts, workspace/tab/pane mutations, and terminal attach", async () => {
    const executed: string[] = [];
    const listOutput = row("\t", [
      "$0", "box", "1", "@1", "0", "claude", "1", "%1", "0", "1", "0", "120", "40", "claude", "/srv/app", "Claude Code",
    ]);
    const newSessionLine = row("\t", [
      "$2", "new-ws", "0", "@4", "0", "shell", "1", "%8", "0", "1", "0", "80", "24", "bash", "/srv/new", "shell",
    ]);
    const newWindowLine = row("\t", [
      "$0", "box", "1", "@5", "1", "logs", "0", "%9", "0", "1", "0", "80", "24", "bash", "/srv/app", "logs",
    ]);
    const splitPaneLine = row("\t", [
      "$0", "box", "1", "@1", "0", "claude", "1", "%10", "1", "0", "0", "60", "40", "bash", "/srv/app", "split",
    ]);

    const fakeExec: SshCommandExecutor = {
      connectionEpoch: () => 1,
      connectedAt: () => 1000,
      exec: vi.fn(async (command: string): Promise<ExecCommandResult> => {
        executed.push(command);
        if (command.includes("list-panes")) return { stdout: listOutput, stderr: "", exitCode: 0 };
        if (command.includes("capture-pane")) return { stdout: "Thinking...\n", stderr: "", exitCode: 0 };
        if (command.includes("new-session")) return { stdout: newSessionLine, stderr: "", exitCode: 0 };
        if (command.includes("new-window")) return { stdout: newWindowLine, stderr: "", exitCode: 0 };
        if (command.includes("split-window")) return { stdout: splitPaneLine, stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
      close: vi.fn(),
    };

    const backend = new TmuxHostBackend(sampleConfig, samplePolicy, { executor: fakeExec });
    const snap = await backend.snapshot();
    expect(snap.workspaces).toHaveLength(1);
    expect(snap.panes[0]?.agent).toBe("claude");

    expect(await backend.paneText("%1", 40)).toContain("Thinking");
    await backend.prompt("%1", "run tests");
    await backend.sendText("%1", "echo hi");
    await backend.sendInput("%1", "ls", ["Enter"]);
    await backend.agentKeys("%1", ["ctrl+c", "enter"]);

    const wsActions = backend.workspaceActions();
    const createdWs = await wsActions.createWorkspace!("new-ws", "/srv/new");
    expect(createdWs.workspace.workspaceID).toBe("tmux:ws:$2");
    expect(createdWs.tab.tabID).toBe("tmux:tab:@4");
    expect(createdWs.rootPane.paneID).toBe("%8");

    const createdTab = await wsActions.createTerminalTab("tmux:ws:$0", "logs", "/srv/app");
    expect(createdTab.tab.tabID).toBe("tmux:tab:@5");
    expect(createdTab.rootPane.paneID).toBe("%9");

    const paneActions = backend.paneActions();
    const split = await paneActions.splitPane({
      workspaceId: "tmux:ws:$0",
      targetPaneId: "%1",
      direction: "right",
      cwd: "/srv/app",
      focus: true,
    });
    expect(split.paneID).toBe("%10");

    await paneActions.renameWorkspace!("tmux:ws:$0", "renamed");
    await paneActions.renameTab!("tmux:tab:@1", "main");
    await paneActions.zoomPane("%1", true);
    await paneActions.closePane("%1");

    expect(executed.length).toBeGreaterThanOrEqual(10);

    // Stale send after closePane (or to an unknown pane) MUST fail closed with ZERO remote execs
    const callsBeforeStale = executed.length;
    await expect(backend.sendText("%1", "should-never-send")).rejects.toThrow(/no longer present/i);
    await expect(backend.agentKeys("%999", ["Enter"])).rejects.toThrow(/no longer present/i);
    expect(executed.length).toBe(callsBeforeStale);

    backend.close();
  });

  it("caps capture-pane concurrency host-wide across overlapping snapshots and rejects mid-snapshot disconnects", async () => {
    const twelvePanes = Array.from({ length: 12 }, (_, i) =>
      row("\t", [
        "$0",
        "work",
        "1",
        `@1`,
        "0",
        "agent",
        "1",
        `%${i + 1}`,
        String(i),
        i === 0 ? "1" : "0",
        "0",
        "120",
        "40",
        "claude",
        "/srv/app",
        "Claude",
      ]),
    ).join("\n");

    let inFlightCaptures = 0;
    let peakCaptures = 0;
    let epoch: number | null = 1;
    let dropOnCapture = false;

    const fakeExec: SshCommandExecutor = {
      connectionEpoch: () => epoch,
      connectedAt: () => 1000,
      exec: vi.fn(async (command: string): Promise<ExecCommandResult> => {
        if (command.includes("list-panes")) return { stdout: twelvePanes, stderr: "", exitCode: 0 };
        if (command.includes("capture-pane")) {
          inFlightCaptures += 1;
          if (inFlightCaptures > peakCaptures) peakCaptures = inFlightCaptures;
          await new Promise((r) => setTimeout(r, 12));
          inFlightCaptures -= 1;
          if (dropOnCapture) {
            epoch = null;
            throw new Error("connection lost");
          }
          return { stdout: "Ready\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }),
      close: vi.fn(),
    };

    const backend = new TmuxHostBackend(sampleConfig, samplePolicy, { executor: fakeExec });
    // Two overlapping snapshots on the same host MUST share the host-wide cap of 4
    await Promise.all([backend.snapshot(), backend.snapshot()]);
    expect(peakCaptures).toBeLessThanOrEqual(4);

    // Dropping the SSH connection mid-capture MUST reject snapshot instead of returning connected with epoch null
    dropOnCapture = true;
    await expect(backend.snapshot()).rejects.toThrow(/disconnected/i);
    backend.close();
  });

  it("verifies real tmux 3.8 grouped attach, auto-destroy, and compact (<800B) script on an isolated server", () => {
    const tmuxCheck = spawnSync("tmux", ["-V"], { encoding: "utf8" });
    if (tmuxCheck.status !== 0) return;

    const tmpDir = mkdtempSync(path.join("/tmp", "atx-"));
    const env: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmpDir, TERM: "xterm-256color" };
    delete env["TMUX"];
    try {
      const start = spawnSync("tmux", ["new-session", "-d", "-s", "main", "-n", "work"], { encoding: "utf8", env });
      expect(start.status).toBe(0);

      const list = spawnSync("tmux", ["list-panes", "-a", "-F", "#{session_id}|#{window_id}|#{pane_id}"], {
        encoding: "utf8",
        env,
      });
      expect(list.status).toBe(0);
      const [sessionId, windowId, paneId] = list.stdout.trim().split("|");
      expect(sessionId).toBeTruthy();
      expect(windowId).toBeTruthy();
      expect(paneId).toBeTruthy();

      const attachCmd = tmuxAttachCommand({ sessionId: sessionId!, windowId: windowId!, paneId: paneId! });
      expect(Buffer.byteLength(attachCmd, "utf8")).toBeLessThan(800);
      expect(attachCmd).toContain('attach-session -t "$G" ";" set-option -t "$G" destroy-unattached on');
      const inner = attachCmd.slice("/bin/sh -c '".length, -1);
      expect(inner).not.toContain("\\");
      expect(inner).not.toContain("'");
      expect(inner).not.toContain("!");
      expect(inner).not.toContain("\n");

      // Run real grouped attach inside a real pseudo-TTY via python3 openpty (works with non-TTY stdin),
      // appending `; detach-client` right after `destroy-unattached on` so it detaches immediately and verifies auto-destroy.
      const testAttach = inner + ' ";" detach-client';
      const ptyRunner = [
        "import os, pty, select, subprocess, sys",
        "m, s = pty.openpty()",
        "p = subprocess.Popen(['/bin/sh', '-c', sys.argv[1]], stdin=s, stdout=s, stderr=s, close_fds=True)",
        "os.close(s)",
        "out = bytearray()",
        "while True:",
        "    r, _, _ = select.select([m], [], [], 4.0)",
        "    if not r: break",
        "    try:",
        "        chunk = os.read(m, 4096)",
        "        if not chunk: break",
        "        out.extend(chunk)",
        "    except OSError:",
        "        break",
        "os.close(m)",
        "rc = p.wait()",
        "sys.stdout.write(out.decode('utf8', 'replace'))",
        "sys.exit(rc)",
      ].join("\n");
      const attached = spawnSync("python3", ["-c", ptyRunner, testAttach], {
        encoding: "utf8",
        env,
        timeout: 8000,
      });
      expect(attached.status, `stdout=${attached.stdout} stderr=${attached.stderr}`).toBe(0);
      expect(attached.stdout + attached.stderr).not.toContain("can't find session");

      // Grouped session adari_att_* must have auto-destroyed upon detach, leaving only `main`
      const sessions = spawnSync("tmux", ["list-sessions", "-F", "#{session_name}"], { encoding: "utf8", env });
      expect(sessions.status).toBe(0);
      expect(sessions.stdout.trim().split("\n")).toEqual(["main"]);

      // Vanished pane fails closed cleanly on the real server
      const vanishedCmd = tmuxAttachCommand({ sessionId: sessionId!, windowId: windowId!, paneId: "%999" });
      const vanishedInner = vanishedCmd.slice("/bin/sh -c '".length, -1);
      const vanishedRun = spawnSync("/bin/sh", ["-c", vanishedInner], { encoding: "utf8", env });
      expect(vanishedRun.status).not.toBe(0);
    } finally {
      spawnSync("tmux", ["kill-server"], { env });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
