"""Load single-source configuration, candidate profile, and scoring rubric from shared/.

When extension/ is present in the same repo, automatically mirrors newer shared/ files
into extension/shared/ (gitignored) so the Chrome extension never drifts out of date.
"""

from __future__ import annotations

import json
import os
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
SHARED_DIR = ROOT_DIR / "shared"
DRAFTS_DIR = ROOT_DIR / "drafts"
EXT_MANIFEST = ROOT_DIR / "extension" / "manifest.json"
EXT_SHARED_DIR = ROOT_DIR / "extension" / "shared"
EXTENSION_SYNC_FILES = ("config.json", "profile.md", "rubric.md")


@dataclass(frozen=True)
class TrackerConfig:
    apps_script_url: str
    secret_token: str
    gemini_api_key: str = ""


def _mirror_to_extension_if_present(filename: str) -> None:
    """Silently mirror shared/<filename> -> extension/shared/<filename> if newer."""
    try:
        if not EXT_MANIFEST.exists():
            return
        src = SHARED_DIR / filename
        if not src.exists():
            return
        dst = EXT_SHARED_DIR / filename
        if dst.exists() and dst.stat().st_mtime >= src.stat().st_mtime:
            return
        EXT_SHARED_DIR.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
    except OSError:
        pass


def sync_shared_to_extension(
    *,
    only_if_newer: bool = False,
    shared_dir: Path | None = None,
    ext_manifest: Path | None = None,
    ext_shared_dir: Path | None = None,
) -> list[str]:
    """Mirror shared/{config.json, profile.md, rubric.md} into extension/shared/ when extension/ exists."""
    manifest_path = ext_manifest if ext_manifest is not None else EXT_MANIFEST
    if not manifest_path.exists():
        return []

    src_dir = shared_dir if shared_dir is not None else SHARED_DIR
    dst_dir = ext_shared_dir if ext_shared_dir is not None else EXT_SHARED_DIR
    dst_dir.mkdir(parents=True, exist_ok=True)

    synced: list[str] = []
    for filename in EXTENSION_SYNC_FILES:
        src = src_dir / filename
        dst = dst_dir / filename
        if not src.exists():
            continue
        if only_if_newer and dst.exists() and dst.stat().st_mtime >= src.stat().st_mtime:
            continue
        shutil.copy2(src, dst)
        synced.append(filename)
    return synced


def load_config() -> TrackerConfig:
    """Load Apps Script URL & token from env vars or shared/config.json."""
    data: dict[str, str] = {}

    cfg_path = SHARED_DIR / "config.json"
    if cfg_path.exists():
        _mirror_to_extension_if_present("config.json")
        data = json.loads(cfg_path.read_text(encoding="utf-8"))

    apps_script_url = os.environ.get("APPS_SCRIPT_URL") or data.get("APPS_SCRIPT_URL", "")
    secret_token = os.environ.get("SECRET_TOKEN") or data.get("SECRET_TOKEN", "")
    gemini_api_key = os.environ.get("GEMINI_API_KEY") or data.get("GEMINI_API_KEY", "")

    if not apps_script_url or "YOUR_SCRIPT_ID" in apps_script_url:
        raise RuntimeError(
            "APPS_SCRIPT_URL is not configured. Set it in shared/config.json (or APPS_SCRIPT_URL env var)."
        )
    if not secret_token or "CHANGE_ME" in secret_token:
        raise RuntimeError(
            "SECRET_TOKEN is not configured. Set it in shared/config.json (or SECRET_TOKEN env var)."
        )

    return TrackerConfig(
        apps_script_url=apps_script_url.strip(),
        secret_token=secret_token.strip(),
        gemini_api_key=gemini_api_key.strip(),
    )


def load_candidate_profile() -> str:
    """Load candidate profile from shared/profile.md (fallback: shared/profile.example.md)."""
    profile_env = os.environ.get("JOB_TRACKER_PROFILE_PATH")
    if profile_env and Path(profile_env).exists():
        return Path(profile_env).read_text(encoding="utf-8").strip()

    profile_path = SHARED_DIR / "profile.md"
    if profile_path.exists():
        _mirror_to_extension_if_present("profile.md")
        return profile_path.read_text(encoding="utf-8").strip()

    example = SHARED_DIR / "profile.example.md"
    if example.exists():
        return (
            "[WARNING: Using shared/profile.example.md — create shared/profile.md with your real profile]\n\n"
            + example.read_text(encoding="utf-8").strip()
        )
    return "Candidate profile not found. Create shared/profile.md."


def load_scoring_rubric() -> str:
    """Load scoring rubric from shared/rubric.md (fallback: shared/rubric.example.md)."""
    rubric_path = SHARED_DIR / "rubric.md"
    if rubric_path.exists():
        _mirror_to_extension_if_present("rubric.md")
        return rubric_path.read_text(encoding="utf-8").strip()

    example = SHARED_DIR / "rubric.example.md"
    if example.exists():
        return (
            "[WARNING: Using shared/rubric.example.md — create shared/rubric.md with your customized rubric]\n\n"
            + example.read_text(encoding="utf-8").strip()
        )
    return "Scoring rubric file shared/rubric.md not found."


