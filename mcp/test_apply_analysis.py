"""Offline unit tests for 104 apply analysis, shared http_104 session/warmup lock, and batch fetching."""

from __future__ import annotations

import asyncio
import inspect
import json
import unittest
from typing import Any
from unittest.mock import patch

import httpx

import apply_analysis
import http_104
import job_fetcher
import job_finder
import server


class TestApplyAnalysisSolverAndNormalizer(unittest.TestCase):
    def test_extract_job_id_and_slug_to_job_no(self) -> None:
        self.assertEqual(apply_analysis.extract_104_job_id("https://www.104.com.tw/job/7bsyk"), "7bsyk")
        self.assertEqual(
            apply_analysis.extract_104_job_id("https://m.104.com.tw/job/7BSYK?jobsource=hotjob"), "7BSYK"
        )
        self.assertEqual(
            apply_analysis.extract_104_job_id("https://www.104.com.tw/jobs/apply/analysis/7bsyk?channel=104rpt"),
            "7bsyk",
        )
        self.assertEqual(apply_analysis.extract_104_job_id("7bsyk"), "7bsyk")
        self.assertIsNone(apply_analysis.extract_104_job_id(""))
        self.assertIsNone(apply_analysis.extract_104_job_id("https://www.104.com.tw/job/invalid-slug!"))

        self.assertEqual(apply_analysis.slug_to_job_no("7bsyk"), 12308060)
        self.assertEqual(apply_analysis.slug_to_job_no("7BSYK"), 12308060)
        self.assertEqual(apply_analysis.slug_to_job_no("https://www.104.com.tw/job/7bsyk?jobsource=test"), 12308060)
        self.assertEqual(apply_analysis.slug_to_job_no("12308060"), 12308060)
        self.assertEqual(apply_analysis.slug_to_job_no("83wqg"), 13619320)
        self.assertEqual(apply_analysis.slug_to_job_no("5iq8o"), 9271896)

        with self.assertRaises(ValueError):
            apply_analysis.slug_to_job_no("invalid-slug!")
        with self.assertRaises(ValueError):
            apply_analysis.slug_to_job_no("")

    def test_parse_apply_range(self) -> None:
        self.assertEqual(apply_analysis.parse_apply_range(1), {"label": "0~5 人", "min": 0, "max": 5})
        self.assertEqual(apply_analysis.parse_apply_range(2), {"label": "6~10 人", "min": 6, "max": 10})
        self.assertEqual(apply_analysis.parse_apply_range(3), {"label": "11~30 人", "min": 11, "max": 30})
        r4 = apply_analysis.parse_apply_range(4)
        self.assertEqual(r4["label"], "30 人以上")
        self.assertEqual(r4["min"], 31)
        self.assertEqual(apply_analysis.parse_apply_range(None)["label"], "未知區間")
        self.assertIn("99", apply_analysis.parse_apply_range(99)["label"])

    def test_infer_applicant_count(self) -> None:
        candidates_8 = apply_analysis.infer_applicant_count([50.00, 12.50, 37.50], {"min": 6, "max": 10})
        self.assertEqual(candidates_8, [8])

        candidates_3 = apply_analysis.infer_applicant_count(
            [33.33, 33.33, 33.33],
            bounds=(1, 10),
            dimension_groups=[[33.33, 33.33, 33.33]],
        )
        self.assertEqual(candidates_3, [3, 6, 9])

        candidates_31 = apply_analysis.infer_applicant_count(
            [32.26, 32.26, 32.26],
            bounds=(31, 35),
            dimension_groups=[[32.26, 32.26, 32.26]],
        )
        self.assertNotIn(31, candidates_31)
        self.assertEqual(apply_analysis.infer_applicant_count([]), [])
        self.assertEqual(apply_analysis.infer_applicant_count([0.0, 0.0]), [])

    def test_normalize_apply_analysis_compact_inferred(self) -> None:
        mock_raw = {
            "edu": {
                "0": {"eduName": "碩博士", "count": 0, "percent": "50.00"},
                "1": {"eduName": "大學", "count": 0, "percent": "50.00"},
                "update_time": "2026-10-28 10:00:00",
                "total": 0,
            },
            "yearRange": {
                "0": {"yearRangeName": "26~30歲", "count": 0, "percent": "100.00"},
            },
            "exp": {
                "0": {"expName": "1~3年", "count": 0, "percent": "100.00"},
            },
            "language": {},
            "major": {},
            "skill": {
                "0": {"skillName": "TypeScript", "count": 0, "percent": "100.00"},
            },
            "certificate": {},
        }

        normalized = apply_analysis.normalize_apply_analysis(
            mock_raw,
            job_id="80ao3",
            job_no=123456,
            range_code=2,  # 6~10 人
        )

        self.assertNotIn("available", normalized)
        self.assertIn(normalized["estimated_applicants"], (6, 8))
        self.assertEqual(normalized["confidence"], "medium (inferred)")
        self.assertEqual(normalized["applicant_range"], "6~10 人")
        self.assertEqual(normalized["edu"], ["碩博士 50% (3)", "大學 50% (3)"])
        self.assertEqual(normalized["skills"], ["TypeScript 100% (6)"])
        # Empty / dropped keys omitted
        for omitted_key in ("age", "certs", "major", "language", "jobId", "jobNo", "updateTime"):
            self.assertNotIn(omitted_key, normalized)

    def test_normalize_apply_analysis_empty_stats_range_1(self) -> None:
        empty_normalized = apply_analysis.normalize_apply_analysis(
            {"edu": {"total": 0}, "yearRange": {}, "exp": {}},
            job_id="newjob",
            job_no=999999,
            range_code=1,
        )
        self.assertIs(empty_normalized["available"], False)
        self.assertNotIn("estimated_applicants", empty_normalized)
        self.assertEqual(empty_normalized["applicant_range"], "0~5 人")
        self.assertIn("reason", empty_normalized)

    def test_normalize_apply_analysis_compact_caps_languages_and_size(self) -> None:
        skills = {
            str(i): {"skillName": f"Skill{i}", "count": i + 1, "percent": f"{(i + 1) * 5:.2f}"}
            for i in range(15)
        }
        certs = {
            str(i): {"certName": f"Cert{i}", "count": i + 1, "percent": f"{(i + 1) * 4:.2f}"}
            for i in range(8)
        }
        majors = {
            str(i): {"majorName": f"Major{i}", "count": i + 1, "percent": f"{(i + 1) * 10:.2f}"}
            for i in range(6)
        }
        raw = {
            "data": {
                "edu": {
                    "0": {"eduName": "碩士", "count": 8, "percent": "61.54"},
                    "1": {"eduName": "大學", "count": 5, "percent": "38.46"},
                    "total": 13,
                    "update_time": "2026-12-07 09:00:00",
                },
                "yearRange": [],  # PHP empty list
                "exp": [
                    {"expName": "5~10年", "count": 5, "percent": "38.46"},
                    {"expName": "3~5年", "count": 4, "percent": "30.77"},
                    {"expName": "1~3年", "count": 3, "percent": "23.08"},
                    {"expName": "1年以下", "count": 1, "percent": "7.69"},
                    {"expName": "10年以上", "count": 0, "percent": "0.00"},
                ],
                "language": {
                    "0": {
                        "langName": "英文",
                        "percent": "90.00",
                        "level": {
                            "0": {"levelName": "精通", "percent": "35.00"},
                            "1": {"levelName": "中等", "percent": "50.00"},
                            "2": {"levelName": "略懂", "percent": "5.00"},
                        },
                    },
                    "1": {
                        "langName": "日文",
                        "percent": "20.00",
                        "level": {
                            "0": {"levelName": "略懂", "percent": "20.00"},
                        },
                    },
                    "2": {
                        "langName": "韓文",
                        "percent": "5.00",
                        "level": {"0": {"levelName": "略懂", "percent": "5.00"}},
                    },
                },
                "major": majors,
                "skill": skills,
                "certificate": certs,
            }
        }

        normalized = apply_analysis.normalize_apply_analysis(raw, job_id="7bsyk", job_no=12308060, range_code=3)
        self.assertEqual(normalized["estimated_applicants"], 13)
        self.assertEqual(normalized["confidence"], "exact")
        self.assertEqual(normalized["applicant_range"], "11~30 人")
        self.assertEqual(normalized["edu"], ["碩士 62% (8)", "大學 38% (5)"])
        self.assertEqual(len(normalized["exp"]), 4)
        self.assertEqual(len(normalized["skills"]), 6)
        self.assertEqual(normalized["skills"][0], "Skill14 75% (15)")
        self.assertEqual(len(normalized["certs"]), 5)
        self.assertEqual(len(normalized["major"]), 3)
        self.assertEqual(normalized["language"], ["英文 (中等+ 85%)", "日文 (略懂 20%)"])
        self.assertNotIn("age", normalized)

        pretty = json.dumps(normalized, ensure_ascii=False, indent=2)
        self.assertLessEqual(len(pretty), 800)


