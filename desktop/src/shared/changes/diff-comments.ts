// Pure Changes model. Keep the wire text and UTF-8 identities in sync with HerdrKit/DiffComments.swift.
import { stripAnsiSequences } from "../backends/tmux";
import { rowSign, type DiffDocument } from "./diff";

export interface DiffLineAnchor {
  readonly filePath: string;
  readonly sectionTitle: string;
  readonly hunkHeader: string | null;
  readonly startRowIndex: number;
  readonly endRowIndex: number;
  readonly editOrdinal: number;
  readonly hunkStartRow: number;
  readonly hunkEndRow: number;
  readonly side: "old" | "new" | "mixed";
  /** New coordinates where present, otherwise old. Mixed ranges retain both spans. */
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly oldStartLine: number | null;
  readonly oldEndLine: number | null;
  readonly selectedLines: readonly string[];
  readonly contextBefore: readonly string[];
  readonly contextAfter: readonly string[];
  readonly contextOnly: boolean;
  readonly sourceUnique: boolean;
  readonly exactKeyUnique: boolean;
  readonly truncated: boolean;
  readonly anchorHash: string;
  readonly lineFingerprint: string;
}

export type DiffCommentError = "invalidIndex" | "nonCode" | "differentHunk" | "invalidPath"
  | "empty" | "tooLong" | "duplicate" | "full" | "notEditable" | "nothingToSend";
export type DiffResult<T> = { ok: true; value: T } | { ok: false; error: DiffCommentError };
const success = <T>(value: T): DiffResult<T> => ({ ok: true, value });
const fail = (error: DiffCommentError): DiffResult<never> => ({ ok: false, error });

const encoder = new TextEncoder();
const fatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const bytes = (text: string) => encoder.encode(text).length;
const clean = (text: string) => stripAnsiSequences(text)
  .replace(/[^\t\n\x20-\x7e\u00a0-\uffff]/g, "").replaceAll("\u2014", "-");
const singleLine = (text: string) => clean(text).replaceAll("\n", "\\n");

function isPathWhitespace(code: number): boolean {
  return code === 0x20 || code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a)
    || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

function isBlankPath(text: string): boolean {
  for (const scalar of text) {
    if (!isPathWhitespace(scalar.codePointAt(0)!)) return false;
  }
  return true;
}

function hasUnsafePathScalar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i)!;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029
      || (code >= 0xd800 && code <= 0xdfff)) return true;
    if (code > 0xffff) i++;
  }
  return false;
}

// FNV-1a over length-delimited UTF-8 fields. Never use platform string hashes.
function fingerprint(parts: readonly string[]): bigint {
  let hash = 0xcbf29ce484222325n;
  for (const part of parts) {
    const data = encoder.encode(part);
    for (const field of [encoder.encode(data.length + ":"), data]) {
      for (const byte of field) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    }
  }
  return hash;
}
const hex = (hash: bigint) => hash.toString(16).padStart(16, "0");

interface Line {
  readonly filePath: string;
  readonly sectionTitle: string;
  readonly hunk: number;
  readonly hunkHeader: string | null;
  readonly editOrdinal: number;
  readonly hunkRow: number;
  readonly fileComplete: boolean;
  readonly signed: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly prefix: bigint;
  readonly runStart: number;
}
export type DiffCommentIndex = readonly (Line | null)[];

// Rolling hash of the signed row hashes. Comparing every possible window on a
// refresh stays linear even for thousands of repeated lines in a single hunk.
const base = 1000003n;
function power(count: number): bigint {
  let result = 1n;
  for (let i = 0; i < count; i++) result = BigInt.asUintN(64, result * base);
  return result;
}
function content(index: DiffCommentIndex, start: number, end: number, factor: bigint): bigint {
  return BigInt.asUintN(64, index[end]!.prefix - (index[start - 1]?.prefix ?? 0n) * factor);
}

const gitEscapes: Readonly<Record<number, number>> = {
  0x61: 7, 0x62: 8, 0x74: 9, 0x6e: 10, 0x76: 11, 0x66: 12, 0x72: 13, 0x22: 0x22, 0x5c: 0x5c,
};

