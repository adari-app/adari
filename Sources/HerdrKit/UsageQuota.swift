import Foundation

// Shared read-only subscription usage and quota models, parsers, pace math,
// privacy masking, credential stripping, and standalone multi-machine remote
// collector framing for HerdrKit and the iOS/iPadOS app
// (mirrored from desktop/src/shared/usage-quota.ts).
//
// Sources (100% standalone, zero UsageDeck port 8777 auto-detect):
// 1. Antigravity CLI (`agy usage --json`, with plain-text `agy usage` fallback)
//    for default and any user-configured custom/scanned profiles.
// 2. Codex newest session JSONL tail (`token_count` / `rate_limits`) across
//    default and any user-configured custom/scanned profiles, with >24h stale detection.
// 3. Claude Code zero-token headless `get_usage` control request across default
//    and any user-configured custom/scanned `CLAUDE_CONFIG_DIR` profiles.
// 4. Read-only remote incremental spend scanner across all 5 providers
//    (Claude, Codex, Antigravity, Grok, Cursor) with daily trend & cache savings.
// 5. Optional advanced user-configured read-only quota commands or HTTP/HTTPS JSON v1 feed
//    (credential keys stripped, OpenRouter excluded).
//
// No auth files, OAuth tokens, cookies, or credential stores are ever read here.

public enum UsageWindowKind: String, Codable, Equatable, Hashable, Sendable {
    case fiveHour = "5h"
    case weekly = "weekly"
    case other = "other"
}

public enum UsageProviderKind: String, Codable, Equatable, Hashable, CaseIterable, Sendable {
    case agy
    case codex
    case claude
    case grok
    case cursor
    case custom

    public var displayName: String {
        switch self {
        case .agy: return "Antigravity"
        case .codex: return "Codex"
        case .claude: return "Claude"
        case .grok: return "Grok"
        case .cursor: return "Cursor"
        case .custom: return "Custom"
        }
    }

    public var accentHex: String {
        switch self {
        case .claude: return "#d98a5f"
        case .codex: return "#5ec98c"
        case .agy: return "#7c8cff"
        case .grok: return "#c29bff"
        case .cursor: return "#5cd2d6"
        case .custom: return "#9ea4b0"
        }
    }

    public static let configurableAccountProviders: [UsageProviderKind] = [.claude, .codex, .agy, .grok, .cursor]
}

public enum UsageProviderStatus: String, Codable, Equatable, Hashable, Sendable {
    case ok
    case unavailable
    case error
}

public enum UsageQuotaBand: String, Codable, Equatable, Hashable, Sendable {
    case healthy
    case warn
    case critical
}

public enum UsageWindowPaceStatus: String, Codable, Equatable, Hashable, Sendable {
    case capBeforeReset = "cap_before_reset"
    case resetBeforeCap = "reset_before_cap"
}

public enum UsageProviderSourceKind: String, Codable, Equatable, Hashable, Sendable {
    case cli
    case transcript
    case claudeHeadless = "claude-headless"
    case remoteSpend = "remote-spend"
    case customCmd = "custom-cmd"
    case usagedeck
    case feed
    case localSpend = "local-spend"
    case peerHost = "peer-host"
}

public struct UsageDetailRow: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { "\(label):\(value)" }
    public let label: String
    public let value: String

    public init(label: String, value: String) {
        self.label = label
        self.value = value
    }
}

public struct UsageProviderDailyPoint: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { date }
    public let date: String
    public let costUsd: Double
    public let tokens: Int

    public init(date: String, costUsd: Double, tokens: Int) {
        self.date = date
        self.costUsd = costUsd
        self.tokens = tokens
    }
}

public struct UsageDailyCostPoint: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { date }
    public let date: String
    public let totalUsd: Double
    public let totalTokens: Int
    public let byProvider: [UsageProviderKind: Double]

    public init(
        date: String,
        totalUsd: Double,
        totalTokens: Int,
        byProvider: [UsageProviderKind: Double]
    ) {
        self.date = date
        self.totalUsd = totalUsd
        self.totalTokens = totalTokens
        self.byProvider = byProvider
    }
}

public struct UsageTightestSummary: Equatable, Hashable, Sendable {
    public let label: String
    public let band: UsageQuotaBand
    public let remainingPercent: Double

    public init(label: String, band: UsageQuotaBand, remainingPercent: Double) {
        self.label = label
        self.band = band
        self.remainingPercent = remainingPercent
    }
}

public struct UsageQuotaWindow: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let group: String?
    public let windowKind: UsageWindowKind
    public let remainingPercent: Double
    public let usedPercent: Double
    /// Nil when the window has not started (epoch <= 0).
    public let resetsAt: Date?
    public let windowMinutes: Double?
    public let elapsedFraction: Double?
    public let paceStatus: UsageWindowPaceStatus?
    public let paceLabel: String?
    /// The window's readings in its current cycle, oldest first (at most `UsageQuotaConstants.usageWindowHistoryMax`).
    public let history: [UsageWindowSample]?

    public init(
        id: String,
        label: String,
        group: String? = nil,
        windowKind: UsageWindowKind,
        remainingPercent: Double,
        usedPercent: Double,
        resetsAt: Date? = nil,
        windowMinutes: Double? = nil,
        elapsedFraction: Double? = nil,
        paceStatus: UsageWindowPaceStatus? = nil,
        paceLabel: String? = nil,
        history: [UsageWindowSample]? = nil
    ) {
        self.id = id
        self.label = label
        self.group = group
        self.windowKind = windowKind
        self.remainingPercent = remainingPercent
        self.usedPercent = usedPercent
        self.resetsAt = resetsAt
        self.windowMinutes = windowMinutes
        self.elapsedFraction = elapsedFraction
        self.paceStatus = paceStatus
        self.paceLabel = paceLabel
        self.history = history
    }

    /// The same window with its readings replaced.
    public func replacing(history: [UsageWindowSample]?) -> UsageQuotaWindow {
        UsageQuotaWindow(
            id: id, label: label, group: group, windowKind: windowKind, remainingPercent: remainingPercent,
            usedPercent: usedPercent, resetsAt: resetsAt, windowMinutes: windowMinutes, elapsedFraction: elapsedFraction,
            paceStatus: paceStatus, paceLabel: paceLabel, history: history
        )
    }

    /// The same window with its elapsed share and pace words replaced.
    public func replacing(elapsedFraction: Double?, paceStatus: UsageWindowPaceStatus?, paceLabel: String?) -> UsageQuotaWindow {
        UsageQuotaWindow(
            id: id, label: label, group: group, windowKind: windowKind, remainingPercent: remainingPercent,
            usedPercent: usedPercent, resetsAt: resetsAt, windowMinutes: windowMinutes, elapsedFraction: elapsedFraction,
            paceStatus: paceStatus, paceLabel: paceLabel, history: history
        )
    }
}

public struct UsageProviderSnapshot: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let provider: UsageProviderKind
    public let label: String
    public let hostId: String?
    public let hostLabel: String?
    public let account: String?
    public let profileKey: String?
    public let checkedAt: Date
    public let dataUpdatedAt: Date?
    public let stale: Bool?
    public let status: UsageProviderStatus
    public let message: String?
    public let cliVersion: String?
    public let windows: [UsageQuotaWindow]
    public let todayUsd: Double?
    public let yesterdayUsd: Double?
    public let thirtyDaysUsd: Double?
    public let tokens30d: Int?
    public let cacheSavingsUsd: Double?
    public let dailyTrend: [UsageProviderDailyPoint]?
    public let planLabel: String?
    public let extraUsageLabel: String?
    public let resetCreditsCount: Int?
    public let detailRows: [UsageDetailRow]?
    public let sourceKind: UsageProviderSourceKind?
    public let remoteSpendData: RemoteSpendData?
    public let aliasIds: [String]?

    public var allIdentityIds: [String] {
        guard let aliasIds, !aliasIds.isEmpty else { return [id] }
        var out = [id]
        for alias in aliasIds where !out.contains(alias) {
            out.append(alias)
        }
        return out
    }

    public var tokenBuckets: [SpendTokenBucket]? {
        remoteSpendData?.tokenBuckets
    }

    public init(
        id: String,
        provider: UsageProviderKind,
        label: String,
        hostId: String? = nil,
        hostLabel: String? = nil,
        account: String? = nil,
        profileKey: String? = nil,
        checkedAt: Date,
        dataUpdatedAt: Date? = nil,
        stale: Bool? = nil,
        status: UsageProviderStatus,
        message: String? = nil,
        cliVersion: String? = nil,
        windows: [UsageQuotaWindow],
        todayUsd: Double? = nil,
        yesterdayUsd: Double? = nil,
        thirtyDaysUsd: Double? = nil,
        tokens30d: Int? = nil,
        cacheSavingsUsd: Double? = nil,
        dailyTrend: [UsageProviderDailyPoint]? = nil,
        planLabel: String? = nil,
        extraUsageLabel: String? = nil,
        resetCreditsCount: Int? = nil,
        detailRows: [UsageDetailRow]? = nil,
        sourceKind: UsageProviderSourceKind? = nil,
        remoteSpendData: RemoteSpendData? = nil,
        tokenBuckets: [SpendTokenBucket]? = nil,
        aliasIds: [String]? = nil
    ) {
        self.id = id
        self.provider = provider
        self.label = label
        self.hostId = hostId
        self.hostLabel = hostLabel
        self.account = account
        self.profileKey = profileKey
        self.checkedAt = checkedAt
        self.dataUpdatedAt = dataUpdatedAt
        self.stale = stale
        self.status = status
        self.message = message
        self.cliVersion = cliVersion
        self.windows = windows
        self.todayUsd = todayUsd
        self.yesterdayUsd = yesterdayUsd
        self.thirtyDaysUsd = thirtyDaysUsd
        self.tokens30d = tokens30d
        self.cacheSavingsUsd = cacheSavingsUsd
        self.dailyTrend = dailyTrend
        self.planLabel = planLabel
        self.extraUsageLabel = extraUsageLabel
        self.resetCreditsCount = resetCreditsCount
        self.detailRows = detailRows
        self.sourceKind = sourceKind
        if let remoteSpendData {
            self.remoteSpendData = remoteSpendData
        } else if let tokenBuckets, !tokenBuckets.isEmpty {
            let todayKey = UsageQuotaParsers.localDayKeys(for: checkedAt).today
            self.remoteSpendData = RemoteSpendData(todayKey: todayKey, tokenBuckets: tokenBuckets)
        } else {
            self.remoteSpendData = nil
        }
        let cleanedAliases = aliasIds?.filter { !$0.isEmpty && $0 != id }
        self.aliasIds = (cleanedAliases?.isEmpty == false) ? cleanedAliases : nil
    }
}

public struct UsageApiValueProvider: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: UsageProviderKind { provider }
    public let provider: UsageProviderKind
    public let label: String
    public let color: String
    public let todayUsd: Double
    public let yesterdayUsd: Double
    public let thirtyDaysUsd: Double
    public let tokens30d: Int

    public init(
        provider: UsageProviderKind,
        label: String,
        color: String,
        todayUsd: Double,
        yesterdayUsd: Double,
        thirtyDaysUsd: Double,
        tokens30d: Int
    ) {
        self.provider = provider
        self.label = label
        self.color = color
        self.todayUsd = todayUsd
        self.yesterdayUsd = yesterdayUsd
        self.thirtyDaysUsd = thirtyDaysUsd
        self.tokens30d = tokens30d
    }
}

public struct UsageApiValueSummary: Codable, Equatable, Hashable, Sendable {
    public let total30dUsd: Double
    public let todayUsd: Double
    public let yesterdayUsd: Double
    public let totalTokens30d: Int
    public let cacheSavingsUsd: Double?
    public let activeAccountCount: Int
    public let byProvider: [UsageApiValueProvider]
    public let dailyTrend: [UsageDailyCostPoint]

    public init(
        total30dUsd: Double,
        todayUsd: Double,
        yesterdayUsd: Double,
        totalTokens30d: Int = 0,
        cacheSavingsUsd: Double? = nil,
        activeAccountCount: Int = 0,
        byProvider: [UsageApiValueProvider],
        dailyTrend: [UsageDailyCostPoint] = []
    ) {
        self.total30dUsd = total30dUsd
        self.todayUsd = todayUsd
        self.yesterdayUsd = yesterdayUsd
        self.totalTokens30d = totalTokens30d
        self.cacheSavingsUsd = cacheSavingsUsd
        self.activeAccountCount = activeAccountCount
        self.byProvider = byProvider
        self.dailyTrend = dailyTrend
    }
}

public struct UsagePoolSegment: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { accountId }
    public let accountId: String
    public let label: String
    public let remainingPercent: Double
    public let resetsAt: Date?
    public let risk: UsageRunwayRisk?

    public init(accountId: String, label: String, remainingPercent: Double, resetsAt: Date? = nil, risk: UsageRunwayRisk? = nil) {
        self.accountId = accountId
        self.label = label
        self.remainingPercent = remainingPercent
        self.resetsAt = resetsAt
        self.risk = risk
    }
}

public struct UsageProviderPool: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: UsageProviderKind { provider }
    public let provider: UsageProviderKind
    public let label: String
    public let windowKind: UsageWindowKind
    public let windowLabel: String
    public let accountCount: Int
    public let totalRemainingPercent: Int
    public let maxPercent: Int
    public let segments: [UsagePoolSegment]
    /// The account with the most headroom that is not capping (nil when every account is capping).
    public let nextAccountLabel: String?
    public let nextAccountRemainingPercent: Double?

    /// The accounts' mean share left, whole percent.
    public var averageRemainingPercent: Int {
        guard !segments.isEmpty else { return 0 }
        return Int((segments.reduce(0.0) { $0 + $1.remainingPercent } / Double(segments.count)).rounded())
    }

    public init(
        provider: UsageProviderKind,
        label: String,
        windowKind: UsageWindowKind,
        windowLabel: String,
        accountCount: Int,
        totalRemainingPercent: Int,
        maxPercent: Int,
        segments: [UsagePoolSegment],
        nextAccountLabel: String? = nil,
        nextAccountRemainingPercent: Double? = nil
    ) {
        self.provider = provider
        self.label = label
        self.windowKind = windowKind
        self.windowLabel = windowLabel
        self.accountCount = accountCount
        self.totalRemainingPercent = totalRemainingPercent
        self.maxPercent = maxPercent
        self.segments = segments
        self.nextAccountLabel = nextAccountLabel
        self.nextAccountRemainingPercent = nextAccountRemainingPercent
    }
}

public struct UsageScanProgress: Codable, Equatable, Hashable, Sendable {
    public let filesDone: Int
    public let filesTotal: Int

    public init(filesDone: Int, filesTotal: Int) {
        self.filesDone = filesDone
        self.filesTotal = filesTotal
    }
}

public struct UsageDeckSnapshot: Codable, Equatable, Hashable, Sendable {
    public let checkedAt: Date
    public let nextRefreshAt: Date?
    public let providers: [UsageProviderSnapshot]
    public let apiValue: UsageApiValueSummary?
    public let pools: [UsageProviderPool]?
    public let scanProgress: UsageScanProgress?

    public init(
        checkedAt: Date,
        nextRefreshAt: Date? = nil,
        providers: [UsageProviderSnapshot],
        apiValue: UsageApiValueSummary? = nil,
        pools: [UsageProviderPool]? = nil,
        scanProgress: UsageScanProgress? = nil
    ) {
        self.checkedAt = checkedAt
        self.nextRefreshAt = nextRefreshAt
        self.providers = providers
        self.apiValue = apiValue
        self.pools = pools
        self.scanProgress = scanProgress
    }
}

public struct UsageExtraProfile: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let provider: UsageProviderKind
    public let label: String
    public let configDir: String
    public let hostId: String?

    public init(id: String, provider: UsageProviderKind, label: String, configDir: String, hostId: String? = nil) {
        self.id = id
        self.provider = provider
        self.label = label
        self.configDir = configDir
        self.hostId = hostId
    }
}

public struct UsageProfileScanDir: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let provider: UsageProviderKind
    public let parentDir: String
    public let hostId: String?

    public init(id: String, provider: UsageProviderKind, parentDir: String, hostId: String? = nil) {
        self.id = id
        self.provider = provider
        self.parentDir = parentDir
        self.hostId = hostId
    }
}

public struct UsageCustomQuotaCommand: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let command: String
    public let hostId: String?
    public let provider: UsageProviderKind?

    public init(id: String, label: String, command: String, hostId: String? = nil, provider: UsageProviderKind? = nil) {
        self.id = id
        self.label = label
        self.command = command
        self.hostId = hostId
        self.provider = provider
    }
}

/// Host-local identifiers are preserved for spend matching. Commands are
/// descriptive only and never enter the phone's executable preferences.
public struct UsageHostConfigMirrorV1: Codable, Equatable, Sendable {
    public let schemaVersion: Int
    public let writtenAt: Int64
    public let enabledProviders: [String: Bool]
    public let claudeHeadlessProbe: Bool
    public let profileScanDirs: [UsageProfileScanDir]
    public let extraProfiles: [UsageExtraProfile]
    public let customQuotaCommands: [UsageCustomQuotaCommand]

    static let sensitive = #"@|token|secret|password|passwd|cookie|credential|bearer|authorization|api[-_ ]?key|private[-_ ]?key|(?:^|[^A-Za-z0-9])(?:sk|ghp|gho|github_pat|xox[baprs])[-_]|[A-Za-z0-9]{32,}"#
    static let commandPattern = #"^(?:~/|/)?[A-Za-z0-9._/-]+(?: (?:usage|quota|status|--json|--verbose|--format json|--output json))*$"#

    public static func parse(_ raw: String) -> Self? {
        let data = Data(raw.utf8)
        guard data.count <= 65_536,
              let config = try? JSONDecoder().decode(Self.self, from: data),
              config.schemaVersion == 1, (0...9_007_199_254_740_991).contains(config.writtenAt),
              config.enabledProviders.keys.allSatisfy({ UsageProviderKind(rawValue: $0) != nil }),
              config.profileScanDirs.count <= UsageQuotaConstants.maxProfileScanDirs,
              config.extraProfiles.count <= UsageQuotaConstants.maxExtraProfiles,
              config.customQuotaCommands.count <= UsageQuotaConstants.maxCustomCommands,
              let original = try? JSONSerialization.jsonObject(with: data) as? NSDictionary,
              let encoded = try? JSONEncoder().encode(config),
              let projection = try? JSONSerialization.jsonObject(with: encoded) as? NSDictionary,
              original == projection
        else { return nil }
        func clean(_ value: String, _ limit: Int) -> Bool {
            !value.isEmpty && value.utf16.count <= limit && value == value.trimmingCharacters(in: .whitespacesAndNewlines)
                && value.rangeOfCharacter(from: .controlCharacters) == nil
                && value.range(of: sensitive, options: [.caseInsensitive, .regularExpression]) == nil
        }
        func validID(_ value: String) -> Bool {
            clean(value, 128) && value.range(of: #"^[A-Za-z0-9_.:-]+$"#, options: .regularExpression) != nil
        }
        func validPath(_ value: String) -> Bool {
            clean(value, 1024) && UsageQuotaParsers.isSafeProfileDir(value)
                && value.split(separator: "/").contains { $0 != "." && $0 != "~" }
        }
        guard config.profileScanDirs.allSatisfy({
            $0.hostId == nil && $0.provider != .custom && validID($0.id) && validPath($0.parentDir)
        }), config.extraProfiles.allSatisfy({
            $0.hostId == nil && $0.provider != .custom && validID($0.id) && validPath($0.configDir) && clean($0.label, 80)
        }), config.customQuotaCommands.allSatisfy({
            $0.hostId == nil && validID($0.id) && clean($0.label, 80) && clean($0.command, 512)
                && $0.command.range(of: commandPattern, options: .regularExpression) != nil
        }) else { return nil }
        return config
    }

    public static func normalizedPathKey(_ provider: UsageProviderKind, _ path: String) -> String {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let leadingSlash = trimmed.hasPrefix("/") ? "/" : ""
        let parts = trimmed.split(separator: "/").filter { $0 != "." }
        return provider.rawValue + ":" + leadingSlash + parts.joined(separator: "/")
    }

    public func applying(to local: UsageDeckPrefs, hostId: String, aliases: [UsageProfileAlias] = []) -> UsageDeckPrefs {
        var result = local
        for kind in UsageProviderKind.allCases where enabledProviders[kind.rawValue] == false {
            result.enabledProviders[kind] = false
        }
        result.claudeHeadlessProbe = local.claudeHeadlessProbe && claudeHeadlessProbe
        func applies(_ id: String?) -> Bool { id == nil || id == "" || id == "*" || id == hostId }
        var scans = Set(local.profileScanDirs.filter { applies($0.hostId) }.map { Self.normalizedPathKey($0.provider, $0.parentDir) })
        var extras = Set(local.extraProfiles.filter { applies($0.hostId) }.map { Self.normalizedPathKey($0.provider, $0.configDir) })
        let aliasedScanWire = Set(aliases.filter(\.isScan).map { "\($0.provider.rawValue):\($0.wireId)" })
        let aliasedExtraWire = Set(aliases.filter { !$0.isScan }.map { "\($0.provider.rawValue):\($0.wireId)" })
        result.profileScanDirs += profileScanDirs.filter {
            !aliasedScanWire.contains("\($0.provider.rawValue):\($0.id)")
                && scans.insert(Self.normalizedPathKey($0.provider, $0.parentDir)).inserted
        }
        result.extraProfiles += extraProfiles.filter {
            !aliasedExtraWire.contains("\($0.provider.rawValue):\($0.id)")
                && extras.insert(Self.normalizedPathKey($0.provider, $0.configDir)).inserted
        }
        return result
    }
}

public struct UsageDeckPrefs: Codable, Equatable, Hashable, Sendable {
    public var hideEmails: Bool
    public var enabledProviders: [UsageProviderKind: Bool]
    public var hiddenAccountIds: [String]
    public var accountNicknames: [String: String]
    public var extraProfiles: [UsageExtraProfile]
    public var profileScanDirs: [UsageProfileScanDir]
    public var customQuotaCommands: [UsageCustomQuotaCommand]
    public var feedUrl: String?
    public var autoRefreshMinutes: Int
    public var claudeHeadlessProbe: Bool
    public var includeThisMac: Bool

    public static let `default` = UsageDeckPrefs(
        hideEmails: false,
        enabledProviders: Dictionary(uniqueKeysWithValues: UsageProviderKind.allCases.map { ($0, true) }),
        hiddenAccountIds: [],
        accountNicknames: [:],
        extraProfiles: [],
        profileScanDirs: [],
        customQuotaCommands: [],
        feedUrl: nil,
        autoRefreshMinutes: UsageQuotaConstants.defaultAutoRefreshMinutes,
        claudeHeadlessProbe: true,
        includeThisMac: false
    )

    public init(
        hideEmails: Bool = false,
        enabledProviders: [UsageProviderKind: Bool] = Dictionary(uniqueKeysWithValues: UsageProviderKind.allCases.map { ($0, true) }),
        hiddenAccountIds: [String] = [],
        accountNicknames: [String: String] = [:],
        extraProfiles: [UsageExtraProfile] = [],
        profileScanDirs: [UsageProfileScanDir] = [],
        customQuotaCommands: [UsageCustomQuotaCommand] = [],
        feedUrl: String? = nil,
        autoRefreshMinutes: Int = UsageQuotaConstants.defaultAutoRefreshMinutes,
        claudeHeadlessProbe: Bool = true,
        includeThisMac: Bool = false
    ) {
        self.hideEmails = hideEmails
        self.enabledProviders = enabledProviders
        self.hiddenAccountIds = hiddenAccountIds
        self.accountNicknames = accountNicknames
        self.extraProfiles = extraProfiles
        self.profileScanDirs = profileScanDirs
        self.customQuotaCommands = customQuotaCommands
        self.feedUrl = feedUrl
        self.autoRefreshMinutes = autoRefreshMinutes == 0 ? 0 : min(1440, max(1, autoRefreshMinutes))
        self.claudeHeadlessProbe = claudeHeadlessProbe
        self.includeThisMac = includeThisMac
    }

    private enum CodingKeys: String, CodingKey {
        case hideEmails
        case enabledProviders
        case hiddenAccountIds
        case accountNicknames
        case extraProfiles
        case profileScanDirs
        case customQuotaCommands
        case feedUrl
        case autoRefreshMinutes
        case claudeHeadlessProbe
        case includeThisMac
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let def = UsageDeckPrefs.default
        self.hideEmails = try c.decodeIfPresent(Bool.self, forKey: .hideEmails) ?? def.hideEmails
        self.enabledProviders = try c.decodeIfPresent([UsageProviderKind: Bool].self, forKey: .enabledProviders) ?? def.enabledProviders
        self.hiddenAccountIds = try c.decodeIfPresent([String].self, forKey: .hiddenAccountIds) ?? def.hiddenAccountIds
        self.accountNicknames = try c.decodeIfPresent([String: String].self, forKey: .accountNicknames) ?? def.accountNicknames
        let rawExtra = try c.decodeIfPresent([UsageExtraProfile].self, forKey: .extraProfiles) ?? []
        self.extraProfiles = rawExtra.filter { UsageQuotaParsers.isSafeProfileDir($0.configDir) && UsageProviderKind.configurableAccountProviders.contains($0.provider) }
        let rawScans = try c.decodeIfPresent([UsageProfileScanDir].self, forKey: .profileScanDirs) ?? []
        self.profileScanDirs = rawScans.filter { UsageQuotaParsers.isSafeProfileDir($0.parentDir) && UsageProviderKind.configurableAccountProviders.contains($0.provider) }
        let rawCmds = try c.decodeIfPresent([UsageCustomQuotaCommand].self, forKey: .customQuotaCommands) ?? []
        self.customQuotaCommands = rawCmds.filter { UsageQuotaParsers.isSafeCustomCommand($0.command) }
        self.feedUrl = try c.decodeIfPresent(String.self, forKey: .feedUrl)
        let rawMins = try c.decodeIfPresent(Int.self, forKey: .autoRefreshMinutes) ?? def.autoRefreshMinutes
        self.autoRefreshMinutes = rawMins == 0 ? 0 : min(1440, max(1, rawMins))
        self.claudeHeadlessProbe = try c.decodeIfPresent(Bool.self, forKey: .claudeHeadlessProbe) ?? def.claudeHeadlessProbe
        self.includeThisMac = try c.decodeIfPresent(Bool.self, forKey: .includeThisMac) ?? def.includeThisMac
    }

    public func isProviderEnabled(_ kind: UsageProviderKind) -> Bool {
        enabledProviders[kind] ?? true
    }
}

public struct UsageQuotaHistoryPoint: Codable, Equatable, Hashable, Sendable {
    public let capturedAt: Date
    public let resetsAt: Date
    public let usedPercent: Double

    public init(capturedAt: Date, resetsAt: Date, usedPercent: Double) {
        self.capturedAt = capturedAt
        self.resetsAt = resetsAt
        self.usedPercent = usedPercent
    }
}

/// One reading of a window's used share, kept on the window for its burn (same cycle only).
public struct UsageWindowSample: Codable, Equatable, Hashable, Sendable {
    public let capturedAt: Date
    public let usedPercent: Double

    public init(capturedAt: Date, usedPercent: Double) {
        self.capturedAt = capturedAt
        self.usedPercent = usedPercent
    }
}

/// How a window's runway reads: safe, watch (ends its cycle at 80% or more), or cap (capped or capping before reset).
public enum UsageRunwayRisk: String, Codable, Equatable, Hashable, Sendable {
    case safe
    case watch
    case cap
}

public enum UsageRunwayStatus: String, Codable, Equatable, Hashable, Sendable {
    case capped
    case capBeforeReset = "cap_before_reset"
    case safeThroughReset = "safe_through_reset"
    case early
    case noReset = "no_reset"
    case resetPassed = "reset_passed"
}

/// Where a burn rate came from: the window's own readings, its average since it opened, or nowhere yet.
public enum UsageBurnSource: String, Codable, Equatable, Hashable, Sendable {
    case history
    case average
    case none
}

/// Where a window is headed now. Every figure is finite and in range.
public struct UsageWindowRunway: Equatable, Hashable, Sendable {
    public let status: UsageRunwayStatus
    public let risk: UsageRunwayRisk
    public let usedPercent: Double
    public let elapsedFraction: Double?
    /// Percent of the window per hour.
    public let burnPctPerHour: Double?
    public let burnSource: UsageBurnSource
    /// The used percent at the reset (100 when it caps first).
    public let projectedUsedPercent: Double?
    /// The projection reaches 100% before the reset.
    public let overrun: Bool
    public let capInSeconds: TimeInterval?
    public let resetInSeconds: TimeInterval?
    /// "Capped", "Cap in 2h 10m", "Safe through reset", "Early in window", "No reset time", "Reset since last read".
    public let headline: String

    public init(
        status: UsageRunwayStatus,
        risk: UsageRunwayRisk,
        usedPercent: Double,
        elapsedFraction: Double? = nil,
        burnPctPerHour: Double? = nil,
        burnSource: UsageBurnSource = .none,
        projectedUsedPercent: Double? = nil,
        overrun: Bool = false,
        capInSeconds: TimeInterval? = nil,
        resetInSeconds: TimeInterval? = nil,
        headline: String
    ) {
        self.status = status
        self.risk = risk
        self.usedPercent = usedPercent
        self.elapsedFraction = elapsedFraction
        self.burnPctPerHour = burnPctPerHour
        self.burnSource = burnSource
        self.projectedUsedPercent = projectedUsedPercent
        self.overrun = overrun
        self.capInSeconds = capInSeconds
        self.resetInSeconds = resetInSeconds
        self.headline = headline
    }
}

/// One window of one account, ranked by runway.
public struct UsageRunwayRow: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { key }
    public let key: String
    public let providerId: String
    public let provider: UsageProviderKind
    public let providerName: String
    /// Follows Hide emails and nicknames.
    public let accountTitle: String
    public let planLabel: String?
    public let hostId: String?
    public let hostLabel: String?
    public let window: UsageQuotaWindow
    public let windowName: String
    public let runway: UsageWindowRunway
    public let stale: Bool
}

/// A point on the burn chart: x 0...1 across the window's cycle, y 0...100 used.
public struct UsageBurnChartPoint: Equatable, Hashable, Sendable {
    public let x: Double
    public let y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }
}

/// The burn chart of one window: a stepped line of its readings, the projection, and the now and reset rules.
public struct UsageBurnChart: Equatable, Sendable {
    public enum State: String, Equatable, Sendable {
        case ready
        case warming
    }

    public let state: State
    public let sampleCount: Int
    public let start: Date
    public let end: Date
    public let steps: [UsageBurnChartPoint]
    public let samples: [UsageBurnChartPoint]
    public let projectionFrom: UsageBurnChartPoint?
    public let projectionTo: UsageBurnChartPoint?
    /// The stretch past the cap before the reset (x from, x to).
    public let overrunFromX: Double?
    public let overrunToX: Double?
    public let nowX: Double
    public let resetX: Double?
}

/// Readings of each window kept between loads (same as the Mac's usage history cache): per account and window,
/// 14 days, at most 64 points, one per minute unless the reading changed.
public struct UsageQuotaHistoryBook: Codable, Equatable, Sendable {
    public static let maxPointsPerWindow = 64
    public static let retentionSeconds: TimeInterval = 14 * 24 * 60 * 60
    public static let maxWindows = 512

    public private(set) var windows: [String: [UsageQuotaHistoryPoint]]

    public init(windows: [String: [UsageQuotaHistoryPoint]] = [:]) {
        self.windows = windows
    }

    public static func key(providerId: String, windowId: String) -> String {
        "\(providerId):\(windowId)"
    }

    public func points(providerId: String, windowId: String) -> [UsageQuotaHistoryPoint] {
        windows[Self.key(providerId: providerId, windowId: windowId)] ?? []
    }

    /// Records a live reading (windows with a reset only); a repeat within a minute of the same reading is skipped.
    public mutating func record(providerId: String, window: UsageQuotaWindow, capturedAt: Date, now: Date) {
        guard let resetsAt = window.resetsAt, window.usedPercent.isFinite else { return }
        let key = Self.key(providerId: providerId, windowId: window.id)
        var list = windows[key] ?? []
        if let last = list.last,
           abs(capturedAt.timeIntervalSince(last.capturedAt)) < 60,
           last.usedPercent == window.usedPercent,
           last.resetsAt == resetsAt
        {
            return
        }
        let cutoff = now.addingTimeInterval(-Self.retentionSeconds)
        list = list.filter { $0.capturedAt >= cutoff }
        list.append(UsageQuotaHistoryPoint(capturedAt: capturedAt, resetsAt: resetsAt, usedPercent: window.usedPercent))
        windows[key] = Array(list.suffix(Self.maxPointsPerWindow))
    }

    /// Drops windows with no reading inside the retention, then the oldest windows past `maxWindows`.
    public mutating func prune(now: Date) {
        let cutoff = now.addingTimeInterval(-Self.retentionSeconds)
        windows = windows.compactMapValues { list in
            let kept = list.filter { $0.capturedAt >= cutoff }
            return kept.isEmpty ? nil : kept
        }
        if windows.count > Self.maxWindows {
            let newestFirst = windows.sorted { ($0.value.last?.capturedAt ?? .distantPast) > ($1.value.last?.capturedAt ?? .distantPast) }
            windows = Dictionary(uniqueKeysWithValues: newestFirst.prefix(Self.maxWindows).map { ($0.key, $0.value) })
        }
    }
}

public struct UsageAccountDisplay: Equatable, Sendable {
    public let title: String
    public let subtitle: String?
    public let planLabel: String?
    public let isMasked: Bool

    public init(title: String, subtitle: String? = nil, planLabel: String? = nil, isMasked: Bool = false) {
        self.title = title
        self.subtitle = subtitle
        self.planLabel = planLabel
        self.isMasked = isMasked
    }
}

public enum UsageFeedURLValidation: Equatable, Sendable {
    case valid(URL?)
    case invalid(String)
}

public struct UsageFeedError: Error, LocalizedError, Equatable, Sendable {
    public let message: String

    public init(_ message: String) {
        self.message = message
    }

    public var errorDescription: String? { message }
}

public struct UsageSpendResult: Equatable, Sendable {
    public let profiles: [ParsedRemoteSpendProfile]
    public let total30dUsd: Double?
    public let todayUsd: Double?
    public let yesterdayUsd: Double?
    public let totalTokens30d: Int?
    public let cacheSavingsUsd: Double?
    public let dailyTrend: [UsageDailyCostPoint]?
    public let partial: UsageScanProgress?

    public init(
        profiles: [ParsedRemoteSpendProfile],
        total30dUsd: Double? = nil,
        todayUsd: Double? = nil,
        yesterdayUsd: Double? = nil,
        totalTokens30d: Int? = nil,
        cacheSavingsUsd: Double? = nil,
        dailyTrend: [UsageDailyCostPoint]? = nil,
        partial: UsageScanProgress? = nil
    ) {
        self.profiles = profiles
        self.total30dUsd = total30dUsd
        self.todayUsd = todayUsd
        self.yesterdayUsd = yesterdayUsd
        self.totalTokens30d = totalTokens30d
        self.cacheSavingsUsd = cacheSavingsUsd
        self.dailyTrend = dailyTrend
        self.partial = partial
    }
}

public struct UsagePeerHostSnapshotV1: Equatable, Sendable {
    public let schemaVersion: Int
    public let writtenAt: String
    public let hostLabel: String?
    public let providers: [UsageProviderSnapshot]
    public let hostSpend: UsageSpendResult?
    public let providerErrors: [UsageProviderKind: String]?

    public init(
        schemaVersion: Int = 1,
        writtenAt: String,
        hostLabel: String? = nil,
        providers: [UsageProviderSnapshot],
        hostSpend: UsageSpendResult? = nil,
        providerErrors: [UsageProviderKind: String]? = nil
    ) {
        self.schemaVersion = schemaVersion
        self.writtenAt = writtenAt
        self.hostLabel = hostLabel
        self.providers = providers
        self.hostSpend = hostSpend
        self.providerErrors = providerErrors
    }
}

public struct ParsedPeerHostSnapshot: Equatable, Sendable {
    public let schemaVersion: Int
    public let writtenAt: String
    public let hostLabel: String?
    public let ageSeconds: TimeInterval
    public let isFresh: Bool
    public let isUsableFallback: Bool
    public let providers: [UsageProviderSnapshot]
    public let hostSpend: UsageSpendResult?
    public let providerErrors: [UsageProviderKind: String]?

    public init(
        schemaVersion: Int,
        writtenAt: String,
        hostLabel: String?,
        ageSeconds: TimeInterval,
        isFresh: Bool,
        isUsableFallback: Bool,
        providers: [UsageProviderSnapshot],
        hostSpend: UsageSpendResult?,
        providerErrors: [UsageProviderKind: String]?
    ) {
        self.schemaVersion = schemaVersion
        self.writtenAt = writtenAt
        self.hostLabel = hostLabel
        self.ageSeconds = ageSeconds
        self.isFresh = isFresh
        self.isUsableFallback = isUsableFallback
        self.providers = providers
        self.hostSpend = hostSpend
        self.providerErrors = providerErrors
    }
}

public struct UsageProbeMarkers: Equatable, Sendable {
    public let begin: String
    public let peerSnapshot: String
    public let hostConfig: String
    public let agyMode: String
    public let agyExit: String
    public let agyExtra: String
    public let codexLive: String
    public let codexTail: String
    public let claudeQuota: String
    public let remoteSpend: String
    public let customCmd: String
    public let catalogCache: String
    public let versions: String
    public let end: String
}

public struct UsageProbeOptions: Equatable, Sendable {
    public let hostId: String?
    public let enabledProviders: [UsageProviderKind: Bool]
    public let claudeHeadlessProbe: Bool
    public let codexLiveProbe: Bool
    public let extraProfiles: [UsageExtraProfile]
    public let profileScanDirs: [UsageProfileScanDir]
    public let customQuotaCommands: [UsageCustomQuotaCommand]
    public let includeRemoteSpend: Bool
    public let forceRefresh: Bool
    public let includePeerSnapshot: Bool
    public let refreshMinutes: Int?

    public init(
        hostId: String? = nil,
        enabledProviders: [UsageProviderKind: Bool] = UsageDeckPrefs.default.enabledProviders,
        claudeHeadlessProbe: Bool = true,
        codexLiveProbe: Bool = true,
        extraProfiles: [UsageExtraProfile] = [],
        profileScanDirs: [UsageProfileScanDir] = [],
        customQuotaCommands: [UsageCustomQuotaCommand] = [],
        includeRemoteSpend: Bool = true,
        forceRefresh: Bool = false,
        includePeerSnapshot: Bool = true,
        refreshMinutes: Int? = nil
    ) {
        self.hostId = hostId
        self.enabledProviders = enabledProviders
        self.claudeHeadlessProbe = claudeHeadlessProbe
        self.codexLiveProbe = codexLiveProbe
        self.extraProfiles = extraProfiles
        self.profileScanDirs = profileScanDirs
        self.customQuotaCommands = customQuotaCommands
        self.includeRemoteSpend = includeRemoteSpend
        self.forceRefresh = forceRefresh
        self.includePeerSnapshot = includePeerSnapshot
        self.refreshMinutes = refreshMinutes
    }
}

public struct ParsedProbeAgyExtra: Equatable, Sendable {
    public let profileKey: String
    public let label: String
    public let mode: ParsedUsageProbe.AgyMode
    public let exitCode: Int?
    public let output: String
}

public struct ParsedProbeCodexLive: Equatable, Sendable {
    public let profileKey: String
    public let label: String
    public let exitCode: Int?
    public let output: String
}

public struct ParsedProbeCodexTail: Equatable, Sendable {
    public let profileKey: String
    public let label: String
    public let mtimeEpochSec: Double?
    public let jsonl: String
}

public struct ParsedProbeClaudeQuota: Equatable, Sendable {
    public let profileKey: String
    public let label: String
    public let exitCode: Int?
    public let output: String
}

public struct ParsedRemoteSpendProfile: Equatable, Sendable {
    public let provider: UsageProviderKind
    public let profileKey: String
    public let profileLabel: String
    public let todayUsd: Double
    public let yesterdayUsd: Double
    public let thirtyDaysUsd: Double
    public let tokens30d: Int
    public let cacheSavingsUsd: Double?
    public let daily: [UsageProviderDailyPoint]
    public let remoteSpendData: RemoteSpendData?

    public var tokenBuckets: [SpendTokenBucket]? {
        remoteSpendData?.tokenBuckets
    }

    public var reported: [ReportedSpend]? {
        remoteSpendData?.reported
    }

    public var todayKey: String? {
        remoteSpendData?.todayKey
    }

    public init(
        provider: UsageProviderKind,
        profileKey: String,
        profileLabel: String,
        todayUsd: Double,
        yesterdayUsd: Double,
        thirtyDaysUsd: Double,
        tokens30d: Int,
        cacheSavingsUsd: Double?,
        daily: [UsageProviderDailyPoint],
        remoteSpendData: RemoteSpendData? = nil,
        tokenBuckets: [SpendTokenBucket]? = nil
    ) {
        self.provider = provider
        self.profileKey = profileKey
        self.profileLabel = profileLabel
        self.todayUsd = todayUsd
        self.yesterdayUsd = yesterdayUsd
        self.thirtyDaysUsd = thirtyDaysUsd
        self.tokens30d = tokens30d
        self.cacheSavingsUsd = cacheSavingsUsd
        self.daily = daily
        if let remoteSpendData {
            self.remoteSpendData = remoteSpendData
        } else if let tokenBuckets, !tokenBuckets.isEmpty {
            let todayKey = UsageQuotaParsers.localDayKeys(for: Date()).today
            self.remoteSpendData = RemoteSpendData(todayKey: todayKey, tokenBuckets: tokenBuckets)
        } else {
            self.remoteSpendData = nil
        }
    }
}

public struct ParsedRemoteSpendResult: Equatable, Sendable {
    public let profiles: [ParsedRemoteSpendProfile]
    public let partial: UsageScanProgress?

    public init(profiles: [ParsedRemoteSpendProfile], partial: UsageScanProgress? = nil) {
        self.profiles = profiles
        self.partial = partial
    }
}

public struct ParsedProbeCustomCommand: Equatable, Sendable {
    public let id: String
    public let label: String
    public let provider: UsageProviderKind?
    public let exitCode: Int?
    public let output: String
}

public struct UsageProfileAlias: Codable, Equatable, Hashable, Sendable {
    public let provider: UsageProviderKind
    public let isScan: Bool
    public let wireId: String
    public let localId: String
    public let localLabel: String?

    public init(provider: UsageProviderKind, isScan: Bool, wireId: String, localId: String, localLabel: String? = nil) {
        self.provider = provider
        self.isScan = isScan
        self.wireId = wireId
        self.localId = localId
        self.localLabel = localLabel
    }
}

public struct ParsedUsageProbe: Equatable, Sendable {
    public enum AgyMode: String, Equatable, Sendable {
        case json
        case text
        case missing
    }

    public let peerSnapshot: String?
    public let hostConfig: UsageHostConfigMirrorV1?
    public let profileAliases: [UsageProfileAlias]
    public let agyMode: AgyMode
    public let agyExitCode: Int?
    public let agyOutput: String
    public let agyExtras: [ParsedProbeAgyExtra]
    public let codexLive: [ParsedProbeCodexLive]
    public let codexTails: [ParsedProbeCodexTail]
    public let claudeQuotas: [ParsedProbeClaudeQuota]
    public let remoteSpend: [ParsedRemoteSpendProfile]
    public let remoteSpendPartial: UsageScanProgress?
    public let customCommands: [ParsedProbeCustomCommand]
    public let cliVersions: [String: String]
    public let catalogCache: String?

    public init(
        peerSnapshot: String? = nil,
        hostConfig: UsageHostConfigMirrorV1? = nil,
        profileAliases: [UsageProfileAlias] = [],
        agyMode: AgyMode,
        agyExitCode: Int?,
        agyOutput: String,
        agyExtras: [ParsedProbeAgyExtra] = [],
        codexLive: [ParsedProbeCodexLive] = [],
        codexTails: [ParsedProbeCodexTail] = [],
        claudeQuotas: [ParsedProbeClaudeQuota] = [],
        remoteSpend: [ParsedRemoteSpendProfile] = [],
        remoteSpendPartial: UsageScanProgress? = nil,
        customCommands: [ParsedProbeCustomCommand] = [],
        cliVersions: [String: String] = [:],
        catalogCache: String? = nil
    ) {
        self.peerSnapshot = peerSnapshot
        self.hostConfig = hostConfig
        self.profileAliases = profileAliases
        self.agyMode = agyMode
        self.agyExitCode = agyExitCode
        self.agyOutput = agyOutput
        self.agyExtras = agyExtras
        self.codexLive = codexLive
        self.codexTails = codexTails
        self.claudeQuotas = claudeQuotas
        self.remoteSpend = remoteSpend
        self.remoteSpendPartial = remoteSpendPartial
        self.customCommands = customCommands
        self.cliVersions = cliVersions
        self.catalogCache = catalogCache
    }
}

public enum UsageQuotaConstants {
    public static let maxFeedURLLength = 2_048
    public static let maxFeedBytes = 512 * 1_024
    public static let feedTimeoutSeconds: TimeInterval = 5
    public static let probeTimeoutSeconds: Int = 20
    public static let probeMaxOutputBytes = 2 * 1_024 * 1_024
    public static let cacheTTLSeconds: TimeInterval = 60
    public static let defaultAutoRefreshMinutes: Int = 15
    public static let staleThresholdSeconds: TimeInterval = 24 * 60 * 60
    public static let codexTailMaxBytes = 256 * 1_024
    public static let maxExtraProfiles = 32
    public static let maxProfileScanDirs = 16
    public static let maxCustomCommands = 12
    public static let codexCreditUsdRate: Double = 1000.0 / 25_000.0
    public static let usageHostConfigRelPath = ".adari/usage-config-v1.json"
    public static let peerSnapshotRelPath = ".cache/adari/usage-host-snapshot-v1.json"
    public static let peerSocketRelPath = ".cache/adari/usage.sock"
    public static let peerFreshMaxAgeSeconds: TimeInterval = 20 * 60
    /// Shared peer freshness threshold across shell collectors and Mac/iOS assemblers:
    /// 20 minutes for the default 15-minute refresh interval (or `refreshMinutes` when larger).
    public static func peerFreshWindowSeconds(refreshMinutes: Int? = nil) -> TimeInterval {
        let mins: Int
        if let refreshMinutes, refreshMinutes > 0 {
            mins = min(1440, refreshMinutes)
        } else {
            mins = defaultAutoRefreshMinutes
        }
        return max(peerFreshMaxAgeSeconds, TimeInterval(mins * 60))
    }
    /// At most this many same-cycle readings ride on a window (snapshot, peer snapshot, burn chart).
    public static let usageWindowHistoryMax = 48
    /// A window projected to end its cycle at or above this used percent is "watch".
    public static let runwayWatchPercent: Double = 80
}

public enum UsageRemoteProbe {
    public static let beginMarker = "#adari-usage-begin"
    public static let peerSnapshotMarker = "#adari-usage-peer-snapshot"
    public static let agyModeMarker = "#adari-usage-agy-mode"
    public static let agyExitMarker = "#adari-usage-agy-exit"
    public static let agyExtraMarker = "#adari-usage-agy-extra"
    public static let codexLiveMarker = "#adari-usage-codex-live"
    public static let codexTailMarker = "#adari-usage-codex-tail"
    public static let claudeQuotaMarker = "#adari-usage-claude-quota"
    public static let remoteSpendMarker = "#adari-usage-remote-spend"
    public static let customCmdMarker = "#adari-usage-custom-cmd"
    public static let catalogCacheMarker = "#adari-usage-catalog-cache"
    public static let versionsMarker = "#adari-usage-versions"
    public static let endMarker = "#adari-usage-end"

    /// Self-contained read-only Node.js incremental 30d spend scanner mirrored from desktop.
    public static let remoteSpendNodeScript = #"""
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const rawCfg = process.argv[1] && process.argv[1].trim().startsWith("{") ? process.argv[1] : (process.argv[2] || "{}");
const cfg = JSON.parse(rawCfg);
const isBg = cfg.bg === true;
const startMs = Date.now();
const BUDGET_MS = Number(cfg.budgetMs) || (isBg ? 90_000 : 4_500);
const MAX_FILES = 25_000;
const home = os.homedir();
const nowMs = Date.now();
const now = new Date(nowMs);
const dayKey = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const todayKey = dayKey(now);
const cutoffDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
const cutoffMs = cutoffDate.getTime();
const cutoffKey = dayKey(cutoffDate);
const expand = (p) => (p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p);

function parseTsMs(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? (raw < 1e11 ? raw * 1000 : raw) : NaN;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (!t) return NaN;
    if (/^\d+(?:\.\d+)?$/.test(t)) {
      const n = Number(t);
      return Number.isFinite(n) && n > 0 ? (n < 1e11 ? n * 1000 : n) : NaN;
    }
    return Date.parse(t);
  }
  return NaN;
}

const prices = (function pricingEngine() {
	function record(value) {
		return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
	}
	function only(value, keys) {
		return Object.keys(value).every((key) => keys.includes(key));
	}
	function identifier(value) {
		return typeof value === "string" && value.length <= 256 && /^[a-z0-9][a-z0-9._+:/~-]*(?:\[1m\])?$/i.test(value) && !value.includes("..") && !value.includes("//") && !Object.hasOwn(Object.prototype, value) && !/(?:^|[/:])(?:sk-|ghp_|github_pat_|eyJ|AKIA|xox[baprs]-|(?:users|home|private|var|tmp)\/)/i.test(value) && !/^(?:javascript|data|file|vbscript):/i.test(value);
	}
	const positiveInt = (n) => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 1e8;
	const rate = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1e4;
	const rates = [
		"inputPerMTokUSD",
		"outputPerMTokUSD",
		"cacheReadPerMTokUSD",
		"cacheCreationPerMTokUSD",
		"cacheCreation1hPerMTokUSD",
		"inputAboveThresholdPerMTokUSD",
		"outputAboveThresholdPerMTokUSD",
		"cacheReadAboveThresholdPerMTokUSD",
		"cacheCreationAboveThresholdPerMTokUSD",
		"cacheCreation1hAboveThresholdPerMTokUSD"
	];
	function validHeader(value) {
		return record(value) && value.schemaVersion === 1 && typeof value.updatedAt === "string" && /^[0-9TZ:+. -]{1,256}$/.test(value.updatedAt);
	}
	function validPricing(value) {
		if (!validHeader(value) || !only(value, [
			"schemaVersion",
			"updatedAt",
			"models",
			"prefixFallbacks"
		])) return false;
		const { models, prefixFallbacks } = value;
		if (!record(models) || !Object.keys(models).length || Object.keys(models).length > 500) return false;
		for (const [key, row] of Object.entries(models)) {
			if (!identifier(key) || !record(row) || !rates.slice(0, 3).every((k) => rate(row[k]))) return false;
			for (const [name, n] of Object.entries(row)) {
				if (name === "fastMultiplier") {
					if (typeof n !== "number" || !Number.isFinite(n) || n < 1 || n > 10) return false;
				} else if (name === "longContextThresholdTokens") {
					if (!positiveInt(n)) return false;
				} else if (name === "cacheReadTokensAreInputSubset") {
					if (typeof n !== "boolean") return false;
				} else if (!rates.includes(name) || !rate(n)) return false;
			}
		};
		return prefixFallbacks === undefined || Array.isArray(prefixFallbacks) && prefixFallbacks.length <= 100 && prefixFallbacks.every((rule) => record(rule) && only(rule, [
			"prefix",
			"contains",
			"target"
		]) && identifier(rule.prefix) && identifier(rule.target) && Object.hasOwn(models, rule.target) && (rule.contains === undefined || identifier(rule.contains)));
	}
	const counts = [
		"input",
		"output",
		"cacheRead",
		"cacheCreation5m",
		"cacheCreation1h"
	];
	function validDay(day) {
		return typeof day === "string" && /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
	}
	function validBucket(value) {
		return record(value) && Object.keys(value).length === 9 && validDay(value.day) && identifier(value.model) && typeof value.fast === "boolean" && typeof value.longCtx === "boolean" && counts.every((k) => Number.isSafeInteger(value[k]) && value[k] >= 0);
	}
	const effort = /-(?:tiered(?:-(?:minimal|low|medium|high|xhigh|max))?|minimal|low|medium|high|xhigh|max|thinking|build|fast)$/;
	function stripFastModelSuffix(model) {
		return model.replace(/-fast(?=$|-(?:tiered(?:-(?:minimal|low|medium|high|xhigh|max))?|minimal|low|medium|high|xhigh|max|thinking|build)$)/i, "");
	}
	function clean(model) {
		return model.trim().toLowerCase().replace(/^(?:openai|anthropic|xai|x-ai|google|cursor-)\//, "").replace(/\[1m\]/g, "").replace(/-\d{8}$/, "");
	}
	function hasFastModelSuffix(model) {
		let current = clean(model);
		for (let i = 0; i < 3; i++) {
			if (current.endsWith("-fast")) return true;
			current = current.replace(effort, "");
		};
		return false;
	}
	function resolve(model, catalog) {
		let current = clean(model);
		if (!current || current === "unknown") return null;
		const rows = catalog.models;
		const find = (key) => Object.prototype.hasOwnProperty.call(rows, key) ? rows[key] : undefined;
		for (let i = 0; i <= 3; i++) {
			const hit = find(current) ?? find(current.replace(/^claude-(opus|sonnet|haiku|fable)-(\d+)\.(\d+)$/, "claude-$1-$2-$3"));
			if (hit) return hit;
			const shorter = current.replace(effort, "");
			if (shorter === current || i === 3) break;
			current = shorter;
		};
		const rule = catalog.prefixFallbacks?.find((r) => current.startsWith(r.prefix) && (!r.contains || current.includes(r.contains)));
		return rule ? find(rule.target) ?? null : null;
	}
	function bucket(day, raw, usage, pricing) {
		const model = identifier(raw.trim()) ? raw.trim() : "unknown";
		const row = resolve(model, pricing);
		const count = (n = 0) => Number.isSafeInteger(n) && n > 0 ? n : 0;
		const input = count(usage.inputTokens);
		const output = count(usage.outputTokens);
		const subset = usage.cacheReadIsInputSubset ?? row?.cacheReadTokensAreInputSubset === true;
		const cacheRead = Math.min(count(usage.cacheReadTokens), subset ? input : Infinity);
		const cacheCreation1h = count(usage.cacheCreation1hTokens);
		const cacheCreation5m = Math.max(count(usage.cacheCreation5mTokens), count(usage.cacheCreationTokens) - cacheCreation1h);
		const size = subset ? input : input + cacheRead + cacheCreation5m + cacheCreation1h;
		const longCtx = size > (row?.longContextThresholdTokens ?? Infinity);
		const fast = usage.fastMode === true || hasFastModelSuffix(model) || Number.isFinite(usage.rateMultiplier) && usage.rateMultiplier > 1;
		return {
			day,
			model,
			fast,
			longCtx,
			input,
			output,
			cacheRead,
			cacheCreation5m,
			cacheCreation1h
		};
	}
	function merge(map, b) {
		const key = [
			b.day,
			b.model,
			b.fast,
			b.longCtx
		].join("|");
		const existing = map.get(key);
		if (!existing) map.set(key, { ...b });
		else if (counts.every((k) => Number.isSafeInteger(existing[k] + b[k]))) {
			for (const k of counts) existing[k] += b[k];
		}
	}
	function price(b, pricing, subsetOverride, multiplier = 1) {
		const row = resolve(b.model, pricing);
		const subset = subsetOverride ?? row?.cacheReadTokensAreInputSubset === true;
		const tokens = b.input + b.output + (subset ? 0 : b.cacheRead) + b.cacheCreation5m + b.cacheCreation1h;
		if (!row) return {
			tokens,
			costUsd: 0,
			cacheSavingsUsd: 0
		};
		const read = subset ? Math.min(b.cacheRead, b.input) : b.cacheRead;
		const input = subset ? b.input - read : b.input;
		const tier = b.longCtx ? row : undefined;
		const i = tier?.inputAboveThresholdPerMTokUSD ?? row.inputPerMTokUSD;
		const o = tier?.outputAboveThresholdPerMTokUSD ?? row.outputPerMTokUSD;
		const r = tier?.cacheReadAboveThresholdPerMTokUSD ?? row.cacheReadPerMTokUSD;
		const w = tier?.cacheCreationAboveThresholdPerMTokUSD ?? row.cacheCreationPerMTokUSD ?? i;
		const h = tier?.cacheCreation1hAboveThresholdPerMTokUSD ?? row.cacheCreation1hPerMTokUSD ?? i * 2;
		const mult = b.fast ? row.fastMultiplier ?? 1 : multiplier;
		const writes = b.cacheCreation5m * w + b.cacheCreation1h * h;
		const costUsd = (input * i + b.output * o + read * r + writes) / 1e6 * mult;
		const cacheSavingsUsd = read * Math.max(0, i - r) / 1e6 * mult;
		return {
			tokens,
			costUsd,
			cacheSavingsUsd
		};
	}
	function validThresholds(value) {
		if (!record(value)) return false;
		const entries = Object.entries(value);
		if (entries.length > 500) return false;
		return entries.every(([k, v]) => identifier(k) && (v === null || positiveInt(v)));
	}
	function thresholdFor(model, catalog) {
		return resolve(model, catalog)?.longContextThresholdTokens ?? null;
	}
	function thresholdsFor(data, catalog) {
		const out = {};
		for (const b of data.tokenBuckets) {
			if (!Object.prototype.hasOwnProperty.call(out, b.model)) {
				out[b.model] = thresholdFor(b.model, catalog);
			}
		};
		return out;
	}
	function thresholdsMatch(data, catalog) {
		if (!data.tokenBuckets.length) return true;
		if (!validThresholds(data.thresholdsUsed)) return false;
		for (const b of data.tokenBuckets) {
			if (!Object.prototype.hasOwnProperty.call(data.thresholdsUsed, b.model)) return false;
			if (data.thresholdsUsed[b.model] !== thresholdFor(b.model, catalog)) return false;
		};
		return true;
	}
	function validData(value) {
		return record(value) && Array.isArray(value.tokenBuckets) && value.tokenBuckets.every(validBucket) && (value.reported === undefined || Array.isArray(value.reported) && value.reported.length <= 30 && value.reported.every((d) => record(d) && only(d, [
			"day",
			"tokens",
			"costUsd",
			"cacheSavingsUsd"
		]) && validDay(d.day) && Number.isSafeInteger(d.tokens) && d.tokens >= 0 && [d.costUsd, d.cacheSavingsUsd].every((n) => typeof n === "number" && n >= 0 && n <= 0x38d7ea4c68000))) && (value.thresholdsUsed === undefined || validThresholds(value.thresholdsUsed));
	}
	// Explicit charges (including turns without a breakdown) stay separate from estimates.
	function collector(pricing) {
		const buckets = new Map();
		const charges = new Map();
		function report(d) {
			const prev = charges.get(d.day);
			if (!prev) charges.set(d.day, { ...d });
			else {
				prev.tokens += d.tokens;
				prev.costUsd += d.costUsd;
				prev.cacheSavingsUsd += d.cacheSavingsUsd;
			}
		}
		function add(day, model, usage, costUsd = 0, tokens = 0) {
			const b = bucket(day, model, usage, pricing);
			if (!validBucket(b)) return;
			if (costUsd > 0 || tokens > 0 && !(b.input + b.output + b.cacheRead)) {
				report({
					day,
					tokens,
					costUsd,
					cacheSavingsUsd: price(b, pricing).cacheSavingsUsd
				});
			} else merge(buckets, b);
		}
		function include(data, cutoff, today) {
			for (const b of data.tokenBuckets) if (b.day >= cutoff && b.day <= today) merge(buckets, b);
			for (const d of data.reported ?? []) if (d.day >= cutoff && d.day <= today) report(d);
		}
		function data() {
			return {
				tokenBuckets: [...buckets.values()],
				...charges.size ? { reported: [...charges.values()] } : {}
			};
		}
		return {
			add,
			include,
			data
		};
	}
	function summarize(data, provider, pricing, today) {
		const yesterday = new Date(Date.parse(today) - 864e5).toISOString().slice(0, 10);
		const daily = new Map();
		let thirtyDaysUsd = 0, tokens30d = 0, cacheSavingsUsd = 0;
		function accumulate(day, row) {
			const d = daily.get(day) ?? {
				date: day,
				costUsd: 0,
				tokens: 0
			};
			d.costUsd += row.costUsd;
			d.tokens += row.tokens;
			daily.set(day, d);
			thirtyDaysUsd += row.costUsd;
			tokens30d += row.tokens;
			cacheSavingsUsd += row.cacheSavingsUsd;
		}
		const subset = provider === "codex" ? true : provider === "claude" || provider === "agy" ? false : undefined;
		for (const b of data.tokenBuckets) accumulate(b.day, price(b, pricing, subset));
		for (const d of data.reported ?? []) accumulate(d.day, d);
		const round = (n) => Math.round(n * 100) / 100;
		return {
			todayUsd: round(daily.get(today)?.costUsd ?? 0),
			yesterdayUsd: round(daily.get(yesterday)?.costUsd ?? 0),
			thirtyDaysUsd: round(thirtyDaysUsd),
			tokens30d,
			cacheSavingsUsd: round(cacheSavingsUsd),
			daily: [...daily.values()].sort((a, b) => a.date < b.date ? -1 : 1).map((d) => ({
				...d,
				costUsd: round(d.costUsd)
			}))
		};
	}
	return {
		collector,
		summarize,
		validData,
		validThresholds,
		thresholdFor,
		thresholdsFor,
		thresholdsMatch,
		record,
		only,
		identifier,
		positiveInt,
		validHeader,
		validPricing,
		validBucket,
		validDay,
		stripFastModelSuffix,
		hasFastModelSuffix,
		resolve,
		bucket,
		merge,
		price
	};
})();
const { hasFastModelSuffix: hasFastSuffix, stripFastModelSuffix: stripFastSuffix } = prices;
const pricing = {"schemaVersion":1,"updatedAt":"2026-12-21T22:00:00Z","models":{"claude-opus-5-6":{"inputPerMTokUSD":4,"outputPerMTokUSD":20,"cacheReadPerMTokUSD":0.2,"cacheCreationPerMTokUSD":5,"cacheCreation1hPerMTokUSD":8,"fastMultiplier":2},"claude-opus-5-5":{"inputPerMTokUSD":4,"outputPerMTokUSD":20,"cacheReadPerMTokUSD":0.2,"cacheCreationPerMTokUSD":5,"cacheCreation1hPerMTokUSD":8,"fastMultiplier":2},"claude-opus-5":{"inputPerMTokUSD":5,"outputPerMTokUSD":25,"cacheReadPerMTokUSD":0.5,"cacheCreationPerMTokUSD":6.25,"cacheCreation1hPerMTokUSD":10,"fastMultiplier":2},"claude-fable-5-2":{"inputPerMTokUSD":8,"outputPerMTokUSD":40,"cacheReadPerMTokUSD":0.2,"cacheCreationPerMTokUSD":10,"cacheCreation1hPerMTokUSD":16,"fastMultiplier":2},"claude-fable-5-1":{"inputPerMTokUSD":10,"outputPerMTokUSD":50,"cacheReadPerMTokUSD":0.25,"cacheCreationPerMTokUSD":12.5,"cacheCreation1hPerMTokUSD":20,"fastMultiplier":2},"claude-fable-5":{"inputPerMTokUSD":10,"outputPerMTokUSD":50,"cacheReadPerMTokUSD":1,"cacheCreationPerMTokUSD":12.5,"cacheCreation1hPerMTokUSD":20},"claude-sonnet-5-6":{"inputPerMTokUSD":2,"outputPerMTokUSD":10,"cacheReadPerMTokUSD":0.1,"cacheCreationPerMTokUSD":2.5,"cacheCreation1hPerMTokUSD":4},"claude-sonnet-5-5":{"inputPerMTokUSD":2,"outputPerMTokUSD":10,"cacheReadPerMTokUSD":0.1,"cacheCreationPerMTokUSD":2.5,"cacheCreation1hPerMTokUSD":4},"claude-sonnet-5":{"inputPerMTokUSD":2,"outputPerMTokUSD":10,"cacheReadPerMTokUSD":0.2,"cacheCreationPerMTokUSD":2.5,"cacheCreation1hPerMTokUSD":4},"claude-haiku-5-5":{"inputPerMTokUSD":0.1,"outputPerMTokUSD":0.5,"cacheReadPerMTokUSD":0.01,"cacheCreationPerMTokUSD":0.125,"cacheCreation1hPerMTokUSD":0.2,"longContextThresholdTokens":100000,"inputAboveThresholdPerMTokUSD":0.5,"outputAboveThresholdPerMTokUSD":2.5,"cacheReadAboveThresholdPerMTokUSD":0.05,"cacheCreationAboveThresholdPerMTokUSD":0.625,"cacheCreation1hAboveThresholdPerMTokUSD":1},"claude-opus-4-8":{"inputPerMTokUSD":5,"outputPerMTokUSD":25,"cacheReadPerMTokUSD":0.5,"cacheCreationPerMTokUSD":6.25,"cacheCreation1hPerMTokUSD":10,"fastMultiplier":2},"claude-opus-4-7":{"inputPerMTokUSD":5,"outputPerMTokUSD":25,"cacheReadPerMTokUSD":0.5,"cacheCreationPerMTokUSD":6.25,"cacheCreation1hPerMTokUSD":10},"claude-opus-4-6":{"inputPerMTokUSD":5,"outputPerMTokUSD":25,"cacheReadPerMTokUSD":0.5,"cacheCreationPerMTokUSD":6.25,"cacheCreation1hPerMTokUSD":10},"claude-opus-4-5":{"inputPerMTokUSD":5,"outputPerMTokUSD":25,"cacheReadPerMTokUSD":0.5,"cacheCreationPerMTokUSD":6.25,"cacheCreation1hPerMTokUSD":10},"claude-sonnet-4-6":{"inputPerMTokUSD":3,"outputPerMTokUSD":15,"cacheReadPerMTokUSD":0.3,"cacheCreationPerMTokUSD":3.75,"cacheCreation1hPerMTokUSD":6},"claude-sonnet-4-5":{"inputPerMTokUSD":3,"outputPerMTokUSD":15,"cacheReadPerMTokUSD":0.3,"cacheCreationPerMTokUSD":3.75,"cacheCreation1hPerMTokUSD":6},"claude-haiku-4-5":{"inputPerMTokUSD":1,"outputPerMTokUSD":5,"cacheReadPerMTokUSD":0.1,"cacheCreationPerMTokUSD":1.25,"cacheCreation1hPerMTokUSD":2},"gpt-6.3-astra":{"inputPerMTokUSD":8,"outputPerMTokUSD":40,"cacheReadPerMTokUSD":0.4,"cacheCreationPerMTokUSD":10,"fastMultiplier":2,"cacheReadTokensAreInputSubset":true,"longContextThresholdTokens":272000,"inputAboveThresholdPerMTokUSD":16,"outputAboveThresholdPerMTokUSD":60,"cacheReadAboveThresholdPerMTokUSD":0.8,"cacheCreationAboveThresholdPerMTokUSD":20},"gpt-6.2-astra":{"inputPerMTokUSD":8,"outputPerMTokUSD":40,"cacheReadPerMTokUSD":0.4,"cacheCreationPerMTokUSD":10,"fastMultiplier":2,"cacheReadTokensAreInputSubset":true,"longContextThresholdTokens":272000,"inputAboveThresholdPerMTokUSD":16,"outputAboveThresholdPerMTokUSD":60,"cacheReadAboveThresholdPerMTokUSD":0.8,"cacheCreationAboveThresholdPerMTokUSD":20},"gpt-6.1-sol":{"inputPerMTokUSD":2,"outputPerMTokUSD":10,"cacheReadPerMTokUSD":0.1,"cacheCreationPerMTokUSD":2.5,"fastMultiplier":2,"cacheReadTokensAreInputSubset":true,"longContextThresholdTokens":272000,"inputAboveThresholdPerMTokUSD":4,"outputAboveThresholdPerMTokUSD":15,"cacheReadAboveThresholdPerMTokUSD":0.2,"cacheCreationAboveThresholdPerMTokUSD":5},"gpt-6-astra":{"inputPerMTokUSD":10,"outputPerMTokUSD":50,"cacheReadPerMTokUSD":1,"cacheCreationPerMTokUSD":12.5,"fastMultiplier":2,"cacheReadTokensAreInputSubset":true,"longContextThresholdTokens":272000,"inputAboveThresholdPerMTokUSD":20,"outputAboveThresholdPerMTokUSD":75,"cacheReadAboveThresholdPerMTokUSD":2,"cacheCreationAboveThresholdPerMTokUSD":25},"gpt-6-sol":{"inputPerMTokUSD":2,"outputPerMTokUSD":10,"cacheReadPerMTokUSD":0.2,"cacheCreationPerMTokUSD":2.5,"fastMultiplier":2,"cacheReadTokensAreInputSubset":true,"longContextThresholdTokens":272000,"inputAboveThresholdPerMTokUSD":4,"outputAboveThresholdPerMTokUSD":15,"cacheReadAboveThresholdPerMTokUSD":0.4,"cacheCreationAboveThresholdPerMTokUSD":5},"gpt-6-luna":{"inputPerMTokUSD":0.1,"outputPerMTokUSD":0.5,"cacheReadPerMTokUSD":0.01,"cacheCreationPerMTokUSD":0.125,"fastMultiplier":2,"cacheReadTokensAreInputSubset":true,"longContextThresholdTokens":272000,"inputAboveThresholdPerMTokUSD":0.2,"outputAboveThresholdPerMTokUSD":0.75,"cacheReadAboveThresholdPerMTokUSD":0.02,"cacheCreationAboveThresholdPerMTokUSD":0.25},"gpt-5.6-sol":{"inputPerMTokUSD":4,"outputPerMTokUSD":20,"cacheReadPerMTokUSD":0.4,"cacheCreationPerMTokUSD":5,"fastMultiplier":2,"cacheReadTokensAreInputSubset":true},"gpt-5.6-terra":{"inputPerMTokUSD":2,"outputPerMTokUSD":12,"cacheReadPerMTokUSD":0.2,"cacheCreationPerMTokUSD":2.5,"fastMultiplier":2,"cacheReadTokensAreInputSubset":true},"gpt-5.6-luna":{"inputPerMTokUSD":0.2,"outputPerMTokUSD":1.2,"cacheReadPerMTokUSD":0.02,"cacheCreationPerMTokUSD":0.25,"fastMultiplier":2,"cacheReadTokensAreInputSubset":true},"gpt-5.5":{"inputPerMTokUSD":5,"outputPerMTokUSD":30,"cacheReadPerMTokUSD":0.5,"cacheCreationPerMTokUSD":5,"cacheReadTokensAreInputSubset":true},"gpt-5.4":{"inputPerMTokUSD":2.5,"outputPerMTokUSD":15,"cacheReadPerMTokUSD":0.25,"cacheCreationPerMTokUSD":2.5,"cacheReadTokensAreInputSubset":true},"gpt-5.4-codex":{"inputPerMTokUSD":2.5,"outputPerMTokUSD":15,"cacheReadPerMTokUSD":0.25,"cacheCreationPerMTokUSD":2.5,"cacheReadTokensAreInputSubset":true},"gpt-5.4-mini":{"inputPerMTokUSD":0.75,"outputPerMTokUSD":4.5,"cacheReadPerMTokUSD":0.075,"cacheCreationPerMTokUSD":0.75,"cacheReadTokensAreInputSubset":true},"gpt-5.3-codex":{"inputPerMTokUSD":1.75,"outputPerMTokUSD":14,"cacheReadPerMTokUSD":0.175,"cacheCreationPerMTokUSD":1.75,"cacheReadTokensAreInputSubset":true},"gpt-5.2-codex":{"inputPerMTokUSD":1.75,"outputPerMTokUSD":14,"cacheReadPerMTokUSD":0.175,"cacheCreationPerMTokUSD":1.75,"cacheReadTokensAreInputSubset":true},"gpt-5.2":{"inputPerMTokUSD":1.75,"outputPerMTokUSD":14,"cacheReadPerMTokUSD":0.175,"cacheCreationPerMTokUSD":1.75,"cacheReadTokensAreInputSubset":true},"gpt-5.1-codex-max":{"inputPerMTokUSD":1.25,"outputPerMTokUSD":10,"cacheReadPerMTokUSD":0.125,"cacheCreationPerMTokUSD":1.25,"cacheReadTokensAreInputSubset":true},"gpt-5.1-codex-mini":{"inputPerMTokUSD":0.25,"outputPerMTokUSD":2,"cacheReadPerMTokUSD":0.025,"cacheCreationPerMTokUSD":0.25,"cacheReadTokensAreInputSubset":true},"gpt-5-codex":{"inputPerMTokUSD":1.25,"outputPerMTokUSD":10,"cacheReadPerMTokUSD":0.125,"cacheCreationPerMTokUSD":1.25,"cacheReadTokensAreInputSubset":true},"gpt-5":{"inputPerMTokUSD":1.25,"outputPerMTokUSD":10,"cacheReadPerMTokUSD":0.125,"cacheCreationPerMTokUSD":1.25,"cacheReadTokensAreInputSubset":true},"o3":{"inputPerMTokUSD":2,"outputPerMTokUSD":8,"cacheReadPerMTokUSD":0.5,"cacheReadTokensAreInputSubset":true},"o4-mini":{"inputPerMTokUSD":1.1,"outputPerMTokUSD":4.4,"cacheReadPerMTokUSD":0.275,"cacheReadTokensAreInputSubset":true},"grok-4.7":{"inputPerMTokUSD":2,"outputPerMTokUSD":6,"cacheReadPerMTokUSD":0.5,"cacheCreationPerMTokUSD":2,"longContextThresholdTokens":200000,"inputAboveThresholdPerMTokUSD":4,"outputAboveThresholdPerMTokUSD":12,"cacheReadAboveThresholdPerMTokUSD":1},"grok-4.7-500k":{"inputPerMTokUSD":4,"outputPerMTokUSD":12,"cacheReadPerMTokUSD":1,"cacheCreationPerMTokUSD":4},"grok-4.6":{"inputPerMTokUSD":2,"outputPerMTokUSD":6,"cacheReadPerMTokUSD":0.5,"cacheCreationPerMTokUSD":2},"grok-4":{"inputPerMTokUSD":3,"outputPerMTokUSD":15,"cacheReadPerMTokUSD":0.75,"cacheCreationPerMTokUSD":3},"grok-3":{"inputPerMTokUSD":3,"outputPerMTokUSD":15,"cacheReadPerMTokUSD":0.75,"cacheCreationPerMTokUSD":3},"gemini-4-neon":{"inputPerMTokUSD":3,"outputPerMTokUSD":15,"cacheReadPerMTokUSD":0.15,"cacheCreationPerMTokUSD":3},"gemini-4-hydrogen":{"inputPerMTokUSD":1.5,"outputPerMTokUSD":7.5,"cacheReadPerMTokUSD":0.075,"cacheCreationPerMTokUSD":1.5},"gemini-4-argon":{"inputPerMTokUSD":4,"outputPerMTokUSD":20,"cacheReadPerMTokUSD":0.2,"cacheCreationPerMTokUSD":4},"gemini-3.8-flash":{"inputPerMTokUSD":0.75,"outputPerMTokUSD":3.75,"cacheReadPerMTokUSD":0.075,"cacheCreationPerMTokUSD":0.75},"gemini-2.5-pro":{"inputPerMTokUSD":1.25,"outputPerMTokUSD":10,"cacheReadPerMTokUSD":0.125},"gemini-2.5-flash":{"inputPerMTokUSD":0.3,"outputPerMTokUSD":2.5,"cacheReadPerMTokUSD":0.03}},"prefixFallbacks":[{"prefix":"claude-opus","target":"claude-opus-5-6"},{"prefix":"claude-fable","target":"claude-fable-5-2"},{"prefix":"claude-sonnet","target":"claude-sonnet-5-6"},{"prefix":"claude-haiku","target":"claude-haiku-5-5"},{"prefix":"grok-4.7","target":"grok-4.7"},{"prefix":"grok-4-7","target":"grok-4.7"},{"prefix":"grok-4","target":"grok-4.6"},{"prefix":"gemini-","contains":"flash","target":"gemini-2.5-flash"},{"prefix":"gemini-","target":"gemini-2.5-pro"},{"prefix":"gpt-5","target":"gpt-5.4"},{"prefix":"gpt-6","contains":"astra","target":"gpt-6.3-astra"},{"prefix":"gpt-6","contains":"luna","target":"gpt-6-luna"},{"prefix":"gpt-6","target":"gpt-6.1-sol"}]};
try {
  const file = path.join(home, ".adari", "catalog-cache.json");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 524288) throw new Error();
    const bytes = Buffer.alloc(stat.size);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error();
    const mirror = JSON.parse(bytes.toString("utf8"));
    if (mirror.schemaVersion === 1 && prices.validPricing(mirror.pricing)) {
      Object.assign(pricing.models, mirror.pricing.models);
      pricing.prefixFallbacks = mirror.pricing.prefixFallbacks || pricing.prefixFallbacks;
    }
  } finally { fs.closeSync(fd); }
} catch {}
function fpos(v) { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : 0; }
function walk(root, matcher, maxFiles) {
  const out = [];
  if (!root || !fs.existsSync(root)) return out;
  const st = [root];
  while (st.length && out.length < maxFiles) {
    const dir = st.pop();
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (out.length >= maxFiles) break;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) st.push(full);
      else if (e.isFile() && matcher(e.name)) {
        try {
          const s = fs.statSync(full);
          if (s.mtimeMs >= cutoffMs) out.push({ f: full, s: s.size, m: Math.trunc(s.mtimeMs), i: s.ino, dev: s.dev });
        } catch {}
      }
    }
  }
  return out;
}
function mergeClaudeRec(prev, next) {
  if (!prev) return next;
  if (next.tot > prev.tot || (next.tot === prev.tot && next.out > prev.out)) return next;
  if (next.tot === prev.tot && next.out === prev.out) {
    const pSplit = prev.cw5m + prev.cw1h > 0;
    const nSplit = next.cw5m + next.cw1h > 0;
    const takeNext = nSplit && !pSplit;
    const fast = prev.fast || next.fast;
    if (!takeNext && fast === prev.fast) return prev;
    return {
      ...prev,
      cw: takeNext ? Math.max(prev.cw, next.cw) : prev.cw,
      cw5m: takeNext ? next.cw5m : prev.cw5m,
      cw1h: takeNext ? next.cw1h : prev.cw1h,
      fast,
    };
  }
  return prev;
}
function parseClaude(file) {
  const spend = prices.collector(pricing);
  let txt; try { txt = fs.readFileSync(file, "utf8"); } catch { return spend.data(); }
  const emit = (e) => {
    spend.add(e.d, e.mod, { inputTokens: e.inp, outputTokens: e.out, cacheReadTokens: e.cr, cacheCreationTokens: e.cw,
      cacheCreation5mTokens: e.cw5m, cacheCreation1hTokens: e.cw1h, cacheReadIsInputSubset: false, fastMode: e.fast });
  };
  const groups = new Map();
  for (const line of txt.split(/\r?\n/)) {
    if (!line || !line.includes('"assistant"')) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== "assistant" || !o.message || !o.message.usage) continue;
    const ts = parseTsMs(o.timestamp);
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const u = o.message.usage;
    const inp = fpos(u.input_tokens);
    const out = fpos(u.output_tokens);
    const cr = fpos(u.cache_read_input_tokens);
    const cc = u.cache_creation && typeof u.cache_creation === "object" ? u.cache_creation : null;
    const cw5m = fpos(cc && cc.ephemeral_5m_input_tokens);
    const cw1h = fpos(cc && cc.ephemeral_1h_input_tokens);
    const cw = Math.max(fpos(u.cache_creation_input_tokens), cw5m + cw1h);
    const tot = inp + out + cr + cw;
    if (tot <= 0) continue;
    const mod = (typeof o.message.model === "string" && o.message.model.trim()) ? o.message.model : "claude-sonnet-4-5";
    const speed = typeof u.speed === "string" ? u.speed.trim().toLowerCase() : "";
    const fast = speed === "fast" || hasFastSuffix(mod);
    const d = dayKey(new Date(ts));
    const rec = { d, mod, inp, out, cr, cw, cw5m, cw1h, tot, fast };
    const mid = typeof o.message.id === "string" && o.message.id !== "" ? o.message.id : null;
    if (mid) {
      const rid = typeof o.requestId === "string" && o.requestId !== "" ? o.requestId : null;
      let g = groups.get(mid);
      if (!g) { g = { byReq: new Map(), unkeyed: null }; groups.set(mid, g); }
      if (rid) g.byReq.set(rid, mergeClaudeRec(g.byReq.get(rid), rec));
      else g.unkeyed = mergeClaudeRec(g.unkeyed, rec);
      continue;
    }
    emit(rec);
  }
  for (const g of groups.values()) {
    const explicit = [...g.byReq.values()];
    if (explicit.length === 0) {
      if (g.unkeyed) emit(g.unkeyed);
      continue;
    }
    if (explicit.length === 1) {
      emit(g.unkeyed ? mergeClaudeRec(explicit[0], g.unkeyed) : explicit[0]);
      continue;
    }
    if (g.unkeyed) {
      const uk = g.unkeyed;
      let idx = explicit.findIndex((e) => e.mod === uk.mod && e.d === uk.d && e.tot >= uk.tot);
      if (idx < 0) {
        let best = -1;
        for (let i = 0; i < explicit.length; i++) {
          if (explicit[i].mod === uk.mod && explicit[i].d === uk.d && explicit[i].tot > best) { best = explicit[i].tot; idx = i; }
        }
      }
      if (idx >= 0) explicit[idx] = mergeClaudeRec(explicit[idx], uk);
      else explicit.push(uk);
    }
    for (const e of explicit) emit(e);
  }
  return spend.data();
}
function codexModelFrom(o, p) {
  const cands = [
    p && p.model,
    p && p.model_name,
    p && p.collaboration_mode && p.collaboration_mode.settings && p.collaboration_mode.settings.model,
    p && p.settings && p.settings.model,
    p && p.thread_settings && p.thread_settings.model,
    p && p.info && p.info.model,
    p && p.info && p.info.model_name,
    o && o.model,
    o && o.model_name,
  ];
  for (const c of cands) { if (typeof c === "string" && c.trim()) return c.trim(); }
  return null;
}
function codexFastFrom(o, p) {
  const tiers = [
    p && p.service_tier,
    p && p.collaboration_mode && p.collaboration_mode.settings && p.collaboration_mode.settings.service_tier,
    p && p.settings && p.settings.service_tier,
    p && p.thread_settings && p.thread_settings.service_tier,
    p && p.info && p.info.service_tier,
    o && o.service_tier,
  ];
  for (const t of tiers) {
    if (typeof t === "string" && t.trim()) {
      const tl = t.trim().toLowerCase();
      return tl === "fast" || tl === "priority";
    }
  }
  const prios = [
    p && p.priority,
    p && p.collaboration_mode && p.collaboration_mode.settings && p.collaboration_mode.settings.priority,
    p && p.settings && p.settings.priority,
    p && p.thread_settings && p.thread_settings.priority,
    p && p.info && p.info.priority,
    o && o.priority,
  ];
  for (const pr of prios) {
    if (typeof pr === "boolean") return pr;
    if (typeof pr === "string" && pr.trim()) {
      const pl = pr.trim().toLowerCase();
      if (pl === "fast" || pl === "priority" || pl === "high") return true;
      if (pl === "standard" || pl === "default" || pl === "normal") return false;
    }
  }
  return undefined;
}
function parseCodex(file) {
  const spend = prices.collector(pricing);
  let txt; try { txt = fs.readFileSync(file, "utf8"); } catch { return spend.data(); }
  let mod = "gpt-5.4-codex", fast = false, hasPrev = false, pi = 0, po = 0, pc = 0;
  for (const line of txt.split(/\r?\n/)) {
    if (!line || (!line.includes("token_count") && !line.includes("turn_context") && !line.includes("session_meta") && !line.includes("task_started") && !line.includes("thread_settings_applied"))) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const p = (o.payload && typeof o.payload === "object") ? o.payload : o;
    const pt = p.type || o.type || "";
    if (pt === "turn_context" || pt === "session_meta" || pt === "task_started" || pt === "thread_settings_applied") {
      const nm = codexModelFrom(o, p); if (nm) mod = nm;
      const nf = codexFastFrom(o, p);
      if (nf !== undefined) {
        fast = nf;
        if (nf === false && !nm) mod = stripFastSuffix(mod);
      }
      continue;
    }
    if (pt !== "token_count" || !p.info) continue;
    const tu = p.info.total_token_usage;
    const lu = p.info.last_token_usage;
    let inp = 0, out = 0, cr = 0;
    if (tu && typeof tu === "object") {
      const ci = fpos(tu.input_tokens);
      const co = Math.max(fpos(tu.output_tokens), fpos(tu.reasoning_output_tokens));
      const cc = fpos(tu.cached_input_tokens ?? tu.cache_read_input_tokens);
      if (!hasPrev) {
        inp = ci; out = co; cr = cc;
      } else if (ci === pi && co === po && cc === pc) {
        inp = 0; out = 0; cr = 0;
      } else if (ci < pi || co < po) {
        inp = ci; out = co; cr = cc;
      } else {
        inp = ci - pi; out = co - po; cr = cc >= pc ? cc - pc : cc;
      }
      hasPrev = true; pi = ci; po = co; pc = cc;
    } else if (lu && typeof lu === "object") {
      inp = fpos(lu.input_tokens);
      out = Math.max(fpos(lu.output_tokens), fpos(lu.reasoning_output_tokens));
      cr = fpos(lu.cached_input_tokens ?? lu.cache_read_input_tokens);
    }
    const ts = parseTsMs(o.timestamp ?? p.timestamp);
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const tot = inp + out;
    if (tot <= 0) continue;
    const evModRaw = codexModelFrom(o, p);
    const evFastRaw = codexFastFrom(o, p);
    const rawMod = evModRaw || mod;
    const evMod = evFastRaw === false && !evModRaw ? stripFastSuffix(rawMod) : rawMod;
    const isFast = (evFastRaw !== undefined ? evFastRaw : fast) || hasFastSuffix(evMod);
    spend.add(dayKey(new Date(ts)), evMod, { inputTokens: inp, outputTokens: out, cacheReadTokens: cr, cacheReadIsInputSubset: true, fastMode: isFast });
  }
  return spend.data();
}
function parseGrokOrCursor(file) {
  const spend = prices.collector(pricing);
  let txt; try { txt = fs.readFileSync(file, "utf8"); } catch { return spend.data(); }
  if (file.endsWith("usage.json")) {
    try {
      const j = JSON.parse(txt);
      const arr = Array.isArray(j.turns) ? j.turns : Array.isArray(j.events) ? j.events : [];
      for (const t of arr) {
        if (!t || typeof t !== "object") continue;
        const ts = parseTsMs(t.timestamp ?? t.createdAt ?? t.date);
        if (!Number.isFinite(ts) || ts < cutoffMs) continue;
        const inp = fpos(t.inputTokens ?? t.input_tokens ?? t.promptTokens ?? t.prompt_tokens);
        const out = fpos(t.outputTokens ?? t.output_tokens ?? t.completionTokens ?? t.completion_tokens);
        const cr = fpos(t.cachedTokens ?? t.cached_tokens ?? t.cacheReadTokens ?? t.cache_read_tokens);
        const tot = fpos(t.totalTokens ?? t.total_tokens) || (inp + out + cr);
        const ticks = Number(t.costUsdTicks);
        spend.add(dayKey(new Date(ts)), typeof t.model === "string" ? t.model : "grok-4.7", { inputTokens: inp, outputTokens: out, cacheReadTokens: cr },
          Number.isFinite(ticks) && ticks > 0 ? ticks / 1e10 : 0, tot);
      }
    } catch {}
    return spend.data();
  }
  const isUpdates = file.endsWith("updates.jsonl");
  for (const line of txt.split(/\r?\n/)) {
    if (!line) continue;
    if (isUpdates && !line.includes("turn_completed") && !line.includes("usage") && !line.includes("costUsd") && !line.includes("costUSD")) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const p = (o.payload && typeof o.payload === "object") ? o.payload : (o.params && o.params.update && typeof o.params.update === "object") ? o.params.update : o;
    const evType = p.type || p.sessionUpdate || o.type || "";
    if (isUpdates && evType !== "turn_completed" && !p.usage && !o.usage && o.costUSD === undefined && o.costUsd === undefined && o.costUsdTicks === undefined) continue;
    const tsRaw = o.timestamp ?? p.timestamp ?? (o.params && o.params._meta && o.params._meta.agentTimestampMs) ?? o.createdAt ?? p.createdAt ?? o.date ?? p.date;
    const ts = parseTsMs(tsRaw);
    if (!Number.isFinite(ts) || ts < cutoffMs) continue;
    const u = (p.usage && typeof p.usage === "object") ? p.usage : (o.usage && typeof o.usage === "object") ? o.usage : p;
    const inp = fpos(u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? u.prompt_tokens);
    const out = fpos(u.outputTokens ?? u.output_tokens ?? u.completionTokens ?? u.completion_tokens);
    const cr = fpos(u.cacheReadTokens ?? u.cache_read_tokens ?? u.cachedTokens ?? u.cached_tokens ?? u.cached_input_tokens ?? u.cache_read_input_tokens);
    const tot = fpos(u.totalTokens ?? u.total_tokens) || (inp + out + cr);
    const rep = Number(o.costUSD ?? o.costUsd ?? p.costUSD ?? p.costUsd ?? u.costUSD ?? u.costUsd);
    const ticks = Number(o.costUsdTicks ?? p.costUsdTicks ?? u.costUsdTicks);
    if (tot <= 0 && !(Number.isFinite(rep) && rep > 0) && !(Number.isFinite(ticks) && ticks > 0)) continue;
    const model = (typeof p.model === "string" && p.model.trim()) || (typeof o.model === "string" && o.model.trim()) || (typeof u.model === "string" && u.model.trim()) || "grok-4.7";
    spend.add(dayKey(new Date(ts)), model, { inputTokens: inp, outputTokens: out, cacheReadTokens: cr },
      Number.isFinite(rep) && rep > 0 ? rep : Number.isFinite(ticks) && ticks > 0 ? ticks / 1e10 : 0, tot);
  }
  return spend.data();
}
function readVarint(b, p) {
  let v = 0, sc = 1;
  for (let i = 0; i < 10; i++) { if (p >= b.length) return null; const x = b[p++]; v += (x & 127) * sc; if (x < 128) return [v, p]; sc *= 128; }
  return null;
}
function decProto(b) {
  const f = []; let p = 0;
  while (p < b.length) {
    const k = readVarint(b, p); if (!k) return null;
    const fn = Math.floor(k[0] / 8), w = k[0] % 8; if (fn < 1) return null;
    p = k[1];
    if (w === 0) { const v = readVarint(b, p); if (!v) return null; f.push({ f: fn, w, v: v[0] }); p = v[1]; continue; }
    let s = p, l = 0;
    if (w === 2) { const lr = readVarint(b, p); if (!lr) return null; l = lr[0]; s = lr[1]; }
    else if (w === 1) l = 8; else if (w === 5) l = 4; else return null;
    if (s + l > b.length) return null;
    f.push({ f: fn, w, b: b.subarray(s, s + l) }); p = s + l;
  }
  return f;
}
const pLast = (fs, n) => { for (let i = fs.length - 1; i >= 0; i--) if (fs[i].f === n) return fs[i]; return null; };
const pVar = (fs, n) => { const x = pLast(fs, n); return x && x.w === 0 ? x.v : null; };
const pMsg = (fs, n) => { const x = pLast(fs, n); return x && x.w === 2 ? decProto(x.b) : null; };
const pStr = (fs, n) => { const x = pLast(fs, n); return x && x.w === 2 ? Buffer.from(x.b).toString("utf8") : null; };
function pRepVar(fs, n) {
  const o = [];
  for (const x of fs) {
    if (x.f !== n) continue;
    if (x.w === 0) o.push(x.v);
    else if (x.w === 2) { let p = 0; while (p < x.b.length) { const r = readVarint(x.b, p); if (!r) break; o.push(r[0]); p = r[1]; } }
  }
  return o;
}
function parseAgyDb(file, DatabaseSync) {
  const spend = prices.collector(pricing);
  const td = fs.mkdtempSync(path.join(os.tmpdir(), "adari-agy-"));
  try {
    const cp = path.join(td, path.basename(file));
    for (const suf of ["", "-wal", "-shm"]) {
      try { fs.copyFileSync(file + suf, cp + suf); }
      catch (e) { if (e && e.code !== "ENOENT") throw e; if (suf === "") return spend.data(); }
    }
    const db = new DatabaseSync(cp, { readOnly: true });
    try {
      const stStmt = db.prepare("SELECT metadata FROM steps WHERE idx = ?");
      const rows = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx").all();
      for (const r of rows) {
        if (!r.data) continue;
        const top = decProto(r.data); if (!top) continue;
        const req = pMsg(top, 1); const us = req ? pMsg(req, 4) : null; if (!us) continue;
        const pm = (pStr(req, 19) || "").trim();
        const m3 = pm ? null : pMsg(top, 3);
        const rm = (pm || (m3 ? pStr(m3, 28) : "") || "").trim().toLowerCase();
        const mod = /^[a-z0-9][a-z0-9._-]{0,79}$/.test(rm) && !rm.includes("..") ? rm : "unknown";
        let tsMs = null;
        for (const si of pRepVar(top, 2)) {
          const sr = stStmt.get(si); if (!sr || !sr.metadata) continue;
          const sf = decProto(sr.metadata); if (!sf) continue;
          const tm = pMsg(sf, 1); if (!tm) continue;
          const sec = pVar(tm, 1) || 0, nan = pVar(tm, 2) || 0;
          if (sec > 0) { tsMs = sec * 1000 + Math.floor(nan / 1e6); break; }
        }
        if (!tsMs || tsMs < cutoffMs) continue;
        const inp = pVar(us, 2) || 0, cr = pVar(us, 5) || 0, out = pVar(us, 3) || 0;
        const tot = inp + cr + out; if (tot <= 0) continue;
        spend.add(dayKey(new Date(tsMs)), mod, { inputTokens: inp, outputTokens: out, cacheReadTokens: cr, cacheReadIsInputSubset: false });
      }
    } finally { db.close(); }
  } catch {} finally { try { fs.rmSync(td, { recursive: true, force: true }); } catch {} }
  return spend.data();
}

const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "local"; } catch { return "local"; } })();
const cacheDir = path.join(home, ".cache", "adari");
const cachePath = path.join(cacheDir, "usage-spend-cache-v1.json");
const lockPath = cfg.lockFile || path.join(cacheDir, "usage-spend.lock");
let cache = { v: 4, tz, files: {} };
try {
  const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  if (raw && raw.v === 4 && raw.tz === tz && raw.files && typeof raw.files === "object") cache = raw;
} catch {}
let dirty = false;
const active = new Set();
const aggs = new Map();
function flushCache() {
  if (!dirty) return;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmp = cachePath + ".tmp." + process.pid + "." + crypto.randomBytes(4).toString("hex");
    fs.writeFileSync(tmp, JSON.stringify(cache), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, cachePath);
    dirty = false;
  } catch {}
}
function acc(provider, profileKey, profileLabel, data) {
  const k = provider + ":" + profileKey;
  let a = aggs.get(k);
  if (!a) {
    a = { provider, profileKey, profileLabel, spend: prices.collector(pricing) };
    aggs.set(k, a);
  }
  a.spend.include(data, cutoffKey, todayKey);
}

try {
  const enabled = cfg.enabled || {};
  const targets = { claude: [], codex: [], grok: [], cursor: [], agy: [] };
  targets.claude.push({ k: "default", l: "Claude", d: path.join(home, ".claude") }, { k: "default", l: "Claude", d: path.join(home, ".config", "claude") });
  targets.codex.push({ k: "default", l: "Codex", d: path.join(home, ".codex") }, { k: "default", l: "Codex", d: path.join(home, ".config", "codex") });
  targets.grok.push({ k: "default", l: "Grok", d: path.join(home, ".grok") }, { k: "default", l: "Grok", d: path.join(home, ".config", "grok") });
  targets.cursor.push({ k: "default", l: "Cursor", d: path.join(home, ".cursor") });
  targets.agy.push({ k: "default", l: "Antigravity", d: path.join(home, ".gemini", "antigravity-cli") }, { k: "default", l: "Antigravity", d: path.join(home, ".gemini", "antigravity") });

  for (const ep of cfg.extraProfiles || []) {
    if (targets[ep.provider]) targets[ep.provider].push({ k: ep.id, l: ep.label, d: expand(ep.configDir) });
  }
  for (const sd of cfg.profileScanDirs || []) {
    if (!targets[sd.provider]) continue;
    const base = expand(sd.parentDir);
    let ents; try { ents = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(base, e.name);
      let isDir = e.isDirectory();
      if (!isDir) { try { isDir = fs.statSync(full).isDirectory(); } catch { isDir = false; } }
      if (!isDir) continue;
      targets[sd.provider].push({ k: "scan:" + sd.id + ":" + e.name, l: e.name, d: full });
    }
  }

  // Step A: Walk all configured dirs, deduplicating by physical file identity (dev:ino or realpath),
  // immediately accumulate cached unchanged files, and queue uncached files.
  let cachedDone = 0;
  const uncached = [];
  const seenPhys = new Set();
  function collectList(provider, profileKey, profileLabel, list, parseKind) {
    for (const item of list) {
      let physKey;
      try {
        physKey = item.dev !== undefined && item.i ? item.dev + ":" + item.i : fs.realpathSync(item.f);
      } catch {
        physKey = item.f;
      }
      if (seenPhys.has(physKey)) continue;
      seenPhys.add(physKey);
      active.add(item.f);
      const ex = cache.files[item.f];
      if (ex && ex.v === 4 && ex.p === provider && ex.k === profileKey && ex.s === item.s && ex.m === item.m && ex.i === item.i && prices.validData(ex.d) && prices.thresholdsMatch(ex.d, pricing)) {
        acc(provider, profileKey, profileLabel, ex.d);
        cachedDone += 1;
      } else {
        uncached.push({ provider, profileKey, profileLabel, f: item.f, s: item.s, m: item.m, i: item.i, parseKind });
      }
    }
  }

  if (enabled.claude !== false) {
    for (const t of targets.claude) collectList("claude", t.k, t.l, walk(path.join(t.d, "projects"), (n) => n.endsWith(".jsonl"), MAX_FILES), "claude");
  }
  if (enabled.codex !== false) {
    for (const t of targets.codex) {
      collectList("codex", t.k, t.l, walk(path.join(t.d, "sessions"), (n) => n.endsWith(".jsonl"), MAX_FILES), "codex");
      collectList("codex", t.k, t.l, walk(path.join(t.d, "archived_sessions"), (n) => n.endsWith(".jsonl"), MAX_FILES), "codex");
    }
  }
  if (enabled.grok !== false) {
    for (const t of targets.grok) {
      collectList("grok", t.k, t.l, walk(path.join(t.d, "sessions"), (n) => n === "usage.json" || n.endsWith(".jsonl"), MAX_FILES), "grok");
    }
  }
  if (enabled.cursor !== false) {
    for (const t of targets.cursor) {
      collectList("cursor", t.k, t.l, walk(path.join(t.d, "usage"), (n) => n.endsWith(".jsonl"), MAX_FILES), "grok");
    }
  }
  let DatabaseSync = null;
  if (enabled.agy !== false) {
    try { DatabaseSync = require("node:sqlite").DatabaseSync || null; } catch {}
    if (DatabaseSync) {
      const uuidPat = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db$/i;
      for (const t of targets.agy) {
        const convDir = path.join(t.d, "conversations");
        let names; try { names = fs.readdirSync(convDir); } catch { continue; }
        for (const name of names) {
          if (!uuidPat.test(name)) continue;
          const f = path.join(convDir, name);
          let st; try { st = fs.statSync(f); if (!st.isFile()) continue; } catch { continue; }
          let ws = 0, wm = 0;
          try { const wst = fs.statSync(f + "-wal"); ws = wst.size; wm = wst.mtimeMs; } catch {}
          const mm = Math.trunc(Math.max(st.mtimeMs, wm));
          if (mm < cutoffMs) continue;
          const sz = st.size + ws;
          active.add(f);
          const ex = cache.files[f];
          if (ex && ex.v === 4 && ex.p === "agy" && ex.k === t.k && ex.s === sz && ex.m === mm && ex.i === st.ino && prices.validData(ex.d) && prices.thresholdsMatch(ex.d, pricing)) {
            acc("agy", t.k, t.l, ex.d);
            cachedDone += 1;
          } else {
            uncached.push({ provider: "agy", profileKey: t.k, profileLabel: t.l, f, s: sz, m: mm, i: st.ino, parseKind: "agy" });
          }
        }
      }
    }
  }

  // Step B: Sort uncached files newest-mtime first and scan within time budget.
  uncached.sort((a, b) => b.m - a.m);
  const filesTotal = cachedDone + uncached.length;
  let parsedCount = 0;
  for (let idx = 0; idx < uncached.length; idx++) {
    if (Date.now() - startMs >= BUDGET_MS) break;
    const item = uncached[idx];
    let d;
    if (item.parseKind === "claude") d = parseClaude(item.f);
    else if (item.parseKind === "codex") d = parseCodex(item.f);
    else if (item.parseKind === "agy") d = DatabaseSync ? parseAgyDb(item.f, DatabaseSync) : { tokenBuckets: [] };
    else d = parseGrokOrCursor(item.f);
    const thresholdsUsed = prices.thresholdsFor(d, pricing);
    if (Object.keys(thresholdsUsed).length > 0) d.thresholdsUsed = thresholdsUsed;
    cache.files[item.f] = { p: item.provider, k: item.profileKey, s: item.s, m: item.m, i: item.i, v: 4, d };
    dirty = true;
    acc(item.provider, item.profileKey, item.profileLabel, d);
    parsedCount += 1;
    if (parsedCount % 200 === 0 && dirty) flushCache();
  }

  const filesDone = cachedDone + parsedCount;
  const remaining = uncached.length - parsedCount;

  // Step C: Only prune cache on complete scan; always flush dirty cache and emit JSON stdout.
  if (remaining === 0) {
    for (const k of Object.keys(cache.files)) {
      if (!active.has(k)) { delete cache.files[k]; dirty = true; }
    }
  }
  flushCache();

  // Never send a partial bucket list as a complete estimate. Keep legacy
  // totals, bounded reported charges, and host day if a profile or the
  // combined SSH response exceeds its bucket cap or byte budget.
  let budget = 512 * 1024;
  const profiles = [];
  for (const { provider, profileKey, profileLabel, spend } of aggs.values()) {
    const data = spend.data();
    const totals = prices.summarize(data, provider, pricing, todayKey);
    if (!totals.thirtyDaysUsd && !totals.tokens30d) continue;
    const profile = {
      provider, profileKey, profileLabel, ...totals, todayKey,
      ...(data.reported && data.reported.length && data.reported.length <= 30 ? { reported: data.reported } : {}),
    };
    if (data.tokenBuckets.length && data.tokenBuckets.length <= 2000) {
      const size = Buffer.byteLength(JSON.stringify(data.tokenBuckets));
      if (size <= budget) {
        profile.tokenBuckets = data.tokenBuckets;
        budget -= size;
      }
    }
    profiles.push(profile);
  }
  const partial = remaining > 0 ? { filesDone, filesTotal } : null;
  process.stdout.write(JSON.stringify({ schemaVersion: 1, partial, profiles }) + "\n");

  // Step D: Spawn single lock-guarded detached background worker to finish remaining history.
  if (remaining > 0 && !isBg && cfg.spawnBg !== false) {
    if (typeof __filename === "string" && __filename && fs.existsSync(__filename)) {
      let locked = false;
      try {
        const ls = fs.statSync(lockPath);
        if (Date.now() - ls.mtimeMs < 90_000) locked = true;
        else { try { fs.unlinkSync(lockPath); } catch {} }
      } catch {}
      if (!locked) {
        let acquired = false;
        try {
          fs.mkdirSync(cacheDir, { recursive: true });
          fs.writeFileSync(lockPath, String(process.pid), { encoding: "utf8", mode: 0o600, flag: "wx" });
          acquired = true;
          const bgCfg = JSON.stringify({ ...cfg, bg: true, budgetMs: 90_000, lockFile: lockPath });
          const child = spawn(process.execPath, [__filename, bgCfg], { detached: true, stdio: "ignore" });
          child.unref();
        } catch {
          if (acquired) {
            try { fs.unlinkSync(lockPath); } catch {}
          }
        }
      }
    }
  }
} finally {
  if (isBg) {
    try { if (cfg.lockFile) fs.unlinkSync(cfg.lockFile); } catch {}
  }
}
"""#

    // The helper emits data records, never shell source. Only the fixed provider
    // probes consume these records. The spend scanner gets the same merged list.
    private static let configNode = #"""
const fs = require("node:fs"), path = require("node:path");
const fd = fs.openSync(process.argv[1], fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
const st = fs.fstatSync(fd);
if (!st.isFile() || st.size <= 0 || st.size > 65536) process.exit(1);
const buf = Buffer.alloc(st.size);
if (fs.readSync(fd, buf, 0, buf.length, 0) !== buf.length) process.exit(1);
const c = JSON.parse(buf.toString()), local = JSON.parse(process.argv[2]);
const providers = ["agy","codex","claude","grok","cursor","custom"];
function check(ok) { if (!ok) throw Error("invalid configuration"); }
function shape(o, keys) {
  check(o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).every(k => keys.includes(k)));
}
function field(s, n) {
  check(typeof s === "string" && s && s.trim() === s && s.length <= n && !/[\x00-\x1f\x7f]/.test(s));
  check(!new RegExp(String.raw`\#(UsageHostConfigMirrorV1.sensitive)`, "i").test(s));
}
shape(c, ["schemaVersion","writtenAt","enabledProviders","claudeHeadlessProbe","profileScanDirs","extraProfiles","customQuotaCommands"]);
check(c.schemaVersion === 1 && Number.isSafeInteger(c.writtenAt) && c.writtenAt >= 0 && typeof c.claudeHeadlessProbe === "boolean");
shape(c.enabledProviders, providers);
const off = [];
for (const [k,v] of Object.entries(c.enabledProviders)) {
  check(typeof v === "boolean");
  if (!v) { local.enabled[k] = false; off.push(k); }
}
if (!c.claudeHeadlessProbe) off.push("headless");
const aliases = [];
const rows = [];
for (const [key, name, cap] of [["extraProfiles","configDir",32],["profileScanDirs","parentDir",16],["customQuotaCommands","command",12]]) {
  const cmd = name === "command", scan = name === "parentDir";
  check(Array.isArray(c[key]) && c[key].length <= cap);
  for (const x of c[key]) {
    shape(x, scan ? ["id","provider",name] : ["id","provider","label",name]);
    field(x.id,128); check(/^[a-zA-Z0-9_.:-]+$/.test(x.id));
    if (!scan) field(x.label,80);
    field(x[name],cmd ? 512 : 1024);
    if (cmd) {
      check(x.provider === undefined || providers.includes(x.provider));
      check(new RegExp(String.raw`\#(UsageHostConfigMirrorV1.commandPattern)`).test(x.command));
    } else {
      const d = x[name];
      check(providers.includes(x.provider) && x.provider !== "custom" && (d.startsWith("/") || d.startsWith("~/")));
      check(!/[\x60$;|&<>\\"'(){}!*?[\]]/.test(d) && !d.split("/").includes("..") && d.split("/").some(v => v && v !== "." && v !== "~"));
    }
  }
  if (cmd) continue;
  const seen = new Set(), ids = new Set();
  const keyFor = x => x.provider + ":" + path.resolve(x[name].startsWith("~/") ? path.join(process.env.HOME,x[name].slice(2)) : x[name]);
  const hostIDs = new Map(c[key].map(x => [keyFor(x),x.id]));
  const localCount = local[key].length;
  local[key] = local[key].concat(c[key]).filter((x, idx) => {
    const isLocal = idx < localCount;
    const d = x[name], k = keyFor(x), origId = x.id;
    // Keep the phone's label and record its stable local ID while using the Mac's wire key for peer/spend joins.
    if (hostIDs.has(k)) {
      const wireId = hostIDs.get(k);
      if (isLocal && (wireId !== origId || (!scan && x.label))) {
        aliases.push([x.provider, scan ? "scan" : "extra", wireId, origId, scan ? "" : (x.label || "")]);
      }
      x.id = wireId;
    }
    if (seen.has(k) || ids.has(x.id)) return false;
    seen.add(k); ids.add(x.id);
    rows.push([x.provider,scan ? "scan" : "extra",x.id,x.label || "-",d].join("\t"));
    return true;
  });
}
process.stdout.write([JSON.stringify(c),"aliases\t"+JSON.stringify(aliases),JSON.stringify(local),off.join(","),...rows].join("\n")+"\n");
"""#

    private static let configPython = #"""
import json,os,re,stat,sys
fd=os.open(sys.argv[1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
st=os.fstat(fd)
def check(ok):
    if not ok: raise ValueError("invalid configuration")
check(stat.S_ISREG(st.st_mode) and 0 < st.st_size <= 65536)
raw=os.read(fd,65537)
check(len(raw)==st.st_size)
c=json.loads(raw)
local=json.loads(sys.argv[2])
providers={"agy","codex","claude","grok","cursor","custom"}
def field(s,n):
    check(isinstance(s,str) and s and s.strip()==s and len(s)<=n and not re.search(r"[\x00-\x1f\x7f]",s))
    check(not re.search(r"\#(UsageHostConfigMirrorV1.sensitive)",s,re.I))
check(set(c)=={"schemaVersion","writtenAt","enabledProviders","claudeHeadlessProbe","profileScanDirs","extraProfiles","customQuotaCommands"})
check(type(c["schemaVersion"])==int and c["schemaVersion"]==1 and type(c["writtenAt"])==int and 0<=c["writtenAt"]<=9007199254740991)
check(type(c["claudeHeadlessProbe"])==bool and isinstance(c["enabledProviders"],dict))
off=[]
for k,v in c["enabledProviders"].items():
    check(k in providers and type(v)==bool)
    if not v: off.append(k)
if not c["claudeHeadlessProbe"]: off.append("headless")
aliases=[]
rows=[]
for key,name,cap in [("extraProfiles","configDir",32),("profileScanDirs","parentDir",16),("customQuotaCommands","command",12)]:
    cmd,scan=name=="command",name=="parentDir"
    check(isinstance(c[key],list) and len(c[key])<=cap)
    for x in c[key]:
        check(set(x)<=({"id","provider",name} if scan else {"id","provider","label",name}))
        field(x["id"],128)
        check(re.fullmatch(r"[a-zA-Z0-9_.:-]+",x["id"]))
        if not scan: field(x["label"],80)
        d=x[name]
        field(d,512 if cmd else 1024)
        if cmd:
            check("provider" not in x or x["provider"] in providers)
            check(re.fullmatch(r"\#(UsageHostConfigMirrorV1.commandPattern)",d))
        else:
            check(x["provider"] in providers-{"custom"} and d.startswith(("/","~/")))
            check(not re.search(r"[\x60$;|&<>\\\"'(){}!*?\[\]]",d) and ".." not in d.split("/") and set(d.split("/"))-{"",".","~"})
    if cmd: continue
    seen,ids=set(),set()
    def key_for(x): return (x["provider"],os.path.normpath(os.path.expanduser(x[name])))
    host_ids={key_for(x):x["id"] for x in c[key]}
    local_len=len(local[key])
    for idx,x in enumerate(local[key]+c[key]):
        is_local=idx<local_len
        d=x[name]
        k=key_for(x)
        orig_id=x["id"]
        if k in host_ids:
            wire_id=host_ids[k]
            if is_local and (wire_id!=orig_id or (not scan and x.get("label"))):
                aliases.append([x["provider"],"scan" if scan else "extra",wire_id,orig_id,"" if scan else x.get("label","")])
            x["id"]=wire_id
        if k in seen or x["id"] in ids: continue
        seen.add(k)
        ids.add(x["id"])
        rows.append("\t".join([x["provider"],"scan" if scan else "extra",x["id"],x.get("label","-"),d]))
print("\n".join([json.dumps(c,ensure_ascii=False,separators=(",",":")),"aliases\t"+json.dumps(aliases,ensure_ascii=False,separators=(",",":")),"{}",",".join(off)]+rows))
"""#

    private static let claudeProbeNodeScript = #"""
const { spawn } = require("node:child_process");
const env = { ...process.env };
if (process.argv[1]) env.CLAUDE_CONFIG_DIR = process.argv[1];
const c = spawn("claude", ["-p", "--no-session-persistence", "--setting-sources", "user", "--settings", '{"disableAllHooks":true}', "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], { env, stdio: ["pipe", "pipe", "pipe"] });
const iReq = JSON.stringify({ type: "control_request", request_id: "i1", request: { subtype: "initialize" } }) + "\n";
const uReq = JSON.stringify({ type: "control_request", request_id: "u1", request: { subtype: "get_usage", skip_behaviors: true, skipBehaviors: true } }) + "\n";
const META_KEYS = ["email","accountEmail","accountUuid","account_uuid","accountId","account_id","organizationUuid","organization_uuid","organizationName","organization_name","orgName","subscriptionType","subscription_type","plan","plan_label","planLabel","tokenSource","token_source"];
const USAGE_KEYS = ["limits","rate_limits","rateLimits","rate_limits_available","rateLimitsAvailable","five_hour","fiveHour","seven_day","sevenDay","model_scoped","modelScoped","extra_usage","extraUsage","spend","usage"];
const hasUsageKeys = (x) => Boolean(x && typeof x === "object" && !Array.isArray(x) && Object.keys(x).some((k) => USAGE_KEYS.includes(k) || k.startsWith("seven_day_")));
const pickMeta = (src) => {
  if (!src || typeof src !== "object" || Array.isArray(src)) return undefined;
  const out = {};
  for (const k of META_KEYS) { if (typeof src[k] === "string" && src[k].trim()) out[k] = src[k]; }
  if (typeof src.account === "string" && src.account.trim()) out.account = src.account;
  else if (src.account && typeof src.account === "object" && !Array.isArray(src.account)) {
    const acct = {};
    for (const k of META_KEYS) { if (typeof src.account[k] === "string" && src.account[k].trim()) acct[k] = src.account[k]; }
    if (Object.keys(acct).length) out.account = acct;
  }
  return Object.keys(out).length ? out : undefined;
};
const projectInit = (o) => {
  const resp = o.response && typeof o.response === "object" && !Array.isArray(o.response) ? o.response : null;
  const inner = resp && resp.response && typeof resp.response === "object" && !Array.isArray(resp.response) ? resp.response : null;
  const out = {};
  if (typeof o.type === "string") out.type = o.type;
  if (typeof o.request_id === "string") out.request_id = o.request_id;
  const topMeta = pickMeta(o); if (topMeta) Object.assign(out, topMeta);
  if (resp) {
    const r = {};
    for (const k of ["request_id","subtype","error","message"]) { if (typeof resp[k] === "string") r[k] = resp[k]; }
    const rMeta = pickMeta(resp); if (rMeta) Object.assign(r, rMeta);
    const iMeta = pickMeta(inner); if (iMeta) r.response = iMeta;
    out.response = r;
  }
  const line = JSON.stringify(out);
  return Buffer.byteLength(line, "utf8") <= 4096 ? line : JSON.stringify({ type: out.type, request_id: out.request_id });
};
let buf = "", sentU = false, cr = 0, done = false;
const end = (code) => { if (done) return; done = true; clearTimeout(t); clearTimeout(fb); try { c.stdin.end(); } catch {} try { c.kill("SIGTERM"); } catch {} process.exit(code); };
const sendU = () => { if (sentU || done) return; sentU = true; clearTimeout(fb); try { c.stdin.write(uReq); } catch {} };
const t = setTimeout(() => end(124), 6000);
const fb = setTimeout(sendU, 3000);
const handle = (raw) => {
  const line = raw.trim();
  if (!line.startsWith("{")) return;
  try {
    const o = JSON.parse(line);
    if (!o || typeof o !== "object" || Array.isArray(o)) return;
    const resp = o.response && typeof o.response === "object" && !Array.isArray(o.response) ? o.response : null;
    const inner = resp && resp.response && typeof resp.response === "object" && !Array.isArray(resp.response) ? resp.response : resp;
    const rid = o.request_id || (resp && resp.request_id);
    const isUsage = rid === "u1" || hasUsageKeys(o) || hasUsageKeys(resp) || hasUsageKeys(inner);
    const isInit = rid === "i1" || (o.type === "control_response" && !isUsage);
    if (isInit) {
      process.stdout.write(projectInit(o) + "\n");
    } else if (!o.type || o.type === "control_response" || isUsage) {
      process.stdout.write(JSON.stringify(o) + "\n");
    }
    if (o.type === "control_response") {
      cr += 1;
      if (rid === "u1" || (sentU && cr >= 2)) { end(0); return; }
      if (rid === "i1" || !sentU) sendU();
    }
  } catch {}
};
const flushBuf = () => { if (buf.trim()) { const rem = buf; buf = ""; handle(rem); } };
c.on("error", (e) => { process.stderr.write(String(e.message || e) + "\n"); end(1); });
c.stdin.on("error", () => {});
c.stdout.setEncoding("utf8");
c.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    handle(line);
    if (done) return;
  }
});
c.stdout.on("end", () => { if (!done) flushBuf(); });
let errBytes = 0;
c.stderr.on("data", (d) => {
  if (errBytes < 2048) { process.stderr.write(d.subarray(0,2048-errBytes)); process.stderr.write("\n"); }
  errBytes += d.length;
});
c.on("close", (code) => { if (!done) flushBuf(); end(code == null ? 0 : code); });
try { c.stdin.write(iReq); } catch {}
"""#

    private static let claudeProbePythonScript = #"""
import json, os, select, subprocess, sys, time
env = dict(os.environ)
if len(sys.argv) > 1 and sys.argv[1]: env["CLAUDE_CONFIG_DIR"] = sys.argv[1]
p = subprocess.Popen(["claude", "-p", "--no-session-persistence", "--setting-sources", "user", "--settings", '{"disableAllHooks":true}', "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
i_req = b'{"type":"control_request","request_id":"i1","request":{"subtype":"initialize"}}\n'
u_req = b'{"type":"control_request","request_id":"u1","request":{"subtype":"get_usage","skip_behaviors":true,"skipBehaviors":true}}\n'
META_KEYS = ("email","accountEmail","accountUuid","account_uuid","accountId","account_id","organizationUuid","organization_uuid","organizationName","organization_name","orgName","subscriptionType","subscription_type","plan","plan_label","planLabel","tokenSource","token_source")
USAGE_KEYS = ("limits","rate_limits","rateLimits","rate_limits_available","rateLimitsAvailable","five_hour","fiveHour","seven_day","sevenDay","model_scoped","modelScoped","extra_usage","extraUsage","spend","usage")
def has_usage(x): return isinstance(x, dict) and any(k in USAGE_KEYS or str(k).startswith("seven_day_") for k in x)
def pick_meta(src):
    if not isinstance(src, dict): return None
    out = {k: src[k] for k in META_KEYS if isinstance(src.get(k), str) and src[k].strip()}
    acct = src.get("account")
    if isinstance(acct, str) and acct.strip(): out["account"] = acct
    elif isinstance(acct, dict):
        am = {k: acct[k] for k in META_KEYS if isinstance(acct.get(k), str) and acct[k].strip()}
        if am: out["account"] = am
    return out or None
def project_init(o):
    out = {}
    if isinstance(o.get("type"), str): out["type"] = o["type"]
    if isinstance(o.get("request_id"), str): out["request_id"] = o["request_id"]
    tm = pick_meta(o)
    if tm: out.update(tm)
    resp = o.get("response")
    if isinstance(resp, dict):
        r = {k: resp[k] for k in ("request_id","subtype","error","message") if isinstance(resp.get(k), str)}
        rm = pick_meta(resp)
        if rm: r.update(rm)
        im = pick_meta(resp.get("response"))
        if im: r["response"] = im
        out["response"] = r
    s = json.dumps(out, separators=(",", ":"))
    if len(s.encode("utf-8")) > 4096: s = json.dumps({k: out[k] for k in ("type","request_id") if k in out}, separators=(",", ":"))
    return s
try: p.stdin.write(i_req); p.stdin.flush()
except Exception: pass
err = b""
streams = [p.stdout, p.stderr]
sent_u, cr, buf, t0 = False, 0, b"", time.monotonic()
def handle(raw):
    global sent_u, cr
    s = raw.strip()
    if not s.startswith(b"{"): return False
    try: o = json.loads(s.decode("utf-8", "replace"))
    except Exception: return False
    if not isinstance(o, dict): return False
    resp = o.get("response") if isinstance(o.get("response"), dict) else None
    inner = resp.get("response") if (resp and isinstance(resp.get("response"), dict)) else resp
    rid = o.get("request_id") or (resp.get("request_id") if resp else None)
    is_u = rid == "u1" or has_usage(o) or has_usage(resp) or has_usage(inner)
    is_i = rid == "i1" or (o.get("type") == "control_response" and not is_u)
    if is_i:
        print(project_init(o), flush=True)
    elif not o.get("type") or o.get("type") == "control_response" or is_u:
        print(json.dumps(o, separators=(",", ":")), flush=True)
    if o.get("type") == "control_response":
        cr += 1
        if rid == "u1" or (sent_u and cr >= 2): return True
        if rid == "i1" or not sent_u:
            sent_u = True
            try: p.stdin.write(u_req); p.stdin.flush()
            except Exception: pass
    return False
exited_ok = False
while time.monotonic() - t0 < 6.0:
    if not sent_u and time.monotonic() - t0 >= 3.0:
        sent_u = True
        try: p.stdin.write(u_req); p.stdin.flush()
        except Exception: pass
    r, _, _ = select.select(streams, [], [], 0.2)
    if p.stderr in r:
        chunk = os.read(p.stderr.fileno(), 8192)
        if not chunk: streams.remove(p.stderr)
        err = (err + chunk)[:2048]
    if p.stdout in r:
        chunk = os.read(p.stdout.fileno(), 8192)
        if not chunk:
            if buf.strip() and handle(buf): exited_ok = True
            buf = b""
            break
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            if handle(line): exited_ok = True; break
        if exited_ok: break
    if not r and p.poll() is not None: break
if not exited_ok and buf.strip():
    if handle(buf): exited_ok = True
try: p.stdin.close()
except Exception: pass
try: p.terminate()
except Exception: pass
if exited_ok: sys.exit(0)
if err: sys.stderr.buffer.write(err); sys.stderr.buffer.flush()
sys.exit(p.returncode if p.returncode is not None else 124)
"""#

    private static let codexLiveNodeScript = #"""
const { spawn } = require("node:child_process");
const env = { ...process.env };
if (process.argv[1]) env.CODEX_HOME = process.argv[1];
const c = spawn("codex", ["app-server"], { env, stdio: ["pipe", "pipe", "pipe"] });
const iReq = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "adari", version: "0.1.4" } } }) + "\n";
const rReq = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: null }) + "\n";
let buf = "", sentR = false, done = false;
const end = (code) => { if (done) return; done = true; clearTimeout(t); try { c.stdin.end(); } catch {} try { c.kill("SIGTERM"); } catch {} process.exit(code); };
const t = setTimeout(() => end(124), 6000);
const handle = (raw) => {
  const line = raw.trim();
  if (!line.startsWith("{")) return;
  try {
    const o = JSON.parse(line);
    if (o && o.id === 1 && !sentR) { sentR = true; try { c.stdin.write(rReq); } catch {} }
    else if (o && o.id === 2) {
      if (o.result && typeof o.result === "object") { process.stdout.write(line + "\n"); end(0); }
      else end(1);
    }
  } catch {}
};
c.on("error", () => end(1));
c.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    handle(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (done) return;
  }
});
c.on("close", (code) => { if (!done && buf.trim()) handle(buf); end(code == null ? 1 : code); });
try { c.stdin.write(iReq); } catch {}
"""#

    private static let codexTailNodeScript = #"""
const fs = require("node:fs"), p = require("node:path");
const files = [];
const roots = [p.join(process.argv[1], "sessions"), p.join(process.argv[1], "archived_sessions")];
let n = 0;
for (const r of roots) {
  if (!fs.existsSync(r)) continue;
  const st = [r];
  while (st.length && n < 2500) {
    const d = st.pop(); let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of es) {
      n++; const f = p.join(d, e.name);
      if (e.isDirectory()) st.push(f);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        try { const s = fs.statSync(f); files.push({ f, m: s.mtimeMs, s: s.size }); } catch {}
      }
    }
  }
}
files.sort((a, b) => b.m - a.m);
for (const item of files.slice(0, 5)) {
  let fd;
  try {
    const len = Math.min(item.s, 262144);
    if (len <= 0) continue;
    fd = fs.openSync(item.f, "r");
    const buf = Buffer.alloc(len);
    const rd = fs.readSync(fd, buf, 0, len, Math.max(0, item.s - len));
    const ls = buf.subarray(0, rd).toString("utf8").split(/\r?\n/).filter((l) => l.includes("rate_limits"));
    if (ls.length > 0) {
      const main = ls.some((l) => {
        try {
          const o = JSON.parse(l);
          const rl = (o.payload && o.payload.rate_limits) || o.rate_limits;
          if (!rl || typeof rl !== "object") return false;
          const lid = rl.limit_id || rl.limitId;
          if (typeof lid === "string" && lid.trim() && lid.trim().toLowerCase() !== "codex") return false;
          return Boolean(rl.primary || rl.secondary || rl.five_hour || rl.fiveHour || rl.weekly);
        } catch { return false; }
      });
      if (main) { process.stdout.write(Math.floor(item.m / 1000) + "\n" + ls.slice(-20).join("\n") + "\n"); process.exit(0); }
    }
  } catch {} finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}
"""#

    public static func isValidToken(_ token: String) -> Bool {
        guard token.count >= 16, token.count <= 64 else { return false }
        return token.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 48 && scalar.value <= 57)
                || (scalar.value >= 65 && scalar.value <= 90)
                || (scalar.value >= 97 && scalar.value <= 122)
        }
    }

    public static func generateToken() -> String {
        let chars = Array("0123456789abcdef")
        var out = ""
        out.reserveCapacity(24)
        for _ in 0..<24 {
            out.append(chars[Int.random(in: 0..<chars.count)])
        }
        return out
    }

    private static let peerPingNodeScript = #"""
const net = require("node:net");
const p = process.argv[1];
if (!p) process.exit(0);
const s = net.createConnection(p);
let finished = false;
const done = () => {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  try { s.destroy(); } catch {}
  process.exit(0);
};
const timer = setTimeout(done, 5500);
s.on("connect", () => {
  try { s.write('{"op":"refresh"}\n'); } catch { done(); }
});
let buf = "";
s.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  if (buf.includes("\n")) done();
});
s.on("error", done);
s.on("end", done);
"""#

    private static let peerFreshNodeScript = #"""
const fs = require("node:fs"), path = require("node:path");
try {
  const p = process.argv[1];
  const cfg = JSON.parse(process.argv[2]);
  const freshMs = Math.max(60000, Number(process.argv[3]) || 1200000);
  const claudeHeadless = process.argv[4] !== "0";
  const st = fs.lstatSync(p);
  if (!st.isFile() || st.size > 2097152) throw Error();
  const data = JSON.parse(fs.readFileSync(p, "utf8"));
  if (!data || data.schemaVersion !== 1 || !Array.isArray(data.providers)) {
    process.stdout.write("0 0\n,\n");
    process.exit(0);
  }
  const written = Date.parse(data.writtenAt);
  const now = Date.now();
  const age = now - written;
  const outerFresh = Number.isFinite(written) && age >= -60000 && age <= freshMs;
  const isFreshLiveCard = (card) => {
    if (!card || (card.status && card.status !== "ok") || card.stale === true) return false;
    if (!Array.isArray(card.windows) || card.windows.length === 0) return false;
    const cTs = Date.parse(card.checkedAt);
    const obs = Number.isFinite(cTs) ? Math.min(written, cTs) : written;
    const cAge = now - obs;
    return Number.isFinite(cAge) && cAge >= -60000 && cAge <= freshMs;
  };
  const coveredKeys = new Set();
  if (outerFresh) {
    for (const card of data.providers) {
      if (isFreshLiveCard(card)) {
        coveredKeys.add(String(card.provider) + ":" + String(card.profileKey || "default"));
      }
    }
  }
  const home = process.env.HOME || "";
  const expand = (d) => d === "~" ? home : (d.startsWith("~/") ? path.join(home, d.slice(2)) : d);
  const liveEnabled = (prov) => {
    if (!cfg || !cfg.enabled || cfg.enabled[prov] === false) return false;
    if (prov === "claude") return claudeHeadless;
    return prov === "codex" || prov === "agy";
  };
  const caps = { claude: 16, codex: 8, agy: 16 };
  const counts = { claude: 0, codex: 0, agy: 0 };
  const required = [];
  for (const x of (cfg.extraProfiles || [])) {
    if (!liveEnabled(x.provider)) continue;
    if (counts[x.provider] >= caps[x.provider]) continue;
    try {
      if (!fs.statSync(expand(x.configDir)).isDirectory()) continue;
    } catch { continue; }
    counts[x.provider] += 1;
    required.push(x.provider + ":" + x.id);
  }
  for (const d of (cfg.profileScanDirs || [])) {
    if (!liveEnabled(d.provider)) continue;
    const base = expand(d.parentDir);
    let entries;
    try { entries = fs.readdirSync(base).sort(); } catch { continue; }
    for (const bn of entries) {
      if (counts[d.provider] >= caps[d.provider]) break;
      if (!bn || bn.startsWith(".") || /[\x00-\x1f\x7f]/.test(bn)) continue;
      try {
        if (!fs.statSync(path.join(base, bn)).isDirectory()) continue;
      } catch { continue; }
      counts[d.provider] += 1;
      required.push(d.provider + ":scan:" + d.id + ":" + bn);
    }
  }
  const allSeatsCovered = required.every((k) => coveredKeys.has(k));
  const allLiveCardsHealthy = data.providers.every((card) => {
    if (!card || !liveEnabled(card.provider)) return true;
    if (card.provider === "agy" && card.status === "unavailable" && /not installed/i.test(String(card.message || ""))) return true;
    const key = String(card.provider) + ":" + String(card.profileKey || "default");
    return coveredKeys.has(key);
  });
  const fresh = outerFresh && allSeatsCovered && allLiveCardsHealthy && coveredKeys.size > 0 ? 1 : 0;
  const hasSpend = data.hostSpend && typeof data.hostSpend === "object" && !data.hostSpend.partial ? 1 : 0;
  const coveredLine = outerFresh && coveredKeys.size > 0 ? ("," + Array.from(coveredKeys).join(",") + ",") : ",";
  process.stdout.write(fresh + " " + hasSpend + "\n" + coveredLine + "\n");
} catch {
  process.stdout.write("0 0\n,\n");
}
"""#

    private static let peerFreshPythonScript = #"""
import datetime, json, os, re, stat, sys, time
try:
    p = sys.argv[1]
    cfg = json.loads(sys.argv[2])
    fresh_ms = max(60000.0, float(sys.argv[3]) if len(sys.argv) > 3 else 1200000.0)
    claude_headless = (sys.argv[4] != "0") if len(sys.argv) > 4 else True
    st = os.lstat(p)
    if not stat.S_ISREG(st.st_mode) or st.st_size > 2097152:
        raise RuntimeError()
    with open(p, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict) or data.get("schemaVersion") != 1 or not isinstance(data.get("providers"), list):
        sys.stdout.write("0 0\n,\n")
        sys.exit(0)
    def parse_ts(s):
        if not isinstance(s, str) or not s:
            return None
        v = s.strip()
        if v.endswith("Z") or v.endswith("z"):
            v = v[:-1] + "+00:00"
        v = re.sub(r"\.(\d+)", lambda m: "." + (m.group(1) + "000000")[:6], v, count=1)
        try:
            dt = datetime.datetime.fromisoformat(v)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=datetime.timezone.utc)
            return dt.timestamp() * 1000.0
        except Exception:
            return None
    written = parse_ts(data.get("writtenAt"))
    now = time.time() * 1000.0
    outer_fresh = written is not None and -60000.0 <= (now - written) <= fresh_ms
    def is_fresh_live(card):
        if not isinstance(card, dict):
            return False
        st_val = card.get("status")
        if (st_val and st_val != "ok") or card.get("stale") is True:
            return False
        wins = card.get("windows")
        if not isinstance(wins, list) or len(wins) == 0:
            return False
        cts = parse_ts(card.get("checkedAt"))
        obs = min(written, cts) if cts is not None else written
        c_age = now - obs
        return -60000.0 <= c_age <= fresh_ms
    covered = []
    covered_set = set()
    if outer_fresh:
        for card in data["providers"]:
            if is_fresh_live(card):
                k = str(card.get("provider")) + ":" + str(card.get("profileKey") or "default")
                if k not in covered_set:
                    covered_set.add(k)
                    covered.append(k)
    home = os.environ.get("HOME") or ""
    def expand(d):
        if d == "~":
            return home
        if isinstance(d, str) and d.startswith("~/"):
            return os.path.join(home, d[2:])
        return str(d or "")
    enabled = cfg.get("enabled") if isinstance(cfg, dict) and isinstance(cfg.get("enabled"), dict) else {}
    def live_enabled(prov):
        if enabled.get(prov) is False:
            return False
        if prov == "claude":
            return claude_headless
        return prov in ("codex", "agy")
    caps = {"claude": 16, "codex": 8, "agy": 16}
    counts = {"claude": 0, "codex": 0, "agy": 0}
    required = []
    for x in (cfg.get("extraProfiles") or []):
        if not isinstance(x, dict):
            continue
        prov = x.get("provider")
        if not live_enabled(prov) or counts.get(prov, 0) >= caps.get(prov, 0):
            continue
        if not os.path.isdir(expand(x.get("configDir"))):
            continue
        counts[prov] += 1
        required.append(str(prov) + ":" + str(x.get("id")))
    for d in (cfg.get("profileScanDirs") or []):
        if not isinstance(d, dict):
            continue
        prov = d.get("provider")
        if not live_enabled(prov):
            continue
        base = expand(d.get("parentDir"))
        try:
            entries = sorted(os.listdir(base))
        except Exception:
            continue
        for bn in entries:
            if counts.get(prov, 0) >= caps.get(prov, 0):
                break
            if not bn or bn.startswith(".") or any(ord(ch) < 32 or ord(ch) == 127 for ch in bn):
                continue
            if not os.path.isdir(os.path.join(base, bn)):
                continue
            counts[prov] += 1
            required.append(str(prov) + ":scan:" + str(d.get("id")) + ":" + bn)
    all_seats = all(k in covered_set for k in required)
    all_healthy = True
    for card in data["providers"]:
        if not isinstance(card, dict):
            continue
        prov = card.get("provider")
        if not live_enabled(prov):
            continue
        if prov == "agy" and card.get("status") == "unavailable" and "not installed" in str(card.get("message") or "").lower():
            continue
        k = str(prov) + ":" + str(card.get("profileKey") or "default")
        if k not in covered_set:
            all_healthy = False
            break
    fresh = 1 if (outer_fresh and all_seats and all_healthy and len(covered_set) > 0) else 0
    hs = data.get("hostSpend")
    has_spend = 1 if (isinstance(hs, dict) and not hs.get("partial")) else 0
    cov_line = ("," + ",".join(covered) + ",") if (outer_fresh and covered) else ","
    sys.stdout.write(f"{fresh} {has_spend}\n{cov_line}\n")
except Exception:
    sys.stdout.write("0 0\n,\n")
"""#

    private static let agyJsonCheckNodeScript = #"""
const s = require("node:fs").readFileSync(0, "utf8");
let i = 0;
let attempts = 0;
while (attempts < 256 && (i = s.indexOf("{", i)) >= 0) {
  attempts += 1;
  let d = 0, q = false, e = false, end = -1;
  for (let j = i; j < s.length; j += 1) {
    const c = s[j];
    if (q) {
      if (e) e = false;
      else if (c === "\\") e = true;
      else if (c === "\"") q = false;
    } else if (c === "\"") {
      q = true;
    } else if (c === "{") {
      d += 1;
    } else if (c === "}") {
      d -= 1;
      if (d === 0) { end = j; break; }
    }
  }
  if (end > i) {
    try {
      const o = JSON.parse(s.slice(i, end + 1));
      if (o && typeof o === "object" && !Array.isArray(o)) {
        const r = (o.command && typeof o.command === "object" && o.command.data) || o.data || o;
        if (r && typeof r === "object" && Array.isArray(r.groups) && r.groups.length > 0) process.exit(0);
        if (typeof o.response === "string" && o.response.trim() !== "") process.exit(0);
      }
    } catch {}
  }
  i += 1;
}
process.exit(1);
"""#

    public static func markers(_ token: String) throws -> UsageProbeMarkers {
        guard isValidToken(token) else {
            throw UsageFeedError("usage probe token must be 16-64 ASCII letters or digits")
        }
        return UsageProbeMarkers(
            begin: "\(beginMarker)-\(token)",
            peerSnapshot: "\(peerSnapshotMarker)-\(token)",
            hostConfig: "#adari-usage-host-config-\(token)",
            agyMode: "\(agyModeMarker)-\(token)",
            agyExit: "\(agyExitMarker)-\(token)",
            agyExtra: "\(agyExtraMarker)-\(token)",
            codexLive: "\(codexLiveMarker)-\(token)",
            codexTail: "\(codexTailMarker)-\(token)",
            claudeQuota: "\(claudeQuotaMarker)-\(token)",
            remoteSpend: "\(remoteSpendMarker)-\(token)",
            customCmd: "\(customCmdMarker)-\(token)",
            catalogCache: "\(catalogCacheMarker)-\(token)",
            versions: "\(versionsMarker)-\(token)",
            end: "\(endMarker)-\(token)"
        )
    }

    private static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\"'\"'") + "'"
    }

    private static func sanitizeHeaderField(_ value: String) -> String {
        value.replacingOccurrences(of: "\t", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespaces)
    }

    /// Bounded non-login POSIX `/bin/sh -c` command matching desktop's `buildUsageProbeScript`.
    public static func probeCommand(token: String, options: UsageProbeOptions = UsageProbeOptions()) throws -> String {
        let m = try markers(token)
        func isEnabled(_ kind: UsageProviderKind) -> Bool {
            options.enabledProviders[kind] ?? true
        }
        func matchesHost(_ entryHostId: String?) -> Bool {
            guard let entryHostId, !entryHostId.isEmpty, entryHostId != "*", let target = options.hostId else { return true }
            return entryHostId == target
        }

        let extraProfiles = options.extraProfiles.filter {
            matchesHost($0.hostId)
                && UsageQuotaParsers.isSafeProfileDir($0.configDir) && $0.configDir == sanitizeHeaderField($0.configDir)
                && UsageProviderKind.configurableAccountProviders.contains($0.provider)
        }
        let profileScanDirs = options.profileScanDirs.filter {
            matchesHost($0.hostId)
                && UsageQuotaParsers.isSafeProfileDir($0.parentDir) && $0.parentDir == sanitizeHeaderField($0.parentDir)
                && UsageProviderKind.configurableAccountProviders.contains($0.provider)
        }
        let customCommands = options.customQuotaCommands.filter {
            matchesHost($0.hostId) && UsageQuotaParsers.isSafeCustomCommand($0.command)
        }
        let runClaudeProbe = isEnabled(.claude) && options.claudeHeadlessProbe
        let runCodexLive = isEnabled(.codex) && options.codexLiveProbe
        let peerFreshSeconds = Int(UsageQuotaConstants.peerFreshWindowSeconds(refreshMinutes: options.refreshMinutes))
        let peerFreshMs = peerFreshSeconds * 1000

        var lines: [String] = [
            #"PATH="$HOME/.local/bin:$HOME/.claude/local:$HOME/.nvm/current/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.volta/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/snap/bin:${PATH:-}""#,
            #"for _node_bin in "$HOME"/.nvm/versions/node/*/bin; do [ ! -d "$_node_bin" ] || PATH="$PATH:$_node_bin"; done"#,
            "export PATH",
            "expand_dir() {",
            #"  case "$1" in"#,
            #"    "~") printf "%s" "$HOME" ;;"#,
            #"    "~/"*) printf "%s/%s" "$HOME" "${1#??}" ;;"#,
            #"    *) printf "%s" "$1" ;;"#,
            "  esac",
            "}",
            "run_timed() {",
            #"  _sec="$1"; shift"#,
            "  if command -v perl >/dev/null 2>&1; then",
            #"    perl -e 'alarm shift; exec @ARGV' "$_sec" "$@""#,
            "  elif command -v timeout >/dev/null 2>&1; then",
            #"    timeout "$_sec" "$@""#,
            "  else",
            #"    "$@""#,
            "  fi",
            "}",
            #"printf '\n%s\n' "# + shellQuote(m.begin),
            "_peer_fresh=0",
            "_peer_has_spend=0",
        ]

        let cfgObj: [String: Any] = [
            "enabled": Dictionary(uniqueKeysWithValues: UsageProviderKind.allCases.map { ($0.rawValue, isEnabled($0)) }),
            "extraProfiles": extraProfiles.map {
                ["id": sanitizeHeaderField($0.id), "provider": $0.provider.rawValue,
                 "label": sanitizeHeaderField($0.label), "configDir": $0.configDir]
            },
            "profileScanDirs": profileScanDirs.map {
                ["id": sanitizeHeaderField($0.id), "provider": $0.provider.rawValue, "parentDir": $0.parentDir]
            },
        ]
        let cfgStr = String(decoding: try JSONSerialization.data(withJSONObject: cfgObj), as: UTF8.self)
        let rows = extraProfiles.map {
            [$0.provider.rawValue, "extra", sanitizeHeaderField($0.id), sanitizeHeaderField($0.label), $0.configDir].joined(separator: "\t")
        } + profileScanDirs.map {
            [$0.provider.rawValue, "scan", sanitizeHeaderField($0.id), "-", $0.parentDir].joined(separator: "\t")
        }
        lines.append(contentsOf: [
            "_local_cfg=" + shellQuote(cfgStr),
            "_rows=" + shellQuote(rows.joined(separator: "\n")),
            #"_config="$HOME/\#(UsageQuotaConstants.usageHostConfigRelPath)""#,
            "_off=,",
            "_sync=",
            #"if [ ! -L "$HOME/.adari" ] && [ ! -L "$_config" ] && [ -f "$_config" ] && [ -r "$_config" ]; then"#,
            "  if command -v node >/dev/null 2>&1; then",
            "    _sync=$(node -e \(shellQuote(configNode)) \"$_config\" \"$_local_cfg\" 2>/dev/null) || _sync=",
            "  elif command -v python3 >/dev/null 2>&1; then",
            "    _sync=$(python3 -c \(shellQuote(configPython)) \"$_config\" \"$_local_cfg\" 2>/dev/null) || _sync=",
            "  fi",
            #"  if [ -n "$_sync" ]; then"#,
            #"    printf '%s\n' "# + shellQuote(m.hostConfig),
            #"    printf '%s\n' "$_sync" | head -n 1"#,
            #"    printf '%s\n' "$_sync" | sed -n '2p'"#,
            #"    _local_cfg=$(printf '%s\n' "$_sync" | sed -n '3p')"#,
            #"    _off=,$(printf '%s\n' "$_sync" | sed -n '4p'),"#,
            #"    _rows=$(printf '%s\n' "$_sync" | tail -n +5)"#,
            "  fi",
            "fi",
            #"enabled() { case "$_off" in *,"$1",*) return 1 ;; *) return 0 ;; esac; }"#,
            "_pf_covered=,",
            #"peer_has() { case "$_pf_covered" in *,"$1",*) return 0 ;; *) return 1 ;; esac; }"#,
            "each_profile() {",
            "  while IFS='\t' read -r _provider _type _id _label _path; do",
            #"    [ "$_provider" = "$1" ] || continue"#,
            #"    _base=$(expand_dir "$_path")"#,
            #"    [ -d "$_base" ] || continue"#,
            #"    if [ "$_type" = scan ]; then"#,
            #"      for _sub in "$_base"/*; do"#,
            #"        [ -d "$_sub" ] || continue"#,
            #"        _bn=$(basename "$_sub")"#,
            #"        case "$_bn" in .*|*[[:cntrl:]]*) continue ;; esac"#,
            #"        "$2" "scan:$_id:$_bn" "$_bn" "$_sub" || break 2"#,
            "      done",
            "    else",
            #"      "$2" "$_id" "$_label" "$_base" || break"#,
            "    fi",
            "  done <<ADARI_PROFILES",
            "$_rows",
            "ADARI_PROFILES",
            "}",
        ])

        // Section 0: PEER_HOST_SNAPSHOT (Adari-to-Adari peer fast-path)
        if options.includePeerSnapshot {
            lines.append(#"_peer_sock="$HOME/"# + UsageQuotaConstants.peerSocketRelPath + #"""#)
            lines.append(#"_peer_file="$HOME/"# + UsageQuotaConstants.peerSnapshotRelPath + #"""#)
            if options.forceRefresh {
                lines.append(contentsOf: [
                    #"if [ -S "$_peer_sock" ] && command -v node >/dev/null 2>&1; then"#,
                    "  run_timed 6 node -e \(shellQuote(peerPingNodeScript)) \"$_peer_sock\" >/dev/null 2>&1 || true",
                    "fi",
                ])
            }
            lines.append(contentsOf: [
                #"if [ ! -L "$HOME/.cache" ] && [ ! -L "$HOME/.cache/adari" ] && [ ! -L "$_peer_file" ] && [ -f "$_peer_file" ] && [ -r "$_peer_file" ]; then"#,
                #"  printf '%s\n' "# + shellQuote(m.peerSnapshot),
                #"  head -c 2097152 "$_peer_file" 2>/dev/null"#,
                #"  printf "\n""#,
                "  _ch_flag=\(runClaudeProbe ? "1" : "0"); enabled headless || _ch_flag=0",
                "  _pf_out=",
                "  if command -v node >/dev/null 2>&1; then",
                "    _pf_out=$(node -e \(shellQuote(peerFreshNodeScript)) \"$_peer_file\" \"$_local_cfg\" \(peerFreshMs) \"$_ch_flag\" 2>/dev/null || printf '0 0\\n,\\n')",
                "  elif command -v python3 >/dev/null 2>&1; then",
                "    _pf_out=$(python3 -c \(shellQuote(peerFreshPythonScript)) \"$_peer_file\" \"$_local_cfg\" \(peerFreshMs) \"$_ch_flag\" 2>/dev/null || printf '0 0\\n,\\n')",
                "  fi",
                #"  if [ -n "$_pf_out" ]; then"#,
                #"    _pf_res=$(printf '%s\n' "$_pf_out" | head -n 1)"#,
                #"    _pf_covered=$(printf '%s\n' "$_pf_out" | sed -n '2p')"#,
                #"    [ -n "$_pf_covered" ] || _pf_covered=,"#,
                #"    case "$_pf_res" in"#,
                #"      "1 1") _peer_fresh=1; _peer_has_spend=1 ;;"#,
                #"      "1 0") _peer_fresh=1; _peer_has_spend=0 ;;"#,
                #"      "0 1") _peer_fresh=0; _peer_has_spend=1 ;;"#,
                "    esac",
                "  fi",
                "fi",
            ])
        }

        lines.append(#"if [ "$_peer_fresh" != "1" ]; then"#)

        // Section 1: AGY
        if isEnabled(.agy) {
            lines.append(contentsOf: [
                "agy_json_ok() {",
                #"  [ "$1" = "0" ] || return 1"#,
                #"  case "$2" in"#,
                #"    *"{"*"}"*) ;;"#,
                "    *) return 1 ;;",
                "  esac",
                #"  printf "%s" "$2" | grep -q '"groups"' || printf "%s" "$2" | grep -q '"response"' || return 1"#,
                "  if command -v node >/dev/null 2>&1; then",
                #"    printf "%s" "$2" | node -e "# + shellQuote(agyJsonCheckNodeScript) + " >/dev/null 2>&1",
                "    return $?",
                "  fi",
                "  return 0",
                "}",
                "if enabled agy && ! peer_has \"agy:default\" && command -v agy >/dev/null 2>&1; then",
                "  _t0=$(date +%s 2>/dev/null || echo 0)",
                "  OUT=$(run_timed 5 agy usage --json </dev/null 2>&1); CODE=$?",
                #"  if agy_json_ok "$CODE" "$OUT"; then"#,
                "    MODE=json",
                "  else",
                "    _t1=$(date +%s 2>/dev/null || echo 0)",
                "    _rem=$((5 - (_t1 - _t0)))",
                #"    if [ "$_t0" -le 0 ] 2>/dev/null || [ "$_t1" -lt "$_t0" ] 2>/dev/null; then _rem=5; fi"#,
                #"    if [ "$_rem" -gt 0 ] 2>/dev/null; then"#,
                #"      _txt=$(run_timed "$_rem" agy usage </dev/null 2>&1); _tcode=$?"#,
                #"      if [ "$_tcode" = "0" ] && [ -n "$_txt" ]; then"#,
                #"        OUT="$_txt"; CODE="$_tcode"; MODE=text"#,
                #"      elif [ -z "$OUT" ] && [ -n "$_txt" ]; then"#,
                #"        OUT="$_txt"; CODE="$_tcode"; MODE=text"#,
                "      else",
                "        MODE=text",
                "      fi",
                "    else",
                "      MODE=text",
                "    fi",
                "  fi",
                #"  printf '%s %s\n' "# + shellQuote(m.agyMode) + #" "$MODE""#,
                #"  printf '%s %s\n' "# + shellQuote(m.agyExit) + #" "$CODE""#,
                #"  printf '%s\n' "$OUT""#,
                "else",
                #"  printf '%s missing\n' "# + shellQuote(m.agyMode),
                #"  printf '%s 127\n' "# + shellQuote(m.agyExit),
                "fi",
            ])

            lines.append("if enabled agy; then")
            lines.append(contentsOf: [
                "probe_agy_extra() {",
                #"  _pk="$1"; _pl="$2"; _pd=$(expand_dir "$3")"#,
                #"  peer_has "agy:$_pk" && return 0"#,
                #"  [ -d "$_pd" ] || return 0"#,
                "  if command -v agy >/dev/null 2>&1; then",
                "    _et0=$(date +%s 2>/dev/null || echo 0)",
                #"    _out=$(ANTIGRAVITY_HOME="$_pd" AGY_HOME="$_pd" ANTIGRAVITY_CONFIG_DIR="$_pd" AGY_CONFIG_DIR="$_pd" run_timed 5 agy usage --json </dev/null 2>&1); _code=$?"#,
                #"    if agy_json_ok "$_code" "$_out"; then"#,
                "      _mode=json",
                "    else",
                "      _et1=$(date +%s 2>/dev/null || echo 0)",
                "      _erem=$((5 - (_et1 - _et0)))",
                #"      if [ "$_et0" -le 0 ] 2>/dev/null || [ "$_et1" -lt "$_et0" ] 2>/dev/null; then _erem=5; fi"#,
                #"      if [ "$_erem" -gt 0 ] 2>/dev/null; then"#,
                #"        _etxt=$(ANTIGRAVITY_HOME="$_pd" AGY_HOME="$_pd" ANTIGRAVITY_CONFIG_DIR="$_pd" AGY_CONFIG_DIR="$_pd" run_timed "$_erem" agy usage </dev/null 2>&1); _etcode=$?"#,
                #"        if [ "$_etcode" = "0" ] && [ -n "$_etxt" ]; then"#,
                #"          _out="$_etxt"; _code="$_etcode"; _mode=text"#,
                #"        elif [ -z "$_out" ] && [ -n "$_etxt" ]; then"#,
                #"          _out="$_etxt"; _code="$_etcode"; _mode=text"#,
                "        else",
                "          _mode=text",
                "        fi",
                "      else",
                "        _mode=text",
                "      fi",
                "    fi",
                #"    printf '%s %s\t%s\t%s\t%s\n' "# + shellQuote(m.agyExtra) + #" "$_pk" "$_pl" "$_mode" "$_code""#,
                #"    printf '%s\n' "$_out" | head -c 32768"#,
                #"    printf "\n""#,
                "  fi",
                "}",
            ])
            lines.append("each_profile agy probe_agy_extra")
            lines.append("fi")
        } else {
            lines.append(#"printf '%s missing\n' "# + shellQuote(m.agyMode))
            lines.append(#"printf '%s 127\n' "# + shellQuote(m.agyExit))
        }

        // Section 2: CODEX_LIVE (`codex app-server` `account/rateLimits/read`) + CODEX_TAILS fallback
        if isEnabled(.codex) {
            lines.append("if enabled codex; then")
            if runCodexLive {
                lines.append(contentsOf: [
                    "if command -v codex >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then",
                    #"  _cl_tmp=$(mktemp -d "${TMPDIR:-/tmp}/adari-cl-XXXXXX" 2>/dev/null || echo "")"#,
                    "  _cl_idx=0",
                    "  spawn_codex_live() {",
                    #"    _pk="$1"; _pl="$2"; _cd="$3"; _i="$4""#,
                    #"    _of="$_cl_tmp/$_i.out"; _cf="$_cl_tmp/$_i.code"; _mf="$_cl_tmp/$_i.meta""#,
                    #"    printf "%s\t%s" "$_pk" "$_pl" > "$_mf""#,
                    "    (",
                    #"      _ed="""#,
                    #"      if [ -n "$_cd" ]; then _ed=$(expand_dir "$_cd"); fi"#,
                    "      node -e \(shellQuote(codexLiveNodeScript)) \"$_ed\" >\"$_of\" 2>/dev/null",
                    #"      printf "%s" "$?" > "$_cf""#,
                    "    ) &",
                    "  }",
                    #"  if [ -n "$_cl_tmp" ]; then"#,
                    #"    if ! peer_has "codex:default"; then _cl_idx=$((_cl_idx + 1)); spawn_codex_live "default" "Codex" "" "$_cl_idx"; fi"#,
                    "    next_codex() {",
                    #"      peer_has "codex:$1" && return 0"#,
                    #"      [ "$_cl_idx" -lt 8 ] || return 1"#,
                    #"      _cl_idx=$((_cl_idx + 1)); spawn_codex_live "$1" "$2" "$3" "$_cl_idx""#,
                    "    }",
                    "    each_profile codex next_codex",
                    "    wait",
                    "    _j=1",
                    #"    while [ "$_j" -le "$_cl_idx" ]; do"#,
                    #"      if [ -s "$_cl_tmp/$_j.out" ]; then"#,
                    "        _meta=$(cat \"$_cl_tmp/$_j.meta\" 2>/dev/null || echo \"default\tCodex\")",
                    #"        _code=$(cat "$_cl_tmp/$_j.code" 2>/dev/null || echo "1")"#,
                    #"        printf '%s %s\t%s\n' "# + shellQuote(m.codexLive) + #" "$_meta" "$_code""#,
                    #"        head -c 65536 "$_cl_tmp/$_j.out" 2>/dev/null"#,
                    #"        printf "\n""#,
                    "      fi",
                    "      _j=$((_j + 1))",
                    "    done",
                    #"    rm -rf "$_cl_tmp" 2>/dev/null || true"#,
                    "  fi",
                    "fi",
                ])
            }
            lines.append(contentsOf: [
                "probe_codex_dir() {",
                #"  _pk="$1"; _pl="$2"; _cd=$(expand_dir "$3")"#,
                #"  peer_has "codex:$_pk" && return 0"#,
                #"  [ -d "$_cd/sessions" ] || [ -d "$_cd/archived_sessions" ] || return 0"#,
                #"  _mt=0; _lines="""#,
                "  if command -v node >/dev/null 2>&1; then",
                "    _out=$(node -e \(shellQuote(codexTailNodeScript)) \"$_cd\" 2>/dev/null)",
                #"    if [ -n "$_out" ]; then"#,
                #"      _mt=$(printf '%s\n' "$_out" | head -n 1)"#,
                #"      _lines=$(printf '%s\n' "$_out" | tail -n +2)"#,
                "    fi",
                "  else",
                "    _cands=$(",
                #"      for _r in "$_cd/sessions" "$_cd/archived_sessions"; do"#,
                #"        [ -d "$_r" ] || continue"#,
                #"        find "$_r" -type f -name "*.jsonl" 2>/dev/null | head -n 400 | while IFS= read -r _f; do"#,
                #"          _cm=$(stat -f "%m" "$_f" 2>/dev/null || stat -c "%Y" "$_f" 2>/dev/null || echo 0)"#,
                #"          printf '%s\t%s\n' "${_cm:-0}" "$_f""#,
                "        done",
                "      done | sort -rn | head -n 5",
                "    )",
                "    while IFS='\t' read -r _cm _cf; do",
                #"      [ -n "$_cf" ] && [ -f "$_cf" ] || continue"#,
                #"      _cand_lines=$(tail -c 262144 "$_cf" 2>/dev/null | (grep -a "rate_limits" 2>/dev/null || grep "rate_limits") | tail -n 20)"#,
                #"      if [ -n "$_cand_lines" ]; then"#,
                #"        _mt="${_cm:-0}""#,
                #"        _lines="$_cand_lines""#,
                "        break",
                "      fi",
                "    done <<ADARI_CODEX_EOF",
                "$_cands",
                "ADARI_CODEX_EOF",
                "  fi",
                #"  [ -n "$_lines" ] || return 0"#,
                #"  printf '%s %s\t%s\t%s\n' "# + shellQuote(m.codexTail) + #" "$_pk" "$_pl" "${_mt:-0}""#,
                #"  printf '%s\n' "$_lines""#,
                "}",
                #"probe_codex_dir "default" "Codex" "$HOME/.codex""#,
            ])
            lines.append("each_profile codex probe_codex_dir")
            lines.append("fi")
        }

        // Section 3: CLAUDE_QUOTAS (2-step initialize -> get_usage with open stdin)
        if runClaudeProbe {
            let initReqJSON = #"{"type":"control_request","request_id":"i1","request":{"subtype":"initialize"}}"#
            let usageReqJSON = #"{"type":"control_request","request_id":"u1","request":{"subtype":"get_usage","skip_behaviors":true,"skipBehaviors":true}}"#
            let claudeSettingsJSON = #"{"disableAllHooks":true}"#
            lines.append(contentsOf: [
                "if enabled claude && enabled headless && command -v claude >/dev/null 2>&1; then",
                #"  _cq_tmp=$(mktemp -d "${TMPDIR:-/tmp}/adari-cq-XXXXXX" 2>/dev/null || echo "")"#,
                "  _cq_idx=0",
                "  spawn_claude_probe() {",
                #"    _pk="$1"; _pl="$2"; _cd="$3"; _i="$4""#,
                #"    _of="$_cq_tmp/$_i.out"; _cf="$_cq_tmp/$_i.code"; _mf="$_cq_tmp/$_i.meta""#,
                #"    printf "%s\t%s" "$_pk" "$_pl" > "$_mf""#,
                "    (",
                #"      _ed="""#,
                #"      if [ -n "$_cd" ]; then _ed=$(expand_dir "$_cd"); fi"#,
                "      if command -v node >/dev/null 2>&1; then",
                "        node -e \(shellQuote(claudeProbeNodeScript)) \"$_ed\" >\"$_of\" 2>&1",
                "      elif command -v python3 >/dev/null 2>&1; then",
                "        python3 -c \(shellQuote(claudeProbePythonScript)) \"$_ed\" >\"$_of\" 2>&1",
                "      else",
                #"        if [ -n "$_ed" ]; then"#,
                "          (printf '%s\\n' \(shellQuote(initReqJSON)); sleep 1; printf '%s\\n' \(shellQuote(usageReqJSON)); sleep 4) | CLAUDE_CONFIG_DIR=\"$_ed\" run_timed 6 claude -p --no-session-persistence --setting-sources user --settings \(shellQuote(claudeSettingsJSON)) --input-format stream-json --output-format stream-json --verbose >\"$_of\" 2>&1",
                "        else",
                "          (printf '%s\\n' \(shellQuote(initReqJSON)); sleep 1; printf '%s\\n' \(shellQuote(usageReqJSON)); sleep 4) | run_timed 6 claude -p --no-session-persistence --setting-sources user --settings \(shellQuote(claudeSettingsJSON)) --input-format stream-json --output-format stream-json --verbose >\"$_of\" 2>&1",
                "        fi",
                "      fi",
                #"      printf "%s" "$?" > "$_cf""#,
                "    ) &",
                "  }",
                #"  if [ -n "$_cq_tmp" ]; then"#,
                #"    if ! peer_has "claude:default"; then _cq_idx=$((_cq_idx + 1)); spawn_claude_probe "default" "Claude" "" "$_cq_idx"; fi"#,
                "    next_claude() {",
                #"      peer_has "claude:$1" && return 0"#,
                #"      [ "$_cq_idx" -lt 16 ] || return 1"#,
                #"      _cq_idx=$((_cq_idx + 1)); spawn_claude_probe "$1" "$2" "$3" "$_cq_idx""#,
                "    }",
                "    each_profile claude next_claude",
                "    wait",
                "    _j=1",
                #"    while [ "$_j" -le "$_cq_idx" ]; do"#,
                "      _meta=$(cat \"$_cq_tmp/$_j.meta\" 2>/dev/null || echo \"default\tClaude\")",
                #"      _code=$(cat "$_cq_tmp/$_j.code" 2>/dev/null || echo "1")"#,
                #"      printf '%s %s\t%s\n' "# + shellQuote(m.claudeQuota) + #" "$_meta" "$_code""#,
                #"      head -c 32768 "$_cq_tmp/$_j.out" 2>/dev/null"#,
                #"      printf "\n""#,
                "      _j=$((_j + 1))",
                "    done",
                #"    rm -rf "$_cq_tmp" 2>/dev/null || true"#,
                "  fi",
                "fi",
            ])
        }

        lines.append("fi")

        // Section 4: REMOTE_SPEND
        if options.includeRemoteSpend {
            lines.append(contentsOf: [
                #"if [ "$_peer_fresh" != "1" ] || [ "$_peer_has_spend" != "1" ]; then"#,
                "if command -v node >/dev/null 2>&1; then",
                #"  printf '%s\n' "# + shellQuote(m.remoteSpend),
                #"  _sp_dir="$HOME/.cache/adari""#,
                #"  _sp_js="$_sp_dir/usage-spend-v2.cjs""#,
                "  if (set -C && umask 077 && [ ! -L \"$HOME/.cache\" ] && [ ! -L \"$_sp_dir\" ] && [ ! -L \"$_sp_js\" ] && [ ! -d \"$_sp_js\" ] && mkdir -p \"$_sp_dir\" && printf '%s\\n' \(shellQuote(remoteSpendNodeScript)) > \"$_sp_js.tmp.$$\" && mv -f \"$_sp_js.tmp.$$\" \"$_sp_js\") 2>/dev/null; then",
                "    run_timed 15 node \"$_sp_js\" \"$_local_cfg\" 2>/dev/null || true",
                "  fi",
                "fi",
                "fi",
            ])
        }

        // Section 5: CUSTOM_CMD
        for cmd in customCommands {
            let provTag = cmd.provider?.rawValue ?? ""
            lines.append(contentsOf: [
                "_cc_out=$(run_timed 6 /bin/sh -c \(shellQuote(cmd.command)) </dev/null 2>&1); _cc_code=$?",
                #"printf '%s %s\t%s\t%s\t%s\n' "#
                    + shellQuote(m.customCmd) + " "
                    + shellQuote(sanitizeHeaderField(cmd.id)) + " "
                    + shellQuote(sanitizeHeaderField(cmd.label)) + " "
                    + shellQuote(provTag) + #" "$_cc_code""#,
                #"printf '%s\n' "$_cc_out" | head -c 131072"#,
            ])
        }

        // Section 5b: CATALOG_CACHE (~/.adari/catalog-cache.json, reject symlinks and oversize > 512 KB, zero extra SSH round-trips)
        lines.append(contentsOf: [
            #"_cat_file="$HOME/.adari/catalog-cache.json""#,
            #"if [ ! -L "$_cat_file" ] && [ -f "$_cat_file" ] && [ -r "$_cat_file" ]; then"#,
            #"  if command -v node >/dev/null 2>&1; then"#,
            #"    node -e 'const fs=require("node:fs");try{const fd=fs.openSync(process.argv[1],fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);try{const st=fs.fstatSync(fd);if(!st.isFile()||st.size<=0||st.size>524288)process.exit(0);const b=Buffer.alloc(st.size);if(fs.readSync(fd,b,0,b.length,0)!==b.length)process.exit(0);process.stdout.write(process.argv[2]+"\n");process.stdout.write(b);process.stdout.write("\n");}finally{fs.closeSync(fd);}}catch{}' "$_cat_file" "# + shellQuote(m.catalogCache) + " 2>/dev/null",
            "  else",
            #"    _cat_sz=$(wc -c < "$_cat_file" 2>/dev/null | tr -d '[:space:]')"#,
            #"    if [ -n "$_cat_sz" ] && [ "$_cat_sz" -gt 0 ] && [ "$_cat_sz" -le 524288 ]; then"#,
            #"      printf '%s\n' "# + shellQuote(m.catalogCache),
            #"      head -c 524289 "$_cat_file" 2>/dev/null"#,
            #"      printf '\n'"#,
            "    fi",
            "  fi",
            "fi",
        ])

        // Section 6: VERSIONS
        lines.append(contentsOf: [
            #"printf '%s\n' "# + shellQuote(m.versions),
            "for bin in herdr claude codex agy; do",
            #"  if command -v "$bin" >/dev/null 2>&1; then"#,
            #"    VER=$("$bin" --version </dev/null 2>/dev/null | head -n 1 | tr -d "\r")"#,
            #"    if [ -n "$VER" ]; then printf '%s=%s\n' "$bin" "$VER"; fi"#,
            "  fi",
            "done",
            #"printf '%s\n' "# + shellQuote(m.end),
        ])

        return "/bin/sh -c " + shellQuote(lines.joined(separator: "\n"))
    }

    public static func parseProbeOutput(_ raw: String, token: String, referenceDate: Date = Date()) -> ParsedUsageProbe? {
        guard let m = try? markers(token) else { return nil }
        let normalized = raw.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        guard let beginIdx = lines.firstIndex(of: m.begin),
              let endIdx = lines.lastIndex(of: m.end),
              endIdx > beginIdx
        else { return nil }

        let body = lines[(beginIdx + 1)..<endIdx]
        var configLines: [String] = []
        var peerSnapshotLines: [String] = []
        var agyMode: ParsedUsageProbe.AgyMode = .missing
        var agyExitCode: Int?
        var agyLines: [String] = []
        var agyExtras: [ParsedProbeAgyExtra] = []
        var codexLive: [ParsedProbeCodexLive] = []
        var codexTails: [ParsedProbeCodexTail] = []
        var claudeQuotas: [ParsedProbeClaudeQuota] = []
        var remoteSpendLines: [String] = []
        var customCommands: [ParsedProbeCustomCommand] = []
        var catalogCacheLines: [String] = []
        var cliVersions: [String: String] = [:]

        enum ActiveSection {
            case hostConfig
            case peerSnapshot
            case agy
            case agyExtra(profileKey: String, label: String, mode: ParsedUsageProbe.AgyMode, exitCode: Int?, lines: [String])
            case codexLive(profileKey: String, label: String, exitCode: Int?, lines: [String])
            case codexTail(profileKey: String, label: String, mtimeEpochSec: Double?, lines: [String])
            case claudeQuota(profileKey: String, label: String, exitCode: Int?, lines: [String])
            case remoteSpend
            case customCmd(id: String, label: String, provider: UsageProviderKind?, exitCode: Int?, lines: [String])
            case catalogCache
            case versions
        }

        var current: ActiveSection = .agy

        func flush() {
            switch current {
            case .agyExtra(let pk, let label, let mode, let exitCode, let buf):
                agyExtras.append(ParsedProbeAgyExtra(
                    profileKey: pk,
                    label: label,
                    mode: mode,
                    exitCode: exitCode,
                    output: buf.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                ))
            case .codexLive(let pk, let label, let exitCode, let buf):
                codexLive.append(ParsedProbeCodexLive(
                    profileKey: pk,
                    label: label,
                    exitCode: exitCode,
                    output: buf.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                ))
            case .codexTail(let pk, let label, let mtime, let buf):
                codexTails.append(ParsedProbeCodexTail(
                    profileKey: pk,
                    label: label,
                    mtimeEpochSec: mtime,
                    jsonl: buf.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                ))
            case .claudeQuota(let pk, let label, let exitCode, let buf):
                claudeQuotas.append(ParsedProbeClaudeQuota(
                    profileKey: pk,
                    label: label,
                    exitCode: exitCode,
                    output: buf.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                ))
            case .customCmd(let id, let label, let prov, let exitCode, let buf):
                customCommands.append(ParsedProbeCustomCommand(
                    id: id,
                    label: label,
                    provider: prov,
                    exitCode: exitCode,
                    output: buf.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                ))
            case .hostConfig, .peerSnapshot, .agy, .remoteSpend, .catalogCache, .versions:
                break
            }
        }

        let modePrefix = m.agyMode + " "
        let exitPrefix = m.agyExit + " "
        let agyExtraPrefix = m.agyExtra + " "
        let codexLivePrefix = m.codexLive + " "
        let codexPrefix = m.codexTail + " "
        let claudePrefix = m.claudeQuota + " "
        let customPrefix = m.customCmd + " "

        for line in body {
            if line == m.hostConfig {
                flush()
                current = .hostConfig
                continue
            }
            if line == m.peerSnapshot {
                flush()
                current = .peerSnapshot
                continue
            }
            if line.hasPrefix(modePrefix) {
                current = .agy
                let val = String(line.dropFirst(modePrefix.count)).trimmingCharacters(in: .whitespaces)
                if let parsed = ParsedUsageProbe.AgyMode(rawValue: val) { agyMode = parsed }
                continue
            }
            if line.hasPrefix(exitPrefix) {
                current = .agy
                let val = String(line.dropFirst(exitPrefix.count)).trimmingCharacters(in: .whitespaces)
                if let parsed = Int(val) { agyExitCode = parsed }
                continue
            }
            if line.hasPrefix(agyExtraPrefix) {
                flush()
                let parts = String(line.dropFirst(agyExtraPrefix.count)).split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
                let pk = parts.indices.contains(0) ? parts[0].trimmingCharacters(in: .whitespaces) : "extra"
                let label = parts.indices.contains(1) ? parts[1].trimmingCharacters(in: .whitespaces) : "Antigravity"
                let modeVal = parts.indices.contains(2) ? ParsedUsageProbe.AgyMode(rawValue: parts[2].trimmingCharacters(in: .whitespaces)) ?? .text : .text
                let exitVal = parts.indices.contains(3) ? Int(parts[3].trimmingCharacters(in: .whitespaces)) : nil
                current = .agyExtra(profileKey: pk.isEmpty ? "extra" : pk, label: label.isEmpty ? "Antigravity" : label, mode: modeVal, exitCode: exitVal, lines: [])
                continue
            }
            if line.hasPrefix(codexLivePrefix) {
                flush()
                let parts = String(line.dropFirst(codexLivePrefix.count)).split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
                let pk = parts.indices.contains(0) ? parts[0].trimmingCharacters(in: .whitespaces) : "default"
                let label = parts.indices.contains(1) ? parts[1].trimmingCharacters(in: .whitespaces) : "Codex"
                let exitVal = parts.indices.contains(2) ? Int(parts[2].trimmingCharacters(in: .whitespaces)) : nil
                current = .codexLive(profileKey: pk.isEmpty ? "default" : pk, label: label.isEmpty ? "Codex" : label, exitCode: exitVal, lines: [])
                continue
            }
            if line.hasPrefix(codexPrefix) {
                flush()
                let parts = String(line.dropFirst(codexPrefix.count)).split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
                let pk = parts.indices.contains(0) ? parts[0].trimmingCharacters(in: .whitespaces) : "default"
                let label = parts.indices.contains(1) ? parts[1].trimmingCharacters(in: .whitespaces) : "Codex"
                let mtimeVal = parts.indices.contains(2) ? Double(parts[2].trimmingCharacters(in: .whitespaces)) : nil
                let validMtime = (mtimeVal ?? 0) > 0 ? mtimeVal : nil
                current = .codexTail(profileKey: pk.isEmpty ? "default" : pk, label: label.isEmpty ? "Codex" : label, mtimeEpochSec: validMtime, lines: [])
                continue
            }
            if line.hasPrefix(claudePrefix) {
                flush()
                let parts = String(line.dropFirst(claudePrefix.count)).split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
                let pk = parts.indices.contains(0) ? parts[0].trimmingCharacters(in: .whitespaces) : "default"
                let label = parts.indices.contains(1) ? parts[1].trimmingCharacters(in: .whitespaces) : "Claude"
                let exitVal = parts.indices.contains(2) ? Int(parts[2].trimmingCharacters(in: .whitespaces)) : nil
                current = .claudeQuota(profileKey: pk.isEmpty ? "default" : pk, label: label.isEmpty ? "Claude" : label, exitCode: exitVal, lines: [])
                continue
            }
            if line == m.remoteSpend {
                flush()
                current = .remoteSpend
                continue
            }
            if line.hasPrefix(customPrefix) {
                flush()
                let parts = String(line.dropFirst(customPrefix.count)).split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
                let id = parts.indices.contains(0) ? parts[0].trimmingCharacters(in: .whitespaces) : "cmd-\(customCommands.count)"
                let label = parts.indices.contains(1) ? parts[1].trimmingCharacters(in: .whitespaces) : "Custom Command"
                let provStr = parts.indices.contains(2) ? parts[2].trimmingCharacters(in: .whitespaces) : ""
                let prov: UsageProviderKind? = provStr.isEmpty ? nil : UsageQuotaParsers.normalizeProviderKind(provStr)
                let exitVal = parts.indices.contains(3) ? Int(parts[3].trimmingCharacters(in: .whitespaces)) : nil
                current = .customCmd(id: id.isEmpty ? "cmd-\(customCommands.count)" : id, label: label.isEmpty ? "Custom Command" : label, provider: prov, exitCode: exitVal, lines: [])
                continue
            }
            if line == m.catalogCache {
                flush()
                current = .catalogCache
                continue
            }
            if line == m.versions {
                flush()
                current = .versions
                continue
            }

            switch current {
            case .hostConfig:
                configLines.append(line)
            case .peerSnapshot:
                peerSnapshotLines.append(line)
            case .agy:
                agyLines.append(line)
            case .remoteSpend:
                remoteSpendLines.append(line)
            case .catalogCache:
                catalogCacheLines.append(line)
            case .versions:
                if let eq = line.firstIndex(of: "=") {
                    let key = String(line[..<eq]).trimmingCharacters(in: .whitespaces)
                    let val = String(line[line.index(after: eq)...]).trimmingCharacters(in: .whitespaces)
                    if !key.isEmpty && !val.isEmpty { cliVersions[key] = val }
                }
            case .agyExtra(let pk, let label, let mode, let exitCode, var buf):
                buf.append(line)
                current = .agyExtra(profileKey: pk, label: label, mode: mode, exitCode: exitCode, lines: buf)
            case .codexLive(let pk, let label, let exitCode, var buf):
                buf.append(line)
                current = .codexLive(profileKey: pk, label: label, exitCode: exitCode, lines: buf)
            case .codexTail(let pk, let label, let mtime, var buf):
                buf.append(line)
                current = .codexTail(profileKey: pk, label: label, mtimeEpochSec: mtime, lines: buf)
            case .claudeQuota(let pk, let label, let exitCode, var buf):
                buf.append(line)
                current = .claudeQuota(profileKey: pk, label: label, exitCode: exitCode, lines: buf)
            case .customCmd(let id, let label, let prov, let exitCode, var buf):
                buf.append(line)
                current = .customCmd(id: id, label: label, provider: prov, exitCode: exitCode, lines: buf)
            }
        }
        flush()

        let spendParsed = remoteSpendLines.isEmpty
            ? ParsedRemoteSpendResult(profiles: [], partial: nil)
            : UsageQuotaParsers.parseRemoteSpendJSON(remoteSpendLines.joined(separator: "\n"), referenceDate: referenceDate)
        let peerText = peerSnapshotLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        let catalogRaw = catalogCacheLines.joined(separator: "\n")
        let catalogText = catalogRaw.trimmingCharacters(in: .whitespacesAndNewlines)
        let boundedCatalogCache: String? = (!catalogText.isEmpty && catalogRaw.utf8.count <= DynamicCatalogConstants.maxPayloadBytes)
            ? catalogText
            : nil

        var rawConfigJSONLines: [String] = []
        var parsedAliases: [UsageProfileAlias] = []
        for cLine in configLines {
            if cLine.hasPrefix("aliases\t") {
                let rawAliases = String(cLine.dropFirst("aliases\t".count))
                if let data = rawAliases.data(using: .utf8),
                   let arr = try? JSONSerialization.jsonObject(with: data) as? [[String]]
                {
                    for row in arr where row.count >= 4 {
                        guard let prov = UsageProviderKind(rawValue: row[0]),
                              prov != .custom,
                              !row[2].isEmpty, !row[3].isEmpty
                        else { continue }
                        let isScan = row[1] == "scan"
                        let lbl = row.count >= 5 && !row[4].isEmpty ? row[4] : nil
                        parsedAliases.append(UsageProfileAlias(
                            provider: prov,
                            isScan: isScan,
                            wireId: row[2],
                            localId: row[3],
                            localLabel: lbl
                        ))
                    }
                }
            } else {
                rawConfigJSONLines.append(cLine)
            }
        }
        let parsedHostConfig = UsageHostConfigMirrorV1.parse(rawConfigJSONLines.joined(separator: "\n"))

        return ParsedUsageProbe(
            peerSnapshot: peerText.isEmpty ? nil : peerText,
            hostConfig: parsedHostConfig,
            profileAliases: parsedHostConfig == nil ? [] : parsedAliases,
            agyMode: agyMode,
            agyExitCode: agyExitCode,
            agyOutput: agyLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines),
            agyExtras: agyExtras,
            codexLive: codexLive,
            codexTails: codexTails,
            claudeQuotas: claudeQuotas,
            remoteSpend: spendParsed.profiles,
            remoteSpendPartial: spendParsed.partial,
            customCommands: customCommands,
            cliVersions: cliVersions,
            catalogCache: boundedCatalogCache
        )
    }

    public static func compactCLIVersion(binary: String, rawLine: String) -> String {
        let cleaned = UsageQuotaParsers.stripANSI(rawLine).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return "" }
        if let regex = try? NSRegularExpression(pattern: #"\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b"#),
           let match = regex.firstMatch(in: cleaned, range: NSRange(cleaned.startIndex..., in: cleaned)),
           let range = Range(match.range(at: 1), in: cleaned)
        {
            return "\(binary) \(cleaned[range])"
        }
        if cleaned.lowercased().hasPrefix(binary.lowercased()) {
            return String(cleaned.prefix(40))
        }
        return "\(binary) \(String(cleaned.prefix(32)))"
    }

    public static func formatCLIVersionsSummary(_ versions: [String: String]) -> String? {
        let order = ["agy", "claude", "codex", "herdr"]
        var parts: [String] = []
        for key in order {
            guard let raw = versions[key], !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            let compact = compactCLIVersion(binary: key, rawLine: raw)
            if !compact.isEmpty {
                parts.append(compact)
            }
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

public enum UsageQuotaParsers {
    private static let bareCredentialKeys: Set<String> = [
        "token", "access", "refresh", "cookie", "cookies", "secret", "secrets", "credential", "credentials",
    ]
    private static let credentialKeys: Set<String> = [
        "accesstoken", "refreshtoken", "idtoken", "sessiontoken", "bearertoken",
        "sessionkey", "apikey", "authorization", "password", "setcookie", "clientsecret", "privatekey",
    ]

    public static func isSafeProfileDir(_ dir: String) -> Bool {
        let trimmed = dir.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 1_024 else { return false }
        guard trimmed.hasPrefix("/") || trimmed.hasPrefix("~/") else { return false }
        for scalar in trimmed.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7F { return false }
        }
        let unsafe = CharacterSet(charactersIn: "`$;|&<>\\\"'(){}!*?[]")
        if trimmed.rangeOfCharacter(from: unsafe) != nil { return false }
        if trimmed.split(separator: "/").contains("..") { return false }
        return true
    }

    public static func isSafeCustomCommand(_ command: String) -> Bool {
        let trimmed = command.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 512 else { return false }
        for scalar in trimmed.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7F { return false }
        }
        if trimmed.contains("$(") || trimmed.contains("`") { return false }
        return true
    }

    public static func cacheTTLSeconds(for prefs: UsageDeckPrefs) -> TimeInterval {
        if prefs.autoRefreshMinutes <= 0 {
            return TimeInterval(UsageQuotaConstants.defaultAutoRefreshMinutes * 60)
        }
        return max(UsageQuotaConstants.cacheTTLSeconds, TimeInterval(min(1440, prefs.autoRefreshMinutes) * 60))
    }

    private static func normalizeCredentialKey(_ key: String) -> String {
        key.lowercased().unicodeScalars.filter {
            ($0.value >= 97 && $0.value <= 122) || ($0.value >= 48 && $0.value <= 57)
        }.map(String.init).joined()
    }

    private static func isCredentialKey(_ key: String, value: Any) -> Bool {
        let k = normalizeCredentialKey(key)
        if bareCredentialKeys.contains(k) { return true }
        let carriesValue: Bool
        if let str = value as? String {
            carriesValue = !str.isEmpty
        } else if value is [String: Any] || value is [Any] {
            carriesValue = true
        } else {
            carriesValue = false
        }
        guard carriesValue else { return false }
        return credentialKeys.contains(k)
            || k.hasSuffix("token")
            || k.hasSuffix("secret")
            || k.contains("cookie")
            || k.contains("credential")
    }

    public static func findCredentialKeys(_ value: Any, path: String = "$") -> [String] {
        var found: [String] = []
        if let arr = value as? [Any] {
            for (idx, item) in arr.enumerated() {
                found.append(contentsOf: findCredentialKeys(item, path: "\(path)[\(idx)]"))
            }
        } else if let dict = value as? [String: Any] {
            for (key, child) in dict {
                if isCredentialKey(key, value: child) {
                    found.append("\(path).\(key)")
                }
                found.append(contentsOf: findCredentialKeys(child, path: "\(path).\(key)"))
            }
        }
        return found
    }

    public static func stripCredentialKeys(_ value: Any) -> Any {
        if let arr = value as? [Any] {
            return arr.map { stripCredentialKeys($0) }
        }
        if let dict = value as? [String: Any] {
            var out: [String: Any] = [:]
            for (key, child) in dict {
                if isCredentialKey(key, value: child) { continue }
                out[key] = stripCredentialKeys(child)
            }
            return out
        }
        return value
    }

    // MARK: - Privacy Masking (Hide Emails)

    public static func containsSensitiveIdentifier(_ text: String) -> Bool {
        let emailPattern = #"[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}"#
        let domainPattern = #"\b(?:[a-z0-9-]+\.)+(?:com|org|net|io|ai|dev|co|app|gg|xyz|sh|edu|gov|me|tv|uk|de|fr|jp|ca|au|in)\b"#
        let pathPattern = #"(?:^|[\s(])(?:~/|/Users/|/home/)[^\s)]+"#
        return matchesRegex(text, pattern: emailPattern)
            || matchesRegex(text, pattern: domainPattern)
            || matchesRegex(text, pattern: pathPattern)
    }

    public static func resolveAccountDisplay(
        provider: UsageProviderSnapshot,
        indexInProvider: Int,
        prefs: UsageDeckPrefs
    ) -> UsageAccountDisplay {
        let baseName = provider.provider.displayName
        let nickname = provider.allIdentityIds
            .compactMap { prefs.accountNicknames[$0]?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first(where: { !$0.isEmpty })
        let hasNickname = !(nickname ?? "").isEmpty
        let knownPlanPattern = #"\b(max|pro|plus|team|enterprise|free|ultra|heavy|premium|supergrok|business|starter|hobby)\b"#
        let inferredPlan: String? = {
            if let explicit = provider.planLabel { return explicit }
            if let acc = provider.account, matchesRegex(acc, pattern: knownPlanPattern), !containsSensitiveIdentifier(acc) {
                return acc
            }
            return nil
        }()

        if !prefs.hideEmails {
            let cleanLabel = isRedundantProviderLabel(provider.label, provider: provider.provider) ? baseName : provider.label
            let title = hasNickname ? nickname! : cleanLabel
            let subtitle: String? = {
                guard let acc = provider.account, acc != inferredPlan, acc != title else { return nil }
                return acc
            }()
            return UsageAccountDisplay(title: title, subtitle: subtitle, planLabel: inferredPlan, isMasked: false)
        }

        let safeNickname = (hasNickname && !containsSensitiveIdentifier(nickname!)) ? nickname : nil
        let fallback = "\(baseName) Account \(indexInProvider + 1)"
        return UsageAccountDisplay(title: safeNickname ?? fallback, subtitle: nil, planLabel: inferredPlan, isMasked: true)
    }

    // MARK: - Runway: burn rate, time to cap, projection at reset

    /// Readings must span at least this long before their slope is trusted over the window's average.
    private static let minHistorySpanSeconds: TimeInterval = 15 * 60
    /// The window's average burn is trusted once this share of it has elapsed.
    private static let minAverageElapsedFraction = 0.05
    /// A reading this many points below the previous one is a drop (a reset credit or a refund): the slope restarts.
    private static let dropTolerancePercent = 0.5
    /// Readings whose reset differs by more than this belong to another cycle.
    private static let sameCycleToleranceSeconds: TimeInterval = 60

    public static func windowDurationMinutes(_ win: UsageQuotaWindow) -> Double? {
        if let mins = win.windowMinutes, mins.isFinite, mins > 0 { return mins }
        switch win.windowKind {
        case .fiveHour: return 5 * 60
        case .weekly: return 7 * 24 * 60
        case .other: return nil
        }
    }

    private static func windowResetDate(_ win: UsageQuotaWindow) -> Date? {
        guard let resetsAt = win.resetsAt else { return nil }
        let seconds = resetsAt.timeIntervalSince1970
        return seconds.isFinite && seconds > 0 ? resetsAt : nil
    }

    public static func computeWindowElapsedFraction(_ win: UsageQuotaWindow, now: Date = Date()) -> Double? {
        guard let resetsAt = windowResetDate(win), let minutes = windowDurationMinutes(win) else { return nil }
        let windowSec = minutes * 60
        let remainingSec = resetsAt.timeIntervalSince(now)
        if remainingSec <= 0 { return 1.0 }
        let elapsedSec = windowSec - remainingSec
        let frac = min(1.0, max(0.0, elapsedSec / windowSec))
        return (frac * 1000).rounded() / 1000
    }

    public static func formatCompactDuration(seconds: TimeInterval) -> String {
        guard seconds.isFinite, seconds > 0 else { return "< 1m" }
        let totalMinutes = Int(floor(seconds / 60))
        if totalMinutes < 1 { return "< 1m" }
        let days = totalMinutes / (24 * 60)
        let hours = (totalMinutes % (24 * 60)) / 60
        let minutes = totalMinutes % 60
        if days > 0 {
            return hours > 0 ? "\(days)d \(hours)h" : "\(days)d"
        }
        if hours > 0 {
            return minutes > 0 ? "\(hours)h \(minutes)m" : "\(hours)h"
        }
        return "\(minutes)m"
    }

    /// The window's used percent, from usedPercent or, when that is not a number, from remainingPercent.
    public static func windowUsedPercent(_ win: UsageQuotaWindow) -> Double {
        if win.usedPercent.isFinite { return clampPercent(win.usedPercent) }
        return clampPercent(100 - win.remainingPercent)
    }

    /// The window's own readings in its current cycle: oldest first, one per instant, none after now or the reset.
    public static func windowCycleSamples(_ win: UsageQuotaWindow, now: Date = Date()) -> [UsageWindowSample] {
        let reset = windowResetDate(win)
        let minutes = windowDurationMinutes(win)
        var cycleStart: Date?
        if let reset, let minutes { cycleStart = reset.addingTimeInterval(-minutes * 60) }
        let upper = reset.map { min(now, $0) } ?? now
        var points: [(offset: Int, sample: UsageWindowSample)] = []
        for (offset, sample) in (win.history ?? []).enumerated() {
            let seconds = sample.capturedAt.timeIntervalSince1970
            guard seconds.isFinite, sample.usedPercent.isFinite else { continue }
            if let cycleStart, sample.capturedAt <= cycleStart { continue }
            if sample.capturedAt > upper { continue }
            points.append((offset, UsageWindowSample(capturedAt: sample.capturedAt, usedPercent: clampPercent(sample.usedPercent))))
        }
        points.sort { $0.sample.capturedAt != $1.sample.capturedAt ? $0.sample.capturedAt < $1.sample.capturedAt : $0.offset < $1.offset }
        var unique: [UsageWindowSample] = []
        for point in points {
            if let last = unique.last, last.capturedAt == point.sample.capturedAt {
                unique[unique.count - 1] = point.sample
            } else {
                unique.append(point.sample)
            }
        }
        return unique
    }

    private struct BurnEstimate {
        let ratePerSecond: Double
        let source: UsageBurnSource
        /// Seconds from now to the reading the projection starts from (0 or less).
        let anchorOffset: TimeInterval
        let anchorUsed: Double
    }

    /// Burn from the window's own readings (recency-weighted slope of the run after the last drop, once it spans
    /// 15 minutes), else the window's average since it opened (once 5% of it has elapsed), else unknown.
    private static func estimateBurn(_ win: UsageQuotaWindow, used: Double, now: Date, reset: Date?, windowSeconds: Double?) -> BurnEstimate? {
        let samples = windowCycleSamples(win, now: now)
        var start = 0
        if samples.count > 1 {
            for index in 1..<samples.count where samples[index].usedPercent < samples[index - 1].usedPercent - dropTolerancePercent {
                start = index
            }
        }
        let run = Array(samples[start...])
        if let first = run.first, let latest = run.last {
            let droppedSince = used < latest.usedPercent - dropTolerancePercent
            if !droppedSince, run.count >= 2, latest.capturedAt.timeIntervalSince(first.capturedAt) >= minHistorySpanSeconds {
                var weightedUsed = 0.0
                var weightedSeconds = 0.0
                for index in 1..<run.count {
                    let weight = Double(index)
                    weightedUsed += weight * max(0, run[index].usedPercent - run[index - 1].usedPercent)
                    weightedSeconds += weight * run[index].capturedAt.timeIntervalSince(run[index - 1].capturedAt)
                }
                let rate = weightedSeconds > 0 ? weightedUsed / weightedSeconds : 0
                if rate.isFinite, rate >= 0 {
                    let fresh = abs(latest.usedPercent - used) <= dropTolerancePercent
                    return BurnEstimate(
                        ratePerSecond: rate,
                        source: .history,
                        anchorOffset: fresh ? latest.capturedAt.timeIntervalSince(now) : 0,
                        anchorUsed: fresh ? latest.usedPercent : used
                    )
                }
            }
        }
        if let reset, let windowSeconds {
            let elapsed = windowSeconds - reset.timeIntervalSince(now)
            if elapsed > 0, elapsed >= windowSeconds * minAverageElapsedFraction {
                let rate = used / elapsed
                if rate.isFinite, rate >= 0 {
                    return BurnEstimate(ratePerSecond: rate, source: .average, anchorOffset: 0, anchorUsed: used)
                }
            }
        }
        return nil
    }

    /// Where a window is headed: capped, capping before its reset (and when), or safe through it (and how full it ends),
    /// from its burn. Every figure is finite and in range: no NaN, infinity or negative time ever leaves here.
    public static func computeWindowRunway(_ win: UsageQuotaWindow, now: Date = Date()) -> UsageWindowRunway {
        let used = windowUsedPercent(win)
        let reset = windowResetDate(win)
        let windowSeconds = windowDurationMinutes(win).map { $0 * 60 }

        if let reset, reset <= now {
            return UsageWindowRunway(status: .resetPassed, risk: .safe, usedPercent: used, headline: "Reset since last read")
        }

        let resetIn = reset.map { $0.timeIntervalSince(now) }
        let elapsed = computeWindowElapsedFraction(win, now: now)
        let burn = estimateBurn(win, used: used, now: now, reset: reset, windowSeconds: windowSeconds)
        let burnPerHour = burn.map { ($0.ratePerSecond * 3600 * 100).rounded() / 100 }
        let source = burn?.source ?? UsageBurnSource.none
        func runway(
            _ status: UsageRunwayStatus,
            _ risk: UsageRunwayRisk,
            projected: Double? = nil,
            overrun: Bool = false,
            capIn: TimeInterval? = nil,
            _ headline: String
        ) -> UsageWindowRunway {
            UsageWindowRunway(
                status: status,
                risk: risk,
                usedPercent: used,
                elapsedFraction: elapsed,
                burnPctPerHour: burnPerHour,
                burnSource: source,
                projectedUsedPercent: projected,
                overrun: overrun,
                capInSeconds: capIn,
                resetInSeconds: resetIn,
                headline: headline
            )
        }

        if used >= 100 {
            return runway(.capped, .cap, projected: 100, capIn: 0, "Capped")
        }
        guard let burn else {
            let risk: UsageRunwayRisk = used >= UsageQuotaConstants.runwayWatchPercent ? .watch : .safe
            let headline = reset != nil ? "Early in window" : (used <= 0 ? "Not started" : "No reset time")
            return runway(reset == nil ? .noReset : .early, risk, headline)
        }

        var capInRaw: TimeInterval?
        if burn.ratePerSecond > 0 {
            let raw = burn.anchorOffset + (100 - burn.anchorUsed) / burn.ratePerSecond
            if raw.isFinite { capInRaw = raw }
        }
        let capIn = capInRaw.map { max(0, ($0 * 1000).rounded() / 1000) }

        guard let reset, let resetIn else {
            let risk: UsageRunwayRisk = used >= UsageQuotaConstants.runwayWatchPercent ? .watch : .safe
            return runway(.noReset, risk, capIn: capIn, "No reset time")
        }

        if let capInRaw, let capIn, capInRaw < resetIn {
            let headline = capIn < 60 ? "Cap any minute" : "Cap in \(formatCompactDuration(seconds: capIn))"
            return runway(.capBeforeReset, .cap, projected: 100, overrun: true, capIn: capIn, headline)
        }

        let projected = clampPercent(burn.anchorUsed + burn.ratePerSecond * (reset.timeIntervalSince(now) - burn.anchorOffset))
        let risk: UsageRunwayRisk = projected >= UsageQuotaConstants.runwayWatchPercent ? .watch : .safe
        return runway(.safeThroughReset, risk, projected: projected, "Safe through reset")
    }

    /// The compact pace words kept on the window for older readers of the snapshot ("Cap in 2h", "~38% left at reset").
    public static func runwayPace(_ runway: UsageWindowRunway) -> (status: UsageWindowPaceStatus, label: String)? {
        switch runway.status {
        case .capped, .capBeforeReset:
            return (.capBeforeReset, runway.headline)
        case .safeThroughReset:
            let left = Int(max(0, min(100, 100 - (runway.projectedUsedPercent ?? runway.usedPercent))).rounded())
            return (.resetBeforeCap, "~\(left)% left at reset")
        default:
            return nil
        }
    }

    /// Burn in percent per hour as a short figure: "idle", "<0.1%/h", "4.2%/h", "18%/h", "n/a".
    public static func formatBurnRate(_ runway: UsageWindowRunway) -> String {
        guard let rate = runway.burnPctPerHour, rate.isFinite, runway.burnSource != .none else { return "n/a" }
        if rate <= 0 { return "idle" }
        if rate < 0.1 { return "<0.1%/h" }
        if rate < 10 { return String(format: "%.1f%%/h", (rate * 10).rounded() / 10) }
        return "\(Int(rate.rounded()))%/h"
    }

    /// The short length tag shown after a window name ("5h", "7d"), or nil when the name already says it.
    public static func windowKindTag(_ win: UsageQuotaWindow, name: String) -> String? {
        if win.windowKind == .other { return nil }
        let tag = win.windowKind == .weekly ? "7d" : "5h"
        let lower = name.lowercased()
        if lower.contains(tag) { return nil }
        if win.windowKind == .fiveHour, ["5-hour", "five-hour", "5 hour"].contains(where: { lower.contains($0) }) { return nil }
        return tag
    }

    /// The Burn cell: observed burn as is, a window average marked "~" (an estimate, not a reading).
    public static func formatBurnCell(_ runway: UsageWindowRunway) -> String {
        let text = formatBurnRate(runway)
        return runway.burnSource == .average && text != "n/a" && text != "idle" ? "~\(text)" : text
    }

    /// The Cap ETA cell: "now", "1h 12m", "after reset", "~3h" (no reset known), "n/a".
    public static func formatCapEta(_ runway: UsageWindowRunway) -> String {
        switch runway.status {
        case .capped:
            return "now"
        case .capBeforeReset:
            guard let capIn = runway.capInSeconds, capIn >= 60 else { return "< 1m" }
            return formatCompactDuration(seconds: capIn)
        case .safeThroughReset:
            return "after reset"
        case .noReset:
            return runway.capInSeconds.map { "~\(formatCompactDuration(seconds: $0))" } ?? "n/a"
        default:
            return "n/a"
        }
    }

    /// The Resets in cell: "2h 40m", "passed", "not started", "n/a".
    public static func formatResetsIn(_ runway: UsageWindowRunway) -> String {
        if runway.status == .resetPassed { return "passed" }
        if let resetIn = runway.resetInSeconds { return formatCompactDuration(seconds: resetIn) }
        return runway.headline == "Not started" ? "not started" : "n/a"
    }

    /// The Projected cell: the used percent at reset ("100%+" when it overruns), "n/a" when nothing projects.
    public static func formatProjected(_ runway: UsageWindowRunway) -> String {
        if runway.overrun { return "100%+" }
        guard let projected = runway.projectedUsedPercent else { return "n/a" }
        return formatUsagePercent(projected)
    }

    /// A percent as the deck prints it: whole numbers, one decimal under 10 when it has one, always 0...100.
    public static func formatUsagePercent(_ value: Double) -> String {
        guard value.isFinite else { return "0%" }
        let clamped = max(0, min(100, value))
        let rounded1 = (clamped * 10).rounded() / 10
        if rounded1.rounded() == rounded1 || clamped >= 10 { return "\(Int(clamped.rounded()))%" }
        return String(format: "%.1f%%", rounded1)
    }

    /// Puts the stored readings of the window's current cycle on it (merged with any it carries, newest kept).
    public static func attachWindowHistory(_ win: UsageQuotaWindow, points: [UsageQuotaHistoryPoint]) -> UsageQuotaWindow {
        var byMs: [Double: UsageWindowSample] = [:]
        func msKey(_ date: Date) -> Double? {
            let ms = (date.timeIntervalSince1970 * 1000).rounded()
            return ms.isFinite ? ms : nil
        }
        for sample in win.history ?? [] {
            guard let ms = msKey(sample.capturedAt), sample.usedPercent.isFinite else { continue }
            byMs[ms] = UsageWindowSample(capturedAt: Date(timeIntervalSince1970: ms / 1000), usedPercent: clampPercent(sample.usedPercent))
        }
        if let reset = windowResetDate(win) {
            for point in points {
                guard let ms = msKey(point.capturedAt), point.usedPercent.isFinite else { continue }
                if abs(point.resetsAt.timeIntervalSince(reset)) > sameCycleToleranceSeconds { continue }
                byMs[ms] = UsageWindowSample(capturedAt: Date(timeIntervalSince1970: ms / 1000), usedPercent: clampPercent(point.usedPercent))
            }
        }
        let history = byMs.sorted { $0.key < $1.key }.suffix(UsageQuotaConstants.usageWindowHistoryMax).map(\.value)
        return win.replacing(history: history.isEmpty ? nil : Array(history))
    }

    /// The window with its current-cycle readings attached and its elapsed share and pace words recomputed for now.
    /// Pace words a peer or a cache carried are dropped when the window has a reset (they were true when written).
    public static func enrichWindowPace(
        _ win: UsageQuotaWindow,
        history: [UsageQuotaHistoryPoint] = [],
        now: Date = Date()
    ) -> UsageQuotaWindow {
        let withHistory = attachWindowHistory(win, points: history)
        let runway = computeWindowRunway(withHistory, now: now)
        let pace = runwayPace(runway)
        let keepGiven = withHistory.resetsAt == nil && pace == nil
        let elapsed = runway.elapsedFraction ?? (withHistory.resetsAt == nil ? withHistory.elapsedFraction : nil)
        let status: UsageWindowPaceStatus?
        let label: String?
        if let pace {
            status = pace.status
            label = pace.label
        } else if keepGiven, let given = withHistory.paceStatus, let givenLabel = withHistory.paceLabel {
            status = given
            label = givenLabel
        } else {
            status = nil
            label = nil
        }
        return withHistory.replacing(elapsedFraction: elapsed, paceStatus: status, paceLabel: label)
    }

    /// The window's name as rows show it: its bucket group first when it has one ("Gemini Models · Weekly").
    public static func windowDisplayName(_ win: UsageQuotaWindow) -> String {
        let label = win.label.trimmingCharacters(in: .whitespacesAndNewlines)
        let group = (win.group ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if group.isEmpty || label.lowercased().contains(group.lowercased()) { return label }
        return "\(group) · \(label)"
    }

    private static func runwayTier(_ row: UsageRunwayRow) -> Int {
        if row.stale || row.runway.status == .resetPassed { return 3 }
        if row.runway.status == .capped { return 0 }
        if row.runway.status == .capBeforeReset { return 1 }
        return 2
    }

    /// Runway order: capped windows (locked longest first), then windows capping before their reset (soonest cap first),
    /// then the rest by how full they end the cycle, then stale readings and windows that reset since they were read.
    public static func runwayRowPrecedes(_ a: UsageRunwayRow, _ b: UsageRunwayRow) -> Bool {
        let tierA = runwayTier(a)
        let tierB = runwayTier(b)
        if tierA != tierB { return tierA < tierB }
        switch tierA {
        case 0:
            let diff = (b.runway.resetInSeconds ?? 0) - (a.runway.resetInSeconds ?? 0)
            if diff != 0 { return diff < 0 }
        case 1:
            let diff = (a.runway.capInSeconds ?? 0) - (b.runway.capInSeconds ?? 0)
            if diff != 0 { return diff < 0 }
        case 2:
            let endA = a.runway.projectedUsedPercent ?? a.runway.usedPercent
            let endB = b.runway.projectedUsedPercent ?? b.runway.usedPercent
            if endA != endB { return endA > endB }
        default:
            break
        }
        if a.runway.usedPercent != b.runway.usedPercent { return a.runway.usedPercent > b.runway.usedPercent }
        return a.key < b.key
    }

    /// Each account's place among the snapshot's accounts of its provider ("Claude Account 2" stays 2 under any filter).
    public static func providerIndexMap(_ providers: [UsageProviderSnapshot]) -> [String: Int] {
        var counts: [UsageProviderKind: Int] = [:]
        var map: [String: Int] = [:]
        for item in providers {
            let index = counts[item.provider] ?? 0
            if map[item.id] == nil { map[item.id] = index }
            counts[item.provider] = index + 1
        }
        return map
    }

    /// Every window of the given accounts as a runway row, ranked by `runwayRowPrecedes`. Account names follow Hide
    /// emails and nicknames; `indexMap` keeps "Claude Account 2" stable when a host filter hides other accounts.
    public static func buildRunwayRows(
        _ providers: [UsageProviderSnapshot],
        prefs: UsageDeckPrefs,
        now: Date = Date(),
        indexMap: [String: Int]? = nil
    ) -> [UsageRunwayRow] {
        var counts: [UsageProviderKind: Int] = [:]
        var seen: Set<String> = []
        var rows: [UsageRunwayRow] = []
        for provider in providers {
            let fallbackIndex = counts[provider.provider] ?? 0
            counts[provider.provider] = fallbackIndex + 1
            if provider.windows.isEmpty { continue }
            let display = resolveAccountDisplay(provider: provider, indexInProvider: indexMap?[provider.id] ?? fallbackIndex, prefs: prefs)
            let hostLabel = provider.hostLabel ?? provider.hostId
            for (index, win) in provider.windows.enumerated() {
                var key = "\(provider.id)::\(win.id)"
                if seen.contains(key) { key = "\(key)::\(index)" }
                seen.insert(key)
                rows.append(UsageRunwayRow(
                    key: key,
                    providerId: provider.id,
                    provider: provider.provider,
                    providerName: provider.provider.displayName,
                    accountTitle: display.title,
                    planLabel: display.planLabel,
                    hostId: provider.hostId,
                    hostLabel: hostLabel,
                    window: win,
                    windowName: windowDisplayName(win),
                    runway: computeWindowRunway(win, now: now),
                    stale: provider.stale == true
                ))
            }
        }
        return rows.sorted(by: runwayRowPrecedes)
    }

    /// The burn chart for one window: its readings as a stepped line over the cycle (each holds until the next, the last
    /// until now), the projection from now to the cap or the reset, the overrun stretch, and the now and reset rules.
    /// Fewer than 2 readings is "warming": the rules and any projection still draw, so the chart is never empty.
    public static func buildBurnChart(_ win: UsageQuotaWindow, now: Date = Date()) -> UsageBurnChart {
        let runway = computeWindowRunway(win, now: now)
        let used = runway.usedPercent
        let reset = windowResetDate(win)
        let minutes = windowDurationMinutes(win)
        var samples = windowCycleSamples(win, now: now)
        if runway.status != .resetPassed {
            let last = samples.last
            if last == nil || abs(last!.usedPercent - used) > dropTolerancePercent {
                let at = (last.map { $0.capturedAt >= now } ?? false) ? last!.capturedAt.addingTimeInterval(0.001) : now
                samples.append(UsageWindowSample(capturedAt: at, usedPercent: used))
            }
        }

        var start: Date
        var end: Date
        if let reset, let minutes {
            start = reset.addingTimeInterval(-minutes * 60)
            end = reset
        } else if let first = samples.first {
            let span = max(3600, now.timeIntervalSince(first.capturedAt))
            start = first.capturedAt
            end = now.addingTimeInterval(span * 0.25)
        } else {
            start = now.addingTimeInterval(-5 * 3600)
            end = now.addingTimeInterval(3600)
        }
        if !(end > start) { end = start.addingTimeInterval(60) }
        let total = end.timeIntervalSince(start)
        func xOf(_ date: Date) -> Double {
            let x = date.timeIntervalSince(start) / total
            return x.isFinite ? (max(0, min(1, x)) * 10_000).rounded() / 10_000 : 0
        }

        let nowX = xOf(now)
        let points = samples.map { UsageBurnChartPoint(x: xOf($0.capturedAt), y: clampPercent($0.usedPercent)) }
        var steps: [UsageBurnChartPoint] = []
        for (index, point) in points.enumerated() {
            if index > 0 { steps.append(UsageBurnChartPoint(x: point.x, y: points[index - 1].y)) }
            steps.append(point)
        }
        if let tail = points.last, runway.status != .resetPassed, nowX > tail.x {
            steps.append(UsageBurnChartPoint(x: nowX, y: tail.y))
        }

        let from = UsageBurnChartPoint(x: nowX, y: clampPercent(used))
        var projectionTo: UsageBurnChartPoint?
        var overrunFrom: Double?
        var overrunTo: Double?
        if runway.status == .capBeforeReset, let capIn = runway.capInSeconds {
            let capX = xOf(now.addingTimeInterval(capIn))
            projectionTo = UsageBurnChartPoint(x: capX, y: 100)
            if let reset {
                overrunFrom = capX
                overrunTo = xOf(reset)
            }
        } else if runway.status == .safeThroughReset, let reset, let projected = runway.projectedUsedPercent {
            projectionTo = UsageBurnChartPoint(x: xOf(reset), y: clampPercent(projected))
        } else if runway.status == .noReset, let perHour = runway.burnPctPerHour {
            let endUsed = used + perHour / 3600 * end.timeIntervalSince(now)
            projectionTo = UsageBurnChartPoint(x: 1, y: clampPercent(endUsed))
        }

        return UsageBurnChart(
            state: samples.count >= 2 ? .ready : .warming,
            sampleCount: samples.count,
            start: start,
            end: end,
            steps: steps,
            samples: points,
            projectionFrom: projectionTo == nil ? nil : from,
            projectionTo: projectionTo,
            overrunFromX: overrunFrom,
            overrunToX: overrunTo,
            nowX: nowX,
            resetX: reset.map(xOf)
        )
    }

    // MARK: - Filtering, Host Slicing, Tightest Summary, Dynamic Pools & Spend Summary

    public static func filterVisibleProviders(
        _ providers: [UsageProviderSnapshot],
        prefs: UsageDeckPrefs
    ) -> [UsageProviderSnapshot] {
        let hidden = Set(prefs.hiddenAccountIds)
        return providers.filter { card in
            prefs.isProviderEnabled(card.provider) && !card.allIdentityIds.contains(where: { hidden.contains($0) })
        }
    }

    public static func filterUsageSnapshotByHost(
        _ snapshot: UsageDeckSnapshot,
        hostId: String?,
        prefs: UsageDeckPrefs,
        now: Date = Date()
    ) -> UsageDeckSnapshot {
        let visible = filterVisibleProviders(snapshot.providers, prefs: prefs)
        let filtered: [UsageProviderSnapshot]
        if let hostId, !hostId.isEmpty, hostId != "all" {
            filtered = visible.filter { $0.hostId == hostId }
        } else {
            filtered = visible
        }
        let apiValue = buildApiValueSummary(filtered, enabledProviders: prefs.enabledProviders)
        let pools = buildProviderPools(filtered, prefs: prefs, now: now, indexMap: providerIndexMap(snapshot.providers))
        return UsageDeckSnapshot(
            checkedAt: snapshot.checkedAt,
            nextRefreshAt: snapshot.nextRefreshAt,
            providers: filtered,
            apiValue: apiValue,
            pools: pools,
            scanProgress: snapshot.scanProgress
        )
    }

    public static func tightestUsageSummary(
        _ snapshot: UsageDeckSnapshot?,
        prefs: UsageDeckPrefs = .default
    ) -> UsageTightestSummary? {
        guard let snapshot else { return nil }
        let visible = filterVisibleProviders(snapshot.providers, prefs: prefs)
        var bestRem: Double?
        var bestKind: UsageWindowKind = .other
        var bestHasReset = false
        var bestGroupRank = Int.max
        for provider in visible {
            if provider.status != .ok || provider.stale == true { continue }
            for win in provider.windows {
                let rem = clampPercent(win.remainingPercent)
                let hasReset = win.resetsAt != nil
                let groupRank = agyGroupPriority(win)
                let isBetter: Bool
                if let current = bestRem {
                    if rem != current {
                        isBetter = rem < current
                    } else if hasReset != bestHasReset {
                        isBetter = hasReset
                    } else {
                        isBetter = groupRank < bestGroupRank
                    }
                } else {
                    isBetter = true
                }
                if isBetter {
                    bestRem = rem
                    bestKind = win.windowKind
                    bestHasReset = hasReset
                    bestGroupRank = groupRank
                }
            }
        }
        guard let rem = bestRem else { return nil }
        let pct = Int(rem.rounded())
        let suffix: String
        switch bestKind {
        case .weekly: suffix = " wk"
        case .fiveHour: suffix = " 5h"
        case .other: suffix = ""
        }
        return UsageTightestSummary(label: "\(pct)%\(suffix)", band: band(remainingPercent: rem), remainingPercent: rem)
    }

    /// The account-wide window of a kind: no bucket group first, then active/primary group, then shortest name ("Weekly" over "Weekly (Opus)").
    public static func primaryWindowOfKind(_ windows: [UsageQuotaWindow], kind: UsageWindowKind) -> UsageQuotaWindow? {
        var best: UsageQuotaWindow?
        for win in windows where win.windowKind == kind {
            guard let current = best else {
                best = win
                continue
            }
            let currentGrouped = !(current.group ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            let winGrouped = !(win.group ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            if currentGrouped != winGrouped {
                if !winGrouped { best = win }
                continue
            }
            if currentGrouped && winGrouped {
                let currentHasReset = current.resetsAt != nil
                let winHasReset = win.resetsAt != nil
                if currentHasReset != winHasReset {
                    if winHasReset { best = win }
                    continue
                }
                let currentRank = agyGroupPriority(current)
                let winRank = agyGroupPriority(win)
                if currentRank != winRank {
                    if winRank < currentRank { best = win }
                    continue
                }
            }
            if win.label.trimmingCharacters(in: .whitespacesAndNewlines).count < current.label.trimmingCharacters(in: .whitespacesAndNewlines).count {
                best = win
            }
        }
        return best
    }

    /// One pool per provider with 2 or more live accounts sharing a window kind (5h first, then weekly, then other):
    /// only that kind is pooled (never a weekly read as a 5h), stale accounts and windows that reset since they
    /// were read stay out, and the account to switch to next is the one with the most headroom that is not capping.
    public static func buildProviderPools(
        _ providers: [UsageProviderSnapshot],
        prefs: UsageDeckPrefs = .default,
        now: Date = Date(),
        indexMap: [String: Int]? = nil
    ) -> [UsageProviderPool] {
        var order: [UsageProviderKind] = []
        var byKind: [UsageProviderKind: [(item: UsageProviderSnapshot, index: Int)]] = [:]
        var counts: [UsageProviderKind: Int] = [:]
        for item in providers {
            let index = counts[item.provider] ?? 0
            counts[item.provider] = index + 1
            if byKind[item.provider] == nil { order.append(item.provider) }
            byKind[item.provider, default: []].append((item, index))
        }

        var pools: [UsageProviderPool] = []
        for kind in order {
            let group = (byKind[kind] ?? []).filter { $0.item.stale != true && !$0.item.windows.isEmpty }
            guard group.count >= 2 else { continue }
            func countOf(_ target: UsageWindowKind) -> Int {
                group.filter { entry in entry.item.windows.contains(where: { $0.windowKind == target }) }.count
            }
            let targetKind: UsageWindowKind
            if countOf(.fiveHour) >= 2 {
                targetKind = .fiveHour
            } else if countOf(.weekly) >= 2 {
                targetKind = .weekly
            } else if countOf(.other) >= 2 {
                targetKind = .other
            } else {
                // Accounts that share no window kind make no pool: a five-hour reading never sits beside a weekly one.
                continue
            }
            let windowLabel = targetKind == .fiveHour ? "five-hour" : targetKind == .weekly ? "weekly" : "quota"

            var rawSegments: [(accountId: String, label: String, hostName: String, remainingPercent: Double, resetsAt: Date?, risk: UsageRunwayRisk)] = []
            for (item, index) in group {
                guard let win = primaryWindowOfKind(item.windows, kind: targetKind) else { continue }
                let runway = computeWindowRunway(win, now: now)
                if runway.status == .resetPassed { continue }
                let display = resolveAccountDisplay(provider: item, indexInProvider: indexMap?[item.id] ?? index, prefs: prefs)
                let shortLabel: String
                let hasLocalNickname = item.allIdentityIds.contains {
                    !(prefs.accountNicknames[$0]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "").isEmpty
                }
                if let sub = display.subtitle, !prefs.hideEmails, !hasLocalNickname, let at = sub.firstIndex(of: "@") {
                    shortLabel = String(sub[..<at])
                } else {
                    shortLabel = display.title
                }
                let hostName = (item.hostLabel ?? item.hostId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                rawSegments.append((
                    accountId: item.id,
                    label: shortLabel,
                    hostName: hostName,
                    remainingPercent: clampPercent(100 - runway.usedPercent),
                    resetsAt: win.resetsAt,
                    risk: runway.risk
                ))
            }

            guard rawSegments.count >= 2 else { continue }
            var labelCounts: [String: Int] = [:]
            for seg in rawSegments {
                labelCounts[seg.label, default: 0] += 1
            }
            let segments: [UsagePoolSegment] = rawSegments.map { seg in
                let collides = (labelCounts[seg.label] ?? 0) >= 2
                let suffix = seg.hostName.isEmpty ? "" : " (\(seg.hostName))"
                let resolvedLabel = (collides && !suffix.isEmpty && !seg.label.hasSuffix(suffix))
                    ? "\(seg.label)\(suffix)"
                    : seg.label
                return UsagePoolSegment(
                    accountId: seg.accountId,
                    label: resolvedLabel,
                    remainingPercent: seg.remainingPercent,
                    resetsAt: seg.resetsAt,
                    risk: seg.risk
                )
            }
            let total = segments.reduce(0.0) { $0 + $1.remainingPercent }
            var next: UsagePoolSegment?
            for seg in segments where seg.risk != .cap && seg.remainingPercent > 0 {
                if next == nil || seg.remainingPercent > next!.remainingPercent { next = seg }
            }
            pools.append(UsageProviderPool(
                provider: kind,
                label: "\(kind.displayName) Pool",
                windowKind: targetKind,
                windowLabel: windowLabel,
                accountCount: segments.count,
                totalRemainingPercent: Int(total.rounded()),
                maxPercent: segments.count * 100,
                segments: segments,
                nextAccountLabel: next?.label,
                nextAccountRemainingPercent: next?.remainingPercent
            ))
        }
        return pools
    }

    public static func buildApiValueSummary(
        _ providers: [UsageProviderSnapshot],
        enabledProviders: [UsageProviderKind: Bool]? = nil
    ) -> UsageApiValueSummary {
        var totals: [UsageProviderKind: (today: Double, yesterday: Double, thirty: Double, tokens: Int)] = [:]
        var dailyMap: [String: (totalUsd: Double, totalTokens: Int, byProvider: [UsageProviderKind: Double])] = [:]
        var totalCacheSavings = 0.0
        var activeAccounts = 0

        for item in providers {
            if let enabledProviders, enabledProviders[item.provider] == false { continue }
            let hasSpend = item.todayUsd != nil || item.yesterdayUsd != nil || item.thirtyDaysUsd != nil || item.tokens30d != nil
            if hasSpend || !item.windows.isEmpty {
                activeAccounts += 1
            }
            if let sav = item.cacheSavingsUsd, sav.isFinite, sav > 0 {
                totalCacheSavings += sav
            }
            if let daily = item.dailyTrend {
                for pt in daily where !pt.date.isEmpty {
                    var agg = dailyMap[pt.date] ?? (0, 0, Dictionary(uniqueKeysWithValues: UsageProviderKind.allCases.map { ($0, 0.0) }))
                    let c = pt.costUsd.isFinite && pt.costUsd > 0 ? pt.costUsd : 0
                    let t = max(0, pt.tokens)
                    agg.totalUsd += c
                    agg.totalTokens += t
                    agg.byProvider[item.provider, default: 0] += c
                    dailyMap[pt.date] = agg
                }
            }
            guard hasSpend else { continue }
            var acc = totals[item.provider] ?? (0, 0, 0, 0)
            acc.today += item.todayUsd ?? 0
            acc.yesterday += item.yesterdayUsd ?? 0
            acc.thirty += item.thirtyDaysUsd ?? 0
            acc.tokens += item.tokens30d ?? 0
            totals[item.provider] = acc
        }

        let rows = totals.map { kind, acc in
            UsageApiValueProvider(
                provider: kind,
                label: kind.displayName,
                color: kind.accentHex,
                todayUsd: (acc.today * 100).rounded() / 100,
                yesterdayUsd: (acc.yesterday * 100).rounded() / 100,
                thirtyDaysUsd: (acc.thirty * 100).rounded() / 100,
                tokens30d: acc.tokens
            )
        }.sorted { lhs, rhs in
            if lhs.thirtyDaysUsd != rhs.thirtyDaysUsd { return lhs.thirtyDaysUsd > rhs.thirtyDaysUsd }
            if lhs.todayUsd != rhs.todayUsd { return lhs.todayUsd > rhs.todayUsd }
            return lhs.label < rhs.label
        }

        let total30 = (rows.reduce(0.0) { $0 + $1.thirtyDaysUsd } * 100).rounded() / 100
        let totalToday = (rows.reduce(0.0) { $0 + $1.todayUsd } * 100).rounded() / 100
        let totalYest = (rows.reduce(0.0) { $0 + $1.yesterdayUsd } * 100).rounded() / 100
        let totalTokens = rows.reduce(0) { $0 + $1.tokens30d }
        let roundedSavings = (totalCacheSavings * 100).rounded() / 100

        let dailyTrend: [UsageDailyCostPoint] = dailyMap
            .sorted { $0.key < $1.key }
            .suffix(30)
            .map { date, agg in
                let roundedByProv = Dictionary(uniqueKeysWithValues: UsageProviderKind.allCases.map { kind in
                    (kind, ((agg.byProvider[kind] ?? 0) * 100).rounded() / 100)
                })
                return UsageDailyCostPoint(
                    date: date,
                    totalUsd: (agg.totalUsd * 100).rounded() / 100,
                    totalTokens: agg.totalTokens,
                    byProvider: roundedByProv
                )
            }

        return UsageApiValueSummary(
            total30dUsd: total30,
            todayUsd: totalToday,
            yesterdayUsd: totalYest,
            totalTokens30d: totalTokens,
            cacheSavingsUsd: roundedSavings > 0 ? roundedSavings : nil,
            activeAccountCount: activeAccounts,
            byProvider: rows,
            dailyTrend: dailyTrend
        )
    }

    public static func formatUsd(_ value: Double?, compact: Bool = false) -> String {
        guard let value, value.isFinite else { return "$0.00" }
        let absVal = abs(value)
        if compact && absVal >= 1_000 {
            return String(format: "$%.1fK", value / 1_000.0)
        }
        if absVal >= 100 {
            return String(format: "$%.0f", value)
        }
        return String(format: "$%.2f", value)
    }

    public static func formatCompactTokens(_ tokens: Int?) -> String {
        guard let tokens, tokens > 0 else { return "0 tok" }
        let d = Double(tokens)
        if d >= 1_000_000_000 { return String(format: "%.1fB tok", d / 1_000_000_000) }
        if d >= 1_000_000 { return String(format: "%.1fM tok", d / 1_000_000) }
        if d >= 1_000 { return String(format: "%.1fK tok", d / 1_000) }
        return "\(tokens) tok"
    }

    // MARK: - Core Formatters & Normalizers

    public static func isRedundantProviderLabel(_ title: String, provider: UsageProviderKind) -> Bool {
        let norm = title
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        if norm.isEmpty { return true }
        let display = provider.displayName.lowercased()
        if norm == display || norm == provider.rawValue { return true }
        if provider == .agy && (norm == "antigravity (agy)" || norm == "antigravity-cli" || norm == "antigravity cli") {
            return true
        }
        return false
    }

    public static func clampPercent(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        return min(100, max(0, value))
    }

    public static func band(remainingPercent: Double) -> UsageQuotaBand {
        if remainingPercent > 40 { return .healthy }
        if remainingPercent >= 15 { return .warn }
        return .critical
    }

    public static func normalizeProviderKind(_ raw: Any?) -> UsageProviderKind {
        guard let str = raw as? String else { return .custom }
        switch str.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "agy", "antigravity", "antigravity-cli", "gemini":
            return .agy
        case "codex", "openai":
            return .codex
        case "claude", "claude-code", "anthropic":
            return .claude
        case "grok", "xai":
            return .grok
        case "cursor", "cursor-agent":
            return .cursor
        default:
            return .custom
        }
    }

    public static func normalizeWindowKind(_ raw: Any?, label: String? = nil) -> UsageWindowKind {
        let rawStr = (raw as? String) ?? ""
        let combined = "\(rawStr) \(label ?? "")".lowercased()
        if combined.contains("5h")
            || combined.contains("5-hour")
            || combined.contains("5 hour")
            || combined.contains("five_hour")
            || combined.contains("five hour")
            || combined.contains("five-hour")
            || combined.trimmingCharacters(in: .whitespaces) == "session"
            || combined.trimmingCharacters(in: .whitespaces).hasPrefix("session ")
        {
            return .fiveHour
        }
        if combined.contains("weekly")
            || combined.contains("7d")
            || combined.contains("7-day")
            || combined.contains("7 day")
            || combined.contains("week")
        {
            return .weekly
        }
        return .other
    }

    public static func stripANSI(_ text: String) -> String {
        guard let regex = try? NSRegularExpression(pattern: "\u{001B}\\[[0-9;?]*[A-Za-z]") else {
            return text
        }
        let range = NSRange(text.startIndex..., in: text)
        return regex.stringByReplacingMatches(in: text, range: range, withTemplate: "")
    }

    public static func normalizeResetTime(_ raw: Any?) -> Date? {
        guard let raw else { return nil }
        if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() { return nil }
            let val = num.doubleValue
            guard val.isFinite, val > 0 else { return nil }
            let seconds = val > 1e12 ? val / 1_000.0 : val
            let date = Date(timeIntervalSince1970: seconds)
            return date.timeIntervalSince1970 > 0 ? date : nil
        }
        if let dbl = raw as? Double {
            guard dbl.isFinite, dbl > 0 else { return nil }
            let seconds = dbl > 1e12 ? dbl / 1_000.0 : dbl
            return Date(timeIntervalSince1970: seconds)
        }
        if let integer = raw as? Int {
            guard integer > 0 else { return nil }
            let seconds = Double(integer) > 1e12 ? Double(integer) / 1_000.0 : Double(integer)
            return Date(timeIntervalSince1970: seconds)
        }
        guard let str = raw as? String else { return nil }
        let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == "-" || trimmed.lowercased() == "n/a" || trimmed.lowercased() == "not started" {
            return nil
        }
        if let numeric = Double(trimmed), trimmed.range(of: #"^-?\d+(?:\.\d+)?$"#, options: .regularExpression) != nil {
            return normalizeResetTime(numeric)
        }

        var candidate = trimmed
        if let regex = try? NSRegularExpression(pattern: #"^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*(Z|UTC|[+-]\d{2}(?::?\d{2})?)$"#, options: [.caseInsensitive]),
           let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
           let dRange = Range(match.range(at: 1), in: trimmed),
           let tRange = Range(match.range(at: 2), in: trimmed),
           let zRange = Range(match.range(at: 3), in: trimmed)
        {
            let datePart = String(trimmed[dRange])
            let timePart = String(trimmed[tRange])
            var tz = String(trimmed[zRange]).uppercased()
            if tz == "UTC" {
                tz = "Z"
            } else if tz.range(of: #"^[+-]\d{2}$"#, options: .regularExpression) != nil {
                tz += ":00"
            } else if tz.range(of: #"^[+-]\d{4}$"#, options: .regularExpression) != nil {
                let idx = tz.index(tz.startIndex, offsetBy: 3)
                tz = "\(tz[..<idx]):\(tz[idx...])"
            }
            let secondsPart = timePart.count == 5 ? "\(timePart):00" : timePart
            candidate = "\(datePart)T\(secondsPart)\(tz)"
        }

        let frac = ISO8601DateFormatter()
        frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = frac.date(from: candidate), date.timeIntervalSince1970 > 0 {
            return date
        }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        if let date = plain.date(from: candidate), date.timeIntervalSince1970 > 0 {
            return date
        }
        return nil
    }

    public static func formatResetCountdown(resetsAt: Date?, now: Date = Date()) -> String {
        guard let resetsAt, resetsAt.timeIntervalSince1970 > 0 else {
            return "Not started"
        }
        let diffSec = Int(floor(resetsAt.timeIntervalSince(now)))
        if diffSec <= 0 { return "Resetting now" }
        if diffSec < 60 { return "resets in < 1m" }
        let totalMinutes = diffSec / 60
        let days = totalMinutes / (24 * 60)
        let hours = (totalMinutes % (24 * 60)) / 60
        let minutes = totalMinutes % 60
        if days > 0 {
            return hours > 0 ? "resets in \(days)d \(hours)h" : "resets in \(days)d"
        }
        if hours > 0 {
            return minutes > 0 ? "resets in \(hours)h \(minutes)m" : "resets in \(hours)h"
        }
        return "resets in \(minutes)m"
    }

    public static func formatCheckedAgo(checkedAt: Date, now: Date = Date()) -> String {
        let diffSec = max(0, Int(floor(now.timeIntervalSince(checkedAt))))
        if diffSec < 10 { return "Checked just now" }
        if diffSec < 60 { return "Checked \(diffSec)s ago" }
        let mins = diffSec / 60
        if mins < 60 { return "Checked \(mins)m ago" }
        let hours = mins / 60
        return "Checked \(hours)h ago"
    }

    public static func formatShortReadAge(_ date: Date, now: Date = Date()) -> String {
        let diffSec = max(0, Int(floor(now.timeIntervalSince(date))))
        if diffSec < 30 { return "just now" }
        let mins = diffSec / 60
        if mins < 60 { return "\(mins)m ago" }
        let hours = mins / 60
        if hours < 48 { return "\(hours)h ago" }
        let days = hours / 24
        return "\(days)d ago"
    }

    // MARK: - Parser 1: agy usage --json + plain-text fallback

    public static func agyGroupPriority(_ win: UsageQuotaWindow) -> Int {
        let group = (win.group ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if group.isEmpty {
            let idLower = win.id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if idLower.hasPrefix("gemini") || idLower.hasPrefix("gem-") { return 1 }
            if idLower.hasPrefix("3p") || idLower.hasPrefix("cg-") || idLower.contains("claude") || idLower.contains("gpt") { return 2 }
            return 0
        }
        let lower = group.lowercased()
        if lower.contains("gemini") { return 1 }
        if lower.contains("claude") || lower.contains("gpt") || lower.contains("3p") || lower.contains("third") { return 2 }
        return 3
    }

    public static func sortUsageWindows(_ windows: [UsageQuotaWindow]) -> [UsageQuotaWindow] {
        guard windows.count > 1 else { return windows }
        func kindRank(_ kind: UsageWindowKind) -> Int {
            switch kind {
            case .fiveHour: return 0
            case .weekly: return 1
            case .other: return 2
            }
        }
        return windows.enumerated().sorted { lhs, rhs in
            let gRankA = agyGroupPriority(lhs.element)
            let gRankB = agyGroupPriority(rhs.element)
            if gRankA != gRankB { return gRankA < gRankB }
            let groupA = (lhs.element.group ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let groupB = (rhs.element.group ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if groupA != groupB { return groupA < groupB }
            let kRankA = kindRank(lhs.element.windowKind)
            let kRankB = kindRank(rhs.element.windowKind)
            if kRankA != kRankB { return kRankA < kRankB }
            return lhs.offset < rhs.offset
        }.map(\.element)
    }

    private static func defaultWindowMinutes(for kind: UsageWindowKind) -> Double? {
        switch kind {
        case .fiveHour: return 300
        case .weekly: return 10_080
        case .other: return nil
        }
    }

    private static func agyCanonicalBucketId(
        groupName: String?,
        windowKind: UsageWindowKind,
        label: String,
        seenIds: inout Set<String>
    ) -> String {
        let groupLower = (groupName ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let kindSlug: String
        switch windowKind {
        case .fiveHour: kindSlug = "5h"
        case .weekly: kindSlug = "weekly"
        case .other: kindSlug = slugPart(label)
        }
        let base: String
        if groupLower.contains("gemini") {
            base = "gemini-\(kindSlug)"
        } else if groupLower.contains("claude") || groupLower.contains("gpt") || groupLower.contains("3p") || groupLower.contains("third") {
            base = "3p-\(kindSlug)"
        } else if let groupName, !groupName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            base = "\(slugPart(groupName))-\(kindSlug)"
        } else {
            base = "agy-\(kindSlug)"
        }
        if seenIds.insert(base).inserted {
            return base
        }
        var suffix = 2
        while !seenIds.insert("\(base)-\(suffix)").inserted {
            suffix += 1
        }
        return "\(base)-\(suffix)"
    }

    private static func parseAgyUsageJSONRecord(
        _ root: [String: Any],
        hostId: String?,
        hostLabel: String?,
        checkedAt: Date,
        cliVersion: String?
    ) -> UsageProviderSnapshot? {
        let statusText = nonEmptyString(root["status"])
        let command = root["command"] as? [String: Any]
        let inner = (command?["data"] as? [String: Any]) ?? (root["data"] as? [String: Any]) ?? root
        let groupsRaw = inner["groups"] as? [Any]

        if let statusText, statusText.uppercased() != "SUCCESS", groupsRaw == nil {
            let errMsg = nonEmptyString(root["message"]) ?? nonEmptyString(root["error"]) ?? "agy returned status \(statusText)"
            let isAuth = matchesRegex(errMsg, pattern: #"sign in|login|authenticate|unauthenticated"#)
            return UsageProviderSnapshot(
                id: "\(hostId ?? "local"):agy",
                provider: .agy,
                label: "Antigravity (agy)",
                hostId: hostId,
                hostLabel: hostLabel,
                checkedAt: checkedAt,
                status: isAuth ? .unavailable : .error,
                message: errMsg,
                cliVersion: cliVersion,
                windows: [],
                sourceKind: .cli
            )
        }

        guard let groupsRaw else {
            if let responseText = nonEmptyString(root["response"]),
               statusText == nil || statusText?.uppercased() == "SUCCESS"
            {
                let fromResponse = parseAgyUsageText(
                    responseText,
                    hostId: hostId,
                    hostLabel: hostLabel,
                    checkedAt: checkedAt,
                    cliVersion: cliVersion
                )
                if !fromResponse.windows.isEmpty { return fromResponse }
            }
            return nil
        }

        var windows: [UsageQuotaWindow] = []
        var seenIds = Set<String>()
        for groupItem in groupsRaw {
            guard let groupObj = groupItem as? [String: Any] else { continue }
            let groupName = nonEmptyString(groupObj["name"]) ?? nonEmptyString(groupObj["label"])
            let bucketsRaw = (groupObj["buckets"] as? [Any]) ?? (groupObj["windows"] as? [Any]) ?? []
            for bucketItem in bucketsRaw {
                guard let bucket = bucketItem as? [String: Any],
                      let pct = extractPercentages(bucket)
                else { continue }
                let rawBucketLabel = nonEmptyString(bucket["name"])
                    ?? nonEmptyString(bucket["label"])
                    ?? nonEmptyString(bucket["window"])
                    ?? "Limit"
                let label = stripSuffixWord(rawBucketLabel)
                let kind = normalizeWindowKind(bucket["window"] ?? bucket["windowKind"] ?? bucket["window_kind"], label: label)
                let explicitMinutes = asFiniteDouble(bucket["window_minutes"] ?? bucket["windowMinutes"])
                let windowMinutes = (explicitMinutes != nil && explicitMinutes! > 0) ? explicitMinutes : defaultWindowMinutes(for: kind)
                let id: String
                if let explicitId = nonEmptyString(bucket["id"]), seenIds.insert(explicitId).inserted {
                    id = explicitId
                } else {
                    id = agyCanonicalBucketId(groupName: groupName, windowKind: kind, label: label, seenIds: &seenIds)
                }
                let resetsAt = normalizeResetTime(bucket["reset_time"] ?? bucket["resetTime"] ?? bucket["resets_at"] ?? bucket["resetsAt"])
                windows.append(UsageQuotaWindow(
                    id: id,
                    label: label,
                    group: groupName,
                    windowKind: kind,
                    remainingPercent: pct.remaining,
                    usedPercent: pct.used,
                    resetsAt: resetsAt,
                    windowMinutes: windowMinutes
                ))
            }
        }

        if windows.isEmpty,
           let responseText = nonEmptyString(root["response"]),
           statusText == nil || statusText?.uppercased() == "SUCCESS"
        {
            let fromResponse = parseAgyUsageText(
                responseText,
                hostId: hostId,
                hostLabel: hostLabel,
                checkedAt: checkedAt,
                cliVersion: cliVersion
            )
            if !fromResponse.windows.isEmpty { return fromResponse }
        }

        let orderedWindows = sortUsageWindows(windows)
        let account = nonEmptyString(inner["account"]) ?? nonEmptyString(inner["email"]) ?? nonEmptyString(inner["plan"])
        return UsageProviderSnapshot(
            id: "\(hostId ?? "local"):agy",
            provider: .agy,
            label: "Antigravity (agy)",
            hostId: hostId,
            hostLabel: hostLabel,
            account: account,
            checkedAt: checkedAt,
            dataUpdatedAt: checkedAt,
            status: .ok,
            cliVersion: cliVersion,
            windows: orderedWindows,
            sourceKind: .cli
        )
    }

    public static func parseAgyUsageJSON(
        _ raw: String,
        hostId: String? = nil,
        hostLabel: String? = nil,
        checkedAt: Date = Date(),
        cliVersion: String? = nil
    ) -> UsageProviderSnapshot? {
        let candidates = extractJSONObjectCandidates(raw)
        var fallbackEmptyOk: UsageProviderSnapshot?
        var fallbackError: UsageProviderSnapshot?
        for candidate in candidates {
            guard let data = candidate.data(using: .utf8),
                  let parsed = try? JSONSerialization.jsonObject(with: data),
                  let root = parsed as? [String: Any]
            else { continue }
            guard let snap = parseAgyUsageJSONRecord(
                root,
                hostId: hostId,
                hostLabel: hostLabel,
                checkedAt: checkedAt,
                cliVersion: cliVersion
            ) else { continue }
            if snap.status == .ok && !snap.windows.isEmpty { return snap }
            if snap.status == .ok && fallbackEmptyOk == nil {
                fallbackEmptyOk = snap
            } else if snap.status != .ok && fallbackError == nil {
                fallbackError = snap
            }
        }
        return fallbackEmptyOk ?? fallbackError
    }

    public static func parseAgyUsageText(
        _ raw: String,
        hostId: String? = nil,
        hostLabel: String? = nil,
        checkedAt: Date = Date(),
        cliVersion: String? = nil
    ) -> UsageProviderSnapshot {
        let cleaned = stripANSI(raw)
        let lines = cleaned.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var windows: [UsageQuotaWindow] = []
        var seenIds = Set<String>()

        let pctCellRegex = try? NSRegularExpression(pattern: #"^(\d+(?:\.\d+)?)%$"#)
        let twoColRegex = try? NSRegularExpression(pattern: #"^(.+?)\s{2,}(.+?)\s+(\d+(?:\.\d+)?)%(?:\s+(.+))?$"#)
        let singleColRegex = try? NSRegularExpression(pattern: #"^([A-Za-z][A-Za-z0-9 ()/_-]+?)\s+(\d+(?:\.\d+)?)%(?:\s+(.+))?$"#)

        func parsePercentCell(_ cell: String) -> Double? {
            guard let regex = pctCellRegex,
                  let match = regex.firstMatch(in: cell, range: NSRange(cell.startIndex..., in: cell)),
                  let range = Range(match.range(at: 1), in: cell)
            else { return nil }
            return Double(cell[range])
        }

        func appendTextWindow(groupName: String?, rawBucket: String, pctNum: Double, rawReset: String?) {
            guard pctNum.isFinite else { return }
            let isUsed = matchesRegex(rawBucket, pattern: #"\bused\b"#) && !matchesRegex(rawBucket, pattern: #"\bremaining\b"#)
            let remaining = isUsed ? clampPercent(100 - pctNum) : clampPercent(pctNum)
            let used = isUsed ? clampPercent(pctNum) : clampPercent(100 - remaining)
            let label = stripSuffixWord(rawBucket)
            let kind = normalizeWindowKind(nil, label: label)
            let id = agyCanonicalBucketId(groupName: groupName, windowKind: kind, label: label, seenIds: &seenIds)
            windows.append(UsageQuotaWindow(
                id: id,
                label: label,
                group: groupName,
                windowKind: kind,
                remainingPercent: remaining,
                usedPercent: used,
                resetsAt: normalizeResetTime(rawReset),
                windowMinutes: defaultWindowMinutes(for: kind)
            ))
        }

        for rawLine in lines {
            if rawLine.trimmingCharacters(in: .whitespaces).isEmpty { continue }

            if rawLine.contains("\t") {
                let cols = rawLine.split(separator: "\t", omittingEmptySubsequences: false)
                    .map { String($0).trimmingCharacters(in: .whitespaces) }
                if cols.count >= 3, !cols[0].isEmpty, !cols[1].isEmpty, let pctNum = parsePercentCell(cols[2]) {
                    let rawReset = cols.count >= 4 ? cols[3] : nil
                    appendTextWindow(groupName: cols[0], rawBucket: cols[1], pctNum: pctNum, rawReset: rawReset)
                    continue
                }
                if cols.count >= 2, !cols[0].isEmpty, !matchesRegex(cols[0], pattern: #"^model\b"#), let pctNum = parsePercentCell(cols[1]) {
                    let rawReset = cols.count >= 3 ? cols[2] : nil
                    appendTextWindow(groupName: nil, rawBucket: cols[0], pctNum: pctNum, rawReset: rawReset)
                    continue
                }
            }

            let line = rawLine.trimmingCharacters(in: .whitespaces)

            if let regex = twoColRegex,
               let match = regex.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)),
               let gRange = Range(match.range(at: 1), in: line),
               let bRange = Range(match.range(at: 2), in: line),
               let pRange = Range(match.range(at: 3), in: line),
               let pctNum = Double(line[pRange])
            {
                let groupName = String(line[gRange]).trimmingCharacters(in: .whitespaces)
                let rawBucket = String(line[bRange]).trimmingCharacters(in: .whitespaces)
                let rawReset: String? = match.range(at: 4).location != NSNotFound
                    ? Range(match.range(at: 4), in: line).map { String(line[$0]).trimmingCharacters(in: .whitespaces) }
                    : nil
                appendTextWindow(groupName: groupName, rawBucket: rawBucket, pctNum: pctNum, rawReset: rawReset)
                continue
            }

            if let regex = singleColRegex,
               let match = regex.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)),
               let bRange = Range(match.range(at: 1), in: line),
               let pRange = Range(match.range(at: 2), in: line),
               let pctNum = Double(line[pRange])
            {
                let rawBucket = String(line[bRange]).trimmingCharacters(in: .whitespaces)
                if matchesRegex(rawBucket, pattern: #"^model\b"#) { continue }
                let rawReset: String? = match.range(at: 3).location != NSNotFound
                    ? Range(match.range(at: 3), in: line).map { String(line[$0]).trimmingCharacters(in: .whitespaces) }
                    : nil
                appendTextWindow(groupName: nil, rawBucket: rawBucket, pctNum: pctNum, rawReset: rawReset)
            }
        }

        if !windows.isEmpty {
            return UsageProviderSnapshot(
                id: "\(hostId ?? "local"):agy",
                provider: .agy,
                label: "Antigravity (agy)",
                hostId: hostId,
                hostLabel: hostLabel,
                checkedAt: checkedAt,
                dataUpdatedAt: checkedAt,
                status: .ok,
                cliVersion: cliVersion,
                windows: sortUsageWindows(windows),
                sourceKind: .cli
            )
        }

        let trimmed = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
        let isMissing = matchesRegex(trimmed, pattern: #"command not found|not installed|no such file"#)
        let isAuth = matchesRegex(trimmed, pattern: #"sign in|not signed in|please authenticate|login required|keychain"#)
        let firstLine = trimmed.split(separator: "\n").first.map { String($0).trimmingCharacters(in: .whitespaces) }
        let message: String
        if isMissing {
            message = "agy is not installed on this host"
        } else if isAuth {
            message = "Sign in to agy on this host to view quota"
        } else if let firstLine, !firstLine.isEmpty {
            message = String(firstLine.prefix(180))
        } else {
            message = "No usage data returned by agy"
        }

        return UsageProviderSnapshot(
            id: "\(hostId ?? "local"):agy",
            provider: .agy,
            label: "Antigravity (agy)",
            hostId: hostId,
            hostLabel: hostLabel,
            checkedAt: checkedAt,
            status: (isMissing || isAuth) ? .unavailable : .error,
            message: message,
            cliVersion: cliVersion,
            windows: [],
            sourceKind: .cli
        )
    }

    public static func parseAgyUsageOutput(
        _ raw: String,
        hostId: String? = nil,
        hostLabel: String? = nil,
        checkedAt: Date = Date(),
        cliVersion: String? = nil
    ) -> UsageProviderSnapshot {
        if let fromJSON = parseAgyUsageJSON(raw, hostId: hostId, hostLabel: hostLabel, checkedAt: checkedAt, cliVersion: cliVersion) {
            return fromJSON
        }
        return parseAgyUsageText(raw, hostId: hostId, hostLabel: hostLabel, checkedAt: checkedAt, cliVersion: cliVersion)
    }

    // MARK: - Parser 2: Codex local transcript rate_limits JSONL

    public static func parseCodexRateLimitsJSONL(
        _ jsonl: String,
        hostId: String? = nil,
        hostLabel: String? = nil,
        checkedAt: Date = Date(),
        cliVersion: String? = nil
    ) -> UsageProviderSnapshot? {
        let lines = jsonl.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false)
        var bestPrimary: UsageQuotaWindow?
        var bestSecondary: UsageQuotaWindow?
        var bestEventDate: Date?
        var bestAccount: String?

        for rawLine in lines.reversed() {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty || !line.contains("rate_limits") { continue }
            guard let data = line.data(using: .utf8),
                  let parsed = try? JSONSerialization.jsonObject(with: data),
                  let obj = parsed as? [String: Any]
            else { continue }

            let payload = obj["payload"] as? [String: Any]
            guard let rateLimits = (payload?["rate_limits"] as? [String: Any]) ?? (obj["rate_limits"] as? [String: Any]) else {
                continue
            }

            // Ignore model-specific rate_limits entries so they never overwrite the main 5h/weekly allowance.
            if let limitId = nonEmptyString(rateLimits["limit_id"] ?? rateLimits["limitId"]),
               limitId.lowercased() != "codex"
            {
                continue
            }

            let eventDate = normalizeResetTime(obj["timestamp"] ?? payload?["timestamp"])
            let primary = parseCodexBucket(rateLimits["primary"] ?? rateLimits["five_hour"] ?? rateLimits["fiveHour"], key: "primary", fallbackKind: .fiveHour, eventDate: eventDate)
            let secondary = parseCodexBucket(rateLimits["secondary"] ?? rateLimits["weekly"], key: "secondary", fallbackKind: .weekly, eventDate: eventDate)
            if primary == nil && secondary == nil { continue }

            if bestPrimary == nil, let primary { bestPrimary = primary }
            if bestSecondary == nil, let secondary { bestSecondary = secondary }
            if bestEventDate == nil, let eventDate { bestEventDate = eventDate }
            if bestAccount == nil {
                bestAccount = nonEmptyString(rateLimits["plan_type"])
                    ?? nonEmptyString(rateLimits["planType"])
                    ?? nonEmptyString(rateLimits["limit_name"])
                    ?? nonEmptyString(rateLimits["limitName"])
            }
            if bestPrimary != nil && bestSecondary != nil { break }
        }

        var windows: [UsageQuotaWindow] = []
        if let bestPrimary { windows.append(bestPrimary) }
        if let bestSecondary { windows.append(bestSecondary) }
        guard !windows.isEmpty else { return nil }

        let isStale = bestEventDate.map { checkedAt.timeIntervalSince($0) > UsageQuotaConstants.staleThresholdSeconds } ?? false
        return UsageProviderSnapshot(
            id: "\(hostId ?? "local"):codex",
            provider: .codex,
            label: "Codex",
            hostId: hostId,
            hostLabel: hostLabel,
            account: bestAccount,
            checkedAt: bestEventDate ?? checkedAt,
            dataUpdatedAt: bestEventDate ?? checkedAt,
            stale: isStale ? true : nil,
            status: .ok,
            cliVersion: cliVersion,
            windows: windows,
            sourceKind: .transcript
        )
    }

    // MARK: - Parser 2b: Codex Live `codex app-server` (`account/rateLimits/read`)

    private static let codexPlanLabels: [String: String] = [
        "prolite": "Pro Lite",
        "pro_lite": "Pro Lite",
        "pro-lite": "Pro Lite",
        "pro": "Pro",
        "plus": "Plus",
        "team": "Team",
        "enterprise": "Enterprise",
        "free": "Free",
        "go": "Go",
    ]

    private static func formatCodexPlanLabel(_ raw: String) -> String {
        let key = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !key.isEmpty else { return "" }
        return codexPlanLabels[key] ?? formatPlanLabel(raw)
    }

    private static func formatShortUTCMonthDay(_ date: Date) -> String {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0) ?? .gmt
        let comps = cal.dateComponents([.month, .day], from: date)
        let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        let monthIdx = (comps.month ?? 1) - 1
        let mon = (0..<12).contains(monthIdx) ? months[monthIdx] : "Jan"
        return "\(mon) \(comps.day ?? 1)"
    }

    private static func formatGroupedNumber(_ value: Double, maxFractionDigits: Int) -> String {
        let fmt = NumberFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.numberStyle = .decimal
        fmt.usesGroupingSeparator = true
        fmt.minimumFractionDigits = 0
        fmt.maximumFractionDigits = maxFractionDigits
        return fmt.string(from: NSNumber(value: value)) ?? String(format: "%.0f", value)
    }

    private static func formatCodexCreditsBalance(_ balance: Double) -> String {
        let usd = balance * UsageQuotaConstants.codexCreditUsdRate
        let balText = abs(balance - balance.rounded()) < 1e-6
            ? formatGroupedNumber(balance.rounded(), maxFractionDigits: 0)
            : formatGroupedNumber(balance, maxFractionDigits: 2)
        let usdText: String
        if abs(usd) >= 100 {
            usdText = "$\(formatGroupedNumber(usd.rounded(), maxFractionDigits: 0))"
        } else {
            usdText = formatUsd(usd)
        }
        return "\(balText) (~\(usdText))"
    }

    private static func parseCodexLiveBucket(
        _ raw: Any?,
        key: String,
        isFreeOrGo: Bool
    ) -> UsageQuotaWindow? {
        guard let bucket = raw as? [String: Any],
              let pct = extractPercentages(bucket, utilizationIsPercent: true)
        else { return nil }
        let minutes = asFiniteDouble(
            bucket["windowDurationMins"]
                ?? bucket["window_duration_mins"]
                ?? bucket["windowMinutes"]
                ?? bucket["window_minutes"]
        )
        let kind: UsageWindowKind
        let defaultLabel: String
        if let minutes {
            if minutes >= 240 && minutes <= 360 {
                kind = .fiveHour
                defaultLabel = "Five Hour Limit"
            } else if minutes >= 9_000 && minutes <= 11_520 {
                kind = .weekly
                defaultLabel = "Weekly Limit"
            } else if minutes >= 40_000 {
                kind = .other
                defaultLabel = "Monthly Limit"
            } else if key == "primary" && isFreeOrGo {
                kind = .other
                defaultLabel = "Monthly Limit"
            } else {
                kind = key == "primary" ? .fiveHour : .weekly
                defaultLabel = kind == .fiveHour ? "Five Hour Limit" : "Weekly Limit"
            }
        } else if key == "primary" && isFreeOrGo {
            kind = .other
            defaultLabel = "Monthly Limit"
        } else {
            kind = key == "primary" ? .fiveHour : .weekly
            defaultLabel = kind == .fiveHour ? "Five Hour Limit" : "Weekly Limit"
        }
        let label = nonEmptyString(bucket["label"]) ?? nonEmptyString(bucket["name"]) ?? defaultLabel
        let resetsAt = normalizeResetTime(bucket["resetsAt"] ?? bucket["resets_at"] ?? bucket["resetTime"] ?? bucket["reset_time"])
        return UsageQuotaWindow(
            id: "codex-\(key)",
            label: label,
            group: nil,
            windowKind: kind,
            remainingPercent: pct.remaining,
            usedPercent: pct.used,
            resetsAt: resetsAt,
            windowMinutes: minutes
        )
    }

    public static func parseCodexAppServerRateLimits(
        _ raw: String,
        id: String? = nil,
        label: String = "Codex",
        hostId: String? = nil,
        hostLabel: String? = nil,
        account: String? = nil,
        profileKey: String? = nil,
        checkedAt: Date = Date(),
        cliVersion: String? = nil
    ) -> UsageProviderSnapshot? {
        let cleaned = stripANSI(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }

        var resultObj: [String: Any]?
        let lines = cleaned.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n")
        for rawLine in lines.reversed() {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            guard line.hasPrefix("{"),
                  let data = line.data(using: .utf8),
                  let parsed = try? JSONSerialization.jsonObject(with: data),
                  let obj = stripCredentialKeys(parsed) as? [String: Any]
            else { continue }

            if let idNum = asFiniteDouble(obj["id"]), idNum == 2 {
                if obj["error"] != nil && obj["result"] == nil { return nil }
                if let res = obj["result"] as? [String: Any] {
                    resultObj = res
                    break
                }
                return nil
            }
            if resultObj == nil {
                if let res = obj["result"] as? [String: Any],
                   res["rateLimits"] != nil || res["rateLimitsByLimitId"] != nil || res["rateLimitResetCredits"] != nil
                {
                    resultObj = res
                } else if obj["rateLimits"] != nil || obj["rateLimitsByLimitId"] != nil || obj["rateLimitResetCredits"] != nil {
                    resultObj = obj
                }
            }
        }

        guard let result = resultObj else { return nil }

        // Pick rateLimitsByLimitId.codex ?? rateLimits, ignoring non-codex model-specific snapshots.
        var rateLimits: [String: Any]?
        if let byLimitId = (result["rateLimitsByLimitId"] ?? result["rate_limits_by_limit_id"]) as? [String: Any] {
            for (k, v) in byLimitId where k.trimmingCharacters(in: .whitespaces).lowercased() == "codex" {
                if let rec = v as? [String: Any] {
                    rateLimits = rec
                    break
                }
            }
        }
        if rateLimits == nil,
           let direct = (result["rateLimits"] ?? result["rate_limits"]) as? [String: Any]
        {
            let lid = nonEmptyString(direct["limitId"] ?? direct["limit_id"])
            if lid == nil || lid?.lowercased() == "codex" {
                rateLimits = direct
            }
        }

        let rawPlanType = nonEmptyString(
            rateLimits?["planType"]
                ?? rateLimits?["plan_type"]
                ?? result["planType"]
                ?? result["plan_type"]
        )
        let planLabel = rawPlanType.map { formatCodexPlanLabel($0) }
        let normalizedPlan = (rawPlanType ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let isFreeOrGo = normalizedPlan == "free" || normalizedPlan == "go"

        var windows: [UsageQuotaWindow] = []
        if let rl = rateLimits {
            if let primary = parseCodexLiveBucket(rl["primary"] ?? rl["five_hour"] ?? rl["fiveHour"], key: "primary", isFreeOrGo: isFreeOrGo) {
                windows.append(primary)
            }
            if let secondary = parseCodexLiveBucket(rl["secondary"] ?? rl["weekly"], key: "secondary", isFreeOrGo: isFreeOrGo) {
                windows.append(secondary)
            }
        }

        if let indiv = (rateLimits?["individualLimit"]
            ?? rateLimits?["individual_limit"]
            ?? result["individualLimit"]
            ?? result["individual_limit"]) as? [String: Any],
           let pct = extractPercentages(indiv, utilizationIsPercent: true)
        {
            let resetsAt = normalizeResetTime(indiv["resetsAt"] ?? indiv["resets_at"] ?? indiv["resetTime"] ?? indiv["reset_time"])
            let mins = asFiniteDouble(
                indiv["windowDurationMins"]
                    ?? indiv["window_duration_mins"]
                    ?? indiv["windowMinutes"]
                    ?? indiv["window_minutes"]
            )
            windows.append(UsageQuotaWindow(
                id: "codex-individual-limit",
                label: nonEmptyString(indiv["label"]) ?? "Monthly credit limit",
                windowKind: .other,
                remainingPercent: pct.remaining,
                usedPercent: pct.used,
                resetsAt: resetsAt,
                windowMinutes: mins
            ))
        }

        var detailRows: [UsageDetailRow] = []
        var extraUsageLabel: String?

        if let credits = (rateLimits?["credits"] ?? result["credits"]) as? [String: Any] {
            if (credits["unlimited"] as? Bool) == true {
                detailRows.append(UsageDetailRow(label: "Credits", value: "Unlimited"))
                extraUsageLabel = extraUsageLabel ?? "Credits: Unlimited"
            } else if (credits["hasCredits"] as? Bool) == true || (credits["has_credits"] as? Bool) == true,
                      let bal = asFiniteDouble(credits["balance"]),
                      bal >= 0
            {
                let formatted = formatCodexCreditsBalance(bal)
                detailRows.append(UsageDetailRow(label: "Credits", value: formatted))
                extraUsageLabel = extraUsageLabel ?? "Credits: \(formatted)"
            }
        }

        var resetCreditsCount: Int?
        if let rc = (result["rateLimitResetCredits"]
            ?? result["rate_limit_reset_credits"]
            ?? rateLimits?["rateLimitResetCredits"]
            ?? rateLimits?["rate_limit_reset_credits"]) as? [String: Any]
        {
            let rawEntries = (rc["credits"] as? [Any]) ?? []
            var availableEntries: [[String: Any]] = []
            for item in rawEntries {
                guard let rec = item as? [String: Any] else { continue }
                if (nonEmptyString(rec["status"]) ?? "").lowercased() == "available" {
                    availableEntries.append(rec)
                }
            }
            let rawAvail = asFiniteDouble(rc["availableCount"] ?? rc["available_count"])
            let count: Int
            if let rawAvail, rawAvail > 0 {
                count = Int(rawAvail.rounded())
            } else if !availableEntries.isEmpty {
                count = availableEntries.count
            } else {
                count = 0
            }
            if count > 0 {
                resetCreditsCount = count
                var earliest: Date?
                for entry in availableEntries {
                    if let exp = normalizeResetTime(entry["expiresAt"] ?? entry["expires_at"]) {
                        if earliest == nil || exp < earliest! {
                            earliest = exp
                        }
                    }
                }
                let val = earliest.map { "\(count) available · exp \(formatShortUTCMonthDay($0))" } ?? "\(count) available"
                detailRows.append(UsageDetailRow(label: "Reset credits", value: val))
            }
        }

        guard !windows.isEmpty || !detailRows.isEmpty else { return nil }

        return UsageProviderSnapshot(
            id: id ?? "\(hostId ?? "local"):codex",
            provider: .codex,
            label: label,
            hostId: hostId,
            hostLabel: hostLabel,
            account: account,
            profileKey: profileKey,
            checkedAt: checkedAt,
            dataUpdatedAt: checkedAt,
            status: .ok,
            cliVersion: cliVersion,
            windows: windows,
            planLabel: planLabel,
            extraUsageLabel: extraUsageLabel,
            resetCreditsCount: resetCreditsCount,
            detailRows: detailRows.isEmpty ? nil : detailRows,
            sourceKind: .cli
        )
    }

    // MARK: - Parser 3: Claude Code Headless Zero-Token `initialize` -> `get_usage` Control Response

    public static func formatPlanLabel(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return trimmed }
        if trimmed.contains(" ") && trimmed.range(of: #"[A-Z]"#, options: .regularExpression) != nil {
            return trimmed
        }
        var spaced = trimmed.replacingOccurrences(of: #"[_-]+"#, with: " ", options: .regularExpression)
        spaced = spaced.replacingOccurrences(of: #"([a-zA-Z])(\d+x)\b"#, with: "$1 $2", options: [.regularExpression, .caseInsensitive])
        spaced = spaced.replacingOccurrences(of: #"([a-z])([A-Z])"#, with: "$1 $2", options: .regularExpression)
        let words = spaced.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        return words.map { w -> String in
            if w.range(of: #"^\d+x$"#, options: [.regularExpression, .caseInsensitive]) != nil {
                return w.lowercased()
            }
            guard let first = w.first else { return w }
            return "\(String(first).uppercased())\(w.dropFirst().lowercased())"
        }.joined(separator: " ")
    }

    private static func parseMoneyAmountUsd(_ raw: Any?) -> Double? {
        if let direct = asFiniteDouble(raw) { return direct }
        guard let obj = raw as? [String: Any],
              let minor = asFiniteDouble(obj["amount_minor"] ?? obj["amountMinor"])
        else { return nil }
        let exp = asFiniteDouble(obj["exponent"])
        let scale: Double = (exp != nil && exp! >= 0 && exp! <= 6) ? pow(10.0, exp!.rounded()) : 100.0
        return minor / scale
    }

    private static func claudeWeeklyLabelFromKey(_ key: String) -> String {
        if key == "seven_day" { return "Weekly" }
        let suffix = key.hasPrefix("seven_day_") ? String(key.dropFirst("seven_day_".count)) : key
        if suffix == "opus" { return "Opus weekly" }
        if suffix == "sonnet" { return "Sonnet weekly" }
        if suffix == "fable" { return "Fable weekly" }
        let words = suffix.replacingOccurrences(of: "_", with: " ").trimmingCharacters(in: .whitespaces)
        guard let first = words.first else { return "Weekly" }
        return "\(String(first).uppercased())\(words.dropFirst()) weekly"
    }

    private static func summarizeClaudeCLIError(_ raw: String) -> String {
        let cleaned = stripANSI(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned == "Claude CLI timed out" { return cleaned }
        if matchesRegex(cleaned, pattern: #"keychain|security unlock|secitem|errsec"#) { return "macOS Keychain locked over SSH" }
        if matchesRegex(cleaned, pattern: #"not logged in|sign in|login|unauthenticated|auth|oauth|credential|api key"#) { return "Sign in to Claude on this host" }
        if matchesRegex(cleaned, pattern: #"command not found|enoent"#) { return "Claude CLI not installed on this host" }
        return "Claude CLI quota unavailable"
    }

    private static func collectClaudeUtilizationScale(_ payload: [String: Any]) -> Bool {
        var buckets: [[String: Any]] = []
        if let limits = payload["limits"] as? [Any] {
            for item in limits {
                if let rec = item as? [String: Any] { buckets.append(rec) }
            }
        }
        if let fh = (payload["five_hour"] as? [String: Any]) ?? (payload["fiveHour"] as? [String: Any]) { buckets.append(fh) }
        if let sd = (payload["seven_day"] as? [String: Any]) ?? (payload["sevenDay"] as? [String: Any]) { buckets.append(sd) }
        if let ms = (payload["model_scoped"] as? [Any]) ?? (payload["modelScoped"] as? [Any]) {
            for item in ms {
                if let rec = item as? [String: Any] { buckets.append(rec) }
            }
        }
        for (key, raw) in payload where key.hasPrefix("seven_day_") {
            if let rec = raw as? [String: Any] { buckets.append(rec) }
        }
        for b in buckets {
            if let u = asFiniteDouble(b["utilization"]), u > 1 { return true }
        }
        return false
    }

    private static func extractClaudeWindows(_ payload: [String: Any]) -> [UsageQuotaWindow] {
        let utilizationIsPercent = collectClaudeUtilizationScale(payload)
        var windows: [UsageQuotaWindow] = []
        if let limits = payload["limits"] as? [Any], !limits.isEmpty {
            for (idx, item) in limits.enumerated() {
                guard let lim = item as? [String: Any], let pct = extractPercentages(lim, utilizationIsPercent: utilizationIsPercent) else { continue }
                let kindStr = nonEmptyString(lim["kind"]) ?? nonEmptyString(lim["group"]) ?? ""
                var kind: UsageWindowKind = .other
                var mins = asFiniteDouble(lim["window_minutes"] ?? lim["windowMinutes"])
                var winLabel = nonEmptyString(lim["label"]) ?? nonEmptyString(lim["name"])
                if kindStr == "session" {
                    kind = .fiveHour
                    mins = mins ?? 300
                    winLabel = winLabel ?? "Session"
                } else if kindStr == "weekly_all" || (kindStr == "weekly" && lim["scope"] == nil) {
                    kind = .weekly
                    mins = mins ?? 10_080
                    winLabel = winLabel ?? "Weekly"
                } else if kindStr == "weekly_scoped" || kindStr == "weekly" {
                    kind = .weekly
                    mins = mins ?? 10_080
                    let scope = lim["scope"] as? [String: Any]
                    let model = scope?["model"] as? [String: Any]
                    let scopeName = nonEmptyString(model?["display_name"]) ?? nonEmptyString(model?["id"]) ?? nonEmptyString(scope?["surface"])
                    if let scopeName, let first = scopeName.first {
                        winLabel = winLabel ?? "\(String(first).uppercased())\(scopeName.dropFirst()) weekly"
                    } else {
                        winLabel = winLabel ?? "Model weekly"
                    }
                } else {
                    winLabel = winLabel ?? "Limit \(idx + 1)"
                    kind = normalizeWindowKind(kindStr, label: winLabel)
                }
                let finalLabel = winLabel ?? "Limit \(idx + 1)"
                windows.append(UsageQuotaWindow(
                    id: nonEmptyString(lim["id"]) ?? "claude-\(slugPart(finalLabel))-\(idx)",
                    label: finalLabel,
                    windowKind: kind,
                    remainingPercent: pct.remaining,
                    usedPercent: pct.used,
                    resetsAt: normalizeResetTime(lim["resets_at"] ?? lim["resetsAt"] ?? lim["reset_at"] ?? lim["resetAt"]),
                    windowMinutes: mins
                ))
            }
        }
        if windows.isEmpty {
            if let fh = (payload["five_hour"] as? [String: Any]) ?? (payload["fiveHour"] as? [String: Any]),
               let pct = extractPercentages(fh, utilizationIsPercent: utilizationIsPercent)
            {
                windows.append(UsageQuotaWindow(
                    id: "claude-session",
                    label: "Session",
                    windowKind: .fiveHour,
                    remainingPercent: pct.remaining,
                    usedPercent: pct.used,
                    resetsAt: normalizeResetTime(fh["resets_at"] ?? fh["resetsAt"] ?? fh["reset_at"] ?? fh["resetAt"]),
                    windowMinutes: 300
                ))
            }
            if let sd = (payload["seven_day"] as? [String: Any]) ?? (payload["sevenDay"] as? [String: Any]),
               let pct = extractPercentages(sd, utilizationIsPercent: utilizationIsPercent)
            {
                windows.append(UsageQuotaWindow(
                    id: "claude-weekly",
                    label: "Weekly",
                    windowKind: .weekly,
                    remainingPercent: pct.remaining,
                    usedPercent: pct.used,
                    resetsAt: normalizeResetTime(sd["resets_at"] ?? sd["resetsAt"] ?? sd["reset_at"] ?? sd["resetAt"]),
                    windowMinutes: 10_080
                ))
            }
            if let modelScoped = (payload["model_scoped"] as? [Any]) ?? (payload["modelScoped"] as? [Any]) {
                for (idx, item) in modelScoped.enumerated() {
                    guard let ms = item as? [String: Any],
                          let pct = extractPercentages(ms, utilizationIsPercent: utilizationIsPercent)
                    else { continue }
                    let displayName = nonEmptyString(ms["display_name"])
                        ?? nonEmptyString(ms["displayName"])
                        ?? nonEmptyString(ms["name"])
                        ?? nonEmptyString(ms["model"])
                        ?? nonEmptyString(ms["id"])
                    let winLabel = nonEmptyString(ms["label"]) ?? (displayName.map { "Weekly · \($0)" } ?? "Weekly · Model")
                    let mins = asFiniteDouble(ms["window_minutes"] ?? ms["windowMinutes"]) ?? 10_080
                    windows.append(UsageQuotaWindow(
                        id: nonEmptyString(ms["id"]) ?? "claude-model-\(slugPart(displayName ?? String(idx)))",
                        label: winLabel,
                        windowKind: .weekly,
                        remainingPercent: pct.remaining,
                        usedPercent: pct.used,
                        resetsAt: normalizeResetTime(ms["resets_at"] ?? ms["resetsAt"] ?? ms["reset_at"] ?? ms["resetAt"]),
                        windowMinutes: mins
                    ))
                }
            }
            for key in payload.keys.sorted() where key.hasPrefix("seven_day_") {
                guard let rec = payload[key] as? [String: Any],
                      let pct = extractPercentages(rec, utilizationIsPercent: utilizationIsPercent)
                else { continue }
                windows.append(UsageQuotaWindow(
                    id: "claude-\(slugPart(key))",
                    label: claudeWeeklyLabelFromKey(key),
                    windowKind: .weekly,
                    remainingPercent: pct.remaining,
                    usedPercent: pct.used,
                    resetsAt: normalizeResetTime(rec["resets_at"] ?? rec["resetsAt"] ?? rec["reset_at"] ?? rec["resetAt"]),
                    windowMinutes: 10_080
                ))
            }
        }
        return windows
    }

    public static func parseClaudeHeadlessUsage(
        _ rawStream: String,
        id: String? = nil,
        label: String = "Claude",
        hostId: String? = nil,
        hostLabel: String? = nil,
        profileKey: String? = nil,
        checkedAt: Date = Date(),
        cliVersion: String? = nil
    ) -> UsageProviderSnapshot? {
        let lines = stripANSI(rawStream).replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n")
        var rootPayload: [String: Any]?
        var usagePayload: [String: Any]?
        var selectedWindows: [UsageQuotaWindow] = []
        var hasSelectedWindows = false
        var errorMessage: String?
        var initEmail: String?
        var initPlanLabel: String?
        var initTokenSource: String?
        var rateLimitsExplicitlyUnavailable = false

        var accountID: String?
        var organization: String?
        func readAccount(_ data: [String: Any]?) {
            guard let data else { return }
            let account = data["account"] as? [String: Any] ?? [:]
            func field(_ keys: [String]) -> String? {
                for source in [account, data] {
                    for key in keys {
                        if let value = nonEmptyString(source[key]) { return value }
                    }
                }
                return nil
            }
            initEmail = initEmail ?? field(["email", "accountEmail"]) ?? nonEmptyString(data["account"])
            accountID = accountID ?? field(["accountUuid", "account_uuid", "accountId", "account_id", "organizationUuid", "organization_uuid"])
            organization = organization ?? field(["organizationName", "organization_name", "orgName"])
            let plan = field(["subscriptionType", "subscription_type", "plan_label", "planLabel", "plan"])
            initPlanLabel = initPlanLabel ?? plan.map(formatPlanLabel)
            initTokenSource = initTokenSource ?? field(["tokenSource", "token_source"])?.lowercased()
        }
        func hasWindowKeys(_ dict: [String: Any]) -> Bool {
            if let lims = dict["limits"] as? [Any], !lims.isEmpty { return true }
            if dict["five_hour"] is [String: Any] || dict["fiveHour"] is [String: Any] { return true }
            if dict["seven_day"] is [String: Any] || dict["sevenDay"] is [String: Any] { return true }
            if let ms = (dict["model_scoped"] ?? dict["modelScoped"]) as? [Any], !ms.isEmpty { return true }
            return dict.contains { $0.key.hasPrefix("seven_day_") && $0.value is [String: Any] }
        }
        func hasUsageMarkers(_ dict: [String: Any]?) -> Bool {
            guard let dict else { return false }
            if hasWindowKeys(dict) { return true }
            return ["limits", "rate_limits", "rateLimits", "rate_limits_available", "rateLimitsAvailable",
                    "extra_usage", "extraUsage", "spend"].contains { dict[$0] != nil }
        }

        for rawLine in lines {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            guard line.hasPrefix("{"),
                  let parsed = try? JSONSerialization.jsonObject(with: Data(line.utf8)),
                  let obj = stripCredentialKeys(parsed) as? [String: Any]
            else { continue }
            let response = obj["response"] as? [String: Any] ?? obj
            let reqId = nonEmptyString(obj["request_id"]) ?? nonEmptyString(response["request_id"])
            let root = response["response"] as? [String: Any] ?? response
            readAccount(obj)
            readAccount(response)
            readAccount(root)
            if response["subtype"] as? String == "error" {
                if reqId != "i1" {
                    errorMessage = summarizeClaudeCLIError(nonEmptyString(response["error"]) ?? nonEmptyString(response["message"]) ?? "")
                }
                continue
            }
            let innerUsage = root["usage"] as? [String: Any]
            let rootRateLimits = (root["rate_limits"] as? [String: Any]) ?? (root["rateLimits"] as? [String: Any])
            let usageRateLimits = (innerUsage?["rate_limits"] as? [String: Any]) ?? (innerUsage?["rateLimits"] as? [String: Any])
            let respRateLimits = (response["rate_limits"] as? [String: Any]) ?? (response["rateLimits"] as? [String: Any])
            readAccount(innerUsage)
            readAccount(rootRateLimits)
            readAccount(usageRateLimits)

            let candidates: [[String: Any]] = [
                rootRateLimits,
                usageRateLimits,
                innerUsage,
                root,
                respRateLimits,
                response,
            ].compactMap { $0 }

            var windowCarrier: [String: Any]?
            var candidateWindows: [UsageQuotaWindow] = []
            for candidate in candidates {
                let extracted = extractClaudeWindows(candidate)
                if !extracted.isEmpty {
                    windowCarrier = candidate
                    candidateWindows = extracted
                    break
                }
            }
            let hasUsage = reqId == "u1" || windowCarrier != nil || hasUsageMarkers(root) || hasUsageMarkers(innerUsage)
            guard hasUsage else { continue }
            // Later status, spend-only, or empty-window lines must not erase an earlier valid quota response.
            if hasSelectedWindows && windowCarrier == nil { continue }

            let chosenPayload = windowCarrier ?? rootRateLimits ?? usageRateLimits ?? innerUsage ?? root
            readAccount(chosenPayload)
            rootPayload = innerUsage.map { root.merging($0) { _, new in new } } ?? root
            usagePayload = chosenPayload
            if windowCarrier != nil {
                selectedWindows = candidateWindows
                hasSelectedWindows = true
                rateLimitsExplicitlyUnavailable = false
            } else {
                rateLimitsExplicitlyUnavailable = (root["rate_limits_available"] as? Bool) == false
                    || (root["rateLimitsAvailable"] as? Bool) == false
                    || (innerUsage?["rate_limits_available"] as? Bool) == false
                    || (innerUsage?["rateLimitsAvailable"] as? Bool) == false
                    || root["rate_limits"] is NSNull || root["rateLimits"] is NSNull
                    || innerUsage?["rate_limits"] is NSNull || innerUsage?["rateLimits"] is NSNull
            }
        }

        let snapId = id ?? "\(hostId ?? "local"):claude"

        guard let payload = usagePayload, let root = rootPayload else {
            if initTokenSource == "none" {
                return UsageProviderSnapshot(
                    id: snapId,
                    provider: .claude,
                    label: label,
                    hostId: hostId,
                    hostLabel: hostLabel,
                    account: initEmail ?? accountID,
                    profileKey: profileKey,
                    checkedAt: checkedAt,
                    dataUpdatedAt: checkedAt,
                    status: .unavailable,
                    message: "Not signed in to Claude on this host.",
                    cliVersion: cliVersion,
                    windows: [],
                    planLabel: initPlanLabel,
                    sourceKind: .claudeHeadless
                )
            }
            let trimmed = stripANSI(rawStream).trimmingCharacters(in: .whitespacesAndNewlines)
            let fallbackErr = errorMessage ?? (trimmed.isEmpty ? nil : summarizeClaudeCLIError(rawStream))
            guard let err = fallbackErr else { return nil }
            let isAuth = matchesRegex(err, pattern: #"sign in|login|auth|unauthenticated|credential|keychain|oauth|api key"#)
            return UsageProviderSnapshot(
                id: snapId,
                provider: .claude,
                label: label,
                hostId: hostId,
                hostLabel: hostLabel,
                account: initEmail ?? accountID,
                profileKey: profileKey,
                checkedAt: checkedAt,
                status: isAuth ? .unavailable : .error,
                message: err,
                cliVersion: cliVersion,
                windows: [],
                planLabel: initPlanLabel,
                sourceKind: .claudeHeadless
            )
        }

        let utilizationIsPercent = collectClaudeUtilizationScale(payload)
        let windows = selectedWindows.isEmpty ? extractClaudeWindows(payload) : selectedWindows

        var extraUsageLabel: String?
        var detailRows: [UsageDetailRow] = []
        if let organization { detailRows.append(UsageDetailRow(label: "Organization", value: organization)) }
        if let extra = (payload["extra_usage"] as? [String: Any])
            ?? (payload["extraUsage"] as? [String: Any])
            ?? (root["extra_usage"] as? [String: Any])
            ?? (root["extraUsage"] as? [String: Any])
        {
            let used = asFiniteDouble(extra["used_credits"] ?? extra["usedCredits"])
            let limit = asFiniteDouble(extra["monthly_limit"] ?? extra["monthlyLimit"])
            let rawExtraUtil = asFiniteDouble(extra["utilization"])
            let isEnabled: Bool? = (extra["is_enabled"] as? Bool)
                ?? (extra["enabled"] as? Bool)
                ?? ((used != nil || limit != nil || rawExtraUtil != nil) ? true : nil)
            if let isEnabled {
                if !isEnabled {
                    extraUsageLabel = "Extra Usage: Disabled"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: "Disabled"))
                } else if let used, let limit {
                    let val = "\(formatUsd(used / 100)) / \(formatUsd(limit / 100))"
                    extraUsageLabel = "Extra Usage: \(val)"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: val))
                } else if let rawExtraUtil {
                    let pct = clampPercent((rawExtraUtil > 0 && rawExtraUtil <= 1 && !utilizationIsPercent) ? rawExtraUtil * 100 : rawExtraUtil)
                    let val = "\(Int(pct.rounded()))% used"
                    extraUsageLabel = "Extra Usage: \(val)"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: val))
                } else {
                    extraUsageLabel = "Extra Usage: Enabled"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: "Enabled"))
                }
            }
        }

        if extraUsageLabel == nil,
           let spend = (payload["spend"] as? [String: Any]) ?? (root["spend"] as? [String: Any])
        {
            let usedCents = asFiniteDouble(spend["used_cents"] ?? spend["usedCents"])
            let limitCents = asFiniteDouble(spend["limit_cents"] ?? spend["limitCents"])
            let usedUsd = usedCents.map { $0 / 100 } ?? parseMoneyAmountUsd(spend["used"] ?? spend["used_usd"] ?? spend["usedUsd"])
            let limitUsd = limitCents.map { $0 / 100 } ?? parseMoneyAmountUsd(spend["limit"] ?? spend["limit_usd"] ?? spend["limitUsd"])
            let spendEnabled: Bool? = (spend["enabled"] as? Bool)
                ?? (spend["is_enabled"] as? Bool)
                ?? ((usedUsd != nil || limitUsd != nil) ? true : nil)
            if let spendEnabled {
                if !spendEnabled {
                    extraUsageLabel = "Extra Usage: Disabled"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: "Disabled"))
                } else if let usedUsd, let limitUsd {
                    let val = "\(formatUsd(usedUsd)) / \(formatUsd(limitUsd))"
                    extraUsageLabel = "Extra Usage: \(val)"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: val))
                } else if let usedUsd {
                    let val = formatUsd(usedUsd)
                    extraUsageLabel = "Extra Usage: \(val)"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: val))
                } else {
                    extraUsageLabel = "Extra Usage: Enabled"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: "Enabled"))
                }
            }
        }

        var resetCreditsCount: Int?
        let rcRaw = payload["reset_credits"]
            ?? payload["resetCredits"]
            ?? payload["rate_limit_resets"]
            ?? root["reset_credits"]
            ?? root["resetCredits"]
            ?? root["rate_limit_resets"]
        if let n = asFiniteDouble(rcRaw) {
            resetCreditsCount = max(0, Int(n.rounded()))
        } else if let arr = rcRaw as? [Any] {
            resetCreditsCount = arr.count
        } else if let rcObj = rcRaw as? [String: Any],
                  let cnt = asFiniteDouble(rcObj["available_count"] ?? rcObj["availableCount"] ?? rcObj["available"] ?? rcObj["count"])
        {
            resetCreditsCount = max(0, Int(cnt.rounded()))
        }
        if let count = resetCreditsCount {
            detailRows.append(UsageDetailRow(label: "Rate limit resets", value: "\(count) available"))
        }

        let rawPlanLabel = nonEmptyString(payload["plan_label"])
            ?? nonEmptyString(payload["planLabel"])
            ?? nonEmptyString(payload["plan"])
            ?? nonEmptyString(root["plan_label"])
            ?? nonEmptyString(root["planLabel"])
            ?? nonEmptyString(root["plan"])
        let planLabel = rawPlanLabel.map { formatPlanLabel($0) } ?? initPlanLabel
        let fallbackAccount = initEmail ?? accountID
        let account = nonEmptyString(payload["account"])
            ?? nonEmptyString(payload["email"])
            ?? nonEmptyString(root["account"])
            ?? nonEmptyString(root["email"])
            ?? fallbackAccount

        let emptyMessage: String
        if initTokenSource == "none" {
            emptyMessage = "Not signed in to Claude on this host."
        } else if rateLimitsExplicitlyUnavailable {
            emptyMessage = hostId == "this-mac"
                ? "Live quota unavailable for this Claude login (API key or unsupported plan)."
                : "Live quota unavailable in this session (macOS Keychain locked over SSH or API-key login)."
        } else {
            emptyMessage = "No quota windows returned by Claude CLI."
        }

        return UsageProviderSnapshot(
            id: snapId,
            provider: .claude,
            label: label,
            hostId: hostId,
            hostLabel: hostLabel,
            account: account,
            profileKey: profileKey,
            checkedAt: checkedAt,
            dataUpdatedAt: checkedAt,
            status: windows.isEmpty ? .unavailable : .ok,
            message: windows.isEmpty ? emptyMessage : nil,
            cliVersion: cliVersion,
            windows: windows,
            planLabel: planLabel,
            extraUsageLabel: extraUsageLabel,
            resetCreditsCount: resetCreditsCount,
            detailRows: detailRows.isEmpty ? nil : detailRows,
            sourceKind: .claudeHeadless
        )
    }

    // MARK: - Parser 4: Remote Spend JSON

    private static func isStrictBool(_ raw: Any?) -> Bool? {
        guard let raw else { return nil }
        #if os(Linux)
        return raw as? Bool
        #else
        guard let num = raw as? NSNumber, CFGetTypeID(num) == CFBooleanGetTypeID() else { return nil }
        return num.boolValue
        #endif
    }

    private static func strictJSONNumber(_ raw: Any?) -> Double? {
        guard let raw else { return nil }
        #if os(Linux)
        if raw is Bool { return nil }
        if let d = raw as? Double { return d.isFinite ? d : nil }
        if let i = raw as? Int { return Double(i) }
        if let i64 = raw as? Int64 { return Double(i64) }
        if let u = raw as? UInt { return Double(u) }
        if let num = raw as? NSNumber {
            let d = num.doubleValue
            return d.isFinite ? d : nil
        }
        return nil
        #else
        if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() { return nil }
            let d = num.doubleValue
            return d.isFinite ? d : nil
        }
        if let d = raw as? Double { return d.isFinite ? d : nil }
        if let i = raw as? Int { return Double(i) }
        return nil
        #endif
    }

    private static func strictNonNegativeSafeInteger(_ raw: Any?) -> Double? {
        guard let d = strictJSONNumber(raw),
              DynamicCatalogValidation.isWholeSafeInteger(d),
              d >= 0
        else { return nil }
        return d
    }

    private static func strictNonNegativeFiniteUSD(_ raw: Any?) -> Double? {
        guard let d = strictJSONNumber(raw),
              d >= 0,
              d <= DynamicCatalogConstants.maxReportedUSD
        else { return nil }
        return d
    }

    /// Strict unit-rejecting parser for `tokenBuckets` (H2): rejects empty, over-limit (> 2,000), > 30 distinct days,
    /// or any malformed element as a unit so a partial prefix is never priced as a complete estimate.
    public static func parseTokenBuckets(_ raw: Any?) -> [SpendTokenBucket]? {
        guard let items = raw as? [Any],
              !items.isEmpty,
              items.count <= DynamicCatalogConstants.maxTokenBucketsPerProfile
        else { return nil }
        var out: [SpendTokenBucket] = []
        out.reserveCapacity(items.count)
        var days = Set<String>()
        for item in items {
            guard let rec = item as? [String: Any],
                  rec.count == SpendTokenBucket.allowedJSONKeys.count,
                  rec.keys.allSatisfy({ SpendTokenBucket.allowedJSONKeys.contains($0) }),
                  let day = rec["day"] as? String,
                  DynamicCatalogValidation.isValidDay(day),
                  let model = rec["model"] as? String,
                  DynamicCatalogValidation.isValidIdentifier(model),
                  let fast = isStrictBool(rec["fast"]),
                  let longCtx = isStrictBool(rec["longCtx"]),
                  let input = strictNonNegativeSafeInteger(rec["input"]),
                  let output = strictNonNegativeSafeInteger(rec["output"]),
                  let cacheRead = strictNonNegativeSafeInteger(rec["cacheRead"]),
                  let cacheCreation5m = strictNonNegativeSafeInteger(rec["cacheCreation5m"]),
                  let cacheCreation1h = strictNonNegativeSafeInteger(rec["cacheCreation1h"])
            else { return nil }
            days.insert(day)
            if days.count > DynamicCatalogConstants.maxReportedDaysPerProfile {
                return nil
            }
            out.append(SpendTokenBucket(
                day: day,
                model: model,
                fast: fast,
                longCtx: longCtx,
                input: input,
                output: output,
                cacheRead: cacheRead,
                cacheCreation5m: cacheCreation5m,
                cacheCreation1h: cacheCreation1h
            ))
        }
        return out
    }

    /// Strict unit-rejecting parser for `reported` rows (H1 + H2). Distinguishes omission from explicit null:
    /// returns `.some(nil)` only when key is omitted, `.some([ReportedSpend])` when valid, and `.none` when present
    /// as null or malformed.
    private static func parseReportedSpend(in rec: [String: Any]) -> [ReportedSpend]?? {
        guard rec.keys.contains("reported") else { return .some(nil) }
        guard let raw = rec["reported"], !(raw is NSNull) else { return .none }
        guard let items = raw as? [Any],
              items.count <= DynamicCatalogConstants.maxReportedDaysPerProfile
        else { return .none }
        var out: [ReportedSpend] = []
        out.reserveCapacity(items.count)
        for item in items {
            guard let rowRec = item as? [String: Any],
                  rowRec.count == ReportedSpend.allowedJSONKeys.count,
                  rowRec.keys.allSatisfy({ ReportedSpend.allowedJSONKeys.contains($0) }),
                  let day = rowRec["day"] as? String,
                  DynamicCatalogValidation.isValidDay(day),
                  let tokensDouble = strictNonNegativeSafeInteger(rowRec["tokens"]),
                  tokensDouble <= Double(Int.max),
                  let costUsd = strictNonNegativeFiniteUSD(rowRec["costUsd"]),
                  let cacheSavingsUsd = strictNonNegativeFiniteUSD(rowRec["cacheSavingsUsd"])
            else { return .none }
            out.append(ReportedSpend(
                day: day,
                tokens: Int(tokensDouble),
                costUsd: costUsd,
                cacheSavingsUsd: cacheSavingsUsd
            ))
        }
        return .some(out)
    }

    /// Parses Mac's full RemoteSpendData wire shape (`tokenBuckets`, optional `reported`, and host `todayKey`),
    /// rejecting incomplete, oversized, or malformed detail (including explicit `reported: null` or invalid
    /// `todayKey`) as a unit (H1 + H2).
    public static func parseRemoteSpendData(
        from rec: [String: Any],
        referenceDate: Date = Date()
    ) -> RemoteSpendData? {
        guard let buckets = parseTokenBuckets(rec["tokenBuckets"]) else { return nil }
        guard let reportedOpt = parseReportedSpend(in: rec) else { return nil }
        let todayKey: String
        if rec.keys.contains("todayKey") {
            guard let rawToday = rec["todayKey"] as? String,
                  DynamicCatalogValidation.isValidDay(rawToday)
            else { return nil }
            todayKey = rawToday
        } else {
            todayKey = localDayKeys(for: referenceDate).today
        }
        let data = RemoteSpendData(todayKey: todayKey, tokenBuckets: buckets, reported: reportedOpt)
        return data.isValid() ? data : nil
    }

    public static func localDayKeys(for date: Date, calendar: Calendar = .current) -> (today: String, yesterday: String) {
        func format(_ d: Date) -> String {
            let comps = calendar.dateComponents([.year, .month, .day], from: d)
            let y = comps.year ?? 1970
            let m = comps.month ?? 1
            let day = comps.day ?? 1
            return String(format: "%04d-%02d-%02d", y, m, day)
        }
        let today = format(date)
        let yesterdayDate = calendar.date(byAdding: .day, value: -1, to: date) ?? date.addingTimeInterval(-86_400)
        return (today, format(yesterdayDate))
    }

    public static func repriceRemoteSpendProfile(
        _ profile: ParsedRemoteSpendProfile,
        catalog: PricingCatalogV1,
        referenceDate: Date = Date(),
        calendar: Calendar = .current
    ) -> ParsedRemoteSpendProfile {
        guard let data = profile.remoteSpendData,
              data.isValid(),
              let summarized = DynamicPricingEngine.summarizeChecked(data: data, provider: profile.provider, catalog: catalog)
        else { return profile }
        return ParsedRemoteSpendProfile(
            provider: profile.provider,
            profileKey: profile.profileKey,
            profileLabel: profile.profileLabel,
            todayUsd: summarized.todayUsd,
            yesterdayUsd: summarized.yesterdayUsd,
            thirtyDaysUsd: summarized.thirtyDaysUsd,
            tokens30d: summarized.tokens30d,
            cacheSavingsUsd: summarized.cacheSavingsUsd > 0 ? summarized.cacheSavingsUsd : nil,
            daily: Array(summarized.daily.suffix(30)),
            remoteSpendData: data
        )
    }

    public static func repriceProvider(
        _ provider: UsageProviderSnapshot,
        catalog: PricingCatalogV1
    ) -> UsageProviderSnapshot {
        guard let data = provider.remoteSpendData,
              data.isValid(),
              let summarized = DynamicPricingEngine.summarizeChecked(data: data, provider: provider.provider, catalog: catalog)
        else { return provider }
        return UsageProviderSnapshot(
            id: provider.id,
            provider: provider.provider,
            label: provider.label,
            hostId: provider.hostId,
            hostLabel: provider.hostLabel,
            account: provider.account,
            profileKey: provider.profileKey,
            checkedAt: provider.checkedAt,
            dataUpdatedAt: provider.dataUpdatedAt,
            stale: provider.stale,
            status: provider.status,
            message: provider.message,
            cliVersion: provider.cliVersion,
            windows: provider.windows,
            todayUsd: summarized.todayUsd,
            yesterdayUsd: summarized.yesterdayUsd,
            thirtyDaysUsd: summarized.thirtyDaysUsd,
            tokens30d: summarized.tokens30d,
            cacheSavingsUsd: summarized.cacheSavingsUsd > 0 ? summarized.cacheSavingsUsd : nil,
            dailyTrend: summarized.daily.isEmpty ? nil : Array(summarized.daily.suffix(30)),
            planLabel: provider.planLabel,
            extraUsageLabel: provider.extraUsageLabel,
            resetCreditsCount: provider.resetCreditsCount,
            detailRows: provider.detailRows,
            sourceKind: provider.sourceKind,
            remoteSpendData: data,
            aliasIds: provider.aliasIds
        )
    }

    public static func repriceProviders(
        _ providers: [UsageProviderSnapshot],
        catalog: PricingCatalogV1
    ) -> [UsageProviderSnapshot] {
        providers.map { repriceProvider($0, catalog: catalog) }
    }

    public static func repriceSnapshot(
        _ snapshot: UsageDeckSnapshot,
        catalog: PricingCatalogV1,
        now: Date = Date(),
        prefs: UsageDeckPrefs = .default,
        calendar: Calendar = .current
    ) -> UsageDeckSnapshot {
        var didChange = false
        let updatedProviders: [UsageProviderSnapshot] = snapshot.providers.map { provider in
            let next = repriceProvider(provider, catalog: catalog)
            if next != provider { didChange = true }
            return next
        }
        guard didChange else { return snapshot }
        let visible = filterVisibleProviders(updatedProviders, prefs: prefs)
        let apiValue = buildApiValueSummary(visible, enabledProviders: prefs.enabledProviders)
        return UsageDeckSnapshot(
            checkedAt: snapshot.checkedAt,
            nextRefreshAt: snapshot.nextRefreshAt,
            providers: updatedProviders,
            apiValue: apiValue,
            pools: snapshot.pools,
            scanProgress: snapshot.scanProgress
        )
    }

    public static func parseRemoteSpendJSON(
        _ raw: String,
        pricingCatalog: PricingCatalogV1? = nil,
        referenceDate: Date = Date()
    ) -> ParsedRemoteSpendResult {
        var matchedRoot: [String: Any]?
        var matchedProfiles: [Any]?
        for candidate in extractJSONObjectCandidates(raw) {
            guard let data = candidate.data(using: .utf8),
                  let parsed = try? JSONSerialization.jsonObject(with: data),
                  let root = stripCredentialKeys(parsed) as? [String: Any],
                  let profilesRaw = root["profiles"] as? [Any]
            else { continue }
            matchedRoot = root
            matchedProfiles = profilesRaw
            break
        }
        guard let root = matchedRoot, let profilesRaw = matchedProfiles else {
            return ParsedRemoteSpendResult(profiles: [], partial: nil)
        }

        var partial: UsageScanProgress?
        if let rawPartial = root["partial"] as? [String: Any],
           let done = asFiniteDouble(rawPartial["filesDone"]),
           let total = asFiniteDouble(rawPartial["filesTotal"]),
           total > 0,
           done < total
        {
            partial = UsageScanProgress(filesDone: max(0, Int(done.rounded())), filesTotal: max(1, Int(total.rounded())))
        }

        var out: [ParsedRemoteSpendProfile] = []
        for item in profilesRaw {
            guard let rec = item as? [String: Any] else { continue }
            let rawProv = (nonEmptyString(rec["provider"]) ?? "").lowercased()
            if rawProv == "openrouter" { continue }
            let provider = normalizeProviderKind(rawProv)
            let profileKey = nonEmptyString(rec["profileKey"]) ?? "default"
            let profileLabel = nonEmptyString(rec["profileLabel"]) ?? provider.displayName
            let todayUsd = DynamicPricingEngine.roundUSD(asFiniteDouble(rec["todayUsd"]) ?? 0)
            let yesterdayUsd = DynamicPricingEngine.roundUSD(asFiniteDouble(rec["yesterdayUsd"]) ?? 0)
            let thirtyDaysUsd = DynamicPricingEngine.roundUSD(asFiniteDouble(rec["thirtyDaysUsd"]) ?? 0)
            let tokens30d = Int((asFiniteDouble(rec["tokens30d"]) ?? 0).rounded())
            let sav = DynamicPricingEngine.roundUSD(asFiniteDouble(rec["cacheSavingsUsd"]) ?? 0)
            var daily: [UsageProviderDailyPoint] = []
            if let dailyRaw = rec["daily"] as? [Any] {
                for dItem in dailyRaw {
                    guard let dRec = dItem as? [String: Any],
                          let date = nonEmptyString(dRec["date"]),
                          DynamicCatalogValidation.isValidDay(date)
                    else { continue }
                    let costUsd = DynamicPricingEngine.roundUSD(asFiniteDouble(dRec["costUsd"]) ?? 0)
                    let tokens = Int((asFiniteDouble(dRec["tokens"]) ?? 0).rounded())
                    daily.append(UsageProviderDailyPoint(date: date, costUsd: costUsd, tokens: tokens))
                }
                daily.sort { $0.date < $1.date }
            }
            let spendData = parseRemoteSpendData(from: rec, referenceDate: referenceDate)
            let baseProfile = ParsedRemoteSpendProfile(
                provider: provider,
                profileKey: profileKey,
                profileLabel: profileLabel,
                todayUsd: todayUsd,
                yesterdayUsd: yesterdayUsd,
                thirtyDaysUsd: thirtyDaysUsd,
                tokens30d: tokens30d,
                cacheSavingsUsd: sav > 0 ? sav : nil,
                daily: Array(daily.suffix(30)),
                remoteSpendData: spendData
            )
            if let pricingCatalog, spendData != nil {
                out.append(repriceRemoteSpendProfile(baseProfile, catalog: pricingCatalog, referenceDate: referenceDate))
            } else {
                out.append(baseProfile)
            }
        }
        return ParsedRemoteSpendResult(profiles: out, partial: partial)
    }

    // MARK: - Parser 4b: Peer Host Snapshot JSON

    private static func parsePeerSpendResult(_ raw: Any?, referenceDate: Date) -> UsageSpendResult? {
        guard let rec = raw as? [String: Any] else { return nil }
        var profiles: [ParsedRemoteSpendProfile] = []
        if let profilesRaw = rec["profiles"] as? [Any] {
            for item in profilesRaw {
                guard let pRec = item as? [String: Any] else { continue }
                let rawProv = (nonEmptyString(pRec["provider"]) ?? "").lowercased()
                if rawProv == "openrouter" { continue }
                let provider = normalizeProviderKind(rawProv)
                let profileKey = nonEmptyString(pRec["profileKey"]) ?? "default"
                let profileLabel = nonEmptyString(pRec["profileLabel"]) ?? provider.displayName
                let todayUsd = DynamicPricingEngine.roundUSD(asFiniteDouble(pRec["todayUsd"]) ?? 0)
                let yesterdayUsd = DynamicPricingEngine.roundUSD(asFiniteDouble(pRec["yesterdayUsd"]) ?? 0)
                let thirtyDaysUsd = DynamicPricingEngine.roundUSD(asFiniteDouble(pRec["thirtyDaysUsd"]) ?? 0)
                let tokens30d = max(0, Int((asFiniteDouble(pRec["tokens30d"]) ?? 0).rounded()))
                let sav = DynamicPricingEngine.roundUSD(asFiniteDouble(pRec["cacheSavingsUsd"]) ?? 0)
                var daily: [UsageProviderDailyPoint] = []
                if let dailyRaw = pRec["daily"] as? [Any] {
                    for dItem in dailyRaw {
                        guard let dRec = dItem as? [String: Any],
                              let date = nonEmptyString(dRec["date"]),
                              DynamicCatalogValidation.isValidDay(date)
                        else { continue }
                        let costUsd = DynamicPricingEngine.roundUSD(asFiniteDouble(dRec["costUsd"]) ?? 0)
                        let tokens = max(0, Int((asFiniteDouble(dRec["tokens"]) ?? 0).rounded()))
                        daily.append(UsageProviderDailyPoint(date: date, costUsd: costUsd, tokens: tokens))
                    }
                    daily.sort { $0.date < $1.date }
                }
                let spendSource = (pRec["remoteSpendData"] as? [String: Any]) ?? pRec
                profiles.append(ParsedRemoteSpendProfile(
                    provider: provider,
                    profileKey: profileKey,
                    profileLabel: profileLabel,
                    todayUsd: todayUsd,
                    yesterdayUsd: yesterdayUsd,
                    thirtyDaysUsd: thirtyDaysUsd,
                    tokens30d: tokens30d,
                    cacheSavingsUsd: sav > 0 ? sav : nil,
                    daily: Array(daily.suffix(30)),
                    remoteSpendData: parseRemoteSpendData(from: spendSource, referenceDate: referenceDate)
                ))
            }
        }

        var partial: UsageScanProgress?
        if let rawPartial = rec["partial"] as? [String: Any],
           let done = asFiniteDouble(rawPartial["filesDone"]),
           let total = asFiniteDouble(rawPartial["filesTotal"]),
           total > 0,
           done < total
        {
            partial = UsageScanProgress(filesDone: max(0, Int(done.rounded())), filesTotal: max(1, Int(total.rounded())))
        }

        var dailyTrend: [UsageDailyCostPoint] = []
        if let rawTrend = rec["dailyTrend"] as? [Any] {
            for pt in rawTrend {
                guard let ptRec = pt as? [String: Any],
                      let date = nonEmptyString(ptRec["date"]),
                      date.range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) != nil
                else { continue }
                var byProv = Dictionary(uniqueKeysWithValues: UsageProviderKind.allCases.map { ($0, 0.0) })
                if let rawBy = ptRec["byProvider"] as? [String: Any] {
                    for kind in UsageProviderKind.allCases {
                        if let v = asFiniteDouble(rawBy[kind.rawValue]), v > 0 {
                            byProv[kind] = (v * 100).rounded() / 100
                        }
                    }
                }
                let totalUsd = ((asFiniteDouble(ptRec["totalUsd"]) ?? 0) * 100).rounded() / 100
                let totalTokens = max(0, Int((asFiniteDouble(ptRec["totalTokens"]) ?? 0).rounded()))
                dailyTrend.append(UsageDailyCostPoint(
                    date: date,
                    totalUsd: totalUsd,
                    totalTokens: totalTokens,
                    byProvider: byProv
                ))
            }
            dailyTrend.sort { $0.date < $1.date }
        }

        let total30dUsd = asFiniteDouble(rec["total30dUsd"]).map { ($0 * 100).rounded() / 100 }
        let todayUsd = asFiniteDouble(rec["todayUsd"]).map { ($0 * 100).rounded() / 100 }
        let yesterdayUsd = asFiniteDouble(rec["yesterdayUsd"]).map { ($0 * 100).rounded() / 100 }
        let totalTokens30d = asFiniteDouble(rec["totalTokens30d"]).map { max(0, Int($0.rounded())) }
        let cacheSavingsUsd = asFiniteDouble(rec["cacheSavingsUsd"]).flatMap { $0 > 0 ? ($0 * 100).rounded() / 100 : nil }

        return UsageSpendResult(
            profiles: profiles,
            total30dUsd: total30dUsd,
            todayUsd: todayUsd,
            yesterdayUsd: yesterdayUsd,
            totalTokens30d: totalTokens30d,
            cacheSavingsUsd: cacheSavingsUsd,
            dailyTrend: dailyTrend.isEmpty ? nil : Array(dailyTrend.suffix(30)),
            partial: partial
        )
    }

    private static func parsePeerWindow(_ raw: Any, fallbackPrefix: String, index: Int) -> UsageQuotaWindow? {
        guard let rec = raw as? [String: Any] else { return nil }
        let remaining = asFiniteDouble(rec["remainingPercent"])
        let used = asFiniteDouble(rec["usedPercent"])
        guard remaining != nil || used != nil else { return nil }
        let resolvedRemaining = clampPercent(remaining ?? (100.0 - (used ?? 0.0)))
        let resolvedUsed = clampPercent(used ?? (100.0 - resolvedRemaining))
        let label = nonEmptyString(rec["label"]) ?? "Window \(index + 1)"
        let kind = normalizeWindowKind(rec["windowKind"], label: label)
        let paceStatus = nonEmptyString(rec["paceStatus"]).flatMap { UsageWindowPaceStatus(rawValue: $0) }
        let elapsed = asFiniteDouble(rec["elapsedFraction"]).map { max(0.0, min(1.0, $0)) }
        let history = parsePeerWindowHistory(rec["history"])
        let explicitMinutes = asFiniteDouble(rec["windowMinutes"] ?? rec["window_minutes"])
        let windowMinutes = (explicitMinutes != nil && explicitMinutes! > 0) ? explicitMinutes : defaultWindowMinutes(for: kind)
        return UsageQuotaWindow(
            id: nonEmptyString(rec["id"]) ?? "\(fallbackPrefix)-w-\(index)",
            label: label,
            group: nonEmptyString(rec["group"]),
            windowKind: kind,
            remainingPercent: resolvedRemaining,
            usedPercent: resolvedUsed,
            resetsAt: normalizeResetTime(rec["resetsAt"] ?? rec["resets_at"] ?? rec["resetTime"] ?? rec["reset_time"]),
            windowMinutes: windowMinutes,
            elapsedFraction: elapsed,
            paceStatus: paceStatus,
            paceLabel: nonEmptyString(rec["paceLabel"]),
            history: history.isEmpty ? nil : history
        )
    }

    /// A peer window's readings: valid timestamps and finite percents only, oldest first, at most usageWindowHistoryMax.
    private static func parsePeerWindowHistory(_ raw: Any?) -> [UsageWindowSample] {
        guard let items = raw as? [Any] else { return [] }
        var byMs: [Double: Double] = [:]
        for item in items.suffix(UsageQuotaConstants.usageWindowHistoryMax * 4) {
            guard let rec = item as? [String: Any], let text = rec["capturedAt"] as? String else { continue }
            guard let date = normalizeResetTime(text), let used = asFiniteDouble(rec["usedPercent"]) else { continue }
            let ms = (date.timeIntervalSince1970 * 1000).rounded()
            guard ms.isFinite, ms > 0 else { continue }
            byMs[ms] = clampPercent(used)
        }
        return byMs.sorted { $0.key < $1.key }
            .suffix(UsageQuotaConstants.usageWindowHistoryMax)
            .map { UsageWindowSample(capturedAt: Date(timeIntervalSince1970: $0.key / 1000), usedPercent: $0.value) }
    }

    public static func parsePeerHostSnapshot(
        _ rawJSON: String,
        targetHostId: String,
        targetHostName: String,
        now: Date = Date(),
        refreshMinutes: Int? = nil
    ) -> ParsedPeerHostSnapshot? {
        let trimmed = rawJSON.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let data = trimmed.data(using: .utf8),
              let parsed = try? JSONSerialization.jsonObject(with: data),
              let root = stripCredentialKeys(parsed) as? [String: Any]
        else { return nil }

        let versionNum = asFiniteDouble(root["schemaVersion"])
        guard versionNum == 1 else { return nil }
        guard let writtenAtStr = nonEmptyString(root["writtenAt"]),
              let writtenDate = normalizeResetTime(writtenAtStr),
              let rawProviders = root["providers"] as? [Any]
        else { return nil }

        let ageSeconds = now.timeIntervalSince(writtenDate)
        let freshWindowSeconds = UsageQuotaConstants.peerFreshWindowSeconds(refreshMinutes: refreshMinutes)
        let isFresh = ageSeconds.isFinite && ageSeconds >= -60 && ageSeconds <= freshWindowSeconds
        let isUsableFallback = ageSeconds.isFinite && ageSeconds >= -60 && ageSeconds <= UsageQuotaConstants.staleThresholdSeconds

        var seenIds = Set<String>()
        var providers: [UsageProviderSnapshot] = []

        for (idx, item) in rawProviders.enumerated() {
            guard let rec = item as? [String: Any] else { continue }
            let rawProv = (nonEmptyString(rec["provider"]) ?? "").lowercased()
            if rawProv.isEmpty || rawProv == "openrouter" { continue }
            let provider = normalizeProviderKind(rawProv)
            let label = nonEmptyString(rec["label"]) ?? provider.displayName
            let profileKey = nonEmptyString(rec["profileKey"])
            let oldHostId = nonEmptyString(rec["hostId"])
            let rawId = nonEmptyString(rec["id"])

            var windows: [UsageQuotaWindow] = []
            if let rawWins = rec["windows"] as? [Any] {
                for (wIdx, wItem) in rawWins.enumerated() {
                    if let win = parsePeerWindow(wItem, fallbackPrefix: "\(provider.rawValue)-\(idx)", index: wIdx) {
                        windows.append(win)
                    }
                }
            }

            let status = nonEmptyString(rec["status"]).flatMap { UsageProviderStatus(rawValue: $0) } ?? .ok
            let sourceKind = nonEmptyString(rec["sourceKind"]).flatMap { UsageProviderSourceKind(rawValue: $0) } ?? .peerHost

            let todayUsd = asFiniteDouble(rec["todayUsd"]).map { ($0 * 100).rounded() / 100 }
            let yesterdayUsd = asFiniteDouble(rec["yesterdayUsd"]).map { ($0 * 100).rounded() / 100 }
            let thirtyDaysUsd = asFiniteDouble(rec["thirtyDaysUsd"]).map { ($0 * 100).rounded() / 100 }
            let tokens30d = asFiniteDouble(rec["tokens30d"]).map { max(0, Int($0.rounded())) }
            let cacheSavingsUsd = asFiniteDouble(rec["cacheSavingsUsd"]).flatMap { $0 > 0 ? ($0 * 100).rounded() / 100 : nil }

            let baseId: String
            if let pk = profileKey, pk != "default" {
                baseId = "\(targetHostId):\(provider.rawValue):\(pk)"
            } else if profileKey == "default" {
                let isSpendOnly = windows.isEmpty
                    && (todayUsd != nil || thirtyDaysUsd != nil)
                    && (sourceKind == .localSpend || sourceKind == .remoteSpend)
                baseId = isSpendOnly ? "\(targetHostId):\(provider.rawValue):spend" : "\(targetHostId):\(provider.rawValue)"
            } else if let rawId {
                if let oldHostId, rawId.hasPrefix("\(oldHostId):") {
                    baseId = "\(targetHostId):\(rawId.dropFirst(oldHostId.count + 1))"
                } else if rawId.hasPrefix("this-mac:") {
                    baseId = "\(targetHostId):\(rawId.dropFirst("this-mac:".count))"
                } else {
                    baseId = "\(targetHostId):\(rawId)"
                }
            } else {
                baseId = "\(targetHostId):\(provider.rawValue):\(idx)"
            }

            var finalId = baseId
            var suffix = 1
            while seenIds.contains(finalId) {
                finalId = "\(baseId):\(suffix)"
                suffix += 1
            }
            seenIds.insert(finalId)

            var dailyTrend: [UsageProviderDailyPoint] = []
            if let rawDaily = rec["dailyTrend"] as? [Any] {
                for pt in rawDaily {
                    guard let ptRec = pt as? [String: Any],
                          let date = nonEmptyString(ptRec["date"]),
                          date.range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) != nil
                    else { continue }
                    let costUsd = ((asFiniteDouble(ptRec["costUsd"]) ?? 0) * 100).rounded() / 100
                    let tokens = max(0, Int((asFiniteDouble(ptRec["tokens"]) ?? 0).rounded()))
                    dailyTrend.append(UsageProviderDailyPoint(date: date, costUsd: costUsd, tokens: tokens))
                }
                dailyTrend.sort { $0.date < $1.date }
            }

            var detailRows: [UsageDetailRow] = []
            if let rawRows = rec["detailRows"] as? [Any] {
                for row in rawRows {
                    guard let rRec = row as? [String: Any],
                          let rLabel = nonEmptyString(rRec["label"]),
                          let rValue = nonEmptyString(rRec["value"])
                    else { continue }
                    detailRows.append(UsageDetailRow(label: rLabel, value: rValue))
                }
            }

            let checkedDate = normalizeResetTime(rec["checkedAt"]) ?? writtenDate
            let dataUpdatedDate = normalizeResetTime(rec["dataUpdatedAt"]) ?? checkedDate
            let isStale = ((rec["stale"] as? Bool) == true)
                || (now.timeIntervalSince(dataUpdatedDate) > UsageQuotaConstants.staleThresholdSeconds)
            let resetCredits = asFiniteDouble(rec["resetCreditsCount"]).map { Int($0.rounded()) }

            providers.append(UsageProviderSnapshot(
                id: finalId,
                provider: provider,
                label: label,
                hostId: targetHostId,
                hostLabel: targetHostName,
                account: nonEmptyString(rec["account"]) ?? nonEmptyString(rec["accountEmail"]) ?? nonEmptyString(rec["accountId"]),
                profileKey: profileKey,
                checkedAt: checkedDate,
                dataUpdatedAt: dataUpdatedDate,
                stale: isStale ? true : nil,
                status: status,
                message: nonEmptyString(rec["message"]),
                cliVersion: nonEmptyString(rec["cliVersion"]),
                windows: provider == .agy ? sortUsageWindows(windows) : windows,
                todayUsd: todayUsd,
                yesterdayUsd: yesterdayUsd,
                thirtyDaysUsd: thirtyDaysUsd,
                tokens30d: tokens30d,
                cacheSavingsUsd: cacheSavingsUsd,
                dailyTrend: dailyTrend.isEmpty ? nil : Array(dailyTrend.suffix(30)),
                planLabel: nonEmptyString(rec["planLabel"]),
                extraUsageLabel: nonEmptyString(rec["extraUsageLabel"]),
                resetCreditsCount: resetCredits,
                detailRows: detailRows.isEmpty ? nil : detailRows,
                sourceKind: sourceKind,
                remoteSpendData: parseRemoteSpendData(
                    from: (rec["remoteSpendData"] as? [String: Any]) ?? rec,
                    referenceDate: checkedDate
                )
            ))
        }

        let hostSpend = parsePeerSpendResult(root["hostSpend"], referenceDate: writtenDate)
        var providerErrors: [UsageProviderKind: String]?
        if let rawErrors = root["providerErrors"] as? [String: Any] {
            var cleaned: [UsageProviderKind: String] = [:]
            for (k, v) in rawErrors {
                if k.lowercased() == "openrouter" { continue }
                guard let msg = nonEmptyString(v) else { continue }
                cleaned[normalizeProviderKind(k)] = msg
            }
            if !cleaned.isEmpty { providerErrors = cleaned }
        }

        return ParsedPeerHostSnapshot(
            schemaVersion: 1,
            writtenAt: writtenAtStr,
            hostLabel: nonEmptyString(root["hostLabel"]),
            ageSeconds: ageSeconds,
            isFresh: isFresh,
            isUsableFallback: isUsableFallback,
            providers: providers,
            hostSpend: hostSpend,
            providerErrors: providerErrors
        )
    }

    private static func mergeSpendProfiles(
        into providers: inout [UsageProviderSnapshot],
        spendProfiles: [ParsedRemoteSpendProfile],
        hostId: String,
        hostLabel: String,
        checkedAt: Date,
        prefs: UsageDeckPrefs,
        sourceKind: UsageProviderSourceKind,
        replaceExistingSpend: Bool = false,
        peerIsPartial: Bool = false
    ) {
        for spend in spendProfiles {
            guard prefs.isProviderEnabled(spend.provider) else { continue }
            guard spend.todayUsd > 0 || spend.yesterdayUsd > 0 || spend.thirtyDaysUsd > 0 || spend.tokens30d > 0 else { continue }

            if let spendMatchIdx = providers.firstIndex(where: {
                $0.hostId == hostId
                    && $0.provider == spend.provider
                    && ($0.profileKey ?? "default") == spend.profileKey
                    && ($0.thirtyDaysUsd != nil || $0.todayUsd != nil || $0.yesterdayUsd != nil || $0.tokens30d != nil)
            }) {
                let ex = providers[spendMatchIdx]
                let directHasValidDetail = (spend.remoteSpendData?.isValid() == true)
                let existingHasValidDetail = (ex.remoteSpendData?.isValid() == true)
                let shouldReplace = replaceExistingSpend && (sourceKind == .remoteSpend || directHasValidDetail || (peerIsPartial && !existingHasValidDetail))
                guard shouldReplace else { continue }
                providers[spendMatchIdx] = UsageProviderSnapshot(
                    id: ex.id,
                    provider: ex.provider,
                    label: ex.label,
                    hostId: ex.hostId,
                    hostLabel: ex.hostLabel,
                    account: ex.account,
                    profileKey: ex.profileKey,
                    checkedAt: ex.checkedAt,
                    dataUpdatedAt: ex.dataUpdatedAt,
                    stale: ex.stale,
                    status: ex.status,
                    message: ex.message,
                    cliVersion: ex.cliVersion,
                    windows: ex.windows,
                    todayUsd: spend.todayUsd,
                    yesterdayUsd: spend.yesterdayUsd,
                    thirtyDaysUsd: spend.thirtyDaysUsd,
                    tokens30d: spend.tokens30d,
                    cacheSavingsUsd: spend.cacheSavingsUsd,
                    dailyTrend: spend.daily.isEmpty ? nil : spend.daily,
                    planLabel: ex.planLabel,
                    extraUsageLabel: ex.extraUsageLabel,
                    resetCreditsCount: ex.resetCreditsCount,
                    detailRows: ex.detailRows,
                    sourceKind: ex.sourceKind,
                    remoteSpendData: spend.remoteSpendData,
                    aliasIds: ex.aliasIds
                )
                continue
            }

            if let matchIdx = providers.firstIndex(where: {
                $0.hostId == hostId
                    && $0.provider == spend.provider
                    && ($0.profileKey ?? "default") == spend.profileKey
                    && $0.thirtyDaysUsd == nil
            }) {
                let ex = providers[matchIdx]
                var nextStatus = ex.status == .unavailable ? .ok : ex.status
                var nextMessage = ex.message
                if ex.provider == .claude && ex.windows.isEmpty && ex.status != .ok {
                    nextStatus = .ok
                    if let msg = nextMessage, matchesRegex(msg, pattern: #"keychain|security unlock"#) {
                        nextMessage = "Live quota unavailable (macOS Keychain locked over SSH)"
                    } else if let msg = nextMessage,
                              !msg.lowercased().hasPrefix("live quota unavailable"),
                              !msg.lowercased().hasPrefix("not signed in")
                    {
                        nextMessage = "Live quota unavailable (\(msg))"
                    } else if nextMessage == nil {
                        nextMessage = "Live quota unavailable"
                    }
                }
                providers[matchIdx] = UsageProviderSnapshot(
                    id: ex.id,
                    provider: ex.provider,
                    label: ex.label,
                    hostId: ex.hostId,
                    hostLabel: ex.hostLabel,
                    account: ex.account,
                    profileKey: ex.profileKey,
                    checkedAt: ex.checkedAt,
                    dataUpdatedAt: ex.dataUpdatedAt,
                    stale: ex.stale,
                    status: nextStatus,
                    message: nextMessage,
                    cliVersion: ex.cliVersion,
                    windows: ex.windows,
                    todayUsd: spend.todayUsd,
                    yesterdayUsd: spend.yesterdayUsd,
                    thirtyDaysUsd: spend.thirtyDaysUsd,
                    tokens30d: spend.tokens30d,
                    cacheSavingsUsd: spend.cacheSavingsUsd,
                    dailyTrend: spend.daily.isEmpty ? nil : spend.daily,
                    planLabel: ex.planLabel,
                    extraUsageLabel: ex.extraUsageLabel,
                    resetCreditsCount: ex.resetCreditsCount,
                    detailRows: ex.detailRows,
                    sourceKind: ex.sourceKind,
                    remoteSpendData: spend.remoteSpendData ?? ex.remoteSpendData,
                    aliasIds: ex.aliasIds
                )
            } else {
                let id = spend.profileKey == "default"
                    ? "\(hostId):\(spend.provider.rawValue):spend"
                    : "\(hostId):\(spend.provider.rawValue):\(spend.profileKey)"
                providers.append(UsageProviderSnapshot(
                    id: id,
                    provider: spend.provider,
                    label: spend.profileLabel.isEmpty ? spend.provider.displayName : spend.profileLabel,
                    hostId: hostId,
                    hostLabel: hostLabel,
                    profileKey: spend.profileKey,
                    checkedAt: checkedAt,
                    dataUpdatedAt: checkedAt,
                    status: .ok,
                    windows: [],
                    todayUsd: spend.todayUsd,
                    yesterdayUsd: spend.yesterdayUsd,
                    thirtyDaysUsd: spend.thirtyDaysUsd,
                    tokens30d: spend.tokens30d,
                    cacheSavingsUsd: spend.cacheSavingsUsd,
                    dailyTrend: spend.daily.isEmpty ? nil : spend.daily,
                    sourceKind: sourceKind,
                    remoteSpendData: spend.remoteSpendData
                ))
            }
        }
    }

    private static func buildProfileAliases(
        localPrefs: UsageDeckPrefs,
        hostConfig: UsageHostConfigMirrorV1?,
        hostId: String,
        hostReportedAliases: [UsageProfileAlias]
    ) -> [UsageProfileAlias] {
        var out: [UsageProfileAlias] = []
        var seen = Set<String>()
        func add(_ alias: UsageProfileAlias) {
            let key = "\(alias.provider.rawValue):\(alias.isScan ? "scan" : "extra"):\(alias.wireId):\(alias.localId)"
            if seen.insert(key).inserted { out.append(alias) }
        }
        for alias in hostReportedAliases {
            add(alias)
        }
        guard let hostConfig else { return out }
        func applies(_ id: String?) -> Bool { id == nil || id == "" || id == "*" || id == hostId }
        let localScansByPath = Dictionary(
            localPrefs.profileScanDirs.filter { applies($0.hostId) }.map { (UsageHostConfigMirrorV1.normalizedPathKey($0.provider, $0.parentDir), $0) },
            uniquingKeysWith: { first, _ in first }
        )
        for remote in hostConfig.profileScanDirs {
            let pathKey = UsageHostConfigMirrorV1.normalizedPathKey(remote.provider, remote.parentDir)
            if let local = localScansByPath[pathKey], local.id != remote.id {
                add(UsageProfileAlias(provider: remote.provider, isScan: true, wireId: remote.id, localId: local.id, localLabel: nil))
            }
        }
        let localExtrasByPath = Dictionary(
            localPrefs.extraProfiles.filter { applies($0.hostId) }.map { (UsageHostConfigMirrorV1.normalizedPathKey($0.provider, $0.configDir), $0) },
            uniquingKeysWith: { first, _ in first }
        )
        for remote in hostConfig.extraProfiles {
            let pathKey = UsageHostConfigMirrorV1.normalizedPathKey(remote.provider, remote.configDir)
            if let local = localExtrasByPath[pathKey], local.id != remote.id || local.label != remote.label {
                add(UsageProfileAlias(provider: remote.provider, isScan: false, wireId: remote.id, localId: local.id, localLabel: local.label))
            }
        }
        return out
    }

    private static func resolveAlias(
        provider: UsageProviderKind,
        profileKey: String?,
        hostId: String,
        aliases: [UsageProfileAlias]
    ) -> (canonicalProfileKey: String?, canonicalId: String?, aliasIds: [String], localLabel: String?) {
        guard let pk = profileKey, !pk.isEmpty, pk != "default" else {
            return (profileKey, nil, [], nil)
        }
        for alias in aliases where alias.provider == provider {
            if alias.isScan {
                let wirePrefix = "scan:\(alias.wireId):"
                let localPrefix = "scan:\(alias.localId):"
                if pk.hasPrefix(wirePrefix) {
                    let child = String(pk.dropFirst(wirePrefix.count))
                    let localKey = "scan:\(alias.localId):\(child)"
                    let localCardId = "\(hostId):\(provider.rawValue):\(localKey)"
                    let wireCardId = "\(hostId):\(provider.rawValue):\(pk)"
                    return (localKey, localCardId, wireCardId == localCardId ? [] : [wireCardId], nil)
                }
                if pk.hasPrefix(localPrefix) {
                    let child = String(pk.dropFirst(localPrefix.count))
                    let wireKey = "scan:\(alias.wireId):\(child)"
                    let localCardId = "\(hostId):\(provider.rawValue):\(pk)"
                    let wireCardId = "\(hostId):\(provider.rawValue):\(wireKey)"
                    return (pk, localCardId, wireCardId == localCardId ? [] : [wireCardId], nil)
                }
            } else {
                if pk == alias.wireId || pk == alias.localId {
                    let localCardId = "\(hostId):\(provider.rawValue):\(alias.localId)"
                    let wireCardId = "\(hostId):\(provider.rawValue):\(alias.wireId)"
                    return (alias.localId, localCardId, wireCardId == localCardId ? [] : [wireCardId], alias.localLabel)
                }
            }
        }
        return (profileKey, nil, [], nil)
    }

    private static func canonicalizeCard(
        _ card: UsageProviderSnapshot,
        hostId: String,
        aliases: [UsageProfileAlias]
    ) -> UsageProviderSnapshot {
        guard !aliases.isEmpty else { return card }
        let resolved = resolveAlias(provider: card.provider, profileKey: card.profileKey, hostId: hostId, aliases: aliases)
        let targetId = resolved.canonicalId ?? card.id
        let targetProfileKey = resolved.canonicalProfileKey ?? card.profileKey
        let targetLabel = (resolved.localLabel?.isEmpty == false) ? resolved.localLabel! : card.label
        var mergedAliases = card.aliasIds ?? []
        if card.id != targetId && !mergedAliases.contains(card.id) {
            mergedAliases.append(card.id)
        }
        for a in resolved.aliasIds where a != targetId && !mergedAliases.contains(a) {
            mergedAliases.append(a)
        }
        guard targetId != card.id || targetProfileKey != card.profileKey || targetLabel != card.label || mergedAliases != (card.aliasIds ?? []) else {
            return card
        }
        return UsageProviderSnapshot(
            id: targetId,
            provider: card.provider,
            label: targetLabel,
            hostId: card.hostId,
            hostLabel: card.hostLabel,
            account: card.account,
            profileKey: targetProfileKey,
            checkedAt: card.checkedAt,
            dataUpdatedAt: card.dataUpdatedAt,
            stale: card.stale,
            status: card.status,
            message: card.message,
            cliVersion: card.cliVersion,
            windows: card.windows,
            todayUsd: card.todayUsd,
            yesterdayUsd: card.yesterdayUsd,
            thirtyDaysUsd: card.thirtyDaysUsd,
            tokens30d: card.tokens30d,
            cacheSavingsUsd: card.cacheSavingsUsd,
            dailyTrend: card.dailyTrend,
            planLabel: card.planLabel,
            extraUsageLabel: card.extraUsageLabel,
            resetCreditsCount: card.resetCreditsCount,
            detailRows: card.detailRows,
            sourceKind: card.sourceKind,
            remoteSpendData: card.remoteSpendData,
            aliasIds: mergedAliases.isEmpty ? nil : mergedAliases
        )
    }

    private static func canonicalizeSpendProfile(
        _ spend: ParsedRemoteSpendProfile,
        hostId: String,
        aliases: [UsageProfileAlias]
    ) -> ParsedRemoteSpendProfile {
        guard !aliases.isEmpty else { return spend }
        let resolved = resolveAlias(provider: spend.provider, profileKey: spend.profileKey, hostId: hostId, aliases: aliases)
        guard let nextKey = resolved.canonicalProfileKey, nextKey != spend.profileKey || resolved.localLabel != nil else {
            return spend
        }
        return ParsedRemoteSpendProfile(
            provider: spend.provider,
            profileKey: nextKey,
            profileLabel: (resolved.localLabel?.isEmpty == false) ? resolved.localLabel! : spend.profileLabel,
            todayUsd: spend.todayUsd,
            yesterdayUsd: spend.yesterdayUsd,
            thirtyDaysUsd: spend.thirtyDaysUsd,
            tokens30d: spend.tokens30d,
            cacheSavingsUsd: spend.cacheSavingsUsd,
            daily: spend.daily,
            remoteSpendData: spend.remoteSpendData
        )
    }

    private static func isPeerCardQuotaFresh(
        _ card: UsageProviderSnapshot,
        peerWrittenDate: Date,
        now: Date,
        freshWindowSeconds: TimeInterval
    ) -> Bool {
        guard card.status == .ok, !card.windows.isEmpty, card.stale != true else { return false }
        let obsDate = min(peerWrittenDate, card.checkedAt)
        let age = now.timeIntervalSince(obsDate)
        return age.isFinite && age >= -60 && age <= freshWindowSeconds
    }

    private static func hasCardSpendValues(_ card: UsageProviderSnapshot) -> Bool {
        card.todayUsd != nil || card.yesterdayUsd != nil || card.thirtyDaysUsd != nil || card.tokens30d != nil
    }

    private static func selectSpendFields(
        direct: UsageProviderSnapshot,
        peer: UsageProviderSnapshot,
        directSpendIsPartial: Bool,
        peerSpendIsComplete: Bool
    ) -> (
        todayUsd: Double?,
        yesterdayUsd: Double?,
        thirtyDaysUsd: Double?,
        tokens30d: Int?,
        cacheSavingsUsd: Double?,
        dailyTrend: [UsageProviderDailyPoint]?,
        remoteSpendData: RemoteSpendData?
    ) {
        let directHasSpend = hasCardSpendValues(direct)
        let peerHasSpend = hasCardSpendValues(peer)
        let useDirect = directHasSpend && (!directSpendIsPartial || !peerHasSpend || !peerSpendIsComplete)
        let chosen = useDirect ? direct : (peerHasSpend ? peer : direct)
        return (
            todayUsd: chosen.todayUsd,
            yesterdayUsd: chosen.yesterdayUsd,
            thirtyDaysUsd: chosen.thirtyDaysUsd,
            tokens30d: chosen.tokens30d,
            cacheSavingsUsd: chosen.cacheSavingsUsd,
            dailyTrend: chosen.dailyTrend,
            remoteSpendData: chosen.remoteSpendData
        )
    }

    private static func mergeDirectQuotaIntoPeerCard(
        existing: UsageProviderSnapshot,
        direct: UsageProviderSnapshot,
        directSpendIsPartial: Bool = false,
        peerSpendIsComplete: Bool = true
    ) -> UsageProviderSnapshot {
        let nextId = existing.id.hasSuffix(":spend") ? direct.id : existing.id
        var mergedAliases = existing.aliasIds ?? []
        for a in direct.aliasIds ?? [] where a != nextId && !mergedAliases.contains(a) {
            mergedAliases.append(a)
        }
        let spend = selectSpendFields(
            direct: direct,
            peer: existing,
            directSpendIsPartial: directSpendIsPartial,
            peerSpendIsComplete: peerSpendIsComplete
        )
        return UsageProviderSnapshot(
            id: nextId,
            provider: existing.provider,
            label: existing.label,
            hostId: existing.hostId,
            hostLabel: existing.hostLabel,
            account: existing.account ?? direct.account,
            profileKey: existing.profileKey ?? direct.profileKey,
            checkedAt: direct.checkedAt,
            dataUpdatedAt: direct.dataUpdatedAt ?? direct.checkedAt,
            stale: direct.stale,
            status: .ok,
            message: direct.message,
            cliVersion: direct.cliVersion ?? existing.cliVersion,
            windows: direct.windows,
            todayUsd: spend.todayUsd,
            yesterdayUsd: spend.yesterdayUsd,
            thirtyDaysUsd: spend.thirtyDaysUsd,
            tokens30d: spend.tokens30d,
            cacheSavingsUsd: spend.cacheSavingsUsd,
            dailyTrend: spend.dailyTrend,
            planLabel: existing.planLabel ?? direct.planLabel,
            extraUsageLabel: direct.extraUsageLabel ?? existing.extraUsageLabel,
            resetCreditsCount: direct.resetCreditsCount ?? existing.resetCreditsCount,
            detailRows: (direct.detailRows?.isEmpty == false) ? direct.detailRows : existing.detailRows,
            sourceKind: direct.sourceKind,
            remoteSpendData: spend.remoteSpendData,
            aliasIds: mergedAliases.isEmpty ? nil : mergedAliases
        )
    }

    // MARK: - Parser 5: Host Probe Snapshot Assembler

    public static func assembleHostProvidersFromProbe(
        _ parsed: ParsedUsageProbe,
        hostId: String,
        hostLabel: String,
        checkedAt: Date,
        prefs localPrefs: UsageDeckPrefs,
        pricingCatalog: PricingCatalogV1? = nil
    ) -> [UsageProviderSnapshot] {
        let aliases = buildProfileAliases(
            localPrefs: localPrefs,
            hostConfig: parsed.hostConfig,
            hostId: hostId,
            hostReportedAliases: parsed.profileAliases
        )
        let prefs = parsed.hostConfig?.applying(to: localPrefs, hostId: hostId, aliases: aliases) ?? localPrefs
        let effectiveRemoteSpend: [ParsedRemoteSpendProfile] = {
            let repriced: [ParsedRemoteSpendProfile]
            if let pricingCatalog {
                repriced = parsed.remoteSpend.map { repriceRemoteSpendProfile($0, catalog: pricingCatalog, referenceDate: checkedAt) }
            } else {
                repriced = parsed.remoteSpend
            }
            return repriced.map { canonicalizeSpendProfile($0, hostId: hostId, aliases: aliases) }
        }()
        let peer: ParsedPeerHostSnapshot? = parsed.peerSnapshot.flatMap {
            parsePeerHostSnapshot(
                $0,
                targetHostId: hostId,
                targetHostName: hostLabel,
                now: checkedAt,
                refreshMinutes: prefs.autoRefreshMinutes
            )
        }

        func directQuotas() -> [UsageProviderSnapshot] {
            var providers: [UsageProviderSnapshot] = []
            let versionLine = UsageRemoteProbe.formatCLIVersionsSummary(parsed.cliVersions)
            let codexVersion = parsed.cliVersions["codex"].map { UsageRemoteProbe.compactCLIVersion(binary: "codex", rawLine: $0) }
            let claudeVersion = parsed.cliVersions["claude"].map { UsageRemoteProbe.compactCLIVersion(binary: "claude", rawLine: $0) }

            // 1. Default & extra AGY
            if prefs.isProviderEnabled(.agy) {
                if parsed.agyMode == .missing {
                    providers.append(UsageProviderSnapshot(
                        id: "\(hostId):agy",
                        provider: .agy,
                        label: "Antigravity (agy)",
                        hostId: hostId,
                        hostLabel: hostLabel,
                        profileKey: "default",
                        checkedAt: checkedAt,
                        status: .unavailable,
                        message: "agy is not installed on this host.",
                        cliVersion: versionLine,
                        windows: [],
                        sourceKind: .cli
                    ))
                } else {
                    let snap = parseAgyUsageOutput(parsed.agyOutput, hostId: hostId, hostLabel: hostLabel, checkedAt: checkedAt, cliVersion: versionLine)
                    providers.append(UsageProviderSnapshot(
                        id: snap.id,
                        provider: snap.provider,
                        label: snap.label,
                        hostId: snap.hostId,
                        hostLabel: snap.hostLabel,
                        account: snap.account,
                        profileKey: "default",
                        checkedAt: snap.checkedAt,
                        dataUpdatedAt: checkedAt,
                        status: snap.status,
                        message: snap.message,
                        cliVersion: snap.cliVersion,
                        windows: snap.windows,
                        sourceKind: .cli
                    ))
                }

                for extra in parsed.agyExtras where extra.mode != .missing {
                    let snap = parseAgyUsageOutput(extra.output, hostId: hostId, hostLabel: hostLabel, checkedAt: checkedAt, cliVersion: versionLine)
                    providers.append(UsageProviderSnapshot(
                        id: "\(hostId):agy:\(extra.profileKey)",
                        provider: .agy,
                        label: extra.label,
                        hostId: hostId,
                        hostLabel: hostLabel,
                        account: snap.account,
                        profileKey: extra.profileKey,
                        checkedAt: checkedAt,
                        dataUpdatedAt: checkedAt,
                        status: snap.status,
                        message: snap.message,
                        cliVersion: snap.cliVersion,
                        windows: snap.windows,
                        sourceKind: .cli
                    ))
                }
            }

            // 2. Codex live (`codex app-server`) preferred over newest session JSONL tails for the same profileKey
            if prefs.isProviderEnabled(.codex) {
                var liveCodexKeys = Set<String>()
                for live in parsed.codexLive where !live.output.isEmpty {
                    let id = live.profileKey == "default" ? "\(hostId):codex" : "\(hostId):codex:\(live.profileKey)"
                    if let snap = parseCodexAppServerRateLimits(
                        live.output,
                        id: id,
                        label: live.label,
                        hostId: hostId,
                        hostLabel: hostLabel,
                        profileKey: live.profileKey,
                        checkedAt: checkedAt,
                        cliVersion: codexVersion
                    ) {
                        liveCodexKeys.insert(live.profileKey)
                        providers.append(snap)
                    }
                }

                for tail in parsed.codexTails where !tail.jsonl.isEmpty {
                    if liveCodexKeys.contains(tail.profileKey) { continue }
                    guard let snap = parseCodexRateLimitsJSONL(
                        tail.jsonl,
                        hostId: hostId,
                        hostLabel: hostLabel,
                        checkedAt: checkedAt,
                        cliVersion: codexVersion
                    ) else { continue }
                    let mtimeDate = tail.mtimeEpochSec.map { Date(timeIntervalSince1970: $0) }
                    let updated = snap.dataUpdatedAt ?? mtimeDate ?? snap.checkedAt
                    let stale = (snap.stale == true)
                        || (checkedAt.timeIntervalSince(updated) > UsageQuotaConstants.staleThresholdSeconds)
                        || (mtimeDate.map { checkedAt.timeIntervalSince($0) > UsageQuotaConstants.staleThresholdSeconds } ?? false)
                    let id = tail.profileKey == "default" ? "\(hostId):codex" : "\(hostId):codex:\(tail.profileKey)"
                    providers.append(UsageProviderSnapshot(
                        id: id,
                        provider: .codex,
                        label: tail.label,
                        hostId: hostId,
                        hostLabel: hostLabel,
                        account: snap.account,
                        profileKey: tail.profileKey,
                        checkedAt: snap.checkedAt,
                        dataUpdatedAt: updated,
                        stale: stale ? true : nil,
                        status: snap.status,
                        message: snap.message,
                        cliVersion: snap.cliVersion,
                        windows: snap.windows,
                        sourceKind: .transcript
                    ))
                }
            }

            // 3. Claude headless quotas
            if prefs.isProviderEnabled(.claude) {
                for entry in parsed.claudeQuotas {
                    let id = entry.profileKey == "default" ? "\(hostId):claude" : "\(hostId):claude:\(entry.profileKey)"
                    if let snap = parseClaudeHeadlessUsage(
                        entry.output.isEmpty ? (entry.exitCode == 124 ? "Claude CLI timed out" : "No Claude CLI output") : entry.output,
                        id: id,
                        label: entry.label,
                        hostId: hostId,
                        hostLabel: hostLabel,
                        profileKey: entry.profileKey,
                        checkedAt: checkedAt,
                        cliVersion: claudeVersion
                    ) {
                        providers.append(snap)
                    }
                }
            }

            return providers
        }

        var providers: [UsageProviderSnapshot]
        if let peer, peer.isFresh {
            let freshWindowSeconds = UsageQuotaConstants.peerFreshWindowSeconds(refreshMinutes: prefs.autoRefreshMinutes)
            let peerWrittenDate = normalizeResetTime(peer.writtenAt) ?? checkedAt
            providers = peer.providers
                .filter { prefs.isProviderEnabled($0.provider) }
                .map { canonicalizeCard($0, hostId: hostId, aliases: aliases) }
            let hasDirectInputs = parsed.agyMode != .missing
                || !parsed.agyExtras.isEmpty
                || !parsed.codexLive.isEmpty
                || !parsed.codexTails.isEmpty
                || !parsed.claudeQuotas.isEmpty
            if hasDirectInputs {
                for rawCard in directQuotas() {
                    let card = canonicalizeCard(rawCard, hostId: hostId, aliases: aliases)
                    let directValid = card.status == .ok && !card.windows.isEmpty
                    let directProfile = card.profileKey ?? "default"
                    if let matchIdx = providers.firstIndex(where: {
                        $0.provider == card.provider && ($0.profileKey ?? "default") == directProfile
                    }) {
                        if directValid {
                            let existing = providers[matchIdx]
                            if existing.windows.isEmpty
                                || existing.status != .ok
                                || !isPeerCardQuotaFresh(existing, peerWrittenDate: peerWrittenDate, now: checkedAt, freshWindowSeconds: freshWindowSeconds)
                            {
                                providers[matchIdx] = mergeDirectQuotaIntoPeerCard(existing: existing, direct: card)
                            }
                        }
                    } else if directValid || directProfile != "default" {
                        providers.append(card)
                    }
                }
            }
            if let hostSpend = peer.hostSpend, !hostSpend.profiles.isEmpty {
                let peerSpendProfiles: [ParsedRemoteSpendProfile] = {
                    let base: [ParsedRemoteSpendProfile]
                    if let pricingCatalog {
                        base = hostSpend.profiles.map { repriceRemoteSpendProfile($0, catalog: pricingCatalog, referenceDate: checkedAt) }
                    } else {
                        base = hostSpend.profiles
                    }
                    return base.map { canonicalizeSpendProfile($0, hostId: hostId, aliases: aliases) }
                }()
                mergeSpendProfiles(
                    into: &providers,
                    spendProfiles: peerSpendProfiles,
                    hostId: hostId,
                    hostLabel: hostLabel,
                    checkedAt: checkedAt,
                    prefs: prefs,
                    sourceKind: .peerHost
                )
            }
            if !effectiveRemoteSpend.isEmpty {
                mergeSpendProfiles(
                    into: &providers,
                    spendProfiles: effectiveRemoteSpend,
                    hostId: hostId,
                    hostLabel: hostLabel,
                    checkedAt: checkedAt,
                    prefs: prefs,
                    sourceKind: .remoteSpend,
                    replaceExistingSpend: parsed.remoteSpendPartial == nil,
                    peerIsPartial: peer.hostSpend?.partial != nil
                )
            }
        } else {
            providers = directQuotas().map { canonicalizeCard($0, hostId: hostId, aliases: aliases) }
            // 4. Merge REMOTE_SPEND onto matching (hostId, provider, profileKey) cards or add spend-only cards
            mergeSpendProfiles(
                into: &providers,
                spendProfiles: effectiveRemoteSpend,
                hostId: hostId,
                hostLabel: hostLabel,
                checkedAt: checkedAt,
                prefs: prefs,
                sourceKind: .remoteSpend
            )

            // 4b. Stale peer snapshot fallback (< 24h): fill windows only for providers where direct SSH returned none,
            // and preserve peer identity/spend on cards where direct SSH succeeded with fresh windows.
            if let peer, peer.isUsableFallback {
                let directSpendIsPartial = parsed.remoteSpendPartial != nil
                let peerSpendIsComplete = peer.hostSpend?.partial == nil
                for rawPeerCard in peer.providers where prefs.isProviderEnabled(rawPeerCard.provider) {
                    let peerCard = canonicalizeCard(rawPeerCard, hostId: hostId, aliases: aliases)
                    let peerProfileKey = peerCard.profileKey ?? "default"
                    if let matchIdx = providers.firstIndex(where: {
                        $0.hostId == hostId
                            && $0.provider == peerCard.provider
                            && ($0.profileKey ?? "default") == peerProfileKey
                    }) {
                        let ex = providers[matchIdx]
                        if ex.windows.isEmpty && !peerCard.windows.isEmpty {
                            let spend = selectSpendFields(
                                direct: ex,
                                peer: peerCard,
                                directSpendIsPartial: directSpendIsPartial,
                                peerSpendIsComplete: peerSpendIsComplete
                            )
                            providers[matchIdx] = UsageProviderSnapshot(
                                id: ex.id,
                                provider: ex.provider,
                                label: ex.label,
                                hostId: ex.hostId,
                                hostLabel: ex.hostLabel,
                                account: ex.account ?? peerCard.account,
                                profileKey: ex.profileKey ?? peerCard.profileKey,
                                checkedAt: peerCard.checkedAt,
                                dataUpdatedAt: peerCard.dataUpdatedAt ?? peerCard.checkedAt,
                                stale: peerCard.stale,
                                status: .ok,
                                message: nil,
                                cliVersion: ex.cliVersion ?? peerCard.cliVersion,
                                windows: peerCard.windows,
                                todayUsd: spend.todayUsd,
                                yesterdayUsd: spend.yesterdayUsd,
                                thirtyDaysUsd: spend.thirtyDaysUsd,
                                tokens30d: spend.tokens30d,
                                cacheSavingsUsd: spend.cacheSavingsUsd,
                                dailyTrend: spend.dailyTrend,
                                planLabel: ex.planLabel ?? peerCard.planLabel,
                                extraUsageLabel: ex.extraUsageLabel ?? peerCard.extraUsageLabel,
                                resetCreditsCount: ex.resetCreditsCount ?? peerCard.resetCreditsCount,
                                detailRows: (ex.detailRows?.isEmpty == false) ? ex.detailRows : peerCard.detailRows,
                                sourceKind: .peerHost,
                                remoteSpendData: spend.remoteSpendData,
                                aliasIds: ex.aliasIds ?? peerCard.aliasIds
                            )
                        } else if !ex.windows.isEmpty {
                            providers[matchIdx] = mergeDirectQuotaIntoPeerCard(
                                existing: peerCard,
                                direct: ex,
                                directSpendIsPartial: directSpendIsPartial,
                                peerSpendIsComplete: peerSpendIsComplete
                            )
                        }
                    } else if !peerCard.windows.isEmpty {
                        providers.append(peerCard)
                    }
                }
            }
        }

        // 5. Optional custom commands (credential-stripped, OpenRouter excluded, smart-merged onto matching discovered cards)
        for cmd in parsed.customCommands {
            if cmd.output.isEmpty {
                if cmd.exitCode != 0 {
                    providers.append(UsageProviderSnapshot(
                        id: "\(hostId):cmd:\(cmd.id)",
                        provider: cmd.provider ?? .custom,
                        label: cmd.label,
                        hostId: hostId,
                        hostLabel: hostLabel,
                        checkedAt: checkedAt,
                        status: .error,
                        message: "Command exited with status \(cmd.exitCode ?? 1).",
                        windows: [],
                        sourceKind: .customCmd
                    ))
                }
                continue
            }
            do {
                let cmdProviders = try parseFeedJSON(cmd.output, checkedAt: checkedAt, defaultProvider: cmd.provider)
                for (idx, item) in cmdProviders.enumerated() {
                    let resolvedProvider = (item.provider == .custom && cmd.provider != nil) ? cmd.provider! : item.provider
                    if !prefs.isProviderEnabled(resolvedProvider) { continue }
                    mergeCustomCommandCard(
                        into: &providers,
                        item: item,
                        resolvedProvider: resolvedProvider,
                        hostId: hostId,
                        hostLabel: hostLabel,
                        cmdId: cmd.id,
                        index: idx
                    )
                }
            } catch {
                providers.append(UsageProviderSnapshot(
                    id: "\(hostId):cmd:\(cmd.id)",
                    provider: cmd.provider ?? .custom,
                    label: cmd.label,
                    hostId: hostId,
                    hostLabel: hostLabel,
                    checkedAt: checkedAt,
                    status: .error,
                    message: error.localizedDescription,
                    windows: [],
                    sourceKind: .customCmd
                ))
            }
        }

        if !aliases.isEmpty {
            providers = providers.map { canonicalizeCard($0, hostId: hostId, aliases: aliases) }
        }
        return pruneEmptyDefaultProviders(providers)
    }

    private static func normalizedCardKey(_ value: String?) -> String {
        (value ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private static func profileKeyTail(_ profileKey: String?) -> String {
        guard let profileKey else { return "" }
        if let idx = profileKey.lastIndex(of: ":") {
            return String(profileKey[profileKey.index(after: idx)...]).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
        return profileKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    public static func mergeCustomCommandCard(
        into providers: inout [UsageProviderSnapshot],
        item: UsageProviderSnapshot,
        resolvedProvider: UsageProviderKind,
        hostId: String,
        hostLabel: String,
        cmdId: String,
        index: Int
    ) {
        let itemKey = normalizedCardKey(item.profileKey)
        let itemLabel = normalizedCardKey(item.label)

        var matchIdx: Int?
        if let pk = item.profileKey, !pk.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            matchIdx = providers.firstIndex(where: { $0.hostId == hostId && $0.provider == resolvedProvider && $0.profileKey == pk })
        }
        if matchIdx == nil {
            var candidates = Set<String>()
            if !itemKey.isEmpty { candidates.insert(itemKey) }
            if !itemLabel.isEmpty { candidates.insert(itemLabel) }
            if !candidates.isEmpty {
                matchIdx = providers.firstIndex(where: { p in
                    guard p.hostId == hostId && p.provider == resolvedProvider else { return false }
                    let pk = normalizedCardKey(p.profileKey)
                    let tail = profileKeyTail(p.profileKey)
                    let lbl = normalizedCardKey(p.label)
                    return (!pk.isEmpty && candidates.contains(pk))
                        || (!tail.isEmpty && candidates.contains(tail))
                        || (!lbl.isEmpty && candidates.contains(lbl))
                })
            }
        }

        if let matchIdx {
            let existing = providers[matchIdx]
            let mergedWindows = item.windows.isEmpty ? existing.windows : item.windows
            let mergedDetailRows = (item.detailRows?.isEmpty == false) ? item.detailRows : existing.detailRows
            let nextStatus: UsageProviderStatus = !item.windows.isEmpty ? .ok : (item.status == .ok ? .ok : existing.status)
            let nextMessage = item.message ?? (item.windows.isEmpty ? existing.message : nil)
            let keepsExistingSpend = existing.todayUsd != nil
                || existing.yesterdayUsd != nil
                || existing.thirtyDaysUsd != nil
                || existing.tokens30d != nil
            let mergedRemoteSpendData = keepsExistingSpend
                ? (existing.remoteSpendData ?? item.remoteSpendData)
                : (item.remoteSpendData ?? existing.remoteSpendData)
            providers[matchIdx] = UsageProviderSnapshot(
                id: existing.id,
                provider: resolvedProvider,
                label: existing.label,
                hostId: existing.hostId ?? hostId,
                hostLabel: existing.hostLabel ?? hostLabel,
                account: item.account ?? existing.account,
                profileKey: existing.profileKey ?? item.profileKey,
                checkedAt: item.checkedAt,
                dataUpdatedAt: item.dataUpdatedAt ?? existing.dataUpdatedAt,
                stale: item.stale,
                status: nextStatus,
                message: nextMessage,
                cliVersion: existing.cliVersion ?? item.cliVersion,
                windows: mergedWindows,
                todayUsd: existing.todayUsd ?? item.todayUsd,
                yesterdayUsd: existing.yesterdayUsd ?? item.yesterdayUsd,
                thirtyDaysUsd: existing.thirtyDaysUsd ?? item.thirtyDaysUsd,
                tokens30d: existing.tokens30d ?? item.tokens30d,
                cacheSavingsUsd: existing.cacheSavingsUsd ?? item.cacheSavingsUsd,
                dailyTrend: existing.dailyTrend ?? item.dailyTrend,
                planLabel: item.planLabel ?? existing.planLabel,
                extraUsageLabel: item.extraUsageLabel ?? existing.extraUsageLabel,
                resetCreditsCount: item.resetCreditsCount ?? existing.resetCreditsCount,
                detailRows: mergedDetailRows,
                sourceKind: existing.sourceKind ?? .customCmd,
                remoteSpendData: mergedRemoteSpendData,
                aliasIds: existing.aliasIds
            )
            return
        }

        providers.append(UsageProviderSnapshot(
            id: "\(hostId):cmd:\(cmdId):\(index)",
            provider: resolvedProvider,
            label: item.label,
            hostId: hostId,
            hostLabel: hostLabel,
            account: item.account,
            profileKey: item.profileKey,
            checkedAt: item.checkedAt,
            dataUpdatedAt: item.dataUpdatedAt,
            stale: item.stale,
            status: item.status,
            message: item.message,
            cliVersion: item.cliVersion,
            windows: item.windows,
            todayUsd: item.todayUsd,
            yesterdayUsd: item.yesterdayUsd,
            thirtyDaysUsd: item.thirtyDaysUsd,
            tokens30d: item.tokens30d,
            cacheSavingsUsd: item.cacheSavingsUsd,
            dailyTrend: item.dailyTrend,
            planLabel: item.planLabel,
            extraUsageLabel: item.extraUsageLabel,
            resetCreditsCount: item.resetCreditsCount,
            detailRows: item.detailRows,
            sourceKind: .customCmd,
            remoteSpendData: item.remoteSpendData
        ))
    }

    public static func pruneEmptyDefaultProviders(_ providers: [UsageProviderSnapshot]) -> [UsageProviderSnapshot] {
        var activeNonDefault = Set<String>()
        var hasAnyActiveProvider = false
        for p in providers {
            let hasData = !p.windows.isEmpty
                || (p.todayUsd ?? 0) > 0
                || (p.thirtyDaysUsd ?? 0) > 0
                || (p.detailRows?.isEmpty == false)
            if hasData { hasAnyActiveProvider = true }
            let pk = p.profileKey ?? "default"
            if pk == "default" { continue }
            if hasData {
                activeNonDefault.insert("\(p.hostId ?? "")::\(p.provider.rawValue)")
            }
        }
        guard !activeNonDefault.isEmpty || hasAnyActiveProvider else { return providers }
        return providers.filter { p in
            if p.sourceKind == .customCmd { return true }
            let pk = p.profileKey ?? "default"
            if pk != "default" { return true }
            let isEmpty = p.windows.isEmpty
                && (p.todayUsd ?? 0) == 0
                && (p.thirtyDaysUsd ?? 0) == 0
                && (p.detailRows?.isEmpty != false)
            if !isEmpty || (p.provider == .claude && (p.account != nil || p.planLabel != nil)) { return true }
            if activeNonDefault.contains("\(p.hostId ?? "")::\(p.provider.rawValue)") { return false }
            if hasAnyActiveProvider,
               p.hostId == "this-mac",
               p.provider == .claude,
               p.status == .unavailable,
               p.message == "Not signed in to Claude on this host."
            {
                return false
            }
            return true
        }
    }

    public static func resolveDetailRows(for provider: UsageProviderSnapshot) -> [UsageDetailRow] {
        var rows = provider.detailRows ?? []
        let hasCreditsOrExtra = rows.contains { row in
            let l = row.label.lowercased()
            return l.contains("extra") || (l.contains("credit") && !l.contains("reset"))
        }
        if let rawExtra = provider.extraUsageLabel?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawExtra.isEmpty,
           !hasCreditsOrExtra
        {
            let lower = rawExtra.lowercased()
            if lower.hasPrefix("credits:") {
                let val = String(rawExtra.dropFirst("credits:".count)).trimmingCharacters(in: .whitespaces)
                rows.append(UsageDetailRow(label: "Credits", value: val))
            } else if lower.hasPrefix("extra usage:") {
                let val = String(rawExtra.dropFirst("extra usage:".count)).trimmingCharacters(in: .whitespaces)
                rows.append(UsageDetailRow(label: "Extra Usage", value: val))
            } else {
                rows.append(UsageDetailRow(label: "Extra Usage", value: rawExtra))
            }
        }
        let hasResetRow = rows.contains { $0.label.lowercased().contains("reset") }
        if let resets = provider.resetCreditsCount, !hasResetRow {
            rows.append(UsageDetailRow(label: "Reset credits", value: "\(resets) available"))
        }
        return rows
    }

    public static func isPositiveDetailRow(_ row: UsageDetailRow) -> Bool {
        let label = row.label.lowercased()
        let value = row.value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if value.isEmpty || value == "disabled" || value.hasPrefix("0 ") { return false }
        let leadingPositiveNumber: () -> Bool = {
            guard let regex = try? NSRegularExpression(pattern: #"^(\d+(?:,\d+)*(?:\.\d+)?)"#),
                  let match = regex.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)),
                  let range = Range(match.range(at: 1), in: value)
            else { return false }
            let cleaned = String(value[range]).replacingOccurrences(of: ",", with: "")
            return (Double(cleaned) ?? 0) > 0
        }
        if label.contains("reset") {
            return leadingPositiveNumber()
        }
        if label.contains("credit") {
            if value == "unlimited" { return true }
            return leadingPositiveNumber()
        }
        return false
    }

    // MARK: - Parser 6: Optional HTTP JSON v1 / Custom / Top-Level Limits Feed

    public static func validateFeedURL(_ raw: String?) -> UsageFeedURLValidation {
        guard let raw else { return .valid(nil) }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return .valid(nil) }
        if trimmed.count > UsageQuotaConstants.maxFeedURLLength {
            return .invalid("Feed URL must be at most \(UsageQuotaConstants.maxFeedURLLength) characters.")
        }
        if trimmed.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) {
            return .invalid("Feed URL contains invalid control characters.")
        }
        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              let url = components.url
        else {
            return .invalid("Enter a valid http:// or https:// URL.")
        }
        guard scheme == "http" || scheme == "https" else {
            return .invalid("Only http:// and https:// URLs are allowed.")
        }
        if (components.user != nil && !(components.user?.isEmpty ?? true))
            || (components.password != nil && !(components.password?.isEmpty ?? true))
        {
            return .invalid("Feed URL must not contain embedded credentials.")
        }
        guard let host = components.host, !host.isEmpty else {
            return .invalid("Feed URL must include a host.")
        }
        return .valid(url)
    }

    public static func parseFeedJSON(
        _ raw: String,
        checkedAt: Date = Date(),
        defaultProvider: UsageProviderKind? = nil
    ) throws -> [UsageProviderSnapshot] {
        guard let data = raw.data(using: .utf8),
              let parsed = try? JSONSerialization.jsonObject(with: data)
        else {
            throw UsageFeedError("Quota feed did not return valid JSON.")
        }
        let sanitized = stripCredentialKeys(parsed)
        guard let root = sanitized as? [String: Any] else {
            throw UsageFeedError("Quota feed root must be a JSON object.")
        }
        if let version = root["version"] {
            if let num = asFiniteDouble(version), num == 1 {
                // Supported v1
            } else {
                throw UsageFeedError("Unsupported quota feed version: \(version).")
            }
        }

        let rootCheckedAt = normalizeResetTime(root["checkedAt"] ?? root["checked_at"] ?? root["generatedAt"] ?? root["updated_at"]) ?? checkedAt
        let rootDefaultProvRaw = nonEmptyString(root["provider"]) ?? nonEmptyString(root["kind"])
        let resolvedRootProvider: UsageProviderKind? = rootDefaultProvRaw.map { normalizeProviderKind($0) } ?? defaultProvider

        if let cardsRaw = root["cards"] as? [Any] {
            return parseUsageDeckCards(cardsRaw, rootCheckedAt: rootCheckedAt)
        }

        if let accountsMap = root["accounts"] as? [String: Any] {
            var out: [UsageProviderSnapshot] = []
            for key in accountsMap.keys.sorted() {
                guard let entry = accountsMap[key] as? [String: Any] else { continue }
                if let snap = parseAccountMapEntry(
                    key: key,
                    entry: entry,
                    rootCheckedAt: rootCheckedAt,
                    defaultProvider: resolvedRootProvider
                ) {
                    out.append(snap)
                }
            }
            return out
        }

        if let accountsArr = root["accounts"] as? [Any] {
            var out: [UsageProviderSnapshot] = []
            for (idx, item) in accountsArr.enumerated() {
                guard let entry = item as? [String: Any] else { continue }
                let key = nonEmptyString(entry["profileKey"])
                    ?? nonEmptyString(entry["profile_key"])
                    ?? nonEmptyString(entry["key"])
                    ?? nonEmptyString(entry["id"])
                    ?? nonEmptyString(entry["label"])
                    ?? nonEmptyString(entry["name"])
                    ?? "account-\(idx)"
                if let snap = parseAccountMapEntry(
                    key: key,
                    entry: entry,
                    rootCheckedAt: rootCheckedAt,
                    defaultProvider: resolvedRootProvider
                ) {
                    out.append(snap)
                }
            }
            return out
        }

        if let providersRaw = root["providers"] as? [Any] {
            var out: [UsageProviderSnapshot] = []
            for (idx, item) in providersRaw.enumerated() {
                guard let entry = item as? [String: Any] else { continue }
                let rawProv = (nonEmptyString(entry["provider"]) ?? nonEmptyString(entry["kind"]) ?? "").lowercased()
                if rawProv == "openrouter" { continue }

                let rawWindows = (entry["windows"] as? [Any]) ?? (entry["limits"] as? [Any]) ?? []
                let provider = normalizeProviderKind(entry["provider"] ?? entry["kind"] ?? entry["id"])
                let label = nonEmptyString(entry["label"]) ?? nonEmptyString(entry["name"]) ?? (provider == .custom ? "Feed \(idx + 1)" : provider.rawValue)
                let id = nonEmptyString(entry["id"]) ?? "feed:\(slugPart(label)):\(idx)"
                var windows: [UsageQuotaWindow] = []
                for (wIdx, wItem) in rawWindows.enumerated() {
                    if let parsedWin = parseFeedWindow(wItem, prefix: id, index: wIdx, now: rootCheckedAt) {
                        windows.append(parsedWin)
                    }
                }
                let hostId = nonEmptyString(entry["hostId"]) ?? nonEmptyString(entry["host_id"]) ?? "custom-feed"
                let hostLabel = nonEmptyString(entry["hostLabel"]) ?? nonEmptyString(entry["host_label"]) ?? "Custom Feed"
                let entryCheckedAt = normalizeResetTime(entry["checkedAt"] ?? entry["checked_at"]) ?? rootCheckedAt
                let tokens30 = asFiniteDouble(entry["tokens30d"] ?? entry["tokens_30d"]).map { Int($0.rounded()) }
                let resetCredits = asFiniteDouble(entry["resetCreditsCount"] ?? entry["reset_credits_count"]).map { max(0, Int($0.rounded())) }
                let stale = (entry["stale"] as? Bool) == true ? true : nil

                out.append(UsageProviderSnapshot(
                    id: id,
                    provider: provider,
                    label: label,
                    hostId: hostId,
                    hostLabel: hostLabel,
                    account: nonEmptyString(entry["account"]),
                    checkedAt: entryCheckedAt,
                    dataUpdatedAt: entryCheckedAt,
                    stale: stale,
                    status: normalizeStatus(entry["status"], windowCount: windows.count),
                    message: nonEmptyString(entry["message"]),
                    cliVersion: nonEmptyString(entry["cliVersion"]) ?? nonEmptyString(entry["cli_version"]),
                    windows: windows,
                    todayUsd: asFiniteDouble(entry["todayUsd"] ?? entry["today_usd"]),
                    yesterdayUsd: asFiniteDouble(entry["yesterdayUsd"] ?? entry["yesterday_usd"]),
                    thirtyDaysUsd: asFiniteDouble(entry["thirtyDaysUsd"] ?? entry["thirty_days_usd"]),
                    tokens30d: tokens30,
                    planLabel: nonEmptyString(entry["planLabel"]) ?? nonEmptyString(entry["plan_label"]) ?? nonEmptyString(entry["plan"]),
                    extraUsageLabel: nonEmptyString(entry["extraUsageLabel"]) ?? nonEmptyString(entry["extra_usage_label"]),
                    resetCreditsCount: resetCredits,
                    sourceKind: .feed
                ))
            }
            return out
        }

        if let topWindowsRaw = (root["windows"] as? [Any]) ?? (root["limits"] as? [Any]) {
            let rawProv = (nonEmptyString(root["provider"]) ?? nonEmptyString(root["kind"]) ?? "").lowercased()
            if rawProv == "openrouter" { return [] }
            let provider = normalizeProviderKind(root["provider"] ?? root["kind"])
            let label = nonEmptyString(root["label"]) ?? nonEmptyString(root["name"]) ?? "Custom Quota Feed"
            let id = nonEmptyString(root["id"]) ?? "feed:custom"
            var windows: [UsageQuotaWindow] = []
            for (wIdx, wItem) in topWindowsRaw.enumerated() {
                if let parsedWin = parseFeedWindow(wItem, prefix: id, index: wIdx, now: rootCheckedAt) {
                    windows.append(parsedWin)
                }
            }
            return [
                UsageProviderSnapshot(
                    id: id,
                    provider: provider,
                    label: label,
                    hostId: nonEmptyString(root["hostId"]) ?? nonEmptyString(root["host_id"]) ?? "custom-feed",
                    hostLabel: nonEmptyString(root["hostLabel"]) ?? nonEmptyString(root["host_label"]) ?? "Custom Feed",
                    account: nonEmptyString(root["account"]),
                    checkedAt: rootCheckedAt,
                    dataUpdatedAt: rootCheckedAt,
                    status: normalizeStatus(root["status"], windowCount: windows.count),
                    message: nonEmptyString(root["message"]),
                    cliVersion: nonEmptyString(root["cliVersion"]) ?? nonEmptyString(root["cli_version"]),
                    windows: windows,
                    sourceKind: .feed
                ),
            ]
        }

        // Top-level keyed multi-account map (e.g. { "seat-a": { five_hour, weekly, ... }, "seat-b": { ... }, "lanes": { ... } })
        var topLevelAccounts: [(String, [String: Any])] = []
        for key in root.keys.sorted() {
            if let entry = root[key] as? [String: Any], isTopLevelAccountEntry(key: key, entry: entry) {
                topLevelAccounts.append((key, entry))
            }
        }
        if !topLevelAccounts.isEmpty {
            var out: [UsageProviderSnapshot] = []
            for (accountKey, entry) in topLevelAccounts {
                if let snap = parseAccountMapEntry(
                    key: accountKey,
                    entry: entry,
                    rootCheckedAt: rootCheckedAt,
                    defaultProvider: resolvedRootProvider
                ) {
                    out.append(snap)
                }
            }
            if !out.isEmpty { return out }
        }

        throw UsageFeedError("Quota feed JSON must contain a cards, accounts, providers, windows, or limits field.")
    }

    private static let topLevelMapMetadataKeys: Set<String> = [
        "lanes", "meta", "summary", "version", "schemaversion", "updatedat", "checkedat", "generatedat",
    ]

    private static let accountMapIndicatorKeys: [String] = [
        "five_hour", "fiveHour", "seven_day", "sevenDay", "weekly", "windows", "limits",
        "rate_limits", "rateLimits", "read_at", "readAt", "expired",
        "remainingPercent", "usedPercent", "remaining_percent", "used_percent",
    ]

    private static func isTopLevelAccountEntry(key: String, entry: [String: Any]) -> Bool {
        if topLevelMapMetadataKeys.contains(key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) {
            return false
        }
        return accountMapIndicatorKeys.contains { entry[$0] != nil }
    }

    private static func parseAccountMapBucket(
        _ raw: Any?,
        id: String,
        label: String,
        windowKind: UsageWindowKind,
        windowMinutes: Double?,
        now: Date,
        fallbackResetRaw: Any? = nil
    ) -> UsageQuotaWindow? {
        if let directUsed = asFiniteDouble(raw) {
            let used = clampPercent(directUsed)
            return UsageQuotaWindow(
                id: id,
                label: label,
                windowKind: windowKind,
                remainingPercent: clampPercent(100 - used),
                usedPercent: used,
                resetsAt: normalizeResetTime(fallbackResetRaw),
                windowMinutes: windowMinutes
            )
        }
        guard let rec = raw as? [String: Any] else { return nil }
        guard let pct = extractPercentages(rec, utilizationIsPercent: true) else { return nil }
        let resetsAt = normalizeResetTime(
            rec["resetsAt"]
                ?? rec["resets_at"]
                ?? rec["reset_at"]
                ?? rec["resetAt"]
                ?? rec["resetTime"]
                ?? rec["reset_time"]
                ?? fallbackResetRaw
        )
        let winMins = asFiniteDouble(rec["windowMinutes"] ?? rec["window_minutes"]) ?? windowMinutes
        var paceStatus = nonEmptyString(rec["paceStatus"]).flatMap { UsageWindowPaceStatus(rawValue: $0) }
        var paceLabel = nonEmptyString(rec["paceLabel"]) ?? nonEmptyString(rec["pace_label"])
        if paceStatus == nil {
            if let runsOut = normalizeResetTime(rec["runsOutAt"] ?? rec["runs_out_at"]) {
                let runway = runsOut.timeIntervalSince(now)
                if runway > 0 {
                    paceStatus = .capBeforeReset
                    paceLabel = "Limit in \(formatCompactDuration(seconds: runway))"
                }
            } else if let projectedLeft = asFiniteDouble(rec["projectedLeftAtReset"] ?? rec["projected_left_at_reset"]) {
                paceStatus = .resetBeforeCap
                paceLabel = "~\(Int(clampPercent(projectedLeft).rounded()))% left at reset"
            }
        }
        return UsageQuotaWindow(
            id: nonEmptyString(rec["id"]) ?? id,
            label: nonEmptyString(rec["label"]) ?? nonEmptyString(rec["name"]) ?? label,
            group: nonEmptyString(rec["group"]),
            windowKind: windowKind,
            remainingPercent: pct.remaining,
            usedPercent: pct.used,
            resetsAt: resetsAt,
            windowMinutes: winMins,
            paceStatus: paceStatus,
            paceLabel: paceLabel
        )
    }

    private static func parseAccountMapEntry(
        key: String,
        entry: [String: Any],
        rootCheckedAt: Date,
        defaultProvider: UsageProviderKind?
    ) -> UsageProviderSnapshot? {
        let rawProv = (nonEmptyString(entry["provider"]) ?? nonEmptyString(entry["kind"]) ?? "").lowercased()
        if rawProv == "openrouter" { return nil }
        let hasClaudeShape = entry["five_hour"] != nil
            || entry["fiveHour"] != nil
            || entry["seven_day"] != nil
            || entry["sevenDay"] != nil
        let provider: UsageProviderKind
        if !rawProv.isEmpty {
            provider = normalizeProviderKind(rawProv)
        } else if let defaultProvider, defaultProvider != .custom {
            provider = defaultProvider
        } else if hasClaudeShape {
            provider = .claude
        } else {
            let inferred = normalizeProviderKind(key)
            provider = inferred != .custom ? inferred : .custom
        }

        let profileKey = nonEmptyString(entry["profileKey"]) ?? nonEmptyString(entry["profile_key"]) ?? key
        let label = nonEmptyString(entry["label"]) ?? nonEmptyString(entry["name"]) ?? nonEmptyString(entry["title"]) ?? key
        let id = nonEmptyString(entry["id"]) ?? "feed:\(provider.rawValue):\(slugPart(key))"

        let src = (entry["rate_limits"] as? [String: Any])
            ?? (entry["rateLimits"] as? [String: Any])
            ?? entry

        var windows: [UsageQuotaWindow] = []
        let fiveHourReset = src["five_hour_resets_at"]
            ?? src["fiveHourResetsAt"]
            ?? entry["five_hour_resets_at"]
            ?? entry["fiveHourResetsAt"]
            ?? src["resets_at"]
            ?? src["resetsAt"]
            ?? entry["resets_at"]
            ?? entry["resetsAt"]

        if let fhRaw = src["five_hour"] ?? src["fiveHour"] ?? entry["five_hour"] ?? entry["fiveHour"] ?? entry["session"] {
            if let win = parseAccountMapBucket(
                fhRaw,
                id: "\(slugPart(key))-5h",
                label: "Session",
                windowKind: .fiveHour,
                windowMinutes: 300,
                now: rootCheckedAt,
                fallbackResetRaw: fiveHourReset
            ) {
                windows.append(win)
            }
        }

        let weeklyFallbackReset = src["seven_day_resets_at"]
            ?? src["sevenDayResetsAt"]
            ?? src["weekly_resets_at"]
            ?? entry["seven_day_resets_at"]
            ?? entry["sevenDayResetsAt"]
            ?? entry["weekly_resets_at"]
            ?? src["resets_at"]
            ?? src["resetsAt"]
            ?? entry["resets_at"]
            ?? entry["resetsAt"]

        if let wkRaw = src["seven_day"] ?? src["sevenDay"] ?? src["weekly"] ?? entry["seven_day"] ?? entry["sevenDay"] ?? entry["weekly"] {
            if let wkObj = wkRaw as? [String: Any] {
                if let directWin = parseAccountMapBucket(
                    wkObj,
                    id: "\(slugPart(key))-weekly",
                    label: "Weekly",
                    windowKind: .weekly,
                    windowMinutes: 10_080,
                    now: rootCheckedAt,
                    fallbackResetRaw: weeklyFallbackReset
                ) {
                    windows.append(directWin)
                } else {
                    if let allRaw = wkObj["all"] {
                        if let allWin = parseAccountMapBucket(
                            allRaw,
                            id: "\(slugPart(key))-weekly-all",
                            label: "Weekly",
                            windowKind: .weekly,
                            windowMinutes: 10_080,
                            now: rootCheckedAt,
                            fallbackResetRaw: weeklyFallbackReset
                        ) {
                            windows.append(allWin)
                        }
                    }
                    let ignoredWeeklyKeys: Set<String> = [
                        "resets_at", "resetsat", "reset_at", "resetat",
                        "updated_at", "updatedat", "read_at", "readat",
                    ]
                    for scopeKey in wkObj.keys.sorted() where scopeKey != "all" {
                        if ignoredWeeklyKeys.contains(scopeKey.lowercased()) { continue }
                        if let scopeRec = wkObj[scopeKey] as? [String: Any] {
                            let displayName = nonEmptyString(scopeRec["display_name"] ?? scopeRec["displayName"] ?? scopeRec["scope"]) ?? scopeKey
                            let nice = matchesRegex(displayName, pattern: #"weekly|week"#)
                                ? displayName
                                : (displayName.first.map { "\(String($0).uppercased())\(displayName.dropFirst()) weekly" } ?? "Weekly")
                            let kind = normalizeWindowKind(scopeRec["kind"] ?? scopeRec["windowKind"], label: nice)
                            let resolvedKind: UsageWindowKind = kind == .other ? .weekly : kind
                            if let scWin = parseAccountMapBucket(
                                scopeRec,
                                id: "\(slugPart(key))-weekly-\(slugPart(scopeKey))",
                                label: nice,
                                windowKind: resolvedKind,
                                windowMinutes: resolvedKind == .fiveHour ? 300 : 10_080,
                                now: rootCheckedAt,
                                fallbackResetRaw: weeklyFallbackReset
                            ) {
                                windows.append(scWin)
                            }
                        } else if asFiniteDouble(wkObj[scopeKey]) != nil {
                            let nice = matchesRegex(scopeKey, pattern: #"weekly|week"#)
                                ? scopeKey
                                : (scopeKey.first.map { "\(String($0).uppercased())\(scopeKey.dropFirst()) weekly" } ?? "Weekly")
                            if let scWin = parseAccountMapBucket(
                                wkObj[scopeKey],
                                id: "\(slugPart(key))-weekly-\(slugPart(scopeKey))",
                                label: nice,
                                windowKind: .weekly,
                                windowMinutes: 10_080,
                                now: rootCheckedAt,
                                fallbackResetRaw: weeklyFallbackReset
                            ) {
                                windows.append(scWin)
                            }
                        }
                    }
                }
            } else if let directWin = parseAccountMapBucket(
                wkRaw,
                id: "\(slugPart(key))-weekly",
                label: "Weekly",
                windowKind: .weekly,
                windowMinutes: 10_080,
                now: rootCheckedAt,
                fallbackResetRaw: weeklyFallbackReset
            ) {
                windows.append(directWin)
            }
        }

        for k in src.keys.sorted() where k.hasPrefix("seven_day_") {
            if let win = parseAccountMapBucket(src[k], id: "\(slugPart(key))-\(slugPart(k))", label: claudeWeeklyLabelFromKey(k), windowKind: .weekly, windowMinutes: 10_080, now: rootCheckedAt) {
                windows.append(win)
            }
        }

        if let rawWindows = (src["windows"] as? [Any])
            ?? (src["limits"] as? [Any])
            ?? (entry["windows"] as? [Any])
            ?? (entry["limits"] as? [Any])
        {
            for (wIdx, wItem) in rawWindows.enumerated() {
                if let parsedWin = parseFeedWindow(wItem, prefix: id, index: wIdx, now: rootCheckedAt) {
                    windows.append(parsedWin)
                }
            }
        }

        if windows.isEmpty, let directPct = extractPercentages(entry, utilizationIsPercent: true) {
            windows.append(UsageQuotaWindow(
                id: "\(slugPart(key))-quota",
                label: "Quota",
                windowKind: .other,
                remainingPercent: directPct.remaining,
                usedPercent: directPct.used,
                resetsAt: normalizeResetTime(entry["resets_at"] ?? entry["resetsAt"])
            ))
        }

        // Deterministic ordering: Session (5h) first, Weekly (all) second, model-scoped weeklies alphabetically after Weekly.
        func windowOrderRank(_ win: UsageQuotaWindow) -> Int {
            if win.windowKind == .fiveHour { return 0 }
            if win.windowKind == .weekly {
                return win.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "weekly" ? 1 : 2
            }
            return 3
        }
        windows = windows
            .enumerated()
            .sorted { lhs, rhs in
                let r1 = windowOrderRank(lhs.element)
                let r2 = windowOrderRank(rhs.element)
                if r1 != r2 { return r1 < r2 }
                if r1 == 2 {
                    let l1 = lhs.element.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    let l2 = rhs.element.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if l1 != l2 { return l1 < l2 }
                }
                return lhs.offset < rhs.offset
            }
            .map(\.element)

        var detailRows: [UsageDetailRow] = []
        var extraUsageLabel = nonEmptyString(entry["extraUsageLabel"]) ?? nonEmptyString(entry["extra_usage_label"])
        if extraUsageLabel == nil,
           let extra = (entry["extra_usage"] ?? entry["extraUsage"] ?? src["extra_usage"] ?? src["extraUsage"]) as? [String: Any]
        {
            let usedCredits = asFiniteDouble(extra["used_credits"] ?? extra["usedCredits"])
            let limitCredits = asFiniteDouble(extra["monthly_limit"] ?? extra["monthlyLimit"])
            let usedUsd = usedCredits.map { $0 / 100 } ?? parseMoneyAmountUsd(extra["used"] ?? extra["used_usd"] ?? extra["usedUsd"])
            let limitUsd = limitCredits.map { $0 / 100 } ?? parseMoneyAmountUsd(extra["limit"] ?? extra["limit_usd"] ?? extra["limitUsd"])
            let rawExtraUtil = asFiniteDouble(extra["utilization"])
            let textVal = nonEmptyString(extra["text"])
            let isEnabled: Bool? = (extra["is_enabled"] as? Bool)
                ?? (extra["enabled"] as? Bool)
                ?? ((usedUsd != nil || limitUsd != nil || rawExtraUtil != nil || textVal != nil) ? true : nil)
            if let isEnabled {
                if !isEnabled {
                    extraUsageLabel = "Extra Usage: Disabled"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: "Disabled"))
                } else if let textVal {
                    let lbl = nonEmptyString(extra["label"]) ?? "Extra Usage"
                    extraUsageLabel = "\(lbl): \(textVal)"
                    detailRows.append(UsageDetailRow(label: lbl, value: textVal))
                } else if let usedUsd, let limitUsd {
                    let val = "\(formatUsd(usedUsd)) / \(formatUsd(limitUsd))"
                    extraUsageLabel = "Extra Usage: \(val)"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: val))
                } else if let usedUsd {
                    let val = formatUsd(usedUsd)
                    extraUsageLabel = "Extra Usage: \(val)"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: val))
                } else if let rawExtraUtil {
                    let pct = clampPercent((rawExtraUtil > 0 && rawExtraUtil <= 1) ? rawExtraUtil * 100 : rawExtraUtil)
                    let val = "\(Int(pct.rounded()))% used"
                    extraUsageLabel = "Extra Usage: \(val)"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: val))
                } else {
                    extraUsageLabel = "Extra Usage: Enabled"
                    detailRows.append(UsageDetailRow(label: "Extra Usage", value: "Enabled"))
                }
            }
        }

        var todayUsd = asFiniteDouble(entry["todayUsd"] ?? entry["today_usd"])
        var yesterdayUsd = asFiniteDouble(entry["yesterdayUsd"] ?? entry["yesterday_usd"])
        var thirtyDaysUsd = asFiniteDouble(entry["thirtyDaysUsd"] ?? entry["thirty_days_usd"])
        var tokens30 = asFiniteDouble(entry["tokens30d"] ?? entry["tokens_30d"]).map { Int($0.rounded()) }

        if let spend = (entry["spend"] ?? src["spend"]) as? [String: Any] {
            if let t = spend["today"] as? [String: Any] { todayUsd = todayUsd ?? asFiniteDouble(t["costUSD"] ?? t["usd"]) }
            if let y = spend["yesterday"] as? [String: Any] { yesterdayUsd = yesterdayUsd ?? asFiniteDouble(y["costUSD"] ?? y["usd"]) }
            if let l30 = spend["last30"] as? [String: Any] {
                thirtyDaysUsd = thirtyDaysUsd ?? asFiniteDouble(l30["costUSD"] ?? l30["usd"])
                tokens30 = tokens30 ?? asFiniteDouble(l30["tokens"]).map { Int($0.rounded()) }
            }
            if extraUsageLabel == nil {
                let usedCents = asFiniteDouble(spend["used_cents"] ?? spend["usedCents"])
                let limitCents = asFiniteDouble(spend["limit_cents"] ?? spend["limitCents"])
                let usedUsd = usedCents.map { $0 / 100 } ?? parseMoneyAmountUsd(spend["used"] ?? spend["used_usd"] ?? spend["usedUsd"])
                let limitUsd = limitCents.map { $0 / 100 } ?? parseMoneyAmountUsd(spend["limit"] ?? spend["limit_usd"] ?? spend["limitUsd"])
                let spendEnabled: Bool? = (spend["enabled"] as? Bool)
                    ?? (spend["is_enabled"] as? Bool)
                    ?? ((usedUsd != nil || limitUsd != nil) ? true : nil)
                if let spendEnabled {
                    if !spendEnabled {
                        extraUsageLabel = "Extra Usage: Disabled"
                        detailRows.append(UsageDetailRow(label: "Extra Usage", value: "Disabled"))
                    } else if let usedUsd, let limitUsd {
                        let val = "\(formatUsd(usedUsd)) / \(formatUsd(limitUsd))"
                        extraUsageLabel = "Extra Usage: \(val)"
                        detailRows.append(UsageDetailRow(label: "Extra Usage", value: val))
                    } else if let usedUsd {
                        let val = formatUsd(usedUsd)
                        extraUsageLabel = "Extra Usage: \(val)"
                        detailRows.append(UsageDetailRow(label: "Extra Usage", value: val))
                    } else {
                        extraUsageLabel = "Extra Usage: Enabled"
                        detailRows.append(UsageDetailRow(label: "Extra Usage", value: "Enabled"))
                    }
                }
            }
        }

        var resetCredits: Int?
        let rcRaw = entry["reset_credits"]
            ?? entry["resetCredits"]
            ?? entry["resetCreditsCount"]
            ?? entry["reset_credits_count"]
            ?? src["reset_credits"]
            ?? src["resetCredits"]
        if let n = asFiniteDouble(rcRaw), n >= 0 {
            resetCredits = Int(n.rounded())
        } else if let arr = rcRaw as? [Any] {
            resetCredits = arr.count
        } else if let rcObj = rcRaw as? [String: Any],
                  let cnt = asFiniteDouble(rcObj["available_count"] ?? rcObj["availableCount"] ?? rcObj["available"] ?? rcObj["count"]),
                  cnt >= 0
        {
            resetCredits = Int(cnt.rounded())
        }
        if let count = resetCredits {
            detailRows.append(UsageDetailRow(label: "Reset credits", value: "\(count) available"))
        }

        let readAt = normalizeResetTime(entry["read_at"] ?? entry["readAt"] ?? entry["updated_at"] ?? entry["updatedAt"] ?? entry["checkedAt"] ?? entry["checked_at"] ?? entry["fetchedAt"]) ?? rootCheckedAt
        let rawState = (nonEmptyString(entry["state"]) ?? nonEmptyString(entry["status"]) ?? "").lowercased()
        let isExpired = (entry["expired"] as? Bool) == true || rawState == "expired" || rawState == "relogin"
        let isStale = (entry["stale"] as? Bool) == true
            || isExpired
            || rawState == "stale"
            || rootCheckedAt.timeIntervalSince(readAt) > UsageQuotaConstants.staleThresholdSeconds

        let explicitMessage = nonEmptyString(entry["last_error"]) ?? nonEmptyString(entry["lastError"]) ?? nonEmptyString(entry["error"]) ?? nonEmptyString(entry["message"]) ?? nonEmptyString(entry["hint"])
        let message = explicitMessage ?? (isExpired ? "Token expired -- re-auth on host" : nil)
        if isExpired && !windows.isEmpty {
            detailRows.append(UsageDetailRow(label: "Session", value: "Expired (sign in to refresh)"))
        }
        let status: UsageProviderStatus = isExpired
            ? (windows.isEmpty ? .unavailable : .ok)
            : normalizeStatus(entry["status"] ?? entry["state"], windowCount: windows.count)

        let rawPlan = nonEmptyString(entry["planLabel"])
            ?? nonEmptyString(entry["plan_label"])
            ?? nonEmptyString(entry["plan"])
            ?? nonEmptyString(entry["subscriptionType"])
            ?? nonEmptyString(entry["subscription_type"])
        let planLabel = rawPlan.map { formatPlanLabel($0) }
        let account = nonEmptyString(entry["email"]) ?? nonEmptyString(entry["account"])

        return UsageProviderSnapshot(
            id: id,
            provider: provider,
            label: label,
            hostId: nonEmptyString(entry["hostId"]) ?? nonEmptyString(entry["host_id"]) ?? "custom-feed",
            hostLabel: nonEmptyString(entry["hostLabel"]) ?? nonEmptyString(entry["host_label"]) ?? "Custom Feed",
            account: account,
            profileKey: profileKey,
            checkedAt: readAt,
            dataUpdatedAt: readAt,
            stale: isStale ? true : nil,
            status: status,
            message: message,
            cliVersion: nonEmptyString(entry["cliVersion"]) ?? nonEmptyString(entry["cli_version"]),
            windows: windows,
            todayUsd: todayUsd,
            yesterdayUsd: yesterdayUsd,
            thirtyDaysUsd: thirtyDaysUsd,
            tokens30d: tokens30,
            planLabel: planLabel,
            extraUsageLabel: extraUsageLabel,
            resetCreditsCount: resetCredits,
            detailRows: detailRows.isEmpty ? nil : detailRows,
            sourceKind: .feed
        )
    }

    private static func parseUsageDeckCards(_ cardsRaw: [Any], rootCheckedAt: Date) -> [UsageProviderSnapshot] {
        var out: [UsageProviderSnapshot] = []
        for (idx, item) in cardsRaw.enumerated() {
            guard let card = item as? [String: Any] else { continue }
            let rawProvider = (nonEmptyString(card["provider"]) ?? "").lowercased()
            if rawProvider == "openrouter" { continue }

            let provider = normalizeProviderKind(rawProvider.isEmpty ? card["key"] : rawProvider)
            let key = nonEmptyString(card["key"]) ?? "\(provider.rawValue)-\(idx)"
            let id = "feed:\(key)"
            let label = nonEmptyString(card["title"]) ?? provider.displayName
            let account = nonEmptyString(card["label"])
            let planLabel = nonEmptyString(card["plan"])
            let cardCheckedAt = normalizeResetTime(card["readAt"] ?? card["fetchedAt"]) ?? rootCheckedAt
            let rawState = (nonEmptyString(card["state"]) ?? "").lowercased()
            let stale = rawState == "stale" || rootCheckedAt.timeIntervalSince(cardCheckedAt) > UsageQuotaConstants.staleThresholdSeconds

            var windows: [UsageQuotaWindow] = []
            if let rawWindows = card["windows"] as? [Any] {
                for (wIdx, wItem) in rawWindows.enumerated() {
                    if let parsedWin = parseFeedWindow(wItem, prefix: id, index: wIdx, now: rootCheckedAt) {
                        windows.append(parsedWin)
                    }
                }
            }

            let spend = card["spend"] as? [String: Any]
            let todaySpend = spend?["today"] as? [String: Any]
            let yesterdaySpend = spend?["yesterday"] as? [String: Any]
            let last30Spend = spend?["last30"] as? [String: Any]

            let todayUsd = asFiniteDouble(todaySpend?["costUSD"])
            let yesterdayUsd = asFiniteDouble(yesterdaySpend?["costUSD"])
            let thirtyDaysUsd = asFiniteDouble(last30Spend?["costUSD"])
            let tokens30d = asFiniteDouble(last30Spend?["tokens"]).map { Int($0.rounded()) }

            let credits = card["credits"] as? [String: Any]
            let balance = card["balance"] as? [String: Any]
            let extraUsage = card["extraUsage"] as? [String: Any]
            var extraUsageLabel: String?
            var detailRows: [UsageDetailRow] = []
            if let text = nonEmptyString(credits?["text"]) {
                let l = nonEmptyString(credits?["label"]) ?? "Extra Usage"
                extraUsageLabel = "\(l): \(text)"
                detailRows.append(UsageDetailRow(label: l, value: text))
            } else if let text = nonEmptyString(balance?["text"]) {
                let l = nonEmptyString(balance?["label"]) ?? "Credits"
                extraUsageLabel = "\(l): \(text)"
                detailRows.append(UsageDetailRow(label: l, value: text))
            } else if let text = nonEmptyString(extraUsage?["text"]) {
                let l = nonEmptyString(extraUsage?["label"]) ?? "Extra Usage"
                extraUsageLabel = "\(l): \(text)"
                detailRows.append(UsageDetailRow(label: l, value: text))
            }

            let resets = card["resets"] as? [String: Any]
            let resetCreditsCount = asFiniteDouble(resets?["availableCount"]).flatMap { $0 >= 0 ? Int($0.rounded()) : nil }
            if let count = resetCreditsCount {
                detailRows.append(UsageDetailRow(label: "Rate limit resets", value: "\(count) available"))
            }

            out.append(UsageProviderSnapshot(
                id: id,
                provider: provider,
                label: label,
                hostId: "custom-feed",
                hostLabel: "Custom Feed",
                account: account,
                checkedAt: cardCheckedAt,
                dataUpdatedAt: cardCheckedAt,
                stale: stale ? true : nil,
                status: normalizeStatus(card["state"], windowCount: windows.count),
                message: nonEmptyString(card["hint"]),
                cliVersion: nil,
                windows: windows,
                todayUsd: todayUsd,
                yesterdayUsd: yesterdayUsd,
                thirtyDaysUsd: thirtyDaysUsd,
                tokens30d: tokens30d,
                planLabel: planLabel,
                extraUsageLabel: extraUsageLabel,
                resetCreditsCount: resetCreditsCount,
                detailRows: detailRows.isEmpty ? nil : detailRows,
                sourceKind: .feed
            ))
        }
        return out
    }

    // MARK: - Private helpers

    private static func extractJSONObjectCandidates(_ raw: String) -> [String] {
        let cleaned = stripANSI(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return [] }
        let scalars = Array(cleaned.unicodeScalars)
        let count = scalars.count
        var candidates: [String] = []
        var i = 0
        var attempts = 0
        while i < count && attempts < 256 {
            var start = -1
            while i < count {
                if scalars[i] == "{" {
                    start = i
                    break
                }
                i += 1
            }
            if start < 0 { break }
            attempts += 1
            var depth = 0
            var inString = false
            var escaped = false
            var end = -1
            for j in start..<count {
                let ch = scalars[j]
                if inString {
                    if escaped {
                        escaped = false
                    } else if ch == "\\" {
                        escaped = true
                    } else if ch == "\"" {
                        inString = false
                    }
                } else if ch == "\"" {
                    inString = true
                } else if ch == "{" {
                    depth += 1
                } else if ch == "}" {
                    depth -= 1
                    if depth == 0 {
                        end = j
                        break
                    }
                }
            }
            if end > start {
                let slice = String(String.UnicodeScalarView(scalars[start...end]))
                candidates.append(slice)
                let valid: Bool
                if let data = slice.data(using: .utf8),
                   (try? JSONSerialization.jsonObject(with: data)) != nil
                {
                    valid = true
                } else {
                    valid = false
                }
                i = valid ? (end + 1) : (start + 1)
            } else {
                i = start + 1
            }
        }
        return candidates
    }

    private static func nonEmptyString(_ value: Any?) -> String? {
        guard let str = value as? String else { return nil }
        let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func asFiniteDouble(_ value: Any?) -> Double? {
        if let num = value as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() { return nil }
            let d = num.doubleValue
            return d.isFinite ? d : nil
        }
        if let d = value as? Double { return d.isFinite ? d : nil }
        if let i = value as? Int { return Double(i) }
        if let s = value as? String {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, let d = Double(trimmed), d.isFinite { return d }
        }
        return nil
    }

    private static func normalizeFractionToPercent(_ fraction: Double) -> Double {
        if fraction <= 0 { return 0 }
        if fraction <= 1 { return clampPercent(fraction * 100) }
        if fraction <= 1.01 { return 100 }
        return clampPercent(fraction)
    }

    private static func extractPercentages(_ record: [String: Any], utilizationIsPercent: Bool? = nil) -> (remaining: Double, used: Double)? {
        if let remFrac = asFiniteDouble(record["remaining_fraction"] ?? record["remainingFraction"]) {
            let rem = normalizeFractionToPercent(remFrac)
            return (rem, clampPercent(100 - rem))
        }
        if let usedFrac = asFiniteDouble(record["used_fraction"] ?? record["usedFraction"]) {
            let used = normalizeFractionToPercent(usedFrac)
            return (clampPercent(100 - used), used)
        }
        let remPct = asFiniteDouble(record["remainingPercent"] ?? record["remaining_percent"] ?? record["percentLeft"] ?? record["percent_left"] ?? record["remaining"])
        let directUsedPct = asFiniteDouble(record["usedPercent"] ?? record["used_percent"] ?? record["percentUsed"] ?? record["percent_used"] ?? record["used"] ?? record["percent"])
        let rawUtil = asFiniteDouble(record["utilization"])
        let normalizedUtil: Double? = rawUtil.map { util in
            if let utilizationIsPercent {
                if utilizationIsPercent { return util }
                return (util >= 0 && util <= 1) ? util * 100 : util
            }
            return (util > 0 && util <= 1) ? util * 100 : util
        }
        let usedPct = directUsedPct ?? normalizedUtil
        if let remPct, let usedPct {
            return (clampPercent(remPct), clampPercent(usedPct))
        }
        if let remPct {
            let rem = clampPercent(remPct)
            return (rem, clampPercent(100 - rem))
        }
        if let usedPct {
            let used = clampPercent(usedPct)
            return (clampPercent(100 - used), used)
        }
        return nil
    }

    private static func parseCodexBucket(
        _ raw: Any?,
        key: String,
        fallbackKind: UsageWindowKind,
        eventDate: Date?
    ) -> UsageQuotaWindow? {
        guard let bucket = raw as? [String: Any],
              let pct = extractPercentages(bucket)
        else { return nil }
        let minutes = asFiniteDouble(bucket["window_minutes"] ?? bucket["windowMinutes"])
        let kind: UsageWindowKind
        if let minutes {
            if minutes >= 240 && minutes <= 360 {
                kind = .fiveHour
            } else if minutes >= 9_000 && minutes <= 11_520 {
                kind = .weekly
            } else {
                kind = fallbackKind
            }
        } else {
            kind = fallbackKind
        }
        let defaultLabel: String
        switch kind {
        case .fiveHour: defaultLabel = "Five Hour Limit"
        case .weekly: defaultLabel = "Weekly Limit"
        case .other: defaultLabel = key == "primary" ? "Primary Limit" : "Secondary Limit"
        }
        let label = nonEmptyString(bucket["label"]) ?? nonEmptyString(bucket["name"]) ?? defaultLabel

        var resetsAt = normalizeResetTime(bucket["resets_at"] ?? bucket["resetsAt"] ?? bucket["reset_time"] ?? bucket["resetTime"])
        if resetsAt == nil,
           let resetsIn = asFiniteDouble(bucket["resets_in_seconds"] ?? bucket["resetsInSeconds"]),
           resetsIn > 0,
           let eventDate
        {
            resetsAt = eventDate.addingTimeInterval(resetsIn)
        }

        return UsageQuotaWindow(
            id: "codex-\(key)",
            label: label,
            group: nil,
            windowKind: kind,
            remainingPercent: pct.remaining,
            usedPercent: pct.used,
            resetsAt: resetsAt,
            windowMinutes: minutes
        )
    }

    private static func parseFeedWindow(_ item: Any, prefix: String, index: Int, now: Date) -> UsageQuotaWindow? {
        guard let record = item as? [String: Any],
              let pct = extractPercentages(record)
        else { return nil }
        let label = nonEmptyString(record["label"])
            ?? nonEmptyString(record["name"])
            ?? nonEmptyString(record["title"])
            ?? "Window \(index + 1)"
        let group = nonEmptyString(record["group"])
        let windowMinutes = asFiniteDouble(record["windowMinutes"] ?? record["window_minutes"])
        var kind = normalizeWindowKind(record["windowKind"] ?? record["window_kind"] ?? record["window"] ?? record["kind"], label: label)
        if kind == .other, let windowMinutes {
            if windowMinutes >= 240 && windowMinutes <= 360 { kind = .fiveHour }
            else if windowMinutes >= 9_000 && windowMinutes <= 11_520 { kind = .weekly }
        }
        let id = nonEmptyString(record["id"]) ?? "\(prefix)-\(slugPart(label))-\(index)"
        let resetsAt = normalizeResetTime(record["resetsAt"] ?? record["resets_at"] ?? record["resetTime"] ?? record["reset_time"])

        var paceStatus = nonEmptyString(record["paceStatus"]).flatMap { UsageWindowPaceStatus(rawValue: $0) }
        var paceLabel = nonEmptyString(record["paceLabel"]) ?? nonEmptyString(record["pace_label"])
        if paceStatus == nil {
            if let runsOut = normalizeResetTime(record["runsOutAt"] ?? record["runs_out_at"]) {
                let runway = runsOut.timeIntervalSince(now)
                if runway > 0 {
                    paceStatus = .capBeforeReset
                    paceLabel = "Limit in \(formatCompactDuration(seconds: runway))"
                }
            } else if let projectedLeft = asFiniteDouble(record["projectedLeftAtReset"] ?? record["projected_left_at_reset"]) {
                paceStatus = .resetBeforeCap
                paceLabel = "~\(Int(clampPercent(projectedLeft).rounded()))% left at reset"
            }
        }

        return UsageQuotaWindow(
            id: id,
            label: label,
            group: group,
            windowKind: kind,
            remainingPercent: pct.remaining,
            usedPercent: pct.used,
            resetsAt: resetsAt,
            windowMinutes: windowMinutes,
            paceStatus: paceStatus,
            paceLabel: paceLabel
        )
    }

    private static func normalizeStatus(_ raw: Any?, windowCount: Int) -> UsageProviderStatus {
        if let str = raw as? String {
            if let parsed = UsageProviderStatus(rawValue: str) { return parsed }
            switch str.lowercased() {
            case "live", "stale", "rate_limited", "local": return .ok
            case "unconfigured", "expired", "relogin": return .unavailable
            default: break
            }
        }
        return windowCount > 0 ? .ok : .unavailable
    }

    private static func slugPart(_ text: String) -> String {
        let lower = text.lowercased()
        var out = ""
        var lastWasDash = true
        for scalar in lower.unicodeScalars {
            if (scalar.value >= 97 && scalar.value <= 122) || (scalar.value >= 48 && scalar.value <= 57) {
                out.unicodeScalars.append(scalar)
                lastWasDash = false
            } else if !lastWasDash {
                out.append("-")
                lastWasDash = true
            }
        }
        while out.hasSuffix("-") { out.removeLast() }
        return out.isEmpty ? "window" : out
    }

    private static func matchesRegex(_ text: String, pattern: String) -> Bool {
        text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func stripSuffixWord(_ text: String) -> String {
        let replaced = text.replacingOccurrences(of: #"\s+(remaining|used)$"#, with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespaces)
        return replaced.isEmpty ? text : replaced
    }
}

// MARK: - On-demand Standalone Multi-Host Usage Deck Loader (autoRefreshMinutes TTL, in-flight dedup)

public protocol UsageFeedFetching: Sendable {
    func fetchText(url: URL, timeoutSeconds: TimeInterval, maxBytes: Int) async throws -> String
}

public struct UsageHostTarget: Sendable {
    public let hostId: String
    public let hostLabel: String
    public let runner: ModelListCommandRunning
    public let codexJSONL: (@Sendable () async -> String?)?

    public init(
        hostId: String,
        hostLabel: String,
        runner: ModelListCommandRunning,
        codexJSONL: (@Sendable () async -> String?)? = nil
    ) {
        self.hostId = hostId
        self.hostLabel = hostLabel
        self.runner = runner
        self.codexJSONL = codexJSONL
    }
}

public actor UsageDeckLoader {
    private struct CacheEntry {
        let fetchedAt: Date
        let key: String
        let providers: [UsageProviderSnapshot]
        let scanProgress: UsageScanProgress?
        let checkedCatalogWhenDue: Bool
    }

    private let explicitCacheTTL: TimeInterval?
    private let probeTimeoutSeconds: Int
    private let feedTimeoutSeconds: TimeInterval
    private let feedMaxBytes: Int
    private let now: @Sendable () -> Date
    private let tokenGenerator: @Sendable () -> String
    private let dynamicCatalog: DynamicCatalogStore?

    public private(set) var syncedHostConfigs: [String: UsageHostConfigMirrorV1] = [:]
    private var hostCache: [String: CacheEntry] = [:]
    private var feedCache: CacheEntry?
    private var inFlightTask: Task<UsageDeckSnapshot, Never>?
    /// Each window's readings across loads, for its burn rate and burn chart (the app keeps it between launches).
    private var historyBook: UsageQuotaHistoryBook

    public init(
        cacheTTL: TimeInterval? = nil,
        probeTimeoutSeconds: Int = UsageQuotaConstants.probeTimeoutSeconds,
        feedTimeoutSeconds: TimeInterval = UsageQuotaConstants.feedTimeoutSeconds,
        feedMaxBytes: Int = UsageQuotaConstants.maxFeedBytes,
        now: @escaping @Sendable () -> Date = { Date() },
        tokenGenerator: @escaping @Sendable () -> String = { UsageRemoteProbe.generateToken() },
        history: UsageQuotaHistoryBook = UsageQuotaHistoryBook(),
        dynamicCatalog: DynamicCatalogStore? = nil
    ) {
        self.explicitCacheTTL = cacheTTL
        self.probeTimeoutSeconds = probeTimeoutSeconds
        self.feedTimeoutSeconds = feedTimeoutSeconds
        self.feedMaxBytes = feedMaxBytes
        self.now = now
        self.tokenGenerator = tokenGenerator
        self.historyBook = history
        self.dynamicCatalog = dynamicCatalog
    }

    /// The readings kept so far, to store between launches.
    public func history() -> UsageQuotaHistoryBook {
        historyBook
    }

    /// Readings kept from an earlier launch, merged under the ones this loader already has.
    public func restoreHistory(_ book: UsageQuotaHistoryBook) {
        guard historyBook.windows.isEmpty else { return }
        historyBook = book
    }

    public func invalidateFeedCache() {
        feedCache = nil
    }

    public func invalidateAll() {
        hostCache.removeAll()
        syncedHostConfigs.removeAll()
        feedCache = nil
    }

    public func load(
        hosts: [UsageHostTarget],
        feedURL: String?,
        fetcher: UsageFeedFetching?,
        force: Bool = false,
        prefs: UsageDeckPrefs = .default,
        autoRefreshCatalogAfterHostCheck: Bool = false
    ) async -> UsageDeckSnapshot {
        if let existing = inFlightTask {
            return await existing.value
        }

        let task = Task<UsageDeckSnapshot, Never> {
            await self.performLoad(
                hosts: hosts,
                feedURL: feedURL,
                fetcher: fetcher,
                force: force,
                prefs: prefs,
                autoRefreshCatalogAfterHostCheck: autoRefreshCatalogAfterHostCheck
            )
        }
        inFlightTask = task
        let result = await task.value
        inFlightTask = nil
        return result
    }

    private func effectiveTTL(for prefs: UsageDeckPrefs) -> TimeInterval {
        explicitCacheTTL ?? UsageQuotaParsers.cacheTTLSeconds(for: prefs)
    }

    private func performLoad(
        hosts: [UsageHostTarget],
        feedURL: String?,
        fetcher: UsageFeedFetching?,
        force: Bool,
        prefs: UsageDeckPrefs,
        autoRefreshCatalogAfterHostCheck: Bool
    ) async -> UsageDeckSnapshot {
        let checkedAt = now()
        let ttl = effectiveTTL(for: prefs)
        let activeIDs = Set(hosts.map(\.hostId))
        syncedHostConfigs = syncedHostConfigs.filter { activeIDs.contains($0.key) }
        var hostProviders: [UsageProviderSnapshot] = []
        var scanFilesDone = 0
        var scanFilesTotal = 0
        var hasPartialScan = false

        for host in hosts {
            let res = await loadHost(
                host,
                force: force,
                checkedAt: checkedAt,
                prefs: prefs,
                ttl: ttl,
                autoRefreshCatalogAfterHostCheck: autoRefreshCatalogAfterHostCheck
            )
            hostProviders.append(contentsOf: res.providers)
            if let partial = res.scanProgress {
                hasPartialScan = true
                scanFilesDone += partial.filesDone
                scanFilesTotal += partial.filesTotal
            }
        }
        // H3: Sequence automatic GitHub catalog fallback strictly AFTER SSH host probes settle
        // (paired Mac hosts with a fresh ~/.adari/catalog-cache.json skip GitHub with zero requests).
        if autoRefreshCatalogAfterHostCheck, let dynamicCatalog {
            _ = await dynamicCatalog.refreshFromGitHubIfNeeded(force: false, now: checkedAt)
        }
        let scanProgress: UsageScanProgress? = (hasPartialScan && scanFilesTotal > 0)
            ? UsageScanProgress(filesDone: scanFilesDone, filesTotal: scanFilesTotal)
            : nil

        var feedProviders: [UsageProviderSnapshot] = []
        if let feedURL, !feedURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            feedProviders = await loadFeed(rawURL: feedURL, fetcher: fetcher, force: force, checkedAt: checkedAt, ttl: ttl)
        }

        // Merge live `agy usage --json` windows onto an explicit feed's spend-only Antigravity card when present.
        var consumedHostIds: Set<String> = []
        if let liveAgy = hostProviders.first(where: { $0.provider == .agy && $0.status == .ok && !$0.windows.isEmpty }),
           let feedIdx = feedProviders.firstIndex(where: { $0.provider == .agy && $0.windows.isEmpty })
        {
            let target = feedProviders[feedIdx]
            feedProviders[feedIdx] = UsageProviderSnapshot(
                id: target.id,
                provider: target.provider,
                label: target.label,
                hostId: target.hostId,
                hostLabel: target.hostLabel,
                account: target.account ?? liveAgy.account,
                profileKey: target.profileKey,
                checkedAt: target.checkedAt,
                dataUpdatedAt: liveAgy.dataUpdatedAt ?? target.dataUpdatedAt,
                stale: target.stale,
                status: .ok,
                message: nil,
                cliVersion: liveAgy.cliVersion ?? target.cliVersion,
                windows: liveAgy.windows,
                todayUsd: target.todayUsd,
                yesterdayUsd: target.yesterdayUsd,
                thirtyDaysUsd: target.thirtyDaysUsd,
                tokens30d: target.tokens30d,
                cacheSavingsUsd: target.cacheSavingsUsd,
                dailyTrend: target.dailyTrend,
                planLabel: target.planLabel,
                extraUsageLabel: target.extraUsageLabel,
                resetCreditsCount: target.resetCreditsCount,
                detailRows: target.detailRows,
                sourceKind: target.sourceKind,
                remoteSpendData: target.remoteSpendData
            )
            consumedHostIds.insert(liveAgy.id)
        }

        // Record each live reading, then put the window's same-cycle readings on it and work out its runway for now.
        var combined: [UsageProviderSnapshot] = []
        for provider in hostProviders.filter({ !consumedHostIds.contains($0.id) }) + feedProviders {
            guard !provider.windows.isEmpty else {
                combined.append(provider)
                continue
            }
            var enriched: [UsageQuotaWindow] = []
            for win in provider.windows {
                if provider.status == .ok {
                    historyBook.record(providerId: provider.id, window: win, capturedAt: provider.checkedAt, now: checkedAt)
                }
                var points: [UsageQuotaHistoryPoint] = []
                if let aliasIds = provider.aliasIds {
                    for aliasId in aliasIds where aliasId != provider.id {
                        points.append(contentsOf: historyBook.points(providerId: aliasId, windowId: win.id))
                    }
                }
                points.append(contentsOf: historyBook.points(providerId: provider.id, windowId: win.id))
                if provider.aliasIds?.isEmpty == false {
                    points.sort { $0.capturedAt < $1.capturedAt }
                }
                enriched.append(UsageQuotaParsers.enrichWindowPace(win, history: points, now: checkedAt))
            }
            combined.append(UsageProviderSnapshot(
                id: provider.id,
                provider: provider.provider,
                label: provider.label,
                hostId: provider.hostId,
                hostLabel: provider.hostLabel,
                account: provider.account,
                profileKey: provider.profileKey,
                checkedAt: provider.checkedAt,
                dataUpdatedAt: provider.dataUpdatedAt,
                stale: provider.stale,
                status: provider.status,
                message: provider.message,
                cliVersion: provider.cliVersion,
                windows: enriched,
                todayUsd: provider.todayUsd,
                yesterdayUsd: provider.yesterdayUsd,
                thirtyDaysUsd: provider.thirtyDaysUsd,
                tokens30d: provider.tokens30d,
                cacheSavingsUsd: provider.cacheSavingsUsd,
                dailyTrend: provider.dailyTrend,
                planLabel: provider.planLabel,
                extraUsageLabel: provider.extraUsageLabel,
                resetCreditsCount: provider.resetCreditsCount,
                detailRows: provider.detailRows,
                sourceKind: provider.sourceKind,
                remoteSpendData: provider.remoteSpendData,
                aliasIds: provider.aliasIds
            ))
        }
        historyBook.prune(now: checkedAt)

        // H5: Always reprice final providers against the active pricing catalog before publishing.
        if let activePricing = await dynamicCatalog?.activePricing() {
            combined = UsageQuotaParsers.repriceProviders(combined, catalog: activePricing)
        }

        let visible = UsageQuotaParsers.filterVisibleProviders(combined, prefs: prefs)
        let apiValue = UsageQuotaParsers.buildApiValueSummary(visible, enabledProviders: prefs.enabledProviders)
        let pools = UsageQuotaParsers.buildProviderPools(
            visible,
            prefs: prefs,
            now: checkedAt,
            indexMap: UsageQuotaParsers.providerIndexMap(combined)
        )

        return UsageDeckSnapshot(
            checkedAt: checkedAt,
            providers: combined,
            apiValue: apiValue,
            pools: pools,
            scanProgress: scanProgress
        )
    }

    private func loadHost(
        _ host: UsageHostTarget,
        force: Bool,
        checkedAt: Date,
        prefs: UsageDeckPrefs,
        ttl: TimeInterval,
        autoRefreshCatalogAfterHostCheck: Bool = false
    ) async -> (providers: [UsageProviderSnapshot], scanProgress: UsageScanProgress?) {
        let hostCacheKey = [
            host.hostLabel,
            String(prefs.claudeHeadlessProbe),
            UsageProviderKind.allCases.map { "\($0.rawValue)=\(prefs.isProviderEnabled($0))" }.joined(separator: ","),
            prefs.extraProfiles.map { "\($0.id):\($0.configDir):\($0.hostId ?? "")" }.joined(separator: ";"),
            prefs.profileScanDirs.map { "\($0.id):\($0.parentDir):\($0.hostId ?? "")" }.joined(separator: ";"),
            prefs.customQuotaCommands.map { "\($0.id):\($0.command):\($0.hostId ?? "")" }.joined(separator: ";"),
        ].joined(separator: "|")

        let catalogNeedsHostOpportunity: Bool
        if autoRefreshCatalogAfterHostCheck, let dynamicCatalog {
            catalogNeedsHostOpportunity = await dynamicCatalog.needsHostOpportunityBeforeGitHub(
                hostIds: [host.hostId],
                now: checkedAt
            )
        } else {
            catalogNeedsHostOpportunity = false
        }

        if !force,
           let cached = hostCache[host.hostId],
           cached.scanProgress == nil,
           cached.key == hostCacheKey,
           checkedAt.timeIntervalSince(cached.fetchedAt) < ttl,
           (!catalogNeedsHostOpportunity || cached.checkedCatalogWhenDue)
        {
            // H5: Apply current active pricing on cache reads so Settings refreshes take effect immediately.
            if let activePricing = await dynamicCatalog?.activePricing() {
                return (UsageQuotaParsers.repriceProviders(cached.providers, catalog: activePricing), nil)
            }
            return (cached.providers, nil)
        }

        var providers: [UsageProviderSnapshot] = []
        var cliVersions: [String: String] = [:]
        var hasProbeCodexDefault = false
        var scanProgress: UsageScanProgress?

        let probeOptions = UsageProbeOptions(
            hostId: host.hostId,
            enabledProviders: prefs.enabledProviders,
            claudeHeadlessProbe: prefs.claudeHeadlessProbe,
            extraProfiles: prefs.extraProfiles,
            profileScanDirs: prefs.profileScanDirs,
            customQuotaCommands: prefs.customQuotaCommands,
            includeRemoteSpend: true,
            forceRefresh: force,
            refreshMinutes: prefs.autoRefreshMinutes
        )

        do {
            let token = tokenGenerator()
            let command = try UsageRemoteProbe.probeCommand(token: token, options: probeOptions)
            let stdout = try await host.runner.runReadOnlyCommand(
                command,
                maxOutputBytes: UsageQuotaConstants.probeMaxOutputBytes,
                budgetSeconds: probeTimeoutSeconds
            )
            if let parsed = UsageRemoteProbe.parseProbeOutput(stdout, token: token, referenceDate: checkedAt) {
                syncedHostConfigs[host.hostId] = parsed.hostConfig
                if let rawCatalogCache = parsed.catalogCache, let dynamicCatalog {
                    _ = await dynamicCatalog.ingestHostCatalogCache(
                        Data(rawCatalogCache.utf8),
                        now: checkedAt,
                        hostId: host.hostId
                    )
                }
                let activePricing = await dynamicCatalog?.activePricing()
                cliVersions = parsed.cliVersions
                let hasCompleteDirectSpend = parsed.remoteSpendPartial == nil && !parsed.remoteSpend.isEmpty
                scanProgress = parsed.remoteSpendPartial
                if scanProgress == nil,
                   !hasCompleteDirectSpend,
                   let rawPeer = parsed.peerSnapshot,
                   let peer = UsageQuotaParsers.parsePeerHostSnapshot(
                       rawPeer,
                       targetHostId: host.hostId,
                       targetHostName: host.hostLabel,
                       now: checkedAt,
                       refreshMinutes: prefs.autoRefreshMinutes
                   ),
                   peer.isFresh
                {
                    scanProgress = peer.hostSpend?.partial
                }
                let assembled = UsageQuotaParsers.assembleHostProvidersFromProbe(
                    parsed,
                    hostId: host.hostId,
                    hostLabel: host.hostLabel,
                    checkedAt: checkedAt,
                    prefs: prefs,
                    pricingCatalog: activePricing
                )
                hasProbeCodexDefault = assembled.contains(where: { $0.provider == .codex && ($0.profileKey == "default" || $0.id == "\(host.hostId):codex") })
                providers.append(contentsOf: assembled)
            } else if prefs.isProviderEnabled(.agy) {
                providers.append(UsageProviderSnapshot(
                    id: "\(host.hostId):agy",
                    provider: .agy,
                    label: "Antigravity (agy)",
                    hostId: host.hostId,
                    hostLabel: host.hostLabel,
                    profileKey: "default",
                    checkedAt: checkedAt,
                    status: .error,
                    message: "Could not read usage output from host.",
                    windows: [],
                    sourceKind: .cli
                ))
            }
        } catch {
            if prefs.isProviderEnabled(.agy) {
                providers.append(UsageProviderSnapshot(
                    id: "\(host.hostId):agy",
                    provider: .agy,
                    label: "Antigravity (agy)",
                    hostId: host.hostId,
                    hostLabel: host.hostLabel,
                    profileKey: "default",
                    checkedAt: checkedAt,
                    status: .error,
                    message: error.localizedDescription,
                    windows: [],
                    sourceKind: .cli
                ))
            }
        }

        if syncedHostConfigs[host.hostId]?.enabledProviders["codex"] != false, prefs.isProviderEnabled(.codex), !hasProbeCodexDefault, let readCodex = host.codexJSONL, let tail = await readCodex() {
            let codexVersion = cliVersions["codex"].map { UsageRemoteProbe.compactCLIVersion(binary: "codex", rawLine: $0) }
            if let codexSnap = UsageQuotaParsers.parseCodexRateLimitsJSONL(
                tail,
                hostId: host.hostId,
                hostLabel: host.hostLabel,
                checkedAt: checkedAt,
                cliVersion: codexVersion
            ) {
                providers.append(codexSnap)
            }
        }

        hostCache[host.hostId] = CacheEntry(
            fetchedAt: checkedAt,
            key: hostCacheKey,
            providers: providers,
            scanProgress: scanProgress,
            checkedCatalogWhenDue: catalogNeedsHostOpportunity
        )
        return (providers, scanProgress)
    }

    private func loadFeed(
        rawURL: String,
        fetcher: UsageFeedFetching?,
        force: Bool,
        checkedAt: Date,
        ttl: TimeInterval
    ) async -> [UsageProviderSnapshot] {
        switch UsageQuotaParsers.validateFeedURL(rawURL) {
        case .invalid(let reason):
            return [
                UsageProviderSnapshot(
                    id: "custom-feed:error",
                    provider: .custom,
                    label: "Custom Quota Feed",
                    hostId: "custom-feed",
                    hostLabel: "Custom Feed",
                    checkedAt: checkedAt,
                    status: .error,
                    message: reason,
                    windows: [],
                    sourceKind: .feed
                ),
            ]
        case .valid(nil):
            return []
        case .valid(let url?):
            let key = url.absoluteString
            if !force,
               let cached = feedCache,
               cached.key == key,
               checkedAt.timeIntervalSince(cached.fetchedAt) < ttl
            {
                return cached.providers
            }
            guard let fetcher else { return [] }
            let providers: [UsageProviderSnapshot]
            do {
                let text = try await fetcher.fetchText(url: url, timeoutSeconds: feedTimeoutSeconds, maxBytes: feedMaxBytes)
                providers = try UsageQuotaParsers.parseFeedJSON(text, checkedAt: checkedAt)
            } catch {
                providers = [
                    UsageProviderSnapshot(
                        id: "custom-feed:error",
                        provider: .custom,
                        label: "Custom Quota Feed",
                        hostId: "custom-feed",
                        hostLabel: "Custom Feed",
                        checkedAt: checkedAt,
                        status: .error,
                        message: error.localizedDescription,
                        windows: [],
                        sourceKind: .feed
                    ),
                ]
            }
            feedCache = CacheEntry(fetchedAt: checkedAt, key: key, providers: providers, scanProgress: nil, checkedCatalogWhenDue: false)
            return providers
        }
    }
}