def load_search_config() -> dict[str, object]:
    """Load reusable job search presets from shared/search.json (fallback: shared/search.example.json)."""
    env_path = os.environ.get("JOB_TRACKER_SEARCH_CONFIG_PATH")
    if env_path and Path(env_path).exists():
        return json.loads(Path(env_path).read_text(encoding="utf-8"))

    search_path = SHARED_DIR / "search.json"
    if search_path.exists():
        return json.loads(search_path.read_text(encoding="utf-8"))

    example = SHARED_DIR / "search.example.json"
    if example.exists():
        data = json.loads(example.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            data["_warning"] = (
                "Using shared/search.example.json — copy to shared/search.json to customize presets and watchlists."
            )
        return data

    return {
        "default_preset": "default",
        "exclude_title_keywords": [],
        "exclude_companies": [],
        "presets": {},
    }


def _load_markdown_with_status(
    local_filename: str,
    example_filename: str,
    *,
    env_var: str = "",
    mirror_to_extension: bool = False,
    example_hint: str = "",
    missing_hint: str = "",
) -> tuple[str, bool]:
    """Load a local Markdown file from shared/, falling back cleanly to its tracked example."""
    if env_var:
        env_path = os.environ.get(env_var)
        if env_path and Path(env_path).exists():
            return Path(env_path).read_text(encoding="utf-8").strip(), True

    local_path = SHARED_DIR / local_filename
    if local_path.exists():
        if mirror_to_extension:
            _mirror_to_extension_if_present(local_filename)
        return local_path.read_text(encoding="utf-8").strip(), True

    example_path = SHARED_DIR / example_filename
    if example_path.exists():
        hint = example_hint or (
            f"[WARNING: Using shared/{example_filename} — create shared/{local_filename} with your own content]"
        )
        return f"{hint}\n\n{example_path.read_text(encoding='utf-8').strip()}", False

    return missing_hint or f"File shared/{local_filename} not found.", False


def load_cover_letter_voice() -> str:
    """Load cover letter voice samples & anti-cliché guide from shared/cover_letter_voice.md."""
    text, _ = _load_markdown_with_status(
        "cover_letter_voice.md",
        "cover_letter_voice.example.md",
        env_var="JOB_TRACKER_COVER_LETTER_VOICE_PATH",
        mirror_to_extension=False,
        example_hint=(
            "[WARNING: Using shared/cover_letter_voice.example.md — create shared/cover_letter_voice.md "
            "with 1–2 real cover letter samples so drafts match your natural phrasing]"
        ),
        missing_hint=(
            "Cover letter voice guide not found. Create shared/cover_letter_voice.md "
            "(copy from shared/cover_letter_voice.example.md)."
        ),
    )
    return text


def load_evidence_bank() -> str:
    """Load confirmed project evidence bank from shared/evidence_bank.md."""
    text, _ = _load_markdown_with_status(
        "evidence_bank.md",
        "evidence_bank.example.md",
        env_var="JOB_TRACKER_EVIDENCE_BANK_PATH",
        mirror_to_extension=False,
        example_hint=(
            "[WARNING: Using shared/evidence_bank.example.md — create shared/evidence_bank.md "
            "or call save_confirmed_evidence to persist confirmed project facts]"
        ),
        missing_hint=(
            "Evidence bank not found. Create shared/evidence_bank.md or call save_confirmed_evidence "
            "during an evidence interview."
        ),
    )
    return text


def load_tailoring_candidate_context() -> dict[str, Any]:
    """Load profile, evidence bank, and cover letter voice with explicit missing-local-file flags."""
    profile_text, profile_local = _load_markdown_with_status(
        "profile.md",
        "profile.example.md",
        env_var="JOB_TRACKER_PROFILE_PATH",
        mirror_to_extension=True,
        example_hint=(
            "[WARNING: Using shared/profile.example.md — create shared/profile.md with your real profile]"
        ),
        missing_hint="Candidate profile not found. Create shared/profile.md.",
    )
    evidence_text, evidence_local = _load_markdown_with_status(
        "evidence_bank.md",
        "evidence_bank.example.md",
        env_var="JOB_TRACKER_EVIDENCE_BANK_PATH",
        mirror_to_extension=False,
        example_hint=(
            "[WARNING: Using shared/evidence_bank.example.md — create shared/evidence_bank.md "
            "or call save_confirmed_evidence to persist confirmed project facts]"
        ),
        missing_hint=(
            "Evidence bank not found. Create shared/evidence_bank.md or call save_confirmed_evidence "
            "during an evidence interview."
        ),
    )
    voice_text, voice_local = _load_markdown_with_status(
        "cover_letter_voice.md",
        "cover_letter_voice.example.md",
        env_var="JOB_TRACKER_COVER_LETTER_VOICE_PATH",
        mirror_to_extension=False,
        example_hint=(
            "[WARNING: Using shared/cover_letter_voice.example.md — create shared/cover_letter_voice.md "
            "with 1–2 real cover letter samples so drafts match your natural phrasing]"
        ),
        missing_hint=(
            "Cover letter voice guide not found. Create shared/cover_letter_voice.md "
            "(copy from shared/cover_letter_voice.example.md)."
        ),
    )

    missing_local_files: list[str] = []
    if not profile_local:
        missing_local_files.append("shared/profile.md")
    if not evidence_local:
        missing_local_files.append("shared/evidence_bank.md")
    if not voice_local:
        missing_local_files.append("shared/cover_letter_voice.md")

    return {
        "profile": profile_text,
        "evidenceBank": evidence_text,
        "coverLetterVoice": voice_text,
        "localFiles": {
            "profile": profile_local,
            "evidenceBank": evidence_local,
            "coverLetterVoice": voice_local,
        },
        "missingLocalFiles": missing_local_files,
    }