function unquoteGitName(text: string): { name: string; rest: string } | null {
  const data = encoder.encode(text);
  if (data[0] !== 0x22) return null;
  const out: number[] = [];
  let i = 1;
  while (i < data.length) {
    const byte = data[i]!;
    if (byte === 0x22) {
      try {
        return {
          name: fatalDecoder.decode(new Uint8Array(out)),
          rest: fatalDecoder.decode(data.subarray(i + 1)),
        };
      } catch {
        return null;
      }
    }
    if (byte === 0x5c) {
      if (i + 1 >= data.length) return null;
      const next = data[i + 1]!;
      const plain = gitEscapes[next];
      if (plain !== undefined) {
        out.push(plain);
        i += 2;
        continue;
      }
      if (i + 3 < data.length) {
        const d0 = data[i + 1]!, d1 = data[i + 2]!, d2 = data[i + 3]!;
        if (d0 >= 0x30 && d0 <= 0x33 && d1 >= 0x30 && d1 <= 0x37 && d2 >= 0x30 && d2 <= 0x37) {
          out.push(((d0 - 0x30) << 6) | ((d1 - 0x30) << 3) | (d2 - 0x30));
          i += 4;
          continue;
        }
      }
      return null;
    }
    out.push(byte);
    i += 1;
  }
  return null;
}

const stripPrefix = (text: string, prefix: string) => text.startsWith(prefix) ? text.slice(prefix.length) : text;
const withoutCR = (text: string) => text.endsWith("\r") ? text.slice(0, -1) : text;

function validatePath(raw: string, stripGitPrefix: boolean): string {
  if (hasUnsafePathScalar(raw) || singleLine(raw) !== raw) return "";
  let path = raw;
  if (stripGitPrefix) {
    if (path.startsWith("a/")) path = path.slice(2);
    else if (path.startsWith("b/")) path = path.slice(2);
  }
  if (path.startsWith("/") || path.split("/").includes("..")) return "";
  while (path.startsWith("./")) path = path.slice(2);
  if (isBlankPath(path) || path === "." || path.startsWith("/") || path.split("/").includes("..")) return "";
  if (bytes(path) > 2048 || hasUnsafePathScalar(path) || singleLine(path) !== path) return "";
  return path;
}

function pathFromDisplayLabel(label: string, parsed: boolean): string {
  if (hasUnsafePathScalar(label) || singleLine(label) !== label) return "";
  const matches: { start: number; end: number }[] = [];
  for (let i = 0; i < label.length; ) {
    if (label.startsWith(" -> ", i)) {
      matches.push({ start: i, end: i + 4 });
      i += 3;
    } else if (label.startsWith(" → ", i)) {
      matches.push({ start: i, end: i + 3 });
      i += 2;
    } else {
      i += 1;
    }
  }
  if (matches.length === 0) return validatePath(label, !parsed);
  if (matches.length > 1) return "";
  const left = label.slice(0, matches[0]!.start);
  const right = label.slice(matches[0]!.end);
  if (isBlankPath(left) || isBlankPath(right)) return "";
  return validatePath(right, !parsed);
}

type GitHeaderPath = { kind: "none" } | { kind: "invalid" } | { kind: "path"; raw: string };

function parseHeaderField(text: string, prefix: string): { path?: string; devNull?: boolean; malformed?: boolean } {
  const tab = text.indexOf("\t");
  const field = tab < 0 ? text : text.slice(0, tab);
  if (field === "/dev/null") return { devNull: true };
  if (field.startsWith('"')) {
    const quoted = unquoteGitName(field);
    if (!quoted || quoted.rest.length > 0) return { malformed: true };
    return { path: stripPrefix(quoted.name, prefix) };
  }
  return { path: stripPrefix(field, prefix) };
}

function parseRenameField(text: string): { path?: string; malformed?: boolean } {
  if (text.startsWith('"')) {
    const quoted = unquoteGitName(text);
    if (!quoted || quoted.rest.length > 0) return { malformed: true };
    return { path: quoted.name };
  }
  return { path: text };
}

