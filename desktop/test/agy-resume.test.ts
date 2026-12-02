// Antigravity CLI in the Resume chip, Restart, pane memory, and core argv parsing:
// `<start> --conversation <uuid>` with a configured plain start command or `agy`,
// refused for any non-UUID id, missing id, or non-plain start command.

import { afterEach, describe, expect, it, vi } from "vitest";

import { CoreAgentKind } from "../src/main/herdr/core-projection";
import { restartAgent } from "../src/main/herdr/restart";
import { decodeSessionTopology } from "../src/main/herdr/wire";
import { restartCommand, restartSessionKnown } from "../src/shared/agent-restart";
import type { HostView } from "../src/shared/ipc-contract";
import {
  PaneLife,
  resumeCommand,
  resumeOffer,
  resumeStartCommand,
  resumeTitle,
  type PaneAgentMemory,
} from "../src/shared/pane-life";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { absentStartCommands, parseStartCommands, startCommandsWith, type AgentStartCommands } from "../src/shared/start-commands";
import { HookHost, elements } from "./support/fake-hooks";
import { agentState, bindingFor, claudeID, fakeMachine, grokID } from "./support/restart-machine";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

const conversationID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const codexID = "019a3c2e-7d41-7b20-9f3e-2c1d0e9f8a7b";
const cursorID = "3f2a9c1e-7b4d-4e8a-9c21-5d6e7f8a9b0c";

const encode = (text: string) => new TextEncoder().encode(text);
const commandsFile = (object: unknown) => parseStartCommands(encode(JSON.stringify(object)));

const agySession = (value: string, kind = "id") => ({
  source: "herdr:antigravity_cli",
  agent: "agy",
  kind,
  value,
});

const agyMemory = (value: string | null = conversationID, sessionKind = "id"): PaneAgentMemory => ({
  kind: "agy",
  title: "Antigravity CLI",
  terminalID: "t1",
  session: value === null ? null : agySession(value, sessionKind),
});

const badIDs = [
  "",
  "-c",
  "--continue",
  "--latest",
  "--conversation",
  "latest",
  "abc12345",
  "6f1c2a3b4d5e4f608a7b9c0d1e2f3a4b",
  "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4",
  "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4bx",
  "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4g",
  `-${conversationID}`,
  `${conversationID}\nls`,
  `${conversationID}; echo x`,
  "../6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3",
];

const nonPlainStarts = [
  "agy; echo x",
  "agy && echo x",
  "agy | tee x",
  "agy 'work'",
  'agy "work"',
  "agy $(echo x)",
  "agy\necho x",
  "  agy",
  "agy  --model x",
  "=agy",
];

function agyTopology(options: { running: boolean; session?: string | null; terminal?: string }) {
  const terminal = options.terminal ?? "t1";
  return decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [{ workspace_id: "w1", number: 1, label: "demo", focused: true, pane_count: 1, tab_count: 1, active_tab_id: "w1:t1", agent_status: options.running ? "idle" : "unknown" }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "main", focused: true, pane_count: 1, agent_status: options.running ? "idle" : "unknown" }],
    panes: [
      {
        pane_id: "p1",
        terminal_id: terminal,
        workspace_id: "w1",
        tab_id: "w1:t1",
        focused: false,
        cwd: "/tmp/demo/work",
        ...(options.running ? { agent: "agy", display_agent: "Antigravity CLI" } : {}),
        agent_status: options.running ? "idle" : "unknown",
        revision: 1,
      },
    ],
    layouts: [],
    agents: options.running
      ? [
          {
            pane_id: "p1",
            agent: "agy",
            agent_status: "idle",
            terminal_id: terminal,
            ...(options.session !== undefined && options.session !== null ? { agent_session: agySession(options.session) } : {}),
          },
        ]
      : [],
  });
}

