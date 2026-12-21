import { afterEach, expect, it, vi } from "vitest";
import { createActivity } from "../../../app/lib/bridge-presentation";
import { activityPersistence, loadStoredActivities, saveActivities } from "../../../app/lib/bridge-persistence";
import { GET as getWithdrawalId } from "../../../app/api/xreserve/withdrawal-id/route";
import { activityDetailFor } from "../../../app/lib/activity-detail-presentation";
import { ActivityStore, applyActivityPatch } from "../../activity";
import { findBridgeRoute } from "../../core/routes";
import type { Activity } from "../../core/models";
import { observeActivity } from "../../tracking";

const note = "0x99bad506d2b462de98c4a9259fc390fc9d39af9bb0c8b3cd3652914b66ec0b3a";
const firstId = "166c8fa7-a020-45ac-90ec-739b0a647fa6";
const secondId = "7442076e-e12a-42e5-bc42-e0b85ec50930";
const payout = `0x${"bc".repeat(32)}` as const;
const withdrawal = createActivity(findBridgeRoute("xreserve-usdc-to-arc")!, "2", {
  xreserveNoteId: note.toUpperCase(), sourceTxHash: `0x${"ab".repeat(32)}`, status: "source_finality",
});
const lookup = (id: string | null, revision: number) => Response.json({ withdrawal_id: id, revision });
const observe = (activity: Activity) => observeActivity(activity, new AbortController().signal);
async function refresh(activity: Activity) {
  const observation = await observe(activity);
  expect(observation).not.toBeNull();
  return applyActivityPatch(activity, observation!.patch);
}
afterEach(() => vi.unstubAllGlobals());

it.each([
  { routeId: "xreserve-usdc-to-arc", network: "testnet", circleHost: "xreserve-api-testnet", status: "confirmed" },
  { routeId: "mainnet:xreserve:base:send", network: "mainnet", circleHost: "xreserve-api", status: "finalized" },
])("resolves the $network burn note and stops at the first $status payout", async ({ routeId, network, circleHost, status }) => {
  const mappingUrl = `https://usdcx.${network}.miden.io/withdrawals/${note}.json`;
  const circleUrl = `https://${circleHost}.circle.com/v1/withdrawal/${firstId}`;
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(lookup(null, 256))
    .mockResolvedValueOnce(lookup(firstId, 257))
    .mockResolvedValueOnce(Response.json({ status, transactionHash: payout }));
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/xreserve/withdrawal-id?")) {
      return getWithdrawalId(new Request(new URL(url, "https://portal.example"), init));
    }
    return fetchMock(url, init);
  });
  let activity = createActivity(findBridgeRoute(routeId)!, "2", {
    xreserveNoteId: withdrawal.xreserveNoteId, xreserveBurnStatus: "confirmed",
    sourceTxHash: network === "mainnet" ? withdrawal.sourceTxHash : undefined,
    xreserveWithdrawalReceivedEstimate: "1980000", status: "source_finality",
  });
  activity = await refresh(activity);
  expect(activity.status).toBe("source_finality");
  activity = await refresh(activity);
  expect(activity.status).toBe("source_finality");
  activity = await refresh(activity);
  expect(activityDetailFor(activity).receipt).toMatchObject({
    pending: false, destinationHash: payout, receivedAmount: "1.98", receivedLabel: "Estimated received",
  });
  expect(await observe(activity)).toBeNull();
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([mappingUrl, mappingUrl, mappingUrl, circleUrl]);
});

it.each(["expired", "failed"])("keeps a Circle attempt marked %s open for a replacement", async status => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(lookup(firstId, 2))
    .mockResolvedValueOnce(Response.json({ status }))
    .mockResolvedValueOnce(lookup(secondId, 3))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(lookup(secondId, 3))
    .mockResolvedValueOnce(Response.json({ status: "created" }));
  vi.stubGlobal("fetch", fetchMock);
  const attempted = await refresh(withdrawal);
  expect(activityDetailFor(attempted).receipt.status?.label).toMatch(new RegExp(status, "i"));
  const replacement = await refresh(attempted);
  expect(replacement.xreserveWithdrawal).toEqual({ id: secondId, revision: 3 });
  expect(activityDetailFor(replacement).receipt.destinationLink.available).toBe(false);
  expect(replacement.destinationTxAt).toBeUndefined();
  const received = await refresh(replacement);
  expect(received.xreserveWithdrawal?.status).toBe("created");
  expect(received.status).not.toBe("complete");
});

