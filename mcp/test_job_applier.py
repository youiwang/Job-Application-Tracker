"""Offline unit tests for dual-mode Playwright job application automation (Mode A prefill & Mode B auto_submit)."""

from __future__ import annotations

import asyncio
import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import job_applier
import server
from browser_manager import BrowserManager


class _FakeResponse:
    def __init__(self, status: int = 200) -> None:
        self.status = status


class _FakePage:
    def __init__(
        self,
        *,
        url: str = "https://www.104.com.tw/job/95vhs?apply-form",
        title: str = "Scientific Computing Engineer - 104",
        html: str = "<html><body>OK</body></html>",
        status: int = 200,
        evaluate_side_effects: list | None = None,
    ) -> None:
        self.url = url
        self._title = title
        self._html = html
        self._status = status
        self._closed = False
        self._eval_queue = list(evaluate_side_effects or [])
        self.evaluated_scripts: list[str] = []

    async def goto(self, url: str, **kwargs):
        return _FakeResponse(self._status)

    async def title(self) -> str:
        return self._title

    async def content(self) -> str:
        return self._html

    async def evaluate(self, script: str, arg=None):
        self.evaluated_scripts.append(script)
        if not self._eval_queue:
            return {"status": "pending"}
        nxt = self._eval_queue.pop(0)
        if callable(nxt):
            return nxt(script, arg)
        return nxt

    def is_closed(self) -> bool:
        return self._closed

    async def close(self) -> None:
        self._closed = True


class _FakeContext:
    def __init__(self, pages: list[_FakePage]) -> None:
        self._pages = list(pages)

    async def new_page(self) -> _FakePage:
        return self._pages.pop(0)


class _FakeBrowserManager(BrowserManager):
    def __init__(self, pages: list[_FakePage]) -> None:
        super().__init__(headless=True, enabled=True, nav_delay_range=(0.0, 0.0))
        self.ensure_mode_calls: list[bool] = []
        self._fake_ctx = _FakeContext(pages)

    async def ensure_mode(self, *, headless: bool):
        self.ensure_mode_calls.append(headless)
        self.headless = headless
        self._context = self._fake_ctx
        return self._fake_ctx


class _FakeGasClient:
    def __init__(self, records_by_url: dict[str, dict] | None = None) -> None:
        self.records_by_url = records_by_url or {}
        self.mark_applied_calls: list[dict] = []

    async def lookup_job(self, url: str = "", **kwargs) -> dict:
        rec = self.records_by_url.get(url)
        if rec:
            return {"ok": True, "found": True, "record": rec}
        return {"ok": True, "found": False}

    async def list_jobs(self, include_details: bool = False, **kwargs) -> dict:
        return {"ok": True, "jobs": list(self.records_by_url.values())}

    async def mark_applied(self, **kwargs) -> dict:
        self.mark_applied_calls.append(kwargs)
        return {
            "ok": True,
            "action": "markApplied",
            "found": True,
            "rowIndex": kwargs.get("row_index") or 5,
            "tier": "Tier S",
            "totalScore": 27,
        }


