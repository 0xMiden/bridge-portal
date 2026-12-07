import { afterEach, expect, it, vi } from "vitest";
import { base58 } from "@scure/base";
import { sha256 } from "@noble/hashes/sha256";
import { KeyPair, Signature, SignedTransaction, Transaction } from "near-api-js";
import { findBridgeRoute } from "../../core/routes";
import { ActivityStore, activityState, applyActivityPatch } from "../../activity";
import { activityPersistence, loadStoredActivities, saveActivities } from "../../../app/lib/bridge-persistence";
import { activityDetailFor } from "../../../app/lib/activity-detail-presentation";
import type { TransferSubmission } from "../../core/submission";
import { createActivity } from "../../../app/lib/bridge-presentation";
import type { NearWalletProvider } from "../../../wallets/near/wallet";
import { prepareNep141Deposit } from "./nep141-deposit";
import { nearMonitor } from "./tracking";
import { nearQuoteSchema } from "./schema";
import { nearRpc } from "../../near/rpc";
import fixtures from "../../../../test/fixtures/near-mainnet-usdc.json";

const quote = nearQuoteSchema.parse(fixtures.receive.prepared);
const sender = quote.quoteRequest.refundTo;
const route = findBridgeRoute("mainnet:near-near-usdc-to-miden-usdcx")!;
const hash = base58.encode(new Uint8Array(32).fill(42));
const contract = fixtures.receive.prepared.quoteRequest.originAsset.slice("nep141:".length);
const storageCost = "1250000000000000000000";
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function deposit(response: "intended" | "different transaction" | "different key" | "oversized response" |
  "oversized typed" | "oversized base64" | "oversized array" | "oversized buffer" |
  "base64" | "array" | "buffer" | "numeric", registered = true) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(quote.timestamp));
  const key = KeyPair.fromRandom("ed25519");
  const signed: Transaction[] = [];
  const broadcasts: SignedTransaction[] = [];
  const request = vi.fn(async ({ method, params }: { method: string; params: object }, chain: string) => {
    expect(chain).toBe("near:mainnet");
    if (method === "near_getAccounts") return [{ accountId: sender, publicKey: key.getPublicKey().toString() }];
    expect(method).toBe("near_signTransactions");
    const { transactions } = params as { transactions: { type: "Buffer"; data: number[] }[] };
    expect(transactions).toHaveLength(1);
    expect(transactions[0].type).toBe("Buffer");
    if (response === "oversized response") {
      const oversized = Object.fromEntries(Array.from({ length: 16_385 }, (_, i) => [String(i), 0]));
      Object.defineProperty(oversized, "0", { enumerable: true, get: () => { throw new Error("read oversized wallet data"); } });
      return [oversized];
    }
    if (response.startsWith("oversized ")) {
      const oversized = new Uint8Array(16_385);
      if (response === "oversized typed") return [oversized];
      if (response === "oversized base64") return [Buffer.from(oversized).toString("base64")];
      if (response === "oversized array") return [Array.from(oversized)];
      if (response === "oversized buffer") return [{ type: "Buffer", data: Array.from(oversized) }];
    }
    const tx = Transaction.decode(Uint8Array.from(transactions[0].data));
    signed.push(tx);
    if (response === "different transaction") tx.receiverId = "other-token.near";
    const signer = response === "different key" ? KeyPair.fromRandom("ed25519") : key;
    const signature = new Signature({ keyType: key.getPublicKey().keyType, data: signer.sign(sha256(tx.encode())).signature });
    const encoded = new SignedTransaction({ transaction: tx, signature }).encode();
    if (response === "base64") return [Buffer.from(encoded).toString("base64")];
    if (response === "array") return [Array.from(encoded)];
    if (response === "buffer") return [{ type: "Buffer", data: Array.from(encoded) }];
    if (response === "numeric") return [Object.fromEntries(Array.from(encoded, (value, i) => [String(i), value]))];
    return [encoded];
  });
  const namespaces: NonNullable<NearWalletProvider["session"]>["namespaces"] = {
    near: { accounts: [`near:mainnet:${sender}`], methods: ["near_getAccounts", "near_signTransactions"] },
  };
  const provider = { request, on: vi.fn(), removeListener: vi.fn(), session: {
    topic: "test", expiry: Math.ceil(Date.now() / 1000) + 1000, namespaces,
  } };
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    const { method, params } = JSON.parse(String(init.body));
    let result;
    if (method === "send_tx") {
      broadcasts.push(SignedTransaction.decode(Buffer.from(params.signed_tx_base64, "base64")));
      result = { final_execution_status: "INCLUDED" };
    } else if (params.request_type === "view_access_key") {
      result = { nonce: 7, permission: "FullAccess", block_hash: hash, block_height: 200_000_000 };
    } else {
      const views: Record<string, unknown> = { ft_balance_of: quote.quote.amountIn,
        storage_balance_of: registered ? { total: storageCost } : null, storage_balance_bounds: { min: storageCost } };
      result = { result: Array.from(Buffer.from(JSON.stringify(views[params.method_name]))) };
    }
    return Response.json({ result });
  });
  const accounts = { externalAddress: sender, midenAccount: quote.quoteRequest.recipient };
  const input: TransferSubmission = {
    ...accounts, amount: "20", routeId: route.id, insufficientBalance: false, sourceBalance: "20", midenAsset: null,
    midenWallet: { connected: true, address: accounts.midenAccount },
    externalWallet: { family: "near", address: sender, connected: true, assertAccount: vi.fn(), provider },
    quote: { kind: "near", authorization: quote, request: { ...accounts, routeId: route.id, amount: "20" },
      received: quote.quote.amountOutFormatted, validity: { kind: "time", expiresAt: Date.parse(quote.quoteRequest.deadline) } },
  };
  if (route.source.kind !== "nep141") throw new Error("Expected a NEAR token");
  return { payment: prepareNep141Deposit(input, route.source, quote), signed, broadcasts, namespaces };
}

