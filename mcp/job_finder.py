"""Multi-source job discovery engine (104, Greenhouse, Workday, Google Careers, Yourator, Cake).

Searches configured job boards concurrently, normalizes results to a common schema,
filters out excluded titles/companies, and deduplicates across keywords, sources,
and already-tracked Google Sheet rows.
"""

from __future__ import annotations

import asyncio
import html
import json
import random
import re
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any
from urllib.parse import quote, urlencode, urljoin

import httpx
from bs4 import BeautifulSoup

from browser_manager import BrowserManager, get_active_browser_manager
from http_104 import fetch_104_json
from job_fetcher import (
    USER_AGENT,
    _infer_work_mode,
    _normalize_104_appear_date,
    extract_104_recruiter_activity,
    normalize_job_url,
    strip_html_and_compact,
)

SUPPORTED_SOURCES = (
    "104",
    "greenhouse",
    "workday",
    "google_careers",
    "yourator",
    "cake",
)

SEARCH_104_DELAY_RANGE: tuple[float, float] = (0.8, 1.5)

WORKDAY_REQUEST_DELAY_RANGE: tuple[float, float] = (1.0, 1.8)
WORKDAY_MAX_RETRIES = 3
WORKDAY_BACKOFF_BASE_SECONDS = 1.5
WORKDAY_BACKOFF_MAX_SECONDS = 12.0
WORKDAY_RETRY_AFTER_MAX_SECONDS = 15.0
WORKDAY_RETRYABLE_STATUS_CODES = {429, 500, 502, 503, 504}

SOURCE_ALIASES = {
    "104": "104",
    "104.com.tw": "104",
    "greenhouse": "greenhouse",
    "appier": "greenhouse",
    "workday": "workday",
    "trendmicro": "workday",
    "trend": "workday",
    "google": "google_careers",
    "google_careers": "google_careers",
    "google-careers": "google_careers",
    "yourator": "yourator",
    "cake": "cake",
    "cakeresume": "cake",
    "cake.me": "cake",
}

AREA_104_MAP = {
    "taipei": "6001001000,6001002000",
    "台北": "6001001000,6001002000",
    "臺北": "6001001000,6001002000",
    "new taipei": "6001002000",
    "新北": "6001002000",
    "taoyuan": "6001005000",
    "桃園": "6001005000",
    "hsinchu": "6001006000",
    "新竹": "6001006000",
    "taichung": "6001008000",
    "台中": "6001008000",
    "臺中": "6001008000",
    "tainan": "6001014000",
    "台南": "6001014000",
    "臺南": "6001014000",
    "kaohsiung": "6001016000",
    "高雄": "6001016000",
    "taiwan": "6001000000",
    "台灣": "6001000000",
    "臺灣": "6001000000",
}

_OTHER_TW_CITIES = ("hsinchu", "新竹", "taichung", "台中", "臺中", "tainan", "台南", "臺南", "kaohsiung", "高雄")
_TAIPEI_TOKENS = ("taipei", "台北", "臺北", "new taipei", "新北")
_TAIWAN_TOKENS = (
    "taiwan",
    "台灣",
    "臺灣",
    "taipei",
    "台北",
    "臺北",
    "new taipei",
    "新北",
    "taoyuan",
    "桃園",
    "hsinchu",
    "新竹",
    "taichung",
    "台中",
    "臺中",
    "tainan",
    "台南",
    "臺南",
    "kaohsiung",
    "高雄",
)


def normalize_source_key(name: str) -> str:
    key = (name or "").strip().lower()
    if key in SOURCE_ALIASES:
        return SOURCE_ALIASES[key]
    raise ValueError(f"Unsupported job source '{name}'. Supported sources: {', '.join(SUPPORTED_SOURCES)}")


def _norm_company_role(company: str, role: str) -> tuple[str, str]:
    c = re.sub(r"\s+", " ", (company or "").strip().lower())
    r = re.sub(r"\s+", " ", (role or "").strip().lower())
    return (c, r)


def _resolve_104_isnew(updated_within_days: int | None) -> str:
    """Map an integer day window to 104's `isnew` query filter ('0', '3', '7', '14', '30')."""
    if updated_within_days is None:
        return ""
    days = int(updated_within_days)
    if days <= 0:
        return ""
    if days <= 1:
        return "0"
    if days <= 3:
        return "3"
    if days <= 7:
        return "7"
    if days <= 14:
        return "14"
    if days <= 30:
        return "30"
    return ""


def _recruiter_activity_rank(item: dict[str, Any]) -> tuple[int, float]:
    """Return a sort key where lower is more active: (tier, recency_hours).

    Tier 0: concrete recent HR interaction (resume review / candidate reply), ordered by recencyHours.
    Tier 1: active hiring behavior badge ('徵才行為活躍') without explicit interaction timestamp.
    Tier 2: no recruiter activity signal.
    """
    act = item.get("recruiterActivity")
    if not isinstance(act, dict):
        return (2, 99999.0)
    has_direct = bool(act.get("lastProcessedResume") or act.get("lastCandidateContact"))
    if has_direct:
        hours = act.get("recencyHours")
        return (0, float(hours) if isinstance(hours, (int, float)) else 9999.0)
    if act.get("activeHiringBehavior") or act.get("hasRecentActivity"):
        return (1, 99999.0)
    return (2, 99999.0)


def _date_desc_key(posted_date: str) -> str:
    """Invert a YYYY-MM-DD date string for ascending-key descending-date sorting."""
    s = (posted_date or "").strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return "".join(str(9 - int(ch)) if ch.isdigit() else ch for ch in s)
    return "9999-99-99"


def _sort_104_items(
    items: list[dict[str, Any]],
    *,
    sort_by: str,
    prioritize_active_recruiters: bool,
) -> list[dict[str, Any]]:
    if not items:
        return items
    mode = (sort_by or "date").strip().lower()
    if mode == "activity":
        return sorted(
            items,
            key=lambda it: (
                _recruiter_activity_rank(it),
                _date_desc_key(str(it.get("postedDate") or "")),
            ),
        )
    if mode == "date" and prioritize_active_recruiters:
        return sorted(
            items,
            key=lambda it: (
                _date_desc_key(str(it.get("postedDate") or "")),
                _recruiter_activity_rank(it),
            ),
        )
    return items


