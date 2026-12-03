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
  link: 23, // W: Link
  source: 24, // X: 管道/內推
  cvVersion: 25, // Y: 履歷版本
  appliedDate: 26, // Z: 履歷寄送時間
  oaDate: 27, // AA: OA/測驗
  round1: 28, // AB: 第1面
  round2: 29, // AC: 第2面
  round3: 30, // AD: 第3面+
  nextAction: 31, // AE: 下次追蹤日
  outcome: 32, // AF: 結束原因
  lastSynced: 33, // AG: 最後同步時間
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

  const data = sheet.getRange(4, 1, lastRow - 3, 33).getValues();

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
  const sheet = ss.getSheetByName(SHEET_NAME);

  const tierFormulas = [];
  const scoreFormulas = [];

  for (let i = 4; i <= 102; i++) {
    // Column B: 加權總分 (滿分 32)
    scoreFormulas.push([
      `=IF(COUNTA(P${i}:S${i})<4, "", P${i}*2 + Q${i}*2 + R${i} + S${i} + N(T${i}))`,
    ]);

    // Column A: Tier (含 Hard Veto 與 Cap)
    // 若想把海外未確認簽證也鎖定在 Tier B，可在第二層 OR 加入 I${i}="Need verification"
    tierFormulas.push([
      `=IF(B${i}="", "", IF(OR(P${i}<=1, Q${i}<=1, B${i}<16), "Tier C", IF(OR(P${i}=2, Q${i}=2), "Tier B", IF(B${i}>=27, "Tier S", IF(B${i}>=22, "Tier A", "Tier B")))))`,
    ]);
  }

  sheet.getRange("B4:B102").setFormulas(scoreFormulas);
  sheet.getRange("A4:A102").setFormulas(tierFormulas);
  SpreadsheetApp.flush();
}