describe("Antigravity CLI Resume chip", () => {
  it("builds <start> --conversation <uuid> with no configured start command and with a plain configured one", () => {
    expect(resumeStartCommand("agy", absentStartCommands)).toBe("agy");
    expect(resumeCommand(agyMemory(), absentStartCommands)).toBe(`agy --conversation ${conversationID}`);
    expect(resumeTitle(agyMemory())).toBe("Resume 6f1c2a3b");
    expect(resumeOffer(agyMemory(), absentStartCommands)).toEqual({
      title: "Resume 6f1c2a3b",
      command: `agy --conversation ${conversationID}`,
    });

    // Other agents configured, agy not configured: uses agy executable.
    expect(resumeCommand(agyMemory(), commandsFile({ claude: "cl" }))).toBe(`agy --conversation ${conversationID}`);

    // Configured plain start command for agy.
    expect(resumeCommand(agyMemory(), commandsFile({ agy: "~/bin/agy --model gemini-4-neon-high" }))).toBe(
      `~/bin/agy --model gemini-4-neon-high --conversation ${conversationID}`,
    );
    expect(resumeCommand(agyMemory(), commandsFile({ agy: "agy-dev" }))).toBe(`agy-dev --conversation ${conversationID}`);

    // Uppercase UUID accepted as-is.
    const upper = conversationID.toUpperCase();
    expect(resumeCommand(agyMemory(upper), absentStartCommands)).toBe(`agy --conversation ${upper}`);
    expect(resumeTitle(agyMemory(upper))).toBe("Resume 6F1C2A3B");
  });

  it("extracts the conversation UUID from an Antigravity transcript path", () => {
    for (const file of ["transcript_full.jsonl", "transcript.jsonl"]) {
      const path = `/Users/fixture/.gemini/antigravity-cli/brain/${conversationID}/.system_generated/logs/${file}`;
      expect(resumeCommand(agyMemory(path, "path"), absentStartCommands)).toBe(`agy --conversation ${conversationID}`);
      expect(resumeTitle(agyMemory(path, "path"))).toBe("Resume 6f1c2a3b");
    }
    expect(resumeCommand(agyMemory("/Users/fixture/.gemini/antigravity-cli/brain/not-a-uuid/.system_generated/logs/transcript.jsonl", "path"), absentStartCommands)).toBeNull();
  });

  it("gives no chip for a non-UUID id, no id, or a non-plain or unreadable start command", () => {
    expect(resumeCommand(agyMemory(null), absentStartCommands)).toBeNull();
    expect(resumeTitle(agyMemory(null))).toBeNull();
    expect(resumeOffer(agyMemory(null), absentStartCommands)).toBeNull();
    expect(resumeCommand(agyMemory(conversationID, "folder"), absentStartCommands)).toBeNull();

    for (const bad of badIDs) {
      expect(resumeCommand(agyMemory(bad), absentStartCommands), bad).toBeNull();
      expect(resumeTitle(agyMemory(bad)), bad).toBeNull();
      expect(resumeOffer(agyMemory(bad), absentStartCommands), bad).toBeNull();
    }

    for (const start of nonPlainStarts) {
      expect(resumeCommand(agyMemory(), commandsFile({ agy: start })), start).toBeNull();
      expect(resumeCommand(agyMemory(), startCommandsWith({ type: "read" }, { agy: start })), start).toBeNull();
    }

    expect(resumeCommand(agyMemory(), null)).toBeNull();
    expect(resumeCommand(agyMemory(), startCommandsWith({ type: "malformed", reason: "not JSON" }))).toBeNull();
    expect(resumeCommand(agyMemory(), startCommandsWith({ type: "unreadable", reason: "offline" }))).toBeNull();
    expect(resumeCommand(agyMemory(), startCommandsWith({ type: "read" }, {}, { agy: "its command has a control character" }))).toBeNull();
  });

  it("keeps other agents' resume lines unchanged", () => {
    expect(resumeCommand({ kind: "claude", title: "Claude", terminalID: "t1", session: { source: "herdr:claude", agent: "claude", kind: "id", value: claudeID } }, commandsFile({ claude: "cl" }))).toBe(
      `cl --resume ${claudeID}`,
    );
    expect(resumeCommand({ kind: "codex", title: "Codex", terminalID: "t1", session: { source: "herdr:codex", agent: "codex", kind: "id", value: codexID } }, absentStartCommands)).toBe(
      `codex resume ${codexID} --no-daemon`,
    );
    expect(resumeCommand({ kind: "grok", title: "Grok", terminalID: "t1", session: { source: "herdr:grok", agent: "grok", kind: "id", value: cursorID } }, absentStartCommands)).toBe(
      `grok --resume ${cursorID}`,
    );
    expect(resumeCommand({ kind: "cursor", title: "Cursor", terminalID: "t1", session: null, followed: cursorID }, absentStartCommands)).toBe(`cursor agent --resume ${cursorID}`);
  });
});

