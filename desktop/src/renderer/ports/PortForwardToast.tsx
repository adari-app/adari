// The toast for a localhost link opened through a port forward
// (src/main/link-router.ts): "Forwarded mini:3000 to localhost:3000" with Stop
// (the forward ends) and Copy (the forwarded address, the one that works on
// this Mac), or why the link was not opened. Quiet: top right, gone after a
// few seconds, never taking focus.

import { useEffect, useState } from "react";

import type { HerdrDesktopBridge, PortForwardNotice } from "../../shared/ipc-contract";
import { forwardedText } from "../../shared/loopback-url";

/** How long the toast stays. */
export const portForwardToastMs = 8_000;
/** How long "Copied" shows after Copy. */
const copiedMs = 1_200;

type ToastBridge = Pick<HerdrDesktopBridge, "onPortForwardNotice" | "stopPortForward" | "copyText">;

/** The toast's words for a notice. */
export function portForwardToastText(notice: PortForwardNotice): string {
  return notice.kind === "forwarded" ? forwardedText(notice) : notice.message;
}

interface Shown {
  readonly id: number;
  readonly notice: PortForwardNotice;
  readonly stopped: boolean;
}

let nextId = 1;

export function PortForwardToast({ bridge }: { bridge: ToastBridge }) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => bridge.onPortForwardNotice?.((notice) => setShown({ id: nextId++, notice, stopped: false })), [bridge]);
  useEffect(() => {
    if (shown === null) return;
    const id = shown.id;
    const timer = setTimeout(() => setShown((current) => (current?.id === id ? null : current)), portForwardToastMs);
    return () => clearTimeout(timer);
  }, [shown]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), copiedMs);
    return () => clearTimeout(timer);
  }, [copied]);

  if (shown === null) return null;
  const { notice } = shown;
  const forwarded = notice.kind === "forwarded" ? notice : null;
  const text = forwarded !== null && shown.stopped ? `Stopped forwarding ${forwarded.hostLabel}:${forwarded.remotePort}` : portForwardToastText(notice);
  return (
    <div className={notice.kind === "failed" ? "pf-toast failed" : "pf-toast"} role="status">
      <span className="tx">{text}</span>
      {forwarded === null || shown.stopped ? null : (
        <>
          <button
            className="op"
            title={`Copy ${forwarded.forwardedUrl}`}
            onClick={() => {
              bridge.copyText(forwarded.forwardedUrl);
              setCopied(true);
            }}
          >
            {copied ? "Copied" : "Copy"}
          </button>
          {bridge.stopPortForward === undefined ? null : (
            <button
              className="op"
              title={`Stop forwarding ${forwarded.hostLabel}:${forwarded.remotePort}`}
              onClick={() => {
                void bridge.stopPortForward?.(forwarded.hostId, forwarded.remotePort).catch(() => false);
                setShown({ ...shown, stopped: true });
              }}
            >
              Stop
            </button>
          )}
        </>
      )}
      <button className="x" aria-label="Close" onClick={() => setShown(null)}>
        ×
      </button>
    </div>
  );
}
