/* 沐霖投资工作台 · 前端只渲染，不算信号、不算仓位 */
const $ = s => document.querySelector(s);
const STORE = "workbench.data.v1";
const state = {
  tab: "today", code: null, tf: "W",
  show: { main: true, sub1: true, sub2: true }, filter: "sig", sort: "act",
};
let DATA = null, OFFLINE = false, CACHE_TS = null, FATAL = "";
let CAL = null;   // 服务端写的交易日历：{date, trading, indexLast}
const LIVE = {
  updating: false, progress: { done: 0, total: 0, fail: 0 }, error: "",
  at: null, atMs: 0, nextMs: 0, source: "", kind: "", okN: 0, totalN: 0, phaseUsed: "",
  durMs: 0, fails: 0, forceFull: false,
};
const LIVE_KEY = "workbench.live.v1";
const LIVE_API = [
  ["腾讯实时快照", "https://qt.gtimg.cn/q=sh510300,sz159915",
    "一次请求带全部标的（GBK 文本）", "access-control-allow-origin: *", true],
  ["腾讯日线（周/月线前复权）", "https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param=sh510300,week,,,400,qfq",
    "打开页面时用它取周线/月线历史", "access-control-allow-origin: *", true],
  ["新浪备用（快照）", "https://hq.sinajs.cn/list=sh510300",
    "仅当腾讯失败时尝试；实测无 ACAO，浏览器直连会被拦", "无 access-control-allow-origin", false],
];

/* ---------- 工具 ---------- */
const esc = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const num = (v, d = 2) => (v == null || isNaN(v)) ? "—" : Number(v).toFixed(d);
const mmdd = s => {
  const str = String(s || "");
  const y = str.slice(0, 4), md = str.slice(5, 10);
  if (!y) return "";
  return y === String(new Date().getFullYear()) ? md : y.slice(2) + "-" + md;
};
const weekday = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
/* 日期一律按北京时间解析：纯日期补 00:00+08:00，避免被当 UTC 少算一天 */
const parseTime = s => {
  const str = String(s || "");
  const iso = str.length === 10 ? str + "T00:00:00+08:00" : str;
  const t = Date.parse(iso);
  return isNaN(t) ? null : t;
};
function bjDate() {
  const s = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
  return s.replace(/\//g, "-");
}
function bjWeekday() {
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", weekday: "long" })
    .format(new Date());
}
/* 北京时间 HH:MM:SS（不依赖系统时区） */
function bjHMS(ms) {
  const d = new Date((ms == null ? Date.now() : ms) + 8 * 3600e3);
  return d.toISOString().slice(11, 19);
}
/* 交易时段只决定“多久拉一次”，不参与任何信号口径 */
function marketPhase() {
  if (CAL && CAL.date === bjDate() && CAL.trading === false) return "holiday";
  const t = new Date(Date.now() + 8 * 3600e3);
  const dow = t.getUTCDay(), mins = t.getUTCHours() * 60 + t.getUTCMinutes();
  if (dow === 0 || dow === 6) return "holiday";
  if ((mins >= 555 && mins < 695) || (mins >= 775 && mins < 910)) return "open";
  return "closed";
}
const liveEvery = () => marketPhase() === "open" ? 60 : 300;
const phaseText = () => marketPhase() === "open" ? "盘中" :
  marketPhase() === "holiday" ? "休市" : "收盘后";

function agoText(s) {
  const t = parseTime(s);
  if (!t) return "时间未知";
  let m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "刚刚";
  if (m < 60) return m + " 分钟前";
  const h = Math.round(m / 60);
  if (h < 36) return h + " 小时前";
  return Math.round(h / 24) + " 天前";
}
function ageHours(s) {
  const t = parseTime(s);
  return t ? (Date.now() - t) / 3600000 : null;
}
function bandText(band) {
  if (!band) return "维持";
  if (band[0] === 0 && band[1] === 0) return "0%";
  return band[0] + "–" + band[1] + "%";
}
const activeSignal = it => (it && it.signal && !it.signal.expired) ? it.signal : null;
const INLINE = typeof window !== "undefined" && !!window.__WB_DATA__;

/* ---------- 术语：原始指标名 → 看得懂的说法（原名保留在括号 / 展开里） ---------- */
const PLAIN = {
  "定买": "买入", "买2": "强买入", "定卖": "卖出", "卖2": "强卖出",
  "买": "买入", "倍买": "强买入", "卖": "卖出", "倍卖": "强卖出",
  "购": "结构转多", "多": "结构转多", "空": "结构转空", "卖出": "结构转空",
};
const SET_NAME = { main: "主图 · 结构", sub1: "副图一 · 档位", sub2: "副图二 · 扳机" };
const plainWord = w => PLAIN[w] || w || "";
/* 把引擎句子里的原始指标名换成人话（只换多字词，避免误伤“买入/卖点”） */
const HUMAN = [["倍买", "强买入"], ["倍卖", "强卖出"], ["买2", "强买入"], ["卖2", "强卖出"],
  ["定买", "买入"], ["定卖", "卖出"], ["购", "结构转多"], ["空", "结构转空"]];
const humanize = s => HUMAN.reduce((t, [a, b]) => t.split(a).join(b), String(s == null ? "" : s));

/* 强度分档：同一根周线上“几套指标同时成立”——1 浅 / 2 中 / 3 深（全页唯一一套口径） */
const TIER_TXT = { 1: "1 项", 2: "2 项", 3: "三合 1" };
function marksAtBar(it, i, side) {
  const out = [];
  ["main", "sub1", "sub2"].forEach(set => ((it.marks || {})[set] || []).forEach(m => {
    if (m.i === i && m.side === side) out.push(Object.assign({ set }, m));
  }));
  return out;
}
function setsAtTime(it, barTime, side) {
  const out = [];
  if (!barTime) return out;
  ["main", "sub1", "sub2"].forEach(set => ((it.marks || {})[set] || []).forEach(m => {
    if (m.barTime === barTime && m.side === side) out.push(Object.assign({ set }, m));
  }));
  return out;
}
function tierCount(it, sig) {
  const n = sig ? setsAtTime(it, sig.barTime, sig.side).length : 0;
  return Math.max(1, Math.min(3, n));
}
function tierChip(n, side) {
  const k = (side === "sell" ? "g" : "b") + (n || 1);
  return `<span class="lv ${k}">${TIER_TXT[n] || TIER_TXT[1]}</span>`;
}

/* ---------- 取数（成功才更新缓存；失败显示上一版） ---------- */
function mergeLiveCache() {
  try {
    const c = JSON.parse(localStorage.getItem(LIVE_KEY) || "null");
    if (c && c.data && c.data.items && c.data.meta) {
      const a = Date.parse(c.data.meta.generated_at) || 0;
      const b = Date.parse(DATA.meta.generated_at) || 0;
      if (a > b) {
        DATA = c.data;
        LIVE.at = bjHMS(a);
        LIVE.atMs = a;
        LIVE.source = "上次会话抓取";
        const sm = (c.data.meta.snapshot || {}).ok, fm = (c.data.meta.fetch || {}).ok;
        LIVE.okN = sm != null ? sm : (fm || 0);
        LIVE.totalN = Object.keys(c.data.items).length;
      }
    }
  } catch (e) { /* 读不到就用内联快照 */ }
}

async function loadData() {
  if (INLINE) {
    DATA = window.__WB_DATA__;
    OFFLINE = false;
    mergeLiveCache();
    return;
  }
  try {
    const res = await fetch("data.json?ts=" + Date.now(), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const d = await res.json();
    if (!d || !d.items) throw new Error("数据格式不对");
    DATA = d; OFFLINE = false;
    fetch("calendar.json?ts=" + Date.now(), { cache: "no-store" })
      .then(r => r.ok ? r.json() : null).then(c => { CAL = c; renderStatus(); modeBar(); })
      .catch(() => {});
    try {
      localStorage.setItem(STORE, JSON.stringify({ ts: Date.now(), data: d }));
    } catch (e) { /* 缓存写不进去不影响看 */ }
    mergeLiveCache();
    return;
  } catch (e) {
    let cached = null;
    try { cached = JSON.parse(localStorage.getItem(STORE) || "null"); } catch (e2) { cached = null; }
    if (cached && cached.data && cached.data.items) {
      DATA = cached.data; OFFLINE = true; CACHE_TS = cached.ts;
      mergeLiveCache();
    } else {
      FATAL = "取数失败，且本地没有上一版缓存：" + e.message;
    }
  }
}

/* ---------- 头部 ---------- */
function freshnessChips() {
  const m = DATA.meta, bars = m.bars || {};
  const warnH = (m.config.freshness || {}).warn_hours || 96;
  const errH = (m.config.freshness || {}).error_hours || 336;
  const chips = [];
  if (window.WB_LIVE) {
    chips.push(`<span class="f ${LIVE.error ? "stale" : "live"}"><i></i>实时自动拉取 · 每 ${liveEvery()} 秒</span>`);
  }
  if (LIVE.error) {
    chips.push(`<span class="f stale"><i></i>拉取失败 · 显示 ${esc(LIVE.at || "内联")} 的数据</span>`);
  }
  if (INLINE) {
    chips.push(`<span class="f"><i></i>本地单文件 · ${LIVE.at ? "已拉取" : "数据已内联"}</span>`);
  }
  if (m.status !== "ok") {
    const n = ((m.fetch || {}).staleCodes || []).length + ((m.fetch || {}).failed || []).length;
    chips.push(`<span class="f stale"><i></i>取数异常 ${n} 只 · 已标红</span>`);
  }
  const push = (label, iso, opts = {}) => {
    const h = ageHours(iso);
    let cls = "";
    if (h != null) {
      if (h > (opts.err || errH)) cls = "stale";
      else if (h > (opts.warn || warnH)) cls = "warn";
    }
    const when = iso
      ? (opts.time ? String(iso).slice(11, 16) : String(iso).slice(5, 10))
      : "无";
    chips.push(`<span class="f ${cls}"><i></i>${esc(label)} ${when} · ${agoText(iso)}</span>`);
  };
  push("行情", bars.weeklyLast);
  push("周线确认", (bars.weeklyConfirmed || "") + "T15:00:00+08:00", { warn: 24 * 9, err: 24 * 21 });
  push("月线确认", (bars.monthlyConfirmed || "") + "T15:00:00+08:00", { warn: 24 * 40, err: 24 * 70 });
  push("生成", m.generated_at, { warn: warnH, err: errH, time: true });
  $("#fresh").innerHTML = chips.join("");
}

const isHoliday = () => !!(CAL && CAL.trading === false && CAL.date === bjDate());
function modeBar() {
  const el = $("#modebar");
  if (!el || !DATA) return;
  const m = DATA.meta || {};
  if (isHoliday()) {
    el.hidden = false;
    el.classList.remove("on");
    el.classList.add("holiday");
    el.innerHTML = `<b>今日休市</b> · 显示上一交易日（${esc(String(((m.bars || {}).weeklyLast) || "").slice(5, 10))}）的收盘数据，` +
      `信号按已收盘口径，不产生盘中变化`;
    return;
  }
  el.classList.remove("holiday");
  if (m.mode !== "intraday") { el.hidden = true; el.classList.remove("on"); return; }
  const t = String(((m.bars || {}).weeklyLast) || "").slice(5, 16).replace("T", " ");
  el.hidden = false;
  el.classList.add("on");
  el.innerHTML = `<b>盘中预览</b> · 本周 K 线还没收盘（${esc(t)}）· 信号可能变` +
    `，收盘后（周五 15:30）的确认版会自动覆盖`;
}

function headerMeta() {
  const m = DATA.meta;
  $("#todayText").textContent = `${bjDate()} ${bjWeekday()}`;
  const weeklyPartial = (DATA.items[state.code] || {}).weekly &&
    DATA.items[state.code].weekly.partial;
  $("#phaseText").textContent = weeklyPartial ? "周线未收盘 · 只预览" : "周线收盘确认";
  $("#pageTitle").textContent =
    state.tab === "today" ? "今日决策" : state.tab === "list" ? "信号清单" : "买卖台账";
}

function renderStatus() {
  const el = $("#statusline");
  if (!el || !DATA) return;
  const m = DATA.meta, f = (m.config || {}).freshness || {};
  const warn = f.warn_hours || 96, err = f.error_hours || 336;
  const h = ageHours((m.bars || {}).weeklyLast);
  let level = "ok";
  if (h != null && h > warn) level = "warn";
  if ((h != null && h > err) || m.status !== "ok" || LIVE.error) level = "err";

  const every = liveEvery();
  const src = LIVE.source || (INLINE ? "内联快照" : "静态快照");
  const btn = window.WB_LIVE
    ? `<button class="livebtn" id="liveBtn" ${LIVE.updating ? "disabled" : ""}>${LIVE.updating ? "拉取中" : "立即拉取"}</button>`
    : "";
  let line2;
  if (LIVE.updating) {
    line2 = `正在拉取${LIVE.kind || "行情"} ${LIVE.progress.done}/${LIVE.progress.total} · 失败 ${LIVE.progress.fail} 只`;
  } else if (!window.WB_LIVE) {
    line2 = "行情脚本没加载成功 · 本次不自动拉取，刷新或联网后重试";
  } else if (LIVE.error) {
    line2 = `拉取失败：${LIVE.error} · ${LIVE.at
      ? `保留 ${LIVE.at} 的上一份（${src}）`
      : `还没有成功过，显示${INLINE ? "内联快照" : "服务器快照"}`} · 数据未改`;
  } else if (LIVE.at) {
    line2 = `最近一次 ${LIVE.at}（${src}）· 成功 ${LIVE.okN}/${LIVE.totalN} 只${LIVE.durMs ? ` · 用时 ${(LIVE.durMs / 1000).toFixed(1)}s` : ""}`;
  } else {
    line2 = `尚未拉取 · 显示 ${src} · 每 ${every} 秒自动拉取`;
  }
  if (m.status !== "ok" && !LIVE.updating) {
    const n = ((m.fetch || {}).staleCodes || []).length;
    if (n) line2 += ` · 另有 ${n} 只沿用缓存`;
  }
  el.className = "statusline " + level;
  el.innerHTML = `
    <div class="sl1"><span class="dot"></span>
      <b>${window.WB_LIVE ? `实时自动拉取 · 每 ${every} 秒（${phaseText()}）` : "自动拉取未启用"}</b>
      <span class="rt" id="liveNext">—</span>
      ${btn}</div>
    <div class="sl2"><span>${esc(line2)}</span></div>`;
  updateCountdown();
}

let LIVE_TIMER = null;
function updateCountdown() {
  const el = document.getElementById("liveNext");
  if (!el) return;
  if (LIVE.updating) {
    el.textContent = `拉取中 ${LIVE.progress.done}/${LIVE.progress.total}`;
    return;
  }
  if (!LIVE.nextMs) {
    el.textContent = navigator.onLine === false ? "离线 · 等联网" : "已暂停";
    return;
  }
  const left = Math.max(0, Math.round((LIVE.nextMs - Date.now()) / 1000));
  el.textContent = `下次 ${bjHMS(LIVE.nextMs)} · ${left} 秒后`;
}
function scheduleLive(delay) {
  clearTimeout(LIVE_TIMER);
  const ms = delay == null ? liveEvery() * 1000 : delay;
  LIVE.phaseUsed = marketPhase();
  LIVE.nextMs = Date.now() + ms;
  LIVE_TIMER = setTimeout(liveTick, ms);
  updateCountdown();
}
/* 交易时段切换（如 09:15 开盘、15:10 收盘）时立刻改用新的频率，不等旧周期走完 */
function maybeReschedule() {
  if (LIVE.updating) return;
  const ph = marketPhase();
  if (ph === LIVE.phaseUsed) return;
  LIVE.phaseUsed = ph;
  const left = LIVE.nextMs ? LIVE.nextMs - Date.now() : 0;
  if (!LIVE.nextMs || left > liveEvery() * 1000) { scheduleLive(); return; }
  renderStatus();
}
async function liveTick() {
  if (!DATA || !window.WB_LIVE) return;
  if (document.hidden) { LIVE.nextMs = 0; renderStatus(); return; }
  await pullLive();
  scheduleLive();
}
/* 只重画跟行情有关的块：台账表单不重建，输入不丢 */
function renderLiveParts() {
  freshnessChips(); renderStatus(); modeBar(); headerMeta(); renderPicker();
  if (state.tab === "today") renderToday();
  if (state.tab === "list") { renderFilters(); renderList(); }
}

/* 拉一次：需要日线就走全量，否则只拉快照把最新价并进最后一根周线。
 * 失败不动 DATA，只在状态条标红并写明仍在显示哪一份。 */
async function pullLive() {
  if (!window.WB_LIVE || LIVE.updating || !DATA) return;
  if (navigator.onLine === false) {
    LIVE.error = "浏览器报告离线（navigator.onLine=false）";
    LIVE.nextMs = 0;
    freshnessChips();
    renderStatus();
    return;
  }
  LIVE.updating = true;
  LIVE.error = "";
  LIVE.kind = "";
  LIVE.progress = { done: 0, total: DATA.order.length, fail: 0 };
  renderStatus();
  await new Promise(r => setTimeout(r, 20));      // 先把“拉取中”画出来
  const t0 = performance.now();
  const need = LIVE.forceFull ? "上次快照失败" : window.WB_LIVE.needFull(120 * 60000);
  const prog = (d, t, f) => { LIVE.progress = { done: d, total: t, fail: f }; renderStatus(); };
  try {
    let nd, kind;
    if (need) {
      LIVE.kind = "日线（周/月线）";
      nd = await window.WB_LIVE.refresh(DATA, { onProgress: prog });
      kind = "kline";
    } else {
      LIVE.kind = "快照";
      nd = await window.WB_LIVE.refreshSnapshot(DATA, { onProgress: prog });
      kind = "snapshot";
    }
    if (!nd || !nd.meta || !nd.items) throw new Error("返回数据不完整");
    if (kind === "kline" && (nd.meta.fetch.ok || 0) < 5)
      throw new Error("可用标的只有 " + (nd.meta.fetch.ok || 0) + " 只");
    const keep = state.code;
    DATA = nd;
    LIVE.kind = kind;
    LIVE.source = kind === "snapshot" ? (nd.meta.snapshotSource || "腾讯快照") : "腾讯日线";
    LIVE.at = bjHMS();
    LIVE.atMs = Date.now();
    LIVE.okN = kind === "snapshot"
      ? ((nd.meta.snapshot || {}).ok || 0) : (nd.meta.fetch.ok || 0);
    LIVE.totalN = DATA.order.length;
    LIVE.durMs = performance.now() - t0;
    LIVE.fails = 0;
    LIVE.forceFull = false;
    if (!DATA.items[keep]) state.code = defaultCode();
    LIVE.updating = false;
    if (kind === "kline") {
      try {
        localStorage.setItem(LIVE_KEY, JSON.stringify({ ts: Date.now(), data: nd }));
        localStorage.setItem("workbench.live.ts", String(Date.now()));
      } catch (e) { /* 存不下不影响本次使用 */ }
      render();
    } else {
      renderLiveParts();                          // 快照轮不写 localStorage：60 秒一次太大
    }
  } catch (e) {
    LIVE.updating = false;
    LIVE.error = (e && e.message) || "网络不可用";
    LIVE.fails++;
    if (LIVE.fails >= 2) LIVE.forceFull = true;   // 快照连续失败就退回日线全量
    freshnessChips();
    renderStatus();
  }
}

/* 打开页面立即拉一次，之后按盘中的 60 秒 / 收盘后的 300 秒自动拉 */
function startLive() {
  if (!window.WB_LIVE) return;
  if (new URLSearchParams(location.search).get("live") === "0") return;
  scheduleLive(150);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      clearTimeout(LIVE_TIMER);
      LIVE.nextMs = 0;
      renderStatus();
    } else if (!LIVE.updating) {
      scheduleLive(200);
    }
  });
  setInterval(() => { maybeReschedule(); updateCountdown(); }, 1000);
}


