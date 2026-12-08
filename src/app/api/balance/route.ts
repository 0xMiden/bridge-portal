import { isExternalAddress } from "../../../bridge/core/accounts";
import { assetKey } from "../../../bridge/core/assets";
import { bridgeRoutes, externalAsset } from "../../../bridge/core/routes";
import { readExternalBalance } from "../../../bridge/external-balances.server";

const assets = new Map(bridgeRoutes.map(externalAsset).filter(asset => asset.kind !== "miden")
  .map(asset => [assetKey(asset), asset]));
const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const asset = assets.get(params.get("asset") ?? "");
  const address = params.get("address") ?? "";
  if (!asset || !isExternalAddress(asset, address)) {
    return Response.json({ error: "Invalid asset or address." }, { status: 400, headers });
  }
  try {
    const amount = await readExternalBalance(asset, address, request.signal);
    return Response.json({ balanceRaw: amount.toString() }, { headers });
  } catch {
    return Response.json({ error: "Unable to read this network's balance." }, { status: 502, headers });
  }
}
