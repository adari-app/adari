// The menu above the message box, its pure rules (shared/slash-menu.ts): the
// table of characters per agent and the built-in lists equal the shared
// fixtures in Tests/Fixtures/slash-menu (HerdrKit's SlashMenuTests reads the
// same files), the opening and closing rules, the filter's order, the keys, a
// pick's text, front matter, the folders a source may read, and Grok's list
// from its updates file.

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  builtinEntries,
  commandEntry,
  filterEntries,
  folderReads,
  frontMatter,
  GrokSlashCommands,
  grokCommandsOfLine,
  skillEntry,
  slashDescription,
  slashEntries,
  slashFolderRoots,
  slashFolders,
  slashLeftOut,
  slashMenuAfterEdit,
  slashMenuAllowed,
  slashMenuHolds,
  slashMenuKey,
  slashMenuQuery,
  slashOpener,
  slashOpenerOf,
  slashOpeners,
  slashPickText,
  slashWordMenuAllowed,
  type SlashEntry,
} from "../src/shared/slash-menu";
import { planSend } from "../src/main/herdr/send";
import { AgentSettingsReader } from "../src/shared/agent-settings";
import { repoRoot } from "./support/swift-fixtures";

const fixtures = path.join(repoRoot, "Tests/Fixtures/slash-menu");
const table = JSON.parse(readFileSync(path.join(fixtures, "table.json"), "utf8")) as {
  agents: Record<string, { character: string; source: string }[]>;
  leftOut: string[];
};
const sample = (file: string): SlashEntry[] =>
  readFileSync(path.join(fixtures, file), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const tab = line.indexOf("\t");
      return { name: line.slice(1, tab), description: line.slice(tab + 1) };
    });

const names = (entries: readonly SlashEntry[]): string[] => entries.map((entry) => entry.name);
const press = (key: string, extra: object = {}) => ({ key, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...extra });

