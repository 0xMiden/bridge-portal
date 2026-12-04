import type { Activity } from "./core/models";
import { isEvmAsset } from "./core/assets";
import { bridgeProviders } from "./providers/registry";

export async function observeActivity(activity: Activity, signal: AbortSignal, refresh = false) {
  const { flows } = await bridgeProviders[activity.provider].load();
  if (signal.aborted) return null;
  const monitor = flows[activity.mode].monitor;
  if (!monitor.canPoll(activity, refresh)) return null;
  const observation = await monitor.observe(activity, signal);
  if (signal.aborted) return null;
  const { patch } = observation;
  const evmSourceEvidence = activity.provider === "near" && isEvmAsset(activity.routeSnapshot?.source) &&
    patch.sourceTxHash && patch.near && (patch.near.finalizedEvmTxHash || patch.sourceOriginalTxHash);
  // Source evidence carries its hash and replacement identity into the receipt merge.
  return {
    ...observation,
    patch: Object.fromEntries(
      Object.entries(patch).filter(
        ([key, value]) => value !== undefined && (value !== activity[key as keyof Activity] ||
          evmSourceEvidence && (key === "sourceTxHash" || key === "sourceOriginalTxHash" || key === "failureLeg")),
      ),
    ) as Partial<Activity>,
  };
}
