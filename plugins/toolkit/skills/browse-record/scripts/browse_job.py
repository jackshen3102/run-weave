#!/usr/bin/env python3
"""Private, frozen browsing batches; never writes work facts or schedules tasks."""
import argparse
import contextlib
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import uuid
from zoneinfo import ZoneInfo
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "suiji" / "scripts"))
import suiji
import zhihu_http
import youtube_http
import app_usage
import source_adapter

VALID_TRANSPORTS = ("browser", "http", "app-usage", "youtube-http", "youtube-browser")
YOUTUBE_TRANSPORTS = ("youtube-http", "youtube-browser")
YOUTUBE_SKIP_REASONS = ("short-skipped", "not-selected", "budget-limited", "transcript-unavailable")


def resolve_provider(c):
    if "provider" in c:
        return c["provider"]
    transport = c.get("transport", "browser")
    if transport == "app-usage":
        return "app-usage"
    if transport in YOUTUBE_TRANSPORTS:
        return "youtube"
    return "zhihu"


def require(ok, code):
    if not ok:
        raise suiji.Failure(code)


def read(path):
    return json.loads(suiji.private_read(path))


def write(path, value):
    path = Path(path)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".browse-")
    try:
        with os.fdopen(fd, "w") as stream:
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


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def directory(path):
    p = Path(path)
    require(not p.is_symlink(), "SYMLINK_REJECTED")
    p.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not p.stat().st_mode & 0o077, "PRIVATE_DIRECTORY_REQUIRED")
    return p


def _validate_youtube_policy(policy):
    require(isinstance(policy, dict), "INVALID_YOUTUBE_POLICY")
    allowed = {"enableMyActivityTimestamps", "minProgressPercent", "maxDailyEnrichVideos", "maxDailyAudioMinutes", "maxSingleVideoMinutes", "transcriptCacheDir"}
    require(set(policy) <= allowed, "INVALID_YOUTUBE_POLICY_FIELDS")
    if "enableMyActivityTimestamps" in policy:
        require(type(policy["enableMyActivityTimestamps"]) is bool, "INVALID_YOUTUBE_POLICY")
    bounds = {
        "minProgressPercent": (0, 100),
        "maxDailyEnrichVideos": (1, 20),
        "maxDailyAudioMinutes": (10, 600),
        "maxSingleVideoMinutes": (5, 240),
    }
    for key, (low, high) in bounds.items():
        if key in policy:
            val = policy[key]
            require(type(val) is int and low <= val <= high, "INVALID_YOUTUBE_POLICY")
    if "transcriptCacheDir" in policy:
        require(isinstance(policy["transcriptCacheDir"], str) and Path(policy["transcriptCacheDir"]).is_absolute(), "ABSOLUTE_PRIVATE_PATH_REQUIRED")


def config(path):
    c = read(path)
    require(set(c) - {"scheduledGroup", "transport", "sessionFile", "effectiveFrom", "archivePath", "provider", "youtube"} == {"schemaVersion", "timeZone", "serverId", "ownerId", "connectionId", "externalAccountId", "machine", "profile", "group", "stateDir", "suijiConfig", "tokenFile"}, "INVALID_CONFIG_FIELDS")
    require(type(c.get("scheduledGroup", False)) is bool, "INVALID_SCHEDULED_GROUP_POLICY")
    require(c.get("schemaVersion") == 1 and c.get("timeZone") == "Asia/Shanghai", "INVALID_CONFIG")
    for key in ("serverId", "ownerId", "connectionId"):
        uuid.UUID(c[key])
    require(c.get("externalAccountId") and c.get("machine") == socket.gethostname(), "MACHINE_OR_ACCOUNT_BINDING_MISMATCH")
    for key in ("stateDir", "suijiConfig", "tokenFile"):
        require(Path(c[key]).is_absolute(), "ABSOLUTE_PRIVATE_PATH_REQUIRED")
    connection = read(c["suijiConfig"])
    require(connection.get("mcpPath") == "/mcp/browse" and all(connection.get(k) == c[k] for k in ("serverId", "ownerId")), "BROWSE_CREDENTIAL_IDENTITY_REQUIRED")
    transport = c.get("transport", "browser")
    require(transport in VALID_TRANSPORTS, "INVALID_TRANSPORT")
    implied_provider = "app-usage" if transport == "app-usage" else "youtube" if transport in YOUTUBE_TRANSPORTS else "zhihu"
    if "provider" in c:
        require(c["provider"] in ("zhihu", "app-usage", "youtube") and c["provider"] == implied_provider, "INVALID_PROVIDER_TRANSPORT_COMBINATION")
    if transport == "app-usage":
        require(c.get("profile") == "local-archive" and c.get("group") == "app-usage", "ARCHIVE_BINDING_REQUIRED")
        require(isinstance(c.get("archivePath"), str) and Path(c["archivePath"]).is_absolute(), "ABSOLUTE_ARCHIVE_PATH_REQUIRED")
        require(c["externalAccountId"] == app_usage.source_identity(c["archivePath"]), "ARCHIVE_IDENTITY_CHANGED")
    else:
        require("archivePath" not in c, "ARCHIVE_REQUIRES_APP_USAGE_TRANSPORT")
        require(c.get("profile") in ("profile-1", "profile-2", "profile-3") and c.get("group"), "BROWSER_BINDING_REQUIRED")
    if transport in ("http", "youtube-http"):
        require(isinstance(c.get("sessionFile"), str) and Path(c["sessionFile"]).is_absolute(), "ABSOLUTE_SESSION_PATH_REQUIRED")
        if transport == "youtube-http":
            require(c.get("scheduledGroup", False) is False, "INVALID_SCHEDULED_GROUP_POLICY")
    else:
        require("sessionFile" not in c, "HTTP_SESSION_REQUIRES_HTTP_TRANSPORT")
    if transport in YOUTUBE_TRANSPORTS:
        require(isinstance(c["externalAccountId"], str) and c["externalAccountId"].startswith("youtube:") and len(c["externalAccountId"]) > len("youtube:"), "INVALID_YOUTUBE_ACCOUNT_ID")
        if "youtube" in c:
            _validate_youtube_policy(c["youtube"])
    else:
        require("youtube" not in c, "YOUTUBE_POLICY_REQUIRES_YOUTUBE_TRANSPORT")
    if "effectiveFrom" in c:
        require(dt.date.fromisoformat(c["effectiveFrom"]).isoformat() == c["effectiveFrom"], "INVALID_EFFECTIVE_DATE")
    return c


