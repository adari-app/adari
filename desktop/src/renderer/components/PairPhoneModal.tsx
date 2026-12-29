import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type {
  MoshStatus, PairingProvision, PairingSelection, PairingStatus, QrPairingBridge, QrPairingPendingState, ThisMacPairingInfo,
} from "../../shared/ipc-contract";
import {
  coalescePairingEntries,
  isThisMacPairingHost,
  pairingByteLimit,
  pairingMachineLimit,
  pairingPreview,
  pairingV1Machine,
  type PairingMachine,
} from "../../shared/qr-pairing";
import { qrSvg } from "../../shared/qr-svg";
import { CloseIcon } from "../icons";
import { useEscapeOwner, useKeyOwner } from "./escape-owners";
import { useMoshStatus } from "./use-mosh-status";

export const iosAppUrl = "https://adari.ai/ios";
const MOSH_BREW_COMMAND = "brew install mosh";

export interface PairingModalMachine extends PairingTransportEntry {
  readonly id: string;
  readonly remoteLoginEnabled?: boolean;
}

export interface PairingTransportEntry {
  readonly machine: PairingMachine;
  readonly isThisMac?: boolean;
  readonly moshInstalled?: boolean;
}

export interface ApplyMoshTransportOptions {
  readonly moshInstalled: boolean;
  readonly includeMosh: boolean;
  readonly localAddresses?: readonly string[];
}

interface PairPhoneModalProps {
  readonly machines: readonly PairingModalMachine[];
  readonly appStoreUrl?: string;
  readonly instantAvailable?: boolean;
  readonly initialMoshStatus?: MoshStatus | null;
  readonly initialIncludeMoshInQr?: boolean;
  readonly pendingRevocation?: QrPairingPendingState | null;
  onRevocationWarning?(warning: string | null): void;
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
  return isThisMacPairingHost(entry.machine.host, entry.machine.proxyJump, localAddresses, entry.machine.port);
}

function moshReady(entry: PairingTransportEntry, options: ApplyMoshTransportOptions) {
  return isVerifiedThisMacEntry(entry, options.localAddresses) ? options.moshInstalled : entry.moshInstalled === true;
}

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
  return entries.map((entry) => {
    const { machine } = entry;
    if (machine.terminalTransport !== undefined) return machine;
    return moshReady(entry, options)
      ? { ...machine, terminalTransport: "moshAuto" as const }
      : machine;
  });
}

function desktopBridge() {
  return typeof window !== "undefined" ? window.herdrDesktop : undefined;
}

interface InstantView {
  svg?: string;
  message?: string;
  seconds?: number;
  hosts?: readonly PairingProvision[];
  status?: PairingStatus;
}

function cleanIpcError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, "").trim();
}

