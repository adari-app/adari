import { execFile } from 'node:child_process'
import { createConnection } from 'node:net'
import { promisify } from 'node:util'
import { agentKind } from './e2ee.mjs'
import { binding, localIDs, tmuxIDs, uint } from './protocol.mjs'

const request = '{"id":"watch","method":"agent.list","params":{}}\n'

export function readRoster(path, connect = createConnection) {
  return new Promise((resolve, reject) => {
    const socket = connect({ path })
    const deadline = setTimeout(fail, 5000)
    let bytes = 0
    const chunks = []
    function fail() {
      socket.destroy()
      reject(Error('snapshot unavailable'))
    }
    socket.on('connect', () => socket.write(request))
    socket.on('error', fail)
    socket.on('close', () => {
      clearTimeout(deadline)
      reject(Error('snapshot closed'))
    })
    socket.on('data', data => {
      bytes += data.length
      if (bytes > 4 * 1024 * 1024) return fail()
      chunks.push(data)
      if (!data.includes(10)) return
      try {
        const buffer = Buffer.concat(chunks)
        const line = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, buffer.indexOf(10)))
        const reply = JSON.parse(line)
        if (reply.id !== 'watch' || reply.error || !Array.isArray(reply.result?.agents)) return fail()
        resolve(reply.result.agents)
        socket.destroy()
      } catch { fail() }
    })
  })
}

export async function herdr(config, read = readRoster) {
  const agents = await read(config.socketPath)
  const byId = new Map()
  const conflicted = new Set()
  for (const row of agents) {
    if (!row || row.machine_id || row.archived || !localIDs(row)) continue
    const digest = binding(config.routingSecret, row.agent_session)
    if (!digest || (row.state_change_seq != null && !uint(row.state_change_seq))) continue
    const { workspace_id, pane_id, terminal_id } = row
    const obs = {
      workspace_id, pane_id, terminal_id, agent_instance_binding: digest,
      agent: agentKind(row.agent_session.agent), status: row.agent_status,
      sequence: row.state_change_seq ?? undefined
    }
    const id = terminal_id + ':' + digest
    if (conflicted.has(id)) continue
    const existing = byId.get(id)
    if (existing) {
      if (existing.workspace_id !== obs.workspace_id || existing.pane_id !== obs.pane_id ||
          existing.agent !== obs.agent || existing.status !== obs.status ||
          existing.sequence !== obs.sequence) {
        byId.delete(id)
        conflicted.add(id)
      }
      continue
    }
    byId.set(id, obs)
  }
  return Array.from(byId.values())
}

const commands = new Set(['claude', 'codex', 'opencode', 'grok'])

export function classify(text) {
  const footer = text.slice(-4096).trimEnd().split('\n').slice(-10).join('\n')
  if (/approve (?:this|once)|allow (?:once|always|this|execution)|do you want to (?:proceed|allow)|permission required|waiting for (?:approval|confirmation)|\[y\/n\]|esc to (?:deny|reject)/i.test(footer))
    return 'blocked'
  if (/(?:esc|ctrl[+-]c) (?:to )?(?:interrupt|cancel|stop)|^\s*(?:[✻✽✶●•◐◑]\s*)?(?:working|thinking|running|generating)(?:\.{3}|…|\s+\()/im.test(footer))
    return 'working'
  if (/^\s*(?:[❯›>]|ready|idle)\s*$|(?:\? for shortcuts|tab agents|ctrl\+p commands)/im.test(footer))
    return 'idle'
  return 'unknown'
}

const execute = promisify(execFile)
async function runTmux(args) {
  const { stdout } = await execute('tmux', args, {
    timeout: 3000, maxBuffer: 64 * 1024, encoding: 'utf8', killSignal: 'SIGKILL'
  })
  return stdout
}

export async function tmux(config, run = runTmux) {
  const roster = await run(['list-panes', '-a', '-F', '#{pane_id}\t#{pane_pid}\t#{pane_current_command}'])
  const observations = []
  const seen = new Set()
  for (const line of roster.split('\n')) {
    const [pane, pid, command] = line.split('\t')
    const ids = tmuxIDs(pane)
    if (!ids || !/^[0-9]+$/.test(pid) || seen.has(pane)) continue
    seen.add(pane)
    let agent = command?.toLowerCase()
    if (!commands.has(agent) && agent !== 'node' && agent !== 'bun') continue
    let text
    try {
      text = await run(['capture-pane', '-p', '-t', pane, '-S', '0'])
    } catch {
      // Pane disappeared or exceeded the bound. A later sample seeds quietly.
      continue
    }
    if (!commands.has(agent)) {
      const banner = /\b(Claude Code|OpenAI Codex|OpenCode|Grok CLI)\b/i.exec(text)?.[1]
      if (!banner) continue
      agent = banner.toLowerCase().replace('openai ', '').split(' ')[0]
    }
    const digest = binding(config.routingSecret, {
      source: 'tmux', agent, kind: 'id', value: pane + ':' + pid
    })
    observations.push({ ...ids, agent, agent_instance_binding: digest, status: classify(text) })
  }
  return observations
}
