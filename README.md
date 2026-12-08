# Miden Bridge Portal

Next.js app for the wallet-native Miden bridge transfer flow — the wallet-facing
cross-chain Receive/Send surface.

The app serves both networks at `/`. The network selector remembers the choice
for the current tab and resets the transfer form and Miden wallet session. New
tabs default to mainnet. Mainnet supports Agglayer, Circle USDCx, Epoch and NEAR
Intents; testnet supports Agglayer, Circle USDCx and Epoch. `/activity/:id` receipts
automatically use their saved network, including existing testnet transfers.

## Product model

See [docs/product-requirements.md](docs/product-requirements.md). Miden wallet
integration notes live in
[docs/miden-frontend-integration.md](docs/miden-frontend-integration.md).

Architecture decisions are recorded under [docs/decisions/](docs/decisions/) —
e.g. [why we ship single-thread WASM without cross-origin isolation
(no COOP/COEP)](docs/decisions/wasm-threading-coop-coep.md).

NEAR Intents supports 22 mainnet pairs in both directions. Thirteen connect
Miden to EVM chains, and one connects Miden wBTC to native Bitcoin. Solana SOL,
USDC, USDT and xBTC bridge to Miden WSOL, USDCx, USDT and wBTC respectively.
On NEAR, USDC bridges to Miden USDCx, and USDT, wBTC and ETH bridge to their
Miden counterparts. Each direction follows its `bridgeIn` or `bridgeOut` setting.

Connect a Solana mainnet wallet to receive withdrawals or fund deposits. SOL
deposits send the quoted lamports. SPL deposits transfer the quoted token units
and create the deposit address’s associated token account when needed. The
source wallet pays transaction fees and any account rent in SOL.

Connect a NEAR mainnet wallet through WalletConnect to receive funds from Bread.
Depositing from NEAR requires account access and transaction signing. The review
shows the storage deposit when the NEP-141 contract needs to register the quoted
deposit account. The portal saves the signed transaction's hash before broadcasting.
The [Reown AppKit patch](patches/@reown+appkit+1.8.20.patch) exposes its built-in
universal adapter so NEAR can share the wallet modal.

To deposit BTC, connect a mainnet wallet that supports direct Bitcoin payments
and approve the quoted satoshi amount. To withdraw wBTC to that account, approve the
Miden deposit in Bread. The portal saves the receipt before either wallet prompt
and resumes tracking after reload. Quotes and receipts use the same pinned
[NEAR Intents asset registry](src/config/near/mainnet.json).

