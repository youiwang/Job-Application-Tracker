let currentRecord = null;
let scrapedCache = null;

const MESSAGE_TIMEOUT_MS = {
  default: 75000,
  SCORE_JD: 210000,
};

function sendRuntimeMessage(message) {
  return new Promise((resolve) => {
    console.log("[JTS] sendRuntimeMessage:", message.type);
    const timeoutMs =
      MESSAGE_TIMEOUT_MS[message.type] || MESSAGE_TIMEOUT_MS.default;
    const timeoutId = setTimeout(() => {
      console.error("[JTS] runtime message timed out:", message.type);
      resolve({
        ok: false,
        error: `Extension response timed out (${message.type})`,
      });
    }, timeoutMs);

    try {
      chrome.runtime.sendMessage(message, (res) => {
        clearTimeout(timeoutId);
        const err = chrome.runtime.lastError;
        if (err) {
          console.error("[JTS] runtime lastError:", err.message);
          resolve({ ok: false, error: err.message });
          return;
        }
        console.log("[JTS] runtime response:", message.type, res);
        resolve(res);
      });
    } catch (err) {
      clearTimeout(timeoutId);
      console.error("[JTS] sendRuntimeMessage threw:", err);
      if (err.message.includes("Extension context invalidated")) {
        alert("擴充功能已更新，請重新整理 (F5) 此頁面以繼續使用。");
      }
      resolve({ ok: false, error: err.message });
    }
  });
}