describe("the table", () => {
  it("equals the shared fixture: Claude Code /, Codex / and $, Grok /, no other agent", () => {
    expect(slashOpeners).toEqual(table.agents);
    expect([...slashLeftOut]).toEqual(table.leftOut);
  });

  it("the built-in lists are the two samples in their order, the left-out commands gone", () => {
    const claude = sample("claude-builtin-2.1.332.txt");
    const codex = sample("codex-builtin-0.172.0.txt");
    expect(claude).toHaveLength(103);
    expect(codex).toHaveLength(58);
    const kept = (rows: SlashEntry[]) => rows.filter((row) => !table.leftOut.includes(row.name));
    expect(builtinEntries("claude")).toEqual(kept(claude));
    expect(builtinEntries("codex-commands")).toEqual(kept(codex));
    // "/exit", "/login" and "/logout" are in Claude Code's sample, "/logout" and "/exit" in Codex's: none listed.
    for (const name of ["exit", "quit", "logout", "login"]) {
      expect(names(builtinEntries("claude"))).not.toContain(name);
      expect(names(builtinEntries("codex-commands"))).not.toContain(name);
    }
    expect(builtinEntries("claude")).toHaveLength(100);
    expect(builtinEntries("codex-commands")).toHaveLength(56);
  });

  it("only the CLI's own rows: no account's skill, no long dash, no session's state in a description", () => {
    const all = [...sample("claude-builtin-2.1.332.txt"), ...sample("codex-builtin-0.172.0.txt"), ...builtinEntries("claude"), ...builtinEntries("codex-commands")];
    for (const name of ["brandkit", "docs", "docx", "google-workspace", "import-memory", "morning", "pdf", "pptx", "xlsx"]) {
      expect(names(all)).not.toContain(name);
    }
    expect(all.filter((row) => row.description.includes("\u2014"))).toEqual([]);
    const claude = new Map(builtinEntries("claude").map((row) => [row.name, row.description]));
    expect(claude.get("model")).toBe("Set the AI model");
    expect(claude.get("sandbox")).toBe("Configure the sandbox");
    expect(claude.get("deep-research")).toContain("Deep research harness, fan-out web searches");
  });

  it("the left-out commands still go when typed in full", () => {
    for (const kind of ["claude", "codex"]) {
      for (const line of ["/exit", "/quit", "/logout", "/login"]) {
        expect(planSend(line, { isAgent: true, kind })).toEqual({ kind: "typed", text: line, keys: ["Enter"] });
      }
    }
  });

  it("Codex: / lists its commands and no skill, $ only skills", () => {
    const skills = [{ name: "release-notes-kit", description: "Writes release notes" }];
    const slash = slashEntries("codex-commands", []);
    expect(slash.find((entry) => entry.name === "release-notes-kit")).toBeUndefined();
    expect(names(slash)).toContain("model");
    expect(slashEntries("codex-skills", skills)).toEqual(skills);
    expect(builtinEntries("codex-skills")).toEqual([]);
    expect(slashPickText("$", "release-notes-kit")).toBe("$release-notes-kit ");
  });

  it("Antigravity CLI: built-in list equals its fixture without left-out names, aliases, long dashes or trailing dots", () => {
    const agy = sample("agy-builtin-1.5.18.txt");
    expect(agy).toHaveLength(47);
    const kept = agy.filter((row) => !table.leftOut.includes(row.name));
    expect(builtinEntries("agy")).toEqual(kept);
    expect(builtinEntries("agy")).toHaveLength(45);
    for (const name of ["exit", "quit", "logout", "login"]) {
      expect(names(builtinEntries("agy"))).not.toContain(name);
    }
    expect(agy.filter((row) => row.description.includes("\u2014"))).toEqual([]);
    expect(agy.filter((row) => row.description.endsWith("..."))).toEqual([]);
    expect(agy.filter((row) => row.name.includes("(") || row.name.includes(" "))).toEqual([]);
    expect(builtinEntries("agy").slice(0, 3).map((row) => row.name)).toEqual(["add-dir", "agents", "artifact"]);
    expect(builtinEntries("agy").at(-1)?.name).toBe("boost");
  });

  it("Antigravity CLI: / opens its list at the start of an empty box, $ and middle-of-message open nothing", () => {
    expect(slashOpener("agy", "/")).toEqual({ character: "/", source: "agy" });
    expect(slashOpener("Agy", "/")).toEqual({ character: "/", source: "agy" });
    expect(slashOpener("agy", "$")).toBeNull();
    expect(slashOpenerOf("agy", "/", true)).toBeNull();
    expect(slashOpenerOf("agy", "$", true)).toBeNull();
    expect(slashMenuAllowed({ isAgent: true, kind: "agy", attachments: 0 })).toBe(true);
    expect(slashMenuAllowed({ isAgent: true, kind: "agy", attachments: 1 })).toBe(false);
    expect(slashMenuAllowed({ isAgent: false, kind: "agy", attachments: 0 })).toBe(false);
    expect(slashWordMenuAllowed({ isAgent: true, kind: "agy" })).toBe(false);
  });
});

