import { useEffect, useState } from "react";
import { useMemoizedFn } from "ahooks";
import type {
  TerminalFileLinkCandidate,
  TerminalFileLinkErrorCode,
  TerminalFileLinkErrorDetails,
  TerminalFileLinkRequest,
  TerminalFileReference,
} from "@runweave/shared/terminal/file-link";
import { shouldAutoOpenTerminalFileLink } from "@runweave/shared/terminal/file-link";
import { resolveTerminalPreviewFileLink } from "../../../../services/terminal/preview";
import { HttpError } from "../../../../services/http";
import { useTerminalRuntime } from "../../../../features/terminal/queries/provider";
import { Button } from "../../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "../../../ui/dialog";

export interface TerminalPreviewFileLinkIntent extends TerminalFileLinkRequest {
  id: number;
  scope: string;
  projectId: string;
  /** Unjoined upper-row path when a complete extension was extended across a hard wrap (`.ts` + `x`). */
  alternatePath?: string;
}

/** Reasons keyed only by the server `code`; never inferred from the HTTP status. */
const FILE_LINK_ERROR_MESSAGES: Record<TerminalFileLinkErrorCode, string> = {
  terminal_preview_project_context_unavailable:
    "The project context is unavailable. Refresh or check the project settings.",
  terminal_preview_project_not_found: "This project no longer exists.",
  terminal_file_link_session_not_in_project:
    "This terminal does not belong to the project. Refresh and try again.",
  terminal_file_link_panel_context_stale:
    "The terminal pane layout changed. Click the file again.",
  terminal_file_link_panel_not_found:
    "The terminal pane was closed or changed. Click the file again.",
  terminal_file_link_outside_project:
    "The path is outside this project. Open files outside the project with an absolute or ~/ path.",
  terminal_file_link_not_found:
    "File not found in the working directory or anywhere in the project.",
  terminal_file_link_fallback_index_timeout:
    "The project file index is still building and the file was not found yet. Try again shortly.",
  terminal_file_link_invalid_path: "This file path cannot be recognized.",
  terminal_file_link_unsupported_format:
    "Terminal links cannot preview this file format.",
};

interface FileLinkFailure {
  reason: string;
  triedPaths: string[];
}

function describeFailure(
  cause: unknown,
  fallback: (error: unknown) => string,
): FileLinkFailure {
  if (!(cause instanceof HttpError)) return { reason: fallback(cause), triedPaths: [] };
  const details = cause.details as Partial<TerminalFileLinkErrorDetails> | undefined;
  const triedPaths = Array.isArray(details?.triedPaths)
    ? details.triedPaths.filter((item): item is string => typeof item === "string").slice(0, 3)
    : [];
  const mapped =
    cause.code && Object.hasOwn(FILE_LINK_ERROR_MESSAGES, cause.code)
      ? FILE_LINK_ERROR_MESSAGES[cause.code as TerminalFileLinkErrorCode]
      : null;
  // Without a known code, show the server message rather than guessing a cause.
  return { reason: mapped ?? (cause.message || fallback(cause)), triedPaths };
}

function formatReference(reference: TerminalFileReference): string {
  return reference.line
    ? `${reference.path}:${reference.line}${reference.column && reference.column > 1 ? `:${reference.column}` : ""}`
    : reference.path;
}

