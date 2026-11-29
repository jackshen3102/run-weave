"""Read-only YouTube HTTP transport (forced IPv4) and shared history normalizer."""
import contextlib
import datetime as dt
import hashlib
import html as html_lib
import http.client
import http.cookies
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import ssl
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from zoneinfo import ZoneInfo

import suiji

TZ = ZoneInfo("Asia/Shanghai")
HISTORY_URL = "https://www.youtube.com/feed/history"
MYACTIVITY_URL = "https://myactivity.google.com/product/youtube?pli=1"
ALLOWED_URL = re.compile(
    r"^https://(?:"
    r"www\.youtube\.com/feed/history"
    r"|www\.youtube\.com/youtubei/v1/browse\?key=[A-Za-z0-9_-]{20,120}"
    r"|myactivity\.google\.com/product/youtube(?:\?pli=1)?"
    r")$"
)
ALLOWED_COOKIE_DOMAINS = (
    "youtube.com",
    "www.youtube.com",
    "google.com",
    "myactivity.google.com",
)
VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
MAX_RESPONSE_BYTES = 20 * 1024 * 1024
MAX_PAGES = 30
RUN_BUDGET_SECONDS = 10 * 60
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


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class IPv4HTTPSConnection(http.client.HTTPSConnection):
    """Force IPv4 socket resolution to avoid 160s IPv6 blackhole timeouts on youtube.com."""

    def connect(self):
        infos = socket.getaddrinfo(self.host, self.port, socket.AF_INET, socket.SOCK_STREAM)
        if not infos:
            raise OSError(f"No IPv4 address for {self.host}")
        last_error = None
        raw_sock = None
        for af, socktype, proto, _, sockaddr in infos:
            sock = None
            try:
                sock = socket.socket(af, socktype, proto)
                if self.timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                    sock.settimeout(self.timeout)
                sock.connect(sockaddr)
                raw_sock = sock
                break
            except OSError as err:
                last_error = err
                if sock is not None:
                    sock.close()
        if raw_sock is None:
            raise last_error or OSError(f"IPv4 connect failed for {self.host}")
        server_hostname = self._tunnel_host if self._tunnel_host else self.host
        self.sock = self._context.wrap_socket(raw_sock, server_hostname=server_hostname)


class IPv4HTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(IPv4HTTPSConnection, req, context=self._context)


@contextlib.contextmanager
def request_timeout(seconds):
    previous_handler = signal.getsignal(signal.SIGALRM)
    previous_timer = signal.getitimer(signal.ITIMER_REAL)
    started = time.monotonic()

    def expired(signum, frame):
        raise TimeoutError("HTTP_REQUEST_TIMEOUT")

    signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, min(seconds, previous_timer[0]) if previous_timer[0] else seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous_handler)
        if previous_timer[0]:
            signal.setitimer(
                signal.ITIMER_REAL,
                max(0.000001, previous_timer[0] - (time.monotonic() - started)),
                previous_timer[1],
            )


def atomic_write_json(path, value):
    path = Path(path)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".yt-session-")
    try:
        os.chmod(temporary, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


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
        month = EN_MONTHS[m.group(1).lower()]
        day = int(m.group(2))
        if m.group(3):
            return dt.date(int(m.group(3)), month, day).isoformat()
        candidate = dt.date(now_date.year, month, day)
        if candidate > now_date + dt.timedelta(days=1):
            candidate = dt.date(now_date.year - 1, month, day)
        return candidate.isoformat()
    m = re.fullmatch(r"(\d{1,2})\s+([A-Za-z]{3,9})(?:\s+(\d{4}))?", text)
    if m and m.group(2).lower() in EN_MONTHS:
        day = int(m.group(1))
        month = EN_MONTHS[m.group(2).lower()]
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
    if h:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m}:{s:02d}"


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
    sections = []
    token = None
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


