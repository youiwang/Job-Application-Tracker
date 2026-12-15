"""Job Application Tracker MCP Server (MCP SDK v2 over stdio).

Works with Antigravity, Claude Desktop, Claude Code, Cursor, and any MCP client.
Never prints to stdout (reserved for MCP JSON-RPC framing).
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from dataclasses import dataclass
import json
import sys
from datetime import datetime
from typing import TYPE_CHECKING, Any

from mcp.server.mcpserver import Context, MCPServer

from browser_manager import (
    BrowserManager,
    get_active_browser_manager,
    set_active_browser_manager,
)
from company_research import companies_match, research_company_profile
from config_loader import (
    load_candidate_profile,
    load_config,
    load_cover_letter_voice,
    load_evidence_bank,
    load_scoring_rubric,
    load_search_config,
    load_tailoring_candidate_context,
)
from gas_client import AppsScriptClient
from http_104 import aclose_104_session
from job_applier import (
    apply_to_jobs_batch_flow,
    apply_to_single_job,
    get_default_apply_mode,
    save_104_jobs_to_jobstore_flow,
)
from job_fetcher import (
    compute_score_and_tier,
    fetch_job_posting as fetch_job_posting_from_web,
    fetch_job_postings_batch as fetch_job_postings_batch_from_web,
    normalize_job_url,
)
from job_finder import SUPPORTED_SOURCES, find_jobs_across_sources
from tailoring import (
    build_104_apply_url,
    extract_tracked_job_fields,
    match_tracked_jobs,
    parse_job_url_or_104_id,
    save_confirmed_evidence_entry,
    save_tailoring_draft_file,
    sync_candidate_profile_files,
)

if TYPE_CHECKING:
    from playwright.async_api import BrowserContext


@dataclass
class AppContext:
    browser_manager: BrowserManager
    browser_context: BrowserContext | None = None


@asynccontextmanager
async def app_lifespan(server: MCPServer):
    """Launch one shared Playwright Persistent Context on server startup and close cleanly on shutdown."""
    manager = BrowserManager.from_env()
    await manager.start()
    set_active_browser_manager(manager)
    try:
        yield AppContext(browser_manager=manager, browser_context=manager.context)
    finally:
        set_active_browser_manager(None)
        await manager.stop()
        await aclose_104_session()


def _resolve_browser_manager(ctx: Context | None) -> BrowserManager | None:
    """Resolve the lifespan-managed BrowserManager from MCP Context (or active singleton fallback)."""
    if ctx is not None:
        try:
            lifespan_ctx = ctx.request_context.lifespan_context
            if isinstance(lifespan_ctx, AppContext):
                return lifespan_ctx.browser_manager
            mgr = getattr(lifespan_ctx, "browser_manager", None)
            if isinstance(mgr, BrowserManager):
                return mgr
        except Exception:
            pass
    return get_active_browser_manager()


mcp = MCPServer(
    "job-application-tracker",
    lifespan=app_lifespan,
    instructions=(
        "Automates job discovery, fit-checking, and logging in Google Sheets via Apps Script. "
        "Runs a shared Playwright Persistent Context (async_api) in server lifespan as an automatic fallback "
        "for anti-bot HTTP 403s and JS-rendered job pages; inspect state with get_browser_status, "
        "and open a visible warmup/login window without profile lock conflicts via warmup_browser (or toggle headless via set_browser_mode). "
        "To discover new untracked jobs across 104, Greenhouse, Workday, Google Careers, Yourator, and Cake, "
        "call get_search_config and find_jobs (which deduplicates against Google Sheets by default). "
        "Before scoring any job, call get_candidate_profile and get_scoring_rubric so scores match the exact rubric. "
        "Fetch full JDs with fetch_job_posting (or fetch_job_postings_batch for up to 15 URLs at once), "
        "and write results back via save_job or batch_upsert_jobs. "
        "To score jobs queued from the Chrome extension's MCP Mode, call list_jobs(unscored_only=True, include_details=True). "
        "For resume & cover letter tailoring, call get_tailoring_context (optionally with include_company_research=True "
        "or research_company to inspect 104 company info/welfare + official website products/tech + employee health-check queries), "
        "persist confirmed interview facts via save_confirmed_evidence, save approved packs via save_tailoring_draft, and log cvVersion via record_tailoring_result. "
        "For employee-perspective company due diligence (labor law violations, reviews/turnover, real hours/comp vs welfare table, financial fundamentals), "
        "use research_company(include_health_check=True) + built-in web search and persist structured 5-section findings to Sheet column AJ (companyHealth / 公司體檢) "
        "via record_company_health_check (auto-syncs same-company rows and optionally calibrates scoreCult/qolMod). "
        "When the user supplies an updated resume (LaTeX, Markdown, or plain text), call get_candidate_docs first "
        "to preserve existing preferences, then call sync_candidate_profile to update shared/profile.md, "
        "shared/evidence_bank.md, and optional shared/cover_letter_voice.md and auto-mirror to extension/shared/. "
        "For applying to tailored 104 or Yourator native roles via Playwright, offer the user a choice between "
        "mode='prefill' (Mode A: opens visible Chrome, selects cvVersion and fills coverLetter, stops before submit) "
        "and mode='auto_submit' (Mode B: call first with confirm_submit=False to show the preview table, and ONLY "
        "call with confirm_submit=True after explicit user approval). "
        "Use save_104_jobs_to_jobstore to bookmark Sheet Wishlist 104 jobs (default Tier S/A/B) into 104 JobStore (儲存工作 → 未應徵)."
    ),
)

VALID_STATUSES = {
    "Wishlist",
    "Applied",
    "OA/Take-home",
    "1st Round",
    "2nd Round",
    "Final Round",
    "Offer",
    "Declined",
    "Rejected",
    "Ghosted",
    "Closed",
}

VALID_WORK_MODES = {"Onsite", "Hybrid", "Remote"}

VALID_VISA_OPTIONS = {
    "Local (TW)",
    "Visa Sponsored + Reloc",
    "Visa Sponsored Only",
    "No Sponsorship",
    "Unclear",
}


def _now_tw_str() -> str:
    return datetime.now().strftime("%Y/%m/%d %H:%M:%S")


def _get_client() -> AppsScriptClient:
    return AppsScriptClient(load_config())


def _is_unscored(job: dict[str, Any]) -> bool:
    total = job.get("totalScore")
    tier = str(job.get("tier") or "").strip()
    return (total is None or str(total).strip() == "") and not tier


def _parse_int_in_range(value: Any, low: int, high: int) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    text = str(value).strip()
    if not text:
        return None
    try:
        num = float(text)
    except ValueError:
        return None
    if not num.is_integer():
        return None
    ival = int(num)
    return ival if low <= ival <= high else None


def _preview_row_score(
    row: dict[str, Any],
    *,
    score_cult_override: int | None = None,
    qol_mod_override: int | None = None,
) -> dict[str, Any] | None:
    s_comp = _parse_int_in_range(row.get("scoreComp"), 1, 5)
    s_tech = _parse_int_in_range(row.get("scoreTech"), 1, 5)
    s_loc = _parse_int_in_range(row.get("scoreLoc"), 1, 5)
    s_cult = score_cult_override if score_cult_override is not None else _parse_int_in_range(row.get("scoreCult"), 1, 5)
    if None in (s_comp, s_tech, s_loc, s_cult):
        return None
    qol = qol_mod_override if qol_mod_override is not None else (_parse_int_in_range(row.get("qolMod"), -2, 2) or 0)
    return compute_score_and_tier(s_comp, s_tech, s_loc, s_cult, qol)


def _sanitize_record(rec: dict[str, Any]) -> dict[str, Any]:
    out = {k: v for k, v in rec.items() if v is not None}

    if "status" in out and out["status"] not in VALID_STATUSES:
        raise ValueError(f"Invalid status '{out['status']}'. Must be one of: {sorted(VALID_STATUSES)}")

    if "workMode" in out and out["workMode"] not in VALID_WORK_MODES:
        raise ValueError(f"Invalid workMode '{out['workMode']}'. Must be one of: {sorted(VALID_WORK_MODES)}")

    if "visa" in out and out["visa"] not in VALID_VISA_OPTIONS:
        region = out.get("region", "TW")
        out["visa"] = "Local (TW)" if region == "TW" else "Unclear"

    for score_key in ("scoreComp", "scoreTech", "scoreLoc", "scoreCult"):
        if score_key in out and out[score_key] != "":
            val = int(out[score_key])
            if not 1 <= val <= 5:
                raise ValueError(f"{score_key} must be an integer between 1 and 5 (got {val})")
            out[score_key] = val

    if "qolMod" in out and out["qolMod"] != "":
        qol = int(out["qolMod"])
        if not -2 <= qol <= 2:
            raise ValueError(f"qolMod must be an integer between -2 and 2 (got {qol})")
        out["qolMod"] = qol

    if not out.get("lastSynced"):
        out["lastSynced"] = _now_tw_str()

    return out


# ---------------------------------------------------------------------------
# Resources (for clients that support MCP Resources)
# ---------------------------------------------------------------------------

@mcp.resource("tracker://profile")
def resource_candidate_profile() -> str:
    """Candidate background, experience, and preferences used to score jobs."""
    return load_candidate_profile()


@mcp.resource("tracker://rubric")
def resource_scoring_rubric() -> str:
    """Job Application Tracker weighted scoring rubric, Tier rules, and output schema."""
    return load_scoring_rubric()


@mcp.resource("tracker://search")
def resource_search_config() -> str:
    """Reusable job search presets, target boards, and exclusion filters from shared/search.json."""
    return json.dumps(load_search_config(), ensure_ascii=False, indent=2)


@mcp.resource("tracker://cover-letter-voice")
def resource_cover_letter_voice() -> str:
    """Candidate cover letter voice samples and de-AI anti-cliché writing guide from shared/cover_letter_voice.md."""
    return load_cover_letter_voice()


@mcp.resource("tracker://evidence-bank")
def resource_evidence_bank() -> str:
    """Confirmed project facts, metrics, and trade-offs log from shared/evidence_bank.md."""
    return load_evidence_bank()


# ---------------------------------------------------------------------------
# Tools (universal across Antigravity, Claude Desktop/Code, Cursor, etc.)
# ---------------------------------------------------------------------------

@mcp.tool()
def get_candidate_profile() -> str:
    """Return the candidate profile used for evaluating and scoring job postings."""
    return load_candidate_profile()


@mcp.tool()
def get_candidate_docs() -> dict[str, Any]:
    """Return all local candidate docs (profile.md, evidence_bank.md, cover_letter_voice.md) without calling Sheets.

    Call this before sync_candidate_profile so existing preferences (target roles, salary floor, commute anchor,
    anti-cliché voice rules, and previously confirmed evidence) are preserved when syncing an updated resume.
    """
    return load_tailoring_candidate_context()


@mcp.tool()
def sync_candidate_profile(
    profile_md: str | None = None,
    evidence_entries: list[dict[str, Any]] | None = None,
    evidence_mode: str = "merge",
    cover_letter_voice_md: str | None = None,
    sync_extension: bool = True,
) -> dict[str, Any]:
    """Update single-source candidate files in shared/ from a parsed resume (LaTeX/Markdown/plain text) and mirror to extension/shared/.

    Parameters:
    - profile_md: Full updated Markdown for shared/profile.md (keep concise & anonymized, preserving Target Roles / Floor / Commute).
    - evidence_entries: Optional list of confirmed evidence dicts with keys: project (str), fact (str), metrics (str, optional), tags (list[str], optional).
    - evidence_mode: 'merge' (default: deduplicate & append while auto-removing template '(Example)' entries) or 'replace' (rebuild entries cleanly below header).
    - cover_letter_voice_md: Optional full updated Markdown for shared/cover_letter_voice.md (omit to leave untouched; never mirrored to extension/shared/).
    - sync_extension: When True (default), mirrors shared/{config.json, profile.md, rubric.md} -> extension/shared/ (equivalent to running shared/sync.py).
    """
    return sync_candidate_profile_files(
        profile_md=profile_md,
        evidence_entries=evidence_entries,
        evidence_mode=evidence_mode,
        cover_letter_voice_md=cover_letter_voice_md,
        sync_extension=sync_extension,
    )


@mcp.tool()
def get_scoring_rubric() -> str:
    """Return the exact scoring rubric, weighted Tier formula, and required JSON field format."""
    return load_scoring_rubric()


@mcp.tool()
def get_search_config() -> dict[str, Any]:
    """Return the reusable job search presets, target company boards, and exclusion filters from shared/search.json."""
    return load_search_config()


def _resolve_search_params(
    preset: str = "",
    keywords: list[str] | None = None,
    sources: list[str] | None = None,
    location: str = "",
    area_104: str = "",
    sort_by: str = "",
    max_results_per_source: int | None = None,
    pages_per_keyword: int | None = None,
    greenhouse_boards: list[str] | None = None,
    exclude_title_keywords: list[str] | None = None,
    exclude_companies: list[str] | None = None,
    updated_within_days: int | None = None,
    prioritize_active_recruiters: bool | None = None,
) -> dict[str, Any]:
    cfg = load_search_config()
    presets = cfg.get("presets") if isinstance(cfg.get("presets"), dict) else {}
    default_name = str(cfg.get("default_preset") or "")

    preset_name = preset.strip()
    if preset_name:
        if preset_name not in presets:
            available = ", ".join(sorted(presets.keys())) or "(none)"
            raise ValueError(f"Unknown search preset '{preset_name}'. Available presets: {available}")
        selected_preset = presets[preset_name]
    elif default_name and default_name in presets:
        preset_name = default_name
        selected_preset = presets[default_name]
    else:
        selected_preset = {}

    if not isinstance(selected_preset, dict):
        selected_preset = {}

    eff_keywords = keywords if keywords is not None else list(selected_preset.get("keywords") or [])
    eff_sources = sources if sources is not None else list(selected_preset.get("sources") or SUPPORTED_SOURCES)
    eff_location = location.strip() if location.strip() else str(selected_preset.get("location") or "")
    eff_area_104 = area_104.strip() if area_104.strip() else str(selected_preset.get("area_104") or "")
    eff_sort_by = sort_by.strip().lower() if sort_by.strip() else str(selected_preset.get("sort_by") or "date")
    eff_max = max_results_per_source if max_results_per_source is not None else int(selected_preset.get("max_results_per_source") or 15)
    eff_pages = pages_per_keyword if pages_per_keyword is not None else int(selected_preset.get("pages_per_keyword") or 1)
    eff_gh_boards = greenhouse_boards if greenhouse_boards is not None else selected_preset.get("greenhouse_boards")
    eff_wd_boards = selected_preset.get("workday_boards")
    eff_google_locs = selected_preset.get("google_careers_locations")
    eff_cake_locs = selected_preset.get("cake_locations")
    preset_days = selected_preset.get("updated_within_days")
    eff_updated_days = (
        int(updated_within_days)
        if updated_within_days is not None
        else (int(preset_days) if preset_days is not None else None)
    )
    preset_prioritize = selected_preset.get("prioritize_active_recruiters")
    eff_prioritize_active = (
        bool(prioritize_active_recruiters)
        if prioritize_active_recruiters is not None
        else (bool(preset_prioritize) if preset_prioritize is not None else True)
    )

    merged_ex_titles = list(
        dict.fromkeys(
            [
                *(cfg.get("exclude_title_keywords") or []),
                *(selected_preset.get("exclude_title_keywords") or []),
                *(exclude_title_keywords or []),
            ]
        )
    )
    merged_ex_companies = list(
        dict.fromkeys(
            [
                *(cfg.get("exclude_companies") or []),
                *(selected_preset.get("exclude_companies") or []),
                *(exclude_companies or []),
            ]
        )
    )

    return {
        "preset_used": preset_name,
        "keywords": eff_keywords,
        "sources": eff_sources,
        "location": eff_location,
        "area_104": eff_area_104,
        "sort_by": eff_sort_by,
        "max_results_per_source": eff_max,
        "pages_per_keyword": eff_pages,
        "greenhouse_boards": eff_gh_boards,
        "workday_boards": eff_wd_boards,
        "google_careers_locations": eff_google_locs,
        "cake_locations": eff_cake_locs,
        "exclude_title_keywords": merged_ex_titles,
        "exclude_companies": merged_ex_companies,
        "updated_within_days": eff_updated_days,
        "prioritize_active_recruiters": eff_prioritize_active,
    }


@mcp.tool()
async def find_jobs(
    preset: str = "",
    keywords: list[str] | None = None,
    sources: list[str] | None = None,
    location: str = "",
    area_104: str = "",
    sort_by: str = "",
    max_results_per_source: int | None = None,
    pages_per_keyword: int | None = None,
    greenhouse_boards: list[str] | None = None,
    exclude_title_keywords: list[str] | None = None,
    exclude_companies: list[str] | None = None,
    exclude_tracked: bool = True,
    updated_within_days: int | None = None,
    prioritize_active_recruiters: bool | None = None,
    ctx: Context | None = None,
) -> dict[str, Any]:
    """Search for job openings across 104, Greenhouse, Workday, Google Careers, Yourator, and Cake.

    Uses reusable presets from shared/search.json by default (or a named `preset`) and lets any
    parameter be overridden at runtime. Automatically deduplicates across keywords/sources and
    against jobs already tracked in Google Sheets when `exclude_tracked=True`.

    - `updated_within_days`: Optional day window (e.g. `3`, `7`, `14`, `30`); maps to 104's `isnew` filter
      and filters out stale ISO-dated listings from other boards.
    - `sort_by`: `'date'` (default), `'relevance'`, or `'activity'` (rank by 104 recruiter activity first).
    - `prioritize_active_recruiters`: When True (default), bubbles jobs with recent 104 recruiter signals
      (e.g. '3 天內處理過履歷', '4 天內聯絡過求職者', '徵才行為活躍') ahead of silent listings on the same date.
    """
    params = _resolve_search_params(
        preset=preset,
        keywords=keywords,
        sources=sources,
        location=location,
        area_104=area_104,
        sort_by=sort_by,
        max_results_per_source=max_results_per_source,
        pages_per_keyword=pages_per_keyword,
        greenhouse_boards=greenhouse_boards,
        exclude_title_keywords=exclude_title_keywords,
        exclude_companies=exclude_companies,
        updated_within_days=updated_within_days,
        prioritize_active_recruiters=prioritize_active_recruiters,
    )

    tracked_jobs: list[dict[str, Any]] = []
    sheet_warning = ""
    try:
        client = _get_client()
        sheet_res = await client.list_jobs(include_details=False)
        if sheet_res.get("ok"):
            tracked_jobs = sheet_res.get("jobs") or []
        else:
            sheet_warning = f"Could not load tracked jobs for deduplication: {sheet_res.get('error') or 'unknown error'}"
    except Exception as exc:
        sheet_warning = f"Skipped Google Sheet deduplication ({type(exc).__name__}: {exc})"

    result = await find_jobs_across_sources(
        keywords=params["keywords"],
        sources=params["sources"],
        location=params["location"],
        area_104=params["area_104"],
        sort_by=params["sort_by"],
        pages_per_keyword=params["pages_per_keyword"],
        max_results_per_source=params["max_results_per_source"],
        greenhouse_boards=params["greenhouse_boards"],
        workday_boards=params["workday_boards"],
        google_careers_locations=params["google_careers_locations"],
        cake_locations=params["cake_locations"],
        exclude_title_keywords=params["exclude_title_keywords"],
        exclude_companies=params["exclude_companies"],
        tracked_jobs=tracked_jobs,
        exclude_tracked=exclude_tracked,
        browser_manager=_resolve_browser_manager(ctx),
        updated_within_days=params["updated_within_days"],
        prioritize_active_recruiters=params["prioritize_active_recruiters"],
    )
    result["presetUsed"] = params["preset_used"]
    if sheet_warning:
        result["sheetDedupWarning"] = sheet_warning
    return result


@mcp.tool()
def compute_score_preview(
    score_comp: int,
    score_tech: int,
    score_loc: int,
    score_cult: int,
    qol_mod: int = 0,
) -> dict[str, Any]:
    """Compute the exact weighted total score (max 32) and Tier (S/A/B/C) matching the Google Sheet formula."""
    for name, val in (
        ("score_comp", score_comp),
        ("score_tech", score_tech),
        ("score_loc", score_loc),
        ("score_cult", score_cult),
    ):
        if not 1 <= val <= 5:
            raise ValueError(f"{name} must be between 1 and 5")
    if not -2 <= qol_mod <= 2:
        raise ValueError("qol_mod must be between -2 and 2")
    return compute_score_and_tier(score_comp, score_tech, score_loc, score_cult, qol_mod)


@mcp.tool()
async def fetch_job_posting(
    url: str,
    include_analysis: bool = True,
    use_browser: bool = False,
    ctx: Context | None = None,
) -> dict[str, Any]:
    """Fetch a job posting from 104, Greenhouse (e.g. Appier), Workday (e.g. Trend Micro), Google Careers, Yourator, Cake, or a general job URL.

    Also accepts a bare 104 job ID (e.g. '7abc1'). Returns clean metadata + JD text ready for scoring.
    For 104 postings, set include_analysis=True (default) to also attach compact competitor intelligence in `apply_analysis`.
    Automatically falls back to the shared Playwright Persistent Context when bare HTTP is blocked (403) or a page is JS-rendered;
    set use_browser=True to fetch directly via Playwright.
    """
    return await fetch_job_posting_from_web(
        url,
        include_analysis=include_analysis,
        browser_manager=_resolve_browser_manager(ctx),
        use_browser=use_browser,
    )


@mcp.tool()
async def fetch_job_postings_batch(
    urls: list[str],
    include_analysis: bool = True,
    use_browser: bool = False,
    ctx: Context | None = None,
) -> dict[str, Any]:
    """Fetch up to 15 job postings in one call using the shared bounded-concurrency HTTP / Playwright session.

    Accepts full URLs or bare 104 job IDs. Reuses warmed 104 cookies/TLS connections and the lifespan-managed
    Playwright Persistent Context (with per-site serialization) to avoid rate limits during multi-job Fit Checks.
    """
    return await fetch_job_postings_batch_from_web(
        urls,
        include_analysis=include_analysis,
        browser_manager=_resolve_browser_manager(ctx),
        use_browser=use_browser,
    )


@mcp.tool()
def get_browser_status(ctx: Context | None = None) -> dict[str, Any]:
    """Return runtime status of the shared Playwright Persistent Context and any active anti-bot domain cooldowns."""
    manager = _resolve_browser_manager(ctx)
    if manager is None:
        return {
            "ok": True,
            "running": False,
            "message": "No Playwright BrowserManager is active (server lifespan not started).",
        }
    return {"ok": True, **manager.get_status()}


@mcp.tool()
def clear_browser_cooldown(domain: str = "", ctx: Context | None = None) -> dict[str, Any]:
    """Clear an active anti-bot cooldown for one domain (e.g. '104.com.tw' or 'cake.me') or all domains if omitted."""
    manager = _resolve_browser_manager(ctx)
    if manager is None:
        return {"ok": False, "cleared": [], "error": "No Playwright BrowserManager is active."}
    cleared = manager.clear_cooldown(domain)
    return {"ok": True, "cleared": cleared}


@mcp.tool()
async def warmup_browser(
    urls: list[str] | None = None,
    clear_cooldowns: bool = True,
    ctx: Context | None = None,
) -> dict[str, Any]:
    """Open the shared Playwright persistent profile in a visible window for manual login or anti-bot verification.

    Cleanly switches the in-process BrowserManager from headless to headed mode so Chromium never hits
    `exitCode=21` (PROFILE_IN_USE). Defaults to opening 104 and Cake when `urls` is omitted.
    """
    manager = _resolve_browser_manager(ctx)
    if manager is None:
        return {"ok": False, "error": "No Playwright BrowserManager is active."}
    return await manager.open_warmup_tabs(urls=urls, clear_cooldowns=clear_cooldowns)


@mcp.tool()
async def set_browser_mode(
    headless: bool = True,
    ctx: Context | None = None,
) -> dict[str, Any]:
    """Switch the shared Playwright Persistent Context between background (`headless=True`) and visible (`headless=False`) mode."""
    manager = _resolve_browser_manager(ctx)
    if manager is None:
        return {"ok": False, "error": "No Playwright BrowserManager is active."}
    res = await manager.ensure_mode(headless=headless)
    if res is None:
        return {
            "ok": False,
            "error": manager.get_status().get("lastStartError") or "Failed to switch browser mode.",
            **manager.get_status(),
        }
    return {"ok": True, **manager.get_status()}


@mcp.tool()
async def list_jobs(
    status: str = "",
    tier: str = "",
    company: str = "",
    unscored_only: bool = False,
    include_details: bool = False,
    limit: int = 100,
    sheet_name: str = "",
) -> dict[str, Any]:
    """List tracked jobs from the Google Sheet with optional filtering.

    Set unscored_only=True to find jobs queued from the Chrome extension's MCP Mode that still need AI scoring.
    Set include_details=True to include location, workMode, comp, techStack, jdSummary, notes, and scores.
    Pass `sheet_name` (e.g. 'Overseas') to query an alternate tab; leave empty for the default 'Applications' tab.
    """
    client = _get_client()
    need_details = include_details or unscored_only
    sheet_kwargs = {"sheet_name": sheet_name.strip()} if sheet_name.strip() else {}
    res = await client.list_jobs(include_details=need_details, **sheet_kwargs)
    if not res.get("ok"):
        return res

    jobs: list[dict[str, Any]] = res.get("jobs", [])
    status_q = status.strip().lower()
    tier_q = tier.strip().lower()
    company_q = company.strip().lower()

    filtered = []
    for j in jobs:
        if unscored_only and not _is_unscored(j):
            continue
        if status_q and str(j.get("status") or "").strip().lower() != status_q:
            continue
        if tier_q and str(j.get("tier") or "").strip().lower() != tier_q:
            continue
        if company_q and company_q not in str(j.get("company") or "").lower():
            continue
        filtered.append(j)

    total_matched = len(filtered)
    if limit > 0:
        filtered = filtered[:limit]

    return {
        "ok": True,
        "totalInSheet": len(jobs),
        "totalMatched": total_matched,
        "returned": len(filtered),
        "jobs": filtered,
    }


@mcp.tool()
async def lookup_job(
    url: str = "",
    company: str = "",
    role: str = "",
    sheet_name: str = "",
) -> dict[str, Any]:
    """Look up a single tracked job in Google Sheets by normalized URL or company + role.

    Returns the full 36-column record (including optional AH Cover Letter, AI postingFreshness, and AJ companyHealth) if found.
    Pass `sheet_name` (e.g. 'Overseas') to target an alternate tab; defaults to 'Applications'.
    """
    if not url and not (company and role):
        return {"ok": False, "error": "Provide either url, or both company and role."}
    client = _get_client()
    sheet_kwargs = {"sheet_name": sheet_name.strip()} if sheet_name.strip() else {}
    return await client.lookup_job(url=url, company=company, role=role, **sheet_kwargs)


@mcp.tool()
async def save_job(
    company: str,
    role: str,
    link: str,
    status: str = "Wishlist",
    region: str = "TW",
    visa: str = "Local (TW)",
    source: str = "104",
    location: str = "",
    work_mode: str = "Onsite",
    comp: str = "",
    tech_stack: str = "",
    must_have_match: str = "",
    nice_to_have_match: str = "",
    red_flags: str = "",
    cv_action: str = "",
    score_comp: int | None = None,
    score_tech: int | None = None,
    score_loc: int | None = None,
    score_cult: int | None = None,
    qol_mod: int | None = None,
    jd_summary: str = "",
    notes: str = "",
    row_index: int | None = None,
    cv_version: str | None = None,
    applied_date: str | None = None,
    cover_letter: str | None = None,
    posting_freshness: str | None = None,
    company_health: str | None = None,
    sheet_name: str = "",
) -> dict[str, Any]:
    """Insert or update a single job in Google Sheets and auto-sort by Tier & Total Score.

    If row_index is omitted, checks for an existing row by normalized URL or company+role before inserting.
    Omit score_* fields to save an unscored Wishlist job.
    Pass `sheet_name` (e.g. 'Overseas') to write to an alternate tab (auto-created from Applications template if missing).
    """
    client = _get_client()
    sheet_kwargs = {"sheet_name": sheet_name.strip()} if sheet_name.strip() else {}

    resolved_row = row_index
    if not resolved_row:
        existing = await client.lookup_job(url=link, company=company, role=role, **sheet_kwargs)
        if existing.get("ok") and existing.get("found"):
            resolved_row = existing["record"].get("rowIndex")

    record: dict[str, Any] = {
        "rowIndex": resolved_row,
        "status": status,
        "region": region,
        "visa": visa,
        "source": source,
        "link": link.split("?")[0].rstrip("/") if link else "",
        "company": company,
        "role": role,
        "location": location,
        "workMode": work_mode,
        "comp": comp,
        "techStack": tech_stack,
        "mustHaveMatch": must_have_match,
        "niceToHaveMatch": nice_to_have_match,
        "redFlags": red_flags,
        "cvAction": cv_action,
        "scoreComp": score_comp,
        "scoreTech": score_tech,
        "scoreLoc": score_loc,
        "scoreCult": score_cult,
        "qolMod": qol_mod,
        "jdSummary": jd_summary,
        "notes": notes,
        "cvVersion": cv_version,
        "appliedDate": applied_date,
        "coverLetter": cover_letter,
        "postingFreshness": posting_freshness,
        "companyHealth": company_health,
    }

    clean_record = _sanitize_record(record)
    return await client.save_job(clean_record, **sheet_kwargs)


@mcp.tool()
async def batch_upsert_jobs(
    records: list[dict[str, Any]],
    sheet_name: str = "",
) -> dict[str, Any]:
    """Batch insert/update multiple job records in Google Sheets and auto-sort.

    Preserves existing status and interview date columns on updates unless `forceStatus: true` is set.
    Each record uses camelCase keys matching the rubric: company, role, link, region, visa, source,
    location, workMode, comp, techStack, mustHaveMatch, niceToHaveMatch, redFlags, cvAction,
    scoreComp, scoreTech, scoreLoc, scoreCult, qolMod, jdSummary, notes (plus optional rowIndex, status,
    cvVersion, coverLetter, postingFreshness for AI column 更新/活躍度, and companyHealth for AJ column 公司體檢).
    Pass `sheet_name` (e.g. 'Overseas') to target an alternate tab (auto-created from Applications template if missing).
    """
    if not records:
        return {"ok": True, "inserted": 0, "updated": 0, "errors": []}

    sanitized = [_sanitize_record(r) for r in records]
    client = _get_client()
    sheet_kwargs = {"sheet_name": sheet_name.strip()} if sheet_name.strip() else {}
    return await client.batch_upsert_jobs(sanitized, **sheet_kwargs)


@mcp.tool()
async def batch_update_status(
    updates: list[dict[str, Any]],
    sheet_name: str = "",
) -> dict[str, Any]:
    """Batch update status (e.g. 'Applied', 'Declined', 'Closed', 'Rejected', 'Ghosted') for existing jobs.

    Each item should contain `status` (required) and at least one locator (`rowIndex`, `link`, or `company`+`role`),
    plus optional `appliedDate` (YYYY-MM-DD, only written when currently blank).
    Pass `sheet_name` (e.g. 'Overseas') to target an alternate tab; defaults to 'Applications'.
    """
    if not updates:
        return {"ok": True, "updated": 0, "skipped": 0, "errors": []}

    cleaned_updates = []
    for item in updates:
        status = item.get("status")
        if status and status not in VALID_STATUSES:
            raise ValueError(f"Invalid status '{status}'. Must be one of: {sorted(VALID_STATUSES)}")
        entry = dict(item)
        if not entry.get("lastSynced"):
            entry["lastSynced"] = _now_tw_str()
        cleaned_updates.append(entry)

    client = _get_client()
    sheet_kwargs = {"sheet_name": sheet_name.strip()} if sheet_name.strip() else {}
    return await client.batch_update_status(cleaned_updates, **sheet_kwargs)


@mcp.tool()
async def research_company(
    company_name: str = "",
    job_url: str = "",
    company_url: str = "",
    region: str = "TW",
    include_website: bool = True,
    include_health_check: bool = True,
    max_subpages: int = 2,
    ctx: Context | None = None,
) -> dict[str, Any]:
    """Research a target company's business/products AND employee-perspective health check signals.

    Combines 104 company profile (including `welfare` table, capital, headcount), official website crawler
    (with automatic Playwright fallback for JS SPAs), `suggestedWebQueries` for products/tech, and
    `healthCheckWebQueries` + `healthCheckFramework` covering 4 employee due-diligence pillars
    (labor law violations, employee reviews & turnover/tenure, real hours/comp vs welfare table, financial fundamentals).
    Provide at least one of `company_name`, `job_url` (e.g. 104 job URL/ID or company career URL), or `company_url`.
    """
    if not (company_name.strip() or job_url.strip() or company_url.strip()):
        return {
            "ok": False,
            "error": "Provide at least one of company_name, job_url, or company_url.",
        }
    return await research_company_profile(
        company_name=company_name,
        job_url=job_url,
        company_url=company_url,
        region=region,
        include_website=include_website,
        include_health_check=include_health_check,
        max_subpages=max_subpages,
        browser_manager=_resolve_browser_manager(ctx),
    )


@mcp.tool()
async def record_company_health_check(
    company_health: str,
    company: str = "",
    job_url: str = "",
    row_index: int | None = None,
    sync_same_company: bool = True,
    score_cult: int | None = None,
    qol_mod: int | None = None,
    apply_qol_to_same_company: bool = False,
    sheet_name: str = "",
) -> dict[str, Any]:
    """Write structured employee-perspective company due diligence into Sheet column AJ (`companyHealth` / `公司體檢`).

    Features:
    - Auto-syncs `companyHealth` across all tracked rows for the same company when `sync_same_company=True` (default).
    - Optionally calibrates `scoreCult` (Col S, 1-5) and/or `qolMod` (Col T, -2 to +2) on already-scored rows
      without touching status, CV version, cover letter, notes, or interview dates (never half-scores unscored rows).
    - Because `qolMod` includes role-specific Hybrid/Remote flexibility, when targeting a specific `job_url` / `row_index`,
      `qol_mod` updates only that primary row unless `apply_qol_to_same_company=True` (whereas company-level calls with
      no single row specified apply to all scored rows of that company).
    """
    clean_health = (company_health or "").strip()
    if not clean_health:
        raise ValueError("company_health must be a non-empty string.")

    clean_company = (company or "").strip()
    raw_url = (job_url or "").strip()
    if not (clean_company or raw_url or row_index is not None):
        raise ValueError("Provide at least one of company, job_url, or row_index.")

    calibrated_cult: int | None = None
    if score_cult is not None:
        calibrated_cult = int(score_cult)
        if not 1 <= calibrated_cult <= 5:
            raise ValueError(f"score_cult must be an integer between 1 and 5 (got {calibrated_cult})")

    calibrated_qol: int | None = None
    if qol_mod is not None:
        calibrated_qol = int(qol_mod)
        if not -2 <= calibrated_qol <= 2:
            raise ValueError(f"qol_mod must be an integer between -2 and 2 (got {calibrated_qol})")

    target_norm_url = ""
    if raw_url:
        is_url, candidate_url = parse_job_url_or_104_id(raw_url)
        target_norm_url = normalize_job_url(candidate_url if is_url else raw_url)

    client = _get_client()
    sheet_kwargs = {"sheet_name": sheet_name.strip()} if sheet_name.strip() else {}
    list_res = await client.list_jobs(include_details=True, **sheet_kwargs)
    if not list_res.get("ok"):
        return list_res

    jobs: list[dict[str, Any]] = list_res.get("jobs") or []
    primary_row: dict[str, Any] | None = None

    if row_index is not None:
        for j in jobs:
            if int(j.get("rowIndex") or 0) == int(row_index):
                primary_row = j
                break
    if primary_row is None and target_norm_url:
        for j in jobs:
            if normalize_job_url(str(j.get("link") or "")) == target_norm_url:
                primary_row = j
                break

    resolved_company = clean_company or (str(primary_row.get("company") or "").strip() if primary_row else "")
    matched_rows: list[dict[str, Any]] = []
    seen_row_indices: set[int] = set()

    if primary_row is not None and primary_row.get("rowIndex"):
        r_idx = int(primary_row["rowIndex"])
        matched_rows.append(primary_row)
        seen_row_indices.add(r_idx)

    if sync_same_company and resolved_company:
        for j in jobs:
            r_idx = int(j.get("rowIndex") or 0)
            if not r_idx or r_idx in seen_row_indices:
                continue
            if companies_match(str(j.get("company") or ""), resolved_company):
                matched_rows.append(j)
                seen_row_indices.add(r_idx)
    elif not matched_rows and resolved_company:
        for j in jobs:
            r_idx = int(j.get("rowIndex") or 0)
            if not r_idx:
                continue
            if companies_match(str(j.get("company") or ""), resolved_company):
                matched_rows.append(j)
                seen_row_indices.add(r_idx)
                break

    if not matched_rows:
        target_desc = raw_url or clean_company or f"rowIndex={row_index}"
        return {
            "ok": False,
            "found": False,
            "error": f"No tracked job matched '{target_desc}' in Google Sheets.",
        }

    now_ts = _now_tw_str()
    is_company_level_call = primary_row is None
    patch_records: list[dict[str, Any]] = []
    row_summaries: list[dict[str, Any]] = []
    skipped_unscored_rows: list[dict[str, Any]] = []
    qol_skipped_sibling_rows: list[dict[str, Any]] = []

    for row in matched_rows:
        r_idx = int(row["rowIndex"])
        is_primary = primary_row is not None and r_idx == int(primary_row.get("rowIndex") or 0)
        has_core_scores = all(
            _parse_int_in_range(row.get(k), 1, 5) is not None
            for k in ("scoreComp", "scoreTech", "scoreLoc")
        )

        patch: dict[str, Any] = {
            "rowIndex": r_idx,
            "companyHealth": clean_health,
            "lastSynced": now_ts,
        }
        updated_fields = ["companyHealth"]
        cult_applied = False
        qol_applied = False

        if calibrated_cult is not None:
            if has_core_scores:
                patch["scoreCult"] = calibrated_cult
                updated_fields.append("scoreCult")
                cult_applied = True
            else:
                skipped_unscored_rows.append(
                    {
                        "rowIndex": r_idx,
                        "company": str(row.get("company") or "").strip(),
                        "role": str(row.get("role") or "").strip(),
                        "reason": "Row is unscored (missing core P/Q/R scores); wrote companyHealth only.",
                    }
                )

        if calibrated_qol is not None:
            if has_core_scores:
                if is_primary or is_company_level_call or apply_qol_to_same_company:
                    patch["qolMod"] = calibrated_qol
                    updated_fields.append("qolMod")
                    qol_applied = True
                else:
                    qol_skipped_sibling_rows.append(
                        {
                            "rowIndex": r_idx,
                            "company": str(row.get("company") or "").strip(),
                            "role": str(row.get("role") or "").strip(),
                            "workMode": str(row.get("workMode") or "").strip(),
                            "currentQolMod": row.get("qolMod", ""),
                            "reason": "Sibling row qolMod preserved because workMode may differ; pass apply_qol_to_same_company=True or update explicitly if applicable.",
                        }
                    )
            elif calibrated_cult is None:
                skipped_unscored_rows.append(
                    {
                        "rowIndex": r_idx,
                        "company": str(row.get("company") or "").strip(),
                        "role": str(row.get("role") or "").strip(),
                        "reason": "Row is unscored (missing core P/Q/R scores); wrote companyHealth only.",
                    }
                )

        updated_fields.append("lastSynced")
        patch_records.append(patch)

        summary: dict[str, Any] = {
            "rowIndex": r_idx,
            "company": str(row.get("company") or "").strip(),
            "role": str(row.get("role") or "").strip(),
            "workMode": str(row.get("workMode") or "").strip(),
            "updatedFields": updated_fields,
            "scoreCultUpdated": cult_applied,
            "qolModUpdated": qol_applied,
        }
        if cult_applied or qol_applied:
            before_prev = _preview_row_score(row)
            after_prev = _preview_row_score(
                row,
                score_cult_override=calibrated_cult if cult_applied else None,
                qol_mod_override=calibrated_qol if qol_applied else None,
            )
            if before_prev is not None:
                summary["previousScore"] = before_prev["totalScore"]
                summary["previousTier"] = before_prev["tier"]
            if after_prev is not None:
                summary["newScore"] = after_prev["totalScore"]
                summary["newTier"] = after_prev["tier"]
        row_summaries.append(summary)

    if len(patch_records) == 1:
        write_res = await client.save_job(patch_records[0], **sheet_kwargs)
    else:
        write_res = await client.batch_upsert_jobs(patch_records, **sheet_kwargs)

    if not write_res.get("ok"):
        return write_res

    result: dict[str, Any] = {
        "ok": True,
        "company": resolved_company or row_summaries[0]["company"],
        "syncSameCompany": sync_same_company,
        "updatedCount": len(patch_records),
        "scoresCalibrated": any(rs["scoreCultUpdated"] or rs["qolModUpdated"] for rs in row_summaries),
        "updatedRows": row_summaries,
    }
    if skipped_unscored_rows:
        result["skippedUnscoredRows"] = skipped_unscored_rows
    if qol_skipped_sibling_rows:
        result["qolSkippedSiblingRows"] = qol_skipped_sibling_rows
    return result


@mcp.tool()
async def get_tailoring_context(
    job_url_or_query: str,
    refresh_jd: bool = False,
    include_company_research: bool = False,
    company_url: str = "",
    sheet_name: str = "",
    ctx: Context | None = None,
) -> dict[str, Any]:
    """Return a compact tailoring bundle for one job: Sheet fields, candidate docs, optional live JD + apply_analysis, and optional company research.

    Looks up the tracked job in Google Sheets by canonical URL, 104 job ID, or company/role query.
    Fetches live JD (with 104 apply_analysis) only when `refresh_jd=True` or when `jdSummary` is empty.
    Set `include_company_research=True` (recommended for Tier S / top Tier A deep tailoring) to also fetch
    104 company profile + official website business/product/tech excerpts and suggested web search queries.
    Pass `sheet_name` (e.g. 'Overseas') to look up from an alternate tab; defaults to 'Applications'.
    """
    query = (job_url_or_query or "").strip()
    if not query:
        return {"ok": False, "error": "Provide a job URL, 104 job ID, or company/role query."}

    is_url, candidate_url = parse_job_url_or_104_id(query)
    client = _get_client()
    sheet_kwargs = {"sheet_name": sheet_name.strip()} if sheet_name.strip() else {}

    matched_record: dict[str, Any] | None = None
    other_matches: list[dict[str, Any]] = []

    if is_url:
        lookup_res = await client.lookup_job(url=candidate_url, **sheet_kwargs)
        if not lookup_res.get("ok"):
            return lookup_res
        if lookup_res.get("found") and isinstance(lookup_res.get("record"), dict):
            matched_record = lookup_res["record"]

    if matched_record is None:
        list_res = await client.list_jobs(include_details=True, **sheet_kwargs)
        if not list_res.get("ok"):
            return list_res
        matches = match_tracked_jobs(list_res.get("jobs") or [], query)
        if matches:
            best = matches[0]
            full_res = await client.lookup_job(
                url=str(best.get("link") or ""),
                company=str(best.get("company") or ""),
                role=str(best.get("role") or ""),
                **sheet_kwargs,
            )
            if full_res.get("ok") and full_res.get("found") and isinstance(full_res.get("record"), dict):
                matched_record = full_res["record"]
            else:
                matched_record = best

            if len(matches) > 1:
                other_matches = [
                    {
                        "rowIndex": m.get("rowIndex"),
                        "company": str(m.get("company") or "").strip(),
                        "role": str(m.get("role") or "").strip(),
                        "status": str(m.get("status") or "").strip(),
                        "tier": str(m.get("tier") or "").strip(),
                        "link": str(m.get("link") or "").strip(),
                    }
                    for m in matches[1:6]
                ]

    if matched_record is None and not is_url:
        return {
            "ok": False,
            "foundInSheet": False,
            "error": f"No tracked job matched '{query}' in Google Sheets.",
        }

    job_bundle = extract_tracked_job_fields(matched_record if matched_record is not None else {"link": candidate_url})
    candidate_context = load_tailoring_candidate_context()

    target_link = job_bundle["link"] or (candidate_url if is_url else "")
    should_fetch_live = bool(target_link) and (refresh_jd or not job_bundle["jdSummary"])

    live_jd: dict[str, Any] | None = None
    if should_fetch_live:
        try:
            browser_mgr = _resolve_browser_manager(ctx)
            fetch_kwargs: dict[str, Any] = {"include_analysis": True}
            if browser_mgr is not None:
                fetch_kwargs["browser_manager"] = browser_mgr
            fetched = await fetch_job_posting_from_web(target_link, **fetch_kwargs)
            live_jd = fetched
            if matched_record is None and fetched.get("ok") and not fetched.get("closed"):
                if not job_bundle["company"] and fetched.get("company"):
                    job_bundle["company"] = str(fetched["company"]).strip()
                if not job_bundle["role"] and fetched.get("role"):
                    job_bundle["role"] = str(fetched["role"]).strip()
                if fetched.get("link"):
                    job_bundle["link"] = str(fetched["link"]).strip()
        except Exception as exc:
            live_jd = {
                "ok": False,
                "link": target_link,
                "error": f"{type(exc).__name__}: {exc}",
            }

    company_research: dict[str, Any] | None = None
    if include_company_research:
        cust_no_from_live = ""
        if isinstance(live_jd, dict) and live_jd.get("ok"):
            cust_no_from_live = str(live_jd.get("custNo") or "").strip()
        resolved_region = str((matched_record or {}).get("region") or "TW").strip() or "TW"
        try:
            company_research = await research_company_profile(
                company_name=job_bundle["company"],
                job_url=target_link,
                company_url=company_url,
                cust_no_104=cust_no_from_live,
                role=job_bundle["role"],
                region=resolved_region,
                include_website=True,
                include_health_check=True,
                max_subpages=2,
                browser_manager=_resolve_browser_manager(ctx),
            )
        except Exception as exc:
            company_research = {
                "ok": False,
                "company": job_bundle["company"],
                "error": f"{type(exc).__name__}: {exc}",
            }

    result: dict[str, Any] = {
        "ok": True,
        "foundInSheet": matched_record is not None,
        "job": job_bundle,
        "candidateContext": candidate_context,
        "liveJdFetched": should_fetch_live,
    }
    if should_fetch_live:
        result["liveJd"] = live_jd
    if include_company_research:
        result["companyResearch"] = company_research
    if other_matches:
        result["otherMatches"] = other_matches
    return result


@mcp.tool()
def save_confirmed_evidence(
    project: str,
    fact: str,
    metrics: str = "",
    tags: list[str] | None = None,
) -> dict[str, Any]:
    """Append a timestamped, deduplicated confirmed fact to shared/evidence_bank.md (creating it if absent)."""
    return save_confirmed_evidence_entry(
        project=project,
        fact=fact,
        metrics=metrics,
        tags=tags,
    )


@mcp.tool()
def save_tailoring_draft(
    company: str,
    role: str,
    cv_version: str,
    resume_edits_md: str,
    cover_letter_text: str,
    job_url: str = "",
    overwrite: bool = False,
) -> dict[str, Any]:
    """Save an approved resume patch + cover letter pack to drafts/<YYYYMMDD>_<company>_<role>.md.

    Never overwrites an existing draft silently; appends _v2, _v3, ... unless overwrite=True.
    """
    return save_tailoring_draft_file(
        company=company,
        role=role,
        cv_version=cv_version,
        resume_edits_md=resume_edits_md,
        cover_letter_text=cover_letter_text,
        job_url=job_url,
        overwrite=overwrite,
    )


@mcp.tool()
async def record_tailoring_result(
    job_url: str,
    cv_version: str,
    cover_letter_text: str = "",
    note_append: str = "",
    sheet_name: str = "",
) -> dict[str, Any]:
    """Record tailored CV version (col Y), Cover Letter (col AH), and optional note line (col V) for an existing Sheet row.

    When `shared/profile.md` defines exact `Resume Tracks Available` (e.g., 104 dropdown resume names),
    `cv_version` MUST strictly match one of those exact names instead of inventing ad-hoc labels.
    Strictly updates only cvVersion, optional coverLetter, optional appended notes, and lastSynced — never
    modifies status, scores, or interview dates. Returns a ready-to-click `apply_url` for 104 listings.
    Pass `sheet_name` (e.g. 'Overseas') to update an alternate tab; defaults to 'Applications'.
    """
    raw_url = (job_url or "").strip()
    clean_cv_version = (cv_version or "").strip()
    clean_cover_letter = (cover_letter_text or "").strip()
    clean_note = (note_append or "").strip()
    sheet_kwargs = {"sheet_name": sheet_name.strip()} if sheet_name.strip() else {}

    if not raw_url:
        raise ValueError("job_url must be a non-empty string.")
    if not clean_cv_version:
        raise ValueError("cv_version must be a non-empty string.")

    is_url, candidate_url = parse_job_url_or_104_id(raw_url)
    lookup_url = candidate_url if is_url else raw_url

    client = _get_client()
    existing = await client.lookup_job(url=lookup_url, **sheet_kwargs)
    if not existing.get("ok"):
        return existing
    if not existing.get("found") or not isinstance(existing.get("record"), dict) or not existing["record"].get("rowIndex"):
        return {
            "ok": False,
            "found": False,
            "error": f"Tracked job not found in Google Sheets for URL: {raw_url}",
        }

    record = existing["record"]
    row_index = record["rowIndex"]
    existing_notes = str(record.get("notes") or "").strip()

    patch_record: dict[str, Any] = {
        "rowIndex": row_index,
        "cvVersion": clean_cv_version,
        "lastSynced": _now_tw_str(),
    }
    updated_fields = ["cvVersion"]
    if clean_cover_letter:
        patch_record["coverLetter"] = clean_cover_letter
        updated_fields.append("coverLetter")
    if clean_note:
        patch_record["notes"] = f"{existing_notes}\n{clean_note}" if existing_notes else clean_note
        updated_fields.append("notes")
    updated_fields.append("lastSynced")

    save_res = await client.save_job(patch_record, **sheet_kwargs)
    if not save_res.get("ok"):
        return save_res

    apply_url = build_104_apply_url(raw_url) or build_104_apply_url(str(record.get("link") or ""))
    result: dict[str, Any] = {
        "ok": True,
        "rowIndex": save_res.get("rowIndex", row_index),
        "company": str(record.get("company") or "").strip(),
        "role": str(record.get("role") or "").strip(),
        "cvVersion": clean_cv_version,
        "coverLetterUpdated": bool(clean_cover_letter),
        "notesUpdated": bool(clean_note),
        "updatedFields": updated_fields,
    }
    if apply_url:
        result["apply_url"] = apply_url
    return result


@mcp.tool()
async def mark_job_applied(
    job_url: str = "",
    company: str = "",
    role: str = "",
    cv_version: str = "",
    applied_date: str = "",
    cover_letter_text: str = "",
    row_index: int | None = None,
    sheet_name: str = "",
) -> dict[str, Any]:
    """Mark a tracked job row as Applied in Google Sheets via Apps Script `markApplied` without overwriting scores or notes."""
    client = _get_client()
    resolved_url = (job_url or "").strip()
    if resolved_url:
        is_url, candidate_url = parse_job_url_or_104_id(resolved_url)
        if is_url:
            resolved_url = candidate_url
    return await client.mark_applied(
        link=resolved_url,
        company=company,
        role=role,
        status="Applied",
        applied_date=(applied_date or "").strip() or datetime.now().strftime("%Y-%m-%d"),
        cv_version=cv_version,
        cover_letter=cover_letter_text,
        row_index=row_index,
        last_synced=_now_tw_str(),
        sheet_name=sheet_name,
    )


@mcp.tool()
async def apply_to_job(
    job_url_or_query: str,
    mode: str = "",
    confirm_submit: bool = False,
    cv_version: str = "",
    cover_letter: str = "",
    headless: bool | None = None,
    sheet_name: str = "",
    allow_reapply: bool = False,
    ctx: Context | None = None,
) -> dict[str, Any]:
    """Apply to a 104 or Yourator native job posting using Playwright with user-selectable Mode A or Mode B.

    Parameters:
    - job_url_or_query: 104/Yourator job URL, bare 104 job ID, or company/role query matching a tracked Sheet row.
    - mode:
      - 'prefill' (Mode A, default unless JOB_TRACKER_APPLY_DEFAULT_MODE overrides): Opens a visible Chrome window,
        selects the Sheet-specified `cvVersion` resume, fills `coverLetter`, and STOPS before clicking Submit so the
        user reviews and clicks manually (with automatic passive Sheet sync once submitted).
      - 'auto_submit' (Mode B): Automated resume selection, cover-letter fill, submission, and Sheet `Applied` sync.
        Enforces strict safety valves (exact resume match, <=2000 chars on 104, zero extra screening questions,
        zero CAPTCHA/login walls).
    - confirm_submit: Safety gate for `mode='auto_submit'`. When False (default), returns a preview checklist without
      opening a browser or submitting. Set True ONLY after explicit user approval.
    - cv_version / cover_letter: Optional overrides; defaults to Sheet columns Y (`cvVersion`) and AH (`coverLetter`).
    - headless: Ignored in `prefill` mode (always visible). For `auto_submit`, defaults to True (pass False to watch live).
    - allow_reapply: When False (default), blocks re-applying if Sheet status is already Applied/Closed/etc.
    """
    client = _get_client()
    browser_mgr = _resolve_browser_manager(ctx)
    return await apply_to_single_job(
        job_url_or_query=job_url_or_query,
        mode=mode or get_default_apply_mode(),
        confirm_submit=confirm_submit,
        cv_version=cv_version,
        cover_letter=cover_letter,
        headless=headless,
        sheet_name=sheet_name,
        allow_reapply=allow_reapply,
        client=client,
        browser_manager=browser_mgr,
    )


@mcp.tool()
async def apply_to_jobs_batch(
    job_urls_or_queries: list[str],
    mode: str = "",
    confirm_submit: bool = False,
    headless: bool | None = None,
    sheet_name: str = "",
    allow_reapply: bool = False,
    ctx: Context | None = None,
) -> dict[str, Any]:
    """Apply sequentially to up to 5 tailored 104 / Yourator native jobs in Mode A (`prefill`) or Mode B (`auto_submit`).

    In `mode='auto_submit'`, ALWAYS call with `confirm_submit=False` first to present the batch preview table to the user,
    and only re-call with `confirm_submit=True` after explicit approval. Uses 8-15s randomized human pacing between
    auto-submissions and stops immediately on login walls, CAPTCHAs, or domain cooldowns.
    """
    client = _get_client()
    browser_mgr = _resolve_browser_manager(ctx)
    return await apply_to_jobs_batch_flow(
        job_urls_or_queries=job_urls_or_queries,
        mode=mode or get_default_apply_mode(),
        confirm_submit=confirm_submit,
        headless=headless,
        sheet_name=sheet_name,
        allow_reapply=allow_reapply,
        client=client,
        browser_manager=browser_mgr,
    )


@mcp.tool()
async def save_104_jobs_to_jobstore(
    job_urls_or_ids: list[str] | None = None,
    tiers: list[str] | None = None,
    limit: int = 10,
    dry_run: bool = False,
    skip_jobstore_precheck: bool = False,
    headless: bool = True,
    sheet_name: str = "",
    ctx: Context | None = None,
) -> dict[str, Any]:
    """Bookmark tracked 104 Wishlist jobs from Google Sheets into 104's JobStore (儲存工作 → 未應徵) via Playwright.

    Parameters:
    - job_urls_or_ids: Optional explicit list of 104 job URLs or bare job IDs. When omitted, automatically selects
      `Wishlist` 104 jobs from Google Sheets matching `tiers`.
    - tiers: Tier filter when reading from Google Sheets. Defaults to `["Tier S", "Tier A", "Tier B"]`.
      Pass `["ALL"]` to include Tier C and unscored Wishlist rows too.
    - limit: Max jobs to process in one call (default 10, hard cap 20) with 3-6s human-like pacing.
    - dry_run: When True, returns the matched Sheet candidate list without opening Playwright.
    - skip_jobstore_precheck: When False (default) and >=2 jobs are queued, checks 104 JobStore?status=notApply once
      first to skip already-saved jobs without opening their individual pages.
    - headless: Defaults to True (pass False to watch the Chrome window live).
    - sheet_name: Optional Google Sheet tab name; defaults to 'Applications'.
    """
    client = _get_client()
    browser_mgr = _resolve_browser_manager(ctx)
    return await save_104_jobs_to_jobstore_flow(
        job_urls_or_ids=job_urls_or_ids,
        tiers=tiers,
        limit=limit,
        dry_run=dry_run,
        skip_jobstore_precheck=skip_jobstore_precheck,
        headless=headless,
        sheet_name=sheet_name,
        client=client,
        browser_manager=browser_mgr,
    )


# ---------------------------------------------------------------------------
# Prompts (pre-wired workflows for MCP clients that support prompts)
# ---------------------------------------------------------------------------

@mcp.prompt()
def evaluate_job_url(url: str) -> str:
    """Evaluate a job posting URL against the candidate profile & rubric (with employee-perspective company health check) and save it to Google Sheets."""
    return (
        f"Please evaluate this job posting and save it to my Job Application Tracker:\n"
        f"URL: {url}\n\n"
        f"Steps:\n"
        f"1. Call `get_candidate_profile` and `get_scoring_rubric`.\n"
        f"2. Call `fetch_job_posting(url)` and `lookup_job(url)` to see if it's already tracked.\n"
        f"3. **Employee-Perspective Company Health Check (員工視角公司體檢):**\n"
        f"   - Call `research_company(job_url=url, include_website=False, include_health_check=True)` to fetch 104 company profile/welfare and `healthCheckWebQueries`.\n"
        f"   - Run built-in **Web Search** across the 4 pillars (never fabricate data or bypass login walls/CAPTCHAs): "
        f"(a) 勞資糾紛與近3年勞動部違法紀錄（勞基法/性平法/就服法）、裁罰/欠薪/爭議新聞；"
        f"(b) 員工評價（面試趣/GoodJob/比薪水/PTT/Glassdoor 綜合分 vs 全站平均、細項、平均在職年資／流動率訊號）；"
        f"(c) 工時與實報薪資（日/週均工時、加班頻率、實報薪資樣本與職稱/年份，並與 104 福利表交叉比對「打折看」）；"
        f"(d) 公司體質（上市櫃/興櫃/母公司背景、成立年份、近期營收/EPS/毛利率或募資與成長趨勢）。\n"
        f"   - Factor verified findings directly into `scoreCult` (S 欄) and `qolMod` (T 欄), and format the structured 5-section cell text "
        f"(`🟢/🟡/🔴 [總結]` + `[勞資]` + `[評價]` + `[工時薪資]` + `[體質]`, explicitly noting sample size & former-employee bias) for `company_health` (AJ 欄).\n"
        f"4. Give me a candid Traditional Chinese breakdown (job fit, hidden red flags, salary estimate, interview leverage, plus the 4-pillar employee-perspective company health check). "
        f"When `apply_analysis` is present and available, factor applicant competition (count/range, seniority/education mix) "
        f"and top competitor skills into `redFlags`, `cvAction`, and `notes`. "
        f"When `recruiterActivity` is present on 104 postings (e.g. recent resume review, candidate replies, active hiring), "
        f"mention HR responsiveness in `notes` and `posting_freshness`.\n"
        f"5. Call `save_job` with all rubric fields filled (including `company_health` for AJ 欄, preserving existing `status` if already tracked). "
        f"If other rows for the same company already exist in the Sheet, also call `record_company_health_check` with `sync_same_company=True` to keep them in sync."
    )


@mcp.prompt()
def company_health_check(target: str = "", tier_filter: str = "Tier S, Tier A") -> str:
    """Run an employee-perspective company due diligence check (labor law, reviews/turnover, hours/comp, fundamentals) and sync to Sheet column AJ."""
    target_line = (
        f"Target company / job URL / 104 ID: {target.strip()}\n\n"
        if target.strip()
        else (
            f"Target: Active/Wishlist tracked jobs in Google Sheets matching `{tier_filter}` that still have an empty `companyHealth` (AJ 欄). "
            f"Group rows by company so each company is researched only ONCE.\n\n"
        )
    )
    return (
        f"Run an employee-perspective Company Health Check (員工視角公司體檢) and persist findings to Sheet column AJ (`companyHealth` / `公司體檢`):\n\n"
        f"{target_line}"
        f"Steps:\n"
        f"1. Load current Sheet context:\n"
        f"   - If a specific job URL/ID or company was given, call `lookup_job` or `list_jobs(company=..., include_details=True)` to inspect existing row(s), current `scoreCult` (S), `qolMod` (T), `workMode`, and whether `companyHealth` (AJ) already exists.\n"
        f"   - If no target was given, call `list_jobs(include_details=True)` and pick top active/Wishlist rows in `{tier_filter}` missing `companyHealth` (group by company; batch up to 5 companies per turn).\n"
        f"2. For each target company, call `research_company(company_name=..., job_url=..., include_website=False, include_health_check=True)` "
        f"to retrieve 104 company profile (`capital`, `employees`, `welfare`, `welfareTags`) plus `healthCheckWebQueries` and `healthCheckFramework`.\n"
        f"3. Use your built-in **Web Search** to verify all 4 employee-perspective pillars (strictly factual — never invent numbers, never bypass login walls/CAPTCHAs; if a source has tiny sample size or no public record, state it clearly):\n"
        f"   - **勞資糾紛**：近 3 年勞動部違法事業單位紀錄（勞基法、性平法、就業服務法）、裁罰／欠薪／集體爭議／無預警裁員新聞。\n"
        f"   - **員工評價**：面試趣／GoodJob／比薪水／PTT（Soft_Job, Tech_Job, Salary）／Glassdoor 綜合分數與全站/業內平均對照、關鍵細項（生活平衡、升遷、內部溝通、人才培育）、**平均在職年資（流動率訊號）**。\n"
        f"   - **工時與薪資**：實際日均/週均工時與加班頻率、實際薪資樣本（標註職稱、年資與資料年份），並與 104 福利表交叉比對是否有明顯落差（哪些福利要打折看）。\n"
        f"   - **公司體質**：上市櫃／興櫃／母公司或轉投資背景、成立年份、資本額與人數、近期營收／EPS／毛利率／成長率或募資動態（評估穩定度與欠薪風險）。\n"
        f"4. Present a crisp Traditional Chinese employee-perspective report (一句話結論 → 4 大面向重點 → 一句話總結 → 樣本數與離職者視角偏差提醒), "
        f"and compare findings against the Sheet's existing `scoreCult` (S 欄) & `qolMod` (T 欄):\n"
        f"   - If actual culture/turnover/OT/welfare materially contradicts the JD-only estimate, state the recommended calibrated `scoreCult` and/or `qolMod` and why.\n"
        f"5. Format a compact 5-section cell summary for AJ 欄 (`companyHealth`):\n"
        f"   ```text\n"
        f"   🟢/🟡/🔴 [總結] 一句話定位（含樣本量與離職者視角提醒）\n"
        f"   [勞資] ...\n"
        f"   [評價] ...\n"
        f"   [工時薪資] ...\n"
        f"   [體質] ...\n"
        f"   ```\n"
        f"6. Call `record_company_health_check(company_health=..., company=..., job_url=..., sync_same_company=True, score_cult=..., qol_mod=...)` "
        f"to write AJ 欄 across all rows of the same company and apply calibrated scores (note: if the same company has both Onsite and Hybrid roles, keep `apply_qol_to_same_company=False` unless verified applicable to all rows). "
        f"Report the updated rows and any before/after Total Score & Tier changes."
    )


@mcp.prompt()
def score_unscored_jobs(limit: int = 10) -> str:
    """Score unscored Wishlist jobs queued from the Chrome extension and batch-upsert them to Google Sheets."""
    return (
        f"Please score up to {limit} unscored jobs in my Job Application Tracker:\n\n"
        f"Steps:\n"
        f"1. Call `get_candidate_profile` and `get_scoring_rubric`.\n"
        f"2. Call `list_jobs(unscored_only=True, include_details=True, limit={limit})`.\n"
        f"3. For unscored jobs missing the full JD (or 104/Greenhouse URLs), "
        f"call `fetch_job_postings_batch(links)` (or `fetch_job_posting(link)` for single URLs) to get full JDs.\n"
        f"4. Score every job independently against the rubric (no score drift). "
        f"When `apply_analysis` is available on 104 postings, factor applicant competition and top competitor skills into `redFlags`, `cvAction`, and `notes`. "
        f"Also note `recruiterActivity` signals (recent resume review / candidate contact / active hiring) in `notes` when present.\n"
        f"5. Call `batch_upsert_jobs` with all scored records, then give me a concise summary table sorted by Tier & Total Score."
    )


@mcp.prompt()
def discover_and_score_jobs(preset: str = "", max_score: int = 10) -> str:
    """End-to-end Find Jobs -> Fit Check -> Log Result workflow across configured job boards."""
    preset_arg = f'preset="{preset}", ' if preset else ""
    return (
        f"Run the automated Find Jobs -> Fit Check -> Log Result workflow for my job search:\n\n"
        f"Steps:\n"
        f"1. Call `get_candidate_profile`, `get_scoring_rubric`, and `get_search_config`.\n"
        f"2. Call `find_jobs({preset_arg}exclude_tracked=True)` to discover fresh, untracked openings across the configured sources.\n"
        f"3. Triage the returned job list against my profile and pick up to {max_score} most promising candidates "
        f"(skip obvious non-fits, junior-floor roles, or wrong career tracks).\n"
        f"4. Call `fetch_job_postings_batch(links)` for the shortlisted jobs to fetch full JDs and 104 `apply_analysis` in one call (skip closed/failed rows).\n"
        f"5. Score every shortlisted job independently against the exact rubric (verify Tier/total with `compute_score_preview` if needed). "
        f"When `apply_analysis` is available on 104 postings, factor applicant competition and top competitor skills into `redFlags`, `cvAction`, and `notes`. "
        f"Also factor `recruiterActivity` (e.g. recent resume review, candidate replies, active hiring behavior) into `notes` and application priority.\n"
        f"6. Call `batch_upsert_jobs` to log all scored jobs to Google Sheets as `Wishlist` rows.\n"
        f"7. Report: (a) how many raw / untracked jobs were found per source (plus any source errors), "
        f"(b) a summary table of logged jobs sorted by Tier & Total Score, and "
        f"(c) top Tier S / Tier A leads ready for Resume Tailoring & Application."
    )


@mcp.prompt()
def interview_resume_evidence(focus: str = "") -> str:
    """Run a one-question-at-a-time evidence interview to uncover verified ownership, trade-offs, and metrics."""
    focus_line = f"Focus area requested by user: {focus}\n\n" if focus.strip() else ""
    return (
        f"Run a focused, one-question-at-a-time Resume Evidence Interview to strengthen my evidence bank:\n\n"
        f"{focus_line}"
        f"Steps:\n"
        f"1. Read my candidate profile (`get_candidate_profile` or `tracker://profile`) and current evidence bank "
        f"(`tracker://evidence-bank`). Optionally call `list_jobs(tier=\"Tier S\", include_details=True, limit=10)` "
        f"and `list_jobs(tier=\"Tier A\", include_details=True, limit=10)` to inspect recurring `redFlags` and `cvAction` "
        f"across top target roles.\n"
        f"2. Identify the SINGLE resume bullet or project entry where ONE missing fact — individual ownership vs team work, "
        f"an engineering decision/trade-off, scale/baseline, measurable outcome, or downstream adoption — will have the "
        f"highest screening impact.\n"
        f"3. Before asking, mentally check two plausible answers and confirm each would actually change how the bullet is written. "
        f"Skip anything already confirmed in `evidence_bank.md`.\n"
        f"4. Ask **STRICTLY ONE QUESTION AT A TIME**. Open by quoting the specific bullet/project under discussion and "
        f"asking one crisp, concrete question (no multi-part questionnaires).\n"
        f"5. Strict truthfulness rules:\n"
        f"   - NEVER invent numbers, baselines, timelines, or ownership claims.\n"
        f"   - Distinguish individual contribution from team results, measured figures from estimates, and observed outcomes from intended benefits.\n"
        f"   - Keep qualitative outcomes when exact numbers are unavailable.\n"
        f"6. After I answer:\n"
        f"   - Briefly reflect the confirmed factual claim back to me so I can correct any nuance.\n"
        f"   - Save the confirmed fact immediately via `save_confirmed_evidence(project=..., fact=..., metrics=..., tags=...)` "
        f"before moving to the next bullet or rewriting.\n"
        f"7. If I say 'pause' or 'stop', stop cleanly with confirmed facts saved. If I ask to rewrite, hand off directly "
        f"to bullet rewrites grounded strictly in confirmed facts."
    )


@mcp.prompt()
def tailor_for_job(job_url_or_query: str, include_company_research: bool = True) -> str:
    """Generate a grounded resume patch and de-AI cover letter for a target job, pausing for approval before saving."""
    research_flag = "True" if include_company_research else "False"
    research_step = (
        f"2. **Company Product Research + Employee Health Check (Official Site + Web Search):** Inspect `companyResearch` returned above "
        f"(104 company profile/welfare + official website business scope/products/tech + `healthCheckWebQueries`). If official website info is thin or missing, "
        f"call `research_company` with an explicit `company_url` if known AND use your built-in **Google / Web Search** "
        f"(starting with `companyResearch.suggestedWebQueries`) to verify the company's actual business scope, flagship products, "
        f"customer segment, and public engineering/tech stack. Never invent unverified company claims.\n"
        f"   - **Employee-Perspective Health Check (AJ 欄):** Check `job.companyHealth`. If it is blank (or stale), ALSO run `companyResearch.healthCheckWebQueries` "
        f"via built-in Web Search across the 4 pillars (勞資違法紀錄、面試趣/GoodJob/PTT 評價與平均年資、實報工時薪資 vs 104 福利表落差、公司財報/營收/母公司體質; "
        f"note sample size & former-employee bias; never bypass login walls/CAPTCHAs). Surface any deal-breaking red flags BEFORE drafting, "
        f"and save the 5-section summary to Sheet column AJ via `record_company_health_check(..., sync_same_company=True)` (calibrating `score_cult`/`qol_mod` if findings materially differ from JD-only scores).\n"
        f"3. Check `candidateContext.missingLocalFiles`. If `shared/evidence_bank.md` or `shared/cover_letter_voice.md` "
        f"is missing, note it briefly and continue using the available context (never fabricate missing project facts).\n"
        f"4. Produce TWO outputs for my review BEFORE saving anything:\n"
        if include_company_research
        else (
            f"2. Check `candidateContext.missingLocalFiles`. If `shared/evidence_bank.md` or `shared/cover_letter_voice.md` "
            f"is missing, note it briefly and continue using the available context (never fabricate missing project facts).\n"
            f"3. Produce TWO outputs for my review BEFORE saving anything:\n"
        )
    )
    pause_num = "5" if include_company_research else "4"
    save_num = "6" if include_company_research else "5"
    return (
        f"Tailor my resume bullets and cover letter for this target job:\n"
        f"Target: {job_url_or_query}\n\n"
        f"Steps:\n"
        f"1. Call `get_tailoring_context(job_url_or_query={job_url_or_query!r}, refresh_jd=True, include_company_research={research_flag})` "
        f"to load the Sheet record, candidate docs, live full JD + 104 `apply_analysis`, and company research.\n"
        f"{research_step}"
        f"   **(A) Targeted Resume Patch (3–5 specific edits):**\n"
        f"   - Map each bullet rewrite or section/ordering tweak directly to the JD's must-haves, `cvAction`, "
        f"the company's real product/business domain, and 104 `apply_analysis` top competitor skills/seniority baseline (when available).\n"
        f"   - Show Original Wording -> Proposed Wording -> Evidence Source (`profile.md` / `evidence_bank.md`).\n"
        f"   - Ground every edit strictly in confirmed facts (distinguish individual vs team work, measured vs estimated). "
        f"Flag any unverified detail as `[NEEDS CONFIRMATION]` instead of guessing or inventing numbers.\n"
        f"   **(B) De-AI Cover Letter (ready to paste):**\n"
        f"   - Match the JD language: ~180–260 Traditional Chinese chars (104-ready, avoid exceeding ~280 chars) or concise ~110–160 words English.\n"
        f"   - Model phrasing and tone closely on `cover_letter_voice.md`.\n"
        f"   - Pick ONLY the 2 most relevant achievements addressing the role's concrete technical pain points and `apply_analysis` competitor gaps; "
        f"naturally mention the short company name (without legal suffixes like 股份有限公司), clean core role title (without job codes/brackets), "
        f"and **at most 1 concrete verified product/business context** from your company research (use it to connect directly to a technical pain point, "
        f"never as generic flattery like 「久仰貴司為業界領導者」); keep sentences short and breathable (never cram 4–5 projects into one run-on sentence).\n"
        f"   - Strict De-AI & plain-text rules: ZERO sycophantic clichés (no 「深感榮幸 / 為貴司賦能 / 賦能 / 高度熱忱 / 至關重要 / "
        f"深入探討 / 不僅僅是...更是... / 作為一名熱忱的」 or 'thrilled to apply / passionate self-starter / leverage synergies'), "
        f"ZERO 4-byte emojis (🚀🎯💡💼), ZERO Markdown backticks/bold or unexplained internal codenames, and NEVER tack parenthetical "
        f"credentials/test scores like `(TOEFL ... / TOEIC ...)` or school names onto unrelated sentences (mention English or degrees only when the JD asks for them, in a natural clause).\n"
        f"{pause_num}. **PAUSE FOR MY EXPLICIT CONFIRMATION.** Show the selected `cv_version` label — strictly pick one of the exact "
        f"`Resume Tracks Available` names listed in `shared/profile.md` when defined (never invent ad-hoc names not in "
        f"`profile.md`; only use a custom tag like `v2026-12-07-company-role` if no exact tracks are listed) — "
        f"and ask whether I want to tweak anything before saving.\n"
        f"{save_num}. ONLY AFTER I approve:\n"
        f"   - Call `save_tailoring_draft(company=..., role=..., cv_version=..., resume_edits_md=..., cover_letter_text=..., job_url=...)`.\n"
        f"   - Call `record_tailoring_result(job_url=..., cv_version=..., cover_letter_text=..., note_append=...)` to log "
        f"the CV version (column Y), Cover Letter (column AH), and a concise tailoring note (column V) without touching "
        f"status, scores, or interview dates. Present the returned `apply_url` (when available) so I can open the 104 apply form directly.\n"
        f"   - Never submit any external job application automatically."
    )


@mcp.prompt()
def sync_resume_to_profile(resume_text: str = "") -> str:
    """Sync a full resume (LaTeX, Markdown, or plain text) into shared/profile.md, evidence_bank.md, optional voice guide, and mirror to extension/shared/."""
    resume_block = (
        f"Updated Resume Input:\n```\n{resume_text.strip()}\n```\n\n"
        if resume_text.strip()
        else "The user will provide their updated resume (LaTeX, Markdown, or plain text) in the conversation.\n\n"
    )
    return (
        f"Sync my updated resume into the Job Application Tracker single-source files (`shared/`) and mirror to `extension/shared/`:\n\n"
        f"{resume_block}"
        f"Steps:\n"
        f"1. Call `get_candidate_docs()` first to read existing `shared/profile.md`, `shared/evidence_bank.md`, and "
        f"`shared/cover_letter_voice.md`.\n"
        f"2. Parse the supplied resume carefully (supporting LaTeX conditionals such as `\\ifaimode` multi-track variants, "
        f"Markdown, or plain text). Strict truthfulness: NEVER invent metrics, timelines, employers, or skills.\n"
        f"3. Prepare updates while preserving existing user preferences:\n"
        f"   - **`shared/profile.md`:** Keep concise (~10–25 high-density lines) and anonymized so single/batch scoring stays sharp. "
        f"Preserve existing `Target Roles`, `Target Floor`, and `Commute Anchor` unless the user explicitly changed them. "
        f"Include education, languages (e.g., TOEFL/TOEIC), certifications, core stacks, verified flagship metrics, and available resume tracks.\n"
        f"   - **`shared/evidence_bank.md` (`evidence_entries`):** Break concrete roles and projects into structured entries "
        f"(`project`, `fact`, `metrics`, `tags`). Use `evidence_mode='merge'` by default (which deduplicates and auto-removes template "
        f"`(Example)` blocks while keeping previously interviewed facts), or `evidence_mode='replace'` if the user explicitly asks for a full rebuild.\n"
        f"   - **`shared/cover_letter_voice.md` (optional):** Only update if sample metrics/highlights became stale or still contain "
        f"placeholder examples; strictly preserve Anti-Cliché rules, Tone Selection Guide, and the user's personal phrasing.\n"
        f"4. Call `sync_candidate_profile(profile_md=..., evidence_entries=..., evidence_mode=..., cover_letter_voice_md=..., sync_extension=True)` "
        f"(or pause for confirmation first if major preferences would be removed).\n"
        f"5. Summarize every updated file and remind me to click Reload on the Chrome Extension at `chrome://extensions` "
        f"whenever `extension/shared/profile.md` was synced."
    )


@mcp.prompt()
def apply_jobs(mode: str = "", target: str = "") -> str:
    """Apply to tailored 104 / Yourator Wishlist jobs using Playwright in user-chosen Mode A (prefill) or Mode B (auto_submit)."""
    mode_line = (
        f"Requested apply mode: `{mode.strip()}`.\n"
        if mode.strip()
        else "Ask me to choose between **Mode A (`prefill` — semi-auto visible review)** and **Mode B (`auto_submit` — confirmed auto-submit with safety valves)** if I haven't specified one.\n"
    )
    target_line = f"Target job(s): {target.strip()}\n" if target.strip() else "Target: ready Wishlist jobs in Google Sheets that already have both `cvVersion` and `coverLetter`.\n"
    return (
        f"Help me apply to tailored 104 / Yourator native job postings via Playwright:\n\n"
        f"{target_line}{mode_line}\n"
        f"Steps:\n"
        f"1. If no specific URLs were given, call `list_jobs(status='Wishlist', include_details=True)` and filter to "
        f"104 / Yourator roles that already have `cvVersion` and `coverLetter` populated.\n"
        f"2. Confirm which mode I want to use:\n"
        f"   - **Mode A (`mode='prefill'`)**: Opens a visible Chrome window, selects the specified resume, fills the "
        f"cover letter, and pauses before clicking Submit (auto-syncing Sheet once I click Submit manually).\n"
        f"   - **Mode B (`mode='auto_submit'`)**: First call `apply_to_job` / `apply_to_jobs_batch` with `confirm_submit=False` "
        f"and show me a clean confirmation table (Company, Role, Resume Track, Cover Letter preview/length, Blocking Issues).\n"
        f"3. For Mode B, **PAUSE FOR MY EXPLICIT APPROVAL** before calling again with `confirm_submit=True`. "
        f"Never auto-submit without explicit confirmation.\n"
        f"4. Report per-job outcomes clearly (submitted / prefilled / needs_manual_review with extra questions or resume mismatch / login_required)."
    )


if __name__ == "__main__":
    print("[job-tracker-mcp] Starting MCPServer over stdio...", file=sys.stderr)
    mcp.run(transport="stdio")
