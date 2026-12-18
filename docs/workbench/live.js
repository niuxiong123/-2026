/* 浏览器内实时取数 + 重算（与 scripts/engine.py 同公式）
 * 两条路：
 *   1) 日线全量：腾讯 ifzq 周线/月线 → 复刻公式重算（打开页面、每 30 分钟、跨周时走这条）
 *   2) 实时快照：腾讯 qt.gtimg.cn 一次拿全部标的的最新价 → 只把最新价并进最后一根周线再重算
 * 失败一律保留上一份数据，由页面标红说明；不伪造“已更新”。
 */
(function () {
  const API = "https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get";
  const SNAP_API = "https://qt.gtimg.cn/q=";
  const SINA_HQ = "https://hq.sinajs.cn/list=";
  const W_COUNT = 400, M_COUNT = 300;

  /* 最近一次全量日线取到的原始 K 线：快照只在此基础上改最后一根，不重算历史 */
  const BARS = {};
  let FULL_AT = 0;

  const isNum = v => typeof v === "number" && isFinite(v);
  const nan = n => new Array(n).fill(NaN);

  function ref(x, n) {
    if (!n) return x.slice();
    const o = nan(x.length);
    for (let i = n; i < x.length; i++) o[i] = x[i - n];
    return o;
  }
  function ema(x, n) {
    const o = nan(x.length), a = 2 / (n + 1);
    let p = null;
    for (let i = 0; i < x.length; i++) {
      if (!isNum(x[i])) continue;
      p = p === null ? x[i] : a * x[i] + (1 - a) * p;
      o[i] = p;
    }
    return o;
  }
  function sma(x, n, m) {
    const o = nan(x.length);
    let p = null;
    for (let i = 0; i < x.length; i++) {
      if (!isNum(x[i])) continue;
      p = p === null ? x[i] : (m * x[i] + (n - m) * p) / n;
      o[i] = p;
    }
    return o;
  }
  function ma(x, n) {
    const o = nan(x.length);
    n = Math.round(n);
    for (let i = n - 1; i < x.length; i++) {
      let s = 0, ok = true;
      for (let j = i - n + 1; j <= i; j++) {
        if (!isNum(x[j])) { ok = false; break; }
        s += x[j];
      }
      if (ok) o[i] = s / n;
    }
    return o;
  }
  function maDyn(x, periods) {
    const o = nan(x.length);
    for (let i = 0; i < x.length; i++) {
      let p = isNum(periods[i]) ? Math.round(periods[i]) : 0;
      p = Math.max(1, p);
      if (i + 1 < p) continue;
      let s = 0, ok = true;
      for (let j = i - p + 1; j <= i; j++) {
        if (!isNum(x[j])) { ok = false; break; }
        s += x[j];
      }
      if (ok) o[i] = s / p;
    }
    return o;
  }
  function hhv(x, n) {
    const o = nan(x.length);
    for (let i = 0; i < x.length; i++) {
      let m = -Infinity;
      for (let j = Math.max(0, i - n + 1); j <= i; j++) if (isNum(x[j]) && x[j] > m) m = x[j];
      if (m > -Infinity) o[i] = m;
    }
    return o;
  }
  function llv(x, n) {
    const o = nan(x.length);
    for (let i = 0; i < x.length; i++) {
      let m = Infinity;
      for (let j = Math.max(0, i - n + 1); j <= i; j++) if (isNum(x[j]) && x[j] < m) m = x[j];
      if (m < Infinity) o[i] = m;
    }
    return o;
  }
  function sumN(x, n) {
    const o = nan(x.length);
    for (let i = 0; i < x.length; i++) {
      let s = 0, any = false;
      for (let j = Math.max(0, i - n + 1); j <= i; j++) if (isNum(x[j])) { s += x[j]; any = true; }
      if (any) o[i] = s;
    }
    return o;
  }
  function cross(a, b) {
    const o = new Array(a.length).fill(false);
    for (let i = 1; i < a.length; i++) {
      if (isNum(a[i]) && isNum(b[i]) && isNum(a[i - 1]) && isNum(b[i - 1]))
        o[i] = a[i] > b[i] && a[i - 1] <= b[i - 1];
    }
    return o;
  }
  function barslast(cond) {
    const o = nan(cond.length);
    let last = -1;
    for (let i = 0; i < cond.length; i++) {
      if (cond[i]) { last = i; o[i] = 0; } else o[i] = last >= 0 ? i - last : cond.length + 1;
    }
    return o;
  }
  function div(a, b, floor) {
    const o = nan(a.length);
    for (let i = 0; i < a.length; i++) {
      let d = b[i];
      if (floor != null) d = isNum(d) ? Math.max(d, floor) : NaN;
      if (isNum(a[i]) && isNum(d) && d !== 0) o[i] = a[i] / d;
    }
    return o;
  }
  function edges(mask) {
    const o = new Array(mask.length).fill(false);
    for (let i = 0; i < mask.length; i++) o[i] = !!mask[i] && !(i > 0 && mask[i - 1]);
    return o;
  }
  const abs = x => x.map(v => Math.abs(v));
  const mins = (a, b) => a.map((v, i) => Math.min(v, b[i]));
  const maxs = (a, b) => a.map((v, i) => Math.max(v, b[i]));
  const mean4 = (o, h, l, c) => c.map((v, i) => (v + h[i] + o[i] + l[i]) / 4);

  function bjNowIso() {
    const t = new Date(Date.now() + 8 * 3600e3);
    return t.toISOString().slice(0, 19) + "+08:00";
  }
  function bjToday() { return bjNowIso().slice(0, 10); }
  function bjClock() { return bjNowIso().slice(11, 16); }
  function barTime(d) { return d + "T15:00:00+08:00"; }

  /* 交易时段（北京时间，只做拉取频率判断，不参与信号口径） */
  function isOpenNow() {
    const t = new Date(bjNowIso());
    const dow = t.getUTCDay(), mins = t.getUTCHours() * 60 + t.getUTCMinutes();
    if (dow === 0 || dow === 6) return false;
    return (mins >= 555 && mins < 695) || (mins >= 775 && mins < 910);
  }

  function isPartialLast(dates, tf) {
    if (!dates.length) return true;
    const last = dates[dates.length - 1], today = bjToday();
    if (tf === "W") {
      if (last < today) {
        if (weekStart(last) !== weekStart(today)) return false;
        const now = new Date(bjNowIso());
        const dow = now.getUTCDay();               // 0=周日
        const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
        const closed = dow === 0 || dow === 6 || (dow === 5 && mins >= 900);
        return !closed;
      }
      return (new Date(bjNowIso()).getUTCHours() * 60 +
        new Date(bjNowIso()).getUTCMinutes()) < 900;
    }
    return last.slice(0, 7) === today.slice(0, 7);
  }
  function weekStart(dstr) {
    const p = dstr.split("-").map(Number);
    const d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    const dow = (d.getUTCDay() + 6) % 7;
    d.setUTCDate(d.getUTCDate() - dow);
    return d.toISOString().slice(0, 10);
  }

  /* ---------------- 主图 ---------------- */
  function mainSeries(o, h, l, c) {
    const var1 = mean4(o, h, l, c);
    const buy = ma(var1, 32).map(v => v * 0.9);
    const sell = ma(var1, 20).map(v => v * 1.08);
    const mtm = c.map((v, i) => v - (c[i - 2] !== undefined ? c[i - 2] : NaN));
    const absMtm = abs(mtm);
    const e1 = ema(ema(mtm, 9), 9);
    const e34 = ema(absMtm, 34);
    const d1 = ema(ema(absMtm, 9), 9).map((v, i) => v + 0.15 * e34[i]);
    const zl = div(e1, d1, 1e-9).map(v => v * 100);
    const ll21 = llv(l, 21), hh21 = hhv(h, 21);
    const ll55 = llv(l, 55), hh55 = hhv(h, 55);
    const v8 = div(c.map((v, i) => (v - ll21[i]) * 100), hh21.map((v, i) => v - ll21[i]), 1e-9);
    const v9 = sma(v8, 13, 8);
    const fast = sma(v9, 13, 8).map(v => Math.ceil(v));
    const slow = ema(div(c.map((v, i) => (v - ll55[i]) * 100),
      hh55.map((v, i) => v - ll55[i]), 1e-9), 3);
    const jbR = zl.map((v, i) => v <= -80 && c[i] < buy[i] * 0.97 && c[i] < o[i]);
    const jbS = zl.map((v, i) => v >= 80 && c[i] > sell[i] * 1.03 && c[i] > o[i]);
    const dt = zl.map((v, i) => v <= -70 && c[i] < buy[i] * 0.98 && c[i] < o[i]);
    const jc = zl.map((v, i) => v >= 70 && c[i] > sell[i] * 1.02 && c[i] > o[i]);
    const crossBuy = cross(c, buy), crossSell = cross(c, sell);
    const buySig = c.map((v, i) => jbR[i] || dt[i] ||
      (crossBuy[i] && c[i] < o[i]) || (fast[i] <= 7 && slow[i] <= 3 && c[i] < o[i]));
    const sellSig = c.map((v, i) => jbS[i] || jc[i] ||
      (crossSell[i] && c[i] > o[i]) || (fast[i] >= 90 && slow[i] >= 95 && c[i] > o[i]));
    const jbBuy = buySig.map((v, i) => v && c[i] <= buy[i] * 0.97 && c[i] < o[i]);
    const normalBuy = buySig.map((v, i) => v && !jbBuy[i] && c[i] < o[i]);
    const normalSell = sellSig.map((v, i) => v && !jbS[i] && c[i] > o[i]);
    const nextKong = sellSig.map((v, i) => i > 0 &&
      (c[i - 1] > (c[i - 2] || NaN)) && c[i] < o[i] && crossSell[i - 1]);
    return { zl, buy, sell, jbBuy, normalBuy, normalSell, nextKong, fast, slow };
  }

  /* ---------------- 副图二 ---------------- */
  function sub2Series(o, h, l, c, zl, cfg) {
    const s1cfg = cfg.sub1, s2cfg = cfg.sub2;
    const dt = zl.map(v => v <= s1cfg.buy);
    const jbIn = zl.map(v => v <= s1cfg.buy2);
    const jc = zl.map(v => v >= s1cfg.sell);
    const jbOut = zl.map(v => v >= s1cfg.sell2);
    const var1 = mean4(o, h, l, c);
    const buyRail = ma(var1, 34).map(v => v * (1 - 110 / 1000));
    const sellRail = ma(var1, 18).map(v => v * (1 + 89 / 1000));
    const b1 = c.map((v, i) => v <= buyRail[i] * 1.02);
    const b2 = dt;
    const v1 = ref(var1, 1);
    const v2 = div(sma(abs(l.map((v, i) => v - v1[i])), 13, 1),
      sma(l.map((v, i) => Math.max(v - v1[i], 0)), 10, 1), 1e-6);
    const v3 = ema(v2, 10);
    const v4 = llv(l, 33);
    const v5e = ema(l.map((v, i) => v <= v4[i] ? v3[i] : 0), 3);
    const v5ref = ref(v5e, 1), v5hh = hhv(v5e, 10);
    const b3 = v5e.map((v, i) => v > v5ref[i] && v === v5hh[i]);

    const dirv = abs(c.map((v, i) => v - (c[i - 10] !== undefined ? c[i - 10] : NaN)));
    const vir = sumN(abs(c.map((v, i) => v - (c[i - 1] !== undefined ? c[i - 1] : NaN))), 10);
    const er = div(dirv, vir, 1e-6);
    const cs = sma(er.map(v => v * (2 / 3 - 2 / 14) + 2 / 14), 3, 1);
    const verd = ema(maDyn(c, cs.map(v => 10 - v * 10)), 2);
    const cd = div(c, verd, 1e-9).map(v => v * 100);
    const od = div(o, verd, 1e-9).map(v => v * 100);
    const ol = div(l, verd, 1e-9).map(v => v * 100);
    const base91 = c.map(() => 91);
    const crossCd = cross(cd, base91);
    const b4 = ol.map((v, i) => v < 91 && c[i] > o[i] && crossCd[i]);

    const m5 = ma(c, 5), m10 = ma(c, 10), m20 = ma(c, 20), m30 = ma(c, 30), m60 = ma(c, 60);
    const md = c.map((v, i) => Math.max(m5[i], m10[i], m20[i], m30[i], m60[i]));
    const mn = c.map((v, i) => Math.min(m5[i], m10[i], m20[i], m30[i], m60[i]));
    const mj = div(md.map((v, i) => v - mn[i]), c, 1e-9).map(v => v <= 0.02);
    const e12 = ema(c, 12), e26 = ema(c, 26);
    const dif = c.map((v, i) => e12[i] * 10 - e26[i] * 10);
    const dea = ema(dif, 9).map(v => v * 10);
    const crossDea = cross(dea, dif);
    const b5 = c.map((v, i) => mj[i] && crossDea[i] && v > m5[i]);

    const ma8 = ma(c, 8), ma13 = ma(c, 13), ma34 = ma(c, 34);
    const aa2 = div(c.map((v, i) => v - ma8[i]), ma8, 1e-9).map(v => v * 100);
    const aa3 = div(c.map((v, i) => v - ma13[i]), ma13, 1e-9).map(v => v * 100);
    const aa4 = div(c.map((v, i) => v - ma34[i]), ma34, 1e-9).map(v => v * 100);
    const aa5 = c.map((v, i) => (aa2[i] + 2 * aa3[i] + 3 * aa4[i]) / 6);
    const a6 = ma(aa5, 5);
    const b6 = a6.map(v => v <= -12);

    const s1 = c.map((v, i) => v >= sellRail[i] * 0.98);
    const s2 = jc;
    const v21 = div(sma(abs(h.map((v, i) => v - v1[i])), 13, 1),
      sma(h.map((v, i) => Math.min(v - v1[i], 0)), 10, 1));
    const v31 = ema(v21, 10);
    const v41 = hhv(h, 33);
    const v51 = ema(h.map((v, i) => v >= v41[i] ? v31[i] : 0), 3);
    const v51ref = ref(v51, 1), v51hh = hhv(v51, 10);
    const s3 = v51.map((v, i) => v > v51ref[i] && v === v51hh[i]);
    const crossUp = cross(base91, cd);
    const s4 = cd.map((v, i) => v < od[i] && crossUp[i]);
    const s5 = a6.map(v => v >= 12);

    const lc = ref(c, 1);
    const rsi6 = div(sma(c.map((v, i) => Math.max(v - lc[i], 0)), 6, 1),
      sma(abs(c.map((v, i) => v - lc[i])), 6, 1), 1e-6).map(v => v * 100);
    const llC = llv(c, 250), hhC = hhv(c, 250);
    const pos = div(c.map((v, i) => v - llC[i]),
      c.map((v, i) => hhC[i] - llC[i]), 1e-9);

    const bs = c.map((v, i) => ((b1[i] ? 1 : 0) + (b2[i] ? 1 : 0) + (b3[i] ? 1 : 0) +
      (b4[i] ? 1 : 0) + (b5[i] ? 1 : 0) + (b6[i] ? 1 : 0)) * 16.67);
    const ss = c.map((v, i) => ((s1[i] ? 1 : 0) + (s2[i] ? 1 : 0) + (s3[i] ? 1 : 0) +
      (s4[i] ? 1 : 0) + (s5[i] ? 1 : 0)) * 20);

    const buySig = c.map((v, i) => bs[i] > s2cfg.strength_thr && dt[i] &&
      rsi6[i] < s2cfg.rsi_lt && pos[i] <= s2cfg.pos_low && pos[i] <= s2cfg.pos_deep);
    const sellSig = c.map((v, i) => ss[i] > s2cfg.strength_thr && jc[i]);

    const dist = barslast(buySig).map(v => Math.min(v, 500));
    const lastPx = c.map((v, i) => (dist[i] >= 0 && dist[i] <= i) ? c[i - Math.round(dist[i])] : NaN);
    const cheaper = c.map((v, i) => v < lastPx[i] * 0.97);
    const backup = c.map((v, i) => (dt[i] || jbIn[i]) && cheaper[i] && dist[i] >= 3 && pos[i] <= s2cfg.pos_low);
    const grp2 = buySig.map((v, i) => v && (jbIn[i] || backup[i]));
    const grp1 = buySig.map((v, i) => v && !grp2[i]);
    const eBuy = edges(grp1);
    const eBackup = edges(backup.map((x, j) => x && !buySig[j]));
    const eGrp2 = edges(grp2);
    const eBuy2 = grp2.map((v, i) => (eGrp2[i] || eBackup[i]) && !eBuy[i]);
    const sell2 = sellSig.map((v, i) => v && jbOut[i]);
    const sell1 = sellSig.map((v, i) => v && !sell2[i]);
    return {
      bs, ss, rsi6, pos, buyRail, sellRail, dt, jbIn, jc, jbOut,
      eBuy, eBuy2, eSell: edges(sell1), eSell2: edges(sell2),
    };
  }

  /* ---------------- 月线闸门（与 engine.py 同规则：有多少算多少） ---------------- */
  function monthlyGate(dates, closes, cfg, monthlyTime) {
    const g = cfg.gate, partial = isPartialLast(dates, "M");
    const confN = closes.length - (partial ? 1 : 0);
    const needN = g.ma_n, wantBack = g.slope_months, eps = g.slope_eps;
    if (confN < 3) {
      return { dir: "数据不足", ma12: null, slopePct: null, veto: false, status: "insufficient",
        maN: 0, slopeBars: 0, short: true,
        text: "月线只有 " + Math.max(confN, 0) + " 根（不足 3 根），算不出方向；不否决买点，仓位档照给（样本不足）",
        partial, ma12Series: nan(closes.length), bars: confN };
    }
    const maN = Math.min(needN, confN - 1);          // 至少留 2 个 MA 点
    const m = ma(closes.slice(0, confN), maN);
    const i = confN - 1;
    const back = Math.min(wantBack, confN - maN);     // 可用 MA 点数 - 1
    const anchor = back > 0 ? m[i - back] : NaN;
    const slope = (back > 0 && isNum(anchor)) ? (m[i] / anchor - 1) * 100 : null;
    const short = maN !== needN || back !== wantBack;
    const label = "MA" + maN;
    let dir, veto, status, text, slopeVal = slope;
    if (slope === null) {
      dir = "数据不足"; veto = false; status = "insufficient";
      text = "月线可用 " + confN + " 根，" + label + " 只有 1 个点，算不出斜率；不否决买点（样本不足）";
    } else {
      dir = slope > eps ? "向上" : slope < -eps ? "向下" : "走平";
      veto = dir === "向下";
      status = veto ? "vetoed" : "passed";
      text = "月线 " + label + " " + m[i].toFixed(3) + "，近 " + back + " 个月 " +
        (slope > 0 ? "+" : "") + slope.toFixed(1) + "% → " + dir +
        (veto ? "：周线买点降为观察" : "：不否决周线买点");
      if (short) text += "（样本短：月线 " + confN + " 根，斜率按 " + back + " 个月）";
    }
    const series = nan(closes.length);
    for (let k = 0; k < confN; k++) series[k] = m[k];
    return { dir, ma12: isNum(m[i]) ? +m[i].toFixed(4) : null,
      slopePct: slopeVal === null ? null : +slopeVal.toFixed(2),
      veto, status, text, maN, slopeBars: back, short,
      partial, ma12Series: series, bars: confN };
  }

  function round(v, n) {
    if (!isNum(v)) return null;
    const p = Math.pow(10, n == null ? 4 : n);
    return Math.round(v * p) / p;
  }

  /* ---------------- 单只标的 ---------------- */
  function analyze(code, name, wRows, mRows, cfg, nowIso) {
    if (wRows.length < 3) {
      return { item: { code, name, status: "insufficient",
        reason: "周线只有 " + wRows.length + " 根（至少 3 根才能算主力线），暂不出信号" }, rows: [] };
    }
    const dates = wRows.map(r => r[0]);
    const o = wRows.map(r => r[1]), c = wRows.map(r => r[2]);
    const h = wRows.map(r => r[3]), l = wRows.map(r => r[4]);
    const n = dates.length;
    const partialW = isPartialLast(dates, "W");
    const confW = new Array(n).fill(true);
    if (partialW) confW[n - 1] = false;
    const wTime = partialW ? nowIso : barTime(dates[n - 1]);

    const main = mainSeries(o, h, l, c);
    const mtm = c.map((v, i) => v - (c[i - 2] !== undefined ? c[i - 2] : NaN));
    const zl = div(ema(ema(mtm, 9), 9), ema(ema(abs(mtm), 9), 9), 1e-9).map(v => v * 100);
    const sub = sub2Series(o, h, l, c, zl, cfg);

    const mdates = mRows.map(r => r[0]);
    const gate = monthlyGate(mdates, mRows.map(r => r[2]), cfg);

    const chart = cfg.chart || { weekly_bars: 96, monthly_bars: 60 };
    const start = Math.max(0, n - chart.weekly_bars);
    const marks = { main: [], sub1: [], sub2: [] };
    const events = [];
    const bt = i => (i === n - 1 && partialW) ? wTime : barTime(dates[i]);

    function add(i, side, word, strength, set, reason) {
      const conf = !!confW[i];
      const m = { i, side, word, strength, confirmed: conf, barTime: bt(i) };
      marks[set].push(m);
      if (set !== "main") events.push(Object.assign({ indicator:
        set === "sub1" ? "tdx_sub1_event" : "tdx_sub2_event" }, m, { reason }));
    }
    const eJbIn = edges(sub.jbIn);
    const eDt = edges(sub.dt.map((v, j) => v && !sub.jbIn[j]));
    const eJc = edges(sub.jc.map((v, j) => v && !sub.jbOut[j]));
    const eJbOut = edges(sub.jbOut);
    for (let i = 0; i < n; i++) {
      const mstr = rail => Math.min(100, Math.abs(c[i] / rail - 1) * 2000);
      if (main.jbBuy[i]) add(i, "buy", "购", mstr(main.buy[i]), "main", "");
      else if (main.normalBuy[i]) add(i, "buy", "多", mstr(main.buy[i]), "main", "");
      if (main.normalSell[i]) add(i, "sell", "卖出", mstr(main.sell[i]), "main", "");
      if (main.nextKong[i]) add(i, "sell", "空", mstr(main.sell[i]), "main", "");

      if (eJbIn[i]) add(i, "buy", "买2", 75, "sub1", "周线主力线 zl=" + zl[i].toFixed(1) + " ≤ " + cfg.sub1.buy2);
      else if (eDt[i]) add(i, "buy", "定买", 60, "sub1", "周线主力线 zl=" + zl[i].toFixed(1) + " ≤ " + cfg.sub1.buy);
      if (eJc[i]) add(i, "sell", "定卖", 60, "sub1", "周线主力线 zl=" + zl[i].toFixed(1) + " ≥ " + cfg.sub1.sell);
      else if (eJbOut[i]) add(i, "sell", "卖2", 75, "sub1", "周线主力线 zl=" + zl[i].toFixed(1) + " ≥ " + cfg.sub1.sell2);

      if (sub.eBuy[i]) add(i, "buy", "买", 60, "sub2", "六维买强度 " + sub.bs[i].toFixed(1));
      else if (sub.eBuy2[i]) add(i, "buy", "倍买", 90, "sub2", "六维买强度 " + sub.bs[i].toFixed(1));
      if (sub.eSell[i]) add(i, "sell", "卖", 60, "sub2", "五维卖强度 " + sub.ss[i].toFixed(1));
      else if (sub.eSell2[i]) add(i, "sell", "倍卖", 90, "sub2", "五维卖强度 " + sub.ss[i].toFixed(1));
    }

    const lastConfirmed = partialW ? n - 2 : n - 1;
    const confEvents = events.filter(e => e.confirmed);
    let latest = null;
    // 同一根 K 线上多个指标同时成立时取先出现的（副图一优先），与 Python max 行为一致
    confEvents.forEach(e => { if (!latest || e.i > latest.i) latest = e; });
    const age = latest ? lastConfirmed - latest.i : null;
    const ttl = cfg.ttlBars || 4;
    const expired = latest ? age > ttl : false;
    const structure = (() => {
      const mc = marks.main.filter(m => m.confirmed);
      if (!mc.length) return null;
      const m = mc[mc.length - 1];
      return { word: m.word, side: m.side, barTime: m.barTime,
        lagWeeks: m.side === "buy" ? 15 : 9,
        text: "主图 " + m.word + "（结构，滞后 " + (m.side === "buy" ? 15 : 9) + " 周）" };
    })();

    let decision, signal = null;
    const why = [];
    if (!latest) {
      decision = { action: "无信号", band: null, tone: "hold", executable: false,
        reason: "近 4 周没有收盘确认的副图一/副图二信号，按「不动」处理。" };
    } else {
      const word = latest.word, side = latest.side, strength = latest.strength;
      why.push("周线 · " + (latest.indicator === "tdx_sub1_event" ? "副图一档位" : "副图二扳机") +
        "：" + word + "（强度 " + strength.toFixed(0) + "），" + latest.barTime.slice(0, 10) + " 收盘确认");
      why.push("月线 · " + (gate.status === "insufficient" ? gate.text :
        "MA" + (gate.maN || 12) + " " + (isNum(gate.ma12) ? gate.ma12.toFixed(3) : "—") +
        "，近 " + (gate.slopeBars || 3) + " 个月 " + (gate.slopePct > 0 ? "+" : "") +
        (isNum(gate.slopePct) ? gate.slopePct.toFixed(1) : "—") + "% → " + gate.dir +
        "（" + (gate.veto ? "否决买点" : "放行") + "）"));
      why.push("位置 · 收盘 " + c[lastConfirmed].toFixed(3) + "，买入轨 " +
        (isNum(main.buy[lastConfirmed]) ? main.buy[lastConfirmed].toFixed(3) : "—") + "、卖出轨 " +
        (isNum(main.sell[lastConfirmed]) ? main.sell[lastConfirmed].toFixed(3) : "—") + "（XMA32/XMA20 causal）");
      why.push("过滤 · RSI6 " + sub.rsi6[lastConfirmed].toFixed(1) + "、POS250 " +
        (isNum(sub.pos[lastConfirmed]) ? sub.pos[lastConfirmed].toFixed(2) : "—") + "（副图二三重过滤实际门槛 ≤0.10）");
      why.push("失效 · 再出现反向信号、或距本次买点超过 " + ttl + " 根周线即失效");
      if (expired) {
        decision = { action: "无新信号", band: null, tone: "hold", executable: false,
          reason: "最近一次周线" + word + "在 " + latest.barTime.slice(0, 10) + "，已过 " + age +
            " 根 K 线（有效期 " + ttl + " 根），不再执行。" };
      } else if (side === "buy") {
        if (gate.veto) {
          decision = { action: "观察", band: [0, 0], tone: "watch", executable: false,
            reason: "周线 " + word + " 成立，但" + gate.text + "；按规则不加仓。" };
        } else {
          const band = (word === "倍买" || word === "买2") ? [8, 12] : [4, 8];
          decision = { action: "建仓", band, tone: "buy", executable: true,
            reason: "周线 " + word + " 成立，月线不否决；单只 " + band[0] + "–" + band[1] + "%，分两笔。" };
        }
      } else {
        decision = { action: "减仓", band: [0, 2], tone: "sell", executable: true,
          reason: "周线 " + word + " 成立，月线方向不阻挡卖侧；减到 0–2%，跌破卖出轨清仓。" };
      }
      signal = { side, word, strength, barTime: latest.barTime, indicator: latest.indicator,
        ageBars: age, confirmed: true, expired: !!expired, reason: latest.reason };
    }
    if (latest && gate.veto) why.push("闸门 · 月线转平/向上后，本次观察才恢复为 4–8%");
    decision.why = why;
    const sample = {
      bars: n, confirmed: confW.filter(Boolean).length, standard: 60, short: n < 60,
      posWindow: Math.min(250, n), railBars: Math.max(0, n - 31),
      monthlyBars: gate.bars || 0, monthlyMa: gate.maN || 0, slopeBars: gate.slopeBars || 0,
    };
    if (sample.short) {
      decision.why.push("样本 · 周线只有 " + n + " 根（标准 60 根起）：主图轨线仅最近 " +
        sample.railBars + " 根、POS250 用上市以来 " + sample.posWindow + " 根分位、月线 " +
        sample.monthlyBars + " 根（" + (sample.slopeBars ? "斜率按 " + sample.slopeBars + " 个月" : "方向不可判") +
        "）；信号可靠性更低，仅供参照");
    }

    // 图表窗口
    const idx = [];
    for (let i = start; i < n; i++) idx.push(i);
    const weeklyPayload = {
      t: idx.map(i => dates[i]), o: idx.map(i => round(o[i])), h: idx.map(i => round(h[i])),
      l: idx.map(i => round(l[i])), c: idx.map(i => round(c[i])),
      buyRail: idx.map(i => round(main.buy[i])), sellRail: idx.map(i => round(main.sell[i])),
      partial: partialW, lastBarTime: wTime,
      lastConfirmedDate: dates[lastConfirmed], lastDate: dates[n - 1],
    };
    const mstart = Math.max(0, mdates.length - chart.monthly_bars);
    const midx = []; for (let i = mstart; i < mdates.length; i++) midx.push(i);
    const monthlyPayload = mdates.length ? {
      t: midx.map(i => mdates[i]), o: midx.map(i => round(mRows[i][1])),
      h: midx.map(i => round(mRows[i][3])), l: midx.map(i => round(mRows[i][4])),
      c: midx.map(i => round(mRows[i][2])),
      ma12: midx.map(i => round(gate.ma12Series[i])),
      partial: gate.partial, lastBarTime: gate.partial ? nowIso : barTime(mdates[mdates.length - 1]),
      lastConfirmedDate: gate.bars ? mdates[gate.bars - 1] : null, lastDate: mdates[mdates.length - 1],
    } : null;
    const sliceMarks = {};
    Object.keys(marks).forEach(k => {
      sliceMarks[k] = marks[k].filter(m => m.i >= start)
        .sort((a, b) => a.i - b.i)
        .map(m => Object.assign({}, m, { i: m.i - start }));
    });
    // 实时口径（与 engine.py 同口径）：把最后一根未收盘 K 线也算进去
    let liveEv = null;
    events.filter(e => e.indicator === "tdx_sub1_event" || e.indicator === "tdx_sub2_event")
      .forEach(e => {
        if (!liveEv || e.i > liveEv.i ||
            (e.i === liveEv.i && (e.strength > liveEv.strength ||
             (e.indicator === "tdx_sub1_event" && liveEv.indicator !== "tdx_sub1_event")))) liveEv = e;
      });
    let liveDecision = null, liveSignal = null;
    if (liveEv) {
      const ageL = (n - 1) - liveEv.i;
      const expL = ageL > ttl;
      const w = liveEv.word, sd = liveEv.side;
      liveSignal = { word: w, side: sd, strength: liveEv.strength, barTime: liveEv.barTime,
        indicator: liveEv.indicator, ageBars: ageL, expired: expL, state: expL ? "expired" : "fresh" };
      if (expL) {
        liveDecision = { action: "无新信号", band: null, tone: "hold", executable: false, reason: "已过有效期" };
      } else if (sd === "buy") {
        liveDecision = gate.veto
          ? { action: "观察", band: [0, 0], tone: "watch", executable: false, reason: "月线闸门否决" }
          : { action: "建仓", band: (w === "倍买" || w === "买2") ? [8, 12] : [4, 8],
              tone: "buy", executable: true, reason: "月线闸门放行" };
      } else {
        liveDecision = { action: "减仓", band: [0, 2], tone: "sell", executable: true, reason: "周线卖点" };
      }
    }

    // 盘中临时判断（与 engine.py 同口径）：最后一根未收盘上的信号只作提示
    const tentList = events.filter(e => !e.confirmed && e.i === n - 1);
    let tentative = null;
    if (tentList.length) {
      tentList.sort((a, b) => (a.indicator === "tdx_sub1_event" ? 0 : 1) -
        (b.indicator === "tdx_sub1_event" ? 0 : 1) || b.strength - a.strength);
      const e = tentList[0];
      tentative = {
        side: e.side, word: e.word, strength: Math.round(e.strength * 10) / 10,
        barTime: e.barTime, indicator: e.indicator,
        note: (e.side === "buy" && gate.veto) ? "盘中：月线向下，确认后仍会降为观察" : "盘中临时判断",
        veto: !!(e.side === "buy" && gate.veto),
      };
    }
    const item = {
      code, name, status: "ok", tentative, liveDecision, liveSignal,
      weekly: weeklyPayload, monthly: monthlyPayload, marks: sliceMarks,
      metrics: {
        barTime: bt(lastConfirmed), close: round(c[lastConfirmed]),
        zlMain: round(main.zl[lastConfirmed], 1), zlSub1: round(zl[lastConfirmed], 1),
        bs: round(sub.bs[lastConfirmed], 1), ss: round(sub.ss[lastConfirmed], 1),
        rsi6: round(sub.rsi6[lastConfirmed], 1), pos250: round(sub.pos[lastConfirmed], 2),
        railBuy: round(main.buy[lastConfirmed]), railSell: round(main.sell[lastConfirmed]),
        partialIgnored: partialW,
      },
      signal, structure, sample,
      gate: { dir: gate.dir, ma12: gate.ma12, slopePct: gate.slopePct,
        veto: gate.veto, status: gate.status, text: gate.text,
        maN: gate.maN, slopeBars: gate.slopeBars, short: gate.short },
      decision: Object.assign({}, decision, { why: decision.why || [] }),
      dataStale: false,
    };
    return { item, rows: [] };
  }

  /* ---------------- 取数 ---------------- */
  function prefixOf(code) { return "569".indexOf(code[0]) >= 0 ? "sh" : "sz"; }
  function parseKline(txt, symbol, period) {
    let j;
    try { j = JSON.parse(txt); } catch (e) {
      const a = txt.indexOf("{"), b = txt.lastIndexOf("}");
      if (a < 0 || b <= a) return [];
      try { j = JSON.parse(txt.slice(a, b + 1)); } catch (e2) { return []; }
    }
    const node = (j.data || {})[symbol] || {};
    const arr = node["qfq" + period] || node[period] || [];
    const out = [];
    arr.forEach(r => {
      if (r.length < 6) return;
      const row = [+r[1], +r[2], +r[3], +r[4]];
      if (row.some(v => !isFinite(v))) return;
      out.push([r[0]].concat(row));
    });
    out.sort((a, b) => a[0] < b[0] ? -1 : 1);
    return out;
  }
  async function fetchKline(code, period, count) {
    const symbol = prefixOf(code) + code;
    const url = API + "?param=" + symbol + "," + period + ",,," + count +
      ",qfq&_=" + Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return parseKline(await res.text(), symbol, period);
    } finally { clearTimeout(timer); }
  }
  async function fetchBoth(code) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const w = await fetchKline(code, "week", W_COUNT);
        const m = await fetchKline(code, "month", M_COUNT);
        if (w.length && m.length) return { w, m };
      } catch (e) { /* 重试一次 */ }
    }
    return null;
  }

  /* ---------------- 实时快照（腾讯 qt.gtimg.cn，失败退新浪 hq） ---------------- */
  function decodeText(buf) {
    try { return new TextDecoder("gbk").decode(buf); }
    catch (e) { return new TextDecoder("utf-8").decode(buf); }   // 数字字段是 ASCII，解不出中文也不影响
  }
  function parseSnapTencent(text) {
    const out = {};
    const re = /v_([a-z]{2}\d{6})="([^"]*)"/g;
    let m;
    while ((m = re.exec(text))) {
      const f = m[2].split("~");
      if (f.length < 35) continue;
      const price = +f[3];
      if (!isFinite(price) || price <= 0) continue;
      const t = String(f[30] || "");
      out[m[1].slice(2)] = {
        price, prevClose: +f[4], open: +f[5], high: +f[33], low: +f[34],
        changePct: +f[32], rawTime: t,
        date: t.length >= 8 ? t.slice(0, 4) + "-" + t.slice(4, 6) + "-" + t.slice(6, 8) : "",
        clock: t.length >= 14 ? t.slice(8, 10) + ":" + t.slice(10, 12) + ":" + t.slice(12, 14) : "",
      };
    }
    return out;
  }
  function parseSnapSina(text) {
    const out = {};
    const re = /hq_str_([a-z]{2}\d{6})="([^"]*)"/g;
    let m;
    while ((m = re.exec(text))) {
      const f = m[2].split(",");
      if (f.length < 32) continue;
      const price = +f[3];
      if (!isFinite(price) || price <= 0) continue;
      out[m[1].slice(2)] = {
        price, prevClose: +f[2], open: +f[1], high: +f[4], low: +f[5],
        changePct: +f[2] ? (price / +f[2] - 1) * 100 : null,
        date: String(f[30] || ""), clock: String(f[31] || ""),
      };
    }
    return out;
  }
  async function getBuf(url, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms || 12000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.arrayBuffer();
    } finally { clearTimeout(timer); }
  }
  async function snapTencent(codes) {
    const syms = codes.map(c => prefixOf(c) + c);
    const buf = await getBuf(SNAP_API + syms.join(",") + "&_=" + Date.now());
    const map = parseSnapTencent(decodeText(buf));
    if (!Object.keys(map).length) throw new Error("快照为空");
    return map;
  }
  async function snapSina(codes) {
    const syms = codes.map(c => prefixOf(c) + c);
    const buf = await getBuf(SINA_HQ + syms.join(","));
    const map = parseSnapSina(decodeText(buf));
    if (!Object.keys(map).length) throw new Error("返回为空或被跨域拦截");
    return map;
  }

  /* 只把最新价并进“本周”那根周线：收盘价换成快照价，最高/最低取并集。
   * 返回 false 表示这根本周 K 线还没取到（例如周一开盘前），交给全量日线处理。 */
  function mergePrice(rows, s) {
    const n = rows.length;
    if (!n) return "没有周线";
    const last = rows[n - 1];
    if (!s || !isNum(s.price) || s.price <= 0) return "快照价无效";
    if (weekStart(last[0]) !== weekStart(bjToday())) return "周线还没到本周";
    if (s.date && s.date < last[0]) return "快照日期早于最后一根";
    const r = last.slice();
    r[2] = s.price;
    if (isNum(s.high) && s.high > 0) r[3] = Math.max(r[3], s.high);
    if (isNum(s.low) && s.low > 0) r[4] = Math.min(r[4], s.low);
    rows[n - 1] = r;
    return "";
  }

  function needFull(maxAgeMs) {
    if (!Object.keys(BARS).length) return "还没取到周线/月线";
    if (Date.now() - FULL_AT > (maxAgeMs || 30 * 60000)) return "日线超过 " + Math.round((maxAgeMs || 30 * 60000) / 60000) + " 分钟";
    const c0 = Object.keys(BARS)[0];
    const w = (BARS[c0] || {}).w || [];
    if (w.length && weekStart(w[w.length - 1][0]) !== weekStart(bjToday()) && isOpenNow()
        && Date.now() - FULL_AT > 120000)
      return "本周 K 线还没取到";
    return "";
  }

  /* 快照轮：只改最后一根 + 用同一套 analyze 重算，结论/清单/闸门口径与全量完全一致 */
  async function refreshSnapshot(base, opts) {
    opts = opts || {};
    const cfg = base.meta.config;
    const codes = opts.codes || base.order.slice();
    const nowIso = bjNowIso();
    let snap, source;
    const errs = [];
    try {
      snap = await snapTencent(codes);
      source = "腾讯快照";
    } catch (e) {
      errs.push("腾讯快照失败（" + (e.message || e) + "）");
      try {
        snap = await snapSina(codes);
        source = "新浪备用";
      } catch (e2) {
        errs.push("新浪备用失败（" + (e2.message || e2) + "）");
        throw new Error(errs.join("；"));
      }
    }
    const items = {}, failed = [], skipped = [];
    let done = 0;
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      const old = base.items[code] || {};
      const bars = BARS[code];
      const s = snap[code];
      let keepNote = "";
      if (!bars) keepNote = "本轮没有日线底稿";
      else if (!s) keepNote = "快照没有这只";
      else keepNote = mergePrice(bars.w, s);
      let item = null;
      if (!keepNote) {
        try {
          item = analyze(code, old.name || code, bars.w, bars.m, cfg, nowIso).item;
          item.live = { price: s.price, at: nowIso, clock: s.clock || bjNowIso().slice(11, 19),
            source, changePct: isNum(s.changePct) ? s.changePct : null,
            date: s.date || bjToday() };
        } catch (e) { item = null; keepNote = "重算失败"; }
      }
      if (item) items[code] = item;
      else {
        items[code] = Object.assign({}, old, { liveStale: true,
          fetchNote: keepNote + "，沿用上一份" });
        if (keepNote === "快照没有这只" || keepNote === "重算失败") failed.push(code);
        else skipped.push(code);
      }
      done++;
      if (opts.onProgress && (done % 4 === 0 || done === codes.length))
        opts.onProgress(done, codes.length, failed.length);
      if (done % 6 === 0) await new Promise(r => setTimeout(r, 0));   // 让出主线程，别卡住滚动
    }
    const okN = codes.length - failed.length - skipped.length;
    if (!okN) throw new Error(skipped.length
      ? "本周 K 线还没生成，快照价暂未并入（等日线更新）"
      : "本轮没有任何一只可用");
    const partialBar = Object.keys(items).some(c => ((items[c].weekly || {}).partial));
    const meta = Object.assign({}, base.meta, {
      source: source === "新浪备用" ? "sina:hq@browser" : "tencent:qt@browser",
      sourceLabel: source === "新浪备用"
        ? "新浪 hq 快照 · 浏览器内重算"
        : "腾讯实时快照 qt.gtimg.cn · 浏览器内重算",
      snapshotAt: nowIso,
      snapshotSource: source,
      snapshot: { at: nowIso, source, ok: okN, failed, skipped },
      mode: partialBar ? "intraday" : "close",
      bars: Object.assign({}, base.meta.bars, { weeklyLast: nowIso }),
    });
    const order = Object.keys(items).sort((a, b) => {
      const ka = rankKey(items[a]), kb = rankKey(items[b]);
      for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
      return 0;
    });
    return { meta, order, items };
  }

  function rankKey(it) {
    if (it.status !== "ok") return [4, 0, 0, it.code];
    const order = { buy: 0, watch: 1, sell: 2, hold: 3 };
    const tone = it.decision.tone;
    return [order[tone] == null ? 3 : order[tone], 0,
      -((it.signal && it.signal.strength) || 0), it.code];
  }

  async function refresh(base, opts) {
    opts = opts || {};
    const cfg = base.meta.config;
    const codes = opts.codes || base.order.slice();
    const total = codes.length, results = {};
    let done = 0, failed = [];
    const nowIso = bjNowIso();
    const queue = codes.slice();
    async function worker() {
      while (queue.length) {
        const code = queue.shift();
        const name = (base.items[code] || {}).name || code;
        const got = await fetchBoth(code);
        if (got) {
          BARS[code] = { w: got.w, m: got.m, at: nowIso };
          try {
            results[code] = analyze(code, name, got.w, got.m, cfg, nowIso).item;
          } catch (e) { failed.push(code); }
        } else failed.push(code);
        done++;
        if (opts.onProgress) opts.onProgress(done, total, failed.length);
      }
    }
    const workers = [];
    for (let i = 0; i < 5; i++) workers.push(worker());
    await Promise.all(workers);
    if (Object.keys(BARS).length) FULL_AT = Date.now();

    const items = {};
    base.order.forEach(code => {
      if (results[code]) { items[code] = results[code]; }
      else if (base.items[code]) {
        items[code] = Object.assign({}, base.items[code], { dataStale: true,
          fetchNote: "本次取数失败，沿用上一版" });
        failed.push(code);
      }
    });
    const order = Object.keys(items).sort((a, b) => {
      const ka = rankKey(items[a]), kb = rankKey(items[b]);
      for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
      return 0;
    });
    const wLast = items[order[0]] && items[order[0]].weekly && items[order[0]].weekly.lastBarTime;
    let weeklyLast = null, weeklyConf = null, monthlyConf = null;
    Object.values(items).forEach(it => {
      if (it.weekly) {
        if (!weeklyLast || it.weekly.lastBarTime > weeklyLast) weeklyLast = it.weekly.lastBarTime;
        const wc = it.weekly.lastConfirmedDate;
        if (wc && (!weeklyConf || wc > weeklyConf)) weeklyConf = wc;
      }
      if (it.monthly && it.monthly.lastConfirmedDate) {
        const mc = it.monthly.lastConfirmedDate;
        if (!monthlyConf || mc > monthlyConf) monthlyConf = mc;
      }
    });
    const okCount = Object.keys(items).filter(c => !items[c].dataStale && items[c].status === "ok").length;
    const anyPartial = Object.values(items).some(it => (it.weekly || {}).partial);
    const meta = Object.assign({}, base.meta, {
      generated_at: nowIso,
      source: "tencent:ifzq:qfq@browser",
      sourceLabel: "腾讯 ifzq 前复权 · 浏览器内重算",
      status: (failed.length || Object.values(items).some(i => i.dataStale)) ? "partial" : "ok",
      mode: anyPartial ? "intraday" : "close",
      lastLiveAt: nowIso,
      bars: { weeklyLast, weeklyConfirmed: weeklyConf, monthlyConfirmed: monthlyConf },
      fetch: { ok: okCount, staleCodes: Object.keys(items).filter(c => items[c].dataStale),
        failed: [], minOk: base.meta.fetch.minOk },
    });
    return { meta, order, items };
  }

  window.WB_LIVE = {
    refresh, refreshSnapshot, analyze, bjNowIso, bjClock, isOpenNow, needFull,
    hasBars: () => Object.keys(BARS).length > 0,
    barsAt: () => FULL_AT,
  };
})();
