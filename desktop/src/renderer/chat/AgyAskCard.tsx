// Antigravity CLI's questions (its `ask_question` tool) as one card in Chat, as the iPhone app draws them
// (App/CompanionAgyAskCard.swift): a question a page with every option in full, tick boxes where several may be picked,
// and after several questions a page with the picks and one Submit. One question with one choice is sent by the click on
// its option. An own answer is written in the Terminal.

import { useLayoutEffect, useRef } from "react";

import { agyAskFlowLine, agyAskHasReview, agyAskPickSends, type AgyAskForm, type AgyAskPage } from "../../shared/prompt/agy-ask";
import { agentName } from "../../shared/prompt/card";
import { agyKind } from "../../shared/prompt/matcher";
import { TerminalIcon } from "../icons";
import { canSubmit, isAnswered, isPicked, type AskCardView, type AskPicks } from "./agy-ask-cards";
import { holdMs } from "./screen-card-store";

/** "1 of 3 · Pick one or more". */
export function askPlace(page: AgyAskPage, total: number): string {
  const pick = page.isMulti ? "Pick one or more" : "Pick one";
  return total > 1 ? `${page.number} of ${total} · ${pick}` : pick;
}

/** The titles picked on `page`, one a row. */
export function askPicked(page: AgyAskPage, picks: AskPicks): string {
  const titles = page.options.filter((option) => isPicked(picks, page, option.number)).map((option) => option.title);
  return titles.length === 0 ? "Not answered yet" : titles.join("\n");
}

function Header({ onShowTerminal }: { readonly onShowTerminal: () => void }) {
  const agent = agentName(agyKind);
  return (
    <div className="nc-h">
      <span className="dot" />
      <span className="nc-t">{`${agent} asks`}</span>
      <button type="button" className="ib nc-screen" title={`Answer in ${agent}`} aria-label={`Answer in ${agent}`} onClick={onShowTerminal}>
        <TerminalIcon size={14} />
      </button>
    </div>
  );
}

interface QuestionProps {
  readonly page: AgyAskPage;
  readonly total: number;
  readonly picks: AskPicks;
  readonly disabled: boolean;
  /** The picked option is on its way to the CLI. */
  readonly sending: boolean;
  /** What a pick does, for VoiceOver on the options; null where nothing is to say. */
  readonly flow: string | null;
  readonly onPick: (option: number) => void;
}

function Question({ page, total, picks, disabled, sending, flow, onPick }: QuestionProps) {
  return (
    <>
      <div className="nc-progress">{askPlace(page, total)}</div>
      <div className="nc-q">{page.question}</div>
      <div className="nc-opts" role={page.isMulti ? "group" : "radiogroup"} aria-label={page.question} aria-description={flow ?? undefined}>
        {page.options.map((option) => {
          const picked = isPicked(picks, page, option.number);
          return (
            <button
              key={option.number}
              type="button"
              className={picked ? "nc-opt on" : "nc-opt"}
              role={page.isMulti ? "checkbox" : "radio"}
              aria-checked={picked}
              data-ask-option={option.number}
              disabled={disabled}
              onClick={() => onPick(option.number)}
            >
              <span className={page.isMulti ? "k aa-box" : "k aa-dot"} aria-hidden="true" />
              <span className="l wrap">{option.title}</span>
              {picked && sending ? <span className="spin" role="status" aria-label="Submitting…" /> : null}
              {option.detail === null ? null : <span className="d">{option.detail}</span>}
            </button>
          );
        })}
      </div>
    </>
  );
}

/** Every question with what was picked, each a press away from its page. */
function Review({ form, picks, disabled, onTurn }: { readonly form: AgyAskForm; readonly picks: AskPicks; readonly disabled: boolean; readonly onTurn: (page: number) => void }) {
  return (
    <>
      <div className="nc-progress">Your answers</div>
      <div className="aa-review">
        {form.pages.map((page, index) => (
          <button key={page.number} type="button" className="aa-picked" data-ask-picked={page.number} title="Show this question" disabled={disabled} onClick={() => onTurn(index)}>
            <span className="aa-asked">{`${page.number}. ${page.question}`}</span>
            <span className={isAnswered(picks, page) ? "aa-answer" : "aa-answer none"}>{askPicked(page, picks)}</span>
          </button>
        ))}
      </div>
    </>
  );
}

