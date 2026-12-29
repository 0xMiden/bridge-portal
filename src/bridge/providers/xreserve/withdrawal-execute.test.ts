import { afterEach, expect, it, vi } from "vitest";
import { currentBridgeConfig } from "../../../config/bridge-config";
import type { WithdrawalQuote } from "./withdrawal-quote";
import { withdrawUsdcx } from "./withdrawal-execute";

const policy = vi.hoisted(() => ({
  minimum: 3_000_000n as bigint | undefined, allowed: true, proof: vi.fn<() => Promise<void>>(),
}));
vi.mock("@miden-sdk/miden-wallet-adapter-base", () => import("@miden-sdk/miden-wallet-adapter-base/dist/transaction.js"));
vi.mock("@miden-sdk/miden-sdk", async () => {
  const sdk = await (await import("../../../../test/miden-sdk")).browserMidenSdk();
  return { ...sdk, RpcClient: class {
    async getAccountDetails() {
      throw new Error("Full nonce registry is too large; request only the burn policy");
    }
    async getAccountProof() {
      await policy.proof();
      return {
        getStorageSlotValue: () => policy.minimum === undefined ? undefined : ({ toU64s: () => [policy.minimum], free() {} }),
        getStorageMapEntries: () => [{
          key: () => sdk.NoteScript.burn().root(),
          value: () => ({ toU64s: () => [policy.allowed ? 1n : 0n], free() {} }), free() {},
        }],
        free() {},
      };
    }
    free() {}
  } };
});

afterEach(() => {
  policy.minimum = 3_000_000n;
  policy.allowed = true;
  policy.proof.mockReset();
  vi.restoreAllMocks();
});

const sender = "0x4e6fb40fd2f6a55140df2c42dfb5b7";
const destination = "0x1122334455667788990011223344556677889900";
const testnet = currentBridgeConfig("testnet");
const mainnet = currentBridgeConfig("mainnet");

function sepoliaInput() {
  const reviewed: WithdrawalQuote = {
    sender, recipient: destination, recovery: testnet, network: "sepolia", amount: "3",
    fee: "2563500", received: "436500", expiresAt: Date.now() + 30_000,
  };
  return {
    sender, destination, amount: "3", network: "sepolia" as const,
    terms: { reviewed, fresh: { ...reviewed, expiresAt: Date.now() + 60_000 }, assertRecipient: vi.fn() },
    requestTransaction: vi.fn(), waitForTransaction: vi.fn(), onSubmitted: vi.fn(),
  };
}

it.each(["2.000001", "2.999999"])("blocks %s before starting SDK work even without the form", async amount => {
  const { NoteScript } = await import("@miden-sdk/miden-sdk");
  const script = vi.spyOn(NoteScript, "burn");
  policy.minimum = 1_000_000n;
  const input = { ...sepoliaInput(), amount };
  await expect(withdrawUsdcx(input)).rejects.toThrow("Withdraw at least 3 USDCx to Ethereum Sepolia.");
  expect(script).not.toHaveBeenCalled();
  expect(input.requestTransaction).not.toHaveBeenCalled();
});

it("rejects a non-string network before looking up domain 0", async () => {
  policy.minimum = 1_000_000n;
  const input = { ...sepoliaInput(), amount: "2.000001", network: ["sepolia"] };
  // @ts-expect-error Exercise a malformed direct caller outside the typed API.
  await expect(withdrawUsdcx(input)).rejects.toThrow(/unsupported withdrawal network/i);
  expect(policy.proof).not.toHaveBeenCalled();
  expect(input.requestTransaction).not.toHaveBeenCalled();
});

it.each([
  ["ethereum", undefined], ["ethereum", testnet], ["sepolia", mainnet],
] as const)("rejects a mismatched domain-0 deployment for %s before SDK work", async (network, deployment) => {
  const { NoteScript } = await import("@miden-sdk/miden-sdk");
  const script = vi.spyOn(NoteScript, "burn");
  const input = { ...sepoliaInput(), network, amount: network === "ethereum" ? "2" : "3" };
  await expect(withdrawUsdcx(input, deployment)).rejects.toThrow(/Network does not belong/);
  expect(script).not.toHaveBeenCalled();
  expect(input.requestTransaction).not.toHaveBeenCalled();
});

