# 104 & Multi-Region Job Application Tracker (2026–2027)

A unified job application funnel and bidirectional Chrome Extension (Manifest V3) designed for tracking and scoring roles across **Taiwan (104)**, **the US**, and **Europe**, backed by **Google Sheets**, **Google Apps Script**, and **Gemini AI**.

---

## 1. System Architecture

```text
┌───────────────────────────┐      chrome.runtime       ┌──────────────────────────┐
│  Job Page (104/Google)    │ ────────────────────────▶ │  Extension Service Worker│
│  content.js + Side Drawer │ ◀──────────────────────── │  background.js           │
└───────────────────────────┘                           └───────┬──────────┬───────┘
                                                                │          │
                                  Gemini API (JSON Schema)      │          │ HTTPS GET / POST
                              Auto-scores JD, extracts      ▼          ▼
                              tech stack & Gap Analysis ┌──────────┐  ┌────────────────────┐
                                                        │  Gemini  │  │ Google Apps Script │
                                                        │ 3.5 Flash│  │ Code.gs (Web App)  │
                                                        └──────────┘  └─────────┬──────────┘
                                                                                │
                                                                                ▼
                                                                      ┌────────────────────┐
                                                                      │   Google Sheets    │
                                                                      │ (Single Source of  │
                                                                      │       Truth)       │
                                                                      └────────────────────┘
```

### Core Design Principles

1. **Single Master Funnel (`Applications` Tab):** All statuses (`Wishlist`, `Applied`, `OA/Take-home`, `1st Round`–`Final Round`, `Offer`, `Rejected`, `Ghosted`) and all regions (`TW`, `US`, `EU`, `Remote-Global`) live in one table—no copying rows between "Pending" and "Applied" tabs.
2. **Bidirectional Read/Write Sync:** On page load, `content.js` queries your Google Sheet by normalized URL (`doGet`). If a row already exists, your **manual Sheet edits take priority** (e.g., recruiter-confirmed salary overrides raw 104 salary listings, while showing a subtle diff note).
3. **Formula-Safe Upserts:** `Code.gs` only writes to data columns, preserving auto-calculating formulas in `Tier` (`A`) and `總分` (`B`).
4. **Automated Gap Analysis:** Gemini evaluates the JD against your profile to generate Must-Have (🟢/🟡), Nice-to-Have, and Red Flag (🔴) matches. `Code.gs` automatically aggregates these into a dedicated **"Skill Gap 統計"** sheet to identify high-frequency missing skills.

---

## 2. Unified Scoring Rubric & Tier Thresholds

Every job is evaluated on **four region-agnostic dimensions (`1–5` points each)** plus a **Quality-of-Life Modifier (`-2` to `+2`)**, yielding a maximum of **22 points**.

### Four Scoring Dimensions (`1–5` Scale)

| Dimension                                  | Column | 5 Points (Top Tier)                                                                                                      | 3 Points (Solid / Baseline)                                                                        | 1 Point (Friction / Red Flag)                                                     |
| :----------------------------------------- | :----- | :----------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------- |
| **1. Purchasing Power (`購買力`)**         | `L`    | **TW:** NT$1.8M–2.5M+<br>**US:** $220K–$350K+ TC<br>**EU:** €105K–€130K+                                                 | **TW:** NT$1.2M–1.45M (Personal floor / 104 P75+)<br>**US:** $155K–$200K TC<br>**EU:** €75K–€95K   | **TW:** < NT$950K<br>**US/EU:** Below market for COL                              |
| **2. Tech & Scope (`技術與發展`)**         | `M`    | Modern cloud/data/AI stack, architecture ownership                                                                       | Production pipelines/analytics (~70% match)                                                        | Legacy maintenance, pure reporting, heavy tech debt                               |
| **3. Logistics & Friction (`通勤與簽證`)** | `N`    | **TW:** ≤ 20 min scooter ride (from Songshan, Taipei) or Hybrid/Remote<br>**US/EU:** Confirmed visa sponsor + relocation | **TW:** 20–35 min scooter ride or easy MRT<br>**US/EU:** Willing to sponsor, lottery/timeline risk | **TW:** > 35 min onsite ride<br>**US/EU:** No sponsorship / unclear authorization |
| **4. Culture & Benefits (`文化與福利`)**   | `O`    | **TW:** 優於勞基法 (14+ days Day-1 PTO) + modern office<br>**US/EU:** 25+ PTO + strong eng culture                       | **TW:** Standard 勞基法 (3d @ 6m, 7d @ 1y), average office<br>**US/EU:** Standard WLB & benefits   | Strict clock-in (`打卡`), old facilities, bad hardware, or burnout culture        |

