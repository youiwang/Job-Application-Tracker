"""Shared 104 Job Bank HTTP session with concurrency limiting, jitter, and guarded 403 warmup.

Attribution:
- Public 403 session warmup pattern and browser header set adapted from `104_MCP`
  (Copyright (c) 2026 104 MCP contributors, MIT License).
"""

from __future__ import annotations

import asyncio
import random
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from typing import Any
from urllib.parse import urlparse

import httpx

from browser_manager import BrowserManager, get_active_browser_manager

BASE_104 = "https://www.104.com.tw"

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

DEFAULT_104_TIMEOUT = httpx.Timeout(connect=5.0, read=12.0, write=5.0, pool=10.0)
DEFAULT_104_LIMITS = httpx.Limits(max_connections=4, max_keepalive_connections=2)

MAX_CONCURRENT_104_REQUESTS = 1
JITTER_RANGE: tuple[float, float] = (0.5, 1.2)
WARMUP_COOLDOWN_SECONDS = 10.0
BACKOFF_BASE_SECONDS = 1.0
BACKOFF_MAX_SECONDS = 6.0
RETRY_AFTER_MAX_SECONDS = 8.0
RETRYABLE_STATUS_CODES = {403, 429, 500, 502, 503, 504}


def build_104_json_headers(referer: str) -> dict[str, str]:
    """Return full browser-like headers for 104 JSON/AJAX endpoints."""
    return {
        "User-Agent": USER_AGENT,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8",
        "Cache-Control": "no-cache",
        "Pragma": "no-cache",
        "Origin": BASE_104,
        "Referer": referer,
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "same-origin",
        "X-Requested-With": "XMLHttpRequest",
        "sec-ch-ua": '"Chromium";v="131", "Google Chrome";v="131", "Not_A Brand";v="24"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
    }


def build_104_navigation_headers() -> dict[str, str]:
    """Return browser navigation headers used to warm up 104/Cloudflare cookies."""
    return {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        "Sec-Fetch-User": "?1",
        "Upgrade-Insecure-Requests": "1",
    }


@dataclass
class Fetch104Result:
    ok: bool
    status_code: int | None
    data: Any = None
    error: str | None = None
    attempts: int = 1
    warmed_up: bool = False
    via: str = "httpx"


class _Session104State:
    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        self.loop = loop
        self.client = httpx.AsyncClient(
            follow_redirects=True,
            timeout=DEFAULT_104_TIMEOUT,
            limits=DEFAULT_104_LIMITS,
        )
        self.semaphore = asyncio.Semaphore(MAX_CONCURRENT_104_REQUESTS)
        self.warmup_lock = asyncio.Lock()
        self.warmup_epoch = 0
        self.last_warmup_at = 0.0


_session: _Session104State | None = None


def get_104_session() -> _Session104State:
    """Return the shared 104 session bound to the currently running event loop."""
    global _session
    loop = asyncio.get_running_loop()
    if _session is None or _session.loop is not loop or _session.client.is_closed:
        _session = _Session104State(loop)
    return _session


def get_104_client() -> httpx.AsyncClient:
    """Return the shared module-level httpx.AsyncClient for 104 requests."""
    return get_104_session().client


async def aclose_104_session() -> None:
    """Close and clear the shared 104 HTTP session."""
    global _session
    if _session is not None:
        try:
            if not _session.client.is_closed:
                await _session.client.aclose()
        finally:
            _session = None


def reset_104_session() -> None:
    """Drop the cached session reference (primarily for test isolation)."""
    global _session
    _session = None


def _clamp_timeout(timeout: float | httpx.Timeout | None, remaining: float) -> httpx.Timeout:
    cap = max(0.5, remaining)
    if timeout is None:
        base = DEFAULT_104_TIMEOUT
        return httpx.Timeout(
            connect=min(base.connect or 5.0, cap),
            read=min(base.read or 12.0, cap),
            write=min(base.write or 5.0, cap),
            pool=min(base.pool or 10.0, cap),
        )
    if isinstance(timeout, (int, float)):
        t = min(float(timeout), cap)
        return httpx.Timeout(
            connect=min(5.0, t),
            read=t,
            write=min(5.0, t),
            pool=min(10.0, cap),
        )
    return httpx.Timeout(
        connect=min(timeout.connect if timeout.connect is not None else 5.0, cap),
        read=min(timeout.read if timeout.read is not None else 12.0, cap),
        write=min(timeout.write if timeout.write is not None else 5.0, cap),
        pool=min(timeout.pool if timeout.pool is not None else 10.0, cap),
    )


