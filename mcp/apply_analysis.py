"""104 Job Bank competitor intelligence ("apply analysis") solver, normalizer, and HTTP fetcher.

Attribution:
- Mathematical applicant-count reverse-engineering solver and multi-dimension normalizer
  ported from `104-job-hunter-mcp` (Copyright (c) 2026 Yu-Jun Wang, ISC License).
- Pure-Python httpx fetching pattern, headers, 403 session priming, and job_no resolution
  adapted from `104_MCP` (Copyright (c) 2026 104 MCP contributors, MIT License).
"""

from __future__ import annotations

import asyncio
import math
import re
import time
from typing import Any
from urllib.parse import parse_qs, urlparse

import httpx

from http_104 import BASE_104, fetch_104_json

APPLY_ANALYSIS_API = f"{BASE_104}/jb/104i/applyAnalysisToJob/all"

_MAX_SAFE_INT = (1 << 53) - 1
_MAX_INFERRED_APPLICANTS = 5000
_MAX_CANDIDATES = 5

_MAX_EDU_ITEMS = 3
_MAX_EXP_ITEMS = 4
_MAX_SKILL_ITEMS = 6
_MAX_CERT_ITEMS = 5
_MAX_MAJOR_ITEMS = 3
_MAX_LANG_ITEMS = 2
_ANALYSIS_MAX_TIMEOUT_SECONDS = 8.0


def _round_half_up(value: float) -> int:
    """Round non-negative numbers half-up to match JavaScript Math.round semantics."""
    return int(math.floor(value + 0.5))


def extract_104_job_id(job_url_or_id: str) -> str | None:
    """Extract a 104 job slug or numeric jobNo from a URL or bare identifier."""
    text = (job_url_or_id or "").strip()
    if not text:
        return None

    m = re.search(r"/(?:job|jobs/apply/analysis)/([0-9a-zA-Z]+)(?:[/?#]|$)", text)
    if m:
        return m.group(1)

    if re.fullmatch(r"[0-9a-zA-Z]{4,15}", text):
        return text

    return None


def slug_to_job_no(slug: str) -> int:
    """Convert a 104 base36 job slug (or 7-10 digit decimal jobNo / URL) to decimal job_no."""
    s = (slug or "").strip().lower()
    cleaned = re.sub(r"^.*/(?:job|analysis)/", "", s)
    cleaned = re.split(r"[?#]", cleaned, maxsplit=1)[0].rstrip("/")

    if not cleaned or not re.fullmatch(r"[0-9a-z]+", cleaned):
        raise ValueError(
            f"Invalid 104 job identifier '{slug}' (expected alphanumeric slug like '7bsyk' or decimal jobNo)"
        )

    # 104 internal decimal jobNo is typically 7-10 digits (e.g., 12308060, 15400848).
    if re.fullmatch(r"\d{7,10}", cleaned):
        return int(cleaned, 10)

    job_no = int(cleaned, 36)
    if job_no <= 0 or job_no > _MAX_SAFE_INT:
        raise ValueError(f"104 job identifier '{slug}' is outside the valid integer range")
    return job_no


def parse_apply_range(analysis_type: int | None) -> dict[str, Any]:
    """Map 104 header.analysisType code to human-readable range label and solver bounds."""
    if analysis_type == 1:
        return {"label": "0~5 人", "min": 0, "max": 5}
    if analysis_type == 2:
        return {"label": "6~10 人", "min": 6, "max": 10}
    if analysis_type == 3:
        return {"label": "11~30 人", "min": 11, "max": 30}
    if analysis_type == 4:
        return {"label": "30 人以上", "min": 31, "max": _MAX_INFERRED_APPLICANTS}
    label = f"未知區間(代碼: {analysis_type})" if analysis_type else "未知區間"
    return {"label": label, "min": 1, "max": _MAX_INFERRED_APPLICANTS}


