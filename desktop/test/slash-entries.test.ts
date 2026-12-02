// The person's own commands and skills for the menu (main/chat/slash-entries.ts),
// read with a fake reader that records every path it is asked for: names and
// descriptions from front matter, the bounds (300 entries of a folder, the
// first 4 KB of a file, a description cut to 200 characters), a link leading
// outside home and the pane's folder and a folder that does not read passed
// over, no path outside the named folders (or a link's target in home) asked, one read at a time, kept five minutes,
// read again on a reconnect. The ChatService answers only when asked (the menu
// opened), never before.

import { describe, expect, it } from "vitest";

import { ChatService, type ChatHosts, type ChatOwner } from "../src/main/chat/service";
import { readSlashFolder, SlashFolderEntries, type SlashFolderReader } from "../src/main/chat/slash-entries";
import type { HerdrHostBackend } from "../src/main/herdr/backend";
import { TranscriptNotFoundError } from "../src/shared/chat/feed";
import { eventually } from "./support/chat-lines";
import { slashFileBytes } from "../src/shared/slash-menu";

const encoder = new TextEncoder();
const home = "/home/sam";
const transcript = "/home/sam/.claude/projects/-work-app/0f4b.jsonl";
const rollout = "/home/sam/.codex/sessions/2026/11/29/rollout-1.jsonl";

interface FakeOptions {
  /** Real paths that differ from the path (links). */
  links?: Record<string, string>;
  /** Folders whose listing fails. */
  failing?: string[];
  /** Holds each list until released. */
  hold?: boolean;
}

/** A machine of folders and files; every path asked of it, by call. */
function machine(files: Record<string, string>, options: FakeOptions = {}) {
  const asked: { call: string; path: string }[] = [];
  const reads: { path: string; offset: number; max: number }[] = [];
  const releases: (() => void)[] = [];
  const exists = (path: string): boolean => path in files || Object.keys(files).some((file) => file.startsWith(`${path}/`));
  const reader: SlashFolderReader = {
    locate: () => Promise.resolve(null),
    home: () => Promise.resolve(home),
    realpath: (path) => {
      asked.push({ call: "realpath", path });
      const link = options.links?.[path];
      if (link !== undefined) return Promise.resolve(link);
      return Promise.resolve(exists(path) ? path : null);
    },
    list: async (folder) => {
      asked.push({ call: "list", path: folder });
      if (options.hold === true) await new Promise<void>((resolve) => releases.push(resolve));
      if (options.failing?.includes(folder) === true) throw new Error("Permission denied");
      if (!exists(folder)) throw new TranscriptNotFoundError(folder);
      const names = new Set<string>();
      for (const file of Object.keys(files)) if (file.startsWith(`${folder}/`)) names.add(file.slice(folder.length + 1).split("/")[0]!);
      return [...names];
    },
    size: (path) => {
      asked.push({ call: "size", path });
      const text = files[path];
      return text === undefined ? Promise.reject(new TranscriptNotFoundError(path)) : Promise.resolve(encoder.encode(text).length);
    },
    read: (path, offset, max) => {
      asked.push({ call: "read", path });
      reads.push({ path, offset, max });
      const text = files[path];
      if (text === undefined) return Promise.reject(new TranscriptNotFoundError(path));
      return Promise.resolve(encoder.encode(text).subarray(offset, offset + max));
    },
  };
  return { reader, asked, reads, release: () => releases.splice(0).forEach((release) => release()) };
}

