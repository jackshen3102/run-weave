/* global window, document, fetch, AbortSignal, crypto, TextEncoder */
// Playwright run-code consumes this file as one function expression; evaluate callbacks run in the browser.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions
async page => {
  // prepare substitutes only non-secret identity/range options into this expression.
  const options = /*BROWSE_OPTIONS*/ {};
  const tabs = [];
  const errors = [];
  const maxPages = 30;
  const deadline = Date.now() + 10 * 60 * 1000;

  const projectSections = contents => {
    const sections = [];
    let token = null;
    for (const entry of contents || []) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.continuationItemRenderer) {
        token = entry.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token || null;
        continue;
      }
      const isr = entry.itemSectionRenderer;
      if (!isr) continue;
      const titleObj = isr.header?.itemSectionHeaderRenderer?.title || {};
      const header = titleObj.simpleText || (titleObj.runs || []).map(r => r.text || "").join("") || "";
      const projected = [];
      for (const item of isr.contents || []) {
        if (!item || typeof item !== "object") continue;
        if (item.lockupViewModel) {
          const lm = item.lockupViewModel;
          const overlays = (lm.contentImage?.thumbnailViewModel?.overlays || []).filter(
            ov => ov && (ov.thumbnailBottomOverlayViewModel || ov.thumbnailOverlayBadgeViewModel),
          );
          projected.push({
            lockupViewModel: {
              contentId: lm.contentId,
              contentType: lm.contentType,
              metadata: lm.metadata,
              contentImage: { thumbnailViewModel: { overlays } },
            },
          });
        } else if (item.videoRenderer) {
          const v = item.videoRenderer;
          projected.push({
            videoRenderer: {
              videoId: v.videoId,
              title: v.title,
              ownerText: v.ownerText,
              longBylineText: v.longBylineText,
              lengthText: v.lengthText,
              thumbnailOverlays: (v.thumbnailOverlays || []).filter(o => o && o.thumbnailOverlayResumePlaybackRenderer),
            },
          });
        } else if (item.reelShelfRenderer) {
          projected.push({
            reelShelfRenderer: {
              items: (item.reelShelfRenderer.items || []).map(r => {
                if (r?.shortsLockupViewModel) {
                  const vm = r.shortsLockupViewModel;
                  return {
                    shortsLockupViewModel: {
                      entityId: vm.entityId,
                      onTap: vm.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId
                        ? { innertubeCommand: { reelWatchEndpoint: { videoId: vm.onTap.innertubeCommand.reelWatchEndpoint.videoId } } }
                        : {},
                      overlayMetadata: { primaryText: vm.overlayMetadata?.primaryText || {} },
                    },
                  };
                }
                if (r?.reelItemRenderer) {
                  return { reelItemRenderer: { videoId: r.reelItemRenderer.videoId, headline: r.reelItemRenderer.headline } };
                }
                return r;
              }),
            },
          });
        } else {
          projected.push({ [Object.keys(item)[0] || "unknown"]: true });
        }
      }
      sections.push({ header, contents: projected });
    }
    return { sections, token };
  };

  const pageSig = sections =>
    JSON.stringify(
      sections.slice(0, 3).map(sec => [
        sec.header,
        (sec.contents || []).slice(0, 10).map(it => it.lockupViewModel?.contentId || it.videoRenderer?.videoId || null),
      ]),
    );

  const readHistoryPage = async tab => {
    const resp = await tab.goto("https://www.youtube.com/feed/history", { waitUntil: "domcontentloaded", timeout: 30000 });
    await tab.waitForFunction(() => Boolean(window.ytcfg?.data_ && window.ytInitialData), { timeout: 20000 }).catch(() => {});
    const status = resp ? resp.status() : 0;
    const url = tab.url();
    if (url.includes("accounts.google.com") || url.includes("consent.google.com") || status === 401 || status === 403) {
      throw new Error("NEEDS_LOGIN");
    }
    const raw = await tab.evaluate(() => {
      const cfg = window.ytcfg?.data_ || null;
      const init = window.ytInitialData || null;
      const tabs = init?.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
      const selected = tabs.find(t => t.tabRenderer?.selected) || tabs[0];
      const contents = selected?.tabRenderer?.content?.sectionListRenderer?.contents || [];
      return {
        loggedIn: Boolean(cfg?.LOGGED_IN),
        datasyncId: typeof cfg?.DATASYNC_ID === "string" ? cfg.DATASYNC_ID.trim() : "",
        apiKey: cfg?.INNERTUBE_API_KEY || "",
        clientVersion: cfg?.INNERTUBE_CLIENT_VERSION || "2.20261125.00.00",
        hl: cfg?.HL || "zh-CN",
        gl: cfg?.GL || "US",
        sessionIndex: String(cfg?.SESSION_INDEX ?? "0"),
        contents,
      };
    });
    if (!raw.loggedIn) throw new Error("NEEDS_LOGIN");
    if (!raw.datasyncId) throw new Error("IDENTITY_UNAVAILABLE");
    return { account: "youtube:" + raw.datasyncId, ...raw };
  };

  try {
    const ytTab = await page.context().newPage();
    tabs.push(ytTab);
    const first = await readHistoryPage(ytTab);
    const identityBefore = first.account;
    if (options.externalAccountId && identityBefore !== options.externalAccountId) {
      throw new Error("ACCOUNT_CHANGED");
    }
    if (options.probe) return { identityBefore };

    const firstProj = projectSections(first.contents);
    const baselineSig = pageSig(firstProj.sections);
    const rawSections = [...firstProj.sections];
    let token = firstProj.token;
    let pages = 1;
    let stable = !token;

    // Fetch continuation pages only if requested start date is older than ~25 days (page 1 covers ~38 days)
    const fromMs = options.from ? Date.parse(options.from + "T00:00:00+08:00") : Date.now();
    const ageDays = (Date.now() - fromMs) / 86400000;
    const needMorePages = Boolean(token) && (Boolean(options.fetchContinuations) || ageDays > 25);
    if (needMorePages) {
      const seen = new Set();
      const ytCookies = await page.context().cookies(["https://www.youtube.com/feed/history"]);
      const sapisid =
        (ytCookies.find(c => c.name === "SAPISID") || ytCookies.find(c => c.name === "__Secure-3PAPISID"))?.value || "";
      for (let i = 0; i < maxPages - 1; i++) {
        if (!token) { stable = true; break; }
        if (Date.now() > deadline) { errors.push("RUN_BUDGET_EXCEEDED"); break; }
        if (seen.has(token)) { errors.push("PAGINATION_LOOP"); break; }
        seen.add(token);
        const contRes = await ytTab.evaluate(
          async args => {
            const ts = Math.floor(Date.now() / 1000);
            const enc = new TextEncoder().encode(`${ts} ${args.sapisid} https://www.youtube.com`);
            const buf = await crypto.subtle.digest("SHA-1", enc);
            const hex = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
            const r = await fetch(`https://www.youtube.com/youtubei/v1/browse?key=${encodeURIComponent(args.apiKey)}`, {
              method: "POST",
              credentials: "include",
              signal: AbortSignal.timeout(20000),
              headers: {
                "Content-Type": "application/json",
                Authorization: `SAPISIDHASH ${ts}_${hex}`,
                "X-Goog-AuthUser": args.sessionIndex,
                "X-Origin": "https://www.youtube.com",
              },
              body: JSON.stringify({
                context: { client: { clientName: "WEB", clientVersion: args.clientVersion, hl: args.hl, gl: args.gl } },
                continuation: args.token,
              }),
            });
            if (r.status === 401 || r.status === 403) return { status: r.status };
            if (r.status !== 200) return { status: r.status };
            const data = await r.json();
            const items = [];
            for (const act of data.onResponseReceivedActions || []) {
              items.push(...(act.appendContinuationItemsAction?.continuationItems || []));
            }
            return { status: 200, items };
          },
          {
            apiKey: first.apiKey,
            clientVersion: first.clientVersion,
            hl: first.hl,
            gl: first.gl,
            sessionIndex: first.sessionIndex,
            sapisid,
            token,
          },
        );
        if (contRes.status === 401 || contRes.status === 403) throw new Error("NEEDS_LOGIN");
        if (contRes.status !== 200) { errors.push("HISTORY_UNAVAILABLE_OR_PARSE_FAILED"); break; }
        const proj = projectSections(contRes.items);
        pages++;
        rawSections.push(...proj.sections);
        token = proj.token;
        if (!token) { stable = true; break; }
        if (i === maxPages - 2) errors.push("PAGE_CAP_REACHED");
      }
    } else {
      stable = true;
    }

    // Optional MyActivity exact timestamp enrichment
    let myactivityHtml = "";
    const myactivityErrors = [];
    if (options.enableMyActivityTimestamps !== false) {
      try {
        const maTab = await page.context().newPage();
        tabs.push(maTab);
        const maResp = await maTab.goto("https://myactivity.google.com/product/youtube?pli=1", {
          waitUntil: "domcontentloaded",
          timeout: 25000,
        });
        await maTab.waitForTimeout(1500);
        if (maResp && maResp.status() === 200 && !maTab.url().includes("accounts.google.com")) {
          myactivityHtml = await maTab.evaluate(() => document.body ? document.body.innerHTML : "");
        } else {
          myactivityErrors.push("MYACTIVITY_TIMESTAMPS_UNAVAILABLE");
        }
      } catch {
        myactivityErrors.push("MYACTIVITY_TIMESTAMPS_UNAVAILABLE");
      }
    }

    // Recheck identity & homepage stability
    const after = await readHistoryPage(ytTab);
    if (after.account !== identityBefore) throw new Error("ACCOUNT_CHANGED_DURING_RUN");
    const afterProj = projectSections(after.contents);
    const historyUnchanged = pageSig(afterProj.sections) === baselineSig;
    if (!historyUnchanged) errors.push("HISTORY_CHANGED_DURING_CONTENT_READ");

    return {
      identityBefore,
      identityAfter: after.account,
      historyUnchanged,
      pages,
      stable,
      errors,
      rawSections,
      myactivityHtml,
      myactivityErrors,
    };
  } finally {
    for (const tab of tabs) {
      await tab.close().catch(() => {});
    }
  }
}