def _fits_percent(percent: float, n: int) -> bool:
    """Check whether percent can equal round(100 * k / n, 2) for some integer 1 <= k <= n."""
    k = _round_half_up((percent * n) / 100.0)
    if k < 1 or k > n:
        return False
    return abs((k * 10000.0) / n - percent * 100.0) <= 0.5 + 1e-9


def infer_applicant_count(
    percents: list[float] | tuple[float, ...],
    bounds: tuple[int, int] | dict[str, int] | None = None,
    dimension_groups: list[list[float]] | tuple[tuple[float, ...], ...] | None = None,
) -> list[int]:
    """Reverse-engineer candidate applicant counts N satisfying all rounded percentages and sum(k_i) == N."""
    informative = [float(p) for p in percents if isinstance(p, (int, float)) and not math.isnan(p) and p > 0]
    if not informative:
        return []

    if isinstance(bounds, dict):
        lo = max(1, int(bounds.get("min", 1)))
        hi = min(_MAX_INFERRED_APPLICANTS, int(bounds.get("max", _MAX_INFERRED_APPLICANTS)))
    elif isinstance(bounds, (tuple, list)) and len(bounds) == 2:
        lo = max(1, int(bounds[0]))
        hi = min(_MAX_INFERRED_APPLICANTS, int(bounds[1]))
    else:
        lo = 1
        hi = _MAX_INFERRED_APPLICANTS

    if lo > hi:
        return []

    candidates: list[int] = []
    for n in range(lo, hi + 1):
        if len(candidates) >= _MAX_CANDIDATES:
            break
        if not all(_fits_percent(p, n) for p in informative):
            continue

        # Mutually exclusive dimension group constraint: when a group's percentages sum to ~100%
        # (e.g., edu, age, exp), the sum of rounded integer counts must strictly equal N.
        groups_valid = True
        if dimension_groups:
            for group in dimension_groups:
                if not group:
                    continue
                group_sum = sum(group)
                if abs(group_sum - 100.0) <= 5.0:
                    count_sum = sum(_round_half_up((p * n) / 100.0) for p in group)
                    if count_sum != n:
                        groups_valid = False
                        break

        if groups_valid:
            candidates.append(n)

    return candidates


