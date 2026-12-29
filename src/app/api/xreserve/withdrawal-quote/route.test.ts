import { currentBridgeConfig } from "../../../../config/bridge-config";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "./route";
const input = { recovery: currentBridgeConfig("testnet"),
  network: "arc-testnet", amount: "2", sender: "0x4e6fb40fd2f6a55140df2c42dfb5b7",
  recipient: "0x1122334455667788990011223344556677889900",
};
// Relevant fields from Circle sandbox prepare-withdrawal, 2026-10-14.
const intent = {
  maxFee: "16400", spec: {
    version: 1, sourceDomain: 26, destinationDomain: 26,
    destinationToken: "0x0000000000000000000000003600000000000000000000000000000000000000",
    destinationRecipient: "0x0000000000000000000000001122334455667788990011223344556677889900",
    value: "1983600", hookData: {
      remoteDomain: 10007,
      remoteDepositor: "0x000000000000000000000000000000004e6fb40fd2f6a55140df2c42dfb5b700",
      remoteToken: "0x000000000000000000000000000000004cbdcaffe75f0a317482224dae643600",
      forwardingContractAddress: "0x0000000000000000000000000000000000000000", forwardingCalldata: "0x",
    },
  },
};
const request = (body: unknown = input) => new Request("http://localhost/api/xreserve/withdrawal-quote", { method: "POST", body: JSON.stringify(body) });
beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => undefined));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const sepolia = { ...input, network: "sepolia", amount: "3" };

it("rejects a direct Sepolia request one unit below the minimum before contacting Circle", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect((await POST(request({ ...sepolia, amount: "2.999999" }))).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
});
it("rejects a stale Sepolia deployment before contacting Circle", async () => {
  const recovery = structuredClone(sepolia.recovery);
  recovery.document.version--;
  recovery.id = `testnet:${recovery.document.version}`;
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect((await POST(request({ ...sepolia, recovery }))).status).toBe(409);
  expect(fetch).not.toHaveBeenCalled();
});
it("returns a 60-second direct Sepolia payout at exactly 3 gross USDCx", async () => {
  vi.spyOn(Date, "now").mockReturnValue(1792663940000);
  const payout = {
    maxFee: "2563500",
    spec: { ...intent.spec, destinationDomain: 0, value: "436500",
      destinationToken: "0x0000000000000000000000001c7d4b196cb0c7b01d743fbc6116a902379c7238" },
  };
  const fetch = vi.fn().mockResolvedValue(Response.json({ batches: [{ burnIntents: [payout] }] }));
  vi.stubGlobal("fetch", fetch);
  const response = await POST(request(sepolia));
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toMatchObject({ ...sepolia, fee: "2563500", received: "436500", expiresAt: Date.now() + 60_000 });
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(fetch.mock.calls[0][1].body).batches[0]).toMatchObject({
    valueIncludingFees: "3", finalDestinationDomain: 0, finalDestinationRecipient: payout.spec.destinationRecipient,
    forwardingOptions: { maxFee: "0.300000" },
  });
});
it("returns Circle's net payout and fee without signing or submitting its prepared intent", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ batches: [{ burnIntents: [intent] }] }));
  vi.stubGlobal("fetch", fetch);
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ...input, fee: "16400", received: "1983600" });
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0][0]).toBe("https://xreserve-api-testnet.circle.com/v1/prepare-withdrawal");
  expect(JSON.parse(fetch.mock.calls[0][1].body).batches[0]).toMatchObject({
    remoteDepositor: intent.spec.hookData.remoteDepositor, valueIncludingFees: "2", finalDestinationDomain: 26,
  });
});
it.each([
  { ...intent, maxFee: "16401" },
  { ...intent, maxFee: "2000000", spec: { ...intent.spec, value: "0" } },
  { ...intent, spec: { ...intent.spec, destinationToken: "0x" + "00".repeat(32) } },
  { ...intent, spec: { ...intent.spec, destinationDomain: 0 } },
  { ...intent, spec: { ...intent.spec, destinationRecipient: "0x" + "00".repeat(32) } },
  { ...intent, spec: { ...intent.spec, hookData: { ...intent.spec.hookData, forwardingCalldata: "0x1234" } } },
])("refuses mismatched or unsupported payout terms", async (bad) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ batches: [{ burnIntents: [bad] }] })));
  expect((await POST(request())).status).toBe(502);
});
it.each([
  { name: "numeric fee", value: { ...intent, maxFee: 16400 } },
  { name: "numeric payout", value: { ...intent, spec: { ...intent.spec, value: 1983600 } } },
  { name: "non-string recipient", value: { ...intent, spec: { ...intent.spec, destinationRecipient: false } } },
  { name: "missing hook", value: { ...intent, spec: { ...intent.spec, hookData: null } } },
])("rejects malformed Circle response fields: $name", async ({ value }) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ batches: [{ burnIntents: [value] }] })));
  const response = await POST(request());
  expect(response.status).toBe(502);
  expect(await response.json()).not.toHaveProperty("fee");
});
it.each([
  { batches: [] },
  { batches: [{ burnIntents: [intent, intent] }] },
])("rejects responses that do not contain exactly one prepared withdrawal", async body => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body)));
  expect((await POST(request())).status).toBe(502);
});
it.each([
  { amount: 2 },
  { network: "miden-testnet" },
  { recipient: null },
])("rejects malformed withdrawal input before contacting Circle: %j", async invalid => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect((await POST(request({ ...input, ...invalid }))).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
});
it("does not turn an upstream outage into a zero-fee quote", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Unavailable", { status: 503 })));
  const response = await POST(request());
  expect(response.status).toBe(502);
  expect(await response.json()).not.toHaveProperty("fee");
});
