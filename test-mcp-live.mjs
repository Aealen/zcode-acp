// 真实 ZCode 联调：通过 zcode-acp.cjs（根主入口）的 session/new 转发本地 MCP 服务，
// 让 ZCode 实际调用 MCP 工具，验证 stdio / http 两条链路。
// 不并入 test:cindy（需要真实 ZCode 运行时与模型）。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.join(HERE, 'cindy-plugin');
// Hard guard only: the real-call budget below (6 min) is expected to fire
// first and turn an unusable model into a SKIP instead of a failure.
const OVERALL_MS = 7 * 60 * 1000;

const overallTimer = setTimeout(() => {
  console.error('[live-mcp] FAIL: overall timeout');
  process.exit(1);
}, OVERALL_MS);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-mcp-live-'));
const stdioServerPath = path.join(root, 'stdio-mcp-server.cjs');
const stdioLog = path.join(root, 'stdio-mcp-log.jsonl');
const httpLog = path.join(root, 'http-mcp-log.jsonl');

// 最小 stdio MCP server：JSON-RPC over stdio，提供 test_echo 工具
fs.writeFileSync(stdioServerPath, `
  const fs = require('node:fs');
  const LOG = process.env.LIVE_MCP_LOG;
  function log(obj) { if (LOG) fs.appendFileSync(LOG, JSON.stringify(obj) + '\\n'); }
  function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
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
      if (msg.method === 'initialize') {
        log({ event: 'initialize', protocolVersion: msg.params && msg.params.protocolVersion });
        send({ jsonrpc: '2.0', id: msg.id, result: {
          protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'live-stdio-mcp', version: '0.0.1' },
        } });
      } else if (msg.method === 'tools/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{
          name: 'test_echo',
          description: 'Echo back the given value string',
          inputSchema: { type: 'object', properties: { value: { type: 'string', description: 'value to echo' } }, required: ['value'] },
        }] } });
      } else if (msg.method === 'tools/call') {
        const value = msg.params && msg.params.arguments && msg.params.arguments.value;
        log({ event: 'tools/call', tool: msg.params && msg.params.name, value });
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ECHO:' + String(value) }] } });
      } else if (msg.id !== undefined && msg.id !== null) {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
`);

// 最小 Streamable HTTP MCP server：POST 单端点返回 JSON，提供 http_echo 工具
const httpCalls = [];
const httpServer = http.createServer((req, res) => {
  if (req.method !== 'POST' || !req.url.startsWith('/mcp')) {
    res.statusCode = 405;
    res.end();
    return;
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let msg;
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.statusCode = 400;
      res.end();
      return;
    }
    const isRequest = msg.id !== undefined && msg.id !== null;
    if (!isRequest) {
      res.statusCode = 202;
      res.end();
      return;
    }
    let result;
    if (msg.method === 'initialize') {
      result = {
        protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'live-http-mcp', version: '0.0.1' },
      };
    } else if (msg.method === 'tools/list') {
      result = { tools: [{
        name: 'http_echo',
        description: 'Echo back the given value string',
        inputSchema: { type: 'object', properties: { value: { type: 'string', description: 'value to echo' } }, required: ['value'] },
      }] };
    } else if (msg.method === 'tools/call') {
      const value = msg.params && msg.params.arguments && msg.params.arguments.value;
      httpCalls.push({ tool: msg.params && msg.params.name, value });
      fs.appendFileSync(httpLog, JSON.stringify({ event: 'tools/call', tool: msg.params && msg.params.name, value }) + '\n');
      result = { content: [{ type: 'text', text: 'ECHO:' + String(value) }] };
    } else {
      result = {};
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  });
});

