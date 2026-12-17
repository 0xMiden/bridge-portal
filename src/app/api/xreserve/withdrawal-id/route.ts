import { isBridgeEnvironment } from "../../../../config/environment";
import { isBurnNoteId, withdrawalLookupSchema } from "../../../../bridge/providers/xreserve/withdrawal-attempt";

const headers = { "Cache-Control": "no-store" };

/** Some Miden CDN responses omit CORS headers. Serve the public mapping on the portal origin. */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const environment = params.get("network");
  const noteId = params.get("burnNoteId");
  if (!isBridgeEnvironment(environment) || !isBurnNoteId(noteId)) {
    return Response.json({ error: "Invalid burn network or note ID." }, { status: 400, headers });
  }
  const origin = environment === "mainnet"
    ? "https://usdcx.mainnet.miden.io"
    : "https://usdcx.testnet.miden.io";
  const url = `${origin}/withdrawals/${encodeURIComponent(noteId.toLowerCase())}.json`;
  try {
    const response = await fetch(url, {
      cache: "no-store", credentials: "omit", redirect: "manual",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
    });
    if (response.status === 404) return new Response(null, { status: 404, headers });
    if (response.ok) return Response.json(withdrawalLookupSchema.parse(await response.json()), { headers });
    console.error("[xreserve] withdrawal-id lookup failed", { environment, status: response.status });
  } catch (error) {
    // Transport and invalid upstream data are retryable on the next poll.
    console.error("[xreserve] withdrawal-id lookup failed", {
      environment,
      reason: error instanceof Error ? error.name : "unknown",
    });
  }
  return Response.json({ error: "Miden withdrawal lookup is unavailable." }, { status: 502, headers });
}
