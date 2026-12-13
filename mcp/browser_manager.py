"""Async Playwright Persistent Context manager for MCP Server job scraping.

Design principles:
- Uses `playwright.async_api` exclusively (safe inside MCP's asyncio event loop).
- Launches a single reusable persistent BrowserContext during MCP Server lifespan
  and closes it cleanly on shutdown.
- Opens a fresh Page per request and ALWAYS closes only the Page in `finally`,
  keeping cookies / login state alive in `browser_profile/` without leaking memory.
- Enforces per-domain serialization (1 tab per site, max 2 tabs overall), randomized
  human-like pacing/scrolling, and XHR/Fetch JSON response interception.
- Detects HTTP 403/429 and CAPTCHA / Cloudflare verification challenges, immediately
  stops without attempting to solve or bypass challenges, and enters a domain cooldown.
- Logs diagnostics exclusively to `sys.stderr` (never `stdout`, which carries MCP JSON-RPC).
"""

from __future__ import annotations

import asyncio
import os
import random
import re
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlencode, urlparse

DEFAULT_BROWSER_PROFILE_DIR = Path(__file__).resolve().parent / "browser_profile"

BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

DEFAULT_VIEWPORT = {"width": 1366, "height": 768}
DEFAULT_LOCALE = "zh-TW"
DEFAULT_TIMEZONE_ID = "Asia/Taipei"
DEFAULT_CHANNEL = "chrome"
DEFAULT_COOLDOWN_SECONDS = 900.0  # 15 minutes
DEFAULT_MAX_CONCURRENT_PAGES = 2
DEFAULT_NAV_DELAY_RANGE: tuple[float, float] = (2.5, 5.5)

_STEALTH_INIT_SCRIPT = (
    "Object.defineProperty(navigator, 'webdriver', {get: () => undefined});"
)

_CHALLENGE_TITLE_MARKERS = (
    "just a moment",
    "attention required",
    "access denied",
    "security check",
    "verify you are human",
    "are you a robot",
    "robot check",
    "請完成驗證",
    "安全驗證",
)

_CHALLENGE_HTML_MARKERS = (
    "challenges.cloudflare.com",
    "cf-turnstile",
    "cf_chl_opt",
    "cdn-cgi/challenge-platform",
    "verify you are human",
    "checking your browser before accessing",
    "g-recaptcha",
    "h-captcha",
    "captcha-delivery.com",
    "px-captcha",
)

_AUTHWALL_URL_PATTERNS = (
    r"linkedin\.com/(?:authwall|checkpoint/challenge|uas/login)",
)


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() not in ("0", "false", "no", "off")


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        return float(raw.strip())
    except ValueError:
        return default


def extract_domain(url: str) -> str:
    """Normalize a URL into its base domain key for per-site pacing & cooldowns."""
    parsed = urlparse(url)
    host = (parsed.netloc or "").lower().split(":")[0]
    if host.startswith("www."):
        host = host[4:]
    return host or "unknown"


def detect_block_or_challenge(
    *,
    status_code: int | None = None,
    html_text: str = "",
    title: str = "",
    url: str = "",
    headers: dict[str, str] | None = None,
) -> tuple[bool, str]:
    """Return (is_blocked, reason) if a response indicates rate-limiting, blocking, or a CAPTCHA/challenge.

    When True, callers MUST stop immediately and enter cooldown rather than attempting
    to bypass or solve the challenge.
    """
    hdrs = {k.lower(): str(v).lower() for k, v in (headers or {}).items()}
    if hdrs.get("cf-mitigated") == "challenge":
        return True, "Cloudflare browser verification challenge detected (cf-mitigated: challenge)"

    if status_code == 429:
        return True, "HTTP 429 Too Many Requests"
    if status_code == 403:
        lower_html = (html_text or "").lower()
        if any(m in lower_html for m in _CHALLENGE_HTML_MARKERS) or "just a moment" in (title or "").lower():
            return True, "HTTP 403 with anti-bot verification challenge"
        return True, "HTTP 403 Forbidden"

    lower_url = (url or "").lower()
    for pat in _AUTHWALL_URL_PATTERNS:
        if re.search(pat, lower_url):
            return True, f"Authentication or verification gate detected ({url})"

    lower_title = (title or "").strip().lower()
    for marker in _CHALLENGE_TITLE_MARKERS:
        if marker in lower_title:
            return True, f"Verification/challenge page detected (title: {title!r})"

    # Only treat HTML challenge markers as a blocking interstitial when they are explicit
    # verification prompts or active challenge DOM elements.
    # Note: Many Cloudflare-protected sites (including 104.com.tw) include a passive
    # `/cdn-cgi/challenge-platform/.../scripts/jsd/main.js` beacon on normal HTTP 200 pages.
    lower_html = (html_text or "").lower()
    if lower_html:
        for marker in (
            "verify you are human",
            "checking your browser before accessing",
            "captcha-delivery.com",
            "px-captcha",
        ):
            if marker in lower_html:
                return True, f"Anti-bot verification challenge detected ({marker})"

        is_compact_interstitial = len(lower_html) < 25000
        if is_compact_interstitial:
            for marker in (
                "challenges.cloudflare.com/turnstile",
                "cf-turnstile",
                "challenge-running",
                "cf-challenge-running",
                "id=\"challenge-form\"",
            ):
                if marker in lower_html:
                    return True, f"Anti-bot verification challenge detected ({marker})"

    return False, ""


