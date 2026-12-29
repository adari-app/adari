import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { applyMoshPairingTransport, PairPhoneModal, toggleMachine } from "../src/renderer/components/PairPhoneModal";
import { decodePairing, encodePairing, isRemotePairingHost, pairingJumpHost, pairingPreview, type PairingMachine, type PairingPayload } from "../src/shared/qr-pairing";
import { qrMatrix, qrSvg } from "../src/shared/qr-svg";

const mini: PairingMachine = { label: "Mini", host: "mini.local", user: "dev", backend: "auto" };
const remote: PairingMachine = {
  label: "Café / 東京 🚀", host: "100.64.0.4", port: 2222, user: "ops", backend: "tmux",
  routes: ["vps.example", "fd00::2"], proxyJump: "ops@[fd00::1]:2200", hostKeyFp: "SHA256:" + "A".repeat(42) + "8",
};
// Same wire fixtures as Tests/HerdrKitTests/QRPairingTests.swift.
const one = "adari://pair?v=1&p=eyJtYWNoaW5lcyI6W3siYmFja2VuZCI6ImF1dG8iLCJob3N0IjoibWluaS5sb2NhbCIsImxhYmVsIjoiTWluaSIsInVzZXIiOiJkZXYifV0sInYiOjF9";
const two = "adari://pair?v=1&p=eyJtYWNoaW5lcyI6W3siYmFja2VuZCI6ImF1dG8iLCJob3N0IjoibWluaS5sb2NhbCIsImxhYmVsIjoiTWluaSIsInVzZXIiOiJkZXYifSx7ImJhY2tlbmQiOiJ0bXV4IiwiaG9zdCI6IjEwMC42NC4wLjQiLCJob3N0S2V5RnAiOiJTSEEyNTY6QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBOCIsImxhYmVsIjoiQ2Fmw6kgLyDmnbHkuqwg8J-agCIsInBvcnQiOjIyMjIsInByb3h5SnVtcCI6Im9wc0BbZmQwMDo6MV06MjIwMCIsInJvdXRlcyI6WyJ2cHMuZXhhbXBsZSIsImZkMDA6OjIiXSwidXNlciI6Im9wcyJ9XSwidiI6MX0";
const wire = (input: unknown) => "adari://pair?v=1&p=" + Buffer.from(JSON.stringify(input)).toString("base64url");

function reject(input: unknown) {
  expect(encodePairing(input as PairingPayload)).toBeNull();
  expect(decodePairing(wire(input))).toBeNull();
}

