# Job Application Tracker (Chrome Extension + Python MCP Server)

A dual-mode job application tracker powered by Google Sheets + Google Apps Script (`apps-script/code.gs`):

- **Chrome Extension (`extension/`):** Manifest V3 side-drawer & 104 `JobStore` batch-sync workflow supporting 104, Google Careers, Workday, Greenhouse, and LinkedIn, with a live **Manual / MCP / Gemini API** mode switcher.
- **Python MCP Server (`mcp/`):** Standard `stdio` MCP server compatible with **Antigravity, Claude Desktop, Claude Code, Cursor**, and any MCP client — fetches JDs, loads your candidate profile & rubric, and reads/writes directly to the exact same Google Sheet.

## Features

- **Switchable Modes (`📋 Manual` | `🤖 MCP` | `✨ API`):** Switch anytime from the extension popup, single-job drawer, or 104 `JobStore` batch modal (`chrome.storage.local` synced across tabs).
  - **Manual Mode:** Copy prompt → paste into ChatGPT / Gemini Web → one-click clipboard parse (`📋 貼上並解析`).
  - **MCP Mode (zero copy-paste):** Queue single jobs or 104 `JobStore` saved jobs to Google Sheets as unscored `Wishlist` rows (shown with a purple `🤖 待 MCP 評分` badge), then let Antigravity / Claude score and batch-upsert them via MCP — or paste any job URL directly into your AI client.
  - **Gemini API Mode:** Direct Gemini API structured JSON scoring inside the drawer.
- **Multi-site job tracking:** Supports 104, Google Careers, Workday, Greenhouse, and LinkedIn in one Google Sheet.
- **Smart lookup & sync:** Matches existing rows by normalized job URL (ignoring `www.`, scheme, query params, and trailing slashes) or company + role, and reloads saved Sheet values before editing.
- **104 `JobStore` batch workflow:** Adds inline Tier/status/`🤖 待 MCP 評分` badges to 104 Saved Jobs, supports both Manual chunked prompts and 1-click MCP Queue sync.
- **Evidence-grounded Resume & Cover Letter Tailoring (MCP):** Builds a verified `shared/evidence_bank.md` via guided interviews, writes de-AI cover letters styled from `shared/cover_letter_voice.md`, archives tailoring packs to `drafts/`, and logs `cvVersion` (Col `Y`) + `coverLetter` (Col `AH`) to Sheets with ready-to-open `?apply-form` links.
- **104 Apply-Modal HITL Autofill & Post-Submit `Applied` Sync:** Detects 104's apply modal (`?apply-form` / `?apply=form` or clicking `應徵`), shows an amber `📄 Sheet 指定履歷` reminder below `選擇履歷`, provides a Vue-safe `✨ 填入客製自薦信` button (with `>2,000`-char warnings and strict HITL boundaries), passively snapshots `cvVersion` / local-timezone `appliedDate` / final `coverLetter` on `確認送出`, confirms submission within 10s (with a 1-click `✓ 標記已投遞 (Applied)` fallback toast if inconclusive), and writes a targeted `markApplied` update to Cols `C`, `Y`, `Z`, `AH`, and `AG`.
- **Batch status sync (`Applied` & `Closed`):** Syncs `JobStore?status=apply` jobs to `Applied` (auto-filling `appliedDate` when empty) and `JobStore?status=off` jobs to `Closed`.
- **Automatic closed 104 job detection:** Detects closed individual 104 job pages and offers a one-click button to mark tracked roles as `Closed`.
- **Auto-sorting with inactive row sinking:** Automatically sorts the sheet after saves, batch upserts, status updates, and rescores — active jobs first, `Closed` / `Rejected` / `Ghosted` sunk to the bottom — ordered by Tier (`S → A → B → C`) then Total Score descending.
- **Google Sheets `Job Tracker` menu:** Includes manual sort, status dropdown updater (adds `Closed`), BYO-LLM batch rescore export/import, and a `Skill Gap 統計` setup helper.

## Repository Layout

