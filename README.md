# Adari

Adari is a free, open-source Mac app for working with AI coding agents. Read a conversation, answer a question, review a diff or open the terminal in the same pane. Use [Herdr](https://herdr.dev) on this Mac, or connect to Macs and Linux servers over SSH with Herdr, tmux or a plain shell. ([adari.ai](https://adari.ai))

**New in 0.2.1** · Answer supported agent questions in Chat, keep your scroll position steady while replies stream, and pair hosts with Instant 1-scan QR codes (for the still-unreleased iPhone and iPad app). [See all changes](CHANGELOG.md#021).

![Adari's window: a demo workspace in the sidebar with Claude Code, Codex and Antigravity CLI panes, and the Claude Code pane in Chat with its model, effort and mode chips](docs/images/adari-overview.png)

## How it works

Adari talks directly to your machines. You don't need an Adari account. Saved passwords and key passphrases stay on your Mac, encrypted with a key in your login Keychain. The signed download checks GitHub for updates, which you can turn off. Model and price updates have [their own switch](#model-and-price-updates).

- **The Halo v2 sidebar** groups panes by machine, project or status. See how long an agent has been working, pin a pane or snooze it until the next reply. Hold Cmd for the Cmd+1 through Cmd+9 jump hints.
- **Chat** shows replies, thinking and tool calls as they arrive. Send text and images, type `@` to find a file or use **Cite** to quote a reply. Type `/` for the agent's commands.
- **Question cards** let you answer a question or give permission in Chat. Cmd+Shift+Enter sends your draft or accepts a supported approval and moves to the next waiting agent.
- **Changes** follows edits on disk. Click the plus beside a line in a diff, write a comment and preview the review before sending it. Each pane keeps its own comments.

![Antigravity CLI asks in Chat to create hello.txt; after Yes, allow creation on its card, the card goes and the reply says the file has one line](docs/images/question-card.gif)

## Agents

Chat has full support for **Claude Code**, **Codex** and **Antigravity CLI**. In **New agent**, pick a machine, folder, agent, model and effort or level. Chips under the message box let you change the model, effort and mode while the agent runs. The lists depend on the agent and your sign-in. Adari uses its saved or bundled list when a live list isn't available.

To try several approaches on This Mac, turn on **Worktree fan-out** in Settings › Advanced. Choose **Fan out** in New agent to give each agent a separate Git worktree. Review the branches, choose which to keep and check the merge before applying it.

![New agent with Claude Code chosen and its Model list open: Fable, Opus, Sonnet and Haiku models](docs/images/new-agent-picker.png)

**Terminal** shows the pane itself, drawn by Ghostty. Press Cmd+F to find text in Chat or Terminal. A split shows up to four tiles. Cmd+Option+Enter focuses one tile in this window and brings the split back when you press it again.

![The Claude Code pane in the Terminal view, beside the sidebar, with its Chat and Claude Code tabs](docs/images/terminal-view.png)

<details>
<summary>Other agents: 14 with Early Chat, 7 in Terminal only</summary>

**Early Chat** reads sessions for these agents, including OpenCode V1 and V2 and Kilo Code CLI. It can miss things. Look for **Early** in Chat, New agent and Settings.

- Grok Build, Cursor Agent and OpenCode also have a Model menu while the agent runs.
- Pi, Oh My Pi, Kilo Code CLI, Gemini CLI (deprecated: Antigravity CLI is the agent for Google's models), Qwen Code, GitHub Copilot, Factory Droid, Kimi Code CLI, Hermes Agent, Mastra Code and Cline.

**Terminal only** agents open on their own tab, which is the real terminal. Their Chat tab says Chat doesn't read their sessions yet: Amp, Kiro CLI, Muse Code, Devin CLI, Qoder CLI, Letta Code and Maki.

</details>

## Usage and quotas

Open **Usage & Quotas** with Cmd+Shift+U. Usage Deck V3 shows accounts across your machines, when each limit resets and the last seven days of estimated API spend. The Runway bars compare how much you've used with how much of the window has passed. The menu bar shows which limit you're likely to reach first.

**New agent** shows what's left on the selected machine and suggests another agent when you're close to a limit. You choose whether to switch. For more than one account, open Settings › Usage › **Additional profiles & seats**. Quota readings depend on what each provider reports. Spend is an estimate from token counts and API prices. Your subscription bill can be different.

### Model and price updates

Adari includes [catalog/models.json](catalog/models.json) and [catalog/pricing.json](catalog/pricing.json). By default it checks these two files on GitHub at `raw.githubusercontent.com` 15 seconds after opening and every 30 minutes after that. This also applies to builds you make yourself. GitHub sees your IP address. When Adari has a file's ETag, it sends it with the request so GitHub can say the file hasn't changed. The request carries no account details, usage, prompts or code.

To turn off those checks, go to Settings › Advanced › Catalog updates and switch off **Refresh model & pricing catalog automatically**. **Refresh now** still works. Offline, Adari uses the last good copy or the bundled files.

## Install on the Mac

1. On a Mac with Apple silicon, download `Adari-<version>-arm64.dmg` from [Releases](../../releases). The Mac builds are signed with a Developer ID and notarized by Apple.
2. Open the DMG and drag Adari to Applications.
3. For **This Mac**, run Herdr locally. To work on another machine, choose **Add a machine**. Enter its address and user name, or pick a machine from **SSH Config** or **Tailscale**. Sign in with a password, a key or your SSH agent. For a jump host, enter **ProxyJump** and use your SSH agent for the hop.
4. Check the host key before trusting it. Adari saves the key and blocks a changed key until you check and accept it.

### Which connection to use

A remote Mac needs Remote Login turned on in System Settings › General › Sharing. A Linux server or VPS needs an SSH server you can reach. **Auto** tries Herdr first, then tmux if Herdr is absent, then Plain SSH. To see what is installed, edit the machine and choose **Check machine**.

| Connection | What you get |
| --- | --- |
| Herdr | Workspaces, tabs and panes on This Mac or over SSH. Adari reads the agent's session for Chat. |
| tmux | Sessions, windows and panes over SSH. Adari uses the running command and pane text to identify agents, so it can miss one. |
| Plain SSH | A login shell without a multiplexer. Start commands in the shell yourself. New agent and splits need Herdr or tmux. The shell depends on the connection. |

Cmd+K opens the Command Palette. Search for a pane or setting, or type `>ports` to see listening ports. When you open a remote pane's localhost link, Adari forwards the port over SSH. For example, a link to `localhost:3000` from a Linux pane opens the Linux server in your Mac's browser, even if a different server is using port 3000 on your Mac.

### Pairing and Usage sync

The Mac app can show a QR code for a compatible copy of Adari on iPhone or iPad (the iPhone and iPad app hasn't been released yet). You can choose **Instant 1-scan** QR pairing, which uses a 5-minute expiring bootstrap SSH key that rotates automatically to a permanent device key, or the key-free **Address-only** QR option, which includes machine addresses and user names while leaving out passwords and private keys. Multi-machine pairing can include This Mac alongside remote hosts. You can install Mosh on This Mac through Homebrew from the pairing window and include **Mosh Auto** for mobile terminals connecting to this Mac; the Mosh card is hidden when This Mac is unchecked. Chat stays on SSH. Scanning the SSH QR code alone does not enroll push notifications: **Settings > Machines** manages a separately provisioned phone configuration. Push watchers are off by default; opening **Settings > Machines** checks connected hosts for an existing phone configuration (including running a short status command over SSH on connected remote hosts, without starting a watcher or contacting any relay), and a watcher requires a saved phone configuration and an explicit **Start** before it runs or sends alerts.

Adari saves Usage profiles and each machine's own readings on that machine. They can include account labels, quotas and estimated spend. The mobile app reads them over SSH. If you set a custom quota feed, Adari also requests the URL you supply.

### Updates

The signed download updates itself from this repository's Releases. About 15 seconds after it opens, and then every 30 minutes, it asks GitHub whether a newer version is out. When one is, a **Download** button appears at the bottom of the sidebar. Nothing downloads or installs until you click it. When the download is done the button reads **Restart**, and Adari asks before it quits and opens the new version. Agents in Herdr or tmux keep running while Adari restarts.

To check only when you ask, turn off **Check for updates automatically** in Settings › General › Updates and use **Check for Updates…** in the Adari menu. A build you make yourself (below) is not signed, so it does not update itself. The [model and price checks](#model-and-price-updates) have a separate switch in Advanced.

## Build from source

The Mac app is in `desktop/`. Use Node.js 22.18 or newer for the build and the catalog tests. There is more in [desktop/README.md](desktop/README.md).

```bash
cd desktop
npm ci --ignore-scripts   # nothing native is built
npm run ensure:electron   # fetches the Electron binary for npm start
npm start                 # run in development
npm run dist:mac          # an unsigned DMG and zip in desktop/release/ (no updates)
```

`npm test`, `npm run typecheck` and `npm run lint` run the checks.

<details>
<summary>Repository layout</summary>

```
desktop/      the Mac app (Electron, TypeScript, React)
catalog/      the bundled model list, context windows and API prices
App/          the fonts the Mac app bundles, with their licences
Sources/      the connection script and the Swift source used to check spend calculations
scripts/      catalog and connection scripts, and the fake Herdr used in tests
Tests/        recorded screens and fixtures that the Mac app's tests compare against
docs/images/  the pictures on this page
```

Shared files keep their original paths so the Mac app can build and run its tests here.

</details>

## What leaves your device

Adari has no analytics, tracking, crash reporting, or accounts. Chat and Terminal connect straight to your machines: This Mac directly, the others over SSH with host keys checked. Adari sends your messages, agents' replies, and code only to your machines, while your agents still talk to their providers as they do without Adari. Outside those direct Chat and Terminal connections, network requests are limited to the optional features listed below: updates, the model catalog, custom feeds, and the opt-in push relay.

- **Signed Mac app updates:** Only the signed Mac app asks GitHub for a newer version, 15 seconds after it opens, then every 30 minutes, while "Check for updates automatically" is on (see [Updates](#updates)). GitHub sees your IP address and language setting. The check carries no identifier of you or your Mac. A download can show your current version. Settings › General › Updates › "Check for updates automatically" turns timed checks off. Checking by hand still works.
- **Model and pricing catalog updates:** Separate from app updates, the Mac app (including unsigned builds you make yourself) checks GitHub (`adari-app/adari`) for static model and pricing JSON 15 seconds after it opens, then every 30 minutes, using ETag caching while "Refresh model & pricing catalog automatically" is on (see [Model and price updates](#model-and-price-updates)). GitHub sees your IP address. The request carries no account details, identifier, usage, prompts or code, and downloads no executable code. Turn timed checks off in Settings › Advanced › Catalog updates; **Refresh now** still works on demand.
- **Optional custom quota feeds:** If you configure a custom quota feed URL in Usage settings, Adari also requests the URL you supply (see [Pairing and Usage sync](#pairing-and-usage-sync)).
- **Opt-in mobile push watcher:** Off by default. Scanning the SSH QR code alone does not enroll push notifications; Settings > Machines manages a separately provisioned phone configuration. Opening Settings > Machines checks connected hosts for an existing phone configuration, including running a short status command over SSH on connected remote hosts (no watcher is started and no relay is contacted). A watcher requires a saved phone configuration and an explicit Start before it runs or sends alerts. When enabled, registration sends your APNs device token and environment to the relay. For each alert, the relay sees the alert type, timing, and routing identifiers (machine, workspace, pane, and terminal IDs, plus an instance tag and sometimes a sequence number), while alert details such as the agent name stay encrypted end to end and no plaintext chat or code is sent.
- **"Report a problem" and "Send feedback"** open a filled-in GitHub issue outside Adari. It holds versions, build type and chip or device class. A problem report adds any diagnostic counts and records, with times and timings. It holds no message, reply or code. It reaches GitHub when the page opens. It is posted and public only if you submit it.
- **Links** open in your browser, or on the iPhone and iPad in the app that owns them. Neither app loads pictures, fonts or scripts from websites.
- **The Mac app's web engine** has Reporting API and Network Error Logging off.
- **The iPhone and iPad app** has no app update check and, in this version, sends no notifications. For model and pricing catalog updates, it reads the cached catalog from a paired Mac over SSH first, and falls back to GitHub ETag requests only if no paired Mac provides a fresh copy while automatic refresh is on (or when you tap **Refresh now**).

## Security

Please report security problems privately, through GitHub's private vulnerability reporting, as described in [SECURITY.md](SECURITY.md). Do not open a public issue.

## Licence and credits

Adari is an independent project. It is not made or endorsed by Herdr, Inc., Google, Anthropic or OpenAI.

Adari is licensed under the [Apache License 2.0](LICENSE). Copyright 2026 Elysium Technologies. It began as a fork of [Herdrup](https://github.com/themartianapp/herdrup), an Apache-2.0 iOS client for Herdr; [NOTICE](NOTICE) lists what came from it. The Mac app's terminal is Ghostty's terminal core through ghostty-web. Third-party licences are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) (the iPhone and iPad app's source) and [desktop/THIRD_PARTY_NOTICES.md](desktop/THIRD_PARTY_NOTICES.md) (the Mac app). Keep these notices when you redistribute Adari.