/* ---------- 标的切换 ---------- */
function renderPicker() {
  const cur = state.code;
  $("#picker").innerHTML = DATA.order.map(code => {
    const it = DATA.items[code];
    const tone = it.decision ? it.decision.tone : "hold";
    const dot = tone === "buy" || tone === "sell"
      ? `<span class="dot ${tone === "sell" ? "s" : ""}"></span>` : "";
    return `<button class="pick ${code === cur ? "on" : ""}" data-code="${code}">
      ${dot}${code}<small>${esc(it.name)}</small></button>`;
  }).join("");
}

/* ---------- 今日 ---------- */
/* 盘中：实时判断 vs 上次收盘确认，不一致时高亮 */
function dualBlock(it, d, band) {
  const ld = liveDec(it);
  if (!ld) return "";
  const lband = bandText(ld.band), cband = bandText(d.band);
  const same = ld.action === d.action && lband === cband;
  const rd = remainDays();
  const w = rd >= 3 ? "strong" : rd === 2 ? "mid" : "weak";
  return `<div class="dual${same ? "" : " diff"}">
    <div class="drow"><b>实时判断（未收盘）</b><span class="v">${esc(ld.action)} · ${lband}</span></div>
    <div class="drow"><b>上周收盘确认</b><span class="v">${esc(d.action)} · ${cband}</span></div>
    <div class="dnote ${same ? w : "diff"}">${same
      ? `两者一致 · 本周还剩 ${rd} 个交易日，K 线仍在变`
      : `不一致：清单按实时口径排序，执行以收盘确认为准 · 还剩 ${rd} 个交易日`}</div>
    <div class="dnote tiny">实时口径未经回测验证，只用于提前看排序。</div>
  </div>`;
}

