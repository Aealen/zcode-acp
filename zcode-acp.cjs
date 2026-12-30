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
const SETTINGS_FILE = process.env.ZCODE_ACP_SETTINGS_FILE || path.join(LOG_DIR, 'settings.json');

try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
} catch {
  // ignore
}

function readDefaultModelSelection() {
  try {
    const cfg = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (cfg && typeof cfg.defaultModel === 'string' && cfg.defaultModel.trim()) {
      return parseModelValue(cfg.defaultModel.trim());
    }
  } catch {
    // missing/invalid settings file: use ZCode's default model
  }
  return null;
}

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map(String).join(' ')}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch {
    // ignore
  }
}

const ACP_PROTOCOL_VERSION = 1;
const ACP_AGENT_VERSION = '0.2.3';
const ACP_ADDITIONAL_DIRECTORIES_MAX = 256;

const MODE_OPTIONS = [
  { value: 'default', name: 'Build (Confirm)', zcode: 'build', description: 'Ask for approval before every tool call.' },
  { value: 'acceptEdits', name: 'Auto Edit', zcode: 'edit', description: 'Apply file edits automatically, still ask before other tools.' },
  { value: 'auto', name: 'Guarded Auto', zcode: 'guarded', description: 'Run autonomously with built-in safety guards.' },
  { value: 'plan', name: 'Plan', zcode: 'plan', description: 'Read-only planning: no edits or commands.' },
];

const CINDY_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

// Error carrying an explicit JSON-RPC error code for ACP responses.
class AcpError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'AcpError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

function sendAcpError(id, err, fallbackCode) {
  if (id === undefined) return;
  const code = err instanceof AcpError ? err.code : fallbackCode;
  const payload = { code, message: err && err.message ? err.message : String(err) };
  if (err instanceof AcpError && err.data !== undefined) payload.data = err.data;
  acpSend({ jsonrpc: '2.0', id, error: payload });
}

// Error raised when the ZCode app-server answers a request with an error
// object. Keeps the original ZCode code/message/data so extension methods can
// pass them through verbatim; every other handler keeps using `message`
// (identical formatted text to the previous generic Error).
class ZCodeRequestError extends Error {
  constructor(zcodeError) {
    const err = zcodeError && typeof zcodeError === 'object' ? zcodeError : { message: String(zcodeError) };
    super(formatErrorText(err) || 'ZCode request failed');
    this.name = 'ZCodeRequestError';
    this.zcodeCode = err.code;
    this.zcodeMessage = typeof err.message === 'string'
      ? err.message
      : (err.message === undefined ? this.message : String(err.message));
    if (err.data !== undefined) this.zcodeData = err.data;
  }
}

// Extension methods (zcode/*) forward ZCode errors unchanged:
// - numeric JSON-RPC codes keep their code, message and data;
// - string codes (e.g. ModelNotFound) cannot be JSON-RPC error codes, so they
//   are reported as -32603 with the original formatted message (which already
//   contains the code) plus data.zcodeCode.
function sendExtensionError(id, err) {
  if (id === undefined) return;
  if (err instanceof AcpError) {
    const payload = { code: err.code, message: err.message };
    if (err.data !== undefined) payload.data = err.data;
    acpSend({ jsonrpc: '2.0', id, error: payload });
    return;
  }
  if (err instanceof ZCodeRequestError) {
    if (typeof err.zcodeCode === 'number' && Number.isInteger(err.zcodeCode)) {
      const payload = { code: err.zcodeCode, message: err.zcodeMessage };
      if (err.zcodeData !== undefined) payload.data = err.zcodeData;
      acpSend({ jsonrpc: '2.0', id, error: payload });
      return;
    }
    const payload = { code: -32603, message: err.message };
    const data = {};
    if (err.zcodeCode !== undefined) data.zcodeCode = err.zcodeCode;
    if (err.zcodeData !== undefined) data.zcodeData = err.zcodeData;
    if (Object.keys(data).length > 0) payload.data = data;
    acpSend({ jsonrpc: '2.0', id, error: payload });
    return;
  }
  acpSend({ jsonrpc: '2.0', id, error: { code: -32603, message: err && err.message ? err.message : String(err) } });
}

// Resolve an ACP modeId (from modes.availableModes / the mode config option)
// to the canonical ACP value; returns null for unknown ids.
function canonicalAcpMode(modeId) {
  const wanted = String(modeId || '').toLowerCase();
  if (!wanted) return null;
  const hit = MODE_OPTIONS.find((m) => m.value.toLowerCase() === wanted);
  return hit ? hit.value : null;
}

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

function formatErrorText(value, depth = 0) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Error) return formatErrorText(value.message, depth + 1) || String(value);
  if (typeof value !== 'object') return String(value);
  if (depth >= 5) {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => formatErrorText(item, depth + 1)).filter(Boolean);
    return items.join('; ');
  }
  if (Object.keys(value).length === 0) return '';
  const parts = [];
  const seen = new Set();
  const push = (text) => {
    const trimmed = String(text).trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    parts.push(trimmed);
  };
  for (const key of ['code', 'type']) {
    const v = value[key];
    if (v !== undefined && v !== null && typeof v !== 'object' && String(v) !== '') push(String(v));
  }
  // ZCode turn errors carry the useful cause in `underlyingErrorMessage` /
  // `underlyingErrorDetail` (e.g. "Insufficient Balance") even when `message`
  // is the generic "Model request failed.".
  for (const key of [
    'message',
    'detail',
    'details',
    'description',
    'reason',
    'error',
    'underlyingErrorMessage',
    'underlyingErrorDetail',
  ]) {
    const candidate = value[key];
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const text = formatErrorText(candidate, depth + 1);
    if (text) push(text);
  }
  if (parts.length === 1) return parts[0];
  if (parts.length > 1) return `${parts[0]}: ${parts.slice(1).join('; ')}`;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// ZCode snapshots/session list carry epoch-millisecond timestamps (number);
// ACP updatedAt fields are ISO 8601 strings. Normalize numbers to ISO strings
// and pass non-empty strings through unchanged.
function toAcpUpdatedAt(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === 'string' && value.trim() !== '') return value;
  return null;
}

function buildModelConfigSelectOptions(models) {
  const hasGroup = models.some((m) => typeof m.group === 'string' && m.group.trim() !== '');
  if (!hasGroup) {
    return models.map((m) => ({ value: m.value, name: m.name }));
  }
  const groups = [];
  const byGroup = new Map();
  for (const model of models) {
    const groupName = typeof model.group === 'string' && model.group.trim() !== '' ? model.group : 'Other';
    let group = byGroup.get(groupName);
    if (!group) {
      group = { group: groupName, name: groupName, options: [] };
      byGroup.set(groupName, group);
      groups.push(group);
    }
    group.options.push({ value: model.value, name: model.name });
  }
  return groups;
}

function buildConfigOptions(session) {
  const options = [];
  // SessionConfigSelect requires currentValue; when the snapshot has no
  // current model (settings.model.current is optional in ZCode) omit the model
  // option entirely instead of emitting an invalid option.
  if (
    Array.isArray(session.models) && session.models.length > 0
    && typeof session.modelValue === 'string' && session.modelValue.trim() !== ''
  ) {
    options.push({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: session.modelValue,
      options: buildModelConfigSelectOptions(session.models),
    });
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

// ACP standard SessionModeState advertised in NewSessionResponse.modes,
// LoadSessionResponse.modes and ResumeSessionResponse.modes. Mode ids are the
// same values used by the `mode` config option so both surfaces stay in sync.
function buildSessionModes(session) {
  return {
    currentModeId: session.acpMode || 'default',
    availableModes: MODE_OPTIONS.map((m) => ({
      id: m.value,
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
    })),
  };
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
  acpNotify('session/update', { sessionId: toAcpSessionId(sessionId), update });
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
        p.reject(new ZCodeRequestError(msg.error));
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
      return;
    }

    // ZCode's lightweight state invalidation notification: {type, scope,
    // workspace?, sessionId?, revision, reason?, patch}. It has no ACP
    // equivalent; zcode-acp uses it to re-read the snapshot and push the
    // matching session/update notifications (config options, session info,
    // commands, plan, usage).
    if (msg.method === 'state.updated') {
      handleZCodeStateUpdated(msg.params || {});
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
        // ZCode ask-user-question / MCP elicitation -> ACP elicitation/create.
        // Never returns a bare "not implemented" - either forwards the form
        // to the client or returns a structured error explaining why not.
        const outcome = await forwardUserInputToAcp(msg.params || {});
        this.send({ id: msg.id, ...outcome });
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
    // One handler per session: replace instead of accumulating so repeated
    // resume/load can never duplicate session/update notifications.
    this.eventHandlers.set(sessionId, new Set([handler]));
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
      sessionId: toAcpSessionId(sessionId),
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
// ZCode interaction/requestUserInput -> ACP elicitation/create
// ---------------------------------------------------------------------------
// ZCode sends (server -> client) {requestId, sessionId, turnId?, toolCallId?,
// toolName?, prompt?, questions?: [{question, header, options: [{value, label,
// description?, preview?}], multiSelect?}], input?, origin?, schema?} and
// expects {action: 'accept'|'decline'|'cancel', content?, reason?}.
//
// ACP stable elicitation/create (agent -> client) is form-based:
// {sessionId, toolCallId?, mode: 'form', message, requestedSchema} and the
// client answers {action: 'accept', content?} | {action: 'decline'} |
// {action: 'cancel'}. Property keys are the ZCode question texts so the
// returned `content` object can be mapped back by ZCode (its desktop client
// keys answers by question text); option values map to oneOf/anyOf consts.
function clientSupportsElicitationForm() {
  const elicitation = clientCapabilities && clientCapabilities.elicitation;
  if (!elicitation || typeof elicitation !== 'object') return false;
  return !!(elicitation.form || elicitation.form === true);
}

// ZCode 0.18.4 MCP elicitation (A3t) encodes free-text/number/integer fields
// as a single sentinel option {value:'__zcode_free_text__', label:'Type your
// answer'}; b3i rejects answers equal to this sentinel, so it must never be
// presented to ACP clients as an enum value.
const ZCODE_FREE_TEXT_SENTINEL = '__zcode_free_text__';

function toEnumOption(option) {
  if (!option || typeof option !== 'object') return null;
  const rawValue = option.value;
  const value = typeof rawValue === 'string' ? rawValue : (typeof rawValue === 'number' ? String(rawValue) : null);
  if (value === null) return null;
  if (value === ZCODE_FREE_TEXT_SENTINEL) return null;
  const label = typeof option.label === 'string' && option.label ? option.label : value;
  const out = { const: value, title: label };
  if (typeof option.description === 'string' && option.description) out.description = option.description;
  if (typeof option.preview === 'string' && option.preview) out._meta = { zcode: { preview: option.preview } };
  return out;
}

function buildElicitationSchemaFromQuestions(questions) {
  const properties = {};
  const required = [];
  const entries = [];
  const usedKeys = new Set();
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!q || typeof q !== 'object') continue;
    const rawQuestion = typeof q.question === 'string' ? q.question : '';
    const questionText = rawQuestion.trim() ? rawQuestion.trim() : `question_${i + 1}`;
    let key = questionText;
    if (usedKeys.has(key)) {
      let suffix = 2;
      while (usedKeys.has(`${questionText} (${suffix})`)) suffix++;
      key = `${questionText} (${suffix})`;
    }
    usedKeys.add(key);
    entries.push({ key, questionText: rawQuestion.trim() ? rawQuestion : questionText });
    const header = typeof q.header === 'string' && q.header.trim() ? q.header.trim() : '';
    const options = Array.isArray(q.options)
      ? q.options.map(toEnumOption).filter(Boolean)
      : [];
    const prop = {};
    if (options.length > 0 && q.multiSelect === true) {
      prop.type = 'array';
      prop.title = header || questionText;
      if (header) prop.description = questionText;
      prop.items = { anyOf: options };
    } else if (options.length > 0) {
      prop.type = 'string';
      prop.title = header || questionText;
      if (header) prop.description = questionText;
      prop.oneOf = options;
    } else {
      prop.type = 'string';
      prop.title = header || questionText;
      if (header) prop.description = questionText;
    }
    properties[key] = prop;
    required.push(key);
  }
  return { schema: { type: 'object', properties, required }, entries };
}

// Falls back to ZCode's MCP elicitation schema when present, and to a single
// free-text answer field otherwise.
function buildElicitationForm(params) {
  const questions = Array.isArray(params.questions)
    ? params.questions.filter((q) => q && typeof q === 'object')
    : [];
  const promptText = typeof params.prompt === 'string' && params.prompt.trim() ? params.prompt.trim() : '';
  let message = promptText;
  let requestedSchema;
  let questionEntries = [];
  if (questions.length > 0) {
    const built = buildElicitationSchemaFromQuestions(questions);
    requestedSchema = built.schema;
    questionEntries = built.entries;
  } else if (
    params.schema && typeof params.schema === 'object'
    && params.schema.requestedSchema && typeof params.schema.requestedSchema === 'object'
    && !Array.isArray(params.schema.requestedSchema)
    && (params.schema.requestedSchema.type === 'object' || params.schema.requestedSchema.properties)
  ) {
    requestedSchema = { type: 'object', ...params.schema.requestedSchema };
    const properties = requestedSchema.properties && typeof requestedSchema.properties === 'object'
      && !Array.isArray(requestedSchema.properties) ? requestedSchema.properties : {};
    questionEntries = Object.keys(properties).map((key) => ({ key, questionText: key }));
  } else {
    requestedSchema = {
      type: 'object',
      properties: { answer: { type: 'string', title: 'Answer', ...(promptText ? { description: promptText } : {}) } },
      required: ['answer'],
    };
    questionEntries = [{ key: 'answer', questionText: 'answer' }];
  }
  if (!message) {
    const first = questions[0];
    message = first && typeof first.question === 'string' && first.question.trim()
      ? first.question.trim()
      : 'ZCode requests your input.';
  }
  return { message, requestedSchema, questionEntries };
}

// ACP form elicitation returns a flat content record keyed by requestedSchema
// property keys. Real ZCode 0.18.4 consumers (AskUserQuestion xel/Cel/Eel,
// ExitPlanMode approval Tel/Iel, MCP elicitation b3i/_3i) only read
// content.answers[questionText], content[`answer_${i}`] or content.answer for
// the first field, so wrap the flat map under `answers` and mirror positional
// answer_i/answer fields for the exact ZCode question texts.
// b3i/y3i only accept string values (or arrays whose first element is a
// string). ACP form clients may return booleans/numbers for scalar schema
// fields, so normalize scalars to strings before handing them to ZCode.
function normalizeElicitationAnswerValue(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (typeof item === 'boolean') return item ? 'true' : 'false';
      if (typeof item === 'number' && Number.isFinite(item)) return String(item);
      return item;
    });
  }
  return value;
}

function convertElicitationAcceptContent(rawContent, form) {
  const raw = rawContent && typeof rawContent === 'object' && !Array.isArray(rawContent) ? rawContent : {};
  const answers = {};
  for (const [key, value] of Object.entries(raw)) {
    const normalized = normalizeElicitationAnswerValue(value);
    if (normalized !== undefined) answers[key] = normalized;
  }
  const content = { answers };
  const entries = form && Array.isArray(form.questionEntries) ? form.questionEntries : [];
  entries.forEach((entry, index) => {
    const value = answers[entry.key];
    if (value === undefined) return;
    if (entry.questionText && entry.questionText !== entry.key && answers[entry.questionText] === undefined) {
      answers[entry.questionText] = value;
    }
    content[`answer_${index}`] = value;
  });
  if (Object.keys(raw).length === 1 && content.answer === undefined) {
    const only = Object.values(answers)[0];
    if (only !== undefined) content.answer = only;
  }
  return content;
}

