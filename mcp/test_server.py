"""Offline unit tests for the Job Application Tracker MCP server and job_finder."""

from __future__ import annotations

import asyncio
import json
import unittest
from unittest.mock import AsyncMock, patch

import httpx

import http_104
import job_fetcher
import job_finder
import server
from job_fetcher import (
    _find_cake_job_detail,
    _parse_workday_cxs_url,
    compute_score_and_tier,
    extract_104_recruiter_activity,
    normalize_job_url,
)


class TestMCPServer(unittest.TestCase):
    def test_tools_resources_prompts_registered(self) -> None:
        tool_names = {t.name for t in server.mcp._tool_manager.list_tools()}
        expected_tools = {
            "get_candidate_profile",
            "get_candidate_docs",
            "sync_candidate_profile",
            "get_scoring_rubric",
            "get_search_config",
            "find_jobs",
            "compute_score_preview",
            "fetch_job_posting",
            "fetch_job_postings_batch",
            "get_browser_status",
            "clear_browser_cooldown",
            "warmup_browser",
            "set_browser_mode",
            "list_jobs",
            "lookup_job",
            "save_job",
            "batch_upsert_jobs",
            "batch_update_status",
            "research_company",
            "record_company_health_check",
            "get_tailoring_context",
            "save_confirmed_evidence",
            "save_tailoring_draft",
            "record_tailoring_result",
        }
        self.assertTrue(expected_tools.issubset(tool_names), f"Missing tools: {expected_tools - tool_names}")

        uris = {str(r.uri) for r in server.mcp._resource_manager.list_resources()}
        self.assertIn("tracker://profile", uris)
        self.assertIn("tracker://rubric", uris)
        self.assertIn("tracker://search", uris)
        self.assertIn("tracker://cover-letter-voice", uris)
        self.assertIn("tracker://evidence-bank", uris)

        prompt_names = {p.name for p in server.mcp._prompt_manager.list_prompts()}
        self.assertIn("evaluate_job_url", prompt_names)
        self.assertIn("company_health_check", prompt_names)
        self.assertIn("score_unscored_jobs", prompt_names)
        self.assertIn("discover_and_score_jobs", prompt_names)
        self.assertIn("interview_resume_evidence", prompt_names)
        self.assertIn("tailor_for_job", prompt_names)
        self.assertIn("sync_resume_to_profile", prompt_names)

    def test_profile_rubric_and_search_config_load(self) -> None:
        profile = server.get_candidate_profile()
        rubric = server.get_scoring_rubric()
        search_cfg = server.get_search_config()
        self.assertGreater(len(profile), 50)
        self.assertIn("scoreComp", rubric)
        self.assertIn("Tier S", rubric)
        self.assertIn("presets", search_cfg)
        self.assertIn("taiwan_data_ai", search_cfg["presets"])

    def test_resolve_search_params_preset_and_overrides(self) -> None:
        default_params = server._resolve_search_params()
        self.assertEqual(default_params["preset_used"], "taiwan_data_ai")
        self.assertIn("104", default_params["sources"])
        self.assertTrue(default_params["keywords"])

        overridden = server._resolve_search_params(
            preset="target_companies",
            keywords=["Staff Data Engineer"],
            sources=["greenhouse"],
            exclude_companies=["BadCo"],
        )
        self.assertEqual(overridden["preset_used"], "target_companies")
        self.assertEqual(overridden["keywords"], ["Staff Data Engineer"])
        self.assertEqual(overridden["sources"], ["greenhouse"])
        self.assertIn("BadCo", overridden["exclude_companies"])

        with self.assertRaises(ValueError):
            server._resolve_search_params(preset="does_not_exist")

    def test_score_and_tier_formula(self) -> None:
        # 5*2 + 5*2 + 5 + 4 + 1 = 30 -> Tier S
        self.assertEqual(compute_score_and_tier(5, 5, 5, 4, 1), {"totalScore": 30, "tier": "Tier S"})
        # 4*2 + 4*2 + 4 + 3 + 0 = 23 -> Tier A
        self.assertEqual(compute_score_and_tier(4, 4, 4, 3, 0), {"totalScore": 23, "tier": "Tier A"})
        # Hard veto: scoreComp == 1 -> Tier C even if other scores high
        self.assertEqual(compute_score_and_tier(1, 5, 5, 5, 2), {"totalScore": 24, "tier": "Tier C"})
        # Cap: scoreTech == 2 -> Tier B even if total >= 22
        self.assertEqual(compute_score_and_tier(5, 2, 5, 5, 2), {"totalScore": 26, "tier": "Tier B"})

    def test_normalize_url(self) -> None:
        self.assertEqual(
            normalize_job_url("http://www.104.com.tw/job/7AbCd/?jobsource=hotjob_chr/"),
            "https://104.com.tw/job/7abcd",
        )

    def test_workday_cxs_url_parser(self) -> None:
        parsed = _parse_workday_cxs_url(
            "https://trendmicro.wd3.myworkdayjobs.com/en-US/External/job/Taipei/Senior-Data-Engineer_R001"
        )
        self.assertEqual(
            parsed,
            (
                "trendmicro.wd3.myworkdayjobs.com",
                "trendmicro",
                "External",
                "/job/Taipei/Senior-Data-Engineer_R001",
            ),
        )

    def test_cake_detail_extractor(self) -> None:
        next_data = {
            "props": {
                "pageProps": {
                    "job": {
                        "title": "Senior Data Engineer",
                        "description": "<p>Build pipelines</p>",
                        "requirements": "<p>Python, SQL</p>",
                        "page": {"name": "CoolStartup"},
                    }
                }
            }
        }
        detail = _find_cake_job_detail(next_data)
        self.assertIsNotNone(detail)
        assert detail is not None
        self.assertEqual(detail["title"], "Senior Data Engineer")

    def test_sanitize_record_validation(self) -> None:
        valid = server._sanitize_record(
            {
                "company": "TestCo",
                "role": "Data Engineer",
                "status": "Wishlist",
                "workMode": "Hybrid",
                "visa": "Local (TW)",
                "scoreComp": 4,
                "scoreTech": 5,
                "scoreLoc": 5,
                "scoreCult": 4,
                "qolMod": 1,
            }
        )
        self.assertEqual(valid["scoreComp"], 4)
        self.assertIn("lastSynced", valid)

        with_freshness = server._sanitize_record(
            {
                "company": "TestCo",
                "role": "AI Engineer",
                "status": "Declined",
                "postingFreshness": "2026-12-10｜2 天內聯絡過求職者｜徵才行為活躍",
                "companyHealth": "🟢 [總結] 穩定且口碑良好",
            }
        )
        self.assertEqual(with_freshness["status"], "Declined")
        self.assertEqual(with_freshness["postingFreshness"], "2026-12-10｜2 天內聯絡過求職者｜徵才行為活躍")
        self.assertEqual(with_freshness["companyHealth"], "🟢 [總結] 穩定且口碑良好")
        self.assertIn("Declined", server.VALID_STATUSES)
        self.assertIn("declined", server.tailoring._INACTIVE_STATUSES if hasattr(server, "tailoring") else __import__("tailoring")._INACTIVE_STATUSES)
        self.assertIn("Declined", __import__("job_applier").BLOCKED_EXISTING_STATUSES)

        with self.assertRaises(ValueError):
            server._sanitize_record({"status": "InvalidStatus"})
        with self.assertRaises(ValueError):
            server._sanitize_record({"scoreComp": 6})


