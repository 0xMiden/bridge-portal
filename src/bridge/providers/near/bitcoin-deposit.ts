import type { TransferSubmission } from "../../core/submission";
import { bitcoinPaymentSupportMessage, getBitcoinPayment } from "../../../wallets/bridge-wallet";
import { bitcoinAddressSchema } from "../../bitcoin/address";
import type { NearQuoteResponse } from "./schema";

export function prepareBitcoinDeposit(input: TransferSubmission, quote: NearQuoteResponse) {
  const wallet = input.externalWallet;
  const preparePayment = wallet.family === "bitcoin" ? getBitcoinPayment(wallet.provider) : undefined;
  if (wallet.family !== "bitcoin" || !preparePayment) {
    throw new Error(bitcoinPaymentSupportMessage);
  }
  const recipient = bitcoinAddressSchema.parse(quote.quote.depositAddress);
  const amount = quote.quote.amountIn;
  // Some connectors pass satoshis to the extension as a JavaScript number.
  if (BigInt(amount) > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("This Bitcoin amount exceeds the wallet limit.");
  const sender = quote.quoteRequest.refundTo;
  const assertWallet = () => wallet.assertAccount(sender);
  return {
    assertWallet,
    networkFee: "Paid in your Bitcoin wallet",
    prompt: "Confirm the deposit in your Bitcoin wallet…",
    prepareSend: async () => {
      const paymentAccount = await assertWallet();
      return preparePayment({ recipient, amount }, sender, paymentAccount);
    },
  };
}