def _parse_retry_after(retry_after: str | None) -> float | None:
    if not retry_after:
        return None
    raw = retry_after.strip()
    if not raw:
        return None
    try:
        parsed = float(raw)
        return parsed if parsed > 0 else None
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        delta = (dt - datetime.now(timezone.utc)).total_seconds()
        return delta if delta > 0 else None
    except (TypeError, ValueError):
        return None


def _compute_backoff(attempt: int, retry_after: str | None = None, remaining: float = 10.0) -> float:
    parsed_retry = _parse_retry_after(retry_after)
    if parsed_retry is not None:
        base = min(max(parsed_retry, 0.5), RETRY_AFTER_MAX_SECONDS)
    else:
        base = min(
            BACKOFF_BASE_SECONDS * (2**attempt) + random.uniform(0.15, 0.45),
            BACKOFF_MAX_SECONDS,
        )
    # Keep backoff bounded so we never eat the remaining request budget.
    return min(base, max(0.0, remaining - 1.0))


async def _warmup_104_session(
    session: _Session104State,
    client: httpx.AsyncClient,
    referer: str,
    seen_epoch: int,
    deadline: float,
) -> bool:
    """Perform a single guarded Cloudflare/session page warmup on 403."""
    async with session.warmup_lock:
        now = time.monotonic()
        # Another concurrent request already warmed up the shared cookie jar.
        if session.warmup_epoch > seen_epoch or (
            session.last_warmup_at > 0 and (now - session.last_warmup_at) < WARMUP_COOLDOWN_SECONDS
        ):
            return True

        remaining = deadline - now
        if remaining <= 0.5:
            return False

        warmup_timeout = _clamp_timeout(min(5.0, remaining), remaining)
        try:
            await client.get(
                referer or f"{BASE_104}/",
                headers=build_104_navigation_headers(),
                timeout=warmup_timeout,
            )
            session.warmup_epoch += 1
            session.last_warmup_at = time.monotonic()
            return True
        except httpx.HTTPError:
            return False


async def _fallback_104_via_browser(
    browser_manager: BrowserManager,
    url: str,
    referer: str,
    *,
    params: dict[str, Any] | None = None,
    timeout_ms: int = 20000,
    attempts: int = 1,
    warmed_up: bool = False,
) -> Fetch104Result:
    """Fallback to the shared Playwright Persistent Context when bare httpx is blocked (403)."""
    parsed_path = urlparse(url).path or url
    res = await browser_manager.fetch_api_json(
        url,
        referer=referer,
        params=params,
        warmup_page_url=referer or f"{BASE_104}/",
        intercept_pattern=parsed_path,
        timeout_ms=timeout_ms,
    )
    if res.ok:
        return Fetch104Result(
            ok=True,
            status_code=res.status_code or 200,
            data=res.data,
            attempts=attempts + 1,
            warmed_up=True,
            via=res.via or "playwright",
        )
    return Fetch104Result(
        ok=False,
        status_code=res.status_code,
        error=res.error or "Playwright 104 fallback failed",
        attempts=attempts + 1,
        warmed_up=warmed_up,
        via=res.via or "playwright",
    )


