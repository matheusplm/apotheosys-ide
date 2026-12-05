'use strict';

// Mapped Windows drives are user-specific: never guess that X: means the WSL root.
function mappingsFromEnv() {
  try { return JSON.parse(process.env.APO_PATH_MAPPINGS || '{}'); } catch { return {}; }
}

function normalizeText(value, mappings = mappingsFromEnv(), platform = process.platform) {
  const text = String(value || '');
  if (platform !== 'linux') return text;
  let out = text.replace(/\\\\wsl(?:\$|\.localhost)\\([^\\\s]+)\\([^\s`"'<>]*)/gi, (original, distro, rest) =>
    distro.toLowerCase() === String(process.env.WSL_DISTRO_NAME || '').toLowerCase() ? '/' + rest.replace(/\\/g, '/') : original);
  for (const [drive, root] of Object.entries(mappings || {})) {
    if (!/^[a-z]:$/i.test(drive) || typeof root !== 'string' || !root.startsWith('/')) continue;
    const re = new RegExp('\\b' + drive + '[\\\\/]([^\\s`"\'<>]*)', 'gi');
    out = out.replace(re, (_, rest) => root.replace(/\/$/, '') + '/' + rest.replace(/\\/g, '/'));
  }
  return out;
}

module.exports = { normalizeText, mappingsFromEnv };
