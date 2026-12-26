let currentRecord = null;
let currentRecordUrl = "";
let sheetLookupUrl = "";
let pendingSheetLookup = null;
let scrapedCache = null;
let currentWorkMode = "manual"; // "manual" | "mcp" | "api"

const VALID_WORK_MODES = ["manual", "mcp", "api"];

function normalizeWorkMode(mode) {
  return VALID_WORK_MODES.includes(mode) ? mode : "manual";
}

function loadWorkMode() {
  return new Promise((resolve) => {
    try {
      chrome.storage?.local?.get({ jtsWorkMode: "manual" }, (res) => {
        currentWorkMode = normalizeWorkMode(res?.jtsWorkMode);
        resolve(currentWorkMode);
      });
    } catch (_) {
      resolve(currentWorkMode);
    }
  });
}

function setWorkMode(mode) {
  const next = normalizeWorkMode(mode);
  currentWorkMode = next;
  try {
    chrome.storage?.local?.set({ jtsWorkMode: next });
  } catch (_) {}
  const singleDrawer = document.getElementById("jts-drawer");
  if (singleDrawer && singleDrawer.style.display !== "none" && scrapedCache) {
    renderDrawerForm(singleDrawer);
  }
  const batchDrawer = document.getElementById("jts-batch-drawer");
  if (batchDrawer && batchDrawer.style.display !== "none") {
    renderJobStoreBatchDrawer(batchDrawer);
  }
  if (is104JobStorePage()) {
    updateJobStoreTriggerButton();
  }
}

try {
  loadWorkMode();
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes.jtsWorkMode) {
      const next = normalizeWorkMode(changes.jtsWorkMode.newValue);
      if (next !== currentWorkMode) {
        currentWorkMode = next;
        const singleDrawer = document.getElementById("jts-drawer");
        if (singleDrawer && singleDrawer.style.display !== "none" && scrapedCache) {
          renderDrawerForm(singleDrawer);
        }
        const batchDrawer = document.getElementById("jts-batch-drawer");
        if (batchDrawer && batchDrawer.style.display !== "none") {
          renderJobStoreBatchDrawer(batchDrawer);
        }
        if (is104JobStorePage()) {
          updateJobStoreTriggerButton();
        }
      }
    }
  });
} catch (_) {}

function isRecordUnscored(rec) {
  if (!rec) return false;
  const noTier = !String(rec.tier || "").trim();
  const noTotal =
    rec.totalScore === "" ||
    rec.totalScore === null ||
    rec.totalScore === undefined;
  return noTier && noTotal;
}

function renderModeSwitchBar(modes) {
  const labels = {
    manual: "📋 Manual",
    mcp: "🤖 MCP",
    api: "✨ API",
  };
  const activeColors = {
    manual: "#1E3A8A",
    mcp: "#7c3aed",
    api: "#0f766e",
  };
  const effectiveActive = modes.includes(currentWorkMode)
    ? currentWorkMode
    : modes[0];
  return `
    <div class="jts-mode-bar" style="display:grid;grid-template-columns:repeat(${modes.length},1fr);gap:4px;background:#f1f5f9;padding:4px;border-radius:7px;margin-bottom:10px;">
      ${modes
        .map((m) => {
          const isActive = m === effectiveActive;
          return `<button type="button" class="jts-mode-switch-btn" data-mode="${m}" style="padding:6px 4px;border:none;border-radius:5px;font-size:11px;font-weight:700;cursor:pointer;background:${isActive ? activeColors[m] : "transparent"};color:${isActive ? "#fff" : "#475569"};">${labels[m]}</button>`;
        })
        .join("")}
    </div>
  `;
}

function wireModeSwitchBar(container) {
  container.querySelectorAll(".jts-mode-switch-btn").forEach((btn) => {
    btn.onclick = () => setWorkMode(btn.dataset.mode);
  });
}

const MESSAGE_TIMEOUT_MS = {
  default: 75000,
  SCORE_JD: 210000,
  BATCH_UPSERT_JOBS: 120000,
  BATCH_UPDATE_STATUS: 90000,
  MARK_JOB_APPLIED: 90000,
  FETCH_104_JD: 30000,
};

function getTodayLocalYmd() {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function formatDateInputYmd(val) {
  if (!val) return "";
  const str = String(val).trim();
  const ymdMatch = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (ymdMatch) {
    return `${ymdMatch[1]}-${ymdMatch[2].padStart(2, "0")}-${ymdMatch[3].padStart(2, "0")}`;
  }
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    const yyyy = parsed.getFullYear();
    const mm = String(parsed.getMonth() + 1).padStart(2, "0");
    const dd = String(parsed.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }
  return "";
}

function extract104JobIdFromUrl(url) {
  if (!url) return "";
  try {
    const u = new URL(url, window.location.origin);
    if (/^\/job\/apply\/done\/?$/i.test(u.pathname)) {
      return (
        u.searchParams.get("jobNo") ||
        u.searchParams.get("jobno") ||
        u.searchParams.get("job_no") ||
        ""
      ).trim();
    }
    const m = u.pathname.match(/^\/job\/([^/?#]+)/i);
    if (m && m[1] && m[1].toLowerCase() !== "apply") {
      return m[1].trim();
    }
  } catch (_) {}
  return "";
}

function get104CanonicalJobUrl() {
  const jobId = extract104JobIdFromUrl(window.location.href);
  if (jobId) {
    return `https://www.104.com.tw/job/${jobId}`;
  }
  const cleanPath = window.location.pathname.replace(/\/+$/, "");
  return `${window.location.origin}${cleanPath}`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeJobUrl(url) {
  if (!url) return "";
  return String(url)
    .split("?")[0]
    .replace(/\/+$/, "")
    .replace(/^https?:\/\/www\./i, "https://")
    .replace(/^http:\/\//i, "https://")
    .toLowerCase();
}

function extractJsonArrayFromText(rawText) {
  const trimmed = (rawText || "").trim();
  if (!trimmed) {
    throw new Error("請先貼上 ChatGPT 或 Gemini 的回覆內容");
  }

  // Prefer the last valid JSON array inside ```json ... ``` fenced blocks
  // (matches our "brief critique first, JSON array at the end" prompt).
  const fencedMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  let lastParseError = null;
  for (let i = fencedMatches.length - 1; i >= 0; i--) {
    const block = (fencedMatches[i][1] || "").trim();
    if (!block) continue;
    try {
      const parsed = JSON.parse(block);
      if (Array.isArray(parsed)) return parsed;
    } catch (err) {
      if (!lastParseError) lastParseError = err;
    }
  }

  // Unfenced fallback: scan bracket-balanced JSON arrays (skipping prose tags like [#1] or [結論])
  const candidateStarts = [];
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "[") {
      const rest = trimmed.slice(i + 1).trimStart();
      if (rest.startsWith("{") || rest.startsWith("]")) {
        candidateStarts.push(i);
      }
    }
  }

  for (let sIdx = candidateStarts.length - 1; sIdx >= 0; sIdx--) {
    const start = candidateStarts[sIdx];
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "[") {
        depth++;
      } else if (ch === "]") {
        depth--;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(trimmed.slice(start, i + 1));
            if (Array.isArray(parsed)) return parsed;
          } catch (err) {
            if (!lastParseError) lastParseError = err;
          }
          break;
        }
      }
    }
  }

  // Final direct parse attempt for clearer error reporting
  const fallbackCandidate =
    fencedMatches.length > 0
      ? fencedMatches[fencedMatches.length - 1][1].trim()
      : candidateStarts.length > 0 && trimmed.lastIndexOf("]") > candidateStarts[candidateStarts.length - 1]
        ? trimmed.slice(candidateStarts[candidateStarts.length - 1], trimmed.lastIndexOf("]") + 1)
        : trimmed;

  let parsed;
  try {
    parsed = JSON.parse(fallbackCandidate);
  } catch (err) {
    throw new Error("JSON 陣列格式解析失敗：" + (lastParseError?.message || err.message));
  }

  if (!Array.isArray(parsed)) {
    throw new Error("解析結果必須是 JSON 陣列 ([ ... ])");
  }
  return parsed;
}

function computePreviewScoreAndTier(s) {
  const s1 = Number(s.scoreComp);
  const s2 = Number(s.scoreTech);
  const s3 = Number(s.scoreLoc);
  const s4 = Number(s.scoreCult);
  const qol = Number(s.qolMod) || 0;
  if ([s1, s2, s3, s4].some((n) => Number.isNaN(n))) {
    return { totalScore: "-", tier: "?" };
  }
  const totalScore = s1 * 2 + s2 * 2 + s3 + s4 + qol;
  let tier = "Tier B";
  if (s1 <= 1 || s2 <= 1 || totalScore < 16) tier = "Tier C";
  else if (s1 === 2 || s2 === 2) tier = "Tier B";
  else if (totalScore >= 27) tier = "Tier S";
  else if (totalScore >= 22) tier = "Tier A";
  return { totalScore, tier };
}

let _jtsContextInvalidatedAlerted = false;
const _PASSIVE_RUNTIME_MESSAGE_TYPES = new Set(["LOOKUP_JOB", "LIST_JOBS"]);

function _handleInvalidatedExtensionContext(messageType, rawErrMsg) {
  const staleContextMsg = "擴充功能已更新，請重新整理 (F5) 此頁面以繼續使用。";
  console.warn(
    `[JTS] extension context invalidated (${messageType}):`,
    rawErrMsg || "runtime.id unavailable",
  );
  if (
    !_jtsContextInvalidatedAlerted &&
    !_PASSIVE_RUNTIME_MESSAGE_TYPES.has(messageType)
  ) {
    _jtsContextInvalidatedAlerted = true;
    alert(staleContextMsg);
  }
  return { ok: false, error: staleContextMsg };
}

