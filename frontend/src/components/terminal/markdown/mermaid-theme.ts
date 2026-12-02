import mermaid from "mermaid";

export const MERMAID_SURFACE_BG = "#0b1220";
export const MERMAID_SURFACE_BORDER = "#1e293b";

const MERMAID_FONT_FAMILY =
  'ui-sans-serif, -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif';

const MERMAID_THEME_CSS = [
  "rect.actor { rx: 8px; ry: 8px; stroke-width: 1.25px; }",
  ".actor-line { stroke-dasharray: 4 4; stroke-width: 1px; }",
  ".messageLine0 { stroke-width: 1.5px; }",
  ".messageLine1 { stroke-width: 1.5px; stroke-dasharray: 5 4; }",
  ".messageText { font-weight: 450; }",
  ".sequenceNumber { font-weight: 700; font-size: 11px; }",
  ".loopLine { stroke-width: 1.25px; stroke-dasharray: 5 4; }",
  ".labelBox { rx: 4px; ry: 4px; }",
  ".note { rx: 6px; ry: 6px; }",
  ".node rect, .node polygon { rx: 8px; ry: 8px; stroke-width: 1.25px; }",
  ".edgeLabel rect { rx: 4px; ry: 4px; }",
  ".cluster rect { rx: 10px; ry: 10px; stroke-width: 1.25px; }",
].join("\n");

let mermaidInitialized = false;