describe("pairing", () => {
  it("matches both Swift vectors byte for byte and strips default ports", () => {
    expect(encodePairing({ v: 1, machines: [{ ...mini, label: " Mini ", port: 22, user: " dev ", host: " mini.local " }] })).toBe(one);
    expect(decodePairing(one)).toEqual({ v: 1, machines: [mini] });
    expect(encodePairing({ v: 1, machines: [mini, remote] })).toBe(two);
    expect(decodePairing(two)).toEqual({ v: 1, machines: [mini, remote] });
  });

  it.each(["password", "passphrase", "privateKey", "key", "secret", "token", "auth", "cookie", "credential", "__proto__", "extra"])(
    "rejects unexpected %s at both levels", key => {
      reject({ v: 1, machines: [mini], [key]: "x" });
      reject({ v: 1, machines: [mini, { ...remote, [key]: "x" }] });
    },
  );

  it("only accepts valid addresses, hops, public fingerprints and schema values", () => {
    for (const change of [
      ...["-flag", "bad host", "a\n", "a/b", "[::1]", "abc..test", ":::", "999.0.0.1", "x".repeat(254)].map(host => ({ host })),
      ...["user:pw@host", "x@y@z", "a:0", "a:65536", "-J", "a,b", "[test]", "a;id"].map(proxyJump => ({ proxyJump })),
      ...[0, -1, 65536, 2.4, null, true, "22"].map(port => ({ port })),
      { label: " " }, { user: "a".repeat(65) }, { label: "🚀".repeat(65) }, { label: "-----BEGIN OPENSSH PRIVATE KEY-----" },
      { routes: ["a", "b", "c", "d"] }, { routes: ["a b"] }, { routes: null }, { backend: "other" }, { hostKeyFp: "SHA256:bad" },
    ]) reject({ v: 1, machines: [{ ...mini, ...change }] });
    for (const input of [null, [], { v: true, machines: [mini] }, { v: 2, machines: [mini] }, { v: 1, machines: [] }]) reject(input);
    for (const backend of ["auto", "herdr", "tmux", "ssh"] as const) {
      const item = { ...mini, backend, host: "::1", port: 65535, label: "🚀".repeat(64), proxyJump: "ops@jump.local:22" };
      expect(decodePairing(encodePairing({ v: 1, machines: [item] })!)).toEqual({ v: 1, machines: [item] });
    }
  });

  it("bounds the complete link and rejects corrupt input", () => {
    const eight = Array(8).fill(mini);
    expect(decodePairing(encodePairing({ v: 1, machines: eight })!)?.machines).toEqual(eight);
    reject({ v: 1, machines: [...eight, mini] });
    const large = { v: 1, machines: Array(4).fill(remote) } as const;
    expect(pairingPreview(large)?.bytes).toBeGreaterThan(1200);
    reject(large);
    for (const uri of ["", one + "=", one + "\n", " " + one, one + "#", one + "&p=", one.replace("1", "2"),
      one.replace("adari:", "https:"), one.replace("pair?", "pair/?"), "adari://pair?v=1&p=_w",
      "adari://pair?v=1&p=A", "a".repeat(1601), one.slice(0, -3)]) expect(decodePairing(uri)).toBeNull();
  });

  it("rejects loopback, wildcard, and IPv4-mapped zero hosts while allowing mapped remote addresses", () => {
    for (const host of [
      "local",
      "localhost",
      "LOCALHOST.",
      "127.0.0.1",
      "0.0.0.0",
      "::1",
      "[::1]",
      "::",
      "[::]",
      "::ffff:127.0.0.1",
      "[::ffff:127.0.0.1]",
      "::ffff:7f00:1",
      "::ffff:0.0.0.0",
      "[::ffff:0.0.0.0]",
      "::FFFF:0.0.0.0",
      "::ffff:0:0",
      "[::ffff:0:0]",
      "[::FFFF:0:0]",
      "0:0:0:0:0:ffff:0.0.0.0",
      "0:0:0:0:0:ffff:0:0",
    ]) {
      expect(isRemotePairingHost(host), host).toBe(false);
    }
    for (const host of ["mini.local", "100.64.0.4", "fd00::1", "[fd00::1]", "::ffff:203.0.113.10", "[::ffff:203.0.113.10]", "::ffff:cb00:710a"]) {
      expect(isRemotePairingHost(host), host).toBe(true);
    }
    expect(pairingJumpHost("ops@[::ffff:0.0.0.0]:22")).toBe("::ffff:0.0.0.0");
    expect(pairingJumpHost("ops@[::ffff:0:0]")).toBe("::ffff:0:0");
    expect(pairingJumpHost("ops@[::ffff:203.0.113.10]:2222")).toBe("::ffff:203.0.113.10");
    expect(pairingJumpHost("ops@gateway:22")).toBe("gateway");
    expect(pairingJumpHost("a,b")).toBeNull();
  });
  it("encodes terminalTransport moshAuto compactly, omits ssh, enforces byte budget, and stays backward compatible", () => {
    const miniMosh: PairingMachine = { ...mini, terminalTransport: "moshAuto" };
    const encodedMosh = encodePairing({ v: 1, machines: [miniMosh] });
    expect(encodedMosh).not.toBeNull();
    const rawJson = Buffer.from(encodedMosh!.slice("adari://pair?v=1&p=".length), "base64url").toString("utf8");
    expect(rawJson).toBe('{"machines":[{"backend":"auto","host":"mini.local","label":"Mini","t":"moshAuto","user":"dev"}],"v":1}');
    expect(decodePairing(encodedMosh!)).toEqual({ v: 1, machines: [miniMosh] });

    // Explicit "ssh" omits "t" and matches the golden legacy URI byte for byte.
    expect(encodePairing({ v: 1, machines: [{ ...mini, terminalTransport: "ssh" }] })).toBe(one);
    expect(decodePairing(one)).toEqual({ v: 1, machines: [mini] });

    // Long-form "terminalTransport": "moshAuto" also decodes cleanly.
    const longForm = wire({ v: 1, machines: [{ backend: "auto", host: "mini.local", label: "Mini", terminalTransport: "moshAuto", user: "dev" }] });
    expect(decodePairing(longForm)).toEqual({ v: 1, machines: [miniMosh] });

    // Unknown future transport values (including empty and >64-char benign strings) default cleanly to SSH.
    for (const unknownTransport of ["ssh", "moshRequired", "futureTransport", "", "   ", "future_transport_" + "x".repeat(60), 42, null, false]) {
      const futureWire = wire({ v: 1, machines: [{ backend: "auto", host: "mini.local", label: "Mini", t: unknownTransport, user: "dev" }] });
      expect(decodePairing(futureWire)).toEqual({ v: 1, machines: [mini] });
    }

    // Identical t and terminalTransport aliases agree cleanly.
    const matchingBoth = wire({
      v: 1,
      machines: [{ backend: "auto", host: "mini.local", label: "Mini", t: "moshAuto", terminalTransport: "moshAuto", user: "dev" }],
    });
    expect(decodePairing(matchingBoth)).toEqual({ v: 1, machines: [miniMosh] });

    // Rejects conflicting alias pairs, unsafe content in either alias, and container values carrying unchecked data.
    for (const badFields of [
      { t: "moshAuto", terminalTransport: "ssh" },
      { t: "ssh", terminalTransport: "moshAuto" },
      { t: "ssh", terminalTransport: "other" },
      { t: "ssh", terminalTransport: "bad\nline" },
      { t: "moshAuto", terminalTransport: "-----BEGIN OPENSSH PRIVATE KEY-----" },
      { t: { bad: "a\nb" } },
      { t: ["moshAuto"] },
      { terminalTransport: { nested: 1 } },
      { t: "bad\u0007bell" },
      { t: "-----BEGIN OPENSSH PRIVATE KEY-----" },
    ]) {
      expect(decodePairing(wire({ v: 1, machines: [{ backend: "auto", host: "mini.local", label: "Mini", ...badFields, user: "dev" }] }))).toBeNull();
    }
    expect(encodePairing({ v: 1, machines: [{ ...mini, terminalTransport: "invalid" as unknown as "ssh" }] })).toBeNull();

    // Byte limit enforcement still holds with moshAuto.
    const oversized: PairingPayload = { v: 1, machines: Array(4).fill({ ...remote, terminalTransport: "moshAuto" as const }) };
    expect(pairingPreview(oversized)?.bytes).toBeGreaterThan(1200);
    expect(encodePairing(oversized)).toBeNull();
  });
});