def _is_within_updated_days(posted_date: str, updated_within_days: int | None) -> bool:
    """Filter out items with an explicit YYYY-MM-DD date older than `updated_within_days`.

    Items without an ISO date (e.g. Google Careers or relative Workday labels) are kept.
    """
    if updated_within_days is None or int(updated_within_days) <= 0:
        return True
    s = (posted_date or "").strip()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        return True
    try:
        item_dt = datetime.strptime(s, "%Y-%m-%d").date()
    except ValueError:
        return True
    cutoff = datetime.now().date() - timedelta(days=int(updated_within_days))
    return item_dt >= cutoff


def _resolve_104_area(location: str, area_104: str) -> str:
    if area_104 and area_104.strip():
        return area_104.strip()
    loc = (location or "").strip().lower()
    if not loc:
        return ""
    for key, code in AREA_104_MAP.items():
        if key in loc:
            return code
    return ""


def _location_matches(job_location: str, location_filter: str) -> bool:
    if not location_filter or not location_filter.strip():
        return True
    if not job_location or not job_location.strip():
        return True

    jl = job_location.lower()
    lf = location_filter.strip().lower()

    if any(tok in lf for tok in ("remote", "遠端")):
        return any(tok in jl for tok in ("remote", "遠端", "anywhere", "wfh", "work from home"))

    if any(tok in lf for tok in _TAIPEI_TOKENS):
        if any(tok in jl for tok in _TAIPEI_TOKENS) or any(tok in jl for tok in ("remote", "遠端")):
            return True
        if any(tok in jl for tok in ("taiwan", "台灣", "臺灣")):
            return not any(city in jl for city in _OTHER_TW_CITIES)
        return False

    if any(tok in lf for tok in ("taiwan", "台灣", "臺灣")):
        return any(tok in jl for tok in _TAIWAN_TOKENS) or any(tok in jl for tok in ("remote", "遠端"))

    terms = [t.strip() for t in re.split(r"[,;/|]", lf) if t.strip()]
    return any(t in jl for t in terms)


def _keyword_matches_text(keywords: list[str], primary_text: str, secondary_text: str = "") -> str | None:
    """Return the first matching keyword, prioritizing title/tags match over body snippet."""
    if not keywords:
        return ""
    primary = (primary_text or "").lower()
    secondary = (secondary_text or "").lower()

    for kw in keywords:
        clean_kw = kw.strip().lower()
        if not clean_kw:
            continue
        if clean_kw in primary:
            return kw
        tokens = [t for t in re.split(r"\s+", clean_kw) if t]
        if len(tokens) > 1 and all(t in primary for t in tokens):
            return kw

    for kw in keywords:
        clean_kw = kw.strip().lower()
        if clean_kw and clean_kw in secondary:
            return kw

    return None


def _matches_exclusion(text: str, exclusions: list[str]) -> bool:
    if not text or not exclusions:
        return False
    lowered = text.lower()
    for term in exclusions:
        clean = (term or "").strip().lower()
        if not clean:
            continue
        # Use token boundaries for short ASCII keywords like "pm" or "hr"
        if re.fullmatch(r"[a-z0-9\s\-\.\+#/]+", clean):
            pattern = r"(?<![a-z0-9])" + re.escape(clean) + r"(?![a-z0-9])"
            if re.search(pattern, lowered):
                return True
        else:
            if clean in lowered:
                return True
    return False


def _normalize_104_link(raw_link: str, job_no: str = "") -> str:
    if raw_link:
        url = raw_link.strip()
        if url.startswith("//"):
            url = f"https:{url}"
        elif url.startswith("/"):
            url = f"https://www.104.com.tw{url}"
        return url.split("?")[0].rstrip("/")
    if job_no:
        return f"https://www.104.com.tw/job/{job_no.strip()}"
    return ""


def _parse_104_items(payload: dict[str, Any], matched_keyword: str) -> list[dict[str, Any]]:
    data = payload.get("data")
    if isinstance(data, dict):
        raw_list = data.get("list") or data.get("jobs") or []
    elif isinstance(data, list):
        raw_list = data
    else:
        raw_list = []

    results: list[dict[str, Any]] = []
    for item in raw_list:
        if not isinstance(item, dict):
            continue
        title = strip_html_and_compact(str(item.get("jobName") or item.get("jobNameSnippet") or ""))
        company = strip_html_and_compact(str(item.get("custName") or ""))
        link_obj = item.get("link")
        raw_link = link_obj.get("job", "") if isinstance(link_obj, dict) else str(link_obj or "")
        link = _normalize_104_link(raw_link, str(item.get("jobNo") or ""))
        if not title or not link:
            continue

        addr_parts = [str(item.get("jobAddrNoDesc") or "").strip(), str(item.get("jobAddress") or "").strip()]
        location = " ".join(p for p in addr_parts if p).strip()

        salary = str(item.get("salaryDesc") or "").strip()
        if not salary:
            s10 = item.get("s10")
            low = item.get("salaryLow") or 0
            high = item.get("salaryHigh") or 0
            if s10 == 10 or (not low and not high):
                salary = "待遇面議"
            else:
                unit_map = {30: "時薪", 40: "日薪", 50: "月薪", 60: "年薪", 70: "論件計酬"}
                prefix = unit_map.get(s10, "")
                if high and high >= 9999999 and low:
                    salary = f"{prefix} {low:,}元以上".strip()
                elif low and high and low != high:
                    salary = f"{prefix} {low:,}~{high:,}元".strip()
                elif low:
                    salary = f"{prefix} {low:,}元".strip()

        remote_code = item.get("remoteWorkType")
        if remote_code == 1 or str(remote_code) == "1":
            work_mode = "Remote"
        elif remote_code == 2 or str(remote_code) == "2":
            work_mode = "Hybrid"
        else:
            desc_for_mode = f"{title} {item.get('description') or ''} {item.get('descSnippet') or ''}"
            work_mode = _infer_work_mode(desc_for_mode)

        posted = _normalize_104_appear_date(item.get("appearDateDesc") or item.get("appearDate") or "")
        recruiter_activity = extract_104_recruiter_activity(
            item.get("interactionRecord"),
            item.get("hasHrBehavior"),
        )

        pc_skills = [
            str(s.get("description") or "").strip()
            for s in (item.get("pcSkills") or [])
            if isinstance(s, dict) and s.get("description")
        ]
        raw_desc = str(item.get("description") or item.get("descSnippet") or "")
        raw_desc = raw_desc.replace("[[[", "").replace("]]]", "")
        snippet_parts = [
            recruiter_activity["summary"],
            str(item.get("periodDesc") or "").strip(),
            f"Skills: {', '.join(pc_skills[:8])}" if pc_skills else "",
            strip_html_and_compact(raw_desc),
        ]
        snippet = " | ".join(p for p in snippet_parts if p)[:350]

        results.append(
            {
                "title": title,
                "company": company,
                "location": location,
                "workMode": work_mode,
                "salary": salary,
                "link": link,
                "source": "104",
                "sourceKey": "104",
                "postedDate": posted,
                "recruiterActivity": recruiter_activity,
                "snippet": snippet,
                "matchedKeyword": matched_keyword,
            }
        )
    return results


