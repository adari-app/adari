// The Help menu's Report a Problem… and Send Feedback…, and Settings › About's
// same two (through the bridge's openFeedback, which carries only which one):
// the new issue's address built from this build's four details
// (src/shared/feedback.ts), checked to be a new issue of the update feed's
// repository and nothing else, then opened the way a link in Chat is (main.ts:
// the default browser, which comes forward; Adari's window is not touched; a
// capture run only says which). Nothing is sent, nothing is kept. Report a
// Problem carries the answers not sent because the question changed
// (PromptService.refusals), as counts and fixed words only.

import { isSafeExternalUrl } from "../shared/external-url";
import { chipFamily, feedbackIssueUrl, isFeedbackIssueUrl, type FeedbackDetails, type FeedbackKind, type FeedbackRepo, type FeedbackSpeed } from "../shared/feedback";
import type { PromptRefusal } from "../shared/prompt/refusals";
import { SpeedLog, speedCopyText, speedLogLine, type SpeedRecord, type SpeedWhat } from "../shared/speed-record";
import { UPDATE_GITHUB_FEED } from "./updates";

/** Every kind's kept records. */
export interface SpeedLogs {
  readonly starts: SpeedLog;
  readonly pictures: SpeedLog;
  readonly connects: SpeedLog;
  readonly opens: SpeedLog;
  readonly sends: SpeedLog;
  readonly terminals: SpeedLog;
  record(record: SpeedRecord): void;
  /** What Report a Problem carries. */
  feedback(): FeedbackSpeed;
  /** Every kept record, kind by kind. */
  all(): SpeedRecord[];
}

/**
 * The timings of New agent, picture messages, connections, Chat opens, message sends and Terminals, the last 20 of
 * each, kept in memory only; each logged once as its line through `log` (`new-agent: …`, `picture-send: …`,
 * `connect: …`, `chat-open: …`, `chat-send: …`, `terminal-open: …`).
 */
export function speedLogs(log: (line: string) => void): SpeedLogs {
  const logs: Record<SpeedWhat, SpeedLog> = {
    start: new SpeedLog(),
    picture: new SpeedLog(),
    connect: new SpeedLog(),
    open: new SpeedLog(),
    send: new SpeedLog(),
    terminal: new SpeedLog(),
  };
  return {
    starts: logs.start,
    pictures: logs.picture,
    connects: logs.connect,
    opens: logs.open,
    sends: logs.send,
    terminals: logs.terminal,
    record: (record) => {
      logs[record.what].record(record);
      log(speedLogLine(record));
    },
    feedback: () => ({
      start: logs.start.list(),
      picture: logs.picture.list(),
      connect: logs.connect.list(),
      open: logs.open.list(),
      send: logs.send.list(),
      terminal: logs.terminal.list(),
    }),
    all: () => Object.values(logs).flatMap((kept) => kept.list()),
  };
}

/** The update feed's repository: the one place its owner and name are written. */
export const feedbackRepo: FeedbackRepo = { owner: UPDATE_GITHUB_FEED.owner, repo: UPDATE_GITHUB_FEED.repo };

/** What the details are read from (Electron's app and process, in main.ts). */
export interface FeedbackFacts {
  readonly version: string;
  /** Packaged and made to be signed with a Developer ID (main.ts signedBuild). */
  readonly packaged: boolean;
  readonly signed: boolean;
  readonly platform: NodeJS.Platform;
  /** process.getSystemVersion(): the macOS version on the Mac. */
  readonly systemVersion: string;
  readonly arch: string;
  /** app.runningUnderARM64Translation: an Intel build on Apple silicon. */
  readonly translated: boolean;
}

export function feedbackDetails(facts: FeedbackFacts): FeedbackDetails {
  return {
    version: facts.version,
    signedRelease: facts.packaged && facts.signed,
    macOS: facts.platform === "darwin" ? facts.systemVersion : `none (${facts.platform})`,
    chip: chipFamily(facts.arch, facts.translated),
  };
}

/** Opens the new issue through `open` (main's link opener); false, and nothing opened, if the address is not one. */
export function openFeedbackIssue(
  kind: FeedbackKind,
  details: FeedbackDetails,
  open: (url: string) => void,
  refusals: readonly PromptRefusal[] = [],
  speed: FeedbackSpeed = { start: [], picture: [] },
): boolean {
  const url = feedbackIssueUrl(kind, details, feedbackRepo, refusals, speed);
  if (!isSafeExternalUrl(url) || !isFeedbackIssueUrl(url, feedbackRepo)) return false;
  open(url);
  return true;
}

/**
 * Settings' Copy speed timings: every kept record as its line, oldest first, under one header line (this build, the
 * macOS version, Mac and its chip family: Report a Problem's details), handed to `copy` (the clipboard); how many
 * records. With none, nothing is copied (0). Nothing is opened or sent.
 */
export function copySpeedTimings(details: FeedbackDetails, records: readonly SpeedRecord[], copy: (text: string) => void): number {
  const text = speedCopyText(
    {
      version: details.version,
      build: details.signedRelease ? "signed release" : "development build",
      system: `macOS ${details.macOS}`,
      device: `Mac (${details.chip})`,
    },
    records,
  );
  if (text === null) return 0;
  copy(text);
  return records.length;
}
