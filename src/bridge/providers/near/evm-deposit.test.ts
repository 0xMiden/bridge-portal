import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decodeFunctionData, erc20Abi, type Hex } from "viem";
import { submitBridgeTransfer, type TransferSubmission } from "../../../app/lib/bridge-submission";
import { activityPersistence, loadStoredActivities, saveActivities } from "../../../app/lib/bridge-persistence";
import { activityDetailFor } from "../../../app/lib/activity-detail-presentation";
import { ActivityStore, applyActivityPatch } from "../../activity";
import { observeActivity } from "../../tracking";
import { findBridgeRoute, reverseBridgeRoute } from "../../core/routes";
import type { EvmProvider } from "../../../wallets/evm/evm-wallet";
import { nearQuoteResult } from "./quote";
import { nearMonitor } from "./tracking";
import type { NearStatus } from "./schema";
import type { Activity } from "../../core/models";
import { shortAddress } from "../../../wallets/identity";
import { nearReceiveInput, nearQuoteFixture, nearStatus, nearTxHash, nearDestinationHash } from "../../../../test/near-quotes";

const rpc = vi.hoisted(() => ({ balance: vi.fn(), read: vi.fn(), call: vi.fn(), gas: vi.fn(), block: vi.fn(), tip: vi.fn(), receipt: vi.fn(), capture: vi.fn(), resolve: vi.fn(), networks: [] as string[] }));
vi.mock("../../evm/transport", () => ({ evmReadTransport: (network: string) => ({ network }) }));
vi.mock("../../evm/source-transaction", () => ({ recoverSourceTransaction: rpc.resolve, captureSourceTransaction: rpc.capture }));
vi.mock("viem", async original => ({ ...await original<typeof import("viem")>(),
  createPublicClient: ({ transport }: { transport: { network: string } }) => {
    rpc.networks.push(transport.network);
    return { getBalance: rpc.balance, readContract: rpc.read, call: rpc.call, estimateGas: rpc.gas,
      getBlock: rpc.block, estimateMaxPriorityFeePerGas: rpc.tip, getTransactionReceipt: rpc.receipt };
  },
}));
vi.mock("@defuse-protocol/one-click-sdk-typescript", async original => {
  const actual = await original<typeof import("@defuse-protocol/one-click-sdk-typescript")>();
  return { ...actual, verifyQuoteSignature: vi.fn(() => true) };
});

const nearBlockHash = `0x${"ef".repeat(32)}`;
const mined = { blockNumber: 1n, blockHash: nearBlockHash };
const fetcher = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.resetAllMocks(); rpc.networks.length = 0;
  const storage = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } });
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, callback: () => Promise<void>) => callback() } });
  vi.stubGlobal("fetch", fetcher);
  rpc.balance.mockResolvedValue(10n ** 18n); rpc.read.mockResolvedValue(10_000_000n);
  rpc.call.mockResolvedValue({ data: "0x" }); rpc.gas.mockResolvedValue(50_000n);
  rpc.block.mockResolvedValue({ number: 1n, hash: nearBlockHash, baseFeePerGas: 1_000_000_000n }); rpc.tip.mockResolvedValue(100_000_000n);
  rpc.capture.mockResolvedValue(undefined);
  rpc.receipt.mockRejectedValue(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }));
  rpc.resolve.mockResolvedValue({});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type WalletTx = { from: string; to: string; value: Hex; data: Hex; chainId: Hex };
function setup(kind: "native" | "erc20" = "native") {
  const bound = kind === "native" ? { ...nearReceiveInput, routeId: "mainnet:near-ethereum-eth-to-miden-eth", amount: "0.003000000000000001" } : nearReceiveInput;
  const route = findBridgeRoute(bound.routeId)!;
  const quote = nearQuoteFixture(bound, false, kind === "native" ? {
    amountOut: "290000", minAmountOut: "287100", amountOutFormatted: "0.0029",
  } : {});
  const wallet = { account: bound.externalAddress, chainId: "0xaa36a7", failSend: false };
  const writes: WalletTx[] = [];
  const provider: EvmProvider = { request: vi.fn() };
  vi.mocked(provider.request).mockImplementation(async ({ method, params }) => {
    if (method === "eth_accounts") return [wallet.account];
    if (method === "eth_chainId") return wallet.chainId;
    if (method === "wallet_switchEthereumChain") { wallet.chainId = (params as [{ chainId: string }])[0].chainId; return null; }
    if (method !== "eth_sendTransaction") throw new Error(`Unexpected wallet call: ${method}`);
    const saved = loadStoredActivities()[0];
    expect(saved.near?.submission).toBe("attempted");
    expect(saved.near?.quote.signature).toBe(quote.signature);
    writes.push((params as WalletTx[])[0]);
    if (wallet.failSend) throw Object.assign(new Error("Request canceled"), { code: -32000 });
    return nearTxHash;
  });
  const input: TransferSubmission = { ...bound, environment: "mainnet", insufficientBalance: false, sourceBalance: "10", midenAsset: null,
    quote: { ...nearQuoteResult(quote, route.id), request: { ...bound, recovery: route.recovery } },
    externalWallet: { family: "evm", connected: true, address: bound.externalAddress, provider },
    midenWallet: { connected: true, address: bound.midenAccount, assertAccount: vi.fn(), requestTransaction: vi.fn() },
  };
  const effects = { openExternalWallet: vi.fn(), verifyBalanceCap: vi.fn(async () => {}), onError: vi.fn(), onSubmittingChange: vi.fn(), onPhaseChange: vi.fn(),
    activities: new ActivityStore(activityPersistence), navigate: vi.fn() };
  effects.activities.sync();
  fetcher.mockImplementation(async path => String(path).endsWith("prepare") ? Response.json(quote) : Response.json(nearStatus(quote)));
  return { input, effects, quote, route, writes, wallet };
}

it.each(["native", "erc20"] as const)("funds a %s quote once on the source chain and persists it before signing", async kind => {
  const test = setup(kind);
  fetcher.mockImplementation(async path => String(path).endsWith("prepare") ? Response.json(test.quote) : Response.json({ error: "Unavailable" }, { status: 503 }));
  await submitBridgeTransfer(test.input, test.effects);
  expect(test.effects.onError).not.toHaveBeenCalled();
  expect(test.writes).toHaveLength(1);
  const tx = test.writes[0];
  expect(tx.from).toBe(nearReceiveInput.externalAddress);
  expect(tx.chainId).toBe(kind === "native" ? "0x1" : "0x2105");
  expect(rpc.networks).toEqual([kind === "native" ? "ethereum" : "base"]);
  if (kind === "native") {
    expect(tx.to).toBe("0x3333333333333333333333333333333333333333");
    expect(BigInt(tx.value)).toBe(3_000_000_000_000_001n);
    expect(tx.data).toBe("0x");
  } else {
    expect(tx.to).toBe("0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
    expect(BigInt(tx.value)).toBe(0n);
    expect(decodeFunctionData({ abi: erc20Abi, data: tx.data })).toMatchObject({ functionName: "transfer", args: ["0x3333333333333333333333333333333333333333", 5_000_000n] });
  }
  expect(test.input.midenWallet.requestTransaction).not.toHaveBeenCalled();
  expect(loadStoredActivities()[0]).toMatchObject({ mode: "receive", sourceTxHash: nearTxHash,
    destination: nearReceiveInput.midenAccount, near: { submission: "accepted", notification: "pending" } });
  test.effects.activities = new ActivityStore(activityPersistence); test.effects.activities.sync();
  await submitBridgeTransfer(test.input, test.effects);
  expect(test.writes).toHaveLength(1);
  expect(reverseBridgeRoute(test.route)?.id).toBe(kind === "native" ? "mainnet:near-miden-eth-to-ethereum-eth" : "mainnet:near-miden-usdcx-to-base-usdc");
});

it("retains an ambiguous wallet attempt across reload without funding it again", async () => {
  const test = setup(); test.wallet.failSend = true;
  await submitBridgeTransfer(test.input, test.effects);
  expect(test.effects.onError).toHaveBeenCalledWith(expect.stringContaining("Check the wallet request"));
  expect(loadStoredActivities()[0]).toMatchObject({ near: { submission: "attempted" } });
  test.effects.activities = new ActivityStore(activityPersistence); test.effects.activities.sync();
  await submitBridgeTransfer(test.input, test.effects);
  expect(test.writes).toHaveLength(1);
});

it.each([
  ["gas", /network fee/], ["token balance", /Not enough USDC/], ["token rejected", /token rejected/],
  ["account changed", /account or network changed/], ["chain changed", /account or network changed/],
  ["paused", /paused/], ["storage", /Storage is unavailable/], ["cap", /balance limit/],
  ["memo", /unsupported memo/], ["expired", /expired/],
] as const)("blocks %s before opening the funding prompt", async (failure, message) => {
  const test = setup("erc20");
  if (failure === "gas") rpc.balance.mockResolvedValue(0n);
  if (failure === "token balance") rpc.read.mockResolvedValue(0n);
  if (failure === "token rejected") rpc.call.mockResolvedValue({ data: `0x${"0".repeat(64)}` });
  if (failure === "account changed" || failure === "chain changed") fetcher.mockImplementation(async () => {
    if (failure === "account changed") test.wallet.account = "0x2222222222222222222222222222222222222222";
    else test.wallet.chainId = "0x1";
    return Response.json(test.quote);
  });
  if (failure === "paused") fetcher.mockResolvedValue(Response.json({ error: "Transfers paused" }, { status: 503 }));
  if (failure === "storage") vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("Quota"); });
  if (failure === "cap") test.effects.verifyBalanceCap.mockRejectedValue(new Error("Over the balance limit"));
  if (failure === "memo") test.input.quote = { ...test.input.quote!, ...nearQuoteResult(nearQuoteFixture(nearReceiveInput, false, { depositMemo: "required" }), test.route.id) };
  if (failure === "expired") fetcher.mockImplementation(async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(test.quote.quoteRequest.deadline) + 1);
    return Response.json(test.quote);
  });
  await submitBridgeTransfer(test.input, test.effects);
  expect(test.effects.onError).toHaveBeenCalledWith(expect.stringMatching(message));
  expect(test.writes).toHaveLength(0);
});