function mapElicitationResponseToZCode(resp, requestId, form) {
  if (!resp || typeof resp !== 'object') {
    log('elicitation/create returned an empty response; reporting cancel:', requestId || '');
    return { action: 'cancel', reason: 'empty elicitation response' };
  }
  if (resp.action === 'accept') {
    return { action: 'accept', content: convertElicitationAcceptContent(resp.content, form) };
  }
  if (resp.action === 'decline' || resp.action === 'cancel') {
    return { action: resp.action };
  }
  const actionText = typeof resp.action === 'string' ? resp.action.slice(0, 40) : '';
  log('elicitation/create returned unrecognized action:', actionText || '(missing)');
  return { action: 'decline', reason: `unrecognized elicitation action${actionText ? `: ${actionText}` : ''}` };
}

const inflightUserInputs = new Map();

async function forwardUserInputToAcp(params) {
  const requestId = typeof params.requestId === 'string' ? params.requestId : '';
  const toolCallId = typeof params.toolCallId === 'string' ? params.toolCallId : '';
  const dedupeKey = toolCallId ? `toolCall:${toolCallId}` : (requestId ? `request:${requestId}` : '');
  if (dedupeKey) {
    const existing = inflightUserInputs.get(dedupeKey);
    if (existing) {
      log('joining in-flight userInput elicitation:', requestId || '(none)', toolCallId || '(none)');
      return existing;
    }
  }

  const outcomePromise = forwardUserInputToAcpOnce(params);
  if (dedupeKey) {
    inflightUserInputs.set(dedupeKey, outcomePromise);
    const clear = () => {
      if (inflightUserInputs.get(dedupeKey) === outcomePromise) {
        inflightUserInputs.delete(dedupeKey);
      }
    };
    outcomePromise.then(clear, clear);
  }
  return outcomePromise;
}

async function forwardUserInputToAcpOnce(params) {
  const requestId = typeof params.requestId === 'string' ? params.requestId : '';
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
  if (!clientSupportsElicitationForm()) {
    log('userInput rejected: ACP client did not advertise elicitation.form; requestId:', requestId || '(none)');
    return {
      error: {
        code: -32601,
        message: 'interaction/requestUserInput cannot be presented: the ACP client did not advertise clientCapabilities.elicitation.form',
        data: { reason: 'elicitation_unsupported', requestId: requestId || undefined },
      },
    };
  }
  if (!sessionId) {
    log('userInput rejected: missing sessionId; requestId:', requestId || '(none)');
    return {
      error: {
        code: -32602,
        message: 'interaction/requestUserInput is missing sessionId',
        data: { reason: 'missing_session_id' },
      },
    };
  }
  const form = buildElicitationForm(params);
  const zcodeMeta = {};
  if (requestId) zcodeMeta.requestId = requestId;
  if (typeof params.toolName === 'string' && params.toolName) zcodeMeta.toolName = params.toolName;
  const acpParams = {
    sessionId: toAcpSessionId(sessionId),
    mode: 'form',
    message: form.message,
    requestedSchema: form.requestedSchema,
    ...(typeof params.toolCallId === 'string' && params.toolCallId ? { toolCallId: params.toolCallId } : {}),
    ...(Object.keys(zcodeMeta).length > 0 ? { _meta: { zcode: zcodeMeta } } : {}),
  };
  // Metadata-only log: questions/prompt contents never reach the log file.
  log(
    'forwarding userInput as elicitation/create:',
    sessionId,
    'questions:',
    Array.isArray(params.questions) ? params.questions.length : 0,
    'toolCallId:',
    typeof params.toolCallId === 'string' && params.toolCallId ? params.toolCallId : '(none)',
  );
  try {
    const resp = await acpRequest('elicitation/create', acpParams);
    const mapped = mapElicitationResponseToZCode(resp, requestId, form);
    log('elicitation resolved:', requestId || '(none)', mapped.action);
    return { result: mapped };
  } catch (err) {
    const text = err && err.message ? err.message : String(err);
    log('elicitation/create failed:', requestId || '(none)', text.slice(0, 200));
    return {
      error: {
        code: -32603,
        message: `interaction/requestUserInput: ACP client elicitation failed: ${text}`,
        data: { reason: 'elicitation_failed', requestId: requestId || undefined },
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Session state & ZCode event -> ACP session/update translation
// ---------------------------------------------------------------------------
const sessions = new Map(); // sessionId -> { acpMode, thoughtLevel, thoughtLevels, models, modelValue, pending, streamed, announcedTools, ... }
let zcode = null;
let shuttingDown = false;
let clientCapabilities = {};
let promptInputSeq = 0;

// ACP session id -> ZCode native id. Both start out equal; they diverge only
// after session/rewind, which ACP defines as "the session keeps its ID" while
// ZCode can only rewind by forking (a new native id). `sessions` is keyed by
// the native id; these two maps translate at the ACP boundary.
const acpToNative = new Map();
const nativeToAcp = new Map();
function toNativeSessionId(id) {
  return acpToNative.get(id) || id;
}
function toAcpSessionId(id) {
  return nativeToAcp.get(id) || id;
}

// Bounded stale-id sets (oldest evicted) so a long-lived session does not
// grow them without bound.
function rememberStaleId(set, id) {
  if (!set || typeof id !== 'string' || id === '') return;
  set.add(id);
  while (set.size > 64) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
}

function markPendingCancelled(session, pending) {
  if (!session || !pending) return;
  if (pending.inputId) rememberStaleId(session.staleInputIds, pending.inputId);
  const turnId = pending.turnId || session.currentTurnId || null;
  if (turnId) rememberStaleId(session.staleTurnIds, turnId);
  if (turnId && session.currentTurnId === turnId) session.currentTurnId = null;
  session.lastCancelAt = Date.now();
}

function isStaleTurnId(session, turnId) {
  return !!(turnId && session.staleTurnIds && session.staleTurnIds.has(String(turnId)));
}

// Cancels/cleans an existing in-memory session state before it is replaced
// (repeated session/resume|load of the same sessionId).
function teardownSessionState(sessionId, existing, opts = {}) {
  if (!existing) return;
  if (existing.refreshTimer) {
    clearTimeout(existing.refreshTimer);
    existing.refreshTimer = null;
  }
  existing.refreshPending = false;
  if (existing.pending) {
    const pending = existing.pending;
    markPendingCancelled(existing, pending);
    existing.pending = null;
    if (opts.stopTurn && zcode) zcode.request('session/stop', { sessionId }).catch(() => {});
    pending.resolve({ stopReason: 'cancelled' });
  }
}

// ---------------------------------------------------------------------------
// ACP cursors (unstable): anchors for session/fork and session/rewind
// ---------------------------------------------------------------------------
// One cursor per completed turn, anchored after the turn's last assistant
// message: forking there copies every turn up to and including it, rewinding
// there drops everything after it. ZCode forks at a message inclusively, so
// the ZCode target behind a cursor is that assistant message. cursor_update
// goes only to a Client that advertised clientCapabilities.session.cursors;
// the cursor list is kept regardless so a late fork/rewind can still resolve.
function clientWantsCursors() {
  const sessionCaps = clientCapabilities && clientCapabilities.session;
  return !!(sessionCaps && sessionCaps.cursors && typeof sessionCaps.cursors === 'object');
}

function clientWantsRewind() {
  const sessionCaps = clientCapabilities && clientCapabilities.session;
  return !!(sessionCaps && sessionCaps.rewind && typeof sessionCaps.rewind === 'object');
}

// ZCode fork target behind a cursor: ZCode forks at a message inclusively, so
// forking at the turn's assistant message keeps that turn and everything
// before it.
function forkTargetForCursor(cursor) {
  return { kind: 'message', messageId: cursor.assistantMessageId };
}

// Session state for a ZCode fork. The fork response carries a snapshot, but
// fall back to the source's catalog when it is thin so config options and
// modes survive.
function metaForFork(forked, source) {
  let meta = {};
  try {
    meta = extractSnapshotMeta(forked && forked.snapshot ? forked.snapshot : {});
  } catch {
    meta = {};
  }
  return {
    acpMode: meta.acpMode || source.acpMode,
    thoughtLevel: meta.thoughtLevel || source.thoughtLevel,
    thoughtLevels: Array.isArray(meta.thoughtLevels) && meta.thoughtLevels.length > 0 ? meta.thoughtLevels : source.thoughtLevels,
    models: Array.isArray(meta.models) && meta.models.length > 0 ? meta.models : source.models,
    modelValue: meta.modelValue || source.modelValue,
  };
}

async function openForkedSession(source, forked, { cwd, systemPromptText }) {
  const forkedId = forked && forked.forkedSessionId;
  if (!forkedId) throw new Error('ZCode session/fork returned no forkedSessionId');
  if (sessions.has(forkedId)) {
    throw new AcpError(-32603, `ZCode returned a fork session id that is already open: ${forkedId}`);
  }
  const state = createSessionState(metaForFork(forked, source), { cwd, systemPromptText });
  sessions.set(forkedId, state);
  await zcode.request('session/subscribe', {
    sessionId: forkedId,
    deliveryKind: 'desktop-continuous',
    includeSnapshot: false,
  });
  zcode.onEvent(forkedId, (event) => handleZCodeEvent(forkedId, event));
  return { forkedId, state };
}

function announceTurnCursor(sessionId, session, userMessageId, assistantMessageId) {
  session.cursorSeq += 1;
  const cursor = {
    cursorId: `cur-${session.cursorSeq}`,
    anchor: { type: 'agent_message', messageId: assistantMessageId, position: 'after' },
    userMessageId: userMessageId || null,
    assistantMessageId,
  };
  session.cursors.push(cursor);
  if (clientWantsCursors()) {
    acpUpdate(sessionId, {
      sessionUpdate: 'cursor_update',
      cursorId: cursor.cursorId,
      anchor: cursor.anchor,
      capabilities: { fork: {}, rewind: {} },
    });
  }
}

function payloadInputId(payload) {
  return payload && typeof payload.inputId === 'string' && payload.inputId ? payload.inputId : '';
}

function isStaleTerminalEvent(session, eventTurnId, payload) {
  if (isStaleTurnId(session, eventTurnId)) return true;
  const inputId = payloadInputId(payload);
  return !!(inputId && session.staleInputIds && session.staleInputIds.has(inputId));
}

const PROMPT_BUSY_RETRY_DELAYS_MS = [50, 100, 150, 250, 400, 600, 800, 1000];

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Real ZCode session/stop aborts asynchronously: the stop handler awaits goal
// pausing before aborting, and the active turn's AbortController is cleared
// only in its finally block after session/stop returns. A prompt sent right
// after session/cancel can therefore briefly get -32010 ("A prompt is already
// running for this session"). Retry briefly with the same content/inputId
// while the cancelled turn unwinds (bounded ~3.35s), then pass the error on.
async function sendPromptWithBusyRetry(sessionId, session, pendingEntry, content, inputId) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await zcode.request('session/send', { sessionId, content, inputId });
    } catch (err) {
      const busy = err instanceof ZCodeRequestError && err.zcodeCode === -32010;
      const cancelled = sessions.get(sessionId) !== session || session.pending !== pendingEntry;
      const recentlyCancelled = typeof session.lastCancelAt === 'number' && session.lastCancelAt > 0
        && Date.now() - session.lastCancelAt < 30000;
      if (!busy || cancelled || !recentlyCancelled || attempt >= PROMPT_BUSY_RETRY_DELAYS_MS.length) throw err;
      log('session/send busy (-32010) while cancelled turn unwinds; retry in', PROMPT_BUSY_RETRY_DELAYS_MS[attempt], 'ms');
      await sleepMs(PROMPT_BUSY_RETRY_DELAYS_MS[attempt]);
      if (sessions.get(sessionId) !== session || session.pending !== pendingEntry) throw err;
    }
  }
}

function handleZCodeEvent(sessionId, event) {
  const session = sessions.get(sessionId);
  if (!session) return;
  const type = event.type;
  const payload = event.payload || {};
  const eventTurnId = typeof event.turnId === 'string' && event.turnId ? event.turnId : '';

  // Drop every event belonging to a cancelled/stale turn so its late
  // streaming chunks / tool updates cannot leak into the next prompt turn.
  if (eventTurnId && isStaleTurnId(session, eventTurnId)) {
    return;
  }

  if (type === 'turn.started') {
    const inputId = payloadInputId(payload);
    if (inputId && session.staleInputIds.has(inputId)) {
      if (eventTurnId) rememberStaleId(session.staleTurnIds, eventTurnId);
      return;
    }
    const pending = session.pending;
    if (pending) {
      if (!pending.inputId || !inputId || inputId === pending.inputId) {
        pending.turnId = eventTurnId || pending.turnId || null;
        if (eventTurnId) session.currentTurnId = eventTurnId;
      } else if (eventTurnId) {
        // A different input's turn while we are waiting for ours: stale/foreign.
        rememberStaleId(session.staleTurnIds, eventTurnId);
        return;
      }
    } else if (eventTurnId) {
      session.currentTurnId = eventTurnId;
    }
    // Anchor data for this turn's cursor, announced on turn.completed.
    session.turnUserMessageId = typeof payload.messageId === 'string' && payload.messageId ? payload.messageId : null;
    session.turnAssistantMessageId = null;
    return;
  }

  if (type === 'session.titleUpdated') {
    const title = typeof payload.title === 'string' ? payload.title : null;
    if (title !== null && title !== session.title) {
      session.title = title;
      acpUpdate(sessionId, {
        sessionUpdate: 'session_info_update',
        title,
        ...(typeof session.status === 'string' && session.status ? { _meta: { zcode: { status: session.status } } } : {}),
      });
    }
    return;
  }

  if (type === 'session.updated') {
    // Free-form "something about the session changed" signal. A
    // SessionModeChanged event carries {mode, planEnabled, previousMode,
    // previousPlanEnabled}: apply the mode/plan flag first (snapshots alone
    // cannot represent plan), then refresh the snapshot-derived state.
    applySessionUpdatedMode(sessionId, session, payload);
    scheduleSessionRefresh(sessionId);
    return;
  }

  if (type === 'model.streaming') {
    if (!session.turnAssistantMessageId && typeof payload.assistantMessageId === 'string' && payload.assistantMessageId) {
      session.turnAssistantMessageId = payload.assistantMessageId;
    }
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

    if (payload.kind === 'progress') {
      const outputPreview = payload.outputPreview;
      const previewText = typeof outputPreview === 'string'
        ? outputPreview
        : outputPreview && typeof outputPreview === 'object'
          ? (typeof outputPreview.text === 'string' && outputPreview.text
            ? outputPreview.text
            : (typeof outputPreview.fullText === 'string' && outputPreview.fullText ? outputPreview.fullText : ''))
          : '';
      const preview = previewText
        || [payload.stdoutTail, payload.stderrTail].filter((part) => typeof part === 'string' && part).join('\n');
      acpUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'in_progress',
        ...(preview ? { content: [{ type: 'content', content: { type: 'text', text: preview } }] } : {}),
      });
      return;
    }

    if (payload.kind === 'error') {
      const errorText = formatErrorText(payload.error) || formatErrorText(payload.message) || 'tool failed';
      const rawOutput = payload.error !== undefined ? payload.error : { message: errorText };
      acpUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'failed',
        rawOutput,
        content: [{ type: 'content', content: { type: 'text', text: errorText } }],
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
    if (isStaleTerminalEvent(session, eventTurnId, payload)) return;
    const pending = session.pending;
    const completedInputId = payloadInputId(payload);
    if (pending && pending.inputId && completedInputId && completedInputId !== pending.inputId) {
      return;
    }
    if (!session.streamed && payload.response) {
      acpUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: String(payload.response) },
      });
    }
    session.pending = null;
    if (eventTurnId && session.currentTurnId === eventTurnId) session.currentTurnId = null;
    if (pending) {
      const rt = String(payload.resultType || 'success').toLowerCase();
      const stopReason = rt === 'cancelled' || rt === 'interrupted' || rt === 'aborted'
        ? 'cancelled'
        : 'end_turn';
      pending.resolve({ stopReason });
    }
    // The turn is history now: offer its end as a fork/rewind anchor.
    if (session.turnAssistantMessageId) {
      announceTurnCursor(sessionId, session, session.turnUserMessageId, session.turnAssistantMessageId);
    }
    session.turnUserMessageId = null;
    session.turnAssistantMessageId = null;
    // Refresh snapshot-derived state (usage, plan, title, commands, config)
    // once the turn settles; the fake/empty snapshots emit nothing.
    scheduleSessionRefresh(sessionId);
    return;
  }

  if (type === 'turn.failed') {
    if (isStaleTerminalEvent(session, eventTurnId, payload)) return;
    const pending = session.pending;
    const failedInputId = payloadInputId(payload);
    if (pending && pending.inputId && failedInputId && failedInputId !== pending.inputId) {
      return;
    }
    session.pending = null;
    if (eventTurnId && session.currentTurnId === eventTurnId) session.currentTurnId = null;
    if (pending) {
      let msg = formatErrorText(payload.message) || formatErrorText(payload.error);
      if (!msg) {
        const rest = {};
        for (const [key, value] of Object.entries(payload)) {
          if (key === 'message' || key === 'error') continue;
          if (value === undefined || value === null || value === '') continue;
          rest[key] = value;
        }
        if (Object.keys(rest).length > 0) msg = formatErrorText(rest);
      }
      pending.reject(new Error(msg || 'ZCode turn failed'));
    }
    scheduleSessionRefresh(sessionId);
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
  // Defensive: real ZCode snapshots omit planEnabled (plan arrives through
  // session.updated), but some snapshots/fixtures may carry it explicitly.
  const planFlag = (sessionObj && sessionObj.planEnabled === true)
    || (config && config.planEnabled === true);
  return {
    sessionId: sessionObj && sessionObj.sessionId,
    acpMode: planFlag ? 'plan' : zcodeModeToAcp(mode),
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
// Session lifecycle request validation (additionalDirectories, systemPrompt)
// ---------------------------------------------------------------------------
// ZCode session/create (Ept) and session/resume (Mgn) accept
// additionalDirectories (array of paths, max 256) verbatim. Validate the ACP
// request field before forwarding so bad input gets a clear -32602.
function parseAdditionalDirectories(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new AcpError(-32602, 'additionalDirectories must be an array of absolute paths');
  }
  if (raw.length > ACP_ADDITIONAL_DIRECTORIES_MAX) {
    throw new AcpError(-32602, `additionalDirectories accepts at most ${ACP_ADDITIONAL_DIRECTORIES_MAX} entries`);
  }
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new AcpError(-32602, 'additionalDirectories entries must be non-empty strings');
    }
    if (!path.isAbsolute(entry)) {
      throw new AcpError(-32602, 'additionalDirectories entries must be absolute paths');
    }
    out.push(entry);
  }
  return out;
}

