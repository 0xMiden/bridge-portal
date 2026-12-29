import type { MidenTransaction } from "@miden-sdk/miden-wallet-adapter-base";
import { formatUnits, parseUnits } from "viem";
import { afterEach, expect, it, vi } from "vitest";
import type { Activity } from "../../bridge/core/models";
import { findBridgeRoute } from "../../bridge/core/routes";
import type { WithdrawalQuote } from "../../bridge/providers/xreserve/withdrawal-quote";
import { submitBridgeTransfer, type TransferSubmission } from "./bridge-submission";

// Keep the real provider, quote client, proof checks, browser WASM and adapter serialization.
const proof = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("@miden-sdk/miden-wallet-adapter-base", () => import("@miden-sdk/miden-wallet-adapter-base/dist/transaction.js"));
vi.mock("@miden-sdk/miden-sdk", async () => {
  const sdk = await (await import("../../../test/miden-sdk")).browserMidenSdk();
  return { ...sdk, RpcClient: class {
    async getAccountProof() {
      await proof();
      return {
        getStorageSlotValue: () => ({ toU64s: () => [1_000_000n], free() {} }),
        getStorageMapEntries: () => [{
          key: () => sdk.NoteScript.burn().root(),
          value: () => ({ toU64s: () => [1n], free() {} }), free() {},
        }],
        free() {},
      };
    }
    free() {}
  } };
});

const sepolia = "xreserve-usdc-to-sepolia";
const ethereum = "mainnet:xreserve:ethereum:send";
const recipient = "0x1122334455667788990011223344556677889900";
const txHash = `0x${"cd".repeat(32)}`;
const now = 1_800_000_000_000;

afterEach(() => {
  proof.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(routeId = sepolia, amount = "3") {
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const route = findBridgeRoute(routeId)!;
  const { recovery } = route;
  const { environment } = recovery;
  const sender = environment === "mainnet"
    ? "mm1aqu8zjdwvcgkeug5a67kpwmnsyv2qgp7_qr7qqq9wr6w"
    : "mtst1aqu8zjdwvcgkeug5a67kpwmnsymvmkg0_qr7qqq9wr6w";
  if (route.destination.kind !== "erc20") throw new Error("Missing Circle destination");
  const fee = routeId === sepolia ? 2_563_500n : 16_400n;
  const received = parseUnits(amount, 6) - fee;
  const reviewed: WithdrawalQuote = {
    recovery, network: route.destination.network, amount, sender, recipient,
    fee: fee.toString(), received: received.toString(), expiresAt: now + 30_000,
  };
  const fresh = { ...reviewed, expiresAt: now + 60_000 };
  const refresh = vi.fn<typeof fetch>(async () => Response.json(fresh));
  vi.stubGlobal("fetch", refresh);
  const requestTransaction = vi.fn<(transaction: MidenTransaction) => Promise<string>>().mockResolvedValue("burn-id");
  const waitForTransaction = vi.fn().mockResolvedValue({ txHash, outputNotes: [] });
  const accounts = { midenAccount: sender, externalAddress: recipient };
  const confirmation = new AbortController();
  const accountsRead = vi.fn(async () => [recipient] as string[]);
  const input: TransferSubmission = {
    reviewSignal: confirmation.signal,
    ...accounts, environment, routeId, amount,
    insufficientBalance: false, sourceBalance: "10 USDCx",
    midenAsset: { faucetId: recovery.derived.usdcxFaucetId, decimals: 6, amountRaw: 10_000_000n, symbol: "USDCx" },
    externalWallet: { family: "evm", connected: true, address: recipient,
      provider: { request: async <T>({ method }: { method: string }) => {
        if (method !== "eth_accounts") throw new Error("Unexpected wallet read");
        return await accountsRead() as T;
      } },
    },
    midenWallet: { connected: true, address: sender, requestTransaction, waitForTransaction },
    quote: {
      kind: "withdrawal", received: formatUnits(received, 6), fee: formatUnits(fee, 6),
      validity: { kind: "time", expiresAt: reviewed.expiresAt }, authorization: reviewed,
      request: { ...accounts, recovery, routeId, amount },
    },
  };
  const effects = {
    openExternalWallet: vi.fn(), onSubmittingChange: vi.fn(), onPhaseChange: vi.fn(),
    onError: vi.fn(), navigate: vi.fn(), showUnsavedReceipt: vi.fn(),
    activities: { record: vi.fn(async (activity: Activity) => ({ activity })), patch: vi.fn() },
  };
  const submit = () => submitBridgeTransfer(input, effects);
  function expectBlocked(message: RegExp) {
    expect(effects.onError).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(message));
    expect(requestTransaction).not.toHaveBeenCalled();
    expect(waitForTransaction).not.toHaveBeenCalled();
    expect(effects.activities.record).not.toHaveBeenCalled();
    expect(effects.navigate).not.toHaveBeenCalled();
  }
  return { input, confirmation, accountsRead, submit, effects, expectBlocked, requestTransaction, waitForTransaction, reviewed, fresh, refresh, clock };
}

it("blocks a matching 2.999999 Sepolia review before refreshing, proving or requesting approval", async () => {
  const { submit, expectBlocked, refresh } = setup(sepolia, "2.999999");
  await submit();
  expectBlocked(/Withdraw at least 3 USDCx to Ethereum Sepolia\./);
  expect(refresh).not.toHaveBeenCalled();
  expect(proof).not.toHaveBeenCalled();
});

it.each([[sepolia, "3"], [ethereum, "2"]])("refreshes and submits once on %s at %s USDCx", async (routeId, amount) => {
  const { submit, effects, requestTransaction, waitForTransaction, reviewed, refresh, accountsRead } = setup(routeId, amount);
  await submit();
  expect(effects.onError).not.toHaveBeenCalled();
  expect(refresh).toHaveBeenCalledExactlyOnceWith("/api/xreserve/withdrawal-quote", expect.objectContaining({ method: "POST" }));
  expect(proof).toHaveBeenCalledOnce();
  expect(accountsRead).toHaveBeenCalledTimes(routeId === sepolia ? 1 : 0);
  expect(requestTransaction).toHaveBeenCalledOnce();
  expect(waitForTransaction).toHaveBeenCalledExactlyOnceWith("burn-id");
  expect(effects.activities.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    routeId, status: "source_finality", amount, asset: "USDCx", destination: recipient,
    xreserveNoteId: expect.stringMatching(/^0x[0-9a-f]{64}$/), xreserveWalletRequestId: "burn-id",
    xreserveWithdrawalFeeEstimate: reviewed.fee, xreserveWithdrawalReceivedEstimate: reviewed.received,
  }));
  const [{ id }] = effects.activities.record.mock.calls[0];
  expect(effects.activities.patch).toHaveBeenCalledExactlyOnceWith(id, { sourceTxHash: txHash });
  expect(effects.navigate).toHaveBeenCalledExactlyOnceWith(`/activity/${id}`);
});

