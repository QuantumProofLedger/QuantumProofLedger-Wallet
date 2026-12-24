// End-to-end test of Ksarovar Wallet in real Google Chrome against a running devnet.
//
//   KSR_REPO=/path/to/QuantumProofLedger-Core node test/e2e.mjs [--headful]
//
// Chrome is driven over a DevTools pipe (--remote-debugging-pipe) with a
// throw-away profile; the extension is loaded with Extensions.loadUnpacked.
// The test clicks through the real popup and approval windows and a test dapp.
//
// Environment:
//   KSR_REPO         chain repo: bin/ksr-wallet, and the funded dev keystore in its secrets/
//   KSR_SECRETS      secrets folder of the network under test (default: $KSR_REPO/secrets;
//                    for a profile, e.g. $KSR_REPO/devnets/phase3b/secrets)
//   KSR_RPC          node RPC (default http://127.0.0.1:8545); the wallet's devnet entry uses it
//   KSR_FAUCET       faucet app, optional (default http://127.0.0.1:3000; skipped if not running)
//   KSR_CHROME       Chrome binary (default: Google Chrome on macOS)
//   KSR_TMP          folder for the throw-away profile and temp files (default: the OS temp folder)
//   KSR_SCREENSHOTS  folder for screenshots (optional)

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = process.env.KSR_REPO;
const RPC = (process.env.KSR_RPC || 'http://127.0.0.1:8545').replace(/\/+$/, '');
const FAUCET = (process.env.KSR_FAUCET || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const SECRETS = process.env.KSR_SECRETS || (process.env.KSR_REPO ? path.join(process.env.KSR_REPO, 'secrets') : '');
const CHROME = process.env.KSR_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS = process.env.KSR_SCREENSHOTS;
const HEADFUL = process.argv.includes('--headful');
if (!REPO) {
  console.error('Set KSR_REPO to the QuantumProofLedger-Core checkout (for the funded dev keystore and bin/ksr-wallet).');
  process.exit(2);
}
const TMP = fs.mkdtempSync(path.join(process.env.KSR_TMP || os.tmpdir(), 'ksr-wallet-e2e-'));
const PASSWORD = 'quantum-safe-123';

// ------------------------------------------------------------------ small helpers
let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what, fn, ms = 30000, every = 250) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(every);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
}
async function rpc(method, params = []) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const b = await r.json();
  if (b.error) throw new Error(`${method}: ${b.error.message}`);
  return b.result;
}
const receipt = (hash) => waitFor(`receipt ${hash}`, () => rpc('eth_getTransactionReceipt', [hash]), 90000, 1000);
const balance = async (a) => BigInt(await rpc('eth_getBalance', [a, 'latest']));

// ------------------------------------------------------------------ Chrome over a DevTools pipe
class CDP {
  constructor(proc) {
    this.out = proc.stdio[3];
    this.n = 0;
    this.calls = new Map();
    this.handlers = [];
    let buf = Buffer.alloc(0);
    proc.stdio[4].on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      let i;
      while ((i = buf.indexOf(0)) >= 0) {
        const msg = JSON.parse(buf.subarray(0, i).toString());
        buf = buf.subarray(i + 1);
        if (msg.id !== undefined) {
          const c = this.calls.get(msg.id);
          if (!c) continue;
          this.calls.delete(msg.id);
          if (msg.error) c.reject(new Error(`${c.method}: ${msg.error.message}`));
          else c.resolve(msg.result);
        } else this.handlers.forEach((h) => h(msg));
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.n;
    this.out.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    return new Promise((resolve, reject) => this.calls.set(id, { resolve, reject, method }));
  }
}

let cdp;
let extId;
const targets = new Map();
const seen = new Set();

async function attach(targetId) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId);
  return sessionId;
}
async function openTab(url, width, height) {
  const { targetId } = await cdp.send('Target.createTarget', { url });
  const s = await attach(targetId);
  if (width) await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false }, s);
  return { targetId, s };
}
async function evaluate(s, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, s);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
const J = JSON.stringify;
const clickText = (s, text, sel = 'button') => waitFor(`click "${text}"`, () => evaluate(s, `(() => {
  const el = [...document.querySelectorAll(${J(sel)})].find((b) => b.textContent.trim().includes(${J(text)}) && !b.disabled && b.offsetParent !== null);
  if (!el) return false; el.click(); return true; })()`), 20000);
