import { useMemo } from "react";
import type { AttentionSlot } from "@runweave/shared/attention";
import { useConnectionWorkspaceOverview } from "../../connection/workspace-overview";
import { indexAttentionSlotsBySessionId } from "./cleanup-safety";

export function useConnectionAttentionSlots(
  connectionId: string | null,
): Record<string, AttentionSlot> {
  const attentionSnapshot = useConnectionWorkspaceOverview((state) =>
    connectionId ? (state.byConnectionId[connectionId]?.attention ?? null) : null,
  );
  return useMemo(
    () => indexAttentionSlotsBySessionId(attentionSnapshot),
    [attentionSnapshot],
  );
}
