'use strict';

// Encode/decode ZCode model references as a single ACP config option value.
// Format: `${providerId}/${modelId}`. providerId (e.g. "builtin:bigmodel")
// may contain ':' but never '/', so splitting on the first '/' round-trips
// losslessly (modelId keeps anything after the first '/', including slashes).
// These helpers are shared by zcode-acp.cjs, resolve-zcode.cjs and tests so
// the wire format has a single definition.

function encodeModelValue(ref) {
  if (!ref || typeof ref !== 'object') return null;
  if (typeof ref.providerId !== 'string' || ref.providerId === '') return null;
  if (typeof ref.modelId !== 'string' || ref.modelId === '') return null;
  if (ref.providerId.includes('/')) return null;
  return `${ref.providerId}/${ref.modelId}`;
}

function parseModelValue(str) {
  if (typeof str !== 'string') return null;
  const idx = str.indexOf('/');
  if (idx <= 0 || idx === str.length - 1) return null;
  return { providerId: str.slice(0, idx), modelId: str.slice(idx + 1) };
}

module.exports = { encodeModelValue, parseModelValue };
