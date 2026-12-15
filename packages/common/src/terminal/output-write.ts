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
  // xterm checks its time budget only between writes. A few bytes can
  // erase an entire viewport, so also bound escape-heavy parser work.
  let start = 0;
  let escape = data.indexOf("\x1b");
  while (start < data.length) {
    let end = start + MAX_WRITE_CHARS;
    for (let count = 0; escape !== -1 && escape < end; count++) {
      if (count === MAX_WRITE_ESCAPES) {
        end = escape;
        break;
      }
      escape = data.indexOf("\x1b", escape + 1);
    }
    if (end >= data.length) break;
    const lastChar = data.charCodeAt(end - 1);
    if (lastChar >= 0xd800 && lastChar <= 0xdbff) end -= 1;
    terminal.write(data.slice(start, end));
    start = end;
  }
  terminal.write(start === 0 ? data : data.slice(start), callback);
}