@dataclass
class BrowserFetchResult:
    ok: bool
    url: str
    final_url: str = ""
    status_code: int | None = None
    title: str = ""
    html: str = ""
    text: str = ""
    intercepted_json: list[dict[str, Any]] = field(default_factory=list)
    blocked: bool = False
    cooldown_remaining_seconds: float = 0.0
    error: str | None = None


@dataclass
class BrowserJsonResult:
    ok: bool
    status_code: int | None = None
    data: Any = None
    blocked: bool = False
    cooldown_remaining_seconds: float = 0.0
    via: str = ""
    error: str | None = None


class BrowserManager:
    """Manages one persistent Playwright Chromium/Chrome BrowserContext across MCP tool calls."""

    def __init__(
        self,
        *,
        user_data_dir: str | Path | None = None,
        channel: str | None = DEFAULT_CHANNEL,
        headless: bool = True,
        enabled: bool = True,
        cooldown_seconds: float = DEFAULT_COOLDOWN_SECONDS,
        max_concurrent_pages: int = DEFAULT_MAX_CONCURRENT_PAGES,
        nav_delay_range: tuple[float, float] = DEFAULT_NAV_DELAY_RANGE,
        user_agent: str = BROWSER_USER_AGENT,
        viewport: dict[str, int] | None = None,
        locale: str = DEFAULT_LOCALE,
        timezone_id: str = DEFAULT_TIMEZONE_ID,
    ) -> None:
        self.user_data_dir = Path(user_data_dir or DEFAULT_BROWSER_PROFILE_DIR).resolve()
        self.channel = (channel or "").strip() or None
        self.headless = headless
        self.enabled = enabled
        self.cooldown_seconds = max(0.0, float(cooldown_seconds))
        self.max_concurrent_pages = max(1, int(max_concurrent_pages))
        self.nav_delay_range = nav_delay_range
        self.user_agent = user_agent
        self.viewport = dict(viewport or DEFAULT_VIEWPORT)
        self.locale = locale
        self.timezone_id = timezone_id

        self._playwright: Any = None
        self._context: Any = None
        self._active_channel: str | None = None
        self._start_lock = asyncio.Lock()
        self._global_sem = asyncio.Semaphore(self.max_concurrent_pages)
        self._domain_sems: dict[str, asyncio.Semaphore] = {}
        self._domain_last_nav: dict[str, float] = {}
        self._domain_cooldowns: dict[str, tuple[float, str]] = {}
        self._last_start_error: str | None = None
        self._background_tasks: set[asyncio.Task[Any]] = set()

    @classmethod
    def from_env(cls) -> BrowserManager:
        """Create a BrowserManager configured from environment variables."""
        profile_env = os.environ.get("JOB_TRACKER_BROWSER_PROFILE_DIR", "").strip()
        profile_dir = Path(profile_env) if profile_env else DEFAULT_BROWSER_PROFILE_DIR
        channel_env = os.environ.get("JOB_TRACKER_PLAYWRIGHT_CHANNEL")
        channel = DEFAULT_CHANNEL if channel_env is None else (channel_env.strip() or None)
        delay_lo = max(0.0, _env_float("JOB_TRACKER_BROWSER_NAV_DELAY_MIN", DEFAULT_NAV_DELAY_RANGE[0]))
        delay_hi = max(delay_lo, _env_float("JOB_TRACKER_BROWSER_NAV_DELAY_MAX", DEFAULT_NAV_DELAY_RANGE[1]))
        return cls(
            user_data_dir=profile_dir,
            channel=channel,
            headless=_env_bool("JOB_TRACKER_PLAYWRIGHT_HEADLESS", True),
            enabled=_env_bool("JOB_TRACKER_PLAYWRIGHT_ENABLED", True),
            cooldown_seconds=_env_float("JOB_TRACKER_COOLDOWN_SECONDS", DEFAULT_COOLDOWN_SECONDS),
            nav_delay_range=(delay_lo, delay_hi),
        )

    @property
    def context(self) -> Any:
        return self._context

    @property
    def is_running(self) -> bool:
        return self._context is not None

    def _get_domain_sem(self, domain: str) -> asyncio.Semaphore:
        sem = self._domain_sems.get(domain)
        if sem is None:
            sem = asyncio.Semaphore(1)
            self._domain_sems[domain] = sem
        return sem

    def get_cooldown_info(self, domain: str) -> tuple[float, str]:
        """Return (remaining_seconds, reason) for a domain, clearing expired entries."""
        entry = self._domain_cooldowns.get(domain)
        if not entry:
            return 0.0, ""
        until_ts, reason = entry
        remaining = until_ts - time.monotonic()
        if remaining <= 0:
            self._domain_cooldowns.pop(domain, None)
            return 0.0, ""
        return remaining, reason

    def trigger_cooldown(self, domain: str, reason: str, duration_seconds: float | None = None) -> float:
        """Put `domain` into cooldown immediately after a 403/429/challenge response."""
        dur = self.cooldown_seconds if duration_seconds is None else max(0.0, float(duration_seconds))
        if dur > 0:
            self._domain_cooldowns[domain] = (time.monotonic() + dur, reason)
            print(
                f"[job-tracker-mcp] Cooldown triggered for {domain} ({int(dur)}s): {reason}",
                file=sys.stderr,
            )
        return dur

    def clear_cooldown(self, domain: str = "") -> list[str]:
        """Clear cooldown for one domain (or all domains when `domain` is empty)."""
        clean = domain.strip().lower()
        if not clean:
            cleared = sorted(self._domain_cooldowns.keys())
            self._domain_cooldowns.clear()
            return cleared
        if clean.startswith("http://") or clean.startswith("https://"):
            clean = extract_domain(clean)
        elif clean.startswith("www."):
            clean = clean[4:]
        if clean in self._domain_cooldowns:
            self._domain_cooldowns.pop(clean, None)
            return [clean]
        return []

    def get_status(self) -> dict[str, Any]:
        """Return non-sensitive runtime diagnostics for MCP status inspection."""
        now = time.monotonic()
        active_cooldowns: dict[str, dict[str, Any]] = {}
        for dom, (until_ts, reason) in list(self._domain_cooldowns.items()):
            rem = until_ts - now
            if rem <= 0:
                self._domain_cooldowns.pop(dom, None)
            else:
                active_cooldowns[dom] = {
                    "remainingSeconds": round(rem, 1),
                    "reason": reason,
                }
        return {
            "enabled": self.enabled,
            "running": self.is_running,
            "channel": self._active_channel or self.channel or "chromium",
            "headless": self.headless,
            "profileDir": str(self.user_data_dir),
            "cooldownSecondsDefault": self.cooldown_seconds,
            "activeCooldowns": active_cooldowns,
            "lastStartError": self._last_start_error,
        }

    async def start(self) -> Any:
        """Start Playwright and launch the persistent BrowserContext (idempotent)."""
        if not self.enabled:
            self._last_start_error = "Playwright is disabled via JOB_TRACKER_PLAYWRIGHT_ENABLED=false"
            return None

        async with self._start_lock:
            if self._context is not None:
                return self._context

            try:
                from playwright.async_api import async_playwright
            except ImportError as exc:
                self._last_start_error = (
                    "playwright is not installed in this environment. "
                    "Run `uv add --directory mcp playwright` and `playwright install chromium`."
                )
                print(f"[job-tracker-mcp] {self._last_start_error} ({exc})", file=sys.stderr)
                return None

            self.user_data_dir.mkdir(parents=True, exist_ok=True)
            pw = await async_playwright().start()

            launch_base: dict[str, Any] = {
                "user_data_dir": str(self.user_data_dir),
                "headless": self.headless,
                "args": ["--disable-blink-features=AutomationControlled"],
                "viewport": self.viewport,
                "locale": self.locale,
                "timezone_id": self.timezone_id,
                "user_agent": self.user_agent,
            }

            channels_to_try: list[str | None] = [self.channel] if self.channel else [None]
            if self.channel is not None:
                channels_to_try.append(None)  # fallback to bundled Chromium if system Chrome is missing

            last_exc: Exception | None = None
            context = None
            used_channel: str | None = None

            for candidate_channel in channels_to_try:
                kwargs = dict(launch_base)
                if candidate_channel:
                    kwargs["channel"] = candidate_channel
                try:
                    context = await pw.chromium.launch_persistent_context(**kwargs)
                    used_channel = candidate_channel or "chromium"
                    break
                except Exception as exc:
                    last_exc = exc
                    label = candidate_channel or "chromium"
                    print(
                        f"[job-tracker-mcp] Persistent context launch failed with channel={label}: {exc}",
                        file=sys.stderr,
                    )

            if context is None:
                try:
                    await pw.stop()
                except Exception:
                    pass
                self._last_start_error = (
                    f"Failed to launch Playwright persistent context: {last_exc}. "
                    "If another MCP server or browser_login.py window is using the same profile directory, "
                    "close it first, or run `playwright install chromium`."
                )
                print(f"[job-tracker-mcp] {self._last_start_error}", file=sys.stderr)
                return None

            try:
                await context.add_init_script(_STEALTH_INIT_SCRIPT)
            except Exception as exc:
                print(f"[job-tracker-mcp] Warning: add_init_script failed: {exc}", file=sys.stderr)

            self._playwright = pw
            self._context = context
            self._active_channel = used_channel
            self._last_start_error = None
            if hasattr(context, "on"):
                def _on_context_closed(*_: Any) -> None:
                    if self._context is context:
                        self._context = None
                        self._active_channel = None
                try:
                    context.on("close", _on_context_closed)
                except Exception:
                    pass
            print(
                f"[job-tracker-mcp] Playwright Persistent Context started "
                f"(channel={used_channel}, headless={self.headless}, profile={self.user_data_dir})",
                file=sys.stderr,
            )
            return self._context

    async def ensure_mode(self, *, headless: bool) -> Any:
        """Ensure the persistent BrowserContext is running in the requested headless/headed mode.

        If already running with the same `headless` flag, reuses the existing context without restart.
        If switching between headless and headed (e.g., for interactive prefill review), cleanly closes
        the previous context so Chromium releases the `browser_profile/` lock before relaunching.
        """
        if not self.enabled:
            self._last_start_error = "Playwright is disabled via JOB_TRACKER_PLAYWRIGHT_ENABLED=false"
            return None
        if self._context is not None and self.headless == headless:
            return self._context
        if self._context is not None and self.headless != headless:
            print(
                f"[job-tracker-mcp] Switching Playwright context headless={self.headless} -> {headless}",
                file=sys.stderr,
            )
            await self.stop()
        self.headless = headless
        return await self.start()

    async def open_warmup_tabs(
        self,
        urls: list[str] | None = None,
        *,
        clear_cooldowns: bool = True,
        timeout_ms: int = 20000,
    ) -> dict[str, Any]:
        """Switch the shared persistent profile to visible headed mode and open warmup/login tabs.

        Avoids Chromium `exitCode=21` (`PROFILE_IN_USE`) because it cleanly stops the in-process
        headless context before launching the visible window on the same `browser_profile/`.
        """
        targets = [u.strip() for u in (urls or []) if isinstance(u, str) and u.strip()]
        if not targets:
            targets = ["https://www.104.com.tw", "https://www.cake.me/jobs"]

        ctx = await self.ensure_mode(headless=False)
        if ctx is None:
            return {
                "ok": False,
                "error": self._last_start_error or "Failed to launch visible Playwright browser.",
                **self.get_status(),
            }

        opened: list[str] = []
        errors: dict[str, str] = {}
        existing_pages = list(getattr(ctx, "pages", []) or [])
        reusable_blank = (
            existing_pages[0]
            if existing_pages and str(getattr(existing_pages[0], "url", "") or "") in ("", "about:blank")
            else None
        )

        for idx, url in enumerate(targets):
            try:
                page = reusable_blank if (idx == 0 and reusable_blank is not None) else await ctx.new_page()
                await page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                opened.append(url)
            except Exception as exc:
                errors[url] = f"{type(exc).__name__}: {exc}"

        cleared: list[str] = []
        if clear_cooldowns:
            for url in targets:
                cleared.extend(self.clear_cooldown(url))
            cleared = sorted(set(cleared))

        return {
            "ok": True,
            "openedUrls": opened,
            "errors": errors,
            "clearedCooldowns": cleared,
            "message": (
                "Visible browser is open on the shared mcp/browser_profile. "
                "Complete any login or verification in the window, then let the agent resume "
                "(optionally call set_browser_mode(headless=True) afterwards to return to background mode)."
            ),
            **self.get_status(),
        }

    def register_background_task(self, task: asyncio.Task[Any]) -> None:
        """Track an auxiliary watcher task (e.g. prefill post-submit observer) so shutdown cancels it cleanly."""
        self._background_tasks.add(task)
        task.add_done_callback(self._background_tasks.discard)

    async def stop(self) -> None:
        """Close the persistent BrowserContext and stop Playwright cleanly."""
        tasks = list(self._background_tasks)
        self._background_tasks.clear()
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

        async with self._start_lock:
            ctx = self._context
            pw = self._playwright
            self._context = None
            self._playwright = None
            self._active_channel = None

            if ctx is not None:
                try:
                    await ctx.close()
                except Exception as exc:
                    print(f"[job-tracker-mcp] Warning closing browser context: {exc}", file=sys.stderr)
            if pw is not None:
                try:
                    await pw.stop()
                except Exception as exc:
                    print(f"[job-tracker-mcp] Warning stopping Playwright: {exc}", file=sys.stderr)
            if ctx is not None or pw is not None:
                print("[job-tracker-mcp] Playwright Persistent Context stopped.", file=sys.stderr)

    async def _pace_domain(self, domain: str) -> None:
        """Apply randomized human-like delay between consecutive navigations to the same domain."""
        lo, hi = self.nav_delay_range
        if hi <= 0:
            return
        last = self._domain_last_nav.get(domain)
        if last is None:
            return
        target_gap = random.uniform(max(0.0, lo), hi)
        elapsed = time.monotonic() - last
        if elapsed < target_gap:
            await asyncio.sleep(target_gap - elapsed)

    async def _human_scroll(self, page: Any, steps: int = 2) -> None:
        """Perform gentle stepped mouse-wheel scrolling to trigger lazy-loaded JD content."""
        for _ in range(max(0, steps)):
            try:
                await page.mouse.wheel(0, random.randint(300, 680))
                await asyncio.sleep(random.uniform(0.35, 0.85))
            except Exception:
                break

    async def fetch_page(
        self,
        url: str,
        *,
        intercept_url_patterns: list[str] | None = None,
        wait_until: str = "domcontentloaded",
        wait_selector: str | None = None,
        scroll: bool = True,
        timeout_ms: int = 25000,
        post_load_wait_range: tuple[float, float] = (0.7, 1.4),
    ) -> BrowserFetchResult:
        """Open `url` in a fresh tab of the shared Persistent Context, optionally intercept JSON APIs, and close the tab."""
        domain = extract_domain(url)
        rem, cd_reason = self.get_cooldown_info(domain)
        if rem > 0:
            return BrowserFetchResult(
                ok=False,
                url=url,
                blocked=True,
                cooldown_remaining_seconds=rem,
                error=(
                    f"Domain '{domain}' is in cooldown for {int(rem)}s after earlier block ({cd_reason}). "
                    "Wait before retrying, or complete verification manually in headed mode via `browser_login.py` "
                    "and call `clear_browser_cooldown`."
                ),
            )

        ctx = self._context
        if ctx is None:
            ctx = await self.start()
        if ctx is None:
            return BrowserFetchResult(
                ok=False,
                url=url,
                error=self._last_start_error or "Playwright Persistent Context is not available.",
            )

        patterns = [p for p in (intercept_url_patterns or []) if p]
        domain_sem = self._get_domain_sem(domain)

        async with self._global_sem:
            async with domain_sem:
                # Re-check cooldown after acquiring semaphore in case a preceding request triggered one.
                rem, cd_reason = self.get_cooldown_info(domain)
                if rem > 0:
                    return BrowserFetchResult(
                        ok=False,
                        url=url,
                        blocked=True,
                        cooldown_remaining_seconds=rem,
                        error=f"Domain '{domain}' is in cooldown for {int(rem)}s ({cd_reason}).",
                    )

                await self._pace_domain(domain)

                page = await ctx.new_page()
                captured_json: list[dict[str, Any]] = []
                pending_handlers: list[asyncio.Task[Any]] = []

                if patterns:
                    async def _capture_response(resp: Any) -> None:
                        try:
                            resp_url = str(resp.url)
                            if not any(pat in resp_url for pat in patterns):
                                return
                            status = int(resp.status)
                            if status == 200:
                                data = await resp.json()
                                captured_json.append({"url": resp_url, "status": status, "data": data})
                            elif status in (403, 429):
                                captured_json.append({"url": resp_url, "status": status, "data": None})
                        except Exception:
                            pass

                    def _on_response(resp: Any) -> None:
                        try:
                            resp_url = str(resp.url)
                            if any(pat in resp_url for pat in patterns):
                                pending_handlers.append(asyncio.create_task(_capture_response(resp)))
                        except Exception:
                            pass

                    page.on("response", _on_response)

                try:
                    response = await page.goto(url, wait_until=wait_until, timeout=timeout_ms)
                    self._domain_last_nav[domain] = time.monotonic()

                    status_code = int(response.status) if response is not None else None
                    resp_headers = dict(response.headers) if response is not None else {}

                    if wait_selector:
                        try:
                            await page.wait_for_selector(wait_selector, timeout=min(6000, timeout_ms))
                        except Exception:
                            pass

                    lo_w, hi_w = post_load_wait_range
                    if hi_w > 0:
                        await asyncio.sleep(random.uniform(max(0.0, lo_w), hi_w))

                    title = await page.title()
                    final_url = str(page.url)
                    html_text = await page.content()

                    blocked, reason = detect_block_or_challenge(
                        status_code=status_code,
                        html_text=html_text,
                        title=title,
                        url=final_url,
                        headers=resp_headers,
                    )
                    if blocked:
                        dur = self.trigger_cooldown(domain, reason)
                        return BrowserFetchResult(
                            ok=False,
                            url=url,
                            final_url=final_url,
                            status_code=status_code,
                            title=title,
                            html=html_text,
                            blocked=True,
                            cooldown_remaining_seconds=dur,
                            error=(
                                f"{reason}. Stopped immediately without retrying; "
                                f"domain '{domain}' entered {int(dur)}s cooldown."
                            ),
                        )

                    if scroll:
                        await self._human_scroll(page, steps=2)
                        html_text = await page.content()
                        title = await page.title()
                        final_url = str(page.url)

                    if pending_handlers:
                        await asyncio.gather(*pending_handlers, return_exceptions=True)

                    try:
                        body_text = await page.inner_text("body")
                    except Exception:
                        body_text = ""

                    # Check if any intercepted API response explicitly returned 403/429 without a 200.
                    has_200_api = any(item.get("status") == 200 for item in captured_json)
                    blocked_api = next(
                        (item for item in captured_json if item.get("status") in (403, 429)),
                        None,
                    )
                    if blocked_api and not has_200_api:
                        api_reason = f"Intercepted API returned HTTP {blocked_api['status']}"
                        dur = self.trigger_cooldown(domain, api_reason)
                        return BrowserFetchResult(
                            ok=False,
                            url=url,
                            final_url=final_url,
                            status_code=blocked_api["status"],
                            title=title,
                            html=html_text,
                            text=body_text,
                            intercepted_json=captured_json,
                            blocked=True,
                            cooldown_remaining_seconds=dur,
                            error=f"{api_reason}; domain '{domain}' entered {int(dur)}s cooldown.",
                        )

                    return BrowserFetchResult(
                        ok=True,
                        url=url,
                        final_url=final_url,
                        status_code=status_code,
                        title=title,
                        html=html_text,
                        text=body_text,
                        intercepted_json=captured_json,
                    )
                except Exception as exc:
                    self._domain_last_nav[domain] = time.monotonic()
                    return BrowserFetchResult(
                        ok=False,
                        url=url,
                        error=f"Playwright navigation failed ({type(exc).__name__}: {exc})",
                    )
                finally:
                    for task in pending_handlers:
                        if not task.done():
                            task.cancel()
                    try:
                        await page.close()
                    except Exception:
                        pass

    async def fetch_api_json(
        self,
        api_url: str,
        *,
        referer: str = "",
        params: dict[str, Any] | None = None,
        extra_headers: dict[str, str] | None = None,
        warmup_page_url: str = "",
        intercept_pattern: str = "",
        timeout_ms: int = 20000,
    ) -> BrowserJsonResult:
        """Fetch a JSON API endpoint using the shared Persistent Context.

        1. First tries `context.request.get(...)` which reuses the persistent browser profile's cookies
           without opening a full page.
        2. If that gets HTTP 403 and `warmup_page_url` is provided, opens a page to `warmup_page_url`
           and intercepts matching XHR/Fetch JSON directly (or retries `context.request.get` once if the
           page loaded cleanly without any CAPTCHA/challenge).
        """
        domain = extract_domain(api_url)
        rem, cd_reason = self.get_cooldown_info(domain)
        if rem > 0:
            return BrowserJsonResult(
                ok=False,
                blocked=True,
                cooldown_remaining_seconds=rem,
                error=f"Domain '{domain}' is in cooldown for {int(rem)}s ({cd_reason}).",
            )

        ctx = self._context
        if ctx is None:
            ctx = await self.start()
        if ctx is None:
            return BrowserJsonResult(
                ok=False,
                error=self._last_start_error or "Playwright Persistent Context is not available.",
            )

        headers = {
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8",
            "X-Requested-With": "XMLHttpRequest",
        }
        if referer:
            headers["Referer"] = referer
        if extra_headers:
            headers.update(extra_headers)

        async def _direct_request() -> BrowserJsonResult:
            try:
                resp = await ctx.request.get(
                    api_url,
                    params=params,
                    headers=headers,
                    timeout=timeout_ms,
                )
                status = int(resp.status)
                if status == 200:
                    try:
                        data = await resp.json()
                        return BrowserJsonResult(ok=True, status_code=200, data=data, via="playwright_request")
                    except Exception as exc:
                        return BrowserJsonResult(
                            ok=False,
                            status_code=200,
                            error=f"Invalid JSON from Playwright request ({type(exc).__name__})",
                        )
                if status == 404:
                    return BrowserJsonResult(ok=False, status_code=404, error="HTTP 404")
                if status == 429:
                    dur = self.trigger_cooldown(domain, "HTTP 429 Too Many Requests")
                    return BrowserJsonResult(
                        ok=False,
                        status_code=429,
                        blocked=True,
                        cooldown_remaining_seconds=dur,
                        error=f"HTTP 429 Too Many Requests; entered {int(dur)}s cooldown.",
                    )
                return BrowserJsonResult(ok=False, status_code=status, error=f"HTTP {status}")
            except Exception as exc:
                return BrowserJsonResult(
                    ok=False,
                    error=f"Playwright request error ({type(exc).__name__}: {exc})",
                )

        # Fast path: reuse persistent context cookies via APIRequestContext
        first = await _direct_request()
        if first.ok or first.status_code == 404 or first.blocked:
            return first

        # If 403 and we have a page URL, open a single tab to naturally load cookies,
        # intercept matching XHR JSON, and (if needed) execute same-origin fetch() inside Chrome's real TLS stack.
        if first.status_code == 403 and warmup_page_url:
            full_api_url = api_url
            if params:
                sep = "&" if "?" in api_url else "?"
                full_api_url = f"{api_url}{sep}{urlencode(params, doseq=True)}"

            patterns = [intercept_pattern] if intercept_pattern else []
            in_page_result: BrowserJsonResult | None = None

            domain_sem = self._get_domain_sem(domain)
            async with self._global_sem:
                async with domain_sem:
                    rem, cd_reason = self.get_cooldown_info(domain)
                    if rem > 0:
                        return BrowserJsonResult(
                            ok=False,
                            blocked=True,
                            cooldown_remaining_seconds=rem,
                            error=f"Domain '{domain}' is in cooldown for {int(rem)}s ({cd_reason}).",
                        )

                    await self._pace_domain(domain)
                    page = await ctx.new_page()
                    captured_json: list[dict[str, Any]] = []
                    pending_handlers: list[asyncio.Task[Any]] = []

                    if patterns:
                        async def _capture_resp(resp: Any) -> None:
                            try:
                                resp_url = str(resp.url)
                                if not any(pat in resp_url for pat in patterns):
                                    return
                                st = int(resp.status)
                                if st == 200:
                                    captured_json.append({"url": resp_url, "status": st, "data": await resp.json()})
                                elif st in (403, 429):
                                    captured_json.append({"url": resp_url, "status": st, "data": None})
                            except Exception:
                                pass

                        def _on_resp(resp: Any) -> None:
                            try:
                                if any(pat in str(resp.url) for pat in patterns):
                                    pending_handlers.append(asyncio.create_task(_capture_resp(resp)))
                            except Exception:
                                pass

                        page.on("response", _on_resp)

                    try:
                        nav_resp = await page.goto(warmup_page_url, wait_until="domcontentloaded", timeout=timeout_ms)
                        self._domain_last_nav[domain] = time.monotonic()

                        nav_status = int(nav_resp.status) if nav_resp is not None else None
                        nav_headers = dict(nav_resp.headers) if nav_resp is not None else {}
                        nav_title = await page.title()
                        nav_html = await page.content()
                        nav_url = str(page.url)

                        blocked, reason = detect_block_or_challenge(
                            status_code=nav_status,
                            html_text=nav_html,
                            title=nav_title,
                            url=nav_url,
                            headers=nav_headers,
                        )
                        if blocked:
                            dur = self.trigger_cooldown(domain, reason)
                            return BrowserJsonResult(
                                ok=False,
                                status_code=nav_status or 403,
                                blocked=True,
                                cooldown_remaining_seconds=dur,
                                error=f"{reason}. Stopped immediately without retrying; domain '{domain}' entered {int(dur)}s cooldown.",
                            )

                        if pending_handlers:
                            await asyncio.gather(*pending_handlers, return_exceptions=True)

                        for item in captured_json:
                            if item.get("status") == 200 and item.get("data") is not None:
                                return BrowserJsonResult(
                                    ok=True,
                                    status_code=200,
                                    data=item["data"],
                                    via="playwright_intercept",
                                )

                        # Execute same-origin fetch() inside Chrome itself (uses real Chrome TLS/HTTP2 fingerprint)
                        if hasattr(page, "evaluate"):
                            try:
                                eval_res = await page.evaluate(
                                    """async ([targetUrl, hdrs]) => {
                                        const r = await fetch(targetUrl, {
                                            method: 'GET',
                                            credentials: 'include',
                                            headers: hdrs,
                                        });
                                        const text = await r.text();
                                        return { status: r.status, text };
                                    }""",
                                    [full_api_url, {"Accept": "application/json, text/plain, */*"}],
                                )
                                if isinstance(eval_res, dict):
                                    ev_status = int(eval_res.get("status") or 0)
                                    ev_text = str(eval_res.get("text") or "")
                                    if ev_status == 200:
                                        import json as _json
                                        try:
                                            return BrowserJsonResult(
                                                ok=True,
                                                status_code=200,
                                                data=_json.loads(ev_text),
                                                via="playwright_fetch",
                                            )
                                        except ValueError:
                                            in_page_result = BrowserJsonResult(
                                                ok=False,
                                                status_code=200,
                                                via="playwright_fetch",
                                                error="Invalid JSON from Playwright in-page fetch",
                                            )
                                    elif ev_status == 404:
                                        return BrowserJsonResult(
                                            ok=False,
                                            status_code=404,
                                            via="playwright_fetch",
                                            error="HTTP 404",
                                        )
                                    elif ev_status == 429:
                                        dur = self.trigger_cooldown(domain, "HTTP 429 Too Many Requests")
                                        return BrowserJsonResult(
                                            ok=False,
                                            status_code=429,
                                            blocked=True,
                                            cooldown_remaining_seconds=dur,
                                            via="playwright_fetch",
                                            error=f"HTTP 429 Too Many Requests; entered {int(dur)}s cooldown.",
                                        )
                                    elif ev_status:
                                        in_page_result = BrowserJsonResult(
                                            ok=False,
                                            status_code=ev_status,
                                            via="playwright_fetch",
                                            error=f"HTTP {ev_status}",
                                        )
                            except Exception:
                                pass
                    except Exception as exc:
                        self._domain_last_nav[domain] = time.monotonic()
                        return BrowserJsonResult(
                            ok=False,
                            status_code=403,
                            error=f"Playwright page warmup failed ({type(exc).__name__}: {exc})",
                        )
                    finally:
                        for task in pending_handlers:
                            if not task.done():
                                task.cancel()
                        try:
                            await page.close()
                        except Exception:
                            pass

            if in_page_result is not None:
                if in_page_result.status_code == 403:
                    dur = self.trigger_cooldown(domain, "HTTP 403 persisted after Playwright in-page fetch")
                    in_page_result.blocked = True
                    in_page_result.cooldown_remaining_seconds = dur
                return in_page_result

            # Fallback if page.evaluate wasn't available: retry context.request.get once
            second = await _direct_request()
            if second.status_code == 403:
                dur = self.trigger_cooldown(domain, "HTTP 403 persisted after Playwright page warmup")
                second.blocked = True
                second.cooldown_remaining_seconds = dur
            return second

        if first.status_code == 403:
            dur = self.trigger_cooldown(domain, "HTTP 403 Forbidden")
            first.blocked = True
            first.cooldown_remaining_seconds = dur
        return first


_active_browser_manager: BrowserManager | None = None


def get_active_browser_manager() -> BrowserManager | None:
    """Return the active lifespan-managed BrowserManager, or None if not running."""
    return _active_browser_manager


def set_active_browser_manager(manager: BrowserManager | None) -> None:
    """Register or clear the active lifespan-managed BrowserManager."""
    global _active_browser_manager
    _active_browser_manager = manager
