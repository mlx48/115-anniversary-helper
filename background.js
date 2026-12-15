// background.js —— MV3 Service Worker
// 账号 Cookie 存 chrome.storage.local；后台代发状态查询、写入登录态并跳转活动页。

const BASE = "https://act.115.com";
const STORE_KEY = "ra_accounts";

const ACTS = {
  1: {
    name: "天天见",
    url: "https://115.com/storage/endorse/anniversary?giftView=daily"
  },
  2: {
    name: "星期五",
    url: "https://115.com/storage/endorse/anniversary/friday"
  }
};

function fmt(ts) {
  if (!ts) return "--";
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---- Cookie 解析 / 展示 ----
function parseCookie(str) {
  return String(str || "")
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf("=");
      if (i < 0) return null;
      return { name: p.slice(0, i).trim(), value: p.slice(i + 1).trim() };
    })
    .filter(Boolean);
}

function parseUid(cookie) {
  const u = parseCookie(cookie).find((x) => x.name === "UID");
  return u ? u.value.split("_")[0] : "";
}

// ---- 账号本地存储 ----
async function getAccounts() {
  const r = await chrome.storage.local.get(STORE_KEY);
  return r[STORE_KEY] || [];
}

async function setAccounts(list) {
  await chrome.storage.local.set({ [STORE_KEY]: list });
}

function publicView(a) {
  return {
    id: a.id,
    remark: a.remark,
    uid: parseUid(a.cookie),
    addedAt: a.addedAt
  };
}

// 把账号 Cookie 写入 115 域，切换浏览器当前登录态
async function applyCookie(cookieStr) {
  const items = parseCookie(cookieStr);
  if (!items.length) return { ok: false, error: "Cookie 解析为空" };
  const expires = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
  let applied = 0;
  for (const it of items) {
    try {
      await chrome.cookies.set({
        url: "https://115.com/",
        name: it.name,
        value: it.value,
        domain: ".115.com",
        path: "/",
        secure: true,
        httpOnly: false,
        sameSite: "no_restriction",
        expirationDate: expires
      });
      applied++;
    } catch (_e) {
      // 跳过单条写入失败
    }
  }
  return { ok: applied > 0, applied, total: items.length };
}

// ---- 活动接口 ----
async function api(path, { method = "GET", params, form, actId } = {}) {
  let url = BASE + path;
  if (params) url += "?" + new URLSearchParams(params);

  const headers = { Accept: "application/json, text/plain, */*" };
  if (actId != null) headers["act_id"] = String(actId);

  let body;
  if (form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(form).toString();
  }

  const resp = await fetch(url, { method, credentials: "include", headers, body });
  let payload;
  try {
    payload = await resp.json();
  } catch {
    throw { code: -1, message: "响应不是合法 JSON" };
  }
  if (payload.code != 0) {
    throw { code: payload.code ?? -1, message: payload.message || "未知错误", raw: payload };
  }
  return payload.data || {};
}

// 查询当前浏览器登录账号在某场的状态
async function fetchStatus(actId) {
  const out = {
    actId,
    name: ACTS[actId].name,
    url: ACTS[actId].url,
    ok: false,
    loggedIn: false,
    joined: false,
    state: "error",
    summary: "",
    error: "",
    qualification: null,
    period: null,
    verification: null
  };

  let stats;
  try {
    stats = await api("/api/1.0/web/26.0/lucky_fate/user_stats", { params: { act_id: actId } });
  } catch (e) {
    if (e.code === 99 || /登录/.test(e.message || "")) out.error = "未登录或登录已失效，请在浏览器登录 115 后刷新";
    else out.error = "查询状态失败：" + (e.message || "");
    return out;
  }

  out.ok = true;
  out.loggedIn = true;
  out.joined = !!stats.joined;
  out.registrationEnded = !!stats.registration_ended;
  out.verification = stats.verification || null;

  const q = stats.qualification || {};
  out.qualification = {
    qualified: q.qualified,
    basis: q.basis,
    required: q.required_daily_joins,
    completed: q.completed_daily_joins,
    remaining: q.remaining_daily_joins
  };

  if (out.joined) {
    out.state = "joined";
    out.summary = "本期已报名";
    return out;
  }
  if (out.registrationEnded) {
    out.state = "closed";
    out.summary = "本场报名已结束";
    return out;
  }
  if (q && q.qualified === false) {
    out.state = "unqualified";
    if (q.required_daily_joins != null && q.completed_daily_joins != null) {
      out.summary = `资格未达标：每日场 ${q.completed_daily_joins}/${q.required_daily_joins} 次（还差 ${q.remaining_daily_joins} 次）`;
    } else {
      out.summary = "资格未达标，暂不能报名";
    }
    return out;
  }

  let current;
  try {
    current = await api("/api/1.0/web/26.0/lucky_fate/current", { params: { act_id: actId } });
  } catch (e) {
    out.error = "查询期次失败：" + (e.message || "");
    return out;
  }

  const period = current.current || {};
  const serverTime = current.server_time || Math.floor(Date.now() / 1000);
  const inWindow = period.start_time <= serverTime && serverTime < period.end_time;

  out.period = {
    id: period.id,
    name: period.name,
    index: period.index,
    status: period.status,
    startText: fmt(period.start_time),
    endText: fmt(period.end_time),
    drawText: fmt(period.draw_at),
    inWindow,
    registrationStatus: current.registration_status,
    enabled: !!current.enabled
  };

  if (!current.enabled) {
    out.state = "not_open";
    out.summary = "活动未开启";
    return out;
  }
  if (current.registration_status !== "open" || current.registration_ended) {
    out.state = "not_open";
    out.summary = "报名通道未开放或已关闭";
    return out;
  }
  if (period.status !== 0) {
    out.state = "closed";
    out.summary = "该期次已开奖/已截止";
    return out;
  }
  if (!inWindow) {
    out.state = "not_open";
    out.summary = `不在报名时间窗内（${fmt(period.start_time)} ~ ${fmt(period.end_time)}）`;
    return out;
  }
  if (out.verification === "slide") {
    out.state = "need_slide";
    out.summary = "资格达标、在时间窗内；请在官网完成滑块后报名";
  } else {
    out.state = "ready";
    out.summary = "可报名";
  }
  return out;
}