function sendRuntimeMessage(message) {
  return new Promise((resolve) => {
    const msgType = message?.type || "UNKNOWN";
    if (!chrome?.runtime?.id) {
      resolve(_handleInvalidatedExtensionContext(msgType, "runtime.id unavailable"));
      return;
    }

    console.log("[JTS] sendRuntimeMessage:", msgType);
    const timeoutMs =
      MESSAGE_TIMEOUT_MS[msgType] || MESSAGE_TIMEOUT_MS.default;
    const timeoutId = setTimeout(() => {
      console.error("[JTS] runtime message timed out:", msgType);
      resolve({
        ok: false,
        error: `Extension response timed out (${msgType})`,
      });
    }, timeoutMs);

    try {
      chrome.runtime.sendMessage(message, (res) => {
        clearTimeout(timeoutId);
        const err = chrome.runtime.lastError;
        if (err) {
          const errMsg = err.message || String(err);
          if (errMsg.includes("Extension context invalidated")) {
            resolve(_handleInvalidatedExtensionContext(msgType, errMsg));
            return;
          }
          console.error("[JTS] runtime lastError:", errMsg);
          resolve({ ok: false, error: errMsg });
          return;
        }
        console.log("[JTS] runtime response:", msgType, res);
        resolve(res);
      });
    } catch (err) {
      clearTimeout(timeoutId);
      const errMsg = err?.message || String(err);
      if (errMsg.includes("Extension context invalidated")) {
        resolve(_handleInvalidatedExtensionContext(msgType, errMsg));
        return;
      }
      console.error("[JTS] sendRuntimeMessage threw:", err);
      resolve({ ok: false, error: errMsg });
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
  if (typeof s.company === "string" && s.company.trim()) {
    drawer.querySelector("#jts-company").value = s.company.trim();
  }
  const parsedRole =
    typeof s.role === "string" && s.role.trim()
      ? s.role.trim()
      : typeof s.jobTitle === "string" && s.jobTitle.trim()
        ? s.jobTitle.trim()
        : "";
  if (parsedRole) {
    drawer.querySelector("#jts-role").value = parsedRole;
  }
  if (typeof s.comp === "string" && s.comp.trim()) {
    drawer.querySelector("#jts-comp").value = s.comp.trim();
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
  if (s.scoreComp !== undefined && s.scoreComp !== null && s.scoreComp !== "") {
    drawer.querySelector("#jts-s1").value = Number(s.scoreComp);
  }
  if (s.scoreTech !== undefined && s.scoreTech !== null && s.scoreTech !== "") {
    drawer.querySelector("#jts-s2").value = Number(s.scoreTech);
  }
  if (s.scoreLoc !== undefined && s.scoreLoc !== null && s.scoreLoc !== "") {
    drawer.querySelector("#jts-s3").value = Number(s.scoreLoc);
  }
  if (s.scoreCult !== undefined && s.scoreCult !== null && s.scoreCult !== "") {
    drawer.querySelector("#jts-s4").value = Number(s.scoreCult);
  }
  if (s.qolMod !== undefined && s.qolMod !== null && s.qolMod !== "") {
    drawer.querySelector("#jts-qol").value = Number(s.qolMod);
  }
  if (s.notes !== undefined) {
    drawer.querySelector("#jts-notes").value = s.notes || "";
  }
  if (s.companyHealth !== undefined) {
    const chEl = drawer.querySelector("#jts-companyHealth");
    if (chEl) chEl.value = s.companyHealth || "";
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

function is104ApplyDonePage() {
  return (
    (window.location.hostname === "www.104.com.tw" ||
      window.location.hostname === "104.com.tw") &&
    /^\/job\/apply\/done\/?$/i.test(window.location.pathname)
  );
}

function get104ApplyDoneJobId() {
  const params = new URLSearchParams(window.location.search);
  return (
    params.get("jobNo") ||
    params.get("jobno") ||
    params.get("job_no") ||
    ""
  ).trim();
}

function is104JobPage() {
  return (
    (window.location.hostname === "www.104.com.tw" ||
      window.location.hostname === "104.com.tw") &&
    window.location.pathname.startsWith("/job/") &&
    !is104ApplyDonePage() &&
    !/^\/job\/apply(?:\/|$)/i.test(window.location.pathname)
  );
}

function is104ClosedPage() {
  if (!is104JobPage()) return false;
  const bodyText = document.body?.innerText || "";
  return /你要找的職缺已關閉了|此職缺已關閉|工作已關閉/.test(bodyText);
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

function isYouratorPage() {
  const host = window.location.hostname.toLowerCase();
  return host === "www.yourator.co" || host === "yourator.co";
}

function parseYouratorJobUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(url, window.location.origin);
    const host = u.hostname.toLowerCase();
    if (host !== "www.yourator.co" && host !== "yourator.co") return null;
    const m = u.pathname.match(
      /^\/companies\/([^/?#]+)\/jobs\/(\d+)(?:\/([^/?#]+))?\/?$/i,
    );
    if (!m) return null;
    const companySlug = m[1];
    const jobId = m[2];
    const subPath = (m[3] || "").toLowerCase();
    return {
      companySlug,
      jobId,
      subPath,
      canonicalUrl: `https://www.yourator.co/companies/${companySlug}/jobs/${jobId}`,
    };
  } catch (_) {
    return null;
  }
}

function extractYouratorJobIdFromUrl(url) {
  return parseYouratorJobUrl(url)?.jobId || "";
}

function getYouratorCanonicalJobUrl(url = window.location.href) {
  const parsed = parseYouratorJobUrl(url);
  if (parsed) return parsed.canonicalUrl;
  const canonicalLink = document
    .querySelector('link[rel="canonical"]')
    ?.getAttribute("href");
  const fromCanonical = parseYouratorJobUrl(canonicalLink || "");
  if (fromCanonical) return fromCanonical.canonicalUrl;
  return String(url || window.location.href)
    .split("?")[0]
    .split("#")[0]
    .replace(/\/+$/, "");
}

function isYouratorCheckResumePage() {
  if (!isYouratorPage()) return false;
  const parsed = parseYouratorJobUrl(window.location.href);
  return Boolean(parsed && parsed.subPath === "check_resume");
}

function isYouratorJobPage() {
  if (!isYouratorPage()) return false;
  const parsed = parseYouratorJobUrl(window.location.href);
  return Boolean(parsed && !parsed.subPath);
}

function isYouratorClosedPage() {
  if (!isYouratorJobPage()) return false;
  const applyBtn = document.querySelector(".basic-info .apply-button");
  if (applyBtn) {
    const btnText = (applyBtn.innerText || applyBtn.textContent || "")
      .replace(/\s+/g, "")
      .trim();
    const isDisabled =
      Boolean(applyBtn.disabled) ||
      applyBtn.getAttribute("aria-disabled") === "true" ||
      applyBtn.classList.contains("disabled") ||
      applyBtn.classList.contains("is-disabled");
    if (
      !isDisabled &&
      /^(?:立即應徵|已應徵|已投遞|再次應徵)$/.test(btnText)
    ) {
      return false;
    }
    if (/已關閉|停止招募|已下架|職缺已結束/.test(btnText)) {
      return true;
    }
  }
  const basicInfo = document.querySelector(".basic-info");
  const headerText = (basicInfo?.innerText || "").trim();
  if (
    /此職缺已關閉|職缺已關閉|該職缺已關閉|職缺已下架|目前已停止招募|已停止徵才/.test(
      headerText,
    )
  ) {
    return true;
  }
  if (!document.querySelector("h1")) {
    const bodyText = (document.body?.innerText || "").slice(0, 1200);
    if (
      /此職缺已關閉|職缺已關閉|職缺已下架|找不到您要的職缺|此頁面不存在/.test(
        bodyText,
      )
    ) {
      return true;
    }
  }
  return false;
}

const JTS_YOURATOR_JOB_CACHE_PREFIX = "jtsYouratorJobCache:";
const JTS_YOURATOR_JOB_CACHE_STORAGE_KEY = "jtsYouratorJobCache";
const JTS_104_JOB_CACHE_PREFIX = "jts104JobCache:";
const JTS_104_JOB_CACHE_STORAGE_KEY = "jts104JobCache";
const JTS_JOB_PAGE_CACHE_TTL_MS = 60 * 60 * 1000;
const JTS_JOB_PAGE_CACHE_MAX_ENTRIES = 20;

function inferWorkModeFromText(text) {
  const combined = String(text || "");
  if (/部分遠端|混合辦公|混合工作|\bhybrid\b/i.test(combined)) {
    return "Hybrid";
  }
  if (
    /完全遠端|全遠端|遠端工作|可遠端|居家辦公|100%\s*remote|\bremote\b/i.test(
      combined,
    ) &&
    !/不可遠端|非遠端|not remote|no remote|non-remote/i.test(combined)
  ) {
    return "Remote";
  }
  return "Onsite";
}

function saveJobPageCacheToLocal(storageKey, key, entry) {
  const normKey = String(key || "").trim().toLowerCase();
  if (!normKey || !entry) return;
  try {
    chrome.storage?.local?.get({ [storageKey]: {} }, (res) => {
      const map = { ...(res?.[storageKey] || {}) };
      const now = Date.now();
      for (const [k, v] of Object.entries(map)) {
        if (!v?.cachedAt || now - v.cachedAt > JTS_JOB_PAGE_CACHE_TTL_MS) {
          delete map[k];
        }
      }
      map[normKey] = entry;
      const entries = Object.entries(map).sort(
        (a, b) => (b[1]?.cachedAt || 0) - (a[1]?.cachedAt || 0),
      );
      const trimmed = {};
      for (const [k, v] of entries.slice(0, JTS_JOB_PAGE_CACHE_MAX_ENTRIES)) {
        trimmed[k] = v;
      }
      chrome.storage?.local?.set({ [storageKey]: trimmed });
    });
  } catch (_) {}
}

function loadJobPageCacheFromLocal(storageKey, key) {
  return new Promise((resolve) => {
    const normKey = String(key || "").trim().toLowerCase();
    if (!normKey) {
      resolve(null);
      return;
    }
    try {
      if (chrome.storage?.local?.get) {
        chrome.storage.local.get({ [storageKey]: {} }, (res) => {
          const entry = res?.[storageKey]?.[normKey];
          if (
            entry?.cachedAt &&
            Date.now() - entry.cachedAt <= JTS_JOB_PAGE_CACHE_TTL_MS
          ) {
            resolve(entry);
          } else {
            resolve(null);
          }
        });
        return;
      }
    } catch (_) {}
    resolve(null);
  });
}

function save104JobPageCache(scraped) {
  const jobId = extract104JobIdFromUrl(scraped?.link || "");
  if (!jobId) return;
  const entry = {
    link: scraped.link || "",
    company: scraped.company || "",
    role: scraped.role || "",
    location: scraped.location || "",
    rawSalary: scraped.rawSalary || "",
    workMode: scraped.workMode || "Onsite",
    region: scraped.region || "TW",
    visa: scraped.visa || "Local (TW)",
    jdText: String(scraped.jdText || "").slice(0, 4000),
    cachedAt: Date.now(),
  };
  try {
    sessionStorage.setItem(
      `${JTS_104_JOB_CACHE_PREFIX}${jobId}`,
      JSON.stringify(entry),
    );
  } catch (_) {}
  saveJobPageCacheToLocal(JTS_104_JOB_CACHE_STORAGE_KEY, jobId, entry);
}

function load104JobPageCache(jobId) {
  if (!jobId) return null;
  try {
    const raw = sessionStorage.getItem(`${JTS_104_JOB_CACHE_PREFIX}${jobId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.cachedAt || Date.now() - parsed.cachedAt > JTS_JOB_PAGE_CACHE_TTL_MS) {
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
}

async function load104JobPageCacheAsync(jobId) {
  const syncHit = load104JobPageCache(jobId);
  if (syncHit) return syncHit;
  return loadJobPageCacheFromLocal(JTS_104_JOB_CACHE_STORAGE_KEY, jobId);
}

function saveYouratorJobPageCache(scraped) {
  const jobId = extractYouratorJobIdFromUrl(scraped?.link || "");
  if (!jobId) return;
  const entry = {
    link: scraped.link || "",
    company: scraped.company || "",
    role: scraped.role || "",
    location: scraped.location || "",
    rawSalary: scraped.rawSalary || "",
    workMode: scraped.workMode || "Onsite",
    region: scraped.region || "TW",
    visa: scraped.visa || "Local (TW)",
    jdText: String(scraped.jdText || "").slice(0, 4000),
    cachedAt: Date.now(),
  };
  try {
    sessionStorage.setItem(
      `${JTS_YOURATOR_JOB_CACHE_PREFIX}${jobId}`,
      JSON.stringify(entry),
    );
  } catch (_) {}
  saveJobPageCacheToLocal(JTS_YOURATOR_JOB_CACHE_STORAGE_KEY, jobId, entry);
}

function loadYouratorJobPageCache(jobId) {
  if (!jobId) return null;
  try {
    const raw = sessionStorage.getItem(
      `${JTS_YOURATOR_JOB_CACHE_PREFIX}${jobId}`,
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.cachedAt || Date.now() - parsed.cachedAt > JTS_JOB_PAGE_CACHE_TTL_MS) {
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
}

async function loadYouratorJobPageCacheAsync(jobId) {
  const syncHit = loadYouratorJobPageCache(jobId);
  if (syncHit) return syncHit;
  return loadJobPageCacheFromLocal(JTS_YOURATOR_JOB_CACHE_STORAGE_KEY, jobId);
}

function buildAppliedFallbackRecord(snapshot, defaults = {}) {
  const region = String(snapshot?.region || defaults.region || "TW").trim() || "TW";
  const link = String(snapshot?.link || defaults.link || "").trim();
  const company = String(snapshot?.company || defaults.company || "").trim();
  const role = String(snapshot?.role || defaults.role || "").trim();
  const location = String(snapshot?.location || defaults.location || "").trim();
  const comp = String(
    snapshot?.comp || snapshot?.rawSalary || defaults.comp || "",
  ).trim();
  const rawWorkMode = String(snapshot?.workMode || defaults.workMode || "Onsite").trim();
  const workMode = ["Onsite", "Hybrid", "Remote"].includes(rawWorkMode)
    ? rawWorkMode
    : inferWorkModeFromText(rawWorkMode);
  const jdSummary = String(
    snapshot?.jdSummary || snapshot?.jdText || defaults.jdSummary || "",
  )
    .trim()
    .slice(0, 4000);
  const appliedDate = String(snapshot?.appliedDate || getTodayLocalYmd()).trim();
  const cvVersion = String(snapshot?.cvVersion || "").trim();
  const coverLetter = String(snapshot?.coverLetter || "").trim();
  const lastSynced =
    String(defaults.lastSynced || snapshot?.lastSynced || "").trim() ||
    new Date().toLocaleString("zh-TW", { hour12: false });

  const record = {
    rowIndex: null,
    status: "Applied",
    source: String(snapshot?.source || defaults.source || "104").trim() || "104",
    region,
    visa: normalizeVisaOption(snapshot?.visa || defaults.visa, region),
    link,
    company,
    role,
    location,
    workMode,
    comp,
    jdSummary,
    appliedDate,
    lastSynced,
  };
  if (cvVersion) record.cvVersion = cvVersion;
  if (coverLetter) record.coverLetter = coverLetter;
  return record;
}

function extractYouratorRole(jsonLd) {
  const selectors = [
    ".basic-info__title h1",
    "section.basic-info h1",
    "h1",
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    const text = (el?.innerText || "").replace(/\s+/g, " ").trim();
    if (text && text.length <= 200) return text;
  }
  if (typeof jsonLd?.title === "string" && jsonLd.title.trim()) {
    return jsonLd.title.trim();
  }
  const titleMatch = (document.title || "").match(
    /^(.+?)\s+-\s+[^｜|]+(?:｜|\|)\s*Yourator/i,
  );
  if (titleMatch) return titleMatch[1].trim();
  return "";
}

function extractYouratorCompany(jsonLd) {
  const selectors = [
    ".basic-info__title--subtitle h4 a",
    ".basic-info__title--subtitle a[href^='/companies/']",
    ".basic-info a[href^='/companies/']",
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const href = el.getAttribute("href") || "";
    if (/\/jobs\//i.test(href)) continue;
    const text = (el.innerText || "").replace(/\s+/g, " ").trim();
    if (text) return text;
  }
  const orgName = jsonLd?.hiringOrganization?.name;
  if (typeof orgName === "string" && orgName.trim()) {
    return orgName.trim();
  }
  const titleMatch = (document.title || "").match(
    /^.+?\s+-\s+([^｜|]+?)(?:｜|\|)\s*Yourator/i,
  );
  if (titleMatch) return titleMatch[1].trim();
  return "";
}

function extractYouratorLocation(jsonLd) {
  const parts = [];
  const seen = new Set();
  for (const el of document.querySelectorAll(
    ".basic-info__icon--location .basic-info__address",
  )) {
    const text = (el.innerText || "").replace(/\s+/g, " ").trim();
    if (text && !seen.has(text)) {
      seen.add(text);
      parts.push(text);
    }
  }
  if (parts.length > 0) {
    return parts.join(" · ");
  }

  const jobLoc = jsonLd?.jobLocation;
  const locList = Array.isArray(jobLoc) ? jobLoc : jobLoc ? [jobLoc] : [];
  const jsonLocations = locList
    .map((loc) => {
      if (typeof loc === "string") return loc.trim();
      const addr = loc?.address;
      if (typeof addr === "string") return addr.trim();
      if (addr && typeof addr === "object") {
        const city = [addr.addressCountry, addr.addressLocality]
          .filter(Boolean)
          .join(" ")
          .trim();
        const street = String(addr.streetAddress || "").trim();
        return [city, street].filter(Boolean).join(" · ").trim();
      }
      return (loc?.name || "").trim();
    })
    .filter(Boolean);
  if (jsonLocations.length > 0) {
    return [...new Set(jsonLocations)].join("; ");
  }
  return "";
}

function scrapeYouratorPage() {
  const jsonLd = parseJobPostingJsonLd();
  const role = extractYouratorRole(jsonLd);
  const company = extractYouratorCompany(jsonLd);
  const location = extractYouratorLocation(jsonLd);

  let rawSalary = "";
  const jdParts = [];
  const headings = [...document.querySelectorAll(".job__content h2.job-heading, h2.job-heading")];

  for (const h2 of headings) {
    const title = (h2.innerText || h2.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!title || /相關推薦職缺|相似職缺|相關連結/.test(title)) continue;
    const block = h2.parentElement;
    if (!block) continue;

    const clone = block.cloneNode(true);
    clone
      .querySelectorAll("h2.job-heading, .apply, .apply-button, script, style")
      .forEach((n) => n.remove());
    const content = (clone.innerText || clone.textContent || "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!content) continue;

    if (/薪資範圍|salary/i.test(title)) {
      if (!rawSalary) rawSalary = content.replace(/\s+/g, " ").trim();
      jdParts.push(`【${title}】\n${content}`);
    } else {
      jdParts.push(`【${title}】\n${content}`);
    }
  }

  let jdText = jdParts.join("\n\n").trim();
  if (!jdText && typeof jsonLd?.description === "string" && jsonLd.description.trim()) {
    const tmp = document.createElement("div");
    tmp.innerHTML = jsonLd.description;
    jdText = (tmp.innerText || tmp.textContent || "").trim();
  }

  const iconsText = [...document.querySelectorAll(".basic-info__icons .basic-info__icon")]
    .filter((el) => !el.classList.contains("basic-info__icon--last_updated_at"))
    .map((el) => (el.innerText || "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" | ");

  const region = location
    ? inferRegion(location, role)
    : "TW";
  const noSponsor =
    /does not sponsor|no sponsorship|not eligible for.{0,30}sponsorship|without.{0,20}sponsorship/i.test(
      jdText,
    );
  const visa =
    region === "TW"
      ? "Local (TW)"
      : noSponsor
        ? "No Sponsorship"
        : "Unclear";

  const modeContext = `${iconsText} ${location} ${role} ${jdText}`;
  let workMode = "Onsite";
  if (/部分遠端|混合辦公|混合工作|\bhybrid\b/i.test(modeContext)) {
    workMode = "Hybrid";
  } else if (
    /完全遠端|全遠端|遠端工作|可遠端|居家辦公|100%\s*remote|\bremote\b/i.test(
      modeContext,
    ) &&
    !/不可遠端|非遠端|not remote|no remote|non-remote/i.test(jdText)
  ) {
    workMode = "Remote";
  }

  const scraped = {
    link: getYouratorCanonicalJobUrl(),
    region,
    visa,
    source: "Yourator",
    status: "Wishlist",
    role,
    company,
    rawSalary,
    location,
    jdText,
    workMode,
  };
  saveYouratorJobPageCache(scraped);
  return scraped;
}

function scrapeYouratorCheckResumePage() {
  const parsed = parseYouratorJobUrl(window.location.href);
  const canonicalUrl = getYouratorCanonicalJobUrl();
  const cached = parsed ? loadYouratorJobPageCache(parsed.jobId) : null;

  let company = "";
  let role = "";

  if (parsed) {
    const jobHrefPattern = `/companies/${parsed.companySlug}/jobs/${parsed.jobId}`;
    const compHrefPattern = `/companies/${parsed.companySlug}`;

    for (const a of document.querySelectorAll('a[href*="/companies/"]')) {
      if (isJtsOwnedNode(a) || a.closest("header, nav, footer")) continue;
      const href = (a.getAttribute("href") || "").split("?")[0].replace(/\/+$/, "");
      const txt = (a.innerText || a.textContent || "").replace(/\s+/g, " ").trim();
      if (!txt) continue;
      if (
        !role &&
        href.toLowerCase().endsWith(jobHrefPattern.toLowerCase())
      ) {
        role = txt;
      } else if (
        !company &&
        href.toLowerCase().endsWith(compHrefPattern.toLowerCase())
      ) {
        company = txt;
      }
    }
  }

  if (!company || !role) {
    const bodyText = getCleanTextWithoutJts(
      document.querySelector("main") || document.body,
    ).slice(0, 1500);
    const m = bodyText.match(/您正在應徵\s*([^\n]+?)\s*的\s*([^\n]+)/);
    if (m) {
      if (!company) company = m[1].trim();
      if (!role) role = m[2].trim();
    }
  }

  return {
    link: canonicalUrl,
    region: cached?.region || "TW",
    visa: cached?.visa || "Local (TW)",
    source: "Yourator",
    status: "Wishlist",
    role: role || cached?.role || "",
    company: company || cached?.company || "",
    rawSalary: cached?.rawSalary || "",
    location: cached?.location || "",
    jdText: cached?.jdText || "",
    workMode: cached?.workMode || "Onsite",
  };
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

function isGreenhousePage() {
  const host = window.location.hostname.toLowerCase();
  return (
    host === "job-boards.greenhouse.io" ||
    host === "boards.greenhouse.io" ||
    host === "job-boards.eu.greenhouse.io"
  );
}

function isGreenhouseJobDetailPage() {
  if (!isGreenhousePage()) return false;
  if (/\/jobs\/\d+\b/i.test(window.location.pathname)) return true;
  const params = new URLSearchParams(window.location.search);
  return Boolean(params.get("gh_jid"));
}

function getGreenhouseBoardSlug() {
  const segments = window.location.pathname.split("/").filter(Boolean);
  if (segments.length === 0) return "";
  if (segments[0].toLowerCase() === "embed") {
    return (
      new URLSearchParams(window.location.search).get("for") || ""
    ).toLowerCase();
  }
  return segments[0].toLowerCase();
}

function parseJobPostingJsonLd() {
  const scripts = [
    ...document.querySelectorAll('script[type="application/ld+json"]'),
  ];
  for (const script of scripts) {
    try {
      const parsed = JSON.parse(script.textContent || "");
      const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.["@graph"])
          ? parsed["@graph"]
          : [parsed];
      const job = items.find(
        (item) =>
          item &&
          (item["@type"] === "JobPosting" ||
            (Array.isArray(item["@type"]) &&
              item["@type"].includes("JobPosting"))),
      );
      if (job) return job;
    } catch (_) {}
  }
  return null;
}

function extractGreenhouseRole(jsonLd) {
  const genericHeading =
    /^(apply for this job|job application|current openings|open positions|jobs)$/i;
  const selectors = [
    ".job__title h1",
    ".job__header h1",
    "h1.app-title",
    "main h1",
    "h1",
  ];

  for (const sel of selectors) {
    const el = document.querySelector(sel);
    const text = (el?.innerText || "")
      .replace(/^new\s*\n+/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (text && !genericHeading.test(text)) {
      return text;
    }
  }

  if (typeof jsonLd?.title === "string" && jsonLd.title.trim()) {
    return jsonLd.title.trim();
  }

  const metaTitle = (
    document.querySelector('meta[property="og:title"]')?.content ||
    document.title ||
    ""
  )
    .replace(/^Job Application for\s+/i, "")
    .replace(/\s+at\s+[^|–—]+$/i, "")
    .trim();
  if (metaTitle && !genericHeading.test(metaTitle)) return metaTitle;

  return "";
}

function extractGreenhouseCompany(jsonLd) {
  const slug = getGreenhouseBoardSlug();
  if (slug === "appier") return "Appier";

  const orgName = jsonLd?.hiringOrganization?.name;
  if (typeof orgName === "string" && orgName.trim()) {
    return orgName.trim();
  }

  const classicCo = document
    .querySelector(".company-name")
    ?.innerText?.replace(/^at\s+/i, "")
    .trim();
  if (classicCo) return classicCo;

  const titleAtMatch = (document.title || "").match(/^.*\bat\s+([^|–—]+)$/i);
  if (titleAtMatch) return titleAtMatch[1].trim();

  if (slug) {
    return slug
      .split(/[-_]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ");
  }
  return "";
}

function extractGreenhouseLocation(jsonLd) {
  const selectors = [
    ".job__location",
    ".location",
    '[class*="job__location"]',
    '[class*="job-location"]',
  ];

  for (const sel of selectors) {
    const el = document.querySelector(sel);
    const text = (el?.innerText || "")
      .replace(/^locations?:?\s*/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (text) return text;
  }

  const jobLoc = jsonLd?.jobLocation;
  const locList = Array.isArray(jobLoc) ? jobLoc : jobLoc ? [jobLoc] : [];
  const jsonLocations = locList
    .map((loc) => {
      if (typeof loc === "string") return loc.trim();
      const addr = loc?.address;
      if (typeof addr === "string") return addr.trim();
      if (addr && typeof addr === "object") {
        return [addr.addressLocality, addr.addressRegion, addr.addressCountry]
          .filter(Boolean)
          .join(", ")
          .trim();
      }
      return (loc?.name || "").trim();
    })
    .filter(Boolean);
  if (jsonLocations.length > 0) {
    return [...new Set(jsonLocations)].join("; ");
  }

  return "";
}

function extractGreenhouseSalary(jsonLd) {
  const salaryEl = document.querySelector(
    '.pay-range, [class*="pay-range"], [class*="salary-range"]',
  );
  const domSalary = (salaryEl?.innerText || "").replace(/\s+/g, " ").trim();
  if (domSalary) return domSalary;

  const base = jsonLd?.baseSalary;
  const val = base?.value;
  if (val && typeof val === "object") {
    const currency = base.currency || "";
    const min = val.minValue;
    const max = val.maxValue;
    const unit = val.unitText ? ` / ${val.unitText}` : "";
    if (min !== undefined && max !== undefined) {
      return `${currency} ${min}–${max}${unit}`.trim();
    }
    if (val.value !== undefined) {
      return `${currency} ${val.value}${unit}`.trim();
    }
  }
  return "";
}

function hasGreenhouseDescription() {
  const direct =
    document.querySelector(".job__description") ||
    document.querySelector("#content") ||
    document.querySelector('[data-qa="job-description"]');
  if (direct?.textContent?.trim()) return true;

  const main =
    document.querySelector(".job__body") ||
    document.querySelector("main") ||
    document.querySelector('[role="main"]');
  if ((main?.textContent?.trim().length || 0) > 120) return true;

  const jsonLd = parseJobPostingJsonLd();
  return Boolean(
    typeof jsonLd?.description === "string" && jsonLd.description.trim(),
  );
}

function extractGreenhouseDescription(jsonLd) {
  const directSelectors = [
    ".job__description",
    "#content",
    '[data-qa="job-description"]',
  ];

  for (const sel of directSelectors) {
    const el = document.querySelector(sel);
    if (!el) continue;
    if (!el.querySelector("form, #application, #application-form")) {
      const text = (el.innerText || "").trim();
      if (text) return text;
    }
  }

  const container =
    document.querySelector(".job__body") ||
    document.querySelector(".job-post") ||
    document.querySelector("main") ||
    document.querySelector('[role="main"]') ||
    document.querySelector("article");

  if (container) {
    const excludedSelector =
      'form, #application, #application-form, .application, .application--container, .job__application, [class*="application-form"], header, nav, footer, #jts-drawer, #jts-trigger-btn';
    const parts = [];
    for (const child of container.children) {
      if (child.matches(excludedSelector)) continue;
      if (child.querySelector(excludedSelector)) {
        for (const grandChild of child.children) {
          if (
            grandChild.matches(excludedSelector) ||
            grandChild.querySelector("form, #application, #application-form")
          ) {
            continue;
          }
          const t = (grandChild.innerText || "").trim();
          if (t) parts.push(t);
        }
        continue;
      }
      const t = (child.innerText || "").trim();
      if (t) parts.push(t);
    }
    const joined = parts.join("\n\n").trim();
    if (joined) return joined;
  }

  if (typeof jsonLd?.description === "string" && jsonLd.description.trim()) {
    const tmp = document.createElement("div");
    tmp.innerHTML = jsonLd.description;
    let text = (tmp.textContent || "").trim();
    if (/<[a-z][\s\S]*>/i.test(text)) {
      tmp.innerHTML = text;
      text = (tmp.textContent || "").trim();
    }
    if (text) return text;
  }

  return "";
}

function getGreenhouseCanonicalUrl() {
  const baseUrl = window.location.href.split("?")[0].replace(/\/+$/, "");
  const ghJid = new URLSearchParams(window.location.search).get("gh_jid");
  if (ghJid && !/\/jobs\/\d+\b/i.test(window.location.pathname)) {
    return `${baseUrl}/jobs/${encodeURIComponent(ghJid)}`;
  }
  return baseUrl;
}

function scrapeGreenhousePage() {
  const jsonLd = parseJobPostingJsonLd();
  const role = extractGreenhouseRole(jsonLd);
  const company = extractGreenhouseCompany(jsonLd);
  const location = extractGreenhouseLocation(jsonLd);
  const rawSalary = extractGreenhouseSalary(jsonLd);
  const descText = extractGreenhouseDescription(jsonLd);

  const metaLines = [location ? `Location: ${location}` : ""].filter(Boolean);
  const jdText = metaLines.length
    ? `${metaLines.join("\n")}\n\n${descText}`
    : descText;

  const region = inferRegion(location, role);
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

  const modeContext = `${location} ${descText}`;
  let workMode = "Onsite";
  if (/\bhybrid\b|混合辦公|混合工作/i.test(modeContext)) {
    workMode = "Hybrid";
  } else if (
    /\bremote\b|遠端工作|全遠端/i.test(modeContext) &&
    !/not remote|no remote|non-remote|不可遠端|非遠端/i.test(descText)
  ) {
    workMode = "Remote";
  }

  const isAppier = getGreenhouseBoardSlug() === "appier";

  return {
    link: getGreenhouseCanonicalUrl(),
    region,
    visa,
    source: isAppier ? "Appier Careers" : "Greenhouse",
    status: "Wishlist",
    role,
    company,
    rawSalary,
    location,
    jdText,
    workMode,
  };
}

function isLinkedInPage() {
  const host = window.location.hostname.toLowerCase();
  return host === "www.linkedin.com" || host === "linkedin.com";
}

function getLinkedInJobId() {
  if (!isLinkedInPage()) return "";
  const pathMatch = window.location.pathname.match(
    /\/jobs\/view\/(?:[^/]*-)?(\d+)(?:\/|$)/i,
  );
  if (pathMatch) return pathMatch[1];

  const params = new URLSearchParams(window.location.search);
  const currentJobId = (params.get("currentJobId") || "").trim();
  if (/^\d+$/.test(currentJobId)) return currentJobId;

  return "";
}

function isLinkedInJobDetailPage() {
  return Boolean(getLinkedInJobId());
}

function getLinkedInCanonicalUrl() {
  const jobId = getLinkedInJobId();
  if (jobId) {
    return `https://www.linkedin.com/jobs/view/${jobId}`;
  }
  return window.location.href.split("?")[0].replace(/\/+$/, "");
}

const LINKEDIN_ABOUT_HEADING_RE =
  /^(about the job|about this job|job description|關於該職缺|關於這份職缺|職缺說明)$/i;

const LINKEDIN_APPLY_SAVE_BTN_RE =
  /^(?:一鍵應徵|應徵|已應徵|儲存|已儲存|easy apply|apply|applied|save|saved)$/i;

function findLinkedInAboutHeading(scope) {
  const root = scope || document;
  for (const el of root.querySelectorAll("h2, h3, h4, p, span")) {
    if (el.children.length > 0) continue;
    const t = (el.textContent || "").replace(/\s+/g, " ").trim();
    if (LINKEDIN_ABOUT_HEADING_RE.test(t)) {
      return el;
    }
  }
  return null;
}

function findLinkedInActionBar(scope) {
  const root = scope || document;
  const candidates = [...root.querySelectorAll("button, a")];
  for (const el of candidates) {
    if (el.id === "jts-trigger-btn") continue;
    if (el.closest("header, nav, .msg-overlay-list-bubble")) continue;
    const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    if (!/^(?:儲存|已儲存|save|saved)$/i.test(text)) continue;
    const parent = el.parentElement;
    if (!parent) continue;
    // Confirm an Apply / Easy Apply button lives in the same action bar (parent or grandparent)
    const bar =
      parent.querySelector('a, button') &&
      [parent, parent.parentElement].find((container) => {
        if (!container) return false;
        const buttons = [...container.querySelectorAll("button, a")];
        if (buttons.length > 10) return false;
        return buttons.some((b) =>
          /^(?:一鍵應徵|應徵|easy apply|apply)$/i.test(
            (b.innerText || b.textContent || "").replace(/\s+/g, " ").trim(),
          ),
        );
      });
    if (bar) {
      return { bar, saveBtn: el };
    }
  }
  return null;
}

function getLinkedInDetailRoot() {
  const direct =
    document.querySelector(".jobs-search__job-details--wrapper") ||
    document.querySelector(".jobs-search__job-details") ||
    document.querySelector(".scaffold-layout__detail") ||
    document.querySelector(".jobs-details__main-content") ||
    document.querySelector('[data-view-name="job-detail-page"]') ||
    document.querySelector('[data-view-name="job-details"]');
  if (direct) return direct;

  // LinkedIn 2026 SDUI (/jobs/search-results/?currentJobId=...):
  // Locate the right-hand scrollable detail pane via the Apply/Save bar or "關於該職缺" heading
  // so we never accidentally read titles/companies from the left-hand job list.
  const anchor =
    findLinkedInActionBar(document)?.bar ||
    findLinkedInAboutHeading(document) ||
    document.querySelector('[data-testid="expandable-text-box"]') ||
    document.querySelector('[data-view-name="job-details-about-job"]');

  if (anchor) {
    let node = anchor.parentElement;
    let bestScrollable = null;
    let bestSplitPane = null;
    while (node && node !== document.body && node !== document.documentElement) {
      const style = window.getComputedStyle(node);
      const isScrollable =
        /(auto|scroll)/.test(style.overflowY || "") &&
        node.clientWidth >= 320 &&
        node.clientWidth <= window.innerWidth * 0.85;
      if (isScrollable && !bestScrollable) {
        bestScrollable = node;
      }
      if (
        node.parentElement &&
        node.parentElement.children.length >= 2 &&
        node.clientWidth >= 320 &&
        node.clientWidth <= window.innerWidth * 0.78 &&
        (node.innerText || "").length >= 120
      ) {
        bestSplitPane = node;
      }
      node = node.parentElement;
    }
    if (bestScrollable) return bestScrollable;
    if (bestSplitPane) return bestSplitPane;
  }

  return document.querySelector("main") || document.body;
}

function extractLinkedInRole(root, jsonLd) {
  const genericHeading =
    /^(jobs|job details|about the job|about this job|similar jobs|recommended jobs|top job picks|top job picks for you|jobs based on your profile|linkedin|關於該職缺|關於這份職缺|相似職缺|符合您個人檔案的職缺|為您精選|推薦職缺|認識徵才團隊|您可以聯絡這些會員|訊息)$/i;
  const scope = root || document;
  const jobId = getLinkedInJobId();
  const selectors = [
    ".job-details-jobs-unified-top-card__job-title h1",
    ".job-details-jobs-unified-top-card__job-title a",
    ".job-details-jobs-unified-top-card__job-title",
    ".jobs-unified-top-card__job-title h1",
    ".jobs-unified-top-card__job-title",
    "h1.top-card-layout__title",
    ".topcard__title",
    '[data-testid="job-title"]',
    ...(jobId ? [`a[href*="/jobs/view/${jobId}"]`] : []),
    "h1",
    "h2",
  ];

  for (const sel of selectors) {
    const el = scope.querySelector(sel);
    if (!el) continue;
    if (el.closest("#job-details, .jobs-description")) continue;
    const text = (el.innerText || "").replace(/\s+/g, " ").trim();
    if (text && text.length >= 2 && text.length <= 140 && !genericHeading.test(text)) {
      return text;
    }
  }

  // LinkedIn 2026 SDUI fallback: find the title line right above the "location · time ago · applicants"
  // metadata line inside the detail pane (often rendered as <p> or <span> instead of <h1>).
  const actionInfo = findLinkedInActionBar(scope);
  if (actionInfo?.bar) {
    let topBlock = actionInfo.bar.parentElement;
    let depth = 0;
    while (topBlock && topBlock !== scope && topBlock !== document.body && depth < 5) {
      const txt = (topBlock.innerText || "").trim();
      if (txt.length >= 30 && txt.length <= 1600 && /[·•・∙]/.test(txt)) {
        break;
      }
      topBlock = topBlock.parentElement;
      depth++;
    }
    if (topBlock) {
      const timeOrApplicantRe =
        /(\d+\s*(?:second|minute|hour|day|week|month|year)s?\s*ago|reposted|\d+\s*(?:applicant|people\s+clicked)|\d+\s*(?:秒|分鐘|小時|天|週|個月|年)前|位會員|按下了)/i;
      const lines = (topBlock.innerText || "")
        .split(/\n+/)
        .map((l) => l.replace(/\s+/g, " ").trim())
        .filter(Boolean);
      const metaIdx = lines.findIndex((l) => timeOrApplicantRe.test(l));
      if (metaIdx > 0) {
        for (let i = metaIdx - 1; i >= 0; i--) {
          const cand = lines[i];
          if (
            cand.length >= 2 &&
            cand.length <= 140 &&
            !genericHeading.test(cand) &&
            !LINKEDIN_APPLY_SAVE_BTN_RE.test(cand)
          ) {
            return cand;
          }
        }
      }
    }
  }

  if (typeof jsonLd?.title === "string" && jsonLd.title.trim()) {
    return jsonLd.title.trim();
  }

  const pageTitle = (document.title || "")
    .replace(/^\(\d+\)\s*/, "")
    .replace(/\s*\|\s*LinkedIn\s*$/i, "")
    .trim();
  if (pageTitle) {
    if (pageTitle.includes(" | ")) {
      const candidate = pageTitle.split(" | ")[0].trim();
      if (candidate && !genericHeading.test(candidate)) return candidate;
    }
    const hiringMatch = pageTitle.match(/\bhiring\s+(.+?)(?:\s+in\s+.+)?$/i);
    if (hiringMatch) return hiringMatch[1].trim();
  }

  return "";
}

function extractLinkedInCompany(root, jsonLd) {
  const scope = root || document;
  const selectors = [
    ".job-details-jobs-unified-top-card__company-name a",
    ".job-details-jobs-unified-top-card__company-name",
    ".jobs-unified-top-card__company-name a",
    ".jobs-unified-top-card__company-name",
    "a.topcard__org-name-link",
    ".topcard__org-name-link",
    ".top-card-layout__second-subline a",
  ];

  for (const sel of selectors) {
    const el = scope.querySelector(sel);
    const text = (el?.innerText || "").replace(/\s+/g, " ").trim();
    if (text) return text;
  }

  const companyLinks = [...scope.querySelectorAll('a[href*="/company/"]')];
  for (const a of companyLinks) {
    if (a.closest("#job-details, .jobs-description, .similar-jobs")) continue;
    const text = (a.innerText || "").replace(/\s+/g, " ").trim();
    if (text && !/^(follow|追蹤|\+ follow)$/i.test(text)) {
      return text;
    }
  }

  const orgName = jsonLd?.hiringOrganization?.name;
  if (typeof orgName === "string" && orgName.trim()) {
    return orgName.trim();
  }

  const pageTitle = (document.title || "")
    .replace(/^\(\d+\)\s*/, "")
    .replace(/\s*\|\s*LinkedIn\s*$/i, "")
    .trim();
  if (pageTitle.includes(" | ")) {
    const parts = pageTitle.split(" | ").map((s) => s.trim());
    if (parts.length >= 2 && parts[1]) return parts[1];
  }
  const hiringMatch = pageTitle.match(/^(.+?)\s+hiring\s+/i);
  if (hiringMatch) return hiringMatch[1].trim();

  return "";
}

function getLinkedInTopCard(root) {
  const scope = root || document;
  const known =
    scope.querySelector(".job-details-jobs-unified-top-card") ||
    scope.querySelector(".jobs-unified-top-card") ||
    scope.querySelector(".top-card-layout");
  if (known) return known;

  const anchor =
    scope.querySelector("h1") ||
    scope.querySelector('a[href*="/company/"]');
  if (!anchor) return scope;

  let node = anchor.parentElement;
  let best = node || scope;
  let depth = 0;
  while (node && node !== scope && node !== document.body && depth < 6) {
    const text = (node.innerText || "").trim();
    if (text.length > 1800) break;
    best = node;
    if (/[·•・∙]/.test(text) && text.length >= 25) {
      const parent = node.parentElement;
      if (
        parent &&
        parent !== scope &&
        parent !== document.body &&
        (parent.innerText || "").length <= 1400
      ) {
        best = parent;
      }
      break;
    }
    node = node.parentElement;
    depth++;
  }
  return best;
}

const LINKEDIN_SALARY_REGEX =
  /(?:(?:NT\$|US\$|CA\$|AU\$|SG\$|HK\$|USD|TWD|CAD|AUD|JPY|EUR|GBP|SGD|HKD|[$€£¥])\s*\d[\d,.kKmM\s\-–—]*(?:\/\s*(?:yr|year|mo|month|hr|hour|年|月|時))?|\d[\d,.]*\s*[kKmM]?\s*(?:CAD|USD|TWD|AUD|JPY|EUR|GBP|SGD|HKD|NT\$|US\$)\s*(?:\/\s*(?:yr|year|mo|month|hr|hour))?)/i;

function extractLinkedInLocation(root, company, role, descText, jsonLd) {
  const scope = root || document;
  const ignoredMeta =
    /^(reposted|promoted|由雇主|付費宣傳|回覆在|responses managed|actively reviewing|積極審閱|over\s+\d+|less\s+than\s+\d+|be among|\d+\s*(applicant|people|second|minute|hour|day|week|month|year)|超過|少於|超过|少于|\d+\s*(位會員|位應徵者|位申请者|人|秒|分鐘|分钟|小時|小时|天|週|周|個月|个月|年))/i;
  const modeOrTypeOnly =
    /^(?:[✓✔]\s*)?(on-?site|hybrid|remote|full-?time|part-?time|contract|intern(?:ship)?|temporary|現場|現場型|現場辦公|混合|混合型|混合辦公|遠端|遠端型|遠端工作|全職|兼職|約聘|實習)$/i;

  const companyLower = (company || "").trim().toLowerCase();
  const roleLower = (role || "").trim().toLowerCase();
  const isValidLocationSegment = (seg) => {
    const clean = (seg || "").replace(/\s+/g, " ").trim();
    if (!clean || clean.length < 2 || clean.length > 80) return false;
    const lower = clean.toLowerCase();
    if (companyLower && lower === companyLower) return false;
    if (roleLower && lower === roleLower) return false;
    if (ignoredMeta.test(clean)) return false;
    if (modeOrTypeOnly.test(clean)) return false;
    if (LINKEDIN_SALARY_REGEX.test(clean)) return false;
    if (/^(應徵|儲存|apply|easy apply|save|quick mock|follow|追蹤)$/i.test(clean)) {
      return false;
    }
    return true;
  };

  const directSelectors = [
    ".jobs-unified-top-card__bullet",
    "span.topcard__flavor--bullet",
  ];
  for (const sel of directSelectors) {
    const el = scope.querySelector(sel);
    const text = (el?.innerText || "").replace(/\s+/g, " ").trim();
    if (isValidLocationSegment(text)) return text;
  }

  const containerSelectors = [
    ".job-details-jobs-unified-top-card__primary-description-container",
    ".job-details-jobs-unified-top-card__tertiary-description-container",
    ".jobs-unified-top-card__primary-description",
    ".top-card-layout__first-subline",
  ];
  for (const sel of containerSelectors) {
    const el = scope.querySelector(sel);
    if (!el) continue;
    const raw = (el.innerText || "").trim();
    const segments = raw
      .split(/[·•・∙\n]+/)
      .map((s) => s.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    for (const seg of segments) {
      if (isValidLocationSegment(seg)) return seg;
    }
  }

  // Structural fallback for LinkedIn's 2026 SDUI layout (hashed classes):
  // Find the metadata line right under the job title, e.g.:
  // "溫哥華, BC · 1 天前 · 88 位會員按下了「應徵」" or "Vancouver, BC · 1 day ago · 88 applicants"
  const topCard = getLinkedInTopCard(scope);
  const rawHeaderText = (topCard?.innerText || scope?.innerText || "").slice(
    0,
    1800,
  );
  const normalizedHeader = rawHeaderText
    .replace(/\s*([·•・∙])\s*\n\s*/g, " $1 ")
    .replace(/\s*\n\s*([·•・∙])\s*/g, " $1 ");
  const headerLines = normalizedHeader
    .split(/\n+/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const timeOrApplicantPattern =
    /(\d+\s*(?:second|minute|hour|day|week|month|year)s?\s*ago|reposted|\d+\s*(?:applicant|people\s+clicked)|\d+\s*(?:秒|分鐘|分钟|小時|小时|天|週|周|個月|个月|年)前|重新發布|重新发布|應徵者|应征者|位會員|按下了)/i;

  for (let i = 0; i < headerLines.length; i++) {
    const line = headerLines[i];
    if (!timeOrApplicantPattern.test(line)) continue;
    const segments = line
      .split(/[·•・∙]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const seg of segments) {
      if (isValidLocationSegment(seg)) return seg;
    }
    if (i > 0 && isValidLocationSegment(headerLines[i - 1])) {
      return headerLines[i - 1];
    }
  }

  const jobLoc = jsonLd?.jobLocation;
  const locList = Array.isArray(jobLoc) ? jobLoc : jobLoc ? [jobLoc] : [];
  const jsonLocations = locList
    .map((loc) => {
      if (typeof loc === "string") return loc.trim();
      const addr = loc?.address;
      if (typeof addr === "string") return addr.trim();
      if (addr && typeof addr === "object") {
        return [addr.addressLocality, addr.addressRegion, addr.addressCountry]
          .filter(Boolean)
          .join(", ")
          .trim();
      }
      return (loc?.name || "").trim();
    })
    .filter(Boolean);
  if (jsonLocations.length > 0) {
    return [...new Set(jsonLocations)].join("; ");
  }

  // Last-resort fallback: explicit location line inside the JD text
  if (descText) {
    const jdLocMatch = descText.match(
      /(?:(?:the\s+)?location(?:\s+of\s+(?:the|this)\s+(?:role|position|job))?\s*(?:is|:)|(?:work|job|office)\s+location\s*[:：]|(?:工作地點|上班地點)\s*[:：])\s*([^\n.;|]{2,60})/i,
    );
    if (jdLocMatch && isValidLocationSegment(jdLocMatch[1])) {
      return jdLocMatch[1].trim();
    }
  }

  return "";
}

function extractLinkedInInsights(root) {
  const scope = root || document;
  const selectors = [
    ".job-details-fit-level-preferences button",
    ".job-details-fit-level-preferences span",
    ".job-details-preferences-and-skills__pill",
    ".job-details-jobs-unified-top-card__job-insight",
    ".jobs-unified-top-card__job-insight",
    ".salary.compensation__salary",
  ];
  const items = [];
  const seen = new Set();
  const pushInsight = (raw) => {
    const text = (raw || "")
      .replace(/^[✓✔]\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text || text.length > 80 || seen.has(text)) return;
    seen.add(text);
    items.push(text);
  };

  for (const sel of selectors) {
    for (const el of scope.querySelectorAll(sel)) {
      pushInsight(el.innerText);
    }
  }

  // Structural fallback for LinkedIn's 2026 SDUI pill chips (salary, Hybrid/Remote/On-site, Full-time)
  const topCard = getLinkedInTopCard(scope);
  const pillMatchRegex =
    /\b(on-?site|hybrid|remote|full-?time|part-?time|contract|intern(?:ship)?)\b|現場型?|現場辦公|混合型?|混合辦公|遠端型?|遠端工作|全職|兼職|約聘/i;
  for (const el of topCard.querySelectorAll("button, a, li, span")) {
    if (el.querySelector("button, a")) continue;
    const text = (el.innerText || "")
      .replace(/^[✓✔]\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text || text.length < 2 || text.length > 60) continue;
    if (LINKEDIN_SALARY_REGEX.test(text) || pillMatchRegex.test(text)) {
      pushInsight(text);
    }
  }

  return items;
}

function extractLinkedInSalary(insights, jsonLd) {
  for (const item of insights || []) {
    if (LINKEDIN_SALARY_REGEX.test(item)) {
      return item;
    }
  }

  const base = jsonLd?.baseSalary;
  const val = base?.value;
  if (val && typeof val === "object") {
    const currency = base.currency || "";
    const min = val.minValue;
    const max = val.maxValue;
    const unit = val.unitText ? ` / ${val.unitText}` : "";
    if (min !== undefined && max !== undefined) {
      return `${currency} ${min}–${max}${unit}`.trim();
    }
    if (val.value !== undefined) {
      return `${currency} ${val.value}${unit}`.trim();
    }
  }
  return "";
}

function extractLinkedInAboutSectionText(scope) {
  const heading = findLinkedInAboutHeading(scope);
  if (!heading) return "";
  // Check sibling or walk up 1-3 wrappers in case LinkedIn wraps the heading in its own div
  let node = heading;
  for (let depth = 0; depth < 4 && node && node !== scope && node !== document.body; depth++) {
    const nextText = (node.nextElementSibling?.innerText || "").trim();
    if (nextText.length > 40 && nextText.length < 30000) {
      return nextText;
    }
    const parent = node.parentElement;
    if (parent && parent !== scope && parent !== document.body) {
      const parentText = (parent.innerText || "")
        .replace(/^(?:about the job|about this job|job description|關於該職缺|關於這份職缺|職缺說明)\s*\n+/i, "")
        .trim();
      if (parentText.length > 60 && parentText.length < 30000) {
        return parentText;
      }
    }
    node = parent;
  }
  return "";
}

function hasLinkedInDescription(root) {
  const scope = root || document;
  const direct =
    scope.querySelector("#job-details") ||
    scope.querySelector(".jobs-description__content") ||
    scope.querySelector(".jobs-description") ||
    scope.querySelector(".show-more-less-html__markup") ||
    scope.querySelector(".description__text") ||
    scope.querySelector('[data-testid="expandable-text-box"]') ||
    scope.querySelector('[data-view-name="job-details-about-job"]');
  if ((direct?.textContent?.trim().length || 0) > 40) return true;

  if (extractLinkedInAboutSectionText(scope).length > 40) {
    return true;
  }

  const jsonLd = parseJobPostingJsonLd();
  return Boolean(
    typeof jsonLd?.description === "string" && jsonLd.description.trim(),
  );
}

function extractLinkedInDescription(root, jsonLd) {
  const scope = root || document;
  const selectors = [
    "#job-details",
    ".jobs-description__content .jobs-box__html-content",
    ".jobs-description-content__text",
    ".jobs-description__content",
    ".jobs-description",
    ".show-more-less-html__markup",
    ".description__text",
    '[data-testid="expandable-text-box"]',
    '[data-view-name="job-details-about-job"]',
  ];

  for (const sel of selectors) {
    const el = scope.querySelector(sel);
    if (!el) continue;
    const text = (el.innerText || "")
      .replace(/^(?:about the job|about this job|關於該職缺|關於這份職缺)\s*\n+/i, "")
      .trim();
    if (text.length > 40) return text;
  }

  const aboutText = extractLinkedInAboutSectionText(scope);
  if (aboutText.length > 40) return aboutText;

  if (typeof jsonLd?.description === "string" && jsonLd.description.trim()) {
    const tmp = document.createElement("div");
    tmp.innerHTML = jsonLd.description;
    let text = (tmp.textContent || "").trim();
    if (/<[a-z][\s\S]*>/i.test(text)) {
      tmp.innerHTML = text;
      text = (tmp.textContent || "").trim();
    }
    if (text) return text;
  }

  return "";
}

function scrapeLinkedInPage() {
  const root = getLinkedInDetailRoot();
  const jsonLd = parseJobPostingJsonLd();
  const role = extractLinkedInRole(root, jsonLd);
  const company = extractLinkedInCompany(root, jsonLd);
  const descText = extractLinkedInDescription(root, jsonLd);
  const location = extractLinkedInLocation(root, company, role, descText, jsonLd);
  const insights = extractLinkedInInsights(root);
  const rawSalary = extractLinkedInSalary(insights, jsonLd);

  const insightsLine = insights.slice(0, 6).join(" | ");
  const metaLines = [
    location ? `Location: ${location}` : "",
    insightsLine ? `Job Insights: ${insightsLine}` : "",
  ].filter(Boolean);
  const jdText = metaLines.length
    ? `${metaLines.join("\n")}\n\n${descText}`
    : descText;

  const region = inferRegion(location, role);
  const noSponsor =
    /does not sponsor|no sponsorship|not eligible for.{0,30}sponsorship|without.{0,20}sponsorship|unable to sponsor/i.test(
      descText,
    );
  const visa =
    region === "TW"
      ? "Local (TW)"
      : noSponsor
        ? "No Sponsorship"
        : "Unclear";

  let workMode = "Onsite";
  if (/\bhybrid\b|混合型?|混合辦公|混合工作/i.test(insightsLine)) {
    workMode = "Hybrid";
  } else if (/\bremote\b|遠端型?|遠端工作|遠端/i.test(insightsLine)) {
    workMode = "Remote";
  } else if (/\bon-?site\b|現場型?|現場工作|現場辦公|辦公室/i.test(insightsLine)) {
    workMode = "Onsite";
  } else {
    const modeContext = `${location} ${descText}`;
    if (/\bhybrid\b|混合型?|混合辦公|混合工作/i.test(modeContext)) {
      workMode = "Hybrid";
    } else if (
      /\bremote\b|遠端型?|遠端工作|全遠端/i.test(modeContext) &&
      !/not remote|no remote|non-remote|不可遠端|非遠端/i.test(descText)
    ) {
      workMode = "Remote";
    }
  }

  return {
    link: getLinkedInCanonicalUrl(),
    region,
    visa,
    source: "LinkedIn",
    status: "Wishlist",
    role,
    company,
    rawSalary,
    location,
    jdText,
    workMode,
  };
}

function scrapeCurrentPage() {
  if (isYouratorCheckResumePage()) {
    return scrapeYouratorCheckResumePage();
  }
  if (isYouratorJobPage()) {
    return scrapeYouratorPage();
  }
  if (isLinkedInPage()) {
    return scrapeLinkedInPage();
  }
  if (isGreenhousePage()) {
    return scrapeGreenhousePage();
  }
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
  let remoteText = "";
  document
    .querySelectorAll(".job-description-table .list-row")
    .forEach((row) => {
      const label = row.querySelector("h3")?.innerText?.trim() || "";
      const val = row.querySelector(".list-row__data")?.innerText?.trim() || "";
      if (label.includes("工作待遇")) rawSalary = val;
      if (label.includes("上班地點")) location = val;
      if (label.includes("遠端工作")) remoteText = val;
    });

  const workMode = inferWorkModeFromText(`${remoteText} ${role} ${jdText}`);
  const scraped = {
    link: get104CanonicalJobUrl(),
    region: "TW",
    visa: "Local (TW)",
    source: "104",
    status: "Wishlist",
    role,
    company,
    rawSalary,
    location,
    workMode,
    jdText,
  };
  save104JobPageCache(scraped);
  return scraped;
}

function injectButton(labelText, isSaved, customBg, customOnClick) {
  const bg = customBg || (isSaved ? "#059669" : "#1E3A8A");
  if (document.getElementById("jts-trigger-btn")) {
    const btn = document.getElementById("jts-trigger-btn");
    btn.textContent = labelText;
    btn.style.background = bg;
    btn.onclick = customOnClick || (() => openDrawer());
    syncDeclineButton(currentRecord, Boolean(customOnClick));
    return btn;
  }

  const btn = document.createElement("button");
  btn.id = "jts-trigger-btn";
  btn.textContent = labelText;
  Object.assign(btn.style, {
    marginLeft: "8px",
    padding: "6px 14px",
    borderRadius: "6px",
    border: "none",
    background: bg,
    color: "#fff",
    fontWeight: "600",
    fontSize: "13px",
    cursor: "pointer",
    boxShadow: "0 2px 6px rgba(0,0,0,0.15)",
  });
  btn.onclick = customOnClick || (() => openDrawer());

  // Try placing beside 104's apply/Quick Mock buttons, Yourator's right-column button stack,
  // or LinkedIn's Apply/Save bar; fallback to fixed bottom-right pill
  const applyBtn = document.querySelector(
    'button[data-gtm-head="應徵"], .job-header__btn button',
  );
  const youratorButtons =
    isYouratorJobPage() && !customOnClick
      ? document.querySelector(".basic-info .buttons")
      : null;
  const linkedInBar =
    isLinkedInPage() && !customOnClick
      ? findLinkedInActionBar(getLinkedInDetailRoot())?.bar
      : null;

  if (applyBtn && applyBtn.parentElement && !customOnClick) {
    applyBtn.parentElement.appendChild(btn);
  } else if (youratorButtons) {
    Object.assign(btn.style, {
      marginLeft: "0",
      marginTop: "8px",
      width: "100%",
      padding: "10px 14px",
      fontSize: "14px",
      lineHeight: "1.4",
    });
    youratorButtons.appendChild(btn);
  } else if (linkedInBar) {
    linkedInBar.appendChild(btn);
  } else {
    Object.assign(btn.style, {
      position: "fixed",
      bottom: isGreenhousePage() || isLinkedInPage() ? "84px" : "24px",
      right: "24px",
      zIndex: "99999",
    });
    document.body.appendChild(btn);
  }
  syncDeclineButton(currentRecord, Boolean(customOnClick));
  return btn;
}

function removeDeclineButton() {
  const el = document.getElementById("jts-decline-btn");
  if (el) el.remove();
}

function syncDeclineButton(record, suppress = false) {
  const status = String(record?.status || "").trim();
  const shouldHide =
    suppress ||
    is104ClosedPage() ||
    isYouratorClosedPage() ||
    status === "Declined" ||
    status === "Closed";

  if (shouldHide) {
    removeDeclineButton();
    return null;
  }

  const triggerBtn = document.getElementById("jts-trigger-btn");
  if (!triggerBtn || !triggerBtn.isConnected) {
    removeDeclineButton();
    return null;
  }

  let btn = document.getElementById("jts-decline-btn");
  if (!btn) {
    btn = document.createElement("button");
    btn.id = "jts-decline-btn";
    btn.type = "button";
    btn.textContent = "🚫 Decline";
    btn.title = "一鍵標記為 Declined（不投遞 / 婉拒）並沉底排序";
    Object.assign(btn.style, {
      marginLeft: "6px",
      padding: "6px 12px",
      borderRadius: "6px",
      border: "1px solid #fca5a5",
      background: "#fef2f2",
      color: "#b91c1c",
      fontWeight: "600",
      fontSize: "13px",
      cursor: "pointer",
      boxShadow: "0 1px 4px rgba(0,0,0,0.08)",
      whiteSpace: "nowrap",
    });
    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      quickDeclineCurrentJob(btn);
    };

    const isFixedTrigger = triggerBtn.style.position === "fixed";
    const isYouratorStack =
      isYouratorJobPage() &&
      triggerBtn.parentElement?.classList?.contains("buttons");

    if (isYouratorStack) {
      Object.assign(btn.style, {
        marginLeft: "0",
        marginTop: "6px",
        width: "100%",
        padding: "8px 14px",
        fontSize: "13px",
        lineHeight: "1.4",
      });
      triggerBtn.insertAdjacentElement("afterend", btn);
    } else if (isFixedTrigger) {
      Object.assign(btn.style, {
        position: "fixed",
        marginLeft: "0",
        bottom: isGreenhousePage() || isLinkedInPage() ? "126px" : "66px",
        right: "24px",
        zIndex: "99999",
      });
      document.body.appendChild(btn);
    } else {
      triggerBtn.insertAdjacentElement("afterend", btn);
    }
  }
  return btn;
}

async function restoreJobStatusAfterDecline(rowIndex, prevStatus) {
  if (!rowIndex) return;
  const targetStatus = prevStatus || "Wishlist";
  const res = await sendRuntimeMessage({
    type: "SAVE_JOB",
    record: {
      rowIndex,
      status: targetStatus,
      lastSynced: new Date().toLocaleString("zh-TW", { hour12: false }),
    },
  });
  if (res?.ok) {
    currentRecord = {
      ...(currentRecord || {}),
      status: targetStatus,
      rowIndex: res.rowIndex || rowIndex,
      tier: res.tier ?? currentRecord?.tier,
      totalScore: res.totalScore ?? currentRecord?.totalScore,
    };
    updateTriggerButtonFromRecord(currentRecord);
    const drawer = document.getElementById("jts-drawer");
    if (drawer && drawer.style.display !== "none" && scrapedCache) {
      renderDrawerForm(drawer);
    }
    showJtsToast({
      id: "decline-action",
      variant: "success",
      message: `↩️ 已復原狀態為 ${targetStatus}（第 ${currentRecord.rowIndex} 列）`,
      durationMs: 5000,
    });
  } else {
    showJtsToast({
      id: "decline-action",
      variant: "error",
      message: `⚠️ 復原失敗：${(res?.error || "未知錯誤").slice(0, 80)}`,
      durationMs: 7000,
    });
  }
}

async function quickDeclineCurrentJob(sourceBtn) {
  const prevStatus = String(currentRecord?.status || "Wishlist").trim() || "Wishlist";
  const origText = sourceBtn ? sourceBtn.textContent : "";
  if (sourceBtn) {
    sourceBtn.disabled = true;
    sourceBtn.textContent = "⏳ 標記 Declined...";
  }

  try {
    scrapedCache = scrapedCache || scrapeCurrentPage();
    if (!currentRecord && scrapedCache?.link) {
      await lookupCurrentJobRecord({ forceRefresh: false });
    }

    const nowStr = new Date().toLocaleString("zh-TW", { hour12: false });
    const record = currentRecord?.rowIndex
      ? {
          rowIndex: currentRecord.rowIndex,
          status: "Declined",
          lastSynced: nowStr,
        }
      : {
          rowIndex: null,
          status: "Declined",
          region: scrapedCache?.region || "TW",
          visa: normalizeVisaOption(scrapedCache?.visa, scrapedCache?.region || "TW"),
          source: scrapedCache?.source || "104",
          link: scrapedCache?.link || window.location.href.split("?")[0].replace(/\/+$/, ""),
          company: scrapedCache?.company || "",
          role: scrapedCache?.role || "",
          comp: scrapedCache?.rawSalary || "",
          location: scrapedCache?.location || "",
          workMode: scrapedCache?.workMode || "Onsite",
          jdSummary: String(scrapedCache?.jdText || "").trim().slice(0, 4000),
          lastSynced: nowStr,
        };

    const res = await sendRuntimeMessage({
      type: "SAVE_JOB",
      record,
    });

    if (res?.ok) {
      currentRecord = {
        ...(currentRecord || {}),
        ...record,
        rowIndex: res.rowIndex,
        tier: res.tier ?? currentRecord?.tier,
        totalScore: res.totalScore ?? currentRecord?.totalScore,
      };
      const linkUrl = currentRecord.link || scrapedCache?.link || "";
      if (linkUrl) {
        currentRecordUrl = normalizeJobUrl(linkUrl);
        sheetLookupUrl = currentRecordUrl;
      }
      updateTriggerButtonFromRecord(currentRecord);
      refresh104ApplyModalHelperIfOpen();
      refreshYouratorApplyHelperIfOpen();

      const drawer = document.getElementById("jts-drawer");
      if (drawer && drawer.style.display !== "none" && scrapedCache) {
        renderDrawerForm(drawer);
        const msgEl = drawer.querySelector("#jts-msg");
        if (msgEl) {
          msgEl.style.color = "#475569";
          msgEl.textContent = `🚫 已標記為 Declined（移至第 ${res.rowIndex} 列）`;
        }
      }

      showJtsToast({
        id: "decline-action",
        variant: "info",
        message: `🚫 已標記為 Declined（移至第 ${res.rowIndex} 列）`,
        actionLabel: `↩️ 復原 (${prevStatus})`,
        onAction: () => restoreJobStatusAfterDecline(res.rowIndex, prevStatus),
        durationMs: 9000,
      });
    } else {
      if (sourceBtn) {
        sourceBtn.disabled = false;
        sourceBtn.textContent = origText;
      }
      showJtsToast({
        id: "decline-action",
        variant: "error",
        message: `⚠️ 標記 Declined 失敗：${(res?.error || "未收到回應").slice(0, 80)}`,
        durationMs: 8000,
      });
    }
  } catch (err) {
    if (sourceBtn) {
      sourceBtn.disabled = false;
      sourceBtn.textContent = origText;
    }
    showJtsToast({
      id: "decline-action",
      variant: "error",
      message: `⚠️ 標記 Declined 錯誤：${err.message}`,
      durationMs: 8000,
    });
  }
}

async function handleClosed104JobPage() {
  const link = isYouratorPage()
    ? getYouratorCanonicalJobUrl()
    : is104JobPage()
      ? get104CanonicalJobUrl()
      : window.location.href.split("?")[0].replace(/\/+$/, "");
  const res = await sendRuntimeMessage({
    type: "LOOKUP_JOB",
    url: link,
    company: "",
    role: "",
  });
  if (!res?.ok || !res.found) return;

  currentRecord = res.record;
  currentRecordUrl = normalizeJobUrl(link);
  sheetLookupUrl = currentRecordUrl;
  if (res.record.status === "Closed") {
    injectButton(
      `✓ 已標記 Closed (第 ${res.record.rowIndex} 列)`,
      true,
      "#64748b",
      () => openDrawer(),
    );
    return;
  }

  const markClosed = async () => {
    const btn = document.getElementById("jts-trigger-btn");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ 標記 Closed 中...";
    }
    const saveRes = await sendRuntimeMessage({
      type: "SAVE_JOB",
      record: {
        rowIndex: currentRecord.rowIndex,
        status: "Closed",
        lastSynced: new Date().toLocaleString("zh-TW", { hour12: false }),
      },
    });
    if (saveRes?.ok) {
      currentRecord = {
        ...currentRecord,
        status: "Closed",
        rowIndex: saveRes.rowIndex,
      };
      const updated = injectButton(
        `✓ 已標記 Closed (移至第 ${saveRes.rowIndex} 列)`,
        true,
        "#64748b",
        () => openDrawer(),
      );
      if (updated) updated.disabled = false;
    } else {
      const failed = injectButton(
        `⚠️ 標記失敗: ${(saveRes?.error || "Unknown").slice(0, 40)}`,
        false,
        "#dc2626",
        markClosed,
      );
      if (failed) failed.disabled = false;
    }
  };

  injectButton(
    `🚫 職缺已關閉 — 一鍵標記 Closed (第 ${res.record.rowIndex} 列)`,
    false,
    "#dc2626",
    markClosed,
  );
}

function formatSavedJobBadge(record) {
  if (!record) return { label: "+ Track Job", isSaved: false, bg: undefined };
  if ((is104ClosedPage() || isYouratorClosedPage()) && record.status === "Closed") {
    return {
      label: `✓ 已標記 Closed (第 ${record.rowIndex} 列)`,
      isSaved: true,
      bg: "#64748b",
    };
  }
  const status = String(record.status || "").trim();
  const isApplied = status === "Applied";
  const isDeclined = status === "Declined";
  if (isRecordUnscored(record)) {
    if (isDeclined) {
      return {
        label: `🚫 Declined (第 ${record.rowIndex} 列)`,
        isSaved: true,
        bg: "#64748b",
      };
    }
    return {
      label: isApplied
        ? `✓ Applied · 待 MCP 評分 (第 ${record.rowIndex} 列)`
        : `🤖 待 MCP 評分 (第 ${record.rowIndex} 列)`,
      isSaved: true,
      bg: isApplied ? "#059669" : "#7c3aed",
    };
  }
  const tierLabel = record.tier || "Saved";
  const scoreLabel =
    record.totalScore !== "" &&
    record.totalScore !== null &&
    record.totalScore !== undefined
      ? `${record.totalScore}分`
      : "-";
  if (isDeclined) {
    return {
      label: `🚫 ${tierLabel} (${scoreLabel}) · Declined`,
      isSaved: true,
      bg: "#64748b",
    };
  }
  return {
    label: `✓ ${tierLabel} (${scoreLabel})${isApplied ? " · Applied" : ""}`,
    isSaved: true,
    bg: "#059669",
  };
}

function updateTriggerButtonFromRecord(record) {
  const badge = formatSavedJobBadge(record);
  injectButton(badge.label, badge.isSaved, badge.bg);
  syncDeclineButton(record, false);
}

async function lookupCurrentJobRecord({ forceRefresh = false } = {}) {
  const fallbackUrl = is104JobPage()
    ? get104CanonicalJobUrl()
    : isYouratorPage()
      ? getYouratorCanonicalJobUrl()
      : window.location.href.split("?")[0].split("#")[0].replace(/\/+$/, "");
  const scraped = scrapedCache || scrapeCurrentPage();
  const targetUrl = scraped?.link || fallbackUrl;
  const normUrl = normalizeJobUrl(targetUrl);

  if (!forceRefresh && normUrl && sheetLookupUrl === normUrl) {
    if (currentRecord && currentRecordUrl === normUrl) {
      return { ok: true, found: true, record: currentRecord, fromCache: true };
    }
    if (currentRecord === null) {
      return { ok: true, found: false, fromCache: true };
    }
  }

  if (
    !forceRefresh &&
    pendingSheetLookup &&
    pendingSheetLookup.normUrl === normUrl
  ) {
    return pendingSheetLookup.promise;
  }

  const promise = sendRuntimeMessage({
    type: "LOOKUP_JOB",
    url: targetUrl,
    company: scraped?.company || "",
    role: scraped?.role || "",
  })
    .then((res) => {
      if (res?.ok && res.found) {
        currentRecord = res.record;
        currentRecordUrl = normUrl;
        sheetLookupUrl = normUrl;
      } else if (res?.ok) {
        currentRecord = null;
        currentRecordUrl = "";
        sheetLookupUrl = normUrl;
      }
      return res;
    })
    .finally(() => {
      if (pendingSheetLookup && pendingSheetLookup.promise === promise) {
        pendingSheetLookup = null;
      }
    });

  pendingSheetLookup = { normUrl, promise };
  return promise;
}

async function syncWithSheet({ forceRefresh = false, skipScrape = false } = {}) {
  const isPostSubmitLandingPage =
    is104ApplyDonePage() ||
    (isYouratorPage() && !isYouratorJobPage() && !isYouratorCheckResumePage());
  if (!skipScrape && (!isPostSubmitLandingPage || !scrapedCache?.link)) {
    scrapedCache = scrapeCurrentPage();
  }
  if (
    !scrapedCache?.role &&
    !scrapedCache?.link &&
    !is104ClosedPage() &&
    !isYouratorClosedPage()
  ) {
    return null;
  }

  const res = await lookupCurrentJobRecord({ forceRefresh });

  if (res?.ok && res.found) {
    updateTriggerButtonFromRecord(res.record);
  }
  return res;
}

function ensureJtsDrawerStyles() {
  if (document.getElementById("jts-drawer-styles")) return;
  const style = document.createElement("style");
  style.id = "jts-drawer-styles";
  style.textContent = `
    #jts-drawer, #jts-batch-drawer {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans TC", sans-serif !important;
      font-size: 13px !important;
      line-height: 1.45 !important;
      color: #1e293b !important;
      text-align: left !important;
    }
    #jts-drawer *, #jts-batch-drawer * {
      box-sizing: border-box !important;
    }
    #jts-drawer label {
      display: block !important;
      font-size: 12px !important;
      font-weight: 600 !important;
      color: #334155 !important;
      margin-bottom: 3px !important;
    }
    #jts-drawer input:not([type="checkbox"]):not([type="radio"]),
    #jts-drawer select,
    #jts-drawer textarea,
    #jts-batch-drawer select,
    #jts-batch-drawer textarea {
      border: 1px solid #cbd5e1 !important;
      border-radius: 5px !important;
      background-color: #ffffff !important;
      color: #0f172a !important;
      font-family: inherit !important;
      font-size: 13px !important;
      line-height: 1.4 !important;
      appearance: auto !important;
    }
    #jts-drawer input:not([type="checkbox"]):not([type="radio"]):focus,
    #jts-drawer select:focus,
    #jts-drawer textarea:focus {
      outline: none !important;
      border-color: #1E3A8A !important;
      box-shadow: 0 0 0 2px rgba(30, 58, 138, 0.15) !important;
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

async function openDrawer(options = {}) {
  ensureJtsDrawerStyles();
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
      zIndex: "2147483640",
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
  drawer._jtsPrefillOptions = options || {};
  drawer.innerHTML = `<div style="padding:20px;color:#475569;">⏳ 正在從 Google Sheet 讀取資料...</div>`;

  // Always re-query Sheet on click so manual edits or slow page loads are never missed
  await loadWorkMode();
  const lookupRes = await syncWithSheet({
    forceRefresh: true,
    skipScrape: Boolean(options?.skipScrape),
  });
  renderDrawerForm(drawer, options);

  if (lookupRes && !lookupRes.ok) {
    const msgEl = drawer.querySelector("#jts-msg");
    if (msgEl) {
      msgEl.style.color = "#dc2626";
      msgEl.textContent =
        "讀取 Sheet 失敗: " + (lookupRes.error || "Unknown error");
    }
  }
}

function renderDrawerForm(drawer, options) {
  const effectiveOptions =
    options !== undefined ? options || {} : drawer._jtsPrefillOptions || {};
  drawer._jtsPrefillOptions = effectiveOptions;

  const data = currentRecord || {
    ...scrapedCache,
    status:
      effectiveOptions.defaultStatus ||
      effectiveOptions.status ||
      scrapedCache.status ||
      "Wishlist",
    cvVersion: effectiveOptions.cvVersion || "",
    appliedDate: effectiveOptions.appliedDate || "",
    coverLetter: effectiveOptions.coverLetter || "",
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
    companyHealth: "",
  };

  const salaryDiffNote =
    currentRecord &&
    scrapedCache.rawSalary &&
    currentRecord.comp !== scrapedCache.rawSalary
      ? `<div style="color:#b45309;font-size:11px;margin-top:2px;">${scrapedCache.source} 頁面顯示: ${scrapedCache.rawSalary}</div>`
      : "";

  const mcpPanelHtml = `
    <div id="jts-mcp-box" style="margin-bottom:12px;border:1px solid #c4b5fd;border-radius:8px;background:#faf5ff;padding:10px;">
      <div style="font-size:12px;font-weight:700;color:#6d28d9;margin-bottom:6px;">
        🤖 MCP 模式（免複製貼上 Prompt）
      </div>
      <div style="font-size:11px;color:#5b21b6;line-height:1.45;margin-bottom:8px;">
        將此職缺（含完整 JD）先存入 Google Sheet 待評分佇列，再請 Antigravity / Claude 透過 MCP 自動評分與回填。
      </div>
      <button id="jts-mcp-queue-btn" style="width:100%;padding:9px;background:#7c3aed;color:#fff;border:none;border-radius:6px;font-weight:700;font-size:12px;cursor:pointer;margin-bottom:6px;">
        🤖 存入待評分佇列（交給 MCP 評分）
      </button>
      <button id="jts-mcp-copy-cmd-btn" style="width:100%;padding:7px;background:#fff;color:#6d28d9;border:1px solid #c4b5fd;border-radius:6px;font-weight:600;font-size:11px;cursor:pointer;margin-bottom:6px;">
        📋 複製 MCP 單筆即時評估指令
      </button>
      <button id="jts-mcp-copy-health-btn" style="width:100%;padding:7px;background:#fff;color:#0f766e;border:1px solid #99f6e4;border-radius:6px;font-weight:600;font-size:11px;cursor:pointer;">
        🏥 複製 MCP 公司體檢指令
      </button>
      <div id="jts-mcp-msg" style="margin-top:6px;font-size:11px;color:#059669;word-break:break-word;"></div>
    </div>
  `;

  const manualPanelHtml = `
    <details id="jts-manual-box" style="margin-bottom:12px;border:1px solid #1E3A8A;border-radius:6px;background:#f8fafc;overflow:hidden;">
      <summary style="cursor:pointer;padding:9px 12px;background:#1E3A8A;color:#fff;font-weight:600;font-size:13px;list-style:none;display:flex;justify-content:space-between;align-items:center;">
        <span>🤖 深度分析 + 公司體檢 (點擊即複製 Prompt)</span>
        <span style="font-size:11px;opacity:0.85;">▼</span>
      </summary>
      <div style="padding:10px;">
        <button id="jts-paste-apply-btn" style="width:100%;padding:8px;background:#1E3A8A;color:#fff;border:none;border-radius:5px;font-weight:600;font-size:12px;cursor:pointer;">
          📋 貼上並解析
        </button>
        <div id="jts-manual-fallback" style="display:none;margin-top:8px;">
          <textarea id="jts-manual-json" rows="4" placeholder="手動貼上 ChatGPT / Gemini Web 的整段回覆或 JSON 區塊..." style="width:100%;padding:6px;box-sizing:border-box;font-family:monospace;font-size:11px;border:1px solid #cbd5e1;border-radius:4px;"></textarea>
          <button id="jts-apply-json-btn" style="width:100%;margin-top:6px;padding:7px;background:#0f172a;color:#fff;border:none;border-radius:5px;font-weight:600;font-size:12px;cursor:pointer;">
            ⚡ 解析並填入表單
          </button>
        </div>
        <div id="jts-manual-msg" style="margin-top:6px;font-size:11px;color:#059669;"></div>
      </div>
    </details>
  `;

  const apiPanelHtml = `
    <button id="jts-ai-btn" style="width:100%;padding:9px;margin-bottom:12px;background:#0f766e;color:#fff;border:none;border-radius:6px;font-weight:700;font-size:12px;cursor:pointer;">
      ✨ 用 Gemini API 快速自動分析並預填
    </button>
  `;

  const activeWorkflowPanel =
    currentWorkMode === "mcp"
      ? mcpPanelHtml
      : currentWorkMode === "api"
        ? apiPanelHtml
        : manualPanelHtml;

  drawer.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #e2e8f0;padding-bottom:10px;margin-bottom:10px;">
      <strong style="font-size:15px;color:#1E3A8A;">${currentRecord ? `編輯 Sheet 第 ${currentRecord.rowIndex} 列` : "新增至 Job Tracker"}</strong>
      <button id="jts-close" style="border:none;background:none;font-size:18px;cursor:pointer;">✕</button>
    </div>
    ${data.lastSynced ? `<div style="font-size:11px;color:#64748b;margin-bottom:8px;text-align:right;">最後同步: ${data.lastSynced}</div>` : ""}

    ${renderModeSwitchBar(["manual", "mcp", "api"])}
    ${activeWorkflowPanel}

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
        "Declined",
        "Rejected",
        "Ghosted",
        "Closed",
      ]
        .map(
          (s) =>
            `<option value="${s}" ${data.status === s ? "selected" : ""}>${s}</option>`,
        )
        .join("")}
    </select>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:0 0 10px;">
      <div><label>履歷版本</label><input id="jts-cvVersion" value="${escapeHtml(data.cvVersion || "")}" placeholder="選填" style="width:100%;padding:6px;box-sizing:border-box;" /></div>
      <div><label>投遞日期</label><input id="jts-appliedDate" type="date" value="${escapeHtml(formatDateInputYmd(data.appliedDate))}" style="width:100%;padding:6px;box-sizing:border-box;" /></div>
    </div>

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
    <textarea id="jts-notes" rows="3" style="width:100%;padding:6px;margin:4px 0 10px;box-sizing:border-box;">${escapeHtml(data.notes || "")}</textarea>

    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-top:2px;">
      <label style="margin:0;">公司體檢</label>
      <div style="display:flex;gap:4px;">
        <button id="jts-health-copy-btn" type="button" style="padding:2px 7px;background:#eff6ff;color:#1e40af;border:1px solid #bfdbfe;border-radius:4px;font-size:11px;font-weight:600;cursor:pointer;">
          📋 複製體檢 Prompt
        </button>
        <button id="jts-health-paste-btn" type="button" style="padding:2px 7px;background:#f0fdf4;color:#166534;border:1px solid #bbf7d0;border-radius:4px;font-size:11px;font-weight:600;cursor:pointer;">
          ⚡ 貼上解析
        </button>
      </div>
    </div>
    <textarea id="jts-companyHealth" rows="4" placeholder="🟢/🟡/🔴 [總結] ...&#10;[勞資] ...&#10;[評價] ...&#10;[工時薪資] ...&#10;[體質] ..." style="width:100%;padding:6px;margin:4px 0 4px;box-sizing:border-box;">${escapeHtml(data.companyHealth || "")}</textarea>
    <div id="jts-health-msg" style="font-size:11px;color:#059669;margin:0 0 10px;min-height:0;word-break:break-word;"></div>

    <label>JD 摘要</label>
    <textarea id="jts-jd" rows="3" style="width:100%;padding:6px;margin:4px 0 12px;box-sizing:border-box;">${data.jdSummary || ""}</textarea>

    <button id="jts-save-btn" style="width:100%;padding:10px;background:#059669;color:#fff;border:none;border-radius:6px;font-weight:700;cursor:pointer;">
      💾 儲存至 Google Sheet
    </button>
    ${
      data.status !== "Declined"
        ? `<button id="jts-drawer-decline-btn" type="button" style="width:100%;margin-top:8px;padding:8px;background:#fef2f2;color:#b91c1c;border:1px solid #fca5a5;border-radius:6px;font-weight:700;font-size:12px;cursor:pointer;">
            🚫 一鍵標記為 Declined（不投遞 / 婉拒）
          </button>`
        : `<div style="margin-top:8px;padding:7px 10px;background:#f1f5f9;color:#475569;border:1px solid #cbd5e1;border-radius:6px;font-size:12px;font-weight:600;text-align:center;">
            🚫 目前狀態：Declined（可從上方狀態選單還原）
          </div>`
    }
    <div id="jts-msg" style="margin-top:8px;padding-bottom:12px;font-size:12px;color:#059669;word-break:break-word;"></div>
  `;

  drawer.querySelector("#jts-close").onclick = () => {
    drawer.style.display = "none";
  };

  const drawerDeclineBtn = drawer.querySelector("#jts-drawer-decline-btn");
  if (drawerDeclineBtn) {
    drawerDeclineBtn.onclick = () => {
      quickDeclineCurrentJob(drawerDeclineBtn);
    };
  }

  wireModeSwitchBar(drawer);

  const mcpQueueBtn = drawer.querySelector("#jts-mcp-queue-btn");
  if (mcpQueueBtn) {
    mcpQueueBtn.onclick = async () => {
      const mcpMsg = drawer.querySelector("#jts-mcp-msg");
      mcpQueueBtn.disabled = true;
      mcpQueueBtn.textContent = "⏳ 存入待評分佇列中...";
      mcpMsg.textContent = "";

      try {
        const rawJd = (scrapedCache.jdText || "").trim();
        const selectedStatus =
          drawer.querySelector("#jts-status").value || "Wishlist";
        const cvVersionVal = (
          drawer.querySelector("#jts-cvVersion")?.value || ""
        ).trim();
        const appliedDateVal = (
          drawer.querySelector("#jts-appliedDate")?.value || ""
        ).trim();
        const hasExistingAppliedDate = Boolean(
          String(currentRecord?.appliedDate ?? "").trim(),
        );
        const record = {
          rowIndex: currentRecord?.rowIndex || null,
          status: selectedStatus,
          ...(cvVersionVal ? { cvVersion: cvVersionVal } : {}),
          ...(appliedDateVal
            ? { appliedDate: appliedDateVal }
            : selectedStatus === "Applied" && !hasExistingAppliedDate
              ? { appliedDate: getTodayLocalYmd() }
              : {}),
          ...(!currentRecord && effectiveOptions.coverLetter
            ? { coverLetter: effectiveOptions.coverLetter }
            : {}),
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
          jdSummary: rawJd
            ? rawJd.slice(0, 4000)
            : drawer.querySelector("#jts-jd").value,
          lastSynced: new Date().toLocaleString("zh-TW", { hour12: false }),
        };

        const res = await sendRuntimeMessage({
          type: "SAVE_JOB",
          record,
        });

        if (res?.ok) {
          drawer._jtsPrefillOptions = {};
          currentRecord = {
            ...currentRecord,
            ...record,
            rowIndex: res.rowIndex,
            tier: res.tier,
            totalScore: res.totalScore,
          };
          currentRecordUrl = normalizeJobUrl(record.link);
          sheetLookupUrl = currentRecordUrl;
          updateTriggerButtonFromRecord(currentRecord);
          refresh104ApplyModalHelperIfOpen();
          refreshYouratorApplyHelperIfOpen();
          mcpMsg.style.color = "#059669";
          mcpMsg.textContent = `✅ 已加入第 ${res.rowIndex} 列！在 Antigravity / Claude 輸入「評分未評分職缺」即可自動評分。`;
        } else {
          mcpMsg.style.color = "#dc2626";
          mcpMsg.textContent = "存入失敗: " + (res?.error || "未收到回應");
        }
      } catch (err) {
        mcpMsg.style.color = "#dc2626";
        mcpMsg.textContent = "錯誤: " + err.message;
      } finally {
        mcpQueueBtn.disabled = false;
        mcpQueueBtn.textContent = "🤖 存入待評分佇列（交給 MCP 評分）";
      }
    };
  }

  const mcpCopyCmdBtn = drawer.querySelector("#jts-mcp-copy-cmd-btn");
  if (mcpCopyCmdBtn) {
    mcpCopyCmdBtn.onclick = async () => {
      const mcpMsg = drawer.querySelector("#jts-mcp-msg");
      const cmd = `請用 job-tracker MCP 評估並更新這個職缺：${scrapedCache.link}`;
      try {
        await navigator.clipboard.writeText(cmd);
        mcpMsg.style.color = "#6d28d9";
        mcpMsg.textContent = "✅ 已複製 MCP 指令！直接貼到 Antigravity 或 Claude 即可。";
      } catch (err) {
        mcpMsg.style.color = "#dc2626";
        mcpMsg.textContent = "複製失敗: " + err.message;
      }
    };
  }

  const mcpCopyHealthBtn = drawer.querySelector("#jts-mcp-copy-health-btn");
  if (mcpCopyHealthBtn) {
    mcpCopyHealthBtn.onclick = async () => {
      const mcpMsg = drawer.querySelector("#jts-mcp-msg");
      const companyName = (
        drawer.querySelector("#jts-company")?.value ||
        scrapedCache.company ||
        ""
      ).trim();
      const targetStr = companyName
        ? `「${companyName}」（${scrapedCache.link}）`
        : scrapedCache.link;
      const cmd = `請用 job-tracker MCP 的 company_health_check 流程，幫我做 ${targetStr} 的員工視角公司體檢，並同步寫回 Google Sheet AJ 欄。`;
      try {
        await navigator.clipboard.writeText(cmd);
        mcpMsg.style.color = "#0f766e";
        mcpMsg.textContent = "✅ 已複製 MCP 公司體檢指令！直接貼到 Antigravity 或 Claude 即可。";
      } catch (err) {
        mcpMsg.style.color = "#dc2626";
        mcpMsg.textContent = "複製失敗: " + err.message;
      }
    };
  }

  const healthCopyBtn = drawer.querySelector("#jts-health-copy-btn");
  if (healthCopyBtn) {
    healthCopyBtn.onclick = async () => {
      const healthMsg = drawer.querySelector("#jts-health-msg");
      healthMsg.textContent = "";
      const origText = healthCopyBtn.textContent;
      try {
        const res = await sendRuntimeMessage({
          type: "BUILD_HEALTH_CHECK_PROMPT",
          payload: {
            company:
              drawer.querySelector("#jts-company")?.value ||
              scrapedCache.company ||
              "",
            role:
              drawer.querySelector("#jts-role")?.value ||
              scrapedCache.role ||
              "",
            location:
              drawer.querySelector("#jts-loc")?.value ||
              scrapedCache.location ||
              "",
            workMode:
              drawer.querySelector("#jts-mode")?.value ||
              scrapedCache.workMode ||
              "",
            rawSalary:
              scrapedCache.rawSalary ||
              drawer.querySelector("#jts-comp")?.value ||
              "",
            scoreCult: drawer.querySelector("#jts-s4")?.value ?? "",
            qolMod: drawer.querySelector("#jts-qol")?.value ?? "",
            jdText: scrapedCache.jdText || "",
          },
        });
        if (!res?.ok || !res.prompt) {
          throw new Error(res?.error || "無法產生體檢 Prompt");
        }
        await navigator.clipboard.writeText(res.prompt);
        healthCopyBtn.textContent = "✅ 已複製";
        healthMsg.style.color = "#059669";
        healthMsg.textContent =
          "已複製體檢 Prompt！貼到 ChatGPT / Gemini Web 查詢後，複製回覆點「⚡ 貼上解析」。";
        setTimeout(() => {
          healthCopyBtn.textContent = origText;
        }, 1500);
      } catch (err) {
        healthMsg.style.color = "#dc2626";
        healthMsg.textContent = err.message.includes("context invalidated")
          ? "擴充功能已更新，請先按 F5 重新整理此頁面！"
          : "複製失敗: " + err.message;
      }
    };
  }

  const healthPasteBtn = drawer.querySelector("#jts-health-paste-btn");
  if (healthPasteBtn) {
    healthPasteBtn.onclick = async () => {
      const healthMsg = drawer.querySelector("#jts-health-msg");
      healthMsg.textContent = "";
      let clipText = "";
      try {
        clipText = await navigator.clipboard.readText();
      } catch (err) {
        healthMsg.style.color = "#dc2626";
        healthMsg.textContent =
          "無法讀取剪貼簿（可直接 Ctrl+V 貼到下方文字框）：" + err.message;
        return;
      }
      const trimmed = String(clipText || "").trim();
      if (!trimmed) {
        healthMsg.style.color = "#dc2626";
        healthMsg.textContent = "剪貼簿目前為空，請先複製體檢回覆。";
        return;
      }

      try {
        const parsed = extractJsonFromText(trimmed);
        if (parsed && typeof parsed.companyHealth === "string" && parsed.companyHealth.trim()) {
          applyScoredToForm(drawer, {
            companyHealth: parsed.companyHealth.trim(),
            ...(parsed.scoreCult !== undefined && parsed.scoreCult !== null && parsed.scoreCult !== ""
              ? { scoreCult: parsed.scoreCult }
              : {}),
            ...(parsed.qolMod !== undefined && parsed.qolMod !== null && parsed.qolMod !== ""
              ? { qolMod: parsed.qolMod }
              : {}),
          });
          const scoreNote =
            (parsed.scoreCult !== undefined && parsed.scoreCult !== null && parsed.scoreCult !== "") ||
            (parsed.qolMod !== undefined && parsed.qolMod !== null && parsed.qolMod !== "")
              ? "（已同步校準文化 / QoL 分數）"
              : "";
          healthMsg.style.color = "#059669";
          healthMsg.textContent = `✅ 已解析並填入公司體檢${scoreNote}，確認無誤後按下方儲存至 Google Sheet。`;
          return;
        }
      } catch (_) {
        // Fallback below: allow pasting plain 5-section health check text directly
      }

      const chEl = drawer.querySelector("#jts-companyHealth");
      if (chEl) chEl.value = trimmed;
      healthMsg.style.color = "#059669";
      healthMsg.textContent =
        "✅ 已直接貼入純文字體檢內容，確認無誤後按下方儲存至 Google Sheet。";
    };
  }

  const aiBtn = drawer.querySelector("#jts-ai-btn");
  if (aiBtn) {
    aiBtn.onclick = async (e) => {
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
        }
      } catch (err) {
        msgEl.style.color = "#dc2626";
        msgEl.textContent = err.message.includes("context invalidated")
          ? "擴充功能已更新，請先按 F5 重新整理此職缺頁面！"
          : "錯誤: " + err.message;
      } finally {
        btn.disabled = false;
        btn.textContent = "✨ 用 Gemini API 快速自動分析並預填";
      }
    };
  }

  const manualBox = drawer.querySelector("#jts-manual-box");
  if (manualBox) {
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
        summaryEl.innerHTML = `<span>✅ 已複製 Prompt！複製回覆後點「貼上並解析」</span><span style="font-size:11px;opacity:0.85;">▼</span>`;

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

    manualBox.querySelector("summary").onclick = (e) => {
      if (!manualBox.open) {
        copyManualPrompt(e.currentTarget);
      }
    };

    const parseAndApplyManualText = (raw) => {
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

    drawer.querySelector("#jts-paste-apply-btn").onclick = async () => {
      const manualMsg = drawer.querySelector("#jts-manual-msg");
      let clipText = "";
      try {
        clipText = await navigator.clipboard.readText();
      } catch (err) {
        manualMsg.style.color = "#dc2626";
        manualMsg.textContent =
          "無法自動讀取剪貼簿（請手動 Ctrl+V 貼上後點解析）：" + err.message;
        const fallback = drawer.querySelector("#jts-manual-fallback");
        if (fallback) fallback.style.display = "block";
        return;
      }

      if (!clipText || !clipText.trim()) {
        manualMsg.style.color = "#dc2626";
        manualMsg.textContent = "剪貼簿目前為空，請先複製 Chatbot 回覆";
        return;
      }

      parseAndApplyManualText(clipText);
    };

    drawer.querySelector("#jts-apply-json-btn").onclick = () => {
      const raw = drawer.querySelector("#jts-manual-json").value;
      parseAndApplyManualText(raw);
    };
  }

  drawer.querySelector("#jts-save-btn").onclick = async (e) => {
    const btn = e.target;
    const msgEl = drawer.querySelector("#jts-msg");
    btn.textContent = "儲存中...";
    btn.disabled = true;
    msgEl.textContent = "";

    try {
      const selectedStatus = drawer.querySelector("#jts-status").value;
      const cvVersionVal = (
        drawer.querySelector("#jts-cvVersion")?.value || ""
      ).trim();
      const appliedDateVal = (
        drawer.querySelector("#jts-appliedDate")?.value || ""
      ).trim();
      const companyHealthVal = (
        drawer.querySelector("#jts-companyHealth")?.value || ""
      ).trim();
      const hasExistingAppliedDate = Boolean(
        String(currentRecord?.appliedDate ?? "").trim(),
      );
      const record = {
        rowIndex: currentRecord?.rowIndex || null,
        status: selectedStatus,
        ...(cvVersionVal || currentRecord?.cvVersion
          ? { cvVersion: cvVersionVal }
          : {}),
        ...(appliedDateVal
          ? { appliedDate: appliedDateVal }
          : selectedStatus === "Applied" && !hasExistingAppliedDate
            ? { appliedDate: getTodayLocalYmd() }
            : {}),
        ...(!currentRecord && effectiveOptions.coverLetter
          ? { coverLetter: effectiveOptions.coverLetter }
          : {}),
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
        ...(companyHealthVal || currentRecord?.companyHealth
          ? { companyHealth: companyHealthVal }
          : {}),
        jdSummary: drawer.querySelector("#jts-jd").value,
        lastSynced: new Date().toLocaleString("zh-TW", { hour12: false }),
      };

      const res = await sendRuntimeMessage({
        type: "SAVE_JOB",
        record,
      });
      if (res?.ok) {
        drawer._jtsPrefillOptions = {};
        currentRecord = {
          ...(currentRecord || {}),
          ...record,
          rowIndex: res.rowIndex,
          tier: res.tier,
          totalScore: res.totalScore,
        };
        currentRecordUrl = normalizeJobUrl(record.link);
        sheetLookupUrl = currentRecordUrl;
        const tierLabel = res.tier || "Saved";
        const scoreLabel =
          res.totalScore !== "" &&
          res.totalScore !== null &&
          res.totalScore !== undefined
            ? `${res.totalScore}分`
            : "-";
        updateTriggerButtonFromRecord(currentRecord);
        refresh104ApplyModalHelperIfOpen();
        refreshYouratorApplyHelperIfOpen();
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

  if (isYouratorPage()) {
    if (!isYouratorJobPage()) return null;
    if (isYouratorClosedPage()) {
      return `${getYouratorCanonicalJobUrl()}::YOURATOR_CLOSED`;
    }
    const role = extractYouratorRole(null);
    return role ? `${getYouratorCanonicalJobUrl()}::${role}` : null;
  }

  if (isLinkedInPage()) {
    const jobId = getLinkedInJobId();
    if (!jobId) return null;
    const root = getLinkedInDetailRoot();
    const detailLink = root?.querySelector(
      '.job-details-jobs-unified-top-card__job-title a[href*="/jobs/view/"], .jobs-unified-top-card__job-title a[href*="/jobs/view/"]',
    );
    if (detailLink) {
      const hrefMatch = (detailLink.getAttribute("href") || "").match(
        /\/jobs\/view\/(?:[^/]*-)?(\d+)/i,
      );
      if (hrefMatch && hrefMatch[1] !== jobId) {
        return null;
      }
    }
    const role = extractLinkedInRole(root, null);
    const hasActionOrDesc =
      hasLinkedInDescription(root) || Boolean(findLinkedInActionBar(root));
    if (role && hasActionOrDesc) {
      return `${getLinkedInCanonicalUrl()}::${role}`;
    }
    return null;
  }

  if (isGreenhousePage()) {
    if (!isGreenhouseJobDetailPage()) return null;
    const role = extractGreenhouseRole(null);
    if (role && hasGreenhouseDescription()) {
      return `${getGreenhouseCanonicalUrl()}::${role}`;
    }
    return null;
  }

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
  if (h1) return `${baseUrl}::${h1}`;

  if (is104ClosedPage()) {
    return `${baseUrl}::104_CLOSED`;
  }

  return null;
}

function is104JobStorePage() {
  return (
    window.location.hostname === "pda.104.com.tw" &&
    /^\/work\/jobstore/i.test(window.location.pathname)
  );
}

function getJobStoreTabStatus() {
  const params = new URLSearchParams(window.location.search);
  const raw = (params.get("status") || "").trim();
  if (raw === "notApply" || raw === "apply" || raw === "off") return raw;
  return "all";
}

// ==========================================
// 104 JobStore Batch Sync Mode (notApply / apply / off)
// ==========================================
const jobStoreState = {
  tabStatus: null,
  sheetLoaded: false,
  sheetLoading: false,
  sheetError: null,
  sheetJobs: [],
  sheetByUrl: new Map(),
  sheetByName: new Map(),
  collectedJobs: new Map(), // dedupeKey -> job meta
  jdCache: new Map(), // jobId -> fetched detail
  selectedKeys: new Set(),
  filterMode: "notInSheet", // "notInSheet" | "all"
  chunkSize: 5,
  chunks: [], // [{ index, items, parsedMap, parsedList, rawText, upserted, error }]
  isFetchingJds: false,
  fetchProgress: { done: 0, total: 0, errors: 0 },
  totalReportedCount: 0,
  autoCollecting: false,
  tabSwitchedAt: 0,
  lastPollAt: 0,
};

function resetJobStoreTabState(newStatus) {
  jobStoreState.tabStatus = newStatus;
  jobStoreState.collectedJobs = new Map();
  jobStoreState.selectedKeys = new Set();
  jobStoreState.chunks = [];
  jobStoreState.totalReportedCount = 0;
  jobStoreState.autoCollecting = false;
  jobStoreState.tabSwitchedAt = Date.now();
}

function indexSheetJobs(jobs) {
  jobStoreState.sheetJobs = Array.isArray(jobs) ? jobs : [];
  jobStoreState.sheetByUrl = new Map();
  jobStoreState.sheetByName = new Map();
  for (const j of jobStoreState.sheetJobs) {
    const normUrl = normalizeJobUrl(j.normalizedUrl || j.link || "");
    if (normUrl && !jobStoreState.sheetByUrl.has(normUrl)) {
      jobStoreState.sheetByUrl.set(normUrl, j);
    }
    const co = (j.company || "").trim().toLowerCase();
    const role = (j.role || "").trim().toLowerCase();
    if (co && role) {
      const nk = `${co}::${role}`;
      if (!jobStoreState.sheetByName.has(nk)) {
        jobStoreState.sheetByName.set(nk, j);
      }
    }
  }
}

function findSheetMatch(job) {
  if (!job) return null;
  const normUrl = normalizeJobUrl(job.link || "");
  if (normUrl && jobStoreState.sheetByUrl.has(normUrl)) {
    return jobStoreState.sheetByUrl.get(normUrl);
  }
  const co = (job.company || "").trim().toLowerCase();
  const role = (job.role || "").trim().toLowerCase();
  if (co && role) {
    const nk = `${co}::${role}`;
    if (jobStoreState.sheetByName.has(nk)) {
      return jobStoreState.sheetByName.get(nk);
    }
  }
  return null;
}

async function refreshSheetJobsCache() {
  if (jobStoreState.sheetLoading) return;
  jobStoreState.sheetLoading = true;
  jobStoreState.sheetError = null;
  try {
    const res = await sendRuntimeMessage({ type: "LIST_JOBS" });
    if (res?.ok && Array.isArray(res.jobs)) {
      indexSheetJobs(res.jobs);
      jobStoreState.sheetLoaded = true;
    } else {
      jobStoreState.sheetError =
        res?.error ||
        "讀取 Sheet 清單失敗（請確認已重新部署最新版 code.gs）";
    }
  } catch (err) {
    jobStoreState.sheetError = err.message;
  } finally {
    jobStoreState.sheetLoading = false;
  }
}

function parseJobStoreTotalCount() {
  // Match 104's toolbar label like "共53筆(最多200筆, 每筆保留1年)" using textContent (no layout reflow)
  const raw = document.body?.textContent || "";
  const strict = raw.match(/共\s*(\d+)\s*筆\s*[（(]\s*最多/);
  if (strict) return Number(strict[1]);
  return 0;
}

function findJobRowContainer(checkboxEl) {
  if (!checkboxEl || checkboxEl.closest("#jts-batch-drawer, #jts-drawer")) {
    return null;
  }
  let node = checkboxEl.parentElement;
  let best = node;
  let depth = 0;
  while (node && node !== document.body && depth < 10) {
    if (node.id === "jts-batch-drawer" || node.id === "jts-drawer") return null;
    const cbCount = node.querySelectorAll('input[type="checkbox"]').length;
    if (cbCount > 1) break;
    best = node;
    node = node.parentElement;
    depth++;
  }
  return best;
}

function parseJobStoreRow(rowEl) {
  if (!rowEl || rowEl.closest("#jts-batch-drawer, #jts-drawer")) return null;
  const rawText = (rowEl.innerText || "").trim();
  if (!rawText) return null;

  // Skip the toolbar header row ("移動至 | 刪除 ... 共50筆")
  if (
    (/移動至/.test(rawText) && /刪除/.test(rawText)) ||
    /最多\d+筆/.test(rawText)
  ) {
    return null;
  }

  let jobId = "";
  let link = "";
  let role = "";
  let company = "";

  const jobAnchor = rowEl.querySelector('a[href*="/job/"]');
  if (jobAnchor) {
    const href = jobAnchor.getAttribute("href") || jobAnchor.href || "";
    const idMatch = href.match(/\/job\/([a-zA-Z0-9]+)/);
    if (idMatch) {
      jobId = idMatch[1];
      link = `https://www.104.com.tw/job/${jobId}`;
    }
    role = (jobAnchor.innerText || "").trim();
  }

  const isClosedRow = /已關閉/.test(rawText);
  const currentTab = jobStoreState.tabStatus || getJobStoreTabStatus();
  if (currentTab === "off" && !isClosedRow) return null;
  if (currentTab === "notApply" && (isClosedRow || !jobId)) return null;
  if (currentTab === "apply" && (isClosedRow || !jobId)) return null;
  if (!jobId && !isClosedRow) return null;

  const companyAnchor = rowEl.querySelector('a[href*="/company/"]');
  if (companyAnchor) {
    company = (companyAnchor.innerText || "").trim();
  }

  // Fallback text parsing (especially important for status=off where <a> tags are removed)
  const lines = rawText
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter(
      (l) =>
        !/^\d{1,2}\/\d{1,2}$/.test(l) &&
        !/^(已關閉|查看相似工作|應徵|已應徵|移動至|刪除|主動應徵)$/.test(l) &&
        !/^(✓|🆕|☁️)/.test(l) &&
        !/小時前|天內|徵才行為活躍|人應徵|未建檔|Tier [SABC]/.test(l),
    );

  if (!role && lines.length >= 1) role = lines[0];
  if (!company && lines.length >= 2) company = lines[1];

  // Clean out any injected badge text from role if present
  role = role
    .replace(/\s*(✓\s*(?:Tier\s*[SABC]|Saved)[^\n]*|🆕\s*未建檔)$/i, "")
    .trim();

  if (!role && !jobId) return null;

  const metaLine =
    lines.find((l) => /待遇|月薪|年薪|時薪|面議|市|縣|區|年以上|經歷不拘/.test(l)) ||
    "";
  let rawSalary = "";
  let location = "";
  if (metaLine) {
    const parts = metaLine
      .split(/[｜|]/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const p of parts) {
      if (!rawSalary && /待遇|月薪|年薪|時薪|面議/.test(p)) rawSalary = p;
      else if (!location && /[市縣區鄉鎮]/.test(p)) location = p;
    }
  }

  const dateMatch = rawText.match(/\b(\d{1,2}\/\d{1,2})\b/);
  const savedDate = dateMatch ? dateMatch[1] : "";

  const dedupeKey = link
    ? normalizeJobUrl(link)
    : `${company.toLowerCase()}::${role.toLowerCase()}`;

  return {
    dedupeKey,
    jobId,
    link,
    role,
    company,
    rawSalary,
    location,
    savedDate,
    rowEl,
    titleAnchorEl: jobAnchor || null,
  };
}

function scrapeJobStoreVisibleRows() {
  const checkboxes = [...document.querySelectorAll('input[type="checkbox"]')];
  const rows = [];
  const seenRowEls = new Set();

  for (const cb of checkboxes) {
    if (cb.closest("#jts-batch-drawer, #jts-drawer")) continue;
    const rowEl = findJobRowContainer(cb);
    if (!rowEl || seenRowEls.has(rowEl)) continue;
    seenRowEls.add(rowEl);
    const parsed = parseJobStoreRow(rowEl);
    if (parsed) rows.push(parsed);
  }
  return rows;
}

function syncJobStoreVisibleData() {
  const visible = scrapeJobStoreVisibleRows();
  for (const item of visible) {
    const prev = jobStoreState.collectedJobs.get(item.dedupeKey);
    jobStoreState.collectedJobs.set(item.dedupeKey, {
      ...(prev || {}),
      ...item,
    });
  }
  const reported = parseJobStoreTotalCount();
  if (reported > 0) {
    jobStoreState.totalReportedCount = reported;
  }

  // Render inline badges next to each visible job row
  if (jobStoreState.sheetLoaded) {
    for (const item of visible) {
      renderJobStoreInlineBadge(item);
    }
  }
  updateJobStoreTriggerButton();
}

function renderJobStoreInlineBadge(item) {
  if (!item.rowEl || item.rowEl.closest("#jts-batch-drawer, #jts-drawer")) {
    return;
  }
  const match = findSheetMatch(item);
  let text = "🆕 未建檔";
  let bg = "#eff6ff";
  let color = "#1d4ed8";

  if (match) {
    const scoreTxt =
      match.totalScore !== "" &&
      match.totalScore !== null &&
      match.totalScore !== undefined
        ? `${match.totalScore}分`
        : "-";
    const tierTxt = match.tier || "Saved";
    const tab = jobStoreState.tabStatus || getJobStoreTabStatus();
    const isExpectedStatus =
      (tab === "notApply" && match.status === "Wishlist") ||
      (tab === "apply" && match.status === "Applied") ||
      (tab === "off" && match.status === "Closed");
    const statusTxt =
      match.status && !isExpectedStatus ? ` · ${match.status}` : "";

    if (isRecordUnscored(match)) {
      text = `🤖 待 MCP 評分${statusTxt}`;
      bg = "#f3e8ff";
      color = "#6d28d9";
    } else {
      text = `✓ ${tierTxt} (${scoreTxt})${statusTxt}`;

      if (match.status === "Closed" || match.status === "Declined") {
        bg = "#e2e8f0";
        color = "#475569";
      } else if (match.tier === "Tier S") {
        bg = "#fef3c7";
        color = "#92400e";
      } else if (match.tier === "Tier A") {
        bg = "#dcfce7";
        color = "#166534";
      } else if (match.tier === "Tier C") {
        bg = "#fee2e2";
        color = "#991b1b";
      } else {
        bg = "#f1f5f9";
        color = "#334155";
      }
    }
  }

  let badge = item.rowEl.querySelector(".jts-row-badge");
  if (!badge) {
    badge = document.createElement("span");
    badge.className = "jts-row-badge";
    Object.assign(badge.style, {
      display: "inline-block",
      marginLeft: "8px",
      padding: "2px 7px",
      borderRadius: "999px",
      fontSize: "11px",
      fontWeight: "600",
      verticalAlign: "middle",
      lineHeight: "1.4",
    });
    if (item.titleAnchorEl && item.titleAnchorEl.parentElement) {
      item.titleAnchorEl.insertAdjacentElement("afterend", badge);
    } else {
      item.rowEl.appendChild(badge);
    }
  }

  if (badge.textContent !== text) {
    badge.textContent = text;
    badge.style.background = bg;
    badge.style.color = color;
  }
}

function getJobStoreActionCounts() {
  const all = [...jobStoreState.collectedJobs.values()];
  let notInSheet = 0;
  let needCloseSync = 0;
  let needApplySync = 0;
  for (const job of all) {
    const m = findSheetMatch(job);
    if (!m) {
      notInSheet++;
    } else {
      if (m.status !== "Closed" && m.status !== "Declined") needCloseSync++;
      if (!m.status || m.status === "Wishlist") needApplySync++;
    }
  }
  return { total: all.length, notInSheet, needCloseSync, needApplySync };
}

function updateJobStoreTriggerButton() {
  let btn = document.getElementById("jts-batch-trigger-btn");
  if (!btn) {
    btn = document.createElement("button");
    btn.id = "jts-batch-trigger-btn";
    Object.assign(btn.style, {
      position: "fixed",
      bottom: "116px",
      right: "20px",
      zIndex: "99998",
      padding: "10px 16px",
      borderRadius: "999px",
      border: "none",
      background: "#1E3A8A",
      color: "#fff",
      fontWeight: "700",
      fontSize: "13px",
      cursor: "pointer",
      boxShadow: "0 4px 14px rgba(30, 58, 138, 0.35)",
      fontFamily: "sans-serif",
    });
    btn.onclick = () => openJobStoreBatchDrawer();
    document.body.appendChild(btn);
  }

  const tab = jobStoreState.tabStatus || getJobStoreTabStatus();
  const counts = getJobStoreActionCounts();

  if (jobStoreState.sheetLoading) {
    btn.textContent = "⏳ 讀取 Sheet 清單...";
    btn.style.background = "#475569";
    return;
  }

  if (tab === "off") {
    btn.textContent = `🧹 Sync Closed (${counts.needCloseSync})`;
    btn.style.background = counts.needCloseSync > 0 ? "#b45309" : "#475569";
  } else if (tab === "apply") {
    btn.textContent = `✅ Sync Applied (${counts.needApplySync})`;
    btn.style.background = counts.needApplySync > 0 ? "#059669" : "#475569";
  } else if (currentWorkMode === "mcp") {
    btn.textContent =
      counts.notInSheet > 0
        ? `🤖 MCP Sync (${counts.notInSheet} new)`
        : `🤖 MCP Sync (${counts.total} jobs)`;
    btn.style.background = counts.notInSheet > 0 ? "#7c3aed" : "#059669";
  } else {
    btn.textContent =
      counts.notInSheet > 0
        ? `⚡ Batch Sync (${counts.notInSheet} new)`
        : `⚡ Batch Sync (${counts.total} jobs)`;
    btn.style.background = counts.notInSheet > 0 ? "#1E3A8A" : "#059669";
  }
}

function advanceJobStoreToNextPage() {
  // 1) Try <select> page selector (e.g. "第 1 / 3 頁")
  const selects = [...document.querySelectorAll("select")].filter(
    (s) => !s.closest("#jts-batch-drawer, #jts-drawer"),
  );
  for (const sel of selects) {
    const optText = sel.options?.[sel.selectedIndex]?.text || "";
    if (/頁|page/i.test(optText) && sel.selectedIndex < sel.options.length - 1) {
      sel.selectedIndex += 1;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
  }

  // 2) Try explicit "Next" button/link
  const nextBtn = [...document.querySelectorAll("button, a, li")].find((el) => {
    if (el.closest("#jts-batch-drawer, #jts-drawer")) return false;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
    const cls = String(el.className || "");
    if (/\bdisabled\b|is-disabled/i.test(cls)) return false;
    const txt = (el.textContent || "").trim();
    const aria = (el.getAttribute("aria-label") || "").trim();
    return (
      txt === "下一頁" ||
      txt === "›" ||
      txt === ">" ||
      /next/i.test(aria) ||
      /下一頁/.test(aria) ||
      /page-next|pagination.*next/i.test(cls)
    );
  });
  if (nextBtn) {
    nextBtn.click();
    return true;
  }

  // 3) Try active numeric page button -> click N+1 sibling
  const activePageEl = [
    ...document.querySelectorAll(
      'button.active, a.active, li.active, [aria-current="page"]',
    ),
  ].find((el) => {
    if (el.closest("#jts-batch-drawer, #jts-drawer")) return false;
    return /^\d+$/.test((el.textContent || "").trim());
  });
  if (activePageEl && activePageEl.parentElement) {
    const nextNum = String(Number(activePageEl.textContent.trim()) + 1);
    const parentScope =
      activePageEl.closest("nav, ul, [class*='pag']") ||
      activePageEl.parentElement;
    const targetBtn = [...parentScope.querySelectorAll("button, a, li")].find(
      (el) => (el.textContent || "").trim() === nextNum,
    );
    if (targetBtn) {
      targetBtn.click();
      return true;
    }
  }

  return false;
}

async function autoCollectAllJobStorePages(onProgress) {
  if (jobStoreState.autoCollecting) return;
  jobStoreState.autoCollecting = true;
  try {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    syncJobStoreVisibleData();
    if (onProgress) onProgress();

    // First try gentle scroll-to-bottom loop (supports infinite-scroll / lazy load)
    let stagnantRounds = 0;
    while (stagnantRounds < 2) {
      const before = jobStoreState.collectedJobs.size;
      if (
        jobStoreState.totalReportedCount > 0 &&
        before >= jobStoreState.totalReportedCount
      ) {
        break;
      }
      window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" });
      await sleep(700);
      syncJobStoreVisibleData();
      if (onProgress) onProgress();
      if (jobStoreState.collectedJobs.size === before) {
        stagnantRounds++;
      } else {
        stagnantRounds = 0;
      }
    }

    // If still fewer than reported total, advance pagination up to 15 pages
    let pageHops = 0;
    while (
      pageHops < 15 &&
      (jobStoreState.totalReportedCount === 0 ||
        jobStoreState.collectedJobs.size < jobStoreState.totalReportedCount)
    ) {
      const beforeKeys = [...scrapeJobStoreVisibleRows()]
        .map((r) => r.dedupeKey)
        .join("|");
      const advanced = advanceJobStoreToNextPage();
      if (!advanced) break;
      pageHops++;

      // Wait up to 3.5s for rows to change
      let changed = false;
      for (let t = 0; t < 14; t++) {
        await sleep(250);
        const afterKeys = [...scrapeJobStoreVisibleRows()]
          .map((r) => r.dedupeKey)
          .join("|");
        if (afterKeys && afterKeys !== beforeKeys) {
          changed = true;
          break;
        }
      }
      syncJobStoreVisibleData();
      if (onProgress) onProgress();
      if (!changed) break;
    }

    window.scrollTo({ top: 0, behavior: "smooth" });
  } finally {
    jobStoreState.autoCollecting = false;
    if (onProgress) onProgress();
  }
}

function getFilteredJobStoreJobs() {
  const all = [...jobStoreState.collectedJobs.values()];
  if (jobStoreState.filterMode === "notInSheet") {
    return all.filter((j) => !findSheetMatch(j));
  }
  return all;
}

function initDefaultSelection() {
  const filtered = getFilteredJobStoreJobs();
  jobStoreState.selectedKeys = new Set(
    filtered.filter((j) => j.jobId).map((j) => j.dedupeKey),
  );
}

async function openJobStoreBatchDrawer() {
  ensureJtsDrawerStyles();
  let drawer = document.getElementById("jts-batch-drawer");
  if (!drawer) {
    drawer = document.createElement("div");
    drawer.id = "jts-batch-drawer";
    Object.assign(drawer.style, {
      position: "fixed",
      top: "0",
      right: "0",
      width: "520px",
      maxWidth: "96vw",
      height: "100vh",
      background: "#fff",
      boxShadow: "-6px 0 28px rgba(15,23,42,0.22)",
      zIndex: "100001",
      padding: "16px",
      boxSizing: "border-box",
      overflowY: "auto",
      fontFamily: "sans-serif",
      fontSize: "13px",
      color: "#1e293b",
    });
    document.body.appendChild(drawer);
  }
  drawer.style.display = "block";
  drawer.innerHTML = `<div style="padding:24px;color:#475569;">⏳ 正在同步 Google Sheet 清單與 104 儲存職缺...</div>`;

  await loadWorkMode();
  await refreshSheetJobsCache();
  syncJobStoreVisibleData();
  if (jobStoreState.selectedKeys.size === 0) {
    initDefaultSelection();
  }
  renderJobStoreBatchDrawer(drawer);
}

function buildRecordFromBatchItem(baseJob, scored) {
  const match = findSheetMatch(baseJob);
  const workMode = ["Onsite", "Hybrid", "Remote"].includes(scored.workMode)
    ? scored.workMode
    : baseJob.workMode || "Onsite";
  const companyHealthVal = String(scored.companyHealth || "").trim();

  return {
    rowIndex: match?.rowIndex || null,
    status: match?.status || "Wishlist",
    region: "TW",
    visa: "Local (TW)",
    source: "104",
    link: baseJob.link,
    company: baseJob.company,
    role: baseJob.role,
    location: baseJob.location || "",
    workMode,
    comp: String(scored.comp || baseJob.rawSalary || "").trim(),
    techStack: String(scored.techStack || "").trim(),
    mustHaveMatch: String(scored.mustHaveMatch || "").trim(),
    niceToHaveMatch: String(scored.niceToHaveMatch || "").trim(),
    redFlags: String(scored.redFlags || "").trim(),
    cvAction: String(scored.cvAction || "").trim(),
    scoreComp: Number(scored.scoreComp),
    scoreTech: Number(scored.scoreTech),
    scoreLoc: Number(scored.scoreLoc),
    scoreCult: Number(scored.scoreCult),
    qolMod: Number(scored.qolMod) || 0,
    jdSummary: String(scored.jdSummary || "").trim(),
    notes: String(scored.notes || "").trim(),
    ...(companyHealthVal ? { companyHealth: companyHealthVal } : {}),
    lastSynced: new Date().toLocaleString("zh-TW", { hour12: false }),
  };
}

async function fetchJdsForSelectedAndChunk(drawer) {
  const selectedJobs = [...jobStoreState.collectedJobs.values()].filter(
    (j) => jobStoreState.selectedKeys.has(j.dedupeKey) && j.jobId,
  );
  if (selectedJobs.length === 0) return;

  jobStoreState.isFetchingJds = true;
  jobStoreState.fetchProgress = {
    done: 0,
    total: selectedJobs.length,
    errors: 0,
  };
  renderJobStoreBatchDrawer(drawer);

  const enriched = new Array(selectedJobs.length);
  const concurrency = 3;
  let cursor = 0;

  async function worker() {
    while (cursor < selectedJobs.length) {
      const idx = cursor++;
      const job = selectedJobs[idx];
      try {
        let detail = jobStoreState.jdCache.get(job.jobId);
        if (!detail) {
          const res = await sendRuntimeMessage({
            type: "FETCH_104_JD",
            jobId: job.jobId,
          });
          if (res?.ok && res.detail) {
            detail = res.detail;
            jobStoreState.jdCache.set(job.jobId, detail);
          } else {
            jobStoreState.fetchProgress.errors++;
            detail = {
              jobId: job.jobId,
              link: job.link,
              company: job.company,
              role: job.role,
              rawSalary: job.rawSalary,
              location: job.location,
              workMode: "Onsite",
              jdCompact: `(無法自動抓取 JD: ${res?.error || "未知錯誤"})`,
            };
          }
          await new Promise((r) => setTimeout(r, 140));
        }
        enriched[idx] = {
          ...job,
          ...detail,
          company: detail.company || job.company,
          role: detail.role || job.role,
          rawSalary: detail.rawSalary || job.rawSalary,
          location: detail.location || job.location,
        };
      } finally {
        jobStoreState.fetchProgress.done++;
        const progEl = drawer.querySelector("#jts-fetch-progress");
        if (progEl) {
          progEl.textContent = `⏳ 正在抓取 JD (${jobStoreState.fetchProgress.done} / ${jobStoreState.fetchProgress.total})${jobStoreState.fetchProgress.errors ? ` · 失敗 ${jobStoreState.fetchProgress.errors}` : ""}`;
        }
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, selectedJobs.length) }, () =>
      worker(),
    ),
  );

  // Split into chunks of jobStoreState.chunkSize
  const size = Number(jobStoreState.chunkSize) || 5;
  const chunks = [];
  for (let i = 0; i < enriched.length; i += size) {
    const slice = enriched.slice(i, i + size).map((job, localIdx) => ({
      ...job,
      id: localIdx + 1,
    }));
    chunks.push({
      index: chunks.length,
      startNum: i + 1,
      endNum: i + slice.length,
      items: slice,
      rawText: "",
      parsedRecords: null,
      missingIds: [],
      upserted: false,
      upsertMsg: "",
      error: "",
    });
  }

  jobStoreState.chunks = chunks;
  jobStoreState.isFetchingJds = false;
  renderJobStoreBatchDrawer(drawer);
}

function parseChunkJsonResponse(chunk, rawText) {
  chunk.rawText = rawText;
  chunk.error = "";
  chunk.parsedRecords = null;
  chunk.missingIds = [];

  try {
    const arr = extractJsonArrayFromText(rawText);
    const byId = new Map();
    for (const item of arr) {
      if (item && typeof item === "object" && item.id !== undefined) {
        byId.set(Number(item.id), item);
      }
    }

    const records = [];
    const missingIds = [];
    for (const baseJob of chunk.items) {
      const scored = byId.get(baseJob.id);
      if (!scored) {
        missingIds.push(baseJob.id);
        continue;
      }
      records.push({
        id: baseJob.id,
        record: buildRecordFromBatchItem(baseJob, scored),
        preview: computePreviewScoreAndTier(scored),
        isUpdate: Boolean(findSheetMatch(baseJob)),
      });
    }

    if (records.length === 0) {
      throw new Error("沒有任何項目的 id 與此 Chunk 對應，請確認是否貼錯 Chunk。");
    }

    chunk.parsedRecords = records;
    chunk.missingIds = missingIds;
    chunk.upserted = false;
  } catch (err) {
    chunk.error = err.message;
  }
}

function renderJobStoreStatusSyncMode(drawer, tab) {
  const isOff = tab === "off";
  const targetStatus = isOff ? "Closed" : "Applied";
  const todayIso = new Date().toISOString().slice(0, 10);

  const all = [...jobStoreState.collectedJobs.values()];
  const matched = all
    .map((job) => ({ job, sheet: findSheetMatch(job) }))
    .filter(({ sheet }) => {
      if (!sheet) return false;
      if (isOff) return sheet.status !== "Closed" && sheet.status !== "Declined";
      return !sheet.status || sheet.status === "Wishlist";
    });

  const needsMore =
    jobStoreState.totalReportedCount > jobStoreState.collectedJobs.size;

  drawer.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #e2e8f0;padding-bottom:10px;margin-bottom:10px;">
      <strong style="font-size:15px;color:#1E3A8A;">${isOff ? "🧹 批次同步「已關閉」→ Closed" : "✅ 批次同步「已應徵」→ Applied"}</strong>
      <button id="jts-batch-close" style="border:none;background:none;font-size:18px;cursor:pointer;">✕</button>
    </div>

    ${jobStoreState.sheetError ? `<div style="background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;padding:8px;border-radius:6px;margin-bottom:10px;font-size:12px;">⚠️ ${escapeHtml(jobStoreState.sheetError)}</div>` : ""}

    <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px;margin-bottom:10px;font-size:12px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
      <span>已掃描 <b>${all.length}</b>${jobStoreState.totalReportedCount ? ` / 共 ${jobStoreState.totalReportedCount}` : ""} 筆 · 需更新 <b>${matched.length}</b> 筆</span>
      <div style="display:flex;gap:6px;">
        ${needsMore ? `<button id="jts-collect-all-btn" style="padding:4px 8px;background:#0f172a;color:#fff;border:none;border-radius:4px;font-size:11px;cursor:pointer;" ${jobStoreState.autoCollecting ? "disabled" : ""}>${jobStoreState.autoCollecting ? "⏳ 載入中..." : `📜 載入全部 (${all.length}/${jobStoreState.totalReportedCount})`}</button>` : ""}
        <button id="jts-refresh-sheet-btn" style="padding:4px 8px;background:#e2e8f0;color:#1e293b;border:none;border-radius:4px;font-size:11px;cursor:pointer;">🔄 重讀 Sheet</button>
      </div>
    </div>

    ${
      matched.length === 0
        ? `<div style="padding:20px;text-align:center;color:#64748b;background:#f8fafc;border-radius:6px;">目前沒有需要更新為 <b>${targetStatus}</b> 的 Sheet 紀錄 🎉</div>`
        : `
          <div style="max-height:52vh;overflow-y:auto;border:1px solid #e2e8f0;border-radius:6px;margin-bottom:12px;">
            ${matched
              .map(
                ({ job, sheet }, idx) => `
              <label style="display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border-bottom:1px solid #f1f5f9;cursor:pointer;">
                <input type="checkbox" class="jts-status-chk" data-idx="${idx}" ${!isOff || sheet.status === "Wishlist" ? "checked" : ""} style="margin-top:3px;" />
                <div style="flex:1;min-width:0;">
                  <div style="font-weight:600;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(job.role)}</div>
                  <div style="font-size:11px;color:#64748b;">${escapeHtml(job.company)} · 第 ${sheet.rowIndex} 列 (${escapeHtml(sheet.tier || "-")})</div>
                  <div style="font-size:11px;margin-top:2px;">
                    <span style="background:#f1f5f9;padding:1px 6px;border-radius:4px;">${escapeHtml(sheet.status || "空")}</span>
                    → <span style="background:${isOff ? "#fef3c7" : "#dcfce7"};color:${isOff ? "#92400e" : "#166534"};padding:1px 6px;border-radius:4px;font-weight:600;">${targetStatus}</span>
                  </div>
                </div>
              </label>`,
              )
              .join("")}
          </div>
          <button id="jts-run-status-sync-btn" style="width:100%;padding:10px;background:${isOff ? "#b45309" : "#059669"};color:#fff;border:none;border-radius:6px;font-weight:700;cursor:pointer;">
            ⚡ 批次更新勾選項目為 ${targetStatus}
          </button>
        `
    }
    <div id="jts-status-sync-msg" style="margin-top:10px;font-size:12px;word-break:break-word;"></div>
  `;

  drawer.querySelector("#jts-batch-close").onclick = () => {
    drawer.style.display = "none";
  };

  drawer.querySelector("#jts-refresh-sheet-btn").onclick = async () => {
    const btn = drawer.querySelector("#jts-refresh-sheet-btn");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ 讀取中...";
    }
    await refreshSheetJobsCache();
    syncJobStoreVisibleData();
    initDefaultSelection();
    renderJobStoreBatchDrawer(drawer);
  };

  const collectBtn = drawer.querySelector("#jts-collect-all-btn");
  if (collectBtn) {
    collectBtn.onclick = async () => {
      await autoCollectAllJobStorePages(() => renderJobStoreBatchDrawer(drawer));
    };
  }

  const runBtn = drawer.querySelector("#jts-run-status-sync-btn");
  if (runBtn) {
    runBtn.onclick = async () => {
      const msgEl = drawer.querySelector("#jts-status-sync-msg");
      const checkedIndices = [
        ...drawer.querySelectorAll(".jts-status-chk:checked"),
      ].map((el) => Number(el.dataset.idx));

      if (checkedIndices.length === 0) {
        msgEl.style.color = "#dc2626";
        msgEl.textContent = "請至少勾選一筆職缺。";
        return;
      }

      runBtn.disabled = true;
      runBtn.textContent = `⏳ 更新中 (${checkedIndices.length} 筆)...`;
      msgEl.textContent = "";

      const updates = checkedIndices.map((idx) => {
        const { job, sheet } = matched[idx];
        return {
          rowIndex: sheet.rowIndex,
          link: job.link || sheet.link,
          company: job.company || sheet.company,
          role: job.role || sheet.role,
          status: targetStatus,
          ...(targetStatus === "Applied" ? { appliedDate: todayIso } : {}),
        };
      });

      const res = await sendRuntimeMessage({
        type: "BATCH_UPDATE_STATUS",
        updates,
      });

      if (res?.ok) {
        await refreshSheetJobsCache();
        syncJobStoreVisibleData();
        renderJobStoreBatchDrawer(drawer);
        const newMsgEl = drawer.querySelector("#jts-status-sync-msg");
        if (newMsgEl) {
          newMsgEl.style.color =
            res.errors && res.errors.length ? "#b45309" : "#059669";
          newMsgEl.textContent =
            `✅ 成功更新 ${res.updated} 筆為 ${targetStatus}` +
            (res.errors?.length ? `（部分錯誤：${res.errors.join("; ")}）` : "");
        }
      } else {
        runBtn.disabled = false;
        runBtn.textContent = `⚡ 批次更新勾選項目為 ${targetStatus}`;
        msgEl.style.color = "#dc2626";
        msgEl.textContent = "更新失敗：" + (res?.error || "未知錯誤");
      }
    };
  }
}

function renderJobStoreBatchDrawer(drawer) {
  const tab = jobStoreState.tabStatus || getJobStoreTabStatus();
  if (tab === "off" || tab === "apply") {
    renderJobStoreStatusSyncMode(drawer, tab);
    return;
  }

  const allJobs = [...jobStoreState.collectedJobs.values()];
  const notInSheetCount = allJobs.filter((j) => !findSheetMatch(j)).length;
  const inSheetCount = allJobs.length - notInSheetCount;
  const filteredJobs = getFilteredJobStoreJobs();
  const selectedCount = filteredJobs.filter((j) =>
    jobStoreState.selectedKeys.has(j.dedupeKey),
  ).length;
  const needsMore =
    jobStoreState.totalReportedCount > jobStoreState.collectedJobs.size;

  const totalParsedReady = jobStoreState.chunks
    .filter((c) => c.parsedRecords && !c.upserted)
    .reduce((acc, c) => acc + c.parsedRecords.length, 0);

  const isMcpBatch = currentWorkMode === "mcp";

  drawer.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #e2e8f0;padding-bottom:10px;margin-bottom:10px;">
      <strong style="font-size:15px;color:${isMcpBatch ? "#6d28d9" : "#1E3A8A"};">${isMcpBatch ? "🤖 104 批次同步至 MCP 佇列" : "⚡ 104 批次評分與 Upsert"}</strong>
      <button id="jts-batch-close" style="border:none;background:none;font-size:18px;cursor:pointer;">✕</button>
    </div>

    ${renderModeSwitchBar(["manual", "mcp"])}

    ${jobStoreState.sheetError ? `<div style="background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;padding:8px;border-radius:6px;margin-bottom:10px;font-size:12px;">⚠️ ${escapeHtml(jobStoreState.sheetError)}</div>` : ""}

    <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:9px 10px;margin-bottom:10px;font-size:12px;display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
      <span>已掃描 <b>${allJobs.length}</b>${jobStoreState.totalReportedCount ? ` / ${jobStoreState.totalReportedCount}` : ""} · 🆕 未建檔 <b>${notInSheetCount}</b> · ✓ 已存在 <b>${inSheetCount}</b></span>
      <div style="display:flex;gap:6px;">
        ${needsMore ? `<button id="jts-collect-all-btn" style="padding:4px 8px;background:#0f172a;color:#fff;border:none;border-radius:4px;font-size:11px;cursor:pointer;" ${jobStoreState.autoCollecting ? "disabled" : ""}>${jobStoreState.autoCollecting ? "⏳ 載入中..." : `📜 載入全部 (${allJobs.length}/${jobStoreState.totalReportedCount})`}</button>` : ""}
        <button id="jts-refresh-sheet-btn" style="padding:4px 8px;background:#e2e8f0;color:#1e293b;border:none;border-radius:4px;font-size:11px;cursor:pointer;">🔄 重讀 Sheet</button>
      </div>
    </div>

    <div style="display:flex;gap:6px;align-items:center;margin-bottom:8px;flex-wrap:wrap;">
      <button id="jts-filter-new" style="flex:1;padding:6px 8px;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer;border:1px solid ${jobStoreState.filterMode === "notInSheet" ? "#1E3A8A" : "#cbd5e1"};background:${jobStoreState.filterMode === "notInSheet" ? "#1E3A8A" : "#fff"};color:${jobStoreState.filterMode === "notInSheet" ? "#fff" : "#334155"};">
        🆕 僅未在 Sheet (${notInSheetCount})
      </button>
      <button id="jts-filter-all" style="flex:1;padding:6px 8px;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer;border:1px solid ${jobStoreState.filterMode === "all" ? "#1E3A8A" : "#cbd5e1"};background:${jobStoreState.filterMode === "all" ? "#1E3A8A" : "#fff"};color:${jobStoreState.filterMode === "all" ? "#fff" : "#334155"};">
        📋 全部未應徵 (${allJobs.length})
      </button>
      ${
        isMcpBatch
          ? ""
          : `<select id="jts-chunk-size" title="每組筆數" style="padding:6px;border-radius:6px;border:1px solid #cbd5e1;font-size:12px;">
              <option value="5" ${jobStoreState.chunkSize === 5 ? "selected" : ""}>5 筆/組 (推薦)</option>
              <option value="8" ${jobStoreState.chunkSize === 8 ? "selected" : ""}>8 筆/組</option>
              <option value="10" ${jobStoreState.chunkSize === 10 ? "selected" : ""}>10 筆/組</option>
            </select>`
      }
    </div>

    <details ${jobStoreState.chunks.length === 0 || isMcpBatch ? "open" : ""} style="border:1px solid #e2e8f0;border-radius:6px;margin-bottom:10px;background:#fff;">
      <summary style="padding:8px 10px;background:#f1f5f9;cursor:pointer;font-weight:600;font-size:12px;display:flex;justify-content:space-between;align-items:center;">
        <span>步驟 1：勾選職缺（已選 ${selectedCount} / ${filteredJobs.length} 筆）</span>
        <span style="font-size:11px;color:#64748b;">展開 / 收合</span>
      </summary>
      <div style="padding:6px 10px;border-bottom:1px solid #f1f5f9;display:flex;gap:8px;">
        <button id="jts-select-all" style="padding:3px 8px;font-size:11px;border:1px solid #cbd5e1;background:#fff;border-radius:4px;cursor:pointer;">全選</button>
        <button id="jts-select-none" style="padding:3px 8px;font-size:11px;border:1px solid #cbd5e1;background:#fff;border-radius:4px;cursor:pointer;">全不選</button>
      </div>
      <div style="max-height:200px;overflow-y:auto;">
        ${
          filteredJobs.length === 0
            ? `<div style="padding:14px;text-align:center;color:#64748b;font-size:12px;">此篩選條件下沒有職缺。</div>`
            : filteredJobs
                .map((j) => {
                  const m = findSheetMatch(j);
                  const checked = jobStoreState.selectedKeys.has(j.dedupeKey);
                  const badgeBg = !m
                    ? "#eff6ff"
                    : isRecordUnscored(m)
                      ? "#f3e8ff"
                      : "#dcfce7";
                  const badgeColor = !m
                    ? "#1d4ed8"
                    : isRecordUnscored(m)
                      ? "#6d28d9"
                      : "#166534";
                  const badgeLabel = !m
                    ? "🆕 New"
                    : isRecordUnscored(m)
                      ? "🤖 待評分"
                      : `✓ ${escapeHtml(m.tier || "Saved")}`;
                  return `
                  <label style="display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid #f8fafc;cursor:pointer;font-size:12px;">
                    <input type="checkbox" class="jts-job-chk" data-key="${escapeHtml(j.dedupeKey)}" ${checked ? "checked" : ""} ${!j.jobId ? "disabled" : ""} />
                    <div style="flex:1;min-width:0;">
                      <div style="font-weight:600;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(j.role)}</div>
                      <div style="font-size:11px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(j.company)}${j.location ? ` · ${escapeHtml(j.location)}` : ""}${j.rawSalary ? ` · ${escapeHtml(j.rawSalary)}` : ""}</div>
                    </div>
                    <span style="font-size:10px;padding:2px 6px;border-radius:999px;white-space:nowrap;background:${badgeBg};color:${badgeColor};">${badgeLabel}</span>
                  </label>`;
                })
                .join("")
        }
      </div>
    </details>

    ${
      isMcpBatch
        ? `
        <div style="border:1px solid #c4b5fd;background:#faf5ff;border-radius:8px;padding:12px;margin-bottom:10px;">
          <div style="font-size:12px;font-weight:700;color:#6d28d9;margin-bottom:6px;">
            步驟 2：同步待評分清單至 Google Sheet（免切 Chunk、免複製貼上）
          </div>
          <div style="font-size:11px;color:#5b21b6;line-height:1.45;margin-bottom:10px;">
            會將勾選的 104 職缺以「未評分 Wishlist」寫入 Sheet。完成後在 Antigravity 或 Claude 輸入指令，MCP 會自動抓取每筆完整 104 JD、依 Rubric 評分並批次寫回！
          </div>
          <button id="jts-mcp-batch-queue-btn" style="width:100%;padding:10px;background:#7c3aed;color:#fff;border:none;border-radius:6px;font-weight:700;font-size:13px;cursor:pointer;margin-bottom:8px;" ${selectedCount === 0 ? "disabled" : ""}>
            🤖 同步 ${selectedCount} 筆待評分職缺至 Sheet（交給 MCP）
          </button>
          <button id="jts-mcp-copy-batch-cmd-btn" style="width:100%;padding:8px;background:#fff;color:#6d28d9;border:1px solid #c4b5fd;border-radius:6px;font-weight:600;font-size:12px;cursor:pointer;">
            📋 複製 MCP 批次評分指令
          </button>
        </div>
        <div id="jts-batch-global-msg" style="margin-top:8px;padding-bottom:14px;font-size:12px;word-break:break-word;"></div>
      `
        : `
    <button id="jts-fetch-chunk-btn" style="width:100%;padding:9px;margin-bottom:6px;background:#1E3A8A;color:#fff;border:none;border-radius:6px;font-weight:700;font-size:13px;cursor:pointer;" ${jobStoreState.isFetchingJds || selectedCount === 0 ? "disabled" : ""}>
      ${jobStoreState.isFetchingJds ? "⏳ 抓取 JD 中..." : `📥 抓取 JD 並切分為 ${Math.max(1, Math.ceil(selectedCount / jobStoreState.chunkSize))} 組 Prompt（共 ${selectedCount} 筆）`}
    </button>
    <div style="font-size:11px;color:#475569;background:#f8fafc;border:1px solid #e2e8f0;border-radius:5px;padding:6px 8px;margin-bottom:8px;line-height:1.45;">
      💡 批次模式專注「完整 JD 初篩」（不執行淺層公司體檢，避免搜尋預算稀釋漏查負評）；初篩出 Tier S / A 後再於單筆職缺或 MCP 跑單公司深度體檢。
    </div>
    <div id="jts-fetch-progress" style="font-size:12px;color:#1d4ed8;margin-bottom:8px;">${jobStoreState.isFetchingJds ? `⏳ 正在抓取 JD (${jobStoreState.fetchProgress.done} / ${jobStoreState.fetchProgress.total})` : ""}</div>

    <div id="jts-chunks-container">
      ${jobStoreState.chunks
        .map((chunk) => {
          const statusBadge = chunk.upserted
            ? `<span style="background:#dcfce7;color:#166534;padding:2px 7px;border-radius:999px;font-size:11px;font-weight:600;">☁️ 已寫入 Sheet</span>`
            : chunk.parsedRecords
              ? `<span style="background:#dbeafe;color:#1e40af;padding:2px 7px;border-radius:999px;font-size:11px;font-weight:600;">✅ 已解析 ${chunk.parsedRecords.length}/${chunk.items.length}</span>`
              : `<span style="background:#f1f5f9;color:#475569;padding:2px 7px;border-radius:999px;font-size:11px;">待處理</span>`;

          return `
          <div class="jts-chunk-card" data-chunk="${chunk.index}" style="border:1px solid ${chunk.upserted ? "#86efac" : "#cbd5e1"};border-radius:8px;padding:10px;margin-bottom:10px;background:${chunk.upserted ? "#f0fdf4" : "#fff"};">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
              <strong style="font-size:13px;color:#0f172a;">Chunk ${chunk.index + 1}（#${chunk.startNum}–#${chunk.endNum}，共 ${chunk.items.length} 筆）</strong>
              ${statusBadge}
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:6px;">
              <button class="jts-copy-chunk-btn" data-chunk="${chunk.index}" style="padding:7px;background:#1E3A8A;color:#fff;border:none;border-radius:5px;font-weight:600;font-size:12px;cursor:pointer;">
                📋 複製 Prompt
              </button>
              <button class="jts-paste-chunk-btn" data-chunk="${chunk.index}" style="padding:7px;background:#0f172a;color:#fff;border:none;border-radius:5px;font-weight:600;font-size:12px;cursor:pointer;">
                📋 貼上剪貼簿並解析
              </button>
            </div>

            <details style="margin-bottom:6px;">
              <summary style="font-size:11px;color:#64748b;cursor:pointer;">手動貼上 JSON 區塊（若瀏覽器封鎖讀取剪貼簿）</summary>
              <textarea class="jts-chunk-textarea" data-chunk="${chunk.index}" rows="3" placeholder="貼上 ChatGPT / Gemini Web 回傳的 JSON 陣列..." style="width:100%;margin-top:4px;padding:6px;box-sizing:border-box;font-family:monospace;font-size:11px;border:1px solid #cbd5e1;border-radius:4px;">${escapeHtml(chunk.rawText || "")}</textarea>
              <button class="jts-parse-chunk-btn" data-chunk="${chunk.index}" style="width:100%;margin-top:4px;padding:5px;background:#334155;color:#fff;border:none;border-radius:4px;font-size:11px;font-weight:600;cursor:pointer;">⚡ 解析手動貼上內容</button>
            </details>

            ${chunk.error ? `<div style="color:#dc2626;font-size:11px;margin-bottom:6px;">⚠️ ${escapeHtml(chunk.error)}</div>` : ""}
            ${chunk.missingIds?.length ? `<div style="color:#b45309;font-size:11px;margin-bottom:6px;">⚠️ 缺少 id: ${chunk.missingIds.join(", ")}（仍可先 Upsert 已解析項目）</div>` : ""}

            ${
              chunk.parsedRecords
                ? `
                <div style="max-height:170px;overflow-y:auto;border:1px solid #e2e8f0;border-radius:5px;margin-bottom:6px;background:#fff;">
                  ${chunk.parsedRecords
                    .map(({ id, record, preview, isUpdate }) => {
                      const healthText = String(record.companyHealth || "").trim();
                      const healthIcon = healthText.startsWith("🟢")
                        ? "🟢"
                        : healthText.startsWith("🟡")
                          ? "🟡"
                          : healthText.startsWith("🔴")
                            ? "🔴"
                            : healthText
                              ? "🏥"
                              : "";
                      return `
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding:5px 8px;border-bottom:1px solid #f1f5f9;font-size:11px;">
                      <div style="min-width:0;flex:1;">
                        <span style="color:#64748b;">#${id}</span>
                        <b>${escapeHtml(record.company)}</b> · ${escapeHtml(record.role)}
                      </div>
                      ${healthIcon ? `<span title="${escapeHtml(healthText)}" style="cursor:help;font-size:11px;">${healthIcon}</span>` : ""}
                      <span style="white-space:nowrap;font-weight:700;color:${preview.tier === "Tier S" ? "#b45309" : preview.tier === "Tier A" ? "#059669" : preview.tier === "Tier C" ? "#dc2626" : "#475569"};">${preview.tier} (${preview.totalScore})</span>
                      <span style="white-space:nowrap;font-size:10px;padding:1px 5px;border-radius:4px;background:${isUpdate ? "#fef3c7" : "#dbeafe"};color:${isUpdate ? "#92400e" : "#1e40af"};">${isUpdate ? "Update" : "Insert"}</span>
                    </div>`;
                    })
                    .join("")}
                </div>
                <button class="jts-upsert-chunk-btn" data-chunk="${chunk.index}" style="width:100%;padding:7px;background:#059669;color:#fff;border:none;border-radius:5px;font-weight:700;font-size:12px;cursor:pointer;">
                  💾 Upsert Chunk ${chunk.index + 1} 至 Google Sheet（${chunk.parsedRecords.length} 筆）
                </button>`
                : ""
            }
            ${chunk.upsertMsg ? `<div style="margin-top:6px;font-size:11px;color:#059669;">${escapeHtml(chunk.upsertMsg)}</div>` : ""}
          </div>`;
        })
        .join("")}
    </div>

    ${
      totalParsedReady > 0
        ? `<button id="jts-upsert-all-btn" style="width:100%;padding:10px;background:#047857;color:#fff;border:none;border-radius:6px;font-weight:700;font-size:13px;cursor:pointer;margin-top:4px;">
            💾 一次 Upsert 全部已解析 Chunks（共 ${totalParsedReady} 筆）
          </button>`
        : ""
    }
    <div id="jts-batch-global-msg" style="margin-top:8px;padding-bottom:14px;font-size:12px;word-break:break-word;"></div>
      `
    }
  `;

  // Wire up header & filter events
  drawer.querySelector("#jts-batch-close").onclick = () => {
    drawer.style.display = "none";
  };

  wireModeSwitchBar(drawer);

  drawer.querySelector("#jts-refresh-sheet-btn").onclick = async () => {
    const btn = drawer.querySelector("#jts-refresh-sheet-btn");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "⏳ 讀取中...";
    }
    await refreshSheetJobsCache();
    syncJobStoreVisibleData();
    initDefaultSelection();
    renderJobStoreBatchDrawer(drawer);
  };

  const collectBtn = drawer.querySelector("#jts-collect-all-btn");
  if (collectBtn) {
    collectBtn.onclick = async () => {
      await autoCollectAllJobStorePages(() => {
        initDefaultSelection();
        renderJobStoreBatchDrawer(drawer);
      });
    };
  }

  drawer.querySelector("#jts-filter-new").onclick = () => {
    jobStoreState.filterMode = "notInSheet";
    initDefaultSelection();
    renderJobStoreBatchDrawer(drawer);
  };

  drawer.querySelector("#jts-filter-all").onclick = () => {
    jobStoreState.filterMode = "all";
    initDefaultSelection();
    renderJobStoreBatchDrawer(drawer);
  };

  const chunkSizeSel = drawer.querySelector("#jts-chunk-size");
  if (chunkSizeSel) {
    chunkSizeSel.onchange = (e) => {
      jobStoreState.chunkSize = Number(e.target.value) || 5;
      renderJobStoreBatchDrawer(drawer);
    };
  }

  drawer.querySelector("#jts-select-all").onclick = () => {
    for (const j of filteredJobs) {
      if (j.jobId) jobStoreState.selectedKeys.add(j.dedupeKey);
    }
    renderJobStoreBatchDrawer(drawer);
  };

  drawer.querySelector("#jts-select-none").onclick = () => {
    for (const j of filteredJobs) {
      jobStoreState.selectedKeys.delete(j.dedupeKey);
    }
    renderJobStoreBatchDrawer(drawer);
  };

  drawer.querySelectorAll(".jts-job-chk").forEach((chk) => {
    chk.onchange = () => {
      const k = chk.dataset.key;
      if (chk.checked) jobStoreState.selectedKeys.add(k);
      else jobStoreState.selectedKeys.delete(k);
      renderJobStoreBatchDrawer(drawer);
    };
  });

  const mcpBatchQueueBtn = drawer.querySelector("#jts-mcp-batch-queue-btn");
  if (mcpBatchQueueBtn) {
    mcpBatchQueueBtn.onclick = async () => {
      const gMsg = drawer.querySelector("#jts-batch-global-msg");
      const selectedJobs = filteredJobs.filter(
        (j) => jobStoreState.selectedKeys.has(j.dedupeKey) && j.jobId,
      );
      if (selectedJobs.length === 0) return;

      mcpBatchQueueBtn.disabled = true;
      mcpBatchQueueBtn.textContent = `⏳ 正在寫入 ${selectedJobs.length} 筆待評分職缺...`;
      if (gMsg) gMsg.textContent = "";

      const nowStr = new Date().toLocaleString("zh-TW", { hour12: false });
      const records = selectedJobs.map((j) => {
        const match = findSheetMatch(j);
        return {
          rowIndex: match?.rowIndex || null,
          status: match?.status || "Wishlist",
          region: "TW",
          visa: "Local (TW)",
          source: "104",
          link: j.link,
          company: j.company,
          role: j.role,
          location: j.location || "",
          comp: j.rawSalary || "",
          lastSynced: nowStr,
        };
      });

      const res = await sendRuntimeMessage({
        type: "BATCH_UPSERT_JOBS",
        records,
      });

      if (res?.ok) {
        await refreshSheetJobsCache();
        syncJobStoreVisibleData();
        initDefaultSelection();
        renderJobStoreBatchDrawer(drawer);
        const newMsg = drawer.querySelector("#jts-batch-global-msg");
        if (newMsg) {
          newMsg.style.color = res.errors?.length ? "#b45309" : "#059669";
          newMsg.textContent =
            `✅ 已同步待評分佇列：新增 ${res.inserted} 筆、更新 ${res.updated} 筆！請點上方「複製 MCP 批次評分指令」交給 Antigravity / Claude 評分。` +
            (res.errors?.length ? `（部分錯誤：${res.errors.join("; ")}）` : "");
        }
      } else {
        mcpBatchQueueBtn.disabled = false;
        mcpBatchQueueBtn.textContent = `🤖 同步 ${selectedJobs.length} 筆待評分職缺至 Sheet（交給 MCP）`;
        if (gMsg) {
          gMsg.style.color = "#dc2626";
          gMsg.textContent = "同步失敗：" + (res?.error || "未知錯誤");
        }
      }
    };
  }

  const mcpCopyBatchCmdBtn = drawer.querySelector("#jts-mcp-copy-batch-cmd-btn");
  if (mcpCopyBatchCmdBtn) {
    mcpCopyBatchCmdBtn.onclick = async () => {
      const gMsg = drawer.querySelector("#jts-batch-global-msg");
      const cmd =
        "請用 job-tracker MCP 幫我評分 Google Sheet 中所有尚未評分 (unscored) 的 Wishlist 職缺，抓取完整 JD 並批次寫回！";
      try {
        await navigator.clipboard.writeText(cmd);
        if (gMsg) {
          gMsg.style.color = "#6d28d9";
          gMsg.textContent =
            "✅ 已複製 MCP 批次評分指令！直接貼到 Antigravity 或 Claude 即可開始自動評分。";
        }
      } catch (err) {
        if (gMsg) {
          gMsg.style.color = "#dc2626";
          gMsg.textContent = "複製失敗：" + err.message;
        }
      }
    };
  }

  const fetchChunkBtn = drawer.querySelector("#jts-fetch-chunk-btn");
  if (fetchChunkBtn) {
    fetchChunkBtn.onclick = () => {
      fetchJdsForSelectedAndChunk(drawer);
    };
  }

  // Wire up chunk card buttons
  drawer.querySelectorAll(".jts-copy-chunk-btn").forEach((btn) => {
    btn.onclick = async () => {
      const chunk = jobStoreState.chunks[Number(btn.dataset.chunk)];
      if (!chunk) return;
      const origText = btn.textContent;
      const origBg = btn.style.background;
      try {
        const res = await sendRuntimeMessage({
          type: "BUILD_BATCH_PROMPT",
          jobs: chunk.items,
        });
        if (!res?.ok || !res.prompt) {
          throw new Error(res?.error || "無法產生批次 Prompt");
        }
        await navigator.clipboard.writeText(res.prompt);
        btn.style.background = "#059669";
        btn.textContent = "✅ 已複製 Prompt！";
        setTimeout(() => {
          btn.style.background = origBg;
          btn.textContent = origText;
        }, 1600);
      } catch (err) {
        chunk.error = "複製失敗：" + err.message;
        renderJobStoreBatchDrawer(drawer);
      }
    };
  });

  drawer.querySelectorAll(".jts-paste-chunk-btn").forEach((btn) => {
    btn.onclick = async () => {
      const chunk = jobStoreState.chunks[Number(btn.dataset.chunk)];
      if (!chunk) return;
      try {
        const clipText = await navigator.clipboard.readText();
        if (!clipText || !clipText.trim()) {
          throw new Error("剪貼簿為空，請先複製 Chatbot 回傳的 JSON");
        }
        parseChunkJsonResponse(chunk, clipText);
      } catch (err) {
        chunk.error =
          "無法讀取剪貼簿（請展開下方手動貼上）：" + err.message;
      }
      renderJobStoreBatchDrawer(drawer);
    };
  });

  drawer.querySelectorAll(".jts-parse-chunk-btn").forEach((btn) => {
    btn.onclick = () => {
      const idx = Number(btn.dataset.chunk);
      const chunk = jobStoreState.chunks[idx];
      const ta = drawer.querySelector(`.jts-chunk-textarea[data-chunk="${idx}"]`);
      if (!chunk || !ta) return;
      parseChunkJsonResponse(chunk, ta.value);
      renderJobStoreBatchDrawer(drawer);
    };
  });

  drawer.querySelectorAll(".jts-upsert-chunk-btn").forEach((btn) => {
    btn.onclick = async () => {
      const chunk = jobStoreState.chunks[Number(btn.dataset.chunk)];
      if (!chunk || !chunk.parsedRecords?.length) return;
      btn.disabled = true;
      btn.textContent = `⏳ 寫入中 (${chunk.parsedRecords.length} 筆)...`;
      const res = await sendRuntimeMessage({
        type: "BATCH_UPSERT_JOBS",
        records: chunk.parsedRecords.map((p) => p.record),
      });
      if (res?.ok) {
        chunk.upserted = true;
        chunk.error = "";
        chunk.upsertMsg =
          `✅ 新增 ${res.inserted} 筆、更新 ${res.updated} 筆並已完成排序！` +
          (res.errors?.length ? `（部分錯誤：${res.errors.join("; ")}）` : "");
        await refreshSheetJobsCache();
        syncJobStoreVisibleData();
      } else {
        chunk.error = "Upsert 失敗：" + (res?.error || "未知錯誤");
      }
      renderJobStoreBatchDrawer(drawer);
    };
  });

  const upsertAllBtn = drawer.querySelector("#jts-upsert-all-btn");
  if (upsertAllBtn) {
    upsertAllBtn.onclick = async () => {
      const readyChunks = jobStoreState.chunks.filter(
        (c) => c.parsedRecords?.length && !c.upserted,
      );
      if (readyChunks.length === 0) return;
      const allRecords = readyChunks.flatMap((c) =>
        c.parsedRecords.map((p) => p.record),
      );
      upsertAllBtn.disabled = true;
      upsertAllBtn.textContent = `⏳ 批次寫入 ${allRecords.length} 筆至 Google Sheet...`;

      const res = await sendRuntimeMessage({
        type: "BATCH_UPSERT_JOBS",
        records: allRecords,
      });

      if (res?.ok) {
        for (const c of readyChunks) {
          c.upserted = true;
          c.upsertMsg = "✅ 已隨全部批次寫入 Google Sheet";
        }
        await refreshSheetJobsCache();
        syncJobStoreVisibleData();
        renderJobStoreBatchDrawer(drawer);
        const gMsg = drawer.querySelector("#jts-batch-global-msg");
        if (gMsg) {
          gMsg.style.color =
            res.errors?.length ? "#b45309" : "#059669";
          gMsg.textContent =
            `✅ 批次 Upsert 完成：新增 ${res.inserted} 筆、更新 ${res.updated} 筆，已自動排序！` +
            (res.errors?.length ? `（部分錯誤：${res.errors.join("; ")}）` : "");
        }
      } else {
        upsertAllBtn.disabled = false;
        upsertAllBtn.textContent = `💾 一次 Upsert 全部已解析 Chunks（共 ${allRecords.length} 筆）`;
        const gMsg = drawer.querySelector("#jts-batch-global-msg");
        if (gMsg) {
          gMsg.style.color = "#dc2626";
          gMsg.textContent = "批次 Upsert 失敗：" + (res?.error || "未知錯誤");
        }
      }
    };
  }
}

// ==========================================
// Upgrade B: 104 Apply-Modal HITL Autofill & Post-Submit Applied Sync
// ==========================================
const JTS_OWNED_SELECTOR =
  "#jts-drawer, #jts-batch-drawer, #jts-trigger-btn, #jts-decline-btn, #jts-batch-trigger-btn, #jts-apply-helper-bar, #jts-cv-reminder-badge, #jts-toast-container";
const JTS_COVER_LETTER_MAX_CHARS = 2000;
const JTS_SUBMIT_WATCH_TIMEOUT_MS = 10000;
const JTS_PENDING_104_STORAGE_KEY = "jtsPending104Applies";
const JTS_PENDING_104_TTL_MS = 15 * 60 * 1000;

function getPending104SessionKey(jobId) {
  return `jtsPending104Apply:${String(jobId || "").toLowerCase()}`;
}

function getSynced104SessionKey(normUrl) {
  return `jtsSynced104Apply:${normUrl}`;
}

function is104UrlSyncedInSession(normUrl) {
  if (!normUrl) return false;
  if (applyModalState.syncedAppliedUrls.has(normUrl)) return true;
  try {
    return sessionStorage.getItem(getSynced104SessionKey(normUrl)) === "1";
  } catch (_) {
    return false;
  }
}

function mark104UrlSyncedInSession(normUrl) {
  if (!normUrl) return;
  applyModalState.syncedAppliedUrls.add(normUrl);
  try {
    sessionStorage.setItem(getSynced104SessionKey(normUrl), "1");
  } catch (_) {}
}

function clear104UrlSyncedInSession(normUrl) {
  if (!normUrl) return;
  applyModalState.syncedAppliedUrls.delete(normUrl);
  try {
    sessionStorage.removeItem(getSynced104SessionKey(normUrl));
  } catch (_) {}
}

function savePending104ApplySnapshot(snapshot) {
  const jobId = extract104JobIdFromUrl(snapshot?.link || "");
  if (!jobId) return;
  const payload = {
    ...snapshot,
    jobId,
    savedAt: Date.now(),
  };
  try {
    sessionStorage.setItem(
      getPending104SessionKey(jobId),
      JSON.stringify(payload),
    );
  } catch (_) {}
  try {
    chrome.storage?.local?.get({ [JTS_PENDING_104_STORAGE_KEY]: {} }, (res) => {
      const map = { ...(res?.[JTS_PENDING_104_STORAGE_KEY] || {}) };
      const now = Date.now();
      for (const [k, v] of Object.entries(map)) {
        if (!v?.savedAt || now - v.savedAt > JTS_PENDING_104_TTL_MS) {
          delete map[k];
        }
      }
      map[jobId.toLowerCase()] = payload;
      chrome.storage?.local?.set({ [JTS_PENDING_104_STORAGE_KEY]: map });
    });
  } catch (_) {}
}

function loadPending104ApplySnapshot(jobId) {
  return new Promise((resolve) => {
    const key = String(jobId || "").trim().toLowerCase();
    if (!key) {
      resolve(null);
      return;
    }
    const now = Date.now();
    try {
      const raw = sessionStorage.getItem(getPending104SessionKey(key));
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.savedAt && now - parsed.savedAt <= JTS_PENDING_104_TTL_MS) {
          resolve(parsed);
          return;
        }
      }
    } catch (_) {}

    try {
      if (chrome.storage?.local?.get) {
        chrome.storage.local.get(
          { [JTS_PENDING_104_STORAGE_KEY]: {} },
          (res) => {
            const entry = res?.[JTS_PENDING_104_STORAGE_KEY]?.[key];
            if (
              entry?.savedAt &&
              now - entry.savedAt <= JTS_PENDING_104_TTL_MS
            ) {
              resolve(entry);
            } else {
              resolve(null);
            }
          },
        );
        return;
      }
    } catch (_) {}
    resolve(null);
  });
}

function clearPending104ApplySnapshot(jobId) {
  const key = String(jobId || "").trim().toLowerCase();
  if (!key) return;
  try {
    sessionStorage.removeItem(getPending104SessionKey(key));
  } catch (_) {}
  try {
    chrome.storage?.local?.get({ [JTS_PENDING_104_STORAGE_KEY]: {} }, (res) => {
      const map = { ...(res?.[JTS_PENDING_104_STORAGE_KEY] || {}) };
      if (map[key]) {
        delete map[key];
        chrome.storage?.local?.set({ [JTS_PENDING_104_STORAGE_KEY]: map });
      }
    });
  } catch (_) {}
}

const applyModalState = {
  initialized: false,
  observer: null,
  globalAbortController: null,
  scanTimer: null,
  activeModalEl: null,
  activeTextareaEl: null,
  modalAbortController: null,
  canonicalUrl: "",
  lookupStatus: "idle", // "idle" | "loading" | "ready" | "error"
  lookupError: "",
  lastFillNotice: null, // { type: "success" | "warning" | "error", text: string }
  submitWatcher: null,
  badgeResetTimer: null,
  syncedAppliedUrls: new Set(),
  inFlightAppliedUrls: new Set(),
};

function isJtsOwnedNode(node) {
  if (!node) return false;
  const el =
    node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement || null;
  if (!el || typeof el.closest !== "function") return false;
  return Boolean(el.closest(JTS_OWNED_SELECTOR));
}

function isElementVisible(el) {
  if (!el || !el.isConnected) return false;
  const style = window.getComputedStyle(el);
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    Number(style.opacity) === 0
  ) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function getCleanTextWithoutJts(el) {
  if (!el) return "";
  if (!el.querySelector(JTS_OWNED_SELECTOR)) {
    return el.textContent || "";
  }
  const clone = el.cloneNode(true);
  clone.querySelectorAll(JTS_OWNED_SELECTOR).forEach((n) => n.remove());
  return clone.textContent || "";
}

function showJtsToast({
  id = "default",
  variant = "info",
  message = "",
  actionLabel = "",
  onAction = null,
  durationMs = 6000,
} = {}) {
  let container = document.getElementById("jts-toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "jts-toast-container";
    Object.assign(container.style, {
      position: "fixed",
      bottom: "76px",
      right: "24px",
      zIndex: "100002",
      display: "flex",
      flexDirection: "column",
      gap: "8px",
      maxWidth: "360px",
      pointerEvents: "none",
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    });
    document.body.appendChild(container);
  }

  const existing = container.querySelector(`[data-jts-toast-id="${id}"]`);
  if (existing) {
    if (existing._jtsTimer) clearTimeout(existing._jtsTimer);
    existing.remove();
  }

  const themes = {
    success: {
      bg: "#ecfdf5",
      border: "#10b981",
      color: "#065f46",
      btnBg: "#059669",
    },
    warning: {
      bg: "#fffbeb",
      border: "#f59e0b",
      color: "#92400e",
      btnBg: "#1E3A8A",
    },
    error: {
      bg: "#fef2f2",
      border: "#ef4444",
      color: "#991b1b",
      btnBg: "#dc2626",
    },
    info: {
      bg: "#eff6ff",
      border: "#3b82f6",
      color: "#1e3a8a",
      btnBg: "#1E3A8A",
    },
  };
  const theme = themes[variant] || themes.info;

  const toast = document.createElement("div");
  toast.dataset.jtsToastId = id;
  toast.setAttribute("role", "status");
  Object.assign(toast.style, {
    pointerEvents: "auto",
    background: theme.bg,
    border: `1px solid ${theme.border}`,
    color: theme.color,
    borderRadius: "8px",
    padding: "10px 12px",
    boxShadow: "0 8px 24px rgba(15, 23, 42, 0.18)",
    fontSize: "12px",
    lineHeight: "1.45",
    display: "flex",
    flexDirection: "column",
    gap: "8px",
  });

  const topRow = document.createElement("div");
  Object.assign(topRow.style, {
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "8px",
  });

  const msgSpan = document.createElement("span");
  msgSpan.style.fontWeight = "600";
  msgSpan.textContent = message;

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.textContent = "✕";
  closeBtn.setAttribute("aria-label", "關閉通知");
  Object.assign(closeBtn.style, {
    border: "none",
    background: "transparent",
    color: theme.color,
    cursor: "pointer",
    fontSize: "13px",
    lineHeight: "1",
    padding: "0 2px",
    opacity: "0.75",
    flexShrink: "0",
  });
  const dismiss = () => {
    if (toast._jtsTimer) clearTimeout(toast._jtsTimer);
    toast.remove();
  };
  closeBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    dismiss();
  });

  topRow.appendChild(msgSpan);
  topRow.appendChild(closeBtn);
  toast.appendChild(topRow);

  if (actionLabel && typeof onAction === "function") {
    const actionBtn = document.createElement("button");
    actionBtn.type = "button";
    actionBtn.textContent = actionLabel;
    Object.assign(actionBtn.style, {
      alignSelf: "flex-start",
      padding: "5px 10px",
      borderRadius: "5px",
      border: "none",
      background: theme.btnBg,
      color: "#fff",
      fontSize: "12px",
      fontWeight: "600",
      cursor: "pointer",
    });
    actionBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      dismiss();
      onAction();
    });
    toast.appendChild(actionBtn);
  }

  container.appendChild(toast);

  if (durationMs > 0) {
    toast._jtsTimer = setTimeout(dismiss, durationMs);
  }
}

function getNormalizedButtonText(el) {
  if (!el) return "";
  return String(el.innerText || el.textContent || el.value || "")
    .replace(/\s+/g, "")
    .trim();
}

function find104SubmitButton(scope) {
  if (!scope) return null;
  const candidates = scope.querySelectorAll(
    'button, [role="button"], input[type="submit"], a',
  );
  let fallback = null;
  for (const el of candidates) {
    if (isJtsOwnedNode(el) || !isElementVisible(el)) continue;
    const text = getNormalizedButtonText(el);
    if (!text || text.length > 20) continue;
    if (text === "確認送出") return el;
    if (!fallback && /^(?:確認送出|送出應徵|確認應徵|立即送出)$/.test(text)) {
      fallback = el;
    } else if (!fallback && text.includes("確認送出") && text.length <= 16) {
      fallback = el;
    }
  }
  return fallback;
}

function find104CoverLetterTextarea(scope) {
  if (!scope) return null;
  const textareas = [...scope.querySelectorAll("textarea")].filter(
    (ta) => !isJtsOwnedNode(ta) && isElementVisible(ta),
  );
  if (textareas.length === 0) return null;

  let best = null;
  let bestScore = 0;

  for (const ta of textareas) {
    let score = 0;
    const attrs = [
      ta.getAttribute("placeholder") || "",
      ta.getAttribute("name") || "",
      ta.getAttribute("id") || "",
      ta.getAttribute("aria-label") || "",
    ].join(" ");
    const maxLenAttr = ta.getAttribute("maxlength");
    if (maxLenAttr === "2000" || ta.maxLength === 2000) score += 8;
    if (/推薦信|自我介紹|推薦語|cover|recommend|intro|self/i.test(attrs)) {
      score += 6;
    }

    let anc = ta.parentElement;
    let depth = 0;
    while (anc && anc !== scope && anc !== document.body && depth < 4) {
      const txt = getCleanTextWithoutJts(anc);
      if (txt.length <= 1500) {
        if (txt.includes("自我推薦信")) score += 10;
        if (/\d+\s*\/\s*2000/.test(txt)) score += 8;
        if (txt.includes("儲存此次修改") || txt.includes("新增自我推薦信")) {
          score += 6;
        }
        if (
          depth <= 2 &&
          /應徵問題|企業提問|必答題/.test(txt) &&
          !txt.includes("自我推薦信")
        ) {
          score -= 8;
        }
      }
      anc = anc.parentElement;
      depth++;
    }

    if (score > bestScore) {
      bestScore = score;
      best = ta;
    }
  }

  if (best && bestScore > 0) return best;
  if (textareas.length === 1) {
    const scopeText = getCleanTextWithoutJts(scope);
    if (
      scopeText.includes("自我推薦信") ||
      /\d+\s*\/\s*2000/.test(scopeText)
    ) {
      return textareas[0];
    }
  }
  return null;
}

function find104ApplyModal() {
  if (!is104JobPage()) return null;

  // Strategy A: semantic / class-based modal containers (innermost first)
  const modalCandidates = [
    ...document.querySelectorAll(
      '[role="dialog"], [aria-modal="true"], .modal, .jb-modal, .dialog, [class*="modal"], [class*="dialog"], [class*="apply"]',
    ),
  ]
    .filter(
      (el) =>
        el !== document.body &&
        el !== document.documentElement &&
        !isJtsOwnedNode(el) &&
        isElementVisible(el),
    )
    .sort((a, b) => (a.textContent?.length || 0) - (b.textContent?.length || 0));

  for (const modalEl of modalCandidates) {
    const textareaEl = find104CoverLetterTextarea(modalEl);
    if (!textareaEl) continue;
    const submitBtnEl = find104SubmitButton(modalEl);
    if (!submitBtnEl) continue;
    return { modalEl, textareaEl, submitBtnEl };
  }

  // Strategy B: structural fallback starting from visible textareas
  const visibleTextareas = [...document.querySelectorAll("textarea")].filter(
    (ta) => !isJtsOwnedNode(ta) && isElementVisible(ta),
  );
  for (const ta of visibleTextareas) {
    let anc = ta.parentElement;
    let depth = 0;
    while (
      anc &&
      anc !== document.body &&
      anc !== document.documentElement &&
      anc.id !== "app" &&
      anc.id !== "__nuxt" &&
      anc.tagName !== "MAIN" &&
      depth < 10
    ) {
      const submitBtnEl = find104SubmitButton(anc);
      if (submitBtnEl) {
        const cleanText = getCleanTextWithoutJts(anc);
        if (
          cleanText.includes("自我推薦信") ||
          cleanText.includes("選擇履歷") ||
          /\d+\s*\/\s*2000/.test(cleanText)
        ) {
          const textareaEl = find104CoverLetterTextarea(anc) || ta;
          return { modalEl: anc, textareaEl, submitBtnEl };
        }
      }
      anc = anc.parentElement;
      depth++;
    }
  }

  return null;
}

function find104ResumeSectionAnchor(modalEl) {
  if (!modalEl) return null;

  const labelNodes = [
    ...modalEl.querySelectorAll("label, div, span, p, h2, h3, h4, dt, strong"),
  ].filter((el) => {
    if (isJtsOwnedNode(el) || !isElementVisible(el)) return false;
    if (el.querySelector("textarea, select, input")) return false;
    const txt = (el.textContent || "").replace(/\s+/g, "").trim();
    return /^(?:選擇履歷|應徵履歷|使用履歷|履歷表)[:：]?$/.test(txt);
  });

  for (const labelEl of labelNodes) {
    let container = labelEl.parentElement;
    let depth = 0;
    while (container && container !== modalEl && depth < 3) {
      const control = container.querySelector(
        'select, [role="combobox"], [role="listbox"], .multiselect, [class*="dropdown"], [class*="select"]',
      );
      if (control && !isJtsOwnedNode(control) && isElementVisible(control)) {
        const rowParent = control.parentElement;
        if (
          rowParent &&
          rowParent !== modalEl &&
          !rowParent.querySelector("textarea")
        ) {
          const rowStyle = window.getComputedStyle(rowParent);
          const isHorizontalFlex =
            (rowStyle.display === "flex" ||
              rowStyle.display === "inline-flex") &&
            !String(rowStyle.flexDirection || "").startsWith("column");
          if (isHorizontalFlex) {
            return { anchorEl: rowParent, position: "afterend" };
          }
        }
        return { anchorEl: control, position: "afterend" };
      }
      container = container.parentElement;
      depth++;
    }
    return { anchorEl: labelEl, position: "afterend" };
  }

  // Fallback: locate a <select> inside the modal whose options/context reference resume
  const selects = [...modalEl.querySelectorAll("select")].filter(
    (s) => !isJtsOwnedNode(s) && isElementVisible(s),
  );
  for (const sel of selects) {
    const parentText = getCleanTextWithoutJts(sel.parentElement || sel);
    if (/履歷|resume|cv/i.test(parentText)) {
      return { anchorEl: sel, position: "afterend" };
    }
  }

  return null;
}

function setTextareaValueFrameworkSafe(textarea, text) {
  if (!textarea) return false;
  const valueSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  if (typeof valueSetter === "function") {
    valueSetter.call(textarea, text);
  } else {
    textarea.value = text;
  }
  textarea.dispatchEvent(
    new Event("input", { bubbles: true, cancelable: true }),
  );
  textarea.dispatchEvent(
    new Event("change", { bubbles: true, cancelable: true }),
  );
  return true;
}

function render104CvReminderBadge(modalEl, cvVersion) {
  const existing = document.getElementById("jts-cv-reminder-badge");
  if (!cvVersion) {
    if (existing) existing.remove();
    return false;
  }

  const anchor = find104ResumeSectionAnchor(modalEl);
  if (!anchor || !anchor.anchorEl || !anchor.anchorEl.isConnected) {
    if (existing) existing.remove();
    return false;
  }

  let badge = existing;
  if (!badge) {
    badge = document.createElement("div");
    badge.id = "jts-cv-reminder-badge";
    Object.assign(badge.style, {
      display: "flex",
      alignItems: "center",
      flexWrap: "wrap",
      gap: "6px",
      margin: "6px 0 4px 0",
      padding: "6px 10px",
      borderRadius: "6px",
      background: "#fffbeb",
      border: "1px solid #f59e0b",
      color: "#92400e",
      fontSize: "12px",
      lineHeight: "1.4",
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      boxSizing: "border-box",
    });
  }

  badge.innerHTML = `
    <span style="font-weight:700;">📄 Sheet 指定履歷：</span>
    <span style="background:#fef3c7;border:1px solid #fcd34d;border-radius:4px;padding:1px 6px;font-weight:700;color:#78350f;word-break:break-all;">${escapeHtml(cvVersion)}</span>
    <span style="font-size:11px;color:#b45309;">（送出前請確認履歷選單一致）</span>
  `;

  if (badge.previousElementSibling !== anchor.anchorEl) {
    anchor.anchorEl.insertAdjacentElement(anchor.position, badge);
  }
  return true;
}

function getCachedRecordForModal() {
  const normModalUrl = normalizeJobUrl(applyModalState.canonicalUrl);
  if (
    currentRecord &&
    normModalUrl &&
    (currentRecordUrl === normModalUrl ||
      normalizeJobUrl(currentRecord.link || "") === normModalUrl)
  ) {
    return currentRecord;
  }
  return null;
}

function render104ApplyModalHelper() {
  const modalEl = applyModalState.activeModalEl;
  if (!modalEl || !modalEl.isConnected) return;

  let textareaEl = applyModalState.activeTextareaEl;
  if (!textareaEl || !textareaEl.isConnected || !modalEl.contains(textareaEl)) {
    textareaEl = find104CoverLetterTextarea(modalEl);
    applyModalState.activeTextareaEl = textareaEl;
  }
  if (!textareaEl) return;

  let bar = modalEl.querySelector("#jts-apply-helper-bar");
  if (!bar) {
    const stray = document.getElementById("jts-apply-helper-bar");
    if (stray) stray.remove();
    bar = document.createElement("div");
    bar.id = "jts-apply-helper-bar";
    Object.assign(bar.style, {
      width: "100%",
      boxSizing: "border-box",
      margin: "0 0 8px 0",
      padding: "8px 10px",
      borderRadius: "8px",
      border: "1px solid #cbd5e1",
      background: "#f8fafc",
      color: "#1e293b",
      fontSize: "12px",
      lineHeight: "1.45",
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    });
    textareaEl.insertAdjacentElement("beforebegin", bar);
  }

  const record = getCachedRecordForModal();
  const cvVersion = String(record?.cvVersion || "").trim();
  const coverLetter = String(record?.coverLetter || "").trim();
  const draftLen = coverLetter.length;
  const isOverLimit = draftLen > JTS_COVER_LETTER_MAX_CHARS;

  // Place CV reminder badge near 104's "選擇履歷" dropdown when present
  const cvPlacedNearDropdown =
    applyModalState.lookupStatus === "ready"
      ? render104CvReminderBadge(modalEl, cvVersion)
      : false;

  const refreshBtnHtml = `<button type="button" id="jts-modal-refresh-btn" title="重新從 Google Sheet 讀取" style="padding:4px 8px;border-radius:5px;border:1px solid #cbd5e1;background:#fff;color:#475569;font-size:11px;font-weight:600;cursor:pointer;white-space:nowrap;">🔄 重讀</button>`;

  let bodyHtml = "";

  if (applyModalState.lookupStatus === "loading") {
    bodyHtml = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <span style="color:#475569;font-weight:600;">⏳ Job Tracker：正在讀取 Sheet 履歷與自薦信草稿...</span>
      </div>
    `;
  } else if (applyModalState.lookupStatus === "error") {
    bodyHtml = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <span style="color:#dc2626;font-weight:600;">⚠️ 無法讀取 Sheet：${escapeHtml((applyModalState.lookupError || "未知錯誤").slice(0, 90))}</span>
        ${refreshBtnHtml}
      </div>
    `;
  } else if (!record) {
    bodyHtml = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span style="font-weight:700;color:#1E3A8A;">Job Tracker</span>
          <span style="padding:2px 7px;border-radius:999px;background:#f1f5f9;color:#64748b;font-size:11px;">尚無 MCP 自薦信草稿</span>
          <span style="font-size:11px;color:#64748b;">（尚未建檔，送出後將自動新增為 Applied）</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;">
          <button type="button" id="jts-modal-open-drawer-btn" style="padding:4px 9px;border-radius:5px;border:none;background:#1E3A8A;color:#fff;font-size:11px;font-weight:600;cursor:pointer;">+ Track Job</button>
          ${refreshBtnHtml}
        </div>
      </div>
    `;
  } else {
    const tierBadge = record.tier
      ? `<span style="padding:1px 6px;border-radius:999px;background:#dcfce7;color:#166534;font-size:11px;font-weight:700;">${escapeHtml(record.tier)}${record.totalScore !== "" && record.totalScore !== null && record.totalScore !== undefined ? ` (${escapeHtml(record.totalScore)}分)` : ""}</span>`
      : `<span style="padding:1px 6px;border-radius:999px;background:#f3e8ff;color:#6d28d9;font-size:11px;font-weight:600;">第 ${escapeHtml(record.rowIndex)} 列</span>`;

    const inlineCvBadgeHtml =
      cvVersion && !cvPlacedNearDropdown
        ? `<div style="margin-top:6px;padding:5px 8px;border-radius:6px;background:#fffbeb;border:1px solid #f59e0b;color:#92400e;font-size:11px;font-weight:600;">📄 Sheet 指定履歷：<span style="color:#78350f;font-weight:700;">${escapeHtml(cvVersion)}</span></div>`
        : cvVersion
          ? `<span style="padding:2px 7px;border-radius:999px;background:#fffbeb;border:1px solid #fcd34d;color:#92400e;font-size:11px;font-weight:600;">📄 ${escapeHtml(cvVersion)}</span>`
          : "";

    const fillControlHtml = coverLetter
      ? `
        <button type="button" id="jts-fill-cover-letter-btn" style="padding:6px 11px;border-radius:6px;border:none;background:${isOverLimit ? "#b45309" : "#7c3aed"};color:#fff;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;box-shadow:0 1px 3px rgba(0,0,0,0.12);">
          ✨ 填入客製自薦信（${draftLen}/${JTS_COVER_LETTER_MAX_CHARS}字${isOverLimit ? " ⚠️" : ""}）
        </button>
      `
      : `
        <button type="button" disabled style="padding:5px 10px;border-radius:6px;border:1px solid #e2e8f0;background:#f1f5f9;color:#64748b;font-size:11px;font-weight:600;cursor:not-allowed;white-space:nowrap;">
          尚無 MCP 自薦信草稿
        </button>
      `;

    const overLimitWarnHtml = isOverLimit
      ? `<div style="margin-top:6px;padding:6px 8px;border-radius:6px;background:#fef2f2;border:1px solid #fca5a5;color:#991b1b;font-size:11px;font-weight:600;">⚠️ 自薦信草稿共 ${draftLen} 字，超過 104 上限 ${JTS_COVER_LETTER_MAX_CHARS} 字（超出 ${draftLen - JTS_COVER_LETTER_MAX_CHARS} 字）！點擊填入不會靜默截斷，請填入後手動精簡再送出。</div>`
      : "";

    let noticeHtml = "";
    if (applyModalState.lastFillNotice) {
      const n = applyModalState.lastFillNotice;
      const nStyle =
        n.type === "warning"
          ? "background:#fffbeb;border:1px solid #f59e0b;color:#92400e;"
          : n.type === "error"
            ? "background:#fef2f2;border:1px solid #fca5a5;color:#991b1b;"
            : "background:#ecfdf5;border:1px solid #86efac;color:#065f46;";
      noticeHtml = `<div style="margin-top:6px;padding:5px 8px;border-radius:6px;font-size:11px;font-weight:600;${nStyle}">${escapeHtml(n.text)}</div>`;
    }

    bodyHtml = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span style="font-weight:700;color:#1E3A8A;">Job Tracker</span>
          ${tierBadge}
          ${cvVersion && cvPlacedNearDropdown ? inlineCvBadgeHtml : ""}
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          ${fillControlHtml}
          ${refreshBtnHtml}
        </div>
      </div>
      ${cvVersion && !cvPlacedNearDropdown ? inlineCvBadgeHtml : ""}
      ${overLimitWarnHtml}
      ${noticeHtml}
    `;
  }

  bar.innerHTML = bodyHtml;

  const refreshBtn = bar.querySelector("#jts-modal-refresh-btn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      load104ApplyModalRecord({ forceRefresh: true });
    });
  }

  const openDrawerBtn = bar.querySelector("#jts-modal-open-drawer-btn");
  if (openDrawerBtn) {
    openDrawerBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openDrawer();
    });
  }

  const fillBtn = bar.querySelector("#jts-fill-cover-letter-btn");
  if (fillBtn) {
    fillBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleFill104CoverLetter();
    });
  }
}

