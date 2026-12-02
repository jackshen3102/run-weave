import { RunweaveImageLightbox } from "@runweave/common/terminal";
import "@runweave/common/terminal/image-lightbox.css";
import { useMemoizedFn } from "ahooks";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import DOMPurify from "dompurify";
import MarkdownIt from "markdown-it";
import anchor from "markdown-it-anchor";
import footnote from "markdown-it-footnote";
import taskLists from "markdown-it-task-lists";
import mermaid from "mermaid";
import { parseTerminalFileReference, type TerminalFileReference } from "@runweave/shared/terminal/file-link";
import {
  resolveMarkdownPreviewAssetPath,
  resolveMarkdownPreviewHref,
} from "../../../../features/terminal/preview/markdown";
import { HttpError } from "../../../../services/http";
import { getTerminalProjectPreviewAsset } from "../../../../services/terminal/index";
import { TerminalMarkdownReferenceControls } from "../../markdown/controls";
import { addMarkdownSourceLineMetadata } from "../../markdown/markdown-reference";
import {
  cleanupMermaidRenderArtifacts,
  createMermaidLightboxBlobUrl,
  initializeTerminalMermaid,
  renderMermaidCard,
  renderMermaidErrorCard,
  setMermaidCopyButtonState,
  toggleMermaidCardScale,
  toggleMermaidCardSource,
} from "../../markdown/mermaid";
import {
  enhanceTopLevelBlockquotes,
  extractBlockquoteCopyPayload,
  setQuoteCopyButtonState,
  writeBlockquoteToClipboard,
} from "../../markdown/quote-copy";

interface TerminalMarkdownPreviewProps {
  apiBase: string;
  token: string;
  projectId: string;
  content: string;
  path?: string;
  externalScroll?: boolean;
  lineReferencePath?: string;
  canInsertLineReference?: boolean;
  lineReferenceDisabledReason?: string;
  hasUnsavedChanges?: boolean;
  scrollRatio?: number;
  onScrollRatioChange?: (ratio: number) => void;
  onAuthExpired?: () => void;
  onOpenFile: (path: string, hash?: string) => void;
  onOpenFileReference?: (reference: TerminalFileReference) => void;
  onOpenWebLink?: (url: string) => Promise<void>;
  onInsertLineReference?: (reference: string) => void;
  onRevealSourceLine?: (line: number) => void;
}

interface MarkdownRenderResult {
  html: string;
  mermaidBlocks: string[];
}

interface ZoomedMarkdownImage {
  src: string;
  alt: string;
  assetPath?: string;
  revokeOnClose?: boolean;
}

let markdown: MarkdownIt | null = null;

function hashString(value: string): string {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash).toString(36);
}

function getMarkdownRenderer(): MarkdownIt {
  if (markdown) {
    return markdown;
  }

  const renderer = new MarkdownIt({
    html: false,
    linkify: true,
    typographer: true,
  })
    .use(anchor, {
      permalink: anchor.permalink.linkInsideHeader({
        symbol: "#",
        placement: "after",
        class:
          "ml-2 text-slate-500 no-underline opacity-0 group-hover:opacity-100",
      }),
    })
    .use(taskLists, { enabled: false })
    .use(footnote);
  addMarkdownSourceLineMetadata(renderer);

  const defaultFence =
    renderer.renderer.rules.fence?.bind(renderer.renderer) ??
    ((tokens, index, options, env, self) =>
      self.renderToken(tokens, index, options));

  renderer.renderer.rules.fence = (tokens, index, options, env, self) => {
    const token = tokens[index];
    const info = token?.info.trim().split(/\s+/)[0]?.toLowerCase();
    if (info !== "mermaid" || !token) {
      return defaultFence(tokens, index, options, env, self);
    }
    const renderEnv = env as { mermaidBlocks?: string[] };
    renderEnv.mermaidBlocks ??= [];
    const blockIndex = renderEnv.mermaidBlocks.push(token.content) - 1;
    token.attrJoin("class", "terminal-markdown-mermaid");
    token.attrSet("data-mermaid-index", String(blockIndex));
    return `<div${self.renderAttrs(token)}><pre>${renderer.utils.escapeHtml(token.content)}</pre></div>`;
  };

  const defaultImage =
    renderer.renderer.rules.image?.bind(renderer.renderer) ??
    ((tokens, index, options, env, self) =>
      self.renderToken(tokens, index, options));

  renderer.renderer.rules.image = (tokens, index, options, env, self) => {
    const token = tokens[index];
    const src = token?.attrGet("src") ?? "";
    const renderEnv = env as { currentPath?: string };
    const assetPath = renderEnv.currentPath
      ? resolveMarkdownPreviewAssetPath(renderEnv.currentPath, src)
      : null;
    if (token && !renderEnv.currentPath && !/^https?:\/\//i.test(src)) {
      return `<span class="text-slate-500">图片不可用：${renderer.utils.escapeHtml(token.content || src)}</span>`;
    }
    if (!token || !assetPath) {
      return defaultImage(tokens, index, options, env, self);
    }
    const alt = token.content || token.attrGet("alt") || assetPath;
    return `<span class="terminal-markdown-local-image" data-preview-src="${renderer.utils.escapeHtml(
      src,
    )}" data-preview-asset-path="${renderer.utils.escapeHtml(
      assetPath,
    )}" data-preview-alt="${renderer.utils.escapeHtml(alt)}">Loading image...</span>`;
  };

  renderer.validateLink = (url) => {
    const normalized = url.trim().toLowerCase();
    return !(
      normalized.startsWith("javascript:") ||
      normalized.startsWith("vbscript:") ||
      normalized.startsWith("data:")
    );
  };

  markdown = renderer;
  return renderer;
}

