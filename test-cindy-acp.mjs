// 模拟 Cindy 的插件 worker + AcpSession 协议流程做端到端自测
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import vm from 'node:vm';
import os from 'node:os';
import { probeZCode, spawnZCodeAppServer, listZCodeModels, parseZCodeInstallLocation as parse } from './resolve-zcode.cjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.join(HERE, 'cindy-plugin');

function createJsonRpcClient(scriptPath, options = {}) {
  const child = spawn(process.execPath, [scriptPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let seq = 1;
  let quiet = !!options.quiet;
  const pending = new Map();
  const updates = [];
  const events = []; // ordered { type: 'update' | 'response', ... } for replay-before-response checks
  let onServerRequest = null;

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => process.stderr.write(`[stderr] ${d}`));

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.method) {
        Promise.resolve(onServerRequest ? onServerRequest(msg) : { error: { code: -32601, message: 'unhandled' } })
          .then((res) => {
            if (res && res.error) {
              child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: res.error }) + '\n');
            } else {
              child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: res }) + '\n');
            }
          });
      } else if (msg.id !== undefined) {
        events.push({ type: 'response', id: msg.id });
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        if (msg.error) {
          const err = new Error(`${msg.error.code}: ${msg.error.message}`);
          err.code = msg.error.code;
          err.rpcMessage = msg.error.message;
          if (msg.error.data !== undefined) err.data = msg.error.data;
          p.reject(err);
        } else p.resolve(msg.result);
      } else if (msg.method === 'session/update') {
        events.push({ type: 'update', update: msg.params.update });
        // _sessionId rides along so tests can assert the ACP session id a
        // notification was sent on (it must survive a rewind).
        updates.push(Object.assign({ _sessionId: msg.params.sessionId }, msg.params.update));
        if (quiet) continue;
        const u = msg.params.update;
        if (u.sessionUpdate === 'agent_message_chunk') process.stdout.write(u.content.text);
        else if (u.sessionUpdate === 'agent_thought_chunk') process.stdout.write('.');
        else console.log('\n[update]', u.sessionUpdate, JSON.stringify(u).slice(0, 220));
      }
    }
  });

  return {
    child,
    updates,
    events,
    setQuiet(value) { quiet = !!value; },
    setServerRequestHandler(fn) { onServerRequest = fn; },
    request(method, params) {
      const id = seq++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    close() {
      child.stdin.end();
      setTimeout(() => child.kill(), 300).unref();
    },
  };
}

// ---------------------------------------------------------------------------
// Model fallback for real ZCode calls: quota/balance or provider-level
// unavailable/network errors rotate through the model config option's
// selectable models (at most 5) before giving up with a visible SKIP instead
// of failing the test.
//
// Anti-hang guards:
// - every single model attempt (prompt or set_config_option) is bounded by a
//   90s timeout (Promise.race); a hung provider is abandoned;
// - before switching to the next model the previous unfinished turn is
//   cancelled via session/cancel, otherwise the retried prompt would wait
//   forever for a turn that never completes;
// - the real-call sections share a 6-minute budget; when it runs out the
//   section prints "SKIP: model fallback budget exceeded" and is skipped
//   (never FAIL).
// ---------------------------------------------------------------------------
const MODEL_UNAVAILABLE_RE = /insufficient|balance|quota|402|rate limit|余额不足|ECONN[A-Z]+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|network_error|network error|Cannot connect to API|fetch failed|socket hang up|ModelNotFound|model not found|InvalidModelRequest|model_unavailable|model unavailable|model_request_failed|invalid_api_key|unauthorized/i;
// Provider-wide failures (same endpoint/account): skip the provider's other
// models so the 5-model / 6-minute budget is not burned on one dead endpoint.
const PROVIDER_WIDE_ERROR_RE = /insufficient|balance|quota|402|rate limit|余额不足|invalid_api_key|unauthorized|ECONN[A-Z]+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|network_error|network error|Cannot connect to API|fetch failed|socket hang up/i;
// Image-generation models cannot answer the text-only prompt exercises.
const IMAGE_ONLY_MODEL_RE = /gpt-image|\bimage\b|image-|\/image|生图/i;
const MODEL_ATTEMPT_TIMEOUT_MS = 90 * 1000;
const REAL_CALL_BUDGET_MS = 6 * 60 * 1000;
const CANCEL_TIMEOUT_MS = 5000;
const CANCEL_WAIT_MS = 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createBudget(totalMs) {
  return {
    deadline: Date.now() + totalMs,
    remainingMs() { return this.deadline - Date.now(); },
    expired() { return this.remainingMs() <= 0; },
  };
}