class TestJobFinderParsersAndDedup(unittest.TestCase):
    def test_location_and_exclusion_helpers(self) -> None:
        self.assertTrue(job_finder._location_matches("Taipei, Taiwan", "Taipei"))
        self.assertTrue(job_finder._location_matches("新北市板橋區", "Taipei"))
        self.assertTrue(job_finder._location_matches("Taiwan (Remote)", "Taipei"))
        self.assertFalse(job_finder._location_matches("Kaohsiung, Taiwan", "Taipei"))
        self.assertFalse(job_finder._location_matches("Tokyo, Japan", "Taipei"))

        # Word boundary checks prevent false positives like "Chrome" matching "hr" or "APM" matching "pm"
        self.assertFalse(job_finder._matches_exclusion("Chrome Platform Data Engineer", ["hr", "pm"]))
        self.assertFalse(job_finder._matches_exclusion("APM Observability Engineer", ["pm"]))
        self.assertTrue(job_finder._matches_exclusion("Data Intern (Summer)", ["intern"]))
        self.assertTrue(job_finder._matches_exclusion("AI 數據分析實習生", ["實習"]))

    def test_parse_104_items(self) -> None:
        payload = {
            "data": {
                "list": [
                    {
                        "jobName": "Senior Data Engineer",
                        "custName": "Acme TW",
                        "link": {"job": "//www.104.com.tw/job/8abc1?jobsource=hotjob"},
                        "jobAddrNoDesc": "台北市信義區",
                        "salaryDesc": "年薪1,400,000~1,800,000元",
                        "appearDate": "20261207",
                        "remoteWorkType": 2,
                        "descSnippet": "Build Airflow pipelines",
                        "hasHrBehavior": True,
                        "interactionRecord": {
                            "lastProcessedResumeDesc": "",
                            "lastCustReplyDesc": "4 天內聯絡過求職者",
                        },
                    }
                ]
            }
        }
        items = job_finder._parse_104_items(payload, "Data Engineer")
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["link"], "https://www.104.com.tw/job/8abc1")
        self.assertEqual(items[0]["workMode"], "Hybrid")
        self.assertEqual(items[0]["postedDate"], "2026-12-07")
        act = items[0]["recruiterActivity"]
        self.assertTrue(act["hasRecentActivity"])
        self.assertEqual(act["lastCandidateContact"], "4 天內聯絡過求職者")
        self.assertTrue(act["activeHiringBehavior"])
        self.assertEqual(act["recencyHours"], 96.0)
        self.assertEqual(act["signals"], ["4 天內聯絡過求職者", "徵才行為活躍"])
        self.assertIn("4 天內聯絡過求職者", items[0]["snippet"])

    def test_104_recruiter_activity_isnew_and_ranking(self) -> None:
        a1 = extract_104_recruiter_activity({"lastProcessedResumeDesc": "10 小時前處理過履歷"}, False)
        self.assertEqual(a1["recencyHours"], 10.0)
        self.assertEqual(a1["signals"], ["10 小時前處理過履歷"])

        a2 = extract_104_recruiter_activity({}, True)
        self.assertIsNone(a2["recencyHours"])
        self.assertEqual(a2["signals"], ["徵才行為活躍"])

        a3 = extract_104_recruiter_activity({}, False)
        self.assertFalse(a3["hasRecentActivity"])
        self.assertEqual(a3["summary"], "")

        self.assertEqual(job_finder._resolve_104_isnew(None), "")
        self.assertEqual(job_finder._resolve_104_isnew(1), "0")
        self.assertEqual(job_finder._resolve_104_isnew(3), "3")
        self.assertEqual(job_finder._resolve_104_isnew(7), "7")
        self.assertEqual(job_finder._resolve_104_isnew(14), "14")
        self.assertEqual(job_finder._resolve_104_isnew(30), "30")

        sample = [
            {
                "title": "Silent Same-Day",
                "postedDate": "2026-12-12",
                "recruiterActivity": extract_104_recruiter_activity({}, False),
            },
            {
                "title": "Active Badge Same-Day",
                "postedDate": "2026-12-12",
                "recruiterActivity": extract_104_recruiter_activity({}, True),
            },
            {
                "title": "Reviewed 10h Ago Older Date",
                "postedDate": "2026-12-10",
                "recruiterActivity": extract_104_recruiter_activity({"lastProcessedResumeDesc": "10 小時前處理過履歷"}, False),
            },
            {
                "title": "Replied 3d Ago Same-Day",
                "postedDate": "2026-12-12",
                "recruiterActivity": extract_104_recruiter_activity({"lastCustReplyDesc": "3 天內聯絡過求職者"}, True),
            },
        ]

        # sort_by='date' + prioritize_active_recruiters=True keeps newer date first, but promotes active recruiters on same date
        by_date = job_finder._sort_104_items(sample, sort_by="date", prioritize_active_recruiters=True)
        self.assertEqual(
            [j["title"] for j in by_date],
            ["Replied 3d Ago Same-Day", "Active Badge Same-Day", "Silent Same-Day", "Reviewed 10h Ago Older Date"],
        )

        # sort_by='activity' puts most recently active recruiter strictly first regardless of appearDate
        by_act = job_finder._sort_104_items(sample, sort_by="activity", prioritize_active_recruiters=True)
        self.assertEqual(
            [j["title"] for j in by_act],
            ["Reviewed 10h Ago Older Date", "Replied 3d Ago Same-Day", "Active Badge Same-Day", "Silent Same-Day"],
        )

    def test_parse_greenhouse_and_workday_items(self) -> None:
        gh_payload = {
            "jobs": [
                {
                    "id": 123456,
                    "title": "Senior Data Platform Engineer",
                    "location": {"name": "Taipei, Taiwan"},
                    "departments": [{"name": "Data Engineering"}],
                    "updated_at": "2026-12-01T10:00:00Z",
                    "content": "<p>Hybrid role using Airflow and Python</p>",
                },
                {
                    "id": 999999,
                    "title": "Senior Data Engineer",
                    "location": {"name": "Tokyo, Japan"},
                    "departments": [{"name": "Engineering"}],
                    "content": "<p>Tokyo onsite</p>",
                },
            ]
        }
        gh_items = job_finder._parse_greenhouse_board_jobs(
            gh_payload,
            {"slug": "appier", "company": "Appier", "source": "Appier Careers"},
            ["Data Engineer"],
            "Taipei",
        )
        self.assertEqual(len(gh_items), 1)
        self.assertEqual(gh_items[0]["link"], "https://job-boards.greenhouse.io/appier/jobs/123456")
        self.assertEqual(gh_items[0]["source"], "Appier Careers")

        wd_payload = {
            "jobPostings": [
                {
                    "title": "Applied AI Engineer",
                    "externalPath": "/job/Taipei/Applied-AI-Engineer_R0042",
                    "locationsText": "Taipei, Taiwan",
                    "postedOn": "Posted 2 Days Ago",
                    "bulletFields": ["R0042", "Full time"],
                }
            ]
        }
        wd_items = job_finder._parse_workday_postings(
            wd_payload,
            {
                "host": "trendmicro.wd3.myworkdayjobs.com",
                "tenant": "trendmicro",
                "site": "External",
                "company": "TrendAI (Trend Micro)",
                "source": "Trend Micro Careers",
            },
            "AI Engineer",
            "Taipei",
        )
        self.assertEqual(len(wd_items), 1)
        self.assertEqual(
            wd_items[0]["link"],
            "https://trendmicro.wd3.myworkdayjobs.com/en-US/External/job/Taipei/Applied-AI-Engineer_R0042",
        )

    def test_parse_google_yourator_cake(self) -> None:
        google_html = (
            '<script>AF_initDataCallback({key: \'ds:1\', hash: \'1\', '
            'data:[[["12345678901234","Senior Data Engineer","https://www.google.com/about/careers/applications/apply",'
            '[["Taipei, Taiwan"]],"Google"]]], sideChannel: {}});</script>'
        )
        g_items = job_finder._extract_google_careers_from_html(google_html, "Data Engineer", "Taipei")
        self.assertEqual(len(g_items), 1)
        self.assertEqual(g_items[0]["company"], "Google")
        self.assertIn("12345678901234", g_items[0]["link"])

        yourator_payload = {
            "payload": {
                "hasMore": False,
                "jobs": [
                    {
                        "id": 42,
                        "name": "AI Engineer",
                        "path": "/companies/demo/jobs/42",
                        "location": "臺北市",
                        "company": {"brand": "DemoAI"},
                        "salary": {"display": "NT$ 1,400,000 - 1,800,000 / 年"},
                        "tags": ["Python", "LLM"],
                        "lastActiveAt": "2026-12-06T00:00:00Z",
                    }
                ],
            }
        }
        y_items = job_finder._parse_yourator_jobs(
            yourator_payload, ["AI Engineer"], "Taipei", "AI Engineer", require_keyword_filter=True
        )
        self.assertEqual(len(y_items), 1)
        self.assertEqual(y_items[0]["link"], "https://www.yourator.co/companies/demo/jobs/42")

        cake_next = {
            "props": {
                "pageProps": {
                    "jobs": [
                        {
                            "title": "Analytics Engineer",
                            "path": "analytics-eng-1",
                            "page": {"name": "CakeCo", "path": "cakeco"},
                            "location_list": ["Taipei, Taiwan"],
                            "salary_min": 1200000,
                            "salary_max": 1600000,
                            "salary_currency": "TWD",
                            "salary_type": "per_year",
                            "tag_list": ["dbt", "BigQuery"],
                        }
                    ]
                }
            }
        }
        cake_html = f'<html><script id="__NEXT_DATA__" type="application/json">{json.dumps(cake_next)}</script></html>'
        c_items = job_finder._extract_cake_jobs_from_html(cake_html, "Analytics Engineer", "Taipei")
        self.assertEqual(len(c_items), 1)
        self.assertEqual(c_items[0]["link"], "https://www.cake.me/companies/cakeco/jobs/analytics-eng-1")

    def test_merge_and_filter_dedup_and_partial_errors(self) -> None:
        raw_104 = [
            {
                "title": "Senior Data Engineer",
                "company": "TrackedCo",
                "location": "台北市",
                "workMode": "Hybrid",
                "salary": "面議",
                "link": "https://www.104.com.tw/job/already1",
                "source": "104",
                "sourceKey": "104",
                "postedDate": "2026-12-07",
                "snippet": "Airflow",
                "matchedKeyword": "Data Engineer",
            },
            {
                "title": "Data Engineer Intern",
                "company": "SkipInternCo",
                "location": "台北市",
                "workMode": "Onsite",
                "salary": "",
                "link": "https://www.104.com.tw/job/intern1",
                "source": "104",
                "sourceKey": "104",
                "postedDate": "2026-12-07",
                "snippet": "",
                "matchedKeyword": "Data Engineer",
            },
            {
                "title": "Applied AI Engineer",
                "company": "FreshCo",
                "location": "台北市",
                "workMode": "Hybrid",
                "salary": "NT$1.5M+",
                "link": "https://www.104.com.tw/job/fresh1",
                "source": "104",
                "sourceKey": "104",
                "postedDate": "2026-12-07",
                "snippet": "LLM + RAG",
                "matchedKeyword": "AI Engineer",
            },
            {
                "title": "Applied AI Engineer",
                "company": "FreshCo",
                "location": "台北市",
                "workMode": "Hybrid",
                "salary": "NT$1.5M+",
                "link": "https://104.com.tw/job/fresh1?ref=dup",
                "source": "104",
                "sourceKey": "104",
                "postedDate": "2026-12-07",
                "snippet": "LLM + RAG",
                "matchedKeyword": "Data Engineer",
            },
        ]

        res = job_finder._merge_and_filter_results(
            source_keys=["104", "greenhouse"],
            raw_outcomes=[raw_104, RuntimeError("network timeout")],
            clean_keywords=["Data Engineer", "AI Engineer"],
            norm_sources=["104", "greenhouse"],
            location="Taipei",
            exclude_title_keywords=["intern"],
            tracked_jobs=[
                {
                    "link": "https://104.com.tw/job/already1?ref=1",
                    "company": "TrackedCo",
                    "role": "Senior Data Engineer",
                    "status": "Applied",
                }
            ],
            exclude_tracked=True,
        )

        self.assertTrue(res["ok"])
        self.assertEqual(res["totalReturned"], 1)
        self.assertEqual(res["jobs"][0]["company"], "FreshCo")
        self.assertEqual(res["skippedAlreadyTracked"], 1)
        self.assertEqual(res["skippedExcluded"], 1)
        self.assertEqual(res["skippedDuplicates"], 1)
        self.assertIn("greenhouse", res["errors"])


