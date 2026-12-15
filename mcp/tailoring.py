"""Local-first helpers for Resume & Cover Letter Tailoring (evidence bank, draft packs, job lookup matching)."""

from __future__ import annotations

import re
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import config_loader
from apply_analysis import extract_104_job_id
from job_fetcher import normalize_job_url

EVIDENCE_ENTRIES_MARKER = "<!-- Entries appended by save_confirmed_evidence appear below this line -->"

DEFAULT_EVIDENCE_BANK_HEADER = f"""# Confirmed Evidence Bank

> Confirmed project facts, metrics, ownership boundaries, and trade-offs gathered from evidence interviews.

## Confirmed Evidence Log

{EVIDENCE_ENTRIES_MARKER}
"""

_WINDOWS_RESERVED_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}

_TIER_RANK = {
    "tier s": 4,
    "tier a": 3,
    "tier b": 2,
    "tier c": 1,
}

_INACTIVE_STATUSES = {"closed", "declined", "rejected", "ghosted"}

_ENTRY_HEADING_RE = re.compile(r"^###\s+\[[^\]]+\]\s+(.+?)\s*$", re.MULTILINE)


def _collapse_ws(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").strip())


def _norm_key(text: str) -> str:
    return _collapse_ws(text).lower()


def _extract_evidence_header(example_path: Path) -> str:
    """Build a clean header for a new shared/evidence_bank.md without copying fake example entries."""
    if example_path.exists():
        raw = example_path.read_text(encoding="utf-8")
        if EVIDENCE_ENTRIES_MARKER in raw:
            prefix = raw.split(EVIDENCE_ENTRIES_MARKER, 1)[0].rstrip()
            return f"{prefix}\n\n{EVIDENCE_ENTRIES_MARKER}\n"
        first_entry = _ENTRY_HEADING_RE.search(raw)
        if first_entry:
            prefix = raw[: first_entry.start()].rstrip()
            return f"{prefix}\n\n{EVIDENCE_ENTRIES_MARKER}\n"
        return f"{raw.rstrip()}\n\n## Confirmed Evidence Log\n\n{EVIDENCE_ENTRIES_MARKER}\n"
    return DEFAULT_EVIDENCE_BANK_HEADER


def _parse_existing_evidence_entries(content: str) -> list[dict[str, str]]:
    """Parse existing `### [timestamp] Project` blocks to detect duplicates reliably."""
    matches = list(_ENTRY_HEADING_RE.finditer(content))
    entries: list[dict[str, str]] = []
    for idx, match in enumerate(matches):
        project = match.group(1).strip()
        start = match.end()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(content)
        body = content[start:end]

        fact = ""
        metrics = ""
        for line in body.splitlines():
            stripped = line.strip()
            if stripped.startswith("- **Fact:**"):
                fact = stripped[len("- **Fact:**") :].strip()
            elif stripped.startswith("- **Metrics:**"):
                metrics = stripped[len("- **Metrics:**") :].strip()

        entries.append({"project": project, "fact": fact, "metrics": metrics})
    return entries


def _clean_tags(tags: list[str] | None) -> list[str]:
    if not tags:
        return []
    seen: set[str] = set()
    cleaned: list[str] = []
    for raw in tags:
        tag = _collapse_ws(str(raw or "")).strip("`# ")
        if not tag:
            continue
        key = tag.lower()
        if key in seen:
            continue
        seen.add(key)
        cleaned.append(tag)
    return cleaned


def _format_evidence_entry(
    ts: str,
    project: str,
    fact: str,
    metrics: str = "",
    tags: list[str] | None = None,
) -> str:
    lines = [
        f"### [{ts}] {project}",
        f"- **Fact:** {fact}",
    ]
    if metrics:
        lines.append(f"- **Metrics:** {metrics}")
    if tags:
        formatted_tags = ", ".join(f"`{t}`" for t in tags)
        lines.append(f"- **Tags:** {formatted_tags}")
    return "\n".join(lines)


def _strip_example_evidence_blocks(content: str) -> tuple[str, int]:
    """Remove untouched `(Example)` blocks from an existing evidence_bank.md while preserving real entries."""
    matches = list(_ENTRY_HEADING_RE.finditer(content))
    if not matches:
        return content, 0

    kept_chunks: list[str] = [content[: matches[0].start()].rstrip()]
    removed = 0
    for idx, match in enumerate(matches):
        project = match.group(1).strip()
        start = match.start()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(content)
        block = content[start:end].strip()
        if project.lower().endswith("(example)"):
            removed += 1
            continue
        kept_chunks.append(block)

    if removed == 0:
        return content, 0

    rebuilt = "\n\n".join(chunk for chunk in kept_chunks if chunk).rstrip() + "\n"
    return rebuilt, removed


def _extract_existing_or_default_evidence_header(target_path: Path, example_path: Path) -> str:
    """Keep the existing header above EVIDENCE_ENTRIES_MARKER when rebuilding evidence_bank.md."""
    if target_path.exists():
        raw = target_path.read_text(encoding="utf-8")
        if EVIDENCE_ENTRIES_MARKER in raw:
            prefix = raw.split(EVIDENCE_ENTRIES_MARKER, 1)[0].rstrip()
            return f"{prefix}\n\n{EVIDENCE_ENTRIES_MARKER}\n"
        first_entry = _ENTRY_HEADING_RE.search(raw)
        if first_entry:
            prefix = raw[: first_entry.start()].rstrip()
            return f"{prefix}\n\n{EVIDENCE_ENTRIES_MARKER}\n"
    return _extract_evidence_header(example_path)


def save_confirmed_evidence_entry(
    project: str,
    fact: str,
    metrics: str = "",
    tags: list[str] | None = None,
    *,
    shared_dir: Path | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Append a timestamped, deduplicated entry to shared/evidence_bank.md (creating from example header if absent)."""
    clean_project = _collapse_ws(project)
    clean_fact = _collapse_ws(fact)
    clean_metrics = _collapse_ws(metrics)

    if not clean_project:
        raise ValueError("project must be a non-empty string.")
    if not clean_fact:
        raise ValueError("fact must be a non-empty string.")

    clean_tags = _clean_tags(tags)
    base_dir = shared_dir if shared_dir is not None else config_loader.SHARED_DIR
    target_path = base_dir / "evidence_bank.md"
    example_path = base_dir / "evidence_bank.example.md"

    created = False
    if target_path.exists():
        existing_text = target_path.read_text(encoding="utf-8")
        existing_entries = _parse_existing_evidence_entries(existing_text)
        proj_key = _norm_key(clean_project)
        fact_key = _norm_key(clean_fact)
        metrics_key = _norm_key(clean_metrics)

        for entry in existing_entries:
            if _norm_key(entry["project"]) == proj_key and _norm_key(entry["fact"]) == fact_key:
                existing_metrics_key = _norm_key(entry["metrics"])
                if not metrics_key or existing_metrics_key == metrics_key:
                    return {
                        "ok": True,
                        "saved": False,
                        "duplicate": True,
                        "created": False,
                        "path": str(target_path),
                        "message": "Matching evidence entry already exists in shared/evidence_bank.md.",
                    }
    else:
        target_path.parent.mkdir(parents=True, exist_ok=True)
        existing_text = _extract_evidence_header(example_path)
        created = True

    ts = (now or datetime.now()).strftime("%Y-%m-%d %H:%M")
    entry_md = _format_evidence_entry(ts, clean_project, clean_fact, clean_metrics, clean_tags)

    prefix = existing_text.rstrip()
    new_content = f"{prefix}\n\n{entry_md}\n" if prefix else f"{entry_md}\n"
    target_path.write_text(new_content, encoding="utf-8")

    return {
        "ok": True,
        "saved": True,
        "duplicate": False,
        "created": created,
        "path": str(target_path),
        "timestamp": ts,
        "entry": entry_md,
    }


def sync_candidate_profile_files(
    profile_md: str | None = None,
    evidence_entries: list[dict[str, Any]] | None = None,
    evidence_mode: str = "merge",
    cover_letter_voice_md: str | None = None,
    sync_extension: bool = True,
    *,
    shared_dir: Path | None = None,
    ext_manifest: Path | None = None,
    ext_shared_dir: Path | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Update single-source candidate files in shared/ and mirror extension-scoped files to extension/shared/."""
    mode = (evidence_mode or "merge").strip().lower()
    if mode not in {"merge", "replace"}:
        raise ValueError(f"evidence_mode must be 'merge' or 'replace' (got '{evidence_mode}').")

    if profile_md is not None and not profile_md.strip():
        raise ValueError("profile_md must be non-empty when provided.")
    if cover_letter_voice_md is not None and not cover_letter_voice_md.strip():
        raise ValueError("cover_letter_voice_md must be non-empty when provided.")
    if profile_md is None and evidence_entries is None and cover_letter_voice_md is None and not sync_extension:
        raise ValueError("Provide at least one of profile_md, evidence_entries, cover_letter_voice_md, or sync_extension=True.")

    normalized_entries: list[dict[str, Any]] = []
    if evidence_entries is not None:
        if mode == "replace" and len(evidence_entries) == 0:
            raise ValueError("evidence_entries must contain at least one entry when evidence_mode='replace'.")
        for idx, raw_item in enumerate(evidence_entries):
            if not isinstance(raw_item, dict):
                raise ValueError(f"evidence_entries[{idx}] must be an object with 'project' and 'fact'.")
            clean_project = _collapse_ws(str(raw_item.get("project") or ""))
            clean_fact = _collapse_ws(str(raw_item.get("fact") or ""))
            clean_metrics = _collapse_ws(str(raw_item.get("metrics") or ""))
            raw_tags = raw_item.get("tags")
            if raw_tags is not None and not isinstance(raw_tags, list):
                raise ValueError(f"evidence_entries[{idx}].tags must be a list of strings.")
            if not clean_project:
                raise ValueError(f"evidence_entries[{idx}].project must be a non-empty string.")
            if not clean_fact:
                raise ValueError(f"evidence_entries[{idx}].fact must be a non-empty string.")
            normalized_entries.append(
                {
                    "project": clean_project,
                    "fact": clean_fact,
                    "metrics": clean_metrics,
                    "tags": _clean_tags(raw_tags),
                }
            )

    base_dir = shared_dir if shared_dir is not None else config_loader.SHARED_DIR
    base_dir.mkdir(parents=True, exist_ok=True)

    updated_files: list[str] = []
    profile_updated = False
    voice_updated = False
    evidence_summary: dict[str, Any] | None = None

    if profile_md is not None:
        profile_path = base_dir / "profile.md"
        profile_path.write_text(profile_md.strip() + "\n", encoding="utf-8")
        profile_updated = True
        updated_files.append("shared/profile.md")

    if evidence_entries is not None:
        bank_path = base_dir / "evidence_bank.md"
        example_path = base_dir / "evidence_bank.example.md"
        ts = (now or datetime.now()).strftime("%Y-%m-%d %H:%M")

        examples_removed = 0
        if mode == "replace":
            base_text = _extract_existing_or_default_evidence_header(bank_path, example_path)
            existing_entries: list[dict[str, str]] = []
        else:
            if bank_path.exists():
                raw_existing = bank_path.read_text(encoding="utf-8")
                base_text, examples_removed = _strip_example_evidence_blocks(raw_existing)
            else:
                base_text = _extract_evidence_header(example_path)
            existing_entries = _parse_existing_evidence_entries(base_text)

        added = 0
        duplicates_skipped = 0
        new_blocks: list[str] = []
        seen_entries = list(existing_entries)

        for item in normalized_entries:
            proj_key = _norm_key(item["project"])
            fact_key = _norm_key(item["fact"])
            metrics_key = _norm_key(item["metrics"])

            is_dup = False
            for existing in seen_entries:
                if _norm_key(existing["project"]) == proj_key and _norm_key(existing["fact"]) == fact_key:
                    existing_metrics_key = _norm_key(existing["metrics"])
                    if not metrics_key or existing_metrics_key == metrics_key:
                        is_dup = True
                        break

            if is_dup:
                duplicates_skipped += 1
                continue

            new_blocks.append(
                _format_evidence_entry(
                    ts,
                    item["project"],
                    item["fact"],
                    item["metrics"],
                    item["tags"],
                )
            )
            seen_entries.append(
                {
                    "project": item["project"],
                    "fact": item["fact"],
                    "metrics": item["metrics"],
                }
            )
            added += 1

        if mode == "replace" or added > 0 or examples_removed > 0 or not bank_path.exists():
            prefix = base_text.rstrip()
            if new_blocks:
                joined = "\n\n".join(new_blocks)
                final_text = f"{prefix}\n\n{joined}\n" if prefix else f"{joined}\n"
            else:
                final_text = prefix + "\n" if prefix else ""
            bank_path.write_text(final_text, encoding="utf-8")
            updated_files.append("shared/evidence_bank.md")

        evidence_summary = {
            "mode": mode,
            "added": added,
            "duplicatesSkipped": duplicates_skipped,
            "examplesRemoved": examples_removed,
            "totalEntries": len(seen_entries),
            "path": str(bank_path),
        }

    if cover_letter_voice_md is not None:
        voice_path = base_dir / "cover_letter_voice.md"
        voice_path.write_text(cover_letter_voice_md.strip() + "\n", encoding="utf-8")
        voice_updated = True
        updated_files.append("shared/cover_letter_voice.md")

    synced_ext_files: list[str] = []
    if sync_extension:
        synced_ext_files = config_loader.sync_shared_to_extension(
            only_if_newer=False,
            shared_dir=base_dir,
            ext_manifest=ext_manifest,
            ext_shared_dir=ext_shared_dir,
        )

    result: dict[str, Any] = {
        "ok": True,
        "updatedFiles": updated_files,
        "profileUpdated": profile_updated,
        "evidenceSummary": evidence_summary,
        "coverLetterVoiceUpdated": voice_updated,
        "extensionSynced": bool(synced_ext_files),
        "extensionSyncedFiles": synced_ext_files,
    }
    if "profile.md" in synced_ext_files:
        result["reloadExtensionHint"] = (
            "Synced to extension/shared/. Reload the Chrome extension at chrome://extensions to apply immediately."
        )
    return result


def sanitize_filename_segment(value: str, *, fallback: str = "unknown", max_len: int = 40) -> str:
    """Sanitize company/role strings into safe cross-platform filename segments (preserving ASCII + CJK)."""
    cleaned = re.sub(r"[^A-Za-z0-9\u4e00-\u9fff-]+", "_", (value or "").strip())
    cleaned = re.sub(r"_+", "_", cleaned)
    cleaned = re.sub(r"-{2,}", "-", cleaned)
    cleaned = cleaned.strip("_-.")

    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip("_-.")

    if not cleaned:
        return fallback
    if cleaned.upper() in _WINDOWS_RESERVED_NAMES:
        return f"_{cleaned}"
    return cleaned


def save_tailoring_draft_file(
    company: str,
    role: str,
    cv_version: str,
    resume_edits_md: str,
    cover_letter_text: str,
    job_url: str = "",
    overwrite: bool = False,
    *,
    drafts_dir: Path | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Save a Markdown tailoring pack to drafts/<YYYYMMDD>_<company>_<role>.md without silent overwrite."""
    clean_company = (company or "").strip()
    clean_role = (role or "").strip()
    clean_cv_version = (cv_version or "").strip()
    clean_url = (job_url or "").strip()

    if not clean_company:
        raise ValueError("company must be a non-empty string.")
    if not clean_role:
        raise ValueError("role must be a non-empty string.")
    if not clean_cv_version:
        raise ValueError("cv_version must be a non-empty string.")

    out_dir = drafts_dir if drafts_dir is not None else config_loader.DRAFTS_DIR
    out_dir.mkdir(parents=True, exist_ok=True)

    current_dt = now or datetime.now()
    date_str = current_dt.strftime("%Y%m%d")
    generated_str = current_dt.strftime("%Y-%m-%d %H:%M")

    safe_company = sanitize_filename_segment(clean_company, fallback="company")
    safe_role = sanitize_filename_segment(clean_role, fallback="role")
    base_stem = f"{date_str}_{safe_company}_{safe_role}"

    target_path = out_dir / f"{base_stem}.md"
    overwritten = False

    if target_path.exists():
        if overwrite:
            overwritten = True
        else:
            version = 2
            while (out_dir / f"{base_stem}_v{version}.md").exists():
                version += 1
            target_path = out_dir / f"{base_stem}_v{version}.md"

    resume_section = (resume_edits_md or "").strip() or "_(No resume edits provided.)_"
    cover_section = (cover_letter_text or "").strip() or "_(No cover letter text provided.)_"

    content = (
        f"# Tailoring Pack: {clean_company} — {clean_role}\n\n"
        f"- **Generated:** {generated_str}\n"
        f"- **Company:** {clean_company}\n"
        f"- **Role:** {clean_role}\n"
        f"- **CV Version:** {clean_cv_version}\n"
        f"- **Job URL:** {clean_url or '(not provided)'}\n\n"
        f"## Targeted Resume Patch\n\n"
        f"{resume_section}\n\n"
        f"## Cover Letter (Ready to Paste)\n\n"
        f"{cover_section}\n"
    )
    target_path.write_text(content, encoding="utf-8")

    return {
        "ok": True,
        "path": str(target_path),
        "filename": target_path.name,
        "overwritten": overwritten,
        "cvVersion": clean_cv_version,
        "company": clean_company,
        "role": clean_role,
        "jobUrl": clean_url,
    }


def parse_job_url_or_104_id(query: str) -> tuple[bool, str]:
    """Return (is_url_or_104_id, canonical_candidate_url).

    Requires at least one digit for bare 104 job IDs so plain company names like 'Appier'
    are treated as text queries rather than 104 slugs.
    """
    raw = (query or "").strip()
    if not raw:
        return False, ""
    if re.match(r"^https?://", raw, re.IGNORECASE):
        return True, raw
    if re.fullmatch(r"[A-Za-z0-9]{4,12}", raw) and any(ch.isdigit() for ch in raw):
        return True, f"https://www.104.com.tw/job/{raw}"
    return False, ""


def build_104_apply_url(job_url_or_id: str) -> str | None:
    """Return a ready-to-click 104 apply-form URL when input is a 104 listing or bare 104 job ID."""
    raw = (job_url_or_id or "").strip()
    if not raw:
        return None

    if re.match(r"^https?://", raw, re.IGNORECASE):
        host = urlparse(raw).netloc.lower()
        if host != "104.com.tw" and not host.endswith(".104.com.tw"):
            return None
        job_id = extract_104_job_id(raw)
        return f"https://www.104.com.tw/job/{job_id}?apply-form" if job_id else None

    if re.fullmatch(r"[A-Za-z0-9]{4,12}", raw) and any(ch.isdigit() for ch in raw):
        return f"https://www.104.com.tw/job/{raw}?apply-form"

    return None


def _parse_numeric_score(value: Any) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return -100.0


def match_tracked_jobs(jobs: list[dict[str, Any]], query: str) -> list[dict[str, Any]]:
    """Rank tracked Sheet rows matching a URL or company/role query."""
    raw = (query or "").strip()
    if not raw or not jobs:
        return []

    is_url, candidate_url = parse_job_url_or_104_id(raw)
    norm_query_url = normalize_job_url(candidate_url) if is_url else ""

    norm_query = re.sub(r"[\-|/—–,]+", " ", raw.lower())
    norm_query = re.sub(r"\s+", " ", norm_query).strip()
    tokens = [tok for tok in norm_query.split(" ") if tok]

    scored: list[tuple[tuple[int, int, int, float], dict[str, Any]]] = []
    for job in jobs:
        company = str(job.get("company") or "").strip()
        role = str(job.get("role") or "").strip()
        link = str(job.get("link") or "").strip()
        norm_link = normalize_job_url(link)

        match_rank = 0
        if norm_query_url and norm_link and norm_query_url == norm_link:
            match_rank = 100
        else:
            comp_low = company.lower()
            role_low = role.lower()
            combined = f"{comp_low} {role_low}".strip()
            if norm_query == combined and combined:
                match_rank = 90
            elif norm_query == comp_low and comp_low:
                match_rank = 75
            elif norm_query == role_low and role_low:
                match_rank = 70
            elif norm_query and norm_query in combined:
                match_rank = 60
            elif tokens and all(tok in combined for tok in tokens):
                match_rank = 45

        if match_rank == 0:
            continue

        status_low = str(job.get("status") or "").strip().lower()
        is_active = 0 if status_low in _INACTIVE_STATUSES else 1
        tier_rank = _TIER_RANK.get(str(job.get("tier") or "").strip().lower(), 0)
        total_score = _parse_numeric_score(job.get("totalScore"))
        scored.append(((match_rank, is_active, tier_rank, total_score), job))

    scored.sort(key=lambda item: item[0], reverse=True)
    return [job for _, job in scored]


def extract_tracked_job_fields(record: dict[str, Any]) -> dict[str, Any]:
    """Project a full Sheet record into the compact tailoring bundle schema."""
    return {
        "rowIndex": record.get("rowIndex"),
        "company": str(record.get("company") or "").strip(),
        "role": str(record.get("role") or "").strip(),
        "status": str(record.get("status") or "").strip(),
        "tier": str(record.get("tier") or "").strip(),
        "totalScore": record.get("totalScore", ""),
        "mustHaveMatch": str(record.get("mustHaveMatch") or "").strip(),
        "niceToHaveMatch": str(record.get("niceToHaveMatch") or "").strip(),
        "redFlags": str(record.get("redFlags") or "").strip(),
        "cvAction": str(record.get("cvAction") or "").strip(),
        "cvVersion": str(record.get("cvVersion") or "").strip(),
        "coverLetter": str(record.get("coverLetter") or "").strip(),
        "jdSummary": str(record.get("jdSummary") or "").strip(),
        "notes": str(record.get("notes") or "").strip(),
        "companyHealth": str(record.get("companyHealth") or "").strip(),
        "link": str(record.get("link") or "").strip(),
    }
