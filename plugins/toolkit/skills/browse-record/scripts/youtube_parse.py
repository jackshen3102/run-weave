"""Pure YouTube history HTML/InnerTube/MyActivity parsers and Stage 1 metadata assembly."""
import datetime as dt
import html as html_lib
import json
from pathlib import Path
import re
import shutil
import subprocess
import uuid
from zoneinfo import ZoneInfo

import suiji

TZ = ZoneInfo("Asia/Shanghai")
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
DEFAULT_YOUTUBE_POLICY = {
    "enableMyActivityTimestamps": True,
    "minProgressPercent": 10,
    "maxDailyEnrichVideos": 5,
    "maxDailyAudioMinutes": 180,
    "maxSingleVideoMinutes": 90,
}

ZH_WEEKDAYS = {
    "星期一": 0, "周一": 0,
    "星期二": 1, "周二": 1,
    "星期三": 2, "周三": 2,
    "星期四": 3, "周四": 3,
    "星期五": 4, "周五": 4,
    "星期六": 5, "周六": 5,
    "星期日": 6, "星期天": 6, "周日": 6, "周天": 6,
}
EN_WEEKDAYS = {
    "monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3,
    "friday": 4, "saturday": 5, "sunday": 6,
}
EN_MONTHS = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
    "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7,
    "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
}


def require(ok, code):
    if not ok:
        raise suiji.Failure(code)


def merge_youtube_policy(config):
    raw = config.get("youtube") or {}
    policy = dict(DEFAULT_YOUTUBE_POLICY)
    policy.update({k: v for k, v in raw.items() if k in DEFAULT_YOUTUBE_POLICY})
    policy["transcriptCacheDir"] = raw.get("transcriptCacheDir") or str(Path(config["stateDir"]) / "transcripts")
    return policy


youtube_policy = merge_youtube_policy


def extract_json_after(text, marker, required_key=None):
    pos = 0
    decoder = json.JSONDecoder()
    while True:
        idx = text.find(marker, pos)
        if idx < 0:
            return None
        start = text.find("{", idx + len(marker))
        if start < 0:
            return None
        try:
            obj, _ = decoder.raw_decode(text, start)
            if isinstance(obj, dict) and (not required_key or required_key in obj):
                return obj
        except json.JSONDecodeError:
            pass
        pos = idx + len(marker)


def parse_identity(cfg):
    if not isinstance(cfg, dict) or cfg.get("LOGGED_IN") is not True:
        raise suiji.Failure("NEEDS_LOGIN")
    datasync_id = cfg.get("DATASYNC_ID")
    require(isinstance(datasync_id, str) and datasync_id.strip(), "IDENTITY_UNAVAILABLE")
    return "youtube:" + datasync_id.strip()


