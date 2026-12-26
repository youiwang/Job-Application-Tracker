let _configPromise = null;
let _profilePromise = null;
let _rubricPromise = null;

async function getConfig() {
  if (!_configPromise) {
    _configPromise = (async () => {
      const res = await fetch(chrome.runtime.getURL("shared/config.json"));
      if (!res.ok) {
        throw new Error(
          "Missing extension/shared/config.json — create shared/config.json, run 'python shared/sync.py', then reload the extension.",
        );
      }
      return res.json();
    })().catch((err) => {
      _configPromise = null;
      throw err;
    });
  }
  return _configPromise;
}

async function getCandidateProfile() {
  if (!_profilePromise) {
    _profilePromise = (async () => {
      const res = await fetch(chrome.runtime.getURL("shared/profile.md"));
      if (!res.ok) {
        throw new Error(
          "Missing extension/shared/profile.md — create shared/profile.md, run 'python shared/sync.py', then reload the extension.",
        );
      }
      return (await res.text()).trim();
    })().catch((err) => {
      _profilePromise = null;
      throw err;
    });
  }
  return _profilePromise;
}

async function getScoringRubric() {
  if (!_rubricPromise) {
    _rubricPromise = (async () => {
      const res = await fetch(chrome.runtime.getURL("shared/rubric.md"));
      if (!res.ok) {
        throw new Error(
          "Missing extension/shared/rubric.md — run 'python shared/sync.py', then reload the extension.",
        );
      }
      const full = (await res.text()).trim();
      const cutIdx = full.indexOf("## Required Output Fields");
      return (cutIdx !== -1 ? full.slice(0, cutIdx) : full).trim();
    })().catch((err) => {
      _rubricPromise = null;
      throw err;
    });
  }
  return _rubricPromise;
}

function extractHtmlErrorText(html) {
  if (!html) return "";
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const raw = bodyMatch ? bodyMatch[1] : html;
  const cleaned = raw
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned) return cleaned.slice(0, 300);
  if (titleMatch) return titleMatch[1].trim().slice(0, 150);
  return html.slice(0, 150);
}

async function parseAppsScriptResponse(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    console.error("[JTS-GAS] Non-JSON response", {
      status: res.status,
      url: res.url,
      snippet: text.slice(0, 2000),
    });
    const detail = extractHtmlErrorText(text);
    throw new Error(`Apps Script 錯誤 (Status ${res.status}): ${detail}`);
  }
}

async function lookupJobInSheet(cfg, { url = "", company = "", role = "" } = {}) {
  const params = new URLSearchParams({
    token: cfg.SECRET_TOKEN,
    url,
    company,
    role,
  });
  const res = await fetch(`${cfg.APPS_SCRIPT_URL}?${params.toString()}`, {
    credentials: "omit",
  });
  return parseAppsScriptResponse(res);
}

async function saveJobToSheet(cfg, record) {
  const res = await fetch(cfg.APPS_SCRIPT_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ token: cfg.SECRET_TOKEN, record }),
    credentials: "omit",
  });
  return parseAppsScriptResponse(res);
}

