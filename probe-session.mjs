import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const workspacePath = path.join(os.tmpdir(), 'zcode-acp-probe')
fs.mkdirSync(workspacePath, { recursive: true })
const child = spawn(process.execPath, ['C:/Tools/ZCode/resources/glm/zcode.cjs', 'app-server', '--stdio'], {
  stdio: ['pipe', 'pipe', 'pipe'],
  cwd: workspacePath,
  env: { ...process.env }
})
let buf = ''
let sessionId = ''
const send = (m) => child.stdin.write(JSON.stringify(m) + '\n')
const log = (...a) => console.log('[probe]', ...a)

child.stdout.setEncoding('utf8')
child.stdout.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    let m
    try { m = JSON.parse(line) } catch { continue }
    if (m.method === 'startup/storageState' || m.method === 'process/mcpTelemetry') continue

    if (m.id !== undefined && m.method) {
      if (m.method === 'session/requestRuntimePreferences') {
        send({ id: m.id, result: { nativeSearchEnhancementsEnabled: true } })
      } else if (m.method === 'interaction/requestOfficialMcpAuthHeaders') {
        send({ id: m.id, result: { headers: {} } })
      } else {
        log('server request', m.method, '-> -32601')
        send({ id: m.id, error: { code: -32601, message: 'not implemented by probe' } })
      }
      continue
    }

    if (m.method === 'session/event') {
      const p = m.params
      console.log('EVENT', p?.type, '|', p?.payload?.kind, '|', JSON.stringify(p?.payload).slice(0, 600))
      continue
    }

    if (m.id === 1) {
      send({ id: 2, method: 'session/create', params: { workspace: { workspacePath, workspaceKey: workspacePath }, mode: 'yolo', mcpServers: [] } })
      continue
    }
    if (m.id === 2) {
      const r = m.result ?? m.error ?? {}
      sessionId = r.session?.sessionId ?? ''
      log('create sessionId =', sessionId, '| status=', r.session?.status, '| protocol=', JSON.stringify(r.protocol))
      if (!sessionId) { log('create failed:', JSON.stringify(r).slice(0, 800)); child.kill(); return }
      send({ id: 3, method: 'session/subscribe', params: { sessionId, deliveryKind: 'desktop-continuous', includeSnapshot: true } })
      continue
    }
    if (m.id === 3) {
      log('subscribe:', JSON.stringify(m.result ?? m.error).slice(0, 600))
      send({ id: 4, method: 'session/send', params: { sessionId, content: '只回复 OK，不要调用任何工具。' } })
      continue
    }
    if (m.id === 4) {
      log('send:', JSON.stringify(m.result ?? m.error).slice(0, 600))
      continue
    }
    console.log('MSG', JSON.stringify(m).slice(0, 400))
  }
})
child.stderr.on('data', (d) => process.stderr.write(d))
child.on('exit', (c) => { log('exit', c); process.exit(0) })
send({ id: 1, method: 'runtime/capabilities', params: { hostCapabilities: {} } })
setTimeout(() => { log('timeout, killing'); child.kill() }, 40000)
