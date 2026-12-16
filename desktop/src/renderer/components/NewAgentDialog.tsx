// New agent (a dialog over its scrim):
// the workspace (every answering machine's), the folder on that Mac (the
// workspace's own, with the folders its panes are in as suggestions), and
// the kind: every agent that machine's Herdr can start (each
// with its glyph; any other kind the Mac's agents.json names; Claude Code
// runs "cl" there), or a shell. Return starts it, Escape
// cancels; ↑ ↓ change the kind. The new pane opens selected: Chat for an
// agent, the terminal for a shell. Nothing is sent to the agent. Where it
// opens: a new tab, or a split right or down of the focused
// pane when the workspace is its own (refused with a note when its tab
// already shows 4 panes).
//
// The folder is the workspace's unless you
// change it: "Starts in <folder>" with Change…, which opens the folder field
// that lists the folders under what you type on that machine
// (folder-browse.tsx; Choose… on This Mac) with the workspace's pane folders
// as rows. A workspace with no folder opens with the field.
//
// Model and Effort for an agent with a
// model list (Claude Code, Codex, Grok, Cursor, OpenCode): "Agent's default"
// for each at first (no flag), else the last choice for that machine and
// agent. Model opens the same picker as the Model chip; Effort lists the
// levels the chosen model takes, its default marked, and falls back to that
// model's default when a model without the chosen level is picked. The list is
// asked for only when you open either (or a remembered choice needs it); main
// checks the choice against it again before anything is made.
//
// While it starts: the step in front of
// the pane that runs now (the model list or the start commands read, Herdr's
// integration installed or updated, the agent list, the tab or split) is
// named in the note once that step ran about a second, and the line goes as
// soon as another step runs; once the pane exists the dialog closes and the
// window goes to it (onShown, with Herdr's answer for it) while the start
// carries on, and its answer comes later (onStarted, or onFailed with the
// same words a failure says here). A failure that closed the shown pane says
// so first (onClosed), so the window stops showing it.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { NewAgentResult, NewAgentWhere } from "../../main/herdr/new-agent";
import { LauncherProfile, QuotaChip } from "./AgentChips";
import {
  formatCardWindowLabel,
  formatUsagePercent,
  launcherAlternative,
  launcherQuotas,
  type UsageDeckPrefs,
  type UsageDeckSnapshot,
} from "../../shared/usage-quota";
import { splitRefusal } from "../../shared/pane-layout";
import {
  defaultPlace,
  lastKind,
  newStartId,
  progressAfterMs,
  type NewAgentProgress,
  newAgentKinds,
  newAgentNote,
  placeKey,
  rememberKind,
  type KindStorage,
  type NewAgentPlace,
  type NewAgentSplitTarget,
  type NewAgentWhereChoice,
} from "../../shared/new-agent";
import { handoffStore } from "../handoff/handoff-state";
import { CloseIcon, FolderIcon, SplitIcon, TerminalIcon } from "../icons";
import { AgentGlyph, agentName, ChatEarlyBadge } from "./agent-kind";
import { chooseButton, folderList, useFolderBrowse, type FolderCalls } from "./folder-browse";
import { startCommandsStore } from "./resume";
import { useEscapeOwner } from "./escape-owners";
import { agentPicks } from "./agent-picks";
import { modelCatalogStore } from "./model-catalog-store";
import { ModelPicker } from "./ModelPicker";
import { antigravityNoList, catalogAgentOf, type CatalogAgent } from "../../shared/model-catalog";
import { defaultNote, effortChoices, fallbackEffort, listedModels, startChipLabel, startTakesEffort, startTakesModel, type StartChoice } from "../../shared/model-choices";
import { favouriteModels, lastStartChoice, rememberStartChoice, toggleFavourite } from "../../shared/model-prefs";
import { effortLabel } from "../../shared/agent-settings";