describe("the rows", () => {
  it("built-in first in the CLI's order, then the others by name, each name once, never a left-out one", () => {
    const extra = [
      { name: "zeta-notes", description: "z" },
      { name: "Alpha-check", description: "a" },
      { name: "compact", description: "a person's own compact" },
      { name: "logout", description: "never" },
      { name: "bad name", description: "never" },
    ];
    const rows = slashEntries("claude", extra);
    expect(rows.slice(0, 3).map((row) => row.name)).toEqual(["add-dir", "advisor", "auto-mode-setup"]);
    expect(names(rows.slice(-2))).toEqual(["Alpha-check", "zeta-notes"]);
    expect(rows.filter((row) => row.name === "compact")).toEqual([{ name: "compact", description: "Free up context by summarizing the conversation so far" }]);
    expect(names(rows)).not.toContain("logout");
    expect(names(rows)).not.toContain("bad name");
  });

  it("Grok's in its own order", () => {
    const rows = slashEntries("grok-commands", [
      { name: "compact", description: "" },
      { name: "always-approve", description: "" },
    ]);
    expect(names(rows)).toEqual(["compact", "always-approve"]);
  });

  it("filter: names that start with the text first, then names that hold it, case aside", () => {
    const rows = [
      { name: "review", description: "" },
      { name: "model", description: "" },
      { name: "remodel", description: "" },
      { name: "Models-list", description: "" },
      { name: "plan", description: "" },
    ];
    expect(names(filterEntries(rows, "mod"))).toEqual(["model", "Models-list", "remodel"]);
    expect(names(filterEntries(rows, "MOD"))).toEqual(["model", "Models-list", "remodel"]);
    expect(names(filterEntries(rows, ""))).toEqual(names(rows));
    expect(filterEntries(rows, "zz")).toEqual([]);
  });
});

describe("opening and closing", () => {
  it("opens only when one of the agent's characters is typed first into the empty box", () => {
    expect(slashMenuAfterEdit(null, "", "/", ["/"])).toBe("/");
    expect(slashMenuAfterEdit(null, "", "$", ["/", "$"])).toBe("$");
    expect(slashMenuAfterEdit(null, "", "$", ["/"])).toBeNull();
    // Never in the middle of a message, nor for a paste of a whole line.
    expect(slashMenuAfterEdit(null, "fix it ", "fix it /", ["/"])).toBeNull();
    expect(slashMenuAfterEdit(null, "abc", "/abc", ["/"])).toBeNull();
    expect(slashMenuAfterEdit(null, "", "/model opus", ["/"])).toBeNull();
    // Closed by Esc (null) with the text kept: typing on does not open it again.
    expect(slashMenuAfterEdit(null, "/mo", "/mod", ["/"])).toBeNull();
  });

  it("stays while the box starts with the character and holds no space or second line", () => {
    expect(slashMenuAfterEdit("/", "/", "/mo", ["/"])).toBe("/");
    expect(slashMenuAfterEdit("/", "/mo", "/mo ", ["/"])).toBeNull();
    expect(slashMenuAfterEdit("/", "/mo", "/mo\nnext", ["/"])).toBeNull();
    expect(slashMenuAfterEdit("/", "/mo", "mo", ["/"])).toBeNull();
    expect(slashMenuAfterEdit("/", "/", "", ["/"])).toBeNull();
    expect(slashMenuHolds("$", "$rel")).toBe(true);
    expect(slashMenuHolds("$", "$rel ")).toBe(false);
    expect(slashMenuQuery("/", "/mo")).toBe("mo");
  });

  it("only for an agent pane whose kind has a row, with nothing being attached", () => {
    expect(slashMenuAllowed({ isAgent: true, kind: "claude", attachments: 0 })).toBe(true);
    expect(slashMenuAllowed({ isAgent: true, kind: "Codex", attachments: 0 })).toBe(true);
    expect(slashMenuAllowed({ isAgent: true, kind: "grok", attachments: 0 })).toBe(true);
    expect(slashMenuAllowed({ isAgent: true, kind: "claude", attachments: 1 })).toBe(false);
    expect(slashMenuAllowed({ isAgent: false, kind: "claude", attachments: 0 })).toBe(false);
    expect(slashMenuAllowed({ isAgent: false, kind: null, attachments: 0 })).toBe(false);
    for (const kind of ["cursor", "opencode", "pi", "gemini"]) expect(slashMenuAllowed({ isAgent: true, kind, attachments: 0 })).toBe(false);
  });

  it("a pick's text is the character, the name and one space", () => {
    expect(slashPickText("/", "model")).toBe("/model ");
    expect(slashPickText("$", "deploy-check")).toBe("$deploy-check ");
  });
});