function renderToday() {
  const it = DATA.items[state.code];
  if (!it) { $("#todayWrap").innerHTML = `<div class="empty">没有这个标的</div>`; return; }
  if (it.status !== "ok") {
    $("#todayWrap").innerHTML = heroHead(it) + `
      <div class="alert">${esc(it.reason || "数据不足，不出信号")}</div>
      ${freshDetails(it)}`;
    return;
  }
  const d = it.decision, g = it.gate, s = it.signal;
  const act = activeSignal(it);
  const band = d.band;
  const bandCls = band && band[1] - band[0] >= 4 ? "rng" : "";
  const bandLabel = band ? "建议仓位 · 单只" : "无需调仓 · 维持";
  const sigLine = act
    ? `周线${plainWord(act.word)}（${esc(act.word)}）· ${mmdd(act.barTime)} 收盘确认 · 强度 ${num(act.strength, 0)}`
    : (s ? `周线上次${plainWord(s.word)}（${esc(s.word)}）· ${mmdd(s.barTime)} · 已过 ${s.ageBars} 根（过期）`
         : "周线：近 4 根没有收盘确认的买点/卖点");

  $("#todayWrap").innerHTML = `
  <div class="hero">
    <div class="hero-top">
      <span class="pill ${d.tone}">${esc(d.action)}</span>
      ${act ? tierChip(tierCount(it, act), act.side) : ""}
    </div>
    <div class="hero-sig">${sigLine}</div>
    ${dualBlock(it, d, band)}
    <div class="hero-mid">
      <div>
        <div class="big ${bandCls}">${esc(bandText(band))}${band ? "<em>仓</em>" : ""}</div>
        <div class="lbl">${bandLabel}</div>
      </div>
      <div class="hero-alt">
        <b>${esc(g.dir)}</b>月线闸门 · MA${g.maN || 12} ${num(g.ma12, 3)}
        ${g.slopePct == null ? "" : `<br>近 ${g.slopeBars || 3} 个月 ${g.slopePct > 0 ? "+" : ""}${num(g.slopePct, 1)}%`}
      </div>
    </div>
    <div class="hero-note">
      <b>${it.code} ${esc(it.name)}</b> · ${esc(humanize(d.reason))}
      ${it.structure ? `<br>结构 · 主图${esc(plainWord(it.structure.word))} · 滞后 ${it.structure.lagWeeks} 周 · 不进执行清单` : ""}
      <br>数据 · 行情 ${String((DATA.meta.bars || {}).weeklyLast || "").slice(5, 16).replace("T", " ")}
      （${agoText((DATA.meta.bars || {}).weeklyLast)}）· 周线确认 ${esc((DATA.meta.bars || {}).weeklyConfirmed || "—")}
      ${it.live ? `<br>快照价 <b>${num(it.live.price, 3)}</b> · ${esc(String(it.live.date || "").slice(5))} ${esc(it.live.clock || "")}
        ${esc(it.live.source)}${it.live.changePct == null ? "" : ` · ${it.live.changePct > 0 ? "+" : ""}${num(it.live.changePct, 2)}%`}
        （只并入最后一根周线，不改历史）` : ""}
      ${it.dataStale ? ' · <span class="gk">本只沿用缓存</span>' : ""}
    </div>
  </div>
  ${alertBlock(it)}
  <div class="gatebar ${g.veto ? "veto" : (g.status === "insufficient" ? "veto" : "ok")}">
    月线闸门 <b>${esc(g.dir)}</b> · MA${g.maN || 12} ${num(g.ma12, 3)}
    ${g.slopePct == null ? "" : ` · 近 ${g.slopeBars || 3} 个月 ${g.slopePct > 0 ? "+" : ""}${num(g.slopePct, 1)}%`}
    · 阈值 ±${num((DATA.meta.config.gate || {}).slope_eps, 1)}%
    → ${g.veto ? "否决周线买点" : "放行"}
  </div>
  ${sampleNote(it)}
  ${keyNumbers(it)}
  ${basisBlock(it)}
  ${riskBlock(it)}
  ${actionBlock(it)}
  <div class="sec">
    <div class="sec-h"><h2>${state.tf === "W" ? "周线图" : "月线图"}</h2><span>${state.tf === "W"
      ? (it.metrics ? (it.metrics.partialIgnored ? "最后一根未收盘 · 只画不算" : "收盘确认") : "")
      : "只做方向闸门 · 不出买卖点"}</span></div>
    <div class="chart-card">
      <div class="chart-h">
        <div class="seg" id="tfseg">
          <button data-tf="W" class="${state.tf === "W" ? "on" : ""}">周线</button>
          <button data-tf="M" class="${state.tf === "M" ? "on" : ""}">月线</button>
        </div>
        ${state.tf === "W" ? `<div class="legend" id="legend">
          <span class="lg ${state.show.main ? "" : "off"}" data-set="main"><i class="sq"></i>主图</span>
          <span class="lg ${state.show.sub1 ? "" : "off"}" data-set="sub1"><i class="ci"></i>副图一</span>
          <span class="lg ${state.show.sub2 ? "" : "off"}" data-set="sub2"><i class="tr"></i>副图二</span>
        </div>` : ""}
      </div>
      ${state.tf === "W" ? `<div class="legend tlegend">
        <span class="lg2">强度：<i class="sw b1"></i>1 项 → <i class="sw b2"></i>2 项 → <i class="sw b3"></i>三合 1（最强）</span>
        <span class="lg2"><i class="gl"></i>光晕 = 三套同根全中</span>
      </div>` : ""}
      <svg class="chart" id="chart" role="img" aria-label="K 线图" shape-rendering="geometricPrecision"></svg>
      <div class="cd" id="chartDetail" hidden></div>
      <div class="chart-foot">
        <span>${state.tf === "W"
          ? "实心=买 空心=卖 · 方块主图 / 圆点副图一 / 三角副图二 · 同根成立越多颜色越深 · 点标记看是哪几套"
          : "月线 MA12 只做方向闸门，不产生买卖点"}</span>
        <span id="chartRange"></span>
      </div>
    </div>
  </div>
  ${lanes(it)}
  ${marketCard()}
  ${freshDetails(it)}
  ${apiCard()}
  ${sitesCard()}`;

  drawChart();
  bindTodayEvents();
}

function heroHead(it) {
  return `<div class="hero">
    <div class="hero-top"><span class="pill hold">数据不足</span>
      <span class="t">${esc(it.code)} ${esc(it.name)}</span></div>
    <div class="hero-mid"><div>
      <div class="big">—</div><div class="lbl">不出信号</div></div>
      <div class="hero-alt"><b>—</b>月线闸门</div>
    </div>
  </div>`;
}

function alertBlock(it) {
  const m = DATA.meta;
  const bits = [];
  if (it.dataStale) bits.push(`本标的取数失败：${esc(it.fetchNote || "沿用上一版缓存")}`);
  if (m.status !== "ok") {
    const failed = (m.fetch.failed || []).map(f => f.code);
    if (failed.length) bits.push(`${failed.length} 只无数据：${failed.slice(0, 6).join("、")}`);
  }
  if (!bits.length) return "";
  return `<div class="alert">${bits.join("；")}。已标红，不进执行清单。</div>`;
}

/* ---------- 样本不足：照常出信号，但要说清哪儿在打折 ---------- */
function sampleNote(it) {
  const sp = it.sample;
  if (!sp || !sp.short) return "";
  const bits = [
    `主图轨线只有最近 ${sp.railBars} 根可用`,
    `POS250 用上市以来 ${sp.posWindow} 根分位`,
    sp.slopeBars ? `月线 ${sp.monthlyBars} 根（MA${sp.monthlyMa}，斜率按 ${sp.slopeBars} 个月）`
      : `月线 ${sp.monthlyBars} 根（方向不可判）`,
  ];
  return `<div class="samp">
    <b>样本不足 ${sp.standard} 根 · 现有 ${sp.bars} 根（确认 ${sp.confirmed} 根）</b>
    <span>信号照常给，但可靠性更低，仅供参照：${bits.join("；")}。</span>
  </div>`;
}

/* ---------- 一屏一件事：关键数字 / 依据 / 风险 / 行动 ---------- */
function keyNumbers(it) {
  const m = it.metrics || {}, d = it.decision || {}, band = d.band;
  const close = m.close, sell = m.railSell;
  const space = (close && sell) ? (sell / close - 1) * 100 : null;
  const bCls = d.tone === "buy" ? "up" : d.tone === "sell" ? "down" : "";
  return `<div class="sec">
    <div class="sec-h"><h2>关键数字</h2><span>${m.barTime ? mmdd(m.barTime) + " 收盘" : "—"}</span></div>
    <div class="keys">
      <div class="k"><em>收盘价</em><b>${num(close, 3)}</b><span>周线确认</span></div>
      <div class="k"><em>建议仓位</em><b class="${bCls}">${esc(bandText(band))}</b><span>单只上限</span></div>
      <div class="k"><em>失效位</em><b>${num(sell, 3)}</b><span>跌破清仓</span></div>
      <div class="k"><em>距卖出轨</em><b class="${space == null ? "" : space >= 0 ? "up" : "down"}">${space == null ? "—" : (space > 0 ? "+" : "") + num(space, 1) + "%"}</b><span>上方空间</span></div>
    </div>
  </div>`;
}

function basisBlock(it) {
  const why = (it.decision || {}).why || [];
  if (!why.length) return "";
  const top = why.slice(0, 3);
  return `<div class="sec">
    <div class="sec-h"><h2>依据与证据</h2><span>最多 3 条</span></div>
    <div class="card lines">${top.map(w => `<div class="line">${esc(humanize(w))}</div>`).join("")}</div>
    <details class="mini">
      <summary>全部 ${why.length} 条数值依据</summary>
      <div class="dbody"><ul class="why">${why.map(w => `<li>${esc(humanize(w))}</li>`).join("")}</ul></div>
    </details>
  </div>`;
}

function riskBlock(it) {
  const g = it.gate || {}, d = it.decision || {}, m = it.metrics || {};
  const ttl = (DATA.meta.config || {}).ttlBars || 4;
  const arr = [];
  if (g.veto) arr.push(`月线 MA12 仍${esc(g.dir)}：观察不会自动升级为建仓`);
  else if (g.slopePct != null) {
    const eps = Number((DATA.meta.config.gate || {}).slope_eps || 0.5);
    const left = g.slopePct + eps;
    arr.push(left <= 0
      ? `月线近 ${g.slopeBars || 3} 个月 ${num(g.slopePct, 1)}%，已跌破 -${num(eps, 1)}% 否决线`
      : `月线近 ${g.slopeBars || 3} 个月 ${g.slopePct > 0 ? "+" : ""}${num(g.slopePct, 1)}%，再跌 ${num(left, 1)} 个百分点（到 -${num(eps, 1)}%）即否决买点`);
  }
  arr.push("出现反向信号（副图一或副图二卖点/买点）时，本次结论立即作废");
  arr.push(`距信号超过 ${ttl} 根周线（约 ${ttl} 周）未再确认即过期`);
  if (d.tone === "buy" && m.railSell) arr.push(`收盘跌破 ${num(m.railSell, 3)}（卖出轨）离场，不等下一根`);
  if (it.dataStale) arr.push("本只数据取数失败：读到的是旧值，不能作为执行依据");
  return `<div class="sec">
    <div class="sec-h"><h2>风险与反例</h2><span>必须看</span></div>
    <div class="card warnlines">${arr.map(w => `<div class="line">· ${w}</div>`).join("")}</div>
  </div>`;
}

function actionBlock(it) {
  const d = it.decision || {}, m = it.metrics || {}, band = d.band;
  let steps;
  if (d.tone === "buy") {
    steps = ["本周：分两笔建仓，首笔不超过 " + Math.ceil((band[1] || 8) / 2) + "%",
      "周五 15:10 后点状态栏「更新」，确认周线仍成立",
      "收盘跌破 " + num(m.railSell, 3) + " 清仓，不等下周"];
  } else if (d.tone === "watch") {
    steps = ["本周不建仓，留在观察清单",
      "周五收盘后看月线 MA12 是否转平/向上",
      "若出现卖点，取消观察，不再等买点"];
  } else if (d.tone === "sell") {
    steps = ["本周：减到 " + bandText(band),
      "跌破 " + num(m.railSell, 3) + " 清仓",
      "下一根周线确认是否继续减"];
  } else {
    steps = ["不动作，维持现有仓位",
      "周五 15:10 后刷新，等新的收盘确认信号",
      "出现买/卖点再按仓位档执行"];
  }
  return `<div class="sec">
    <div class="sec-h"><h2>行动清单</h2><span>读完就能动手</span></div>
    <div class="card steps">${steps.map((s, i) => `<div class="line"><b>${i + 1}</b> ${esc(s)}</div>`).join("")}</div>
  </div>`;
}