function parseDiffGitLine(rest: string): { old?: string; fresh?: string; ambiguous?: boolean; malformed?: boolean } {
  if (rest.startsWith('"')) {
    const first = unquoteGitName(rest);
    if (!first || !first.rest.startsWith(" ")) return { malformed: true };
    const tail = first.rest.slice(1);
    if (tail.startsWith('"')) {
      const second = unquoteGitName(tail);
      if (!second || second.rest.length > 0) return { malformed: true };
      return { old: stripPrefix(first.name, "a/"), fresh: stripPrefix(second.name, "b/") };
    }
    return { old: stripPrefix(first.name, "a/"), fresh: stripPrefix(tail, "b/") };
  }
  if (rest.endsWith('"')) {
    let found: { old: string; fresh: string } | null = null;
    for (let i = 0; i + 1 < rest.length; i++) {
      if (rest[i] !== " " || rest[i + 1] !== '"') continue;
      const second = unquoteGitName(rest.slice(i + 1));
      if (!second || second.rest.length > 0 || !second.name.startsWith("b/")) continue;
      if (found) return { ambiguous: true };
      found = { old: stripPrefix(rest.slice(0, i), "a/"), fresh: stripPrefix(second.name, "b/") };
    }
    return found ?? { malformed: true };
  }
  const utf8 = encoder.encode(rest);
  if (utf8.length % 2 === 1) {
    const half = (utf8.length - 1) / 2;
    if (utf8[half] === 0x20) {
      try {
        const left = fatalDecoder.decode(utf8.subarray(0, half));
        const right = fatalDecoder.decode(utf8.subarray(half + 1));
        if (left.startsWith("a/") && right.startsWith("b/") && left.slice(2) === right.slice(2)) {
          return { old: left.slice(2), fresh: right.slice(2) };
        }
      } catch {
        // Not a valid symmetric split.
      }
    }
  }
  if (rest.startsWith("a/")) {
    let split = -1;
    let count = 0;
    let search = 2;
    while (search < rest.length) {
      const pos = rest.indexOf(" b/", search);
      if (pos < 0) break;
      split = pos;
      count += 1;
      search = pos + 3;
    }
    if (count === 1 && split >= 0) {
      return { old: rest.slice(2, split), fresh: rest.slice(split + 3) };
    }
  }
  return { ambiguous: true };
}

function extractGitTargetPath(copyText: string): GitHeaderPath {
  if (!copyText) return { kind: "none" };
  const lines = copyText.split("\n");
  let sawHeader = false;
  let malformed = false;
  let gitAmbiguous = false;
  let gitOld: string | null = null, gitNew: string | null = null;
  let renameFrom: string | null = null, renameTo: string | null = null;
  let headerOld: string | null = null, headerNew: string | null = null;
  let sawRenameFrom = false, sawRenameTo = false, sawHeaderOld = false, sawHeaderNew = false;
  let newDevNull = false;
  for (let i = 0; i < lines.length; i++) {
    const line = withoutCR(lines[i]!);
    if (line.startsWith("@@")) break;
    if (line.startsWith("diff --git ")) {
      sawHeader = true;
      const parsed = parseDiffGitLine(line.slice("diff --git ".length));
      if (parsed.malformed) malformed = true;
      else if (parsed.ambiguous) gitAmbiguous = true;
      else {
        gitOld = parsed.old ?? null;
        gitNew = parsed.fresh ?? null;
        gitAmbiguous = false;
      }
    } else if (line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
      sawHeader = true;
      const rest = line.startsWith("diff --cc ") ? line.slice("diff --cc ".length) : line.slice("diff --combined ".length);
      const parsed = parseRenameField(rest);
      if (parsed.malformed) malformed = true;
      else {
        gitOld = parsed.path ?? null;
        gitNew = parsed.path ?? null;
        gitAmbiguous = false;
      }
    } else if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
      sawHeader = true;
      const rest = line.startsWith("rename from ") ? line.slice("rename from ".length) : line.slice("copy from ".length);
      const parsed = parseRenameField(rest);
      if (parsed.malformed) malformed = true;
      else if (sawRenameFrom && renameFrom !== (parsed.path ?? null)) malformed = true;
      else {
        renameFrom = parsed.path ?? null;
        sawRenameFrom = true;
      }
    } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      sawHeader = true;
      const rest = line.startsWith("rename to ") ? line.slice("rename to ".length) : line.slice("copy to ".length);
      const parsed = parseRenameField(rest);
      if (parsed.malformed) malformed = true;
      else if (sawRenameTo && renameTo !== (parsed.path ?? null)) malformed = true;
      else {
        renameTo = parsed.path ?? null;
        sawRenameTo = true;
      }
    } else if (line.startsWith("--- ") && i + 1 < lines.length && withoutCR(lines[i + 1]!).startsWith("+++ ")) {
      sawHeader = true;
      const oldParsed = parseHeaderField(line.slice(4), "a/");
      const newParsed = parseHeaderField(withoutCR(lines[i + 1]!).slice(4), "b/");
      if (oldParsed.malformed || newParsed.malformed) malformed = true;
      else {
        const nextOld = oldParsed.devNull ? null : oldParsed.path ?? null;
        const nextNew = newParsed.devNull ? null : newParsed.path ?? null;
        const nextNewDevNull = !!newParsed.devNull;
        if ((sawHeaderOld && headerOld !== nextOld) || (sawHeaderNew && (headerNew !== nextNew || newDevNull !== nextNewDevNull))) {
          malformed = true;
        } else {
          headerOld = nextOld;
          headerNew = nextNew;
          newDevNull = nextNewDevNull;
          sawHeaderOld = true;
          sawHeaderNew = true;
        }
      }
      i += 1;
    } else if (line.startsWith("+++ ")) {
      sawHeader = true;
      const newParsed = parseHeaderField(line.slice(4), "b/");
      if (newParsed.malformed) malformed = true;
      else {
        const nextNew = newParsed.devNull ? null : newParsed.path ?? null;
        const nextNewDevNull = !!newParsed.devNull;
        if (sawHeaderNew && (headerNew !== nextNew || newDevNull !== nextNewDevNull)) malformed = true;
        else {
          headerNew = nextNew;
          newDevNull = nextNewDevNull;
          sawHeaderNew = true;
        }
      }
    }
  }
  if (!sawHeader) return { kind: "none" };
  if (malformed) return { kind: "invalid" };
  const target = newDevNull
    ? (headerOld ?? renameFrom ?? (gitAmbiguous ? null : gitOld))
    : (headerNew ?? renameTo ?? (gitAmbiguous ? null : gitNew));
  return target === null ? { kind: "invalid" } : { kind: "path", raw: target };
}

