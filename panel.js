const ACTS = { 1: "天天见（每日场）", 2: "星期五（周五场）" };

const BADGE = {
  joined: ["joined", "已报名"],
  ready: ["ready", "可报名"],
  need_slide: ["need_slide", "需滑块"],
  unqualified: ["unqualified", "资格不足"],
  not_open: ["not_open", "未开放"],
  closed: ["closed", "已结束"],
  error: ["error", "异常"],
  pending: ["pending", "未查询"]
};

// 账号 id -> { actId -> 状态 }
const stateMap = {};
// 账号 id -> 两场记录数据（报名 + 中奖）
const recordMap = {};
// 账号 id -> 资料 { userName, face, vip, vipText }
const infoMap = {};
// 账号 id -> 资料读取失败原因（用于判定登录失效）
const infoFailMap = {};

// ---- 列表：搜索 / 筛选 / 排序 / 手动拖拽顺序 ----
const ORDER_KEY = "ra_order";
let accountsCache = [];
let orderIds = [];
let searchText = "";
let filterKey = "all";
let sortKey = "manual";
let dragId = null;

// ---- 扫码登录 ----
// app 名对应 115 扫码接口；活动网页接口只认网页端（web）签发的凭证
const QR_APPS = [
  { app: "web", label: "网页端（报名 / 查询用）" },
  { app: "ios", label: "苹果手机端" },
  { app: "android", label: "安卓手机端" },
  { app: "ipad", label: "苹果平板端" },
  { app: "tv", label: "安卓电视端" },
  { app: "os_windows", label: "Windows 电脑端" },
  { app: "os_mac", label: "macOS 电脑端" }
];

let qrTimer = null;
let qrSession = null; // { uid, time, sign, app }
let qrDone = false;   // 本轮是否已到终态（成功 / 失效）
let qrFailCount = 0;

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function avatarUrl(face) {
  if (!face) return "";
  if (face.startsWith("//")) return "https:" + face;
  if (face.startsWith("/")) return "https://my.115.com" + face;
  return face;
}

function send(msg) {
  return new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
}

// ---- 手动排序顺序持久化 ----
async function loadOrder() {
  const r = await chrome.storage.local.get(ORDER_KEY);
  orderIds = Array.isArray(r[ORDER_KEY]) ? r[ORDER_KEY] : [];
}

async function saveOrder() {
  await chrome.storage.local.set({ [ORDER_KEY]: orderIds });
}

function displayNameOf(acc) {
  const info = infoMap[acc.id] || {};
  return acc.remark || info.userName || acc.uid || "未命名";
}

// 登录状态：ok 已登录 / dead 失效 / unknown 未检测
function loginState(accId) {
  if (infoMap[accId]) return "ok";
  const fail = infoFailMap[accId] || "";
  if (/未登录|失效|登录/.test(fail)) return "dead";
  const states = stateMap[accId] || {};
  const errs = [states[1], states[2]].filter(Boolean);
  if (errs.length && errs.every((s) => s.state === "error" && /未登录|失效|登录/.test(s.error || ""))) return "dead";
  return "unknown";
}

function visibleAccounts() {
  let list = accountsCache.slice();
  const q = searchText.trim().toLowerCase();
  if (q) {
    list = list.filter((a) => {
      const name = displayNameOf(a).toLowerCase();
      const nick = ((infoMap[a.id] || {}).userName || "").toLowerCase();
      const uid = (a.uid || "").toLowerCase();
      return name.includes(q) || nick.includes(q) || uid.includes(q);
    });
  }
  if (filterKey === "vip") list = list.filter((a) => (infoMap[a.id] || {}).vip);
  else if (filterKey === "nonvip") list = list.filter((a) => !(infoMap[a.id] || {}).vip);
  else if (filterKey === "won") list = list.filter((a) => accountRecordStatus(a.id) === "won");
  else if (filterKey === "lost") list = list.filter((a) => accountRecordStatus(a.id) === "lost");
  else if (filterKey === "nojoin") list = list.filter((a) => accountRecordStatus(a.id) === "none");
  else if (filterKey === "dead") list = list.filter((a) => loginState(a.id) === "dead");

  const byName = (x, y) => displayNameOf(x).localeCompare(displayNameOf(y), "zh");
  if (sortKey === "name") list.sort(byName);
  else if (sortKey === "uid") list.sort((x, y) => String(x.uid).localeCompare(String(y.uid), undefined, { numeric: true }));
  else if (sortKey === "wins") list.sort((x, y) => winCountOf(y.id) - winCountOf(x.id));
  else if (sortKey === "record") {
    const rank = (s) => (s === "won" ? 0 : s === "lost" ? 1 : s === "none" ? 2 : 3);
    list.sort((x, y) => rank(accountRecordStatus(x.id)) - rank(accountRecordStatus(y.id)) || byName(x, y));
  }
  else if (sortKey === "login") {
    const rank = (s) => (s === "dead" ? 0 : s === "unknown" ? 1 : 2);
    list.sort((x, y) => rank(loginState(x.id)) - rank(loginState(y.id)) || byName(x, y));
  } else {
    const idx = (id) => { const i = orderIds.indexOf(id); return i < 0 ? orderIds.length : i; };
    list.sort((x, y) => idx(x.id) - idx(y.id));
  }
  return list;
}