describe("level M QR", () => {
  it.each([[14, 1], [15, 2], [84, 5], [100, 6], [110, 7], [412, 15], [413, 16], [600, 19], [1200, 29]])(
    "encodes %i bytes at version %i with finder, timing and metadata modules", (length, version) => {
      const input = length === 600
        ? encodePairing({ v: 1, machines: Array.from({ length: 6 }, (_, i) => ({ ...mini, label: "Mini " + i })) })!
        : "x".repeat(length);
      if (length === 600) {
        expect(input.length).toBeGreaterThan(590);
        expect(decodePairing(input)?.machines).toHaveLength(6);
      }
      const matrix = qrMatrix(input);
      const size = 17 + 4 * version;
      expect(matrix.length).toBe(size);
      expect(matrix.every(row => row.length === size)).toBe(true);
      for (const [x, y] of [[0, 0], [size - 7, 0], [0, size - 7]] as const) {
        expect(matrix.slice(y, y + 7).map(row => row.slice(x, x + 7).map(Number).join(""))).toEqual([
          "1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111",
        ]);
      }
      expect(matrix[size - 8]![8]).toBe(true);
      expect(matrix[6]!.slice(8, 13)).toEqual([true, false, true, false, true]);
      let format = 0;
      let copy = 0;
      for (let i = 0; i < 15; i++) {
        const bit = i < 8 ? matrix[i < 6 ? i : i + 1]![8] : matrix[8]![i === 8 ? 7 : 14 - i];
        format |= Number(bit) << i;
        copy |= Number(i < 8 ? matrix[8]![size - 1 - i] : matrix[size - 15 + i]![8]) << i;
      }
      expect(copy).toBe(format);
      expect([0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0]).toContain(format);
      if (version >= 7) {
        let bits = 0;
        for (let i = 0; i < 18; i++) {
          const x = size - 11 + i % 3;
          const y = Math.floor(i / 3);
          expect(matrix[y]![x]).toBe(matrix[x]![y]);
          bits |= Number(matrix[y]![x]) << i;
        }
        expect(bits >> 12).toBe(version);
        if (version === 7) expect(bits).toBe(0x07c94);
      }
      const svg = qrSvg(input);
      expect(svg).toBe(qrSvg(input));
      expect(svg).toContain('viewBox="0 0 ' + (size + 8) + " " + (size + 8) + '"');
      expect(svg).toContain('fill="white"');
      expect(svg).toContain('d="M4 4h7v1H4z');
      expect(svg).not.toContain(input);
    },
  );

  it("sizes by UTF-8 bytes and refuses overflow", () => {
    expect(qrMatrix("🚀".repeat(4))).toHaveLength(25);
    expect(() => qrMatrix("x".repeat(1629))).toThrow(RangeError);
    expect(qrMatrix(two)).toHaveLength(17 + 4 * 16);
  });
});

