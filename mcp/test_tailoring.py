"""Offline unit tests for Upgrade A: Resume & Cover Letter Tailoring."""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, patch

import httpx

import config_loader
from gas_client import AppsScriptClient
import server
import tailoring


class _FakeGasClient:
    """In-memory mock of AppsScriptClient for offline tailoring tests."""

    def __init__(self, rows: list[dict[str, Any]] | None = None) -> None:
        self.rows: list[dict[str, Any]] = list(rows or [])
        self.lookup_calls: list[dict[str, Any]] = []
        self.list_calls: list[dict[str, Any]] = []
        self.save_calls: list[dict[str, Any]] = []

    async def lookup_job(self, url: str = "", company: str = "", role: str = "") -> dict[str, Any]:
        self.lookup_calls.append({"url": url, "company": company, "role": role})
        norm_url = tailoring.normalize_job_url(url)
        for row in self.rows:
            row_url = tailoring.normalize_job_url(str(row.get("link") or ""))
            if norm_url and row_url and norm_url == row_url:
                return {"ok": True, "found": True, "record": dict(row)}
            if (
                company
                and role
                and str(row.get("company") or "").strip().lower() == company.strip().lower()
                and str(row.get("role") or "").strip().lower() == role.strip().lower()
            ):
                return {"ok": True, "found": True, "record": dict(row)}
        return {"ok": True, "found": False}

    async def list_jobs(self, include_details: bool = False) -> dict[str, Any]:
        self.list_calls.append({"include_details": include_details})
        # Mirror Apps Script behavior: action=list omits cvVersion
        projected = []
        for row in self.rows:
            item = dict(row)
            item.pop("cvVersion", None)
            projected.append(item)
        return {"ok": True, "jobs": projected}

    async def save_job(self, record: dict[str, Any]) -> dict[str, Any]:
        self.save_calls.append(dict(record))
        row_idx = record.get("rowIndex")
        for row in self.rows:
            if row.get("rowIndex") == row_idx:
                row.update(record)
                return {
                    "ok": True,
                    "rowIndex": row_idx,
                    "tier": row.get("tier", ""),
                    "totalScore": row.get("totalScore", ""),
                }
        return {"ok": True, "rowIndex": row_idx or 99}


