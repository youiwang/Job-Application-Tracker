importScripts('config.js');

const APPS_SCRIPT_URL = CONFIG.APPS_SCRIPT_URL;
const SECRET_TOKEN = CONFIG.SECRET_TOKEN;
const GEMINI_API_KEY = CONFIG.GEMINI_API_KEY;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'LOOKUP_JOB') {
    const params = new URLSearchParams({
      token: SECRET_TOKEN,
      url: msg.url || '',
      company: msg.company || '',
      role: msg.role || ''
    });
    fetch(`${APPS_SCRIPT_URL}?${params.toString()}`)
      .then(r => r.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'SAVE_JOB') {
    fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token: SECRET_TOKEN, record: msg.record })
    })
      .then(r => r.json())
      .then(data => sendResponse(data))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'SCORE_JD') {
    scoreWithGemini(msg.scraped)
      .then(scored => sendResponse({ ok: true, scored }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});

async function scoreWithGemini(scraped) {
  const prompt = `
Score this Taiwan job using my rubric:
- 購買力 (1-5): NT$1.8M+=5, 1.45-1.8M=4, 1.2-1.45M=3, 950K-1.2M=2, <950K=1.
- 技術與發展 (1-5): Modern data/AI/cloud/infra ownership=5, standard prod=3, legacy=1.
- 通勤與簽證 (1-5): Hybrid/Remote=5, onsite within 15 min scooter ride from Taiwan Television Enterprise, Ltd. (No. 10, Sec. 3, Bade Rd., Songshan Dist., Taipei City 105, Taiwan (R.O.C.))=4, onsite 15-30 min=3, onsite >30 min=1.
- 文化與福利 (1-5): Better than 勞基法 PTO + modern office/eng culture=5, standard 勞基法=3.
- QoL加減分 (-2 to +2): +1 for >=12-15d Day-1 PTO, +1 for Hybrid/WFH, -1 for >30min scooter commute w/o WFH, -1 for old office/strict punch-in.

Job Data:
Title: ${scraped.role}
Company: ${scraped.company}
Salary Raw: ${scraped.rawSalary}
Location: ${scraped.location}
JD: ${scraped.jdText}
`;

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              comp: { type: 'STRING', description: 'Estimated annual TWD range, e.g. NT$1.2M - 1.6M' },
              workMode: { type: 'STRING', enum: ['Onsite', 'Hybrid', 'Remote'] },
              techStack: { type: 'STRING' },
              scoreComp: { type: 'INTEGER' },
              scoreTech: { type: 'INTEGER' },
              scoreLoc: { type: 'INTEGER' },
              scoreCult: { type: 'INTEGER' },
              qolMod: { type: 'INTEGER' },
              jdSummary: { type: 'STRING' },
              notes: { type: 'STRING' }
            },
            required: ['comp', 'workMode', 'techStack', 'scoreComp', 'scoreTech', 'scoreLoc', 'scoreCult', 'qolMod', 'jdSummary', 'notes']
          }
        }
      })
    }
  );
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || 'Gemini API error');
  return JSON.parse(data.candidates[0].content.parts[0].text);
}