// Ksarovar post-quantum keys, transactions and messages (ML-DSA-44, FIPS 204).
//
// Same formats as the Ksarovar node and tools (execution/geth/core/types/tx_pq.go,
// tools/cmd/ksr-wallet in QuantumProofLedger-Core):
//
//   key      = ML-DSA-44.KeyGen(seed)            seed: 32 bytes (the "private key")
//   address  = keccak256(publicKey)[12:]
//   sighash  = keccak256(0x10 || rlp([chainId, nonce, tip, maxFee, gas, to, value, data, accessList, publicKey]))
//   tx sig   = ML-DSA-44.Sign(sk, sighash, context = "ksarovar/tx/v1")
//   raw tx   = 0x10 || rlp([...fields, publicKey, signature])
//   message  = "\x19Ksarovar Signed Message:\n" || len(msg) || msg, signed with the empty context
//              (what the VERIFY_MLDSA44 precompile 0x12 checks)
//
// Accounts made from the recovery phrase (this wallet's own scheme, documented in README.md):
//   bip39Seed = BIP-39 seed of the phrase (PBKDF2-SHA512, empty passphrase)
//   seed[i]   = HMAC-SHA256(key = bip39Seed, msg = "ksarovar/ml-dsa-44/account/" || i)

import { ml_dsa44, hmac, sha256, generateMnemonic, validateMnemonic, mnemonicToSeed, wordlist } from './vendor.js';
import { big, checksum, concat, fromHex, isAddress, isHexData, keccak, toHex, utf8 } from './util.js';

export const PQ_TX_TYPE = 0x10;
export const TX_CONTEXT = utf8('ksarovar/tx/v1');
export const MESSAGE_PREFIX = '\x19Ksarovar Signed Message:\n';
export const MAX_MESSAGE_BYTES = 64 * 1024;
export const PUBLIC_KEY_BYTES = 1312;
export const SIGNATURE_BYTES = 2420;
export const VERIFY_PRECOMPILE = '0x0000000000000000000000000000000000000012';
const HD_LABEL = 'ksarovar/ml-dsa-44/account/';

// ------------------------------------------------------------------ keys

export const addressOf = (publicKey) => checksum(toHex(keccak(publicKey).slice(12)));

export function parseSeed(text) {
  const s = String(text ?? '').trim();
  const hex = s.startsWith('0x') || s.startsWith('0X') ? s.slice(2) : s;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('A private key (seed) is 64 hex characters, with or without 0x.');
  return `0x${hex.toLowerCase()}`;
}

export function keyFromSeed(seedHex) {
  const { publicKey, secretKey } = ml_dsa44.keygen(fromHex(parseSeed(seedHex)));
  if (publicKey.length !== PUBLIC_KEY_BYTES) throw new Error('Unexpected ML-DSA-44 public key size.');
  return { publicKey, secretKey, address: addressOf(publicKey) };
}

export const newSeed = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

// ------------------------------------------------------------------ recovery phrase

export const newMnemonic = () => generateMnemonic(wordlist, 256); // 24 words, 256-bit entropy

export function normalizeMnemonic(text) {
  return String(text ?? '').trim().toLowerCase().split(/\s+/).join(' ');
}

export function checkMnemonic(text) {
  const m = normalizeMnemonic(text);
  const n = m ? m.split(' ').length : 0;
  if (![12, 15, 18, 21, 24].includes(n)) throw new Error(`A recovery phrase has 12 to 24 words; this one has ${n}.`);
  if (!validateMnemonic(m, wordlist)) throw new Error('This is not a valid recovery phrase (a word is misspelled or the order is wrong).');
  return m;
}

export const mnemonicSeed = async (mnemonic) => toHex(await mnemonicToSeed(checkMnemonic(mnemonic)));

export function deriveSeed(bip39SeedHex, index) {
  if (!Number.isSafeInteger(index) || index < 0) throw new RangeError('bad account index');
  return toHex(hmac(sha256, fromHex(bip39SeedHex), utf8(`${HD_LABEL}${index}`)));
}

// ------------------------------------------------------------------ RLP

function rlpLength(len, offset) {
  if (len < 56) return Uint8Array.of(offset + len);
  const bytes = [];
  for (let n = len; n > 0; n = Math.floor(n / 256)) bytes.unshift(n % 256);
  return Uint8Array.of(offset + 55 + bytes.length, ...bytes);
}

