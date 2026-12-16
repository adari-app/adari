import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileIndex, fileIndexCommand, indexedPaths, maxIndexBytes } from "../src/main/file-index";
import { insertMention, mentionAt, rankFiles } from "../src/renderer/components/FileMentionMenu";

afterEach(() => { vi.useRealTimers(); });

describe("workspace files", () => {
  it("uses only a whitespace boundary and preserves the rest of the draft", () => {
    for (const prefix of ["", "a ", "a\n", "a\t"]) {
      const text = prefix + "@tm";
      expect(mentionAt(text, text.length)).toEqual({ start: prefix.length, query: "tm" });
    }
    for (const text of ["a@b", "foo@bar.org", "@a@b", "@a b", "/@"]) expect(mentionAt(text, text.length)).toBeNull();
    expect(insertMention("see @fi next", 4, 7, "dir/a b")).toEqual({ text: "see @dir/a b next", caret: 13 });
  });

  it("favors exact basenames and ranks subsequences in order", () => {
    const paths = ["tasks/docs", "foo/task", "test/ask.ts", "docs/file"];
    expect(rankFiles(paths, "TASK")[0]).toBe("foo/task");
    expect(rankFiles(paths, "tsks")).toEqual(["tasks/docs", "test/ask.ts"]);
    expect(rankFiles(paths, "xyz")).toEqual([]);
  });

  it("rejects traversal, absolute, control, malformed and cut records", () => {
    expect(indexedPaths(["../file", ".git/config", "/a", "dir/..", "./name", "dir//a", "C:/a", "a\\b", "a\nb", "sub/f", "sub/f", "cut"].join("\0"))).toEqual(["sub/f"]);
    expect(indexedPaths("a\0" + "é".repeat(maxIndexBytes / 2) + "\0")).toEqual(["a"]);
    expect(indexedPaths(Array.from({ length: 5100 }, (_, i) => `f${i}\0`).join(""))).toHaveLength(5000);
  });

  it("coalesces reads for 30 seconds, separated by machine, directory and connection", async () => {
    vi.useFakeTimers();
    const index = new FileIndex();
    const runReadOnlyCommand = vi.fn(async () => "file\0");
    const runner = { runReadOnlyCommand };
    const first = index.list("h", "/here", runner);
    expect(index.list("h", "/here", runner)).toBe(first);
    expect(await first).toEqual(["file"]);
    expect(runReadOnlyCommand).toHaveBeenCalledWith(expect.stringContaining("ls-files"), 204800, expect.any(AbortSignal));
    vi.advanceTimersByTime(29999);
    await index.list("h", "/here", runner);
    expect(runReadOnlyCommand).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await index.list("h", "/here", runner);
    await index.list("h", "/other", runner);
    await index.list("other", "/here", runner);
    await index.list("h", "/here", { runReadOnlyCommand });
    expect(await index.list("h", "/here/../outside", runner)).toEqual([]);
    expect(runReadOnlyCommand).toHaveBeenCalledTimes(5);
  });

  it("runs the quoted command inside a subfolder, respecting ignores and rejecting replaced directories and links", () => {
    const root = mkdtempSync(join(tmpdir(), "index-"));
    try {
      const env = { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env });
      const folder = join(root, "a '$(false) folder");
      mkdirSync(folder);
      const list = () => indexedPaths(execSync(fileIndexCommand(folder), { env, encoding: "utf8" }));
      writeFileSync(join(root, "outside"), "");
      writeFileSync(join(folder, "tracked file"), "");
      symlinkSync(root, join(folder, "link"));
      expect(list()).toEqual(["tracked file"]);
      git("init", "-q");
      mkdirSync(join(folder, "dir"));
      writeFileSync(join(folder, "dir/outside"), "");
      git("add", ".");
      rmSync(join(folder, "dir"), { recursive: true });
      symlinkSync(root, join(folder, "dir"));
      writeFileSync(join(root, ".gitignore"), "ignore\n");
      writeFileSync(join(folder, "ignore"), "");
      writeFileSync(join(folder, "other"), "");
      expect(list().sort()).toEqual(["other", "tracked file"]);
      symlinkSync(join(root, ".git"), join(folder, ".git"));
      expect(() => list()).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
