import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { documentFromEdits, documentFromGit, documentFromText, type DiffRowKind } from "../src/shared/changes/diff";
import {
  addComment, clearAll, clearSent, diffCommentBatch, diffLineAnchor, formatDiffCommentsPrompt,
  indexDiffComments, markSendFailed, markSending, markSent, reconcileDiffComments, removeComment,
  updateComment, type DiffResult,
} from "../src/shared/changes/diff-comments";

interface Row { kind: DiffRowKind; text: string; number?: number | null; fileName?: string; copyText?: string }
interface Golden {
  name: string;
  fallbackPath?: string;
  copyText?: string;
  rows: Row[];
  refresh?: Row[];
  selections: {
    start: number; end?: number; text?: string; error?: string; status?: string; row?: number;
    side?: string; line?: number; endLine?: number; key?: string; fingerprint?: string;
  }[];
  prompt: string;
  failSend?: boolean;
  pending?: number;
}

const fixture = new URL("../../Tests/HerdrKitTests/Fixtures/diff-comments-golden.json", import.meta.url);
const cases: Golden[] = JSON.parse(readFileSync(fixture, "utf8"));
const expand = (value: string) => value
  .replaceAll("{wide}", "界".repeat(2500))
  .replaceAll("{wide2640}", "界".repeat(2640))
  .replaceAll("{wide4000}", "界".repeat(4000))
  .replaceAll("{q450}", "q".repeat(450))
  .replaceAll("{q156}", "q".repeat(156));
const empty = () => diffCommentBatch("pane", "repo");