function lanes(it) {
  const m = DATA.meta;
  const cfgS1 = m.config.sub1, cfgS2 = m.config.sub2;
  const latestOf = set => {
    const arr = (it.marks || {})[set] || [];
    return arr.length ? arr[arr.length - 1] : null;
  };
  const badge = (x, fallback) => {
    if (!x) return `<span class="bdg none">${fallback}</span>`;
    const cls = x.side === "buy" ? "buy" : "sell";
    return `<span class="bdg ${cls}">${plainWord(x.word)}（${esc(x.word)}）· ${mmdd(x.barTime)}</span>`;
  };
  const mt = it.metrics || {};
  const m1 = latestOf("main"), m2 = latestOf("sub1"), m3 = latestOf("sub2");
  return `
  <div class="sec">
    <div class="sec-h"><h2>三套指标 · 周线</h2><span>各自出行，不合成总分</span></div>
    <div class="lane">
      <div class="lane-h"><span class="dot"></span>主图 · 结构
        <span>XMA causal · 滞后 15/9 周</span>${badge(m1, "窗口内无")}</div>
      <div class="cells">
        <div class="cell"><em>主力 Z</em><b>${num(mt.zlMain, 1)}</b><span>主图口径</span></div>
        <div class="cell"><em>买入轨</em><b>${num(mt.railBuy, 3)}</b><span>XMA32×0.90</span></div>
        <div class="cell"><em>卖出轨</em><b>${num(mt.railSell, 3)}</b><span>XMA20×1.08</span></div>
      </div>
    </div>
    <div class="lane">
      <div class="lane-h"><span class="dot ci"></span>副图一 · 档位
        <span>买 ≤${cfgS1.buy}/${cfgS1.buy2}，卖 ≥${cfgS1.sell}/${cfgS1.sell2}</span>${badge(m2, "窗口内无")}</div>
      <div class="cells">
        <div class="cell"><em>主力线 zl</em><b>${num(mt.zlSub1, 1)}</b><span>EMA9 双层</span></div>
        <div class="cell"><em>定买线</em><b>${cfgS1.buy}</b><span>买2 ${cfgS1.buy2}</span></div>
        <div class="cell"><em>定卖线</em><b>${cfgS1.sell}</b><span>卖2 ${cfgS1.sell2}</span></div>
      </div>
    </div>
    <div class="lane">
      <div class="lane-h"><span class="dot tr"></span>副图二 · 扳机
        <span>六维/五维 + 三重过滤</span>${badge(m3, "窗口内无")}</div>
      <div class="cells">
        <div class="cell"><em>买强度</em><b>${num(mt.bs, 1)}</b><span>阈值 &gt;${cfgS2.strength_thr}</span></div>
        <div class="cell"><em>卖强度</em><b>${num(mt.ss, 1)}</b><span>阈值 &gt;${cfgS2.strength_thr}</span></div>
        <div class="cell"><em>RSI6</em><b>${num(mt.rsi6, 1)}</b><span>&lt;${cfgS2.rsi_lt}</span></div>
        <div class="cell"><em>POS250</em><b>${num(mt.pos250, 2)}</b><span>实际 ≤${cfgS2.pos_deep}</span></div>
      </div>
    </div>
  </div>`;
}

function marketCard() {
  const mk = (DATA.meta || {}).market || {};
  const pos = mk.position || {};
  const macro = mk.macro || {};
  const items = macro.items || [];
  const th = mk.thresholds || { warnDays: 7, errorDays: 30 };
  if (!pos.ok && !items.length) return "";
  const lvl = pos.level === "err" ? "err" : pos.level === "warn" ? "warn" : "";
  const posBlock = pos.ok ? `
    <div class="mk-k">大盘建议仓位 · 股债比价四约束链</div>
    <div class="mk-v">${pos.cheng}<em> 成</em><small>≈ ${pos.percent}% 仓位</small></div>
    <div class="posbar"><i style="width:${Math.max(0, Math.min(100, pos.percent))}%"></i></div>
    <div class="mk-f ${lvl}">${esc(pos.date || "无日期")} · 滞后 ${pos.ageDays == null ? "—" : pos.ageDays} 天
      · 分位 ${pos.pct == null ? "—" : pos.pct}% <b>${lvl ? "仅对账" : "新鲜"}</b></div>`
    : `<div class="mk-f err">仓位数据缺失或超出 0–100 成，未画进度条</div>`;
  const cells = items.map(x => `
    <div class="mk-i ${x.level === "ok" ? "" : x.level}">
      <div class="mk-l">${esc(x.label)}</div>
      <div class="mk-n">${x.value}${esc(x.unit || "")}</div>
      <div class="mk-d">${esc(String(x.asOf || "").slice(5))} · ${x.ageDays == null ? "—" : x.ageDays} 天前</div>
    </div>`).join("");
  const macroMeta = macro.generatedAt
    ? `宏观快照 ${esc(String(macro.generatedAt).slice(5, 10))}（${agoText(macro.generatedAt)}）· ${macro.okCount}/${macro.total} 项可用`
    : "宏观数据缺失";
  return `<div class="sec">
    <div class="sec-h"><h2>仓位与温度（参考）</h2><span>不参与本页信号</span></div>
    <div class="mkt">
      ${posBlock}
      ${cells ? `<div class="mk-grid">${cells}</div>` : ""}
      <p class="mkt-note">口径：1 成 = 1 个百分点（signal_spec §0），进度条按同一数值画，不另做换算。
        ${esc(macroMeta)}。<br>新鲜度：参考数据 &gt;${th.warnDays} 天标黄、&gt;${th.errorDays} 天标红；
        仓位理由只读来源，本页不重算仓位、不改方向。</p>
    </div>
  </div>`;
}

/* 实时数据接口：地址、是否浏览器直连、实测 ACAO 头都写清楚 */
let CORS_RESULT = "";
const CORS_DEFAULT = "实测时间 2026-12-18 09:01（北京时间）：腾讯两条响应带 " +
  "access-control-allow-origin: *，可直连；新浪没有该头，浏览器直连会被拦，" +
  "只在腾讯失败时尝试，失败会如实标红、不假装成功。";
function apiCard() {
  const src = LIVE.source || (INLINE ? "内联快照" : "静态快照");
  const last = LIVE.at ? `${LIVE.at}（${src}）` : "尚未拉取";
  return `<div class="sec">
    <div class="sec-h"><h2>实时数据接口</h2><span>浏览器直连，无中间服务器</span></div>
    <div class="api">
      <p class="api-n" style="margin:0 0 6px">打开页面立即拉一次，之后每 ${liveEvery()} 秒自动拉取（${phaseText()}）。
        最近一次 ${esc(last)}。下面地址都是浏览器直接 fetch，不经过任何中转服务器。</p>
      ${LIVE_API.map(([k, u, note, acao, ok]) => `<div class="api-row">
        <div class="api-k"><span>${esc(k)}</span>
          <em class="${ok ? "api-ok" : "api-no"}">${ok ? "可跨域直连" : "浏览器会被拦"}</em></div>
        <a class="api-u" href="${u}" target="_blank" rel="noopener noreferrer">${esc(u)}</a>
        <div class="api-n">实测响应头 <code>${esc(acao)}</code> · ${esc(note)}</div>
      </div>`).join("")}
      <div class="api-row">
        <button class="btn ghost" id="corsBtn">复测直连（真实发一次请求）</button>
        <div class="api-n" id="corsOut">${esc(CORS_RESULT || CORS_DEFAULT)}</div>
      </div>
    </div>
  </div>`;
}

function sitesCard() {
  const sites = [
    ["总台 · 仓位/温度", "https://niuxiong123.github.io/-2026/", "首页与风险阶段"],
    ["ETF 在线速览", "https://niuxiong123.github.io/-2026/etf-online/", "行业指数分位 · 15 分钟重算"],
    ["ETF 户外速览", "https://niuxiong123.github.io/-2026/etf-original/", "价格分位 · 另一套口径"],
    ["方法论", "https://niuxiong123.github.io/-2026/niuxiong-zijiantai/method.html", "仓位/板块/标的 三层"],
  ];
  return `<div class="sec">
    <div class="sec-h"><h2>站点入口</h2><span>需联网打开</span></div>
    <div class="sites">
      ${sites.map(([t, u, d]) => `<a class="site" href="${u}" target="_blank" rel="noopener">
        <b>${esc(t)}</b><span>${esc(d)}</span></a>`).join("")}
    </div>
    <p class="mkt-note">入口只是链接，点击才联网；本页自身的网络请求只发往上面三个行情接口，
      断网时入口打不开，行情数据仍保留上一份并标红。</p>
  </div>`;
}

function freshDetails(it) {
  const m = DATA.meta, bars = m.bars || {};
  const rows = [
    ["行情时间", bars.weeklyLast, agoText(bars.weeklyLast)],
    ["周线确认", (bars.weeklyConfirmed || "") + "T15:00:00+08:00", agoText((bars.weeklyConfirmed || "") + "T15:00:00+08:00")],
    ["月线确认", (bars.monthlyConfirmed || "") + "T15:00:00+08:00", agoText((bars.monthlyConfirmed || "") + "T15:00:00+08:00")],
    ["生成时间", m.generated_at, agoText(m.generated_at)],
  ];
  return `<details>
    <summary>数据新鲜度与口径</summary>
    <div class="dbody">
      ${rows.map(([k, v, a]) => `<div class="frow"><i class="${ageHours(v) > (m.config.freshness.warn_hours || 96) ? "w" : ""}"></i>
        <b>${k}</b><span>${esc(String(v || "—").replace("T", " ").slice(0, 16))}</span><u>${a}</u></div>`).join("")}
      <div class="frow"><i></i><b>数据源</b><span>${esc(m.sourceLabel)} · ${esc(m.source)}</span><u>周线/月线</u></div>
      <div class="frow"><i class="${LIVE.error ? "r" : ""}"></i><b>实时拉取</b>
        <span>${LIVE.at ? `最近 ${esc(LIVE.at)} 成功 · ${esc(LIVE.source || "—")} · ${LIVE.okN}/${LIVE.totalN} 只` : "尚未拉取"}
          ${LIVE.error ? `；上次失败：${esc(LIVE.error)}` : ""}</span>
        <u>每 ${liveEvery()} 秒</u></div>
      <div class="frow"><i></i><b>标的池</b><span>${esc(String(m.universe.path).split("/").pop())} · ${m.universe.count} 只</span><u>配置</u></div>
      <div class="frow"><i class="${it.dataStale ? "r" : ""}"></i><b>取数</b>
        <span>成功 ${m.fetch.ok} 只${it.dataStale ? "；本只沿用缓存" : ""}</span>
        <u>${it.dataStale ? "已标红" : "正常"}</u></div>
      ${it.sample ? `<div class="frow"><i class="${it.sample.short ? "w" : ""}"></i><b>样本</b>
        <span>周线 ${it.sample.bars} 根（确认 ${it.sample.confirmed}）· 标准 ${it.sample.standard} 根起
          ${it.sample.short ? "；POS250 用上市以来分位、月线不足时缩短 MA 与斜率" : ""}</span>
        <u>${it.sample.short ? "仅供参照" : "充足"}</u></div>` : ""}
      <p class="foot-note" style="margin:8px 0 0">
        周线出买卖点、信号 4 根内有效；月线 MA12 向下时周线买点降为观察；
        主图 XMA 有未来函数，用 causal 版且只做结构。<br>
        实时自动拉取只把最新价并进最后一根周线再重算：收盘确认口径、盘中未收盘黄标、月线闸门、
        清单排序、台账都不变；最后一根未收盘时信号仍按“未确认”处理。<br>
        新鲜度阈值（与代码同源）：行情/信号 &gt;${m.config.freshness.warn_hours} 小时黄、&gt;${m.config.freshness.error_hours} 小时红；
        参考数据 &gt;${m.config.freshness.ref_warn_days} 天黄、&gt;${m.config.freshness.ref_error_days} 天红。
      </p>
    </div>
  </details>`;
}