def parse_section_items(contents, errors):
    parsed = []
    for item in contents or []:
        if not isinstance(item, dict):
            continue
        if "lockupViewModel" in item:
            lm = item["lockupViewModel"]
            vid = lm.get("contentId")
            if not isinstance(vid, str) or not VIDEO_ID_RE.fullmatch(vid):
                errors.append("UNKNOWN_LOCKUP_VIDEO_ID")
                continue
            meta = lm.get("metadata", {}).get("lockupMetadataViewModel", {})
            title = (meta.get("title") or {}).get("content") or "YouTube 视频"
            rows = (meta.get("metadata", {}).get("contentMetadataViewModel") or {}).get("metadataRows") or []
            channel = ""
            if rows and isinstance(rows[0], dict):
                parts = rows[0].get("metadataParts") or []
                if parts and isinstance(parts[0], dict):
                    channel = ((parts[0].get("text") or {}).get("content")) or ""
            progress_pct = None
            duration_text = None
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
            parsed.append({
                "contentType": "video",
                "videoId": vid,
                "title": str(title).strip() or "YouTube 视频",
                "channel": str(channel).strip(),
                "durationText": duration_text,
                "durationSec": parse_duration_seconds(duration_text),
                "progressPct": progress_pct,
                "sourceUrl": f"https://www.youtube.com/watch?v={vid}",
            })
        elif "videoRenderer" in item:
            v = item["videoRenderer"]
            vid = v.get("videoId")
            if not isinstance(vid, str) or not VIDEO_ID_RE.fullmatch(vid):
                errors.append("UNKNOWN_VIDEO_RENDERER_ID")
                continue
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
            parsed.append({
                "contentType": "video",
                "videoId": vid,
                "title": str(title).strip() or "YouTube 视频",
                "channel": str(channel).strip(),
                "durationText": duration_text,
                "durationSec": parse_duration_seconds(duration_text),
                "progressPct": progress_pct,
                "sourceUrl": f"https://www.youtube.com/watch?v={vid}",
            })
        elif "reelShelfRenderer" in item:
            for r in item["reelShelfRenderer"].get("items") or []:
                if not isinstance(r, dict):
                    continue
                if "shortsLockupViewModel" in r:
                    vm = r["shortsLockupViewModel"]
                    vid = (
                        vm.get("onTap", {})
                        .get("innertubeCommand", {})
                        .get("reelWatchEndpoint", {})
                        .get("videoId")
                    )
                    if not vid and isinstance(vm.get("entityId"), str):
                        m = re.search(r"([A-Za-z0-9_-]{11})$", vm["entityId"])
                        vid = m.group(1) if m else None
                    if not isinstance(vid, str) or not VIDEO_ID_RE.fullmatch(vid):
                        continue
                    title = ((vm.get("overlayMetadata") or {}).get("primaryText") or {}).get("content") or "YouTube Shorts"
                    parsed.append({
                        "contentType": "short",
                        "videoId": vid,
                        "title": str(title).strip() or "YouTube Shorts",
                        "channel": "",
                        "durationText": None,
                        "durationSec": None,
                        "progressPct": None,
                        "sourceUrl": f"https://www.youtube.com/shorts/{vid}",
                    })
                elif "reelItemRenderer" in r:
                    ri = r["reelItemRenderer"]
                    vid = ri.get("videoId")
                    if not isinstance(vid, str) or not VIDEO_ID_RE.fullmatch(vid):
                        continue
                    title = (ri.get("headline") or {}).get("simpleText") or "YouTube Shorts"
                    parsed.append({
                        "contentType": "short",
                        "videoId": vid,
                        "title": str(title).strip() or "YouTube Shorts",
                        "channel": "",
                        "durationText": None,
                        "durationSec": None,
                        "progressPct": None,
                        "sourceUrl": f"https://www.youtube.com/shorts/{vid}",
                    })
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
    if hh > 23:
        return None
    return f"{hh:02d}:{mm:02d}"


