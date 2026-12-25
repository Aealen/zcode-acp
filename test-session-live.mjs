// 真实 ZCode 联调：验证“外部客户端能拿到 ZCode 会话信息”的完整闭环。
// 0. 不依赖 LLM 的真实接口（在进程 A prompt 之前就执行，模型不可用时同样覆盖）：
//    initialize _meta 能力/扩展声明、标准 session/list + cursor 拒绝、
//    session/set_mode 往返（current_mode_update/config_option_update）、
//    session/set_title 与 session/delete 显式 -32601、额外目录/系统提示透传由
//    假 CLI 回归覆盖；扩展方法 zcode/sessionMessages、sessionEvents、sessionUsage、
//    usageStats、sessionSubagents、sessionTodos、sessionGoal(show)、mcpList、
//    providerRefreshRegistry 按 ZCode 可用性断言结构（业务不可用码记 SKIP）。
// 1. 进程 A：initialize -> session/new（临时 cwd）-> [非 LLM 检查] -> session/prompt
//    发固定标记语（要求只回复标记、不调工具）-> 等 end_turn -> session/close -> 杀进程 A；
//    模型全不可用时仍尝试 fork/compact 生命周期扩展后返回 passed:false、
//    failure 写 "SKIP-all-models"（evidence 含已通过的非 LLM 检查）。
// 2. 进程 B：initialize -> session/load {sessionId, cwd} -> 校验响应前回放的
//    session/update 中含该标记语文本（agent_message_chunk）；
// 3. 进程 B：标准 session/list（cwd 过滤命中本会话）、无参 zcode/listSessions
//    （sessions 非空且至少一条含 title）、加载后会话的 messages/events/usage/subagents/
//    todos/goal、fork/compact 生命周期扩展、provider/testModelConnectivity
//    （模型 selection 取自真实 configOptions，不硬编码模型 id）与不可安全调用的
//    写接口的预转发校验守卫。
// 模型因余额/限流等不可用时按既定策略换模型重试（最多 5 个），全失败返回
// passed:false、failure 写 "SKIP-all-models"。
// 不并入 test:cindy（需要真实 ZCode 运行时与模型）。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Hard guard only: the real-call budget below (6 min) is expected to fire
// first and turn an unusable model into a SKIP instead of a failure.
const OVERALL_MS = 7 * 60 * 1000;

const overallTimer = setTimeout(() => {
  console.error('[live-session] FAIL: overall timeout');
  emitResult({ passed: false, evidence: {}, failure: 'overall timeout' });
  process.exit(1);
}, OVERALL_MS);
overallTimer.unref?.();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function emitResult(result) {
  console.log(`LIVE_SESSION_RESULT ${JSON.stringify(result)}`);
}

function createAcpClient(scriptPath, options = {}) {
  const quiet = options.quiet !== false; // count-only by default: never print message bodies
  const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'], cwd: HERE });
  let buf = '';
  let seq = 1;
  const pending = new Map();
  const updates = [];
  const events = []; // ordered { type: 'update' | 'response', ... }
  let onServerRequest = null;

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => process.stderr.write(`[plugin-stderr] ${d}`));

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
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
        const u = msg.params.update;
        updates.push(u);
        events.push({ type: 'update', update: u });
        if (!quiet) console.log('[update]', u.sessionUpdate);
      }
    }
  });

  return {
    child,
    updates,
    events,
    setServerRequestHandler(fn) { onServerRequest = fn; },
    request(method, params) {
      const id = seq++;
      const message = { jsonrpc: '2.0', id, method };
      if (params !== undefined) message.params = params;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify(message) + '\n');
      });
    },
  };
}

async function closeClient(client) {
  try { client.child.stdin.end(); } catch { /* ignore */ }
  const exited = await Promise.race([
    new Promise((resolve) => client.child.once('exit', () => resolve(true))),
    sleep(1500).then(() => false),
  ]);
  if (!exited) {
    try { client.child.kill(); } catch { /* ignore */ }
    await Promise.race([
      new Promise((resolve) => client.child.once('exit', resolve)),
      sleep(2000),
    ]);
  }
}

// ---------------------------------------------------------------------------
// Model fallback for real ZCode calls (same strategy as test-mcp-live.mjs):
// quota/balance or provider-level unavailable/network errors rotate through
// the model config option's selectable models (at most 5).
// ---------------------------------------------------------------------------
const MODEL_UNAVAILABLE_RE = /insufficient|balance|quota|402|rate limit|余额不足|ECONN[A-Z]+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|network_error|network error|Cannot connect to API|fetch failed|socket hang up|ModelNotFound|model not found|InvalidModelRequest|model_unavailable|model unavailable|model_request_failed|invalid_api_key|unauthorized/i;
// Errors that mean the whole provider (same endpoint/account) is unusable,
// not just the selected model: connection failures, timeouts, auth and
// quota/balance errors. After one such failure the provider's remaining models
// are skipped so the 5-model / 6-minute budget is not spent on the same dead
// endpoint (e.g. LocalProxy on 127.0.0.1:8787 has 3 models behind one address).
const PROVIDER_WIDE_ERROR_RE = /insufficient|balance|quota|402|rate limit|余额不足|invalid_api_key|unauthorized|ECONN[A-Z]+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|network_error|network error|Cannot connect to API|fetch failed|socket hang up/i;
// Image-generation models cannot answer the text-only prompt exercises.
const IMAGE_ONLY_MODEL_RE = /gpt-image|\bimage\b|image-|\/image|生图/i;
const MODEL_ATTEMPT_TIMEOUT_MS = 90 * 1000;
const REAL_CALL_BUDGET_MS = 6 * 60 * 1000;
const CANCEL_TIMEOUT_MS = 5000;
const CANCEL_WAIT_MS = 1000;

