import { useCallback, useEffect, useRef, useState } from "react";

import type { HerdrDesktopBridge, MoshStatus } from "../../shared/ipc-contract";

export const MOSH_INSTALL_POLL_MS = 1_500;

export type MoshStatusBridge = Pick<HerdrDesktopBridge, "moshStatus" | "installMosh">;

export interface UseMoshStatusOptions {
  readonly active: boolean;
  readonly bridge: MoshStatusBridge | undefined;
  readonly initialStatus?: MoshStatus | null;
  readonly formatError?: (failure: unknown) => string;
  readonly onInstalled?: () => void;
}

function defaultFormatError(failure: unknown): string {
  return String(failure instanceof Error ? failure.message : failure).replace(
    /^Error invoking remote method '[^']+': (Error: )?/,
    "",
  );
}

/**
 * Shared read-only Mosh status loader, explicit Homebrew install trigger, and 1,500 ms read-only
 * polling loop while an install is in progress across PairPhoneModal and SettingsPage.
 */
export function useMoshStatus({
  active,
  bridge,
  initialStatus = null,
  formatError = defaultFormatError,
  onInstalled,
}: UseMoshStatusOptions) {
  const [moshStatus, setMoshStatus] = useState<MoshStatus | null>(initialStatus);
  const [moshInstalling, setMoshInstalling] = useState(false);
  const mounted = useRef(true);
  const onInstalledRef = useRef(onInstalled);
  onInstalledRef.current = onInstalled;
  const formatErrorRef = useRef(formatError);
  formatErrorRef.current = formatError;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Read-only status fetch whenever the surface becomes active.
  useEffect(() => {
    if (!active) return;
    const reader = bridge?.moshStatus;
    if (typeof reader !== "function") {
      if (initialStatus === null) setMoshStatus(null);
      return;
    }
    let cancelled = false;
    void reader().then(
      (status) => {
        if (cancelled) return;
        setMoshStatus(status ?? null);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [active, bridge, initialStatus]);

  // Poll read-only moshStatus() every 1,500 ms while an in-flight install is observed.
  // Never calls installMosh() merely to observe an existing run; cancels cleanly on unmount or settlement.
  const inProgress = moshStatus?.installInProgress === true;
  useEffect(() => {
    if (!active || moshInstalling || !inProgress) return;
    const reader = bridge?.moshStatus;
    if (typeof reader !== "function") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const schedule = () => {
      if (cancelled) return;
      timer = setTimeout(() => {
        timer = null;
        void reader().then(
          (next) => {
            if (cancelled) return;
            if (next === null || next === undefined) {
              setMoshStatus(null);
              return;
            }
            setMoshStatus(next);
            if (next.installed) {
              onInstalledRef.current?.();
            }
            if (next.installInProgress) {
              schedule();
            }
          },
          () => {
            if (!cancelled) schedule();
          },
        );
      }, MOSH_INSTALL_POLL_MS);
    };

    schedule();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [active, bridge, inProgress, moshInstalling]);

  const installMosh = useCallback(() => {
    const installer = bridge?.installMosh;
    if (typeof installer !== "function" || moshInstalling || moshStatus?.installInProgress) return;
    setMoshInstalling(true);
    void installer()
      .then(
        (next) => {
          if (!mounted.current) return;
          setMoshStatus(next);
          if (next.installed) {
            onInstalledRef.current?.();
          }
        },
        (failure: unknown) => {
          if (!mounted.current) return;
          const message = formatErrorRef.current(failure);
          setMoshStatus((current) =>
            current === null
              ? { installed: false, path: null, version: null, brewAvailable: true, installInProgress: false, lastError: message }
              : { ...current, installInProgress: false, lastError: message },
          );
        },
      )
      .finally(() => {
        if (mounted.current) setMoshInstalling(false);
      });
  }, [bridge, moshInstalling, moshStatus?.installInProgress]);

  return {
    moshStatus,
    moshInstalling,
    installingNow: moshInstalling || moshStatus?.installInProgress === true,
    installMosh,
  };
}