/* 点图上的标记：说清这根周线是哪几套指标、各自原词 */
function showMark(i, side) {
  const it = DATA.items[state.code];
  const el = $("#chartDetail");
  if (!it || !el) return;
  const sets = marksAtBar(it, i, side);
  if (!sets.length) { el.hidden = true; return; }
  const n = Math.min(3, sets.length);
  const sideTxt = side === "buy" ? "买入" : "卖出";
  const date = ((it.weekly || {}).t || [])[i] || "";
  el.innerHTML = `
    <div class="cd-h"><b>${esc(date)} 收盘 · ${sideTxt}</b>${tierChip(n, side)}
      <button class="cd-x" aria-label="关闭">×</button></div>
    ${sets.map(x => `<div class="cd-row"><i class="${x.set === "main" ? "sq" : x.set === "sub1" ? "ci" : "tr"}"></i>
      <b>${esc(SET_NAME[x.set])}</b><span>${plainWord(x.word)}（${esc(x.word)}）· 强度 ${num(x.strength, 0)}</span></div>`).join("")}
    <div class="cd-n">${n === 3
      ? "三套指标在同一根周线上同时成立 → 最高一档（三合 1），图上这组标记带光晕。"
      : n === 2 ? "两套指标同根成立 → 中间一档。"
      : "只有 1 套指标成立 → 最浅一档。"}</div>`;
  el.hidden = false;
  const btn = el.querySelector(".cd-x");
  if (btn) btn.onclick = () => { el.hidden = true; };
}

function bindTodayEvents() {
  document.querySelectorAll("#tfseg button").forEach(b => {
    b.onclick = () => { state.tf = b.dataset.tf; renderToday(); };
  });
  document.querySelectorAll("#legend .lg").forEach(el => {
    el.onclick = () => {
      const k = el.dataset.set;
      state.show[k] = !state.show[k];
      renderToday();
    };
  });
  const svg = $("#chart");
  if (svg) svg.onclick = e => {
    const g = e.target.closest ? e.target.closest("g.mk") : null;
    if (!g) return;
    showMark(+g.dataset.i, g.dataset.side);
  };
  const cors = $("#corsBtn");
  if (cors) cors.onclick = probeCors;
}

async function probeCors() {
  const out = $("#corsOut");
  CORS_RESULT = "复测中：正在真实请求三个接口…";
  if (out) out.textContent = CORS_RESULT;
  const rows = [];
  for (const [k, u] of LIVE_API) {
    let msg, ok = false;
    try {
      const res = await fetch(u, { cache: "no-store" });
      ok = res.ok;
      msg = "HTTP " + res.status;
    } catch (e) {
      msg = (e && e.message) || "请求被拦";
    }
    rows.push(`${k}：${ok ? "可直连（" + msg + "）" : "失败（" + msg + "，跨域或网络）"}`);
  }
  CORS_RESULT = `${bjHMS()} 实测 · ${rows.join("；")}`;
  const now = $("#corsOut");
  if (now) now.textContent = CORS_RESULT;
}

/* ---------- 画图 ---------- */
const SVG_CACHE = new Map();
function drawChart() {
  const svg = $("#chart");
  if (!svg) return;
  const it = DATA.items[state.code];
  const weekly = state.tf === "W";
  const bars = weekly ? it.weekly : it.monthly;
  if (!bars || !bars.t || !bars.t.length) { svg.innerHTML = ""; return; }
  const box = svg.parentElement.getBoundingClientRect().width || 348;
  const W = Math.max(300, box - 14), H = weekly ? 232 : 210;
  const P = { t: 12, r: 6, b: 20, l: 32 };
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.removeAttribute("width");
  svg.removeAttribute("height");
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  const n = bars.t.length;
  const plotW = W - P.l - P.r;
  // 每根 K 线至少留 4.4px，否则标记会盖住邻柱、看着像“偏一格”
  const showN = Math.min(n, Math.max(40, Math.floor(plotW / 4.4)));
  const from = n - showN;
  const rangeText = `${(bars.t[from] || "").slice(0, 7)} – ${(bars.t[n - 1] || "").slice(0, 7)}`;
  const cacheKey = [state.code, state.tf, state.show.main ? 1 : 0,
    state.show.sub1 ? 1 : 0, state.show.sub2 ? 1 : 0, Math.round(W)].join("|");
  if (SVG_CACHE.has(cacheKey)) {
    svg.innerHTML = SVG_CACHE.get(cacheKey);
    $("#chartRange").textContent = rangeText;
    return;
  }
  const step = plotW / showN;
  const mBar = i => (bars.t[i] || "").slice(5, 10);
  const x = i => P.l + (i - from + 0.5) * step;

  const vals = [];
  for (let i = from; i < n; i++) {
    [bars.h[i], bars.l[i]].forEach(v => v != null && vals.push(v));
    if (weekly) {
      [(bars.buyRail || [])[i], (bars.sellRail || [])[i]].forEach(v => v != null && vals.push(v));
    } else {
      const v = (bars.ma12 || [])[i];
      if (v != null) vals.push(v);
    }
  }
  let mn = Math.min(...vals), mx = Math.max(...vals);
  const pad = (mx - mn) * 0.09 || 0.01;
  mn -= pad; mx += pad;
  const y = v => P.t + (mx - v) / (mx - mn) * (H - P.t - P.b);
  const up = "#C22B2B", down = "#0B7A46";
  let out = "";

  for (let k = 1; k <= 3; k++) {
    const yy = P.t + (H - P.t - P.b) * k / 4;
    out += `<line x1="${P.l}" y1="${yy}" x2="${W - P.r}" y2="${yy}" stroke="#EDEFF2"/>`;
  }
  out += `<text x="${P.l - 4}" y="${y(mx - pad) + 3}" text-anchor="end" font-size="8" fill="#5B6472">${num(mx - pad, 3)}</text>`;
  out += `<text x="${P.l - 4}" y="${y(mn + pad) + 3}" text-anchor="end" font-size="8" fill="#5B6472">${num(mn + pad, 3)}</text>`;

  // 轨线 / 月线 MA12
  const line = (arr, color, dash, wd) => {
    let d = "", open = false;
    (arr || []).forEach((v, i) => {
      if (i < from || v == null) { open = false; return; }
      d += (open ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1) + " ";
      open = true;
    });
    return d ? `<path d="${d}" fill="none" stroke="${color}" stroke-width="${wd || 1.6}"
      ${dash ? 'stroke-dasharray="4 2.5"' : ""} stroke-linejoin="round"/>` : "";
  };
  if (weekly) {
    out += line(bars.buyRail, "#1246C6");
    out += line(bars.sellRail, "#B26A00", true);
  } else {
    out += line(bars.ma12, "#5B6472", true, 1.4);
  }

  // K 线
  const bw = Math.max(1.4, step * 0.58);
  for (let i = from; i < n; i++) {
    const o = bars.o[i], c = bars.c[i], h = bars.h[i], l = bars.l[i];
    if (c == null) continue;
    const col = c >= o ? up : down;
    const partial = bars.partial && i === n - 1;
    const op = partial ? 0.35 : 1;
    out += `<line x1="${x(i)}" y1="${y(h)}" x2="${x(i)}" y2="${y(l)}" stroke="${col}" stroke-width="1" opacity="${op}"/>`;
    const y1 = y(Math.max(o, c)), y2 = y(Math.min(o, c));
    out += `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${y1.toFixed(1)}" width="${bw.toFixed(1)}"
      height="${Math.max(1, y2 - y1).toFixed(1)}" fill="${col}" opacity="${op}"/>`;
  }
  if (bars.partial) {
    out += `<line x1="${x(n - 1)}" y1="${P.t}" x2="${x(n - 1)}" y2="${H - P.b}" stroke="#8A9099" stroke-dasharray="2 3"/>`;
    out += `<text x="${Math.min(W - 3, x(n - 1) + 3)}" y="${P.t + 7}" text-anchor="end" font-size="8" fill="#8A9099">未收盘</text>`;
  }

  // 三类标记：按“同根 K 线上成立的指标数”分三档深浅；实心=买，空心=卖
  // 颜色直接取 CSS 变量（--b1/--b2/--b3、--g1/--g2/--g3），全页只有一套强度色
  if (weekly) {
    const cs = getComputedStyle(document.documentElement);
    const cv = k => cs.getPropertyValue(k).trim() || "#999";
    const PAL = { buy: [cv("--b1"), cv("--b2"), cv("--b3")], sell: [cv("--g1"), cv("--g2"), cv("--g3")] };
    const SYM = { main: 2.4, sub1: 2.9, sub2: 3.7 };
    const sc = Math.max(0.62, Math.min(1, step / 5.6));
    const gap = Math.max(5.2, Math.min(8, step * 1.55));
    const groups = new Map();
    ["main", "sub1", "sub2"].forEach(set => {
      if (!state.show[set]) return;
      ((it.marks || {})[set] || []).forEach(m => {
        if (m.i < from || m.i >= n) return;
        const key = m.i + "|" + m.side;
        if (!groups.has(key)) groups.set(key, { i: m.i, side: m.side, sets: [] });
        groups.get(key).sets.push({ set, word: m.word, strength: m.strength, confirmed: m.confirmed });
      });
    });
    const list = Array.from(groups.values()).sort((a, b) => a.i - b.i);
    const latestGroup = list.length ? list[list.length - 1] : null;
    list.forEach(g => {
      const buy = g.side === "buy";
      const level = Math.min(3, g.sets.length);
      const col = PAL[buy ? "buy" : "sell"][level - 1];
      const cx = x(g.i);
      const anchor = buy ? y(bars.l[g.i]) + 3 : y(bars.h[g.i]) - 3;
      const dir = buy ? 1 : -1;
      let prev = anchor, body = "", ys = [];
      g.sets.forEach((s, k) => {
        let yy = anchor + dir * k * gap;
        // 贴边时整组收回，保持与 K 线的连接，避免悬空
        yy = Math.max(P.t + 5, Math.min(H - P.b - 5, yy));
        ys.push(yy);
        if (k > 0 || Math.abs(yy - anchor) > 0.6) {
          body += `<line x1="${cx.toFixed(1)}" y1="${(k === 0 ? anchor : prev).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yy.toFixed(1)}"
            stroke="${col}" stroke-width="1.2" opacity="0.9"/>`;
        }
        const fill = buy ? col : "none";
        const op = s.confirmed ? 1 : 0.5;
        const r = (SYM[s.set] || 2.8) * sc;
        const sw = level === 3 ? 2 : 1.3;
        if (s.set === "main") {
          body += `<rect x="${(cx - r).toFixed(1)}" y="${(yy - r).toFixed(1)}" width="${(r * 2).toFixed(1)}" height="${(r * 2).toFixed(1)}"
            fill="${fill}" stroke="${col}" stroke-width="${sw}" opacity="${op}"><title>主图 ${esc(s.word)} ${mBar(g.i)}</title></rect>`;
        } else if (s.set === "sub1") {
          body += `<circle cx="${cx.toFixed(1)}" cy="${yy.toFixed(1)}" r="${r.toFixed(1)}" fill="${fill}"
            stroke="${col}" stroke-width="${sw}" opacity="${op}"><title>副图一 ${esc(s.word)} ${mBar(g.i)}</title></circle>`;
        } else {
          const th = r * 1.55, tw = r * 1.32;
          const tri = buy
            ? `M${cx} ${yy - th} L${cx + tw} ${yy + th * 0.6} L${cx - tw} ${yy + th * 0.6} Z`
            : `M${cx} ${yy + th} L${cx + tw} ${yy - th * 0.6} L${cx - tw} ${yy - th * 0.6} Z`;
          body += `<path d="${tri}" fill="${fill}" stroke="${col}" stroke-width="${sw}" opacity="${op}">
            <title>副图二 ${esc(s.word)} ${mBar(g.i)}</title></path>`;
        }
        prev = yy;
      });
      const top = Math.min(...ys), bot = Math.max(...ys);
      // 三合一：整组垫一层同色光晕 + 边框加粗，明确“这三条是同一根、最高一档”
      const glow = level === 3
        ? `<ellipse cx="${cx.toFixed(1)}" cy="${((top + bot) / 2).toFixed(1)}"
            rx="${(6.4 + sc * 1.6).toFixed(1)}" ry="${((bot - top) / 2 + 4.4 + sc).toFixed(1)}"
            fill="${col}" opacity="0.2"/>`
        : "";
      out += `<g class="mk" data-i="${g.i}" data-side="${g.side}">
        <rect x="${(cx - 9).toFixed(1)}" y="${(top - 8).toFixed(1)}" width="18"
          height="${(bot - top + 16).toFixed(1)}" fill="transparent"/>
        ${glow}${body}</g>`;
      if (g === latestGroup) {
        const right = cx > W - 34;
        const word = level === 3 ? "三合 1" : (level === 2 ? `${plainWord(g.sets[0].word)}×2` : plainWord(g.sets[0].word));
        out += `<text x="${(right ? cx - 7 : cx + 7).toFixed(1)}" y="${(top + (buy ? 3 : -4)).toFixed(1)}"
          text-anchor="${right ? "end" : "start"}" font-size="8" font-weight="800" fill="${col}">${esc(word)}</text>`;
      }
    });
  }

  // 日期
  const labels = [from, Math.floor((from + n - 1) / 2), n - 1];
  labels.forEach((i, k) => {
    const anchor = k === 0 ? "start" : k === 2 ? "end" : "middle";
    const xx = k === 0 ? P.l : k === 2 ? W - P.r : x(i);
    out += `<text x="${xx}" y="${H - 5}" text-anchor="${anchor}" font-size="8" fill="#8A9099">${(bars.t[i] || "").slice(2, 7)}</text>`;
  });

  svg.innerHTML = out;
  SVG_CACHE.set(cacheKey, out);
  $("#chartRange").textContent = `${(bars.t[from] || "").slice(0, 7)} – ${(bars.t[n - 1] || "").slice(0, 7)}`;
}

