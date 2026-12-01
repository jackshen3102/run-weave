import { delay } from "./internals";

export async function waitForZshPrompt(
  operationId: string,
  readPromptOperation: () => Promise<{ stdout: string }>,
): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const result = await readPromptOperation();
    if (result.stdout.trim() === operationId) return;
    await delay(250);
  }
  throw new Error("Timed out waiting for the terminal zsh prompt before Agent launch");
}