export interface NewAgentDialogProps {
  onFanout?(place: NewAgentPlace, folder: string, kind: string): void;
  readonly places: readonly NewAgentPlace[];
  /** The workspace it opens for (⌘N: the selected pane's; a header's +: that one). */
  readonly wanted: { readonly hostId: string; readonly workspaceId: string } | null;
  readonly storage: KindStorage | null;
  /** The focused pane a split goes beside (null: no pane shown). */
  readonly splitTarget?: NewAgentSplitTarget | null;
  /** Where it opens set to (a tile's split menu: right or down). */
  readonly initialWhere?: NewAgentWhereChoice;
  /** The folder it opens with (a new workspace's Start an agent in it), else the workspace's own. */
  readonly initialFolder?: string;
  /** Opens for exactly `wanted` (a new workspace's Start an agent in it): refused while it is not there, never another. */
  readonly exact?: boolean;
  /** The folder field's list and This Mac's Choose… (absent: a plain field). */
  readonly folders?: FolderCalls | null;
  /**
   * `models`, the Model and Effort chosen (absent, or both null: the agent's defaults); `startId`, the id its progress
   * comes under (`progress`).
   */
  start(place: NewAgentPlace, folder: string | null, kind: string, where: NewAgentWhere, models: StartChoice | undefined, startId: string): Promise<NewAgentResult>;
  /** New agent's progress from main (absent: none comes; the dialog waits for the answer as before). */
  readonly progress?: (listener: (progress: NewAgentProgress) => void) => () => void;
  /** The new pane exists (main's word for it, with Herdr's answer): the dialog is done; the start carries on behind it. */
  onShown?(place: NewAgentPlace, made: Extract<NewAgentProgress, { readonly type: "pane" }>): void;
  /** The answer; `shown`: its pane was shown already (onShown). */
  onStarted(place: NewAgentPlace, result: NewAgentResult, shown: boolean): void;
  /** A failure after the pane `paneId` was shown, in the words the dialog would have said (after "Not started: "). */
  onFailed?(place: NewAgentPlace, message: string, paneId: string): void;
  /** The start failed and closed the pane `paneId` it showed (before onFailed). */
  onClosed?(place: NewAgentPlace, paneId: string): void;
  onClose(): void;
}

function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

type Phase = { readonly type: "editing" } | { readonly type: "working" } | { readonly type: "failed"; readonly message: string };

const whereChoices: readonly { readonly value: NewAgentWhereChoice; readonly title: string }[] = [
  { value: "tab", title: "New tab" },
  { value: "right", title: "Split right" },
  { value: "down", title: "Split down" },
];

/** Never start a probe or delay Start. A live update wins over an outstanding cache read. */
export function useLauncherUsage(enabled = true) {
  const [usage, setUsage] = useState<{ snapshot: UsageDeckSnapshot; prefs: UsageDeckPrefs } | null>(null);
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const bridge = window.herdrDesktop;
    if (!enabled || !bridge?.usageSnapshot || !bridge.usagePrefs) return;
    let active = true;
    let revision = 0;
    const accept = async (snapshot: UsageDeckSnapshot) => {
      const current = ++revision;
      try {
        const prefs = await bridge.usagePrefs!();
        if (active && revision === current) {
          setNowMs(Date.now());
          setUsage({ snapshot, prefs });
        }
      } catch {
        // Usage is optional, including on an older bridge.
      }
    };
    const stop = bridge.onUsageUpdated?.(accept);
    void bridge.usageSnapshot({ cachedOnly: true }).then(snapshot => {
      if (active && !revision) void accept(snapshot);
    }, () => undefined);
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => {
      active = false;
      stop?.();
      clearInterval(timer);
    };
  }, [enabled]);
  return { usage, nowMs };
}

