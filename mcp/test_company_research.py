"""Offline unit tests for company_research, 104 company profile parsing, and tailoring integration."""

from __future__ import annotations

import unittest
from unittest.mock import AsyncMock, patch

import httpx

import company_research
import http_104
import server
from browser_manager import BrowserFetchResult, BrowserManager


class TestCompanyResearchHelpers(unittest.TestCase):
    def test_url_safety_and_104_cust_no_extraction(self) -> None:
        self.assertEqual(company_research.normalize_public_http_url("www.voca.com.tw"), "https://www.voca.com.tw")
        self.assertEqual(company_research.normalize_public_http_url("http://www.voca.com.tw/about"), "http://www.voca.com.tw/about")
        self.assertEqual(company_research.normalize_public_http_url("http://localhost:8080"), "")
        self.assertEqual(company_research.normalize_public_http_url("http://127.0.0.1/admin"), "")
        self.assertEqual(company_research.normalize_public_http_url("http://192.168.1.5"), "")
        self.assertEqual(company_research.normalize_public_http_url("file:///etc/passwd"), "")

        self.assertEqual(company_research.extract_104_cust_no("https://www.104.com.tw/company/18p76wug?jobsource=checkc"), "18p76wug")
        self.assertIsNone(company_research.extract_104_cust_no("https://www.104.com.tw/job/97658"))

        self.assertEqual(company_research._derive_website_from_job_url("https://www.104.com.tw/job/97658"), "")
        self.assertEqual(company_research._derive_website_from_job_url("https://job-boards.greenhouse.io/appier/jobs/1"), "")
        self.assertEqual(company_research._derive_website_from_job_url("https://acme.example.com/careers/data-eng"), "https://acme.example.com/")

    def test_pick_company_subpages_prioritizes_products_and_about_and_skips_noise(self) -> None:
        html = """
        <html><body>
          <a href="/login">登入</a>
          <a href="/privacy">隱私權政策</a>
          <a href="/careers">人才招募</a>
          <a href="/brochure.pdf">產品手冊 PDF</a>
          <a href="https://external.example.org/products">外部連結</a>
          <a href="/products">主要產品</a>
          <a href="/products/item/detail/123">單一商品頁</a>
          <a href="/about">關於我們</a>
          <a href="/technology/ai">AI 技術</a>
        </body></html>
        """
        picked = company_research._pick_company_subpages("https://www.voca.com.tw/", html, max_subpages=2)
        self.assertEqual(len(picked), 2)
        self.assertEqual(picked[0], ("products_or_solutions", "https://www.voca.com.tw/products"))
        self.assertEqual(picked[1], ("about_or_tech", "https://www.voca.com.tw/about"))

    def test_suggested_queries_strip_legal_suffix(self) -> None:
        queries = company_research.build_company_web_search_queries("定曜科技股份有限公司", role="AI 應用工程師")
        self.assertEqual(len(queries), 3)
        self.assertTrue(all('"定曜科技"' in q for q in queries))


