type BellScannerState =
  | "ground"
  | "escape"
  | "osc"
  | "osc_escape"
  | "string"
  | "string_escape";

const MAX_CONTROL_STRING_CHARS = 65_536;

/**
 * Counts standalone BEL (0x07) control characters in a streamed VT/xterm output
 * while ignoring BEL bytes that terminate OSC sequences (e.g. `\x1b]0;title\x07`)
 * or appear inside DCS/SOS/PM/APC control strings across chunk boundaries.
 */
export class TerminalBellScanner {
  private state: BellScannerState = "ground";
  private controlStringLength = 0;

  countBells(chunk: string): number {
    let bellCount = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      const code = chunk.charCodeAt(index);
      switch (this.state) {
        case "ground": {
          if (code === 0x07) {
            bellCount += 1;
          } else if (code === 0x1b) {
            this.state = "escape";
          } else if (code === 0x9d || code === 0x9f) {
            this.state = "osc";
            this.controlStringLength = 0;
          } else if (
            code === 0x90 ||
            code === 0x98 ||
            code === 0x9e
          ) {
            this.state = "string";
            this.controlStringLength = 0;
          }
          break;
        }
        case "escape": {
          if (code === 0x5d || code === 0x5f) {
            // ESC ] -> OSC, ESC _ -> APC (BEL-terminable in xterm/SwiftTerm)
            this.state = "osc";
            this.controlStringLength = 0;
          } else if (
            code === 0x50 || // ESC P -> DCS
            code === 0x58 || // ESC X -> SOS
            code === 0x5e // ESC ^ -> PM
          ) {
            this.state = "string";
            this.controlStringLength = 0;
          } else if (code === 0x1b) {
            this.state = "escape";
          } else if (code === 0x07) {
            bellCount += 1;
            this.state = "ground";
          } else if (code === 0x9d || code === 0x9f) {
            this.state = "osc";
            this.controlStringLength = 0;
          } else if (
            code === 0x90 ||
            code === 0x98 ||
            code === 0x9e
          ) {
            this.state = "string";
            this.controlStringLength = 0;
          } else {
            this.state = "ground";
          }
          break;
        }
        case "osc": {
          if (
            code === 0x07 || // BEL terminates OSC; not an audible/visual bell
            code === 0x9c || // 8-bit ST
            code === 0x18 || // CAN
            code === 0x1a // SUB
          ) {
            this.state = "ground";
            this.controlStringLength = 0;
          } else if (code === 0x1b) {
            this.state = "osc_escape";
          } else {
            this.controlStringLength += 1;
            if (this.controlStringLength >= MAX_CONTROL_STRING_CHARS) {
              this.state = "ground";
              this.controlStringLength = 0;
            }
          }
          break;
        }
        case "osc_escape":
        case "string_escape": {
          if (code === 0x5c) {
            // ESC \ -> ST terminates control string
            this.state = "ground";
            this.controlStringLength = 0;
          } else if (code === 0x5d || code === 0x5f) {
            this.state = "osc";
            this.controlStringLength = 0;
          } else if (
            code === 0x50 ||
            code === 0x58 ||
            code === 0x5e
          ) {
            this.state = "string";
            this.controlStringLength = 0;
          } else if (code === 0x1b) {
            this.state = "escape";
            this.controlStringLength = 0;
          } else if (code === 0x07) {
            bellCount += 1;
            this.state = "ground";
            this.controlStringLength = 0;
          } else {
            this.state = "ground";
            this.controlStringLength = 0;
          }
          break;
        }
        case "string": {
          if (code === 0x9c || code === 0x18 || code === 0x1a) {
            this.state = "ground";
            this.controlStringLength = 0;
          } else if (code === 0x1b) {
            this.state = "string_escape";
          } else {
            this.controlStringLength += 1;
            if (this.controlStringLength >= MAX_CONTROL_STRING_CHARS) {
              this.state = "ground";
              this.controlStringLength = 0;
            }
          }
          break;
        }
      }
    }
    return bellCount;
  }
}