const maxDisplayRows = 20_000;
const binaryNoticeText = "Binary file: its changes are not shown.";
const isDocTruncationNotice = (text: string) =>
  (text.startsWith("Longer than ") && text.endsWith(": the rest is not shown."))
  || text.endsWith(" not shown here. Copy copies them.");
function hasUnconsumedCodeOrHunk(raw: readonly string[], cursor: number): boolean {
  for (let i = cursor; i < raw.length; i++) {
    const line = withoutCR(raw[i]!);
    if (!line) continue;
    if (line.startsWith("@@") || line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) return true;
  }
  return false;
}

function coordinate(start: number, offset: number, count: number): number | null {
  return offset < count && start > 0 && Number.isSafeInteger(start + offset) ? start + offset : null;
}

/** Index once per refresh. Pass a repo-relative fallback for a tool edit without a file row. */
export function indexDiffComments(document: DiffDocument, fallbackPath = ""): DiffCommentIndex {
  const literalFallback = validatePath(fallbackPath, false);
  let filePath = literalFallback;
  let sectionTitle = "";
  let hunk = -1;
  let hunkHeader: string | null = null;
  let editOrdinal = 0;
  let hunkCodeRow = 0;
  let ranges: RegExpExecArray | null = null;
  let old = 0, fresh = 0;
  let raw = document.files.length ? [] : document.copyText.split("\n");
  let cursor = 0;
  let prefixHash = 0n, runStart = 0;
  let docIncomplete = document.cut || document.rows.length >= maxDisplayRows || document.files.some(f => f.row === null);
  const incompleteFiles = new Set<string>();
  const hunkCounts = new Map<string, number>();
  const finishBlock = () => {
    if (filePath && hasUnconsumedCodeOrHunk(raw, cursor)) incompleteFiles.add(filePath);
  };
  const indexed = document.rows.map((row, index) => {
    if (row.kind === "file" || row.kind === "section") {
      finishBlock();
      const file = row.file === null ? undefined : document.files[row.file];
      if (row.kind === "section") {
        sectionTitle = row.text;
        filePath = literalFallback;
      } else {
        const extracted = extractGitTargetPath(file?.copyText ?? "");
        if (extracted.kind === "path") filePath = validatePath(extracted.raw, false);
        else if (extracted.kind === "invalid") filePath = "";
        else filePath = pathFromDisplayLabel(file?.name ?? row.text, !!file);
      }
      raw = file?.copyText.split("\n") ?? [];
      cursor = 0;
      hunk = index;
      hunkHeader = null;
      editOrdinal = 0;
      hunkCodeRow = 0;
      ranges = null;
    } else if (row.kind === "hunk") {
      hunk = index;
      // Copy retains tabs, terminal bytes and tails that the display has replaced or clipped.
      const prefix = row.text.startsWith("@@") ? "@@" : "# ";
      while (cursor < raw.length && !raw[cursor]!.startsWith(prefix)) cursor++;
      hunkHeader = (raw[cursor++]?.slice(prefix === "@@" ? 0 : 2) ?? row.text).replace(/\r$/, "");
      ranges = /^@@ -(\d+)(?:,(\d+))? +\+(\d+)(?:,(\d+))? @@/.exec(hunkHeader);
      old = fresh = 0;
      hunkCodeRow = 0;
      const countKey = `${filePath.length}:${filePath}|${sectionTitle.length}:${sectionTitle}|${hunkHeader}`;
      editOrdinal = (hunkCounts.get(countKey) ?? 0) + 1;
      hunkCounts.set(countKey, editOrdinal);
    } else if (row.kind === "noNewline" ||
      ((row.kind === "meta" || row.kind === "notice") && hunkHeader && !hunkHeader.startsWith("@@"))) {
      // Tool edits copy file metadata and "more lines" notices into the block.
      cursor++;
    }
    if (row.kind === "notice" && row.text !== binaryNoticeText) {
      if (isDocTruncationNotice(row.text) || !filePath) docIncomplete = true;
      else incompleteFiles.add(filePath);
    }
    const sign = rowSign(row);
    if (!sign) {
      prefixHash = 0n;
      runStart = index + 1;
      return null;
    }
    const original = raw[cursor++];
    const signed = original?.startsWith(sign) ? original.replace(/\r$/, "") : sign + row.text;
    const oldLine = sign === "+" || !ranges ? null : coordinate(+ranges[1]!, old++, Number(ranges[2] ?? 1));
    const newLine = sign === "-" ? null : ranges ? coordinate(+ranges[3]!, fresh++, Number(ranges[4] ?? 1))
      : coordinate(row.number ?? 0, 0, 1);
    if (editOrdinal === 0) {
      const countKey = `${filePath.length}:${filePath}|${sectionTitle.length}:${sectionTitle}|`;
      editOrdinal = (hunkCounts.get(countKey) ?? 0) + 1;
      hunkCounts.set(countKey, editOrdinal);
    }
    hunkCodeRow += 1;
    prefixHash = BigInt.asUintN(64, prefixHash * base + fingerprint([signed]));
    return {
      filePath, sectionTitle, hunk, hunkHeader, editOrdinal, hunkRow: hunkCodeRow,
      fileComplete: true, oldLine, newLine, signed, prefix: prefixHash, runStart,
    };
  });
  finishBlock();
  if (!docIncomplete && incompleteFiles.size === 0) return indexed;
  return indexed.map(line => line === null ? null
    : { ...line, fileComplete: !docIncomplete && !incompleteFiles.has(line.filePath) });
}

