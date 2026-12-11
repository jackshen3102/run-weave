interface TerminalWriter {
  write(data: string, callback?: () => void): void;
}

const MAX_WRITE_CHARS = 16 * 1024;

export function writeTerminalOutput(
  terminal: TerminalWriter,
  data: string,
  callback: () => void,
): void {
  // xterm yields between queued writes. Queue every piece in order and
  // complete the logical write only after the last piece is parsed.
  let start = 0;
  while (data.length - start > MAX_WRITE_CHARS) {
    let end = start + MAX_WRITE_CHARS;
    const lastChar = data.charCodeAt(end - 1);
    if (lastChar >= 0xd800 && lastChar <= 0xdbff) end -= 1;
    terminal.write(data.slice(start, end));
    start = end;
  }
  terminal.write(start === 0 ? data : data.slice(start), callback);
}