class TestJobApplierHelpers(unittest.TestCase):
    def test_detect_apply_target_and_resume_normalization(self) -> None:
        t104 = job_applier.detect_apply_target("https://www.104.com.tw/job/95vhs?jobsource=pda_b")
        self.assertEqual(t104["board"], "104")
        self.assertEqual(t104["canonicalUrl"], "https://www.104.com.tw/job/95vhs")
        self.assertEqual(t104["applyUrl"], "https://www.104.com.tw/job/95vhs?apply-form")

        tbare = job_applier.detect_apply_target("95vhs")
        self.assertEqual(tbare["board"], "104")
        self.assertEqual(tbare["canonicalUrl"], "https://www.104.com.tw/job/95vhs")

        tyr = job_applier.detect_apply_target("https://www.yourator.co/companies/compal/jobs/47050/check_resume")
        self.assertEqual(tyr["board"], "yourator")
        self.assertEqual(tyr["canonicalUrl"], "https://www.yourator.co/companies/compal/jobs/47050")
        self.assertEqual(tyr["applyUrl"], "https://www.yourator.co/companies/compal/jobs/47050/check_resume")

        self.assertIsNone(job_applier.detect_apply_target("https://www.linkedin.com/jobs/view/12345"))

        self.assertEqual(
            job_applier.normalize_resume_label("Candidate _ Applied AI/FDE"),
            job_applier.normalize_resume_label("Candidate_Applied AI / FDE"),
        )
        self.assertEqual(
            job_applier.normalize_resume_label("100% 我的新履歷"),
            job_applier.normalize_resume_label("我的新履歷"),
        )

    def test_resolve_apply_mode_and_env_default(self) -> None:
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("JOB_TRACKER_APPLY_DEFAULT_MODE", None)
            self.assertEqual(job_applier.resolve_apply_mode(""), "prefill")
            self.assertEqual(job_applier.resolve_apply_mode("auto_submit"), "auto_submit")
        with patch.dict(os.environ, {"JOB_TRACKER_APPLY_DEFAULT_MODE": "auto_submit"}):
            self.assertEqual(job_applier.resolve_apply_mode(""), "auto_submit")
        with self.assertRaises(ValueError):
            job_applier.resolve_apply_mode("yolo")

    def test_mcp_apply_tools_and_prompt_registered(self) -> None:
        tool_names = {t.name for t in server.mcp._tool_manager.list_tools()}
        self.assertIn("apply_to_job", tool_names)
        self.assertIn("apply_to_jobs_batch", tool_names)
        self.assertIn("mark_job_applied", tool_names)
        self.assertIn("save_104_jobs_to_jobstore", tool_names)

        prompt_names = {p.name for p in server.mcp._prompt_manager.list_prompts()}
        self.assertIn("apply_jobs", prompt_names)