export function rlp(item) {
  if (Array.isArray(item)) {
    const body = concat(...item.map(rlp));
    return concat(rlpLength(body.length, 0xc0), body);
  }
  const b = item instanceof Uint8Array ? item : fromHex(item);
  if (b.length === 1 && b[0] < 0x80) return b;
  return concat(rlpLength(b.length, 0x80), b);
}

/** Minimal big-endian bytes (0 -> empty), as RLP wants integers. */
function intBytes(v) {
  let n = big(v);
  const out = [];
  while (n > 0n) {
    out.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  return Uint8Array.from(out);
}

// ------------------------------------------------------------------ transactions

function txFields(tx, publicKey) {
  if (tx.to != null && !isAddress(tx.to)) throw new Error(`"to" is not an address: ${tx.to}`);
  if (!isHexData(tx.data ?? '0x')) throw new Error('"data" must be 0x-prefixed hex.');
  return [
    intBytes(tx.chainId),
    intBytes(tx.nonce),
    intBytes(tx.maxPriorityFeePerGas),
    intBytes(tx.maxFeePerGas),
    intBytes(tx.gas),
    tx.to ? fromHex(tx.to) : new Uint8Array(0),
    intBytes(tx.value ?? 0n),
    fromHex(tx.data ?? '0x'),
    [], // access list (not used)
    publicKey,
  ];
}

export function txSigHash(tx, publicKey) {
  return keccak(concat(Uint8Array.of(PQ_TX_TYPE), rlp(txFields(tx, publicKey))));
}

/** Signs a complete transaction. Returns { raw, hash, from, size, sighash, signature }. */
export function signTx(key, tx) {
  if (big(tx.chainId) <= 0n) throw new Error('chainId must be set');
  if (big(tx.gas) === 0n) throw new Error('gas must be set');
  const fields = txFields(tx, key.publicKey);
  const sighash = keccak(concat(Uint8Array.of(PQ_TX_TYPE), rlp(fields)));
  const signature = ml_dsa44.sign(sighash, key.secretKey, { context: TX_CONTEXT });
  if (signature.length !== SIGNATURE_BYTES) throw new Error('Unexpected ML-DSA-44 signature size.');
  // Self-check: never send a signature we cannot verify ourselves.
  if (!ml_dsa44.verify(signature, sighash, key.publicKey, { context: TX_CONTEXT })) {
    throw new Error('Signature self-check failed; nothing was sent.');
  }
  const raw = concat(Uint8Array.of(PQ_TX_TYPE), rlp([...fields, signature]));
  return { raw: toHex(raw), hash: toHex(keccak(raw)), from: key.address, size: raw.length, sighash: toHex(sighash), signature };
}

// ------------------------------------------------------------------ messages

/** Text, or 0x-hex bytes, -> 0x-hex bytes. */
export function messageToHex(m) {
  if (typeof m !== 'string') throw new Error('The message must be a string (text or 0x hex).');
  return isHexData(m) ? m.toLowerCase() : toHex(utf8(m));
}

export function personalMessage(msg) {
  return concat(utf8(`${MESSAGE_PREFIX}${msg.length}`), msg);
}

export function signPersonalMessage(key, msgHex) {
  const msg = fromHex(msgHex, 'message');
  if (msg.length > MAX_MESSAGE_BYTES) throw new Error('The message is longer than 64 KiB.');
  const m = personalMessage(msg);
  const signature = ml_dsa44.sign(m, key.secretKey);
  if (!ml_dsa44.verify(signature, m, key.publicKey)) throw new Error('Signature self-check failed.');
  return {
    address: key.address,
    publicKey: toHex(key.publicKey),
    signature: toHex(signature),
    message: toHex(m),
    precompileInput: toHex(concat(key.publicKey, signature, m)),
  };
}

export function verifyPersonalMessage(address, msgHex, publicKeyHex, signatureHex) {
  const pk = fromHex(publicKeyHex, 'publicKey');
  const sig = fromHex(signatureHex, 'signature');
  const msg = fromHex(msgHex, 'message');
  if (!isAddress(address) || pk.length !== PUBLIC_KEY_BYTES || sig.length !== SIGNATURE_BYTES) return false;
  if (addressOf(pk).toLowerCase() !== address.toLowerCase()) return false;
  try {
    return ml_dsa44.verify(sig, personalMessage(msg), pk);
  } catch {
    return false;
  }
}
