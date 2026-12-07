import { base58 } from "@scure/base";
import { isAddress } from "@solana/addresses";
import { z } from "zod";

export const solanaAddressSchema = z.string().refine(
  value => isAddress(value) && value !== "11111111111111111111111111111111", "Invalid Solana account",
);

export const solanaSignatureSchema = z.string().refine(value => {
  if (value.length < 64 || value.length > 88) return false;
  try {
    const bytes = base58.decode(value);
    return bytes.length === 64 && bytes.some(byte => byte !== 0);
  } catch { return false; }
}, "Invalid Solana transaction signature");
