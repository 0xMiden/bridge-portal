import { z } from "zod";
import { nearAccountId } from "../../bridge/near/chain";
import { nearChainId } from "./network";

type SessionNamespace = { accounts: string[]; methods: string[] };
export type NearWalletProvider = {
  session?: { topic: string; expiry: number; namespaces: Record<string, SessionNamespace> };
  client?: { events: {
    prependListener(event: "session_update", handler: (update: { topic: string }) => void): void;
    removeListener(event: "session_update", handler: (update: { topic: string }) => void): void;
  } };
  request(request: { method: string; params: object }, chain: string): Promise<unknown>;
  on(event: string, handler: () => void): void;
  removeListener(event: string, handler: () => void): void;
};

export function nearPermissions(provider: NearWalletProvider | undefined, address: string) {
  const session = provider?.session;
  if (!session || session.expiry * 1000 <= Date.now() || !nearAccountId.safeParse(address).success) return;
  const account = `${nearChainId}:${address}`;
  const grants = [session.namespaces[nearChainId], session.namespaces.near]
    .filter(namespace => namespace?.accounts.includes(account));
  if (grants.length) return grants.flatMap(grant => grant.methods);
}

export function nearSigningMethod(methods: string[] | undefined) {
  if (!methods?.includes("near_getAccounts")) return;
  return ["near_signTransaction", "near_signTransactions"].find(method => methods.includes(method));
}

export async function nearSigningAccount(provider: NearWalletProvider, address: string) {
  const accounts = z.array(z.object({ accountId: nearAccountId, publicKey: z.string().min(1).max(5000) }))
    .parse(await provider.request({ method: "near_getAccounts", params: {} }, nearChainId));
  const account = accounts.find(account => account.accountId === address);
  if (!account) throw new Error("Your NEAR wallet account changed. Review the transfer again.");
  return account;
}
