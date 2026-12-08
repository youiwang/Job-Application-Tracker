"""Job posting fetchers & parsers (104, Greenhouse, Google Careers, Workday, generic)."""

from __future__ import annotations

import asyncio
import html
import json
import re
from typing import Any
from urllib.parse import parse_qs, urlparse

import httpx
from bs4 import BeautifulSoup

from apply_analysis import extract_104_metadata_from_content_payload, fetch_104_apply_analysis
from http_104 import USER_AGENT, fetch_104_json

MAX_BATCH_FETCH_URLS = 15


def normalize_job_url(url: str) -> str:
    if not url:
        return ""
    cleaned = url.split("?")[0].rstrip("/")
    cleaned = re.sub(r"^https?://www\.", "https://", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"^http://", "https://", cleaned, flags=re.IGNORECASE)
    return cleaned.lower()


def strip_html_and_compact(text: str) -> str:
    if not text:
        return ""
    s = re.sub(r"<br\s*/?>", "\n", str(text), flags=re.IGNORECASE)
    s = re.sub(r"</p>", "\n", s, flags=re.IGNORECASE)
    s = re.sub(r"<[^>]+>", " ", s)
    s = html.unescape(s)
    s = re.sub(r"[ \t]+", " ", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def compute_score_and_tier(
    score_comp: int,
    score_tech: int,
    score_loc: int,
    score_cult: int,
    qol_mod: int = 0,
) -> dict[str, Any]:
    total = score_comp * 2 + score_tech * 2 + score_loc + score_cult + qol_mod
    if score_comp <= 1 or score_tech <= 1 or total < 16:
        tier = "Tier C"
    elif score_comp == 2 or score_tech == 2:
        tier = "Tier B"
    elif total >= 27:
        tier = "Tier S"
    elif total >= 22:
        tier = "Tier A"
    else:
        tier = "Tier B"
    return {"totalScore": total, "tier": tier}


def _is_taiwan_location(text: str) -> bool:
    return bool(
        re.search(
            r"\b(taiwan|taipei|new taipei|taoyuan|hsinchu|taichung|tainan|kaohsiung|changhua|keelung|chiayi)\b|"
            r"台灣|臺灣|台北|臺北|新北|桃園|新竹|台中|臺中|台南|臺南|高雄|彰化",
            text or "",
            re.IGNORECASE,
        )
    )


def _infer_region(location: str, fallback: str = "") -> str:
    if _is_taiwan_location(location) or _is_taiwan_location(fallback):
        return "TW"
    if re.search(r"united states|\b(us|usa)\b", location or "", re.IGNORECASE):
        return "US"
    return "EU"


def _infer_work_mode(text: str) -> str:
    combined = text or ""
    if re.search(r"部分遠端|混合辦公|混合工作|\bhybrid\b", combined, re.IGNORECASE):
        return "Hybrid"
    if re.search(
        r"完全遠端|全遠端|遠端工作|可遠端|居家辦公|100%\s*remote|\bremote\b",
        combined,
        re.IGNORECASE,
    ) and not re.search(r"不可遠端|非遠端|not remote|no remote|non-remote", combined, re.IGNORECASE):
        return "Remote"
    return "Onsite"


def _infer_visa(region: str, desc_text: str) -> str:
    if region == "TW":
        return "Local (TW)"
    if re.search(
        r"does not sponsor|no sponsorship|not eligible for.{0,30}sponsorship|without.{0,20}sponsorship",
        desc_text or "",
        re.IGNORECASE,
    ):
        return "No Sponsorship"
    return "Unclear"


async def fetch_104_job(job_id: str, include_analysis: bool = True) -> dict[str, Any]:
    clean_id = job_id.strip()
    if not clean_id:
        raise ValueError("Missing 104 jobId")

    ajax_url = f"https://www.104.com.tw/job/ajax/content/{clean_id}"
    referer_url = f"https://www.104.com.tw/job/{clean_id}"

    fetch_res = await fetch_104_json(
        ajax_url,
        referer=referer_url,
        timeout=12.0,
        max_retries=2,
        total_timeout=25.0,
    )
    if fetch_res.status_code == 404:
        return {
            "ok": True,
            "closed": True,
            "source": "104",
            "jobId": clean_id,
            "link": referer_url,
            "message": "104 job posting returned HTTP 404 (likely closed).",
        }
    if not fetch_res.ok:
        return {
            "ok": False,
            "closed": False,
            "source": "104",
            "jobId": clean_id,
            "link": referer_url,
            "error": fetch_res.error or f"104 job fetch failed (HTTP {fetch_res.status_code})",
            "status_code": fetch_res.status_code,
        }

    payload = fetch_res.data
    d = payload.get("data") if isinstance(payload, dict) else None
    if not d or (not d.get("header") and not d.get("jobDetail")):
        return {
            "ok": True,
            "closed": True,
            "source": "104",
            "jobId": clean_id,
            "link": referer_url,
            "message": (payload.get("errorMsg") if isinstance(payload, dict) else None)
            or "104 job data is empty or closed.",
        }

    apply_analysis: dict[str, Any] | None = None
    if include_analysis:
        existing_job_no, range_code = extract_104_metadata_from_content_payload(d)
        try:
            apply_analysis = await fetch_104_apply_analysis(
                None,
                clean_id,
                numeric_job_no=existing_job_no,
                range_code=range_code,
                fetch_job_header=False,
                timeout=8.0,
            )
        except Exception as exc:
            apply_analysis = {
                "available": False,
                "reason": f"Apply analysis fetch failed: {type(exc).__name__}",
            }

    header = d.get("header") or {}
    job_detail = d.get("jobDetail") or {}
    condition = d.get("condition") or {}
    welfare = d.get("welfare") or {}

    company = str(header.get("custName") or "").strip()
    role = str(header.get("jobName") or "").strip()
    raw_salary = str(job_detail.get("salary") or "").strip()
    location = " ".join(
        p for p in [job_detail.get("addressRegion") or "", job_detail.get("addressDetail") or ""] if p
    ).strip()

    desc = strip_html_and_compact(job_detail.get("jobDescription") or "")
    other_req = strip_html_and_compact(condition.get("other") or "")
    skills = [s.get("description") for s in (condition.get("skill") or []) if isinstance(s, dict) and s.get("description")]
    specialties = [
        s.get("description") for s in (condition.get("specialty") or []) if isinstance(s, dict) and s.get("description")
    ]
    remote_desc = (job_detail.get("remoteWork") or {}).get("description") or job_detail.get("remoteWorkType") or ""

    req_meta = " | ".join(
        p
        for p in [
            f"經歷:{condition.get('workExp')}" if condition.get("workExp") else "",
            f"學歷:{condition.get('edu')}" if condition.get("edu") else "",
            f"技能:{', '.join(skills)}" if skills else "",
            f"工具:{', '.join(specialties)}" if specialties else "",
            f"遠端:{remote_desc}" if remote_desc else "",
        ]
        if p
    )

    welfare_tags = ", ".join(welfare.get("tag") or []) if isinstance(welfare.get("tag"), list) else ""
    welfare_text = strip_html_and_compact(welfare.get("welfare") or "")
    welfare_line = " / ".join(p for p in [welfare_tags, welfare_text] if p)

    parts = []
    if desc:
        parts.append(f"【工作內容】\n{desc}")
    if req_meta:
        parts.append(f"【條件要求】\n{req_meta}")
    if other_req:
        parts.append(f"【其他條件】\n{other_req}")
    if welfare_line:
        parts.append(f"【福利制度】\n{welfare_line}")
    jd_text = "\n\n".join(parts)[:24000]

    work_mode = _infer_work_mode(f"{remote_desc} {role} {desc} {other_req} {welfare_line}")

    result: dict[str, Any] = {
        "ok": True,
        "closed": False,
        "source": "104",
        "region": "TW",
        "visa": "Local (TW)",
        "jobId": clean_id,
        "link": referer_url,
        "company": company,
        "role": role,
        "rawSalary": raw_salary,
        "location": location,
        "workMode": work_mode,
        "jdText": jd_text,
    }
    if include_analysis and apply_analysis is not None:
        result["apply_analysis"] = apply_analysis
    return result


async def fetch_greenhouse_job(url: str) -> dict[str, Any]:
    parsed = urlparse(url)
    segments = [s for s in parsed.path.split("/") if s]
    qs = parse_qs(parsed.query)

    slug = ""
    job_id = ""

    if segments and segments[0].lower() == "embed":
        slug = (qs.get("for") or [""])[0].lower()
    elif segments:
        slug = segments[0].lower()

    m = re.search(r"/jobs/(\d+)", parsed.path, re.IGNORECASE)
    if m:
        job_id = m.group(1)
    elif qs.get("gh_jid"):
        job_id = qs["gh_jid"][0]

    if slug and job_id:
        api_url = f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs/{job_id}"
        async with httpx.AsyncClient(follow_redirects=True, timeout=30.0) as client:
            res = await client.get(api_url, headers={"User-Agent": USER_AGENT})
        if res.status_code == 200:
            data = res.json()
            role = str(data.get("title") or "").strip()
            location = str((data.get("location") or {}).get("name") or "").strip()
            raw_content = html.unescape(str(data.get("content") or ""))
            desc = strip_html_and_compact(raw_content)[:24000]
            company = "Appier" if slug == "appier" else slug.replace("-", " ").title()
            region = _infer_region(location, role)
            work_mode = _infer_work_mode(f"{location} {desc}")
            visa = _infer_visa(region, desc)
            canonical = f"https://job-boards.greenhouse.io/{slug}/jobs/{job_id}"
            return {
                "ok": True,
                "closed": False,
                "source": "Appier Careers" if slug == "appier" else "Greenhouse",
                "region": region,
                "visa": visa,
                "link": canonical,
                "company": company,
                "role": role,
                "rawSalary": "",
                "location": location,
                "workMode": work_mode,
                "jdText": f"Location: {location}\n\n{desc}" if location else desc,
            }

    return await fetch_generic_html_job(url)


def _parse_workday_cxs_url(url: str) -> tuple[str, str, str, str] | None:
    """Extract (host, tenant, site, job_path) from a Workday job URL."""
    parsed = urlparse(url)
    host = parsed.netloc.lower()
    if not host.endswith(".myworkdayjobs.com"):
        return None
    tenant = host.split(".")[0]
    segments = [s for s in parsed.path.split("/") if s]
    try:
        job_idx = next(i for i, s in enumerate(segments) if s.lower() == "job")
    except StopIteration:
        return None
    if job_idx < 1:
        return None
    # Patterns: /en-US/<site>/job/... or /<site>/job/...
    site = segments[job_idx - 1]
    job_path = "/" + "/".join(segments[job_idx:])
    return host, tenant, site, job_path


async def fetch_workday_job(url: str) -> dict[str, Any]:
    parsed_info = _parse_workday_cxs_url(url)
    if parsed_info:
        host, tenant, site, job_path = parsed_info
        cxs_url = f"https://{host}/wday/cxs/{tenant}/{site}{job_path}"
        async with httpx.AsyncClient(follow_redirects=True, timeout=30.0) as client:
            res = await client.get(
                cxs_url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Accept": "application/json",
                    "Referer": url,
                },
            )
        if res.status_code == 404:
            return {
                "ok": True,
                "closed": True,
                "source": "Trend Micro Careers" if host.startswith("trendmicro.") else "Workday",
                "link": url.split("?")[0].rstrip("/"),
                "message": "Workday job posting returned HTTP 404 (likely closed).",
            }
        if res.status_code == 200:
            payload = res.json()
            info = payload.get("jobPostingInfo") if isinstance(payload, dict) else None
            if isinstance(info, dict):
                role = str(info.get("title") or "").strip()
                primary_loc = str(info.get("location") or "").strip()
                extra_locs = [str(x).strip() for x in (info.get("additionalLocations") or []) if x]
                location = "; ".join(dict.fromkeys([p for p in [primary_loc, *extra_locs] if p]))
                desc = strip_html_and_compact(str(info.get("jobDescription") or ""))[:24000]
                is_trend = host.startswith("trendmicro.")
                company = "TrendAI (Trend Micro)" if is_trend else tenant.replace("-", " ").title()
                source = "Trend Micro Careers" if is_trend else "Workday"
                region = _infer_region(location, f"{role} {desc[:600]}")
                work_mode = _infer_work_mode(f"{location} {info.get('remoteType') or ''} {desc}")
                visa = _infer_visa(region, desc)
                return {
                    "ok": True,
                    "closed": False,
                    "source": source,
                    "region": region,
                    "visa": visa,
                    "link": url.split("?")[0].rstrip("/"),
                    "company": company,
                    "role": role,
                    "rawSalary": "",
                    "location": location,
                    "workMode": work_mode,
                    "jdText": f"Location: {location}\n\n{desc}" if location else desc,
                }

    return await fetch_generic_html_job(url)