@contextlib.contextmanager
def lock(c):
    root = directory(c["stateDir"])
    locks = directory(Path.home() / ".runweave" / "browse-record" / "locks")
    path = locks / (c["serverId"] + "-" + c["ownerId"] + "-" + c["connectionId"] + ".lock")
    require(not path.is_symlink(), "SYMLINK_REJECTED")
    with os.fdopen(os.open(path, os.O_CREAT | os.O_RDWR, 0o600), "w") as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise suiji.Failure("CONNECTION_BUSY") from None
        yield root


def command(argv, timeout=120):
    result = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, check=False)
    if result.returncode != 0 or "### Error" in result.stdout:
        code = next((c for c in ("NEEDS_LOGIN", "ACCOUNT_CHANGED_DURING_RUN", "ACCOUNT_CHANGED", "IDENTITY_UNAVAILABLE", "HISTORY_UNAVAILABLE_OR_PARSE_FAILED", "RUN_BUDGET_EXCEEDED", "REDIRECT_REJECTED") if c in result.stdout), "BROWSER_UNAVAILABLE_OR_READ_FAILED")
        raise suiji.Failure(code)
    return result.stdout


def browser_read(c, options, folder, script_name="zhihu-read.js"):
    group = c["group"]
    scheduled_run = os.environ.get("RUNWEAVE_SCHEDULED_TASK_RUN_ID")
    if scheduled_run:
        require(c.get("scheduledGroup") is True, "SCHEDULED_GROUP_NOT_AUTHORIZED")
        uuid.UUID(scheduled_run)
        group = "browser-group-scheduled-" + scheduled_run
    resolution = json.loads(command([os.environ.get("RUNWEAVE_CLI_BIN", "rw"), "browser", "profile", "resolve", "--profile", c["profile"].split("-")[-1], "--group-id", group, "--json"]))
    require(resolution.get("profileId") == c["profile"] and resolution.get("browserGroupId") == group, "BROWSER_BINDING_CHANGED")
    write(folder / "browser-binding.json", {"machine": c["machine"], "profile": c["profile"], "group": group, "scheduledRunId": scheduled_run})
    session = "browse-" + c["connectionId"]
    cli = ["pnpm", "exec", "playwright", "cli", "-s=" + session]
    # CDP credentials exist in process memory only; never saved in the config or batch.
    command(cli + ["attach", "--cdp=" + resolution["cdpEndpoint"]])
    try:
        source = Path(__file__).with_name(script_name).read_text()
        script = folder / "reader.js"
        descriptor = os.open(script, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(descriptor, "w") as stream:
            stream.write(source.replace("/*BROWSE_OPTIONS*/ {}", json.dumps(options)))
        try:
            output = command(cli + ["run-code", "--filename=" + str(script)], timeout=1800)
            require("### Result\n" in output, "BROWSER_RESULT_UNAVAILABLE")
            return json.JSONDecoder().raw_decode(output.split("### Result\n", 1)[1])[0]
        finally:
            script.unlink(missing_ok=True)
    finally:
        command(cli + ["detach"])


def authorize_http(c):
    transport = c.get("transport")
    require(transport in ("http", "youtube-http") and not os.environ.get("RUNWEAVE_SCHEDULED_TASK_RUN_ID"), "INTERACTIVE_HTTP_AUTHORIZATION_REQUIRED")
    path = Path(c["sessionFile"])
    directory(path.parent)
    if path.exists() or path.is_symlink():
        suiji.private_read(path)
    resolution = json.loads(command([os.environ.get("RUNWEAVE_CLI_BIN", "rw"), "browser", "profile", "resolve", "--profile", c["profile"].split("-")[-1], "--group-id", c["group"], "--json"]))
    require(resolution.get("profileId") == c["profile"] and resolution.get("browserGroupId") == c["group"], "BROWSER_BINDING_CHANGED")
    cli = ["pnpm", "exec", "playwright", "cli", "-s=browse-http-auth-" + c["connectionId"]]
    command(cli + ["attach", "--cdp=" + resolution["cdpEndpoint"]])
    try:
        if transport == "youtube-http":
            script = """async page => {
              const cookies = await page.context().cookies([
                'https://www.youtube.com/feed/history',
                'https://myactivity.google.com/product/youtube?pli=1'
              ]);
              return {cookies, userAgent:await page.evaluate(() => navigator.userAgent)};
            }"""
        else:
            script = """async page => {
              const cookies = await page.context().cookies([
                'https://www.zhihu.com/api/v4/me',
                'https://api.zhihu.com/unify-consumption/read_history',
                'https://zhuanlan.zhihu.com/api/articles/1'
              ]);
              return {cookies, userAgent:await page.evaluate(() => navigator.userAgent)};
            }"""
        output = command(cli + ["run-code", script])
        require("### Result\n" in output, "HTTP_AUTHORIZATION_UNAVAILABLE")
        auth = json.JSONDecoder().raw_decode(output.split("### Result\n", 1)[1])[0]
        if transport == "youtube-http":
            auth["cookies"] = [cookie for cookie in auth["cookies"] if cookie.get("domain", "").lstrip(".").lower() in youtube_http.ALLOWED_COOKIE_DOMAINS]
            auth.update(schemaVersion=1, **{k: c[k] for k in ("machine", "profile", "externalAccountId")})
            session = youtube_http.Session(auth, c)
            require(session.identity() == c["externalAccountId"], "ACCOUNT_CHANGED")
            auth = session.auth
        else:
            auth["cookies"] = [cookie for cookie in auth["cookies"] if cookie.get("domain", "").lstrip(".") in ("zhihu.com", "www.zhihu.com", "api.zhihu.com", "zhuanlan.zhihu.com")]
            auth.update(schemaVersion=1, **{k: c[k] for k in ("machine", "profile", "externalAccountId")})
            require(zhihu_http.Session(auth, c).identity() == c["externalAccountId"], "ACCOUNT_CHANGED")
        write(path, auth)
        return {"authorized": True, "transport": transport, "sessionFile": str(path), "accountHash": hashlib.sha256(c["externalAccountId"].encode()).hexdigest()[:12]}
    finally:
        command(cli + ["detach"])


def client(c):
    value, info = suiji.connect(read(c["suijiConfig"]), c["tokenFile"])
    require(info.get("features", {}).get("browse"), "BROWSE_SERVICE_UNAVAILABLE")
    return value


def adapter_receipt(c, start, end, result=None, error=None):
    begin = dt.datetime.combine(dt.date.fromisoformat(start), dt.time(), ZoneInfo(c["timeZone"]))
    finish = dt.datetime.combine(dt.date.fromisoformat(end) + dt.timedelta(days=1), dt.time(), ZoneInfo(c["timeZone"]))
    items = {}
    for value in (result or {}).get("items", []):
        observed, entry = value["observation"], value["entry"]
        key = observed["contentType"] + ":" + observed["contentId"] + ":" + entry["browseDate"]
        item = {"id": key, "version": digest({k: entry[k] for k in ("title", "body", "sourceUrl", "contentState")}), "occurredAt": observed["readTime"]}
        if key not in items or item["occurredAt"] > items[key]["occurredAt"]:
            items[key] = item
    provider = resolve_provider(c)
    return source_adapter.receipt("browse", "browse:" + provider + ":" + c["connectionId"], begin.isoformat(), finish.isoformat(), c.get("effectiveFrom"),
                                  dt.datetime.now(dt.timezone.utc).isoformat(), "unavailable" if error else result["coverage"]["state"], list(items.values()),
                                  [error] if error else result["coverage"]["errors"])


def prepare(c, config_path, start, end):
    require(dt.date.fromisoformat(start).isoformat() == start and dt.date.fromisoformat(end).isoformat() == end and start <= end, "INVALID_DATE_RANGE")
    with lock(c) as root:
        active_root = directory(Path.home() / ".runweave" / "browse-record" / "active")
        active_file = active_root / (c["serverId"] + "-" + c["ownerId"] + "-" + c["connectionId"] + ".json")
        resume = None
        if active_file.exists():
            active = read(active_file)
            path = Path(active["path"])
            manifest = read(path / "manifest.json")
            if manifest["state"] in ("prepared", "pending"):
                require(path.parent == root.resolve(), "ORIGINAL_BATCH_BELONGS_TO_ANOTHER_STATE_DIRECTORY")
                require(manifest["from"] == start and manifest["to"] == end, "RESOLVE_ORIGINAL_BATCH_FIRST")
                return {"batch": str(path), "runId": manifest["runId"], "state": manifest["state"], "reused": True,
                        **({"adapterReceipt": str(path / "adapter-receipt.json")} if (path / "adapter-receipt.json").exists() else {})}
            if manifest["state"] == "collecting":
                require(path.parent == root.resolve() and manifest["from"] == start and manifest["to"] == end and manifest["configHash"] == digest(c), "RECOVER_ORIGINAL_RANGE_FIRST")
                if (path / "payload.json").exists():
                    payload = read(path / "payload.json")
                    require(payload["identityBefore"] == c["externalAccountId"] == payload["identityAfter"], "ACCOUNT_CHANGED")
                    manifest.update(state="prepared", payloadHash=digest(payload))
                    write(path / "manifest.json", manifest)
                    return {"batch": str(path), "runId": manifest["runId"], "state": "prepared", "reused": True,
                            **({"adapterReceipt": str(path / "adapter-receipt.json")} if (path / "adapter-receipt.json").exists() else {})}
                resume = (manifest["runId"], path)
        run = resume[0] if resume else str(uuid.uuid4())
        path = resume[1] if resume else directory(root / run)
        manifest = {"state": "collecting", "runId": run, "from": start, "to": end, "config": str(Path(config_path).resolve()), "configHash": digest(c), "leaseExpiresAt": (dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=30)).isoformat()}
        write(path / "manifest.json", manifest)
        write(active_file, {"path": str(path), "runId": run})
        try:
            options = {"from": start, "to": end, "externalAccountId": c["externalAccountId"], "connectionId": c["connectionId"]}
            transport = c.get("transport", "browser")
            if transport == "app-usage":
                result = app_usage.collect(c, options)
            elif transport == "http":
                write(path / "http-binding.json", {"machine": c["machine"], "profile": c["profile"], "transport": "http", "scheduledRunId": os.environ.get("RUNWEAVE_SCHEDULED_TASK_RUN_ID")})
                result = zhihu_http.collect(c, options)
            elif transport == "youtube-http":
                write(path / "http-binding.json", {"machine": c["machine"], "profile": c["profile"], "transport": "youtube-http", "scheduledRunId": os.environ.get("RUNWEAVE_SCHEDULED_TASK_RUN_ID")})
                result = youtube_http.collect(c, options)
            elif transport == "youtube-browser":
                yt_policy = youtube_http.merge_youtube_policy(c)
                raw_bundle = browser_read(c, {**options, "enableMyActivityTimestamps": yt_policy["enableMyActivityTimestamps"]}, path, script_name="youtube-read.js")
                result = youtube_http.assemble_from_browser(c, options, raw_bundle)
            else:
                result = browser_read(c, options, path)
            require(result.get("identityBefore") == c["externalAccountId"] == result.get("identityAfter"), "ACCOUNT_CHANGED")
            write(path / "adapter-receipt.json", adapter_receipt(c, start, end, result))
            payload = {k: result[k] for k in ("identityBefore", "identityAfter", "items", "coverage")}
            payload.update(runId=run, connectionId=c["connectionId"], externalAccountId=c["externalAccountId"], **{"from": start, "to": end})
            write(path / "payload.json", payload)
            if "enrichmentCandidates" in result:
                write(path / "youtube-meta.json", result["enrichmentCandidates"])
            manifest.update(state="prepared", payloadHash=digest(payload), historyUnchanged=result["historyUnchanged"])
            write(path / "manifest.json", manifest)
            output = {"batch": str(path), "runId": run, "coverage": result["coverage"], "historyUnchanged": result["historyUnchanged"], "adapterReceipt": str(path / "adapter-receipt.json")}
            if "archiveStatus" in result:
                output["archiveStatus"] = result["archiveStatus"]
            if "enrichmentCandidates" in result:
                output["youtubeMeta"] = str(path / "youtube-meta.json")
            return output
        except Exception as error:
            code = str(error)
            reason = "needs-login" if code == "NEEDS_LOGIN" else "identity-changed" if "ACCOUNT_CHANGED" in code else "parse-failed" if "PARSE" in code else "unavailable"
            write(path / "adapter-receipt.json", adapter_receipt(c, start, end, error=reason))
            manifest["error"] = reason
            try:
                client(c).call("report_browse_failure", {"idempotencyKey": run, "input": {"runId": run, "connectionId": c["connectionId"], "externalAccountId": c["externalAccountId"], "from": start, "to": end, "reason": reason}})
            except Exception:
                manifest["failureReceiptUnconfirmed"] = True
            manifest["state"] = "failed"
            write(path / "manifest.json", manifest)
            raise


