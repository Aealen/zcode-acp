import { spawn } from 'node:child_process'
const child = spawn(process.execPath, ['C:/Tools/ZCode/resources/glm/zcode.cjs', 'app-server', '--stdio'], {
  stdio: ['pipe', 'pipe', 'pipe'],
  cwd: process.env.PROBE_CWD || process.cwd(),
  env: { ...process.env }
})
let err = ''
child.stdout.on('data', (d) => process.stdout.write(d))
child.stderr.on('data', (d) => { err += d })
child.on('exit', (code) => { console.log('\n[exit]', code); console.log('[stderr tail]', err.slice(-800)); process.exit(0) })
child.stdin.write(JSON.stringify({ id: 1, method: 'runtime/capabilities', params: { hostCapabilities: {} } }) + '\n')
setTimeout(() => { console.log('\n[timeout] killing'); console.log('[stderr tail]', err.slice(-800)); child.kill() }, 12000)
