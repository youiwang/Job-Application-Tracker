"""Company research & employee-perspective health check helpers.

Combines:
1. 104 Company Profile API (`/api/companies/<custNo>/content`): official website, business scope,
   company intro, main products/services, welfare table (for cross-checking against employee reports),
   industry, capital, and headcount.
2. Official website crawler (homepage + up to 2 high-signal about/products/technology subpages)
   using fast `httpx` with automatic Playwright Persistent Context fallback for JS-rendered SPAs.
3. Focused search queries (`suggestedWebQueries`) for products/tech plus structured employee-perspective
   due diligence queries (`healthCheckWebQueries` & `healthCheckFramework`) covering labor disputes,
   employee reviews/turnover signals, real work hours & compensation, and financial fundamentals.
"""

from __future__ import annotations

import ipaddress
import re
from typing import Any
from urllib.parse import urljoin, urlparse

import httpx
from bs4 import BeautifulSoup

from browser_manager import BrowserManager, get_active_browser_manager
from http_104 import BASE_104, USER_AGENT, fetch_104_json
from job_fetcher import fetch_104_job, strip_html_and_compact

_ATS_HOSTS = (
    "104.com.tw",
    "greenhouse.io",
    "myworkdayjobs.com",
    "yourator.co",
    "cake.me",
    "cakeresume.com",
    "linkedin.com",
    "lever.co",
    "ashbyhq.com",
    "bamboohr.com",
    "smartrecruiters.com",
    "indeed.com",
    "glassdoor.com",
)

_LEGAL_SUFFIX_RE = re.compile(
    r"(?:股份有限公司|有限公司|控股公司|台灣分公司|臺灣分公司|分公司|\b(?:Taiwan\s+Branch|Inc\.?|Corp\.?|Ltd\.?|LLC|Co\.?,?\s*Ltd\.?|Pte\.?\s*Ltd\.?)\b)\s*$",
    re.IGNORECASE,
)

_GENERIC_COMPANY_TOKENS = {
    "taiwan",
    "tw",
    "taipei",
    "global",
    "group",
    "holdings",
    "holding",
    "international",
    "technology",
    "technologies",
    "tech",
    "software",
    "digital",
    "solutions",
    "services",
    "systems",
    "corp",
    "inc",
    "ltd",
    "llc",
    "co",
    "台灣",
    "臺灣",
    "台北",
    "臺北",
    "集團",
    "國際",
    "科技",
    "資訊",
    "數位",
    "軟體",
    "金融",
    "電子",
    "控股",
}

_SKIP_LINK_EXTENSIONS = (
    ".pdf",
    ".jpg",
    ".jpeg",
    ".png",
    ".gif",
    ".svg",
    ".webp",
    ".zip",
    ".mp4",
    ".mp3",
    ".doc",
    ".docx",
    ".xls",
    ".xlsx",
)

_PRODUCT_LINK_PATTERNS = (
    r"product",
    r"solution",
    r"service",
    r"platform",
    r"feature",
    r"產品",
    r"服務",
    r"解決方案",
    r"業務",
)

_ABOUT_TECH_LINK_PATTERNS = (
    r"about",
    r"company",
    r"tech",
    r"technology",
    r"engineering",
    r"ai\b",
    r"story",
    r"關於",
    r"公司簡介",
    r"品牌",
    r"技術",
    r"研發",
)

_SKIP_LINK_PATTERNS = (
    r"login",
    r"signin",
    r"signup",
    r"register",
    r"cart",
    r"checkout",
    r"privacy",
    r"terms",
    r"cookie",
    r"contact",
    r"faq",
    r"career",
    r"jobs?\b",
    r"隱私",
    r"條款",
    r"聯絡",
    r"登入",
    r"註冊",
    r"購物車",
    r"人才招募",
)


def extract_104_cust_no(url_or_id: str) -> str | None:
    """Extract a 104 company code (`custNo`) from a 104 company URL or bare code."""
    text = (url_or_id or "").strip()
    if not text:
        return None
    m = re.search(r"104\.com\.tw/company/([0-9a-zA-Z]+)(?:[/?#]|$)", text, re.IGNORECASE)
    if m:
        return m.group(1)
    return None