class TestTailoringLoadersAndStorage(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp_dir = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp_dir.name)
        self.shared_dir = self.tmp_path / "shared"
        self.drafts_dir = self.tmp_path / "drafts"
        self.ext_manifest = self.tmp_path / "extension" / "manifest.json"
        self.ext_shared_dir = self.tmp_path / "extension" / "shared"

        self.shared_dir.mkdir(parents=True, exist_ok=True)
        self.ext_manifest.parent.mkdir(parents=True, exist_ok=True)
        self.ext_manifest.write_text('{"manifest_version": 3}', encoding="utf-8")

        self._patches = [
            patch.object(config_loader, "SHARED_DIR", self.shared_dir),
            patch.object(config_loader, "DRAFTS_DIR", self.drafts_dir),
            patch.object(config_loader, "EXT_MANIFEST", self.ext_manifest),
            patch.object(config_loader, "EXT_SHARED_DIR", self.ext_shared_dir),
            patch.dict("os.environ", {}, clear=False),
        ]
        for p in self._patches:
            p.start()

    def tearDown(self) -> None:
        for p in reversed(self._patches):
            p.stop()
        self._tmp_dir.cleanup()

    def test_resources_tools_and_prompts_registered(self) -> None:
        uris = {str(r.uri) for r in server.mcp._resource_manager.list_resources()}
        self.assertIn("tracker://cover-letter-voice", uris)
        self.assertIn("tracker://evidence-bank", uris)

        tool_names = {t.name for t in server.mcp._tool_manager.list_tools()}
        for name in (
            "get_candidate_docs",
            "sync_candidate_profile",
            "get_tailoring_context",
            "save_confirmed_evidence",
            "save_tailoring_draft",
            "record_tailoring_result",
        ):
            self.assertIn(name, tool_names)

        prompt_names = {p.name for p in server.mcp._prompt_manager.list_prompts()}
        self.assertIn("interview_resume_evidence", prompt_names)
        self.assertIn("tailor_for_job", prompt_names)
        self.assertIn("sync_resume_to_profile", prompt_names)

        sync_prompt = server.sync_resume_to_profile(resume_text="\\begin{rSection}{Work Experience}")
        self.assertIn("get_candidate_docs", sync_prompt)
        self.assertIn("sync_candidate_profile", sync_prompt)
        self.assertIn("Work Experience", sync_prompt)

        interview_prompt = server.interview_resume_evidence(focus="Airflow ownership")
        self.assertIn("STRICTLY ONE QUESTION AT A TIME", interview_prompt)
        self.assertIn("save_confirmed_evidence", interview_prompt)
        self.assertIn("Airflow ownership", interview_prompt)

        tailor_prompt = server.tailor_for_job("https://www.104.com.tw/job/7bsyk")
        self.assertIn("get_tailoring_context", tailor_prompt)
        self.assertIn("[NEEDS CONFIRMATION]", tailor_prompt)
        self.assertIn("save_tailoring_draft", tailor_prompt)
        self.assertIn("record_tailoring_result", tailor_prompt)
        self.assertIn("PAUSE FOR MY EXPLICIT CONFIRMATION", tailor_prompt)

    def test_missing_vs_present_voice_and_evidence_loading(self) -> None:
        # 1. Neither local nor example files exist -> clean fallback strings, never raises
        missing_voice = config_loader.load_cover_letter_voice()
        missing_evidence = config_loader.load_evidence_bank()
        self.assertIn("shared/cover_letter_voice.md", missing_voice)
        self.assertIn("shared/evidence_bank.md", missing_evidence)

        # 2. Only example files exist -> warning + example content, flagged as missing local files
        (self.shared_dir / "profile.example.md").write_text("Example profile", encoding="utf-8")
        (self.shared_dir / "cover_letter_voice.example.md").write_text("Example voice sample", encoding="utf-8")
        (self.shared_dir / "evidence_bank.example.md").write_text(
            "# Confirmed Evidence Bank\n\n"
            f"{tailoring.EVIDENCE_ENTRIES_MARKER}\n\n"
            "### [2026-01-01 10:00] Demo\n- **Fact:** Example fact\n",
            encoding="utf-8",
        )

        voice_example = config_loader.load_cover_letter_voice()
        evidence_example = config_loader.load_evidence_bank()
        self.assertIn("WARNING", voice_example)
        self.assertIn("Example voice sample", voice_example)
        self.assertIn("WARNING", evidence_example)
        self.assertIn("Example fact", evidence_example)

        ctx_missing = config_loader.load_tailoring_candidate_context()
        self.assertEqual(
            ctx_missing["localFiles"],
            {"profile": False, "evidenceBank": False, "coverLetterVoice": False},
        )
        self.assertEqual(
            set(ctx_missing["missingLocalFiles"]),
            {"shared/profile.md", "shared/evidence_bank.md", "shared/cover_letter_voice.md"},
        )

        # 3. Local files exist -> exact local content, NOT mirrored into extension/shared/
        (self.shared_dir / "profile.md").write_text("Real candidate profile", encoding="utf-8")
        (self.shared_dir / "cover_letter_voice.md").write_text("My real engineering tone", encoding="utf-8")
        (self.shared_dir / "evidence_bank.md").write_text("My real confirmed facts", encoding="utf-8")

        self.assertEqual(server.resource_cover_letter_voice(), "My real engineering tone")
        self.assertEqual(server.resource_evidence_bank(), "My real confirmed facts")

        ctx_present = config_loader.load_tailoring_candidate_context()
        self.assertEqual(
            ctx_present["localFiles"],
            {"profile": True, "evidenceBank": True, "coverLetterVoice": True},
        )
        self.assertEqual(ctx_present["missingLocalFiles"], [])
        # profile.md mirrors to extension/shared/, but cover_letter_voice.md and evidence_bank.md MUST NOT
        self.assertTrue((self.ext_shared_dir / "profile.md").exists())
        self.assertFalse((self.ext_shared_dir / "cover_letter_voice.md").exists())
        self.assertFalse((self.ext_shared_dir / "evidence_bank.md").exists())

    def test_save_confirmed_evidence_creation_formatting_and_dedup(self) -> None:
        (self.shared_dir / "evidence_bank.example.md").write_text(
            "# Confirmed Evidence Bank\n\n"
            "> Header guidance\n\n"
            "## Confirmed Evidence Log\n\n"
            f"{tailoring.EVIDENCE_ENTRIES_MARKER}\n\n"
            "### [2026-01-01 09:00] Fake Example\n"
            "- **Fact:** Should not be copied into real evidence_bank.md\n",
            encoding="utf-8",
        )

        fixed_now = datetime(2026, 12, 7, 20, 30)
        res1 = tailoring.save_confirmed_evidence_entry(
            project="RAG Retrieval Service",
            fact="Built hybrid BM25 + vector reranking pipeline with FastAPI",
            metrics="p95 latency dropped from 2.4s to 0.8s over 30 days",
            tags=["RAG", "fastapi", "rag", "#Latency", ""],
            now=fixed_now,
        )
        self.assertTrue(res1["ok"])
        self.assertTrue(res1["saved"])
        self.assertFalse(res1["duplicate"])
        self.assertTrue(res1["created"])

        bank_path = self.shared_dir / "evidence_bank.md"
        self.assertTrue(bank_path.exists())
        text = bank_path.read_text(encoding="utf-8")
        self.assertIn("# Confirmed Evidence Bank", text)
        self.assertNotIn("Fake Example", text)
        self.assertIn("### [2026-12-07 20:30] RAG Retrieval Service", text)
        self.assertIn("- **Fact:** Built hybrid BM25 + vector reranking pipeline with FastAPI", text)
        self.assertIn("- **Metrics:** p95 latency dropped from 2.4s to 0.8s over 30 days", text)
        self.assertIn("- **Tags:** `RAG`, `fastapi`, `Latency`", text)

        # Exact/whitespace-variant duplicate should be ignored cleanly
        res_dup = server.save_confirmed_evidence(
            project="  rag retrieval   service ",
            fact="built hybrid bm25 + vector reranking pipeline with fastapi",
            metrics="",
            tags=["rag"],
        )
        self.assertTrue(res_dup["ok"])
        self.assertFalse(res_dup["saved"])
        self.assertTrue(res_dup["duplicate"])
        self.assertEqual(bank_path.read_text(encoding="utf-8").count("### ["), 1)

        # Distinct fact on same project appends cleanly
        res2 = server.save_confirmed_evidence(
            project="RAG Retrieval Service",
            fact="Owned weekly eval benchmark across 100 real support tickets",
            tags=["evaluation"],
        )
        self.assertTrue(res2["saved"])
        self.assertFalse(res2["duplicate"])
        self.assertFalse(res2["created"])
        self.assertEqual(bank_path.read_text(encoding="utf-8").count("### ["), 2)

        with self.assertRaises(ValueError):
            server.save_confirmed_evidence(project="   ", fact="Valid fact")
        with self.assertRaises(ValueError):
            server.save_confirmed_evidence(project="Valid project", fact="")

    def test_save_tailoring_draft_sanitization_and_collision_handling(self) -> None:
        self.assertEqual(
            tailoring.sanitize_filename_segment('Appier / AI: "Platform"* (TW)'),
            "Appier_AI_Platform_TW",
        )
        self.assertEqual(
            tailoring.sanitize_filename_segment("台積電 / 資深資料工程師"),
            "台積電_資深資料工程師",
        )
        self.assertEqual(tailoring.sanitize_filename_segment("CON"), "_CON")
        self.assertEqual(tailoring.sanitize_filename_segment("///...***", fallback="job"), "job")

        fixed_now = datetime(2026, 12, 7, 21, 0)
        r1 = tailoring.save_tailoring_draft_file(
            company="Appier / Inc.",
            role="Senior Data: AI Engineer?",
            cv_version="v2026-12-07-appier-sde",
            resume_edits_md="- Replace bullet 2 with Airflow latency impact",
            cover_letter_text="您好，看到貴團隊在徵 Senior Data Engineer...",
            job_url="https://job-boards.greenhouse.io/appier/jobs/12345",
            now=fixed_now,
        )
        self.assertTrue(r1["ok"])
        self.assertFalse(r1["overwritten"])
        self.assertEqual(r1["filename"], "20261207_Appier_Inc_Senior_Data_AI_Engineer.md")

        p1 = Path(r1["path"])
        self.assertTrue(p1.exists())
        p1_content = p1.read_text(encoding="utf-8")
        self.assertIn("v2026-12-07-appier-sde", p1_content)
        self.assertIn("## Targeted Resume Patch", p1_content)
        self.assertIn("## Cover Letter (Ready to Paste)", p1_content)

        # Second & third saves without overwrite=True must append _v2, _v3 and preserve v1
        r2 = tailoring.save_tailoring_draft_file(
            company="Appier / Inc.",
            role="Senior Data: AI Engineer?",
            cv_version="v2026-12-07-appier-sde-2",
            resume_edits_md="v2 edits",
            cover_letter_text="v2 letter",
            now=fixed_now,
        )
        r3 = tailoring.save_tailoring_draft_file(
            company="Appier / Inc.",
            role="Senior Data: AI Engineer?",
            cv_version="v2026-12-07-appier-sde-3",
            resume_edits_md="v3 edits",
            cover_letter_text="v3 letter",
            now=fixed_now,
        )
        self.assertEqual(r2["filename"], "20261207_Appier_Inc_Senior_Data_AI_Engineer_v2.md")
        self.assertEqual(r3["filename"], "20261207_Appier_Inc_Senior_Data_AI_Engineer_v3.md")
        self.assertIn("v2026-12-07-appier-sde", p1.read_text(encoding="utf-8"))

        # Explicit overwrite=True replaces base file without deleting _v2
        r_over = tailoring.save_tailoring_draft_file(
            company="Appier / Inc.",
            role="Senior Data: AI Engineer?",
            cv_version="v2026-12-07-appier-final",
            resume_edits_md="final edits",
            cover_letter_text="final letter",
            overwrite=True,
            now=fixed_now,
        )
        self.assertTrue(r_over["overwritten"])
        self.assertEqual(r_over["filename"], r1["filename"])
        self.assertIn("final edits", p1.read_text(encoding="utf-8"))
        self.assertTrue(Path(r2["path"]).exists())

        # Verify MCP tool wrapper works cleanly in isolated drafts_dir
        r_tool = server.save_tailoring_draft(
            company="TrendAI",
            role="Applied AI Engineer",
            cv_version="v1-trend",
            resume_edits_md="- Highlight RAG evals",
            cover_letter_text="Hi Hiring Team,",
        )
        self.assertTrue(r_tool["ok"])
        self.assertTrue(Path(r_tool["path"]).parent == self.drafts_dir)

    def test_build_104_apply_url_variants(self) -> None:
        self.assertEqual(
            tailoring.build_104_apply_url("https://www.104.com.tw/job/7bsyk"),
            "https://www.104.com.tw/job/7bsyk?apply-form",
        )
        self.assertEqual(
            tailoring.build_104_apply_url("https://www.104.com.tw/job/7bsyk?jobsource=hotjob_chr"),
            "https://www.104.com.tw/job/7bsyk?apply-form",
        )
        self.assertEqual(
            tailoring.build_104_apply_url("https://m.104.com.tw/job/7BSYK/"),
            "https://www.104.com.tw/job/7BSYK?apply-form",
        )
        self.assertEqual(
            tailoring.build_104_apply_url("https://www.104.com.tw/jobs/apply/analysis/7bsyk?channel=104rpt"),
            "https://www.104.com.tw/job/7bsyk?apply-form",
        )
        self.assertEqual(
            tailoring.build_104_apply_url("83wqg"),
            "https://www.104.com.tw/job/83wqg?apply-form",
        )
        # Non-104 URLs (even containing /job/) and company names must return None
        self.assertIsNone(tailoring.build_104_apply_url("https://job-boards.greenhouse.io/appier/jobs/12345"))
        self.assertIsNone(
            tailoring.build_104_apply_url(
                "https://trendmicro.wd3.myworkdayjobs.com/en-US/External/job/Taipei/Senior-Data_R001"
            )
        )
        self.assertIsNone(tailoring.build_104_apply_url("Appier"))
        self.assertIsNone(tailoring.build_104_apply_url(""))

    def test_sync_candidate_profile_merge_replace_and_extension_mirror(self) -> None:
        (self.shared_dir / "config.json").write_text('{"APPS_SCRIPT_URL": "https://example.com"}', encoding="utf-8")
        (self.shared_dir / "rubric.md").write_text("# Rubric\nscoreComp", encoding="utf-8")
        (self.shared_dir / "evidence_bank.md").write_text(
            "# Confirmed Evidence Bank\n\n"
            "> Custom header note\n\n"
            "## Confirmed Evidence Log\n\n"
            f"{tailoring.EVIDENCE_ENTRIES_MARKER}\n\n"
            "### [2026-01-15 14:30] Internal Data Platform (Example)\n"
            "- **Fact:** Fake example fact\n"
            "- **Metrics:** 4h -> 40m\n\n"
            "### [2026-12-01 10:00] Existing Real Project\n"
            "- **Fact:** Owned Airflow DAG migration\n"
            "- **Metrics:** 30K+ daily CVEs\n",
            encoding="utf-8",
        )

        # Offline reader returns current docs without calling Sheets
        docs_before = server.get_candidate_docs()
        self.assertTrue(docs_before["localFiles"]["evidenceBank"])
        self.assertFalse(docs_before["localFiles"]["profile"])

        fixed_now = datetime(2026, 12, 9, 4, 45)
        res_merge = tailoring.sync_candidate_profile_files(
            profile_md="Candidate Profile (Anonymized):\n- Stack: Python, Airflow, Databricks RAG",
            evidence_entries=[
                {
                    "project": "Existing Real Project",
                    "fact": "Owned Airflow DAG migration",
                    "metrics": "30K+ daily CVEs",
                    "tags": ["airflow"],
                },
                {
                    "project": "Domain RAG System",
                    "fact": "Built Databricks Medallion + Hybrid Vector Search pipeline",
                    "metrics": "+39pp Recall@5, 0.86 Blind Groundedness",
                    "tags": ["RAG", "databricks", "rag"],
                },
            ],
            evidence_mode="merge",
            cover_letter_voice_md="# Cover Letter Voice\nCustom natural tone.",
            sync_extension=True,
            now=fixed_now,
        )

        self.assertTrue(res_merge["ok"])
        self.assertTrue(res_merge["profileUpdated"])
        self.assertTrue(res_merge["coverLetterVoiceUpdated"])
        self.assertEqual(
            set(res_merge["updatedFiles"]),
            {"shared/profile.md", "shared/evidence_bank.md", "shared/cover_letter_voice.md"},
        )
        self.assertEqual(res_merge["evidenceSummary"]["mode"], "merge")
        self.assertEqual(res_merge["evidenceSummary"]["added"], 1)
        self.assertEqual(res_merge["evidenceSummary"]["duplicatesSkipped"], 1)
        self.assertEqual(res_merge["evidenceSummary"]["examplesRemoved"], 1)
        self.assertEqual(res_merge["evidenceSummary"]["totalEntries"], 2)
        self.assertTrue(res_merge["extensionSynced"])
        self.assertEqual(set(res_merge["extensionSyncedFiles"]), {"config.json", "profile.md", "rubric.md"})
        self.assertIn("reloadExtensionHint", res_merge)

        # Verify shared/ and extension/shared/ mirroring boundaries
        self.assertEqual(
            (self.ext_shared_dir / "profile.md").read_text(encoding="utf-8"),
            (self.shared_dir / "profile.md").read_text(encoding="utf-8"),
        )
        self.assertFalse((self.ext_shared_dir / "evidence_bank.md").exists())
        self.assertFalse((self.ext_shared_dir / "cover_letter_voice.md").exists())

        bank_after_merge = (self.shared_dir / "evidence_bank.md").read_text(encoding="utf-8")
        self.assertNotIn("(Example)", bank_after_merge)
        self.assertIn("Existing Real Project", bank_after_merge)
        self.assertIn("### [2026-12-09 04:45] Domain RAG System", bank_after_merge)
        self.assertIn("`RAG`, `databricks`", bank_after_merge)

        # Replace mode via MCP tool wrapper rebuilds log while keeping custom header
        res_replace = server.sync_candidate_profile(
            evidence_entries=[
                {
                    "project": "Rebuilt Master Entry",
                    "fact": "Engineered 5-dimension Data Quality Gate on Airflow",
                    "metrics": "100M+ records, 100% (50k/50k) sync",
                    "tags": ["airflow", "data-quality"],
                }
            ],
            evidence_mode="replace",
            sync_extension=False,
        )
        self.assertTrue(res_replace["ok"])
        self.assertFalse(res_replace["profileUpdated"])
        self.assertFalse(res_replace["coverLetterVoiceUpdated"])
        self.assertFalse(res_replace["extensionSynced"])
        self.assertEqual(res_replace["evidenceSummary"]["totalEntries"], 1)

        bank_after_replace = (self.shared_dir / "evidence_bank.md").read_text(encoding="utf-8")
        self.assertIn("> Custom header note", bank_after_replace)
        self.assertNotIn("Existing Real Project", bank_after_replace)
        self.assertIn("Rebuilt Master Entry", bank_after_replace)

        # Validation checks
        with self.assertRaises(ValueError):
            server.sync_candidate_profile(profile_md="   ")
        with self.assertRaises(ValueError):
            server.sync_candidate_profile(cover_letter_voice_md="")
        with self.assertRaises(ValueError):
            server.sync_candidate_profile(evidence_mode="invalid")
        with self.assertRaises(ValueError):
            server.sync_candidate_profile(evidence_entries=[], evidence_mode="replace")
        with self.assertRaises(ValueError):
            server.sync_candidate_profile(evidence_entries=[{"project": "", "fact": "Missing project"}])
        with self.assertRaises(ValueError):
            server.sync_candidate_profile(sync_extension=False)


