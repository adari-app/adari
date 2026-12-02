# Changelog

## 0.1.4

- Type / in the message box and a menu above it lists the agent's own commands and skills: Claude Code's (including commands and skills from its switched-on plugins as well as skills behind links), Antigravity CLI's and Codex's commands. On a Codex pane, $ lists its skills, including those in the shared .agents/skills folders.
- A skill can also be picked in the middle of a message on Claude Code and Codex. The menu shows its rows the first time it opens and never holds up a send.
- On a Grok Build pane, / lists Grok's own commands, and a / line sent to its idle, empty box goes as a command.
- What a slash command prints now shows in Chat under the command, for Claude Code, Codex (for example /status) and Antigravity CLI (for example /context). The command's chip goes within a minute when no answer shows.
- After /clear on Codex and Antigravity CLI, Chat shows "Conversation cleared. Your next message starts a new one." instead of keeping the old conversation until the next message. On Claude Code it follows the new conversation within seconds.
- Claude Code's "Background work is running" question, asked when you exit or restart it with a task still running, is a card with its choices. No choice is selected when the card opens, because the first one stops running work.
- A Claude Code approval question with a countdown ("will automatically block this request in ...") can be answered from its card. Before, the answer came back "Not sent: the question changed" because the time kept ticking.
- More of Antigravity CLI's questions arrive as cards: Adari now reads a question by its shape, not from a list of known wordings.
- The Resume chip and Restart work for Antigravity CLI. The Model and Effort chips also set when the CLI keeps a one-row list open under the typed line, and Compact no longer stops at a blank row in the CLI's list.
- A message to Antigravity CLI is sent sooner. When Adari could not read the pane's screen first, it says "Not sent: the app could not read the agent's screen in time. The text is kept, send it again."
- On a connection that stalls, Chat reads again by itself instead of staying on "Loading earlier messages…", and one late answer no longer shows the machine as Offline.
- Sending to Antigravity CLI and Codex is faster: reads that only refresh the display no longer hold up a send.
- In the Terminal view, a drag always selects text with Adari and copies to this Mac (in 0.1.2 and 0.1.3 you had to hold Shift to select when a program asked for the mouse). A click still reaches a program that asks for the mouse, and holding Option hands the drag to the program.
- A message with a picture no longer comes back as a second "Sent" bubble.

Claude Code's "Switch model?" confirmation can still arrive as "Answer in Terminal" instead of a card.

## 0.1.3

- Antigravity CLI now has what Claude Code and Codex have in Chat for context: a context ring showing how full the context is against the model's window (1M for Gemini 4 Hydrogen, Neon, Argon and Gemini 3.8 Flash) and a Compact button that types the CLI's own /compact for you. While the agent works, Compact reads "Compact after this turn", and a compaction shows in Chat as one line, "Conversation compacted".
- If you set your own compaction point with AGY_CLI_AUTO_COMPACT_OVERRIDE in your shell, the context ring uses it and says so, as it already does for Claude Code's and Codex's own settings.
- Antigravity CLI's question about a file outside the workspace is a card with its three choices, and a very tall question is a card too. A question Adari cannot read says "Answer in Terminal" instead of guessing.
- Antigravity CLI's feedback survey ("How's the CLI experience so far?") is a card in Chat with its four choices, Good, Fine, Bad and Skip. It has no default choice and never raises Needs you.
- A message with a picture sent to Antigravity CLI shows once in Chat, with its attachments.
- A long reply from Antigravity CLI shows whole in Chat. Before, anything over about 4 KB was cut in the middle, which also broke a table across the cut.
- Antigravity CLI's model list is kept for 7 days and read again when you press Refresh in the picker, so Adari no longer asks the CLI for it over and over.
- Claude Code's "Switch model?" confirmation is a card with two buttons.
- A Model, Effort or Compact pick that waits for Claude Code's or Codex's turn to end is never typed into a question the agent is showing, such as "Switch model?". It waits until the question is answered. "Compacting…" ends only on a compaction made after Compact sent its /compact.
- A long message of yours folds to 8 rows with Show all. Up and Down in the message box recall your earlier prompts, and a very long paste becomes a file attached to the message.
- When you press Esc on a message Claude Code shows as its placeholder for pasted text, Chat takes your message back into the box. A line that starts with ! sent from Chat to Claude Code settles into its own command row and is no longer called "Queued".
- On a Claude Code pane the Stop button first takes a queued message of yours back into the box, as Esc does, and the rest of a double click on it neither sends nor stops.
- When Claude Code's own box in the Terminal holds text you typed there, Chat refuses the Send and says "Claude Code's box already holds text. Send or clear it in the Terminal, then send again." instead of joining the two. A message you send again with the same words as an earlier one settles on its own row.
- Chat opens faster: it follows new lines while it loads older ones, and after a relaunch over a far connection the saved chat turns live sooner.
- The sidebar's order and its folded workspaces are kept in one file on the Herdr machine, so every copy of Adari that connects to it shows the same sidebar.
- Settings and the README now say exactly what leaves your device. The web engine's Reporting API and Network Error Logging are off and the update check runs every 30 minutes.
- Connects, Chat opens, sends and Terminals leave a timing record that stays on your Mac. "Copy speed timings" copies it for a bug report you choose to send.

Antigravity CLI's context ring shows tokens used with no percent for a model other than Gemini 4 Hydrogen, Neon, Argon and Gemini 3.8 Flash, unless AGY_CLI_AUTO_COMPACT_OVERRIDE is set.

## 0.1.2

- Antigravity CLI, Google's coding agent that runs Gemini 4 Neon, now has full Chat: its conversation as messages, with tool calls and their results. Its questions arrive as cards you answer with a click (trust this folder, run this command, create this file, accept this edit).
- New agent offers Model and effort for Antigravity CLI, Gemini 4 Neon first with its levels Low, Medium, High and Extra high.
- Chips under the message box show and change Antigravity CLI's model, level and mode (Supervised, Accept edits, Auto, Plan) while it runs. On a Mac reached over SSH, the list is the one Adari knows and Adari says so.
- In Plan mode, Codex's question and "Implement this plan?" arrive as cards. A question Claude Code asks with choices is also a card in Chat, including for a session that has a name.
- A card's answer still goes through after the pane is resized.
- New agent shows the new pane as soon as it exists and names a step that is slow.
- Before starting an agent, New agent installs or updates the Herdr integration it needs for Chat and says so in one line. A switch in Settings turns this off.
- Settings can update all of Herdr's integrations in one click and run an update command you set for each agent CLI.
- Sending a message with a picture to Claude Code empties the message box at once. It is confirmed from Claude Code's own record, so one that went is no longer put back in the box.
- In the Terminal view, clicks and drags reach a program that asks for the mouse. Hold Shift to select text with Adari instead.
- When macOS does not show Adari's notifications, Settings says so.

Codex's command question can still come back "Not sent" after a resize when the pane is narrow.

## 0.1.1

- Workspaces in the sidebar can be reordered: drag one, or use Move up and Move down. Adari keeps the order for each machine.
- Notifications when an agent needs you: a banner, a Dock badge and a menu bar item. Adari stays open when its window is closed.
- The first message in a new chat shows once and is no longer marked "Not sent" when it went.
- Report a Problem and Send Feedback, in the Help menu and in Settings › About. Each opens a filled-in GitHub issue in your browser. Nothing is sent until you submit it.

If no banner shows, allow Adari in System Settings › Notifications.

## 0.1.0

- First release.
