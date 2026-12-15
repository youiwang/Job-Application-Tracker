# Setup & Configuration Guide

This guide covers full installation and configuration for all three components: **Google Sheets + Apps Script**, **Chrome MV3 Extension**, and the **Python MCP Server (with async Playwright)**.

> **MCP-only users** only need Sections 1, 2, and 4 — you never need to load `extension/`.

---

## 1. Google Sheet Schema & Apps Script Backend

Create a Google Sheet with a tab named **`Applications`**. Starting at **row 4**, use the following 36 columns (`A`–`AJ`, with `AH`–`AJ` auto-created on demand by `code.gs`):

| Column | Field                        | Notes                                                                                                             |
| -----: | ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
|      A | Tier                         | Formula; never written by extension/MCP                                                                           |
|      B | Total score                  | Formula; never written by extension/MCP                                                                           |
|      C | Status                       | `Wishlist`, `Applied`, `OA/Take-home`, `1st Round`, `2nd Round`, `Final Round`, `Offer`, `Declined`, `Rejected`, `Ghosted`, or `Closed` |
|      D | Source                       | 104, Google Careers, Workday, Greenhouse, LinkedIn, Yourator, Cake, or custom board                               |
|      E | Link                         | Canonical job URL                                                                                                 |
|      F | Company                      |                                                                                                                   |
|      G | Role                         |                                                                                                                   |
|      H | Location                     |                                                                                                                   |
|      I | Work mode                    | `Onsite`, `Hybrid`, or `Remote`                                                                                   |
|      J | Compensation / total package |                                                                                                                   |
|      K | Tech stack                   |                                                                                                                   |
|      L | Must-have match              |                                                                                                                   |
|      M | Nice-to-have match           |                                                                                                                   |
|      N | Core gaps / red flags        |                                                                                                                   |
|      O | CV action                    |                                                                                                                   |
|      P | Purchasing power             | Integer, 1–5                                                                                                      |
|      Q | Tech and scope               | Integer, 1–5                                                                                                      |
|      R | Commute and visa feasibility | Integer, 1–5                                                                                                      |
|      S | Engineering culture          | Integer, 1–5                                                                                                      |
|      T | QoL modifier                 | Integer, -2–2                                                                                                     |
|      U | JD summary                   |                                                                                                                   |
|      V | Notes                        |                                                                                                                   |
|      W | Region                       | `TW`, `US`, or `EU`                                                                                               |
|      X | Visa / relocation            | `Local (TW)`, `Visa Sponsored + Reloc`, `Visa Sponsored Only`, `No Sponsorship`, or `Unclear`                     |
|      Y | CV version                   | Matches `Resume Tracks Available` in `shared/profile.md`                                                          |
|      Z | Applied date                 | `YYYY-MM-DD` (local timezone)                                                                                     |
|     AA | OA / test date               |                                                                                                                   |
|     AB | First-round date             |                                                                                                                   |
|     AC | Second-round date            |                                                                                                                   |
|     AD | Later-round date             |                                                                                                                   |
|     AE | Next follow-up date          |                                                                                                                   |
|     AF | Outcome reason               |                                                                                                                   |
|     AG | Last synced                  |                                                                                                                   |
|     AH | Cover Letter                 | Optional; auto-created by `code.gs` for tailored cover letters & 104 apply-modal autofill                         |
|     AI | Posting freshness (`更新/活躍度`) | Optional; auto-created by `code.gs` for job update date & 104 recruiter activity signals                          |
|     AJ | Company health (`公司體檢`)  | Optional; auto-created by `code.gs` for 5-section employee-perspective due diligence (`🟢/🟡/🔴`)                 |

### Deploy `apps-script/code.gs`

1. Open your Google Sheet → **Extensions → Apps Script**.
2. Paste the contents of [`apps-script/code.gs`](../apps-script/code.gs) into the editor.
3. In **Project Settings → Script Properties**, add:

   | Property            | Value                                                                                      |
   | ------------------- | ------------------------------------------------------------------------------------------ |
   | `SECRET_TOKEN`      | A long random secret (required)                                                            |
   | `COMP_RUBRIC`       | *(Optional)* Personal 1–5 compensation brackets for `📤 匯出批次重算 Prompt`               |
   | `CANDIDATE_SUMMARY` | *(Optional)* One-line candidate summary for `📤 匯出批次重算 Prompt`                       |
   | `COMMUTE_ANCHOR`    | *(Optional)* Commute starting district/city for `📤 匯出批次重算 Prompt`                   |

