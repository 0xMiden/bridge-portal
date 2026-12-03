import { afterEach, expect, it, vi } from "vitest";
import { base58 } from "@scure/base";
import { sha256 } from "@noble/hashes/sha256";
import { KeyPair, Signature, SignedTransaction, Transaction } from "near-api-js";
import { submitBridgeTransfer, type TransferSubmission } from "../../../app/lib/bridge-submission";
import { activityPersistence, loadStoredActivities } from "../../../app/lib/bridge-persistence";
import { ActivityStore } from "../../activity";
import { findBridgeRoute } from "../../core/routes";
import { nearQuoteResult } from "./quote";
import type { NearQuoteResponse } from "./schema";
import fixtures from "../../../../test/fixtures/near-mainnet-usdc.json";

vi.mock("@miden-sdk/miden-sdk", async () => (await import("../../../../test/miden-sdk")).browserMidenSdk());
vi.mock("@miden-sdk/miden-wallet-adapter-base", () => import("@miden-sdk/miden-wallet-adapter-base/dist/transaction.js"));
vi.mock("@defuse-protocol/one-click-sdk-typescript", async importOriginal => {
  const actual = await importOriginal<typeof import("@defuse-protocol/one-click-sdk-typescript")>();
  return { ...actual, verifyQuoteSignature: vi.fn(() => true) };
});

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("waits for the saved NEAR hash to finalize before signing another quote from the same account", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  } });
  vi.stubGlobal("navigator", { locks: { request: async (_name: string, callback: () => Promise<unknown>) => callback() } });
  const key = KeyPair.fromRandom("ed25519");
  const signed: Transaction[] = [];
  const route = findBridgeRoute("mainnet:near-near-usdc-to-miden-usdcx")!;
  const first = structuredClone(fixtures.receive.prepared) as NearQuoteResponse;
  const expires = new Date(Date.now() + 5 * 60_000).toISOString();
  first.timestamp = new Date().toISOString();
  first.quoteRequest.deadline = expires;
  first.quote.deadline = expires;
  first.quote.timeWhenInactive = expires;
  const second = structuredClone(first);
  second.correlationId = "second-quote";
  second.quote.depositAddress = "a511c1f15fc6ad0a0845de22a59b8a331dd4e08f5dcaaa46ac7f7aaba3c2ca95";
  const sender = first.quoteRequest.refundTo;
  const receiver = first.quoteRequest.recipient;
  const tokenContract = first.quoteRequest.originAsset.slice("nep141:".length);
  const provider = { request: vi.fn(async ({ method, params }: { method: string; params: object }) => {
    if (method === "near_getAccounts") return [{ accountId: sender, publicKey: key.getPublicKey().toString() }];
    if (method !== "near_signTransactions") throw new Error(`unexpected wallet method ${method}`);
    const tx = Transaction.decode(Uint8Array.from((params as { transactions: { data: number[] }[] }).transactions[0].data));
    signed.push(tx);
    const signature = new Signature({ keyType: key.getPublicKey().keyType, data: key.sign(sha256(tx.encode())).signature });
    return [new SignedTransaction({ transaction: tx, signature }).encode()];
  }), on: vi.fn(), removeListener: vi.fn(), session: {
    topic: "test", expiry: Math.ceil(Date.now() / 1000) + 1000,
    namespaces: { near: { accounts: [`near:mainnet:${sender}`], methods: ["near_getAccounts", "near_signTransactions"] } },
  } };
  let final = false;
  let accessKeyNonce = 7;
  let broadcasts = 0;
  const firstHash = () => base58.encode(sha256(signed[0].encode()));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (String(url).startsWith("/api/near/")) return Response.json({});
    const { method, params } = JSON.parse(String(init.body));
    if (method === "send_tx") {
      broadcasts++;
      if (broadcasts === 1) throw new Error("broadcast reply lost");
      return Response.json({ result: { final_execution_status: "INCLUDED" } });
    }
    if (method === "tx") {
      expect(params).toMatchObject({ tx_hash: firstHash(), sender_account_id: sender });
      return final
        ? Response.json({ result: { final_execution_status: "FINAL",
          transaction: { hash: firstHash(), signer_id: sender, receiver_id: tokenContract },
          status: { SuccessValue: "" } } })
        : Response.json({ error: { name: "UNKNOWN_TRANSACTION" } });
    }
    if (params.request_type === "view_access_key") return Response.json({ result: {
      nonce: accessKeyNonce, permission: "FullAccess", block_hash: base58.encode(new Uint8Array(32).fill(42)),
    } });
    if (params.request_type === "call_function") {
      const answer = params.method_name === "ft_balance_of" ? first.quote.amountIn : { total: "1250000000000000000000" };
      return Response.json({ result: { result: Array.from(Buffer.from(JSON.stringify(answer))) } });
    }
    throw new Error(`unexpected RPC method ${method}`);
  }));
  const makeInput = (quote: NearQuoteResponse): TransferSubmission => {
    const result = nearQuoteResult(quote, route.id);
    if (result.kind !== "near") throw new Error("Expected a NEAR quote");
    return {
      environment: "mainnet", routeId: route.id, amount: "20", midenAccount: receiver, externalAddress: sender,
      insufficientBalance: false, sourceBalance: "20", midenAsset: null,
      midenWallet: { connected: true, address: receiver, assertAccount: vi.fn() },
      externalWallet: { family: "near", connected: true, address: sender, assertAccount: vi.fn(), provider },
      quote: { ...result, storageDeposit: "0", request: {
        routeId: route.id, recovery: route.recovery, amount: "20", midenAccount: receiver, externalAddress: sender,
      } },
    };
  };
  const effects = { openExternalWallet: vi.fn(), verifyBalanceCap: vi.fn().mockResolvedValue(undefined),
    onError: vi.fn(), onSubmittingChange: vi.fn(), onPhaseChange: vi.fn(),
    activities: new ActivityStore(activityPersistence), navigate: vi.fn() };
  effects.activities.sync();
  await submitBridgeTransfer(makeInput(first), effects);
  expect(loadStoredActivities()).toMatchObject([{ sourceTxHash: firstHash(), near: { submission: "attempted" } }]);
  effects.activities = new ActivityStore(activityPersistence);
  effects.activities.sync();
  await submitBridgeTransfer(makeInput(second), effects);
  expect(signed).toHaveLength(1);
  expect(broadcasts).toBe(1);
  expect(loadStoredActivities()).toHaveLength(1);
  expect(effects.onError).toHaveBeenLastCalledWith(expect.stringContaining("NEAR transfer from this account is still pending"));

  final = true;
  accessKeyNonce = 8;
  effects.onError.mockClear();
  await submitBridgeTransfer(makeInput(second), effects);
  expect(effects.onError).not.toHaveBeenCalled();
  expect(signed.map(tx => tx.nonce)).toEqual([8n, 9n]);
  expect(broadcasts).toBe(2);
});
