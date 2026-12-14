import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const noteId = "0x99bad506d2b462de98c4a9259fc390fc9d39af9bb0c8b3cd3652914b66ec0b3a";
const withdrawalId = "166c8fa7-a020-45ac-90ec-739b0a647fa6";

function lookupRequest(network = "mainnet", burnNoteId = noteId) {
  const url = new URL("/api/xreserve/withdrawal-id", "https://portal.example");
  url.search = new URLSearchParams({ network, burnNoteId }).toString();
  return new Request(url);
}

describe("GET /api/xreserve/withdrawal-id", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses redirect: manual for Cloudflare Workers compatibility and returns valid lookups", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ withdrawal_id: withdrawalId, revision: 12 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(lookupRequest("mainnet", noteId.toUpperCase()));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ withdrawal_id: withdrawalId, revision: 12 });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe(`https://usdcx.mainnet.miden.io/withdrawals/${noteId}.json`);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      cache: "no-store",
      credentials: "omit",
      redirect: "manual",
    });
    expect(console.error).not.toHaveBeenCalled();
  });

  it("passes through 404 when the withdrawal mapping is not published yet", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(lookupRequest("testnet"));

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(fetchMock.mock.calls[0][0]).toBe(`https://usdcx.testnet.miden.io/withdrawals/${noteId}.json`);
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([301, 302, 307, 308, 500, 503])("treats upstream %i as 502 without following redirects or leaking note IDs", async status => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("private upstream body", { status, headers: { location: "https://evil.example/redirect" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(lookupRequest("mainnet"));

    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "Miden withdrawal lookup is unavailable." });
    expect(console.error).toHaveBeenCalledExactlyOnceWith("[xreserve] withdrawal-id lookup failed", {
      environment: "mainnet",
      status,
    });
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).not.toContain(noteId);
    expect(logged).not.toContain("private upstream body");
  });

  it("logs allowlisted error metadata and returns 502 on transport or schema failures", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("network failed for secret payload"));
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(lookupRequest("testnet"));

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Miden withdrawal lookup is unavailable." });
    expect(console.error).toHaveBeenCalledExactlyOnceWith("[xreserve] withdrawal-id lookup failed", {
      environment: "testnet",
      reason: "TypeError",
    });
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).not.toContain(noteId);
    expect(logged).not.toContain("secret payload");
  });

  it("logs ZodError and returns 502 on invalid upstream schema", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ withdrawal_id: "../bad", revision: 1 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(lookupRequest("mainnet"));

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Miden withdrawal lookup is unavailable." });
    expect(console.error).toHaveBeenCalledExactlyOnceWith("[xreserve] withdrawal-id lookup failed", {
      environment: "mainnet",
      reason: "ZodError",
    });
  });

  it("logs unknown reason when a non-Error value is thrown", async () => {
    const fetchMock = vi.fn().mockRejectedValue("unexpected string rejection");
    vi.stubGlobal("fetch", fetchMock);

    const response = await GET(lookupRequest("testnet"));

    expect(response.status).toBe(502);
    expect(console.error).toHaveBeenCalledExactlyOnceWith("[xreserve] withdrawal-id lookup failed", {
      environment: "testnet",
      reason: "unknown",
    });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("unexpected string rejection");
  });
});
