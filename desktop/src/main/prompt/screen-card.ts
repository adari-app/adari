// The main process half of the card for a question no reader knows
// (src/shared/prompt/screen-keys.ts): the card's own reads of its pane, and
// its clicks, each one fresh read, one comparison and at most one key.
//
// - Only a pane whose reading the needs-you card shows as unmatched is read or
//   typed into, bound as an answer is: the block, agent and connection the page
//   saw, by a snapshot made for the click (PromptService.takesScreenKeys).
// - Reads take the pane's turn at the gate all its readers share, 200 lines.
// - One answer or key per pane at a time (PromptService.alone).
// - While the window is minimized or hidden, or a whole-window screen is over
//   Chat, nothing is read, and a click that waits for its read is dropped; so
//   it is when its card goes away.

import type { PaneInputs } from "../pane-inputs";
import type { PaneReadGate } from "../../shared/chat/live-reader";
import { promptTallReadLines } from "../../shared/prompt/matcher";
import { readScreenQuestion } from "../../shared/prompt/screen-question";
import { pressScreenKey, type ScreenCardPane, type ScreenPressRequest, type ScreenPressResult, type ScreenReadResult } from "../../shared/prompt/screen-keys";
import type { PromptHosts, PromptService } from "./prompts";

interface Press {
  readonly visit: string;
  dropped: boolean;
}

export class ScreenCardService {
  private readonly presses = new Set<Press>();
  /** The window is minimized or hidden. */
  private paused = false;
  /** Settings or another whole-window screen is over Chat. */
  private covered = false;

  constructor(
    private readonly hosts: Pick<PromptHosts, "backend" | "connection" | "connectionIdentity" | "fresh" | "refresh">,
    private readonly prompts: Pick<PromptService, "showsUnknownQuestion" | "knowsScreen" | "look" | "takesScreenKeys" | "alone" | "isAnswering">,
    /** The panes with a read out: a pane is never read twice at once. */
    private readonly gate: PaneReadGate,
    /** Each pane's Terminal input on this machine; a key of the card counts as one. */
    private readonly inputs: PaneInputs,
    /** The pane shows its agent's start screen: that card has no keys. */
    private readonly startScreen: (hostId: string, paneId: string) => boolean = () => false,
  ) {}

  /** The window went out of sight (minimized, hidden), or came back. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) this.dropAll();
  }

  /** A whole-window screen went over Chat, or off it. */
  setCovered(covered: boolean): void {
    this.covered = covered;
    if (covered) this.dropAll();
  }

  private get outOfSight(): boolean {
    return this.paused || this.covered;
  }

  /** The page is another one now (a reload): nothing of the last one goes on. */
  pageGone(): void {
    this.covered = false;
    this.dropAll();
  }

  /** The card went away: none of its clicks sends a key any more. */
  drop(visit: string): void {
    for (const press of this.presses) if (press.visit === visit) press.dropped = true;
  }

  dropAll(): void {
    for (const press of this.presses) press.dropped = true;
  }

  /** The card's own read, while it is on screen. */
  async read(pane: ScreenCardPane): Promise<ScreenReadResult> {
    if (this.outOfSight || !this.prompts.showsUnknownQuestion(pane)) return { type: "paused" };
    const text = await this.unknownScreen(pane);
    if (text === null) return { type: "unread" };
    if (!this.prompts.showsUnknownQuestion(pane)) return { type: "paused" };
    const keys = readScreenQuestion(text, pane.binding.kind).asks && !this.prompts.isAnswering(pane.hostId, pane.paneId) && this.allows(pane, text);
    return { type: "read", text, keys };
  }

  /** One click. */
  async press(request: ScreenPressRequest): Promise<ScreenPressResult> {
    if (this.outOfSight) return { type: "dropped" };
    const press: Press = { visit: request.visit, dropped: false };
    this.presses.add(press);
    try {
      return (await this.prompts.alone(request.hostId, request.paneId, () => this.pressNow(request, press))) ?? { type: "busy" };
    } finally {
      this.presses.delete(press);
    }
  }

  private async pressNow(request: ScreenPressRequest, press: Press): Promise<ScreenPressResult> {
    const { hostId, paneId } = request;
    const calls = this.hosts.backend(hostId)?.promptIO?.();
    if (calls === undefined) return { type: "unread" };
    const typed = this.inputs.generation(hostId, paneId);
    const result = await pressScreenKey(
      {
        // Herdr's own word on the pane first (its agent and status now), then the screen.
        read: async () => ((await this.hosts.fresh(hostId)) && !press.dropped ? this.unknownScreen(request) : null),
        dropped: () => press.dropped,
        allows: (text) => this.allows(request, text),
        untouched: () => this.inputs.generation(hostId, paneId) === typed,
        send: (key) => {
          // A chip pick under way in the pane stops at this, as at typing in its Terminal.
          this.inputs.bump(hostId, paneId);
          return calls.paneSendKeys(paneId, [key]);
        },
      },
      request.press,
      request,
      request.binding.kind,
    );
    if (result.type === "sent" || result.type === "unconfirmed") void this.hosts.refresh(hostId);
    return result;
  }

  private allows(pane: ScreenCardPane, text: string): boolean {
    return !this.startScreen(pane.hostId, pane.paneId) && this.prompts.takesScreenKeys(pane, text);
  }

  /**
   * The pane's last rows for this card. When a reader knows the question they show, main's watch reads the pane at once
   * and that question's own card takes this one's place. The watch reads fewer rows: while it still knows no question
   * there, this card stays, on a read made after the watch's.
   */
  private async unknownScreen(pane: ScreenCardPane): Promise<string | null> {
    const text = await this.screen(pane);
    if (text === null || !this.prompts.showsUnknownQuestion(pane) || !this.prompts.knowsScreen(pane, text)) return text;
    await this.prompts.look(pane);
    return this.prompts.showsUnknownQuestion(pane) ? this.screen(pane) : text;
  }

  /** The pane's last rows, in the read's turn and on one connection throughout; null otherwise. */
  private async screen({ hostId, paneId }: ScreenCardPane): Promise<string | null> {
    const calls = this.hosts.backend(hostId)?.promptIO?.();
    const before = this.hosts.connectionIdentity(hostId);
    const connection = this.hosts.connection(hostId);
    if (calls === undefined || before === null || connection === null) return null;
    let text: string;
    try {
      text = await this.gate.reading(`${hostId}\u0000${paneId}`, () => calls.paneRead(paneId, promptTallReadLines));
    } catch {
      return null;
    }
    const after = this.hosts.connectionIdentity(hostId);
    return after !== null && after.incarnation === before.incarnation && after.epoch === before.epoch && this.hosts.connection(hostId) === connection ? text : null;
  }
}