function bounded(line: string, maxBytes = 512): string {
  if (bytes(line) <= maxBytes) return line;
  const limit = maxBytes - 3;
  let result = "", size = 0;
  for (const scalar of line) {
    size += bytes(scalar);
    if (size > limit) break;
    result += scalar;
  }
  return result + "…";
}

export function diffLineAnchor(index: DiffCommentIndex, from: number, to = from): DiffResult<DiffLineAnchor> {
  const start = Math.min(from, to), end = Math.max(from, to);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end >= index.length) return fail("invalidIndex");
  const first = index[start], last = index[end];
  if (!first || !last) return fail("nonCode");
  if (first.hunk !== last.hunk) return fail("differentHunk");
  if (last.runStart > start) return fail("nonCode");
  if (!first.filePath) return fail("invalidPath");
  const selected: string[] = [];
  let oldStartLine: number | null = null, oldEndLine: number | null = null;
  let newStart: number | null = null, newEnd: number | null = null;
  let removed = false, current = false;
  for (let i = start; i <= end; i++) {
    const line = index[i]!;
    selected.push(line.signed);
    if (line.signed.startsWith("-")) removed = true;
    else current = true;
    oldStartLine ??= line.oldLine;
    newStart ??= line.newLine;
    oldEndLine = line.oldLine ?? oldEndLine;
    newEnd = line.newLine ?? newEnd;
  }
  const side = removed ? current ? "mixed" : "old" : "new";
  const contextOnly = selected.every(line => line.startsWith(" "));
  const startLine = current ? newStart : oldStartLine, endLine = current ? newEnd : oldEndLine;
  const { filePath, sectionTitle, hunkHeader, editOrdinal } = first;
  const hunkStartRow = first.hunkRow, hunkEndRow = last.hunkRow;
  const width = end - start;
  const factor = power(selected.length);
  const contentHash = content(index, start, end, factor);
  const lineFingerprint = hex(contentHash);
  let sourceUnique = first.fileComplete;
  let exactKeyUnique = true;
  for (let i = 0; i + width < index.length; i++) {
    if (i === start) continue;
    const candidateFirst = index[i];
    const candidateLast = index[i + width];
    if (!candidateFirst || !candidateLast || candidateLast.runStart > i || candidateFirst.filePath !== filePath) continue;
    if (content(index, i, i + width, factor) !== contentHash) continue;
    let same = true;
    for (let k = 0; k <= width; k++) {
      if (index[i + k]!.signed !== selected[k]) {
        same = false;
        break;
      }
    }
    if (!same) continue;
    sourceUnique = false;
    if (candidateFirst.sectionTitle === sectionTitle && candidateFirst.hunkHeader === hunkHeader) {
      let cOldStart: number | null = null, cOldEnd: number | null = null;
      let cNewStart: number | null = null, cNewEnd: number | null = null;
      for (let k = 0; k <= width; k++) {
        const l = index[i + k]!;
        cOldStart ??= l.oldLine;
        cNewStart ??= l.newLine;
        cOldEnd = l.oldLine ?? cOldEnd;
        cNewEnd = l.newLine ?? cNewEnd;
      }
      const cStart = current ? cNewStart : cOldStart;
      const cEnd = current ? cNewEnd : cOldEnd;
      if (cStart === startLine && cEnd === endLine && cOldStart === oldStartLine && cOldEnd === oldEndLine) {
        exactKeyUnique = false;
        break;
      }
    }
  }
  const coordinates = [startLine, endLine, oldStartLine, oldEndLine].map(n => n?.toString() ?? "");
  const hashParts = [filePath, hunkHeader ?? "", side, ...coordinates, lineFingerprint];
  if (sectionTitle) hashParts.push(sectionTitle);
  const anchorHash = hex(fingerprint(hashParts));
  const selectedLines = selected.slice(0, 20).map(line => bounded(line));
  const before: string[] = [], after: string[] = [];
  for (let i = start - 1; i >= start - 2; i--) {
    const line = index[i];
    if (line?.hunk !== first.hunk || selectedLines.length + before.length >= 20) break;
    before.unshift(line.signed);
  }
  for (let i = end + 1; i <= end + 2; i++) {
    const line = index[i];
    if (line?.hunk !== first.hunk || selectedLines.length + before.length + after.length >= 20) break;
    after.push(line.signed);
  }
  const truncated = selected.length > 20 || [...before, ...selected, ...after].some(line => bytes(line) > 512);
  return success({
    filePath, sectionTitle, hunkHeader, startRowIndex: start, endRowIndex: end, editOrdinal, hunkStartRow, hunkEndRow,
    side, startLine, endLine, oldStartLine, oldEndLine, selectedLines,
    contextBefore: before.map(line => bounded(line)), contextAfter: after.map(line => bounded(line)),
    contextOnly, sourceUnique, exactKeyUnique, truncated, anchorHash, lineFingerprint,
  });
}