async def fetch_yourator_job(url: str) -> dict[str, Any]:
    result = await fetch_generic_html_job(url)
    result["source"] = "Yourator"
    if not result.get("region") or result["region"] == "EU":
        if not result.get("location") or _is_taiwan_location(result.get("location", "")):
            result["region"] = "TW"
            result["visa"] = "Local (TW)"
    return result


def _find_cake_job_detail(next_data: dict[str, Any]) -> dict[str, Any] | None:
    stack: list[Any] = [next_data.get("props", {}).get("pageProps", next_data)]
    while stack:
        node = stack.pop()
        if isinstance(node, list):
            for elem in node:
                if isinstance(elem, (dict, list)):
                    stack.append(elem)
        elif isinstance(node, dict):
            if node.get("title") and (node.get("description") or node.get("requirements")):
                return node
            for val in node.values():
                if isinstance(val, (dict, list)):
                    stack.append(val)
    return None


async def fetch_cake_job(url: str) -> dict[str, Any]:
    async with httpx.AsyncClient(follow_redirects=True, timeout=30.0) as client:
        res = await client.get(
            url,
            headers={
                "User-Agent": USER_AGENT,
                "Accept-Language": "zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7",
            },
        )
    if res.status_code == 404:
        return {
            "ok": True,
            "closed": True,
            "source": "Cake",
            "link": url.split("?")[0].rstrip("/"),
            "message": "Cake job posting returned HTTP 404 (likely closed).",
        }
    if res.status_code == 403 and (
        res.headers.get("cf-mitigated") == "challenge" or "Just a moment..." in res.text
    ):
        return {
            "ok": False,
            "source": "Cake",
            "link": url.split("?")[0].rstrip("/"),
            "error": "Cake (cake.me) is gated by a Cloudflare browser verification challenge and cannot be fetched over bare HTTP.",
        }
    res.raise_for_status()
    soup = BeautifulSoup(res.text, "html.parser")
    script = soup.find("script", id="__NEXT_DATA__")
    if script and script.string:
        try:
            next_data = json.loads(script.string)
            detail = _find_cake_job_detail(next_data) if isinstance(next_data, dict) else None
        except json.JSONDecodeError:
            detail = None
        if detail:
            role = str(detail.get("title") or "").strip()
            page_obj = detail.get("page") if isinstance(detail.get("page"), dict) else {}
            company_obj = detail.get("company") if isinstance(detail.get("company"), dict) else {}
            company = str(page_obj.get("name") or company_obj.get("name") or detail.get("company_name") or "").strip()
            raw_locs = detail.get("location_list") or detail.get("locations") or []
            location = "; ".join(str(x) for x in raw_locs if x) if isinstance(raw_locs, list) else str(raw_locs or "")
            raw_salary = ""
            if detail.get("salary_min") or detail.get("salary_max"):
                cur = detail.get("salary_currency") or "TWD"
                stype = detail.get("salary_type") or ""
                raw_salary = f"{cur} {detail.get('salary_min') or ''}~{detail.get('salary_max') or ''} {stype}".strip()
            parts = []
            desc = strip_html_and_compact(str(detail.get("description") or ""))
            reqs = strip_html_and_compact(str(detail.get("requirements") or ""))
            if desc:
                parts.append(f"【工作內容】\n{desc}")
            if reqs:
                parts.append(f"【條件要求】\n{reqs}")
            jd_text = "\n\n".join(parts)[:24000]
            region = _infer_region(location, f"{role} {jd_text[:600]}")
            work_mode = _infer_work_mode(f"{location} {role} {jd_text}")
            visa = _infer_visa(region, jd_text)
            return {
                "ok": True,
                "closed": False,
                "source": "Cake",
                "region": region,
                "visa": visa,
                "link": url.split("?")[0].rstrip("/"),
                "company": company,
                "role": role,
                "rawSalary": raw_salary,
                "location": location,
                "workMode": work_mode,
                "jdText": jd_text,
            }

    result = await fetch_generic_html_job(url)
    result["source"] = "Cake"
    return result