def short_company_name(company_name: str) -> str:
    cleaned = (company_name or "").strip()
    # Handle 104 style "Brand_LegalName"
    if "_" in cleaned:
        first = cleaned.split("_", 1)[0].strip()
        if len(first) >= 2:
            cleaned = first
    while True:
        updated = _LEGAL_SUFFIX_RE.sub("", cleaned).strip(" -_　,.")
        if updated == cleaned:
            break
        cleaned = updated
    return cleaned or (company_name or "").strip()


_short_company_name = short_company_name


def normalize_company_key(company_name: str) -> str:
    """Normalize a company name for exact comparison (lowercase, strip legal suffixes & extra whitespace)."""
    cleaned = re.sub(r"\s+", " ", (company_name or "").replace("\u3000", " ")).strip()
    while True:
        updated = _LEGAL_SUFFIX_RE.sub("", cleaned).strip(" -_,./|()（）")
        if updated == cleaned:
            break
        cleaned = updated
    return cleaned.lower()


def _extract_company_identity_tokens(company_name: str) -> set[str]:
    """Extract distinctive normalized full/segment company identifiers without generic noise."""
    raw = re.sub(r"\s+", " ", (company_name or "").replace("\u3000", " ")).strip()
    if not raw:
        return set()

    candidates: list[str] = [raw]
    # Split composite 104 / bilingual names such as "Brand_LegalName" or "TrendAI (Trend Micro)"
    parts = re.split(r"[_/|()（）]+", raw)
    candidates.extend(parts)

    tokens: set[str] = set()
    for part in candidates:
        norm = normalize_company_key(part)
        if not norm or norm in _GENERIC_COMPANY_TOKENS:
            continue
        cjk_count = len(re.findall(r"[\u4e00-\u9fff]", norm))
        alnum_count = len(re.findall(r"[a-z0-9]", norm))
        if cjk_count >= 2 or alnum_count >= 3:
            tokens.add(norm)
    return tokens


def companies_match(company_a: str, company_b: str) -> bool:
    """Return True when two company names reliably refer to the same company (safe for Sheet sync)."""
    key_a = normalize_company_key(company_a)
    key_b = normalize_company_key(company_b)
    if not key_a or not key_b:
        return False
    if key_a == key_b:
        return True
    tokens_a = _extract_company_identity_tokens(company_a)
    tokens_b = _extract_company_identity_tokens(company_b)
    return bool(tokens_a and tokens_b and (tokens_a & tokens_b))


def normalize_public_http_url(raw_url: str) -> str:
    """Validate and normalize a public http/https website URL; return '' if unsafe or invalid."""
    text = (raw_url or "").strip()
    if not text:
        return ""
    if not re.match(r"^https?://", text, re.IGNORECASE):
        if "." in text and " " not in text and not text.startswith("/"):
            text = f"https://{text}"
        else:
            return ""
    parsed = urlparse(text)
    if parsed.scheme.lower() not in ("http", "https"):
        return ""
    host = (parsed.hostname or "").lower()
    if not host or "." not in host:
        return ""
    if host in ("localhost", "localhost.localdomain") or host.endswith(".local") or host.endswith(".internal"):
        return ""
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            return ""
    except ValueError:
        pass
    return parsed.geturl()


def _is_ats_or_board_host(url: str) -> bool:
    host = (urlparse(url).hostname or "").lower()
    return any(host == ats or host.endswith(f".{ats}") for ats in _ATS_HOSTS)


def _derive_website_from_job_url(job_url: str) -> str:
    norm = normalize_public_http_url(job_url)
    if not norm or _is_ats_or_board_host(norm):
        return ""
    parsed = urlparse(norm)
    host = (parsed.hostname or "").lower()
    # Avoid generic google.com root for Google Careers
    if host in ("www.google.com", "google.com") and "/careers/" in parsed.path.lower():
        return ""
    return f"{parsed.scheme}://{parsed.netloc}/"


