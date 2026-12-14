// 自测 client：连 zcode-acp，建会话，发真实 prompt，打印流式输出与最终结果
// 用法：node client.mjs [--prompt "你的问题"]
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const promptIndex = process.argv.indexOf('--prompt')
const promptText =
  promptIndex >= 0 ? process.argv[promptIndex + 1] : '只回复 OK，不要调用任何工具。'

const child = spawn(process.execPath, [path.join(HERE, 'zcode-acp.cjs')], {
  stdio: ['pipe', 'pipe', 'inherit']
})

let buffer = ''
let sessionId = ''

child.stdout.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    const message = JSON.parse(line)

    if (message.method === 'session/update') {
      const update = message.params.update
      if (update.sessionUpdate === 'agent_message_chunk') {
        process.stdout.write(update.content.text)
      } else {
        console.log('\nUPDATE', JSON.stringify(update).slice(0, 500))
      }
      continue
    }

    if (message.id === undefined) continue
    console.log('RESP', message.id, JSON.stringify(message.result ?? message.error).slice(0, 800))

    if (message.id === 2 && message.result?.sessionId) {
      sessionId = message.result.sessionId
      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId, prompt: [{ type: 'text', text: promptText }] }
      })
    }

    if (message.id === 3) {
      console.log('\n[done]')
      child.kill()
    }
  }
})

child.on('exit', (code) => process.exit(code ?? 0))

function send(message) {
  child.stdin.write(JSON.stringify(message) + '\n')
}

send({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: 1, clientCapabilities: {} }
})

send({
  jsonrpc: '2.0',
  id: 2,
  method: 'session/new',
  params: { cwd: process.cwd(), mcpServers: [] }
})

setTimeout(() => {
  console.error('\n[timeout 120s]')
  child.kill()
}, 120_000)
