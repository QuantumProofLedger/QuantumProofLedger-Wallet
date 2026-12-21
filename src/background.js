// Ksarovar Wallet: service worker. The only place keys are decrypted and used.
//
//   * Vault: recovery phrase + imported keys, encrypted (scrypt + AES-256-GCM) in
//     chrome.storage.local. Unlocked keys live in chrome.storage.session
//     (memory only, extension pages and this worker only).
//   * Pages of the extension talk to it with {kind: "ui"} messages; web pages,
//     through content.js, with {kind: "dapp"} messages. The site is taken from
//     Chrome's sender information, never from the message.
//   * Every connection, transaction, message signature and network change asked
//     by a site opens an approval window.

import { big, checksum, errorMessage, isAddress, isHexData, qty, sameAddr, short } from './lib/util.js';
import * as pq from './lib/pq.js';
import * as vault from './lib/vault.js';

const VERSION = chrome.runtime.getManifest().version;
const local = chrome.storage.local;
const session = chrome.storage.session;
session.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});

const DEFAULT_NETWORKS = [
  {
    id: 'ksarovar-devnet',
    name: 'Ksarovar Devnet',
    rpcUrl: 'http://127.0.0.1:8545',
    chainId: 8897,
    symbol: 'KSR',
    explorerUrl: 'http://127.0.0.1:4321',
    faucetUrl: 'http://127.0.0.1:3000',
    builtin: true,
  },
];
const DEFAULT_SETTINGS = { autoLockMinutes: 15 };
const MAX_PENDING_PER_SITE = 3;
const ACTIVITY_LIMIT = 200;
const SCAN_WINDOW = 300;

// ------------------------------------------------------------------ errors (EIP-1193 / EIP-1474)

class WalletError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}
const E = {
  rejected: (m = 'You rejected the request.') => new WalletError(4001, m),
  unauthorized: (m = 'Connect this site to Ksarovar Wallet first (eth_requestAccounts).') => new WalletError(4100, m),
  unsupported: (m) => new WalletError(4200, m),
  chain: (m) => new WalletError(4902, m),
  invalid: (m) => new WalletError(-32602, m),
  busy: () => new WalletError(-32002, 'Too many waiting requests from this site. Answer them in the wallet first.'),
  internal: (m) => new WalletError(-32603, m),
};

// ------------------------------------------------------------------ stored state

async function load() {
  const s = await local.get(['vault', 'accounts', 'selected', 'networks', 'networkId', 'settings', 'sites']);
  const networks = s.networks?.length ? s.networks : DEFAULT_NETWORKS;
  return {
    vault: s.vault ?? null,
    accounts: s.accounts ?? [],
    selected: s.selected ?? null,
    networks,
    network: networks.find((n) => n.id === s.networkId) ?? networks[0],
    settings: { ...DEFAULT_SETTINGS, ...(s.settings ?? {}) },
    sites: s.sites ?? {},
  };
}

async function unlocked() {
  const { unlocked: u } = await session.get('unlocked');
  return u ?? null;
}

const keyCache = new Map();
async function signerFor(address) {
  const u = await unlocked();
  if (!u) throw E.unauthorized('The wallet is locked.');
  const seed = u.seeds[address.toLowerCase()];
  if (!seed) throw E.unauthorized(`${address} is not an account of this wallet.`);
  if (!keyCache.has(seed)) keyCache.set(seed, pq.keyFromSeed(seed));
  return keyCache.get(seed);
}

/** Derives every account seed of the vault contents. */
async function seedsOf(contents) {
  const seeds = {};
  let bip39Seed = null;
  if (contents.mnemonic) {
    bip39Seed = await pq.mnemonicSeed(contents.mnemonic);
    for (let i = 0; i < contents.hdCount; i++) {
      const seed = pq.deriveSeed(bip39Seed, i);
      seeds[pq.keyFromSeed(seed).address.toLowerCase()] = seed;
    }
  }
  for (const imp of contents.imported) seeds[imp.address.toLowerCase()] = imp.seed;
  return { seeds, bip39Seed };
}

async function startSession(contents, key, params) {
  const { seeds, bip39Seed } = await seedsOf(contents);
  await session.set({ unlocked: { contents, key, params, bip39Seed, seeds } });
  await touch();
}

/** Re-encrypts changed vault contents with the session key (no password needed while unlocked). */
async function saveContents(contents) {
  const u = await unlocked();
  if (!u) throw E.unauthorized('The wallet is locked.');
  const sealed = await vault.sealVault(u.key, u.params, contents);
  await local.set({ vault: sealed });
  await startSession(contents, u.key, u.params);
}

// ------------------------------------------------------------------ auto-lock

async function touch() {
  const { settings } = await load();
  const minutes = Math.max(1, Number(settings.autoLockMinutes) || 15);
  await session.set({ lastActive: Date.now() });
  await chrome.alarms.create('autolock', { delayInMinutes: minutes });
}