async def fetch_104_json(
    url: str,
    referer: str,
    *,
    params: dict[str, Any] | None = None,
    client: httpx.AsyncClient | None = None,
    timeout: float | httpx.Timeout | None = None,
    max_retries: int = 2,
    total_timeout: float = 25.0,
    browser_manager: BrowserManager | None = None,
    use_browser: bool = False,
) -> Fetch104Result:
    """Fetch a 104 JSON endpoint using the shared session, concurrency cap, jitter, and guarded 403 warmup.

    When an active Playwright `BrowserManager` is available (via MCP lifespan or explicitly passed):
    - If `use_browser=True`, queries directly through the persistent browser context.
    - Otherwise tries fast `httpx` first and automatically falls back to Playwright on persistent HTTP 403.
    """
    active_browser = browser_manager if browser_manager is not None else get_active_browser_manager()
    if use_browser and active_browser is not None:
        return await _fallback_104_via_browser(
            active_browser,
            url,
            referer,
            params=params,
            timeout_ms=int(max(5.0, total_timeout) * 1000),
            attempts=0,
            warmed_up=False,
        )

    session = get_104_session()
    active_client = client if client is not None else session.client
    headers = build_104_json_headers(referer)
    deadline = time.monotonic() + max(1.0, total_timeout)

    last_status: int | None = None
    last_error: str | None = None
    warmed_up = False

    for attempt in range(max(0, max_retries) + 1):
        remaining = deadline - time.monotonic()
        if remaining <= 0.25:
            return Fetch104Result(
                ok=False,
                status_code=last_status,
                error=last_error or "Request timed out (total budget exceeded)",
                attempts=max(1, attempt),
                warmed_up=warmed_up,
            )

        epoch_before = session.warmup_epoch
        res: httpx.Response | None = None

        try:
            # Guard semaphore acquisition with the remaining total budget so tail calls never queue indefinitely.
            await asyncio.wait_for(session.semaphore.acquire(), timeout=max(0.2, remaining - 0.1))
        except asyncio.TimeoutError:
            return Fetch104Result(
                ok=False,
                status_code=last_status,
                error="Request timed out waiting for 104 concurrency slot",
                attempts=attempt + 1,
                warmed_up=warmed_up,
            )

        try:
            remaining = deadline - time.monotonic()
            if remaining <= 0.25:
                return Fetch104Result(
                    ok=False,
                    status_code=last_status,
                    error=last_error or "Request timed out (total budget exceeded)",
                    attempts=attempt + 1,
                    warmed_up=warmed_up,
                )

            lo_j, hi_j = JITTER_RANGE
            if hi_j > 0:
                jitter = min(random.uniform(lo_j, hi_j), max(0.0, remaining * 0.2))
                if jitter > 0:
                    await asyncio.sleep(jitter)

            req_timeout = _clamp_timeout(timeout, deadline - time.monotonic())
            res = await active_client.get(url, params=params, headers=headers, timeout=req_timeout)
        except httpx.TimeoutException as exc:
            last_status = None
            last_error = f"Request timed out ({type(exc).__name__})"
        except httpx.HTTPError as exc:
            last_status = None
            last_error = f"HTTP error ({type(exc).__name__})"
        finally:
            session.semaphore.release()

        if res is None:
            if attempt < max_retries:
                backoff = _compute_backoff(attempt, remaining=deadline - time.monotonic())
                if backoff > 0:
                    await asyncio.sleep(backoff)
                continue
            return Fetch104Result(
                ok=False,
                status_code=last_status,
                error=last_error or "Request failed",
                attempts=attempt + 1,
                warmed_up=warmed_up,
            )

        last_status = res.status_code

        if res.status_code == 200:
            try:
                data = res.json()
            except ValueError:
                return Fetch104Result(
                    ok=False,
                    status_code=200,
                    error="Invalid JSON response from 104",
                    attempts=attempt + 1,
                    warmed_up=warmed_up,
                )
            return Fetch104Result(
                ok=True,
                status_code=200,
                data=data,
                attempts=attempt + 1,
                warmed_up=warmed_up,
            )

        if res.status_code == 404:
            return Fetch104Result(
                ok=False,
                status_code=404,
                error="HTTP 404",
                attempts=attempt + 1,
                warmed_up=warmed_up,
            )

        if res.status_code == 403:
            last_error = "HTTP 403 (blocked by 104/Cloudflare)"
            if attempt < max_retries:
                warmed = await _warmup_104_session(session, active_client, referer, epoch_before, deadline)
                warmed_up = warmed_up or warmed
                backoff = _compute_backoff(
                    attempt,
                    retry_after=res.headers.get("retry-after"),
                    remaining=deadline - time.monotonic(),
                )
                if backoff > 0:
                    await asyncio.sleep(backoff)
                continue
            if active_browser is not None:
                return await _fallback_104_via_browser(
                    active_browser,
                    url,
                    referer,
                    params=params,
                    timeout_ms=20000,
                    attempts=attempt + 1,
                    warmed_up=warmed_up,
                )
            return Fetch104Result(
                ok=False,
                status_code=403,
                error=last_error,
                attempts=attempt + 1,
                warmed_up=warmed_up,
            )

        if res.status_code in RETRYABLE_STATUS_CODES:
            last_error = f"HTTP {res.status_code}"
            if attempt < max_retries:
                backoff = _compute_backoff(
                    attempt,
                    retry_after=res.headers.get("retry-after"),
                    remaining=deadline - time.monotonic(),
                )
                if backoff > 0:
                    await asyncio.sleep(backoff)
                continue
            return Fetch104Result(
                ok=False,
                status_code=res.status_code,
                error=last_error,
                attempts=attempt + 1,
                warmed_up=warmed_up,
            )

        return Fetch104Result(
            ok=False,
            status_code=res.status_code,
            error=f"HTTP {res.status_code}",
            attempts=attempt + 1,
            warmed_up=warmed_up,
        )

    return Fetch104Result(
        ok=False,
        status_code=last_status,
        error=last_error or "Request failed",
        attempts=max_retries + 1,
        warmed_up=warmed_up,
    )
