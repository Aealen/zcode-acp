// zcode-acp v2: ACP agent <-> ZCode Protocol app-server
//
// ACP client (Orca/Cindy/Zed) --stdio JSON-RPC--> zcode-acp --stdio NDJSON--> zcode.cjs app-server
//
// 关键事实：
// - ZCode CLI 在 C:\Tools\ZCode\resources\glm\zcode.cjs，app-server 子命令跑 "ZCode Protocol" stdio server
// - 分帧：一行一个 JSON；请求 {id,method,params}，响应 {id,result|error}，通知 {method,params}
// - 握手：runtime/capabilities；建会话 session/create；订阅 session/subscribe；发消息 session/send
// - 服务端会反向请求 session/requestRuntimePreferences 等，必须应答
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ZCODE_CJS = process.env.ZCODE_CJS || 'C:/Tools/ZCode/resources/glm/zcode.cjs'
const HOOK_PORT = Number(process.env.ZCODE_ACP_HOOK_PORT || 47831)
const DATA_DIR = path.join(os.homedir(), '.zcode-acp')
const LOG_FILE = path.join(DATA_DIR, 'server.log')
const HOOK_LOG = path.join(DATA_DIR, 'hooks-events.jsonl')
const ZCODE_EVENT_LOG = path.join(DATA_DIR, 'zcode-events.jsonl')

fs.mkdirSync(DATA_DIR, { recursive: true })

