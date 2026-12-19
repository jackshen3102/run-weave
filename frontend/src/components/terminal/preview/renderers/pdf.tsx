import type { TerminalPreviewChangeKind } from "@runweave/shared/terminal/preview";
import { useMemoizedFn } from "ahooks";
import {
  ChevronLeft,
  ChevronRight,
  Maximize,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Document, Page, pdfjs } from "react-pdf";
import "react-pdf/dist/Page/TextLayer.css";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { HttpError } from "../../../../services/http";
import { getTerminalProjectPreviewPdf } from "../../../../services/terminal/preview";
import { Button } from "../../../ui/button";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const PDFJS_ASSET_PREFIX = `/assets/pdfjs-${pdfjs.version}`;
const PDF_DOCUMENT_OPTIONS = {
  cMapUrl: new URL(`${PDFJS_ASSET_PREFIX}/cmaps/`, window.location.href).toString(),
  cMapPacked: true,
  standardFontDataUrl: new URL(
    `${PDFJS_ASSET_PREFIX}/standard_fonts/`,
    window.location.href,
  ).toString(),
  wasmUrl: new URL(`${PDFJS_ASSET_PREFIX}/wasm/`, window.location.href).toString(),
};

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3] as const;
const MIN_ZOOM = ZOOM_STEPS[0];
const MAX_ZOOM = ZOOM_STEPS[7];
const MIN_PAGE_WIDTH = 180;
const VIEWPORT_HORIZONTAL_PADDING = 24;

interface TerminalPdfPreviewChangeTarget {
  kind: TerminalPreviewChangeKind;
  side: "old" | "new";
  version: string;
  baseOid?: string;
  commitOid?: string;
}

interface TerminalPdfPreviewProps {
  apiBase: string;
  token: string;
  projectId: string;
  path: string;
  onAuthExpired?: () => void;
  change?: TerminalPdfPreviewChangeTarget;
  onReload?: () => void;
}