it.each(["SUCCESS", "REFUNDED"] as const)("tracks %s with Miden output precision and source-chain refund units", async status => {
  const test = setup();
  fetcher.mockImplementation(async path => String(path).endsWith("prepare") ? Response.json(test.quote) : Response.json({ error: "Unavailable" }, { status: 503 }));
  await submitBridgeTransfer(test.input, test.effects);
  expect(test.effects.onError).not.toHaveBeenCalled();
  // The first live inbound receipt predates the normalized explorer account.
  saveActivities(loadStoredActivities().map(activity => ({ ...activity, midenAccountHex: undefined })));
  test.effects.activities.sync();
  const activity = loadStoredActivities()[0];
  const statusPayload = { ...nearStatus(test.quote, status), swapDetails: {
    originChainTxHashes: [{ hash: nearTxHash }], destinationChainTxHashes: status === "SUCCESS" ? [{ hash: nearDestinationHash }] : [],
    amountOut: "290000", refundedAmount: status === "REFUNDED" ? "2900000000000000" : "0", refundReason: null,
  } };
  fetcher.mockImplementation(async path => String(path).endsWith("status") ? Response.json(statusPayload) : Response.json({ error: "Unavailable" }, { status: 503 }));
  const signal = new AbortController().signal;
  const observation = (await observeActivity(activity, signal))!;
  expect(observation.warning).toBeUndefined();
  expect(rpc.receipt).not.toHaveBeenCalled();
  test.effects.activities.patch(activity.id, observation.patch);
  fetcher.mockResolvedValueOnce(Response.json(nearStatus(test.quote, "FAILED")));
  rpc.receipt.mockResolvedValue({ ...mined, transactionHash: nearTxHash, status: "reverted" });
  const late = await observeActivity(activity, signal);
  test.effects.activities.patch(activity.id, late!.patch);
  const saved = loadStoredActivities()[0];
  expect(saved.status).toBe(status === "SUCCESS" ? "complete" : "refunded");
  expect(await observeActivity(saved, signal, true)).toBeNull();
  expect(saved.failureLeg).toBeUndefined();
  if (status === "SUCCESS") {
    expect(saved).toMatchObject({ midenTxId: nearDestinationHash, destinationTxHash: nearDestinationHash });
    expect(activityDetailFor(saved).receipt.receivedAmount).toBe("0.0029");
    expect(activityDetailFor(saved).receipt.destinationLink).toMatchObject({ available: true, href: "https://explorer.cedar.miden.io/account/387149ae66116cf114eebd60bb7381" });
  } else {
    expect(saved.destinationTxHash).toBeUndefined();
    expect(activityDetailFor(saved)).toMatchObject({ receipt: { receivedAmount: "0", receivedLabel: "Miden delivery", refund: "0.0029 ETH" }, guidance: { title: "Refunded to your source wallet" } });
  }
});

it.each([
  ["pending", "PENDING_DEPOSIT"], ["confirmed", "PENDING_DEPOSIT"], ["reverted", "PENDING_DEPOSIT"],
  ["pending", "KNOWN_DEPOSIT_TX"], ["confirmed", "KNOWN_DEPOSIT_TX"], ["reverted", "KNOWN_DEPOSIT_TX"],
  ["cancelled", "KNOWN_DEPOSIT_TX"], ["repriced", "KNOWN_DEPOSIT_TX"],
] as const)("retains a %s EVM source outcome when NEAR reports %s", async (state, status) => {
  const test = setup();
  await submitBridgeTransfer(test.input, test.effects);
  expect(test.effects.onError).not.toHaveBeenCalled();
  const activity = loadStoredActivities()[0];
  const payload = nearStatus(test.quote, status);
  fetcher.mockImplementation(async () => Response.json({ ...payload, swapDetails: {
    ...payload.swapDetails, originChainTxHashes: status === "KNOWN_DEPOSIT_TX" ? [{ hash: nearTxHash }] : [],
  } }));
  if (state === "confirmed" || state === "reverted") rpc.receipt.mockResolvedValue({ ...mined, transactionHash: nearTxHash, status: state === "reverted" ? "reverted" : "success" });
  if (state === "cancelled" || state === "repriced") rpc.resolve.mockResolvedValue({ hash: nearDestinationHash, reason: state });
  if (state === "cancelled") rpc.receipt.mockRejectedValueOnce(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }))
    .mockResolvedValue({ ...mined, transactionHash: nearDestinationHash, status: "success" });
  const observed = await nearMonitor.observe(activity, new AbortController().signal);
  test.effects.activities.patch(activity.id, observed.patch);
  const saved = loadStoredActivities()[0];
  expect(saved.status).toBe(state === "reverted" || state === "cancelled" ? "failed" : "source_finality");
  expect(saved.near?.submission).toBe(state === "confirmed" ? "confirmed" : "accepted");
  expect(saved.sourceTxHash).toBe(state === "cancelled" || state === "repriced" ? nearDestinationHash : nearTxHash);
  expect(saved.destinationTxHash).toBeUndefined();
});

it.each([["reverted", "source"], ["success", "destination"]] as const)(
  "Recovers finalized EVM evidence after reloading a 1Click failure (%s)",
  async (status, failureLeg) => {
    const test = setup();
    await submitBridgeTransfer(test.input, test.effects);
    const [saved] = loadStoredActivities();
    fetcher.mockResolvedValue(Response.json(nearStatus(test.quote, "FAILED")));
    const signal = new AbortController().signal;
    const first = await observeActivity(saved, signal);
    expect(first).not.toBeNull();
    test.effects.activities.patch(saved.id, first!.patch);

    test.effects.activities = new ActivityStore(activityPersistence);
    await test.effects.activities.sync();
    const [reopened] = loadStoredActivities();
    expect(reopened.near).toMatchObject({ status: "FAILED", submission: "accepted" });
    expect(reopened.failureLeg).toBeUndefined();
    rpc.receipt.mockResolvedValue({ ...mined, transactionHash: nearTxHash, status });
    const final = await observeActivity(reopened, signal);
    expect(final, "a saved FAILED receipt with an unresolved EVM hash should still be observed").not.toBeNull();
    test.effects.activities.patch(saved.id, final!.patch);

    const [settled] = loadStoredActivities();
    expect(settled).toMatchObject({ failureLeg, near: { status: "FAILED", finalizedEvmTxHash: nearTxHash } });
    expect(await observeActivity(settled, signal)).toBeNull();
  },
);