function badge(st) {
  const [cls, label] = BADGE[st.state] || BADGE.pending;
  return `<span class="badge ${cls}">${label}</span>`;
}

function actBox(accId, actId, st) {
  st = st || { state: "pending", summary: "未查询，点刷新获取状态", period: null };
  const period = st.period || {};
  const sub = [st.summary || st.error || "—", period.name ? period.name : ""].filter(Boolean).join(" · ");
  const subTitle = [st.summary || st.error || "—", period.name ? period.name + " · 开奖 " + period.drawText : ""].filter(Boolean).join(" · ");
  return `
    <div class="act-box">
      <div class="act-top">
        <div class="act-left"><span class="act-title">${ACTS[actId]}</span>${badge(st)}</div>
        <div class="act-actions">
          <button class="ghost" data-refresh="${accId}" data-act="${actId}">刷新</button>
          <button data-open="${accId}" data-act="${actId}">打开</button>
          <button class="ghost" data-join-toggle="${accId}" data-act="${actId}">代提交</button>
        </div>
      </div>
      <div class="act-sub" title="${esc(subTitle)}">${esc(sub)}</div>
      <div class="panel" id="panel-${accId}-${actId}">
        <input id="verify-${accId}-${actId}" type="text" placeholder="回填滑块 verify（captchaVerifyParam）" />
        <div class="row">
          <button data-join="${accId}" data-act="${actId}">提交报名</button>
        </div>
        <div class="result" id="result-${accId}-${actId}"></div>
      </div>
    </div>`;
}

function winCountOf(accId) {
  const rec = recordMap[accId];
  if (!rec) return 0;
  return rec.reduce((n, a) => n + ((a.rewards || []).length), 0);
}

// 账号层面的中奖 / 报名状态：
//  won   已中奖：任意一场存在中奖记录（rewards 非空，或报名记录 won=true）
//  lost  未中奖：有报名记录，但没有任何一条中奖（待开奖 / 未中奖 / 已失效均视为未中）
//  none  未报名：两场都没有任何报名记录
//  unknown 未查询：尚未拉取记录（避免把还没刷新的号误判为未报名）
function accountRecordStatus(accId) {
  const rec = recordMap[accId];
  if (!rec || !Array.isArray(rec)) return "unknown";
  const regs = rec.flatMap((a) => a.registrations || []);
  const wins = rec.reduce((n, a) => n + ((a.rewards || []).length), 0);
  const wonReg = regs.some((r) => r.won);
  if (wins > 0 || wonReg) return "won";
  if (regs.length === 0) return "none";
  return "lost";
}

// 取一场最近一条报名记录
function latestReg(a) {
  const regs = (a && a.registrations) || [];
  if (!regs.length) return null;
  return [...regs].sort((x, y) => (y.joinedAt || 0) - (x.joinedAt || 0))[0];
}

// 单场最近一期情况：{ text, won }
function actSummary(a) {
  const latest = latestReg(a);
  if (!latest) return { text: "未报名", won: false };
  if (latest.won) {
    const rew = ((a && a.rewards) || []).find((w) => w.periodId === latest.periodId);
    return { text: "中奖" + (rew ? "·" + rew.prizeText : ""), won: true };
  }
  return { text: latest.label, won: false };
}