async function lock() {
  await session.remove(['unlocked', 'lastActive']);
  keyCache.clear();
  await chrome.alarms.clear('autolock');
  await notifyAllSites();
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'autolock') lock();
});

// ------------------------------------------------------------------ JSON-RPC to the node

let rpcId = 0;
async function rpcRaw(url, body) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw E.internal(`Cannot reach the Ksarovar node at ${url}. Is it running?`);
  }
  if (!res.ok) throw E.internal(`The node at ${url} answered HTTP ${res.status}.`);
  return res.json();
}

async function rpc(network, method, params = []) {
  const body = await rpcRaw(network.rpcUrl, { jsonrpc: '2.0', id: ++rpcId, method, params });
  if (body.error) throw new WalletError(body.error.code ?? -32603, body.error.message, body.error.data);
  return body.result;
}

async function rpcBatch(network, calls) {
  if (!calls.length) return [];
  const base = ++rpcId * 1000;
  const body = await rpcRaw(network.rpcUrl, calls.map(([method, params], i) => ({ jsonrpc: '2.0', id: base + i, method, params })));
  const byId = new Map((Array.isArray(body) ? body : [body]).map((r) => [r.id, r]));
  return calls.map((_, i) => {
    const r = byId.get(base + i);
    if (!r || r.error) throw new WalletError(r?.error?.code ?? -32603, r?.error?.message ?? 'No answer from the node.');
    return r.result;
  });
}

async function checkChain(network) {
  const id = Number(BigInt(await rpc(network, 'eth_chainId')));
  if (id !== Number(network.chainId)) {
    throw E.chain(`The node at ${network.rpcUrl} is chain ${id}, but the wallet is set to chain ${network.chainId}. Nothing was signed.`);
  }
}

// ------------------------------------------------------------------ transactions

/** Fills gas and fees for a request. Returns a JSON-safe draft (quantities as hex). */
async function prepareTx(network, req, from) {
  if (!req || typeof req !== 'object') throw E.invalid('Expected a transaction object.');
  const to = req.to == null || req.to === '' ? null : req.to;
  if (to !== null && !isAddress(to)) throw E.invalid(`"to" is not an address: ${to}`);
  const data = req.data ?? req.input ?? '0x';
  if (!isHexData(data)) throw E.invalid('"data" must be 0x-prefixed hex.');
  if (to === null && data === '0x') throw E.invalid('A transaction without "to" deploys a contract and needs "data".');
  if (req.type != null && !['0x2', '0x02', '0x10', 2, 16].includes(req.type)) {
    throw E.invalid('This wallet sends post-quantum transactions of type 0x10 only. (Blob transactions, type 0x11, are sent with the ksr-wallet command line tool.)');
  }
  let value;
  try {
    value = big(req.value ?? 0, 'value');
  } catch (e) {
    throw E.invalid(e.message);
  }

  const [block, tipHex, balanceHex] = await rpcBatch(network, [
    ['eth_getBlockByNumber', ['latest', false]],
    ['eth_maxPriorityFeePerGas', []],
    ['eth_getBalance', [from, 'latest']],
  ]);
  const baseFee = BigInt(block?.baseFeePerGas ?? 0);
  let tip = BigInt(tipHex);
  let maxFee;
  try {
    if (req.maxPriorityFeePerGas != null) tip = big(req.maxPriorityFeePerGas, 'maxPriorityFeePerGas');
    if (req.maxFeePerGas != null) maxFee = big(req.maxFeePerGas, 'maxFeePerGas');
    else if (req.gasPrice != null) {
      maxFee = big(req.gasPrice, 'gasPrice');
      if (tip > maxFee) tip = maxFee;
    }
  } catch (e) {
    throw E.invalid(e.message);
  }
  if (tip < 1n) tip = 1n; // Ksarovar nodes want a tip of at least 1 wei
  if (maxFee == null) maxFee = 2n * baseFee + tip;
  if (maxFee < tip) maxFee = tip;

  let gas;
  const given = req.gas ?? req.gasLimit;
  if (given != null) {
    try {
      gas = big(given, 'gas');
    } catch (e) {
      throw E.invalid(e.message);
    }
  } else {
    const call = { from, value: qty(value), data };
    if (to) call.to = to;
    const est = BigInt(await rpc(network, 'eth_estimateGas', [call]));
    gas = (est * 12n) / 10n; // 20 % margin; unused gas is not charged
  }
  const expectedFee = gas * (baseFee + tip < maxFee ? baseFee + tip : maxFee);
  const maxCost = gas * maxFee + value;
  return {
    chainId: Number(network.chainId),
    networkName: network.name,
    symbol: network.symbol,
    from: checksum(from),
    to: to ? checksum(to) : null,
    value: qty(value),
    data,
    gas: qty(gas),
    maxPriorityFeePerGas: qty(tip),
    maxFeePerGas: qty(maxFee),
    baseFee: qty(baseFee),
    expectedFee: qty(expectedFee),
    maxCost: qty(maxCost),
    balance: balanceHex,
    enough: BigInt(balanceHex) >= maxCost,
    selector: data.length >= 10 && to ? data.slice(0, 10) : null,
    dataBytes: (data.length - 2) / 2,
  };
}