def parse_myactivity_html(html_text, now_date):
    """Extract {(videoId, browseDate): 'YYYY-MM-DDTHH:MM:00+08:00'} for watched videos only."""
    if not isinstance(html_text, str) or not html_text:
        return {}
    # Find day headers and watch anchors in document order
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

    timestamps = {}
    current_day = None
    for _, kind, val, end_pos in events:
        if kind == "day":
            current_day = val
            continue
        if not current_day:
            continue
        vid = val
        # Look ahead in the same card slice (up to 2500 chars) for time bullet "05:31 • 详细信息" / "05:31 • Details"
        window = html_lib.unescape(html_text[end_pos : end_pos + 2500])
        plain = re.sub(r"<[^>]+>", " ", window)
        bullet = re.search(r"((?:上午|下午)?\s*\d{1,2}:\d{2}(?:\s*(?:AM|PM))?)\s*[•·]\s*(?:详细信息|Details)", plain, re.I)
        hhmm = _parse_hhmm(bullet.group(1)) if bullet else None
        if not hhmm:
            continue
        iso = f"{current_day}T{hhmm}:00+08:00"
        key = (vid, current_day)
        if key not in timestamps or iso > timestamps[key]:
            timestamps[key] = iso
    return timestamps


class Session:
    def __init__(self, auth, config, session_path=None):
        require(auth.get("schemaVersion") == 1, "INVALID_HTTP_SESSION")
        require(all(auth.get(k) == config[k] for k in ("machine", "profile", "externalAccountId")), "HTTP_SESSION_BINDING_CHANGED")
        require(config["machine"] == socket.gethostname(), "MACHINE_OR_ACCOUNT_BINDING_MISMATCH")
        require(isinstance(auth.get("cookies"), list) and isinstance(auth.get("userAgent"), str), "INVALID_HTTP_SESSION")
        self.auth = auth
        self.config = config
        self.session_path = session_path
        self.cookies_dirty = False
        self.opener = urllib.request.build_opener(NoRedirect(), IPv4HTTPSHandler(context=ssl.create_default_context()))
        self.deadline = time.monotonic() + RUN_BUDGET_SECONDS
        self.requests = 0

    def _cookie_matches(self, cookie, host, path):
        domain = cookie.get("domain", "")
        cpath = cookie.get("path", "/")
        host_ok = host == domain or (domain.startswith(".") and (host == domain[1:] or host.endswith(domain)))
        path_ok = path == cpath or (path.startswith(cpath) and (cpath.endswith("/") or path[len(cpath):].startswith("/")))
        not_expired = cookie.get("expires", -1) < 0 or cookie["expires"] > time.time()
        return host_ok and path_ok and not_expired

    def _cookie_header(self, host, path):
        parts, seen = [], set()
        for cookie in self.auth["cookies"]:
            if not self._cookie_matches(cookie, host, path):
                continue
            key = (cookie.get("name"), cookie.get("domain"), cookie.get("path"))
            if key in seen:
                continue
            seen.add(key)
            parts.append(f'{cookie["name"]}={cookie["value"]}')
        return "; ".join(parts)

    def _find_cookie(self, name, host):
        for cookie in self.auth["cookies"]:
            if cookie.get("name") == name and self._cookie_matches(cookie, host, "/"):
                return cookie.get("value")
        return None

    def _sapisidhash(self):
        sapisid = self._find_cookie("SAPISID", "www.youtube.com") or self._find_cookie("__Secure-3PAPISID", "www.youtube.com")
        require(isinstance(sapisid, str) and sapisid, "NEEDS_LOGIN")
        ts = str(int(time.time()))
        digest = hashlib.sha1(f"{ts} {sapisid} https://www.youtube.com".encode("utf-8")).hexdigest()
        return f"SAPISIDHASH {ts}_{digest}"

    def _absorb_set_cookies(self, headers, request_host):
        raw_list = headers.get_all("Set-Cookie") or []
        if not raw_list:
            return
        for raw in raw_list:
            jar = http.cookies.SimpleCookie()
            try:
                jar.load(raw)
            except Exception:
                continue
            for name, morsel in jar.items():
                domain = (morsel["domain"] or request_host).strip().lower()
                if domain.lstrip(".") not in ALLOWED_COOKIE_DOMAINS:
                    continue
                path = (morsel["path"] or "/").strip() or "/"
                value = morsel.value
                expires = -1
                if morsel["max-age"]:
                    try:
                        expires = time.time() + int(morsel["max-age"])
                    except ValueError:
                        expires = -1
                updated = False
                for existing in self.auth["cookies"]:
                    if existing.get("name") == name and existing.get("domain", "").lower() == domain and existing.get("path", "/") == path:
                        if existing.get("value") != value or (expires > 0 and existing.get("expires") != expires):
                            existing["value"] = value
                            if expires > 0:
                                existing["expires"] = expires
                            self.cookies_dirty = True
                        updated = True
                        break
                if not updated and value:
                    self.auth["cookies"].append({
                        "name": name,
                        "value": value,
                        "domain": domain,
                        "path": path,
                        "expires": expires,
                        "httpOnly": bool(morsel["httponly"]),
                        "secure": bool(morsel["secure"]),
                    })
                    self.cookies_dirty = True

    def persist_cookies(self):
        if self.session_path and self.cookies_dirty:
            atomic_write_json(self.session_path, self.auth)
            self.cookies_dirty = False

    def request(self, url, method="GET", body=None, extra_headers=None):
        require(isinstance(url, str) and ALLOWED_URL.fullmatch(url), "UNTRUSTED_API_URL")
        require(time.monotonic() < self.deadline, "RUN_BUDGET_EXCEEDED")
        parsed = urllib.parse.urlsplit(url)
        cookie_str = self._cookie_header(parsed.hostname, parsed.path or "/")
        require(bool(cookie_str), "NEEDS_LOGIN")
        headers = {
            "Cookie": cookie_str,
            "User-Agent": self.auth["userAgent"],
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        }
        if extra_headers:
            headers.update(extra_headers)
        for attempt in range(3):
            remaining = self.deadline - time.monotonic()
            require(remaining > 0, "RUN_BUDGET_EXCEEDED")
            self.requests += 1
            try:
                with request_timeout(min(20, remaining)):
                    try:
                        resp = self.opener.open(
                            urllib.request.Request(url, data=body, headers=headers, method=method),
                            timeout=min(20, remaining),
                        )
                    except urllib.error.HTTPError as err:
                        resp = err
                    with resp:
                        raw = resp.read(MAX_RESPONSE_BYTES + 1)
                        status = resp.status
                        resp_headers = resp.headers
                    require(len(raw) <= MAX_RESPONSE_BYTES, "API_RESPONSE_TOO_LARGE")
            except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException):
                status, raw, resp_headers = 0, b"", None
            require(time.monotonic() <= self.deadline, "RUN_BUDGET_EXCEEDED")
            if status in (301, 302, 303, 307, 308):
                loc = (resp_headers.get("Location") if resp_headers else "") or ""
                if "accounts.google.com" in loc or "consent.google.com" in loc:
                    raise suiji.Failure("NEEDS_LOGIN")
                raise suiji.Failure("UNEXPECTED_REDIRECT")
            if (status == 0 or status == 429 or status >= 500) and attempt < 2:
                time.sleep(min(0.8 * (attempt + 1), max(0, self.deadline - time.monotonic())))
                continue
            if status == 200 and resp_headers is not None:
                self._absorb_set_cookies(resp_headers, parsed.hostname)
            return {"status": status, "text": raw.decode("utf-8", errors="replace")}

    def fetch_history_page(self):
        resp = self.request(HISTORY_URL)
        require(resp["status"] == 200, "NEEDS_LOGIN" if resp["status"] in (401, 403) else "HISTORY_UNAVAILABLE_OR_PARSE_FAILED")
        cfg = extract_json_after(resp["text"], "ytcfg.set(", "INNERTUBE_API_KEY")
        init = extract_json_after(resp["text"], "var ytInitialData =", "contents")
        require(isinstance(cfg, dict) and isinstance(init, dict), "HISTORY_UNAVAILABLE_OR_PARSE_FAILED")
        account = parse_identity(cfg)
        return account, cfg, init

    def identity(self):
        account, _, _ = self.fetch_history_page()
        return account

    def fetch_continuation(self, cfg, token):
        api_key = cfg.get("INNERTUBE_API_KEY")
        require(isinstance(api_key, str) and api_key, "HISTORY_UNAVAILABLE_OR_PARSE_FAILED")
        url = f"https://www.youtube.com/youtubei/v1/browse?key={api_key}"
        payload = json.dumps({
            "context": {
                "client": {
                    "clientName": "WEB",
                    "clientVersion": cfg.get("INNERTUBE_CLIENT_VERSION") or "2.20261125.00.00",
                    "hl": cfg.get("HL") or "zh-CN",
                    "gl": cfg.get("GL") or "US",
                }
            },
            "continuation": token,
        }).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Origin": "https://www.youtube.com",
            "Referer": HISTORY_URL,
            "Authorization": self._sapisidhash(),
            "X-Goog-AuthUser": str(cfg.get("SESSION_INDEX", "0")),
            "X-Origin": "https://www.youtube.com",
        }
        resp = self.request(url, method="POST", body=payload, extra_headers=headers)
        require(resp["status"] == 200, "NEEDS_LOGIN" if resp["status"] in (401, 403) else "HISTORY_UNAVAILABLE_OR_PARSE_FAILED")
        try:
            return json.loads(resp["text"])
        except ValueError:
            raise suiji.Failure("HISTORY_UNAVAILABLE_OR_PARSE_FAILED") from None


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
            capture_output=True,
            text=True,
            timeout=25,
            check=False,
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
    dur = meta_rec.get("durationSec")
    dur_text = meta_rec.get("durationText") or format_duration(dur)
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
        lines.append("")
        lines.append("章节目录：")
        for ch in chapters[:15]:
            lines.append(f"- {format_duration(ch['startSec'])} {ch['title']}")
    desc = meta_rec.get("description") or ""
    if desc:
        lines.append("")
        lines.append("视频简介节选：")
        lines.append(desc)
    return "\n".join(lines).strip()