def _extract_page_metadata_and_text(html_text: str, rendered_text: str = "", max_chars: int = 2400) -> tuple[str, str, str]:
    """Return (title, meta_description, clean_excerpt) from HTML + optional rendered text."""
    soup = BeautifulSoup(html_text or "", "html.parser")
    title = soup.title.get_text(" ", strip=True) if soup.title else ""

    meta_desc = ""
    for attrs in (
        {"name": re.compile(r"^description$", re.IGNORECASE)},
        {"property": re.compile(r"^og:description$", re.IGNORECASE)},
    ):
        tag = soup.find("meta", attrs=attrs)
        if tag and tag.get("content"):
            meta_desc = str(tag["content"]).strip()
            break

    for noisy in soup(["script", "style", "noscript", "svg", "iframe", "header", "footer", "nav", "aside"]):
        noisy.decompose()

    main = soup.find("main") or soup.find("article") or soup.body or soup
    raw_text = main.get_text("\n", strip=True) if main else ""
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in raw_text.splitlines()]
    compact_lines: list[str] = []
    seen_lines: set[str] = set()
    for ln in lines:
        if len(ln) < 2 or ln in seen_lines:
            continue
        seen_lines.add(ln)
        compact_lines.append(ln)
    excerpt = "\n".join(compact_lines)

    if len(excerpt) < 220 and rendered_text and len(rendered_text.strip()) > len(excerpt):
        excerpt = re.sub(r"\n{3,}", "\n\n", rendered_text.strip())

    return title[:180], meta_desc[:400], excerpt[:max_chars]


def _pick_company_subpages(base_url: str, html_text: str, max_subpages: int = 2) -> list[tuple[str, str]]:
    """Find up to `max_subpages` same-site high-signal subpages (products/solutions + about/tech)."""
    if max_subpages <= 0 or not html_text:
        return []
    base_parsed = urlparse(base_url)
    base_host = (base_parsed.hostname or "").lower()
    base_norm = f"{base_parsed.scheme}://{base_parsed.netloc}{base_parsed.path.rstrip('/')}"

    soup = BeautifulSoup(html_text, "html.parser")
    product_candidates: list[tuple[int, str]] = []
    about_candidates: list[tuple[int, str]] = []
    seen: set[str] = {base_norm.lower()}

    for a in soup.find_all("a", href=True):
        href = str(a["href"]).strip()
        if not href or href.startswith(("#", "mailto:", "tel:", "javascript:")):
            continue
        abs_url = urljoin(base_url, href).split("#")[0]
        norm = normalize_public_http_url(abs_url)
        if not norm:
            continue
        parsed = urlparse(norm)
        host = (parsed.hostname or "").lower()
        if host != base_host and not host.endswith(f".{base_host}") and not base_host.endswith(f".{host}"):
            continue
        path_lower = parsed.path.lower()
        if any(path_lower.endswith(ext) for ext in _SKIP_LINK_EXTENSIONS):
            continue
        dedupe_key = f"{parsed.scheme}://{parsed.netloc}{parsed.path.rstrip('/')}".lower()
        if dedupe_key in seen:
            continue

        label = a.get_text(" ", strip=True)[:80]
        combined = f"{path_lower} {label.lower()}"
        if any(re.search(pat, combined, re.IGNORECASE) for pat in _SKIP_LINK_PATTERNS):
            continue

        # Shorter, cleaner paths generally point to top-level overview pages rather than individual SKU items
        depth_penalty = len([seg for seg in parsed.path.split("/") if seg])

        if any(re.search(pat, combined, re.IGNORECASE) for pat in _PRODUCT_LINK_PATTERNS):
            seen.add(dedupe_key)
            product_candidates.append((depth_penalty, norm))
        elif any(re.search(pat, combined, re.IGNORECASE) for pat in _ABOUT_TECH_LINK_PATTERNS):
            seen.add(dedupe_key)
            about_candidates.append((depth_penalty, norm))

    product_candidates.sort(key=lambda x: (x[0], len(x[1])))
    about_candidates.sort(key=lambda x: (x[0], len(x[1])))

    picked: list[tuple[str, str]] = []
    if product_candidates and len(picked) < max_subpages:
        picked.append(("products_or_solutions", product_candidates[0][1]))
    if about_candidates and len(picked) < max_subpages:
        picked.append(("about_or_tech", about_candidates[0][1]))

    # Fill remaining slot if one category had multiple candidates and the other was empty
    for cat, pool in (("products_or_solutions", product_candidates[1:]), ("about_or_tech", about_candidates[1:])):
        for _, u in pool:
            if len(picked) >= max_subpages:
                break
            picked.append((cat, u))
    return picked[:max_subpages]


