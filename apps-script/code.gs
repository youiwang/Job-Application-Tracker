const SHEET_NAME = "Applications";
const SECRET_TOKEN =
  PropertiesService.getScriptProperties().getProperty("SECRET_TOKEN");

// Column mapping (1-indexed, matching your Applications tab: A=1, B=2, C=3 ... AJ=36)
const COLS = {
  tier: 1, // A (formula - do not overwrite)
  totalScore: 2, // B (formula - do not overwrite)
  status: 3, // C: 目前狀態
  source: 4, // D: 管道/內推
  link: 5, // E: Link
  company: 6, // F: 公司
  role: 7, // G: 職稱
  location: 8, // H: 地點
  workMode: 9, // I: 工作型態
  comp: 10, // J: 薪資/總包
  techStack: 11, // K: 技術
  mustHaveMatch: 12, // L: 基本條件匹配
  niceToHaveMatch: 13, // M: 加分條件匹配
  redFlags: 14, // N: 核心短板
  cvAction: 15, // O: 履歷調整重點
  scoreComp: 16, // P: 購買力 (1-5)
  scoreTech: 17, // Q: 技術與發展 (1-5)
  scoreLoc: 18, // R: 通勤與簽證 (1-5)
  scoreCult: 19, // S: 文化與福利 (1-5)
  qolMod: 20, // T: QoL加減分 (-2~+2)
  jdSummary: 21, // U: JD (存檔/摘要)
  notes: 22, // V: 評語
  region: 23, // W: 地區
  visa: 24, // X: 簽證/搬遷
  cvVersion: 25, // Y: 履歷版本
  appliedDate: 26, // Z: 履歷寄送時間
  oaDate: 27, // AA: OA/測驗
  round1: 28, // AB: 第1面
  round2: 29, // AC: 第2面
  round3: 30, // AD: 第3面+
  nextAction: 31, // AE: 下次追蹤日
  outcome: 32, // AF: 結束原因
  lastSynced: 33, // AG: 最後同步時間
  coverLetter: 34, // AH: Cover Letter (optional)
  postingFreshness: 35, // AI: 更新/活躍度 (optional reference)
  companyHealth: 36, // AJ: 公司體檢 (optional employee-perspective due diligence)
};
const MAX_TRACKED_COLS = COLS.companyHealth;

function normalizeUrl(url) {
  if (!url) return "";
  return url
    .split("?")[0]
    .replace(/\/+$/, "")
    .replace(/^https?:\/\/www\./i, "https://")
    .replace(/^http:\/\//i, "https://")
    .toLowerCase();
}

function normalizeMatchText(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/\s*_\s*/g, "_")
    .replace(/\s+/g, " ");
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON,
  );
}

function resolveTargetSheet(ss, requestedName, createIfMissing) {
  const targetName = String(requestedName || "").trim() || SHEET_NAME;
  let sheet = ss.getSheetByName(targetName);
  if (sheet || !createIfMissing || targetName === SHEET_NAME) {
    return { sheet, sheetName: targetName };
  }
  const template = ss.getSheetByName(SHEET_NAME);
  if (template) {
    sheet = template.copyTo(ss).setName(targetName);
    const lastRow = sheet.getLastRow();
    if (lastRow >= 4) {
      sheet.getRange(4, 1, lastRow - 3, sheet.getMaxColumns()).clearContent();
    }
    const maxInitRow = Math.min(sheet.getMaxRows(), 102);
    for (let r = 4; r <= maxInitRow; r++) {
      ensureRowFormulas(sheet, r);
    }
    SpreadsheetApp.flush();
  } else {
    sheet = ss.insertSheet(targetName);
  }
  return { sheet, sheetName: targetName };
}

function getActiveOrDefaultSheet(ss) {
  const active = ss.getActiveSheet();
  if (
    active &&
    active.getName() !== "Skill Gap 統計" &&
    active.getName() !== "Rubric & Benchmarks"
  ) {
    const companyHeader = String(active.getRange(3, COLS.company).getValue() || "").trim();
    const linkHeader = String(active.getRange(3, COLS.link).getValue() || "").trim();
    if (active.getName() === SHEET_NAME || (companyHeader && linkHeader)) {
      return active;
    }
  }
  return ss.getSheetByName(SHEET_NAME);
}

// READ: Lookup existing row by URL (or company + role), or list all rows when action=list
function doGet(e) {
  try {
    if (!e || !e.parameter || (e.parameter.token || "") !== SECRET_TOKEN) {
      return jsonResponse({ ok: false, error: "Unauthorized" });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const action = (e.parameter.action || "").trim();
    const { sheet, sheetName } = resolveTargetSheet(
      ss,
      e.parameter.sheetName,
      false,
    );
    if (!sheet) {
      if (sheetName !== SHEET_NAME) {
        return jsonResponse(
          action === "list"
            ? { ok: true, jobs: [], sheetName }
            : { ok: true, found: false, sheetName },
        );
      }
      return jsonResponse({
        ok: false,
        error: `找不到工作表 "${sheetName}"`,
      });
    }

    const lastRow = sheet.getLastRow();

    if (action === "list") {
      if (lastRow < 4) return jsonResponse({ ok: true, jobs: [] });
      const includeDetails = (e.parameter.includeDetails || "").trim() === "1";
      const colCount = Math.min(sheet.getMaxColumns(), MAX_TRACKED_COLS);
      const data = sheet.getRange(4, 1, lastRow - 3, colCount).getValues();
      const jobs = [];
      for (let i = 0; i < data.length; i++) {
        const row = data[i];
        const company = String(row[COLS.company - 1] || "").trim();
        const role = String(row[COLS.role - 1] || "").trim();
        const link = String(row[COLS.link - 1] || "").trim();
        if (!company && !role && !link) continue;
        const entry = {
          rowIndex: i + 4,
          tier: row[COLS.tier - 1] || "",
          totalScore: row[COLS.totalScore - 1],
          status: String(row[COLS.status - 1] || "").trim(),
          company,
          role,
          link,
          normalizedUrl: normalizeUrl(link),
          appliedDate: row[COLS.appliedDate - 1] || "",
        };
        if (includeDetails) {
          entry.region = String(row[COLS.region - 1] || "").trim();
          entry.location = String(row[COLS.location - 1] || "").trim();
          entry.workMode = String(row[COLS.workMode - 1] || "").trim();
          entry.visa = String(row[COLS.visa - 1] || "").trim();
          entry.comp = String(row[COLS.comp - 1] || "").trim();
          entry.techStack = String(row[COLS.techStack - 1] || "").trim();
          entry.mustHaveMatch = String(row[COLS.mustHaveMatch - 1] || "").trim();
          entry.niceToHaveMatch = String(row[COLS.niceToHaveMatch - 1] || "").trim();
          entry.redFlags = String(row[COLS.redFlags - 1] || "").trim();
          entry.cvAction = String(row[COLS.cvAction - 1] || "").trim();
          entry.scoreComp = row[COLS.scoreComp - 1];
          entry.scoreTech = row[COLS.scoreTech - 1];
          entry.scoreLoc = row[COLS.scoreLoc - 1];
          entry.scoreCult = row[COLS.scoreCult - 1];
          entry.qolMod = row[COLS.qolMod - 1];
          entry.jdSummary = String(row[COLS.jdSummary - 1] || "").trim();
          entry.notes = String(row[COLS.notes - 1] || "").trim();
          entry.source = String(row[COLS.source - 1] || "").trim();
          entry.cvVersion = String(row[COLS.cvVersion - 1] || "").trim();
          entry.lastSynced = row[COLS.lastSynced - 1] || "";
          entry.coverLetter = String(row[COLS.coverLetter - 1] || "").trim();
          entry.postingFreshness = String(row[COLS.postingFreshness - 1] || "").trim();
          entry.companyHealth = String(row[COLS.companyHealth - 1] || "").trim();
        }
        jobs.push(entry);
      }
      return jsonResponse({ ok: true, jobs });
    }

    if (lastRow < 4) return jsonResponse({ ok: true, found: false });

    const targetUrl = normalizeUrl(e.parameter.url || "");
    const targetCompany = normalizeMatchText(e.parameter.company || "");
    const targetRole = normalizeMatchText(e.parameter.role || "");
    const targetRolePrefix = targetRole.replace(/(?:\.{3}|…)+$/, "").trim();
    const isTruncatedRole =
      targetRole !== targetRolePrefix && targetRolePrefix.length >= 8;

    const colCount = Math.min(sheet.getMaxColumns(), MAX_TRACKED_COLS);
    const data = sheet.getRange(4, 1, lastRow - 3, colCount).getValues();

    for (let i = 0; i < data.length; i++) {
      const row = data[i];
      const rowUrl = normalizeUrl(String(row[COLS.link - 1] || ""));
      const rowCompany = normalizeMatchText(row[COLS.company - 1] || "");
      const rowRole = normalizeMatchText(row[COLS.role - 1] || "");

      const urlMatch = targetUrl && rowUrl && targetUrl === rowUrl;
      const companyMatch = targetCompany && rowCompany === targetCompany;
      const roleMatch =
        targetRole &&
        (rowRole === targetRole ||
          (isTruncatedRole && rowRole.startsWith(targetRolePrefix)));
      const nameMatch = companyMatch && roleMatch;

      if (urlMatch || nameMatch) {
        const record = { rowIndex: i + 4 };
        for (const [key, colIdx] of Object.entries(COLS)) {
          record[key] = colIdx <= colCount ? row[colIdx - 1] : "";
        }
        return jsonResponse({ ok: true, found: true, record });
      }
    }

    return jsonResponse({ ok: true, found: false });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message || String(err) });
  }
}

