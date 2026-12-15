"""Dual-mode Playwright job application automation for 104 and Yourator native apply.

Supports two user-selectable modes:
- Mode A (`prefill`, default): Opens a visible (headed) browser window using the shared
  Playwright persistent profile, selects the Sheet-specified resume (`cvVersion`), fills
  the tailored cover letter (`coverLetter`), and STOPS before submission so the user can
  review and manually click submit. A passive background watcher observes manual submission
  and automatically syncs `Applied` back to Google Sheets when confirmed.
- Mode B (`auto_submit`): Requires explicit `confirm_submit=True` (otherwise returns a safe
  confirmation preview without opening a browser). Before clicking submit, enforces strict
  safety valves: exact resume match, cover letter present and within limits, zero extra
  company screening questions, zero CAPTCHA/login walls, and human-like pacing. On confirmed
  submission, automatically calls Apps Script `markApplied` to log `Applied` in Google Sheets.
"""

from __future__ import annotations

import asyncio
from datetime import datetime
import os
import random
import re
import sys
from typing import Any
from urllib.parse import urlparse

from browser_manager import BrowserManager, detect_block_or_challenge
from gas_client import AppsScriptClient
from tailoring import match_tracked_jobs, parse_job_url_or_104_id

VALID_APPLY_MODES = ("prefill", "auto_submit")
MAX_BATCH_APPLY_JOBS = 5
MAX_104_COVER_LETTER_CHARS = 2000
BATCH_AUTO_SUBMIT_DELAY_RANGE: tuple[float, float] = (8.0, 15.0)
MAX_BATCH_SAVE_104_JOBS = 20
DEFAULT_SAVE_104_TIERS: tuple[str, ...] = ("Tier S", "Tier A", "Tier B")
BATCH_SAVE_104_DELAY_RANGE: tuple[float, float] = (3.0, 6.0)
SUBMIT_CONFIRM_TIMEOUT_SECONDS = 12.0
PREFILL_MANUAL_WATCH_TIMEOUT_SECONDS = 600.0  # 10 minutes passive watch

