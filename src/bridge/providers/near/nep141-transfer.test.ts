import { afterEach, expect, it, vi } from "vitest";
import { base58 } from "@scure/base";
import { sha256 } from "@noble/hashes/sha256";
import { KeyPair, Signature, SignedTransaction, Transaction } from "near-api-js";
import { submitBridgeTransfer, type TransferSubmission } from "../../../app/lib/bridge-submission";
import { activityPersistence, loadStoredActivities, saveActivities } from "../../../app/lib/bridge-persistence";
import { createActivity } from "../../../app/lib/bridge-presentation";
import { ActivityStore } from "../../activity";
import { findBridgeRoute } from "../../core/routes";
import { nearQuoteResult } from "./quote";
import { nearQuoteSchema, type NearQuoteResponse } from "./schema";
import fixtures from "../../../../test/fixtures/near-mainnet-usdc.json";

vi.mock("@miden-sdk/miden-sdk", async () => (await import("../../../../test/miden-sdk")).browserMidenSdk());
vi.mock("@miden-sdk/miden-wallet-adapter-base", () => import("@miden-sdk/miden-wallet-adapter-base/dist/transaction.js"));
vi.mock("@defuse-protocol/one-click-sdk-typescript", async importOriginal => {
  const actual = await importOriginal<typeof import("@defuse-protocol/one-click-sdk-typescript")>();
  return { ...actual, verifyQuoteSignature: vi.fn(() => true) };
});

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const regularRpc = "https://rpc.mainnet.fastnear.com";
const archivalRpc = "https://archival-rpc.mainnet.fastnear.com";
const referenceHeight = 200_000_000;
const validityPeriod = 86_400;

function setup() {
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
  const chain = { finalAt: "", archiveAvailable: true, finalHeight: referenceHeight, blockHeight: referenceHeight,
    accessKeyNonce: 7, broadcasts: 0 };
  const firstHash = () => base58.encode(sha256(signed[0].encode()));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (String(url).startsWith("/api/near/")) return Response.json({});
    const { id, method, params } = JSON.parse(String(init.body));
    if (method === "send_tx") {
      expect(url).toBe(regularRpc);
      chain.broadcasts++;
      if (chain.broadcasts === 1) throw new Error("broadcast reply lost");
      return Response.json({ result: { final_execution_status: "INCLUDED" } });
    }
    if (method === "tx") {
      expect(params).toMatchObject({ tx_hash: firstHash(), sender_account_id: sender });
      if (url === archivalRpc && !chain.archiveAvailable) return Response.json({}, { status: 503 });
      return url === chain.finalAt
        ? Response.json({ result: { final_execution_status: "FINAL",
          transaction: { hash: firstHash(), signer_id: sender, receiver_id: tokenContract },
          status: { SuccessValue: "" } } })
        : Response.json({ jsonrpc: "2.0", id, error: {
          name: "HANDLER_ERROR", cause: { name: "UNKNOWN_TRANSACTION", info: { requested_transaction_hash: firstHash() } },
        } });
    }
    if (method === "EXPERIMENTAL_protocol_config") {
      return Response.json({ result: { transaction_validity_period: validityPeriod } });
    }
    if (params.request_type === "view_access_key") {
      expect(params).toMatchObject({ account_id: sender, public_key: key.getPublicKey().toString() });
      return Response.json({ result: {
        nonce: chain.accessKeyNonce, permission: "FullAccess",
        block_height: params.finality === "final" ? chain.finalHeight : chain.blockHeight,
        block_hash: base58.encode(new Uint8Array(32).fill(42)),
      } });
    }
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
  return {
    chain, effects, firstHash, signed,
    submit: (quote = first) => submitBridgeTransfer(makeInput(quote), effects),
    second,
    reload: () => { effects.activities = new ActivityStore(activityPersistence); effects.onError.mockClear(); },
  };
}