// Sort data rows (row 4 onward) by Active first / Inactive (Declined, Rejected, Ghosted, Closed) at bottom,
// then Tier (S -> A -> B -> C), then Total Score descending.
// Returns the updated row index of trackedRow (if provided).
function sortApplicationsSheet(sheet, trackedRow) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 4) return trackedRow || 0;

  const rowCount = lastRow - 3;
  const abcValues = sheet.getRange(4, 1, rowCount, 3).getValues();
  const companies = sheet.getRange(4, COLS.company, rowCount, 1).getValues();

  let lastDataIndex = -1;
  for (let i = rowCount - 1; i >= 0; i--) {
    if (
      String(companies[i][0] || "").trim() ||
      (trackedRow && i + 4 === trackedRow)
    ) {
      lastDataIndex = i;
      break;
    }
  }
  if (lastDataIndex <= 0) return trackedRow || 0;

  const numRows = lastDataIndex + 1;
  const TIER_RANK = {
    "Tier S": 4,
    "Tier A": 3,
    "Tier B": 2,
    "Tier C": 1,
  };
  const INACTIVE_STATUSES = {
    closed: true,
    declined: true,
    rejected: true,
    ghosted: true,
  };

  const keys = [];
  for (let i = 0; i < numRows; i++) {
    const company = String(companies[i][0] || "").trim();
    if (!company) {
      keys.push(-1 - i);
      continue;
    }
    const tierStr = String(abcValues[i][0] || "").trim();
    const tierRank = TIER_RANK[tierStr] || 0;
    const rawScore = abcValues[i][1];
    const scoreNum =
      rawScore !== "" && rawScore !== null && !isNaN(Number(rawScore))
        ? Number(rawScore)
        : -100;
    const statusStr = String(abcValues[i][2] || "").trim().toLowerCase();
    const activeGroup = INACTIVE_STATUSES[statusStr] ? 0 : 1;
    keys.push(
      activeGroup * 10000000000 +
        tierRank * 100000000 +
        (scoreNum + 100) * 100000 +
        Math.max(0, 100000 - i),
    );
  }

  let alreadySorted = true;
  for (let i = 1; i < keys.length; i++) {
    if (keys[i] > keys[i - 1]) {
      alreadySorted = false;
      break;
    }
  }
  if (alreadySorted) return trackedRow || 0;

  sheet.insertColumnAfter(sheet.getMaxColumns());
  const helperCol = sheet.getMaxColumns();
  try {
    sheet.getRange(4, helperCol, numRows, 1).setValues(keys.map((k) => [k]));
    sheet
      .getRange(4, 1, numRows, helperCol)
      .sort([{ column: helperCol, ascending: false }]);
  } finally {
    sheet.deleteColumn(helperCol);
  }
  SpreadsheetApp.flush();

  if (trackedRow && trackedRow >= 4 && trackedRow < 4 + numRows) {
    const targetKey = keys[trackedRow - 4];
    const sortedKeys = [...keys].sort((a, b) => b - a);
    return sortedKeys.indexOf(targetKey) + 4;
  }
  return trackedRow || 0;
}

function sortApplicationsMenu() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = getActiveOrDefaultSheet(ss);
  if (!sheet) {
    SpreadsheetApp.getUi().alert(`找不到工作表 "${SHEET_NAME}"`);
    return;
  }
  sortApplicationsSheet(sheet);
  ss.toast(
    `✅ 已將「${sheet.getName()}」依 Tier (S → A → B → C) 與總分由高到低完成排序（Declined / Closed / Rejected / Ghosted 已移至最底）！`,
    "Job Tracker",
  );
}

const VALID_STATUS_VALUES = [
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
];

function updateStatusValidation() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = getActiveOrDefaultSheet(ss);
  if (!sheet) {
    SpreadsheetApp.getUi().alert(`找不到工作表 "${SHEET_NAME}"`);
    return;
  }
  const numRows = Math.max(sheet.getMaxRows() - 3, 1);
  const rule = SpreadsheetApp.newDataValidation()
    .requireValueInList(VALID_STATUS_VALUES, true)
    .build();
  sheet.getRange(4, COLS.status, numRows, 1).setDataValidation(rule);
  SpreadsheetApp.flush();
  ss.toast(
    `✅ 已更新「${sheet.getName()}」C 欄狀態下拉選單（已包含 Declined）！`,
    "Job Tracker",
  );
}

const VALID_VISA_VALUES = [
  "Local (TW)",
  "Visa Sponsored + Reloc",
  "Visa Sponsored Only",
  "No Sponsorship",
  "Unclear",
];

function sanitizeVisa(record) {
  if (record.visa !== undefined && record.visa !== null) {
    const v = String(record.visa).trim();
    if (!VALID_VISA_VALUES.includes(v)) {
      record.visa = record.region === "TW" ? "Local (TW)" : "Unclear";
    }
  }
}

function ensureRowFormulas(sheet, targetRow) {
  const totalScoreCell = sheet.getRange(targetRow, COLS.totalScore);
  if (!totalScoreCell.getFormula()) {
    totalScoreCell.setFormula(
      `=IF(COUNTA(P${targetRow}:S${targetRow})<4, "", P${targetRow}*2 + Q${targetRow}*2 + R${targetRow} + S${targetRow} + N(T${targetRow}))`,
    );
  }
  const tierCell = sheet.getRange(targetRow, COLS.tier);
  if (!tierCell.getFormula()) {
    tierCell.setFormula(
      `=IF(B${targetRow}="", "", IF(OR(P${targetRow}<=1, Q${targetRow}<=1, B${targetRow}<16), "Tier C", IF(OR(P${targetRow}=2, Q${targetRow}=2), "Tier B", IF(B${targetRow}>=27, "Tier S", IF(B${targetRow}>=22, "Tier A", "Tier B")))))`,
    );
  }
}

function ensureCoverLetterColumn(sheet) {
  if (sheet.getMaxColumns() < COLS.coverLetter) {
    sheet.insertColumnsAfter(
      sheet.getMaxColumns(),
      COLS.coverLetter - sheet.getMaxColumns(),
    );
  }
  const headerCell = sheet.getRange(3, COLS.coverLetter);
  if (!String(headerCell.getValue() || "").trim()) {
    headerCell.setValue("Cover Letter");
  }
}

