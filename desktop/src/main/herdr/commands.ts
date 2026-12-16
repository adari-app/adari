// The remote commands, byte for byte as HerdrKit's CitadelTransport builds them
// (Sources/HerdrKit/CitadelTransport.swift): one SSH exec per request, the
// request JSON line base64-encoded as one argument, decoded portably across
// macOS and Linux (`base64 -d` / `base64 -D`) and handed to the official socket
// via a portable Unix socket bridge (macOS `/usr/bin/nc -U`, Linux `socat`,
// Perl `IO::Socket::UNIX`, or `nc -U`); the PTY attach runs the resolved `herdr`
// binary. Plain strings throughout (no template literals), so
// `${XDG_CONFIG_HOME:-...}` reaches the remote shell as written.
//
// Every command goes to SSH as `/bin/sh -c '<script>'` (posixCommand): sshd
// hands the exec line to the account's login shell, and fish, nushell, csh and
// tcsh do not parse `for ...; do ...; done`, `{ ...; }` or `VAR=value;`. The
// scripts hold no single quote, backslash, `!` or newline (a value that needs
// quoting goes in as base64, see shellWord), so the login shell
// sees one plain single-quoted word, which every one of those shells reads
// the same way.

import { RequestTooLargeError, UnsafeAttachTargetError } from "./errors";

/** Conservative ceiling on the SSH exec command, below common argv limits. */
export const maxCommandBytes = 120_000;
/** A control/event JSON line cannot consume unbounded memory. */
export const maxResponseLineBytes = 1_048_576;
export const maxDiagnosticBytes = 8_192;

export const defaultConnectTimeoutMs = 15_000;
export const defaultRoundTripTimeoutMs = 20_000;
/**
 * `agent.prompt`'s own deadline. Its reply can take longer than the default
 * 10 s while the agent works; a missed deadline ends the SSH client with the
 * request in flight (ssh.ts roundTrip), so under the default a Claude message
 * ends "Sent, but the Mac did not confirm it" and the user's first send while
 * Claude works never lands. Herdr's own refusals (agent_not_ready, timeout)
 * still come back as its errors within this.
 */
export const promptRoundTripTimeoutMs = 60_000;

export const herdrNotInstalledSentinel = "__HERDR_NOT_INSTALLED__";
export const socketMissingSentinel = "__HERDR_SOCKET_MISSING__";
export const socketPermissionDeniedSentinel = "__HERDR_SOCKET_PERMISSION_DENIED__";
export const socketBridgeMissingSentinel = "__HERDR_SOCKET_BRIDGE_MISSING__";

/** Portable POSIX base64 decode: GNU/Linux & BusyBox (`-d`), falling back to BSD/macOS (`-D`). */
export const portableBase64Decode = "(base64 -d 2>/dev/null || base64 -D)";

/**
 * Compact Perl IO::Socket::UNIX bidirectional bridge (base64-encoded so it holds
 * no single quote, backslash, bang or newline). Used on Linux hosts where macOS
 * `/usr/bin/nc -U` and `socat` are unavailable.
 */
export const perlUnixSocketBridgeBase64 =
  "dXNlIHN0cmljdDt1c2UgSU86OlNvY2tldDo6VU5JWDt1c2UgSU86OlNlbGVjdDskU0lHe1BJUEV9PXEoSUdOT1JFKTtteSAkcz1JTzo6U29ja2V0OjpVTklYLT5uZXcoVHlwZT0+U09DS19TVFJFQU0oKSxQZWVyPT5zaGlmdCkgb3IgZGllICJjb25uZWN0OiAkIVxuIjtiaW5tb2RlIFNURElOO2Jpbm1vZGUgU1RET1VUO2Jpbm1vZGUgJHM7bXkgJHNlbD1JTzo6U2VsZWN0LT5uZXcoXCpTVERJTiwkcyk7d2hpbGUoJHNlbC0+Y291bnQpe2ZvciBteSAkaCgkc2VsLT5jYW5fcmVhZCl7bXkgJG49c3lzcmVhZCgkaCxteSAkYiw2NTUzNik7aWYoJGggZXEgJHMpe2V4aXQgMCB1bmxlc3MgJG47bXkgJG89MDt3aGlsZSgkbzxsZW5ndGggJGIpe215ICR3PXN5c3dyaXRlKFNURE9VVCwkYixsZW5ndGgoJGIpLSRvLCRvKTtleGl0IDAgdW5sZXNzIGRlZmluZWQgJHc7JG8rPSR3fX1lbHNle2lmKCRuKXtteSAkbz0wO3doaWxlKCRvPGxlbmd0aCAkYil7bXkgJHc9c3lzd3JpdGUoJHMsJGIsbGVuZ3RoKCRiKS0kbywkbyk7ZXhpdCAxIHVubGVzcyBkZWZpbmVkICR3OyRvKz0kd319ZWxzZXskc2VsLT5yZW1vdmUoXCpTVERJTik7c2h1dGRvd24oJHMsMSl9fX19";