// ZCode session/create + session/resume schemas are strict and have no
// systemPrompt field (sending one yields -32602). zcode-acp advertises
// sessionCapabilities.systemPrompt (append mode only) and emulates it by
// prefixing the first prompt of the session with the provided text; override
// mode and non-text blocks are rejected with -32602.
function parseSystemPrompt(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AcpError(-32602, 'systemPrompt must be an object');
  }
  if (raw.mode !== 'append') {
    throw new AcpError(-32602, `unsupported systemPrompt mode "${String(raw.mode)}": zcode-acp supports "append" only`);
  }
  if (!Array.isArray(raw.content) || raw.content.length === 0) {
    throw new AcpError(-32602, 'systemPrompt.content must be a non-empty array of text content blocks');
  }
  const parts = [];
  for (const block of raw.content) {
    if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
      throw new AcpError(-32602, 'systemPrompt.content accepts only text content blocks');
    }
    parts.push(block.text);
  }
  const text = parts.join('\n').trim();
  if (!text) {
    throw new AcpError(-32602, 'systemPrompt.content is empty after normalization');
  }
  return { mode: 'append', text };
}

// ZCode reads AGENTS.md from the workspace root and from ~/.zcode and
// truncates each file at 100 KB without telling anyone: the tail is simply
// not read. zcode-acp never writes these files (ACP systemPrompt is carried
// in the prompt instead), so this only surfaces the condition in the log for
// a host wondering why ZCode ignored the end of its own instructions file.
// Informational: the file is the user's content, the session still opens.
const ZCODE_INSTRUCTIONS_FILE_MAX_BYTES = 100 * 1024;
function warnOversizedInstructionsFiles(cwd) {
  const candidates = [];
  if (typeof cwd === 'string' && cwd) candidates.push(path.join(cwd, 'AGENTS.md'));
  candidates.push(path.join(os.homedir(), '.zcode', 'AGENTS.md'));
  for (const file of candidates) {
    try {
      const size = fs.statSync(file).size;
      if (size > ZCODE_INSTRUCTIONS_FILE_MAX_BYTES) {
        log(`warning: ${file} is ${size} bytes; ZCode stops reading AGENTS.md at ${ZCODE_INSTRUCTIONS_FILE_MAX_BYTES} bytes, so its tail is not loaded`);
      }
    } catch {
      // absent or unreadable: nothing to warn about
    }
  }
}

function createSessionState(meta, extra = {}) {
  const acpMode = meta.acpMode || 'default';
  return {
    acpMode,
    // ZCode represents plan as base-mode + planEnabled flag; snapshots do not
    // carry the flag (only session.updated events do), so track it explicitly.
    planEnabled: acpMode === 'plan',
    thoughtLevel: meta.thoughtLevel,
    thoughtLevels: Array.isArray(meta.thoughtLevels) ? meta.thoughtLevels : [],
    models: Array.isArray(meta.models) ? meta.models : [],
    modelValue: meta.modelValue,
    pending: null,
    streamed: false,
    announcedTools: new Set(),
    // Turn/input generation tracking (bounded): terminal and streaming events
    // for cancelled/stale turns are ignored instead of settling a new prompt.
    staleTurnIds: new Set(),
    staleInputIds: new Set(),
    currentTurnId: null,
    lastCancelAt: 0,
    // Workspace directory the session was opened with (null when resumed
    // without cwd); zcode/generateText falls back to it.
    cwd: typeof extra.cwd === 'string' && extra.cwd ? extra.cwd : null,
    // ACP cursors (unstable fork/rewind anchors), oldest first; and the ids
    // of the turn in flight, used to anchor that turn's cursor when it ends.
    cursors: [],
    cursorSeq: 0,
    turnUserMessageId: null,
    turnAssistantMessageId: null,
    systemPromptText: extra.systemPromptText || null,
    systemPromptApplied: false,
    // Snapshot-derived state (used for de-duplicated session/update pushes).
    title: null,
    updatedAt: null,
    status: null,
    lastCommandsKey: null,
    lastPlanKey: null,
    lastUsageKey: null,
    refreshTimer: null,
    refreshing: false,
    refreshPending: false,
  };
}

// ---------------------------------------------------------------------------
// Snapshot -> ACP session/update follow-ups
// ---------------------------------------------------------------------------
function configStateKey(session) {
  return JSON.stringify({
    acpMode: session.acpMode || 'default',
    thoughtLevel: session.thoughtLevel ?? null,
    thoughtLevels: Array.isArray(session.thoughtLevels) ? session.thoughtLevels : [],
    modelValue: session.modelValue ?? null,
    models: (Array.isArray(session.models) ? session.models : []).map((m) => [m.value, m.name, m.group || '', m.reasoningLevel || '']),
  });
}

// Pushes current_mode_update (when the mode changed or forced) and
// config_option_update. By default only when the session config state differs
// from `prevKey` (snapshot refresh); setters pass { force: true } so clients
// always receive a synced configOptions set after set_config_option/set_mode.
function pushConfigUpdates(sessionId, session, prevKey, prevMode, opts = {}) {
  const nextKey = configStateKey(session);
  const modeChanged = session.acpMode !== prevMode;
  if (!opts.force && nextKey === prevKey) return false;
  if (modeChanged || opts.forceModeUpdate) {
    acpUpdate(sessionId, {
      sessionUpdate: 'current_mode_update',
      currentModeId: session.acpMode,
    });
  }
  acpUpdate(sessionId, {
    sessionUpdate: 'config_option_update',
    configOptions: buildConfigOptions(session),
  });
  return true;
}

// Extracts only the fields actually present in a snapshot (unlike
// extractSnapshotMeta, which fills defaults for brand-new sessions). Used for
// refreshes so partial snapshots (e.g. session/read test fixtures) never wipe
// known session state.
function extractSnapshotConfigPatch(snapshot) {
  const patch = {};
  if (!snapshot || typeof snapshot !== 'object') return patch;
  const sessionObj = snapshot.session && typeof snapshot.session === 'object' ? snapshot.session : {};
  const config = snapshot.config && typeof snapshot.config === 'object' ? snapshot.config : {};
  const settings = snapshot.settings && typeof snapshot.settings === 'object' ? snapshot.settings : {};
  const settingsThought = settings.thoughtLevel && typeof settings.thoughtLevel === 'object'
    ? settings.thoughtLevel
    : {};
  const planFlag = (typeof sessionObj.planEnabled === 'boolean')
    ? sessionObj.planEnabled
    : ((typeof config.planEnabled === 'boolean') ? config.planEnabled : null);
  const mode = (typeof sessionObj.mode === 'string' && sessionObj.mode)
    || (typeof config.mode === 'string' && config.mode)
    || null;
  if (planFlag === true) patch.acpMode = 'plan';
  else if (mode) {
    const mapped = zcodeModeToAcp(mode);
    patch.acpMode = mapped === 'plan' ? 'plan' : mapped;
  }
  let levels = null;
  if (Array.isArray(config.thoughtLevels) && config.thoughtLevels.length > 0) {
    levels = config.thoughtLevels.filter((v) => typeof v === 'string');
  } else if (Array.isArray(settingsThought.available) && settingsThought.available.length > 0) {
    levels = settingsThought.available
      .map((e) => (e && typeof e.value === 'string' ? e.value : null))
      .filter(Boolean);
  }
  if (Array.isArray(levels) && levels.length > 0) patch.thoughtLevels = levels;
  const thoughtLevel = (typeof config.thoughtLevel === 'string' && config.thoughtLevel)
    || (typeof sessionObj.thoughtLevel === 'string' && sessionObj.thoughtLevel)
    || (typeof settingsThought.current === 'string' && settingsThought.current)
    || null;
  if (thoughtLevel) patch.thoughtLevel = thoughtLevel;
  const models = extractAvailableModels(snapshot);
  if (models.length > 0) patch.models = models;
  const current = modelSettingsCurrent(settings);
  if (current) patch.modelValue = current;
  return patch;
}

function applySnapshotConfigPatch(session, snapshot, opts = {}) {
  const patch = extractSnapshotConfigPatch(snapshot);
  if (patch.acpMode) {
    if (patch.acpMode === 'plan') {
      session.planEnabled = true;
      session.acpMode = 'plan';
    } else if (!session.planEnabled) {
      // ZCode snapshots report only the base mode for plan (mode=build while
      // planEnabled=true, reported via session.updated). Never let a stale
      // snapshot downgrade an active plan mode back to the base mode.
      session.acpMode = patch.acpMode;
    }
  }
  if (patch.thoughtLevels) session.thoughtLevels = patch.thoughtLevels;
  if (patch.thoughtLevel) session.thoughtLevel = patch.thoughtLevel;
  if (patch.models) {
    const currentCount = Array.isArray(session.models) ? session.models.length : 0;
    if (opts.replaceModels || patch.models.length > 1 || currentCount === 0) {
      session.models = patch.models;
    }
  }
  if (patch.modelValue) session.modelValue = patch.modelValue;
}

// ZCode's session snapshots do not expose the `planEnabled` flag: plan mode is
// persisted/executed as base mode + planEnabled=true, and ZCode emits a
// SessionModeChanged event (mapped to session.updated) whose payload carries
// {mode, planEnabled, previousMode, previousPlanEnabled, source}. Real
// snapshots keep session.mode at e.g. "build" even while plan is active, so
// the event payload is the authoritative plan signal.
function resolveAcpModeFromSessionUpdated(payload, currentAcpMode) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const hasPlanFlag = typeof payload.planEnabled === 'boolean';
  const modeRaw = typeof payload.mode === 'string' && payload.mode.trim() !== '' ? payload.mode.trim() : '';
  // session.updated is a free-record catch-all for many ZCode events (some
  // carry input-intent `mode`/`planEnabled` fields). A SessionModeChanged
  // payload always has previousMode/previousPlanEnabled and only these keys,
  // so require that shape before treating it as a session mode change.
  const modeEventKeys = ['mode', 'planEnabled', 'previousMode', 'previousPlanEnabled', 'source', 'toolCallId', 'permissionGrant'];
  const onlyModeEventKeys = Object.keys(payload).every((key) => modeEventKeys.includes(key));
  const isModeEvent = payload.previousMode !== undefined
    || payload.previousPlanEnabled !== undefined
    || (onlyModeEventKeys && (hasPlanFlag || modeRaw === 'plan' || (modeRaw !== '' && payload.source !== undefined)));
  if (!isModeEvent) return null;
  if (payload.planEnabled === true) return 'plan';
  if (modeRaw) {
    const mapped = zcodeModeToAcp(modeRaw);
    return mapped === 'plan' ? 'plan' : mapped;
  }
  if (payload.planEnabled === false && currentAcpMode === 'plan') return 'default';
  return null;
}

function applySessionUpdatedMode(sessionId, session, payload) {
  const next = resolveAcpModeFromSessionUpdated(payload, session.acpMode);
  if (next === null) return false;
  const nextPlanEnabled = next === 'plan';
  if (next === session.acpMode) {
    session.planEnabled = nextPlanEnabled;
    return false;
  }
  const prevKey = configStateKey(session);
  const prevMode = session.acpMode;
  session.acpMode = next;
  session.planEnabled = nextPlanEnabled;
  pushConfigUpdates(sessionId, session, prevKey, prevMode);
  return true;
}

function normalizeAvailableCommands(list) {
  const out = [];
  const seen = new Set();
  for (const cmd of list) {
    if (!cmd || typeof cmd !== 'object') continue;
    const name = typeof cmd.name === 'string' ? cmd.name.trim() : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const entry = {
      name,
      description: typeof cmd.description === 'string' ? cmd.description : '',
    };
    if (typeof cmd.inputHint === 'string' && cmd.inputHint.trim() !== '') {
      entry.input = { hint: cmd.inputHint };
    }
    out.push(entry);
  }
  return out;
}