it.each([sepolia, ethereum])("rejects a review bound to the other domain-0 deployment on %s", async routeId => {
  const { submit, reviewed, expectBlocked, refresh } = setup(routeId);
  reviewed.recovery = findBridgeRoute(routeId === sepolia ? ethereum : sepolia)!.recovery;
  await submit();
  expectBlocked(/review/i);
  expect(refresh).not.toHaveBeenCalled();
  expect(proof).not.toHaveBeenCalled();
});

it("refuses an expired authorization before refreshing", async () => {
  const { submit, reviewed, refresh, expectBlocked } = setup();
  reviewed.expiresAt = now;
  await submit();
  expectBlocked(/review/i);
  expect(refresh).not.toHaveBeenCalled();
  expect(proof).not.toHaveBeenCalled();
});

it("rejects a displayed payout inconsistent with the reviewed authorization", async () => {
  const { input, submit, refresh, expectBlocked } = setup();
  input.quote!.received = "0.436501";
  await submit();
  expectBlocked(/review/i);
  expect(refresh).not.toHaveBeenCalled();
  expect(proof).not.toHaveBeenCalled();
});

it("does not extend the review window when the displayed quote expires first", async () => {
  const { input, submit, clock, expectBlocked } = setup();
  input.quote!.validity = { kind: "time", expiresAt: now + 5_000 };
  proof.mockImplementationOnce(async () => { clock.mockReturnValue(now + 5_000); });
  await submit();
  expect(proof).toHaveBeenCalledOnce();
  expectBlocked(/expired|review/i);
});

it("never falls back to the reviewed estimate after a failed refresh", async () => {
  const { submit, refresh, expectBlocked } = setup();
  refresh.mockResolvedValueOnce(Response.json({ error: "Estimate unavailable" }, { status: 503 }));
  await submit();
  expectBlocked(/Estimate unavailable/);
  expect(refresh).toHaveBeenCalledOnce();
  expect(proof).not.toHaveBeenCalled();
});

it.each([
  { fee: "2563501", received: "436499" },
  { fee: "2563499", received: "436501" },
])("requires another Sepolia review when the payout changes to $received", async ({ fee, received }) => {
  const { submit, fresh, refresh, expectBlocked } = setup();
  Object.assign(fresh, { fee, received });
  await submit();
  expectBlocked(/review/i);
  expect(refresh).toHaveBeenCalledOnce();
  expect(proof).not.toHaveBeenCalled();
});

it("still accepts a better Arc payout below 3 USDCx", async () => {
  const { submit, fresh, effects, requestTransaction } = setup("xreserve-usdc-to-arc", "2");
  Object.assign(fresh, { fee: "16399", received: "1983601" });
  await submit();
  expect(effects.onError).not.toHaveBeenCalled();
  expect(requestTransaction).toHaveBeenCalledOnce();
  expect(effects.activities.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    xreserveWithdrawalFeeEstimate: "16399", xreserveWithdrawalReceivedEstimate: "1983601",
  }));
});

it.each(["review expiry", "refresh expiry", "edited draft", "new recipient"])(
  "blocks %s during a deferred faucet proof", async change => {
    const { submit, fresh, refresh, clock, expectBlocked, accountsRead, confirmation } = setup();
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    proof.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    if (change === "refresh expiry") fresh.expiresAt = now + 10_000;
    const submission = submit();
    await started.promise;
    if (change === "review expiry") clock.mockReturnValue(now + 30_001);
    if (change === "refresh expiry") clock.mockReturnValue(now + 10_001);
    if (change === "edited draft") confirmation.abort();
    if (change === "new recipient") accountsRead.mockResolvedValue(["0x1111111111111111111111111111111111111111"]);
    pending.resolve();
    await submission;
    expect(refresh).toHaveBeenCalledOnce();
    expectBlocked(/review/i);
  },
);

it.each(["edit", "expiry"])("blocks %s during the final recipient read", async change => {
  const { submit, expectBlocked, accountsRead, confirmation, clock } = setup();
  accountsRead.mockImplementationOnce(async () => {
    if (change === "edit") confirmation.abort();
    else clock.mockReturnValue(now + 30_000);
    return [recipient];
  });
  await submit();
  expect(accountsRead).toHaveBeenCalledOnce();
  expectBlocked(/review/i);
});
