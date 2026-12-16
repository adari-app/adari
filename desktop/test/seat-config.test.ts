import { expect, it } from "vitest";
import { MemoryStartCommandsFiles } from "../src/main/start-commands-memory";
import { saveStartCommand } from "../src/main/start-commands-write";
import { savedText } from "../src/renderer/settings/SettingsPage";
import {
  editableStartKinds,
  isAgentStartCommands,
  parseStartCommands,
  startCommandSaveRefusal,
  typedStart,
} from "../src/shared/start-commands";

const seat = { command: "codex", seatTag: " dev ", env: { CODEX_HOME: "~/a'b $(cmd)", XDG_DATA_HOME: "/data folder" } };
const read = (value: unknown) => parseStartCommands(Buffer.from(JSON.stringify({ codex: value, claude: "cl", "claude.update": "upgrade" })));

it("preserves plain commands and update rules and quotes the remote home and literal suffix separately", () => {
  const commands = read(seat);
  expect(isAgentStartCommands(commands)).toBe(true);
  expect(commands.seats?.codex?.seatTag).toBe("dev");
  expect(typedStart(commands, "codex")).toEqual({ type: "typed", command: `CODEX_HOME="$HOME"'/a'"'"'b $(cmd)' XDG_DATA_HOME='/data folder' codex --no-daemon` });
  expect(typedStart(commands, "claude")).toEqual({ type: "typed", command: "cl" });
  expect(commands.updates).toEqual({ claude: "upgrade" });
  expect(typedStart(read({ command: "cmd;bad", seatTag: "test" }), "codex").type).toBe("herdr");
});

it.each(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "A_TOKEN", "B_SECRET", "PATH", "OTHER"])("rejects %s without returning values", (key) => {
  const commands = read({ ...seat, env: { [key]: "hidden" } });
  expect(commands.refused.codex).toBeDefined();
  expect(JSON.stringify(commands)).not.toContain("hidden");
  expect(isAgentStartCommands({ ...commands, seats: { codex: { env: { [key]: "hidden" } } } })).toBe(false);
});

it("rejects unsafe paths and labels and permits exactly 24 display characters", () => {
  for (const path of ["", "a\nb", "a\rb", "\0", 42]) expect(read({ ...seat, env: { CODEX_HOME: path } }).refused.codex).toBeDefined();
  expect(read({ ...seat, seatTag: "a".repeat(25) }).refused.codex).toBeDefined();
  expect(read({ ...seat, seatTag: "a".repeat(24) }).seats?.codex).toBeDefined();
  expect(read({ ...seat, env: { CLAUDE_CONFIG_DIR: "~/team", XDG_CONFIG_HOME: "~/xdg" } }).commands.codex).toBe("codex");
});

it("accepts OPENCODE_DATA_HOME for structured seats", () => {
  const env = { OPENCODE_DATA_HOME: "~/work data" };
  const commands = parseStartCommands(Buffer.from(JSON.stringify({ opencode: { command: "opencode", env } })));
  expect(commands.seats?.opencode?.env).toEqual(env);
  expect(isAgentStartCommands(commands)).toBe(true);
});

it("edits the command in place and refuses to copy unsafe env values to a new file", async () => {
  const files = new MemoryStartCommandsFiles("/fixture");
  files.addFolder("/fixture/.adari");
  const put = (value: unknown) => files.addFile("/fixture/.adari/agents.json", JSON.stringify({ codex: value }), 0o600);
  put(seat);
  const saved = await saveStartCommand(files, "codex", "cx");
  expect(saved.seats?.codex?.env).toEqual(seat.env);
  expect(saved.commands.codex).toBe("cx");
  put({ command: "cx", env: { API_KEY: "hidden" } });
  await expect(saveStartCommand(files, "claude", "cl")).rejects.toThrow(/unsupported seat/);
});

