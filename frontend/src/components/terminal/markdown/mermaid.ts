import DOMPurify from "dompurify";
import mermaid from "mermaid";

export type MermaidCopyButtonState = "idle" | "copied" | "error";

const MERMAID_FONT_FAMILY =
  'ui-sans-serif, -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif';

const MERMAID_SURFACE_BG = "#0b1220";
const MERMAID_SURFACE_BORDER = "#1e293b";
const LIGHTBOX_PADDING = 24;

const CODE_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>';

const DIAGRAM_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/></svg>';

const SCALE_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12H3"/><path d="m17 8 4 4-4 4"/><path d="m7 8-4 4 4 4"/></svg>';

const COPY_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';

const CHECK_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

const ALERT_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>';

const ZOOM_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/></svg>';

const ACTION_BUTTON_CLASS =
  "inline-flex items-center gap-1 rounded-md border border-slate-700/70 bg-slate-900/80 px-2 py-0.5 text-[11px] font-medium leading-4 text-slate-300 transition-colors hover:border-cyan-500/60 hover:bg-slate-800/90 hover:text-cyan-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-cyan-400";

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

function parseSvgViewBox(svg: SVGSVGElement): {
  minX: number;
  minY: number;
  width: number;
  height: number;
} | null {
  const rawViewBox = svg.getAttribute("viewBox");
  if (rawViewBox) {
    const parts = rawViewBox
      .trim()
      .split(/[\s,]+/)
      .map((part) => Number(part));
    const [minX, minY, width, height] = parts;
    if (
      parts.length === 4 &&
      minX !== undefined &&
      minY !== undefined &&
      width !== undefined &&
      height !== undefined &&
      Number.isFinite(minX) &&
      Number.isFinite(minY) &&
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width > 0 &&
      height > 0
    ) {
      return {
        minX,
        minY,
        width,
        height,
      };
    }
  }
  const widthAttr = Number.parseFloat(svg.getAttribute("width") ?? "");
  const heightAttr = Number.parseFloat(svg.getAttribute("height") ?? "");
  if (
    Number.isFinite(widthAttr) &&
    Number.isFinite(heightAttr) &&
    widthAttr > 0 &&
    heightAttr > 0
  ) {
    return {
      minX: 0,
      minY: 0,
      width: widthAttr,
      height: heightAttr,
    };
  }
  return null;
}

function applyResponsiveSvgSizing(
  svg: SVGSVGElement,
  scaleMode: "fit" | "actual" = "fit",
): number | null {
  const box = parseSvgViewBox(svg);
  svg.removeAttribute("height");
  svg.style.display = "block";
  svg.style.margin = "0 auto";
  svg.style.height = "auto";
  if (!box) {
    svg.style.maxWidth = scaleMode === "fit" ? "100%" : "none";
    svg.style.minWidth = "";
    return null;
  }
  const naturalWidth = Math.ceil(box.width);
  svg.removeAttribute("width");
  svg.style.width = `${naturalWidth}px`;
  if (scaleMode === "actual") {
    svg.style.maxWidth = "none";
    svg.style.minWidth = `${naturalWidth}px`;
  } else {
    svg.style.maxWidth = "100%";
    svg.style.minWidth = "";
  }
  return naturalWidth;
}

function sanitizeMermaidSvg(rawSvg: string): string {
  return DOMPurify.sanitize(rawSvg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ["style"],
    FORBID_TAGS: ["foreignObject", "script"],
    FORBID_ATTR: ["onerror", "onload", "onclick"],
  });
}

function createActionButton(
  action: "toggle-scale" | "toggle-source" | "copy" | "zoom",
  iconSvg: string,
  label: string,
  title: string,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.mermaidUi = "true";
  button.dataset.mermaidAction = action;
  button.className = ACTION_BUTTON_CLASS;
  button.title = title;
  button.setAttribute("aria-label", title);
  button.innerHTML = `${iconSvg}<span>${label}</span>`;
  return button;
}

function createSourcePanel(source: string, hidden: boolean): HTMLPreElement {
  const pre = document.createElement("pre");
  pre.dataset.mermaidStage = "source";
  pre.hidden = hidden;
  pre.className =
    "!my-0 !rounded-none !bg-slate-950/90 overflow-x-auto p-3.5 text-xs leading-5 text-slate-300";
  const code = document.createElement("code");
  code.className = "!bg-transparent !p-0 font-mono";
  code.textContent = source.replace(/\n$/, "");
  pre.append(code);
  return pre;
}

