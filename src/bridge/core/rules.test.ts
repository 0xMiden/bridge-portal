import { defaultBridgeRoute, findBridgeRoute } from "./routes";
import { CIRCLE_SEPOLIA_USDC, MIDEN_USDC, MIDEN_USDCX, sameAsset, SEPOLIA_USDC } from "./assets";
import { describe, expect, it } from "vitest";
import { isValidAmount, routeSwitchChangesAsset, validateTransferAmount } from "./rules";

describe("Circle USDCx withdrawal minimum", () => {
  const circle = findBridgeRoute("xreserve-usdc-to-sepolia")!;
  const validate = (amount: string) => validateTransferAmount(circle, amount);

  it("explains the inclusive minimum before requesting a quote", () => {
    expect(() => validate("2.999999")).toThrow("Withdraw at least 3 USDCx to Ethereum Sepolia.");
    expect(() => validate("3")).not.toThrow();
  });
  it("reports bad precision before checking the route minimum", () => {
    expect(() => validate("2.9999999")).toThrow(/positive USDCx amount/);
  });

  it("distinguishes Epoch's token on the same chain and faucet", () => {
    const epoch = findBridgeRoute("epoch-usdcx-to-sepolia")!;
    expect(sameAsset(circle.source, MIDEN_USDCX)).toBe(true);
    expect(sameAsset(circle.destination, CIRCLE_SEPOLIA_USDC)).toBe(true);
    expect(sameAsset(epoch.source, circle.source)).toBe(true);
    expect(sameAsset(epoch.destination, SEPOLIA_USDC)).toBe(true);
    expect(sameAsset(epoch.destination, circle.destination)).toBe(false);
    expect(() => validateTransferAmount(epoch, "2")).not.toThrow();
  });
  it.each([
    ["xreserve-usdc-to-arc", "1"], ["xreserve-usdc-to-base", "1"], ["xreserve-usdc-to-arbitrum", "1"],
    ["mainnet:xreserve:ethereum:send", "2"], ["xreserve-sepolia-usdc-to-miden", "2"], ["agglayer-eth-to-sepolia", "2"],
  ])("leaves %s unchanged", (id, amount) => {
    expect(() => validateTransferAmount(findBridgeRoute(id)!, amount)).not.toThrow();
  });
});

describe("isValidAmount (wallet-prompt floor)", () => {
  it("accepts a finite positive amount", () => {
    expect(isValidAmount("1")).toBe(true);
    expect(isValidAmount("0.0001")).toBe(true);
  });

  it("rejects empty, zero, negative, malformed, and non-finite amounts", () => {
    for (const bad of ["", "   ", "0", "0.0", "-1", "abc", "1.2.3", "1e999", "NaN", "Infinity"]) {
      expect(isValidAmount(bad)).toBe(false);
    }
  });
});

// The reset guard the form relies on: a route switch that changes the input
// asset must not silently preserve the numeric amount (an amount typed as USDC
// becoming the same number of ETH). routeSwitchChangesAsset is that decision.
describe("routeSwitchChangesAsset (amount/quote reset guard)", () => {
  it("flags a change switching Epoch (USDC) → Agglayer (ETH)", () => {
    expect(routeSwitchChangesAsset(defaultBridgeRoute("epoch", "receive")!, defaultBridgeRoute("agglayer", "receive")!)).toBe(true);
  });

  it("flags a change switching Agglayer (ETH) → Epoch (USDC)", () => {
    expect(routeSwitchChangesAsset(defaultBridgeRoute("agglayer", "receive")!, defaultBridgeRoute("epoch", "receive")!)).toBe(true);
  });

  it("does not flag re-selecting the same route", () => {
    expect(routeSwitchChangesAsset(defaultBridgeRoute("epoch", "receive")!, defaultBridgeRoute("epoch", "receive")!)).toBe(false);
    expect(routeSwitchChangesAsset(defaultBridgeRoute("agglayer", "receive")!, defaultBridgeRoute("agglayer", "receive")!)).toBe(false);
  });
});

// Symbols and provider names do not identify the asset that an amount belongs to.
it("resets for a different contract or network with the same symbol, but not a different provider of the same asset", () => {
  const route = defaultBridgeRoute("epoch", "receive")!;
  expect(routeSwitchChangesAsset(route, {
    ...route, source: { ...SEPOLIA_USDC, address: "0x1111111111111111111111111111111111111111" },
  })).toBe(true);
  expect(routeSwitchChangesAsset(route, { ...route, source: MIDEN_USDC })).toBe(true);
  expect(routeSwitchChangesAsset(route, { ...route, provider: "agglayer" })).toBe(false);
  expect(routeSwitchChangesAsset(route, {
    ...route, source: { ...SEPOLIA_USDC, address: SEPOLIA_USDC.address.toLowerCase() as `0x${string}` },
  })).toBe(false);
});