function ensurePostingFreshnessColumn(sheet) {
  ensureCoverLetterColumn(sheet);
  if (sheet.getMaxColumns() < COLS.postingFreshness) {
    sheet.insertColumnsAfter(
      sheet.getMaxColumns(),
      COLS.postingFreshness - sheet.getMaxColumns(),
    );
  }
  const headerCell = sheet.getRange(3, COLS.postingFreshness);
  if (!String(headerCell.getValue() || "").trim()) {
    headerCell.setValue("更新/活躍度");
  }
}

function ensureCompanyHealthColumn(sheet) {
  ensurePostingFreshnessColumn(sheet);
  if (sheet.getMaxColumns() < COLS.companyHealth) {
    sheet.insertColumnsAfter(
      sheet.getMaxColumns(),
      COLS.companyHealth - sheet.getMaxColumns(),
    );
  }
  const headerCell = sheet.getRange(3, COLS.companyHealth);
  if (!String(headerCell.getValue() || "").trim()) {
    headerCell.setValue("公司體檢");
  }
}

function buildRowLookupMaps(sheet) {
  const lastRow = sheet.getLastRow();
  const byUrl = {};
  const byName = {};
  const emptyRows = [];
  if (lastRow < 4) {
    return { byUrl, byName, emptyRows, nextAppendRow: 4 };
  }

  const colCount = Math.min(sheet.getMaxColumns(), MAX_TRACKED_COLS);
  const data = sheet.getRange(4, 1, lastRow - 3, colCount).getValues();
  for (let i = 0; i < data.length; i++) {
    const rowIdx = i + 4;
    const row = data[i];
    const company = String(row[COLS.company - 1] || "").trim();
    const role = String(row[COLS.role - 1] || "").trim();
    const link = String(row[COLS.link - 1] || "").trim();
    if (!company && !role && !link) {
      emptyRows.push(rowIdx);
      continue;
    }
    const normUrl = normalizeUrl(link);
    if (normUrl && !byUrl[normUrl]) byUrl[normUrl] = rowIdx;
    if (company && role) {
      const nameKey = `${company.toLowerCase()}::${role.toLowerCase()}`;
      if (!byName[nameKey]) byName[nameKey] = rowIdx;
    }
  }
  return { byUrl, byName, emptyRows, nextAppendRow: lastRow + 1 };
}

function handleBatchUpsert(sheet, records) {
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: true, inserted: 0, updated: 0, errors: [] };
  }

  const hasCompanyHealthPayload = records.some(
    (r) =>
      r &&
      r.companyHealth !== undefined &&
      r.companyHealth !== null &&
      String(r.companyHealth).trim() !== "",
  );
  const hasPostingFreshnessPayload = records.some(
    (r) =>
      r &&
      r.postingFreshness !== undefined &&
      r.postingFreshness !== null &&
      String(r.postingFreshness).trim() !== "",
  );
  const hasCoverLetterPayload = records.some(
    (r) => r && r.coverLetter !== undefined && r.coverLetter !== null,
  );
  if (hasCompanyHealthPayload) {
    ensureCompanyHealthColumn(sheet);
  } else if (hasPostingFreshnessPayload) {
    ensurePostingFreshnessColumn(sheet);
  } else if (hasCoverLetterPayload) {
    ensureCoverLetterColumn(sheet);
  }

  const sheetColCount = Math.min(sheet.getMaxColumns(), MAX_TRACKED_COLS);
  const lookup = buildRowLookupMaps(sheet);
  let inserted = 0;
  let updated = 0;
  const errors = [];

  for (let idx = 0; idx < records.length; idx++) {
    const record = Object.assign({}, records[idx] || {});
    const normUrl = normalizeUrl(record.link || "");
    const nameKey =
      record.company && record.role
        ? `${String(record.company).trim().toLowerCase()}::${String(record.role).trim().toLowerCase()}`
        : "";

    let targetRow = Number(record.rowIndex) || 0;
    if (!targetRow && normUrl && lookup.byUrl[normUrl]) {
      targetRow = lookup.byUrl[normUrl];
    }
    if (!targetRow && nameKey && lookup.byName[nameKey]) {
      targetRow = lookup.byName[nameKey];
    }

    const isUpdate = targetRow >= 4;
    if (!isUpdate) {
      targetRow =
        lookup.emptyRows.length > 0
          ? lookup.emptyRows.shift()
          : lookup.nextAppendRow++;
      if (targetRow > sheet.getMaxRows()) {
        sheet.insertRowsAfter(
          sheet.getMaxRows(),
          targetRow - sheet.getMaxRows(),
        );
      }
    }

    sanitizeVisa(record);

    // When updating an existing row in batch mode, preserve user's existing status, tailoring & pipeline dates unless explicitly forced
    const preserveOnUpdate = new Set([
      "status",
      "cvVersion",
      "coverLetter",
      "appliedDate",
      "oaDate",
      "round1",
      "round2",
      "round3",
      "nextAction",
      "outcome",
    ]);

    const existingRowValues = isUpdate
      ? sheet.getRange(targetRow, 1, 1, sheetColCount).getValues()[0]
      : new Array(sheetColCount).fill("");

    const mergedRow = existingRowValues.slice(2, sheetColCount); // Columns C (3) to AJ (36)
    const pendingCells = [];

    for (const [key, colIdx] of Object.entries(COLS)) {
      if (key === "tier" || key === "totalScore") continue;
      if (colIdx > sheetColCount) continue;
      if (record[key] === undefined || record[key] === null) continue;
      if (isUpdate && preserveOnUpdate.has(key) && !record.forceStatus) {
        const curVal = existingRowValues[colIdx - 1];
        if (curVal !== "" && curVal !== null && curVal !== undefined) {
          continue;
        }
      }
      mergedRow[colIdx - 3] = record[key];
      pendingCells.push({ key, colIdx, value: record[key] });
    }

    let rowError = null;
    if (pendingCells.length > 0) {
      try {
        sheet
          .getRange(targetRow, 3, 1, sheetColCount - 2)
          .setValues([mergedRow]);
      } catch (rowWriteErr) {
        // Fallback to cell-by-cell to pinpoint exact failing column (e.g., data validation)
        for (let c = 0; c < pendingCells.length; c++) {
          const cell = pendingCells[c];
          try {
            sheet.getRange(targetRow, cell.colIdx).setValue(cell.value);
          } catch (cellErr) {
            rowError = `${record.company || ""} - ${record.role || ""} (${cell.key}): ${cellErr.message}`;
            break;
          }
        }
        if (!rowError) {
          rowError = `${record.company || ""} - ${record.role || ""}: ${rowWriteErr.message}`;
        }
      }
    }

    if (rowError) {
      errors.push(rowError);
      continue;
    }

    ensureRowFormulas(sheet, targetRow);

    if (normUrl) lookup.byUrl[normUrl] = targetRow;
    if (nameKey) lookup.byName[nameKey] = targetRow;

    if (isUpdate) {
      updated++;
    } else {
      inserted++;
    }
  }

  SpreadsheetApp.flush();
  sortApplicationsSheet(sheet);

  return { ok: true, inserted, updated, errors };
}

