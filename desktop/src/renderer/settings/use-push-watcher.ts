import { useEffect, useState } from "react";

import type { HerdrDesktopBridge, HostView, PushWatcherStatus } from "../../shared/ipc-contract";

export function usePushWatcher(
  bridge: HerdrDesktopBridge,
  hosts: readonly HostView[],
  active: boolean,
  liveHideEmails?: boolean,
) {
  const nonDemoHosts = hosts.filter(h => h.kind !== "demo");
  const enabled = active && nonDemoHosts.length > 0;
  const api = enabled ? bridge.pushWatcher : undefined;
  const [statuses, setStatuses] = useState<PushWatcherStatus[]>([]);
  const [prevEnabled, setPrevEnabled] = useState(enabled);
  const [prefsSession, setPrefsSession] = useState(0);
  const [loadedPrefs, setLoadedPrefs] = useState<{ readonly session: number; readonly hideEmails: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  let session = prefsSession;
  if (enabled !== prevEnabled) {
    setPrevEnabled(enabled);
    if (enabled) {
      session = prefsSession + 1;
      setPrefsSession(session);
    }
  }

  const fetchedHideEmails = loadedPrefs !== null && loadedPrefs.session === session ? loadedPrefs.hideEmails : true;
  const hideEmails = Boolean(liveHideEmails) || fetchedHideEmails;
  const connections = JSON.stringify(nonDemoHosts.map(h => [h.id, h.state]));
  const refresh = () => setVersion(v => v + 1);

  useEffect(() => {
    if (!api) return;
    let live = true;
    void (bridge.usagePrefs?.() ?? Promise.resolve({ hideEmails: false })).then(
      prefs => { if (live) setLoadedPrefs({ session, hideEmails: prefs.hideEmails }); },
      () => undefined,
    );
    return () => { live = false; };
  }, [api, bridge, session]);

  useEffect(() => {
    if (!api || busy !== null) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void api.status().then(values => {
      if (!live) return;
      setStatuses(values);
      if (values.some(v => v.state === "starting")) timer = setTimeout(refresh, 1000);
    }, () => {
      if (live) setError("Could not check watchers. Try refreshing.");
    });
    return () => { live = false; clearTimeout(timer); };
  }, [api, connections, version, busy]);

  async function change(
    id: string,
    action: "start" | "stop" | "remove",
    expectedSavedHostId: string,
    expectedRevision: string,
  ) {
    if (!api || busy !== null || !expectedSavedHostId || !expectedRevision ||
        !nonDemoHosts.some(h => h.id === id && h.state === "connected")) return;
    setBusy(id);
    setError(null);
    try {
      const next = await api[action](id, expectedSavedHostId, expectedRevision);
      setStatuses(old => old.some(s => s.machineId === id) ? old.map(s => s.machineId === id ? next : s) : [...old, next]);
      if (next.lastError) setError(next.lastError);
    } catch {
      setError("Could not update the watcher. Check the connection.");
    } finally {
      setBusy(null);
    }
  }

  return { statuses, hideEmails, busy, error, change, refresh: () => { setError(null); refresh(); } };
}