/* ---------- 清单 ---------- */
/* 默认只看有当前信号的行；无信号/过期的不混进来，单独一个入口 */
const FILTERS = [["sig", "有信号"], ["buy", "买"], ["sell", "卖"], ["none", "无信号"]];
const isIntra = () => !!DATA && (DATA.meta || {}).mode === "intraday";
/* 本周还剩几个交易日（含今天、15:00 后不算今天）；周一 5 → 周五 1 → 周末 0 */
function remainDays() {
  if (window.__RDAY != null) return window.__RDAY;      // 测试用注入
  const wd = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", weekday: "short" }).format(new Date());
  const dow = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5 }[wd];
  if (!dow) return 0;
  const hh = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai", hour: "2-digit", hour12: false }).format(new Date()));
  return Math.max(0, 5 - dow + (hh < 15 ? 1 : 0));
}
const liveDec = it => (isIntra() && it.liveDecision) ? it.liveDecision : null;
const liveSigOf = it => (isIntra() && it.liveSignal) ? it.liveSignal : null;
const tentOf = it => (isIntra() && it.tentative) ? it.tentative : null;
function matchFilter(it, k) {
  const act = activeSignal(it), tent = tentOf(it);
  if (k === "sig") return !!act || !!tent;
  const side = act ? act.side : (tent ? tent.side : null);
  if (k === "buy") return side === "buy";
  if (k === "sell") return side === "sell";
  return !act && !tent;              // none：过期 / 从未有信号 / 数据不足
}
/* ---------- 排序：三种口径，默认与 build.py 的 order 一致 ---------- */
const SORTS = [["act", "可执行度"], ["str", "强度"], ["dist", "阈值距离"]];
const TONE_RANK = { buy: 0, watch: 1, sell: 2, hold: 3 };
function rowRank(it) {
  if (it.status !== "ok") return 4;
  if (it.dataStale) return 5;
  const d = liveDec(it) || it.decision;
  return TONE_RANK[d.tone] == null ? 3 : TONE_RANK[d.tone];
}
function zlDist(it) {
  const zl = (it.metrics || {}).zlSub1;
  if (zl == null) return Infinity;
  const c = (DATA.meta.config || {}).sub1 || {};
  const ts = [c.buy, c.buy2, c.sell, c.sell2].filter(v => v != null);
  return ts.length ? Math.min.apply(null, ts.map(t => Math.abs(zl - t))) : Infinity;
}
function sortedRows(rows) {
  const arr = rows.slice();
  const strOf = it => Number((it.signal || {}).strength || 0);
  const tierOf = it => tierCount(it, activeSignal(it));
  const byCode = (a, b) => String(a.code).localeCompare(String(b.code));
  if (state.sort === "str") {
    arr.sort((a, b) => tierOf(b) - tierOf(a) || strOf(b) - strOf(a) ||
      rowRank(a) - rowRank(b) || byCode(a, b));
  } else if (state.sort === "dist") {
    arr.sort((a, b) => zlDist(a) - zlDist(b) ||
      rowRank(a) - rowRank(b) || byCode(a, b));
  } else {
    arr.sort((a, b) => rowRank(a) - rowRank(b) || strOf(b) - strOf(a) || byCode(a, b));
  }
  return arr;
}
function listRows() {
  return sortedRows(DATA.order.map(c => DATA.items[c])
    .filter(it => matchFilter(it, state.filter)));
}
function renderFilters() {
  const all = DATA.order.map(c => DATA.items[c]);
  const count = k => all.filter(it => matchFilter(it, k)).length;
  $("#filters").innerHTML = FILTERS.map(([k, t]) =>
    `<button class="ft ${state.filter === k ? "on" : ""}" data-filter="${k}">${t} ${count(k)}</button>`).join("");
}
function renderList() {
  const rows = listRows();
  const eps = num(((DATA.meta.config || {}).gate || {}).slope_eps, 1);
  const c1 = (DATA.meta.config || {}).sub1 || {};
  const allItems = DATA.order.map(c => DATA.items[c]);
  const countNone = allItems.filter(it => matchFilter(it, "none")).length;
  const viewName = (FILTERS.find(f => f[0] === state.filter) || ["", "有信号"])[1];
  const viewLine = `<div class="lview">当前「${viewName}」显示 <b>${rows.length}</b> 行${
    state.filter === "sig"
      ? ` · 其余 ${countNone} 只无当前信号，点顶部「无信号」单独看`
      : state.filter === "none"
        ? " · 没有可执行的周线信号，只作复盘"
        : ` · 全池 ${allItems.length} 只`}</div>`;
  const sorts = `<div class="sorts"><span class="sl">排序</span>${SORTS.map(([k, t]) =>
    `<button class="st ${state.sort === k ? "on" : ""}" data-sort="${k}">${t}</button>`).join("")}</div>`;
  const rule = state.sort === "str"
    ? "先按强度从重到轻（三合 1 → 2 项 → 1 项，同档再看强度数值），再按代码。"
    : state.sort === "dist"
      ? `按 zl 距最近阈值（${c1.buy2} / ${c1.buy} / ${c1.sell} / ${c1.sell2}）的远近，最近的在前；没有 zl 数据的排最后。`
      : "先按可执行度（建仓 → 观察 → 减仓 → 无新信号 → 数据不足 / 数据过期），同档再按强度从重到轻，最后按代码。";
  const hint = `<div class="lhint">
    <div class="lh-row"><b>排序</b>：${rule}</div>
    <div class="lh-row"><b>强度</b>：颜色越深＝同一根周线上同时成立的指标越多：
      <i class="sw b1"></i>1 项 → <i class="sw b2"></i>2 项 → <i class="sw b3"></i>三合 1（最强）</div>
    <div class="lh-row"><b>月线</b>↑ 放行买点 · ↓ 否决买点 · → 走平不否决（阈值 ±${eps}%）。
      月线只做方向闸门，不出买卖点。</div>
  </div>`;
  const feedT = LIVE.at
    ? String(LIVE.at).slice(0, 5)
    : String((DATA.meta.bars || {}).weeklyLast || "").slice(11, 16);
  const hol = isHoliday();
  const feed = `<div class="lfeed${hol ? "" : isIntra() ? " intra" : ""}">
    <b>${hol ? "休市口径" : isIntra() ? "盘中口径" : "收盘口径"}</b>
    <span>取自 ${esc(feedT || "—")}${hol ? " · 上一交易日收盘" : isIntra() ? " · 本周 K 线未收盘" : " · 周线已确认"}</span>
    <button class="lrbtn" id="lrefresh">${LIVE.updating ? "拉取中" : "刷新"}</button>
  </div>`;
  $("#listWrap").innerHTML = sorts + feed + viewLine + hint + (rows.length ? rows.map(it => {
    const ok = it.status === "ok";
    const s = it.signal, act = activeSignal(it), d = it.decision, g = it.gate || {};
    const tier = act ? tierCount(it, act) : 0;
    const tone = !ok ? "none" : act ? (g.veto && act.side === "buy" ? "watch" : act.side) : "none";
    // 过期信号不再打「过期」标：行内“无新信号 · 上次卖出 …”已说明，顶部也留了「过期」筛选
    const tent = tentOf(it);
    const tWord = tent ? (tent.side === "buy" ? "买" : "卖") : "";
    const tTag = tent ? `<i class="tag intra" title="${esc(tent.note || "")}">盘中·未确认 ${tWord}</i>` : "";
    const wTag = act
      ? `<i class="tag ${tone}"><span class="tfw">周线</span>${esc(plainWord(act.word))}</i>${tTag}`
      : (tent ? tTag : (s ? "" : `<i class="tag none"><span class="tfw">周线</span>无</i>`));
    const dd = liveDec(it) || d;                 // 盘中：按实时口径给仓位
    const band = ok ? bandText(dd.band) : "—";
    const rd = remainDays();
    const dayTxt = isIntra() && ok
      ? ` · <span class="dayw ${rd >= 3 ? "strong" : rd === 2 ? "mid" : "weak"}">本周还剩 ${rd} 个交易日</span>`
      : "";
    const posCls = !ok ? "hold" : d.tone === "sell" ? "sell" : d.tone === "watch" ? "warn" : d.tone === "buy" ? "" : "hold";
    const actCls = !ok ? "hold" : d.tone === "sell" ? "sell" : d.tone === "watch" ? "warn" : d.tone === "buy" ? "buy" : "hold";
    const arrow = g.dir === "向下" ? "↓" : g.dir === "向上" ? "↑" : "→";
    const gateTip = g.dir === "向下" ? "月线闸门向下：否决周线买点"
      : g.dir === "向上" ? "月线闸门向上：放行周线买点" : "月线走平：不否决买点";
    const dist = zlDist(it);
    const distTxt = state.sort === "dist" && isFinite(dist) ? ` · 距阈值 ${num(dist, 1)}` : "";
    const meta = ok
      ? (act
        ? `<b class="act ${actCls}">${esc(dd.action)}</b> · 强度 ${num(act.strength, 0)} · ${mmdd(act.barTime)}${distTxt}${dayTxt}`
        : s
          ? `<b class="act hold">${esc(dd.action)}</b> · 上次${plainWord(s.word)} ${mmdd(s.barTime)}${distTxt}`
          : `<b class="act hold">${esc(dd.action)}</b> · 闸门${esc(g.dir || "—")}${distTxt}`)
      : esc(it.reason || "数据不足");
    return `<button class="lrow" data-code="${it.code}">
      <div class="lr1"><b>${it.code}</b><span class="nm">${esc(it.name)}</span>
        ${wTag}
        <i class="tag ${g.dir === "向下" ? "watch" : "none"}" title="${gateTip}">月线${arrow}</i>
        ${it.dataStale ? '<i class="tag stale">数据非最新</i>' : ""}
        ${it.sourceFallback ? '<i class="tag watch">备用源</i>' : ""}
      </div>
      <div class="lr2">
        <span class="meter"><i class="${act ? (act.side === "sell" ? "g" : "b") + tier : ""}"
          style="width:${act ? Math.min(100, act.strength) : 0}%"></i></span>
        ${act ? tierChip(tier, act.side) : ""}
        <span class="m">${meta}</span>
        <span class="pos ${posCls}">${band}</span>
      </div>
      ${it.sample && it.sample.short
        ? `<div class="lr3">样本不足 ${it.sample.standard} 根 · 现有 ${it.sample.bars} 根 · 仅供参照</div>`
        : ""}
    </button>`;
  }).join("") : `<div class="empty">${state.filter === "none"
    ? "没有无信号的标的"
    : "现在没有可执行信号；可在顶部切到「无信号」看历史"}</div>`);
}