function handleBatchStatus(sheet, updates) {
  if (!Array.isArray(updates) || updates.length === 0) {
    return { ok: true, updated: 0, skipped: 0, errors: [] };
  }

  const lookup = buildRowLookupMaps(sheet);
  let updated = 0;
  let skipped = 0;
  const errors = [];
  const nowStr = new Date().toLocaleString("zh-TW", { hour12: false });

  for (let i = 0; i < updates.length; i++) {
    const item = updates[i] || {};
    const normUrl = normalizeUrl(item.link || "");
    const nameKey =
      item.company && item.role
        ? `${String(item.company).trim().toLowerCase()}::${String(item.role).trim().toLowerCase()}`
        : "";

    let targetRow = Number(item.rowIndex) || 0;
    if (!targetRow && normUrl && lookup.byUrl[normUrl]) {
      targetRow = lookup.byUrl[normUrl];
    }
    if (!targetRow && nameKey && lookup.byName[nameKey]) {
      targetRow = lookup.byName[nameKey];
    }

    if (!targetRow || targetRow < 4) {
      skipped++;
      continue;
    }

    try {
      if (item.status) {
        sheet.getRange(targetRow, COLS.status).setValue(item.status);
      }
      if (item.appliedDate) {
        const curDate = sheet.getRange(targetRow, COLS.appliedDate).getValue();
        if (!curDate) {
          sheet.getRange(targetRow, COLS.appliedDate).setValue(item.appliedDate);
        }
      }
      sheet
        .getRange(targetRow, COLS.lastSynced)
        .setValue(item.lastSynced || nowStr);
      updated++;
    } catch (err) {
      errors.push(
        `${item.company || ""} - ${item.role || ""}: ${err.message}`,
      );
    }
  }

  SpreadsheetApp.flush();
  if (updated > 0) {
    sortApplicationsSheet(sheet);
  }
  return { ok: true, updated, skipped, errors };
}

function findMatchingRowIndex(sheet, query) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 4) return 0;

  const explicitRow = Number(query.rowIndex) || 0;
  if (explicitRow >= 4 && explicitRow <= lastRow) {
    return explicitRow;
  }

  const targetUrl = normalizeUrl(query.link || query.url || "");
  const targetCompany = normalizeMatchText(query.company || "");
  const targetRole = normalizeMatchText(query.role || "");
  const targetRolePrefix = targetRole.replace(/(?:\.{3}|…)+$/, "").trim();
  const isTruncatedRole =
    targetRole !== targetRolePrefix && targetRolePrefix.length >= 8;

  const colCount = Math.min(sheet.getMaxColumns(), MAX_TRACKED_COLS);
  const data = sheet.getRange(4, 1, lastRow - 3, colCount).getValues();

  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const rowUrl = normalizeUrl(String(row[COLS.link - 1] || ""));
    const rowCompany = normalizeMatchText(row[COLS.company - 1] || "");
    const rowRole = normalizeMatchText(row[COLS.role - 1] || "");

    const urlMatch = targetUrl && rowUrl && targetUrl === rowUrl;
    const companyMatch = targetCompany && rowCompany === targetCompany;
    const roleMatch =
      targetRole &&
      (rowRole === targetRole ||
        (isTruncatedRole && rowRole.startsWith(targetRolePrefix)));
    const nameMatch = companyMatch && roleMatch;

    if (urlMatch || nameMatch) {
      return i + 4;
    }
  }

  return 0;
}

// Targeted partial update for post-submit 104 application sync:
// Updates ONLY Status (C), CV version (Y, if passed), Applied date (Z, if blank or explicitly passed),
// Cover Letter (AH, if passed), and Last synced (AG). Preserves scores (P-T), jdSummary (U),
// notes (V), and later interview dates (AA-AE).
function handleMarkApplied(sheet, payload) {
  const targetRow = findMatchingRowIndex(sheet, {
    rowIndex: payload.rowIndex,
    link: payload.link || payload.url || "",
    company: payload.company || "",
    role: payload.role || "",
  });

  if (!targetRow || targetRow < 4) {
    if (!payload.createIfMissing) {
      return { ok: false, notFound: true };
    }

    const fallback =
      payload.fallbackRecord &&
      typeof payload.fallbackRecord === "object" &&
      !Array.isArray(payload.fallbackRecord)
        ? payload.fallbackRecord
        : {};
    const newRec = Object.assign({}, fallback);

    const topLink = String(payload.link || payload.url || "").trim();
    if (topLink) newRec.link = topLink;
    if (payload.company !== undefined && payload.company !== null && String(payload.company).trim()) {
      newRec.company = String(payload.company).trim();
    }
    if (payload.role !== undefined && payload.role !== null && String(payload.role).trim()) {
      newRec.role = String(payload.role).trim();
    }
    newRec.status = String(payload.status || newRec.status || "Applied").trim() || "Applied";

    const topCvVersion =
      payload.cvVersion !== undefined && payload.cvVersion !== null
        ? String(payload.cvVersion).trim()
        : "";
    if (topCvVersion) {
      newRec.cvVersion = topCvVersion;
    }

    const topAppliedDate =
      payload.appliedDate !== undefined && payload.appliedDate !== null
        ? String(payload.appliedDate).trim()
        : "";
    const existingFallbackDate =
      newRec.appliedDate !== undefined && newRec.appliedDate !== null
        ? String(newRec.appliedDate).trim()
        : "";
    if (topAppliedDate) {
      newRec.appliedDate = topAppliedDate;
    } else if (existingFallbackDate) {
      newRec.appliedDate = existingFallbackDate;
    } else {
      const tz = Session.getScriptTimeZone() || "Asia/Taipei";
      newRec.appliedDate = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd");
    }

    const topCoverLetter =
      payload.coverLetter !== undefined && payload.coverLetter !== null
        ? String(payload.coverLetter).trim()
        : "";
    if (topCoverLetter) {
      newRec.coverLetter = topCoverLetter;
    }

    newRec.lastSynced =
      String(payload.lastSynced || newRec.lastSynced || "").trim() ||
      new Date().toLocaleString("zh-TW", { hour12: false });

    const hasLink = String(newRec.link || "").trim() !== "";
    const hasCompany = String(newRec.company || "").trim() !== "";
    const hasRole = String(newRec.role || "").trim() !== "";
    if (!hasLink && !hasCompany && !hasRole) {
      return {
        ok: false,
        notFound: true,
        error: "缺少職缺基本資訊，無法自動建檔",
      };
    }
    if (!hasCompany) {
      newRec.company = String(newRec.role || newRec.link || "").trim();
    }

    const lookup = buildRowLookupMaps(sheet);
    const insertRow =
      lookup.emptyRows.length > 0
        ? lookup.emptyRows.shift()
        : Math.max(lookup.nextAppendRow, 4);
    if (insertRow > sheet.getMaxRows()) {
      sheet.insertRowsAfter(sheet.getMaxRows(), insertRow - sheet.getMaxRows());
    }

    if (
      newRec.companyHealth !== undefined &&
      newRec.companyHealth !== null &&
      String(newRec.companyHealth).trim() !== ""
    ) {
      ensureCompanyHealthColumn(sheet);
    } else if (
      newRec.postingFreshness !== undefined &&
      newRec.postingFreshness !== null &&
      String(newRec.postingFreshness).trim() !== ""
    ) {
      ensurePostingFreshnessColumn(sheet);
    } else if (
      newRec.coverLetter !== undefined &&
      newRec.coverLetter !== null &&
      String(newRec.coverLetter).trim() !== ""
    ) {
      ensureCoverLetterColumn(sheet);
    }

    sanitizeVisa(newRec);

    const maxCols = sheet.getMaxColumns();
    for (const [key, colIdx] of Object.entries(COLS)) {
      if (key === "tier" || key === "totalScore" || key === "rowIndex") continue;
      if (colIdx > maxCols) continue;
      if (newRec[key] !== undefined && newRec[key] !== null && newRec[key] !== "") {
        try {
          sheet.getRange(insertRow, colIdx).setValue(newRec[key]);
        } catch (cellErr) {
          return {
            ok: false,
            error: `寫入欄位 ${key} (第 ${insertRow} 列第 ${colIdx} 欄, 值="${String(newRec[key]).slice(0, 60)}") 失敗: ${cellErr.message}`,
          };
        }
      }
    }

    ensureRowFormulas(sheet, insertRow);
    SpreadsheetApp.flush();
    const finalCreatedRow = sortApplicationsSheet(sheet, insertRow);

    const createdColCount = Math.min(sheet.getMaxColumns(), MAX_TRACKED_COLS);
    const createdRowValues = sheet
      .getRange(finalCreatedRow, 1, 1, createdColCount)
      .getValues()[0];
    const createdRecord = { rowIndex: finalCreatedRow };
    for (const [key, colIdx] of Object.entries(COLS)) {
      createdRecord[key] = colIdx <= createdColCount ? createdRowValues[colIdx - 1] : "";
    }

    return {
      ok: true,
      action: "markApplied",
      found: false,
      created: true,
      rowIndex: finalCreatedRow,
      tier: createdRecord.tier,
      totalScore: createdRecord.totalScore,
      appliedDateWritten: Boolean(String(newRec.appliedDate || "").trim()),
      record: createdRecord,
    };
  }

  const nextStatus = String(payload.status || "Applied").trim() || "Applied";
  const nextCvVersion =
    payload.cvVersion !== undefined && payload.cvVersion !== null
      ? String(payload.cvVersion).trim()
      : "";
  const incomingAppliedDate =
    payload.appliedDate !== undefined && payload.appliedDate !== null
      ? String(payload.appliedDate).trim()
      : "";
  const incomingCoverLetter =
    payload.coverLetter !== undefined && payload.coverLetter !== null
      ? String(payload.coverLetter).trim()
      : "";
  const nextLastSynced =
    String(payload.lastSynced || "").trim() ||
    new Date().toLocaleString("zh-TW", { hour12: false });

  try {
    sheet.getRange(targetRow, COLS.status).setValue(nextStatus);
  } catch (err) {
    return {
      ok: false,
      error: `寫入欄位 status (第 ${targetRow} 列) 失敗: ${err.message}`,
    };
  }

  if (nextCvVersion) {
    sheet.getRange(targetRow, COLS.cvVersion).setValue(nextCvVersion);
  }

  const curAppliedDate = sheet.getRange(targetRow, COLS.appliedDate).getValue();
  const hasExistingAppliedDate = String(curAppliedDate || "").trim() !== "";
  let appliedDateWritten = false;
  if (incomingAppliedDate) {
    sheet.getRange(targetRow, COLS.appliedDate).setValue(incomingAppliedDate);
    appliedDateWritten = true;
  } else if (!hasExistingAppliedDate) {
    const tz = Session.getScriptTimeZone() || "Asia/Taipei";
    sheet
      .getRange(targetRow, COLS.appliedDate)
      .setValue(Utilities.formatDate(new Date(), tz, "yyyy-MM-dd"));
    appliedDateWritten = true;
  }

  if (incomingCoverLetter) {
    ensureCoverLetterColumn(sheet);
    sheet.getRange(targetRow, COLS.coverLetter).setValue(incomingCoverLetter);
  }

  sheet.getRange(targetRow, COLS.lastSynced).setValue(nextLastSynced);

  SpreadsheetApp.flush();
  const finalRow = sortApplicationsSheet(sheet, targetRow);

  const colCount = Math.min(sheet.getMaxColumns(), MAX_TRACKED_COLS);
  const updatedRow = sheet.getRange(finalRow, 1, 1, colCount).getValues()[0];
  const record = { rowIndex: finalRow };
  for (const [key, colIdx] of Object.entries(COLS)) {
    record[key] = colIdx <= colCount ? updatedRow[colIdx - 1] : "";
  }

  return {
    ok: true,
    action: "markApplied",
    found: true,
    rowIndex: finalRow,
    tier: record.tier,
    totalScore: record.totalScore,
    appliedDateWritten,
    record,
  };
}

