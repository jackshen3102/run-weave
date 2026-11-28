import { fileToBase64, shellQuote } from "@runweave/common/terminal";
import { TERMINAL_CLIPBOARD_FILE_MAX_BYTES } from "@runweave/shared/terminal/input";
import { createTerminalSessionClipboardFile } from "../../../services/terminal/sessions";

export async function uploadRemoteClipboardFiles(params: {
  apiBase: string;
  token: string;
  terminalSessionId: string;
  files: File[];
}): Promise<string> {
  const remotePaths: string[] = [];
  for (const file of params.files) {
    if (file.size > TERMINAL_CLIPBOARD_FILE_MAX_BYTES) {
      throw new Error(`文件 ${file.name || "附件"} 超过 100 MiB 限制`);
    }
    const dataBase64 = await fileToBase64(file);
    const uploaded = await createTerminalSessionClipboardFile(
      params.apiBase,
      params.token,
      params.terminalSessionId,
      {
        fileName: file.name || "clipboard-file",
        dataBase64,
      },
      AbortSignal.timeout(30_000),
    );
    remotePaths.push(shellQuote(uploaded.filePath));
  }
  return remotePaths.join(" ");
}
