import { useEffect } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import type {
  CloseTerminalSessionChildSummary,
  CreateTerminalTaskRequest,
  DeliverTaskDispatchNowRequest,
  TerminalTask,
} from "@runweave/shared/terminal/task";
import { HttpError } from "../../../services/http";
import {
  createTerminalTask,
  deliverTaskDispatchNow,
  getTaskDispatchReceipt,
  listTerminalTasks,
} from "../../../services/terminal/tasks";
import { terminalQueryKeys } from "./keys";
import { useTerminalRuntime } from "./provider";

export const EMPTY_TERMINAL_TASKS: TerminalTask[] = [];

async function queryTerminalSubtasks(
  apiBase: string,
  token: string,
  signal?: AbortSignal,
): Promise<TerminalTask[]> {
  try {
    return await listTerminalTasks(
      apiBase,
      token,
      { deliverToSource: true },
      signal,
    );
  } catch (error) {
    if (error instanceof HttpError && [404, 501].includes(error.status)) {
      return EMPTY_TERMINAL_TASKS;
    }
    throw error;
  }
}

export function fetchTerminalSubtasks(
  queryClient: QueryClient,
  scope: string,
  apiBase: string,
  token: string,
): Promise<TerminalTask[]> {
  return queryClient.fetchQuery({
    queryKey: terminalQueryKeys.tasks(scope),
    queryFn: ({ signal }) => queryTerminalSubtasks(apiBase, token, signal),
    staleTime: 0,
    retry: false,
  });
}

export function selectLiveChildSubtaskSnapshots(
  tasks: readonly TerminalTask[],
  sessions: readonly TerminalSessionListItem[],
  parentSessionId: string,
): CloseTerminalSessionChildSummary[] {
  const liveSessionIds = new Set(
    sessions.map((item) => item.terminalSessionId),
  );
  return tasks
    .filter((task) => {
      if (
        task.deliverToSource !== true ||
        task.sourceTerminalSessionId !== parentSessionId ||
        !task.terminalSessionId
      ) {
        return false;
      }
      if (task.terminalSessionAlive === true) return true;
      if (task.terminalSessionAlive === false) return false;
      return liveSessionIds.size > 0
        ? liveSessionIds.has(task.terminalSessionId)
        : true;
    })
    .map((task) => ({
      taskId: task.taskId,
      terminalSessionId: task.terminalSessionId!,
      control: task.control,
      goal: task.goal,
      phase: task.phase,
    }));
}

export function useTerminalSubtasksQuery(enabled = true) {
  const { scope, apiBase, token, onAuthExpired } = useTerminalRuntime();
  const query = useQuery({
    queryKey: terminalQueryKeys.tasks(scope),
    enabled: Boolean(enabled && apiBase && token),
    queryFn: ({ signal }) => queryTerminalSubtasks(apiBase, token, signal),
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    retry: false,
  });

  useEffect(() => {
    if (query.error instanceof HttpError && query.error.status === 401) {
      onAuthExpired?.();
    }
  }, [query.error, onAuthExpired]);

  return query;
}

export function useTaskDispatchReceiptQuery(
  taskId: string | null,
  dispatchId: string | null,
  enabled = true,
) {
  const { scope, apiBase, token, onAuthExpired } = useTerminalRuntime();
  const query = useQuery({
    queryKey: terminalQueryKeys.taskDispatchReceipt(
      scope,
      taskId ?? "",
      dispatchId ?? "",
    ),
    enabled: Boolean(enabled && apiBase && token && taskId && dispatchId),
    queryFn: ({ signal }) =>
      getTaskDispatchReceipt(apiBase, token, taskId!, dispatchId!, signal),
    staleTime: 10_000,
    retry: false,
  });

  useEffect(() => {
    if (query.error instanceof HttpError && query.error.status === 401) {
      onAuthExpired?.();
    }
  }, [query.error, onAuthExpired]);

  return query;
}

export function useCreateTerminalSubtaskMutation() {
  const { scope, apiBase, token, onAuthExpired } = useTerminalRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: CreateTerminalTaskRequest) =>
      createTerminalTask(apiBase, token, payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: terminalQueryKeys.tasks(scope),
      });
      void queryClient.invalidateQueries({
        queryKey: terminalQueryKeys.sessions(scope),
      });
    },
    onError: (error) => {
      if (error instanceof HttpError && error.status === 401) {
        onAuthExpired?.();
      }
    },
  });
}

export function useDeliverTaskDispatchNowMutation() {
  const { scope, apiBase, token, onAuthExpired } = useTerminalRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      taskId: string;
      dispatchId: string;
      payload?: DeliverTaskDispatchNowRequest;
    }) =>
      deliverTaskDispatchNow(
        apiBase,
        token,
        input.taskId,
        input.dispatchId,
        input.payload,
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: terminalQueryKeys.tasks(scope),
      });
    },
    onError: (error) => {
      if (error instanceof HttpError && error.status === 401) {
        onAuthExpired?.();
      }
    },
  });
}