function describePdfHttpError(error: unknown, isChange: boolean): string {
  if (error instanceof HttpError) {
    switch (error.status) {
      case 401:
        return "登录状态已过期，请重新登录";
      case 403:
        return "无权预览项目范围外的 PDF 文件";
      case 404:
        return "PDF 文件不存在，或电脑版本尚不支持 PDF 预览";
      case 409:
        return isChange
          ? "PDF 版本已变化，请重新加载"
          : "请先设置项目路径，或当前项目上下文不可用";
      case 413:
        return "PDF 文件超过 50 MiB 上限，暂不支持预览";
      case 415:
        return "此文件不是有效的 PDF 格式，或文件为空";
      default:
        return error.message;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

function describePdfParseError(error: unknown): string {
  if (
    error instanceof Error &&
    (error.name === "PasswordException" ||
      /password/i.test(error.message))
  ) {
    return "此 PDF 受密码保护，暂不支持预览";
  }
  return "PDF 文件已损坏或无法解析";
}

interface PdfToolbarProps {
  pagination: {
    pageNumber: number;
    numPages: number;
    pageInput: string;
    onPageInputChange: (value: string) => void;
    onCommitPageInput: () => void;
    onPrevPage: () => void;
    onNextPage: () => void;
  };
  zoomControl: {
    zoom: number;
    onZoomOut: () => void;
    onZoomIn: () => void;
    onFitWidth: () => void;
  };
}

function PdfPreviewToolbar({
  pagination,
  zoomControl,
}: PdfToolbarProps) {
  const {
    pageNumber,
    numPages,
    pageInput,
    onPageInputChange,
    onCommitPageInput,
    onPrevPage,
    onNextPage,
  } = pagination;
  const { zoom, onZoomOut, onZoomIn, onFitWidth } = zoomControl;
  return (
    <div
      data-testid="pdf-preview-toolbar"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-xs text-slate-300"
    >
      <div className="flex items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 w-7 rounded-md px-0"
          disabled={numPages <= 0 || pageNumber <= 1}
          onClick={onPrevPage}
          aria-label="上一页"
          title="上一页"
        >
          <ChevronLeft className="h-4 w-4" />
        </Button>
        <div className="flex items-center gap-1 text-slate-400">
          <span>第</span>
          <input
            type="text"
            inputMode="numeric"
            aria-label="页码"
            disabled={numPages <= 0}
            value={pageInput}
            onChange={(event) => onPageInputChange(event.target.value)}
            onBlur={onCommitPageInput}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                onCommitPageInput();
              }
            }}
            className="h-6 w-11 rounded border border-slate-700 bg-slate-950 px-1 text-center text-xs text-slate-100 focus:border-slate-500 focus:outline-none disabled:opacity-50"
          />
          <span>/ {numPages || 1} 页</span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 w-7 rounded-md px-0"
          disabled={numPages <= 0 || pageNumber >= numPages}
          onClick={onNextPage}
          aria-label="下一页"
          title="下一页"
        >
          <ChevronRight className="h-4 w-4" />
        </Button>
      </div>

      <div className="flex items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 w-7 rounded-md px-0"
          disabled={numPages <= 0 || zoom <= MIN_ZOOM}
          onClick={onZoomOut}
          aria-label="缩小"
          title="缩小"
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={[
            "h-7 gap-1 rounded-md px-2 text-xs",
            zoom === 1 ? "bg-slate-800 text-slate-100" : "text-slate-300",
          ].join(" ")}
          disabled={numPages <= 0}
          onClick={onFitWidth}
          aria-label="适应宽度"
          title="适应宽度"
        >
          <Maximize className="h-3 w-3" />
          <span>{zoom === 1 ? "适应宽度" : `${Math.round(zoom * 100)}%`}</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 w-7 rounded-md px-0"
          disabled={numPages <= 0 || zoom >= MAX_ZOOM}
          onClick={onZoomIn}
          aria-label="放大"
          title="放大"
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}

function usePdfBlobLoader(params: {
  apiBase: string;
  token: string;
  projectId: string;
  path: string;
  retry: number;
  change?: TerminalPdfPreviewChangeTarget;
  onAuthExpired?: () => void;
  onResetDocumentState: () => void;
}) {
  const {
    apiBase,
    token,
    projectId,
    path,
    retry,
    change,
    onAuthExpired,
    onResetDocumentState,
  } = params;
  const [pdfBlob, setPdfBlob] = useState<Blob | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<string | null>(null);

  const changeKind = change?.kind;
  const changeSide = change?.side;
  const changeVersion = change?.version;
  const changeBaseOid = change?.baseOid;
  const changeCommitOid = change?.commitOid;

  useEffect(() => {
    const controller = new AbortController();
    const changeTarget =
      changeKind && changeSide && changeVersion
        ? {
            kind: changeKind,
            side: changeSide,
            version: changeVersion,
            baseOid: changeBaseOid,
            commitOid: changeCommitOid,
          }
        : undefined;
    setLoading(true);
    setFailure(null);
    setPdfBlob(null);
    onResetDocumentState();

    void getTerminalProjectPreviewPdf(apiBase, token, projectId, path, {
      signal: controller.signal,
      change: changeTarget,
    })
      .then((blob) => {
        if (controller.signal.aborted) {
          return;
        }
        setPdfBlob(blob);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof HttpError && error.status === 401) {
          onAuthExpired?.();
        }
        setFailure(describePdfHttpError(error, Boolean(changeTarget)));
        setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [
    apiBase,
    changeBaseOid,
    changeCommitOid,
    changeKind,
    changeSide,
    changeVersion,
    onAuthExpired,
    onResetDocumentState,
    path,
    projectId,
    retry,
    token,
  ]);

  return { pdfBlob, setPdfBlob, loading, failure, setFailure };
}

export function TerminalPdfPreview({
  apiBase,
  token,
  projectId,
  path,
  onAuthExpired,
  change,
  onReload,
}: TerminalPdfPreviewProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [retry, setRetry] = useState(0);
  const [numPages, setNumPages] = useState(0);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [zoom, setZoom] = useState<number>(1);
  const [baseWidth, setBaseWidth] = useState<number>(480);

  const resetDocumentState = useMemoizedFn(() => {
    setNumPages(0);
    setPageNumber(1);
    setPageInput("1");
  });

  const { pdfBlob, setPdfBlob, loading, failure, setFailure } =
    usePdfBlobLoader({
      apiBase,
      token,
      projectId,
      path,
      retry,
      change,
      onAuthExpired,
      onResetDocumentState: resetDocumentState,
    });

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) {
      return;
    }
    const updateWidth = (rawWidth: number) => {
      if (rawWidth <= 0) {
        return;
      }
      const next = Math.max(
        MIN_PAGE_WIDTH,
        Math.floor(rawWidth - VIEWPORT_HORIZONTAL_PADDING),
      );
      setBaseWidth((prev) => (prev === next ? prev : next));
    };
    updateWidth(element.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        updateWidth(entry.contentRect.width);
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [failure, loading]);

  const goToPage = useMemoizedFn((targetPage: number) => {
    if (numPages <= 0) {
      return;
    }
    const clamped = Math.min(numPages, Math.max(1, Math.trunc(targetPage)));
    setPageNumber(clamped);
    setPageInput(String(clamped));
    viewportRef.current?.scrollTo({ top: 0 });
  });

  const handlePrevPage = useMemoizedFn(() => goToPage(pageNumber - 1));
  const handleNextPage = useMemoizedFn(() => goToPage(pageNumber + 1));

  const handleCommitPageInput = useMemoizedFn(() => {
    const parsed = Number.parseInt(pageInput.trim(), 10);
    if (Number.isNaN(parsed)) {
      setPageInput(String(pageNumber));
      return;
    }
    goToPage(parsed);
  });

  const handleZoomOut = useMemoizedFn(() => {
    const lower = [...ZOOM_STEPS].reverse().find((step) => step < zoom);
    if (lower !== undefined) {
      setZoom(lower);
    }
  });

  const handleZoomIn = useMemoizedFn(() => {
    const higher = ZOOM_STEPS.find((step) => step > zoom);
    if (higher !== undefined) {
      setZoom(higher);
    }
  });

  const handleFitWidth = useMemoizedFn(() => {
    setZoom(1);
  });

  const handlePassword = useMemoizedFn(() => {
    setPdfBlob(null);
    setFailure("此 PDF 受密码保护，暂不支持预览");
  });

  const handleDocumentLoadSuccess = useMemoizedFn(
    (doc: { numPages: number }) => {
      setNumPages(doc.numPages);
      setPageNumber(1);
      setPageInput("1");
    },
  );

  const handleDocumentError = useMemoizedFn((error: Error) => {
    setPdfBlob(null);
    setFailure(describePdfParseError(error));
  });

  const handleKeyDown = useMemoizedFn(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("input, textarea, select")
      ) {
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        handlePrevPage();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        handleNextPage();
      }
    },
  );

  if (failure) {
    return (
      <div
        data-testid="pdf-preview-error"
        className="flex h-full min-h-0 flex-col items-start justify-center gap-3 bg-slate-950 px-6"
      >
        <p role="alert" className="text-sm text-rose-300">
          {failure}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            setRetry((current) => current + 1);
            onReload?.();
          }}
        >
          {change ? "重新加载" : "重试"}
        </Button>
      </div>
    );
  }

  return (
    <div
      data-testid="pdf-preview-container"
      tabIndex={0}
      onKeyDown={handleKeyDown}
      className="flex h-full min-h-0 flex-col bg-slate-950 focus:outline-none"
    >
      <PdfPreviewToolbar
        pagination={{
          pageNumber,
          numPages,
          pageInput,
          onPageInputChange: setPageInput,
          onCommitPageInput: handleCommitPageInput,
          onPrevPage: handlePrevPage,
          onNextPage: handleNextPage,
        }}
        zoomControl={{
          zoom,
          onZoomOut: handleZoomOut,
          onZoomIn: handleZoomIn,
          onFitWidth: handleFitWidth,
        }}
      />
      <div
        ref={viewportRef}
        className="min-h-0 flex-1 overflow-auto p-3"
      >
        {loading || !pdfBlob ? (
          <p
            role="status"
            className="flex h-full items-center justify-center text-xs text-slate-400"
          >
            正在加载 PDF…
          </p>
        ) : (
          <Document
            file={pdfBlob}
            options={PDF_DOCUMENT_OPTIONS}
            className="flex min-w-fit justify-center"
            loading={
              <p role="status" className="py-8 text-xs text-slate-400">
                正在解析 PDF…
              </p>
            }
            onPassword={handlePassword}
            onLoadSuccess={handleDocumentLoadSuccess}
            onLoadError={handleDocumentError}
            onSourceError={handleDocumentError}
          >
            {numPages > 0 ? (
              <div className="bg-white shadow-lg">
                <Page
                  pageNumber={pageNumber}
                  width={baseWidth}
                  scale={zoom}
                  renderAnnotationLayer={false}
                  renderForms={false}
                  renderTextLayer={true}
                  onLoadError={handleDocumentError}
                  onRenderError={handleDocumentError}
                />
              </div>
            ) : null}
          </Document>
        )}
      </div>
    </div>
  );
}
