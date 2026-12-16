// Where a clicked web link opens. Every link travels with the machine whose
// screen showed it (a chat's, a terminal's), because localhost means that
// machine, not this Mac:
// - not a loopback address: opened as it is, in this Mac's default browser;
// - a loopback address shown by This Mac (or a demo machine): opened as it is;
// - a loopback address shown by another machine: its port is forwarded over
//   SSH (port-forward.ts) and the rewritten address (loopback-url.ts) opens
//   here, with a toast that names the forward and offers Stop and Copy;
// - a loopback address with no machine (a window.open the app did not route):
//   not opened, since it would open this Mac's own port as if it were theirs.
// T3 Code's useOpenInSystemBrowser (apps/web/src/browser/useOpenInSystemBrowser.ts).

import { isSafeExternalUrl } from "../shared/external-url";
import type { HostKind, LinkContext, LoopbackFamily, PortForwardNotice, PortForwardView } from "../shared/ipc-contract";
import { forwardedLoopbackUrl, looksLikeLoopbackHostname, parseLoopbackUrl, type LoopbackUrl } from "../shared/loopback-url";
import { withLoopbackFamily } from "./herdr/port-forward";

export interface LinkRouterDeps {
  /** The machine's kind and name, or null when it is not listed. */
  host(hostId: string): { readonly kind: HostKind; readonly name: string } | null;
  /** The forward for the machine's port (the live one, or a new one); rejects with why not. */
  ensureForward(hostId: string, remotePort: number, family?: LoopbackFamily): Promise<PortForwardView>;
  /** Opens an http or https address in the default browser. */
  openExternal(url: string): void;
  /** The toast's notice to the page. */
  notify(notice: PortForwardNotice): void;
}

export type LinkRoute =
  | { readonly kind: "refused" }
  | { readonly kind: "direct"; readonly url: string }
  | { readonly kind: "forwarded"; readonly url: string; readonly forward: PortForwardView }
  | { readonly kind: "failed"; readonly message: string };

/** The address as the platform's parser normalizes it (127.1 becomes 127.0.0.1), or null. */
function normalized(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** The loopback reading of an address: as printed, else as the platform normalizes it. */
function loopbackOf(url: string, parsed: URL | null): LoopbackUrl | null {
  return parseLoopbackUrl(url) ?? (parsed === null ? null : parseLoopbackUrl(parsed.href));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function loopbackFamily(loopback: LoopbackUrl): LoopbackFamily | undefined {
  switch (loopback.hostKind) {
    case "ipv4":
    case "ipv4-other":
      return "ipv4";
    case "ipv6":
      return "ipv6";
    case "name":
    case "wildcard":
      return undefined;
  }
}

/** Opens `url` where it belongs for the machine in `context` (see the top of this file); what it did. */
export async function routeLink(url: string, context: LinkContext, deps: LinkRouterDeps): Promise<LinkRoute> {
  if (!isSafeExternalUrl(url)) return { kind: "refused" };
  const parsed = normalized(url);
  const loopback = loopbackOf(url, parsed);
  const host = context.hostId === undefined ? null : deps.host(context.hostId);
  const thisMachine = host !== null && host.kind !== "ssh";
  if (loopback === null) {
    // A loopback address in a form the forward cannot read still never opens this Mac's port for another machine.
    if (!thisMachine && parsed !== null && looksLikeLoopbackHostname(parsed.hostname)) {
      const message = `Adari did not open ${url}: it points at the other machine's own loopback in a form it cannot forward.`;
      deps.notify({ kind: "failed", message });
      return { kind: "failed", message };
    }
    deps.openExternal(url);
    return { kind: "direct", url };
  }
  if (thisMachine) {
    deps.openExternal(url);
    return { kind: "direct", url };
  }
  if (context.hostId === undefined || host === null) {
    const message = `Adari did not open ${url}: it is not known which machine's localhost it means.`;
    deps.notify({ kind: "failed", message });
    return { kind: "failed", message };
  }
  const family = loopbackFamily(loopback);
  let forward: PortForwardView;
  try {
    forward = await withLoopbackFamily(family, () => deps.ensureForward(context.hostId!, loopback.port, family));
  } catch (error) {
    const message = describe(error);
    deps.notify({ kind: "failed", message });
    return { kind: "failed", message };
  }
  const opened = forwardedLoopbackUrl(loopback, forward.localPort);
  if (opened === null || !isSafeExternalUrl(opened)) {
    const message = `Adari did not open ${url}: its forwarded address could not be made.`;
    deps.notify({ kind: "failed", message });
    return { kind: "failed", message };
  }
  deps.openExternal(opened);
  deps.notify({
    kind: "forwarded",
    hostId: forward.hostId,
    hostLabel: forward.hostLabel || host.name,
    remotePort: forward.remotePort,
    localPort: forward.localPort,
    forwardedUrl: opened,
  });
  return { kind: "forwarded", url: opened, forward };
}