it.each(["different transaction", "different key"] as const)("rejects a batch wallet response signing a %s before broadcast", async change => {
  const { payment, signed, broadcasts } = deposit(change);
  const sign = await payment.prepareSend();
  await expect(sign()).rejects.toThrow("signature does not match");
  expect(signed).toHaveLength(1);
  expect(broadcasts).toHaveLength(0);
});

it("requires a new review when the token adds a registration cost", async () => {
  const { payment, signed, broadcasts } = deposit("intended", false);
  await expect(payment.prepareSend()).rejects.toThrow("storage cost increased");
  expect(signed).toHaveLength(0);
  expect(broadcasts).toHaveLength(0);
});

it("checks the current WalletConnect grant when opening the signing prompt", async () => {
  const { payment, signed, namespaces } = deposit("intended");
  const sign = await payment.prepareSend();
  namespaces.near.methods = ["near_getAccounts"];
  await expect(sign()).rejects.toThrow("Enable transaction signing");
  expect(signed).toHaveLength(0);
});

it("uses split WalletConnect approvals only for the reviewed NEAR account", async () => {
  const { payment, signed, namespaces } = deposit("intended");
  namespaces["near:mainnet"] = { accounts: [`near:mainnet:${sender}`], methods: ["near_signTransactions"] };
  namespaces.near.methods = ["near_getAccounts"];

  const sign = await payment.prepareSend();
  await sign();
  expect(signed).toHaveLength(1);

  namespaces.near.accounts = ["near:mainnet:other.near"];
  await expect(sign()).rejects.toThrow("Enable transaction signing");
  expect(signed).toHaveLength(1);
});

it("funds a registered recipient with one transfer through a batch-only wallet", async () => {
  const { payment, broadcasts } = deposit("intended");
  const sign = await payment.prepareSend();
  const verified = await sign();
  await verified.broadcast();
  expect(broadcasts).toHaveLength(1);
  const tx = broadcasts[0].transaction;
  expect(tx.receiverId).toBe(contract);
  expect(tx.actions.map(action => action.functionCall?.methodName)).toEqual(["ft_transfer"]);
  expect(verified.hash).toBe(base58.encode(sha256(tx.encode())));
});

it.each(["base64", "array", "buffer", "numeric"] as const)(
  "verifies a signed transaction returned as %s bytes", async response => {
    const { payment, signed } = deposit(response);
    const sign = await payment.prepareSend();
    const verified = await sign();
    expect(verified.hash).toBe(base58.encode(sha256(signed[0].encode())));
  },
);

it.each(["oversized typed", "oversized base64", "oversized array", "oversized buffer", "oversized response"] as const)(
  "rejects %s wallet bytes before transaction decoding", async response => {
    const { payment, broadcasts } = deposit(response);
    const sign = await payment.prepareSend();
    await expect(sign()).rejects.toThrow("Invalid NEAR wallet response");
    expect(broadcasts).toHaveLength(0);
  },
);

