// sshd runs an exec line as `$SHELL -c '<line>'`, so the account's login shell
// parses every remote command before /bin/sh sees it. Each core command is
// `/bin/sh -c '<script>'` (posixCommand); these tests run the real commands
// under every login shell found on this Mac and check that each one hands sh
// the same bytes, and that the commands then behave the same.
//
// The quoting rules the wrap relies on (loginShellQuote):
// - sh, bash, zsh, ksh, dash: nothing is special inside '...'; `'"'"'` and an
//   unquoted `\\` join onto the word.
// - csh, tcsh: the same, except that they expand `!` history inside '...'
//   even in a -c script (so `!` is written outside the quotes as `\!`), and a
//   newline inside '...' is an error, so no core script holds one.
// - fish: inside '...' only `\\` and `\'` are escapes, so every backslash is
//   written outside the quotes (an unquoted `\\` is one backslash); `'"'"'`
//   joins words as in sh.
// - nushell: '...' is a raw string with no escapes, and adjacent quoted words
//   are not joined, so no core command holds `'`, `\`, `!` or a newline: a
//   value that would need them goes in as base64 (shellWord), and each command
//   is one plain '...' word (checked statically below; run when nu is found).
// fish and nu are not part of macOS; their runs are skipped when absent.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  attachCommand,
  attachScript,
  heldSocketCommand,
  herdrNotInstalledSentinel,
  herdrPathResolution,
  loginShellQuote,
  maxTypedLineBytes,
  officialRequestCommand,
  posixCommand,
  requestLine,
  resolvedSocketSetup,
  socketCommand,
  socketMissingSentinel,
  typedAttachLine,
  type AttachTarget,
} from "../src/main/herdr/commands";
import { relayLaunchCommand, relayReadsLaunchCommand } from "../src/main/herdr/relay";
import { relayScript } from "../src/main/herdr/relay-script";
import { herdrCoreProbeCommand } from "../src/main/herdr/ssh";
import { execAttachCommand } from "../src/main/herdr/terminal";

const shellNames = ["sh", "bash", "zsh", "ksh", "dash", "csh", "tcsh", "fish", "nu"] as const;
const searchDirs = ["/bin", "/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"];

function findShell(name: string): string | null {
  for (const dir of searchDirs) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const shells = shellNames.map((name) => ({ name, file: findShell(name) }));

let tmp = "";
let fakeBin = "";

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "adari-login-shells-"));
  fakeBin = path.join(tmp, "fake-bin");
  mkdirSync(fakeBin);
  // A stand-in herdr that prints each argument it gets; the real one is never run.
  writeFileSync(path.join(fakeBin, "herdr"), "#!/bin/sh\nfor a in \"$@\"; do printf 'ARG<%s>\\n' \"$a\"; done\n");
  chmodSync(path.join(fakeBin, "herdr"), 0o755);
});

afterAll(() => {
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
});

