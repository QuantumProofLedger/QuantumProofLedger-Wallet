// Ksarovar Wallet: popup (also opened as a full tab with ?view=tab).
import {
  call, h, icon, identicon, qrSvg, toast, copyText, timeAgo, openTab, background, burst, busyButton,
  formatKsr, formatGwei, parseKsr, short, checksum, checksumOk, isAddress, isHexData, sameAddr,
} from './common.js';
import { newMnemonic, checkMnemonic, parseSeed } from '../lib/pq.js';

const IS_TAB = new URLSearchParams(location.search).get('view') === 'tab';
if (IS_TAB) document.documentElement.classList.add('is-tab');
const root = document.getElementById('root');
const LOGO = '../../assets/logo.jpg';
const TAB_URL = chrome.runtime.getURL('src/ui/popup.html?view=tab');

let S = null; // wallet state from the worker
let timers = [];
const cache = { balances: {}, block: null, chainOk: true, online: null, activity: null, homeTab: 'activity' };

// ------------------------------------------------------------------ framework

const refresh = async () => (S = await call('state'));
const sym = () => S?.network?.symbol || 'KSR';
const acct = (addr) => S.accounts.find((a) => sameAddr(a.address, addr));
const nameOr = (addr) => (addr ? acct(addr)?.name ?? short(addr) : 'new contract');
const selected = () => acct(S.selected) ?? S.accounts[0];
const host = (origin) => origin.replace(/^https?:\/\//, '');

function every(ms, fn) {
  timers.push(setInterval(fn, ms));
}

function mount(...nodes) {
  timers.forEach(clearInterval);
  timers = [];
  closeSheet();
  root.replaceChildren(background(), h('div', { class: 'app' }, ...nodes));
}

function go(name, data) {
  const v = VIEWS[name];
  Promise.resolve().then(() => v(data)).catch((e) => {
    if (/locked/i.test(e.message)) return go('unlock');
    toast(e.message, true);
  });
}

function brandBar() {
  const net = S.network;
  const netPill = h('button', { class: 'pill', title: `${net.name} · chain ${net.chainId}`, on: { click: networkSheet } },
    h('span', { class: `dot ${cache.online === false ? 'off' : cache.online ? 'on' : ''}`, id: 'net-dot' }),
    h('span', { class: 'label', text: net.name }), icon('chev'));
  return h('div', { class: 'topbar' },
    h('div', { class: 'brand' }, h('img', { src: LOGO, alt: '' }), h('div', {}, h('b', { text: 'KSAROVAR' }), h('small', { text: 'WALLET' }))),
    h('div', { class: 'grow' }),
    netPill,
    h('button', { class: 'icon-btn', title: 'Settings', on: { click: () => go('settings') } }, icon('settings')));
}

function backBar(title, onBack = () => go('home')) {
  return h('div', { class: 'topbar' },
    h('button', { class: 'icon-btn', title: 'Back', on: { click: onBack } }, icon('back')),
    h('b', { class: 'grow', text: title, style: { fontSize: '15px' } }),
    h('img', { src: LOGO, alt: '', style: { width: '24px', height: '24px', borderRadius: '7px' } }));
}

const field = (label, input, hint) => h('label', { class: 'field' }, h('span', { text: label }), input, hint);
const errBox = () => h('div', { class: 'error-box', hidden: true, role: 'alert' });

function pwInput(placeholder = 'Password', autocomplete = 'current-password') {
  const input = h('input', { class: 'input', type: 'password', placeholder, autocomplete });
  const eye = h('button', { class: 'icon-btn suffix', type: 'button', title: 'Show or hide', on: { click: () => (input.type = input.type === 'password' ? 'text' : 'password') } }, icon('eye'));
  return { wrap: h('div', { class: 'input-wrap' }, input, eye), input };
}

// ------------------------------------------------------------------ sheets

let sheetEls = null;
function closeSheet() {
  if (!sheetEls) return;
  sheetEls.forEach((e) => e.remove());
  sheetEls = null;
}
function sheet(title, ...content) {
  closeSheet();
  const back = h('div', { class: 'sheet-back', on: { click: closeSheet } });
  const s = h('div', { class: 'sheet', role: 'dialog', 'aria-label': title }, h('h3', { text: title }), ...content);
  sheetEls = [back, s];
  document.body.append(back, s);
  s.querySelector('input')?.focus();
  return s;
}

/** Asks for the wallet password (and optional extra fields); runs action(values) and closes on success. */
function passwordSheet(title, note, action, { confirmLabel = 'Confirm', extra = [] } = {}) {
  const pw = pwInput('Wallet password');
  const err = errBox();
  const extras = extra.map((x) => ({ ...x, ...pwInput(x.placeholder, 'new-password') }));
  const btn = h('button', { class: 'btn primary', text: confirmLabel });
  busyButton(btn, async () => {
    const values = { password: pw.input.value };
    for (const x of extras) values[x.key] = x.input.value;
    await action(values);
  }, err, 'Checking…');
  const s = sheet(title, note ? h('p', { class: 'subtitle', text: note }) : null, pw.wrap,
    ...extras.map((x) => h('div', { style: { marginTop: '10px' } }, field(x.label, x.wrap))), err,
    h('div', { class: 'btns' }, h('button', { class: 'btn', text: 'Cancel', on: { click: closeSheet } }), btn));
  s.addEventListener('keydown', (e) => e.key === 'Enter' && btn.click());
}

// ------------------------------------------------------------------ onboarding

function orb(size) {
  const ring = (cls) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 100 100');
    svg.setAttribute('class', cls);
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    p.setAttribute('points', '50,3 91,26.5 91,73.5 50,97 9,73.5 9,26.5');
    svg.append(p);
    return svg;
  };
  const o = h('div', { class: 'orb' }, ring('o1'), ring('o2'), h('img', { src: LOGO, alt: 'Ksarovar' }));
  if (size) Object.assign(o.style, { transform: `scale(${size})`, margin: '0 auto 4px' });
  return o;
}

function welcome() {
  const startIn = (route) => () => {
    if (IS_TAB) return go(route);
    openTab(`${TAB_URL}#${route}`);
    window.close();
  };
  mount(h('div', { class: 'view welcome' },
    orb(),
    h('h1', {}, 'Your ', h('span', { class: 'gt', text: 'quantum-safe' }), ' wallet for Ksarovar'),
    h('p', { text: 'Accounts are ML-DSA-44 lattice keys (NIST FIPS 204). A quantum computer that breaks Ethereum and Bitcoin keys cannot forge yours.' }),
    h('div', { class: 'row', style: { justifyContent: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '20px' } },
      h('span', { class: 'badge pq' }, icon('shield'), 'ML-DSA-44'), h('span', { class: 'badge info', text: '24-word phrase' }), h('span', { class: 'badge ok', text: 'No ECDSA' })),
    h('button', { class: 'btn primary', on: { click: startIn('create') } }, icon('plus'), 'Create a new wallet'),
    h('button', { class: 'btn', on: { click: startIn('import') } }, icon('import'), 'I already have a wallet'),
    IS_TAB ? null : h('p', { class: 'tiny dim', style: { marginTop: '14px' }, text: 'Setup opens in a tab so you can write your recovery phrase down calmly.' })));
}

function strengthOf(pw) {
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter((r) => r.test(pw)).length;
  return Math.min(100, pw.length * 5 + classes * 10);
}

