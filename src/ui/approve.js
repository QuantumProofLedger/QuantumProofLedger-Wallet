// Ksarovar Wallet: approval window for requests from web pages.
// Closing the window rejects the request (the worker listens for it).
import { call, h, icon, identicon, background, burst, busyButton, toast, formatKsr, formatGwei, short, sameAddr, fromHex, fromUtf8 } from './common.js';

const id = new URLSearchParams(location.search).get('id');
const root = document.getElementById('root');
const LOGO = '../../assets/logo.jpg';

// Keep the service worker awake while the request waits.
const port = chrome.runtime.connect({ name: 'approve' });
setInterval(() => port.postMessage({ ping: Date.now() }), 20000);

let S = null;
let req = null;

const mount = (...nodes) => root.replaceChildren(background(), h('div', { class: 'app' }, ...nodes));
const errBox = () => h('div', { class: 'error-box', hidden: true, role: 'alert' });
const acct = (addr) => S.accounts.find((a) => sameAddr(a.address, addr));

function topbar(label) {
  return h('div', { class: 'topbar' },
    h('div', { class: 'brand' }, h('img', { src: LOGO, alt: '' }), h('div', {}, h('b', { text: 'KSAROVAR' }), h('small', { text: 'WALLET' }))),
    h('div', { class: 'grow' }),
    h('span', { class: 'pill' }, h('span', { class: 'dot on' }), h('span', { class: 'label', text: label || S.network.name })));
}

function siteHeader(title) {
  const u = new URL(req.origin);
  const local = ['127.0.0.1', 'localhost'].includes(u.hostname);
  return h('div', { class: 'site' },
    h('div', { class: 'globe' }, icon('globe')),
    h('div', { class: 'origin', text: u.host }),
    u.protocol === 'http:' && !local ? h('span', { class: 'badge warn', text: 'not encrypted (http)' }) : null,
    h('h1', { text: title }));
}

function footer(rejectLabel, approveLabel, onApprove, err, busyText) {
  const reject = h('button', { class: 'btn', text: rejectLabel });
  reject.addEventListener('click', async () => {
    await call('resolvePending', { id, approved: false }).catch(() => {});
    window.close();
  });
  const approve = h('button', { class: 'btn primary', text: approveLabel });
  busyButton(approve, onApprove, err, busyText);
  return { el: h('div', { class: 'footer-btns' }, reject, approve), approve };
}

function done(text) {
  const b = document.querySelector('.footer-btns .primary')?.getBoundingClientRect();
  if (b) burst(b.left + b.width / 2, b.top);
  toast(text);
  setTimeout(() => window.close(), 900);
}

// ------------------------------------------------------------------ views

function unlockFirst() {
  const pw = h('input', { class: 'input', type: 'password', placeholder: 'Password', autocomplete: 'current-password' });
  const err = errBox();
  const f = footer('Reject', 'Unlock', async () => {
    await call('unlock', { password: pw.value });
    S = await call('state');
    render();
  }, err, 'Unlocking…');
  pw.addEventListener('keydown', (e) => e.key === 'Enter' && f.approve.click());
  mount(topbar(), siteHeader('wants to use Ksarovar Wallet'), h('div', { class: 'view' },
    h('p', { class: 'subtitle center', text: 'Unlock the wallet to see the request.' }), pw, err), f.el);
  setTimeout(() => pw.focus(), 50);
}