async def _fetch_html_with_fallback(
    url: str,
    *,
    browser_manager: BrowserManager | None = None,
    timeout: float = 12.0,
) -> tuple[bool, str, str, str, str, str | None]:
    """Fetch a webpage via httpx with Playwright fallback on 403/429/errors/sparse SPA HTML.

    Returns (ok, final_url, html_text, rendered_text, via, error).
    """
    active_browser = browser_manager if browser_manager is not None else get_active_browser_manager()
    res: httpx.Response | None = None
    http_err: str | None = None

    try:
        async with httpx.AsyncClient(follow_redirects=True, timeout=timeout) as client:
            res = await client.get(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                    "Accept-Language": "zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7",
                },
            )
    except httpx.HTTPError as exc:
        http_err = f"{type(exc).__name__}: {exc}"

    need_browser = False
    if res is None:
        need_browser = True
    elif res.status_code in (403, 429, 503):
        need_browser = True
        http_err = f"HTTP {res.status_code}"
    elif res.status_code >= 400:
        return False, url, "", "", "httpx", f"HTTP {res.status_code}"
    else:
        _, _, probe_excerpt = _extract_page_metadata_and_text(res.text, max_chars=500)
        if len(probe_excerpt) < 220:
            need_browser = True

    if need_browser and active_browser is not None:
        page_res = await active_browser.fetch_page(url, scroll=True, timeout_ms=int(max(10.0, timeout) * 1000))
        if page_res.ok:
            return True, page_res.final_url or url, page_res.html, page_res.text, "playwright", None
        if res is not None and res.status_code == 200:
            return True, str(res.url), res.text, "", "httpx", None
        return False, url, "", "", "playwright", page_res.error or http_err or "Browser fetch failed"

    if res is not None and res.status_code < 400:
        return True, str(res.url), res.text, "", "httpx", None
    return False, url, "", "", "httpx", http_err or "HTTP fetch failed"


async def fetch_104_company_profile(
    cust_no: str,
    *,
    browser_manager: BrowserManager | None = None,
) -> dict[str, Any]:
    """Fetch structured company intro, products/services, and official website from 104."""
    clean_no = (cust_no or "").strip()
    if not clean_no:
        return {"ok": False, "error": "Missing 104 custNo."}

    company_page_url = f"{BASE_104}/company/{clean_no}"
    api_url = f"{BASE_104}/api/companies/{clean_no}/content"
    res = await fetch_104_json(
        api_url,
        referer=company_page_url,
        timeout=12.0,
        max_retries=1,
        total_timeout=22.0,
        browser_manager=browser_manager,
    )
    if not res.ok:
        return {
            "ok": False,
            "custNo": clean_no,
            "company104Url": company_page_url,
            "error": res.error or f"104 company profile fetch failed (HTTP {res.status_code})",
        }

    payload = res.data
    d = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(d, dict) or not d:
        return {
            "ok": False,
            "custNo": clean_no,
            "company104Url": company_page_url,
            "error": "104 company profile payload was empty.",
        }

    website = normalize_public_http_url(str(d.get("custLink") or ""))
    welfare_tags: list[str] = []
    seen_tags: set[str] = set()
    for tag_field in ("legalTagNames", "tagNames"):
        raw_tags = d.get(tag_field)
        if isinstance(raw_tags, list):
            for item in raw_tags:
                tag = str(item or "").strip()
                if tag and tag not in seen_tags:
                    seen_tags.add(tag)
                    welfare_tags.append(tag)
                    if len(welfare_tags) >= 20:
                        break
        if len(welfare_tags) >= 20:
            break

    out: dict[str, Any] = {
        "ok": True,
        "custNo": clean_no,
        "company104Url": company_page_url,
        "company": str(d.get("custName") or "").strip(),
        "industry": str(d.get("industryDesc") or "").strip(),
        "businessScope": strip_html_and_compact(str(d.get("indcat") or ""))[:600],
        "employees": str(d.get("empNo") or "").strip(),
        "capital": str(d.get("capital") or "").strip(),
        "website": website,
        "profile": strip_html_and_compact(str(d.get("profile") or ""))[:2000],
        "products": strip_html_and_compact(str(d.get("product") or ""))[:2000],
        "management": strip_html_and_compact(str(d.get("management") or ""))[:800],
        "welfare": strip_html_and_compact(str(d.get("welfare") or ""))[:1500],
    }
    if welfare_tags:
        out["welfareTags"] = welfare_tags
    address = str(d.get("address") or "").strip()
    if address:
        out["address"] = address
    if res.via and res.via != "httpx":
        out["fetchedVia"] = res.via
    return out