function handleFill104CoverLetter() {
  const modalEl = applyModalState.activeModalEl;
  if (!modalEl || !modalEl.isConnected) return;

  const textareaEl =
    applyModalState.activeTextareaEl &&
    applyModalState.activeTextareaEl.isConnected &&
    modalEl.contains(applyModalState.activeTextareaEl)
      ? applyModalState.activeTextareaEl
      : find104CoverLetterTextarea(modalEl);

  if (!textareaEl) {
    applyModalState.lastFillNotice = {
      type: "error",
      text: "⚠️ 找不到 104 自薦信輸入欄位，請手動貼上。",
    };
    render104ApplyModalHelper();
    return;
  }

  const record = getCachedRecordForModal();
  const coverLetter = String(record?.coverLetter || "").trim();
  if (!coverLetter) {
    applyModalState.lastFillNotice = {
      type: "error",
      text: "尚無 MCP 自薦信草稿可填入。",
    };
    render104ApplyModalHelper();
    return;
  }

  const draftLen = coverLetter.length;
  setTextareaValueFrameworkSafe(textareaEl, coverLetter);
  try {
    textareaEl.focus({ preventScroll: true });
  } catch (_) {}

  const updateNoticeAfterFill = () => {
    const actualLen = textareaEl.value.length;
    if (draftLen > JTS_COVER_LETTER_MAX_CHARS) {
      if (actualLen < draftLen) {
        applyModalState.lastFillNotice = {
          type: "warning",
          text: `⚠️ 草稿原長 ${draftLen} 字（超過 2,000 字上限），104 欄位已截斷至 ${actualLen} 字，請檢查結尾並手動精簡後再送出！`,
        };
      } else {
        applyModalState.lastFillNotice = {
          type: "warning",
          text: `⚠️ 已填入全文（${actualLen} 字），超過 104 上限 ${JTS_COVER_LETTER_MAX_CHARS} 字（超出 ${actualLen - JTS_COVER_LETTER_MAX_CHARS} 字），送出前請手動精簡！`,
        };
      }
    } else {
      applyModalState.lastFillNotice = {
        type: "success",
        text: `✅ 已填入客製自薦信（${actualLen}/${JTS_COVER_LETTER_MAX_CHARS} 字）— 請確認履歷與內容後手動點「確認送出」`,
      };
    }
    render104ApplyModalHelper();
  };

  updateNoticeAfterFill();
  // Re-check once after Vue reactivity tick in case 104 asynchronously truncates value
  setTimeout(() => {
    if (
      applyModalState.activeModalEl === modalEl &&
      textareaEl.isConnected &&
      draftLen > JTS_COVER_LETTER_MAX_CHARS &&
      textareaEl.value.length !== draftLen
    ) {
      updateNoticeAfterFill();
    }
  }, 80);
}