def build_collection_result(
    config,
    options,
    raw_sections,
    myactivity_map,
    myactivity_errors,
    identity_before,
    identity_after,
    history_unchanged,
    pages_count,
    stable,
    extra_errors,
    now_date=None,
):
    now_date = now_date or dt.datetime.now(TZ).date()
    policy = merge_youtube_policy(config)
    captured = dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    errors = list(extra_errors) + list(myactivity_errors)
    from_day, to_day = options["from"], options["to"]

    # Parse sections in order, deduplicating by (contentType, videoId, browseDate)
    by_day_items = {}
    seen_keys = set()
    for sec in raw_sections:
        day = parse_date_header(sec.get("header", ""), now_date)
        if not day:
            if sec.get("header"):
                errors.append("UNKNOWN_DATE_HEADER")
            continue
        if day < from_day or day > to_day:
            continue
        parsed_items = parse_section_items(sec.get("contents", []), errors)
        for it in parsed_items:
            key = (it["contentType"], it["videoId"], day)
            if key in seen_keys:
                continue
            seen_keys.add(key)
            by_day_items.setdefault(day, []).append(it)

    yt_dlp_bin = find_yt_dlp()
    items = []
    meta_records = []
    for day in sorted(by_day_items.keys(), reverse=True):
        day_list = by_day_items[day]
        for idx, it in enumerate(day_list):
            exact_iso = myactivity_map.get((it["videoId"], day))
            if exact_iso:
                occurred_at = exact_iso
            else:
                # Deterministic timestamp strictly inside Asia/Shanghai browseDate (descending from 12:00:00)
                base_dt = dt.datetime.combine(dt.date.fromisoformat(day), dt.time(12, 0, 0), TZ)
                occurred_at = (base_dt - dt.timedelta(seconds=idx)).isoformat()
            is_short = it["contentType"] == "short"
            low_progress = (
                not is_short
                and it["progressPct"] is not None
                and it["progressPct"] < policy["minProgressPercent"]
            )
            light_meta = None
            if not is_short and not low_progress:
                light_meta = fetch_light_metadata(it["videoId"], yt_dlp_bin)
                if light_meta is None and yt_dlp_bin:
                    errors.append("YTDLP_METADATA_UNAVAILABLE")
            initial_reason = "short-skipped" if is_short else "not-selected"
            duration_sec = (light_meta or {}).get("durationSec") or it.get("durationSec")
            meta_rec = {
                "videoId": it["videoId"],
                "browseDate": day,
                "contentType": it["contentType"],
                "title": it["title"],
                "channel": it["channel"],
                "sourceUrl": it["sourceUrl"],
                "durationSec": duration_sec,
                "durationText": it.get("durationText") or format_duration(duration_sec),
                "progressPct": it["progressPct"],
                "exactTime": bool(exact_iso),
                "occurredAt": occurred_at,
                "isLive": bool((light_meta or {}).get("isLive", False)),
                "hasCaptions": (light_meta or {}).get("hasCaptions"),
                "language": (light_meta or {}).get("language"),
                "chapters": (light_meta or {}).get("chapters") or [],
                "description": (light_meta or {}).get("description") or "",
            }
            body = format_metadata_body(meta_rec, initial_reason)
            items.append({
                "observation": {
                    "contentType": it["contentType"],
                    "contentId": it["videoId"],
                    "readTime": occurred_at,
                    "observedAt": captured,
                },
                "entry": {
                    "captureId": str(uuid.uuid4()),
                    "browseDate": day,
                    "occurredAt": occurred_at,
                    "capturedAt": captured,
                    "title": it["title"][:1000],
                    "body": body,
                    "userNote": "",
                    "source": {
                        "provider": "youtube",
                        "displayName": "YouTube",
                        "connectionId": config["connectionId"],
                    },
                    "contentType": it["contentType"],
                    "captureMethod": "connector",
                    "sourceUrl": it["sourceUrl"],
                    "contentState": {"state": "metadata-only", "reason": initial_reason},
                    "attachmentIds": [],
                },
            })
            meta_records.append(meta_rec)

    dedup_errors = list(dict.fromkeys(errors))[:200]
    non_fatal = {"MYACTIVITY_TIMESTAMPS_UNAVAILABLE", "YTDLP_METADATA_UNAVAILABLE"}
    has_blocking_gap = any(e not in non_fatal for e in dedup_errors)
    return {
        "identityBefore": identity_before,
        "identityAfter": identity_after,
        "items": items,
        "historyUnchanged": history_unchanged,
        "coverage": {
            "state": "complete" if (stable and not has_blocking_gap) else "partial",
            "pages": pages_count,
            "metadata": len(items),
            "content": sum(1 for i in items if i["entry"]["contentState"]["state"] == "available"),
            "errors": dedup_errors,
        },
        "enrichmentCandidates": {
            "schemaVersion": 1,
            "policy": policy,
            "videos": meta_records,
        },
    }


