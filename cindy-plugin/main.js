/*
 * ZCode ACP plugin logic page (browser sandbox, launch: resident).
 * Detects local ZCode installation via Node worker and publishes harness availability via PUT /harnesses.
 */
(function () {
  'use strict';

  var HARNESS_ID = 'zcode';
  var DETECT_TIMEOUT_MS = 20000;
  var LIST_MODELS_TIMEOUT_MS = 30000;
  var MAX_PUBLISHED_MODELS = 200;
  var MODES = ['default', 'acceptEdits', 'auto', 'plan'];
  var SETTINGS_CHANNEL = 'zcode-acp-settings';
  var locale = 'en';
  var inflight = null;
  var defaultModelInflight = null;

  // Mirror the default model chosen on the plugin settings page (/kv) into
  // the shared settings file read by zcode-acp.cjs when creating a session.
  function syncDefaultModel() {
    if (typeof cindy === 'undefined' || !cindy.node || typeof cindy.node.request !== 'function') {
      return Promise.resolve();
    }
    if (defaultModelInflight) return defaultModelInflight;
    defaultModelInflight = fetch('/kv')
      .then(function (res) {
        return res && res.ok ? res.json() : {};
      })
      .then(function (cfg) {
        var model = cfg && typeof cfg.defaultModel === 'string' ? cfg.defaultModel : '';
        return cindy.node.request({
          method: 'setDefaultModel',
          params: { model: model },
          timeoutMs: 5000,
        });
      })
      .catch(function () {
        return null;
      })
      .finally(function () {
        defaultModelInflight = null;
      });
    return defaultModelInflight;
  }

  function pickLocale(ctx) {
    var raw = ctx && (ctx.locale || ctx.language);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : locale;
  }

  // Map worker listModels output to the harness contract:
  // models: [{id, name, description?, group?}] with at most 200 entries.
  // id must equal the ACP model config option value ("providerId/modelId").
  function mapModels(models) {
    if (!Array.isArray(models)) return null;
    var out = [];
    for (var i = 0; i < models.length && out.length < MAX_PUBLISHED_MODELS; i++) {
      var m = models[i];
      if (!m || typeof m.id !== 'string' || !m.id || typeof m.name !== 'string' || !m.name) continue;
      var entry = { id: m.id, name: m.name };
      if (typeof m.description === 'string' && m.description) entry.description = m.description;
      if (typeof m.group === 'string' && m.group) entry.group = m.group;
      out.push(entry);
    }
    return out;
  }

  // Best-effort model listing: a failure or an empty list leaves the harness
  // entry without a `models` field (host then shows the engine-reported model)
  // and never blocks availability.
  function listModelsOrEmpty() {
    if (typeof cindy === 'undefined' || !cindy.node || typeof cindy.node.request !== 'function') {
      return Promise.resolve(null);
    }
    return cindy.node
      .request({ method: 'listModels', params: {}, timeoutMs: LIST_MODELS_TIMEOUT_MS })
      .then(function (resp) {
        if (!resp || !resp.ok || !resp.result) return null;
        return mapModels(resp.result.models);
      })
      .catch(function () {
        return null;
      });
  }

  function buildHarnessEntry(result) {
    if (result && result.available) {
      var entry = {
        id: HARNESS_ID,
        available: true,
        modes: MODES,
        defaultMode: 'default',
      };
      if (typeof result.version === 'string' && result.version) {
        entry.version = result.version.slice(0, 64);
      }
      if (Array.isArray(result.models) && result.models.length > 0) {
        entry.models = result.models;
      }
      return entry;
    }
    return {
      id: HARNESS_ID,
      available: false,
      reason: (result && result.reason) || 'not-installed',
      message: (result && result.message) || 'ZCode is not available on this computer.',
    };
  }

  function publish(result) {
    return fetch('/harnesses', {
      method: 'PUT',
      body: JSON.stringify({ harnesses: [buildHarnessEntry(result)] }),
    }).catch(function () {
      return null;
    });
  }

  function detectAndPublish() {
    if (inflight) return inflight;
    inflight = Promise.resolve()
      .then(function () {
        return cindy.node.request({
          method: 'detect',
          params: { locale: locale },
          timeoutMs: DETECT_TIMEOUT_MS,
        });
      })
      .then(function (resp) {
        if (!(resp && resp.ok && resp.result)) {
          return publish({
            available: false,
            reason: 'detect-failed',
            message: (resp && resp.message) || 'Failed to detect ZCode.',
          });
        }
        if (!resp.result.available) {
          return publish(resp.result);
        }
        return listModelsOrEmpty().then(function (models) {
          if (models && models.length > 0) {
            resp.result.models = models;
          }
          return publish(resp.result);
        });
      })
      .catch(function (err) {
        return publish({
          available: false,
          reason: 'detect-failed',
          message: (err && err.message) || 'Failed to detect ZCode.',
        });
      })
      .finally(function () {
        inflight = null;
      });
    return inflight;
  }

  if (typeof cindy !== 'undefined' && typeof cindy.onHostMessage === 'function') {
    cindy.onHostMessage(function (msg) {
      if (!msg) return;
      if (msg.type === 'host-context-changed' && msg.context) {
        locale = pickLocale(msg.context);
        return;
      }
      if (msg.type === 'harnesses-refresh-requested') {
        syncDefaultModel();
        detectAndPublish();
      }
    });
  }

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      var settingsChannel = new BroadcastChannel(SETTINGS_CHANNEL);
      settingsChannel.onmessage = function (ev) {
        if (ev && ev.data && ev.data.type === 'default-model-changed') {
          syncDefaultModel();
        }
      };
    } catch (err) {
      // BroadcastChannel is optional; settings sync also runs on plugin startup.
    }
  }

  syncDefaultModel();
  detectAndPublish();
})();
