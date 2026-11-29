// With the Reporting API and Network Error Logging switched off (chromium-switches.ts), the update check still goes
// out. This starts a real Electron main process (node_modules/electron's binary, as updater-load.test.ts does) with a
// temp user-data folder. It switches the two off at the top of its script as main.ts does, then runs the app's
// UpdateController on electron-updater's real Mac updater, whose requests go through Electron's net module
// (Chromium's network stack, the one the switch changes). The feed is a generic one on a listener this test runs on
// 127.0.0.1: nothing leaves this machine. Two checks: both find the newer version, and what arrives is electron-
// updater's GET with the all-zero staging id, no cookie (the first answer sets one) and no other identifier.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { disabledChromiumFeatures } from "../src/main/chromium-switches";
import { anonymousStagingId } from "../src/main/updates";

const root = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

interface Arrived {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
}
const arrived: Arrived[] = [];
const latestMac = ["version: 0.2.0", "files:", "  - url: Adari-0.2.0-arm64.zip", "    sha512: AAAA", "    size: 4", "path: Adari-0.2.0-arm64.zip", "sha512: AAAA", "releaseDate: '2026-11-25T12:00:00.000Z'", ""].join("\n");
const server = http.createServer((request, response) => {
  arrived.push({ method: request.method ?? "", url: request.url ?? "", headers: { ...request.headers } });
  if ((request.url ?? "").startsWith("/feed/latest-mac.yml")) {
    response.writeHead(200, { "content-type": "text/yaml", "set-cookie": "visitor=feed-cookie; Path=/; Max-Age=86400" });
    response.end(latestMac);
    return;
  }
  response.writeHead(404, { "content-type": "text/plain" });
  response.end("Not Found");
});