def batch(path):
    path = Path(path).resolve()
    meta = read(path / "manifest.json")
    c = config(meta["config"])
    require(digest(c) == meta["configHash"] and path.parent == Path(c["stateDir"]).resolve(), "BATCH_IDENTITY_CHANGED")
    return path, meta, c


def import_batch(path, reconcile=False):
    path, meta, c = batch(path)
    with lock(c) as root:
        if reconcile and meta["state"] == "failed":
            cli = client(c)
            try:
                receipt = cli.call("get_browse_run", {"runId": meta["runId"]})
            except suiji.Failure as error:
                require(str(error) == "NOT_FOUND", "RECEIPT_READ_UNAVAILABLE")
                receipt = cli.call("report_browse_failure", {"idempotencyKey": meta["runId"], "input": {"runId": meta["runId"], "connectionId": c["connectionId"], "externalAccountId": c["externalAccountId"], "from": meta["from"], "to": meta["to"], "reason": meta["error"]}})
            require(meta["error"] in receipt["coverage"]["errors"], "FAILURE_RECEIPT_MISMATCH")
            write(path / "receipt.json", receipt)
            meta["failureReceiptUnconfirmed"] = False
            write(path / "manifest.json", meta)
            return {"runId": meta["runId"], "failed": True, "reported": True}
        payload = read(path / "payload.json")
        require(digest(payload) == meta["payloadHash"], "FROZEN_PAYLOAD_CHANGED")
        require(meta["state"] in ("prepared", "pending", "confirmed"), "BATCH_NOT_PREPARED")
        cli = client(c)
        if reconcile or meta["state"] in ("pending", "confirmed"):
            try:
                receipt = cli.call("get_browse_run", {"runId": meta["runId"]})
            except suiji.Failure as error:
                require(str(error) == "NOT_FOUND", "RECEIPT_READ_UNAVAILABLE")
                receipt = None
            if receipt:
                require(receipt["connectionId"] == c["connectionId"] and receipt["from"] == meta["from"] and receipt["to"] == meta["to"], "RECEIPT_IDENTITY_MISMATCH")
                write(path / "receipt.json", receipt)
                meta["state"] = "confirmed"; write(path / "manifest.json", meta)
                write(root / (c["connectionId"] + ".checkpoint.json"), {"runId": meta["runId"], "from": meta["from"], "to": meta["to"], "coverage": receipt["coverage"]})
                return {"runId": meta["runId"], "confirmed": True, "receipt": receipt["receipt"]}
        meta["state"] = "pending"; write(path / "manifest.json", meta)
        cli.call("import_browse_entries", {"idempotencyKey": meta["runId"], "input": payload})
        # Independent readback confirms commit even when the original response was lost.
        receipt = cli.call("get_browse_run", {"runId": meta["runId"]})
        require(receipt["connectionId"] == c["connectionId"], "RECEIPT_IDENTITY_MISMATCH")
        write(path / "receipt.json", receipt)
        meta["state"] = "confirmed"; write(path / "manifest.json", meta)
        write(root / (c["connectionId"] + ".checkpoint.json"), {"runId": meta["runId"], "from": meta["from"], "to": meta["to"], "coverage": receipt["coverage"]})
        return {"runId": meta["runId"], "confirmed": True, "receipt": receipt["receipt"]}


