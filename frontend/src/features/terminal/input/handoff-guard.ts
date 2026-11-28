/** Synchronous admission through the existing surface draft owner. */
export const HANDOFF_INPUT_EVENT = "runweave:handoff-input";
export interface HandoffInputGuard {
  apiBase: string;
  terminalSessionId: string;
  panelId: string | null;
  message?: string;
  release?: () => void;
}
export function claimHandoffInput(
  target: Pick<HandoffInputGuard, "apiBase" | "terminalSessionId" | "panelId">,
): () => void {
  const detail: HandoffInputGuard = { ...target };
  window.dispatchEvent(new CustomEvent(HANDOFF_INPUT_EVENT, { detail }));
  if (!detail.release)
    throw new Error(detail.message ?? "终端输入尚未就绪，请在终端中继续。");
  return detail.release;
}

export const SIDE_CHAT_DRAFT_INSERT_EVENT = "runweave:side-chat-draft-insert";
export interface SideChatDraftInsertDetail {
  apiBase: string;
  terminalSessionId: string;
  panelId: string | null;
  text: string;
  handled?: boolean;
}
export function insertSideChatDraft(
  target: Pick<
    SideChatDraftInsertDetail,
    "apiBase" | "terminalSessionId" | "panelId" | "text"
  >,
): boolean {
  const detail: SideChatDraftInsertDetail = { ...target };
  window.dispatchEvent(
    new CustomEvent(SIDE_CHAT_DRAFT_INSERT_EVENT, { detail }),
  );
  return detail.handled === true;
}
