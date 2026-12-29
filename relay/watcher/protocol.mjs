import { createHmac } from 'node:crypto'

export const kinds = ['needs_attention', 'finished_responding']
export const uuid = value => typeof value === 'string' &&
  /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)
export const hexDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export const workspace = value => typeof value === 'string' && /^w[0-9A-Z]{1,4}$/.test(value)
export const uint = value => Number.isSafeInteger(value) && value >= 0
export function base64(value, minBytes = 1) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return false
  const bytes = Buffer.from(value, 'base64')
  return bytes.length >= minBytes && bytes.toString('base64') === value
}
export const e2eeEnvelope = value => base64(value, 61)

export function fields(obj, required, optional = []) {
  return obj !== null && typeof obj === 'object' && !Array.isArray(obj) &&
    required.every(k => Object.hasOwn(obj, k)) &&
    Object.keys(obj).every(k => required.includes(k) || optional.includes(k))
}

export function localIDs({ workspace_id: ws, pane_id: pane, terminal_id: term }) {
  return workspace(ws) && typeof pane === 'string' && pane.startsWith(ws + ':') &&
    /^w[0-9A-Z]{1,4}:p[0-9A-Z]{1,4}$/.test(pane) && typeof term === 'string' &&
    /^(?:t[0-9A-Z]{1,4}|term_[0-9a-f]{8,32})$/.test(term)
}

export function tmuxIDs(pane) {
  if (typeof pane !== 'string' || !/^%(0|[1-9]\d{0,6})$/.test(pane)) return null
  const n = Number(pane.slice(1)).toString(36).toUpperCase()
  if (n.length > 4) return null
  return { workspace_id: 'w0', pane_id: 'w0:p' + n, terminal_id: 't' + n }
}

// Swift's CodingKeys have no protocol member. Translate the REST spelling
// once and use the exact Codable representation both for HKDF and APNs.
export function canonicalRoute(input) {
  const common = ['version', 'kind', 'saved_host_id', 'workspace_id', 'pane_id', 'terminal_id', 'emitted_at']
  let route = input
  if (fields(input, [...common, 'protocol', 'instance_hmac'], ['sequence']) && input.protocol === 'herdr') {
    const { protocol, instance_hmac, sequence, ...rest } = input
    route = { ...rest, agent_instance_binding: instance_hmac }
    if (sequence !== undefined) route.state_change_seq = sequence
  }
  if (!fields(route, [...common, 'agent_instance_binding'], ['state_change_seq']) ||
      route.version !== 1 || !kinds.includes(route.kind) || !uuid(route.saved_host_id) ||
      !localIDs(route) || !hexDigest(route.agent_instance_binding) || !uint(route.emitted_at) ||
      ('state_change_seq' in route && !uint(route.state_change_seq))) throw Error('invalid route')
  return route
}

// Lengths count UTF-8 bytes, including for path identities. No raw session
// value leaves the collector.
export function binding(secret, session) {
  const { source, agent, kind, value, foundBy } = session ?? {}
  const bounded = (s, max) => typeof s === 'string' && s.length && Buffer.byteLength(s) <= max
  if (!hexDigest(secret) || !bounded(source, 192) || !bounded(agent, 192) ||
      !['id', 'path'].includes(kind) || !bounded(value, 8192) || foundBy != null) return null
  const mac = createHmac('sha256', Buffer.from(secret, 'hex'))
  for (const text of [source, agent, kind, value]) {
    const size = Buffer.alloc(4)
    size.writeUInt32BE(Buffer.byteLength(text))
    mac.update(size).update(text)
  }
  return mac.digest('hex')
}