function createBudget(totalMs) {
  return {
    deadline: Date.now() + totalMs,
    remainingMs() { return this.deadline - Date.now(); },
    expired() { return this.remainingMs() <= 0; },
  };
}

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

// Model values are `${providerId}/${modelId}`; providerId never contains '/'.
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

// SessionConfigSelectOptions may be grouped (SessionConfigSelectGroup[]);
// flatten to selectable options inheriting the group name as provider label.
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

function collectAgentText(updateList) {
  return updateList
    .filter((u) => u.sessionUpdate === 'agent_message_chunk')
    .map((u) => (u.content && u.content.text) || '')
    .join('');
}

// Extracts the JSON-RPC numeric code from the "<code>: <message>" error text
// built by createAcpClient.
function errorCodeOf(err) {
  const match = /^(-?\d+):/.exec(String(err && err.message ? err.message : err));
  return match ? Number(match[1]) : null;
}

const normalizePathForCompare = (value) => path.resolve(String(value)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

function waitForUpdate(client, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    while (Date.now() < deadline) {
      const hit = client.updates.find((u) => {
        try { return predicate(u); } catch { return false; }
      });
      if (hit) return hit;
      await sleep(25);
    }
    throw new Error('timed out waiting for matching session/update');
  })();
}

async function expectRpcCode(promise, expectedCode, label) {
  try {
    await withTimeout(promise, 15000, label);
  } catch (err) {
    const code = errorCodeOf(err);
    assert.equal(code, expectedCode, `${label}: expected RPC code ${expectedCode}, got ${code}`);
    return err;
  }
  throw new Error(`${label}: expected error code ${expectedCode}, but the request succeeded`);
}

function recordExtensionCheck(state, method, phase, outcome, extra = {}) {
  const entry = { method, phase, status: outcome.ok ? 'ok' : (outcome.skipped ? 'skipped' : 'failed') };
  if (outcome.code !== undefined && outcome.code !== null) entry.code = outcome.code;
  if (outcome.reason) entry.reason = outcome.reason;
  Object.assign(entry, extra);
  state.extensionChecks.push(entry);
  return entry;
}

// Core read extensions: they must answer successfully for an existing session
// (only a missing method (-32601) is treated as availability SKIP).
async function requireExtension(client, method, params, state, phase, options = {}) {
  const { timeoutMs = 30000 } = options;
  try {
    const result = await withTimeout(client.request(method, params), timeoutMs, method);
    const outcome = { ok: true, result };
    recordExtensionCheck(state, method, phase, outcome);
    return outcome;
  } catch (err) {
    const code = errorCodeOf(err);
    if (code === -32601) {
      console.log(`[live-session] ${method}: SKIP (method unsupported by this ZCode build: code=${code})`);
      const outcome = { ok: false, skipped: true, code, reason: 'method-not-found' };
      recordExtensionCheck(state, method, phase, outcome);
      return outcome;
    }
    throw new Error(`${method} failed: ${err && err.message ? err.message : String(err)}`);
  }
}

// State-dependent extensions (fork/compact/goal/mcp/provider): documented
// ZCode business/unavailability codes mean SKIP (recorded in evidence), while
// validation errors (-32602) or unexpected failures still fail the test.
async function callOptionalExtension(client, method, params, state, phase, options = {}) {
  const { skipCodes = [], skipModelErrors = false, skipTimeout = false, timeoutMs = 30000 } = options;
  try {
    const result = await withTimeout(client.request(method, params), timeoutMs, method);
    const outcome = { ok: true, result };
    recordExtensionCheck(state, method, phase, outcome);
    return outcome;
  } catch (err) {
    const code = errorCodeOf(err);
    const timedOut = !!(err && err.isModelAttemptTimeout);
    const modelError = skipModelErrors && (timedOut || isModelUnavailableError(err));
    const skipByCode = code !== null && skipCodes.includes(code);
    if (skipByCode || modelError || (skipTimeout && timedOut)) {
      const reason = skipByCode
        ? `code:${code}`
        : (modelError ? 'model-unavailable' : 'timeout');
      console.log(`[live-session] ${method}: SKIP (${reason})`);
      const outcome = { ok: false, skipped: true, code, reason };
      recordExtensionCheck(state, method, phase, outcome);
      return outcome;
    }
    throw new Error(`${method} failed unexpectedly: ${err && err.message ? err.message : String(err)}`);
  }
}