def parse_date_header(header, now_date):
    if not isinstance(header, str):
        return None
    text = re.sub(r"\s+", " ", header).strip()
    if not text:
        return None
    low = text.lower()
    if text == "今天" or low == "today":
        return now_date.isoformat()
    if text == "昨天" or low == "yesterday":
        return (now_date - dt.timedelta(days=1)).isoformat()
    if text in ZH_WEEKDAYS:
        target = ZH_WEEKDAYS[text]
        delta = (now_date.weekday() - target) % 7
        return (now_date - dt.timedelta(days=7 if delta == 0 else delta)).isoformat()
    if low in EN_WEEKDAYS:
        target = EN_WEEKDAYS[low]
        delta = (now_date.weekday() - target) % 7
        return (now_date - dt.timedelta(days=7 if delta == 0 else delta)).isoformat()
    m = re.fullmatch(r"(\d{4})年(\d{1,2})月(\d{1,2})日", text)
    if m:
        return dt.date(int(m.group(1)), int(m.group(2)), int(m.group(3))).isoformat()
    m = re.fullmatch(r"(\d{1,2})月(\d{1,2})日", text)
    if m:
        month, day = int(m.group(1)), int(m.group(2))
        year = now_date.year
        candidate = dt.date(year, month, day)
        if candidate > now_date + dt.timedelta(days=1):
            candidate = dt.date(year - 1, month, day)
        return candidate.isoformat()
    m = re.fullmatch(r"([A-Za-z]{3,9})\s+(\d{1,2})(?:,\s*(\d{4}))?", text)
    if m and m.group(1).lower() in EN_MONTHS:
        month, day = EN_MONTHS[m.group(1).lower()], int(m.group(2))
        if m.group(3):
            return dt.date(int(m.group(3)), month, day).isoformat()
        candidate = dt.date(now_date.year, month, day)
        if candidate > now_date + dt.timedelta(days=1):
            candidate = dt.date(now_date.year - 1, month, day)
        return candidate.isoformat()
    m = re.fullmatch(r"(\d{1,2})\s+([A-Za-z]{3,9})(?:\s+(\d{4}))?", text)
    if m and m.group(2).lower() in EN_MONTHS:
        day, month = int(m.group(1)), EN_MONTHS[m.group(2).lower()]
        if m.group(3):
            return dt.date(int(m.group(3)), month, day).isoformat()
        candidate = dt.date(now_date.year, month, day)
        if candidate > now_date + dt.timedelta(days=1):
            candidate = dt.date(now_date.year - 1, month, day)
        return candidate.isoformat()
    return None


def parse_duration_seconds(text):
    if not isinstance(text, str):
        return None
    clean = text.strip()
    if not re.fullmatch(r"\d+(?::\d{2}){1,2}", clean):
        return None
    parts = [int(p) for p in clean.split(":")]
    if len(parts) == 2:
        return parts[0] * 60 + parts[1]
    return parts[0] * 3600 + parts[1] * 60 + parts[2]


def format_duration(seconds):
    if seconds is None or seconds < 0:
        return "未知"
    seconds = int(seconds)
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def extract_sections_from_initial_data(init):
    tabs = init.get("contents", {}).get("twoColumnBrowseResultsRenderer", {}).get("tabs", [])
    selected = next((t for t in tabs if t.get("tabRenderer", {}).get("selected")), tabs[0] if tabs else {})
    contents = selected.get("tabRenderer", {}).get("content", {}).get("sectionListRenderer", {}).get("contents", [])
    return _split_section_contents(contents)


def extract_sections_from_continuation(payload):
    sections, token = [], None
    for action in payload.get("onResponseReceivedActions", []):
        items = action.get("appendContinuationItemsAction", {}).get("continuationItems", [])
        sec, tok = _split_section_contents(items)
        sections.extend(sec)
        if tok:
            token = tok
    return sections, token


def _split_section_contents(contents):
    sections, token = [], None
    for entry in contents or []:
        if not isinstance(entry, dict):
            continue
        if "continuationItemRenderer" in entry:
            token = (
                entry["continuationItemRenderer"]
                .get("continuationEndpoint", {})
                .get("continuationCommand", {})
                .get("token")
            )
            continue
        isr = entry.get("itemSectionRenderer")
        if not isinstance(isr, dict):
            continue
        header_obj = isr.get("header", {}).get("itemSectionHeaderRenderer", {}).get("title", {})
        header = header_obj.get("simpleText") or "".join(
            r.get("text", "") for r in header_obj.get("runs", []) if isinstance(r, dict)
        )
        sections.append({"header": header or "", "contents": isr.get("contents", [])})
    return sections, token