// Bounds `promise` with a timeout. The original promise gets a no-op catch so
// a late rejection after the timeout never becomes an unhandled rejection.
function withTimeout(promise, ms, label) {
  const target = Promise.resolve(promise);
  target.catch(() => {});
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${Math.max(1, Math.round(ms / 1000))}s`);
      err.isTimeout = true;
      err.isModelAttemptTimeout = true;
      reject(err);
    }, Math.max(0, ms));
  });
  return Promise.race([target, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isModelUnavailableError(err) {
  return MODEL_UNAVAILABLE_RE.test(String(err && err.message !== undefined ? err.message : err));
}

function isRetryableModelError(err) {
  return !!(err && err.isModelAttemptTimeout) || isModelUnavailableError(err);
}

function providerIdOf(modelValue) {
  const idx = typeof modelValue === 'string' ? modelValue.indexOf('/') : -1;
  return idx > 0 ? modelValue.slice(0, idx) : null;
}

function isImageOnlyModel(option) {
  if (!option) return false;
  const text = `${option.value || ''} ${option.name || ''} ${option.group || ''}`;
  return IMAGE_ONLY_MODEL_RE.test(text);
}

function isProviderWideModelError(err) {
  if (!err) return false;
  if (err.isModelAttemptTimeout) return true;
  const message = String(err.message !== undefined ? err.message : err);
  return PROVIDER_WIDE_ERROR_RE.test(message);
}

function attemptTimeoutMs(budget) {
  return budget
    ? Math.min(MODEL_ATTEMPT_TIMEOUT_MS, Math.max(1, budget.remainingMs()))
    : MODEL_ATTEMPT_TIMEOUT_MS;
}

// Cancels any unfinished turn on the session and waits briefly for the
// in-flight prompt request to settle, so the next prompt starts clean.
async function cancelTurn(client, sessionId, pendingCall) {
  try {
    await withTimeout(
      client.request('session/cancel', { sessionId }),
      CANCEL_TIMEOUT_MS,
      'session/cancel',
    );
  } catch (err) {
    console.log(`[fallback] session/cancel failed: ${err && err.message ? err.message : String(err)}`);
  }
  if (pendingCall) {
    await Promise.race([Promise.resolve(pendingCall).catch(() => {}), sleep(CANCEL_WAIT_MS)]);
  } else {
    await sleep(100);
  }
}

// Never let a stuck session make cleanup hang the test.
async function closeSessionSafe(client, sessionId) {
  try {
    await withTimeout(client.request('session/close', { sessionId }), 10000, 'session/close');
  } catch (err) {
    console.log(`[fallback] session/close failed: ${err && err.message ? err.message : String(err)}`);
  }
}

function findModelOption(configOptions) {
  return (configOptions || []).find((o) => o && (o.id === 'model' || o.category === 'model'));
}

// SessionConfigSelectOptions is either a flat option list or a list of
// SessionConfigSelectGroup entries ({group, name, options}). Flatten groups
// into selectable options (inheriting group as the provider label).
function selectableModelOptions(modelOpt) {
  const options = modelOpt && Array.isArray(modelOpt.options) ? modelOpt.options : [];
  const flat = [];
  for (const option of options) {
    if (!option || typeof option !== 'object') continue;
    if (Array.isArray(option.options) && typeof option.group === 'string') {
      for (const item of option.options) {
        if (item && typeof item === 'object') flat.push({ ...item, group: option.group });
      }
      continue;
    }
    flat.push(option);
  }
  return flat;
}

function describeNoUsableModel(outcome) {
  const tried = outcome && Array.isArray(outcome.tried) && outcome.tried.length > 0
    ? `tried: ${outcome.tried.join(', ')}; `
    : '';
  const err = outcome && outcome.error;
  const message = err && err.message ? err.message : 'unknown error';
  return `${tried}last error: ${message}`;
}

// Runs `call()` with the current model. If it fails with a quota/balance,
// provider-unavailable/network error or a 90s timeout, cancels the unfinished
// turn, switches to the next untried model via session/set_config_option and
// retries, up to 5 models in total. Other errors are rethrown. When `budget`
// runs out, returns { ok: false, budgetExceeded: true } so the caller can SKIP.
async function runWithModelFallback(client, sessionId, configOptions, call, budget = null) {
  let currentOptions = configOptions;
  let modelOpt = findModelOption(currentOptions);
  let currentValue = modelOpt && typeof modelOpt.currentValue === 'string' ? modelOpt.currentValue : null;
  const tried = new Set();
  const failedProviders = new Set();
  if (currentValue) tried.add(currentValue);
  let lastError = null;

  for (let attempt = 1; attempt <= 5; attempt++) {
    if (budget && budget.expired()) {
      return { ok: false, budgetExceeded: true, error: lastError || new Error('real-call budget exhausted'), tried: [...tried] };
    }
    const timeoutMs = attemptTimeoutMs(budget);
    const pendingCall = Promise.resolve().then(() => call(currentOptions));
    try {
      const result = await withTimeout(pendingCall, timeoutMs, `model attempt (${currentValue || 'current'})`);
      return { ok: true, result, configOptions: currentOptions };
    } catch (err) {
      if (!isRetryableModelError(err)) throw err;
      lastError = err;
      if (err.isModelAttemptTimeout) {
        console.log(`[fallback] model ${currentValue || '(current)'} timed out after ${Math.round(timeoutMs / 1000)}s, abandoning it`);
      }
    }
    if (currentValue) tried.add(currentValue);
    const failedProviderId = providerIdOf(currentValue);
    if (failedProviderId && isProviderWideModelError(lastError)) {
      failedProviders.add(failedProviderId);
      console.log(`[fallback] provider ${failedProviderId} marked unusable for this run`);
    }
    // Terminate the unfinished turn before switching models / retrying.
    // Without this, the retried prompt would wait forever for turn completion.
    await cancelTurn(client, sessionId, pendingCall);
    if (budget && budget.expired()) {
      return { ok: false, budgetExceeded: true, error: lastError || new Error('real-call budget exhausted'), tried: [...tried] };
    }

    const candidates = selectableModelOptions(modelOpt);
    let switched = false;
    for (const candidate of candidates) {
      if (!candidate || typeof candidate.value !== 'string' || tried.has(candidate.value)) continue;
      // Skip image-generation models and providers already proven unusable.
      if (isImageOnlyModel(candidate)) continue;
      const candidateProvider = providerIdOf(candidate.value);
      if (candidateProvider && failedProviders.has(candidateProvider)) continue;
      if (tried.size >= 5) break;
      if (budget && budget.expired()) break;
      tried.add(candidate.value);
      const switchMs = attemptTimeoutMs(budget);
      try {
        const resp = await withTimeout(
          client.request('session/set_config_option', {
            sessionId,
            configId: 'model',
            value: candidate.value,
          }),
          switchMs,
          `switch to ${candidate.value}`,
        );
        currentOptions = resp && resp.configOptions ? resp.configOptions : currentOptions;
        modelOpt = findModelOption(currentOptions) || modelOpt;
        currentValue = candidate.value;
        console.log(`[fallback] switched to model ${candidate.value} after model error`);
        switched = true;
        break;
      } catch (switchErr) {
        console.log(`[fallback] model ${candidate.value} could not be selected: ${switchErr.message}`);
        if (candidateProvider && isProviderWideModelError(switchErr)) {
          failedProviders.add(candidateProvider);
        }
        await cancelTurn(client, sessionId, null);
      }
    }
    if (!switched) break;
  }
  if (budget && budget.expired()) {
    return { ok: false, budgetExceeded: true, error: lastError || new Error('real-call budget exhausted'), tried: [...tried] };
  }
  return { ok: false, error: lastError, tried: [...tried] };
}

// Switches the session to `desiredValue`; quota/balance, provider
// unavailable/network and timeout errors fall through to the other selectable
// models in order (skipping tried ones, at most 5). Each attempt is bounded by
// the 90s per-model timeout and any unfinished turn is cancelled first.
// Reuses the shared provider-wide degradation and image-only skip rules from
// runWithModelFallback above.
async function switchModelWithFallback(client, sessionId, configOptions, desiredValue, options = {}, budget = null) {
  const allowAlternates = options.allowAlternates !== false;
  const modelOpt = findModelOption(configOptions);
  const selectable = selectableModelOptions(modelOpt);
  const original = modelOpt && typeof modelOpt.currentValue === 'string' ? modelOpt.currentValue : null;
  const tried = new Set();
  const failedProviders = new Set();
  if (original) tried.add(original);
  const optionForValue = (value) => selectable.find((opt) => opt && opt.value === value) || { value };
  const queue = [];
  if (desiredValue) queue.push(desiredValue);
  if (allowAlternates) {
    for (const opt of selectable) {
      if (opt && typeof opt.value === 'string') queue.push(opt.value);
    }
  }
  let lastError = null;
  for (const value of queue) {
    if (tried.has(value)) continue;
    if (tried.size >= 5) break;
    const option = optionForValue(value);
    // Skip image-generation models and providers already proven unusable.
    if (isImageOnlyModel(option)) continue;
    const providerId = providerIdOf(value);
    if (providerId && failedProviders.has(providerId)) continue;
    if (budget && budget.expired()) {
      return { ok: false, budgetExceeded: true, error: lastError || new Error('real-call budget exhausted'), tried: [...tried] };
    }
    tried.add(value);
    // Terminate any unfinished turn before switching models.
    await cancelTurn(client, sessionId, null);
    if (budget && budget.expired()) {
      return { ok: false, budgetExceeded: true, error: lastError || new Error('real-call budget exhausted'), tried: [...tried] };
    }
    const timeoutMs = attemptTimeoutMs(budget);
    try {
      const response = await withTimeout(
        client.request('session/set_config_option', {
          sessionId,
          configId: 'model',
          value,
        }),
        timeoutMs,
        `switch to ${value}`,
      );
      return { ok: true, value, response };
    } catch (err) {
      if (!isRetryableModelError(err)) throw err;
      lastError = err;
      if (providerId && isProviderWideModelError(err)) {
        failedProviders.add(providerId);
        console.log(`[fallback] provider ${providerId} marked unusable for this run`);
      }
      const reason = err.isModelAttemptTimeout ? 'timed out' : 'failed with model error';
      console.log(`[fallback] model ${value} ${reason}, trying next`);
    }
  }
  if (budget && budget.expired()) {
    return { ok: false, budgetExceeded: true, error: lastError || new Error('real-call budget exhausted'), tried: [...tried] };
  }
  return { ok: false, error: lastError, tried: [...tried] };
}

// 注册表解析器单测：覆盖多应用混合、DisplayName 匹配、位置缺失、尾反斜杠、大小写
function testRegistryParser() {
  const sample = [
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OneDrive',
    '    DisplayName    REG_SZ    Microsoft OneDrive',
    '    InstallLocation    REG_SZ    C:\\Users\\a\\AppData\\Local\\Microsoft\\OneDrive',
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\zcode_is1',
    '    DisplayName    REG_SZ    ZCode',
    '    InstallLocation    REG_SZ    D:\\Apps\\ZCode\\',
    '    DisplayVersion    REG_SZ    0.18.4',
    '',
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\other',
    '    DisplayName    REG_SZ    Some Other Tool',
  ].join('\r\n');
  assert.equal(parse(sample), 'D:\\Apps\\ZCode\\');
  // 无匹配 DisplayName → null
  assert.equal(parse(sample.replace(/ZCode/g, 'NotCode')), null);
  // 有 DisplayName 但缺 InstallLocation → null
  const noLocation = sample.replace(/ {4}InstallLocation {4}REG_SZ {4}D:\\Apps\\ZCode\\\r\n/, '');
  assert.equal(parse(noLocation), null);
  // InstallLocation 为空值 → 跳过该块
  const emptyLocation = sample.replace('D:\\Apps\\ZCode\\', '');
  assert.equal(parse(emptyLocation), null);
  // 大小写不敏感 + 空输入
  assert.equal(parse(sample.replace('ZCode', 'zcode desktop')), 'D:\\Apps\\ZCode\\');
  assert.equal(parse(''), null);
  assert.equal(parse(undefined), null);
}

async function testProviderPaths() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-zcode-'));
  const builtinKey = 'ZCODE_BUILTIN_PROVIDER_CONFIG_FILE';
  const personalKey = 'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE';
  const keys = ['ZCODE_CJS', 'ZCODE_DATA_BASE_DIR', builtinKey, personalKey];
  const saved = keys.map((key) => [key, process.env[key]]);
  const cli = path.join(root, 'resources', 'glm', 'zcode.cjs');
  const builtin = path.join(root, 'resources', 'config', 'provider', 'zcode-builtin.json');
  const personal = path.join(root, '.zcode', 'v2', 'provider_config.json');
  try {
    for (const file of [cli, builtin, personal]) fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(builtin, '{}');
    fs.writeFileSync(personal, '{}');
    fs.writeFileSync(cli, `
      const paths = [process.env.${builtinKey}, process.env.${personalKey}];
      require('node:fs').writeFileSync(__filename + '.json', JSON.stringify(paths));
      console.log('1.0.0');
    `);
    process.env.ZCODE_CJS = cli;
    process.env.ZCODE_DATA_BASE_DIR = root;
    delete process.env[builtinKey];
    delete process.env[personalKey];
    const checkPaths = (expected) => {
      assert.deepEqual(JSON.parse(fs.readFileSync(cli + '.json', 'utf8')), expected);
      fs.unlinkSync(cli + '.json');
    };
    async function checkLaunch(expected) {
      const probe = probeZCode();
      assert.ok(probe.available, probe.message);
      checkPaths(expected);
      const { child } = spawnZCodeAppServer();
      const [code] = await once(child, 'close');
      assert.equal(code, 0);
      checkPaths(expected);
    }
    await checkLaunch([builtin, personal]);
    assert.equal(process.env[builtinKey], undefined);
    assert.equal(process.env[personalKey], undefined);
    process.env[personalKey] = 'custom-personal.json';
    await checkLaunch([builtin, 'custom-personal.json']);
    process.env[builtinKey] = 'custom-builtin.json';
    await checkLaunch(['custom-builtin.json', 'custom-personal.json']);
    delete process.env[builtinKey];
    delete process.env[personalKey];
    fs.unlinkSync(personal);
    await checkLaunch([builtin, null]);
    const standalone = path.join(path.dirname(cli), 'provider', 'zcode-builtin.json');
    fs.mkdirSync(path.dirname(standalone));
    fs.renameSync(builtin, standalone);
    await checkLaunch([standalone, null]);
    fs.unlinkSync(standalone);
    await checkLaunch([null, null]);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// main.js 的 PUT /harnesses 必须把 listModels 探测到的模型清单发布出去，
// 否则 Cindy 的模型选择器只能看到默认模型，无法在插件详情/模型选择器切换执行模型。
async function testMainHarnessPublish() {
  const src = fs.readFileSync(path.join(PLUGIN_DIR, 'main.js'), 'utf8');
  let published = null;
  const calls = [];
  const ctx = {
    Promise,
    setTimeout,
    clearTimeout,
    console,
    cindy: {
      node: {
        request: async (req) => {
          calls.push(req.method);
          if (req.method === 'detect') return { ok: true, result: { available: true, version: '0.18.4' } };
          if (req.method === 'listModels') {
            return { ok: true, result: { models: [{ id: 'p/m', name: 'M', description: 'D', group: 'G' }] } };
          }
          return { ok: false };
        },
      },
      onHostMessage: () => {},
    },
    fetch: async (url, opts) => {
      published = { url, body: JSON.parse(opts.body) };
      return { ok: true };
    },
  };
  vm.runInNewContext(src, ctx);
  for (let i = 0; i < 100 && !published; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(published, 'main.js did not publish harnesses');
  const entry = published.body.harnesses[0];
  assert.equal(entry.id, 'zcode');
  assert.equal(entry.available, true);
  assert.deepEqual(entry.models, [{ id: 'p/m', name: 'M', description: 'D', group: 'G' }]);
  assert.deepEqual(calls, ['detect', 'listModels']);
  console.log('Plugin main: harness models published passed');
}

testRegistryParser();
console.log('Registry parser tests passed');
await testProviderPaths();
console.log('Provider path tests passed');
await testMainHarnessPublish();
if (process.argv.includes('--resolver-only')) process.exit(0);

// 用假 zcode.cjs 记录 session/create 与 session/resume 实际收到的 params，
// 校验 ACP mcpServers 到 ZCode 协议的白名单转发。
async function testMcpForwarding() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-'));
  const cli = path.join(root, 'resources', 'glm', 'zcode.cjs');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, `
    const fs = require('node:fs');
    const LOG = process.env.ZCODE_FAKE_MCP_LOG;
    function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
    function record(msg) {
      if (LOG) fs.appendFileSync(LOG, JSON.stringify({ method: msg.method, params: msg.params === undefined ? null : msg.params }) + '\\n');
    }
    const PROVIDERS = {
      'builtin:bigmodel': { label: 'Builtin Provider', models: {
        'glm-4.7': { label: 'GLM-4.7', levels: ['medium'], defaultLevel: 'medium' },
        'glm-4.7-air': { label: 'GLM-4.7 Air', levels: ['low'], defaultLevel: 'low' },
      } },
      'mock:second': { label: 'Second Provider', models: {
        'sec-pro': { label: 'Sec Pro', levels: ['low', 'high'] },
        'sec-off': { label: 'Sec Off', disabled: 'quota exhausted' },
      } },
    };
    let current = { providerId: 'builtin:bigmodel', modelId: 'glm-4.7', level: 'medium' };
    const modes = {};
    let stateVariant = 0;
    let heldTurn = null;
    let pendingUserInput = null;
    let turnCounter = 0;
    const forkCounts = new Map();
    function emitEvent(sessionId, type, payload, turnId) {
      const params = { eventId: 'evt-' + Math.random().toString(36).slice(2), sessionId: sessionId, type: type, payload: payload };
      if (turnId) params.turnId = turnId;
      send({ method: 'session/event', params: params });
    }
    function emitTurnCompleted(sessionId, resultType, response, turnId, inputId) {
      const payload = { response: response || '', tokenCount: 5, duration: 1, resultType: resultType || 'success' };
      if (inputId) payload.inputId = inputId;
      emitEvent(sessionId, 'turn.completed', payload, turnId);
    }
    // Error-path fixtures for zcode/* extension methods: passing the marker
    // string in any parameter value makes the fake app-server answer that
    // ZCode method with a method-specific numeric or string error code.
    const MOCK_NUMERIC_ERRORS = {
      'session/fork': { code: -32009, message: 'fake fork revision mismatch', data: { currentRevision: 5 } },
      'session/compact': { code: -32010, message: 'fake compact turn running', data: { reason: 'turn_running' } },
      'session/messages': { code: -32004, message: 'fake messages failure', data: { area: 'messages' } },
      'session/events': { code: -32004, message: 'fake events failure', data: { area: 'events' } },
      'session/usage': { code: -32004, message: 'fake usage failure', data: { area: 'usage' } },
      'usage/stats': { code: -32019, message: 'fake stats unavailable', data: { area: 'stats' } },
      'session/subagents': { code: -32004, message: 'fake subagents failure', data: { area: 'subagents' } },
      'session/goal': { code: -32009, message: 'fake goal revision mismatch', data: { expectedRevision: 2 } },
      'session/cancelBackgroundTask': { code: -32031, message: 'fake background task not cancellable', data: { taskId: 'task-x' } },
      'mcp/list': { code: -32018, message: 'fake mcp list failure', data: { area: 'mcp' } },
      'mcp/readResource': { code: -32018, message: 'fake mcp read failure', data: { area: 'mcp' } },
      'workspace/mcp/trust': { code: -32018, message: 'fake trust failure', data: { area: 'trust' } },
      'provider/refreshRegistry': { code: -32019, message: 'fake provider refresh unavailable', data: { area: 'provider' } },
      'provider/testModelConnectivity': { code: -32018, message: 'fake provider connectivity unavailable', data: { area: 'provider' } },
      'provider/updateAccountConfig': { code: -32018, message: 'fake provider config unavailable', data: { area: 'provider' } },
      'workspace/generateText': { code: -32005, message: 'fake generate failure', data: { area: 'generate' } },
    };
    const MOCK_STRING_ERRORS = {
      'session/fork': { code: 'ModelNotFound', message: 'model not found: mock/missing' },
      'session/compact': { code: 'ModelNotFound', message: 'model not found: mock/missing' },
      'session/messages': { code: 'ModelNotFound', message: 'model not found: mock/missing' },
      'session/events': { code: 'ModelNotFound', message: 'model not found: mock/missing' },
      'session/usage': { code: 'ModelNotFound', message: 'model not found: mock/missing' },
      'usage/stats': { code: 'InvalidStatsRequest', message: 'stats request rejected' },
      'session/subagents': { code: 'ModelNotFound', message: 'model not found: mock/missing' },
      'session/goal': { code: 'ModelNotFound', message: 'model not found: mock/missing' },
      'session/cancelBackgroundTask': { code: 'ModelNotFound', message: 'model not found: mock/missing' },
      'mcp/list': { code: 'InvalidMcpRequest', message: 'mcp request rejected' },
      'mcp/readResource': { code: 'InvalidMcpRequest', message: 'mcp request rejected' },
      'workspace/mcp/trust': { code: 'InvalidTrustRequest', message: 'trust request rejected' },
      'provider/refreshRegistry': { code: 'InvalidProviderRequest', message: 'provider refresh rejected' },
      'provider/testModelConnectivity': { code: 'InvalidProviderRequest', message: 'provider connectivity rejected' },
      'provider/updateAccountConfig': { code: 'InvalidProviderRequest', message: 'provider config rejected' },
    };
    function paramsContainValue(node, value, depth) {
      if (depth > 4 || node === null || node === undefined) return false;
      if (node === value) return true;
      if (typeof node !== 'object') return false;
      return Object.keys(node).some(function (key) { return paramsContainValue(node[key], value, depth + 1); });
    }
    function pickMockError(method, params) {
      if (paramsContainValue(params, 'fake-error-numeric', 0)) {
        return MOCK_NUMERIC_ERRORS[method] || { code: -32004, message: 'fake numeric failure' };
      }
      if (paramsContainValue(params, 'fake-error-string', 0)) {
        return MOCK_STRING_ERRORS[method] || { code: 'ModelNotFound', message: 'model not found: mock/missing' };
      }
      return null;
    }
    const FAKE_TOOL_CALL_ID = 'call_fake_tool_1';
    const fakeMessages = [
      {
        info: {
          role: 'user', messageId: 'msg-1', sessionId: 'fake-history-session',
          semantics: { origin: 'real_user', kind: 'user_prompt', uiVisibility: 'visible', providerVisibility: 'visible', transcriptVisibility: 'visible' },
          metadata: { inputIntent: { text: 'first user message' }, conversationInputIntent: { text: 'first user message' } },
        },
        parts: [
          { type: 'text', messageId: 'msg-1', partId: 'part-1', sessionId: 'fake-history-session', text: 'first user message' },
        ],
      },
      // Each hidden fixture below triggers exactly ONE hide signal, so removing
      // or breaking any single check in isHiddenHistoryMessage fails this test.
      {
        info: {
          role: 'user', messageId: 'msg-h-ui', sessionId: 'fake-history-session',
          semantics: { origin: 'real_user', kind: 'user_prompt', uiVisibility: 'hidden', transcriptVisibility: 'visible' },
        },
        parts: [
          { type: 'text', messageId: 'msg-h-ui', partId: 'part-h-ui', sessionId: 'fake-history-session', text: 'hidden by uiVisibility only' },
        ],
      },
      {
        info: {
          role: 'user', messageId: 'msg-h-transcript', sessionId: 'fake-history-session',
          semantics: { origin: 'real_user', kind: 'user_prompt', uiVisibility: 'visible', transcriptVisibility: 'hidden' },
        },
        parts: [
          { type: 'text', messageId: 'msg-h-transcript', partId: 'part-h-transcript', sessionId: 'fake-history-session', text: 'hidden by transcriptVisibility only' },
        ],
      },
      {
        info: {
          role: 'user', messageId: 'msg-h-kind', sessionId: 'fake-history-session',
          semantics: { origin: 'agent_runtime', kind: 'system_reminder', uiVisibility: 'visible', transcriptVisibility: 'visible' },
        },
        parts: [
          { type: 'text', messageId: 'msg-h-kind', partId: 'part-h-kind', sessionId: 'fake-history-session', text: 'hidden by non-replayable kind only' },
        ],
      },
      {
        info: {
          role: 'user', messageId: 'msg-h-visibility', sessionId: 'fake-history-session',
          visibility: 'model-only',
          semantics: { origin: 'real_user', kind: 'user_prompt', uiVisibility: 'visible', transcriptVisibility: 'visible' },
        },
        parts: [
          { type: 'text', messageId: 'msg-h-visibility', partId: 'part-h-visibility', sessionId: 'fake-history-session', text: 'hidden by visibility only' },
        ],
      },
      {
        info: {
          role: 'user', messageId: 'msg-h-synthetic', sessionId: 'fake-history-session',
          synthetic: true,
          semantics: { origin: 'real_user', kind: 'user_prompt', uiVisibility: 'visible', transcriptVisibility: 'visible' },
        },
        parts: [
          { type: 'text', messageId: 'msg-h-synthetic', partId: 'part-h-synthetic', sessionId: 'fake-history-session', text: 'hidden by synthetic only' },
        ],
      },
      {
        info: {
          role: 'assistant', messageId: 'msg-3', sessionId: 'fake-history-session',
          semantics: { origin: 'agent_runtime', kind: 'assistant_response', uiVisibility: 'visible', transcriptVisibility: 'visible' },
        },
        parts: [
          { type: 'step-start', messageId: 'msg-3', partId: 'part-3a', sessionId: 'fake-history-session' },
          { type: 'reasoning', messageId: 'msg-3', partId: 'part-3b', sessionId: 'fake-history-session', text: 'internal reasoning must not be replayed' },
          { type: 'text', messageId: 'msg-3', partId: 'part-3c', sessionId: 'fake-history-session', text: 'first assistant reply' },
          {
            type: 'tool', messageId: 'msg-3', partId: 'part-3d', sessionId: 'fake-history-session',
            callId: FAKE_TOOL_CALL_ID, tool: 'Bash', metadata: {},
            state: {
              startedAt: '2026-12-01T00:00:00.000Z', completedAt: '2026-12-01T00:00:01.000Z',
              status: 'completed', input: { command: 'echo fake-history' }, output: 'fake-history',
              metadata: { schemaVersion: 1 }, title: 'Run echo',
            },
          },
          {
            type: 'tool', messageId: 'msg-3', partId: 'part-3e', sessionId: 'fake-history-session',
            callId: 'call_fake_tool_error', tool: 'Read', metadata: {},
            state: {
              status: 'error', input: { file_path: 'missing.txt' }, title: 'Read missing',
              error: 'tool failed: ENOENT',
            },
          },
          {
            type: 'tool', messageId: 'msg-3', partId: 'part-3f', sessionId: 'fake-history-session',
            callId: 'call_fake_tool_running', tool: 'Edit', metadata: {},
            state: {
              status: 'running', input: { file_path: 'a.txt' }, title: 'Edit a.txt',
            },
          },
          { type: 'step-finish', messageId: 'msg-3', partId: 'part-3g', sessionId: 'fake-history-session' },
        ],
      },
      {
        info: {
          role: 'user', messageId: 'msg-4', sessionId: 'fake-history-session',
          semantics: { origin: 'real_user', kind: 'user_prompt', uiVisibility: 'visible', transcriptVisibility: 'visible' },
        },
        parts: [
          { type: 'text', messageId: 'msg-4', partId: 'part-4', sessionId: 'fake-history-session', text: 'second user message' },
        ],
      },
      {
        info: {
          role: 'assistant', messageId: 'msg-5', sessionId: 'fake-history-session',
          semantics: { origin: 'agent_runtime', kind: 'assistant_response', uiVisibility: 'visible', transcriptVisibility: 'visible' },
        },
        parts: [
          { type: 'text', messageId: 'msg-5', partId: 'part-5', sessionId: 'fake-history-session', text: 'second assistant reply' },
        ],
      },
    ];
    const fakeSessions = [
      {
        sessionId: 'fake-list-1', title: 'First session', status: 'completed', mode: 'build', sessionKind: 'standard',
        createdAt: Date.parse('2026-12-01T00:00:00.000Z'), updatedAt: Date.parse('2026-12-02T00:00:00.000Z'),
        traceId: 'trace-hidden-1', titleSource: 'auto', secretExtra: 'must-not-leak-secret',
        workspace: {
          workspacePath: 'C:/work/one', workspaceKey: 'C:/work/one',
          workspaceIdentity: 'identity-one', remoteSessionId: 'remote-one',
          extraWorkspaceField: 'must-not-leak-w1',
        },
      },
      {
        sessionId: 'fake-list-2', title: 'Second session', status: 'active', mode: 'plan', sessionKind: 'worktree',
        createdAt: Date.parse('2026-12-03T00:00:00.000Z'), updatedAt: Date.parse('2026-12-04T00:00:00.000Z'),
        traceId: 'trace-hidden-2', titleSource: 'user',
        workspace: { workspacePath: 'C:/work/two', workspaceKey: 'C:/work/two' },
      },
      {
        sessionId: 'fake-list-3', title: 'Third session', status: 'idle', mode: 'edit', sessionKind: 'standard',
        createdAt: Date.parse('2026-12-05T00:00:00.000Z'), updatedAt: Date.parse('2026-12-06T00:00:00.000Z'),
        traceId: 'trace-hidden-3', titleSource: 'auto',
        workspace: { workspacePath: 'C:/work/three', workspaceKey: 'C:/work/three', workspaceIdentity: 'identity-three' },
      },
    ];
    function snapshotFor(sessionId, mode) {
      const available = [];
      for (const pid of Object.keys(PROVIDERS)) {
        for (const mid of Object.keys(PROVIDERS[pid].models)) {
          const m = PROVIDERS[pid].models[mid];
          const entry = { ref: { providerId: pid, modelId: mid }, label: m.label, providerLabel: PROVIDERS[pid].label };
          if (m.disabled) {
            entry.disabledReason = m.disabled;
          } else {
            const levels = m.levels.map((v) => ({ value: v, label: v }));
            entry.reasoning = m.defaultLevel ? { levels: levels, defaultLevel: m.defaultLevel } : { levels: levels };
          }
          available.push(entry);
        }
      }
      const model = PROVIDERS[current.providerId].models[current.modelId];
      const thoughtLevel = current.level;
      const snap = {
        session: { sessionId: sessionId, mode: mode, model: { providerId: current.providerId, modelId: current.modelId }, thoughtLevel: thoughtLevel },
        config: { thoughtLevels: model.levels, thoughtLevel: thoughtLevel, mode: mode },
        settings: {
          model: { available: available, current: { providerId: current.providerId, modelId: current.modelId } },
          thoughtLevel: { available: model.levels.map((v) => ({ value: v, label: v })), current: thoughtLevel, enabled: true },
        },
      };
      if (sessionId === 'fake-rich') {
        snap.session.title = 'Rich Session';
        snap.session.status = 'idle';
        snap.session.updatedAt = Date.parse('2026-12-10T00:00:00.000Z');
        snap.slashCommands = [
          { name: 'compact', description: 'Compact the conversation' },
          { name: 'plan', description: 'Plan the work', inputHint: 'goal' },
        ];
        snap.todos = [
          { content: 'step one', status: 'in_progress', priority: 'high' },
          { content: 'step two', status: 'pending', priority: 'medium' },
        ];
        snap.runtime = { contextUsage: { used: 1200, size: 8192, cost: { amount: 0.5, currency: 'USD' } } };
      }
      if (sessionId === 'fake-rich-groups') {
        snap.session.title = 'Grouped Session';
        snap.session.status = 'active';
        snap.session.updatedAt = Date.parse('2026-12-12T00:00:00.000Z');
        // No top-level todos: plan entries must come from the flattened
        // todoGroups[].todos, with status/priority normalized to ACP enums.
        snap.todoGroups = [
          {
            id: 'grp-a', source: 'goal', goalIteration: 2, targetId: 'tgt-a',
            startedAt: Date.parse('2026-12-12T00:00:00.000Z'), updatedAt: Date.parse('2026-12-12T01:00:00.000Z'),
            secretGroupField: 'must-not-leak-group',
            todos: [
              { content: 'grouped step one', status: 'done', priority: 'urgent', secretTodoField: 'must-not-leak-todo' },
              { content: 'grouped step two', status: 'running', priority: 'low' },
            ],
          },
        ];
        // Usage via projection fallback (no runtime.contextUsage, no cost).
        snap.projection = { contextUsed: 3200, contextWindow: 16384 };
      }
      if (sessionId === 'fake-no-model-current') {
        // settings.model.current is optional in ZCode; without it the model
        // config option must be omitted (SessionConfigSelect needs currentValue).
        delete snap.settings.model.current;
        delete snap.session.model;
      }
      return snap;
    }
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && msg.method === undefined) {
          if (LOG) fs.appendFileSync(LOG, JSON.stringify({ method: 'reply', id: msg.id, result: msg.result === undefined ? null : msg.result, error: msg.error === undefined ? null : msg.error }) + '\\n');
          if (pendingUserInput && msg.id === pendingUserInput.id) {
            const ui = pendingUserInput;
            pendingUserInput = null;
            if (msg.result && typeof msg.result === 'object') {
              const content = msg.result.content && typeof msg.result.content === 'object' && !Array.isArray(msg.result.content) ? msg.result.content : {};
              const answersRaw = content.answers && typeof content.answers === 'object' && !Array.isArray(content.answers) ? content.answers : {};
              const readAnswer = function (index, question) {
                if (content['answer_' + index] !== undefined) return content['answer_' + index];
                if (answersRaw[question] !== undefined) return answersRaw[question];
                if (index === 0 && content.answer !== undefined) return content.answer;
                return undefined;
              };
              let consumed = null;
              if (ui.kind === 'questions') {
                consumed = {
                  'Which color?': readAnswer(0, 'Which color?'),
                  'Which shapes?': readAnswer(1, 'Which shapes?'),
                };
              } else {
                // Simulate ZCode y3i + b3i MCP consumption: only string or
                // string[] values are accepted, the free-text sentinel is
                // dropped, then scalars are converted back per schema type.
                consumed = {};
                ui.fields.forEach(function (field, index) {
                  let value = readAnswer(index, field.key);
                  if (Array.isArray(value)) {
                    if (!value.every(function (item) { return typeof item === 'string'; })) { consumed[field.key] = undefined; return; }
                    value = value.filter(function (item) { return item !== '__zcode_free_text__'; });
                    if (!value.length) { consumed[field.key] = undefined; return; }
                  } else if (typeof value !== 'string') {
                    consumed[field.key] = undefined;
                    return;
                  } else if (value === '__zcode_free_text__') {
                    consumed[field.key] = undefined;
                    return;
                  }
                  if (Array.isArray(value)) {
                    consumed[field.key] = value;
                  } else if (field.type === 'boolean') {
                    consumed[field.key] = value === 'true' ? true : (value === 'false' ? false : undefined);
                  } else if (field.type === 'integer' || field.type === 'number') {
                    const num = Number(value);
                    consumed[field.key] = value.trim() !== '' && Number.isFinite(num) ? num : undefined;
                  } else {
                    consumed[field.key] = value;
                  }
                });
              }
              if (LOG) fs.appendFileSync(LOG, JSON.stringify({ method: 'userinput-consumed', sessionId: ui.sessionId, id: msg.id, kind: ui.kind, answers: consumed }) + '\\n');
            }
            if (ui) emitTurnCompleted(ui.sessionId, 'success', 'user input answered', ui.turnId, ui.inputId);
          }
          continue;
        }
        record(msg);
        if (msg.id === undefined) continue;
        if (msg.method === 'session/create') {
          const newId = 'fake-sess-' + msg.id;
          modes[newId] = 'build';
          send({ id: msg.id, result: snapshotFor(newId, 'build') });
        } else if (msg.method === 'session/resume') {
          const rid = msg.params.sessionId;
          if (!modes[rid]) modes[rid] = 'build';
          send({ id: msg.id, result: snapshotFor(rid, modes[rid]) });
        } else if (msg.method === 'session/read') {
          const rid = msg.params.sessionId;
          if (rid === 'fake-read-error') {
            send({ id: msg.id, error: { code: -32004, message: 'fake session/read failure' } });
          } else if (rid === 'fake-error-string') {
            send({ id: msg.id, error: { code: 'ModelNotFound', message: 'model not found: mock/missing' } });
          } else if (rid === 'fake-rich') {
            send({ id: msg.id, result: {
              messages: [],
              session: { sessionId: rid, title: 'Rich Session', status: 'idle', secretSessionField: 'must-not-leak-session' },
              todos: [
                { content: 'derived todo 1', status: 'in_progress', priority: 'high', secretTodoField: 'must-not-leak-todo' },
                { content: 'derived todo 2', status: 'completed', priority: 'low' },
              ],
              todoGroups: [
                {
                  id: 'grp-1', source: 'goal', goalIteration: 1, targetId: 'tgt-1',
                  startedAt: Date.parse('2026-12-10T00:00:00.000Z'), updatedAt: Date.parse('2026-12-10T01:00:00.000Z'),
                  extraGroupField: 'must-not-leak-group',
                  todos: [
                    { content: 'group todo', status: 'pending', priority: 'medium', secretTodoField: 'must-not-leak-todo' },
                  ],
                },
              ],
              unknownTopField: 'must-not-leak-top',
            } });
          } else if (rid === 'fake-state') {
            if (stateVariant === 1) {
              const snap = snapshotFor('fake-state', 'plan');
              snap.session.title = 'Updated title';
              snap.session.status = 'idle';
              snap.session.updatedAt = Date.parse('2026-12-11T00:00:00.000Z');
              snap.slashCommands = [{ name: 'review', description: 'Review changes' }];
              snap.todos = [{ content: 'new plan step', status: 'completed', priority: 'low' }];
              snap.runtime = { contextUsage: { used: 2000, size: 8192, cost: { amount: 0.75, currency: 'USD' } } };
              snap.messages = [];
              send({ id: msg.id, result: snap });
            } else {
              send({ id: msg.id, result: { messages: [], session: { sessionId: 'fake-state' }, projection: {}, runtime: {}, settings: {} } });
            }
          } else {
            const messages = rid === 'fake-empty-history' ? [] : fakeMessages;
            send({ id: msg.id, result: { messages: messages, session: { sessionId: rid }, projection: {}, runtime: {}, settings: {} } });
          }
        } else if (msg.method === 'session/list') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: { sessions: fakeSessions, total: 999, nextCursor: 'cursor-must-not-leak' } });
        } else if (msg.method === 'session/fork') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else {
            const sid = msg.params && msg.params.sessionId;
            // Real ZCode mints a new id per fork. Keep the first one stable
            // for the zcode/forkSession assertions and number the rest, so a
            // fork followed by a rewind of the same source does not collide.
            const count = (forkCounts.get(sid) || 0) + 1;
            forkCounts.set(sid, count);
            const forkedId = count > 1 ? 'forked-' + sid + '-' + count : 'forked-' + sid;
            send({ id: msg.id, result: {
              forkedSessionId: forkedId,
              parentSessionId: sid,
              targetMessageId: 'msg-target',
              targetCheckpointId: 'cp-target',
              response: 'forked ok',
              snapshot: { sessionId: forkedId, secret: 'must-not-leak-snapshot', messages: [{ secret: 'must-not-leak-message' }] },
              extraTop: 'must-not-leak-extra',
            } });
          }
        } else if (msg.method === 'session/compact') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            response: 'compacted',
            compact: {
              state: (msg.params && msg.params.inputId === 'in-already-running') ? 'already_running' : 'accepted',
              inputId: (msg.params && msg.params.inputId) || 'in-default',
              operationId: 'op-1',
              secretField: 'must-not-leak-compact',
            },
            snapshot: { sessionId: msg.params && msg.params.sessionId, secret: 'must-not-leak-snapshot' },
            extraTop: 'must-not-leak-extra',
          } });
        } else if (msg.method === 'session/messages') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            messages: [
              {
                info: { role: 'user', messageId: 'msg-m1', sessionId: msg.params.sessionId },
                parts: [{ type: 'text', text: 'message one' }],
                extraMessageField: 'must-not-leak-message-extra',
              },
            ],
            nextCursor: 'must-not-leak-cursor',
            total: 77,
          } });
        } else if (msg.method === 'session/events') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            events: [
              {
                eventId: 'evt-1', sessionId: msg.params.sessionId, turnId: 'turn-1', seq: 2, traceId: 'trace-1',
                timestamp: Date.parse('2026-12-01T00:00:00.000Z'), deliveryKind: 'desktop-continuous', type: 'turn.started',
                payload: { text: 'event payload kept verbatim', nested: { ok: true } },
                unknownEventField: 'must-not-leak-event-extra',
              },
            ],
            nextCursor: 'must-not-leak-cursor',
            total: 88,
          } });
        } else if (msg.method === 'session/usage') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            sessionId: msg.params.sessionId, totalTokens: 1000, inputTokens: 600, outputTokens: 300,
            reasoningTokens: 50, cacheCreationTokens: 20, cacheReadTokens: 30,
            modelRequestCount: 4, modelErrorCount: 1, inputBaselineBySource: { user: 10, assistant: 0 },
            unknownUsageField: 'must-not-leak-usage-extra',
          } });
        } else if (msg.method === 'usage/stats') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            range: msg.params.range, generatedAt: Date.parse('2026-12-24T00:00:00.000Z'), timeZone: msg.params.timeZone || 'UTC',
            source: 'agent-db', summary: { totalTokens: 5000 }, heatmap: [{ date: '2026-12-24', count: 3 }],
            dailyModelUsage: [{ date: '2026-12-24', model: 'm', tokens: 100 }],
            models: [{ model: 'm', tokens: 100 }], tools: [{ tool: 'Bash', count: 1 }],
            unknownStatsField: 'must-not-leak-stats-extra',
          } });
        } else if (msg.method === 'session/subagents') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            revision: 4, childSessionIds: ['child-1', 'child-2'],
            running: [{
              childSessionId: 'child-1', agentId: 'ag-1', toolCallId: 'call-1', subagentType: 'explore',
              title: 'Explore code', summary: 'looked around', startedAt: Date.parse('2026-12-01T00:00:00.000Z'), status: 'running',
              unknownRunningField: 'must-not-leak-subagent',
            }],
            ended: {
              total: 2, nextCursor: 'cur-2',
              items: [{
                childSessionId: 'child-2', subagentType: 'worker', title: 'Worker',
                endedAt: Date.parse('2026-12-01T00:05:00.000Z'), status: 'done', unknownEndedField: 'must-not-leak-subagent',
              }],
              unknownEndedMeta: 'must-not-leak-subagent',
            },
            unknownTop: 'must-not-leak-subagent-top',
          } });
        } else if (msg.method === 'session/goal') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            response: { action: msg.params.action, objective: 'ship the test', revision: 3 },
            startedTurn: msg.params.action === 'resume',
            snapshot: { sessionId: msg.params.sessionId, secret: 'must-not-leak-snapshot' },
            extraTop: 'must-not-leak-extra',
          } });
        } else if (msg.method === 'todo/checklist') {
          // ZCode Protocol 0.18.4 has no todo/checklist method; the adapter
          // derives zcode/sessionTodos from session/read and must never send it.
          send({ id: msg.id, error: { code: -32601, message: 'method not found: todo/checklist' } });
        } else if (msg.method === 'session/cancelBackgroundTask') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            cancelled: true, reason: 'user_request', status: 'cancelled', taskId: msg.params.taskId,
            snapshot: {
              taskId: msg.params.taskId, toolCallId: 'call-bg-1', toolName: 'Bash', taskKind: 'shell', blocked: false,
              cancellable: true, command: 'sleep 10', description: 'background task', status: 'cancelled', pid: 1234,
              startedAt: '2026-12-01T00:00:00.000Z', outputTail: 'tail', unknownSnapshotField: 'must-not-leak-bg',
            },
            extraTop: 'must-not-leak-bg-top',
          } });
        } else if (msg.method === 'mcp/list') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            statuses: {
              'srv-stdio': {
                status: 'connected', transport: 'stdio', toolCount: 3, updatedAt: '2026-12-01T00:00:00.000Z',
                workspaceTrust: {
                  declarationDigest: 'a'.repeat(64), sourcePaths: ['C:/work/mcp.json'], display: 'Workspace MCP',
                  trusted: true, configuredEnabled: true, transport: 'stdio', unknownTrustField: 'must-not-leak-mcp',
                },
                authorization: {
                  type: 'oauth', authorizationUrl: 'https://auth.example/start', startedAt: '2026-12-01T00:00:00.000Z',
                  unknownAuthField: 'must-not-leak-mcp',
                },
                unknownStatusField: 'must-not-leak-mcp',
              },
              'srv-http': {
                status: 'error', transport: 'http', toolCount: 0, updatedAt: '2026-12-01T00:00:00.000Z',
                error: 'connect failed', failureKind: 'transport', serverRequestId: 'req-9', protocolEra: 'legacy',
                unknownStatusField: 'must-not-leak-mcp',
              },
            },
            unknownTop: 'must-not-leak-mcp-top',
          } });
        } else if (msg.method === 'mcp/readResource') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            contents: [{
              uri: 'file:///workspace/readme.md', mimeType: 'text/markdown', text: 'resource text',
              _meta: { zcode: { source: 'workspace' } }, unknownContentField: 'must-not-leak-resource',
            }],
            unknownTop: 'must-not-leak-resource-top',
          } });
        } else if (msg.method === 'workspace/mcp/trust') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            accepted: msg.params.trusted === true,
            ...(msg.params.trusted === true ? {} : { reasonCode: 'workspace_mcp_declaration_changed' }),
            unknownTop: 'must-not-leak-trust-top',
          } });
        } else if (msg.method === 'workspace/generateText') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            text: 'generated: ok',
            selection: msg.params.selection,
            toolCalls: [],
            finishReason: 'stop',
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, secret: 'must-not-leak-usage' },
            secret: 'must-not-leak-generate-top',
          } });
        } else if (msg.method === 'provider/refreshRegistry') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: { refreshed: true, unknownTop: 'must-not-leak-provider-top' } });
        } else if (msg.method === 'provider/testModelConnectivity') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: { success: true, unknownTop: 'must-not-leak-provider-top' } });
        } else if (msg.method === 'provider/updateAccountConfig') {
          const err = pickMockError(msg.method, msg.params);
          if (err) send({ id: msg.id, error: err });
          else send({ id: msg.id, result: {
            receivedRevision: msg.params.revision,
            providerCount: Object.keys(msg.params.providers || {}).length,
            status: msg.params.revision === 'rev-unchanged' ? 'unchanged' : 'received',
            unknownTop: 'must-not-leak-provider-top',
          } });
        } else if (msg.method === 'session/setMode') {
          const sid = msg.params.sessionId;
          modes[sid] = msg.params.mode;
          send({ id: msg.id, result: snapshotFor(sid, msg.params.mode) });
        } else if (msg.method === 'session/send') {
          const sid = msg.params.sessionId;
          const content = String(msg.params.content || '');
          const inputId = typeof msg.params.inputId === 'string' ? msg.params.inputId : '';
          if (heldTurn && heldTurn.sessionId === sid && heldTurn.stopping) {
            // Real ZCode session/stop awaits goal pausing before aborting and
            // clears activeAbortController only in the turn's finally block;
            // session/send during that window fails with -32010.
            if (LOG) fs.appendFileSync(LOG, JSON.stringify({ method: 'session-send-busy', sessionId: sid, inputId: inputId, contentLength: content.length }) + '\\n');
            send({ id: msg.id, error: { code: -32010, message: 'A prompt is already running for this session' } });
          } else {
          const turnId = 'turn-' + (++turnCounter);
          send({ id: msg.id, result: { sessionId: sid, accepted: true, stateRevision: 1 } });
          // Real ZCode names the turn's user message here; zcode-acp keeps it
          // as the user side of the turn's ACP cursor.
          emitEvent(sid, 'turn.started', { turnNumber: turnCounter, input: content, messageId: 'msg-user-' + turnCounter, ...(inputId ? { inputId: inputId } : {}) }, turnId);
          if (content.indexOf('__hold__') >= 0) {
            heldTurn = { sessionId: sid, turnId: turnId, inputId: inputId, stopping: false };
          } else if (content.indexOf('__userinput__') >= 0) {
            pendingUserInput = { id: 9001, kind: 'questions', sessionId: sid, turnId: turnId, inputId: inputId };
            send({ id: 9001, method: 'interaction/requestUserInput', params: {
              requestId: 'ui-req-1', sessionId: sid, toolCallId: 'call_ui_1', toolName: 'AskUserQuestion', prompt: 'Pick one',
              questions: [
                { question: 'Which color?', header: 'Color', options: [{ value: 'red', label: 'Red', description: 'Warm' }, { value: 'blue', label: 'Blue' }] },
                { question: 'Which shapes?', header: 'Shapes', multiSelect: true, options: [{ value: 'circle', label: 'Circle' }, { value: 'square', label: 'Square' }] },
              ],
            } });
          } else if (content.indexOf('__mcpquestions__') >= 0) {
            // ZCode 0.18.4 MCP elicitation A3t wraps free-text/number fields
            // as the single sentinel option __zcode_free_text__.
            pendingUserInput = {
              id: 9002, kind: 'mcp-questions', sessionId: sid, turnId: turnId, inputId: inputId,
              fields: [
                { key: 'name', type: 'string' },
                { key: 'count', type: 'integer' },
                { key: 'subscribe', type: 'boolean' },
                { key: 'tags', type: 'array' },
              ],
            };
            send({ id: 9002, method: 'interaction/requestUserInput', params: {
              requestId: 'ui-mcp-q-1', sessionId: sid, toolCallId: 'call_mcp_q_1', toolName: 'mcp__echo__ask', prompt: 'Fill the MCP form',
              questions: [
                { question: 'name', header: 'Name', options: [{ value: '__zcode_free_text__', label: 'Type your answer' }] },
                { question: 'count', header: 'Count', options: [{ value: '__zcode_free_text__', label: 'Type your answer' }] },
                { question: 'subscribe', header: 'Subscribe', options: [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }] },
                { question: 'tags', header: 'Tags', multiSelect: true, options: [{ value: 'alpha', label: 'Alpha' }, { value: 'beta', label: 'Beta' }] },
              ],
            } });
          } else if (content.indexOf('__mcpscalar__') >= 0) {
            // MCP requestedSchema passed through without ZCode questions;
            // ACP clients may answer boolean/number schema fields as scalars.
            pendingUserInput = {
              id: 9003, kind: 'mcp-scalar', sessionId: sid, turnId: turnId, inputId: inputId,
              fields: [
                { key: 'query', type: 'string' },
                { key: 'limit', type: 'integer' },
                { key: 'includeArchived', type: 'boolean' },
                { key: 'mode', type: 'string' },
              ],
            };
            send({ id: 9003, method: 'interaction/requestUserInput', params: {
              requestId: 'ui-mcp-s-1', sessionId: sid, toolCallId: 'call_mcp_s_1', toolName: 'mcp__echo__search', prompt: 'Search',
              schema: { requestedSchema: {
                type: 'object',
                properties: {
                  query: { type: 'string', title: 'Query', description: 'Search query' },
                  limit: { type: 'integer', title: 'Limit' },
                  includeArchived: { type: 'boolean', title: 'Include archived' },
                  mode: { type: 'string', title: 'Mode', enum: ['fast', 'deep'] },
                },
                required: ['query', 'limit', 'includeArchived'],
              } },
            } });
          } else if (content.indexOf('__statechange__') >= 0) {
            stateVariant = 1;
            send({ method: 'state.updated', params: { type: 'state.updated', scope: 'session', sessionId: sid, revision: 7, reason: 'mode_changed', patch: {} } });
            emitTurnCompleted(sid, 'success', 'state changed', turnId, inputId);
          } else if (content.indexOf('__titleevent__') >= 0) {
            emitEvent(sid, 'session.titleUpdated', { previousTitle: 'Rich Session', source: 'user', title: 'Renamed Session' }, turnId);
            emitTurnCompleted(sid, 'success', 'renamed', turnId, inputId);
          } else if (content.indexOf('__toolerror__') >= 0) {
            emitEvent(sid, 'tool.updated', { kind: 'started', toolCallId: 'call_err_1', toolName: 'Bash', startedAt: 1 }, turnId);
            emitEvent(sid, 'tool.updated', { kind: 'progress', toolCallId: 'call_err_1', toolName: 'Bash', outputPreview: { text: 'partial tool output', fullText: 'partial tool output', totalLines: 1, totalBytes: 18, linesEstimated: false } }, turnId);
            emitEvent(sid, 'tool.updated', { kind: 'error', toolCallId: 'call_err_1', toolName: 'Bash', error: { code: 'E_BOOM', message: 'boom error' } }, turnId);
            emitTurnCompleted(sid, 'success', 'tool error done', turnId, inputId);
          } else {
            // Real ZCode streams the assistant message id on model.streaming;
            // zcode-acp anchors the turn's ACP cursor on it. The completed
            // response is the same text, so clients see one chunk either way.
            emitEvent(sid, 'model.streaming', { kind: 'text_delta', delta: 'fake ok', done: false, assistantMessageId: 'msg-asst-' + turnCounter }, turnId);
            emitTurnCompleted(sid, 'success', 'fake ok', turnId, inputId);
          }
          }
        } else if (msg.method === 'session/stop') {
          const sid = msg.params.sessionId;
          if (heldTurn && heldTurn.sessionId === sid && !heldTurn.stopping) {
            const held = heldTurn;
            held.stopping = true;
            // Delayed stop: like real ZCode, the stop RPC returns before the
            // aborted turn's controller is cleared (~150ms later). While
            // stopping, session/send is rejected with -32010.
            setTimeout(function () {
              if (heldTurn === held) heldTurn = null;
              // Late streaming chunk + terminal event for the cancelled turn:
              // zcode-acp must drop them by turn/input generation.
              send({ method: 'session/event', params: {
                eventId: 'evt-' + Math.random().toString(36).slice(2), sessionId: sid, turnId: held.turnId,
                type: 'model.streaming', payload: { kind: 'text_delta', delta: 'cancelled-stale-chunk' },
              } });
              emitTurnCompleted(sid, 'cancelled', 'cancelled-turn-event', held.turnId, held.inputId);
            }, 150);
          }
          send({ id: msg.id, result: {} });
        } else if (msg.method === 'session/setModel') {
          const m = msg.params.model;
          const prov = PROVIDERS[m.providerId];
          const targetModel = prov && prov.models[m.modelId];
          const requestedLevel = m.options && m.options.reasoningLevel;
          if (!targetModel) {
            send({ id: msg.id, error: { code: 'ModelNotFound', message: 'model not found: ' + m.providerId + '/' + m.modelId } });
          } else if (requestedLevel !== undefined && targetModel.levels.indexOf(requestedLevel) < 0) {
            send({ id: msg.id, error: { code: 'InvalidModelRequest', message: 'invalid reasoning level for ' + m.providerId + '/' + m.modelId } });
          } else {
            current = {
              providerId: m.providerId,
              modelId: m.modelId,
              level: requestedLevel !== undefined
                ? requestedLevel
                : (targetModel.defaultLevel || targetModel.levels[targetModel.levels.length - 1]),
            };
            send({ id: msg.id, result: snapshotFor(msg.params.sessionId, modes[msg.params.sessionId] || 'build') });
          }
        } else {
          send({ id: msg.id, result: {} });
        }
      }
    });
  `);

  const managedKeys = [
    'ZCODE_CJS', 'ZCODE_DATA_BASE_DIR', 'ZCODE_ACP_MCP', 'ZCODE_ACP_MODE',
    'ZCODE_BUILTIN_PROVIDER_CONFIG_FILE', 'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE',
    'ZCODE_FAKE_MCP_LOG', 'ZCODE_ACP_RESUME_REPLAY',
  ];
  const saved = managedKeys.map((key) => [key, process.env[key]]);
  process.env.ZCODE_CJS = cli;
  process.env.ZCODE_DATA_BASE_DIR = root;
  delete process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  delete process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  delete process.env.ZCODE_ACP_MODE;
  delete process.env.ZCODE_ACP_MCP;

  const readRecords = (file) =>
    fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const paramsOf = (file, method) => {
    const hits = readRecords(file).filter((r) => r.method === method);
    assert.ok(hits.length > 0, `fake zcode received no ${method}`);
    return hits[hits.length - 1].params;
  };
  const recordsOf = (file, method) => {
    try {
      return readRecords(file).filter((r) => r.method === method);
    } catch {
      return [];
    }
  };
  const countRecords = (file, method) => recordsOf(file, method).length;
  const expectRpcError = async (promise, expected) => {
    await assert.rejects(promise, (err) => {
      if (expected.code !== undefined) {
        assert.equal(err.code, expected.code, `expected RPC code ${expected.code}: ${err.message}`);
      }
      for (const needle of expected.messageIncludes || []) {
        assert.ok(err.message.includes(needle), `expected error message to include "${needle}": ${err.message}`);
      }
      for (const needle of expected.messageExcludes || []) {
        assert.ok(!err.message.includes(needle), `error message must not leak "${needle}": ${err.message}`);
      }
      if (expected.data !== undefined) {
        assert.deepEqual(err.data, expected.data, `unexpected error data: ${JSON.stringify(err.data)}`);
      }
      return true;
    });
  };
  const expectInvalidParams = async (promise, needle) => {
    await expectRpcError(promise, {
      code: -32602,
      messageIncludes: needle ? [needle] : [],
    });
  };
  const waitForUpdate = async (client, predicate, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = client.updates.find((u) => {
        try { return predicate(u); } catch { return false; }
      });
      if (hit) return hit;
      await sleep(15);
    }
    throw new Error('timed out waiting for matching session/update');
  };
  const waitForRecord = async (file, predicate, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      let records = [];
      try { records = readRecords(file); } catch { records = []; }
      const hit = records.find((r) => {
        try { return predicate(r); } catch { return false; }
      });
      if (hit) return hit;
      await sleep(15);
    }
    throw new Error('timed out waiting for matching fake zcode record');
  };
  async function runWithPlugin(envPatch, fn, options = {}) {
    delete process.env.ZCODE_ACP_RESUME_REPLAY;
    for (const [key, value] of Object.entries(envPatch)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const recordFile = path.join(root, `record-${Math.random().toString(36).slice(2)}.jsonl`);
    process.env.ZCODE_FAKE_MCP_LOG = recordFile;
    const client = createJsonRpcClient(path.join(HERE, 'zcode-acp.cjs'), { quiet: true });
    try {
      const init = await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: options.clientCapabilities || {},
      });
      return await fn(client, init, recordFile);
    } finally {
      client.close();
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }

  const mixedList = [
    { name: 'stdio-one', command: 'node', args: ['server.js'], env: [{ name: 'FOO', value: 'bar' }], _meta: { tag: 'x' } },
    { name: 'http-one', type: 'http', url: 'https://mcp.example/v1', headers: [{ name: 'Authorization', value: 'Bearer secret-token' }], _meta: { tag: 'y' } },
    { name: 'sse-one', type: 'sse', url: 'https://sse.example/events', headers: [] },
  ];
  const expectedConverted = [
    { name: 'stdio-one', command: 'node', args: ['server.js'], env: [{ name: 'FOO', value: 'bar' }] },
    { type: 'http', name: 'http-one', url: 'https://mcp.example/v1', headers: [{ name: 'Authorization', value: 'Bearer secret-token' }] },
    { type: 'sse', name: 'sse-one', url: 'https://sse.example/events', headers: [] },
  ];

  function extractReplayBeforeResponse(client, markIndex) {
    const slice = client.events.slice(markIndex);
    const responseIdx = slice.findIndex((e) => e.type === 'response');
    assert.ok(responseIdx >= 0, 'expected an ACP response event');
    const before = slice.slice(0, responseIdx).filter((e) => e.type === 'update').map((e) => e.update);
    const after = slice.slice(responseIdx + 1).filter((e) => e.type === 'update');
    assert.equal(after.length, 0, 'history replay updates must be sent before the ACP response');
    return before;
  }

  function assertFakeHistoryReplay(updates) {
    assert.deepEqual(
      updates.map((u) => u.sessionUpdate),
      [
        'user_message_chunk',
        'agent_message_chunk',
        'tool_call', 'tool_call_update',
        'tool_call', 'tool_call_update',
        'tool_call', 'tool_call_update',
        'user_message_chunk',
        'agent_message_chunk',
      ],
    );
    const textUpdates = updates.filter((u) => u.content && u.content.type === 'text');
    assert.deepEqual(
      textUpdates.map((u) => [u.sessionUpdate, u.content.type, u.content.text, u.messageId]),
      [
        ['user_message_chunk', 'text', 'first user message', 'msg-1'],
        ['agent_message_chunk', 'text', 'first assistant reply', 'msg-3'],
        ['user_message_chunk', 'text', 'second user message', 'msg-4'],
        ['agent_message_chunk', 'text', 'second assistant reply', 'msg-5'],
      ],
    );
    const toolCalls = updates.filter((u) => u.sessionUpdate === 'tool_call');
    assert.deepEqual(toolCalls.map((u) => [u.toolCallId, u.title, u.name, u.kind, u.status]), [
      ['call_fake_tool_1', 'Run echo', 'Bash', 'execute', 'pending'],
      ['call_fake_tool_error', 'Read missing', 'Read', 'read', 'pending'],
      ['call_fake_tool_running', 'Edit a.txt', 'Edit', 'edit', 'pending'],
    ]);
    assert.deepEqual(toolCalls.map((u) => u.rawInput), [
      { command: 'echo fake-history' },
      { file_path: 'missing.txt' },
      { file_path: 'a.txt' },
    ]);
    const toolUpdates = updates.filter((u) => u.sessionUpdate === 'tool_call_update');
    assert.deepEqual(toolUpdates.map((u) => [u.toolCallId, u.status]), [
      ['call_fake_tool_1', 'completed'],
      ['call_fake_tool_error', 'failed'],
      ['call_fake_tool_running', 'in_progress'],
    ]);
    assert.equal(toolUpdates[0].content[0].content.text, 'fake-history');
    assert.equal(toolUpdates[1].content[0].content.text, 'tool failed: ENOENT');
    assert.deepEqual(toolUpdates[1].rawOutput, { error: 'tool failed: ENOENT' });
    assert.equal(toolUpdates[2].content, undefined);
    assert.equal(toolUpdates[2].rawOutput, undefined);

    const serialized = JSON.stringify(updates);
    // Visible user text exists once (from parts[].text); the copies under
    // info.metadata.inputIntent / conversationInputIntent must not be replayed.
    assert.equal(
      serialized.split('first user message').length - 1,
      1,
      'metadata copies must not be replayed in addition to parts[].text',
    );
    for (const hiddenText of [
      'hidden by uiVisibility only',
      'hidden by transcriptVisibility only',
      'hidden by non-replayable kind only',
      'hidden by visibility only',
      'hidden by synthetic only',
      'internal reasoning',
    ]) {
      assert.ok(!serialized.includes(hiddenText), `must not be replayed: ${hiddenText}`);
    }
  }

  try {
    // a) initialize 能力声明 + session/new 非空混合列表：白名单精确转换（无 _meta）
    await runWithPlugin({}, async (client, init, recordFile) => {
      assert.deepEqual(init.agentCapabilities.mcpCapabilities, { http: true, sse: false });
      assert.equal(init.agentInfo.version, '0.2.3');
      assert.equal(init.agentCapabilities.loadSession, true);
      assert.deepEqual(init.agentCapabilities.promptCapabilities, { image: false, audio: false, embeddedContext: false });
      assert.deepEqual(init.agentCapabilities.sessionCapabilities, {
        list: {},
        resume: {},
        close: {},
        additionalDirectories: {},
        systemPrompt: {},
        fork: {},
        rewind: {},
      });
      const zcodeMeta = init._meta.zcode;
      assert.equal(zcodeMeta.sessionListSupported, true);
      assert.equal(zcodeMeta.extensionVersion, 1);
      const declaredExtensions = zcodeMeta.extensions;
      assert.ok(declaredExtensions && typeof declaredExtensions === 'object');
      const expectedExtensionMethods = [
        'zcode/listSessions', 'zcode/forkSession', 'zcode/compactSession', 'zcode/generateText',
        'zcode/sessionMessages',
        'zcode/sessionEvents', 'zcode/sessionUsage', 'zcode/usageStats', 'zcode/sessionSubagents',
        'zcode/sessionGoal', 'zcode/sessionTodos', 'zcode/cancelBackgroundTask',
        'zcode/mcpList', 'zcode/mcpReadResource', 'zcode/mcpTrust',
        'zcode/providerRefreshRegistry', 'zcode/providerTestModelConnectivity', 'zcode/providerUpdateAccountConfig',
      ];
      assert.deepEqual(Object.keys(declaredExtensions).sort(), expectedExtensionMethods.slice().sort());
      const expectedExtensionMappings = {
        'zcode/listSessions': 'session/list',
        'zcode/forkSession': 'session/fork',
        'zcode/compactSession': 'session/compact',
        'zcode/generateText': 'workspace/generateText',
        'zcode/sessionMessages': 'session/messages',
        'zcode/sessionEvents': 'session/events',
        'zcode/sessionUsage': 'session/usage',
        'zcode/usageStats': 'usage/stats',
        'zcode/sessionSubagents': 'session/subagents',
        'zcode/sessionGoal': 'session/goal',
        'zcode/cancelBackgroundTask': 'session/cancelBackgroundTask',
        'zcode/mcpList': 'mcp/list',
        'zcode/mcpReadResource': 'mcp/readResource',
        'zcode/mcpTrust': 'workspace/mcp/trust',
        'zcode/providerRefreshRegistry': 'provider/refreshRegistry',
        'zcode/providerTestModelConnectivity': 'provider/testModelConnectivity',
        'zcode/providerUpdateAccountConfig': 'provider/updateAccountConfig',
      };
      for (const [extMethod, zcodeMethod] of Object.entries(expectedExtensionMappings)) {
        assert.deepEqual(
          declaredExtensions[extMethod],
          { available: true, zcodeMethod },
          `${extMethod} declaration mismatch`,
        );
      }
      assert.equal(declaredExtensions['zcode/sessionTodos'].available, true);
      assert.equal(declaredExtensions['zcode/sessionTodos'].derivedFrom, 'session/read');
      assert.ok(typeof declaredExtensions['zcode/sessionTodos'].note === 'string' && declaredExtensions['zcode/sessionTodos'].note.length > 0);
      assert.deepEqual(
        Object.keys(zcodeMeta.unavailable).sort(),
        ['session/archive', 'session/delete', 'session/setTitle', 'todo/*'].sort(),
      );
      for (const reason of Object.values(zcodeMeta.unavailable)) {
        assert.ok(typeof reason === 'string' && reason.length > 0, 'unavailable entry must carry a reason');
        // Hand-kept record, not tied to one probed ZCode build.
        assert.ok(!/0\.\d+\.\d+/.test(reason), 'unavailable reason must not pin a ZCode version');
      }
      // sessionCapabilities must not advertise rename/delete (ZCode has no API).
      assert.ok(!('delete' in init.agentCapabilities.sessionCapabilities));
      assert.ok(!('title' in init.agentCapabilities.sessionCapabilities));
      const created = await client.request('session/new', { cwd: root, mcpServers: mixedList });
      assert.ok(created.sessionId, 'session/new returned no sessionId');
      const createParams = paramsOf(recordFile, 'session/create');
      assert.deepEqual(createParams.mcpServers, expectedConverted);
      assert.deepEqual(createParams.mcpServers.map((s) => Object.keys(s).sort()), [
        ['args', 'command', 'env', 'name'],
        ['headers', 'name', 'type', 'url'],
        ['headers', 'name', 'type', 'url'],
      ]);
    });
    console.log('MCP forwarding: session/new mixed list passed');

    // b) session/resume 同样转发
    await runWithPlugin({}, async (client, _init, recordFile) => {
      await client.request('session/resume', { sessionId: 'fake-resume-target', cwd: root, mcpServers: mixedList });
      const resumeParams = paramsOf(recordFile, 'session/resume');
      assert.equal(resumeParams.sessionId, 'fake-resume-target');
      assert.deepEqual(resumeParams.mcpServers, expectedConverted);
    });
    console.log('MCP forwarding: session/resume passed');

    // c) 空数组且无环境变量 -> mcpServers: []
    await runWithPlugin({ ZCODE_ACP_MCP: undefined }, async (client, _init, recordFile) => {
      await client.request('session/new', { cwd: root, mcpServers: [] });
      const createParams = paramsOf(recordFile, 'session/create');
      assert.deepEqual(createParams.mcpServers, []);
    });
    console.log('MCP forwarding: empty list -> mcpServers:[] passed');

    // d) ZCODE_ACP_MCP=1 时空数组 -> 字段省略（走 ZCode 本地配置）
    await runWithPlugin({ ZCODE_ACP_MCP: '1' }, async (client, _init, recordFile) => {
      await client.request('session/new', { cwd: root, mcpServers: [] });
      const createParams = paramsOf(recordFile, 'session/create');
      assert.ok(!('mcpServers' in createParams), 'mcpServers should be omitted when ZCODE_ACP_MCP=1');
    });
    console.log('MCP forwarding: ZCODE_ACP_MCP=1 omits field passed');

    // f) 非法条目返回明确错误，且错误信息不泄漏 url/header/env 值
    await runWithPlugin({}, async (client) => {
      const invalidCases = [
        { list: [{ command: 'node', args: [], env: [] }], expect: 'name' },
        { list: [{ name: 'bad-http', type: 'http', headers: [{ name: 'Authorization', value: 'SECRET-VALUE' }] }], expect: 'url' },
        { list: [{ name: 'bad-stdio', args: [], env: [{ name: 'K', value: 'SECRET-VALUE' }] }], expect: 'command' },
      ];
      for (const item of invalidCases) {
        await assert.rejects(
          () => client.request('session/new', { cwd: root, mcpServers: item.list }),
          (err) => {
            assert.ok(err.message.includes(item.expect), `error should mention "${item.expect}": ${err.message}`);
            assert.ok(!err.message.includes('SECRET-'), `error must not leak values: ${err.message}`);
            return true;
          },
        );
      }
    });
    console.log('MCP forwarding: invalid entry errors passed');

    // g) 模型选择：session/new 返回 model 配置项，set_config_option('model') 级联
    await runWithPlugin({}, async (client, _init, recordFile) => {
      const created = await client.request('session/new', { cwd: root, mcpServers: [] });
      const modelOpt = created.configOptions.find((o) => o.id === 'model');
      assert.ok(modelOpt, 'session/new response should contain a model config option');
      assert.equal(modelOpt.category, 'model');
      assert.equal(modelOpt.type, 'select');
      assert.equal(modelOpt.currentValue, 'builtin:bigmodel/glm-4.7');
      // SessionConfigSelectOptions: grouped options must be
      // SessionConfigSelectGroup[] (the SDK schema rejects/strips a flat
      // `group` field on SessionConfigSelectOption).
      assert.ok(Array.isArray(modelOpt.options) && modelOpt.options.length > 0);
      assert.ok(modelOpt.options.every((g) => typeof g.group === 'string' && typeof g.name === 'string' && Array.isArray(g.options)));
      assert.deepEqual(modelOpt.options.map((g) => g.group), ['Builtin Provider', 'Second Provider']);
      assert.deepEqual(modelOpt.options.map((g) => g.name), ['Builtin Provider', 'Second Provider']);
      for (const group of modelOpt.options) {
        for (const option of group.options) {
          assert.ok(!('group' in option), 'group must not leak into inner SessionConfigSelectOption');
        }
      }
      const flatModels = selectableModelOptions(modelOpt);
      const values = flatModels.map((o) => o.value);
      assert.deepEqual(
        [...values].sort(),
        ['builtin:bigmodel/glm-4.7', 'builtin:bigmodel/glm-4.7-air', 'mock:second/sec-pro'].sort(),
      );
      assert.ok(!values.includes('mock:second/sec-off'), 'disabled entry must be filtered out');
      const builtinOpt = flatModels.find((o) => o.value === 'builtin:bigmodel/glm-4.7');
      assert.equal(builtinOpt.name, 'GLM-4.7');
      assert.equal(builtinOpt.group, 'Builtin Provider');
      const secondOpt = flatModels.find((o) => o.value === 'mock:second/sec-pro');
      assert.equal(secondOpt.name, 'Sec Pro');
      assert.equal(secondOpt.group, 'Second Provider');

      const thoughtOpt = created.configOptions.find((o) => o.id === 'thought_level');
      assert.ok(thoughtOpt, 'default model should expose a thought_level option');
      assert.deepEqual(thoughtOpt.options.map((o) => o.value), ['medium']);
      // thought_level must be a string among the current session's levels;
      // invalid values are rejected before reaching ZCode.
      const thoughtCallsBefore = countRecords(recordFile, 'session/setThoughtLevel');
      for (const badThought of ['high', '', 42, undefined]) {
        await expectInvalidParams(
          client.request('session/set_config_option', {
            sessionId: created.sessionId, configId: 'thought_level', value: badThought,
          }),
          'thought_level',
        );
      }
      assert.equal(
        countRecords(recordFile, 'session/setThoughtLevel'),
        thoughtCallsBefore,
        'invalid thought_level must not reach ZCode',
      );
      const sameThought = await client.request('session/set_config_option', {
        sessionId: created.sessionId, configId: 'thought_level', value: 'medium',
      });
      assert.equal(sameThought.configOptions.find((o) => o.id === 'thought_level').currentValue, 'medium');
      assert.equal(countRecords(recordFile, 'session/setThoughtLevel'), thoughtCallsBefore + 1);

      // 切到 mock:second/sec-pro：ZCode 收到 {model:{providerId, modelId, options}} 对象
      // （sec-pro 无 defaultLevel，插件回退 levels[0]='low'），响应中 model currentValue
      // 更新且 thought_level 级联为模型 B 的 levels
      const switched = await client.request('session/set_config_option', {
        sessionId: created.sessionId,
        configId: 'model',
        value: 'mock:second/sec-pro',
      });
      const setModelParams = paramsOf(recordFile, 'session/setModel');
      assert.deepEqual(setModelParams.model, {
        providerId: 'mock:second',
        modelId: 'sec-pro',
        options: { reasoningLevel: 'low' },
      });
      assert.equal(setModelParams.sessionId, created.sessionId);
      const switchedModelOpt = switched.configOptions.find((o) => o.id === 'model');
      assert.equal(switchedModelOpt.currentValue, 'mock:second/sec-pro');
      const switchedThought = switched.configOptions.find((o) => o.id === 'thought_level');
      assert.ok(switchedThought, 'model B should expose a thought_level option');
      assert.deepEqual(switchedThought.options.map((o) => o.value), ['low', 'high']);
      assert.equal(switchedThought.currentValue, 'low');

      // 再切到 builtin:bigmodel/glm-4.7-air：thought_level 级联为 ['low']
      const switched2 = await client.request('session/set_config_option', {
        sessionId: created.sessionId,
        configId: 'model',
        value: 'builtin:bigmodel/glm-4.7-air',
      });
      assert.equal(switched2.configOptions.find((o) => o.id === 'model').currentValue, 'builtin:bigmodel/glm-4.7-air');
      assert.deepEqual(
        switched2.configOptions.find((o) => o.id === 'thought_level').options.map((o) => o.value),
        ['low'],
      );

      // 非法格式（无 '/'）→ 明确报错，且没有触达 ZCode
      await assert.rejects(
        () => client.request('session/set_config_option', { sessionId: created.sessionId, configId: 'model', value: 'no-slash-bad' }),
        (err) => {
          assert.ok(err.message.includes('providerId/modelId'), `unexpected error: ${err.message}`);
          return true;
        },
      );

      // 合法格式但不在列表 → ZCode 错误原样透传（含 code）
      await assert.rejects(
        () => client.request('session/set_config_option', { sessionId: created.sessionId, configId: 'model', value: 'mock:second/not-in-list' }),
        (err) => {
          assert.ok(err.message.includes('ModelNotFound'), `unexpected error: ${err.message}`);
          assert.ok(err.message.includes('mock:second/not-in-list'), `unexpected error: ${err.message}`);
          return true;
        },
      );
    });
    console.log('Model selection: config options + cascading setModel passed');

    // h) session/resume 同样返回 model 配置项（快照路径一致）
    await runWithPlugin({}, async (client) => {
      const resumed = await client.request('session/resume', { sessionId: 'fake-resume-target', cwd: root, mcpServers: [] });
      const modelOpt = resumed.configOptions.find((o) => o.id === 'model');
      assert.ok(modelOpt, 'session/resume response should contain a model config option');
      assert.equal(modelOpt.currentValue, 'builtin:bigmodel/glm-4.7');
      // settings.model.current is optional: without it no model option is
      // emitted (SessionConfigSelect.currentValue is required in the schema).
      const noCurrent = await client.request('session/resume', {
        sessionId: 'fake-no-model-current', cwd: root, mcpServers: [],
      });
      assert.ok(
        !noCurrent.configOptions.some((o) => o.id === 'model'),
        'model option must be omitted when the snapshot has no current model',
      );
      assert.ok(noCurrent.configOptions.some((o) => o.id === 'mode'), 'mode option must still be present');
    });
    console.log('Model selection: resume path passed');

    // k) 会话信息：session/load 响应前按快照回放（文本 + 工具调用，跳过隐藏/元数据副本）
    await runWithPlugin({}, async (client) => {
      const mark = client.events.length;
      await client.request('session/load', { sessionId: 'fake-history-session', cwd: root, mcpServers: [] });
      assertFakeHistoryReplay(extractReplayBeforeResponse(client, mark));

      // 快照 messages 为空：不发任何 session/update
      const emptyMark = client.events.length;
      await client.request('session/load', { sessionId: 'fake-empty-history', cwd: root, mcpServers: [] });
      assert.deepEqual(extractReplayBeforeResponse(client, emptyMark), []);

      // session/read 失败：只记日志，不阻塞 load 响应，也不发回放通知
      const readFailMark = client.events.length;
      const readFailLoad = await client.request('session/load', { sessionId: 'fake-read-error', cwd: root, mcpServers: [] });
      assert.ok(readFailLoad && readFailLoad.configOptions, 'session/load should still respond when session/read fails');
      assert.deepEqual(extractReplayBeforeResponse(client, readFailMark), []);
    });
    console.log('Session info: session/load replay passed');

    // l) ACP v1：session/resume 默认不回放历史；仅显式 _meta.zcode.replayHistory 才回放
    await runWithPlugin({ ZCODE_ACP_RESUME_REPLAY: undefined }, async (client) => {
      const mark = client.events.length;
      await client.request('session/resume', { sessionId: 'fake-history-session', cwd: root, mcpServers: [] });
      assert.deepEqual(extractReplayBeforeResponse(client, mark), []);

      const optInMark = client.events.length;
      await client.request('session/resume', {
        sessionId: 'fake-history-session',
        cwd: root,
        mcpServers: [],
        _meta: { zcode: { replayHistory: true } },
      });
      assertFakeHistoryReplay(extractReplayBeforeResponse(client, optInMark));

      // Repeated resume of the same sessionId must not accumulate event
      // handlers: every session/event is handled exactly once (duplicate
      // handlers would emit each tool_call_update twice).
      const dupMark = client.updates.length;
      const dupRes = await client.request('session/prompt', {
        sessionId: 'fake-history-session',
        prompt: [{ type: 'text', text: '__toolerror__' }],
      });
      assert.deepEqual(dupRes, { stopReason: 'end_turn' });
      await waitForUpdate(client, (u) => u.sessionUpdate === 'tool_call_update'
        && u.toolCallId === 'call_err_1' && u.status === 'failed');
      await sleep(60);
      const dupSlice = client.updates.slice(dupMark);
      const dupToolCalls = dupSlice.filter((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'call_err_1');
      const dupFailed = dupSlice.filter((u) => u.sessionUpdate === 'tool_call_update'
        && u.toolCallId === 'call_err_1' && u.status === 'failed');
      assert.equal(dupToolCalls.length, 1, 'repeated resume/load must announce the tool call once');
      assert.equal(dupFailed.length, 1, 'repeated resume/load must not duplicate session/event handlers');
    });
    console.log('Session info: session/resume no replay by default / opt-in replay passed');

    // l2) 环境变量 ZCODE_ACP_RESUME_REPLAY=1 同样启用显式扩展回放
    await runWithPlugin({ ZCODE_ACP_RESUME_REPLAY: '1' }, async (client) => {
      const mark = client.events.length;
      await client.request('session/resume', { sessionId: 'fake-history-session', cwd: root, mcpServers: [] });
      assertFakeHistoryReplay(extractReplayBeforeResponse(client, mark));
    });
    console.log('Session info: session/resume env opt-in replay passed');

    // m) zcode/listSessions：无参 / workspace/sessionIds/limit 透传 / 白名单过滤（未知字段不透传）
    await runWithPlugin({}, async (client, _init, recordFile) => {
      const expectedSessions = [
        {
          sessionId: 'fake-list-1', title: 'First session', status: 'completed', mode: 'build', sessionKind: 'standard',
          createdAt: Date.parse('2026-12-01T00:00:00.000Z'), updatedAt: Date.parse('2026-12-02T00:00:00.000Z'),
          workspace: {
            workspacePath: 'C:/work/one', workspaceIdentity: 'identity-one', remoteSessionId: 'remote-one', workspaceKey: 'C:/work/one',
          },
        },
        {
          sessionId: 'fake-list-2', title: 'Second session', status: 'active', mode: 'plan', sessionKind: 'worktree',
          createdAt: Date.parse('2026-12-03T00:00:00.000Z'), updatedAt: Date.parse('2026-12-04T00:00:00.000Z'),
          workspace: { workspacePath: 'C:/work/two', workspaceKey: 'C:/work/two' },
        },
        {
          sessionId: 'fake-list-3', title: 'Third session', status: 'idle', mode: 'edit', sessionKind: 'standard',
          createdAt: Date.parse('2026-12-05T00:00:00.000Z'), updatedAt: Date.parse('2026-12-06T00:00:00.000Z'),
          workspace: { workspacePath: 'C:/work/three', workspaceIdentity: 'identity-three', workspaceKey: 'C:/work/three' },
        },
      ];
      const allowedWorkspaceKeys = ['remoteSessionId', 'workspaceIdentity', 'workspaceKey', 'workspacePath'];
      const noArg = await client.request('zcode/listSessions');
      assert.deepEqual(paramsOf(recordFile, 'session/list'), {});
      assert.deepEqual(Object.keys(noArg), ['sessions']);
      assert.deepEqual(noArg.sessions, expectedSessions);
      for (const session of noArg.sessions) {
        assert.deepEqual(
          Object.keys(session).sort(),
          ['createdAt', 'mode', 'sessionId', 'sessionKind', 'status', 'title', 'updatedAt', 'workspace'],
        );
        for (const key of Object.keys(session.workspace)) {
          assert.ok(allowedWorkspaceKeys.includes(key), `unexpected workspace key: ${key}`);
        }
      }
      const payload = JSON.stringify(noArg);
      assert.ok(!payload.includes('trace-hidden'), 'traceId must not leak');
      assert.ok(!payload.includes('titleSource'), 'titleSource must not leak');
      assert.ok(!payload.includes('must-not-leak'), 'unknown fields must not leak');
      assert.ok(!payload.includes('cursor-must-not-leak'), 'top-level extras must not leak');
      assert.ok(!payload.includes('999'), 'top-level total must not leak');

      const withWs = await client.request('zcode/listSessions', {
        workspace: {
          workspacePath: 'C:/work/custom', workspaceKey: 'custom-key',
          workspaceIdentity: 'ident-x', remoteSessionId: 'remote-y',
          extraWorkspaceField: 'drop',
        },
        sessionIds: ['fake-list-1', 'fake-list-2'],
        limit: 20,
        extraTopLevel: 'drop',
      });
      assert.deepEqual(paramsOf(recordFile, 'session/list'), {
        workspace: {
          workspacePath: 'C:/work/custom', workspaceIdentity: 'ident-x', remoteSessionId: 'remote-y', workspaceKey: 'custom-key',
        },
        sessionIds: ['fake-list-1', 'fake-list-2'],
        limit: 20,
      });
      assert.deepEqual(withWs, { sessions: expectedSessions });

      // 只传 workspacePath 时按 ZCode cG() 规则补齐 workspaceKey（避免 strict schema -32602）
      await client.request('zcode/listSessions', { workspace: { workspacePath: 'C:/work/only-path' } });
      assert.deepEqual(paramsOf(recordFile, 'session/list'), {
        workspace: { workspacePath: 'C:/work/only-path', workspaceKey: 'C:/work/only-path' },
      });

      // 缺失 workspacePath 时明确拒绝
      await assert.rejects(
        () => client.request('zcode/listSessions', { workspace: { workspaceKey: 'only-key' } }),
        (err) => {
          assert.ok(err.message.includes('workspacePath'), `unexpected error: ${err.message}`);
          return true;
        },
      );

      // 非法 sessionIds / limit 被忽略（不透传 strict schema 不接受的字段）
      await client.request('zcode/listSessions', { sessionIds: [], limit: 0, extra: 'drop' });
      assert.deepEqual(paramsOf(recordFile, 'session/list'), {});

      // ZCode 错误透传（zcode/listSessions 统一 -32603）
      await expectRpcError(
        client.request('zcode/listSessions', { workspace: { workspacePath: 'fake-error-numeric' } }),
        { code: -32603, messageIncludes: ['fake numeric failure'] },
      );
      await expectRpcError(
        client.request('zcode/listSessions', { workspace: { workspacePath: 'fake-error-string' } }),
        { code: -32603, messageIncludes: ['ModelNotFound', 'model not found: mock/missing'] },
      );
    });
    console.log('Session info: zcode/listSessions whitelist passed');

    // n) 标准 ACP session/list：白名单映射 + cwd 过滤 + cursor 显式拒绝；zcode/listSessions 兼容
    await runWithPlugin({}, async (client, _init, recordFile) => {
      const listed = await client.request('session/list', {});
      assert.deepEqual(listed, {
        sessions: [
          { sessionId: 'fake-list-1', cwd: 'C:/work/one', title: 'First session', updatedAt: '2026-12-02T00:00:00.000Z' },
          { sessionId: 'fake-list-2', cwd: 'C:/work/two', title: 'Second session', updatedAt: '2026-12-04T00:00:00.000Z' },
          { sessionId: 'fake-list-3', cwd: 'C:/work/three', title: 'Third session', updatedAt: '2026-12-06T00:00:00.000Z' },
        ],
      });
      assert.deepEqual(paramsOf(recordFile, 'session/list'), {});
      const serialized = JSON.stringify(listed);
      assert.ok(!serialized.includes('trace-hidden'), 'traceId must not leak through session/list');
      assert.ok(!serialized.includes('must-not-leak'), 'unknown fields must not leak through session/list');
      await client.request('session/list', { cwd: 'C:/work/one' });
      assert.deepEqual(paramsOf(recordFile, 'session/list'), {
        workspace: { workspacePath: 'C:/work/one', workspaceKey: 'C:/work/one' },
      });
      await assert.rejects(
        () => client.request('session/list', { cursor: 'next-page' }),
        (err) => {
          assert.ok(err.message.includes('-32602'), `expected -32602: ${err.message}`);
          assert.ok(err.message.includes('cursor'), `expected cursor explanation: ${err.message}`);
          return true;
        },
      );
      await assert.rejects(
        () => client.request('session/list', { cwd: 42 }),
        (err) => {
          assert.ok(err.message.includes('cwd'), `expected cwd error: ${err.message}`);
          return true;
        },
      );
      // 扩展方法保持兼容
      const legacy = await client.request('zcode/listSessions');
      assert.equal(legacy.sessions.length, 3);
      assert.ok(legacy.sessions[0].workspace, 'zcode/listSessions must keep its whitelist shape');
      // 上游错误经标准 session/list 以 -32603 透传 message（不带结构化 data）
      await expectRpcError(
        client.request('session/list', { cwd: 'fake-error-string' }),
        { code: -32603, messageIncludes: ['ModelNotFound', 'model not found: mock/missing'] },
      );
    });
    console.log('ACP session/list: whitelist + cwd filter + cursor rejection passed');

    // o) 标准 ACP session/set_mode + set_config_option(mode) 分支 + current_mode_update/config_option_update
    await runWithPlugin({}, async (client, _init, recordFile) => {
      const created = await client.request('session/new', { cwd: root, mcpServers: [] });
      assert.equal(created.modes.currentModeId, 'default');
      assert.deepEqual(created.modes.availableModes.map((m) => m.id), ['default', 'acceptEdits', 'auto', 'plan']);
      const setPlan = await client.request('session/set_mode', { sessionId: created.sessionId, modeId: 'plan' });
      assert.deepEqual(setPlan, {});
      assert.deepEqual(paramsOf(recordFile, 'session/setMode'), { sessionId: created.sessionId, mode: 'plan' });
      await waitForUpdate(client, (u) => u.sessionUpdate === 'current_mode_update' && u.currentModeId === 'plan');
      await waitForUpdate(client, (u) => u.sessionUpdate === 'config_option_update'
        && Array.isArray(u.configOptions)
        && u.configOptions.some((o) => o.id === 'mode' && o.currentValue === 'plan'));
      await assert.rejects(
        () => client.request('session/set_mode', { sessionId: created.sessionId, modeId: 'turbo' }),
        (err) => {
          assert.ok(err.message.includes('-32602'), `expected -32602: ${err.message}`);
          assert.ok(err.message.includes('unknown modeId'), `expected unknown modeId message: ${err.message}`);
          return true;
        },
      );
      await assert.rejects(
        () => client.request('session/set_mode', { sessionId: 'missing-session', modeId: 'plan' }),
        (err) => {
          assert.ok(err.message.includes('-32002'), `expected -32002: ${err.message}`);
          return true;
        },
      );
      // set_config_option 的 mode 分支保留
      const viaConfig = await client.request('session/set_config_option', {
        sessionId: created.sessionId,
        configId: 'mode',
        value: 'auto',
      });
      assert.equal(viaConfig.configOptions.find((o) => o.id === 'mode').currentValue, 'auto');
      assert.equal(paramsOf(recordFile, 'session/setMode').mode, 'guarded');
      await waitForUpdate(client, (u) => u.sessionUpdate === 'current_mode_update' && u.currentModeId === 'auto');
      // mode values must go through the canonical MODE_OPTIONS whitelist: no
      // ad-hoc bypass/yolo aliases, no silent fallback to build.
      const modeCallsBefore = countRecords(recordFile, 'session/setMode');
      for (const badMode of ['bypassPermissions', 'yolo', 'build', 'turbo', 42, undefined]) {
        await expectInvalidParams(
          client.request('session/set_config_option', {
            sessionId: created.sessionId, configId: 'mode', value: badMode,
          }),
          'mode',
        );
      }
      assert.equal(countRecords(recordFile, 'session/setMode'), modeCallsBefore, 'invalid mode value must not reach ZCode');
    });
    console.log('ACP session/set_mode: mode map + updates + errors passed');

    // p) session/set_title / session/delete：ZCode 无对应 API，未宣告能力并显式拒绝
    await runWithPlugin({}, async (client) => {
      for (const [method, params] of [
        ['session/set_title', { sessionId: 'fake-list-1', title: 'Renamed' }],
        ['session/delete', { sessionId: 'fake-list-1' }],
      ]) {
        await assert.rejects(
          () => client.request(method, params),
          (err) => {
            assert.ok(err.message.includes('-32601'), `expected -32601 for ${method}: ${err.message}`);
            assert.ok(err.message.includes('not supported'), `expected explicit message for ${method}: ${err.message}`);
            assert.ok(err.message.includes(method), `expected method name in message: ${err.message}`);
            assert.ok(err.message.includes('ZCode Protocol'), `expected ZCode Protocol reason: ${err.message}`);
            return true;
          },
        );
      }
    });
    console.log('ACP session/set_title + session/delete: explicit unsupported errors passed');

    // q) additionalDirectories 透传 + systemPrompt（ZCode 无字段：不转发，作为首次 prompt 前缀）
    await runWithPlugin({}, async (client, _init, recordFile) => {
      const extraDir = path.join(root, 'extra-workspace');
      const created = await client.request('session/new', {
        cwd: root,
        mcpServers: [],
        additionalDirectories: [extraDir],
        systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'SYSTEM-RULES' }] },
      });
      const createParams = paramsOf(recordFile, 'session/create');
      assert.deepEqual(createParams.additionalDirectories, [extraDir]);
      assert.ok(!('systemPrompt' in createParams), 'systemPrompt must not be forwarded to strict ZCode session/create');

      const first = await client.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'hello' }] });
      assert.deepEqual(first, { stopReason: 'end_turn' });
      assert.equal(paramsOf(recordFile, 'session/send').content, 'SYSTEM-RULES\n\nhello');
      const second = await client.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'second' }] });
      assert.deepEqual(second, { stopReason: 'end_turn' });
      assert.equal(paramsOf(recordFile, 'session/send').content, 'second');

      await client.request('session/resume', {
        sessionId: 'fake-resume-extra',
        cwd: root,
        mcpServers: [],
        additionalDirectories: [extraDir],
      });
      assert.deepEqual(paramsOf(recordFile, 'session/resume').additionalDirectories, [extraDir]);

      await assert.rejects(
        () => client.request('session/new', { cwd: root, mcpServers: [], additionalDirectories: ['relative/dir'] }),
        (err) => {
          assert.ok(err.message.includes('-32602'), `expected -32602: ${err.message}`);
          assert.ok(err.message.includes('absolute'), `expected absolute path error: ${err.message}`);
          return true;
        },
      );
      await assert.rejects(
        () => client.request('session/new', {
          cwd: root,
          mcpServers: [],
          systemPrompt: { mode: 'override', content: [{ type: 'text', text: 'x' }] },
        }),
        (err) => {
          assert.ok(err.message.includes('-32602'), `expected -32602: ${err.message}`);
          assert.ok(err.message.includes('append'), `expected append-mode error: ${err.message}`);
          return true;
        },
      );
    });
    console.log('ACP additionalDirectories + systemPrompt: passthrough + first-prompt prefix passed');

    // r) 快照事件跟进：初始快照推送；session.titleUpdated；state.updated 触发快照刷新
    await runWithPlugin({}, async (client) => {
      const mark = client.events.length;
      await client.request('session/resume', { sessionId: 'fake-rich', cwd: root, mcpServers: [] });
      const before = extractReplayBeforeResponse(client, mark);
      assert.deepEqual(before.map((u) => u.sessionUpdate), [
        'session_info_update', 'available_commands_update', 'plan', 'usage_update',
      ]);
      assert.equal(before[0].title, 'Rich Session');
      assert.equal(before[0].updatedAt, '2026-12-10T00:00:00.000Z');
      assert.deepEqual(before[0]._meta, { zcode: { status: 'idle' } });
      assert.deepEqual(before[1].availableCommands, [
        { name: 'compact', description: 'Compact the conversation' },
        { name: 'plan', description: 'Plan the work', input: { hint: 'goal' } },
      ]);
      assert.deepEqual(before[2].entries, [
        { content: 'step one', priority: 'high', status: 'in_progress' },
        { content: 'step two', priority: 'medium', status: 'pending' },
      ]);
      assert.deepEqual(before[3], {
        sessionUpdate: 'usage_update',
        used: 1200,
        size: 8192,
        cost: { amount: 0.5, currency: 'USD' },
      });
    });
    console.log('ACP snapshot follow-ups: initial resume snapshot updates passed');

    await runWithPlugin({}, async (client) => {
      await client.request('session/resume', { sessionId: 'fake-rich', cwd: root, mcpServers: [] });
      const res = await client.request('session/prompt', { sessionId: 'fake-rich', prompt: [{ type: 'text', text: '__titleevent__' }] });
      assert.deepEqual(res, { stopReason: 'end_turn' });
      const info = await waitForUpdate(client, (u) => u.sessionUpdate === 'session_info_update' && u.title === 'Renamed Session');
      assert.equal(info.title, 'Renamed Session');
    });
    console.log('ACP snapshot follow-ups: session.titleUpdated -> session_info_update passed');

    await runWithPlugin({}, async (client) => {
      await client.request('session/resume', { sessionId: 'fake-state', cwd: root, mcpServers: [] });
      const res = await client.request('session/prompt', { sessionId: 'fake-state', prompt: [{ type: 'text', text: '__statechange__' }] });
      assert.deepEqual(res, { stopReason: 'end_turn' });
      await waitForUpdate(client, (u) => u.sessionUpdate === 'session_info_update' && u.title === 'Updated title');
      await waitForUpdate(client, (u) => u.sessionUpdate === 'current_mode_update' && u.currentModeId === 'plan');
      await waitForUpdate(client, (u) => u.sessionUpdate === 'config_option_update'
        && Array.isArray(u.configOptions)
        && u.configOptions.some((o) => o.id === 'mode' && o.currentValue === 'plan'));
      await waitForUpdate(client, (u) => u.sessionUpdate === 'available_commands_update'
        && Array.isArray(u.availableCommands)
        && u.availableCommands.length === 1
        && u.availableCommands[0].name === 'review');
      await waitForUpdate(client, (u) => u.sessionUpdate === 'plan'
        && Array.isArray(u.entries)
        && u.entries.length === 1
        && u.entries[0].content === 'new plan step');
      await waitForUpdate(client, (u) => u.sessionUpdate === 'usage_update' && u.used === 2000 && u.size === 8192);
    });
    console.log('ACP snapshot follow-ups: state.updated refresh updates passed');

    // r2) 快照 todoGroups 扁平化为 plan（状态/优先级规范化）+ projection 用量回退
    await runWithPlugin({}, async (client) => {
      const mark = client.events.length;
      await client.request('session/resume', { sessionId: 'fake-rich-groups', cwd: root, mcpServers: [] });
      const before = extractReplayBeforeResponse(client, mark);
      assert.deepEqual(before.map((u) => u.sessionUpdate), [
        'session_info_update', 'plan', 'usage_update',
      ]);
      assert.equal(before[0].title, 'Grouped Session');
      assert.equal(before[0].updatedAt, '2026-12-12T00:00:00.000Z');
      assert.deepEqual(before[0]._meta, { zcode: { status: 'active' } });
      assert.deepEqual(before[1].entries, [
        { content: 'grouped step one', priority: 'medium', status: 'completed' },
        { content: 'grouped step two', priority: 'low', status: 'in_progress' },
      ]);
      assert.deepEqual(before[2], { sessionUpdate: 'usage_update', used: 3200, size: 16384 });
      // unknown fields on todoGroups/todos must not leak into plan entries
      assert.ok(!JSON.stringify(before[1]).includes('must-not-leak'));
    });
    console.log('ACP snapshot follow-ups: todoGroups plan flatten + projection usage passed');

    // s) 并发 prompt 保护：同 session 已有进行中的 turn 时拒绝新 prompt，不覆盖 pending
    await runWithPlugin({}, async (client, _init, recordFile) => {
      const created = await client.request('session/new', { cwd: root, mcpServers: [] });
      const sid = created.sessionId;
      const first = client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '__hold__' }] });
      await assert.rejects(
        () => client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'second' }] }),
        (err) => {
          assert.ok(err.message.includes('-32603'), `expected -32603: ${err.message}`);
          assert.ok(err.message.includes('in progress'), `expected explicit busy message: ${err.message}`);
          return true;
        },
      );
      const cancelResp = await client.request('session/cancel', { sessionId: sid });
      assert.deepEqual(cancelResp, {});
      const firstResult = await first;
      assert.deepEqual(firstResult, { stopReason: 'cancelled' });
      // 取消后立刻发新 prompt：旧 turn 的迟到流式分片/终态事件必须按 turn/input 代际丢弃
      const after = await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'after cancel' }] });
      assert.deepEqual(after, { stopReason: 'end_turn' });
      const serializedUpdates = JSON.stringify(client.updates);
      assert.ok(!serializedUpdates.includes('cancelled-stale-chunk'), 'stale streaming chunk from cancelled turn must not leak');
      assert.ok(!serializedUpdates.includes('cancelled-turn-event'), 'stale terminal response from cancelled turn must not leak');
      const sends = recordsOf(recordFile, 'session/send');
      assert.ok(sends.length >= 3, `expected rejected busy retry + successful send, got ${sends.length} sends`);
      for (const send of sends) {
        assert.ok(typeof send.params.inputId === 'string' && send.params.inputId.length > 0, 'prompt must carry inputId');
      }
      const distinctInputIds = new Set(sends.map((r) => r.params.inputId));
      assert.equal(distinctInputIds.size, 2, 'each prompt must use a fresh inputId generation; retries keep the same inputId');
      const busy = recordsOf(recordFile, 'session-send-busy');
      assert.ok(busy.length >= 1, 'delayed session/stop must leave a -32010 busy window that the adapter retries');
      const afterSends = sends.slice(1);
      const afterInputId = afterSends[0].params.inputId;
      assert.notEqual(afterInputId, sends[0].params.inputId, 'new prompt after cancel must use a fresh inputId');
      assert.ok(afterSends.length >= 2, 'new prompt after cancel must retry while old turn is stopping');
      for (const retry of afterSends) {
        assert.equal(retry.params.inputId, afterInputId, 'retries must reuse the same inputId');
        assert.equal(retry.params.content, 'after cancel', 'retries must resend the same prompt content');
      }
      for (const record of busy) {
        assert.equal(record.inputId, afterInputId, 'only the post-cancel prompt should hit the busy window');
      }
    });
    console.log('ACP concurrent prompt guard: busy error + cancel + -32010 retry after delayed stop (stale events dropped) passed');

    // s2) tool.updated progress/error 变体：失败工具必须发 failed 状态的 tool_call_update
    await runWithPlugin({}, async (client) => {
      const created = await client.request('session/new', { cwd: root, mcpServers: [] });
      const res = await client.request('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: '__toolerror__' }],
      });
      assert.deepEqual(res, { stopReason: 'end_turn' });
      const call = await waitForUpdate(client, (u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'call_err_1');
      assert.equal(call.status, 'pending');
      assert.equal(call.name, 'Bash');
      const started = await waitForUpdate(client, (u) => u.sessionUpdate === 'tool_call_update'
        && u.toolCallId === 'call_err_1' && u.status === 'in_progress');
      assert.ok(started);
      const progress = await waitForUpdate(client, (u) => u.sessionUpdate === 'tool_call_update'
        && u.toolCallId === 'call_err_1'
        && Array.isArray(u.content)
        && u.content.some((c) => c && c.content && c.content.text === 'partial tool output'));
      assert.equal(progress.status, 'in_progress');
      const failed = await waitForUpdate(client, (u) => u.sessionUpdate === 'tool_call_update'
        && u.toolCallId === 'call_err_1' && u.status === 'failed');
      assert.ok(Array.isArray(failed.content) && String(failed.content[0].content.text).includes('boom error'));
      assert.ok(JSON.stringify(failed.rawOutput).includes('E_BOOM'));
    });
    console.log('ACP tool.updated: progress preview + error -> failed update passed');

    // t) interaction/requestUserInput -> ACP elicitation/create（需 client 宣告 elicitation.form）
    await runWithPlugin({}, async (client, _init, recordFile) => {
      const requests = [];
      client.setServerRequestHandler((msg) => {
        if (msg.method === 'elicitation/create') {
          requests.push(msg.params);
          return { action: 'accept', content: { 'Which color?': 'red', 'Which shapes?': ['circle', 'square'] } };
        }
        return { error: { code: -32601, message: 'unsupported' } };
      });
      const created = await client.request('session/new', { cwd: root, mcpServers: [] });
      const res = await client.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: '__userinput__' }] });
      assert.deepEqual(res, { stopReason: 'end_turn' });
      assert.equal(requests.length, 1);
      const req = requests[0];
      assert.equal(req.sessionId, created.sessionId);
      assert.equal(req.mode, 'form');
      assert.equal(req.message, 'Pick one');
      assert.equal(req.toolCallId, 'call_ui_1');
      assert.equal(req.requestedSchema.type, 'object');
      assert.deepEqual(req.requestedSchema.required, ['Which color?', 'Which shapes?']);
      assert.deepEqual(req.requestedSchema.properties['Which color?'], {
        type: 'string',
        title: 'Color',
        description: 'Which color?',
        oneOf: [
          { const: 'red', title: 'Red', description: 'Warm' },
          { const: 'blue', title: 'Blue' },
        ],
      });
      assert.deepEqual(req.requestedSchema.properties['Which shapes?'], {
        type: 'array',
        title: 'Shapes',
        description: 'Which shapes?',
        items: {
          anyOf: [
            { const: 'circle', title: 'Circle' },
            { const: 'square', title: 'Square' },
          ],
        },
      });
      const reply = await waitForRecord(recordFile, (r) => r.method === 'reply' && r.id === 9001);
      assert.deepEqual(reply.result, {
        action: 'accept',
        content: {
          answers: { 'Which color?': 'red', 'Which shapes?': ['circle', 'square'] },
          answer_0: 'red',
          answer_1: ['circle', 'square'],
        },
      });
      // Fake ZCode consumes the reply exactly like real consumers
      // (answer_i first, then content.answers[questionText], then answer):
      // answers must be visible through that path, not only as flat keys.
      const consumed = await waitForRecord(recordFile, (r) => r.method === 'userinput-consumed' && r.id === 9001);
      assert.deepEqual(consumed.answers, { 'Which color?': 'red', 'Which shapes?': ['circle', 'square'] });
    }, { clientCapabilities: { elicitation: { form: {} } } });
    console.log('ACP elicitation: requestUserInput -> elicitation/create accept passed');

    // t2) MCP elicitation 哨兵字段与 requestedSchema 标量回答：
    // ZCode A3t 把自由文本/数字字段包装成 {value:'__zcode_free_text__'} 单选项，
    // b3i 会丢弃该哨兵值；适配器必须生成无 oneOf 的自由文本 string 属性，并把
    // boolean/number 回答转成字符串，ZCode 才能按 schema 类型消费。
    await runWithPlugin({}, async (client, _init, recordFile) => {
      const requests = [];
      client.setServerRequestHandler((msg) => {
        if (msg.method === 'elicitation/create') {
          requests.push(msg.params);
          const props = msg.params.requestedSchema.properties || {};
          if (props.name) {
            return { action: 'accept', content: { name: 'alice', count: 3, subscribe: true, tags: ['alpha', 'beta'] } };
          }
          return { action: 'accept', content: { query: 'hello', limit: 5, includeArchived: true, mode: 'deep' } };
        }
        return { error: { code: -32601, message: 'unsupported' } };
      });
      const created = await client.request('session/new', { cwd: root, mcpServers: [] });

      // 1) A3t questions: sentinel fields become free-text string properties (no oneOf)
      const res1 = await client.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: '__mcpquestions__' }] });
      assert.deepEqual(res1, { stopReason: 'end_turn' });
      const req1 = requests[0];
      assert.equal(req1.toolCallId, 'call_mcp_q_1');
      assert.equal(req1.message, 'Fill the MCP form');
      assert.deepEqual(req1.requestedSchema.required, ['name', 'count', 'subscribe', 'tags']);
      assert.ok(!JSON.stringify(req1.requestedSchema).includes('__zcode_free_text__'), 'free-text sentinel must never be exposed as an enum option');
      assert.deepEqual(req1.requestedSchema.properties.name, { type: 'string', title: 'Name', description: 'name' });
      assert.deepEqual(req1.requestedSchema.properties.count, { type: 'string', title: 'Count', description: 'count' });
      assert.equal(req1.requestedSchema.properties.name.oneOf, undefined);
      assert.equal(req1.requestedSchema.properties.count.oneOf, undefined);
      assert.deepEqual(req1.requestedSchema.properties.subscribe.oneOf, [
        { const: 'true', title: 'Yes' },
        { const: 'false', title: 'No' },
      ]);
      assert.deepEqual(req1.requestedSchema.properties.tags.items.anyOf, [
        { const: 'alpha', title: 'Alpha' },
        { const: 'beta', title: 'Beta' },
      ]);
      const reply1 = await waitForRecord(recordFile, (r) => r.method === 'reply' && r.id === 9002);
      assert.ok(!JSON.stringify(reply1).includes('__zcode_free_text__'));
      assert.deepEqual(reply1.result, {
        action: 'accept',
        content: {
          answers: { name: 'alice', count: '3', subscribe: 'true', tags: ['alpha', 'beta'] },
          answer_0: 'alice',
          answer_1: '3',
          answer_2: 'true',
          answer_3: ['alpha', 'beta'],
        },
      });
      const consumed1 = await waitForRecord(recordFile, (r) => r.method === 'userinput-consumed' && r.id === 9002);
      assert.deepEqual(consumed1.answers, { name: 'alice', count: 3, subscribe: true, tags: ['alpha', 'beta'] });

      // 2) requestedSchema passthrough without questions: boolean/number answers
      //    are normalized to strings for ZCode y3i/b3i.
      const res2 = await client.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: '__mcpscalar__' }] });
      assert.deepEqual(res2, { stopReason: 'end_turn' });
      assert.equal(requests.length, 2);
      const req2 = requests[1];
      assert.equal(req2.toolCallId, 'call_mcp_s_1');
      assert.deepEqual(req2.requestedSchema.required, ['query', 'limit', 'includeArchived']);
      assert.equal(req2.requestedSchema.properties.limit.type, 'integer');
      assert.equal(req2.requestedSchema.properties.includeArchived.type, 'boolean');
      const reply2 = await waitForRecord(recordFile, (r) => r.method === 'reply' && r.id === 9003);
      assert.deepEqual(reply2.result, {
        action: 'accept',
        content: {
          answers: { query: 'hello', limit: '5', includeArchived: 'true', mode: 'deep' },
          answer_0: 'hello',
          answer_1: '5',
          answer_2: 'true',
          answer_3: 'deep',
        },
      });
      const consumed2 = await waitForRecord(recordFile, (r) => r.method === 'userinput-consumed' && r.id === 9003);
      assert.deepEqual(consumed2.answers, { query: 'hello', limit: 5, includeArchived: true, mode: 'deep' });
    }, { clientCapabilities: { elicitation: { form: {} } } });
    console.log('ACP elicitation: MCP free-text sentinel + scalar string normalization passed');

    // 未宣告 elicitation.form：不挂起，返回结构化错误（非笼统 -32601）
    await runWithPlugin({}, async (client, _init, recordFile) => {
      let elicitationCalls = 0;
      client.setServerRequestHandler((msg) => {
        if (msg.method === 'elicitation/create') elicitationCalls++;
        return { error: { code: -32601, message: 'unsupported' } };
      });
      const created = await client.request('session/new', { cwd: root, mcpServers: [] });
      const res = await client.request('session/prompt', { sessionId: created.sessionId, prompt: [{ type: 'text', text: '__userinput__' }] });
      assert.deepEqual(res, { stopReason: 'end_turn' });
      assert.equal(elicitationCalls, 0, 'client without elicitation.form must not receive elicitation/create');
      const reply = await waitForRecord(recordFile, (r) => r.method === 'reply' && r.id === 9001);
      assert.ok(reply.error, 'expected an error reply to ZCode requestUserInput');
      assert.equal(reply.error.code, -32601);
      assert.ok(
        String(reply.error.message).includes('elicitation.form'),
        `expected explicit capability explanation: ${reply.error.message}`,
      );
    });
    console.log('ACP elicitation: missing capability -> structured error passed');

    // u) zcode/* 扩展方法（会话域）：参数白名单、返回白名单、错误透传
    await runWithPlugin({}, async (client, _init, recordFile) => {
      // --- zcode/forkSession ---
      const forkFull = await client.request('zcode/forkSession', {
        sessionId: 'fake-fork-1',
        target: { kind: 'message', messageId: 'msg-target' },
        expectedRevision: 0,
      });
      assert.deepEqual(paramsOf(recordFile, 'session/fork'), {
        sessionId: 'fake-fork-1',
        target: { kind: 'message', messageId: 'msg-target' },
        expectedRevision: 0,
      });
      assert.deepEqual(forkFull, {
        forkedSessionId: 'forked-fake-fork-1',
        parentSessionId: 'fake-fork-1',
        targetMessageId: 'msg-target',
        targetCheckpointId: 'cp-target',
        response: 'forked ok',
      });
      assert.ok(!('snapshot' in forkFull), 'forkSession must not pass through snapshot');
      assert.ok(!JSON.stringify(forkFull).includes('must-not-leak'));

      await client.request('zcode/forkSession', { sessionId: 'fake-fork-2', target: { kind: 'turn', turnIndex: 3 } });
      assert.deepEqual(paramsOf(recordFile, 'session/fork'), { sessionId: 'fake-fork-2', target: { kind: 'turn', turnIndex: 3 } });
      await client.request('zcode/forkSession', { sessionId: 'fake-fork-3', target: { kind: 'checkpoint', checkpointId: 'cp-9' } });
      assert.deepEqual(paramsOf(recordFile, 'session/fork'), { sessionId: 'fake-fork-3', target: { kind: 'checkpoint', checkpointId: 'cp-9' } });
      await client.request('zcode/forkSession', { sessionId: 'fake-fork-4', target: { kind: 'latestCheckpoint' } });
      assert.deepEqual(paramsOf(recordFile, 'session/fork'), { sessionId: 'fake-fork-4', target: { kind: 'latestCheckpoint' } });
      await client.request('zcode/forkSession', { sessionId: 'fake-fork-min' });
      assert.deepEqual(paramsOf(recordFile, 'session/fork'), { sessionId: 'fake-fork-min' });

      const forkCount = countRecords(recordFile, 'session/fork');
      for (const [badParams, needle] of [
        [{ sessionId: 'bad', extra: 1 }, 'unknown parameter'],
        [{ sessionId: 'bad', _meta: { zcode: {} } }, 'unknown parameter'],
        [{ sessionId: '', target: { kind: 'latestCheckpoint' } }, 'sessionId'],
        [{}, 'sessionId'],
        [{ sessionId: 'bad', target: { kind: 'message', messageId: 'm', extra: 1 } }, 'unknown field target.extra'],
        [{ sessionId: 'bad', target: { kind: 'turn' } }, 'turnIndex'],
        [{ sessionId: 'bad', target: { kind: 'turn', turnIndex: -1 } }, 'turnIndex'],
        [{ sessionId: 'bad', target: { kind: 'bogus' } }, 'target.kind'],
        [{ sessionId: 'bad', target: 'latestCheckpoint' }, 'target'],
        [{ sessionId: 'bad', expectedRevision: -1 }, 'expectedRevision'],
        [{ sessionId: 'bad', expectedRevision: '1' }, 'expectedRevision'],
      ]) {
        await expectInvalidParams(client.request('zcode/forkSession', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'session/fork'), forkCount, 'invalid forkSession params must not reach ZCode');
      await expectRpcError(client.request('zcode/forkSession', { sessionId: 'fake-error-numeric' }), {
        code: -32009, messageIncludes: ['fake fork revision mismatch'], data: { currentRevision: 5 },
      });
      await expectRpcError(client.request('zcode/forkSession', { sessionId: 'fake-error-string' }), {
        code: -32603, messageIncludes: ['ModelNotFound', 'model not found: mock/missing'], data: { zcodeCode: 'ModelNotFound' },
      });

      // --- zcode/compactSession ---
      const compactFull = await client.request('zcode/compactSession', {
        sessionId: 'fake-compact-1', inputId: 'in-1', instructions: 'summarize the session', expectedRevision: 2,
      });
      assert.deepEqual(paramsOf(recordFile, 'session/compact'), {
        sessionId: 'fake-compact-1', inputId: 'in-1', instructions: 'summarize the session', expectedRevision: 2,
      });
      assert.deepEqual(compactFull, {
        response: 'compacted',
        compact: { state: 'accepted', inputId: 'in-1', operationId: 'op-1' },
      });
      assert.ok(!('snapshot' in compactFull) && !JSON.stringify(compactFull).includes('must-not-leak'));
      const compactRunning = await client.request('zcode/compactSession', { sessionId: 'fake-compact-2', inputId: 'in-already-running' });
      assert.deepEqual(compactRunning, {
        response: 'compacted',
        compact: { state: 'already_running', inputId: 'in-already-running', operationId: 'op-1' },
      });
      const compactMin = await client.request('zcode/compactSession', { sessionId: 'fake-compact-min' });
      assert.deepEqual(paramsOf(recordFile, 'session/compact'), { sessionId: 'fake-compact-min' });
      assert.equal(compactMin.compact.state, 'accepted');
      assert.equal(compactMin.compact.inputId, 'in-default');
      const compactCount = countRecords(recordFile, 'session/compact');
      for (const [badParams, needle] of [
        [{ sessionId: 'bad', extra: 1 }, 'unknown parameter'],
        [{ sessionId: 'bad', inputId: '' }, 'inputId'],
        [{ sessionId: 'bad', instructions: 42 }, 'instructions'],
        [{ sessionId: 'bad', expectedRevision: -1 }, 'expectedRevision'],
        [{ sessionId: '' }, 'sessionId'],
      ]) {
        await expectInvalidParams(client.request('zcode/compactSession', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'session/compact'), compactCount);
      await expectRpcError(client.request('zcode/compactSession', { sessionId: 'fake-error-numeric' }), {
        code: -32010, messageIncludes: ['fake compact turn running'], data: { reason: 'turn_running' },
      });
      await expectRpcError(client.request('zcode/compactSession', { sessionId: 'fake-error-string' }), {
        code: -32603, messageIncludes: ['ModelNotFound'], data: { zcodeCode: 'ModelNotFound' },
      });

      // --- zcode/sessionMessages ---
      const messagesRes = await client.request('zcode/sessionMessages', {
        sessionId: 'fake-msgs-1', afterMessageId: 'msg-after', limit: 5, direction: 'backward',
      });
      assert.deepEqual(paramsOf(recordFile, 'session/messages'), {
        sessionId: 'fake-msgs-1', afterMessageId: 'msg-after', limit: 5, direction: 'backward',
      });
      assert.deepEqual(messagesRes, {
        messages: [{
          info: { role: 'user', messageId: 'msg-m1', sessionId: 'fake-msgs-1' },
          parts: [{ type: 'text', text: 'message one' }],
        }],
      });
      assert.ok(!JSON.stringify(messagesRes).includes('must-not-leak'));
      await client.request('zcode/sessionMessages', { sessionId: 'fake-msgs-min' });
      assert.deepEqual(paramsOf(recordFile, 'session/messages'), { sessionId: 'fake-msgs-min' });
      const msgsCount = countRecords(recordFile, 'session/messages');
      for (const [badParams, needle] of [
        [{ sessionId: 'bad', direction: 'sideways' }, 'direction'],
        [{ sessionId: 'bad', limit: 0 }, 'limit'],
        [{ sessionId: 'bad', limit: 1.5 }, 'limit'],
        [{ sessionId: 'bad', afterMessageId: '' }, 'afterMessageId'],
        [{ sessionId: 'bad', extra: 1 }, 'unknown parameter'],
        [{}, 'sessionId'],
      ]) {
        await expectInvalidParams(client.request('zcode/sessionMessages', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'session/messages'), msgsCount);
      await expectRpcError(client.request('zcode/sessionMessages', { sessionId: 'fake-error-numeric' }), {
        code: -32004, messageIncludes: ['fake messages failure'], data: { area: 'messages' },
      });
      await expectRpcError(client.request('zcode/sessionMessages', { sessionId: 'fake-error-string' }), {
        code: -32603, messageIncludes: ['ModelNotFound'], data: { zcodeCode: 'ModelNotFound' },
      });

      // --- zcode/sessionEvents ---
      const eventsRes = await client.request('zcode/sessionEvents', { sessionId: 'fake-events-1', afterSeq: 0, limit: 10 });
      assert.deepEqual(paramsOf(recordFile, 'session/events'), { sessionId: 'fake-events-1', afterSeq: 0, limit: 10 });
      assert.deepEqual(eventsRes, {
        events: [{
          eventId: 'evt-1', sessionId: 'fake-events-1', turnId: 'turn-1', seq: 2, traceId: 'trace-1',
          timestamp: Date.parse('2026-12-01T00:00:00.000Z'), deliveryKind: 'desktop-continuous', type: 'turn.started',
          payload: { text: 'event payload kept verbatim', nested: { ok: true } },
        }],
      });
      assert.ok(!JSON.stringify(eventsRes).includes('must-not-leak'));
      await client.request('zcode/sessionEvents', { sessionId: 'fake-events-min' });
      assert.deepEqual(paramsOf(recordFile, 'session/events'), { sessionId: 'fake-events-min' });
      const eventsCount = countRecords(recordFile, 'session/events');
      for (const [badParams, needle] of [
        [{ sessionId: 'bad', afterSeq: -1 }, 'afterSeq'],
        [{ sessionId: 'bad', limit: 0 }, 'limit'],
        [{ sessionId: 'bad', extra: 1 }, 'unknown parameter'],
        [{}, 'sessionId'],
      ]) {
        await expectInvalidParams(client.request('zcode/sessionEvents', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'session/events'), eventsCount);
      await expectRpcError(client.request('zcode/sessionEvents', { sessionId: 'fake-error-numeric' }), {
        code: -32004, messageIncludes: ['fake events failure'], data: { area: 'events' },
      });
      await expectRpcError(client.request('zcode/sessionEvents', { sessionId: 'fake-error-string' }), {
        code: -32603, messageIncludes: ['ModelNotFound'], data: { zcodeCode: 'ModelNotFound' },
      });

      // --- zcode/sessionUsage ---
      const usageRes = await client.request('zcode/sessionUsage', { sessionId: 'fake-usage-1' });
      assert.deepEqual(paramsOf(recordFile, 'session/usage'), { sessionId: 'fake-usage-1' });
      assert.deepEqual(usageRes, {
        sessionId: 'fake-usage-1', totalTokens: 1000, inputTokens: 600, outputTokens: 300,
        reasoningTokens: 50, cacheCreationTokens: 20, cacheReadTokens: 30,
        modelRequestCount: 4, modelErrorCount: 1, inputBaselineBySource: { user: 10, assistant: 0 },
      });
      assert.ok(!JSON.stringify(usageRes).includes('must-not-leak'));
      const usageCount = countRecords(recordFile, 'session/usage');
      for (const [badParams, needle] of [
        [{ sessionId: 'bad', extra: 1 }, 'unknown parameter'],
        [{ sessionId: 'bad', _meta: {} }, 'unknown parameter'],
        [{ sessionId: '' }, 'sessionId'],
        [{}, 'sessionId'],
      ]) {
        await expectInvalidParams(client.request('zcode/sessionUsage', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'session/usage'), usageCount);
      await expectRpcError(client.request('zcode/sessionUsage', { sessionId: 'fake-error-numeric' }), {
        code: -32004, messageIncludes: ['fake usage failure'], data: { area: 'usage' },
      });
      await expectRpcError(client.request('zcode/sessionUsage', { sessionId: 'fake-error-string' }), {
        code: -32603, messageIncludes: ['ModelNotFound'], data: { zcodeCode: 'ModelNotFound' },
      });

      // --- zcode/usageStats ---
      const statsRes = await client.request('zcode/usageStats', { range: '7d', timeZone: 'Asia/Shanghai' });
      assert.deepEqual(paramsOf(recordFile, 'usage/stats'), { range: '7d', timeZone: 'Asia/Shanghai' });
      assert.deepEqual(statsRes, {
        range: '7d', generatedAt: Date.parse('2026-12-24T00:00:00.000Z'), timeZone: 'Asia/Shanghai', source: 'agent-db',
        summary: { totalTokens: 5000 }, heatmap: [{ date: '2026-12-24', count: 3 }],
        dailyModelUsage: [{ date: '2026-12-24', model: 'm', tokens: 100 }],
        models: [{ model: 'm', tokens: 100 }], tools: [{ tool: 'Bash', count: 1 }],
      });
      assert.ok(!JSON.stringify(statsRes).includes('must-not-leak'));
      const statsMin = await client.request('zcode/usageStats', { range: 'all' });
      assert.deepEqual(paramsOf(recordFile, 'usage/stats'), { range: 'all' });
      assert.equal(statsMin.timeZone, 'UTC');
      const statsCount = countRecords(recordFile, 'usage/stats');
      for (const [badParams, needle] of [
        [{ range: '90d' }, 'range'],
        [{}, 'range'],
        [{ range: '7d', timeZone: 42 }, 'timeZone'],
        [{ range: '7d', extra: 1 }, 'unknown parameter'],
      ]) {
        await expectInvalidParams(client.request('zcode/usageStats', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'usage/stats'), statsCount);
      await expectRpcError(client.request('zcode/usageStats', { range: '7d', timeZone: 'fake-error-numeric' }), {
        code: -32019, messageIncludes: ['fake stats unavailable'], data: { area: 'stats' },
      });
      await expectRpcError(client.request('zcode/usageStats', { range: '7d', timeZone: 'fake-error-string' }), {
        code: -32603, messageIncludes: ['InvalidStatsRequest', 'stats request rejected'], data: { zcodeCode: 'InvalidStatsRequest' },
      });

      // --- zcode/sessionSubagents ---
      const subagentsRes = await client.request('zcode/sessionSubagents', {
        sessionId: 'fake-subagents-1', endedCursor: 'cur-1', endedLimit: 10,
      });
      assert.deepEqual(paramsOf(recordFile, 'session/subagents'), {
        sessionId: 'fake-subagents-1', endedCursor: 'cur-1', endedLimit: 10,
      });
      assert.deepEqual(subagentsRes, {
        revision: 4,
        childSessionIds: ['child-1', 'child-2'],
        running: [{
          childSessionId: 'child-1', agentId: 'ag-1', toolCallId: 'call-1', subagentType: 'explore',
          title: 'Explore code', summary: 'looked around', startedAt: Date.parse('2026-12-01T00:00:00.000Z'), status: 'running',
        }],
        ended: {
          total: 2, nextCursor: 'cur-2',
          items: [{
            childSessionId: 'child-2', subagentType: 'worker', title: 'Worker',
            endedAt: Date.parse('2026-12-01T00:05:00.000Z'), status: 'done',
          }],
        },
      });
      assert.ok(!JSON.stringify(subagentsRes).includes('must-not-leak'));
      await client.request('zcode/sessionSubagents', { sessionId: 'fake-subagents-min' });
      assert.deepEqual(paramsOf(recordFile, 'session/subagents'), { sessionId: 'fake-subagents-min' });
      const subagentsCount = countRecords(recordFile, 'session/subagents');
      for (const [badParams, needle] of [
        [{ sessionId: 'bad', endedLimit: 0 }, 'endedLimit'],
        [{ sessionId: 'bad', endedLimit: 101 }, 'endedLimit'],
        [{ sessionId: 'bad', endedLimit: 1.5 }, 'endedLimit'],
        [{ sessionId: 'bad', endedCursor: '' }, 'endedCursor'],
        [{ sessionId: 'bad', extra: 1 }, 'unknown parameter'],
        [{}, 'sessionId'],
      ]) {
        await expectInvalidParams(client.request('zcode/sessionSubagents', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'session/subagents'), subagentsCount);
      await expectRpcError(client.request('zcode/sessionSubagents', { sessionId: 'fake-error-numeric' }), {
        code: -32004, messageIncludes: ['fake subagents failure'], data: { area: 'subagents' },
      });
      await expectRpcError(client.request('zcode/sessionSubagents', { sessionId: 'fake-error-string' }), {
        code: -32603, messageIncludes: ['ModelNotFound'], data: { zcodeCode: 'ModelNotFound' },
      });

      // --- zcode/sessionGoal ---
      for (const action of ['show', 'set', 'replace', 'pause', 'resume', 'clear']) {
        const goalRes = await client.request('zcode/sessionGoal', {
          sessionId: 'fake-goal-1', action, inputId: 'in-goal', objective: 'ship the test', expectedRevision: 3,
        });
        assert.deepEqual(paramsOf(recordFile, 'session/goal'), {
          sessionId: 'fake-goal-1', action, inputId: 'in-goal', objective: 'ship the test', expectedRevision: 3,
        });
        assert.deepEqual(goalRes, {
          response: { action, objective: 'ship the test', revision: 3 },
          startedTurn: action === 'resume',
        });
        assert.ok(!('snapshot' in goalRes) && !JSON.stringify(goalRes).includes('must-not-leak'));
      }
      await client.request('zcode/sessionGoal', { sessionId: 'fake-goal-show', action: 'show' });
      assert.deepEqual(paramsOf(recordFile, 'session/goal'), { sessionId: 'fake-goal-show', action: 'show' });
      const goalCount = countRecords(recordFile, 'session/goal');
      for (const [badParams, needle] of [
        [{ sessionId: 'bad', action: 'start' }, 'action'],
        [{ sessionId: 'bad' }, 'action'],
        [{ sessionId: 'bad', action: 'set', objective: 42 }, 'objective'],
        [{ sessionId: 'bad', action: 'set', expectedRevision: -1 }, 'expectedRevision'],
        [{ sessionId: 'bad', action: 'set', inputId: '' }, 'inputId'],
        [{ sessionId: 'bad', action: 'show', extra: 1 }, 'unknown parameter'],
        [{ action: 'show' }, 'sessionId'],
      ]) {
        await expectInvalidParams(client.request('zcode/sessionGoal', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'session/goal'), goalCount);
      await expectRpcError(client.request('zcode/sessionGoal', { sessionId: 'fake-error-numeric', action: 'show' }), {
        code: -32009, messageIncludes: ['fake goal revision mismatch'], data: { expectedRevision: 2 },
      });
      await expectRpcError(client.request('zcode/sessionGoal', { sessionId: 'fake-error-string', action: 'show' }), {
        code: -32603, messageIncludes: ['ModelNotFound'], data: { zcodeCode: 'ModelNotFound' },
      });

      // --- zcode/sessionTodos (derived from session/read, never todo/checklist) ---
      const todosRes = await client.request('zcode/sessionTodos', { sessionId: 'fake-rich' });
      assert.deepEqual(paramsOf(recordFile, 'session/read'), { sessionId: 'fake-rich', contentProfile: 'index' });
      assert.deepEqual(todosRes, {
        sessionId: 'fake-rich',
        todos: [
          { content: 'derived todo 1', status: 'in_progress', priority: 'high' },
          { content: 'derived todo 2', status: 'completed', priority: 'low' },
        ],
        todoGroups: [{
          id: 'grp-1', source: 'goal', goalIteration: 1, targetId: 'tgt-1',
          startedAt: Date.parse('2026-12-10T00:00:00.000Z'), updatedAt: Date.parse('2026-12-10T01:00:00.000Z'),
          todos: [{ content: 'group todo', status: 'pending', priority: 'medium' }],
        }],
      });
      assert.ok(!JSON.stringify(todosRes).includes('must-not-leak'));
      const emptyTodos = await client.request('zcode/sessionTodos', { sessionId: 'fake-todo-empty' });
      assert.deepEqual(emptyTodos, { sessionId: 'fake-todo-empty', todos: [], todoGroups: [] });
      assert.equal(countRecords(recordFile, 'todo/checklist'), 0, 'sessionTodos must derive from session/read, never todo/checklist');
      const readCount = countRecords(recordFile, 'session/read');
      for (const [badParams, needle] of [
        [{ sessionId: 'bad', extra: 1 }, 'unknown parameter'],
        [{ sessionId: 'bad', _meta: {} }, 'unknown parameter'],
        [{ sessionId: '' }, 'sessionId'],
        [{}, 'sessionId'],
      ]) {
        await expectInvalidParams(client.request('zcode/sessionTodos', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'session/read'), readCount, 'invalid sessionTodos params must not trigger session/read');
      await expectRpcError(client.request('zcode/sessionTodos', { sessionId: 'fake-read-error' }), {
        code: -32004, messageIncludes: ['fake session/read failure'],
      });
      await expectRpcError(client.request('zcode/sessionTodos', { sessionId: 'fake-error-string' }), {
        code: -32603, messageIncludes: ['ModelNotFound', 'model not found: mock/missing'], data: { zcodeCode: 'ModelNotFound' },
      });
      await expectRpcError(client.request('zcode/todoChecklist', { sessionId: 'fake-rich' }), {
        code: -32601, messageIncludes: ['method not found'],
      });
      assert.equal(countRecords(recordFile, 'todo/checklist'), 0);

      // --- zcode/cancelBackgroundTask ---
      const cancelRes = await client.request('zcode/cancelBackgroundTask', { sessionId: 'fake-bg-1', taskId: 'task-bg-1' });
      assert.deepEqual(paramsOf(recordFile, 'session/cancelBackgroundTask'), { sessionId: 'fake-bg-1', taskId: 'task-bg-1' });
      assert.deepEqual(cancelRes, {
        cancelled: true, reason: 'user_request', status: 'cancelled', taskId: 'task-bg-1',
        snapshot: {
          taskId: 'task-bg-1', toolCallId: 'call-bg-1', toolName: 'Bash', taskKind: 'shell', blocked: false,
          cancellable: true, command: 'sleep 10', description: 'background task', status: 'cancelled', pid: 1234,
          startedAt: '2026-12-01T00:00:00.000Z', outputTail: 'tail',
        },
      });
      assert.ok(!JSON.stringify(cancelRes).includes('must-not-leak'));
      const cancelCount = countRecords(recordFile, 'session/cancelBackgroundTask');
      for (const [badParams, needle] of [
        [{ sessionId: 'bad' }, 'taskId'],
        [{ sessionId: 'bad', taskId: '' }, 'taskId'],
        [{ sessionId: 'bad', taskId: 't', extra: 1 }, 'unknown parameter'],
        [{ taskId: 't' }, 'sessionId'],
      ]) {
        await expectInvalidParams(client.request('zcode/cancelBackgroundTask', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'session/cancelBackgroundTask'), cancelCount);
      await expectRpcError(client.request('zcode/cancelBackgroundTask', { sessionId: 'fake-error-numeric', taskId: 't' }), {
        code: -32031, messageIncludes: ['fake background task not cancellable'], data: { taskId: 'task-x' },
      });
      await expectRpcError(client.request('zcode/cancelBackgroundTask', { sessionId: 'fake-error-string', taskId: 't' }), {
        code: -32603, messageIncludes: ['ModelNotFound'], data: { zcodeCode: 'ModelNotFound' },
      });
    });
    console.log('zcode/* extensions (session-scoped): whitelist + return + error passthrough passed');

    // v) zcode/* 扩展方法（MCP / provider）：严格 schema、敏感值不泄漏、错误透传
    await runWithPlugin({}, async (client, _init, recordFile) => {
      // --- zcode/mcpList ---
      const workspace = {
        workspacePath: 'C:/work/mcp', workspaceIdentity: 'ident-1', workspaceKey: 'key-1', remoteSessionId: 'remote-1',
      };
      const servers = [
        {
          name: 'stdio-srv', command: 'node', args: ['server.js', '--flag'],
          env: [{ name: 'TOKEN', value: 'fixture-env-value' }],
          scope: 'workspace', isolation: 'session', cwd: 'C:/work/mcp', protocolVersion: 'auto', alwaysLoad: true, timeoutMs: 5000,
        },
        {
          name: 'http-srv', type: 'http', url: 'https://mcp.example/v1',
          headers: [{ name: 'Authorization', value: 'Bearer fixture-header-value' }],
          oauth: { type: 'client_credentials', clientId: 'cid', clientSecret: 'fixture-client-secret', clientName: 'C', scope: 'read' },
        },
        {
          name: 'sse-srv', type: 'sse', url: 'https://sse.example/events', headers: [],
          oauth: { type: 'authorization_code', clientId: 'cid2', redirectPath: '/cb', scope: '' },
        },
      ];
      const listRes = await client.request('zcode/mcpList', { workspace, mcpServers: servers, mode: 'connect' });
      assert.deepEqual(paramsOf(recordFile, 'mcp/list'), {
        workspace,
        mcpServers: [
          {
            name: 'stdio-srv', command: 'node', args: ['server.js', '--flag'],
            env: [{ name: 'TOKEN', value: 'fixture-env-value' }],
            scope: 'workspace', isolation: 'session', cwd: 'C:/work/mcp', protocolVersion: 'auto', alwaysLoad: true, timeoutMs: 5000,
          },
          {
            name: 'http-srv', type: 'http', url: 'https://mcp.example/v1',
            headers: [{ name: 'Authorization', value: 'Bearer fixture-header-value' }],
            oauth: { type: 'client_credentials', clientId: 'cid', clientSecret: 'fixture-client-secret', clientName: 'C', scope: 'read' },
          },
          {
            name: 'sse-srv', type: 'sse', url: 'https://sse.example/events', headers: [],
            oauth: { type: 'authorization_code', clientId: 'cid2', redirectPath: '/cb', scope: '' },
          },
        ],
        mode: 'connect',
      });
      assert.deepEqual(listRes, {
        statuses: {
          'srv-stdio': {
            status: 'connected', transport: 'stdio', toolCount: 3, updatedAt: '2026-12-01T00:00:00.000Z',
            workspaceTrust: {
              declarationDigest: 'a'.repeat(64), sourcePaths: ['C:/work/mcp.json'], display: 'Workspace MCP',
              trusted: true, configuredEnabled: true, transport: 'stdio',
            },
            authorization: {
              type: 'oauth', authorizationUrl: 'https://auth.example/start', startedAt: '2026-12-01T00:00:00.000Z',
            },
          },
          'srv-http': {
            status: 'error', transport: 'http', toolCount: 0, updatedAt: '2026-12-01T00:00:00.000Z',
            error: 'connect failed', failureKind: 'transport', serverRequestId: 'req-9', protocolEra: 'legacy',
          },
        },
      });
      assert.ok(!JSON.stringify(listRes).includes('must-not-leak'));
      assert.ok(!JSON.stringify(listRes).includes('fixture-env-value'));
      assert.ok(!JSON.stringify(listRes).includes('fixture-header-value'));
      assert.ok(!JSON.stringify(listRes).includes('fixture-client-secret'));

      await client.request('zcode/mcpList', { workspace: { workspacePath: 'C:/only-path' } });
      assert.deepEqual(paramsOf(recordFile, 'mcp/list'), {
        workspace: { workspacePath: 'C:/only-path', workspaceKey: 'C:/only-path' },
      });
      await client.request('zcode/mcpList', {
        workspace: { workspacePath: 'C:/identified', workspaceIdentity: 'ident-x' }, mode: 'status',
      });
      assert.deepEqual(paramsOf(recordFile, 'mcp/list'), {
        workspace: { workspacePath: 'C:/identified', workspaceIdentity: 'ident-x', workspaceKey: 'ident-x' },
        mode: 'status',
      });

      const mcpListCount = countRecords(recordFile, 'mcp/list');
      const secretMarker = 'fixture-secret-marker-1';
      for (const [badParams, needle] of [
        [{}, 'workspace'],
        [{ workspace: { workspacePath: 'C:/w', extra: 1 } }, 'workspace.extra'],
        [{ workspace: { workspaceKey: 'only-key' } }, 'workspacePath'],
        [{ workspace: { workspacePath: '' } }, 'workspacePath'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: 'nope' }, 'mcpServers'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 's', type: 'stdio', command: 'node', args: [], env: [] }] }, 'stdio entries omit type'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 's', command: 'node', env: [] }] }, 'args'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 's', command: 'node', args: [1], env: [] }] }, 'args'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 's', command: 'node', args: [], env: [{ name: 'K', value: secretMarker, extra: 'x' }] }] }, 'env[0].extra'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 'h', type: 'http', url: 'https://x' }] }, 'headers'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 'h', type: 'http', url: 'https://x', headers: [{ name: '', value: secretMarker }] }] }, 'headers[0].name'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 'h', type: 'http', url: 'https://x', headers: [], extra: 1 }] }, 'mcpServers[0].extra'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 'h', type: 'http', url: 'https://x', headers: [], oauth: { type: 'bogus' } }] }, 'oauth.type'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 'h', type: 'http', url: 'https://x', headers: [], oauth: { type: 'client_credentials', clientId: 'c' } }] }, 'clientSecret'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 'h', type: 'http', url: 'https://x', headers: [], oauth: { type: 'authorization_code', extra: 1 } }] }, 'oauth.extra'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 's', command: 'node', args: [], env: [], timeoutMs: 0 }] }, 'timeoutMs'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 's', command: 'node', args: [], env: [], scope: 'global' }] }, 'scope'],
        [{ workspace: { workspacePath: 'C:/w' }, mcpServers: [{ name: 's', command: 'node', args: [], env: [], protocolVersion: 'v9' }] }, 'protocolVersion'],
        [{ workspace: { workspacePath: 'C:/w' }, mode: 'bogus' }, 'mode'],
        [{ workspace: { workspacePath: 'C:/w' }, _meta: {} }, 'unknown parameter'],
      ]) {
        await expectRpcError(client.request('zcode/mcpList', badParams), {
          code: -32602, messageIncludes: [needle], messageExcludes: [secretMarker],
        });
      }
      assert.equal(countRecords(recordFile, 'mcp/list'), mcpListCount, 'invalid mcpList params must not reach ZCode');
      await expectRpcError(client.request('zcode/mcpList', { workspace: { workspacePath: 'fake-error-numeric' } }), {
        code: -32018, messageIncludes: ['fake mcp list failure'], data: { area: 'mcp' },
      });
      await expectRpcError(client.request('zcode/mcpList', { workspace: { workspacePath: 'fake-error-string' } }), {
        code: -32603, messageIncludes: ['InvalidMcpRequest', 'mcp request rejected'], data: { zcodeCode: 'InvalidMcpRequest' },
      });

      // --- zcode/mcpReadResource ---
      const instance = { runtimeId: 'rt-1', generation: 2, appIdentity: 'b'.repeat(64), token: 'fixture-instance-token' };
      const resWorkspace = { workspacePath: 'C:/work/res' };
      const readRes = await client.request('zcode/mcpReadResource', {
        instance, workspace: resWorkspace, sessionId: 'fake-res-1', pluginId: 'plugin-1', serverName: 'mcp-srv',
        uri: 'file:///workspace/readme.md',
      });
      assert.deepEqual(paramsOf(recordFile, 'mcp/readResource'), {
        instance,
        workspace: { workspacePath: 'C:/work/res', workspaceKey: 'C:/work/res' },
        sessionId: 'fake-res-1', pluginId: 'plugin-1', serverName: 'mcp-srv', uri: 'file:///workspace/readme.md',
      });
      assert.deepEqual(readRes, {
        contents: [{
          uri: 'file:///workspace/readme.md', mimeType: 'text/markdown', text: 'resource text',
          _meta: { zcode: { source: 'workspace' } },
        }],
      });
      assert.ok(!JSON.stringify(readRes).includes('must-not-leak'));
      const longUri = 'file:///' + 'u'.repeat(2048 - 8);
      await client.request('zcode/mcpReadResource', {
        instance, workspace: resWorkspace, sessionId: 'fake-res-2', pluginId: 'plugin-1', serverName: 'mcp-srv', uri: longUri,
      });
      assert.equal(paramsOf(recordFile, 'mcp/readResource').uri.length, 2048);
      const readCount = countRecords(recordFile, 'mcp/readResource');
      const baseRead = {
        instance, workspace: resWorkspace, sessionId: 'fake-res-1', pluginId: 'plugin-1', serverName: 'mcp-srv', uri: 'file:///x',
      };
      for (const [badParams, needle] of [
        [{ ...baseRead, extra: 1 }, 'unknown parameter'],
        [{ ...baseRead, _meta: {} }, 'unknown parameter'],
        [{ ...baseRead, uri: '' }, 'uri'],
        [{ ...baseRead, uri: 'file:///' + 'x'.repeat(2049) }, '2048'],
        [{ ...baseRead, sessionId: '' }, 'sessionId'],
        [{ ...baseRead, pluginId: '' }, 'pluginId'],
        [{ ...baseRead, serverName: '' }, 'serverName'],
        [{ ...baseRead, instance: { ...instance, extra: 1 } }, 'instance.extra'],
        [{ ...baseRead, instance: { ...instance, generation: 0 } }, 'generation'],
        [{ ...baseRead, instance: { ...instance, generation: 1.5 } }, 'generation'],
        [{ ...baseRead, instance: { ...instance, appIdentity: 'B'.repeat(64) } }, '64-character lowercase hex'],
        [{ ...baseRead, instance: { ...instance, appIdentity: 'b'.repeat(63) } }, '64-character lowercase hex'],
        [{ ...baseRead, instance: { ...instance, token: '' } }, 'token'],
        [{ ...baseRead, instance: { runtimeId: 'rt-1', generation: 2, appIdentity: 'b'.repeat(64) } }, 'token'],
        [{ ...baseRead, workspace: { workspacePath: 'C:/w', extra: 1 } }, 'workspace.extra'],
        [{ instance, workspace: resWorkspace, sessionId: 'x', pluginId: 'p', serverName: 's' }, 'uri'],
      ]) {
        await expectRpcError(client.request('zcode/mcpReadResource', badParams), {
          code: -32602, messageIncludes: [needle], messageExcludes: ['fixture-instance-token'],
        });
      }
      assert.equal(countRecords(recordFile, 'mcp/readResource'), readCount, 'invalid mcpReadResource params must not reach ZCode');
      await expectRpcError(client.request('zcode/mcpReadResource', { ...baseRead, workspace: { workspacePath: 'fake-error-numeric' } }), {
        code: -32018, messageIncludes: ['fake mcp read failure'], data: { area: 'mcp' },
      });
      await expectRpcError(client.request('zcode/mcpReadResource', { ...baseRead, workspace: { workspacePath: 'fake-error-string' } }), {
        code: -32603, messageIncludes: ['InvalidMcpRequest', 'mcp request rejected'], data: { zcodeCode: 'InvalidMcpRequest' },
      });

      // --- zcode/mcpTrust ---
      const trustDigest = 'c'.repeat(64);
      const trustBase = {
        workspace: { workspacePath: 'C:/work/trust' }, serverName: 'mcp-srv', declarationDigest: trustDigest, trusted: true,
      };
      const trustRes = await client.request('zcode/mcpTrust', trustBase);
      assert.deepEqual(paramsOf(recordFile, 'workspace/mcp/trust'), {
        workspace: { workspacePath: 'C:/work/trust', workspaceKey: 'C:/work/trust' },
        serverName: 'mcp-srv', declarationDigest: trustDigest, trusted: true,
      });
      assert.deepEqual(trustRes, { accepted: true });
      const untrustRes = await client.request('zcode/mcpTrust', { ...trustBase, trusted: false });
      assert.deepEqual(untrustRes, { accepted: false, reasonCode: 'workspace_mcp_declaration_changed' });
      const trustCount = countRecords(recordFile, 'workspace/mcp/trust');
      for (const [badParams, needle] of [
        [{ ...trustBase, extra: 1 }, 'unknown parameter'],
        [{ ...trustBase, _meta: {} }, 'unknown parameter'],
        [{ ...trustBase, declarationDigest: 'c'.repeat(63) }, 'declarationDigest'],
        [{ ...trustBase, declarationDigest: 'C'.repeat(64) }, 'declarationDigest'],
        [{ ...trustBase, declarationDigest: 'g'.repeat(64) }, 'declarationDigest'],
        [{ ...trustBase, trusted: 'yes' }, 'trusted'],
        [{ workspace: { workspacePath: 'C:/w' }, serverName: 'mcp-srv', declarationDigest: trustDigest }, 'trusted'],
        [{ ...trustBase, serverName: '' }, 'serverName'],
        [{ ...trustBase, workspace: { workspacePath: 'C:/w', extra: 1 } }, 'workspace.extra'],
        [{ serverName: 'mcp-srv', declarationDigest: trustDigest, trusted: true }, 'workspace'],
      ]) {
        await expectInvalidParams(client.request('zcode/mcpTrust', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'workspace/mcp/trust'), trustCount);
      await expectRpcError(client.request('zcode/mcpTrust', { ...trustBase, workspace: { workspacePath: 'fake-error-numeric' } }), {
        code: -32018, messageIncludes: ['fake trust failure'], data: { area: 'trust' },
      });
      await expectRpcError(client.request('zcode/mcpTrust', { ...trustBase, workspace: { workspacePath: 'fake-error-string' } }), {
        code: -32603, messageIncludes: ['InvalidTrustRequest', 'trust request rejected'], data: { zcodeCode: 'InvalidTrustRequest' },
      });

      // --- zcode/providerRefreshRegistry ---
      const refreshRes = await client.request('zcode/providerRefreshRegistry', { reason: 'live refresh check' });
      assert.deepEqual(paramsOf(recordFile, 'provider/refreshRegistry'), { reason: 'live refresh check' });
      assert.deepEqual(refreshRes, { refreshed: true });
      assert.ok(!JSON.stringify(refreshRes).includes('must-not-leak'));
      const refreshCount = countRecords(recordFile, 'provider/refreshRegistry');
      for (const [badParams, needle] of [
        [{}, 'reason'],
        [{ reason: '' }, 'reason'],
        [{ reason: 42 }, 'reason'],
        [{ reason: 'ok', extra: 1 }, 'unknown parameter'],
        [{ reason: 'ok', _meta: {} }, 'unknown parameter'],
      ]) {
        await expectInvalidParams(client.request('zcode/providerRefreshRegistry', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'provider/refreshRegistry'), refreshCount);
      await expectRpcError(client.request('zcode/providerRefreshRegistry', { reason: 'fake-error-numeric' }), {
        code: -32019, messageIncludes: ['fake provider refresh unavailable'], data: { area: 'provider' },
      });
      await expectRpcError(client.request('zcode/providerRefreshRegistry', { reason: 'fake-error-string' }), {
        code: -32603, messageIncludes: ['InvalidProviderRequest', 'provider refresh rejected'], data: { zcodeCode: 'InvalidProviderRequest' },
      });

      // --- zcode/providerTestModelConnectivity ---
      const connBase = {
        workspace: { workspacePath: 'C:/work/prov' },
        selection: { providerId: 'mock:p', modelId: 'm1' },
      };
      const connRes = await client.request('zcode/providerTestModelConnectivity', {
        ...connBase,
        selection: { providerId: 'mock:p', modelId: 'm1', options: { reasoningLevel: 'high' } },
      });
      assert.deepEqual(paramsOf(recordFile, 'provider/testModelConnectivity'), {
        workspace: { workspacePath: 'C:/work/prov', workspaceKey: 'C:/work/prov' },
        selection: { providerId: 'mock:p', modelId: 'm1', options: { reasoningLevel: 'high' } },
      });
      assert.deepEqual(connRes, { success: true });
      assert.ok(!JSON.stringify(connRes).includes('must-not-leak'));
      await client.request('zcode/providerTestModelConnectivity', connBase);
      assert.deepEqual(paramsOf(recordFile, 'provider/testModelConnectivity'), {
        workspace: { workspacePath: 'C:/work/prov', workspaceKey: 'C:/work/prov' },
        selection: { providerId: 'mock:p', modelId: 'm1' },
      });
      const connCount = countRecords(recordFile, 'provider/testModelConnectivity');
      for (const [badParams, needle] of [
        [{ ...connBase, extra: 1 }, 'unknown parameter'],
        [{ workspace: connBase.workspace }, 'selection'],
        [{ selection: connBase.selection }, 'workspace'],
        [{ ...connBase, workspace: { workspacePath: 'C:/w', extra: 1 } }, 'workspace.extra'],
        [{ ...connBase, selection: { providerId: 'mock:p' } }, 'modelId'],
        [{ ...connBase, selection: { modelId: 'm1' } }, 'providerId'],
        [{ ...connBase, selection: { ...connBase.selection, extra: 1 } }, 'selection.extra'],
        [{ ...connBase, selection: { ...connBase.selection, options: { reasoningLevel: '' } } }, 'reasoningLevel'],
        [{ ...connBase, selection: { ...connBase.selection, options: { extra: 1 } } }, 'options.extra'],
        [{ ...connBase, selection: { ...connBase.selection, options: 'high' } }, 'options'],
      ]) {
        await expectInvalidParams(client.request('zcode/providerTestModelConnectivity', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'provider/testModelConnectivity'), connCount);
      await expectRpcError(client.request('zcode/providerTestModelConnectivity', {
        ...connBase, workspace: { workspacePath: 'fake-error-numeric' },
      }), {
        code: -32018, messageIncludes: ['fake provider connectivity unavailable'], data: { area: 'provider' },
      });
      await expectRpcError(client.request('zcode/providerTestModelConnectivity', {
        ...connBase, workspace: { workspacePath: 'fake-error-string' },
      }), {
        code: -32603, messageIncludes: ['InvalidProviderRequest', 'provider connectivity rejected'], data: { zcodeCode: 'InvalidProviderRequest' },
      });

      // --- zcode/providerUpdateAccountConfig ---
      const updateBase = {
        revision: 'rev-1',
        basedOnZCodeBuiltinRevision: 'builtin-rev-9',
        providers: { 'mock:p': { label: 'Mock Provider', models: [{ id: 'm1', disabled: false }], nested: { keep: true } } },
        states: {
          'mock:p': { availability: 'available', entitled: true, current: true, connectionKey: 'conn-1', effectiveAt: 1700000000 },
          'mock:q': { availability: 'unavailable', entitled: false, unavailableReason: 'not-authenticated' },
        },
      };
      const updateRes = await client.request('zcode/providerUpdateAccountConfig', updateBase);
      assert.deepEqual(paramsOf(recordFile, 'provider/updateAccountConfig'), updateBase);
      assert.deepEqual(updateRes, { receivedRevision: 'rev-1', providerCount: 1, status: 'received' });
      assert.ok(!JSON.stringify(updateRes).includes('must-not-leak'));
      const unchangedRes = await client.request('zcode/providerUpdateAccountConfig', {
        revision: 'rev-unchanged', basedOnZCodeBuiltinRevision: 'builtin-rev-9', providers: {}, states: {},
      });
      assert.deepEqual(unchangedRes, { receivedRevision: 'rev-unchanged', providerCount: 0, status: 'unchanged' });
      assert.deepEqual(paramsOf(recordFile, 'provider/updateAccountConfig').providers, {});
      const updateCount = countRecords(recordFile, 'provider/updateAccountConfig');
      const minimalUpdate = {
        revision: 'rev-1', basedOnZCodeBuiltinRevision: 'builtin-rev-9',
        providers: { 'mock:p': { nested: true } },
        states: { 'mock:p': { availability: 'available', entitled: true } },
      };
      for (const [badParams, needle] of [
        [{ ...minimalUpdate, extra: 1 }, 'unknown parameter'],
        [{ ...minimalUpdate, revision: '' }, 'revision'],
        [{ ...minimalUpdate, basedOnZCodeBuiltinRevision: '' }, 'basedOnZCodeBuiltinRevision'],
        [{ ...minimalUpdate, providers: [] }, 'providers'],
        [{ ...minimalUpdate, states: [] }, 'states'],
        [{ ...minimalUpdate, states: { 'mock:p': { availability: 'busy', entitled: true } } }, 'availability'],
        [{ ...minimalUpdate, states: { 'mock:p': { availability: 'available' } } }, 'entitled'],
        [{ ...minimalUpdate, states: { 'mock:p': { availability: 'available', entitled: true, unavailableReason: 'bogus' } } }, 'unavailableReason'],
        [{ ...minimalUpdate, states: { 'mock:p': { availability: 'available', entitled: true, current: 'yes' } } }, 'current'],
        [{ ...minimalUpdate, states: { 'mock:p': { availability: 'available', entitled: true, connectionKey: 7 } } }, 'connectionKey'],
        [{ ...minimalUpdate, states: { 'mock:p': { availability: 'available', entitled: true, effectiveAt: 'now' } } }, 'effectiveAt'],
        [{ ...minimalUpdate, states: { 'mock:p': { availability: 'available', entitled: true, extra: 1 } } }, 'states[0].extra'],
      ]) {
        await expectInvalidParams(client.request('zcode/providerUpdateAccountConfig', badParams), needle);
      }
      assert.equal(countRecords(recordFile, 'provider/updateAccountConfig'), updateCount);
      await expectRpcError(client.request('zcode/providerUpdateAccountConfig', { ...minimalUpdate, revision: 'fake-error-numeric' }), {
        code: -32018, messageIncludes: ['fake provider config unavailable'], data: { area: 'provider' },
      });
      await expectRpcError(client.request('zcode/providerUpdateAccountConfig', { ...minimalUpdate, revision: 'fake-error-string' }), {
        code: -32603, messageIncludes: ['InvalidProviderRequest', 'provider config rejected'], data: { zcodeCode: 'InvalidProviderRequest' },
      });

      // --- 未登记方法 / 非对象 params ---
      await expectRpcError(client.request('zcode/notRegistered', { x: 1 }), {
        code: -32601, messageIncludes: ['method not found'],
      });
      assert.equal(countRecords(recordFile, 'notRegistered'), 0);
      const usageBefore = countRecords(recordFile, 'session/usage');
      await expectInvalidParams(client.request('zcode/sessionUsage', ['not-an-object']), 'params must be an object');
      assert.equal(countRecords(recordFile, 'session/usage'), usageBefore);
    });
    console.log('zcode/* extensions (MCP/provider): strict schema + redaction + error passthrough passed');

    // i) listZCodeModels：临时会话探测 + disabled 过滤 + 子进程清理
    const listed = await listZCodeModels({ timeoutMs: 10000 });
    assert.deepEqual(
      listed.map((m) => m.id).sort(),
      ['builtin:bigmodel/glm-4.7', 'builtin:bigmodel/glm-4.7-air', 'mock:second/sec-pro'].sort(),
    );
    assert.ok(!listed.some((m) => m.id === 'mock:second/sec-off'), 'disabled model must not be listed');
    const listedBuiltin = listed.find((m) => m.id === 'builtin:bigmodel/glm-4.7');
    assert.equal(listedBuiltin.name, 'GLM-4.7');
    assert.equal(listedBuiltin.group, 'Builtin Provider');
    console.log('Model listing: listZCodeModels passed');

    // j) listZCodeModels 错误路径：假 CLI 立即退出 → reject 且清理子进程
    const failCli = path.join(root, 'resources', 'glm', 'zcode-fail.cjs');
    fs.writeFileSync(failCli, 'process.exit(1);');
    const savedCjs = process.env.ZCODE_CJS;
    process.env.ZCODE_CJS = failCli;
    try {
      await assert.rejects(() => listZCodeModels({ timeoutMs: 5000 }), /exited early/);
    } finally {
      process.env.ZCODE_CJS = savedCjs;
    }
    console.log('Model listing: failure path passed');

    // ---- Session extensions, cursors, fork, rewind, generateText ----
    await runWithPlugin({}, async (client, _init, rec) => {
      const updates2 = client.updates;
      const cursorsNow = () => updates2.filter((u) => u.sessionUpdate === 'cursor_update');

      // _meta.zcode.toolAllowlist reaches ZCode session/create; title generation
      // is switched off by default (one saved model call per session).
      const created2 = await client.request('session/new', {
        cwd: root,
        _meta: { zcode: { toolAllowlist: ['Read', 'Glob', 'Grep'], toolDenylist: ['Bash'] } },
      });
      const sid2 = created2.sessionId;
      const create2 = paramsOf(rec, 'session/create');
      assert.deepEqual(create2.toolAllowlist, ['Read', 'Glob', 'Grep']);
      assert.deepEqual(create2.toolDenylist, ['Bash']);
      assert.equal(create2.titleGenerationEnabled, false, 'titleGenerationEnabled must default to false');
      // Conflicting lists are rejected before reaching ZCode.
      await expectInvalidParams(
        client.request('session/new', { cwd: root, _meta: { zcode: { toolAllowlist: ['Read'], toolDenylist: ['Read'] } } }),
        'both toolAllowlist and toolDenylist',
      );
      // toolAllowlist on resume is forwarded too.
      await client.request('session/load', { sessionId: sid2, cwd: root, _meta: { zcode: { toolAllowlist: ['Read'] } } });
      const resume2 = paramsOf(rec, 'session/resume');
      assert.deepEqual(resume2.toolAllowlist, ['Read']);
      assert.equal(resume2.toolDenylist, undefined, 'resume must not inherit a denylist it was not given');

      // Without session.cursors no cursor_update is sent, but the list is kept.
      await client.request('session/prompt', { sessionId: sid2, prompt: [{ type: 'text', text: 'one' }] });
      assert.equal(cursorsNow().length, 0, 'cursor_update needs clientCapabilities.session.cursors');

      // zcode/generateText: session-scoped, reasoning level from the catalog.
      const gen = await client.request('zcode/generateText', { sessionId: sid2, prompt: 'hi' });
      assert.equal(gen.text, 'generated: ok');
      assert.equal(gen.finishReason, 'stop');
      assert.deepEqual(gen.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 });
      assert.equal(JSON.stringify(gen).includes('must-not-leak'), false, 'generateText result must be rebuilt from a whitelist');
      const genParams = paramsOf(rec, 'workspace/generateText');
      assert.ok(genParams.selection && genParams.selection.providerId, 'selection comes from the session model');
      assert.equal(typeof genParams.selection.options.reasoningLevel, 'string', 'reasoningLevel is filled from the model catalog');
      assert.equal(genParams.querySource, 'zcode_acp_generate_text');
      assert.equal(genParams.workspace.workspacePath, root, 'workspace falls back to the session cwd');
      // messages form + explicit model/level/querySource/operationId
      const gen2 = await client.request('zcode/generateText', {
        sessionId: sid2, messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }],
        reasoningLevel: 'high', querySource: 'test', operationId: 'op-1', maxOutputTokens: 10,
      });
      assert.equal(gen2.text, 'generated: ok');
      const genParams2 = paramsOf(rec, 'workspace/generateText');
      assert.deepEqual(genParams2.messages, [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }]);
      assert.equal(genParams2.selection.options.reasoningLevel, 'high');
      assert.equal(genParams2.querySource, 'test');
      assert.equal(genParams2.operationId, 'op-1');
      assert.equal(genParams2.maxOutputTokens, 10);
      // Validation
      await expectInvalidParams(client.request('zcode/generateText', { sessionId: sid2, prompt: 'x', messages: [{ role: 'user', content: 'y' }] }), 'exactly one of prompt or messages');
      await expectInvalidParams(client.request('zcode/generateText', { sessionId: sid2 }), 'exactly one of prompt or messages');
      await expectInvalidParams(client.request('zcode/generateText', { sessionId: sid2, messages: [{ role: 'tool', content: 'y', toolCallId: 't' }] }), 'messages[0]');
      await expectInvalidParams(client.request('zcode/generateText', { sessionId: sid2, prompt: 'x', model: 'not-a-model-value' }), 'providerId/modelId');
      await expectInvalidParams(client.request('zcode/generateText', { sessionId: sid2, prompt: 'x', extra: 1 }), 'unknown parameter');
      await expectRpcError(client.request('zcode/generateText', { sessionId: 'nope', prompt: 'x' }), { code: -32002 });
      // ZCode error passthrough (numeric code kept as-is; marker rides in prompt)
      await expectRpcError(client.request('zcode/generateText', { sessionId: sid2, prompt: 'fake-error-numeric' }), { code: -32005, messageIncludes: ['fake generate failure'] });
      console.log('zcode/generateText: catalog defaults + validation + passthrough passed');
    });
    console.log('Session extensions: toolAllowlist/toolDenylist + titleGenerationEnabled + generateText passed');

    // ---- cursors + fork + rewind (client advertises session.cursors/rewind) ----
    await runWithPlugin({}, async (client, _init, rec) => {
      const ups = client.updates;
      const cursorIds = () => ups.filter((u) => u.sessionUpdate === 'cursor_update').map((u) => u.cursorId);
      const forkRecords = () => recordsOf(rec, 'session/fork');
      const { sessionId: sid } = await client.request('session/new', { cwd: root });
      await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'first' }] });
      await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'second' }] });
      assert.deepEqual(cursorIds(), ['cur-1', 'cur-2']);
      const cur1 = ups.find((u) => u.sessionUpdate === 'cursor_update' && u.cursorId === 'cur-1');
      assert.deepEqual(cur1.anchor, { type: 'agent_message', messageId: 'msg-asst-1', position: 'after' });
      assert.deepEqual(cur1.capabilities, { fork: {}, rewind: {} });
      assert.equal(cur1._sessionId, sid);

      // fork at cur-1: new ACP session, ZCode fork targeted at that turn's assistant message.
      const before = ups.length;
      const forked = await client.request('session/fork', { sessionId: sid, cursorId: 'cur-1', cwd: root });
      assert.ok(forked.sessionId && forked.sessionId !== sid);
      assert.ok(forked.modes && Array.isArray(forked.configOptions) && forked.configOptions.length > 0);
      const forkParams = forkRecords()[forkRecords().length - 1].params;
      assert.deepEqual(forkParams.target, { kind: 'message', messageId: 'msg-asst-1' });
      assert.equal(forkParams.sessionId, sid);
      // The fork inherits no cursors.
      assert.equal(ups.slice(before).filter((u) => u.sessionUpdate === 'cursor_update' && u._sessionId === forked.sessionId).length, 0);
      // fork with an unknown cursor is -32602
      await expectInvalidParams(client.request('session/fork', { sessionId: sid, cursorId: 'nope' }), 'was not announced');
      // fork on a session without turns is -32602
      const fresh = await client.request('session/new', { cwd: root });
      await expectInvalidParams(client.request('session/fork', { sessionId: fresh.sessionId }), 'no completed turn');

      // rewind at cur-1: same ACP id, session_rewound first, later cursors gone.
      const beforeRw = ups.length;
      assert.deepEqual(await client.request('session/rewind', { sessionId: sid, cursorId: 'cur-1' }), {});
      const rwEvents = ups.slice(beforeRw).filter((u) => u.sessionUpdate === 'session_rewound');
      assert.equal(rwEvents.length, 1);
      assert.equal(rwEvents[0].cursorId, 'cur-1');
      assert.equal(rwEvents[0]._sessionId, sid, 'session_rewound keeps the ACP session id');
      // Rewinding to a removed cursor fails.
      await expectInvalidParams(client.request('session/rewind', { sessionId: sid, cursorId: 'cur-2' }), 'no longer exists');
      // Rewind is a ZCode fork onto the same turn.
      assert.equal(forkRecords()[forkRecords().length - 1].params.target.messageId, 'msg-asst-1');
      // The next prompt runs on the fork under the same ACP id and continues the cursor sequence.
      const beforeP = ups.length;
      const p = await client.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'after rewind' }] });
      assert.equal(p.stopReason, 'end_turn');
      const sent = ups.slice(beforeP).filter((u) => u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'cursor_update');
      assert.ok(sent.length > 0 && sent.every((u) => u._sessionId === sid), 'post-rewind updates keep the ACP session id');
      assert.equal(cursorIds()[cursorIds().length - 1], 'cur-3');
      // Rewinding to the latest cursor is a no-op (no new fork).
      const forksBefore = forkRecords().length;
      assert.deepEqual(await client.request('session/rewind', { sessionId: sid, cursorId: 'cur-3' }), {});
      assert.equal(forkRecords().length, forksBefore);
      // session/rewind requires a cursorId
      await expectInvalidParams(client.request('session/rewind', { sessionId: sid }), 'cursorId');
      console.log('ACP cursors + session/fork + session/rewind passed');
    }, { clientCapabilities: { session: { cursors: {}, rewind: {} } } });
    console.log('Cursors / fork / rewind tests passed');
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

await testMcpForwarding();
console.log('MCP forwarding tests passed');
// Local partial run: stop before the real ZCode sections (node test-cindy-acp.mjs --fake-only).
if (process.argv.includes('--fake-only')) process.exit(0);

// 1) Test worker.js detect
console.log('=== 1. worker.js detect ===');
const worker = createJsonRpcClient(path.join(PLUGIN_DIR, 'worker.cjs'));
const detectRes = await worker.request('detect', { locale: 'zh-CN' });
console.log('detect:', JSON.stringify(detectRes));
worker.close();
if (!detectRes.available) throw new Error('detect returned unavailable');

// Shared budget for all real-call sections below (6 minutes); exceeded = SKIP.
const realCallBudget = createBudget(REAL_CALL_BUDGET_MS);

// 2) Test zcode-acp.js: initialize -> session/new -> tool call + permission approval -> close
console.log('\n=== 2. zcode-acp.js initialize + session/new + permission + tool ===');
const acp = createJsonRpcClient(path.join(HERE, 'zcode-acp.cjs'));
let permissionRequests = 0;
acp.setServerRequestHandler((msg) => {
  console.log('\n[acp <- agent request]', msg.method, JSON.stringify(msg.params).slice(0, 300));
  if (msg.method === 'session/request_permission') {
    permissionRequests++;
    const allow = (msg.params.options || []).find((o) => o.kind === 'allow_once') || msg.params.options[0];
    console.log('[cindy-mock] approving permission with optionId:', allow.optionId);
    return { outcome: { outcome: 'selected', optionId: allow.optionId } };
  }
  return { error: { code: -32601, message: 'unsupported' } };
});

const init = await acp.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
console.log('init:', JSON.stringify(init));

const created = await acp.request('session/new', { cwd: HERE, mcpServers: [] });
console.log('session/new:', JSON.stringify(created));
const sid = created.sessionId;

// Explicitly set mode=default (build) so Bash triggers permission approval
const setMode = await acp.request('session/set_config_option', { sessionId: sid, configId: 'mode', value: 'default' });
console.log('set_config_option(mode=default):', JSON.stringify(setMode));

console.log('Sending prompt that triggers Bash tool...');
const promptOutcome = await runWithModelFallback(acp, sid, created.configOptions, () =>
  acp.request('session/prompt', {
    sessionId: sid,
    prompt: [{ type: 'text', text: '请用 Bash 工具执行 echo cindy-zcode-ok，然后只回复执行结果。' }],
  }),
  realCallBudget,
);
if (promptOutcome.ok) {
  console.log('\nprompt result:', JSON.stringify(promptOutcome.result), 'permissionRequests:', permissionRequests);
} else if (promptOutcome.budgetExceeded) {
  console.log('\nSKIP: model fallback budget exceeded');
} else {
  console.log(`\nSKIP: no usable model (${describeNoUsableModel(promptOutcome)})`);
}

await closeSessionSafe(acp, sid);
acp.close();

// 3) Test session/resume on a fresh process
console.log('\n=== 3. zcode-acp.js session/resume on fresh process ===');
const acp2 = createJsonRpcClient(path.join(HERE, 'zcode-acp.cjs'));
await acp2.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
// session/resume must not replay history (ACP v1); quiet stays on as a safety
// net so any unexpected session/update never leaks message bodies to stdout.
acp2.setQuiet(true);
let resumed;
try {
  resumed = await acp2.request('session/resume', { sessionId: sid, cwd: HERE, mcpServers: [] });
} finally {
  acp2.setQuiet(false);
}
console.log('session/resume:', JSON.stringify(resumed));
const promptOutcome2 = await runWithModelFallback(acp2, sid, resumed.configOptions, () =>
  acp2.request('session/prompt', {
    sessionId: sid,
    prompt: [{ type: 'text', text: '刚才让你 echo 的字符串是什么？只回复那个字符串，不要调用工具。' }],
  }),
  realCallBudget,
);
if (promptOutcome2.ok) {
  console.log('\nresume prompt result:', JSON.stringify(promptOutcome2.result));
} else if (promptOutcome2.budgetExceeded) {
  console.log('\nSKIP: model fallback budget exceeded');
} else {
  console.log(`\nSKIP: no usable model (${describeNoUsableModel(promptOutcome2)})`);
}
await closeSessionSafe(acp2, sid);
acp2.close();

// 4) Real ZCode: model selection end-to-end（模型 id 全部来自真实列表，不硬编码）
console.log('\n=== 4. zcode-acp.js real model selection ===');
const acp3 = createJsonRpcClient(path.join(HERE, 'zcode-acp.cjs'));
await acp3.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
const created3 = await acp3.request('session/new', { cwd: HERE, mcpServers: [] });
const modelOpt3 = findModelOption(created3.configOptions);
const realOptions = selectableModelOptions(modelOpt3);
if (realOptions.length < 2) {
  console.log(`SKIP: real ZCode exposes ${realOptions.length} selectable model(s); need >= 2 for a switch test`);
} else {
  const original3 = typeof modelOpt3.currentValue === 'string' ? modelOpt3.currentValue : null;
  const target3 = realOptions.find((o) => o.value !== original3);
  console.log(`model options (${realOptions.length}):`, realOptions.map((o) => o.value).join(', '));
  console.log('switch:', original3, '->', target3.value, `(${target3.name})`);
  const switchOutcome = await switchModelWithFallback(acp3, created3.sessionId, created3.configOptions, target3.value, {}, realCallBudget);
  if (!switchOutcome.ok) {
    console.log(switchOutcome.budgetExceeded
      ? 'SKIP: model fallback budget exceeded'
      : `SKIP: no usable model (${describeNoUsableModel(switchOutcome)})`);
  } else {
    const chosenValue = switchOutcome.value;
    const switched3 = switchOutcome.response;
    const after3 = (switched3.configOptions || []).find((o) => o.id === 'model');
    assert.ok(after3, 'set_config_option response should contain a model option');
    assert.equal(after3.currentValue, chosenValue, 'model currentValue should follow the switch');
    const thought3 = (switched3.configOptions || []).find((o) => o.id === 'thought_level');
    if (thought3) {
      assert.equal(thought3.type, 'select');
      assert.ok(Array.isArray(thought3.options) && thought3.options.length > 0, 'thought_level options should be rebuilt');
      console.log('thought_level after switch:', thought3.options.map((o) => o.value).join(', '));
    } else {
      console.log('thought_level after switch: (omitted)');
    }
    if (original3) {
      const backOutcome = await switchModelWithFallback(
        acp3,
        created3.sessionId,
        switched3.configOptions,
        original3,
        { allowAlternates: false },
        realCallBudget,
      );
      if (!backOutcome.ok) {
        console.log(backOutcome.budgetExceeded
          ? 'SKIP: model fallback budget exceeded'
          : `SKIP: no usable model (${describeNoUsableModel(backOutcome)})`);
      } else {
        const afterBack3 = (backOutcome.response.configOptions || []).find((o) => o.id === 'model');
        assert.equal(afterBack3.currentValue, original3, 'switching back should restore the original model');
        console.log('switched back to:', afterBack3.currentValue);
      }
    } else {
      console.log('SKIP switch-back: session had no initial currentValue');
    }
  }
}
await closeSessionSafe(acp3, created3.sessionId);
acp3.close();

console.log('\nALL TESTS PASSED');
process.exit(0);
