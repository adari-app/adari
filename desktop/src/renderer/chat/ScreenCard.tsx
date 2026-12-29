// The body of the needs-you card for a question no reader of this app knows:
// the question's screen as the CLI draws it, and a button for each option in
// view and each key the screen itself names (screen-question.ts). It follows
// the live screen while it is on screen. The twin of App/CompanionScreenCard.swift.
//
// None of its buttons is filled or picked, and the card has no keyboard
// shortcut: this app knows no default here, and one of them may be a lasting
// "always allow", which its button says. A click is the answer. What it checks
// before its key goes: screen-keys.ts.

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";

import type { HerdrDesktopBridge, HostView } from "../../shared/ipc-contract";
import type { SidebarRow } from "../../shared/sidebar-model";
import { stopBindingOf } from "../../shared/agent-stop";
import { agentName } from "../../shared/prompt/card";
import {
  pressesOf,
  pressLabel,
  pressLasts,
  pressName,
  pressOfKey,
  pressOfOption,
  samePress,
  screenTexts,
  type ScreenCardPane,
  type ScreenPress,
} from "../../shared/prompt/screen-keys";
import { reachLine } from "../../shared/prompt/screen-question";
import type { PanePrompt } from "../../shared/prompt/view";
import { cells } from "../../shared/prompt/words";
import { cardMark, cardRows, ScreenCardModel, type ScreenCardState } from "./screen-card-store";

/** Another pane, agent, session, question or connection: another card, and no click of the last one goes on. */
export function screenCardId(host: HostView, row: Pick<SidebarRow, "paneID" | "kind">, prompt: PanePrompt): string {
  const { terminalID, kind, session } = stopBindingOf(host, row.paneID, agentName(row.kind));
  return JSON.stringify([host.id, row.paneID, prompt.incarnation, prompt.connection, prompt.epoch, prompt.episode, terminalID, kind, session]);
}

/** Tells whether `element` is on screen (scrolled into view, its tab shown, its window in sight), until the returned stop. */
export function followSight(element: Element | null, onScreen: (shown: boolean) => void, onWindowSight?: HerdrDesktopBridge["onWindowSight"]): () => void {
  let inView = false;
  let windowShown = true;
  const tell = (): void => onScreen(inView && windowShown);
  const stopWindow = onWindowSight?.((shown) => {
    windowShown = shown;
    tell();
  });
  let observer: IntersectionObserver | null = null;
  if (element === null || typeof IntersectionObserver === "undefined") {
    inView = true;
    tell();
  } else {
    observer = new IntersectionObserver((entries) => {
      const last = entries.at(-1);
      if (last === undefined) return;
      inView = last.isIntersecting;
      tell();
    });
    observer.observe(element);
  }
  return () => {
    stopWindow?.();
    observer?.disconnect();
    onScreen(false);
  };
}

export interface ScreenCardProps {
  readonly host: HostView;
  readonly row: SidebarRow;
  readonly prompt: PanePrompt;
  /** The reading's own last rows, until the card's first read is back. */
  readonly lines: readonly string[];
  /** Something is over the pane's tile: the card is out of sight. */
  readonly covered: boolean;
  readonly onShowTerminal: () => void;
}

/** Give it `key={screenCardId(...)}`: it is one card for one question. */
export function ScreenCard({ host, row, prompt, lines, covered, onShowTerminal }: ScreenCardProps) {
  const bridge = window.herdrDesktop;
  const pane: ScreenCardPane = { hostId: host.id, paneId: row.paneID, episode: prompt.episode, binding: stopBindingOf(host, row.paneID, agentName(row.kind)) };
  const [model] = useState(() => new ScreenCardModel(bridge, pane));
  const state = useSyncExternalStore(model.subscribe, model.state, model.state);
  const root = useRef<HTMLDivElement>(null);
  const live = bridge.readScreenCard !== undefined && bridge.pressScreenKey !== undefined;
  useEffect(() => model.setPane(pane));
  // Before the paint: no click goes on once something covers its tile.
  useLayoutEffect(() => (live && !covered ? followSight(root.current, (shown) => model.setOnScreen(shown), bridge.onWindowSight) : undefined), [model, live, covered, bridge]);
  return (
    <div className="sc" ref={root}>
      <ScreenCardView
        state={state}
        lines={lines}
        live={live}
        connected={host.state === "connected"}
        onClick={(press) => model.click(press)}
        onToggleAbove={() => model.toggleAbove()}
        onShowTerminal={onShowTerminal}
      />
    </div>
  );
}

