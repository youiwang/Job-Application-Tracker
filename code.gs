const SHEET_NAME = "Applications";
const SECRET_TOKEN =
  PropertiesService.getScriptProperties().getProperty("SECRET_TOKEN");

// Column mapping (1-indexed, matching your Applications tab: A=1, B=2, C=3 ... AC=29)
const COLS = {
  tier: 1, // A (formula - do not overwrite)
  totalScore: 2, // B (formula - do not overwrite)
  status: 3, // C: 目前狀態
  region: 4, // D: 地區
  company: 5, // E: 公司
  role: 6, // F: 職稱
  location: 7, // G: 地點
  workMode: 8, // H: 工作型態
  visa: 9, // I: 簽證/搬遷
  comp: 10, // J: 薪資/總包
  techStack: 11, // K: 技術
  scoreComp: 12, // L: 購買力 (1-5)
  scoreTech: 13, // M: 技術與發展 (1-5)
  scoreLoc: 14, // N: 通勤與簽證 (1-5)
  scoreCult: 15, // O: 文化與福利 (1-5)
  qolMod: 16, // P: QoL加減分 (-2~+2)
  jdSummary: 17, // Q: JD (存檔/摘要)
  notes: 18, // R: 評語
  link: 19, // S: Link
  source: 20, // T: 管道/內推
  cvVersion: 21, // U: 履歷版本
  appliedDate: 22, // V: 履歷寄送時間
  oaDate: 23, // W: OA/測驗
  round1: 24, // X: 第1面
  round2: 25, // Y: 第2面
  round3: 26, // Z: 第3面+
  nextAction: 27, // AA: 下次追蹤日
  outcome: 28, // AB: 結束原因
  lastSynced: 29, // AC: 最後同步時間
};

function normalizeUrl(url) {
  if (!url) return "";
  return url.split("?")[0].replace(/\/+$/, "").toLowerCase();
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON,
  );
}

// READ: Lookup existing row by URL (or company + role)
function doGet(e) {
  if ((e.parameter.token || "") !== SECRET_TOKEN) {
    return jsonResponse({ ok: false, error: "Unauthorized" });
  }

  const sheet =
    SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  const lastRow = sheet.getLastRow();
  if (lastRow < 4) return jsonResponse({ ok: true, found: false });

  const targetUrl = normalizeUrl(e.parameter.url || "");
  const targetCompany = (e.parameter.company || "").trim().toLowerCase();
  const targetRole = (e.parameter.role || "").trim().toLowerCase();

  const data = sheet.getRange(4, 1, lastRow - 3, 29).getValues();

  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const rowUrl = normalizeUrl(String(row[COLS.link - 1] || ""));
    const rowCompany = String(row[COLS.company - 1] || "")
      .trim()
      .toLowerCase();
    const rowRole = String(row[COLS.role - 1] || "")
      .trim()
      .toLowerCase();

    const urlMatch = targetUrl && rowUrl && targetUrl === rowUrl;
    const nameMatch =
      targetCompany &&
      targetRole &&
      rowCompany === targetCompany &&
      rowRole === targetRole;

    if (urlMatch || nameMatch) {
      const record = { rowIndex: i + 4 };
      for (const [key, colIdx] of Object.entries(COLS)) {
        record[key] = row[colIdx - 1];
      }
      return jsonResponse({ ok: true, found: true, record });
    }
  }

  return jsonResponse({ ok: true, found: false });
}

// WRITE / UPDATE: Insert into first empty row or update existing rowIndex
function doPost(e) {
  const payload = JSON.parse(e.postData.contents || "{}");
  if (payload.token !== SECRET_TOKEN) {
    return jsonResponse({ ok: false, error: "Unauthorized" });
  }

  const sheet =
    SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  const record = payload.record || {};
  let targetRow = Number(record.rowIndex) || 0;

  // Find first empty row (checking Company column E) from row 4 onward
  if (!targetRow) {
    const companies = sheet.getRange("E4:E102").getValues();
    for (let i = 0; i < companies.length; i++) {
      if (!String(companies[i][0]).trim()) {
        targetRow = i + 4;
        break;
      }
    }
    if (!targetRow) targetRow = sheet.getLastRow() + 1;
  }

  // Write only provided fields; never overwrite Tier (A) or Total Score (B) formulas
  for (const [key, colIdx] of Object.entries(COLS)) {
    if (key === "tier" || key === "totalScore") continue;
    if (record[key] !== undefined && record[key] !== null) {
      sheet.getRange(targetRow, colIdx).setValue(record[key]);
    }
  }

  SpreadsheetApp.flush(); // Force formula recalculation

  return jsonResponse({
    ok: true,
    rowIndex: targetRow,
    tier: sheet.getRange(targetRow, COLS.tier).getValue(),
    totalScore: sheet.getRange(targetRow, COLS.totalScore).getValue(),
  });
}