it.each(["expired", "failed"] as const)("keeps a confirmed payout complete when a late %s observation arrives for the same ID", status => {
  const attempt = { id: firstId, revision: 1 };
  const confirmed = applyActivityPatch(withdrawal, { xreserveWithdrawal: { ...attempt, status: "confirmed", transactionHash: payout } });
  const current = applyActivityPatch(confirmed, { xreserveWithdrawal: { ...attempt, status } });
  expect(current).toMatchObject({ status: "complete", xreserveWithdrawal: { status: "confirmed" }, destinationTxHash: payout });
});

it("rejects older and conflicting mappings and late finality from a superseded ID across tabs", async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(lookup(firstId, 1))
    .mockResolvedValueOnce(Response.json({ status: "finalized", transactionHash: payout }))
    .mockResolvedValueOnce(lookup(secondId, 2))
    .mockResolvedValueOnce(Response.json({ status: "verified" }))
    .mockResolvedValueOnce(lookup(firstId, 1))
    .mockResolvedValueOnce(lookup(firstId, 2))
    .mockResolvedValueOnce(lookup(secondId, 3))
    .mockResolvedValueOnce(Response.json({ status: "created" }));
  vi.stubGlobal("fetch", fetchMock);
  const storage = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  } });
  saveActivities([withdrawal]);
  const slowTab = new ActivityStore(activityPersistence);
  const otherTab = new ActivityStore(activityPersistence);
  await slowTab.sync();
  await otherTab.sync();
  const late = await observe(withdrawal);
  otherTab.patch(withdrawal.id, (await observe(withdrawal))!.patch);
  await otherTab.sync();
  slowTab.patch(withdrawal.id, late!.patch);
  await slowTab.sync();
  let [current] = loadStoredActivities();
  for (let i = 0; i < 3; i++) current = await refresh(current);
  expect(fetchMock).toHaveBeenCalledTimes(8);
  expect(current.xreserveWithdrawal).toEqual({ id: secondId, revision: 3, status: "verified" });
  expect(activityDetailFor(current).receipt).toMatchObject({ pending: true, destinationLink: { available: false } });
  expect(current.destinationTxAt).toBeUndefined();
});

it("preserves verified progress on invalid upstream data and waits for a new ID at a newer null revision", async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(lookup(firstId, 9))
    .mockResolvedValueOnce(Response.json({ status: "verified" }))
    .mockResolvedValueOnce(lookup("../invalid", 10))
    .mockResolvedValueOnce(lookup(firstId, 9))
    .mockResolvedValueOnce(Response.json({ withdrawalId: secondId, status: "finalized" }))
    .mockResolvedValueOnce(lookup(null, 11))
    .mockResolvedValueOnce(lookup(firstId, 10));
  vi.stubGlobal("fetch", fetchMock);
  let current = await refresh(withdrawal);
  for (let i = 0; i < 2; i++) {
    const result = await observe(current);
    expect(result?.warning).toBeTruthy();
    current = applyActivityPatch(current, result!.patch);
    expect(current.xreserveWithdrawal).toEqual({ id: firstId, revision: 9, status: "verified" });
  }
  current = await refresh(await refresh(current));
  expect(current.xreserveWithdrawal).toEqual({ id: null, revision: 11 });
  expect(current.status).toBe("source_finality");
  expect(fetchMock).toHaveBeenCalledTimes(7);
});

it("leaves a hash-only legacy receipt available without using its transaction hash as a note ID", async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const legacy = { ...withdrawal, xreserveNoteId: undefined };
  expect(await observe(legacy)).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(activityDetailFor(legacy).progress.kind).toBe("manual");
});

it.each(["mainnet", "testnet"])("rejects %s mapping redirects without following them on Workers", async network => {
  const upstream = vi.fn().mockResolvedValue(Response.redirect("https://other.example/withdrawal", 302));
  vi.stubGlobal("fetch", upstream);
  const url = `https://portal.example/api/xreserve/withdrawal-id?network=${network}&burnNoteId=${note}`;
  const response = await getWithdrawalId(new Request(url));

  expect(upstream).toHaveBeenCalledExactlyOnceWith(
    `https://usdcx.${network}.miden.io/withdrawals/${note}.json`,
    expect.objectContaining({ redirect: "manual" }),
  );
  expect(response.status).toBe(502);
  expect(response.headers.has("location")).toBe(false);
});

it.each([["devnet", note], ["mainnet", "short-id"]])("rejects an invalid lookup before contacting Miden", async (network, burnNoteId) => {
  const upstream = vi.fn();
  vi.stubGlobal("fetch", upstream);
  const url = new URL("/api/xreserve/withdrawal-id", "https://portal.example");
  url.search = new URLSearchParams({ network, burnNoteId }).toString();
  expect((await getWithdrawalId(new Request(url))).status).toBe(400);
  expect(upstream).not.toHaveBeenCalled();
});
