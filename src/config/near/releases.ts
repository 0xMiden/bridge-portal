import v1 from "./v1.json" with { type: "json" };
import solanaPairs from "./solana.json" with { type: "json" };

// Polygon moved these same six-decimal contracts to the Omni Bridge asset IDs.
const polygonPins = new Map([
  ["mainnet:near-miden-usdcx-to-polygon-usdc", "nep141:pol-0x3c499c542cef5e3811e1192ce70d8cc03d5c3359.omdep.near"],
  ["mainnet:near-miden-usdt-to-polygon-usdt", "nep141:pol-0xc2132d05d31c914a87c6611c10748aeb04b58e8f.omdep.near"],
]);

const v2 = {
  ...v1, version: 2, evidenceDate: "2026-11-19",
  routes: v1.routes.map(route => {
    const assetId = polygonPins.get(route.id);
    return assetId ? { ...route, destination: { ...route.destination, assetId } } : route;
  }),
};

const v4 = {
  ...v2,
  version: 4,
  evidenceDate: "2026-12-02",
  routes: [...v2.routes, ...solanaPairs],
  // The sender can reclaim an unconsumed note after roughly five hours.
  funding: { ...v2.funding, script: "p2ide", reclaimBlocks: 5_200 },
};

// 1Click lists all four assets on NEAR mainnet as NEP-141 tokens, including ETH.
const nearTokens = [
  { miden: "USDCx", symbol: "USDC", decimals: 6, contractId: "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1" },
  { miden: "USDT", symbol: "USDT", decimals: 6, contractId: "usdt.tether-token.near" },
  { miden: "wBTC", symbol: "wBTC", decimals: 8, contractId: "2260fac5e5542a773aa44fbcfedf7c193bc2c599.factory.bridge.near" },
  { miden: "ETH", symbol: "ETH", decimals: 18, contractId: "eth.bridge.near" },
];

export const activeNearRelease = {
  ...v4, version: 5,
  routes: [...v4.routes, ...nearTokens.map(({ miden, symbol, decimals, contractId }) => {
    const source = v4.routes.find(pair => pair.destination.network === "ethereum" && pair.source.symbol === miden)?.source;
    if (!source) throw new Error(`Missing Miden asset for NEAR mainnet: ${miden}`);
    return {
      id: `mainnet:near-miden-${miden.toLowerCase()}-to-near-${symbol.toLowerCase()}`,
      receiveId: `mainnet:near-near-${symbol.toLowerCase()}-to-miden-${miden.toLowerCase()}`,
      source, destination: { network: "near", kind: "nep141", symbol, decimals, contractId, logo: source.logo, assetId: `nep141:${contractId}` },
    };
  })],
};
