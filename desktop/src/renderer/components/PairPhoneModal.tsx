import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { MoshStatus } from "../../shared/ipc-contract";
import {
  isThisMacPairingHost,
  pairingByteLimit,
  pairingMachineLimit,
  pairingPreview,
  type PairingMachine,
} from "../../shared/qr-pairing";
import { qrSvg } from "../../shared/qr-svg";
import { CloseIcon } from "../icons";
import { useEscapeOwner, useKeyOwner } from "./escape-owners";
import { useMoshStatus } from "./use-mosh-status";

export const iosAppUrl = "https://adari.ai/ios";
const MOSH_BREW_COMMAND = "brew install mosh";

export interface PairingModalMachine {
  readonly id: string;
  readonly machine: PairingMachine;
  readonly isThisMac?: boolean;
}

export interface PairingTransportEntry {
  readonly machine: PairingMachine;
  readonly isThisMac?: boolean;
}

export interface ApplyMoshTransportOptions {
  readonly moshInstalled: boolean;
  readonly includeMosh: boolean;
  readonly localAddresses?: readonly string[];
}

interface PairPhoneModalProps {
  readonly machines: readonly PairingModalMachine[];
  readonly appStoreUrl?: string;
  readonly initialMoshStatus?: MoshStatus | null;
  readonly initialIncludeMoshInQr?: boolean;
  onAddMachine?(): void;
  onClose(): void;
}

export function toggleMachine(selected: readonly string[], id: string): readonly string[] {
  if (selected.includes(id)) return selected.filter((key) => key !== id);
  return selected.length < pairingMachineLimit ? [...selected, id] : selected;
}

export function isVerifiedThisMacEntry(
  entry: PairingTransportEntry,
  localAddresses?: readonly string[],
): boolean {
  if (entry.isThisMac === true) return true;
  if (entry.isThisMac === false) return false;
  if (!localAddresses || localAddresses.length === 0) return false;
  return isThisMacPairingHost(entry.machine.host, entry.machine.proxyJump, localAddresses);
}

/**
 * Computes the final pairing machines for QR encoding:
 * - When `includeMosh` is false (default universal v1 compatibility), omits `terminalTransport` on every machine.
 * - When `includeMosh` is true and `moshInstalled` is true, tags ONLY positively identified This Mac entries
 *   whose `terminalTransport` is unspecified with `"moshAuto"`, leaving unrelated remote SSH hosts and
 *   explicit `"ssh"` entries untouched.
 */
export function applyMoshPairingTransport(
  entries: readonly PairingTransportEntry[],
  options: ApplyMoshTransportOptions,
): readonly PairingMachine[] {
  if (!options.includeMosh) {
    return entries.map(({ machine }) => {
      if (machine.terminalTransport === undefined) return machine;
      const { terminalTransport: _omitted, ...compatible } = machine;
      return compatible;
    });
  }
  if (!options.moshInstalled) {
    return entries.map(({ machine }) => machine);
  }
  return entries.map((entry) => {
    const { machine } = entry;
    if (machine.terminalTransport !== undefined) return machine;
    return isVerifiedThisMacEntry(entry, options.localAddresses)
      ? { ...machine, terminalTransport: "moshAuto" as const }
      : machine;
  });
}

function desktopBridge() {
  return typeof window !== "undefined" ? window.herdrDesktop : undefined;
}

function LockGlyph() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5" y="10.5" width="14" height="10" rx="2" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
    </svg>
  );
}