```text
.
├── docs/
│   └── WORKFLOWS.md                # Full 5-stage playbook (MCP / Extension / Sheet paths) & prompt cookbook
├── shared/                         # Single source of truth (edit ONLY here; MCP-only users never need extension/)
│   ├── config.example.json         # Template for Apps Script URL, secret token, Gemini key
│   ├── config.json                 # Local config (ignored by Git)
│   ├── profile.example.md          # Template for candidate profile
│   ├── profile.md                  # Local candidate profile (ignored by Git)
│   ├── rubric.example.md           # Template for scoring rubric & output schema
│   ├── rubric.md                   # Local scoring rubric (ignored by Git)
│   ├── search.example.json         # Template for reusable MCP job search presets & watchlists
│   ├── search.json                 # Local search presets & exclusions (ignored by Git)
│   ├── evidence_bank.example.md    # Template for confirmed project facts & metrics (copy to evidence_bank.md)
│   ├── cover_letter_voice.example.md # Template for natural cover letter tone & anti-cliché rules
│   └── sync.py                     # Mirrors shared/ -> extension/shared/ (also auto-mirrored whenever MCP runs)
├── mcp/                            # Python MCP server (works with Antigravity, Claude, Cursor, etc.)
│   ├── pyproject.toml              # uv / Python >=3.11 dependencies (mcp, httpx, beautifulsoup4)
│   ├── server.py                   # MCPServer (stdio) tools, resources, and prompts
│   ├── gas_client.py               # Async Google Apps Script API client
│   ├── job_fetcher.py              # 104 AJAX, Greenhouse, Workday CXS, Yourator, Cake, Google Careers/HTML fetcher
│   ├── job_finder.py               # Multi-source async job discovery & Sheet deduplication engine
│   ├── apply_analysis.py           # 104 competitor skill/experience analysis parser
│   ├── tailoring.py                # Evidence bank, draft packs, and job-lookup tailoring helpers
│   ├── config_loader.py            # Reads shared/ directly & auto-mirrors newer files to extension/shared/
│   ├── mcp_config.example.json     # Ready-to-copy MCP client configuration snippet
│   └── test_server.py / test_tailoring.py # Offline unit tests
├── extension/                      # Chrome MV3 extension (Load Unpacked points here!)
│   ├── manifest.json               # Manifest V3 permissions (incl. declarativeNetRequest)
│   ├── background.js               # Apps Script requests, Applied sync, 104 AJAX JD fetcher, Gemini API
│   ├── content.js                  # Multi-site scraping, drawer, 104 JobStore batch sync, 104 apply-modal HITL autofill
│   ├── popup.html / popup.js       # Popup with Manual/MCP/API mode switcher & quick links
│   └── shared/                     # Generated mirror of shared/ for Chrome MV3 (gitignored; do not edit directly)
├── drafts/                         # Generated Markdown tailoring packs (gitignored)
├── apps-script/
│   └── code.gs                     # Google Apps Script Sheet API (Cols A–AH), auto-sorting, markApplied, batch upsert/status, custom menu
└── .gitignore                      # Excludes local secrets, profile, drafts/, extension/shared/, and mcp/.venv
```

## Supported Job Pages

- `https://www.104.com.tw/job/*` and `https://104.com.tw/job/*` (single-job tracking + automatic closed-job detection)
- `https://pda.104.com.tw/work/JobStore*` and `https://pda.104.com.tw/work/jobStore*` (batch score/upsert on `status=notApply`, batch status sync on `status=apply` & `status=off`)
- `https://www.google.com/about/careers/applications/jobs/results/*`
- `https://*.myworkdayjobs.com/*` (Workday ATS boards)
- `https://job-boards.greenhouse.io/*` (Greenhouse ATS boards)
- `https://job-boards.eu.greenhouse.io/*`
- `https://boards.greenhouse.io/*`
- `https://www.linkedin.com/jobs/*`

On job detail pages, the content script injects `+ Track Job` and replaces it with a saved-score badge after lookup (or a red `🚫 職缺已關閉 — 一鍵標記 Closed` button if a tracked 104 listing has closed). On 104's Saved Jobs (`JobStore`) page, it injects per-row Sheet badges and a floating batch action button (`⚡ Batch Sync`, `✅ Sync Applied`, or `🧹 Sync Closed`).

## Google Sheet Requirements

Create a sheet named `Applications`. Starting at row 4, use these columns:

