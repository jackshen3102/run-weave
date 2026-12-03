import type {
  IBufferRange,
  ILink,
  ILinkProvider,
  Terminal,
} from "@xterm/xterm";
import type { TerminalPanelWorkspace } from "@runweave/shared/terminal/panel";
import {
  collectTerminalFileLinksInWindow,
  type TerminalFileLinkContext,
  type TerminalFileLinkInWindow,
  type TerminalFileLinkWindowInput,
  type TerminalFileLinkWindowLine,
} from "@runweave/shared/terminal/file-link";

/**
 * Thin xterm adapter: reads buffer cells (so wide/combining characters and soft wraps
 * keep their coordinates) and delegates extraction to the shared window function.
 */
export function createTerminalFileLinkProvider(
  terminal: Terminal,
  activate: (
    event: MouseEvent,
    text: string,
    range: IBufferRange,
    context?: TerminalFileLinkContext,
    alternateText?: string,
  ) => void,
  getWorkspace: () => TerminalPanelWorkspace | null,
): ILinkProvider {
  const collect = (lineNumber: number): TerminalFileLinkInWindow[] => {
    const buffer = terminal.buffer.active;
    const lines = new Map<number, TerminalFileLinkWindowLine | undefined>();
    const getLine = (y: number) => {
      if (!lines.has(y)) {
        const line = y >= 0 && y < buffer.length ? buffer.getLine(y) : undefined;
        if (!line) {
          lines.set(y, undefined);
        } else {
          const cells: TerminalFileLinkWindowLine["cells"] = [];
          for (let x = 0; x < line.length; x++) {
            const cell = line.getCell(x);
            if (!cell || cell.getWidth() === 0) continue;
            cells.push({ chars: cell.getChars(), x, width: cell.getWidth() });
          }
          lines.set(y, { cells, isWrapped: line.isWrapped, length: line.length });
        }
      }
      return lines.get(y);
    };
    const row = lineNumber - 1;
    const viewportRow = row - buffer.viewportY;
    const panels = getWorkspace()?.panels ?? [];
    const split = panels.length > 1;
    const regions: Array<Omit<TerminalFileLinkWindowInput, "row" | "getLine" | "split">> = split
      ? panels.flatMap(({ geometry: g }) =>
          g && viewportRow >= g.paneTop && viewportRow < g.paneTop + g.paneHeight
            ? [{
                left: g.paneLeft,
                right: g.paneLeft + g.paneWidth,
                minimumRow: buffer.viewportY + g.paneTop,
                maximumRow: buffer.viewportY + g.paneTop + g.paneHeight - 1,
              }]
            : [],
        )
      : [{ left: 0, right: terminal.cols, minimumRow: 0, maximumRow: buffer.length - 1 }];
    return regions.flatMap((region) =>
      collectTerminalFileLinksInWindow({ ...region, row, getLine, split }),
    );
  };
  const provider: ILinkProvider = {
    provideLinks(lineNumber, callback) {
      const links: ILink[] = collect(lineNumber).map(({ text, start, end }) => {
        const range = { start, end };
        return {
          text,
          range,
          activate: (event, value) => {
            if (terminal.hasSelection()) return;
            // Hover may precede a redraw. Recheck the hit before capturing context.
            const current = collect(range.end.y).find(
              (link) =>
                link.text === value &&
                link.start.x === start.x &&
                link.start.y === start.y &&
                link.end.x === end.x &&
                link.end.y === end.y,
            );
            if (!current) return;
            activate(event, value, range, current.context, current.alternateText);
          },
        };
      });
      callback(links);
    },
  };
  return provider;
}
