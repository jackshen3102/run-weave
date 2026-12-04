import type { HandoffPlanFileCandidate } from "@runweave/shared/terminal/context-handoff";
import { Tooltip } from "../../ui/tooltip";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function PlanFileChecklist({
  files,
  selectedPaths,
  disabled = false,
  onToggle,
}: {
  files: readonly HandoffPlanFileCandidate[];
  selectedPaths: readonly string[];
  disabled?: boolean;
  onToggle: (relativePath: string) => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-1.5">
      {files.map((file) => {
        const checked = selectedPaths.includes(file.relativePath);
        return (
          <Tooltip
            key={file.relativePath}
            align="start"
            className="min-w-0 [&_[role=tooltip]]:max-w-full"
            content={<span className="break-all">{file.absolutePath}</span>}
          >
            <label className="flex w-full min-w-0 cursor-pointer items-center gap-2 text-xs text-slate-200">
              <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={() => onToggle(file.relativePath)}
              />
              <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                {file.relativePath}
              </span>
              <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                {file.source === "mentioned" ? "对话提及" : "最近计划"} ·{" "}
                {formatBytes(file.sizeBytes)}
              </span>
            </label>
          </Tooltip>
        );
      })}
    </div>
  );
}