function createHeaderBar(
  label: string,
  options: { showScale: boolean; showToggle: boolean; showZoom: boolean },
): HTMLDivElement {
  const header = document.createElement("div");
  header.dataset.mermaidUi = "true";
  header.className =
    "flex items-center justify-between gap-2 border-b border-slate-800/80 bg-slate-900/90 px-3 py-1.5 text-[11px] text-slate-400";

  const title = document.createElement("span");
  title.className = "inline-flex items-center gap-1.5 font-medium text-slate-300";
  title.textContent = `Mermaid · ${label}`;

  const actions = document.createElement("div");
  actions.className = "flex items-center gap-1.5";
  if (options.showScale) {
    actions.append(
      createActionButton("toggle-scale", SCALE_ICON_SVG, "1:1", "切换原始尺寸横向滚动"),
    );
  }
  if (options.showToggle) {
    actions.append(
      createActionButton("toggle-source", CODE_ICON_SVG, "源码", "切换 Mermaid 源码"),
    );
  }
  actions.append(
    createActionButton("copy", COPY_ICON_SVG, "复制", "复制 Mermaid 源码"),
  );
  if (options.showZoom) {
    actions.append(
      createActionButton("zoom", ZOOM_ICON_SVG, "放大", "全屏放大查看图表"),
    );
  }

  header.append(title, actions);
  return header;
}

function ensureCardClasses(target: HTMLElement): void {
  target.classList.remove("text-rose-300");
  target.classList.add(
    "my-4",
    "overflow-hidden",
    "rounded-xl",
    "border",
    "border-slate-800/90",
    "bg-slate-900/60",
    "shadow-sm",
  );
}

export function renderMermaidCard(
  target: HTMLElement,
  source: string,
  rawSvg: string,
): void {
  const label = detectMermaidDiagramLabel(source);
  const sanitizedSvg = sanitizeMermaidSvg(rawSvg);

  ensureCardClasses(target);
  target.dataset.mermaidLabel = `Mermaid · ${label}`;
  target.dataset.mermaidMode = "diagram";
  target.dataset.mermaidScale = "fit";

  const stage = document.createElement("div");
  stage.dataset.mermaidStage = "diagram";
  stage.className = "overflow-x-auto bg-[#0b1220] px-4 py-5";
  stage.innerHTML = sanitizedSvg;

  const svg = stage.querySelector<SVGSVGElement>("svg");
  const naturalWidth = svg ? applyResponsiveSvgSizing(svg, "fit") : null;
  const showScale = naturalWidth !== null && naturalWidth > 640;

  const header = createHeaderBar(label, {
    showScale,
    showToggle: true,
    showZoom: true,
  });
  const sourcePanel = createSourcePanel(source, true);
  target.replaceChildren(header, stage, sourcePanel);
}

export function renderMermaidErrorCard(
  target: HTMLElement,
  source: string,
  error: unknown,
): void {
  const label = detectMermaidDiagramLabel(source);
  const message = error instanceof Error ? error.message : String(error);

  ensureCardClasses(target);
  target.dataset.mermaidLabel = `Mermaid · ${label}`;
  target.dataset.mermaidMode = "error";

  const header = createHeaderBar(label, {
    showScale: false,
    showToggle: false,
    showZoom: false,
  });
  const errorBox = document.createElement("div");
  errorBox.className =
    "border-b border-rose-900/60 bg-rose-950/35 px-3.5 py-2 text-xs text-rose-200";
  errorBox.textContent = `图表渲染失败：${message}`;

  const sourcePanel = createSourcePanel(source, false);
  target.replaceChildren(header, errorBox, sourcePanel);
}

export function cleanupMermaidRenderArtifacts(id: string): void {
  document.getElementById(`d${id}`)?.remove();
}

export function toggleMermaidCardScale(card: HTMLElement): void {
  const svg = card.querySelector<SVGSVGElement>(
    "[data-mermaid-stage='diagram'] svg",
  );
  const scaleButton = card.querySelector<HTMLButtonElement>(
    "button[data-mermaid-action='toggle-scale']",
  );
  if (!svg || !scaleButton) {
    return;
  }
  const nextScale = card.dataset.mermaidScale === "actual" ? "fit" : "actual";
  card.dataset.mermaidScale = nextScale;
  applyResponsiveSvgSizing(svg, nextScale);
  scaleButton.innerHTML =
    nextScale === "actual"
      ? `${SCALE_ICON_SVG}<span>适应</span>`
      : `${SCALE_ICON_SVG}<span>1:1</span>`;
  scaleButton.title =
    nextScale === "actual" ? "恢复适应容器宽度" : "切换原始尺寸横向滚动";
  scaleButton.setAttribute("aria-label", scaleButton.title);
}