const MCP_STATUS_ALLOWED_FIELDS = [
  'status', 'transport', 'toolCount', 'updatedAt', 'error', 'failureKind', 'serverRequestId', 'protocolEra',
  'workspaceTrust', 'authorization',
];
const USAGE_STATS_ALLOWED_FIELDS = [
  'range', 'generatedAt', 'timeZone', 'source', 'summary', 'heatmap', 'dailyModelUsage', 'models', 'tools',
];
const SESSION_USAGE_ALLOWED_FIELDS = [
  'sessionId', 'totalTokens', 'inputTokens', 'outputTokens', 'reasoningTokens', 'cacheCreationTokens',
  'cacheReadTokens', 'modelRequestCount', 'modelErrorCount', 'inputBaselineBySource',
];

function checkInitializeCapabilities(init) {
  assert.equal(init.agentInfo && init.agentInfo.version, '0.2.2');
  assert.equal(init.agentCapabilities && init.agentCapabilities.loadSession, true, 'initialize should advertise loadSession');
  const sessionCaps = (init.agentCapabilities && init.agentCapabilities.sessionCapabilities) || {};
  for (const cap of ['list', 'resume', 'close', 'additionalDirectories', 'systemPrompt']) {
    assert.ok(cap in sessionCaps, `sessionCapabilities.${cap} must be advertised`);
  }
  assert.ok(!('delete' in sessionCaps) && !('title' in sessionCaps), 'delete/title must not be advertised');
  const meta = init._meta && init._meta.zcode;
  assert.ok(meta, 'initialize _meta.zcode is required');
  assert.equal(meta.sessionListSupported, true);
  assert.equal(meta.extensionVersion, 1);
  const extensions = meta.extensions || {};
  for (const method of [
    'zcode/listSessions', 'zcode/forkSession', 'zcode/compactSession', 'zcode/sessionMessages',
    'zcode/sessionEvents', 'zcode/sessionUsage', 'zcode/usageStats', 'zcode/sessionSubagents',
    'zcode/sessionGoal', 'zcode/sessionTodos', 'zcode/cancelBackgroundTask',
    'zcode/mcpList', 'zcode/mcpReadResource', 'zcode/mcpTrust',
    'zcode/providerRefreshRegistry', 'zcode/providerTestModelConnectivity', 'zcode/providerUpdateAccountConfig',
  ]) {
    assert.ok(extensions[method] && extensions[method].available === true, `extension ${method} must be declared`);
  }
  assert.equal(extensions['zcode/sessionTodos'].derivedFrom, 'session/read');
  const unavailable = meta.unavailable || {};
  for (const key of ['todo/*', 'session/setTitle', 'session/delete', 'session/rewind', 'session/archive']) {
    assert.ok(unavailable[key], `_meta.zcode.unavailable.${key} must be declared`);
  }
}

// Non-LLM standard ACP methods: session/list validation, session/set_mode
// round-trip with current_mode_update/config_option_update, and explicit
// unsupported errors for session/set_title + session/delete.
async function runStandardSessionChecks(client, sessionId, created, root, state) {
  const listRes = await withTimeout(client.request('session/list', {}), 20000, 'session/list');
  assert.ok(listRes && Array.isArray(listRes.sessions), 'session/list must return a sessions array');
  await expectRpcCode(client.request('session/list', { cursor: 'next-page' }), -32602, 'session/list cursor');
  await expectRpcCode(client.request('session/list', { cwd: 42 }), -32602, 'session/list invalid cwd');
  // Initial session snapshot updatedAt (epoch ms in ZCode) must be exposed as
  // an ISO 8601 string on session_info_update.
  const infoWithUpdatedAt = await waitForUpdate(client, (u) => u.sessionUpdate === 'session_info_update'
    && typeof u.updatedAt === 'string' && u.updatedAt.trim() !== '');
  assert.ok(
    !Number.isNaN(Date.parse(infoWithUpdatedAt.updatedAt)),
    `session_info_update.updatedAt must be an ISO timestamp, got: ${infoWithUpdatedAt.updatedAt}`,
  );
  state.standardChecks.push({ method: 'session_info_update', status: 'ok' });

  const originalMode = (created.modes && created.modes.currentModeId) || 'default';
  const targetMode = originalMode === 'plan' ? 'default' : 'plan';
  const modeResp = await withTimeout(
    client.request('session/set_mode', { sessionId, modeId: targetMode }),
    15000,
    'session/set_mode',
  );
  assert.deepEqual(modeResp, {});
  await waitForUpdate(client, (u) => u.sessionUpdate === 'current_mode_update' && u.currentModeId === targetMode);
  await waitForUpdate(client, (u) => u.sessionUpdate === 'config_option_update'
    && Array.isArray(u.configOptions)
    && u.configOptions.some((o) => o.id === 'mode' && o.currentValue === targetMode));
  const restoreResp = await withTimeout(
    client.request('session/set_mode', { sessionId, modeId: originalMode }),
    15000,
    'session/set_mode restore',
  );
  assert.deepEqual(restoreResp, {});
  await waitForUpdate(client, (u) => u.sessionUpdate === 'current_mode_update' && u.currentModeId === originalMode);
  state.standardChecks.push({ method: 'session/set_mode', status: 'ok' });

  for (const [method, params] of [
    ['session/set_title', { sessionId, title: 'live rename probe' }],
    ['session/delete', { sessionId }],
  ]) {
    await expectRpcCode(client.request(method, params), -32601, method);
    state.standardChecks.push({ method, status: 'ok-unsupported-code' });
  }
  console.log('[live-session] standard non-LLM checks passed (session/list, session/set_mode, set_title/delete)');
}

