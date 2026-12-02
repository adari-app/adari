// The menu's folder reads follow links, inside home (main/chat/slash-entries.ts):
// a fake machine whose folders, files and links resolve as SFTP's realpath and
// stat do (links followed, a loop or a dangling link does not resolve). A
// skills folder shared between tools is often a link, and each skill in it a
// link to a third folder; each is listed. A link leading outside home (or the
// pane's folder, for the pane's own folders), a dangling one, a loop or one
// that ends in a folder is passed over with nothing read beyond its realpath.
// The same real file reached twice is one row. The bounds hold through links,
// and 200 linked skills on a far link fit the menu's deadline.

import { afterEach, describe, expect, it, vi } from "vitest";

import { fileReadsAtOnce, readSlashFolder, SlashFolderEntries, type SlashFolderReader } from "../src/main/chat/slash-entries";
import { TranscriptNotFoundError } from "../src/shared/chat/feed";
import { slashEntries, slashFileBytes, slashFolderEntries, slashFolderRoots, slashFolders, slashOpener, slashPickText } from "../src/shared/slash-menu";

const encoder = new TextEncoder();
const home = "/home/sam";
const transcript = "/home/sam/.claude/projects/-work-app/0f4b.jsonl";
const rollout = "/home/sam/.codex/sessions/2026/11/29/rollout-1.jsonl";

type Node = { readonly file: string } | { readonly link: string } | "folder";

/** One SFTP request the fake was asked, with the path as asked. */
interface Asked {
  readonly call: "realpath" | "list" | "fileSize" | "read";
  readonly path: string;
}

/**
 * A machine of folders, files and links. Folders above each named path exist. `delay` makes each request take
 * that many ms of the fake clock per round trip (a read is open, read and close: three).
 */
function machine(nodes: Record<string, Node>, delay = 0) {
  const tree = new Map<string, Node>();
  for (const [path, node] of Object.entries(nodes)) {
    tree.set(path, node);
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
      const parent = path.slice(0, at);
      if (!tree.has(parent)) tree.set(parent, "folder");
    }
  }
  const asked: Asked[] = [];
  let inFlight = 0;
  let mostInFlight = 0;
  const trip = async <T>(trips: number, answer: () => T): Promise<T> => {
    inFlight += 1;
    mostInFlight = Math.max(mostInFlight, inFlight);
    try {
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay * trips));
      return answer();
    } finally {
      inFlight -= 1;
    }
  };
  /** The real path, links followed component by component (40 at most: a loop does not resolve); null when missing. */
  const resolve = (path: string): string | null => {
    let pending = path.slice(1).split("/");
    let real = "";
    let hops = 0;
    while (pending.length > 0) {
      const part = pending.shift()!;
      if (part === "" || part === ".") continue;
      if (part === "..") {
        real = real.slice(0, Math.max(0, real.lastIndexOf("/")));
        continue;
      }
      const next = `${real}/${part}`;
      const node = tree.get(next);
      if (node === undefined) return null;
      if (typeof node === "object" && "link" in node) {
        hops += 1;
        if (hops > 40) return null;
        const target = node.link.startsWith("/") ? node.link : `${real}/${node.link}`;
        pending = [...target.slice(1).split("/"), ...pending];
        real = "";
        continue;
      }
      real = next;
    }
    return real === "" ? "/" : real;
  };
  const fileText = (path: string): string => {
    const real = resolve(path);
    const node = real === null ? undefined : tree.get(real);
    if (node === undefined || node === "folder" || !("file" in node)) throw new TranscriptNotFoundError(path);
    return node.file;
  };
  const reader: SlashFolderReader = {
    locate: () => Promise.resolve(null),
    home: () => trip(1, () => home),
    realpath: (path) => {
      asked.push({ call: "realpath", path });
      return trip(1, () => resolve(path));
    },
    list: (folder) => {
      asked.push({ call: "list", path: folder });
      return trip(1, () => {
        const real = resolve(folder);
        if (real === null || tree.get(real) !== "folder") throw new TranscriptNotFoundError(folder);
        const names = new Set<string>();
        for (const path of tree.keys()) if (path.startsWith(`${real}/`)) names.add(path.slice(real.length + 1).split("/")[0]!);
        return [...names];
      });
    },
    fileSize: (path) => {
      asked.push({ call: "fileSize", path });
      return trip(1, () => {
        const real = resolve(path);
        const node = real === null ? undefined : tree.get(real);
        if (node === undefined) throw new TranscriptNotFoundError(path);
        return node !== "folder" && "file" in node ? encoder.encode(node.file).length : null;
      });
    },
    size: () => Promise.reject(new Error("the menu asks fileSize")),
    read: (path, offset, max) => {
      asked.push({ call: "read", path });
      return trip(3, () => encoder.encode(fileText(path)).subarray(offset, offset + max));
    },
  };
  return {
    reader,
    asked,
    mostInFlight: () => mostInFlight,
    /** The paths asked anything but their realpath. */
    opened: () => asked.filter((ask) => ask.call !== "realpath").map((ask) => ask.path),
  };
}