async function load104ApplyModalRecord({ forceRefresh = false } = {}) {
  const modalEl = applyModalState.activeModalEl;
  if (!modalEl || !modalEl.isConnected) return;

  const targetCanonicalUrl = applyModalState.canonicalUrl;
  const cached = !forceRefresh ? getCachedRecordForModal() : null;
  if (cached) {
    applyModalState.lookupStatus = "ready";
    applyModalState.lookupError = "";
    render104ApplyModalHelper();
    return;
  }

  applyModalState.lookupStatus = "loading";
  applyModalState.lookupError = "";
  render104ApplyModalHelper();

  const res = await lookupCurrentJobRecord({ forceRefresh });
  // Ensure modal is still open for the same job
  if (
    applyModalState.activeModalEl !== modalEl ||
    applyModalState.canonicalUrl !== targetCanonicalUrl
  ) {
    return;
  }

  if (res?.ok) {
    applyModalState.lookupStatus = "ready";
    applyModalState.lookupError = "";
    if (res.found && res.record && document.getElementById("jts-trigger-btn")) {
      updateTriggerButtonFromRecord(res.record);
    }
  } else {
    applyModalState.lookupStatus = "error";
    applyModalState.lookupError = res?.error || "無法連線至 Google Sheet";
  }
  render104ApplyModalHelper();
}

