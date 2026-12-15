// content.js —— 注入 115 周年庆活动页，右下角悬浮状态面板
(function () {
  if (document.getElementById("ra-panel")) return;

  // 从面板带 ra_scroll=1 进入时，自动滚动到报名主按钮（仅定位，不代点）
  if (/[?&]ra_scroll=1\b/.test(location.search)) {
    let scrolled = false;
    const findBtn = () => {
      const els = [...document.querySelectorAll('button, a, [role="button"]')];
      const text = (el) => (el.textContent || "").trim();
      const main = els.find((b) => /报名(好运天天见|老乡|星期五|周五)/.test(text(b)));
      const fallback = els.find((b) => /^报名/.test(text(b)) && !/记录|名单|规则/.test(text(b)));
      return main || fallback;
    };
    const tick = () => {
      if (scrolled) return;
      const t = findBtn();
      if (t) { t.scrollIntoView({ behavior: "smooth", block: "center" }); scrolled = true; }
    };
    const iv = setInterval(tick, 400);
    setTimeout(() => clearInterval(iv), 15000);
  }

  const BADGE = {
    joined: ["joined", "已报名"],
    ready: ["ready", "可报名"],
    need_slide: ["need_slide", "需滑块"],
    unqualified: ["unqualified", "资格不足"],
    not_open: ["not_open", "未开放"],
    closed: ["closed", "已结束"],
    error: ["error", "异常"]
  };

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  function send(msg) {
    return new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
  }

  const panel = document.createElement("div");
  panel.id = "ra-panel";
  panel.innerHTML = `
    <div class="ra-head">
      <span>周年庆助手</span>
      <button class="ra-toggle" title="收起">—</button>
    </div>
    <div class="ra-body" id="ra-body"><div class="ra-summary">查询中…</div></div>
  `;
  document.body.appendChild(panel);

  const fab = document.createElement("div");
  fab.id = "ra-fab";
  fab.textContent = "庆";
  fab.title = "打开周年庆助手";
  document.body.appendChild(fab);

  function card(st) {
    const [cls, label] = BADGE[st.state] || ["error", "未知"];
    const p = st.period || {};
    return `
      <div class="ra-card">
        <div class="ra-top">
          <span class="ra-title">${esc(st.name)}</span>
          <span class="ra-badge ${cls}">${label}</span>
        </div>
        <div class="ra-summary">${esc(st.summary || st.error || "—")}</div>
        ${p.name ? `<div class="ra-meta">${esc(p.name)} · 开奖 ${esc(p.drawText)}</div>` : ""}
        <button class="ra-open" data-url="${esc(st.url)}">打开报名页</button>
      </div>`;
  }

  async function load() {
    const body = document.getElementById("ra-body");
    const html = [];
    for (const actId of [1, 2]) {
      const st = await send({ type: "STATUS", actId });
      html.push(card(st));
    }
    body.innerHTML = html.join("");
  }

  panel.addEventListener("click", (e) => {
    const open = e.target.closest(".ra-open");
    if (open) { window.open(open.dataset.url, "_blank"); return; }
    if (e.target.closest(".ra-toggle")) panel.classList.toggle("ra-collapsed");
  });

  fab.addEventListener("click", () => panel.classList.toggle("ra-hidden"));

  load();
})();