class TestTailoringToolsWithMockedGasClient(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self._tmp_dir = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp_dir.name)
        self.shared_dir = self.tmp_path / "shared"
        self.shared_dir.mkdir(parents=True, exist_ok=True)

        (self.shared_dir / "profile.md").write_text("Candidate Profile: Python, Airflow, RAG", encoding="utf-8")
        (self.shared_dir / "cover_letter_voice.example.md").write_text("Voice example", encoding="utf-8")
        (self.shared_dir / "evidence_bank.md").write_text("Confirmed Airflow metrics", encoding="utf-8")

        self._patches = [
            patch.object(config_loader, "SHARED_DIR", self.shared_dir),
            patch.object(config_loader, "DRAFTS_DIR", self.tmp_path / "drafts"),
        ]
        for p in self._patches:
            p.start()

        self.sample_rows = [
            {
                "rowIndex": 4,
                "status": "Wishlist",
                "company": "Appier",
                "role": "Senior Data Engineer",
                "tier": "Tier S",
                "totalScore": 28,
                "mustHaveMatch": "🟢 Python/Airflow/SQL",
                "niceToHaveMatch": "🟢 Docker/FastAPI",
                "redFlags": "🔴 Kubernetes",
                "cvAction": "強調 Airflow 排程優化與資料驗證量化數據",
                "cvVersion": "v1-general",
                "coverLetter": "您好，既有自薦信內容。",
                "jdSummary": "負責高吞吐量資料管線與雲端數據平台開發。",
                "notes": "[結論] 主力目標。",
                "link": "https://www.104.com.tw/job/7bsyk",
                "scoreComp": 5,
                "scoreTech": 5,
                "appliedDate": "",
            },
            {
                "rowIndex": 5,
                "status": "Wishlist",
                "company": "TrendAI",
                "role": "Applied AI Engineer",
                "tier": "Tier A",
                "totalScore": 24,
                "mustHaveMatch": "🟢 Python/RAG",
                "niceToHaveMatch": "🟡 AWS",
                "redFlags": "None",
                "cvAction": "補上 RAG 評估指標",
                "cvVersion": "",
                "coverLetter": "",
                "jdSummary": "",
                "notes": "",
                "link": "https://www.104.com.tw/job/83wqg",
                "scoreComp": 4,
                "scoreTech": 5,
                "appliedDate": "",
            },
            {
                "rowIndex": 6,
                "status": "Wishlist",
                "company": "Appier Careers",
                "role": "Staff Data Engineer",
                "tier": "Tier S",
                "totalScore": 29,
                "mustHaveMatch": "🟢 Python/SQL/Airflow",
                "niceToHaveMatch": "🟢 GCP",
                "redFlags": "None",
                "cvAction": "強調大規模 pipeline 成本優化",
                "cvVersion": "",
                "coverLetter": "",
                "jdSummary": "Design multi-region ad-tech pipelines.",
                "notes": "",
                "link": "https://job-boards.greenhouse.io/appier/jobs/12345",
                "scoreComp": 5,
                "scoreTech": 5,
                "appliedDate": "",
            },
        ]

    def tearDown(self) -> None:
        for p in reversed(self._patches):
            p.stop()
        self._tmp_dir.cleanup()

    async def test_get_tailoring_context_url_fast_path_skips_live_fetch(self) -> None:
        fake_client = _FakeGasClient(self.sample_rows)
        mock_fetch = AsyncMock()

        with (
            patch.object(server, "_get_client", return_value=fake_client),
            patch.object(server, "fetch_job_posting_from_web", mock_fetch),
        ):
            res = await server.get_tailoring_context("https://www.104.com.tw/job/7bsyk?jobsource=hotjob")

        self.assertTrue(res["ok"])
        self.assertTrue(res["foundInSheet"])
        self.assertFalse(res["liveJdFetched"])
        self.assertNotIn("liveJd", res)
        mock_fetch.assert_not_awaited()

        job = res["job"]
        for key in (
            "company",
            "role",
            "tier",
            "totalScore",
            "mustHaveMatch",
            "niceToHaveMatch",
            "redFlags",
            "cvAction",
            "cvVersion",
            "coverLetter",
            "jdSummary",
            "notes",
            "link",
        ):
            self.assertIn(key, job)
        self.assertEqual(job["company"], "Appier")
        self.assertEqual(job["cvVersion"], "v1-general")
        self.assertEqual(job["coverLetter"], "您好，既有自薦信內容。")

        ctx = res["candidateContext"]
        self.assertEqual(ctx["missingLocalFiles"], ["shared/cover_letter_voice.md"])
        self.assertTrue(ctx["localFiles"]["profile"])
        self.assertTrue(ctx["localFiles"]["evidenceBank"])
        self.assertFalse(ctx["localFiles"]["coverLetterVoice"])

    async def test_get_tailoring_context_refreshes_jd_when_empty_or_requested(self) -> None:
        fake_client = _FakeGasClient(self.sample_rows)
        mock_fetch = AsyncMock(
            return_value={
                "ok": True,
                "closed": False,
                "source": "104",
                "company": "TrendAI",
                "role": "Applied AI Engineer",
                "link": "https://www.104.com.tw/job/83wqg",
                "jdText": "Build production RAG pipelines",
                "apply_analysis": {
                    "estimated_applicants": 12,
                    "applicant_range": "11~30 人",
                    "skills": ["Python 92% (11)", "Docker 50% (6)"],
                },
            }
        )

        with (
            patch.object(server, "_get_client", return_value=fake_client),
            patch.object(server, "fetch_job_posting_from_web", mock_fetch),
        ):
            # Case 1: jdSummary is empty -> auto-fetches live JD with include_analysis=True
            res_empty = await server.get_tailoring_context("TrendAI Applied AI")
            self.assertTrue(res_empty["ok"])
            self.assertTrue(res_empty["foundInSheet"])
            self.assertTrue(res_empty["liveJdFetched"])
            self.assertEqual(res_empty["job"]["company"], "TrendAI")
            self.assertEqual(res_empty["liveJd"]["apply_analysis"]["estimated_applicants"], 12)
            mock_fetch.assert_awaited_once_with("https://www.104.com.tw/job/83wqg", include_analysis=True)

            # Case 2: jdSummary is present, but refresh_jd=True forces live fetch
            mock_fetch.reset_mock()
            res_refresh = await server.get_tailoring_context("Appier", refresh_jd=True)
            self.assertTrue(res_refresh["ok"])
            self.assertTrue(res_refresh["liveJdFetched"])
            # Also confirms "Appier" wasn't misread as a 104 job slug, and lookup_job fetched cvVersion
            self.assertEqual(res_refresh["job"]["cvVersion"], "v1-general")
            mock_fetch.assert_awaited_once_with("https://www.104.com.tw/job/7bsyk", include_analysis=True)

    async def test_get_tailoring_context_unmatched_query_returns_error(self) -> None:
        fake_client = _FakeGasClient(self.sample_rows)
        with patch.object(server, "_get_client", return_value=fake_client):
            res = await server.get_tailoring_context("NonexistentCorp Staff Engineer")
        self.assertFalse(res["ok"])
        self.assertFalse(res["foundInSheet"])

    async def test_record_tailoring_result_updates_only_cv_version_cover_letter_and_notes(self) -> None:
        fake_client = _FakeGasClient(self.sample_rows)

        with patch.object(server, "_get_client", return_value=fake_client):
            res1 = await server.record_tailoring_result(
                job_url="https://www.104.com.tw/job/7bsyk?jobsource=hotjob",
                cv_version="v2026-12-07-appier-sde",
                cover_letter_text="您好，我過去三年主導 Python 與 Airflow 資料管線重構...",
                note_append="[Tailoring] 已客製 Airflow 量化履歷與 104 自薦信",
            )

        self.assertTrue(res1["ok"])
        self.assertEqual(res1["rowIndex"], 4)
        self.assertEqual(res1["cvVersion"], "v2026-12-07-appier-sde")
        self.assertTrue(res1["coverLetterUpdated"])
        self.assertTrue(res1["notesUpdated"])
        self.assertEqual(res1["apply_url"], "https://www.104.com.tw/job/7bsyk?apply-form")
        self.assertEqual(len(fake_client.save_calls), 1)

        sent = fake_client.save_calls[0]
        self.assertEqual(set(sent.keys()), {"rowIndex", "cvVersion", "coverLetter", "notes", "lastSynced"})
        self.assertEqual(sent["rowIndex"], 4)
        self.assertEqual(sent["cvVersion"], "v2026-12-07-appier-sde")
        self.assertEqual(sent["coverLetter"], "您好，我過去三年主導 Python 與 Airflow 資料管線重構...")
        self.assertEqual(sent["notes"], "[結論] 主力目標。\n[Tailoring] 已客製 Airflow 量化履歷與 104 自薦信")
        for forbidden in ("status", "scoreComp", "scoreTech", "scoreLoc", "scoreCult", "qolMod", "appliedDate", "round1"):
            self.assertNotIn(forbidden, sent)

        # Bare 104 ID without cover_letter_text / note_append: omits coverLetter & notes, still returns apply_url
        with patch.object(server, "_get_client", return_value=fake_client):
            res2 = await server.record_tailoring_result(
                job_url="83wqg",
                cv_version="v2026-12-07-trend-ai",
            )
        self.assertTrue(res2["ok"])
        self.assertFalse(res2["coverLetterUpdated"])
        self.assertFalse(res2["notesUpdated"])
        self.assertEqual(res2["apply_url"], "https://www.104.com.tw/job/83wqg?apply-form")
        sent2 = fake_client.save_calls[1]
        self.assertEqual(set(sent2.keys()), {"rowIndex", "cvVersion", "lastSynced"})

        # Non-104 listing (Greenhouse): persists coverLetter (AH) and does NOT return a 104 apply_url
        with patch.object(server, "_get_client", return_value=fake_client):
            res_gh = await server.record_tailoring_result(
                job_url="https://job-boards.greenhouse.io/appier/jobs/12345",
                cv_version="v2026-12-07-appier-staff",
                cover_letter_text="Hi Hiring Team, I have owned multi-source Airflow pipelines...",
            )
        self.assertTrue(res_gh["ok"])
        self.assertTrue(res_gh["coverLetterUpdated"])
        self.assertNotIn("apply_url", res_gh)
        sent_gh = fake_client.save_calls[2]
        self.assertEqual(set(sent_gh.keys()), {"rowIndex", "cvVersion", "coverLetter", "lastSynced"})

        # Unfound URL must NOT call save_job
        with patch.object(server, "_get_client", return_value=fake_client):
            res_missing = await server.record_tailoring_result(
                job_url="https://www.104.com.tw/job/missing9",
                cv_version="v1",
            )
        self.assertFalse(res_missing["ok"])
        self.assertFalse(res_missing["found"])
        self.assertEqual(len(fake_client.save_calls), 3)

    async def test_gas_client_preserves_optional_cover_letter_and_transmits_when_set(self) -> None:
        captured_payloads: list[dict[str, Any]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            captured_payloads.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, json={"ok": True, "inserted": 0, "updated": 1, "errors": []})

        real_async_client = httpx.AsyncClient

        def mock_async_client(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
            kwargs["transport"] = httpx.MockTransport(handler)
            return real_async_client(*args, **kwargs)

        client = AppsScriptClient(
            config_loader.TrackerConfig(
                apps_script_url="https://script.google.com/macros/s/fake/exec",
                secret_token="test-token",
            )
        )

        with patch.object(httpx, "AsyncClient", side_effect=mock_async_client):
            await client.batch_upsert_jobs(
                [
                    {"company": "Appier", "role": "SDE", "coverLetter": None, "cvVersion": None},
                    {"company": "TrendAI", "role": "AI", "coverLetter": "Custom letter"},
                ]
            )
            await client.save_job({"rowIndex": 4, "cvVersion": "v2", "coverLetter": "Saved AH text", "notes": None})

        batch_records = captured_payloads[0]["records"]
        self.assertNotIn("coverLetter", batch_records[0])
        self.assertNotIn("cvVersion", batch_records[0])
        self.assertEqual(batch_records[1]["coverLetter"], "Custom letter")

        single_record = captured_payloads[1]["record"]
        self.assertEqual(single_record, {"rowIndex": 4, "cvVersion": "v2", "coverLetter": "Saved AH text"})

    async def test_gas_client_sheet_name_forwarding(self) -> None:
        captured_requests: list[tuple[str, dict[str, Any]]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "GET":
                captured_requests.append(("GET", dict(request.url.params)))
                return httpx.Response(200, json={"ok": True, "jobs": [], "found": False})
            captured_requests.append(("POST", json.loads(request.content.decode("utf-8"))))
            return httpx.Response(200, json={"ok": True, "inserted": 1, "updated": 0, "errors": []})

        real_async_client = httpx.AsyncClient

        def mock_async_client(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
            kwargs["transport"] = httpx.MockTransport(handler)
            return real_async_client(*args, **kwargs)

        client = AppsScriptClient(
            config_loader.TrackerConfig(
                apps_script_url="https://script.google.com/macros/s/fake/exec",
                secret_token="test-token",
            )
        )

        with patch.object(httpx, "AsyncClient", side_effect=mock_async_client):
            await client.list_jobs(include_details=True)
            await client.list_jobs(include_details=True, sheet_name="Overseas")
            await client.lookup_job(url="https://example.com/1", sheet_name="Overseas")
            await client.save_job({"company": "Co", "role": "DE"}, sheet_name="Overseas")
            await client.batch_upsert_jobs([{"company": "Co", "role": "DE"}], sheet_name="Overseas")
            await client.batch_update_status([{"link": "https://example.com/1", "status": "Applied"}], sheet_name="Overseas")

        self.assertNotIn("sheetName", captured_requests[0][1])
        self.assertEqual(captured_requests[1][1].get("sheetName"), "Overseas")
        self.assertEqual(captured_requests[2][1].get("sheetName"), "Overseas")
        self.assertEqual(captured_requests[3][1].get("sheetName"), "Overseas")
        self.assertEqual(captured_requests[4][1].get("sheetName"), "Overseas")
        self.assertEqual(captured_requests[5][1].get("sheetName"), "Overseas")


if __name__ == "__main__":
    unittest.main()