function log(...args) {
  try {
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${args.map(String).join(' ')}\n`)
  } catch {
    // ignore
  }
}

function appendLine(file, value) {
  try {
    fs.appendFileSync(file, JSON.stringify(value) + '\n')
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// ZCode Protocol client
// ---------------------------------------------------------------------------
class ZCodeClient {
  constructor() {
    this.child = spawn(process.execPath, [ZCODE_CJS, 'app-server', '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env }
    })
    this.buffer = ''
    this.nextId = 1
    this.pending = new Map()
    this.eventHandlers = new Map()
    this.exitPromise = new Promise((resolve) => {
      this.child.on('exit', (code, signal) => {
        log('app-server exit', code, signal ?? '')
        for (const [, p] of this.pending) p.reject(new Error('app-server exited'))
        this.pending.clear()
        resolve({ code, signal })
      })
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => this.onData(chunk))
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk) => log('app-server stderr:', chunk.trimEnd()))
    this.ready = this.request('runtime/capabilities', { hostCapabilities: {} })
  }

  send(message) {
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }

  request(method, params) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send({ id, method, params })
    })
  }

  onData(chunk) {
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      this.onMessage(message)
    }
  }

  onMessage(message) {
    // server -> client request
    if (message.id !== undefined && message.method) {
      this.answerServerRequest(message)
      return
    }
    // response to our request
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) {
        pending.reject(new Error(`${message.error.code}: ${message.error.message}`))
      } else {
        pending.resolve(message.result)
      }
      return
    }
    // notification
    if (!message.method) return
    const params = message.params ?? {}
    if (message.method === 'session/event') {
      appendLine(ZCODE_EVENT_LOG, params)
      for (const handler of this.eventHandlers.get(params.sessionId) ?? []) {
        try {
          handler(params)
        } catch (err) {
          log('event handler failed:', err?.message)
        }
      }
    }
  }

  answerServerRequest(message) {
    switch (message.method) {
      case 'session/requestRuntimePreferences':
        this.send({ id: message.id, result: { nativeSearchEnhancementsEnabled: true } })
        return
      case 'interaction/requestOfficialMcpAuthHeaders':
        this.send({ id: message.id, result: { headers: {} } })
        return
      case 'session/readReplyLanguage':
        this.send({ id: message.id, result: { language: null } })
        return
      default:
        log(' unanswered server request:', message.method)
        this.send({
          id: message.id,
          error: { code: -32601, message: `not implemented by zcode-acp: ${message.method}` }
        })
    }
  }

  async createSession({ workspacePath, workspaceKey, mode = 'yolo', mcpServers = [] }) {
    const result = await this.request('session/create', {
      workspace: { workspacePath, workspaceKey },
      mode,
      ...(mcpServers ? { mcpServers } : {})
    })
    return result.session.sessionId
  }

  subscribe(sessionId) {
    return this.request('session/subscribe', {
      sessionId,
      deliveryKind: 'desktop-continuous',
      includeSnapshot: true
    })
  }

  sendPrompt(sessionId, content) {
    return this.request('session/send', { sessionId, content })
  }

  stop(sessionId) {
    return this.request('session/stop', { sessionId })
  }

  onEvent(sessionId, handler) {
    if (!this.eventHandlers.has(sessionId)) this.eventHandlers.set(sessionId, new Set())
    this.eventHandlers.get(sessionId).add(handler)
  }
}

// ---------------------------------------------------------------------------
// ACP layer
// ---------------------------------------------------------------------------
const sessions = new Map() // zcode sessionId -> { pending }
let client = null

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function notify(sessionId, update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
}

function textChunk(text) {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
}

function handleZCodeEvent(sessionId, event) {
  const session = sessions.get(sessionId)
  if (!session) return
  const type = event.type
  const payload = event.payload ?? {}

  if (type === 'model.streaming' && payload.kind === 'text_delta' && payload.delta) {
    session.streamed = true
    notify(sessionId, textChunk(payload.delta))
    return
  }

  if (type === 'model.streaming' && payload.kind === 'tool_call') {
    notify(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: payload.toolCallId,
      title: payload.toolName || 'tool',
      kind: 'execute',
      status: 'pending'
    })
    return
  }

  if (type === 'tool.updated') {
    if (payload.kind === 'started') {
      notify(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: payload.toolCallId,
        status: 'in_progress'
      })
      return
    }
    if (payload.kind === 'result') {
      notify(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: payload.toolCallId,
        status: payload.result?.success === false ? 'failed' : 'completed'
      })
      return
    }
    return
  }

  if (type === 'turn.completed') {
    if (!session.streamed && payload.response) notify(sessionId, textChunk(payload.response))
    const pending = session.pending
    session.pending = null
    if (pending) {
      log('turn completed:', JSON.stringify({
        response: payload.response,
        toolCallCount: payload.toolCallCount,
        tokenCount: payload.tokenCount,
        duration: payload.duration
      }))
      pending.resolve({ stopReason: payload.resultType === 'success' ? 'end_turn' : 'error' })
    }
    return
  }

  // 其它事件先原样记录，便于后续补 tool_call 映射
  if (type !== 'session.updated') {
    log('zcode event:', type, JSON.stringify(payload).slice(0, 300))
  }
}

async function handleRequest(message) {
  const { id, method, params } = message
  log('acp request:', method)

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: false, audio: false }
        }
      }
    })
    return
  }

  if (method === 'session/new') {
    try {
      await client.ready
      const cwd = params?.cwd || process.cwd()
      const zcodeSessionId = await client.createSession({
        workspacePath: cwd,
        workspaceKey: cwd,
        mode: process.env.ZCODE_ACP_MODE || 'yolo',
        mcpServers: process.env.ZCODE_ACP_MCP === '1' ? undefined : []
      })
      sessions.set(zcodeSessionId, { pending: null, streamed: false })
      await client.subscribe(zcodeSessionId)
      client.onEvent(zcodeSessionId, (event) => handleZCodeEvent(zcodeSessionId, event))
      send({ jsonrpc: '2.0', id, result: { sessionId: zcodeSessionId } })
    } catch (err) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: err.message } })
    }
    return
  }

  if (method === 'session/prompt') {
    const sessionId = params?.sessionId
    const session = sessions.get(sessionId)
    if (!session) {
      send({ jsonrpc: '2.0', id, error: { code: -32004, message: 'unknown session' } })
      return
    }
    const text = (params?.prompt || [])
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join('\n')

    const turn = new Promise((resolve) => {
      session.pending = { resolve }
      session.streamed = false
    })

    try {
      await client.sendPrompt(sessionId, text)
    } catch (err) {
      session.pending = null
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: err.message } })
      return
    }
    const result = await turn
    send({ jsonrpc: '2.0', id, result })
    return
  }

  if (method === 'session/cancel') {
    const sessionId = params?.sessionId
    const session = sessions.get(sessionId)
    try {
      await client.stop(sessionId)
    } catch {
      // ignore
    }
    if (session?.pending) {
      const pending = session.pending
      session.pending = null
      pending.resolve({ stopReason: 'cancelled' })
    }
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
  }
}

// ---------------------------------------------------------------------------
// hooks HTTP bridge（旁听用，和 ACP 主链路独立）
// ---------------------------------------------------------------------------
const hookServer = http.createServer((req, res) => {
  if (req.method !== 'POST' || !req.url?.startsWith('/hook/zcode')) {
    res.writeHead(404)
    res.end()
    return
  }
  let body = ''
  req.setEncoding('utf8')
  req.on('data', (chunk) => {
    if (body.length < 1_000_000) body += chunk
  })
  req.on('end', () => {
    let payload
    try {
      payload = JSON.parse(body)
    } catch {
      payload = { raw: body }
    }
    appendLine(HOOK_LOG, { receivedAt: new Date().toISOString(), ...payload })
    res.writeHead(204)
    res.end()
  })
})
hookServer.on('error', (err) => log('hook http error:', err?.message))
hookServer.listen(HOOK_PORT, '127.0.0.1', () => log('hook http listening', HOOK_PORT))

// ---------------------------------------------------------------------------
// stdio ACP
// ---------------------------------------------------------------------------
client = new ZCodeClient()
client.ready.then(
  () => log('app-server capabilities ok'),
  (err) => log('app-server capabilities failed:', err?.message)
)

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    handleRequest(message).catch((err) => log('handle request failed:', err?.message))
  }
})
process.stdin.on('end', () => {
  client.child.kill()
  process.exit(0)
})
