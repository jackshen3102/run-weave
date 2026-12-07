#!/usr/bin/env node
/* global window, document, location, getComputedStyle, MutationObserver */
/**
 * Core P0/P1 Frontend Terminal Rendering & Echo Performance Benchmark.
 *
 * Drives the REAL built frontend (`frontend/dist`) served by an isolated Runweave Backend
 * inside Playwright Chromium (no synthetic unit tests, no fixed ports, no spec-file conflicts).
 *
 * Measures:
 * 1. Terminal cold open duration (`terminalOpenMs`)
 * 2. Interactive echo paint latency via built-in `window.__terminalPerfProbeEvents`
 *    requiring all 4 stages (captured, received, rendered, painted) for all 20 BV_ markers
 * 3. Browser main-thread Long Tasks (`longTaskCount`, `longTaskMaxMs`)
 * 4. Hidden cached surface DOM mutation leakage (`hiddenSurfaceDomMutations`)
 * 5. Renderer JS heap footprint (`jsHeapUsedMb`)
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startIsolatedBackend, summarizeMs } from "./harness.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const FRONTEND_DIST = path.join(REPO_ROOT, "frontend/dist");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loginInBrowser(page, baseUrl, username, password) {
  await page.goto(`${baseUrl}/login`, { waitUntil: "domcontentloaded" });
  const userInput = page
    .locator(
      'input[type="text"], input[name="username"], input[autocomplete="username"]',
    )
    .first();
  const passInput = page.locator('input[type="password"]').first();
  await userInput.waitFor({ state: "visible", timeout: 15_000 });
  await userInput.fill(username);
  await passInput.fill(password);
  await page.locator('button[type="submit"]').first().click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
    timeout: 15_000,
    waitUntil: "commit",
  });
}

export async function runFrontendBench(options = {}) {
  if (!existsSync(path.join(FRONTEND_DIST, "index.html"))) {
    throw new Error(
      "frontend/dist/index.html not found. Run `pnpm --filter @runweave/frontend build` first.",
    );
  }

  const probeCount = options.probeCount ?? 20;
  const sessionCount = options.sessionCount ?? 4;
  const harness = await startIsolatedBackend({ frontendDistDir: FRONTEND_DIST });
  let browser;
  try {
    // 1. Seed project + multiple sessions with realistic scrollback output
    const projRes = await harness.api("POST", "/api/terminal/project", {
      name: "perf-fe-project",
      path: harness.workspaceDir,
    });
    if (!projRes.ok || !projRes.json?.projectId) {
      throw new Error(`Failed to create project: ${projRes.status}`);
    }
    const projectId = projRes.json.projectId;

    const sessionIds = [];
    for (let i = 0; i < sessionCount; i += 1) {
      const sessRes = await harness.api("POST", "/api/terminal/session", {
        projectId,
      });
      if (!sessRes.ok || !sessRes.json?.terminalSessionId) {
        throw new Error(`Failed to create session ${i}: ${sessRes.status}`);
      }
      const sid = sessRes.json.terminalSessionId;
      await harness.api("PATCH", `/api/terminal/session/${sid}`, {
        alias: `PERF_TAB_${i}`,
      });
      sessionIds.push(sid);
    }

    // Seed 2,000 lines into each session so xterm buffers have realistic scrollback
    for (const sid of sessionIds) {
      await harness.api("POST", `/api/terminal/session/${sid}/input`, {
        data: "seq 1 2000 | sed 's/^/SEED_OUTPUT_LINE_/'",
        mode: "line",
      });
    }
    await sleep(1_500);

    // 2. Launch headless Chromium (falling back to installed Chrome channel on local dev machines)
    const launchOpts = {
      headless: true,
      args: ["--enable-precise-memory-info"],
    };
    try {
      browser = await chromium.launch(launchOpts);
    } catch (error) {
      if (String(error?.message ?? "").includes("Executable doesn't exist")) {
        browser = await chromium.launch({ ...launchOpts, channel: "chrome" });
      } else {
        throw error;
      }
    }
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();

    await page.addInitScript(() => {
      window.__terminalPerfProbeEvents = [];
      window.__perfLongTasks = [];
      window.__longTaskObserverInstalled = false;
      try {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            window.__perfLongTasks.push({
              startTime: entry.startTime,
              duration: entry.duration,
            });
          }
        });
        observer.observe({ type: "longtask", buffered: true });
        window.__longTaskObserverInstalled = true;
      } catch {
        window.__longTaskObserverInstalled = false;
      }
    });

    await loginInBrowser(page, harness.baseUrl, harness.username, harness.password);

    // 3. Measure cold open duration on the primary session, then switch through
    //    sessions 1..N-1 via SPA tab clicks so all 4 surfaces enter the frontend cache,
    //    and finally switch back to session 0 as the active visible surface.
    const openStarted = performance.now();
    await page.goto(`${harness.baseUrl}/terminal/${sessionIds[0]}`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .locator(".xterm")
      .first()
      .waitFor({ state: "visible", timeout: 15_000 });
    await page
      .locator(".xterm-helper-textarea")
      .first()
      .waitFor({ state: "attached", timeout: 15_000 });
    const terminalOpenMs = Number((performance.now() - openStarted).toFixed(2));
    await sleep(400);

    for (let i = 1; i < sessionIds.length; i += 1) {
      await page.getByText(`PERF_TAB_${i}`, { exact: true }).first().click();
      await page.waitForURL(
        (url) => url.pathname.endsWith(`/terminal/${sessionIds[i]}`),
        { timeout: 15_000, waitUntil: "commit" },
      );
      await sleep(500);
    }

    await page.getByText("PERF_TAB_0", { exact: true }).first().click();
    await page.waitForURL(
      (url) => url.pathname.endsWith(`/terminal/${sessionIds[0]}`),
      { timeout: 15_000, waitUntil: "commit" },
    );
    await sleep(600);

    // Count how many `.xterm` surfaces are currently mounted in DOM
    const mountedSurfaceCount = await page.evaluate(
      () => document.querySelectorAll(".xterm").length,
    );

    // 4. Measure hidden cached surface DOM mutation leakage:
    //    Observe `.xterm-rows` inside hidden surfaces while streaming output to background sessions.
    const hiddenObservedSurfaces = await page.evaluate(() => {
      window.__hiddenDomMutations = 0;
      const observers = [];
      for (const xterm of document.querySelectorAll(".xterm")) {
        const style = getComputedStyle(xterm);
        const hidden =
          style.visibility === "hidden" ||
          style.display === "none" ||
          xterm.closest('[style*="visibility: hidden"]') !== null ||
          xterm.getBoundingClientRect().width === 0;
        if (!hidden) continue;
        const rows = xterm.querySelector(".xterm-rows") ?? xterm;
        const mo = new MutationObserver((records) => {
          window.__hiddenDomMutations += records.length;
        });
        mo.observe(rows, {
          childList: true,
          subtree: true,
          characterData: true,
        });
        observers.push(mo);
      }
      window.__hiddenMutationObservers = observers;
      return observers.length;
    });

    // Clear long tasks collected during initial page boot before steady-state measurement
    await page.evaluate(() => {
      window.__perfLongTasks = [];
      window.__terminalPerfProbeEvents = [];
    });

    // Stream output into hidden sessions (sessions 1..N-1)
    for (let i = 1; i < sessionIds.length; i += 1) {
      await harness.api("POST", `/api/terminal/session/${sessionIds[i]}/input`, {
        data: "seq 1 200 | sed 's/^/BG_STREAM_/'",
        mode: "line",
      });
    }

    // 5. Measure interactive WS keystroke echo paint latency on the active terminal.
    //    Run `cat` in session 0 so echo latency measures Runweave WS -> tmux -> PTY -> WS -> xterm -> paint
    //    without interference from user-specific shell rc plugins (e.g. zsh syntax highlighting / bracketed paste).
    await harness.api("POST", `/api/terminal/session/${sessionIds[0]}/input`, {
      data: "cat",
      mode: "line",
    });
    await sleep(300);

    const activeIdx = await page.locator(".xterm").evaluateAll((els) => {
      const idx = els.findIndex((el) => {
        const st = getComputedStyle(el);
        return (
          st.visibility !== "hidden" &&
          st.display !== "none" &&
          el.getBoundingClientRect().width > 0
        );
      });
      return idx >= 0 ? idx : 0;
    });
    await page.locator(".xterm").nth(activeIdx).click();
    await sleep(200);

    for (let i = 0; i < probeCount; i += 1) {
      const marker = `BV_ECHO_${i}`;
      await page.keyboard.insertText(`${marker}`);
      await page.keyboard.press("Enter");
      try {
        await page.waitForFunction(
          (m) =>
            (window.__terminalPerfProbeEvents || []).some(
              (e) =>
                e.event === "terminal.output.painted" &&
                e.details?.probeText === m,
            ),
          marker,
          { timeout: 5_000 },
        );
      } catch (err) {
        const snap = await page.evaluate(() => ({
          url: location.href,
          activeTag: document.activeElement?.tagName,
          activeClass: document.activeElement?.className,
          mountedSurfaces: document.querySelectorAll(".xterm").length,
          eventsTail: (window.__terminalPerfProbeEvents || []).slice(-12),
        }));
        throw new Error(
          `Timed out waiting for painted probe ${marker}: ${JSON.stringify(snap)}`,
          { cause: err },
        );
      }
      await sleep(60);
    }

    await sleep(400);

    // 6. Collect all browser metrics (require all 4 stages per probe sample)
    const collected = await page.evaluate(() => {
      for (const mo of window.__hiddenMutationObservers || []) {
        mo.disconnect();
      }
      const events = window.__terminalPerfProbeEvents || [];
      const longTasks = window.__perfLongTasks || [];
      const mem = performance.memory;

      const byProbe = new Map();
      for (const e of events) {
        const key = e.details?.probeText;
        if (!key) continue;
        if (!byProbe.has(key)) byProbe.set(key, {});
        const bucket = byProbe.get(key);
        if (!bucket[e.event]) bucket[e.event] = e;
      }

      const echoPaintMs = [];
      const outputReceivedMs = [];
      const outputRenderDurationMs = [];
      const outputPaintDelayMs = [];
      let completeFourStageCount = 0;

      for (const bucket of byProbe.values()) {
        const cap = bucket["terminal.input.captured"];
        const rec = bucket["terminal.output.received"];
        const ren = bucket["terminal.output.rendered"];
        const pnt = bucket["terminal.output.painted"];
        if (
          cap &&
          rec &&
          ren &&
          pnt &&
          typeof ren.details?.renderDurationMs === "number" &&
          typeof pnt.details?.paintDelayMs === "number"
        ) {
          completeFourStageCount += 1;
          outputReceivedMs.push(Math.max(0, rec.at - cap.at));
          echoPaintMs.push(Math.max(0, pnt.at - cap.at));
          outputRenderDurationMs.push(ren.details.renderDurationMs);
          outputPaintDelayMs.push(pnt.details.paintDelayMs);
        }
      }

      return {
        probeSamples: completeFourStageCount,
        longTaskObserverInstalled: Boolean(window.__longTaskObserverInstalled),
        echoPaintMs,
        outputReceivedMs,
        outputRenderDurationMs,
        outputPaintDelayMs,
        longTaskCount: longTasks.length,
        longTaskMaxMs: longTasks.length
          ? Number(Math.max(...longTasks.map((t) => t.duration)).toFixed(2))
          : 0,
        hiddenSurfaceDomMutations: window.__hiddenDomMutations || 0,
        jsHeapUsedMb: mem
          ? Number((mem.usedJSHeapSize / (1024 * 1024)).toFixed(2))
          : 0,
      };
    });

    const echoPaint = summarizeMs(collected.echoPaintMs);
    const outputReceived = summarizeMs(collected.outputReceivedMs);
    const outputRender = summarizeMs(collected.outputRenderDurationMs);
    const outputPaintDelay = summarizeMs(collected.outputPaintDelayMs);

    const metrics = {
      terminalOpenMs,
      mountedSurfaceCount,
      echoPaintP50Ms: echoPaint.p50,
      echoPaintP95Ms: echoPaint.p95,
      outputReceivedP95Ms: outputReceived.p95,
      outputRenderDurationP95Ms: outputRender.p95,
      outputPaintDelayP95Ms: outputPaintDelay.p95,
      longTaskCount: collected.longTaskCount,
      longTaskMaxMs: collected.longTaskMaxMs,
      hiddenSurfaceDomMutations: collected.hiddenSurfaceDomMutations,
      jsHeapUsedMb: collected.jsHeapUsedMb,
    };

    const preconditions = {
      probeSamples: collected.probeSamples,
      expectedProbeSamples: probeCount,
      hiddenObservedSurfaces,
      longTaskObserverInstalled: collected.longTaskObserverInstalled,
    };

    return {
      suite: "frontend",
      probeSamples: collected.probeSamples,
      preconditions,
      metrics,
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await harness.dispose();
  }
}

async function main() {
  const outArg = process.argv.find((a) => a.startsWith("--out="));
  const result = await runFrontendBench();
  if (outArg) {
    const outPath = path.resolve(outArg.slice("--out=".length));
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(result, null, 2));
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  await main();
}
