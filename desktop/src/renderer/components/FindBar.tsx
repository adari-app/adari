// Compact floating find bar for in-thread Chat search (Cmd+F) and Terminal find (Cmd+F).
// Keyboard-first: Enter -> next match, Shift+Enter -> previous match, Esc -> close and return focus.

import { useEffect, useRef, type KeyboardEvent, type RefObject } from "react";

import { ChevronDownIcon, CloseIcon, SearchIcon } from "../icons";
import { useEscapeOwner } from "./escape-owners";
import { formatMatchCounter } from "./find-matches";

export interface FindBarProps {
  readonly open: boolean;
  readonly query: string;
  readonly matchCount: number;
  readonly currentIndex: number;
  readonly placeholder?: string;
  readonly ariaLabel?: string;
  readonly inputRef?: RefObject<HTMLInputElement | null>;
  onQuery(query: string): void;
  onNext(): void;
  onPrev(): void;
  onClose(): void;
}

export function FindBar({
  open,
  query,
  matchCount,
  currentIndex,
  placeholder = "Find in thread...",
  ariaLabel = "Find in thread",
  inputRef,
  onQuery,
  onNext,
  onPrev,
  onClose,
}: FindBarProps) {
  useEscapeOwner(open);
  const localRef = useRef<HTMLInputElement | null>(null);
  const ref = inputRef ?? localRef;

  useEffect(() => {
    if (!open) return;
    const input = ref.current;
    if (input !== null) {
      input.focus();
      input.select();
    }
  }, [open, ref]);

  if (!open) return null;

  const counter = formatMatchCounter(currentIndex, matchCount, query);
  const hasQuery = query.trim() !== "";
  const noMatches = hasQuery && matchCount === 0;

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) onPrev();
      else onNext();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      ref.current?.select();
    }
  };

  return (
    <div className="qol-find-bar" role="search" aria-label={ariaLabel} data-find-bar="">
      <span className="qol-find-icon" aria-hidden="true">
        <SearchIcon size={13} />
      </span>
      <input
        ref={ref}
        type="text"
        className="qol-find-input"
        placeholder={placeholder}
        aria-label={ariaLabel}
        value={query}
        onChange={(event) => onQuery(event.target.value)}
        onKeyDown={handleKeyDown}
        data-find-input=""
      />
      {counter !== "" ? (
        <span className={noMatches ? "qol-find-count zero" : "qol-find-count"} aria-live="polite" data-find-count="">
          {counter}
        </span>
      ) : null}
      <button
        type="button"
        className="qol-find-btn"
        title="Previous match (Shift+Enter)"
        aria-label="Previous match"
        disabled={matchCount === 0}
        onClick={onPrev}
        data-find-prev=""
      >
        <span className="qol-chev-up">
          <ChevronDownIcon size={12} />
        </span>
      </button>
      <button
        type="button"
        className="qol-find-btn"
        title="Next match (Enter)"
        aria-label="Next match"
        disabled={matchCount === 0}
        onClick={onNext}
        data-find-next=""
      >
        <ChevronDownIcon size={12} />
      </button>
      <button
        type="button"
        className="qol-find-btn"
        title="Close find (Esc)"
        aria-label="Close find"
        onClick={onClose}
        data-find-close=""
      >
        <CloseIcon size={12} />
      </button>
    </div>
  );
}