function passwordStep({ title, subtitle, onNext, nextLabel = 'Continue', dots }) {
  const a = pwInput('New password (8+ characters)', 'new-password');
  const b = pwInput('Confirm password', 'new-password');
  const bar = h('i');
  const ok = h('input', { type: 'checkbox' });
  const err = errBox();
  a.input.addEventListener('input', () => (bar.style.width = `${strengthOf(a.input.value)}%`));
  const next = h('button', { class: 'btn primary', text: nextLabel });
  busyButton(next, async () => {
    if (a.input.value.length < 8) throw new Error('Use at least 8 characters.');
    if (a.input.value !== b.input.value) throw new Error('The two passwords are different.');
    if (!ok.checked) throw new Error('Tick the box to confirm you understand.');
    await onNext(a.input.value);
  }, err, 'Encrypting…');
  return [dots, h('div', { class: 'title', text: title }), h('p', { class: 'subtitle', text: subtitle }),
    h('div', { class: 'stack' }, a.wrap, h('div', { class: 'strength' }, bar), b.wrap,
      h('label', { class: 'check' }, ok, h('span', { text: 'Ksarovar Wallet cannot recover this password. It unlocks the wallet on this browser only.' }))),
    err, h('div', { class: 'btns' }, next)];
}

const stepDots = (n, of = 3) => h('div', { class: 'steps-dots' }, Array.from({ length: of }, (_, i) => h('i', { class: i < n ? 'on' : '' })));

function phraseGrid(mnemonic, blurred = true) {
  const words = mnemonic.split(' ');
  const grid = h('div', { class: `phrase${blurred ? ' blur' : ''}` }, words.map((w, i) => h('div', { class: 'w' }, h('i', { text: i + 1 }), h('span', { text: w }))));
  if (blurred) {
    const cover = h('button', { class: 'cover', type: 'button', style: { border: 0 } }, h('span', { class: 'btn sm' }, icon('eye'), 'Click to reveal'));
    cover.addEventListener('click', () => {
      grid.classList.remove('blur');
      cover.remove();
    });
    grid.append(cover);
  }
  return grid;
}

function create() {
  const draft = { password: null, mnemonic: newMnemonic() };
  const back = backBar('Create wallet', () => go(S.initialized ? 'home' : 'welcome'));

  const step1 = () => mount(back, h('div', { class: 'view' }, ...passwordStep({
    dots: stepDots(1),
    title: 'Protect your wallet',
    subtitle: 'This password encrypts your keys on this device (scrypt + AES-256-GCM).',
    onNext: async (pw) => {
      draft.password = pw;
      step2();
    },
  })));

  const step2 = () => {
    const saved = h('input', { type: 'checkbox' });
    const err = errBox();
    const next = h('button', { class: 'btn primary', text: 'I saved it, continue' });
    next.addEventListener('click', () => {
      if (!saved.checked) {
        err.textContent = 'Tick the box once your phrase is written down.';
        err.hidden = false;
        return;
      }
      step3();
    });
    mount(back, h('div', { class: 'view' }, stepDots(2),
      h('div', { class: 'title', text: 'Your recovery phrase' }),
      h('p', { class: 'subtitle', text: 'These 24 words are the only backup of every account in this wallet. Write them down in order and keep them offline. Anyone with them controls your funds.' }),
      phraseGrid(draft.mnemonic),
      h('div', { class: 'row between', style: { marginTop: '10px' } },
        h('button', { class: 'link small', on: { click: () => copyText(draft.mnemonic, 'Phrase copied: clear your clipboard after use') } }, 'Copy to clipboard'),
        h('span', { class: 'badge pq' }, icon('shield'), '256-bit')),
      h('div', { class: 'info-box' }, '24 words carry 256 bits of entropy, so even Grover\'s quantum search leaves 128-bit security.'),
      h('label', { class: 'check', style: { marginTop: '12px' } }, saved, h('span', { text: 'I wrote down my recovery phrase.' })),
      err, h('div', { class: 'btns' }, next)));
  };

  const step3 = () => {
    const words = draft.mnemonic.split(' ');
    const picks = [];
    while (picks.length < 3) {
      const i = Math.floor(Math.random() * 24);
      if (!picks.includes(i)) picks.push(i);
    }
    picks.sort((x, y) => x - y);
    let k = 0;
    const prompt = h('div', { class: 'section-label' });
    const quiz = h('div', { class: 'quiz' });
    const err = errBox();
    const progress = h('div', { class: 'row', style: { gap: '6px', justifyContent: 'center', marginTop: '14px' } });
    const ask = () => {
      const want = picks[k];
      prompt.textContent = `Select word #${want + 1}`;
      const options = new Set([words[want]]);
      while (options.size < 9) options.add(words[Math.floor(Math.random() * 24)]);
      quiz.replaceChildren(...[...options].sort(() => Math.random() - 0.5).map((w) => h('button', {
        type: 'button', text: w,
        on: {
          click: async (ev) => {
            if (w !== words[want]) {
              ev.currentTarget.classList.add('wrong');
              return;
            }
            ev.currentTarget.classList.add('right');
            progress.children[k].className = 'badge ok';
            k++;
            if (k < 3) return setTimeout(ask, 250);
            quiz.querySelectorAll('button').forEach((b) => (b.disabled = true));
            prompt.textContent = 'Creating your wallet…';
            try {
              await call('createFromPhrase', { password: draft.password, mnemonic: draft.mnemonic });
              draft.mnemonic = null;
              draft.password = null;
              await refresh();
              burst(innerWidth / 2, innerHeight / 2);
              toast('Wallet created');
              go('home');
            } catch (e) {
              err.textContent = e.message;
              err.hidden = false;
            }
          },
        },
      })));
    };
    picks.forEach((p) => progress.append(h('span', { class: 'badge', text: `#${p + 1}` })));
    mount(back, h('div', { class: 'view' }, stepDots(3),
      h('div', { class: 'title', text: 'Confirm your phrase' }),
      h('p', { class: 'subtitle', text: 'Pick the right words to show you saved the phrase.' }),
      prompt, quiz, progress, err,
      h('button', { class: 'btn ghost', style: { marginTop: '10px' }, text: 'Show the phrase again', on: { click: step2 } })));
    ask();
  };
  step1();
}