// Read-only zcode/* extensions that do not depend on a model: messages,
// events, usage, usage/stats, subagents, todos, goal(show), mcp/list,
// provider/refreshRegistry.
async function runReadExtensionChecks(client, sessionId, root, state, options = {}) {
  const { phase = 'loaded', requireHistory = false } = options;

  const messagesOutcome = await requireExtension(client, 'zcode/sessionMessages', { sessionId, limit: 20 }, state, phase);
  if (messagesOutcome.ok) {
    const messages = messagesOutcome.result.messages;
    assert.ok(Array.isArray(messages), 'sessionMessages must return a messages array');
    for (const message of messages) {
      assert.ok(message && typeof message.info === 'object' && Array.isArray(message.parts), 'messages entries must carry info and parts');
    }
    if (requireHistory) {
      assert.ok(messages.length > 0, 'sessionMessages must return the conversation after a prompt turn');
    }
    state.counts.sessionMessages = messages.length;
  }

  const eventsOutcome = await requireExtension(client, 'zcode/sessionEvents', { sessionId, limit: 20 }, state, phase);
  if (eventsOutcome.ok) {
    const events = eventsOutcome.result.events;
    assert.ok(Array.isArray(events), 'sessionEvents must return an events array');
    for (const event of events) {
      assert.ok(event && typeof event === 'object', 'events entries must be objects');
      if (event.eventId !== undefined) assert.equal(typeof event.eventId, 'string');
      if (event.sessionId !== undefined) assert.equal(event.sessionId, sessionId);
      if (event.type !== undefined) assert.equal(typeof event.type, 'string');
      if (event.seq !== undefined) assert.equal(typeof event.seq, 'number');
    }
    state.counts.sessionEvents = events.length;
  }

  const usageOutcome = await requireExtension(client, 'zcode/sessionUsage', { sessionId }, state, phase);
  if (usageOutcome.ok) {
    const usage = usageOutcome.result;
    assert.equal(usage.sessionId, sessionId, 'sessionUsage must echo the requested sessionId');
    for (const key of Object.keys(usage)) {
      assert.ok(SESSION_USAGE_ALLOWED_FIELDS.includes(key), `unexpected sessionUsage field: ${key}`);
    }
    for (const key of ['totalTokens', 'inputTokens', 'outputTokens', 'reasoningTokens', 'cacheCreationTokens', 'cacheReadTokens', 'modelRequestCount', 'modelErrorCount']) {
      if (key in usage) assert.equal(typeof usage[key], 'number', `sessionUsage.${key} must be a number`);
    }
    state.counts.totalTokens = typeof usage.totalTokens === 'number' ? usage.totalTokens : null;
  }

  const subagentsParams = { sessionId, endedLimit: 20 };
  // ZCode 0.18.4 only indexes persisted sessions for session/subagents: a
  // freshly created session before its first turn answers -32004 Session not
  // found (verified via raw app-server probe). Treat that as availability
  // SKIP in the pre-prompt phase; after the prompt/load it must succeed.
  const subagentsOutcome = phase === 'new'
    ? await callOptionalExtension(client, 'zcode/sessionSubagents', subagentsParams, state, phase, {
      skipCodes: [-32004, -32601], timeoutMs: 15000,
    })
    : await requireExtension(client, 'zcode/sessionSubagents', subagentsParams, state, phase);
  if (subagentsOutcome.ok) {
    const subagents = subagentsOutcome.result;
    assert.ok(Array.isArray(subagents.childSessionIds), 'sessionSubagents.childSessionIds must be an array');
    assert.ok(Array.isArray(subagents.running), 'sessionSubagents.running must be an array');
    assert.ok(subagents.ended && typeof subagents.ended === 'object' && Array.isArray(subagents.ended.items), 'sessionSubagents.ended.items must be an array');
    if (subagents.revision !== undefined) assert.equal(typeof subagents.revision, 'number');
    state.counts.subagentsRunning = subagents.running.length;
    state.counts.subagentsEnded = subagents.ended.items.length;
  }

  const todosOutcome = await requireExtension(client, 'zcode/sessionTodos', { sessionId }, state, phase);
  if (todosOutcome.ok) {
    const todos = todosOutcome.result;
    assert.equal(todos.sessionId, sessionId, 'sessionTodos must echo the requested sessionId');
    assert.ok(Array.isArray(todos.todos), 'sessionTodos.todos must be an array');
    assert.ok(Array.isArray(todos.todoGroups), 'sessionTodos.todoGroups must be an array');
    state.counts.todos = todos.todos.length;
    state.counts.todoGroups = todos.todoGroups.length;
  }

  const goalOutcome = await callOptionalExtension(client, 'zcode/sessionGoal', { sessionId, action: 'show' }, state, phase, {
    skipCodes: [-32009, -32010, -32031, -32601, -32018, -32019],
    timeoutMs: 15000,
  });
  if (goalOutcome.ok) {
    assert.ok(goalOutcome.result && typeof goalOutcome.result === 'object', 'sessionGoal must return an object');
    assert.ok(!('snapshot' in goalOutcome.result), 'sessionGoal must not pass through snapshot');
  }

  const mcpListOutcome = await callOptionalExtension(client, 'zcode/mcpList', {
    workspace: { workspacePath: root, workspaceKey: root }, mode: 'status',
  }, state, phase, { skipCodes: [-32601, -32018, -32019], timeoutMs: 20000 });
  if (mcpListOutcome.ok) {
    const statuses = mcpListOutcome.result && mcpListOutcome.result.statuses;
    assert.ok(statuses && typeof statuses === 'object' && !Array.isArray(statuses), 'mcpList must return a statuses object');
    for (const [serverName, status] of Object.entries(statuses)) {
      assert.ok(status && typeof status === 'object' && !Array.isArray(status), `mcpList status for ${serverName} must be an object`);
      for (const key of Object.keys(status)) {
        assert.ok(MCP_STATUS_ALLOWED_FIELDS.includes(key), `unexpected mcpList status field: ${key}`);
      }
    }
    state.counts.mcpStatuses = Object.keys(statuses).length;
  }

  const statsOutcome = await callOptionalExtension(client, 'zcode/usageStats', { range: '7d' }, state, phase, {
    skipCodes: [-32601, -32018, -32019], timeoutMs: 20000,
  });
  if (statsOutcome.ok) {
    const stats = statsOutcome.result;
    assert.ok(stats && typeof stats === 'object', 'usageStats must return an object');
    for (const key of Object.keys(stats)) {
      assert.ok(USAGE_STATS_ALLOWED_FIELDS.includes(key), `unexpected usageStats field: ${key}`);
    }
    assert.equal(stats.range, '7d');
  }

  const refreshOutcome = await callOptionalExtension(client, 'zcode/providerRefreshRegistry', { reason: 'zcode-acp-live-test' }, state, phase, {
    skipCodes: [-32601, -32018, -32019], timeoutMs: 20000,
  });
  if (refreshOutcome.ok) {
    assert.equal(typeof refreshOutcome.result.refreshed, 'boolean', 'providerRefreshRegistry.refreshed must be boolean');
  }
  console.log(`[live-session] read extensions (${phase}) passed/skipped:`,
    state.extensionChecks.filter((e) => e.phase === phase).map((e) => `${e.method}=${e.status}`).join(', '));
}