export function initializeTerminalMermaid(): void {
  if (mermaidInitialized) {
    return;
  }
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    htmlLabels: false,
    theme: "base",
    fontFamily: MERMAID_FONT_FAMILY,
    themeVariables: {
      darkMode: true,
      background: MERMAID_SURFACE_BG,
      fontFamily: MERMAID_FONT_FAMILY,
      fontSize: "14px",
      primaryColor: "#172338",
      primaryTextColor: "#f8fafc",
      primaryBorderColor: "#3b5b80",
      secondaryColor: "#1e293b",
      secondaryTextColor: "#e2e8f0",
      secondaryBorderColor: "#475569",
      tertiaryColor: "#0f172a",
      tertiaryTextColor: "#cbd5e1",
      tertiaryBorderColor: "#334155",
      mainBkg: "#172338",
      nodeBkg: "#172338",
      nodeBorder: "#3b5b80",
      nodeTextColor: "#f8fafc",
      clusterBkg: "#0f172a",
      clusterBorder: "#334155",
      lineColor: "#7dd3fc",
      defaultLinkColor: "#7dd3fc",
      arrowheadColor: "#7dd3fc",
      edgeLabelBackground: "#0f172a",
      textColor: "#e2e8f0",
      titleColor: "#f8fafc",
      actorBkg: "#172338",
      actorBorder: "#3b5b80",
      actorTextColor: "#f8fafc",
      actorLineColor: "#334155",
      signalColor: "#7dd3fc",
      signalTextColor: "#e2e8f0",
      labelBoxBkgColor: "#1e293b",
      labelBoxBorderColor: "#475569",
      labelTextColor: "#7dd3fc",
      loopTextColor: "#cbd5e1",
      activationBkgColor: "#1e3a5f",
      activationBorderColor: "#38bdf8",
      sequenceNumberColor: "#082f49",
      noteBkgColor: "#262015",
      noteBorderColor: "#a16207",
      noteTextColor: "#fde68a",
      labelBackgroundColor: "#0f172a",
      compositeBackground: MERMAID_SURFACE_BG,
      compositeTitleBackground: "#172338",
      compositeBorder: "#3b5b80",
      altBackground: "#111b2e",
      attributeBackgroundColorOdd: "#131d2f",
      attributeBackgroundColorEven: "#0f172a",
      gridColor: "#334155",
      sectionBkgColor: "#172338",
      altSectionBkgColor: "#0f172a",
      sectionBkgColor2: "#1e293b",
      taskBkgColor: "#1d4ed8",
      taskBorderColor: "#38bdf8",
      taskTextColor: "#f8fafc",
      taskTextOutsideColor: "#e2e8f0",
      taskTextLightColor: "#f8fafc",
      taskTextDarkColor: "#e2e8f0",
      activeTaskBkgColor: "#0284c7",
      activeTaskBorderColor: "#7dd3fc",
      doneTaskBkgColor: "#1e293b",
      doneTaskBorderColor: "#475569",
      critBkgColor: "#991b1b",
      critBorderColor: "#f87171",
      todayLineColor: "#f43f5e",
      git0: "#38bdf8",
      git1: "#a78bfa",
      git2: "#34d399",
      git3: "#fbbf24",
      git4: "#f472b6",
      git5: "#fb923c",
      git6: "#60a5fa",
      git7: "#2dd4bf",
      gitBranchLabel0: "#020617",
      gitBranchLabel1: "#020617",
      gitBranchLabel2: "#020617",
      gitBranchLabel3: "#020617",
      gitBranchLabel4: "#020617",
      gitBranchLabel5: "#020617",
      gitBranchLabel6: "#020617",
      gitBranchLabel7: "#020617",
      pie1: "#38bdf8",
      pie2: "#a78bfa",
      pie3: "#34d399",
      pie4: "#fbbf24",
      pie5: "#f472b6",
      pie6: "#fb923c",
      pie7: "#60a5fa",
      pie8: "#2dd4bf",
      pieTitleTextColor: "#f8fafc",
      pieLegendTextColor: "#e2e8f0",
      pieSectionTextColor: "#020617",
      pieStrokeColor: MERMAID_SURFACE_BG,
    },
    themeCSS: MERMAID_THEME_CSS,
    sequence: {
      useMaxWidth: false,
      diagramMarginX: 20,
      diagramMarginY: 16,
      actorMargin: 40,
      width: 152,
      height: 44,
      boxMargin: 10,
      boxTextMargin: 8,
      noteMargin: 10,
      messageMargin: 38,
      mirrorActors: true,
      actorFontFamily: MERMAID_FONT_FAMILY,
      actorFontSize: 13,
      actorFontWeight: 600,
      messageFontFamily: MERMAID_FONT_FAMILY,
      messageFontSize: 13,
      messageFontWeight: 400,
      noteFontFamily: MERMAID_FONT_FAMILY,
      noteFontSize: 12,
      noteFontWeight: 400,
    },
    flowchart: {
      useMaxWidth: false,
      curve: "basis",
      padding: 14,
      nodeSpacing: 44,
      rankSpacing: 48,
    },
    state: {
      useMaxWidth: false,
    },
    class: {
      useMaxWidth: false,
    },
    er: {
      useMaxWidth: false,
    },
    gantt: {
      useMaxWidth: false,
    },
    gitGraph: {
      useMaxWidth: false,
    },
    journey: {
      useMaxWidth: false,
    },
    timeline: {
      useMaxWidth: false,
    },
  });
  mermaidInitialized = true;
}

export function detectMermaidDiagramLabel(source: string): string {
  const lines = source.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%")) {
      continue;
    }
    const keyword = line.split(/[\s:(]/)[0]?.toLowerCase() ?? "";
    switch (keyword) {
      case "sequencediagram":
        return "时序图";
      case "flowchart":
      case "graph":
        return "流程图";
      case "statediagram":
      case "statediagram-v2":
        return "状态图";
      case "classdiagram":
        return "类图";
      case "erdiagram":
        return "ER 图";
      case "gantt":
        return "甘特图";
      case "pie":
        return "饼图";
      case "gitgraph":
        return "Git 分支图";
      case "mindmap":
        return "思维导图";
      case "timeline":
        return "时间线";
      case "journey":
        return "用户旅程";
      case "architecture":
      case "architecture-beta":
        return "架构图";
      default:
        return "图表";
    }
  }
  return "图表";
}