async function signAndSend(network, draft, origin) {
  await checkChain(network);
  const key = await signerFor(draft.from);
  const nonce = BigInt(await rpc(network, 'eth_getTransactionCount', [draft.from, 'pending'])); // a site's nonce is ignored
  const signed = pq.signTx(key, {
    chainId: BigInt(draft.chainId),
    nonce,
    maxPriorityFeePerGas: BigInt(draft.maxPriorityFeePerGas),
    maxFeePerGas: BigInt(draft.maxFeePerGas),
    gas: BigInt(draft.gas),
    to: draft.to,
    value: BigInt(draft.value),
    data: draft.data,
  });
  const hash = await rpc(network, 'eth_sendRawTransaction', [signed.raw]);
  if (typeof hash !== 'string' || hash.toLowerCase() !== signed.hash.toLowerCase()) {
    throw E.internal(`The node returned an unexpected transaction hash (${hash}).`);
  }
  await addActivity(network.chainId, {
    hash: signed.hash,
    kind: draft.to ? (draft.data !== '0x' ? 'call' : 'send') : 'deploy',
    from: draft.from,
    to: draft.to,
    value: draft.value,
    origin: origin ?? null,
    selector: draft.selector,
    nonce: Number(nonce),
    status: 'pending',
    time: Date.now(),
    size: signed.size,
  });
  await touch();
  return signed.hash;
}

// ------------------------------------------------------------------ activity

async function readActivity() {
  const { activity } = await local.get('activity');
  return activity ?? {};
}

async function addActivity(chainId, item) {
  const all = await readActivity();
  const list = (all[chainId] ?? []).filter((x) => x.hash !== item.hash);
  list.unshift(item);
  all[chainId] = list.slice(0, ACTIVITY_LIMIT);
  await local.set({ activity: all });
}

/** Updates pending items and finds transactions to or from our accounts in recent blocks. */
async function refreshActivity(network, accounts) {
  const all = await readActivity();
  const list = all[network.chainId] ?? [];
  const known = new Set(list.map((x) => x.hash));
  const mine = new Set(accounts.map((a) => a.address.toLowerCase()));

  const pending = list.filter((x) => x.status === 'pending');
  if (pending.length) {
    const receipts = await rpcBatch(network, pending.map((x) => ['eth_getTransactionReceipt', [x.hash]]));
    receipts.forEach((r, i) => {
      if (!r) return;
      pending[i].status = r.status === '0x1' ? 'confirmed' : 'failed';
      pending[i].block = Number(BigInt(r.blockNumber));
      pending[i].gasUsed = r.gasUsed;
      if (r.contractAddress) pending[i].contract = r.contractAddress;
    });
  }

  const { scan = {} } = await local.get('scan');
  const head = Number(BigInt(await rpc(network, 'eth_blockNumber')));
  let from = Math.max(0, (scan[network.chainId] ?? head - SCAN_WINDOW) + 1, head - SCAN_WINDOW);
  for (; from <= head; from += 50) {
    const to = Math.min(head, from + 49);
    const nums = [];
    for (let n = from; n <= to; n++) nums.push(n);
    const blocks = await rpcBatch(network, nums.map((n) => ['eth_getBlockByNumber', [qty(n), true]]));
    for (const b of blocks) {
      for (const tx of b?.transactions ?? []) {
        if (known.has(tx.hash)) continue;
        const fromMine = mine.has(tx.from?.toLowerCase());
        const toMine = tx.to && mine.has(tx.to.toLowerCase());
        if (!fromMine && !toMine) continue;
        known.add(tx.hash);
        list.push({
          hash: tx.hash,
          kind: fromMine ? (tx.to ? (tx.input !== '0x' ? 'call' : 'send') : 'deploy') : 'receive',
          from: tx.from,
          to: tx.to,
          value: tx.value,
          type: tx.type,
          status: 'confirmed',
          block: Number(BigInt(b.number)),
          time: Number(BigInt(b.timestamp)) * 1000,
          external: true,
        });
      }
    }
  }
  scan[network.chainId] = head;
  list.sort((a, b) => b.time - a.time);
  all[network.chainId] = list.slice(0, ACTIVITY_LIMIT);
  await local.set({ activity: all, scan });
  return { items: all[network.chainId], head };
}

// ------------------------------------------------------------------ sites and events

async function siteAccount(origin) {
  const [{ sites, accounts }, u] = await Promise.all([load(), unlocked()]);
  const site = sites[origin];
  if (!site || !u) return null;
  return accounts.find((a) => sameAddr(a.address, site.address)) ? site.address : null;
}

async function broadcast(event, data, origins) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(
    tabs.map((t) => chrome.tabs.sendMessage(t.id, { kind: 'ksr-event', event, data, origins }).catch(() => {})),
  );
}