function importWallet(mode = 'phrase') {
  const back = backBar('Import wallet', () => go('welcome'));
  const err = errBox();
  const seg = h('div', { class: 'segment' });
  const body = h('div');
  const modes = { phrase: 'Phrase', seed: 'Private key', keystore: 'Keystore' };
  let inputs = {};

  const render = () => {
    seg.replaceChildren(...Object.entries(modes).map(([k, label]) => h('button', { type: 'button', class: k === mode ? 'on' : '', text: label, on: { click: () => { mode = k; render(); } } })));
    err.hidden = true;
    if (mode === 'phrase') {
      inputs = { phrase: h('textarea', { placeholder: 'word1 word2 word3 … (12 or 24 words)', rows: 4, spellcheck: false, autocomplete: 'off' }) };
      body.replaceChildren(field('Recovery phrase', inputs.phrase, h('div', { class: 'hint', text: 'A Ksarovar Wallet phrase restores every account made from it.' })));
    } else if (mode === 'seed') {
      const s = pwInput('64 hex characters, 0x optional', 'off');
      s.input.classList.add('mono');
      inputs = { seed: s.input };
      body.replaceChildren(field('ML-DSA-44 private key (seed)', s.wrap, h('div', { class: 'hint', text: 'The 32-byte seed used by ksr-keygen, ksr-wallet and the faucet.' })));
    } else {
      const ks = keystorePicker();
      const kp = pwInput('Keystore password');
      inputs = { keystore: ks, keystorePassword: kp.input };
      body.replaceChildren(ks.el, h('div', { style: { marginTop: '10px' } }, field('Keystore password', kp.wrap)));
    }
  };

  const pwA = pwInput('New wallet password (8+ characters)', 'new-password');
  const pwB = pwInput('Confirm password', 'new-password');
  const btn = h('button', { class: 'btn primary', text: 'Import wallet' });
  busyButton(btn, async () => {
    if (pwA.input.value.length < 8) throw new Error('The wallet password needs at least 8 characters.');
    if (pwA.input.value !== pwB.input.value) throw new Error('The two passwords are different.');
    const password = pwA.input.value;
    if (mode === 'phrase') await call('createFromPhrase', { password, mnemonic: checkMnemonic(inputs.phrase.value) });
    else if (mode === 'seed') await call('createFromSeed', { password, seed: parseSeed(inputs.seed.value) });
    else await call('createFromKeystore', { password, keystore: await inputs.keystore.text(), keystorePassword: inputs.keystorePassword.value });
    await refresh();
    burst(innerWidth / 2, innerHeight / 2);
    toast('Wallet imported');
    go('home');
  }, err, 'Importing…');

  mount(back, h('div', { class: 'view' },
    h('div', { class: 'title', text: 'Import a wallet' }),
    h('p', { class: 'subtitle', text: 'Use a Ksarovar Wallet recovery phrase, an ML-DSA-44 private key, or a ksarovar-pq-keystore file.' }),
    seg, body,
    h('div', { class: 'section-label', text: 'New password for this browser' }),
    h('div', { class: 'stack' }, pwA.wrap, pwB.wrap), err, h('div', { class: 'btns' }, btn)));
  render();
}

/** Keystore input: paste the JSON, or choose the file (in a tab, since a file dialog closes the popup). */
function keystorePicker(route = 'import-keystore') {
  const area = h('textarea', { placeholder: '{"version":1,"kind":"ksarovar-pq-keystore", …}', rows: 4, spellcheck: false });
  const file = h('input', { type: 'file', accept: '.json,application/json', hidden: true });
  file.addEventListener('change', async () => {
    if (file.files[0]) area.value = await file.files[0].text();
  });
  const choose = h('button', { class: 'btn sm', type: 'button' }, icon('import'), 'Choose file');
  choose.addEventListener('click', () => {
    if (IS_TAB) return file.click();
    openTab(`${TAB_URL}#${route}`);
    window.close();
  });
  return {
    el: h('div', {}, field('Keystore JSON', area), h('div', { class: 'row', style: { marginTop: '8px' } }, choose, h('span', { class: 'tiny dim', text: IS_TAB ? 'or paste it above' : 'opens in a tab' }), file)),
    text: async () => area.value.trim(),
  };
}

function unlock() {
  const pw = pwInput('Password');
  const err = errBox();
  const btn = h('button', { class: 'btn primary' }, icon('lock'), 'Unlock');
  busyButton(btn, async () => {
    await call('unlock', { password: pw.input.value });
    await refresh();
    go('home');
  }, err, 'Unlocking…');
  pw.input.addEventListener('keydown', (e) => e.key === 'Enter' && btn.click());
  mount(h('div', { class: 'view welcome' },
    orb(0.85),
    h('h1', {}, 'Welcome ', h('span', { class: 'gt', text: 'back' })),
    h('p', { text: 'Unlock your quantum-safe wallet.' }),
    h('div', { style: { width: '100%' } }, pw.wrap), err,
    h('div', { style: { width: '100%', marginTop: '14px' } }, btn),
    h('button', { class: 'link small', style: { marginTop: '18px' }, text: 'Forgot your password?', on: { click: resetSheet } })));
  setTimeout(() => pw.input.focus(), 50);
}

function resetSheet() {
  const input = h('input', { class: 'input', placeholder: 'Type REMOVE', autocomplete: 'off' });
  const err = errBox();
  const btn = h('button', { class: 'btn danger', text: 'Remove wallet' });
  busyButton(btn, async () => {
    await call('removeWallet', { confirm: input.value.trim() });
    await refresh();
    toast('Wallet removed');
    go('welcome');
  }, err);
  sheet('Remove the wallet from this browser',
    h('p', { class: 'subtitle', text: 'This deletes the encrypted keys, connected sites and history here. You can restore the wallet with its recovery phrase (and imported accounts with their keys). Without them the funds are lost.' }),
    input, err, h('div', { class: 'btns' }, h('button', { class: 'btn', text: 'Cancel', on: { click: closeSheet } }), btn));
}

// ------------------------------------------------------------------ home

async function home() {
  if (!S.unlocked) return go('unlock');
  const me = selected();
  const balance = h('div', { class: 'balance loading' }, '0.0000', h('small', { text: sym() }));
  const sub = h('div', { class: 'sub' }, h('span', { class: 'dot' }), 'Connecting…');
  const addrChip = h('button', { class: 'addr-chip', title: 'Copy address', on: { click: () => copyText(me.address, 'Address copied') } }, short(me.address), icon('copy'));
  const net = S.network;

  const action = (label, ic, fn, primary, disabled) => h('button', { class: `action${primary ? ' primary' : ''}`, disabled, on: { click: fn } }, h('span', { class: 'disc' }, icon(ic)), label);
  const actions = h('div', { class: 'actions' },
    action('Send', 'send', () => go('send'), true),
    action('Receive', 'receive', () => go('receive')),
    action('Faucet', 'drop', async () => {
      await navigator.clipboard.writeText(me.address).catch(() => {});
      toast('Address copied: paste it in the faucet');
      setTimeout(() => openTab(net.faucetUrl), 600);
    }, false, !net.faucetUrl),
    action('Explorer', 'cube', () => openTab(`${net.explorerUrl}/#/address/${me.address}`), false, !net.explorerUrl));

  const tabBody = h('div', { class: 'tab-body' });
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const showTab = (t) => {
    cache.homeTab = t;
    tabs.replaceChildren(...[['activity', 'Activity'], ['sites', 'Sites'], ['security', 'Security']].map(([k, label]) =>
      h('button', { class: `tab${k === t ? ' on' : ''}`, role: 'tab', text: label, on: { click: () => showTab(k) } })));
    if (t === 'activity') renderActivity(tabBody, me);
    else if (t === 'sites') renderSites(tabBody, me);
    else renderSecurity(tabBody, me);
  };

  mount(brandBar(), h('div', { class: 'view flush' },
    h('div', { class: 'acct-bar' },
      h('button', { class: 'acct-btn', title: 'Accounts', on: { click: accountsSheet } }, identicon(me.address, 30), h('b', { text: me.name }), icon('chev', 'chev')),
      addrChip),
    h('div', { class: 'hero' },
      h('div', { class: 'shield-badge' }, h('span', { class: 'badge pq' }, icon('shield'), 'QUANTUM-SAFE · ML-DSA-44')),
      balance, sub),
    actions, tabs, tabBody));
  showTab(cache.homeTab);

  let last = null;
  const tickBalances = async () => {
    try {
      const r = await call('balances');
      cache.balances = r.balances;
      cache.online = true;
      cache.chainOk = r.chainOk;
      const wei = r.balances[me.address] ?? '0x0';
      const txt = formatKsr(BigInt(wei), 4);
      balance.classList.remove('loading');
      balance.replaceChildren(txt, h('small', { class: 'gt', text: sym() }));
      if (last !== null && last !== wei) {
        balance.classList.remove('flash');
        void balance.offsetWidth;
        balance.classList.add('flash');
      }
      last = wei;
      sub.replaceChildren(h('span', { class: 'dot on' }), r.chainOk ? `Live · block #${r.block.toLocaleString()}` : `Node is chain ${r.nodeChainId}, expected ${net.chainId}`);
      if (!r.chainOk) sub.style.color = 'var(--warn)';
    } catch (e) {
      cache.online = false;
      sub.replaceChildren(h('span', { class: 'dot off' }), 'Node offline');
      sub.title = e.message;
    }
    document.getElementById('net-dot')?.setAttribute('class', `dot ${cache.online ? 'on' : 'off'}`);
  };
  tickBalances();
  every(4000, tickBalances);
  every(12000, () => cache.homeTab === 'activity' && renderActivity(tabBody, me, true));
  every(5000, async () => {
    const st = await call('state');
    if (!st.unlocked) {
      S = st;
      go('unlock');
    }
  });
}