def assemble_from_browser(config, options, raw_bundle):
    now_date = dt.datetime.now(TZ).date()
    policy = merge_youtube_policy(config)
    ma_html = raw_bundle.get("myactivityHtml") or ""
    ma_map = parse_myactivity_html(ma_html, now_date) if ma_html else {}
    ma_errors = list(raw_bundle.get("myactivityErrors") or [])
    if policy["enableMyActivityTimestamps"] and not ma_map and "MYACTIVITY_TIMESTAMPS_UNAVAILABLE" not in ma_errors:
        ma_errors.append("MYACTIVITY_TIMESTAMPS_UNAVAILABLE")
    return build_collection_result(
        config=config,
        options=options,
        raw_sections=raw_bundle.get("rawSections") or [],
        myactivity_map=ma_map,
        myactivity_errors=ma_errors,
        identity_before=raw_bundle.get("identityBefore"),
        identity_after=raw_bundle.get("identityAfter"),
        history_unchanged=bool(raw_bundle.get("historyUnchanged")),
        pages_count=int(raw_bundle.get("pages") or 1),
        stable=bool(raw_bundle.get("stable")),
        extra_errors=list(raw_bundle.get("errors") or []),
        now_date=now_date,
    )


def _page_signature(sections):
    sig = []
    for sec in sections[:3]:
        ids = []
        for item in sec.get("contents", [])[:10]:
            if isinstance(item, dict):
                if "lockupViewModel" in item:
                    ids.append(item["lockupViewModel"].get("contentId"))
                elif "videoRenderer" in item:
                    ids.append(item["videoRenderer"].get("videoId"))
        sig.append((sec.get("header", ""), ids))
    return sig