// WRITE / UPDATE: Insert into first empty row, update existing rowIndex, or handle batch actions
function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);

    const rawBody =
      e && e.postData && e.postData.contents ? e.postData.contents : "{}";
    const payload = JSON.parse(rawBody);
    if (payload.token !== SECRET_TOKEN) {
      return jsonResponse({ ok: false, error: "Unauthorized" });
    }

    const { sheet, sheetName } = resolveTargetSheet(
      SpreadsheetApp.getActiveSpreadsheet(),
      payload.sheetName,
      true,
    );
    if (!sheet) {
      return jsonResponse({
        ok: false,
        error: `找不到工作表 "${sheetName}"`,
      });
    }

    if (payload.action === "batchUpsert") {
      return jsonResponse(handleBatchUpsert(sheet, payload.records));
    }

    if (payload.action === "batchStatus") {
      return jsonResponse(handleBatchStatus(sheet, payload.updates));
    }

    if (payload.action === "markApplied") {
      return jsonResponse(handleMarkApplied(sheet, payload));
    }

    const record = payload.record || {};
    let targetRow = Number(record.rowIndex) || 0;

    // Find first empty row (checking Company column F) from row 4 onward
    if (!targetRow) {
      const scanEnd = Math.max(sheet.getLastRow(), 4);
      const companies = sheet
        .getRange(4, COLS.company, scanEnd - 3, 1)
        .getValues();
      for (let i = 0; i < companies.length; i++) {
        if (!String(companies[i][0]).trim()) {
          targetRow = i + 4;
          break;
        }
      }
      if (!targetRow) targetRow = scanEnd + 1;
    }

    if (targetRow > sheet.getMaxRows()) {
      sheet.insertRowsAfter(sheet.getMaxRows(), targetRow - sheet.getMaxRows());
    }

    if (
      record.companyHealth !== undefined &&
      record.companyHealth !== null &&
      String(record.companyHealth).trim() !== ""
    ) {
      ensureCompanyHealthColumn(sheet);
    } else if (
      record.postingFreshness !== undefined &&
      record.postingFreshness !== null &&
      String(record.postingFreshness).trim() !== ""
    ) {
      ensurePostingFreshnessColumn(sheet);
    } else if (record.coverLetter !== undefined && record.coverLetter !== null) {
      ensureCoverLetterColumn(sheet);
    }

    sanitizeVisa(record);

    // Write only provided fields; never overwrite Tier (A) or Total Score (B) formulas
    const maxCols = sheet.getMaxColumns();
    for (const [key, colIdx] of Object.entries(COLS)) {
      if (key === "tier" || key === "totalScore") continue;
      if (colIdx > maxCols) continue;
      if (record[key] !== undefined && record[key] !== null) {
        try {
          sheet.getRange(targetRow, colIdx).setValue(record[key]);
        } catch (cellErr) {
          return jsonResponse({
            ok: false,
            error: `寫入欄位 ${key} (第 ${targetRow} 列第 ${colIdx} 欄, 值="${String(record[key]).slice(0, 60)}") 失敗: ${cellErr.message}`,
          });
        }
      }
    }

    // Ensure Total Score (B) and Tier (A) formulas exist on targetRow without overwriting custom formulas
    ensureRowFormulas(sheet, targetRow);

    SpreadsheetApp.flush(); // Force formula recalculation before sorting

    const finalRow = sortApplicationsSheet(sheet, targetRow);

    return jsonResponse({
      ok: true,
      rowIndex: finalRow,
      tier: sheet.getRange(finalRow, COLS.tier).getValue(),
      totalScore: sheet.getRange(finalRow, COLS.totalScore).getValue(),
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message || String(err) });
  } finally {
    try {
      lock.releaseLock();
    } catch (_) {}
  }
}

