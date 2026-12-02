import type {
  AppServerThreadDetail,
  AppServerThreadDetailResponse,
  AppServerThreadRef,
} from "@runweave/shared/app-server-events";
import type { AgentProviderId } from "@runweave/shared/agent-providers";
import type {
  ConversationContent,
  ConversationSessionMetrics,
} from "@runweave/shared/terminal/conversation";

export type AppServerConversationThread = Pick<
  AppServerThreadRef,
  "agent" | "threadId" | "pi"
> &
  Partial<Pick<AppServerThreadRef, "cwd">>;

export interface AppServerConversationReadResult {
  partial: boolean;
  turns: ConversationContent["turns"];
  sessionMetrics?: ConversationSessionMetrics;
  signature?: string;
  file?: string | null;
}

export interface AppServerProviderAdapter {
  readonly id: AgentProviderId;
  readonly supportsReconcile?: boolean;
  readConversation?(
    thread: AppServerConversationThread,
    signal?: AbortSignal,
    options?: { includeActions?: boolean; metricsOnly?: boolean },
  ): Promise<AppServerConversationReadResult | null>;
  readThreadSummary?(
    thread: AppServerThreadRef,
  ): Promise<AppServerThreadDetail | null>;
  readThreadDetail?(
    thread: AppServerThreadRef,
  ): Promise<AppServerThreadDetailResponse>;
  isPreviewSourceUnchanged?(
    threadId: string,
    signature: string,
    cwd?: string | null,
  ): Promise<boolean>;
  readQuota?(refresh: boolean): Promise<unknown>;
}