// 头部摘要：累计中奖次数 + 天天见 / 星期五各自最近一期情况
function headSummary(accId) {
  const rec = recordMap[accId];
  if (!rec) return "";
  const total = rec.reduce((n, a) => n + ((a.rewards || []).length), 0);
  const daily = rec.find((a) => a.actId === 1) || {};
  const friday = rec.find((a) => a.actId === 2) || {};
  const d = actSummary(daily);
  const f = actSummary(friday);
  const seg = (label, s) => `<span class="seg">${label}：<span class="${s.won ? "won" : ""}">${esc(s.text)}</span></span>`;
  return `<span class="head-summary"><span class="seg total">累计中奖 ${total} 次</span>${seg("天天见", d)}${seg("星期五", f)}</span>`;
}

function render(accounts) {
  const box = document.getElementById("list");
  if (!accountsCache.length) {
    box.innerHTML = '<div class="card empty">还没有账号，先在上方粘贴 Cookie 保存</div>';
    return;
  }
  if (!accounts.length) {
    box.innerHTML = '<div class="card empty">没有符合当前搜索 / 筛选条件的账号</div>';
    return;
  }
  const draggable = sortKey === "manual";
  box.innerHTML = accounts.map((acc) => {
    const win = winCountOf(acc.id);
    const info = infoMap[acc.id] || {};
    const login = loginState(acc.id);
    const cls = ["card", win ? "card-win" : "", login === "dead" ? "card-dead" : ""].filter(Boolean).join(" ");
    const hasName = !!(acc.remark || info.userName);
    // 有备注/昵称时主名用名字，UID 单独附一行；无昵称时主名直接带 UID 前缀，避免只剩一串数字认不出
    const displayName = hasName ? (acc.remark || info.userName) : (acc.uid ? `UID ${acc.uid}` : "未命名");
    const nickMeta = acc.remark && info.userName && info.userName !== acc.remark ? info.userName : "";
    const showUidMeta = hasName && !!acc.uid;
    const vipLabel = info.vipText || "VIP";
    const vipTip = info.vipRaw && Object.keys(info.vipRaw).length
      ? "原始字段：" + Object.entries(info.vipRaw).map(([k, v]) => `${k}=${v}`).join("，")
      : "VIP 等级";
    const vipBadge = info.vip ? `<span class="vip-badge" title="${esc(vipTip)}">${esc(vipLabel)}</span>` : "";
    const loginBadge = login === "ok"
      ? '<span class="login-badge ok">已登录</span>'
      : login === "dead"
        ? '<span class="login-badge dead">登录失效</span>'
        : '<span class="login-badge unknown">未检测</span>';
    const deadTip = login === "dead" ? '<span class="dead-tip">Cookie 已失效，请重新扫码或粘贴</span>' : "";
    const recStatus = accountRecordStatus(acc.id);
    const recBadge = recStatus === "won"
      ? '<span class="rec-badge won">已中奖</span>'
      : recStatus === "lost"
        ? '<span class="rec-badge lost">未中奖</span>'
        : recStatus === "none"
          ? '<span class="rec-badge none">未报名</span>'
          : "";
    const avatarSrc = avatarUrl(info.face);
    const avatar = avatarSrc
      ? `<img class="account-avatar" src="${esc(avatarSrc)}" alt="" />`
      : `<span class="account-avatar account-avatar-empty">${esc((displayName || "?").slice(0, 1))}</span>`;
    return `
    <div class="${cls}" data-id="${acc.id}" draggable="${draggable ? "true" : "false"}" ${draggable ? "" : 'data-nodrag="1"'}>
      <div class="account-head">
        <span class="drag-handle" title="拖拽调整顺序">⠿</span>
        ${avatar}
        <div class="head-info">
          <span class="account-name">${esc(displayName)}</span>
          ${vipBadge}
          ${loginBadge}
          ${recBadge}
          ${showUidMeta ? `<span class="account-meta">UID ${esc(acc.uid)}</span>` : ""}
          ${nickMeta ? `<span class="account-meta">${esc(nickMeta)}</span>` : ""}
          ${win ? `<span class="win-badge">中奖 ${win} 项</span>` : ""}
          ${deadTip}
          ${headSummary(acc.id)}
        </div>
        <div class="head-actions">
          <button class="ghost" data-records="${acc.id}" data-name="${esc(displayName)}">记录</button>
          <button class="danger" data-delete="${acc.id}">删除</button>
        </div>
      </div>
      <div class="acts">
        ${[1, 2].map((actId) => actBox(acc.id, actId, (stateMap[acc.id] || {})[actId])).join("")}
      </div>
    </div>`;
  }).join("");
}