/**
 * Portable Unix domain socket bridge for `$SOCKET`: uses macOS `/usr/bin/nc -U`
 * on Darwin, `socat` when installed on Linux, Perl `IO::Socket::UNIX` when Perl
 * is available, else `nc -U` on PATH.
 */
export const portableUnixSocketExec =
  'if [ "$(uname -s 2>/dev/null)" = Darwin ] && [ -x /usr/bin/nc ]; then exec /usr/bin/nc -U "$SOCKET"; ' +
  'elif command -v socat >/dev/null 2>&1; then exec socat - "UNIX-CONNECT:$SOCKET"; ' +
  'elif command -v perl >/dev/null 2>&1; then exec perl -e "$(printf %s ' +
  perlUnixSocketBridgeBase64 +
  " | " +
  portableBase64Decode +
  ')" -- "$SOCKET"; ' +
  'elif command -v nc >/dev/null 2>&1; then exec nc -U "$SOCKET"; ' +
  "else echo __HERDR_SOCKET_BRIDGE_MISSING__ >&2; exit 127; fi";

export const defaultSessionName = "default";

/**
 * Resolves the official executable for PTY attach across macOS and Linux.
 * Homebrew, local bin, and cargo bin are explicitly covered even though a
 * non-login SSH shell may omit them. Last, the account's login shell is asked
 * (its profile may set PATH), by kind: bash, zsh, ksh, fish and nushell take
 * `-l -c`; csh and tcsh take `-l` only as their one flag, so perl starts them
 * as a login shell by name (argv[0] `-csh` or `-tcsh`) and they read ~/.cshrc
 * and ~/.login before `-c`; any other shell is passed over for a login /bin/sh.
 */
export const herdrPathResolution =
  'unset HERDR_SOCKET_PATH;HERDR=$(command -v herdr 2>/dev/null||true);for P in /opt/homebrew/bin/herdr /usr/local/bin/herdr "$HOME/.local/bin/herdr" "$HOME/.cargo/bin/herdr";do [ -n "$HERDR" ]&&break;[ -x "$P" ]&&HERDR="$P";done;[ -x "$HERDR" ]||{ S=$SHELL;set -- -l;case "${SHELL##*/}" in bash|zsh|ksh|fish|nu);;csh|tcsh)set -- -e "exec {shift} @ARGV" "$S" "-${SHELL##*/}";S=perl;;*)S=/bin/sh;;esac;HERDR=$("$S" "$@" -c "which herdr" </dev/null 2>/dev/null|tail -n 1);};[ -x "$HERDR" ]||{ echo __HERDR_NOT_INSTALLED__ >&2;exit 127;}; ';

/** POSIX single-quote escaping, used for every user-controlled shell argument. */
export function shellQuote(value: string): string {
  return "'" + value.split("'").join("'\"'\"'") + "'";
}

/**
 * A value as one POSIX sh word that puts no quote, backslash, `!` or newline
 * into the script: bare when it holds only characters sh never treats
 * specially (session names, base64, ordinary paths and ids), else its UTF-8
 * bytes as base64 that sh decodes portably on Linux and macOS:
 * `"$(echo <base64> | (base64 -d 2>/dev/null || base64 -D))"`.
 * So the wrapped command stays one plain single-quoted word (posixCommand),
 * which nushell needs: it does not join adjacent quoted words. The command
 * substitution drops trailing newlines; no caller passes one (attach ids are
 * printable, session names are validated).
 */
export function shellWord(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  if (value === "") return '""';
  return '"$(echo ' + Buffer.from(value, "utf8").toString("base64") + " | " + portableBase64Decode + ')"';
}

/**
 * Quotes a script as one argument for whichever login shell reads it (sh,
 * bash, zsh, ksh, fish, csh, tcsh): single quotes, each `'` as `'"'"'`, and
 * each backslash and `!` moved outside the quotes as `\\` and `\!` (inside
 * single quotes fish reads `\\` and `\'` as escapes, and csh and tcsh expand
 * `!` history even in a -c script; every one of these shells reads an
 * unquoted `\\` or `\!` as the one character). A script with none of the three
 * is one plain single-quoted word, which nushell reads the same way too.
 */