const skill = (name: string, description: string): Node => ({ file: `---\nname: ${name}\ndescription: ${description}\n---\n\nThe body.\n` });
const unnamed = (description: string): Node => ({ file: `---\ndescription: ${description}\n---\n` });
const command = (description: string): Node => ({ file: `---\ndescription: ${description}\n---\nSteps.\n` });
const names = (entries: readonly { name: string }[]): string[] => entries.map((entry) => entry.name);

describe("links inside home are followed", () => {
  it("the owner's layout: the config folder's skills is a link, and each skill in it a link to a third folder", async () => {
    const m = machine({
      "/home/sam/.claude/skills": { link: "/home/sam/tools/shared-skills" },
      "/home/sam/tools/shared-skills/humanize": { link: "/home/sam/store/humanize" },
      "/home/sam/tools/shared-skills/chart-kit": { link: "../../store/chart-kit" },
      "/home/sam/store/humanize/SKILL.md": skill("humanize", "Plain words"),
      "/home/sam/store/chart-kit/SKILL.md": skill("chart-kit", "Draws charts"),
    });
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "claude", transcript, null);
    expect(entries).toEqual([
      { name: "chart-kit", description: "Draws charts" },
      { name: "humanize", description: "Plain words" },
    ]);
    // The folder is listed at its real path; each file is read at its own.
    expect(m.asked.filter((ask) => ask.call === "list").map((ask) => ask.path)).toEqual(["/home/sam/tools/shared-skills"]);
    expect(m.asked.filter((ask) => ask.call === "read").map((ask) => ask.path).sort()).toEqual(["/home/sam/store/chart-kit/SKILL.md", "/home/sam/store/humanize/SKILL.md"]);
    expect(m.opened().every((path) => path.startsWith(`${home}/`))).toBe(true);
  });

  it("a linked SKILL.md, a linked command file and a linked commands folder are each listed", async () => {
    const m = machine({
      "/home/sam/.claude/commands": { link: "/home/sam/dotfiles/commands" },
      "/home/sam/dotfiles/commands/ship-it.md": { link: "/home/sam/notes/ship.md" },
      "/home/sam/dotfiles/commands/plain.md": command("Plain"),
      "/home/sam/notes/ship.md": command("Ship the branch"),
      "/home/sam/.claude/skills/kit/SKILL.md": { link: "/home/sam/notes/kit-skill.md" },
      "/home/sam/notes/kit-skill.md": unnamed("A kit"),
      "/home/sam/.claude/skills/kit2/SKILL.md": { link: "/home/sam/notes/kit2/SKILL.md" },
      "/home/sam/notes/kit2/SKILL.md": unnamed("Kit two"),
    });
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "claude", transcript, null);
    // A command's name is its link's (ship-it), as the CLI names it; a SKILL.md must really be one.
    expect(entries).toEqual([
      { name: "plain", description: "Plain" },
      { name: "ship-it", description: "Ship the branch" },
      { name: "kit2", description: "Kit two" },
    ]);
    expect(m.opened()).not.toContain("/home/sam/notes/kit-skill.md");
  });

  it("Codex: a real skills folder whose every skill is a link to a folder elsewhere in home; the hidden one stays out", async () => {
    const m = machine({
      "/home/sam/.codex/skills/release-notes": { link: "/home/sam/agents-shared/skills/release-notes" },
      "/home/sam/.codex/skills/humanize": { link: "/home/sam/agents-shared/skills/humanize" },
      "/home/sam/.codex/skills/.system/plan/SKILL.md": skill("plan", "never listed"),
      "/home/sam/agents-shared/skills/release-notes/SKILL.md": skill("release-notes", "Writes release notes"),
      "/home/sam/agents-shared/skills/humanize/SKILL.md": skill("humanize", "Plain words"),
    });
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "codex-skills", rollout, "/work/app");
    expect(entries).toEqual([
      { name: "humanize", description: "Plain words" },
      { name: "release-notes", description: "Writes release notes" },
    ]);
    expect(m.asked.some((ask) => ask.path.includes(".system"))).toBe(false);
  });
});