### Taiwan Compensation Calibration (104 Survey Baseline)

- **5 pts:** `NT$1.8M – 2.5M+` (Top foreign tech in Taipei, IC design, or US/EU remote)
- **4 pts:** `NT$1.45M – 1.8M` (Tier-1 local tech, fintech, strong foreign mid/senior)
- **3 pts:** `NT$1.2M – 1.45M` (Personal floor & top quartile P75+ on 104)
- **2 pts:** `NT$950K – 1.2M` (General Taiwanese software median)
- **1 pt:** `< NT$950K` (Below target)

### Quality-of-Life Modifier (`QoL加減分`, Column `P`, `-2` to `+2`)

- **`+1` Leave Bonus:** Better than statutory 勞基法 (`優於勞基法`, ≥ 12–15 days Day-1 annual leave or paid sick leave).
- **`+1` WFH / Hardware Bonus:** Flexible hybrid policy or modern office + top-tier dev machine.
- **`-1` Commute Penalty:** > 20-minute scooter commute without WFH flexibility.
- **`-1` Facility / Rigidity Penalty:** Run-down office facilities, cramped workspace, or strict punch-in rules.

### Tier Thresholds & Action Rules

- **Tier S (`18–22 pts`):** Drop everything, find a referral, and tailor resume bullets deeply.
- **Tier A (`14–17 pts`):** Strong target; apply with tailored variant and follow up in 7 days.
- **Tier B (`10–13 pts`):** Opportunistic / warm-up; cap prep time at 15 minutes. _(Hard veto: cap any overseas role at Tier B until visa sponsorship is confirmed in writing.)_
- **Tier C (`< 10 pts`):** Skip or 1-click apply only for practice.

---

## 3. Project Structure

```text
job-tracker-sync/                  # Load this folder into chrome://extensions
├── manifest.json                  # Manifest V3 config & host permissions
├── background.js                  # Service worker: Apps Script fetch + Gemini API
├── content.js                     # Scrapes 104 DOM, injects button & side drawer
├── popup.html                     # Toolbar popup with direct link to Google Sheet
├── config.js                      # (Create from config.example.js) API keys & URLs
└── profile.js                     # (Create from profile.example.js) Candidate profile for Gemini

apps-script/                       # Paste into Google Sheet -> Extensions -> Apps Script
└── Code.gs                        # Web App (doGet lookup + doPost row upsert)
```

---

## 4. Setup Instructions

### Step 1: Google Apps Script Backend (`Code.gs`)

1. Open your Google Sheet (**Job Application Tracker (2026–2027)**).
2. Navigate to **Extensions → Apps Script** and name the project `Job Tracker Sync API`.
3. Paste `Code.gs` and generate a random 24–32 character `SECRET_TOKEN` (e.g., `openssl rand -hex 24`).
4. Click **Deploy → New deployment**:
   - **Type:** Web app
   - **Description:** `v1.0 - Bidirectional read/write webhook for Chrome extension`
   - **Execute as:** `Me`
   - **Who has access:** `Anyone`
5. Authorize the script when prompted (click **Advanced → Go to ... (unsafe) → Allow**) and copy the generated **`/exec` Web App URL**.

### Step 2: Gemini API Key

