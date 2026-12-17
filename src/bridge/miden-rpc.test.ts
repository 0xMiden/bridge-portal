import { afterEach, expect, it, vi } from "vitest";
import headers from "../../test/fixtures/miden-block-headers.json";
import { currentBridgeConfig } from "../config/bridge-config";
import { midenNetworks } from "../config/environment";
import { getCurrentMidenBlock, getMidenBlockInfo } from "./miden-rpc";

vi.mock("@miden-sdk/miden-sdk", async () => (await import("../../test/miden-sdk")).browserMidenSdk());
afterEach(() => { vi.unstubAllGlobals(); });

// Replay GetBlockHeaderByNumber responses captured on 2026-12-17 through the browser WASM.
// SDK 0.18 rejected both headers because the quorum was smaller than the validator set.
for (const network of ["mainnet", "testnet"] as const) {
  const { quorum, bodyBase64, blockNumber, verificationBaseFee } = headers[network];
  it(`reads the ${network} height and fee with a ${quorum} quorum`, async () => {
    vi.stubGlobal("fetch", async (request: Request) => {
      expect(new URL(request.url).origin).toBe(new URL(midenNetworks[network].rpcUrl).origin);
      return new Response(Buffer.from(bodyBase64, "base64"), {
        headers: { "content-type": "application/grpc-web+proto", "grpc-status": "0" },
      });
    });
    const config = currentBridgeConfig(network);
    await expect(getMidenBlockInfo(config)).resolves.toEqual({ blockNumber, verificationBaseFee });
    await expect(getCurrentMidenBlock(config)).resolves.toBe(blockNumber);
  });
}