function connect() {
  let chosen = acct(req.data.suggested)?.address ?? S.accounts[0].address;
  const list = h('div', { class: 'card', style: { padding: '6px' } });
  const draw = () => list.replaceChildren(...S.accounts.map((a) => h('div', {
    class: `item${sameAddr(a.address, chosen) ? ' selected' : ''}`, role: 'radio', 'aria-checked': String(sameAddr(a.address, chosen)), tabindex: 0,
    on: { click: () => { chosen = a.address; draw(); } },
  }, identicon(a.address, 30), h('span', { class: 'main' }, h('div', { class: 't', text: a.name }), h('div', { class: 's', text: short(a.address) })),
  sameAddr(a.address, chosen) ? icon('check', 'tick') : null)));
  draw();
  const err = errBox();
  const f = footer('Reject', 'Connect', async () => {
    await call('resolvePending', { id, approved: true, choice: { address: chosen } });
    done('Connected');
  }, err, 'Connecting…');
  const perm = (ok, text) => h('div', { class: `perm${ok ? '' : ' no'}` }, icon(ok ? 'check' : 'x'), h('span', { text }));
  mount(topbar(), siteHeader('wants to connect'), h('div', { class: 'view' },
    h('div', { class: 'section-label', style: { marginTop: 0 }, text: 'Account to share' }), list,
    h('div', { class: 'section-label', text: 'This site will be able to' }),
    perm(true, 'See the address and balance of this account'),
    perm(true, 'Ask you to approve transactions and messages'),
    perm(false, 'Move funds or sign anything without your approval'),
    err), f.el);
}

function transaction() {
  const d = req.data;
  const value = BigInt(d.value);
  const from = acct(d.from);
  const err = errBox();
  const kind = !d.to ? 'Deploy a contract' : d.dataBytes ? 'Contract call' : 'Send';
  const f = footer('Reject', 'Sign & send', async () => {
    const r = await call('resolvePending', { id, approved: true });
    done(`Sent · ${short(r.result, 6)}`);
  }, err, 'Signing with ML-DSA-44…');
  if (!d.enough) f.approve.disabled = true;
  const kv = (k, v, cls) => h('div', { class: `kv${cls ? ` ${cls}` : ''}` }, h('span', { text: k }), typeof v === 'string' ? h('span', { text: v }) : h('span', {}, v));
  mount(topbar(d.networkName), siteHeader(kind === 'Send' ? 'wants you to send' : `asks: ${kind.toLowerCase()}`), h('div', { class: 'view' },
    h('div', { class: 'amount-big' }, h('b', { text: `${formatKsr(value)} ` }), h('b', { class: 'gt', text: d.symbol })),
    h('div', { class: 'card flow', style: { marginTop: '10px' } },
      h('div', { class: 'end' }, identicon(d.from, 28), h('div', {}, h('b', { text: from?.name ?? 'Account' }), h('span', { text: short(d.from) }))),
      h('span', { class: 'arrow' }, icon('arrow')),
      d.to ? h('div', { class: 'end' }, identicon(d.to, 28), h('div', {}, h('b', { text: acct(d.to)?.name ?? (d.dataBytes ? 'Contract' : 'Recipient') }), h('span', { text: short(d.to) })))
        : h('div', { class: 'end' }, h('span', { class: 'arrow' }, icon('spark')), h('div', {}, h('b', { text: 'New contract' }), h('span', { text: `${d.dataBytes} bytes` })))),
    h('div', { class: 'card tight' },
      kv('Network', `${d.networkName} (${d.chainId})`),
      d.selector ? kv('Function', h('span', { class: 'mono', text: d.selector })) : null,
      d.dataBytes ? kv('Call data', `${d.dataBytes.toLocaleString()} bytes`) : null,
      kv('Gas limit', BigInt(d.gas).toLocaleString()),
      kv('Max fee per gas', `${formatGwei(d.maxFeePerGas)} gwei`),
      kv('Expected fee', `${formatKsr(BigInt(d.expectedFee), 8)} ${d.symbol}`),
      kv('Total (max)', `${formatKsr(BigInt(d.maxCost), 8)} ${d.symbol}`, 'total')),
    d.dataBytes ? h('details', { class: 'more' }, h('summary', { text: 'Show call data' }), h('div', { class: 'code', text: d.data })) : null,
    d.enough ? null : h('div', { class: 'warn-box', text: `Not enough ${d.symbol}: the account has ${formatKsr(BigInt(d.balance), 6)}.` }),
    h('div', { class: 'pq-sign' }, icon('shield'), h('span', { text: 'Your wallet signs a post-quantum type 0x10 transaction with ML-DSA-44 and checks the signature before sending. The nonce comes from the node, not the site.' })),
    err), f.el);
}

