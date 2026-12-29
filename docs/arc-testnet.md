# USDCx bridge (testnet origins → Miden Testnet)

Select **USDCx** in the main bridge route selector, or open
`/?provider=xreserve&mode=receive`. The previous `/arc` URL redirects there.
Select **Send** to withdraw USDCx to Arc Testnet, Ethereum Sepolia, Base Sepolia or Arbitrum Sepolia.

The origin selector supports Arc Testnet (direct xReserve), Ethereum Sepolia,
Base Sepolia and Arbitrum Sepolia. The latter three use Circle CCTP forwarding
to the Arc executor, which deposits into xReserve for the Miden recipient.
Selecting a chain keeps USDCx as the Miden asset, and a refresh restores the
selected origin. Ethereum Sepolia's Circle USDC is a different contract from
Epoch's 18-decimal test USDC; token choices and balances distinguish them.

## CCTP forwarding

| Origin | Chain ID | Circle domain | Native Circle USDC (6 decimals) |
| --- | --- | --- | --- |
| Ethereum Sepolia | 11155111 | 0 | `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` |
| Base Sepolia | 84532 | 6 | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |
| Arbitrum Sepolia | 421614 | 3 | `0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d` |

All three use TokenMessengerWithFees
`0x8745D906D67C346E5eb1aEEED38Eb87F34DF0C0A`, the Arc executor
`0xEdC81040756AcCfF070c21D37b265b9D0b5Ba45e`, and DepositForHandler
`0xD05E7D2E7d30b92c5F17d7d0fC575fce231F1A48`.

The hook uses the verified contracts' composable framing, with the handler
injecting the minted amount into `depositToRemote` at byte offset 4. The wallet
address is the recovery address; the Miden recipient is encoded with the suffix
padding byte. `/api/xreserve/quote` obtains a signed PRE_FINALITY + FORWARD quote.
Circle fees are paid separately in source USDC, and gas uses source ETH.
The review shows the fee and total USDC. Submission retains the reviewed signed
quote and approves exactly the amount plus the reviewed fee. It checks the signed
price with `getFee`, then validates the complete burn call with Circle through
`POST /api/xreserve/quote/validate`. One typed burn-call builder supplies the
arguments for validation and execution; the validation signature is derived from
the same ABI used for simulation. The server accepts allowlisted transfer terms
and calls `/v2/quote/validate/usdc/{sourceDomain}`.
Signature, call bindings, fee token, fee, nonce and expiry must match.

Circle's `TIMESTAMP` or `BLOCK_NUMBER` expiry is preserved. `blockEstimatedAt` is
advisory: neither the browser clock nor that estimate decides validity. The
shared quote model explicitly distinguishes local review deadlines from provider
validation; it does not give CCTP a synthetic `expiresAt` timestamp. The
validation endpoint checks the source-chain tip, including the chain-specific
block-number semantics on Arbitrum. Following Circle Bridge Kit 1.16.0, the quote
must be claimable with more than 30 seconds remaining, after deducting validation
round-trip and wallet-check latency. This is submission headroom, not a guarantee
that a slow wallet confirmation or mined transaction will beat expiry.

Validation runs before approval, after approval confirmation, and after simulation
immediately before requesting the deposit signature. Only expiry or insufficient
remaining validity triggers a refresh; invalid signatures, changed bindings and
validation outages stop submission. A replacement fee cannot exceed the reviewed
fee. If preparation consumes the window, one further refresh and simulation is
allowed before stopping. An explicit `QuoteExpired` simulation revert follows the
same bounded recovery; unrelated errors do not. Nothing automatically resubmits a
transaction after handing it to the wallet.

Approval waiting follows Circle's viem adapter: use viem's default receipt wait
(180 seconds in the pinned version), rather than a custom 120-second timeout.
That timeout only ends the local wait; it does not cancel a pending Ethereum
transaction. Both direct Arc and CCTP deposits save the approval hash separately
from bridge activity, keyed by network, token, account and spender. Retrying or
reloading reconciles the saved approval before asking for a new one. Timeout or RPC
errors retain it; confirmed terminal outcomes clear it. Captured nonce/call data
lets the existing source-transaction resolver find replacements after a reload.
A gas-only replacement can continue; cancellations and different replacements
stop the current deposit attempt. On a new submission, sufficient on-chain
allowance also retires the saved approval requirement, even when the old hash and
nonce are unavailable. This is evidence that the current allowance requirement
is fulfilled, not a claim that the original transaction mined. It prevents a
lost original hash from blocking this or later transfers. Insufficient allowance
retains the pending hash and never silently signs another approval. Allowance is
checked again after a receipt before proceeding. Browser persistence lives in
`approval-store.ts`; signing and confirmation policy live in `approval.ts`.