def _parse_lockup_item(lm, errors):
    vid = lm.get("contentId")
    if not isinstance(vid, str) or not VIDEO_ID_RE.fullmatch(vid):
        errors.append("UNKNOWN_LOCKUP_VIDEO_ID")
        return None
    meta = lm.get("metadata", {}).get("lockupMetadataViewModel", {})
    title = (meta.get("title") or {}).get("content") or "YouTube 视频"
    rows = (meta.get("metadata", {}).get("contentMetadataViewModel") or {}).get("metadataRows") or []
    channel = ""
    if rows and isinstance(rows[0], dict):
        parts = rows[0].get("metadataParts") or []
        if parts and isinstance(parts[0], dict):
            channel = ((parts[0].get("text") or {}).get("content")) or ""
    progress_pct, duration_text = None, None
    overlays = (lm.get("contentImage", {}).get("thumbnailViewModel") or {}).get("overlays") or []
    for ov in overlays:
        if not isinstance(ov, dict):
            continue
        if "thumbnailBottomOverlayViewModel" in ov:
            bov = ov["thumbnailBottomOverlayViewModel"]
            pb = (bov.get("progressBar") or {}).get("thumbnailOverlayProgressBarViewModel") or {}
            if isinstance(pb.get("startPercent"), (int, float)):
                progress_pct = int(pb["startPercent"])
            for badge in bov.get("badges") or []:
                text = ((badge.get("thumbnailBadgeViewModel") or {}).get("text")) or ""
                if parse_duration_seconds(text) is not None:
                    duration_text = text.strip()
        elif "thumbnailOverlayBadgeViewModel" in ov:
            for badge in ov["thumbnailOverlayBadgeViewModel"].get("thumbnailBadges") or []:
                text = ((badge.get("thumbnailBadgeViewModel") or {}).get("text")) or ""
                if parse_duration_seconds(text) is not None:
                    duration_text = text.strip()
    return {
        "contentType": "video", "videoId": vid, "title": str(title).strip() or "YouTube 视频",
        "channel": str(channel).strip(), "durationText": duration_text,
        "durationSec": parse_duration_seconds(duration_text), "progressPct": progress_pct,
        "sourceUrl": f"https://www.youtube.com/watch?v={vid}",
    }


def _parse_video_renderer_item(v, errors):
    vid = v.get("videoId")
    if not isinstance(vid, str) or not VIDEO_ID_RE.fullmatch(vid):
        errors.append("UNKNOWN_VIDEO_RENDERER_ID")
        return None
    title = (
        "".join(r.get("text", "") for r in (v.get("title") or {}).get("runs", []))
        or (v.get("title") or {}).get("simpleText")
        or "YouTube 视频"
    )
    channel = (
        "".join(r.get("text", "") for r in (v.get("ownerText") or {}).get("runs", []))
        or "".join(r.get("text", "") for r in (v.get("longBylineText") or {}).get("runs", []))
    )
    duration_text = (v.get("lengthText") or {}).get("simpleText")
    progress_pct = None
    for ov in v.get("thumbnailOverlays") or []:
        rp = ov.get("thumbnailOverlayResumePlaybackRenderer") if isinstance(ov, dict) else None
        if rp and isinstance(rp.get("percentDurationWatched"), (int, float)):
            progress_pct = int(rp["percentDurationWatched"])
    return {
        "contentType": "video", "videoId": vid, "title": str(title).strip() or "YouTube 视频",
        "channel": str(channel).strip(), "durationText": duration_text,
        "durationSec": parse_duration_seconds(duration_text), "progressPct": progress_pct,
        "sourceUrl": f"https://www.youtube.com/watch?v={vid}",
    }