def _dedupe_keywords(keywords: list[str]) -> list[str]:
    seen: set[str] = set()
    unique: list[str] = []
    for kw in keywords:
        clean = (kw or "").strip()
        if not clean:
            continue
        key = clean.lower()
        if key in seen:
            continue
        seen.add(key)
        unique.append(clean)
    return unique


def _parse_retry_after_seconds(value: str | None) -> float | None:
    if not value:
        return None
    raw = value.strip()
    if not raw:
        return None
    try:
        parsed = float(raw)
        return parsed if parsed > 0 else None
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        delta = (dt - datetime.now(timezone.utc)).total_seconds()
        return delta if delta > 0 else None
    except (TypeError, ValueError):
        return None


def _compute_workday_backoff(attempt: int, retry_after: str | None = None) -> float:
    parsed = _parse_retry_after_seconds(retry_after)
    if parsed is not None:
        return min(max(parsed, 1.0), WORKDAY_RETRY_AFTER_MAX_SECONDS)
    if WORKDAY_BACKOFF_BASE_SECONDS <= 0:
        return 0.0
    base = WORKDAY_BACKOFF_BASE_SECONDS * (2**attempt) + random.uniform(0.2, 0.6)
    return min(base, WORKDAY_BACKOFF_MAX_SECONDS)


async def search_104(
    client: httpx.AsyncClient | None,
    keywords: list[str],
    location: str = "",
    area_104: str = "",
    sort_by: str = "relevance",
    pages_per_keyword: int = 1,
    max_results: int = 15,
    browser_manager: BrowserManager | None = None,
    updated_within_days: int | None = None,
    prioritize_active_recruiters: bool = True,
) -> list[dict[str, Any]]:
    area_code = _resolve_104_area(location, area_104)
    isnew_code = _resolve_104_isnew(updated_within_days)
    order_code = "16" if sort_by in ("date", "activity") else "15"
    endpoint = "https://www.104.com.tw/jobs/search/api/jobs"

    collected: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    request_count = 0

    for kw in _dedupe_keywords(keywords):
        referer_params: dict[str, str] = {"keyword": kw}
        if isnew_code:
            referer_params["isnew"] = isnew_code
        if area_code:
            referer_params["area"] = area_code
        referer = f"https://www.104.com.tw/jobs/search/?{urlencode(referer_params)}"
        for page in range(1, max(1, pages_per_keyword) + 1):
            if request_count > 0:
                lo_d, hi_d = SEARCH_104_DELAY_RANGE
                if hi_d > 0:
                    await asyncio.sleep(random.uniform(max(0.0, lo_d), hi_d))
            request_count += 1

            params: dict[str, Any] = {
                "keyword": kw,
                "ro": "1",
                "order": order_code,
                "asc": "0",
                "page": str(page),
                "pagesize": str(min(max(max_results, 10), 30)),
                "jobsource": "joblist_search",
            }
            if area_code:
                params["area"] = area_code
            if isnew_code:
                params["isnew"] = isnew_code

            fetch_res = await fetch_104_json(
                endpoint,
                referer=referer,
                params=params,
                client=client,
                timeout=12.0,
                max_retries=2,
                total_timeout=25.0,
                browser_manager=browser_manager,
            )
            if not fetch_res.ok:
                if collected and fetch_res.status_code in (403, 429):
                    return _sort_104_items(
                        collected,
                        sort_by=sort_by,
                        prioritize_active_recruiters=prioritize_active_recruiters,
                    )
                raise RuntimeError(fetch_res.error or f"104 search failed (HTTP {fetch_res.status_code})")
            payload = fetch_res.data
            parsed_items = _parse_104_items(payload, kw) if isinstance(payload, dict) else []

            for item in parsed_items:
                norm = normalize_job_url(item["link"])
                if norm in seen_urls:
                    continue
                seen_urls.add(norm)
                collected.append(item)
                if len(collected) >= max_results:
                    return _sort_104_items(
                        collected,
                        sort_by=sort_by,
                        prioritize_active_recruiters=prioritize_active_recruiters,
                    )

            if not parsed_items:
                break

    return _sort_104_items(
        collected,
        sort_by=sort_by,
        prioritize_active_recruiters=prioritize_active_recruiters,
    )


def _normalize_greenhouse_boards(boards: list[Any] | None) -> list[dict[str, str]]:
    if not boards:
        return [{"slug": "appier", "company": "Appier", "source": "Appier Careers"}]
    normalized: list[dict[str, str]] = []
    for entry in boards:
        if isinstance(entry, str) and entry.strip():
            slug = entry.strip().lower()
            normalized.append(
                {
                    "slug": slug,
                    "company": "Appier" if slug == "appier" else slug.replace("-", " ").title(),
                    "source": "Appier Careers" if slug == "appier" else "Greenhouse",
                }
            )
        elif isinstance(entry, dict) and entry.get("slug"):
            slug = str(entry["slug"]).strip().lower()
            normalized.append(
                {
                    "slug": slug,
                    "company": str(entry.get("company") or ("Appier" if slug == "appier" else slug.replace("-", " ").title())),
                    "source": str(entry.get("source") or ("Appier Careers" if slug == "appier" else "Greenhouse")),
                }
            )
    return normalized