it("rejects inline secret-bearing env assignments at read and save without echoing values", async () => {
  const secretCommands = [
    "OPENAI_API_KEY=sk-secret-value codex",
    "ANTHROPIC_API_KEY=ant-secret-value claude",
    "GH_TOKEN=ghp-secret-value codex",
    "AWS_SECRET_ACCESS_KEY=aws-secret-value claude",
    "DB_PASSWORD=pw-secret-value codex",
    "MY_SECRET=top-secret-value claude",
    "env OPENAI_API_KEY=sk-secret-value codex",
    "codex --api-key=sk-secret-value",
  ];
  const files = new MemoryStartCommandsFiles("/fixture");
  files.addFolder("/fixture/.adari");
  const original = JSON.stringify({ claude: "cl" }, null, 2) + "\n";
  files.addFile("/fixture/.adari/agents.json", original, 0o600);

  for (const cmd of secretCommands) {
    const parsed = parseStartCommands(Buffer.from(JSON.stringify({ codex: cmd })));
    expect(parsed.commands.codex).toBeUndefined();
    expect(parsed.refused.codex).toBeDefined();
    expect(typedStart(parsed, "codex").type).toBe("herdr");
    expect(JSON.stringify(parsed)).not.toContain("secret-value");

    const structuredParsed = parseStartCommands(Buffer.from(JSON.stringify({ codex: { ...seat, command: cmd } })));
    expect(structuredParsed.commands.codex).toBeUndefined();
    expect(structuredParsed.refused.codex).toBeDefined();
    expect(JSON.stringify(structuredParsed)).not.toContain("secret-value");

    const refusal = startCommandSaveRefusal(cmd);
    expect(refusal).not.toBeNull();
    expect(refusal).not.toContain("secret-value");

    let caught: unknown;
    try {
      await saveStartCommand(files, "codex", cmd);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain("secret-value");
    expect(files.text("/fixture/.adari/agents.json")).toBe(original);
  }

  // Legitimate commands and flags still work.
  for (const valid of ["cl", "codex --model=gpt-5", "codex -c sandbox_mode=read-only", "~/bin/my-claude"]) {
    expect(startCommandSaveRefusal(valid)).toBeNull();
    const saved = await saveStartCommand(files, "codex", valid);
    expect(saved.commands.codex).toBe(valid);
  }
});

it("rejects records carrying secret-bearing sibling properties even without seatTag or env, leaving bytes intact", async () => {
  const files = new MemoryStartCommandsFiles("/fixture");
  files.addFolder("/fixture/.adari");
  const original = JSON.stringify({ codex: { command: "codex", OPENAI_API_KEY: "sk-sibling-secret" } }, null, 2) + "\n";
  files.addFile("/fixture/.adari/agents.json", original, 0o600);

  let caught: unknown;
  try {
    await saveStartCommand(files, "claude", "cl");
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toMatch(/unsupported seat/);
  expect((caught as Error).message).not.toContain("sk-sibling-secret");
  expect(files.text("/fixture/.adari/agents.json")).toBe(original);

  // Also rejects when migrating from legacy ~/.herdr-companion/agents.json.
  const legacyFiles = new MemoryStartCommandsFiles("/fixture");
  legacyFiles.addFolder("/fixture/.herdr-companion");
  const legacyOriginal = JSON.stringify({ codex: { command: "codex", token: "tok-legacy-secret" } }) + "\n";
  legacyFiles.addFile("/fixture/.herdr-companion/agents.json", legacyOriginal, 0o600);
  let legacyCaught: unknown;
  try {
    await saveStartCommand(legacyFiles, "claude", "cl");
  } catch (error) {
    legacyCaught = error;
  }
  expect(legacyCaught).toBeInstanceOf(Error);
  expect((legacyCaught as Error).message).not.toContain("tok-legacy-secret");
  expect(legacyFiles.text("/fixture/.adari/agents.json")).toBeNull();
  expect(legacyFiles.text("/fixture/.herdr-companion/agents.json")).toBe(legacyOriginal);
});

it("preserves seat metadata and restores stock executable when clearing a customized command", async () => {
  const files = new MemoryStartCommandsFiles("/fixture");
  files.addFolder("/fixture/.adari");
  files.addFile(
    "/fixture/.adari/agents.json",
    JSON.stringify({
      codex: { command: "cx", seatTag: "dev", env: { CODEX_HOME: "~/team-b" } },
      claude: "cl",
    }),
    0o600,
  );

  // Clearing a structured seat restores stock executable and keeps seatTag + env.
  const clearedCodex = await saveStartCommand(files, "codex", "");
  expect(clearedCodex.commands.codex).toBe("codex");
  expect(clearedCodex.seats?.codex).toEqual({ seatTag: "dev", env: { CODEX_HOME: "~/team-b" } });

  // Reload from raw file bytes and verify launch line still carries seat env + stock executable + --no-daemon.
  const reloaded = parseStartCommands(Buffer.from(files.text("/fixture/.adari/agents.json")!));
  expect(reloaded.seats?.codex).toEqual({ seatTag: "dev", env: { CODEX_HOME: "~/team-b" } });
  expect(typedStart(reloaded, "codex")).toEqual({
    type: "typed",
    command: `CODEX_HOME="$HOME"'/team-b' codex --no-daemon`,
  });

  // Clearing an ordinary string entry still removes the key completely.
  const clearedClaude = await saveStartCommand(files, "claude", "");
  expect(clearedClaude.commands.claude).toBeUndefined();
  expect(JSON.parse(files.text("/fixture/.adari/agents.json")!).claude).toBeUndefined();

  // UI saved message reflects kept seat metadata when clearing a structured seat.
  const codexKind = editableStartKinds.find((k) => k.kind === "codex")!;
  expect(savedText(codexKind, "", true)).toContain("keeping its seat settings");
  expect(savedText(codexKind, "", false)).toBe("Saved. Codex starts with codex again.");
});

it("blocks env options, quoted update/legacy credential assignments, and PAT/PGPASSWORD fields while allowing normal flags", async () => {
  const marker = "SYNTHETIC_CRED_MARKER_99";
  const original = JSON.stringify({ claude: "cl" }, null, 2) + "\n";

  // 1. Direct OPENAI_API_KEY assignment and same-named sibling field.
  const f1 = new MemoryStartCommandsFiles("/fixture");
  f1.addFolder("/fixture/.adari");
  f1.addFile("/fixture/.adari/agents.json", original, 0o600);
  await expect(saveStartCommand(f1, "codex", `OPENAI_API_KEY=${marker} codex`)).rejects.toThrow();
  expect(f1.text("/fixture/.adari/agents.json")).toBe(original);

  // 2. Environment option forms: --env=KEY=VAL, -e KEY=VAL, --env KEY=VAL.
  for (const cmd of [
    `docker run --env=OPENAI_API_KEY=${marker} image codex`,
    `docker run -e OPENAI_API_KEY=${marker} image codex`,
    `docker run --env OPENAI_API_KEY=${marker} image codex`,
  ]) {
    const parsed = parseStartCommands(Buffer.from(JSON.stringify({ codex: cmd })));
    expect(parsed.commands.codex).toBeUndefined();
    expect(parsed.refused.codex).toBeDefined();
    expect(JSON.stringify(parsed)).not.toContain(marker);
    let caught: unknown;
    try {
      await saveStartCommand(f1, "codex", cmd);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain(marker);
    expect(f1.text("/fixture/.adari/agents.json")).toBe(original);
  }

  // 3. Quoted update command: env 'GH_TOKEN=MARKER' brew upgrade codex.
  const updateCmd = `env 'GH_TOKEN=${marker}' brew upgrade codex`;
  const parsedUpdate = parseStartCommands(Buffer.from(JSON.stringify({ "codex.update": updateCmd })));
  expect(parsedUpdate.updates?.codex).toBeUndefined();
  expect(parsedUpdate.refused["codex.update"]).toBeDefined();
  expect(JSON.stringify(parsedUpdate)).not.toContain(marker);
  let updateErr: unknown;
  try {
    await saveStartCommand(f1, "codex.update", updateCmd);
  } catch (error) {
    updateErr = error;
  }
  expect(updateErr).toBeInstanceOf(Error);
  expect((updateErr as Error).message).not.toContain(marker);
  expect(f1.text("/fixture/.adari/agents.json")).toBe(original);

  // 4. Pre-existing structured record containing quoted env assignment when editing unrelated agent.
  const f4 = new MemoryStartCommandsFiles("/fixture");
  f4.addFolder("/fixture/.adari");
  const quotedStructured =
    JSON.stringify({ codex: { command: `env 'OPENAI_API_KEY=${marker}' codex`, seatTag: "dev" } }, null, 2) + "\n";
  f4.addFile("/fixture/.adari/agents.json", quotedStructured, 0o600);
  const parsedQuoted = parseStartCommands(Buffer.from(quotedStructured));
  expect(parsedQuoted.commands.codex).toBeUndefined();
  expect(parsedQuoted.refused.codex).toBeDefined();
  expect(JSON.stringify(parsedQuoted)).not.toContain(marker);
  let copyErr: unknown;
  try {
    await saveStartCommand(f4, "claude", "cl");
  } catch (error) {
    copyErr = error;
  }
  expect(copyErr).toBeInstanceOf(Error);
  expect((copyErr as Error).message).not.toContain(marker);
  expect(f4.text("/fixture/.adari/agents.json")).toBe(quotedStructured);

  // 5. GITHUB_PAT and PGPASSWORD as leading assignments and as sibling fields of command alone.
  for (const name of ["GITHUB_PAT", "PGPASSWORD"]) {
    const leading = `${name}=${marker} codex`;
    const parsedLead = parseStartCommands(Buffer.from(JSON.stringify({ codex: leading })));
    expect(parsedLead.commands.codex).toBeUndefined();
    expect(parsedLead.refused.codex).toBeDefined();
    expect(JSON.stringify(parsedLead)).not.toContain(marker);
    let leadErr: unknown;
    try {
      await saveStartCommand(f1, "codex", leading);
    } catch (error) {
      leadErr = error;
    }
    expect(leadErr).toBeInstanceOf(Error);
    expect((leadErr as Error).message).not.toContain(marker);
    expect(f1.text("/fixture/.adari/agents.json")).toBe(original);

    const fSib = new MemoryStartCommandsFiles("/fixture");
    fSib.addFolder("/fixture/.adari");
    const sibText = JSON.stringify({ codex: { command: "codex", [name]: marker } }, null, 2) + "\n";
    fSib.addFile("/fixture/.adari/agents.json", sibText, 0o600);
    let sibErr: unknown;
    try {
      await saveStartCommand(fSib, "claude", "cl");
    } catch (error) {
      sibErr = error;
    }
    expect(sibErr).toBeInstanceOf(Error);
    expect((sibErr as Error).message).not.toContain(marker);
    expect(fSib.text("/fixture/.adari/agents.json")).toBe(sibText);
  }

  // Positive assertions: ordinary non-credential CLI flags still save and load cleanly.
  for (const ok of [
    "codex --model=gpt-5",
    "codex --config=fast",
    "codex --profile=work",
    "codex --cwd=/tmp",
    "codex --sandbox=read-only",
  ]) {
    const saved = await saveStartCommand(f1, "codex", ok);
    expect(saved.commands.codex).toBe(ok);
  }
});