async function notifySite(origin) {
  const addr = await siteAccount(origin);
  await broadcast('accountsChanged', addr ? [addr.toLowerCase()] : [], [origin]);
}

async function notifyAllSites() {
  const { sites } = await load();
  await Promise.all(Object.keys(sites).map(notifySite));
}

// ------------------------------------------------------------------ approvals

const pending = new Map(); // id -> request
let approvalSeq = 0;

async function requestApproval(origin, type, data) {
  const open = [...pending.values()].filter((p) => p.origin === origin).length;
  if (open >= MAX_PENDING_PER_SITE) throw E.busy();
  const id = `${Date.now().toString(36)}-${++approvalSeq}-${crypto.randomUUID().slice(0, 8)}`;
  return new Promise((resolve, reject) => {
    const req = { id, origin, type, data, resolve, reject, windowId: null, created: Date.now() };
    pending.set(id, req);
    (async () => {
      let left;
      let top;
      try {
        const w = await chrome.windows.getLastFocused();
        if (w && w.left != null) {
          left = Math.max(0, w.left + w.width - 400);
          top = w.top + 70;
        }
      } catch {
        /* no window: let Chrome place it */
      }
      const opts = {
        url: chrome.runtime.getURL(`src/ui/approve.html?id=${encodeURIComponent(id)}`),
        type: 'popup',
        width: 380,
        height: 640,
        focused: true,
      };
      let win;
      try {
        win = await chrome.windows.create({ ...opts, left, top });
      } catch {
        win = await chrome.windows.create(opts); // the position was off-screen (e.g. another monitor)
      }
      req.windowId = win.id;
    })().catch((e) => {
      pending.delete(id);
      reject(E.internal(`Could not open the approval window: ${errorMessage(e)}`));
    });
  });
}

chrome.windows.onRemoved.addListener((windowId) => {
  for (const req of pending.values()) {
    if (req.windowId === windowId) {
      pending.delete(req.id);
      req.reject(E.rejected());
    }
  }
});

async function resolveApproval(id, approved, choice = {}) {
  const req = pending.get(id);
  if (!req) throw new Error('This request is no longer waiting (it was answered or the site gave up).');
  if (!approved) {
    pending.delete(id);
    req.reject(E.rejected());
    return { done: true };
  }
  // Errors (node, signing) leave the request waiting: the window shows them and the user can retry or reject.
  if (req.busy) throw new Error('Already working on this request.');
  req.busy = true;
  try {
    const st = await load();
    let result;
    switch (req.type) {
      case 'connect': {
        const addr = choice.address;
        if (!st.accounts.find((a) => sameAddr(a.address, addr))) throw new Error('Choose one of your accounts.');
        if (!(await unlocked())) throw new Error('Unlock the wallet first.');
        st.sites[req.origin] = { address: checksum(addr), connectedAt: Date.now() };
        await local.set({ sites: st.sites });
        await notifySite(req.origin);
        result = [addr.toLowerCase()];
        break;
      }
      case 'transaction': {
        const network = st.networks.find((n) => Number(n.chainId) === req.data.chainId);
        if (!network) throw new Error('The network of this request is no longer configured.');
        result = await signAndSend(network, req.data, req.origin);
        break;
      }
      case 'message': {
        const key = await signerFor(req.data.from);
        await touch();
        result = pq.signPersonalMessage(key, req.data.message);
        break;
      }
      case 'switchNetwork':
        await selectNetwork(req.data.networkId);
        result = null;
        break;
      case 'addNetwork': {
        const net = { ...req.data.network, id: `net-${Date.now().toString(36)}` };
        await local.set({ networks: [...st.networks, net] });
        await selectNetwork(net.id);
        result = null;
        break;
      }
      default:
        throw new Error('Unknown request type.');
    }
    pending.delete(id);
    req.resolve(result);
    return { done: true, result };
  } finally {
    req.busy = false;
  }
}

async function selectNetwork(networkId) {
  const st = await load();
  const net = st.networks.find((n) => n.id === networkId);
  if (!net) throw new Error('Unknown network.');
  const changed = net.chainId !== st.network.chainId;
  await local.set({ networkId });
  if (changed) await broadcast('chainChanged', qty(net.chainId));
  return net;
}

// ------------------------------------------------------------------ dapp methods (web pages)

const READ_METHODS = new Set([
  'eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_getBalance', 'eth_getCode', 'eth_getLogs',
  'eth_getStorageAt', 'eth_getTransactionCount', 'eth_getTransactionByHash', 'eth_getTransactionReceipt',
  'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_getBlockReceipts', 'eth_feeHistory', 'eth_gasPrice',
  'eth_maxPriorityFeePerGas', 'eth_getProof', 'eth_syncing', 'web3_clientVersion',
  'eth_getBlockTransactionCountByHash', 'eth_getBlockTransactionCountByNumber',
  'eth_getTransactionByBlockHashAndIndex', 'eth_getTransactionByBlockNumberAndIndex',
  'eth_getUncleCountByBlockHash', 'eth_getUncleCountByBlockNumber', 'net_listening',
]);
const ECDSA_METHODS = new Set([
  'personal_sign', 'eth_sign', 'eth_signTypedData', 'eth_signTypedData_v3', 'eth_signTypedData_v4', 'eth_signTransaction',
]);