function useInstantCode(
  api: QrPairingBridge | undefined,
  selection: readonly PairingSelection[],
  selectionKey: string,
  onRevocationWarning?: (warning: string | null) => void,
  onThisMacUpdate?: (info: ThisMacPairingInfo | null) => void,
) {
  const [view, setView] = useState<InstantView>({});
  const [revision, setRevision] = useState(0);
  const stop = useRef<((skipCancel?: boolean) => void) | null>(null);
  const [warning, setWarning] = useState(false);
  const warningCb = useRef(onRevocationWarning);
  warningCb.current = onRevocationWarning;
  const thisMacCb = useRef(onThisMacUpdate);
  thisMacCb.current = onThisMacUpdate;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  useLayoutEffect(() => {
    setView({});
    const currentSelection = selectionRef.current;
    if (!api || !currentSelection.length) return;
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const cancel = (skipCancel = false) => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (!skipCancel) {
        void api.cancel().catch(() => {
          setWarning(true);
          warningCb.current?.("Could not revoke the previous pairing key. Reconnect that machine or wait up to 5 minutes for it to expire.");
        });
      }
    };
    stop.current = cancel;
    void api.start(currentSelection).then(({ hosts, code, error, revocationPending, thisMac }) => {
      if (stopped) return;
      if (thisMac !== undefined) thisMacCb.current?.(thisMac);
      if (revocationPending) {
        const message = error ?? "Could not confirm cleanup on an excluded machine. Reconnect it or wait up to 5 minutes for it to expire.";
        setWarning(true);
        warningCb.current?.(message);
        setView({ hosts, message });
        return;
      }
      setWarning(false);
      warningCb.current?.(null);
      if (!code) {
        setView({ hosts, message: error ?? "Refresh the code to try again." });
        return;
      }
      const { pid, exp } = code;
      const remaining = () => Math.max(0, exp - Math.floor(Date.now() / 1000));
      if (remaining() === 0) {
        setView({ message: "Code expired." });
        cancel();
        return;
      }
      // Keep only the rendered modules. An instant link must never reach the clipboard.
      setView({ hosts, seconds: remaining(), svg: qrSvg(code.uri) });
      let polling = false;
      timer = setInterval(() => {
        if (!remaining()) {
          setView({ message: "Code expired." });
          cancel();
          return;
        }
        setView(current => ({ ...current, seconds: remaining() }));
        if (polling) return;
        polling = true;
        void api.status(pid).then(status => {
          if (stopped) return;
          if (!status || status.paired) {
            clearInterval(timer);
            setView(status ? { status, hosts, message: "Paired! One-time key deactivated." } : { message: "Code expired." });
          } else {
            setView(current => ({ ...current, status }));
          }
        }).catch(() => {
          if (!stopped) setWarning(true);
        }).finally(() => { polling = false; });
      }, 1000);
    }).catch((error: unknown) => {
      if (stopped) return;
      const detail = cleanIpcError(error);
      const isRevoke = /revoke|pending/i.test(detail);
      if (isRevoke) {
        setWarning(true);
        warningCb.current?.(detail);
        cancel(true);
      } else {
        cancel();
      }
      setView({ message: detail || "Could not start pairing. Check your connection or use Address only." });
    });
    return () => cancel();
  }, [api, selectionKey, revision]);

  return {
    view, warning,
    refresh: () => setRevision(value => value + 1),
    close: () => {
      stop.current?.(false);
      setView({});
    },
    dismiss: () => {
      stop.current?.(true);
      setView({});
    },
  };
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
  instantAvailable = true,
  initialMoshStatus = null,
  initialIncludeMoshInQr = false,
  pendingRevocation = null,
  onRevocationWarning,
  onAddMachine,
  onClose,
}: PairPhoneModalProps) {
  useEscapeOwner();
  useKeyOwner();
  const dialog = useRef<HTMLDialogElement>(null);
  const bridge = desktopBridge();
  const [copied, setCopied] = useState<string | null>(null);
  const [includeMoshInQr, setIncludeMoshInQr] = useState(initialIncludeMoshInQr);
  const [brewCmdCopied, setBrewCmdCopied] = useState(false);
  const [liveLocalInfo, setLiveLocalInfo] = useState<ThisMacPairingInfo | null | undefined>(undefined);

  const clearCopied = useCallback(() => setCopied(null), []);
  const { moshStatus, installingNow, installMosh } = useMoshStatus({
    active: true,
    bridge,
    initialStatus: initialMoshStatus,
    onInstalled: clearCopied,
  });

  const effectiveList = useMemo(
    () => coalescePairingEntries(machines, moshStatus?.localAddresses ?? []),
    [machines, moshStatus?.localAddresses],
  );
  const [selected, setSelected] = useState<readonly string[]>(() => effectiveList.slice(0, pairingMachineLimit).map((item) => item.id));

  const chosen = useMemo(() => effectiveList.filter((item) => selected.includes(item.id)), [effectiveList, selected]);
  const api = instantAvailable ? bridge?.qrPairing : undefined;
  const [addressOnly, setAddressOnly] = useState(false);
  const instant = !addressOnly && !!api;
  const local = effectiveList.find(entry => entry.id === "this-mac");
  const localRemoteLoginEnabled = liveLocalInfo !== undefined ? liveLocalInfo?.remoteLoginEnabled : local?.remoteLoginEnabled;
  const localAddresses = local ? undefined : moshStatus?.localAddresses;
  const hasSelectedThisMac = chosen.some(entry => isVerifiedThisMacEntry(entry, localAddresses));
  const moshOptions = {
    moshInstalled: moshStatus?.installed ?? liveLocalInfo?.moshInstalled ?? local?.moshInstalled ?? false,
    includeMosh: includeMoshInQr,
    localAddresses,
  };
  const effectiveMachines = applyMoshPairingTransport(chosen, moshOptions);
  const v1Machines = effectiveMachines.map((machine, index) =>
    pairingV1Machine(machine, isVerifiedThisMacEntry(chosen[index]!, localAddresses)),
  );
  const preview = !instant && chosen.length ? pairingPreview({ v: 1, machines: v1Machines }) : null;
  const uri = preview?.uri;
  const addressSvg = useMemo(() => (uri ? qrSvg(uri) : null), [uri]);
  // Doctor or installer updates only regenerate a key if the ordered selected IDs or transport flags change.
  const tags = effectiveMachines.map(machine => machine.terminalTransport === "moshAuto" ? "1" : "0").join("");
  const selectionKey = JSON.stringify(chosen.map(({ id }, i) => [id, tags[i] === "1"]));
  const selection = useMemo<readonly PairingSelection[]>(
    () => (JSON.parse(selectionKey) as [string, boolean][]).map(([id, moshAuto]) => ({ id, moshAuto })),
    [selectionKey],
  );
  const session = useInstantCode(instant ? api : undefined, selection, selectionKey, onRevocationWarning, setLiveLocalInfo);
  const { view } = session;
  const svg = instant ? view.svg : addressSvg;
  const hasPendingWarning = session.warning || (pendingRevocation !== null && pendingRevocation.pendingCount > 0);
  const close = () => {
    session.close();
    onClose();
  };
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dismissRef = useRef(session.dismiss);
  dismissRef.current = session.dismiss;
  useEffect(() => {
    if (!bridge?.qrPairing?.onEvent) return;
    return bridge.qrPairing.onEvent(event => {
      if (event.kind === "dismiss") {
        dismissRef.current();
        onCloseRef.current();
      }
    });
  }, [bridge?.qrPairing]);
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
      onCancel={close}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation(); // The native dialog fires cancel.
      }}
    >
      <div className="pair-dlg-h">
        <div>
          <h3>Pair iPhone or iPad</h3>
          <p>{instant ? "Instant 1-scan pairing. Anyone who scans this code can sign in." : "Scan with the Camera, or in Adari on iPhone or iPad."}</p>
        </div>
        <button type="button" className="ib pair-dlg-close" aria-label="Close" onClick={close}>
          <CloseIcon size={15} />
        </button>
      </div>

      {!effectiveList.length ? (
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
                <p role="status" className={view.status?.paired ? "pair-success" : undefined}>
                  {!chosen.length
                    ? "Select a machine."
                    : instant ? view.message ?? "Preparing your code…"
                    : preview
                      ? "Select fewer machines to fit the code."
                      : "Check the selected machine settings."}
                </p>
              )}
            </div>
            {instant ? (
              <>
                {view.seconds !== undefined && (
                  <p className="pair-qr-meta">Expires in {Math.floor(view.seconds / 60)}:{String(view.seconds % 60).padStart(2, "0")}</p>
                )}
                <button type="button" className="btn sm pair-copy-btn" disabled={!chosen.length} onClick={session.refresh}>
                  Refresh code
                </button>
              </>
            ) : (
              <>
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
                    bridge?.copyText(uri);
                    setCopied(uri);
                  }}
                >
                  {uri && copied === uri ? "Link copied" : "Copy pairing link"}
                </button>
              </>
            )}
            {api && (
              <label className="pair-mosh-opt">
                <input type="checkbox" checked={addressOnly} onChange={event => setAddressOnly(event.target.checked)} />
                Address only (enter password or SSH key on phone)
              </label>
            )}
            {hasPendingWarning && <p role="alert" className="pair-mosh-err">Could not verify or revoke a previous pairing key. Reconnect that machine or wait up to five minutes for automatic expiry.</p>}
          </div>

          <div className="pair-steps">
            <div className="pair-step">
              <span className="pair-step-n">1</span>
              <span>Open Adari on your iPhone or iPad.</span>
            </div>
            <div className="pair-step">
              <span className="pair-step-n">2</span>
              <span>{"Open Settings > Add a Mac -> Scan QR Code from Mac (or scan with Camera)."}</span>
            </div>
            <div className="pair-step">
              <span className="pair-step-n">3</span>
              <span>Point it here. The machines below appear on the phone.</span>
            </div>

            <div className="pair-incl">
              <span className="pair-incl-lbl">Machines in this code</span>
              <div role="group" aria-label="Machines" className="pair-list">
                {effectiveList.map(entry => {
                  const { id, machine } = entry;
                  const result = view.hosts?.find(host => host.id === id);
                  const check = view.status?.hosts.find(host => host.id === id);
                  const checked = selected.includes(id);
                  return (
                    <label key={id} className="pair-chk">
                      <input
                        type="checkbox"
                        data-pair-id={id}
                        checked={checked}
                        disabled={!checked && chosen.length >= pairingMachineLimit}
                        onChange={() => {
                          setSelected((current) => toggleMachine(current, id));
                          setCopied(null);
                        }}
                      />
                      <span>
                        <span className="pair-chk-nm">
                          {machine.label}
                          {moshReady(entry, moshOptions) && <small className="pair-ready">Mosh</small>}
                          {check?.consumed && <small className="pair-ready">Paired</small>}
                        </span>
                        <span className="pair-chk-ad">
                          {machine.user}@{machine.host}
                          {machine.port && machine.port !== 22 ? `:${machine.port}` : ""}
                        </span>
                        {result?.status === "failed" && <span className="pair-mosh-err">Excluded. {result.reason}</span>}
                        {check?.unavailable && <span className="pair-mosh-err">Connection lost. Check this machine.</span>}
                      </span>
                    </label>
                  );
                })}
              </div>
              {hasSelectedThisMac && localRemoteLoginEnabled === false && (
                <p className="pair-mosh-sub">{"Turn on Remote Login in System Settings > General > Sharing so your iPhone can connect to This Mac."}</p>
              )}
              {chosen.some(entry => moshReady(entry, moshOptions)) && (
                <label className="pair-mosh-opt">
                  <input
                    type="checkbox"
                    checked={includeMoshInQr}
                    data-pair-mosh-include=""
                    onChange={event => {
                      setIncludeMoshInQr(event.target.checked);
                      setCopied(null);
                    }}
                  />
                  Include Mosh Auto for ready machines
                </label>
              )}
            </div>
          </div>
        </div>
      )}

      {hasSelectedThisMac && moshStatus !== null ? (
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
              <p className="pair-mosh-sub">Mosh is ready on This Mac with SSH fallback.</p>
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
          <span>{instant
            ? "One-time 5-minute SSH key. Rotates to a permanent phone key on connect."
            : "Names and addresses only. No passwords or keys."}</span>
        </span>
        <span className="pair-dlg-acts">
          {store ? (
            <button className="btn ghost sm" type="button" onClick={() => desktopBridge()?.openLink?.(store)}>
              Get Adari for iPhone &amp; iPad
            </button>
          ) : null}
          <button type="button" className="btn sm" onClick={close}>
            Done
          </button>
        </span>
      </div>
    </dialog>
  );
}