describe("links that lead elsewhere are passed over", () => {
  it("outside home, dangling, a loop, or ending in a folder: none listed, nothing asked beyond the realpath", async () => {
    const m = machine({
      "/home/sam/.claude/skills/ok/SKILL.md": skill("ok", "fine"),
      "/home/sam/.claude/skills/outside": { link: "/opt/skills/outside" },
      "/opt/skills/outside/SKILL.md": skill("outside", "never"),
      "/home/sam/.claude/skills/gone": { link: "/home/sam/store/gone" },
      "/home/sam/.claude/skills/round": { link: "/home/sam/.claude/skills/round2" },
      "/home/sam/.claude/skills/round2": { link: "/home/sam/.claude/skills/round" },
      "/home/sam/.claude/skills/folder/SKILL.md": { link: "/home/sam/store/a-folder" },
      "/home/sam/store/a-folder/notes.txt": { file: "never" },
      "/home/sam/.claude/skills/named/SKILL.md": { link: "/home/sam/store/SKILL.md" },
      "/home/sam/store/SKILL.md/inner": { file: "a folder named as a file" },
      "/home/sam/.claude/commands/etc.md": { link: "/etc/hosts" },
      "/etc/hosts": { file: "never" },
      "/home/sam/.claude/commands/dir.md": { link: "/home/sam/store/a-folder" },
      "/home/sam/.claude/commands/odd.md": { link: "/home/sam/store/notes.txt" },
      "/home/sam/store/notes.txt": command("not a command file"),
    });
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "claude", transcript, null);
    expect(entries).toEqual([{ name: "ok", description: "fine" }]);
    // Each passed-over link is asked its realpath only; the folder named SKILL.md is asked its kind (stat), never read.
    const beyond = m.opened().filter((path) => !path.endsWith("/commands") && !path.endsWith("/skills") && path !== "/home/sam/.claude/skills/ok/SKILL.md");
    expect(beyond).toEqual(["/home/sam/store/SKILL.md"]);
    expect(m.asked.filter((ask) => ask.call === "read").map((ask) => ask.path)).toEqual(["/home/sam/.claude/skills/ok/SKILL.md"]);
    expect(m.opened().some((path) => path.startsWith("/opt") || path.startsWith("/etc"))).toBe(false);
  });

  it("a skills folder that is a link outside home is not listed at all", async () => {
    const m = machine({
      "/home/sam/.claude/skills": { link: "/srv/shared/skills" },
      "/srv/shared/skills/a/SKILL.md": skill("a", "never"),
    });
    expect(await new SlashFolderEntries().load(m.reader, "mac#1", "claude", transcript, null)).toEqual([]);
    expect(m.asked).toEqual([
      { call: "realpath", path: "/home/sam/.claude/commands" },
      { call: "realpath", path: "/home/sam/.claude/skills" },
      // Claude Code's plugin list, missing here.
      { call: "realpath", path: "/home/sam/.claude/plugins/installed_plugins.json" },
    ]);
  });
});

