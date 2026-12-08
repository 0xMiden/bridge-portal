import type { Page } from "@playwright/test";
import { decodeFunctionData, encodeFunctionResult, parseAbi, parseUnits } from "viem";
import { assetKey } from "../../src/bridge/core/assets";
import { bridgeRoutes, externalAsset } from "../../src/bridge/core/routes";
import { currentBridgeConfig } from "../../src/config/bridge-config";
import { arcConfig, xReserveAbi } from "../../src/bridge/providers/xreserve/config";
import { arcRecipient } from "../../src/bridge/providers/xreserve/deposit-terms";
import { recoveryAbi } from "../../src/bridge/providers/epoch/recovery";

const balanceAssets = new Map(bridgeRoutes.map(externalAsset).map(asset => [assetKey(asset), asset]));

// Intercept remote boundaries while the browser runs the production application.
export async function stubNetwork(
  page: Page,
  opts: { usdcBalance?: string } = {},
): Promise<void> {
  const usdcBalance = opts.usdcBalance ?? "1";
  // Keep normal AppKit discovery, with no dependency on a Reown project/account.
  await page.route("https://api.web3modal.org/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/appkit/v1/config") return route.fulfill({ json: { features: [] } });
    if (path === "/getWallets") return route.fulfill({ json: { data: [], count: 0 } });
    if (path === "/projects/v1/origins") return route.fulfill({ json: { allowedOrigins: [new URL(page.url()).origin] } });
    return route.abort();
  });
  await page.route(/https:\/\/(?:rpc|pulse)\.walletconnect\.org\//, route => route.abort());
  await page.route("**/api/prices?**", (route) => {
    const symbol = new URL(route.request().url()).searchParams.get("symbol");
    return route.fulfill({ json: { symbol, usd: symbol === "ETH" ? 3200.5 : 0.9998, fetchedAt: Date.now() } });
  });

  await page.route("**/api/evm/*/gas**", (route) =>
    route.fulfill({
      json: { gasPriceWei: "1200000000", gwei: "1.2" },
    }),
  );

  await page.route("**/api/balance?**", (route) => {
    const asset = balanceAssets.get(new URL(route.request().url()).searchParams.get("asset") ?? "");
    if (!asset) return route.fulfill({ status: 400, json: { error: "Invalid asset" } });
    const balance = asset.kind === "erc20" ? usdcBalance : "1";
    return route.fulfill({ json: { balanceRaw: parseUnits(balance, asset.decimals).toString() } });
  });

  await page.route("**/api/evm/sepolia/transaction**", (route) =>
    route.fulfill({
      json: { hash: `0x${"ab".repeat(32)}`, status: "confirmed", success: true },
    }),
  );

  await page.route("**/api/agglayer/**", (route) => {
    const url = new URL(route.request().url());
    const json = url.pathname.endsWith("/withdrawal") ? { exitHashes: [] } : {
      destinationAddress: url.searchParams.get("destinationAddress"), deposits: [], latestDeposit: null,
    };
    return route.fulfill({ json });
  });

  // Unconfigured quote providers are unavailable; individual scenarios supply
  // their responses without contacting the live allocators.
  await page.route(/epochprotocol\.xyz/, (route) => route.abort());
  await page.route(/\/api\/(?:xreserve\/(?:quote|withdrawal-quote)|near\/quote)$/, route =>
    route.fulfill({ status: 503, json: { error: "Quote unavailable" } }));
  // Faucet metadata is unavailable in these UI scenarios; production fallback
  // uses configured precision. WASM canonicalization still runs normally.
  await page.route(/https:\/\/rpc\.(?:testnet|devnet|cedar)\.miden\.(?:io|xyz)/, route => route.abort());
  await page.route("**/api/evm/*/rpc", route => {
    const { id, method, params } = route.request().postDataJSON();
    const abi = [...xReserveAbi, ...parseAbi(["function isEmergencyState() view returns (bool)"])];
    if (method === "eth_call") {
      try {
        const call = decodeFunctionData({ abi: recoveryAbi, data: params[0].data });
        switch (call.functionName) {
          case "balanceOf":
            return route.fulfill({ json: { jsonrpc: "2.0", id, result: encodeFunctionResult({ abi: recoveryAbi, functionName: "balanceOf", result: 0n }) } });
          case "getForcedWithdrawalStatus":
            return route.fulfill({ json: { jsonrpc: "2.0", id, result: encodeFunctionResult({ abi: recoveryAbi, functionName: "getForcedWithdrawalStatus", result: [0, 0n] }) } });
        }
      } catch { /* Use the other contract fixtures below. */ }
      try {
        const { functionName } = decodeFunctionData({ abi, data: params[0].data });
        const environment = route.request().url().includes("/arc/rpc") ? "mainnet" : "testnet";
        const values: Record<string, unknown> = {
          isEmergencyState: false, isRemoteDomainRegistered: true,
          getRemoteToken: arcRecipient(arcConfig(currentBridgeConfig(environment)).faucetId),
        };
        if (functionName in values) return route.fulfill({ json: { jsonrpc: "2.0", id,
          result: encodeFunctionResult({ abi, functionName, result: values[functionName] as never }),
        } });
      } catch { /* Unconfigured reads remain unavailable. */ }
    }
    return route.fulfill({ json: { jsonrpc: "2.0", id, error: { code: -32601, message: "RPC response not configured for this scenario" } } });
  });
}
