// Chromium's Reporting API and Network Error Logging are switched off before the app is ready, from one list
// (src/main/chromium-switches.ts). update-request-electron.test.ts runs the same switch in a real Electron with the
// update check.

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { disabledChromiumFeatures, switchOffChromiumReporting, type ChromiumCommandLine } from "../src/main/chromium-switches";

/** A command line as Electron's app.commandLine keeps it: one value per switch, a later append replaces it. */
function commandLine(start: Record<string, string> = {}): ChromiumCommandLine & { readonly switches: Map<string, string>; readonly appends: string[][] } {
  const switches = new Map(Object.entries(start));
  const appends: string[][] = [];
  return {
    switches,
    appends,
    getSwitchValue: (name) => switches.get(name) ?? "",
    appendSwitch: (name, value = "") => {
      appends.push([name, value]);
      switches.set(name, value);
    },
  };
}

describe("the switches Adari sets for Chromium", () => {
  it("are one list: the Reporting API and Network Error Logging", () => {
    expect(disabledChromiumFeatures).toEqual(["Reporting", "NetworkErrorLogging"]);
  });

  it("go into --disable-features, one switch", () => {
    const line = commandLine();
    switchOffChromiumReporting(line);
    expect(line.appends).toEqual([["disable-features", "Reporting,NetworkErrorLogging"]]);
  });

  it("keep the features a launch already disables, and list none twice", () => {
    const line = commandLine({ "disable-features": "SomeFeature, Reporting" });
    switchOffChromiumReporting(line);
    expect(line.switches.get("disable-features")).toBe("SomeFeature,Reporting,NetworkErrorLogging");
    switchOffChromiumReporting(line);
    expect(line.switches.get("disable-features")).toBe("SomeFeature,Reporting,NetworkErrorLogging");
  });

  it("are set by main.ts at the top of the main script, before anything waits for the app to be ready", () => {
    const source = readFileSync(path.resolve(__dirname, "../src/main/main.ts"), "utf8");
    const call = "\nswitchOffChromiumReporting(app.commandLine);\n";
    expect(source.split(call)).toHaveLength(2);
    const at = source.indexOf(call);
    // Top level (not inside a function), ahead of the first whenReady and of the scheme registration that must also
    // come before ready.
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(source.indexOf("app.whenReady()"));
    expect(at).toBeLessThan(source.indexOf("\nregisterSchemePrivileges();\n"));
    expect(source.slice(0, at)).not.toMatch(/\bawait\b|\.then\(/u);
  });
});
