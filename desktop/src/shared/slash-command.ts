// A line you typed that starts with `/` and a command
// name is a command for Claude Code, Codex or Grok (`/model opus`, `/compact keep
// the plan`, `/plugin:skill args`). One line only; a path ("/Users/…", "/tmp/x")
// is a message: its first word has another "/" in it.

const commandLine = /^\/[A-Za-z][A-Za-z0-9_:.-]*(?:[ \t]+[^\n\r]*)?$/;

export function isSlashCommand(text: string): boolean {
  const line = text.trim();
  if (line === "" || /[\n\r]/.test(line)) return false;
  return commandLine.test(line);
}

/** The agents whose `/` line is always typed as a command (the prompt route's kinds, Claude Code and Codex). */
export function takesCommands(kind: string | null | undefined): boolean {
  return kind === "claude" || kind === "codex";
}

/** A pane and its agent at the prompt by their words: neither working nor asking (main's atPrompt). */
export function readsReady(paneStatus: string | null | undefined, agent: { readonly agentStatus?: string; readonly inputPending?: boolean } | null): boolean {
  if (paneStatus !== "idle" && paneStatus !== "done") return false;
  return agent === null || (agent.agentStatus !== "working" && agent.agentStatus !== "blocked" && agent.inputPending !== true);
}

/**
 * A `/` line for Grok is typed (then Return) only as one line with no tab, with nothing attached, while the pane
 * and Grok both read ready; anything else goes as a message, as it did before Grok had the route.
 */
export function grokTypesLine(text: string, attachments: number, ready: boolean): boolean {
  return ready && attachments === 0 && isSlashCommand(text) && !/[\t\n\r]/.test(text.trim());
}

/**
 * The one rule for a line sent from the box: shown as a command row in Chat (and routed as a command where the agent
 * takes typed commands), or not. Claude Code, Codex and Antigravity CLI: any command line. Grok: grokTypesLine.
 * Every other agent: never.
 */
export function sendsAsCommand(kind: string | null | undefined, text: string, attachments: number, ready: boolean): boolean {
  const lower = kind?.toLowerCase();
  if (takesCommands(lower) || lower === "agy") return isSlashCommand(text);
  return lower === "grok" && grokTypesLine(text, attachments, ready);
}
