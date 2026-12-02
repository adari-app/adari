// A one-line "/name ..." typed for Grok goes as its Model pick's command does:
// only while the pane and Grok read ready and Grok's box reads empty, typed,
// read back exactly, then one Return, and it shows in Chat as a command row.
// Anything else (working, a question showing, a draft in Grok's box, a
// picture attached, a tab) types nothing and goes as a message, as before
// Grok had the route. Claude Code and Codex lines are untouched.

import { beforeEach, describe, expect, it, vi } from "vitest";

import { decodeSessionTopology } from "../src/main/herdr/wire";
import type { HostView } from "../src/shared/ipc-contract";
import type { SidebarRow } from "../src/shared/sidebar-model";
import { grokTypedLine, planSend, sendBound, type SendSite } from "../src/main/herdr/send";
import { sendsAsCommand } from "../src/shared/slash-command";
import type { SendBinding } from "../src/shared/send-binding";
import type { AgentInfo, TopologyPaneInfo } from "../src/main/herdr/wire";
import { find, HookHost } from "./support/fake-hooks";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  return { ...actual, ...fakeReact, default: { ...actual, ...fakeReact } };
});

const { Composer } = await import("../src/renderer/components/MainPane");
const { composerDrafts, draftKey } = await import("../src/renderer/components/composer-drafts");
const { pendingMessages } = await import("../src/renderer/chat/chat-state");
const { commandRows } = await import("../src/renderer/chat/command-rows");

let sent: string[] = [];
let bindings: SendBinding[] = [];