export function loginShellQuote(script: string): string {
  return "'" + script.replace(/['\\!]/g, (c) => (c === "'" ? "'\"'\"'" : "'\\" + c + "'")) + "'";
}

/** `/bin/sh -c '<script>'`: the script run by sh whatever the account's login shell is. */
export function posixCommand(script: string): string {
  return "/bin/sh -c " + loginShellQuote(script);
}

/** The official socket is newline-delimited. */
export function socketPayload(requestLine: string): string {
  return requestLine.endsWith("\n") ? requestLine : requestLine + "\n";
}

/** The request, base64-encoded (UTF-8, standard alphabet, padded). */
export function encodedRequest(requestLine: string): string {
  return Buffer.from(requestLine, "utf8").toString("base64");
}

/**
 * A validated official Herdr session name (Swift `OfficialHerdrSession`):
 * trimmed, 1 to 64 bytes, not `.` or `..`, only [0-9A-Za-z._-].
 */
export function officialSessionName(raw: string): string | null {
  const name = raw.trim();
  if (name === "" || Buffer.byteLength(name, "utf8") > 64 || name === "." || name === "..") return null;
  return /^[0-9A-Za-z._-]+$/.test(name) ? name : null;
}

/** The session's API socket, relative to the SSH account's home folder. */
export function sessionSocketPath(session: string): string {
  if (session === defaultSessionName) return ".config/herdr/herdr.sock";
  return ".config/herdr/sessions/" + session + "/herdr.sock";
}

/**
 * Zero-bang POSIX sh guard that distinguishes confirmed missing sockets (exit 66)
 * from inaccessible parent directories (EACCES, exit 67).
 */
export const socketAccessGuard =
  '[ -S "$SOCKET" ] || { P="${SOCKET%/*}"; while [ -n "$P" ]; do case "$P" in /) break ;; esac; if [ -d "$P" ]; then if [ -x "$P" ] && [ -r "$P" ]; then break; else echo __HERDR_SOCKET_PERMISSION_DENIED__ >&2; exit 67; fi; fi; N="${P%/*}"; [ "$N" = "$P" ] && break; P="$N"; done; echo __HERDR_SOCKET_MISSING__ >&2; exit 66; }; ';

/**
 * Derives the selected official API socket exactly as official Herdr does,
 * including XDG_CONFIG_HOME; an inherited socket override is cleared.
 */
export function resolvedSocketSetup(session: string): string {
  const location =
    session === defaultSessionName
      ? 'SOCKET="$CONFIG_ROOT/herdr/herdr.sock"; '
      : 'SOCKET="$CONFIG_ROOT/herdr/sessions/"' + shellWord(session) + '"/herdr.sock"; ';
  return 'unset HERDR_SOCKET_PATH; CONFIG_ROOT=${XDG_CONFIG_HOME:-"$HOME/.config"}; ' + location + socketAccessGuard;
}

/**
 * Whether Herdr is on this computer, asked in the login shell:
 * prints `herdr` when the command resolves (`command -v`; it is never run)
 * and `socket` when the session's API socket exists where Herdr puts it (the
 * same rule as resolvedSocketSetup: XDG_CONFIG_HOME, else ~/.config, an
 * inherited override cleared). Always exits 0.
 */
export function herdrPresenceCommand(session: string): string {
  const location =
    session === defaultSessionName ? '"$CONFIG_ROOT/herdr/herdr.sock"' : '"$CONFIG_ROOT/herdr/sessions/"' + shellQuote(session) + '"/herdr.sock"';
  return (
    'unset HERDR_SOCKET_PATH; CONFIG_ROOT=${XDG_CONFIG_HOME:-"$HOME/.config"}; ' +
    "if command -v herdr >/dev/null 2>&1; then printf 'herdr\\n'; fi; " +
    "if [ -S " +
    location +
    " ]; then printf 'socket\\n'; fi; exit 0"
  );
}

/** herdrPresenceCommand's answer: its lines, each exactly `herdr` or `socket`. */
export function parseHerdrPresence(output: string): { herdr: boolean; socket: boolean } {
  const lines = new Set(output.split(/\r?\n/).map((line) => line.trim()));
  return { herdr: lines.has("herdr"), socket: lines.has("socket") };
}

function checkSize(command: string): string {
  const bytes = Buffer.byteLength(command, "utf8");
  if (bytes > maxCommandBytes) throw new RequestTooLargeError(bytes, maxCommandBytes);
  return command;
}