async function renderActivity(box, me, quiet = false) {
  if (!quiet || !cache.activity) {
    box.replaceChildren(h('div', { class: 'empty' }, h('div', { class: 'hexspin', style: { width: '30px', height: '30px', marginBottom: '8px' } }), 'Reading recent blocks…'));
  }
  let r;
  try {
    r = await call('activity');
  } catch (e) {
    box.replaceChildren(h('div', { class: 'empty' }, icon('warn'), e.message));
    return;
  }
  if (cache.homeTab !== 'activity' || !box.isConnected) return;
  cache.activity = r.items;
  const items = r.items.filter((x) => sameAddr(x.from, me.address) || sameAddr(x.to, me.address));
  if (!items.length) {
    box.replaceChildren(h('div', { class: 'empty' }, icon('activity'), 'No transactions yet for this account.', h('br'),
      S.network.faucetUrl ? h('a', { text: 'Get test KSR from the faucet', on: { click: () => openTab(S.network.faucetUrl) } }) : null));
    return;
  }
  box.replaceChildren(...items.slice(0, 40).map((x, i) => activityItem(x, me, i)));
}

function activityItem(x, me, i) {
  const out = sameAddr(x.from, me.address);
  const kinds = {
    send: ['Sent', 'send'], receive: ['Received', 'receive'], call: ['Contract call', 'code'], deploy: ['Contract deployed', 'spark'],
  };
  const [title, ic] = !out ? kinds.receive : kinds[x.kind] ?? kinds.send;
  const value = BigInt(x.value || '0x0');
  const status = x.status === 'pending' ? h('span', { class: 'badge warn', text: 'pending' })
    : x.status === 'failed' ? h('span', { class: 'badge err', text: 'failed' })
      : h('span', { class: 'badge pq', title: x.type === '0x11' ? 'Signed with ML-DSA-44 (blob transaction, type 0x11)' : 'Signed with ML-DSA-44 (type 0x10)', text: 'PQ ✓' });
  const who = out ? (x.to ? `To ${nameOr(x.to)}` : 'New contract') : `From ${nameOr(x.from)}`;
  const parts = [who, timeAgo(x.time)];
  if (x.origin) parts.push(host(x.origin));
  return h('button', {
    class: 'item', style: { animationDelay: `${Math.min(i, 10) * 30}ms` }, title: x.hash,
    on: { click: () => S.network.explorerUrl ? openTab(`${S.network.explorerUrl}/#/tx/${x.hash}`) : copyText(x.hash, 'Hash copied') },
  },
  h('span', { class: `ico${!out ? ' in' : ''}${x.status === 'failed' ? ' fail' : ''}${x.status === 'pending' ? ' pend' : ''}` }, icon(x.status === 'failed' ? 'x' : ic)),
  h('span', { class: 'main' }, h('div', { class: 't', text: title }), h('div', { class: 's', text: parts.join(' · ') })),
  h('span', { class: `amt ${out ? 'neg' : 'pos'}` }, value > 0n ? h('div', { text: `${out ? '−' : '+'}${formatKsr(value, 4)} ${sym()}` }) : null, status));
}

function renderSites(box, me) {
  const sites = Object.entries(S.sites);
  if (!sites.length) {
    box.replaceChildren(h('div', { class: 'empty' }, icon('globe'), 'No connected sites.', h('br'), h('span', { class: 'tiny', text: 'Dapps ask to connect with eth_requestAccounts.' })));
    return;
  }
  box.replaceChildren(...sites.map(([origin, s]) => {
    const a = acct(s.address);
    const useMe = !sameAddr(s.address, me.address) ? h('button', {
      class: 'btn sm', text: `Use ${me.name}`,
      on: { click: async () => { await call('setSiteAccount', { origin, address: me.address }); await refresh(); renderSites(box, me); toast('Site switched'); } },
    }) : null;
    const disc = h('button', {
      class: 'btn sm danger', text: 'Disconnect',
      on: { click: async () => { await call('disconnect', { origin }); await refresh(); renderSites(box, me); toast('Disconnected'); } },
    });
    return h('div', { class: 'item', style: { cursor: 'default' } },
      h('span', { class: 'ico' }, icon('globe')),
      h('span', { class: 'main' }, h('div', { class: 't', text: host(origin) }), h('div', { class: 's', text: `${a?.name ?? short(s.address)} · since ${new Date(s.connectedAt).toLocaleDateString()}` })),
      h('span', { class: 'row', style: { gap: '6px' } }, useMe, disc));
  }));
}

function renderSecurity(box, me) {
  const fact = (big, label, cls = '') => h('div', { class: `fact ${cls}` }, h('b', { text: big }), h('span', { text: label }));
  box.replaceChildren(
    h('div', { class: 'card shield-hero' },
      h('div', { class: 'shield' }, icon('shield')),
      h('div', {}, h('b', { text: `${me.name} is quantum-safe` }),
        h('div', { class: 'small muted', text: 'Signed with ML-DSA-44, a lattice signature that Shor\'s algorithm does not break. ECDSA is never used.' }))),
    h('div', { class: 'facts' },
      fact('ML-DSA-44', 'signature (NIST FIPS 204)', 'pq'),
      fact('2,420 B', 'per signature'),
      fact('1,312 B', 'public key'),
      fact('0x10', 'transaction type'),
      fact(S.hasPhrase ? '256-bit' : 'single key', 'recovery phrase entropy', 'ok'),
      fact('AES-256', 'vault cipher + scrypt', 'ok')),
    h('p', { class: 'small muted', style: { margin: '12px 2px 6px' } },
      'Every transaction is signed on this device with the FIPS 204 context "ksarovar/tx/v1" and verified by the wallet before it is sent. Messages use a separate prefix, so one can never pass for the other.'),
    S.network.explorerUrl ? h('button', { class: 'btn sm', on: { click: () => openTab(`${S.network.explorerUrl}/#/quantum`) } }, icon('external'), 'Verify signatures in the explorer') : null);
}