const skill = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\nThe body.\n`;
const folders = ["/home/sam/.claude/commands", "/home/sam/.claude/skills", "/work/app/.claude/commands", "/work/app/.claude/skills"];
const inside = (path: string): boolean => folders.some((folder) => path === folder || path.startsWith(`${folder}/`));

describe("the folder reads", () => {
  it("names and descriptions from front matter, the person's and the project's", async () => {
    const m = machine({
      "/home/sam/.claude/commands/ship-it.md": "---\ndescription: Ship the branch\n---\nSteps.",
      "/home/sam/.claude/commands/plain.md": "Do the plain thing.",
      "/home/sam/.claude/skills/chart-kit/SKILL.md": skill("chart-kit", "Draws charts"),
      "/home/sam/.claude/skills/chart-kit/reference.md": "never read",
      "/work/app/.claude/commands/deploy.md": "---\ndescription: 'Deploys the app'\n---\n",
      "/work/app/.claude/skills/lint-fix/SKILL.md": skill("lint-fix", "Fixes lint"),
    });
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "claude", transcript, "/work/app");
    expect(entries).toEqual([
      { name: "plain", description: "" },
      { name: "ship-it", description: "Ship the branch" },
      { name: "chart-kit", description: "Draws charts" },
      { name: "deploy", description: "Deploys the app" },
      { name: "lint-fix", description: "Fixes lint" },
    ]);
    // Only the folders and the files of their entries are ever asked for, and where Claude Code's plugin list would be.
    const pluginList = "/home/sam/.claude/plugins/installed_plugins.json";
    expect(m.asked.every((ask) => inside(ask.path) || ask.path === pluginList)).toBe(true);
    expect(new Set(m.asked.map((ask) => ask.path))).toEqual(
      new Set([
        ...folders,
        pluginList,
        "/home/sam/.claude/commands/plain.md",
        "/home/sam/.claude/commands/ship-it.md",
        "/home/sam/.claude/skills/chart-kit/SKILL.md",
        "/work/app/.claude/commands/deploy.md",
        "/work/app/.claude/skills/lint-fix/SKILL.md",
      ]),
    );
  });

  it("Codex: its home's skills folder, then the shared .agents/skills of home and of the pane's folder, and nothing else", async () => {
    const m = machine({
      "/home/sam/.codex/skills/release-notes/SKILL.md": skill("release-notes", "Writes release notes"),
      "/home/sam/.codex/config.toml": "never read",
    });
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "codex-skills", rollout, "/work/app");
    expect(entries).toEqual([{ name: "release-notes", description: "Writes release notes" }]);
    // The two shared folders are missing here: each is asked its realpath, and nothing more.
    expect(new Set(m.asked.map((ask) => ask.path))).toEqual(
      new Set(["/home/sam/.codex/skills", "/home/sam/.codex/skills/release-notes/SKILL.md", "/home/sam/.agents/skills", "/work/app/.agents/skills"]),
    );
  });

  it("Antigravity CLI: home .agents/skills and the pane's .agents/skills only, SKILL.md only, never its dot-folder", async () => {
    const m = machine({
      "/home/sam/.agents/skills/home-skill/SKILL.md": skill("home-skill", "From home"),
      "/home/sam/.agents/skills/home-skill/notes.md": "never read",
      "/work/app/.agents/skills/project-skill/SKILL.md": skill("project-skill", "From project"),
      "/home/sam/.gemini/antigravity-cli/settings.json": "never read",
    });
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "agy", "", "/work/app");
    expect(entries).toEqual([
      { name: "home-skill", description: "From home" },
      { name: "project-skill", description: "From project" },
    ]);
    expect(new Set(m.asked.map((ask) => ask.path))).toEqual(
      new Set([
        "/home/sam/.agents/skills",
        "/home/sam/.agents/skills/home-skill/SKILL.md",
        "/work/app/.agents/skills",
        "/work/app/.agents/skills/project-skill/SKILL.md",
      ]),
    );
    expect(m.asked.some((ask) => ask.path.includes(".gemini"))).toBe(false);
  });

  it("ChatService.slashEntries serves an Antigravity CLI pane's skills even before a transcript exists", async () => {
    const m = machine({
      "/home/sam/.agents/skills/home-skill/SKILL.md": skill("home-skill", "From home"),
      "/work/app/.agents/skills/project-skill/SKILL.md": skill("project-skill", "From project"),
    });
    const backend = { kind: "herdr", transcripts: () => m.reader } as unknown as HerdrHostBackend;
    const hosts: ChatHosts = {
      backend: () => backend,
      pane: () => ({ paneID: "w1:p1", agent: "agy", cwd: "/work/app" }) as never,
      agent: () => ({ paneID: "w1:p1", agent: "agy", cwd: "/work/app" }) as never,
      hostAgentPanes: () => ["w1:p1"],
      connection: () => 1,
    };
    const service = new ChatService(hosts, "chat", { pollIntervalMs: 5 });
    const owner: ChatOwner = { id: 1, send: () => undefined, isDestroyed: () => false } as unknown as ChatOwner;
    try {
      service.open(owner, "mac-1", "w1:p1");
      expect(await service.slashEntries(owner, "mac-1", "w1:p1", "/")).toEqual([
        { name: "home-skill", description: "From home" },
        { name: "project-skill", description: "From project" },
      ]);
      expect(await service.slashEntries(owner, "mac-1", "w1:p1", "$")).toBeNull();
      expect(await service.slashEntries(owner, "mac-1", "w1:p1", "/", true)).toBeNull();
    } finally {
      service.closeAll();
    }
  });

  describe("ChatService.slashEntries, an Antigravity CLI pane whose Chat has read a conversation", () => {
    const conversation = "7e1f0a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
    const agyLog = `/home/sam/.gemini/antigravity-cli/brain/${conversation}/.system_generated/logs/transcript_full.jsonl`;
    const agyLine = (step: number, source: string, type: string, content: string) =>
      JSON.stringify({ step_index: step, source, type, status: "DONE", created_at: `2026-11-28T09:00:0${step}Z`, content });
    const claudeLine = (text: string) =>
      JSON.stringify({ type: "user", uuid: "u-1", timestamp: "2026-11-28T09:00:00Z", cwd: "/work/app", message: { role: "user", content: text } });
    const ownSkills = [
      { name: "home-skill", description: "From home" },
      { name: "project-skill", description: "From project" },
    ];

    /** One pane "w1:p1" in /work/app; `world.kind` is the agent Herdr reports in it, `world.session` the session it names. */
    function paneWith(kind: string, session: { source: string; value: string } | null) {
      const m = machine({
        "/home/sam/.agents/skills/home-skill/SKILL.md": skill("home-skill", "From home"),
        "/work/app/.agents/skills/project-skill/SKILL.md": skill("project-skill", "From project"),
        [agyLog]: [agyLine(0, "USER_EXPLICIT", "USER_INPUT", "<USER_REQUEST>\nsay hi\n</USER_REQUEST>"), agyLine(1, "MODEL", "PLANNER_RESPONSE", "Hello!")].join("\n") + "\n",
        [transcript]: `${claudeLine("say hi")}\n`,
      });
      const world = { kind, session };
      const reader: SlashFolderReader = {
        ...m.reader,
        locate: (ref) => {
          const format = (ref as { format?: string }).format;
          return Promise.resolve(format === "antigravity" ? agyLog : format === "claude" ? transcript : null);
        },
      };
      const backend = { kind: "herdr", transcripts: () => reader } as unknown as HerdrHostBackend;
      const info = () =>
        ({
          paneID: "w1:p1",
          terminalID: "t1",
          agent: world.kind,
          cwd: "/work/app",
          ...(world.session === null ? {} : { agentSession: { ...world.session, agent: world.kind, kind: "id" } }),
        }) as never;
      const hosts: ChatHosts = {
        backend: () => backend,
        pane: () => ({ paneID: "w1:p1", terminalID: "t1", agent: world.kind, cwd: "/work/app" }) as never,
        agent: info,
        hostAgentPanes: () => ["w1:p1"],
        connection: () => 1,
      };
      const service = new ChatService(hosts, "chat", { pollIntervalMs: 5 });
      const updates: { state: { status: string } }[] = [];
      const owner = { id: 1, send: (_channel: string, update: { state: { status: string } }) => updates.push(update), isDestroyed: () => false } as unknown as ChatOwner;
      service.open(owner, "mac-1", "w1:p1");
      return { m, world, service, owner, live: () => eventually(() => updates.at(-1)?.state.status === "live") };
    }

    it("its own conversation in Chat: the skill rows of home's and the pane's .agents/skills are read and returned", async () => {
      const pane = paneWith("agy", { source: "herdr:antigravity_cli", value: conversation });
      try {
        expect(await pane.live()).toBe(true);
        expect(pane.m.asked.some((ask) => ask.path === agyLog)).toBe(true);
        expect(await pane.service.slashEntries(pane.owner, "mac-1", "w1:p1", "/")).toEqual(ownSkills);
        expect(pane.m.asked.some((ask) => ask.call === "list" && ask.path === "/home/sam/.agents/skills")).toBe(true);
        expect(pane.m.asked.some((ask) => ask.call === "list" && ask.path === "/work/app/.agents/skills")).toBe(true);
      } finally {
        pane.service.closeAll();
      }
    });

    it("no conversation yet: the skill rows are returned, as before", async () => {
      const pane = paneWith("agy", null);
      try {
        expect(await pane.service.slashEntries(pane.owner, "mac-1", "w1:p1", "/")).toEqual(ownSkills);
      } finally {
        pane.service.closeAll();
      }
    });

    it("its Chat still holds another agent's session (Claude Code's, from before): nothing, and no skills folder is read", async () => {
      const pane = paneWith("claude", { source: "herdr:claude", value: "0f4b" });
      try {
        expect(await pane.live()).toBe(true);
        // The pane now reports Antigravity CLI; the Chat has not followed it yet.
        pane.world.kind = "agy";
        pane.world.session = null;
        expect(await pane.service.slashEntries(pane.owner, "mac-1", "w1:p1", "/")).toBeNull();
        expect(pane.m.asked.some((ask) => ask.path.includes(".agents/skills"))).toBe(false);
      } finally {
        pane.service.closeAll();
      }
    });
  });

  it("the bounds: 300 entries of 301, the first 4 KB of a 5 KB file, a description cut to 200 characters", async () => {
    const files: Record<string, string> = {};
    for (let n = 0; n < 301; n += 1) files[`/home/sam/.claude/skills/s${String(n).padStart(3, "0")}/SKILL.md`] = skill(`s${String(n).padStart(3, "0")}`, "x");
    files["/home/sam/.claude/skills/s000/SKILL.md"] = skill("s000", "d".repeat(300)) + "y".repeat(5_000);
    const m = machine(files);
    const entries = await readSlashFolder(m.reader as Required<SlashFolderReader>, { path: "/home/sam/.claude/skills", kind: "skills" });
    expect(entries).toHaveLength(300);
    expect(entries.map((entry) => entry.name)).not.toContain("s300");
    expect(entries[0]).toEqual({ name: "s000", description: "d".repeat(200) });
    const big = m.reads.find((read) => read.path === "/home/sam/.claude/skills/s000/SKILL.md")!;
    expect(big).toEqual({ path: "/home/sam/.claude/skills/s000/SKILL.md", offset: 0, max: slashFileBytes });
    expect(m.reads.every((read) => read.max <= 4_096)).toBe(true);
    expect(m.asked.some((ask) => ask.path.includes("/s300/"))).toBe(false);
  });

  it("a front matter that does not close within the 4 KB read is passed over", async () => {
    const m = machine({ "/home/sam/.claude/skills/long/SKILL.md": `---\nname: long\ndescription: ${"z".repeat(5_000)}\n---\n` });
    expect(await readSlashFolder(m.reader as Required<SlashFolderReader>, { path: "/home/sam/.claude/skills", kind: "skills" })).toEqual([]);
  });

  it("a link leading outside home and the pane's folder is passed over, a file or the folder itself; nothing outside is read", async () => {
    const m = machine(
      {
        "/home/sam/.claude/skills/own/SKILL.md": skill("own", "Mine"),
        "/home/sam/.claude/skills/away/SKILL.md": "the link",
        "/home/sam/elsewhere/away/SKILL.md": skill("away", "Linked"),
        "/home/sam/.claude/commands/linked.md": "---\ndescription: linked\n---\n",
        "/work/app/.claude/skills/x/SKILL.md": skill("x", "x"),
      },
      {
        links: {
          "/home/sam/.claude/skills/away/SKILL.md": "/home/sam/elsewhere/away/SKILL.md",
          "/home/sam/.claude/commands/linked.md": "/etc/hosts",
          "/work/app/.claude/skills": "/srv/shared/skills",
        },
      },
    );
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "claude", transcript, "/work/app");
    // A link inside home is followed; the ones leading to /etc and /srv are not.
    expect(entries).toEqual([
      { name: "away", description: "Linked" },
      { name: "own", description: "Mine" },
    ]);
    const opened = m.asked.filter((ask) => ask.call === "size" || ask.call === "read" || ask.call === "list").map((ask) => ask.path);
    expect(opened.every((path) => inside(path) || path === "/home/sam/elsewhere/away/SKILL.md")).toBe(true);
    expect(opened).not.toContain("/work/app/.claude/skills");
    expect(opened.some((path) => path.startsWith("/srv") || path.startsWith("/etc"))).toBe(false);
  });

  it("a folder that does not list, or is missing, is passed over without a word", async () => {
    const m = machine(
      {
        "/home/sam/.claude/commands/ok.md": "---\ndescription: fine\n---\n",
        "/home/sam/.claude/skills/a/SKILL.md": skill("a", "a"),
      },
      { failing: ["/home/sam/.claude/skills"] },
    );
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "claude", transcript, "/work/app");
    expect(entries).toEqual([{ name: "ok", description: "fine" }]);
  });

  it("a reader that cannot list or resolve reads nothing: the built-in rows stand alone", async () => {
    const m = machine({ "/home/sam/.claude/commands/ok.md": "x" });
    const { list: _list, ...noList } = m.reader;
    expect(await new SlashFolderEntries().load(noList, "mac#1", "claude", transcript, "/work/app")).toEqual([]);
    const { realpath: _realpath, ...noRealpath } = m.reader;
    expect(await new SlashFolderEntries().load(noRealpath, "mac#1", "claude", transcript, "/work/app")).toEqual([]);
    expect(m.asked).toEqual([]);
  });
});

describe("kept in memory", () => {
  const files = { "/home/sam/.claude/commands/ship-it.md": "---\ndescription: Ship\n---\n" };
  const lists = (m: ReturnType<typeof machine>): number => m.asked.filter((ask) => ask.call === "list" && ask.path === "/home/sam/.claude/commands").length;

  it("one read at a time: asked again while it runs, the same read answers", async () => {
    const m = machine(files, { hold: true });
    const kept = new SlashFolderEntries();
    const first = kept.load(m.reader, "mac#1", "claude", transcript, null);
    const second = kept.load(m.reader, "mac#1", "claude", transcript, null);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(lists(m)).toBe(1);
    m.release();
    for (let i = 0; i < 20 && lists(m) < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      m.release();
    }
    expect(await first).toEqual([{ name: "ship-it", description: "Ship" }]);
    expect(await second).toEqual(await first);
    expect(lists(m)).toBe(1);
  });

  it("reads of another pane's folders wait for the one running", async () => {
    const m = machine({ ...files, "/work/b/.claude/commands/b.md": "b" }, { hold: true });
    const kept = new SlashFolderEntries();
    const first = kept.load(m.reader, "mac#1", "claude", transcript, null);
    const second = kept.load(m.reader, "mac#1", "claude", transcript, "/work/b");
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    // The second read has not begun: only the first one's folders were listed.
    expect(m.asked.filter((ask) => ask.call === "list").map((ask) => ask.path)).toEqual(["/home/sam/.claude/commands"]);
    for (let i = 0; i < 40; i += 1) {
      m.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await first;
    await second;
    expect(m.asked.filter((ask) => ask.call === "list").map((ask) => ask.path)).toContain("/work/b/.claude/commands");
  });

  it("kept for five minutes: asked again within them reads nothing, after them reads again", async () => {
    let now = 1_000_000;
    const m = machine(files);
    const kept = new SlashFolderEntries(() => now);
    await kept.load(m.reader, "mac#1", "claude", transcript, null);
    now += 4 * 60_000;
    await kept.load(m.reader, "mac#1", "claude", transcript, null);
    expect(lists(m)).toBe(1);
    now += 60_000 + 1;
    await kept.load(m.reader, "mac#1", "claude", transcript, null);
    expect(lists(m)).toBe(2);
  });

  it("read again after a reconnect (the machine's key carries the connection)", async () => {
    const m = machine(files);
    const kept = new SlashFolderEntries(() => 5);
    await kept.load(m.reader, "mac#1", "claude", transcript, null);
    await kept.load(m.reader, "mac#1", "claude", transcript, null);
    expect(lists(m)).toBe(1);
    await kept.load(m.reader, "mac#2", "claude", transcript, null);
    expect(lists(m)).toBe(2);
  });
});
