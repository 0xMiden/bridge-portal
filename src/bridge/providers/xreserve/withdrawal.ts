import { hexToBytes, isAddress, padHex } from "viem";
import { CIRCLE_SEPOLIA_USDC, MIDEN_USDCX, sameAsset, type BridgeNetwork } from "../../core/assets";
import { isEvmNetwork } from "../../../config/evm-networks";
import type { BridgeRoute } from "../../core/routes";
import { parseArcAmount } from "./deposit-terms";
import { CircleApiError } from "./circle-response";

export const withdrawalDomains: Partial<Record<BridgeNetwork, number>> = {
  "arc-testnet": 26, sepolia: 0, "base-sepolia": 6, "arbitrum-sepolia": 3,
  arc: 26, ethereum: 0, base: 6, arbitrum: 3,
};

export function withdrawalDomain(network: BridgeNetwork): number {
  const domain = isEvmNetwork(network) ? withdrawalDomains[network] : undefined;
  if (domain === undefined) throw new Error("Unsupported withdrawal network.");
  return domain;
}

/** Protocol v0.17.1 XReserveBurnItems: domain word + eight LE u32 recipient limbs. */
export function withdrawalPayload(destination: string, domain: number): bigint[] {
  if (!isAddress(destination) || /^0x0{40}$/i.test(destination)) {
    throw new Error("Enter a valid address on a supported withdrawal network.");
  }
  if (!Number.isInteger(domain) || !Object.values(withdrawalDomains).includes(domain)) {
    throw new Error("Enter a valid address on a supported withdrawal network.");
  }
  const bytes = hexToBytes(padHex(destination, { size: 32 }));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return [BigInt(domain), 0n, 0n, 0n, ...Array.from({ length: 8 }, (_, i) => BigInt(view.getUint32(i * 4, true)))];
}

/** Epoch uses the same faucet but a different Sepolia token. */
export function isCircleSepoliaWithdrawal(route: BridgeRoute): boolean {
  if (route.provider !== "xreserve" || route.mode !== "send" || route.recovery.environment !== "testnet") return false;
  return route.id === "xreserve-usdc-to-sepolia" &&
    sameAsset(route.source, MIDEN_USDCX) && sameAsset(route.destination, CIRCLE_SEPOLIA_USDC);
}

export function validateWithdrawal(amount: string, network: BridgeNetwork): bigint {
  withdrawalDomain(network);
  const value = parseArcAmount(amount);
  // Gross USDCx before Circle fees. The faucet can still require a higher burn.
  if (network === "sepolia" && value < 3_000_000n) throw new Error("Withdraw at least 3 USDCx to Ethereum Sepolia.");
  if (value < 1_000_000n) throw new Error("Withdraw at least 1 USDCx. The faucet may require a higher minimum.");
  return value;
}

export function assertUnchangedPayout(reviewed: string, fresh: string) {
  if (BigInt(reviewed) !== BigInt(fresh)) {
    throw new Error("Circle's estimated payout changed. Review the updated estimate before sending.");
  }
}

/** Withdrawal fees are deducted from the payout, never added to the burned amount. */
export function assertWithdrawalAmounts(amount: bigint, fee: string, received: string): void {
  const payout = BigInt(received);
  if (payout <= 0n || payout + BigInt(fee) !== amount) {
    throw new CircleApiError("binding_mismatch", "Circle's withdrawal quote does not match the amount.");
  }
}