// ------------------------------------------------------------------ sheets: accounts, networks

function accountsSheet() {
  const list = h('div');
  const draw = () => list.replaceChildren(...S.accounts.map((a) => {
    const bal = cache.balances[a.address];
    const more = h('button', { class: 'icon-btn', title: 'Account details', on: { click: (e) => { e.stopPropagation(); go('account', a.address); } } }, icon('dots'));
    return h('div', {
      class: `item${sameAddr(a.address, S.selected) ? ' selected' : ''}`, role: 'button', tabindex: 0,
      on: { click: async () => { await call('selectAccount', { address: a.address }); await refresh(); go('home'); } },
    }, identicon(a.address, 32),
    h('span', { class: 'main' }, h('div', { class: 't', text: a.name }), h('div', { class: 's', text: `${short(a.address)}${a.kind === 'imported' ? ' · imported' : ''}` })),
    h('span', { class: 'amt', text: bal ? `${formatKsr(BigInt(bal), 2)} ${sym()}` : '' }),
    sameAddr(a.address, S.selected) ? icon('check', 'tick') : null, more);
  }));
  draw();
  const add = h('button', { class: 'btn', disabled: !S.hasPhrase, title: S.hasPhrase ? '' : 'This wallet has no recovery phrase' }, icon('plus'), 'Add account');
  busyButton(add, async () => {
    const r = await call('addAccount', {});
    await refresh();
    toast(`${acct(r.address).name} added`);
    go('home');
  }, null, 'Deriving key…');
  sheet('Accounts', list, h('div', { class: 'btns' }, add, h('button', { class: 'btn', on: { click: () => go('importAccount') } }, icon('import'), 'Import')));
}

function networkSheet() {
  const list = S.networks.map((n) => h('div', {
    class: `item${n.id === S.network.id ? ' selected' : ''}`, role: 'button', tabindex: 0,
    on: { click: async () => { await call('selectNetwork', { id: n.id }); await refresh(); cache.activity = null; go('home'); } },
  }, h('span', { class: 'ico' }, icon('hex')),
  h('span', { class: 'main' }, h('div', { class: 't', text: n.name }), h('div', { class: 's', text: `chain ${n.chainId} · ${n.rpcUrl}` })),
  n.id === S.network.id ? icon('check', 'tick') : null,
  h('button', { class: 'icon-btn', title: 'Edit', on: { click: (e) => { e.stopPropagation(); go('network', n.id); } } }, icon('edit'))));
  sheet('Networks', ...list, h('div', { class: 'btns' }, h('button', { class: 'btn', on: { click: () => go('network') } }, icon('plus'), 'Add network')));
}

// ------------------------------------------------------------------ send

function send(prefill = {}) {
  let from = prefill.from ?? selected().address;
  const fromRow = h('div');
  const drawFrom = () => {
    const a = acct(from);
    const bal = cache.balances[from];
    fromRow.replaceChildren(h('button', {
      class: 'item', style: { border: '1px solid var(--line)', background: 'rgba(2,8,12,.6)' },
      on: { click: () => sheet('Send from', ...S.accounts.map((x) => h('div', { class: `item${sameAddr(x.address, from) ? ' selected' : ''}`, role: 'button', on: { click: () => { from = x.address; closeSheet(); drawFrom(); } } }, identicon(x.address, 28), h('span', { class: 'main' }, h('div', { class: 't', text: x.name }), h('div', { class: 's', text: short(x.address) })), h('span', { class: 'amt', text: cache.balances[x.address] ? `${formatKsr(BigInt(cache.balances[x.address]), 2)} ${sym()}` : '' })))) },
    }, identicon(from, 30), h('span', { class: 'main' }, h('div', { class: 't', text: a.name }), h('div', { class: 's', text: short(from) })),
    h('span', { class: 'amt', text: bal ? `${formatKsr(BigInt(bal), 4)} ${sym()}` : '' }), icon('chev', 'chev')));
  };
  drawFrom();

  const to = h('input', { class: 'input mono', placeholder: '0x… recipient address', spellcheck: false, autocomplete: 'off', value: prefill.to ?? '' });
  const toHint = h('div', { class: 'hint' });
  to.addEventListener('input', () => {
    const v = to.value.trim();
    to.classList.toggle('bad', v.length > 0 && (!isAddress(v) || !checksumOk(v)));
    toHint.className = 'hint';
    if (!v) toHint.textContent = '';
    else if (!isAddress(v)) toHint.textContent = v.length < 42 ? `${42 - v.length} characters to go` : 'Not an address';
    else if (!checksumOk(v)) {
      toHint.className = 'hint err';
      toHint.textContent = 'Checksum mismatch: a character may be mistyped.';
    } else toHint.textContent = acct(v) ? `Your account: ${acct(v).name}` : '✓ Valid address';
  });
  const mine = S.accounts.filter((a) => !sameAddr(a.address, from));
  const chips = mine.length ? h('div', { class: 'row', style: { flexWrap: 'wrap', gap: '6px', marginTop: '8px' } },
    h('span', { class: 'tiny dim', text: 'My accounts:' }),
    mine.slice(0, 4).map((a) => h('button', { class: 'badge info', style: { cursor: 'pointer' }, text: a.name, on: { click: () => { to.value = a.address; to.dispatchEvent(new Event('input')); } } }))) : null;

  const amount = h('input', { class: 'input', placeholder: '0.0', inputmode: 'decimal', autocomplete: 'off', value: prefill.amount ?? '' });
  const data = h('textarea', { placeholder: '0x (optional call data)', rows: 2, spellcheck: false, value: prefill.data ?? '' });
  const err = errBox();
  const max = h('button', { class: 'link small suffix', type: 'button', text: 'MAX' });
  busyButton(max, async () => {
    if (!isAddress(to.value.trim())) throw new Error('Enter the recipient first (the fee depends on it).');
    const d = await call('prepareSend', { from, to: to.value.trim(), value: '0x0', data: data.value.trim() || '0x' });
    const rest = BigInt(d.balance) - BigInt(d.maxCost);
    if (rest <= 0n) throw new Error('The balance does not cover the network fee.');
    amount.value = formatKsr(rest).replace(/,/g, '');
  }, err);

  const review = h('button', { class: 'btn primary' }, 'Review', icon('arrow'));
  busyButton(review, async () => {
    const t = to.value.trim();
    if (!isAddress(t)) throw new Error('Enter a valid recipient address.');
    if (!checksumOk(t)) throw new Error('The address checksum does not match. Check it character by character.');
    const wei = parseKsr(amount.value || '0');
    const d = data.value.trim() || '0x';
    if (!isHexData(d)) throw new Error('Data must be 0x followed by hex bytes.');
    if (wei === 0n && d === '0x') throw new Error('Enter an amount.');
    const draft = await call('prepareSend', { from, to: t, value: `0x${wei.toString(16)}`, data: d });
    go('review', { draft, back: { from, to: t, amount: amount.value, data: d === '0x' ? '' : d } });
  }, err, 'Estimating fee…');

  mount(backBar('Send'), h('div', { class: 'view' },
    h('div', { class: 'section-label', style: { marginTop: '2px' }, text: 'From' }), fromRow,
    h('div', { class: 'section-label', text: 'To' }), to, toHint, chips,
    h('div', { class: 'section-label', text: `Amount (${sym()})` }), h('div', { class: 'input-wrap' }, amount, max),
    h('details', { class: 'more' }, h('summary', { text: 'Advanced: call data' }), h('div', { style: { marginTop: '8px' } }, data)),
    err, h('div', { class: 'btns' }, review)));
  if (prefill.to) to.dispatchEvent(new Event('input'));
}

