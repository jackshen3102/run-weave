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
