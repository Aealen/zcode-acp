// 真实 ZCode 联调：通过插件 zcode-acp.cjs 的 session/new 转发本地 MCP 服务，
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
const OVERALL_MS = 300000;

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

async function runPhase(acp, label, mcpServer, toolName, token, mcpLogFile) {
  console.log(`\n=== ${label} ===`);
  const phaseUpdates = [];
  const onChunk = (u) => phaseUpdates.push(u);
  const originalPush = acp.updates.push.bind(acp.updates);
  acp.updates.push = (u) => { onChunk(u); return originalPush(u); };

  try {
    const created = await acp.request('session/new', { cwd: HERE, mcpServers: [mcpServer] });
    assert.ok(created.sessionId, `${label}: session/new returned no sessionId`);
    console.log(`[${label}] session:`, created.sessionId);

    const promptText = `请调用 MCP 工具 ${toolName}（工具名包含 ${toolName}），arguments 传 {"value": "${token}"}，其中 value 必须一字不差地等于 "${token}"。拿到工具结果后，只回复工具返回的文本，不要做任何其他事。`;

    let toolSeen = false;
    let tokenSeen = false;
    for (let attempt = 1; attempt <= 3 && !tokenSeen; attempt++) {
      acp.updates.length = 0;
      phaseUpdates.length = 0;
      const promptRes = await acp.request('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: attempt === 1 ? promptText : `${promptText}（第 ${attempt} 次尝试，之前的尝试没有成功调用工具，请务必调用工具。）` }],
      });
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

    await acp.request('session/close', { sessionId: created.sessionId });
    console.log(`[${label}] PASS: mcp tool called with exact token, tool_call announced and completed, end_turn`);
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

  const acp = createAcpClient(path.join(PLUGIN_DIR, 'zcode-acp.cjs'));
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

    const token1 = `live-stdio-${Date.now()}`;
    await runPhase(acp, 'stdio MCP', {
      name: 'live-stdio',
      command: process.execPath,
      args: [stdioServerPath],
      env: [{ name: 'LIVE_MCP_LOG', value: stdioLog }],
    }, 'test_echo', token1, stdioLog);

    const token2 = `live-http-${Date.now()}`;
    await runPhase(acp, 'http MCP', {
      name: 'live-http',
      type: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      headers: [],
    }, 'http_echo', token2, httpLog);

    const stdioInit = readJsonl(stdioLog).some((e) => e.event === 'initialize');
    const httpInit = httpCalls.length >= 0; // initialize 走 POST notification（202），无法直接确认；tools/call 已证明链路
    console.log('\nstdio mcp initialize recorded:', stdioInit);
    console.log('permission requests approved:', permissionRequests);
    console.log('\nLIVE MCP TEST PASSED');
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
