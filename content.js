let currentRecord = null;
let scrapedCache = null;

const MESSAGE_TIMEOUT_MS = {
  default: 75000,
  SCORE_JD: 210000,
  BATCH_UPSERT_JOBS: 120000,
  BATCH_UPDATE_STATUS: 90000,
  FETCH_104_JD: 30000,
};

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
  return String(url).split("?")[0].replace(/\/+$/, "").toLowerCase();
}

function extractJsonArrayFromText(rawText) {
  const trimmed = (rawText || "").trim();
  if (!trimmed) {
    throw new Error("請先貼上 ChatGPT 或 Gemini 的回覆內容");
  }

  const fencedMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  let candidate =
    fencedMatches.length > 0
      ? fencedMatches[fencedMatches.length - 1][1].trim()
      : trimmed;

  if (!candidate.startsWith("[")) {
    const start = candidate.indexOf("[");
    const end = candidate.lastIndexOf("]");
    if (start !== -1 && end !== -1 && end > start) {
      candidate = candidate.slice(start, end + 1);
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch (err) {
    throw new Error("JSON 陣列格式解析失敗：" + err.message);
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

  const titleAtMatch = (document.title || "").match(/\bat\s+([^|–—]+)$/i);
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

function scrapeCurrentPage() {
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
      bottom: isGreenhousePage() ? "84px" : "24px",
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
        "Closed",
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

  const manualBox = drawer.querySelector("#jts-manual-box");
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
  return h1 ? `${baseUrl}::${h1}` : null;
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
  chunkSize: 8,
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
    text = `✓ ${tierTxt} (${scoreTxt})${statusTxt}`;

    if (match.status === "Closed") {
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
      if (m.status !== "Closed") needCloseSync++;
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
  const size = Number(jobStoreState.chunkSize) || 8;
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
      if (isOff) return sheet.status !== "Closed";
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
      isOff
        ? `<div style="background:#fffbeb;border:1px solid #fde68a;color:#92400e;padding:8px;border-radius:6px;margin-bottom:10px;font-size:11px;">
            💡 若 Google Sheet 狀態欄有下拉驗證，請先在 Sheet 選單執行 <b>Job Tracker → 🏷️ 更新狀態下拉選單 (加入 Closed)</b>。
          </div>`
        : ""
    }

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

  drawer.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #e2e8f0;padding-bottom:10px;margin-bottom:10px;">
      <strong style="font-size:15px;color:#1E3A8A;">⚡ 104 批次評分與 Upsert</strong>
      <button id="jts-batch-close" style="border:none;background:none;font-size:18px;cursor:pointer;">✕</button>
    </div>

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
      <select id="jts-chunk-size" title="每組筆數" style="padding:6px;border-radius:6px;border:1px solid #cbd5e1;font-size:12px;">
        <option value="5" ${jobStoreState.chunkSize === 5 ? "selected" : ""}>5 筆/組</option>
        <option value="8" ${jobStoreState.chunkSize === 8 ? "selected" : ""}>8 筆/組 (推薦)</option>
        <option value="10" ${jobStoreState.chunkSize === 10 ? "selected" : ""}>10 筆/組</option>
      </select>
    </div>

    <details ${jobStoreState.chunks.length === 0 ? "open" : ""} style="border:1px solid #e2e8f0;border-radius:6px;margin-bottom:10px;background:#fff;">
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
                  return `
                  <label style="display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid #f8fafc;cursor:pointer;font-size:12px;">
                    <input type="checkbox" class="jts-job-chk" data-key="${escapeHtml(j.dedupeKey)}" ${checked ? "checked" : ""} ${!j.jobId ? "disabled" : ""} />
                    <div style="flex:1;min-width:0;">
                      <div style="font-weight:600;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(j.role)}</div>
                      <div style="font-size:11px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(j.company)}${j.location ? ` · ${escapeHtml(j.location)}` : ""}${j.rawSalary ? ` · ${escapeHtml(j.rawSalary)}` : ""}</div>
                    </div>
                    <span style="font-size:10px;padding:2px 6px;border-radius:999px;white-space:nowrap;background:${m ? "#dcfce7" : "#eff6ff"};color:${m ? "#166534" : "#1d4ed8"};">${m ? `✓ ${escapeHtml(m.tier || "Saved")}` : "🆕 New"}</span>
                  </label>`;
                })
                .join("")
        }
      </div>
    </details>

    <button id="jts-fetch-chunk-btn" style="width:100%;padding:9px;margin-bottom:10px;background:#1E3A8A;color:#fff;border:none;border-radius:6px;font-weight:700;font-size:13px;cursor:pointer;" ${jobStoreState.isFetchingJds || selectedCount === 0 ? "disabled" : ""}>
      ${jobStoreState.isFetchingJds ? "⏳ 抓取 JD 中..." : `📥 抓取 JD 並切分為 ${Math.max(1, Math.ceil(selectedCount / jobStoreState.chunkSize))} 組 Prompt（共 ${selectedCount} 筆）`}
    </button>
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
                    .map(
                      ({ id, record, preview, isUpdate }) => `
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding:5px 8px;border-bottom:1px solid #f1f5f9;font-size:11px;">
                      <div style="min-width:0;flex:1;">
                        <span style="color:#64748b;">#${id}</span>
                        <b>${escapeHtml(record.company)}</b> · ${escapeHtml(record.role)}
                      </div>
                      <span style="white-space:nowrap;font-weight:700;color:${preview.tier === "Tier S" ? "#b45309" : preview.tier === "Tier A" ? "#059669" : preview.tier === "Tier C" ? "#dc2626" : "#475569"};">${preview.tier} (${preview.totalScore})</span>
                      <span style="white-space:nowrap;font-size:10px;padding:1px 5px;border-radius:4px;background:${isUpdate ? "#fef3c7" : "#dbeafe"};color:${isUpdate ? "#92400e" : "#1e40af"};">${isUpdate ? "Update" : "Insert"}</span>
                    </div>`,
                    )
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
  `;

  // Wire up header & filter events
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

  drawer.querySelector("#jts-chunk-size").onchange = (e) => {
    jobStoreState.chunkSize = Number(e.target.value) || 8;
    renderJobStoreBatchDrawer(drawer);
  };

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

  drawer.querySelector("#jts-fetch-chunk-btn").onclick = () => {
    fetchJdsForSelectedAndChunk(drawer);
  };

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
    injectButton("+ Track Job", false);
    await syncWithSheet();
  } else if (!document.getElementById("jts-trigger-btn")) {
    scrapedCache = scrapeCurrentPage();
    injectButton("+ Track Job", false);
    await syncWithSheet();
  }
}, 400);