describe("each skill once", () => {
  it("a skills folder reached through two links lists each skill once", async () => {
    const m = machine({
      "/home/sam/.claude/skills": { link: "/home/sam/shared-skills" },
      "/home/sam/app/.claude/skills": { link: "/home/sam/shared-skills" },
      "/home/sam/shared-skills/humanize/SKILL.md": skill("humanize", "Plain words"),
    });
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "claude", transcript, "/home/sam/app");
    expect(entries).toEqual([{ name: "humanize", description: "Plain words" }]);
    expect(m.asked.filter((ask) => ask.call === "list")).toHaveLength(1);
  });

  it("the same real SKILL.md under two names is one row: the first by the menu's order", async () => {
    const m = machine({
      "/home/sam/.claude/skills/zeta": { link: "/home/sam/store/kit" },
      "/home/sam/.claude/skills/alpha": { link: "/home/sam/store/kit" },
      "/home/sam/app/.claude/skills/beta": { link: "/home/sam/store/kit" },
      "/home/sam/store/kit/SKILL.md": unnamed("A kit"),
    });
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "claude", transcript, "/home/sam/app");
    expect(entries).toEqual([{ name: "alpha", description: "A kit" }]);
    expect(names(slashEntries("claude", entries)).filter((name) => ["alpha", "beta", "zeta"].includes(name))).toEqual(["alpha"]);
  });
});

describe("the pane's own folder", () => {
  it("outside home: its files and links back into home are read, a link leading elsewhere is not", async () => {
    const m = machine({
      "/work/app/.claude/skills/local/SKILL.md": skill("local", "In the project"),
      "/work/app/.claude/skills/moved": { link: "/work/app/tools/moved" },
      "/work/app/tools/moved/SKILL.md": skill("moved", "Elsewhere in the project"),
      "/work/app/.claude/skills/home-kit": { link: "/home/sam/store/home-kit" },
      "/home/sam/store/home-kit/SKILL.md": skill("home-kit", "From home"),
      "/work/app/.claude/skills/other": { link: "/work/other/skills/other" },
      "/work/other/skills/other/SKILL.md": skill("other", "never"),
      "/work/app/.claude/commands/srv.md": { link: "/srv/cmd.md" },
      "/srv/cmd.md": command("never"),
    });
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "claude", transcript, "/work/app");
    expect(names(entries)).toEqual(["home-kit", "local", "moved"]);
    expect(m.opened().some((path) => path.startsWith("/work/other") || path.startsWith("/srv"))).toBe(false);
  });

  it("the roots: home for the config folders, the pane's folder and home for the pane's own", () => {
    const [commands, skills, paneCommands, paneSkills] = slashFolders("claude", transcript, "/work/app/", home);
    expect(slashFolderRoots(commands!, "/work/app/", home)).toEqual([home]);
    expect(slashFolderRoots(skills!, "/work/app/", home)).toEqual([home]);
    expect(slashFolderRoots(paneCommands!, "/work/app/", home)).toEqual(["/work/app", home]);
    expect(slashFolderRoots(paneSkills!, "/work/app/", home)).toEqual(["/work/app", home]);
    // Codex's home's skills and home's shared folder: home; the pane's shared folder: the pane's folder, then home.
    const codex = slashFolders("codex-skills", rollout, "/work/app", home);
    expect(codex.map((folder) => slashFolderRoots(folder, "/work/app", home))).toEqual([[home], [home], ["/work/app", home]]);
  });

  it("Antigravity CLI: a skills folder linking outside home is passed over; the pane's .agents/skills follows links inside the pane or home only", async () => {
    const [homeSkills, paneSkills] = slashFolders("agy", "", "/work/app/", home);
    expect(slashFolderRoots(homeSkills!, "/work/app/", home)).toEqual([home]);
    expect(slashFolderRoots(paneSkills!, "/work/app/", home)).toEqual(["/work/app", home]);
    const escaped = machine({
      "/home/sam/.agents/skills": { link: "/srv/shared/skills" },
      "/srv/shared/skills/outside/SKILL.md": skill("outside", "never"),
    });
    expect(await new SlashFolderEntries().load(escaped.reader, "mac#1", "agy", "", null)).toEqual([]);
    expect(escaped.asked).toEqual([{ call: "realpath", path: "/home/sam/.agents/skills" }]);
    const mixed = machine({
      "/home/sam/.agents/skills/from-home/SKILL.md": skill("from-home", "In home"),
      "/home/sam/.agents/skills/bad-home": { link: "/opt/skills/bad-home" },
      "/opt/skills/bad-home/SKILL.md": skill("bad-home", "never"),
      "/work/app/.agents/skills/local/SKILL.md": skill("local", "In project"),
      "/work/app/.agents/skills/moved": { link: "/work/app/tools/moved" },
      "/work/app/tools/moved/SKILL.md": skill("moved", "Elsewhere in project"),
      "/work/app/.agents/skills/home-link": { link: "/home/sam/store/home-link" },
      "/home/sam/store/home-link/SKILL.md": skill("home-link", "Linked into home"),
      "/work/app/.agents/skills/other": { link: "/work/other/skills/other" },
      "/work/other/skills/other/SKILL.md": skill("other", "never"),
    });
    const entries = await new SlashFolderEntries().load(mixed.reader, "mac#1", "agy", "", "/work/app");
    expect(names(entries)).toEqual(["from-home", "home-link", "local", "moved"]);
    expect(mixed.opened().some((path) => path.startsWith("/opt") || path.startsWith("/work/other"))).toBe(false);
  });

  it("read alone, a folder stays inside itself (no roots given): a link out of it is passed over, as before", async () => {
    const m = machine({
      "/home/sam/.claude/skills/own/SKILL.md": skill("own", "Mine"),
      "/home/sam/.claude/skills/away": { link: "/home/sam/store/away" },
      "/home/sam/store/away/SKILL.md": skill("away", "Linked"),
    });
    const reader = m.reader as Required<SlashFolderReader>;
    expect(names(await readSlashFolder(reader, { path: "/home/sam/.claude/skills", kind: "skills" }))).toEqual(["own"]);
    expect(names(await readSlashFolder(reader, { path: "/home/sam/.claude/skills", kind: "skills" }, [home]))).toEqual(["away", "own"]);
  });
});

