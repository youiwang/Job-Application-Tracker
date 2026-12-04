# 104 & Google Careers Job Tracker

A Manifest V3 Chrome extension for tracking job applications in Google Sheets. It adds a side-drawer workflow to 104 and Google Careers job pages, supports Gemini or pasted AI analysis, and reads/writes records through a Google Apps Script web app.

## Features

- Tracks 104 and Google Careers listings in one Google Sheet.
- Looks up an existing application by normalized job URL or company plus role.
- Reopens saved Sheet values before editing, including compensation, status, work mode, scores, and notes.
- Analyzes a JD with Gemini structured JSON or a copied prompt for ChatGPT/Gemini Web.
- Saves results through `doPost` while preserving the formula columns in the Sheet.
- Supports a 400-pixel side drawer plus manual JSON parsing.
- Includes a `Skill Gap 統計` setup helper for common technology keywords.

## Repository Layout

```text
.
├── manifest.json         # Chrome Manifest V3 configuration and host permissions
├── background.js         # Sheet requests, Gemini API calls, and prompt generation
├── content.js            # 104/Google Careers scraping, drawer UI, and sync logic
├── popup.html            # Extension popup with a link to the configured Google Sheet
├── config.example.js     # Template for the Apps Script URL and API secret
├── config.js             # Local configuration (ignored by Git)
├── profile.example.js    # Template for the candidate profile sent to Gemini
├── profile.js            # Local candidate profile (ignored by Git)
├── code.gs               # Google Apps Script Sheet API and formula setup helpers
└── .gitignore            # Excludes local secrets and OS files
```

## Supported Job Pages

- `https://www.104.com.tw/job/*`
- `https://104.com.tw/job/*`
- `https://pda.104.com.tw/work/JobStore*` (Batch Score/Upsert on `status=notApply`, Status Sync on `status=apply` & `status=off`)
- `https://www.google.com/about/careers/applications/jobs/results/*`
- `https://trendmicro.wd3.myworkdayjobs.com/*`
- `https://job-boards.greenhouse.io/appier*`
- `https://boards.greenhouse.io/appier*`

The content script waits for a page heading, injects `+ Track Job`, and replaces it with a saved-score badge after a successful lookup. On 104's Saved Jobs (`JobStore`) page, it injects row badges and a floating batch sync button.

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
|      I | Visa / relocation            |                                                                                                                   |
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
|      X | Source                       | 104, Google Careers, Trend Micro Careers, or Appier Careers                                                       |
|      Y | CV version                   |                                                                                                                   |
|      Z | Applied date                 |                                                                                                                   |
|     AA | OA / test date               |                                                                                                                   |
|     AB | First-round date             |                                                                                                                   |
|     AC | Second-round date            |                                                                                                                   |
|     AD | Later-round date             |                                                                                                                   |
|     AE | Next follow-up date          |                                                                                                                   |
|     AF | Outcome reason               |                                                                                                                   |
|     AG | Last synced                  |                                                                                                                   |

The backend starts inserting/updating from row 4 and searches for the first empty company cell in `E4:E102`.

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

### Gemini rubric

The Gemini prompt asks for these compensation calibration bands for a mid-to-senior Data/AI Engineer:

| Score | Compensation                                | Tech / scope                                                              | Commute / visa                             |
| ----: | ------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------ |
|     5 | NT$1.6M+ or equivalent local/easy visa      | Modern data/AI/RAG/cloud/Airflow/API ownership                            | Within 20-minute scooter ride or easy visa |
|     4 | NT$1.35M–1.6M                               | Strong production data/AI scope                                           | Moderate commute or manageable visa        |
|     3 | NT$1.1M–1.35M                               | Standard production ETL/BI                                                | 20–35-minute commute or visa uncertainty   |
|     2 | NT$900K–1.1M or legacy/ops-heavy role       | Narrow or specialized data scope                                          | Poor logistics or material visa risk       |
|     1 | Below NT$900K or wrong/career-breaking role | Wrong track, pure maintenance, support, or disguised non-engineering work | Hard visa or over 35-minute commute        |

Culture is scored separately on engineering quality and team health, while PTO, hybrid/remote flexibility, office hardware, and punch-in expectations are represented by the QoL modifier.

## Setup

### 1. Configure Google Apps Script

1. Open the target Google Sheet.
2. Open **Extensions → Apps Script** and create a project.
3. Paste the contents of `code.gs` into the editor.
4. In **Project Settings → Script Properties**, add:

   | Property       | Value                |
   | -------------- | -------------------- |
   | `SECRET_TOKEN` | A long random secret |

5. Deploy with **Deploy → New deployment**:
   - Type: **Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
6. Copy the `/exec` deployment URL.

After deploying, run `updateScoringFormulas()` once from the Apps Script editor. Approve the requested Sheet permissions if prompted. Optionally run `setupSkillGapSchema()` once to create the `Skill Gap 統計` sheet and initialize common technology keywords.

### 2. Create Local Configuration

Copy the templates:

```powershell
Copy-Item config.example.js config.js
Copy-Item profile.example.js profile.js
```

Update `config.js`:

```javascript
const CONFIG = {
  APPS_SCRIPT_URL: "https://script.google.com/macros/s/YOUR_SCRIPT_ID/exec",
  SECRET_TOKEN: "YOUR_SCRIPT_PROPERTY_SECRET",
  GEMINI_API_KEY: "YOUR_GEMINI_API_KEY",
};
```

