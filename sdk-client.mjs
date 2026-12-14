// 用官方 ACP SDK 的 client 验证 zcode-acp 的协议合规性
import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const child = spawn(process.execPath, [path.join(HERE, 'zcode-acp.cjs')], {
  stdio: ['pipe', 'pipe', 'inherit']
})

const app = client({ name: 'zcode-acp-sdk-test' })

app.onNotification(methods.client.session.update, (ctx) => {
  try {
    const update = ctx.params.update
    if (update.sessionUpdate === 'agent_message_chunk') {
      process.stdout.write(update.content.text)
    } else {
      console.log('\nUPDATE', update.sessionUpdate, JSON.stringify(update).slice(0, 300))
    }
  } catch (err) {
    console.log('HANDLER ERROR', err?.stack ?? err)
  }
})

try {
  await app.connectWith(
    ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)),
    async (ctx) => {
      const init = await ctx.request(methods.agent.initialize, {
        protocolVersion: 1,
        clientCapabilities: {}
      })
      console.log('INIT', JSON.stringify(init))

      const session = await ctx.request(methods.agent.session.new, {
        cwd: process.cwd(),
        mcpServers: []
      })
      console.log('SESSION', session.sessionId)

      const result = await ctx.request(methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: '只回复 OK，不要调用任何工具。' }]
      })
      console.log('\nRESULT', JSON.stringify(result))
    }
  )
} catch (err) {
  console.error('\nERROR', err)
} finally {
  child.kill()
}
