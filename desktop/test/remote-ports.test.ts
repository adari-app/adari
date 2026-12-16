import { afterEach, describe, expect, it, vi } from "vitest";
import { listeningPorts, parseListeners } from "../src/main/remote-ports";
import { portEntries } from "../src/renderer/components/CommandPalette";

afterEach(() => { vi.unstubAllGlobals(); });

describe("listening ports", () => {
  it("reads lsof IPv4, IPv6 and wildcard endpoints with family preserved and ignores non-listeners", () => {
    const row = (host: string, type = "IPv6") => `My\\x20App 321 user 12u ${type} 0xaa 0t0 TCP ${host} (LISTEN)`;
    expect(parseListeners([row("*:80", "IPv6"), row("*:80", "IPv6"), row("*:80", "IPv4"), row("127.0.0.1:90", "IPv4"), row("[::1]:4000", "IPv6"),
      row("10.1.2.3:22", "IPv4"), row("*:0", "IPv4"), row("*:65536", "IPv4"), row("*:500", "IPv4").replace("LISTEN", "ESTABLISHED")].join("\n"))).toEqual([
      { host: "*", family: "ipv6", port: 80, process: "My App", pid: 321 },
      { host: "*", family: "ipv4", port: 80, process: "My App", pid: 321 },
      { host: "127.0.0.1", family: "ipv4", port: 90, process: "My App", pid: 321 },
      { host: "::1", family: "ipv6", port: 4000, process: "My App", pid: 321 },
    ]);
  });

  it("produces IPv6 and IPv4 URLs for lsof wildcard rows by family", () => {
    const parsed = parseListeners([
      "v6svc 101 user 12u IPv6 0xaa 0t0 TCP *:5173 (LISTEN)",
      "v4svc 102 user 13u IPv4 0xbb 0t0 TCP *:5173 (LISTEN)",
    ].join("\n"));
    const entries = portEntries(parsed.map(p => ({ ...p, hostId: "box", hostName: "Remote" })), ">ports");
    expect(entries).toHaveLength(2);
    const urls = entries.map(e => (e.kind === "action" ? [e.action.label, e.action.portUrl] : []));
    expect(urls).toEqual([
      ["v6svc · 5173", "http://[::1]:5173/"],
      ["v4svc · 5173", "http://127.0.0.1:5173/"],
    ]);
  });

  it("reads ss with and without process permissions, bounded by count", () => {
    const line = (endpoint: string) => `LISTEN 0 128 ${endpoint} *:* users:(("node",pid=123,fd=9))`;
    const ports = parseListeners([line("[::]:8000"), line("0.0.0.0:3000"), "LISTEN 0 123 [::1]:8080 [::]:*", line("192.168.1.2:90")].join("\n"));
    expect(ports.map(p => p.host)).toEqual(["0.0.0.0", "::", "::1"]);
    expect(ports[0]).toMatchObject({ pid: 123, process: "node" });
    expect(ports[2]).toMatchObject({ pid: null, process: null });
    expect(parseListeners(Array.from({ length: 400 }, (_, i) => line("*:" + (i + 1))).join("\n"))).toHaveLength(256);
  });

  it("uses only the bounded existing runner, with ss fallback", async () => {
    const runReadOnlyCommand = vi.fn(async () => "");
    expect(await listeningPorts({ runReadOnlyCommand })).toEqual([]);
    expect(runReadOnlyCommand).toHaveBeenCalledWith(expect.stringMatching(/lsof -nP -iTCP -sTCP:LISTEN.*ss -ltnp/), 65536, expect.any(AbortSignal));
  });

  it("filters by process or port and routes the click with the originating host", () => {
    const openLink = vi.fn();
    vi.stubGlobal("window", { herdrDesktop: { openLink } });
    const ports = [{ hostId: "box", hostName: "Remote", host: "::1", port: 8080, pid: 15, process: "node" }];
    for (const query of [">ports", ">ports 80", "8080", "NODE"]) expect(portEntries(ports, query)).toHaveLength(1);
    expect(portEntries(ports, "ruby")).toHaveLength(0);
    const entry = portEntries(ports, ">ports")[0];
    if (entry?.kind !== "action") throw new Error("missing preview");
    expect(entry.action.portUrl).toBe("http://[::1]:8080/");
    entry.action.onRun();
    expect(openLink).toHaveBeenCalledWith("http://[::1]:8080/", { hostId: "box" });
  });
});