async function markJobAppliedInSheet(msg) {
  const cfg = await getConfig();
  const body = {
    token: cfg.SECRET_TOKEN,
    action: "markApplied",
    link: msg.link || msg.url || "",
    company: msg.company || "",
    role: msg.role || "",
    status: msg.status || "Applied",
    appliedDate: typeof msg.appliedDate === "string" ? msg.appliedDate.trim() : "",
    cvVersion: typeof msg.cvVersion === "string" ? msg.cvVersion.trim() : "",
    lastSynced:
      msg.lastSynced || new Date().toLocaleString("zh-TW", { hour12: false }),
  };
  if (typeof msg.coverLetter === "string" && msg.coverLetter.trim()) {
    body.coverLetter = msg.coverLetter.trim();
  }
  if (msg.rowIndex) {
    body.rowIndex = msg.rowIndex;
  }
  if (msg.createIfMissing) {
    body.createIfMissing = true;
    if (msg.fallbackRecord && typeof msg.fallbackRecord === "object") {
      body.fallbackRecord = msg.fallbackRecord;
    }
  }

  const res = await fetch(cfg.APPS_SCRIPT_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(body),
    credentials: "omit",
  });
  const data = await parseAppsScriptResponse(res);
  if (
    data?.ok &&
    data.action !== "markApplied" &&
    !data.record &&
    !data.notFound
  ) {
    return {
      ok: false,
      error:
        "Apps Script 尚未更新部署（缺少 markApplied action）。請貼上最新 apps-script/code.gs 並部署「新版本」。",
    };
  }
  return data;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "LOOKUP_JOB") {
    getConfig()
      .then((cfg) =>
        lookupJobInSheet(cfg, {
          url: msg.url || "",
          company: msg.company || "",
          role: msg.role || "",
        }),
      )
      .then((data) => sendResponse(data))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "SAVE_JOB") {
    getConfig()
      .then((cfg) => saveJobToSheet(cfg, msg.record))
      .then((data) => sendResponse(data))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "MARK_JOB_APPLIED") {
    markJobAppliedInSheet(msg)
      .then((data) => sendResponse(data))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "SCORE_JD") {
    scoreWithGemini(msg.scraped)
      .then((scored) => sendResponse({ ok: true, scored }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "BUILD_PROMPT") {
    buildManualPrompt(msg.scraped || {})
      .then((prompt) => sendResponse({ ok: true, prompt }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "BUILD_HEALTH_CHECK_PROMPT") {
    try {
      const prompt = buildCompanyHealthPrompt(msg.payload || {});
      sendResponse({ ok: true, prompt });
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
    return true;
  }

  if (msg.type === "LIST_JOBS") {
    getConfig()
      .then((cfg) => {
        const params = new URLSearchParams({
          token: cfg.SECRET_TOKEN,
          action: "list",
        });
        return fetch(`${cfg.APPS_SCRIPT_URL}?${params.toString()}`, {
          credentials: "omit",
        });
      })
      .then(parseAppsScriptResponse)
      .then((data) => sendResponse(data))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "BATCH_UPSERT_JOBS") {
    getConfig()
      .then((cfg) =>
        fetch(cfg.APPS_SCRIPT_URL, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({
            token: cfg.SECRET_TOKEN,
            action: "batchUpsert",
            records: msg.records || [],
          }),
          credentials: "omit",
        }),
      )
      .then(parseAppsScriptResponse)
      .then((data) => sendResponse(data))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "BATCH_UPDATE_STATUS") {
    getConfig()
      .then((cfg) =>
        fetch(cfg.APPS_SCRIPT_URL, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({
            token: cfg.SECRET_TOKEN,
            action: "batchStatus",
            updates: msg.updates || [],
          }),
          credentials: "omit",
        }),
      )
      .then(parseAppsScriptResponse)
      .then((data) => sendResponse(data))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "FETCH_104_JD") {
    fetch104JobDetail(msg.jobId)
      .then((detail) => sendResponse({ ok: true, detail }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "BUILD_BATCH_PROMPT") {
    buildBatchPrompt(msg.jobs || [])
      .then((prompt) => sendResponse({ ok: true, prompt }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});

let nextDnrRuleId = 10000;

function stripHtmlAndCompact(text) {
  if (!text) return "";
  return String(text)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function detect104WorkMode(jobDetail, fullText) {
  const remoteDesc =
    jobDetail?.remoteWork?.description ||
    jobDetail?.remoteWorkType ||
    "";
  const combined = `${remoteDesc} ${fullText || ""}`;
  if (/部分遠端|混合辦公|混合工作|hybrid/i.test(combined)) return "Hybrid";
  if (/完全遠端|全遠端|遠端工作|可遠端|居家辦公|100%\s*remote|\bremote\b/i.test(combined) && !/不可遠端|非遠端|not remote/i.test(combined)) {
    return "Remote";
  }
  return "Onsite";
}

async function fetch104JobDetail(jobId) {
  const cleanId = String(jobId || "").trim();
  if (!cleanId) throw new Error("Missing 104 jobId");

  const ruleId = nextDnrRuleId++;
  if (nextDnrRuleId > 99000) nextDnrRuleId = 10000;

  const ajaxUrl = `https://www.104.com.tw/job/ajax/content/${encodeURIComponent(cleanId)}`;
  const refererUrl = `https://www.104.com.tw/job/${encodeURIComponent(cleanId)}`;

  if (chrome.declarativeNetRequest?.updateSessionRules) {
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [
        {
          id: ruleId,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              { header: "Referer", operation: "set", value: refererUrl },
              { header: "Origin", operation: "set", value: "https://www.104.com.tw" },
            ],
          },
          condition: {
            urlFilter: `||www.104.com.tw/job/ajax/content/${cleanId}`,
            resourceTypes: ["xmlhttprequest", "other"],
          },
        },
      ],
    });
  }

  try {
    const res = await fetch(ajaxUrl, {
      method: "GET",
      credentials: "omit",
      headers: { Accept: "application/json, text/plain, */*" },
    });
    if (!res.ok) {
      throw new Error(`104 API HTTP ${res.status}`);
    }
    const json = await res.json();
    const d = json?.data;
    if (!d || (!d.header && !d.jobDetail)) {
      throw new Error(json?.errorMsg || "104 職缺資料為空或已關閉");
    }

    const header = d.header || {};
    const jobDetail = d.jobDetail || {};
    const condition = d.condition || {};
    const welfare = d.welfare || {};

    const company = (header.custName || "").trim();
    const role = (header.jobName || "").trim();
    const rawSalary = (jobDetail.salary || "").trim();
    const location = [jobDetail.addressRegion || "", jobDetail.addressDetail || ""]
      .filter(Boolean)
      .join(" ")
      .trim();

    const desc = stripHtmlAndCompact(jobDetail.jobDescription || "");
    const otherReq = stripHtmlAndCompact(condition.other || "");
    const skills = Array.isArray(condition.skill)
      ? condition.skill.map((s) => s.description).filter(Boolean)
      : [];
    const specialties = Array.isArray(condition.specialty)
      ? condition.specialty.map((s) => s.description).filter(Boolean)
      : [];
    const reqMeta = [
      condition.workExp ? `經歷:${condition.workExp}` : "",
      condition.edu ? `學歷:${condition.edu}` : "",
      skills.length ? `技能:${skills.join(", ")}` : "",
      specialties.length ? `工具:${specialties.join(", ")}` : "",
      jobDetail.remoteWork?.description
        ? `遠端:${jobDetail.remoteWork.description}`
        : "",
    ]
      .filter(Boolean)
      .join(" | ");

    const welfareTags = Array.isArray(welfare.tag) ? welfare.tag.join(", ") : "";
    const welfareText = stripHtmlAndCompact(welfare.welfare || "").slice(0, 900);
    const welfareLine = [welfareTags, welfareText].filter(Boolean).join(" / ");

    // Keep full JD details (responsibilities, requirements, bonus/PTO welfare) for accurate batch screening (~4,200 chars cap)
    const parts = [];
    if (desc) parts.push(`【工作內容】${desc.slice(0, 2200)}`);
    if (reqMeta) parts.push(`【條件】${reqMeta}`);
    if (otherReq) parts.push(`【其他條件】${otherReq.slice(0, 1200)}`);
    if (welfareLine) parts.push(`【福利】${welfareLine.slice(0, 900)}`);
    const jdCompact = parts.join("\n").slice(0, 4200);

    const workMode = detect104WorkMode(
      jobDetail,
      `${role} ${desc} ${otherReq} ${welfareLine}`,
    );

    return {
      jobId: cleanId,
      link: `https://www.104.com.tw/job/${cleanId}`,
      company,
      role,
      rawSalary,
      location,
      workMode,
      jdCompact,
    };
  } finally {
    if (chrome.declarativeNetRequest?.updateSessionRules) {
      chrome.declarativeNetRequest
        .updateSessionRules({ removeRuleIds: [ruleId] })
        .catch(() => {});
    }
  }
}

async function buildBatchPrompt(jobs) {
  const [profile, rubric] = await Promise.all([
    getCandidateProfile(),
    getScoringRubric(),
  ]);

  const compactJobs = jobs.map((j, idx) => ({
    id: j.id ?? idx + 1,
    co: j.company || "",
    role: j.role || "",
    sal: j.rawSalary || "",
    loc: j.location || "",
    modeHint: j.workMode || "Onsite",
    jd: (j.jdCompact || j.jdText || "").slice(0, 4000),
  }));

  return `You are a candid technical career advisor batch-screening ${compactJobs.length} job postings against this candidate profile (Stage 1: JD-only fit screening):
${profile}

${rubric}

---
### Output Instructions (STRICT — 2 Steps)
Evaluate ALL ${compactJobs.length} jobs independently against the **absolute rubric**—do NOT skip any job and do NOT inflate the "best-looking" job in a weak batch via cross-item comparison.

1. **Brief Critical Pre-Check (逐筆紅旗快評，先思考再打分):**
   Before the JSON block, write **2–3 concise Traditional Chinese bullet lines per \`id\`** covering:
   - **定位與硬傷**：是否偏離工程主線、門檻全不拘／跨角色救火風險，以及真實技術缺口（含領域／底層技術）。
   - **薪資與福利打折**：若標示區間含浮動／獲利連結獎金或未保證項目，請保守打折估計（不要無根據估到上緣）。
   - **Rubric 獨立核對**：說明 \`scoreComp / scoreTech / scoreLoc / scoreCult / qolMod\` 的給分依據。

2. **Structured JSON Array (Required at the VERY END):**
   After the pre-check, output a single valid \`\`\`json code block containing a JSON array of exactly ${compactJobs.length} objects matching this schema:

\`\`\`json
[
  {
    "id": 1,
    "comp": "Realistic annual total-comp estimate (discount floating/profit-linked bonuses; est. from 面議 or monthly*14)",
    "workMode": "Onsite | Hybrid | Remote",
    "techStack": "Python, SQL, Airflow, Docker",
    "mustHaveMatch": "🟢 匹配項｜🟡 需補強項",
    "niceToHaveMatch": "🟢 加分項｜🟡 可替代項",
    "redFlags": "🔴 Kubernetes, Kafka (純英文標準化關鍵字，無則 None)",
    "cvAction": "1-2項精簡履歷調整與量化建議",
    "scoreComp": 3,
    "scoreTech": 3,
    "scoreLoc": 5,
    "scoreCult": 3,
    "qolMod": 0,
    "jdSummary": "1-2句繁體中文職責摘要",
    "notes": "[結論] 主力目標/練手感/探測職等/跳過 + 一句話定位（初篩未做公司體檢）\\n[隱藏紅旗] 1-3項關鍵職涯、薪資或工作內容風險\\n[亮點與破局] 優勢、薪資預估理由與面試/談薪切入點"
  }
]
\`\`\`

Rules:
- Keep \`id\` identical to the input \`id\`. Do NOT output \`company\`, \`role\`, \`location\`, \`link\`, or \`companyHealth\`.
- **Do NOT run batch Web Search or output \`companyHealth\`** (multi-company web search in one turn dilutes search depth and misses negative reviews; deep single-company health checks are run separately on Tier S / A finalists).
- **Conservative baseline without company health check**: Set \`scoreCult\` to \`3\` (neutral) by default unless the JD itself reveals clear positive or negative engineering culture signals—NEVER inflate \`scoreCult\` to 4–5 based on startup hype or unverified claims. Score \`qolMod\` strictly from explicit JD facts (Hybrid/Remote, Day-1/better-than-statutory PTO, explicit OT/shift/non-eng chores).
- \`workMode\` must be strictly \`"Onsite"\`, \`"Hybrid"\`, or \`"Remote"\`.
- \`scoreComp\`, \`scoreTech\`, \`scoreLoc\`, \`scoreCult\` must be integers 1–5; \`qolMod\` integer -2 to 2.
- Keep both the pre-check bullets and JSON text fields concise so the full ${compactJobs.length}-item JSON array at the end is never truncated.

Jobs Batch (${compactJobs.length} items, compact JSON):
${JSON.stringify(compactJobs)}`;
}

async function buildBasePrompt(scraped) {
  const [profile, rubric] = await Promise.all([
    getCandidateProfile(),
    getScoringRubric(),
  ]);
  const jdText =
    typeof scraped.jdText === "string" ? scraped.jdText.slice(0, 24000) : "";

  return `You are a technical career advisor evaluating a job posting against this candidate profile:
${profile}

${rubric}

Job Posting:
Title: ${scraped.role || ""}
Company: ${scraped.company || ""}
Raw Salary Field: ${scraped.rawSalary || ""}
Location: ${scraped.location || ""}
JD Text: ${jdText}`;
}

async function buildManualPrompt(scraped) {
  const basePrompt = await buildBasePrompt(scraped);
  return `${basePrompt}

---
### Output Instructions
1. **Deep-Dive Role Fit Analysis (Traditional Chinese):** First, give me a candid breakdown of this role—highlight hidden red flags, interview focus areas, realistic salary negotiation leverage, and whether it's worth applying.
2. **Employee-Perspective Company Health Check (員工視角公司體檢 — 請開啟網頁搜尋查證):** Next, evaluate the company from an employee's perspective across 4 pillars (strictly factual—never fabricate numbers; if sample size is small or no public record exists, state it explicitly and note former-employee review bias):
   - **勞資糾紛**：近 3 年勞動部違法事業單位紀錄（勞基法、性平法、就業服務法），以及裁罰、欠薪、無預警資遣或集體爭議新聞。
   - **員工評價與流動率**：面試趣、GoodJob、比薪水、PTT（Soft_Job / Tech_Job / Salary）或 Glassdoor 綜合分數（對照業內／全站平均）、關鍵細項（生活平衡、升遷、內部溝通、人才培育）與**平均在職年資**（流動率訊號）。
   - **工時與薪資實況**：日／週平均工時、加班頻率、實際薪資樣本（標註職稱、年資與年份），並對照上方 JD 福利表指出哪些福利需要「打折看」。
   - **公司體質（影響福利穩定度）**：上市櫃／興櫃／母公司或轉投資背景、成立年份、近期營收、EPS、毛利率、成長趨勢或募資／裁員新聞。
   - **一句話總結 ＋ 樣本偏差提醒**：並將實查結果直接反映在下方 JSON 的 \`scoreCult\`（工程文化與團隊體質）與 \`qolMod\`（加班／福利實況）評分中。
3. **Structured JSON (Required at the very end):** After your analysis, output a single valid \`\`\`json code block containing **exact** keys matching the schema below so I can paste it into my tracker in one click:

\`\`\`json
{
  "company": "Company name from the job posting",
  "role": "Job title from the job posting",
  "comp": "Realistic annual estimate for this candidate (e.g. annual range est. from 面議 or converted monthly*14)",
  "workMode": "Onsite | Hybrid | Remote (choose exactly one)",
  "techStack": "Comma-separated key technologies from the JD",
  "mustHaveMatch": "對照基本條件（直球），標註綠燈與黃燈匹配項，例如：🟢 Python/Airflow/API (4y+)｜🟡 GCP 基礎",
  "niceToHaveMatch": "對照偏好條件（變速球），標註綠燈與可用相近經驗補強的黃燈項，例如：🟢 Docker/FastAPI｜🟡 缺 K8s（以 Docker/Nginx 補強）",
  "redFlags": "完全不具備的紅燈技能（界外球），必須以 \"🔴 \" 開頭加上純英文標準化技術關鍵字並以逗號分隔（例如：🔴 Kubernetes, Kafka, Celery；若無則輸出 None），以利 Google Sheet COUNTIF 統計",
  "cvAction": "條列針對此職缺的 2–3 項具體履歷調整與數據量化建議",
  "scoreComp": 3,
  "scoreTech": 3,
  "scoreLoc": 3,
  "scoreCult": 3,
  "qolMod": 0,
  "jdSummary": "Concise Traditional Chinese summary of the role and core responsibilities",
  "notes": "嚴格按照以下三段式精簡繁體中文格式輸出（可換行）：\\n[結論] 一句話投遞建議（主力目標 / 練手感 / 探測職等 / 跳過）與核心定位判斷。\\n[隱藏紅旗] 條列 1–3 項關鍵職涯、薪資帶或工作內容風險。\\n[亮點與破局] 核心優勢、薪資預估理由，以及面試或談薪的破局策略。",
  "companyHealth": "🟢/🟡/🔴 [總結] 一句話定位（含樣本量與離職者視角提醒）\\n[勞資] 近3年勞動法令違規與裁罰/欠薪/爭議結果\\n[評價] 綜合分數（對照全站）、細項重點與平均在職年資（流動率訊號）\\n[工時薪資] 日/週均工時、加班頻率、實報薪資樣本與福利表落差\\n[體質] 上市櫃/興櫃/母公司背景、成立年份、近期營收/EPS/成長動能"
}
\`\`\`

Rules for the JSON block:
- \`workMode\` must be strictly one of: \`"Onsite"\`, \`"Hybrid"\`, or \`"Remote"\`.
- \`scoreComp\`, \`scoreTech\`, \`scoreLoc\`, \`scoreCult\` must be integers from 1 to 5 (factor verified company health check findings into \`scoreCult\`).
- \`qolMod\` must be an integer from -2 to 2 (factor verified OT/welfare findings into \`qolMod\`).
- \`companyHealth\` traffic light: \`🟢\` 體質與口碑俱佳；\`🟡\` 合法穩定但有明顯短板或樣本有限；\`🔴\` 重大勞資違法／欠薪裁員或高壓毒文化紅旗。
- All 17 keys are required; do not add comments inside the JSON block.`;
}

function buildCompanyHealthPrompt(payload = {}) {
  const company = String(payload.company || "").trim();
  const role = String(payload.role || "").trim();
  const location = String(payload.location || "").trim();
  const workMode = String(payload.workMode || "").trim();
  const rawSalary = String(payload.rawSalary || "").trim();
  const currentScoreCult =
    payload.scoreCult !== undefined && payload.scoreCult !== null
      ? String(payload.scoreCult)
      : "";
  const currentQolMod =
    payload.qolMod !== undefined && payload.qolMod !== null
      ? String(payload.qolMod)
      : "";
  const jdExcerpt = String(payload.jdText || "").trim().slice(0, 1800);

  return `請幫我針對以下公司做「員工視角公司體檢」（請開啟網頁搜尋查證，嚴禁捏造數字；查無公開紀錄或樣本偏小請直接標明，並提醒評價可能偏向離職者視角）：

- 公司：${company || "(未提供)"}
- 職稱：${role || "(未提供)"}
- 地點 / 型態：${location || "(未提供)"}${workMode ? ` (${workMode})` : ""}
- 職缺薪資欄位：${rawSalary || "未提供"}
- 目前 Sheet 預估分數：scoreCult=${currentScoreCult || "3"}（純工程文化 1–5）、qolMod=${currentQolMod || "0"}（QoL -2~+2，含 Hybrid/Remote +1、優於勞基法特休 +1、硬體差/常態加班 -1）
${jdExcerpt ? `\n職缺與福利摘錄（供交叉比對「福利表 vs 員工實報」落差）：\n${jdExcerpt}\n` : ""}
---
### 查核四大面向（請先用繁體中文給完整白話分析）
1. **勞資糾紛**：近 3 年勞動部違法事業單位紀錄（勞基法、性平法、就業服務法），以及裁罰、欠薪、無預警資遣或集體爭議新聞。
2. **員工評價與流動率**：面試趣、GoodJob、比薪水、PTT（Soft_Job / Tech_Job / Salary）或 Glassdoor 綜合分數（對照業內／全站平均）、核心細項（生活平衡、升遷、內部溝通、人才培育）與**平均在職年資**（流動率訊號）。
3. **工時與薪資實況**：日／週平均工時、加班頻率、實際薪資樣本（標註職稱、年資與年份），並對照上方福利表指出哪些福利需要「打折看」。
4. **公司體質（福利穩定度）**：上市櫃／興櫃／母公司或轉投資背景、成立年份、近期營收、EPS、毛利率、成長率或募資／裁員新聞。
5. **一句話總結 ＋ 樣本偏差提醒**：例如「合法、穩定、不加班，但員工不快樂」，並明確列出樣本數與偏向離職者視角的提醒。

---
### 結構化 JSON（請附在回覆最末，供一鍵貼回 Job Tracker）
請在回覆最後輸出**單一**有效 \`\`\`json 區塊：

\`\`\`json
{
  "companyHealth": "🟢/🟡/🔴 [總結] 一句話定位（含樣本量與離職者視角提醒）\\n[勞資] 近3年勞動法令違規與裁罰/欠薪/爭議結果\\n[評價] 綜合分數（對照全站）、細項重點與平均在職年資（流動率訊號）\\n[工時薪資] 日/週均工時、加班頻率、實報薪資樣本與福利表落差\\n[體質] 上市櫃/興櫃/母公司背景、成立年份、近期營收/EPS/成長動能",
  "scoreCult": 3,
  "qolMod": 0
}
\`\`\`

規則：
- 燈號標準：\`🟢\` 體質與口碑俱佳；\`🟡\` 合法穩定但有明顯短板或樣本有限；\`🔴\` 重大勞資違法／欠薪裁員或高壓毒文化紅旗。
- \`scoreCult\`（1–5 整數）與 \`qolMod\`（-2 到 2 整數）：若實查結果與目前預估分數有明顯落差請給校準後數值；若不需調整請保留原分數或填 \`null\`。
- 不要在 JSON 區塊內寫註解。`;
}

async function scoreWithGemini(scraped) {
  const cfg = await getConfig();
  const geminiApiKey = cfg.GEMINI_API_KEY;
  if (
    !geminiApiKey ||
    geminiApiKey.includes("YOUR_") ||
    geminiApiKey.includes("CHANGE_ME")
  ) {
    throw new Error(
      "Gemini API key is missing. Set GEMINI_API_KEY in shared/config.json and run 'python shared/sync.py'.",
    );
  }

  console.log("[JTS-Gemini] starting", {
    role: scraped.role,
    company: scraped.company,
    jdLength: typeof scraped.jdText === "string" ? scraped.jdText.length : 0,
  });

  const prompt = await buildBasePrompt(scraped);

  const requestBody = JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          company: {
            type: "STRING",
            description: "Company name from the job posting",
          },
          role: {
            type: "STRING",
            description: "Job title from the job posting",
          },
          comp: {
            type: "STRING",
            description:
              "Realistic annual estimate for this candidate (e.g. annual range est. from 面議 or converted monthly*14)",
          },
          workMode: {
            type: "STRING",
            enum: ["Onsite", "Hybrid", "Remote"],
          },
          techStack: { type: "STRING" },
          mustHaveMatch: {
            type: "STRING",
            description:
              '對照基本條件（直球），標註綠燈與黃燈匹配項，例如 "🟢 Python/Airflow/API (4y+)｜🟡 GCP 基礎"',
          },
          niceToHaveMatch: {
            type: "STRING",
            description:
              '對照偏好條件（變速球），標註綠燈與可用相近經驗補強的黃燈項，例如 "🟢 Docker/FastAPI｜🟡 缺 K8s（以 Docker/Nginx 補強）"',
          },
          redFlags: {
            type: "STRING",
            description:
              '列出完全不具備的紅燈技能（界外球），必須以 "🔴 " 開頭加上純英文標準化技術關鍵字並以逗號分隔（例如 "🔴 Kubernetes, Kafka, Celery"，若無則輸出 "None"），以利 Google Sheet COUNTIF 精準統計高頻短板。',
          },
          cvAction: {
            type: "STRING",
            description: "條列針對此職缺的 2–3 項具體履歷調整與數據量化建議。",
          },
          scoreComp: { type: "INTEGER" },
          scoreTech: { type: "INTEGER" },
          scoreLoc: { type: "INTEGER" },
          scoreCult: { type: "INTEGER" },
          qolMod: { type: "INTEGER" },
          jdSummary: { type: "STRING" },
          notes: {
            type: "STRING",
            description:
              "嚴格按照三段式精簡繁體中文格式輸出：\n[結論] 一句話投遞建議與定位判斷。\n[隱藏紅旗] 1–3 項關鍵職涯、薪資帶或工作內容風險。\n[亮點與破局] 核心優勢、薪資預估理由與破局策略。",
          },
        },
        required: [
          "company",
          "role",
          "comp",
          "workMode",
          "techStack",
          "mustHaveMatch",
          "niceToHaveMatch",
          "redFlags",
          "cvAction",
          "scoreComp",
          "scoreTech",
          "scoreLoc",
          "scoreCult",
          "qolMod",
          "jdSummary",
          "notes",
        ],
      },
    },
  });

  let res;
  let lastError;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 60000);

    console.log(
      `[JTS-Gemini] attempt ${attempt}/3 starting...`,
      new Date().toLocaleTimeString(),
    );

    try {
      res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${geminiApiKey}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: requestBody,
        },
      );
      console.log(
        `[JTS-Gemini] attempt ${attempt}/3 completed: HTTP ${res.status} ${res.statusText}`,
      );

      if (res.status === 503 || res.status === 429) {
        lastError = `Gemini is under high demand (HTTP ${res.status}, attempt ${attempt}/3)`;
        if (attempt < 3) {
          const waitMs = attempt * 3000;
          console.log(
            `[JTS-Gemini] retrying in ${waitMs}ms (attempt ${attempt + 1}/3)...`,
          );
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          continue;
        }
      }
      break;
    } catch (err) {
      console.error(`[JTS-Gemini] attempt ${attempt}/3 failed:`, err);
      lastError =
        err.name === "AbortError"
          ? `Gemini request timed out after 60 seconds (attempt ${attempt}/3)`
          : err.message;
      if (attempt < 3) {
        const waitMs = attempt * 3000;
        console.log(
          `[JTS-Gemini] retrying in ${waitMs}ms (attempt ${attempt + 1}/3)...`,
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }
    } finally {
      clearTimeout(timeoutId);
    }
  }

  if (!res) throw new Error(lastError || "Gemini request failed");
  const data = await res.json();
  console.log("[JTS-Gemini] response", {
    ok: res.ok,
    status: res.status,
    hasCandidates: Array.isArray(data.candidates),
  });
  if (!res.ok) {
    const apiMessage =
      data.error?.message || `Gemini API error (${res.status})`;
    if (
      res.status === 400 &&
      (data.error?.status === "INVALID_ARGUMENT" ||
        /api key not valid|api_key_invalid/i.test(apiMessage))
    ) {
      throw new Error(
        "Gemini API key is invalid or expired. Create a new key, replace GEMINI_API_KEY in shared/config.json, run 'python shared/sync.py', then reload the extension.",
      );
    }
    throw new Error(apiMessage);
  }

  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error(
      `Gemini returned no generated text (finishReason: ${data.candidates?.[0]?.finishReason || "unknown"})`,
    );
  }

  try {
    return JSON.parse(text);
  } catch (err) {
    console.error("[JTS-Gemini] invalid JSON", text.slice(0, 500));
    throw new Error("Gemini returned invalid JSON: " + err.message);
  }
}