// 按账号写入登录态后查状态
async function statusForAccount(accountId, actId) {
  const acc = (await getAccounts()).find((a) => a.id === accountId);
  if (!acc) return { state: "error", error: "账号不存在" };
  const applied = await applyCookie(acc.cookie);
  if (!applied.ok) return { state: "error", error: "写入登录态失败：" + (applied.error || "Cookie 无效") };
  return fetchStatus(actId);
}

// 报名记录状态文案
function regLabel(r) {
  if (r.won) return "中奖";
  if (r.status === 2) return "未中奖";
  if (r.status === 5) return "已失效";
  return "待开奖";
}
const DELIVERY_LABEL = { 0: "待发放", 1: "已发放", 2: "发放中", 3: "发放异常" };

function prizeText(prize) {
  if (!prize) return "奖品";
  if (prize.name) return prize.name;
  const kind = prize.kind;
  const amt = prize.amount != null ? prize.amount : "";
  const map = { long_vip: "长期VIP", vip_days: `${amt}天VIP`, cash: `¥${amt}`, space: `${amt}${prize.unit || ""}` };
  return map[kind] || (amt + (prize.unit || "")) || "奖品";
}

// 当前登录账号在某场的报名记录 + 中奖记录
async function fetchRecords(actId) {
  const out = { actId, name: ACTS[actId].name, ok: false, error: "", registrations: [], rewards: [] };
  let reg;
  try {
    reg = await api("/api/1.0/web/26.0/lucky_fate/get_my_registrations", { params: { act_id: actId, limit: "20" } });
  } catch (e) {
    if (e.code === 99 || /登录/.test(e.message || "")) out.error = "未登录或登录已失效";
    else out.error = "读取报名记录失败：" + (e.message || "");
    return out;
  }
  out.registrations = (reg.list || []).map((r) => ({
    periodId: r.period_id,
    periodIndex: r.period_index,
    joinedAt: r.joined_at,
    joinedText: fmt(r.joined_at),
    drawAt: r.draw_at,
    drawText: fmt(r.draw_at),
    status: r.status,
    won: !!r.won,
    rank: r.draw_rank ?? null,
    label: regLabel(r)
  }));

  try {
    const rew = await api("/api/1.0/web/26.0/lucky_fate/get_my_rewards", { params: { act_id: actId, limit: "20" } });
    out.rewards = (rew.list || []).map((r) => ({
      periodId: r.period_id,
      rank: r.rank ?? null,
      prizeText: prizeText(r.prize || r.awarded_prize),
      deliveryStatus: r.delivery_status,
      deliveryLabel: DELIVERY_LABEL[r.delivery_status] || "未知",
      deliveryText: fmt(r.delivery_time)
    }));
  } catch (_e) {
    // 中奖记录拉取失败不影响报名记录展示
  }
  out.ok = true;
  return out;
}