describe("the bounds through links", () => {
  it("300 of 301 linked skills, the first 4 KB of a linked 5 KB file", async () => {
    const nodes: Record<string, Node> = { "/home/sam/.claude/skills": { link: "/home/sam/shared" } };
    for (let n = 0; n < 301; n += 1) {
      const name = `s${String(n).padStart(3, "0")}`;
      nodes[`/home/sam/shared/${name}`] = { link: `/home/sam/store/${name}` };
      nodes[`/home/sam/store/${name}/SKILL.md`] = skill(name, "x");
    }
    nodes["/home/sam/store/s000/SKILL.md"] = { file: `---\nname: s000\ndescription: big\n---\n${"y".repeat(5_000)}` };
    const m = machine(nodes);
    const entries = await new SlashFolderEntries().load(m.reader, "mac#1", "claude", transcript, null);
    expect(entries).toHaveLength(300);
    expect(names(entries)).not.toContain("s300");
    expect(m.asked.some((ask) => ask.path.includes("s300"))).toBe(false);
    const reads = m.asked.filter((ask) => ask.call === "read");
    expect(reads).toHaveLength(300);
    expect(entries[0]).toEqual({ name: "s000", description: "big" });
  });

  it("each read asks at most the first 4 KB", async () => {
    const m = machine({
      "/home/sam/.claude/commands/big.md": { link: "/home/sam/store/big.md" },
      "/home/sam/store/big.md": { file: `---\ndescription: big\n---\n${"y".repeat(5_000)}` },
    });
    const sizes: number[] = [];
    const read = m.reader.read.bind(m.reader);
    const reader: SlashFolderReader = { ...m.reader, read: (path, offset, max) => (sizes.push(max), read(path, offset, max)) };
    expect(await new SlashFolderEntries().load(reader, "mac#1", "claude", transcript, null)).toEqual([{ name: "big", description: "big" }]);
    expect(sizes).toEqual([slashFileBytes]);
  });
});