describe("the keys while it shows rows", () => {
  it("Up and Down move round the ends, Return and Tab pick, Esc closes", () => {
    expect(slashMenuKey(press("ArrowDown"), 0, 3)).toEqual({ type: "move", index: 1 });
    expect(slashMenuKey(press("ArrowDown"), 2, 3)).toEqual({ type: "move", index: 0 });
    expect(slashMenuKey(press("ArrowUp"), 0, 3)).toEqual({ type: "move", index: 2 });
    expect(slashMenuKey(press("Enter"), 1, 3)).toEqual({ type: "pick", index: 1 });
    expect(slashMenuKey(press("Tab"), 2, 3)).toEqual({ type: "pick", index: 2 });
    expect(slashMenuKey(press("Escape"), 0, 3)).toEqual({ type: "close" });
  });

  it("leaves every other key, a held modifier, an input method's and any key with no rows to the box", () => {
    expect(slashMenuKey(press("a"), 0, 3)).toBeNull();
    expect(slashMenuKey(press("Enter", { shiftKey: true }), 0, 3)).toBeNull();
    expect(slashMenuKey(press("Enter", { metaKey: true }), 0, 3)).toBeNull();
    expect(slashMenuKey(press("Enter", { isComposing: true }), 0, 3)).toBeNull();
    expect(slashMenuKey(press("ArrowUp"), 0, 0)).toBeNull();
    expect(slashMenuKey(press("Escape"), 0, 0)).toBeNull();
  });
});

describe("a file's front matter", () => {
  it("reads plain, quoted, folded and literal values; a file with none has an empty one", () => {
    const text = [
      "---",
      "name: tidy-imports",
      'description: "Sorts \\"imports\\" in a file"',
      "other: 'it''s kept'",
      "folded: >",
      "  first part",
      "  second part",
      "literal: |-",
      "  one",
      "  two",
      "plain: words # a comment",
      "---",
      "# Body",
    ].join("\n");
    const matter = frontMatter(text)!;
    expect(matter.get("name")).toBe("tidy-imports");
    expect(matter.get("description")).toBe('Sorts "imports" in a file');
    expect(matter.get("other")).toBe("it's kept");
    expect(matter.get("folded")).toBe("first part second part");
    expect(matter.get("literal")).toBe("one two");
    expect(matter.get("plain")).toBe("words");
    expect(frontMatter("# Just a body\n")!.size).toBe(0);
    // Opened and never closed within what was read: passed over.
    expect(frontMatter("---\nname: x\ndescription: y\n")).toBeNull();
  });

  it("a command's name from its file, its description from front matter when there is one", () => {
    expect(commandEntry("ship-it.md", "---\ndescription: Ship the branch\n---\nbody")).toEqual({ name: "ship-it", description: "Ship the branch" });
    expect(commandEntry("plain.md", "Do the plain thing.")).toEqual({ name: "plain", description: "" });
    expect(commandEntry("notes.txt", "x")).toBeNull();
    expect(commandEntry("bad name.md", "x")).toBeNull();
    expect(commandEntry("open.md", "---\ndescription: never closed\n")).toBeNull();
  });

  it("a skill's name and description from front matter, the folder's name when it names none", () => {
    expect(skillEntry("folder-name", "---\nname: chart-kit\ndescription: Draws charts\n---\n")).toEqual({ name: "chart-kit", description: "Draws charts" });
    expect(skillEntry("folder-name", "---\ndescription: Draws charts\n---\n")).toEqual({ name: "folder-name", description: "Draws charts" });
    expect(skillEntry("folder-name", "---\nname: not a name\n---\n")).toBeNull();
  });

  it("a description is one line cut to 200 characters", () => {
    const long = "word ".repeat(60).trim();
    expect(long.length).toBeGreaterThan(200);
    expect(Array.from(slashDescription(long)).length).toBeLessThanOrEqual(200);
    expect(slashDescription("a\n  b\t c")).toBe("a b c");
    expect(slashDescription("x".repeat(300))).toBe("x".repeat(200));
  });
});

