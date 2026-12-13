# Troubleshooting & Environment Reference

Common issues across Apps Script, Gemini API, the Chrome Extension, and the Python MCP / Playwright server.

---

## 1. MCP Server, Playwright, 104 `403`, and Workday `429`

### Code edits under `mcp/` not taking effect
Because `job-tracker` runs as a persistent `stdio` background process, **reload or restart the `job-tracker` MCP connection** in your client (Antigravity, Claude, Cursor) after changing any Python file under `mcp/`.

### 104 returning `HTTP 403` or Playwright domain cooldown
- **Automatic hybrid fallback:** `mcp/http_104.py` tries fast `httpx` first (serialized with `MAX_CONCURRENT_104_REQUESTS = 1` + jitter). If `403` persists, it automatically falls back to the lifespan-managed **Playwright Persistent Context** (`mcp/browser_manager.py`), executing same-origin `fetch()` inside real Chrome's TLS/HTTP2 stack (or intercepting XHR JSON).
- **Anti-bot safety & cooldown:** If any site returns HTTP `429` or an active Cloudflare Turnstile / CAPTCHA / authwall challenge, Playwright stops immediately (never attempts to solve or bypass CAPTCHAs) and places that domain in a **15-minute cooldown**.
- **Inspect or reset cooldown:** Call `get_browser_status` in MCP to see active cooldown timers. To warm up or log in manually, close/pause the MCP server, run:
  ```powershell
  uv run --directory mcp python browser_login.py https://www.104.com.tw
  ```
  Then reload the MCP server and call `clear_browser_cooldown(domain="104.com.tw")`.

### Workday returning `HTTP 429 Too Many Requests`
This is a rate limit, not a login issue. `search_workday()` deduplicates keywords, paces consecutive requests, retries `429`/`5xx` using `Retry-After` or exponential backoff, and preserves partial results if a later keyword hits `429`. If it still fails across retries, wait a moment or query fewer keywords/pages at once.

### Playwright Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `JOB_TRACKER_PLAYWRIGHT_ENABLED` | `true` | Set to `false` / `0` to disable Playwright entirely (e.g., headless CI) |
| `JOB_TRACKER_PLAYWRIGHT_HEADLESS` | `true` | Set to `false` to watch the persistent Chrome window live |
| `JOB_TRACKER_PLAYWRIGHT_CHANNEL` | `chrome` | Set to `""` (empty) to force Playwright's bundled Chromium instead of system Chrome |
| `JOB_TRACKER_BROWSER_PROFILE_DIR` | `mcp/browser_profile` | Custom absolute path for persistent cookies/session storage |
| `JOB_TRACKER_COOLDOWN_SECONDS` | `900` | Domain cooldown duration (seconds) after an anti-bot block or HTTP `429` |
| `JOB_TRACKER_BROWSER_NAV_DELAY_MIN` / `_MAX` | `2.5` / `5.5` | Randomized per-domain navigation delay window (seconds) |
| `JOB_TRACKER_APPLY_DEFAULT_MODE` | `prefill` | Default Playwright apply mode (`prefill` for Mode A visible review, or `auto_submit` for Mode B preview-then-submit) |

---

## 2. Chrome Extension Issues

### Button stuck on `儲存中...` or `Extension context invalidated`
Whenever you click **Reload (`↻`)** in `chrome://extensions`, you must press **`F5`** on any already-open job tabs (104, LinkedIn, Greenhouse, etc.) before clicking buttons inside the drawer or apply modal.

### `+ Track Job` not appearing on LinkedIn
- Ensure you reloaded the extension after updating `extension/manifest.json` (`matches` now covers `https://www.linkedin.com/*` so SPA navigation from the feed to `/jobs/search-results/?currentJobId=...` injects automatically).
- On LinkedIn's split-pane view, `+ Track Job` appears next to the **Apply / Save** (`應徵` / `已儲存`) buttons in the right-hand detail pane (or floating above the bottom-right `訊息` bar as fallback). Press **`F5`** once after reloading the extension.

### `Service Worker (無法使用)` in `chrome://extensions`
Normal Manifest V3 idle state — the service worker wakes up automatically whenever a supported job page loads or you click an extension action.

---

## 3. Google Apps Script & Sheet Sync

### Invalid JSON / `Apps Script 錯誤 (Status ...)`
- Confirm the Web App deployment uses **Who has access: Anyone** and **Execute as: Me**.
- Confirm `SECRET_TOKEN` in `shared/config.json` exactly matches Apps Script **Script Properties → `SECRET_TOKEN`**.
- Redeploy as a **New version** after editing `apps-script/code.gs` (simply saving the file does not update the live `/exec` deployment).

### Saved button works, but Sheet does not update
Confirm the deployment URL ends in `/exec`, the tab is named `Applications`, and you ran `updateScoringFormulas()` once. The backend ignores formula columns `A` and `B` and updates only supplied fields.

---

## 4. Gemini API Mode (Chrome Extension)

The extension service worker calls `gemini-3.5-flash:generateContent` with structured JSON output, a 24,000-char JD cap, a 60-second per-attempt timeout, and up to 3 retries on HTTP `429` / `503`.

- **`Gemini API key is invalid or expired`:** Update `GEMINI_API_KEY` in `shared/config.json`, run `python shared/sync.py`, reload the extension, and refresh the job tab.
- **`Quota exceeded for metric` (Free Tier):** Wait for UTC midnight reset, switch to a paid billing plan in [Google AI Studio](https://aistudio.google.com), or switch the extension to **`🤖 MCP`** or **`📋 Manual`** mode.
- **HTTP `503` / high demand:** Temporary model capacity issue; retries 3 times automatically.
- **`Extension response timed out (SCORE_JD)`:** Content-script wait window is 210 seconds. Reload the extension in `chrome://extensions`, press `F5` on the tab, and retry.