| Column | Field                        | Notes                                                                                                             |
| -----: | ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
|      A | Tier                         | Formula; never written by the extension                                                                           |
|      B | Total score                  | Formula; never written by the extension                                                                           |
|      C | Status                       | `Wishlist`, `Applied`, `OA/Take-home`, `1st Round`, `2nd Round`, `Final Round`, `Offer`, `Rejected`, `Ghosted`, or `Closed` |
|      D | Region                       | `TW`, `US`, or `EU`                                                                                               |
|      E | Company                      |                                                                                                                   |
|      F | Role                         |                                                                                                                   |
|      G | Location                     |                                                                                                                   |
|      H | Work mode                    | `Onsite`, `Hybrid`, or `Remote`                                                                                   |
|      I | Visa / relocation            | `Local (TW)`, `Visa Sponsored + Reloc`, `Visa Sponsored Only`, `No Sponsorship`, or `Unclear`                     |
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
|      W | Link                         | Canonical job URL                                                                                                 |
|      X | Source                       | 104, Google Careers, Workday, Greenhouse, LinkedIn (or custom company board names)                                |
|      Y | CV version                   |                                                                                                                   |
|      Z | Applied date                 |                                                                                                                   |
|     AA | OA / test date               |                                                                                                                   |
|     AB | First-round date             |                                                                                                                   |
|     AC | Second-round date            |                                                                                                                   |
|     AD | Later-round date             |                                                                                                                   |
|     AE | Next follow-up date          |                                                                                                                   |
|     AF | Outcome reason               |                                                                                                                   |
|     AG | Last synced                  |                                                                                                                   |
|     AH | Cover Letter                 | Optional; auto-created by `code.gs` when saving tailored cover letters for 104 apply-modal autofill               |

The backend starts inserting/updating from row 4, dynamically finds the first empty company row (appending rows automatically if needed), ensures formulas exist in columns `A` and `B`, sanitizes invalid `visa` values, and auto-sorts the sheet after every write (`Closed`, `Rejected`, and `Ghosted` rows sink to the bottom). In `batchUpsert` mode, existing status and pipeline date columns (`C`, `Y`–`AF`) are preserved on updates unless empty.

## Scoring Model

Gemini scores four dimensions from 1–5, with a QoL modifier from -2 to +2.

### Weighted sheet formula

The formula installed by `updateScoringFormulas()` is:

```text
total = (comp x 2) + (tech x 2) + commute + culture + QoL
maximum = 32
```

The same helper assigns tiers:

- `Tier C` when compensation or tech is 1, or the weighted total is below 16.
- `Tier B` when compensation or tech is 2.
- `Tier S` when the weighted total is at least 27.
- `Tier A` when the weighted total is at least 22.
- Otherwise `Tier B`.

### Scoring rubric (example bands)

The scoring prompt uses a 1–5 rubric across four dimensions. Actual personal compensation brackets and commute anchors live locally in your gitignored `shared/rubric.md`; below is an illustrative placeholder template:

| Score | Compensation (placeholder)          | Tech / scope                                                              | Commute / visa (placeholder)              |
| ----: | ----------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------- |
|     5 | Stretch band (top target / Tier 1)  | Modern data/AI/RAG/cloud/orchestration/API ownership                      | Short commute, remote, or easy visa       |
|     4 | Target band (Tier 2)                | Strong production data/AI scope                                           | Moderate commute or manageable visa       |
|     3 | Market mid-band (Tier 3)            | Standard production ETL/BI                                                | Longer commute or visa uncertainty        |
|     2 | Below target band (Tier 4)          | Narrow or specialized data scope                                          | Poor logistics or material visa risk      |
|     1 | Below floor / wrong role (Hard Veto)| Wrong track, pure maintenance, support, or disguised non-engineering work | Hard visa or impractical commute          |

Culture is scored separately on engineering quality and team health, while PTO, hybrid/remote flexibility, office hardware, and punch-in expectations are represented by the QoL modifier.

## Setup

### 1. Configure Google Apps Script