describe("the folders a source reads", () => {
  const home = "/home/sam";
  it("Claude Code: the config folder its transcript sits under, then the pane's .claude folder", () => {
    expect(slashFolders("claude", "/home/sam/.claude/projects/-work-app/0f4b.jsonl", "/work/app/", home)).toEqual([
      { path: "/home/sam/.claude/commands", kind: "commands" },
      { path: "/home/sam/.claude/skills", kind: "skills" },
      { path: "/work/app/.claude/commands", kind: "commands" },
      { path: "/work/app/.claude/skills", kind: "skills" },
    ]);
    // A pane folder that is home names the config folders once.
    expect(slashFolders("claude", "/home/sam/.claude/projects/-home-sam/0f4b.jsonl", "/home/sam", home)).toHaveLength(2);
    // A transcript of another shape, or outside home: no config folder; a pane folder with ".." none.
    expect(slashFolders("claude", "/home/sam/notes/0f4b.jsonl", null, home)).toEqual([]);
    expect(slashFolders("claude", "/srv/other/.claude/projects/x/0f4b.jsonl", null, home)).toEqual([]);
    expect(slashFolders("claude", "/home/sam/.claude/projects/x/0f4b.jsonl", "/work/../etc", home)).toHaveLength(2);
  });

  it("Codex: the skills folder of the Codex home its rollout sits under, then home's and the pane's .agents/skills; nothing for its / list or Grok", () => {
    expect(slashFolders("codex-skills", "/home/sam/.codex/sessions/2026/11/29/rollout-1.jsonl", "/work/app", home)).toEqual([
      { path: "/home/sam/.codex/skills", kind: "skills" },
      { path: "/home/sam/.agents/skills", kind: "skills" },
      { path: "/work/app/.agents/skills", kind: "skills" },
    ]);
    expect(slashFolders("codex-skills", "/home/sam/.codex/archived_sessions/rollout-1.jsonl", null, home)).toEqual([
      { path: "/home/sam/.codex/skills", kind: "skills" },
      { path: "/home/sam/.agents/skills", kind: "skills" },
    ]);
    // No Codex home known (a rollout of another shape, or outside home): the shared folders still.
    expect(slashFolders("codex-skills", "/srv/other/.codex/sessions/2026/11/29/rollout-1.jsonl", "/work/app", home)).toEqual([
      { path: "/home/sam/.agents/skills", kind: "skills" },
      { path: "/work/app/.agents/skills", kind: "skills" },
    ]);
    expect(slashFolders("codex-skills", "", null, home)).toEqual([{ path: "/home/sam/.agents/skills", kind: "skills" }]);
    // A pane folder that is home names home's .agents/skills once; one with ".." none of its own.
    expect(slashFolders("codex-skills", "/home/sam/.codex/archived_sessions/rollout-1.jsonl", "/home/sam/", home)).toHaveLength(2);
    expect(slashFolders("codex-skills", "/home/sam/.codex/archived_sessions/rollout-1.jsonl", "/work/../etc", home)).toHaveLength(2);
    expect(slashFolders("codex-commands", "/home/sam/.codex/sessions/2026/11/29/rollout-1.jsonl", "/work/app", home)).toEqual([]);
    expect(slashFolders("grok-commands", "/home/sam/.grok/sessions/x/updates.jsonl", "/work/app", home)).toEqual([]);
  });

  it("Antigravity CLI: home .agents/skills and the pane's .agents/skills only, never its dot-folder", () => {
    const agyFolders = slashFolders("agy", "/home/sam/.gemini/antigravity-cli/brain/u-1/transcript.jsonl", "/work/app/", home);
    expect(agyFolders).toEqual([
      { path: "/home/sam/.agents/skills", kind: "skills" },
      { path: "/work/app/.agents/skills", kind: "skills" },
    ]);
    expect(slashFolderRoots(agyFolders[0]!, "/work/app/", home)).toEqual([home]);
    expect(slashFolderRoots(agyFolders[1]!, "/work/app/", home)).toEqual(["/work/app", home]);
    // Works with no transcript path yet (a fresh conversation before its first message).
    expect(slashFolders("agy", "", "/work/app", home)).toEqual(agyFolders);
    // A pane folder that is home names home/.agents/skills once; null or unsafe cwd skips the project folder.
    expect(slashFolders("agy", "", "/home/sam", home)).toEqual([{ path: "/home/sam/.agents/skills", kind: "skills" }]);
    expect(slashFolders("agy", "", null, home)).toEqual([{ path: "/home/sam/.agents/skills", kind: "skills" }]);
    expect(slashFolders("agy", "", "/work/../etc", home)).toEqual([{ path: "/home/sam/.agents/skills", kind: "skills" }]);
  });

  it("reads at most 300 of a folder's entries, by name; a command's .md only, never a hidden one", () => {
    const folder = { path: "/home/sam/.claude/skills", kind: "skills" as const };
    const listed = Array.from({ length: 301 }, (_, n) => `skill-${String(n).padStart(3, "0")}`).reverse();
    const reads = folderReads(folder, [...listed, ".hidden"]);
    expect(reads).toHaveLength(300);
    expect(reads[0]).toEqual({ name: "skill-000", path: "/home/sam/.claude/skills/skill-000/SKILL.md" });
    expect(reads.at(-1)!.name).toBe("skill-299");
    const commands = folderReads({ path: "/w/.claude/commands", kind: "commands" }, ["a.md", "b.txt", ".c.md", "d e.md"]);
    expect(commands).toEqual([{ name: "a.md", path: "/w/.claude/commands/a.md" }]);
  });
});