def _parse_greenhouse_board_jobs(
    payload: dict[str, Any],
    board: dict[str, str],
    keywords: list[str],
    location: str,
) -> list[dict[str, Any]]:
    raw_jobs = payload.get("jobs") or []
    slug = board["slug"]
    company = board["company"]
    source = board["source"]

    results: list[dict[str, Any]] = []
    for job in raw_jobs:
        if not isinstance(job, dict):
            continue
        title = str(job.get("title") or "").strip()
        job_id = str(job.get("id") or "").strip()
        loc_name = str((job.get("location") or {}).get("name") or "").strip()
        depts = [str(d.get("name") or "") for d in (job.get("departments") or []) if isinstance(d, dict)]
        content_clean = strip_html_and_compact(html.unescape(str(job.get("content") or "")))

        if not _location_matches(loc_name, location):
            continue

        primary = f"{title} {' '.join(depts)}"
        matched = _keyword_matches_text(keywords, primary, content_clean[:1200])
        if matched is None:
            continue

        link = f"https://job-boards.greenhouse.io/{slug}/jobs/{job_id}" if job_id else str(job.get("absolute_url") or "")
        if not title or not link:
            continue

        posted = str(job.get("updated_at") or job.get("first_published") or "")[:10]
        work_mode = _infer_work_mode(f"{loc_name} {title} {content_clean[:600]}")

        results.append(
            {
                "title": title,
                "company": company,
                "location": loc_name,
                "workMode": work_mode,
                "salary": "",
                "link": link,
                "source": source,
                "sourceKey": "greenhouse",
                "postedDate": posted,
                "snippet": content_clean[:350] if content_clean else ", ".join(d for d in depts if d),
                "matchedKeyword": matched,
            }
        )
    return results


async def search_greenhouse(
    client: httpx.AsyncClient,
    keywords: list[str],
    location: str = "",
    boards: list[Any] | None = None,
    max_results: int = 15,
) -> list[dict[str, Any]]:
    board_list = _normalize_greenhouse_boards(boards)
    collected: list[dict[str, Any]] = []
    seen_urls: set[str] = set()

    for board in board_list:
        api_url = f"https://boards-api.greenhouse.io/v1/boards/{board['slug']}/jobs"
        res = await client.get(api_url, params={"content": "true"}, headers={"User-Agent": USER_AGENT})
        res.raise_for_status()
        payload = res.json()
        if not isinstance(payload, dict):
            continue
        for item in _parse_greenhouse_board_jobs(payload, board, keywords, location):
            norm = normalize_job_url(item["link"])
            if norm in seen_urls:
                continue
            seen_urls.add(norm)
            collected.append(item)
            if len(collected) >= max_results:
                return collected

    return collected


def _normalize_workday_boards(boards: list[Any] | None) -> list[dict[str, str]]:
    if not boards:
        return [
            {
                "host": "trendmicro.wd3.myworkdayjobs.com",
                "tenant": "trendmicro",
                "site": "External",
                "company": "TrendAI (Trend Micro)",
                "source": "Trend Micro Careers",
            }
        ]
    normalized: list[dict[str, str]] = []
    for entry in boards:
        if isinstance(entry, dict) and entry.get("host") and entry.get("tenant") and entry.get("site"):
            host = str(entry["host"]).strip().lower()
            tenant = str(entry["tenant"]).strip()
            site = str(entry["site"]).strip()
            default_company = "TrendAI (Trend Micro)" if host.startswith("trendmicro.") else tenant.title()
            default_source = "Trend Micro Careers" if host.startswith("trendmicro.") else "Workday"
            normalized.append(
                {
                    "host": host,
                    "tenant": tenant,
                    "site": site,
                    "company": str(entry.get("company") or default_company),
                    "source": str(entry.get("source") or default_source),
                }
            )
    return normalized


def _parse_workday_postings(
    payload: dict[str, Any],
    board: dict[str, str],
    matched_keyword: str,
    location: str,
) -> list[dict[str, Any]]:
    postings = payload.get("jobPostings") or []
    host = board["host"]
    site = board["site"]
    company = board["company"]
    source = board["source"]

    results: list[dict[str, Any]] = []
    for item in postings:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or "").strip()
        ext_path = str(item.get("externalPath") or "").strip()
        loc_text = str(item.get("locationsText") or "").strip()
        if not title or not ext_path:
            continue
        if not _location_matches(loc_text, location):
            continue

        clean_path = ext_path if ext_path.startswith("/") else f"/{ext_path}"
        link = f"https://{host}/en-US/{site}{clean_path}"
        bullets = [str(b).strip() for b in (item.get("bulletFields") or []) if b]
        posted = str(item.get("postedOn") or "").strip()
        work_mode = _infer_work_mode(f"{loc_text} {title} {' '.join(bullets)}")

        results.append(
            {
                "title": title,
                "company": company,
                "location": loc_text,
                "workMode": work_mode,
                "salary": "",
                "link": link,
                "source": source,
                "sourceKey": "workday",
                "postedDate": posted,
                "snippet": " | ".join(bullets)[:350],
                "matchedKeyword": matched_keyword,
            }
        )
    return results


async def _post_workday_jobs(
    client: httpx.AsyncClient,
    api_url: str,
    body: dict[str, Any],
    headers: dict[str, str],
    board_label: str,
) -> dict[str, Any]:
    """POST to Workday CXS jobs endpoint with 429/5xx retry and Retry-After backoff."""
    last_status: int | None = None
    last_error: str | None = None

    for attempt in range(max(0, WORKDAY_MAX_RETRIES) + 1):
        res: httpx.Response | None = None
        try:
            res = await client.post(api_url, json=body, headers=headers)
        except httpx.TimeoutException as exc:
            last_status = None
            last_error = f"Request timed out ({type(exc).__name__})"
        except httpx.HTTPError as exc:
            last_status = None
            last_error = f"HTTP error ({type(exc).__name__})"

        if res is None:
            if attempt < WORKDAY_MAX_RETRIES:
                backoff = _compute_workday_backoff(attempt)
                if backoff > 0:
                    await asyncio.sleep(backoff)
                continue
            raise RuntimeError(f"Workday ({board_label}) {last_error or 'request failed'}")

        last_status = res.status_code

        if res.status_code == 200:
            try:
                payload = res.json()
            except ValueError as exc:
                raise RuntimeError(f"Workday ({board_label}) returned invalid JSON") from exc
            return payload if isinstance(payload, dict) else {}

        if res.status_code in WORKDAY_RETRYABLE_STATUS_CODES:
            last_error = (
                "HTTP 429 Too Many Requests"
                if res.status_code == 429
                else f"HTTP {res.status_code}"
            )
            if attempt < WORKDAY_MAX_RETRIES:
                backoff = _compute_workday_backoff(attempt, retry_after=res.headers.get("retry-after"))
                if backoff > 0:
                    await asyncio.sleep(backoff)
                continue
            raise RuntimeError(f"Workday ({board_label}) {last_error}")

        res.raise_for_status()

    raise RuntimeError(f"Workday ({board_label}) {last_error or f'HTTP {last_status}'}")


