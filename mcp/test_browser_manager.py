"""Offline unit tests for async Playwright BrowserManager, MCP lifespan, and scraper fallbacks."""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx

import browser_manager
import http_104
import job_fetcher
import job_finder
import server


class _FakeMouse:
    def __init__(self) -> None:
        self.wheels: list[tuple[int, int]] = []

    async def wheel(self, dx: int, dy: int) -> None:
        self.wheels.append((dx, dy))


class _FakeResponse:
    def __init__(
        self,
        url: str,
        status: int = 200,
        headers: dict[str, str] | None = None,
        json_data: Any = None,
    ) -> None:
        self.url = url
        self.status = status
        self.headers = headers or {}
        self._json_data = json_data

    async def json(self) -> Any:
        if isinstance(self._json_data, Exception):
            raise self._json_data
        return self._json_data


class _FakePage:
    def __init__(
        self,
        *,
        status: int = 200,
        headers: dict[str, str] | None = None,
        title: str = "Senior Data Engineer",
        html: str = "<html><body><main>Build Python Airflow pipelines in Taipei.</main></body></html>",
        text: str = "Build Python Airflow pipelines in Taipei.",
        final_url: str | None = None,
        emitted_responses: list[_FakeResponse] | None = None,
        goto_error: Exception | None = None,
    ) -> None:
        self._status = status
        self._headers = headers or {}
        self._title = title
        self._html = html
        self._text = text
        self._final_url = final_url
        self._emitted_responses = emitted_responses or []
        self._goto_error = goto_error
        self._listeners: dict[str, list[Any]] = {}
        self.url = ""
        self.mouse = _FakeMouse()
        self.closed = False

    def on(self, event: str, handler: Any) -> None:
        self._listeners.setdefault(event, []).append(handler)

    async def goto(self, url: str, wait_until: str = "domcontentloaded", timeout: int = 25000) -> _FakeResponse:
        if self._goto_error is not None:
            raise self._goto_error
        self.url = self._final_url or url
        for resp in self._emitted_responses:
            for handler in self._listeners.get("response", []):
                handler(resp)
        return _FakeResponse(self.url, status=self._status, headers=self._headers)

    async def wait_for_selector(self, selector: str, timeout: int = 5000) -> None:
        return None

    async def title(self) -> str:
        return self._title

    async def content(self) -> str:
        return self._html

    async def inner_text(self, selector: str) -> str:
        return self._text

    async def close(self) -> None:
        self.closed = True


class _FakeAPIRequestContext:
    def __init__(self, responses: list[_FakeResponse]) -> None:
        self._responses = list(responses)
        self.calls: list[dict[str, Any]] = []

    async def get(
        self,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        timeout: int = 20000,
    ) -> _FakeResponse:
        self.calls.append({"url": url, "params": params, "headers": headers})
        if self._responses:
            return self._responses.pop(0)
        return _FakeResponse(url, status=200, json_data={})


class _FakeContext:
    def __init__(self, pages: list[_FakePage] | None = None, api_responses: list[_FakeResponse] | None = None) -> None:
        self._pages_queue = list(pages or [])
        self.created_pages: list[_FakePage] = []
        self.init_scripts: list[str] = []
        self.request = _FakeAPIRequestContext(api_responses or [])
        self.closed = False

    async def add_init_script(self, script: str) -> None:
        self.init_scripts.append(script)

    async def new_page(self) -> _FakePage:
        page = self._pages_queue.pop(0) if self._pages_queue else _FakePage()
        self.created_pages.append(page)
        return page

    async def close(self) -> None:
        self.closed = True


class TestBlockDetection(unittest.TestCase):
    def test_detect_block_or_challenge(self) -> None:
        blocked, reason = browser_manager.detect_block_or_challenge(status_code=429)
        self.assertTrue(blocked)
        self.assertIn("429", reason)

        blocked_cf, _ = browser_manager.detect_block_or_challenge(
            status_code=403,
            headers={"cf-mitigated": "challenge"},
            title="Just a moment...",
        )
        self.assertTrue(blocked_cf)

        blocked_li, _ = browser_manager.detect_block_or_challenge(
            status_code=200,
            url="https://www.linkedin.com/authwall?trk=foo",
            title="Sign In | LinkedIn",
        )
        self.assertTrue(blocked_li)

        ok, _ = browser_manager.detect_block_or_challenge(
            status_code=200,
            url="https://www.104.com.tw/job/7bsyk",
            title="Senior Data Engineer - Acme | 104人力銀行",
            html_text=(
                "<html><head><script src='/cdn-cgi/challenge-platform/scripts/jsd/main.js'></script></head>"
                "<body><main>Python, Airflow, Spark</main></body></html>"
            ),
        )
        self.assertFalse(ok)


