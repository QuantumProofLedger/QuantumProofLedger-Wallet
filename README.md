# Ksarovar Wallet

A quantum-safe browser wallet (Chrome extension, Manifest V3) for the Ksarovar
chain, in the same look as the Ksarovar faucet and explorer.

Ksarovar accounts are **ML-DSA-44** keys (NIST FIPS 204), not ECDSA, so
Ethereum wallets cannot sign for them. This wallet can. It works like the
Ethereum wallets you know (recovery phrase, several accounts, send, receive,
activity, dapp connections, approval windows), but every key and signature is
post-quantum.

> **Not audited.** Use it on devnets and testnets. Do not hold significant value
> in it before an external security review.

## Install

1. Open `chrome://extensions` (also works in Brave and Edge, Chromium 111+).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose this folder (`QuantumProofLedger-Wallet`).
4. Pin it: puzzle icon → pin **Ksarovar Wallet**.

A welcome tab opens. After you change the code, click the reload arrow on the
extension's card.

This is the only Ksarovar wallet: the chain repository (`QuantumProofLedger-Core`)
holds no wallet code, only the chain-side reference in its `docs/WALLET.md`.

## First steps

| Task | How |
|---|---|
| Create a wallet | **Create a new wallet** → password → write down the **24-word recovery phrase** → confirm three of the words. |
| Import | **I already have a wallet** → recovery phrase, private key (64-hex ML-DSA-44 seed) or a `ksarovar-pq-keystore` file. |
| Get devnet KSR | Click **Faucet** (it copies your address and opens the faucet), or import the funded dev account: Accounts → **Import** → Keystore file → `secrets/el-keystore/dev.json` from the chain repo, with the password from `secrets/el-passwords/dev.txt`. |
| Send | **Send** → address and amount → **Review** (gas, maximum fee and total) → **Sign & send**. The screen follows the transaction until it is in a block. |
| Receive | **Receive** shows a QR code and the checksummed address. |
| More accounts | Click the account name → **Add account** (made from the same phrase) or **Import**. |
| Back up one account | Account → ⋯ → **Download keystore file** (opens in `ksr-wallet` too) or **Show private key**. |
| Connected sites | **Sites** tab: switch the account a site sees, or disconnect it. |
| Networks | Network pill (top) or Settings → add or edit a network (RPC URL, chain ID, explorer, faucet). For hosts other than `127.0.0.1`/`localhost`, Chrome asks for permission. |
| Lock | Settings → **Lock now**, or the auto-lock (15 minutes by default). |

Defaults: Ksarovar Devnet, chain 8897, RPC `http://127.0.0.1:8545`, explorer
`http://127.0.0.1:4321`, faucet `http://127.0.0.1:3000`.

## What makes it quantum-safe

| Part | Choice |
|---|---|
| Account keys | ML-DSA-44 (FIPS 204, module lattices). Shor's algorithm, which breaks ECDSA, does not apply. |
| Transactions | Ksarovar type `0x10`, signed with the FIPS 204 context `ksarovar/tx/v1`. The wallet verifies each signature before sending it and checks that the node returns the expected hash. |
| Messages | Prefix `"\x19Ksarovar Signed Message:\n" + length`, empty context: checkable on chain with the `0x12` precompile. A message can never pass for a transaction, or the reverse. |
| Recovery phrase | 24 words = 256 bits of entropy, so Grover's quantum search still leaves 128-bit security. |
| Vault on disk | scrypt (N=2¹⁷) + AES-256-GCM. Keystore files: scrypt (N=2¹⁸) + AES-256-GCM. |
| ECDSA | Never used. `personal_sign`, `eth_sign`, `eth_signTypedData*` are refused (error 4200). |

### Accounts made from the recovery phrase

The phrase is standard BIP-39 (English). Ksarovar has no standard yet for
deriving ML-DSA keys from a phrase, so this wallet uses its own scheme:

```
bip39Seed = BIP-39 seed of the phrase (PBKDF2-HMAC-SHA512, empty passphrase)
seed[i]   = HMAC-SHA256(key = bip39Seed, message = "ksarovar/ml-dsa-44/account/" + i)
key[i]    = ML-DSA-44.KeyGen(seed[i])          (i = 0, 1, 2, …)
address   = keccak256(publicKey)[12:]
```

**Only this wallet** can restore accounts from the phrase. To use an account
in other tools (`ksr-wallet`, the faucet), export its
keystore file or private key: those formats are the chain's own.

## Compatibility with the chain's tools

| Format | Status |
|---|---|
| Private key | The 32-byte ML-DSA-44 seed used by `ksr-keygen`, `ksr-wallet` and the faucet's `FAUCET_PRIVATE_KEY`. |
| Keystore files | `ksarovar-pq-keystore` v1 (`tools/internal/pqkeystore`). Imports `ksr-keygen` files; exported files open in `ksr-wallet address -keystore …`. |
| Dapp provider | The API in the chain repo's `docs/WALLET.md` §5: `window.ksarovar`, `window.ethereum` (when free), EIP-6963 (`local.ksarovar.wallet`), plus the `ksarovar#initialized` event. |

### For dapp developers