async def search_workday(
    client: httpx.AsyncClient,
    keywords: list[str],
    location: str = "",
    boards: list[Any] | None = None,
    pages_per_keyword: int = 1,
    max_results: int = 15,
) -> list[dict[str, Any]]:
    board_list = _normalize_workday_boards(boards)
    clean_keywords = _dedupe_keywords(keywords)
    collected: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    page_limit = 20  # Workday CXS enforces max limit=20
    request_count = 0
    last_error: Exception | None = None

    for board in board_list:
        api_url = f"https://{board['host']}/wday/cxs/{board['tenant']}/{board['site']}/jobs"
        board_label = board.get("company") or board["tenant"]
        headers = {
            "User-Agent": USER_AGENT,
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Origin": f"https://{board['host']}",
            "Referer": f"https://{board['host']}/en-US/{board['site']}",
        }
        board_rate_limited = False
        for kw in clean_keywords:
            if board_rate_limited:
                break
            for page_idx in range(max(1, pages_per_keyword)):
                if request_count > 0:
                    lo_d, hi_d = WORKDAY_REQUEST_DELAY_RANGE
                    if hi_d > 0:
                        await asyncio.sleep(random.uniform(max(0.0, lo_d), hi_d))
                request_count += 1

                body = {
                    "appliedFacets": {},
                    "limit": page_limit,
                    "offset": page_idx * page_limit,
                    "searchText": kw,
                }
                try:
                    payload = await _post_workday_jobs(client, api_url, body, headers, board_label)
                except Exception as exc:
                    last_error = exc
                    board_rate_limited = True
                    break

                if not payload:
                    break
                raw_postings = payload.get("jobPostings") or []
                parsed = _parse_workday_postings(payload, board, kw, location)
                for item in parsed:
                    norm = normalize_job_url(item["link"])
                    if norm in seen_urls:
                        continue
                    seen_urls.add(norm)
                    collected.append(item)
                    if len(collected) >= max_results:
                        return collected
                if len(raw_postings) < page_limit:
                    break

    if not collected and last_error is not None:
        raise last_error

    return collected


def _extract_google_careers_from_html(html_text: str, matched_keyword: str, location_filter: str) -> list[dict[str, Any]]:
    """Parse Google Careers jobs from embedded AF_initDataCallback JSON or HTML anchors."""
    results: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    # Strategy 1: parse AF_initDataCallback data payloads (array-encoded job tuples)
    for m in re.finditer(
        r"AF_initDataCallback\s*\(\s*\{[^}]*?data\s*:\s*(\[[\s\S]*?\])\s*,\s*sideChannel",
        html_text,
    ):
        raw_array = m.group(1)
        try:
            data = json.loads(raw_array)
        except json.JSONDecodeError:
            continue

        # Walk nested lists looking for job tuples: [numeric_id_str, title_str, apply_url_str, ...]
        stack: list[Any] = [data]
        while stack:
            node = stack.pop()
            if not isinstance(node, list):
                continue
            if (
                len(node) >= 3
                and isinstance(node[0], str)
                and re.fullmatch(r"\d{10,22}", node[0])
                and isinstance(node[1], str)
                and len(node[1].strip()) >= 3
                and isinstance(node[2], str)
                and ("google.com" in node[2] or node[2].startswith("http"))
            ):
                job_id = node[0]
                if job_id in seen_ids:
                    continue
                title = node[1].strip()
                company = "Google"
                locations: list[str] = []
                snippet = ""

                # Extract readable location & company strings from sibling entries
                for elem in node[3:15]:
                    if isinstance(elem, str) and elem.strip() in ("Google", "YouTube", "DeepMind", "Google DeepMind", "Waymo", "Wing"):
                        company = elem.strip()
                    elif isinstance(elem, list):
                        for sub in elem:
                            if isinstance(sub, list) and sub and isinstance(sub[0], str) and "," in sub[0]:
                                locations.append(sub[0].strip())
                            elif isinstance(sub, str) and len(sub) > 40 and not snippet:
                                snippet = strip_html_and_compact(sub)[:350]

                loc_str = "; ".join(dict.fromkeys(locations))
                if not _location_matches(loc_str, location_filter):
                    continue
                seen_ids.add(job_id)
                slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
                link = f"https://www.google.com/about/careers/applications/jobs/results/{job_id}-{slug}" if slug else f"https://www.google.com/about/careers/applications/jobs/results/{job_id}"
                results.append(
                    {
                        "title": title,
                        "company": company,
                        "location": loc_str,
                        "workMode": _infer_work_mode(f"{loc_str} {title} {snippet}"),
                        "salary": "",
                        "link": link,
                        "source": "Google Careers",
                        "sourceKey": "google_careers",
                        "postedDate": "",
                        "snippet": snippet,
                        "matchedKeyword": matched_keyword,
                    }
                )
            else:
                for child in node:
                    if isinstance(child, list):
                        stack.append(child)

    if results:
        return results

    # Strategy 2: fallback HTML links to jobs/results/<id>-<slug>
    soup = BeautifulSoup(html_text, "html.parser")
    for a in soup.find_all("a", href=True):
        href = str(a["href"])
        id_match = re.search(r"jobs/results/(\d{10,22})(?:-[^/?#]+)?", href)
        if not id_match:
            continue
        job_id = id_match.group(1)
        if job_id in seen_ids:
            continue
        title = a.get_text(" ", strip=True)
        if not title or title.lower() in ("learn more", "apply", "view job"):
            parent = a.find_parent(["li", "div"])
            h = parent.find(["h2", "h3"]) if parent else None
            title = h.get_text(" ", strip=True) if h else ""
        if not title:
            continue
        seen_ids.add(job_id)
        abs_url = urljoin("https://www.google.com/about/careers/applications/", href).split("?")[0].rstrip("/")
        results.append(
            {
                "title": title,
                "company": "Google",
                "location": location_filter,
                "workMode": _infer_work_mode(title),
                "salary": "",
                "link": abs_url,
                "source": "Google Careers",
                "sourceKey": "google_careers",
                "postedDate": "",
                "snippet": "",
                "matchedKeyword": matched_keyword,
            }
        )
    return results