def _parse_reel_shelf_items(shelf):
    results = []
    for r in shelf.get("items") or []:
        if not isinstance(r, dict):
            continue
        if "shortsLockupViewModel" in r:
            vm = r["shortsLockupViewModel"]
            vid = vm.get("onTap", {}).get("innertubeCommand", {}).get("reelWatchEndpoint", {}).get("videoId")
            if not vid and isinstance(vm.get("entityId"), str):
                m = re.search(r"([A-Za-z0-9_-]{11})$", vm["entityId"])
                vid = m.group(1) if m else None
            if not isinstance(vid, str) or not VIDEO_ID_RE.fullmatch(vid):
                continue
            title = ((vm.get("overlayMetadata") or {}).get("primaryText") or {}).get("content") or "YouTube Shorts"
            results.append({
                "contentType": "short", "videoId": vid, "title": str(title).strip() or "YouTube Shorts",
                "channel": "", "durationText": None, "durationSec": None, "progressPct": None,
                "sourceUrl": f"https://www.youtube.com/shorts/{vid}",
            })
        elif "reelItemRenderer" in r:
            ri = r["reelItemRenderer"]
            vid = ri.get("videoId")
            if not isinstance(vid, str) or not VIDEO_ID_RE.fullmatch(vid):
                continue
            title = (ri.get("headline") or {}).get("simpleText") or "YouTube Shorts"
            results.append({
                "contentType": "short", "videoId": vid, "title": str(title).strip() or "YouTube Shorts",
                "channel": "", "durationText": None, "durationSec": None, "progressPct": None,
                "sourceUrl": f"https://www.youtube.com/shorts/{vid}",
            })
    return results


def parse_section_items(contents, errors):
    parsed = []
    for item in contents or []:
        if not isinstance(item, dict):
            continue
        if "lockupViewModel" in item:
            rec = _parse_lockup_item(item["lockupViewModel"], errors)
            if rec:
                parsed.append(rec)
        elif "videoRenderer" in item:
            rec = _parse_video_renderer_item(item["videoRenderer"], errors)
            if rec:
                parsed.append(rec)
        elif "reelShelfRenderer" in item:
            parsed.extend(_parse_reel_shelf_items(item["reelShelfRenderer"]))
        elif any(k in item for k in ("continuationItemRenderer", "messageRenderer", "shelfRenderer")):
            continue
        else:
            errors.append("UNKNOWN_ITEM_RENDERER:" + next(iter(item.keys()), "unknown"))
    return parsed


def _parse_hhmm(text):
    m = re.search(r"(上午|下午)?\s*(\d{1,2}):(\d{2})(?:\s*(AM|PM))?", text, re.I)
    if not m:
        return None
    zh_mer, hh, mm, en_mer = m.group(1), int(m.group(2)), int(m.group(3)), m.group(4)
    if mm > 59:
        return None
    if zh_mer == "下午" and hh < 12:
        hh += 12
    elif zh_mer == "上午" and hh == 12:
        hh = 0
    elif en_mer:
        mer = en_mer.upper()
        if mer == "PM" and hh < 12:
            hh += 12
        elif mer == "AM" and hh == 12:
            hh = 0
    return f"{hh:02d}:{mm:02d}" if hh <= 23 else None


def parse_myactivity_html(html_text, now_date):
    """Extract {(videoId, browseDate): 'YYYY-MM-DDTHH:MM:00+08:00'} for watched videos only."""
    if not isinstance(html_text, str) or not html_text:
        return {}
    day_pattern = re.compile(
        r">(今天|昨天|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日|Today|Yesterday|[A-Z][a-z]{2}\s+\d{1,2}(?:,\s*\d{4})?)<"
    )
    watch_pattern = re.compile(
        r"(?:观看了|Watched)\s*<a[^>]+href=\"https://www\.youtube\.com/(?:watch\?v=|shorts/)([A-Za-z0-9_-]{11})[^\"]*\"",
        re.I,
    )
    events = []
    for m in day_pattern.finditer(html_text):
        day = parse_date_header(m.group(1), now_date)
        if day:
            events.append((m.start(), "day", day, m.end()))
    for m in watch_pattern.finditer(html_text):
        events.append((m.start(), "watch", m.group(1), m.end()))
    events.sort(key=lambda x: x[0])

    timestamps, current_day = {}, None
    for _, kind, val, end_pos in events:
        if kind == "day":
            current_day = val
            continue
        if not current_day:
            continue
        window = html_lib.unescape(html_text[end_pos : end_pos + 2500])
        plain = re.sub(r"<[^>]+>", " ", window)
        bullet = re.search(r"((?:上午|下午)?\s*\d{1,2}:\d{2}(?:\s*(?:AM|PM))?)\s*[•·]\s*(?:详细信息|Details)", plain, re.I)
        hhmm = _parse_hhmm(bullet.group(1)) if bullet else None
        if not hhmm:
            continue
        iso = f"{current_day}T{hhmm}:00+08:00"
        key = (val, current_day)
        if key not in timestamps or iso > timestamps[key]:
            timestamps[key] = iso
    return timestamps