function renderMarkdown(
  content: string,
  currentPath: string | undefined,
): MarkdownRenderResult {
  const env: { currentPath?: string; mermaidBlocks: string[] } = {
    currentPath,
    mermaidBlocks: [],
  };
  const rawHtml = getMarkdownRenderer().render(content, env);
  return {
    html: DOMPurify.sanitize(rawHtml, {
      ADD_ATTR: [
        "target",
        "rel",
        "data-mermaid-index",
        "data-preview-src",
        "data-preview-asset-path",
        "data-preview-alt",
        "data-source-start",
        "data-source-end",
      ],
    }),
    mermaidBlocks: env.mermaidBlocks,
  };
}

function TerminalMarkdownImageLightbox({
  image,
  onClose,
}: {
  image: ZoomedMarkdownImage | null;
  onClose: () => void;
}) {
  if (!image) {
    return null;
  }

  return (
    <RunweaveImageLightbox
      alt={image.alt}
      onClose={onClose}
      open
      src={image.src}
      title={image.assetPath ?? image.alt}
    />
  );
}

export const TerminalMarkdownPreview = memo(function TerminalMarkdownPreview({
  apiBase,
  token,
  projectId,
  content,
  path,
  externalScroll = false,
  lineReferencePath,
  canInsertLineReference = false,
  lineReferenceDisabledReason,
  hasUnsavedChanges = false,
  scrollRatio,
  onScrollRatioChange,
  onAuthExpired,
  onOpenFile,
  onOpenFileReference,
  onOpenWebLink,
  onInsertLineReference,
  onRevealSourceLine,
}: TerminalMarkdownPreviewProps) {
  const instanceId = useId().replace(/:/g, "");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const quoteCopyTimersRef = useRef<Map<HTMLButtonElement, number>>(new Map());
  const mermaidCopyTimersRef = useRef<Map<HTMLButtonElement, number>>(new Map());
  const zoomedBlobUrlRef = useRef<string | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [zoomedImage, setZoomedImage] = useState<ZoomedMarkdownImage | null>(
    null,
  );
  const rendered = useMemo(
    () => renderMarkdown(content, path),
    [content, path],
  );
  const renderedHtml = useMemo(
    () => ({ __html: rendered.html }),
    [rendered.html],
  );
  const updateZoomedImage = useMemoizedFn(
    (next: ZoomedMarkdownImage | null) => {
      if (zoomedBlobUrlRef.current && zoomedBlobUrlRef.current !== next?.src) {
        URL.revokeObjectURL(zoomedBlobUrlRef.current);
        zoomedBlobUrlRef.current = null;
      }
      if (next?.revokeOnClose) {
        zoomedBlobUrlRef.current = next.src;
      }
      setZoomedImage(next);
    },
  );
  const closeZoomedImage = useMemoizedFn(() => {
    updateZoomedImage(null);
  });

  useEffect(() => {
    updateZoomedImage(null);
  }, [content, path, updateZoomedImage]);

  useEffect(() => {
    return () => {
      if (zoomedBlobUrlRef.current) {
        URL.revokeObjectURL(zoomedBlobUrlRef.current);
        zoomedBlobUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (scrollRatio === undefined) {
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const maxScrollTop = Math.max(
      0,
      container.scrollHeight - container.clientHeight,
    );
    container.scrollTop = maxScrollTop * Math.min(Math.max(scrollRatio, 0), 1);
  }, [scrollRatio]);

  useEffect(() => {
    if (rendered.mermaidBlocks.length === 0) {
      return;
    }
    let cancelled = false;
    const timers = mermaidCopyTimersRef.current;
    initializeTerminalMermaid();
    const renderDiagrams = async (): Promise<void> => {
      const container = containerRef.current;
      if (!container) {
        return;
      }
      const targets = Array.from(
        container.querySelectorAll<HTMLElement>(".terminal-markdown-mermaid"),
      );
      for (const target of targets) {
        if (cancelled) {
          return;
        }
        const index = Number(target.dataset.mermaidIndex);
        const source = rendered.mermaidBlocks[index];
        if (!source) {
          continue;
        }
        const id = `terminal-mermaid-${instanceId}-${index}-${hashString(`${path ?? ""}:${index}:${source}`)}`;
        try {
          const result = await mermaid.render(id, source);
          if (!cancelled) {
            renderMermaidCard(target, source, result.svg);
          }
        } catch (error) {
          cleanupMermaidRenderArtifacts(id);
          if (!cancelled) {
            renderMermaidErrorCard(target, source, error);
          }
        }
      }
    };
    void renderDiagrams();
    return () => {
      cancelled = true;
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, [path, rendered, instanceId]);

  useEffect(() => {
    if (!rendered.html.includes("terminal-markdown-local-image")) {
      return;
    }
    let cancelled = false;
    const objectUrls: string[] = [];
    const loadLocalImages = async (): Promise<void> => {
      const container = containerRef.current;
      if (!container) {
        return;
      }
      const placeholders = Array.from(
        container.querySelectorAll<HTMLElement>(
          ".terminal-markdown-local-image",
        ),
      );
      await Promise.all(
        placeholders.map(async (placeholder) => {
          const assetPath = placeholder.dataset.previewAssetPath;
          if (!assetPath) {
            return;
          }
          try {
            const blob = await getTerminalProjectPreviewAsset(
              apiBase,
              token,
              projectId,
              assetPath,
            );
            if (cancelled) {
              return;
            }
            const objectUrl = URL.createObjectURL(blob);
            objectUrls.push(objectUrl);
            const image = document.createElement("img");
            image.alt = placeholder.dataset.previewAlt ?? assetPath;
            image.dataset.previewAssetPath = assetPath;
            image.src = objectUrl;
            placeholder.replaceWith(image);
          } catch (error) {
            if (cancelled) {
              return;
            }
            if (error instanceof HttpError && error.status === 401) {
              onAuthExpired?.();
            }
            placeholder.replaceWith(
              Object.assign(document.createElement("span"), {
                className: "text-rose-300",
                textContent:
                  error instanceof Error
                    ? error.message
                    : "Image cannot be previewed",
              }),
            );
          }
        }),
      );
    };
    void loadLocalImages();
    return () => {
      cancelled = true;
      for (const objectUrl of objectUrls) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [apiBase, onAuthExpired, path, projectId, rendered, token]);

  useEffect(() => {
    if (!rendered.html.includes("<blockquote")) {
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const timers = quoteCopyTimersRef.current;
    const cleanup = enhanceTopLevelBlockquotes(container);
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
      cleanup();
    };
  }, [rendered]);

  return (
    <TerminalMarkdownReferenceControls
      externalScroll={externalScroll}
      containerRef={containerRef}
      lineReferencePath={lineReferencePath}
      canInsertLineReference={canInsertLineReference}
      lineReferenceDisabledReason={lineReferenceDisabledReason}
      hasUnsavedChanges={hasUnsavedChanges}
      resetKey={`${path}:${content}`}
      onInsertLineReference={onInsertLineReference}
      onRevealSourceLine={onRevealSourceLine}
      onScroll={(event) => {
        if (!onScrollRatioChange) {
          return;
        }
        const element = event.currentTarget;
        const maxScrollTop = Math.max(
          0,
          element.scrollHeight - element.clientHeight,
        );
        onScrollRatioChange(
          maxScrollTop > 0 ? element.scrollTop / maxScrollTop : 0,
        );
      }}
      onClick={(event) => {
        if (!(event.target instanceof Element)) {
          return;
        }
        const target = event.target;
        const mermaidActionButton = target.closest("[data-mermaid-action]");
        if (mermaidActionButton instanceof HTMLButtonElement) {
          event.preventDefault();
          event.stopPropagation();
          const card = mermaidActionButton.closest<HTMLElement>(
            ".terminal-markdown-mermaid",
          );
          if (!card) {
            return;
          }
          const action = mermaidActionButton.dataset.mermaidAction;
          if (action === "toggle-scale") {
            toggleMermaidCardScale(card);
            return;
          }
          if (action === "toggle-source") {
            toggleMermaidCardSource(card);
            return;
          }
          if (action === "zoom") {
            const lightbox = createMermaidLightboxBlobUrl(card);
            if (lightbox) {
              updateZoomedImage({
                src: lightbox.src,
                alt: lightbox.label,
                assetPath: lightbox.label,
                revokeOnClose: true,
              });
            }
            return;
          }
          if (action === "copy") {
            const index = Number(card.dataset.mermaidIndex);
            const source = rendered.mermaidBlocks[index];
            if (!source) {
              return;
            }
            const timers = mermaidCopyTimersRef.current;
            const existingTimer = timers.get(mermaidActionButton);
            if (existingTimer !== undefined) {
              window.clearTimeout(existingTimer);
              timers.delete(mermaidActionButton);
            }
            const writeClipboard = navigator.clipboard?.writeText
              ? navigator.clipboard.writeText(source)
              : Promise.reject(new Error("当前环境不支持剪贴板写入"));
            void writeClipboard
              .then(() => {
                if (!mermaidActionButton.isConnected) return;
                setMermaidCopyButtonState(mermaidActionButton, "copied");
                setLinkError(null);
                timers.set(
                  mermaidActionButton,
                  window.setTimeout(() => {
                    timers.delete(mermaidActionButton);
                    if (mermaidActionButton.isConnected) {
                      setMermaidCopyButtonState(mermaidActionButton, "idle");
                    }
                  }, 1800),
                );
              })
              .catch((error: unknown) => {
                if (!mermaidActionButton.isConnected) return;
                setMermaidCopyButtonState(mermaidActionButton, "error");
                setLinkError(
                  error instanceof Error
                    ? error.message
                    : "复制 Mermaid 源码失败，请重试",
                );
                timers.set(
                  mermaidActionButton,
                  window.setTimeout(() => {
                    timers.delete(mermaidActionButton);
                    if (mermaidActionButton.isConnected) {
                      setMermaidCopyButtonState(mermaidActionButton, "idle");
                    }
                  }, 2400),
                );
              });
          }
          return;
        }
        const quoteCopyButton = target.closest("[data-quote-copy-button='true']");
        if (quoteCopyButton instanceof HTMLButtonElement) {
          event.preventDefault();
          event.stopPropagation();
          const blockquote = quoteCopyButton.closest<HTMLElement>(
            "blockquote[data-quote-copy-root='true']",
          );
          if (!blockquote) {
            return;
          }
          const timers = quoteCopyTimersRef.current;
          const existingTimer = timers.get(quoteCopyButton);
          if (existingTimer !== undefined) {
            window.clearTimeout(existingTimer);
            timers.delete(quoteCopyButton);
          }
          const payload = extractBlockquoteCopyPayload(blockquote);
          void writeBlockquoteToClipboard(payload)
            .then(() => {
              if (!quoteCopyButton.isConnected) return;
              setQuoteCopyButtonState(quoteCopyButton, "copied");
              setLinkError(null);
              timers.set(
                quoteCopyButton,
                window.setTimeout(() => {
                  timers.delete(quoteCopyButton);
                  if (quoteCopyButton.isConnected) {
                    setQuoteCopyButtonState(quoteCopyButton, "idle");
                  }
                }, 1800),
              );
            })
            .catch((error: unknown) => {
              if (!quoteCopyButton.isConnected) return;
              setQuoteCopyButtonState(quoteCopyButton, "error");
              setLinkError(
                error instanceof Error ? error.message : "复制引用失败，请重试",
              );
              timers.set(
                quoteCopyButton,
                window.setTimeout(() => {
                  timers.delete(quoteCopyButton);
                  if (quoteCopyButton.isConnected) {
                    setQuoteCopyButtonState(quoteCopyButton, "idle");
                  }
                }, 2400),
              );
            });
          return;
        }
        const anchorElement = target.closest("a[href]");
        if (anchorElement instanceof HTMLAnchorElement) {
          const href = anchorElement.getAttribute("href") ?? "";
          if (!path && onOpenFileReference && (/^\/(?!\/)/.test(href) || /^file:\/\//i.test(href))) {
            event.preventDefault();
            const reference = parseTerminalFileReference(href.startsWith("/") ? `file://${href}` : href);
            if (reference) {
              setLinkError(null);
              onOpenFileReference(reference);
            } else setLinkError("无法识别此文件链接或文件格式不支持预览");
            return;
          }
          if (!path && !/^https?:\/\//i.test(href) && !href.startsWith("#")) {
            event.preventDefault(); setLinkError("当前正文没有文件上下文，无法打开相对资源"); return;
          }
          const resolved = resolveMarkdownPreviewHref(path ?? "", href);
          if (resolved.kind === "preview-file") {
            event.preventDefault();
            setLinkError(null);
            onOpenFile(resolved.path, resolved.hash);
          } else if (resolved.kind === "same-document-hash") {
            event.preventDefault();
            document
              .getElementById(resolved.hash)
              ?.scrollIntoView({ block: "start" });
          } else if (resolved.kind === "external") {
            event.preventDefault();
            setLinkError(null);
            if (onOpenWebLink && /^https?:\/\//i.test(resolved.href)) {
              void onOpenWebLink(resolved.href).catch((error: unknown) => {
                setLinkError(error instanceof Error ? error.message : "打开网页失败，请重试");
              });
            } else {
              window.open(resolved.href, "_blank", "noreferrer");
            }
          } else if (resolved.kind === "outside-project") {
            event.preventDefault();
            setLinkError("Path is outside the project path");
          } else {
            event.preventDefault();
            setLinkError("Link is not supported");
          }
          return;
        }

        const imageElement = target.closest("img");
        if (imageElement instanceof HTMLImageElement) {
          event.preventDefault();
          updateZoomedImage({
            src: imageElement.currentSrc || imageElement.src,
            alt:
              imageElement.alt ||
              imageElement.dataset.previewAssetPath ||
              "Preview image",
            assetPath: imageElement.dataset.previewAssetPath,
          });
        }
      }}
    >
      {linkError ? (
        <div className="mb-3 rounded-lg border border-rose-900 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
          {linkError}
        </div>
      ) : null}
      <div
        className="max-w-none [&_a]:text-cyan-300 [&_a]:underline [&_blockquote]:border-l [&_blockquote]:border-slate-700 [&_blockquote]:pl-3 [&_code]:rounded [&_code]:bg-slate-900 [&_code]:px-1 [&_h1]:group [&_h1]:mb-3 [&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:group [&_h2]:mb-2 [&_h2]:mt-6 [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:group [&_h3]:mb-2 [&_h3]:mt-5 [&_h3]:text-lg [&_h3]:font-semibold [&_hr]:border-slate-800 [&_img]:my-4 [&_img]:max-w-full [&_img]:cursor-zoom-in [&_img]:rounded-lg [&_img]:border [&_img]:border-slate-800 [&_li]:my-1 [&_ol]:ml-5 [&_ol]:list-decimal [&_p]:my-3 [&_pre]:my-4 [&_pre]:overflow-auto [&_pre]:rounded-lg [&_pre]:bg-slate-900 [&_pre]:p-3 [&_table]:my-4 [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:border-slate-800 [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-slate-800 [&_th]:px-2 [&_th]:py-1 [&_ul]:ml-5 [&_ul]:list-disc"
        dangerouslySetInnerHTML={renderedHtml}
      />
      <TerminalMarkdownImageLightbox
        image={zoomedImage}
        onClose={closeZoomedImage}
      />
    </TerminalMarkdownReferenceControls>
  );
});