function refresh104ApplyModalHelperIfOpen() {
  if (applyModalState.activeModalEl && applyModalState.activeModalEl.isConnected) {
    applyModalState.lookupStatus = "ready";
    render104ApplyModalHelper();
  }
}

function sanitize104ResumeLabel(raw) {
  const cleaned = String(raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[▾▼▲▴]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > 120) return "";
  if (
    /^(?:請選擇|請選擇履歷|選擇履歷|應徵履歷|使用履歷|履歷表|預覽|預覽履歷|編輯|檢視|管理履歷|新增履歷|取消|關閉)$/i.test(
      cleaned,
    )
  ) {
    return "";
  }
  return cleaned;
}

function extractTextFrom104ResumeControl(el) {
  if (!el || isJtsOwnedNode(el)) return "";

  // 1. Native <select>
  if (el.tagName === "SELECT") {
    const opt = el.selectedOptions?.[0] || el.options?.[el.selectedIndex];
    return sanitize104ResumeLabel(opt?.textContent || "");
  }
  const innerSelect = el.querySelector("select");
  if (innerSelect && !isJtsOwnedNode(innerSelect) && isElementVisible(innerSelect)) {
    const opt =
      innerSelect.selectedOptions?.[0] ||
      innerSelect.options?.[innerSelect.selectedIndex];
    const label = sanitize104ResumeLabel(opt?.textContent || "");
    if (label) return label;
  }

  // 2. Checked radio button inside resume section
  const checkedRadio = el.querySelector('input[type="radio"]:checked');
  if (checkedRadio && !isJtsOwnedNode(checkedRadio)) {
    const id = checkedRadio.id;
    let assocLabel = null;
    if (id && typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      assocLabel = el.querySelector(`label[for="${CSS.escape(id)}"]`);
    }
    const radioContainer =
      assocLabel || checkedRadio.closest("label") || checkedRadio.parentElement;
    if (radioContainer) {
      const label = sanitize104ResumeLabel(
        getCleanTextWithoutJts(radioContainer),
      );
      if (label) return label;
    }
  }

  // 3. Text/readonly input displaying selected dropdown item
  const textInput = el.querySelector(
    'input[type="text"], input:not([type]), input[readonly]',
  );
  if (
    textInput &&
    !isJtsOwnedNode(textInput) &&
    isElementVisible(textInput) &&
    textInput.value
  ) {
    const label = sanitize104ResumeLabel(textInput.value);
    if (label) return label;
  }

  // 4. Custom Vue/Bootstrap dropdown selected-value elements
  const valueSelectors = [
    ".multiselect__single",
    '[class*="selected-label"]',
    '[class*="selected-text"]',
    '[class*="select-value"]',
    '[class*="dropdown-toggle"]',
    '[class*="dropdown__label"]',
    '[class*="dropdown-label"]',
    '[role="combobox"]',
    '[aria-haspopup="listbox"]',
    '[aria-selected="true"]',
    '[class*="single"]',
    '[class*="selected"]',
    "button",
  ];
  for (const sel of valueSelectors) {
    const nodes = el.matches?.(sel) ? [el] : [...el.querySelectorAll(sel)];
    for (const node of nodes) {
      if (isJtsOwnedNode(node) || !isElementVisible(node)) continue;
      if (
        sel !== '[aria-selected="true"]' &&
        node.closest('[role="listbox"], .dropdown-menu, ul, ol')
      ) {
        continue;
      }
      const clone = node.cloneNode(true);
      clone
        .querySelectorAll(
          `${JTS_OWNED_SELECTOR}, ul, ol, [role="listbox"], .dropdown-menu, [class*="dropdown-menu"], [class*="options"], svg, i`,
        )
        .forEach((n) => n.remove());
      const candidate = sanitize104ResumeLabel(clone.textContent || "");
      if (candidate) return candidate;
    }
  }

  // 5. Fallback: direct visible text excluding option menus and icons
  const clone = el.cloneNode(true);
  clone
    .querySelectorAll(
      `${JTS_OWNED_SELECTOR}, ul, ol, [role="listbox"], .dropdown-menu, [class*="menu"], [class*="options"], svg, i`,
    )
    .forEach((n) => n.remove());
  return sanitize104ResumeLabel(clone.textContent || "");
}

