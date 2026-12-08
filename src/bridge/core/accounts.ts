import { isBitcoinAddress } from "../bitcoin/address";
import { solanaAddressSchema } from "../solana/address";
import { nearAccountId } from "../near/chain";
import { evmAddressSchema } from "../evm/evm-schema";
import { isEvmAsset, type BridgeAsset } from "./assets";
import { externalAsset, type BridgeRoute } from "./routes";

/** The route identifies the network of the non-Miden account. */
export type TransferAccounts = { midenAccount: string; externalAddress: string };

export function sameExternalAddress(asset: BridgeAsset, left: string, right: string) {
  return isEvmAsset(asset) ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function isExternalAddress(asset: BridgeAsset, address: string): boolean {
  if (isEvmAsset(asset)) return evmAddressSchema.safeParse(address).success;
  if (asset.network === "solana") return solanaAddressSchema.safeParse(address).success;
  if (asset.network === "near") return nearAccountId.safeParse(address).success;
  return asset.network === "bitcoin" && isBitcoinAddress(address);
}

export function hasTransferAccounts(route: BridgeRoute, accounts: TransferAccounts): boolean {
  return Boolean(accounts.midenAccount) && isExternalAddress(externalAsset(route), accounts.externalAddress);
}

export function sameTransferAccounts(route: BridgeRoute, left: TransferAccounts, right: TransferAccounts): boolean {
  return left.midenAccount === right.midenAccount &&
    sameExternalAddress(externalAsset(route), left.externalAddress, right.externalAddress);
}
