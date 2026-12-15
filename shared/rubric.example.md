# Job Application Scoring Rubric

## Weighted Total & Tier Formula (Computed by Google Sheet)

```text
total = (scoreComp * 2) + (scoreTech * 2) + scoreLoc + scoreCult + qolMod
maximum = 32
```

- **Tier C**: `scoreComp <= 1` OR `scoreTech <= 1` (Hard Veto) OR `total < 16`
- **Tier B**: `scoreComp == 2` OR `scoreTech == 2` (Cap)
- **Tier S**: `total >= 27`
- **Tier A**: `total >= 22`
- **Tier B**: otherwise

## Dimensions

Score `scoreComp`, `scoreTech`, `scoreLoc`, `scoreCult` as integers `1–5`, and `qolMod` as an integer `-2` to `+2`:

- **scoreComp (購買力, 2x weight)**: Realistic annual offer for the candidate's profile and target market (replace placeholders below in your local gitignored `shared/rubric.md`):
  - `5`: `<STRETCH_BAND>` (top target / Tier 1, or equivalent local/easy visa)
  - `4`: `<TARGET_BAND>` (target range / Tier 2)
  - `3`: `<MARKET_MID_BAND>` (market mid-band / Tier 3)
  - `2`: `<BELOW_TARGET_BAND>` (below target / Tier 4)
  - `1`: `<BELOW_FLOOR>` (**Hard Veto -> Tier C**)
  - If posting says `待遇面議`, estimate realistically based on company tier, industry, and role.
- **scoreTech (技術與發展, 2x weight)**:
  - `5`: Modern data/AI/RAG/cloud/Airflow/API ownership
  - `3`: Standard production ETL/BI
  - `2`: Legacy/ops-heavy or narrow specialized data scope
  - `1`: Wrong career track (PM/Marketing/Sales), pure legacy maintenance, OR disguised non-eng roles (IT support, ISO/compliance paperwork, no-code/low-code "AI" with no real coding stack) (**Hard Veto -> Tier C**)
- **scoreLoc (純物理通勤與簽證, 1x weight)**: Pure physical commute from `<YOUR_COMMUTE_ANCHOR>` (e.g. your home district/city) or visa feasibility ONLY (do NOT factor WFH/Hybrid here):
  - `5`: <= 6 km (<= 20 min commute) or local/easy visa
  - `3`: 6–9 km (20–30 min commute) or visa uncertainty
  - `1`: > 9 km OR > 30 min peak commute or hard/no visa
- **scoreCult (純工程文化與團隊體質, 1x weight)**: Engineering culture, code review, tech debt, cross-team friction, growth & industry outlook ONLY (do NOT factor PTO/WFH/office hardware here):
  - `5`: Strong modern engineering culture & growth
  - `3`: Standard / neutral
  - `1`: Toxic / heavy bureaucracy / major red flags
- **qolMod (生活品質與制度紅利, -2 to +2)**:
  - `+1` for PTO better than statutory minimum (e.g., >= 12–15d Day-1 PTO)
  - `+1` for Hybrid/Remote flexibility
  - `-1` for old office / poor hardware
  - `-1` for strict punch-in / high-stress OT or excessive non-eng chores

## Required Output Fields for `save_job` / `batch_upsert_jobs`

