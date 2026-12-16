// The remote commands must be CitadelTransport's, byte for byte. The Swift
// literals are read out of Sources/HerdrKit/CitadelTransport.swift at test time
// and assembled in the Swift concatenation order; the TS builders must produce
// the same strings. The Swift tests' own vectors (OfficialCompanionTests,
// OfficialAttachEndingTests) are repeated here too. The public copy holds the
// Mac app only: the comparisons with the Swift file run when that file is in
// the tree and are skipped when it is not; the vectors always run.

import { describe, expect, it } from "vitest";

import {
  attachCommand,
  attachScript,
  encodedRequest,
  heldSocketCommand,
  herdrPathResolution,
  maxCommandBytes,
  officialRequestCommand,
  officialSessionName,
  perlUnixSocketBridgeBase64,
  portableBase64Decode,
  portableUnixSocketExec,
  posixCommand,
  resolvedSocketSetup,
  sessionSocketPath,
  shellQuote,
  shellWord,
  socketAccessGuard,
  socketCommand,
  socketMissingSentinel,
  socketPayload,
} from "../src/main/herdr/commands";
import { HerdrClient } from "../src/main/herdr/client";
import { RequestTooLargeError } from "../src/main/herdr/errors";
import { extractRawString, hasRepoFile, rawStringsBetween, readRepoFile } from "./support/swift-fixtures";

const citadelSource = "Sources/HerdrKit/CitadelTransport.swift";
const hasSwift = hasRepoFile(citadelSource);
const withSwift = it.skipIf(!hasSwift);
const swift = hasSwift ? readRepoFile(citadelSource) : "";

/** `rawStringsBetween`, or nothing when the Swift file is not in the tree. */
function between(from: string, to: string): (string | undefined)[] {
  return hasSwift ? rawStringsBetween(swift, from, to) : [];
}

// The Swift literals, in source order.
const swiftPathResolution = hasSwift ? extractRawString(swift, "static let herdrPathResolution =") : undefined;
const swiftBase64Decode = hasSwift ? extractRawString(swift, "public static let portableBase64Decode =") : undefined;
const swiftPerlBridgeB64 = hasSwift ? extractRawString(swift, "public static let perlUnixSocketBridgeBase64 =") : undefined;
const swiftSocketAccessGuard = hasSwift ? extractRawString(swift, "static let socketAccessGuard =") : undefined;
const [setupDefault, setupNamedHead, setupNamedTail, setupRoot] = between(
  "static func resolvedSocketSetup(session: String) -> String {",
  "static func heldSocketCommand(",
);
const [requestPrintf] = between("static func officialRequestCommand(", "static func bridgeCommand(");
const [socketHome] = between(
  "static func socketCommand(for requestLine: String, remoteSocketPath: String)",
  "static func resolvedSocketSetup(",
);
const [attachExec] = between(
  "target: OfficialTerminalAttachmentTarget, session: String, takeover: Bool = false",
  "static func attachCommand(target: String, session: String)",
);

function swiftSetup(session: string): string {
  const location = session === "default" ? setupDefault! : setupNamedHead! + shellWord(session) + setupNamedTail!;
  return setupRoot! + location + swiftSocketAccessGuard!;
}

describe("CitadelTransport's literals", () => {
  withSwift("are all found in the Swift source", () => {
    for (const value of [
      swiftPathResolution,
      swiftBase64Decode,
      swiftPerlBridgeB64,
      swiftSocketAccessGuard,
      setupDefault,
      setupNamedHead,
      setupNamedTail,
      setupRoot,
      requestPrintf,
      socketHome,
      attachExec,
    ]) {
      expect(value).toBeTypeOf("string");
      expect(value!.length).toBeGreaterThan(0);
    }
    expect(setupRoot).toBe('unset HERDR_SOCKET_PATH; CONFIG_ROOT=${XDG_CONFIG_HOME:-"$HOME/.config"}; ');
    expect(portableBase64Decode).toBe(swiftBase64Decode);
    expect(perlUnixSocketBridgeBase64).toBe(swiftPerlBridgeB64);
    expect(socketAccessGuard).toBe(swiftSocketAccessGuard);
  });

  withSwift("herdrPathResolution is the Swift string", () => {
    expect(herdrPathResolution).toBe(swiftPathResolution);
  });
});