function normalizePlanEntries(snapshot) {
  const entries = [];
  const seen = new Set();
  const pushTodo = (todo) => {
    if (!todo || typeof todo !== 'object') return;
    const content = typeof todo.content === 'string'
      ? todo.content
      : (typeof todo.title === 'string' ? todo.title : '');
    if (!content) return;
    const statusRaw = String(todo.status || '').toLowerCase();
    const status = statusRaw === 'in_progress' || statusRaw === 'in-progress' || statusRaw === 'running'
      ? 'in_progress'
      : (statusRaw === 'completed' || statusRaw === 'done' ? 'completed' : 'pending');
    const priorityRaw = String(todo.priority || '').toLowerCase();
    const priority = priorityRaw === 'high' || priorityRaw === 'low' ? priorityRaw : 'medium';
    const key = `${content}\u0000${status}\u0000${priority}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ content, priority, status });
  };
  if (Array.isArray(snapshot.todos) && snapshot.todos.length > 0) {
    snapshot.todos.forEach(pushTodo);
  } else if (Array.isArray(snapshot.todoGroups)) {
    for (const group of snapshot.todoGroups) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.todos)) continue;
      group.todos.forEach(pushTodo);
    }
  }
  return entries;
}

function extractUsageUpdate(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const runtime = snapshot.runtime && typeof snapshot.runtime === 'object' ? snapshot.runtime : {};
  const projection = snapshot.projection && typeof snapshot.projection === 'object' ? snapshot.projection : {};
  const contextUsage = runtime.contextUsage && typeof runtime.contextUsage === 'object'
    ? runtime.contextUsage
    : null;
  let used = null;
  let size = null;
  let cost = null;
  if (contextUsage && Number.isFinite(contextUsage.used) && Number.isFinite(contextUsage.size)) {
    used = contextUsage.used;
    size = contextUsage.size;
    const c = contextUsage.cost;
    if (c && typeof c === 'object' && Number.isFinite(c.amount) && typeof c.currency === 'string' && c.currency) {
      cost = { amount: c.amount, currency: c.currency };
    }
  }
  if (used === null && Number.isFinite(projection.contextUsed) && Number.isFinite(projection.contextWindow)) {
    used = projection.contextUsed;
    size = projection.contextWindow;
  }
  if (used === null || size === null || used < 0 || size < 0) return null;
  const update = { used: Math.round(used), size: Math.round(size) };
  if (cost) update.cost = cost;
  return update;
}

function extractSnapshotExtra(snapshot) {
  const out = {
    title: null,
    updatedAt: null,
    status: null,
    slashCommands: null,
    planAvailable: false,
    planEntries: [],
    usage: null,
  };
  if (!snapshot || typeof snapshot !== 'object') return out;
  const sessionObj = snapshot.session && typeof snapshot.session === 'object' ? snapshot.session : {};
  const projection = snapshot.projection && typeof snapshot.projection === 'object' ? snapshot.projection : {};
  if (typeof sessionObj.title === 'string') out.title = sessionObj.title;
  const updatedAt = toAcpUpdatedAt(sessionObj.updatedAt);
  if (updatedAt !== null) out.updatedAt = updatedAt;
  const status = (typeof sessionObj.status === 'string' && sessionObj.status)
    || (typeof projection.status === 'string' && projection.status)
    || null;
  if (status) out.status = status;
  if (Array.isArray(snapshot.slashCommands)) out.slashCommands = snapshot.slashCommands;
  if (Array.isArray(snapshot.todos) || Array.isArray(snapshot.todoGroups)) {
    out.planAvailable = true;
    out.planEntries = normalizePlanEntries(snapshot);
  }
  out.usage = extractUsageUpdate(snapshot);
  return out;
}

function applySnapshotExtras(sessionId, session, snapshot) {
  const extra = extractSnapshotExtra(snapshot);
  const prevTitle = session.title;
  const prevUpdatedAt = session.updatedAt;
  const prevStatus = session.status;
  if (extra.title !== null) session.title = extra.title;
  if (extra.updatedAt !== null) session.updatedAt = extra.updatedAt;
  if (extra.status !== null) session.status = extra.status;
  const infoUpdate = {};
  if (extra.title !== null && session.title !== prevTitle) infoUpdate.title = session.title;
  if (extra.updatedAt !== null && session.updatedAt !== prevUpdatedAt) infoUpdate.updatedAt = session.updatedAt;
  const statusChanged = extra.status !== null && session.status !== prevStatus;
  if (Object.keys(infoUpdate).length > 0 || statusChanged) {
    acpUpdate(sessionId, {
      sessionUpdate: 'session_info_update',
      ...infoUpdate,
      ...(typeof session.status === 'string' && session.status ? { _meta: { zcode: { status: session.status } } } : {}),
    });
  }

  if (extra.slashCommands !== null) {
    const commands = normalizeAvailableCommands(extra.slashCommands);
    const key = JSON.stringify(commands);
    if (key !== session.lastCommandsKey) {
      const had = session.lastCommandsKey !== null && session.lastCommandsKey !== undefined && session.lastCommandsKey !== '[]';
      session.lastCommandsKey = key;
      if (commands.length > 0 || had) {
        acpUpdate(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: commands });
      }
    }
  }

  if (extra.planAvailable) {
    const entries = extra.planEntries;
    const key = JSON.stringify(entries);
    if (key !== session.lastPlanKey) {
      const had = session.lastPlanKey !== null && session.lastPlanKey !== undefined && session.lastPlanKey !== '[]';
      session.lastPlanKey = key;
      if (entries.length > 0 || had) {
        acpUpdate(sessionId, { sessionUpdate: 'plan', entries });
      }
    }
  }

  if (extra.usage) {
    const u = extra.usage;
    const key = `${u.used}:${u.size}:${u.cost ? `${u.cost.amount}:${u.cost.currency}` : ''}`;
    if (key !== session.lastUsageKey) {
      session.lastUsageKey = key;
      acpUpdate(sessionId, { sessionUpdate: 'usage_update', ...u });
    }
  }
}

function applySnapshotState(sessionId, session, snapshot, opts = {}) {
  if (!snapshot || typeof snapshot !== 'object') return;
  const prevKey = configStateKey(session);
  const prevMode = session.acpMode;
  applySnapshotConfigPatch(session, snapshot, opts);
  pushConfigUpdates(sessionId, session, prevKey, prevMode);
  applySnapshotExtras(sessionId, session, snapshot);
}

// ---------------------------------------------------------------------------
// Debounced snapshot refresh (state.updated / session.updated / turn end)
// ---------------------------------------------------------------------------
const SESSION_REFRESH_DEBOUNCE_MS = 80;

function handleZCodeStateUpdated(params) {
  const sessionId = params && typeof params.sessionId === 'string' ? params.sessionId : '';
  if (!sessionId || !sessions.has(sessionId)) return;
  scheduleSessionRefresh(sessionId);
}

function scheduleSessionRefresh(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (session.refreshTimer) return;
  session.refreshTimer = setTimeout(() => {
    session.refreshTimer = null;
    refreshSessionState(sessionId).catch((err) => {
      log('session refresh failed:', sessionId, err && err.message ? err.message : String(err));
    });
  }, SESSION_REFRESH_DEBOUNCE_MS);
  if (typeof session.refreshTimer.unref === 'function') session.refreshTimer.unref();
}

async function refreshSessionState(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (!zcode || zcode.exited) return;
  if (session.refreshing) {
    session.refreshPending = true;
    return;
  }
  session.refreshing = true;
  try {
    // contentProfile: 'index' trims message bodies; only snapshot metadata is
    // consumed here, message content never reaches the log.
    const snapshot = await zcode.request('session/read', { sessionId, contentProfile: 'index' });
    // Ignore the result if the session state was replaced while in flight.
    if (sessions.get(sessionId) !== session) return;
    applySnapshotState(sessionId, session, snapshot);
  } finally {
    if (sessions.get(sessionId) === session) {
      session.refreshing = false;
      if (session.refreshPending) {
        session.refreshPending = false;
        scheduleSessionRefresh(sessionId);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// ZCode session history -> ACP session/update replay
// ---------------------------------------------------------------------------
// ZCode snapshots store history as { info, parts } messages. Only visible
// conversation messages are replayed; runtime-injected hidden messages and
// reasoning/step/file/timeline/compaction parts are skipped. Tool calls live in
// assistant response parts (type:"tool") with call and result in `state`.
const REPLAYABLE_KINDS = new Set(['user_prompt', 'assistant_response']);

function isHiddenHistoryMessage(info) {
  if (!info || typeof info !== 'object') return false;
  const semantics = info.semantics && typeof info.semantics === 'object' ? info.semantics : null;
  if (semantics) {
    if (semantics.uiVisibility === 'hidden' || semantics.transcriptVisibility === 'hidden') return true;
    if (typeof semantics.kind === 'string' && semantics.kind && !REPLAYABLE_KINDS.has(semantics.kind)) {
      return true;
    }
  }
  if (info.visibility === 'model-only' || info.visibility === 'hidden') return true;
  if (info.synthetic === true) return true;
  return false;
}

function replayToolPart(sessionId, part) {
  const callId = typeof part.callId === 'string' && part.callId ? part.callId : null;
  if (!callId) return false;
  const state = part.state && typeof part.state === 'object' ? part.state : {};
  const toolName = typeof part.tool === 'string' && part.tool ? part.tool : 'tool';
  const title = typeof state.title === 'string' && state.title ? state.title : toolName;
  const status = String(state.status || '').toLowerCase();
  const hasError = state.error !== undefined && state.error !== null && state.error !== '';
  const failed = status === 'error' || status === 'failed' || (hasError && status !== 'completed');
  const rawInput = state.input;

  acpUpdate(sessionId, {
    sessionUpdate: 'tool_call',
    toolCallId: callId,
    title,
    name: toolName,
    kind: inferToolKind(toolName),
    status: 'pending',
    ...(rawInput !== undefined ? { rawInput } : {}),
  });

  const outputText = formatToolOutputText(state.output)
    || (hasError ? formatToolOutputText(state.error) : '');
  const rawOutput = state.output !== undefined
    ? state.output
    : (hasError ? { error: state.error } : undefined);
  const finalStatus = failed ? 'failed' : (status === 'completed' ? 'completed' : 'in_progress');
  acpUpdate(sessionId, {
    sessionUpdate: 'tool_call_update',
    toolCallId: callId,
    status: finalStatus,
    ...(rawOutput !== undefined ? { rawOutput } : {}),
    ...(outputText ? { content: [{ type: 'content', content: { type: 'text', text: outputText } }] } : {}),
  });
  return true;
}

function replayHistoryMessages(sessionId, messages) {
  const stats = { messages: messages.length, userChunks: 0, assistantChunks: 0, toolCalls: 0 };
  // Turn boundaries in the replayed history become cursors too, so a loaded
  // session can be forked/rewound to any of its earlier turns.
  let lastUserMessageId = null;
  let lastAssistantMessageId = null;
  const flushTurn = () => {
    if (lastAssistantMessageId) {
      announceTurnCursor(sessionId, sessions.get(sessionId) || { cursors: [], cursorSeq: 0 }, lastUserMessageId, lastAssistantMessageId);
    }
    lastUserMessageId = null;
    lastAssistantMessageId = null;
  };
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const info = message.info && typeof message.info === 'object' ? message.info : {};
    if (isHiddenHistoryMessage(info)) continue;
    const parts = Array.isArray(message.parts) ? message.parts : [];
    const role = info.role;
    let messageId = typeof info.messageId === 'string' && info.messageId ? info.messageId : undefined;
    if (!messageId) {
      const withId = parts.find((p) => p && typeof p.messageId === 'string' && p.messageId);
      if (withId) messageId = withId.messageId;
    }
    if (role === 'user' && messageId) {
      flushTurn();
      lastUserMessageId = messageId;
    } else if (role === 'assistant' && messageId) {
      lastAssistantMessageId = messageId;
    }
    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      if (role === 'user') {
        if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
          acpUpdate(sessionId, {
            sessionUpdate: 'user_message_chunk',
            ...(messageId ? { messageId } : {}),
            content: { type: 'text', text: part.text },
          });
          stats.userChunks++;
        }
      } else if (role === 'assistant') {
        if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
          acpUpdate(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            ...(messageId ? { messageId } : {}),
            content: { type: 'text', text: part.text },
          });
          stats.assistantChunks++;
        } else if (part.type === 'tool' && replayToolPart(sessionId, part)) {
          stats.toolCalls++;
        }
      }
    }
  }
  flushTurn();
  return stats;
}

// Replays snapshot messages read from ZCode before the ACP response is
// returned (always for session/load; only opt-in for session/resume). Only
// counts are logged; message bodies never reach the log.
async function replaySessionHistory(sessionId) {
  try {
    const snapshot = await zcode.request('session/read', { sessionId });
    // The read snapshot carries the complete session state (title, commands,
    // plan, usage, config) as well as messages: sync it before replaying so
    // session_info_update / available_commands_update / plan / usage_update
    // precede the history chunks (deduplicated against the resume snapshot).
    const current = sessions.get(sessionId);
    if (current) applySnapshotState(sessionId, current, snapshot);
    const messages = snapshot && Array.isArray(snapshot.messages) ? snapshot.messages : [];
    if (messages.length === 0) return;
    const stats = replayHistoryMessages(sessionId, messages);
    log('session history replayed:', sessionId, JSON.stringify(stats));
  } catch (err) {
    log('session history replay failed:', sessionId, err && err.message ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Extension method zcode/listSessions helpers
// ---------------------------------------------------------------------------
const SESSION_SUMMARY_FIELDS = ['sessionId', 'title', 'status', 'mode', 'sessionKind', 'createdAt', 'updatedAt'];
// Workspace shape used by ZCode's strict schemas (`al` / list item `Dut`):
// workspacePath (required), workspaceKey (required), workspaceIdentity?,
// remoteSessionId?.
const WORKSPACE_SUMMARY_FIELDS = ['workspacePath', 'workspaceIdentity', 'remoteSessionId', 'workspaceKey'];
const SESSION_LIST_MAX_SESSION_IDS = 64;

function pickSessionSummary(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const summary = {};
  for (const field of SESSION_SUMMARY_FIELDS) {
    if (item[field] !== undefined) summary[field] = item[field];
  }
  if (item.workspace && typeof item.workspace === 'object' && !Array.isArray(item.workspace)) {
    const workspace = {};
    for (const field of WORKSPACE_SUMMARY_FIELDS) {
      if (item.workspace[field] !== undefined) workspace[field] = item.workspace[field];
    }
    if (Object.keys(workspace).length > 0) summary.workspace = workspace;
  }
  return summary;
}

// Builds the whitelist params for ZCode session/list (strict schema `Ngn`:
// { workspace?, sessionIds? (1..64), limit? }). Unknown fields are dropped.
// workspace follows ZCode's strict `al` schema: workspacePath is required;
// workspaceKey defaults to workspaceIdentity || workspacePath like ZCode's own
// cG() helper, so callers that only pass workspacePath do not hit -32602.
function buildSessionListParams(params) {
  const out = {};
  const workspace = params && params.workspace;
  if (workspace !== undefined && workspace !== null) {
    if (typeof workspace !== 'object' || Array.isArray(workspace)) {
      throw new Error('workspace must be an object');
    }
    const picked = {};
    for (const field of WORKSPACE_SUMMARY_FIELDS) {
      if (typeof workspace[field] === 'string' && workspace[field]) picked[field] = workspace[field];
    }
    if (!picked.workspacePath) {
      throw new Error('workspace.workspacePath is required when workspace is provided');
    }
    if (!picked.workspaceKey) {
      picked.workspaceKey = picked.workspaceIdentity || picked.workspacePath;
    }
    out.workspace = picked;
  }
  const sessionIds = params && params.sessionIds;
  if (Array.isArray(sessionIds)) {
    const pickedIds = sessionIds
      .filter((id) => typeof id === 'string' && id !== '')
      .slice(0, SESSION_LIST_MAX_SESSION_IDS);
    if (pickedIds.length > 0) out.sessionIds = pickedIds;
  }
  const limit = params && params.limit;
  if (typeof limit === 'number' && Number.isInteger(limit) && limit > 0) {
    out.limit = limit;
  }
  return out;
}

// Standard ACP session/list: maps ZCode session/list results (already filtered
// through the pickSessionSummary whitelist) to ACP SessionInfo objects
// ({sessionId, cwd, title?, updatedAt?}). ZCode sessions always carry a
// workspace; entries without a workspace path cannot satisfy ACP's required
// absolute `cwd` and are skipped (count logged, never fabricated).
async function listStandardSessions(request) {
  let listParams = {};
  if (request.cwd !== undefined && request.cwd !== null) {
    if (typeof request.cwd !== 'string' || request.cwd.trim() === '') {
      throw new AcpError(-32602, 'cwd must be a non-empty string');
    }
    listParams = { workspace: { workspacePath: request.cwd, workspaceKey: request.cwd } };
  }
  const result = await zcode.request('session/list', listParams);
  const raw = result && Array.isArray(result.sessions) ? result.sessions : [];
  const out = [];
  let skipped = 0;
  for (const item of raw) {
    const summary = pickSessionSummary(item);
    if (!summary || typeof summary.sessionId !== 'string' || summary.sessionId === '') {
      skipped++;
      continue;
    }
    const workspace = summary.workspace && typeof summary.workspace === 'object' ? summary.workspace : {};
    const cwd = typeof workspace.workspacePath === 'string' ? workspace.workspacePath.trim() : '';
    if (!cwd) {
      skipped++;
      continue;
    }
    const info = { sessionId: summary.sessionId, cwd };
    if (typeof summary.title === 'string') info.title = summary.title;
    const updatedAt = toAcpUpdatedAt(summary.updatedAt);
    if (updatedAt !== null) info.updatedAt = updatedAt;
    out.push(info);
  }
  if (skipped > 0) log('session/list skipped entries without sessionId or workspace path:', skipped);
  return out;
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
// ZCode native extension methods (zcode/<camelCase>)
// ---------------------------------------------------------------------------
// Declared in initialize _meta.zcode.extensions and documented in README.
// Every method follows the matching ZCode strict schema field-for-field:
// - unknown/missing/mistyped params are rejected with -32602 before any ZCode
//   request is sent (so ZCode's .strict() schemas never see unknown fields);
// - params are never logged and validation errors never echo values (MCP
//   url/headers/env/oauth secrets, MCP instance token, provider configs);
// - results are rebuilt from a field whitelist (drop everything else);
// - ZCode errors are passed through unchanged (see sendExtensionError).
const ZCODE_EXTENSION_DECLARATIONS = {
  'zcode/listSessions': { available: true, zcodeMethod: 'session/list' },
  'zcode/forkSession': { available: true, zcodeMethod: 'session/fork' },
  'zcode/compactSession': { available: true, zcodeMethod: 'session/compact' },
  // Session-free single model call: costs tokens like any turn, creates no
  // session, and is never invoked by zcode-acp on its own.
  'zcode/generateText': { available: true, zcodeMethod: 'workspace/generateText' },
  'zcode/sessionMessages': { available: true, zcodeMethod: 'session/messages' },
  'zcode/sessionEvents': { available: true, zcodeMethod: 'session/events' },
  'zcode/sessionUsage': { available: true, zcodeMethod: 'session/usage' },
  'zcode/usageStats': { available: true, zcodeMethod: 'usage/stats' },
  'zcode/sessionSubagents': { available: true, zcodeMethod: 'session/subagents' },
  'zcode/sessionGoal': { available: true, zcodeMethod: 'session/goal' },
  'zcode/sessionTodos': {
    available: true,
    derivedFrom: 'session/read',
    note: 'ZCode Protocol has no todo/checklist method; todos/todoGroups are read from the session snapshot',
  },
  'zcode/cancelBackgroundTask': { available: true, zcodeMethod: 'session/cancelBackgroundTask' },
  'zcode/mcpList': { available: true, zcodeMethod: 'mcp/list' },
  'zcode/mcpReadResource': { available: true, zcodeMethod: 'mcp/readResource' },
  'zcode/mcpTrust': { available: true, zcodeMethod: 'workspace/mcp/trust' },
  'zcode/providerRefreshRegistry': { available: true, zcodeMethod: 'provider/refreshRegistry' },
  'zcode/providerTestModelConnectivity': { available: true, zcodeMethod: 'provider/testModelConnectivity' },
  'zcode/providerUpdateAccountConfig': { available: true, zcodeMethod: 'provider/updateAccountConfig' },
};

// Native ZCode methods confirmed absent from the app-server protocol (probed
// on ZCode 0.18.4 and 0.21.1; runtime/capabilities reports feature flags,
// not a method list, so this stays a hand-kept record): they are not
// implemented and clients get an explicit error rather than a fabricated
// success. session/rewind is not listed: it is implemented on top of
// session/fork.
const ZCODE_EXTENSION_UNAVAILABLE = {
  'todo/*': 'ZCode Protocol has no todo/checklist method; use zcode/sessionTodos (derived from the session/read snapshot)',
  'session/setTitle': 'ZCode Protocol has no session rename method',
  'session/delete': 'ZCode Protocol has no session delete method',
  'session/archive': 'ZCode Protocol has no session archive method',
};

// zcode/listSessions keeps its own legacy handler (unknown fields ignored).
const ZCODE_EXTENSION_METHODS = new Set(
  Object.keys(ZCODE_EXTENSION_DECLARATIONS).filter((name) => name !== 'zcode/listSessions'),
);

const SUBAGENT_ITEM_FIELDS = [
  'childSessionId', 'agentId', 'toolCallId', 'subagentType', 'title', 'summary', 'startedAt', 'endedAt', 'status',
];
const BACKGROUND_TASK_FIELDS = [
  'taskId', 'toolCallId', 'toolName', 'taskKind', 'blocked', 'blockedReason', 'cancellable', 'cancelRequestedAt',
  'command', 'description', 'status', 'pid', 'startedAt', 'completedAt', 'outputPath',
  'stderrPersistedOutputPath', 'stdoutPersistedOutputPath', 'outputBytes', 'outputTruncated', 'outputTail',
  'stderrBytes', 'stderrTail', 'stdoutBytes', 'stdoutTail', 'terminalId',
];
const EVENT_FIELDS = ['eventId', 'sessionId', 'turnId', 'seq', 'traceId', 'timestamp', 'deliveryKind', 'type', 'payload'];
const SESSION_USAGE_FIELDS = [
  'sessionId', 'totalTokens', 'inputTokens', 'outputTokens', 'reasoningTokens', 'cacheCreationTokens',
  'cacheReadTokens', 'modelRequestCount', 'modelErrorCount', 'inputBaselineBySource',
];
const USAGE_STATS_FIELDS = ['range', 'generatedAt', 'timeZone', 'source', 'summary', 'heatmap', 'dailyModelUsage', 'models', 'tools'];
const MCP_STATUS_FIELDS = ['status', 'transport', 'toolCount', 'updatedAt', 'error', 'failureKind', 'serverRequestId', 'protocolEra'];
const MCP_WORKSPACE_TRUST_FIELDS = ['declarationDigest', 'sourcePaths', 'display', 'trusted', 'configuredEnabled', 'transport'];
const MCP_AUTHORIZATION_FIELDS = ['type', 'authorizationUrl', 'startedAt'];
const TODO_ITEM_FIELDS = ['content', 'status', 'priority'];
const TODO_GROUP_FIELDS = ['id', 'source', 'goalIteration', 'targetId', 'startedAt', 'updatedAt'];

function requireParamsObject(method, params) {
  if (params === undefined || params === null) return {};
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new AcpError(-32602, `${method}: params must be an object`);
  }
  return params;
}

function rejectUnknownParams(method, obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new AcpError(-32602, `${method}: unknown parameter "${String(key).slice(0, 64)}"`);
    }
  }
}

function rejectUnknownFields(method, label, obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new AcpError(-32602, `${method}: unknown field ${label}.${String(key).slice(0, 64)}`);
    }
  }
}

function requireNonEmptyString(method, label, value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AcpError(-32602, `${method}: ${label} is required and must be a non-empty string`);
  }
  return value;
}

function requireStringValue(method, label, value) {
  if (typeof value !== 'string') {
    throw new AcpError(-32602, `${method}: ${label} is required and must be a string`);
  }
  return value;
}

function optionalStringValue(method, label, value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new AcpError(-32602, `${method}: ${label} must be a string`);
  return value;
}

function optionalNonEmptyString(method, label, value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AcpError(-32602, `${method}: ${label} must be a non-empty string`);
  }
  return value;
}

function requireInteger(method, label, value, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new AcpError(-32602, `${method}: ${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function optionalInteger(method, label, value, opts = {}) {
  if (value === undefined) return undefined;
  return requireInteger(method, label, value, opts);
}

function requireBoolean(method, label, value) {
  if (typeof value !== 'boolean') throw new AcpError(-32602, `${method}: ${label} is required and must be a boolean`);
  return value;
}

function optionalBoolean(method, label, value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new AcpError(-32602, `${method}: ${label} must be a boolean`);
  return value;
}

function requireEnum(method, label, value, allowed) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new AcpError(-32602, `${method}: ${label} must be one of ${allowed.join('|')}`);
  }
  return value;
}

function optionalEnum(method, label, value, allowed) {
  if (value === undefined) return undefined;
  return requireEnum(method, label, value, allowed);
}

function optionalFiniteNumber(method, label, value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AcpError(-32602, `${method}: ${label} must be a finite number`);
  }
  return value;
}

