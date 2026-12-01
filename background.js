importScripts("config.js", "profile.js");

const APPS_SCRIPT_URL = CONFIG.APPS_SCRIPT_URL;
const SECRET_TOKEN = CONFIG.SECRET_TOKEN;
const GEMINI_API_KEY = CONFIG.GEMINI_API_KEY;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "LOOKUP_JOB") {
    const params = new URLSearchParams({
      token: SECRET_TOKEN,
      url: msg.url || "",
      company: msg.company || "",
      role: msg.role || "",
    });
    fetch(`${APPS_SCRIPT_URL}?${params.toString()}`, { credentials: "omit" })
      .then(async (r) => {
        const text = await r.text();
        try {
          return JSON.parse(text);
        } catch (e) {
          throw new Error(
            `Invalid JSON (Status ${r.status}): ${text.slice(0, 50)}...`,
          );
        }
      })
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
      .then(async (r) => {
        const text = await r.text();
        try {
          return JSON.parse(text);
        } catch (e) {
          throw new Error(
            `Invalid JSON (Status ${r.status}): ${text.slice(0, 50)}...`,
          );
        }
      })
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
});

async function scoreWithGemini(scraped) {
  if (
    !GEMINI_API_KEY ||
    GEMINI_API_KEY.includes("YOUR_") ||
    GEMINI_API_KEY.includes("CHANGE_ME")
  ) {
    throw new Error("Gemini API key is missing. Set GEMINI_API_KEY in config.js.");
  }

  console.log("[JTS-Gemini] starting", {
    role: scraped.role,
    company: scraped.company,
    jdLength: typeof scraped.jdText === "string" ? scraped.jdText.length : 0,
  });
  const jdText =
    typeof scraped.jdText === "string"
      ? scraped.jdText.slice(0, 24000)
      : "";
  const prompt = `
You are a technical career advisor evaluating a job posting against this candidate profile:
${CANDIDATE_PROFILE}

Rubric (Score 1-5 each):
- scoreComp (購買力): Based on estimated realistic offer for THIS candidate's 6.5-yr Data/AI profile (not junior floor):
  NT$1.8M+=5, NT$1.45M–1.8M=4, NT$1.2M–1.45M=3, NT$950K–1.2M=2, <NT$950K=1.
  Note: If 104 says "待遇面議", estimate the realistic annual TWD range for a 6.5-yr Senior Data/AI Engineer at this type/size of company.
- scoreTech (技術與發展): Modern data/AI/RAG/cloud/Airflow/API ownership=5, standard prod ETL/BI=3, legacy/manual=1.
- scoreLoc (通勤與簽證): Within 20 min scooter ride from Songshan District Taipei (or Hybrid/Remote)=5, 20-35 min=3, >35 min strict onsite=1.
- scoreCult (文化與福利): Better than 勞基法 PTO + modern eng culture=5, standard 勞基法=3, red flags=1.
- qolMod (-2 to +2): +1 for >=12-15d Day-1 PTO, +1 for Hybrid/WFH, -1 for >20min scooter commute w/o WFH, -1 for old office/strict punch-in.

Job Posting:
Title: ${scraped.role}
Company: ${scraped.company}
Raw Salary Field: ${scraped.rawSalary}
Location: ${scraped.location}
JD Text: ${jdText}
`;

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
                  '列出完全不具備的紅燈技能（界外球），必須輸出純英文標準化技術關鍵字並以逗號分隔（例如 "Kubernetes, Kafka, Celery"，若無則輸出 "None"），以利 Google Sheet COUNTIF 精準統計高頻短板。',
              },
              cvAction: {
                type: "STRING",
                description:
                  "條列針對此職缺的 2–3 項具體履歷調整與數據量化建議。",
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
                  "Concise Traditional Chinese summary: [適合度亮點] + [技能落差 Gap] + [薪資預估理由]",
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
    const apiMessage = data.error?.message || `Gemini API error (${res.status})`;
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