1. Open the target Google Sheet.
2. Open **Extensions → Apps Script** and create a project.
3. Paste the contents of `apps-script/code.gs` into the editor.
4. In **Project Settings → Script Properties**, add:

   | Property            | Value                                                                                      |
   | ------------------- | ------------------------------------------------------------------------------------------ |
   | `SECRET_TOKEN`      | A long random secret (required)                                                            |
   | `COMP_RUBRIC`       | *(Optional)* Your personal 1–5 compensation brackets for `📤 匯出批次重算 Prompt`           |
   | `CANDIDATE_SUMMARY` | *(Optional)* One-line candidate profile summary for `📤 匯出批次重算 Prompt`                |
   | `COMMUTE_ANCHOR`    | *(Optional)* Your commute starting district/city for `📤 匯出批次重算 Prompt`               |

5. Deploy with **Deploy → New deployment**:
   - Type: **Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
6. Copy the `/exec` deployment URL.

After deploying, reload the Google Sheet and run **Job Tracker → 🏷️ 更新狀態下拉選單 (加入 Closed)** if you use dropdown validation on column `C`. From the Apps Script editor, run `updateScoringFormulas()` once to initialize the scoring formulas (and optionally `setupSkillGapSchema()` to create the `Skill Gap 統計` sheet). Approve the requested Sheet permissions if prompted.

### 2. Create Local Configuration (Single Source of Truth in `shared/`)

Edit only the files in `shared/`. MCP-only users never need to touch `extension/`:

```powershell
Copy-Item shared/config.example.json shared/config.json
Copy-Item shared/profile.example.md shared/profile.md
Copy-Item shared/rubric.example.md shared/rubric.md
Copy-Item shared/search.example.json shared/search.json
```

Edit `shared/config.json` (with your Apps Script `/exec` URL, matching `SECRET_TOKEN`, and optional `GEMINI_API_KEY`), `shared/profile.md` (your real candidate profile), `shared/rubric.md` (your commute anchor, salary brackets, and scoring rules), and `shared/search.json` (your reusable MCP job search presets, target boards, and excluded titles/companies). All four files are ignored by Git.

If you also use the Chrome extension, run once to mirror `shared/` into `extension/shared/`:

```powershell
python shared/sync.py
```

> **Note — Why does `extension/shared/` exist?**
> Chrome's unpacked extension sandbox forbids reading any file outside `extension/`, so `extension/shared/` acts as a **generated mirror (build artifact)** of `shared/` — similar to a `dist/` folder.
> - **Do not edit files inside `extension/shared/` directly** — always edit `shared/config.json`, `shared/profile.md`, and `shared/rubric.md`.
> - `extension/shared/` is **gitignored** and automatically refreshed from `shared/` whenever the MCP server runs (or when you run `python shared/sync.py`).

