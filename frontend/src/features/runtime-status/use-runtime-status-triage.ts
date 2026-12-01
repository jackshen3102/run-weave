import { useMemoizedFn } from "ahooks";
import { useEffect, useRef, useState } from "react";
import type { RuntimeStatusTriageSnapshot } from "@runweave/shared/runtime-status-triage";
import {
  dismissRuntimeStatusIncident,
  fetchRuntimeStatusTriage,
  snoozeRuntimeStatusIncident,
  triggerRuntimeStatusIncident,
  unsnoozeRuntimeStatusIncident,
} from "../../services/runtime-status-triage";

const POLL_MS = 6_000;

export interface RuntimeStatusTriageController {
  snapshot: RuntimeStatusTriageSnapshot | null;
  supported: boolean;
  error: string | null;
  busyIncidentId: string | null;
  refresh: () => Promise<void>;
  snooze: (incidentId: string, mode: "1h" | "until-recovered") => Promise<void>;
  unsnooze: (incidentId: string) => Promise<void>;
  trigger: (incidentId: string) => Promise<void>;
  dismiss: (incidentId: string) => Promise<void>;
}

export function useRuntimeStatusTriage(
  apiBase: string,
  token: string | null,
  active: boolean,
): RuntimeStatusTriageController {
  const [snapshot, setSnapshot] = useState<RuntimeStatusTriageSnapshot | null>(
    null,
  );
  const [supported, setSupported] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyIncidentId, setBusyIncidentId] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const refresh = useMemoizedFn(async () => {
    if (!token) {
      setSnapshot(null);
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const result = await fetchRuntimeStatusTriage(
        apiBase,
        token,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setSupported(result.supported);
      setSnapshot(result.snapshot);
      setError(null);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "读取自动排查状态失败");
    }
  });

  useEffect(() => {
    setSnapshot(null);
    setSupported(true);
    setError(null);
  }, [apiBase, token]);

  useEffect(() => {
    if (!active || !token) return;
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_MS);
    return () => {
      window.clearInterval(timer);
      abortRef.current?.abort();
    };
  }, [active, token, apiBase, refresh]);

  const runAction = useMemoizedFn(
    async (
      incidentId: string,
      action: (rev: number) => Promise<RuntimeStatusTriageSnapshot>,
    ) => {
      if (!token || !snapshot || busyIncidentId) return;
      setBusyIncidentId(incidentId);
      setError(null);
      try {
        const next = await action(snapshot.revision);
        setSnapshot(next);
      } catch (err) {
        setError(err instanceof Error ? err.message : "操作失败，请重试");
        void refresh();
      } finally {
        setBusyIncidentId(null);
      }
    },
  );

  const snooze = useMemoizedFn(
    async (incidentId: string, mode: "1h" | "until-recovered") => {
      await runAction(incidentId, (rev) =>
        snoozeRuntimeStatusIncident(apiBase, token!, incidentId, mode, rev),
      );
    },
  );

  const unsnooze = useMemoizedFn(async (incidentId: string) => {
    await runAction(incidentId, (rev) =>
      unsnoozeRuntimeStatusIncident(apiBase, token!, incidentId, rev),
    );
  });

  const trigger = useMemoizedFn(async (incidentId: string) => {
    const key = `manual:${incidentId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    await runAction(incidentId, (rev) =>
      triggerRuntimeStatusIncident(apiBase, token!, incidentId, rev, key),
    );
  });

  const dismiss = useMemoizedFn(async (incidentId: string) => {
    await runAction(incidentId, (rev) =>
      dismissRuntimeStatusIncident(apiBase, token!, incidentId, rev),
    );
  });

  return {
    snapshot,
    supported,
    error,
    busyIncidentId,
    refresh,
    snooze,
    unsnooze,
    trigger,
    dismiss,
  };
}