def _load_enrichable_youtube_batch(path):
    path, meta, c = batch(path)
    require(resolve_provider(c) == "youtube", "YOUTUBE_BATCH_REQUIRED")
    if meta["state"] in ("pending", "confirmed"):
        raise suiji.Failure("BATCH_ALREADY_SUBMITTED")
    require(meta["state"] == "prepared", "BATCH_NOT_PREPARED")
    payload = read(path / "payload.json")
    require(digest(payload) == meta["payloadHash"], "FROZEN_PAYLOAD_CHANGED")
    yt_meta = read(path / "youtube-meta.json")
    return path, meta, c, payload, yt_meta


def _index_youtube_videos(yt_meta):
    indexed = {}
    for rec in yt_meta.get("videos", []):
        vid = rec["videoId"]
        if vid not in indexed:
            copy = dict(rec)
            copy["browseDates"] = [rec["browseDate"]]
            indexed[vid] = copy
        else:
            prev = indexed[vid]
            if rec["browseDate"] not in prev["browseDates"]:
                prev["browseDates"].append(rec["browseDate"])
            if (rec.get("progressPct") or -1) > (prev.get("progressPct") or -1):
                prev["progressPct"] = rec["progressPct"]
    return indexed


def enrich_prepare(batch_path):
    path, meta, c, _, yt_meta = _load_enrichable_youtube_batch(batch_path)
    with lock(c):
        # Re-check under lock to prevent races with concurrent import.
        path, meta, c, _, yt_meta = _load_enrichable_youtube_batch(batch_path)
        policy = youtube_http.merge_youtube_policy(c)
        indexed = _index_youtube_videos(yt_meta)
        min_progress = policy["minProgressPercent"]
        max_single_sec = policy["maxSingleVideoMinutes"] * 60
        pre_skipped, candidates = [], []
        for vid, rec in indexed.items():
            if rec["contentType"] == "short":
                pre_skipped.append({
                    "videoId": vid, "title": rec["title"], "contentType": "short",
                    "browseDates": rec["browseDates"], "progressPct": rec.get("progressPct"),
                    "durationSec": rec.get("durationSec"), "reason": "short-skipped", "reasonDetail": "shorts",
                })
                continue
            if rec.get("isLive") is True:
                pre_skipped.append({
                    "videoId": vid, "title": rec["title"], "contentType": "video",
                    "browseDates": rec["browseDates"], "progressPct": rec.get("progressPct"),
                    "durationSec": rec.get("durationSec"), "reason": "transcript-unavailable", "reasonDetail": "live-stream",
                })
                continue
            pct = rec.get("progressPct")
            if pct is not None and pct < min_progress:
                pre_skipped.append({
                    "videoId": vid, "title": rec["title"], "contentType": "video",
                    "browseDates": rec["browseDates"], "progressPct": pct,
                    "durationSec": rec.get("durationSec"), "reason": "not-selected", "reasonDetail": "below-min-progress",
                })
                continue
            dur = rec.get("durationSec")
            if dur is not None and dur > max_single_sec:
                pre_skipped.append({
                    "videoId": vid, "title": rec["title"], "contentType": "video",
                    "browseDates": rec["browseDates"], "progressPct": pct,
                    "durationSec": dur, "reason": "budget-limited", "reasonDetail": "exceeds-single-video-limit",
                })
                continue
            candidates.append({
                "videoId": vid,
                "title": rec["title"],
                "channel": rec.get("channel") or "",
                "browseDates": rec["browseDates"],
                "durationSec": dur,
                "durationText": rec.get("durationText") or youtube_http.format_duration(dur),
                "progressPct": pct,
                "sourceUrl": rec["sourceUrl"],
                "hasCaptions": rec.get("hasCaptions"),
                "language": rec.get("language"),
                "chapters": rec.get("chapters") or [],
                "description": rec.get("description") or "",
            })
        limits = {
            "minProgressPercent": policy["minProgressPercent"],
            "maxDailyEnrichVideos": policy["maxDailyEnrichVideos"],
            "maxDailyAudioMinutes": policy["maxDailyAudioMinutes"],
            "maxSingleVideoMinutes": policy["maxSingleVideoMinutes"],
        }
        screen = {
            "schemaVersion": 1,
            "batch": str(path),
            "runId": meta["runId"],
            "from": meta["from"],
            "to": meta["to"],
            "policy": limits,
            "preSkipped": pre_skipped,
            "candidates": candidates,
        }
        write(path / "screen-input.json", screen)
        return {
            "batch": str(path),
            "screenInput": str(path / "screen-input.json"),
            "candidateCount": len(candidates),
            "preSkippedCount": len(pre_skipped),
            "limits": limits,
        }