it.each([["cancelled", "source", "accepted"], ["repriced", "destination", "confirmed"]] as const)(
  "classifies a finalized %s EVM deposit on the first 1Click failure", async (reason, failureLeg, submission) => {
    const test = setup();
    await submitBridgeTransfer(test.input, test.effects);
    const [activity] = loadStoredActivities();
    fetcher.mockResolvedValue(Response.json(nearStatus(test.quote, "FAILED")));
    rpc.resolve.mockResolvedValue({ hash: nearDestinationHash, reason });
    rpc.receipt.mockRejectedValueOnce(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }))
      .mockResolvedValue({ ...mined, transactionHash: nearDestinationHash, status: "success" });
    const signal = new AbortController().signal;
    const first = await observeActivity(activity, signal);
    test.effects.activities.patch(activity.id, first!.patch);

    const [settled] = loadStoredActivities();
    expect(settled).toMatchObject({ sourceTxHash: nearDestinationHash, sourceOriginalTxHash: nearTxHash, failureLeg,
      near: { status: "FAILED", submission, finalizedEvmTxHash: nearDestinationHash } });
    expect(await observeActivity(settled, signal)).toBeNull();
  },
);

it("merges finalized replacement evidence across tabs without regressing provider status or wallet hashes", async () => {
  const test = setup();
  await submitBridgeTransfer(test.input, test.effects);
  const [prepared] = loadStoredActivities();
  const signal = new AbortController().signal;
  const waiting = nearStatus(test.quote);
  fetcher.mockResolvedValueOnce(Response.json(waiting));
  test.effects.activities.patch(prepared.id, (await observeActivity(prepared, signal))!.patch);
  const [activity] = loadStoredActivities();
  const peer = new ActivityStore(activityPersistence);
  const slowPeer = new ActivityStore(activityPersistence);
  await peer.sync();
  await slowPeer.sync();
  const failed = nearStatus(test.quote, "FAILED");
  fetcher.mockResolvedValueOnce(Response.json(waiting));
  rpc.resolve.mockResolvedValueOnce({ hash: `0x${"de".repeat(32)}`, reason: "repriced" });
  const late = await observeActivity(activity, signal);
  fetcher.mockResolvedValueOnce(Response.json(failed));
  test.effects.activities.patch(activity.id, (await observeActivity(activity, signal))!.patch);

  fetcher.mockResolvedValueOnce(Response.json({ ...failed, updatedAt: new Date(Date.parse(failed.updatedAt) - 1_000).toISOString() }));
  rpc.resolve.mockResolvedValue({ hash: nearDestinationHash, reason: "repriced" });
  rpc.receipt.mockRejectedValueOnce(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }))
    .mockResolvedValue({ ...mined, transactionHash: nearDestinationHash, status: "success" });
  peer.patch(activity.id, (await observeActivity(peer.get(activity.id)!.activity, signal))!.patch);

  slowPeer.patch(activity.id, late!.patch);
  test.effects.activities.patch(activity.id, { sourceTxHash: nearTxHash,
    near: { ...activity.near!, statusUpdatedAt: undefined, notificationRetryAt: Date.now() + 30_000 } });
  const [settled] = loadStoredActivities();
  expect(settled).toMatchObject({ sourceTxHash: nearDestinationHash, sourceOriginalTxHash: nearTxHash, failureLeg: "destination",
    near: { status: "FAILED", statusUpdatedAt: failed.updatedAt, submission: "confirmed", finalizedEvmTxHash: nearDestinationHash } });
  expect(await observeActivity(settled, signal)).toBeNull();
});

const creditedHash = `0x${"ef".repeat(32)}`;
const conflictingHash = `0x${"12".repeat(32)}`;

it("links the quote-verified EVM deposit after a provisional fee bump", async () => {
  const test = setup();
  await submitBridgeTransfer(test.input, test.effects);
  const [walletReceipt] = loadStoredActivities();
  const signal = new AbortController().signal;
  const bumpedHash = nearDestinationHash;

  rpc.resolve.mockResolvedValueOnce({ hash: bumpedHash, reason: "repriced" });
  fetcher.mockResolvedValueOnce(Response.json(nearStatus(test.quote, "KNOWN_DEPOSIT_TX")));
  test.effects.activities.patch(walletReceipt.id, (await nearMonitor.observe(walletReceipt, signal)).patch);
  const [provisional] = loadStoredActivities();
  expect(provisional).toMatchObject({ sourceTxHash: bumpedHash, sourceOriginalTxHash: nearTxHash });

  const success = nearStatus(test.quote, "SUCCESS");
  fetcher.mockResolvedValueOnce(Response.json({ ...success, swapDetails: {
    ...success.swapDetails,
    originChainTxHashes: [{ hash: creditedHash }],
    destinationChainTxHashes: [{ hash: nearDestinationHash }],
  } }));
  test.effects.activities.patch(walletReceipt.id, (await nearMonitor.observe(provisional, signal)).patch);

  const [saved] = loadStoredActivities();
  expect(saved.status).toBe("complete");
  expect(saved.sourceOriginalTxHash).toBe(nearTxHash);
  expect(activityDetailFor(saved).receipt.sourceLink.href).toContain(creditedHash);
});

/** Save wallet hash A with provisional replacement B, then open a second tab on the same receipt. */
async function setupFeeBump(knownOrigins: string[] = []) {
  const test = setup();
  await submitBridgeTransfer(test.input, test.effects);
  const [{ id }] = loadStoredActivities();
  const signal = new AbortController().signal;
  const statusAt = Date.now();
  const observe = async (activity: Activity, status: NearStatus, origins: string[], seconds = 0) => {
    const payload = nearStatus(test.quote, status);
    fetcher.mockResolvedValueOnce(Response.json({ ...payload, updatedAt: new Date(statusAt + seconds * 1_000).toISOString(), swapDetails: {
      ...payload.swapDetails, originChainTxHashes: origins.map(hash => ({ hash })),
      destinationChainTxHashes: status === "SUCCESS" ? [{ hash: nearDestinationHash }] : [],
    } }));
    const observation = await observeActivity(activity, signal);
    expect(observation).not.toBeNull();
    return observation!.patch;
  };
  rpc.resolve.mockResolvedValueOnce({ hash: nearDestinationHash, reason: "repriced" });
  test.effects.activities.patch(id, await observe(loadStoredActivities()[0], "KNOWN_DEPOSIT_TX", knownOrigins));
  const [provisional] = loadStoredActivities();
  expect(provisional).toMatchObject({ sourceTxHash: nearDestinationHash, sourceOriginalTxHash: nearTxHash });
  expect(provisional.near?.creditedEvmSource).toBeUndefined();
  const peer = new ActivityStore(activityPersistence);
  await peer.sync();
  const reload = async () => {
    const reopened = new ActivityStore(activityPersistence);
    await reopened.sync();
    const { activity } = reopened.get(id)!;
    return { activity, href: activityDetailFor(activity).receipt.sourceLink.href };
  };
  return { id, provisional, tab: test.effects.activities, peer, observe, reload };
}

const nonceIdentity = (hash: string) => ({ hash: hash as Hex, from: nearReceiveInput.externalAddress as Hex,
  nonce: 7, input: "0x" as Hex, to: null, value: "0" });

/** The next source check finds a finalized transaction that used the parent's nonce. A repriced one reverted. */
function mockFinalizedNonce(reason: "cancelled" | "replaced" | "repriced", parent: string) {
  rpc.resolve.mockResolvedValueOnce({ hash: conflictingHash, reason, transaction: nonceIdentity(parent) });
  rpc.receipt.mockRejectedValueOnce(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }))
    .mockResolvedValueOnce({ ...mined, transactionHash: conflictingHash, status: reason === "repriced" ? "reverted" : "success" });
}

