'use strict';

const readline = require('node:readline');
const { probeZCode } = require('./resolve-zcode.cjs');

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (req.id === undefined) return;

  try {
    if (req.method === 'detect') {
      const info = probeZCode();
      const isZh = typeof req.params?.locale === 'string' && req.params.locale.toLowerCase().startsWith('zh');
      if (info.available) {
        reply({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            available: true,
            version: info.version,
          },
        });
      } else {
        reply({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            available: false,
            reason: info.reason,
            message: isZh && info.zhMessage ? info.zhMessage : info.message,
          },
        });
      }
      return;
    }

    reply({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  } catch (err) {
    reply({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32603, message: err && err.message ? err.message : String(err) },
    });
  }
});