async def search_google_careers(
    client: httpx.AsyncClient,
    keywords: list[str],
    location: str = "",
    google_locations: list[str] | None = None,
    max_results: int = 15,
) -> list[dict[str, Any]]:
    locs = [x.strip() for x in (google_locations or []) if isinstance(x, str) and x.strip()]
    if not locs and location:
        if any(tok in location.lower() for tok in _TAIPEI_TOKENS):
            locs = ["Taipei, Taiwan"]
        elif any(tok in location.lower() for tok in ("taiwan", "台灣", "臺灣")):
            locs = ["Taiwan"]
        else:
            locs = [location]

    collected: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    base_url = "https://www.google.com/about/careers/applications/jobs/results/"
    headers = {
        "User-Agent": USER_AGENT,
        "Accept-Language": "en-US,en;q=0.9",
    }

    for kw in keywords:
        params: list[tuple[str, str]] = [("q", kw)]
        for loc in locs:
            params.append(("location", loc))
        res = await client.get(base_url, params=params, headers=headers)
        res.raise_for_status()
        parsed = _extract_google_careers_from_html(res.text, kw, location)
        for item in parsed:
            norm = normalize_job_url(item["link"])
            if norm in seen_urls:
                continue
            seen_urls.add(norm)
            collected.append(item)
            if len(collected) >= max_results:
                return collected

    return collected


def _format_yourator_salary(raw_salary: Any) -> str:
    if isinstance(raw_salary, str):
        return raw_salary.strip()
    if isinstance(raw_salary, dict):
        if raw_salary.get("display"):
            return str(raw_salary["display"]).strip()
        min_v = raw_salary.get("min") or raw_salary.get("salary_min")
        max_v = raw_salary.get("max") or raw_salary.get("salary_max")
        currency = raw_salary.get("currency") or "TWD"
        period = raw_salary.get("period") or raw_salary.get("type") or ""
        if min_v or max_v:
            return f"{currency} {min_v or ''}~{max_v or ''} {period}".strip()
    return ""


def _parse_yourator_jobs(
    payload: dict[str, Any],
    keywords: list[str],
    location: str,
    matched_keyword: str,
    require_keyword_filter: bool = False,
) -> list[dict[str, Any]]:
    body = payload.get("payload") if isinstance(payload.get("payload"), dict) else payload
    raw_jobs = body.get("jobs") or []
    results: list[dict[str, Any]] = []

    for job in raw_jobs:
        if not isinstance(job, dict):
            continue
        title = str(job.get("name") or "").strip()
        company_obj = job.get("company")
        company = str(company_obj.get("brand") or company_obj.get("name") or "").strip() if isinstance(company_obj, dict) else ""
        path = str(job.get("path") or "").strip()
        link = urljoin("https://www.yourator.co", path).split("?")[0].rstrip("/") if path else ""
        if not title or not link:
            continue

        loc = str(job.get("location") or "").strip()
        if not _location_matches(loc, location):
            continue

        tags = [str(t) for t in (job.get("tags") or []) if t]
        tag_str = ", ".join(tags)
        matched = matched_keyword
        if require_keyword_filter:
            found = _keyword_matches_text(keywords, f"{title} {tag_str}", company)
            if found is None:
                continue
            matched = found

        salary = _format_yourator_salary(job.get("salary"))
        posted = str(job.get("lastActiveAt") or job.get("updatedAt") or "")[:10]
        work_mode = _infer_work_mode(f"{title} {loc} {tag_str}")

        results.append(
            {
                "title": title,
                "company": company,
                "location": loc,
                "workMode": work_mode,
                "salary": salary,
                "link": link,
                "source": "Yourator",
                "sourceKey": "yourator",
                "postedDate": posted,
                "snippet": tag_str[:350],
                "matchedKeyword": matched,
            }
        )
    return results


async def search_yourator(
    client: httpx.AsyncClient,
    keywords: list[str],
    location: str = "",
    pages_per_keyword: int = 1,
    max_results: int = 15,
) -> list[dict[str, Any]]:
    api_url = "https://www.yourator.co/api/v4/jobs"
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "application/json",
        "Referer": "https://www.yourator.co/jobs",
    }
    collected: list[dict[str, Any]] = []
    seen_urls: set[str] = set()

    for kw in keywords:
        for page in range(1, max(1, pages_per_keyword) + 1):
            params: list[tuple[str, str]] = [("term[]", kw), ("page", str(page))]
            res = await client.get(api_url, params=params, headers=headers)
            res.raise_for_status()
            payload = res.json()
            if not isinstance(payload, dict):
                break
            # Verify keyword relevance client-side because Yourator v4 sometimes ignores term[]
            parsed = _parse_yourator_jobs(payload, [kw], location, kw, require_keyword_filter=True)
            for item in parsed:
                norm = normalize_job_url(item["link"])
                if norm in seen_urls:
                    continue
                seen_urls.add(norm)
                collected.append(item)
                if len(collected) >= max_results:
                    return collected
            body = payload.get("payload") if isinstance(payload.get("payload"), dict) else payload
            if not body.get("hasMore"):
                break

    return collected