def enrich_acquire(batch_path, selection_path):
    require(selection_path, "SELECTION_FILE_REQUIRED")
    path, meta, c, _, yt_meta = _load_enrichable_youtube_batch(batch_path)
    with lock(c):
        path, meta, c, _, yt_meta = _load_enrichable_youtube_batch(batch_path)
        selection = read(selection_path)
        require(isinstance(selection, dict) and set(selection) <= {"selectedVideoIds", "skippedReasons"}, "INVALID_SELECTION_FORMAT")
        selected = selection.get("selectedVideoIds", [])
        skipped_reasons = selection.get("skippedReasons", {})
        require(isinstance(selected, list) and all(isinstance(v, str) for v in selected) and len(set(selected)) == len(selected), "INVALID_SELECTION_FORMAT")
        require(isinstance(skipped_reasons, dict) and all(isinstance(k, str) and isinstance(v, str) for k, v in skipped_reasons.items()), "INVALID_SELECTION_FORMAT")

        indexed = _index_youtube_videos(yt_meta)
        for vid in selected:
            require(vid in indexed, "INVALID_SELECTION_VIDEO_ID")
            require(indexed[vid]["contentType"] == "video", "CANNOT_ENRICH_SHORT")
        for vid, reason in skipped_reasons.items():
            require(vid in indexed, "INVALID_SELECTION_VIDEO_ID")
            require(reason in YOUTUBE_SKIP_REASONS, "INVALID_SKIP_REASON")

        policy = youtube_http.merge_youtube_policy(c)
        cache_dir = directory(policy["transcriptCacheDir"])
        yt_reading_script = Path(__file__).resolve().parents[2] / "youtube-reading" / "scripts" / "youtube_reading.py"
        require(yt_reading_script.is_file(), "YOUTUBE_READING_SCRIPT_UNAVAILABLE")

        max_videos = policy["maxDailyEnrichVideos"]
        max_audio_sec = policy["maxDailyAudioMinutes"] * 60
        max_single_sec = policy["maxSingleVideoMinutes"] * 60

        acquired, budget_exceeded, failed = [], [], []
        used_videos, used_audio_sec = 0, 0
        for vid in selected:
            rec = indexed[vid]
            est_sec = rec.get("durationSec") or 0
            if (rec.get("durationSec") is not None and rec["durationSec"] > max_single_sec) or used_videos >= max_videos or (used_audio_sec + est_sec > max_audio_sec):
                budget_exceeded.append(vid)
                continue
            url = f"https://www.youtube.com/watch?v={vid}"
            proc = subprocess.run(
                [sys.executable, str(yt_reading_script), "prepare", "--url", url, "--output-root", str(cache_dir)],
                capture_output=True,
                text=True,
                timeout=1800,
                check=False,
            )
            parsed_out = None
            for line in reversed((proc.stdout or "").splitlines()):
                line = line.strip()
                if line.startswith("{"):
                    try:
                        parsed_out = json.loads(line)
                        break
                    except ValueError:
                        pass
            if proc.returncode != 0 or not isinstance(parsed_out, dict) or parsed_out.get("status") not in ("awaiting_ai", "complete"):
                failed.append({
                    "videoId": vid,
                    "errorCode": (parsed_out or {}).get("error_code", "TRANSCRIPT_ACQUIRE_FAILED"),
                    "message": (parsed_out or {}).get("message", "字幕或音频转写失败"),
                })
                continue
            job_dir = Path(parsed_out["job_dir"])
            source_path = job_dir / ".work" / "source.json"
            manifest_path = job_dir / ".work" / "manifest.json"
            if not source_path.is_file() or not manifest_path.is_file():
                failed.append({"videoId": vid, "errorCode": "SOURCE_MISSING", "message": "缺少 source.json"})
                continue
            yt_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            source_doc = json.loads(source_path.read_text(encoding="utf-8"))
            segments = source_doc.get("segments") or []
            kinds = {seg.get("source_kind").lower() for seg in segments if isinstance(seg, dict) and isinstance(seg.get("source_kind"), str) and seg.get("source_kind")}
            if not kinds:
                source_kind = "unknown"
            elif kinds == {"asr"} or all("asr" in k or "whisper" in k for k in kinds):
                source_kind = "whisper"
            elif any("asr" in k or "whisper" in k for k in kinds):
                source_kind = "mixed"
            else:
                source_kind = "captions"
            char_count = sum(len(seg.get("text") or "") for seg in segments if isinstance(seg, dict))
            actual_sec = int(round((yt_manifest.get("duration_ms") or 0) / 1000)) or est_sec
            used_videos += 1
            used_audio_sec += actual_sec
            acquired.append({
                "videoId": vid,
                "title": rec["title"],
                "channel": rec.get("channel") or yt_manifest.get("channel") or "",
                "sourceUrl": rec["sourceUrl"],
                "durationSec": actual_sec,
                "jobDir": str(job_dir),
                "sourcePath": str(source_path),
                "sourceKind": source_kind,
                "segmentCount": len(segments),
                "charCount": char_count,
                "cacheHit": bool(parsed_out.get("cache_hit", False)),
                "qualityHints": parsed_out.get("quality_hints") or yt_manifest.get("quality_hints") or [],
            })

        ready = {
            "schemaVersion": 1,
            "batch": str(path),
            "runId": meta["runId"],
            "transcriptCacheDir": str(cache_dir),
            "acquired": acquired,
            "budgetExceededVideoIds": budget_exceeded,
            "failed": failed,
            "skippedReasons": skipped_reasons,
            "budgetUsed": {"videos": used_videos, "audioSeconds": used_audio_sec},
        }
        write(path / "transcripts-ready.json", ready)
        return {
            "batch": str(path),
            "transcriptsReady": str(path / "transcripts-ready.json"),
            "acquiredCount": len(acquired),
            "budgetExceededCount": len(budget_exceeded),
            "failedCount": len(failed),
            "acquired": acquired,
            "budgetExceededVideoIds": budget_exceeded,
            "failed": failed,
        }