// ZCode session/create + session/resume take toolAllowlist / toolDenylist as
// arrays of tool names. A tool outside the allowlist is not offered to the
// model at all (TOOL_NOT_FOUND), which is stricter than plan mode: plan mode
// only changes the permission decision. Both lists are honored on create and
// again on resume, so a resumed session must repeat them.
function optionalStringList(method, label, value, { max = 256 } = {}) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new AcpError(-32602, `${method}: ${label} must be a non-empty array of strings`);
  }
  if (value.length > max) throw new AcpError(-32602, `${method}: ${label} accepts at most ${max} entries`);
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new AcpError(-32602, `${method}: ${label} entries must be non-empty strings`);
    }
    const name = item.trim();
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function readZcodeMeta(params) {
  const meta = params && params._meta && typeof params._meta === 'object' ? params._meta.zcode : undefined;
  return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
}

// Session-level ZCode extensions carried in params._meta.zcode on
// session/new and session/load|resume. Only the known keys are read; _meta is
// the ACP extension area so unknown keys are left alone.
//   toolAllowlist / toolDenylist -> forwarded to ZCode verbatim
function resolveZCodeSessionExtensions(method, params) {
  const meta = readZcodeMeta(params);
  const allow = optionalStringList(method, '_meta.zcode.toolAllowlist', meta.toolAllowlist);
  const deny = optionalStringList(method, '_meta.zcode.toolDenylist', meta.toolDenylist);
  if (allow && deny) {
    const clash = allow.find((name) => deny.includes(name));
    if (clash) throw new AcpError(-32602, `${method}: "${clash}" is in both toolAllowlist and toolDenylist`);
  }
  return {
    ...(allow ? { toolAllowlist: allow } : {}),
    ...(deny ? { toolDenylist: deny } : {}),
  };
}

// ZCode generates a session title with the session's own model after the
// first turn of every interactive session whose first input is 10+ chars:
// one extra model call per session that ACP hosts do not need, since they
// name sessions themselves. Off by default; ZCODE_ACP_TITLE_GENERATION=1
// restores ZCode's behavior, and params._meta.zcode.titleGenerationEnabled
// wins over the environment.
function resolveTitleGenerationEnabled(method, params) {
  const explicit = optionalBoolean(method, '_meta.zcode.titleGenerationEnabled', readZcodeMeta(params).titleGenerationEnabled);
  if (explicit !== undefined) return explicit;
  return process.env.ZCODE_ACP_TITLE_GENERATION === '1' ? undefined : false;
}

function pickDefined(source, fields) {
  const out = {};
  if (!source || typeof source !== 'object' || Array.isArray(source)) return out;
  for (const field of fields) {
    if (source[field] !== undefined) out[field] = source[field];
  }
  return out;
}

// Own-property assignment safe for attacker-controlled keys (e.g. "__proto__"
// in provider states / MCP server names).
function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

// ZCode workspace schema `al`: {workspacePath, workspaceKey, workspaceIdentity?, remoteSessionId?} strict.
// workspaceKey defaults to workspaceIdentity || workspacePath (ZCode's own cG() rule).
function pickWorkspaceStrict(method, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AcpError(-32602, `${method}: workspace is required and must be an object`);
  }
  rejectUnknownFields(method, 'workspace', value, ['workspacePath', 'workspaceIdentity', 'remoteSessionId', 'workspaceKey']);
  const out = { workspacePath: requireNonEmptyString(method, 'workspace.workspacePath', value.workspacePath) };
  for (const key of ['workspaceIdentity', 'remoteSessionId', 'workspaceKey']) {
    const picked = optionalNonEmptyString(method, `workspace.${key}`, value[key]);
    if (picked !== undefined) out[key] = picked;
  }
  if (!out.workspaceKey) out.workspaceKey = out.workspaceIdentity || out.workspacePath;
  return out;
}

// zcode/generateText messages: the plain chat subset of ZCode's message
// union (system / user / assistant, text content only). Tool messages and
// assistant toolCalls are not accepted; callers that need tools should run a
// session instead of a one-shot text call.
function parseGenerateTextMessages(method, raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new AcpError(-32602, `${method}: messages must be a non-empty array`);
  }
  if (raw.length > 256) throw new AcpError(-32602, `${method}: messages accepts at most 256 entries`);
  return raw.map((entry, index) => {
    const label = `messages[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new AcpError(-32602, `${method}: ${label} must be an object`);
    }
    rejectUnknownFields(method, label, entry, ['role', 'content']);
    const role = requireEnum(method, `${label}.role`, entry.role, ['system', 'user', 'assistant']);
    const content = requireStringValue(method, `${label}.content`, entry.content);
    return { role, content };
  });
}

// ZCode fork target schema `z4r` (discriminated union on kind).
function pickForkTargetStrict(method, target) {
  if (target === undefined) return undefined;
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    throw new AcpError(-32602, `${method}: target must be an object`);
  }
  if (target.kind === 'latestCheckpoint') {
    rejectUnknownFields(method, 'target', target, ['kind']);
    return { kind: 'latestCheckpoint' };
  }
  if (target.kind === 'turn') {
    rejectUnknownFields(method, 'target', target, ['kind', 'turnIndex']);
    return {
      kind: 'turn',
      turnIndex: requireInteger(method, 'target.turnIndex', target.turnIndex, { min: 0 }),
    };
  }
  if (target.kind === 'message') {
    rejectUnknownFields(method, 'target', target, ['kind', 'messageId']);
    return {
      kind: 'message',
      messageId: requireNonEmptyString(method, 'target.messageId', target.messageId),
    };
  }
  if (target.kind === 'checkpoint') {
    rejectUnknownFields(method, 'target', target, ['kind', 'checkpointId']);
    return {
      kind: 'checkpoint',
      checkpointId: requireNonEmptyString(method, 'target.checkpointId', target.checkpointId),
    };
  }
  throw new AcpError(-32602, `${method}: target.kind must be one of turn|message|checkpoint|latestCheckpoint`);
}

// ZCode name/value list schema `kFr`: [{name, value}] strict.
function pickNameValueListStrict(method, label, raw) {
  if (!Array.isArray(raw)) {
    throw new AcpError(-32602, `${method}: ${label} is required and must be an array`);
  }
  return raw.map((item, index) => {
    const itemLabel = `${label}[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AcpError(-32602, `${method}: ${itemLabel} must be an object`);
    }
    rejectUnknownFields(method, itemLabel, item, ['name', 'value']);
    return {
      name: requireNonEmptyString(method, `${itemLabel}.name`, item.name),
      value: requireStringValue(method, `${itemLabel}.value`, item.value),
    };
  });
}

// ZCode OAuth schema `$4s` strict union (secrets are forwarded, never logged).
function pickOAuthStrict(method, label, raw) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AcpError(-32602, `${method}: ${label} must be an object`);
  }
  if (raw.type === 'client_credentials') {
    rejectUnknownFields(method, label, raw, ['type', 'clientId', 'clientSecret', 'clientName', 'scope']);
    const out = {
      type: 'client_credentials',
      clientId: requireNonEmptyString(method, `${label}.clientId`, raw.clientId),
      clientSecret: requireNonEmptyString(method, `${label}.clientSecret`, raw.clientSecret),
    };
    const clientName = optionalNonEmptyString(method, `${label}.clientName`, raw.clientName);
    if (clientName !== undefined) out.clientName = clientName;
    const scope = optionalStringValue(method, `${label}.scope`, raw.scope);
    if (scope !== undefined) out.scope = scope;
    return out;
  }
  if (raw.type === 'authorization_code') {
    rejectUnknownFields(method, label, raw, ['type', 'clientId', 'clientSecret', 'clientName', 'redirectPath', 'scope']);
    const out = { type: 'authorization_code' };
    for (const key of ['clientId', 'clientSecret', 'clientName', 'redirectPath']) {
      const value = optionalNonEmptyString(method, `${label}.${key}`, raw[key]);
      if (value !== undefined) out[key] = value;
    }
    const scope = optionalStringValue(method, `${label}.scope`, raw.scope);
    if (scope !== undefined) out.scope = scope;
    return out;
  }
  throw new AcpError(-32602, `${method}: ${label}.type must be client_credentials or authorization_code`);
}