it.each([
  ["cancelled", "A", "credit first", nearTxHash], ["cancelled", "A", "failure first", nearTxHash],
  ["cancelled", "B", "credit first", nearDestinationHash], ["cancelled", "B", "failure first", nearDestinationHash],
  ["replaced", "A", "credit first", nearTxHash], ["replaced", "A", "failure first", nearTxHash],
  ["repriced", "A", "credit first", nearTxHash], ["repriced", "A", "failure first", nearTxHash],
] as const)("keeps a credited fee bump's finalized %s failure with parent %s across tabs (%s)", async (reason, _name, order, parent) => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  const credit = await observe(provisional, "PROCESSING", [nearDestinationHash], 2);
  mockFinalizedNonce(reason, parent);
  const failure = await observe(provisional, "FAILED", [], 1);
  expect(failure.sourceTransaction).toMatchObject({ hash: parent });
  tab.patch(id, order === "credit first" ? credit : failure);
  peer.patch(id, order === "credit first" ? failure : credit);
  const assertFinal = ({ activity, href }: Awaited<ReturnType<typeof reload>>) => {
    expect(href).toContain(conflictingHash);
    expect(activity).toMatchObject({ status: "failed", sourceOriginalTxHash: nearTxHash, failureLeg: "source",
      near: { status: "FAILED", submission: "accepted", statusUpdatedAt: credit.near!.statusUpdatedAt,
        originTxHashes: [nearDestinationHash], finalizedEvmTxHash: conflictingHash, finalizedEvmParentTxHash: parent,
        finalizedEvmSourceFailed: true, creditedEvmSource: credit.near!.creditedEvmSource } });
    expect(nearMonitor.canPoll(activity, false)).toBe(false);
  };
  assertFinal(await reload());
  // Replay both observations directly onto the stored receipt, then through the tab that saved first.
  for (const patch of [credit, failure]) {
    saveActivities([applyActivityPatch(loadStoredActivities()[0], patch)]);
    assertFinal(await reload());
    tab.patch(id, patch);
    assertFinal(await reload());
  }
});

it.each(["cancelled", "replaced", "repriced"] as const)("finds a credited fee bump's %s failure through the original nonce", async reason => {
  const { id, provisional, tab, observe, reload } = await setupFeeBump();
  tab.patch(id, { sourceTransaction: nonceIdentity(nearTxHash) });
  tab.patch(id, await observe(provisional, "PROCESSING", [nearDestinationHash], 2));
  const credited = (await reload()).activity;
  mockFinalizedNonce(reason, nearTxHash);
  const failure = await observe(credited, "FAILED", [], 3);
  expect(rpc.resolve).toHaveBeenLastCalledWith("ethereum", nearDestinationHash, expect.objectContaining({ hash: nearTxHash }), expect.anything());
  tab.patch(id, failure);
  const { activity, href } = await reload();
  expect(href).toContain(conflictingHash);
  expect(activity).toMatchObject({ failureLeg: "source", near: { status: "FAILED", submission: "accepted",
    statusUpdatedAt: failure.near!.statusUpdatedAt, finalizedEvmTxHash: conflictingHash, finalizedEvmParentTxHash: nearTxHash,
    creditedEvmSource: { hash: nearDestinationHash } } });
  expect(nearMonitor.canPoll(activity, false)).toBe(false);
});

it.each([
  ["original", "credit first"], ["original", "failure first"],
  ["replacement", "credit first"], ["replacement", "failure first"],
] as const)("attributes a direct revert of the %s to its credited nonce (%s)", async (which, order) => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  const finalizedHash = which === "original" ? nearTxHash : nearDestinationHash;
  const creditHash = which === "original" ? nearDestinationHash : nearTxHash;
  const credit = await observe(provisional, "PROCESSING", [creditHash], 2);
  rpc.receipt.mockResolvedValueOnce({ ...mined, transactionHash: finalizedHash, status: "reverted" });
  const failure = await observe({ ...provisional, sourceTxHash: finalizedHash }, "FAILED", [], 1);
  expect(failure.sourceTransaction).toBeUndefined();
  tab.patch(id, order === "credit first" ? credit : failure);
  peer.patch(id, order === "credit first" ? failure : credit);
  const { activity, href } = await reload();
  expect(href).toContain(finalizedHash);
  expect(activity).toMatchObject({ failureLeg: "source", near: { status: "FAILED", statusUpdatedAt: credit.near!.statusUpdatedAt,
    finalizedEvmTxHash: finalizedHash, finalizedEvmSourceFailed: true, creditedEvmSource: { hash: creditHash } } });
  expect(activity.near?.finalizedEvmParentTxHash).toBeUndefined();
  expect(nearMonitor.canPoll(activity, false)).toBe(false);
});

it("retains the verified bump identity when 1Click credits its original wallet hash", async () => {
  const { id, provisional, tab, observe, reload } = await setupFeeBump();
  tab.patch(id, { sourceTransaction: nonceIdentity(nearDestinationHash) });
  tab.patch(id, await observe(provisional, "PROCESSING", [nearTxHash], 2));
  const credited = (await reload()).activity;
  expect(credited).toMatchObject({ sourceTxHash: nearTxHash, near: { verifiedEvmReplacementTxHash: nearDestinationHash } });
  mockFinalizedNonce("cancelled", nearDestinationHash);
  tab.patch(id, await observe(credited, "FAILED", [], 3));
  expect(rpc.resolve).toHaveBeenLastCalledWith("ethereum", nearTxHash, expect.objectContaining({ hash: nearDestinationHash }), expect.anything());
  const { activity, href } = await reload();
  expect(href).toContain(conflictingHash);
  expect(activity).toMatchObject({ failureLeg: "source", near: { status: "FAILED",
    finalizedEvmTxHash: conflictingHash, creditedEvmSource: { hash: nearTxHash } } });
});

it.each([
  ["status first", "SUCCESS"], ["failure first", "SUCCESS"], ["status first", "FAILED"], ["failure first", "FAILED"],
] as const)("keeps polling newer uncredited processing after an older cancellation (%s, then %s)", async (order, outcome) => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  const processing = await observe(provisional, "PROCESSING", [nearDestinationHash, creditedHash], 2);
  mockFinalizedNonce("cancelled", nearTxHash);
  const failure = await observe(provisional, "FAILED", [], 1);
  tab.patch(id, order === "status first" ? processing : failure);
  const live = peer.patch(id, order === "status first" ? failure : processing)!;
  const { activity: pending } = await reload();
  // The open tab must agree with the receipt that a reload restores.
  for (const activity of [live, pending]) {
    expect(activity).toMatchObject({ status: "message_observed", near: { status: "PROCESSING", statusUpdatedAt: processing.near!.statusUpdatedAt } });
    expect(activity.failureLeg).toBeUndefined();
    expect(nearMonitor.canPoll(activity, false)).toBe(true);
  }
  tab.patch(id, await observe(pending, outcome, outcome === "SUCCESS" ? [nearDestinationHash] : [], 3));
  const { activity } = await reload();
  expect(activity.status).toBe(outcome === "SUCCESS" ? "complete" : "failed");
  expect(activity.failureLeg).toBe(outcome === "SUCCESS" ? undefined : "source");
});

it.each(["status first", "failure first"])("keeps newer uncredited processing over a cancellation without a status time (%s)", async order => {
  const { provisional, observe, reload } = await setupFeeBump();
  const processing = await observe(provisional, "PROCESSING", [nearDestinationHash, creditedHash], 2);
  mockFinalizedNonce("cancelled", nearTxHash);
  const observed = await observe(provisional, "FAILED", [], 1);
  const failure = { ...observed, near: { ...observed.near!, statusUpdatedAt: undefined } };
  const saved = { ...provisional, near: { ...provisional.near!, statusUpdatedAt: undefined } };
  saveActivities([applyActivityPatch(saved, order === "status first" ? processing : failure)]);
  saveActivities([applyActivityPatch(loadStoredActivities()[0], order === "status first" ? failure : processing)]);
  const { activity } = await reload();
  expect(activity.near?.status).toBe("PROCESSING");
  expect(activity.failureLeg).toBeUndefined();
});