def _extract_cake_jobs_from_next_data(
    next_data: dict[str, Any],
    matched_keyword: str,
    location_filter: str,
) -> list[dict[str, Any]]:
    """Recursively locate Cake job listing objects inside Next.js __NEXT_DATA__."""
    results: list[dict[str, Any]] = []
    seen_urls: set[str] = set()

    stack: list[Any] = [next_data.get("props", {}).get("pageProps", next_data)]
    while stack:
        node = stack.pop()
        if isinstance(node, list):
            for elem in node:
                if isinstance(elem, (dict, list)):
                    stack.append(elem)
            continue
        if not isinstance(node, dict):
            continue

        # Detect Cake job objects (typically have title + path/url/slug + page/company info)
        title = str(node.get("title") or "").strip()
        path = str(node.get("path") or "").strip()
        page_obj = node.get("page") if isinstance(node.get("page"), dict) else {}
        company_obj = node.get("company") if isinstance(node.get("company"), dict) else {}
        company_slug = str(page_obj.get("path") or company_obj.get("path") or node.get("company_path") or "").strip()
        company_name = str(
            page_obj.get("name") or company_obj.get("name") or node.get("company_name") or ""
        ).strip()

        link = ""
        if path and company_slug:
            link = f"https://www.cake.me/companies/{company_slug.strip('/')}/jobs/{path.strip('/')}"
        elif isinstance(node.get("url"), str) and "/jobs/" in node["url"]:
            link = urljoin("https://www.cake.me", node["url"]).split("?")[0].rstrip("/")

        if title and link and "/companies/" in link and "/jobs/" in link:
            norm = normalize_job_url(link)
            if norm not in seen_urls:
                raw_locs = node.get("location_list") or node.get("locations") or node.get("location") or []
                if isinstance(raw_locs, list):
                    loc_str = "; ".join(str(x) for x in raw_locs if x)
                else:
                    loc_str = str(raw_locs or "")

                if _location_matches(loc_str, location_filter):
                    seen_urls.add(norm)
                    salary = ""
                    if node.get("salary_min") or node.get("salary_max"):
                        cur = node.get("salary_currency") or "TWD"
                        stype = node.get("salary_type") or ""
                        salary = f"{cur} {node.get('salary_min') or ''}~{node.get('salary_max') or ''} {stype}".strip()
                    elif node.get("salary"):
                        salary = str(node["salary"])

                    tags = node.get("tag_list") or node.get("tags") or []
                    tag_str = ", ".join(str(t) for t in tags if t) if isinstance(tags, list) else ""
                    desc_plain = strip_html_and_compact(str(node.get("description_plain_text") or node.get("description") or ""))
                    snippet = (tag_str + (" | " if tag_str and desc_plain else "") + desc_plain)[:350]
                    posted = str(node.get("content_updated_at") or node.get("created_at") or "")[:10]

                    results.append(
                        {
                            "title": title,
                            "company": company_name or company_slug,
                            "location": loc_str,
                            "workMode": _infer_work_mode(f"{loc_str} {title} {snippet}"),
                            "salary": salary,
                            "link": link,
                            "source": "Cake",
                            "sourceKey": "cake",
                            "postedDate": posted,
                            "snippet": snippet,
                            "matchedKeyword": matched_keyword,
                        }
                    )
            continue

        for val in node.values():
            if isinstance(val, (dict, list)):
                stack.append(val)

    return results


def _extract_cake_jobs_from_html(html_text: str, matched_keyword: str, location_filter: str) -> list[dict[str, Any]]:
    soup = BeautifulSoup(html_text, "html.parser")
    script = soup.find("script", id="__NEXT_DATA__")
    if script and script.string:
        try:
            next_data = json.loads(script.string)
            if isinstance(next_data, dict):
                parsed = _extract_cake_jobs_from_next_data(next_data, matched_keyword, location_filter)
                if parsed:
                    return parsed
        except json.JSONDecodeError:
            pass

    # Fallback: parse job links directly from rendered HTML
    results: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    for a in soup.find_all("a", href=True):
        href = str(a["href"])
        m = re.search(r"/companies/([^/?#]+)/jobs/([^/?#]+)", href)
        if not m:
            continue
        link = f"https://www.cake.me/companies/{m.group(1)}/jobs/{m.group(2)}"
        norm = normalize_job_url(link)
        if norm in seen_urls:
            continue
        title = a.get_text(" ", strip=True)
        if not title or len(title) < 2:
            continue
        seen_urls.add(norm)
        results.append(
            {
                "title": title,
                "company": m.group(1).replace("-", " ").title(),
                "location": location_filter,
                "workMode": _infer_work_mode(title),
                "salary": "",
                "link": link,
                "source": "Cake",
                "sourceKey": "cake",
                "postedDate": "",
                "snippet": "",
                "matchedKeyword": matched_keyword,
            }
        )
    return results


async def search_cake(
    client: httpx.AsyncClient,
    keywords: list[str],
    location: str = "",
    cake_locations: list[str] | None = None,
    pages_per_keyword: int = 1,
    max_results: int = 15,
    browser_manager: BrowserManager | None = None,
) -> list[dict[str, Any]]:
    headers = {
        "User-Agent": USER_AGENT,
        "Accept-Language": "zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7",
    }
    locs = [x.strip() for x in (cake_locations or []) if isinstance(x, str) and x.strip()]
    collected: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    active_browser = browser_manager if browser_manager is not None else get_active_browser_manager()

    for kw in keywords:
        for page in range(1, max(1, pages_per_keyword) + 1):
            params: list[tuple[str, str]] = [("q", kw), ("page", str(page))]
            for loc in locs:
                params.append(("location_list[]", loc))
            res = await client.get("https://www.cake.me/jobs", params=params, headers=headers)
            html_text = ""
            if res.status_code == 403 and (
                res.headers.get("cf-mitigated") == "challenge" or "Just a moment..." in res.text
            ):
                if active_browser is not None:
                    cake_url = f"https://www.cake.me/jobs?{urlencode(params)}"
                    page_res = await active_browser.fetch_page(cake_url, scroll=True)
                    if not page_res.ok:
                        if collected:
                            return collected
                        raise RuntimeError(
                            page_res.error
                            or "Cake (cake.me) blocked Playwright request with verification challenge."
                        )
                    html_text = page_res.html
                else:
                    raise RuntimeError(
                        "Cake (cake.me) is gated by a Cloudflare browser verification challenge and cannot be queried over bare HTTP."
                    )
            else:
                res.raise_for_status()
                html_text = res.text

            parsed = _extract_cake_jobs_from_html(html_text, kw, location)
            for item in parsed:
                norm = normalize_job_url(item["link"])
                if norm in seen_urls:
                    continue
                seen_urls.add(norm)
                collected.append(item)
                if len(collected) >= max_results:
                    return collected
            if not parsed:
                break

    return collected