async def fetch_official_website_summary(
    website_url: str,
    *,
    max_subpages: int = 2,
    browser_manager: BrowserManager | None = None,
) -> dict[str, Any]:
    """Fetch a company's official website homepage plus up to `max_subpages` about/product/tech pages."""
    norm_url = normalize_public_http_url(website_url)
    if not norm_url:
        return {"ok": False, "website": website_url, "error": "Invalid or non-public official website URL."}

    ok, final_url, html_text, rendered_text, via, err = await _fetch_html_with_fallback(
        norm_url,
        browser_manager=browser_manager,
        timeout=12.0,
    )
    if not ok:
        return {
            "ok": False,
            "website": norm_url,
            "fetchedVia": via,
            "error": err or "Failed to load official website.",
        }

    home_title, meta_desc, home_excerpt = _extract_page_metadata_and_text(
        html_text, rendered_text=rendered_text, max_chars=2400
    )
    pages: list[dict[str, Any]] = [
        {
            "category": "home",
            "url": final_url,
            "title": home_title,
            "excerpt": home_excerpt,
        }
    ]
    used_via = {via}

    subpages = _pick_company_subpages(final_url, html_text, max_subpages=max(0, min(int(max_subpages), 3)))
    for category, sub_url in subpages:
        sub_ok, sub_final, sub_html, sub_rendered, sub_via, _ = await _fetch_html_with_fallback(
            sub_url,
            browser_manager=browser_manager,
            timeout=10.0,
        )
        if not sub_ok:
            continue
        sub_title, _, sub_excerpt = _extract_page_metadata_and_text(
            sub_html, rendered_text=sub_rendered, max_chars=1800
        )
        if len(sub_excerpt) < 60:
            continue
        used_via.add(sub_via)
        pages.append(
            {
                "category": category,
                "url": sub_final,
                "title": sub_title,
                "excerpt": sub_excerpt,
            }
        )

    return {
        "ok": True,
        "website": final_url,
        "title": home_title,
        "metaDescription": meta_desc,
        "fetchedVia": "playwright" if "playwright" in used_via else "httpx",
        "pagesFetched": len(pages),
        "pages": pages,
    }


def build_company_web_search_queries(company_name: str, role: str = "") -> list[str]:
    """Return 2-3 focused web/Google search queries for AI clients with built-in web search."""
    short_name = short_company_name(company_name)
    if not short_name:
        return []
    queries = [
        f'"{short_name}" 產品 業務 服務 官網',
        f'"{short_name}" 技術 架構 工程 blog OR product OR AI',
    ]
    clean_role = (role or "").strip()
    if clean_role:
        queries.append(f'"{short_name}" {clean_role[:40]}')
    return queries