function renderVisible() {
  render(visibleAccounts());
}

async function load() {
  const accounts = await send({ type: "ACCOUNTS_LIST" });
  accountsCache = Array.isArray(accounts) ? accounts : [];
  orderIds = orderIds.filter((id) => accountsCache.some((a) => a.id === id));
  renderVisible();
}

async function refreshAccount(accId, actId) {
  const result = document.getElementById(`result-${accId}-${actId}`);
  const st = await send({ type: "STATUS_FOR", accountId: accId, actId });
  (stateMap[accId] = stateMap[accId] || {})[actId] = st;
  if (result) { result.className = "result " + (st.ok ? "ok" : "err"); result.textContent = ""; }
  await load();
}

function recordsAct(a) {
  const rew = a.rewards || [];
  const regs = a.registrations || [];
  const rewHtml = rew.length
    ? rew.map((r) => `<div class="rec-row rec-win">中奖 ${esc(r.prizeText)} · ${esc(r.deliveryLabel)}${r.deliveryText && r.deliveryText !== "--" ? " · " + esc(r.deliveryText) : ""}</div>`).join("")
    : '<div class="rec-row rec-empty">暂无中奖记录</div>';
  const regHtml = regs.length
    ? regs.slice(0, 10).map((r) => `<div class="rec-row">${esc(r.label)} · 报名 ${esc(r.joinedText)}${r.drawText && r.drawText !== "--" ? " · 开奖 " + esc(r.drawText) : ""}</div>`).join("")
    : '<div class="rec-row rec-empty">暂无报名记录</div>';
  return `<div class="rec-act">
    <div class="rec-title">${esc(a.name)}</div>
    <div class="rec-section">中奖</div>${rewHtml}
    <div class="rec-section">报名</div>${regHtml}
  </div>`;
}

async function openModal(accId, accName) {
  const scrim = document.getElementById("modal-scrim");
  const title = document.getElementById("modal-title");
  const body = document.getElementById("modal-body");
  title.textContent = accName || "账号记录";
  scrim.classList.remove("hidden");
  body.innerHTML = '<div class="result">查询记录中…</div>';
  let acts = recordMap[accId];
  if (!acts) {
    const res = await send({ type: "RECORDS_FOR", accountId: accId });
    if (!res.ok) { body.innerHTML = `<div class="result err">${esc(res.error || "读取失败")}</div>`; return; }
    recordMap[accId] = acts = res.acts;
  }
  body.innerHTML = acts.map(recordsAct).join("");
}

function closeModal() {
  document.getElementById("modal-scrim").classList.add("hidden");
}

async function refreshInfos(accounts) {
  for (const acc of accounts) {
    const info = await send({ type: "INFO_FOR", accountId: acc.id });
    if (info && info.ok) { infoMap[acc.id] = info; delete infoFailMap[acc.id]; }
    else infoFailMap[acc.id] = (info && info.error) || "未取到账号资料";
  }
}

async function refreshAll() {
  const accounts = await send({ type: "ACCOUNTS_LIST" });
  for (const acc of accounts) {
    const [s1, s2, rec, info] = await Promise.all([
      send({ type: "STATUS_FOR", accountId: acc.id, actId: 1 }),
      send({ type: "STATUS_FOR", accountId: acc.id, actId: 2 }),
      send({ type: "RECORDS_FOR", accountId: acc.id }),
      send({ type: "INFO_FOR", accountId: acc.id })
    ]);
    (stateMap[acc.id] = stateMap[acc.id] || {})[1] = s1;
    (stateMap[acc.id] = stateMap[acc.id] || {})[2] = s2;
    if (rec && rec.ok) recordMap[acc.id] = rec.acts;
    if (info && info.ok) { infoMap[acc.id] = info; delete infoFailMap[acc.id]; }
    else infoFailMap[acc.id] = (info && info.error) || "未取到账号资料";
  }
  await load();
}

