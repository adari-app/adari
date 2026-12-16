// "What leaves your device": Settings › Updates' section (src/shared/settings.ts leavesDevice) is the reviewed text,
// word for word, its figures agree with the update timers (src/main/updates.ts), and the README's section of the same
// name states the same figures. A change to any of them has to change this test too.

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { fakeReact } = await import("./support/fake-hooks");
  const hooks = { ...fakeReact, useLayoutEffect: fakeReact.useEffect };
  return { ...actual, ...hooks, default: { ...actual, ...hooks } };
});

import { catalogBaseUrl } from "../src/main/catalog-service";
import { checkIntervalMs, firstCheckDelayMs } from "../src/main/updates";
import { leavesDevice } from "../src/shared/settings";
import { elements } from "./support/fake-hooks";
import { flush, loadSettings, mountSettings, settingsBridge } from "./support/settings-page";

await loadSettings();

const texts = (tree: unknown): string[] =>
  elements(tree)
    .map((element) => element.props["children"])
    .filter((children): children is string => typeof children === "string");

/** The README's section: from its heading to the next heading of the same level. */
function readmeSection(): string {
  const readme = readFileSync(path.resolve(__dirname, "../../README.md"), "utf8");
  const start = readme.indexOf("\n## What leaves your device\n");
  expect(start, "the README has the section").toBeGreaterThan(0);
  const end = readme.indexOf("\n## ", start + 1);
  return readme.slice(start + 1, end === -1 ? undefined : end).trim();
}

describe("What leaves your device, in the Mac app's Settings", () => {
  it("is the reviewed text", () => {
    expect(leavesDevice).toEqual({
      title: "What leaves your device",
      lead: "Adari has no analytics, tracking, crash reporting, account or server. Chats and terminals come straight from your machines.",
      rows: [
        {
          id: "update-check",
          title: "Update check",
          text: "While \"Check for updates automatically\" is on, the signed app checks GitHub for updates 15 seconds after it opens, then every 30 minutes. GitHub sees your IP address and language setting. The check carries no identifier.",
        },
        {
          id: "model-catalog",
          title: "Model & pricing catalog",
          text: "While automatic catalog refresh is on, Adari checks GitHub (adari-app/adari) for static model and pricing JSON 15 seconds after it opens, then every 30 minutes. Refresh now checks on demand. GitHub sees your IP address. Adari uses ETag caching, sends no identifier and downloads no executable code.",
        },
        {
          id: "feedback",
          title: "Feedback",
          text: "\"Report a problem\" and \"Send feedback\" open a filled-in GitHub issue in your browser. That text reaches GitHub when the page opens. It is posted and public only if you submit it.",
        },
        {
          id: "links",
          title: "Links",
          text: "Links open in your browser. Adari loads no pictures, fonts or scripts from websites.",
        },
        { id: "web-engine", title: "Web engine", text: "Its Reporting API and Network Error Logging are off." },
      ],
    });
  });

  it("says the update check's figures the timers have: the first 15 seconds after it opens, then every 30 minutes", () => {
    expect([firstCheckDelayMs, checkIntervalMs]).toEqual([15_000, 30 * 60_000]);
    const catalog = leavesDevice.rows.find((line) => line.id === "model-catalog")!.text;
    expect(catalog).toContain(new URL(catalogBaseUrl).pathname.split("/").slice(1, 3).join("/"));
    expect(catalog).toContain(`${firstCheckDelayMs / 1_000} seconds after it opens, then every ${checkIntervalMs / 60_000} minutes`);
    const check = leavesDevice.rows.find((line) => line.id === "update-check")!.text;
    expect(check).toContain(`${firstCheckDelayMs / 1_000} seconds after it opens, then every ${checkIntervalMs / 60_000} minutes`);
    expect(readmeSection()).toContain(`${firstCheckDelayMs / 1_000} seconds after it opens, then every ${checkIntervalMs / 60_000} minutes`);
  });

  it("shows on the Updates page, after the update section: its title, its first line and one row for each thing", () => {
    const { bridge } = settingsBridge();
    const run = mountSettings("updates", { bridge });
    const sections = run.all((element) => element.type === "section").map((element) => element.props["data-set-sec"]);
    expect(sections).toEqual(["updates", "leaves", "agent-clis"]);
    const shown = run.find((element) => element.props["data-set-sec"] === "leaves")!;
    const words = texts(shown);
    expect(words.slice(0, 2)).toEqual([leavesDevice.title, leavesDevice.lead]);
    const rows = elements(shown).filter((element) => element.props["data-leaves-row"] !== undefined);
    expect(rows.map((element) => element.props["data-leaves-row"])).toEqual(["update-check", "model-catalog", "feedback", "links", "web-engine"]);
    for (const [index, line] of leavesDevice.rows.entries()) {
      expect(texts(rows[index])).toEqual([line.title, line.text]);
    }
    run.view.unmount();
  });
});