function read104SelectedResumeLabel(modalEl) {
  if (!modalEl || !modalEl.isConnected) return "";

  const labelNodes = [
    ...modalEl.querySelectorAll("label, div, span, p, h2, h3, h4, dt, strong"),
  ].filter((el) => {
    if (isJtsOwnedNode(el) || !isElementVisible(el)) return false;
    if (el.querySelector("textarea, select, input")) return false;
    const txt = (el.textContent || "").replace(/\s+/g, "").trim();
    return /^(?:選擇履歷|應徵履歷|使用履歷|履歷表)[:：]?$/.test(txt);
  });

  for (const labelEl of labelNodes) {
    let container = labelEl.parentElement;
    let depth = 0;
    while (container && container !== modalEl && depth < 3) {
      const controls = container.querySelectorAll(
        'select, [role="combobox"], [role="listbox"], .multiselect, [class*="dropdown"], [class*="select"], input[type="radio"]:checked',
      );
      for (const control of controls) {
        if (isJtsOwnedNode(control)) continue;
        if (control.type !== "radio" && !isElementVisible(control)) continue;
        const label = extractTextFrom104ResumeControl(
          control.type === "radio" ? container : control,
        );
        if (label) return label;
      }
      container = container.parentElement;
      depth++;
    }
  }

  const selects = [...modalEl.querySelectorAll("select")].filter(
    (s) => !isJtsOwnedNode(s) && isElementVisible(s),
  );
  for (const sel of selects) {
    const contextText = getCleanTextWithoutJts(sel.parentElement || sel);
    if (/履歷|resume|cv/i.test(contextText)) {
      const label = extractTextFrom104ResumeControl(sel);
      if (label) return label;
    }
  }

  const checkedRadios = [
    ...modalEl.querySelectorAll('input[type="radio"]:checked'),
  ].filter((r) => !isJtsOwnedNode(r));
  for (const radio of checkedRadios) {
    const section = radio.closest("section, fieldset, div");
    if (section && /履歷|resume|cv/i.test(getCleanTextWithoutJts(section))) {
      const label = extractTextFrom104ResumeControl(section);
      if (label) return label;
    }
  }

  return "";
}

function snapshot104ApplyModal(modalEl, textareaEl) {
  const link = get104CanonicalJobUrl();
  const scraped = scrape104Page();
  const cachedRecord = getCachedRecordForModal() || currentRecord;
  const liveModal =
    modalEl && modalEl.isConnected
      ? modalEl
      : applyModalState.activeModalEl?.isConnected
        ? applyModalState.activeModalEl
        : null;
  const liveTextarea =
    textareaEl && textareaEl.isConnected
      ? textareaEl
      : liveModal
        ? find104CoverLetterTextarea(liveModal)
        : null;

  const domCvVersion = liveModal ? read104SelectedResumeLabel(liveModal) : "";
  const fallbackCvVersion = String(cachedRecord?.cvVersion || "").trim();
  const cvVersion = domCvVersion || fallbackCvVersion;
  const appliedDate = getTodayLocalYmd();
  const coverLetter = String(liveTextarea?.value || "").trim();

  const snapshot = {
    link,
    source: "104",
    region: scraped.region || "TW",
    visa: scraped.visa || "Local (TW)",
    company: scraped.company || cachedRecord?.company || "",
    role: scraped.role || cachedRecord?.role || "",
    comp: scraped.rawSalary || "",
    location: scraped.location || "",
    workMode: scraped.workMode || "Onsite",
    jdSummary: String(scraped.jdText || "").trim().slice(0, 4000),
    cvVersion,
    cvVersionSource: domCvVersion
      ? "modal"
      : fallbackCvVersion
        ? "sheet"
        : "none",
    appliedDate,
  };
  if (coverLetter) {
    snapshot.coverLetter = coverLetter;
  }
  return snapshot;
}

function is104HeaderMarkedApplied() {
  const headerBtns = document.querySelectorAll(
    'button[data-gtm-head="應徵"], .job-header__btn button, .job-header button, .job-header a',
  );
  for (const el of headerBtns) {
    if (isJtsOwnedNode(el) || !isElementVisible(el)) continue;
    const text = getNormalizedButtonText(el);
    if (/已應徵|應徵紀錄|您已應徵/.test(text)) return true;
    const isPrimaryApplyBtn =
      el.getAttribute("data-gtm-head") === "應徵" ||
      /^(?:應徵|我要應徵|主動應徵)$/.test(text);
    const isDisabled =
      Boolean(el.disabled) ||
      el.getAttribute("aria-disabled") === "true" ||
      el.classList.contains("disabled") ||
      el.classList.contains("is-disabled");
    if (isPrimaryApplyBtn && isDisabled) return true;
  }
  return false;
}

function has104ApplySuccessSignal() {
  const candidates = document.querySelectorAll(
    '[role="dialog"], [role="alertdialog"], [role="status"], [role="alert"], .modal, .dialog, .toast, .banner, [class*="modal"], [class*="dialog"], [class*="toast"], [class*="banner"], [class*="notice"], [class*="success"], [class*="complete"], [class*="finish"]',
  );
  const successRe =
    /應徵成功|已完成應徵|投遞完成|已收到您的應徵|已送出應徵|主動應徵成功|履歷已送出|投遞成功|成功送出應徵/;
  for (const el of candidates) {
    if (isJtsOwnedNode(el) || !isElementVisible(el)) continue;
    const txt = getCleanTextWithoutJts(el);
    if (txt.length <= 1200 && successRe.test(txt)) {
      return true;
    }
  }
  return false;
}

function has104ApplyFailureAlert(scope = document) {
  const candidates = scope.querySelectorAll(
    '[role="alert"], .alert-danger, .error, .is-invalid, .text-danger, [class*="error"], [class*="fail"], [class*="toast"]',
  );
  const failRe =
    /應徵失敗|送出失敗|無法應徵|系統忙碌|系統發生錯誤|請稍後再試|請先登入|請重新登入|網路異常/;
  for (const el of candidates) {
    if (isJtsOwnedNode(el) || !isElementVisible(el)) continue;
    const txt = getCleanTextWithoutJts(el).trim();
    if (txt.length > 0 && txt.length <= 400 && failRe.test(txt)) {
      return true;
    }
  }
  return false;
}

function has104ModalValidationError(modalEl) {
  if (!modalEl || !modalEl.isConnected) return false;
  const errSelectors =
    '[role="alert"], .error, .is-invalid, .invalid-feedback, .text-danger, .alert-danger, [class*="error"], [class*="invalid"], [class*="err-msg"], [class*="errMsg"]';
  const validationRe =
    /請填|請輸入|請選擇|不得為空|不可為空|超過|字數上限|格式錯誤|格式不符|失敗|錯誤|invalid|required/i;

  for (const el of modalEl.querySelectorAll(errSelectors)) {
    if (isJtsOwnedNode(el) || !isElementVisible(el)) continue;
    const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
    if (txt.length >= 2 && txt.length <= 200 && validationRe.test(txt)) {
      return true;
    }
  }
  return false;
}

function isModalCancelOrCloseTrigger(target, modalEl, submitBtnEl) {
  if (!target || isJtsOwnedNode(target)) return false;
  const clickable = target.closest(
    'button, [role="button"], a, [data-dismiss="modal"], [aria-label*="close" i], [aria-label*="關閉"], [class*="close"]',
  );
  if (!clickable || isJtsOwnedNode(clickable)) return false;
  if (submitBtnEl && (clickable === submitBtnEl || submitBtnEl.contains(clickable))) {
    return false;
  }
  if (modalEl && !modalEl.contains(clickable)) return false;

  const text = getNormalizedButtonText(clickable);
  const aria = (clickable.getAttribute("aria-label") || "").toLowerCase();
  const cls = String(clickable.className || "").toLowerCase();

  return (
    /^(?:取消|關閉|返回|✕|×|x)$/i.test(text) ||
    aria.includes("close") ||
    aria.includes("關閉") ||
    cls.includes("close") ||
    clickable.getAttribute("data-dismiss") === "modal"
  );
}

function stop104SubmitWatch() {
  const w = applyModalState.submitWatcher;
  if (!w) return;
  if (w.intervalId) clearInterval(w.intervalId);
  if (w.settleTimer) clearTimeout(w.settleTimer);
  if (w.timeoutId) clearTimeout(w.timeoutId);
  if (w.domObserver) {
    try {
      w.domObserver.disconnect();
    } catch (_) {}
  }
  if (w.abortController) {
    try {
      w.abortController.abort();
    } catch (_) {}
  }
  applyModalState.submitWatcher = null;
}

function show104AppliedFallbackToast(snapshot) {
  const cvHint = snapshot.cvVersion ? `（${snapshot.cvVersion}）` : "";
  showJtsToast({
    id: "apply-sync",
    variant: "warning",
    message: `未能自動確認 104 應徵結果，若已送出可一鍵標記 Applied${cvHint} 至 Google Sheet。`,
    actionLabel: "✓ 標記已投遞 (Applied)",
    onAction: () => sync104AppliedToSheet(snapshot, { force: true }),
    durationMs: 25000,
  });
}

async function sync104AppliedToSheet(snapshot, { force = false } = {}) {
  const canonicalUrl = snapshot?.link || snapshot?.canonicalUrl || get104CanonicalJobUrl();
  const normUrl = normalizeJobUrl(canonicalUrl);
  if (
    !force &&
    normUrl &&
    (is104UrlSyncedInSession(normUrl) ||
      applyModalState.inFlightAppliedUrls.has(normUrl))
  ) {
    return { ok: true, skippedDuplicate: true };
  }

  if (normUrl) {
    applyModalState.inFlightAppliedUrls.add(normUrl);
  }

  const appliedDate = snapshot?.appliedDate || getTodayLocalYmd();
  const cvVersion = String(snapshot?.cvVersion || "").trim();
  const coverLetter = String(snapshot?.coverLetter || "").trim();
  const lastSynced = new Date().toLocaleString("zh-TW", { hour12: false });

  showJtsToast({
    id: "apply-sync",
    variant: "info",
    message: "⏳ 偵測到應徵送出，正在同步 Applied 至 Google Sheet...",
    durationMs: 0,
  });

  try {
    const jobId = extract104JobIdFromUrl(canonicalUrl);
    const cachedJob = jobId ? await load104JobPageCacheAsync(jobId) : null;
    const sameScrapedCache =
      scrapedCache && normalizeJobUrl(scrapedCache.link || "") === normUrl
        ? scrapedCache
        : null;
    const enrichedSnapshot = {
      link: canonicalUrl,
      source: snapshot?.source || sameScrapedCache?.source || "104",
      region:
        snapshot?.region || sameScrapedCache?.region || cachedJob?.region || "TW",
      visa:
        snapshot?.visa ||
        sameScrapedCache?.visa ||
        cachedJob?.visa ||
        "Local (TW)",
      company:
        snapshot?.company ||
        sameScrapedCache?.company ||
        cachedJob?.company ||
        "",
      role: snapshot?.role || sameScrapedCache?.role || cachedJob?.role || "",
      comp:
        snapshot?.comp ||
        snapshot?.rawSalary ||
        sameScrapedCache?.rawSalary ||
        cachedJob?.rawSalary ||
        "",
      location:
        snapshot?.location ||
        sameScrapedCache?.location ||
        cachedJob?.location ||
        "",
      workMode:
        snapshot?.workMode ||
        sameScrapedCache?.workMode ||
        cachedJob?.workMode ||
        "Onsite",
      jdSummary:
        snapshot?.jdSummary ||
        snapshot?.jdText ||
        sameScrapedCache?.jdText ||
        cachedJob?.jdText ||
        "",
      cvVersion,
      appliedDate,
      coverLetter,
    };
    const fallbackRecord = buildAppliedFallbackRecord(enrichedSnapshot, {
      source: "104",
      region: "TW",
      visa: "Local (TW)",
      link: canonicalUrl,
      lastSynced,
    });
    const canAutoCreate = Boolean(
      fallbackRecord.link || fallbackRecord.company || fallbackRecord.role,
    );

    const message = {
      type: "MARK_JOB_APPLIED",
      link: canonicalUrl,
      url: canonicalUrl,
      company: enrichedSnapshot.company,
      role: enrichedSnapshot.role,
      status: "Applied",
      appliedDate,
      cvVersion,
      lastSynced,
    };
    if (coverLetter) {
      message.coverLetter = coverLetter;
    }
    if (canAutoCreate) {
      message.createIfMissing = true;
      message.fallbackRecord = fallbackRecord;
    }

    let res = await sendRuntimeMessage(message);
    let wasAutoCreated = Boolean(res?.ok && res.created);

    // Backward-compatibility fallback when deployed Apps Script hasn't added createIfMissing yet
    if (
      canAutoCreate &&
      (res?.notFound || (res?.ok && res.found === false && !res.created))
    ) {
      showJtsToast({
        id: "apply-sync",
        variant: "info",
        message: "⏳ 此職缺尚未建檔，正在自動新增並同步 Applied 至 Google Sheet...",
        durationMs: 0,
      });
      const saveRes = await sendRuntimeMessage({
        type: "SAVE_JOB",
        record: fallbackRecord,
      });
      if (saveRes?.ok && saveRes.rowIndex) {
        wasAutoCreated = true;
        res = {
          ok: true,
          created: true,
          rowIndex: saveRes.rowIndex,
          tier: saveRes.tier ?? "",
          totalScore: saveRes.totalScore ?? "",
          record: {
            ...fallbackRecord,
            rowIndex: saveRes.rowIndex,
            tier: saveRes.tier ?? "",
            totalScore: saveRes.totalScore ?? "",
          },
        };
      } else {
        showJtsToast({
          id: "apply-sync",
          variant: "error",
          message: `⚠️ 自動建檔失敗：${(saveRes?.error || "未收到回應").slice(0, 90)}`,
          actionLabel: "🔄 重試同步",
          onAction: () => sync104AppliedToSheet(enrichedSnapshot, { force: true }),
          durationMs: 14000,
        });
        return saveRes;
      }
    }

    if (res?.ok && (res.record || res.rowIndex)) {
      if (normUrl) {
        mark104UrlSyncedInSession(normUrl);
      }
      clearPending104ApplySnapshot(jobId);

      const currentPageNorm = normalizeJobUrl(get104CanonicalJobUrl());
      const isSameJobPage = is104JobPage() && normUrl === currentPageNorm;
      const updatedRecord = res.record || {
        ...(isSameJobPage ? currentRecord || {} : {}),
        ...(wasAutoCreated ? fallbackRecord : {}),
        rowIndex: res.rowIndex,
        tier: res.tier,
        totalScore: res.totalScore,
        status: "Applied",
        appliedDate,
        ...(cvVersion ? { cvVersion } : {}),
        ...(coverLetter ? { coverLetter } : {}),
      };
      const resolvedCv = String(
        updatedRecord.cvVersion || cvVersion || "",
      ).trim();

      if (!isSameJobPage) {
        scrapedCache = {
          ...(scrapedCache || {}),
          link: canonicalUrl,
          region: updatedRecord.region || fallbackRecord.region,
          visa: updatedRecord.visa || fallbackRecord.visa,
          source: updatedRecord.source || fallbackRecord.source,
          status: "Applied",
          company: updatedRecord.company || fallbackRecord.company,
          role: updatedRecord.role || fallbackRecord.role,
          rawSalary: updatedRecord.comp || fallbackRecord.comp,
          location: updatedRecord.location || fallbackRecord.location,
          workMode: updatedRecord.workMode || fallbackRecord.workMode,
          jdText: updatedRecord.jdSummary || fallbackRecord.jdSummary,
        };
      }

      if (isSameJobPage) {
        currentRecord = updatedRecord;
        currentRecordUrl = normUrl;
        sheetLookupUrl = normUrl;

        if (applyModalState.badgeResetTimer) {
          clearTimeout(applyModalState.badgeResetTimer);
        }
        const badgeLabel = wasAutoCreated
          ? resolvedCv
            ? `✓ 已自動建檔 Applied (${resolvedCv})`
            : "✓ 已自動建檔並同步 Applied"
          : resolvedCv
            ? `✓ 已同步 Applied (${resolvedCv})`
            : "✓ 已同步 Applied 至 Sheet";
        injectButton(badgeLabel, true, "#059669");
        applyModalState.badgeResetTimer = setTimeout(() => {
          applyModalState.badgeResetTimer = null;
          if (
            is104JobPage() &&
            normalizeJobUrl(get104CanonicalJobUrl()) === currentRecordUrl &&
            currentRecord
          ) {
            updateTriggerButtonFromRecord(currentRecord);
          }
        }, 8000);

        const drawer = document.getElementById("jts-drawer");
        if (drawer && drawer.style.display !== "none" && scrapedCache) {
          renderDrawerForm(drawer);
        }
      } else {
        currentRecord = updatedRecord;
        currentRecordUrl = normUrl;
        sheetLookupUrl = normUrl;
      }

      const rowIndexLabel = updatedRecord.rowIndex
        ? `第 ${updatedRecord.rowIndex} 列`
        : "Sheet";
      const cvSuffix = resolvedCv ? ` (${resolvedCv})` : "";
      if (wasAutoCreated) {
        showJtsToast({
          id: "apply-sync",
          variant: "success",
          message: `✓ 此職缺尚未建檔，已自動新增並同步 Applied${cvSuffix}（${rowIndexLabel} · ${appliedDate}）`,
          actionLabel: "✏️ 檢視 / 編輯",
          onAction: () => openDrawer({ skipScrape: true }),
          durationMs: 10000,
        });
      } else {
        showJtsToast({
          id: "apply-sync",
          variant: "success",
          message: `✓ 已同步 Applied${cvSuffix}（${rowIndexLabel} · ${appliedDate}）`,
          durationMs: 7000,
        });
      }
      return res;
    }

    if (res?.notFound || (res?.ok && res.found === false)) {
      showJtsToast({
        id: "apply-sync",
        variant: "warning",
        message: "ℹ️ 此職缺尚未追蹤於 Google Sheet，請開啟 Track Job 建檔（已預填 Applied）。",
        actionLabel: "+ Track Job (Applied)",
        onAction: () =>
          openDrawer({
            defaultStatus: "Applied",
            appliedDate,
            cvVersion,
            coverLetter,
            skipScrape: !is104JobPage(),
          }),
        durationMs: 18000,
      });
      return res;
    }

    showJtsToast({
      id: "apply-sync",
      variant: "error",
      message: `⚠️ 同步 Applied 失敗：${(res?.error || "未收到回應").slice(0, 90)}`,
      actionLabel: "🔄 重試同步",
      onAction: () => sync104AppliedToSheet(snapshot, { force: true }),
      durationMs: 14000,
    });
    return res;
  } finally {
    if (normUrl) {
      applyModalState.inFlightAppliedUrls.delete(normUrl);
    }
  }
}

