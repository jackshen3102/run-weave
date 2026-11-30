export interface BlockquoteCopyPayload {
  plainText: string;
  html: string;
}

export type QuoteCopyButtonState = "idle" | "copied" | "error";

const COPY_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';

const CHECK_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

const ALERT_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>';

function stripLeadingQuotePrefix(text: string): string {
  return text.replace(/^[ \t]*(?:>[ \t]?)+/gm, "");
}

function serializeInline(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? "";
  }
  if (!(node instanceof HTMLElement)) {
    return "";
  }
  if (node.dataset.quoteCopyUi === "true") {
    return "";
  }
  const tag = node.tagName.toLowerCase();
  if (tag === "br") {
    return "\n";
  }
  if (tag === "code" && !node.closest("pre")) {
    const codeText = node.textContent ?? "";
    return codeText.includes("`") ? `\`\` ${codeText} \`\`` : `\`${codeText}\``;
  }
  if (tag === "a") {
    const label = Array.from(node.childNodes).map(serializeInline).join("");
    return label || node.getAttribute("href") || "";
  }
  if (tag === "img") {
    return node.getAttribute("alt") ?? "";
  }
  return Array.from(node.childNodes).map(serializeInline).join("");
}

function serializeList(list: HTMLElement, depth: number): string {
  const ordered = list.tagName.toLowerCase() === "ol";
  const startAttr = ordered ? Number(list.getAttribute("start") ?? "1") : 1;
  let counter = Number.isFinite(startAttr) ? startAttr : 1;
  const indent = "  ".repeat(depth);
  const lines: string[] = [];

  for (const child of Array.from(list.children)) {
    if (child.tagName.toLowerCase() !== "li") continue;
    const marker = ordered ? `${counter++}. ` : "- ";
    const inlineParts: string[] = [];
    const nestedBlocks: string[] = [];

    for (const itemChild of Array.from(child.childNodes)) {
      if (itemChild instanceof HTMLElement) {
        const tag = itemChild.tagName.toLowerCase();
        if (tag === "ul" || tag === "ol") {
          const nested = serializeList(itemChild, depth + 1);
          if (nested) nestedBlocks.push(nested);
          continue;
        }
        if (tag === "pre") {
          const code = serializePre(itemChild);
          if (code) nestedBlocks.push(code.replace(/^/gm, `${indent}  `));
          continue;
        }
        if (tag === "p") {
          const text = Array.from(itemChild.childNodes)
            .map(serializeInline)
            .join("")
            .trim();
          if (text) inlineParts.push(text);
          continue;
        }
      }
      inlineParts.push(serializeInline(itemChild));
    }

    const head = stripLeadingQuotePrefix(inlineParts.join("").trim());
    if (head) {
      lines.push(`${indent}${marker}${head}`);
    }
    if (nestedBlocks.length > 0) {
      lines.push(...nestedBlocks);
    }
  }
  return lines.join("\n");
}

function serializePre(pre: HTMLElement): string {
  const code = pre.querySelector("code");
  const className = code?.className ?? "";
  const langMatch = /language-([a-z0-9_+-]+)/i.exec(className);
  const lang = langMatch?.[1] ?? "";
  const raw = (code?.textContent ?? pre.textContent ?? "").replace(/\n$/, "");
  return `\`\`\`${lang}\n${raw}\n\`\`\``;
}

