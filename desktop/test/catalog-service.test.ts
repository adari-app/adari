import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CatalogService, catalogBaseUrl } from "../src/main/catalog-service";
import { bundledModels, bundledPricing, catalogByteLimit } from "../src/shared/dynamic-catalog";
import { firstCheckDelayMs, checkIntervalMs } from "../src/main/updates";

const dirs: string[] = [];
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-"));
  dirs.push(dir);
  const userData = path.join(dir, "data");
  const mirrorDir = path.join(dir, ".adari");
  const mirror = path.join(mirrorDir, "catalog-cache.json");
  const file = path.join(userData, "catalog-state.json");
  const activated = vi.fn();
  const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
    const pricing = String(url).endsWith("pricing.json");
    return Response.json(pricing ? bundledPricing : bundledModels, { headers: { etag: pricing ? '"p"' : '"m"' } });
  });
  const options = { userData, mirrorDir, activated, fetch };
  return { service: new CatalogService(options), options, file, mirror, fetch, activated };
}
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it("coalesces requests, keeps private validators across launches and leaves payloads alone on 304", async () => {
  const { service, options, fetch, activated, file, mirror } = setup();
  expect(service.state()).toMatchObject({ autoRefresh: true, source: "bundled" });
  expect(JSON.parse(fs.readFileSync(mirror, "utf8")).source).toBe("bundled");
  const pending = service.refreshNow();
  expect(service.refreshNow()).toBe(pending);
  expect((await pending).source).toBe("github");
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([catalogBaseUrl + "pricing.json", catalogBaseUrl + "models.json"]);
  for (const [, init] of fetch.mock.calls) expect(init).toMatchObject({ credentials: "omit", method: "GET", redirect: "error", headers: {} });
  expect(activated).toHaveBeenCalledTimes(1);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.statSync(mirror).mode & 0o777).toBe(0o600);
  expect(fs.statSync(path.dirname(mirror)).mode & 0o777).toBe(0o700);
  const mirrorJson = JSON.parse(fs.readFileSync(mirror, "utf8"));
  const expectedMirrorModels = {
    ...bundledModels,
    agents: Object.fromEntries(
      Object.entries(bundledModels.agents).map(([agent, list]) => [
        agent,
        list?.map(({ note: _note, ...rest }) => rest),
      ]),
    ),
  };
  expect(mirrorJson).toEqual({
    schemaVersion: 1, fetchedAt: service.state().fetchedAt, source: "github", pricing: bundledPricing, models: expectedMirrorModels,
  });
  // Optional free-form notes stay out of the shared ~/.adari/catalog-cache.json mirror while remaining in memory.
  expect(JSON.stringify(mirrorJson.models)).not.toContain('"note"');
  expect(service.models.agents.claude?.some((m) => m.note !== undefined)).toBe(true);
  service.setAutoRefresh(false);
  const restored = new CatalogService(options);
  expect(restored.state()).toMatchObject({ autoRefresh: false, source: "github" });
  const inode = fs.statSync(mirror).ino;
  fetch.mockImplementation(async () => new Response(null, { status: 304 }));
  await restored.refreshNow();
  expect(fetch.mock.calls.slice(2).map(([, init]) => init?.headers)).toEqual([{ "If-None-Match": '"p"' }, { "If-None-Match": '"m"' }]);
  expect(fs.statSync(mirror).ino).toBe(inode);
  expect(fs.readdirSync(path.dirname(mirror))).toEqual(["catalog-cache.json"]);
  expect(activated).toHaveBeenCalledTimes(1);
});

it("rejects malformed, oversized and offline responses without replacing the working pair", async () => {
  const { service, fetch, mirror, file } = setup();
  const updated = { ...bundledPricing, updatedAt: "2026-12-14T00:00:00Z" };
  fetch.mockResolvedValueOnce(Response.json(updated, { headers: { etag: '"new"' } }));
  await service.refreshNow();
  const before = fs.readFileSync(mirror, "utf8");
  for (const fail of [
    () => Promise.reject(new Error("/Users/private/account@example.org")),
    async () => new Response("broken"),
    async () => Response.json({ ...bundledPricing, models: [] }),
    async () => new Response(" ".repeat(catalogByteLimit) + JSON.stringify(bundledPricing)),
    async () => Response.json(bundledPricing, { headers: { "Content-Length": String(catalogByteLimit + 1) } }),
    async () => new Response(null, { status: 503 }),
  ]) {
    fetch.mockImplementationOnce(fail);
    expect((await service.refreshNow()).lastError).toContain("Could not refresh");
    expect(service.pricing).toEqual(updated);
    expect(fs.readFileSync(mirror, "utf8")).toBe(before);
    expect(fs.readFileSync(file, "utf8")).not.toContain("account@example.org");
  }
  fetch.mockResolvedValueOnce(Response.json(bundledPricing)).mockResolvedValueOnce(Response.json({ ...bundledModels, command: "unsafe" }));
  await service.refreshNow();
  expect(service.pricing).toEqual(updated);
  expect(JSON.parse(fs.readFileSync(file, "utf8")).pricingEtag).toBe('"new"');
});

it("uses the updater cadence, skips disabled checks and aborts stalled requests in ten seconds", async () => {
  vi.useFakeTimers();
  const { service, fetch } = setup();
  service.start();
  await vi.advanceTimersByTimeAsync(firstCheckDelayMs - 1);
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  service.setAutoRefresh(false);
  await vi.advanceTimersByTimeAsync(checkIntervalMs);
  expect(fetch).toHaveBeenCalledTimes(2);
  service.setAutoRefresh(true);
  await vi.advanceTimersByTimeAsync(checkIntervalMs);
  expect(fetch).toHaveBeenCalledTimes(4);
  service.stop();
  fetch.mockImplementation((_url, init) => new Promise((_ok, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("timeout")));
  }));
  const pending = service.refreshNow();
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await pending).lastError).toContain("Could not refresh");
});

it("declines symlinked mirror directories cleanly and enforces 0700 on pre-existing owned directories", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-sec-"));
  dirs.push(dir);
  const userData = path.join(dir, "data");
  const targetDir = path.join(dir, "target");
  fs.mkdirSync(targetDir, { mode: 0o755 });
  const linkedMirrorDir = path.join(dir, ".adari-link");
  fs.symlinkSync(targetDir, linkedMirrorDir);

  const linkedSvc = new CatalogService({ userData, mirrorDir: linkedMirrorDir });
  expect(fs.existsSync(path.join(targetDir, "catalog-cache.json"))).toBe(false);
  expect(linkedSvc.state().lastError).toContain("Could not save");

  const realMirrorDir = path.join(dir, ".adari-real");
  fs.mkdirSync(realMirrorDir, { mode: 0o755 });
  fs.chmodSync(realMirrorDir, 0o755);
  expect(fs.statSync(realMirrorDir).mode & 0o777).toBe(0o755);
  const realSvc = new CatalogService({ userData: path.join(dir, "data2"), mirrorDir: realMirrorDir });
  expect(realSvc.state().lastError).toBeNull();
  expect(fs.statSync(realMirrorDir).mode & 0o777).toBe(0o700);
  const mirrorFile = path.join(realMirrorDir, "catalog-cache.json");
  expect(fs.statSync(mirrorFile).mode & 0o777).toBe(0o600);
  expect(JSON.stringify(JSON.parse(fs.readFileSync(mirrorFile, "utf8")).models)).not.toContain('"note"');
});
