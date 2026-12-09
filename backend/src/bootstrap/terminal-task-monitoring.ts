import { PrWatchService, type DeliverPrompt } from "../pr-watch/service";
import { PrWatchStore } from "../pr-watch/store";
import type { AgentModelCatalogService } from "../agent-model-catalog/service";
import { AgentProfilesService } from "../agent-profiles/service";
import { CodeReviewService } from "../terminal/code-review/service";
import { CodeReviewStore } from "../terminal/code-review/store";
import { TerminalTaskService } from "../terminal/tasks/service";
import { TerminalTaskSourceDeliveryService } from "../terminal/tasks/source-delivery";
import { TerminalTaskStore } from "../terminal/tasks/store";
import type { TerminalSessionCreationOptions } from "../terminal/application/create-session";
import { sendInputToSession } from "../terminal/application/input-dispatcher";
import { buildPaneTarget } from "../terminal/application/panel-common";
import {
  beginSupervisorDelivery,
  terminalInputAdmission,
} from "../terminal/runtime/input-admission";
import path from "node:path";
import type { ActivityQueryService } from "../activity/database/service";
import type { ExperienceLearningRuntime } from "../experience/learning-runtime";
import type { ExperienceProactiveInjector } from "../experience/proactive-injector";
import type { ExperienceService } from "../experience/service";
import { TaskSupervisionService } from "../task-supervision/service";
import { resolveSupervisionTarget } from "../task-supervision/target";
import { TrajectoryService } from "../trajectory";
import { TerminalCompletionEventService } from "../terminal/completion/event-service";
import type { TerminalSessionManager } from "../terminal/manager/manager";
import type { TerminalEventService } from "../terminal/state/terminal-event-service";
import { AppServerHistoryGateway } from "../work-history/app-server-history-gateway";
import type { ResourceScope } from "./resource-scope";

export function createTerminalCompletionEvents(
  terminalEventService: TerminalEventService,
  terminalSessionManager: TerminalSessionManager,
  experienceLearning: Pick<ExperienceLearningRuntime, "enqueue">,
  turnAttribution?: {
    injector: Pick<ExperienceProactiveInjector, "onTurnCompleted">;
    history: Pick<AppServerHistoryGateway, "getConversation">;
  },
): TerminalCompletionEventService {
  const turnActionsReader = turnAttribution
    ? {
        readLatestTurnActions: async ({
          threadId,
          provider,
        }: {
          threadId: string;
          provider?: "codex" | "agy" | "claude";
        }) => {
          const conversation = await turnAttribution.history.getConversation(
            threadId,
            { ...(provider ? { provider } : {}), includeActions: true },
          );
          return conversation?.turns.at(-1)?.actions ?? null;
        },
      }
    : null;
  return new TerminalCompletionEventService(
    terminalEventService,
    terminalSessionManager,
    async (event) => {
      if (turnAttribution && turnActionsReader) {
        turnAttribution.injector.onTurnCompleted(event, turnActionsReader);
      }
      await experienceLearning.enqueue(event);
    },
  );
}

export async function createTerminalTaskMonitoring(
  directory: string,
  manager: TerminalSessionManager,
  resources: ResourceScope,
) {
  const appServerHistoryGateway = new AppServerHistoryGateway();
  const taskSupervisionService = new TaskSupervisionService(
    path.join(directory, "task-supervision"),
    manager,
    appServerHistoryGateway,
  );
  resources.defer("task-supervision", () => taskSupervisionService.dispose());
  await taskSupervisionService.initialize();
  return {
    appServerHistoryGateway,
    taskSupervisionService,
  };
}

export async function createTerminalTaskServices(
  directory: string,
  manager: TerminalSessionManager,
  options: TerminalSessionCreationOptions,
  history: AppServerHistoryGateway,
  resources: ResourceScope,
  supervision: TaskSupervisionService,
  modelCatalog: AgentModelCatalogService,
  trajectoryDeps?: {
    activityQueryService?: ActivityQueryService;
    experienceService?: ExperienceService;
    terminalCodeReviewsDir?: string;
  },
) {
  const agentProfilesService = new AgentProfilesService(modelCatalog);
  resources.defer("agy-configuration", (await import("@runweave/config-node")).configuration().register("agents.agy", () => modelCatalog.invalidateProvider("agy")));
  const taskStore = new TerminalTaskStore(path.join(directory, "terminal-tasks", "state.json"));
  const tasks = new TerminalTaskService(
    taskStore,
    manager,
    options,
    history,
    agentProfilesService,
  );
  resources.defer("terminal-tasks", () => tasks.dispose());
  await tasks.initialize();
  const terminalTaskSourceDeliveryService = new TerminalTaskSourceDeliveryService(
    taskStore,
    tasks,
    manager,
    options,
    history,
  );
  resources.defer("terminal-task-source-delivery", () =>
    terminalTaskSourceDeliveryService.dispose(),
  );
  const deliver: DeliverPrompt = async (target, text, operationId, valid, beforeWrite) => {
    valid();
    const { session, panel } = resolveSupervisionTarget(manager, target.terminalSessionId, target.panelId);
    if (panel && !options.tmuxService)
      throw new Error("原终端输入服务不可用，未发送续接。");
    const release = beginSupervisorDelivery(session);
    const inputRevision = terminalInputAdmission(session).revision;
    try {
      await sendInputToSession(
        manager,
        {
          ...options,
          supervisorInput: true,
          validateSupervisorTarget: () => {
            valid();
            if (terminalInputAdmission(session).revision !== inputRevision)
              throw new Error("用户输入已变化，未发送旧续接。");
            beforeWrite?.();
          },
        },
        session,
        text,
        "prompt_paste",
        operationId,
        panel && options.tmuxService ? buildPaneTarget(session, options.tmuxService, panel) : undefined,
      );
    } finally {
      await release();
    }
  };
  const prWatchService = new PrWatchService(new PrWatchStore(path.join(directory,"pr-watches.sqlite")), manager, deliver);
  resources.defer("pr-watches", () => prWatchService.dispose());
  const codeReviewsDir = trajectoryDeps?.terminalCodeReviewsDir ?? path.join(directory, "terminal-code-reviews");
  const codeReviews = new CodeReviewService(new CodeReviewStore(codeReviewsDir), manager, tasks, options, agentProfilesService);
  resources.defer("terminal-code-reviews", () => codeReviews.dispose());
  await codeReviews.initialize();
  supervision.attach(
    options.terminalEventService!,
    (target, offer, valid) => deliver(target, offer.reason, offer.decisionId, valid),
    (target) =>
      terminalTaskSourceDeliveryService.hasPendingAutoSubtask(target) ||
      codeReviews.hasActiveCodeReview(target.terminalSessionId, target.threadId),
  );
  const trajectoryService = new TrajectoryService({
    terminalSessionManager: manager,
    activityQueryService: trajectoryDeps?.activityQueryService,
    terminalTaskService: tasks,
    codeReviewService: codeReviews,
    taskSupervisionService: supervision,
    experienceService: trajectoryDeps?.experienceService,
  });
  supervision.setTrajectoryDigestProvider((terminalSessionId, since) =>
    trajectoryService.getDigestMarkdownByTerminal(terminalSessionId, {
      maxBytes: 1_536,
      onlyCrossTerminal: true,
      ...(since ? { since } : {}),
    }),
  );
  return {
    agentProfilesService,
    prWatchService,
    terminalTaskService: tasks,
    terminalTaskSourceDeliveryService,
    codeReviewService: codeReviews,
    trajectoryService,
  };
}
