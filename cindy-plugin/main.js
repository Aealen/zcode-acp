/*
 * ZCode ACP plugin logic page (browser sandbox, launch: resident).
 * Detects local ZCode installation via Node worker and publishes harness availability via PUT /harnesses.
 */
(function () {
  'use strict';

  var HARNESS_ID = 'zcode';
  var DETECT_TIMEOUT_MS = 20000;
  var MODES = ['default', 'acceptEdits', 'auto', 'plan'];
  var locale = 'en';
  var inflight = null;

  function pickLocale(ctx) {
    var raw = ctx && (ctx.locale || ctx.language);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : locale;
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
        if (resp && resp.ok && resp.result) {
          return publish(resp.result);
        }
        return publish({
          available: false,
          reason: 'detect-failed',
          message: (resp && resp.message) || 'Failed to detect ZCode.',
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
        detectAndPublish();
      }
    });
  }

  detectAndPublish();
})();
