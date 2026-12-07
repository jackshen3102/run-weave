export function isCriticalJourneyFile(filePath) {
  return [
    "backend/src/routes/test.ts",
    "frontend/src/pages/home/",
    "frontend/src/App.tsx",
  ].some((prefix) => filePath.startsWith(prefix));
}

export function isQualityGateFile(filePath) {
  return (
    filePath === "scripts/quality/gate.mjs" ||
    filePath === "scripts/quality/gate-matchers.mjs" ||
    filePath === "scripts/quality/eval-integrity.mjs"
  );
}

export function isEvalIntegrityFile(filePath) {
  return (
    filePath.startsWith("evals/") ||
    filePath === "scripts/quality/eval-integrity.mjs"
  );
}

export function isContextBudgetFile(filePath) {
  return (
    filePath === "AGENTS.md" ||
    filePath.endsWith("/AGENTS.md") ||
    filePath.startsWith("plugins/toolkit/") ||
    filePath.startsWith("packages/runweave-mcp/") ||
    filePath.startsWith("scripts/quality/context-budget.") ||
    filePath === "package.json"
  );
}

export function isToolkitHookFile(filePath) {
  return (
    filePath.startsWith("packages/agent-bridge/hooks/") ||
    filePath.startsWith("plugins/toolkit/hooks/") ||
    filePath.startsWith("electron/resources/hooks/") ||
    filePath.startsWith("electron/src/hooks/") ||
    filePath.startsWith("scripts/toolkit/verify/") ||
    filePath.includes("agy-hook") ||
    filePath.includes("agy-conversation-hierarchy") ||
    filePath.includes("agent-hook-processor") ||
    filePath === "backend/src/app-server/handlers/agent-hook.ts" ||
    filePath === "packages/shared/src/terminal/agy-agent.ts"
  );
}

export function isTerminalStateFile(filePath) {
  return (
    filePath.startsWith("backend/src/terminal/") ||
    filePath.startsWith("backend/src/routes/terminal/") ||
    filePath === "backend/src/routes/app/home-overview.ts" ||
    filePath === "backend/src/app-server/handlers/agent-hook.ts" ||
    filePath.startsWith("backend/src/ws/terminal-") ||
    filePath.startsWith("packages/shared/src/terminal/") ||
    filePath.startsWith("packages/shared/src/agent-providers/") ||
    filePath.startsWith("frontend/src/components/terminal/") ||
    filePath.startsWith("frontend/src/features/terminal/") ||
    filePath.startsWith("packages/app-ios/Sources/RunweaveIOS/Contracts/Terminal") ||
    filePath === "packages/app-ios/Sources/RunweaveIOS/Contracts/Home.swift" ||
    filePath === "packages/app-ios/Sources/RunweaveIOS/Contracts/Attention.swift" ||
    filePath === "packages/app-ios/Sources/RunweaveIOS/State/HomeOverviewEventPatcher.swift" ||
    filePath === "packages/app-ios/scripts/verify-state-corpus.swift" ||
    filePath.startsWith("scripts/verify/terminal/") ||
    isToolkitHookFile(filePath)
  );
}

export function isPerfBackendFile(filePath) {
  return (
    filePath.startsWith("backend/src/terminal/") ||
    filePath.startsWith("backend/src/ws/") ||
    filePath.startsWith("backend/src/routes/terminal/") ||
    filePath.startsWith("packages/pty-host/") ||
    filePath.startsWith("scripts/performance/")
  );
}

export function isPerfFrontendFile(filePath) {
  return (
    filePath.startsWith("frontend/src/components/terminal/") ||
    filePath.startsWith("frontend/src/features/terminal/") ||
    filePath === "scripts/performance/frontend-bench.mjs" ||
    filePath === "scripts/performance/harness.mjs" ||
    filePath === "scripts/performance/budgets.json" ||
    filePath === "scripts/performance/check.mjs"
  );
}

export function isDocumentationContentFile(filePath) {
  return (
    filePath === "AGENTS.md" ||
    filePath === "README.md" ||
    filePath === "README.zh-CN.md" ||
    filePath.startsWith("docs/") ||
    filePath.startsWith(".agents/rules/") ||
    filePath.endsWith("/AGENTS.md")
  );
}

export function isDocumentationFile(filePath) {
  return (
    isDocumentationContentFile(filePath) ||
    filePath === "package.json" ||
    filePath === "scripts/quality/docs.mjs"
  );
}

export function isRootQualityInfraFile(filePath) {
  return [
    "eslint.config.mjs",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
  ].includes(filePath);
}

export function isArchitectureFile(filePath) {
  if (isDocumentationContentFile(filePath)) {
    return false;
  }
  return (
    isRootQualityInfraFile(filePath) ||
    filePath === ".husky/pre-push" ||
    /^(?:app-server|backend|electron|evals|frontend|packages|plugins|scripts)\//.test(
      filePath,
    )
  );
}

export function isStaticFile(filePath) {
  if (isDocumentationContentFile(filePath)) {
    return false;
  }
  return (
    isRootQualityInfraFile(filePath) ||
    /^(?:app-server|backend|electron|frontend|packages)\//.test(filePath)
  );
}

export function isE2eFile(filePath) {
  if (isDocumentationContentFile(filePath)) {
    return false;
  }
  return (
    isRootQualityInfraFile(filePath) ||
    /^(?:backend|frontend|packages\/(?:common|shared))\//.test(filePath)
  );
}