const fill = (s, placeholder, value) => waitFor(`field "${placeholder}"`, () => evaluate(s, `(() => {
  const els = [...document.querySelectorAll('input,textarea')].filter((e) => (e.placeholder || '').includes(${J(placeholder)}) && e.offsetParent !== null);
  if (!els.length) return false; for (const el of els.slice(0, 1)) { el.value = ${J(value)}; el.dispatchEvent(new Event('input')); } return true; })()`));
const fillAll = (s, placeholder, value) => evaluate(s, `(() => {
  const els = [...document.querySelectorAll('input')].filter((e) => (e.placeholder || '').includes(${J(placeholder)}));
  els.forEach((el) => { el.value = ${J(value)}; el.dispatchEvent(new Event('input')); }); return els.length; })()`);
const tick = (s) => evaluate(s, `(() => { const c = [...document.querySelectorAll('input[type=checkbox]')].filter((c) => c.offsetParent !== null); c.forEach((x) => (x.checked = true)); return c.length; })()`);
const hasText = (s, text) => evaluate(s, `document.body.innerText.includes(${J(text)})`);
const waitText = (s, text, ms = 30000) => waitFor(`text "${text}"`, () => hasText(s, text), ms);
const ui = (s, op, args = {}) => evaluate(s, `chrome.runtime.sendMessage({ kind: 'ui', op: ${J(op)}, args: ${J(args)} })`);
async function shot(s, name, fullPage = false) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await sleep(450);
  const params = { format: 'png' };
  if (fullPage) {
    const m = await cdp.send('Page.getLayoutMetrics', {}, s);
    params.clip = { x: 0, y: 0, width: m.cssContentSize.width, height: m.cssContentSize.height, scale: 1 };
    params.captureBeyondViewport = true;
  }
  const { data } = await cdp.send('Page.captureScreenshot', params, s);
  fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
}
let dappSession = null;
async function nextApproval() {
  const t = await waitFor('approval window', () => {
    for (const [id, info] of targets) if (!seen.has(id) && info.url.startsWith(`chrome-extension://${extId}/src/ui/approve.html`)) return id;
    return null;
  }, 20000).catch(async (e) => {
    const res = dappSession ? await evaluate(dappSession, 'JSON.stringify(window.__res)').catch(() => '?') : '';
    throw new Error(`${e.message}; dapp results ${res}; targets ${J([...targets.values()].map((x) => `${x.type} ${x.url}`))}`);
  });
  seen.add(t);
  const s = await attach(t);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 380, height: 640, deviceScaleFactor: 2, mobile: false }, s);
  await waitFor('approval rendered', () => evaluate(s, `!!document.querySelector('.footer-btns, .status-hero')`), 15000);
  return { s, targetId: t };
}

