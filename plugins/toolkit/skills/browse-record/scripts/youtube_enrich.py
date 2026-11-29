"""Two-stage YouTube enrichment (screen-input, youtube-reading acquire, apply) for browse_job."""
import json
from pathlib import Path
import subprocess
import sys

import suiji
import youtube_http

YOUTUBE_SKIP_REASONS = ("short-skipped", "not-selected", "budget-limited", "transcript-unavailable")


def _load_enrichable_youtube_batch(job, path):
    path, meta, c = job.batch(path)
    job.require(job.resolve_provider(c) == "youtube", "YOUTUBE_BATCH_REQUIRED")
    if meta["state"] in ("pending", "confirmed"):
        raise suiji.Failure("BATCH_ALREADY_SUBMITTED")
    job.require(meta["state"] == "prepared", "BATCH_NOT_PREPARED")
    payload = job.read(path / "payload.json")
    job.require(job.digest(payload) == meta["payloadHash"], "FROZEN_PAYLOAD_CHANGED")
    yt_meta = job.read(path / "youtube-meta.json")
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


def enrich_prepare(job, batch_path):
    path, meta, c, _, yt_meta = _load_enrichable_youtube_batch(job, batch_path)
    with job.lock(c):
        path, meta, c, _, yt_meta = _load_enrichable_youtube_batch(job, batch_path)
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
        job.write(path / "screen-input.json", screen)
        return {
            "batch": str(path),
            "screenInput": str(path / "screen-input.json"),
            "candidateCount": len(candidates),
            "preSkippedCount": len(pre_skipped),
            "limits": limits,
        }


def enrich_acquire(job, batch_path, selection_path):
    job.require(selection_path, "SELECTION_FILE_REQUIRED")
    path, meta, c, _, yt_meta = _load_enrichable_youtube_batch(job, batch_path)
    with job.lock(c):
        path, meta, c, _, yt_meta = _load_enrichable_youtube_batch(job, batch_path)
        selection = job.read(selection_path)
        job.require(isinstance(selection, dict) and set(selection) <= {"selectedVideoIds", "skippedReasons"}, "INVALID_SELECTION_FORMAT")
        selected = selection.get("selectedVideoIds", [])
        skipped_reasons = selection.get("skippedReasons", {})
        job.require(isinstance(selected, list) and all(isinstance(v, str) for v in selected) and len(set(selected)) == len(selected), "INVALID_SELECTION_FORMAT")
        job.require(isinstance(skipped_reasons, dict) and all(isinstance(k, str) and isinstance(v, str) for k, v in skipped_reasons.items()), "INVALID_SELECTION_FORMAT")

        indexed = _index_youtube_videos(yt_meta)
        for vid in selected:
            job.require(vid in indexed, "INVALID_SELECTION_VIDEO_ID")
            job.require(indexed[vid]["contentType"] == "video", "CANNOT_ENRICH_SHORT")
        for vid, reason in skipped_reasons.items():
            job.require(vid in indexed, "INVALID_SELECTION_VIDEO_ID")
            job.require(reason in YOUTUBE_SKIP_REASONS, "INVALID_SKIP_REASON")

        policy = youtube_http.merge_youtube_policy(c)
        cache_dir = job.directory(policy["transcriptCacheDir"])
        yt_reading_script = Path(__file__).resolve().parents[2] / "youtube-reading" / "scripts" / "youtube_reading.py"
        job.require(yt_reading_script.is_file(), "YOUTUBE_READING_SCRIPT_UNAVAILABLE")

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
                capture_output=True, text=True, timeout=1800, check=False,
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
        job.write(path / "transcripts-ready.json", ready)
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


def enrich_apply(job, batch_path, notes_path):
    job.require(notes_path, "INPUT_FILE_REQUIRED")
    path, meta, c, payload, yt_meta = _load_enrichable_youtube_batch(job, batch_path)
    with job.lock(c):
        path, meta, c, payload, yt_meta = _load_enrichable_youtube_batch(job, batch_path)
        doc = job.read(notes_path)
        job.require(isinstance(doc, dict) and set(doc) <= {"notes", "skippedReasons", "budgetExceededVideoIds", "failedVideoIds"} and isinstance(doc.get("notes"), dict), "INVALID_NOTES_FORMAT")
        notes = doc["notes"]
        skipped_reasons = doc.get("skippedReasons") or {}
        budget_ids = list(doc.get("budgetExceededVideoIds") or [])
        failed_ids = list(doc.get("failedVideoIds") or [])
        job.require(isinstance(skipped_reasons, dict) and isinstance(budget_ids, list) and isinstance(failed_ids, list), "INVALID_NOTES_FORMAT")

        if (path / "screen-input.json").is_file():
            screen = job.read(path / "screen-input.json")
            for item in screen.get("preSkipped") or []:
                vid, reason = item.get("videoId"), item.get("reason")
                if vid and reason in YOUTUBE_SKIP_REASONS and vid not in skipped_reasons and vid not in notes:
                    skipped_reasons[vid] = reason
        if (path / "transcripts-ready.json").is_file():
            ready = job.read(path / "transcripts-ready.json")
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
            job.require(vid in batch_video_ids, "INVALID_NOTES_VIDEO_ID")
            job.require(isinstance(body, str) and body.strip() and len(body) <= 200000 and "\0" not in body, "INVALID_NOTE_BODY")
        for vid in budget_ids + failed_ids + list(skipped_reasons):
            job.require(vid in batch_video_ids, "INVALID_NOTES_VIDEO_ID")
        for reason in skipped_reasons.values():
            job.require(reason in YOUTUBE_SKIP_REASONS, "INVALID_SKIP_REASON")

        budget_set, failed_set = set(budget_ids), set(failed_ids)
        meta_by_key = {(r["contentType"], r["videoId"], r["browseDate"]): r for r in yt_meta.get("videos", [])}

        for item in payload["items"]:
            obs, entry = item["observation"], item["entry"]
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

        job.write(path / "payload.json", payload)
        job.write(path / "adapter-receipt.json", job.adapter_receipt(c, meta["from"], meta["to"], payload))
        meta["payloadHash"] = job.digest(payload)
        job.write(path / "manifest.json", meta)
        return {
            "batch": str(path),
            "runId": meta["runId"],
            "state": meta["state"],
            "available": payload["coverage"]["content"],
            "metadata": payload["coverage"]["metadata"],
            "coverage": payload["coverage"],
            "payloadHash": meta["payloadHash"],
        }