def collect(config, options):
    session_path = config["sessionFile"]
    auth = json.loads(suiji.private_read(session_path))
    session = Session(auth, config, session_path=session_path)
    now_date = dt.datetime.now(TZ).date()
    from_day = options["from"]

    before, cfg, first_init = session.fetch_history_page()
    require(before == config["externalAccountId"], "ACCOUNT_CHANGED")
    first_sections, token = extract_sections_from_initial_data(first_init)
    baseline_sig = _page_signature(first_sections)

    all_sections = list(first_sections)
    pages = 1
    errors = []
    stable = False
    seen_tokens = set()

    def passed_from_boundary(sections):
        resolved = [parse_date_header(s.get("header", ""), now_date) for s in sections]
        resolved = [d for d in resolved if d]
        return bool(resolved) and min(resolved) < from_day

    if passed_from_boundary(first_sections) or not token:
        stable = True
    else:
        for _ in range(MAX_PAGES - 1):
            if not token:
                stable = True
                break
            if token in seen_tokens:
                errors.append("PAGINATION_LOOP")
                break
            seen_tokens.add(token)
            try:
                cont_payload = session.fetch_continuation(cfg, token)
            except suiji.Failure as err:
                if str(err) == "NEEDS_LOGIN":
                    raise
                errors.append(str(err))
                break
            more_sections, next_token = extract_sections_from_continuation(cont_payload)
            pages += 1
            all_sections.extend(more_sections)
            if passed_from_boundary(more_sections) or not next_token:
                stable = True
                break
            token = next_token
        else:
            errors.append("PAGE_CAP_REACHED")

    myactivity_map, myactivity_errors = {}, []
    if youtube_policy(config)["enableMyActivityTimestamps"]:
        try:
            ma_resp = session.request(MYACTIVITY_URL)
            if ma_resp["status"] == 200:
                myactivity_map = parse_myactivity_html(ma_resp["text"], now_date)
                if not myactivity_map:
                    myactivity_errors.append("MYACTIVITY_TIMESTAMPS_UNAVAILABLE")
            else:
                myactivity_errors.append("MYACTIVITY_TIMESTAMPS_UNAVAILABLE")
        except Exception:
            myactivity_errors.append("MYACTIVITY_TIMESTAMPS_UNAVAILABLE")

    # Recheck identity & homepage stability
    after, _, check_init = session.fetch_history_page()
    require(after == before, "ACCOUNT_CHANGED_DURING_RUN")
    check_sections, _ = extract_sections_from_initial_data(check_init)
    unchanged = _page_signature(check_sections) == baseline_sig
    if not unchanged:
        errors.append("HISTORY_CHANGED_DURING_CONTENT_READ")

    # Persist rotated cookies ONLY after identityBefore == identityAfter == bound account
    session.persist_cookies()

    return build_collection_result(
        config=config,
        options=options,
        raw_sections=all_sections,
        myactivity_map=myactivity_map,
        myactivity_errors=myactivity_errors,
        identity_before=before,
        identity_after=after,
        history_unchanged=unchanged,
        pages_count=pages,
        stable=stable,
        extra_errors=errors,
        now_date=now_date,
    )