function start104SubmitWatch(modalEl, textareaEl, submitBtnEl, snapshot) {
  if (applyModalState.submitWatcher?.syncStarted) return;
  const normUrl = normalizeJobUrl(snapshot?.link || get104CanonicalJobUrl());
  if (
    normUrl &&
    (is104UrlSyncedInSession(normUrl) ||
      applyModalState.inFlightAppliedUrls.has(normUrl))
  ) {
    return;
  }

  stop104SubmitWatch();

  const hadSuccessBefore = has104ApplySuccessSignal();
  const hadHeaderAppliedBefore = is104HeaderMarkedApplied();
  const startedAt = Date.now();
  const abortController = new AbortController();

  const watcher = {
    abortController,
    domObserver: null,
    intervalId: null,
    settleTimer: null,
    timeoutId: null,
    sawSuccessSignal: false,
    hadValidationError: false,
    userCancelled: false,
    syncStarted: false,
  };
  applyModalState.submitWatcher = watcher;

  const confirmAndSync = () => {
    if (watcher.syncStarted || watcher.userCancelled) return;
    watcher.syncStarted = true;
    stop104SubmitWatch();
    sync104AppliedToSheet(snapshot);
  };

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") {
        watcher.userCancelled = true;
        stop104SubmitWatch();
      }
    },
    { capture: true, passive: true, signal: abortController.signal },
  );

  document.addEventListener(
    "click",
    (e) => {
      if (isModalCancelOrCloseTrigger(e.target, modalEl, submitBtnEl)) {
        watcher.userCancelled = true;
        stop104SubmitWatch();
      }
    },
    { capture: true, passive: true, signal: abortController.signal },
  );

  const checkStatus = () => {
    if (watcher.syncStarted || watcher.userCancelled) return;

    const hasFailureToast = has104ApplyFailureAlert(document);
    if (hasFailureToast) {
      watcher.hadValidationError = true;
      return;
    }

    const modalVisible = modalEl.isConnected && isElementVisible(modalEl);
    if (
      modalVisible &&
      Date.now() - startedAt >= 350 &&
      has104ModalValidationError(modalEl)
    ) {
      watcher.hadValidationError = true;
      return;
    }

    const newExplicitSuccess =
      (!hadSuccessBefore && has104ApplySuccessSignal()) ||
      (!hadHeaderAppliedBefore && is104HeaderMarkedApplied());
    if (newExplicitSuccess) {
      watcher.sawSuccessSignal = true;
    }

    const formClosed =
      !modalEl.isConnected ||
      !isElementVisible(modalEl) ||
      (textareaEl && (!textareaEl.isConnected || !isElementVisible(textareaEl)));

    if (formClosed && watcher.sawSuccessSignal && !watcher.hadValidationError) {
      confirmAndSync();
    }
  };

  if (document.body) {
    const domObserver = new MutationObserver(() => {
      checkStatus();
    });
    domObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "disabled", "aria-disabled"],
    });
    watcher.domObserver = domObserver;
  }

  watcher.intervalId = setInterval(checkStatus, 200);
  watcher.timeoutId = setTimeout(() => {
    const shouldShowFallback =
      !watcher.syncStarted &&
      !watcher.userCancelled &&
      !(normUrl && is104UrlSyncedInSession(normUrl)) &&
      !(normUrl && applyModalState.inFlightAppliedUrls.has(normUrl)) &&
      !has104ApplyFailureAlert(document) &&
      !(
        modalEl.isConnected &&
        isElementVisible(modalEl) &&
        has104ModalValidationError(modalEl)
      );
    stop104SubmitWatch();
    if (shouldShowFallback) {
      show104AppliedFallbackToast(snapshot);
    }
  }, JTS_SUBMIT_WATCH_TIMEOUT_MS);
}

function teardown104ApplyModal({ keepSubmitWatcher = true } = {}) {
  if (applyModalState.modalAbortController) {
    try {
      applyModalState.modalAbortController.abort();
    } catch (_) {}
    applyModalState.modalAbortController = null;
  }

  const bar = document.getElementById("jts-apply-helper-bar");
  if (bar) bar.remove();
  const cvBadge = document.getElementById("jts-cv-reminder-badge");
  if (cvBadge) cvBadge.remove();

  applyModalState.activeModalEl = null;
  applyModalState.activeTextareaEl = null;
  applyModalState.canonicalUrl = "";
  applyModalState.lookupStatus = "idle";
  applyModalState.lookupError = "";
  applyModalState.lastFillNotice = null;

  if (!keepSubmitWatcher) {
    stop104SubmitWatch();
  }
}

function attachTo104ApplyModal(detected) {
  const { modalEl, textareaEl } = detected;

  if (applyModalState.activeModalEl === modalEl) {
    applyModalState.activeTextareaEl = textareaEl;
    if (!modalEl.querySelector("#jts-apply-helper-bar")) {
      render104ApplyModalHelper();
    }
    return;
  }

  teardown104ApplyModal({ keepSubmitWatcher: true });

  const abortController = new AbortController();
  applyModalState.activeModalEl = modalEl;
  applyModalState.activeTextareaEl = textareaEl;
  applyModalState.modalAbortController = abortController;
  applyModalState.canonicalUrl = get104CanonicalJobUrl();
  applyModalState.lastFillNotice = null;

  // Capture user clicking "確認送出" inside the modal (strictly passive HITL: observe only, never block or click)
  modalEl.addEventListener(
    "click",
    (e) => {
      if (isJtsOwnedNode(e.target)) return;
      const clickable = e.target?.closest?.(
        'button, [role="button"], input[type="submit"], a',
      );
      if (!clickable || isJtsOwnedNode(clickable)) return;
      if (
        clickable.disabled ||
        clickable.getAttribute("aria-disabled") === "true"
      ) {
        return;
      }
      const btnText = getNormalizedButtonText(clickable);
      const isSubmitClick =
        btnText === "確認送出" ||
        /^(?:確認送出|送出應徵|確認應徵|立即送出)$/.test(btnText) ||
        (btnText.includes("確認送出") && btnText.length <= 16);
      if (!isSubmitClick) return;

      const liveTextarea =
        applyModalState.activeTextareaEl?.isConnected
          ? applyModalState.activeTextareaEl
          : find104CoverLetterTextarea(modalEl);
      const snapshot = snapshot104ApplyModal(modalEl, liveTextarea);
      savePending104ApplySnapshot(snapshot);
      start104SubmitWatch(modalEl, liveTextarea, clickable, snapshot);
    },
    { capture: true, passive: true, signal: abortController.signal },
  );

  load104ApplyModalRecord({ forceRefresh: false });
}

function scanFor104ApplyModal() {
  if (!is104JobPage()) {
    if (applyModalState.activeModalEl) {
      teardown104ApplyModal({ keepSubmitWatcher: false });
    }
    return;
  }

  const detected = find104ApplyModal();
  if (detected) {
    attachTo104ApplyModal(detected);
  } else if (applyModalState.activeModalEl) {
    teardown104ApplyModal({ keepSubmitWatcher: true });
  }
}

function schedule104ApplyModalScan(delayMs = 120) {
  if (applyModalState.scanTimer) clearTimeout(applyModalState.scanTimer);
  applyModalState.scanTimer = setTimeout(() => {
    applyModalState.scanTimer = null;
    scanFor104ApplyModal();
  }, delayMs);
}

function init104ApplyModalWatcher() {
  if (applyModalState.initialized || !is104JobPage() || !document.body) return;
  applyModalState.initialized = true;

  const globalAbort = new AbortController();
  applyModalState.globalAbortController = globalAbort;

  const observer = new MutationObserver((mutations) => {
    let hasExternalChange = false;
    for (const m of mutations) {
      if (isJtsOwnedNode(m.target)) continue;
      if (m.type === "childList" && (m.addedNodes.length > 0 || m.removedNodes.length > 0)) {
        const allAddedAreJts =
          m.addedNodes.length > 0 &&
          [...m.addedNodes].every((n) => isJtsOwnedNode(n));
        const allRemovedAreJts =
          m.removedNodes.length > 0 &&
          [...m.removedNodes].every((n) => isJtsOwnedNode(n));
        if (
          (m.addedNodes.length === 0 || allAddedAreJts) &&
          (m.removedNodes.length === 0 || allRemovedAreJts)
        ) {
          continue;
        }
        hasExternalChange = true;
        break;
      }
    }
    if (hasExternalChange) {
      schedule104ApplyModalScan(120);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  applyModalState.observer = observer;

  // Catch clicking 104's orange "應徵" button (including v-show modals that don't mutate childList)
  document.addEventListener(
    "click",
    (e) => {
      if (!is104JobPage() || isJtsOwnedNode(e.target)) return;
      if (
        applyModalState.activeModalEl &&
        applyModalState.activeModalEl.contains(e.target)
      ) {
        return;
      }
      const btn = e.target?.closest?.('button, a, [role="button"]');
      if (!btn || isJtsOwnedNode(btn)) return;
      const gtm = btn.getAttribute("data-gtm-head") || "";
      const txt = getNormalizedButtonText(btn);
      if (gtm === "應徵" || /^(?:應徵|我要應徵|主動應徵)$/.test(txt)) {
        setTimeout(() => scanFor104ApplyModal(), 150);
        setTimeout(() => scanFor104ApplyModal(), 450);
        setTimeout(() => scanFor104ApplyModal(), 950);
      }
    },
    { capture: true, signal: globalAbort.signal },
  );

  // Clean DOM & listener teardown on page unload
  window.addEventListener(
    "pagehide",
    () => {
      if (applyModalState.scanTimer) clearTimeout(applyModalState.scanTimer);
      if (applyModalState.badgeResetTimer) {
        clearTimeout(applyModalState.badgeResetTimer);
      }
      teardown104ApplyModal({ keepSubmitWatcher: false });
      if (applyModalState.observer) {
        applyModalState.observer.disconnect();
        applyModalState.observer = null;
      }
      if (applyModalState.globalAbortController) {
        applyModalState.globalAbortController.abort();
        applyModalState.globalAbortController = null;
      }
      applyModalState.initialized = false;
    },
    { signal: globalAbort.signal },
  );

  // Initial scan (covers direct navigation via ?apply-form or ?apply=form)
  scanFor104ApplyModal();
  if (/apply[-=]form/i.test(window.location.search)) {
    setTimeout(() => scanFor104ApplyModal(), 350);
    setTimeout(() => scanFor104ApplyModal(), 1000);
  }
}

function scrape104ApplyDonePage(jobId) {
  const canonicalUrl = jobId
    ? `https://www.104.com.tw/job/${jobId}`
    : get104CanonicalJobUrl();
  let role = "";
  let company = "";

  const jobLinkEl = document.querySelector(
    jobId ? `a[href*="/job/${jobId}"]` : 'a[href*="/job/"]',
  );
  if (jobLinkEl && !isJtsOwnedNode(jobLinkEl)) {
    role = (jobLinkEl.innerText || jobLinkEl.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
  }
  const companyLinkEl = document.querySelector('a[href*="/company/"]');
  if (companyLinkEl && !isJtsOwnedNode(companyLinkEl)) {
    company = (companyLinkEl.innerText || companyLinkEl.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  return {
    link: canonicalUrl,
    region: "TW",
    visa: "Local (TW)",
    source: "104",
    status: "Applied",
    role,
    company,
    rawSalary: "",
    location: "",
    jdText: "",
  };
}

let handled104ApplyDoneKey = "";

async function handle104ApplyDonePage() {
  if (!is104ApplyDonePage()) return;
  const jobId = get104ApplyDoneJobId();
  if (!jobId) return;

  const doneKey = `${jobId.toLowerCase()}::${window.location.search}`;
  if (handled104ApplyDoneKey === doneKey) return;

  const bodyText = getCleanTextWithoutJts(
    document.body || document.documentElement,
  );
  if (/應徵失敗|送出失敗|無法應徵|系統發生錯誤/.test(bodyText)) {
    return;
  }

  const hasSuccess =
    /應徵成功|已完成應徵|投遞完成|檢視履歷快照|取消應徵|收到履歷/.test(
      bodyText,
    );
  if (!hasSuccess) {
    // Page may still be hydrating; setInterval will retry shortly
    return;
  }

  handled104ApplyDoneKey = doneKey;
  const canonicalUrl = `https://www.104.com.tw/job/${jobId}`;
  const normUrl = normalizeJobUrl(canonicalUrl);
  if (
    is104UrlSyncedInSession(normUrl) ||
    applyModalState.inFlightAppliedUrls.has(normUrl)
  ) {
    return;
  }

  const doneScraped = scrape104ApplyDonePage(jobId);
  const [pending, cachedJob] = await Promise.all([
    loadPending104ApplySnapshot(jobId),
    load104JobPageCacheAsync(jobId),
  ]);

  let company = pending?.company || cachedJob?.company || doneScraped.company || "";
  let role = pending?.role || cachedJob?.role || doneScraped.role || "";
  let comp = pending?.comp || pending?.rawSalary || cachedJob?.rawSalary || "";
  let location = pending?.location || cachedJob?.location || doneScraped.location || "";
  let workMode = pending?.workMode || cachedJob?.workMode || "Onsite";
  let jdSummary = pending?.jdSummary || pending?.jdText || cachedJob?.jdText || "";

  if (!company || !role || !comp || !location || !jdSummary) {
    try {
      const detailRes = await sendRuntimeMessage({
        type: "FETCH_104_JD",
        jobId,
      });
      const d = detailRes?.ok ? detailRes.detail : null;
      if (d) {
        if (!company && d.company) company = d.company;
        if (!role && d.role) role = d.role;
        if (!comp && d.rawSalary) comp = d.rawSalary;
        if (!location && d.location) location = d.location;
        if ((!pending?.workMode && !cachedJob?.workMode) && d.workMode) {
          workMode = d.workMode;
        }
        if (!jdSummary && d.jdCompact) jdSummary = d.jdCompact;
      }
    } catch (_) {}
  }

  const snapshot = {
    link: pending?.link || cachedJob?.link || canonicalUrl,
    source: "104",
    region: pending?.region || cachedJob?.region || "TW",
    visa: pending?.visa || cachedJob?.visa || "Local (TW)",
    company,
    role,
    comp,
    location,
    workMode,
    jdSummary: String(jdSummary || "").trim().slice(0, 4000),
    cvVersion: String(pending?.cvVersion || "").trim(),
    appliedDate: pending?.appliedDate || getTodayLocalYmd(),
    ...(pending?.coverLetter ? { coverLetter: pending.coverLetter } : {}),
  };

  scrapedCache = {
    ...doneScraped,
    link: snapshot.link,
    region: snapshot.region,
    visa: snapshot.visa,
    source: "104",
    status: "Applied",
    company: snapshot.company || doneScraped.company,
    role: snapshot.role || doneScraped.role,
    rawSalary: snapshot.comp,
    location: snapshot.location,
    workMode: snapshot.workMode,
    jdText: snapshot.jdSummary,
  };

  const res = await sync104AppliedToSheet(snapshot);
  if (res?.ok) {
    clearPending104ApplySnapshot(jobId);
  }
}

init104ApplyModalWatcher();
if (is104ApplyDonePage()) {
  handle104ApplyDonePage();
}

// ==========================================
// Yourator Native Apply Page (/check_resume) HITL Autofill & Post-Submit Applied Sync
// (External redirect modal "即將前往其他平台投遞履歷" is intentionally excluded.)
// ==========================================
const JTS_PENDING_YOURATOR_STORAGE_KEY = "jtsPendingYouratorApplies";
const JTS_PENDING_YOURATOR_TTL_MS = 15 * 60 * 1000;

const youratorApplyState = {
  initialized: false,
  observer: null,
  globalAbortController: null,
  scanTimer: null,
  activeTextareaEl: null,
  canonicalUrl: "",
  lookupStatus: "idle", // "idle" | "loading" | "ready" | "error"
  lookupError: "",
  lastFillNotice: null, // { type: "success" | "warning" | "error", text: string }
  submitWatcher: null,
  badgeResetTimer: null,
  syncedAppliedUrls: new Set(),
  inFlightAppliedUrls: new Set(),
  handledLandingKey: "",
};

function getPendingYouratorSessionKey(jobId) {
  return `jtsPendingYouratorApply:${String(jobId || "").toLowerCase()}`;
}

function getSyncedYouratorSessionKey(normUrl) {
  return `jtsSyncedYouratorApply:${normUrl}`;
}

function isYouratorUrlSyncedInSession(normUrl) {
  if (!normUrl) return false;
  if (youratorApplyState.syncedAppliedUrls.has(normUrl)) return true;
  try {
    return sessionStorage.getItem(getSyncedYouratorSessionKey(normUrl)) === "1";
  } catch (_) {
    return false;
  }
}

function markYouratorUrlSyncedInSession(normUrl) {
  if (!normUrl) return;
  youratorApplyState.syncedAppliedUrls.add(normUrl);
  try {
    sessionStorage.setItem(getSyncedYouratorSessionKey(normUrl), "1");
  } catch (_) {}
}

function clearYouratorUrlSyncedInSession(normUrl) {
  if (!normUrl) return;
  youratorApplyState.syncedAppliedUrls.delete(normUrl);
  try {
    sessionStorage.removeItem(getSyncedYouratorSessionKey(normUrl));
  } catch (_) {}
}

function savePendingYouratorApplySnapshot(snapshot) {
  const jobId = extractYouratorJobIdFromUrl(snapshot?.link || "");
  if (!jobId) return;
  const payload = {
    ...snapshot,
    jobId,
    savedAt: Date.now(),
  };
  try {
    sessionStorage.setItem(
      getPendingYouratorSessionKey(jobId),
      JSON.stringify(payload),
    );
    sessionStorage.setItem(
      "jtsPendingYouratorApply:latest",
      JSON.stringify(payload),
    );
  } catch (_) {}
  try {
    chrome.storage?.local?.get(
      { [JTS_PENDING_YOURATOR_STORAGE_KEY]: {} },
      (res) => {
        const map = { ...(res?.[JTS_PENDING_YOURATOR_STORAGE_KEY] || {}) };
        const now = Date.now();
        for (const [k, v] of Object.entries(map)) {
          if (!v?.savedAt || now - v.savedAt > JTS_PENDING_YOURATOR_TTL_MS) {
            delete map[k];
          }
        }
        map[jobId.toLowerCase()] = payload;
        chrome.storage?.local?.set({ [JTS_PENDING_YOURATOR_STORAGE_KEY]: map });
      },
    );
  } catch (_) {}
}

function loadPendingYouratorApplySnapshot(preferredJobId = "") {
  return new Promise((resolve) => {
    const key = String(preferredJobId || "").trim().toLowerCase();
    const now = Date.now();

    const isFresh = (entry, maxAgeMs = JTS_PENDING_YOURATOR_TTL_MS) =>
      Boolean(entry?.savedAt && now - entry.savedAt <= maxAgeMs);

    try {
      if (key) {
        const raw = sessionStorage.getItem(getPendingYouratorSessionKey(key));
        if (raw) {
          const parsed = JSON.parse(raw);
          if (isFresh(parsed)) {
            resolve(parsed);
            return;
          }
        }
      }
      const latestRaw = sessionStorage.getItem("jtsPendingYouratorApply:latest");
      if (latestRaw) {
        const latestParsed = JSON.parse(latestRaw);
        if (
          isFresh(
            latestParsed,
            key && String(latestParsed.jobId || "").toLowerCase() === key
              ? JTS_PENDING_YOURATOR_TTL_MS
              : 3 * 60 * 1000,
          )
        ) {
          resolve(latestParsed);
          return;
        }
      }
    } catch (_) {}

    try {
      if (chrome.storage?.local?.get) {
        chrome.storage.local.get(
          { [JTS_PENDING_YOURATOR_STORAGE_KEY]: {} },
          (res) => {
            const map = res?.[JTS_PENDING_YOURATOR_STORAGE_KEY] || {};
            if (key && map[key] && isFresh(map[key])) {
              resolve(map[key]);
              return;
            }
            const freshEntries = Object.values(map)
              .filter((v) => isFresh(v, 3 * 60 * 1000))
              .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
            resolve(freshEntries[0] || null);
          },
        );
        return;
      }
    } catch (_) {}
    resolve(null);
  });
}

function clearPendingYouratorApplySnapshot(jobId) {
  const key = String(jobId || "").trim().toLowerCase();
  try {
    if (key) {
      sessionStorage.removeItem(getPendingYouratorSessionKey(key));
    }
    const latestRaw = sessionStorage.getItem("jtsPendingYouratorApply:latest");
    if (latestRaw) {
      const latestParsed = JSON.parse(latestRaw);
      if (!key || String(latestParsed?.jobId || "").toLowerCase() === key) {
        sessionStorage.removeItem("jtsPendingYouratorApply:latest");
      }
    }
  } catch (_) {}
  if (!key) return;
  try {
    chrome.storage?.local?.get(
      { [JTS_PENDING_YOURATOR_STORAGE_KEY]: {} },
      (res) => {
        const map = { ...(res?.[JTS_PENDING_YOURATOR_STORAGE_KEY] || {}) };
        if (map[key]) {
          delete map[key];
          chrome.storage?.local?.set({
            [JTS_PENDING_YOURATOR_STORAGE_KEY]: map,
          });
        }
      },
    );
  } catch (_) {}
}

function findYouratorCoverLetterTextarea() {
  if (!isYouratorCheckResumePage()) return null;
  const textareas = [...document.querySelectorAll("textarea")].filter(
    (ta) => !isJtsOwnedNode(ta) && isElementVisible(ta),
  );
  if (textareas.length === 0) return null;

  let best = null;
  let bestScore = 0;

  for (const ta of textareas) {
    let score = 0;
    const attrs = [
      ta.getAttribute("placeholder") || "",
      ta.getAttribute("name") || "",
      ta.getAttribute("id") || "",
      ta.getAttribute("aria-label") || "",
    ].join(" ");
    if (
      /投遞職缺的動機|推薦信|自我推薦|cover|letter|message|note|intro|recommend/i.test(
        attrs,
      )
    ) {
      score += 10;
    }

    let anc = ta.parentElement;
    let depth = 0;
    while (anc && anc !== document.body && depth < 5) {
      const txt = getCleanTextWithoutJts(anc);
      if (txt.length <= 2000) {
        if (txt.includes("自我推薦信")) score += 12;
        if (/AI\s*幫忙寫/.test(txt)) score += 8;
        if (txt.includes("寫下投遞職缺的動機")) score += 8;
      }
      anc = anc.parentElement;
      depth++;
    }

    if (score > bestScore) {
      bestScore = score;
      best = ta;
    }
  }

  if (best && bestScore > 0) return best;
  if (textareas.length === 1) {
    const bodyText = getCleanTextWithoutJts(document.body);
    if (bodyText.includes("自我推薦信")) {
      return textareas[0];
    }
  }
  return null;
}

function findYouratorResumeLabelNode() {
  const candidates = [
    ...document.querySelectorAll(
      "label, div, span, p, h2, h3, h4, dt, strong",
    ),
  ].filter((el) => {
    if (isJtsOwnedNode(el) || !isElementVisible(el)) return false;
    if (el.querySelector("textarea, select, input")) return false;
    const txt = (el.textContent || "").replace(/[\s*＊:：]+/g, "").trim();
    return /^(?:選擇本次投遞之履歷表|選擇履歷表|選擇履歷|投遞履歷)$/.test(txt);
  });
  return candidates[0] || null;
}

function findYouratorResumeSectionAnchor() {
  if (!isYouratorCheckResumePage()) return null;
  const labelEl = findYouratorResumeLabelNode();
  if (!labelEl) return null;

  let container = labelEl.parentElement;
  let depth = 0;
  while (container && container !== document.body && depth < 3) {
    const control = container.querySelector(
      'select, [role="combobox"], [role="listbox"], [aria-haspopup="listbox"], [class*="select"], [class*="dropdown"], button',
    );
    if (control && !isJtsOwnedNode(control) && isElementVisible(control)) {
      const txt = getCleanTextWithoutJts(control).trim();
      if (!/^(?:編輯|確定投遞|AI\s*幫忙寫|建立新履歷)$/.test(txt)) {
        return { anchorEl: control, position: "afterend", container };
      }
    }
    container = container.parentElement;
    depth++;
  }

  if (
    labelEl.nextElementSibling &&
    !isJtsOwnedNode(labelEl.nextElementSibling) &&
    isElementVisible(labelEl.nextElementSibling)
  ) {
    return {
      anchorEl: labelEl.nextElementSibling,
      position: "afterend",
      container: labelEl.parentElement,
    };
  }

  return {
    anchorEl: labelEl,
    position: "afterend",
    container: labelEl.parentElement,
  };
}

function sanitizeYouratorResumeLabel(raw) {
  let cleaned = String(raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[▾▼▲▴]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > 120) return "";
  // Strip leading completion percentage badge (e.g. "100% 我的新履歷" -> "我的新履歷")
  const withoutPct = cleaned.replace(/^\d{1,3}%\s*/, "").trim();
  if (withoutPct) cleaned = withoutPct;
  if (
    /^(?:請選擇|請選擇履歷|選擇本次投遞之履歷表|選擇履歷|沒有合適的履歷嗎|建立新履歷|編輯|檢視完整履歷|AI\s*幫忙寫|確定投遞|預覽|取消|關閉)$/i.test(
      cleaned,
    ) ||
    /沒有合適的履歷嗎/.test(cleaned)
  ) {
    return "";
  }
  return cleaned;
}

function readYouratorSelectedResumeLabel() {
  if (!isYouratorCheckResumePage()) return "";
  const anchorInfo = findYouratorResumeSectionAnchor();
  const scopes = [
    anchorInfo?.anchorEl,
    anchorInfo?.container,
  ].filter(Boolean);

  for (const el of scopes) {
    if (el.tagName === "SELECT") {
      const opt = el.selectedOptions?.[0] || el.options?.[el.selectedIndex];
      const label = sanitizeYouratorResumeLabel(opt?.textContent || "");
      if (label) return label;
    }
    const innerSelect = el.querySelector?.("select");
    if (
      innerSelect &&
      !isJtsOwnedNode(innerSelect) &&
      isElementVisible(innerSelect)
    ) {
      const opt =
        innerSelect.selectedOptions?.[0] ||
        innerSelect.options?.[innerSelect.selectedIndex];
      const label = sanitizeYouratorResumeLabel(opt?.textContent || "");
      if (label) return label;
    }

    const clone = el.cloneNode(true);
    clone
      .querySelectorAll(
        `${JTS_OWNED_SELECTOR}, ul, ol, [role="listbox"], [class*="menu"], [class*="options"], svg, i, a`,
      )
      .forEach((n) => n.remove());
    const rawLines = (clone.textContent || "")
      .split(/\n+/)
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    for (const line of rawLines) {
      const label = sanitizeYouratorResumeLabel(line);
      if (label) return label;
    }
  }

  return "";
}

function renderYouratorCvReminderBadge(cvVersion) {
  const existing = document.getElementById("jts-cv-reminder-badge");
  if (!cvVersion) {
    if (existing) existing.remove();
    return false;
  }

  const anchor = findYouratorResumeSectionAnchor();
  if (!anchor || !anchor.anchorEl || !anchor.anchorEl.isConnected) {
    if (existing) existing.remove();
    return false;
  }

  let badge = existing;
  if (!badge) {
    badge = document.createElement("div");
    badge.id = "jts-cv-reminder-badge";
    Object.assign(badge.style, {
      display: "flex",
      alignItems: "center",
      flexWrap: "wrap",
      gap: "6px",
      margin: "6px 0 6px 0",
      padding: "6px 10px",
      borderRadius: "6px",
      background: "#fffbeb",
      border: "1px solid #f59e0b",
      color: "#92400e",
      fontSize: "12px",
      lineHeight: "1.4",
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      boxSizing: "border-box",
    });
  }

  badge.innerHTML = `
    <span style="font-weight:700;">📄 Sheet 指定履歷：</span>
    <span style="background:#fef3c7;border:1px solid #fcd34d;border-radius:4px;padding:1px 6px;font-weight:700;color:#78350f;word-break:break-all;">${escapeHtml(cvVersion)}</span>
    <span style="font-size:11px;color:#b45309;">（投遞前請確認履歷選單一致）</span>
  `;

  if (badge.previousElementSibling !== anchor.anchorEl) {
    anchor.anchorEl.insertAdjacentElement(anchor.position, badge);
  }
  return true;
}

function getCachedRecordForYouratorApply() {
  const normUrl = normalizeJobUrl(
    youratorApplyState.canonicalUrl || getYouratorCanonicalJobUrl(),
  );
  if (
    currentRecord &&
    normUrl &&
    (currentRecordUrl === normUrl ||
      normalizeJobUrl(currentRecord.link || "") === normUrl)
  ) {
    return currentRecord;
  }
  return null;
}

function getYouratorTextareaMaxChars(textareaEl) {
  if (!textareaEl) return 0;
  const maxLen = Number(textareaEl.getAttribute("maxlength") || textareaEl.maxLength);
  return Number.isFinite(maxLen) && maxLen > 0 && maxLen < 100000 ? maxLen : 0;
}

function findYouratorHelperBarAnchor(textareaEl) {
  if (!textareaEl) return null;
  let anchor = textareaEl;
  let depth = 0;
  while (
    anchor.parentElement &&
    anchor.parentElement !== document.body &&
    anchor.parentElement !== document.documentElement &&
    depth < 5
  ) {
    const parent = anchor.parentElement;
    const parentCleanText = getCleanTextWithoutJts(parent);
    if (
      parentCleanText.includes("自我推薦信") ||
      /AI\s*幫忙寫/.test(parentCleanText) ||
      parentCleanText.includes("想知道如何撰寫自我推薦信") ||
      parentCleanText.includes("求職偏好")
    ) {
      break;
    }
    const pStyle = window.getComputedStyle(parent);
    const isHorizontalFlexOrGrid =
      ((pStyle.display === "flex" || pStyle.display === "inline-flex") &&
        !String(pStyle.flexDirection || "").startsWith("column")) ||
      pStyle.display === "grid" ||
      pStyle.display === "inline-grid";
    const hasBoxDecoration =
      (parseFloat(pStyle.borderTopWidth || "0") > 0 &&
        pStyle.borderTopStyle !== "none") ||
      (parseFloat(pStyle.borderRadius || "0") > 0 &&
        pStyle.backgroundColor &&
        pStyle.backgroundColor !== "rgba(0, 0, 0, 0)" &&
        pStyle.backgroundColor !== "transparent");

    if (isHorizontalFlexOrGrid || hasBoxDecoration) {
      anchor = parent;
      depth++;
      continue;
    }
    break;
  }
  return anchor;
}

function renderYouratorApplyHelper() {
  if (!isYouratorCheckResumePage()) return;

  let textareaEl = youratorApplyState.activeTextareaEl;
  if (!textareaEl || !textareaEl.isConnected) {
    textareaEl = findYouratorCoverLetterTextarea();
    youratorApplyState.activeTextareaEl = textareaEl;
  }
  if (!textareaEl) return;

  const barAnchor = findYouratorHelperBarAnchor(textareaEl) || textareaEl;

  let bar = document.getElementById("jts-apply-helper-bar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "jts-apply-helper-bar";
    Object.assign(bar.style, {
      display: "block",
      flexShrink: "0",
      width: "100%",
      boxSizing: "border-box",
      margin: "0 0 8px 0",
      padding: "8px 10px",
      borderRadius: "8px",
      border: "1px solid #cbd5e1",
      background: "#f8fafc",
      color: "#1e293b",
      fontSize: "12px",
      lineHeight: "1.45",
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    });
    barAnchor.insertAdjacentElement("beforebegin", bar);
  } else if (bar.nextElementSibling !== barAnchor) {
    barAnchor.insertAdjacentElement("beforebegin", bar);
  }

  const record = getCachedRecordForYouratorApply();
  const cvVersion = String(record?.cvVersion || "").trim();
  const coverLetter = String(record?.coverLetter || "").trim();
  const draftLen = coverLetter.length;
  const maxChars = getYouratorTextareaMaxChars(textareaEl);
  const isOverLimit = maxChars > 0 && draftLen > maxChars;

  const cvPlacedNearDropdown =
    youratorApplyState.lookupStatus === "ready"
      ? renderYouratorCvReminderBadge(cvVersion)
      : false;

  const refreshBtnHtml = `<button type="button" id="jts-modal-refresh-btn" title="重新從 Google Sheet 讀取" style="padding:4px 8px;border-radius:5px;border:1px solid #cbd5e1;background:#fff;color:#475569;font-size:11px;font-weight:600;cursor:pointer;white-space:nowrap;">🔄 重讀</button>`;

  let bodyHtml = "";

  if (youratorApplyState.lookupStatus === "loading") {
    bodyHtml = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <span style="color:#475569;font-weight:600;">⏳ Job Tracker：正在讀取 Sheet 履歷與自薦信草稿...</span>
      </div>
    `;
  } else if (youratorApplyState.lookupStatus === "error") {
    bodyHtml = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <span style="color:#dc2626;font-weight:600;">⚠️ 無法讀取 Sheet：${escapeHtml((youratorApplyState.lookupError || "未知錯誤").slice(0, 90))}</span>
        ${refreshBtnHtml}
      </div>
    `;
  } else if (!record) {
    bodyHtml = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span style="font-weight:700;color:#1E3A8A;">Job Tracker</span>
          <span style="padding:2px 7px;border-radius:999px;background:#f1f5f9;color:#64748b;font-size:11px;">尚無 MCP 自薦信草稿</span>
          <span style="font-size:11px;color:#64748b;">（尚未建檔，送出後將自動新增為 Applied）</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;">
          <button type="button" id="jts-modal-open-drawer-btn" style="padding:4px 9px;border-radius:5px;border:none;background:#1E3A8A;color:#fff;font-size:11px;font-weight:600;cursor:pointer;">+ Track Job</button>
          ${refreshBtnHtml}
        </div>
      </div>
    `;
  } else {
    const tierBadge = record.tier
      ? `<span style="padding:1px 6px;border-radius:999px;background:#dcfce7;color:#166534;font-size:11px;font-weight:700;">${escapeHtml(record.tier)}${record.totalScore !== "" && record.totalScore !== null && record.totalScore !== undefined ? ` (${escapeHtml(record.totalScore)}分)` : ""}</span>`
      : `<span style="padding:1px 6px;border-radius:999px;background:#f3e8ff;color:#6d28d9;font-size:11px;font-weight:600;">第 ${escapeHtml(record.rowIndex)} 列</span>`;

    const inlineCvBadgeHtml =
      cvVersion && !cvPlacedNearDropdown
        ? `<div style="margin-top:6px;padding:5px 8px;border-radius:6px;background:#fffbeb;border:1px solid #f59e0b;color:#92400e;font-size:11px;font-weight:600;">📄 Sheet 指定履歷：<span style="color:#78350f;font-weight:700;">${escapeHtml(cvVersion)}</span></div>`
        : cvVersion
          ? `<span style="padding:2px 7px;border-radius:999px;background:#fffbeb;border:1px solid #fcd34d;color:#92400e;font-size:11px;font-weight:600;">📄 ${escapeHtml(cvVersion)}</span>`
          : "";

    const lenLabel = maxChars > 0 ? `${draftLen}/${maxChars}字` : `${draftLen}字`;
    const fillControlHtml = coverLetter
      ? `
        <button type="button" id="jts-fill-cover-letter-btn" style="padding:6px 11px;border-radius:6px;border:none;background:${isOverLimit ? "#b45309" : "#7c3aed"};color:#fff;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;box-shadow:0 1px 3px rgba(0,0,0,0.12);">
          ✨ 填入客製自薦信（${lenLabel}${isOverLimit ? " ⚠️" : ""}）
        </button>
      `
      : `
        <button type="button" disabled style="padding:5px 10px;border-radius:6px;border:1px solid #e2e8f0;background:#f1f5f9;color:#64748b;font-size:11px;font-weight:600;cursor:not-allowed;white-space:nowrap;">
          尚無 MCP 自薦信草稿
        </button>
      `;

    const overLimitWarnHtml = isOverLimit
      ? `<div style="margin-top:6px;padding:6px 8px;border-radius:6px;background:#fef2f2;border:1px solid #fca5a5;color:#991b1b;font-size:11px;font-weight:600;">⚠️ 自薦信草稿共 ${draftLen} 字，超過欄位上限 ${maxChars} 字（超出 ${draftLen - maxChars} 字）！請填入後手動精簡再投遞。</div>`
      : "";

    let noticeHtml = "";
    if (youratorApplyState.lastFillNotice) {
      const n = youratorApplyState.lastFillNotice;
      const nStyle =
        n.type === "warning"
          ? "background:#fffbeb;border:1px solid #f59e0b;color:#92400e;"
          : n.type === "error"
            ? "background:#fef2f2;border:1px solid #fca5a5;color:#991b1b;"
            : "background:#ecfdf5;border:1px solid #86efac;color:#065f46;";
      noticeHtml = `<div style="margin-top:6px;padding:5px 8px;border-radius:6px;font-size:11px;font-weight:600;${nStyle}">${escapeHtml(n.text)}</div>`;
    }

    bodyHtml = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span style="font-weight:700;color:#1E3A8A;">Job Tracker</span>
          ${tierBadge}
          ${cvVersion && cvPlacedNearDropdown ? inlineCvBadgeHtml : ""}
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          ${fillControlHtml}
          ${refreshBtnHtml}
        </div>
      </div>
      ${cvVersion && !cvPlacedNearDropdown ? inlineCvBadgeHtml : ""}
      ${overLimitWarnHtml}
      ${noticeHtml}
    `;
  }

  bar.innerHTML = bodyHtml;

  const refreshBtn = bar.querySelector("#jts-modal-refresh-btn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      loadYouratorApplyRecord({ forceRefresh: true });
    });
  }

  const openDrawerBtn = bar.querySelector("#jts-modal-open-drawer-btn");
  if (openDrawerBtn) {
    openDrawerBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openDrawer();
    });
  }

  const fillBtn = bar.querySelector("#jts-fill-cover-letter-btn");
  if (fillBtn) {
    fillBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleFillYouratorCoverLetter();
    });
  }
}

