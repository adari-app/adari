import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { herdr, tmux } from './collectors.mjs'
import { seal, validPublicKey } from './e2ee.mjs'
import { fields, hexDigest, kinds, localIDs, uint, uuid, workspace } from './protocol.mjs'
import { withPrivateDirectory } from './storage.mjs'

const statuses = ['working', 'blocked', 'idle', 'done', 'unknown']
const retention = 7 * 86400
const limit = 4096
const defaultPollIntervalSeconds = 3
const defaultBatchDeliveryMs = 15_000
const maxRequestTimeoutMs = 110_000
const maxEventAgeSeconds = 900

function readPrivate(path, maxBytes) {
  const abs = resolve(path)
  return withPrivateDirectory(dirname(abs), (dir, uid, verifyDir) => {
    const filePath = join(dir, basename(abs))
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600 ||
          stat.size > maxBytes) throw Error('unsafe file')
      const data = JSON.parse(readFileSync(fd, 'utf8'))
      verifyDir()
      return data
    } finally {
      closeSync(fd)
    }
  })
}

export function readConfig(path) {
  const c = readPrivate(path, 65536)
  if (!fields(c, ['backend', 'routeId', 'publishToken', 'relayUrl', 'savedHostId', 'e2eePublicKey',
    'routingSecret', 'mutedWorkspaces', 'enabledCategories'], ['socketPath']) ||
    !['herdr', 'tmux'].includes(c.backend) ||
    (c.backend === 'herdr' && (typeof c.socketPath !== 'string' || !isAbsolute(c.socketPath))) ||
    (c.backend === 'tmux' && 'socketPath' in c) ||
    !uuid(c.routeId) || !uuid(c.savedHostId) || !hexDigest(c.publishToken) ||
    !hexDigest(c.routingSecret) || !validPublicKey(c.e2eePublicKey) ||
    !Array.isArray(c.mutedWorkspaces) || !c.mutedWorkspaces.every(workspace) ||
    !Array.isArray(c.enabledCategories) || !c.enabledCategories.every(k => kinds.includes(k)))
    throw Error('invalid config')
  const url = new URL(c.relayUrl)
  if (url.protocol !== 'https:' || ![url.origin, url.origin + '/'].includes(c.relayUrl))
    throw Error('invalid origin')
  c.relayUrl = url.origin
  return c
}

function stateScope(c) {
  return createHash('sha256').update(JSON.stringify([c.backend, c.socketPath, c.savedHostId, c.routeId]))
    .digest('hex')
}

function readState(path, scope) {
  try {
    const state = readPrivate(path, 2 * 1024 * 1024)
    if (state.scope !== scope) return { entries: [], lastSampleAt: undefined }
    if (!Array.isArray(state.entries) || state.entries.length > limit ||
        (state.lastSampleAt !== undefined && !uint(state.lastSampleAt))) throw Error('invalid state')
    return { entries: state.entries, lastSampleAt: state.lastSampleAt }
  } catch (error) {
    if (error.code === 'ENOENT') return { entries: [], lastSampleAt: undefined }
    throw error
  }
}

function persist(path, state) {
  const abs = resolve(path)
  withPrivateDirectory(dirname(abs), (dir, uid, verifyDir) => {
    const target = join(dir, basename(abs))
    try {
      const existing = lstatSync(target)
      if (existing.isSymbolicLink() || !existing.isFile() || existing.uid !== uid ||
          (existing.mode & 0o7777) !== 0o600) throw Error('unsafe file')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const tmp = join(dir, basename(abs) + '.' + randomUUID())
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
      constants.O_NOFOLLOW, 0o600)
    let renamed = false
    try {
      const tmpStat = fstatSync(fd)
      if (!tmpStat.isFile() || tmpStat.uid !== uid || (tmpStat.mode & 0o7777) !== 0o600)
        throw Error('unsafe file')
      writeFileSync(fd, JSON.stringify(state))
      fsyncSync(fd)
      verifyDir()
      renameSync(tmp, target)
      renamed = true
      const after = lstatSync(target)
      if (after.isSymbolicLink() || !after.isFile() || after.dev !== tmpStat.dev ||
          after.ino !== tmpStat.ino || after.uid !== uid || (after.mode & 0o7777) !== 0o600)
        throw Error('unsafe file')
      verifyDir()
    } catch (error) {
      if (!renamed) {
        try { unlinkSync(tmp) } catch { /* ignore cleanup failure */ }
      }
      throw error
    } finally {
      closeSync(fd)
    }
  })
}