def enrich_apply(batch_path, notes_path):
    require(notes_path, "INPUT_FILE_REQUIRED")
    path, meta, c, payload, yt_meta = _load_enrichable_youtube_batch(batch_path)
    with lock(c):
        path, meta, c, payload, yt_meta = _load_enrichable_youtube_batch(batch_path)
        doc = read(notes_path)
        require(isinstance(doc, dict) and set(doc) <= {"notes", "skippedReasons", "budgetExceededVideoIds", "failedVideoIds"} and isinstance(doc.get("notes"), dict), "INVALID_NOTES_FORMAT")
        notes = doc["notes"]
        skipped_reasons = doc.get("skippedReasons") or {}
        budget_ids = list(doc.get("budgetExceededVideoIds") or [])
        failed_ids = list(doc.get("failedVideoIds") or [])
        require(isinstance(skipped_reasons, dict) and isinstance(budget_ids, list) and isinstance(failed_ids, list), "INVALID_NOTES_FORMAT")

        # Merge automatic pre-skip and transcripts-ready metadata when present.
        if (path / "screen-input.json").is_file():
            screen = read(path / "screen-input.json")
            for item in screen.get("preSkipped") or []:
                vid = item.get("videoId")
                reason = item.get("reason")
                if vid and reason in YOUTUBE_SKIP_REASONS and vid not in skipped_reasons and vid not in notes:
                    skipped_reasons[vid] = reason
        if (path / "transcripts-ready.json").is_file():
            ready = read(path / "transcripts-ready.json")
            for vid in ready.get("budgetExceededVideoIds") or []:
                if vid not in budget_ids:
                    budget_ids.append(vid)
            for item in ready.get("failed") or []:
                vid = item.get("videoId")
                if vid and vid not in failed_ids:
                    failed_ids.append(vid)
            for vid, reason in (ready.get("skippedReasons") or {}).items():
                if vid not in skipped_reasons and vid not in notes:
                    skipped_reasons[vid] = reason

        batch_video_ids = {item["observation"]["contentId"] for item in payload["items"]}
        for vid, body in notes.items():
            require(vid in batch_video_ids, "INVALID_NOTES_VIDEO_ID")
            require(isinstance(body, str) and body.strip() and len(body) <= 200000 and "\0" not in body, "INVALID_NOTE_BODY")
        for vid in budget_ids + failed_ids + list(skipped_reasons):
            require(vid in batch_video_ids, "INVALID_NOTES_VIDEO_ID")
        for reason in skipped_reasons.values():
            require(reason in YOUTUBE_SKIP_REASONS, "INVALID_SKIP_REASON")

        budget_set = set(budget_ids)
        failed_set = set(failed_ids)
        meta_by_key = {(r["contentType"], r["videoId"], r["browseDate"]): r for r in yt_meta.get("videos", [])}

        for item in payload["items"]:
            obs = item["observation"]
            entry = item["entry"]
            vid = obs["contentId"]
            meta_rec = meta_by_key.get((obs["contentType"], vid, entry["browseDate"]))
            if vid in notes:
                entry["body"] = notes[vid].strip()
                entry["contentState"] = {"state": "available", "reason": None}
            elif vid in budget_set:
                entry["contentState"] = {"state": "metadata-only", "reason": "budget-limited"}
                if meta_rec:
                    entry["body"] = youtube_http.format_metadata_body(meta_rec, "budget-limited")
            elif vid in failed_set:
                entry["contentState"] = {"state": "metadata-only", "reason": "transcript-unavailable"}
                if meta_rec:
                    entry["body"] = youtube_http.format_metadata_body(meta_rec, "transcript-unavailable")
            elif vid in skipped_reasons:
                reason = skipped_reasons[vid]
                entry["contentState"] = {"state": "metadata-only", "reason": reason}
                if meta_rec:
                    entry["body"] = youtube_http.format_metadata_body(meta_rec, reason)

        errors = list(payload["coverage"].get("errors") or [])
        if budget_set or any(i["entry"]["contentState"].get("reason") == "budget-limited" for i in payload["items"]):
            errors.append("BUDGET_LIMITED")
        if failed_set or any(i["entry"]["contentState"].get("reason") == "transcript-unavailable" for i in payload["items"]):
            errors.append("TRANSCRIPT_UNAVAILABLE")
        payload["coverage"]["errors"] = list(dict.fromkeys(errors))[:200]
        payload["coverage"]["content"] = sum(1 for i in payload["items"] if i["entry"]["contentState"]["state"] == "available")
        if payload["coverage"]["errors"]:
            payload["coverage"]["state"] = "partial"

        write(path / "payload.json", payload)
        write(path / "adapter-receipt.json", adapter_receipt(c, meta["from"], meta["to"], payload))
        meta["payloadHash"] = digest(payload)
        write(path / "manifest.json", meta)
        return {
            "batch": str(path),
            "runId": meta["runId"],
            "state": meta["state"],
            "available": payload["coverage"]["content"],
            "metadata": payload["coverage"]["metadata"],
            "coverage": payload["coverage"],
            "payloadHash": meta["payloadHash"],
        }


