import { Connection, PublicKey, SystemInstruction, type Transaction } from "@solana/web3.js";
import { afterEach, expect, it, vi } from "vitest";
import { findBridgeRoute } from "../../core/routes";
import type { SubmissionContext } from "../../core/submission";
import { prepareSolanaDeposit } from "./solana-deposit";
import { nearQuoteFixture, nearTestInput } from "../../../../test/near-quotes";
import signed from "../../../../test/fixtures/near-solana.json";

const address = signed.receive.prepared.quoteRequest.refundTo;
const recipient = signed.receive.prepared.quote.depositAddress;
const mainnet = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

function setup() {
  const route = findBridgeRoute("mainnet:near-solana-sol-to-miden-wsol")!;
  const binding = { ...nearTestInput, mode: "receive" as const, routeId: route.id, amount: "0.123456789", externalAddress: address };
  const quote = nearQuoteFixture(binding, false, { depositAddress: recipient });
  const connection = new Connection("http://localhost:8899");
  const genesis = vi.spyOn(connection, "getGenesisHash").mockResolvedValue(mainnet);
  vi.spyOn(connection, "getLatestBlockhash")
    .mockResolvedValueOnce({ blockhash: address, lastValidBlockHeight: 150 })
    .mockResolvedValue({ blockhash: recipient, lastValidBlockHeight: 300 });
  const simulation = vi.spyOn(connection, "simulateTransaction").mockResolvedValue({ context: { slot: 1 }, value: { err: null, logs: [] } });
  const send = vi.fn().mockResolvedValue("2".repeat(88));
  const provider = { publicKey: new PublicKey(address), type: "WALLET_CONNECT" as const,
    session: { namespaces: { solana: { methods: ["solana_signTransaction"], accounts: [`solana:${mainnet.slice(0, 32)}:${address}`] } } },
    sendTransaction: send, signAndSendTransaction: vi.fn() };
  const assertAccount = vi.fn();
  const context: SubmissionContext = { route, input: { ...binding,
    externalWallet: { family: "solana", connected: true, address, provider, connection, assertAccount },
    midenWallet: { connected: true, address: binding.midenAccount }, insufficientBalance: false, sourceBalance: "", midenAsset: null,
  }, phase: vi.fn(), persist: vi.fn(), record: vi.fn(), update: vi.fn(), findActivity: vi.fn() };
  return { context, quote, genesis, simulation, connection, provider, send, assertAccount };
}
afterEach(() => vi.restoreAllMocks());

it("sends exact native lamports with a fresh mainnet blockhash using the wallet's approved signing method", async () => {
  const test = setup();
  const deposit = await prepareSolanaDeposit(test.context, test.quote);
  const pay = await deposit.prepareSend();
  await pay();
  expect(test.send).toHaveBeenCalledTimes(1);
  expect(test.provider.signAndSendTransaction).not.toHaveBeenCalled();
  const [tx, connection] = test.send.mock.calls[0] as [Transaction, Connection];
  expect(connection).toBe(test.connection);
  expect(tx.feePayer?.toBase58()).toBe(address);
  expect(tx.recentBlockhash).toBe(recipient);
  expect(tx.instructions).toHaveLength(1);
  const transfer = SystemInstruction.decodeTransfer(tx.instructions[0]);
  expect([transfer.fromPubkey.toBase58(), transfer.toPubkey.toBase58(), transfer.lamports]).toEqual([address, recipient, 123_456_789n]);
});

it("blocks a Solana payment when the wallet changes during blockhash lookup", async () => {
  const test = setup();
  let connectedAddress = address;
  test.assertAccount.mockImplementation((reviewed: string) => {
    if (connectedAddress !== reviewed) throw new Error("Solana wallet changed");
  });
  const deposit = await prepareSolanaDeposit(test.context, test.quote);
  vi.mocked(test.connection.getLatestBlockhash).mockImplementationOnce(async () => {
    connectedAddress = recipient;
    return { blockhash: recipient, lastValidBlockHeight: 300 };
  });

  await expect(deposit.prepareSend()).rejects.toThrow("Solana wallet changed");
  expect(test.send).not.toHaveBeenCalled();
  expect(test.provider.signAndSendTransaction).not.toHaveBeenCalled();
});

it("stops a deposit on a different RPC cluster or when the payment cannot cover rent and fees", async () => {
  const test = setup();
  test.genesis.mockResolvedValueOnce("EtWTRABZaYq6iMfeYKouRu166VU2xqa1");
  await expect(prepareSolanaDeposit(test.context, test.quote)).rejects.toThrow(/Solana mainnet/);
  expect(test.simulation).not.toHaveBeenCalled();
  test.simulation.mockResolvedValueOnce({ context: { slot: 1 }, value: { err: "InsufficientFundsForRent", logs: [] } });
  await expect(prepareSolanaDeposit(test.context, test.quote)).rejects.toThrow(/fees and rent/);
  expect(test.send).not.toHaveBeenCalled();
});
