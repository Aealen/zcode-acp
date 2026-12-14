'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { encodeModelValue } = require('./model-value.cjs');

const REG_UNINSTALL_BRANCHES = [
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\SOFTWARE\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
];

function existingFile(candidate) {
  if (!candidate) return null;
  try {
    return fs.statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

// Parse `reg query <branch> /s` output and return the InstallLocation of the
// first uninstall entry whose DisplayName mentions ZCode. Pure function so it
// can be unit-tested without a real registry. Output is decoded as latin1 to
// keep ASCII fields (ZCode, paths) intact regardless of the console codepage.
function parseZCodeInstallLocation(regOutput) {
  if (typeof regOutput !== 'string' || regOutput.length === 0) return null;
  let displayName = null;
  let locationValue = null;
  const flush = () => {
    if (displayName && /zcode/i.test(displayName) && locationValue) return locationValue;
    displayName = null;
    locationValue = null;
    return null;
  };
  for (const line of regOutput.split(/\r?\n/)) {
    if (/^HKEY_/i.test(line)) {
      const hit = flush();
      if (hit) return hit;
      continue;
    }
    const displayMatch = line.match(/^\s+DisplayName\s+REG_SZ\s+(.+)$/i);
    if (displayMatch) {
      displayName = displayMatch[1].trim();
      continue;
    }
    const locationMatch = line.match(/^\s+InstallLocation\s+REG_SZ\s+(.*)$/i);
    if (locationMatch) {
      locationValue = locationMatch[1].trim();
    }
  }
  return flush();
}

function findZCodeInstallLocationFromRegistry() {
  if (process.platform !== 'win32') return null;
  for (const branch of REG_UNINSTALL_BRANCHES) {
    let output = '';
    try {
      // reg.exe ships with Windows; latin1 keeps bytes lossless for ASCII fields.
      output = execFileSync('reg', ['query', branch, '/s'], {
        encoding: 'latin1',
        timeout: 5000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch (err) {
      // Partial output is still useful when reg exits non-zero mid-scan.
      output = (err && err.stdout) || '';
    }
    const location = parseZCodeInstallLocation(output);
    if (location) return location;
  }
  return null;
}

function findZCodeCjs() {
  const candidates = [];
  if (process.env.ZCODE_CJS) candidates.push(process.env.ZCODE_CJS);
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'));
      candidates.push(path.join(process.env.LOCALAPPDATA, 'ZCode', 'resources', 'glm', 'zcode.cjs'));
    }
    if (process.env.ProgramFiles) {
      candidates.push(path.join(process.env.ProgramFiles, 'ZCode', 'resources', 'glm', 'zcode.cjs'));
    }
    if (process.env['ProgramFiles(x86)']) {
      candidates.push(path.join(process.env['ProgramFiles(x86)'], 'ZCode', 'resources', 'glm', 'zcode.cjs'));
    }
    // Last resort: non-standard custom install locations.
    candidates.push('C:\\Tools\\ZCode\\resources\\glm\\zcode.cjs');
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs');
  } else {
    candidates.push('/opt/ZCode/resources/glm/zcode.cjs');
    candidates.push('/usr/lib/zcode/resources/glm/zcode.cjs');
  }
  for (const candidate of candidates) {
    const found = existingFile(candidate);
    if (found) return found;
  }
  // Last resort on Windows: ask the registry where the installer put ZCode.
  const registryLocation = findZCodeInstallLocationFromRegistry();
  if (registryLocation) {
    const found = existingFile(path.join(registryLocation, 'resources', 'glm', 'zcode.cjs'));
    if (found) return found;
  }
  return null;
}

function findSystemNode() {
  const execBase = path.basename(process.execPath || '').toLowerCase();
  if (execBase === 'node' || execBase === 'node.exe') {
    return process.execPath;
  }
  const pathEnv = process.env.PATH || process.env.Path || '';
  const names = process.platform === 'win32' ? ['node.exe'] : ['node'];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const found = existingFile(path.join(dir, name));
      if (found) return found;
    }
  }
  if (process.platform === 'win32') {
    const fallbacks = [
      'C:\\Program Files\\nodejs\\node.exe',
    ];
    for (const candidate of fallbacks) {
      const found = existingFile(candidate);
      if (found) return found;
    }
  }
  return null;
}

function resolveRuntime(zcodeCjs) {
  // Prefer ZCode's own Electron binary with ELECTRON_RUN_AS_NODE=1 (same runtime desktop ZCode uses).
  if (zcodeCjs && process.platform === 'win32') {
    const appDir = path.resolve(path.dirname(zcodeCjs), '..', '..');
    const zcodeExe = existingFile(path.join(appDir, 'ZCode.exe'));
    if (zcodeExe) {
      return {
        command: zcodeExe,
        extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
        kind: 'zcode-electron',
      };
    }
  }
  const nodeBin = findSystemNode();
  if (nodeBin) {
    return { command: nodeBin, extraEnv: {}, kind: 'node' };
  }
  return null;
}

function buildZCodeEnv(zcodeCjs, runtime) {
  const env = { ...process.env, ...runtime.extraEnv };
  if (!process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim()) {
    const cliDir = path.dirname(fs.realpathSync(zcodeCjs));
    // 桌面安装包将 config 与 glm 并列，独立 CLI 也可能将 provider 放在入口旁。
    const builtin = [
      path.resolve(cliDir, '../config/provider/zcode-builtin.json'),
      path.join(cliDir, 'provider', 'zcode-builtin.json'),
      path.join(cliDir, 'config', 'provider', 'zcode-builtin.json'),
      path.resolve(cliDir, '../../config/provider/zcode-builtin.json'),
    ].find(existingFile);
    if (builtin) env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin;
  }
  if (!process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim()) {
    const dataDir = process.env.ZCODE_DATA_BASE_DIR?.trim() || os.homedir();
    const personal = existingFile(path.resolve(dataDir, '.zcode', 'v2', 'provider_config.json'));
    if (personal) env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personal;
  }
  return env;
}

function probeZCode() {
  const zcodeCjs = findZCodeCjs();
  if (!zcodeCjs) {
    return {
      available: false,
      reason: 'not-installed',
      message: 'ZCode was not found on this computer (expected resources/glm/zcode.cjs).',
      zhMessage: '本机未找到 ZCode（未检测到 resources/glm/zcode.cjs）。',
    };
  }
  const runtime = resolveRuntime(zcodeCjs);
  if (!runtime) {
    return {
      available: false,
      reason: 'no-runtime',
      message: 'No Node.js or ZCode runtime executable found to launch zcode.cjs.',
      zhMessage: '未找到可用于启动 zcode.cjs 的 ZCode.exe 或 Node.js 运行时。',
    };
  }
  try {
    const raw = execFileSync(runtime.command, [zcodeCjs, '--version'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      env: buildZCodeEnv(zcodeCjs, runtime),
    }).trim();
    const version = raw.split(/\r?\n/).pop()?.trim() || '0.0.0';
    return {
      available: true,
      version: version.slice(0, 64),
      zcodeCjs,
      runtime,
    };
  } catch (err) {
    return {
      available: false,
      reason: 'not-runnable',
      message: `Failed to run zcode.cjs --version: ${err && err.message ? err.message : String(err)}`.slice(0, 200),
      zhMessage: `无法运行 zcode.cjs --version：${err && err.message ? err.message : String(err)}`.slice(0, 200),
    };
  }
}

function spawnZCodeAppServer() {
  const zcodeCjs = findZCodeCjs();
  if (!zcodeCjs) {
    throw new Error('ZCode CLI bundle (zcode.cjs) not found');
  }
  const runtime = resolveRuntime(zcodeCjs);
  if (!runtime) {
    throw new Error('No runtime (ZCode.exe or node) found to launch zcode.cjs');
  }
  const child = spawn(runtime.command, [zcodeCjs, 'app-server', '--stdio'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: buildZCodeEnv(zcodeCjs, runtime),
  });
  return { child, zcodeCjs, runtime };
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try { child.kill(); } catch { /* ignore */ }
  }
}