def build_health_check_web_queries(
    company_name: str,
    *,
    legal_name: str = "",
    region: str = "TW",
) -> dict[str, list[str]]:
    """Return 4-pillar employee-perspective due diligence web queries (labor, reviews, hours/comp, fundamentals)."""
    short_name = short_company_name(company_name)
    clean_legal = (legal_name or company_name or "").strip()
    if not short_name and not clean_legal:
        return {}

    primary = short_name or clean_legal
    legal_target = clean_legal or primary
    norm_region = (region or "TW").strip().upper()

    if norm_region != "TW":
        return {
            "labor_disputes": [
                f'"{primary}" layoffs OR WARN OR labor violation OR lawsuit',
            ],
            "employee_reviews": [
                f'"{primary}" Glassdoor OR Blind engineering culture turnover review',
            ],
            "hours_and_comp": [
                f'"{primary}" levels.fyi OR Glassdoor compensation WLB hours',
            ],
            "company_fundamentals": [
                f'"{primary}" revenue earnings funding layoffs financial outlook',
            ],
        }

    return {
        "labor_disputes": [
            f'"{legal_target}" 違反勞動法令 OR 勞基法 OR 裁罰 site:announcement.mol.gov.tw OR 勞動部',
            f'"{primary}" 勞資糾紛 OR 欠薪 OR 資遣 OR 裁員 OR 違法',
        ],
        "employee_reviews": [
            f'"{primary}" 面試趣 OR GoodJob 評價 年資 流動率',
            f'"{primary}" site:ptt.cc (Soft_Job OR Tech_Job OR Salary) 評價 OR 心得',
        ],
        "hours_and_comp": [
            f'"{primary}" 比薪水 OR GoodJob OR 面試趣 工時 加班 薪資 年薪',
            f'"{primary}" 教育訓練 OR 福利 OR 調薪 心得',
        ],
        "company_fundamentals": [
            f'"{primary}" 營收 EPS 毛利率 財報 OR 興櫃 OR 上市櫃 OR 轉投資',
            f'"{primary}" 募資 OR 獲利 OR 虧損 OR 裁員 OR 組織調整 新聞',
        ],
    }


def build_health_check_framework(company_name: str = "", *, region: str = "TW") -> dict[str, Any]:
    """Return structured employee-perspective due diligence checklist and AJ-column formatting template."""
    return {
        "company": (company_name or "").strip(),
        "region": (region or "TW").strip().upper() or "TW",
        "targetColumn": "AJ (companyHealth / 公司體檢)",
        "trafficLights": {
            "🟢": "體質與員工口碑俱佳（無重大違法、工時/待遇合理、成長與評價正向）",
            "🟡": "合法穩定但有明顯短板，或樣本偏小／資訊有限（需面試再驗證）",
            "🔴": "重大勞資違法／欠薪裁員風險，或高壓血汗／嚴重毒文化紅旗",
        },
        "cellTemplate": (
            "🟢/🟡/🔴 [總結] 一句話定位（含樣本量與離職者視角提醒）\n"
            "[勞資] 近3年勞動法令違規次數（勞基法/性平法/就服法）與裁罰/欠薪/爭議新聞\n"
            "[評價] 面試趣/GoodJob/PTT/Glassdoor 綜合分數（對照全站）、關鍵細項與平均在職年資（流動率訊號）\n"
            "[工時薪資] 日/週均工時、加班頻率、實報薪資樣本（標註職稱與年份）與福利表落差\n"
            "[體質] 上市櫃/興櫃/母公司背景、成立年份、近期營收/EPS/毛利率或募資與成長趨勢"
        ),
        "calibrationGuidance": (
            "若實查後的員工評價、流動率、加班或福利落差與原本僅憑 JD 預估的 scoreCult (S 欄) / qolMod (T 欄) 有明顯差異，"
            "請透過 record_company_health_check 一併校準並寫入 AJ 欄（同公司多職缺會自動同步 companyHealth；"
            "若同公司同時有 Onsite 與 Hybrid 職缺，qolMod 預設僅更新指定列以免誤蓋工作型態加分）。"
        ),
        "truthfulnessRules": (
            "嚴禁捏造分數、工時、年資或財報數字；查無公開紀錄或樣本偏小（例如僅 3 則）時必須明確標註，"
            "並註明評價可能偏向離職者視角；絕不繞過登入牆或 CAPTCHA。"
        ),
    }