function review({ draft, back }) {
  const value = BigInt(draft.value);
  const err = errBox();
  const btn = h('button', { class: 'btn primary', disabled: !draft.enough }, icon('shield'), 'Sign & send');
  busyButton(btn, async () => {
    const r = await call('send', { draft });
    go('sent', { hash: r.hash, draft });
  }, err, 'Signing with ML-DSA-44…');
  const end = (addr, label) => h('div', { class: 'end' }, identicon(addr, 28), h('div', {}, h('b', { text: label }), h('span', { text: short(addr) })));
  mount(backBar('Review', () => go('send', back)), h('div', { class: 'view' },
    h('div', { class: 'amount-big' }, h('div', { class: 'small muted', text: 'You send' }), h('b', { text: `${formatKsr(value)} ` }), h('b', { class: 'gt', text: draft.symbol })),
    h('div', { class: 'card flow', style: { marginTop: '10px' } }, end(draft.from, nameOr(draft.from)), h('span', { class: 'arrow' }, icon('arrow')), end(draft.to, nameOr(draft.to))),
    h('div', { class: 'card tight' },
      h('div', { class: 'kv' }, h('span', { text: 'Network' }), h('span', { text: `${draft.networkName} (${draft.chainId})` })),
      h('div', { class: 'kv' }, h('span', { text: 'Gas limit' }), h('span', { class: 'mono', text: BigInt(draft.gas).toLocaleString() })),
      h('div', { class: 'kv' }, h('span', { text: 'Max fee per gas' }), h('span', { text: `${formatGwei(draft.maxFeePerGas)} gwei` })),
      h('div', { class: 'kv' }, h('span', { text: 'Expected fee' }), h('span', { text: `${formatKsr(BigInt(draft.expectedFee), 8)} ${draft.symbol}` })),
      h('div', { class: 'kv' }, h('span', { text: 'Max fee' }), h('span', { text: `${formatKsr(BigInt(draft.maxCost) - value, 8)} ${draft.symbol}` })),
      draft.dataBytes ? h('div', { class: 'kv' }, h('span', { text: 'Call data' }), h('span', { class: 'mono', text: `${draft.selector ?? ''} · ${draft.dataBytes} bytes` })) : null,
      h('div', { class: 'kv total' }, h('span', { text: 'Total (max)' }), h('span', { text: `${formatKsr(BigInt(draft.maxCost), 8)} ${draft.symbol}` }))),
    draft.enough ? null : h('div', { class: 'warn-box', text: `Not enough ${draft.symbol}: the balance is ${formatKsr(BigInt(draft.balance), 6)}.` }),
    h('div', { class: 'pq-sign' }, icon('shield'), h('span', { text: 'Signed on this device with ML-DSA-44 (NIST FIPS 204): a 2,420-byte quantum-safe signature, verified before it is sent.' })),
    err, h('div', { class: 'btns' }, h('button', { class: 'btn', text: 'Cancel', on: { click: () => go('home') } }), btn)));
}

function sent({ hash, draft }) {
  const statusBox = h('div', { class: 'status-hero' }, h('div', { class: 'hexspin' }), h('h2', { style: { marginTop: '16px' }, text: 'Waiting for the next block…' }), h('p', { text: 'Ksarovar makes a block every 12 seconds.' }));
  const net = S.network;
  const explorer = net.explorerUrl ? h('button', { class: 'btn', on: { click: () => openTab(`${net.explorerUrl}/#/tx/${hash}`) } }, icon('external'), 'View in explorer') : null;
  mount(backBar('Transaction sent'), h('div', { class: 'view' }, statusBox,
    h('div', { class: 'card tight' },
      h('div', { class: 'kv' }, h('span', { text: 'Amount' }), h('span', { text: `${formatKsr(BigInt(draft.value))} ${draft.symbol}` })),
      h('div', { class: 'kv' }, h('span', { text: 'To' }), h('span', { class: 'mono', text: short(draft.to) })),
      h('div', { class: 'kv' }, h('span', { text: 'Hash' }), h('span', {}, h('button', { class: 'link mono small', text: `${short(hash, 6)} ⧉`, on: { click: () => copyText(hash, 'Hash copied') } }))),
      h('div', { class: 'kv' }, h('span', { text: 'Signature' }), h('span', {}, h('span', { class: 'badge pq', text: 'ML-DSA-44 · 2,420 B' })))),
    h('div', { class: 'btns' }, explorer, h('button', { class: 'btn primary', text: 'Done', on: { click: () => go('home') } }))));
  const t0 = Date.now();
  const poll = async () => {
    let r;
    try {
      r = await call('receipt', { hash });
    } catch {
      return;
    }
    if (!r || !statusBox.isConnected) {
      if (Date.now() - t0 > 120000) statusBox.querySelector('p').textContent = 'Still waiting. The transaction stays in Activity; you can close this.';
      return;
    }
    timers.forEach(clearInterval);
    const ok = r.status === '0x1';
    statusBox.replaceChildren(
      h('div', { class: `big-ico ${ok ? 'ok' : 'err'}` }, icon(ok ? 'check' : 'x')),
      h('h2', { text: ok ? 'Confirmed' : 'Failed on chain' }),
      h('p', { text: `${ok ? 'Included' : 'Reverted'} in block #${Number(BigInt(r.blockNumber)).toLocaleString()} · gas used ${Number(BigInt(r.gasUsed)).toLocaleString()}` }));
    if (ok) {
      const b = statusBox.querySelector('.big-ico').getBoundingClientRect();
      burst(b.left + b.width / 2, b.top + b.height / 2);
    }
  };
  every(1500, poll);
}

// ------------------------------------------------------------------ receive

function receive() {
  const me = selected();
  const a = me.address;
  const addr = h('div', { class: 'addr-full' }, h('em', { text: a.slice(0, 6) }), a.slice(6, -4), h('em', { text: a.slice(-4) }));
  mount(backBar('Receive'), h('div', { class: 'view center' },
    h('div', { class: 'row', style: { justifyContent: 'center', marginBottom: '10px' } }, identicon(a, 26), h('b', { text: me.name })),
    h('div', { class: 'qr' }, qrSvg(a)),
    addr,
    h('div', { class: 'btns' },
      h('button', { class: 'btn primary', on: { click: () => copyText(a, 'Address copied') } }, icon('copy'), 'Copy address'),
      S.network.faucetUrl ? h('button', { class: 'btn', on: { click: () => { navigator.clipboard.writeText(a).catch(() => {}); openTab(S.network.faucetUrl); } } }, icon('drop'), 'Faucet') : null),
    h('div', { class: 'info-box', style: { textAlign: 'left' } }, `Only send ${sym()} and tokens on ${S.network.name} (chain ${S.network.chainId}). This address belongs to an ML-DSA-44 key: Ethereum wallets cannot sign for it.`)));
}

// ------------------------------------------------------------------ accounts