4. Click **Deploy → New deployment**:
   - Type: **Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
5. Copy the `/exec` deployment URL.
6. Run `updateScoringFormulas()` once in the Apps Script editor (and optionally `setupSkillGapSchema()` for the `Skill Gap 統計` tab).

> **Tip:** Whenever you edit `apps-script/code.gs`, redeploy as a **New version** to update the live `/exec` endpoint.

### Scoring Model & Tier Rules

Installed automatically in columns `A` and `B` by `updateScoringFormulas()`:

```text
total = (comp × 2) + (tech × 2) + commute + culture + QoL    (max = 32)
```

- **Tier C**: `comp <= 1` or `tech <= 1` (Hard Veto), or `total < 16`
- **Tier B**: `comp == 2` or `tech == 2` (Hard Cap), or `16 <= total < 22`
- **Tier A**: `22 <= total < 27`
- **Tier S**: `total >= 27`

| Score | Compensation (placeholder)           | Tech & Scope                                                              | Commute / Visa (placeholder)        |
| ----: | ------------------------------------ | ------------------------------------------------------------------------- | ----------------------------------- |
|     5 | Stretch band (top target / Tier 1)   | Modern data/AI/RAG/cloud/orchestration/API ownership                      | Short commute, remote, or easy visa |
|     4 | Target band (Tier 2)                 | Strong production data/AI scope                                           | Moderate commute or manageable visa |
|     3 | Market mid-band (Tier 3)             | Standard production ETL/BI                                                | Longer commute or visa uncertainty  |
|     2 | Below target band (Tier 4)           | Narrow or specialized data scope                                          | Poor logistics or material visa risk|
|     1 | Below floor / wrong role (Hard Veto) | Wrong track, pure maintenance, support, or disguised non-engineering work | Hard visa or impractical commute    |

---

## 2. Local Configuration (Single Source of Truth in `shared/`)

Copy the tracked templates into local gitignored files under `shared/`:

```powershell
Copy-Item shared/config.example.json shared/config.json
Copy-Item shared/profile.example.md shared/profile.md
Copy-Item shared/rubric.example.md shared/rubric.md
Copy-Item shared/search.example.json shared/search.json
Copy-Item shared/evidence_bank.example.md shared/evidence_bank.md
Copy-Item shared/cover_letter_voice.example.md shared/cover_letter_voice.md
```

Edit each file with your own values:
- `shared/config.json` — Apps Script `/exec` URL, matching `SECRET_TOKEN`, and optional `GEMINI_API_KEY`.
- `shared/profile.md` — Concise anonymized candidate profile + exact `Resume Tracks Available` names (matching 104 dropdown names).
- `shared/rubric.md` — Personal compensation brackets, commute anchor, and scoring rules.
- `shared/search.json` — Reusable MCP search presets (`keywords`, `sources`, `updated_within_days`, `prioritize_active_recruiters`, target Greenhouse/Workday boards, exclusions).
- `shared/evidence_bank.md` & `shared/cover_letter_voice.md` — Confirmed project metrics and personal cover-letter writing style (used only by MCP, never mirrored to `extension/`).

If you use the Chrome extension, run once to mirror `shared/{config.json, profile.md, rubric.md}` → `extension/shared/`:

```powershell
python shared/sync.py
```

> **Why does `extension/shared/` exist?** Chrome MV3 forbids reading files outside `extension/`. Treat `extension/shared/` as a generated build mirror (gitignored) — always edit only `shared/`. Running the MCP server also auto-mirrors newer files automatically.

---

## 3. Load the Chrome MV3 Extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the **`extension/`** subfolder (not the repo root, so Chrome does not scan `mcp/.venv`).
4. Reload any already-open job tabs (`F5`) after installing or clicking Reload (`↻`).