/** Runs Electron without blocking this process (the listener answers meanwhile); its stdout, stderr and exit code. */
function runElectron(file: string, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(file, [...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => (stdout += data.toString("utf8")));
    child.stderr.on("data", (data: Buffer) => (stderr += data.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
  });
}

// The probe checks the Mac's updater (MacUpdater): off the Mac it is skipped, its listener included.
describe.skipIf(process.platform !== "darwin")("the update check with the Reporting API and Network Error Logging switched off", () => {
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it(
    "electron-updater's own request still goes out, with the all-zero id, no cookie and no other identifier",
    async () => {
      const electron = require("electron") as unknown as string;
      expect(existsSync(electron), `no Electron binary at ${electron}: run npm run ensure:electron once`).toBe(true);
      const scratch = mkdtempSync(path.join(process.env["HERDR_TEST_SCRATCH"] || os.tmpdir(), "update-request-"));
      const app = path.join(scratch, "app");
      const userData = path.join(scratch, "user-data");
      mkdirSync(path.join(app, "dist", "main"), { recursive: true });
      mkdirSync(userData);
      symlinkSync(path.join(root, "node_modules"), path.join(app, "node_modules"), "dir");
      writeFileSync(path.join(app, "package.json"), `${JSON.stringify({ name: "adari-update-request-check", version: "0.1.0", main: "dist/main/probe.cjs" })}\n`);
      const entry = path.join(scratch, "probe.ts");
      writeFileSync(entry, probeSource(path.join(root, "src/main/chromium-switches.ts"), path.join(root, "src/main/updates.ts")));
      await build({
        bundle: true,
        platform: "node",
        format: "cjs",
        target: "node22",
        outExtension: { ".js": ".cjs" },
        external: ["electron", "ssh2", "electron-updater"],
        absWorkingDir: root,
        logLevel: "warning",
        entryPoints: { probe: entry },
        outdir: path.join(app, "dist", "main"),
      });

      const feed = `http://127.0.0.1:${(server.address() as AddressInfo).port}/feed/`;
      const env: NodeJS.ProcessEnv = { ...process.env, ADARI_UPDATE_REQUEST_USER_DATA: userData, ADARI_UPDATE_REQUEST_FEED: feed };
      delete env["ELECTRON_RUN_AS_NODE"];
      arrived.length = 0;
      const run = await runElectron(electron, [app, `--user-data-dir=${userData}`], env, 60_000);
      const line = run.stdout.split("\n").find((text) => text.startsWith("UPDATE-REQUEST "));
      expect(line, `Electron exited ${run.code}: ${run.stderr.slice(-2000)}`).toBeDefined();
      const result = JSON.parse(line!.slice("UPDATE-REQUEST ".length)) as Record<string, unknown>;
      expect(result["error"]).toBeUndefined();

      // The switch was on the browser process's command line when the app was ready.
      expect(String(result["disableFeatures"]).split(",")).toEqual(expect.arrayContaining([...disabledChromiumFeatures]));
      // And on the network service's, the process that makes the requests.
      const network = result["network"] as string[];
      expect(network.length).toBeGreaterThan(0);
      for (const command of network) {
        const disabled = command.split(" ").find((arg) => arg.startsWith("--disable-features="));
        expect(disabled?.slice("--disable-features=".length).split(","), command).toEqual(expect.arrayContaining([...disabledChromiumFeatures]));
      }
      // Both checks found the newer version through electron-updater's real updater.
      expect(result["className"]).toBe("MacUpdater");
      expect(result["first"]).toEqual({ kind: "available", version: "0.2.0" });
      expect(result["second"]).toEqual({ kind: "available", version: "0.2.0" });

      // What arrived: electron-updater's two GETs, nothing else.
      expect(arrived.map((r) => `${r.method} ${r.url.split("?")[0]}`)).toEqual(["GET /feed/latest-mac.yml", "GET /feed/latest-mac.yml"]);
      for (const r of arrived) {
        expect(r.headers["x-user-staging-id"]).toBe(anonymousStagingId);
        expect(r.headers["user-agent"]).toBe("electron-builder");
        expect(r.headers["cookie"]).toBeUndefined();
        expect(r.headers["authorization"]).toBeUndefined();
        expect(Object.keys(r.headers).sort()).toEqual(["accept-encoding", "accept-language", "cache-control", "connection", "host", "sec-fetch-dest", "sec-fetch-mode", "sec-fetch-site", "user-agent", "x-user-staging-id"]);
      }
    },
    90_000,
  );
});

/** The Electron main process: the switch at the top, as main.ts has it; then two checks by the app's controller. */
function probeSource(switches: string, updates: string): string {
  return `
import { app } from "electron";
import { execFileSync } from "node:child_process";
import { switchOffChromiumReporting } from ${JSON.stringify(switches)};
import { UpdateController, loadElectronUpdater, memoryUpdatePrefs } from ${JSON.stringify(updates)};

app.setPath("userData", process.env["ADARI_UPDATE_REQUEST_USER_DATA"]);
switchOffChromiumReporting(app.commandLine);
app.dock?.hide();
const out = (result) => {
  process.stdout.write("UPDATE-REQUEST " + JSON.stringify(result) + "\\n");
  app.exit(0);
};
app.whenReady().then(async () => {
  const log = [];
  let updater = null;
  const feed = { provider: "generic", url: process.env["ADARI_UPDATE_REQUEST_FEED"] };
  const controller = new UpdateController({
    settings: { enabled: true, off: null, feed, feedName: "127.0.0.1", feedUrl: feed.url },
    version: app.getVersion(),
    prefs: memoryUpdatePrefs(),
    confirmInstall: async () => false,
    verifySignature: async () => null,
    // electron-updater checks only in a packaged app unless told to (AppUpdater.isUpdaterActive).
    load: async () => {
      updater = await loadElectronUpdater((line) => log.push(line));
      updater.forceDevUpdateConfig = true;
      return updater;
    },
    log: (line) => log.push(line),
  });
  try {
    const first = await controller.check("manual");
    const second = await controller.check("manual");
    // The network service's own command line (it makes the requests): the features the browser process hands it.
    const network = app
      .getAppMetrics()
      .filter((metric) => metric.serviceName === "network.mojom.NetworkService")
      .map((metric) => execFileSync("/bin/ps", ["-ww", "-o", "command=", "-p", String(metric.pid)], { encoding: "utf8" }).trim());
    out({ disableFeatures: app.commandLine.getSwitchValue("disable-features"), network, className: updater?.constructor.name, first, second, log });
  } catch (error) {
    out({ error: error instanceof Error ? error.name + ": " + error.message : String(error), log });
  }
});
`;
}