class TestBrowserManagerLifecycleAndPacing(unittest.IsolatedAsyncioTestCase):
    def tearDown(self) -> None:
        browser_manager.set_active_browser_manager(None)
        http_104.reset_104_session()

    async def test_start_prefers_chrome_then_falls_back_to_chromium_and_sets_stealth_script(self) -> None:
        launch_calls: list[dict[str, Any]] = []
        fake_ctx = _FakeContext()

        class _FakeChromium:
            async def launch_persistent_context(self, **kwargs: Any) -> _FakeContext:
                launch_calls.append(kwargs)
                if kwargs.get("channel") == "chrome":
                    raise RuntimeError("Chrome binary not found")
                return fake_ctx

        fake_pw = SimpleNamespace(chromium=_FakeChromium(), stop=AsyncMock())
        fake_cm = SimpleNamespace(start=AsyncMock(return_value=fake_pw))

        with tempfile.TemporaryDirectory() as tmpdir:
            mgr = browser_manager.BrowserManager(user_data_dir=Path(tmpdir) / "profile", channel="chrome")
            with patch.dict(sys.modules, {"playwright.async_api": SimpleNamespace(async_playwright=lambda: fake_cm)}):
                ctx = await mgr.start()
                self.assertIs(ctx, fake_ctx)
                self.assertEqual(len(launch_calls), 2)
                self.assertEqual(launch_calls[0].get("channel"), "chrome")
                self.assertNotIn("channel", launch_calls[1])
                self.assertIn("--disable-blink-features=AutomationControlled", launch_calls[0]["args"])
                self.assertEqual(launch_calls[0]["locale"], "zh-TW")
                self.assertEqual(launch_calls[0]["timezone_id"], "Asia/Taipei")
                self.assertTrue(any("webdriver" in s for s in fake_ctx.init_scripts))
                self.assertEqual(mgr.get_status()["channel"], "chromium")

                await mgr.stop()
                self.assertTrue(fake_ctx.closed)
                fake_pw.stop.assert_awaited_once()

    async def test_fetch_page_intercepts_json_scrolls_and_closes_only_page(self) -> None:
        api_resp = _FakeResponse(
            "https://www.104.com.tw/job/ajax/content/7bsyk",
            status=200,
            json_data={"data": {"header": {"custName": "Acme TW", "jobName": "Data Engineer"}}},
        )
        fake_page = _FakePage(emitted_responses=[api_resp])
        fake_ctx = _FakeContext(pages=[fake_page])

        mgr = browser_manager.BrowserManager(nav_delay_range=(0.0, 0.0))
        mgr._context = fake_ctx

        res = await mgr.fetch_page(
            "https://www.104.com.tw/job/7bsyk",
            intercept_url_patterns=["/job/ajax/content/7bsyk"],
            scroll=True,
            post_load_wait_range=(0.0, 0.0),
        )

        self.assertTrue(res.ok)
        self.assertTrue(fake_page.closed, "Tool call must always close the temporary Page")
        self.assertFalse(fake_ctx.closed, "Persistent BrowserContext must remain open across calls")
        self.assertEqual(len(fake_page.mouse.wheels), 2)
        self.assertEqual(len(res.intercepted_json), 1)
        self.assertEqual(res.intercepted_json[0]["data"]["data"]["header"]["custName"], "Acme TW")

    async def test_fetch_page_closes_page_on_navigation_error(self) -> None:
        fake_page = _FakePage(goto_error=RuntimeError("net::ERR_CONNECTION_RESET"))
        fake_ctx = _FakeContext(pages=[fake_page])

        mgr = browser_manager.BrowserManager(nav_delay_range=(0.0, 0.0))
        mgr._context = fake_ctx

        res = await mgr.fetch_page("https://example.com/job/1", scroll=False, post_load_wait_range=(0.0, 0.0))
        self.assertFalse(res.ok)
        self.assertTrue(fake_page.closed)
        self.assertFalse(fake_ctx.closed)

    async def test_challenge_triggers_immediate_cooldown_and_fail_fast(self) -> None:
        challenge_page = _FakePage(
            status=403,
            headers={"cf-mitigated": "challenge"},
            title="Just a moment...",
            html="<html><body><script src='https://challenges.cloudflare.com/turnstile/v0/api.js'></script></body></html>",
        )
        fake_ctx = _FakeContext(pages=[challenge_page])

        mgr = browser_manager.BrowserManager(nav_delay_range=(0.0, 0.0), cooldown_seconds=600.0)
        mgr._context = fake_ctx

        first = await mgr.fetch_page("https://www.cake.me/jobs?q=python", scroll=True, post_load_wait_range=(0.0, 0.0))
        self.assertFalse(first.ok)
        self.assertTrue(first.blocked)
        self.assertTrue(challenge_page.closed)
        self.assertEqual(len(challenge_page.mouse.wheels), 0, "Should stop immediately without interacting")

        # Second call to same domain fails fast without opening any new tab
        second = await mgr.fetch_page("https://www.cake.me/jobs?q=data", scroll=True, post_load_wait_range=(0.0, 0.0))
        self.assertFalse(second.ok)
        self.assertTrue(second.blocked)
        self.assertEqual(len(fake_ctx.created_pages), 1)
        self.assertIn("cake.me", mgr.get_status()["activeCooldowns"])

        cleared = mgr.clear_cooldown("cake.me")
        self.assertEqual(cleared, ["cake.me"])
        self.assertEqual(mgr.get_status()["activeCooldowns"], {})