/* ---------- 台账（只存本机） ---------- */
const LEDGER_KEY = "workbench.ledger.v1";
let MEM_LEDGER = null;   // 浏览器禁用本机存储时的会话内兜底
function loadLedger() {
  if (MEM_LEDGER) return MEM_LEDGER;
  try {
    const v = JSON.parse(localStorage.getItem(LEDGER_KEY) || "[]");
    return Array.isArray(v) ? v : [];
  } catch (e) { MEM_LEDGER = []; return MEM_LEDGER; }
}
function saveLedger(list) {
  MEM_LEDGER = list;
  try { localStorage.setItem(LEDGER_KEY, JSON.stringify(list)); } catch (e) {}
}
function todayISO() { return bjDate(); }
function monthPrefix() { return todayISO().slice(0, 7); }

function renderRecords() {
  const list = loadLedger().slice().sort((a, b) => (b.date + b.id).localeCompare(a.date + a.id));
  const buys = list.filter(r => r.action === "buy").length;
  const sells = list.filter(r => r.action === "sell").length;
  const codes = new Set(list.map(r => r.code)).size;
  $("#sum").innerHTML = `
    <div><b>${buys}</b><span>买入记录</span></div>
    <div><b>${sells}</b><span>卖出记录</span></div>
    <div><b>${codes}</b><span>涉及标的</span></div>`;
  $("#recs").innerHTML = list.length ? list.map(r => `
    <div class="rc">
      <div class="rc1"><b>${esc(r.date)}</b><span>${esc(r.code)} ${esc(r.name || "")}</span>
        <i class="tag ${r.action === "buy" ? "buy" : "sell"}">${r.action === "buy" ? "买入" : "卖出"}</i>
        ${r.dev ? '<i class="tag watch">偏离闸门</i>' : ""}</div>
      <div class="rc2"><span>价 <b>${num(r.price, 3)}</b></span>
        <span>量 <b>${r.shares || "—"}</b></span>
        <span>额 <b>${r.amount ? Number(r.amount).toLocaleString() : "—"}</b></span></div>
      <div class="rc3">${esc(r.note || "手动补录")}
        ${r.signal ? `<b>· 关联 ${esc(r.code)} ${plainWord(r.signal.word)}（${esc(r.signal.word)}）${mmdd(r.signal.barTime)}</b>
          ${r.signal.tier ? tierChip(r.signal.tier, r.signal.side) : ""}`
          : `<b>· 无关联信号</b>`}</div>
    </div>`).join("") : `<div class="empty">还没有记录。下单后 30 秒内记一笔：价格、数量、一句话理由。</div>`;

  renderReview(list);
}

/* ---------- 复盘：按月 · 信号 vs 实际 · FIFO 盈亏 ---------- */
const monOf = s => String(s || "").slice(0, 7);
const monShort = m => (m ? Number(m.slice(5, 7)) + " 月" : "");
const monCN = m => (m ? `${m.slice(0, 4)} 年 ${Number(m.slice(5, 7))} 月` : "");

/* 当月有哪些周线信号（三套指标去重，按 代码+时间+方向） */
function signalsByMonth() {
  const out = {};
  if (!DATA) return out;
  (DATA.order || []).forEach(code => {
    const it = DATA.items[code];
    if (!it || it.status !== "ok") return;
    const seen = new Set();
    ["sub1", "sub2"].forEach(set => ((it.marks || {})[set] || []).forEach(m => {
      if (!m.barTime) return;
      const key = code + m.barTime + m.side;
      if (seen.has(key)) return;
      seen.add(key);
      const mon = monOf(m.barTime);
      (out[mon] = out[mon] || []).push({
        code, name: it.name, side: m.side, barTime: m.barTime, word: m.word,
      });
    }));
  });
  return out;
}

/* 该信号是否被执行：同代码、同方向、信号收盘后 14 天内的记录 */
function isFollowed(sig, list) {
  const t0 = parseTime(sig.barTime);
  if (!t0) return null;
  return list.find(r => r.code === sig.code && r.action === sig.side &&
    Math.abs((parseTime(r.date) || 0) - t0) <= 14 * 864e5) || null;
}

/* 先进先出配平：买入建仓、卖出配对，盈亏归到卖出那个月 */
function fifoStats(list) {
  const lots = {}, byMonth = {};
  let unmatched = 0, noQty = 0;
  const slot = mon => (byMonth[mon] = byMonth[mon] || { sig: 0, self: 0, closes: 0 });
  list.slice().sort((a, b) => (String(a.date) + a.id).localeCompare(String(b.date) + b.id))
    .forEach(r => {
      const q = Number(r.shares) || 0;
      if (!q || !(r.price > 0)) { noQty++; return; }
      const mon = monOf(r.date);
      if (r.action === "buy") {
        (lots[r.code] = lots[r.code] || []).push({ q, price: Number(r.price), sig: !!r.signal });
        return;
      }
      let need = q, matched = 0;
      while (need > 0 && (lots[r.code] || []).length) {
        const lot = lots[r.code][0];
        const take = Math.min(need, lot.q);
        const pnl = (Number(r.price) - lot.price) * take;
        const s = slot(mon);
        if (lot.sig) s.sig += pnl; else s.self += pnl;
        lot.q -= take; need -= take; matched += take;
        if (lot.q <= 0) lots[r.code].shift();
      }
      if (matched > 0) slot(mon).closes++;
      if (need > 0) unmatched++;
    });
  return { byMonth, unmatched, noQty };
}

const money = v => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(Math.round(v)).toLocaleString("zh-CN");

function renderReview(list) {
  const sigs = signalsByMonth();
  const pnl = fifoStats(list);
  const cur = monthPrefix();
  const curSigs = sigs[cur] || [];
  const curRecs = list.filter(r => monOf(r.date) === cur);
  const followed = curSigs.filter(s => isFollowed(s, curRecs)).length;
  const missed = curSigs.filter(s => !isFollowed(s, curRecs));
  const followedRecs = curRecs.filter(r => r.signal).length;
  const selfRecs = curRecs.filter(r => !r.signal).length;
  const dev = list.filter(r => r.dev).length;
  const pm = pnl.byMonth[cur] || { sig: 0, self: 0, closes: 0 };
  const nBuySig = curSigs.filter(s => s.side === "buy").length;

  if (!list.length) {
    $("#review").innerHTML = `<h3>复盘 · ${monCN(cur) || cur}</h3>
      <p>这个月还没有记录。周线信号 <b>${curSigs.length}</b> 个（买 ${nBuySig} / 卖 ${curSigs.length - nBuySig}）。</p>
      <p>下单后点「＋ 记一笔」，填价格、数量、一句理由；月底这里会算出「听了几个信号、按信号做的盈亏」。
        周线信号一两周才一个，记一笔约 30 秒。</p>
      <p class="rv-n">台账只在本机浏览器；换手机前先「备份 JSON」，或用「导出台账 CSV」发给自己。</p>`;
    return;
  }

  const months = [...new Set(list.map(r => monOf(r.date)))].sort().reverse().slice(0, 6);
  const rows = months.map(m => {
    const recs = list.filter(r => monOf(r.date) === m);
    const ss = sigs[m] || [];
    const f = ss.filter(s => isFollowed(s, recs)).length;
    const p = pnl.byMonth[m] || { sig: 0, self: 0, closes: 0 };
    const tot = p.sig + p.self;
    return `<div class="rv-m${m === cur ? " on" : ""}">
      <b>${m === cur ? "本月" : monShort(m)}</b>
      <span>${recs.length} 笔</span>
      <span>听 ${f}/${ss.length || 0}</span>
      <u class="${tot > 0 ? "up" : tot < 0 ? "down" : ""}">${p.closes ? money(tot) : "—"}</u>
    </div>`;
  }).join("");

  const totalPnl = Object.values(pnl.byMonth).reduce((s, p) => s + p.sig + p.self, 0);
  $("#review").innerHTML = `<h3>复盘 · ${monCN(cur) || cur}</h3>
    <p>本月记了 <b>${curRecs.length}</b> 笔（买 ${curRecs.filter(r => r.action === "buy").length}/卖 ${curRecs.filter(r => r.action === "sell").length}）；
      周线信号 <b>${curSigs.length}</b> 个（买 ${nBuySig} / 卖 ${curSigs.length - nBuySig}），
      执行了 <b>${followed}</b> 个${missed.length
        ? `，没执行 ${missed.length} 个：${[...new Set(missed.map(s => s.code))].slice(0, 4).map(esc).join("、")}${missed.length > 4 ? " 等" : ""}`
        : ""}。</p>
    <p>跟信号记 <b>${followedRecs}</b> 笔 · 自己加的 <b>${selfRecs}</b> 笔 · 标「偏离闸门」<b>${dev}</b> 笔。</p>
    <p>已实现盈亏：按信号做 <b class="${pm.sig > 0 ? "up" : pm.sig < 0 ? "down" : ""}">${pm.closes ? money(pm.sig) : "—"}</b>
      · 自己加的 <b class="${pm.self > 0 ? "up" : pm.self < 0 ? "down" : ""}">${pm.closes ? money(pm.self) : "—"}</b>
      <span class="rv-n">（本月平仓 ${pm.closes} 笔，卖出价与买入价配对算）</span></p>
    <div class="rv-hd"><b>按月</b><span>笔数 · 听信号/信号数 · 已实现</span></div>
    ${rows || `<p>下第一笔后这里会按月汇总。</p>`}
    ${totalPnl ? `<p class="rv-n">台账累计已实现 ${money(totalPnl)}
      ${pnl.unmatched ? ` · ${pnl.unmatched} 笔卖出多于买入（未配平）` : ""}
      ${pnl.noQty ? ` · ${pnl.noQty} 笔没填数量不计盈亏` : ""}</p>` : ""}
    <p class="rv-n">信号口径：副图一/副图二的周线信号（主图结构不算，最近约两年）；「没执行」含你主动放弃的和被月线闸门挡下的。</p>`;
}

/* 优先走系统分享（可直接发微信/邮件），不支持则下载并提示去哪找 */
async function sendFile(blob, name, label) {
  const file = (typeof File === "function") ? new File([blob], name, { type: blob.type }) : null;
  if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name, text: label });
      return;
    } catch (e) {
      if (e && e.name === "AbortError") return;
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  alert(`已下载 ${name}\n在手机的「文件 / 下载」里，用微信或邮件发出去即可。`);
}

