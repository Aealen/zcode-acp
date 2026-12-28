'use strict';

const readline = require('node:readline');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// Cindy 包内所有文件同层扁平（'./'）；仓库布局中 worker 在 cindy-plugin/、核心在根（'../'）。
let resolveModule;
try {
  resolveModule = require('./resolve-zcode.cjs');
} catch {
  resolveModule = require('../resolve-zcode.cjs');
}
const { probeZCode, listZCodeModels } = resolveModule;

function settingsFilePath() {
  return process.env.ZCODE_ACP_SETTINGS_FILE || path.join(os.homedir(), '.zcode-acp', 'settings.json');
}

function setDefaultModel(model) {
  if (typeof model !== 'string') throw new Error('defaultModel must be a string');
  const trimmed = model.trim();
  const file = settingsFilePath();
  let cfg = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cfg = parsed;
  } catch {
    // no settings file yet
  }
  if (trimmed) cfg.defaultModel = trimmed;
  else delete cfg.defaultModel;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), 'utf8');
  return { defaultModel: cfg.defaultModel || '' };
}

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (req.id === undefined) return;

  try {
    if (req.method === 'detect') {
      const info = probeZCode();
      const isZh = typeof req.params?.locale === 'string' && req.params.locale.toLowerCase().startsWith('zh');
      if (info.available) {
        reply({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            available: true,
            version: info.version,
          },
        });
      } else {
        reply({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            available: false,
            reason: info.reason,
            message: isZh && info.zhMessage ? info.zhMessage : info.message,
          },
        });
      }
      return;
    }

    if (req.method === 'setDefaultModel') {
      const params = req.params || {};
      const result = setDefaultModel(typeof params.model === 'string' ? params.model : '');
      reply({
        jsonrpc: '2.0',
        id: req.id,
        result,
      });
      return;
    }

    if (req.method === 'listModels') {
      // Spawns a throwaway app-server session to read the model list; errors
      // (including timeouts) fall through to the generic -32603 reply below.
      const params = req.params || {};
      const models = await listZCodeModels({
        timeoutMs: typeof params.timeoutMs === 'number' && params.timeoutMs > 0 ? params.timeoutMs : 25000,
      });
      reply({
        jsonrpc: '2.0',
        id: req.id,
        result: { models },
      });
      return;
    }

    reply({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  } catch (err) {
    reply({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32603, message: err && err.message ? err.message : String(err) },
    });
  }
});
