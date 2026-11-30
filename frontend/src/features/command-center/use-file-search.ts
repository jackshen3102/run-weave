import { useEffect, useRef, useState } from "react";
import { searchTerminalProjectPreviewFiles } from "../../services/terminal/preview";
import type { CommandCenterFileItem, CommandCenterTabId } from "./types";

const FILE_SEARCH_DEBOUNCE_MS = 120;
const FILE_SEARCH_LIMIT = 24;

export interface UseCommandCenterFileSearchInput {
  open: boolean;
  enabled: boolean;
  activeTab: CommandCenterTabId;
  apiBase: string;
  token: string;
  scope: string;
  projectId: string | null;
  query: string;
}

export interface CommandCenterFileSearchState {
  items: CommandCenterFileItem[];
  loading: boolean;
  error: string | null;
}

export function useCommandCenterFileSearch({
  open,
  enabled,
  activeTab,
  apiBase,
  token,
  scope,
  projectId,
  query,
}: UseCommandCenterFileSearchInput): CommandCenterFileSearchState {
  const [state, setState] = useState<CommandCenterFileSearchState>({
    items: [],
    loading: false,
    error: null,
  });
  const requestIdRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const trimmedQuery = query.trim();
  const shouldFetch =
    open &&
    enabled &&
    Boolean(apiBase && token && projectId) &&
    (activeTab === "files" || (activeTab === "all" && trimmedQuery.length > 0));

  useEffect(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    requestIdRef.current += 1;
    setState({ items: [], loading: false, error: null });
  }, [scope, projectId]);

  useEffect(() => {
    if (!shouldFetch || !projectId) {
      controllerRef.current?.abort();
      controllerRef.current = null;
      setState((current) =>
        current.items.length === 0 && !current.loading && !current.error
          ? current
          : { items: [], loading: false, error: null },
      );
      return;
    }

    const requestId = ++requestIdRef.current;
    const expectedScope = scope;
    const expectedProjectId = projectId;
    setState((current) => ({ ...current, loading: true, error: null }));

    const timerId = window.setTimeout(() => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;

      void searchTerminalProjectPreviewFiles(
        apiBase,
        token,
        expectedProjectId,
        {
          query: trimmedQuery,
          limit: FILE_SEARCH_LIMIT,
          signal: controller.signal,
        },
      )
        .then((response) => {
          if (
            controller.signal.aborted ||
            requestIdRef.current !== requestId
          ) {
            return;
          }
          const items: CommandCenterFileItem[] = response.items.map((item) => ({
            id: `file:${expectedScope}:${expectedProjectId}:${item.path}`,
            kind: "file",
            projectId: expectedProjectId,
            path: item.path,
            basename: item.basename,
            dirname: item.dirname,
            gitStatus: item.gitStatus,
          }));
          setState({ items, loading: false, error: null });
        })
        .catch((error: unknown) => {
          if (
            controller.signal.aborted ||
            requestIdRef.current !== requestId
          ) {
            return;
          }
          setState({
            items: [],
            loading: false,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }, FILE_SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timerId);
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [apiBase, projectId, scope, shouldFetch, token, trimmedQuery]);

  return state;
}