/** One-shot form for ordinary request/reply calls (CitadelTransport.officialRequestCommand). */
export function officialRequestCommand(requestLine: string, session: string): string {
  const payload = socketPayload(requestLine);
  return checkSize(
    posixCommand(
      resolvedSocketSetup(session) +
        "printf %s " +
        shellWord(encodedRequest(payload)) +
        " | " +
        portableBase64Decode +
        " | { " +
        portableUnixSocketExec +
        "; }",
    ),
  );
}

/** Sends one base64-encoded JSON line to one explicit socket (CitadelTransport.socketCommand). */
export function socketCommand(requestLine: string, remoteSocketPath: string): string {
  const path = remoteSocketPath === "" ? ".config/herdr/herdr.sock" : remoteSocketPath;
  return checkSize(
    posixCommand(
      'SOCKET="$HOME"/' +
        shellWord(path) +
        "; " +
        socketAccessGuard +
        "echo " +
        shellWord(encodedRequest(socketPayload(requestLine))) +
        " | " +
        portableBase64Decode +
        " | { " +
        portableUnixSocketExec +
        "; }",
    ),
  );
}

/** A held bidirectional exec for subscriptions (CitadelTransport.heldSocketCommand). */
export function heldSocketCommand(session: string): string {
  return posixCommand(resolvedSocketSetup(session) + portableUnixSocketExec);
}

export type AttachTarget =
  | { readonly kind: "agent"; readonly paneID: string }
  | { readonly kind: "terminal"; readonly terminalID: string };

/** The attach as a POSIX script: find herdr, then exec it on the target (unwrapped; attachCommand wraps it). */
export function attachScript(target: AttachTarget, session: string, takeover = false): string {
  const command = target.kind === "agent" ? " agent attach " : " terminal attach ";
  const identifier = target.kind === "agent" ? target.paneID : target.terminalID;
  return (
    herdrPathResolution +
    'exec "$HERDR" --session ' +
    shellWord(session) +
    command +
    shellWord(identifier) +
    (takeover ? " --takeover" : "")
  );
}

/**
 * The PTY attach line (CitadelTransport's OfficialAgentTerminalSession.attachCommand):
 * `exec /bin/sh -c '<attachScript>'`. The `exec` replaces the login shell that
 * reads the line (typed into a PTY's shell, or run by sshd), so the PTY ends
 * when herdr does, as before the wrap.
 */
export function attachCommand(target: AttachTarget, session: string, takeover = false): string {
  return "exec " + posixCommand(attachScript(target, session, takeover));
}

/** The longest attach identifier the app types (bytes). Herdr's ids are short ASCII. */
export const maxAttachIdentifierBytes = 256;
/**
 * The longest line the app types into a PTY's shell, newline excluded: under
 * the terminal's canonical input limit (MAX_CANON is 1024 on macOS, 4096 on
 * Linux), past which the line discipline drops input.
 */
export const maxTypedLineBytes = 1000;

/**
 * True for text that is safe to TYPE into a PTY: printable ASCII only. Any C0
 * control or DEL can be a line-discipline character (VKILL, VERASE, VWERASE,
 * VLNEXT, VINTR, VEOF, …) acting before the shell sees its quotes; C1 controls
 * and every other byte >= 0x80 are refused too, because with ISTRIP set a
 * byte loses its high bit and can become one of those controls.
 */
export function isTypeable(text: string): boolean {
  return /^[\x20-\x7e]*$/.test(text);
}

/**
 * The exact bytes the attach writes into the PTY: the attach command and a
 * newline, checked right before typing. The command is CitadelTransport's,
 * byte for byte; the checks are this app's.
 */
export function typedAttachLine(target: AttachTarget, session: string, takeover = false): string {
  const identifier = target.kind === "agent" ? target.paneID : target.terminalID;
  if (identifier === "") throw new UnsafeAttachTargetError("an empty id");
  if (!isTypeable(identifier)) throw new UnsafeAttachTargetError("a control or non-ASCII character in the id");
  if (Buffer.byteLength(identifier, "utf8") > maxAttachIdentifierBytes) {
    throw new UnsafeAttachTargetError(`an id over ${maxAttachIdentifierBytes} bytes`);
  }
  const command = attachCommand(target, session, takeover);
  // The session too: shellWord types an awkward one as base64, which is always printable.
  if (!isTypeable(command) || !isTypeable(session)) throw new UnsafeAttachTargetError("a control or non-ASCII character in the command");
  if (Buffer.byteLength(command, "utf8") > maxTypedLineBytes) {
    throw new UnsafeAttachTargetError(`a command over ${maxTypedLineBytes} bytes`);
  }
  return command + "\n";
}

/** Builds the request JSON line the way HerdrClient.encodeRequest does. */
export function requestLine(id: string, method: string, params: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({ id, method, params });
}