// ZCode McpServer schema `Qve`: stdio entry omits `type`; http/sse entry uses
// type 'http'|'sse'. Field sets match the strict variants exactly.
function pickMcpServerStrict(method, raw, index) {
  const label = `mcpServers[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AcpError(-32602, `${method}: ${label} must be an object`);
  }
  const common = ['name', 'scope', 'isolation', 'protocolVersion', 'alwaysLoad', 'timeoutMs'];
  const scope = optionalEnum(method, `${label}.scope`, raw.scope, ['user', 'workspace']);
  const isolation = optionalEnum(method, `${label}.isolation`, raw.isolation, ['session', 'workspace']);
  const protocolVersion = optionalEnum(method, `${label}.protocolVersion`, raw.protocolVersion, ['legacy', 'auto', '2026-07-28']);
  const alwaysLoad = optionalBoolean(method, `${label}.alwaysLoad`, raw.alwaysLoad);
  const timeoutMs = optionalInteger(method, `${label}.timeoutMs`, raw.timeoutMs, { min: 1 });
  const shared = {};
  if (scope !== undefined) shared.scope = scope;
  if (isolation !== undefined) shared.isolation = isolation;
  if (protocolVersion !== undefined) shared.protocolVersion = protocolVersion;
  if (alwaysLoad !== undefined) shared.alwaysLoad = alwaysLoad;
  if (timeoutMs !== undefined) shared.timeoutMs = timeoutMs;
  if (raw.type === 'http' || raw.type === 'sse') {
    rejectUnknownFields(method, label, raw, [...common, 'type', 'url', 'headers', 'oauth']);
    const out = {
      name: requireNonEmptyString(method, `${label}.name`, raw.name),
      type: raw.type,
      url: requireNonEmptyString(method, `${label}.url`, raw.url),
      headers: pickNameValueListStrict(method, `${label}.headers`, raw.headers),
      ...shared,
    };
    const oauth = pickOAuthStrict(method, `${label}.oauth`, raw.oauth);
    if (oauth !== undefined) out.oauth = oauth;
    return out;
  }
  if (raw.type !== undefined) {
    throw new AcpError(-32602, `${method}: ${label}.type must be "http" or "sse"; stdio entries omit type`);
  }
  rejectUnknownFields(method, label, raw, [...common, 'command', 'cwd', 'args', 'env']);
  if (!Array.isArray(raw.args) || raw.args.some((arg) => typeof arg !== 'string')) {
    throw new AcpError(-32602, `${method}: ${label}.args is required and must be an array of strings`);
  }
  const out = {
    name: requireNonEmptyString(method, `${label}.name`, raw.name),
    command: requireNonEmptyString(method, `${label}.command`, raw.command),
    args: raw.args.slice(),
    env: pickNameValueListStrict(method, `${label}.env`, raw.env),
    ...shared,
  };
  const cwd = optionalNonEmptyString(method, `${label}.cwd`, raw.cwd);
  if (cwd !== undefined) out.cwd = cwd;
  return out;
}

// ZCode model selection schema `$c`: {providerId, modelId, options?: {reasoningLevel?}} strict.
function pickModelSelectionStrict(method, label, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AcpError(-32602, `${method}: ${label} is required and must be an object`);
  }
  rejectUnknownFields(method, label, raw, ['providerId', 'modelId', 'options']);
  const out = {
    providerId: requireNonEmptyString(method, `${label}.providerId`, raw.providerId),
    modelId: requireNonEmptyString(method, `${label}.modelId`, raw.modelId),
  };
  if (raw.options !== undefined) {
    if (!raw.options || typeof raw.options !== 'object' || Array.isArray(raw.options)) {
      throw new AcpError(-32602, `${method}: ${label}.options must be an object`);
    }
    rejectUnknownFields(method, `${label}.options`, raw.options, ['reasoningLevel']);
    const options = {};
    const reasoningLevel = optionalNonEmptyString(method, `${label}.options.reasoningLevel`, raw.options.reasoningLevel);
    if (reasoningLevel !== undefined) options.reasoningLevel = reasoningLevel;
    out.options = options;
  }
  return out;
}

// ZCode MCP runtime instance schema `gZ`: {runtimeId, generation, appIdentity, token} strict.
// `token` is a credential: it is forwarded to ZCode but never logged or echoed.
function pickMcpInstanceStrict(method, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AcpError(-32602, `${method}: instance is required and must be an object`);
  }
  rejectUnknownFields(method, 'instance', raw, ['runtimeId', 'generation', 'appIdentity', 'token']);
  const generation = requireInteger(method, 'instance.generation', raw.generation, { min: 1 });
  if (typeof raw.appIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(raw.appIdentity)) {
    throw new AcpError(-32602, `${method}: instance.appIdentity must be a 64-character lowercase hex string`);
  }
  return {
    runtimeId: requireNonEmptyString(method, 'instance.runtimeId', raw.runtimeId),
    generation,
    appIdentity: raw.appIdentity,
    token: requireNonEmptyString(method, 'instance.token', raw.token),
  };
}

// ZCode provider account config: providers is a free-form record (passed
// through untouched, never logged); each states entry follows its strict schema.
function pickProvidersRecordStrict(method, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AcpError(-32602, `${method}: providers is required and must be an object`);
  }
  return { ...raw };
}

function pickProviderStatesStrict(method, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AcpError(-32602, `${method}: states is required and must be an object`);
  }
  const out = {};
  const entries = Object.entries(raw);
  for (let index = 0; index < entries.length; index++) {
    const [providerKey, state] = entries[index];
    const label = `states[${index}]`;
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      throw new AcpError(-32602, `${method}: ${label} must be an object`);
    }
    rejectUnknownFields(method, label, state, ['availability', 'entitled', 'unavailableReason', 'current', 'connectionKey', 'effectiveAt']);
    const entry = {
      availability: requireEnum(method, `${label}.availability`, state.availability, ['available', 'pending', 'unavailable', 'unknown']),
      entitled: requireBoolean(method, `${label}.entitled`, state.entitled),
    };
    const unavailableReason = optionalEnum(method, `${label}.unavailableReason`, state.unavailableReason, [
      'not-authenticated', 'not-connected', 'credential-failed', 'not-entitled',
    ]);
    if (unavailableReason !== undefined) entry.unavailableReason = unavailableReason;
    const current = optionalBoolean(method, `${label}.current`, state.current);
    if (current !== undefined) entry.current = current;
    const connectionKey = optionalStringValue(method, `${label}.connectionKey`, state.connectionKey);
    if (connectionKey !== undefined) entry.connectionKey = connectionKey;
    const effectiveAt = optionalFiniteNumber(method, `${label}.effectiveAt`, state.effectiveAt);
    if (effectiveAt !== undefined) entry.effectiveAt = effectiveAt;
    setOwn(out, providerKey, entry);
  }
  return out;
}

function pickTodosFromSnapshot(sessionId, snapshot) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const todos = Array.isArray(snap.todos) ? snap.todos.map((todo) => pickDefined(todo, TODO_ITEM_FIELDS)) : [];
  const todoGroups = Array.isArray(snap.todoGroups)
    ? snap.todoGroups.map((group) => {
        const picked = pickDefined(group, TODO_GROUP_FIELDS);
        picked.todos = Array.isArray(group && group.todos) ? group.todos.map((todo) => pickDefined(todo, TODO_ITEM_FIELDS)) : [];
        return picked;
      })
    : [];
  return { sessionId, todos, todoGroups };
}

async function runZCodeExtension(method, p) {
  switch (method) {
    case 'zcode/forkSession': {
      rejectUnknownParams(method, p, ['sessionId', 'target', 'expectedRevision']);
      const request = { sessionId: requireNonEmptyString(method, 'sessionId', p.sessionId) };
      const target = pickForkTargetStrict(method, p.target);
      if (target !== undefined) request.target = target;
      const expectedRevision = optionalInteger(method, 'expectedRevision', p.expectedRevision, { min: 0 });
      if (expectedRevision !== undefined) request.expectedRevision = expectedRevision;
      const r = await zcode.request('session/fork', request);
      return pickDefined(r, ['forkedSessionId', 'parentSessionId', 'targetMessageId', 'targetCheckpointId', 'response']);
    }
    case 'zcode/compactSession': {
      rejectUnknownParams(method, p, ['sessionId', 'inputId', 'instructions', 'expectedRevision']);
      const request = { sessionId: requireNonEmptyString(method, 'sessionId', p.sessionId) };
      const inputId = optionalNonEmptyString(method, 'inputId', p.inputId);
      if (inputId !== undefined) request.inputId = inputId;
      const instructions = optionalStringValue(method, 'instructions', p.instructions);
      if (instructions !== undefined) request.instructions = instructions;
      const expectedRevision = optionalInteger(method, 'expectedRevision', p.expectedRevision, { min: 0 });
      if (expectedRevision !== undefined) request.expectedRevision = expectedRevision;
      const r = await zcode.request('session/compact', request);
      const result = pickDefined(r, ['response']);
      if (r && r.compact && typeof r.compact === 'object' && !Array.isArray(r.compact)) {
        result.compact = pickDefined(r.compact, ['state', 'inputId', 'operationId']);
      }
      return result;
    }
    case 'zcode/generateText': {
      // Session-scoped so the session's model catalog supplies the defaults:
      // ZCode rejects workspace/generateText without selection.options.reasoningLevel
      // for every model, and only the catalog knows which levels a model takes.
      rejectUnknownParams(method, p, [
        'sessionId', 'workspacePath', 'workspaceKey', 'model', 'reasoningLevel', 'prompt', 'messages', 'maxOutputTokens', 'querySource', 'operationId',
      ]);
      const sessionId = requireNonEmptyString(method, 'sessionId', p.sessionId);
      const session = sessions.get(sessionId);
      if (!session) throw new AcpError(-32002, `unknown session: ${sessionId}`);
      const workspacePath = optionalNonEmptyString(method, 'workspacePath', p.workspacePath) ?? session.cwd;
      if (!workspacePath) {
        throw new AcpError(-32602, `${method}: workspacePath is required (session was resumed without cwd)`);
      }
      const workspaceKey = optionalNonEmptyString(method, 'workspaceKey', p.workspaceKey) ?? workspacePath;
      const rawModel = optionalNonEmptyString(method, 'model', p.model) ?? session.modelValue;
      if (!rawModel) throw new AcpError(-32602, `${method}: model is required (session has no current model)`);
      const ref = parseModelValue(rawModel);
      if (!ref) {
        throw new AcpError(-32602, `${method}: model "${rawModel.slice(0, 100)}" must be "providerId/modelId"`);
      }
      const catalogEntry = Array.isArray(session.models)
        ? session.models.find((m) => m.value === rawModel)
        : null;
      const reasoningLevel = optionalNonEmptyString(method, 'reasoningLevel', p.reasoningLevel)
        ?? (catalogEntry && catalogEntry.reasoningLevel ? catalogEntry.reasoningLevel : undefined);
      const request = {
        workspace: { workspacePath, workspaceKey },
        selection: {
          providerId: ref.providerId,
          modelId: ref.modelId,
          ...(reasoningLevel !== undefined ? { options: { reasoningLevel } } : {}),
        },
        querySource: optionalNonEmptyString(method, 'querySource', p.querySource) ?? 'zcode_acp_generate_text',
      };
      const prompt = optionalNonEmptyString(method, 'prompt', p.prompt);
      const messages = p.messages === undefined ? undefined : parseGenerateTextMessages(method, p.messages);
      if ((prompt === undefined) === (messages === undefined)) {
        throw new AcpError(-32602, `${method}: provide exactly one of prompt or messages`);
      }
      if (prompt !== undefined) request.prompt = prompt;
      else request.messages = messages;
      const maxOutputTokens = optionalInteger(method, 'maxOutputTokens', p.maxOutputTokens, { min: 1 });
      if (maxOutputTokens !== undefined) request.maxOutputTokens = maxOutputTokens;
      const operationId = optionalNonEmptyString(method, 'operationId', p.operationId);
      if (operationId !== undefined) request.operationId = operationId;
      const r = await zcode.request('workspace/generateText', request);
      const result = pickDefined(r, ['text', 'finishReason']);
      if (r && r.usage && typeof r.usage === 'object' && !Array.isArray(r.usage)) {
        result.usage = pickDefined(r.usage, ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']);
      }
      return result;
    }
    case 'zcode/sessionMessages': {
      rejectUnknownParams(method, p, ['sessionId', 'afterMessageId', 'limit', 'direction']);
      const request = { sessionId: requireNonEmptyString(method, 'sessionId', p.sessionId) };
      const afterMessageId = optionalNonEmptyString(method, 'afterMessageId', p.afterMessageId);
      if (afterMessageId !== undefined) request.afterMessageId = afterMessageId;
      const limit = optionalInteger(method, 'limit', p.limit, { min: 1 });
      if (limit !== undefined) request.limit = limit;
      const direction = optionalEnum(method, 'direction', p.direction, ['forward', 'backward']);
      if (direction !== undefined) request.direction = direction;
      const r = await zcode.request('session/messages', request);
      const messages = Array.isArray(r && r.messages) ? r.messages : [];
      return { messages: messages.map((message) => pickDefined(message, ['info', 'parts'])) };
    }
    case 'zcode/sessionEvents': {
      rejectUnknownParams(method, p, ['sessionId', 'afterSeq', 'limit']);
      const request = { sessionId: requireNonEmptyString(method, 'sessionId', p.sessionId) };
      const afterSeq = optionalInteger(method, 'afterSeq', p.afterSeq, { min: 0 });
      if (afterSeq !== undefined) request.afterSeq = afterSeq;
      const limit = optionalInteger(method, 'limit', p.limit, { min: 1 });
      if (limit !== undefined) request.limit = limit;
      const r = await zcode.request('session/events', request);
      const events = Array.isArray(r && r.events) ? r.events : [];
      return { events: events.map((event) => pickDefined(event, EVENT_FIELDS)) };
    }
    case 'zcode/sessionUsage': {
      rejectUnknownParams(method, p, ['sessionId']);
      const request = { sessionId: requireNonEmptyString(method, 'sessionId', p.sessionId) };
      const r = await zcode.request('session/usage', request);
      return pickDefined(r, SESSION_USAGE_FIELDS);
    }
    case 'zcode/usageStats': {
      rejectUnknownParams(method, p, ['range', 'timeZone']);
      const request = { range: requireEnum(method, 'range', p.range, ['all', '7d', '30d']) };
      const timeZone = optionalStringValue(method, 'timeZone', p.timeZone);
      if (timeZone !== undefined) request.timeZone = timeZone;
      const r = await zcode.request('usage/stats', request);
      return pickDefined(r, USAGE_STATS_FIELDS);
    }
    case 'zcode/sessionSubagents': {
      rejectUnknownParams(method, p, ['sessionId', 'endedCursor', 'endedLimit']);
      const request = { sessionId: requireNonEmptyString(method, 'sessionId', p.sessionId) };
      const endedCursor = optionalNonEmptyString(method, 'endedCursor', p.endedCursor);
      if (endedCursor !== undefined) request.endedCursor = endedCursor;
      const endedLimit = optionalInteger(method, 'endedLimit', p.endedLimit, { min: 1, max: 100 });
      if (endedLimit !== undefined) request.endedLimit = endedLimit;
      const r = await zcode.request('session/subagents', request);
      const result = pickDefined(r, ['revision', 'childSessionIds']);
      const running = Array.isArray(r && r.running) ? r.running : [];
      result.running = running.map((item) => pickDefined(item, SUBAGENT_ITEM_FIELDS));
      const endedRaw = r && r.ended && typeof r.ended === 'object' && !Array.isArray(r.ended) ? r.ended : {};
      const ended = pickDefined(endedRaw, ['total', 'nextCursor']);
      ended.items = (Array.isArray(endedRaw.items) ? endedRaw.items : []).map((item) => pickDefined(item, SUBAGENT_ITEM_FIELDS));
      result.ended = ended;
      return result;
    }
    case 'zcode/sessionGoal': {
      rejectUnknownParams(method, p, ['sessionId', 'inputId', 'action', 'objective', 'expectedRevision']);
      const request = {
        sessionId: requireNonEmptyString(method, 'sessionId', p.sessionId),
        action: requireEnum(method, 'action', p.action, ['show', 'set', 'replace', 'pause', 'resume', 'clear']),
      };
      const inputId = optionalNonEmptyString(method, 'inputId', p.inputId);
      if (inputId !== undefined) request.inputId = inputId;
      const objective = optionalStringValue(method, 'objective', p.objective);
      if (objective !== undefined) request.objective = objective;
      const expectedRevision = optionalInteger(method, 'expectedRevision', p.expectedRevision, { min: 0 });
      if (expectedRevision !== undefined) request.expectedRevision = expectedRevision;
      const r = await zcode.request('session/goal', request);
      return pickDefined(r, ['response', 'startedTurn']);
    }
    case 'zcode/sessionTodos': {
      rejectUnknownParams(method, p, ['sessionId']);
      const sessionId = requireNonEmptyString(method, 'sessionId', p.sessionId);
      // ZCode Protocol 0.18.4 has no todo/checklist method: real todo data
      // lives in the snapshot top-level `todos` / `todoGroups` fields.
      const snapshot = await zcode.request('session/read', { sessionId, contentProfile: 'index' });
      return pickTodosFromSnapshot(sessionId, snapshot);
    }
    case 'zcode/cancelBackgroundTask': {
      rejectUnknownParams(method, p, ['sessionId', 'taskId']);
      const request = {
        sessionId: requireNonEmptyString(method, 'sessionId', p.sessionId),
        taskId: requireNonEmptyString(method, 'taskId', p.taskId),
      };
      const r = await zcode.request('session/cancelBackgroundTask', request);
      const result = pickDefined(r, ['cancelled', 'reason', 'status', 'taskId']);
      if (r && r.snapshot && typeof r.snapshot === 'object' && !Array.isArray(r.snapshot)) {
        result.snapshot = pickDefined(r.snapshot, BACKGROUND_TASK_FIELDS);
      }
      return result;
    }
    case 'zcode/mcpList': {
      rejectUnknownParams(method, p, ['workspace', 'mcpServers', 'mode']);
      const request = { workspace: pickWorkspaceStrict(method, p.workspace) };
      if (p.mcpServers !== undefined) {
        if (!Array.isArray(p.mcpServers)) {
          throw new AcpError(-32602, `${method}: mcpServers must be an array`);
        }
        request.mcpServers = p.mcpServers.map((entry, index) => pickMcpServerStrict(method, entry, index));
      }
      const mode = optionalEnum(method, 'mode', p.mode, ['connect', 'status']);
      if (mode !== undefined) request.mode = mode;
      const r = await zcode.request('mcp/list', request);
      const rawStatuses = r && r.statuses && typeof r.statuses === 'object' && !Array.isArray(r.statuses) ? r.statuses : {};
      const statuses = {};
      for (const [serverName, entry] of Object.entries(rawStatuses)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const picked = pickDefined(entry, MCP_STATUS_FIELDS);
        if (entry.workspaceTrust && typeof entry.workspaceTrust === 'object' && !Array.isArray(entry.workspaceTrust)) {
          picked.workspaceTrust = pickDefined(entry.workspaceTrust, MCP_WORKSPACE_TRUST_FIELDS);
        }
        if (entry.authorization && typeof entry.authorization === 'object' && !Array.isArray(entry.authorization)) {
          picked.authorization = pickDefined(entry.authorization, MCP_AUTHORIZATION_FIELDS);
        }
        setOwn(statuses, serverName, picked);
      }
      return { statuses };
    }
    case 'zcode/mcpReadResource': {
      rejectUnknownParams(method, p, ['instance', 'workspace', 'sessionId', 'pluginId', 'serverName', 'uri']);
      const uri = requireNonEmptyString(method, 'uri', p.uri);
      if (uri.trim().length > 2048) {
        throw new AcpError(-32602, `${method}: uri must be at most 2048 characters`);
      }
      const request = {
        instance: pickMcpInstanceStrict(method, p.instance),
        workspace: pickWorkspaceStrict(method, p.workspace),
        sessionId: requireNonEmptyString(method, 'sessionId', p.sessionId),
        pluginId: requireNonEmptyString(method, 'pluginId', p.pluginId),
        serverName: requireNonEmptyString(method, 'serverName', p.serverName),
        uri,
      };
      const r = await zcode.request('mcp/readResource', request);
      const contents = Array.isArray(r && r.contents) ? r.contents : [];
      return { contents: contents.map((item) => pickDefined(item, ['uri', 'mimeType', 'text', 'blob', '_meta'])) };
    }
    case 'zcode/mcpTrust': {
      rejectUnknownParams(method, p, ['workspace', 'serverName', 'declarationDigest', 'trusted']);
      if (typeof p.declarationDigest !== 'string' || !/^[a-f0-9]{64}$/.test(p.declarationDigest)) {
        throw new AcpError(-32602, `${method}: declarationDigest must be a 64-character lowercase hex string`);
      }
      const request = {
        workspace: pickWorkspaceStrict(method, p.workspace),
        serverName: requireNonEmptyString(method, 'serverName', p.serverName),
        declarationDigest: p.declarationDigest,
        trusted: requireBoolean(method, 'trusted', p.trusted),
      };
      const r = await zcode.request('workspace/mcp/trust', request);
      return pickDefined(r, ['accepted', 'reasonCode']);
    }
    case 'zcode/providerRefreshRegistry': {
      rejectUnknownParams(method, p, ['reason']);
      const request = { reason: requireNonEmptyString(method, 'reason', p.reason) };
      const r = await zcode.request('provider/refreshRegistry', request);
      return pickDefined(r, ['refreshed']);
    }
    case 'zcode/providerTestModelConnectivity': {
      rejectUnknownParams(method, p, ['workspace', 'selection']);
      const request = {
        workspace: pickWorkspaceStrict(method, p.workspace),
        selection: pickModelSelectionStrict(method, 'selection', p.selection),
      };
      const r = await zcode.request('provider/testModelConnectivity', request);
      return pickDefined(r, ['success']);
    }
    case 'zcode/providerUpdateAccountConfig': {
      rejectUnknownParams(method, p, ['revision', 'basedOnZCodeBuiltinRevision', 'providers', 'states']);
      const request = {
        revision: requireNonEmptyString(method, 'revision', p.revision),
        basedOnZCodeBuiltinRevision: requireNonEmptyString(method, 'basedOnZCodeBuiltinRevision', p.basedOnZCodeBuiltinRevision),
        providers: pickProvidersRecordStrict(method, p.providers),
        states: pickProviderStatesStrict(method, p.states),
      };
      const r = await zcode.request('provider/updateAccountConfig', request);
      return pickDefined(r, ['receivedRevision', 'providerCount', 'status']);
    }
    default:
      throw new AcpError(-32601, `method not found: ${method}`);
  }
}

async function handleZCodeExtension(id, method, params) {
  try {
    await zcode.ready;
    const p = requireParamsObject(method, params);
    const result = await runZCodeExtension(method, p);
    if (id !== undefined) acpSend({ jsonrpc: '2.0', id, result });
  } catch (err) {
    // Extension params may carry credentials (MCP headers/env/oauth, instance
    // token, provider configs): never log their values or ZCode error bodies.
    if (err instanceof AcpError) {
      log(method, 'failed:', err.message);
    } else if (err instanceof ZCodeRequestError) {
      log(method, 'failed: ZCode error', String(err.zcodeCode));
    } else {
      log(method, 'failed:', err && err.name ? err.name : 'error');
    }
    sendExtensionError(id, err);
  }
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
      p.reject(new Error(formatErrorText(msg.error) || 'ACP request failed'));
    } else {
      p.resolve(msg.result);
    }
    return;
  }

  const { id, method } = msg;
  if (!method) return;
  log('acp <-', method);
  // Inbound ACP session ids become ZCode native ids here, so every handler
  // below (and `sessions`) only ever sees the native id.
  let params = msg.params;
  if (params && typeof params === 'object' && typeof params.sessionId === 'string') {
    const native = toNativeSessionId(params.sessionId);
    if (native !== params.sessionId) params = { ...params, sessionId: native };
  }

  if (method === 'initialize') {
    clientCapabilities = params && params.clientCapabilities && typeof params.clientCapabilities === 'object'
      ? params.clientCapabilities
      : {};
    if (id !== undefined) {
      acpSend({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentInfo: {
            name: 'zcode-acp',
            title: 'ZCode',
            version: ACP_AGENT_VERSION,
          },
          agentCapabilities: {
            loadSession: true,
            // Baseline text + resource_link only. ZCode's session/send takes
            // attachments through a free-record field that is not verified
            // end-to-end, so image/audio/embeddedContext stay false.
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
              // Standard ACP session/list (wraps ZCode session/list with the
              // same pickSessionSummary whitelist as zcode/listSessions).
              list: {},
              resume: {},
              close: {},
              // Forwarded to ZCode session/create + session/resume verbatim
              // (ZCode limit: 256 entries).
              additionalDirectories: {},
              // Append mode only; emulated by prefixing the first prompt of
              // the session (ZCode has no system-prompt field). See README.
              systemPrompt: {},
              // Unstable ACP: cursors are announced per completed turn (only
              // to a Client advertising session.cursors); fork copies history
              // up to a cursor via ZCode session/fork, rewind is a fork whose
              // native id replaces the old one under the same ACP id.
              fork: {},
              rewind: {},
              // session/delete and session/set_title are intentionally NOT
              // advertised: ZCode Protocol has no rename/delete API.
            },
          },
          _meta: {
            zcode: {
              sessionListSupported: true,
              extensionVersion: 1,
              // Full zcode/* extension method list (available: true, mapped
              // ZCode method or snapshot source) + native methods unavailable
              // in ZCode Protocol 0.18.4. Must match the dispatcher and README.
              extensions: ZCODE_EXTENSION_DECLARATIONS,
              unavailable: ZCODE_EXTENSION_UNAVAILABLE,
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
      warnOversizedInstructionsFiles(cwd);
      const additionalDirectories = parseAdditionalDirectories(params && params.additionalDirectories);
      const systemPrompt = parseSystemPrompt(params && params.systemPrompt);
      const initialMode = process.env.ZCODE_ACP_MODE
        ? acpModeToZCode(process.env.ZCODE_ACP_MODE)
        : 'build';
      const defaultModel = readDefaultModelSelection();
      const sessionExtensions = resolveZCodeSessionExtensions(method, params);
      const titleGenerationEnabled = resolveTitleGenerationEnabled(method, params);
      // systemPrompt is not part of ZCode's strict session/create schema: it
      // is stored on the session and prefixed to the first prompt instead.
      const createParams = {
        workspace: { workspacePath: cwd, workspaceKey: cwd },
        mode: initialMode,
        ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
        ...resolveMcpServersParam(params),
        ...sessionExtensions,
        ...(titleGenerationEnabled !== undefined ? { titleGenerationEnabled } : {}),
      };
      const snapshot = await zcode.request('session/create', createParams);
      let meta = extractSnapshotMeta(snapshot);
      if (!meta.sessionId) throw new Error('ZCode session/create returned no sessionId');

      // Apply the plugin-configured default model after the session exists.
      // ZCode session/create with a model requires a per-model reasoningLevel;
      // creating first lets us read it from the snapshot and fall back safely
      // when the configured model is stale/unavailable.
      if (defaultModel) {
        const wantedValue = encodeModelValue(defaultModel);
        if (wantedValue && meta.modelValue !== wantedValue) {
          const target = Array.isArray(meta.models)
            ? meta.models.find((m) => m.value === wantedValue)
            : null;
          if (target) {
            const modelParams = { providerId: defaultModel.providerId, modelId: defaultModel.modelId };
            if (target.reasoningLevel) modelParams.options = { reasoningLevel: target.reasoningLevel };
            try {
              const switched = await zcode.request('session/setModel', { sessionId: meta.sessionId, model: modelParams });
              const fullModels = meta.models;
              const nextMeta = extractSnapshotMeta(switched);
              if (nextMeta.models.length <= 1) nextMeta.models = fullModels;
              meta = nextMeta;
            } catch (err) {
              log('default model apply failed:', err && err.message ? err.message : String(err));
            }
          } else {
            log('default model not found in snapshot; keeping ZCode default');
          }
        }
      }

      const sessionState = createSessionState(meta, {
        cwd,
        systemPromptText: systemPrompt ? systemPrompt.text : null,
      });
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
            modes: buildSessionModes(sessionState),
            configOptions: buildConfigOptions(sessionState),
          },
        });
      }
      // Initial snapshot-derived updates (session info, available commands,
      // plan, usage) go after the response so the client already knows the
      // sessionId; snapshots without those fields emit nothing.
      applySnapshotState(meta.sessionId, sessionState, snapshot);
    } catch (err) {
      log('session/new failed:', err && err.message ? err.message : String(err));
      sendAcpError(id, err, -32603);
    }
    return;
  }

  if (method === 'session/resume' || method === 'session/load') {
    try {
      await zcode.ready;
      const sessionId = params && params.sessionId;
      if (!sessionId) throw new AcpError(-32602, 'sessionId is required');
      const cwd = params && params.cwd;
      if (cwd) warnOversizedInstructionsFiles(cwd);
      const additionalDirectories = parseAdditionalDirectories(params && params.additionalDirectories);
      const systemPrompt = parseSystemPrompt(params && params.systemPrompt);
      // toolAllowlist / toolDenylist are honored on resume too; a host that
      // set them on session/new must repeat them here to keep the restriction.
      const sessionExtensions = resolveZCodeSessionExtensions(method, params);
      const resumeParams = {
        sessionId,
        ...(cwd ? { workspace: { workspacePath: cwd, workspaceKey: cwd } } : {}),
        ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
        ...resolveMcpServersParam(params),
        ...sessionExtensions,
      };
      const snapshot = await zcode.request('session/resume', resumeParams);
      const meta = extractSnapshotMeta(snapshot);
      const previous = sessions.get(sessionId);
      if (previous) teardownSessionState(sessionId, previous, { stopTurn: true });
      // Replace any existing event handler for this session so repeated
      // resume/load cannot accumulate duplicate handlers.
      zcode.offEvents(sessionId);

      const sessionState = createSessionState(meta, {
        cwd: cwd || (previous && previous.cwd) || null,
        systemPromptText: systemPrompt ? systemPrompt.text : null,
      });
      if (previous) {
        for (const turnId of previous.staleTurnIds || []) rememberStaleId(sessionState.staleTurnIds, turnId);
        for (const inputId of previous.staleInputIds || []) rememberStaleId(sessionState.staleInputIds, inputId);
        sessionState.lastCancelAt = previous.lastCancelAt || 0;
      }
      sessions.set(sessionId, sessionState);
      await zcode.request('session/subscribe', {
        sessionId,
        deliveryKind: 'desktop-continuous',
        includeSnapshot: false,
      });
      zcode.onEvent(sessionId, (event) => handleZCodeEvent(sessionId, event));

      // Initial snapshot state (session info, available commands, plan,
      // usage) is pushed before the response when the snapshot carries it;
      // empty snapshots emit nothing.
      applySnapshotState(sessionId, sessionState, snapshot);

      // ACP v1 (Loading Sessions): only session/load returns previous messages
      // by replaying them through session/update before the response;
      // session/resume resumes the session WITHOUT returning previous messages.
      // Resume replay is an explicit opt-in extension for hosts that rely on
      // it: params._meta.zcode.replayHistory === true or env
      // ZCODE_ACP_RESUME_REPLAY=1 (documented deviation from ACP v1 in README).
      const resumeReplayOptIn = method === 'session/load'
        || (params && params._meta && params._meta.zcode && params._meta.zcode.replayHistory === true)
        || process.env.ZCODE_ACP_RESUME_REPLAY === '1';
      if (resumeReplayOptIn) await replaySessionHistory(sessionId);

      if (id !== undefined) {
        acpSend({
          jsonrpc: '2.0',
          id,
          result: {
            modes: buildSessionModes(sessionState),
            configOptions: buildConfigOptions(sessionState),
          },
        });
      }
    } catch (err) {
      log(`${method} failed:`, err && err.message ? err.message : String(err));
      sendAcpError(id, err, -32002);
    }
    return;
  }

  if (method === 'session/set_mode') {
    try {
      const sessionId = params && params.sessionId;
      const modeId = params && params.modeId;
      const session = sessions.get(sessionId);
      if (!session) throw new AcpError(-32002, `unknown session: ${sessionId}`);
      if (typeof modeId !== 'string' || !modeId) {
        throw new AcpError(-32602, 'modeId is required');
      }
      const canonical = canonicalAcpMode(modeId);
      if (!canonical) {
        throw new AcpError(
          -32602,
          `unknown modeId "${modeId.slice(0, 80)}"; available modeIds: ${MODE_OPTIONS.map((m) => m.value).join(', ')}`,
        );
      }
      const zMode = acpModeToZCode(canonical);
      const prevKey = configStateKey(session);
      const prevMode = session.acpMode;
      const snapshot = await zcode.request('session/setMode', { sessionId, mode: zMode });
      // Apply the returned snapshot first, then let the explicitly requested
      // mode win: real ZCode snapshots keep session.mode at the base mode for
      // plan (planEnabled is reported through session.updated), so applying
      // the snapshot after the explicit value would downgrade plan -> default.
      applySnapshotConfigPatch(session, snapshot);
      session.acpMode = zcodeModeToAcp(zMode);
      session.planEnabled = session.acpMode === 'plan';
      if (id !== undefined) acpSend({ jsonrpc: '2.0', id, result: {} });
      pushConfigUpdates(sessionId, session, prevKey, prevMode, { force: true, forceModeUpdate: true });
      if (snapshot && typeof snapshot === 'object') {
        applySnapshotExtras(sessionId, session, snapshot);
      }
    } catch (err) {
      log('session/set_mode failed:', err && err.message ? err.message : String(err));
      sendAcpError(id, err, -32602);
    }
    return;
  }

  if (method === 'session/set_config_option') {
    try {
      const sessionId = params && params.sessionId;
      const configId = params && params.configId;
      const value = params && params.value;
      const session = sessions.get(sessionId);
      if (!session) throw new AcpError(-32002, `unknown session: ${sessionId}`);
      const prevKey = configStateKey(session);
      const prevMode = session.acpMode;

      if (configId === 'model') {
        const raw = String(value ?? '');
        const ref = parseModelValue(raw);
        if (!ref) {
          throw new AcpError(-32602, `invalid model value "${raw.slice(0, 100)}": expected "providerId/modelId"`);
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
        // A setModel snapshot only reports the base mode; while plan is
        // active (planEnabled) do not let it downgrade plan -> default.
        if (meta.acpMode === 'plan') {
          session.acpMode = 'plan';
          session.planEnabled = true;
        } else if (!session.planEnabled) {
          session.acpMode = meta.acpMode;
        }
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
        // Kept for hosts driving modes through the mode config option; the
        // standard ACP session/set_mode method does the same thing. Values
        // must be advertised mode ids (no ad-hoc aliases / yolo bypass).
        const canonical = typeof value === 'string' ? canonicalAcpMode(value) : null;
        if (!canonical) {
          throw new AcpError(
            -32602,
            `unknown mode value "${String(value).slice(0, 80)}"; available modeIds: ${MODE_OPTIONS.map((m) => m.value).join(', ')}`,
          );
        }
        const zMode = acpModeToZCode(canonical);
        const snapshot = await zcode.request('session/setMode', { sessionId, mode: zMode });
        applySnapshotConfigPatch(session, snapshot);
        session.acpMode = zcodeModeToAcp(zMode);
        session.planEnabled = session.acpMode === 'plan';
      } else if (configId === 'thought_level') {
        if (typeof value !== 'string' || value.trim() === '') {
          throw new AcpError(-32602, 'thought_level value is required and must be a non-empty string');
        }
        const levels = Array.isArray(session.thoughtLevels) ? session.thoughtLevels : [];
        if (!levels.includes(value)) {
          throw new AcpError(
            -32602,
            `invalid thought_level value "${value.slice(0, 80)}"; available: ${levels.join(', ') || '(none)'}`,
          );
        }
        const snapshot = await zcode.request('session/setThoughtLevel', { sessionId, thoughtLevel: value });
        session.thoughtLevel = value;
        applySnapshotConfigPatch(session, snapshot);
      } else {
        throw new AcpError(-32602, `unsupported config option: ${configId}`);
      }

      if (id !== undefined) {
        acpSend({
          jsonrpc: '2.0',
          id,
          result: { configOptions: buildConfigOptions(session) },
        });
      }
      // Keep clients that render configOptions in sync: the response carries
      // configOptions, and config_option_update / current_mode_update follow
      // unconditionally so hosts relying on notifications stay up to date.
      pushConfigUpdates(sessionId, session, prevKey, prevMode, { force: true });
    } catch (err) {
      log('session/set_config_option failed:', err && err.message ? err.message : String(err));
      sendAcpError(id, err, -32602);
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
    // One in-flight turn per session: a second session/prompt must not
    // overwrite `session.pending` (that would orphan the first prompt's
    // request). Reject with an explicit, retryable error instead.
    if (session.pending) {
      log('session/prompt rejected: turn already in progress for', sessionId);
      if (id !== undefined) {
        acpSend({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32603,
            message: 'a prompt turn is already in progress for this session; wait for it to finish or send session/cancel first',
            data: { reason: 'turn_in_progress', sessionId },
          },
        });
      }
      return;
    }

    let content = extractPromptText(params && params.prompt);
    // systemPrompt is emulated by prefixing the first prompt after
    // session/new|resume|load (ZCode has no system-prompt field). If
    // session/send fails the prompt is retried with the prefix intact.
    const shouldApplySystemPrompt = !!(session.systemPromptText && !session.systemPromptApplied);
    if (shouldApplySystemPrompt) {
      content = content ? `${session.systemPromptText}\n\n${content}` : session.systemPromptText;
    }
    session.streamed = false;
    session.announcedTools.clear();

    let pendingEntry = null;
    const inputId = `acp-input-${++promptInputSeq}`;
    const turnPromise = new Promise((resolve, reject) => {
      pendingEntry = { resolve, reject, inputId, turnId: null };
      session.pending = pendingEntry;
    });

    try {
      await sendPromptWithBusyRetry(sessionId, session, pendingEntry, content, inputId);
      if (shouldApplySystemPrompt) session.systemPromptApplied = true;
    } catch (err) {
      if (session.pending !== pendingEntry) {
        // Cancelled/closed/teardown replaced pending while a busy retry was
        // in flight: that path already resolved this entry as cancelled, so
        // emit its result instead of a stale -32603 error.
        try {
          const result = await turnPromise;
          if (id !== undefined) {
            acpSend({ jsonrpc: '2.0', id, result });
          }
        } catch (turnErr) {
          if (id !== undefined) {
            acpSend({ jsonrpc: '2.0', id, error: { code: -32603, message: turnErr.message || String(turnErr) } });
          }
        }
        return;
      }
      session.pending = null;
      if (id !== undefined) {
        acpSend({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message || String(err) } });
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
        acpSend({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message || String(err) } });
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
      markPendingCancelled(session, p);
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
      const session = sessions.get(sessionId);
      if (session) {
        if (session.refreshTimer) clearTimeout(session.refreshTimer);
        // ACP: closing a session behaves as if session/cancel was called.
        if (session.pending) {
          const p = session.pending;
          markPendingCancelled(session, p);
          session.pending = null;
          zcode.request('session/stop', { sessionId }).catch(() => {});
          p.resolve({ stopReason: 'cancelled' });
        }
      }
      sessions.delete(sessionId);
      zcode.offEvents(sessionId);
      const closedAcpId = toAcpSessionId(sessionId);
      acpToNative.delete(closedAcpId);
      nativeToAcp.delete(sessionId);
      await zcode.request('session/close', { sessionId }).catch(() => {});
    }
    if (id !== undefined) {
      acpSend({ jsonrpc: '2.0', id, result: {} });
    }
    return;
  }

  if (method === 'session/list') {
    try {
      await zcode.ready;
      if (params !== undefined && params !== null && (typeof params !== 'object' || Array.isArray(params))) {
        throw new AcpError(-32602, 'params must be an object');
      }
      const request = params && typeof params === 'object' ? params : {};
      // ZCode session/list has no pagination (response carries only
      // `sessions`, no total/nextCursor), so cursor pagination is unsupported;
      // reject a cursor explicitly instead of silently ignoring it.
      if (request.cursor !== undefined && request.cursor !== null && request.cursor !== '') {
        throw new AcpError(-32602, 'session/list does not support cursor pagination: ZCode session/list returns no cursor');
      }
      const sessions = await listStandardSessions(request);
      if (id !== undefined) {
        acpSend({ jsonrpc: '2.0', id, result: { sessions } });
      }
    } catch (err) {
      log('session/list failed:', err && err.message ? err.message : String(err));
      sendAcpError(id, err, -32603);
    }
    return;
  }

  if (method === 'session/fork') {
    try {
      await zcode.ready;
      const sessionId = params && params.sessionId;
      const source = sessions.get(sessionId);
      if (!source) throw new AcpError(-32002, `unknown session: ${sessionId}`);
      // ACP: with a cursorId fork exactly there; without one fork at the
      // latest position and do not reject only for the missing id.
      let cursor = null;
      if (params && params.cursorId !== undefined && params.cursorId !== null) {
        const cursorId = requireNonEmptyString(method, 'cursorId', params.cursorId);
        cursor = source.cursors.find((c) => c.cursorId === cursorId) || null;
        if (!cursor) throw new AcpError(-32602, `${method}: cursorId "${cursorId.slice(0, 64)}" was not announced on this session`);
      } else {
        cursor = source.cursors.length > 0 ? source.cursors[source.cursors.length - 1] : null;
      }
      if (!cursor) throw new AcpError(-32602, `${method}: the session has no completed turn to fork from`);
      if (source.pending) throw new AcpError(-32602, `${method}: cannot fork while a prompt is running on the session`);
      const forked = await zcode.request('session/fork', { sessionId, target: forkTargetForCursor(cursor) });
      // cwd / additionalDirectories / mcpServers / systemPrompt / configOptions
      // on the request are not applied: a ZCode fork inherits the source's
      // workspace and settings. cwd is only remembered for zcode/generateText.
      const { forkedId, state } = await openForkedSession(source, forked, {
        cwd: (params && params.cwd) || source.cwd || null,
        systemPromptText: null,
      });
      log(`session/fork: ${sessionId} -> ${forkedId} at ${cursor.cursorId}`);
      if (id !== undefined) {
        acpSend({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId: forkedId,
            modes: buildSessionModes(state),
            configOptions: buildConfigOptions(state),
          },
        });
      }
    } catch (err) {
      log('session/fork failed:', err && err.message ? err.message : String(err));
      sendAcpError(id, err, -32603);
    }
    return;
  }

  if (method === 'session/rewind') {
    // ZCode has no rewind RPC; ACP rewind ("the session keeps its ID") is
    // implemented as a fork at the cursor whose native id replaces the old
    // one under the same ACP id.
    try {
      await zcode.ready;
      const sessionId = params && params.sessionId;
      const session = sessions.get(sessionId);
      if (!session) throw new AcpError(-32002, `unknown session: ${sessionId}`);
      const cursorId = requireNonEmptyString(method, 'cursorId', params && params.cursorId);
      const cursor = session.cursors.find((c) => c.cursorId === cursorId);
      if (!cursor) {
        throw new AcpError(-32602, `${method}: cursorId "${cursorId.slice(0, 64)}" was not announced on this session or no longer exists`);
      }
      // Rewinding to the latest cursor is a no-op: nothing after it to drop.
      if (session.cursors[session.cursors.length - 1] === cursor && !session.pending) {
        if (id !== undefined) acpSend({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      // A running turn is cancelled first, as session/cancel would.
      if (session.pending) {
        const p = session.pending;
        markPendingCancelled(session, p);
        session.pending = null;
        await zcode.request('session/stop', { sessionId }).catch(() => {});
        p.resolve({ stopReason: 'cancelled' });
        await sleepMs(300);
      }
      const acpId = toAcpSessionId(sessionId);
      const forked = await zcode.request('session/fork', { sessionId, target: forkTargetForCursor(cursor) });
      const keptCursors = session.cursors.slice(0, session.cursors.indexOf(cursor) + 1);
      const cursorSeq = session.cursorSeq;
      const cwd = session.cwd;
      // A systemPrompt that was already folded into a prompt is part of the
      // kept history and must not be prefixed again after the rewind.
      const systemPromptText = session.systemPromptApplied ? null : session.systemPromptText;
      zcode.offEvents(sessionId);
      teardownSessionState(sessionId, session, {});
      sessions.delete(sessionId);
      nativeToAcp.delete(sessionId);
      const { forkedId, state } = await openForkedSession(session, forked, { cwd, systemPromptText });
      // ACP: history after the cursor is gone, so are its cursors; the kept
      // ones stay addressable under the same ids.
      state.cursors = keptCursors;
      state.cursorSeq = cursorSeq;
      acpToNative.set(acpId, forkedId);
      nativeToAcp.set(forkedId, acpId);
      log(`session/rewind: acp ${acpId} native ${sessionId} -> ${forkedId} at ${cursorId}`);
      // ACP: session_rewound goes out before the response, and only to a
      // Client that advertised session.rewind.
      if (clientWantsRewind()) {
        acpUpdate(forkedId, { sessionUpdate: 'session_rewound', cursorId });
      }
      if (id !== undefined) acpSend({ jsonrpc: '2.0', id, result: {} });
    } catch (err) {
      log('session/rewind failed:', err && err.message ? err.message : String(err));
      sendAcpError(id, err, -32603);
    }
    return;
  }

  if (method === 'session/set_title' || method === 'session/delete') {
    // ZCode Protocol 0.18.4 app-server exposes no session rename or delete
    // API (rename/archive only exist in desktop-only appControl/v4 methods),
    // so these capabilities are not advertised in initialize and the methods
    // are rejected explicitly instead of answering with a fake success.
    if (id !== undefined) {
      acpSend({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `${method} is not supported by zcode-acp: ZCode Protocol has no session rename/delete API`,
        },
      });
    }
    return;
  }

  if (ZCODE_EXTENSION_METHODS.has(method)) {
    await handleZCodeExtension(id, method, params);
    return;
  }

  if (method === 'zcode/listSessions') {
    try {
      await zcode.ready;
      const result = await zcode.request('session/list', buildSessionListParams(params));
      const sessions = result && Array.isArray(result.sessions)
        ? result.sessions.map(pickSessionSummary).filter(Boolean)
        : [];
      if (id !== undefined) {
        acpSend({ jsonrpc: '2.0', id, result: { sessions } });
      }
    } catch (err) {
      log('zcode/listSessions failed:', err && err.message ? err.message : String(err));
      if (id !== undefined) {
        acpSend({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message || String(err) } });
      }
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
