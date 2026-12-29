# Changelog

## 0.2.1

### Agent questions in Chat

- Supported prompts now render as structured cards in Chat:
  - **Antigravity CLI:** single-choice picks can send immediately, checkboxes and multi-page forms use Submit, and write-ins open in Terminal.
  - **Codex:** handles wrapped hint rows and countdowns, advances on picks and submits on the last step (or opens Terminal for missing answers), and shows a count/timer line with "Answer in Terminal" for questions Codex asks while working.
  - **Claude Code:** renders supported single-choice and permission cards.
- Other terminal questions (including Claude Code multi-choice and checkbox prompts) can render on the terminal screen card with buttons for detected keys, or an "Answer in Terminal" button when no controls are detected. Navigation keys move selection without submitting.
- Supported quick picks send immediately with no second confirmation dialog.
- Before sending an answer, Adari checks that the same question is still active, allowing approval countdowns to tick down and supported rewrapping. On the terminal screen card, Adari re-checks the displayed rows and flags choices it recognizes as lasting beyond the current question.

### Chat and composer

- Antigravity CLI queued messages now settle cleanly once the agent takes them or after a stop returns them to the input box.
- Pressing Esc to stop a Claude Code turn restores the cancelled prompt to Adari's composer instead of leaving it stuck in the CLI input box with a stale Chat bubble.
- Opening a Chat pane lands at the bottom unless returning to a remembered scroll position. Scroll-up reading position, partial-slice scroll memory, and Cmd+F Find jumps stay steady while replies stream or load.

### Mobile pairing and push watchers

- Pair iPhone or iPad (the iPhone and iPad app is still unreleased) adds Instant 1-scan QR pairing using a 5-minute expiring bootstrap SSH key that rotates automatically to a permanent device key, alongside the key-free Address-only QR option.
- Multi-machine pairing now includes This Mac alongside remote hosts, and hides the Mosh card when This Mac is unchecked.
- Settings > Machines manages opt-in mobile push watchers for a separately provisioned phone configuration (scanning the SSH QR code alone does not enroll push notifications). Watchers are off by default and require a saved phone configuration plus an explicit Start before running or sending alerts. Opening Settings > Machines checks connected hosts for an existing phone configuration, including running a short status command over SSH on connected remote hosts, without starting a watcher or contacting any relay.
- When push alerts are enabled, registration sends your APNs device token and environment to the relay. Each alert sends the alert type, timing, and routing identifiers (machine, workspace, pane, and terminal IDs, plus an instance tag and sometimes a sequence number); alert details such as the agent name are encrypted end to end, and no plaintext chat or code is sent.

### Model catalog

- Bundles the refreshed model and pricing catalog (including Claude 5.6 models and parser support for default effort fields) and fixes live upstream catalog sync.

## 0.2.0

### Halo v2 and Multi-View

- In Halo v2 the sidebar groups panes under their projects and shows how long each agent has been working. Pin a pane to keep it at the top. Hold Cmd to see which rows you can jump to with Cmd+1 through Cmd+9.
- Cmd+K opens the Command Palette. Jump to a recent pane, type part of a project or machine name, or type `>` to find a command. You can search Settings here too.
- In the inbox, Cmd+Shift+Enter sends what's in the message box or accepts a supported approval, then takes you to the next waiting agent. You can also snooze a pane until the next reply, mark it unread or settle it. Cmd+Z undoes a recent snooze or settle.
- Multi-View lets you see up to four panes side by side. In a split, Cmd+1 through Cmd+4 pick a tile. Double-click its header or press Cmd+Option+Enter to **Focus tile**. Press it again to bring the split back. Herdr's own zoom stays as it was.
- Cmd+F opens the Find bar in Chat or Terminal. Cmd+Shift+F searches across conversations. Cmd+B hides the sidebar and brings it back.
- Settings has five sections and a search box. Changes save as you go. Pick a larger interface or higher contrast in General. Extra profiles and worktree options stay folded away until you need them.
- Adari remembers the window's size and position. While agents are working, hold Cmd+Q or press it twice to quit. If the window crashes or stops responding, Adari tries to reload it and stops after repeated crashes.

### Macs and Linux servers