export function PairPhoneModal({
  machines,
  appStoreUrl,
  initialMoshStatus = null,
  initialIncludeMoshInQr = false,
  onAddMachine,
  onClose,
}: PairPhoneModalProps) {
  useEscapeOwner();
  useKeyOwner();
  const dialog = useRef<HTMLDialogElement>(null);
  const bridge = desktopBridge();
  const [selected, setSelected] = useState<readonly string[]>(() => machines.slice(0, 1).map((item) => item.id));
  const [copied, setCopied] = useState<string | null>(null);
  const [includeMoshInQr, setIncludeMoshInQr] = useState(initialIncludeMoshInQr);
  const [brewCmdCopied, setBrewCmdCopied] = useState(false);

  const clearCopied = useCallback(() => setCopied(null), []);
  const { moshStatus, installingNow, installMosh } = useMoshStatus({
    active: true,
    bridge,
    initialStatus: initialMoshStatus,
    onInstalled: clearCopied,
  });

  const chosen = useMemo(() => machines.filter((item) => selected.includes(item.id)), [machines, selected]);
  const localAddresses = moshStatus?.localAddresses;
  const hasSelectedThisMac = useMemo(
    () => chosen.some((entry) => isVerifiedThisMacEntry(entry, localAddresses)),
    [chosen, localAddresses],
  );
  const effectiveMachines = useMemo(
    () =>
      applyMoshPairingTransport(chosen, {
        moshInstalled: moshStatus?.installed === true,
        includeMosh: includeMoshInQr,
        localAddresses,
      }),
    [chosen, includeMoshInQr, localAddresses, moshStatus?.installed],
  );
  const preview = effectiveMachines.length ? pairingPreview({ v: 1, machines: effectiveMachines }) : null;
  const uri = preview?.uri;
  const svg = useMemo(() => (uri ? qrSvg(uri) : null), [uri]);
  const store = appStoreUrl === iosAppUrl || (appStoreUrl && /^https:\/\/apps\.apple\.com\/[^\s]+$/i.test(appStoreUrl)) ? appStoreUrl : null;

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => element.close();
  }, []);

  const moshReadyLabel = moshStatus?.version
    ? `Mosh ready on This Mac (${moshStatus.version})`
    : "Mosh ready on This Mac";

  return (
    <dialog
      ref={dialog}
      className="dlg pair-dlg"
      aria-label="Pair iPhone or iPad"
      onCancel={onClose}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation(); // The native dialog fires cancel.
      }}
    >
      <div className="pair-dlg-h">
        <div>
          <h3>Pair iPhone or iPad</h3>
          <p>Scan with the Camera, or in Adari on iPhone or iPad.</p>
        </div>
        <button type="button" className="ib pair-dlg-close" aria-label="Close" onClick={onClose}>
          <CloseIcon size={15} />
        </button>
      </div>

      {!machines.length ? (
        <div className="pair-dlg-empty">
          <p role="status">Add a machine with a remote SSH address first. Your iPhone or iPad needs an address it can reach.</p>
          {onAddMachine && (
            <button className="btn pri" type="button" onClick={onAddMachine}>
              Add a machine…
            </button>
          )}
        </div>
      ) : (
        <div className="pair-dlg-b">
          <div className="pair-qr-col">
            <div className={svg ? "pair-qr" : "pair-qr empty"}>
              {svg ? (
                // qrSvg emits only fixed SVG elements and integer module coordinates.
                <div role="img" aria-label="Pairing QR code" style={{ lineHeight: 0 }} dangerouslySetInnerHTML={{ __html: svg }} />
              ) : (
                <p role="status">
                  {!chosen.length
                    ? "Select a machine."
                    : preview
                      ? "Select fewer machines to fit the code."
                      : "Check the selected machine settings."}
                </p>
              )}
            </div>
            <p role="status" className="pair-qr-meta">
              {chosen.length} / {pairingMachineLimit} machines
              {preview && ` · ${preview.bytes} / ${pairingByteLimit} bytes`}
            </p>
            <button
              type="button"
              className="btn sm pair-copy-btn"
              disabled={!uri}
              onClick={() => {
                if (!uri) return;
                desktopBridge()?.copyText(uri);
                setCopied(uri);
              }}
            >
              {uri && copied === uri ? "Link copied" : "Copy pairing link"}
            </button>
          </div>

          <div className="pair-steps">
            <div className="pair-step">
              <span className="pair-step-n">1</span>
              <span>Open Adari on your iPhone or iPad.</span>
            </div>
            <div className="pair-step">
              <span className="pair-step-n">2</span>
              <span>Tap Pair from Mac, then Scan QR Code from Mac.</span>
            </div>
            <div className="pair-step">
              <span className="pair-step-n">3</span>
              <span>Point it here. The machines below appear on the phone.</span>
            </div>

            <div className="pair-incl">
              <span className="pair-incl-lbl">Machines in this code</span>
              <div role="group" aria-label="Machines" className="pair-list">
                {machines.map(({ id, machine }) => {
                  const checked = selected.includes(id);
                  return (
                    <label key={id} className="pair-chk">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && chosen.length >= pairingMachineLimit}
                        onChange={() => {
                          setSelected((current) => toggleMachine(current, id));
                          setCopied(null);
                        }}
                      />
                      <span>
                        <span className="pair-chk-nm">{machine.label}</span>
                        <span className="pair-chk-ad">
                          {machine.user}@{machine.host}
                          {machine.port && machine.port !== 22 ? `:${machine.port}` : ""}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {moshStatus !== null ? (
        <div className="pair-mosh" data-pair-mosh="">
          <div className="pair-mosh-main">
            <div className="pair-mosh-head">
              <span
                className={moshStatus.installed ? "pair-mosh-dot ready" : "pair-mosh-dot missing"}
                aria-hidden="true"
              />
              <span className="pair-mosh-title">
                {moshStatus.installed ? moshReadyLabel : "Mobile roaming (Mosh) not installed on This Mac"}
              </span>
            </div>
            {moshStatus.installed ? (
              <>
                <p className="pair-mosh-sub">
                  {hasSelectedThisMac
                    ? "Mosh is ready on This Mac with SSH fallback. Unrelated remote SSH machines stay on SSH."
                    : "Mosh is ready on This Mac. Select an SSH address for This Mac to include Mosh Auto in this QR code."}
                </p>
                {machines.length > 0 ? (
                  <label className="pair-mosh-opt">
                    <input
                      type="checkbox"
                      checked={includeMoshInQr}
                      disabled={!hasSelectedThisMac}
                      data-pair-mosh-include=""
                      onChange={(event) => {
                        setIncludeMoshInQr(event.target.checked);
                        setCopied(null);
                      }}
                    />
                    <span>Include Mosh Auto in QR for This Mac (requires latest Adari iOS)</span>
                  </label>
                ) : null}
              </>
            ) : moshStatus.brewAvailable ? (
              <p className="pair-mosh-sub">Install mosh-server on This Mac so paired iPhones can roam across networks.</p>
            ) : (
              <p className="pair-mosh-sub">
                Homebrew is required on This Mac first. Install Homebrew, then run this command in Terminal to enable Mosh roaming.
              </p>
            )}
            {!moshStatus.installed && moshStatus.lastError !== null ? (
              <p className="pair-mosh-err" role="alert" data-pair-mosh-error="">
                {moshStatus.lastError}
              </p>
            ) : null}
          </div>

          {!moshStatus.installed && moshStatus.brewAvailable ? (
            <div className="pair-mosh-act">
              <button
                type="button"
                className="btn sm"
                disabled={installingNow}
                data-pair-mosh-install=""
                onClick={installMosh}
              >
                {installingNow ? "Installing..." : "Install via Homebrew"}
              </button>
            </div>
          ) : null}

          {!moshStatus.installed && !moshStatus.brewAvailable ? (
            <div className="pair-mosh-act">
              <code className="pair-mosh-cmd">{MOSH_BREW_COMMAND}</code>
              <button
                type="button"
                className="btn sm"
                data-pair-mosh-copy=""
                onClick={() => {
                  desktopBridge()?.copyText(MOSH_BREW_COMMAND);
                  setBrewCmdCopied(true);
                }}
              >
                {brewCmdCopied ? "Copied" : "Copy"}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="pair-dlg-f">
        <span className="pair-dlg-sec">
          <LockGlyph />
          <span>Names and addresses only. No passwords or keys.</span>
        </span>
        <span className="pair-dlg-acts">
          {store ? (
            <button className="btn ghost sm" type="button" onClick={() => desktopBridge()?.openLink?.(store)}>
              Get Adari for iPhone &amp; iPad
            </button>
          ) : null}
          <button type="button" className="btn sm" onClick={onClose}>
            Done
          </button>
        </span>
      </div>
    </dialog>
  );
}