### 3. Load the Chrome Extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked**.
4. Select the **`extension/`** subfolder (not the repo root, so Chrome doesn't scan `mcp/.venv`).
5. Reload open job tabs after reinstalling or reloading the extension.

### 4. Set Up the Python MCP Server (Antigravity / Claude / Cursor)

Install dependencies into an isolated virtual environment (`mcp/.venv`) using `uv`:

```powershell
uv sync --directory mcp
```

Then register the server in your MCP client using the snippet in `mcp/mcp_config.example.json`:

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

#### Available MCP Tools, Resources & Prompts

- **Tools:**
  - *Profile Sync:* `get_candidate_docs`, `sync_candidate_profile` (updates `shared/profile.md`, `shared/evidence_bank.md`, and optional `shared/cover_letter_voice.md` from any LaTeX/Markdown/plain-text resume and automatically mirrors `extension/shared/`)
  - *Find Jobs:* `get_search_config`, `find_jobs` (concurrently searches **104**, **Greenhouse**, **Workday**, **Google Careers**, **Yourator**, and **Cake**, applies title/company exclusions, and deduplicates against Google Sheets)
  - *Fit Check:* `get_candidate_profile`, `get_scoring_rubric`, `compute_score_preview`, `fetch_job_posting`, `fetch_job_postings_batch`
  - *Tailor Resume & Cover Letter:* `get_tailoring_context`, `save_confirmed_evidence`, `save_tailoring_draft`, `record_tailoring_result`
  - *Log Result:* `list_jobs`, `lookup_job`, `save_job`, `batch_upsert_jobs`, `batch_update_status`
- **Resources:** `tracker://profile`, `tracker://rubric`, `tracker://search`, `tracker://cover-letter-voice`, `tracker://evidence-bank`
- **Prompts:** `sync_resume_to_profile`, `discover_and_score_jobs`, `evaluate_job_url`, `score_unscored_jobs`, `interview_resume_evidence`, `tailor_for_job`

> Note: Remember to redeploy `apps-script/code.gs` as a **New version** in Apps Script so `action=list&includeDetails=1` returns full row details for MCP `list_jobs(unscored_only=True)` and `action: "markApplied"` handles targeted post-submit updates.

## Daily Use

> **Full Playbook & Copy-Paste Prompt Cookbook:** See **[docs/WORKFLOWS.md](docs/WORKFLOWS.md)** for step-by-step instructions across every MCP, Chrome Extension, and Google Sheets workflow (including **batch Tier scoring**, **batch cover-letter generation**, and **104 apply-modal HITL autofill**).

### End-to-End Overview (`Find → Score → Tailor → Apply → Sync`)

| Stage | 🤖 MCP Path (Zero Copy-Paste) | 🧩 Extension / Sheet Path |
| :--- | :--- | :--- |
| **1. Find Jobs** | `find_jobs` / `discover_and_score_jobs` (6 sources + auto-dedupe) | Browse boards; star 104 jobs (`☆ 儲存`) → `JobStore?status=notApply` |
| **2. Fit Check & Score** | **Single:** `evaluate_job_url`<br>**Batch:** `score_unscored_jobs` → `batch_upsert_jobs` | **Single:** `+ Track Job` (`📋 Manual` / `🤖 MCP` / `✨ API`)<br>**Batch:** `JobStore` (`⚡ Batch Sync` / `🤖 MCP Sync`) or Sheet menu `📤/📥 批次重算` |
| **3. Tailor CV & Cover Letter** | `interview_resume_evidence` → **Batch (`Wishlist`):** draft concise ~180–260 char letters directly from Sheet fields (`jdSummary` Col `U`, `techStack`, `cvAction`; `refresh_jd=False`)<br>**Deep Single (Tier S / Top Tier A):** `tailor_for_job` with `refresh_jd=True` to pull latest live full JD + 104 `apply_analysis` → approve → `save_tailoring_draft` + `record_tailoring_result` (writes Col `Y` & `AH`) | Edit Col `Y` (`cvVersion`) / Col `AH` (`coverLetter`) in Sheet directly |
| **4. Apply (HITL)** | Open returned `104.com.tw/job/<id>?apply-form` links (or copy from `drafts/*.md`) | **104 Apply Modal:** Check `📄 Sheet 指定履歷` badge → pick 104 resume → click `✨ 填入客製自薦信` → manually click `確認送出` |
| **5. Log & Maintain** | `batch_update_status` / `save_job` | **Auto:** 104 post-submit `markApplied` sync (`Status`, `CV version`, `Applied date`, `Cover Letter` + 10s 1-click fallback)<br>**Batch:** `JobStore` (`✅ Sync Applied`, `🧹 Sync Closed`), closed-job auto-detect, auto-sort |

> **Tailoring tip — Sheet summary vs. live JD (`refresh_jd`):**
> - **General `Wishlist` batch drafting:** Reusing existing Sheet columns (`jdSummary` Col `U`, `techStack`, `mustHaveMatch`, `cvAction`, i.e. `get_tailoring_context(..., refresh_jd=False)`) is fast and avoids hitting 104 rate limits across dozens of rows — great for generating clean ~180–260 char short cover letter drafts.
> - **Priority Tier S / top Tier A roles:** Run `tailor_for_job` one-by-one with `refresh_jd=True` to fetch the latest full live JD and 104 competitor `apply_analysis` (applicant count + top competitor skills) for deeper, role-specific tailoring.

### Fast Batch Workflow (104 Saved Jobs — Extension)

1. While browsing 104, simply star interesting jobs with 104's native `☆ 儲存`.
2. Open `https://pda.104.com.tw/work/JobStore?status=notApply` (or click **⚡ 前往 104 儲存工作** in the extension popup).
3. Click **⚡ Batch Sync** in the bottom-right corner.
4. Choose **🆕 僅未在 Sheet** (default) or **📋 全部未應徵**, and pick a chunk size (`5`, `8` default, or `10`). If 104 paginates your list, click **📜 載入全部** first.
5. Click **📥 抓取 JD 並切分為 N 組 Prompt** to fetch full JDs in the background (uses `declarativeNetRequest` to set the `Referer` header for 104's AJAX endpoint).
6. For each chunk: **📋 複製 Prompt** → paste into ChatGPT / Gemini Web → copy the JSON array reply → click **📋 貼上剪貼簿並解析** (or expand the manual textarea fallback) → preview Tiers/scores → click **💾 Upsert** (per chunk or all at once).
7. Periodically open `JobStore?status=off` (click **🧹 Sync Closed**) or `JobStore?status=apply` (click **✅ Sync Applied**) to batch-update matching Sheet rows to `Closed` or `Applied` (auto-filling `appliedDate` if blank) and automatically re-sort.

> Note: Run **Job Tracker → 🏷️ 更新狀態下拉選單 (加入 Closed)** once in Google Sheets if your Status column has strict dropdown validation, and redeploy `code.gs` as a **New version** after updating it.

### Single-Job Workflow (104 / Google Careers / Workday / Greenhouse / LinkedIn)

1. Open a supported job page.
2. Click `+ Track Job`.
3. Review or edit the drawer fields.
4. Choose either:
   - **Manual analysis (Recommended):** Click **🤖 深度分析 (點擊即複製 Prompt)** to expand and auto-copy the prompt, paste it into ChatGPT / Gemini Web, copy the reply, and click **📋 貼上並解析** (falls back to a manual textarea if clipboard read is blocked).
   - **Gemini API:** Click **✨ 改用 Gemini API 快速自動分析** to score the JD directly and prefill the form.
5. Click **💾 儲存至 Google Sheet**.

Existing records show a green badge containing their tier and total score. Opening the drawer reloads the record so recent manual Sheet edits are reflected.

### Closed 104 Job Auto-Detection

If you open a tracked 104 job URL whose listing has closed (`你要找的職缺已關閉了` / `此職缺已關閉` / `工作已關閉`), the extension displays a red **🚫 職缺已關閉 — 一鍵標記 Closed** button. Clicking it marks the row as `Closed`, sinks it to the bottom of the sheet, and turns the button into a gray `✓ 已標記 Closed` badge.

The AI response can contain a final ` ```json` block or an object with these fields:

- `company`
- `role`
- `comp`
- `workMode`
- `techStack`
- `mustHaveMatch`
- `niceToHaveMatch`
- `redFlags`
- `cvAction`
- `scoreComp`
- `scoreTech`
- `scoreLoc`
- `scoreCult`
- `qolMod`
- `jdSummary`
- `notes`

## Google Sheets Custom Menu & Batch Rescoring

Opening the spreadsheet adds a **`Job Tracker`** menu with four actions:

- **🔃 立即依 Tier / 總分排序:** Sorts active rows by Tier (`S → A → B → C`) and Total Score descending, moving `Closed`, `Rejected`, and `Ghosted` rows to the bottom.
- **🏷️ 更新狀態下拉選單 (加入 Closed):** Updates the status dropdown validation on column `C` from row 4 downward to include `Closed`.
- **📤 匯出批次重算 Prompt:** Generates a prompt containing all tracked jobs and the updated rubric for ChatGPT / Gemini Web.
- **📥 貼回批次重算 JSON:** Applies the returned JSON array to score columns (`P`–`T`) without touching status, interview dates, or notes, then automatically re-sorts the sheet.

## Gemini

The service worker calls:

```text
gemini-3.5-flash
generateContent
```

It requests JSON structured output, trims JD text to 24,000 characters, uses a 60-second request timeout, and retries HTTP 429/503 responses up to three times.

Model availability varies by account, API project, region, and API key. A model may appear in a catalog but not support `generateContent` for a given key. Verify model access before changing the model URL in `background.js`.

## Troubleshooting

### Invalid JSON / Apps Script response

- Confirm the deployment uses **Anyone** access.
- Confirm `SECRET_TOKEN` matches the Apps Script Script Property.
- Redeploy as a **New version** after changing `code.gs`.
- Open the `/exec` URL in a browser only for debugging; the extension sends authenticated GET/POST requests.
- **`Apps Script 錯誤 (Status ...)` / non-JSON response:** Ensure your Apps Script deployment has **Who has access: Anyone** and that you selected **New version** when re-deploying after any edit to `code.gs`. The extension extracts readable text from HTML error pages to help diagnose issues.

### Gemini key or model errors

- **`AI 分析失敗: Gemini API key is invalid or expired`:** Create or re-enable a valid Gemini API key, update `GEMINI_API_KEY` in `shared/config.json`, run `python shared/sync.py`, reload the extension, and refresh the job page. Revoke exposed keys and never commit or share them.
- **`AI 分析失敗: Quota exceeded for metric` (Free Tier):** You've hit the Free Tier's 20 requests/day limit. Options:
  - **Wait**: Quota resets daily at UTC midnight.
  - **Upgrade**: Switch to a **paid billing plan** in [Google AI Studio](https://aistudio.google.com) → Settings → Billing, then continue using the same API key.
  - **New key**: Create a new Google Cloud project with Generative Language API enabled, then update `GEMINI_API_KEY` in `shared/config.json`, run `python shared/sync.py`, and reload the extension.
- **`AI 分析失敗: This model is currently experiencing high demand` / HTTP `503`:** Google temporarily lacks model capacity. The extension retries HTTP `503` and `429` responses three times, then returns an error. Retry later if the problem persists.
- **Model is listed but returns `404`:** Listing a model does not guarantee that this API project, region, or key can invoke it. Use `gemini-3.5-flash` unless the model access is verified with a direct `generateContent` test.
- **`Gemini request timed out after 60 seconds`:** This is a per-attempt timeout in the background worker. The extension retries up to 3 times on timeout / transient failures, so one analysis can take up to ~3 minutes before failing.
- **`AI 分析失敗: Extension response timed out (SCORE_JD)`:** The content-script wait window is 210 seconds. If this still appears, reload the extension in `chrome://extensions`, press `F5` on the job page, then retry.

### Extension context invalidated

- **Button stuck on `儲存中...` or `Extension context invalidated`:** Whenever you click Reload (`↻`) in `chrome://extensions`, you must press **`F5`** on any already-open 104 tabs before clicking buttons inside the drawer.
- **`Service Worker (無法使用)` in `chrome://extensions`:** Normal Manifest V3 idle state; it wakes up automatically whenever a 104 page loads or you click a drawer action.

### Saved button but sheet not updating

Confirm the Apps Script deployment URL ends in `/exec`, the secret matches, and `Applications` exists. The backend ignores formula columns A and B and only updates fields supplied by the request.

### MCP server reloads, 104 `HTTP 403`, and Workday `HTTP 429`

- **Code changes under `mcp/` not taking effect:** Because `job-tracker` runs as a persistent stdio background process, **reload or restart the `job-tracker` MCP connection** in your client (Antigravity, Claude, Cursor) after editing any Python file in `mcp/`.
- **`104` returning `HTTP 403 (blocked by 104/Cloudflare)`:**
  - Logging into 104 inside an IDE or built-in browser will **not** fix MCP `find_jobs` / `fetch_job_posting` errors — `mcp/http_104.py` uses an independent Python `httpx` client and does not share browser cookies.
  - Requests to 104 are serialized (`MAX_CONCURRENT_104_REQUESTS = 1`) with jitter, inter-keyword delays, and `403` warmup/backoff, and `search_104()` keeps any jobs already collected if a later keyword is blocked.
  - If `403` persists (for example, your IP is temporarily under stricter Cloudflare checks), use the **Chrome Extension** (`+ Track Job` or `104 JobStore` batch sync) or a browser workflow (such as `/browser` in Antigravity) to fetch from a normal browser session instead.
- **`Workday` returning `HTTP 429 Too Many Requests`:**
  - This is a rate limit, not a login issue. `search_workday()` in `mcp/job_finder.py` deduplicates keywords, paces consecutive requests, retries `429`/`5xx` using `Retry-After` or exponential backoff, and keeps partial results if a later keyword hits `429`. If it still fails across retries, wait a moment or query fewer keywords/pages at once.