describe("What leaves your device, in the README", () => {
  it("is the reviewed text", () => {
    expect(readmeSection()).toBe(
      [
        "## What leaves your device",
        "",
        "Adari has no analytics, tracking, crash reporting, account or server. Chats and terminals come straight from your machines: This Mac directly, the others over SSH, host keys checked. Adari itself sends your messages, agents' replies and code only to your machines. Your agents still talk to their providers as they do without Adari.",
        "",
        "- **Signed Mac app updates:** Only the signed Mac app asks GitHub for a newer version, 15 seconds after it opens, then every 30 minutes, while \"Check for updates automatically\" is on (see [Updates](#updates)). GitHub sees your IP address and language setting. The check carries no identifier of you or your Mac. A download can show your current version. Settings › General › Updates › \"Check for updates automatically\" turns timed checks off. Checking by hand still works.",
        "- **Model and pricing catalog updates:** Separate from app updates, the Mac app (including unsigned builds you make yourself) checks GitHub (`adari-app/adari`) for static model and pricing JSON 15 seconds after it opens, then every 30 minutes, using ETag caching while \"Refresh model & pricing catalog automatically\" is on (see [Model and price updates](#model-and-price-updates)). GitHub sees your IP address. The request carries no account details, identifier, usage, prompts or code, and downloads no executable code. Turn timed checks off in Settings › Advanced › Catalog updates; **Refresh now** still works on demand.",
        "- **Optional custom quota feeds:** If you configure a custom quota feed URL in Usage settings, Adari also requests the URL you supply (see [Pairing and Usage sync](#pairing-and-usage-sync)).",
        "- **\"Report a problem\" and \"Send feedback\"** open a filled-in GitHub issue outside Adari. It holds versions, build type and chip or device class. A problem report adds any diagnostic counts and records, with times and timings. It holds no message, reply or code. It reaches GitHub when the page opens. It is posted and public only if you submit it.",
        "- **Links** open in your browser, or on the iPhone and iPad in the app that owns them. Neither app loads pictures, fonts or scripts from websites.",
        "- **The Mac app's web engine** has Reporting API and Network Error Logging off.",
        "- **The iPhone and iPad app** has no app update check and, in this version, sends no notifications. For model and pricing catalog updates, it reads the cached catalog from a paired Mac over SSH first, and falls back to GitHub ETag requests only if no paired Mac provides a fresh copy while automatic refresh is on (or when you tap **Refresh now**).",
      ].join("\n"),
    );
  });
});


it("shows the active catalog in Advanced and allows manual refresh from Usage while disabled", async () => {
  const initial = { source: "bundled", fetchedAt: null, lastError: null, refreshing: false, autoRefresh: true };
  const bridge = {
    ...settingsBridge().bridge,
    catalogState: async () => initial,
    setCatalogAutoRefresh: vi.fn(async (on: boolean) => ({ ...initial, autoRefresh: on })),
    refreshCatalogNow: vi.fn(async () => ({ ...initial, source: "github", fetchedAt: Date.now(), autoRefresh: false })),
  };
  const run = mountSettings("advanced", { bridge });
  await flush();
  const toggle = () => run.part("Switch", (p) => p.label === "Refresh model & pricing catalog automatically")!;
  expect(toggle().props.on).toBe(true);
  (toggle().props.onChange as (on: boolean) => void)(false);
  await flush();
  expect(toggle().props.on).toBe(false);
  run.rerender({ section: "usage" });
  const refresh = run.find((el) => el.props.children === "Refresh now")!;
  (refresh.props.onClick as () => void)();
  await flush();
  expect(bridge.refreshCatalogNow).toHaveBeenCalledOnce();
  expect(texts(run.view.tree).some((t) => t.includes("Source: GitHub") && t.includes("Updated"))).toBe(true);
  run.view.unmount();
});
