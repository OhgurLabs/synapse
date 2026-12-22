// Bind-host parsing for the daemon listen socket.
//
// Unset or blank means "do not pass a host", which preserves Node's
// historical server.listen(port) behaviour. A set value is a hostname or IP
// only — never a URL, scheme, or port.
//
// Ambiguous numeric forms are rejected before hostname fallback. Node's
// resolver maps several of them (0, 0.0.0, decimal and hex integers) onto
// 0.0.0.0. Only canonical net.isIP addresses, or DNS names whose TLD and
// labels are not all-numeric, are accepted.

import { isIP } from 'node:net';

const HOSTNAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const HEX_LABEL = /^0x[0-9a-f]+$/i;
const DIGIT_LABEL = /^[0-9]+$/;

function isAmbiguousNumericHost(host) {
  const labels = host.split('.');
  if (labels.some((label) => HEX_LABEL.test(label))) return true;
  return labels.length > 0 && labels.every((label) => DIGIT_LABEL.test(label));
}

function isDnsHostname(host) {
  if (!HOSTNAME.test(host)) return false;
  const labels = host.split('.');
  // TLD must contain a letter. All-numeric labels were already rejected.
  return /[A-Za-z]/.test(labels[labels.length - 1]);
}

export function parseBindHost(raw) {
  if (raw === undefined || raw === null) return null;
  const value = String(raw).trim();
  if (value === '') return null;
  if (value.length > 253 || /[\s/?#\\@%]/.test(value) || value.includes('://')) {
    throw new Error(`SYNAPSE_BIND_HOST ${JSON.stringify(value)} is not a bind address`);
  }
  let bare = value;
  if (bare.startsWith('[') && bare.endsWith(']') && bare.length > 2) {
    bare = bare.slice(1, -1);
  }
  if (bare.includes(':') && isIP(bare) === 0) {
    throw new Error(`SYNAPSE_BIND_HOST ${JSON.stringify(value)} is not a bind address`);
  }
  // Canonical IPv4/IPv6 only. 0.0.0.0 is canonical; 0 and 0.0.0 are not.
  if (isIP(bare) !== 0) return bare;
  if (isAmbiguousNumericHost(bare)) {
    throw new Error(`SYNAPSE_BIND_HOST ${JSON.stringify(value)} is not a bind address`);
  }
  if (!value.includes(':') && isDnsHostname(value)) return value;
  throw new Error(`SYNAPSE_BIND_HOST ${JSON.stringify(value)} is not a bind address`);
}

/** Arguments for server.listen, excluding the listening callback. */
export function resolveListenArgs(port, bindHost) {
  if (bindHost == null || bindHost === '') return [port];
  return [port, bindHost];
}

/** Host label for the startup log. Unset stays "localhost", matching the old URL. */
export function formatListenHost(bindHost) {
  if (bindHost == null || bindHost === '') return 'localhost';
  return bindHost.includes(':') ? `[${bindHost}]` : bindHost;
}
