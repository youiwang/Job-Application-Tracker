"""Async HTTP client for the Job Application Tracker Google Apps Script API."""

from __future__ import annotations

import html
import json
import re
from typing import Any

import httpx

from config_loader import TrackerConfig


def _extract_html_error_text(raw_html: str) -> str:
    if not raw_html:
        return ""
    body_match = re.search(r"<body[^>]*>([\s\S]*?)</body>", raw_html, re.IGNORECASE)
    title_match = re.search(r"<title[^>]*>([\s\S]*?)</title>", raw_html, re.IGNORECASE)
    raw = body_match.group(1) if body_match else raw_html
    cleaned = re.sub(r"<script[\s\S]*?</script>", " ", raw, flags=re.IGNORECASE)
    cleaned = re.sub(r"<style[\s\S]*?</style>", " ", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"<[^>]+>", " ", cleaned)
    cleaned = html.unescape(cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if cleaned:
        return cleaned[:300]
    if title_match:
        return html.unescape(title_match.group(1)).strip()[:150]
    return raw_html[:150]


def _parse_gas_response(res: httpx.Response) -> dict[str, Any]:
    text = res.text
    try:
        data = json.loads(text)
        if not isinstance(data, dict):
            raise RuntimeError(f"Unexpected non-object Apps Script JSON response: {type(data).__name__}")
        return data
    except json.JSONDecodeError as exc:
        detail = _extract_html_error_text(text)
        raise RuntimeError(f"Apps Script error (HTTP {res.status_code}): {detail}") from exc


class AppsScriptClient:
    def __init__(self, config: TrackerConfig, timeout: float = 60.0) -> None:
        self._config = config
        self._timeout = timeout

    async def list_jobs(
        self,
        include_details: bool = False,
        sheet_name: str = "",
    ) -> dict[str, Any]:
        params = {
            "token": self._config.secret_token,
            "action": "list",
        }
        if include_details:
            params["includeDetails"] = "1"
        if sheet_name and sheet_name.strip():
            params["sheetName"] = sheet_name.strip()

        async with httpx.AsyncClient(follow_redirects=True, timeout=self._timeout) as client:
            res = await client.get(self._config.apps_script_url, params=params)
        return _parse_gas_response(res)

    async def lookup_job(
        self,
        url: str = "",
        company: str = "",
        role: str = "",
        sheet_name: str = "",
    ) -> dict[str, Any]:
        params = {
            "token": self._config.secret_token,
            "url": url or "",
            "company": company or "",
            "role": role or "",
        }
        if sheet_name and sheet_name.strip():
            params["sheetName"] = sheet_name.strip()
        async with httpx.AsyncClient(follow_redirects=True, timeout=self._timeout) as client:
            res = await client.get(self._config.apps_script_url, params=params)
        return _parse_gas_response(res)

    async def save_job(
        self,
        record: dict[str, Any],
        sheet_name: str = "",
    ) -> dict[str, Any]:
        # Omit None fields (e.g. optional coverLetter / cvVersion) so Apps Script preserves existing cells.
        clean_record = {k: v for k, v in record.items() if v is not None}
        payload: dict[str, Any] = {
            "token": self._config.secret_token,
            "record": clean_record,
        }
        if sheet_name and sheet_name.strip():
            payload["sheetName"] = sheet_name.strip()
        async with httpx.AsyncClient(follow_redirects=True, timeout=self._timeout) as client:
            res = await client.post(
                self._config.apps_script_url,
                content=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "text/plain;charset=utf-8"},
            )
        return _parse_gas_response(res)

    async def batch_upsert_jobs(
        self,
        records: list[dict[str, Any]],
        sheet_name: str = "",
    ) -> dict[str, Any]:
        # Strip None values per record so optional columns like cvVersion and coverLetter (AH) are preserved when omitted.
        clean_records = [{k: v for k, v in rec.items() if v is not None} for rec in records]
        payload: dict[str, Any] = {
            "token": self._config.secret_token,
            "action": "batchUpsert",
            "records": clean_records,
        }
        if sheet_name and sheet_name.strip():
            payload["sheetName"] = sheet_name.strip()
        async with httpx.AsyncClient(follow_redirects=True, timeout=120.0) as client:
            res = await client.post(
                self._config.apps_script_url,
                content=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "text/plain;charset=utf-8"},
            )
        return _parse_gas_response(res)

    async def batch_update_status(
        self,
        updates: list[dict[str, Any]],
        sheet_name: str = "",
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "token": self._config.secret_token,
            "action": "batchStatus",
            "updates": updates,
        }
        if sheet_name and sheet_name.strip():
            payload["sheetName"] = sheet_name.strip()
        async with httpx.AsyncClient(follow_redirects=True, timeout=90.0) as client:
            res = await client.post(
                self._config.apps_script_url,
                content=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "text/plain;charset=utf-8"},
            )
        return _parse_gas_response(res)

    async def mark_applied(
        self,
        *,
        link: str = "",
        company: str = "",
        role: str = "",
        status: str = "Applied",
        applied_date: str = "",
        cv_version: str = "",
        cover_letter: str = "",
        row_index: int | None = None,
        last_synced: str = "",
        sheet_name: str = "",
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "token": self._config.secret_token,
            "action": "markApplied",
            "link": (link or "").strip(),
            "company": (company or "").strip(),
            "role": (role or "").strip(),
            "status": (status or "Applied").strip(),
            "appliedDate": (applied_date or "").strip(),
            "cvVersion": (cv_version or "").strip(),
        }
        if cover_letter and cover_letter.strip():
            payload["coverLetter"] = cover_letter.strip()
        if row_index is not None:
            payload["rowIndex"] = int(row_index)
        if last_synced and last_synced.strip():
            payload["lastSynced"] = last_synced.strip()
        if sheet_name and sheet_name.strip():
            payload["sheetName"] = sheet_name.strip()

        async with httpx.AsyncClient(follow_redirects=True, timeout=self._timeout) as client:
            res = await client.post(
                self._config.apps_script_url,
                content=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "text/plain;charset=utf-8"},
            )
        return _parse_gas_response(res)