export interface ScreenCardViewProps {
  readonly state: ScreenCardState;
  readonly lines: readonly string[];
  /** The app can read the pane for this card (absent in older fakes: its lines and the Terminal only). */
  readonly live: boolean;
  readonly connected: boolean;
  readonly onClick: (press: ScreenPress) => void;
  readonly onToggleAbove: () => void;
  readonly onShowTerminal: () => void;
}

export function ScreenCardView({ state, lines, live, connected, onClick, onToggleAbove, onShowTerminal }: ScreenCardViewProps) {
  const { question, offersKeys, failed, note, sending, showsAbove } = state;
  const reach = question === null || !offersKeys ? null : reachLine(question);
  return (
    <>
      {question === null || question.rows.length === 0 ? (
        <>
          {lines.length === 0 ? null : <ScreenRows rows={lines} marked={null} startsAtEnd withAbove={false} />}
          {live && !failed && question === null ? <span className="spin" role="status" aria-label="Reading the screen" /> : null}
        </>
      ) : (
        <>
          {question.above.length === 0 ? null : (
            <button type="button" className="bubble-more sc-above" aria-expanded={showsAbove} onClick={onToggleAbove}>
              {showsAbove ? screenTexts.less : screenTexts.above}
            </button>
          )}
          <ScreenRows key={state.shownQuestions} rows={cardRows(state)} marked={cardMark(state)} startsAtEnd={question.above.length > 0} withAbove={showsAbove} />
          {reach === null ? null : <div className="nc-hint">{reach}</div>}
        </>
      )}
      {failed || !live ? (
        <div className="nc-hint">{screenTexts.terminal}</div>
      ) : question === null ? null : !offersKeys ? (
        <div className="nc-hint">{question.asks ? screenTexts.held : screenTexts.quiet}</div>
      ) : (
        <ScreenKeys state={state} disabled={!connected} sending={sending} onClick={onClick} />
      )}
      <div className="sc-foot">
        <button type="button" className="btn sm nc-term" onClick={onShowTerminal}>
          {screenTexts.openTerminal}
        </button>
        {/* Always there: a reader hears each new line. */}
        <span className="nc-note" role="status">
          {note ?? ""}
        </span>
      </div>
    </>
  );
}