it.each(["INCLUDED", "EXECUTED_OPTIMISTIC", "INCLUDED_FINAL", "EXECUTED", "FINAL"] as const)(
  "accepts the NEAR %s broadcast milestone", async milestone => {
    const result = { final_execution_status: milestone };
    vi.stubGlobal("fetch", async () => Response.json({ jsonrpc: "2.0", id: "bridge-portal", result }));
    await expect(nearRpc("send_tx", { signed_tx_base64: "unused", wait_until: "INCLUDED" })).resolves.toEqual(result);
  },
);

it.each([{}, { final_execution_status: "NONE" }, { final_execution_status: "UNKNOWN" },
  { final_execution_status: 4 }] as const)(
  "keeps an unconfirmed NEAR broadcast trackable for %j", async result => {
    vi.stubGlobal("fetch", async () => Response.json({ jsonrpc: "2.0", id: "bridge-portal", result }));
    await expect(nearRpc("send_tx", { signed_tx_base64: "unused", wait_until: "INCLUDED" }))
      .rejects.toThrow("NEAR mainnet could not confirm the request.");
  },
);

it("only records a final failure of the saved NEAR deposit while 1Click is unavailable", async () => {
  const activity = createActivity(route, "20", { sourceTxHash: hash,
    near: { quote, submission: "attempted", status: "PENDING_DEPOSIT", notification: "pending" } });
  let finality = "EXECUTED_OPTIMISTIC";
  let observedHash = hash;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/near/status") return Response.json({}, { status: 503 });
    expect(JSON.parse(String(init.body))).toMatchObject({ method: "tx", params: { tx_hash: hash, sender_account_id: sender } });
    return Response.json({ result: { final_execution_status: finality,
      transaction: { hash: observedHash, signer_id: sender, receiver_id: contract }, status: { Failure: { ActionError: {} } } } });
  });
  const observe = () => nearMonitor.observe(activity, new AbortController().signal);
  expect((await observe()).patch.failureLeg).toBeUndefined();
  finality = "FINAL";
  observedHash = base58.encode(new Uint8Array(32).fill(43));
  expect((await observe()).patch.failureLeg).toBeUndefined();
  observedHash = hash;
  expect((await observe()).patch).toMatchObject({ failureLeg: "source", near: { status: "FAILED" } });
});

it("keeps checking the saved NEAR source after 1Click reports FAILED", async () => {
  const activity = createActivity(route, "20", { sourceTxHash: hash,
    near: { quote, submission: "attempted", status: "PENDING_DEPOSIT", notification: "pending" } });
  let finality = "NONE";
  let observedHash = hash;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/near/status") return Response.json({
      correlationId: quote.correlationId, quoteResponse: quote, status: "FAILED", updatedAt: quote.timestamp,
      swapDetails: { originChainTxHashes: [], destinationChainTxHashes: [], amountOut: null },
    });
    return Response.json({ result: { final_execution_status: finality,
      transaction: { hash: observedHash, signer_id: sender, receiver_id: contract },
      status: { Failure: { ActionError: {} } } } });
  });
  const signal = new AbortController().signal;
  const first = await nearMonitor.observe(activity, signal);
  const pending = applyActivityPatch(activity, first.patch);
  expect(pending.near?.status).toBe("FAILED");
  expect(activityState(pending).phase).toBe("BROADCAST_UNCONFIRMED");
  expect(nearMonitor.canPoll(pending, false)).toBe(true);
  finality = "FINAL";
  observedHash = base58.encode(new Uint8Array(32).fill(43));
  expect((await nearMonitor.observe(pending, signal)).patch.failureLeg).toBeUndefined();
  observedHash = hash;
  const resolved = await nearMonitor.observe(pending, signal);
  expect(resolved.patch).toMatchObject({ failureLeg: "source",
    near: { sourceOutcome: { hash, status: "failed" } } });
  const final = applyActivityPatch(pending, resolved.patch);
  expect(nearMonitor.canPoll(final, false)).toBe(false);
  const stale = applyActivityPatch(final, { near: { ...final.near!, sourceOutcome: undefined } });
  expect(stale).toMatchObject({ failureLeg: "source", near: { sourceOutcome: { hash, status: "failed" } } });
});

it("checks final NEAR source failure when 1Click is unavailable after reporting FAILED", async () => {
  const activity = createActivity(route, "20", { sourceTxHash: hash,
    near: { quote, submission: "attempted", status: "FAILED", notification: "pending" } });
  vi.stubGlobal("fetch", async (url: string) => url === "/api/near/status"
    ? Response.json({}, { status: 503 }) : Response.json({ result: {
      final_execution_status: "FINAL", transaction: { hash, signer_id: sender, receiver_id: contract },
      status: { Failure: { ActionError: {} } },
    } }));
  const observed = await nearMonitor.observe(activity, new AbortController().signal);
  expect(observed.patch).toMatchObject({ failureLeg: "source",
    near: { sourceOutcome: { hash, status: "failed" } } });
});