`SECRET_TOKEN` must exactly match the Apps Script `SECRET_TOKEN` Script Property.

Update `profile.js` with a real candidate profile. The profile is included in Gemini prompts and should describe experience, core technologies, target roles, salary floor, and commute or location preferences.

Both `config.js` and `profile.js` are ignored by Git.

### 3. Load the Extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked**.
4. Select this repository folder.
5. Reload open job tabs after reinstalling or reloading the extension.

## Daily Use

### Fast Batch Workflow (104 Saved Jobs — Recommended)

1. While browsing 104, simply star interesting jobs with 104's native `☆ 儲存`.
2. Open `https://pda.104.com.tw/work/JobStore?status=notApply` (or click **⚡ 前往 104 儲存工作** in the extension popup).
3. Click **⚡ Batch Sync** in the bottom-right corner.
4. Choose **🆕 僅未在 Sheet** (default) or **📋 全部未應徵**, and pick a chunk size (`5`, `8` default, or `10`). If 104 paginates your list, click **📜 載入全部** first.
5. Click **📥 抓取 JD 並切分為 N 組 Prompt** to fetch full JDs in the background.
6. For each chunk: **📋 複製 Prompt** → paste into ChatGPT / Gemini Web → copy the JSON array reply → click **📋 貼上剪貼簿並解析** → preview Tiers/scores → click **💾 Upsert** (per chunk or all at once).
7. Periodically open `JobStore?status=off` (click **🧹 Sync Closed**) or `JobStore?status=apply` (click **✅ Sync Applied**) to batch-update matching Sheet rows to `Closed` or `Applied`.

> Note: Run **Job Tracker → 🏷️ 更新狀態下拉選單 (加入 Closed)** once in Google Sheets if your Status column has strict dropdown validation, and redeploy `code.gs` as a **New version** after updating it.

### Single-Job Workflow (104 / Google Careers / TrendAI / Appier)

1. Open a supported job page.
2. Click `+ Track Job`.
3. Review or edit the drawer fields.
4. Choose either:
   - **Gemini API:** send the JD directly to Gemini and prefill the form.
   - **Manual analysis:** open the deep-analysis panel (copies prompt automatically), paste the AI response (or click **📋 貼上並解析**), then verify the prefilled form.
5. Click **儲存至 Google Sheet**.

Existing records show a green badge containing their tier and total score. Opening the drawer reloads the record so recent manual Sheet edits are reflected.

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

## Batch Rescoring

If you update your scoring rubric and want to recalculate scores for all previously saved jobs, you can use the built-in batch update feature in Google Sheets:

1. Open your `Applications` Google Sheet.
2. Click **Job Tracker → 📤 匯出批次重算 Prompt** from the custom menu.
3. Copy the generated prompt and paste it into ChatGPT or Gemini Web.
4. Copy the JSON array response from the AI.
5. Click **Job Tracker → 📥 貼回批次重算 JSON** and paste the JSON to batch update the score columns (P–T) for all jobs.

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
- **`Apps Script returned non-JSON`:** Ensure your Apps Script deployment has **Who has access: Anyone** and that you selected **New version** when re-deploying after any edit to `Code.gs`.

### Gemini key or model errors

- **`AI 分析失敗: Gemini API key is invalid or expired`:** Create or re-enable a valid Gemini API key, update `GEMINI_API_KEY` in `config.js`, reload the extension, and refresh the job page. Revoke exposed keys and never commit or share them.
- **`AI 分析失敗: Quota exceeded for metric` (Free Tier):** You've hit the Free Tier's 20 requests/day limit. Options:
  - **Wait**: Quota resets daily at UTC midnight.
  - **Upgrade**: Switch to a **paid billing plan** in [Google AI Studio](https://aistudio.google.com) → Settings → Billing, then continue using the same API key.
  - **New key**: Create a new Google Cloud project with Generative Language API enabled, then update `GEMINI_API_KEY` in `config.js` and reload the extension.
- **`AI 分析失敗: This model is currently experiencing high demand` / HTTP `503`:** Google temporarily lacks model capacity. The extension retries HTTP `503` and `429` responses three times, then returns an error. Retry later if the problem persists.
- **Model is listed but returns `404`:** Listing a model does not guarantee that this API project, region, or key can invoke it. Use `gemini-3.5-flash` unless the model access is verified with a direct `generateContent` test.
- **`Gemini request timed out after 60 seconds`:** This is a per-attempt timeout in the background worker. The extension retries up to 3 times on timeout / transient failures, so one analysis can take up to ~3 minutes before failing.
- **`AI 分析失敗: Extension response timed out (SCORE_JD)`:** The content-script wait window is 210 seconds. If this still appears, reload the extension in `chrome://extensions`, press `F5` on the job page, then retry.

### Extension context invalidated

- **Button stuck on `儲存中...` or `Extension context invalidated`:** Whenever you click Reload (`↻`) in `chrome://extensions`, you must press **`F5`** on any already-open 104 tabs before clicking buttons inside the drawer.
- **`Service Worker (無法使用)` in `chrome://extensions`:** Normal Manifest V3 idle state; it wakes up automatically whenever a 104 page loads or you click a drawer action.

### Saved button but sheet not updating

Confirm the Apps Script deployment URL ends in `/exec`, the secret matches, and `Applications` exists. The backend ignores formula columns A and B and only updates fields supplied by the request.