function extractJsonFromText(rawText) {
  const trimmed = (rawText || "").trim();
  if (!trimmed) {
    throw new Error("請先貼上 ChatGPT 或 Gemini 的回覆內容");
  }

  // Prefer the last ```json ... ``` block (matches our "analysis first, JSON at the end" prompt)
  const fencedMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  let candidate =
    fencedMatches.length > 0
      ? fencedMatches[fencedMatches.length - 1][1].trim()
      : trimmed;

  // Fallback: slice from the first '{' to the last '}'
  if (!candidate.startsWith("{")) {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end !== -1 && end > start) {
      candidate = candidate.slice(start, end + 1);
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch (err) {
    throw new Error("JSON 格式解析失敗：" + err.message);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("解析結果必須是 JSON 物件 ({ ... })");
  }
  return parsed;
}

function applyScoredToForm(drawer, s) {
  if (!currentRecord && s.comp) {
    drawer.querySelector("#jts-comp").value = s.comp;
  }
  if (["Onsite", "Hybrid", "Remote"].includes(s.workMode)) {
    drawer.querySelector("#jts-mode").value = s.workMode;
  }
  if (s.techStack !== undefined) {
    drawer.querySelector("#jts-tech").value = s.techStack || "";
  }
  if (s.mustHaveMatch !== undefined) {
    drawer.querySelector("#jts-mustHaveMatch").value = s.mustHaveMatch || "";
  }
  if (s.niceToHaveMatch !== undefined) {
    drawer.querySelector("#jts-niceToHaveMatch").value =
      s.niceToHaveMatch || "";
  }
  if (s.redFlags !== undefined) {
    drawer.querySelector("#jts-redFlags").value = s.redFlags || "";
  }
  if (s.cvAction !== undefined) {
    drawer.querySelector("#jts-cvAction").value = s.cvAction || "";
  }
  if (s.scoreComp !== undefined) {
    drawer.querySelector("#jts-s1").value = Number(s.scoreComp);
  }
  if (s.scoreTech !== undefined) {
    drawer.querySelector("#jts-s2").value = Number(s.scoreTech);
  }
  if (s.scoreLoc !== undefined) {
    drawer.querySelector("#jts-s3").value = Number(s.scoreLoc);
  }
  if (s.scoreCult !== undefined) {
    drawer.querySelector("#jts-s4").value = Number(s.scoreCult);
  }
  if (s.qolMod !== undefined) {
    drawer.querySelector("#jts-qol").value = Number(s.qolMod);
  }
  if (s.notes !== undefined) {
    drawer.querySelector("#jts-notes").value = s.notes || "";
  }
  if (s.jdSummary !== undefined) {
    drawer.querySelector("#jts-jd").value = s.jdSummary || "";
  }
}

function extractGoogleJobRole() {
  const genericHeading =
    /^(job details|google careers|search jobs|minimum qualifications|preferred qualifications|about the job|responsibilities|locations?)$/i;

  const candidates = [
    ...document.querySelectorAll("h1, h2.p1N2lc, main h2, [role='main'] h2"),
  ]
    .map((el) => el.innerText?.trim() || "")
    .filter((t) => t && !genericHeading.test(t));

  if (candidates.length > 0) return candidates[0];

  const metaTitle = (
    document.querySelector('meta[property="og:title"]')?.content ||
    document.title ||
    ""
  )
    .replace(/\s*[—–|-]\s*Google Careers.*$/i, "")
    .trim();
  if (metaTitle && !genericHeading.test(metaTitle)) return metaTitle;

  const slug = window.location.pathname.split("/").filter(Boolean).pop() || "";
  return slug
    .replace(/^\d+-/, "")
    .replace(/-/g, " ")
    .trim();
}

const VISA_OPTIONS = [
  "Local (TW)",
  "Visa Sponsored + Reloc",
  "Visa Sponsored Only",
  "No Sponsorship",
  "Unclear",
];

function normalizeVisaOption(val, region) {
  if (VISA_OPTIONS.includes(val)) return val;
  if (region === "TW") return "Local (TW)";
  return "Unclear";
}

function scrapeGoogleJobsPage() {
  const role = extractGoogleJobRole();
  const main =
    document.querySelector("main") ||
    document.querySelector('[role="main"]') ||
    document.querySelector("article") ||
    document.body;
  const pageText = main?.innerText?.trim() || "";
  const headerSnippet = pageText.slice(0, 600);

  let location = "";
  const remoteLocationMatch = pageText.match(
    /Remote location:\s*(.+?)(?:\n|$)/i,
  );
  if (remoteLocationMatch) location = remoteLocationMatch[1].trim();

  if (!location) {
    const locationMatch = pageText.match(
      /(?:Job locations?|Locations?|Location):\s*(.+?)(?:\n|$)/i,
    );
    if (locationMatch) location = locationMatch[1].trim();
  }

  if (!location && /\btaiwan\b/i.test(headerSnippet)) {
    const twCityMatch = headerSnippet.match(
      /([A-Za-z\s-]+,\s*Taiwan)/i,
    );
    location = twCityMatch ? twCityMatch[1].trim() : "Taiwan";
  }

  if (!location) {
    const bodyLocationMatch = pageText.match(
      /\b(Australia|Austria|Belgium|Canada|China|Denmark|France|Germany|Hong Kong|India|Ireland|Italy|Japan|Netherlands|Singapore|South Korea|Spain|Sweden|Taiwan|United Kingdom|United States)\b/i,
    );
    if (bodyLocationMatch) location = bodyLocationMatch[1];
  }

  const normalizedLocation = location.toLowerCase();
  const hasTaiwan =
    normalizedLocation.includes("taiwan") || /\btaiwan\b/i.test(headerSnippet);
  const region = hasTaiwan
    ? "TW"
    : normalizedLocation.includes("united states") ||
        /\b(us|usa)\b/i.test(location)
      ? "US"
      : "EU";

  const isRemote = /remote/i.test(pageText) && !/not remote/i.test(pageText);
  const noSponsor =
    /does not sponsor|no sponsorship|not eligible for.{0,30}sponsorship|without.{0,20}sponsorship/i.test(
      pageText,
    );
  const visa =
    region === "TW"
      ? "Local (TW)"
      : noSponsor
        ? "No Sponsorship"
        : "Unclear";

  return {
    link: window.location.href.split("?")[0].replace(/\/+$/, ""),
    region,
    visa,
    source: "Google Careers",
    status: "Wishlist",
    role,
    company: "Google",
    rawSalary: "",
    location,
    jdText: pageText,
    workMode: isRemote ? "Remote" : "Onsite",
  };
}

function isTaiwanLocation(text) {
  return /\b(taiwan|taipei|new taipei|taoyuan|hsinchu|taichung|tainan|kaohsiung|changhua|keelung|chiayi)\b|台灣|臺灣|台北|臺北|新北|桃園|新竹|台中|臺中|台南|臺南|高雄|彰化/i.test(
    text || "",
  );
}

function inferRegion(locationText, fallbackText) {
  const loc = locationText || "";
  if (isTaiwanLocation(loc) || isTaiwanLocation(fallbackText || "")) {
    return "TW";
  }
  if (
    /united states|\b(us|usa)\b/i.test(loc)
  ) {
    return "US";
  }
  return "EU";
}

function isWorkdayPage() {
  return window.location.hostname.endsWith(".myworkdayjobs.com");
}

function isGoogleCareersPage() {
  return (
    window.location.hostname === "www.google.com" &&
    window.location.pathname.includes(
      "/about/careers/applications/jobs/results/",
    )
  );
}

function scrapeWorkdayPage() {
  const headerEl = document.querySelector(
    '[data-automation-id="jobPostingHeader"]',
  );
  let role = headerEl?.innerText?.trim() || "";
  if (!role) {
    const slug = window.location.pathname.split("/").filter(Boolean).pop() || "";
    role = slug
      .replace(/^XMLNAME-+/i, "")
      .replace(/_R\d+$/i, "")
      .replace(/-+/g, " ")
      .trim();
  }

  const locationNodes = [
    ...document.querySelectorAll('[data-automation-id="locations"] dd'),
  ]
    .map((el) => el.innerText?.trim())
    .filter(Boolean);
  let location = locationNodes.join(", ");
  if (!location) {
    const locBlock = document
      .querySelector('[data-automation-id="locations"]')
      ?.innerText?.replace(/^locations?\s*/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (locBlock) location = locBlock;
  }
  if (!location) {
    // Workday URL pattern: /<locale>/<site>/job/<Location>/<Slug>
    const pathMatch = window.location.pathname.match(/\/job\/([^/]+)\//i);
    if (pathMatch) {
      location = decodeURIComponent(pathMatch[1]).replace(/-/g, " ").trim();
    }
  }

  const remoteTypeText =
    document
      .querySelector('[data-automation-id="remoteType"] dd')
      ?.innerText?.trim() ||
    document
      .querySelector('[data-automation-id="remoteType"]')
      ?.innerText?.replace(/^remote type\s*/i, "")
      .trim() ||
    "";
  const timeTypeText =
    document.querySelector('[data-automation-id="time"] dd')?.innerText?.trim() ||
    "";
  const reqIdText =
    document
      .querySelector('[data-automation-id="requisitionId"] dd')
      ?.innerText?.trim() || "";

  const descEl =
    document.querySelector('[data-automation-id="jobPostingDescription"]') ||
    document.querySelector('[data-automation-id="jobPostingPage"]') ||
    document.querySelector("main") ||
    document.querySelector('[role="main"]');
  const descText = descEl?.innerText?.trim() || "";

  const metaLines = [
    location ? `Location: ${location}` : "",
    remoteTypeText ? `Work Mode: ${remoteTypeText}` : "",
    timeTypeText ? `Time Type: ${timeTypeText}` : "",
    reqIdText ? `Req ID: ${reqIdText}` : "",
  ].filter(Boolean);
  const jdText = metaLines.length
    ? `${metaLines.join("\n")}\n\n${descText}`
    : descText;

  const region = inferRegion(location, "");
  const noSponsor =
    /does not sponsor|no sponsorship|not eligible for.{0,30}sponsorship|without.{0,20}sponsorship/i.test(
      descText,
    );
  const visa =
    region === "TW"
      ? "Local (TW)"
      : noSponsor
        ? "No Sponsorship"
        : "Unclear";

  let workMode = "Onsite";
  if (/hybrid/i.test(remoteTypeText) || /\bhybrid\b/i.test(descText)) {
    workMode = "Hybrid";
  } else if (
    /remote/i.test(remoteTypeText) ||
    (/\bremote\b/i.test(descText) && !/not remote/i.test(descText))
  ) {
    workMode = "Remote";
  }

  const isTrendMicro = window.location.hostname
    .toLowerCase()
    .startsWith("trendmicro.");
  const company = isTrendMicro
    ? "TrendAI (Trend Micro)"
    : window.location.hostname.split(".")[0];

  return {
    link: window.location.href.split("?")[0].replace(/\/+$/, ""),
    region,
    visa,
    source: isTrendMicro ? "Trend Micro Careers" : "Workday",
    status: "Wishlist",
    role,
    company,
    rawSalary: "",
    location,
    jdText,
    workMode,
  };
}

function scrapeCurrentPage() {
  if (isWorkdayPage()) {
    return scrapeWorkdayPage();
  }
  if (isGoogleCareersPage()) {
    return scrapeGoogleJobsPage();
  }
  return scrape104Page();
}

function scrape104Page() {
  const role = document.querySelector("h1")?.innerText?.trim() || "";
  const company =
    document.querySelector('a[data-gtm-head="公司名稱"]')?.innerText?.trim() ||
    "";
  let jdText =
    document.querySelector("p.job-description__content")?.innerText?.trim() ||
    "";

  // 條件要求
  const reqTable = document.querySelector(".job-requirement-table");
  if (reqTable) {
    jdText += "\n\n【條件要求】\n" + reqTable.innerText.trim();
  }

  // 福利制度
  const welfare =
    document.querySelector(".benefits-description") ||
    document.querySelector(".job-benefits");
  if (welfare) {
    jdText += "\n\n【福利制度】\n" + welfare.innerText.trim();
  }

  let rawSalary = "";
  let location = "";
  document
    .querySelectorAll(".job-description-table .list-row")
    .forEach((row) => {
      const label = row.querySelector("h3")?.innerText?.trim() || "";
      const val = row.querySelector(".list-row__data")?.innerText?.trim() || "";
      if (label.includes("工作待遇")) rawSalary = val;
      if (label.includes("上班地點")) location = val;
    });

  return {
    link: window.location.href.split("?")[0],
    region: "TW",
    visa: "Local (TW)",
    source: "104",
    status: "Wishlist",
    role,
    company,
    rawSalary,
    location,
    jdText,
  };
}

function injectButton(labelText, isSaved) {
  if (document.getElementById("jts-trigger-btn")) {
    const btn = document.getElementById("jts-trigger-btn");
    btn.textContent = labelText;
    btn.style.background = isSaved ? "#059669" : "#1E3A8A";
    return;
  }

  const btn = document.createElement("button");
  btn.id = "jts-trigger-btn";
  btn.textContent = labelText;
  Object.assign(btn.style, {
    marginLeft: "8px",
    padding: "6px 14px",
    borderRadius: "6px",
    border: "none",
    background: isSaved ? "#059669" : "#1E3A8A",
    color: "#fff",
    fontWeight: "600",
    fontSize: "13px",
    cursor: "pointer",
    boxShadow: "0 2px 6px rgba(0,0,0,0.15)",
  });
  btn.onclick = () => openDrawer();

  // Try placing beside 104's apply/Quick Mock buttons; fallback to fixed top-right pill
  const applyBtn = document.querySelector(
    'button[data-gtm-head="應徵"], .job-header__btn button',
  );
  if (applyBtn && applyBtn.parentElement) {
    applyBtn.parentElement.appendChild(btn);
  } else {
    Object.assign(btn.style, {
      position: "fixed",
      bottom: "24px",
      right: "24px",
      zIndex: "99999",
    });
    document.body.appendChild(btn);
  }
}

async function syncWithSheet() {
  scrapedCache = scrapeCurrentPage();
  if (!scrapedCache.role) return null;

  const res = await sendRuntimeMessage({
    type: "LOOKUP_JOB",
    url: scrapedCache.link,
    company: scrapedCache.company,
    role: scrapedCache.role,
  });

  if (res?.ok && res.found) {
    currentRecord = res.record;
    injectButton(
      `✓ ${res.record.tier || "Saved"} (${res.record.totalScore || "-"}分)`,
      true,
    );
  } else if (res?.ok) {
    currentRecord = null;
  }
  return res;
}

async function openDrawer() {
  let drawer = document.getElementById("jts-drawer");
  if (!drawer) {
    drawer = document.createElement("div");
    drawer.id = "jts-drawer";
    Object.assign(drawer.style, {
      position: "fixed",
      top: "0",
      right: "0",
      width: "400px",
      height: "100vh",
      background: "#fff",
      boxShadow: "-4px 0 20px rgba(0,0,0,0.2)",
      zIndex: "100000",
      padding: "18px",
      boxSizing: "border-box",
      overflowY: "auto",
      fontFamily: "sans-serif",
      fontSize: "13px",
      color: "#1e293b",
    });
    document.body.appendChild(drawer);
  }
  drawer.style.display = "block";
  drawer.innerHTML = `<div style="padding:20px;color:#475569;">⏳ 正在從 Google Sheet 讀取資料...</div>`;

  // Always re-query Sheet on click so manual edits or slow page loads are never missed
  const lookupRes = await syncWithSheet();
  renderDrawerForm(drawer);

  if (lookupRes && !lookupRes.ok) {
    const msgEl = drawer.querySelector("#jts-msg");
    if (msgEl) {
      msgEl.style.color = "#dc2626";
      msgEl.textContent =
        "讀取 Sheet 失敗: " + (lookupRes.error || "Unknown error");
    }
  }
}

function renderDrawerForm(drawer) {
  const data = currentRecord || {
    ...scrapedCache,
    comp: scrapedCache.rawSalary,
    workMode: scrapedCache.workMode || "Onsite",
    techStack: "",
    mustHaveMatch: "",
    niceToHaveMatch: "",
    redFlags: "",
    cvAction: "",
    scoreComp: 3,
    scoreTech: 3,
    scoreLoc: 3,
    scoreCult: 3,
    qolMod: 0,
    jdSummary: scrapedCache.jdText.slice(0, 300),
    notes: "",
  };

  const salaryDiffNote =
    currentRecord &&
    scrapedCache.rawSalary &&
    currentRecord.comp !== scrapedCache.rawSalary
      ? `<div style="color:#b45309;font-size:11px;margin-top:2px;">${scrapedCache.source} 頁面顯示: ${scrapedCache.rawSalary}</div>`
      : "";

  drawer.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #e2e8f0;padding-bottom:10px;margin-bottom:12px;">
      <strong style="font-size:15px;color:#1E3A8A;">${currentRecord ? `編輯 Sheet 第 ${currentRecord.rowIndex} 列` : "新增至 Job Tracker"}</strong>
      <button id="jts-close" style="border:none;background:none;font-size:18px;cursor:pointer;">✕</button>
    </div>
    ${data.lastSynced ? `<div style="font-size:11px;color:#64748b;margin-bottom:12px;text-align:right;">最後同步: ${data.lastSynced}</div>` : ""}

    <details id="jts-manual-box" style="margin-bottom:8px;border:1px solid #1E3A8A;border-radius:6px;background:#f8fafc;overflow:hidden;">
      <summary style="cursor:pointer;padding:9px 12px;background:#1E3A8A;color:#fff;font-weight:600;font-size:13px;list-style:none;display:flex;justify-content:space-between;align-items:center;">
        <span>🤖 深度分析 (點擊即複製 Prompt)</span>
        <span style="font-size:11px;opacity:0.85;">▼</span>
      </summary>
      <div style="padding:10px;">
        <textarea id="jts-manual-json" rows="4" placeholder="貼上 ChatGPT / Gemini Web 的整段回覆或 JSON 區塊..." style="width:100%;padding:6px;box-sizing:border-box;font-family:monospace;font-size:11px;border:1px solid #cbd5e1;border-radius:4px;"></textarea>
        <button id="jts-apply-json-btn" style="width:100%;padding:7px;margin-top:6px;background:#0f172a;color:#fff;border:none;border-radius:5px;font-weight:600;font-size:12px;cursor:pointer;">
          ⚡ 解析並填入表單
        </button>
        <div id="jts-manual-msg" style="margin-top:6px;font-size:11px;color:#059669;"></div>
      </div>
    </details>

    <button id="jts-ai-btn" style="width:100%;padding:7px;margin-bottom:12px;background:#f5f3ff;color:#6d28d9;border:1px solid #ddd6fe;border-radius:6px;font-weight:600;font-size:12px;cursor:pointer;">
      ✨ 改用 Gemini API 快速自動分析
    </button>

    <label>目前狀態</label>
    <select id="jts-status" style="width:100%;padding:6px;margin:4px 0 10px;">
      ${[
        "Wishlist",
        "Applied",
        "OA/Take-home",
        "1st Round",
        "2nd Round",
        "Final Round",
        "Offer",
        "Rejected",
        "Ghosted",
      ]
        .map(
          (s) =>
            `<option value="${s}" ${data.status === s ? "selected" : ""}>${s}</option>`,
        )
        .join("")}
    </select>

    <label>公司 / 職稱</label>
    <input id="jts-company" value="${data.company || ""}" style="width:100%;padding:6px;margin:4px 0 6px;box-sizing:border-box;" />
    <input id="jts-role" value="${data.role || ""}" style="width:100%;padding:6px;margin:0 0 10px;box-sizing:border-box;" />

    <label>薪資 / 總包 (Sheet 優先)</label>
    <input id="jts-comp" value="${data.comp || ""}" style="width:100%;padding:6px;margin:4px 0 2px;box-sizing:border-box;" />
    ${salaryDiffNote}

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:10px 0;">
      <div><label>地點</label><input id="jts-loc" value="${data.location || ""}" style="width:100%;padding:6px;box-sizing:border-box;" /></div>
      <div><label>工作型態</label>
        <select id="jts-mode" style="width:100%;padding:6px;">
          ${["Onsite", "Hybrid", "Remote"].map((m) => `<option value="${m}" ${data.workMode === m ? "selected" : ""}>${m}</option>`).join("")}
        </select>
      </div>
    </div>

    <label>簽證 / 搬遷</label>
    <select id="jts-visa" style="width:100%;padding:6px;margin:4px 0 10px;">
      ${VISA_OPTIONS.map((v) => `<option value="${v}" ${normalizeVisaOption(data.visa, data.region) === v ? "selected" : ""}>${v}</option>`).join("")}
    </select>

    <div style="display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px;align-items:end;background:#f1f5f9;padding:8px;border-radius:6px;margin-bottom:10px;text-align:center;">
      <div><div style="font-size:11px;line-height:16px;height:16px;margin-bottom:4px;">購買力</div><input id="jts-s1" type="number" min="1" max="5" value="${data.scoreComp}" style="width:100%;box-sizing:border-box;padding:3px 2px;text-align:center;" /></div>
      <div><div style="font-size:11px;line-height:16px;height:16px;margin-bottom:4px;">技術</div><input id="jts-s2" type="number" min="1" max="5" value="${data.scoreTech}" style="width:100%;box-sizing:border-box;padding:3px 2px;text-align:center;" /></div>
      <div><div style="font-size:11px;line-height:16px;height:16px;margin-bottom:4px;">通勤</div><input id="jts-s3" type="number" min="1" max="5" value="${data.scoreLoc}" style="width:100%;box-sizing:border-box;padding:3px 2px;text-align:center;" /></div>
      <div><div style="font-size:11px;line-height:16px;height:16px;margin-bottom:4px;">文化</div><input id="jts-s4" type="number" min="1" max="5" value="${data.scoreCult}" style="width:100%;box-sizing:border-box;padding:3px 2px;text-align:center;" /></div>
      <div><div style="font-size:11px;line-height:16px;height:16px;margin-bottom:4px;">QoL</div><input id="jts-qol" type="number" min="-2" max="2" value="${data.qolMod}" style="width:100%;box-sizing:border-box;padding:3px 2px;text-align:center;" /></div>
    </div>

    <label>技術棧</label>
    <input id="jts-tech" value="${data.techStack || ""}" style="width:100%;padding:6px;margin:4px 0 10px;box-sizing:border-box;" />

    <label>基本條件匹配</label>
    <input id="jts-mustHaveMatch" value="${data.mustHaveMatch || ""}" style="width:100%;padding:6px;margin:4px 0 6px;box-sizing:border-box;" />

    <label>加分條件匹配</label>
    <input id="jts-niceToHaveMatch" value="${data.niceToHaveMatch || ""}" style="width:100%;padding:6px;margin:4px 0 6px;box-sizing:border-box;" />

    <label>核心短板</label>
    <input id="jts-redFlags" value="${data.redFlags || ""}" style="width:100%;padding:6px;margin:4px 0 6px;box-sizing:border-box;" />

    <label>履歷調整重點</label>
    <textarea id="jts-cvAction" rows="2" style="width:100%;padding:6px;margin:4px 0 10px;box-sizing:border-box;">${data.cvAction || ""}</textarea>

    <label>評語 / 筆記</label>
    <textarea id="jts-notes" rows="3" style="width:100%;padding:6px;margin:4px 0 10px;box-sizing:border-box;">${data.notes || ""}</textarea>

    <label>JD 摘要</label>
    <textarea id="jts-jd" rows="3" style="width:100%;padding:6px;margin:4px 0 12px;box-sizing:border-box;">${data.jdSummary || ""}</textarea>

    <button id="jts-save-btn" style="width:100%;padding:10px;background:#059669;color:#fff;border:none;border-radius:6px;font-weight:700;cursor:pointer;">
      💾 儲存至 Google Sheet
    </button>
    <div id="jts-msg" style="margin-top:8px;padding-bottom:12px;font-size:12px;color:#059669;word-break:break-word;"></div>
  `;

  drawer.querySelector("#jts-close").onclick = () => {
    drawer.style.display = "none";
  };

  drawer.querySelector("#jts-ai-btn").onclick = async (e) => {
    const btn = e.target;
    const msgEl = drawer.querySelector("#jts-msg");
    btn.textContent = "⏳ Gemini 分析中...";
    btn.disabled = true;
    msgEl.textContent = "";

    try {
      const res = await sendRuntimeMessage({
        type: "SCORE_JD",
        scraped: scrapedCache,
      });
      if (res?.ok) {
        applyScoredToForm(drawer, res.scored);
      } else {
        msgEl.style.color = "#dc2626";
        msgEl.textContent = "AI 分析失敗: " + (res?.error || "未收到回應");
        drawer.querySelector("#jts-manual-box").open = true;
      }
    } catch (err) {
      msgEl.style.color = "#dc2626";
      msgEl.textContent = err.message.includes("context invalidated")
        ? "擴充功能已更新，請先按 F5 重新整理此職缺頁面！"
        : "錯誤: " + err.message;
      drawer.querySelector("#jts-manual-box").open = true;
    } finally {
      btn.disabled = false;
      btn.textContent = "✨ 用 Gemini 自動分析 JD 並預填分數";
    }
  };

  const copyManualPrompt = async (summaryEl) => {
    const manualMsg = drawer.querySelector("#jts-manual-msg");
    manualMsg.textContent = "";
    const originalHtml = summaryEl.innerHTML;
    const originalBg = summaryEl.style.background;

    try {
      const res = await sendRuntimeMessage({
        type: "BUILD_PROMPT",
        scraped: scrapedCache,
      });
      if (!res?.ok || !res.prompt) {
        throw new Error(res?.error || "無法產生 Prompt");
      }
      await navigator.clipboard.writeText(res.prompt);
      
      summaryEl.style.background = "#059669";
      summaryEl.innerHTML = `<span>✅ 已複製 Prompt！貼上回覆後點解析</span><span style="font-size:11px;opacity:0.85;">▼</span>`;
      
      manualMsg.style.color = "#059669";
      manualMsg.textContent =
        "已複製到剪貼簿，可直接貼到 ChatGPT 或 Gemini Web。";
      setTimeout(() => {
        summaryEl.style.background = originalBg;
        summaryEl.innerHTML = originalHtml;
      }, 1500);
    } catch (err) {
      manualMsg.style.color = "#dc2626";
      manualMsg.textContent = "複製失敗: " + err.message;
    }
  };

  const manualBox = drawer.querySelector("#jts-manual-box");
  manualBox.querySelector("summary").onclick = (e) => {
    if (!manualBox.open) {
      copyManualPrompt(e.currentTarget);
    }
  };

  drawer.querySelector("#jts-apply-json-btn").onclick = () => {
    const raw = drawer.querySelector("#jts-manual-json").value;
    const manualMsg = drawer.querySelector("#jts-manual-msg");
    try {
      const parsed = extractJsonFromText(raw);
      applyScoredToForm(drawer, parsed);
      manualMsg.style.color = "#059669";
      manualMsg.textContent =
        "✅ 已解析並預填表單，確認無誤後按下方儲存至 Google Sheet。";
    } catch (err) {
      manualMsg.style.color = "#dc2626";
      manualMsg.textContent = err.message;
    }
  };

  drawer.querySelector("#jts-save-btn").onclick = async (e) => {
    const btn = e.target;
    const msgEl = drawer.querySelector("#jts-msg");
    btn.textContent = "儲存中...";
    btn.disabled = true;
    msgEl.textContent = "";

    try {
      const record = {
        rowIndex: currentRecord?.rowIndex || null,
        status: drawer.querySelector("#jts-status").value,
        region: currentRecord?.region || scrapedCache.region || "TW",
        visa: normalizeVisaOption(
          drawer.querySelector("#jts-visa")?.value ||
            currentRecord?.visa ||
            scrapedCache.visa,
          currentRecord?.region || scrapedCache.region || "TW",
        ),
        source: currentRecord?.source || scrapedCache.source || "104",
        link: scrapedCache.link,
        company: drawer.querySelector("#jts-company").value,
        role: drawer.querySelector("#jts-role").value,
        comp: drawer.querySelector("#jts-comp").value,
        location: drawer.querySelector("#jts-loc").value,
        workMode: drawer.querySelector("#jts-mode").value,
        scoreComp: Number(drawer.querySelector("#jts-s1").value),
        scoreTech: Number(drawer.querySelector("#jts-s2").value),
        scoreLoc: Number(drawer.querySelector("#jts-s3").value),
        scoreCult: Number(drawer.querySelector("#jts-s4").value),
        qolMod: Number(drawer.querySelector("#jts-qol").value),
        techStack: drawer.querySelector("#jts-tech").value,
        mustHaveMatch: drawer.querySelector("#jts-mustHaveMatch").value,
        niceToHaveMatch: drawer.querySelector("#jts-niceToHaveMatch").value,
        redFlags: drawer.querySelector("#jts-redFlags").value,
        cvAction: drawer.querySelector("#jts-cvAction").value,
        notes: drawer.querySelector("#jts-notes").value,
        jdSummary: drawer.querySelector("#jts-jd").value,
        lastSynced: new Date().toLocaleString("zh-TW", { hour12: false }),
      };

      const res = await sendRuntimeMessage({
        type: "SAVE_JOB",
        record,
      });
      if (res?.ok) {
        currentRecord = {
          ...record,
          rowIndex: res.rowIndex,
          tier: res.tier,
          totalScore: res.totalScore,
        };
        const tierLabel = res.tier || "Saved";
        const scoreLabel =
          res.totalScore !== "" &&
          res.totalScore !== null &&
          res.totalScore !== undefined
            ? `${res.totalScore}分`
            : "-";
        injectButton(`✓ ${tierLabel} (${scoreLabel})`, true);
        msgEl.style.color = "#059669";
        msgEl.textContent = `已同步至第 ${res.rowIndex} 列 (${tierLabel} / ${scoreLabel})`;
      } else {
        msgEl.style.color = "#dc2626";
        msgEl.textContent = "儲存失敗: " + (res?.error || "未收到回應");
      }
    } catch (err) {
      msgEl.style.color = "#dc2626";
      msgEl.textContent = err.message.includes("context invalidated")
        ? "擴充功能已更新，請先按 F5 重新整理此職缺頁面！"
        : "錯誤: " + err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = "💾 儲存至 Google Sheet";
    }
  };
}

function getCurrentJobReadyKey() {
  const baseUrl = location.href.split("?")[0].replace(/\/+$/, "");

  if (isWorkdayPage()) {
    const header = document
      .querySelector('[data-automation-id="jobPostingHeader"]')
      ?.innerText?.trim();
    const desc = document
      .querySelector('[data-automation-id="jobPostingDescription"]')
      ?.innerText?.trim();
    if (header && desc) {
      return `${baseUrl}::${header}`;
    }
    return null;
  }

  if (isGoogleCareersPage()) {
    const role = extractGoogleJobRole();
    return role ? `${baseUrl}::${role}` : null;
  }

  const h1 = document.querySelector("h1")?.innerText?.trim();
  return h1 ? `${baseUrl}::${h1}` : null;
}

// Wait until the job-site SPA renders the job detail, then inject button & run initial lookup
let lastJobKey = null;
setInterval(async () => {
  const jobKey = getCurrentJobReadyKey();

  if (!jobKey) {
    if (lastJobKey !== null) {
      lastJobKey = null;
      currentRecord = null;
      const btn = document.getElementById("jts-trigger-btn");
      if (btn) btn.remove();
      const drawer = document.getElementById("jts-drawer");
      if (drawer) drawer.style.display = "none";
    }
    return;
  }

  if (jobKey !== lastJobKey) {
    lastJobKey = jobKey;
    currentRecord = null;
    const btn = document.getElementById("jts-trigger-btn");
    if (btn) btn.remove();
    const drawer = document.getElementById("jts-drawer");
    if (drawer) drawer.style.display = "none";

    scrapedCache = scrapeCurrentPage();
    injectButton("+ Score & Save", false);
    await syncWithSheet();
  } else if (!document.getElementById("jts-trigger-btn")) {
    scrapedCache = scrapeCurrentPage();
    injectButton("+ Score & Save", false);
    await syncWithSheet();
  }
}, 400);