// Reply to the reverse requests the app-server sends during startup, mirroring
// zcode-acp.cjs's ZCodeClient. Unknown requests are declined so the server
// never waits on us.
function replyToServerRequest(msg, send) {
  switch (msg.method) {
    case 'session/requestRuntimePreferences':
      send({ id: msg.id, result: { nativeSearchEnhancementsEnabled: true } });
      return;
    case 'interaction/requestOfficialMcpAuthHeaders':
      send({ id: msg.id, result: { headers: {} } });
      return;
    case 'session/readReplyLanguage':
      send({ id: msg.id, result: { language: null } });
      return;
    default:
      send({ id: msg.id, error: { code: -32601, message: 'not supported by model listing probe' } });
  }
}

// List models offered by the local ZCode install. ZCode Protocol has no
// standalone model listing method, so a throwaway session is created
// (session/create is purely local, no model API call) and the model list is
// read from its snapshot (settings.model.available). Entries with a non-empty
// disabledReason are filtered out; at most 200 are returned, matching the
// harness `models` publishing contract. Resolves to
// [{id, name, description?, group?}] where id === "providerId/modelId" equals
// the ACP model config option value. Any failure rejects after the child
// process has been cleaned up.
async function listZCodeModels(options = {}) {
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
    ? options.timeoutMs
    : 30000;
  const { child } = spawnZCodeAppServer();

  try {
    return await new Promise((resolve, reject) => {
      let buffer = '';
      let nextId = 1;
      let settled = false;
      const pending = new Map(); // requestId -> { resolve, reject }

      const send = (msg) => {
        if (child.stdin.writable) child.stdin.write(JSON.stringify(msg) + '\n');
      };
      const request = (method, params) => new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        send({ id, method, params });
      });
      const finish = (settle) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        settle();
      };
      const timer = setTimeout(() => {
        finish(() => reject(new Error(`listing ZCode models timed out after ${timeoutMs}ms`)));
      }, timeoutMs);

      child.on('error', (err) => finish(() => reject(err)));
      child.on('exit', (code, signal) => {
        finish(() => reject(new Error(`zcode app-server exited early (${code ?? signal ?? 'unknown'})`)));
      });

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.id !== undefined && msg.method) {
            replyToServerRequest(msg, send);
            continue;
          }
          if (msg.id === undefined) continue;
          const entry = pending.get(msg.id);
          if (!entry) continue;
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
          else entry.resolve(msg.result);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', () => {}); // drained; failures surface via exit/timeout

      (async () => {
        await request('runtime/capabilities', { hostCapabilities: {} });
        const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-acp-models-'));
        let snapshot;
        let sessionId = null;
        try {
          snapshot = await request('session/create', {
            workspace: { workspacePath: ws, workspaceKey: ws },
            mode: 'build',
          });
          sessionId = snapshot && snapshot.session && snapshot.session.sessionId;
        } finally {
          if (sessionId) {
            await request('session/close', { sessionId }).catch(() => {});
          }
          try {
            fs.rmSync(ws, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }

        const settings = snapshot && snapshot.settings ? snapshot.settings : {};
        const modelSettings = settings.model && typeof settings.model === 'object' ? settings.model : {};
        const available = Array.isArray(modelSettings.available) ? modelSettings.available : [];
        const models = [];
        for (const entry of available) {
          if (!entry || typeof entry !== 'object') continue;
          if (typeof entry.disabledReason === 'string' && entry.disabledReason.trim() !== '') continue;
          const ref = entry.ref && typeof entry.ref === 'object' ? entry.ref : null;
          if (!ref) continue;
          const id = encodeModelValue(ref);
          if (!id) continue;
          const item = { id, name: typeof entry.label === 'string' && entry.label ? entry.label : id };
          if (typeof entry.description === 'string' && entry.description) item.description = entry.description;
          if (typeof entry.providerLabel === 'string' && entry.providerLabel) item.group = entry.providerLabel;
          models.push(item);
          if (models.length >= 200) break;
        }
        finish(() => resolve(models));
      })().catch((err) => finish(() => reject(err)));
    });
  } finally {
    killProcessTree(child);
  }
}

module.exports = {
  findZCodeCjs,
  findZCodeInstallLocationFromRegistry,
  parseZCodeInstallLocation,
  resolveRuntime,
  probeZCode,
  spawnZCodeAppServer,
  killProcessTree,
  listZCodeModels,
};