export function NewAgentDialog({
  onFanout,
  places,
  wanted,
  storage,
  splitTarget = null,
  initialWhere = "tab",
  initialFolder,
  exact = false,
  folders = null,
  start,
  progress,
  onShown,
  onStarted,
  onFailed,
  onClosed,
  onClose,
}: NewAgentDialogProps) {
  useEscapeOwner();
  const [key, setKey] = useState<string | null>(() => {
    if (exact && wanted !== null) return placeKey(wanted);
    const first = defaultPlace(places, wanted);
    return first === null ? null : placeKey(first);
  });
  const place = places.find((candidate) => placeKey(candidate) === key) ?? null;
  const [folder, setFolder] = useState(() => initialFolder ?? place?.folder ?? "");
  // "Starts in …" until Change… (or no folder to start in): then the field.
  const [changing, setChanging] = useState(() => (initialFolder ?? place?.folder ?? "").trim() === "");
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // The keys (Return, ↑ ↓, Esc) are the dialog's while no field has focus.
    if (!changing) dialogRef.current?.focus();
  }, []);
  const [kind, setKind] = useState(() => lastKind(storage));
  const [phase, setPhase] = useState<Phase>({ type: "editing" });
  // The step before the pane that has run about a second, named (null: none).
  const [stepLine, setStepLine] = useState<string | null>(null);
  const [whereChoice, setWhereChoice] = useState<NewAgentWhereChoice>(initialWhere);
  // Closed (Escape, Cancel): a start still under way opens nothing.
  const closed = useRef(false);
  // The Model and Effort chosen per machine and agent this time (else the last remembered).
  const [modelChoices, setModelChoices] = useState<Readonly<Record<string, StartChoice>>>({});
  const [modelOpen, setModelOpen] = useState(false);
  const [modelFavourites, setModelFavourites] = useState<ReadonlySet<string>>(() => new Set());
  useSyncExternalStore(modelCatalogStore.subscribe, modelCatalogStore.version, modelCatalogStore.version);

  const connection = place === null ? 0 : handoffStore.life.connection(place.hostId);
  const readStartCommands = () => (place === null ? null : startCommandsStore.get(place.hostId, connection));
  const commands = useSyncExternalStore(startCommandsStore.subscribe, readStartCommands, readStartCommands);
  useEffect(() => {
    if (place !== null) startCommandsStore.load(window.herdrDesktop, place.hostId, connection);
  }, [place?.hostId, connection]);

  const kinds = useMemo(() => newAgentKinds(commands, place?.workspaceId ?? null), [commands, place?.workspaceId]);
  const choice = kinds.find((candidate) => candidate.kind === kind) ?? kinds[0]!;
  const { usage, nowMs } = useLauncherUsage();
  const [profilePicks, setProfilePicks] = useState<Record<string, string>>({});
  const [showAll, setShowAll] = useState(false);
  const [kept, setKept] = useState(false);
  const [switchedFrom, setSwitchedFrom] = useState<string | null>(null);
  const quotas = useMemo(() => usage && place
    ? launcherQuotas(usage.snapshot, usage.prefs, place.local ? "this-mac" : place.hostId, kinds.map(item => item.kind), profilePicks, nowMs)
    : [], [usage, place, kinds, profilePicks, nowMs]);
  const quota = quotas.find(item => item.kind === choice.kind);
  const compact = quotas.some(item => item.window || item.state);
  const primary = (kind: string) => kind === "opencode" || quotas.some(item => item.kind === kind && (item.window || item.state));
  const visibleKinds = compact && !showAll ? kinds.filter(item => primary(item.kind) || item.kind === choice.kind) : kinds;
  const alternative = kept ? undefined : launcherAlternative(quota, quotas);
  const focusDialog = () => dialogRef.current?.focus({ preventScroll: true });
  const chooseKind = (next: string) => {
    setKind(next);
    setKept(false);
    setSwitchedFrom(null);
  };
  const switchAgent = (next: string) => {
    const agent = catalogAgentOf(next);
    if (place && agent) {
      setModelChoices(prev => ({ ...prev, [`${place.hostId}|${agent}`]: { model: null, effort: null } }));
    }
    setSwitchedFrom(choice.kind);
    setKind(next);
    focusDialog();
  };
  // The list scrolls; the kind picked (↑ ↓, or the one kept) stays in view.
  const kindList = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    kindList.current?.querySelector(".na-kind.on")?.scrollIntoView({ block: "nearest" });
  }, [choice.kind, compact, showAll]);
  // A split only beside the focused pane, in its own workspace, while its tab shows fewer than 4.
  const target = splitTarget !== null && place !== null && place.hostId === splitTarget.hostId && place.workspaceId === splitTarget.workspaceId ? splitTarget : null;
  const refusal = target === null ? null : splitRefusal(target.tabPanes);
  const where: NewAgentWhereChoice = target === null || refusal !== null ? "tab" : whereChoice;
  // A split is bound to the pane as the window showed it when the dialog opened.
  const request: NewAgentWhere =
    where === "tab" || target === null ? { type: "tab" } : { type: "split", direction: where, targetPaneId: target.paneId, binding: target.binding };

  // The chosen agent's Model and Effort on this machine.
  const catalogAgent: CatalogAgent | null = choice.kind === "shell" ? null : catalogAgentOf(choice.kind);
  const choiceKey = place === null || catalogAgent === null ? null : `${place.hostId}|${catalogAgent}`;
  const catalog = place === null || catalogAgent === null ? null : modelCatalogStore.view(place.hostId, catalogAgent);
  const catalogModels = catalog?.models ?? [];
  const listed = catalogAgent === null ? [] : listedModels(catalogAgent, catalogModels);
  const remembered = choiceKey === null || place === null || catalogAgent === null ? { model: null, effort: null } : (modelChoices[choiceKey] ?? lastStartChoice(storage, place.hostId, catalogAgent));
  // A remembered model the machine's list no longer names (once it has been read) is the agent's default again.
  const listRead = catalog !== null && catalog.models.length > 0;
  const chosenModel = remembered.model !== null && (!listRead || listed.some((model) => model.id === remembered.model)) ? remembered.model : null;
  // Antigravity CLI's Effort row only for a model that has levels (its level is part of the id it starts with).
  const agyLevels = catalogAgent === "agy" ? (chosenModel === null ? null : effortChoices("agy", catalogModels, chosenModel)) : undefined;
  const levels =
    catalogAgent === null || !startTakesEffort(catalogAgent)
      ? null
      : agyLevels !== undefined
        ? agyLevels === null || agyLevels.levels.length === 0
          ? null
          : agyLevels
        : effortChoices(catalogAgent, catalogModels, chosenModel);
  const chosenEffort = levels === null || remembered.effort === null ? null : listRead ? fallbackEffort(levels, remembered.effort) : remembered.effort;
  const chosen: StartChoice = { model: chosenModel, effort: chosenEffort };
  const chosenLabel = chosenModel === null ? "Agent's default" : (listed.find((model) => model.id === chosenModel)?.label ?? chosenModel);
  // The list is asked for when a remembered choice needs checking, or when you open Model or Effort.
  // Antigravity CLI's at once: whether it has a list at all decides its Model row (an old CLI has none).
  const needsList = remembered.model !== null || remembered.effort !== null || catalogAgent === "agy";
  const loadList = (): void => {
    if (place !== null && catalogAgent !== null) modelCatalogStore.load(place.hostId, catalogAgent);
  };
  // Antigravity CLI's Model row only once its list was read (none read: today's line, plain `agy`).
  const agyNoList = catalogAgent === "agy" && !listRead;
  useEffect(() => {
    // Antigravity CLI's asked again at each opening or choice (the service keeps its own retry bound): a first empty
    // answer is not kept for good.
    if (needsList && (catalog === null || catalogAgent === "agy")) loadList();
    setModelOpen(false);
  }, [choiceKey]);
  const setChoice = (next: StartChoice): void => {
    if (choiceKey !== null) setModelChoices({ ...modelChoices, [choiceKey]: next });
  };
  const pickModel = (id: string | null): void => {
    if (catalogAgent === null) return;
    // The chosen level stays when the new model takes it, else that model's default.
    // Antigravity CLI's from the picked model's own levels (none before a model is picked).
    const effort = !startTakesEffort(catalogAgent) || (catalogAgent === "agy" && id === null) ? null : fallbackEffort(effortChoices(catalogAgent, catalogModels, id), chosen.effort);
    setChoice({ model: id, effort });
  };

  const browse = useFolderBrowse({
    calls: folders,
    hostId: place?.hostId ?? null,
    machine: place?.hostName ?? "the machine",
    local: place?.local === true,
    offline: place === null,
    folder,
    setFolder,
    disabled: phase.type === "working",
  });

  const close = (): void => {
    closed.current = true;
    onClose();
  };

  const go = (): void => {
    if (place === null || phase.type === "working") return;
    setPhase({ type: "working" });
    rememberKind(storage, choice.kind);
    // Antigravity CLI with no list read starts plain, as before (no choice goes, the one remembered stays).
    if (catalogAgent !== null && !agyNoList) rememberStartChoice(storage, place.hostId, catalogAgent, chosen);
    const trimmed = folder.trim();
    const models = catalogAgent === null || agyNoList ? undefined : chosen;
    const startId = newStartId();
    // Its pane shown (the dialog done); a step's line shows once it ran progressAfterMs.
    let shown = false;
    let shownPane = "";
    let stepTimer: ReturnType<typeof setTimeout> | null = null;
    const quiet = (): void => {
      if (stepTimer !== null) clearTimeout(stepTimer);
      stepTimer = null;
    };
    const stop = progress?.((said) => {
      if (said.startId !== startId) return;
      quiet();
      if (said.type === "step") {
        // Another step runs: the line names it only once it, too, ran progressAfterMs.
        setStepLine(null);
        if (said.words !== null) {
          const words = said.words;
          stepTimer = setTimeout(() => {
            if (!closed.current && !shown) setStepLine(words);
          }, progressAfterMs);
        }
        return;
      }
      if (said.type === "closed") {
        if (shown && said.paneId === shownPane) onClosed?.(place, said.paneId);
        return;
      }
      // Closed meanwhile: a start still under way opens nothing.
      if (closed.current || shown) return;
      shown = true;
      shownPane = said.paneId;
      onShown?.(place, said);
    });
    const done = (): void => {
      quiet();
      stop?.();
    };
    start(place, trimmed === "" ? null : trimmed, choice.kind, request, models, startId).then(
      (result) => {
        done();
        if (closed.current && !shown) return;
        // The new pane's chips say the choice at once, until the agent says its own.
        if (models !== undefined && result.start.type !== "noAgent" && result.start.type !== "shell") {
          agentPicks.noteStart(place.hostId, result.paneId, { kind: result.kind, model: models.model, modelLabel: models.model === null || catalogAgent === null ? null : startChipLabel(catalogAgent, catalogModels, models.model), effort: models.effort });
        }
        onStarted(place, result, shown);
      },
      (failure: unknown) => {
        done();
        if (shown) onFailed?.(place, message(failure), shownPane);
        else if (!closed.current) {
          setStepLine(null);
          setPhase({ type: "failed", message: message(failure) });
        }
      },
    );
  };

  const move = (delta: number): void => {
    const index = visibleKinds.findIndex((candidate) => candidate.kind === choice.kind);
    const next = visibleKinds[Math.max(0, Math.min(visibleKinds.length - 1, index + delta))]!;
    chooseKind(next.kind);
  };

  const fanoutReason = !place?.local ? "Worktree fan-out requires This Mac."
    : choice.kind === "shell" ? "Choose an agent to fan out."
    : !folder.trim() ? "Choose a repository folder." : null;
  const fanout = () => {
    if (place && !fanoutReason && phase.type !== "working") onFanout?.(place, folder.trim(), choice.kind);
  };
  const onKeyDown = (event: React.KeyboardEvent): void => {
    // The model picker's own keys while it is open (Esc closes it, not the dialog).
    if (modelOpen) return;
    // The folder list's keys first while it is open (Esc closes it; a second Esc closes the dialog).
    if (!event.nativeEvent.isComposing && browse.key(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && event.shiftKey && (event.metaKey || event.ctrlKey) && !event.altKey) {
      event.preventDefault();
      event.stopPropagation?.();
      if (onFanout && phase.type !== "working" && event.metaKey && !event.ctrlKey) fanout();
      return;
    }
    if (phase.type === "working") return;
    if (event.key === "Enter" && !event.shiftKey) {
      // A focused button (Cancel, a suggestion) does its own thing.
      const target = event.target as { tagName?: string } | null;
      if (target?.tagName === "BUTTON" || target?.tagName === "SELECT") return;
      event.preventDefault();
      go();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const target = event.target as { tagName?: string } | null;
      if (target?.tagName === "SELECT") return;
      event.preventDefault();
      move(event.key === "ArrowDown" ? 1 : -1);
    }
  };

  const working = phase.type === "working";
  const note =
    phase.type === "failed"
      ? `Not started: ${phase.message}`
      : working
        ? (stepLine ?? `Starting ${choice.kind === "shell" ? "a shell" : choice.title}…`)
        : place === null
          ? exact
            ? "That workspace is not available now."
            : "No machine is answering."
          : refusal !== null
            ? `${refusal} ${newAgentNote(choice, place, folder)}`
            : target !== null && where !== "tab"
              ? `Beside ${target.name}, ${where === "right" ? "to the right" : "below"}: ${newAgentNote(choice, place, folder)}`
              : newAgentNote(choice, place, folder);
  const title = place === null ? "New agent" : `New agent in ${place.workspace}`;

  return (
    <>
      <div className="scrim" onClick={close} />
      <div className="dlg na na-v3" role="dialog" aria-label={title} tabIndex={-1} ref={dialogRef} onKeyDown={onKeyDown}>
        <div className="dt">
          {title}
          <span className="sp" />
          <button className="ib" onClick={close} title="Close" aria-label="Close">
            <CloseIcon />
          </button>
        </div>
        <div className="fld">
          <div className="lb">Workspace</div>
          <select
            className="inp"
            value={place === null ? "" : (key ?? "")}
            disabled={working || places.length === 0}
            aria-label="Workspace"
            onChange={(event) => {
              const next = places.find((candidate) => placeKey(candidate) === event.target.value) ?? null;
              setShowAll(false);
              setProfilePicks({});
              chooseKind(choice.kind);
              setKey(next === null ? null : placeKey(next));
              setFolder(next?.folder ?? "");
              setChanging((next?.folder ?? "") === "");
            }}
          >
            {place === null && exact ? <option value="">Not available</option> : null}
            {places.map((candidate) => (
              <option key={placeKey(candidate)} value={placeKey(candidate)}>
                {candidate.hostName} · {candidate.workspace}
              </option>
            ))}
          </select>
        </div>
        <div className="fld">
          <div className="lb">Agent</div>
          <div className="na-kinds" role="radiogroup" aria-label="Agent" ref={kindList}>
            {visibleKinds.map((candidate) => {
              const chip = quotas.find(item => item.kind === candidate.kind);
              const state = chip?.state;
              return (
                <button
                  key={candidate.kind}
                  className={candidate.kind === choice.kind ? "na-kind on" : "na-kind"}
                  role="radio"
                  aria-checked={candidate.kind === choice.kind}
                  data-kind={candidate.kind}
                  disabled={working}
                  title={candidate.detail}
                  data-signed-out={state === "sign in" || undefined}
                  onClick={() => chooseKind(candidate.kind)}
                >
                  {/* The icon titled with the agent's name. */}
                  <span className="ic" title={candidate.kind === "shell" ? "Shell" : agentName(candidate.kind)}>
                    {candidate.kind === "shell" ? <TerminalIcon size={14} /> : <AgentGlyph kind={candidate.kind} size={16} />}
                  </span>
                  <span className="t">
                    {chip?.name ?? candidate.title}
                    {chip || state || candidate.kind === "shell" ? null : <ChatEarlyBadge kind={candidate.kind} />}
                  </span>
                  {chip?.window ? <QuotaChip remaining={chip.window.remainingPercent} hint={chip.resetHint} />
                    : state ? <span className="na-quota-state">{state}</span> : <span className="d">{candidate.detail}</span>}
                </button>
              );
            })}
            {compact && !showAll && visibleKinds.length < kinds.length && (
              <button className="na-more" disabled={working} onClick={() => setShowAll(true)}>More agents</button>
            )}
          </div>
          {switchedFrom ? (
            <div className="na-nudge done" aria-live="polite">
              <span>Switched to {quota?.name ?? choice.title}. Model and effort follow its defaults.</span>
              <button
                type="button"
                disabled={working}
                onClick={() => {
                  chooseKind(switchedFrom);
                  focusDialog();
                }}
              >
                Undo
              </button>
            </div>
          ) : quota?.window && alternative?.window ? (
            <div className="na-nudge" aria-live="polite">
              <span>
                {quota.name} {quota.windowLabel ?? formatCardWindowLabel(quota.window, usage?.prefs.hideEmails ?? true)} window at{" "}
                <b>{formatUsagePercent(quota.window.remainingPercent)} left</b>
                {quota.resetHint ? `, resets in ${quota.resetHint}` : ""}.
              </span>
              <button type="button" className="btn pri" disabled={working} onClick={() => switchAgent(alternative.kind)}>
                Switch to {alternative.name} <span>{formatUsagePercent(alternative.window.remainingPercent)} left</span>
              </button>
              <button
                type="button"
                disabled={working}
                onClick={() => {
                  setKept(true);
                  focusDialog();
                }}
              >
                Keep {quota.name}
              </button>
            </div>
          ) : null}
          {quota && quota.profiles.length >= 2 && (
            <LauncherProfile key={quota.kind} quota={quota} nowMs={nowMs} disabled={working} onPick={id => {
              setProfilePicks(prev => ({ ...prev, [quota.kind]: id }));
              setKept(false);
              setSwitchedFrom(null);
            }} />
          )}
        </div>
        <div className="fld">
          <div className="lb">Where</div>
          <div className="na-where" role="radiogroup" aria-label="Where">
            {whereChoices
              .filter((candidate) => candidate.value === "tab" || target !== null)
              .map((candidate) => (
                <button
                  key={candidate.value}
                  className={candidate.value === where ? "on" : ""}
                  role="radio"
                  aria-checked={candidate.value === where}
                  data-where={candidate.value}
                  disabled={working || (candidate.value !== "tab" && refusal !== null)}
                  title={candidate.value === "tab" ? "A new tab in the workspace" : (refusal ?? `${candidate.title} beside ${target?.name ?? "the focused pane"}`)}
                  onClick={() => setWhereChoice(candidate.value)}
                >
                  {candidate.value === "tab" ? null : <SplitIcon size={13} />}
                  {candidate.title}
                </button>
              ))}
          </div>
        </div>
        {catalogAgent === null ? null : (
          <div className="fld na-models">
            <div className="lb">{levels === null ? "Model" : "Model and effort"}</div>
            {agyNoList || !startTakesModel(catalogAgent) ? (
              <div className="na-mnote">{antigravityNoList}</div>
            ) : (
              <div className="na-mrow">
                <div className="na-mwrap">
                  <button
                    type="button"
                    className={modelOpen ? "inp na-model open" : "inp na-model"}
                    aria-haspopup="dialog"
                    aria-expanded={modelOpen}
                    aria-label={`Model: ${chosenLabel}`}
                    data-model={chosenModel ?? ""}
                    disabled={working || place === null}
                    title={chosenModel === null ? "The agent starts with its own default model" : chosenModel}
                    onClick={() => {
                      if (modelOpen) {
                        setModelOpen(false);
                        return;
                      }
                      loadList();
                      if (place !== null) setModelFavourites(favouriteModels(storage, place.hostId, catalogAgent));
                      setModelOpen(true);
                    }}
                  >
                    <span className="t">{chosenLabel}</span>
                    {chosenModel === null && defaultNote(catalogAgent, catalogModels) !== null ? <span className="d">{defaultNote(catalogAgent, catalogModels)}</span> : null}
                  </button>
                  {modelOpen && place !== null ? (
                    <ModelPicker
                      agent={catalogAgent}
                      view={catalog}
                      models={listed}
                      current={chosenModel}
                      defaultRow={{ ticked: chosenModel === null, note: defaultNote(catalogAgent, catalogModels) }}
                      favourites={modelFavourites}
                      onToggleFavourite={(id) => setModelFavourites(toggleFavourite(storage, place.hostId, catalogAgent, id))}
                      onRefresh={() => modelCatalogStore.refresh(place.hostId, catalogAgent)}
                      onClose={() => {
                        setModelOpen(false);
                        dialogRef.current?.focus();
                      }}
                      onPick={pickModel}
                      placement="below"
                    />
                  ) : null}
                </div>
                {levels === null ? null : (
                  <select
                    className="inp na-effort"
                    aria-label="Effort"
                    value={chosen.effort ?? ""}
                    disabled={working || place === null || levels.levels.length === 0}
                    onFocus={loadList}
                    onMouseDown={loadList}
                    onChange={(event) => setChoice({ model: chosen.model, effort: event.target.value === "" ? null : event.target.value })}
                  >
                    <option value="">{levels.levels.length === 0 ? "No effort level" : "Agent's default effort"}</option>
                    {levels.levels.map((level) => (
                      <option key={level} value={level}>
                        {level === levels.defaultLevel ? `${effortLabel(level)} (model default)` : effortLabel(level)}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
            {catalog?.error !== null && catalog?.error !== undefined && (modelOpen || chosen.model !== null) ? <div className="fb-note">{catalog.error}</div> : null}
          </div>
        )}
        {changing ? (
          <div className="fld">
            <div className="lb">
              Folder on {place?.hostName ?? "the Mac"} <span className="o">optional</span>
            </div>
            <div className="fb-wrap">
              <div className="key-pick">
                <input
                  className="inp mono"
                  value={folder}
                  placeholder={place?.local === true ? "~/code/project, or Choose…" : "Type a folder: / or ~/"}
                  aria-label="Folder"
                  aria-expanded={browse.open}
                  disabled={working}
                  autoFocus
                  spellCheck={false}
                  onChange={(event) => browse.typed(event.target.value)}
                  onBlur={() => browse.close()}
                />
                {chooseButton(browse, working)}
              </div>
              {folderList(browse)}
            </div>
            {browse.chooseNote === null ? null : <div className="fb-note">{browse.chooseNote}</div>}
            {place !== null && place.suggestions.length > 0 ? (
              <div className="nw-recent na-recent">
                {place.suggestions.map((path) => (
                  <button
                    key={path}
                    className={path === folder.trim() ? "nw-row on" : "nw-row"}
                    title={path}
                    aria-label={`Folder ${path}`}
                    disabled={working}
                    onClick={() => {
                      browse.close();
                      setFolder(path);
                    }}
                  >
                    <FolderIcon size={14} />
                    <span className="nm">{path.split("/").filter((part) => part !== "").pop() ?? path}</span>
                    <span className="pa">{path}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="fld">
            <div className="na-in" data-folder={folder.trim()}>
              <FolderIcon size={14} />
              <span className="t">Starts in</span>
              <span className="pa" title={folder.trim()}>
                {folder.trim()}
              </span>
              <span className="dot">·</span>
              <button className="lnk" aria-label="Change the folder" disabled={working} onClick={() => setChanging(true)}>
                Change…
              </button>
            </div>
          </div>
        )}
        <div className="df">
          <span className={phase.type === "failed" ? "note err" : "note"} role="status">
            {note}
          </span>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          {onFanout && (
            <button className="btn" onClick={fanout} disabled={working || fanoutReason !== null}
              title={fanoutReason ?? "Fan out (⌘⇧↵)"} aria-label="Fan out" aria-keyshortcuts="Meta+Shift+Enter">
              Fan out <kbd>⌘⇧↵</kbd>
            </button>
          )}
          <button className="btn pri" onClick={go} disabled={working || place === null}>
            Start <kbd>↩</kbd>
          </button>
        </div>
      </div>
    </>
  );
}
