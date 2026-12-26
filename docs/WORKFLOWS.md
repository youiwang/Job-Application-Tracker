# End-to-End Workflows & Prompt Playbook

This guide covers the complete **5-stage job-search pipeline** and every way you can execute each stage using **MCP (Antigravity / Claude / Cursor)**, the **Chrome Extension** (`📋 Manual` / `🤖 MCP` / `✨ API` modes), or **Google Sheets**.

```text
[1. Find Jobs]  ──▶  [2. Fit Check & Score]  ──▶  [3. Tailor CV & Cover Letter]  ──▶  [4. Apply (HITL)]  ──▶  [5. Log & Maintain]
  MCP find_jobs         MCP score_unscored          MCP tailor_for_job (1 or N)         104 ?apply-form        Auto post-submit Applied
  104 ☆ 儲存            Ext JobStore Batch          evidence_bank + voice.md            CV badge + ✨ Fill      JobStore Applied/Closed
  Single URL            Ext Manual / Gemini API     Writes Col Y + Col AH               Manual 確認送出         Sheet Auto-Sort
```

---

## Quick Decision Matrix (Pick Your Path)

| Stage | 🤖 MCP Path (Recommended — Zero Copy-Paste) | 🧩 Chrome Extension Path (`Manual` / `MCP` / `API`) | 📊 Google Sheets Menu |
| :--- | :--- | :--- | :--- |
| **1. Find Jobs** | Run `find_jobs` or `discover_and_score_jobs` across 104, Greenhouse, Workday, Google, Yourator, Cake (auto-deduped against Sheet) | Browse job boards normally; star 104 jobs with `☆ 儲存` and collect in `JobStore?status=notApply` | Paste links manually |
| **2. Fit Check & Tier Scoring** | **Single:** `evaluate_job_url`<br>**Batch:** `score_unscored_jobs` or `discover_and_score_jobs` (writes via `batch_upsert_jobs`) | **Single:** `+ Track Job` → `📋 Manual` (copy/paste prompt), `🤖 MCP` (queue unscored), or `✨ API` (Gemini)<br>**Batch:** 104 `JobStore` → `⚡ Batch Sync` (chunked Manual) or `🤖 MCP Sync` (queue unscored) | `Job Tracker` → `📤 匯出批次重算 Prompt` + `📥 貼回批次重算 JSON` (rescore existing rows after rubric changes) |
| **3. Research, Health Check & Tailor** | **Health Check:** `company_health_check` → 4-pillar employee due diligence → `record_company_health_check` (writes Col `AJ`, auto-syncs same-company rows & calibrates `scoreCult`/`qolMod`)<br>**Evidence Prep:** `interview_resume_evidence` → `save_confirmed_evidence`<br>**Single:** `tailor_for_job` → approve → `save_tailoring_draft` + `record_tailoring_result`<br>**Batch:** Filter Sheet `Wishlist` Tier S/A with empty `coverLetter` → review table → batch `record_tailoring_result` | View/edit `公司體檢` (Col `AJ`) inside the `+ Track Job` drawer, edit `cvVersion` (Col `Y`) / `coverLetter` (Col `AH`) in Sheet directly, or click `🔄 重讀` inside the 104 apply modal after MCP saves | View/edit Col `Y` (`履歷版本`), Col `AH` (`Cover Letter`), and Col `AJ` (`公司體檢`) |
| **4. Apply (HITL)** | Click returned `https://www.104.com.tw/job/<id>?apply-form` links (or use `drafts/*.md` for non-104 boards) | **104 Modal:** Check amber `📄 Sheet 指定履歷` badge → switch `選擇履歷` → click `✨ 填入客製自薦信` → verify `X/2000` counter → manually click `確認送出` | Open link from Col `W` |
| **5. Log Result & Maintain** | `batch_update_status` or `save_job` | **Auto:** 104 post-submit `markApplied` syncs `Status` (`C`), `CV version` (`Y`), `Applied date` (`Z`), and final `Cover Letter` (`AH`) (with 10s 1-click fallback)<br>**Batch:** `JobStore?status=apply` (`✅ Sync Applied`) & `status=off` (`🧹 Sync Closed`)<br>**Closed single 104 page:** Red `🚫 一鍵標記 Closed` button | `🔃 立即依 Tier / 總分排序` & `Skill Gap 統計` tab |