function setupSkillGapSchema() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAME);

  if (sheet.getRange("L3").getValue() !== "基本條件匹配") {
    sheet.insertColumnsAfter(11, 4);
    sheet
      .getRange("L3:O3")
      .setValues([
        ["基本條件匹配", "加分條件匹配", "核心短板", "履歷調整重點"],
      ]);

    const formulas = [];
    for (let i = 4; i <= 102; i++) {
      formulas.push([`=SUM(P${i}:T${i})`]);
    }
    sheet.getRange("B4:B102").setFormulas(formulas);
  }

  let gapSheet = ss.getSheetByName("Skill Gap 統計");
  if (!gapSheet) {
    gapSheet = ss.insertSheet("Skill Gap 統計");
    gapSheet
      .getRange("A1:F1")
      .setValues([
        [
          "目標關鍵技能",
          "紅燈出現次數",
          "JD 總提及次數",
          "目前燈號",
          "補強方式",
          "可證明性與行動計畫",
        ],
      ]);

    const keywords = [
      "Kubernetes",
      "GCP",
      "AWS",
      "Kafka",
      "Redis",
      "Celery",
      "dbt",
      "Spark",
      "Terraform",
      "System Design",
    ];
    const data = keywords.map((kw) => [kw]);
    gapSheet.getRange(2, 1, keywords.length, 1).setValues(data);

    const formulas = [];
    for (let i = 2; i <= keywords.length + 1; i++) {
      formulas.push([
        `=COUNTIF('${SHEET_NAME}'!N:N, "*"&A${i}&"*")`,
        `=COUNTIF('${SHEET_NAME}'!U:U, "*"&A${i}&"*")`,
      ]);
    }
    gapSheet.getRange(2, 2, keywords.length, 2).setFormulas(formulas);

    const rule = SpreadsheetApp.newDataValidation()
      .requireValueInList(["🔴 紅燈", "🟡 黃燈", "🟢 綠燈"], true)
      .build();
    gapSheet.getRange(2, 4, keywords.length, 1).setDataValidation(rule);
  }
}

function updateScoringFormulas() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = getActiveOrDefaultSheet(ss);

  const tierFormulas = [];
  const scoreFormulas = [];

  for (let i = 4; i <= 102; i++) {
    // Column B: 加權總分 (滿分 32)
    scoreFormulas.push([
      `=IF(COUNTA(P${i}:S${i})<4, "", P${i}*2 + Q${i}*2 + R${i} + S${i} + N(T${i}))`,
    ]);

    // Column A: Tier (含 Hard Veto 與 Cap)
    // 若想把海外未確認簽證也鎖定在 Tier B，可在第二層 OR 加入 X${i}="Need verification"
    tierFormulas.push([
      `=IF(B${i}="", "", IF(OR(P${i}<=1, Q${i}<=1, B${i}<16), "Tier C", IF(OR(P${i}=2, Q${i}=2), "Tier B", IF(B${i}>=27, "Tier S", IF(B${i}>=22, "Tier A", "Tier B")))))`,
    ]);
  }

  sheet.getRange("B4:B102").setFormulas(scoreFormulas);
  sheet.getRange("A4:A102").setFormulas(tierFormulas);
  SpreadsheetApp.flush();
}

// ==========================================
// 方案 A：BYO-LLM 批次重算 (自訂選單 + 彈窗)
// ==========================================

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("Job Tracker")
    .addItem("🔃 立即依 Tier / 總分排序", "sortApplicationsMenu")
    .addItem("🔄 更新狀態下拉選單 (含 Declined)", "updateStatusValidation")
    .addSeparator()
    .addItem("📤 匯出批次重算 Prompt", "showBatchExportDialog")
    .addItem("📥 貼回批次重算 JSON", "showBatchImportDialog")
    .addSeparator()
    .addItem(
      "✍️ 匯出批次 Cover Letter Prompt (缺漏 Tier B+)",
      "showBatchCoverLetterExportDialog",
    )
    .addItem("📥 貼回批次 Cover Letter JSON", "showBatchCoverLetterImportDialog")
    .addToUi();
}

function buildBatchRescorePrompt() {
  const sheet =
    SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  const lastRow = sheet.getLastRow();
  if (lastRow < 4) return "";

  const colCount = Math.min(sheet.getMaxColumns(), MAX_TRACKED_COLS);
  const data = sheet.getRange(4, 1, lastRow - 3, colCount).getValues();
  const jobs = [];

  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const company = String(row[COLS.company - 1] || "").trim();
    if (!company) continue;

    jobs.push({
      rowIndex: i + 4,
      company: company,
      role: String(row[COLS.role - 1] || "").trim(),
      location: String(row[COLS.location - 1] || "").trim(),
      workMode: String(row[COLS.workMode - 1] || "").trim(),
      visa: String(row[COLS.visa - 1] || "").trim(),
      comp: String(row[COLS.comp - 1] || "").trim(),
      techStack: String(row[COLS.techStack - 1] || "").trim(),
      jdSummary: String(row[COLS.jdSummary - 1] || "")
        .trim()
        .slice(0, 300),
      notes: String(row[COLS.notes - 1] || "")
        .trim()
        .slice(0, 300),
      companyHealth: String(row[COLS.companyHealth - 1] || "")
        .trim()
        .slice(0, 400),
    });
  }

  const props = PropertiesService.getScriptProperties();
  const candidateSummary = (
    props.getProperty("CANDIDATE_SUMMARY") ||
    "a mid-to-senior software/data engineer"
  ).trim();
  const compRubric = (
    props.getProperty("COMP_RUBRIC") ||
    "Stretch band=5, Target band=4, Market mid-band=3, Below target=2, Below floor=1 (Hard Veto)."
  ).trim();
  const commuteAnchor = (
    props.getProperty("COMMUTE_ANCHOR") || "your home location"
  ).trim();

  return `You are a technical career advisor re-scoring a batch of tracked jobs for ${candidateSummary}.

Updated Rubric (Score 1-5 each; Comp & Tech are weighted 2x in final score, and <=1 triggers Hard Veto to Tier C):
- scoreComp (購買力, 2x):
  ${compRubric}
- scoreTech (技術與發展, 2x):
  Modern data/AI/RAG/cloud/Airflow/API ownership=5, standard prod ETL/BI=3, legacy/ops-heavy=2, wrong career track (PM/Marketing/Sales), pure legacy maintenance, OR disguised non-eng roles (e.g., IT support, ISO/compliance paperwork, no-code/low-code "AI" with no real coding stack)=1 (Hard Veto).
- scoreLoc (純物理通勤與簽證):
  Pure physical commute from ${commuteAnchor} or visa feasibility ONLY (do NOT factor WFH/Hybrid here):
  <=6 km (<=20 min scooter ride, e.g. Songshan/Xinyi/Daan/Zhongshan/Zhongzheng/Datong/Neihu Xihu-Gangqian) or local/easy visa=5, 6-9 km (20-30 min commute, e.g. Nangang/Shilin/Sanchong/Yonghe) or visa uncertainty=3, >9 km OR >30 min peak commute (e.g. Banqiao/Xizhi/Xindian/Zhonghe industrial park/Xinzhuang/Taoyuan/Hsinchu) or hard/no visa=1.
- scoreCult (純工程文化與團隊體質):
  Engineering culture, code review, tech debt, cross-team friction, growth & industry outlook ONLY (do NOT factor PTO/WFH/office hardware here):
  Strong modern eng culture & growth=5, standard/neutral=3, toxic/heavy bureaucracy/red flags=1.
- qolMod (生活品質與制度紅利, -2 to +2):
  +1 for PTO better than 台灣勞基法 (>=12-15d Day-1 PTO),
  +1 for Hybrid/Remote flexibility,
  -1 for old office/poor hardware,
  -1 for strict punch-in/high-stress OT or excessive non-eng chores.

Instructions:
Re-evaluate every job below strictly against the updated rubric.
Output ONLY a single valid \`\`\`json code block containing a JSON array of objects with exact keys:
[
  { "rowIndex": 4, "scoreComp": 3, "scoreTech": 3, "scoreLoc": 5, "scoreCult": 3, "qolMod": 1 }
]

Jobs Data (${jobs.length} rows):
${JSON.stringify(jobs, null, 2)}`;
}