describe("the request command", () => {
  const sessions = ["default", "work-2", "mobile_test.1"];
  const lines = [
    '{"id":"herdrkit:session.snapshot:1","method":"session.snapshot","params":{}}',
    '{"id":"herdrkit:pane.send_input:2","method":"pane.send_input","params":{"pane_id":"w1:p1","text":"héllo \' $(id) `x`\\nnext","keys":["Enter"]}}',
  ];

  withSwift("resolvedSocketSetup matches CitadelTransport for the default and named sessions", () => {
    for (const session of sessions) expect(resolvedSocketSetup(session)).toBe(swiftSetup(session));
  });

  withSwift("officialRequestCommand matches CitadelTransport byte for byte", () => {
    for (const session of sessions) {
      for (const line of lines) {
        const expected = posixCommand(
          swiftSetup(session) +
            requestPrintf! +
            shellWord(encodedRequest(socketPayload(line))) +
            " | " +
            swiftBase64Decode! +
            " | { " +
            portableUnixSocketExec +
            "; }",
        );
        expect(officialRequestCommand(line, session)).toBe(expected);
      }
    }
  });

  it("carries the request as base64 of the line plus its newline, never raw JSON", () => {
    const line = '{"id":"1","method":"agent.list","params":{"text":"\' $(touch /tmp/nope); `id`"}}';
    const command = officialRequestCommand(line, "default");
    expect(command).not.toContain("touch /tmp/nope");
    const quoted = /printf %s ([A-Za-z0-9+/=]+) \| \(base64 -d 2>\/dev\/null \|\| base64 -D\) \| \{ /.exec(command);
    expect(quoted).not.toBeNull();
    expect(Buffer.from(quoted![1]!, "base64").toString("utf8")).toBe(line + "\n");
    expect(command).toContain(portableUnixSocketExec);
  });

  it("the client's real request line goes through unchanged", () => {
    const client = new HerdrClient({ roundTrip: () => Promise.reject(new Error("unused")), close: () => undefined });
    const line = client.encodeRequest("pane.send_input", { pane_id: "w1:p2", text: "ship it", keys: ["Enter"] });
    expect(line).toBe(
      '{"id":"herdrkit:pane.send_input:1","method":"pane.send_input","params":{"pane_id":"w1:p2","text":"ship it","keys":["Enter"]}}',
    );
    expect(officialRequestCommand(line, "default")).toContain("printf %s " + encodedRequest(line + "\n") + " |");
  });

  const socketRequest = '{"id":"1","method":"agent.list","params":{"text":"\' $(touch /tmp/nope); `id`"}}';
  const socketPath = ".config/herdr/sessions/work/herdr.sock";

  withSwift("socketCommand matches CitadelTransport", () => {
    expect(socketCommand(socketRequest, socketPath)).toBe(
      posixCommand(
        socketHome! +
          shellWord(socketPath) +
          "; " +
          swiftSocketAccessGuard! +
          "echo " +
          shellWord(encodedRequest(socketPayload(socketRequest))) +
          " | " +
          swiftBase64Decode! +
          " | { " +
          portableUnixSocketExec +
          "; }",
      ),
    );
  });

  it("socketCommand keeps the Swift test's vectors", () => {
    const command = socketCommand(socketRequest, socketPath);
    expect(command).toContain("/usr/bin/nc -U");
    expect(command).toContain("socat - ");
    expect(command).toContain(portableBase64Decode);
    expect(command).not.toContain("api-bridge");
    expect(command).not.toContain("touch /tmp/nope");
    expect(socketCommand("{}", "")).toContain('SOCKET="$HOME"/.config/herdr/herdr.sock;');
  });

  it("refuses a command over the byte budget", () => {
    expect(() => socketCommand("x".repeat(maxCommandBytes), ".config/herdr/herdr.sock")).toThrow(RequestTooLargeError);
    expect(() => officialRequestCommand("x".repeat(maxCommandBytes), "default")).toThrow(RequestTooLargeError);
  });

  it("frames the payload with exactly one newline", () => {
    expect(socketPayload("{}")).toBe("{}\n");
    expect(socketPayload("{}\n")).toBe("{}\n");
  });
});

describe("quoting and sessions", () => {
  it("single-quotes like the Swift shellQuote", () => {
    expect(shellQuote("a'b")).toBe("'a'\"'\"'b'");
    expect(shellQuote("")).toBe("''");
  });

  withSwift("the held subscription command matches CitadelTransport", () => {
    expect(heldSocketCommand("work'; unsafe")).toBe(posixCommand(swiftSetup("work'; unsafe") + portableUnixSocketExec));
  });

  it("the held subscription command quotes the session and ends with the portable Unix socket bridge", () => {
    const command = heldSocketCommand("work'; unsafe");
    expect(command).toBe(posixCommand(resolvedSocketSetup("work'; unsafe") + portableUnixSocketExec));
    expect(resolvedSocketSetup("work'; unsafe")).toContain(shellWord("work'; unsafe"));
    expect(command).toContain("XDG_CONFIG_HOME");
    expect(command).toContain(socketMissingSentinel);
    expect(heldSocketCommand("work")).toContain('SOCKET="$CONFIG_ROOT/herdr/sessions/"work"/herdr.sock"; ');
  });

  it("leaves a value bare only when sh treats none of its characters specially", () => {
    for (const plain of ["default", "work-2", "mobile_test.1", "w7:p1", "air-box/w1:p9", "eyJpZCI6IjEifQ==", "a+b/c=", "x@y%z,w"]) {
      expect(shellWord(plain)).toBe(plain);
    }
    for (const special of ["it's", "a b", "$HOME", "~", "a;b", "a*b", "a\\b", '"q"', "a!b", "(x)", "a#b", "x\ny", "`id`", "'\u0301"]) {
      const word = shellWord(special);
      expect(word).toBe('"$(echo ' + Buffer.from(special, "utf8").toString("base64") + " | " + portableBase64Decode + ')"');
      expect(word).not.toMatch(/['\\!\n]/);
    }
    expect(shellWord("")).toBe('""');
  });

  it("matches the Swift vectors (LoginShellWrapTests), including an apostrophe before a combining mark", () => {
    expect(shellWord("Jane's")).toBe('"$(echo SmFuZSdz | ' + portableBase64Decode + ')"');
    expect(shellWord("a b")).toBe('"$(echo YSBi | ' + portableBase64Decode + ')"');
    expect(shellQuote("'\u0301")).toBe("''\"'\"'\u0301'");
    expect(shellWord("'\u0301")).toBe('"$(echo J8yB | ' + portableBase64Decode + ')"');
  });

  it("validates session names like OfficialHerdrSession", () => {
    expect(officialSessionName(" work-2 ")).toBe("work-2");
    expect(officialSessionName("default")).toBe("default");
    for (const bad of ["", "   ", ".", "..", "../other", "has space", "x".repeat(65), "naïve"]) {
      expect(officialSessionName(bad)).toBeNull();
    }
    expect(officialSessionName("x".repeat(64))).toBe("x".repeat(64));
    expect(sessionSocketPath("default")).toBe(".config/herdr/herdr.sock");
    expect(sessionSocketPath("work")).toBe(".config/herdr/sessions/work/herdr.sock");
  });
});

describe("the attach command", () => {
  withSwift("matches CitadelTransport for agent and terminal targets", () => {
    const agent = attachScript({ kind: "agent", paneID: "pane'; echo unsafe" }, "default");
    expect(agent).toBe(swiftPathResolution + attachExec! + "default" + " agent attach " + shellWord("pane'; echo unsafe"));
    const terminal = attachScript({ kind: "terminal", terminalID: "term'; echo unsafe" }, "mobile-test");
    expect(terminal).toBe(swiftPathResolution + attachExec! + "mobile-test" + " terminal attach " + shellWord("term'; echo unsafe"));
  });

  it("is exec /bin/sh -c of the attach script, so the login shell that reads it is replaced", () => {
    const target = { kind: "agent", paneID: "pane'; echo unsafe" } as const;
    expect(attachCommand(target, "default")).toBe("exec " + posixCommand(attachScript(target, "default")));
    expect(attachCommand(target, "default", true)).toBe("exec " + posixCommand(attachScript(target, "default", true)));
  });

  it("quotes the target and never takes over unless asked (OfficialCompanionTests, OfficialAttachEndingTests)", () => {
    const target = "pane'; echo unsafe";
    const script = attachScript({ kind: "agent", paneID: target }, "default");
    expect(script).toContain("/opt/homebrew/bin/herdr");
    expect(script.startsWith("unset HERDR_SOCKET_PATH;")).toBe(true);
    expect(script.endsWith("--session default agent attach " + shellWord(target))).toBe(true);
    expect(attachCommand({ kind: "agent", paneID: target }, "default")).not.toContain("--takeover");

    expect(attachCommand({ kind: "agent", paneID: "w7:p1" }, "default", true).endsWith(
      "--session default agent attach w7:p1 --takeover'",
    )).toBe(true);
    expect(attachScript({ kind: "terminal", terminalID: "term'; echo x" }, "mobile", true).endsWith(
      "--session mobile terminal attach " + shellWord("term'; echo x") + " --takeover",
    )).toBe(true);
    expect(attachCommand({ kind: "terminal", terminalID: "t1" }, "default", false)).not.toContain("--takeover");
  });
});