def _extract_json_ld_job(soup: BeautifulSoup) -> dict[str, Any] | None:
    for script in soup.find_all("script", attrs={"type": "application/ld+json"}):
        try:
            parsed = json.loads(script.string or script.get_text() or "")
        except json.JSONDecodeError:
            continue
        items = (
            parsed
            if isinstance(parsed, list)
            else parsed.get("@graph", [parsed])
            if isinstance(parsed, dict)
            else []
        )
        for item in items:
            if not isinstance(item, dict):
                continue
            item_type = item.get("@type")
            if item_type == "JobPosting" or (isinstance(item_type, list) and "JobPosting" in item_type):
                return item
    return None


async def fetch_generic_html_job(url: str) -> dict[str, Any]:
    parsed = urlparse(url)
    host = parsed.netloc.lower()

    async with httpx.AsyncClient(follow_redirects=True, timeout=30.0) as client:
        res = await client.get(
            url,
            headers={
                "User-Agent": USER_AGENT,
                "Accept-Language": "zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7",
            },
        )
    res.raise_for_status()
    soup = BeautifulSoup(res.text, "html.parser")
    json_ld = _extract_json_ld_job(soup)

    role = ""
    company = ""
    location = ""
    raw_salary = ""
    desc = ""

    if json_ld:
        role = str(json_ld.get("title") or "").strip()
        org = json_ld.get("hiringOrganization")
        if isinstance(org, dict):
            company = str(org.get("name") or "").strip()
        loc = json_ld.get("jobLocation")
        loc_list = loc if isinstance(loc, list) else ([loc] if loc else [])
        loc_parts = []
        for item in loc_list:
            if isinstance(item, str):
                loc_parts.append(item.strip())
            elif isinstance(item, dict):
                addr = item.get("address")
                if isinstance(addr, str):
                    loc_parts.append(addr.strip())
                elif isinstance(addr, dict):
                    joined = ", ".join(
                        str(addr.get(k) or "").strip()
                        for k in ("addressLocality", "addressRegion", "addressCountry")
                        if addr.get(k)
                    )
                    if joined:
                        loc_parts.append(joined)
        location = "; ".join(dict.fromkeys(loc_parts))
        if isinstance(json_ld.get("description"), str):
            desc = strip_html_and_compact(html.unescape(json_ld["description"]))

    if not role:
        h1 = soup.find("h1")
        role = h1.get_text(" ", strip=True) if h1 else (soup.title.get_text(" ", strip=True) if soup.title else "")

    if not desc:
        for tag in soup(["script", "style", "noscript", "nav", "footer"]):
            tag.decompose()
        main = soup.find("main") or soup.find("article") or soup.body
        desc = re.sub(r"\n{3,}", "\n\n", main.get_text("\n", strip=True)) if main else ""

    source = "Web"
    if "google.com" in host and "/careers/" in parsed.path:
        source = "Google Careers"
        company = company or "Google"
    elif host.endswith(".myworkdayjobs.com"):
        if host.startswith("trendmicro."):
            source = "Trend Micro Careers"
            company = company or "TrendAI (Trend Micro)"
        else:
            source = "Workday"
            company = company or host.split(".")[0].title()

    region = _infer_region(location, f"{role} {desc[:600]}")
    work_mode = _infer_work_mode(f"{location} {desc}")
    visa = _infer_visa(region, desc)

    canonical = url.split("?")[0].rstrip("/")
    note = ""
    if len(desc) < 200:
        note = (
            "Page appears heavily client-side rendered; very little JD text was extracted via HTTP. "
            "Use the Chrome extension's 'Queue for MCP' button on this page to send the rendered JD to the Sheet."
        )

    result: dict[str, Any] = {
        "ok": True,
        "closed": False,
        "source": source,
        "region": region,
        "visa": visa,
        "link": canonical,
        "company": company,
        "role": role,
        "rawSalary": raw_salary,
        "location": location,
        "workMode": work_mode,
        "jdText": desc[:24000],
    }
    if note:
        result["warning"] = note
    return result


