import XCTest
@testable import HerdrKit

/// LoopbackURL.swift, the twin of desktop/src/shared/loopback-url.ts. The
/// shared table below is the contract: desktop/test/loopback-url.test.ts reads
/// this same literal and runs it against the TypeScript reader, so the two
/// agree on every case byte for byte. `port` is the port the address reaches,
/// `kind` how its host reads, `forwarded` the address rewritten for a forward
/// at local port 4000 (all null when it is not a loopback web address).
final class LoopbackURLTests: XCTestCase {
    static let sharedCases = #"""
    [
      {"url": "http://localhost:3000", "port": 3000, "kind": "name", "forwarded": "http://localhost:4000"},
      {"url": "http://localhost:3000/", "port": 3000, "kind": "name", "forwarded": "http://localhost:4000/"},
      {"url": "http://localhost:3000/app/page?x=1&y=two#frag", "port": 3000, "kind": "name", "forwarded": "http://localhost:4000/app/page?x=1&y=two#frag"},
      {"url": "http://localhost:3000?q=1", "port": 3000, "kind": "name", "forwarded": "http://localhost:4000?q=1"},
      {"url": "http://localhost:3000#top", "port": 3000, "kind": "name", "forwarded": "http://localhost:4000#top"},
      {"url": "https://localhost:8443/secure", "port": 8443, "kind": "name", "forwarded": "https://localhost:4000/secure"},
      {"url": "http://localhost", "port": 80, "kind": "name", "forwarded": "http://localhost:4000"},
      {"url": "https://localhost/", "port": 443, "kind": "name", "forwarded": "https://localhost:4000/"},
      {"url": "HTTP://LOCALHOST:3000/Path", "port": 3000, "kind": "name", "forwarded": "http://LOCALHOST:4000/Path"},
      {"url": "http://LocalHost:3000", "port": 3000, "kind": "name", "forwarded": "http://LocalHost:4000"},
      {"url": "http://localhost.:3000/", "port": 3000, "kind": "name", "forwarded": "http://localhost.:4000/"},
      {"url": "http://app.localhost:5173/", "port": 5173, "kind": "name", "forwarded": "http://app.localhost:4000/"},
      {"url": "http://my-app.dev.localhost:5173/x", "port": 5173, "kind": "name", "forwarded": "http://my-app.dev.localhost:4000/x"},
      {"url": "http://localhost:03000/", "port": 3000, "kind": "name", "forwarded": "http://localhost:4000/"},
      {"url": "http://localhost:65535/", "port": 65535, "kind": "name", "forwarded": "http://localhost:4000/"},
      {"url": "http://localhost:3000/café?é=1", "port": 3000, "kind": "name", "forwarded": "http://localhost:4000/café?é=1"},
      {"url": "http://127.0.0.1:5173/", "port": 5173, "kind": "ipv4", "forwarded": "http://127.0.0.1:4000/"},
      {"url": "http://127.0.0.2:8000/", "port": 8000, "kind": "ipv4-other", "forwarded": "http://127.0.0.1:4000/"},
      {"url": "http://127.255.255.255:8000", "port": 8000, "kind": "ipv4-other", "forwarded": "http://127.0.0.1:4000"},
      {"url": "http://[::1]:8080/", "port": 8080, "kind": "ipv6", "forwarded": "http://[::1]:4000/"},
      {"url": "https://[::1]/", "port": 443, "kind": "ipv6", "forwarded": "https://[::1]:4000/"},
      {"url": "http://[0:0:0:0:0:0:0:1]:8080", "port": 8080, "kind": "ipv6", "forwarded": "http://[0:0:0:0:0:0:0:1]:4000"},
      {"url": "http://[::ffff:127.0.0.1]:3000/", "port": 3000, "kind": "ipv4-other", "forwarded": "http://127.0.0.1:4000/"},
      {"url": "http://0.0.0.0:3000/", "port": 3000, "kind": "wildcard", "forwarded": "http://localhost:4000/"},
      {"url": "http://0.0.0.0", "port": 80, "kind": "wildcard", "forwarded": "http://localhost:4000"},
      {"url": "http://[::]:3000/", "port": 3000, "kind": "wildcard", "forwarded": "http://localhost:4000/"},
      {"url": "https://example.com/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://192.168.1.5:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost.example.com:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhostx:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://-bad.localhost:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://.localhost:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://a..localhost:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://a_b.localhost:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://127.0.0.01:8000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://127.1:8000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://128.0.0.1:8000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://[::2]:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://[::1/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://[::1]x:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "file:///etc/passwd", "port": null, "kind": null, "forwarded": null},
      {"url": "javascript:alert(1)", "port": null, "kind": null, "forwarded": null},
      {"url": "ssh://localhost:22", "port": null, "kind": null, "forwarded": null},
      {"url": "ws://localhost:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "localhost:3000", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost:0/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost:65536/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost:123456/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost:/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost:3a/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost:-1/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://user:pass@localhost:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost@evil.example:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost%2e:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost\\@evil.example/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://lоcalhost:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://local host:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost:3000/a b", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost:3000/\u0007", "port": null, "kind": null, "forwarded": null},
      {"url": "http://localhost:3000/\u007f", "port": null, "kind": null, "forwarded": null},
      {"url": "http://:3000/", "port": null, "kind": null, "forwarded": null},
      {"url": "http://", "port": null, "kind": null, "forwarded": null},
      {"url": "", "port": null, "kind": null, "forwarded": null}
    ]
    """#

    struct SharedCase: Decodable {
        let url: String
        let port: Int?
        let kind: String?
        let forwarded: String?
    }

    static func cases() throws -> [SharedCase] {
        try JSONDecoder().decode([SharedCase].self, from: Data(sharedCases.utf8))
    }

    func testSharedTableMatches() throws {
        let cases = try Self.cases()
        XCTAssertGreaterThan(cases.count, 50)
        for each in cases {
            let parsed = LoopbackURL(each.url)
            XCTAssertEqual(parsed?.port, each.port, "port of \(each.url)")
            XCTAssertEqual(parsed?.hostKind.rawValue, each.kind, "kind of \(each.url)")
            XCTAssertEqual(LoopbackURL.forwardedURL(each.url, localPort: 4000), each.forwarded, "forwarded \(each.url)")
            XCTAssertEqual(LoopbackURL.webPort(each.url), each.port, "webPort of \(each.url)")
        }
    }

    func testPartsOfAnAddress() throws {
        let url = try XCTUnwrap(LoopbackURL("https://LOCALHOST:5173/a?b#c"))
        XCTAssertEqual(url.scheme, "https")
        XCTAssertEqual(url.host, "LOCALHOST")
        XCTAssertEqual(url.port, 5173)
        XCTAssertTrue(url.explicitPort)
        XCTAssertEqual(url.tail, "/a?b#c")
        let bare = try XCTUnwrap(LoopbackURL("http://127.0.0.1"))
        XCTAssertFalse(bare.explicitPort)
        XCTAssertEqual(bare.port, 80)
        XCTAssertEqual(bare.tail, "")
    }

    func testForwardedRefusesAPortThatIsNotOne() throws {
        let url = try XCTUnwrap(LoopbackURL("http://localhost:3000/"))
        XCTAssertNil(url.forwarded(toLocalPort: 0))
        XCTAssertNil(url.forwarded(toLocalPort: 65_536))
        XCTAssertEqual(url.forwarded(toLocalPort: 3000), "http://localhost:3000/")
    }

    func testTooLongIsRefused() {
        let path = String(repeating: "a", count: LoopbackURL.maxLength)
        XCTAssertNil(LoopbackURL("http://localhost:3000/" + path))
        let fits = "http://localhost:3000/"
        XCTAssertNotNil(LoopbackURL(fits + String(repeating: "a", count: LoopbackURL.maxLength - fits.utf16.count)))
    }

    func testHostKinds() {
        XCTAssertEqual(LoopbackURL.hostKind("localhost"), .name)
        XCTAssertEqual(LoopbackURL.hostKind("x.localhost"), .name)
        XCTAssertEqual(LoopbackURL.hostKind("127.0.0.1"), .ipv4)
        XCTAssertEqual(LoopbackURL.hostKind("127.0.0.9"), .ipv4Other)
        XCTAssertEqual(LoopbackURL.hostKind("[::1]"), .ipv6)
        XCTAssertEqual(LoopbackURL.hostKind("0.0.0.0"), .wildcard)
        XCTAssertNil(LoopbackURL.hostKind("::1"))
        XCTAssertNil(LoopbackURL.hostKind("example.com"))
    }

    func testDirectTCPIPRefusalCodes() {
        XCTAssertEqual(CitadelTransport.directTCPIPRejectionCode(describing: "NIOSSHError.channelSetupRejected: Reason: 2 Connection refused"), 2)
        XCTAssertEqual(CitadelTransport.directTCPIPRejectionCode(describing: "NIOSSHError.channelSetupRejected: Reason: 1 administratively prohibited"), 1)
        XCTAssertNil(CitadelTransport.directTCPIPRejectionCode(describing: "NIOSSHError.tcpShutdown"))
        XCTAssertNil(CitadelTransport.directTCPIPRejectionCode(describing: "Reason: x"))
    }

    func testLoopbackLookingHostsTheStrictReaderRefuses() {
        for host in ["localhost", "LOCALHOST", "localhost.", "app.localhost", "127.1", "127.0.0.1.", "0x7f.1", "2130706433",
                     "017700000001", "0.0.0.0", "0", "::1", "[::1]", "0:0:0:0:0:0:0:1", "[0::1]", "::", "::ffff:127.0.0.1",
                     "::ffff:7f00:1", "[::ffff:0.0.0.0]"] {
            XCTAssertTrue(LoopbackURL.looksLikeLoopback(host: host), host)
        }
        for host in ["example.com", "localhost.example.com", "128.0.0.1", "10.0.0.1", "192.168.1.2", "::2", "fe80::1",
                     "::ffff:10.0.0.1", "", "mylocalhost"] {
            XCTAssertFalse(LoopbackURL.looksLikeLoopback(host: host), host)
        }
    }
}