function showBatchExportDialog() {
  const promptText = buildBatchRescorePrompt();
  if (!promptText) {
    SpreadsheetApp.getUi().alert("目前沒有可匯出的職缺資料。");
    return;
  }

  const html = HtmlService.createHtmlOutput(
    `<!DOCTYPE html>
    <html>
      <body style="font-family:sans-serif;padding:10px;margin:0;">
        <p style="margin:0 0 8px;font-size:13px;color:#334155;">點擊下方按鈕複製完整 Prompt，貼到 ChatGPT 或 Gemini Web 即可一次重算所有分數：</p>
        <button id="copyBtn" style="width:100%;padding:9px;margin-bottom:8px;background:#1E3A8A;color:#fff;border:none;border-radius:6px;font-weight:600;cursor:pointer;">
          📋 複製批次重算 Prompt
        </button>
        <textarea id="promptArea" style="width:100%;height:320px;box-sizing:border-box;font-family:monospace;font-size:11px;padding:6px;"></textarea>
        <script>
          const text = ${JSON.stringify(promptText)};
          document.getElementById("promptArea").value = text;
          document.getElementById("copyBtn").onclick = async () => {
            await navigator.clipboard.writeText(text);
            const btn = document.getElementById("copyBtn");
            btn.textContent = "✅ 已複製！請貼到 ChatGPT / Gemini Web";
            btn.style.background = "#059669";
          };
        </script>
      </body>
    </html>`,
  )
    .setWidth(560)
    .setHeight(430);

  SpreadsheetApp.getUi().showModalDialog(html, "📤 匯出批次重算 Prompt");
}

function showBatchImportDialog() {
  const html = HtmlService.createHtmlOutput(
    `<!DOCTYPE html>
    <html>
      <body style="font-family:sans-serif;padding:10px;margin:0;">
        <p style="margin:0 0 8px;font-size:13px;color:#334155;">貼上 LLM 回傳的 JSON 陣列（可直接貼整段回覆，只會更新 P–T 欄分數）：</p>
        <textarea id="jsonArea" placeholder='[ { "rowIndex": 4, "scoreComp": 3, ... } ]' style="width:100%;height:300px;box-sizing:border-box;font-family:monospace;font-size:11px;padding:6px;"></textarea>
        <button id="applyBtn" style="width:100%;padding:9px;margin-top:8px;background:#059669;color:#fff;border:none;border-radius:6px;font-weight:600;cursor:pointer;">
          ⚡ 批次寫回 Google Sheet
        </button>
        <div id="status" style="margin-top:8px;font-size:12px;color:#334155;"></div>
        <script>
          document.getElementById("applyBtn").onclick = () => {
            const btn = document.getElementById("applyBtn");
            const status = document.getElementById("status");
            const raw = document.getElementById("jsonArea").value;
            btn.disabled = true;
            btn.textContent = "⏳ 寫入中...";
            status.textContent = "";

            google.script.run
              .withSuccessHandler((msg) => {
                btn.disabled = false;
                btn.textContent = "⚡ 批次寫回 Google Sheet";
                status.style.color = "#059669";
                status.textContent = msg;
              })
              .withFailureHandler((err) => {
                btn.disabled = false;
                btn.textContent = "⚡ 批次寫回 Google Sheet";
                status.style.color = "#dc2626";
                status.textContent = "錯誤：" + err.message;
              })
              .applyBatchRescore(raw);
          };
        </script>
      </body>
    </html>`,
  )
    .setWidth(560)
    .setHeight(430);

  SpreadsheetApp.getUi().showModalDialog(html, "📥 貼回批次重算 JSON");
}

function applyBatchRescore(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) throw new Error("請先貼上 JSON 內容。");

  // 抓取最後一個 ```json ... ``` 區塊，或直接擷取 [ ... ]
  const fenced = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  let candidate =
    fenced.length > 0 ? fenced[fenced.length - 1][1].trim() : trimmed;

  if (!candidate.startsWith("[")) {
    const start = candidate.indexOf("[");
    const end = candidate.lastIndexOf("]");
    if (start !== -1 && end !== -1 && end > start) {
      candidate = candidate.slice(start, end + 1);
    }
  }

  let items;
  try {
    items = JSON.parse(candidate);
  } catch (err) {
    throw new Error("JSON 解析失敗：" + err.message);
  }

  if (!Array.isArray(items)) {
    throw new Error("格式錯誤：回傳內容必須是 JSON 陣列 ([ ... ])。");
  }

  const sheet =
    SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  let updatedCount = 0;

  items.forEach((item) => {
    const rowIdx = Number(item.rowIndex);
    if (!rowIdx || rowIdx < 4) return;

    const values = [
      [
        Number(item.scoreComp),
        Number(item.scoreTech),
        Number(item.scoreLoc),
        Number(item.scoreCult),
        Number(item.qolMod),
      ],
    ];

    // 只寫入 P(16) 到 T(20) 欄，完全不影響狀態、面試紀錄與評語
    sheet.getRange(rowIdx, COLS.scoreComp, 1, 5).setValues(values);
    updatedCount++;
  });

  SpreadsheetApp.flush();
  sortApplicationsSheet(sheet);
  return `✅ 成功更新 ${updatedCount} 筆職缺分數，總分、Tier 與排序已自動更新！`;
}

// ==========================================
// 方案 B：BYO-LLM 批次生成 Cover Letter (自訂選單 + 彈窗)
// ==========================================

function buildBatchCoverLetterPrompt() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = getActiveOrDefaultSheet(ss);
  if (!sheet) return { prompt: "", count: 0, sheetName: SHEET_NAME };

  const lastRow = sheet.getLastRow();
  if (lastRow < 4) return { prompt: "", count: 0, sheetName: sheet.getName() };

  const colCount = Math.min(sheet.getMaxColumns(), MAX_TRACKED_COLS);
  const data = sheet.getRange(4, 1, lastRow - 3, colCount).getValues();
  const allowedTiers = { "Tier S": true, "Tier A": true, "Tier B": true };
  const jobs = [];

  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const company = String(row[COLS.company - 1] || "").trim();
    if (!company) continue;

    const status = String(row[COLS.status - 1] || "").trim().toLowerCase();
    if (status && status !== "wishlist") continue;

    const tier = String(row[COLS.tier - 1] || "").trim();
    if (!allowedTiers[tier]) continue;

    const existingCl =
      COLS.coverLetter <= colCount
        ? String(row[COLS.coverLetter - 1] || "").trim()
        : "";
    if (existingCl) continue;

    jobs.push({
      rowIndex: i + 4,
      tier: tier,
      company: company,
      role: String(row[COLS.role - 1] || "").trim(),
      cvVersion: String(row[COLS.cvVersion - 1] || "").trim(),
      techStack: String(row[COLS.techStack - 1] || "").trim(),
      jdSummary: String(row[COLS.jdSummary - 1] || "")
        .trim()
        .slice(0, 300),
      mustHaveMatch: String(row[COLS.mustHaveMatch - 1] || "")
        .trim()
        .slice(0, 260),
      cvAction: String(row[COLS.cvAction - 1] || "")
        .trim()
        .slice(0, 260),
    });
  }

  if (jobs.length === 0) {
    return { prompt: "", count: 0, sheetName: sheet.getName() };
  }

  const props = PropertiesService.getScriptProperties();
  const candidateBio = (
    props.getProperty("CANDIDATE_CL_PROFILE") ||
    props.getProperty("CANDIDATE_SUMMARY") ||
    "6.5+ yrs Data Engineering, Analytics & Applied AI (Python, SQL, Airflow 30K+/day ETL migration, 5-dimension Data Quality Gate governing 100M+ MariaDB & Elasticsearch records with 100% sync integrity, FastAPI + Docker behind Nginx HTTPS, production LLM triage cutting latency 46% across 120-run benchmark and lifting cross-model audit pass rate 51.9%->100%, Databricks Medallion + hybrid vector search RAG +39pp Recall@5 & 1.00 citation accuracy, non-invasive Manifest V3 Chrome Extension, M.S. Risk Management & Insurance, B.S. Statistics, fluent English)."
  ).trim();

  const prompt = `You are drafting tailored, de-AI cover letters for ${jobs.length} Wishlist Tier S/A/B job postings in "${sheet.getName()}".

Candidate Verified Facts (NEVER fabricate metrics or skills outside this summary):
${candidateBio}

Strict De-AI & Formatting Rules:
1. Plain text ONLY: ZERO Markdown (no backticks, no **bold**, no ##), ZERO 4-byte emojis, ZERO unexplained internal codenames.
2. Ban clichés: No 「深感榮幸 / 為貴司賦能 / 賦能 / 高度熱忱 / 至關重要 / 深入探討 / 不僅僅是...更是... / 致力於 / 期許能成為貴公司的一員」 or "thrilled to apply / passionate self-starter / leverage synergies / fast-paced environment".
3. Pick ONLY the 2 most relevant achievements that address each role's core pain points. Keep sentences short and natural.
4. Personalize with short company name (strip 股份有限公司/有限公司/台灣分公司) and clean role title (strip job codes/brackets like 【...】 or _F600).
5. Mention English fluency or insurance/statistics degree ONLY when directly relevant to the JD (never tack parenthetical test scores onto unrelated sentences).
6. Match JD language: ~180–260 Traditional Chinese characters for ZH roles (104-ready), or ~110–160 words for English roles.
7. For \`cvVersion\`, preserve existing value if non-empty, otherwise pick strictly one of: "汪予光_Applied AI / FDE" or "汪予光_Senior Data Engineer".

Output ONLY a single valid \`\`\`json code block containing a JSON array with exact keys:
[
  { "rowIndex": 23, "cvVersion": "汪予光_Applied AI / FDE", "coverLetter": "您好，\\n\\n..." }
]

Jobs Missing Cover Letter (${jobs.length} rows):
${JSON.stringify(jobs, null, 2)}`;

  return { prompt: prompt, count: jobs.length, sheetName: sheet.getName() };
}