export interface AgyAskCardProps {
  readonly view: AskCardView;
  readonly note: string | null;
  /** The machine answers: an answer can go. */
  readonly connected: boolean;
  readonly onPick: (page: AgyAskPage, option: number) => void;
  readonly onTurn: (page: number) => void;
  readonly onSubmit: () => void;
  readonly onShowTerminal: () => void;
}

export function AgyAskCard({ view, note, connected, onPick, onTurn, onSubmit, onShowTerminal }: AgyAskCardProps) {
  const { form, picks, page: at, state } = view;
  const page = form.pages[at];
  const sending = state === "sending";
  const locked = state !== "asking";
  // Back and Next still show the pages when the last key is in doubt; nothing on them changes any more.
  const still = sending || state === "sent";
  const pickSends = agyAskPickSends(form);
  const flow = locked ? null : agyAskFlowLine(form);
  // A click this soon after another question (or the same one again) came up was aimed at what stood there before.
  const now = JSON.stringify([form.pages, at, state]);
  const shown = useRef({ now: "", since: 0 });
  useLayoutEffect(() => {
    if (shown.current.now !== now) shown.current = { now, since: Date.now() };
  });
  const aimed = (act: () => void): void => {
    if (Date.now() - shown.current.since >= holdMs) act();
  };
  return (
    <div className="ncard agy-ask" data-needs-card="agyQuestions" data-ask-state={state} tabIndex={-1}>
      <Header onShowTerminal={onShowTerminal} />
      {page === undefined ? (
        <Review form={form} picks={picks} disabled={still} onTurn={(index) => aimed(() => onTurn(index))} />
      ) : (
        // Drawn anew for each question: a Return held down on an option does not pick the next one's.
        <Question
          key={page.number}
          page={page}
          total={form.total}
          picks={picks}
          disabled={locked || (pickSends && !connected)}
          sending={sending && pickSends}
          flow={flow}
          onPick={(option) => aimed(() => onPick(page, option))}
        />
      )}
      {note === null ? null : (
        <div className="nc-note" role="status">
          {note}
        </div>
      )}
      {state === "sent" ? (
        <div className="nc-sent" role="status" data-sent="your answers">
          Sent your answers
        </div>
      ) : (
        <>
          {pickSends ? null : (
            <div className="aa-foot">
              {at > 0 ? (
                <button type="button" className="btn sm" data-ask="back" disabled={sending} onClick={() => onTurn(at - 1)}>
                  Back
                </button>
              ) : null}
              <span className="aa-gap" />
              {sending ? <span className="spin" /> : null}
              {page !== undefined && agyAskHasReview(form) ? (
                // One choice goes on by itself: Next only to leave one gone back to.
                page.isMulti || isAnswered(picks, page) ? (
                  <button type="button" className={isAnswered(picks, page) ? "btn sm pri" : "btn sm"} data-ask="next" disabled={sending} onClick={() => onTurn(at + 1)}>
                    Next
                  </button>
                ) : null
              ) : state === "unsure" ? null : (
                <button type="button" className="btn sm pri" data-ask="submit" disabled={sending || !connected || !canSubmit(form, picks)} onClick={() => aimed(onSubmit)}>
                  {sending ? "Submitting…" : "Submit"}
                </button>
              )}
            </div>
          )}
          {flow === null ? null : <div className="nc-flow">{flow}</div>}
          <div className="nc-foot">
            <button type="button" className="btn sm nc-term" disabled={sending} onClick={onShowTerminal}>
              {note === null ? "Write your own answer in the Terminal" : "Answer in Terminal"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** The dialog is gone, and why the answer stopped is still to be read. */
export function AgyAskNote({ note, onShowTerminal, onClose }: { readonly note: string; readonly onShowTerminal: () => void; readonly onClose: () => void }) {
  return (
    <div className="ncard agy-ask" data-needs-card="agyQuestionsNote" tabIndex={-1}>
      <Header onShowTerminal={onShowTerminal} />
      <div className="nc-note" role="status">
        {note}
      </div>
      <div className="nc-foot">
        <button type="button" className="btn sm nc-term" onClick={onShowTerminal}>
          Show the terminal
        </button>
        <button type="button" className="btn sm" data-ask="close" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