// 按账号写入登录态后取两场记录
async function recordsForAccount(accountId) {
  const acc = (await getAccounts()).find((a) => a.id === accountId);
  if (!acc) return { ok: false, error: "账号不存在" };
  const applied = await applyCookie(acc.cookie);
  if (!applied.ok) return { ok: false, error: "写入登录态失败：" + (applied.error || "Cookie 无效") };
  const [d1, d2] = await Promise.all([fetchRecords(1), fetchRecords(2)]);
  return { ok: true, acts: [d1, d2] };
}

// 当前登录账号的资料（昵称 / 头像 / VIP）
async function fetchUserInfo() {
  const resp = await fetch("https://my.115.com/?ct=ajax&ac=nav", {
    credentials: "include",
    headers: { Accept: "application/json, text/plain, */*" }
  });
  let payload;
  try {
    payload = await resp.json();
  } catch {
    throw { code: -1, message: "用户信息响应不是合法 JSON" };
  }
  const d = payload.data && typeof payload.data === "object" && !Array.isArray(payload.data) ? payload.data : {};
  const u = d.user && typeof d.user === "object" && !Array.isArray(d.user) ? d.user : {};
  const pick = (...keys) => keys.map((k) => d[k] ?? u[k]).find((v) => v !== undefined && v !== null && v !== "");
  const num = (...keys) => {
    const v = pick(...keys);
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  const vip = Number(pick("vip", "is_vip", "vip_status") ?? 0) || 0;
  const expire = num("expire", "vip_expire", "vip_expire_time", "expire_time");
  const forever = Number(pick("forever", "is_forever", "vip_forever") ?? 0) || 0;
  // 档位编码：rank 为等级码，mark1/mark3 为权限位掩码，mark1 全量位（长期号）与年费号不同
  const rank = num("rank", "vip_rank");
  const mark1 = num("mark1", "mark");
  // 其他可能承载会员类型 / 等级的字段，一并取回用于诊断与兜底
  const typeRaw = pick("vip_type", "type", "level", "vip_level", "mark", "mark1", "rank", "vip_icon", "icon");
  // 注意：forever_name 是长期会员的实名/昵称，不是 VIP 名称文案，不能放进 VIP 文案来源
  const rawName = pick("vip_name", "level_name", "vip_label", "level_text", "vip_type_text");
  // 原始会员字段快照（仅本地展示，便于核对等级判定来源）；data 顶层与 data.user 两层都扫
  const vipRaw = {};
  for (const src of [d, u]) {
    for (const k of Object.keys(src)) {
      if (/vip|level|mark|rank|expire|forever|global|icon|type/i.test(k)) vipRaw[k] = src[k];
    }
  }

  return {
    // 昵称：user_name 为备注/昵称，forever_name 为长期会员实名，二者都作为昵称展示
    userName: pick("user_name", "nickname", "name", "user_nickname", "forever_name") || "",
    face: pick("face", "avatar", "head_img", "icon", "face_url", "avatar_url", "pic") || "",
    vip,
    expire,
    forever,
    rank,
    mark1,
    vipType: typeRaw,
    vipRaw,
    vipText: resolveVipText({ vip, expire, forever, rank, mark1, typeRaw, raw: rawName })
  };
}

// 按结构化字段派生可读 VIP 等级；接口自带文案优先。
// 数据源仅 nav：长期会员的硬标记是 forever=1；rank 为等级编码（长期号 21，年费号 1），
// 非长期会员按 expire 剩余时长区分年费 / 月费；global（全站通用）不等于长期，年费号也为 1。
function resolveVipText({ vip, expire, forever, rank, mark1, typeRaw, raw }) {
  if (!vip) return "";
  if (raw && typeof raw === "string" && raw.trim()) return raw.trim();
  const DAY = 24 * 3600;
  const now = Math.floor(Date.now() / 1000);
  const remain = expire > 0 ? Math.max(0, expire - now) : 0;
  // 长期会员：forever=1 为硬标记；rank>=20 或 mark1 全量位（2^20-1）作为长期兜底
  const typeStr = String(typeRaw ?? "");
  const foreverLike = /(forever|permanent|永久|长期)/i.test(typeStr);
  const longByRank = Number(rank) >= 20;
  const longByMask = Number(mark1) >= 1048575;
  if (forever || foreverLike || longByRank || longByMask) return "长期VIP";
  if (expire > 0 && remain >= 365 * DAY) return "年费VIP";
  if (expire > 0 && remain > 0) return "月费VIP";
  return "VIP";
}

// 按账号写入登录态后取资料
async function infoForAccount(accountId) {
  const acc = (await getAccounts()).find((a) => a.id === accountId);
  if (!acc) return { ok: false, error: "账号不存在" };
  const applied = await applyCookie(acc.cookie);
  if (!applied.ok) return { ok: false, error: "写入登录态失败：" + (applied.error || "Cookie 无效") };
  try {
    const info = await fetchUserInfo();
    if (!info.userName && !info.face && !info.vip) return { ok: false, error: "未取到账号资料（可能未登录或登录已失效）" };
    return { ok: true, ...info };
  } catch (e) {
    return { ok: false, error: e.message || "读取账号资料失败" };
  }
}

// 按账号写入登录态后打开活动页
async function openForAccount(accountId, actId) {  const acc = (await getAccounts()).find((a) => a.id === accountId);
  if (!acc) return { ok: false, error: "账号不存在" };
  const applied = await applyCookie(acc.cookie);
  if (!applied.ok) return { ok: false, error: "写入登录态失败：" + (applied.error || "Cookie 无效") };
  const base = ACTS[actId].url;
  const url = base + (base.includes("?") ? "&" : "?") + "ra_scroll=1";
  await chrome.tabs.create({ url });
  return { ok: true };
}

// 可选代提交：verify 为人工滑块通过后取得的参数
async function submitJoin(actId, verify) {
  let current;
  try {
    current = await api("/api/1.0/web/26.0/lucky_fate/current", { params: { act_id: actId } });
  } catch (e) {
    return { ok: false, error: "查询期次失败：" + (e.message || "") };
  }
  const period = current.current || {};
  if (!period.id) return { ok: false, error: "当前无可报名期次" };

  try {
    const data = await api("/api/1.0/web/26.0/lucky_fate/lucky_day", {
      method: "POST",
      actId,
      form: { period_id: String(period.id), verify: verify || "", captcha_channel: "acc1" }
    });
    if (data.already_joined) return { ok: true, alreadyJoined: true, message: "本期已报名" };
    return { ok: true, message: `报名成功（第 ${period.index} 期，期次ID ${period.id}）` };
  } catch (e) {
    let msg = e.message || "报名失败";
    if (e.code === 40227008) msg = "人机验证未通过（verify 缺失或已过期），请重新过滑块";
    else if (e.code === 40227006) msg = "活动期数不可用（资格未达标或已截止）";
    else if (e.code === 99 || /登录/.test(msg)) msg = "未登录或登录已失效";
    return { ok: false, error: msg };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg.type) {
      case "ACCOUNTS_LIST": {
        const list = await getAccounts();
        sendResponse(list.map(publicView));
        break;
      }
      case "ACCOUNT_ADD": {
        const accounts = await getAccounts();
        const cookie = (msg.cookie || "").trim();
        if (!cookie) { sendResponse({ ok: false, error: "Cookie 不能为空" }); break; }
        const uid = parseUid(cookie);
        const acc = {
          id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2, 8),
          remark: (msg.remark || "").trim(),
          cookie,
          addedAt: Date.now()
        };
        const idx = uid ? accounts.findIndex((a) => parseUid(a.cookie) === uid) : -1;
        if (idx >= 0) {
          acc.id = accounts[idx].id;
          acc.addedAt = accounts[idx].addedAt;
          accounts[idx] = acc;
        } else {
          accounts.push(acc);
        }
        await setAccounts(accounts);
        sendResponse({ ok: true, account: publicView(acc) });
        break;
      }
      case "ACCOUNT_DELETE": {
        const accounts = (await getAccounts()).filter((a) => a.id !== msg.id);
        await setAccounts(accounts);
        sendResponse({ ok: true });
        break;
      }
      case "STATUS_FOR":
        sendResponse(await statusForAccount(msg.accountId, msg.actId));
        break;
      case "RECORDS_FOR":
        sendResponse(await recordsForAccount(msg.accountId));
        break;
      case "INFO_FOR":
        sendResponse(await infoForAccount(msg.accountId));
        break;
      case "OPEN_FOR":
        sendResponse(await openForAccount(msg.accountId, msg.actId));
        break;
      case "JOIN_FOR": {
        const acc = (await getAccounts()).find((a) => a.id === msg.accountId);
        if (!acc) { sendResponse({ ok: false, error: "账号不存在" }); break; }
        const applied = await applyCookie(acc.cookie);
        if (!applied.ok) { sendResponse({ ok: false, error: "写入登录态失败：" + (applied.error || "Cookie 无效") }); break; }
        sendResponse(await submitJoin(msg.actId, msg.verify || ""));
        break;
      }
      case "STATUS":
        sendResponse(await fetchStatus(msg.actId));
        break;
      case "JOIN":
        sendResponse(await submitJoin(msg.actId, msg.verify || ""));
        break;
      default:
        sendResponse({ ok: false, error: "未知消息类型" });
    }
  })();
  return true;
});

// 点工具栏图标：打开独立管理面板
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL("panel.html") });
});
