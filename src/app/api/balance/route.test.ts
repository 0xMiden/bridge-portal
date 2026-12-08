import { afterEach, expect, it, vi } from "vitest";
import { GET } from "./route";

const evmAddress = "0x1111111111111111111111111111111111111111";
const baseSepoliaUsdc = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const btcAddress = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
const solAddress = "GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB";
const solUsdcMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const nearUsdcContract = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
const read = (asset: string, address: string) =>
  GET(new Request(`http://localhost/api/balance?${new URLSearchParams({ asset, address })}`));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([
  {
    asset: "sepolia:native:native", rpcEnv: "AGGLAYER_SEPOLIA_RPC_URL",
    method: "eth_getBalance", params: [evmAddress, "latest"], result: "0x0", balanceRaw: "0",
  },
  {
    asset: `base-sepolia:erc20:${baseSepoliaUsdc.toLowerCase()}`, rpcEnv: "BASE_SEPOLIA_RPC_URL",
    method: "eth_call", params: [{ to: baseSepoliaUsdc, data: `0x70a08231${evmAddress.slice(2).padStart(64, "0")}` }, "latest"],
    result: "0xf4241", balanceRaw: "1000001",
  },
])("reads the registered EVM asset $asset on its configured chain", async ({ asset, rpcEnv, method, params, result, balanceRaw }) => {
  const rpcUrl = "https://balance-rpc.test";
  vi.stubEnv(rpcEnv, rpcUrl);
  const upstream = vi.fn(async (url: string, request: RequestInit) => {
    expect(url).toBe(rpcUrl);
    expect(JSON.parse(String(request.body))).toMatchObject({ method, params });
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  vi.stubGlobal("fetch", upstream);
  const response = await read(asset, evmAddress);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ balanceRaw });
});

it("allows only bridge assets and addresses valid on their respective chains", async () => {
  const upstream = vi.fn();
  vi.stubGlobal("fetch", upstream);
  expect((await read(`base-sepolia:erc20:${evmAddress}`, evmAddress)).status).toBe(400);
  expect((await read("bitcoin:native:native", "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn")).status).toBe(400);
  expect((await read("solana:native:native", evmAddress)).status).toBe(400);
  expect(upstream).not.toHaveBeenCalled();
});

it("includes Bitcoin mempool spends and credits in the payment address balance", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    expect(url).toBe(`https://mempool.space/api/address/${btcAddress}`);
    return Response.json({
      chain_stats: { funded_txo_sum: 15_000_000, spent_txo_sum: 2_000_000 },
      mempool_stats: { funded_txo_sum: 1_000_000, spent_txo_sum: 1_654_322 },
    });
  }));
  expect(await (await read("bitcoin:native:native", btcAddress)).json()).toEqual({ balanceRaw: "12345678" });
});

it("returns all lamports from Solana's integer balance", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, request: RequestInit) => {
    expect(JSON.parse(String(request.body))).toMatchObject({ method: "getBalance", params: [solAddress, { commitment: "confirmed" }] });
    return new Response('{"jsonrpc":"2.0","id":1,"result":{"value":9007199254740993}}');
  }));
  expect(await (await read("solana:native:native", solAddress)).json()).toEqual({ balanceRaw: "9007199254740993" });
});

it("reads the Solana deposit's associated token account and treats only an absent account as zero", async () => {
  const upstream = vi.fn(async (_url: string, request: RequestInit) => {
    expect(JSON.parse(String(request.body))).toMatchObject({
      method: "getAccountInfo",
      params: ["7woc3ajaGMMXczFYjxon4aQoHH3j126fMUR9c58eHRsK", { encoding: "jsonParsed" }],
    });
    return Response.json({ jsonrpc: "2.0", id: 1, result: { value: null } });
  });
  vi.stubGlobal("fetch", upstream);
  const asset = `solana:spl:${solUsdcMint}`;
  expect(await (await read(asset, solAddress)).json()).toEqual({ balanceRaw: "0" });
  upstream.mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32005 } }));
  expect((await read(asset, solAddress)).status).toBe(502);
  upstream.mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, result: { value: { data: {
    program: "spl-token", parsed: { type: "account", info: { mint: solUsdcMint, owner: solAddress,
      tokenAmount: { amount: "12000001", decimals: 6 } } },
  } } } }));
  expect(await (await read(asset, solAddress)).json()).toEqual({ balanceRaw: "12000001" });
});

it("reads the NEP-141 balance from the configured contract for the requested account", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string, request: RequestInit) => {
    expect(url).toBe("https://rpc.mainnet.fastnear.com");
    const { method, params, id } = JSON.parse(String(request.body));
    expect(method).toBe("query");
    expect(params).toMatchObject({ request_type: "call_function", method_name: "ft_balance_of", account_id: nearUsdcContract });
    expect(JSON.parse(Buffer.from(params.args_base64, "base64").toString())).toEqual({ account_id: "bridge.near" });
    return Response.json({ jsonrpc: "2.0", id, result: { result: [...Buffer.from('"1234567"')] } });
  }));
  expect(await (await read(`near:nep141:${nearUsdcContract}`, "bridge.near")).json()).toEqual({ balanceRaw: "1234567" });
});