function unwrap<T>(result: DiffResult<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function index(rows: Row[], fallbackPath = "", copyText = "") {
  const files: { name: string; row: number | null; copyText: string }[] = [];
  const mapped = rows.map((row, id) => {
    let file: number | null = null;
    if (row.kind === "file" && (row.fileName !== undefined || row.copyText !== undefined)) {
      file = files.length;
      files.push({ name: row.fileName ?? row.text, row: id, copyText: row.copyText ?? "" });
    }
    return { kind: row.kind, text: expand(row.text), id, number: row.number ?? null, cut: false, file };
  });
  return indexDiffComments({ ...documentFromText(""), copyText, files, rows: mapped }, fallbackPath);
}

test.each(cases)("$name", golden => {
  let batch = empty();
  const original = index(golden.rows, golden.fallbackPath ?? "", golden.copyText ?? "");
  for (const [i, s] of golden.selections.entries()) {
    const result = diffLineAnchor(original, s.start, s.end);
    if (s.error) {
      expect(result).toEqual({ ok: false, error: s.error });
      continue;
    }
    const a = unwrap(result);
    expect([a.startRowIndex, a.endRowIndex]).toEqual([Math.min(s.start, s.end!), Math.max(s.start, s.end!)]);
    expect(a.selectedLines.length + a.contextBefore.length + a.contextAfter.length).toBeLessThanOrEqual(20);
    if (s.key) expect([a.anchorHash, a.lineFingerprint]).toEqual([s.key, s.fingerprint]);
    batch = unwrap(addComment(batch, String(i), a, expand(s.text!)));
  }
  if (golden.refresh) batch = reconcileDiffComments(batch, index(golden.refresh, golden.fallbackPath ?? ""));
  for (const c of batch.comments) {
    const s = golden.selections[Number(c.id)]!;
    expect(c.status).toBe(s.status ?? "anchored");
    expect(c.text).toBe(expand(s.text!));
    if (s.row !== undefined) expect(c.anchor.startRowIndex).toBe(s.row);
    if (s.side) expect(c.anchor.side).toBe(s.side);
    if (s.line) expect(c.anchor.startLine).toBe(s.line);
    if (s.endLine) expect(c.anchor.endLine).toBe(s.endLine);
  }
  const prompt = formatDiffCommentsPrompt(batch);
  expect(Buffer.from(prompt)).toEqual(Buffer.from(expand(golden.prompt)));
  expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(16000);
  expect(prompt).not.toContain("\u2014");
  const result = markSending(batch, "1");
  if (!prompt) {
    expect(result).toEqual({ ok: false, error: "nothingToSend" });
    return;
  }
  const sent = unwrap(result);
  expect(sent.prompt).toBe(prompt);
  if (golden.failSend) {
    const failed = markSendFailed(sent.batch, "1");
    expect(failed).toEqual(batch);
    expect(unwrap(updateComment(failed, "0", "edited")).comments[0]?.text).toBe("edited");
  }
  expect(clearSent(markSent(sent.batch, "1")).comments).toHaveLength(golden.pending ?? 0);
});

const git = (body: string) => indexDiffComments(documentFromText(
  "diff --git a/old b/a/real\nrename from old\nrename to a/real\n--- a/old\n+++ b/a/real\n" + body,
));

test("real Git rows preserve tabs, rename target, clipped tails and both cursors across markers", () => {
  const before = "@@ -8,2 +2,2 @@\n-old\n\\ No newline at end of file\n+\t\u001b[31mnew\u001b[0m\n same\n@@ -90 +42 @@\n-last\n+";
  const rows = git(before + "x".repeat(2200));
  expect(rows[4]?.oldLine).toBe(8);
  expect(rows[6]?.signed).toBe("+\t\u001b[31mnew\u001b[0m");
  expect(rows[7]).toMatchObject({ filePath: "a/real", oldLine: 9, newLine: 3 });
  expect(rows[9]?.oldLine).toBe(90);
  const a = unwrap(diffLineAnchor(rows, 10));
  expect(a.truncated).toBe(true);
  expect(Buffer.byteLength(a.selectedLines[0]!)).toBe(512);
  const b = unwrap(addComment(empty(), "1", a, "Check"));
  expect(reconcileDiffComments(b, git(before + "x".repeat(2200) + "!")).comments[0]?.status).toBe("outdated");
});

test("exact range beats duplicate text and relocation requires the entire signed run", () => {
  const run = "@@ -8 +2 @@\n-old\n+new";
  const a = unwrap(diffLineAnchor(git(run), 4, 5));
  const b = unwrap(addComment(empty(), "1", a, "Check"));
  const refresh = (body: string) => reconcileDiffComments(b, git(body)).comments[0]!;
  expect(refresh(run + "\n@@ -9 +3 @@\n-old\n+new").status).toBe("anchored");
  expect(refresh("@@ -9 +3 @@\n-old\n+new").anchor.oldStartLine).toBe(9);
  expect(refresh("@@ -9 +3 @@\n-old\n+changed").status).toBe("outdated");
});

test("reject invalid bounds, paths, empty, duplicate and excessive drafts", () => {
  const rows = git("@@ -1 +2 @@\n-old\n+new");
  for (const i of [-1, 1.5, NaN, rows.length]) expect(diffLineAnchor(rows, i)).toEqual({ ok: false, error: "invalidIndex" });
  expect(diffLineAnchor(index([{ kind: "file", text: "../bad" }, { kind: "added", text: "" }]), 1))
    .toEqual({ ok: false, error: "invalidPath" });
  const a = unwrap(diffLineAnchor(rows, 4));
  const b = unwrap(addComment(empty(), "1", a, "one"));
  expect(addComment(b, "2", a, " one ")).toEqual({ ok: false, error: "duplicate" });
  expect(addComment(b, "1", a, "two")).toEqual({ ok: false, error: "duplicate" });
  expect(updateComment(b, "1", " \u001b[31m\t ")).toEqual({ ok: false, error: "empty" });
  expect(updateComment(b, "1", "🥲".repeat(2000) + "!")).toEqual({ ok: false, error: "tooLong" });
  let full = b;
  for (let i = 2; i <= 25; i++) full = unwrap(addComment(full, String(i), a, String(i)));
  expect(addComment(full, "26", a, "26")).toEqual({ ok: false, error: "full" });
  expect(b.comments).toHaveLength(1);
});

test("send now, retry and overlapping acknowledgements leave unrelated drafts intact", () => {
  const a = unwrap(diffLineAnchor(git("@@ -1 +2 @@\n-old\n+new"), 5));
  const one = unwrap(addComment(empty(), "1", a, "one"));
  const both = unwrap(addComment(one, "2", a, "two"));
  const first = unwrap(markSending(both, "first", "1"));
  expect(first.prompt).toBe(formatDiffCommentsPrompt(one));
  expect(updateComment(first.batch, "1", "late")).toEqual({ ok: false, error: "notEditable" });
  expect(removeComment(first.batch, "1")).toEqual(first.batch);
  const second = unwrap(markSending(first.batch, "second"));
  const retry = unwrap(markSending(markSendFailed(second.batch, "first"), "retry"));
  expect(markSent(retry.batch, "first")).toEqual(retry.batch);
  const remaining = clearSent(markSent(retry.batch, "second"));
  expect(clearAll(remaining)).toEqual(remaining);
  expect(markSendFailed(remaining, "retry")).toEqual(one);
  expect(removeComment(one, "1")).toEqual(empty());
  expect(clearAll(both)).toEqual(empty());
});

test("tool metadata and a truncation notice consume their copy lines without inventing coordinates", () => {
  const edit = {
    tool: "Edit", path: "/repo/a/x", callId: "a", turnId: "t", turnNumber: 1, turnMessage: "", time: null,
    added: 1, removed: 0, moreLines: 1, lines: [{ kind: "file", text: "file" }, { kind: "added", text: "\tfirst" }],
  } as const;
  const document = documentFromEdits([edit, { ...edit, tool: "Write", lines: [{ kind: "added", text: "\tnext" }] }]);
  const rows = indexDiffComments(document, "a/x");
  expect(rows[2]).toMatchObject({ filePath: "a/x", signed: "+\tfirst", newLine: null });
  expect(rows[5]).toMatchObject({ hunkHeader: "Turn 1 · Write", signed: "+\tnext", newLine: 1 });
});

test("a repeated long range requires the full tail to match and can be reattached", () => {
  const body = "@@ -0,0 +1,2000 @@\n" + "+repeat\n".repeat(1999);
  const rows = git(body + "+end");
  const a = unwrap(diffLineAnchor(rows, 1004, 2003));
  const batch = unwrap(addComment(empty(), "a", a, "Keep this."));
  expect(reconcileDiffComments(batch, rows)).toEqual(batch);
  const changed = git(body + "+changed");
  const stale = reconcileDiffComments(batch, changed);
  expect(stale.comments[0]?.status).toBe("outdated");
  const attached = unwrap(updateComment(stale, "a", "Keep this.", unwrap(diffLineAnchor(changed, 2003))));
  expect(formatDiffCommentsPrompt(attached)).toContain("a/real:2000");
});

test("Git-quoted control-byte paths and combining-mark delimiters are validated safely", () => {
  for (const quoted of ['"b/..\\001/out"', '"b/\\033[31m/abs"', '"b/foo\\rbar"']) {
    const rows = indexDiffComments(documentFromText(`--- /dev/null\n+++ ${quoted}\n@@ -0,0 +1 @@\n+v\n`));
    const addedRow = rows.findIndex(r => r?.signed === "+v");
    expect(diffLineAnchor(rows, addedRow)).toEqual({ ok: false, error: "invalidPath" });
  }
  const emDash = indexDiffComments(documentFromText("diff --git a/a\u2014b b/a\u2014b\n--- a/a\u2014b\n+++ b/a\u2014b\n@@ -0,0 +1 @@\n+v\n"));
  expect(diffLineAnchor(emDash, emDash.findIndex(r => r?.signed === "+v"))).toEqual({ ok: false, error: "invalidPath" });

  const utf8Quoted = indexDiffComments(documentFromText('--- /dev/null\n+++ "b/caf\\303\\251.ts"\n@@ -0,0 +1 @@\n+v\n'));
  expect(unwrap(diffLineAnchor(utf8Quoted, utf8Quoted.findIndex(r => r?.signed === "+v"))).filePath).toBe("café.ts");

  const badMark = index([{ kind: "file", text: "../\u0301out" }, { kind: "hunk", text: "@@ -0,0 +1 @@" }, { kind: "added", text: "v" }]);
  expect(diffLineAnchor(badMark, 2)).toEqual({ ok: false, error: "invalidPath" });
  const okMark = index([{ kind: "file", text: "./\u0301ok" }, { kind: "hunk", text: "@@ -0,0 +1 @@" }, { kind: "added", text: "v" }]);
  expect(unwrap(diffLineAnchor(okMark, 2)).filePath).toBe("\u0301ok");
  const prefixedMark = index([{ kind: "file", text: "a/\u0301ok" }, { kind: "hunk", text: "@@ -0,0 +1 @@" }, { kind: "added", text: "v" }]);
  expect(unwrap(diffLineAnchor(prefixedMark, 2)).filePath).toBe("\u0301ok");
});

test("disappearing duplicate stays outdated across two hunks and across Staged + Not staged", () => {
  const twoHunks = indexDiffComments(documentFromText(
    "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3 +3 @@\n-old\n+v\n@@ -20 +20 @@\n-old\n+v\n",
  ));
  const secondOnly = indexDiffComments(documentFromText(
    "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -20 +20 @@\n-old\n+v\n",
  ));
  const firstIdx = twoHunks.findIndex(r => r?.newLine === 3);
  const secondIdx = twoHunks.findIndex(r => r?.newLine === 20);
  const a1 = unwrap(diffLineAnchor(twoHunks, firstIdx));
  const a2 = unwrap(diffLineAnchor(twoHunks, secondIdx));
  expect(a1.sourceUnique).toBe(false);
  expect(a2.sourceUnique).toBe(false);

  // 2-draft case: first becomes outdated and remains editable, second stays anchored.
  let twoDrafts = unwrap(addComment(empty(), "1", a1, "First"));
  twoDrafts = unwrap(addComment(twoDrafts, "2", a2, "Second"));
  const reconciledTwo = reconcileDiffComments(twoDrafts, secondOnly);
  expect(reconciledTwo.comments.map(c => [c.id, c.status, c.anchor.startLine])).toEqual([
    ["1", "outdated", 3],
    ["2", "anchored", 20],
  ]);
  expect(unwrap(updateComment(reconciledTwo, "1", "Edited outdated")).comments[0]?.text).toBe("Edited outdated");
  expect(formatDiffCommentsPrompt(reconciledTwo)).toContain("Second");
  expect(formatDiffCommentsPrompt(reconciledTwo)).not.toContain("First");

  // 1-draft case: single draft on disappearing copy must not relocate onto surviving copy.
  const singleDraft = unwrap(addComment(empty(), "1", a1, "Only draft"));
  const reconciledSingle = reconcileDiffComments(singleDraft, secondOnly);
  expect(reconciledSingle.comments[0]?.status).toBe("outdated");
  expect(formatDiffCommentsPrompt(reconciledSingle)).toBe("");

  // Staged + Not staged case, including refresh during attempt A followed by failure and retry.
  const stagedAndUnstaged = indexDiffComments(documentFromGit({
    parts: [
      { title: "Staged", text: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3 +3 @@\n-old\n+v\n" },
      { title: "Not staged", text: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -20 +20 @@\n-old\n+v\n" },
    ],
    cut: false,
  }, 1024));
  const unstagedOnly = indexDiffComments(documentFromGit({
    parts: [
      { title: "Not staged", text: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -20 +20 @@\n-old\n+v\n" },
    ],
    cut: false,
  }, 1024));
  const s1 = unwrap(diffLineAnchor(stagedAndUnstaged, stagedAndUnstaged.findIndex(r => r?.newLine === 3)));
  const s2 = unwrap(diffLineAnchor(stagedAndUnstaged, stagedAndUnstaged.findIndex(r => r?.newLine === 20)));
  expect(s1.sourceUnique).toBe(false);
  let stagedBatch = unwrap(addComment(empty(), "staged", s1, "Staged feedback"));
  stagedBatch = unwrap(addComment(stagedBatch, "unstaged", s2, "Unstaged feedback"));
  const attemptA = unwrap(markSending(stagedBatch, "attempt-a"));
  const refreshedInFlight = reconcileDiffComments(attemptA.batch, unstagedOnly);
  const failedRetryReady = markSendFailed(refreshedInFlight, "attempt-a");
  expect(failedRetryReady.comments.map(c => [c.id, c.status])).toEqual([
    ["staged", "outdated"],
    ["unstaged", "anchored"],
  ]);
  const attemptB = unwrap(markSending(failedRetryReady, "attempt-b"));
  expect(attemptB.prompt).toContain("Unstaged feedback");
  expect(attemptB.prompt).not.toContain("Staged feedback");
  // Single draft on Staged disappearing copy also stays outdated.
  const stagedOnlyDraft = unwrap(addComment(empty(), "staged", s1, "Only staged"));
  expect(reconcileDiffComments(stagedOnlyDraft, unstagedOnly).comments[0]?.status).toBe("outdated");
});

test("Git headers preserve literal arrow filenames and renames without aliasing suffix files", () => {
  const arrowDoc = indexDiffComments(documentFromText(
    "diff --git a/name -> x b/name -> x\n--- a/name -> x\n+++ b/name -> x\n@@ -0,0 +1 @@\n+v\n",
  ));
  const suffixDoc = indexDiffComments(documentFromText(
    "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+v\n",
  ));
  const arrowAnchor = unwrap(diffLineAnchor(arrowDoc, arrowDoc.findIndex(r => r?.signed === "+v")));
  expect(arrowAnchor.filePath).toBe("name -> x");
  const arrowBatch = unwrap(addComment(empty(), "1", arrowAnchor, "Arrow file"));
  expect(formatDiffCommentsPrompt(arrowBatch)).toContain("Diff review: name -> x:1 (new)");
  expect(reconcileDiffComments(arrowBatch, suffixDoc).comments[0]?.status).toBe("outdated");

  for (const target of ["name -> x", "name → x"]) {
    const renamed = indexDiffComments(documentFromText(
      `diff --git a/old file b/${target}\nrename from old file\nrename to ${target}\n--- a/old file\n+++ b/${target}\n@@ -0,0 +1 @@\n+v\n`,
    ));
    const anchor = unwrap(diffLineAnchor(renamed, renamed.findIndex(r => r?.signed === "+v")));
    expect(anchor.filePath).toBe(target);
  }

  const deleted = indexDiffComments(documentFromText(
    "diff --git a/name -> x b/name -> x\n--- a/name -> x\n+++ /dev/null\n@@ -1 +0,0 @@\n-v\n",
  ));
  expect(unwrap(diffLineAnchor(deleted, deleted.findIndex(r => r?.signed === "-v"))).filePath).toBe("name -> x");

  const toolDoc = documentFromEdits([{
    tool: "Edit", path: "/repo/name -> x", callId: "c1", turnId: "t1", turnNumber: 1, turnMessage: "", time: null,
    added: 1, removed: 0, moreLines: 0, lines: [{ kind: "added", text: "v" }],
  }]);
  const toolRows = indexDiffComments(toolDoc, "name -> x");
  expect(unwrap(diffLineAnchor(toolRows, 1)).filePath).toBe("name -> x");

  for (const ambiguous of ["a -> b -> c", "old → name -> x", " -> x", "x -> "]) {
    const rows = index([{ kind: "file", text: ambiguous }, { kind: "hunk", text: "@@ -0,0 +1 @@" }, { kind: "added", text: "v" }]);
    expect(diffLineAnchor(rows, 2)).toEqual({ ok: false, error: "invalidPath" });
  }
});

test("compact unnumbered tool comments keep bounded locators and defer overflow", () => {
  const doc = documentFromEdits([
    {
      tool: "Edit", path: "/repo/x", callId: "e1", turnId: "t1", turnNumber: 1, turnMessage: "", time: null,
      added: 1, removed: 0, moreLines: 0, lines: [{ kind: "added", text: "content1" }],
    },
    {
      tool: "Edit", path: "/repo/x", callId: "e2", turnId: "t2", turnNumber: 2, turnMessage: "", time: null,
      added: 1, removed: 0, moreLines: 0, lines: [{ kind: "added", text: "content2" }],
    },
  ]);
  const rows = indexDiffComments(doc, "x");
  const a1 = unwrap(diffLineAnchor(rows, rows.findIndex(r => r?.signed === "+content1")));
  const a2 = unwrap(diffLineAnchor(rows, rows.findIndex(r => r?.signed === "+content2")));
  const wide2640 = "界".repeat(2640);
  let batch = unwrap(addComment(empty(), "1", a1, wide2640));
  batch = unwrap(addComment(batch, "2", a2, wide2640));

  const firstSend = unwrap(markSending(batch, "a1"));
  expect(Buffer.byteLength(firstSend.prompt)).toBeLessThanOrEqual(16000);
  expect(firstSend.prompt).toContain("Turn 1 · Edit");
  expect(firstSend.prompt).toContain("+content1");
  expect(firstSend.prompt).not.toContain("+content2");
  expect(firstSend.batch.comments.map(c => [c.id, c.delivery])).toEqual([
    ["1", "sending"],
    ["2", "pending"],
  ]);

  const afterFirst = clearSent(markSent(firstSend.batch, "a1"));
  expect(afterFirst.comments.map(c => c.id)).toEqual(["2"]);
  const secondSend = unwrap(markSending(afterFirst, "a2"));
  expect(secondSend.prompt).toContain("Turn 2 · Edit");
  expect(secondSend.prompt).toContain("+content2");
  expect(clearSent(markSent(secondSend.batch, "a2")).comments).toHaveLength(0);

  // Single max-length unnumbered comment with 20 long lines still fits via compact locator.
  const longDoc = documentFromEdits([{
    tool: "Edit", path: "/repo/x", callId: "e3", turnId: "t3", turnNumber: 3, turnMessage: "", time: null,
    added: 20, removed: 0, moreLines: 0,
    lines: Array.from({ length: 20 }, (_, i) => ({ kind: "added" as const, text: `line${i}-` + "a".repeat(600) })),
  }]);
  const longRows = indexDiffComments(longDoc, "x");
  const longAnchor = unwrap(diffLineAnchor(longRows, 1, 20));
  const maxBatch = unwrap(addComment(empty(), "max", longAnchor, "界".repeat(4000)));
  const maxPrompt = formatDiffCommentsPrompt(maxBatch);
  expect(maxPrompt).toContain("Turn 3 · Edit");
  expect(maxPrompt).toContain("+line0-");
  expect(maxPrompt).toContain("[Snippet truncated]");
  expect(Buffer.byteLength(maxPrompt)).toBeLessThanOrEqual(16000);
});

test("context-only label derives from full selection before 20-line snippet cap", () => {
  const ctxLines = Array.from({ length: 20 }, (_, i) => ` c${i + 1}`).join("\n");
  const mixedWithAdded = indexDiffComments(documentFromText(
    `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,20 +1,21 @@\n${ctxLines}\n+added21\n`,
  ));
  const aNew = unwrap(diffLineAnchor(mixedWithAdded, 2, 22));
  expect(aNew.contextOnly).toBe(false);
  expect(formatDiffCommentsPrompt(unwrap(addComment(empty(), "1", aNew, "Check")))).toContain("Diff review: x:1-21 (new)");

  const allCtx = indexDiffComments(documentFromText(
    `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,21 +1,21 @@\n${ctxLines}\n c21\n`,
  ));
  const aCtx = unwrap(diffLineAnchor(allCtx, 2, 22));
  expect(aCtx.contextOnly).toBe(true);
  expect(formatDiffCommentsPrompt(unwrap(addComment(empty(), "1", aCtx, "Check")))).toContain("Diff review: x:1-21 (context)");
});

test("capped source and capped destination at 20,000-row limit disable text-only relocation", () => {
  // cappedSource: 1 file + 1 hunk + 19,998 shown added lines + hidden +v at line 19,999.
  const cappedSourceText = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,19999 @@\n+v\n" + "+z\n".repeat(19997) + "+v\n";
  const cappedSourceIndex = indexDiffComments(documentFromText(cappedSourceText));
  const line1 = unwrap(diffLineAnchor(cappedSourceIndex, 2));
  expect(line1.sourceUnique).toBe(false);
  const batchA = unwrap(addComment(empty(), "1", line1, "Delete line 1"));
  const attemptA = unwrap(markSending(batchA, "attempt-a"));
  const removedFirstText = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,19998 @@\n" + "+z\n".repeat(19997) + "+v\n";
  const refreshedA = reconcileDiffComments(attemptA.batch, indexDiffComments(documentFromText(removedFirstText)));
  const retryReady = markSendFailed(refreshedA, "attempt-a");
  expect(retryReady.comments[0]?.status).toBe("outdated");
  expect(formatDiffCommentsPrompt(retryReady)).toBe("");
  expect(unwrap(updateComment(retryReady, "1", "Still editable")).comments[0]?.text).toBe("Still editable");

  // cappedDest: complete source relocates into a capped destination with a hidden duplicate.
  const smallSource = indexDiffComments(documentFromText("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,2 @@\n+v\n+z\n"));
  const smallAnchor = unwrap(diffLineAnchor(smallSource, 2));
  expect(smallAnchor.sourceUnique).toBe(true);
  const smallBatch = unwrap(addComment(empty(), "1", smallAnchor, "Move?"));
  const cappedDestText = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,19999 @@\n+z\n+v\n" + "+z\n".repeat(19996) + "+v\n";
  const reconciledDest = reconcileDiffComments(smallBatch, indexDiffComments(documentFromText(cappedDestText)));
  expect(reconciledDest.comments[0]?.status).toBe("outdated");
  expect(unwrap(updateComment(reconciledDest, "1", "Editable")).comments[0]?.text).toBe("Editable");

  // Cut document also blocks relocation.
  const cutDest = indexDiffComments(documentFromGit({
    parts: [{ title: "", text: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,2 @@\n+z\n+v\n" }],
    cut: true,
  }, 64));
  expect(reconcileDiffComments(smallBatch, cutDest).comments[0]?.status).toBe("outdated");
});

test("identical exact coordinates across Staged/Not staged and same-turn edits cannot cross-attach", () => {
  const stagedDiff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,5 +1,5 @@\n-p\n-q\n-r\n-s\n-t\n+l\n+m\n+v\n+n\n+o\n";
  const unstagedDiff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,5 +1,5 @@\n-l\n-m\n-v\n-n\n-o\n+n\n+o\n+v\n+l\n+m\n";
  const bothSections = indexDiffComments(documentFromGit({
    parts: [
      { title: "Staged", text: stagedDiff },
      { title: "Not staged", text: unstagedDiff },
    ],
    cut: false,
  }, 2048));
  const unstagedOnly = indexDiffComments(documentFromGit({
    parts: [{ title: "Not staged", text: unstagedDiff }],
    cut: false,
  }, 2048));
  const vIndices = bothSections.map((r, i) => r?.signed === "+v" ? i : -1).filter(i => i >= 0);
  expect(vIndices).toHaveLength(2);
  const stagedAnchor = unwrap(diffLineAnchor(bothSections, vIndices[0]!));
  const unstagedAnchor = unwrap(diffLineAnchor(bothSections, vIndices[1]!));
  expect(stagedAnchor.anchorHash).not.toBe(unstagedAnchor.anchorHash);
  expect(stagedAnchor.exactKeyUnique).toBe(true);
  expect(stagedAnchor.sourceUnique).toBe(false);

  // 1-draft case (Staged alone) across in-flight refresh + failure + retry.
  const oneDraft = unwrap(addComment(empty(), "staged", stagedAnchor, "Staged only"));
  const oneAttempt = unwrap(markSending(oneDraft, "a1"));
  const oneFailed = markSendFailed(reconcileDiffComments(oneAttempt.batch, unstagedOnly), "a1");
  expect(oneFailed.comments[0]?.status).toBe("outdated");
  expect(formatDiffCommentsPrompt(oneFailed)).toBe("");
  expect(unwrap(updateComment(oneFailed, "staged", "Re-edited")).comments[0]?.text).toBe("Re-edited");

  // 2-draft case (Staged + Not staged): Staged becomes outdated, Not staged stays anchored.
  let twoDrafts = unwrap(addComment(empty(), "staged", stagedAnchor, "Staged feedback"));
  twoDrafts = unwrap(addComment(twoDrafts, "unstaged", unstagedAnchor, "Unstaged feedback"));
  const twoAttempt = unwrap(markSending(twoDrafts, "a2"));
  const twoFailed = markSendFailed(reconcileDiffComments(twoAttempt.batch, unstagedOnly), "a2");
  expect(twoFailed.comments.map(c => [c.id, c.status])).toEqual([
    ["staged", "outdated"],
    ["unstaged", "anchored"],
  ]);
  const retry = unwrap(markSending(twoFailed, "a3"));
  expect(retry.prompt).toContain("Unstaged feedback");
  expect(retry.prompt).not.toContain("Staged feedback");

  // Two identical unnumbered Edit calls in the same turn share anchorHash -> exactKeyUnique is false.
  const dupEdits = indexDiffComments(documentFromEdits([
    {
      tool: "Edit", path: "/repo/x", callId: "e1", turnId: "t1", turnNumber: 1, turnMessage: "", time: null,
      added: 1, removed: 0, moreLines: 0, lines: [{ kind: "added", text: "v" }],
    },
    {
      tool: "Edit", path: "/repo/x", callId: "e2", turnId: "t1", turnNumber: 1, turnMessage: "", time: null,
      added: 1, removed: 0, moreLines: 0, lines: [{ kind: "added", text: "v" }],
    },
  ]), "x");
  const singleEdit = indexDiffComments(documentFromEdits([
    {
      tool: "Edit", path: "/repo/x", callId: "e2", turnId: "t1", turnNumber: 1, turnMessage: "", time: null,
      added: 1, removed: 0, moreLines: 0, lines: [{ kind: "added", text: "v" }],
    },
  ]), "x");
  const e1 = unwrap(diffLineAnchor(dupEdits, 1));
  const e2 = unwrap(diffLineAnchor(dupEdits, 3));
  expect(e1.exactKeyUnique).toBe(false);
  expect(e2.exactKeyUnique).toBe(false);
  const editBatch = unwrap(addComment(empty(), "e1", e1, "First edit"));
  expect(reconcileDiffComments(editBatch, singleEdit).comments[0]?.status).toBe("outdated");
});

test("same-turn shared-prefix edits stay distinguishable in compact mode and prefer full entries first", () => {
  const prefix = "q".repeat(450);
  const tailLines = Array.from({ length: 12 }, (_, i) => ({ kind: "added" as const, text: prefix + String(i + 2) }));
  const sameTurnDoc = documentFromEdits([
    {
      tool: "Edit", path: "/repo/x", callId: "e1", turnId: "t1", turnNumber: 1, turnMessage: "", time: null,
      added: 13, removed: 0, moreLines: 0, lines: [{ kind: "added", text: prefix + "first" }, ...tailLines],
    },
    {
      tool: "Edit", path: "/repo/x", callId: "e2", turnId: "t1", turnNumber: 1, turnMessage: "", time: null,
      added: 13, removed: 0, moreLines: 0, lines: [{ kind: "added", text: prefix + "second" }, ...tailLines],
    },
  ]);
  const rows = indexDiffComments(sameTurnDoc, "x");
  const a1 = unwrap(diffLineAnchor(rows, 1, 13));
  const a2 = unwrap(diffLineAnchor(rows, 15, 27));
  const wide4000 = "界".repeat(4000);
  const promptA = formatDiffCommentsPrompt(unwrap(addComment(empty(), "a", a1, wide4000)));
  const promptB = formatDiffCommentsPrompt(unwrap(addComment(empty(), "b", a2, wide4000)));
  expect(Buffer.byteLength(promptA)).toBeLessThanOrEqual(16000);
  expect(Buffer.byteLength(promptB)).toBeLessThanOrEqual(16000);
  expect(promptA).not.toBe(promptB);
  expect(promptA).toContain("edit #1, rows 1-13");
  expect(promptB).toContain("edit #2, rows 1-13");

  // Full-first overflow on two distinct same-turn edits with 2,640-char and 2,500-char CJK comments.
  const twoSingleLineEdits = indexDiffComments(documentFromEdits([
    {
      tool: "Edit", path: "/repo/x", callId: "e1", turnId: "t1", turnNumber: 1, turnMessage: "", time: null,
      added: 1, removed: 0, moreLines: 0, lines: [{ kind: "added", text: prefix + "first" }],
    },
    {
      tool: "Edit", path: "/repo/x", callId: "e2", turnId: "t1", turnNumber: 1, turnMessage: "", time: null,
      added: 1, removed: 0, moreLines: 0, lines: [{ kind: "added", text: prefix + "second" }],
    },
  ]), "x");
  const s1 = unwrap(diffLineAnchor(twoSingleLineEdits, 1));
  const s2 = unwrap(diffLineAnchor(twoSingleLineEdits, 3));
  for (const count of [2640, 2500]) {
    const comment = "界".repeat(count);
    let batch = unwrap(addComment(empty(), "1", s1, comment));
    batch = unwrap(addComment(batch, "2", s2, comment));
    const first = unwrap(markSending(batch, "a1"));
    expect(Buffer.byteLength(first.prompt)).toBeLessThanOrEqual(16000);
    expect(first.prompt).toContain("edit #1, row 1");
    expect(first.prompt).toContain(prefix + "first");
    expect(first.prompt).not.toContain("second");
    const rest = clearSent(markSent(first.batch, "a1"));
    expect(rest.comments.map(c => c.id)).toEqual(["2"]);
    const second = unwrap(markSending(rest, "a2"));
    expect(second.prompt).toContain("edit #2, row 1");
    expect(second.prompt).toContain(prefix + "second");
  }
});

test("leading BOM in quoted headers, overlapping arrows, and conflicting +++ headers fail safely", () => {
  const bomRename = indexDiffComments(documentFromText(
    'diff --git a/old "b/\\357\\273\\277x"\nrename from old\nrename to "\\357\\273\\277x"\n@@ -0,0 +1 @@\n+v\n',
  ));
  const bomAnchor = unwrap(diffLineAnchor(bomRename, bomRename.findIndex(r => r?.signed === "+v")));
  expect(bomAnchor.filePath).toBe("\ufeffx");
  const plainX = indexDiffComments(documentFromText("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+v\n"));
  expect(reconcileDiffComments(unwrap(addComment(empty(), "1", bomAnchor, "Check BOM")), plainX).comments[0]?.status).toBe("outdated");

  for (const overlapping of ["a -> -> b", "a → → b", "a -> → b", "a → -> b"]) {
    const rows = index([{ kind: "file", text: overlapping }, { kind: "hunk", text: "@@ -0,0 +1 @@" }, { kind: "added", text: "v" }]);
    expect(diffLineAnchor(rows, 2)).toEqual({ ok: false, error: "invalidPath" });
  }

  const conflictingHeaders = index([
    { kind: "file", text: "b", fileName: "b", copyText: "--- a/a\n+++ b/a\n+++ b/b\n@@ -0,0 +1 @@\n+v\n" },
    { kind: "hunk", text: "@@ -0,0 +1 @@" },
    { kind: "added", text: "v" },
  ]);
  expect(diffLineAnchor(conflictingHeaders, 2)).toEqual({ ok: false, error: "invalidPath" });
});
