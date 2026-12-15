# Job Application Tracker

An end-to-end **job-search automation & decision-support system** combining a **Python MCP Server (v2 + async Playwright)**, a **Chrome Manifest V3 Extension**, and a **Google Sheets / Apps Script backend**.

Built to eliminate repetitive copy-pasting and surface high-signal roles across **104 Job Bank, LinkedIn, Greenhouse, Workday, Google Careers, Yourator, and Cake** — while keeping every application strictly **Human-in-the-Loop (HITL)** and every resume claim **evidence-grounded**.

---

## System Architecture

```mermaid
flowchart LR
    subgraph Boards["Job Boards & Company Sites"]
        B1["104 / LinkedIn / Cake / Yourator"]
        B2["Greenhouse / Workday / Google Careers"]
        B3["Official Company Websites"]
    end

    subgraph Clients["AI & Browser Interfaces"]
        AI["AI Clients (Antigravity / Claude / Cursor)"]
        EXT["Chrome MV3 Extension (Manual / MCP / API)"]
    end

    subgraph MCP["Python MCP Server (stdio, asyncio)"]
        TOOLS["28 Tools · 5 Resources · 8 Prompts"]
        SCRAPE["Hybrid Fetcher (httpx → Async Playwright Persistent Context)"]
        INTEL["104 Competitor Solver · Recruiter Activity · Company Research"]
        DOCS["Single Source of Truth (shared/)"]
    end

    subgraph Store["Persistence Layer"]
        GAS["Google Apps Script Web App"]
        SHEET["Google Sheets (36-Col Auto-Sorted Tracker)"]
    end

    AI <-->|MCP JSON-RPC| TOOLS
    TOOLS --> SCRAPE & INTEL & DOCS
    SCRAPE --> B1 & B2 & B3
    EXT <-->|DOM Scrape · HITL Autofill| B1 & B2
    DOCS -.->|Auto-Mirror| EXT
    TOOLS <-->|HTTPS JSON| GAS
    EXT <-->|HTTPS JSON| GAS
    GAS <--> SHEET
```

---

## What It Does (5-Stage Pipeline)

| Stage | Capabilities |
| :--- | :--- |
| **1. Discover** | Multi-source async search across 6 boards (`find_jobs`) with reusable presets, title/company exclusion filters, `updated_within_days` freshness windows (104 `isnew`), **104 recruiter-activity ranking**, and automatic deduplication against already-tracked Sheet rows. |
| **2. Fit Check & Tier** | Scores jobs against a weighted 32-point rubric (`comp × 2 + tech × 2 + commute + culture + QoL` with Hard Veto/Cap rules) into `Tier S / A / B / C` — via zero-copy-paste MCP batching, Chrome Extension (`Manual` / `MCP` / `Gemini API`), or 104 `JobStore` batch sync. |
| **3. Research & Tailor** | Runs automated **company research** (104 company profile/welfare + official website crawler) and **employee-perspective company health checks** (labor violations, employee reviews/turnover, real hours/comp vs welfare table, financial fundamentals → Sheet Col `AJ` with same-company sync & score calibration), plus 104 **competitor intelligence**, grounded resume edits, and de-AI cover letters from `evidence_bank.md` and `cover_letter_voice.md`. |
| **4. Apply (HITL / Dual-Mode)** | Choose between **Chrome Extension HITL** (amber `📄 Sheet 指定履歷` badge + `✨ 填入客製自薦信`), **Playwright Mode A (`prefill`)** (visible Chrome auto-selects resume & fills cover letter, stops before submit), or **Playwright Mode B (`auto_submit`)** (2-step preview + strict safety valves + auto-submit). |
| **5. Log & Maintain** | Passively snapshots `cvVersion`, `appliedDate`, and final `coverLetter` on manual submit (104 & Yourator native apply), confirms submission within 10s (with a 1-click fallback toast), detects closed 104/Yourator roles, and auto-sorts active rows while sinking `Declined / Closed / Rejected / Ghosted` rows. |

---

## Engineering Highlights

- **Hybrid Async Scraping with MCP Lifespan Playwright (`mcp/browser_manager.py`):**
  - Uses `httpx` with bounded concurrency (`Semaphore(1)` + jitter) as the fast path, automatically falling back to a single **lifespan-managed `playwright.async_api` Persistent Context** (local Chrome profile, `navigator.webdriver` hidden, `zh-TW` / `Asia/Taipei` alignment) when sites return `HTTP 403` or render via JS SPAs.
  - Executes same-origin `fetch()` inside real Chrome's TLS/HTTP2 stack (or intercepts XHR JSON via `page.on("response")`), opens a fresh `Page` per call and always closes only the `Page` in `finally` to preserve login sessions without leaking memory.
  - Strictly stops on HTTP `429` or active Cloudflare/CAPTCHA challenges and triggers a per-domain cooldown (never attempts to bypass or solve CAPTCHAs).