export function TerminalPreviewFileLink({
  intent,
  onOpen,
  onDone,
  onError,
}: {
  intent: TerminalPreviewFileLinkIntent;
  onOpen: (
    path: string,
    target?: Pick<TerminalFileReference, "line" | "column">,
  ) => void;
  onDone: () => void;
  onError: (error: unknown) => string;
}) {
  const { apiBase, token } = useTerminalRuntime();
  const [candidates, setCandidates] = useState<TerminalFileLinkCandidate[]>([]);
  const [primaryMatched, setPrimaryMatched] = useState(true);
  const [failure, setFailure] = useState<FileLinkFailure | null>(null);
  const [copied, setCopied] = useState(false);
  const hasAlternatePath = Boolean(intent.alternatePath && intent.alternatePath !== intent.path);
  const finish = useMemoizedFn(onDone);
  const reportError = useMemoizedFn(onError);
  const open = useMemoizedFn((candidate: TerminalFileLinkCandidate) => {
    onOpen(candidate.path, intent);
    finish();
  });
  const extractedPath = formatReference(intent);
  const copyPath = useMemoizedFn(() => {
    void navigator.clipboard?.writeText(extractedPath).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  });
  useEffect(() => {
    const controller = new AbortController();
    const baseRequest: TerminalFileLinkRequest = {
      path: intent.path,
      line: intent.line,
      column: intent.column,
      context: intent.context,
      terminalSessionId: intent.terminalSessionId,
      panelId: intent.panelId,
    };
    const requests =
      intent.alternatePath && intent.alternatePath !== intent.path
        ? [baseRequest, { ...baseRequest, path: intent.alternatePath }]
        : [baseRequest];
    void Promise.allSettled(
      requests.map((request) =>
        resolveTerminalPreviewFileLink(apiBase, token, intent.projectId, request, controller.signal),
      ),
    ).then((outcomes) => {
      if (controller.signal.aborted) return;
      const seen = new Set<string>();
      const items: TerminalFileLinkCandidate[] = [];
      let primaryError: unknown = null;
      const primaryFound =
        outcomes[0]?.status === "fulfilled" && outcomes[0].value.candidates.length > 0;
      for (const outcome of outcomes) {
        if (outcome.status === "fulfilled") {
          for (const candidate of outcome.value.candidates) {
            if (seen.has(candidate.absolutePath)) continue;
            seen.add(candidate.absolutePath);
            items.push(candidate);
          }
        } else if (primaryError === null) {
          primaryError = outcome.reason;
        }
      }
      if (!items.length && primaryError !== null) {
        setFailure(describeFailure(primaryError, reportError));
        return;
      }
      // Project-wide name matches and ambiguous extension splits always need confirmation.
      if (shouldAutoOpenTerminalFileLink(items, { ambiguous: hasAlternatePath }) && items[0]) {
        open(items[0]);
      } else {
        setPrimaryMatched(primaryFound);
        setCandidates(items);
      }
    });
    return () => controller.abort();
  }, [apiBase, token, intent, hasAlternatePath, open, reportError]);
  const isBareFilename =
    !intent.path.includes("/") &&
    !intent.path.includes("\\") &&
    !intent.path.startsWith("~");
  const allFallback =
    candidates.length > 0 &&
    candidates.every((candidate) => candidate.matchKind === "project-fallback");
  const mixedFallback =
    !allFallback &&
    candidates.some((candidate) => candidate.matchKind === "project-fallback");
  const alternateOnly = candidates.length > 0 && hasAlternatePath && !primaryMatched;
  const ambiguousSplit = candidates.length > 0 && hasAlternatePath && primaryMatched;
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value) finish();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {failure
              ? "Cannot open file"
              : candidates.length
                ? "Choose a file"
                : "Opening file…"}
          </DialogTitle>
          <DialogDescription className="break-all">
            {extractedPath}
          </DialogDescription>
        </DialogHeader>
        {failure ? (
          <div role="alert" className="space-y-2 text-sm" data-testid="terminal-file-link-error">
            <p className="text-rose-300">{failure.reason}</p>
            <p className="break-all text-slate-400">Extracted path: {extractedPath}</p>
            {failure.triedPaths.length ? (
              <div className="text-slate-400">
                <p>Tried:</p>
                <ul className="list-disc pl-5">
                  {failure.triedPaths.map((item) => (
                    <li key={item} className="break-all font-mono text-xs">{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <Button variant="outline" size="sm" onClick={copyPath}>
              {copied ? "Copied" : "Copy path"}
            </Button>
          </div>
        ) : null}
        {allFallback ? (
          <p className="text-sm text-amber-200">
            {isBareFilename
              ? "This file name has no directory path. Confirm which project file to open."
              : "Not found at the original path. These project files match the file name; confirm which one to open."}
          </p>
        ) : alternateOnly ? (
          <p className="text-sm text-amber-200">
            Not found at the wrapped path. Confirm if you want to open the unjoined single-line path.
          </p>
        ) : ambiguousSplit ? (
          <p className="text-sm text-amber-200">
            This wrapped path could match either the joined or unjoined line. Confirm which file to open.
          </p>
        ) : mixedFallback ? (
          <p className="text-sm text-amber-200">
            Multiple project files share this file name; confirm which one to open.
          </p>
        ) : null}
        {candidates.map((candidate) => (
          <Button
            key={candidate.absolutePath}
            variant="outline"
            className="h-auto justify-start whitespace-normal break-all text-left"
            onClick={() => open(candidate)}
          >
            {candidate.absolutePath}
          </Button>
        ))}
      </DialogContent>
    </Dialog>
  );
}