def _merge_and_filter_results(
    source_keys: list[str],
    raw_outcomes: list[Any],
    clean_keywords: list[str],
    norm_sources: list[str],
    location: str,
    exclude_title_keywords: list[str] | None = None,
    exclude_companies: list[str] | None = None,
    tracked_jobs: list[dict[str, Any]] | None = None,
    exclude_tracked: bool = True,
    updated_within_days: int | None = None,
    sort_by: str = "date",
    prioritize_active_recruiters: bool = True,
) -> dict[str, Any]:
    tracked_urls: set[str] = set()
    tracked_pairs: dict[tuple[str, str], str] = {}
    tracked_url_status: dict[str, str] = {}
    for tj in tracked_jobs or []:
        link = normalize_job_url(str(tj.get("link") or ""))
        status = str(tj.get("status") or "")
        if link:
            tracked_urls.add(link)
            tracked_url_status[link] = status
        pair = _norm_company_role(str(tj.get("company") or ""), str(tj.get("role") or ""))
        if pair[0] and pair[1]:
            tracked_pairs[pair] = status

    per_source_counts: dict[str, int] = {}
    errors: dict[str, str] = {}
    merged: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    seen_pairs: set[tuple[str, str]] = set()
    skipped_excluded = 0
    skipped_tracked = 0
    skipped_duplicate = 0
    skipped_stale = 0

    ex_titles = exclude_title_keywords or []
    ex_companies = exclude_companies or []

    for src_key, outcome in zip(source_keys, raw_outcomes):
        if isinstance(outcome, Exception):
            errors[src_key] = f"{type(outcome).__name__}: {outcome}"
            per_source_counts[src_key] = 0
            continue

        raw_list = outcome if isinstance(outcome, list) else []
        per_source_counts[src_key] = len(raw_list)

        for item in raw_list:
            title = str(item.get("title") or "")
            company = str(item.get("company") or "")
            norm_url = normalize_job_url(str(item.get("link") or ""))
            pair = _norm_company_role(company, title)

            if _matches_exclusion(title, ex_titles) or _matches_exclusion(company, ex_companies):
                skipped_excluded += 1
                continue

            if not _is_within_updated_days(str(item.get("postedDate") or ""), updated_within_days):
                skipped_stale += 1
                continue

            if (norm_url and norm_url in seen_urls) or (pair[0] and pair[1] and pair in seen_pairs):
                skipped_duplicate += 1
                continue

            is_tracked = (norm_url in tracked_urls) or (pair in tracked_pairs)
            if is_tracked and exclude_tracked:
                skipped_tracked += 1
                continue

            if norm_url:
                seen_urls.add(norm_url)
            if pair[0] and pair[1]:
                seen_pairs.add(pair)

            enriched = dict(item)
            enriched["alreadyTracked"] = is_tracked
            if is_tracked:
                enriched["trackedStatus"] = tracked_url_status.get(norm_url) or tracked_pairs.get(pair) or ""
            merged.append(enriched)

    if sort_by == "activity":
        merged = _sort_104_items(merged, sort_by="activity", prioritize_active_recruiters=True)

    result: dict[str, Any] = {
        "ok": True,
        "keywords": clean_keywords,
        "sourcesRequested": norm_sources,
        "location": location,
        "totalReturned": len(merged),
        "skippedAlreadyTracked": skipped_tracked,
        "skippedExcluded": skipped_excluded,
        "skippedDuplicates": skipped_duplicate,
        "perSourceRawCounts": per_source_counts,
        "errors": errors,
        "jobs": merged,
    }
    if updated_within_days is not None and int(updated_within_days) > 0:
        result["updatedWithinDays"] = int(updated_within_days)
        result["skippedStale"] = skipped_stale
    if prioritize_active_recruiters:
        result["prioritizeActiveRecruiters"] = True
    return result


async def find_jobs_across_sources(
    keywords: list[str],
    sources: list[str],
    location: str = "",
    area_104: str = "",
    sort_by: str = "date",
    pages_per_keyword: int = 1,
    max_results_per_source: int = 15,
    greenhouse_boards: list[Any] | None = None,
    workday_boards: list[Any] | None = None,
    google_careers_locations: list[str] | None = None,
    cake_locations: list[str] | None = None,
    exclude_title_keywords: list[str] | None = None,
    exclude_companies: list[str] | None = None,
    tracked_jobs: list[dict[str, Any]] | None = None,
    exclude_tracked: bool = True,
    browser_manager: BrowserManager | None = None,
    updated_within_days: int | None = None,
    prioritize_active_recruiters: bool = True,
) -> dict[str, Any]:
    """Run concurrent searches across all requested sources, then filter and deduplicate."""
    clean_keywords = [k.strip() for k in keywords if k and k.strip()]
    if not clean_keywords:
        raise ValueError("At least one search keyword is required.")

    norm_sources = list(dict.fromkeys(normalize_source_key(s) for s in sources))
    if not norm_sources:
        raise ValueError("At least one job source is required.")

    async with httpx.AsyncClient(follow_redirects=True, timeout=30.0) as client:
        tasks: dict[str, Any] = {}
        for src in norm_sources:
            if src == "104":
                tasks[src] = search_104(
                    None,
                    keywords=clean_keywords,
                    location=location,
                    area_104=area_104,
                    sort_by=sort_by,
                    pages_per_keyword=pages_per_keyword,
                    max_results=max_results_per_source,
                    browser_manager=browser_manager,
                    updated_within_days=updated_within_days,
                    prioritize_active_recruiters=prioritize_active_recruiters,
                )
            elif src == "greenhouse":
                tasks[src] = search_greenhouse(
                    client,
                    keywords=clean_keywords,
                    location=location,
                    boards=greenhouse_boards,
                    max_results=max_results_per_source,
                )
            elif src == "workday":
                tasks[src] = search_workday(
                    client,
                    keywords=clean_keywords,
                    location=location,
                    boards=workday_boards,
                    pages_per_keyword=pages_per_keyword,
                    max_results=max_results_per_source,
                )
            elif src == "google_careers":
                tasks[src] = search_google_careers(
                    client,
                    keywords=clean_keywords,
                    location=location,
                    google_locations=google_careers_locations,
                    max_results=max_results_per_source,
                )
            elif src == "yourator":
                tasks[src] = search_yourator(
                    client,
                    keywords=clean_keywords,
                    location=location,
                    pages_per_keyword=pages_per_keyword,
                    max_results=max_results_per_source,
                )
            elif src == "cake":
                tasks[src] = search_cake(
                    client,
                    keywords=clean_keywords,
                    location=location,
                    cake_locations=cake_locations,
                    pages_per_keyword=pages_per_keyword,
                    max_results=max_results_per_source,
                    browser_manager=browser_manager,
                )

        source_keys = list(tasks.keys())
        raw_outcomes = await asyncio.gather(*tasks.values(), return_exceptions=True)

    return _merge_and_filter_results(
        source_keys=source_keys,
        raw_outcomes=raw_outcomes,
        clean_keywords=clean_keywords,
        norm_sources=norm_sources,
        location=location,
        exclude_title_keywords=exclude_title_keywords,
        exclude_companies=exclude_companies,
        tracked_jobs=tracked_jobs,
        exclude_tracked=exclude_tracked,
        updated_within_days=updated_within_days,
        sort_by=sort_by,
        prioritize_active_recruiters=prioritize_active_recruiters,
    )
