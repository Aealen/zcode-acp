'use strict';

/**
 * ZCode ACP harness entry for Cindy (`harnesses[].entry`).
 *
 * Bridges Cindy's ACP v1 (JSON-RPC 2.0 over stdio) to ZCode's native
 * ZCode Protocol v1 (`zcode.cjs app-server --stdio`, NDJSON).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnZCodeAppServer, killProcessTree } = require('./resolve-zcode.cjs');
const { encodeModelValue, parseModelValue } = require('./model-value.cjs');

const LOG_DIR = path.join(os.homedir(), '.zcode-acp');
const LOG_FILE = path.join(LOG_DIR, 'cindy-acp.log');

try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
} catch {
  // ignore
}

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map(String).join(' ')}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch {
    // ignore
  }
}

const MODE_OPTIONS = [
  { value: 'default', name: 'Build (Confirm)', zcode: 'build' },
  { value: 'acceptEdits', name: 'Auto Edit', zcode: 'edit' },
  { value: 'auto', name: 'Guarded Auto', zcode: 'guarded' },
  { value: 'plan', name: 'Plan', zcode: 'plan' },
];

const CINDY_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function acpModeToZCode(mode) {
  switch (String(mode || '').toLowerCase()) {
    case 'plan':
      return 'plan';
    case 'acceptedits':
    case 'accept-edits':
    case 'edit':
      return 'edit';
    case 'auto':
    case 'guarded':
      return 'guarded';
    case 'bypasspermissions':
    case 'yolo':
      return 'yolo';
    case 'ask':
    case 'default':
    case 'build':
    default:
      return 'build';
  }
}

function zcodeModeToAcp(mode) {
  switch (String(mode || '').toLowerCase()) {
    case 'plan':
      return 'plan';
    case 'edit':
      return 'acceptEdits';
    case 'guarded':
    case 'auto':
      return 'auto';
    case 'build':
    default:
      return 'default';
  }
}

function inferToolKind(toolName) {
  const n = String(toolName || '').toLowerCase();
  if (!n) return 'other';
  if (n === 'read' || n.includes('read') || n.includes('list') || n.includes('get')) return 'read';
  if (n === 'grep' || n === 'glob' || n.includes('search') || n.includes('find')) return 'search';
  if (n === 'edit' || n === 'write' || n.includes('write') || n.includes('edit') || n.includes('notebook')) return 'edit';
  if (n.includes('delete') || n.includes('remove')) return 'delete';
  if (n === 'bash' || n.includes('exec') || n.includes('shell') || n.includes('terminal') || n.includes('run')) return 'execute';
  if (n.includes('fetch') || n.includes('web') || n.includes('http')) return 'fetch';
  return 'other';
}

function mapPermissionOptionKind(kind) {
  switch (kind) {
    case 'allow_once':
      return 'allow_once';
    case 'allow_always':
    case 'allow_session':
      return 'allow_always';
    case 'deny':
    default:
      return 'reject_once';
  }
}

function formatToolOutputText(result) {
  if (result === undefined || result === null) return '';
  if (typeof result === 'string') return result;
  if (typeof result === 'object') {
    if (typeof result.output === 'string' && result.output.length > 0) return result.output;
    if (typeof result.content === 'string' && result.content.length > 0) return result.content;
    if (typeof result.stdout === 'string' || typeof result.stderr === 'string') {
      const parts = [];
      if (result.stdout) parts.push(String(result.stdout));
      if (result.stderr) parts.push(String(result.stderr));
      if (parts.length > 0) return parts.join('\n');
    }
    if (typeof result.error === 'string' && result.error.length > 0) return result.error;
    if (typeof result.message === 'string' && result.message.length > 0) return result.message;
  }
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

function buildConfigOptions(session) {
  const options = [];
  if (Array.isArray(session.models) && session.models.length > 0) {
    const modelOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      options: session.models.map((m) => ({
        value: m.value,
        name: m.name,
        ...(m.group ? { group: m.group } : {}),
      })),
    };
    // Schema allows string|boolean; omit instead of passing undefined when
    // the snapshot has no current model.
    if (session.modelValue) modelOption.currentValue = session.modelValue;
    options.push(modelOption);
  }
  options.push({
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: session.acpMode || 'default',
    options: MODE_OPTIONS.map((m) => ({ value: m.value, name: m.name })),
  });
  if (Array.isArray(session.thoughtLevels) && session.thoughtLevels.length > 0) {
    const mapped = session.thoughtLevels
      .map((v) => String(v))
      .filter((v) => CINDY_EFFORTS.has(v.toLowerCase()));
    if (mapped.length > 0) {
      const current = mapped.includes(session.thoughtLevel) ? session.thoughtLevel : mapped[0];
      options.push({
        id: 'thought_level',
        name: 'Thinking Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: current,
        options: mapped.map((v) => ({ value: v, name: v })),
      });
    }
  }
  return options;
}

// ---------------------------------------------------------------------------
// ACP stdio transport (bidirectional JSON-RPC 2.0)
// ---------------------------------------------------------------------------
let acpOutReqSeq = 1;
const acpPending = new Map(); // reqId -> { resolve, reject }

function acpSend(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function acpNotify(method, params) {
  acpSend({ jsonrpc: '2.0', method, params });
}

function acpUpdate(sessionId, update) {
  acpNotify('session/update', { sessionId, update });
}

function acpRequest(method, params) {
  const id = `zcode-acp-${acpOutReqSeq++}`;
  return new Promise((resolve, reject) => {
    acpPending.set(id, { resolve, reject });
    acpSend({ jsonrpc: '2.0', id, method, params });
  });
}

// ---------------------------------------------------------------------------
// ZCode Protocol client (`zcode.cjs app-server --stdio`)
// ---------------------------------------------------------------------------
class ZCodeClient {
  constructor() {
    const launched = spawnZCodeAppServer();
    this.child = launched.child;
    log('spawned zcode app-server via', launched.runtime.kind, launched.zcodeCjs);

    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.exited = false;

    this.child.on('error', (err) => {
      log('app-server spawn error:', err && err.message ? err.message : String(err));
      process.stderr.write(`[zcode-acp] failed to start zcode app-server: ${err.message}\n`);
      this.failAll(err);
      process.exit(1);
    });

    this.child.on('exit', (code, signal) => {
      this.exited = true;
      log('app-server exit', code, signal || '');
      const err = new Error(`zcode app-server exited (${code ?? signal ?? 'unknown'})`);
      this.failAll(err);
      for (const [, session] of sessions) {
        if (session.pending) {
          const p = session.pending;
          session.pending = null;
          p.reject(err);
        }
      }
      if (!shuttingDown) {
        process.exit(typeof code === 'number' ? code : 1);
      }
    });

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this.onData(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      const text = chunk.trimEnd();
      if (text) log('app-server stderr:', text.slice(0, 500));
    });

    this.ready = this.request('runtime/capabilities', { hostCapabilities: {} });
  }

  failAll(err) {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  send(message) {
    if (this.exited || !this.child.stdin.writable) return;
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.onMessage(msg);
    }
  }

  onMessage(msg) {
    if (msg.id !== undefined && msg.method) {
      this.handleServerRequest(msg).catch((err) => {
        log('server request handler error:', msg.method, err && err.message ? err.message : String(err));
        this.send({ id: msg.id, error: { code: -32603, message: String(err && err.message || err) } });
      });
      return;
    }

    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        p.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    if (msg.method === 'session/event') {
      const params = msg.params || {};
      const handlers = this.eventHandlers.get(params.sessionId);
      if (handlers) {
        for (const fn of handlers) {
          try {
            fn(params);
          } catch (err) {
            log('event handler error:', err && err.message ? err.message : String(err));
          }
        }
      }
    }
  }

  async handleServerRequest(msg) {
    switch (msg.method) {
      case 'session/requestRuntimePreferences':
        this.send({ id: msg.id, result: { nativeSearchEnhancementsEnabled: true } });
        return;

      case 'interaction/requestOfficialMcpAuthHeaders':
        this.send({ id: msg.id, result: { headers: {} } });
        return;

      case 'session/readReplyLanguage':
        this.send({ id: msg.id, result: { language: null } });
        return;

      case 'interaction/requestPermission': {
        const result = await forwardPermissionToAcp(msg.params || {});
        this.send({ id: msg.id, result });
        return;
      }

      case 'interaction/requestUserInput': {
        log('userInput requested (not yet mapped):', JSON.stringify(msg.params || {}).slice(0, 200));
        this.send({
          id: msg.id,
          error: { code: -32601, message: 'interaction/requestUserInput is not supported by zcode-acp yet' },
        });
        return;
      }

      default:
        log('unhandled server request:', msg.method);
        this.send({
          id: msg.id,
          error: { code: -32601, message: `not implemented by zcode-acp: ${msg.method}` },
        });
    }
  }

  onEvent(sessionId, handler) {
    if (!this.eventHandlers.has(sessionId)) this.eventHandlers.set(sessionId, new Set());
    this.eventHandlers.get(sessionId).add(handler);
  }

  offEvents(sessionId) {
    this.eventHandlers.delete(sessionId);
  }
}

async function forwardPermissionToAcp(params) {
  const sessionId = params.sessionId;
  const toolCallId = params.toolCallId || params.requestId || `perm-${Date.now()}`;
  const toolName = params.toolName || 'tool';
  const zcodeOptions = Array.isArray(params.options) && params.options.length > 0
    ? params.options
    : [
        { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once', response: { decision: 'allow', reason: 'Approved once' } },
        { optionId: 'deny', kind: 'deny', name: 'Deny', response: { decision: 'deny', reason: 'Denied by user' } },
      ];

  const responseByOptionId = new Map();
  const acpOptions = zcodeOptions.map((opt) => {
    const id = String(opt.optionId || opt.kind || 'option');
    responseByOptionId.set(id, opt.response || { decision: opt.kind === 'deny' ? 'deny' : 'allow' });
    return {
      optionId: id,
      name: String(opt.name || id),
      kind: mapPermissionOptionKind(opt.kind),
    };
  });

  const toolCall = {
    toolCallId,
    title: toolName,
    name: toolName,
    kind: inferToolKind(toolName),
    status: 'pending',
    ...(params.input !== undefined ? { rawInput: params.input } : {}),
  };

  log('forwarding permission request:', sessionId, toolName, toolCallId);
  try {
    const resp = await acpRequest('session/request_permission', {
      sessionId,
      toolCall,
      options: acpOptions,
    });
    const outcome = resp && resp.outcome;
    if (outcome && outcome.outcome === 'selected' && typeof outcome.optionId === 'string') {
      const chosen = responseByOptionId.get(outcome.optionId);
      if (chosen) {
        log('permission selected:', outcome.optionId, chosen.decision);
        return chosen;
      }
    }
    log('permission cancelled or unknown outcome:', JSON.stringify(resp));
    return { decision: 'deny', reason: 'Cancelled by user' };
  } catch (err) {
    log('permission request failed:', err && err.message ? err.message : String(err));
    return { decision: 'deny', reason: 'Permission request failed' };
  }
}

// ---------------------------------------------------------------------------
// Session state & ZCode event -> ACP session/update translation
// ---------------------------------------------------------------------------
const sessions = new Map(); // sessionId -> { acpMode, thoughtLevel, thoughtLevels, models, modelValue, pending, streamed, announcedTools }
let zcode = null;
let shuttingDown = false;

function handleZCodeEvent(sessionId, event) {
  const session = sessions.get(sessionId);
  if (!session) return;
  const type = event.type;
  const payload = event.payload || {};

  if (type === 'model.streaming') {
    if (payload.kind === 'text_delta' && payload.delta) {
      session.streamed = true;
      acpUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: String(payload.delta) },
      });
      return;
    }
    if (payload.kind === 'reasoning_delta' && payload.delta) {
      acpUpdate(sessionId, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: String(payload.delta) },
      });
      return;
    }
    if (payload.kind === 'tool_call' && payload.toolCallId) {
      const toolName = payload.toolName || 'tool';
      session.announcedTools.add(payload.toolCallId);
      const rawInput = payload.input ?? payload.args ?? payload.arguments;
      acpUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: payload.toolCallId,
        title: toolName,
        name: toolName,
        kind: inferToolKind(toolName),
        status: 'pending',
        ...(rawInput !== undefined ? { rawInput } : {}),
      });
      return;
    }
    return;
  }

  if (type === 'tool.updated' && payload.toolCallId) {
    const toolCallId = payload.toolCallId;
    const toolName = payload.toolName || payload.name || 'tool';
    const rawInput = payload.input ?? payload.args ?? payload.arguments;

    if (!session.announcedTools.has(toolCallId)) {
      session.announcedTools.add(toolCallId);
      acpUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: toolName,
        name: toolName,
        kind: inferToolKind(toolName),
        status: 'pending',
        ...(rawInput !== undefined ? { rawInput } : {}),
      });
    }

    if (payload.kind === 'scheduled' || payload.kind === 'started') {
      acpUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'in_progress',
        ...(rawInput !== undefined ? { rawInput } : {}),
      });
      return;
    }

    if (payload.kind === 'result') {
      const res = payload.result;
      const failed = res && typeof res === 'object' && res.success === false;
      const text = formatToolOutputText(res);
      acpUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: failed ? 'failed' : 'completed',
        ...(res !== undefined ? { rawOutput: res } : {}),
        ...(text ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}),
      });
      return;
    }
    return;
  }

  if (type === 'turn.completed') {
    if (!session.streamed && payload.response) {
      acpUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: String(payload.response) },
      });
    }
    const pending = session.pending;
    session.pending = null;
    if (pending) {
      const rt = String(payload.resultType || 'success').toLowerCase();
      const stopReason = rt === 'cancelled' || rt === 'interrupted' || rt === 'aborted'
        ? 'cancelled'
        : 'end_turn';
      pending.resolve({ stopReason });
    }
    return;
  }

  if (type === 'turn.failed') {
    const pending = session.pending;
    session.pending = null;
    if (pending) {
      const msg = payload.message || payload.error || 'ZCode turn failed';
      pending.reject(new Error(String(msg)));
    }
  }
}

function extractPromptText(blocks) {
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'resource_link' && typeof block.uri === 'string') {
      parts.push(`[Resource: ${block.name || block.uri} (${block.uri})]`);
    } else if (block.type === 'resource' && block.resource && typeof block.resource.text === 'string') {
      parts.push(block.resource.text);
    }
  }
  return parts.join('\n');
}

// Collect selectable models from a session snapshot. ZCode 0.18.4 carries the
// model list only inside the session snapshot (settings.model.available, each
// entry {ref:{providerId, modelId}, label, providerLabel?, description?, ...,
// disabledReason?}). Entries with a non-empty disabledReason are not
// selectable and are filtered out everywhere (config options + published
// harness models).
function extractAvailableModels(snapshot) {
  const settings = snapshot && snapshot.settings ? snapshot.settings : {};
  const modelSettings = settings.model && typeof settings.model === 'object' ? settings.model : {};
  const available = Array.isArray(modelSettings.available) ? modelSettings.available : [];
  const models = [];
  for (const entry of available) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.disabledReason === 'string' && entry.disabledReason.trim() !== '') continue;
    const ref = entry.ref && typeof entry.ref === 'object' ? entry.ref : null;
    if (!ref) continue;
    const value = encodeModelValue(ref);
    if (!value) continue;
    // Some models refuse session/setModel without an explicit reasoning level
    // ("Reasoning level is required"); fall back to their first level.
    const reasoning = entry.reasoning && typeof entry.reasoning === 'object' ? entry.reasoning : null;
    let reasoningLevel = null;
    if (reasoning && Array.isArray(reasoning.levels) && reasoning.levels.length > 0) {
      if (typeof reasoning.defaultLevel === 'string' && reasoning.defaultLevel) {
        reasoningLevel = reasoning.defaultLevel;
      } else {
        const first = reasoning.levels[0];
        if (first && typeof first.value === 'string' && first.value) reasoningLevel = first.value;
      }
    }
    models.push({
      value,
      name: typeof entry.label === 'string' && entry.label ? entry.label : value,
      ...(typeof entry.providerLabel === 'string' && entry.providerLabel ? { group: entry.providerLabel } : {}),
      ...(reasoningLevel ? { reasoningLevel } : {}),
    });
  }
  return models;
}

function extractSnapshotMeta(snapshot) {
  const sessionObj = snapshot && snapshot.session ? snapshot.session : snapshot;
  const config = snapshot && snapshot.config ? snapshot.config : {};
  const settings = snapshot && snapshot.settings ? snapshot.settings : {};
  // ZCode 0.18.4 keeps thought levels in settings.thoughtLevel.available
  // ({value,label} entries derived from the current model's reasoning levels);
  // config.thoughtLevels is kept as preferred source for older snapshots.
  const settingsThought = settings.thoughtLevel && typeof settings.thoughtLevel === 'object'
    ? settings.thoughtLevel
    : {};
  const thoughtLevels = Array.isArray(config.thoughtLevels) && config.thoughtLevels.length > 0
    ? config.thoughtLevels
    : (Array.isArray(settingsThought.available)
      ? settingsThought.available
        .map((e) => (e && typeof e.value === 'string' ? e.value : null))
        .filter(Boolean)
      : []);
  const thoughtLevel = config.thoughtLevel
    || (sessionObj && sessionObj.thoughtLevel)
    || settingsThought.current
    || null;
  const mode = (sessionObj && sessionObj.mode) || config.mode || 'build';
  const current = modelSettingsCurrent(settings);
  return {
    sessionId: sessionObj && sessionObj.sessionId,
    acpMode: zcodeModeToAcp(mode),
    thoughtLevels,
    thoughtLevel,
    models: extractAvailableModels(snapshot),
    modelValue: current,
  };
}

function modelSettingsCurrent(settings) {
  const modelSettings = settings && settings.model && typeof settings.model === 'object'
    ? settings.model
    : {};
  return modelSettings.current && typeof modelSettings.current === 'object'
    ? encodeModelValue(modelSettings.current)
    : null;
}

// ---------------------------------------------------------------------------
// ACP -> ZCode mcpServers translation
// ---------------------------------------------------------------------------
// ZCode 0.18.4 validates mcpServers entries with .strict() schemas, so any
// unknown field (e.g. ACP `_meta`) makes session/create fail. Entries are
// rebuilt field-by-field from the ACP whitelist:
//   stdio -> {name, command, args, env}
//   http  -> {type:'http', name, url, headers}
//   sse   -> {type:'sse', name, url, headers}
function toNameValueList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.name !== 'string' || item.name.trim() === '') continue;
    out.push({
      name: item.name,
      value: typeof item.value === 'string' ? item.value : String(item.value ?? ''),
    });
  }
  return out;
}

function mcpServersToZCode(servers) {
  if (!Array.isArray(servers)) throw new Error('mcpServers must be an array');
  return servers.map((server, index) => {
    if (!server || typeof server !== 'object' || Array.isArray(server)) {
      throw new Error(`mcpServers[${index}] must be an object`);
    }
    if (typeof server.name !== 'string' || server.name.trim() === '') {
      throw new Error(`mcpServers[${index}] is missing a valid "name"`);
    }
    const type = server.type === 'stdio' ? undefined : server.type;
    if (type === 'http' || type === 'sse') {
      if (typeof server.url !== 'string' || server.url.trim() === '') {
        throw new Error(`MCP server "${server.name}" (${type}) is missing a valid "url"`);
      }
      return {
        type,
        name: server.name,
        url: server.url,
        headers: toNameValueList(server.headers),
      };
    }
    if (type !== undefined) {
      throw new Error(`MCP server "${server.name}" has unsupported type "${String(type)}"`);
    }
    if (typeof server.command !== 'string' || server.command.trim() === '') {
      throw new Error(`MCP server "${server.name}" (stdio) is missing a valid "command"`);
    }
    return {
      name: server.name,
      command: server.command,
      args: Array.isArray(server.args) ? server.args.filter((arg) => typeof arg === 'string') : [],
      env: toNameValueList(server.env),
    };
  });
}

// Host-provided mcpServers win when non-empty. An empty array or an omitted
// field keeps the previous behavior: send mcpServers:[] unless ZCODE_ACP_MCP=1
// (field omitted, ZCode falls back to its own local MCP config).
function resolveMcpServersParam(params) {
  const requested = params ? params.mcpServers : undefined;
  if (requested === undefined || requested === null || (Array.isArray(requested) && requested.length === 0)) {
    return process.env.ZCODE_ACP_MCP === '1' ? {} : { mcpServers: [] };
  }
  return { mcpServers: mcpServersToZCode(requested) };
}

// ---------------------------------------------------------------------------
// ACP incoming message dispatcher
// ---------------------------------------------------------------------------
async function handleAcpMessage(msg) {
  // Response to one of our outgoing requests (e.g. session/request_permission)
  if (msg.id !== undefined && !msg.method && (msg.result !== undefined || msg.error !== undefined)) {
    const p = acpPending.get(msg.id);
    if (!p) return;
    acpPending.delete(msg.id);
    if (msg.error) {
      p.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
    } else {
      p.resolve(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;
  if (!method) return;
  log('acp <-', method);

  if (method === 'initialize') {
    if (id !== undefined) {
      acpSend({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          agentInfo: {
            name: 'zcode-acp',
            title: 'ZCode',
            version: '0.2.0',
          },
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: {
              image: false,
              audio: false,
              embeddedContext: false,
            },
            // http: verified against a local HTTP MCP server; sse: supported
            // by ZCode Protocol but not verified end-to-end, kept false so
            // hosts filter SSE servers out instead of sending unusable ones.
            mcpCapabilities: {
              http: true,
              sse: false,
            },
            sessionCapabilities: {
              resume: {},
              close: {},
            },
          },
        },
      });
    }
    return;
  }

  if (method === 'session/new') {
    try {
      await zcode.ready;
      const cwd = (params && params.cwd) || process.cwd();
      const initialMode = process.env.ZCODE_ACP_MODE
        ? acpModeToZCode(process.env.ZCODE_ACP_MODE)
        : 'build';
      const createParams = {
        workspace: { workspacePath: cwd, workspaceKey: cwd },
        mode: initialMode,
        ...resolveMcpServersParam(params),
      };
      const snapshot = await zcode.request('session/create', createParams);
      const meta = extractSnapshotMeta(snapshot);
      if (!meta.sessionId) throw new Error('ZCode session/create returned no sessionId');

      const sessionState = {
        acpMode: meta.acpMode,
        thoughtLevel: meta.thoughtLevel,
        thoughtLevels: meta.thoughtLevels,
        models: meta.models,
        modelValue: meta.modelValue,
        pending: null,
        streamed: false,
        announcedTools: new Set(),
      };
      sessions.set(meta.sessionId, sessionState);
      await zcode.request('session/subscribe', {
        sessionId: meta.sessionId,
        deliveryKind: 'desktop-continuous',
        includeSnapshot: false,
      });
      zcode.onEvent(meta.sessionId, (event) => handleZCodeEvent(meta.sessionId, event));

      if (id !== undefined) {
        acpSend({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId: meta.sessionId,
            configOptions: buildConfigOptions(sessionState),
          },
        });
      }
    } catch (err) {
      log('session/new failed:', err && err.message ? err.message : String(err));
      if (id !== undefined) {
        acpSend({ jsonrpc: '2.0', id, error: { code: -32000, message: err.message || String(err) } });
      }
    }
    return;
  }

  if (method === 'session/resume' || method === 'session/load') {
    try {
      await zcode.ready;
      const sessionId = params && params.sessionId;
      if (!sessionId) throw new Error('sessionId is required');
      const cwd = params && params.cwd;
      const resumeParams = {
        sessionId,
        ...(cwd ? { workspace: { workspacePath: cwd, workspaceKey: cwd } } : {}),
        ...resolveMcpServersParam(params),
      };
      const snapshot = await zcode.request('session/resume', resumeParams);
      const meta = extractSnapshotMeta(snapshot);

      const sessionState = {
        acpMode: meta.acpMode,
        thoughtLevel: meta.thoughtLevel,
        thoughtLevels: meta.thoughtLevels,
        models: meta.models,
        modelValue: meta.modelValue,
        pending: null,
        streamed: false,
        announcedTools: new Set(),
      };
      sessions.set(sessionId, sessionState);
      await zcode.request('session/subscribe', {
        sessionId,
        deliveryKind: 'desktop-continuous',
        includeSnapshot: false,
      });
      zcode.onEvent(sessionId, (event) => handleZCodeEvent(sessionId, event));

      if (id !== undefined) {
        acpSend({
          jsonrpc: '2.0',
          id,
          result: {
            configOptions: buildConfigOptions(sessionState),
          },
        });
      }
    } catch (err) {
      log(`${method} failed:`, err && err.message ? err.message : String(err));
      if (id !== undefined) {
        acpSend({ jsonrpc: '2.0', id, error: { code: -32002, message: err.message || String(err) } });
      }
    }
    return;
  }

  if (method === 'session/set_config_option') {
    try {
      const sessionId = params && params.sessionId;
      const configId = params && params.configId;
      const value = params && params.value;
      const session = sessions.get(sessionId);
      if (!session) throw new Error(`unknown session: ${sessionId}`);

      if (configId === 'model') {
        const raw = String(value ?? '');
        const ref = parseModelValue(raw);
        if (!ref) {
          throw new Error(`invalid model value "${raw.slice(0, 100)}": expected "providerId/modelId"`);
        }
        // session/setModel returns the full new snapshot; thought levels are
        // derived from the current model's reasoning levels, so the whole
        // config-option set must be rebuilt from it (cascading update).
        const target = Array.isArray(session.models)
          ? session.models.find((m) => m.value === raw)
          : null;
        const modelParams = { providerId: ref.providerId, modelId: ref.modelId };
        if (target && target.reasoningLevel) {
          modelParams.options = { reasoningLevel: target.reasoningLevel };
        }
        const snapshot = await zcode.request('session/setModel', { sessionId, model: modelParams });
        const meta = extractSnapshotMeta(snapshot);
        session.acpMode = meta.acpMode;
        session.thoughtLevel = meta.thoughtLevel;
        session.thoughtLevels = meta.thoughtLevels;
        // setModel response snapshots carry a trimmed model list (only the
        // current model in ZCode 0.18.4), so the full list from the previous
        // snapshot is kept unless the new one carries multiple models.
        if (meta.models.length > 1) {
          session.models = meta.models;
        }
        session.modelValue = meta.modelValue;
      } else if (configId === 'mode') {
        const zMode = acpModeToZCode(value);
        await zcode.request('session/setMode', { sessionId, mode: zMode });
        session.acpMode = zcodeModeToAcp(zMode);
      } else if (configId === 'thought_level') {
        await zcode.request('session/setThoughtLevel', { sessionId, thoughtLevel: String(value) });
        session.thoughtLevel = String(value);
      } else {
        throw new Error(`unsupported config option: ${configId}`);
      }

      if (id !== undefined) {
        acpSend({
          jsonrpc: '2.0',
          id,
          result: { configOptions: buildConfigOptions(session) },
        });
      }
    } catch (err) {
      log('session/set_config_option failed:', err && err.message ? err.message : String(err));
      if (id !== undefined) {
        acpSend({ jsonrpc: '2.0', id, error: { code: -32602, message: err.message || String(err) } });
      }
    }
    return;
  }

  if (method === 'session/prompt') {
    const sessionId = params && params.sessionId;
    const session = sessions.get(sessionId);
    if (!session) {
      if (id !== undefined) {
        acpSend({ jsonrpc: '2.0', id, error: { code: -32002, message: 'unknown session' } });
      }
      return;
    }

    const content = extractPromptText(params && params.prompt);
    session.streamed = false;
    session.announcedTools.clear();

    const turnPromise = new Promise((resolve, reject) => {
      session.pending = { resolve, reject };
    });

    try {
      await zcode.request('session/send', { sessionId, content });
    } catch (err) {
      session.pending = null;
      if (id !== undefined) {
        acpSend({ jsonrpc: '2.0', id, error: { code: -32000, message: err.message || String(err) } });
      }
      return;
    }

    try {
      const result = await turnPromise;
      if (id !== undefined) {
        acpSend({ jsonrpc: '2.0', id, result });
      }
    } catch (err) {
      if (id !== undefined) {
        acpSend({ jsonrpc: '2.0', id, error: { code: -32000, message: err.message || String(err) } });
      }
    }
    return;
  }

  if (method === 'session/cancel') {
    const sessionId = params && params.sessionId;
    const session = sessions.get(sessionId);
    if (sessionId) {
      zcode.request('session/stop', { sessionId }).catch(() => {});
    }
    if (session && session.pending) {
      const p = session.pending;
      session.pending = null;
      p.resolve({ stopReason: 'cancelled' });
    }
    if (id !== undefined) {
      acpSend({ jsonrpc: '2.0', id, result: {} });
    }
    return;
  }

  if (method === 'session/close') {
    const sessionId = params && params.sessionId;
    if (sessionId) {
      sessions.delete(sessionId);
      zcode.offEvents(sessionId);
      await zcode.request('session/close', { sessionId }).catch(() => {});
    }
    if (id !== undefined) {
      acpSend({ jsonrpc: '2.0', id, result: {} });
    }
    return;
  }

  if (id !== undefined) {
    acpSend({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

// ---------------------------------------------------------------------------
// Lifecycle & stdio loop
// ---------------------------------------------------------------------------
function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (zcode && zcode.child) {
    killProcessTree(zcode.child);
  }
  setTimeout(() => process.exit(code), 150).unref();
  process.exit(code);
}

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => shutdown(0));
}
if (process.platform === 'win32') {
  process.on('SIGBREAK', () => shutdown(0));
}

try {
  zcode = new ZCodeClient();
  zcode.ready.then(
    () => log('zcode runtime/capabilities ok'),
    (err) => log('zcode runtime/capabilities failed:', err && err.message ? err.message : String(err)),
  );
} catch (err) {
  process.stderr.write(`[zcode-acp] ${err && err.message ? err.message : String(err)}\n`);
  process.exit(127);
}

let inBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  inBuf += chunk;
  let idx;
  while ((idx = inBuf.indexOf('\n')) >= 0) {
    const line = inBuf.slice(0, idx).trim();
    inBuf = inBuf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handleAcpMessage(msg).catch((err) => {
      log('handleAcpMessage error:', err && err.message ? err.message : String(err));
    });
  }
});

process.stdin.on('end', () => shutdown(0));