it.each([["A", nearTxHash], ["B", nearDestinationHash]] as const)(
  "replays an uncredited cancellation with parent %s", async (_name, parent) => {
    const { id, provisional, tab, observe, reload } = await setupFeeBump();
    mockFinalizedNonce("cancelled", parent);
    tab.patch(id, await observe(provisional, "FAILED", [], 1));
    const { activity, href } = await reload();
    expect(href).toContain(conflictingHash);
    expect(activity).toMatchObject({ sourceOriginalTxHash: nearTxHash, failureLeg: "source", near: { status: "FAILED",
      finalizedEvmTxHash: conflictingHash, finalizedEvmParentTxHash: parent, finalizedEvmSourceFailed: true } });
    expect(nearMonitor.canPoll(activity, false)).toBe(false);
  },
);

it.each(["status first", "failure first"])("fails a newer detected deposit after its finalized cancellation (%s)", async order => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  const known = await observe(provisional, "KNOWN_DEPOSIT_TX", [], 2);
  mockFinalizedNonce("cancelled", nearTxHash);
  const failure = await observe(provisional, "FAILED", [], 1);
  tab.patch(id, order === "status first" ? known : failure);
  peer.patch(id, order === "status first" ? failure : known);
  const { activity, href } = await reload();
  expect(href).toContain(conflictingHash);
  expect(activity).toMatchObject({ status: "failed", failureLeg: "source",
    near: { status: "FAILED", statusUpdatedAt: failure.near!.statusUpdatedAt } });
  expect(nearMonitor.canPoll(activity, false)).toBe(false);
});

it.each([
  ["credit first", "success", "destination"], ["credit first", "reverted", "source"],
  ["failure first", "success", "destination"], ["failure first", "reverted", "source"],
] as const)("needs a direct receipt to fail a credited replacement (%s, %s)", async (order, receipt, failureLeg) => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  const credit = await observe(provisional, "PROCESSING", [conflictingHash], 2);
  mockFinalizedNonce("replaced", nearTxHash);
  const failure = await observe(provisional, "FAILED", [], 1);
  tab.patch(id, order === "credit first" ? credit : failure);
  peer.patch(id, order === "credit first" ? failure : credit);
  const credited = await reload();
  expect(credited.href).toContain(conflictingHash);
  expect(credited.activity.near?.status).toBe("PROCESSING");
  expect(credited.activity.near?.finalizedEvmTxHash).toBeUndefined();
  expect(credited.activity.failureLeg).toBeUndefined();
  rpc.receipt.mockResolvedValueOnce({ ...mined, transactionHash: conflictingHash, status: receipt });
  tab.patch(id, await observe(credited.activity, "FAILED", [], 3));
  const { activity, href } = await reload();
  expect(href).toContain(conflictingHash);
  expect(activity).toMatchObject({ failureLeg, near: { status: "FAILED", finalizedEvmTxHash: conflictingHash,
    finalizedEvmSourceFailed: receipt === "reverted", submission: receipt === "reverted" ? "accepted" : "confirmed" } });
  expect(nearMonitor.canPoll(activity, false)).toBe(false);
});

it.each([[[nearDestinationHash]], [[nearDestinationHash, creditedHash]]])("clears a carried revert when SUCCESS reports origins %j", async origins => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  tab.patch(id, await observe(provisional, "PROCESSING", [nearDestinationHash, creditedHash], 2));
  rpc.receipt.mockResolvedValueOnce({ ...mined, transactionHash: nearDestinationHash, status: "reverted" });
  peer.patch(id, await observe(provisional, "FAILED", [], 1));
  const { activity: pending } = await reload();
  expect(pending.near).toMatchObject({ status: "PROCESSING", finalizedEvmTxHash: nearDestinationHash, finalizedEvmSourceFailed: true });
  const success = await observe(pending, "SUCCESS", origins, 3);
  expect(success.near?.finalizedEvmSourceFailed).toBe(true);
  tab.patch(id, success);
  const { activity } = await reload();
  expect(activity).toMatchObject({ status: "complete", near: { status: "SUCCESS", submission: "confirmed" } });
  expect(activity.failureLeg).toBeUndefined();
  expect(activity.near?.finalizedEvmTxHash).toBeUndefined();
  expect(activity.near?.finalizedEvmSourceFailed).toBeUndefined();
});

it.each([
  ["SUCCESS", "PROCESSING"], ["SUCCESS", "FAILED"], ["REFUNDED", "PROCESSING"], ["REFUNDED", "FAILED"],
] as const)("keeps %s over a newer %s saved by another tab", async (status, newer) => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  const result = await observe(provisional, status, [], 2);
  tab.patch(id, await observe(provisional, newer, [], 3));
  peer.patch(id, result);
  const { activity } = await reload();
  expect(activity).toMatchObject({ status: status === "SUCCESS" ? "complete" : "refunded", near: { status } });
  expect(activity.failureLeg).toBeUndefined();
});

it("keeps a delivered receipt that still holds failed finality over newer processing", async () => {
  const { provisional, observe } = await setupFeeBump();
  const success = await observe(provisional, "SUCCESS", [], 2);
  const processing = await observe(provisional, "PROCESSING", [nearDestinationHash, creditedHash], 3);
  const delivered = applyActivityPatch(provisional, success);
  const merged = applyActivityPatch({ ...delivered, near: { ...delivered.near!,
    finalizedEvmTxHash: nearDestinationHash, finalizedEvmSourceFailed: true } }, processing);
  expect(merged).toMatchObject({ status: "complete", near: { status: "SUCCESS" } });
  expect(merged.near?.finalizedEvmTxHash).toBeUndefined();
});

it("does not link a separate credited payment's fee bump to the original nonce", async () => {
  const { id, provisional, tab, observe, reload } = await setupFeeBump();
  tab.patch(id, await observe(provisional, "PROCESSING", [creditedHash], 2));
  const credited = (await reload()).activity;
  expect(credited).toMatchObject({ sourceTxHash: creditedHash, sourceOriginalTxHash: nearTxHash });
  expect(credited.near?.verifiedEvmReplacementTxHash).toBeUndefined();
  rpc.resolve.mockResolvedValueOnce({ hash: conflictingHash, reason: "repriced", transaction: nonceIdentity(creditedHash) });
  const bump = await observe(credited, "FAILED", [], 3);
  expect(bump).toMatchObject({ sourceTxHash: conflictingHash, sourceOriginalTxHash: nearTxHash });
  expect(bump.near?.verifiedEvmReplacementTxHash).toBeUndefined();
  tab.patch(id, bump);
  const { activity, href } = await reload();
  expect(href).toContain(creditedHash);
  expect(activity.near?.verifiedEvmReplacementTxHash).toBeUndefined();
});

it("owns a credit from a tab that never saw the fee bump", async () => {
  const { id, provisional, tab, observe, reload } = await setupFeeBump();
  // This tab still shows the original wallet hash and has no verified link.
  const wallet: Activity = { ...provisional, sourceTxHash: nearTxHash, sourceOriginalTxHash: undefined,
    near: { ...provisional.near!, verifiedEvmReplacementTxHash: undefined } };
  const credit = await observe(wallet, "PROCESSING", [nearDestinationHash], 2);
  expect(credit.near?.verifiedEvmReplacementTxHash).toBeUndefined();
  mockFinalizedNonce("cancelled", nearTxHash);
  tab.patch(id, await observe(provisional, "FAILED", [], 1));
  expect((await reload()).activity.near?.verifiedEvmReplacementTxHash).toBe(nearDestinationHash);
  saveActivities([applyActivityPatch(loadStoredActivities()[0], credit)]);
  const { activity, href } = await reload();
  expect(href).toContain(conflictingHash);
  expect(activity).toMatchObject({ failureLeg: "source", near: { status: "FAILED", statusUpdatedAt: credit.near!.statusUpdatedAt,
    finalizedEvmTxHash: conflictingHash, creditedEvmSource: { hash: nearDestinationHash } } });
  expect(nearMonitor.canPoll(activity, false)).toBe(false);
});

it("replays a credited EVM deposit when the observing tab already shows its hash", async () => {
  const { id, provisional, tab, observe, reload } = await setupFeeBump();
  // The observing tab saw this hash before its credit; the durable receipt still has the fee bump.
  const observing = { ...provisional, sourceTxHash: creditedHash };
  const patch = await observe(observing, "SUCCESS", [creditedHash], 1);
  expect(patch.sourceTxHash).toBeUndefined();
  tab.patch(id, patch);
  const { activity, href } = await reload();
  expect(href).toContain(creditedHash);
  expect(activity).toMatchObject({ status: "complete", sourceOriginalTxHash: nearTxHash, txHash: shortAddress(creditedHash) });
});