it("cannot relabel a testnet domain-0 withdrawal as Ethereum by adding a chain entry", async () => {
  const deployment = structuredClone(testnet);
  deployment.document.supportedEvmChains.ethereum = mainnet.document.supportedEvmChains.ethereum;
  policy.minimum = 1_000_000n;
  const input = { ...sepoliaInput(), amount: "2", network: "ethereum" as const, terms: undefined };
  await expect(withdrawUsdcx(input, deployment)).rejects.toThrow(/configuration/i);
  expect(policy.proof).not.toHaveBeenCalled();
  expect(input.requestTransaction).not.toHaveBeenCalled();
});

it("rejects a substituted Sepolia token even if both estimates use that deployment", async () => {
  const deployment = structuredClone(testnet);
  deployment.document.supportedEvmChains.sepolia!.bridges.usdcx!.tokens!.USDC!.contractAddress = destination;
  const input = sepoliaInput();
  input.terms.reviewed.recovery = input.terms.fresh.recovery = deployment;
  await expect(withdrawUsdcx(input, deployment)).rejects.toThrow(/configuration|route/i);
  expect(policy.proof).not.toHaveBeenCalled();
  expect(input.requestTransaction).not.toHaveBeenCalled();
});

it("requires both estimates for a direct Sepolia burn", async () => {
  const input = { ...sepoliaInput(), terms: undefined };
  await expect(withdrawUsdcx(input)).rejects.toThrow(/review/i);
  expect(policy.proof).not.toHaveBeenCalled();
  expect(input.requestTransaction).not.toHaveBeenCalled();
});

it.each([
  { sender: "0x387149ae66116cf114eebd60bb7381" },
  { recipient: "0x1111111111111111111111111111111111111111" },
  { network: "ethereum" }, { recovery: mainnet }, { amount: "3.000001" },
  { received: "436501", fee: "2563499" }, { received: "436499", fee: "2563501" },
  { received: "0", fee: "3000000" }, { received: "2" }, { expiresAt: 1 },
])("rejects mismatched or stale terms on either side of the refresh %#", async change => {
  for (const key of ["reviewed", "fresh"] as const) {
    const input = sepoliaInput();
    Object.assign(input.terms[key], change);
    await expect(withdrawUsdcx(input)).rejects.toThrow();
    expect(policy.proof).not.toHaveBeenCalled();
    expect(input.requestTransaction).not.toHaveBeenCalled();
  }
});

it.each([
  [undefined, true, /Unable to verify/], [1_000_000n, false, /does not currently accept/],
  [3_000_001n, true, /requires at least 3.000001/], [3_500_000n, true, /requires at least 3.5/],
] as const)("requires a proven script and faucet minimum before note creation %#", async (minimum, allowed, message) => {
  const { Note } = await import("@miden-sdk/miden-sdk");
  const create = vi.spyOn(Note, "withAttachments");
  Object.assign(policy, { minimum, allowed });
  const input = sepoliaInput();
  await expect(withdrawUsdcx(input)).rejects.toThrow(message);
  expect(policy.proof).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
  expect(input.requestTransaction).not.toHaveBeenCalled();
});

it("rejects a missing proof without creating a note", async () => {
  const { Note } = await import("@miden-sdk/miden-sdk");
  const create = vi.spyOn(Note, "withAttachments");
  policy.proof.mockRejectedValueOnce(new Error("Missing proof"));
  const input = sepoliaInput();
  await expect(withdrawUsdcx(input)).rejects.toThrow("Missing proof");
  expect(create).not.toHaveBeenCalled();
  expect(input.requestTransaction).not.toHaveBeenCalled();
});

it("checks expiry after a delayed proof before constructing the note", async () => {
  const { Note } = await import("@miden-sdk/miden-sdk");
  const create = vi.spyOn(Note, "withAttachments");
  const input = sepoliaInput();
  policy.proof.mockImplementationOnce(async () => {
    vi.spyOn(Date, "now").mockReturnValue(input.terms.reviewed.expiresAt);
  });
  await expect(withdrawUsdcx(input)).rejects.toThrow(/expired|review/i);
  expect(policy.proof).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
  expect(input.requestTransaction).not.toHaveBeenCalled();
});