// Fork/compact lifecycle extensions. Fork is attempted first; compact runs on
// the forked session when available (else on the loaded session, after replay
// assertions) because compaction may invoke the model and mutate history.
async function runLifecycleExtensionChecks(client, sessionId, root, state, options = {}) {
  const { phase = 'loaded' } = options;
  let forkedSessionId = null;
  const forkOutcome = await callOptionalExtension(client, 'zcode/forkSession', { sessionId }, state, phase, {
    // -32603: ZCode answers "No workspace checkpoint is available yet." on
    // sessions without a workspace checkpoint (also observed on a temp
    // workspace with no file edits) -> availability SKIP, not a failure.
    skipCodes: [-32009, -32010, -32031, -32601, -32603], timeoutMs: 30000,
  });
  if (forkOutcome.ok) {
    const forkResult = forkOutcome.result;
    assert.ok(typeof forkResult.forkedSessionId === 'string' && forkResult.forkedSessionId.length > 0,
      'forkSession must return forkedSessionId');
    assert.notEqual(forkResult.forkedSessionId, sessionId, 'forked session id must differ from the parent');
    assert.ok(!('snapshot' in forkResult), 'forkSession must not return snapshot');
    if (forkResult.parentSessionId !== undefined) {
      assert.equal(forkResult.parentSessionId, sessionId, 'forkSession.parentSessionId must match the parent');
    }
    forkedSessionId = forkResult.forkedSessionId;
    state.counts.forkSucceeded = 1;

    const forkMessages = await requireExtension(client, 'zcode/sessionMessages', { sessionId: forkedSessionId, limit: 10 }, state, `${phase}:fork`);
    if (forkMessages.ok) assert.ok(Array.isArray(forkMessages.result.messages));
    const forkTodos = await requireExtension(client, 'zcode/sessionTodos', { sessionId: forkedSessionId }, state, `${phase}:fork`);
    if (forkTodos.ok) {
      assert.equal(forkTodos.result.sessionId, forkedSessionId);
      assert.ok(Array.isArray(forkTodos.result.todos) && Array.isArray(forkTodos.result.todoGroups));
    }
  }

  const compactTarget = forkedSessionId || sessionId;
  const compactOutcome = await callOptionalExtension(client, 'zcode/compactSession', {
    sessionId: compactTarget, instructions: 'zcode-acp live compaction probe',
  }, state, phase, {
    skipCodes: [-32009, -32010, -32031, -32601, -32603],
    skipModelErrors: true,
    skipTimeout: true,
    timeoutMs: 60000,
  });
  if (compactOutcome.ok) {
    const compactResult = compactOutcome.result;
    assert.ok(compactResult && typeof compactResult === 'object', 'compactSession must return an object');
    assert.ok(!('snapshot' in compactResult), 'compactSession must not return snapshot');
    assert.ok('response' in compactResult || (compactResult.compact && typeof compactResult.compact === 'object'),
      'compactSession must return response or compact');
    if (compactResult.compact) {
      assert.ok(['accepted', 'already_running'].includes(compactResult.compact.state),
        `unexpected compact.state: ${compactResult.compact.state}`);
    }
    state.counts.compactAccepted = 1;
  }

  if (forkedSessionId) {
    await closeSessionSafe(client, forkedSessionId);
  }
  console.log(`[live-session] lifecycle extensions (${phase}) passed/skipped:`,
    state.extensionChecks.filter((e) => e.phase === phase).map((e) => `${e.method}=${e.status}`).join(', '));
}