describe("a far link", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("200 linked skills: 604 requests, 32 at once, read in under 10 s of a 226 ms round trip (the deadline is 20 s)", async () => {
    vi.useFakeTimers();
    const nodes: Record<string, Node> = { "/home/sam/.codex/skills": { link: "/home/sam/shared" } };
    for (let n = 0; n < 200; n += 1) {
      nodes[`/home/sam/shared/k${n}`] = { link: `/home/sam/store/k${n}` };
      nodes[`/home/sam/store/k${n}/SKILL.md`] = skill(`k${n}`, "A skill of the shared folder");
    }
    const m = machine(nodes, 226);
    const started = Date.now();
    let done = false;
    const load = new SlashFolderEntries(() => Date.now()).load(m.reader, "mac#1", "codex-skills", rollout, null).then((entries) => {
      done = true;
      return entries;
    });
    while (!done) await vi.advanceTimersByTimeAsync(10);
    const elapsed = Date.now() - started;
    expect(await load).toHaveLength(200);
    // home 1, the folder's realpath and listing 2, the missing shared folder's realpath 1, then per skill its
    // realpath, its stat and its read (open, read, close).
    expect(m.asked.filter((ask) => ask.call === "realpath")).toHaveLength(202);
    expect(m.asked.filter((ask) => ask.call === "list")).toHaveLength(1);
    expect(m.asked.filter((ask) => ask.call === "fileSize")).toHaveLength(200);
    expect(m.asked.filter((ask) => ask.call === "read")).toHaveLength(200);
    expect(m.mostInFlight()).toBe(fileReadsAtOnce);
    expect(elapsed).toBeLessThan(10_000);
    expect(elapsed).toBeGreaterThan(7 * 5 * 226 - 1);
  });
});

