import { createCipheriv, createPublicKey, diffieHellman, generateKeyPairSync,
  hkdfSync, randomBytes } from 'node:crypto'
import { base64, canonicalRoute } from './protocol.mjs'

const agents = ['agy', 'claude', 'codex', 'cursor', 'gemini', 'grok', 'omp', 'opencode']

export function agentKind(name) {
  const kind = typeof name === 'string' ? name.toLowerCase() : ''
  return agents.includes(kind) ? kind : 'agent'
}

function agree(encoded) {
  if (!base64(encoded) || encoded.length !== 44) throw Error('invalid public key')
  const recipient = Buffer.from(encoded, 'base64')
  if (recipient.length !== 32) throw Error('invalid public key')
  const peer = createPublicKey({ format: 'jwk', key: {
    kty: 'OKP', crv: 'X25519', x: recipient.toString('base64url')
  } })
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  const ephemeral = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url')
  const secret = diffieHellman({ privateKey, publicKey: peer })
  if (!secret.some(Boolean)) throw Error('invalid agreement')
  return { recipient, ephemeral, secret }
}

export function validPublicKey(encoded) {
  try {
    agree(encoded)
    return true
  } catch {
    return false
  }
}

export function seal(agent, input, publicKey) {
  const route = canonicalRoute(input)
  const { recipient, ephemeral, secret } = agree(publicKey)
  const json = JSON.stringify(route, Object.keys(route).sort())
  const info = Buffer.concat([ephemeral, recipient, Buffer.from(json)])
  const key = hkdfSync('sha256', secret, 'adari-notification-detail-v1', info, 32)
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(['herdr', 1, route.saved_host_id, route.workspace_id, route.pane_id].join('|')))
  const plaintext = JSON.stringify({
    agentKind: agentKind(agent), machineAlias: 'Mac', alertKind: route.kind, emittedAt: route.emitted_at
  })
  return Buffer.concat([ephemeral, nonce, cipher.update(plaintext), cipher.final(),
    cipher.getAuthTag()]).toString('base64')
}