describe("Antigravity CLI pane memory and Composer chip", () => {
  it("remembers the conversation id reported by Herdr and keeps it after exit in the same terminal", () => {
    const life = new PaneLife();
    const route = { id: "host-a", address: "user@host-a:22" };
    // Plain start: first snapshot has no session, second carries Herdr's hook id, third drops it while still running.
    life.observeHosts([{ ...route, state: "connected", topology: agyTopology({ running: true, session: null }) }]);
    expect(life.memory(route, "p1")?.session).toBeNull();

    life.observeHosts([{ ...route, state: "connected", topology: agyTopology({ running: true, session: conversationID }) }]);
    life.observeHosts([{ ...route, state: "connected", topology: agyTopology({ running: true, session: null }) }]);
    expect(life.memory(route, "p1")).toMatchObject({
      kind: "agy",
      title: "Antigravity CLI",
      terminalID: "t1",
      session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: conversationID },
    });

    const exitedTopo = agyTopology({ running: false, terminal: "t1" });
    life.observeHosts([{ ...route, state: "connected", topology: exitedTopo }]);
    const exited = life.exited(route, exitedTopo.panes[0]!, exitedTopo);
    expect(resumeOffer(exited, absentStartCommands)).toEqual({
      title: "Resume 6f1c2a3b",
      command: `agy --conversation ${conversationID}`,
    });

    // Different terminal in the pane: no chip.
    const otherTerminal = agyTopology({ running: false, terminal: "t9" });
    expect(life.exited(route, otherTerminal.panes[0]!, otherTerminal)).toBeNull();
  });
});

const { Composer } = await import("../src/renderer/components/MainPane");
const { handoffStore } = await import("../src/renderer/handoff/handoff-state");
const { composerDrafts } = await import("../src/renderer/components/composer-drafts");
const { startCommandsStore } = await import("../src/renderer/components/resume");

describe("Antigravity CLI Resume chip in Composer", () => {
  afterEach(() => {
    handoffStore.reset();
    composerDrafts.clear();
    startCommandsStore.clear();
    vi.unstubAllGlobals();
  });

  const view = (topology: ReturnType<typeof agyTopology>): HostView => ({
    id: "host-a",
    name: "Workstation",
    kind: "ssh",
    address: "user@host-a:22",
    platform: null,
    state: "connected",
    error: null,
    fetchedAtMs: 0,
    topology,
  });
  const shellRow = { paneID: "p1", name: "zsh", kind: "shell", workspaceLabel: "demo", isAgent: false, glyph: "shell", cwd: "/tmp/demo/work" } as unknown as SidebarRow;
  const flush = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  const chip = (tree: unknown) => elements(tree).find((e) => e.type === "ResumeChip" || (typeof e.type === "function" && (e.type as { name: string }).name === "ResumeChip"));

  function setup(commands: AgentStartCommands) {
    const asked: string[] = [];
    const sends: unknown[] = [];
    vi.stubGlobal("window", {
      herdrDesktop: {
        startCommands: (hostId: string) => {
          asked.push(hostId);
          return Promise.resolve(commands);
        },
        sendToPane: (...args: unknown[]) => {
          sends.push(args);
          return Promise.resolve();
        },
      },
    });
    handoffStore.setHosts([view(agyTopology({ running: true, session: conversationID }))]);
    const exited = view(agyTopology({ running: false }));
    handoffStore.setHosts([exited]);
    return { asked, sends, exited };
  }

  it("loads start commands on exit, offers Resume, and fills the box without running it", async () => {
    const t = setup(commandsFile({ agy: "~/bin/agy" }));
    const box = new HookHost(Composer as (props: object) => unknown, { host: t.exited, row: shellRow });
    box.render();
    expect(t.asked).toEqual(["host-a"]);
    await flush();
    box.render();
    const shown = chip(box.tree)!;
    expect(shown.props["offer"]).toEqual({
      title: "Resume 6f1c2a3b",
      command: `~/bin/agy --conversation ${conversationID}`,
    });
    (shown.props["onFill"] as () => void)();
    expect(composerDrafts.get("host-a/p1").text).toBe(`~/bin/agy --conversation ${conversationID}`);
    expect(t.sends).toEqual([]);
  });
});