async function account(address) {
  const a = acct(address);
  if (!a) return go('home');
  const name = h('input', { class: 'input', value: a.name, maxlength: 24 });
  const save = h('button', { class: 'btn sm', text: 'Save' });
  busyButton(save, async () => {
    await call('renameAccount', { address, name: name.value });
    await refresh();
    toast('Renamed');
  });
  const pkBox = h('div');
  const pkToggle = h('button', { class: 'link small', text: 'Show public key (1,312 bytes)' });
  busyButton(pkToggle, async () => {
    const info = await call('accountInfo', { address });
    pkBox.replaceChildren(h('div', { class: 'code', text: info.publicKey }));
    pkToggle.remove();
  });

  const showKey = () => passwordSheet('Show private key', 'Anyone with this key controls the account. Never paste it into a website.', async ({ password }) => {
    const { seed } = await call('exportSeed', { address, password });
    sheet('Private key (ML-DSA-44 seed)',
      h('div', { class: 'warn-box', style: { marginTop: 0 } }, 'Keep it secret. It works with ksr-wallet, ksr-keygen and other Ksarovar tools.'),
      h('div', { class: 'secret', style: { marginTop: '10px' }, text: seed }),
      h('div', { class: 'btns' }, h('button', { class: 'btn', on: { click: () => copyText(seed, 'Key copied: clear your clipboard after use') } }, icon('copy'), 'Copy'), h('button', { class: 'btn primary', text: 'Done', on: { click: closeSheet } })));
  });

  const keystore = () => passwordSheet('Download keystore file', 'The file is encrypted with its own password (scrypt N=2¹⁸ + AES-256-GCM) and opens in ksr-wallet too.', async ({ password, filePassword }) => {
    const { keystore: ks } = await call('exportKeystore', { address, password, filePassword });
    const url = URL.createObjectURL(new Blob([JSON.stringify(ks, null, 2)], { type: 'application/json' }));
    const link = h('a', { href: url, download: `ksarovar-keystore-${address.toLowerCase()}.json` });
    document.body.append(link);
    link.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      link.remove();
    }, 2000);
    closeSheet();
    toast('Keystore downloaded');
  }, { confirmLabel: 'Download', extra: [{ key: 'filePassword', label: 'Password for the file (8+ characters)', placeholder: 'File password' }] });

  const remove = () => passwordSheet('Remove imported account', 'Make sure you have its private key or keystore file: removing it deletes the key from this wallet.', async ({ password }) => {
    await call('removeAccount', { address, password });
    await refresh();
    toast('Account removed');
    go('home');
  }, { confirmLabel: 'Remove' });

  mount(backBar(a.name), h('div', { class: 'view' },
    h('div', { class: 'center', style: { padding: '6px 0 12px' } }, h('div', { style: { display: 'inline-block' } }, identicon(address, 64)),
      h('div', { style: { marginTop: '8px' } }, h('span', { class: a.kind === 'hd' ? 'badge info' : 'badge warn', text: a.kind === 'hd' ? `From recovery phrase · #${a.index + 1}` : 'Imported key' }))),
    field('Name', h('div', { class: 'row' }, name, save)),
    h('div', { class: 'section-label', text: 'Address' }),
    h('button', { class: 'addr-full', style: { width: '100%', color: 'inherit', cursor: 'pointer' }, title: 'Copy', text: address, on: { click: () => copyText(address, 'Address copied') } }),
    h('div', { class: 'section-label', text: 'Quantum-safe key' }),
    h('div', { class: 'card tight' },
      h('div', { class: 'kv' }, h('span', { text: 'Algorithm' }), h('span', { class: 'badge pq', text: 'ML-DSA-44' })),
      h('div', { class: 'kv' }, h('span', { text: 'Standard' }), h('span', { text: 'NIST FIPS 204 (lattice)' })),
      h('div', { class: 'kv' }, h('span', { text: 'Address' }), h('span', { class: 'mono small', text: 'keccak256(publicKey)[12:]' }))),
    h('div', { style: { margin: '8px 2px' } }, pkToggle, pkBox),
    h('div', { class: 'stack', style: { marginTop: '12px' } },
      h('button', { class: 'btn', on: { click: keystore } }, icon('download'), 'Download keystore file'),
      h('button', { class: 'btn', on: { click: showKey } }, icon('key'), 'Show private key'),
      S.network.explorerUrl ? h('button', { class: 'btn', on: { click: () => openTab(`${S.network.explorerUrl}/#/address/${address}`) } }, icon('external'), 'View in explorer') : null,
      a.kind === 'imported' && S.accounts.length > 1 ? h('button', { class: 'btn danger', on: { click: remove } }, icon('trash'), 'Remove account') : null)));
}

function importAccount(mode = 'seed') {
  const err = errBox();
  const seg = h('div', { class: 'segment' });
  const body = h('div');
  let get;
  const render = () => {
    seg.replaceChildren(...[['seed', 'Private key'], ['keystore', 'Keystore']].map(([k, label]) => h('button', { type: 'button', class: k === mode ? 'on' : '', text: label, on: { click: () => { mode = k; render(); } } })));
    if (mode === 'seed') {
      const s = pwInput('64 hex characters, 0x optional', 'off');
      s.input.classList.add('mono');
      body.replaceChildren(field('ML-DSA-44 private key (seed)', s.wrap));
      get = async () => ({ seed: parseSeed(s.input.value) });
    } else {
      const ks = keystorePicker('account-import-keystore');
      const kp = pwInput('Keystore password');
      body.replaceChildren(ks.el, h('div', { style: { marginTop: '10px' } }, field('Keystore password', kp.wrap)));
      get = async () => ({ keystore: await ks.text(), keystorePassword: kp.input.value });
    }
  };
  const btn = h('button', { class: 'btn primary', text: 'Import account' });
  busyButton(btn, async () => {
    const r = await call('importAccount', await get());
    await refresh();
    toast(`${acct(r.address).name} imported`);
    go('home');
  }, err, 'Importing…');
  mount(backBar('Import account'), h('div', { class: 'view' },
    h('p', { class: 'subtitle', text: 'Imported accounts are not covered by your recovery phrase: keep their key or keystore file as a backup.' }),
    seg, body, err, h('div', { class: 'btns' }, btn)));
  render();
}

// ------------------------------------------------------------------ settings