export interface DiffCommentDraft {
  readonly id: string;
  readonly text: string;
  readonly anchor: DiffLineAnchor;
  readonly status: "anchored" | "relocated" | "outdated";
  readonly delivery: "pending" | "sending" | "sent";
  readonly attempt: string | null;
}

/** Keep one independent value per pane and repo. IDs and unique send tokens come from the UI. */
export interface DiffCommentBatch {
  readonly paneID: string;
  readonly repo: string;
  readonly comments: readonly DiffCommentDraft[];
}
export const diffCommentBatch = (paneID: string, repo: string): DiffCommentBatch => ({ paneID, repo, comments: [] });

function reconcile(draft: DiffCommentDraft, index: DiffCommentIndex): DiffCommentDraft {
  if (draft.delivery === "sent") return draft;
  const a = draft.anchor;
  if (!a.exactKeyUnique && !a.sourceUnique) return { ...draft, status: "outdated" };
  const width = a.endRowIndex - a.startRowIndex;
  const factor = power(width + 1);
  const target = BigInt("0x" + a.lineFingerprint);
  let exact: DiffLineAnchor | undefined, moved: DiffLineAnchor | undefined;
  let matches = 0;
  let destComplete = true;
  for (let i = 0; i + width < index.length; i++) {
    const line = index[i];
    const last = index[i + width];
    if (!line || !last || last.runStart > i || line.filePath !== a.filePath) continue;
    if (!line.fileComplete) destComplete = false;
    if (content(index, i, i + width, factor) !== target) continue;
    const canRelocate = a.sourceUnique && destComplete;
    if (!canRelocate || matches > 1 || exact) {
      if (!a.exactKeyUnique) continue;
      const sameStart = line.signed.startsWith("-") ? line.oldLine === a.oldStartLine : line.newLine === a.startLine;
      if (!sameStart || line.hunkHeader !== a.hunkHeader || line.sectionTitle !== a.sectionTitle) continue;
    }
    const candidate = diffLineAnchor(index, i, i + width);
    if (!candidate.ok || !a.selectedLines.every((text, j) => text === candidate.value.selectedLines[j])) continue;
    if (a.exactKeyUnique && candidate.value.anchorHash === a.anchorHash) {
      // Two indistinguishable copies cannot be assigned safely.
      if (exact) return { ...draft, status: "outdated" };
      exact = candidate.value;
    }
    moved = candidate.value;
    matches++;
  }
  if (exact) return { ...draft, anchor: exact, status: "anchored" };
  if (a.sourceUnique && destComplete && matches === 1 && moved) return { ...draft, anchor: moved, status: "relocated" };
  return { ...draft, status: "outdated" };
}