describe("Grok's list", () => {
  const line = (commands: unknown[], offset = 0) =>
    JSON.stringify({
      timestamp: 1790321078 + offset,
      method: "session/update",
      params: { sessionId: "s-1", update: { sessionUpdate: "available_commands_update", availableCommands: commands } },
    });

  it("comes from an available_commands_update line, each name and description", () => {
    expect(
      grokCommandsOfLine(
        line([
          { name: "compact", description: "Shrink the history", input: { hint: "what to keep" } },
          { name: "bundled:sketch", description: "Draws a sketch", input: null },
          { name: "bad name", description: "skipped" },
        ]),
      ),
    ).toEqual([
      { name: "compact", description: "Shrink the history" },
      { name: "bundled:sketch", description: "Draws a sketch" },
    ]);
    expect(grokCommandsOfLine(JSON.stringify({ params: { update: { sessionUpdate: "agent_message_chunk" } } }))).toBeNull();
    expect(grokCommandsOfLine("not json available_commands_update")).toBeNull();
  });

  it("the chips' reader of a Grok feed keeps it from the lines it reads, and a new file forgets it", () => {
    const reader = new AgentSettingsReader("grok");
    expect(reader.line(line([{ name: "compact", description: "Shrink" }]), 10)).toBe(false);
    expect(names(reader.slashCommands.entries)).toEqual(["compact"]);
    reader.reset();
    expect(reader.slashCommands.entries).toEqual([]);
    // Another agent's reader keeps none.
    const claude = new AgentSettingsReader("claude");
    claude.line(line([{ name: "compact", description: "" }]), 10);
    expect(claude.slashCommands.entries).toEqual([]);
  });

  it("the newest line by its offset in the file wins", () => {
    const kept = new GrokSlashCommands();
    kept.line(line([{ name: "old", description: "" }]), 100);
    kept.line(line([{ name: "newer", description: "" }]), 900);
    // Load earlier reads an older line after: it never replaces the newer one.
    kept.line(line([{ name: "older", description: "" }]), 50);
    kept.line('{"params":{"update":{"sessionUpdate":"turn_completed"}}}', 1000);
    expect(names(kept.entries)).toEqual(["newer"]);
    kept.reset();
    expect(kept.entries).toEqual([]);
  });
});
