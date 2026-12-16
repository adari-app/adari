import Foundation

/// Prompt texts as `pane.read` (`source: recent`, `format: text`,
/// `strip_ansi: true`) returns them. Built from the v2 design's examples
/// (design/v2/tools/data.py) and the agents' documented prompt shapes; no
/// live agent was read. Older agent versions draw these; today's agents,
/// read live, are `CompanionLiveFixtures`.
enum CompanionPromptFixtures {
    /// Claude Code's edit permission, in its box (design `pairing-helper`).
    static let claudeEdit = """
    ● Bash(swift test --filter PairingTests)
      ⎿  Executed 14 tests, 0 failures (2.31 s)
    ● Update Tests/HelperTests/PairingTests.swift
          88 +func testExpiredTokenIsRejected() {
          89 +  let clock = TestClock()
          90 +  let token = issuer.issue(at: clock.now)
          91 +  clock.advance(by: .minutes(6))
          92 +  XCTAssertThrowsError(try verify(token))
          93 +}

    ╭──────────────────────────────────────────────────────╮
    │ Edit Tests/HelperTests/PairingTests.swift?            │
    │                                                       │
    │ ❯ 1. Yes                                              │
    │   2. Yes, allow all edits this session                │
    │   3. No, tell the agent what to change                │
    ╰──────────────────────────────────────────────────────╯
    """

    /// Claude Code's command permission, without a box, with its footer.
    static let claudeBash = """
    ● I'll push the branch now.

     Bash command

       git push origin fix/relay-timeout
       Push the fix branch to origin

     Do you want to proceed?
     ❯ 1. Yes
       2. Yes, and don't ask again for git push commands in /Users/fixture/code/aurora-web
       3. No, and tell Claude what to do differently (esc)

     Esc to cancel
    """

    /// Codex's approval menu: › marks the choice, shortcuts in parentheses.
    static let codexCommand = """
    • Running the Quartz tests before the copy change lands.

    Would you like to run the following command?

      $ xcodebuild test -scheme Quartz -destination 'platform=iOS Simulator'

    › 1. Yes, proceed (y)
      2. Yes, and don't ask again for this command (a)
      3. No, and tell Codex what to do differently (esc)

      Press enter to confirm or esc to cancel
    """

    /// Grok's confirmation menu.
    static let grokMenu = """
    ⏺ Write docs/plans/sweep-2026-10-16.md
      + ## Sweep
      + - 3 issues closed
      - (empty)

    Do you want to proceed with this operation?
    ❯ 1. Yes
      2. Yes, and don't ask again this session
      3. No
      4. No, with feedback
    """

    /// A `[y/N]` line prompt (design `paywall-copy`): Return means No.
    static let codexYesNo = """
    $ xcodebuild test -scheme Quartz -destination 'platform=iOS Simulator'
    Allow command? [y/N]
    """

    /// A `[Y/n]` line prompt with the default on Yes.
    static let defaultYes = """
    $ git push origin fix/relay-timeout
    Push fix/relay-timeout to origin? [Y/n]
    """

    /// The bracket on its own line.
    static let bracketAlone = """
    Overwrite App/Resources/en.lproj/Localizable.strings?
    [y/N]
    """

    /// An agent at work: nothing to answer.
    static let working = """
    ● Bash(swift test --filter HelperTests)
      ✓ testIssuesTokenWith256Bits (0.004 s)
      ✓ testTokenRoundTrips (0.002 s)
    ✻ Running tests… (1m 12s · esc to interrupt)

    ›
    """

    /// A list that only looks like a menu: output follows it.
    static let staleList = """
    Plan:
    1. Read the pairing code
    2. Add the expiry test
    3. Run the suite
    ● Read Sources/Helper/Pairing.swift (212 lines)
    """

    // MARK: the agents' own text fields

    /// Claude Code once "No, tell the agent what to change" went: the edit
    /// rejected and its boxed field, empty, with its hint under it.
    static let claudeInput = """
    ⏺ Update(Tests/HelperTests/PairingTests.swift)
      ⎿  User rejected update to Tests/HelperTests/PairingTests.swift
      ⎿  Interrupted · What should Claude do instead?

    ╭──────────────────────────────────────────────────────────────────╮
    │ >                                                                │
    ╰──────────────────────────────────────────────────────────────────╯
      ? for shortcuts
    """

    /// Claude Code's field drawn between two rules (no box).
    static let claudeInputRuled = """
    ● Bash(git push origin fix/relay-timeout)
      ⎿  Interrupted · What should Claude do instead?

    ────────────────────────────────────────────────────────────────────
    >\u{0020}
    ────────────────────────────────────────────────────────────────────
      ? for shortcuts
    """

    /// Codex once "No, and tell Codex what to do differently" went: the
    /// request cancelled and its bare › field.
    static let codexInput = """
    ■ Request cancelled. Tell Codex what to do differently.

    ›\u{0020}
    """

    /// Grok once "No, with feedback" went: its boxed ❯ field.
    static let grokInput = """
    ⏺ Write docs/plans/sweep-2026-10-16.md
      ⎿ Rejected: No, with feedback

    ╭────────────────────────────────────────────────────────╮
    │ ❯                                                      │
    ╰────────────────────────────────────────────────────────╯
    """

    /// Claude's field with text in it: not empty, so not proved open for
    /// this app's text.
    static let claudeInputTyped = claudeInput.replacingOccurrences(
        of: "│ >                                                                │",
        with: "│ > Use TestClock                                                  │")

    /// Claude's field still drawing: no bottom edge yet.
    static let claudeInputPartial = """
    ⏺ Update(Tests/HelperTests/PairingTests.swift)
      ⎿  Interrupted · What should Claude do instead?

    ╭──────────────────────────────────────────────────────────────────╮
    │ >                                                                │
    """

    /// An approval no recorded shape matches.
    static let unsupportedApproval = "A custom approval? Type CONFIRM or CANCEL"
}
