import { useEffect, useRef } from "react";
import { useMemoizedFn } from "ahooks";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import {
  matchesCodeReviewSourceThread,
  type CodeReviewKind,
  type CodeReviewPage,
  type CreateCodeReviewRequest,
} from "@runweave/shared/terminal/code-review";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import { closeCodeReview, createCodeReview, getCodeReview, getPlanReviewCandidates, listCodeReviews } from "../../../services/terminal/code-review";
import { HttpError } from "../../../services/http";
import { useTerminalRuntime } from "./provider";
import { terminalQueryKeys } from "./keys";
import { EMPTY_TERMINAL_SESSIONS, useTerminalSessionsQuery } from "./workspace";
import { useTerminalWorkspaceStore } from "../state/workspace-store";

interface ActionState { pending: boolean; error: string | null; request: CreateCodeReviewRequest; sourceThreadId?: string | null }
const useActions = create<{ states: Record<string, ActionState>; put: (key: string, value: ActionState) => void }>((set) => ({
  states: {}, put: (key, value) => set((state) => ({ states: { ...state.states, [key]: value } })),
}));
const listKey = (scope: string, id: string | null) => [...terminalQueryKeys.all(scope), "code-reviews", id];
export function selectCodeReviewsForCurrentThread(page: CodeReviewPage | undefined) {
  const allRuns = page?.runs ?? [];
  const hasTarget = page?.target != null;
  const currentThreadId = page?.target?.expectedTarget.threadId ?? null;
  const threadRuns = hasTarget
    ? allRuns.filter((run) => matchesCodeReviewSourceThread(run, currentThreadId))
    : allRuns;
  return { allRuns, threadRuns, currentThreadId, hasTarget };
}
export const codeReviewError = (error: unknown) => error instanceof HttpError && [404, 501].includes(error.status)
  ? "此电脑尚不支持代码 Review" : error instanceof Error ? error.message : String(error);
