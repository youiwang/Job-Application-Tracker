importScripts("config.js", "profile.js");

const APPS_SCRIPT_URL = CONFIG.APPS_SCRIPT_URL;
const SECRET_TOKEN = CONFIG.SECRET_TOKEN;
const GEMINI_API_KEY = CONFIG.GEMINI_API_KEY;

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

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "LOOKUP_JOB") {
    const params = new URLSearchParams({
      token: SECRET_TOKEN,
      url: msg.url || "",
      company: msg.company || "",
      role: msg.role || "",
    });
    fetch(`${APPS_SCRIPT_URL}?${params.toString()}`, { credentials: "omit" })
      .then(parseAppsScriptResponse)
      .then((data) => sendResponse(data))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "SAVE_JOB") {
    fetch(APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ token: SECRET_TOKEN, record: msg.record }),
      credentials: "omit",
    })
      .then(parseAppsScriptResponse)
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
    try {
      const prompt = buildManualPrompt(msg.scraped || {});
      sendResponse({ ok: true, prompt });
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
    return false;
  }
});

function buildBasePrompt(scraped) {
  const jdText =
    typeof scraped.jdText === "string" ? scraped.jdText.slice(0, 24000) : "";

  return `You are a technical career advisor evaluating a job posting against this candidate profile:
${CANDIDATE_PROFILE}

Rubric (Score 1-5 each; Comp & Tech are weighted 2x in final score, and <=1 triggers Hard Veto to Tier C):
- scoreComp (購買力, 2x): Based on estimated realistic offer for THIS candidate's profile (6+ yrs total in data/analytics, ~2.5–3 yrs hands-on Data/AI Engineering—Mid-to-Senior level, not junior floor):
  NT$1.6M+=5, NT$1.35M–1.6M=4, NT$1.1M–1.35M=3, NT$900K–1.1M=2, <NT$900K=1 (Hard Veto).
  Note: If 104 says "待遇面議", estimate the realistic annual TWD range for a Mid-to-Senior Data/AI Engineer (~3 yrs DE/AI, 6+ yrs total data) at this type/size of company.
- scoreTech (技術與發展, 2x): Modern data/AI/RAG/cloud/Airflow/API ownership=5, standard prod ETL/BI=3, legacy/ops-heavy=2, wrong career track (PM/Marketing/Sales), pure legacy maintenance, OR disguised non-eng roles (e.g., IT support, ISO/compliance paperwork, no-code/low-code "AI" with no real coding stack)=1 (Hard Veto).
- scoreLoc (純物理通勤與簽證): Pure physical commute from No. 10, Sec. 3, Bade Rd., Songshan Dist., Taipei City or visa feasibility ONLY (do NOT factor WFH/Hybrid here):
  Within 20 min scooter ride (or local/easy visa)=5, 20-35 min=3, >35 min or hard visa=1.
- scoreCult (純工程文化與團隊體質): Engineering culture, code review, tech debt, cross-team friction, growth & industry outlook ONLY (do NOT factor PTO/WFH/office hardware here):
  Strong modern eng culture & growth=5, standard/neutral=3, toxic/heavy bureaucracy/red flags=1.
- qolMod (生活品質與制度紅利, -2 to +2):
  +1 for PTO better than 台灣勞基法 (e.g., >=12-15d Day-1 PTO),
  +1 for Hybrid/Remote flexibility,
  -1 for old office/poor hardware,
  -1 for strict punch-in/high-stress OT or excessive non-eng chores.

Job Posting:
Title: ${scraped.role || ""}
Company: ${scraped.company || ""}
Raw Salary Field: ${scraped.rawSalary || ""}
Location: ${scraped.location || ""}
JD Text: ${jdText}`;
}

function buildManualPrompt(scraped) {
  return `${buildBasePrompt(scraped)}

---
### Output Instructions
1. **Deep-Dive Analysis (Traditional Chinese):** First, give me a candid breakdown of this role—highlight hidden red flags, interview focus areas, realistic salary negotiation leverage, and whether it's worth applying.
2. **Structured JSON (Required at the very end):** After your analysis, output a single valid \`\`\`json code block containing **exact** keys matching the schema below so I can paste it into my tracker:

\`\`\`json
{
  "comp": "Realistic annual TWD estimate for this candidate (e.g. \\"NT$1.35M–1.6M (est. from 面議)\\" or converted monthly*14)",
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
  "notes": "嚴格按照以下三段式精簡繁體中文格式輸出（可換行）：\n[結論] 一句話投遞建議（主力目標 / 練手感 / 探測職等 / 跳過）與核心定位判斷。\n[隱藏紅旗] 條列 1–3 項關鍵職涯、薪資帶或工作內容風險。\n[亮點與破局] 核心優勢、薪資預估理由，以及面試或談薪的破局策略。"
}
\`\`\`

Rules for the JSON block:
- \`workMode\` must be strictly one of: \`"Onsite"\`, \`"Hybrid"\`, or \`"Remote"\`.
- \`scoreComp\`, \`scoreTech\`, \`scoreLoc\`, \`scoreCult\` must be integers from 1 to 5.
- \`qolMod\` must be an integer from -2 to 2.
- All 14 keys are required; do not add comments inside the JSON block.`;
}

async function scoreWithGemini(scraped) {
  if (
    !GEMINI_API_KEY ||
    GEMINI_API_KEY.includes("YOUR_") ||
    GEMINI_API_KEY.includes("CHANGE_ME")
  ) {
    throw new Error(
      "Gemini API key is missing. Set GEMINI_API_KEY in config.js.",
    );
  }

  console.log("[JTS-Gemini] starting", {
    role: scraped.role,
    company: scraped.company,
    jdLength: typeof scraped.jdText === "string" ? scraped.jdText.length : 0,
  });

  const prompt = buildBasePrompt(scraped);

  const requestBody = JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          comp: {
            type: "STRING",
            description:
              'Realistic annual TWD estimate for this candidate (e.g. "NT$1.35M–1.6M (est. from 面議)" or converted monthly*14)',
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
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${GEMINI_API_KEY}`,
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
        "Gemini API key is invalid or expired. Create a new key, replace GEMINI_API_KEY in config.js, then reload the extension.",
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