document.getElementById("list").addEventListener("click", async (e) => {
  const openBtn = e.target.closest("[data-open]");
  if (openBtn) {
    const res = await send({ type: "OPEN_FOR", accountId: openBtn.dataset.open, actId: Number(openBtn.dataset.act) });
    if (!res.ok) alert(res.error || "打开失败");
    return;
  }
  const recBtn = e.target.closest("[data-records]");
  if (recBtn) {
    openModal(recBtn.dataset.records, recBtn.dataset.name);
    return;
  }
  const refreshBtn = e.target.closest("[data-refresh]");
  if (refreshBtn) {
    refreshAccount(refreshBtn.dataset.refresh, Number(refreshBtn.dataset.act));
    return;
  }
  const toggle = e.target.closest("[data-join-toggle]");
  if (toggle) {
    document.getElementById(`panel-${toggle.dataset.joinToggle}-${toggle.dataset.act}`).classList.toggle("open");
    return;
  }
  const joinBtn = e.target.closest("[data-join]");
  if (joinBtn) {
    const accId = joinBtn.dataset.join;
    const actId = Number(joinBtn.dataset.act);
    const verify = document.getElementById(`verify-${accId}-${actId}`).value.trim();
    const result = document.getElementById(`result-${accId}-${actId}`);
    result.className = "result"; result.textContent = "提交中…";
    const res = await send({ type: "JOIN_FOR", accountId: accId, actId, verify });
    result.className = "result " + (res.ok ? "ok" : "err");
    result.textContent = res.message || res.error || "未知结果";
    if (res.ok) refreshAccount(accId, actId);
    return;
  }
  const delBtn = e.target.closest("[data-delete]");
  if (delBtn) {
    const id = delBtn.dataset.delete;
    if (delBtn.dataset.confirm !== "1") {
      delBtn.dataset.confirm = "1";
      delBtn.textContent = "确认删除？";
      setTimeout(() => { delBtn.dataset.confirm = ""; delBtn.textContent = "删除"; }, 2500);
      return;
    }
    await send({ type: "ACCOUNT_DELETE", id });
    delete stateMap[id];
    delete recordMap[id];
    delete infoMap[id];
    delete infoFailMap[id];
    load();
  }
});

document.getElementById("add-btn").addEventListener("click", async () => {
  const remark = document.getElementById("acc-remark").value.trim();
  const raw = document.getElementById("acc-cookie").value.trim();
  if (!raw) { alert("请粘贴 Cookie"); return; }
  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter((s) => /UID=/i.test(s));
  if (!lines.length) { alert("未识别到含 UID 的 Cookie"); return; }
  let ok = 0, fail = 0;
  for (const cookie of lines) {
    const res = await send({ type: "ACCOUNT_ADD", remark, cookie });
    if (res.ok) ok++; else fail++;
  }
  document.getElementById("acc-remark").value = "";
  document.getElementById("acc-cookie").value = "";
  load();
  if (fail) alert(`已保存 ${ok} 个，失败 ${fail} 个`);
});

document.getElementById("refresh-all").addEventListener("click", refreshAll);

// ---- 搜索 / 筛选 / 排序 ----
document.getElementById("search-input").addEventListener("input", (e) => {
  searchText = e.target.value;
  renderVisible();
});
document.getElementById("filter-select").addEventListener("change", (e) => {
  filterKey = e.target.value;
  renderVisible();
});
document.getElementById("sort-select").addEventListener("change", (e) => {
  sortKey = e.target.value;
  renderVisible();
});
document.getElementById("order-reset").addEventListener("click", async () => {
  orderIds = [];
  await saveOrder();
  renderVisible();
});

// ---- 拖拽自定义排序（仅“自定义顺序”下启用） ----
function reorderOrder(dragId, targetId, before) {
  for (const a of accountsCache) if (!orderIds.includes(a.id)) orderIds.push(a.id);
  orderIds = orderIds.filter((id) => id !== dragId);
  const ti = orderIds.indexOf(targetId);
  if (ti < 0) orderIds.push(dragId);
  else orderIds.splice(before ? ti : ti + 1, 0, dragId);
}

