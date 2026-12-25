// Ksarovar Wallet: EIP-1193 provider for web pages (main world).
//
//   window.ksarovar          always
//   window.ethereum          only if no other wallet has taken it
//   EIP-6963 announcement    rdns "local.ksarovar.wallet"
//   "ksarovar#initialized"   event on window once the provider exists
//
// eth_sendTransaction makes the wallet sign a post-quantum (type 0x10, ML-DSA-44)
// transaction. ECDSA signing methods are refused; use ksr_signPersonalMessage.
'use strict';
(() => {
  if (window.ksarovar) return;
  const ORIGIN = window.location.origin;
  const listeners = new Map();
  const waiting = new Map();
  const state = { chainId: null, accounts: [] };

  class ProviderRpcError extends Error {
    constructor({ code, message, data }) {
      super(message);
      this.code = code;
      if (data !== undefined) this.data = data;
    }
  }

  function emit(event, ...args) {
    for (const fn of [...(listeners.get(event) || [])]) {
      try {
        fn(...args);
      } catch (e) {
        console.error('Ksarovar Wallet: listener error', e);
      }
    }
  }

  function setAccounts(a) {
    state.accounts = Array.isArray(a) ? a : [];
    provider.selectedAddress = state.accounts[0] || null;
  }

  function request(args) {
    if (!args || typeof args !== 'object' || typeof args.method !== 'string') {
      return Promise.reject(new ProviderRpcError({ code: -32600, message: 'request() expects { method, params }' }));
    }
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject, method: args.method });
      window.postMessage({ target: 'ksarovar-content', id, method: args.method, params: args.params }, ORIGIN);
    });
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || ev.origin !== ORIGIN) return;
    const d = ev.data;
    if (!d || d.target !== 'ksarovar-inpage') return;
    if (d.event) {
      if (d.event === 'accountsChanged') {
        const before = state.accounts.join();
        setAccounts(d.data);
        if (before === state.accounts.join()) return;
      }
      if (d.event === 'chainChanged') {
        if (state.chainId === d.data) return;
        state.chainId = d.data;
      }
      emit(d.event, d.data);
      return;
    }
    const w = waiting.get(d.id);
    if (!w) return;
    waiting.delete(d.id);
    if (d.error) return w.reject(new ProviderRpcError(d.error));
    if (w.method === 'eth_accounts' || w.method === 'eth_requestAccounts') setAccounts(d.result);
    if (w.method === 'eth_chainId') state.chainId = d.result;
    w.resolve(d.result);
  });

  const provider = {
    isKsarovar: true,
    isMetaMask: false,
    selectedAddress: null,
    get chainId() {
      return state.chainId;
    },
    get networkVersion() {
      return state.chainId ? String(parseInt(state.chainId, 16)) : null;
    },
    request,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return provider;
    },
    once(event, fn) {
      const wrap = (...a) => {
        provider.removeListener(event, wrap);
        fn(...a);
      };
      return provider.on(event, wrap);
    },
    removeListener(event, fn) {
      listeners.get(event)?.delete(fn);
      return provider;
    },
    off(event, fn) {
      return provider.removeListener(event, fn);
    },
    removeAllListeners(event) {
      if (event) listeners.delete(event);
      else listeners.clear();
      return provider;
    },
    isConnected: () => true,
    enable: () => request({ method: 'eth_requestAccounts' }),
    sendAsync(payload, cb) {
      request(payload).then(
        (result) => cb(null, { id: payload.id, jsonrpc: '2.0', result }),
        (error) => cb(error, { id: payload.id, jsonrpc: '2.0', error }),
      );
    },
    send(methodOrPayload, paramsOrCb) {
      if (typeof methodOrPayload === 'string') return request({ method: methodOrPayload, params: paramsOrCb });
      if (typeof paramsOrCb === 'function') return provider.sendAsync(methodOrPayload, paramsOrCb);
      throw new Error('Synchronous send() is not supported; use request().');
    },
  };

  Object.defineProperty(window, 'ksarovar', { value: provider, writable: false, configurable: false });
  if (!window.ethereum) {
    try {
      Object.defineProperty(window, 'ethereum', { value: provider, writable: true, configurable: true });
    } catch {
      /* another wallet locked window.ethereum: dapps can use EIP-6963 or window.ksarovar */
    }
  }

  // EIP-6963 multi-wallet discovery.
  const icon =
    'data:image/svg+xml;base64,' +
    btoa(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
        '<stop offset="0" stop-color="#22d3ee"/><stop offset="1" stop-color="#34d399"/></linearGradient></defs>' +
        '<rect width="64" height="64" rx="14" fill="#06121c"/>' +
        '<polygon points="32,6 54,19 54,45 32,58 10,45 10,19" fill="none" stroke="url(#g)" stroke-width="3"/>' +
        '<path d="M25 19v26M25 32l13-13M28 30l11 15" stroke="url(#g)" stroke-width="5" stroke-linecap="round" fill="none"/></svg>',
    );
  const info = Object.freeze({ uuid: crypto.randomUUID(), name: 'Ksarovar Wallet', icon, rdns: 'local.ksarovar.wallet' });
  const announce = () =>
    window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
  window.addEventListener('eip6963:requestProvider', announce);
  announce();
  window.dispatchEvent(new Event('ksarovar#initialized'));

  request({ method: 'eth_chainId' }).then(
    (chainId) => {
      state.chainId = chainId;
      emit('connect', { chainId });
    },
    () => {},
  );
})();