it("replays an unsaved credit that carries the original wallet hash", async () => {
  const { id, provisional, tab, observe, reload } = await setupFeeBump();
  const patch = await observe(provisional, "PROCESSING", [creditedHash], 1);
  tab.patch(id, { ...patch, sourceOriginalTxHash: nearTxHash });
  const { activity, href } = await reload();
  expect(href).toContain(creditedHash);
  expect(activity.sourceOriginalTxHash).toBe(nearTxHash);
});

it("fills a settled receipt from an older credit without regressing its status", async () => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  const processing = await observe(provisional, "PROCESSING", [creditedHash], 1);
  tab.patch(id, await observe(provisional, "SUCCESS", [], 2));
  const settled = await reload();
  expect(settled.href).toContain(nearDestinationHash);
  peer.patch(id, processing);
  const { activity, href } = await reload();
  expect(href).toContain(creditedHash);
  expect(activity).toMatchObject({ status: "complete", sourceOriginalTxHash: nearTxHash,
    near: { status: "SUCCESS", statusUpdatedAt: settled.activity.near!.statusUpdatedAt,
      creditedEvmSource: { hash: creditedHash, statusUpdatedAt: processing.near!.statusUpdatedAt } } });
});

it.each([
  ["SUCCESS", []], ["SUCCESS", [creditedHash, conflictingHash]], ["PROCESSING", [creditedHash, conflictingHash]],
  ["REFUNDED", [creditedHash]], ["FAILED", [creditedHash]], ["KNOWN_DEPOSIT_TX", [creditedHash]],
] as const)("keeps the fee bump when %s reports origins %j", async (status, origins) => {
  const { id, provisional, tab, observe, reload } = await setupFeeBump([nearTxHash]);
  expect(provisional.near?.originTxHashes).toEqual([nearTxHash]);
  tab.patch(id, await observe(provisional, status, [...origins], 1));
  const { activity, href } = await reload();
  expect(activity.near?.status).toBe(status);
  expect(activity.near?.creditedEvmSource).toBeUndefined();
  expect(href).toContain(nearDestinationHash);
});

it("does not credit a deposit from a status for another quote", async () => {
  const { id, provisional, tab, reload } = await setupFeeBump();
  const other = { ...provisional.near!.quote, signature: "another-quote-signature" };
  fetcher.mockResolvedValueOnce(Response.json({ ...nearStatus(other, "SUCCESS"), swapDetails: {
    originChainTxHashes: [{ hash: creditedHash }], destinationChainTxHashes: [] } }));
  tab.patch(id, (await observeActivity(provisional, new AbortController().signal))!.patch);
  const { activity, href } = await reload();
  expect(activity.near?.creditedEvmSource).toBeUndefined();
  expect(href).toContain(nearDestinationHash);
});

it.each(["newer first", "older first"])("keeps the latest of two conflicting credits (%s)", async order => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  const older = await observe(provisional, "PROCESSING", [conflictingHash], 1);
  const newer = await observe(provisional, "PROCESSING", [creditedHash], 2);
  tab.patch(id, order === "newer first" ? newer : older);
  peer.patch(id, order === "newer first" ? older : newer);
  const { activity, href } = await reload();
  expect(href).toContain(creditedHash);
  expect(activity.sourceOriginalTxHash).toBe(nearTxHash);
});

it.each(["higher hash first", "lower hash first"])("converges equal-time credits across tabs (%s)", async order => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  const higher = await observe(provisional, "PROCESSING", [creditedHash], 1);
  const lower = await observe(provisional, "PROCESSING", [conflictingHash], 1);
  expect(higher.near?.statusUpdatedAt).toBe(lower.near?.statusUpdatedAt);
  tab.patch(id, order === "higher hash first" ? higher : lower);
  peer.patch(id, order === "higher hash first" ? lower : higher);
  const { activity, href } = await reload();
  expect(href).toContain(conflictingHash);
  expect(activity.sourceOriginalTxHash).toBe(nearTxHash);
});

it.each(["credit first", "finality first"])("prefers finalized chain evidence over a credit (%s)", async order => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  const credit = await observe(provisional, "PROCESSING", [creditedHash], 1);
  rpc.receipt.mockResolvedValue({ ...mined, transactionHash: nearDestinationHash, status: "success" });
  const finalized = await observe(provisional, "KNOWN_DEPOSIT_TX", [], 1);
  expect(finalized.near?.finalizedEvmTxHash).toBe(nearDestinationHash);
  tab.patch(id, order === "credit first" ? credit : finalized);
  // The second tab still holds the fee bump, so its replay drops the unchanged source fields.
  peer.patch(id, order === "credit first" ? finalized : credit);
  const { activity, href } = await reload();
  expect(href).toContain(nearDestinationHash);
  expect(activity).toMatchObject({ sourceOriginalTxHash: nearTxHash,
    near: { status: "PROCESSING", submission: "confirmed", finalizedEvmTxHash: nearDestinationHash } });
});

it("rejects a late fee bump that names the credited hash as its parent", async () => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  tab.patch(id, await observe(provisional, "PROCESSING", [creditedHash], 2));
  // Another tab was already looking for a replacement of the credited hash.
  const polling = { ...provisional, sourceTxHash: creditedHash };
  const transaction = { hash: creditedHash, from: nearReceiveInput.externalAddress, nonce: 7, input: "0x", to: null, value: "0" };
  rpc.resolve.mockResolvedValueOnce({ hash: conflictingHash, reason: "repriced", transaction });
  const late = await observe(polling, "KNOWN_DEPOSIT_TX", [], 1);
  expect(late).toMatchObject({ sourceTxHash: conflictingHash, sourceOriginalTxHash: nearTxHash, sourceTransaction: { hash: creditedHash } });
  tab.patch(id, late);
  peer.patch(id, late);
  const { activity, href } = await reload();
  expect(href).toContain(creditedHash);
  expect(activity.sourceOriginalTxHash).toBe(nearTxHash);
});

it.each(["credit first", "failure first"])("keeps a later quote credit over an unrelated finalized cancellation (%s)", async order => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  const credit = await observe(provisional, "PROCESSING", [creditedHash], 2);
  const transaction = { hash: nearDestinationHash, from: nearReceiveInput.externalAddress,
    nonce: 7, input: "0x", to: null, value: "0" };
  rpc.resolve.mockResolvedValueOnce({ hash: conflictingHash, reason: "cancelled", transaction });
  rpc.receipt.mockRejectedValueOnce(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }))
    .mockResolvedValueOnce({ ...mined, transactionHash: conflictingHash, status: "success" });
  const failure = await observe(provisional, "FAILED", [], 1);
  expect(failure).toMatchObject({ sourceTxHash: conflictingHash, failureLeg: "source",
    near: { finalizedEvmTxHash: conflictingHash, status: "FAILED" } });
  if (order === "credit first") {
    tab.patch(id, credit);
    peer.patch(id, failure);
  } else {
    // The failed observation was committed by another tab before this still-open tab saved its credit.
    saveActivities([{ ...provisional, ...failure, sourceTxHash: conflictingHash,
      near: { ...provisional.near!, ...failure.near! } }]);
    expect(loadStoredActivities()[0]).toMatchObject({ failureLeg: "source",
      near: { status: "FAILED", finalizedEvmTxHash: conflictingHash } });
    peer.patch(id, credit);
  }
  const { activity, href } = await reload();
  expect(href).toContain(creditedHash);
  expect(activity.near?.status).toBe("PROCESSING");
  expect(activity.failureLeg).toBeUndefined();
  expect(activity.near?.finalizedEvmSourceFailed).toBeUndefined();
  expect(activity.near?.finalizedEvmParentTxHash).toBeUndefined();
  expect(activity.sourceOriginalTxHash).toBe(nearTxHash);
  expect(nearMonitor.canPoll(activity, false)).toBe(true);
});

