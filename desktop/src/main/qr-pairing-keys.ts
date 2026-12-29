import { randomBytes } from "node:crypto";
import {
  closeSync, constants as flags, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, renameSync, unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { join } from "node:path";

const restrictions = "no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty";
const pendingOptions = new RegExp('^expiry-time="([0-9]{14}Z)",' + restrictions + "$");
const pendingToken = /^adari-pair-pending:([a-f0-9]{16,32})$/;
const base64Blob = /^[A-Za-z0-9+/]+={0,2}$/;
const sizeLimit = 8 * 1024 * 1024;

export class PreWriteKeyError extends Error {
  readonly preWrite = true;
}

export function isPreWriteKeyError(error: unknown): boolean {
  return error instanceof PreWriteKeyError;
}

export function sshTimestamp(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 19).replace(/[-:T]/g, "") + "Z";
}

export function bootstrapKeyBlob(publicKey: Buffer): string {
  const wire = Buffer.alloc(51);
  wire.writeUInt32BE(11, 0);
  wire.write("ssh-ed25519", 4, "ascii");
  wire.writeUInt32BE(32, 15);
  publicKey.copy(wire, 19);
  return wire.toString("base64");
}

export function bootstrapLine(exp: number, pid: string, publicKey: Buffer): string {
  return `expiry-time="${sshTimestamp(exp)}",${restrictions} ssh-ed25519 ${bootstrapKeyBlob(publicKey)} adari-pair-pending:${pid}`;
}

export type KeyEdit =
  | { action: "add"; pid: string; line: string }
  | { action: "remove" | "status"; pid: string; keyBlob?: string }
  | { action: "sweep" };

function requirePreWriteSafe(ok: boolean): asserts ok {
  if (!ok) throw new PreWriteKeyError("Unsafe or changed SSH files.");
}

function sameFile(a: Stats | undefined, b: Stats | undefined): boolean {
  if (!a || !b) return a === b;
  return a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs && a.size === b.size;
}

interface ParsedKeyLine {
  readonly exp: string | null;
  readonly pid: string | null;
  readonly blob: string;
}

function parseEd25519Line(raw: string): ParsedKeyLine | null {
  const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  if (i >= line.length || line[i] === "#") return null;

  let options = "";
  const directKey = line.startsWith("ssh-ed25519", i)
    && i + 11 < line.length
    && (line[i + 11] === " " || line[i + 11] === "\t");
  if (directKey) {
    i += 11;
  } else {
    const optStart = i;
    let inQuotes = false;
    let escaped = false;
    while (i < line.length) {
      const ch = line[i]!;
      if (escaped) {
        escaped = false;
      } else if (inQuotes && ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (!inQuotes && (ch === " " || ch === "\t")) {
        break;
      }
      i++;
    }
    if (inQuotes || i >= line.length) return null;
    options = line.slice(optStart, i);
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
    if (!line.startsWith("ssh-ed25519", i)) return null;
    const afterType = i + 11;
    if (afterType >= line.length || (line[afterType] !== " " && line[afterType] !== "\t")) return null;
    i = afterType;
  }

  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  const blobStart = i;
  while (i < line.length && line[i] !== " " && line[i] !== "\t") i++;
  const blob = line.slice(blobStart, i);
  if (!base64Blob.test(blob)) return null;

  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  let commentEnd = line.length;
  while (commentEnd > i && (line[commentEnd - 1] === " " || line[commentEnd - 1] === "\t")) commentEnd--;
  const comment = line.slice(i, commentEnd);

  const optMatch = pendingOptions.exec(options);
  let pid: string | null = null;
  if (optMatch && comment) {
    for (const token of comment.split(/[ \t]+/)) {
      const match = pendingToken.exec(token);
      if (match) {
        pid = match[1]!;
        break;
      }
    }
  }
  return { exp: optMatch && pid ? optMatch[1]! : null, pid, blob };
}

function isMatchingPending(parsed: ParsedKeyLine, pid: string, keyBlob?: string): boolean {
  return parsed.pid === pid && (!keyBlob || parsed.blob === keyBlob);
}

// All edits are synchronous and bounded. Preserve arbitrary comment bytes and line endings.
// A sweep or poll never creates an SSH directory or an empty file.
export function localKeys(home: string, edit: KeyEdit, now: string): boolean {
  const dir = join(home, ".ssh");
  const file = join(dir, "authorized_keys");
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    if (edit.action !== "add") return false;
    mkdirSync(dir, { mode: 0o700 });
  }
  const folder = lstatSync(dir);
  requirePreWriteSafe(folder.isDirectory() && folder.uid === process.getuid?.() && (folder.mode & 0o022) === 0);
  const dfd = openSync(dir, flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW);
  try {
    const dfdStat = fstatSync(dfd);
    requirePreWriteSafe(sameFile(folder, dfdStat) && (dfdStat.mode & 0o022) === 0);
    const original = lstatSync(file, { throwIfNoEntry: false });
    let text = "";
    if (original) {
      requirePreWriteSafe(
        original.isFile() && original.nlink === 1 && original.uid === folder.uid
          && original.size <= sizeLimit && (original.mode & 0o022) === 0,
      );
      const fd = openSync(file, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
      try {
        const fdStat = fstatSync(fd);
        requirePreWriteSafe(sameFile(original, fdStat) && (fdStat.mode & 0o022) === 0);
        text = readFileSync(fd, "latin1");
      } finally {
        closeSync(fd);
      }
    }
    const lines = text.split("\n");
    const pid = edit.action === "sweep" ? null : edit.pid;
    const keyBlob = edit.action === "remove" || edit.action === "status" ? edit.keyBlob : undefined;
    if (edit.action === "status") {
      return lines.some(line => {
        const parsed = parseEd25519Line(line);
        if (!parsed) return false;
        return isMatchingPending(parsed, pid!, keyBlob) || (keyBlob !== undefined && parsed.blob === keyBlob);
      });
    }
    const kept: string[] = [];
    let ambiguousRemaining = false;
    for (const line of lines) {
      const parsed = parseEd25519Line(line);
      if (parsed) {
        if (edit.action === "remove") {
          if (isMatchingPending(parsed, pid!, keyBlob)) continue;
          if (keyBlob !== undefined && parsed.blob === keyBlob) ambiguousRemaining = true;
        } else if (parsed.exp !== null && parsed.exp <= now) {
          continue;
        }
      }
      kept.push(line);
    }
    let next = kept.join("\n");
    if (edit.action === "add") next += (next && !next.endsWith("\n") ? "\n" : "") + edit.line + "\n";
    if (next === text) {
      if (ambiguousRemaining) throw new Error("Unconfirmed SSH key removal.");
      return false;
    }
    requirePreWriteSafe(next.length <= sizeLimit);

    const checkDir = () => requirePreWriteSafe(sameFile(lstatSync(dir), fstatSync(dfd)));
    checkDir();
    if ((folder.mode & 0o7777) !== 0o700) fchmodSync(dfd, 0o700);
    checkDir();
    const tmp = join(dir, ".adari-" + randomBytes(12).toString("hex"));
    const fd = openSync(tmp, flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW, 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, next, "latin1");
      fsyncSync(fd);
      checkDir();
      requirePreWriteSafe(sameFile(original, lstatSync(file, { throwIfNoEntry: false })));
      requirePreWriteSafe(sameFile(fstatSync(fd), lstatSync(tmp)) && fstatSync(fd).nlink === 1);
      renameSync(tmp, file);
    } catch (error) {
      try { checkDir(); unlinkSync(tmp); } catch { /* Never follow a replaced directory. */ }
      throw error;
    } finally {
      closeSync(fd);
    }
    if (ambiguousRemaining) throw new Error("Unconfirmed SSH key removal.");
    return true;
  } finally {
    closeSync(dfd);
  }
}

