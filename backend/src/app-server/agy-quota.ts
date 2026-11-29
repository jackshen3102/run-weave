import { settingText } from "@runweave/config-node";
import { resolveAgyAuthEnvironment } from "@runweave/config-node/agy";
import { discoverAppServer } from "@runweave/config-node/app-server/discovery";
import { emptyAgyQuota, parseAgyQuotaSnapshot, type AgyQuotaSnapshot } from "@runweave/shared/app-server/agy-quota";

function withAgyAuthDiagnostics(snapshot: AgyQuotaSnapshot): AgyQuotaSnapshot {
  if (snapshot.authMode && snapshot.effectiveAuthSource) return snapshot;
  try {
    const { authMode, effectiveAuthSource } = resolveAgyAuthEnvironment();
    return {
      ...snapshot,
      authMode: snapshot.authMode ?? authMode,
      effectiveAuthSource: snapshot.effectiveAuthSource ?? effectiveAuthSource,
    };
  } catch {
    return snapshot;
  }
}

/** Forward only the normalized quota contract from App Server. */
export async function readAgyQuota(force: boolean, signal: AbortSignal): Promise<AgyQuotaSnapshot> {
  try {
    if (settingText("appServer.discovery")?.trim() === "disabled") return withAgyAuthDiagnostics(emptyAgyQuota("unavailable"));
    const connection = await discoverAppServer({ env: process.env });
    if (!connection) return withAgyAuthDiagnostics(emptyAgyQuota("unavailable"));
    const response = await fetch(`${connection.baseUrl}/agy/quota${force ? "?refresh=1" : ""}`, {
      signal, redirect: "error", headers: { Authorization: `Bearer ${connection.token}` },
    });
    if (response.status === 404) return withAgyAuthDiagnostics(emptyAgyQuota("incompatible"));
    if (!response.ok) return withAgyAuthDiagnostics(emptyAgyQuota("unavailable"));
    return withAgyAuthDiagnostics(parseAgyQuotaSnapshot(await response.json()) ?? emptyAgyQuota("incompatible"));
  } catch {
    return withAgyAuthDiagnostics(emptyAgyQuota("unavailable"));
  }
}