The [Reown Bitcoin adapter patch](patches/@reown+appkit-adapter-bitcoin+1.8.20.patch)
passes integer satoshis to UniSat, checks the wallet's active chain and keeps
account-change listeners in sync on connect and disconnect. The Bitcoin browser
tests cover these behaviors through the [UniSat wallet API](https://docs.unisat.io/developer-support/open-api-documentation/unisat-wallet).
The patch also reads Leather’s active native SegWit payment address before funding
and recognizes a payment refusal from Sats Connect. UniSat and OKX compare their
last sender lookup with the reviewed refund address before opening the payment prompt.

## Prerequisites

For local testnet transfers you need:

- **A Miden testnet wallet** — the MidenFi extension (or the Bread wallet). It
  supplies the Miden testnet account and signs the Miden-side transactions. Its
  connected account is used automatically as the Receive destination. Both
  wallets must be connected; recipient addresses cannot be entered manually.
- **Miden testnet funds** — from the Miden faucet at
  `https://faucet.testnet.miden.io`.
- **Sepolia funds** — an EVM wallet (WalletConnect or a `window.ethereum`
  extension) holding Sepolia ETH from any public Sepolia faucet, for the
  AggLayer deposit leg.
- **Node 22+** and npm.

## Local development

```bash
cp .env.example .env.local   # optional — every var has an in-code fallback
npm install
npm run dev
```

The dev server defaults to `http://localhost:3000/`. `GET /health` is liveness;
`GET /health/deep` checks Sepolia, Miden RPC, Epoch, and AggLayer.

The `/api/bridge/*` proxy defaults to `http://127.0.0.1:8080` for host
development; override with `BRIDGE_API_BASE`.

Ethereum wallet connection uses WalletConnect when
`NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` is set at build time. Leave it empty for
local extension testing through `window.ethereum`.

### Environment variables

All variables and their defaults are documented in
[`.env.example`](.env.example). Every var has an in-code fallback, so the app
boots with none of them set. Browser tests configure their mock wallets
automatically and require no wallet credentials. In brief:

| Var | Scope | Purpose |
| --- | --- | --- |
| `BRIDGE_API_BASE` | server | Proxy target for `/api/bridge/*`. |
| `NEAR_API_KEY` | server | NEAR 1Click partner credential; never expose it to the client. |
| `ETHEREUM_RPC_URL` | server | Ethereum mainnet RPC. |
| `ARC_MAINNET_RPC_URL` | server | Arc mainnet RPC. |
| `BASE_RPC_URL` | server | Base mainnet RPC. |
| `ARBITRUM_RPC_URL` | server | Arbitrum mainnet RPC. |
| `POLYGON_RPC_URL` | server | Polygon mainnet RPC. |
| `ROBINHOOD_RPC_URL` | server | Robinhood mainnet RPC. |
| `AGGLAYER_SEPOLIA_RPC_URL` | server | Sepolia RPC. |
| `EVM_RPC_URL` | server | Secondary Sepolia RPC fallback. |
| `ARC_TESTNET_RPC_URL` | server | Arc Testnet RPC. |
| `BASE_SEPOLIA_RPC_URL` | server | Base Sepolia RPC. |
| `ARBITRUM_SEPOLIA_RPC_URL` | server | Arbitrum Sepolia RPC. |
| `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` | client | WalletConnect / Reown project id. |
| `NEXT_PUBLIC_SEPOLIA_RPC_URL` | build | Public Sepolia fallback for the shared server RPC layer. |
| `NEXT_PUBLIC_ARC_RPC_URL` | build | Primary Arc Testnet RPC, with public fallbacks. |
| `NEXT_PUBLIC_MIDEN_RPC_URL` | client | Miden testnet RPC for the client Miden SDK. |
| `NEXT_PUBLIC_EPOCH_ALLOCATOR_URL` | client | Epoch Protocol allocator API base. |
| `NEXT_PUBLIC_APP_URL` | client | App origin used for wallet metadata during SSR. |

`NEXT_PUBLIC_*` vars are inlined into the client bundle at **build time** — set
them before `npm run build` / the Docker or Cloudflare build, not just at
runtime.

## Network configuration and upgrades

Both environments reuse [0xMiden/wallet-config](https://github.com/0xMiden/wallet-config).
Each release bundles one generated file per network:
`src/config/wallet-config/testnet.json` and `mainnet.json`. Each file records its
upstream commit and the validated configuration, including derived token metadata.
The browser and server use these same files synchronously. There is no runtime
wallet-config fetch, registry discovery, configuration cache or hot reload.

Token pairs live in the portal-owned
`src/config/wallet-config/token-connections.json`, beside those pinned files.
Each connection records its provider, EVM token, Miden faucet, both precisions,
local token-logo paths, and stable receive/send route IDs. Logos are bundled in
`public/asset-logos/`, with attribution in `SOURCES.md`. The registry is the source
for route assets and the asset exports used by faucet actions. There is no runtime
or build dependency on `token-list`.
Bridge contracts, provider endpoints, and availability switches continue to
come from the existing wallet-config documents, with one explicit portal rollout
in `src/config/wallet-config/epoch-mainnet.ts`. It uses
`https://mainnet-api.epochprotocol.xyz` and enables both Epoch directions
independently of upstream's `fastBridge` flag for these pairs:

- USDC ↔ Miden USDCx on Ethereum, Base, Arbitrum and Polygon.
- Native ETH ↔ Miden ETH on Ethereum, Base, Arbitrum and Robinhood.
- Native POL ↔ Miden POL on Polygon.
- USDG ↔ Miden USDG on Robinhood.

The pinned upstream files and revision remain intact; release validation checks
the effective configuration and receipts save it. Faucets and token precisions
come from the verified Miden registry metadata. Native deposits send ETH/POL
directly to Compact without an ERC-20 approval, and retain deposit evidence for
recovery. Robinhood uses chain ID 4663. The allocator was confirmed via
[wallet-config PR #23](https://github.com/0xMiden/wallet-config/pull/23) and live
quotes in both directions on October 24, 2026. The portal adopted Epoch's current
API host on October 27; historical receipts retain their original service root.
Quotes depend on the entered amount and current liquidity: preview requires
a positive, unexpired matching quote,
and execution fetches and validates another quote before signing collateral.
Epoch intents SDK `2.2.0` and commons SDK `2.1.0` are pinned together.
The SDK now requires deployment addresses, lock/expiry settings, Miden recall
buffer and gasless configuration from the allocator's `/health` response.
Fast deposits check the source lock from the allocator's per-chain configuration before signing. Execution uses that same configuration for the duration of the attempt.
Recovery scans current and known legacy locks, and saves the funded Compact address and lock ID with new deposit receipts so they remain recoverable if the allocator changes or goes offline.
The portal explicitly disables gasless smart-account execution. A versioned
`patch-package` fix lets SDK 2.2.0 treat omitted gasless metadata as unavailable
capabilities in that mode, while keeping contract addresses and timing settings
mandatory. If token approval-reset policy is absent, a partial allowance is
reset to zero before approving the exact amount. `npm ci` applies the patch;
Webpack's build cache also tracks it. Review and remove it when an upstream
release supplies the same behavior.
Live quotes for all ten pairs succeeded in both directions on October 30, 2026.
This verifies quoting, not settlement.
The testnet API still lacks required deployment/timing fields and is rejected
before signing; restoring testnet requires a compatible Epoch API. The legacy
`NEXT_PUBLIC_EPOCH_ALLOCATOR_URL` override applies only to testnet.
`POLYGON_RPC_URL` and `ROBINHOOD_RPC_URL` optionally override their server-side read RPCs.

An absent direction is not
implemented; `disabled` keeps retired connections addressable.

To update the pin, use Node 22.18 or later and an explicit upstream commit:

```sh
npm run config:update -- <40-character-wallet-config-commit-sha>
npm run check:config
```

The update command fetches both documents at that immutable revision, validates
networks and approved services, and resolves the Miden bridge registry and Arc
xReserve registry. Every configured mainnet Agglayer token must have a local
connection. All local Agglayer connections, including additions beyond the pin,
pass EVM/Miden ownership, faucet, and precision checks on import.
The importer rejects a missing or mismatched connection instead of silently
filtering tokens through a second allowlist. Source and destination precision
are independent: for example, NEAR uses 24 decimals on Ethereum and 8 on Miden.
`ETHEREUM_RPC_URL` can override the public Ethereum RPC used by the command.
Both networks must validate before the existing files are replaced. Review the
generated diff and run the checks before shipping it. Additional Epoch test
tokens and their verified mappings remain in the local connections file.
`AGGLAYER_SEPOLIA_RPC_URL` overrides Sepolia's import-time RPC.
When changing token mappings, edit that file and rerun the import with the
selected wallet-config revision; normal builds check it against the generated
deployment metadata offline. Existing testnet/mainnet configuration files and
their upstream revision are retained.

Normal builds validate the checked-in files offline; they never fetch the latest
GitHub branch or regenerate metadata. Updating contracts, supported tokens or
route-disable switches requires a new portal deployment. Upstream wallet-config
changes do not automatically alter a running portal.

Each receipt saves its original assets and validated bridge configuration.
Circle, Epoch and Agglayer use that context for recovery after a route changes.
NEAR verifies the signed quote against the pinned pair and continues tracking
when new transfers are paused. New receipts use `miden.bridge.ui.activities.v3`.
Existing Circle, Epoch and Agglayer receipts remain readable from `miden.bridge.ui.activities.v2`.
Status APIs accept bounded recovery payloads and validate network,
chain, domain and approved service roots. New Circle quote/validation requests
must match the server's bundled configuration and an enabled direction; a stale
client is asked to reload and review again. On-chain preflight checks still run
before submission.

RPC and explorer URLs live in the local network registry. ERC-20 deposits use
exact-amount approvals, including a zero reset when required by USDT. Amounts
must fit the verified destination precision. `npm run check:pin-drift` compares
the pinned documents against wallet-config and the SDK version against the wallet.
This advisory check reports changes; it does not update files.

Route IDs remain stable across releases, preserving saved token selections.
Configuration stays fixed for the lifetime of the page. Provider and direction
preferences are separate per environment. Network choice uses
session storage and can differ across tabs. EVM submission checks the required
chain and account; every new submission checks the reviewed config, including
transfers without fee quotes. Quotes also bind the route, amount and recipients.

Bridge-in deposits are capped at a projected connected-account balance of
**$1,232.462**. The portal sums wallet holdings with available prices using trusted
faucet identities, then adds the gross deposit value before fees. Unknown or
unpriced holdings are excluded from the total and do not block deposits.
Comparisons preserve token and price decimal precision. Unavailable balances or
a missing/stale price for the deposit itself show an error with an explicit retry.
The cap notice appears only when the amount exceeds the limit.
Confirmation refreshes the account balance and prices
before any provider submission. This is a frontend safeguard, applied on both
network selections (testnet uses equivalent market estimates); withdrawals and
incoming note consumption are unrestricted by this cap. Pending deposits are
not reserved against the allowance until they appear in the wallet balance.

Bread must support the selected network. The installed adapter forwards the
`mainnet` connection string even though its published enum omits it; network
prefix checks reject wrong-network accounts before signing. Mainnet requires an
`mm1…` address; raw account IDs remain supported only for legacy testnet callers.
Use a mainnet-capable Bread release for manual end-to-end validation. The automated
suite supplies extension responses and does not sign or transfer mainnet funds.

`GET /health/deep` remains the legacy testnet upstream check; it does not attest
to mainnet availability. Network-specific quote/status endpoints validate the
selected deployment independently.

## Build toolchain notes

A few non-obvious choices are load-bearing; don't "fix" them without checking
here first.

### Webpack, not Turbopack

`dev` and `build` are pinned to `next … --webpack` (see `package.json`).
Turbopack OOMs on the Miden SDK's eager WASM instantiation — the `@miden-sdk`
glue pulls the WASM in at module-eval time, and Turbopack's bundling of it
exhausts memory. Webpack handles it. Keep the `--webpack` flag.

### No cross-origin isolation (no COOP/COEP)

`next.config.ts` intentionally does **not** set COOP/COEP/CORP headers. This is
a deliberate tradeoff:

- `Cross-Origin-Opener-Policy: same-origin` breaks wallet connectors that rely
  on popups with `window.opener` (the Coinbase Wallet SDK throws without it).
- Under COEP the Miden note transport (gRPC-Web) can fail to sync
  (`MissingContentTypeHeader`).

The cost is that we can't use threaded (multi-threaded WASM) Miden builds, which
need `crossOriginIsolated`. Re-introduce isolation only if threaded WASM is
required *and* every wallet/transport dependency tolerates it.

### wasm-bindgen `exportsPresence` webpack shim

`next.config.ts` adds a webpack rule that sets `parser.exportsPresence = false`
for `node_modules/@miden-sdk/**`. The SDK's wasm-bindgen glue re-exports its
classes (`NoteArray`, `ForeignAccountArray`, …) through a rollup CJS-interop
file that webpack's static analysis can't follow, so it errors "X is not
exported" even though the exports exist at runtime. Downgrading the
export-presence check lets the build proceed; the named exports resolve
correctly at runtime via webpack's CJS interop.

### `@miden-sdk` pin

`package.json` pins `@miden-sdk/miden-sdk`, `@miden-sdk/react`, and both wallet
adapters to `0.18.0`. Bread 1.18 uses this SDK to reconstruct custom output-note
requests before approval. Guarded accounts using Bread 1.17.11 need to update
to 1.18 for Miden withdrawals. The core SDK pin is mirrored in `overrides` so
Epoch, React and the wallet adapters resolve to one SDK instance. The `st`
wasm is ~20 MiB, under Cloudflare's 25 MiB
per-asset limit. `npm run check:wasm-size` fails the PR if that regresses.
`npm run check:usdcx-note` checks the pinned browser WASM against the preserved
Rust `0.17.1` note-ID reference so upgrades keep recognizing existing deposits.

## Validation

```bash
npm run typecheck        # tsc --noEmit
npm run lint             # eslint
npm run check:config     # generated network configs validate offline
npm run check:wasm-size  # st wasm under 24 MiB
npm run test             # vitest run
npm run build            # next build --webpack
```

### Browser integration tests (Playwright)

```bash
npm run playwright:install     # one-time: chromium + deps
npm run test:browser           # production app; simulated external wallets and responses
```

CI runs the browser suite on pull requests and pushes to `main`. Production
deployment follows successful CI on `main`. Playwright runs the ordinary production build with the real wallet providers.
Fixtures inject extension transports and intercept remote responses. Transaction
checks inspect calldata or deserialize Miden wallet requests using the shipped
browser WASM; simulated acceptance is supplied only after checking the request.
The browser runner supplies a placeholder public WalletConnect project ID and
intercepts wallet discovery responses. No private keys, seeds, funded accounts,
Reown account, or live signing are used.

Passing CI verifies UI, lifecycle, transaction construction and recovery under
controlled external responses. It does not verify live proving, broadcasting,
liquidity or settlement. Run the manual testnet release check in
[`docs/runbook.md`](docs/runbook.md) for that evidence.

## Docker

```bash
NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=<project-id> \
docker build -t bridge-portal .
docker run -p 3000:3000 bridge-portal
```

## Cloudflare deploy

Production runs on Cloudflare Workers via `@opennextjs/cloudflare` (see
`open-next.config.ts` and `wrangler.jsonc`; served at `bridge.miden.xyz`).

```bash
npm run cf:build     # next build --webpack + opennextjs-cloudflare build
npm run cf:preview   # cf:build, then run the Worker locally
npm run cf:deploy    # cf:build, then deploy to Cloudflare
```

`NEXT_PUBLIC_*` vars must be present at `cf:build` time to be inlined into the
client bundle.

## AggLayer testnet path

See [docs/agglayer-testnet.md](docs/agglayer-testnet.md) for the current Sepolia to
Miden testnet integration boundary.

### EVM reads and bridge providers

Public wallet balances use `/api/balance` with the bridge asset and wallet address.
The endpoint returns `balanceRaw` in the asset's smallest unit. It uses the
existing EVM and NEAR RPCs, Mempool for Bitcoin payment addresses, and PublicNode
for Solana. Solana token balances use the associated token account the bridge
debits. Bread supplies Miden balances through the connected wallet.

EVM reads and simulations use `/api/evm/[network]/{rpc,gas,transaction}`.
The shared network registry selects the chain. The server RPC layer owns
upstreams, timeouts, and fallbacks. Signing and broadcasting stay with the
connected wallet.

Bridge-specific operations stay under their provider: `/api/xreserve/quote`
obtains a Circle forwarding quote, `/api/xreserve/quote/validate` checks its
signature, burn parameters and expiry against the source-chain tip, and
`/api/xreserve/status?network=…&hash=…`
tracks direct Arc or CCTP deposits into Miden, and `/api/agglayer/deposits`
reads Agglayer deposits. Browser transports never import private RPC configuration.