export type PairingExec = (command: string, stdin: string) => Promise<string | null>;

// The entire program, including its public-only inputs, travels on stdin. Use directory-relative
// operations so a swapped .ssh path cannot redirect a write. Never return file contents or stderr.
const remoteScript = String.raw`
import os, re, stat, sys
class PreWriteRefusal(Exception):
    pass
def check(ok):
    if not ok: raise PreWriteRefusal()
def identity(s):
    return (s.st_dev, s.st_ino, s.st_ctime_ns, s.st_size)
pending_opts = re.compile(rb'^expiry-time="([0-9]{14}Z)",${restrictions}$')
pending_tok = re.compile(rb'^adari-pair-pending:([a-f0-9]{16,32})$')
base64_blob = re.compile(rb'^[A-Za-z0-9+/]+={0,2}$')
def parse_ed25519(raw):
    line = raw[:-1] if raw.endswith(b"\r") else raw
    n = len(line)
    i = 0
    while i < n and line[i:i+1] in (b" ", b"\t"): i += 1
    if i >= n or line[i:i+1] == b"#": return None
    opts = b""
    if line[i:i+11] == b"ssh-ed25519" and i + 11 < n and line[i+11:i+12] in (b" ", b"\t"):
        i += 11
    else:
        opt_start = i
        in_quotes = False
        escaped = False
        while i < n:
            ch = line[i:i+1]
            if escaped:
                escaped = False
            elif in_quotes and ch == b"\\":
                escaped = True
            elif ch == b'"':
                in_quotes = not in_quotes
            elif not in_quotes and ch in (b" ", b"\t"):
                break
            i += 1
        if in_quotes or i >= n: return None
        opts = line[opt_start:i]
        while i < n and line[i:i+1] in (b" ", b"\t"): i += 1
        if line[i:i+11] != b"ssh-ed25519" or i + 11 >= n or line[i+11:i+12] not in (b" ", b"\t"): return None
        i += 11
    while i < n and line[i:i+1] in (b" ", b"\t"): i += 1
    blob_start = i
    while i < n and line[i:i+1] not in (b" ", b"\t"): i += 1
    blob = line[blob_start:i]
    if not base64_blob.fullmatch(blob): return None
    while i < n and line[i:i+1] in (b" ", b"\t"): i += 1
    comment_end = n
    while comment_end > i and line[comment_end-1:comment_end] in (b" ", b"\t"): comment_end -= 1
    comment = line[i:comment_end]
    om = pending_opts.fullmatch(opts)
    found_pid = None
    if om and comment:
        for tok in re.split(rb'[ \t]+', comment):
            tm = pending_tok.fullmatch(tok)
            if tm:
                found_pid = tm[1]
                break
    return (om[1] if (om and found_pid) else None, found_pid, blob)
def run():
    directory = os.path.join(os.path.expanduser("~"), ".ssh")
    try: folder = os.lstat(directory)
    except FileNotFoundError:
        if action != "add": return "absent"
        os.mkdir(directory, 0o700)
        folder = os.lstat(directory)
    check(stat.S_ISDIR(folder.st_mode) and folder.st_uid == os.getuid() and (stat.S_IMODE(folder.st_mode) & 0o022) == 0)
    d = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        dstat = os.fstat(d)
        check(identity(folder) == identity(dstat) and (stat.S_IMODE(dstat.st_mode) & 0o022) == 0)
        name = "authorized_keys"
        def current():
            try: return os.lstat(name, dir_fd=d)
            except FileNotFoundError: return None
        old = current()
        data = b""
        if old:
            check(stat.S_ISREG(old.st_mode) and old.st_uid == os.getuid() and old.st_nlink == 1
                  and old.st_size <= ${sizeLimit} and (stat.S_IMODE(old.st_mode) & 0o022) == 0)
            with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=d), "rb") as f:
                fstat = os.fstat(f.fileno())
                check(identity(old) == identity(fstat) and (stat.S_IMODE(fstat.st_mode) & 0o022) == 0)
                data = f.read(${sizeLimit + 1})
                check(len(data) <= ${sizeLimit})
        pid_b = pid.encode()
        blob_b = key_blob.encode() if key_blob else None
        now_b = now.encode()
        kept = []
        removed = False
        ambiguous = False
        for row in data.split(b"\n"):
            parsed = parse_ed25519(row)
            if parsed is not None:
                exp_b, found_pid, blob = parsed
                same_pending = found_pid == pid_b and (blob_b is None or blob == blob_b)
                same_blob = blob_b is not None and blob == blob_b
                if action == "status":
                    if same_pending or same_blob: return "present"
                elif action == "remove":
                    if same_pending:
                        removed = True
                        continue
                    if same_blob: ambiguous = True
                elif exp_b is not None and exp_b <= now_b:
                    continue
            kept.append(row)
        if action == "status": return "absent"
        out = b"\n".join(kept)
        if action == "add":
            if out and not out.endswith(b"\n"): out += b"\n"
            out += line.encode() + b"\n"
        if data == out:
            if ambiguous: return "ambiguous"
            return "absent" if action == "remove" else "ok"
        check(len(out) <= ${sizeLimit})
        if stat.S_IMODE(folder.st_mode) != 0o700: os.fchmod(d, 0o700)
        tmp = ".adari-" + os.urandom(12).hex()
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=d)
        try:
            with os.fdopen(fd, "wb") as f:
                os.fchmod(fd, 0o600)
                f.write(out)
                f.flush()
                os.fsync(fd)
                check(identity(os.lstat(directory)) == identity(os.fstat(d)))
                check(identity(os.lstat(tmp, dir_fd=d)) == identity(os.fstat(fd)) and os.fstat(fd).st_nlink == 1)
                latest = current()
                check((identity(old) if old else None) == (identity(latest) if latest else None))
                os.replace(tmp, name, src_dir_fd=d, dst_dir_fd=d)
        except:
            try: os.unlink(tmp, dir_fd=d)
            except Exception: pass
            raise
        if ambiguous: return "ambiguous"
        return "removed" if (action == "remove" and removed) else "ok"
    finally:
        os.close(d)
try: print(run())
except PreWriteRefusal: print("refused")
except Exception: sys.exit(1)
`;

export async function remoteKeys(exec: PairingExec, edit: KeyEdit, now: string): Promise<boolean> {
  const args = [
    edit.action,
    "pid" in edit ? edit.pid : "",
    "line" in edit ? edit.line : "",
    now,
    "keyBlob" in edit && edit.keyBlob ? edit.keyBlob : "",
  ];
  const reply = await exec("python3 -I -S -", "action,pid,line,now,key_blob = " + JSON.stringify(args) + "\n" + remoteScript);
  if (reply === "refused\n") throw new PreWriteKeyError("Unsafe or changed SSH files.");
  if (reply === "ambiguous\n") throw new Error("Unconfirmed SSH key removal.");
  if (edit.action === "status") {
    if (reply === "present\n") return true;
    if (reply === "absent\n") return false;
  } else if (edit.action === "remove") {
    if (reply === "removed\n") return true;
    if (reply === "absent\n" || reply === "ok\n") return false;
  } else if (reply === "ok\n" || (reply === "absent\n" && edit.action !== "add")) return true;
  throw new Error("SSH key update unavailable.");
}