it("keeps a credited deposit as a destination failure after an unrelated EVM cancellation", async () => {
  const { id, provisional, tab, peer, observe, reload } = await setupFeeBump();
  const credit = await observe(provisional, "PROCESSING", [creditedHash], 2);
  const transaction = { hash: nearDestinationHash, from: nearReceiveInput.externalAddress,
    nonce: 7, input: "0x", to: null, value: "0" };
  rpc.resolve.mockResolvedValueOnce({ hash: conflictingHash, reason: "cancelled", transaction });
  rpc.receipt.mockRejectedValueOnce(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }))
    .mockResolvedValueOnce({ ...mined, transactionHash: conflictingHash, status: "success" });
  tab.patch(id, await observe(provisional, "FAILED", [], 1));
  const creditedFailure = await observe({ ...provisional, near: { ...provisional.near!, creditedEvmSource: credit.near!.creditedEvmSource } },
    "FAILED", [], 3);
  peer.patch(id, creditedFailure);
  const { activity, href } = await reload();
  expect(href).toContain(creditedHash);
  expect(activity.near?.status).toBe("FAILED");
  expect(activity.near?.finalizedEvmTxHash).toBeUndefined();
  expect(activity.near?.finalizedEvmSourceFailed).toBeUndefined();
  expect(activity.failureLeg).toBe("destination");
});

it("replays a later credit without a repeated source hash over an unrelated saved failure", async () => {
  const { provisional, observe, reload } = await setupFeeBump();
  const credit = await observe({ ...provisional, sourceTxHash: creditedHash }, "PROCESSING", [creditedHash], 2);
  expect(credit.sourceTxHash).toBeUndefined();
  const transaction = { hash: nearDestinationHash, from: nearReceiveInput.externalAddress,
    nonce: 7, input: "0x", to: null, value: "0" };
  rpc.resolve.mockResolvedValueOnce({ hash: conflictingHash, reason: "cancelled", transaction });
  rpc.receipt.mockRejectedValueOnce(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }))
    .mockResolvedValueOnce({ ...mined, transactionHash: conflictingHash, status: "success" });
  const failure = await observe(provisional, "FAILED", [], 1);
  saveActivities([{ ...provisional, ...failure, sourceTxHash: conflictingHash,
    near: { ...provisional.near!, ...failure.near! } }]);
  saveActivities([applyActivityPatch(loadStoredActivities()[0], credit)]);
  const { activity, href } = await reload();
  expect(href).toContain(creditedHash);
  expect(activity.sourceTxHash).toBe(creditedHash);
  expect(activity.near?.creditedEvmSource).toMatchObject({ hash: creditedHash });
  expect(activity.near?.finalizedEvmTxHash).toBeUndefined();
  expect(activity.failureLeg).toBeUndefined();
});

it("keeps a finalized failure of the credited EVM payment at the source", async () => {
  const { id, provisional, tab, observe, reload } = await setupFeeBump();
  tab.patch(id, await observe(provisional, "PROCESSING", [creditedHash], 2));
  const credited = (await reload()).activity;
  rpc.receipt.mockResolvedValueOnce({ ...mined, transactionHash: creditedHash, status: "reverted" });
  tab.patch(id, await observe(credited, "FAILED", [], 3));
  const { activity, href } = await reload();
  expect(href).toContain(creditedHash);
  expect(activity).toMatchObject({ failureLeg: "source", near: { status: "FAILED",
    finalizedEvmTxHash: creditedHash, finalizedEvmSourceFailed: true } });
  expect(activity.near?.submission).not.toBe("confirmed");
});

it("keeps a credited EVM replacement parent through ActivityStore replay", async () => {
  const { id, provisional, tab, observe, reload } = await setupFeeBump();
  tab.patch(id, await observe(provisional, "PROCESSING", [creditedHash], 2));
  const identity = { hash: creditedHash as Hex, from: nearReceiveInput.externalAddress as Hex, nonce: 7,
    input: "0x" as Hex, to: null, value: "0" };
  tab.patch(id, { sourceTransaction: identity });
  const credited = (await reload()).activity;
  rpc.resolve.mockResolvedValueOnce({ hash: conflictingHash, reason: "cancelled", transaction: identity });
  rpc.receipt.mockRejectedValueOnce(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }))
    .mockResolvedValueOnce({ ...mined, transactionHash: conflictingHash, status: "success" });
  tab.patch(id, await observe(credited, "FAILED", [], 3));
  expect(rpc.resolve).toHaveBeenLastCalledWith("ethereum", creditedHash, expect.objectContaining({ hash: creditedHash }), expect.anything());
  const { activity, href } = await reload();
  expect(href).toContain(conflictingHash);
  expect(activity).toMatchObject({ failureLeg: "source", near: { status: "FAILED",
    finalizedEvmTxHash: conflictingHash, finalizedEvmParentTxHash: creditedHash, finalizedEvmSourceFailed: true } });
});

it("keeps the original nonce proof for an uncredited EVM fee bump after reorg", async () => {
  const test = setup();
  const identity = { hash: nearTxHash, from: test.input.externalAddress, nonce: 7, input: "0x",
    to: test.quote.quote.depositAddress, value: test.quote.quote.amountIn };
  rpc.capture.mockResolvedValue(identity);
  await submitBridgeTransfer(test.input, test.effects);
  const [walletReceipt] = loadStoredActivities();
  rpc.resolve.mockResolvedValueOnce({ hash: nearDestinationHash, reason: "repriced", transaction: identity });
  fetcher.mockResolvedValueOnce(Response.json(nearStatus(test.quote, "KNOWN_DEPOSIT_TX")));
  test.effects.activities.patch(walletReceipt.id, (await nearMonitor.observe(walletReceipt, new AbortController().signal)).patch);
  const [bumped] = loadStoredActivities();
  expect(bumped).toMatchObject({ sourceTxHash: nearDestinationHash,
    near: { verifiedEvmReplacementTxHash: nearDestinationHash } });
  rpc.resolve.mockResolvedValueOnce({ hash: conflictingHash, reason: "cancelled", transaction: identity });
  rpc.receipt.mockRejectedValueOnce(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }))
    .mockResolvedValueOnce({ ...mined, transactionHash: conflictingHash, status: "success" });
  fetcher.mockResolvedValueOnce(Response.json(nearStatus(test.quote, "FAILED")));
  test.effects.activities.patch(walletReceipt.id, (await nearMonitor.observe(bumped, new AbortController().signal)).patch);
  expect(rpc.resolve).toHaveBeenLastCalledWith("ethereum", nearDestinationHash, expect.objectContaining({ hash: nearTxHash }), expect.anything());
  expect(loadStoredActivities()[0]).toMatchObject({ sourceTxHash: conflictingHash, sourceOriginalTxHash: nearTxHash,
    failureLeg: "source", near: { status: "FAILED", finalizedEvmTxHash: conflictingHash } });
});

it("does not reuse an older nonce identity for a separate credited EVM payment", async () => {
  const { id, provisional, tab, observe, reload } = await setupFeeBump();
  tab.patch(id, await observe(provisional, "PROCESSING", [creditedHash], 2));
  const identity = { hash: nearDestinationHash as Hex, from: nearReceiveInput.externalAddress as Hex,
    nonce: 7, input: "0x" as Hex, to: null, value: "0" };
  tab.patch(id, { sourceTransaction: identity });
  const credited = (await reload()).activity;
  expect(credited.sourceTransaction).toMatchObject({ hash: nearDestinationHash });
  expect(credited.near?.creditedEvmSource).toMatchObject({ hash: creditedHash });
  rpc.resolve.mockResolvedValueOnce({});
  const resolutionCount = rpc.resolve.mock.calls.length;
  tab.patch(id, await observe(credited, "FAILED", [], 3));
  expect(rpc.resolve.mock.calls).toHaveLength(resolutionCount + 1);
  expect(rpc.resolve).toHaveBeenLastCalledWith("ethereum", creditedHash, undefined, expect.anything());
  const { activity, href } = await reload();
  expect(href).toContain(creditedHash);
  expect(activity.near?.finalizedEvmTxHash).toBeUndefined();
});