function permissionsFor(origin, addr, since) {
  return [{
    parentCapability: 'eth_accounts',
    invoker: origin,
    date: since,
    caveats: [{ type: 'restrictReturnedAccounts', value: [addr.toLowerCase()] }],
  }];
}

async function connect(origin) {
  const addr = await siteAccount(origin);
  if (addr) return [addr.toLowerCase()];
  const st = await load();
  if (!st.vault) throw E.unauthorized('Set up Ksarovar Wallet first: click its icon in the toolbar.');
  return requestApproval(origin, 'connect', { suggested: st.selected });
}

async function handleDapp(origin, method, params) {
  const p = Array.isArray(params) ? params : params == null ? [] : [params];
  const st = await load();
  const net = st.network;
  switch (method) {
    case 'eth_chainId':
      return qty(net.chainId);
    case 'net_version':
      return String(net.chainId);
    case 'eth_accounts': {
      const a = await siteAccount(origin);
      return a ? [a.toLowerCase()] : [];
    }
    case 'eth_coinbase': {
      const a = await siteAccount(origin);
      return a ? a.toLowerCase() : null;
    }
    case 'eth_requestAccounts':
      return connect(origin);
    case 'wallet_requestPermissions': {
      const [addr] = await connect(origin);
      const s = (await load()).sites[origin];
      return permissionsFor(origin, addr, s?.connectedAt ?? Date.now());
    }
    case 'wallet_getPermissions': {
      const s = st.sites[origin];
      return s ? permissionsFor(origin, s.address, s.connectedAt) : [];
    }
    case 'wallet_revokePermissions':
      delete st.sites[origin];
      await local.set({ sites: st.sites });
      await notifySite(origin);
      return null;
    case 'wallet_switchEthereumChain':
    case 'wallet_addEthereumChain': {
      let want;
      try {
        want = Number(big(p[0]?.chainId, 'chainId'));
      } catch (e) {
        throw E.invalid(e.message);
      }
      if (want === Number(net.chainId)) return null;
      const known = st.networks.find((n) => Number(n.chainId) === want);
      if (known) return requestApproval(origin, 'switchNetwork', { networkId: known.id, name: known.name, chainId: want, from: net.name });
      if (method === 'wallet_switchEthereumChain') throw E.chain(`Chain ${want} is not configured in Ksarovar Wallet.`);
      const rpcUrl = Array.isArray(p[0].rpcUrls) ? p[0].rpcUrls.find((u) => /^https?:\/\//.test(u)) : null;
      if (!rpcUrl) throw E.invalid('wallet_addEthereumChain needs an http(s) RPC URL.');
      const network = {
        name: String(p[0].chainName || `Chain ${want}`).slice(0, 40),
        rpcUrl,
        chainId: want,
        symbol: String(p[0].nativeCurrency?.symbol || 'KSR').slice(0, 10),
        explorerUrl: (p[0].blockExplorerUrls || []).find((u) => /^https?:\/\//.test(u)) || '',
        faucetUrl: '',
      };
      return requestApproval(origin, 'addNetwork', { network });
    }
    case 'eth_sendTransaction': {
      const addr = await siteAccount(origin);
      if (!addr) throw E.unauthorized();
      const req = p[0];
      if (req?.from && !sameAddr(req.from, addr)) throw E.unauthorized(`${req.from} is not the account connected to this site.`);
      const draft = await prepareTx(net, req, addr);
      return requestApproval(origin, 'transaction', draft);
    }
    case 'ksr_signPersonalMessage': {
      const addr = await siteAccount(origin);
      if (!addr) throw E.unauthorized();
      let msgHex;
      try {
        msgHex = pq.messageToHex(p[0]);
      } catch (e) {
        throw E.invalid(e.message);
      }
      if ((msgHex.length - 2) / 2 > pq.MAX_MESSAGE_BYTES) throw E.invalid('The message is longer than 64 KiB.');
      if (p[1] !== undefined && !sameAddr(p[1], addr)) throw E.unauthorized(`${p[1]} is not the account connected to this site.`);
      return requestApproval(origin, 'message', { from: addr, message: msgHex });
    }
    case 'ksr_verifyPersonalMessage': {
      if (p.length !== 4 || p.some((x) => typeof x !== 'string')) throw E.invalid('Expected [address, message, publicKey, signature].');
      try {
        return pq.verifyPersonalMessage(p[0], pq.messageToHex(p[1]), p[2], p[3]);
      } catch (e) {
        throw E.invalid(e.message);
      }
    }
    case 'ksr_walletInfo':
      return {
        name: 'Ksarovar Wallet',
        version: VERSION,
        signatureAlgorithm: 'ML-DSA-44 (FIPS 204)',
        transactionType: '0x10',
        messagePrefix: pq.MESSAGE_PREFIX,
        verifyPrecompile: pq.VERIFY_PRECOMPILE,
      };
    default:
      if (ECDSA_METHODS.has(method)) {
        throw E.unsupported(`${method} makes an ECDSA signature, which Ksarovar accounts cannot do. Use ksr_signPersonalMessage.`);
      }
      if (READ_METHODS.has(method)) return rpc(net, method, p);
      throw E.unsupported(`Ksarovar Wallet does not support ${method}.`);
  }
}

// ------------------------------------------------------------------ wallet functions (extension pages only)

function accountName(accounts, kind) {
  const n = accounts.filter((a) => a.kind === kind).length + 1;
  return kind === 'hd' ? `Account ${n}` : `Imported ${n}`;
}

async function createVault(password, contents) {
  if (typeof password !== 'string' || password.length < 8) throw new Error('The password needs at least 8 characters.');
  const st = await load();
  if (st.vault) throw new Error('A wallet already exists. Remove it in Settings first.');
  const { key, params } = await vault.newVaultKey(password);
  const sealed = await vault.sealVault(key, params, contents);
  // Check before saving: the new vault must open with the password.
  const check = await vault.openVault(sealed, password);
  if (JSON.stringify(check.contents) !== JSON.stringify(contents)) throw new Error('Vault self-check failed.');
  const { seeds } = await seedsOf(contents);
  const accounts = [];
  if (contents.mnemonic) {
    const bip = await pq.mnemonicSeed(contents.mnemonic);
    for (let i = 0; i < contents.hdCount; i++) {
      accounts.push({ address: pq.keyFromSeed(pq.deriveSeed(bip, i)).address, name: `Account ${i + 1}`, kind: 'hd', index: i });
    }
  }
  contents.imported.forEach((imp, i) => accounts.push({ address: checksum(imp.address), name: `Imported ${i + 1}`, kind: 'imported' }));
  if (Object.keys(seeds).length !== accounts.length) throw new Error('Duplicate account.');
  await local.set({ vault: sealed, accounts, selected: accounts[0].address, sites: {}, activity: {}, scan: {} });
  await startSession(contents, key, params);
  return { address: accounts[0].address };
}

async function balances(network, accounts) {
  const calls = accounts.map((a) => ['eth_getBalance', [a.address, 'latest']]);
  calls.push(['eth_blockNumber', []], ['eth_chainId', []]);
  const out = await rpcBatch(network, calls);
  const chainId = Number(BigInt(out.pop()));
  const block = Number(BigInt(out.pop()));
  const map = {};
  accounts.forEach((a, i) => (map[a.address] = out[i]));
  return { balances: map, block, chainOk: chainId === Number(network.chainId), nodeChainId: chainId };
}

async function requirePassword(password) {
  const st = await load();
  return vault.openVault(st.vault, password); // throws "Wrong password."
}

function cleanNetwork(n) {
  const name = String(n.name ?? '').trim().slice(0, 40);
  const rpcUrl = String(n.rpcUrl ?? '').trim().replace(/\/+$/, '');
  const chainId = Number(n.chainId);
  const symbol = String(n.symbol ?? 'KSR').trim().slice(0, 10) || 'KSR';
  const url = (u) => {
    const s = String(u ?? '').trim().replace(/\/+$/, '');
    if (s && !/^https?:\/\/[^\s]+$/.test(s)) throw new Error(`Not an http(s) URL: ${s}`);
    return s;
  };
  if (!name) throw new Error('Give the network a name.');
  if (!/^https?:\/\/[^\s]+$/.test(rpcUrl)) throw new Error('The RPC URL must start with http:// or https://');
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('The chain ID must be a positive whole number.');
  return { name, rpcUrl, chainId, symbol, explorerUrl: url(n.explorerUrl), faucetUrl: url(n.faucetUrl) };
}

async function handleUi(op, a) {
  const st = await load();
  const u = await unlocked();
  const needUnlocked = () => {
    if (!u) throw new Error('The wallet is locked.');
  };
  switch (op) {
    case 'state':
      return {
        version: VERSION,
        initialized: !!st.vault,
        unlocked: !!u,
        hasPhrase: !!u?.contents?.mnemonic,
        accounts: st.accounts,
        selected: st.selected,
        network: st.network,
        networks: st.networks,
        settings: st.settings,
        sites: st.sites,
        pending: pending.size,
      };
    case 'touch':
      if (u) await touch();
      return null;

    // ---- setup
    case 'createFromPhrase':
      return createVault(a.password, { mnemonic: pq.checkMnemonic(a.mnemonic), hdCount: 1, imported: [] });
    case 'createFromSeed': {
      const seed = pq.parseSeed(a.seed);
      return createVault(a.password, { mnemonic: null, hdCount: 0, imported: [{ seed, address: pq.keyFromSeed(seed).address }] });
    }
    case 'createFromKeystore': {
      const k = await vault.importKeystore(a.keystore, a.keystorePassword);
      return createVault(a.password, { mnemonic: null, hdCount: 0, imported: [k] });
    }
    case 'unlock': {
      if (!st.vault) throw new Error('No wallet yet.');
      const { contents, key } = await vault.openVault(st.vault, a.password);
      await startSession(contents, key, vault.vaultParams(st.vault));
      await notifyAllSites();
      return null;
    }
    case 'lock':
      await lock();
      return null;
    case 'removeWallet':
      if (a.confirm !== 'REMOVE') throw new Error('Type REMOVE to confirm.');
      for (const req of pending.values()) req.reject(E.rejected('The wallet was removed.'));
      pending.clear();
      await lock();
      await local.clear();
      return null;

    // ---- accounts
    case 'addAccount': {
      needUnlocked();
      const c = structuredClone(u.contents);
      if (!c.mnemonic) throw new Error('This wallet was imported from a single key and has no recovery phrase. Use "Import account".');
      const index = c.hdCount;
      const address = pq.keyFromSeed(pq.deriveSeed(u.bip39Seed, index)).address;
      c.hdCount += 1;
      await saveContents(c);
      const accounts = [...st.accounts, { address, name: String(a.name || '').trim().slice(0, 24) || accountName(st.accounts, 'hd'), kind: 'hd', index }];
      await local.set({ accounts, selected: address });
      return { address };
    }
    case 'importAccount': {
      needUnlocked();
      const k = a.keystore ? await vault.importKeystore(a.keystore, a.keystorePassword) : (() => {
        const seed = pq.parseSeed(a.seed);
        return { seed, address: pq.keyFromSeed(seed).address };
      })();
      if (st.accounts.find((x) => sameAddr(x.address, k.address))) throw new Error(`${short(k.address)} is already in this wallet.`);
      const c = structuredClone(u.contents);
      c.imported.push(k);
      await saveContents(c);
      const accounts = [...st.accounts, { address: checksum(k.address), name: accountName(st.accounts, 'imported'), kind: 'imported' }];
      await local.set({ accounts, selected: checksum(k.address) });
      return { address: k.address };
    }
    case 'renameAccount': {
      const name = String(a.name || '').trim().slice(0, 24);
      if (!name) throw new Error('Enter a name.');
      const accounts = st.accounts.map((x) => (sameAddr(x.address, a.address) ? { ...x, name } : x));
      await local.set({ accounts });
      return null;
    }
    case 'selectAccount':
      if (!st.accounts.find((x) => sameAddr(x.address, a.address))) throw new Error('Unknown account.');
      await local.set({ selected: checksum(a.address) });
      return null;
    case 'removeAccount': {
      needUnlocked();
      const acct = st.accounts.find((x) => sameAddr(x.address, a.address));
      if (!acct || acct.kind !== 'imported') throw new Error('Only imported accounts can be removed.');
      if (st.accounts.length === 1) throw new Error('This is the only account. Remove the whole wallet in Settings instead.');
      await requirePassword(a.password);
      const c = structuredClone(u.contents);
      c.imported = c.imported.filter((x) => !sameAddr(x.address, a.address));
      await saveContents(c);
      const accounts = st.accounts.filter((x) => x !== acct);
      const sites = Object.fromEntries(Object.entries(st.sites).filter(([, s]) => !sameAddr(s.address, a.address)));
      await local.set({ accounts, sites, selected: sameAddr(st.selected, a.address) ? accounts[0].address : st.selected });
      await notifyAllSites();
      return null;
    }
    case 'accountInfo': {
      needUnlocked();
      const key = await signerFor(a.address);
      return { address: key.address, publicKey: `0x${[...key.publicKey].map((b) => b.toString(16).padStart(2, '0')).join('')}` };
    }

    // ---- secrets (always ask for the password again)
    case 'revealPhrase': {
      const { contents } = await requirePassword(a.password);
      if (!contents.mnemonic) throw new Error('This wallet has no recovery phrase (it was imported from a single key).');
      return { mnemonic: contents.mnemonic };
    }
    case 'exportSeed': {
      await requirePassword(a.password);
      needUnlocked();
      const seed = u.seeds[String(a.address).toLowerCase()];
      if (!seed) throw new Error('Unknown account.');
      return { seed };
    }
    case 'exportKeystore': {
      await requirePassword(a.password);
      needUnlocked();
      const seed = u.seeds[String(a.address).toLowerCase()];
      if (!seed) throw new Error('Unknown account.');
      if (typeof a.filePassword !== 'string' || a.filePassword.length < 8) throw new Error('The file password needs at least 8 characters.');
      return { keystore: await vault.exportKeystore(seed, a.filePassword) };
    }

    // ---- chain data
    case 'balances':
      return balances(st.network, st.accounts);
    case 'activity':
      return refreshActivity(st.network, st.accounts);
    case 'prepareSend': {
      needUnlocked();
      if (!isAddress(a.to)) throw new Error('Enter a valid address: 0x and 40 hex characters.');
      return prepareTx(st.network, { to: a.to, value: a.value, data: a.data || '0x' }, a.from);
    }
    case 'send': {
      needUnlocked();
      // Re-check the draft against the current network and account before signing.
      if (Number(a.draft?.chainId) !== Number(st.network.chainId)) throw new Error('The network changed. Review the transaction again.');
      if (!st.accounts.find((x) => sameAddr(x.address, a.draft.from))) throw new Error('Unknown account.');
      return { hash: await signAndSend(st.network, a.draft, null) };
    }
    case 'receipt':
      return rpc(st.network, 'eth_getTransactionReceipt', [a.hash]);

    // ---- settings
    case 'saveSettings': {
      const m = Number(a.autoLockMinutes);
      if (!Number.isInteger(m) || m < 1 || m > 1440) throw new Error('Auto-lock: 1 to 1440 minutes.');
      await local.set({ settings: { ...st.settings, autoLockMinutes: m } });
      if (u) await touch();
      return null;
    }
    case 'selectNetwork':
      return selectNetwork(a.id);
    case 'testRpc': {
      const n = cleanNetwork({ name: 'test', chainId: 1, ...a.network });
      const body = await rpcRaw(n.rpcUrl, { jsonrpc: '2.0', id: ++rpcId, method: 'eth_chainId', params: [] });
      if (body.error) throw new Error(body.error.message);
      return { chainId: Number(BigInt(body.result)) };
    }
    case 'saveNetwork': {
      const n = cleanNetwork(a.network);
      let networks;
      if (a.id) {
        networks = st.networks.map((x) => (x.id === a.id ? { ...x, ...n } : x));
      } else {
        networks = [...st.networks, { ...n, id: `net-${Date.now().toString(36)}` }];
      }
      await local.set({ networks });
      const changed = a.id && a.id === st.network.id && Number(n.chainId) !== Number(st.network.chainId);
      if (changed) await broadcast('chainChanged', qty(n.chainId));
      return null;
    }
    case 'removeNetwork': {
      const net = st.networks.find((x) => x.id === a.id);
      if (!net || net.builtin) throw new Error('The built-in network cannot be removed.');
      const networks = st.networks.filter((x) => x.id !== a.id);
      await local.set({ networks });
      if (st.network.id === a.id) await selectNetwork(networks[0].id);
      return null;
    }
    case 'disconnect':
      delete st.sites[a.origin];
      await local.set({ sites: st.sites });
      await notifySite(a.origin);
      return null;
    case 'setSiteAccount': {
      if (!st.sites[a.origin] || !st.accounts.find((x) => sameAddr(x.address, a.address))) throw new Error('Unknown site or account.');
      st.sites[a.origin].address = checksum(a.address);
      await local.set({ sites: st.sites });
      await notifySite(a.origin);
      return null;
    }

    // ---- approvals
    case 'getPending': {
      const req = pending.get(a.id);
      if (!req) return null;
      return { id: req.id, origin: req.origin, type: req.type, data: req.data };
    }
    case 'resolvePending':
      return resolveApproval(a.id, !!a.approved, a.choice);
    default:
      throw new Error(`Unknown operation ${op}`);
  }
}

// ------------------------------------------------------------------ messaging

function toRpcError(e) {
  if (e instanceof WalletError) return { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) };
  return { code: -32603, message: errorMessage(e) };
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !msg || typeof msg !== 'object') return false;
  const extensionPage = typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
  let work;
  if (msg.kind === 'ui' && extensionPage) {
    work = handleUi(String(msg.op), msg.args ?? {});
  } else if (
    msg.kind === 'dapp' && !extensionPage && sender.tab && sender.frameId === 0 &&
    typeof sender.origin === 'string' && /^https?:\/\/[^/]+$/.test(sender.origin) && typeof msg.method === 'string'
  ) {
    work = handleDapp(sender.origin, msg.method, msg.params);
  } else {
    return false;
  }
  work.then(
    (result) => reply({ result: result === undefined ? null : result }),
    (e) => reply({ error: toRpcError(e) }),
  );
  return true;
});

// Approval windows keep a port open and ping it, which keeps this worker alive while they wait.
chrome.runtime.onConnect.addListener((port) => {
  if (port.sender?.id !== chrome.runtime.id) return port.disconnect();
  port.onMessage.addListener(() => {});
});

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/ui/popup.html?view=tab') });
  }
});

// Lock if the auto-lock time passed while the worker was asleep.
(async () => {
  const [{ lastActive }, { settings }] = await Promise.all([session.get('lastActive'), load()]);
  if (lastActive && Date.now() - lastActive > settings.autoLockMinutes * 60000) await lock();
})();