const listEl = document.getElementById("list");
listEl.addEventListener("dragstart", (e) => {
  if (sortKey !== "manual") { e.preventDefault(); return; }
  const card = e.target.closest(".card[data-id]");
  if (!card) { e.preventDefault(); return; }
  dragId = card.dataset.id;
  card.classList.add("dragging");
  e.dataTransfer.effectAllowed = "move";
  try { e.dataTransfer.setData("text/plain", dragId); } catch (_e) {}
});
listEl.addEventListener("dragover", (e) => {
  if (sortKey !== "manual" || !dragId) return;
  e.preventDefault();
  const card = e.target.closest(".card[data-id]");
  listEl.querySelectorAll(".card.drag-over").forEach((c) => c.classList.remove("drag-over"));
  if (card && card.dataset.id !== dragId) card.classList.add("drag-over");
});
listEl.addEventListener("drop", (e) => {
  if (sortKey !== "manual" || !dragId) return;
  e.preventDefault();
  const card = e.target.closest(".card[data-id]");
  if (card && card.dataset.id !== dragId) {
    const rect = card.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height / 2;
    reorderOrder(dragId, card.dataset.id, before);
  }
  listEl.querySelectorAll(".card.drag-over").forEach((c) => c.classList.remove("drag-over"));
  dragId = null;
  saveOrder();
  renderVisible();
});
listEl.addEventListener("dragend", () => {
  listEl.querySelectorAll(".card.dragging,.card.drag-over").forEach((c) => c.classList.remove("dragging", "drag-over"));
  dragId = null;
});

document.getElementById("modal-close").addEventListener("click", closeModal);
document.getElementById("modal-scrim").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeModal();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeModal(); closeQrModal(); }
});

// ---- 扫码登录流程 ----
function qrSetStatus(text, cls) {
  const el = document.getElementById("qr-status");
  el.textContent = text;
  el.className = "qr-status " + (cls || "wait");
}

function clearQrTimer() {
  if (qrTimer) { clearInterval(qrTimer); qrTimer = null; }
}

// 扫码接口不带当前浏览器 Cookie，避免把现有登录态带过去互相干扰
async function qrJson(url, opts) {
  const resp = await fetch(url, Object.assign(
    { credentials: "omit", headers: { Accept: "application/json, text/plain, */*" } },
    opts || {}
  ));
  if (!resp.ok) throw { code: resp.status, message: "HTTP " + resp.status };
  return resp.json();
}

function qrOk(payload) {
  return payload.code == 0 || payload.state === 1 || payload.state === true;
}

async function qrToken(app) {
  const payload = await qrJson(`https://qrcodeapi.115.com/api/1.0/${app}/1.0/token`);
  if (!qrOk(payload)) throw { code: payload.code ?? -1, message: payload.message || "获取二维码失败" };
  const d = payload.data || {};
  if (!d.uid) throw { code: -1, message: "二维码凭证缺失" };
  return d;
}

async function qrImageDataUrl(uid) {
  const resp = await fetch(
    `https://qrcodeapi.115.com/api/1.0/web/1.0/qrcode?qrfrom=1&client=0&uid=${encodeURIComponent(uid)}`,
    { credentials: "omit" }
  );
  if (!resp.ok) throw { code: resp.status, message: "二维码图片加载失败" };
  const blob = await resp.blob();
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error("图片读取失败"));
    r.readAsDataURL(blob);
  });
}

async function qrPollStatus() {
  const s = qrSession;
  if (!s) return null;
  const payload = await qrJson(
    `https://qrcodeapi.115.com/get/status/?uid=${encodeURIComponent(s.uid)}&time=${s.time}&sign=${encodeURIComponent(s.sign)}&_=${Date.now()}`
  );
  if (!qrOk(payload)) throw { code: payload.code ?? -1, message: payload.message || "状态查询失败" };
  return payload.data || {};
}

async function qrLogin(app, uid) {
  const body = new URLSearchParams({ account: uid, app });
  const resp = await fetch(`https://passportapi.115.com/app/1.0/${app}/1.0/login/qrcode`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: body.toString()
  });
  if (!resp.ok) throw { code: resp.status, message: "登录请求失败 HTTP " + resp.status };
  const payload = await resp.json();
  if (!qrOk(payload)) throw { code: payload.code ?? -1, message: payload.message || "换取登录态失败" };
  // 兼容凭证平铺或包在 data 内两种结构
  const d = payload.data || payload;
  return d;
}

