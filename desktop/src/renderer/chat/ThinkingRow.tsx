// Collapsible 1-line thinking/reasoning row (starts collapsed by default).
// While streaming: live 1-line preview + subtle shimmer/pulse.
// Once settled: compact "Thought" (plus duration if known) disclosure header.
// When expanded: bounded scrollable container (220 px max) with follow-live while streaming.

import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";

import { compactDuration, thinkingDuration, type ChatThinking } from "../../shared/chat/model";
import { ChevronRightIcon, SparkIcon } from "../icons";
import { Markdown, type SendCode } from "./Markdown";
import "../styles/thinking.css";

const followLiveSlackPx = 24;
const genericThinkingPattern = /^(?:thinking(?:\.{1,3}|…)?|thought(?:\s+for\s+[\d.]+(?:ms|s|m|h)(?:\s+[\d.]+s)?)?)$/iu;

/** Compact header label: "Thinking..." while streaming, else "Thought" or "Thought for 4s". */
export function thinkingHeaderLabel(thinking: ChatThinking): string {
  if (thinking.streaming === true) return "Thinking...";
  const duration = thinkingDuration(thinking);
  if (duration !== null && duration >= 1) return `Thought for ${compactDuration(duration)}`;
  return "Thought";
}

/** First non-empty line stripped of leading markdown heading/emphasis markers, or null if blank or generic status. */
export function thinkingPreviewLine(text: string): string | null {
  const raw = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (raw === undefined) return null;
  const cleaned = raw
    .replace(/^#{1,6}\s+/u, "")
    .replace(/^\*{1,2}([^*]+)\*{1,2}/u, "$1")
    .replace(/^_{1,2}([^_]+)_{1,2}/u, "$1")
    .trim();
  if (cleaned.length === 0 || genericThinkingPattern.test(cleaned)) return null;
  return cleaned;
}

export interface ThinkingRowProps {
  readonly thinking: ChatThinking;
  onCopy(text: string): void;
  readonly onSendCode?: SendCode;
  /** The machine whose agent wrote it (its localhost links open that machine's port). */
  readonly linkHost?: string;
}

export const ThinkingRow = memo(function ThinkingRow({ thinking, onCopy, onSendCode, linkHost }: ThinkingRowProps) {
  const [open, setOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const followLive = useRef(true);
  const streaming = thinking.streaming === true;
  const label = thinkingHeaderLabel(thinking);
  const preview = thinkingPreviewLine(thinking.text);
  const hasDetail = thinking.text.trim().length > 0 && !genericThinkingPattern.test(thinking.text.trim());

  const onBodyScroll = useCallback(() => {
    const element = bodyRef.current;
    if (element === null) return;
    followLive.current = element.scrollHeight - element.scrollTop - element.clientHeight <= followLiveSlackPx;
  }, []);

  useLayoutEffect(() => {
    if (!open || !streaming || !followLive.current) return;
    const element = bodyRef.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
  }, [open, streaming, thinking.text]);

  const toggle = (): void => {
    if (!hasDetail) return;
    setOpen((was) => {
      if (!was) followLive.current = true;
      return !was;
    });
  };

  return (
    <div className={streaming ? "think-row streaming" : "think-row"} data-chat-thinking={streaming ? "streaming" : "settled"}>
      <button
        type="button"
        className="think-head"
        aria-expanded={hasDetail ? open : undefined}
        disabled={!hasDetail}
        onClick={toggle}
      >
        <span className="think-icon" aria-hidden="true">
          {streaming ? <span className="think-dot" /> : <SparkIcon size={13} />}
        </span>
        <span className="think-label">{label}</span>
        {preview !== null ? <span className="think-preview">{preview}</span> : null}
        {hasDetail ? (
          <span className="think-chev" aria-hidden="true">
            <ChevronRightIcon size={12} />
          </span>
        ) : null}
      </button>
      {open && hasDetail ? (
        <div ref={bodyRef} className="think-body" onScroll={onBodyScroll}>
          <Markdown source={thinking.text} streaming={streaming} onCopy={onCopy} onSendCode={onSendCode} linkHost={linkHost} />
        </div>
      ) : null}
    </div>
  );
});