function serializeBlocks(container: HTMLElement, listDepth = 0): string {
  const blocks: string[] = [];
  let inlineBuffer = "";

  const flushInline = () => {
    const cleaned = stripLeadingQuotePrefix(inlineBuffer).trim();
    if (cleaned) blocks.push(cleaned);
    inlineBuffer = "";
  };

  for (const child of Array.from(container.childNodes)) {
    if (child instanceof HTMLElement) {
      if (child.dataset.quoteCopyUi === "true") continue;
      const tag = child.tagName.toLowerCase();
      if (tag === "p" || /^h[1-6]$/.test(tag)) {
        flushInline();
        const text = stripLeadingQuotePrefix(
          Array.from(child.childNodes).map(serializeInline).join(""),
        ).trim();
        if (text) blocks.push(text);
        continue;
      }
      if (tag === "pre") {
        flushInline();
        blocks.push(serializePre(child));
        continue;
      }
      if (tag === "ul" || tag === "ol") {
        flushInline();
        const listText = serializeList(child, listDepth);
        if (listText) blocks.push(listText);
        continue;
      }
      if (tag === "blockquote") {
        flushInline();
        const nested = serializeBlocks(child, listDepth);
        if (nested) blocks.push(nested);
        continue;
      }
      if (tag === "hr") {
        flushInline();
        blocks.push("---");
        continue;
      }
      if (tag === "div" || tag === "section" || tag === "article") {
        flushInline();
        const nested = serializeBlocks(child, listDepth);
        if (nested) blocks.push(nested);
        continue;
      }
    }
    inlineBuffer += serializeInline(child);
  }

  flushInline();
  return blocks
    .join("\n\n")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractBlockquoteCopyPayload(
  blockquote: HTMLElement,
): BlockquoteCopyPayload {
  const clone = blockquote.cloneNode(true) as HTMLElement;
  for (const ui of Array.from(
    clone.querySelectorAll<HTMLElement>("[data-quote-copy-ui='true']"),
  )) {
    ui.remove();
  }
  const plainText = serializeBlocks(clone);
  const html = clone.innerHTML.trim();
  return { plainText, html };
}

export async function writeBlockquoteToClipboard(
  payload: BlockquoteCopyPayload,
): Promise<void> {
  if (!payload.plainText) {
    throw new Error("引用内容为空，无法复制");
  }
  const clipboard = navigator.clipboard;
  if (!clipboard) {
    throw new Error("当前浏览器环境不支持剪贴板写入");
  }
  if (
    typeof clipboard.write === "function" &&
    typeof ClipboardItem !== "undefined" &&
    payload.html
  ) {
    try {
      const item = new ClipboardItem({
        "text/plain": new Blob([payload.plainText], { type: "text/plain" }),
        "text/html": new Blob([payload.html], { type: "text/html" }),
      });
      await clipboard.write([item]);
      return;
    } catch {
      // Fall through to plain text writeText; if that also fails, surface the error.
    }
  }
  if (typeof clipboard.writeText === "function") {
    await clipboard.writeText(payload.plainText);
    return;
  }
  throw new Error("剪贴板写入不可用");
}

export function setQuoteCopyButtonState(
  button: HTMLButtonElement,
  state: QuoteCopyButtonState,
): void {
  button.dataset.quoteCopyState = state;
  if (state === "copied") {
    button.innerHTML = `${CHECK_ICON_SVG}<span>已复制</span>`;
    button.setAttribute("aria-label", "已复制引用内容");
    button.classList.remove(
      "text-slate-300",
      "border-slate-700/80",
      "text-rose-200",
      "border-rose-700/80",
      "bg-rose-950/70",
    );
    button.classList.add(
      "text-emerald-200",
      "border-emerald-700/80",
      "bg-emerald-950/70",
      "opacity-100",
    );
    return;
  }
  if (state === "error") {
    button.innerHTML = `${ALERT_ICON_SVG}<span>复制失败</span>`;
    button.setAttribute("aria-label", "复制引用失败");
    button.classList.remove(
      "text-slate-300",
      "border-slate-700/80",
      "text-emerald-200",
      "border-emerald-700/80",
      "bg-emerald-950/70",
    );
    button.classList.add(
      "text-rose-200",
      "border-rose-700/80",
      "bg-rose-950/70",
      "opacity-100",
    );
    return;
  }
  button.innerHTML = `${COPY_ICON_SVG}<span>复制引用</span>`;
  button.setAttribute("aria-label", "复制引用（去除 > 标记）");
  button.classList.remove(
    "text-emerald-200",
    "border-emerald-700/80",
    "bg-emerald-950/70",
    "text-rose-200",
    "border-rose-700/80",
    "bg-rose-950/70",
    "opacity-100",
  );
  button.classList.add("text-slate-300", "border-slate-700/80");
}

export function enhanceTopLevelBlockquotes(container: HTMLElement): () => void {
  const insertedBars: HTMLElement[] = [];
  const blockquotes = Array.from(
    container.querySelectorAll<HTMLElement>("blockquote"),
  ).filter((bq) => !bq.parentElement?.closest("blockquote"));

  for (const blockquote of blockquotes) {
    if (blockquote.querySelector(":scope > [data-quote-copy-ui='true']")) {
      continue;
    }
    blockquote.dataset.quoteCopyRoot = "true";
    blockquote.classList.add(
      "group/quote",
      "relative",
      "my-4",
      "rounded-lg",
      "border",
      "border-slate-700/70",
      "border-l-2",
      "border-l-cyan-500/70",
      "bg-slate-900/50",
      "px-3.5",
      "py-2.5",
    );

    const bar = document.createElement("div");
    bar.dataset.quoteCopyUi = "true";
    bar.className =
      "mb-1.5 flex justify-end select-none sm:mb-0 sm:float-right sm:ml-3";

    const button = document.createElement("button");
    button.type = "button";
    button.dataset.quoteCopyButton = "true";
    button.title = "复制正文并自动去除 > 标记";
    button.className =
      "inline-flex items-center gap-1 rounded-md border border-slate-700/80 bg-slate-900/90 px-2 py-0.5 text-[11px] font-medium leading-4 text-slate-300 transition-opacity hover:border-cyan-500/70 hover:text-cyan-200 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-cyan-400 sm:opacity-0 sm:group-hover/quote:opacity-100 sm:group-focus-within/quote:opacity-100";
    setQuoteCopyButtonState(button, "idle");

    bar.appendChild(button);
    blockquote.prepend(bar);
    insertedBars.push(bar);
  }

  return () => {
    for (const bar of insertedBars) {
      bar.remove();
    }
  };
}
