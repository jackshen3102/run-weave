"""Read-only YouTube HTTP transport (forced IPv4) and browser/HTTP collection orchestrator."""
import contextlib
import datetime as dt
import hashlib
import http.client
import http.cookies
import json
import os
from pathlib import Path
import re
import signal
import socket
import ssl
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

import suiji
from youtube_parse import (  # noqa: F401
    DEFAULT_YOUTUBE_POLICY,
    TZ,
    VIDEO_ID_RE,
    build_collection_result,
    extract_json_after,
    extract_sections_from_continuation,
    extract_sections_from_initial_data,
    fetch_light_metadata,
    find_yt_dlp,
    format_duration,
    format_metadata_body,
    merge_youtube_policy,
    parse_date_header,
    parse_duration_seconds,
    parse_identity,
    parse_myactivity_html,
    parse_section_items,
    require,
    youtube_policy,
)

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
MAX_RESPONSE_BYTES = 20 * 1024 * 1024
MAX_PAGES = 30
RUN_BUDGET_SECONDS = 10 * 60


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
                        "name": name, "value": value, "domain": domain, "path": path,
                        "expires": expires, "httpOnly": bool(morsel["httponly"]), "secure": bool(morsel["secure"]),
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
        return parse_identity(cfg), cfg, init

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


def assemble_from_browser(config, options, raw_bundle):
    now_date = dt.datetime.now(TZ).date()
    policy = merge_youtube_policy(config)
    ma_html = raw_bundle.get("myactivityHtml") or ""
    ma_map = parse_myactivity_html(ma_html, now_date) if ma_html else {}
    ma_errors = list(raw_bundle.get("myactivityErrors") or [])
    if policy["enableMyActivityTimestamps"] and not ma_map and "MYACTIVITY_TIMESTAMPS_UNAVAILABLE" not in ma_errors:
        ma_errors.append("MYACTIVITY_TIMESTAMPS_UNAVAILABLE")
    return build_collection_result(
        config=config, options=options,
        raw_sections=raw_bundle.get("rawSections") or [],
        myactivity_map=ma_map, myactivity_errors=ma_errors,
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
    pages, errors, stable, seen_tokens = 1, [], False, set()

    def passed_from_boundary(sections):
        resolved = [d for d in (parse_date_header(s.get("header", ""), now_date) for s in sections) if d]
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

    after, _, check_init = session.fetch_history_page()
    require(after == before, "ACCOUNT_CHANGED_DURING_RUN")
    check_sections, _ = extract_sections_from_initial_data(check_init)
    unchanged = _page_signature(check_sections) == baseline_sig
    if not unchanged:
        errors.append("HISTORY_CHANGED_DURING_CONTENT_READ")

    session.persist_cookies()

    return build_collection_result(
        config=config, options=options, raw_sections=all_sections,
        myactivity_map=myactivity_map, myactivity_errors=myactivity_errors,
        identity_before=before, identity_after=after, history_unchanged=unchanged,
        pages_count=pages, stable=stable, extra_errors=errors, now_date=now_date,
    )