// provider/testModelConnectivity derives the selection from the real model
// config option (no hardcoded model ids); model/network failures are SKIP.
async function runProviderConnectivityCheck(client, configOptions, root, state) {
  const phase = 'loaded';
  const modelOpt = findModelOption(configOptions);
  const currentValue = modelOpt && typeof modelOpt.currentValue === 'string' ? modelOpt.currentValue : null;
  const slash = currentValue ? currentValue.indexOf('/') : -1;
  if (slash <= 0 || slash === currentValue.length - 1) {
    recordExtensionCheck(state, 'zcode/providerTestModelConnectivity', phase, {
      ok: false, skipped: true, reason: 'no-current-model',
    });
    return;
  }
  const selection = {
    providerId: currentValue.slice(0, slash),
    modelId: currentValue.slice(slash + 1),
  };
  const outcome = await callOptionalExtension(client, 'zcode/providerTestModelConnectivity', {
    workspace: { workspacePath: root, workspaceKey: root }, selection,
  }, state, phase, {
    skipCodes: [-32018, -32019, -32601],
    skipModelErrors: true,
    skipTimeout: true,
    timeoutMs: 45000,
  });
  if (outcome.ok) {
    assert.equal(typeof outcome.result.success, 'boolean', 'providerTestModelConnectivity.success must be boolean');
  }
}

// Mutating extension methods are never invoked against the real ZCode runtime
// in this test; only their pre-forward validation guards are exercised
// (invalid params must be rejected before anything reaches ZCode).
async function runSafeValidationGuards(client, state) {
  await expectRpcCode(client.request('zcode/providerUpdateAccountConfig', {}), -32602, 'zcode/providerUpdateAccountConfig validation');
  await expectRpcCode(client.request('zcode/mcpReadResource', {}), -32602, 'zcode/mcpReadResource validation');
  await expectRpcCode(client.request('zcode/mcpTrust', {}), -32602, 'zcode/mcpTrust validation');
  recordExtensionCheck(state, 'zcode/providerUpdateAccountConfig', 'loaded', { ok: false, skipped: true, reason: 'validation-only-mutating-not-invoked' });
  recordExtensionCheck(state, 'zcode/mcpReadResource', 'loaded', { ok: false, skipped: true, reason: 'validation-only-requires-live-mcp-instance' });
  recordExtensionCheck(state, 'zcode/mcpTrust', 'loaded', { ok: false, skipped: true, reason: 'validation-only-trust-not-mutated' });
}

// Windows 下 ZCode app-server 子进程可能短暂占用工作区目录，清理失败不应覆盖测试结果
async function safeRemoveDir(dir) {
  for (let i = 0; i < 3; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(300);
    }
  }
}