it.each([regularRpc, archivalRpc])("saves finality from %s before allowing another deposit", async finalAt => {
  const test = setup();
  await test.submit();
  const [saved] = loadStoredActivities();
  const { quote, submission, status, notification } = saved.near!;
  // An older portal saved the hash without the signing metadata.
  saveActivities([{ ...saved, near: { quote, submission, status, notification } }]);
  test.reload();
  await test.submit(test.second);
  expect(test.signed).toHaveLength(1);
  expect(test.chain.broadcasts).toBe(1);
  expect(loadStoredActivities()).toHaveLength(1);
  expect(test.effects.onError).toHaveBeenLastCalledWith(expect.stringContaining("NEAR transfer from this account is still pending"));

  test.chain.finalAt = finalAt;
  test.chain.accessKeyNonce = 8;
  test.reload();
  await test.submit(test.second);
  expect(test.effects.onError).not.toHaveBeenCalled();
  expect(test.signed.map(tx => tx.nonce)).toEqual([8n, 9n]);
  expect(test.chain.broadcasts).toBe(2);
  expect(loadStoredActivities().find(activity => activity.id === saved.id)).toMatchObject({
    sourceTxHash: test.firstHash(), near: { sourceOutcome: { hash: test.firstHash(), status: "confirmed" } },
  });
});

it("releases an expired attempt after the finalized chain passes the signed block's validity window", async () => {
  const test = setup();
  await test.submit();
  const [saved] = loadStoredActivities();
  expect(saved).toMatchObject({ sourceTxHash: test.firstHash(), near: { submission: "attempted" } });

  test.chain.finalHeight = referenceHeight + validityPeriod;
  test.chain.blockHeight = test.chain.finalHeight + 1;
  test.reload();
  await test.submit(test.second);
  expect(test.effects.onError).toHaveBeenLastCalledWith(expect.stringContaining("NEAR transfer from this account is still pending"));
  expect(test.signed).toHaveLength(1);

  test.chain.finalHeight++;
  test.reload();
  await test.submit(test.second);
  expect(test.effects.onError).not.toHaveBeenCalled();
  expect(test.signed.map(tx => tx.nonce)).toEqual([8n, 8n]);
  expect(test.chain.broadcasts).toBe(2);
  expect(loadStoredActivities().find(activity => activity.id === saved.id)).toMatchObject({
    sourceTxHash: test.firstHash(), near: { submission: "not_sent", sourceOutcome: { hash: test.firstHash(), status: "expired" } },
  });
});

it.each(["nonce was consumed", "archive is unavailable"] as const)("keeps an expired attempt guarded when the %s", async reason => {
  const test = setup();
  await test.submit();
  test.chain.finalHeight = referenceHeight + validityPeriod + 1;
  test.chain.blockHeight = test.chain.finalHeight;
  if (reason === "nonce was consumed") test.chain.accessKeyNonce = 8;
  else test.chain.archiveAvailable = false;
  test.reload();

  await test.submit(test.second);

  expect(test.effects.onError).toHaveBeenLastCalledWith(expect.stringContaining("NEAR transfer from this account is still pending"));
  expect(test.signed).toHaveLength(1);
  expect(loadStoredActivities()).toMatchObject([{ sourceTxHash: test.firstHash(), near: { submission: "attempted" } }]);
});

it.each([
  ["Miden withdrawal", true],
  ["different NEAR account", true],
  ["same NEAR account", false],
  ["ambiguous funding account", false],
] as const)("checks an unreadable %s before signing a new NEAR deposit", async (funding, canSign) => {
  const test = setup();
  const withdrawal = funding === "Miden withdrawal";
  const route = findBridgeRoute(withdrawal ? "mainnet:near-miden-usdcx-to-near-usdc" : "mainnet:near-near-usdc-to-miden-usdcx")!;
  const quote = nearQuoteSchema.parse((withdrawal ? fixtures.send : fixtures.receive).prepared);
  if (funding === "different NEAR account") quote.quoteRequest.refundTo = "other.near";
  const receipt = createActivity(route, "20", {
    id: `act-near-${base58.encode(new Uint8Array(32).fill(19))}`,
    near: { quote, submission: "attempted", status: "PENDING_DEPOSIT", notification: "pending" },
  });
  const unreadable = { ...receipt, summary: null, near: { ...receipt.near,
    quote: withdrawal || funding === "ambiguous funding account" ? undefined : quote,
  } };
  saveActivities([], [unreadable]);

  await test.submit();

  expect(test.signed).toHaveLength(canSign ? 1 : 0);
  expect(test.chain.broadcasts).toBe(canSign ? 1 : 0);
  if (!canSign) expect(test.effects.onError).toHaveBeenLastCalledWith(expect.stringMatching(/receipts? could not be checked/));
});