/** Supply the complete refreshed review, including all files represented by this batch. */
export function reconcileDiffComments(batch: DiffCommentBatch, index: DiffCommentIndex): DiffCommentBatch {
  return { ...batch, comments: batch.comments.map(draft => reconcile(draft, index)) };
}

function save(batch: DiffCommentBatch, draft: DiffCommentDraft, adding: boolean): DiffResult<DiffCommentBatch> {
  const text = clean(draft.text).trim();
  if (!text) return fail("empty");
  if (draft.text.length > 4000) return fail("tooLong");
  if (batch.comments.some(c => c.id === draft.id ? adding :
    c.delivery !== "sent" && c.anchor.anchorHash === draft.anchor.anchorHash && clean(c.text).trim() === text)) return fail("duplicate");
  if (adding && batch.comments.length >= 25) return fail("full");
  const comments = adding ? [...batch.comments, draft] : batch.comments.map(c => c.id === draft.id ? draft : c);
  return success({ ...batch, comments });
}

export function addComment(batch: DiffCommentBatch, id: string, anchor: DiffLineAnchor, text: string): DiffResult<DiffCommentBatch> {
  return save(batch, { id, anchor, text, status: "anchored", delivery: "pending", attempt: null }, true);
}

export function updateComment(batch: DiffCommentBatch, id: string, text: string, anchor?: DiffLineAnchor): DiffResult<DiffCommentBatch> {
  const draft = batch.comments.find(c => c.id === id);
  if (draft?.delivery !== "pending") return fail("notEditable");
  return save(batch, { ...draft, text, ...(anchor ? { anchor, status: "anchored" } : {}) }, false);
}

export const removeComment = (batch: DiffCommentBatch, id: string): DiffCommentBatch =>
  ({ ...batch, comments: batch.comments.filter(c => c.id !== id || c.delivery === "sending") });
export const clearSent = (batch: DiffCommentBatch): DiffCommentBatch =>
  ({ ...batch, comments: batch.comments.filter(c => c.delivery !== "sent") });
export const clearAll = (batch: DiffCommentBatch): DiffCommentBatch =>
  ({ ...batch, comments: batch.comments.filter(c => c.delivery === "sending") });

// MARK: Prompt and delivery

function fence(text: string, language: string): string {
  let length = 3;
  for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const ticks = "`".repeat(length);
  return ticks + language + "\n" + text + "\n" + ticks;
}

function span(start: number | null, end: number | null): string {
  if (start === null) return "";
  return end === null || start === end ? String(start) : start + "-" + end;
}

const compactLineBytes = 160;
const compactLineCount = 3;

function describe(draft: DiffCommentDraft, compact: boolean): string {
  const a = draft.anchor;
  const lines = span(a.startLine, a.endLine);
  const old = span(a.oldStartLine, a.oldEndLine);
  const kind = a.side === "mixed" ? "mixed" + (old ? ", old " + old : "")
    : a.side === "old" ? "removed" + (old ? (old.includes("-") ? " lines " : " line ") + old : "")
    : a.contextOnly ? "context" : "new";
  const rowSpan = span(a.hunkStartRow, a.hunkEndRow);
  const occurrence = lines ? "" : ", edit #" + a.editOrdinal + ", " + (a.hunkStartRow === a.hunkEndRow ? "row " : "rows ") + rowSpan;
  let result = singleLine(a.filePath) + (lines ? ":" + lines : "") + " (" + kind + occurrence + ")";
  if (!compact) {
    // Without file coordinates, adjacent lines would obscure which edit was selected.
    const body = (lines ? [...a.contextBefore, ...a.selectedLines, ...a.contextAfter] : a.selectedLines).map(singleLine);
    if (a.hunkHeader) body.unshift(singleLine(bounded(a.hunkHeader)));
    result += "\n" + fence(body.join("\n"), "diff");
    if (a.truncated || (a.hunkHeader && bytes(a.hunkHeader) > 512)) result += "\n[Snippet truncated]";
  } else if (!lines) {
    // Unnumbered anchors have no line numbers, so compact mode retains a bounded locator.
    const kept = a.selectedLines.slice(0, compactLineCount);
    const body = kept.map(line => singleLine(bounded(line, compactLineBytes)));
    if (a.hunkHeader) body.unshift(singleLine(bounded(a.hunkHeader, compactLineBytes)));
    result += "\n" + fence(body.join("\n"), "diff");
    if (a.truncated || a.selectedLines.length > compactLineCount || kept.some(line => bytes(line) > compactLineBytes)
      || (a.hunkHeader !== null && bytes(a.hunkHeader) > compactLineBytes)) {
      result += "\n[Snippet truncated]";
    }
  }
  const text = clean(draft.text).trim();
  return result + (text.includes("\n") || text.includes("`") ? "\nComment:\n" + fence(text, "text") : "\nComment: " + text);
}