1. Go to [Google AI Studio](https://aistudio.google.com/) and create an API key under **Default Gemini Project** (Free Tier ready out of the box).
2. Put the key in `config.js` as `GEMINI_API_KEY`.
3. `background.js` uses `gemini-3.5-flash` with `responseSchema` structured JSON output so JD scoring uses minimal tokens (~1,500–2,500 input tokens per click).
4. Keep `config.js` and `profile.js` local; they are excluded by `.gitignore` and must not be committed.

#### Available Gemini Models

The available model list is returned by the Gemini API for the configured project and can change without notice. Confirm whether a model actually accepts `generateContent` requests before changing `background.js`.

**Primary model**

- `gemini-3.5-flash` — used by this project; fast and suitable for structured JD analysis, but may return transient `503` high-demand responses.

**Other models available to the current key**

- `gemini-2.5-flash`
- `gemini-2.5-pro`
- `gemini-2.5-flash-lite`
- `gemini-3.1-flash-lite`
- `gemini-3.1-flash-lite-preview`
- `gemini-3.1-pro-preview`
- `gemini-3.5-flash-lite`
- `gemini-3.6-flash`
- `gemini-3.7-flash`
- `gemini-3.8-flash`
- `gemini-flash-latest`
- `gemini-flash-lite-latest`
- `gemini-pro-latest`

The model catalog may also include preview, TTS, image, robotics, and computer-use variants. Most of these are not suitable replacements for this text-only JSON scoring workflow.

### Step 3: Load the Chrome Extension

1. Copy `config.example.js` to `config.js` and fill in your three constants:
   - `APPS_SCRIPT_URL` (must end in `/exec`)
   - `SECRET_TOKEN` (must match `Code.gs`)
   - `GEMINI_API_KEY`
2. Copy `profile.example.js` to `profile.js` and customize your `CANDIDATE_PROFILE` (experience, stack, target salary, commute preferences) so Gemini can accurately score JDs against your personal baseline.
3. Open Chrome and go to `chrome://extensions`.
4. Enable **Developer mode** (top right) and click **Load unpacked** (`載入未封裝項目`).
5. Select your `job-tracker-sync/` folder.

---

## 5. Usage & Troubleshooting

### Daily Workflow on 104

1. Open any `104.com.tw/job/*` listing.
2. The extension automatically checks your Google Sheet in the background:
   - **New job:** Displays **`+ Score & Save`**. Click to open the side drawer, click **✨ 用 Gemini 自動分析 JD 並預填分數** (auto-fills scores, tech stack, and **Gap Analysis**), review/adjust, and click **💾 儲存至 Google Sheet**.
   - **Existing job:** Displays **`✓ Tier A (16分)`** and loads your saved Sheet data so manual edits are preserved.

### Common Troubleshooting

- **`AI 分析失敗: This model is currently experiencing high demand` / HTTP `503`:** Google temporarily lacks model capacity. The extension retries HTTP `503` and `429` responses three times, then returns an error. Retry later if the problem persists.
- **`AI 分析失敗: Gemini API key is invalid or expired`:** Create or re-enable a valid Gemini API key, update `GEMINI_API_KEY` in `config.js`, reload the extension, and refresh the job page. Revoke exposed keys and never commit or share them.
- **`AI 分析失敗: Quota exceeded for metric` (Free Tier):** You've hit the Free Tier's 20 requests/day limit. Options:
  - **Wait**: Quota resets daily at UTC midnight.
  - **Upgrade**: Switch to a **paid billing plan** in [Google AI Studio](https://aistudio.google.com) → Settings → Billing, then continue using the same API key.
  - **New key**: Create a new Google Cloud project with Generative Language API enabled, then update `GEMINI_API_KEY` in `config.js` and reload the extension.
- **Model is listed but returns `404`:** Listing a model does not guarantee that this API project, region, or key can invoke it. Use `gemini-3.5-flash` unless the model access is verified with a direct `generateContent` test.
- **`Gemini request timed out after 60 seconds`:** This is a per-attempt timeout in the background worker. The extension retries up to 3 times on timeout / transient failures, so one analysis can take up to ~3 minutes before failing.
- **`AI 分析失敗: Extension response timed out (SCORE_JD)`:** The content-script wait window is 210 seconds. If this still appears, reload the extension in `chrome://extensions`, press `F5` on the job page, then retry.
- **Button stuck on `儲存中...` or `Extension context invalidated`:** Whenever you click Reload (`↻`) in `chrome://extensions`, you must press **`F5`** on any already-open 104 tabs before clicking buttons inside the drawer.
- **`Apps Script returned non-JSON`:** Ensure your Apps Script deployment has **Who has access: Anyone** and that you selected **New version** when re-deploying after any edit to `Code.gs`.
- **`Service Worker (無法使用)` in `chrome://extensions`:** Normal Manifest V3 idle state; it wakes up automatically whenever a 104 page loads or you click a drawer action.