---

## Stage 1 — Find Jobs

### Method A: Multi-Source Discovery via MCP
Uses presets, watchlists, and title/company exclusions defined in `shared/search.json`.

- **Tool / Prompt:** `find_jobs` or `discover_and_score_jobs(preset="...", max_score=10)`
- **Supported sources:** 104, Greenhouse, Workday (e.g., TrendAI), Google Careers, Yourator, Cake.
- **Freshness & Recruiter Activity:** Pass `updated_within_days=7` (maps to 104's `isnew=7` filter and prunes stale ISO-dated listings from other boards) and `prioritize_active_recruiters=True` (default) or `sort_by="activity"` to surface roles with recent 104 HR actions (e.g., `10 小時前處理過履歷`, `4 天內聯絡過求職者`, `徵才行為活躍`) ahead of silent auto-bumped posts.
- Automatically deduplicates against your existing Google Sheet rows so you only see new openings.

### Method B: Browsing + 104 Saved Jobs (`JobStore`)
- While browsing 104, click 104's native `☆ 儲存` on interesting listings.
- Visit `https://pda.104.com.tw/work/JobStore?status=notApply` (or click **⚡ 前往 104 儲存工作** in the extension popup) to see inline badges (`🆕 未建檔`, `🤖 待 MCP 評分`, or `✓ Tier A (25分)`) next to every saved job.
- On Yourator, Google Careers, TrendAI (Workday), Greenhouse, or LinkedIn (including `/jobs/search-results/?currentJobId=...` split-pane view), open any job page and use the `+ Track Job` button (placed inside Yourator's right-column button stack, next to LinkedIn's Apply/Save bar, or floating bottom-right).

---

## Stage 2 — Fit Check & Batch Tier Scoring

All scoring paths use the exact same rubric (`shared/rubric.md`), candidate profile (`shared/profile.md`), and weighted formula (`total = comp*2 + tech*2 + loc + cult + qolMod`, max 32; Hard Veto/Cap rules applied automatically in Sheet columns `A` & `B`).

### Path 2A: Batch Score via MCP (Zero Copy-Paste — Recommended)
1. **Queue jobs** in one of two ways:
   - In 104 `JobStore?status=notApply`, switch the extension to **`🤖 MCP`** mode, select `🆕 僅未在 Sheet`, click **🤖 同步 N 筆待評分職缺至 Sheet** (writes unscored `Wishlist` rows shown with a purple `🤖 待 MCP 評分` badge).
   - Or on a single job page, open `+ Track Job` in **`🤖 MCP`** mode and click **🤖 存入待評分佇列**.
2. **Score in Antigravity / Claude:** Ask your AI client to run `score_unscored_jobs` (see prompt cookbook below).
   - MCP reads all unscored `Wishlist` rows (`list_jobs(unscored_only=True)`), fetches full JDs in parallel (`fetch_job_postings_batch`, including 104 competitor `apply_analysis`), scores every role against your rubric, and writes results back via `batch_upsert_jobs` (auto-sorted by Tier & score).

### Path 2B: Batch Score via Extension (`JobStore` Manual Mode)
Best when you want to use ChatGPT / Gemini Web without MCP:
1. Open `https://pda.104.com.tw/work/JobStore?status=notApply` in **`📋 Manual`** mode.
2. Click **⚡ Batch Sync** → select `🆕 僅未在 Sheet` → pick chunk size (`5`, `8` default, or `10`). If paginated, click **📜 載入全部** first.
3. Click **📥 抓取 JD 並切分為 N 組 Prompt** (fetches 104 JDs in the background).
4. For each chunk: **📋 複製 Prompt** → paste into ChatGPT / Gemini Web → copy the JSON array reply → click **📋 貼上剪貼簿並解析** → preview Tier & score → **💾 Upsert** (per chunk or **一次 Upsert 全部**).

### Path 2C: Single-Job Scoring
- **MCP:** Paste any job URL into Antigravity / Claude and run `evaluate_job_url` (fetches JD, scores, saves to Sheet in one turn).
- **Extension `📋 Manual`:** Click `+ Track Job` → expand **🤖 深度分析 (點擊即複製 Prompt)** → paste into ChatGPT / Gemini Web → copy reply → **📋 貼上並解析** → **💾 儲存至 Google Sheet**.
- **Extension `✨ API`:** Click `+ Track Job` → **✨ 用 Gemini API 快速自動分析並預填** → review → **💾 儲存至 Google Sheet**.

### Path 2D: Batch Rescore Existing Sheet Rows (After Updating Rubric / Profile)
1. Open your Google Sheet → menu **Job Tracker → 📤 匯出批次重算 Prompt**.
2. Paste into ChatGPT / Gemini Web and copy the returned JSON array.
3. Run **Job Tracker → 📥 貼回批次重算 JSON** — updates only score columns (`P`–`T`) without touching status, notes, `cvVersion`, `coverLetter`, or interview dates, then auto-sorts.

---

## Stage 3 — Tailor Resume & Cover Letter (Single & Batch via MCP)

> **Prerequisites (one-time setup):**
> - Create `shared/cover_letter_voice.md` from `shared/cover_letter_voice.example.md` with 1–2 real messages you wrote so drafts match your natural tone.
> - Optional but strongly recommended: build `shared/evidence_bank.md` via `interview_resume_evidence` so every bullet and claim is grounded in verified metrics and ownership boundaries.
> - Make sure your MCP client's `job-tracker` entry points to `<repo>/mcp/server.py` and `apps-script/code.gs` is deployed.

### Step 3.0 (Optional, Reusable): Sync Master Resume or Build Your Evidence Bank
- **Sync from LaTeX / Markdown / Plain-Text Resume:** Paste your updated resume and run `sync_resume_to_profile` (calls `get_candidate_docs` → `sync_candidate_profile`). MCP updates `shared/profile.md`, `shared/evidence_bank.md` (`merge` or `replace`), and optionally `shared/cover_letter_voice.md`, then automatically mirrors `shared/{config.json, profile.md, rubric.md}` into `extension/shared/`.
- **Evidence Interview:** Run the `interview_resume_evidence` MCP prompt to capture concrete project facts, baselines, trade-offs, and ownership boundaries. Confirmed answers are appended to `shared/evidence_bank.md` via `save_confirmed_evidence` and reused across all future tailoring sessions.

### Path 3A: Single-Job Deep Tailoring (`tailor_for_job` — Recommended for Tier S / Top Tier A)
1. Give Antigravity / Claude a job URL, 104 job ID, or company/role query.
2. MCP calls `get_tailoring_context(..., refresh_jd=True, include_company_research=True)` — re-fetching the latest **live full JD**, **104 competitor `apply_analysis`**, **104 recruiter activity**, and **company research** (104 company profile + official website business/product/tech pages via `httpx`/Playwright) alongside your Sheet row, `profile.md`, `evidence_bank.md`, and `cover_letter_voice.md`. AI clients with built-in web search can also run `companyResearch.suggestedWebQueries` to verify recent products or engineering stack details.
3. Review the two outputs before anything is saved:
   - **(A) Targeted Resume Patch** (3–5 grounded edits mapped to JD must-haves & competitor gaps).
   - **(B) De-AI Cover Letter** (~180–260 Traditional Chinese chars for 104, or ~110–160 words English; plain text with zero Markdown backticks, zero 4-byte emojis, zero AI clichés, and at most 2 role-relevant achievements).
   - **Recommended `cvVersion`** — Strictly match one of the exact resume names listed under `Resume Tracks Available` in your local `shared/profile.md` so the 104 modal badge matches your dropdown 1-to-1 (never invent ad-hoc labels).
4. Once you approve, MCP calls:
   - `save_tailoring_draft(...)` → writes a local archival pack to `drafts/<YYYYMMDD>_<company>_<role>.md` (gitignored).
   - `record_tailoring_result(...)` → writes **only** `cvVersion` (Col `Y`), `coverLetter` (Col `AH`), optional appended note (Col `V`), and `lastSynced` without touching scores, status, or dates, and returns a clickable `https://www.104.com.tw/job/<id>?apply-form` link for 104 roles.

### Path 3B: Fast Batch Cover-Letter Drafting (`Wishlist` — Uses Sheet Summary Without Live Re-Fetch)
When you have many scored `Wishlist` jobs and want concise short drafts quickly without hammering 104 with dozens of live JD requests:

1. Ask your MCP client to list `Wishlist` jobs with empty `coverLetter` (`list_jobs(status="Wishlist", include_details=True)`).
2. Draft concise cover letters directly from the existing Sheet fields (`jdSummary` Col `U`, `techStack` Col `K`, `mustHaveMatch` Col `L`, `cvAction` Col `O`) — or call `get_tailoring_context(..., refresh_jd=False)` (which skips live web fetches whenever `jdSummary` is already populated).
3. Review all proposed `(Job, Recommended 104 Resume, Cover Letter Draft)` entries in one table and tweak any phrasing.
4. Reply **Approve** → MCP writes back via `record_tailoring_result` (or `batch_upsert_jobs` for large batches) and outputs clickable `?apply-form` links.
5. For your highest-priority **Tier S / top Tier A** targets, upgrade individual rows afterward with **Path 3A (`tailor_for_job` + `refresh_jd=True`)** to pull full live JD details and fresh 104 competitor intelligence.

---

## Stage 4 — Apply (Human-in-the-Loop)

### 104 Apply-Modal HITL Autofill (Built-in Resumes + Tailored Cover Letters)

On 104, `選擇履歷` selects from your pre-created 104 resumes (e.g., `Data Engineer`, `Data Analyst`), and `自我推薦信` only saves 3 static templates (`自訂推薦信1/2/3`). The extension bridges your Sheet directly into the modal:

1. **Open the apply modal** via either path:
   - Click a `?apply-form` (or `?apply=form`) link returned by MCP, **or**
   - Open any `104.com.tw/job/<id>` page and click 104's orange **`應徵`** button.
2. **Check the Resume Reminder Badge:**
   - If `cvVersion` exists in Google Sheets, an amber **`📄 Sheet 指定履歷：<cvVersion>`** badge appears right underneath 104's `選擇履歷` dropdown row so you immediately catch wrong defaults (e.g., switching `Data Analyst` → `Data Engineer`).
3. **Autofill the Cover Letter:**
   - Leave 104's `自我推薦信` dropdown on `系統預設`.
   - Click **`✨ 填入客製自薦信`** in the Job Tracker helper bar right above the textarea.
   - The extension uses a Vue/React-safe setter (`HTMLTextAreaElement.prototype.value` + bubbling `input`/`change` events), so 104's `X/2000` counter updates immediately.
   - If your draft exceeds 2,000 characters, the helper bar warns you **before and upon fill** instead of silently clipping.
   - If you just saved a draft via MCP while the 104 tab was already open, click **`🔄 重讀`** inside the helper bar (no page refresh needed).
   - If no draft exists yet, the bar shows a subtle `尚無 MCP 自薦信草稿` state (plus `+ Track Job` if the listing isn't tracked yet).
4. **Strict HITL Submission:**
   - The extension **never** clicks `確認送出` automatically and **never** touches the `儲存此次修改` / `新增自我推薦信` checkboxes.
   - Review your selected resume and cover letter, then manually click **`確認送出`**.

### Yourator Native Apply Page (`/check_resume`) HITL Autofill & Post-Submit Sync
- On Yourator job pages (`/companies/<slug>/jobs/<id>`), click **`+ Track Job`** right under `收藏職缺` (including closed-job detection).
- On Yourator's native apply page (`/companies/<slug>/jobs/<id>/check_resume`), the extension displays the amber **`📄 Sheet 指定履歷`** badge under `選擇本次投遞之履歷表` and the **`✨ 填入客製自薦信`** helper bar above `自我推薦信`.
- Manually clicking **`確定投遞`** passively snapshots the selected resume, date, and final cover letter and syncs `Applied` to Google Sheets upon confirmation (with a 1-click fallback toast).
- *Note:* External third-party redirect modals (`即將前往其他平台投遞履歷`) are intentionally not auto-tracked; track the job on its Yourator page and update status to `Applied` manually after submitting externally.

### Playwright Dual-Mode Apply via MCP (`apply_to_job` / `apply_to_jobs_batch` / `apply_jobs`)

> **One-time prerequisite:** Close/pause the MCP server once and run `uv run --directory mcp python browser_login.py https://www.104.com.tw https://www.yourator.co` to persist your login session in `mcp/browser_profile/`.

You can choose your preferred mode on every run (or set `JOB_TRACKER_APPLY_DEFAULT_MODE=prefill|auto_submit`):

- **Mode A — `mode="prefill"` (Default, Semi-Auto Visible Review):**
  - Automatically switches Playwright to a **visible Chrome window**, opens the 104 `?apply-form` modal (or Yourator `/check_resume`), selects the exact resume matching Sheet Col `Y` (`cvVersion`), fills Sheet Col `AH` (`coverLetter`), and **stops before clicking Submit**.
  - Review the form (including any company screening questions) and click **`確認送出`** / **`確定投遞`** yourself — a passive background watcher detects confirmation and automatically calls `markApplied` to sync Google Sheets.
- **Mode B — `mode="auto_submit"` (Confirmed Auto-Submit with Safety Valves):**
  - **2-step confirmation gate:** Calling with `confirm_submit=False` (default) NEVER opens a browser — it returns a preview table (`company`, `role`, `cvVersion`, `coverLetter`, char count, blocking issues). Only after you explicitly confirm does the AI re-call with `confirm_submit=True`.
  - **Hard safety valves:** Automatically aborts (`needs_manual_review`) if the resume dropdown does not exactly match `cvVersion`, if the 104 cover letter exceeds 2,000 chars, if extra company screening questions (`應徵問題` / `企業提問`) are detected, or if a login wall / CAPTCHA appears.
  - Batch calls are capped at **5 jobs per call** with **8–15s randomized pacing** between submissions, and sync `Applied` to Google Sheets upon explicit confirmation.
  - *Yourator note:* External third-party ATS redirects (`即將前往其他平台投遞履歷`) are automatically detected and skipped (`external_platform_unsupported`).

### Non-104/Yourator Boards (Greenhouse / Workday / LinkedIn / Google Careers)
- Open the generated Markdown pack in `drafts/<YYYYMMDD>_<company>_<role>.md` for your resume edit checklist and copy-ready cover letter / application answers.
- After submitting, update status to `Applied` via the `+ Track Job` drawer (auto-fills `appliedDate` if blank) or via MCP `save_job` / `batch_update_status`.

---

## Stage 5 — Log Result & Maintain Pipeline

### Automatic Post-Submit `Applied` Sync (104)
- **Passive snapshot on `確認送出` click:** A passive capture-phase listener immediately snapshots the canonical 104 URL (`https://www.104.com.tw/job/{job_id}`), the selected resume label from `選擇履歷` (falling back to the existing Sheet `cvVersion` only if unreadable), today's local-timezone `appliedDate` (`YYYY-MM-DD`), and the current `自我推薦信` textarea text (preserving last-second manual edits).
- **10-second submission confirmation & deduplication:** After `確認送出`, the extension watches the DOM for up to 10 seconds and triggers sync only when the apply modal closes/unmounts without a visible validation/error toast **and** either a 104 success confirmation dialog/banner (`應徵成功` / `已完成應徵` / `投遞完成`) appears or the primary `應徵` button updates to `已應徵` / disabled state. Duplicate writes are suppressed per job URL within the session.
- **Targeted Sheet update (`action: "markApplied"`):** `background.js` sends a single `MARK_JOB_APPLIED` → `action: "markApplied"` request to Apps Script, which matches the row by normalized URL or company+role and updates **only** `Status` (`C` → `Applied`), `CV version` (`Y`, if passed), `Applied date` (`Z`, if blank or explicitly passed), `Cover Letter` (`AH`, if passed), and `Last synced` (`AG`), then runs auto-sort — preserving scores (`P`–`T`), `jdSummary` (`U`), `notes` (`V`), and later interview dates (`AA`–`AE`).
- **Instant confirmation:** On success, the on-page badge updates immediately to **`✓ 已同步 Applied (<cvVersion>)`** (before settling to `✓ Tier ... · Applied`), any open drawer refreshes, and a toast confirms the synced row.
- **10-second fallback safety net:** If 10 seconds pass and DOM detection is inconclusive (e.g., 104 changed a class name), a non-blocking toast appears with a 1-click **`✓ 標記已投遞 (Applied)`** button preloaded with the captured snapshot (`cvVersion`, `appliedDate`, `coverLetter`).
- **Untracked job (`notFound: true` / `createIfMissing`):** If you apply directly on 104 or Yourator without clicking `+ Track Job` first, the extension automatically creates a new unscored `Applied` row in Google Sheets with the scraped job info (`company`, `role`, `link`, `source`, `region`, `visa`, `location`, `workMode`, `comp`, `jdSummary`), `appliedDate`, `cvVersion`, and `coverLetter` (ready for MCP scoring later), and shows a toast with a **`✏️ 檢視 / 編輯`** shortcut. When running an older Apps Script deployment without `createIfMissing`, it falls back transparently to `SAVE_JOB`.
- **Safe DevTools verification:** On any 104 job page, switch DevTools Console to the **`Job Tracker Sync`** context and call `window.__jobTrackerSnapshot104Modal()` or `window.__jobTrackerTestAppliedSync({ link, cvVersion, dryRun: true })` to verify snapshot/Sheet sync on a test row without submitting on 104.

### Sync Agent-Discovered Wishlist Jobs Back to 104 JobStore (`save_104_jobs_to_jobstore`)
- Jobs discovered by MCP `find_jobs` live in Google Sheets but aren't automatically bookmarked in your 104 account's **儲存工作 → 未應徵** (`JobStore?status=notApply`).
- Call `save_104_jobs_to_jobstore()` (default: `tiers=["Tier S", "Tier A", "Tier B"]`, `limit=10`, max 20) to pre-check JobStore, skip already-saved roles, click `☆ 儲存` on unsaved 104 roles with 3–6s pacing, and report any `closed` or `already_applied` roles found along the way. Pass `dry_run=True` to preview first, or `tiers=["ALL"]` to include Tier C / unscored rows.

### Periodic Batch Hygiene (`JobStore` & Closed Detection)
- **Sync past 104 applications:** Open `https://pda.104.com.tw/work/JobStore?status=apply` → click **✅ Sync Applied** to batch-update `Wishlist` rows you already applied to.
- **Sync closed 104 listings:**
  - Batch: Open `https://pda.104.com.tw/work/JobStore?status=off` → click **🧹 Sync Closed**.
  - Single page: Visiting any closed tracked 104 job page shows a red **🚫 職缺已關閉 — 一鍵標記 Closed** button.
- **Auto-sorting:** Every write automatically sorts active rows by `Tier (S → A → B → C)` and `Total Score` descending, sinking `Declined` / `Closed` / `Rejected` / `Ghosted` rows to the bottom.

---

## Copy-Paste MCP Prompt Cookbook

Use these directly in Antigravity, Claude Desktop, Claude Code, or Cursor with the `job-tracker` MCP server enabled:

### 0. Sync Master Resume (LaTeX / Markdown / Plain Text) to Single Source of Truth
```text
請用 job-tracker MCP 的 sync_resume_to_profile 流程，依照下面這份最新履歷同步更新我的 shared/profile.md、shared/evidence_bank.md（保留我的目標薪資與通勤條件，必要時同步更新 cover_letter_voice.md 的數據），並自動鏡像同步到 extension/shared/：

<貼上完整 LaTeX / Markdown / 純文字履歷>
```

### 1. Discover & Score New Jobs (End-to-End)
```text
請用 job-tracker MCP 執行 discover_and_score_jobs（或先呼叫 get_search_config 看我的 preset），抓取最新且尚未在 Sheet 中的職缺，依 rubric 評分後批次寫回 Google Sheet，最後列出 Tier S 與 Tier A 摘要。
```

### 2. Batch Score Unscored Queue (From Extension `🤖 MCP` Mode)
```text
請用 job-tracker MCP 幫我評分 Google Sheet 中所有尚未評分 (unscored) 的 Wishlist 職缺：呼叫 list_jobs(unscored_only=True) 與 fetch_job_postings_batch 抓取完整 JD，依我的 profile 與 rubric 評分並用 batch_upsert_jobs 批次寫回，最後整理 Tier S / A 清單。
```

### 3. Evaluate a Single Job URL (With Employee-Perspective Health Check)
```text
請用 job-tracker MCP 評估並更新這個職缺（含員工視角公司體檢，寫入 AJ 欄並同步同公司職缺）：<貼上職缺 URL>
```

### 3.5. Employee-Perspective Company Health Check (`company_health_check` — Tier S / A or Pre-Interview Due Diligence)
```text
請用 job-tracker MCP 的 company_health_check 流程，幫我針對 <公司名稱 / 職缺 URL，或留空針對 Sheet 中尚未體檢的 Tier S / A 職缺> 做「員工視角公司體檢」：
1. 呼叫 research_company(..., include_health_check=True) 取得 104 公司簡介、福利表與 4 大面向查核查詢；
2. 搭配內建 Web Search 查核：(a) 近 3 年勞動部違法紀錄與勞資爭議新聞、(b) 面試趣/GoodJob/PTT/Glassdoor 綜合評價與平均在職年資（流動率訊號）、(c) 實際工時/加班與實報薪資 vs 104 福利表落差、(d) 上市櫃/興櫃/母公司與營收 EPS 財報體質（誠實註明樣本數與離職者視角偏差）；
3. 產出完整繁體中文體檢報告，並整理為五段式精簡摘要呼叫 record_company_health_check 寫入 Google Sheet AJ 欄（自動同步同公司所有職缺；若與原本僅憑 JD 預估的 scoreCult / qolMod 有明顯落差則一併校準）。
```

### 4. Build Confirmed Evidence Bank (One-Time / Periodic Interview)
```text
請用 job-tracker MCP 的 interview_resume_evidence 流程訪談我，聚焦在「資料管線優化 / AI 系統架構與量化指標」，每次問 2–3 個具體問題，等我確認事實與數據後再用 save_confirmed_evidence 存入 shared/evidence_bank.md。
```

### 5. Single-Job Deep Tailoring (Tier S / Top Tier A — Live Full JD + 104 Competitor Analysis + Official Website & Google Research)
```text
請用 job-tracker MCP 幫我針對這個主力職缺執行 tailor_for_job：
1. 呼叫 get_tailoring_context(..., refresh_jd=True, include_company_research=True) 一次抓取最新完整網站 JD、104 apply_analysis 競爭者分析、104 公司簡介與官網業務／產品內容；
2. 同時搭配內建網頁 / Google 搜尋查詢該公司的核心產品、商業模式、技術架構或近期動態，補齊官網不足之處；
3. 依據上述調研結果與我的 profile / evidence_bank / cover_letter_voice，產出客製化履歷調整與 180–260 字去 AI 味自薦信（自然切入 1 個具體產品或業務痛點，絕不寫罐頭讚美；先讓我審核，確認後再寫入 drafts 與 Sheet）：<貼上 104 URL / 職缺 ID / 公司名稱>
```

### 6. Fast Batch Cover-Letter & 104 Resume Selection (`Wishlist` — Uses Sheet Summary)
```text
請用 job-tracker MCP 呼叫 list_jobs(status="Wishlist", include_details=True)，篩選出 Tier S 或 Tier A、且 coverLetter 為空的 104 職缺（先取前 5 筆）。
直接依據 Sheet 既有欄位（U 欄 jdSummary、K 欄 techStack、L 欄 mustHaveMatch、O 欄 cvAction，或 get_tailoring_context(..., refresh_jd=False)，不需逐筆重抓網站 JD），搭配 profile.md、evidence_bank.md、cover_letter_voice.md，幫我一次產出：
1. 每筆建議選擇的 104 內建履歷名稱作為 cv_version（必須嚴格對照 profile.md 的 Resume Tracks Available 精確名稱，不可自行捏造）
2. 每筆 180–260 字去 AI 味繁體中文自薦信草稿（純文字、無反引號、無 emoji、無制式套話、每封只挑 2 個最對齊 JD 的實績）

先整理成表格讓我一次審核與微調；等我確認後，再逐一呼叫 save_tailoring_draft 與 record_tailoring_result 寫回 Sheet，最後列出所有可直接點擊的 ?apply-form 連結。
```

### 7. Apply via Playwright (Choose Mode A `prefill` or Mode B `auto_submit`)
```text
請用 job-tracker MCP 的 apply_jobs 幫我投遞這幾個已客製化自薦信的 104 / Yourator 職缺：
- 若我要自己最後把關再按送出：使用 mode="prefill"（開啟可見 Chrome 自動選履歷＋填自薦信，停在確認送出前）
- 若我要確認清單後自動送出：先用 mode="auto_submit", confirm_submit=False 列出預覽表給我核對，等我明確說「確認送出」後再執行 confirm_submit=True
```

### 8. Batch Status Update via MCP
```text
請用 job-tracker MCP 的 batch_update_status，將以下職缺狀態更新為 Declined / Rejected / Closed：<列出公司與職稱或連結>
```