def _parse_percent(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    text = str(value).strip().rstrip("%").strip()
    if not text:
        return None
    try:
        parsed = float(text)
    except ValueError:
        return None
    if math.isnan(parsed) or math.isinf(parsed) or parsed <= 0:
        return None
    return parsed


def _parse_positive_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def _iter_group_entries(group: Any) -> list[dict[str, Any]]:
    """Yield dict entries from a 104 dimension group (handles dict-keyed objects and PHP empty/indexed lists)."""
    if isinstance(group, dict):
        return [
            entry
            for key, entry in group.items()
            if key not in ("update_time", "total") and isinstance(entry, dict)
        ]
    if isinstance(group, list):
        return [entry for entry in group if isinstance(entry, dict)]
    return []


def _extract_items(group: Any, name_key: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for entry in _iter_group_entries(group):
        raw_name = entry.get(name_key)
        if not raw_name:
            continue
        pct = _parse_percent(entry.get("percent"))
        if pct is None:
            continue
        raw_count = _parse_positive_int(entry.get("count"))
        items.append({"name": str(raw_name).strip(), "percent": pct, "raw_count": raw_count})
    items.sort(key=lambda item: item["percent"], reverse=True)
    return items


def _extract_languages(group: Any) -> list[dict[str, Any]]:
    languages: list[dict[str, Any]] = []
    for lang in _iter_group_entries(group):
        raw_name = lang.get("langName")
        if not raw_name:
            continue
        lang_pct = _parse_percent(lang.get("percent")) or 0.0
        lang_raw_count = _parse_positive_int(lang.get("count"))

        levels: list[dict[str, Any]] = []
        for lvl in _iter_group_entries(lang.get("level")):
            lvl_name = lvl.get("levelName")
            if not lvl_name:
                continue
            lvl_pct = _parse_percent(lvl.get("percent"))
            if lvl_pct is None:
                continue
            levels.append(
                {
                    "name": str(lvl_name).strip(),
                    "percent": lvl_pct,
                    "raw_count": _parse_positive_int(lvl.get("count")),
                }
            )
        levels.sort(key=lambda item: item["percent"], reverse=True)

        effective_pct = lang_pct if lang_pct > 0 else sum(lvl["percent"] for lvl in levels if lvl["name"] != "不會")
        if effective_pct > 0:
            languages.append(
                {
                    "name": str(raw_name).strip(),
                    "percent": lang_pct if lang_pct > 0 else min(100.0, effective_pct),
                    "raw_count": lang_raw_count,
                    "levels": levels,
                }
            )

    languages.sort(key=lambda item: item["percent"], reverse=True)
    return languages


def _extract_exact_total(raw: dict[str, Any]) -> int | None:
    """Extract an exact positive applicant total if 104 returned unmasked counts."""
    top_total = _parse_positive_int(raw.get("total"))
    if top_total is not None:
        return top_total
    for dim_key in ("edu", "exp", "yearRange"):
        dim = raw.get(dim_key)
        if isinstance(dim, dict):
            dim_total = _parse_positive_int(dim.get("total"))
            if dim_total is not None:
                return dim_total
    return None


def _format_confidence(total_basis: str, candidates: list[int]) -> str | None:
    if total_basis == "exact":
        return "exact"
    if total_basis == "inferred":
        if len(candidates) == 1:
            return "high (inferred)"
        if len(candidates) <= 3:
            return "medium (inferred)"
        return "low (inferred)"
    return None


def _format_compact_item(item: dict[str, Any], total: int | None, total_basis: str) -> str:
    pct_int = _round_half_up(item["percent"])
    if total_basis == "exact" and item["raw_count"] is not None:
        count: int | None = item["raw_count"]
    elif total is not None:
        count = _round_half_up((item["percent"] * total) / 100.0)
    else:
        count = None

    if count is not None:
        return f"{item['name']} {pct_int}% ({count})"
    return f"{item['name']} {pct_int}%"


def _format_compact_language(lang: dict[str, Any]) -> str:
    name = lang["name"]
    levels = [lvl for lvl in lang.get("levels", []) if lvl["name"] != "不會"]
    mid_plus = min(100.0, sum(lvl["percent"] for lvl in levels if lvl["name"] in ("中等", "精通")))
    fluent = min(100.0, sum(lvl["percent"] for lvl in levels if lvl["name"] == "精通"))

    if mid_plus > 0:
        if fluent >= mid_plus - 1e-6:
            return f"{name} (精通 {_round_half_up(fluent)}%)"
        return f"{name} (中等+ {_round_half_up(mid_plus)}%)"

    if levels:
        top = levels[0]
        return f"{name} ({top['name']} {_round_half_up(top['percent'])}%)"

    return f"{name} ({_round_half_up(lang['percent'])}%)"


def _unwrap_payload(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    dim_keys = ("edu", "yearRange", "exp", "language", "major", "skill", "certificate")
    if isinstance(raw.get("data"), dict) and not any(k in raw for k in dim_keys):
        return raw["data"]
    return raw


def normalize_apply_analysis(
    raw: Any,
    *,
    job_id: str,
    job_no: int,
    range_code: int | None = None,
) -> dict[str, Any]:
    """Normalize raw 104 applyAnalysisToJob/all JSON into a compact LLM-friendly dict (~15-25 lines)."""
    payload = _unwrap_payload(raw)
    apply_range = parse_apply_range(range_code)

    edu_items = _extract_items(payload.get("edu"), "eduName")
    age_items = _extract_items(payload.get("yearRange"), "yearRangeName")
    exp_items = _extract_items(payload.get("exp"), "expName")
    major_items = _extract_items(payload.get("major"), "majorName")
    skill_items = _extract_items(payload.get("skill"), "skillName")
    cert_items = _extract_items(payload.get("certificate"), "certName")
    lang_items = _extract_languages(payload.get("language"))

    # Use all 3 mutually-exclusive demographic dimensions (including age) for accurate count inference,
    # even though `age` is omitted from the compact output payload.
    all_percents: list[float] = [
        *(item["percent"] for item in edu_items),
        *(item["percent"] for item in age_items),
        *(item["percent"] for item in exp_items),
    ]
    dimension_groups: list[list[float]] = [
        [item["percent"] for item in edu_items],
        [item["percent"] for item in age_items],
        [item["percent"] for item in exp_items],
    ]

    exact_total = _extract_exact_total(payload)
    total: int | None = None
    total_basis = "unknown"
    candidates: list[int] = []

    if exact_total is not None:
        total = exact_total
        total_basis = "exact"
        candidates = [exact_total]
    elif all_percents:
        candidates = infer_applicant_count(
            all_percents,
            bounds=(apply_range["min"], apply_range["max"]),
            dimension_groups=dimension_groups,
        )
        if candidates:
            total = candidates[0]
            total_basis = "inferred"

    confidence = _format_confidence(total_basis, candidates)

    edu_out = [_format_compact_item(item, total, total_basis) for item in edu_items[:_MAX_EDU_ITEMS]]
    exp_out = [_format_compact_item(item, total, total_basis) for item in exp_items[:_MAX_EXP_ITEMS]]
    skills_out = [_format_compact_item(item, total, total_basis) for item in skill_items[:_MAX_SKILL_ITEMS]]
    certs_out = [_format_compact_item(item, total, total_basis) for item in cert_items[:_MAX_CERT_ITEMS]]
    major_out = [_format_compact_item(item, total, total_basis) for item in major_items[:_MAX_MAJOR_ITEMS]]
    lang_out = [_format_compact_language(lang) for lang in lang_items[:_MAX_LANG_ITEMS]]

    has_data = bool(
        (total is not None and total > 0)
        or edu_out
        or exp_out
        or skills_out
        or certs_out
        or major_out
        or lang_out
    )

    if not has_data:
        out: dict[str, Any] = {
            "available": False,
            "reason": "No applicant breakdown data available",
        }
        if range_code is not None:
            out["applicant_range"] = apply_range["label"]
        return out

    result: dict[str, Any] = {}
    if range_code is not None or total is None:
        result["applicant_range"] = apply_range["label"]
    if total is not None:
        result["estimated_applicants"] = total
    if confidence is not None:
        result["confidence"] = confidence

    if edu_out:
        result["edu"] = edu_out
    if exp_out:
        result["exp"] = exp_out
    if skills_out:
        result["skills"] = skills_out
    if certs_out:
        result["certs"] = certs_out
    if major_out:
        result["major"] = major_out
    if lang_out:
        result["language"] = lang_out

    return result


def extract_104_metadata_from_content_payload(data: dict[str, Any] | None) -> tuple[str | None, int | None]:
    """Extract (numeric_job_no, analysis_type) if present in a 104 /job/ajax/content/ data object."""
    if not isinstance(data, dict):
        return None, None

    header = data.get("header") if isinstance(data.get("header"), dict) else {}
    job_detail = data.get("jobDetail") if isinstance(data.get("jobDetail"), dict) else {}

    range_code = _parse_positive_int(header.get("analysisType"))

    numeric_job_no: str | None = None
    for candidate in (data.get("jobNo"), header.get("jobNo"), job_detail.get("jobNo")):
        if candidate is not None and not isinstance(candidate, bool):
            text = str(candidate).strip()
            if re.fullmatch(r"\d{5,12}", text):
                numeric_job_no = text
                break

    if numeric_job_no is None:
        report_url = data.get("reportUrl")
        if isinstance(report_url, str) and report_url:
            qs = parse_qs(urlparse(report_url).query)
            for key in ("job_no", "jobNo"):
                vals = qs.get(key)
                if vals and re.fullmatch(r"\d{5,12}", vals[0].strip()):
                    numeric_job_no = vals[0].strip()
                    break

    return numeric_job_no, range_code


def _unavailable(
    reason: str,
    *,
    range_code: int | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {"available": False, "reason": reason}
    if range_code is not None:
        out["applicant_range"] = parse_apply_range(range_code)["label"]
    return out


async def fetch_104_apply_analysis(
    client: httpx.AsyncClient | None,
    job_url_or_id: str,
    numeric_job_no: str | None = None,
    *,
    range_code: int | None = None,
    fetch_job_header: bool = True,
    timeout: float = _ANALYSIS_MAX_TIMEOUT_SECONDS,
) -> dict[str, Any] | None:
    """Fetch and normalize 104 apply analysis over the shared HTTP session (strictly capped at <=8s)."""
    slug = extract_104_job_id(job_url_or_id)
    resolved_job_no: int | None = None

    try:
        if numeric_job_no is not None and str(numeric_job_no).strip():
            raw_no = str(numeric_job_no).strip()
            resolved_job_no = int(raw_no, 10) if raw_no.isdigit() else slug_to_job_no(raw_no)
        elif slug:
            resolved_job_no = slug_to_job_no(slug)
        else:
            return _unavailable("Invalid 104 job URL or ID")
    except ValueError as exc:
        return _unavailable(str(exc), range_code=range_code)

    effective_job_id = slug or str(resolved_job_no)
    effective_range_code = range_code
    total_budget = min(max(1.0, float(timeout)), _ANALYSIS_MAX_TIMEOUT_SECONDS)
    deadline = time.monotonic() + total_budget

    # Standalone best-effort header lookup to obtain official applyRange bounds (e.g., 6~10 人).
    if effective_range_code is None and fetch_job_header and slug and not re.fullmatch(r"\d{7,10}", slug):
        try:
            header_budget = min(3.0, max(1.0, deadline - time.monotonic() - 2.0))
            detail_res = await fetch_104_json(
                f"{BASE_104}/job/ajax/content/{slug}",
                referer=f"{BASE_104}/job/{slug}",
                client=client,
                timeout=header_budget,
                max_retries=0,
                total_timeout=header_budget,
            )
            if detail_res.ok and isinstance(detail_res.data, dict):
                detail_data = detail_res.data.get("data")
                _, fetched_range = extract_104_metadata_from_content_payload(detail_data)
                if fetched_range is not None:
                    effective_range_code = fetched_range
        except Exception:
            pass

    remaining = deadline - time.monotonic()
    if remaining <= 0.5:
        return _unavailable("Request timed out", range_code=effective_range_code)

    referer_id = slug or str(resolved_job_no)
    referer = f"{BASE_104}/jobs/apply/analysis/{referer_id}?channel=104rpt"

    try:
        res = await asyncio.wait_for(
            fetch_104_json(
                APPLY_ANALYSIS_API,
                referer=referer,
                params={"job_no": str(resolved_job_no)},
                client=client,
                timeout=min(6.0, remaining),
                max_retries=1,
                total_timeout=remaining,
            ),
            timeout=remaining + 0.25,
        )
    except asyncio.TimeoutError:
        return _unavailable("Request timed out", range_code=effective_range_code)
    except Exception as exc:
        return _unavailable(f"Unexpected error: {type(exc).__name__}", range_code=effective_range_code)

    if not res.ok:
        return _unavailable(
            res.error or f"HTTP {res.status_code or 'error'}",
            range_code=effective_range_code,
        )

    try:
        return normalize_apply_analysis(
            res.data,
            job_id=effective_job_id,
            job_no=resolved_job_no,
            range_code=effective_range_code,
        )
    except Exception as exc:
        return _unavailable(
            f"Failed to normalize apply analysis: {type(exc).__name__}",
            range_code=effective_range_code,
        )