export function toggleMermaidCardSource(card: HTMLElement): void {
  const diagramStage = card.querySelector<HTMLElement>(
    "[data-mermaid-stage='diagram']",
  );
  const sourceStage = card.querySelector<HTMLElement>(
    "[data-mermaid-stage='source']",
  );
  const toggleButton = card.querySelector<HTMLButtonElement>(
    "button[data-mermaid-action='toggle-source']",
  );
  if (!diagramStage || !sourceStage || !toggleButton) {
    return;
  }
  const showingSource = !sourceStage.hidden;
  sourceStage.hidden = showingSource;
  diagramStage.hidden = !showingSource;
  card.dataset.mermaidMode = showingSource ? "diagram" : "source";
  const scaleButton = card.querySelector<HTMLButtonElement>(
    "button[data-mermaid-action='toggle-scale']",
  );
  if (scaleButton) {
    scaleButton.hidden = !showingSource;
  }
  toggleButton.innerHTML = showingSource
    ? `${CODE_ICON_SVG}<span>源码</span>`
    : `${DIAGRAM_ICON_SVG}<span>图表</span>`;
  toggleButton.title = showingSource ? "切换 Mermaid 源码" : "切换图表预览";
  toggleButton.setAttribute("aria-label", toggleButton.title);
}

export function setMermaidCopyButtonState(
  button: HTMLButtonElement,
  state: MermaidCopyButtonState,
): void {
  button.dataset.mermaidCopyState = state;
  if (state === "copied") {
    button.innerHTML = `${CHECK_ICON_SVG}<span>已复制</span>`;
    button.classList.add("border-emerald-500/70", "text-emerald-300");
    button.classList.remove("border-rose-500/70", "text-rose-200");
    return;
  }
  if (state === "error") {
    button.innerHTML = `${ALERT_ICON_SVG}<span>复制失败</span>`;
    button.classList.add("border-rose-500/70", "text-rose-200");
    button.classList.remove("border-emerald-500/70", "text-emerald-300");
    return;
  }
  button.innerHTML = `${COPY_ICON_SVG}<span>复制</span>`;
  button.classList.remove(
    "border-emerald-500/70",
    "text-emerald-300",
    "border-rose-500/70",
    "text-rose-200",
  );
}

export function createMermaidLightboxBlobUrl(card: HTMLElement): {
  src: string;
  label: string;
} | null {
  const svg = card.querySelector<SVGSVGElement>(
    "[data-mermaid-stage='diagram'] svg",
  );
  if (!svg) {
    return null;
  }
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");
  clone.removeAttribute("style");

  const box = parseSvgViewBox(svg);
  if (box) {
    const paddedMinX = box.minX - LIGHTBOX_PADDING;
    const paddedMinY = box.minY - LIGHTBOX_PADDING;
    const paddedWidth = Math.ceil(box.width + LIGHTBOX_PADDING * 2);
    const paddedHeight = Math.ceil(box.height + LIGHTBOX_PADDING * 2);
    clone.setAttribute(
      "viewBox",
      `${paddedMinX} ${paddedMinY} ${paddedWidth} ${paddedHeight}`,
    );
    clone.setAttribute("width", String(paddedWidth));
    clone.setAttribute("height", String(paddedHeight));

    const backdrop = document.createElementNS(
      "http://www.w3.org/2000/svg",
      "rect",
    );
    backdrop.setAttribute("x", String(paddedMinX));
    backdrop.setAttribute("y", String(paddedMinY));
    backdrop.setAttribute("width", String(paddedWidth));
    backdrop.setAttribute("height", String(paddedHeight));
    backdrop.setAttribute("rx", "12");
    backdrop.setAttribute("fill", MERMAID_SURFACE_BG);
    backdrop.setAttribute("stroke", MERMAID_SURFACE_BORDER);
    backdrop.setAttribute("stroke-width", "1");

    const firstVisualNode = Array.from(clone.childNodes).find(
      (node) =>
        node.nodeType === Node.ELEMENT_NODE &&
        (node as Element).tagName.toLowerCase() !== "defs" &&
        (node as Element).tagName.toLowerCase() !== "style",
    );
    if (firstVisualNode) {
      clone.insertBefore(backdrop, firstVisualNode);
    } else {
      clone.prepend(backdrop);
    }
  }

  const serialized = new XMLSerializer().serializeToString(clone);
  const blob = new Blob([serialized], {
    type: "image/svg+xml;charset=utf-8",
  });
  return {
    src: URL.createObjectURL(blob),
    label: card.dataset.mermaidLabel ?? "Mermaid 图表",
  };
}
