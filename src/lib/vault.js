// Password encryption: the wallet vault, and ksarovar-pq-keystore files.
//
// Both use scrypt (memory-hard) + AES-256-GCM. A 256-bit symmetric key keeps a
// 128-bit margin against Grover's algorithm on a quantum computer.
//
// Vault (chrome.storage.local "vault"), this wallet's own format:
//   { version: 1, kdf: "scrypt", n, r, p, salt, nonce, ciphertext }   AAD "ksarovar-wallet-vault/1"
//
// Keystore files: the format of tools/internal/pqkeystore (ksr-keygen, ksr-wallet,
// the repo's wallet), so keys move freely between them:
//   AAD = "ksarovar-pq-keystore/1|ML-DSA-44|<lower-case address>"

import { scryptAsync } from './vendor.js';
import { fromHex, fromUtf8, toHex, utf8 } from './util.js';
import { keyFromSeed, parseSeed } from './pq.js';

export const VAULT_SCRYPT_N = 1 << 17; // ~128 MiB, about a second
export const KEYSTORE_SCRYPT_N = 1 << 18; // pqkeystore.StandardScryptN
const MAX_SCRYPT_N = 1 << 18;
const VAULT_AAD = utf8('ksarovar-wallet-vault/1');

export async function scryptKey(password, saltBytes, n, r = 8, p = 1) {
  return scryptAsync(utf8(password), saltBytes, { N: n, r, p, dkLen: 32, asyncTick: 25 });
}

async function aes(keyBytes) {
  return crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function seal(keyBytes, nonce, plain, aad) {
  const k = await aes(keyBytes);
  return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, k, plain));
}

async function open(keyBytes, nonce, sealed, aad) {
  const k = await aes(keyBytes);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, k, sealed));
}

// ------------------------------------------------------------------ vault

/** Creates the key material for a new vault from a password. */
export async function newVaultKey(password) {
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const key = await scryptKey(password, salt, VAULT_SCRYPT_N);
  return { key: toHex(key), params: { kdf: 'scrypt', n: VAULT_SCRYPT_N, r: 8, p: 1, salt: toHex(salt) } };
}

/** Encrypts the vault contents with an already derived key (fresh nonce each time). */
export async function sealVault(keyHex, params, contents) {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = await seal(fromHex(keyHex), nonce, utf8(JSON.stringify(contents)), VAULT_AAD);
  return { version: 1, ...params, nonce: toHex(nonce), ciphertext: toHex(ct) };
}

/** Returns { contents, key } or throws "Wrong password.". */
export async function openVault(vault, password) {
  if (!vault || vault.version !== 1 || vault.kdf !== 'scrypt') throw new Error('Unknown vault format.');
  const key = await scryptKey(password, fromHex(vault.salt), vault.n, vault.r, vault.p);
  let plain;
  try {
    plain = await open(key, fromHex(vault.nonce), fromHex(vault.ciphertext), VAULT_AAD);
  } catch {
    throw new Error('Wrong password.');
  }
  return { contents: JSON.parse(fromUtf8(plain)), key: toHex(key) };
}

export const vaultParams = (v) => ({ kdf: v.kdf, n: v.n, r: v.r, p: v.p, salt: v.salt });

// ------------------------------------------------------------------ keystore files

const keystoreAad = (addrLower) => utf8(`ksarovar-pq-keystore/1|ML-DSA-44|${addrLower}`);

export async function exportKeystore(seedHex, password, n = KEYSTORE_SCRYPT_N) {
  const seed = parseSeed(seedHex);
  const address = keyFromSeed(seed).address.toLowerCase();
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await scryptKey(password, salt, n);
  const ct = await seal(key, nonce, fromHex(seed), keystoreAad(address));
  return {
    version: 1,
    kind: 'ksarovar-pq-keystore',
    algorithm: 'ML-DSA-44',
    address,
    id: crypto.randomUUID(),
    crypto: {
      kdf: 'scrypt',
      kdfparams: { n, r: 8, p: 1, dklen: 32, salt: toHex(salt).slice(2) },
      cipher: 'aes-256-gcm',
      cipherparams: { nonce: toHex(nonce).slice(2) },
      ciphertext: toHex(ct).slice(2),
    },
  };
}

/** Decrypts a keystore (object or JSON text). Returns { seed, address }. */
export async function importKeystore(file, password) {
  let f = file;
  if (typeof f === 'string') {
    try {
      f = JSON.parse(f);
    } catch {
      throw new Error('This is not a JSON keystore file.');
    }
  }
  if (!f || f.kind !== 'ksarovar-pq-keystore' || f.version !== 1 || f.algorithm !== 'ML-DSA-44') {
    throw new Error('Not a Ksarovar post-quantum keystore (kind "ksarovar-pq-keystore", ML-DSA-44).');
  }
  const c = f.crypto || {};
  const kp = c.kdfparams || {};
  if (c.kdf !== 'scrypt' || c.cipher !== 'aes-256-gcm' || kp.dklen !== 32 || kp.r !== 8) {
    throw new Error('Unsupported keystore encryption.');
  }
  const n = Number(kp.n);
  if (!Number.isInteger(n) || n < 2 || n > MAX_SCRYPT_N || (n & (n - 1)) !== 0 || !(kp.p >= 1 && kp.p <= 4)) {
    throw new Error('Unsupported keystore scrypt parameters.');
  }
  if (typeof f.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(f.address)) throw new Error('The keystore has no valid address.');
  const nonce = fromHex(c.cipherparams?.nonce ?? '', 'nonce');
  if (nonce.length !== 12) throw new Error('Bad keystore nonce.');
  const key = await scryptKey(password, fromHex(kp.salt, 'salt'), n, 8, kp.p);
  let seed;
  try {
    seed = await open(key, nonce, fromHex(c.ciphertext, 'ciphertext'), keystoreAad(f.address.toLowerCase()));
  } catch {
    throw new Error('Wrong keystore password (or the file was modified).');
  }
  const seedHex = toHex(seed);
  const { address } = keyFromSeed(seedHex);
  if (address.toLowerCase() !== f.address.toLowerCase()) throw new Error('The key does not match the keystore address.');
  return { seed: seedHex, address };
}