beforeEach(() => {
  sent = [];
  bindings = [];
  composerDrafts.clear();
  commandRows.clear();
  pendingMessages.clear();
  vi.stubGlobal("window", {
    herdrDesktop: {
      sendToPane: (_h: string, _p: string, text: string, binding: SendBinding) => {
        sent.push(text);
        bindings.push(binding);
        return Promise.resolve();
      },
      copyText: () => undefined,
    },
  });
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const key = draftKey("mac-mini", "w1:p1");

function box(status = "idle") {
  const topology = decodeSessionTopology({
    version: "0.9.5",
    protocol: 22,
    workspaces: [],
    tabs: [],
    panes: [{ pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", focused: false, agent: "grok", agent_status: status, revision: 1 }],
    layouts: [],
    agents: [{ pane_id: "w1:p1", agent: "grok", agent_status: status, agent_session: { source: "herdr:grok", agent: "grok", kind: "id", value: "s-1" } }],
  });
  const host = { id: "mac-mini", name: "Mac mini", state: "connected", topology, run: { connection: 1, arrivals: { "w1:p1": 1 } } } as unknown as HostView;
  const row = { paneID: "w1:p1", name: "Notes", workspaceLabel: "notes", kind: "grok", isAgent: true, status } as unknown as SidebarRow;
  const ui = new HookHost(Composer as (props: object) => unknown, { host, row });
  ui.render();
  const textarea = () => find(ui.tree, "textarea")!;
  return {
    type: (next: string) => (textarea().props["onChange"] as (e: unknown) => void)({ target: { value: next } }),
    enter: () =>
      (textarea().props["onKeyDown"] as (e: unknown) => void)({
        key: "Enter",
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: () => undefined,
        stopPropagation: () => undefined,
      }),
  };
}

describe('a "/" line to Grok', () => {
  function pane(status: string): TopologyPaneInfo {
    return { paneID: "w1:p1", terminalID: "t1", workspaceID: "w1", tabID: "w1:t1", focused: false, agentStatus: status, revision: 1n as never, agent: "grok" };
  }
  /** Grok's box on its screen holding `draft` ("" when empty). */
  const screen = (draft: string): string => ["Grok is ready.", "\u256D\u2500\u2500\u2500\u2500\u256E", `\u2502 \u276F ${draft} \u2502`, "\u2570\u2500\u2500\u2500\u2500\u256F"].join("\n");
  /** A site whose pane and agent say `status` (the agent's own word `agentInfo`), and whose screen shows `screens` in turn. */
  function site(agentInfo: AgentInfo, paneStatus = "idle", screens: string[] = []) {
    const log: unknown[][] = [];
    let paneNow = paneStatus;
    let agentNow = agentInfo;
    const s: SendSite = {
      writer: {
        prompt: async (paneID, text) => void log.push(["prompt", paneID, text]),
        sendInput: async (paneID, text, keys) => void log.push(["input", paneID, text, keys]),
        sendText: async (paneID, text) => void log.push(["text", paneID, text]),
        agentKeys: async (paneID, keys) => void log.push(["agentKeys", paneID, keys]),
      },
      fresh: async () => {
        log.push(["fresh"]);
        return true;
      },
      pane: () => pane(paneNow),
      agent: () => agentNow,
      run: () => ({ connection: 1, arrival: 1 }),
    };
    const read = async (): Promise<string> => {
      log.push(["read"]);
      return screens.length > 1 ? screens.shift()! : (screens[0] ?? screen(""));
    };
    const change = (pane: string, agent: AgentInfo): void => {
      paneNow = pane;
      agentNow = agent;
    };
    return { site: s, log, read, change };
  }
  const info = (extra: Partial<AgentInfo> = {}): AgentInfo => ({ paneID: "w1:p1", agent: "grok", terminalID: "t1", agentStatus: "idle", agentSession: { source: "herdr:grok", agent: "grok", kind: "id", value: "s-1" }, ...extra });
  const bindGrok = { terminalID: "t1", isAgent: true, kind: "grok", session: "s-1", run: { connection: 1, arrival: 1 } };
  const noPause = async (): Promise<void> => undefined;
  /** What the route before Grok had its own sends for `text` on the same pane (no typed command). */
  async function baseRoute(agentInfo: AgentInfo, paneStatus: string, text: string): Promise<unknown[][]> {
    const m = site(agentInfo, paneStatus);
    await sendBound(m.site, "w1:p1", text, bindGrok).catch(() => undefined);
    return m.log;
  }

  it("idle and empty: typed, read back, then one Return", async () => {
    const m = site(info(), "idle", [screen(""), screen("/compact keep the plan")]);
    await sendBound(m.site, "w1:p1", "/compact keep the plan", bindGrok, grokTypedLine(m.read, noPause));
    expect(m.log).toEqual([["fresh"], ["read"], ["text", "w1:p1", "/compact keep the plan"], ["fresh"], ["read"], ["agentKeys", "w1:p1", ["Enter"]]]);
  });

  it("while Grok works, or a question shows on the pane or on Grok: nothing typed, it goes as a message", async () => {
    for (const [agentInfo, paneStatus] of [
      [info({ agentStatus: "working" }), "working"],
      [info({ agentStatus: "working" }), "idle"],
      [info(), "blocked"],
      [info({ agentStatus: "blocked" }), "idle"],
      [info({ inputPending: true }), "idle"],
    ] as const) {
      const m = site(agentInfo, paneStatus);
      await sendBound(m.site, "w1:p1", "/compact", bindGrok, grokTypedLine(m.read, noPause)).catch(() => undefined);
      expect(m.log.filter((entry) => entry[0] === "text" && entry[2] === "/compact")).toEqual([]);
      expect(m.log.filter((entry) => entry[0] !== "read")).toEqual(await baseRoute(agentInfo, paneStatus, "/compact"));
    }
  });

  it("a draft in Grok's box, or its box not on the screen: nothing typed, it goes as a message", async () => {
    for (const shown of [screen("half a thought"), "a list, no box"]) {
      const m = site(info(), "idle", [shown]);
      await sendBound(m.site, "w1:p1", "/compact", bindGrok, grokTypedLine(m.read, noPause));
      expect(m.log).toEqual([["fresh"], ["read"], ["text", "w1:p1", "\u001b[200~/compact\u001b[201~"], ["fresh"], ["agentKeys", "w1:p1", ["Enter"]]]);
    }
  });

  it("Grok starts working after the line was typed: no Return", async () => {
    const m = site(info(), "idle", [screen(""), screen("/compact")]);
    const typing = m.site.writer.sendText;
    m.site.writer.sendText = async (paneID, text) => {
      await typing(paneID, text);
      m.change("working", info({ agentStatus: "working" }));
    };
    await expect(sendBound(m.site, "w1:p1", "/compact", bindGrok, grokTypedLine(m.read, noPause))).rejects.toThrow();
    expect(m.log.some((entry) => entry[0] === "agentKeys")).toBe(false);
  });

  it("the read-back must hold exactly the line: other text joined to it takes no Return", async () => {
    const m = site(info(), "idle", [screen(""), screen("/compact and more")]);
    await expect(sendBound(m.site, "w1:p1", "/compact", bindGrok, grokTypedLine(m.read, noPause))).rejects.toThrow();
    expect(m.log.some((entry) => entry[0] === "agentKeys")).toBe(false);
  });

  it("with no typed command (a line main does not take as typed), a Grok line is a message as before", () => {
    expect(planSend("/compact keep the plan", { isAgent: true, kind: "grok" })).toEqual({ kind: "input", text: "\u001b[200~/compact keep the plan\u001b[201~", keys: ["Enter"] });
    expect(planSend("fix the build", { isAgent: true, kind: "grok" })).toEqual({ kind: "input", text: "\u001b[200~fix the build\u001b[201~", keys: ["Enter"] });
    // Claude Code and Codex as before.
    expect(planSend("/compact", { isAgent: true, kind: "claude" })).toEqual({ kind: "typed", text: "/compact", keys: ["Enter"] });
    expect(planSend("/status", { isAgent: true, kind: "codex" })).toEqual({ kind: "typed", text: "/status", keys: ["Enter"] });
  });

  it("the rule: one line, no tab, nothing attached, the pane ready; Claude Code and Codex any command line", () => {
    expect(sendsAsCommand("grok", "/compact", 0, true)).toBe(true);
    expect(sendsAsCommand("grok", "/compact", 1, true)).toBe(false);
    expect(sendsAsCommand("grok", "/compact\tnow", 0, true)).toBe(false);
    expect(sendsAsCommand("grok", "/compact", 0, false)).toBe(false);
    expect(sendsAsCommand("claude", "/compact", 1, false)).toBe(true);
    expect(sendsAsCommand("codex", "/status\tnow", 0, false)).toBe(true);
    expect(sendsAsCommand("cursor", "/compact", 0, true)).toBe(false);
  });

  it("shows as a command row, not a bubble, and main is told it was typed here", async () => {
    const b = box();
    b.type("/compact");
    b.enter();
    expect(sent).toEqual(["/compact"]);
    expect(bindings[0]?.typedLine).toBe(true);
    expect(pendingMessages.forPane(key)).toEqual([]);
    expect(commandRows.forPane(key).map((row) => row.text)).toEqual(["/compact"]);
    await flush();
    expect(commandRows.forPane(key).map((row) => row.state)).toEqual(["sent"]);
  });

  it("while Grok works, with a tab, or with a picture attached: a message (a bubble), no command row", async () => {
    for (const [status, text, picture] of [["working", "/compact", false], ["idle", "/compact\tnow", false], ["idle", "/caption", true]] as const) {
      composerDrafts.clear();
      commandRows.clear();
      pendingMessages.clear();
      sent = [];
      bindings = [];
      const b = box(status);
      if (picture) composerDrafts.restore(key, "", [{ path: "/home/sam/uploads/a.png", name: "a.png", image: true }], []);
      b.type(text);
      b.enter();
      await flush();
      expect(sent).toHaveLength(1);
      expect(bindings[0]?.typedLine).toBeUndefined();
      expect(commandRows.forPane(key)).toEqual([]);
    }
  });
});