- **104 Recruiter Activity & Applicant-Count Solver (`mcp/apply_analysis.py`, `mcp/job_finder.py`):**
  - Parses 104 HR responsiveness (`lastProcessedResumeDesc`, `lastCustReplyDesc`, `hasHrBehavior`) to distinguish actively reviewed roles from auto-bumped ghost listings (`sort_by="activity"` or same-date priority).
  - Reverse-engineers candidate applicant counts from 104's rounded demographic percentages using mutually-exclusive dimension sum constraints (`sum(round(p_i * N / 100)) == N`) bounded by official applicant ranges.
- **Evidence-Grounded Anti-Hallucination Tailoring (`mcp/tailoring.py`, `mcp/company_research.py`):**
  - Separates verified facts (`shared/evidence_bank.md`), writing voice (`shared/cover_letter_voice.md`), and live company research (`research_company`: 104 company API + homepage/product/about website crawler with SSRF-safe URL validation).
- **Resilient Chrome MV3 Extension (`extension/`):**
  - Supports SPA navigation and modern hashed-class DOMs (including LinkedIn's 2026 `/jobs/search-results/` split-pane SDUI layout), Vue/React-safe textarea value injection, and `declarativeNetRequest` header rules for 104 AJAX.
- **Single Source of Truth & Automated Verification:**
  - Personal configs live solely in gitignored `shared/` and auto-mirror to `extension/shared/` when MCP runs (`shared/sync.py`).
  - Backed by **77 offline unit tests** (`httpx.MockTransport` + mocked Playwright contexts) covering parsers, mathematical solvers, rate-limit backoff, Playwright lifecycle, company research & health checks, tailoring workflows, and dual-mode apply / JobStore save safety valves.

---

## Tech Stack & Repository Layout

- **Backend & MCP:** Python 3.11+, `uv`, MCP SDK v2 (`MCPServer` over `stdio`), `httpx`, `playwright` (`async_api`), `beautifulsoup4`
- **Browser Extension:** Vanilla JavaScript, Chrome Extension Manifest V3 (`declarativeNetRequest`, `storage`, `activeTab`)
- **Database & Sheet Automation:** Google Sheets + Google Apps Script (`apps-script/code.gs`)

```text
.
├── mcp/                  # Python MCP Server (28 tools, async Playwright, health check, dual-mode apply)
├── extension/            # Chrome MV3 Extension (104, Yourator, LinkedIn, Greenhouse, Workday, Google Careers)
├── apps-script/          # Google Apps Script Web App backend (36-col Sheet API & auto-sort)
├── shared/               # Single-source config templates (*.example.*) & sync.py
├── docs/                 # Detailed setup, 5-stage workflow playbook, and troubleshooting
└── drafts/               # Local gitignored per-job resume & cover letter packs
```

---

## Quick Start

1. **Deploy Sheets Backend:** Copy [`apps-script/code.gs`](apps-script/code.gs) into a Google Sheet named `Applications`, set `SECRET_TOKEN`, and deploy as a Web App (`Anyone`).
2. **Create Local Configs:** Copy templates in `shared/*.example.*` to `shared/{config.json, profile.md, rubric.md, search.json, evidence_bank.md, cover_letter_voice.md}`.
3. **Install MCP Server & Playwright:**
   ```powershell
   uv sync --directory mcp
   uv run --directory mcp playwright install chromium
   ```
   Register `mcp/server.py` in your MCP client using [`mcp/mcp_config.example.json`](mcp/mcp_config.example.json). *(Optional: run `uv run --directory mcp python browser_login.py https://www.104.com.tw` once to persist cookies.)*
4. **Load Chrome Extension (Optional):** Run `python shared/sync.py`, then load `extension/` unpacked at `chrome://extensions`.
5. **Run Tests:**
   ```powershell
   uv run --directory mcp python -m unittest discover -s mcp -p "test_*.py" -v
   ```

---

## Documentation

- **[Setup & Configuration Guide (`docs/SETUP.md`)](docs/SETUP.md)** — Full 36-column Sheet schema, scoring rubric formula, Apps Script setup, MCP tool reference, and Playwright profile warmup.
- **[End-to-End Workflows & Prompt Playbook (`docs/WORKFLOWS.md`)](docs/WORKFLOWS.md)** — Complete 5-stage operating guide and copy-paste MCP prompt cookbook.
- **[Troubleshooting & Env Reference (`docs/TROUBLESHOOTING.md`)](docs/TROUBLESHOOTING.md)** — Fixes for 104 `403` / Workday `429` / Playwright cooldowns, env vars, Chrome MV3 reloads, Apps Script, and Gemini API errors.