async function main() {
  delete process.env.ZCODE_ACP_MODE;
  delete process.env.ZCODE_ACP_MCP;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-session-live-'));
  const marker = `live-replay-${Date.now()}`;
  console.log('[live-session] workspace:', root);
  console.log('[live-session] marker:', marker);

  const scriptPath = path.join(HERE, 'zcode-acp.cjs');
  const budget = createBudget(REAL_CALL_BUDGET_MS);
  const evidence = {};
  const state = { extensionChecks: [], standardChecks: [], counts: {} };
  let sessionId = '';
  let acpA = null;
  let acpB = null;

  try {
    // -----------------------------------------------------------------------
    // Process A: create session, send prompt with marker, wait for end_turn
    // -----------------------------------------------------------------------
    acpA = createAcpClient(scriptPath, { quiet: true });
    acpA.setServerRequestHandler((msg) => {
      if (msg.method === 'session/request_permission') {
        const allow = (msg.params.options || []).find((o) => o.kind === 'allow_once') || msg.params.options[0];
        console.log('[live-session] approving permission for:', msg.params.toolCall && msg.params.toolCall.title);
        return { outcome: { outcome: 'selected', optionId: allow.optionId } };
      }
      return { error: { code: -32601, message: 'unsupported' } };
    });

    const initA = await acpA.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    checkInitializeCapabilities(initA);

    const created = await acpA.request('session/new', { cwd: root, mcpServers: [] });
    assert.ok(created.sessionId, 'session/new returned no sessionId');
    sessionId = created.sessionId;
    console.log('[live-session] process A session:', sessionId);
    let currentConfigOptions = created.configOptions;

    // Non-LLM coverage runs before the model-dependent prompt, so a model
    // outage (SKIP-all-models) still leaves the real-interface checks run.
    await runStandardSessionChecks(acpA, sessionId, created, root, state);
    await runReadExtensionChecks(acpA, sessionId, root, state, { phase: 'new', requireHistory: false });

    const promptText = `请只原样回复下面这个标记文本，不要调用任何工具，不要添加任何其他内容：${marker}`;
    let markerInA = false;
    for (let attempt = 1; attempt <= 3 && !markerInA; attempt++) {
      const startIdx = acpA.updates.length;
      const outcome = await runWithModelFallback(acpA, sessionId, currentConfigOptions, () =>
        acpA.request('session/prompt', {
          sessionId,
          prompt: [{
            type: 'text',
            text: attempt === 1
              ? promptText
              : `只回复文本 ${marker}（一字不差，不要调用任何工具，不要加任何其他内容）。`,
          }],
        }),
        budget,
      );
      if (!outcome.ok) {
        // Model-dependent replay is skipped, but still attempt the non-LLM
        // lifecycle extensions while budget remains so the real-interface
        // coverage is not lost.
        if (!budget.expired()) {
          try {
            await runLifecycleExtensionChecks(acpA, sessionId, root, state, { phase: 'new' });
          } catch (lifecycleErr) {
            await closeSessionSafe(acpA, sessionId);
            throw lifecycleErr;
          }
        } else {
          state.extensionChecks.push({ method: 'zcode/forkSession', phase: 'new', status: 'skipped', reason: 'budget-exhausted' });
          state.extensionChecks.push({ method: 'zcode/compactSession', phase: 'new', status: 'skipped', reason: 'budget-exhausted' });
        }
        await closeSessionSafe(acpA, sessionId);
        const why = outcome.budgetExceeded
          ? 'SKIP: model fallback budget exceeded'
          : `SKIP: no usable model (${describeNoUsableModel(outcome)})`;
        console.log(why);
        evidence.extensionChecks = state.extensionChecks;
        evidence.standardChecks = state.standardChecks;
        evidence.counts = state.counts;
        evidence.nonLlmChecksPassed = true;
        emitResult({ passed: false, evidence, failure: 'SKIP-all-models' });
        await closeClient(acpA);
        acpA = null;
        await safeRemoveDir(root);
        process.exit(1);
      }
      currentConfigOptions = outcome.configOptions || currentConfigOptions;
      const promptRes = outcome.result;
      console.log(`[live-session] attempt ${attempt} stopReason:`, promptRes.stopReason);
      if (promptRes.stopReason !== 'end_turn') {
        throw new Error(`session/prompt did not end with end_turn: ${promptRes.stopReason}`);
      }
      const aText = collectAgentText(acpA.updates.slice(startIdx));
      markerInA = aText.includes(marker);
      console.log(`[live-session] attempt ${attempt} A response chars:`, aText.length, 'markerMatched:', markerInA);
      if (!markerInA) {
        console.log(`[live-session] attempt ${attempt}: marker not found in A response, retrying...`);
      }
    }
    assert.ok(markerInA, 'process A response never contained the exact marker');

    // 等待 end_turn 已由 session/prompt 响应确认；关闭会话后杀掉进程 A
    await withTimeout(acpA.request('session/close', { sessionId }), 10000, 'session/close');
    await closeClient(acpA);
    acpA = null;
    console.log('[live-session] process A closed and exited');

    // -----------------------------------------------------------------------
    // Process B: load session, collect updates before load response, verify
    // -----------------------------------------------------------------------
    acpB = createAcpClient(scriptPath, { quiet: true });
    acpB.setServerRequestHandler((msg) => {
      if (msg.method === 'session/request_permission') {
        const allow = (msg.params.options || []).find((o) => o.kind === 'allow_once') || msg.params.options[0];
        return { outcome: { outcome: 'selected', optionId: allow.optionId } };
      }
      return { error: { code: -32601, message: 'unsupported' } };
    });
    await acpB.request('initialize', { protocolVersion: 1, clientCapabilities: {} });

    const loadId = 2;
    const loadResp = await withTimeout(
      acpB.request('session/load', { sessionId, cwd: root }),
      30000,
      'session/load',
    );
    assert.ok(loadResp && loadResp.configOptions, 'session/load returned no configOptions');

    // 只取 load 响应到达之前的 session/update（按事件到达顺序切片）
    const responseIndex = acpB.events.findIndex((e) => e.type === 'response' && e.id === loadId);
    const replayEvents = responseIndex >= 0
      ? acpB.events.slice(0, responseIndex).filter((e) => e.type === 'update').map((e) => e.update)
      : [];
    console.log('[live-session] replay updates before load response:', replayEvents.length);
    assert.ok(replayEvents.length > 0, 'session/load did not replay any session/update before response');

    const replayedAgentText = collectAgentText(replayEvents);
    const replayedMarkerMatch = replayedAgentText.match(new RegExp(marker, 'g')) || [];
    console.log(
      '[live-session] replayed agent text chars:',
      replayedAgentText.length,
      'markerMatches:',
      replayedMarkerMatch.length,
    );
    assert.ok(
      replayedMarkerMatch.length > 0,
      `replayed agent_message_chunk did not contain marker ${marker}`,
    );

    // -----------------------------------------------------------------------
    // Process B: standard ACP session/list (cwd filter) + zcode/listSessions
    // -----------------------------------------------------------------------
    const standardList = await withTimeout(acpB.request('session/list', { cwd: root }), 30000, 'session/list');
    assert.ok(standardList && Array.isArray(standardList.sessions), 'session/list did not return a sessions array');
    const listedSession = standardList.sessions.find((s) => s && s.sessionId === sessionId);
    assert.ok(listedSession, 'session/list with cwd filter must include the created session');
    assert.equal(
      normalizePathForCompare(listedSession.cwd),
      normalizePathForCompare(root),
      'session/list cwd must match the workspace path',
    );
    assert.equal(typeof listedSession.updatedAt, 'string', 'session/list updatedAt must be an ISO string');
    assert.ok(
      !Number.isNaN(Date.parse(listedSession.updatedAt)),
      `session/list updatedAt must be ISO parseable, got: ${listedSession.updatedAt}`,
    );
    await expectRpcCode(acpB.request('session/list', { cursor: 'next-page' }), -32602, 'session/list cursor');
    state.standardChecks.push({ method: 'session/list', status: 'ok' });
    console.log('[live-session] standard session/list passed:', standardList.sessions.length, 'sessions');

    const listResp = await withTimeout(acpB.request('zcode/listSessions'), 30000, 'zcode/listSessions');
    assert.ok(listResp && Array.isArray(listResp.sessions), 'zcode/listSessions did not return sessions array');
    assert.ok(listResp.sessions.length > 0, 'zcode/listSessions returned empty sessions');
    const withTitle = listResp.sessions.filter((s) => s && typeof s.title === 'string' && s.title.trim() !== '');
    assert.ok(withTitle.length > 0, 'zcode/listSessions returned no session with a title');
    console.log('[live-session] listSessions count:', listResp.sessions.length, 'withTitle:', withTitle.length);

    // -----------------------------------------------------------------------
    // Process B: non-LLM zcode/* extensions on the loaded session
    // -----------------------------------------------------------------------
    await runReadExtensionChecks(acpB, sessionId, root, state, { phase: 'loaded', requireHistory: true });
    await runLifecycleExtensionChecks(acpB, sessionId, root, state, { phase: 'loaded' });
    await runSafeValidationGuards(acpB, state);
    await runProviderConnectivityCheck(acpB, loadResp.configOptions, root, state);
    await closeSessionSafe(acpB, sessionId);

    evidence.replayUpdateCount = replayEvents.length;
    evidence.replayAgentChunkCount = replayEvents.filter((u) => u.sessionUpdate === 'agent_message_chunk').length;
    evidence.replayedMarkerMatchCount = replayedMarkerMatch.length;
    evidence.matchedMarker = marker;
    evidence.listSessionsCount = listResp.sessions.length;
    evidence.sessionsWithTitleCount = withTitle.length;
    evidence.sessionId = sessionId;
    evidence.standardChecks = state.standardChecks;
    evidence.extensionChecks = state.extensionChecks;
    evidence.counts = state.counts;

    console.log('\n[live-session] EVIDENCE:', JSON.stringify(evidence));
    console.log('[live-session] PASS');
    emitResult({ passed: true, evidence, failure: '' });
  } finally {
    if (acpA) await closeClient(acpA);
    if (acpB) await closeClient(acpB);
    await safeRemoveDir(root);
  }
}

main().then(() => {
  process.exit(0);
}).catch((err) => {
  console.error('[live-session] FAIL:', err && err.stack ? err.stack : err);
  const logFile = path.join(os.homedir(), '.zcode-acp', 'cindy-acp.log');
  if (fs.existsSync(logFile)) {
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    console.error('[live-session] --- plugin log tail ---');
    for (const line of lines.slice(-25)) console.error(line);
  }
  emitResult({ passed: false, evidence: {}, failure: String(err && err.message ? err.message : err) });
  process.exit(1);
});
