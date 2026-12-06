// Byte, hex, amount and address helpers shared by the service worker and the pages.

import { keccak_256 } from './vendor.js';

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

export const utf8 = (s) => enc.encode(s);
export const fromUtf8 = (b) => dec.decode(b);

export function toHex(bytes) {
  let s = '0x';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export function fromHex(hex, what = 'value') {
  if (typeof hex !== 'string') throw new TypeError(`${what} must be a hex string`);
  const h = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (h.length % 2 || !/^[0-9a-fA-F]*$/.test(h)) throw new TypeError(`${what} is not valid hex`);
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}

export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export const keccak = (b) => keccak_256(b);
export const isHexData = (s) => typeof s === 'string' && /^0x([0-9a-fA-F]{2})*$/.test(s);

/** JSON-RPC quantity, decimal string, number or bigint -> bigint (>= 0). */
export function big(v, what = 'value') {
  if (typeof v === 'bigint') {
    if (v < 0n) throw new RangeError(`${what} must not be negative`);
    return v;
  }
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v < 0) throw new RangeError(`${what} must be a whole number`);
    return BigInt(v);
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^0x[0-9a-fA-F]+$/.test(s)) return BigInt(s);
    if (/^[0-9]+$/.test(s)) return BigInt(s);
  }
  throw new TypeError(`${what} is not a valid number`);
}

export const qty = (n) => `0x${BigInt(n).toString(16)}`;

// ------------------------------------------------------------------ addresses

export const isAddress = (s) => typeof s === 'string' && /^0x[0-9a-fA-F]{40}$/.test(s);

/** EIP-55 checksum. */
export function checksum(addr) {
  if (!isAddress(addr)) throw new TypeError(`${addr} is not an address`);
  const lower = addr.slice(2).toLowerCase();
  const hash = toHex(keccak(utf8(lower))).slice(2);
  let out = '0x';
  for (let i = 0; i < 40; i++) out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  return out;
}

/** True when the address is all-lower, all-upper or correctly checksummed. */
export function checksumOk(addr) {
  if (!isAddress(addr)) return false;
  const body = addr.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return true;
  return checksum(addr) === addr;
}

export const short = (a, n = 4) => (a && a.length > 2 * n + 4 ? `${a.slice(0, n + 2)}…${a.slice(-n)}` : a || '');
export const sameAddr = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

// ------------------------------------------------------------------ amounts (18 decimals)

const WEI = 10n ** 18n;

/** "1.5" -> 1500000000000000000n. Throws on anything else. */
export function parseKsr(text) {
  const s = String(text ?? '').trim().replace(/,/g, '');
  if (!/^\d*(\.\d*)?$/.test(s) || s === '' || s === '.') throw new Error('Enter an amount, for example 0.5');
  const [i, f = ''] = s.split('.');
  if (f.length > 18) throw new Error('At most 18 decimals.');
  return BigInt(i || '0') * WEI + BigInt((f + '0'.repeat(18)).slice(0, 18));
}

/** 1500000000000000000n -> "1.5" (all significant decimals, or at most maxDecimals). */
export function formatKsr(wei, maxDecimals = 18) {
  const v = BigInt(wei);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const i = a / WEI;
  let f = (a % WEI).toString().padStart(18, '0').slice(0, maxDecimals).replace(/0+$/, '');
  let txt = i.toLocaleString('en-US') + (f ? `.${f}` : '');
  if (txt === '0' && a > 0n) txt = `<0.${'0'.repeat(Math.max(0, maxDecimals - 1))}1`;
  return (neg ? '-' : '') + txt;
}

export function formatGwei(wei) {
  const g = Number(BigInt(wei)) / 1e9;
  if (g === 0) return '0';
  if (g < 0.0001) return '<0.0001';
  return g.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

export function errorMessage(e) {
  if (!e) return 'Unknown error';
  return e.message || String(e);
}