function showBatchCoverLetterExportDialog() {
  const { prompt, count, sheetName } = buildBatchCoverLetterPrompt();
  if (!prompt || count === 0) {
    SpreadsheetApp.getUi().alert(
      `「${sheetName}」目前所有 Tier S / A / B 的 Wishlist 職缺都已經有 Cover Letter 了！`,
    );
    return;
  }

  const html = HtmlService.createHtmlOutput(
    `<!DOCTYPE html>
    <html>
      <body style="font-family:sans-serif;padding:10px;margin:0;">
        <p style="margin:0 0 8px;font-size:13px;color:#334155;">已擷取「${sheetName}」中 <b>${count} 筆</b>缺少 Cover Letter 的 Tier S/A/B Wishlist 職缺，複製貼到 ChatGPT / Gemini Web 即可免 MCP Token 批次生成：</p>
        <button id="copyBtn" style="width:100%;padding:9px;margin-bottom:8px;background:#1E3A8A;color:#fff;border:none;border-radius:6px;font-weight:600;cursor:pointer;">
          📋 複製批次 Cover Letter Prompt (${count} 筆)
        </button>
        <textarea id="promptArea" style="width:100%;height:320px;box-sizing:border-box;font-family:monospace;font-size:11px;padding:6px;"></textarea>
        <script>
          const text = ${JSON.stringify(prompt)};
          document.getElementById("promptArea").value = text;
          document.getElementById("copyBtn").onclick = async () => {
            await navigator.clipboard.writeText(text);
            const btn = document.getElementById("copyBtn");
            btn.textContent = "✅ 已複製！請貼到 ChatGPT / Gemini Web";
            btn.style.background = "#059669";
          };
        </script>
      </body>
    </html>`,
  )
    .setWidth(560)
    .setHeight(430);

  SpreadsheetApp.getUi().showModalDialog(
    html,
    `✍️ 匯出批次 Cover Letter Prompt (${count} 筆)`,
  );
}

function showBatchCoverLetterImportDialog() {
  const html = HtmlService.createHtmlOutput(
    `<!DOCTYPE html>
    <html>
      <body style="font-family:sans-serif;padding:10px;margin:0;">
        <p style="margin:0 0 8px;font-size:13px;color:#334155;">貼上 LLM 回傳的 JSON 陣列（可直接貼整段回覆，只會寫入 AH 欄 Cover Letter 與空白的 Y 欄履歷版本）：</p>
        <textarea id="jsonArea" placeholder='[ { "rowIndex": 23, "cvVersion": "汪予光_Applied AI / FDE", "coverLetter": "..." } ]' style="width:100%;height:300px;box-sizing:border-box;font-family:monospace;font-size:11px;padding:6px;"></textarea>
        <button id="applyBtn" style="width:100%;padding:9px;margin-top:8px;background:#059669;color:#fff;border:none;border-radius:6px;font-weight:600;cursor:pointer;">
          ⚡ 批次寫回 Cover Letter
        </button>
        <div id="status" style="margin-top:8px;font-size:12px;color:#334155;"></div>
        <script>
          document.getElementById("applyBtn").onclick = () => {
            const btn = document.getElementById("applyBtn");
            const status = document.getElementById("status");
            const raw = document.getElementById("jsonArea").value;
            btn.disabled = true;
            btn.textContent = "⏳ 寫入中...";
            status.textContent = "";

            google.script.run
              .withSuccessHandler((msg) => {
                btn.disabled = false;
                btn.textContent = "⚡ 批次寫回 Cover Letter";
                status.style.color = "#059669";
                status.textContent = msg;
              })
              .withFailureHandler((err) => {
                btn.disabled = false;
                btn.textContent = "⚡ 批次寫回 Cover Letter";
                status.style.color = "#dc2626";
                status.textContent = "錯誤：" + err.message;
              })
              .applyBatchCoverLetter(raw);
          };
        </script>
      </body>
    </html>`,
  )
    .setWidth(560)
    .setHeight(430);

  SpreadsheetApp.getUi().showModalDialog(html, "📥 貼回批次 Cover Letter JSON");
}

function applyBatchCoverLetter(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) throw new Error("請先貼上 JSON 內容。");

  const fenced = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  let candidate =
    fenced.length > 0 ? fenced[fenced.length - 1][1].trim() : trimmed;

  if (!candidate.startsWith("[")) {
    const start = candidate.indexOf("[");
    const end = candidate.lastIndexOf("]");
    if (start !== -1 && end !== -1 && end > start) {
      candidate = candidate.slice(start, end + 1);
    }
  }

  let items;
  try {
    items = JSON.parse(candidate);
  } catch (err) {
    throw new Error("JSON 解析失敗：" + err.message);
  }

  if (!Array.isArray(items)) {
    throw new Error("格式錯誤：回傳內容必須是 JSON 陣列 ([ ... ])。");
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = getActiveOrDefaultSheet(ss);
  if (!sheet) throw new Error(`找不到工作表 "${SHEET_NAME}"`);

  ensureCoverLetterColumn(sheet);
  const nowStr = new Date().toLocaleString("zh-TW", { hour12: false });
  let updatedCount = 0;

  items.forEach((item) => {
    const rowIdx = Number(item.rowIndex);
    const cl = String(item.coverLetter || "").trim();
    if (!rowIdx || rowIdx < 4 || !cl) return;

    sheet.getRange(rowIdx, COLS.coverLetter).setValue(cl);

    const cvVer = String(item.cvVersion || "").trim();
    if (cvVer) {
      const curCv = String(
        sheet.getRange(rowIdx, COLS.cvVersion).getValue() || "",
      ).trim();
      if (!curCv) {
        sheet.getRange(rowIdx, COLS.cvVersion).setValue(cvVer);
      }
    }

    sheet.getRange(rowIdx, COLS.lastSynced).setValue(nowStr);
    updatedCount++;
  });

  SpreadsheetApp.flush();
  return `✅ 成功將 ${updatedCount} 筆 Cover Letter 寫入「${sheet.getName()}」AH 欄！`;
}
