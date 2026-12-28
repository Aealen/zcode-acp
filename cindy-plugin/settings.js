(function () {
  'use strict';
  var select = document.getElementById('defaultModel');
  var saveButton = document.getElementById('save');
  var refreshButton = document.getElementById('refresh');
  var status = document.getElementById('status');
  var SETTINGS_CHANNEL = 'zcode-acp-settings';

  function setStatus(text) {
    if (status) status.textContent = text || '';
  }

  function loadKv() {
    return fetch('/kv')
      .then(function (res) { return res && res.ok ? res.json() : {}; })
      .then(function (cfg) { return cfg && typeof cfg === 'object' ? cfg : {}; })
      .catch(function () { return {}; });
  }

  function loadModels() {
    setStatus('');
    return fetch('/harnesses')
      .then(function (res) { return res && res.ok ? res.json() : null; })
      .then(function (data) {
        var list = data && Array.isArray(data.harnesses) ? data.harnesses : (Array.isArray(data) ? data : []);
        var zcode = null;
        for (var i = 0; i < list.length; i++) {
          if (list[i] && list[i].id === 'zcode') { zcode = list[i]; break; }
        }
        var models = zcode && Array.isArray(zcode.models) ? zcode.models : [];
        var current = select.value;
        while (select.firstChild) select.removeChild(select.firstChild);
        var follow = document.createElement('option');
        follow.value = '';
        follow.textContent = '跟随 ZCode 默认模型';
        select.appendChild(follow);
        for (var j = 0; j < models.length; j++) {
          var m = models[j];
          if (!m || typeof m.id !== 'string' || !m.id) continue;
          var opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = (typeof m.group === 'string' && m.group ? m.group + ' / ' : '') + (m.name || m.id);
          select.appendChild(opt);
        }
        if (current) select.value = current;
        else if (zcode && zcode.models && zcode.models.length === 0) {
          setStatus('未读取到模型列表，请点击刷新或先打开模型选择器');
        }
      })
      .catch(function () {
        setStatus('读取模型列表失败');
      });
  }

  function save() {
    setStatus('保存中…');
    loadKv().then(function (cfg) {
      var next = {};
      for (var key in cfg) {
        if (Object.prototype.hasOwnProperty.call(cfg, key)) next[key] = cfg[key];
      }
      if (select.value) next.defaultModel = select.value;
      else delete next.defaultModel;
      return fetch('/kv', {
        method: 'PUT',
        body: JSON.stringify(next),
      }).then(function (res) {
        if (!res || !res.ok) throw new Error('save failed');
        setStatus('已保存');
        if (typeof BroadcastChannel !== 'undefined') {
          try {
            new BroadcastChannel(SETTINGS_CHANNEL).postMessage({ type: 'default-model-changed', defaultModel: select.value || '' });
          } catch (err) {
            // ignore; settings file sync is best-effort
          }
        }
      });
    }).catch(function () {
      setStatus('保存失败，请重试');
    });
  }

  if (refreshButton) refreshButton.addEventListener('click', function () { loadModels(); });
  if (saveButton) saveButton.addEventListener('click', save);
  loadKv().then(function (cfg) {
    if (typeof cfg.defaultModel === 'string') select.value = cfg.defaultModel;
    return loadModels();
  }).then(function () {
    return loadKv();
  }).then(function (cfg) {
    if (typeof cfg.defaultModel === 'string') select.value = cfg.defaultModel;
  });
})();