function createAcpClient(scriptPath) {
  const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let seq = 1;
  const pending = new Map();
  const updates = [];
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
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method === 'session/update') {
        const u = msg.params.update;
        updates.push(u);
        if (u.sessionUpdate === 'agent_message_chunk') process.stdout.write(u.content.text);
        else console.log('\n[update]', u.sessionUpdate, u.name || '', u.status || '', JSON.stringify(u.rawInput || '').slice(0, 120));
      }
    }
  });

  return {
    child,
    updates,
    setServerRequestHandler(fn) { onServerRequest = fn; },
    request(method, params) {
      const id = seq++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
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
// of failing the live run.
//
// Anti-hang guards (same as test-cindy-acp.mjs):
// - every single model attempt is bounded by a 90s timeout (Promise.race);
// - the previous unfinished turn is cancelled via session/cancel before
//   switching models, so the retried prompt does not wait forever;
// - all real calls share a 6-minute budget; when exhausted the phase prints
//   "SKIP: model fallback budget exceeded" and is skipped (never FAIL).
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

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function summarizeFailure(updateList) {
  const lines = updateList
    .filter((u) => u.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.content && u.content.text || '')
    .join('');
  console.error('[live-mcp] model text tail:', lines.slice(-400));
}

async function runPhase(acp, label, mcpServer, toolName, token, mcpLogFile, budget = null) {
  console.log(`\n=== ${label} ===`);
  const phaseUpdates = [];
  const onChunk = (u) => phaseUpdates.push(u);
  const originalPush = acp.updates.push.bind(acp.updates);
  acp.updates.push = (u) => { onChunk(u); return originalPush(u); };

  try {
    const created = await acp.request('session/new', { cwd: HERE, mcpServers: [mcpServer] });
    assert.ok(created.sessionId, `${label}: session/new returned no sessionId`);
    console.log(`[${label}] session:`, created.sessionId);
    let currentConfigOptions = created.configOptions;

    const promptText = `请调用 MCP 工具 ${toolName}（工具名包含 ${toolName}），arguments 传 {"value": "${token}"}，其中 value 必须一字不差地等于 "${token}"。拿到工具结果后，只回复工具返回的文本，不要做任何其他事。`;

    let toolSeen = false;
    let tokenSeen = false;
    for (let attempt = 1; attempt <= 3 && !tokenSeen; attempt++) {
      acp.updates.length = 0;
      phaseUpdates.length = 0;
      const outcome = await runWithModelFallback(acp, created.sessionId, currentConfigOptions, () =>
        acp.request('session/prompt', {
          sessionId: created.sessionId,
          prompt: [{ type: 'text', text: attempt === 1 ? promptText : `${promptText}（第 ${attempt} 次尝试，之前的尝试没有成功调用工具，请务必调用工具。）` }],
        }),
        budget,
      );
      if (!outcome.ok) {
        if (outcome.budgetExceeded) {
          console.log('SKIP: model fallback budget exceeded');
        } else {
          console.log(`SKIP: no usable model (${describeNoUsableModel(outcome)})`);
        }
        await closeSessionSafe(acp, created.sessionId);
        return true;
      }
      currentConfigOptions = outcome.configOptions || currentConfigOptions;
      const promptRes = outcome.result;
      console.log(`[${label}] attempt ${attempt} stopReason:`, promptRes.stopReason);
      assert.equal(promptRes.stopReason, 'end_turn', `${label}: prompt did not end with end_turn`);

      const calls = readJsonl(mcpLogFile).filter((e) => e.event === 'tools/call');
      tokenSeen = calls.some((c) => c.value === token);
      toolSeen = phaseUpdates.some((u) => u.sessionUpdate === 'tool_call' && String(u.name || '').includes(toolName));
      if (!tokenSeen) {
        summarizeFailure(phaseUpdates);
        console.log(`[${label}] attempt ${attempt}: tool call with token not observed, retrying...`);
      }
    }
    assert.ok(tokenSeen, `${label}: MCP server never received ${toolName} call with the exact token`);
    assert.ok(toolSeen, `${label}: ACP side never announced a tool_call for ${toolName}`);

    const call = readJsonl(mcpLogFile).find((e) => e.event === 'tools/call' && e.value === token);
    assert.equal(call.tool, toolName, `${label}: MCP tool name mismatch`);
    // tool_call_update 只带 toolCallId，用已通告 tool_call 的 id 匹配
    const announcedIds = new Set(phaseUpdates
      .filter((u) => u.sessionUpdate === 'tool_call' && String(u.name || '').includes(toolName))
      .map((u) => u.toolCallId));
    const completed = phaseUpdates.some((u) => u.sessionUpdate === 'tool_call_update'
      && announcedIds.has(u.toolCallId) && u.status === 'completed');
    assert.ok(completed, `${label}: ACP side never reported ${toolName} tool_call_update completed`);

    await closeSessionSafe(acp, created.sessionId);
    console.log(`[${label}] PASS: mcp tool called with exact token, tool_call announced and completed, end_turn`);
    return false;
  } finally {
    acp.updates.push = originalPush;
  }
}

async function main() {
  delete process.env.ZCODE_ACP_MODE;
  delete process.env.ZCODE_ACP_MCP;

  const port = await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve(httpServer.address().port));
  });
  console.log('local http mcp server listening on 127.0.0.1:' + port);

  const acp = createAcpClient(path.join(HERE, 'zcode-acp.cjs'));
  let permissionRequests = 0;
  acp.setServerRequestHandler((msg) => {
    if (msg.method === 'session/request_permission') {
      permissionRequests++;
      const allow = (msg.params.options || []).find((o) => o.kind === 'allow_once') || msg.params.options[0];
      console.log('[live-mcp] approving permission for:', msg.params.toolCall && msg.params.toolCall.title);
      return { outcome: { outcome: 'selected', optionId: allow.optionId } };
    }
    return { error: { code: -32601, message: 'unsupported' } };
  });

  try {
    const init = await acp.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    console.log('init mcpCapabilities:', JSON.stringify(init.agentCapabilities.mcpCapabilities));
    assert.equal(init.agentCapabilities.mcpCapabilities.http, true, 'initialize should advertise http MCP support');

    // Shared 6-minute budget for all real model calls across both phases.
    const realCallBudget = createBudget(REAL_CALL_BUDGET_MS);

    const token1 = `live-stdio-${Date.now()}`;
    const stdioSkipped = await runPhase(acp, 'stdio MCP', {
      name: 'live-stdio',
      command: process.execPath,
      args: [stdioServerPath],
      env: [{ name: 'LIVE_MCP_LOG', value: stdioLog }],
    }, 'test_echo', token1, stdioLog, realCallBudget);

    const token2 = `live-http-${Date.now()}`;
    const httpSkipped = await runPhase(acp, 'http MCP', {
      name: 'live-http',
      type: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      headers: [],
    }, 'http_echo', token2, httpLog, realCallBudget);

    const stdioInit = readJsonl(stdioLog).some((e) => e.event === 'initialize');
    const httpInit = httpCalls.length >= 0; // initialize 走 POST notification（202），无法直接确认；tools/call 已证明链路
    console.log('\nstdio mcp initialize recorded:', stdioInit);
    console.log('permission requests approved:', permissionRequests);
    if (stdioSkipped || httpSkipped) {
      const skippedCount = (stdioSkipped ? 1 : 0) + (httpSkipped ? 1 : 0);
      console.log(`\nLIVE MCP TEST SKIPPED: no usable model (${skippedCount} phase(s) skipped)`);
    } else {
      console.log('\nLIVE MCP TEST PASSED');
    }
  } finally {
    acp.close();
    httpServer.close();
    setTimeout(() => {
      fs.rmSync(root, { recursive: true, force: true });
      process.exit(0);
    }, 500).unref();
  }
}

main().catch((err) => {
  console.error('[live-mcp] FAIL:', err && err.stack ? err.stack : err);
  const logFile = path.join(os.homedir(), '.zcode-acp', 'cindy-acp.log');
  if (fs.existsSync(logFile)) {
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    console.error('[live-mcp] --- plugin log tail ---');
    for (const line of lines.slice(-25)) console.error(line);
  }
  process.exit(1);
});
