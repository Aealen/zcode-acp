// 模拟 Cindy 的插件 worker + AcpSession 协议流程做端到端自测
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { probeZCode, spawnZCodeAppServer, parseZCodeInstallLocation as parse } from './cindy-plugin/resolve-zcode.cjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.join(HERE, 'cindy-plugin');

function createJsonRpcClient(scriptPath) {
  const child = spawn(process.execPath, [scriptPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let seq = 1;
  const pending = new Map();
  const updates = [];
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
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else p.resolve(msg.result);
      } else if (msg.method === 'session/update') {
        updates.push(msg.params.update);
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

testRegistryParser();
console.log('Registry parser tests passed');
await testProviderPaths();
console.log('Provider path tests passed');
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
        record(msg);
        if (msg.id === undefined) continue;
        if (msg.method === 'session/create') {
          send({ id: msg.id, result: { session: { sessionId: 'fake-sess-' + msg.id, mode: 'build' }, config: { thoughtLevels: ['medium'], thoughtLevel: 'medium', mode: 'build' } } });
        } else if (msg.method === 'session/resume') {
          send({ id: msg.id, result: { session: { sessionId: msg.params.sessionId, mode: 'build' }, config: { thoughtLevel: 'medium', mode: 'build' } } });
        } else {
          send({ id: msg.id, result: {} });
        }
      }
    });
  `);

  const managedKeys = [
    'ZCODE_CJS', 'ZCODE_DATA_BASE_DIR', 'ZCODE_ACP_MCP', 'ZCODE_ACP_MODE',
    'ZCODE_BUILTIN_PROVIDER_CONFIG_FILE', 'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE',
    'ZCODE_FAKE_MCP_LOG',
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
  async function runWithPlugin(envPatch, fn) {
    for (const [key, value] of Object.entries(envPatch)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const recordFile = path.join(root, `record-${Math.random().toString(36).slice(2)}.jsonl`);
    process.env.ZCODE_FAKE_MCP_LOG = recordFile;
    const client = createJsonRpcClient(path.join(PLUGIN_DIR, 'zcode-acp.cjs'));
    try {
      const init = await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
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

  try {
    // a) initialize 能力声明 + session/new 非空混合列表：白名单精确转换（无 _meta）
    await runWithPlugin({}, async (client, init, recordFile) => {
      assert.deepEqual(init.agentCapabilities.mcpCapabilities, { http: true, sse: false });
      assert.equal(init.agentInfo.version, '0.1.3');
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

// 1) Test worker.js detect
console.log('=== 1. worker.js detect ===');
const worker = createJsonRpcClient(path.join(PLUGIN_DIR, 'worker.cjs'));
const detectRes = await worker.request('detect', { locale: 'zh-CN' });
console.log('detect:', JSON.stringify(detectRes));
worker.close();
if (!detectRes.available) throw new Error('detect returned unavailable');

// 2) Test zcode-acp.js: initialize -> session/new -> tool call + permission approval -> close
console.log('\n=== 2. zcode-acp.js initialize + session/new + permission + tool ===');
const acp = createJsonRpcClient(path.join(PLUGIN_DIR, 'zcode-acp.cjs'));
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
const promptRes = await acp.request('session/prompt', {
  sessionId: sid,
  prompt: [{ type: 'text', text: '请用 Bash 工具执行 echo cindy-zcode-ok，然后只回复执行结果。' }],
});
console.log('\nprompt result:', JSON.stringify(promptRes), 'permissionRequests:', permissionRequests);

await acp.request('session/close', { sessionId: sid });
acp.close();

// 3) Test session/resume on a fresh process
console.log('\n=== 3. zcode-acp.js session/resume on fresh process ===');
const acp2 = createJsonRpcClient(path.join(PLUGIN_DIR, 'zcode-acp.cjs'));
await acp2.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
const resumed = await acp2.request('session/resume', { sessionId: sid, cwd: HERE, mcpServers: [] });
console.log('session/resume:', JSON.stringify(resumed));
const promptRes2 = await acp2.request('session/prompt', {
  sessionId: sid,
  prompt: [{ type: 'text', text: '刚才让你 echo 的字符串是什么？只回复那个字符串，不要调用工具。' }],
});
console.log('\nresume prompt result:', JSON.stringify(promptRes2));
await acp2.request('session/close', { sessionId: sid });
acp2.close();

console.log('\nALL TESTS PASSED');
process.exit(0);