it.each(["SUCCESS", "REFUNDED"] as const)("keeps verified %s after an unrelated finalized EVM failure was saved first", async status => {
  const { id, provisional, peer, observe, reload } = await setupFeeBump();
  const result = await observe(provisional, status, status === "SUCCESS" ? [creditedHash, conflictingHash] : [], 2);
  expect(result.near?.creditedEvmSource).toBeUndefined();
  const transaction = { hash: nearDestinationHash, from: nearReceiveInput.externalAddress,
    nonce: 7, input: "0x", to: null, value: "0" };
  rpc.resolve.mockResolvedValueOnce({ hash: conflictingHash, reason: "cancelled", transaction });
  rpc.receipt.mockRejectedValueOnce(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }))
    .mockResolvedValueOnce({ ...mined, transactionHash: conflictingHash, status: "success" });
  const failure = await observe(provisional, "FAILED", [], 1);
  saveActivities([{ ...provisional, ...failure, sourceTxHash: conflictingHash,
    near: { ...provisional.near!, ...failure.near! } }]);
  expect(loadStoredActivities()[0]).toMatchObject({ failureLeg: "source", near: { status: "FAILED" } });
  peer.patch(id, result);
  const { activity } = await reload();
  expect(activity.near?.status).toBe(status);
  expect(activity.status).toBe(status === "SUCCESS" ? "complete" : "refunded");
  expect(activity.failureLeg).toBeUndefined();
  expect(activity.near?.finalizedEvmTxHash).toBeUndefined();
  if (status === "SUCCESS") expect(activity.destinationTxHash).toBe(nearDestinationHash);
});

it("keeps a later real source failure after reopening an unrelated EVM cancellation", async () => {
  const { id, provisional, peer, observe, reload } = await setupFeeBump();
  const credit = await observe(provisional, "PROCESSING", [creditedHash], 2);
  const transaction = { hash: nearDestinationHash, from: nearReceiveInput.externalAddress,
    nonce: 7, input: "0x", to: null, value: "0" };
  rpc.resolve.mockResolvedValueOnce({ hash: conflictingHash, reason: "cancelled", transaction });
  rpc.receipt.mockRejectedValueOnce(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }))
    .mockResolvedValueOnce({ ...mined, transactionHash: conflictingHash, status: "success" });
  const unrelated = await observe(provisional, "FAILED", [], 1);
  saveActivities([{ ...provisional, ...unrelated, sourceTxHash: conflictingHash,
    near: { ...provisional.near!, ...unrelated.near! } }]);
  peer.patch(id, credit);
  const reopened = (await reload()).activity;
  expect(reopened).toMatchObject({ sourceTxHash: creditedHash, near: { status: "PROCESSING" } });
  expect(reopened.failureLeg).toBeUndefined();
  rpc.receipt.mockResolvedValueOnce({ ...mined, transactionHash: creditedHash, status: "reverted" });
  peer.patch(id, await observe(reopened, "FAILED", [], 3));
  const { activity, href } = await reload();
  expect(href).toContain(creditedHash);
  expect(activity).toMatchObject({ failureLeg: "source", near: { status: "FAILED",
    finalizedEvmTxHash: creditedHash, finalizedEvmSourceFailed: true } });
  expect(activity.near?.submission).not.toBe("confirmed");
});

it.each(["KNOWN_DEPOSIT_TX", "FAILED"] as const)("rechecks an older %s receipt saved as confirmed without chain evidence", async status => {
  const test = setup();
  await submitBridgeTransfer(test.input, test.effects);
  const [activity] = loadStoredActivities();
  saveActivities([{ ...activity, near: { ...activity.near!, status, submission: "confirmed" } }]);
  const [reopened] = loadStoredActivities();
  fetcher.mockImplementation(async () => Response.json(nearStatus(test.quote, status)));
  rpc.receipt.mockResolvedValue({ ...mined, transactionHash: nearTxHash, status: "reverted" });
  const observation = await observeActivity(reopened, new AbortController().signal);
  expect(observation?.patch.failureLeg).toBe("source");
  expect(reopened.near?.submission).toBe("accepted");
});

it("checks a deposit hash recovered from 1Click after the wallet response was lost", async () => {
  const test = setup();
  test.wallet.failSend = true;
  await submitBridgeTransfer(test.input, test.effects);
  const [receipt] = loadStoredActivities();
  expect(receipt.sourceTxHash).toBeUndefined();
  fetcher.mockResolvedValueOnce(Response.json({ ...nearStatus(test.quote, "KNOWN_DEPOSIT_TX"), swapDetails: {
    originChainTxHashes: [{ hash: nearTxHash }], destinationChainTxHashes: [],
  } }));
  rpc.receipt.mockResolvedValue({ ...mined, transactionHash: nearTxHash, status: "reverted" });
  const observed = await nearMonitor.observe(receipt, new AbortController().signal);
  expect(observed.patch).toMatchObject({ sourceTxHash: nearTxHash, failureLeg: "source", near: { status: "FAILED" } });
});

it("retains the broadcast nonce and finds a finalized cancellation while 1Click is unavailable", async () => {
  const test = setup();
  const identity = { hash: nearTxHash, from: test.input.externalAddress, nonce: 7, input: "0x",
    to: test.quote.quote.depositAddress, value: test.quote.quote.amountIn };
  rpc.capture.mockImplementation(async () => {
    expect(loadStoredActivities()[0].sourceTxHash).toBe(nearTxHash);
    return identity;
  });
  await submitBridgeTransfer(test.input, test.effects);
  const [reopened] = loadStoredActivities();
  expect(reopened.sourceTransaction).toEqual(identity);
  fetcher.mockResolvedValueOnce(Response.json({ error: "Unavailable" }, { status: 503 }));
  rpc.resolve.mockResolvedValue({ hash: nearDestinationHash, reason: "cancelled", transaction: identity });
  rpc.receipt.mockRejectedValueOnce(Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" }))
    .mockResolvedValue({ ...mined, transactionHash: nearDestinationHash, status: "success" });
  const result = await nearMonitor.observe(reopened, new AbortController().signal);
  expect(result.patch).toMatchObject({ sourceTxHash: nearDestinationHash, near: { status: "FAILED" }, failureLeg: "source" });
  expect(test.writes).toHaveLength(1);
});

it.each(["unfinalized", "orphaned"])("keeps tracking a failed deposit with a receipt from an %s block", async state => {
  const test = setup();
  await submitBridgeTransfer(test.input, test.effects);
  const [activity] = loadStoredActivities();
  fetcher.mockResolvedValueOnce(Response.json(nearStatus(test.quote, "FAILED")));
  rpc.receipt.mockResolvedValue({ ...mined, transactionHash: nearTxHash, status: "reverted" });
  if (state === "unfinalized") rpc.block.mockResolvedValue({ number: 0n, hash: nearBlockHash });
  else rpc.block.mockResolvedValueOnce({ number: 2n, hash: nearBlockHash }).mockResolvedValueOnce({ number: 1n, hash: nearDestinationHash });
  const signal = new AbortController().signal;
  test.effects.activities.patch(activity.id, (await observeActivity(activity, signal))!.patch);
  const [provisional] = loadStoredActivities();
  expect(provisional.near?.status).toBe("FAILED");
  expect(provisional.near?.finalizedEvmTxHash).toBeUndefined();
  expect(provisional.failureLeg).toBeUndefined();
  rpc.receipt.mockResolvedValue({ ...mined, blockHash: nearDestinationHash, transactionHash: nearTxHash, status: "success" });
  rpc.block.mockResolvedValue({ number: 1n, hash: nearDestinationHash });
  fetcher.mockResolvedValueOnce(Response.json({ error: "Unavailable" }, { status: 503 }));
  test.effects.activities.patch(activity.id, (await observeActivity(provisional, signal))!.patch);
  expect(loadStoredActivities()[0]).toMatchObject({ failureLeg: "destination",
    near: { status: "FAILED", submission: "confirmed", finalizedEvmTxHash: nearTxHash } });
});

it("stops before searching for replacements when the receipt view closes during the RPC read", async () => {
  const test = setup();
  await submitBridgeTransfer(test.input, test.effects);
  const controller = new AbortController();
  rpc.receipt.mockImplementation(async () => {
    controller.abort();
    throw Object.assign(new Error("Pending"), { name: "TransactionReceiptNotFoundError" });
  });
  await expect(nearMonitor.observe(loadStoredActivities()[0], controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(rpc.resolve).not.toHaveBeenCalled();
});
