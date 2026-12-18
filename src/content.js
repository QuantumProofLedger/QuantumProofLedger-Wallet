// Ksarovar Wallet: content script (isolated world).
// Relays requests from the page's provider (inpage.js) to the service worker and
// wallet events back to the page. It adds nothing to a request: the worker
// identifies the site from Chrome's sender information.
'use strict';
(() => {
  const ORIGIN = window.location.origin;
  if (!/^https?:\/\//.test(ORIGIN)) return;

  const toPage = (msg) => window.postMessage({ target: 'ksarovar-inpage', ...msg }, ORIGIN);

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || ev.origin !== ORIGIN) return;
    const d = ev.data;
    if (!d || d.target !== 'ksarovar-content' || typeof d.id !== 'string' || typeof d.method !== 'string') return;
    let sent;
    try {
      sent = chrome.runtime.sendMessage({ kind: 'dapp', method: d.method, params: d.params });
    } catch {
      toPage({ id: d.id, error: { code: 4900, message: 'Ksarovar Wallet was updated or removed. Reload the page.' } });
      return;
    }
    sent.then(
      (resp) => toPage({ id: d.id, ...(resp || { error: { code: -32603, message: 'No answer from Ksarovar Wallet.' } }) }),
      (e) => toPage({ id: d.id, error: { code: -32603, message: `Ksarovar Wallet: ${e.message}` } }),
    );
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.kind !== 'ksr-event' || typeof msg.event !== 'string') return;
    if (Array.isArray(msg.origins) && !msg.origins.includes(ORIGIN)) return;
    toPage({ event: msg.event, data: msg.data });
  });
})();