This follows the [Circle viem adapter](https://unpkg.com/@circle-fin/adapter-viem-v2@1.19.2/index.mjs)
and its [CCTP provider's pending-step recovery](https://unpkg.com/@circle-fin/provider-cctp-v2@1.14.1/index.mjs).
Persisting an approval does not create a bridge receipt: no USDC has been bridged
until the separate deposit transaction is broadcast.

The [official Circle SDK implementation](https://unpkg.com/@circle-fin/bridge-kit@1.16.0/index.mjs)
provides this source-tip validation and the 30-second safety policy. Read-only
mainnet checks on 2026-10-22 exercised our exact Ethereum → Arc executor hook:
Circle returned `BLOCK_NUMBER`, validated a fresh quote as claimable, and rejected
an expired quote with `QUOTE_EXPIRED`. Its block-time estimate changed between
issuance and validation. No funded transaction was sent for these checks.

The [Miden USDCx service](https://github.com/0xMiden/miden-usdcx/blob/78aa9a0bb4fea788a558e9debdb016b9155bf8d4/crates/usdcx-bridge/README.md)
handles attestation and Miden delivery after the source deposit. Its relayer
transaction expiry and withdrawal fee rules do not govern this Circle quote.

Tracking retains the source burn hash. It verifies the source `MessageSent`,
matches immutable message bytes against Circle's attestation, matches its nonce
to the Arc executor's `Executed` event, and checks the resulting xReserve
deposit. It then uses the same Miden note inclusion check as direct Arc deposits.
Neither CCTP forwarding nor an xReserve attestation alone marks delivery complete.

Read-only checks on 2026-10-08 confirmed active executor/handler contracts and
valid signed quotes for all three origins. Each quote's fee and token matched
the deployed source fee contract. These checks do not replace a funded round trip.

Sources: [Circle contract addresses](https://developers.circle.com/cctp/references/contract-addresses),
[upfront quotes](https://developers.circle.com/cctp/concepts/upfront-fee-quotes),
[USDC addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses),
[verified Arc executor](https://explorer.testnet.arc.io/address/0xEdC81040756AcCfF070c21D37b265b9D0b5Ba45e?tab=contract).

## Deployment and protocol

- Arc Testnet chain ID: `5042002`; Circle domain: `26`.
- Miden Circle domain: `10007`.
- xReserve: `0x008888878f94C0d87defdf0B07f46B93C1934442`.
- Arc USDC ERC-20: `0x3600000000000000000000000000000000000000`, 6 decimals.
  Native USDC gas uses the same balance, exposed with 18 decimals.
- Miden v0.17 USDCx faucet: `0x4cbdcaffe75f0a317482224dae6436`, 6 decimals.
- The portal pins the Miden SDK, React bindings and wallet adapters to `0.19.2`.
- Circle attestation API: `https://xreserve-api-testnet.circle.com`.

Read-only verification on 2026-10-08 returned `true` for
`isRemoteDomainRegistered(10007)` and the expected padded faucet from
`getRemoteToken(10007, USDC)`. Execution repeats both checks before approval.
This does not guarantee Circle activation or relayer availability; contract
simulation must succeed before the deposit signature.

Sources: [Arc network reference](https://docs.arc.io/arc/references/connect-to-arc),
[Circle contract](https://github.com/circlefin/evm-xreserve-contracts/blob/master/src/modules/x-reserve/DepositToRemote.sol),
[v0.17 faucet/service announcement](https://midengroup.slack.com/archives/C0A7LATPJ84/p1791456556003869),
[v0.17.1 note derivation](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-usdcx/src/note/xreserve_mint.rs).

## Execution and tracking

USDCx lives under `src/bridge/providers/xreserve`. The application uses the
same asset registry, account/asset balance store, submission entry point,
activity persistence, and receipt as the other bridges. It does not have a
separate page or activity store.

Selecting assets, connecting a wallet, and reviewing a transfer leave the wallet
network unchanged. Confirming a deposit automatically requests the source EVM
network if needed; rejecting that request preserves the form for another try.
The direct Arc deposit approves exactly the amount if needed,
and submits `depositToRemote` with `maxFee=0` and an empty hook. Zero is an
**authorized maximum**, not a live fee quote. The contract must accept that
ceiling or the simulation fails. The form preserves all six decimal places;
execution rejects rounding, zero, exponent notation, and amounts beyond the
Miden asset limit. Keep some Arc USDC for gas. Account and chain are checked
again after approval and after deposit simulation.

EVM origins share `/api/evm/[network]` for RPC, gas and transactions.
Browser reads and simulations use its `/rpc` read-method allowlist; Arc uses
`/api/evm/arc-testnet/rpc`. Wallet signing/broadcast never uses that proxy. Override
`NEXT_PUBLIC_ARC_RPC_URL` at build time if needed. The shared `/api/balance`
endpoint uses the same RPC. Cached balances include the network, account, and
token identity.

The source hash is saved immediately after broadcast. The actual sender, nonce
and call data are then captured without delaying navigation. While the source
transaction is pending, tracking saves any missing metadata and checks whether
the nonce has been mined. If replaced, historical nonce reads locate its block:
identical call data continues under the new hash, while cancellations and other
replacement operations get distinct terminal messages. The original hash stays
in diagnostics. This works after reload when the transaction metadata was saved;
if an older transaction disappeared before capture, its replacement hash must be
recovered from the wallet. RPC failures never imply a cancellation.

A later error never marks a broadcast deposit failed or suggests retrying it. Saved transfers resume
from the shared activity history. The bridge form has no separate hash-entry
recovery UI; USDCx uses the same form layout as the other routes.
`/api/xreserve/status?network=…&hash=…` tracks both direct Arc and CCTP deposits. It
verifies the actual xReserve event and rejects unrelated transactions, obsolete
faucets, and unsupported deposit terms.

The status API checks Circle's payload against the on-chain event. The client
also compares it with the saved amount, recipient, sender and faucet. The Miden
SDK derives the exact P2ID note from the attested nonce, amount, faucet and
recipient, then reads its inclusion proof through Miden RPC. Only inclusion
advances the activity to complete.
The receipt displays a **note ID**, never presents it as a transaction hash,
and links the Miden recipient account. Delivery does not imply consumption:
the recipient must consume the note in Bread for a spendable balance.

Tracking runs every 12 seconds while the receipt is open, resumes on reload,
and supports manual refresh. RPC/Circle errors preserve the last state.
A reminder after 15 minutes is not an SLA or evidence of relayer failure.

## Verification

Run `npm test`, `npm run typecheck`, `npm run lint`, and `npm run check:wasm-size`.
`npm run check:usdcx-note` verifies that the browser WASM derives the note ID
`0xc8ee349db41b2d9296564360ec5d0f9f72654a4c8238b74dcf21861a7a4ef2a5`
for the fixed inputs and that changing the nonce or amount changes the ID.

The expected ID was generated with `miden-protocol` and `miden-standards` v0.17.1.
For an intentional protocol change, derive any new expected ID independently
using the matching Miden protocol version.
[Archived Rust fixture and locked build command](https://github.com/0xMiden/bridge-portal/blob/8eb2d47b87d565c55b7236e7be3005b61c216632/docs/arc-testnet.md#L186-L198)

No real deposit is signed by automated validation. A funded wallet round trip
(deposit → delivered note → consumed balance) still needs live confirmation.
The existing Epoch and Agglayer deployments require independent v0.17
verification; their addresses are not replaced with USDCx addresses.
## Withdrawals

The portal builds the v0.17.1 public BURN note with the network-account target
and scheme-5 withdrawal attachment, following Bread's
[burn implementation](https://github.com/0xMiden/wallet/blob/main/src/lib/usdcx/burn.ts).
It checks the deployed faucet's allowed script and minimum burn before requesting
Bread approval. The general minimum is 1 USDCx. Circle withdrawals from Miden
Testnet to Ethereum Sepolia require at least 3 USDCx before Circle fees.
A higher faucet minimum still applies. Keep additional USDCx for Miden fees.
Circle deducts its fee from the payout. The portal calls Circle's read-only
`POST /v1/prepare-withdrawal` through `/api/xreserve/withdrawal-quote` and displays
the returned fee and net USDC as an estimate. Only matching direct-payout terms
are accepted. The estimate refreshes while editing and is frozen for review.
Confirmation refreshes it again. A higher fee requires a new review. On this
Sepolia route, any change in estimated payout requires another review, and both
estimates must remain valid until the wallet request.
The attester prepares the final intent after the burn, so this estimate is not
a guaranteed minimum or a fee cap encoded in the burn note.

The browser SDK returns `StorageView` and `StorageResult` JavaScript wrappers.
Preflight accesses `StorageView.raw` and frees only the underlying WASM objects;
the wrappers themselves have no `.free()` method.

The note ID and wallet request ID are saved immediately after wallet submission.
The settled Miden transaction hash is added separately. A later wallet timeout
never discards the saved note or invites a duplicate withdrawal.

An open receipt refreshes every 12 seconds and resumes after reload. Each refresh
uses the saved burn network and lowercase, 32-byte burn note ID for two public
HTTPS GETs. The portal serves the Miden lookup through its own
`/api/xreserve/withdrawal-id` route so it works across CDN CORS configurations.
The browser reads the Circle status directly.

| Burn network | Miden lookup | Circle status |
| --- | --- | --- |
| Testnet | `https://usdcx.testnet.miden.io/withdrawals/{burnNoteId}.json` | `https://xreserve-api-testnet.circle.com/v1/withdrawal/{withdrawalId}` |
| Mainnet | `https://usdcx.mainnet.miden.io/withdrawals/{burnNoteId}.json` | `https://xreserve-api.circle.com/v1/withdrawal/{withdrawalId}` |

A Miden 404 or a null `withdrawal_id` leaves the withdrawal pending. A populated
mapping supplies the Circle UUID and its `revision`. Circle reports `created`
when it receives the request and `verified` after verifying the burn. The receipt
completes and stops polling as soon as Circle reports `confirmed` for the
onchain payout. A first observation of `finalized` also completes the receipt.
The receipt links the destination transaction when Circle supplies its hash.

An `expired` or `failed` Circle attempt remains visible while the receipt checks
Miden for a replacement. A newer revision with a different UUID replaces the
previous attempt’s status and transaction link. The quoted payout remains an
estimate after confirmation.

Read-only verification on 2026-10-14 confirmed the pinned faucet accepts the SDK burn
script and its minimum is 1,000,000 base units (1 USDCx). No funded withdrawal was
signed while implementing this integration.
