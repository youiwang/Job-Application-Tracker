const MODE_DESCRIPTIONS = {
  manual: "複製 Prompt 貼到 ChatGPT / Gemini Web，再一鍵貼回解析並寫入 Sheet。",
  mcp: "免複製貼上：將職缺存入 Sheet 待評分佇列，在 Antigravity / Claude 用 MCP 自動評分與更新。",
  api: "直接呼叫 Gemini API 進行結構化評分並自動預填表單。",
};

function renderMode(mode) {
  const activeMode = MODE_DESCRIPTIONS[mode] ? mode : "manual";
  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === activeMode);
  });
  const desc = document.getElementById("mode-desc");
  if (desc) desc.textContent = MODE_DESCRIPTIONS[activeMode];
}

chrome.storage.local.get({ jtsWorkMode: "manual" }, (res) => {
  renderMode(res.jtsWorkMode);
});

document.querySelectorAll(".mode-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.mode;
    chrome.storage.local.set({ jtsWorkMode: mode }, () => {
      renderMode(mode);
    });
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.jtsWorkMode) {
    renderMode(changes.jtsWorkMode.newValue);
  }
});