export function useCodeReviewActionState(id: string | null, kind: CodeReviewKind = "code") {
  const { scope } = useTerminalRuntime();
  return useActions((state) => state.states[JSON.stringify([scope, id, kind])]);
}
export function usePlanReviewCandidates(id: string | null, enabled: boolean) {
  const { scope, apiBase, token, onAuthExpired } = useTerminalRuntime();
  const query = useQuery({
    queryKey: [...terminalQueryKeys.all(scope), "plan-review-candidates", id],
    queryFn: ({ signal }) => getPlanReviewCandidates(apiBase, token, id!, signal),
    enabled: Boolean(id && enabled),
    retry: false,
    staleTime: 0,
  });
  useEffect(() => {
    if (query.error instanceof HttpError && query.error.status === 401) onAuthExpired?.();
  }, [query.error, onAuthExpired]);
  return query;
}
export function useStartCodeReview(session: TerminalSessionListItem | null) {
  const runtime = useTerminalRuntime();
  const client = useQueryClient();
  return useMemoizedFn(async (options?: {
    kind?: CodeReviewKind;
    planFilePaths?: string[];
    profileId?: string;
    provider?: "codex" | "agy";
    heterogeneous?: boolean;
  }) => {
    if (!session) return;
    const { scope, apiBase, token, onAuthExpired } = runtime;
    const id = session.terminalSessionId;
    const kind: CodeReviewKind = options?.kind ?? "code";
    const key = JSON.stringify([scope, id, kind]);
    const old = useActions.getState().states[key];
    if (old?.pending) return;
    const activePanelId =
      useTerminalWorkspaceStore.getState().activePanelIdBySessionId[id] ??
      session.activePanelId ??
      null;
    const cachedPage = client.getQueryData<CodeReviewPage>([...listKey(scope, id), activePanelId ?? null]);
    const sourceThreadId = cachedPage?.target?.expectedTarget.threadId;
    const request: CreateCodeReviewRequest = {
      requestId: crypto.randomUUID(),
      ...(activePanelId ? { panelId: activePanelId } : {}),
      ...(kind === "plan"
        ? {
            kind: "plan",
            planFilePaths: options?.planFilePaths,
          }
        : {}),
      ...(options?.profileId ? { profileId: options.profileId } : {}),
      ...(options?.provider ? { provider: options.provider } : {}),
      ...(options?.heterogeneous !== undefined
        ? { heterogeneous: options.heterogeneous }
        : {}),
    };
    const put = useActions.getState().put;
    put(key, { pending: true, error: null, request, sourceThreadId });
    try {
      let created;
      try { created = await createCodeReview(apiBase, token, id, request); }
      catch (error) {
        // Retry one lost transport response with the same operation identity.
        if (error instanceof HttpError) throw error;
        created = await createCodeReview(apiBase, token, id, request);
      }
      put(key, { pending: false, error: null, request, sourceThreadId: created.sourceThreadId ?? sourceThreadId });
      await Promise.all([client.invalidateQueries({ queryKey: listKey(scope, id) }), client.invalidateQueries({ queryKey: terminalQueryKeys.sessions(scope) })]);
    } catch (error) {
      put(key, { pending: false, error: codeReviewError(error), request, sourceThreadId });
      if (error instanceof HttpError && error.status === 401) onAuthExpired?.();
    }
  });
}
export function useCodeReviews(id: string | null, poll = true) {
  const { scope, apiBase, token, onAuthExpired } = useTerminalRuntime();
  const sessions = useTerminalSessionsQuery().data ?? EMPTY_TERMINAL_SESSIONS;
  const session = id ? (sessions.find((item) => item.terminalSessionId === id) ?? null) : null;
  const { activePanelId, panel } = useTerminalWorkspaceStore(
    useShallow((state) => {
      if (!id) return { activePanelId: null, panel: undefined };
      const workspace = state.panelWorkspaceBySessionId[id];
      const resolvedPanelId =
        state.activePanelIdBySessionId[id] ??
        workspace?.activePanelId ??
        null;
      const matchedPanel = resolvedPanelId
        ? workspace?.panels.find((item) => item.panelId === resolvedPanelId)
        : undefined;
      return { activePanelId: resolvedPanelId, panel: matchedPanel };
    }),
  );
  const effectivePanelId = activePanelId ?? session?.activePanelId ?? null;
  const owner = panel ?? ((session?.panelCount ?? 0) <= 1 ? session : null);
  const threadSignal = id
    ? [
        id,
        effectivePanelId ?? "",
        panel?.codexContext?.closed ? "closed" : (panel?.codexContext?.primaryThreadId ?? ""),
        owner?.threadId ?? "",
        owner?.lastThreadId ?? "",
        owner?.terminalState?.state ?? "",
      ].join("|")
    : null;
  const query = useQuery({
    queryKey: [...listKey(scope, id), effectivePanelId ?? null],
    queryFn: ({ signal }) => listCodeReviews(apiBase, token, id!, signal, undefined, undefined, effectivePanelId),
    enabled: !!id, retry: false, staleTime: 3000,
    refetchInterval: (query) => poll && !(query.state.error instanceof HttpError && [404, 501].includes(query.state.error.status)) ? 5000 : false,
    refetchIntervalInBackground: false });
  const triggerRefetch = useMemoizedFn(() => {
    void query.refetch();
  });
  const previousSignalRef = useRef<{ id: string | null; signal: string | null }>({ id, signal: threadSignal });
  useEffect(() => {
    const previous = previousSignalRef.current;
    previousSignalRef.current = { id, signal: threadSignal };
    if (poll && id && previous.id === id && previous.signal !== null && previous.signal !== threadSignal) {
      triggerRefetch();
    }
  }, [poll, id, threadSignal, triggerRefetch]);
  useEffect(() => { if (query.error instanceof HttpError && query.error.status === 401) onAuthExpired?.(); }, [query.error, onAuthExpired]);
  return query;
}
export function useCodeReviewDetail(id: string | null) {
  const { scope, apiBase, token } = useTerminalRuntime();
  return useQuery({ queryKey: [...terminalQueryKeys.all(scope), "code-review", id],
    queryFn: ({ signal }) => getCodeReview(apiBase, token, id!, signal), enabled: !!id, retry: false,
    refetchInterval: (query) => {
      const run = query.state.data?.run;
      return query.state.error || (run && !["preparing", "starting", "reviewing"].includes(run.phase) && !["pending", "writing"].includes(run.delivery)) ? false : 5000;
    } });
}
export function useCloseCodeReview(sessionId: string | null) {
  const { scope, apiBase, token, onAuthExpired } = useTerminalRuntime();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (reviewId: string) => closeCodeReview(apiBase, token, reviewId),
    onSuccess: (run) => {
      client.setQueriesData<CodeReviewPage>({ queryKey: listKey(scope, sessionId) }, (page) => page ? {
        ...page, runs: page.runs.map((item) => item.caseId === run.caseId ? { ...item, caseStatus: run.caseStatus } : item),
      } : page);
      void client.invalidateQueries({ queryKey: listKey(scope, sessionId) });
      void client.invalidateQueries({ queryKey: [...terminalQueryKeys.all(scope), "code-review"] });
    },
    onError: (error) => { if (error instanceof HttpError && error.status === 401) onAuthExpired?.(); },
  });
}