- Add a Mac or a Linux VPS over SSH. Auto tries Herdr first, then tmux if Herdr is absent, then Plain SSH for a shell. You can also pick one yourself. Machine Doctor (**Check machine** when editing a machine) reports which tools it found.
- Add a machine from SSH Config or Tailscale. ProxyJump uses your SSH agent for the hops. Adari asks you to check each new host key, remembers it and stops if it changes.
- Remote commands run through a POSIX shell even when you log in with fish, Nushell, csh or tcsh. Adari can keep a remote Mac awake while its agents work.
- Open a localhost link from a remote pane and Adari forwards the port over SSH to the machine that printed the link. To find a server by port or process, open **Listening ports** or type `>ports` in the Command Palette.

### Usage and quotas

- Open **Usage & Quotas** with Cmd+Shift+U. Usage Deck v3 groups accounts across machines, shows the last seven days of spend and lets you filter by machine. Hide emails also covers account nicknames and group labels.
- Runway bars show how much of each allowance you've used and how much time has passed. The menu bar shows which limit you're likely to reach first. You can get a warning if you're on course to hit it before the reset.
- **New agent** shows the quota left on the machine you picked. When an agent is close to its limit, you can keep it or pick a suggested alternative. If you have several profiles, you can choose which one to use.
- Adari ships with a model and pricing catalog. It checks GitHub for updates between releases and uses each file’s ETag to skip downloading it again when it hasn’t changed. The new spend cache (v4) keeps token counts so it can apply new API prices without reading the sessions again.
- API cost estimates count a streamed Claude Code reply once, use the one-hour rate for one-hour cache writes and account for fast mode. Codex pricing follows changes of service tier. Antigravity CLI's readings are grouped without counting the same allowance twice, and costs are rounded after adding them up.

### Reviewing work

- **Changes** watches the files as you work. Click the plus beside a line in a diff to leave a comment. Each pane has its own review tray. Preview the comments together, check any marked Outdated, then send them to that agent or copy the review.
- Turn on **Worktree fan-out** in Settings › Advanced to give several agents the same job on This Mac. Each gets its own Git worktree and branch. Pick the branches and their order, check the merge in a separate worktree, then merge back. A change to the branch tips calls for a new check.
- Type `@` in the message box to find a file. **Cite** quotes a reply or just the part you select. Copy a table as Markdown or CSV.
- **Run** on a shell command opens a new shell with the line ready for review. Edit it, choose **Paste into shell**, then press Return in the shell to run it.
- **Take back** checks that Claude Code gave the queued text back before restoring it to the box. Messages you've taken back no longer linger in Chat as Queued.

### Pairing with iPhone and iPad

- Open **Pair iPhone or iPad** on the Mac, pick machines and show a QR code for a compatible copy of Adari on iPhone or iPad. The code leaves out passwords and private keys. The Mac can also share Usage profiles and each machine's own quota and spend readings over SSH.
- Install Mosh on This Mac with one click through Homebrew. If you include Mosh Auto (`moshAuto`) in the code, a mobile terminal connecting to this Mac can try Mosh and fall back to SSH. Other machines and Chat stay on SSH.

### Chat and connection speed

- On This Mac, commands that ask for a terminal now get one. `LocalClient.exec` honors the PTY request and starts the command at the requested window size.
- Adari keeps up to eight recent chats in memory. Switching back to a cached Chat shows it on the first frame, with 0 ms spent waiting for the network. New text catches up in place. Chat remembers where you were reading.
- Thinking appears as it arrives. Earlier steps fold up while the agent is still working. Long code blocks, tool results and finished subagents take less room.
- On slow connections Adari compresses the relay script and large replies with gzip. It adjusts the pace of background reads and timeouts to the connection's round-trip time. Catching up on the open chat comes first.
- Claude Code transcripts with a screenshot over 1 MB no longer get stuck reading the same line. Adari follows subagents as their own files appear. Codex can show new text from the file change notice without another trip to the machine.
- Antigravity CLI shows live replies more reliably, reads wrapped choices on narrow screens and recognises the task count in the footer. Esc can bring an unanswered prompt back to the box.
- Early Chat reads OpenCode V1 and V2 sessions and Kilo Code CLI sessions, including on Linux.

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