BLOCKED_EXISTING_STATUSES = {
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


def get_default_apply_mode() -> str:
    raw = (os.environ.get("JOB_TRACKER_APPLY_DEFAULT_MODE") or "prefill").strip().lower()
    return raw if raw in VALID_APPLY_MODES else "prefill"


def resolve_apply_mode(mode: str | None) -> str:
    clean = (mode or "").strip().lower()
    if not clean:
        return get_default_apply_mode()
    if clean not in VALID_APPLY_MODES:
        raise ValueError(
            f"Invalid apply mode '{mode}'. Must be one of: {', '.join(VALID_APPLY_MODES)}."
        )
    return clean


def _today_ymd() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def _now_tw_str() -> str:
    return datetime.now().strftime("%Y/%m/%d %H:%M:%S")


def normalize_resume_label(label: str) -> str:
    """Normalize resume names for reliable matching (case/whitespace/percent-prefix tolerant)."""
    cleaned = re.sub(r"[\r\n\t]+", " ", str(label or ""))
    cleaned = re.sub(r"[▾▼▲▴]", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    without_pct = re.sub(r"^\d{1,3}%\s*", "", cleaned).strip()
    if without_pct:
        cleaned = without_pct
    cleaned = re.sub(r"\s*_\s*", "_", cleaned)
    cleaned = re.sub(r"\s*/\s*", " / ", cleaned)
    return cleaned.casefold()


def detect_apply_target(url: str) -> dict[str, str] | None:
    """Parse a supported 104 or Yourator job URL into board, jobId, canonicalUrl, and applyUrl."""
    raw = (url or "").strip()
    if not raw:
        return None

    is_url, normalized = parse_job_url_or_104_id(raw)
    target = normalized if is_url else raw
    parsed = urlparse(target)
    host = parsed.netloc.lower()

    if host in ("www.104.com.tw", "104.com.tw"):
        m = re.match(r"^/job/([a-zA-Z0-9]+)(?:/|$)", parsed.path)
        if m and m.group(1).lower() != "apply":
            job_id = m.group(1)
            canonical = f"https://www.104.com.tw/job/{job_id}"
            return {
                "board": "104",
                "domain": "104.com.tw",
                "jobId": job_id,
                "canonicalUrl": canonical,
                "applyUrl": f"{canonical}?apply-form",
            }

    if host in ("www.yourator.co", "yourator.co"):
        m = re.match(
            r"^/companies/([^/?#]+)/jobs/(\d+)(?:/(check_resume))?/?$",
            parsed.path,
            re.IGNORECASE,
        )
        if m:
            slug, job_id = m.group(1), m.group(2)
            canonical = f"https://www.yourator.co/companies/{slug}/jobs/{job_id}"
            return {
                "board": "yourator",
                "domain": "yourator.co",
                "companySlug": slug,
                "jobId": job_id,
                "canonicalUrl": canonical,
                "applyUrl": f"{canonical}/check_resume",
            }

    return None


async def resolve_apply_job_spec(
    client: AppsScriptClient,
    job_url_or_query: str,
    *,
    cv_version_override: str = "",
    cover_letter_override: str = "",
    sheet_name: str = "",
    allow_reapply: bool = False,
) -> dict[str, Any]:
    """Resolve Sheet record + board metadata + preflight readiness for one target job."""
    query = (job_url_or_query or "").strip()
    if not query:
        return {
            "ok": False,
            "status": "invalid_input",
            "error": "job_url_or_query must be a non-empty URL, 104 job ID, or company/role query.",
        }

    sheet_kwargs = {"sheet_name": sheet_name.strip()} if sheet_name.strip() else {}
    is_url, candidate_url = parse_job_url_or_104_id(query)

    record: dict[str, Any] | None = None
    other_matches: list[dict[str, Any]] = []

    if is_url:
        lookup = await client.lookup_job(url=candidate_url, **sheet_kwargs)
        if not lookup.get("ok"):
            return {
                "ok": False,
                "status": "sheet_error",
                "error": lookup.get("error") or "Failed to look up job in Google Sheets.",
            }
        if lookup.get("found") and isinstance(lookup.get("record"), dict):
            record = lookup["record"]
    else:
        listed = await client.list_jobs(include_details=True, **sheet_kwargs)
        if not listed.get("ok"):
            return {
                "ok": False,
                "status": "sheet_error",
                "error": listed.get("error") or "Failed to list jobs from Google Sheets.",
            }
        matches = match_tracked_jobs(listed.get("jobs") or [], query)
        if not matches:
            return {
                "ok": False,
                "status": "not_found",
                "error": f"No tracked job matched query '{query}' in Google Sheets.",
            }
        record = matches[0]
        if len(matches) > 1:
            other_matches = [
                {
                    "rowIndex": m.get("rowIndex"),
                    "company": m.get("company"),
                    "role": m.get("role"),
                    "link": m.get("link"),
                }
                for m in matches[1:5]
            ]

    resolved_url = str((record or {}).get("link") or (candidate_url if is_url else "")).strip()
    target = detect_apply_target(resolved_url)
    if target is None:
        return {
            "ok": False,
            "status": "unsupported_board",
            "error": (
                f"Playwright apply automation currently supports 104 and Yourator native apply only "
                f"(got URL: {resolved_url or query})."
            ),
            "foundInSheet": record is not None,
        }

    company = str((record or {}).get("company") or "").strip()
    role = str((record or {}).get("role") or "").strip()
    current_status = str((record or {}).get("status") or "").strip()
    row_index = (record or {}).get("rowIndex")
    cv_version = (cv_version_override or "").strip() or str((record or {}).get("cvVersion") or "").strip()
    cover_letter = (cover_letter_override or "").strip() or str((record or {}).get("coverLetter") or "").strip()

    blocking_issues: list[str] = []
    warnings: list[str] = []

    if current_status in BLOCKED_EXISTING_STATUSES and not allow_reapply:
        blocking_issues.append(
            f"Sheet status is already '{current_status}' (pass allow_reapply=True to override)."
        )
    if not cv_version:
        blocking_issues.append("Missing cvVersion (Col Y). Run tailor_for_job or pass cv_version explicitly.")
    if not cover_letter:
        blocking_issues.append("Missing coverLetter (Col AH). Run tailor_for_job or pass cover_letter explicitly.")
    if target["board"] == "104" and len(cover_letter) > MAX_104_COVER_LETTER_CHARS:
        blocking_issues.append(
            f"104 coverLetter is {len(cover_letter)} chars (exceeds {MAX_104_COVER_LETTER_CHARS}-char limit)."
        )
    if record is None:
        warnings.append("Job is not tracked in Google Sheets yet; post-submit markApplied will not find an existing row.")

    spec: dict[str, Any] = {
        "ok": True,
        "board": target["board"],
        "domain": target["domain"],
        "jobId": target["jobId"],
        "link": target["canonicalUrl"],
        "applyUrl": target["applyUrl"],
        "foundInSheet": record is not None,
        "rowIndex": row_index,
        "company": company,
        "role": role,
        "currentStatus": current_status,
        "cvVersion": cv_version,
        "coverLetter": cover_letter,
        "coverLetterLength": len(cover_letter),
        "maxCoverLetterLength": MAX_104_COVER_LETTER_CHARS if target["board"] == "104" else None,
        "readyForAutoSubmit": len(blocking_issues) == 0,
        "blockingIssues": blocking_issues,
        "warnings": warnings,
        "sheetName": sheet_name.strip(),
    }
    if other_matches:
        spec["otherMatches"] = other_matches
    return spec


def build_confirmation_preview(spec: dict[str, Any]) -> dict[str, Any]:
    """Build a concise user-reviewable preview before `auto_submit` executes."""
    return {
        "ok": True,
        "mode": "auto_submit",
        "status": "confirmation_required",
        "readyToSubmit": spec["readyForAutoSubmit"],
        "blockingIssues": spec["blockingIssues"],
        "warnings": spec["warnings"],
        "preview": {
            "board": spec["board"],
            "rowIndex": spec["rowIndex"],
            "company": spec["company"],
            "role": spec["role"],
            "currentStatus": spec["currentStatus"],
            "link": spec["link"],
            "applyUrl": spec["applyUrl"],
            "cvVersion": spec["cvVersion"],
            "coverLetter": spec["coverLetter"],
            "coverLetterLength": spec["coverLetterLength"],
            "maxCoverLetterLength": spec["maxCoverLetterLength"],
        },
        "message": (
            "Review the resume track (`cvVersion`) and cover letter above with the user. "
            "Re-call with `mode='auto_submit', confirm_submit=True` ONLY after the user explicitly approves, "
            "or switch to `mode='prefill'` to open a visible browser window for manual review and click."
        ),
    }


# ---------------------------------------------------------------------------
# 104 DOM Helpers (executed inside Playwright Page)
# ---------------------------------------------------------------------------

_JS_FIND_104_MODAL_AND_STATE = r"""() => {
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const normBtn = (el) => String(el?.innerText || el?.textContent || el?.value || '').replace(/\s+/g, '').trim();

  const bodyText = (document.body?.innerText || '').slice(0, 4000);
  if (/你要找的職缺已關閉了|此職缺已關閉|工作已關閉/.test(bodyText)) {
    return { state: 'closed' };
  }

  const headerBtns = [...document.querySelectorAll('button[data-gtm-head="應徵"], .job-header__btn button, .job-header button')];
  for (const b of headerBtns) {
    if (!isVis(b)) continue;
    const t = normBtn(b);
    if (/已應徵|應徵紀錄|您已應徵/.test(t)) {
      return { state: 'already_applied', buttonText: t };
    }
  }

  const findSubmit = (scope) => {
    for (const el of scope.querySelectorAll('button, [role="button"], input[type="submit"], a')) {
      if (!isVis(el)) continue;
      const t = normBtn(el);
      if (t === '確認送出' || /^(?:確認送出|送出應徵|確認應徵|立即送出)$/.test(t)) return el;
    }
    return null;
  };

  const findCoverTextarea = (scope) => {
    const tas = [...scope.querySelectorAll('textarea')].filter(isVis);
    let best = null;
    let bestScore = 0;
    for (const ta of tas) {
      let score = 0;
      const attrs = [ta.getAttribute('placeholder') || '', ta.getAttribute('name') || '', ta.getAttribute('id') || ''].join(' ');
      if (ta.getAttribute('maxlength') === '2000' || ta.maxLength === 2000) score += 8;
      if (/推薦信|自我介紹|推薦語|cover|recommend|intro/i.test(attrs)) score += 6;
      let anc = ta.parentElement;
      for (let d = 0; d < 4 && anc && anc !== scope && anc !== document.body; d++, anc = anc.parentElement) {
        const txt = (anc.textContent || '');
        if (txt.length <= 1500) {
          if (txt.includes('自我推薦信')) score += 10;
          if (/\d+\s*\/\s*2000/.test(txt)) score += 8;
          if (d <= 2 && /應徵問題|企業提問|必答題/.test(txt) && !txt.includes('自我推薦信')) score -= 8;
        }
      }
      if (score > bestScore) { bestScore = score; best = ta; }
    }
    if (best && bestScore > 0) return best;
    if (tas.length === 1 && (scope.textContent || '').includes('自我推薦信')) return tas[0];
    return null;
  };

  const modals = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, .jb-modal, .dialog, [class*="modal"], [class*="dialog"]')]
    .filter((el) => el !== document.body && el !== document.documentElement && isVis(el))
    .sort((a, b) => (a.textContent?.length || 0) - (b.textContent?.length || 0));

  for (const m of modals) {
    const txt = (m.innerText || '');
    if (/會員登入|登入\s*104|請先登入/.test(txt) && !findCoverTextarea(m)) {
      return { state: 'login_required' };
    }
    const ta = findCoverTextarea(m);
    const submit = findSubmit(m);
    if (ta && submit) {
      return { state: 'modal_open' };
    }
  }

  return { state: 'modal_not_open' };
}"""


_JS_INSPECT_104_RESUME = r"""() => {
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const clean = (s) => String(s || '').replace(/[\r\n\t]+/g, ' ').replace(/[▾▼▲▴]/g, ' ').replace(/\s+/g, ' ').trim();
  const findModal = () => {
    const modals = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, .jb-modal, .dialog, [class*="modal"], [class*="dialog"]')]
      .filter((el) => el !== document.body && isVis(el))
      .sort((a, b) => (a.textContent?.length || 0) - (b.textContent?.length || 0));
    return modals.find((m) => (m.textContent || '').includes('自我推薦信') && m.querySelector('textarea')) || document.body;
  };
  const modal = findModal();
  const labelNodes = [...modal.querySelectorAll('label, div, span, p, h2, h3, h4, dt, strong')].filter((el) => {
    if (!isVis(el) || el.querySelector('textarea, select, input')) return false;
    const txt = (el.textContent || '').replace(/\s+/g, '').trim();
    return /^(?:選擇履歷|應徵履歷|使用履歷|履歷表)[:：]?$/.test(txt);
  });

  for (const labelEl of labelNodes) {
    let container = labelEl.parentElement;
    for (let depth = 0; depth < 3 && container && container !== modal; depth++, container = container.parentElement) {
      const sel = container.querySelector('select');
      if (sel && isVis(sel)) {
        const options = [...sel.options].map((o) => clean(o.textContent));
        const selected = clean(sel.selectedOptions?.[0]?.textContent || sel.options?.[sel.selectedIndex]?.textContent || '');
        return { kind: 'native_select', selected, options };
      }
      const ctrl = container.querySelector('[role="combobox"], .multiselect, [class*="dropdown"], [class*="select"], input[readonly]');
      if (ctrl && isVis(ctrl)) {
        const clone = ctrl.cloneNode(true);
        clone.querySelectorAll('ul, ol, [role="listbox"], .dropdown-menu, [class*="menu"], [class*="options"], svg, i').forEach((n) => n.remove());
        const selected = clean(ctrl.tagName === 'INPUT' ? ctrl.value : clone.textContent);
        const hiddenOpts = [...ctrl.querySelectorAll('li, [role="option"], .multiselect__element, .dropdown-item')]
          .map((o) => clean(o.textContent))
          .filter(Boolean);
        return { kind: 'custom_dropdown', selected, options: [...new Set(hiddenOpts)] };
      }
    }
  }
  return { kind: 'not_found', selected: '', options: [] };
}"""


_JS_SELECT_104_RESUME = r"""async (targetNorm) => {
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const clean = (s) => String(s || '').replace(/[\r\n\t]+/g, ' ').replace(/[▾▼▲▴]/g, ' ').replace(/\s+/g, ' ').trim();
  const norm = (s) => clean(s).replace(/^\d{1,3}%\s*/, '').replace(/\s*_\s*/g, '_').replace(/\s*\/\s*/g, ' / ').toLowerCase();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const modals = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, .jb-modal, .dialog, [class*="modal"], [class*="dialog"]')]
    .filter((el) => el !== document.body && isVis(el))
    .sort((a, b) => (a.textContent?.length || 0) - (b.textContent?.length || 0));
  const modal = modals.find((m) => (m.textContent || '').includes('自我推薦信') && m.querySelector('textarea')) || document.body;

  const labelNodes = [...modal.querySelectorAll('label, div, span, p, h2, h3, h4, dt, strong')].filter((el) => {
    if (!isVis(el) || el.querySelector('textarea, select, input')) return false;
    const txt = (el.textContent || '').replace(/\s+/g, '').trim();
    return /^(?:選擇履歷|應徵履歷|使用履歷|履歷表)[:：]?$/.test(txt);
  });

  for (const labelEl of labelNodes) {
    let container = labelEl.parentElement;
    for (let depth = 0; depth < 3 && container && container !== modal; depth++, container = container.parentElement) {
      const sel = container.querySelector('select');
      if (sel && isVis(sel)) {
        const opts = [...sel.options];
        const available = opts.map((o) => clean(o.textContent)).filter(Boolean);
        const current = clean(sel.selectedOptions?.[0]?.textContent || '');
        if (norm(current) === targetNorm) {
          return { matched: true, changed: false, selected: current, available };
        }
        const matchOpt = opts.find((o) => norm(o.textContent) === targetNorm);
        if (!matchOpt) {
          return { matched: false, changed: false, selected: current, available };
        }
        sel.value = matchOpt.value;
        sel.dispatchEvent(new Event('input', { bubbles: true }));
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(200);
        const after = clean(sel.selectedOptions?.[0]?.textContent || '');
        return { matched: norm(after) === targetNorm, changed: true, selected: after, available };
      }

      const ctrl = container.querySelector('[role="combobox"], .multiselect, [class*="dropdown"], [class*="select"], input[readonly]');
      if (ctrl && isVis(ctrl)) {
        const readSelected = () => {
          const clone = ctrl.cloneNode(true);
          clone.querySelectorAll('ul, ol, [role="listbox"], .dropdown-menu, [class*="menu"], [class*="options"], svg, i').forEach((n) => n.remove());
          return clean(ctrl.tagName === 'INPUT' ? ctrl.value : clone.textContent);
        };
        const current = readSelected();
        if (norm(current) === targetNorm) {
          return { matched: true, changed: false, selected: current, available: [current] };
        }

        const trigger = ctrl.querySelector('.multiselect__select, .multiselect__tags, [class*="toggle"], button, input') || ctrl;
        trigger.click();
        await sleep(350);

        const optCandidates = [
          ...ctrl.querySelectorAll('li, [role="option"], .multiselect__option, .dropdown-item, [class*="option"]'),
          ...modal.querySelectorAll('[role="listbox"] [role="option"], .dropdown-menu li, .dropdown-menu a, .dropdown-menu button, .multiselect__option'),
        ].filter((o) => isVis(o) && !o.querySelector('ul, ol'));

        const seen = new Set();
        const uniqueOpts = [];
        for (const o of optCandidates) {
          const t = clean(o.textContent);
          if (!t || seen.has(t) || /^(?:預覽履歷|系統預設|自訂推薦信)/.test(t)) continue;
          seen.add(t);
          uniqueOpts.push({ el: o, text: t });
        }
        const available = uniqueOpts.map((x) => x.text);
        const found = uniqueOpts.find((x) => norm(x.text) === targetNorm);
        if (!found) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          return { matched: false, changed: false, selected: current, available };
        }
        found.el.click();
        await sleep(350);
        const after = readSelected();
        return { matched: norm(after) === targetNorm || norm(found.text) === targetNorm, changed: true, selected: after || found.text, available };
      }
    }
  }
  return { matched: false, changed: false, selected: '', available: [] };
}"""


_JS_FILL_104_COVER_AND_CHECK_QUESTIONS = r"""(coverText) => {
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  const modals = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, .jb-modal, .dialog, [class*="modal"], [class*="dialog"]')]
    .filter((el) => el !== document.body && isVis(el))
    .sort((a, b) => (a.textContent?.length || 0) - (b.textContent?.length || 0));
  const modal = modals.find((m) => (m.textContent || '').includes('自我推薦信') && m.querySelector('textarea')) || document.body;

  const tas = [...modal.querySelectorAll('textarea')].filter(isVis);
  let coverTa = null;
  let bestScore = 0;
  for (const ta of tas) {
    let score = 0;
    const attrs = [ta.getAttribute('placeholder') || '', ta.getAttribute('name') || '', ta.getAttribute('id') || ''].join(' ');
    if (ta.getAttribute('maxlength') === '2000' || ta.maxLength === 2000) score += 8;
    if (/推薦信|自我介紹|推薦語|cover|recommend|intro/i.test(attrs)) score += 6;
    let anc = ta.parentElement;
    for (let d = 0; d < 4 && anc && anc !== modal && anc !== document.body; d++, anc = anc.parentElement) {
      const txt = anc.textContent || '';
      if (txt.length <= 1500) {
        if (txt.includes('自我推薦信')) score += 10;
        if (/\d+\s*\/\s*2000/.test(txt)) score += 8;
        if (d <= 2 && /應徵問題|企業提問|必答題/.test(txt) && !txt.includes('自我推薦信')) score -= 8;
      }
    }
    if (score > bestScore) { bestScore = score; coverTa = ta; }
  }
  if (!coverTa && tas.length === 1) coverTa = tas[0];

  let filled = false;
  let actualLength = 0;
  if (coverTa && coverText) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    if (typeof setter === 'function') setter.call(coverTa, coverText);
    else coverTa.value = coverText;
    coverTa.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    coverTa.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
    filled = true;
    actualLength = (coverTa.value || '').length;
  }

  // Detect extra screening questions / required custom inputs inside modal
  const extraQuestions = [];
  for (const ta of tas) {
    if (ta === coverTa) continue;
    const ctx = clean((ta.parentElement?.innerText || ta.getAttribute('placeholder') || 'Extra textarea question')).slice(0, 120);
    extraQuestions.push(`Extra textarea: ${ctx}`);
  }
  const modalText = modal.innerText || '';
  if (/應徵問題|企業提問|必答題|補充問題|公司提問|職務問題/.test(modalText)) {
    extraQuestions.push('Detected company screening questions section (應徵問題/企業提問)');
  }
  const extraInputs = [...modal.querySelectorAll('input[type="text"], input[type="number"], input[type="url"], input[type="file"], input[required]')].filter((inp) => {
    if (!isVis(inp) || inp.readOnly) return false;
    const ctx = clean(inp.closest('div, label, fieldset')?.innerText || '');
    if (/選擇履歷|自我推薦信|系統預設|儲存此次修改|新增自我推薦信|搜尋/.test(ctx)) return false;
    return true;
  });
  for (const inp of extraInputs) {
    const label = clean(inp.getAttribute('placeholder') || inp.closest('div, label')?.innerText || inp.name || 'Required input').slice(0, 100);
    extraQuestions.push(`Extra input: ${label}`);
  }

  return {
    filled,
    actualLength,
    extraQuestions: [...new Set(extraQuestions)],
  };
}"""


_JS_CLICK_104_SUBMIT = r"""() => {
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const normBtn = (el) => String(el?.innerText || el?.textContent || el?.value || '').replace(/\s+/g, '').trim();
  const modals = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], .modal, .jb-modal, .dialog, [class*="modal"], [class*="dialog"]')]
    .filter((el) => el !== document.body && isVis(el))
    .sort((a, b) => (a.textContent?.length || 0) - (b.textContent?.length || 0));
  const modal = modals.find((m) => (m.textContent || '').includes('自我推薦信')) || document;
  for (const el of modal.querySelectorAll('button, [role="button"], input[type="submit"], a')) {
    if (!isVis(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
    const t = normBtn(el);
    if (t === '確認送出' || /^(?:確認送出|送出應徵|確認應徵|立即送出)$/.test(t)) {
      el.click();
      return { clicked: true, buttonText: t };
    }
  }
  return { clicked: false, buttonText: '' };
}"""


_JS_CHECK_104_SUBMIT_STATUS = r"""() => {
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const href = window.location.href;
  const bodyText = (document.body?.innerText || '');

  if (/\/job\/apply\/done/i.test(window.location.pathname)) {
    if (/應徵失敗|送出失敗|無法應徵|系統發生錯誤/.test(bodyText)) {
      return { status: 'failed', reason: '104 apply done page showed error', href };
    }
    return { status: 'confirmed', reason: 'Redirected to 104 /job/apply/done', href };
  }

  for (const el of document.querySelectorAll('[role="alert"], .alert-danger, .error, .is-invalid, .text-danger, [class*="error"], [class*="fail"]')) {
    if (!isVis(el)) continue;
    const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (txt.length >= 2 && txt.length <= 240 && /應徵失敗|送出失敗|無法應徵|系統忙碌|系統發生錯誤|請填|不得為空|超過|字數上限|請先登入/.test(txt)) {
      return { status: 'failed', reason: txt, href };
    }
  }

  for (const el of document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="status"], .modal, .dialog, .toast, [class*="modal"], [class*="success"], [class*="complete"]')) {
    if (!isVis(el)) continue;
    const txt = (el.textContent || '');
    if (txt.length <= 1200 && /應徵成功|已完成應徵|投遞完成|已收到您的應徵|已送出應徵|履歷已送出|投遞成功/.test(txt)) {
      return { status: 'confirmed', reason: '104 success banner detected', href };
    }
  }

  const headerBtns = [...document.querySelectorAll('button[data-gtm-head="應徵"], .job-header__btn button, .job-header button')];
  for (const b of headerBtns) {
    if (!isVis(b)) continue;
    const t = String(b.innerText || b.textContent || '').replace(/\s+/g, '').trim();
    if (/已應徵|應徵紀錄|您已應徵/.test(t)) {
      return { status: 'confirmed', reason: `Primary apply button updated to ${t}`, href };
    }
  }

  return { status: 'pending', href };
}"""


# ---------------------------------------------------------------------------
# Yourator Native Apply (/check_resume) DOM Helpers
# ---------------------------------------------------------------------------

_JS_SELECT_YOURATOR_RESUME_AND_FILL = r"""async ({ targetNorm, coverText }) => {
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const clean = (s) => String(s || '').replace(/[\r\n\t]+/g, ' ').replace(/[▾▼▲▴]/g, ' ').replace(/\s+/g, ' ').trim();
  const stripPct = (s) => clean(s).replace(/^\d{1,3}%\s*/, '').trim() || clean(s);
  const norm = (s) => stripPct(s).replace(/\s*_\s*/g, '_').replace(/\s*\/\s*/g, ' / ').toLowerCase();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let resumeResult = { matched: false, changed: false, selected: '', available: [] };

  const labelEl = [...document.querySelectorAll('label, div, span, p, h2, h3, h4, dt, strong')].find((el) => {
    if (!isVis(el) || el.querySelector('textarea, select, input')) return false;
    const txt = (el.textContent || '').replace(/[\s*＊:：]+/g, '').trim();
    return /^(?:選擇本次投遞之履歷表|選擇履歷表|選擇履歷|投遞履歷)$/.test(txt);
  });

  if (labelEl) {
    let container = labelEl.parentElement;
    for (let depth = 0; depth < 3 && container && container !== document.body; depth++, container = container.parentElement) {
      const sel = container.querySelector('select');
      if (sel && isVis(sel)) {
        const opts = [...sel.options];
        const available = opts.map((o) => stripPct(o.textContent)).filter(Boolean);
        const current = stripPct(sel.selectedOptions?.[0]?.textContent || '');
        if (!targetNorm || norm(current) === targetNorm) {
          resumeResult = { matched: Boolean(targetNorm) ? norm(current) === targetNorm : true, changed: false, selected: current, available };
        } else {
          const matchOpt = opts.find((o) => norm(o.textContent) === targetNorm);
          if (matchOpt) {
            sel.value = matchOpt.value;
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            await sleep(250);
            const after = stripPct(sel.selectedOptions?.[0]?.textContent || '');
            resumeResult = { matched: norm(after) === targetNorm, changed: true, selected: after, available };
          } else {
            resumeResult = { matched: false, changed: false, selected: current, available };
          }
        }
        break;
      }

      const ctrl = container.querySelector('[role="combobox"], [aria-haspopup="listbox"], [class*="select"], [class*="dropdown"], button');
      if (ctrl && isVis(ctrl) && !/^(?:編輯|確定投遞|AI\s*幫忙寫|建立新履歷)$/.test(clean(ctrl.textContent))) {
        const readCtrl = () => {
          const clone = ctrl.cloneNode(true);
          clone.querySelectorAll('ul, ol, [role="listbox"], [class*="menu"], [class*="options"], svg, i, a').forEach((n) => n.remove());
          return stripPct(clone.textContent);
        };
        const current = readCtrl();
        if (!targetNorm || norm(current) === targetNorm) {
          resumeResult = { matched: Boolean(targetNorm) ? norm(current) === targetNorm : true, changed: false, selected: current, available: current ? [current] : [] };
        } else {
          ctrl.click();
          await sleep(350);
          const optEls = [...document.querySelectorAll('[role="option"], [role="listbox"] li, [class*="dropdown"] li, [class*="select"] li, [class*="option"]')]
            .filter((o) => isVis(o) && !o.querySelector('ul, ol'));
          const seen = new Set();
          const uniqueOpts = [];
          for (const o of optEls) {
            const t = stripPct(o.textContent);
            if (!t || seen.has(t) || /建立新履歷|沒有合適的履歷/.test(t)) continue;
            seen.add(t);
            uniqueOpts.push({ el: o, text: t });
          }
          const available = uniqueOpts.map((x) => x.text);
          const found = uniqueOpts.find((x) => norm(x.text) === targetNorm);
          if (found) {
            found.el.click();
            await sleep(350);
            const after = readCtrl();
            resumeResult = { matched: norm(after) === targetNorm || norm(found.text) === targetNorm, changed: true, selected: after || found.text, available };
          } else {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            resumeResult = { matched: false, changed: false, selected: current, available };
          }
        }
        break;
      }
    }
  }

  // Locate and fill 自我推薦信 textarea
  const tas = [...document.querySelectorAll('textarea')].filter(isVis);
  let coverTa = null;
  let bestScore = 0;
  for (const ta of tas) {
    let score = 0;
    const attrs = [ta.getAttribute('placeholder') || '', ta.getAttribute('name') || '', ta.getAttribute('id') || ''].join(' ');
    if (/投遞職缺的動機|推薦信|自我推薦|cover|letter|message/i.test(attrs)) score += 10;
    let anc = ta.parentElement;
    for (let d = 0; d < 5 && anc && anc !== document.body; d++, anc = anc.parentElement) {
      const txt = anc.textContent || '';
      if (txt.length <= 2000) {
        if (txt.includes('自我推薦信')) score += 12;
        if (/AI\s*幫忙寫/.test(txt)) score += 8;
      }
    }
    if (score > bestScore) { bestScore = score; coverTa = ta; }
  }
  if (!coverTa && tas.length === 1) coverTa = tas[0];

  let filled = false;
  let actualLength = 0;
  if (coverTa && coverText) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    if (typeof setter === 'function') setter.call(coverTa, coverText);
    else coverTa.value = coverText;
    coverTa.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
    coverTa.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
    filled = true;
    actualLength = (coverTa.value || '').length;
  }

  const extraQuestions = [];
  for (const ta of tas) {
    if (ta === coverTa) continue;
    extraQuestions.push(`Extra textarea: ${clean(ta.getAttribute('placeholder') || ta.parentElement?.innerText || '').slice(0, 100)}`);
  }

  return {
    resume: resumeResult,
    coverLetterFilled: filled,
    actualLength,
    extraQuestions,
  };
}"""


_JS_CLICK_YOURATOR_SUBMIT = r"""() => {
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const normBtn = (el) => String(el?.innerText || el?.textContent || el?.value || '').replace(/\s+/g, '').trim();
  for (const el of document.querySelectorAll('button, [role="button"], input[type="submit"], a')) {
    if (!isVis(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
    const t = normBtn(el);
    if (t === '確定投遞' || /^(?:確定投遞|確認投遞|送出履歷|確定應徵|確認應徵|立即投遞)$/.test(t)) {
      el.click();
      return { clicked: true, buttonText: t };
    }
  }
  return { clicked: false, buttonText: '' };
}"""


_JS_CHECK_YOURATOR_SUBMIT_STATUS = r"""() => {
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const href = window.location.href;
  const path = window.location.pathname.toLowerCase();

  if (/\/(sign_in|login|users\/sign_in)\b/.test(path)) {
    return { status: 'failed', reason: 'Redirected to Yourator login page', href };
  }

  for (const el of document.querySelectorAll('[role="alert"], #flash-messages, .alert-danger, .error, .is-invalid, .text-danger, .swal2-popup')) {
    if (!isVis(el)) continue;
    const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (txt.length >= 2 && txt.length <= 300 && /投遞失敗|應徵失敗|送出失敗|無法應徵|無法投遞|請選擇.*履歷|請先登入|系統發生錯誤/.test(txt)) {
      return { status: 'failed', reason: txt, href };
    }
  }

  const swalSuccess = document.querySelector('.swal2-popup .swal2-success, .swal-icon--success');
  if (swalSuccess && isVis(swalSuccess)) {
    return { status: 'confirmed', reason: 'Yourator success dialog detected', href };
  }

  for (const el of document.querySelectorAll('[role="dialog"], [role="status"], #modals, #flash-messages, .modal, .toast, .swal2-popup, [class*="success"]')) {
    if (!isVis(el)) continue;
    const txt = (el.textContent || '');
    if (txt.length <= 1500 && /投遞成功|應徵成功|已完成投遞|已完成應徵|履歷已寄出|履歷已送出|成功投遞|已收到您的應徵/.test(txt)) {
      return { status: 'confirmed', reason: 'Yourator success banner detected', href };
    }
  }

  if (!path.endsWith('/check_resume')) {
    if (/\/(applied|apply_success|apply_complete|applications|apply_records|applied_jobs)\b/.test(path)) {
      return { status: 'confirmed', reason: `Redirected to ${path}`, href };
    }
    const applyBtn = document.querySelector('.basic-info .apply-button, .apply-button');
    if (applyBtn && isVis(applyBtn) && /已應徵|已投遞|已送出履歷/.test((applyBtn.textContent || '').replace(/\s+/g, ''))) {
      return { status: 'confirmed', reason: 'Job page button updated to 已應徵', href };
    }
  }

  return { status: 'pending', href };
}"""


# ---------------------------------------------------------------------------
# Passive Watcher for Mode A (`prefill`) Manual Submission -> Sheet Sync
# ---------------------------------------------------------------------------

async def _watch_prefill_manual_submit(
    page: Any,
    *,
    board: str,
    spec: dict[str, Any],
    client: AppsScriptClient,
    selected_resume: str,
    timeout_seconds: float = PREFILL_MANUAL_WATCH_TIMEOUT_SECONDS,
) -> None:
    """Passively observe a prefilled headed tab and sync `Applied` to Sheet if the user clicks Submit."""
    check_js = _JS_CHECK_104_SUBMIT_STATUS if board == "104" else _JS_CHECK_YOURATOR_SUBMIT_STATUS
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_seconds

    try:
        while loop.time() < deadline:
            if page.is_closed():
                return
            await asyncio.sleep(1.5)
            if page.is_closed():
                return
            try:
                res = await page.evaluate(check_js)
            except Exception:
                # Mid-navigation context destroyed; retry on next tick
                continue
            if isinstance(res, dict) and res.get("status") == "confirmed":
                try:
                    sync_res = await client.mark_applied(
                        link=spec["link"],
                        company=spec["company"],
                        role=spec["role"],
                        status="Applied",
                        applied_date=_today_ymd(),
                        cv_version=selected_resume or spec["cvVersion"],
                        cover_letter=spec["coverLetter"],
                        row_index=spec.get("rowIndex"),
                        last_synced=_now_tw_str(),
                        sheet_name=spec.get("sheetName", ""),
                    )
                    print(
                        f"[job-tracker-mcp] Prefill manual submit confirmed for {spec['link']} -> "
                        f"markApplied ok={sync_res.get('ok')} row={sync_res.get('rowIndex')}",
                        file=sys.stderr,
                    )
                except Exception as exc:
                    print(
                        f"[job-tracker-mcp] Warning: failed to sync manual submit for {spec['link']}: {exc}",
                        file=sys.stderr,
                    )
                return
    except asyncio.CancelledError:
        return


# ---------------------------------------------------------------------------
# Core Execution for Single Job (104 & Yourator)
# ---------------------------------------------------------------------------

async def _execute_104_apply(
    *,
    spec: dict[str, Any],
    mode: str,
    headless: bool,
    browser_manager: BrowserManager,
    client: AppsScriptClient,
) -> dict[str, Any]:
    domain = "104.com.tw"
    rem, reason = browser_manager.get_cooldown_info(domain)
    if rem > 0:
        return {
            "ok": False,
            "mode": mode,
            "status": "cooldown",
            "link": spec["link"],
            "error": f"104.com.tw is in cooldown for {int(rem)}s ({reason}).",
        }

    ctx = await browser_manager.ensure_mode(headless=headless)
    if ctx is None:
        return {
            "ok": False,
            "mode": mode,
            "status": "browser_unavailable",
            "link": spec["link"],
            "error": browser_manager.get_status().get("lastStartError") or "Playwright browser context is unavailable.",
        }

    keep_page_open = False
    page = None
    domain_sem = browser_manager._get_domain_sem(domain)

    async with browser_manager._global_sem:
        async with domain_sem:
            await browser_manager._pace_domain(domain)
            try:
                page = await ctx.new_page()
                response = await page.goto(spec["applyUrl"], wait_until="domcontentloaded", timeout=30000)
                browser_manager._domain_last_nav[domain] = asyncio.get_running_loop().time()
                status_code = response.status if response is not None else None
                final_url = page.url or spec["applyUrl"]
                title = await page.title()
                html = await page.content()

                # Login redirect check
                if re.search(r"signin\.104\.com\.tw|login\.104\.com\.tw|/login\b", final_url, re.IGNORECASE):
                    return {
                        "ok": False,
                        "mode": mode,
                        "status": "login_required",
                        "link": spec["link"],
                        "finalUrl": final_url,
                        "error": (
                            "104 requires login in the Playwright profile. Close/pause MCP and run: "
                            "`uv run --directory mcp python browser_login.py https://www.104.com.tw`"
                        ),
                    }

                blocked, block_reason = detect_block_or_challenge(
                    status_code=status_code,
                    html_text=html,
                    title=title,
                    url=final_url,
                )
                if blocked:
                    browser_manager.trigger_cooldown(domain, block_reason)
                    return {
                        "ok": False,
                        "mode": mode,
                        "status": "blocked",
                        "link": spec["link"],
                        "error": block_reason,
                    }

                # Wait briefly for Vue SPA + ?apply-form modal hydration
                modal_state: dict[str, Any] = {"state": "modal_not_open"}
                for _ in range(12):
                    modal_state = await page.evaluate(_JS_FIND_104_MODAL_AND_STATE)
                    if modal_state.get("state") != "modal_not_open":
                        break
                    await asyncio.sleep(0.5)

                # If ?apply-form didn't auto-open modal, try clicking the orange 應徵 button once
                if modal_state.get("state") == "modal_not_open":
                    try:
                        apply_btn = page.locator('button[data-gtm-head="應徵"]').first
                        if await apply_btn.is_visible(timeout=2000):
                            await apply_btn.click()
                            for _ in range(12):
                                await asyncio.sleep(0.5)
                                if re.search(r"signin\.104\.com\.tw|login\.104\.com\.tw", page.url or "", re.IGNORECASE):
                                    modal_state = {"state": "login_required"}
                                    break
                                modal_state = await page.evaluate(_JS_FIND_104_MODAL_AND_STATE)
                                if modal_state.get("state") != "modal_not_open":
                                    break
                    except Exception:
                        pass

                state_name = modal_state.get("state")
                if state_name == "login_required":
                    return {
                        "ok": False,
                        "mode": mode,
                        "status": "login_required",
                        "link": spec["link"],
                        "error": (
                            "104 apply modal requires login. Run: "
                            "`uv run --directory mcp python browser_login.py https://www.104.com.tw`"
                        ),
                    }
                if state_name == "closed":
                    return {
                        "ok": False,
                        "mode": mode,
                        "status": "closed",
                        "link": spec["link"],
                        "error": "This 104 job posting is closed.",
                    }
                if state_name == "already_applied":
                    return {
                        "ok": False,
                        "mode": mode,
                        "status": "already_applied",
                        "link": spec["link"],
                        "error": f"104 shows this job is already applied ({modal_state.get('buttonText', '已應徵')}).",
                    }
                if state_name != "modal_open":
                    return {
                        "ok": False,
                        "mode": mode,
                        "status": "modal_not_found",
                        "link": spec["link"],
                        "error": "Could not open or locate 104's apply modal on this page.",
                    }

                # Step 1: Select resume matching cvVersion
                target_norm = normalize_resume_label(spec["cvVersion"]) if spec["cvVersion"] else ""
                if target_norm:
                    resume_res = await page.evaluate(_JS_SELECT_104_RESUME, target_norm)
                else:
                    inspected = await page.evaluate(_JS_INSPECT_104_RESUME)
                    resume_res = {
                        "matched": False,
                        "changed": False,
                        "selected": inspected.get("selected", ""),
                        "available": inspected.get("options", []),
                    }

                await asyncio.sleep(random.uniform(0.3, 0.7))

                # Step 2: Fill cover letter & inspect extra screening questions
                fill_res = await page.evaluate(_JS_FILL_104_COVER_AND_CHECK_QUESTIONS, spec["coverLetter"])
                extra_questions = list(fill_res.get("extraQuestions") or [])
                actual_len = int(fill_res.get("actualLength") or 0)
                cover_filled = bool(fill_res.get("filled"))
                resume_matched = bool(resume_res.get("matched"))
                selected_resume = str(resume_res.get("selected") or "").strip()
                available_resumes = list(resume_res.get("available") or [])

                warnings = list(spec["warnings"])
                if spec["cvVersion"] and not resume_matched:
                    warnings.append(
                        f"Could not find exact 104 resume match for '{spec['cvVersion']}'. "
                        f"Currently selected: '{selected_resume}'. Available: {available_resumes}"
                    )
                if extra_questions:
                    warnings.append(
                        f"Detected extra screening question(s): {'; '.join(extra_questions)}"
                    )
                if spec["coverLetter"] and len(spec["coverLetter"]) > MAX_104_COVER_LETTER_CHARS:
                    warnings.append(
                        f"Cover letter ({len(spec['coverLetter'])} chars) exceeds 104's {MAX_104_COVER_LETTER_CHARS}-char limit."
                    )

                # Mode A: Semi-auto prefill (ALWAYS stops before submit!)
                if mode == "prefill":
                    keep_page_open = True
                    watch_task = asyncio.create_task(
                        _watch_prefill_manual_submit(
                            page,
                            board="104",
                            spec=spec,
                            client=client,
                            selected_resume=selected_resume or spec["cvVersion"],
                        )
                    )
                    browser_manager.register_background_task(watch_task)
                    return {
                        "ok": True,
                        "mode": "prefill",
                        "status": "prefilled_awaiting_manual_submit",
                        "board": "104",
                        "link": spec["link"],
                        "company": spec["company"],
                        "role": spec["role"],
                        "rowIndex": spec["rowIndex"],
                        "resumeMatched": resume_matched,
                        "selectedResume": selected_resume,
                        "targetCvVersion": spec["cvVersion"],
                        "availableResumes": available_resumes,
                        "coverLetterFilled": cover_filled,
                        "coverLetterLength": actual_len,
                        "extraQuestions": extra_questions,
                        "warnings": warnings,
                        "autoSyncOnManualSubmit": True,
                        "message": (
                            "Prefilled resume and cover letter in the open Chrome window. "
                            "Review everything (including any warnings/questions) and click '確認送出' manually; "
                            "once confirmed, Google Sheets will be updated to Applied automatically."
                        ),
                    }

                # Mode B: Auto-submit safety valves (hard abort if ANY check fails)
                abort_reasons: list[str] = []
                if not resume_matched:
                    abort_reasons.append(
                        f"Resume track mismatch: expected '{spec['cvVersion']}', selected '{selected_resume}', available={available_resumes}"
                    )
                if not cover_filled or actual_len == 0:
                    abort_reasons.append("Cover letter textarea could not be filled.")
                if len(spec["coverLetter"]) > MAX_104_COVER_LETTER_CHARS:
                    abort_reasons.append(
                        f"Cover letter length ({len(spec['coverLetter'])}) exceeds 104 limit ({MAX_104_COVER_LETTER_CHARS})."
                    )
                if extra_questions:
                    abort_reasons.append(
                        f"Extra company screening questions detected: {'; '.join(extra_questions)}"
                    )

                if abort_reasons:
                    if not headless:
                        keep_page_open = True
                    return {
                        "ok": False,
                        "mode": "auto_submit",
                        "status": "needs_manual_review",
                        "board": "104",
                        "link": spec["link"],
                        "company": spec["company"],
                        "role": spec["role"],
                        "rowIndex": spec["rowIndex"],
                        "resumeMatched": resume_matched,
                        "selectedResume": selected_resume,
                        "availableResumes": available_resumes,
                        "coverLetterFilled": cover_filled,
                        "extraQuestions": extra_questions,
                        "abortReasons": abort_reasons,
                        "error": "Auto-submit aborted by safety valve: " + " | ".join(abort_reasons),
                    }

                # Step 3: Click 確認送出 and wait for explicit confirmation
                await asyncio.sleep(random.uniform(0.6, 1.3))
                click_res = await page.evaluate(_JS_CLICK_104_SUBMIT)
                if not click_res.get("clicked"):
                    return {
                        "ok": False,
                        "mode": "auto_submit",
                        "status": "submit_button_not_found",
                        "link": spec["link"],
                        "error": "Could not locate an enabled '確認送出' button inside 104 apply modal.",
                    }

                loop = asyncio.get_running_loop()
                deadline = loop.time() + SUBMIT_CONFIRM_TIMEOUT_SECONDS
                final_check: dict[str, Any] = {"status": "pending"}
                while loop.time() < deadline:
                    await asyncio.sleep(0.5)
                    try:
                        final_check = await page.evaluate(_JS_CHECK_104_SUBMIT_STATUS)
                    except Exception:
                        continue
                    if final_check.get("status") in ("confirmed", "failed"):
                        break

                if final_check.get("status") == "failed":
                    return {
                        "ok": False,
                        "mode": "auto_submit",
                        "status": "submit_failed",
                        "board": "104",
                        "link": spec["link"],
                        "company": spec["company"],
                        "role": spec["role"],
                        "error": f"104 submission failed: {final_check.get('reason')}",
                    }

                if final_check.get("status") != "confirmed":
                    return {
                        "ok": False,
                        "mode": "auto_submit",
                        "status": "submit_unconfirmed",
                        "board": "104",
                        "link": spec["link"],
                        "company": spec["company"],
                        "role": spec["role"],
                        "error": (
                            "Clicked '確認送出' but could not confirm submission within 12s. "
                            "Google Sheets was NOT updated to avoid false positives; verify on 104 first."
                        ),
                    }

                applied_date = _today_ymd()
                sheet_sync = await client.mark_applied(
                    link=spec["link"],
                    company=spec["company"],
                    role=spec["role"],
                    status="Applied",
                    applied_date=applied_date,
                    cv_version=selected_resume or spec["cvVersion"],
                    cover_letter=spec["coverLetter"],
                    row_index=spec.get("rowIndex"),
                    last_synced=_now_tw_str(),
                    sheet_name=spec.get("sheetName", ""),
                )
                return {
                    "ok": True,
                    "mode": "auto_submit",
                    "status": "submitted",
                    "board": "104",
                    "link": spec["link"],
                    "company": spec["company"],
                    "role": spec["role"],
                    "rowIndex": sheet_sync.get("rowIndex", spec["rowIndex"]),
                    "selectedResume": selected_resume or spec["cvVersion"],
                    "coverLetterLength": actual_len,
                    "appliedDate": applied_date,
                    "confirmation": final_check.get("reason", ""),
                    "sheetSynced": bool(sheet_sync.get("ok") and not sheet_sync.get("notFound")),
                    "sheetSync": sheet_sync,
                }
            finally:
                if page is not None and not keep_page_open:
                    try:
                        await page.close()
                    except Exception:
                        pass


async def _execute_yourator_apply(
    *,
    spec: dict[str, Any],
    mode: str,
    headless: bool,
    browser_manager: BrowserManager,
    client: AppsScriptClient,
) -> dict[str, Any]:
    domain = "yourator.co"
    rem, reason = browser_manager.get_cooldown_info(domain)
    if rem > 0:
        return {
            "ok": False,
            "mode": mode,
            "status": "cooldown",
            "link": spec["link"],
            "error": f"yourator.co is in cooldown for {int(rem)}s ({reason}).",
        }

    ctx = await browser_manager.ensure_mode(headless=headless)
    if ctx is None:
        return {
            "ok": False,
            "mode": mode,
            "status": "browser_unavailable",
            "link": spec["link"],
            "error": browser_manager.get_status().get("lastStartError") or "Playwright browser context is unavailable.",
        }

    keep_page_open = False
    page = None
    domain_sem = browser_manager._get_domain_sem(domain)

    async with browser_manager._global_sem:
        async with domain_sem:
            await browser_manager._pace_domain(domain)
            try:
                page = await ctx.new_page()
                response = await page.goto(spec["applyUrl"], wait_until="domcontentloaded", timeout=30000)
                browser_manager._domain_last_nav[domain] = asyncio.get_running_loop().time()
                await asyncio.sleep(1.0)

                status_code = response.status if response is not None else None
                final_url = page.url or spec["applyUrl"]
                final_host = urlparse(final_url).netloc.lower()
                title = await page.title()
                html = await page.content()

                # External ATS redirect (e.g. Teamdoor / Lever / Greenhouse) -> intentionally excluded
                if final_host and "yourator.co" not in final_host:
                    return {
                        "ok": False,
                        "mode": mode,
                        "status": "external_platform_unsupported",
                        "board": "yourator",
                        "link": spec["link"],
                        "finalUrl": final_url,
                        "error": (
                            f"This Yourator job redirects to an external ATS ({final_host}), "
                            "which is excluded from automated application."
                        ),
                    }

                if re.search(r"/sign_in|/login", urlparse(final_url).path, re.IGNORECASE):
                    return {
                        "ok": False,
                        "mode": mode,
                        "status": "login_required",
                        "board": "yourator",
                        "link": spec["link"],
                        "error": (
                            "Yourator requires login in the Playwright profile. Close/pause MCP and run: "
                            "`uv run --directory mcp python browser_login.py https://www.yourator.co`"
                        ),
                    }

                blocked, block_reason = detect_block_or_challenge(
                    status_code=status_code,
                    html_text=html,
                    title=title,
                    url=final_url,
                )
                if blocked:
                    browser_manager.trigger_cooldown(domain, block_reason)
                    return {
                        "ok": False,
                        "mode": mode,
                        "status": "blocked",
                        "board": "yourator",
                        "link": spec["link"],
                        "error": block_reason,
                    }

                if not urlparse(final_url).path.lower().rstrip("/").endswith("/check_resume"):
                    if "即將前往其他平台投遞履歷" in html or "redirectToTeamdoorApply" in html:
                        return {
                            "ok": False,
                            "mode": mode,
                            "status": "external_platform_unsupported",
                            "board": "yourator",
                            "link": spec["link"],
                            "error": "This Yourator role uses an external ATS platform (即將前往其他平台投遞履歷), excluded from auto-apply.",
                        }
                    if "已應徵" in html:
                        return {
                            "ok": False,
                            "mode": mode,
                            "status": "already_applied",
                            "board": "yourator",
                            "link": spec["link"],
                            "error": "Yourator shows this role has already been applied to.",
                        }
                    return {
                        "ok": False,
                        "mode": mode,
                        "status": "check_resume_unavailable",
                        "board": "yourator",
                        "link": spec["link"],
                        "finalUrl": final_url,
                        "error": (
                            f"Did not land on Yourator /check_resume (current URL: {final_url}). "
                            "Ensure you are logged into Yourator in browser_profile and the job supports native apply."
                        ),
                    }

                target_norm = normalize_resume_label(spec["cvVersion"]) if spec["cvVersion"] else ""
                fill_res = await page.evaluate(
                    _JS_SELECT_YOURATOR_RESUME_AND_FILL,
                    {"targetNorm": target_norm, "coverText": spec["coverLetter"]},
                )
                resume_res = fill_res.get("resume") or {}
                resume_matched = bool(resume_res.get("matched"))
                selected_resume = str(resume_res.get("selected") or "").strip()
                available_resumes = list(resume_res.get("available") or [])
                cover_filled = bool(fill_res.get("coverLetterFilled"))
                actual_len = int(fill_res.get("actualLength") or 0)
                extra_questions = list(fill_res.get("extraQuestions") or [])

                warnings = list(spec["warnings"])
                if spec["cvVersion"] and not resume_matched:
                    warnings.append(
                        f"Could not find exact Yourator resume match for '{spec['cvVersion']}'. "
                        f"Currently selected: '{selected_resume}'. Available: {available_resumes}"
                    )
                if extra_questions:
                    warnings.append(f"Detected extra form fields: {'; '.join(extra_questions)}")

                if mode == "prefill":
                    keep_page_open = True
                    watch_task = asyncio.create_task(
                        _watch_prefill_manual_submit(
                            page,
                            board="yourator",
                            spec=spec,
                            client=client,
                            selected_resume=selected_resume or spec["cvVersion"],
                        )
                    )
                    browser_manager.register_background_task(watch_task)
                    return {
                        "ok": True,
                        "mode": "prefill",
                        "status": "prefilled_awaiting_manual_submit",
                        "board": "yourator",
                        "link": spec["link"],
                        "company": spec["company"],
                        "role": spec["role"],
                        "rowIndex": spec["rowIndex"],
                        "resumeMatched": resume_matched,
                        "selectedResume": selected_resume,
                        "targetCvVersion": spec["cvVersion"],
                        "availableResumes": available_resumes,
                        "coverLetterFilled": cover_filled,
                        "coverLetterLength": actual_len,
                        "extraQuestions": extra_questions,
                        "warnings": warnings,
                        "autoSyncOnManualSubmit": True,
                        "message": (
                            "Prefilled resume and cover letter on Yourator /check_resume in the open Chrome window. "
                            "Review and click '確定投遞' manually; Google Sheets will sync to Applied automatically upon confirmation."
                        ),
                    }

                abort_reasons: list[str] = []
                if not resume_matched:
                    abort_reasons.append(
                        f"Resume mismatch: expected '{spec['cvVersion']}', selected '{selected_resume}', available={available_resumes}"
                    )
                if not cover_filled or actual_len == 0:
                    abort_reasons.append("Cover letter textarea could not be filled.")
                if extra_questions:
                    abort_reasons.append(f"Extra fields detected: {'; '.join(extra_questions)}")

                if abort_reasons:
                    if not headless:
                        keep_page_open = True
                    return {
                        "ok": False,
                        "mode": "auto_submit",
                        "status": "needs_manual_review",
                        "board": "yourator",
                        "link": spec["link"],
                        "company": spec["company"],
                        "role": spec["role"],
                        "rowIndex": spec["rowIndex"],
                        "abortReasons": abort_reasons,
                        "error": "Auto-submit aborted by safety valve: " + " | ".join(abort_reasons),
                    }

                await asyncio.sleep(random.uniform(0.6, 1.3))
                click_res = await page.evaluate(_JS_CLICK_YOURATOR_SUBMIT)
                if not click_res.get("clicked"):
                    return {
                        "ok": False,
                        "mode": "auto_submit",
                        "status": "submit_button_not_found",
                        "board": "yourator",
                        "link": spec["link"],
                        "error": "Could not locate an enabled '確定投遞' button on Yourator /check_resume.",
                    }

                loop = asyncio.get_running_loop()
                deadline = loop.time() + SUBMIT_CONFIRM_TIMEOUT_SECONDS
                final_check: dict[str, Any] = {"status": "pending"}
                while loop.time() < deadline:
                    await asyncio.sleep(0.5)
                    try:
                        final_check = await page.evaluate(_JS_CHECK_YOURATOR_SUBMIT_STATUS)
                    except Exception:
                        continue
                    if final_check.get("status") in ("confirmed", "failed"):
                        break

                if final_check.get("status") == "failed":
                    return {
                        "ok": False,
                        "mode": "auto_submit",
                        "status": "submit_failed",
                        "board": "yourator",
                        "link": spec["link"],
                        "error": f"Yourator submission failed: {final_check.get('reason')}",
                    }

                if final_check.get("status") != "confirmed":
                    return {
                        "ok": False,
                        "mode": "auto_submit",
                        "status": "submit_unconfirmed",
                        "board": "yourator",
                        "link": spec["link"],
                        "error": (
                            "Clicked '確定投遞' but could not confirm submission within 12s. "
                            "Google Sheets was NOT updated; verify on Yourator first."
                        ),
                    }

                applied_date = _today_ymd()
                sheet_sync = await client.mark_applied(
                    link=spec["link"],
                    company=spec["company"],
                    role=spec["role"],
                    status="Applied",
                    applied_date=applied_date,
                    cv_version=selected_resume or spec["cvVersion"],
                    cover_letter=spec["coverLetter"],
                    row_index=spec.get("rowIndex"),
                    last_synced=_now_tw_str(),
                    sheet_name=spec.get("sheetName", ""),
                )
                return {
                    "ok": True,
                    "mode": "auto_submit",
                    "status": "submitted",
                    "board": "yourator",
                    "link": spec["link"],
                    "company": spec["company"],
                    "role": spec["role"],
                    "rowIndex": sheet_sync.get("rowIndex", spec["rowIndex"]),
                    "selectedResume": selected_resume or spec["cvVersion"],
                    "coverLetterLength": actual_len,
                    "appliedDate": applied_date,
                    "confirmation": final_check.get("reason", ""),
                    "sheetSynced": bool(sheet_sync.get("ok") and not sheet_sync.get("notFound")),
                    "sheetSync": sheet_sync,
                }
            finally:
                if page is not None and not keep_page_open:
                    try:
                        await page.close()
                    except Exception:
                        pass


# ---------------------------------------------------------------------------
# Public Entry Points (Single & Batch)
# ---------------------------------------------------------------------------

async def apply_to_single_job(
    *,
    job_url_or_query: str,
    mode: str | None = None,
    confirm_submit: bool = False,
    cv_version: str = "",
    cover_letter: str = "",
    headless: bool | None = None,
    sheet_name: str = "",
    allow_reapply: bool = False,
    client: AppsScriptClient,
    browser_manager: BrowserManager | None,
) -> dict[str, Any]:
    """Run Mode A (`prefill`) or Mode B (`auto_submit`) for a single 104 / Yourator job."""
    resolved_mode = resolve_apply_mode(mode)
    spec = await resolve_apply_job_spec(
        client,
        job_url_or_query,
        cv_version_override=cv_version,
        cover_letter_override=cover_letter,
        sheet_name=sheet_name,
        allow_reapply=allow_reapply,
    )
    if not spec.get("ok"):
        return {**spec, "mode": resolved_mode}

    # Mode B confirmation gate (NEVER opens browser or submits without confirm_submit=True)
    if resolved_mode == "auto_submit" and not confirm_submit:
        return build_confirmation_preview(spec)

    if resolved_mode == "auto_submit" and not spec["readyForAutoSubmit"]:
        return {
            "ok": False,
            "mode": "auto_submit",
            "status": "preflight_failed",
            "link": spec["link"],
            "company": spec["company"],
            "role": spec["role"],
            "blockingIssues": spec["blockingIssues"],
            "error": "Preflight validation failed: " + " | ".join(spec["blockingIssues"]),
        }

    if browser_manager is None:
        return {
            "ok": False,
            "mode": resolved_mode,
            "status": "browser_unavailable",
            "link": spec["link"],
            "error": "No Playwright BrowserManager is active in the MCP server.",
        }

    # Mode A MUST be headed (visible window for human review & manual click).
    # Mode B defaults to headless=True unless the user passes headless=False to watch live.
    effective_headless = False if resolved_mode == "prefill" else (True if headless is None else bool(headless))

    if spec["board"] == "104":
        return await _execute_104_apply(
            spec=spec,
            mode=resolved_mode,
            headless=effective_headless,
            browser_manager=browser_manager,
            client=client,
        )
    return await _execute_yourator_apply(
        spec=spec,
        mode=resolved_mode,
        headless=effective_headless,
        browser_manager=browser_manager,
        client=client,
    )


async def apply_to_jobs_batch_flow(
    *,
    job_urls_or_queries: list[str],
    mode: str | None = None,
    confirm_submit: bool = False,
    headless: bool | None = None,
    sheet_name: str = "",
    allow_reapply: bool = False,
    client: AppsScriptClient,
    browser_manager: BrowserManager | None,
) -> dict[str, Any]:
    """Run Mode A (`prefill`) or Mode B (`auto_submit`) sequentially for up to 5 jobs."""
    resolved_mode = resolve_apply_mode(mode)
    clean_items = [str(x).strip() for x in (job_urls_or_queries or []) if str(x).strip()]
    if not clean_items:
        return {
            "ok": False,
            "mode": resolved_mode,
            "error": "job_urls_or_queries must contain at least one job URL, 104 ID, or query.",
            "results": [],
        }

    capped = clean_items[:MAX_BATCH_APPLY_JOBS]
    truncated = max(0, len(clean_items) - len(capped))

    # Mode B without confirm_submit=True: resolve all previews cleanly without touching Playwright
    if resolved_mode == "auto_submit" and not confirm_submit:
        previews: list[dict[str, Any]] = []
        ready_count = 0
        for item in capped:
            res = await apply_to_single_job(
                job_url_or_query=item,
                mode="auto_submit",
                confirm_submit=False,
                sheet_name=sheet_name,
                allow_reapply=allow_reapply,
                client=client,
                browser_manager=browser_manager,
            )
            if res.get("readyToSubmit"):
                ready_count += 1
            previews.append(res)
        return {
            "ok": True,
            "mode": "auto_submit",
            "status": "confirmation_required",
            "requested": len(clean_items),
            "processed": len(capped),
            "truncated": truncated,
            "readyToSubmitCount": ready_count,
            "results": previews,
            "message": (
                "Present this batch preview table to the user. Re-call with `mode='auto_submit', confirm_submit=True` "
                "ONLY after the user explicitly confirms, or switch to `mode='prefill'`."
            ),
        }

    results: list[dict[str, Any]] = []
    submitted = 0
    prefilled = 0
    needs_manual = 0
    failed = 0

    for idx, item in enumerate(capped):
        if idx > 0 and resolved_mode == "auto_submit":
            lo, hi = BATCH_AUTO_SUBMIT_DELAY_RANGE
            if hi > 0:
                await asyncio.sleep(random.uniform(max(0.0, lo), hi))

        res = await apply_to_single_job(
            job_url_or_query=item,
            mode=resolved_mode,
            confirm_submit=confirm_submit,
            headless=headless,
            sheet_name=sheet_name,
            allow_reapply=allow_reapply,
            client=client,
            browser_manager=browser_manager,
        )
        results.append(res)

        st = res.get("status")
        if st == "submitted":
            submitted += 1
        elif st == "prefilled_awaiting_manual_submit":
            prefilled += 1
        elif st == "needs_manual_review":
            needs_manual += 1
        else:
            failed += 1

        # Stop batch immediately on account-level blocks (login wall, CAPTCHA/cooldown)
        if st in ("login_required", "blocked", "cooldown", "browser_unavailable"):
            break

    return {
        "ok": True,
        "mode": resolved_mode,
        "requested": len(clean_items),
        "processed": len(results),
        "truncated": truncated,
        "submitted": submitted,
        "prefilled": prefilled,
        "needsManualReview": needs_manual,
        "failed": failed,
        "results": results,
    }


# ---------------------------------------------------------------------------
# Save Tracked 104 Wishlist Jobs into 104 JobStore ("儲存工作 -> 未應徵")
# ---------------------------------------------------------------------------

_JS_EXTRACT_104_JOBSTORE_PAGE = r"""() => {
  const ids = new Set();
  for (const a of document.querySelectorAll('a[href*="/job/"]')) {
    const href = a.getAttribute('href') || a.href || '';
    const m = href.match(/\/job\/([a-zA-Z0-9]+)/);
    if (m && m[1] && m[1].toLowerCase() !== 'apply') {
      ids.add(m[1].toLowerCase());
    }
  }
  const raw = document.body?.textContent || '';
  const mTotal = raw.match(/共\s*(\d+)\s*筆\s*[（(]\s*最多/);
  return {
    ids: [...ids],
    reportedTotal: mTotal ? Number(mTotal[1]) : 0,
  };
}"""


_JS_ADVANCE_104_JOBSTORE_PAGE = r"""() => {
  for (const sel of document.querySelectorAll('select')) {
    const optText = sel.options?.[sel.selectedIndex]?.text || '';
    if (/頁|page/i.test(optText) && sel.selectedIndex < sel.options.length - 1) {
      sel.selectedIndex += 1;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
  }
  const nextBtn = [...document.querySelectorAll('button, a, li')].find((el) => {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    const cls = String(el.className || '');
    if (/\bdisabled\b|is-disabled/i.test(cls)) return false;
    const txt = (el.textContent || '').trim();
    const aria = (el.getAttribute('aria-label') || '').trim();
    return txt === '下一頁' || txt === '›' || txt === '>' || /next|下一頁/i.test(aria) || /page-next|pagination.*next/i.test(cls);
  });
  if (nextBtn) {
    nextBtn.click();
    return true;
  }
  return false;
}"""


_JS_INSPECT_104_SAVE_STATE = r"""() => {
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const norm = (el) => String(el?.innerText || el?.textContent || el?.value || '').replace(/\s+/g, '').trim();

  const bodyText = (document.body?.innerText || '').slice(0, 4000);
  if (/你要找的職缺已關閉了|此職缺已關閉|工作已關閉/.test(bodyText)) {
    return { state: 'closed' };
  }

  for (const el of document.querySelectorAll('[role="dialog"], .modal, .jb-modal, [class*="modal"]')) {
    if (!isVis(el)) continue;
    const txt = (el.innerText || '');
    if (/會員登入|登入\s*104|請先登入/.test(txt)) {
      return { state: 'login_required' };
    }
    if (/儲存工作.*上限|最多.*200\s*筆|超過.*儲存上限/.test(txt)) {
      return { state: 'jobstore_full', reason: txt.replace(/\s+/g, ' ').trim().slice(0, 200) };
    }
  }

  for (const el of document.querySelectorAll('[role="alert"], .toast, [class*="toast"], [class*="alert"]')) {
    if (!isVis(el)) continue;
    const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (/儲存工作.*上限|最多.*200\s*筆|超過.*儲存上限/.test(txt)) {
      return { state: 'jobstore_full', reason: txt.slice(0, 200) };
    }
  }

  const headerBtns = [...document.querySelectorAll('button[data-gtm-head="應徵"], .job-header__btn button, .job-header button')];
  for (const b of headerBtns) {
    if (!isVis(b)) continue;
    const t = norm(b);
    if (/已應徵|應徵紀錄|您已應徵/.test(t)) {
      return { state: 'already_applied', buttonText: t };
    }
  }

  const saveCandidates = [
    ...document.querySelectorAll('button[data-gtm-head="儲存"], button[data-gtm-head="收藏"], .job-header button, .job-header a, header ~ * button'),
  ].filter(isVis);

  for (const b of saveCandidates) {
    const t = norm(b);
    if (/^(?:已儲存|已收藏)$/.test(t)) {
      return { state: 'already_saved', buttonText: t };
    }
  }
  for (const b of saveCandidates) {
    const t = norm(b);
    if (/^(?:儲存|儲存工作|收藏)$/.test(t)) {
      return { state: 'unsaved', buttonText: t };
    }
  }

  return { state: 'not_ready' };
}"""


_JS_CLICK_104_SAVE_BUTTON = r"""() => {
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const norm = (el) => String(el?.innerText || el?.textContent || el?.value || '').replace(/\s+/g, '').trim();

  const candidates = [
    ...document.querySelectorAll('button[data-gtm-head="儲存"], button[data-gtm-head="收藏"], .job-header button, .job-header a, button'),
  ].filter((el) => isVis(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');

  for (const b of candidates) {
    const t = norm(b);
    if (/^(?:儲存|儲存工作|收藏)$/.test(t)) {
      b.click();
      return { clicked: true, buttonText: t };
    }
  }
  return { clicked: false, buttonText: '' };
}"""


def normalize_tier_filter(tiers: list[str] | None) -> tuple[bool, set[str]]:
    """Normalize requested tier filters into (include_all, normalized_tier_set).

    Defaults to Tier S + Tier A + Tier B when `tiers` is None or empty.
    """
    if not tiers:
        return False, set(DEFAULT_SAVE_104_TIERS)
    out: set[str] = set()
    for raw in tiers:
        clean = str(raw or "").strip()
        if not clean:
            continue
        upper = clean.upper()
        if upper in ("ALL", "*"):
            return True, set()
        if upper in ("S", "TIER S"):
            out.add("Tier S")
        elif upper in ("A", "TIER A"):
            out.add("Tier A")
        elif upper in ("B", "TIER B"):
            out.add("Tier B")
        elif upper in ("C", "TIER C"):
            out.add("Tier C")
        else:
            out.add(clean)
    return (False, out) if out else (False, set(DEFAULT_SAVE_104_TIERS))


async def _fetch_existing_104_jobstore_ids(
    ctx: Any,
    browser_manager: BrowserManager,
) -> tuple[set[str] | None, str | None]:
    """Fetch ALL saved job IDs across pages of 104 JobStore?status=notApply to skip already-saved roles.

    Returns (job_id_set, error_status_or_none). `error_status` is 'login_required' or 'blocked' on hard gates.
    """
    page = None
    domain = "104.com.tw"
    try:
        page = await ctx.new_page()
        res = await page.goto(
            "https://pda.104.com.tw/work/JobStore?status=notApply",
            wait_until="domcontentloaded",
            timeout=25000,
        )
        browser_manager._domain_last_nav[domain] = asyncio.get_running_loop().time()
        await asyncio.sleep(1.5)

        final_url = page.url or ""
        if re.search(r"signin\.104\.com\.tw|login\.104\.com\.tw|/login\b", final_url, re.IGNORECASE):
            return None, "login_required"

        title = await page.title()
        html = await page.content()
        status_code = res.status if res is not None else None
        blocked, block_reason = detect_block_or_challenge(
            status_code=status_code,
            html_text=html,
            title=title,
            url=final_url,
        )
        if blocked:
            browser_manager.trigger_cooldown(domain, block_reason)
            return None, "blocked"

        collected: set[str] = set()
        reported_total = 0

        async def _collect_current() -> tuple[list[str], int]:
            payload = await page.evaluate(_JS_EXTRACT_104_JOBSTORE_PAGE)
            if isinstance(payload, list):
                return [str(x).lower() for x in payload if x], 0
            if isinstance(payload, dict):
                return (
                    [str(x).lower() for x in (payload.get("ids") or []) if x],
                    int(payload.get("reportedTotal") or 0),
                )
            return [], 0

        page_ids, rep = await _collect_current()
        collected.update(page_ids)
        if rep > reported_total:
            reported_total = rep

        # Handle paginated JobStore lists (up to 15 pages / 200 items)
        for _ in range(15):
            if reported_total > 0 and len(collected) >= reported_total:
                break
            prev_signature = tuple(page_ids)
            advanced = await page.evaluate(_JS_ADVANCE_104_JOBSTORE_PAGE)
            if not advanced:
                break
            changed = False
            for _ in range(10):
                await asyncio.sleep(0.3)
                next_ids, rep = await _collect_current()
                if rep > reported_total:
                    reported_total = rep
                if next_ids and tuple(next_ids) != prev_signature:
                    page_ids = next_ids
                    collected.update(next_ids)
                    changed = True
                    break
            if not changed:
                break

        return collected, None
    except Exception:
        # Non-fatal: fallback to per-page state inspection
        return set(), None
    finally:
        if page is not None:
            try:
                await page.close()
            except Exception:
                pass


async def _save_single_104_job_on_page(
    *,
    ctx: Any,
    browser_manager: BrowserManager,
    item: dict[str, Any],
) -> dict[str, Any]:
    domain = "104.com.tw"
    page = None
    domain_sem = browser_manager._get_domain_sem(domain)

    async with browser_manager._global_sem:
        async with domain_sem:
            await browser_manager._pace_domain(domain)
            try:
                page = await ctx.new_page()
                res = await page.goto(item["link"], wait_until="domcontentloaded", timeout=30000)
                browser_manager._domain_last_nav[domain] = asyncio.get_running_loop().time()

                final_url = page.url or item["link"]
                if re.search(r"signin\.104\.com\.tw|login\.104\.com\.tw|/login\b", final_url, re.IGNORECASE):
                    return {
                        **item,
                        "ok": False,
                        "status": "login_required",
                        "error": (
                            "104 requires login in the Playwright profile. Run: "
                            "`uv run --directory mcp python browser_login.py https://www.104.com.tw`"
                        ),
                    }

                status_code = res.status if res is not None else None
                title = await page.title()
                html = await page.content()
                blocked, block_reason = detect_block_or_challenge(
                    status_code=status_code,
                    html_text=html,
                    title=title,
                    url=final_url,
                )
                if blocked:
                    browser_manager.trigger_cooldown(domain, block_reason)
                    return {
                        **item,
                        "ok": False,
                        "status": "blocked",
                        "error": block_reason,
                    }

                state_info: dict[str, Any] = {"state": "not_ready"}
                for _ in range(10):
                    state_info = await page.evaluate(_JS_INSPECT_104_SAVE_STATE)
                    if state_info.get("state") != "not_ready":
                        break
                    await asyncio.sleep(0.5)

                st = state_info.get("state")
                if st == "already_saved":
                    return {**item, "ok": True, "status": "already_saved"}
                if st == "already_applied":
                    return {**item, "ok": True, "status": "already_applied"}
                if st == "closed":
                    return {**item, "ok": True, "status": "closed"}
                if st == "login_required":
                    return {
                        **item,
                        "ok": False,
                        "status": "login_required",
                        "error": (
                            "104 requires login to save jobs. Run: "
                            "`uv run --directory mcp python browser_login.py https://www.104.com.tw`"
                        ),
                    }
                if st != "unsaved":
                    return {
                        **item,
                        "ok": False,
                        "status": "button_not_found",
                        "error": "Could not locate 104's save (儲存) button on this page.",
                    }

                click_res = await page.evaluate(_JS_CLICK_104_SAVE_BUTTON)
                if not click_res.get("clicked"):
                    return {
                        **item,
                        "ok": False,
                        "status": "button_not_found",
                        "error": "Save button disappeared or was disabled before click.",
                    }

                for _ in range(10):
                    await asyncio.sleep(0.4)
                    if re.search(r"signin\.104\.com\.tw|login\.104\.com\.tw|/login\b", page.url or "", re.IGNORECASE):
                        return {
                            **item,
                            "ok": False,
                            "status": "login_required",
                            "error": (
                                "Clicking 104 儲存 redirected to login. Run: "
                                "`uv run --directory mcp python browser_login.py https://www.104.com.tw`"
                            ),
                        }
                    after = await page.evaluate(_JS_INSPECT_104_SAVE_STATE)
                    after_st = after.get("state")
                    if after_st == "already_saved":
                        return {**item, "ok": True, "status": "saved"}
                    if after_st == "login_required":
                        return {
                            **item,
                            "ok": False,
                            "status": "login_required",
                            "error": (
                                "104 prompted for login when clicking 儲存. Run: "
                                "`uv run --directory mcp python browser_login.py https://www.104.com.tw`"
                            ),
                        }
                    if after_st == "jobstore_full":
                        return {
                            **item,
                            "ok": False,
                            "status": "jobstore_full",
                            "error": after.get("reason") or "104 JobStore reached its 200-job limit.",
                        }

                return {
                    **item,
                    "ok": False,
                    "status": "save_unconfirmed",
                    "error": "Clicked 104 儲存 button but could not confirm state flipped to 已儲存.",
                }
            finally:
                if page is not None:
                    try:
                        await page.close()
                    except Exception:
                        pass


async def save_104_jobs_to_jobstore_flow(
    *,
    job_urls_or_ids: list[str] | None = None,
    tiers: list[str] | None = None,
    limit: int = 10,
    dry_run: bool = False,
    skip_jobstore_precheck: bool = False,
    headless: bool = True,
    sheet_name: str = "",
    client: AppsScriptClient,
    browser_manager: BrowserManager | None,
) -> dict[str, Any]:
    """Bookmark tracked 104 Wishlist jobs (default Tier S/A/B) into 104's JobStore (儲存工作 -> 未應徵)."""
    cap = max(1, min(int(limit), MAX_BATCH_SAVE_104_JOBS))
    include_all_tiers, allowed_tiers = normalize_tier_filter(tiers)
    sheet_kwargs = {"sheet_name": sheet_name.strip()} if sheet_name.strip() else {}

    candidates: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    if job_urls_or_ids:
        for raw in job_urls_or_ids:
            target = detect_apply_target(str(raw or "").strip())
            if not target or target["board"] != "104":
                continue
            jid = target["jobId"].lower()
            if jid in seen_ids:
                continue
            seen_ids.add(jid)
            candidates.append(
                {
                    "jobId": target["jobId"],
                    "link": target["canonicalUrl"],
                    "company": "",
                    "role": "",
                    "tier": "",
                    "rowIndex": None,
                }
            )
    else:
        listed = await client.list_jobs(include_details=False, **sheet_kwargs)
        if not listed.get("ok"):
            return {
                "ok": False,
                "error": listed.get("error") or "Failed to list jobs from Google Sheets.",
                "results": [],
            }
        for job in listed.get("jobs") or []:
            status = str(job.get("status") or "").strip()
            if status != "Wishlist":
                continue
            tier = str(job.get("tier") or "").strip()
            if not include_all_tiers and tier not in allowed_tiers:
                continue
            target = detect_apply_target(str(job.get("link") or ""))
            if not target or target["board"] != "104":
                continue
            jid = target["jobId"].lower()
            if jid in seen_ids:
                continue
            seen_ids.add(jid)
            candidates.append(
                {
                    "jobId": target["jobId"],
                    "link": target["canonicalUrl"],
                    "company": str(job.get("company") or "").strip(),
                    "role": str(job.get("role") or "").strip(),
                    "tier": tier,
                    "totalScore": job.get("totalScore"),
                    "rowIndex": job.get("rowIndex"),
                }
            )

    total_matched = len(candidates)

    if dry_run:
        batch = candidates[:cap]
        return {
            "ok": True,
            "dryRun": True,
            "tiersFilter": ["ALL"] if include_all_tiers else sorted(allowed_tiers),
            "totalMatched": total_matched,
            "selectedCount": len(batch),
            "truncated": max(0, total_matched - len(batch)),
            "jobs": batch,
        }

    if not candidates:
        return {
            "ok": True,
            "tiersFilter": ["ALL"] if include_all_tiers else sorted(allowed_tiers),
            "totalMatched": 0,
            "skippedAlreadySavedCount": 0,
            "visitedPages": 0,
            "remainingUnsavedCount": 0,
            "processed": 0,
            "saved": 0,
            "alreadySaved": 0,
            "alreadyApplied": 0,
            "closed": 0,
            "failed": 0,
            "results": [],
        }

    if browser_manager is None:
        return {
            "ok": False,
            "status": "browser_unavailable",
            "error": "No Playwright BrowserManager is active in the MCP server.",
            "results": [],
        }

    rem, reason = browser_manager.get_cooldown_info("104.com.tw")
    if rem > 0:
        return {
            "ok": False,
            "status": "cooldown",
            "error": f"104.com.tw is in cooldown for {int(rem)}s ({reason}).",
            "results": [],
        }

    ctx = await browser_manager.ensure_mode(headless=bool(headless))
    if ctx is None:
        return {
            "ok": False,
            "status": "browser_unavailable",
            "error": browser_manager.get_status().get("lastStartError") or "Playwright browser context is unavailable.",
            "results": [],
        }

    existing_jobstore_ids: set[str] = set()
    if not skip_jobstore_precheck and len(candidates) >= 2:
        pre_ids, pre_err = await _fetch_existing_104_jobstore_ids(ctx, browser_manager)
        if pre_err == "login_required":
            return {
                "ok": False,
                "status": "login_required",
                "error": (
                    "104 JobStore requires login in the Playwright profile. Close/pause MCP and run: "
                    "`uv run --directory mcp python browser_login.py https://www.104.com.tw`"
                ),
                "results": [],
            }
        if pre_err == "blocked":
            return {
                "ok": False,
                "status": "blocked",
                "error": "104 JobStore precheck encountered an anti-bot challenge; entered cooldown.",
                "results": [],
            }
        existing_jobstore_ids = pre_ids or set()

    # Diff BEFORE applying `limit` so already-saved jobs never consume batch quota,
    # never open redundant pages, and never bloat the MCP response tokens.
    unsaved_candidates = [
        c for c in candidates if c["jobId"].lower() not in existing_jobstore_ids
    ]
    skipped_precheck = total_matched - len(unsaved_candidates)
    batch = unsaved_candidates[:cap]
    remaining_unsaved = max(0, len(unsaved_candidates) - len(batch))

    results: list[dict[str, Any]] = []
    saved = 0
    already_saved = skipped_precheck
    already_applied = 0
    closed = 0
    failed = 0
    visited_pages = 0

    for item in batch:
        if visited_pages > 0:
            lo, hi = BATCH_SAVE_104_DELAY_RANGE
            if hi > 0:
                await asyncio.sleep(random.uniform(max(0.0, lo), hi))

        visited_pages += 1
        res = await _save_single_104_job_on_page(ctx=ctx, browser_manager=browser_manager, item=item)
        results.append(res)

        st = res.get("status")
        if st == "saved":
            saved += 1
        elif st == "already_saved":
            already_saved += 1
        elif st == "already_applied":
            already_applied += 1
        elif st == "closed":
            closed += 1
        else:
            failed += 1

        if st in ("login_required", "blocked", "cooldown", "jobstore_full"):
            break

    closed_jobs = [r for r in results if r.get("status") == "closed"]
    applied_jobs = [r for r in results if r.get("status") == "already_applied"]

    return {
        "ok": failed == 0 or (saved + already_saved) > 0,
        "tiersFilter": ["ALL"] if include_all_tiers else sorted(allowed_tiers),
        "totalMatched": total_matched,
        "skippedAlreadySavedCount": skipped_precheck,
        "visitedPages": visited_pages,
        "remainingUnsavedCount": remaining_unsaved,
        "processed": len(results),
        "saved": saved,
        "alreadySaved": already_saved,
        "alreadyApplied": already_applied,
        "closed": closed,
        "failed": failed,
        "closedJobs": closed_jobs,
        "alreadyAppliedJobs": applied_jobs,
        "results": results,
    }