function message() {
  const bytes = fromHex(req.data.message);
  let text = null;
  try {
    text = fromUtf8(bytes);
    if (/[\u0000-\u0008\u000e-\u001f]/.test(text)) text = null;
  } catch {
    text = null;
  }
  const err = errBox();
  const f = footer('Reject', 'Sign', async () => {
    await call('resolvePending', { id, approved: true });
    done('Message signed');
  }, err, 'Signing…');
  const from = acct(req.data.from);
  mount(topbar(), siteHeader('asks you to sign a message'), h('div', { class: 'view' },
    h('div', { class: 'row', style: { marginBottom: '10px' } }, identicon(req.data.from, 26), h('b', { text: from?.name ?? short(req.data.from) }), h('span', { class: 'dim mono small', text: short(req.data.from) })),
    h('div', { class: 'section-label', style: { marginTop: 0 }, text: text !== null ? `Message · ${bytes.length} bytes` : `Binary message · ${bytes.length} bytes` }),
    h('div', { class: 'msg-box', text: text ?? req.data.message }),
    h('div', { class: 'pq-sign' }, icon('shield'), h('span', { text: 'Signed with ML-DSA-44 after the prefix "\\x19Ksarovar Signed Message:\\n" + length. It cannot be used as a transaction. Only sign messages from sites you trust.' })),
    err), f.el);
}

function switchNetwork() {
  const err = errBox();
  const f = footer('Cancel', 'Switch network', async () => {
    await call('resolvePending', { id, approved: true });
    done('Network switched');
  }, err);
  mount(topbar(), siteHeader('wants to switch the network'), h('div', { class: 'view' },
    h('div', { class: 'card flow' },
      h('div', { class: 'end' }, h('span', { class: 'arrow' }, icon('hex')), h('div', {}, h('b', { text: req.data.from }), h('span', { text: 'current' }))),
      h('span', { class: 'arrow' }, icon('arrow')),
      h('div', { class: 'end' }, h('span', { class: 'arrow' }, icon('hex')), h('div', {}, h('b', { text: req.data.name }), h('span', { text: `chain ${req.data.chainId}` })))),
    h('p', { class: 'subtitle', style: { marginTop: '12px' }, text: 'The wallet switches for every site. You can switch back at any time.' }), err), f.el);
}

function addNetwork() {
  const n = req.data.network;
  const err = errBox();
  const u = new URL(n.rpcUrl);
  const f = footer('Cancel', 'Add & switch', async () => {
    if (!['127.0.0.1', 'localhost'].includes(u.hostname)) {
      const ok = await chrome.permissions.request({ origins: [`${u.protocol}//${u.hostname}/*`] });
      if (!ok) throw new Error('The wallet needs permission to reach that RPC host.');
    }
    await call('resolvePending', { id, approved: true });
    done('Network added');
  }, err);
  const kv = (k, v) => h('div', { class: 'kv' }, h('span', { text: k }), h('span', { class: 'mono small', text: v || '—' }));
  mount(topbar(), siteHeader('wants to add a network'), h('div', { class: 'view' },
    h('div', { class: 'card tight' }, kv('Name', n.name), kv('Chain ID', String(n.chainId)), kv('RPC URL', n.rpcUrl), kv('Symbol', n.symbol), kv('Explorer', n.explorerUrl)),
    h('div', { class: 'warn-box', text: 'A network can show false balances and see your activity. Add only networks you trust. The wallet checks the chain ID before every signature.' }),
    err), f.el);
}

function gone() {
  mount(h('div', { class: 'view welcome' },
    h('div', { class: 'status-hero' }, h('div', { class: 'big-ico err' }, icon('warn')), h('h2', { text: 'Nothing to approve' }),
      h('p', { text: 'This request was already answered, or the site stopped waiting.' })),
    h('button', { class: 'btn', text: 'Close', on: { click: () => window.close() } })));
}

function render() {
  if (!req) return gone();
  if (!S.unlocked) return unlockFirst();
  ({ connect, transaction, message, switchNetwork, addNetwork }[req.type] ?? gone)();
}

(async () => {
  [S, req] = await Promise.all([call('state'), call('getPending', { id })]);
  render();
})().catch((e) => {
  root.textContent = e.message;
});