- `company`: Company name from the job posting
- `role`: Job title from the job posting
- `link`: Canonical job URL (strip query params & trailing slashes)
- `region`: `"TW"`, `"US"`, or `"EU"`
- `visa`: One of `"Local (TW)"`, `"Visa Sponsored + Reloc"`, `"Visa Sponsored Only"`, `"No Sponsorship"`, `"Unclear"`
- `source`: `"104"`, `"Google Careers"`, `"Trend Micro Careers"`, `"Appier Careers"`, `"Greenhouse"`, `"LinkedIn"`, `"Workday"`, etc.
- `status`: Default `"Wishlist"` (valid: `Wishlist`, `Applied`, `OA/Take-home`, `1st Round`, `2nd Round`, `Final Round`, `Offer`, `Declined`, `Rejected`, `Ghosted`, `Closed`; use `Declined` when the candidate opts out/declines an invite, interview, or offer)
- `location`: Office city/district or remote location
- `workMode`: Strictly `"Onsite"`, `"Hybrid"`, or `"Remote"`
- `comp`: Realistic annual total-comp estimate (e.g. `"<CURRENCY> <ESTIMATED_RANGE> (est. from 面議)"` or converted monthly * 14)
- `techStack`: Comma-separated key technologies from the JD
- `mustHaveMatch`: 對照基本條件（直球），標註綠燈與黃燈匹配項，例如：`🟢 Python/Airflow/API (4y+)｜🟡 GCP 基礎`
- `niceToHaveMatch`: 對照偏好條件（變速球），標註綠燈與可用相近經驗補強的黃燈項，例如：`🟢 Docker/FastAPI｜🟡 缺 K8s（以 Docker/Nginx 補強）`
- `redFlags`: 完全不具備的紅燈技能（界外球），必須以 `"🔴 "` 開頭加上純英文標準化技術關鍵字並以逗號分隔（例如：`🔴 Kubernetes, Kafka, Celery`；若無則輸出 `"None"`），以利 Google Sheet `COUNTIF` 統計
- `cvAction`: 條列針對此職缺的 2–3 項具體履歷調整與數據量化建議
- `scoreComp`, `scoreTech`, `scoreLoc`, `scoreCult`: Integers `1–5`
- `qolMod`: Integer `-2` to `2`
- `jdSummary`: Concise Traditional Chinese summary (1–2 sentences) of the role and core responsibilities
- `notes`: 嚴格按照三段式精簡繁體中文格式輸出（可換行）：
  ```text
  [結論] 一句話投遞建議（主力目標 / 練手感 / 探測職等 / 跳過）與核心定位判斷。
  [隱藏紅旗] 條列 1–3 項關鍵職涯、薪資帶或工作內容風險。
  [亮點與破局] 核心優勢、薪資預估理由，以及面試或談薪的破局策略。
  ```
- `postingFreshness` *(optional, AI 欄 `更新/活躍度`)*: 單一參考欄位，合併記錄職缺更新日與 HR 活躍訊號（依各平台格式彈性填入，例如 104：`2026-12-10｜2 天內聯絡過求職者｜徵才行為活躍`、Yourator：`一週內更新`、Workday：`Posted Yesterday`、Greenhouse/Ashore：`2026-12-11`）
- `companyHealth` *(optional, AJ 欄 `公司體檢`)*: 員工視角公司體檢（單筆深度評估、投遞/寫自薦信前、或透過 `company_health_check` 執行；初篩批次可留空），嚴格依以下五段精簡繁體中文格式輸出並誠實標註樣本量與偏差：
  ```text
  🟢/🟡/🔴 [總結] 一句話定位（例：合法、穩定、不加班，但員工不快樂；註明樣本偏小／偏向離職者視角）
  [勞資] 近 3 年勞動法令違規次數（勞基法/性平法/就服法）與裁罰/欠薪/爭議新聞
  [評價] 面試趣/GoodJob/PTT/Glassdoor 綜合分數（對照全站）、核心細項與平均在職年資（流動率訊號）
  [工時薪資] 日/週均工時、加班頻率、實報薪資樣本（標註職稱與年份）與福利表落差
  [體質] 上市櫃/興櫃/母公司背景、成立年份、近期營收/EPS/毛利率或募資與成長趨勢
  ```
  - 燈號：`🟢` 體質與口碑俱佳、`🟡` 合法穩定但有明顯短板或樣本有限、`🔴` 重大勞資違法／欠薪裁員或高壓毒文化紅旗。
  - 若實查結果與原本僅靠 JD 預估的 `scoreCult`（S 欄）或 `qolMod`（T 欄）有明顯落差，請透過 `record_company_health_check` 同步校準。