// One config owns one atomic session roster. Only the immediately preceding
// sample of the same instance can cause a transition. Conflicting duplicate
// identities in a single snapshot are dropped before transition evaluation.
// No raw session or screen value is part of the persisted state.
export function ingest(entries, observations, live, now) {
  const prior = new Map()
  for (const entry of entries) {
    if (entry && uint(entry.seen) && now - entry.seen <= retention) prior.set(entry.id, entry)
  }
  const deduped = new Map()
  const conflicted = new Set()
  for (const row of observations) {
    if (!row || !localIDs(row) || !hexDigest(row.agent_instance_binding) ||
        (row.sequence !== undefined && !uint(row.sequence))) continue
    const { workspace_id, pane_id, terminal_id, agent_instance_binding, sequence, agent } = row
    const id = terminal_id + ':' + agent_instance_binding
    if (conflicted.has(id)) continue
    const status = statuses.includes(row.status) ? row.status : null
    const normalized = { id, workspace_id, pane_id, terminal_id, agent_instance_binding, sequence, agent, status }
    const existing = deduped.get(id)
    if (existing) {
      if (existing.workspace_id !== workspace_id || existing.pane_id !== pane_id ||
          existing.status !== status || existing.sequence !== sequence || existing.agent !== agent) {
        deduped.delete(id)
        conflicted.add(id)
      }
      continue
    }
    deduped.set(id, normalized)
  }
  const next = new Map()
  const events = []
  for (const row of deduped.values()) {
    const { id, workspace_id, pane_id, terminal_id, agent_instance_binding, sequence, agent, status } = row
    const previous = prior.get(id)
    if (previous?.sequence != null && sequence != null && sequence <= previous.sequence) {
      next.set(id, { ...previous, seen: now })
      continue
    }
    const current = { id, workspace_id, pane_id, status, sequence, seen: now }
    if (previous && previous.workspace_id === workspace_id && previous.pane_id === pane_id &&
        previous.status !== status) {
      let kind
      if (status === 'blocked') kind = 'needs_attention'
      else if (live && previous.status === 'working' && (status === 'idle' || status === 'done'))
        kind = 'finished_responding'
      if (kind) events.push({
        kind, agent, workspace_id, pane_id, terminal_id, emittedAt: now,
        instance_hmac: agent_instance_binding, ...(sequence === undefined ? {} : { sequence })
      })
    }
    next.set(id, current)
  }
  return { entries: Array.from(next.values()).slice(0, limit), events }
}

function enabled(config, event) {
  return config.enabledCategories.includes(event.kind) && !config.mutedWorkspaces.includes(event.workspace_id)
}

export async function publish(config, event, now, send = fetch, timeoutMs = defaultBatchDeliveryMs) {
  if (!enabled(config, event)) return
  const { agent, emittedAt, ...metadata } = event
  const emitted = emittedAt ?? now
  const route = { protocol: 'herdr', version: 1, ...metadata, saved_host_id: config.savedHostId, emitted_at: emitted }
  const e2ee = seal(agent, route, config.e2eePublicKey)
  const boundedTimeout = Math.max(1, Math.min(maxRequestTimeoutMs, Math.floor(timeoutMs)))
  const response = await send(config.relayUrl + '/v1/notify', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(boundedTimeout),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.publishToken },
    body: JSON.stringify({ routeId: config.routeId, alertKind: route.kind, herdr: route, e2ee })
  })
  await response.body?.cancel()
  if (!response.ok) throw Error('publish failed')
}

export function watcher(path, {
  collectors = { herdr, tmux },
  send = fetch,
  clock = () => Math.floor(Date.now() / 1000),
  clockMs = () => Date.now(),
  pollIntervalSeconds = defaultPollIntervalSeconds,
  maxSampleGapSeconds = Math.max(60, pollIntervalSeconds * 3),
  maxBatchDeliveryMs = defaultBatchDeliveryMs
} = {}) {
  const statePath = path + '.state'
  let lastScope
  let lastSampleAt
  return async function poll() {
    const previousScope = lastScope
    const previousSampleAt = lastSampleAt
    lastScope = undefined
    lastSampleAt = undefined
    const config = readConfig(path)
    const scope = stateScope(config)
    const state = readState(statePath, scope)
    const snapshot = await collectors[config.backend](config)
    const now = clock()
    const continuous = previousScope === scope && previousSampleAt !== undefined &&
      now >= previousSampleAt && now - previousSampleAt <= maxSampleGapSeconds &&
      (state.lastSampleAt === undefined ||
        (now >= state.lastSampleAt && now - state.lastSampleAt <= maxSampleGapSeconds))
    const result = ingest(state.entries, snapshot, continuous, now)
    persist(statePath, { scope, lastSampleAt: now, entries: result.entries })
    lastScope = scope
    lastSampleAt = now
    let failed = false
    const batchStartWallMs = clockMs()
    const batchStartSec = now
    for (const event of result.events) {
      const latest = readConfig(path)
      if (stateScope(latest) !== scope || latest.routingSecret !== config.routingSecret ||
          latest.e2eePublicKey !== config.e2eePublicKey || latest.relayUrl !== config.relayUrl ||
          latest.publishToken !== config.publishToken) break
      if (!enabled(latest, event)) continue
      const currentSec = clock()
      const emittedAt = event.emittedAt ?? now
      if (currentSec - emittedAt > maxEventAgeSeconds) {
        failed = true
        break
      }
      const wallElapsedMs = Math.max(0, clockMs() - batchStartWallMs)
      const logicalElapsedMs = Math.max(0, (currentSec - batchStartSec) * 1000)
      const remainingMs = maxBatchDeliveryMs - Math.max(wallElapsedMs, logicalElapsedMs)
      if (remainingMs <= 0) {
        failed = true
        break
      }
      try {
        await publish(latest, event, emittedAt, send, remainingMs)
      } catch {
        failed = true
      }
    }
    if (failed) throw Error('delivery failed')
  }
}

async function run(path) {
  readConfig(path)
  const poll = watcher(path, { pollIntervalSeconds: defaultPollIntervalSeconds })
  for (;;) {
    try { await poll() } catch { console.error('Watcher observation or delivery failed') }
    await wait(defaultPollIntervalSeconds * 1000)
  }
}

export function isDirectEntry(metaUrl) {
  const entry = process.argv[1]
  if (!entry || entry === '-') return false
  const self = fileURLToPath(metaUrl)
  if (entry === self) return true
  try {
    return realpathSync(entry) === realpathSync(self)
  } catch {
    return false
  }
}

if (isDirectEntry(import.meta.url)) {
  run(process.argv[2]).catch(() => {
    console.error('Expected a private watcher configuration file')
    process.exitCode = 1
  })
}
