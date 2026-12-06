export type BitcoinStandardWallet = {
  name?: string;
  accounts?: readonly { address: string }[];
  features?: Readonly<Record<string, unknown>>;
};

type SatsResponse<T> = { result?: T; error?: { code: number; message: string } };
type SatsProvider = {
  request(method: "getInfo", params: undefined): Promise<SatsResponse<{ methods: string[] }>>;
  request(method: "sendTransfer", params: {
    recipients: { address: string; amount: number }[];
  }): Promise<SatsResponse<{ txid: string }>>;
};

const SATS_USER_REJECTION = -32000;
// The patched Reown connectors throw the same code.
const BITCOIN_NOT_DISPATCHED = "BITCOIN_NOT_DISPATCHED";

/** True when a send closure's own guard rejected before calling the wallet. */
export function isBitcoinNotDispatched(error: unknown) {
  return error instanceof Error && "code" in error && error.code === BITCOIN_NOT_DISPATCHED;
}

export function metaMaskBitcoinPayment(wallet: BitcoinStandardWallet) {
  if (wallet.name !== "MetaMask") return;
  const feature = wallet.features?.["sats-connect:"] as { provider?: SatsProvider } | undefined;
  const sats = feature?.provider;
  if (typeof sats?.request !== "function") return;

  return async function preparePayment({ recipient, amount }: { recipient: string; amount: string }, reviewedSender: string) {
    // Older MetaMask versions exposed request() before implementing the Sats Connect RPC.
    const info = await sats.request("getInfo", undefined).catch(() => undefined);
    const methods = info?.result?.methods;
    if (!Array.isArray(methods) || !methods.includes("sendTransfer")) {
      throw new Error("Update MetaMask to send Bitcoin from the bridge.");
    }
    const satoshis = Number(amount);
    if (!Number.isSafeInteger(satoshis) || satoshis <= 0) throw new Error("Enter a valid Bitcoin amount.");

    function assertSender() {
      if (wallet.accounts?.[0]?.address !== reviewedSender) {
        throw Object.assign(new Error("Your Bitcoin payment account changed. Review the transfer again."), { code: BITCOIN_NOT_DISPATCHED });
      }
    }
    assertSender();
    return async () => {
      // MetaMask uses its active account when building the request. Check it in the same turn as the call.
      assertSender();
      const response = await sats.request("sendTransfer", { recipients: [{ address: recipient, amount: satoshis }] });
      if (response?.error) {
        const { code, message } = response.error;
        throw Object.assign(new Error(message), { code: code === SATS_USER_REJECTION ? 4001 : code });
      }
      return response?.result?.txid ?? "";
    };
  };
}