def find_yt_dlp():
    root = Path.home() / "Library" / "Application Support" / "youtube-reading"
    active = root / "active.json"
    if active.is_file():
        try:
            rel = json.loads(active.read_text(encoding="utf-8")).get("release")
            if rel:
                candidate = root / "releases" / rel / "venv" / "bin" / "yt-dlp"
                if candidate.is_file():
                    return str(candidate)
        except Exception:
            pass
    return shutil.which("yt-dlp")


def fetch_light_metadata(video_id, yt_dlp_bin):
    if not yt_dlp_bin:
        return None
    url = f"https://www.youtube.com/watch?v={video_id}"
    try:
        proc = subprocess.run(
            [yt_dlp_bin, "-4", "--skip-download", "--dump-single-json", "--no-warnings", "--no-playlist", url],
            capture_output=True, text=True, timeout=25, check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return None
        info = json.loads(proc.stdout)
        chapters = [
            {"title": str(ch.get("title") or "").strip(), "startSec": int(ch.get("start_time") or 0)}
            for ch in (info.get("chapters") or [])
            if isinstance(ch, dict) and ch.get("title")
        ][:30]
        return {
            "durationSec": int(info["duration"]) if isinstance(info.get("duration"), (int, float)) else None,
            "uploadDate": info.get("upload_date"),
            "categories": info.get("categories") or [],
            "language": info.get("language"),
            "isLive": bool(info.get("is_live", False)),
            "hasCaptions": bool(info.get("subtitles") or info.get("automatic_captions")),
            "description": (info.get("description") or "")[:600].strip(),
            "chapters": chapters,
        }
    except Exception:
        return None


def format_metadata_body(meta_rec, reason):
    lines = []
    if meta_rec.get("channel"):
        lines.append(f"频道：{meta_rec['channel']}")
    dur_text = meta_rec.get("durationText") or format_duration(meta_rec.get("durationSec"))
    lines.append(f"时长：{dur_text}")
    if meta_rec.get("progressPct") is not None:
        lines.append(f"观看进度：{meta_rec['progressPct']}%")
    lines.append("观看时间：" + ("精确到分钟（MyActivity 对齐）" if meta_rec.get("exactTime") else "仅精确到日（YouTube 历史页日分组）"))
    reason_labels = {
        "short-skipped": "短视频默认跳过转写，仅保留元数据",
        "not-selected": "待筛选或未入选重点视频，仅保留元数据",
        "budget-limited": "超出当日转写预算，仅保留元数据",
        "transcript-unavailable": "字幕与转写暂不可用，仅保留元数据",
    }
    if reason in reason_labels:
        lines.append(f"内容范围：{reason_labels[reason]}")
    chapters = meta_rec.get("chapters") or []
    if chapters:
        lines += ["", "章节目录："] + [f"- {format_duration(ch['startSec'])} {ch['title']}" for ch in chapters[:15]]
    desc = meta_rec.get("description") or ""
    if desc:
        lines += ["", "视频简介节选：", desc]
    return "\n".join(lines).strip()


def build_collection_result(
    config, options, raw_sections, myactivity_map, myactivity_errors,
    identity_before, identity_after, history_unchanged, pages_count, stable, extra_errors, now_date=None,
):
    now_date = now_date or dt.datetime.now(TZ).date()
    policy = merge_youtube_policy(config)
    captured = dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    errors = list(extra_errors) + list(myactivity_errors)
    from_day, to_day = options["from"], options["to"]

    by_day_items, seen_keys = {}, set()
    for sec in raw_sections:
        day = parse_date_header(sec.get("header", ""), now_date)
        if not day:
            if sec.get("header"):
                errors.append("UNKNOWN_DATE_HEADER")
            continue
        if day < from_day or day > to_day:
            continue
        for it in parse_section_items(sec.get("contents", []), errors):
            key = (it["contentType"], it["videoId"], day)
            if key not in seen_keys:
                seen_keys.add(key)
                by_day_items.setdefault(day, []).append(it)

    yt_dlp_bin = find_yt_dlp()
    items, meta_records = [], []
    for day in sorted(by_day_items.keys(), reverse=True):
        for idx, it in enumerate(by_day_items[day]):
            exact_iso = myactivity_map.get((it["videoId"], day))
            if exact_iso:
                occurred_at = exact_iso
            else:
                base_dt = dt.datetime.combine(dt.date.fromisoformat(day), dt.time(12, 0, 0), TZ)
                occurred_at = (base_dt - dt.timedelta(seconds=idx)).isoformat()
            is_short = it["contentType"] == "short"
            low_progress = not is_short and it["progressPct"] is not None and it["progressPct"] < policy["minProgressPercent"]
            light_meta = None
            if not is_short and not low_progress:
                light_meta = fetch_light_metadata(it["videoId"], yt_dlp_bin)
                if light_meta is None and yt_dlp_bin:
                    errors.append("YTDLP_METADATA_UNAVAILABLE")
            initial_reason = "short-skipped" if is_short else "not-selected"
            duration_sec = (light_meta or {}).get("durationSec") or it.get("durationSec")
            meta_rec = {
                "videoId": it["videoId"], "browseDate": day, "contentType": it["contentType"],
                "title": it["title"], "channel": it["channel"], "sourceUrl": it["sourceUrl"],
                "durationSec": duration_sec, "durationText": it.get("durationText") or format_duration(duration_sec),
                "progressPct": it["progressPct"], "exactTime": bool(exact_iso), "occurredAt": occurred_at,
                "isLive": bool((light_meta or {}).get("isLive", False)),
                "hasCaptions": (light_meta or {}).get("hasCaptions"),
                "language": (light_meta or {}).get("language"),
                "chapters": (light_meta or {}).get("chapters") or [],
                "description": (light_meta or {}).get("description") or "",
            }
            items.append({
                "observation": {"contentType": it["contentType"], "contentId": it["videoId"], "readTime": occurred_at, "observedAt": captured},
                "entry": {
                    "captureId": str(uuid.uuid4()), "browseDate": day, "occurredAt": occurred_at, "capturedAt": captured,
                    "title": it["title"][:1000], "body": format_metadata_body(meta_rec, initial_reason), "userNote": "",
                    "source": {"provider": "youtube", "displayName": "YouTube", "connectionId": config["connectionId"]},
                    "contentType": it["contentType"], "captureMethod": "connector", "sourceUrl": it["sourceUrl"],
                    "contentState": {"state": "metadata-only", "reason": initial_reason}, "attachmentIds": [],
                },
            })
            meta_records.append(meta_rec)

    dedup_errors = list(dict.fromkeys(errors))[:200]
    return {
        "identityBefore": identity_before, "identityAfter": identity_after,
        "items": items, "historyUnchanged": history_unchanged,
        "coverage": {
            "state": "complete" if (stable and not dedup_errors) else "partial",
            "pages": pages_count, "metadata": len(items),
            "content": sum(1 for i in items if i["entry"]["contentState"]["state"] == "available"),
            "errors": dedup_errors,
        },
        "enrichmentCandidates": {"schemaVersion": 1, "policy": policy, "videos": meta_records},
    }