function settings() {
  const lockSel = h('select', { class: 'input' }, [1, 5, 15, 30, 60, 240].map((m) => h('option', { value: m, text: m < 60 ? `${m} minute${m > 1 ? 's' : ''}` : `${m / 60} hour${m > 60 ? 's' : ''}`, selected: Number(S.settings.autoLockMinutes) === m })));
  lockSel.addEventListener('change', async () => {
    await call('saveSettings', { autoLockMinutes: Number(lockSel.value) });
    await refresh();
    toast('Auto-lock saved');
  });
  const row = (ic, title, sub, fn, cls = '') => h('button', { class: `item ${cls}`, on: { click: fn } },
    h('span', { class: 'ico' }, icon(ic)), h('span', { class: 'main' }, h('div', { class: 't', text: title }), sub ? h('div', { class: 's', text: sub }) : null), icon('arrow', 'chev'));

  mount(backBar('Settings'), h('div', { class: 'view' },
    h('div', { class: 'section-label', style: { marginTop: 0 }, text: 'Security' }),
    h('div', { class: 'card', style: { padding: '6px' } },
      row('lock', 'Lock now', 'Sites see no account until you unlock', async () => { await call('lock'); await refresh(); go('unlock'); }),
      S.hasPhrase ? row('eye', 'Reveal recovery phrase', 'Asks for your password', () => go('reveal')) : null,
      IS_TAB ? null : row('expand', 'Open in a tab', 'A bigger view of the wallet', () => openTab(TAB_URL)),
      h('div', { style: { padding: '8px' } }, field('Auto-lock after', lockSel))),
    h('div', { class: 'section-label', text: 'Networks' }),
    h('div', { class: 'card', style: { padding: '6px' } },
      ...S.networks.map((n) => row('hex', n.name + (n.id === S.network.id ? ' · active' : ''), `chain ${n.chainId} · ${n.rpcUrl}`, () => go('network', n.id))),
      row('plus', 'Add network', 'Another Ksarovar network or RPC', () => go('network'))),
    h('div', { class: 'section-label', text: 'Connected sites' }),
    h('div', { class: 'card', style: { padding: '6px' } },
      row('globe', `${Object.keys(S.sites).length} connected`, 'Manage in the Sites tab', () => { cache.homeTab = 'sites'; go('home'); })),
    h('div', { class: 'section-label', text: 'About' }),
    h('div', { class: 'card tight' },
      h('div', { class: 'kv' }, h('span', { text: 'Version' }), h('span', { text: S.version })),
      h('div', { class: 'kv' }, h('span', { text: 'Signatures' }), h('span', { text: 'ML-DSA-44 (FIPS 204)' })),
      h('div', { class: 'kv' }, h('span', { text: 'Transactions' }), h('span', { text: 'type 0x10, context ksarovar/tx/v1' })),
      h('div', { class: 'kv' }, h('span', { text: 'Vault' }), h('span', { text: 'scrypt + AES-256-GCM' }))),
    h('div', { class: 'section-label', text: 'Danger zone' }),
    h('button', { class: 'btn danger', on: { click: resetSheet } }, icon('trash'), 'Remove wallet from this browser')));
}

function reveal() {
  const pw = pwInput('Wallet password');
  const err = errBox();
  const out = h('div');
  const btn = h('button', { class: 'btn primary', text: 'Reveal' });
  busyButton(btn, async () => {
    const { mnemonic } = await call('revealPhrase', { password: pw.input.value });
    pw.input.value = '';
    out.replaceChildren(phraseGrid(mnemonic), h('div', { class: 'btns' },
      h('button', { class: 'btn', on: { click: () => copyText(mnemonic, 'Phrase copied: clear your clipboard after use') } }, icon('copy'), 'Copy'),
      h('button', { class: 'btn primary', text: 'Done', on: { click: () => go('settings') } })));
    btn.closest('.stack').remove();
  }, err, 'Decrypting…');
  mount(backBar('Recovery phrase', () => go('settings')), h('div', { class: 'view' },
    h('div', { class: 'warn-box', style: { marginTop: 0 } }, 'Never share your recovery phrase. Ksarovar Wallet and the Ksarovar team will never ask for it.'),
    h('div', { class: 'stack', style: { marginTop: '14px' } }, pw.wrap, err, btn), out));
}

function network(id) {
  const n = S.networks.find((x) => x.id === id) ?? { name: '', rpcUrl: 'http://', chainId: '', symbol: 'KSR', explorerUrl: '', faucetUrl: '' };
  const f = {};
  const input = (k, label, placeholder, mono = false) => {
    f[k] = h('input', { class: `input${mono ? ' mono' : ''}`, value: n[k] ?? '', placeholder, spellcheck: false, autocomplete: 'off' });
    return field(label, f[k]);
  };
  const err = errBox();
  const info = h('div', { class: 'hint' });
  const values = () => ({ name: f.name.value, rpcUrl: f.rpcUrl.value, chainId: f.chainId.value, symbol: f.symbol.value, explorerUrl: f.explorerUrl.value, faucetUrl: f.faucetUrl.value });

  /** Must run first in the click handler: Chrome only shows the permission prompt during a user gesture. */
  const askHost = () => {
    let u;
    try {
      u = new URL(f.rpcUrl.value.trim());
    } catch {
      return Promise.resolve(true);
    }
    if (['127.0.0.1', 'localhost'].includes(u.hostname)) return Promise.resolve(true);
    return chrome.permissions.request({ origins: [`${u.protocol}//${u.hostname}/*`] });
  };

  const test = h('button', { class: 'btn sm', text: 'Test connection' });
  busyButton(test, async () => {
    if (!(await askHost())) throw new Error('The wallet needs permission to reach that host.');
    const r = await call('testRpc', { network: { rpcUrl: f.rpcUrl.value } });
    const want = Number(f.chainId.value);
    if (!f.chainId.value) f.chainId.value = r.chainId;
    info.className = r.chainId === want || !want ? 'hint' : 'hint err';
    info.textContent = `✓ Node answered: chain ${r.chainId}${want && r.chainId !== want ? ` (you entered ${want})` : ''}`;
  }, err, 'Testing…');

  const save = h('button', { class: 'btn primary', text: id ? 'Save' : 'Add network' });
  busyButton(save, async () => {
    if (!(await askHost())) throw new Error('The wallet needs permission to reach that host.');
    await call('saveNetwork', { id, network: values() });
    await refresh();
    toast(id ? 'Network saved' : 'Network added');
    go('settings');
  }, err, 'Saving…');
  const del = id && !n.builtin ? h('button', { class: 'btn danger', text: 'Remove' }) : null;
  if (del) {
    busyButton(del, async () => {
      await call('removeNetwork', { id });
      await refresh();
      toast('Network removed');
      go('settings');
    }, err);
  }
  mount(backBar(id ? 'Edit network' : 'Add network', () => go('settings')), h('div', { class: 'view' },
    h('div', { class: 'stack' },
      input('name', 'Name', 'Ksarovar Mainnet'),
      input('rpcUrl', 'RPC URL', 'https://rpc.example.org', true),
      h('div', { class: 'row', style: { alignItems: 'flex-end' } }, h('div', { class: 'grow' }, input('chainId', 'Chain ID', '8897', true)), h('div', { style: { width: '110px' } }, input('symbol', 'Symbol', 'KSR'))),
      h('div', { class: 'row' }, test), info,
      input('explorerUrl', 'Explorer URL (optional)', 'http://127.0.0.1:4321', true),
      input('faucetUrl', 'Faucet URL (optional)', 'http://127.0.0.1:3000', true)),
    err, h('div', { class: 'btns' }, del, save)));
}

// ------------------------------------------------------------------ start

const VIEWS = { welcome, create, import: importWallet, unlock, home, send, review, sent, receive, account, importAccount, settings, reveal, network };

(async () => {
  try {
    await refresh();
  } catch (e) {
    root.textContent = `Ksarovar Wallet could not start: ${e.message}`;
    return;
  }
  const route = location.hash.slice(1);
  history.replaceState(null, '', location.pathname + location.search);
  if (!S.initialized) {
    if (route === 'create') return create();
    if (route === 'import') return importWallet();
    if (route === 'import-keystore') return importWallet('keystore');
    return welcome();
  }
  if (!S.unlocked) return unlock();
  call('touch').catch(() => {});
  if (route === 'account-import-keystore') return importAccount('keystore');
  return home();
})();
