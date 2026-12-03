#!/usr/bin/env python3
"""Suiji '自动执行' todo nightly dispatcher and local skill installer."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from worker_prompt import (  # noqa: E402
    apply_terminal_alias_best_effort,
    build_terminal_alias,
    build_worker_prompt,
    build_worktree_identity,
    create_worker_terminal,
    is_git_repo,
)

DEFAULT_TAG = "自动执行"
DEFAULT_INSTALL_TARGET = Path.home() / ".agents" / "skills" / "suiji-auto-todo"
DEFAULT_AGENT_START_COMMANDS = {
    "agy": "agy --dangerously-skip-permissions",
    "codex": "codex -c check_for_update_on_startup=false --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust",
}
REQUIRED_SKILL_FILES = (
    "SKILL.md",
    "references/review-schema.json",
    "scripts/dispatch.py",
    "scripts/run-review.py",
    "scripts/worker_prompt.py",
)
EXECUTABLE_SKILL_FILES = {"scripts/dispatch.py", "scripts/run-review.py"}


class DispatchError(Exception):
    pass


def emit_error(code: str, message: str, extra: dict | None = None) -> None:
    payload = {"ok": False, "code": code, "error": message}
    if extra:
        payload.update(extra)
    print(json.dumps(payload, ensure_ascii=False), file=sys.stderr)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def parse_version_key(version_dir_name: str) -> tuple:
    parts = re.findall(r"\d+|[A-Za-z]+", version_dir_name)
    return tuple((1, int(p), "") if p.isdigit() else (0, 0, p) for p in parts)


def locate_suiji_script(explicit_path: str | None) -> Path:
    if explicit_path:
        candidate = Path(explicit_path).expanduser().resolve()
        if candidate.is_file():
            return candidate
        raise DispatchError(f"Explicit --suiji-script not found: {candidate}")

    skill_root = Path(__file__).resolve().parent.parent
    candidates = [
        skill_root.parent / "suiji" / "scripts" / "suiji.py",
        Path.home() / ".gemini" / "config" / "plugins" / "toolkit" / "skills" / "suiji" / "scripts" / "suiji.py",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()

    codex_cache_root = Path.home() / ".codex" / "plugins" / "cache" / "runweave" / "toolkit"
    if codex_cache_root.is_dir():
        version_hits: list[tuple[tuple, float, Path]] = []
        latest_fallback: Path | None = None
        for entry in codex_cache_root.iterdir():
            script_path = entry / "skills" / "suiji" / "scripts" / "suiji.py"
            if not script_path.is_file():
                continue
            if entry.name == "latest":
                latest_fallback = script_path.resolve()
                continue
            try:
                mtime = script_path.stat().st_mtime
            except OSError:
                mtime = 0.0
            version_hits.append((parse_version_key(entry.name), mtime, script_path.resolve()))
        if version_hits:
            version_hits.sort(key=lambda item: (item[0], item[1]), reverse=True)
            return version_hits[0][2]
        if latest_fallback is not None:
            return latest_fallback

    raise DispatchError(
        "Unable to locate suiji.py via --suiji-script, sibling ../suiji, ~/.gemini/config/plugins/toolkit, or ~/.codex/plugins/cache/runweave/toolkit"
    )


def run_json_command(
    cmd: list[str], *, input_text: str | None = None, timeout: int = 120, label: str
) -> object:
    try:
        proc = subprocess.run(
            cmd,
            input=input_text,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        raise DispatchError(f"{label} timed out after {timeout}s") from None
    except OSError as exc:
        raise DispatchError(f"{label} failed to spawn: {exc}") from None

    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        raise DispatchError(f"{label} failed (exit {proc.returncode}): {detail[:1000]}")

    stdout = (proc.stdout or "").strip()
    if not stdout:
        raise DispatchError(f"{label} returned empty stdout")
    try:
        return json.loads(stdout)
    except json.JSONDecodeError as exc:
        raise DispatchError(f"{label} returned invalid JSON: {exc}; head={stdout[:300]}") from None


def build_rw_global_flags(args: argparse.Namespace) -> list[str]:
    flags: list[str] = []
    if args.profile:
        flags.extend(["--profile", args.profile])
    if args.backend_port:
        flags.extend(["--backend-port", args.backend_port])
    return flags


def fetch_suiji_open_tagged(
    suiji_script: Path, config_path: Path, env_file_path: Path | None, tag: str
) -> tuple[list[dict], int, int]:
    all_items: list[dict] = []
    seen_ids: set[str] = set()
    seen_cursors: set[str] = set()
    cursor: str | None = None

    while True:
        cmd = [sys.executable, str(suiji_script), "--config", str(config_path)]
        if env_file_path is not None:
            cmd.extend(["--env-file", str(env_file_path)])
        cmd.extend(["list", "--kind", "task", "--status", "open", "--tag", tag])
        if cursor:
            cmd.extend(["--cursor", cursor])

        page = run_json_command(cmd, timeout=90, label="suiji.py list")
        if not isinstance(page, dict) or not isinstance(page.get("items"), list):
            raise DispatchError("suiji.py list returned unexpected payload shape")

        for item in page["items"]:
            if not isinstance(item, dict):
                continue
            record_id = item.get("id")
            if not isinstance(record_id, str) or not record_id or record_id in seen_ids:
                continue
            seen_ids.add(record_id)
            all_items.append(item)

        next_cursor = page.get("nextCursor")
        if not next_cursor:
            break
        if not isinstance(next_cursor, str) or next_cursor in seen_cursors:
            raise DispatchError("suiji.py list pagination returned invalid or repeated cursor")
        seen_cursors.add(next_cursor)
        cursor = next_cursor

    scanned_open_tagged = 0
    skipped_with_followups = 0
    eligible: list[dict] = []

    for item in all_items:
        tags = item.get("tags") or []
        if (
            item.get("kind") != "task"
            or item.get("taskStatus") != "open"
            or item.get("deletedAt") is not None
            or not isinstance(tags, list)
            or tag not in tags
        ):
            continue
        scanned_open_tagged += 1

        followup_summary = item.get("followupSummary")
        followup_count = 0
        if isinstance(followup_summary, dict):
            raw_count = followup_summary.get("count", 0)
            followup_count = int(raw_count) if isinstance(raw_count, int) else 1
        if followup_count != 0:
            skipped_with_followups += 1
            continue
        eligible.append(item)

    eligible.sort(key=lambda r: (str(r.get("createdAt") or ""), str(r.get("id") or "")))
    return eligible, scanned_open_tagged, skipped_with_followups


def fetch_rw_projects(rw_bin: str, rw_flags: list[str]) -> list[dict]:
    raw = run_json_command([rw_bin, "project", "list", "--json", *rw_flags], timeout=60, label="rw project list")
    if not isinstance(raw, list) or not raw:
        raise DispatchError("rw project list returned no registered projects")
    projects = [
        entry
        for entry in raw
        if isinstance(entry, dict)
        and all(isinstance(entry.get(k), str) and entry.get(k) for k in ("projectId", "name", "path"))
    ]
    if not projects:
        raise DispatchError("rw project list returned no valid project records")
    return projects


def route_project(tags: list[str], dispatch_tag: str, projects: list[dict]) -> tuple[dict, str]:
    other_tags = [t for t in tags if isinstance(t, str) and t != dispatch_tag]

    if any(t.lower() == "runweave" for t in other_tags):
        for project in projects:
            if project["name"].lower() == "browser-viewer" or "browser-viewer" in project["path"].lower():
                return project, "tag_alias"

    for tag in other_tags:
        lowered = tag.lower()
        for project in projects:
            if project["name"].lower() == lowered:
                return project, "tag_name"

    default_project = next((p for p in projects if p.get("isDefault") is True), projects[0])
    return default_project, "unspecified"


def resolve_worker_skill_dir() -> Path:
    if (DEFAULT_INSTALL_TARGET / "SKILL.md").is_file():
        return DEFAULT_INSTALL_TARGET
    return Path(__file__).resolve().parent.parent


def build_agy_trusted_start_command(
    agent: str,
    base_command: str,
    target_cwd: str,
    parent_cwd: str | None = None,
) -> str:
    if agent != "agy" or re.search(r"(?:^|\s)--settings(?:=|\s|$)", base_command):
        return base_command
    trusted: list[str] = []
    for raw in (target_cwd, parent_cwd):
        if not raw:
            continue
        for candidate in (os.path.realpath(raw), os.path.abspath(raw)):
            if candidate and candidate not in trusted:
                trusted.append(candidate)
    if not trusted:
        return base_command
    settings_json = json.dumps({"trustedWorkspaces": trusted}, ensure_ascii=False)
    return f"{base_command} --settings {shlex.quote(settings_json)}"


def dispatch_single_record(
    *,
    rw_bin: str,
    rw_flags: list[str],
    agent: str,
    agent_start_command: str,
    record: dict,
    dispatch_tag: str,
    project: dict,
    project_match: str,
    all_projects: list[dict],
    skill_dir: Path,
    suiji_script: Path,
    config_path: Path,
    env_file_path: Path | None,
) -> dict:
    terminal_session_id, assigned_worktree, worktree_fallback_reason = create_worker_terminal(
        rw_bin=rw_bin,
        rw_flags=rw_flags,
        record=record,
        project=project,
        run_json=run_json_command,
        error_cls=DispatchError,
    )
    alias = build_terminal_alias(record)
    alias_applied, alias_warning = apply_terminal_alias_best_effort(
        rw_bin=rw_bin,
        rw_flags=rw_flags,
        terminal_session_id=terminal_session_id,
        alias=alias,
        run_json=run_json_command,
        error_cls=DispatchError,
    )

    prompt_text = build_worker_prompt(
        record=record, dispatch_tag=dispatch_tag, project=project, project_match=project_match,
        all_projects=all_projects, skill_dir=skill_dir, suiji_script=suiji_script,
        config_path=config_path, env_file_path=env_file_path,
        assigned_worktree=assigned_worktree,
    )
    target_cwd = assigned_worktree["path"] if assigned_worktree else project["path"]
    effective_start_command = build_agy_trusted_start_command(
        agent=agent,
        base_command=agent_start_command,
        target_cwd=target_cwd,
        parent_cwd=project["path"],
    )
    send_cmd = [
        rw_bin, "terminal", "send", terminal_session_id,
        "--agent", agent, "--agent-start-command", effective_start_command,
        "--mode", "prompt_paste", "--stdin", "--json", *rw_flags,
    ]
    try:
        sent = run_json_command(send_cmd, input_text=prompt_text, timeout=180, label="rw terminal send")
    except DispatchError as exc:
        raise DispatchError(f"terminalSessionId={terminal_session_id}: {exc}") from None

    if not isinstance(sent, dict):
        raise DispatchError(f"terminalSessionId={terminal_session_id}: rw terminal send returned non-object JSON")

    prep = sent.get("agentPreparation")
    prep_status = prep.get("status") if isinstance(prep, dict) else None
    input_accepted = sent.get("inputAccepted") is True
    operation_id = sent.get("operationId")

    if prep_status not in ("started", "already_ready") or not input_accepted:
        raise DispatchError(
            f"terminalSessionId={terminal_session_id}: delivery not confirmed "
            f"(agentPreparation.status={prep_status!r}, inputAccepted={sent.get('inputAccepted')!r})"
        )

    result = {
        "recordId": str(record["id"]),
        "tags": list(record.get("tags") or []),
        "projectId": assigned_worktree["projectId"] if assigned_worktree else project["projectId"],
        "parentProjectId": project["projectId"],
        "projectName": project["name"],
        "projectMatch": project_match,
        "worktreeCreated": assigned_worktree is not None,
        "worktreeName": assigned_worktree["name"] if assigned_worktree else None,
        "worktreeBranch": assigned_worktree["branch"] if assigned_worktree else None,
        "cwd": assigned_worktree["path"] if assigned_worktree else project["path"],
        "alias": alias if alias_applied else None,
        "terminalSessionId": terminal_session_id,
        "operationId": str(operation_id) if operation_id else None,
        "inputAccepted": True,
    }
    if worktree_fallback_reason:
        result["worktreeFallbackReason"] = worktree_fallback_reason
    if alias_warning:
        result["aliasWarning"] = alias_warning
    return result


def cmd_install(args: argparse.Namespace) -> int:
    source_dir = Path(__file__).resolve().parent.parent
    raw_target = Path(os.path.abspath(os.path.expanduser(args.target)))
    if not raw_target.name:
        emit_error("INVALID_TARGET", f"Invalid install target path: {raw_target}")
        return 2
    target_dir = raw_target.parent.resolve() / raw_target.name
    if not target_dir.is_symlink() and target_dir.exists() and source_dir == target_dir.resolve():
        emit_error("INSTALL_SAME_PATH", f"Source and target directories are identical: {target_dir}")
        return 2

    missing = [rel for rel in REQUIRED_SKILL_FILES if not (source_dir / rel).is_file()]
    if missing:
        emit_error("MISSING_SOURCE_FILES", f"Source skill is missing files: {', '.join(missing)}")
        return 2

    target_dir.parent.mkdir(parents=True, exist_ok=True)
    staging_dir: Path | None = Path(tempfile.mkdtemp(prefix=".suiji-auto-todo-install-", dir=str(target_dir.parent)))
    backup_dir: Path | None = None

    try:
        os.chmod(staging_dir, 0o700)
        file_hashes: dict[str, str] = {}
        for rel in REQUIRED_SKILL_FILES:
            src_file = source_dir / rel
            dst_file = staging_dir / rel
            dst_file.parent.mkdir(parents=True, exist_ok=True)
            os.chmod(dst_file.parent, 0o700)
            shutil.copyfile(src_file, dst_file)
            os.chmod(dst_file, 0o700 if rel in EXECUTABLE_SKILL_FILES else 0o600)
            file_hashes[rel] = sha256_file(dst_file)

        meta = {
            "sourceDir": str(source_dir),
            "installedAt": datetime.now(timezone.utc).isoformat(),
            "files": file_hashes,
        }
        meta_path = staging_dir / ".install-meta.json"
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.chmod(meta_path, 0o600)

        if target_dir.is_symlink():
            target_dir.unlink()
        elif target_dir.exists():
            backup_dir = target_dir.parent / f".{target_dir.name}.backup-{os.getpid()}"
            if backup_dir.exists():
                shutil.rmtree(backup_dir)
            os.replace(target_dir, backup_dir)

        os.replace(staging_dir, target_dir)
        staging_dir = None
        if backup_dir and backup_dir.exists():
            shutil.rmtree(backup_dir)
    except Exception as exc:
        if staging_dir and staging_dir.exists():
            shutil.rmtree(staging_dir, ignore_errors=True)
        if backup_dir and backup_dir.exists() and not target_dir.exists():
            try:
                os.replace(backup_dir, target_dir)
            except OSError:
                pass
        emit_error("INSTALL_FAILED", str(exc))
        return 2

    print(
        json.dumps(
            {"ok": True, "sourceDir": str(source_dir), "targetDir": str(target_dir), "files": sorted(file_hashes)},
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    if args.max_dispatch is not None and args.max_dispatch <= 0:
        emit_error("INVALID_MAX_DISPATCH", "--max-dispatch must be a positive integer")
        return 2

    config_path = Path(args.config).expanduser().resolve()
    if not config_path.is_file():
        emit_error("MISSING_CONFIG", f"Suiji config file not found: {config_path}")
        return 2

    env_file_path: Path | None = None
    if args.env_file:
        env_file_path = Path(args.env_file).expanduser().resolve()
        if not env_file_path.is_file():
            emit_error("MISSING_ENV_FILE", f"Suiji env file not found: {env_file_path}")
            return 2

    rw_bin = shutil.which(args.rw_bin)
    if not rw_bin:
        emit_error("RW_NOT_FOUND", f"Runweave CLI executable not found: {args.rw_bin}")
        return 2

    try:
        suiji_script = locate_suiji_script(args.suiji_script)
        rw_flags = build_rw_global_flags(args)
        projects = fetch_rw_projects(rw_bin, rw_flags)
        eligible, scanned_open_tagged, skipped_with_followups = fetch_suiji_open_tagged(
            suiji_script, config_path, env_file_path, args.tag
        )
    except DispatchError as exc:
        emit_error("DISPATCH_PREFLIGHT_FAILED", str(exc))
        return 2

    selected = eligible[: args.max_dispatch] if args.max_dispatch is not None else eligible
    deferred_count = max(0, len(eligible) - len(selected))
    agent_start_command = args.agent_start_command or DEFAULT_AGENT_START_COMMANDS[args.agent]
    skill_dir = resolve_worker_skill_dir()

    dispatched: list[dict] = []
    failed: list[dict] = []
    planned: list[dict] = []

    for record in selected:
        tags = list(record.get("tags") or [])
        project, project_match = route_project(tags, args.tag, projects)
        if args.dry_run:
            wt_name, wt_branch = build_worktree_identity(record)
            git_repo = is_git_repo(project["path"])
            planned.append(
                {
                    "recordId": str(record["id"]),
                    "tags": tags,
                    "createdAt": record.get("createdAt"),
                    "projectId": project["projectId"],
                    "projectName": project["name"],
                    "projectMatch": project_match,
                    "isGitRepo": git_repo,
                    "plannedWorktreeName": wt_name if git_repo else None,
                    "plannedBranch": wt_branch if git_repo else None,
                    "plannedAlias": build_terminal_alias(record),
                    "cwd": project["path"],
                    "excerpt": str(record.get("excerpt") or "")[:120],
                }
            )
            continue

        try:
            dispatched.append(
                dispatch_single_record(
                    rw_bin=rw_bin, rw_flags=rw_flags, agent=args.agent,
                    agent_start_command=agent_start_command, record=record, dispatch_tag=args.tag,
                    project=project, project_match=project_match, all_projects=projects,
                    skill_dir=skill_dir, suiji_script=suiji_script,
                    config_path=config_path, env_file_path=env_file_path,
                )
            )
        except DispatchError as exc:
            failed.append(
                {
                    "recordId": str(record["id"]),
                    "tags": tags,
                    "projectId": project["projectId"],
                    "projectName": project["name"],
                    "projectMatch": project_match,
                    "error": str(exc),
                }
            )

    result: dict = {
        "dryRun": bool(args.dry_run),
        "agent": args.agent,
        "tag": args.tag,
        "scannedOpenTagged": scanned_open_tagged,
        "skippedWithFollowups": skipped_with_followups,
        "eligibleCount": len(eligible),
        "dispatched": dispatched,
        "failed": failed,
        "deferredCount": deferred_count,
    }
    if args.dry_run:
        result["planned"] = planned

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 1 if failed else 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="subcommand", required=True)

    install_parser = subparsers.add_parser("install", help="Install this skill into ~/.agents/skills/suiji-auto-todo")
    install_parser.add_argument("--target", default=str(DEFAULT_INSTALL_TARGET), help="Target skill directory")

    run_parser = subparsers.add_parser("run", help="Scan eligible Suiji tasks and dispatch to independent terminals")
    run_parser.add_argument("--config", required=True, help="Path to Suiji 0600 connection.json")
    run_parser.add_argument("--env-file", help="Optional path to Suiji 0600 client.env (forwarded only, never read)")
    run_parser.add_argument("--tag", default=DEFAULT_TAG, help=f"Exact tag to match (default: {DEFAULT_TAG})")
    run_parser.add_argument("--agent", choices=("agy", "codex"), default="agy", help="Worker terminal agent (default: agy)")
    run_parser.add_argument("--agent-start-command", help="Optional override for rw terminal send --agent-start-command")
    run_parser.add_argument("--max-dispatch", type=int, help="Optional cap on dispatched tasks per run (default: unlimited)")
    run_parser.add_argument("--dry-run", action="store_true", help="Preview eligible tasks and project routing without creating terminals")
    run_parser.add_argument("--suiji-script", help="Explicit path to suiji.py")
    run_parser.add_argument("--rw-bin", default=os.environ.get("RUNWEAVE_CLI_BIN") or "rw", help="Runweave CLI binary")
    run_parser.add_argument("--profile", help="Optional Runweave CLI profile name")
    run_parser.add_argument("--backend-port", help="Optional Runweave Backend port")
    return parser


def main() -> int:
    args = build_parser().parse_args()
    if args.subcommand == "install":
        return cmd_install(args)
    if args.subcommand == "run":
        return cmd_run(args)
    emit_error("UNKNOWN_SUBCOMMAND", f"Unknown subcommand: {args.subcommand}")
    return 2


if __name__ == "__main__":
    sys.exit(main())