def read_digest(c, config_path, day):
    provider = resolve_provider(c)
    require(provider != "app-usage", "APP_USAGE_HAS_NO_READING_DIGEST")
    dt.date.fromisoformat(day)
    with lock(c) as root:
        cli = client(c)
        entries, cursor, revision = [], None, None
        while True:
            args = {"source": provider, "from": day, "to": day, "limit": 100}
            if cursor:
                args["cursor"] = cursor
            page = cli.call("list_browse_entries", args)
            require(revision in (None, page["browseRevision"]), "BROWSE_CHANGED: restart digest read")
            revision = page["browseRevision"]
            for entry in page["items"]:
                if entry["source"]["connectionId"] == c["connectionId"]:
                    value = cli.call("get_browse_entry", {"id": entry["id"]})["entry"]
                    require(value["version"] == entry["version"] and not value["deletedAt"], "BROWSE_CHANGED")
                    entries.append(value)
            cursor = page["nextCursor"]
            if not cursor:
                break
        path = directory(root / str(uuid.uuid4()))
        refs = [{"id": e["id"], "version": e["version"], "hash": e["contentHash"]} for e in entries]
        value = {"date": day, "connectionId": c["connectionId"], "entries": entries, "entryRefs": refs, "inputRevision": revision}
        write(path / "input.json", value)
        write(path / "manifest.json", {"state": "digest-input", "config": str(Path(config_path).resolve()), "configHash": digest(c), "inputHash": digest(value), "key": str(uuid.uuid4())})
        return {"batch": str(path), "input": str(path / "input.json"), "count": len(entries)}


