# Cover Letter Voice & Style Guide

> Copy this file to `shared/cover_letter_voice.md` (gitignored) and replace the samples below with 1–2 real cover letters or recruiter messages you actually wrote.
> The MCP tailoring workflow uses this file to match your natural phrasing instead of generating generic AI templates.

## Anti-Cliché Style Rules (De-AI)

1. **Ban sycophantic / AI filler phrases:**
   - **ZH taboos:** 「深感榮幸」、「為貴司賦能」、「賦能」、「高度熱忱」、「作為一名熱忱的...」、「至關重要」、「深入探討」、「不僅僅是...更是...」、「在此背景下」、「致力於」、「期許能成為貴公司的一員」
   - **EN taboos:** "I am thrilled to apply", "passionate self-starter", "leverage synergies", "hit the ground running", "fast-paced environment", "I believe I would be a great fit"
2. **No 4-byte Unicode emojis** (e.g., 🚀, 🎯, 💡, 💼) — 104 and ATS text fields can truncate or mangle them. Use plain prose, `[ 標籤 ]`, or `●` only when helpful.
3. **Break robotic symmetry:** Vary sentence length and avoid repetitive 3-part parallel templates. Write like an engineer explaining concrete work to a hiring manager.
4. **Anchor every claim in real evidence:** Reference actual project scope, engineering trade-offs, bottlenecks solved, and verified numbers from `shared/profile.md` and `shared/evidence_bank.md`. Never fabricate metrics or claim tools you have not used.
5. **Target length & language:**
   - **104 / Traditional Chinese JD:** ~180–300 Chinese characters (concise, scannable in 104's HR preview window).
   - **English JD:** ~120–180 words, crisp and direct.
   - Match the JD's language unless the user specifies otherwise.

---

## Sample 1 — Traditional Chinese (104 / Recruiter Note)

您好，

目前有約 3 年資料與 AI 工程實戰經驗，主要用 Python、SQL、Airflow 與 Docker 建置端到端資料管線與後端 API。看到貴團隊在找熟悉資料平台重構與 RAG 落地的工程師，和我過去在內部資料平台處理排程瓶頸與檢索準確率調校的經驗很接近。

上一個專案中，我負責把原本靠人工腳本串接的每日報表與知識庫流程改寫為 Airflow DAG 搭配增量更新與自動化資料驗證，讓端到端處理時間從 4 小時縮短到 40 分鐘，也讓業務端排查異常不再依賴工程師手動重跑。針對貴職缺提到的多來源資料整合與模型回應穩定度，這套從 ingestion、品質監控到查詢效能調校的實作經驗應該能直接派上用場。

履歷已附上細節，方便的話期待安排時間聊聊團隊目前的資料架構與優先痛點。

---

## Sample 2 — Concise English (Direct Application / Greenhouse / Workday)

Hi Hiring Team,

I am applying for the Senior Data / Applied AI Engineer role. Over the past few years I have owned Python/SQL data pipelines, Airflow orchestration, and production LLM/RAG APIs, focusing on reliability and measurable latency or operational-cost trade-offs rather than one-off prototypes.

Most recently, I redesigned our daily ingestion and retrieval pipeline with incremental loads, schema validation, and retrieval evaluation checks—cutting end-to-end runtime from ~4 hours to 40 minutes and eliminating recurring manual backfills. Because this role centers on scaling multi-source ingestion while keeping downstream analytics and AI features reliable, I would love to share how those trade-offs map to your current stack.

Thanks for your time, and I look forward to speaking with the team.

---

## Personal Preferences (Optional)

- **Greeting style:** `您好，` (ZH) / `Hi Hiring Team,` (EN)
- **Sign-off:** Short and direct; no exaggerated flattery.
- **AI-assisted disclosure note:** Off by default (enable only if you want a brief footer such as `（本信經個人整理審閱後投遞）`).