it("keeps a finalized NEAR deposit complete when 1Click is unavailable after failure", async () => {
  const activity = createActivity(route, "20", { sourceTxHash: hash,
    near: { quote, submission: "attempted", status: "FAILED", notification: "pending" } });
  vi.stubGlobal("fetch", async (url: string) => url === "/api/near/status"
    ? Response.json({}, { status: 503 }) : Response.json({ result: {
      final_execution_status: "FINAL", transaction: { hash, signer_id: sender, receiver_id: contract },
      status: { SuccessValue: "" },
    } }));
  const observed = await nearMonitor.observe(activity, new AbortController().signal);
  const resolved = applyActivityPatch(activity, observed.patch);
  expect(resolved.near?.sourceOutcome).toMatchObject({ hash, status: "confirmed" });
  expect(resolved.failureLeg).toBe("destination");
  expect(nearMonitor.canPoll(resolved, true)).toBe(false);
  const progress = activityDetailFor(resolved).progress;
  expect(progress.kind).toBe("tracked");
  if (progress.kind !== "tracked") throw new Error("Expected tracked NEAR receipt");
  expect(progress.milestones[1].state).toBe("done");
  expect(progress.milestones[2].state).toBe("failed");
});

it.each(["outcome first", "failure first"])("keeps NEAR source success across %s tab replay", async order => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  } });
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, callback: () => Promise<void>) => callback() } });
  const activity = createActivity(route, "20", { sourceTxHash: hash,
    near: { quote, submission: "attempted", status: "PENDING_DEPOSIT", notification: "pending" } });
  saveActivities([activity]);
  const tab = new ActivityStore(activityPersistence);
  const peer = new ActivityStore(activityPersistence);
  await tab.sync(); await peer.sync();
  const confirmed = { near: { ...activity.near!, status: "PROCESSING" as const,
    statusUpdatedAt: quote.timestamp, sourceOutcome: { hash, status: "confirmed" as const } } };
  const failed = { near: { ...activity.near!, status: "FAILED" as const,
    statusUpdatedAt: new Date(Date.parse(quote.timestamp) + 1_000).toISOString() } };
  tab.patch(activity.id, order === "outcome first" ? confirmed : failed);
  await tab.sync();
  const merged = peer.patch(activity.id, order === "outcome first" ? failed : confirmed);
  expect(merged?.failureLeg).toBe("destination");
  await peer.sync();
  const [reloaded] = loadStoredActivities();
  expect(reloaded.near).toMatchObject({ status: "FAILED", sourceOutcome: { hash, status: "confirmed" } });
  expect(reloaded.failureLeg).toBe("destination");
  const progress = activityDetailFor(reloaded).progress;
  expect(progress.kind).toBe("tracked");
  if (progress.kind !== "tracked") throw new Error("Expected tracked NEAR receipt");
  expect(progress.milestones[1].state).toBe("done");
  expect(progress.milestones[2].state).toBe("failed");
});

it("attributes a 1Click failure to delivery after matching final NEAR source success", async () => {
  const activity = createActivity(route, "20", { sourceTxHash: hash,
    near: { quote, submission: "attempted", status: "PENDING_DEPOSIT", notification: "pending" } });
  vi.stubGlobal("fetch", async (url: string) => url === "/api/near/status" ? Response.json({
    correlationId: quote.correlationId, quoteResponse: quote, status: "FAILED", updatedAt: quote.timestamp,
    swapDetails: { originChainTxHashes: [], destinationChainTxHashes: [], amountOut: null },
  }) : Response.json({ result: { final_execution_status: "FINAL",
    transaction: { hash, signer_id: sender, receiver_id: contract }, status: { SuccessValue: "" } } }));
  const observed = await nearMonitor.observe(activity, new AbortController().signal);
  expect(observed.patch).toMatchObject({ failureLeg: "destination",
    near: { sourceOutcome: { hash, status: "confirmed" }, status: "FAILED" } });
});

