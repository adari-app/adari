// Chat's box while the card shows the agent's question
// (the Swift app's CompanionChatAnswer): with a "No, tell…" option, the box's
// text and Send answer with it ("Tell Claude what to do instead (answers 3)");
// without one, the box says the agent is waiting on the question above, and a
// Send keeps the draft with that note. A question no reader knows is answered
// in its card in Chat: the note says so. While an answer to Antigravity CLI's
// questions goes, went or is in doubt, the note says that.

import { agentName, sendAnswers, tellPlaceholder, waitingPlaceholder } from "./card";
import { readingMatch, type PromptMatch, type PromptOption, type PromptReading } from "./matcher";
import { screenTexts } from "./screen-keys";
import { answerTexts } from "./view";

export interface BoxAnswer {
  readonly placeholder: string;
  /** The question on the card, when it was matched. */
  readonly match: PromptMatch | null;
  /** The option the box's text answers with. */
  readonly tell: PromptOption | null;
  /** Why a Send of `text` (with `chips` attachments) does not go; null when it answers with `tell`. */
  refusal(text: string, chips: number): string | null;
}

const agyAskBoxTexts = {
  hasAnswers: (name: string) => `${name} has your answers`,
  sent: (name: string) => `Not sent: ${name} has your answers and has not moved on yet. The text is kept.`,
  unsure: (name: string) => `Not sent: check in the Terminal that ${name} took your answers. The text is kept.`,
} as const;

export function boxAnswer(input: {
  /** Chat's card shows (Herdr says the agent waits on the user). */
  readonly asking: boolean;
  readonly reading: PromptReading | null;
  readonly kind: string | null | undefined;
  /** An answer is under way, or went and the screen has not moved on. */
  readonly busy: boolean;
  /** How the answer to Antigravity CLI's questions stands (agy-ask-cards.ts `answerState`); null or absent: none went. */
  readonly ask?: "sending" | "sent" | "unsure" | null;
}): BoxAnswer | null {
  if (!input.asking) return null;
  const match = input.reading === null ? null : readingMatch(input.reading);
  const tell = match?.options.find((option) => option.opensComposer) ?? null;
  const name = agentName(input.kind);
  return {
    placeholder: input.ask === "sent" ? agyAskBoxTexts.hasAnswers(name) : tell === null ? waitingPlaceholder(input.kind) : tellPlaceholder(input.kind, tell),
    match,
    tell,
    refusal(text: string, chips: number): string | null {
      if (match?.kind === "agySurvey") return answerTexts.surveyFeedback;
      if (input.ask === "sending") return `${answerTexts.busy}. The text is kept.`;
      if (input.ask === "sent") return agyAskBoxTexts.sent(name);
      if (input.ask === "unsure") return agyAskBoxTexts.unsure(name);
      if (input.reading?.type === "unmatched") return screenTexts.box(input.kind);
      if (match === null || tell === null) return answerTexts.waiting(name);
      if (input.busy) return `${answerTexts.busy}. The text is kept.`;
      if (chips > 0) return `Not sent: pictures and files cannot go with “${tell.label}”. The text is kept.`;
      return sendAnswers(tell, false, text.trim() !== "") === null ? answerTexts.emptyText : null;
    },
  };
}