class TestScraperFallbacksAndServerLifespan(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        http_104.reset_104_session()
        browser_manager.set_active_browser_manager(None)

    def tearDown(self) -> None:
        http_104.reset_104_session()
        browser_manager.set_active_browser_manager(None)

    async def test_104_403_falls_back_to_playwright_xhr_interception(self) -> None:
        intercepted_payload = {
            "data": {
                "jobNo": 12308060,
                "header": {"custName": "PlaywrightCo", "jobName": "Staff Data Engineer", "analysisType": 1},
                "jobDetail": {
                    "salary": "年薪 1,800,000元",
                    "addressRegion": "台北市信義區",
                    "jobDescription": "<p>Build distributed streaming pipelines with Python and Kafka.</p>",
                },
                "condition": {"workExp": "5年以上"},
                "welfare": {},
            }
        }
        fake_page = _FakePage(
            title="Staff Data Engineer | 104人力銀行",
            emitted_responses=[
                _FakeResponse(
                    "https://www.104.com.tw/job/ajax/content/7bsyk",
                    status=200,
                    json_data=intercepted_payload,
                )
            ],
        )
        fake_ctx = _FakeContext(
            pages=[fake_page],
            api_responses=[_FakeResponse("https://www.104.com.tw/job/ajax/content/7bsyk", status=403)],
        )
        mgr = browser_manager.BrowserManager(nav_delay_range=(0.0, 0.0))
        mgr._context = fake_ctx

        session = http_104.get_104_session()
        await session.client.aclose()
        session.client = httpx.AsyncClient(transport=httpx.MockTransport(lambda req: httpx.Response(403, text="Blocked")))

        with (
            patch.object(http_104, "JITTER_RANGE", (0.0, 0.0)),
            patch.object(http_104.asyncio, "sleep", AsyncMock()),
        ):
            res = await job_fetcher.fetch_104_job("7bsyk", include_analysis=False, browser_manager=mgr)

        self.assertTrue(res["ok"])
        self.assertEqual(res["company"], "PlaywrightCo")
        self.assertEqual(res["role"], "Staff Data Engineer")
        self.assertEqual(res["fetchedVia"], "playwright_intercept")
        self.assertTrue(fake_page.closed)

    async def test_104_in_page_fetch_recovers_recruiter_activity_when_xhr_not_intercepted(self) -> None:
        payload = {
            "data": {
                "jobNo": 12308060,
                "header": {
                    "custName": "ActiveHireCo",
                    "jobName": "AI Automation Engineer",
                    "appearDate": "2026/12/07",
                    "hasHrBehavior": True,
                },
                "interactionRecord": {
                    "lastProcessedResumeDesc": "",
                    "lastCustReplyDesc": "4 天內聯絡過求職者",
                },
                "jobDetail": {"salary": "待遇面議", "addressRegion": "台北市內湖區", "jobDescription": "<p>RAG & Python</p>"},
                "condition": {},
                "welfare": {},
            }
        }
        fake_page = _FakePage(title="AI Automation Engineer | 104人力銀行")
        fake_page.evaluate = AsyncMock(return_value={"status": 200, "text": json.dumps(payload)})  # type: ignore[attr-defined]
        fake_ctx = _FakeContext(
            pages=[fake_page],
            api_responses=[_FakeResponse("https://www.104.com.tw/job/ajax/content/97658", status=403)],
        )
        mgr = browser_manager.BrowserManager(nav_delay_range=(0.0, 0.0))
        mgr._context = fake_ctx

        session = http_104.get_104_session()
        await session.client.aclose()
        session.client = httpx.AsyncClient(transport=httpx.MockTransport(lambda req: httpx.Response(403, text="Blocked")))

        with (
            patch.object(http_104, "JITTER_RANGE", (0.0, 0.0)),
            patch.object(http_104.asyncio, "sleep", AsyncMock()),
        ):
            res = await job_fetcher.fetch_104_job("97658", include_analysis=False, browser_manager=mgr)

        self.assertTrue(res["ok"])
        self.assertEqual(res["fetchedVia"], "playwright_fetch")
        self.assertEqual(res["updatedDate"], "2026-12-07")
        self.assertEqual(res["recruiterActivity"]["signals"], ["4 天內聯絡過求職者", "徵才行為活躍"])
        self.assertEqual(res["recruiterActivity"]["recencyHours"], 96.0)
        self.assertTrue(fake_page.closed)

    async def test_cake_and_generic_spa_fall_back_to_playwright(self) -> None:
        cake_next = {
            "props": {
                "pageProps": {
                    "job": {
                        "title": "Senior ML Engineer",
                        "description": "<p>Build LLM agents and RAG systems in production.</p>",
                        "requirements": "<p>Python, PyTorch, SQL</p>",
                        "page": {"name": "CakeStartup"},
                        "location_list": ["Taipei, Taiwan"],
                    }
                }
            }
        }
        cake_html = f'<html><script id="__NEXT_DATA__" type="application/json">{json.dumps(cake_next)}</script></html>'
        spa_html = (
            "<html><head><title>Platform Engineer</title></head><body>"
            "<main><h1>Platform Engineer</h1><p>"
            + ("Design scalable Kubernetes and data pipelines across Taiwan and APAC teams. " * 6)
            + "</p></main></body></html>"
        )
        fake_ctx = _FakeContext(
            pages=[
                _FakePage(title="Senior ML Engineer | Cake", html=cake_html),
                _FakePage(title="Platform Engineer", html=spa_html),
            ]
        )
        mgr = browser_manager.BrowserManager(nav_delay_range=(0.0, 0.0))
        mgr._context = fake_ctx

        # 1) Cake bare HTTP gets Cloudflare 403 -> Playwright loads __NEXT_DATA__
        cake_403 = httpx.Response(403, headers={"cf-mitigated": "challenge"}, text="Just a moment...")
        with patch.object(job_fetcher.httpx, "AsyncClient") as mock_client_cls:
            mock_client = AsyncMock()
            mock_client.get = AsyncMock(return_value=cake_403)
            mock_client_cls.return_value.__aenter__.return_value = mock_client
            cake_res = await job_fetcher.fetch_cake_job(
                "https://www.cake.me/companies/cakestartup/jobs/ml-eng",
                browser_manager=mgr,
            )

        self.assertTrue(cake_res["ok"])
        self.assertEqual(cake_res["company"], "CakeStartup")
        self.assertEqual(cake_res["role"], "Senior ML Engineer")
        self.assertEqual(cake_res["fetchedVia"], "playwright")

        # 2) Generic SPA returns sparse HTML shell -> Playwright renders full JD
        sparse_http = httpx.Response(
            200,
            text="<html><head><title>Careers</title></head><body><div id='root'>Loading...</div></body></html>",
            request=httpx.Request("GET", "https://careers.example.com/jobs/42"),
        )
        with patch.object(job_fetcher.httpx, "AsyncClient") as mock_client_cls:
            mock_client = AsyncMock()
            mock_client.get = AsyncMock(return_value=sparse_http)
            mock_client_cls.return_value.__aenter__.return_value = mock_client
            spa_res = await job_fetcher.fetch_generic_html_job(
                "https://careers.example.com/jobs/42",
                browser_manager=mgr,
            )

        self.assertTrue(spa_res["ok"])
        self.assertEqual(spa_res["fetchedVia"], "playwright")
        self.assertIn("Kubernetes", spa_res["jdText"])
        self.assertNotIn("warning", spa_res)

    async def test_search_cake_falls_back_to_playwright_on_403(self) -> None:
        cake_next = {
            "props": {
                "pageProps": {
                    "jobs": [
                        {
                            "title": "AI Data Engineer",
                            "path": "ai-data-eng",
                            "page": {"name": "CakeAI", "path": "cakeai"},
                            "location_list": ["Taipei, Taiwan"],
                            "tag_list": ["Python", "RAG"],
                        }
                    ]
                }
            }
        }
        cake_html = f'<html><script id="__NEXT_DATA__" type="application/json">{json.dumps(cake_next)}</script></html>'
        fake_ctx = _FakeContext(pages=[_FakePage(title="Cake Jobs", html=cake_html)])
        mgr = browser_manager.BrowserManager(nav_delay_range=(0.0, 0.0))
        mgr._context = fake_ctx

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(
                lambda req: httpx.Response(403, headers={"cf-mitigated": "challenge"}, text="Just a moment...")
            )
        ) as mock_client:
            items = await job_finder.search_cake(
                mock_client,
                keywords=["AI Data Engineer"],
                location="Taipei",
                browser_manager=mgr,
            )

        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["company"], "CakeAI")
        self.assertEqual(items[0]["link"], "https://www.cake.me/companies/cakeai/jobs/ai-data-eng")

    async def test_server_lifespan_and_browser_tools(self) -> None:
        fake_ctx = _FakeContext()
        fake_mgr = browser_manager.BrowserManager(nav_delay_range=(0.0, 0.0))

        async def _fake_start() -> _FakeContext:
            fake_mgr._context = fake_ctx
            return fake_ctx

        async def _fake_stop() -> None:
            fake_mgr._context = None
            await fake_ctx.close()

        fake_mgr.start = _fake_start  # type: ignore[method-assign]
        fake_mgr.stop = _fake_stop  # type: ignore[method-assign]

        with patch.object(server.BrowserManager, "from_env", return_value=fake_mgr):
            async with server.app_lifespan(server.mcp) as app_ctx:
                self.assertIsInstance(app_ctx, server.AppContext)
                self.assertIs(app_ctx.browser_manager, fake_mgr)
                self.assertIs(app_ctx.browser_context, fake_ctx)
                self.assertIs(browser_manager.get_active_browser_manager(), fake_mgr)

                status = server.get_browser_status()
                self.assertTrue(status["ok"])
                self.assertTrue(status["running"])

                fake_mgr.trigger_cooldown("104.com.tw", "test 403", duration_seconds=120.0)
                cleared = server.clear_browser_cooldown("104.com.tw")
                self.assertTrue(cleared["ok"])
                self.assertEqual(cleared["cleared"], ["104.com.tw"])

                fake_mgr.trigger_cooldown("104.com.tw", "test 403", duration_seconds=120.0)
                fake_ctx.pages = [_FakePage(title="104"), _FakePage(title="Cake")]
                warmup = await server.warmup_browser(
                    urls=["https://www.104.com.tw", "https://www.cake.me/jobs"],
                    clear_cooldowns=True,
                )
                self.assertTrue(warmup["ok"])
                self.assertFalse(warmup["headless"])
                self.assertEqual(warmup["openedUrls"], ["https://www.104.com.tw", "https://www.cake.me/jobs"])
                self.assertEqual(warmup["clearedCooldowns"], ["104.com.tw"])

                switched = await server.set_browser_mode(headless=True)
                self.assertTrue(switched["ok"])
                self.assertTrue(switched["headless"])

        self.assertTrue(fake_ctx.closed)
        self.assertIsNone(browser_manager.get_active_browser_manager())

        tool_names = {t.name for t in server.mcp._tool_manager.list_tools()}
        self.assertIn("get_browser_status", tool_names)
        self.assertIn("clear_browser_cooldown", tool_names)
        self.assertIn("warmup_browser", tool_names)
        self.assertIn("set_browser_mode", tool_names)


if __name__ == "__main__":
    unittest.main()
