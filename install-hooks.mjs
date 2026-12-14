// 安装/卸载 ZCode hooks（只追加自己的 definition，不动 Orca 的）
// 用法：node install-hooks.mjs [--uninstall]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CONFIG = path.join(os.homedir(), '.zcode', 'cli', 'config.json')
const HOOK = fileURLToPath(new URL('./hook.cmd', import.meta.url)).replace(/\\/g, '/')
const EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop'
]
const uninstall = process.argv.includes('--uninstall')

const config = JSON.parse(fs.readFileSync(CONFIG, 'utf8'))
const backup = `${CONFIG}.bak-zcode-acp-${Date.now()}`
fs.copyFileSync(CONFIG, backup)

config.hooks = config.hooks || {}
config.hooks.enabled = true
config.hooks.events = config.hooks.events || {}

let changed = 0
for (const eventName of EVENTS) {
  const list = (config.hooks.events[eventName] = Array.isArray(config.hooks.events[eventName])
    ? config.hooks.events[eventName]
    : [])
  const isOurs = (definition) =>
    (definition.hooks || []).some((hook) => String(hook.command).includes('zcode-acp'))

  if (uninstall) {
    const before = list.length
    config.hooks.events[eventName] = list.filter((definition) => !isOurs(definition))
    changed += before - config.hooks.events[eventName].length
  } else if (!list.some(isOurs)) {
    list.push({
      hooks: [
        {
          type: 'command',
          command: HOOK,
          enabled: true,
          timeoutMs: 5000
        }
      ]
    })
    changed += 1
  }
}

fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2) + '\n')
console.log(`${uninstall ? 'removed' : 'added'} ${changed} definitions`)
console.log(`config: ${CONFIG}`)
console.log(`backup: ${backup}`)
console.log(`hook:   ${HOOK}`)