/** The numbers in view, then the keys the hint names. None is filled or picked. */
function ScreenKeys({ state, disabled, sending, onClick }: { readonly state: ScreenCardState; readonly disabled: boolean; readonly sending: ScreenPress | null; readonly onClick: (press: ScreenPress) => void }) {
  const { question } = state;
  if (question === null) return null;
  const { options, keys } = pressesOf(question);
  return (
    <div className="sc-buttons">
      {options.length === 0 ? null : (
        <div className="nc-opts" role="group" aria-label="Options">
          {options.map((option) => {
            const press = pressOfOption(option);
            return (
              <button type="button" key={option.number} className="nc-opt sc-opt" data-screen-key={option.number} disabled={disabled} onClick={() => onClick(press)}>
                <span className="k">{option.number}</span>
                <span className="l wrap">{option.label}</span>
                {option.detail === null ? null : <span className="d">{option.detail}</span>}
                {pressLasts(press, question) ? <span className="d sc-wide">{screenTexts.wide}</span> : null}
                {samePress(sending, press) ? <span className="spin" /> : null}
              </button>
            );
          })}
        </div>
      )}
      <div className="sc-keys" role="group" aria-label="Keys">
        {keys.map((named) => {
          const press = pressOfKey(named);
          const label = pressLabel(press, question);
          const lasts = pressLasts(press, question);
          return (
            <button
              type="button"
              key={named.key}
              className={samePress(sending, press) ? "sc-key sending" : "sc-key"}
              data-screen-key={named.key}
              disabled={disabled}
              aria-label={label.length === 1 ? pressName(press) : lasts ? `${label}. ${screenTexts.wide}` : label}
              onClick={() => onClick(press)}
            >
              {label}
              {lasts ? <span className="sc-wide">{screenTexts.wide}</span> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// MARK: - the rows

/** How many of the row's first glyphs are one rule (a named session's rule has its name after them). */
export function ruleLength(row: string): number {
  return /^([\u2500\u2501\u2550\u2594\u254C])\1{7,}/u.exec(row)?.[0].length ?? 0;
}

/** The widest row that is no rule, in columns. */
export function screenColumns(rows: readonly string[]): number {
  return rows.reduce((widest, row) => (ruleLength(row) === 0 ? Math.max(widest, cells(row)) : widest), 0);
}

/** The rows as drawn in `columns`: only a rule longer than them is cut. */
export function drawnRows(rows: readonly string[], columns: number): string[] {
  return rows.map((row) => {
    const rule = ruleLength(row);
    if (rule === 0) return row;
    const rest = row.slice(rule);
    return row.charAt(0).repeat(Math.min(rule, Math.max(4, columns - cells(rest)))) + rest;
  });
}

/** The least columns the rows are laid out for: a short question's rule still looks like one. */
const leastColumns = 64;

/**
 * A screen's rows as the CLI draws them: mono, no row wrapped, scrolled up and down inside the card (and sideways when
 * the pane is wider than the card even at the smallest type). Only a rule's length is cut to the words' width.
 */
export function ScreenRows({ rows, marked, startsAtEnd, withAbove }: { readonly rows: readonly string[]; readonly marked: number | null; readonly startsAtEnd: boolean; readonly withAbove: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const last = useRef<{ readonly height: number; readonly withAbove: boolean; readonly fromEnd: number | null } | null>(null);
  const columns = Math.max(leastColumns, screenColumns(rows));
  // Counted from the end: "Show more above" keeps every row's own.
  const fromEnd = marked === null ? null : rows.length - marked;
  useLayoutEffect(() => {
    const element = box.current;
    if (element === null) return;
    const before = last.current;
    if (before === null) element.scrollTop = startsAtEnd ? element.scrollHeight : 0;
    else if (before.withAbove !== withAbove) element.scrollTop += element.scrollHeight - before.height;
    else if (before.fromEnd !== fromEnd && marked !== null) {
      // The marker moved: its row stays in view, and only this box scrolls.
      const row = element.querySelector<HTMLElement>(".sc-row.on");
      if (row !== null) {
        const top = row.offsetTop - row.offsetHeight;
        const bottom = row.offsetTop + 2 * row.offsetHeight;
        if (top < element.scrollTop) element.scrollTop = top;
        else if (bottom > element.scrollTop + element.clientHeight) element.scrollTop = bottom - element.clientHeight;
      }
    }
    last.current = { height: element.scrollHeight, withAbove, fromEnd };
  });
  return (
    <div className="sc-screen">
      <div className="nc-lines sc-rows" ref={box} tabIndex={0} role="group" aria-label="The agent’s screen" style={{ "--sc-cols": columns } as CSSProperties}>
        <pre>
          {drawnRows(rows, columns).map((row, index) => (
            <span key={rows.length - index} className={index === marked ? "sc-row on" : "sc-row"}>
              {`${row}\n`}
            </span>
          ))}
        </pre>
      </div>
    </div>
  );
}