class TestWorkdayAnd104Throttling(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        http_104.reset_104_session()

    def tearDown(self) -> None:
        http_104.reset_104_session()

    def test_104_throttling_defaults_and_retry_after_parser(self) -> None:
        self.assertEqual(http_104.MAX_CONCURRENT_104_REQUESTS, 1)
        self.assertGreaterEqual(http_104.JITTER_RANGE[0], 0.5)
        self.assertGreaterEqual(http_104.WARMUP_COOLDOWN_SECONDS, 10.0)
        self.assertEqual(job_finder._parse_retry_after_seconds("4"), 4.0)
        self.assertIsNone(job_finder._parse_retry_after_seconds("not-a-date"))
        self.assertEqual(job_finder._compute_workday_backoff(0, retry_after="5"), 5.0)
        self.assertEqual(
            job_finder._compute_workday_backoff(0, retry_after="999"),
            job_finder.WORKDAY_RETRY_AFTER_MAX_SECONDS,
        )

    async def test_search_workday_retries_429_with_retry_after_and_dedupes_keywords(self) -> None:
        attempts = 0
        seen_queries: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal attempts
            attempts += 1
            body = json.loads(request.content.decode("utf-8"))
            seen_queries.append(body["searchText"])
            if attempts == 1:
                return httpx.Response(429, headers={"Retry-After": "3"}, text="Too Many Requests")
            return httpx.Response(
                200,
                json={
                    "jobPostings": [
                        {
                            "title": "Senior Data Engineer",
                            "externalPath": "/job/Taipei/Senior-Data-Engineer_R101",
                            "locationsText": "Taipei, Taiwan",
                            "postedOn": "Posted Today",
                            "bulletFields": ["R101"],
                        }
                    ]
                },
            )

        sleep_mock = AsyncMock()
        with (
            patch.object(job_finder.asyncio, "sleep", sleep_mock),
            patch.object(job_finder, "WORKDAY_REQUEST_DELAY_RANGE", (0.0, 0.0)),
        ):
            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as mock_client:
                items = await job_finder.search_workday(
                    mock_client,
                    keywords=["Data Engineer", "data engineer"],
                    location="Taipei",
                )

        self.assertEqual(len(items), 1)
        self.assertEqual(attempts, 2)
        self.assertEqual(seen_queries, ["Data Engineer", "Data Engineer"])
        sleep_mock.assert_awaited_once_with(3.0)

    async def test_search_workday_returns_partial_results_when_later_keyword_429s(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content.decode("utf-8"))
            if body["searchText"] == "Data Engineer":
                return httpx.Response(
                    200,
                    json={
                        "jobPostings": [
                            {
                                "title": "Data Engineer",
                                "externalPath": "/job/Taipei/Data-Engineer_R201",
                                "locationsText": "Taipei, Taiwan",
                                "postedOn": "Posted Today",
                                "bulletFields": ["R201"],
                            }
                        ]
                    },
                )
            return httpx.Response(429, text="Too Many Requests")

        sleep_mock = AsyncMock()
        with (
            patch.object(job_finder.asyncio, "sleep", sleep_mock),
            patch.object(job_finder, "WORKDAY_REQUEST_DELAY_RANGE", (1.0, 1.0)),
            patch.object(job_finder, "WORKDAY_MAX_RETRIES", 1),
        ):
            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as mock_client:
                items = await job_finder.search_workday(
                    mock_client,
                    keywords=["Data Engineer", "AI Engineer"],
                    location="Taipei",
                )

        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["title"], "Data Engineer")
        # Inter-request delay before 2nd keyword + 1 retry backoff
        self.assertEqual(sleep_mock.await_count, 2)

    async def test_search_workday_raises_clear_429_error_when_nothing_collected(self) -> None:
        sleep_mock = AsyncMock()
        with (
            patch.object(job_finder.asyncio, "sleep", sleep_mock),
            patch.object(job_finder, "WORKDAY_MAX_RETRIES", 1),
            patch.object(job_finder, "WORKDAY_REQUEST_DELAY_RANGE", (0.0, 0.0)),
        ):
            async with httpx.AsyncClient(
                transport=httpx.MockTransport(lambda req: httpx.Response(429, text="Too Many Requests"))
            ) as mock_client:
                with self.assertRaises(RuntimeError) as ctx:
                    await job_finder.search_workday(mock_client, keywords=["Data Engineer"], location="Taipei")

        self.assertIn("429", str(ctx.exception))
        sleep_mock.assert_awaited_once()

    async def test_search_104_returns_partial_results_on_later_keyword_403(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/jobs/search/api/jobs":
                kw = request.url.params.get("keyword")
                if kw == "Data Engineer":
                    return httpx.Response(
                        200,
                        json={
                            "data": {
                                "list": [
                                    {
                                        "jobName": "Data Engineer",
                                        "custName": "GoodCo",
                                        "link": {"job": "//www.104.com.tw/job/9abc1"},
                                        "jobAddrNoDesc": "台北市內湖區",
                                        "salaryDesc": "待遇面議",
                                        "appearDate": "20261209",
                                    }
                                ]
                            }
                        },
                    )
                return httpx.Response(403, text="Cloudflare 403")
            return httpx.Response(403, text="Cloudflare 403")

        with (
            patch.object(http_104, "JITTER_RANGE", (0.0, 0.0)),
            patch.object(http_104.asyncio, "sleep", AsyncMock()),
            patch.object(job_finder, "SEARCH_104_DELAY_RANGE", (0.0, 0.0)),
        ):
            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as mock_client:
                items = await job_finder.search_104(
                    mock_client,
                    keywords=["Data Engineer", "AI Engineer"],
                    max_results=10,
                )

        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["company"], "GoodCo")

    async def test_search_104_passes_isnew_param_and_referer_and_filters_stale_merged(self) -> None:
        seen_params: list[dict[str, str]] = []
        seen_referers: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen_params.append(dict(request.url.params))
            seen_referers.append(request.headers.get("referer", ""))
            return httpx.Response(
                200,
                json={
                    "data": {
                        "list": [
                            {
                                "jobName": "Silent Job",
                                "custName": "QuietCo",
                                "link": {"job": "//www.104.com.tw/job/quiet1"},
                                "appearDate": "20261212",
                                "hasHrBehavior": False,
                                "interactionRecord": {},
                            },
                            {
                                "jobName": "Hot Active Job",
                                "custName": "ActiveCo",
                                "link": {"job": "//www.104.com.tw/job/active1"},
                                "appearDate": "20261212",
                                "hasHrBehavior": True,
                                "interactionRecord": {"lastProcessedResumeDesc": "18 小時前處理過履歷"},
                            },
                        ]
                    }
                },
            )

        with (
            patch.object(http_104, "JITTER_RANGE", (0.0, 0.0)),
            patch.object(http_104.asyncio, "sleep", AsyncMock()),
            patch.object(job_finder, "SEARCH_104_DELAY_RANGE", (0.0, 0.0)),
        ):
            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as mock_client:
                items = await job_finder.search_104(
                    mock_client,
                    keywords=["Data Engineer"],
                    location="Taipei",
                    sort_by="date",
                    updated_within_days=7,
                    prioritize_active_recruiters=True,
                )

        self.assertEqual(seen_params[0].get("isnew"), "7")
        self.assertIn("isnew=7", seen_referers[0])
        self.assertEqual([i["company"] for i in items], ["ActiveCo", "QuietCo"])

        # _merge_and_filter_results drops stale ISO dates older than updated_within_days while keeping relative/blank dates
        merged = job_finder._merge_and_filter_results(
            source_keys=["greenhouse"],
            raw_outcomes=[
                [
                    {"title": "Old Role", "company": "OldCo", "link": "https://job-boards.greenhouse.io/a/jobs/1", "postedDate": "2020-01-01"},
                    {"title": "Undated Role", "company": "Google", "link": "https://www.google.com/about/careers/applications/jobs/results/1", "postedDate": ""},
                ]
            ],
            clean_keywords=["Data Engineer"],
            norm_sources=["greenhouse"],
            location="Taipei",
            updated_within_days=7,
        )
        self.assertEqual(merged["skippedStale"], 1)
        self.assertEqual([j["company"] for j in merged["jobs"]], ["Google"])

    def test_parse_yourator_html_job_full_sections(self) -> None:
        html = """
        <!doctype html>
        <html lang="zh-TW">
          <body>
            <section class="basic-info row">
              <div class="basic-info__title"><h1>Generative AI Engineer / 生成式AI工程師</h1></div>
              <div class="basic-info__title--subtitle"><h4><a href="/companies/pic-net">統一資訊股份有限公司</a></h4></div>
              <div class="basic-info__icons">
                <div class="basic-info__icon basic-info__icon--type"><p class="basic-info__job_type"><a href="/jobs">正職</a></p></div>
                <div class="basic-info__icon basic-info__icon--location"><p class="basic-info__address"><a href="/jobs">台灣 臺北市</a></p></div>
                <div class="basic-info__icon basic-info__icon--location"><p class="basic-info__address">台北市內湖區瑞光路581號</p></div>
                <div class="basic-info__icon basic-info__icon--last_updated_at"><p>最近更新於 2026-12-11</p></div>
              </div>
            </section>
            <section class="job-description">
              <div class="job__content">
                <div>
                  <h2 class="job-heading">工作內容</h2>
                  <section class="content__area"><p>Build LLM agents and RAG pipelines.</p></section>
                </div>
                <div>
                  <h2 class="job-heading">條件要求</h2>
                  <section class="content__area"><p>Python, FastAPI, LangGraph, hybrid work supported.</p></section>
                </div>
                <div>
                  <h2 class="job-heading">員工福利</h2>
                  <section class="content__area"><p>彈性工時與年終獎金</p></section>
                </div>
                <div>
                  <h2 class="job-heading">薪資範圍</h2>
                  <section class="content__area">面議（經常性薪資達4萬元）</section>
                </div>
              </div>
            </section>
          </body>
        </html>
        """
        parsed = job_fetcher._parse_yourator_html_job(
            "https://www.yourator.co/companies/pic-net/jobs/48893/check_resume",
            html,
        )
        self.assertTrue(parsed["ok"])
        self.assertEqual(parsed["source"], "Yourator")
        self.assertEqual(parsed["link"], "https://www.yourator.co/companies/pic-net/jobs/48893")
        self.assertEqual(parsed["company"], "統一資訊股份有限公司")
        self.assertEqual(parsed["role"], "Generative AI Engineer / 生成式AI工程師")
        self.assertEqual(parsed["location"], "台灣 臺北市 · 台北市內湖區瑞光路581號")
        self.assertEqual(parsed["rawSalary"], "面議（經常性薪資達4萬元）")
        self.assertEqual(parsed["region"], "TW")
        self.assertEqual(parsed["visa"], "Local (TW)")
        self.assertEqual(parsed["workMode"], "Hybrid")
        self.assertIn("【工作內容】", parsed["jdText"])
        self.assertIn("【條件要求】", parsed["jdText"])
        self.assertIn("LangGraph", parsed["jdText"])
        self.assertIn("【員工福利】", parsed["jdText"])
        self.assertIn("【薪資範圍】", parsed["jdText"])


if __name__ == "__main__":
    unittest.main()