describe("Codex's skills: its home's folder, then the shared .agents/skills of home and of the pane's folder", () => {
  const codexRows = async (m: ReturnType<typeof machine>, cwd: string | null, path = rollout) =>
    slashEntries("codex-skills", await new SlashFolderEntries().load(m.reader, "mac#1", "codex-skills", path, cwd));

  it("a skill in each of the three folders lists under \"$\", and a pick puts \"$name \"", async () => {
    const m = machine({
      "/home/sam/.codex/skills/release-notes/SKILL.md": skill("release-notes", "From the Codex home"),
      "/home/sam/.agents/skills/glossary/SKILL.md": skill("glossary", "From the shared folder"),
      "/work/app/.agents/skills/lint-fix/SKILL.md": skill("lint-fix", "From the pane's folder"),
    });
    expect(slashOpener("codex", "$")?.source).toBe("codex-skills");
    const rows = await codexRows(m, "/work/app");
    expect(rows).toEqual([
      { name: "glossary", description: "From the shared folder" },
      { name: "lint-fix", description: "From the pane's folder" },
      { name: "release-notes", description: "From the Codex home" },
    ]);
    expect(slashPickText("$", rows[0]!.name)).toBe("$glossary ");
  });

  it("one name in two folders is one row, the first folder's; one real file reached through two folders is one row", async () => {
    const m = machine({
      "/home/sam/.codex/skills/glossary/SKILL.md": skill("glossary", "From the Codex home"),
      "/home/sam/.agents/skills/glossary/SKILL.md": skill("glossary", "From the shared folder"),
      "/home/sam/.agents/skills/chart-kit/SKILL.md": skill("chart-kit", "From the shared folder"),
      "/work/app/.agents/skills/chart-kit/SKILL.md": skill("chart-kit", "From the pane's folder"),
      // The Codex home's link to a skill of the shared folder: the same file twice.
      "/home/sam/.codex/skills/release-notes": { link: "/home/sam/.agents/skills/release-notes" },
      "/home/sam/.agents/skills/release-notes/SKILL.md": skill("release-notes", "Shared through a link"),
    });
    expect(await codexRows(m, "/work/app")).toEqual([
      { name: "chart-kit", description: "From the shared folder" },
      { name: "glossary", description: "From the Codex home" },
      { name: "release-notes", description: "Shared through a link" },
    ]);
  });

  it("a shared folder that is a link to the Codex home's skills folder is listed once", async () => {
    const m = machine({
      "/home/sam/.codex/skills/glossary/SKILL.md": skill("glossary", "From the Codex home"),
      "/home/sam/.agents/skills": { link: "/home/sam/.codex/skills" },
      "/work/app/.agents/skills/lint-fix/SKILL.md": skill("lint-fix", "From the pane's folder"),
    });
    expect(names(await codexRows(m, "/work/app"))).toEqual(["glossary", "lint-fix"]);
    expect(m.asked.filter((ask) => ask.call === "list").map((ask) => ask.path)).toEqual(["/home/sam/.codex/skills", "/work/app/.agents/skills"]);
  });

  it("the Codex home's skills missing, not a folder, or no Codex home known: the shared folders' rows still list; and the reverse", async () => {
    const shared = {
      "/home/sam/.agents/skills/glossary/SKILL.md": skill("glossary", "From the shared folder"),
      "/work/app/.agents/skills/lint-fix/SKILL.md": skill("lint-fix", "From the pane's folder"),
    };
    expect(names(await codexRows(machine(shared), "/work/app"))).toEqual(["glossary", "lint-fix"]);
    expect(names(await codexRows(machine({ ...shared, "/home/sam/.codex/skills": { file: "not a folder" } }), "/work/app"))).toEqual(["glossary", "lint-fix"]);
    expect(names(await codexRows(machine(shared), "/work/app", "/home/sam/notes/rollout-1.jsonl"))).toEqual(["glossary", "lint-fix"]);
    // The reverse: the shared folders missing or not folders, the Codex home's rows list.
    const codex = { "/home/sam/.codex/skills/release-notes/SKILL.md": skill("release-notes", "From the Codex home") };
    expect(names(await codexRows(machine(codex), "/work/app"))).toEqual(["release-notes"]);
    const notFolders = machine({ ...codex, "/home/sam/.agents/skills": { file: "x" }, "/work/app/.agents/skills": { file: "x" } });
    expect(names(await codexRows(notFolders, "/work/app"))).toEqual(["release-notes"]);
  });

  it("the shared folder a link leaving home: none of its rows, nothing asked under where it leads; the other folders' rows list", async () => {
    const m = machine({
      "/home/sam/.codex/skills/release-notes/SKILL.md": skill("release-notes", "From the Codex home"),
      "/home/sam/.agents/skills": { link: "/opt/shared/skills" },
      "/opt/shared/skills/outside/SKILL.md": skill("outside", "never"),
      "/work/app/.agents/skills/lint-fix/SKILL.md": skill("lint-fix", "From the pane's folder"),
      "/work/app/.agents/skills/away": { link: "/opt/shared/skills/outside" },
    });
    expect(names(await codexRows(m, "/work/app"))).toEqual(["lint-fix", "release-notes"]);
    expect(m.asked.filter((ask) => ask.path.startsWith("/opt/"))).toEqual([]);
    expect(m.asked.filter((ask) => ask.path === "/home/sam/.agents/skills")).toEqual([{ call: "realpath", path: "/home/sam/.agents/skills" }]);
    expect(m.opened()).not.toContain("/work/app/.agents/skills/away/SKILL.md");
  });

  it("no pane folder known: the two home folders only, and exactly their requests", async () => {
    const m = machine({
      "/home/sam/.codex/skills/release-notes/SKILL.md": skill("release-notes", "From the Codex home"),
      "/home/sam/.codex/config.toml": { file: "never read" },
      "/home/sam/.agents/skills/glossary/SKILL.md": skill("glossary", "From the shared folder"),
      "/work/app/.agents/skills/lint-fix/SKILL.md": skill("lint-fix", "never: no pane folder known"),
    });
    expect(names(await codexRows(m, null))).toEqual(["glossary", "release-notes"]);
    const requests = [
      { call: "realpath", path: "/home/sam/.codex/skills" },
      { call: "list", path: "/home/sam/.codex/skills" },
      { call: "realpath", path: "/home/sam/.codex/skills/release-notes/SKILL.md" },
      { call: "fileSize", path: "/home/sam/.codex/skills/release-notes/SKILL.md" },
      { call: "read", path: "/home/sam/.codex/skills/release-notes/SKILL.md" },
      { call: "realpath", path: "/home/sam/.agents/skills" },
      { call: "list", path: "/home/sam/.agents/skills" },
      { call: "realpath", path: "/home/sam/.agents/skills/glossary/SKILL.md" },
      { call: "fileSize", path: "/home/sam/.agents/skills/glossary/SKILL.md" },
      { call: "read", path: "/home/sam/.agents/skills/glossary/SKILL.md" },
    ];
    // The folders are read side by side: exactly these requests, each folder's in this order, the shared folder
    // asked once the Codex home's listing leaves it rows.
    const inOrder = (asked: readonly { call: string; path: string }[]) => [...asked].sort((a, b) => (`${a.call} ${a.path}` < `${b.call} ${b.path}` ? -1 : 1));
    expect(inOrder(m.asked)).toEqual(inOrder(requests));
    for (const folder of ["/home/sam/.codex/skills", "/home/sam/.agents/skills"]) {
      expect(m.asked.filter((ask) => ask.path.startsWith(folder))).toEqual(requests.filter((ask) => ask.path.startsWith(folder)));
    }
    const at = (call: string, path: string): number => m.asked.findIndex((ask) => ask.call === call && ask.path === path);
    expect(at("realpath", "/home/sam/.agents/skills")).toBeGreaterThan(at("list", "/home/sam/.codex/skills"));
  });

  it("300 rows in all: the shared folders read only what the Codex home leaves, and none when it fills them", async () => {
    const nodes: Record<string, Node> = {};
    for (let n = 0; n < 250; n += 1) nodes[`/home/sam/.codex/skills/c${String(n).padStart(3, "0")}/SKILL.md`] = skill(`c${String(n).padStart(3, "0")}`, "Codex home");
    for (let n = 0; n < 100; n += 1) nodes[`/home/sam/.agents/skills/s${String(n).padStart(3, "0")}/SKILL.md`] = skill(`s${String(n).padStart(3, "0")}`, "Shared");
    nodes["/work/app/.agents/skills/lint-fix/SKILL.md"] = skill("lint-fix", "never: no rows left");
    const m = machine(nodes);
    const rows = await codexRows(m, "/work/app");
    expect(rows).toHaveLength(slashFolderEntries);
    expect(rows.filter((row) => row.description === "Shared")).toHaveLength(50);
    expect(rows.at(-1)?.name).toBe("s049");
    expect(m.asked.filter((ask) => ask.call === "read")).toHaveLength(300);
    expect(m.asked.some((ask) => ask.path.startsWith("/work/app"))).toBe(false);

    for (let n = 250; n < 300; n += 1) nodes[`/home/sam/.codex/skills/c${n}/SKILL.md`] = skill(`c${n}`, "Codex home");
    const full = machine(nodes);
    expect(await codexRows(full, "/work/app")).toHaveLength(slashFolderEntries);
    expect(full.asked.some((ask) => ask.path.includes("/.agents/"))).toBe(false);
  });

  it("kept per pane folder: another pane's folder reads its own rows, a reopen within five minutes asks nothing", async () => {
    const m = machine({
      "/home/sam/.agents/skills/glossary/SKILL.md": skill("glossary", "From the shared folder"),
      "/work/app/.agents/skills/lint-fix/SKILL.md": skill("lint-fix", "From the app"),
      "/work/site/.agents/skills/deploy/SKILL.md": skill("deploy", "From the site"),
    });
    const entries = new SlashFolderEntries();
    const load = async (cwd: string | null) => names(slashEntries("codex-skills", await entries.load(m.reader, "mac#1", "codex-skills", rollout, cwd)));
    expect(await load("/work/app")).toEqual(["glossary", "lint-fix"]);
    expect(await load("/work/site")).toEqual(["deploy", "glossary"]);
    expect(await load(null)).toEqual(["glossary"]);
    const asked = m.asked.length;
    expect(await load("/work/app")).toEqual(["glossary", "lint-fix"]);
    expect(m.asked).toHaveLength(asked);
  });

  it("a first \"$\" open with 150 skills in the shared folder and one in the Codex home: 458 requests after home's", async () => {
    const nodes: Record<string, Node> = { "/home/sam/.codex/skills/release-notes/SKILL.md": skill("release-notes", "From the Codex home") };
    for (let n = 0; n < 150; n += 1) nodes[`/home/sam/.agents/skills/k${n}/SKILL.md`] = skill(`k${n}`, "Shared");
    const m = machine(nodes);
    expect(await codexRows(m, "/work/app")).toHaveLength(151);
    // The Codex home's realpath and listing 2 and its one skill 3 (realpath, stat, read); the shared folder's
    // realpath and listing 2 and its 150 skills 3 each; the pane's missing folder's realpath 1.
    expect(m.asked).toHaveLength(2 + 3 + 2 + 450 + 1);
    expect(m.asked.filter((ask) => ask.call === "realpath")).toHaveLength(154);
  });
});