async def fetch_job_posting(url: str, include_analysis: bool = True) -> dict[str, Any]:
    """Dispatch a job URL to the best site-specific fetcher."""
    raw_url = (url or "").strip()
    if not raw_url:
        raise ValueError("URL is required")

    # Allow bare 104 job IDs (e.g., "7abc1")
    if re.fullmatch(r"[a-zA-Z0-9]{4,12}", raw_url):
        return await fetch_104_job(raw_url, include_analysis=include_analysis)

    parsed = urlparse(raw_url)
    host = parsed.netloc.lower()

    if host in ("www.104.com.tw", "104.com.tw") or host.endswith(".104.com.tw"):
        m = re.search(r"/job/([a-zA-Z0-9]+)", parsed.path)
        if m:
            return await fetch_104_job(m.group(1), include_analysis=include_analysis)

    if "greenhouse.io" in host:
        return await fetch_greenhouse_job(raw_url)

    if host.endswith(".myworkdayjobs.com"):
        return await fetch_workday_job(raw_url)

    if "yourator.co" in host:
        return await fetch_yourator_job(raw_url)

    if "cake.me" in host or "cakeresume.com" in host:
        return await fetch_cake_job(raw_url)

    return await fetch_generic_html_job(raw_url)


async def fetch_job_postings_batch(
    urls: list[str],
    include_analysis: bool = True,
    max_urls: int = MAX_BATCH_FETCH_URLS,
) -> dict[str, Any]:
    """Fetch up to `max_urls` job postings concurrently using bounded concurrency and shared 104 session."""
    clean_urls = list(dict.fromkeys(str(u).strip() for u in (urls or []) if u and str(u).strip()))
    if not clean_urls:
        return {
            "ok": True,
            "requested": 0,
            "fetched": 0,
            "succeeded": 0,
            "closed": 0,
            "failed": 0,
            "truncated": 0,
            "results": [],
        }

    cap = max(1, min(int(max_urls), MAX_BATCH_FETCH_URLS))
    batch_urls = clean_urls[:cap]
    truncated = max(0, len(clean_urls) - len(batch_urls))

    # Non-104 boards share a gentle batch semaphore; 104 URLs additionally funnel through http_104's Semaphore(1).
    batch_sem = asyncio.Semaphore(5)

    async def _fetch_one(target: str) -> dict[str, Any]:
        async with batch_sem:
            try:
                return await fetch_job_posting(target, include_analysis=include_analysis)
            except Exception as exc:
                status_code = getattr(getattr(exc, "response", None), "status_code", None)
                return {
                    "ok": False,
                    "closed": False,
                    "link": target,
                    "error": f"{type(exc).__name__}: {exc}",
                    "status_code": status_code,
                }

    results = list(await asyncio.gather(*(_fetch_one(u) for u in batch_urls)))
    closed = sum(1 for r in results if r.get("ok") and r.get("closed"))
    succeeded = sum(1 for r in results if r.get("ok") and not r.get("closed"))
    failed = sum(1 for r in results if not r.get("ok"))

    return {
        "ok": True,
        "requested": len(clean_urls),
        "fetched": len(batch_urls),
        "succeeded": succeeded,
        "closed": closed,
        "failed": failed,
        "truncated": truncated,
        "results": results,
    }