describe("Antigravity CLI Restart", () => {
  it("builds <start> --conversation <uuid> with and without a configured start command", () => {
    const session = agySession(conversationID);
    expect(restartSessionKnown("agy", session)).toBe(true);
    expect(restartCommand("agy", session, absentStartCommands)).toBe(`agy --conversation ${conversationID}`);
    expect(restartCommand("agy", session, commandsFile({ claude: "cl" }))).toBe(`agy --conversation ${conversationID}`);
    expect(restartCommand("agy", session, commandsFile({ agy: "~/bin/agy --model gemini-4-neon-high" }))).toBe(
      `~/bin/agy --model gemini-4-neon-high --conversation ${conversationID}`,
    );

    const upper = conversationID.toUpperCase();
    expect(restartCommand("agy", agySession(upper), absentStartCommands)).toBe(`agy --conversation ${upper}`);

    const path = agySession(`/Users/fixture/.gemini/antigravity-cli/brain/${conversationID}/.system_generated/logs/transcript_full.jsonl`, "path");
    expect(restartCommand("agy", path, absentStartCommands)).toBe(`agy --conversation ${conversationID}`);
  });

  it("refuses non-UUID ids, missing session, and non-plain or unreadable start commands", () => {
    expect(restartSessionKnown("agy", null)).toBe(false);
    expect(restartCommand("agy", null, absentStartCommands)).toBeNull();
    for (const bad of badIDs) {
      expect(restartSessionKnown("agy", agySession(bad)), bad).toBe(false);
      expect(restartCommand("agy", agySession(bad), absentStartCommands), bad).toBeNull();
    }
    const session = agySession(conversationID);
    for (const start of nonPlainStarts) {
      expect(restartCommand("agy", session, commandsFile({ agy: start })), start).toBeNull();
      expect(restartCommand("agy", session, startCommandsWith({ type: "read" }, { agy: start })), start).toBeNull();
    }
    expect(restartCommand("agy", session, null)).toBeNull();
    expect(restartCommand("agy", session, startCommandsWith({ type: "malformed", reason: "not JSON" }))).toBeNull();
    expect(restartCommand("agy", session, startCommandsWith({ type: "unreadable", reason: "offline" }))).toBeNull();
  });

  it("sends /exit, Return, then <start> --conversation <uuid> and Return once the shell shows", async () => {
    const agy = agentState({ kind: "agy", session: agySession(conversationID) });
    const withDefault = fakeMachine(agy, { commands: absentStartCommands });
    expect(await restartAgent(withDefault.site, "w1:p1", bindingFor(agy, "Antigravity CLI"))).toBeNull();
    expect(withDefault.writes).toEqual([
      ["sendText", "w1:p1", "/exit"],
      ["agentKeys", "w1:p1", ["Enter"]],
      ["sendInput", "w1:p1", `agy --conversation ${conversationID}`, ["Enter"]],
    ]);

    const withConfigured = fakeMachine(agy, { commands: commandsFile({ agy: "agy-dev" }) });
    expect(await restartAgent(withConfigured.site, "w1:p1", bindingFor(agy, "Antigravity CLI"))).toBeNull();
    expect(withConfigured.writes).toEqual([
      ["sendText", "w1:p1", "/exit"],
      ["agentKeys", "w1:p1", ["Enter"]],
      ["sendInput", "w1:p1", `agy-dev --conversation ${conversationID}`, ["Enter"]],
    ]);
  });

  it("keeps other agents' restart lines unchanged", () => {
    expect(restartCommand("claude", { source: "herdr:claude", agent: "claude", kind: "id", value: claudeID }, commandsFile({ claude: "cl" }))).toBe(
      `cl --resume ${claudeID}`,
    );
    expect(restartCommand("codex", { source: "herdr:codex", agent: "codex", kind: "id", value: codexID }, absentStartCommands)).toBe(
      `codex resume ${codexID} --no-daemon`,
    );
    expect(restartCommand("grok", { source: "herdr:grok", agent: "grok", kind: "id", value: grokID }, absentStartCommands)).toBe(
      `grok --resume ${grokID}`,
    );
  });
});

describe("CoreAgentKind.session for Antigravity CLI", () => {
  const terminal = (argv: readonly string[]) => ({ foreground: { name: "agy", argv }, state: "running" }) as never;

  it("reads --conversation <uuid> and --conversation=<uuid>", () => {
    for (const kind of ["agy", "antigravity"]) {
      for (const argv of [
        ["agy", "--conversation", conversationID],
        ["agy", `--conversation=${conversationID}`],
        ["/usr/local/bin/agy", "--model", "gemini-4-neon-high", `--conversation=${conversationID}`],
      ]) {
        expect(CoreAgentKind.session(terminal(argv), kind), `${kind}: ${argv.join(" ")}`).toEqual(agySession(conversationID));
      }
    }
  });

  it("returns undefined for -c, --continue, missing value, or non-UUID", () => {
    for (const argv of [
      ["agy"],
      ["agy", "-c"],
      ["agy", "--continue"],
      ["agy", "--conversation"],
      ["agy", "--conversation="],
      ["agy", "--conversation=", conversationID],
      ["agy", "--conversation=latest"],
      ["agy", "--conversation", "not-a-uuid"],
    ]) {
      expect(CoreAgentKind.session(terminal(argv), "agy"), argv.join(" ")).toBeUndefined();
    }
  });
});