```js
const provider = window.ksarovar;  // or EIP-6963, or window.ethereum
const [account] = await provider.request({ method: 'eth_requestAccounts' });   // approval window
const hash = await provider.request({
  method: 'eth_sendTransaction',
  params: [{ from: account, to: '0x…', value: '0xde0b6b3a7640000' }],          // 1 KSR
});
// ethers v6: const signer = await new ethers.BrowserProvider(window.ksarovar).getSigner();
```

| Method | Behaviour |
|---|---|
| `eth_requestAccounts`, `wallet_requestPermissions` | Approval window: the user picks the account to share. |
| `eth_accounts`, `eth_coinbase` | The site's account if connected and unlocked, else `[]` / `null`. |
| `eth_chainId`, `net_version` | The selected network. |
| `eth_sendTransaction` | Approval window. The wallet fills nonce (from the node), gas and fees and signs a type `0x10` transaction. A `type` other than `0x2` or `0x10`, including blob transactions (`0x11`), is refused; send blobs with `ksr-wallet send-blob`. |
| `ksr_signPersonalMessage [message, address?]` | Approval window. Returns `{address, publicKey, signature, message, precompileInput}`. |
| `ksr_verifyPersonalMessage [address, message, publicKey, signature]` | `true` / `false`, no approval. |
| `ksr_walletInfo` | Name, version, algorithm, transaction type, message prefix, precompile. |
| `wallet_switchEthereumChain`, `wallet_addEthereumChain` | Approval window for configured or new networks; unknown chain → 4902. |
| `wallet_getPermissions`, `wallet_revokePermissions` | Standard. |
| Read methods (`eth_call`, `eth_getBalance`, `eth_getLogs`, …) | Passed to the node. |

Errors: `4001` rejected, `4100` not connected / locked / wrong account,
`4200` unsupported (ECDSA), `4902` unknown chain, `-32002` too many waiting
requests, `-32602` bad parameters, node errors passed through.

## Security model

* The service worker (`src/background.js`) is the only place keys are
  decrypted and used. Web pages reach it only through `content.js`, and the
  worker takes the site's identity from Chrome (`sender.origin` of the top
  frame), never from the message.
* Wallet functions (export, reveal, settings) are accepted only from the
  extension's own pages. Revealing the phrase or a key, exporting a keystore
  and removing an account ask for the password again.
* Unlocked keys live in `chrome.storage.session`: memory only, cleared when the
  browser closes, not readable by content scripts or web pages.
* Every connection, transaction, message signature and network change from a
  site opens an approval window; closing it rejects. At most 3 waiting requests
  per site.
* Before every signature the wallet checks the node's chain ID against the
  selected network.
* Pages are rendered with `textContent` only (no `innerHTML`). The extension
  pages' CSP is `script-src 'self'`.
* Known limits: not audited; no hardware wallets (none support ML-DSA yet); the
  approval window shows the function selector, not a decoded call; malware on
  the computer could read an unlocked wallet's memory, as with any software
  wallet.

## Files

```
manifest.json            Manifest V3
src/background.js        service worker: vault, accounts, signing, approvals, RPC, activity
src/content.js           bridge between web pages and the worker
src/inpage.js            the provider web pages see (EIP-1193, EIP-6963)
src/lib/pq.js            ML-DSA-44 keys, RLP, type 0x10 transactions, messages, phrase → accounts
src/lib/vault.js         scrypt + AES-256-GCM vault and ksarovar-pq-keystore files
src/lib/util.js          hex, amounts, EIP-55 checksums
src/lib/vendor.js        bundled libraries (see below)
src/ui/popup.*           wallet screens (popup, or a full tab with ?view=tab)
src/ui/approve.*         approval window
src/ui/theme.css         shared theme
test/e2e.mjs             end-to-end test in real Chrome
tools/                   rebuilding vendor.js
```

`src/lib/vendor.js` bundles `@noble/post-quantum` 0.7.1 (ML-DSA),
`@noble/hashes` 2.4.0 (Keccak, SHA-2, HMAC, scrypt), `@scure/bip39` 2.4.0 and
`qrcode-generator` 2.0.4, all MIT licensed (license texts at the top of the
file). Rebuild it with `npm run build:vendor` (needs network access for npm).

## Tests

With the devnet running (and optionally the faucet on port 3000):

```bash
KSR_REPO=/path/to/QuantumProofLedger-Core npm test        # headless Chrome
KSR_REPO=… node test/e2e.mjs --headful                     # watch it
KSR_SCREENSHOTS=/some/dir KSR_REPO=… npm test              # also save screenshots
# a network profile on its own ports (here the Phase 3b devnet, faucet on 3300):
KSR_REPO=… KSR_SECRETS=…/devnets/phase3b/secrets KSR_RPC=http://127.0.0.1:18545 KSR_FAUCET=http://127.0.0.1:3300 npm test
```

The test loads the extension into a throw-away Chrome profile and runs 43 checks.
It clicks through onboarding (password rules, the 24-word phrase, the word quiz)
and checks that no secret sits in plain storage. It imports the `ksr-keygen` dev
keystore, derives a second account and sends KSR from the popup (a type `0x10`
transaction, 92,712 gas). It connects a test dapp and covers rejected and closed
approvals, message signatures (also checked by the on-chain `0x12` precompile),
ECDSA refusal, and lock/unlock events. Finally it opens an exported keystore in the
Go `ksr-wallet`, uses the faucet's "Use wallet" button and `claim()`, and removes the wallet.