async def research_company_profile(
    company_name: str = "",
    *,
    job_url: str = "",
    company_url: str = "",
    cust_no_104: str = "",
    role: str = "",
    region: str = "TW",
    include_website: bool = True,
    include_health_check: bool = True,
    max_subpages: int = 2,
    browser_manager: BrowserManager | None = None,
) -> dict[str, Any]:
    """Gather company business scope, products, 104 welfare, official website, and employee health check queries."""
    warnings: list[str] = []
    sources_used: list[str] = []
    resolved_company = (company_name or "").strip()
    resolved_cust_no = (cust_no_104 or "").strip() or extract_104_cust_no(company_url) or extract_104_cust_no(job_url) or ""

    # If given a 104 job URL / ID without cust_no_104, pull job header to discover custNo
    if not resolved_cust_no and job_url:
        raw_j = job_url.strip()
        m_104_job = re.search(r"104\.com\.tw/job/([0-9a-zA-Z]+)", raw_j, re.IGNORECASE)
        bare_104 = raw_j if re.fullmatch(r"[0-9a-zA-Z]{4,12}", raw_j) else ""
        job_id_104 = m_104_job.group(1) if m_104_job else bare_104
        if job_id_104:
            try:
                job_info = await fetch_104_job(
                    job_id_104,
                    include_analysis=False,
                    browser_manager=browser_manager,
                )
                if job_info.get("ok") and not job_info.get("closed"):
                    resolved_cust_no = str(job_info.get("custNo") or "").strip() or (
                        extract_104_cust_no(str(job_info.get("custUrl") or "")) or ""
                    )
                    if not resolved_company and job_info.get("company"):
                        resolved_company = str(job_info["company"]).strip()
            except Exception as exc:
                warnings.append(f"Could not resolve 104 company ID from job URL ({type(exc).__name__}: {exc})")

    company_104: dict[str, Any] | None = None
    discovered_website = ""
    if resolved_cust_no:
        company_104 = await fetch_104_company_profile(resolved_cust_no, browser_manager=browser_manager)
        if company_104.get("ok"):
            sources_used.append("104_company_profile")
            if not resolved_company and company_104.get("company"):
                resolved_company = str(company_104["company"]).strip()
            discovered_website = str(company_104.get("website") or "").strip()
        else:
            warnings.append(f"104 company profile unavailable: {company_104.get('error')}")

    explicit_site = ""
    if company_url and not extract_104_cust_no(company_url):
        explicit_site = normalize_public_http_url(company_url)
    target_website = explicit_site or discovered_website or _derive_website_from_job_url(job_url)

    website_research: dict[str, Any] | None = None
    if include_website and target_website:
        website_research = await fetch_official_website_summary(
            target_website,
            max_subpages=max_subpages,
            browser_manager=browser_manager,
        )
        if website_research.get("ok"):
            sources_used.append("official_website")
        else:
            warnings.append(f"Official website fetch failed ({target_website}): {website_research.get('error')}")
    elif include_website and not target_website:
        warnings.append(
            "No official website URL was found automatically; use suggestedWebQueries with web/Google search "
            "or pass `company_url` directly."
        )

    queries = build_company_web_search_queries(resolved_company, role=role)
    legal_name = ""
    if isinstance(company_104, dict) and company_104.get("ok"):
        legal_name = str(company_104.get("company") or "").strip()
    health_queries = (
        build_health_check_web_queries(resolved_company, legal_name=legal_name, region=region)
        if include_health_check and resolved_company
        else {}
    )
    ok = bool(sources_used) or bool(queries) or bool(health_queries)

    result: dict[str, Any] = {
        "ok": ok,
        "company": resolved_company,
        "officialWebsite": target_website,
        "sourcesUsed": sources_used,
        "suggestedWebQueries": queries,
    }
    if include_health_check and resolved_company:
        result["healthCheckWebQueries"] = health_queries
        result["healthCheckFramework"] = build_health_check_framework(resolved_company, region=region)
    if company_104 is not None:
        result["company104"] = company_104
    if website_research is not None:
        result["websiteResearch"] = website_research
    if warnings:
        result["warnings"] = warnings
    return result