it("rechecks the review immediately before approval, even after serialization", async () => {
  const { Transaction } = await import("@miden-sdk/miden-wallet-adapter-base");
  const input = sepoliaInput();
  const serialize = Transaction.createCustomTransaction;
  const build = vi.spyOn(Transaction, "createCustomTransaction").mockImplementation((...args) => {
    const transaction = serialize(...args);
    vi.spyOn(Date, "now").mockReturnValue(input.terms.reviewed.expiresAt);
    return transaction;
  });
  await expect(withdrawUsdcx(input)).rejects.toThrow(/expired|review/i);
  expect(build).toHaveBeenCalledOnce();
  expect(input.requestTransaction).not.toHaveBeenCalled();
});

it("checks the burn minimum even when the faucet nonce map cannot be fetched in full", async () => {
  const requestTransaction = vi.fn();
  await expect(withdrawUsdcx({
    amount: "2", network: "arc-testnet", destination: "0x1122334455667788990011223344556677889900",
    sender: "0x4e6fb40fd2f6a55140df2c42dfb5b7", requestTransaction,
    waitForTransaction: vi.fn(), onSubmitted: vi.fn(),
  })).rejects.toThrow("The faucet requires at least 3 USDCx per withdrawal.");
  expect(requestTransaction).not.toHaveBeenCalled();
});

it.each([
  { network: "arc-testnet", domain: 26n, amount: "2.000001", units: 2_000_001n },
  { network: "base-sepolia", domain: 6n, amount: "2.000001", units: 2_000_001n },
  { network: "arbitrum-sepolia", domain: 3n, amount: "2.000001", units: 2_000_001n },
  { network: "sepolia", domain: 0n, amount: "3", units: 3_000_000n },
] as const)("serializes the exact USDCx burn and recipient for $network", async ({ network, domain, amount, units }) => {
  policy.minimum = network === "sepolia" ? 3_000_000n : 1_000_000n;
  const { TransactionRequest, NetworkAccountTarget, NoteScript, Word } = await import("@miden-sdk/miden-sdk");
  const salt = new BigUint64Array([17n, 31n, 59n, 73n]);
  vi.spyOn(await import("../../../wallets/miden/miden-transaction"), "createFeeConversionSalt")
    .mockReturnValue(new Word(salt.slice()));
  const submitted = vi.fn();
  const requestTransaction = vi.fn(async transaction => {
    expect(transaction).toMatchObject({ type: "custom", payload: { address: sender, recipientAddress: sender } });
    const request = TransactionRequest.deserialize(Buffer.from(transaction.payload.transactionRequest, "base64"));
    const notes = request.expectedOutputOwnNotes();
    expect(notes).toHaveLength(1);
    const note = notes[0];
    expect(note.metadata().sender().toString()).toBe(sender);
    expect(note.script().root().toHex()).toBe(NoteScript.burn().root().toHex());
    const assets = note.assets().fungibleAssets();
    expect(assets).toHaveLength(1);
    expect(assets[0].faucetId().toString()).toBe("0x4cbdcaffe75f0a317482224dae6436");
    expect(assets[0].amount()).toBe(units);
    const attachments = note.attachments();
    expect(NetworkAccountTarget.fromAttachment(attachments[0]).targetId().toString())
      .toBe("0x4cbdcaffe75f0a317482224dae6436");
    // Scheme 5 carries the Circle domain and padded, little-endian EVM recipient.
    expect(attachments[1].toWords().flatMap(word => Array.from(word.toU64s()))).toEqual([
      domain, 0n, 0n, 0n, 0n, 0n, 0n,
      0x44332211n, 0x88776655n, 0x22110099n, 0x66554433n, 0x00998877n,
    ]);
    expect(request.feeConversionSalt()?.toU64s()).toEqual(salt);
    return "burn-request-id";
  });
  const waitForTransaction = vi.fn(async id => {
    expect(submitted).toHaveBeenCalledWith(expect.stringMatching(/^0x[\da-f]{64}$/), id);
    return { txHash: `0x${"cd".repeat(32)}`, outputNotes: [] };
  });
  const input = {
    amount, network, destination, terms: network === "sepolia" ? sepoliaInput().terms : undefined,
    sender, requestTransaction, waitForTransaction, onSubmitted: submitted,
  };
  const result = await withdrawUsdcx(input);
  expect(requestTransaction).toHaveBeenCalledOnce();
  expect(waitForTransaction).toHaveBeenCalledExactlyOnceWith("burn-request-id");
  expect(result.txHash).toBe(`0x${"cd".repeat(32)}`);
});
