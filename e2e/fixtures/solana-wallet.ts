import { expect, type Page } from "@playwright/test";
import { PublicKey } from "@solana/web3.js";

type WalletApi = { register: (wallet: unknown) => void };
type Payment = { account: string; chain: string; transaction: number[] };

declare global {
  interface Window {
    approveSolanaPayment: (payment: Payment) => Promise<number[]>;
    changeSolanaAccount: (address: string, publicKey: number[]) => void;
  }
}

/** Register at the Wallet Standard boundary so discovery, account changes and serialization run through AppKit. */
export async function installSolanaWallet(page: Page, address: string, approve?: (payment: Payment) => Promise<number[]>) {
  await page.exposeFunction("approveSolanaPayment", (input: Payment) => {
    if (!approve) throw new Error("Unexpected Solana payment");
    return approve(input);
  });
  await page.addInitScript(({ address, publicKey }) => {
    const makeAccount = (address: string, bytes: number[]) => ({
      address, publicKey: Uint8Array.from(bytes), chains: ["solana:mainnet"], features: ["solana:signAndSendTransaction"],
    });
    let active = makeAccount(address, publicKey);
    type Account = typeof active;
    const listeners = new Set<(event: { accounts: Account[] }) => void>();
    let connected = false;
    const wallet = {
      version: "1.0.0", name: "Solana test wallet", icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>",
      chains: ["solana:mainnet"],
      get accounts() { return connected ? [active] : []; },
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => { connected = true; return { accounts: [active] }; } },
        "standard:disconnect": { version: "1.0.0", disconnect: async () => { connected = false; } },
        "standard:events": { version: "1.0.0", on: (_event: string, callback: (event: { accounts: Account[] }) => void) => {
          listeners.add(callback); return () => listeners.delete(callback);
        } },
        "solana:signAndSendTransaction": { version: "1.0.0", supportedTransactionVersions: ["legacy"],
          signAndSendTransaction: async (input: { account: Account; chain: string; transaction: Uint8Array }) => {
            const signature = await window.approveSolanaPayment({ account: input.account.address, chain: input.chain, transaction: [...input.transaction] });
            return [{ signature: Uint8Array.from(signature) }];
          } },
      },
    };
    window.changeSolanaAccount = (address, bytes) => {
      active = makeAccount(address, bytes);
      listeners.forEach(callback => callback({ accounts: [active] }));
    };
    const register = (api: WalletApi) => api.register(wallet);
    window.addEventListener("wallet-standard:app-ready", event => register((event as CustomEvent<WalletApi>).detail));
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
  }, { address, publicKey: [...new PublicKey(address).toBytes()] });
}

export async function connectSolanaWallet(page: Page) {
  await page.getByRole("button", { name: "Connect Solana wallet", exact: true }).click();
  await page.getByText("Solana test wallet", { exact: true }).click();
  await expect(page.getByRole("button", { name: "Solana wallet menu" })).toHaveAttribute("data-connected", "true");
}