// UTF-8 lexical order, independent of locale and UTF-16 surrogate ordering.
function comparePath(left: string, right: string): number {
  const a = encoder.encode(left), b = encoder.encode(right);
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

function prepare(batch: DiffCommentBatch, onlyID?: string) {
  const drafts = batch.comments.filter(c => c.delivery === "pending" && c.status !== "outdated" && (onlyID === undefined || c.id === onlyID));
  drafts.sort((a, b) => comparePath(a.anchor.filePath, b.anchor.filePath)
    || (a.anchor.startLine ?? Infinity) - (b.anchor.startLine ?? Infinity) || a.anchor.startRowIndex - b.anchor.startRowIndex);
  function render(items: DiffCommentDraft[], compact: boolean) {
    const many = items.length > 1;
    const intro = many ? "Please address these " + items.length + " diff review comments:\n\n" : "Diff review: ";
    const body = items.map((item, i) => {
      const group = many && items[i - 1]?.anchor.filePath !== item.anchor.filePath ? "File: " + singleLine(item.anchor.filePath) + "\n" : "";
      return group + (many ? (i + 1) + ". " : "") + describe(item, compact);
    });
    const overflow = items.length < drafts.length;
    if (!compact) {
      return intro + body.join("\n\n") + (overflow ? "\n\n[Review truncated to fit. Remaining comments still pending.]" : "");
    }
    const hasNumbered = items.some(item => item.anchor.startLine !== null);
    const hasUnnumbered = items.some(item => item.anchor.startLine === null);
    const detail = hasNumbered && hasUnnumbered
      ? "Numbered snippets omitted, compact locators kept for unnumbered edits"
      : hasUnnumbered ? "Compact locators kept for unnumbered edits" : "Snippets omitted";
    return intro + body.join("\n\n") + "\n\n[Review truncated to fit. " + detail
      + (overflow ? ", remaining comments still pending" : "") + ".]";
  }
  if (!drafts.length) return { prompt: "", drafts };
  // Never split a fence or acknowledge text which didn't fit. Try keeping full entries first.
  for (let count = drafts.length; count > 0; count--) {
    const items = drafts.slice(0, count);
    const full = render(items, false);
    if (bytes(full) <= 16000) return { prompt: full, drafts: items };
  }
  for (let count = drafts.length; count > 0; count--) {
    const items = drafts.slice(0, count);
    const compact = render(items, true);
    if (bytes(compact) <= 16000) return { prompt: compact, drafts: items };
  }
  return { prompt: "", drafts: [] };
}

export function formatDiffCommentsPrompt(batch: DiffCommentBatch, onlyID?: string): string {
  return prepare(batch, onlyID).prompt;
}

export function markSending(batch: DiffCommentBatch, attempt: string, onlyID?: string): DiffResult<{ batch: DiffCommentBatch; prompt: string }> {
  if (batch.comments.some(c => c.attempt === attempt)) return fail("duplicate");
  const { drafts, prompt } = prepare(batch, onlyID);
  if (!prompt) return fail("nothingToSend");
  const comments = batch.comments.map(c => drafts.includes(c) ? { ...c, delivery: "sending" as const, attempt } : c);
  return success({ batch: { ...batch, comments }, prompt });
}

function finish(batch: DiffCommentBatch, attempt: string, delivery: "sent" | "pending"): DiffCommentBatch {
  return { ...batch, comments: batch.comments.map(c =>
    c.delivery === "sending" && c.attempt === attempt ? { ...c, delivery, attempt: null } : c) };
}
export const markSent = (batch: DiffCommentBatch, attempt: string) => finish(batch, attempt, "sent");
export const markSendFailed = (batch: DiffCommentBatch, attempt: string) => finish(batch, attempt, "pending");
