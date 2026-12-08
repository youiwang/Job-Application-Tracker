#!/usr/bin/env python3
"""Mirror shared/ files into extension/shared/ (gitignored) for Chrome MV3.

Chrome unpacked extensions can only load files inside extension/.
Edit ONLY the files in shared/; run this script (or let MCP auto-sync on load)
to refresh extension/shared/.
"""

from __future__ import annotations

import shutil
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
SHARED_DIR = ROOT_DIR / "shared"
EXT_SHARED_DIR = ROOT_DIR / "extension" / "shared"

SYNC_FILES = ("config.json", "profile.md", "rubric.md")


def sync_to_extension(only_if_newer: bool = False) -> list[str]:
    if not (ROOT_DIR / "extension" / "manifest.json").exists():
        return []

    EXT_SHARED_DIR.mkdir(parents=True, exist_ok=True)
    updated: list[str] = []

    for filename in SYNC_FILES:
        src = SHARED_DIR / filename
        dst = EXT_SHARED_DIR / filename
        if not src.exists():
            continue
        if only_if_newer and dst.exists() and dst.stat().st_mtime >= src.stat().st_mtime:
            continue
        shutil.copy2(src, dst)
        updated.append(filename)

    return updated


if __name__ == "__main__":
    copied = sync_to_extension(only_if_newer=False)
    if copied:
        print("Synced shared/ -> extension/shared/:", ", ".join(copied))
    else:
        print("No files synced (ensure shared/config.json and shared/profile.md exist).")
