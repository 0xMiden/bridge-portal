import { PublicKey, SystemProgram, Transaction, VersionedTransaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import type { SubmissionContext } from "../../core/submission";
import type { BridgeAsset } from "../../core/assets";
import { solanaPaymentMethod } from "../../../wallets/solana/solana-wallet";
import type { NearQuoteResponse } from "./schema";
import { validateNearDeposit } from "./quote";

const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

function paymentInstructions(asset: Extract<BridgeAsset, { network: "solana" }>, sender: PublicKey, recipient: PublicKey, amount: bigint) {
  if (asset.kind === "native") return [SystemProgram.transfer({ fromPubkey: sender, toPubkey: recipient, lamports: amount })];
  const mint = new PublicKey(asset.mint);
  const source = getAssociatedTokenAddressSync(mint, sender);
  const destination = getAssociatedTokenAddressSync(mint, recipient, true);
  return [
    createAssociatedTokenAccountIdempotentInstruction(sender, destination, recipient, mint),
    createTransferCheckedInstruction(source, mint, destination, sender, amount, asset.decimals),
  ];
}

export async function prepareSolanaDeposit(
  { input, route, phase }: Pick<SubmissionContext, "input" | "route" | "phase">,
  quote: NearQuoteResponse,
) {
  const wallet = input.externalWallet;
  if (wallet.family !== "solana" || !wallet.provider || !wallet.connection || route.source.network !== "solana") {
    throw new Error("Connect a Solana mainnet wallet before transferring.");
  }
  const { connection, provider } = wallet;
  const assertWallet = () => wallet.assertAccount(quote.quoteRequest.refundTo);
  assertWallet();
  const sender = new PublicKey(quote.quoteRequest.refundTo);
  const recipient = new PublicKey(validateNearDeposit(quote));
  const instructions = paymentInstructions(route.source, sender, recipient, BigInt(quote.quote.amountIn));
  phase("Checking the Solana payment and network fee…");
  if (await connection.getGenesisHash() !== MAINNET_GENESIS_HASH) throw new Error("Connect to Solana mainnet and review again.");
  async function transaction() {
    const lifetime = await connection.getLatestBlockhash("confirmed");
    return new Transaction({ feePayer: sender, ...lifetime }).add(...instructions);
  }
  // Simulation checks the exact payment, transaction fee and any token-account rent together.
  const preview = await transaction();
  const simulation = await connection.simulateTransaction(new VersionedTransaction(preview.compileMessage()), { commitment: "confirmed" });
  if (simulation.value.err) throw new Error("Solana could not simulate this payment. Check the token balance and SOL for fees and rent.");

  return {
    assertWallet, networkFee: "Paid in SOL", prompt: "Confirm the deposit in your Solana wallet…",
    prepareSend: async () => {
      // The signed quote and storage claim can outlive a Solana blockhash.
      const payment = await transaction();
      assertWallet();
      const method = solanaPaymentMethod(provider);
      if (!method) throw new Error("Connect a Solana wallet that supports payments.");
      const options = { preflightCommitment: "confirmed" as const };
      return () => method === "signAndSendTransaction"
        ? provider.signAndSendTransaction(payment, options)
        : provider.sendTransaction(payment, connection, options);
    },
  };
}