async function startQr() {
  clearQrTimer();
  qrDone = false;
  qrFailCount = 0;
  const app = document.getElementById("qr-app").value;
  const img = document.getElementById("qr-img");
  const ph = document.getElementById("qr-placeholder");
  const refresh = document.getElementById("qr-refresh");
  refresh.classList.add("hidden");
  img.classList.add("hidden");
  ph.classList.remove("hidden");
  ph.textContent = "正在生成二维码…";
  qrSetStatus("正在生成二维码…", "wait");
  try {
    const d = await qrToken(app);
    qrSession = { uid: d.uid, time: d.time, sign: d.sign, app };
    img.src = await qrImageDataUrl(d.uid);
    img.classList.remove("hidden");
    ph.classList.add("hidden");
    qrSetStatus("请用 115 App 扫码并确认登录", "wait");
    qrTimer = setInterval(pollQr, 2500);
  } catch (e) {
    ph.classList.remove("hidden");
    ph.textContent = "二维码生成失败";
    qrSetStatus(e.message || "生成失败", "err");
    refresh.classList.remove("hidden");
  }
}

async function pollQr() {
  if (qrDone || !qrSession) return;
  let data;
  try {
    data = await qrPollStatus();
    qrFailCount = 0;
  } catch (e) {
    qrFailCount++;
    if (qrFailCount >= 5) qrSetStatus("网络异常，多次轮询失败，可点刷新重试", "err");
    return; // 网络异常不判终态，下一轮继续
  }
  const st = data.status;
  if (st === 2) {
    qrDone = true;
    clearQrTimer();
    qrSetStatus("扫码已确认，正在登录…", "wait");
    await doQrLogin();
  } else if (st === -2) {
    qrDone = true;
    clearQrTimer();
    qrSetStatus("二维码已失效或已取消", "err");
    document.getElementById("qr-refresh").classList.remove("hidden");
  } else {
    qrSetStatus(data.msg || "等待扫码…", "wait");
  }
}

async function doQrLogin() {
  try {
    const d = await qrLogin(qrSession.app, qrSession.uid);
    const c = d.cookie || {};
    const parts = [];
    if (c.UID) parts.push("UID=" + c.UID);
    if (c.CID) parts.push("CID=" + c.CID);
    if (c.KID) parts.push("KID=" + c.KID);
    if (c.SEID) parts.push("SEID=" + c.SEID);
    if (!parts.length) throw new Error("未取到登录凭证（UID/CID/SEID 为空）");
    const remark = document.getElementById("qr-remark").value.trim() || d.user_name || "";
    const res = await send({ type: "ACCOUNT_ADD", remark, cookie: parts.join("; ") });
    if (!res.ok) throw new Error(res.error || "保存账号失败");
    qrSetStatus("登录成功，已保存账号", "ok");
    await load();
    setTimeout(closeQrModal, 700);
  } catch (e) {
    qrDone = false; // 允许点刷新重试
    qrSetStatus(e.message || "登录失败", "err");
    document.getElementById("qr-refresh").classList.remove("hidden");
  }
}

function openQrModal() {
  const sel = document.getElementById("qr-app");
  if (!sel.options.length) {
    for (const a of QR_APPS) {
      const o = document.createElement("option");
      o.value = a.app;
      o.textContent = a.label;
      sel.appendChild(o);
    }
  }
  document.getElementById("qr-scrim").classList.remove("hidden");
  startQr();
}

function closeQrModal() {
  clearQrTimer();
  qrSession = null;
  document.getElementById("qr-scrim").classList.add("hidden");
}

document.getElementById("qr-btn").addEventListener("click", openQrModal);
document.getElementById("qr-close").addEventListener("click", closeQrModal);
document.getElementById("qr-scrim").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeQrModal();
});
document.getElementById("qr-refresh").addEventListener("click", startQr);
document.getElementById("qr-app").addEventListener("change", startQr);

(async () => {
  await loadOrder();
  const accounts = await send({ type: "ACCOUNTS_LIST" });
  accountsCache = Array.isArray(accounts) ? accounts : [];
  orderIds = orderIds.filter((id) => accountsCache.some((a) => a.id === id));
  await refreshInfos(accountsCache);
  renderVisible();
})();