it("keeps checking a saved NEAR deposit after 1Click starts processing", async () => {
  const activity = createActivity(route, "20", { sourceTxHash: hash,
    near: { quote, submission: "attempted", status: "PENDING_DEPOSIT", notification: "pending" } });
  let status: "PROCESSING" | "FAILED" = "PROCESSING";
  let finality = "EXECUTED_OPTIMISTIC";
  const sourceLookup = vi.fn();
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/near/status") return Response.json({
      correlationId: quote.correlationId, quoteResponse: quote, status, updatedAt: quote.timestamp,
      swapDetails: { originChainTxHashes: status === "PROCESSING" ? [{ hash }] : [],
        destinationChainTxHashes: [], amountOut: null },
    });
    sourceLookup();
    return Response.json({ result: { final_execution_status: finality,
      transaction: { hash, signer_id: sender, receiver_id: contract }, status: { SuccessValue: "" } } });
  });
  const signal = new AbortController().signal;
  const first = await nearMonitor.observe(activity, signal);
  const processing = applyActivityPatch(activity, first.patch);
  expect(processing.near).toMatchObject({ status: "PROCESSING", submission: "confirmed" });
  expect(processing.near?.sourceOutcome).toBeUndefined();
  expect(nearMonitor.canPoll(processing, false)).toBe(true);

  status = "FAILED";
  finality = "FINAL";
  const second = await nearMonitor.observe(processing, signal);
  expect(second.patch).toMatchObject({ failureLeg: "destination",
    near: { sourceOutcome: { hash, status: "confirmed" } } });
  const failed = applyActivityPatch(processing, second.patch);
  expect(nearMonitor.canPoll(failed, false)).toBe(false);
  expect(sourceLookup).toHaveBeenCalledTimes(2);
});

it("waits for matching final NEAR success before spending an attempted deposit notification", async () => {
  const activity = createActivity(route, "20", { sourceTxHash: hash,
    near: { quote, submission: "attempted", status: "PENDING_DEPOSIT", notification: "pending", notificationRetryAt: 0 } });
  let finality = "NONE";
  let observedHash = hash;
  let notifiedBody: unknown;
  const notify = vi.fn(async (body: unknown) => {
    notifiedBody = body;
    return Response.json({});
  });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/near/status") return Response.json({
      correlationId: quote.correlationId, quoteResponse: quote, status: "PENDING_DEPOSIT", updatedAt: quote.timestamp,
      swapDetails: { originChainTxHashes: [], destinationChainTxHashes: [], amountOut: null },
    });
    if (url === "/api/near/deposit/submit") return notify(JSON.parse(String(init.body)));
    expect(JSON.parse(String(init.body)).params.tx_hash).toBe(hash);
    return Response.json({ result: { final_execution_status: finality,
      transaction: { hash: observedHash, signer_id: sender, receiver_id: contract },
      status: { SuccessValue: "" } } });
  });
  const signal = new AbortController().signal;
  const first = await nearMonitor.observe(activity, signal);
  expect(notify).not.toHaveBeenCalled();
  const pending = applyActivityPatch(activity, first.patch);
  expect(pending.near).toMatchObject({ notification: "pending", notificationRetryAt: 0 });
  finality = "FINAL";
  observedHash = base58.encode(new Uint8Array(32).fill(43));
  expect((await nearMonitor.observe(pending, signal)).patch.near?.sourceOutcome).toBeUndefined();
  expect(notify).not.toHaveBeenCalled();
  observedHash = hash;
  const confirmed = await nearMonitor.observe(pending, signal);
  expect(confirmed.patch.near).toMatchObject({ submission: "confirmed", notification: "sent",
    sourceOutcome: { hash, status: "confirmed" } });
  expect(notify).toHaveBeenCalledOnce();
  expect(notifiedBody).toMatchObject({ txHash: hash });
  await nearMonitor.observe(applyActivityPatch(pending, confirmed.patch), signal);
  expect(notify).toHaveBeenCalledOnce();
});

it("never notifies 1Click for a matching final NEAR source failure", async () => {
  const activity = createActivity(route, "20", { sourceTxHash: hash,
    near: { quote, submission: "attempted", status: "PENDING_DEPOSIT", notification: "pending", notificationRetryAt: 0 } });
  const notify = vi.fn(async () => Response.json({}));
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/near/status") return Response.json({
      correlationId: quote.correlationId, quoteResponse: quote, status: "PENDING_DEPOSIT", updatedAt: quote.timestamp,
      swapDetails: { originChainTxHashes: [], destinationChainTxHashes: [], amountOut: null },
    });
    if (url === "/api/near/deposit/submit") return notify();
    return Response.json({ result: { final_execution_status: "FINAL",
      transaction: { hash, signer_id: sender, receiver_id: contract },
      status: { Failure: { ActionError: {} } } } });
  });
  const observed = await nearMonitor.observe(activity, new AbortController().signal);
  expect(observed.patch.failureLeg).toBe("source");
  expect(notify).not.toHaveBeenCalled();
});