describe("PairPhoneModal", () => {
  const machines = [{ id: "a", machine: mini }, { id: "b", machine: remote }];
  const render = (items = machines, appStoreUrl?: string) => renderToStaticMarkup(
    createElement(PairPhoneModal, { machines: items, appStoreUrl, onClose: () => {} }),
  );

  it("renders the full selection and capacity, with no active link for an empty or invalid selection", () => {
    const html = render(machines, "https://apps.apple.com/app/id123");
    expect(html).toContain("Pair iPhone or iPad");
    expect(html).toContain("Names and addresses only. No passwords or keys.");
    expect(html).toContain("Get Adari for iPhone &amp; iPad");
    expect(html.match(/checked=""/g)).toHaveLength(2);
    expect(html).toContain(two.length + " / 1200 bytes");
    expect(html).toContain(qrSvg(two));
    expect(render([])).toContain("Add a machine");
    expect(render([{ id: "bad", machine: { ...mini, host: "" } }])).toContain("Check the selected");
    expect(render(machines, "javascript:bad")).not.toContain("javascript:");
  });

  it("selects, deselects and caps at eight machines", () => {
    const both = toggleMachine(["a"], "b");
    expect(both).toEqual(["a", "b"]);
    expect(toggleMachine(both, "a")).toEqual(["b"]);
    expect(toggleMachine(["b"], "b")).toEqual([]);
    const eight = Array.from("abcdefgh");
    expect(toggleMachine(eight, "i")).toEqual(eight);
  });

  it("renders Mosh ready with legacy-compatible default QR, opt-in moshAuto scoped to This Mac, and clear install/no-brew copy", () => {
    const legacyV1Keys = new Set(["backend", "host", "hostKeyFp", "label", "port", "proxyJump", "routes", "user"]);
    const readyStatus = {
      installed: true,
      path: "/opt/homebrew/bin/mosh-server",
      version: "1.4.0",
      brewAvailable: true,
      installInProgress: false,
      lastError: null,
    };
    const verifiedMachines = [
      { id: "a", machine: mini, isThisMac: true },
      { id: "b", machine: remote },
    ];

    // Default mode (opt-in OFF): even with Mosh ready on This Mac, QR omits "t" for legacy v1 iOS compatibility.
    const defaultReadyHtml = renderToStaticMarkup(
      createElement(PairPhoneModal, {
        machines: verifiedMachines,
        initialMoshStatus: readyStatus,
        onClose: () => {},
      }),
    );
    expect(defaultReadyHtml).toContain("Mosh ready on This Mac (1.4.0)");
    expect(defaultReadyHtml).toContain("Include Mosh Auto for ready machines");
    expect(defaultReadyHtml).toContain(two.length + " / 1200 bytes");
    expect(defaultReadyHtml).toContain(qrSvg(two));
    const defaultWireJson = JSON.parse(
      Buffer.from(two.slice("adari://pair?v=1&p=".length), "base64url").toString("utf8"),
    ) as { machines: Record<string, unknown>[] };
    for (const m of defaultWireJson.machines) {
      expect(Object.keys(m).every((key) => legacyV1Keys.has(key))).toBe(true);
      expect("t" in m).toBe(false);
    }

    // Explicit opt-in ON: includes "t":"moshAuto" cleanly for verified This Mac.
    const optInHtml = renderToStaticMarkup(
      createElement(PairPhoneModal, {
        machines: verifiedMachines,
        initialMoshStatus: readyStatus,
        initialIncludeMoshInQr: true,
        onClose: () => {},
      }),
    );
    const moshUri = encodePairing({ v: 1, machines: [{ ...mini, terminalTransport: "moshAuto" }, remote] })!;
    expect(optInHtml).toContain(moshUri.length + " / 1200 bytes");
    expect(optInHtml).toContain(qrSvg(moshUri));

    const installableHtml = renderToStaticMarkup(
      createElement(PairPhoneModal, {
        machines: verifiedMachines,
        initialMoshStatus: {
          installed: false,
          path: null,
          version: null,
          brewAvailable: true,
          installInProgress: false,
          lastError: null,
        },
        onClose: () => {},
      }),
    );
    expect(installableHtml).toContain("Mobile roaming (Mosh) not installed on This Mac");
    expect(installableHtml).toContain("Install via Homebrew");
    expect(installableHtml).toContain(qrSvg(two));

    const noBrewHtml = renderToStaticMarkup(
      createElement(PairPhoneModal, {
        machines: verifiedMachines,
        initialMoshStatus: {
          installed: false,
          path: null,
          version: null,
          brewAvailable: false,
          installInProgress: false,
          lastError: null,
        },
        onClose: () => {},
      }),
    );
    expect(noBrewHtml).toContain("Homebrew is required on This Mac first");
    expect(noBrewHtml).toContain("brew install mosh");
    expect(noBrewHtml).not.toContain("Install via Homebrew");

    // Unavailable status (null) hides the Mosh section cleanly.
    const unavailableHtml = renderToStaticMarkup(
      createElement(PairPhoneModal, {
        machines,
        initialMoshStatus: null,
        onClose: () => {},
      }),
    );
    expect(unavailableHtml).not.toContain("data-pair-mosh");

    // Helper scopes moshAuto strictly to positively identified This Mac entries when opted in,
    // preserves explicit ssh, leaves unrelated remote hosts untouched, and strips transport when opt-in is OFF.
    const explicitSshThisMac: PairingMachine = { ...mini, label: "Mini SSH", terminalTransport: "ssh" };
    const plainRemote: PairingMachine = { label: "Office", host: "dev-0.office.example.com", user: "developer", backend: "auto" };

    // 1. Default OFF strips transport on every machine (universal v1 compatibility).
    expect(
      applyMoshPairingTransport(
        [
          { machine: { ...mini, terminalTransport: "moshAuto" }, isThisMac: true },
          { machine: plainRemote },
        ],
        { moshInstalled: true, includeMosh: false },
      ),
    ).toEqual([mini, plainRemote]);

    // 2. Remote-only with opt-in ON: never upgraded to moshAuto.
    expect(
      applyMoshPairingTransport(
        [{ machine: plainRemote }, { machine: remote }],
        { moshInstalled: true, includeMosh: true, localAddresses: ["100.64.0.99", "studio-mac.local"] },
      ),
    ).toEqual([plainRemote, remote]);

    // 3. Verified-local + mixed + explicit SSH: only verified This Mac without explicit ssh gets moshAuto.
    expect(
      applyMoshPairingTransport(
        [
          { machine: mini, isThisMac: true },
          { machine: explicitSshThisMac, isThisMac: true },
          { machine: plainRemote },
          { machine: { ...mini, proxyJump: "ops@gateway" } },
        ],
        { moshInstalled: true, includeMosh: true, localAddresses: ["mini.local"] },
      ),
    ).toEqual([
      { ...mini, terminalTransport: "moshAuto" },
      explicitSshThisMac,
      plainRemote,
      { ...mini, proxyJump: "ops@gateway" },
    ]);

    // 4. 8-host near-1200-byte remote selection stays under 1,200 bytes even when Mosh is installed locally.
    const eightRemotes = Array.from({ length: 8 }, (_, index) => ({
      machine: {
        label: `Office server ${index}`,
        host: `dev-${index}.office.example.com`,
        user: "developer",
        backend: "auto" as const,
      },
    }));
    const eightResult = applyMoshPairingTransport(eightRemotes, {
      moshInstalled: true,
      includeMosh: true,
      localAddresses: ["my-mac.local", "100.64.0.1"],
    });
    const eightPreview = pairingPreview({ v: 1, machines: eightResult });
    expect(eightPreview).not.toBeNull();
    expect(eightPreview!.bytes).toBeLessThanOrEqual(1200);
    expect(eightPreview!.uri).not.toBeNull();
    expect(eightResult.every((item) => item.terminalTransport === undefined)).toBe(true);
  });
});
