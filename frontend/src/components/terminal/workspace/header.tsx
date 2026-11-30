import { ContextHandoffDialog } from "../session/context-handoff-dialog";
import { CodeReviewLaunchDialog } from "../code-review/launch-dialog";
import { useSideChat } from "../../../features/side-chat/use-side-chat";
import { useAgentProfiles } from "../../../features/terminal/queries/agent-profiles";
import { useStartCodeReview, useCodeReviewActionState, useCodeReviews } from "../../../features/terminal/queries/code-review";
import { useTerminalBrowserTunnelBinding } from "../../../features/tunnels/terminal-binding";
import { useTunnelStore } from "../../../features/tunnels/store";
import { useOpenCodexQuota } from "../../../features/codex-quota/context";
import { useSuijiDrawer } from "../../../features/suiji/drawer-state";
import { useEnterScheduledTasks } from "../../../features/scheduled-tasks/navigation";
import { TerminalSourceLink } from "../session/source-link";
import type { TerminalProjectListItem } from "@runweave/shared/terminal/project";
import { parseTerminalChildProjectId } from "@runweave/shared/terminal/project-context";
import {
  Activity,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  BookOpen,
  CalendarClock,
  ClipboardList,
  Copy,
  ExternalLink,
  Eye,
  MessageCircle,
  MoreHorizontal,
  NotebookPen,
  RefreshCw,
  Search,
  Share2,
} from "lucide-react";
import { useMemoizedFn } from "ahooks";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getTerminalConversation } from "../../../services/terminal/conversation";
import { ConversationSessionMetricsPill } from "../conversation/session-metrics-pill";