class TestDualModeJobApplierFlows(unittest.IsolatedAsyncioTestCase):
    def _sample_104_record(self, **overrides) -> dict:
        rec = {
            "rowIndex": 4,
            "status": "Wishlist",
            "company": "安瑟樂威股份有限公司",
            "role": "Scientific Computing Engineer 科學運算工程師",
            "link": "https://www.104.com.tw/job/95vhs",
            "cvVersion": "Candidate_Applied AI / FDE",
            "coverLetter": "您好，我在高可靠資料管線與 AI 系統落地有 6 年以上實務經驗，期待進一步交流。",
        }
        rec.update(overrides)
        return rec

    async def test_mode_b_confirmation_gate_never_opens_browser(self) -> None:
        rec = self._sample_104_record()
        client = _FakeGasClient({rec["link"]: rec})
        mgr = _FakeBrowserManager([])

        res = await job_applier.apply_to_single_job(
            job_url_or_query=rec["link"],
            mode="auto_submit",
            confirm_submit=False,
            client=client,
            browser_manager=mgr,
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["status"], "confirmation_required")
        self.assertTrue(res["readyToSubmit"])
        self.assertEqual(res["preview"]["cvVersion"], "Candidate_Applied AI / FDE")
        self.assertEqual(mgr.ensure_mode_calls, [])
        self.assertEqual(client.mark_applied_calls, [])

    async def test_mode_b_preflight_blocks_already_applied_and_long_cover_letter(self) -> None:
        rec = self._sample_104_record(status="Applied", coverLetter="A" * 2005)
        client = _FakeGasClient({rec["link"]: rec})
        mgr = _FakeBrowserManager([])

        res = await job_applier.apply_to_single_job(
            job_url_or_query=rec["link"],
            mode="auto_submit",
            confirm_submit=True,
            client=client,
            browser_manager=mgr,
        )
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "preflight_failed")
        self.assertEqual(len(res["blockingIssues"]), 2)
        self.assertEqual(mgr.ensure_mode_calls, [])

    async def test_mode_a_prefill_opens_headed_window_and_never_clicks_submit(self) -> None:
        rec = self._sample_104_record()
        client = _FakeGasClient({rec["link"]: rec})
        page = _FakePage(
            evaluate_side_effects=[
                {"state": "modal_open"},
                {"matched": True, "changed": True, "selected": "Candidate_Applied AI / FDE", "available": ["Candidate_Applied AI / FDE"]},
                {"filled": True, "actualLength": len(rec["coverLetter"]), "extraQuestions": []},
            ]
        )
        mgr = _FakeBrowserManager([page])

        with patch.object(job_applier, "_watch_prefill_manual_submit", new=AsyncMock()):
            res = await job_applier.apply_to_single_job(
                job_url_or_query=rec["link"],
                mode="prefill",
                headless=True,  # Must still force headed=False in prefill mode!
                client=client,
                browser_manager=mgr,
            )

        self.assertTrue(res["ok"])
        self.assertEqual(res["mode"], "prefill")
        self.assertEqual(res["status"], "prefilled_awaiting_manual_submit")
        self.assertEqual(mgr.ensure_mode_calls, [False])
        self.assertFalse(page.is_closed())
        self.assertNotIn(job_applier._JS_CLICK_104_SUBMIT, page.evaluated_scripts)
        self.assertEqual(client.mark_applied_calls, [])

    async def test_mode_b_safety_valve_aborts_on_extra_screening_questions(self) -> None:
        rec = self._sample_104_record()
        client = _FakeGasClient({rec["link"]: rec})
        page = _FakePage(
            evaluate_side_effects=[
                {"state": "modal_open"},
                {"matched": True, "changed": False, "selected": "Candidate_Applied AI / FDE", "available": ["Candidate_Applied AI / FDE"]},
                {"filled": True, "actualLength": 42, "extraQuestions": ["Extra textarea: 請說明期望薪資與可報到日"]},
            ]
        )
        mgr = _FakeBrowserManager([page])

        res = await job_applier.apply_to_single_job(
            job_url_or_query=rec["link"],
            mode="auto_submit",
            confirm_submit=True,
            headless=True,
            client=client,
            browser_manager=mgr,
        )

        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "needs_manual_review")
        self.assertIn("Extra textarea", res["error"])
        self.assertTrue(page.is_closed())
        self.assertNotIn(job_applier._JS_CLICK_104_SUBMIT, page.evaluated_scripts)
        self.assertEqual(client.mark_applied_calls, [])

    async def test_mode_b_auto_submit_happy_path_submits_and_syncs_sheet(self) -> None:
        rec = self._sample_104_record()
        client = _FakeGasClient({rec["link"]: rec})
        page = _FakePage(
            evaluate_side_effects=[
                {"state": "modal_open"},
                {"matched": True, "changed": True, "selected": "Candidate_Applied AI / FDE", "available": ["Candidate_Applied AI / FDE"]},
                {"filled": True, "actualLength": len(rec["coverLetter"]), "extraQuestions": []},
                {"clicked": True, "buttonText": "確認送出"},
                {"status": "confirmed", "reason": "Redirected to 104 /job/apply/done"},
            ]
        )
        mgr = _FakeBrowserManager([page])

        with patch.object(job_applier.asyncio, "sleep", new=AsyncMock()):
            res = await job_applier.apply_to_single_job(
                job_url_or_query=rec["link"],
                mode="auto_submit",
                confirm_submit=True,
                headless=True,
                client=client,
                browser_manager=mgr,
            )

        self.assertTrue(res["ok"])
        self.assertEqual(res["status"], "submitted")
        self.assertTrue(res["sheetSynced"])
        self.assertTrue(page.is_closed())
        self.assertEqual(len(client.mark_applied_calls), 1)
        self.assertEqual(client.mark_applied_calls[0]["cv_version"], "Candidate_Applied AI / FDE")
        self.assertEqual(client.mark_applied_calls[0]["status"], "Applied")

    async def test_yourator_external_ats_redirect_is_skipped(self) -> None:
        rec = {
            "rowIndex": 9,
            "status": "Wishlist",
            "company": "Dcard",
            "role": "Enterprise Sales",
            "link": "https://www.yourator.co/companies/Dcard/jobs/48140",
            "cvVersion": "我的新履歷",
            "coverLetter": "自薦信內容",
        }
        client = _FakeGasClient({rec["link"]: rec})
        page = _FakePage(
            url="https://jobs.lever.co/dcard/abc",
            title="Dcard - Lever",
            html="<html><body>External ATS</body></html>",
        )
        mgr = _FakeBrowserManager([page])

        with patch.object(job_applier.asyncio, "sleep", new=AsyncMock()):
            res = await job_applier.apply_to_single_job(
                job_url_or_query=rec["link"],
                mode="prefill",
                client=client,
                browser_manager=mgr,
            )

        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "external_platform_unsupported")
        self.assertTrue(page.is_closed())

    async def test_batch_preview_caps_at_five_and_halts_on_login_required(self) -> None:
        rec1 = self._sample_104_record()
        client = _FakeGasClient({rec1["link"]: rec1})
        mgr = _FakeBrowserManager([])

        preview_res = await job_applier.apply_to_jobs_batch_flow(
            job_urls_or_queries=[rec1["link"]] * 7,
            mode="auto_submit",
            confirm_submit=False,
            client=client,
            browser_manager=mgr,
        )
        self.assertTrue(preview_res["ok"])
        self.assertEqual(preview_res["status"], "confirmation_required")
        self.assertEqual(preview_res["processed"], 5)
        self.assertEqual(preview_res["truncated"], 2)
        self.assertEqual(mgr.ensure_mode_calls, [])

        # On login_required in batch execution, immediately halt instead of hammering remaining jobs
        login_page = _FakePage(url="https://signin.104.com.tw/login", title="104 登入")
        mgr_login = _FakeBrowserManager([login_page])
        with patch.object(job_applier, "BATCH_AUTO_SUBMIT_DELAY_RANGE", (0.0, 0.0)):
            exec_res = await job_applier.apply_to_jobs_batch_flow(
                job_urls_or_queries=[rec1["link"], rec1["link"]],
                mode="auto_submit",
                confirm_submit=True,
                client=client,
                browser_manager=mgr_login,
            )
        self.assertEqual(exec_res["processed"], 1)
        self.assertEqual(exec_res["results"][0]["status"], "login_required")

    async def test_save_104_jobs_default_tier_filter_and_dry_run(self) -> None:
        sheet_jobs = {
            "https://www.104.com.tw/job/s001": {"rowIndex": 4, "status": "Wishlist", "tier": "Tier S", "company": "CoS", "role": "RoleS", "link": "https://www.104.com.tw/job/s001"},
            "https://www.104.com.tw/job/a001": {"rowIndex": 5, "status": "Wishlist", "tier": "Tier A", "company": "CoA", "role": "RoleA", "link": "https://www.104.com.tw/job/a001"},
            "https://www.104.com.tw/job/b001": {"rowIndex": 6, "status": "Wishlist", "tier": "Tier B", "company": "CoB", "role": "RoleB", "link": "https://www.104.com.tw/job/b001"},
            "https://www.104.com.tw/job/c001": {"rowIndex": 7, "status": "Wishlist", "tier": "Tier C", "company": "CoC", "role": "RoleC", "link": "https://www.104.com.tw/job/c001"},
            "https://www.104.com.tw/job/app1": {"rowIndex": 8, "status": "Applied", "tier": "Tier S", "company": "CoApp", "role": "RoleApp", "link": "https://www.104.com.tw/job/app1"},
            "https://www.yourator.co/companies/pic-net/jobs/48893": {"rowIndex": 9, "status": "Wishlist", "tier": "Tier S", "company": "PIC", "role": "GenAI", "link": "https://www.yourator.co/companies/pic-net/jobs/48893"},
        }
        client = _FakeGasClient(sheet_jobs)
        mgr = _FakeBrowserManager([])

        res = await job_applier.save_104_jobs_to_jobstore_flow(
            dry_run=True,
            client=client,
            browser_manager=mgr,
        )
        self.assertTrue(res["ok"])
        self.assertTrue(res["dryRun"])
        self.assertEqual(res["tiersFilter"], ["Tier A", "Tier B", "Tier S"])
        self.assertEqual([j["jobId"] for j in res["jobs"]], ["s001", "a001", "b001"])
        self.assertEqual(mgr.ensure_mode_calls, [])

        res_all = await job_applier.save_104_jobs_to_jobstore_flow(
            tiers=["ALL"],
            dry_run=True,
            client=client,
            browser_manager=mgr,
        )
        self.assertEqual([j["jobId"] for j in res_all["jobs"]], ["s001", "a001", "b001", "c001"])

    async def test_save_104_jobs_precheck_saves_unsaved_and_reports_closed(self) -> None:
        sheet_jobs = {
            "https://www.104.com.tw/job/s001": {"rowIndex": 4, "status": "Wishlist", "tier": "Tier S", "company": "CoS", "role": "RoleS", "link": "https://www.104.com.tw/job/s001"},
            "https://www.104.com.tw/job/s002": {"rowIndex": 5, "status": "Wishlist", "tier": "Tier S", "company": "CoS2", "role": "RoleS2", "link": "https://www.104.com.tw/job/s002"},
            "https://www.104.com.tw/job/a001": {"rowIndex": 6, "status": "Wishlist", "tier": "Tier A", "company": "CoA", "role": "RoleA", "link": "https://www.104.com.tw/job/a001"},
            "https://www.104.com.tw/job/b001": {"rowIndex": 7, "status": "Wishlist", "tier": "Tier B", "company": "CoB", "role": "RoleB", "link": "https://www.104.com.tw/job/b001"},
        }
        client = _FakeGasClient(sheet_jobs)

        # Page 1: JobStore precheck spans 2 pages and already contains s001 + s002
        jobstore_page = _FakePage(
            url="https://pda.104.com.tw/work/JobStore?status=notApply",
            title="儲存工作 - 104",
            evaluate_side_effects=[
                {"ids": ["s001"], "reportedTotal": 2},
                True,  # advance to page 2
                {"ids": ["s002"], "reportedTotal": 2},
            ],
        )
        # Page 2: a001 is unsaved -> click save -> flips to already_saved
        a001_page = _FakePage(
            url="https://www.104.com.tw/job/a001",
            evaluate_side_effects=[
                {"state": "unsaved", "buttonText": "儲存"},
                {"clicked": True, "buttonText": "儲存"},
                {"state": "already_saved", "buttonText": "已儲存"},
            ],
        )
        # Page 3: b001 is closed
        b001_page = _FakePage(
            url="https://www.104.com.tw/job/b001",
            evaluate_side_effects=[{"state": "closed"}],
        )
        mgr = _FakeBrowserManager([jobstore_page, a001_page, b001_page])

        with (
            patch.object(job_applier, "BATCH_SAVE_104_DELAY_RANGE", (0.0, 0.0)),
            patch.object(job_applier.asyncio, "sleep", new=AsyncMock()),
        ):
            # limit=2 applies ONLY to unsaved jobs after precheck skips s001 & s002!
            res = await job_applier.save_104_jobs_to_jobstore_flow(
                limit=2,
                client=client,
                browser_manager=mgr,
            )

        self.assertTrue(res["ok"])
        self.assertEqual(res["skippedAlreadySavedCount"], 2)
        self.assertEqual(res["visitedPages"], 2)
        self.assertEqual(res["remainingUnsavedCount"], 0)
        self.assertEqual(res["saved"], 1)
        self.assertEqual(res["alreadySaved"], 2)
        self.assertEqual(res["closed"], 1)
        self.assertEqual(res["failed"], 0)
        # Compact output: results only lists the 2 actually-visited unsaved jobs, not the 2 precheck-skipped ones
        self.assertEqual([r["jobId"] for r in res["results"]], ["a001", "b001"])
        self.assertEqual([r["jobId"] for r in res["closedJobs"]], ["b001"])
        self.assertTrue(jobstore_page.is_closed())
        self.assertTrue(a001_page.is_closed())
        self.assertTrue(b001_page.is_closed())


if __name__ == "__main__":
    unittest.main()