function fillForm() {
  const sel = $("#f-code");
  sel.innerHTML = (DATA ? DATA.order : []).map(c =>
    `<option value="${c}">${c} ${esc(DATA.items[c].name)}</option>`).join("");
  if (state.code) sel.value = state.code;
  $("#f-date").value = todayISO();
}

function bindRecords() {
  $("#addbtn").onclick = () => {
    fillForm();
    const f = $("#form");
    f.classList.toggle("open");
    if (f.classList.contains("open")) f.scrollIntoView({ block: "nearest" });
  };
  $("#savebtn").onclick = () => {
    const code = $("#f-code").value.trim();
    const action = $("#f-act").value;
    const price = parseFloat($("#f-price").value);
    const qty = parseInt($("#f-qty").value, 10) || 0;
    const date = $("#f-date").value || todayISO();
    const note = $("#f-note").value.trim() || "手动补录";
    if (!code || !(price > 0)) { alert("请填代码和价格"); return; }
    const it = DATA && DATA.items[code];
    const sig = it && it.signal;
    const list = loadLedger();
    list.unshift({
      id: String(Date.now()), date, code, name: (it && it.name) || "",
      action, price, shares: qty, amount: Math.round(price * qty),
      note, dev: $("#f-dev").value === "1",
      signal: sig && !sig.expired
        ? { word: sig.word, side: sig.side, barTime: sig.barTime, indicator: sig.indicator,
            tier: tierCount(it, sig) }
        : null,
    });
    saveLedger(list);
    renderRecords();
    $("#form").classList.remove("open");
    $("#f-price").value = ""; $("#f-qty").value = ""; $("#f-note").value = "";
    $("#f-dev").value = "";
  };
  $("#exportbtn").onclick = async () => {
    const list = loadLedger();
    if (!list.length) { alert("还没有记录可导出"); return; }
    const head = "日期,代码,名称,方向,价格,数量,金额,偏离闸门,关联信号,信号日期,信号档位,备注\n";
    const body = list.map(r => [
      r.date, r.code, r.name, r.action === "buy" ? "买入" : "卖出",
      r.price, r.shares || "", r.amount || "", r.dev ? "是" : "",
      r.signal ? r.signal.word : "",
      r.signal ? String(r.signal.barTime).slice(0, 10) : "",
      r.signal && r.signal.tier ? TIER_TXT[r.signal.tier] : "",
      '"' + String(r.note || "").replace(/"/g, '""') + '"',
    ].join(",")).join("\n");
    const blob = new Blob(["\ufeff" + head + body], { type: "text/csv;charset=utf-8" });
    await sendFile(blob, `台账-${todayISO()}.csv`, "台账 CSV");
  };
  $("#backupbtn").onclick = () => {
    const list = loadLedger();
    const blob = new Blob([JSON.stringify({
      version: 1, exportedAt: new Date().toISOString(), records: list,
    }, null, 1)], { type: "application/json;charset=utf-8" });
    sendFile(blob, `台账备份-${todayISO()}.json`, "台账 JSON 备份");
  };
  $("#importbtn").onclick = () => $("#importfile").click();
  $("#importfile").onchange = e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const text = String(reader.result);
        const rows = /^\s*[[{]/.test(text) ? fromJSON(text) : fromCSV(text);
        if (!rows.length) throw new Error("没读到有效记录");
        const cur = loadLedger();
        const sig = r => [r.date, r.code, r.action, r.price, r.shares || 0].join("|");
        const seen = new Set(cur.map(sig));
        let added = 0;
        rows.forEach(r => {
          if (r && r.code && r.date && r.price > 0 && !seen.has(sig(r))) {
            cur.push(r); seen.add(sig(r)); added++;
          }
        });
        cur.sort((a, b) => (String(b.date) + b.id).localeCompare(String(a.date) + a.id));
        saveLedger(cur);
        renderRecords();
        alert(`导入完成：新增 ${added} 笔，跳过重复 ${rows.length - added} 笔；本机共 ${cur.length} 笔`);
      } catch (err) {
        alert("导入失败：" + err.message);
      }
      e.target.value = "";
    };
    reader.readAsText(file, "utf-8");
  };
}

/* JSON 备份 → 记录数组 */
function fromJSON(text) {
  const raw = JSON.parse(text);
  const rows = Array.isArray(raw) ? raw : (raw.records || []);
  if (!Array.isArray(rows)) throw new Error("格式不是数组");
  return rows.filter(r => r && r.code && r.date).map(r => Object.assign({}, r, {
    price: Number(r.price) || 0,
    shares: Number(r.shares) || 0,
    amount: r.amount || Math.round((Number(r.price) || 0) * (Number(r.shares) || 0)),
    id: r.id || `imp-${r.date}-${r.code}-${r.action}-${r.price}`,
    note: r.note || "导入",
  }));
}

/* RFC 4180 简化解析：引号、转义引号、CRLF */
function parseCSV(text) {
  const s = String(text).replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
  const rows = [];
  let row = [], cur = "", q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n") { row.push(cur); rows.push(row); row = []; cur = ""; }
    else cur += c;
  }
  if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(v => String(v).trim() !== ""));
}

/* CSV（表头按名字取，列顺序随意）→ 记录数组 */
function fromCSV(text) {
  const rows = parseCSV(text);
  if (rows.length < 2) throw new Error("CSV 至少要有表头 + 一行数据");
  const head = rows[0].map(v => String(v).trim());
  const want = ["日期", "代码", "方向", "价格"];
  const miss = want.filter(k => head.indexOf(k) < 0);
  if (miss.length) throw new Error("缺少列：" + miss.join("、"));
  const col = k => head.indexOf(k);
  const tierOf = txt => {
    const hit = Object.keys(TIER_TXT).find(k => TIER_TXT[k] === String(txt || "").trim());
    return hit ? Number(hit) : 0;
  };
  return rows.slice(1).map(cells => {
    const g = k => (col(k) >= 0 ? String(cells[col(k)] == null ? "" : cells[col(k)]).trim() : "");
    const date = g("日期").replace(/\//g, "-").slice(0, 10);
    const code = g("代码");
    const action = /卖/.test(g("方向")) ? "sell" : "buy";
    const price = parseFloat(g("价格"));
    const shares = parseInt(g("数量"), 10) || 0;
    const word = g("关联信号"), barTime = g("信号日期");
    return {
      id: `csv-${date}-${code}-${action}-${price}-${shares}`,
      date, code, name: g("名称"), action, price, shares,
      amount: parseInt(g("金额"), 10) || Math.round(price * shares),
      dev: /是|1|true/i.test(g("偏离闸门")),
      note: g("备注") || "导入",
      signal: word && barTime
        ? { word, side: action, barTime: barTime.length === 10 ? barTime + "T15:00:00+08:00" : barTime,
            tier: tierOf(g("信号档位")) }
        : null,
    };
  }).filter(r => r.code && r.date && r.price > 0);
}

/* ---------- 导航 / 渲染入口 ---------- */
function defaultCode() {
  const ok = DATA.order.map(c => DATA.items[c]).filter(it => it.status === "ok");
  const fresh = ok.filter(it => !it.dataStale);
  const pick = fresh.find(it => it.decision.tone === "buy") || fresh[0] || ok[0];
  return (pick || DATA.items[DATA.order[0]]).code;
}
function setTab(tab) {
  state.tab = tab;
  document.querySelectorAll(".page").forEach(p => p.classList.toggle("on", p.id === "p-" + tab));
  document.querySelectorAll("nav button").forEach(b => b.classList.toggle("on", b.dataset.tab === tab));
  if (DATA) {
    headerMeta();
    if (tab === "list") { renderFilters(); renderList(); }
    if (tab === "records") renderRecords();
  }
  history.replaceState(null, "", tab === "today" ? "#today" : "#" + tab);
  window.scrollTo(0, 0);
}

function render() {
  if (!DATA) {
    $("#todayWrap").innerHTML = `<div class="empty">${esc(FATAL || "加载中…")}</div>`;
    const sl = $("#statusline");
    if (sl && FATAL) sl.innerHTML = `<div class="sl1"><span class="dot"></span>
      <b>实时自动拉取 · 数据没加载成功</b><span class="rt">刷新重试</span></div>
      <div class="sl2"><span>${esc(FATAL)}</span></div>`;
    return;
  }
  if (!state.code || !DATA.items[state.code]) state.code = defaultCode();
  if (OFFLINE) {
    const el = $("#offline");
    el.hidden = false;
    el.textContent = `离线 · 显示 ${new Date(CACHE_TS || Date.now()).toLocaleString("zh-CN", { hour12: false })} 的缓存（${agoText(new Date(CACHE_TS || Date.now()).toISOString())}）· 不是最新`;
  } else {
    $("#offline").hidden = true;
  }
  freshnessChips();
  renderStatus();
  modeBar();
  headerMeta();
  renderPicker();
  renderToday();
  renderFilters();
  renderList();
  renderRecords();
}

function bind() {
  document.querySelectorAll("nav button").forEach(b => {
    b.onclick = () => setTab(b.dataset.tab);
  });
  $("#picker").addEventListener("click", e => {
    const b = e.target.closest(".pick");
    if (!b) return;
    state.code = b.dataset.code;
    state.tf = "W";
    renderPicker(); renderToday();
  });
  $("#filters").addEventListener("click", e => {
    const b = e.target.closest(".ft");
    if (!b) return;
    state.filter = b.dataset.filter;
    renderFilters(); renderList();
  });
  $("#listWrap").addEventListener("click", e => {
    const st = e.target.closest(".st");
    if (st) {
      state.sort = st.dataset.sort;
      renderList();
      return;
    }
    if (e.target.closest("#lrefresh")) { pullLive(); return; }
    const b = e.target.closest(".lrow");
    if (!b) return;
    state.code = b.dataset.code;
    state.tf = "W";
    setTab("today");
    renderPicker(); renderToday();
  });
  bindRecords();
  $("#statusline").addEventListener("click", e => {
    if (e.target.closest("#liveBtn")) { e.preventDefault(); pullLive(); }
  });
  let rt = null;
  window.addEventListener("resize", () => {
    clearTimeout(rt);
    rt = setTimeout(() => {
      if (DATA && state.tab === "today" && DATA.items[state.code] &&
          DATA.items[state.code].status === "ok") drawChart();
    }, 120);
  });
  window.addEventListener("offline", () => {
    LIVE.error = "浏览器报告离线（navigator.onLine=false）";
    LIVE.nextMs = 0;
    if (!INLINE && DATA) { OFFLINE = true; }
    freshnessChips();
    renderStatus();
  });
  window.addEventListener("online", () => {
    LIVE.error = "";
    freshnessChips();
    renderStatus();
    if (!INLINE) { loadData().then(() => { render(); scheduleLive(200); }); return; }
    scheduleLive(200);
  });
  setInterval(() => { if (DATA) { freshnessChips(); renderStatus(); headerMeta(); } }, 60000);
}

function applyHash() {
  const h = location.hash.replace("#", "");
  if (h === "list") setTab("list");
  else if (h === "records") setTab("records");
  else setTab("today");
  const q = new URLSearchParams(location.search);
  const code = (h.match(/code=(\d{6})/) || [])[1] || q.get("code");
  if (code && DATA && DATA.items[code]) state.code = code;
  if (q.get("tf") === "M") state.tf = "M";
}

async function boot() {
  bind();
  await loadData();
  applyHash();
  render();
  startLive();
  if (!INLINE && "serviceWorker" in navigator && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}
document.addEventListener("DOMContentLoaded", boot);