class TestCompanyResearchAsyncFlows(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        http_104.reset_104_session()

    def tearDown(self) -> None:
        http_104.reset_104_session()

    async def test_research_company_from_104_job_and_official_website(self) -> None:
        job_payload = {
            "data": {
                "custNo": "18p76wug",
                "industry": "家用電器製造業",
                "employees": "97人",
                "header": {
                    "custName": "定曜科技股份有限公司",
                    "custUrl": "https://www.104.com.tw/company/18p76wug",
                    "jobName": "AI 應用工程師",
                    "appearDate": "2026/12/07",
                },
                "jobDetail": {"jobDescription": "<p>Build VOCA AI assistant</p>", "salary": "面議"},
                "condition": {},
                "welfare": {},
            }
        }
        company_payload = {
            "data": {
                "custName": "定曜科技股份有限公司",
                "custNo": "18p76wug",
                "industryDesc": "家用電器製造業",
                "indcat": "生活科技智能家電產品之研發/製造/銷售",
                "empNo": "97人",
                "capital": "2626萬元",
                "custLink": "http://www.voca.com.tw",
                "profile": "<p>專注於智慧瞬熱飲水機與生活科技產品研發。</p>",
                "product": "<p>VOCA 頂級瞬熱飲水機、智慧淨水系統與售後數位服務。</p>",
                "management": "以創新為核心價值",
            }
        }

        def handler_104(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/job/ajax/content/97658":
                return httpx.Response(200, json=job_payload)
            if request.url.path == "/api/companies/18p76wug/content":
                return httpx.Response(200, json=company_payload)
            return httpx.Response(404, text="Not Found")

        home_html = (
            "<html><head><title>VOCA 水新鮮</title>"
            "<meta name='description' content='VOCA 頂級瞬熱飲水機官方網站'></head>"
            "<body><main>"
            + ("VOCA 專注於無儲水桶頂級瞬熱飲水機、智慧溫控模組與全台售後安裝維護體系。" * 8)
            + "<a href='/products'>核心產品</a><a href='/about'>關於定曜</a>"
            "</main></body></html>"
        )
        prod_html = (
            "<html><head><title>VOCA 產品系列</title></head><body><main>"
            + ("旗艦機型 TX1 / TCX 支援即時溫控、濾芯壽命提醒與企業飲水方案。" * 4)
            + "</main></body></html>"
        )
        about_html = (
            "<html><head><title>關於定曜</title></head><body><main>"
            + ("定曜科技結合硬體研發與 AI 智慧客服、ERP/CRM 流程自動化。" * 4)
            + "</main></body></html>"
        )

        async def mock_site_get(url: str, **kwargs):
            req = httpx.Request("GET", url)
            if url.rstrip("/").endswith("/products"):
                return httpx.Response(200, text=prod_html, request=req)
            if url.rstrip("/").endswith("/about"):
                return httpx.Response(200, text=about_html, request=req)
            return httpx.Response(200, text=home_html, request=req)

        session = http_104.get_104_session()
        await session.client.aclose()
        session.client = httpx.AsyncClient(transport=httpx.MockTransport(handler_104))

        mock_http_client = AsyncMock()
        mock_http_client.get = AsyncMock(side_effect=mock_site_get)

        with (
            patch.object(http_104, "JITTER_RANGE", (0.0, 0.0)),
            patch.object(company_research.httpx, "AsyncClient") as mock_client_cls,
        ):
            mock_client_cls.return_value.__aenter__.return_value = mock_http_client
            res = await company_research.research_company_profile(job_url="https://www.104.com.tw/job/97658")

        self.assertTrue(res["ok"])
        self.assertEqual(res["company"], "定曜科技股份有限公司")
        self.assertEqual(res["officialWebsite"], "http://www.voca.com.tw")
        self.assertEqual(res["sourcesUsed"], ["104_company_profile", "official_website"])
        self.assertIn("VOCA", res["company104"]["products"])
        self.assertEqual(res["websiteResearch"]["pagesFetched"], 3)
        self.assertEqual(res["websiteResearch"]["pages"][1]["category"], "products_or_solutions")
        self.assertEqual(res["websiteResearch"]["pages"][2]["category"], "about_or_tech")
        self.assertTrue(res["suggestedWebQueries"])

    async def test_official_website_sparse_spa_falls_back_to_playwright(self) -> None:
        sparse_resp = httpx.Response(
            200,
            text="<html><head><title>App</title></head><body><div id='root'></div></body></html>",
            request=httpx.Request("GET", "https://spa.example.com/"),
        )
        mock_http_client = AsyncMock()
        mock_http_client.get = AsyncMock(return_value=sparse_resp)

        mgr = BrowserManager(nav_delay_range=(0.0, 0.0))
        mgr.fetch_page = AsyncMock(  # type: ignore[method-assign]
            return_value=BrowserFetchResult(
                ok=True,
                url="https://spa.example.com/",
                final_url="https://spa.example.com/",
                status_code=200,
                title="SpaAI Platform",
                html=(
                    "<html><head><title>SpaAI Platform</title></head><body><main>"
                    + ("SpaAI builds enterprise RAG search and real-time analytics pipelines for fintech. " * 6)
                    + "</main></body></html>"
                ),
            )
        )

        with patch.object(company_research.httpx, "AsyncClient") as mock_client_cls:
            mock_client_cls.return_value.__aenter__.return_value = mock_http_client
            res = await company_research.fetch_official_website_summary(
                "https://spa.example.com/",
                max_subpages=0,
                browser_manager=mgr,
            )

        self.assertTrue(res["ok"])
        self.assertEqual(res["fetchedVia"], "playwright")
        self.assertIn("enterprise RAG search", res["pages"][0]["excerpt"])

    async def test_server_tools_tailoring_context_and_prompt_integration(self) -> None:
        tool_names = {t.name for t in server.mcp._tool_manager.list_tools()}
        self.assertIn("research_company", tool_names)

        prompt = server.tailor_for_job("https://www.104.com.tw/job/97658")
        self.assertIn("include_company_research=True", prompt)
        self.assertIn("Google / Web Search", prompt)
        self.assertIn("research_company", prompt)

        fake_client = AsyncMock()
        fake_client.lookup_job = AsyncMock(
            return_value={
                "ok": True,
                "found": True,
                "record": {
                    "rowIndex": 12,
                    "company": "定曜科技股份有限公司",
                    "role": "AI 應用工程師",
                    "link": "https://www.104.com.tw/job/97658",
                    "jdSummary": "Python RAG RPA",
                },
            }
        )
        mock_live = AsyncMock(return_value={"ok": True, "closed": False, "custNo": "18p76wug", "jdText": "Full JD"})
        mock_research = AsyncMock(return_value={"ok": True, "company": "定曜科技股份有限公司", "sourcesUsed": ["104_company_profile"]})

        with (
            patch.object(server, "_get_client", return_value=fake_client),
            patch.object(server, "fetch_job_posting_from_web", mock_live),
            patch.object(server, "research_company_profile", mock_research),
        ):
            bundle = await server.get_tailoring_context(
                "https://www.104.com.tw/job/97658",
                refresh_jd=True,
                include_company_research=True,
            )

        self.assertTrue(bundle["ok"])
        self.assertIn("companyResearch", bundle)
        mock_research.assert_awaited_once()
        self.assertEqual(mock_research.await_args.kwargs["cust_no_104"], "18p76wug")


if __name__ == "__main__":
    unittest.main()
