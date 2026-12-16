// Which web addresses point at the machine that printed them, and the address
// rewritten for a port forward (src/shared/loopback-url.ts). The case table is
// the Swift tests' own literal (Tests/HerdrKitTests/LoopbackURLTests.swift
// sharedCases), read here, so both readers are held to the same answers.

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  forwardedHost,
  forwardedLoopbackUrl,
  forwardedText,
  loopbackHostKind,
  loopbackWebPort,
  looksLikeLoopbackHostname,
  maxLoopbackUrlLength,
  parseLoopbackUrl,
} from "../src/shared/loopback-url";
import { extractRawString, repoRoot } from "./support/swift-fixtures";

interface SharedCase {
  readonly url: string;
  readonly port: number | null;
  readonly kind: string | null;
  readonly forwarded: string | null;
}

const swiftSource = readFileSync(path.join(repoRoot, "Tests/HerdrKitTests/LoopbackURLTests.swift"), "utf8");
const sharedCases = JSON.parse(extractRawString(swiftSource, "static let sharedCases = ")) as SharedCase[];

describe("the shared case table (the Swift tests' literal)", () => {
  it("has the table", () => {
    expect(sharedCases.length).toBeGreaterThan(50);
  });

  for (const each of sharedCases) {
    it(`${JSON.stringify(each.url)}: port ${String(each.port)}, ${String(each.kind)}`, () => {
      const parsed = parseLoopbackUrl(each.url);
      expect(parsed?.port ?? null).toBe(each.port);
      expect(parsed?.hostKind ?? null).toBe(each.kind);
      expect(loopbackWebPort(each.url)).toBe(each.port);
      expect(forwardedLoopbackUrl(each.url, 4000)).toBe(each.forwarded);
    });
  }
});

describe("reading a loopback address", () => {
  it("keeps the parts as printed", () => {
    const url = parseLoopbackUrl("https://LOCALHOST:5173/a?b#c")!;
    expect(url).toEqual({ scheme: "https", host: "LOCALHOST", hostKind: "name", port: 5173, explicitPort: true, tail: "/a?b#c" });
    expect(parseLoopbackUrl("http://127.0.0.1")).toEqual({ scheme: "http", host: "127.0.0.1", hostKind: "ipv4", port: 80, explicitPort: false, tail: "" });
  });

  it("refuses an address longer than the limit", () => {
    const head = "http://localhost:3000/";
    expect(parseLoopbackUrl(head + "a".repeat(maxLoopbackUrlLength - head.length))).not.toBeNull();
    expect(parseLoopbackUrl(head + "a".repeat(maxLoopbackUrlLength - head.length + 1))).toBeNull();
  });

  it("refuses what is not a string", () => {
    expect(parseLoopbackUrl(42 as unknown as string)).toBeNull();
  });

  it("names the forwarded host by kind", () => {
    expect(forwardedHost(parseLoopbackUrl("http://[::1]:1/")!)).toBe("[::1]");
    expect(forwardedHost(parseLoopbackUrl("http://127.0.0.5:1/")!)).toBe("127.0.0.1");
    expect(forwardedHost(parseLoopbackUrl("http://0.0.0.0:1/")!)).toBe("localhost");
    expect(forwardedHost(parseLoopbackUrl("http://api.localhost:1/")!)).toBe("api.localhost");
  });

  it("refuses a local port that is not one", () => {
    expect(forwardedLoopbackUrl("http://localhost:3000/", 0)).toBeNull();
    expect(forwardedLoopbackUrl("http://localhost:3000/", 65_536)).toBeNull();
    expect(forwardedLoopbackUrl("http://localhost:3000/", 1.5)).toBeNull();
    expect(forwardedLoopbackUrl("http://localhost:3000/", 3000)).toBe("http://localhost:3000/");
  });

  it("reads host kinds the same way the Swift reader does", () => {
    expect(loopbackHostKind("localhost")).toBe("name");
    expect(loopbackHostKind("x.localhost")).toBe("name");
    expect(loopbackHostKind("127.0.0.1")).toBe("ipv4");
    expect(loopbackHostKind("127.0.0.9")).toBe("ipv4-other");
    expect(loopbackHostKind("[::1]")).toBe("ipv6");
    expect(loopbackHostKind("0.0.0.0")).toBe("wildcard");
    expect(loopbackHostKind("[::ffff:0:0]")).toBe("wildcard");
    expect(loopbackHostKind("[::ffff:0.0.0.0]")).toBe("wildcard");
    expect(loopbackHostKind("[::FFFF:0.0.0.0]")).toBe("wildcard");
    expect(loopbackHostKind("::1")).toBeNull();
    expect(loopbackHostKind("example.com")).toBeNull();
  });
});

describe("the guard for loopback forms the strict reader refuses", () => {
  it("knows the platform parser's normalized loopback hostnames", () => {
    for (const href of [
      "http://127.1:3000/",
      "http://[::ffff:127.0.0.1]:3000/",
      "http://[::ffff:0.0.0.0]:3000/",
      "http://[::ffff:0:0]:3000/",
      "http://[0:0:0:0:0:0:0:1]:3000/",
      "http://[::]:3000/",
    ]) {
      expect(looksLikeLoopbackHostname(new URL(href).hostname), href).toBe(true);
    }
    for (const href of ["https://example.com/", "http://192.168.1.5:3000/", "http://localhost.example.com/", "http://[::ffff:203.0.113.10]:3000/"]) {
      expect(looksLikeLoopbackHostname(new URL(href).hostname), href).toBe(false);
    }
  });
});

describe("the toast's words", () => {
  it("names the machine, its port and the local one", () => {
    expect(forwardedText({ hostLabel: "mini", remotePort: 3000, localPort: 3000 })).toBe("Forwarded mini:3000 to localhost:3000");
    expect(forwardedText({ hostLabel: "studio", remotePort: 5173, localPort: 54_321 })).toBe("Forwarded studio:5173 to localhost:54321");
  });
});