// ------------------------------------------------------------------ test dapp
const DAPP = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Test dapp</title></head><body><h1>Ksarovar test dapp</h1><script>
window.__events = []; window.__announced = []; window.__init = !!window.ksarovar;
window.addEventListener('ksarovar#initialized', () => (window.__init = true));
window.addEventListener('eip6963:announceProvider', (e) => window.__announced.push(e.detail.info));
window.dispatchEvent(new Event('eip6963:requestProvider'));
(function hook() { if (!window.ksarovar) return setTimeout(hook, 20); for (const ev of ['accountsChanged', 'chainChanged', 'connect']) window.ksarovar.on(ev, (d) => window.__events.push([ev, d])); })();
window.__res = {};
window.call = (method, params) => window.ksarovar.request({ method, params }).then((result) => ({ result }), (e) => ({ error: { code: e.code, message: e.message } }));
window.start = (name, method, params) => { window.__res[name] = null; window.call(method, params).then((r) => (window.__res[name] = r)); return true; };
</script></body></html>`;

// ------------------------------------------------------------------ main
async function main() {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(DAPP);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const DAPP_URL = `http://127.0.0.1:${srv.address().port}/`;

  const args = [
    `--user-data-dir=${path.join(TMP, 'profile')}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
    '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen', '--window-size=1280,900',
  ];
  if (!HEADFUL) args.push('--headless=new');
  const proc = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  cdp = new CDP(proc);
  cdp.handlers.push((m) => {
    if (m.method === 'Target.targetCreated' || m.method === 'Target.targetInfoChanged') targets.set(m.params.targetInfo.targetId, m.params.targetInfo);
    if (m.method === 'Target.targetDestroyed') targets.delete(m.params.targetId);
  });
  try {
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    ({ id: extId } = await cdp.send('Extensions.loadUnpacked', { path: EXT }));
    check('extension loads (Manifest V3, module service worker)', !!extId, extId);

    // ---------------------------------------------------------------- onboarding in the full-tab view
    const welcomeTab = await waitFor('welcome tab opened on install', () => [...targets.values()].find((t) => t.url.includes(`${extId}/src/ui/popup.html?view=tab`)), 10000).catch(() => null);
    check('install opens the welcome tab', !!welcomeTab);
    const { s: tab } = await openTab(`chrome-extension://${extId}/src/ui/popup.html?view=tab`, 460, 820);
    // The wallet's built-in devnet points at 127.0.0.1:8545 and :3000. For another node or
    // faucet (a network profile on its own ports), store the same entry with those URLs first.
    if (RPC !== 'http://127.0.0.1:8545' || FAUCET !== 'http://127.0.0.1:3000') {
      await evaluate(tab, `chrome.storage.local.set({ networks: [{ id: 'ksarovar-devnet', name: 'Ksarovar Devnet',
        rpcUrl: ${J(RPC)}, chainId: 8897, symbol: 'KSR', explorerUrl: 'http://127.0.0.1:4321', faucetUrl: ${J(FAUCET)},
        builtin: true }], networkId: 'ksarovar-devnet' }).then(() => true)`);
    }
    await waitText(tab, 'quantum-safe');
    await shot(tab, '01-welcome');
    await clickText(tab, 'Create a new wallet');
    await waitText(tab, 'Protect your wallet');
    await fillAll(tab, 'New password', 'short');
    await fillAll(tab, 'Confirm password', 'short');
    await tick(tab);
    await clickText(tab, 'Continue');
    check('password rule: 8+ characters', await waitText(tab, 'at least 8 characters', 5000));
    await fillAll(tab, 'New password', PASSWORD);
    await fillAll(tab, 'Confirm password', PASSWORD);
    await shot(tab, '02-password');
    await clickText(tab, 'Continue');
    await waitText(tab, 'Your recovery phrase', 20000);
    const words = await evaluate(tab, `[...document.querySelectorAll('.phrase .w span')].map((s) => s.textContent)`);
    check('recovery phrase has 24 words', words.length === 24, `${words.length}`);
    check('phrase is blurred until revealed', await evaluate(tab, `!!document.querySelector('.phrase.blur')`));
    await clickText(tab, 'Click to reveal', '.cover');
    await shot(tab, '03-phrase');
    await tick(tab);
    await clickText(tab, 'I saved it');
    for (let i = 0; i < 3; i++) {
      const n = await waitFor('quiz prompt', async () => {
        const t = await evaluate(tab, `document.querySelector('.section-label')?.textContent || ''`);
        const m = /word #(\d+)/.exec(t);
        return m && !(await evaluate(tab, `!!document.querySelector('.quiz button.right')`)) ? Number(m[1]) : null;
      });
      if (i === 0) {
        const wrong = await evaluate(tab, `(() => { const b = [...document.querySelectorAll('.quiz button')].find((b) => b.textContent !== ${J(words[n - 1])}); b.click(); return b.classList.contains('wrong'); })()`);
        check('quiz marks a wrong word', wrong);
        await shot(tab, '04-confirm');
      }
      await evaluate(tab, `[...document.querySelectorAll('.quiz button')].find((b) => b.textContent === ${J(words[n - 1])}).click()`);
      if (i < 2) await waitFor('next prompt', async () => !(await evaluate(tab, `!!document.querySelector('.quiz button.right')`)), 3000);
    }
    await waitFor('home after create', () => evaluate(tab, `!!document.querySelector('.balance:not(.loading)')`), 30000);
    const st = await ui(tab, 'state');
    const A1 = st.result.accounts[0].address;
    check('wallet created and unlocked', st.result.initialized && st.result.unlocked && st.result.hasPhrase, A1);
    const stored = await evaluate(tab, `chrome.storage.local.get(null).then((x) => JSON.stringify(x))`);
    check('nothing secret in plain storage', !words.some((w) => stored.includes(` ${w} `)) && !stored.includes(words.slice(0, 3).join(' ')) && stored.includes('ciphertext'));
    const sessionVisible = await evaluate(tab, `chrome.storage.session.get('unlocked').then((x) => !!x.unlocked)`);
    check('unlocked keys only in session storage (memory)', sessionVisible);

    // ---------------------------------------------------------------- import the funded dev account (keystore from ksr-keygen)
    const devKs = fs.readFileSync(path.join(SECRETS, 'el-keystore/dev.json'), 'utf8');
    const devPw = fs.readFileSync(path.join(SECRETS, 'el-passwords/dev.txt'), 'utf8').trim();
    const bad = await ui(tab, 'importAccount', { keystore: devKs, keystorePassword: 'nope' });
    check('keystore: wrong password refused', /Wrong keystore password/.test(bad.error?.message || ''), bad.error?.message);
    const imp = await ui(tab, 'importAccount', { keystore: devKs, keystorePassword: devPw });
    const DEV = imp.result?.address;
    check('ksr-keygen keystore imports', DEV?.toLowerCase() === JSON.parse(devKs).address.toLowerCase(), DEV);
    const add = await ui(tab, 'addAccount', {});
    const A2 = add.result?.address;
    check('second account derived from the phrase', !!A2 && A2 !== A1);

    // ---------------------------------------------------------------- send through the popup UI (popup size)
    await ui(tab, 'selectAccount', { address: DEV });
    const { s: pop } = await openTab(`chrome-extension://${extId}/src/ui/popup.html`, 360, 600);
    await waitFor('popup home', () => evaluate(pop, `!!document.querySelector('.balance:not(.loading)')`), 20000);
    await shot(pop, '05-home-dev');
    const before = await balance(A1);
    await clickText(pop, 'Send', '.action');
    await fill(pop, 'recipient address', A1);
    await fill(pop, '0.0', '25');
    await shot(pop, '06-send');
    await clickText(pop, 'Review');
    await waitText(pop, 'Sign & send', 20000);
    await shot(pop, '07-review');
    await clickText(pop, 'Sign & send');
    await waitText(pop, 'Waiting for the next block', 20000);
    await shot(pop, '08-sending');
    await waitText(pop, 'Confirmed', 60000);
    await shot(pop, '09-confirmed');
    const after = await balance(A1);
    check('popup send: 25 KSR arrived', after - before === 25n * 10n ** 18n, `${(after - before) / 10n ** 18n} KSR`);
    const act = await ui(pop, 'activity');
    const sentItem = act.result.items.find((x) => x.kind === 'send' && x.to?.toLowerCase() === A1.toLowerCase());
    const sentTx = await rpc('eth_getTransactionByHash', [sentItem.hash]);
    check('the transaction is post-quantum type 0x10', sentTx.type === '0x10', `type ${sentTx.type}, gas ${Number(BigInt((await receipt(sentItem.hash)).gasUsed))}`);

    // ---------------------------------------------------------------- popup screens for review
    await ui(pop, 'selectAccount', { address: A1 });
    await evaluate(pop, 'location.reload(), true');
    await waitFor('popup home A1', () => evaluate(pop, `!!document.querySelector('.balance:not(.loading)')`), 20000);
    await waitFor('activity rendered', () => evaluate(pop, `document.querySelectorAll('.tab-body .item').length > 0`), 30000);
    await shot(pop, '10-home-activity');
    await clickText(pop, 'Security', '.tab');
    await shot(pop, '11-security');
    await clickText(pop, 'Receive', '.action');
    await waitFor('qr', () => evaluate(pop, `!!document.querySelector('.qr svg path')`));
    await shot(pop, '12-receive');
    await evaluate(pop, 'location.reload(), true');
    await waitFor('home', () => evaluate(pop, `!!document.querySelector('.acct-btn')`), 20000);
    await evaluate(pop, `document.querySelector('.acct-btn').click(), true`);
    await waitText(pop, 'Accounts');
    await shot(pop, '13-accounts');
    await evaluate(pop, `document.querySelector('.sheet-back').click(), document.querySelector('[title=Settings]').click(), true`);
    await waitText(pop, 'Remove wallet from this browser');
    await shot(pop, '13b-settings');

    // ---------------------------------------------------------------- dapp
    const { s: dapp } = await openTab(DAPP_URL, 1100, 800);
    dappSession = dapp;
    await waitFor('provider', () => evaluate(dapp, '!!window.ksarovar'), 10000);
    const dc = (method, params) => evaluate(dapp, `window.call(${J(method)}, ${J(params)})`);
    const ds = (name, method, params) => evaluate(dapp, `window.start(${J(name)}, ${J(method)}, ${J(params)})`);
    const dr = (name, ms = 90000) => waitFor(`dapp ${name}`, () => evaluate(dapp, `window.__res[${J(name)}]`), ms);
    check('window.ksarovar + window.ethereum injected', await evaluate(dapp, 'window.ksarovar.isKsarovar && window.ethereum === window.ksarovar'));
    check('EIP-6963 announcement', (await evaluate(dapp, 'window.__announced.map((i) => i.rdns)')).includes('local.ksarovar.wallet'));
    check('eth_chainId = 0x22c1', (await dc('eth_chainId')).result === '0x22c1');
    check('eth_accounts empty before connecting', (await dc('eth_accounts')).result.length === 0);
    const early = await dc('eth_sendTransaction', [{ to: A2, value: '0x1' }]);
    check('not connected: transaction refused 4100', early.error?.code === 4100);

    await ds('conn', 'eth_requestAccounts');
    let ap = await nextApproval();
    await shot(ap.s, '14-approve-connect');
    await evaluate(ap.s, `[...document.querySelectorAll('.item')].find((i) => i.textContent.includes('Account 1')).click(), true`);
    await clickText(ap.s, 'Connect');
    const conn = await dr('conn');
    check('eth_requestAccounts → approval → account', conn.result?.[0] === A1.toLowerCase(), conn.result?.[0]);
    check('accountsChanged event', (await evaluate(dapp, 'JSON.stringify(window.__events)')).includes(A1.toLowerCase()));

    const b2 = await balance(A2);
    await ds('tx', 'eth_sendTransaction', [{ from: A1, to: A2, value: '0x2386f26fc10000' }]); // 0.01 KSR
    ap = await nextApproval();
    await shot(ap.s, '15-approve-tx');
    await clickText(ap.s, 'Sign & send');
    const tx = await dr('tx');
    const rc = await receipt(tx.result);
    check('dapp eth_sendTransaction signed and mined', rc.status === '0x1' && (await balance(A2)) - b2 === 10n ** 16n, tx.result);

    await ds('rej', 'eth_sendTransaction', [{ to: A2, value: '0x1' }]);
    ap = await nextApproval();
    await clickText(ap.s, 'Reject');
    check('rejected in the window → 4001', (await dr('rej')).error?.code === 4001);
    await ds('closed', 'eth_sendTransaction', [{ to: A2, value: '0x1' }]);
    ap = await nextApproval();
    await cdp.send('Target.closeTarget', { targetId: ap.targetId });
    check('window closed → 4001', (await dr('closed')).error?.code === 4001);

    const msg = 'Sign in to the Ksarovar test dapp\nnonce: 42';
    await ds('msg', 'ksr_signPersonalMessage', [msg]);
    ap = await nextApproval();
    await shot(ap.s, '16-approve-message');
    await clickText(ap.s, 'Sign');
    const sig = (await dr('msg')).result;
    check('ksr_signPersonalMessage returns an ML-DSA-44 signature', sig && (sig.signature.length - 2) / 2 === 2420 && sig.address.toLowerCase() === A1.toLowerCase());
    check('ksr_verifyPersonalMessage: valid', (await dc('ksr_verifyPersonalMessage', [A1, msg, sig.publicKey, sig.signature])).result === true);
    check('ksr_verifyPersonalMessage: tampered → false', (await dc('ksr_verifyPersonalMessage', [A1, `${msg}!`, sig.publicKey, sig.signature])).result === false);
    const pre = await rpc('eth_call', [{ to: '0x0000000000000000000000000000000000000012', data: sig.precompileInput }, 'latest']);
    check('on-chain precompile 0x12 accepts the message signature', BigInt(pre) === 1n, pre);
    check('personal_sign (ECDSA) refused 4200', (await dc('personal_sign', ['0x00', A1])).error?.code === 4200);
    check('unknown chain switch → 4902', (await dc('wallet_switchEthereumChain', [{ chainId: '0x1' }])).error?.code === 4902);
    check('read method passes through (eth_blockNumber)', /^0x/.test((await dc('eth_blockNumber')).result || ''));
    check('wallet_getPermissions lists the site', (await dc('wallet_getPermissions')).result?.[0]?.parentCapability === 'eth_accounts');

    await ui(pop, 'lock');
    await waitFor('accountsChanged [] on lock', () => evaluate(dapp, `window.__events.some(([e, d]) => e === 'accountsChanged' && d.length === 0)`), 5000);
    check('lock: site sees no account', (await dc('eth_accounts')).result.length === 0);
    await ds('locked', 'ksr_signPersonalMessage', ['hi']);
    check('locked: signing refused', (await dr('locked', 5000)).error?.code === 4100);
    const wrongUnlock = await ui(pop, 'unlock', { password: 'wrong-password' });
    check('unlock: wrong password refused', /Wrong password/.test(wrongUnlock.error?.message || ''));
    await ui(pop, 'unlock', { password: PASSWORD });
    check('unlock: site sees its account again', (await dc('eth_accounts')).result[0] === A1.toLowerCase());

    // ---------------------------------------------------------------- keystore export, checked with the chain's own ksr-wallet
    const exp = await ui(pop, 'exportKeystore', { address: A1, password: PASSWORD, filePassword: 'file-pass-123' });
    const ksFile = path.join(TMP, 'export.json');
    const pwFile = path.join(TMP, 'export.pw');
    fs.writeFileSync(ksFile, JSON.stringify(exp.result.keystore));
    fs.writeFileSync(pwFile, 'file-pass-123\n');
    const goAddr = execFileSync(path.join(REPO, 'bin/ksr-wallet'), ['address', '-keystore', ksFile, '-password-file', pwFile], { cwd: REPO }).toString().trim();
    check('exported keystore opens in ksr-wallet (Go)', goAddr.toLowerCase().includes(A1.toLowerCase()), goAddr);
    check('export needs the wallet password', /Wrong password/.test((await ui(pop, 'exportSeed', { address: A1, password: 'x' })).error?.message || ''));
    const phrase = await ui(pop, 'revealPhrase', { password: PASSWORD });
    check('reveal phrase returns the same 24 words', phrase.result?.mnemonic === words.join(' '));

    // ---------------------------------------------------------------- faucet app (optional)
    let faucetUp = false;
    try {
      faucetUp = (await fetch(`${FAUCET}/api/info`)).ok;
    } catch {
      /* not running */
    }
    if (faucetUp) {
      const { s: fct } = await openTab(FAUCET, 1100, 900);
      await waitFor('faucet wallet button', () => evaluate(fct, `!document.getElementById('use-wallet').hidden`), 15000);
      check('faucet detects the wallet ("Use wallet" shown)', true);
      await evaluate(fct, `document.getElementById('use-wallet').click(), true`);
      ap = await nextApproval();
      await clickText(ap.s, 'Connect');
      await waitFor('address filled', () => evaluate(fct, `document.getElementById('address').value.toLowerCase() === ${J(A1.toLowerCase())}`), 15000);
      check('faucet "Use wallet" fills the address', true);
      const fb = await balance(A1);
      await evaluate(fct, `document.getElementById('claim-direct').click(), true`);
      ap = await nextApproval();
      await shot(ap.s, '17-approve-faucet-claim');
      await clickText(ap.s, 'Sign & send');
      const claimed = await waitFor('claim credited', async () => (await balance(A1)) > fb, 60000, 1500).then(() => true, () => false);
      check('faucet claim() from the wallet (contract call)', claimed, `${Number((await balance(A1)) - fb) / 1e18} KSR net`);
    } else {
      console.log('SKIP  faucet app not running');
    }

    // ---------------------------------------------------------------- remove
    const rm = await ui(pop, 'removeWallet', { confirm: 'REMOVE' });
    const left = await evaluate(pop, `chrome.storage.local.get(null).then((x) => Object.keys(x).length)`);
    check('remove wallet clears storage', !rm.error && left === 0 && (await dc('eth_accounts')).result.length === 0);
  } finally {
    const exited = new Promise((r) => proc.once('exit', r));
    proc.kill();
    await Promise.race([exited, sleep(5000)]);
    srv.close();
    await sleep(1000); // Chrome's helper processes finish writing the profile
    try {
      fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (e) {
      console.log(`note: could not remove ${TMP}: ${e.message}`);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(`FAIL  ${e.stack || e.message}`);
  console.log(`\n${passed} passed, ${failed + 1} failed`);
  process.exit(1);
});
