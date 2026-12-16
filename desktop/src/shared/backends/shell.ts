// Pure POSIX shell quoting and portable Linux/macOS base64 encoding helpers
// shared by backend command builders (zero Node-only imports).

/** Portable POSIX base64 decode: GNU/Linux and BusyBox (`-d`), falling back to BSD/macOS (`-D`). */
export const portableBase64Decode = "(base64 -d 2>/dev/null || base64 -D)";

/** Encodes a UTF-8 string into standard padded base64 without Node Buffer imports. */
export function utf8ToBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

/**
 * A value as one POSIX sh word with no single quote, backslash, bang or newline:
 * bare when it holds only shell-safe characters, else UTF-8 base64 decoded
 * portably on Linux and macOS.
 */
export function portableShellWord(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  if (value === "") return '""';
  return '"$(echo ' + utf8ToBase64(value) + " | " + portableBase64Decode + ')"';
}

/**
 * Quotes a script as one argument for sh, bash, zsh, ksh, fish, csh, tcsh.
 * A script containing no single quote, backslash or bang is one plain
 * single-quoted word, which nushell reads the same way too.
 */
export function portableLoginShellQuote(script: string): string {
  return "'" + script.replace(/['\\!]/g, (c) => (c === "'" ? "'\"'\"'" : "'\\" + c + "'")) + "'";
}

/** Wraps a POSIX sh script in `/bin/sh -c '<script>'`. */
export function portablePosixCommand(script: string): string {
  return "/bin/sh -c " + portableLoginShellQuote(script);
}

/**
 * Wraps any POSIX sh script in one plain single-quoted `/bin/sh -c '...'` argument
 * (no `'`, `\`, `!`, or newline in the outer word), so sh, bash, zsh, ksh, dash,
 * csh, tcsh, fish, and nushell all hand `/bin/sh` the exact same bytes.
 */
export function portableEncodedPosixCommand(script: string): string {
  return "/bin/sh -c 's=$(printf %s " + utf8ToBase64(script) + " | " + portableBase64Decode + ') && exec /bin/sh -c "$s"' + "'";
}