/** `shell -c command`, as sshd runs an exec, with a home folder that holds no profile unless a test writes one. */
function run(shell: string, command: string, env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(shell, ["-c", command], {
    env: { HOME: tmp, PATH: `${fakeBin}:/usr/bin:/bin`, SHELL: shell, LANG: "C", ...env },
    encoding: "utf8",
    timeout: 15_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The command with its `/bin/sh -c` swapped for printf: what the login shell hands sh, as bytes. */
function handedToSh(command: string): string {
  const probe = command.replace(/^(exec )?\/bin\/sh -c /, "/usr/bin/printf %s ");
  expect(probe).not.toBe(command);
  return probe;
}

const terminal = (terminalID: string): AttachTarget => ({ kind: "terminal", terminalID });

const awkwardIds = [
  "term_1",
  "w2:p70",
  "it's",
  "a b",
  "$(touch /tmp/nope) `id` ${HOME} $HOME",
  "<in >out 2>&1 * ? ~ # ! { } [ ] \\ \" '",
  "back\\slash",
  "ends with backslash\\",
  "quote then backslash '\\",
  "%s %n",
];

const awkwardScripts = ["it's", "a\\b", "\\'", "'\\'", "x\\\\y", "$HOME `id` \"q\"", "a;b && c || d | e & f", "!x %s ~ # { } [ ] * ?", "\\n"];

function coreCommands(): Record<string, string> {
  const line = requestLine("herdrkit:pane.send_input:2", "pane.send_input", { pane_id: "w1:p1", text: "it's $(id) `x`\\n" });
  return {
    officialRequestCommand: officialRequestCommand(line, "default"),
    "officialRequestCommand, named session": officialRequestCommand(line, "work-2"),
    socketCommand: socketCommand(line, ".config/herdr/herdr.sock"),
    heldSocketCommand: heldSocketCommand("default"),
    relayLaunchCommand: relayLaunchCommand("default", relayScript),
    relayReadsLaunchCommand: relayReadsLaunchCommand("default", relayScript),
    attachCommand: attachCommand({ kind: "agent", paneID: "w7:p1" }, "default", true),
    execAttachCommand: execAttachCommand(attachScript(terminal("term_1"), "default")),
    herdrCoreProbeCommand,
  };
}

describe("every core command is one /bin/sh -c word", () => {
  it("holds no single quote, backslash, ! or newline, so it is one plain '...' word (nushell reads it too)", () => {
    for (const [name, command] of Object.entries(coreCommands())) {
      expect(command, name).toMatch(/^(exec )?\/bin\/sh -c '[^'\\\n]*'$/);
    }
  });

  it("quotes the awkward cases for fish and csh: backslashes outside the quotes, quotes as '\"'\"'", () => {
    expect(loginShellQuote("plain")).toBe("'plain'");
    expect(loginShellQuote("it's")).toBe("'it'\"'\"'s'");
    expect(loginShellQuote("a\\b")).toBe("'a'\\\\'b'");
    expect(loginShellQuote("\\'")).toBe("''\\\\''\"'\"''");
    expect(loginShellQuote("a!b")).toBe("'a'\\!'b'");
    expect(posixCommand("echo hi")).toBe("/bin/sh -c 'echo hi'");
  });

  it("stays one plain '...' word for awkward ids, sessions and socket paths (each goes in as base64)", () => {
    const line = requestLine("1", "session.snapshot", {});
    const commands = [
      ...awkwardIds.flatMap((id) => [attachCommand(terminal(id), "default"), execAttachCommand(attachScript(terminal(id), "default"))]),
      ...["Jane's", "a b", "$HOME", "x\ny", "'\u0301", ""].flatMap((value) => [
        attachCommand(terminal(value === "" ? "t" : value), value),
        heldSocketCommand(value),
        officialRequestCommand(line, value),
        socketCommand(line, value === "" ? "a b" : value),
      ]),
    ];
    for (const command of commands) {
      expect(command).toMatch(/^(exec )?\/bin\/sh -c '[^'\\!\n]*'$/);
    }
  });

  it("keeps the typed attach line under the PTY's line limit, with takeover and the longest session", () => {
    for (const id of ["x".repeat(256), "'".repeat(200), "a b".repeat(66)]) {
      const line = typedAttachLine(terminal(id), "x".repeat(64), true);
      expect(Buffer.byteLength(line, "utf8"), id).toBeLessThanOrEqual(maxTypedLineBytes + 1);
    }
    // An awkward id near the 256-byte cap no longer fits once encoded: refused, never typed past the limit.
    expect(() => typedAttachLine(terminal("'".repeat(256)), "x".repeat(64), true)).toThrow(/over 1000 bytes/);
  });
});

for (const shell of shells) {
  describe.skipIf(shell.file === null)(`under ${shell.name} as the login shell`, () => {
    const file = shell.file ?? "";

    it("hands sh the exact bytes of an awkward script", () => {
      for (const script of awkwardScripts) {
        const result = run(file, "/usr/bin/printf %s " + loginShellQuote(script));
        expect(result.stdout, JSON.stringify(script)).toBe(script);
      }
    });

    it("hands sh what sh itself would get from every core command", () => {
      for (const [name, command] of Object.entries(coreCommands())) {
        const probe = handedToSh(command);
        const reference = run("/bin/sh", probe).stdout;
        expect(reference.length, name).toBeGreaterThan(0);
        expect(run(file, probe).stdout, name).toBe(reference);
      }
    });

    it("attaches with the id intact, typed or as an exec with the minimal PATH", () => {
      for (const id of awkwardIds) {
        const want = ["--session", "default", "terminal", "attach", id].map((arg) => `ARG<${arg}>\n`).join("");
        for (const command of [attachCommand(terminal(id), "default"), execAttachCommand(attachScript(terminal(id), "default"))]) {
          const result = run(file, command);
          expect(result.stdout, JSON.stringify(id)).toBe(want);
          expect(result.status).toBe(0);
        }
      }
    });

    it("reports a missing socket with the sentinel and exit 66 from every socket command", () => {
      const line = requestLine("1", "session.snapshot", {});
      for (const command of [
        officialRequestCommand(line, "default"),
        officialRequestCommand(line, "work-2"),
        socketCommand(line, ".config/herdr/herdr.sock"),
        heldSocketCommand("default"),
        relayLaunchCommand("default", relayScript),
      ]) {
        const result = run(file, command);
        expect(result.stderr).toContain(socketMissingSentinel);
        expect(result.status).toBe(66);
      }
    });
  });
}

describe("the herdr lookup's login-shell fallback", () => {
  /** The lookup alone, the standard install folders pointed at empty ones, printing what it found (nothing is run). */
  function lookupOnly(): string {
    const script = (herdrPathResolution + 'echo "FOUND:$HERDR"')
      .replaceAll("/opt/homebrew/bin/herdr", path.join(tmp, "no-brew", "herdr"))
      .replaceAll("/usr/local/bin/herdr", path.join(tmp, "no-local", "herdr"));
    return posixCommand(script);
  }

  /** A stand-in login shell named `name`: records its arguments and answers with `answer`. */
  function fakeLoginShell(name: string, answer: string, folder = name): { file: string; calls: string } {
    const dir = path.join(tmp, "fake-shells", folder);
    mkdirSync(dir, { recursive: true });
    const calls = path.join(dir, "calls");
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\nprintf '%s|' "$@" >> '${calls}'\nprintf '%s\\n' '${answer}'\n`);
    chmodSync(file, 0o755);
    return { file, calls };
  }

  const cases: readonly [string, string | null][] = [
    ["bash", "-l|-c|which herdr|"],
    ["zsh", "-l|-c|which herdr|"],
    ["ksh", "-l|-c|which herdr|"],
    ["fish", "-l|-c|which herdr|"],
    ["nu", "-l|-c|which herdr|"],
    ["csh", "-c|which herdr|"],
    ["tcsh", "-c|which herdr|"],
    ["xonsh", null],
    ["elvish", null],
  ];

  for (const [name, args] of cases) {
    it(`asks ${name} ${args === null ? "nothing (a login /bin/sh instead)" : "with " + args}`, () => {
      const answer = path.join(fakeBin, "herdr");
      const shell = fakeLoginShell(name, answer);
      const result = run("/bin/sh", lookupOnly(), { PATH: "/usr/bin:/bin", SHELL: shell.file });
      if (args === null) {
        expect(existsSync(shell.calls)).toBe(false);
      } else {
        expect(spawnSync("/bin/cat", [shell.calls], { encoding: "utf8" }).stdout).toBe(args);
        expect(result.stdout).toBe(`FOUND:${answer}\n`);
      }
    });
  }

  it("says not installed with the sentinel and exit 127 when nothing finds herdr", () => {
    // A login shell that finds nothing (a real /bin/sh -l may find an installed herdr through /etc/paths).
    const shell = fakeLoginShell("zsh", "", "zsh-finds-nothing");
    const result = run("/bin/sh", lookupOnly(), { PATH: "/usr/bin:/bin", SHELL: shell.file });
    expect(result.stderr).toContain(herdrNotInstalledSentinel);
    expect(result.status).toBe(127);
  });

  // The real shells, each reading the profile that puts herdr on PATH (nushell's is left out: its
  // profile language is not run here). csh and tcsh are run twice: ~/.cshrc only, then ~/.login
  // only, which they read only as a login shell.
  const profiles: readonly (readonly [string, string, string])[] = [
    ["sh", ".profile", 'PATH="$HOME/login-bin:$PATH"; export PATH\n'],
    ["dash", ".profile", 'PATH="$HOME/login-bin:$PATH"; export PATH\n'],
    ["bash", ".bash_profile", 'PATH="$HOME/login-bin:$PATH"; export PATH\n'],
    ["ksh", ".profile", 'PATH="$HOME/login-bin:$PATH"; export PATH\n'],
    ["zsh", ".zprofile", 'PATH="$HOME/login-bin:$PATH"; export PATH\n'],
    ["csh", ".cshrc", "setenv PATH $HOME/login-bin:$PATH\n"],
    ["tcsh", ".cshrc", "setenv PATH $HOME/login-bin:$PATH\n"],
    ["csh", ".login", "setenv PATH $HOME/login-bin:$PATH\n"],
    ["tcsh", ".login", "setenv PATH $HOME/login-bin:$PATH\n"],
    ["fish", ".config/fish/config.fish", "set -gx PATH $HOME/login-bin $PATH\n"],
  ];

  for (const [name, profile, text] of profiles) {
    const file = shells.find((shell) => shell.name === name)?.file ?? null;
    it.skipIf(file === null)(`finds herdr on the PATH ${name}'s own ${profile} sets`, () => {
      const home = mkdtempSync(path.join(tmp, `home-${name}-`));
      mkdirSync(path.join(home, "login-bin"));
      writeFileSync(path.join(home, "login-bin", "herdr"), "#!/bin/sh\nexit 0\n");
      chmodSync(path.join(home, "login-bin", "herdr"), 0o755);
      mkdirSync(path.dirname(path.join(home, profile)), { recursive: true });
      writeFileSync(path.join(home, profile), text);
      const result = run("/bin/sh", lookupOnly(), { HOME: home, PATH: "/usr/bin:/bin", SHELL: file! });
      expect(result.stdout).toBe(`FOUND:${path.join(home, "login-bin", "herdr")}\n`);
    });
  }
});

it("the socket setup is unchanged in meaning: XDG_CONFIG_HOME first, else ~/.config", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "adari-xdg-"));
  try {
    const script = resolvedSocketSetup("default") + 'echo "$SOCKET"';
    const xdg = spawnSync("/bin/sh", ["-c", script], { env: { HOME: dir, XDG_CONFIG_HOME: dir + "/xdg" }, encoding: "utf8" });
    expect(xdg.stderr).toContain(socketMissingSentinel);
    expect(spawnSync("/bin/sh", ["-c", script.replace("[ -S", "[ -n")], { env: { HOME: dir, XDG_CONFIG_HOME: dir + "/xdg" }, encoding: "utf8" }).stdout).toBe(
      `${dir}/xdg/herdr/herdr.sock\n`,
    );
    expect(spawnSync("/bin/sh", ["-c", script.replace("[ -S", "[ -n")], { env: { HOME: dir }, encoding: "utf8" }).stdout).toBe(`${dir}/.config/herdr/herdr.sock\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
