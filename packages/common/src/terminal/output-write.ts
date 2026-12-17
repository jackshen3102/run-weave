interface TerminalWriter {
  write(data: string, callback?: () => void): void;
}

const MAX_WRITE_CHARS = 16 * 1024;
const MAX_WRITE_ESCAPES = 128;

export function writeTerminalOutput(
  terminal: TerminalWriter,
  data: string,
  callback: () => void,
): void {
  // xterm checks its time budget only between writes. Both ESC [ and
  // single-character CSI can erase a viewport, so share one budget.
  let start = 0;
  while (data.length - start > MAX_WRITE_ESCAPES) {
    let end = Math.min(start + MAX_WRITE_CHARS, data.length);
    let escapes = 0;
    for (let i = start; i < end; i++) {
      const code = data.charCodeAt(i);
      if (code !== 0x1b && code !== 0x9b) continue;
      if (++escapes > MAX_WRITE_ESCAPES) {
        end = i;
        break;
      }
    }
    if (end >= data.length) break;
    const lastChar = data.charCodeAt(end - 1);
    if (lastChar >= 0xd800 && lastChar <= 0xdbff) end -= 1;
    terminal.write(data.slice(start, end));
    start = end;
  }
  terminal.write(start === 0 ? data : data.slice(start), callback);
}