class TestHttp104SessionAndIntegration(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        http_104.reset_104_session()
        self._jitter_patch = patch.object(http_104, "JITTER_RANGE", (0.0, 0.0))
        self._jitter_patch.start()

    def tearDown(self) -> None:
        self._jitter_patch.stop()
        http_104.reset_104_session()

    async def test_shared_warmup_lock_deduplicates_concurrent_403_warmups(self) -> None:
        warmup_calls = 0
        warmed = False

        async def handler(request: httpx.Request) -> httpx.Response:
            nonlocal warmup_calls, warmed
            if request.url.path.startswith("/job/ajax/content/"):
                if not warmed:
                    return httpx.Response(403, text="Cloudflare 403")
                return httpx.Response(200, json={"data": {"ok": True, "path": request.url.path}})
            if request.url.path.startswith("/job/"):
                warmup_calls += 1
                await asyncio.sleep(0.05)
                warmed = True
                return httpx.Response(200, text="<html>warmed</html>", headers={"set-cookie": "cf=ok; Path=/"})
            raise AssertionError(f"Unexpected path: {request.url.path}")

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as mock_client:
            results = await asyncio.gather(
                http_104.fetch_104_json(
                    "https://www.104.com.tw/job/ajax/content/job1a",
                    referer="https://www.104.com.tw/job/job1a",
                    client=mock_client,
                ),
                http_104.fetch_104_json(
                    "https://www.104.com.tw/job/ajax/content/job2b",
                    referer="https://www.104.com.tw/job/job2b",
                    client=mock_client,
                ),
                http_104.fetch_104_json(
                    "https://www.104.com.tw/job/ajax/content/job3c",
                    referer="https://www.104.com.tw/job/job3c",
                    client=mock_client,
                ),
            )

        self.assertTrue(all(r.ok for r in results))
        self.assertEqual(warmup_calls, 1, "Warmup lock should coalesce concurrent 403 warmups into a single GET")

    async def test_fetch_104_job_403_warmup_retry_recovers(self) -> None:
        calls: list[str] = []
        warmed = False

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal warmed
            calls.append(request.url.path)
            if request.url.path == "/job/ajax/content/7bsyk":
                if not warmed:
                    return httpx.Response(403, text="Forbidden")
                return httpx.Response(
                    200,
                    json={
                        "data": {
                            "jobNo": 12308060,
                            "header": {"custName": "Acme TW", "jobName": "Senior Data Engineer", "analysisType": 2},
                            "jobDetail": {
                                "salary": "年薪 1,600,000元",
                                "addressRegion": "台北市信義區",
                                "jobDescription": "<p>Python Airflow</p>",
                            },
                            "condition": {"workExp": "3年以上", "edu": "大學以上"},
                            "welfare": {},
                        }
                    },
                )
            if request.url.path == "/job/7bsyk":
                warmed = True
                return httpx.Response(200, text="<html>warm</html>", headers={"set-cookie": "lup=ok; Path=/"})
            if request.url.path == "/jb/104i/applyAnalysisToJob/all":
                return httpx.Response(
                    200,
                    json={
                        "edu": {
                            "0": {"eduName": "碩博士", "count": 0, "percent": "50.00"},
                            "1": {"eduName": "大學", "count": 0, "percent": "50.00"},
                            "total": 0,
                        },
                        "yearRange": {
                            "0": {"yearRangeName": "26~30歲", "count": 0, "percent": "37.50"},
                            "1": {"yearRangeName": "31~35歲", "count": 0, "percent": "62.50"},
                        },
                        "exp": {
                            "0": {"expName": "3~5年", "count": 0, "percent": "12.50"},
                            "1": {"expName": "5~10年", "count": 0, "percent": "87.50"},
                        },
                        "skill": {"0": {"skillName": "Python", "count": 0, "percent": "87.50"}},
                    },
                )
            raise AssertionError(f"Unexpected path: {request.url.path}")

        session = http_104.get_104_session()
        await session.client.aclose()
        session.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        try:
            res = await server.fetch_job_posting("https://www.104.com.tw/job/7bsyk")
        finally:
            await http_104.aclose_104_session()

        self.assertTrue(res["ok"])
        self.assertFalse(res["closed"])
        self.assertEqual(res["company"], "Acme TW")
        self.assertEqual(
            calls,
            ["/job/ajax/content/7bsyk", "/job/7bsyk", "/job/ajax/content/7bsyk", "/jb/104i/applyAnalysisToJob/all"],
        )
        self.assertEqual(res["apply_analysis"]["estimated_applicants"], 8)
        self.assertEqual(res["apply_analysis"]["confidence"], "high (inferred)")
        self.assertEqual(res["apply_analysis"]["skills"], ["Python 88% (7)"])

    async def test_fetch_104_job_returns_structured_error_instead_of_crashing(self) -> None:
        session = http_104.get_104_session()
        await session.client.aclose()
        session.client = httpx.AsyncClient(
            transport=httpx.MockTransport(lambda req: httpx.Response(403, text="Still blocked"))
        )
        try:
            res = await job_fetcher.fetch_104_job("7bsyk", include_analysis=True)
        finally:
            await http_104.aclose_104_session()

        self.assertFalse(res["ok"])
        self.assertEqual(res["status_code"], 403)
        self.assertIn("403", res["error"])

    async def test_fetch_104_apply_analysis_timeout_and_404_graceful_fallback(self) -> None:
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(lambda req: httpx.Response(404, text="Not Found"))
        ) as client_404:
            res_404 = await apply_analysis.fetch_104_apply_analysis(client_404, "7bsyk", fetch_job_header=False)
        assert res_404 is not None
        self.assertIs(res_404["available"], False)
        self.assertIn("404", res_404["reason"])

        def raise_timeout(req: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("timed out", request=req)

        async with httpx.AsyncClient(transport=httpx.MockTransport(raise_timeout)) as client_timeout:
            res_timeout = await apply_analysis.fetch_104_apply_analysis(
                client_timeout, "7bsyk", range_code=3, fetch_job_header=False, timeout=2.0
            )
        assert res_timeout is not None
        self.assertIs(res_timeout["available"], False)
        self.assertIn("timed out", res_timeout["reason"].lower())
        self.assertEqual(res_timeout["applicant_range"], "11~30 人")

    async def test_search_104_recovers_from_403_via_shared_helper(self) -> None:
        warmed = False

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal warmed
            if request.url.path == "/jobs/search/api/jobs":
                if not warmed:
                    return httpx.Response(403, text="Forbidden")
                return httpx.Response(
                    200,
                    json={
                        "data": {
                            "list": [
                                {
                                    "jobName": "Applied AI Engineer",
                                    "custName": "TestCo",
                                    "link": {"job": "//www.104.com.tw/job/7bsyk"},
                                    "jobAddrNoDesc": "台北市松山區",
                                    "salaryDesc": "待遇面議",
                                    "appearDate": "20261207",
                                }
                            ]
                        }
                    },
                )
            if request.url.path == "/jobs/search/":
                warmed = True
                return httpx.Response(200, text="<html>search</html>")
            raise AssertionError(f"Unexpected path: {request.url.path}")

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as mock_client:
            items = await job_finder.search_104(mock_client, keywords=["AI Engineer"], max_results=5)

        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["company"], "TestCo")
        self.assertTrue(warmed)

    async def test_fetch_job_postings_batch_and_truncation(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path.startswith("/job/ajax/content/"):
                jid = request.url.path.rsplit("/", 1)[-1]
                if jid == "closed1":
                    return httpx.Response(404, text="Not Found")
                if jid == "fail01":
                    return httpx.Response(403, text="Blocked")
                return httpx.Response(
                    200,
                    json={
                        "data": {
                            "header": {"custName": f"Co-{jid}", "jobName": f"Role-{jid}", "analysisType": 1},
                            "jobDetail": {"jobDescription": "Build pipelines", "salary": "待遇面議"},
                            "condition": {},
                            "welfare": {},
                        }
                    },
                )
            if request.url.path == "/jb/104i/applyAnalysisToJob/all":
                return httpx.Response(200, json={"edu": {"total": 0}})
            return httpx.Response(403, text="Blocked")

        session = http_104.get_104_session()
        await session.client.aclose()
        session.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        try:
            batch = await server.fetch_job_postings_batch(
                ["7bsyk", "closed1", "fail01", "7bsyk"],  # includes duplicate
                include_analysis=True,
            )
            many_urls = [f"job{i:02d}" for i in range(20)]
            truncated_batch = await job_fetcher.fetch_job_postings_batch(many_urls, include_analysis=False)
        finally:
            await http_104.aclose_104_session()

        self.assertTrue(batch["ok"])
        self.assertEqual(batch["requested"], 3)
        self.assertEqual(batch["fetched"], 3)
        self.assertEqual(batch["succeeded"], 1)
        self.assertEqual(batch["closed"], 1)
        self.assertEqual(batch["failed"], 1)

        self.assertEqual(truncated_batch["requested"], 20)
        self.assertEqual(truncated_batch["fetched"], 15)
        self.assertEqual(truncated_batch["truncated"], 5)

    def test_mcp_tool_signatures_and_prompts_updated(self) -> None:
        sig = inspect.signature(server.fetch_job_posting)
        self.assertIn("include_analysis", sig.parameters)
        self.assertIs(sig.parameters["include_analysis"].default, True)

        batch_sig = inspect.signature(server.fetch_job_postings_batch)
        self.assertIn("urls", batch_sig.parameters)
        self.assertIn("include_analysis", batch_sig.parameters)

        discover_prompt = server.discover_and_score_jobs()
        self.assertIn("fetch_job_postings_batch", discover_prompt)
        self.assertIn("apply_analysis", discover_prompt)


if __name__ == "__main__":
    unittest.main()
