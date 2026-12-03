import type {
  DeliverTaskDispatchNowRequest,
  DeliverTaskDispatchNowResponse,
  TerminalTask,
  TerminalTaskErrorCode,
} from "@runweave/shared/terminal/task";
import type { BoundSourceReply } from "../source-reply";

export class TerminalTaskError extends Error {
  constructor(
    readonly status: number,
    readonly code: TerminalTaskErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function conflict(
  code: TerminalTaskErrorCode,
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new TerminalTaskError(409, code, message, details);
}

export interface TaskSourceDeliveryHook {
  registerDispatchBinding(
    taskId: string,
    dispatchId: string,
    reply: BoundSourceReply,
  ): void;
  clearDispatchBinding(taskId: string, dispatchId: string): void;
  clearTaskBindings(taskId: string): void;
  cancelIdleRecycle(taskId: string): void;
  getProjectedIdleRecycleAt(taskId: string): string | null | undefined;
  onChildHumanControl(taskId: string): void;
  onTaskInterrupted(taskId: string): void;
  notifyTaskUpdated(taskId?: string): void;
  reconcileTaskBoundRepliesSync(
    task: TerminalTask,
    options?: { persist?: boolean },
  ): boolean;
  reconcileAllBoundRepliesSync(): void;
  deliverDispatchNow(
    taskId: string,
    dispatchId: string,
    request: DeliverTaskDispatchNowRequest,
  ): Promise<DeliverTaskDispatchNowResponse>;
}