function handleFillYouratorCoverLetter() {
  const textareaEl =
    youratorApplyState.activeTextareaEl?.isConnected
      ? youratorApplyState.activeTextareaEl
      : findYouratorCoverLetterTextarea();

  if (!textareaEl) {
    youratorApplyState.lastFillNotice = {
      type: "error",
      text: "⚠️ 找不到 Yourator 自我推薦信輸入欄位，請手動貼上。",
    };
    renderYouratorApplyHelper();
    return;
  }

  const record = getCachedRecordForYouratorApply();
  const coverLetter = String(record?.coverLetter || "").trim();
  if (!coverLetter) {
    youratorApplyState.lastFillNotice = {
      type: "error",
      text: "尚無 MCP 自薦信草稿可填入。",
    };
    renderYouratorApplyHelper();
    return;
  }

  const draftLen = coverLetter.length;
  const maxChars = getYouratorTextareaMaxChars(textareaEl);
  setTextareaValueFrameworkSafe(textareaEl, coverLetter);
  try {
    textareaEl.focus({ preventScroll: true });
  } catch (_) {}

  const updateNoticeAfterFill = () => {
    const actualLen = textareaEl.value.length;
    if (maxChars > 0 && draftLen > maxChars) {
      if (actualLen < draftLen) {
        youratorApplyState.lastFillNotice = {
          type: "warning",
          text: `⚠️ 草稿原長 ${draftLen} 字（超過 ${maxChars} 字上限），欄位已截斷至 ${actualLen} 字，請檢查結尾並手動精簡後再投遞！`,
        };
      } else {
        youratorApplyState.lastFillNotice = {
          type: "warning",
          text: `⚠️ 已填入全文（${actualLen} 字），超過上限 ${maxChars} 字，投遞前請手動精簡！`,
        };
      }
    } else {
      const lenLabel =
        maxChars > 0 ? `${actualLen}/${maxChars} 字` : `${actualLen} 字`;
      youratorApplyState.lastFillNotice = {
        type: "success",
        text: `✅ 已填入客製自薦信（${lenLabel}）— 請確認履歷與內容後手動點「確定投遞」`,
      };
    }
    renderYouratorApplyHelper();
  };

  updateNoticeAfterFill();
  setTimeout(() => {
    if (
      textareaEl.isConnected &&
      maxChars > 0 &&
      draftLen > maxChars &&
      textareaEl.value.length !== draftLen
    ) {
      updateNoticeAfterFill();
    }
  }, 80);
}

async function loadYouratorApplyRecord({ forceRefresh = false } = {}) {
  if (!isYouratorCheckResumePage()) return;
  const targetCanonicalUrl = getYouratorCanonicalJobUrl();
  youratorApplyState.canonicalUrl = targetCanonicalUrl;

  const cached = !forceRefresh ? getCachedRecordForYouratorApply() : null;
  if (cached) {
    youratorApplyState.lookupStatus = "ready";
    youratorApplyState.lookupError = "";
    renderYouratorApplyHelper();
    return;
  }

  youratorApplyState.lookupStatus = "loading";
  youratorApplyState.lookupError = "";
  renderYouratorApplyHelper();

  scrapedCache = scrapeYouratorCheckResumePage();
  const res = await lookupCurrentJobRecord({ forceRefresh });
  if (
    !isYouratorCheckResumePage() ||
    getYouratorCanonicalJobUrl() !== targetCanonicalUrl
  ) {
    return;
  }

  if (res?.ok) {
    youratorApplyState.lookupStatus = "ready";
    youratorApplyState.lookupError = "";
  } else {
    youratorApplyState.lookupStatus = "error";
    youratorApplyState.lookupError = res?.error || "無法連線至 Google Sheet";
  }
  renderYouratorApplyHelper();
}

function refreshYouratorApplyHelperIfOpen() {
  if (
    isYouratorCheckResumePage() &&
    youratorApplyState.activeTextareaEl &&
    youratorApplyState.activeTextareaEl.isConnected
  ) {
    youratorApplyState.lookupStatus = "ready";
    renderYouratorApplyHelper();
  }
}

function snapshotYouratorApplyPage(textareaEl) {
  const link = getYouratorCanonicalJobUrl();
  const scraped = scrapeYouratorCheckResumePage();
  const cachedRecord = getCachedRecordForYouratorApply() || currentRecord;
  const liveTextarea =
    textareaEl && textareaEl.isConnected
      ? textareaEl
      : youratorApplyState.activeTextareaEl?.isConnected
        ? youratorApplyState.activeTextareaEl
        : findYouratorCoverLetterTextarea();

  const domCvVersion = readYouratorSelectedResumeLabel();
  const fallbackCvVersion = String(cachedRecord?.cvVersion || "").trim();
  const cvVersion = domCvVersion || fallbackCvVersion;
  const appliedDate = getTodayLocalYmd();
  const coverLetter = String(liveTextarea?.value || "").trim();

  const snapshot = {
    link,
    source: "Yourator",
    region: scraped.region || "TW",
    visa: scraped.visa || "Local (TW)",
    company: scraped.company || cachedRecord?.company || "",
    role: scraped.role || cachedRecord?.role || "",
    comp: scraped.rawSalary || "",
    location: scraped.location || "",
    workMode: scraped.workMode || "Onsite",
    jdSummary: String(scraped.jdText || "").trim().slice(0, 4000),
    cvVersion,
    cvVersionSource: domCvVersion
      ? "page"
      : fallbackCvVersion
        ? "sheet"
        : "none",
    appliedDate,
  };
  if (coverLetter) {
    snapshot.coverLetter = coverLetter;
  }
  return snapshot;
}

function isYouratorSubmitButtonElement(el) {
  if (!el || isJtsOwnedNode(el)) return false;
  const text = getNormalizedButtonText(el);
  if (!text || text.length > 20) return false;
  return (
    text === "確定投遞" ||
    /^(?:確定投遞|確認投遞|送出履歷|確定應徵|確認應徵|立即投遞)$/.test(text) ||
    (text.includes("確定投遞") && text.length <= 16)
  );
}

function hasYouratorApplySuccessSignal() {
  const swalSuccess = document.querySelector(
    ".swal2-popup .swal2-success, .swal-icon--success",
  );
  if (swalSuccess && isElementVisible(swalSuccess)) return true;

  const candidates = document.querySelectorAll(
    '[role="dialog"], [role="alertdialog"], [role="status"], [role="alert"], #modals, #flash-messages, .modal, .dialog, .toast, .banner, .swal2-popup, [class*="modal"], [class*="dialog"], [class*="toast"], [class*="flash"], [class*="alert"], [class*="notice"], [class*="success"], [class*="complete"]',
  );
  const successRe =
    /投遞成功|應徵成功|已完成投遞|已完成應徵|履歷已寄出|履歷已送出|成功投遞|已收到您的應徵|已成功應徵|已將您的履歷送出/;
  for (const el of candidates) {
    if (isJtsOwnedNode(el) || !isElementVisible(el)) continue;
    const txt = getCleanTextWithoutJts(el);
    if (txt.length <= 1500 && successRe.test(txt)) {
      return true;
    }
  }
  return false;
}

function hasYouratorApplyFailureAlert(scope = document) {
  const candidates = scope.querySelectorAll(
    '[role="alert"], #flash-messages, .alert-danger, .error, .is-invalid, .text-danger, .swal2-popup, [class*="error"], [class*="fail"], [class*="toast"], [class*="flash"]',
  );
  const failRe =
    /投遞失敗|應徵失敗|送出失敗|無法應徵|無法投遞|系統忙碌|系統發生錯誤|請稍後再試|請先登入|請重新登入|網路異常|請選擇.*履歷|履歷完整度未達/;
  for (const el of candidates) {
    if (isJtsOwnedNode(el) || !isElementVisible(el)) continue;
    const txt = getCleanTextWithoutJts(el).trim();
    if (txt.length > 0 && txt.length <= 500 && failRe.test(txt)) {
      return true;
    }
  }
  return false;
}

function isYouratorJobPageMarkedApplied() {
  if (!isYouratorJobPage()) return false;
  const applyBtns = document.querySelectorAll(
    ".basic-info .apply-button, .apply-button",
  );
  for (const el of applyBtns) {
    if (isJtsOwnedNode(el) || !isElementVisible(el)) continue;
    const text = getNormalizedButtonText(el);
    if (/已應徵|已投遞|已送出履歷/.test(text)) return true;
  }
  return false;
}

function stopYouratorSubmitWatch() {
  const w = youratorApplyState.submitWatcher;
  if (!w) return;
  if (w.intervalId) clearInterval(w.intervalId);
  if (w.timeoutId) clearTimeout(w.timeoutId);
  if (w.domObserver) {
    try {
      w.domObserver.disconnect();
    } catch (_) {}
  }
  youratorApplyState.submitWatcher = null;
}

function showYouratorAppliedFallbackToast(snapshot, customMsg) {
  const cvHint = snapshot.cvVersion ? `（${snapshot.cvVersion}）` : "";
  showJtsToast({
    id: "apply-sync",
    variant: "warning",
    message:
      customMsg ||
      `未能自動確認 Yourator 投遞結果，若已送出可一鍵標記 Applied${cvHint} 至 Google Sheet。`,
    actionLabel: "✓ 標記已投遞 (Applied)",
    onAction: () => syncYouratorAppliedToSheet(snapshot, { force: true }),
    durationMs: 25000,
  });
}

async function syncYouratorAppliedToSheet(snapshot, { force = false } = {}) {
  const canonicalUrl =
    snapshot?.link || snapshot?.canonicalUrl || getYouratorCanonicalJobUrl();
  const normUrl = normalizeJobUrl(canonicalUrl);
  if (
    !force &&
    normUrl &&
    (isYouratorUrlSyncedInSession(normUrl) ||
      youratorApplyState.inFlightAppliedUrls.has(normUrl))
  ) {
    return { ok: true, skippedDuplicate: true };
  }

  if (normUrl) {
    youratorApplyState.inFlightAppliedUrls.add(normUrl);
  }

  const appliedDate = snapshot?.appliedDate || getTodayLocalYmd();
  const cvVersion = String(snapshot?.cvVersion || "").trim();
  const coverLetter = String(snapshot?.coverLetter || "").trim();
  const lastSynced = new Date().toLocaleString("zh-TW", { hour12: false });

  showJtsToast({
    id: "apply-sync",
    variant: "info",
    message: "⏳ 偵測到 Yourator 投遞送出，正在同步 Applied 至 Google Sheet...",
    durationMs: 0,
  });

  try {
    const jobId =
      snapshot?.jobId || extractYouratorJobIdFromUrl(canonicalUrl);
    const cachedJob = jobId
      ? await loadYouratorJobPageCacheAsync(jobId)
      : null;
    const sameScrapedCache =
      scrapedCache && normalizeJobUrl(scrapedCache.link || "") === normUrl
        ? scrapedCache
        : null;
    const enrichedSnapshot = {
      link: canonicalUrl,
      source: snapshot?.source || sameScrapedCache?.source || "Yourator",
      region:
        snapshot?.region || sameScrapedCache?.region || cachedJob?.region || "TW",
      visa:
        snapshot?.visa ||
        sameScrapedCache?.visa ||
        cachedJob?.visa ||
        "Local (TW)",
      company:
        snapshot?.company ||
        sameScrapedCache?.company ||
        cachedJob?.company ||
        "",
      role: snapshot?.role || sameScrapedCache?.role || cachedJob?.role || "",
      comp:
        snapshot?.comp ||
        snapshot?.rawSalary ||
        sameScrapedCache?.rawSalary ||
        cachedJob?.rawSalary ||
        "",
      location:
        snapshot?.location ||
        sameScrapedCache?.location ||
        cachedJob?.location ||
        "",
      workMode:
        snapshot?.workMode ||
        sameScrapedCache?.workMode ||
        cachedJob?.workMode ||
        "Onsite",
      jdSummary:
        snapshot?.jdSummary ||
        snapshot?.jdText ||
        sameScrapedCache?.jdText ||
        cachedJob?.jdText ||
        "",
      cvVersion,
      appliedDate,
      coverLetter,
    };
    const fallbackRecord = buildAppliedFallbackRecord(enrichedSnapshot, {
      source: "Yourator",
      region: "TW",
      visa: "Local (TW)",
      link: canonicalUrl,
      lastSynced,
    });
    const canAutoCreate = Boolean(
      fallbackRecord.link || fallbackRecord.company || fallbackRecord.role,
    );

    const message = {
      type: "MARK_JOB_APPLIED",
      link: canonicalUrl,
      url: canonicalUrl,
      company: enrichedSnapshot.company,
      role: enrichedSnapshot.role,
      status: "Applied",
      appliedDate,
      cvVersion,
      lastSynced,
    };
    if (coverLetter) {
      message.coverLetter = coverLetter;
    }
    if (canAutoCreate) {
      message.createIfMissing = true;
      message.fallbackRecord = fallbackRecord;
    }

    let res = await sendRuntimeMessage(message);
    let wasAutoCreated = Boolean(res?.ok && res.created);

    // Backward-compatibility fallback when deployed Apps Script hasn't added createIfMissing yet
    if (
      canAutoCreate &&
      (res?.notFound || (res?.ok && res.found === false && !res.created))
    ) {
      showJtsToast({
        id: "apply-sync",
        variant: "info",
        message: "⏳ 此職缺尚未建檔，正在自動新增並同步 Applied 至 Google Sheet...",
        durationMs: 0,
      });
      const saveRes = await sendRuntimeMessage({
        type: "SAVE_JOB",
        record: fallbackRecord,
      });
      if (saveRes?.ok && saveRes.rowIndex) {
        wasAutoCreated = true;
        res = {
          ok: true,
          created: true,
          rowIndex: saveRes.rowIndex,
          tier: saveRes.tier ?? "",
          totalScore: saveRes.totalScore ?? "",
          record: {
            ...fallbackRecord,
            rowIndex: saveRes.rowIndex,
            tier: saveRes.tier ?? "",
            totalScore: saveRes.totalScore ?? "",
          },
        };
      } else {
        showJtsToast({
          id: "apply-sync",
          variant: "error",
          message: `⚠️ 自動建檔失敗：${(saveRes?.error || "未收到回應").slice(0, 90)}`,
          actionLabel: "🔄 重試同步",
          onAction: () =>
            syncYouratorAppliedToSheet(enrichedSnapshot, { force: true }),
          durationMs: 14000,
        });
        return saveRes;
      }
    }

    if (res?.ok && (res.record || res.rowIndex)) {
      if (normUrl) {
        markYouratorUrlSyncedInSession(normUrl);
      }
      clearPendingYouratorApplySnapshot(jobId);

      const currentPageNorm = normalizeJobUrl(getYouratorCanonicalJobUrl());
      const isSameJobPage = isYouratorJobPage() && normUrl === currentPageNorm;
      const updatedRecord = res.record || {
        ...(isSameJobPage ? currentRecord || {} : {}),
        ...(wasAutoCreated ? fallbackRecord : {}),
        rowIndex: res.rowIndex,
        tier: res.tier,
        totalScore: res.totalScore,
        status: "Applied",
        appliedDate,
        ...(cvVersion ? { cvVersion } : {}),
        ...(coverLetter ? { coverLetter } : {}),
      };
      const resolvedCv = String(
        updatedRecord.cvVersion || cvVersion || "",
      ).trim();

      if (!isSameJobPage) {
        scrapedCache = {
          ...(scrapedCache || {}),
          link: canonicalUrl,
          region: updatedRecord.region || fallbackRecord.region,
          visa: updatedRecord.visa || fallbackRecord.visa,
          source: updatedRecord.source || fallbackRecord.source,
          status: "Applied",
          company: updatedRecord.company || fallbackRecord.company,
          role: updatedRecord.role || fallbackRecord.role,
          rawSalary: updatedRecord.comp || fallbackRecord.comp,
          location: updatedRecord.location || fallbackRecord.location,
          workMode: updatedRecord.workMode || fallbackRecord.workMode,
          jdText: updatedRecord.jdSummary || fallbackRecord.jdSummary,
        };
      }

      if (isSameJobPage) {
        currentRecord = updatedRecord;
        currentRecordUrl = normUrl;
        sheetLookupUrl = normUrl;

        if (youratorApplyState.badgeResetTimer) {
          clearTimeout(youratorApplyState.badgeResetTimer);
        }
        const badgeLabel = wasAutoCreated
          ? resolvedCv
            ? `✓ 已自動建檔 Applied (${resolvedCv})`
            : "✓ 已自動建檔並同步 Applied"
          : resolvedCv
            ? `✓ 已同步 Applied (${resolvedCv})`
            : "✓ 已同步 Applied 至 Sheet";
        injectButton(badgeLabel, true, "#059669");
        youratorApplyState.badgeResetTimer = setTimeout(() => {
          youratorApplyState.badgeResetTimer = null;
          if (
            isYouratorJobPage() &&
            normalizeJobUrl(getYouratorCanonicalJobUrl()) ===
              currentRecordUrl &&
            currentRecord
          ) {
            updateTriggerButtonFromRecord(currentRecord);
          }
        }, 8000);

        const drawer = document.getElementById("jts-drawer");
        if (drawer && drawer.style.display !== "none" && scrapedCache) {
          renderDrawerForm(drawer);
        }
      } else {
        currentRecord = updatedRecord;
        currentRecordUrl = normUrl;
        sheetLookupUrl = normUrl;
      }

      const rowIndexLabel = updatedRecord.rowIndex
        ? `第 ${updatedRecord.rowIndex} 列`
        : "Sheet";
      const cvSuffix = resolvedCv ? ` (${resolvedCv})` : "";
      if (wasAutoCreated) {
        showJtsToast({
          id: "apply-sync",
          variant: "success",
          message: `✓ 此職缺尚未建檔，已自動新增並同步 Applied${cvSuffix}（${rowIndexLabel} · ${appliedDate}）`,
          actionLabel: "✏️ 檢視 / 編輯",
          onAction: () => openDrawer({ skipScrape: true }),
          durationMs: 10000,
        });
      } else {
        showJtsToast({
          id: "apply-sync",
          variant: "success",
          message: `✓ 已同步 Applied${cvSuffix}（${rowIndexLabel} · ${appliedDate}）`,
          durationMs: 7000,
        });
      }
      return res;
    }

    if (res?.notFound || (res?.ok && res.found === false)) {
      clearPendingYouratorApplySnapshot(jobId);
      scrapedCache = {
        link: canonicalUrl,
        region: fallbackRecord.region,
        visa: fallbackRecord.visa,
        source: "Yourator",
        status: "Applied",
        role: fallbackRecord.role,
        company: fallbackRecord.company,
        rawSalary: fallbackRecord.comp,
        location: fallbackRecord.location,
        jdText: fallbackRecord.jdSummary,
        workMode: fallbackRecord.workMode,
      };
      showJtsToast({
        id: "apply-sync",
        variant: "warning",
        message:
          "ℹ️ 此職缺尚未追蹤於 Google Sheet，請開啟 Track Job 建檔（已預填 Applied）。",
        actionLabel: "+ Track Job (Applied)",
        onAction: () =>
          openDrawer({
            defaultStatus: "Applied",
            appliedDate,
            cvVersion,
            coverLetter,
            skipScrape: !isYouratorJobPage(),
          }),
        durationMs: 18000,
      });
      return res;
    }

    showJtsToast({
      id: "apply-sync",
      variant: "error",
      message: `⚠️ 同步 Applied 失敗：${(res?.error || "未收到回應").slice(0, 90)}`,
      actionLabel: "🔄 重試同步",
      onAction: () => syncYouratorAppliedToSheet(snapshot, { force: true }),
      durationMs: 14000,
    });
    return res;
  } finally {
    if (normUrl) {
      youratorApplyState.inFlightAppliedUrls.delete(normUrl);
    }
  }
}

function startYouratorSubmitWatch(textareaEl, snapshot) {
  if (youratorApplyState.submitWatcher?.syncStarted) return;
  const normUrl = normalizeJobUrl(
    snapshot?.link || getYouratorCanonicalJobUrl(),
  );
  if (
    normUrl &&
    (isYouratorUrlSyncedInSession(normUrl) ||
      youratorApplyState.inFlightAppliedUrls.has(normUrl))
  ) {
    return;
  }

  stopYouratorSubmitWatch();

  const hadSuccessBefore = hasYouratorApplySuccessSignal();
  const watcher = {
    domObserver: null,
    intervalId: null,
    timeoutId: null,
    hadValidationError: false,
    syncStarted: false,
  };
  youratorApplyState.submitWatcher = watcher;

  const confirmAndSync = () => {
    if (watcher.syncStarted) return;
    watcher.syncStarted = true;
    stopYouratorSubmitWatch();
    syncYouratorAppliedToSheet(snapshot);
  };

  const checkStatus = () => {
    if (watcher.syncStarted) return;
    if (hasYouratorApplyFailureAlert(document)) {
      watcher.hadValidationError = true;
      return;
    }
    const newSuccess = !hadSuccessBefore && hasYouratorApplySuccessSignal();
    if (newSuccess && !watcher.hadValidationError) {
      confirmAndSync();
    }
  };

  if (document.body) {
    const domObserver = new MutationObserver(() => {
      checkStatus();
    });
    domObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "disabled", "aria-disabled"],
    });
    watcher.domObserver = domObserver;
  }

  watcher.intervalId = setInterval(checkStatus, 200);
  watcher.timeoutId = setTimeout(() => {
    const shouldShowFallback =
      !watcher.syncStarted &&
      !(normUrl && isYouratorUrlSyncedInSession(normUrl)) &&
      !(normUrl && youratorApplyState.inFlightAppliedUrls.has(normUrl)) &&
      !hasYouratorApplyFailureAlert(document);
    stopYouratorSubmitWatch();
    if (shouldShowFallback) {
      showYouratorAppliedFallbackToast(snapshot);
    }
  }, JTS_SUBMIT_WATCH_TIMEOUT_MS);
}

function teardownYouratorApplyHelper({ keepSubmitWatcher = true } = {}) {
  const bar = document.getElementById("jts-apply-helper-bar");
  if (bar) bar.remove();
  const cvBadge = document.getElementById("jts-cv-reminder-badge");
  if (cvBadge) cvBadge.remove();

  youratorApplyState.activeTextareaEl = null;
  youratorApplyState.canonicalUrl = "";
  youratorApplyState.lookupStatus = "idle";
  youratorApplyState.lookupError = "";
  youratorApplyState.lastFillNotice = null;

  if (!keepSubmitWatcher) {
    stopYouratorSubmitWatch();
  }
}

function scanForYouratorCheckResumePage() {
  if (!isYouratorCheckResumePage()) {
    if (youratorApplyState.activeTextareaEl) {
      teardownYouratorApplyHelper({ keepSubmitWatcher: false });
    }
    return;
  }

  const textareaEl = findYouratorCoverLetterTextarea();
  if (!textareaEl) return;

  const targetCanonicalUrl = getYouratorCanonicalJobUrl();
  const isNewTarget =
    youratorApplyState.activeTextareaEl !== textareaEl ||
    youratorApplyState.canonicalUrl !== targetCanonicalUrl;

  youratorApplyState.activeTextareaEl = textareaEl;

  if (isNewTarget) {
    youratorApplyState.canonicalUrl = targetCanonicalUrl;
    youratorApplyState.lastFillNotice = null;
    loadYouratorApplyRecord({ forceRefresh: false });
  } else if (!document.getElementById("jts-apply-helper-bar")) {
    renderYouratorApplyHelper();
  }
}

function scheduleYouratorApplyScan(delayMs = 150) {
  if (youratorApplyState.scanTimer) clearTimeout(youratorApplyState.scanTimer);
  youratorApplyState.scanTimer = setTimeout(() => {
    youratorApplyState.scanTimer = null;
    scanForYouratorCheckResumePage();
  }, delayMs);
}

function initYouratorCheckResumeWatcher() {
  if (
    youratorApplyState.initialized ||
    !isYouratorCheckResumePage() ||
    !document.body
  ) {
    return;
  }
  youratorApplyState.initialized = true;

  const globalAbort = new AbortController();
  youratorApplyState.globalAbortController = globalAbort;

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (isJtsOwnedNode(m.target)) continue;
      if (
        m.type === "childList" &&
        (m.addedNodes.length > 0 || m.removedNodes.length > 0)
      ) {
        scheduleYouratorApplyScan(150);
        break;
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  youratorApplyState.observer = observer;

  // Strictly passive HITL observation when the user manually clicks "確定投遞"
  document.addEventListener(
    "click",
    (e) => {
      if (!isYouratorCheckResumePage() || isJtsOwnedNode(e.target)) return;
      const clickable = e.target?.closest?.(
        'button, [role="button"], input[type="submit"], a',
      );
      if (!clickable || isJtsOwnedNode(clickable)) return;
      if (
        clickable.disabled ||
        clickable.getAttribute("aria-disabled") === "true"
      ) {
        return;
      }
      if (!isYouratorSubmitButtonElement(clickable)) return;

      const liveTextarea = youratorApplyState.activeTextareaEl?.isConnected
        ? youratorApplyState.activeTextareaEl
        : findYouratorCoverLetterTextarea();
      const snapshot = snapshotYouratorApplyPage(liveTextarea);
      savePendingYouratorApplySnapshot(snapshot);
      startYouratorSubmitWatch(liveTextarea, snapshot);
    },
    { capture: true, passive: true, signal: globalAbort.signal },
  );

  window.addEventListener(
    "pagehide",
    () => {
      if (youratorApplyState.scanTimer) {
        clearTimeout(youratorApplyState.scanTimer);
      }
      if (youratorApplyState.badgeResetTimer) {
        clearTimeout(youratorApplyState.badgeResetTimer);
      }
      teardownYouratorApplyHelper({ keepSubmitWatcher: false });
      if (youratorApplyState.observer) {
        youratorApplyState.observer.disconnect();
        youratorApplyState.observer = null;
      }
      if (youratorApplyState.globalAbortController) {
        youratorApplyState.globalAbortController.abort();
        youratorApplyState.globalAbortController = null;
      }
      youratorApplyState.initialized = false;
    },
    { signal: globalAbort.signal },
  );

  scanForYouratorCheckResumePage();
  setTimeout(() => scanForYouratorCheckResumePage(), 400);
  setTimeout(() => scanForYouratorCheckResumePage(), 1200);
}

async function handleYouratorPostSubmitLanding() {
  if (!isYouratorPage() || isYouratorCheckResumePage()) return;
  const path = window.location.pathname.toLowerCase();
  if (/\/(sign_in|login|users\/sign_in)\b/.test(path)) return;

  const currentJobId = extractYouratorJobIdFromUrl(window.location.href);
  const pending = await loadPendingYouratorApplySnapshot(currentJobId);
  if (!pending || !pending.link) return;

  const landingKey = `${pending.jobId || pending.link}::${pending.savedAt}::${window.location.href}`;
  if (youratorApplyState.handledLandingKey === landingKey) return;

  const normUrl = normalizeJobUrl(pending.link);
  if (
    isYouratorUrlSyncedInSession(normUrl) ||
    youratorApplyState.inFlightAppliedUrls.has(normUrl)
  ) {
    youratorApplyState.handledLandingKey = landingKey;
    clearPendingYouratorApplySnapshot(pending.jobId);
    return;
  }

  if (hasYouratorApplyFailureAlert(document)) {
    return;
  }

  const isSameJob =
    isYouratorJobPage() &&
    normUrl === normalizeJobUrl(getYouratorCanonicalJobUrl());
  const isAppliedRoute =
    /\/(applied|apply_success|apply_complete|applications|apply_records|applied_jobs)\b/.test(
      path,
    ) || /\/jobs\/\d+\/(?:apply|applied|complete|success)\b/.test(path);
  const hasExplicitSuccess =
    hasYouratorApplySuccessSignal() ||
    (isSameJob && isYouratorJobPageMarkedApplied()) ||
    isAppliedRoute;

  if (hasExplicitSuccess) {
    youratorApplyState.handledLandingKey = landingKey;
    const res = await syncYouratorAppliedToSheet(pending);
    if (res?.ok) {
      clearPendingYouratorApplySnapshot(pending.jobId);
    }
    return;
  }

  // If redirected back to the same job page right after clicking 確定投遞 without an explicit
  // banner (e.g., transient flash toast), offer a non-intrusive 1-click confirmation toast
  // rather than silently risking a false positive.
  if (isSameJob && Date.now() - (pending.savedAt || 0) <= 2 * 60 * 1000) {
    youratorApplyState.handledLandingKey = landingKey;
    clearPendingYouratorApplySnapshot(pending.jobId);
    const cvHint = pending.cvVersion ? `（${pending.cvVersion}）` : "";
    showYouratorAppliedFallbackToast(
      pending,
      `已從 Yourator 投遞頁返回，若剛剛已送出可一鍵標記 Applied${cvHint} 至 Google Sheet。`,
    );
  }
}

if (isYouratorCheckResumePage()) {
  initYouratorCheckResumeWatcher();
} else if (isYouratorPage() && !isYouratorJobPage()) {
  handleYouratorPostSubmitLanding();
}

window.__jobTrackerSnapshotYouratorApply = () => {
  return snapshotYouratorApplyPage(
    youratorApplyState.activeTextareaEl || findYouratorCoverLetterTextarea(),
  );
};

window.__jobTrackerTestYouratorAppliedSync = async (overrides = {}) => {
  const scraped = isYouratorCheckResumePage() ? null : scrapeCurrentPage();
  const base = isYouratorCheckResumePage()
    ? window.__jobTrackerSnapshotYouratorApply()
    : {
        link: getYouratorCanonicalJobUrl(),
        source: "Yourator",
        region: scraped?.region || "TW",
        visa: scraped?.visa || "Local (TW)",
        company: scraped?.company || "",
        role: scraped?.role || "",
        comp: scraped?.rawSalary || "",
        location: scraped?.location || "",
        workMode: scraped?.workMode || "Onsite",
        jdSummary: String(scraped?.jdText || "").trim().slice(0, 4000),
        cvVersion: String(currentRecord?.cvVersion || "").trim(),
        appliedDate: getTodayLocalYmd(),
      };
  const snapshot = {
    ...base,
    ...(overrides.link ? { link: overrides.link } : {}),
    ...(overrides.company !== undefined ? { company: overrides.company } : {}),
    ...(overrides.role !== undefined ? { role: overrides.role } : {}),
    ...(overrides.cvVersion !== undefined
      ? { cvVersion: String(overrides.cvVersion).trim() }
      : {}),
    ...(overrides.appliedDate !== undefined
      ? { appliedDate: String(overrides.appliedDate).trim() }
      : {}),
  };
  if (overrides.coverLetter !== undefined) {
    const cl = String(overrides.coverLetter).trim();
    if (cl) snapshot.coverLetter = cl;
    else delete snapshot.coverLetter;
  }

  if (overrides.resetDedupe !== false) {
    clearYouratorUrlSyncedInSession(normalizeJobUrl(snapshot.link));
  }

  if (overrides.dryRun) {
    console.log("[JTS-Test-Yourator] Dry-run snapshot:", snapshot);
    return { ok: true, dryRun: true, snapshot };
  }

  if (overrides.simulateTimeout) {
    console.log(
      "[JTS-Test-Yourator] Showing fallback toast with snapshot:",
      snapshot,
    );
    showYouratorAppliedFallbackToast(snapshot);
    return { ok: true, simulatedTimeout: true, snapshot };
  }

  console.log(
    "[JTS-Test-Yourator] Sending MARK_JOB_APPLIED with snapshot:",
    snapshot,
  );
  const res = await syncYouratorAppliedToSheet(snapshot, { force: true });
  console.log("[JTS-Test-Yourator] Result:", res);
  return res;
};

// Safe dev test hooks (available in DevTools Console when switched to the "Job Tracker Sync" isolated context).
// Never clicks 104 submit buttons or triggers any real 104 application.
window.__jobTrackerSnapshot104Modal = () => {
  const detected = find104ApplyModal();
  const modalEl = detected?.modalEl || applyModalState.activeModalEl || null;
  const textareaEl =
    detected?.textareaEl || applyModalState.activeTextareaEl || null;
  return snapshot104ApplyModal(modalEl, textareaEl);
};

window.__jobTrackerTestAppliedSync = async (overrides = {}) => {
  const base = window.__jobTrackerSnapshot104Modal();
  const snapshot = {
    ...base,
    ...(overrides.link ? { link: overrides.link } : {}),
    ...(overrides.company !== undefined ? { company: overrides.company } : {}),
    ...(overrides.role !== undefined ? { role: overrides.role } : {}),
    ...(overrides.cvVersion !== undefined
      ? { cvVersion: String(overrides.cvVersion).trim() }
      : {}),
    ...(overrides.appliedDate !== undefined
      ? { appliedDate: String(overrides.appliedDate).trim() }
      : {}),
  };
  if (overrides.coverLetter !== undefined) {
    const cl = String(overrides.coverLetter).trim();
    if (cl) snapshot.coverLetter = cl;
    else delete snapshot.coverLetter;
  }

  if (overrides.resetDedupe !== false) {
    clear104UrlSyncedInSession(normalizeJobUrl(snapshot.link));
  }

  if (overrides.dryRun) {
    console.log("[JTS-Test] Dry-run snapshot:", snapshot);
    return { ok: true, dryRun: true, snapshot };
  }

  if (overrides.simulateTimeout) {
    console.log("[JTS-Test] Showing 10s fallback toast with snapshot:", snapshot);
    show104AppliedFallbackToast(snapshot);
    return { ok: true, simulatedTimeout: true, snapshot };
  }

  console.log("[JTS-Test] Sending MARK_JOB_APPLIED with snapshot:", snapshot);
  const res = await sync104AppliedToSheet(snapshot, { force: true });
  console.log("[JTS-Test] Result:", res);
  return res;
};

// Wait until the job-site SPA renders the job detail (or JobStore list), then inject button & sync
let lastJobKey = null;
setInterval(async () => {
  if (is104JobStorePage()) {
    const currentTab = getJobStoreTabStatus();
    if (jobStoreState.tabStatus !== currentTab) {
      resetJobStoreTabState(currentTab);
      const batchDrawer = document.getElementById("jts-batch-drawer");
      if (batchDrawer) batchDrawer.style.display = "none";
      updateJobStoreTriggerButton();
      if (!jobStoreState.sheetLoaded && !jobStoreState.sheetLoading) {
        await refreshSheetJobsCache();
      }
      return;
    }
    if (
      jobStoreState.sheetLoading ||
      jobStoreState.autoCollecting ||
      jobStoreState.isFetchingJds
    ) {
      return;
    }
    const now = Date.now();
    if (now - jobStoreState.tabSwitchedAt < 650) {
      return;
    }
    if (now - jobStoreState.lastPollAt < 1200) {
      return;
    }
    jobStoreState.lastPollAt = now;
    syncJobStoreVisibleData();
    return;
  }

  if (is104ApplyDonePage()) {
    await handle104ApplyDonePage();
    return;
  }

  if (is104JobPage() && !applyModalState.initialized) {
    init104ApplyModalWatcher();
  }

  if (isYouratorCheckResumePage()) {
    if (!youratorApplyState.initialized) {
      initYouratorCheckResumeWatcher();
    } else {
      scanForYouratorCheckResumePage();
    }
  } else if (isYouratorPage()) {
    if (youratorApplyState.activeTextareaEl) {
      teardownYouratorApplyHelper({ keepSubmitWatcher: false });
    }
    if (!isYouratorJobPage()) {
      await handleYouratorPostSubmitLanding();
    }
  }

  const jobKey = getCurrentJobReadyKey();

  if (!jobKey) {
    if (lastJobKey !== null) {
      lastJobKey = null;
      currentRecord = null;
      currentRecordUrl = "";
      sheetLookupUrl = "";
      pendingSheetLookup = null;
      teardown104ApplyModal({ keepSubmitWatcher: false });
      const btn = document.getElementById("jts-trigger-btn");
      if (btn) btn.remove();
      removeDeclineButton();
      const drawer = document.getElementById("jts-drawer");
      if (drawer) drawer.style.display = "none";
    }
    return;
  }

  if (jobKey !== lastJobKey) {
    const prevJobKey = lastJobKey;
    lastJobKey = jobKey;
    const nextCanonicalNorm = normalizeJobUrl(
      is104JobPage()
        ? get104CanonicalJobUrl()
        : isYouratorPage()
          ? getYouratorCanonicalJobUrl()
          : isLinkedInPage()
            ? getLinkedInCanonicalUrl()
            : location.href.split("?")[0].split("#")[0].replace(/\/+$/, ""),
    );
    const sameUrlAlreadyLoaded =
      prevJobKey === null &&
      Boolean(nextCanonicalNorm) &&
      (sheetLookupUrl === nextCanonicalNorm ||
        pendingSheetLookup?.normUrl === nextCanonicalNorm);
    if (!sameUrlAlreadyLoaded) {
      currentRecord = null;
      currentRecordUrl = "";
      sheetLookupUrl = "";
      pendingSheetLookup = null;
      teardown104ApplyModal({ keepSubmitWatcher: false });
    }
    const btn = document.getElementById("jts-trigger-btn");
    if (btn) btn.remove();
    removeDeclineButton();
    const drawer = document.getElementById("jts-drawer");
    if (drawer) drawer.style.display = "none";

    if (jobKey.endsWith("::104_CLOSED") || jobKey.endsWith("::YOURATOR_CLOSED")) {
      await handleClosed104JobPage();
      return;
    }

    scrapedCache = scrapeCurrentPage();
    injectButton("+ Track Job", false);
    await syncWithSheet();
    if (is104JobPage()) {
      scanFor104ApplyModal();
    } else if (isYouratorJobPage()) {
      await handleYouratorPostSubmitLanding();
    }
  } else if (!document.getElementById("jts-trigger-btn")) {
    if (jobKey.endsWith("::104_CLOSED") || jobKey.endsWith("::YOURATOR_CLOSED")) {
      return;
    }

    scrapedCache = scrapeCurrentPage();
    injectButton("+ Track Job", false);
    await syncWithSheet();
    if (isYouratorJobPage()) {
      await handleYouratorPostSubmitLanding();
    }
  } else if (isYouratorJobPage()) {
    await handleYouratorPostSubmitLanding();
  }
}, 400);
