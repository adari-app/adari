// Two of Chromium's network features, switched off before the app is ready: the Reporting API and Network Error
// Logging.
//
// Both are on by default in the network service of Electron 44.9.3 (Chromium 152.0.7977.167):
// services/network/public/cpp/features.cc, kReporting and kNetworkErrorLogging, FEATURE_ENABLED_BY_DEFAULT; and
// services/network/network_context.cc builds every context with them. With them on, a response that carries
// Report-To, Reporting-Endpoints or NEL headers (the update check's, from GitHub) would have Chromium send reports
// later, on its own schedule, to whatever address that response names. This switches those two off and nothing
// else; it says nothing of Chromium's other services.
//
// Electron reads --disable-features again after the main script's first run
// (shell/browser/electron_browser_main_parts.cc, PostEarlyInitialization), so switching them off at the top of
// main.ts, before app.whenReady, reaches the browser process and the network service it starts
// (test/update-request-electron.test.ts reads the network service's own command line).

/** The Chromium features Adari switches off: the Reporting API and Network Error Logging. */
export const disabledChromiumFeatures = ["Reporting", "NetworkErrorLogging"] as const;

/** The part of Electron's app.commandLine used here. */
export interface ChromiumCommandLine {
  getSwitchValue(name: string): string;
  appendSwitch(name: string, value?: string): void;
}

/**
 * Switches the Reporting API and Network Error Logging off: --disable-features with disabledChromiumFeatures added to
 * any features already listed there (a launch's own --disable-features keeps its entries). Call before the app is
 * ready.
 */
export function switchOffChromiumReporting(commandLine: ChromiumCommandLine): void {
  const listed = commandLine
    .getSwitchValue("disable-features")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const all = [...listed, ...disabledChromiumFeatures.filter((name) => !listed.includes(name))];
  commandLine.appendSwitch("disable-features", all.join(","));
}
