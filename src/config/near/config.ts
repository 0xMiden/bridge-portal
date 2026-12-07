import mainnet from "./mainnet.json";
import { nearConfigSchema } from "../wallet-config/schema";

/** Release-owned pins. Never discover routes from the live 1Click catalog. */
export const nearConfig = nearConfigSchema.parse(mainnet);
