import { describe, expect, it } from "vitest";
import { validateWithdrawal, withdrawalPayload } from "./withdrawal";

describe("USDCx withdrawal terms", () => {
  it("encodes the protocol's padded recipient as little-endian u32 limbs", () => {
    expect(withdrawalPayload("0x1122334455667788990011223344556677889900", 26)).toEqual([
      26n, 0n, 0n, 0n, 0n, 0n, 0n,
      0x44332211n, 0x88776655n, 0x22110099n, 0x66554433n, 0x00998877n,
    ]);
  });
  it.each(["0x0000000000000000000000000000000000000000", "invalid"])("rejects an unpayable recipient %s", address => {
    expect(() => withdrawalPayload(address, 26)).toThrow(/valid address/);
  });
  it.each([NaN, -1, 10007, 26.5])("rejects unsupported domain %s", domain => {
    expect(() => withdrawalPayload("0x1122334455667788990011223344556677889900", domain)).toThrow(/supported/);
  });
  it.each(["0", "0.999999", "1.0000001", "1e6"])("refuses invalid or below-minimum amount %s", amount => {
    expect(() => validateWithdrawal(amount, "arc-testnet")).toThrow();
  });
  it.each(["0.999999", "1", "1.50", "1.500001", "2.000001", "2.42", "2.83", "2.999999"])(
    "rejects %s gross USDCx to Sepolia with the route minimum", amount => {
      expect(() => validateWithdrawal(amount, "sepolia")).toThrow("Withdraw at least 3 USDCx to Ethereum Sepolia.");
    },
  );
  it.each([["3", 3_000_000n], ["3.000000", 3_000_000n], ["3.000001", 3_000_001n]] as const)(
    "preserves exact gross units for %s to Sepolia", (amount, units) => {
      expect(validateWithdrawal(amount, "sepolia")).toBe(units);
    },
  );
  it.each(["0", "-1", "1.2.3", "3e0", "3.0000001", "9223372034707.292161"])("rejects invalid Sepolia amount %s", amount => {
    expect(() => validateWithdrawal(amount, "sepolia")).toThrow(/decimal places|supported range/);
  });
  it.each(["arc-testnet", "base-sepolia", "arbitrum-sepolia", "ethereum", "arc", "base", "arbitrum"] as const)(
    "keeps the general 1 USDCx minimum on %s", network => {
      expect(() => validateWithdrawal("0.999999", network)).toThrow(/at least 1 USDCx/);
      expect(validateWithdrawal("1", network)).toBe(1_000_000n);
      expect(validateWithdrawal("1.000001", network)).toBe(1_000_001n);
    },
  );
  it("rejects unsupported networks even above the minimum", () => {
    expect(() => validateWithdrawal("3", "polygon")).toThrow(/Unsupported withdrawal network/);
  });
});