### Supported Pages (Chrome Extension)
- `https://www.104.com.tw/job/*` & `https://104.com.tw/job/*` (single-job drawer, closed-job auto-detection, apply-modal HITL autofill & post-submit `Applied` sync)
- `https://pda.104.com.tw/work/JobStore*` (batch scoring/MCP queue on `status=notApply`, batch sync on `status=apply` & `status=off`)
- `https://www.linkedin.com/*` (SPA-aware; supports `/jobs/view/*` and 2026 `/jobs/search-results/?currentJobId=*` split-pane layout)
- `https://www.google.com/about/careers/applications/jobs/results/*`
- `https://*.myworkdayjobs.com/*` (Workday ATS boards)
- `https://job-boards.greenhouse.io/*`, `https://job-boards.eu.greenhouse.io/*`, `https://boards.greenhouse.io/*`

---

## 4. Python MCP Server & Async Playwright Setup

Install dependencies into an isolated virtual environment (`mcp/.venv`) using `uv`, plus Playwright's Chromium fallback core:

```powershell
uv sync --directory mcp
uv run --directory mcp playwright install chromium
```

*(Optional — Recommended for logged-in / anti-bot resilience)* Open the persistent Chrome profile once in headed mode to log in manually (e.g., 104, Cake, LinkedIn). Cookies are saved in `mcp/browser_profile/` (gitignored) and reused by the MCP server's lifespan:

```powershell
uv run --directory mcp python browser_login.py https://www.104.com.tw
```

> Close or pause any running `job-tracker` MCP server before running `browser_login.py` so Chromium does not hit a profile directory lock.

### Register in Your MCP Client

Copy [`mcp/mcp_config.example.json`](../mcp/mcp_config.example.json) into your client's MCP config:
- **Antigravity:** `~/.gemini/config/mcp_config.json`
- **Claude Desktop:** `%APPDATA%\Claude\claude_desktop_config.json`
- **Claude Code:** `.mcp.json` (or `~/.claude.json`)
- **Cursor:** `.cursor/mcp.json`

```json
{
  "mcpServers": {
    "job-tracker": {
      "command": "uv",
      "args": [
        "run",
        "--directory",
        "/path/to/Job-Application-Tracker/mcp",
        "python",
        "server.py"
      ]
    }
  }
}
```

### MCP Surface Reference

- **Tools (28):**
  - *Profile Sync:* `get_candidate_docs`, `sync_candidate_profile`
  - *Discovery:* `get_search_config`, `find_jobs` (supports `updated_within_days`, `sort_by="date"|"relevance"|"activity"`, `prioritize_active_recruiters`)
  - *Fetch & Fit Check:* `get_candidate_profile`, `get_scoring_rubric`, `compute_score_preview`, `fetch_job_posting`, `fetch_job_postings_batch`
  - *Company Research, Health Check & Tailoring:* `research_company`, `record_company_health_check`, `get_tailoring_context`, `save_confirmed_evidence`, `save_tailoring_draft`, `record_tailoring_result`
  - *Apply & 104 JobStore:* `mark_job_applied`, `apply_to_job`, `apply_to_jobs_batch`, `save_104_jobs_to_jobstore`
  - *Google Sheets Sync:* `list_jobs`, `lookup_job`, `save_job`, `batch_upsert_jobs`, `batch_update_status`
  - *Playwright Browser:* `get_browser_status`, `clear_browser_cooldown`, `warmup_browser`, `set_browser_mode`
- **Resources (5):** `tracker://profile`, `tracker://rubric`, `tracker://search`, `tracker://cover-letter-voice`, `tracker://evidence-bank`
- **Prompts (8):** `sync_resume_to_profile`, `discover_and_score_jobs`, `evaluate_job_url`, `score_unscored_jobs`, `company_health_check`, `interview_resume_evidence`, `tailor_for_job`, `apply_jobs`

---

## 5. Running Offline Tests

All 77 MCP unit tests run completely offline using `httpx.MockTransport` and mocked Playwright contexts:

```powershell
uv run --directory mcp python -m unittest discover -s mcp -p "test_*.py" -v
```