def publish_digest(path, input_path):
    path, meta, c = batch(path)
    with lock(c):
        frozen = read(path / "input.json")
        require(digest(frozen) == meta["inputHash"], "DIGEST_INPUT_CHANGED")
        value = read(input_path)
        require(set(value) == {"title", "body", "entryRefs", "inputRevision"} and value["entryRefs"] == frozen["entryRefs"] and value["inputRevision"] == frozen["inputRevision"], "DIGEST_REFERENCES_CHANGED")
        payload = {**value, "date": frozen["date"], "connectionId": c["connectionId"]}
        if meta.get("payloadHash"):
            require(meta["payloadHash"] == digest(payload), "FROZEN_DIGEST_CHANGED")
        meta.update(state="pending-digest", payloadHash=digest(payload)); write(path / "manifest.json", meta)
        cli = client(c)
        result = cli.call("publish_browse_digest", {"idempotencyKey": meta["key"], "input": payload})
        confirmed = cli.call("list_browse_digests", {"date": frozen["date"], "connectionId": c["connectionId"]})
        require(any(item["id"] == result["digest"]["id"] and item["version"] == result["digest"]["version"] for item in confirmed["items"]), "DIGEST_READBACK_MISMATCH")
        meta["state"] = "confirmed-digest"; write(path / "manifest.json", meta)
        write(path / "receipt.json", result)
        return {"confirmed": True, "id": result["digest"]["id"], "version": result["digest"]["version"]}


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["authorize-http", "prepare", "enrich-prepare", "enrich-acquire", "enrich-apply", "import", "reconcile", "read", "publish-digest"])
    for name in ("config", "from", "to", "batch", "date", "input", "selection"):
        parser.add_argument("--" + name)
    args = parser.parse_args()
    if args.command == "enrich-prepare":
        return enrich_prepare(args.batch)
    if args.command == "enrich-acquire":
        return enrich_acquire(args.batch, args.selection)
    if args.command == "enrich-apply":
        return enrich_apply(args.batch, args.input)
    if args.command in ("import", "reconcile"):
        return import_batch(args.batch, args.command == "reconcile")
    if args.command == "publish-digest":
        return publish_digest(args.batch, args.input)
    c = config(args.config)
    if args.command == "authorize-http":
        return authorize_http(c)
    if args.command == "read":
        return read_digest(c, args.config, args.date)
    now = dt.datetime.now(ZoneInfo("Asia/Shanghai")).date()
    start = getattr(args, "from") or max((now - dt.timedelta(days=1)).isoformat(), c.get("effectiveFrom", "0001-01-01"))
    return prepare(c, args.config, start, args.to or now.isoformat())


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error) if isinstance(error, suiji.Failure) else type(error).__name__}), file=sys.stderr)
        sys.exit(1)
