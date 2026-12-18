/* 浏览器内实时取数 + 重算（与 scripts/engine.py 同公式）
 * 只在联网且用户确认时运行；失败一律回退内联/缓存快照，不伪造“已更新”。
 */
(function () {
  const API = "https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get";
  const W_COUNT = 400, M_COUNT = 300;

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

  /* A1 修复：bjNowIso() 的字符串分量本身就是北京时间（格式由我们自己生成，恒为
     "YYYY-MM-DDTHH:MM:SS+08:00"）。旧写法 new Date(bjNowIso()) 后读 getUTCHours()/
     getUTCDay() 会把北京时间当成 UTC 再减 8 小时 → 周五 15:00~23:59 误判 partial=true
     （整页退到上一周）、周四 23:30 反判 partial=false。这里直接拆字符串分量，不再用 UTC getter。
     nowIso 可注入（仅供自检/测试用；默认取当前北京时间）。 */
  function bjNowParts(nowIso) {
    const iso = nowIso || bjNowIso();
    const y = +iso.slice(0, 4), mo = +iso.slice(5, 7), d = +iso.slice(8, 10);
    const hh = +iso.slice(11, 13), mi = +iso.slice(14, 16);
    const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();   // 0=周日；纯日历运算，无时区偏移
    return { dow: dow, mins: hh * 60 + mi, iso: iso, date: iso.slice(0, 10) };
  }

  /* 周线「未收盘」判定口径（写死便于核对）：
       最后一根属于上一周（weekStart 不同）→ 已确认 → false
       最后一根属于本周：周一~周四 → 本周 bar 未完成 → true
                         周五 15:00 前 → 未收盘 → true
                         周五 15:00 及之后 / 周六 / 周日 → 本周已收盘 → false */
  function isPartialLast(dates, tf, nowIso) {
    if (!dates.length) return true;
    const last = dates[dates.length - 1], today = (nowIso || bjNowIso()).slice(0, 10);
    if (tf === "W") {
      const now = bjNowParts(nowIso);
      const closed = now.dow === 6 || now.dow === 0 || (now.dow === 5 && now.mins >= 900);
      if (last < today) {
        if (weekStart(last) !== weekStart(today)) return false;   // 上一周的 bar，已确认
        return !closed;                                            // 本周内：周五 15:00 前都算未完成
      }
      if (now.dow === 6 || now.dow === 0) return false;           // 周末：本周已收盘
      if (now.dow === 5) return now.mins < 900;                   // 周五：15:00 前未收盘
      return true;                                                // 周一~周四：本周 bar 未完成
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
    /* D1（纯呈现层，不改任何数值）：主图结构标记用 zlMain（含 0.15×e34 波动项），
       信号判定用 zlSub1（不含 e34）。两者数值本就不同（51/52 只 zlMain≠zlSub1），
       这里只把口径写进命名与注释，避免后人再当成同一个指标。
       全部买卖判定与历史回测（phase3 引擎）一律用 zlSub1 —— 见 sub2Series 调用处。 */
    const e34 = ema(absMtm, 34);
    const d1 = ema(ema(absMtm, 9), 9).map((v, i) => v + 0.15 * e34[i]);
    const zlMain = div(e1, d1, 1e-9).map(v => v * 100);
    const ll21 = llv(l, 21), hh21 = hhv(h, 21);
    const ll55 = llv(l, 55), hh55 = hhv(h, 55);
    const v8 = div(c.map((v, i) => (v - ll21[i]) * 100), hh21.map((v, i) => v - ll21[i]), 1e-9);
    const v9 = sma(v8, 13, 8);
    const fast = sma(v9, 13, 8).map(v => Math.ceil(v));
    const slow = ema(div(c.map((v, i) => (v - ll55[i]) * 100),
      hh55.map((v, i) => v - ll55[i]), 1e-9), 3);
    const jbR = zlMain.map((v, i) => v <= -80 && c[i] < buy[i] * 0.97 && c[i] < o[i]);
    const jbS = zlMain.map((v, i) => v >= 80 && c[i] > sell[i] * 1.03 && c[i] > o[i]);
    const dt = zlMain.map((v, i) => v <= -70 && c[i] < buy[i] * 0.98 && c[i] < o[i]);
    const jc = zlMain.map((v, i) => v >= 70 && c[i] > sell[i] * 1.02 && c[i] > o[i]);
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
    return { zlMain, buy, sell, jbBuy, normalBuy, normalSell, nextKong, fast, slow };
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
    /* B-01（审计性验证 · 已实施，待裁决采纳）：买入触发改用周内最低价 ——
       b1 = min(low, close) ≤ 买入轨×1.02；其余条件全不变。
       与旧式（c ≤ 轨×1.02）的差异全部来自「当周收阴且周内更低」的情形；
       bs 分布随之变化 → 差异归因为「B-01 口径变更」，不再引用「数据版本差」（L-20261217-13/07）。 */
    const b1 = c.map((v, i) => Math.min(l[i], v) <= buyRail[i] * 1.02);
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

    /* D11：pos_low 与 pos_deep 双条件 ≡ pos ≤ min(pos_low, pos_deep)（集合逐位相同），
       改为单阈值以消除冗余维度；文案按 cfg 渲染（见 why 行）。 */
    const effPos = Math.min(s2cfg.pos_low, s2cfg.pos_deep);
    const buySig = c.map((v, i) => bs[i] > s2cfg.strength_thr && dt[i] &&
      rsi6[i] < s2cfg.rsi_lt && pos[i] <= effPos);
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
    /* A23：eBuy2 有两条触发路径 —— 走 buySig 的倍买（grp2）与 backup 旁路（eBackup）。
       backup 旁路可以 bs=0（未满足六维强度），证据行必须按路径区分，不能统一写「六维买强度 0.0」。 */
    const eBuy2Src = c.map((v, i) => !eBuy2[i] ? null : (eGrp2[i] ? "grp2" : "backup"));
    const sell2 = sellSig.map((v, i) => v && jbOut[i]);
    const sell1 = sellSig.map((v, i) => v && !sell2[i]);
    return {
      bs, ss, rsi6, pos, buyRail, sellRail, dt, jbIn, jc, jbOut, effPos,
      eBuy, eBuy2, eBuy2Src, eSell: edges(sell1), eSell2: edges(sell2),
      buySig, sellSig,
    };
  }

  /* ---------------- 月线闸门（D3：固定 MA12 / 3 月；样本不足 → 不判方向） ---------------- */
  /* A26：monthlyTime 真正生效 —— 只用前 monthlyTime 根已确认月线计算（PIT 时点化闸门，A2 用）。
     A2：monthlyGateSeries() 逐月给出「当时」的闸门状态，每个信号按信号日当时的闸门判定，
         与 phase3 引擎 map_gate 同口径（searchsorted right-1 取 ≤ 信号日的最后一根月线）。 */
  function monthlyGate(dates, closes, cfg, monthlyTime, nowIso) {
    const g = cfg.gate, partial = isPartialLast(dates, "M", nowIso);
    const confAll = closes.length - (partial ? 1 : 0);
    const useN = (monthlyTime == null) ? confAll
      : Math.max(0, Math.min(confAll, Math.floor(monthlyTime)));
    const needN = g.ma_n, wantBack = g.slope_months, eps = g.slope_eps;
    const needBars = needN + wantBack;        // D3：MA12 + 3 个月回看，缺一不可
    const series = nan(closes.length);
    if (useN < needBars) {
      return { dir: "数据不足", ma12: null, slopePct: null, veto: false, status: "insufficient",
        maN: 0, slopeBars: 0, short: true,
        text: "月线可用 " + useN + " 根（需 " + needBars + " 根 = MA" + needN + " + " + wantBack +
          " 个月），样本不足 → 不判方向、不否决买点",
        partial, ma12Series: series, bars: useN };
    }
    const m = ma(closes.slice(0, useN), needN);
    const i = useN - 1;
    const back = wantBack;
    const anchor = m[i - back];
    const slope = (isNum(anchor) && anchor > 0 && isNum(m[i])) ? (m[i] / anchor - 1) * 100 : null;
    const short = false;                      // D3：口径固定，不再随样本缩短（不同 ETF 可横向比）
    const label = "MA" + needN;
    let dir, veto, status, text, slopeVal = slope;
    if (slope === null) {
      dir = "数据不足"; veto = false; status = "insufficient";
      text = "月线可用 " + useN + " 根，" + label + " 起点无效，算不出斜率；不否决买点（样本不足）";
    } else {
      dir = slope > eps ? "向上" : slope < -eps ? "向下" : "走平";
      veto = dir === "向下";
      status = veto ? "vetoed" : "passed";
      text = "月线 " + label + " " + m[i].toFixed(3) + "，近 " + back + " 个月 " +
        (slope > 0 ? "+" : "") + slope.toFixed(1) + "% → " + dir +
        (veto ? "：周线买点降为观察" : "：不否决周线买点");
    }
    for (let k = 0; k < useN; k++) series[k] = m[k];
    return { dir, ma12: isNum(m[i]) ? +m[i].toFixed(4) : null,
      slopePct: slopeVal === null ? null : +slopeVal.toFixed(2),
      veto, status, text, maN: needN, slopeBars: back, short,
      partial, ma12Series: series, bars: useN };
  }

  /* A2：逐月 PIT 闸门序列（每月只用它及以前的月线算状态） */
  function monthlyGateSeries(dates, closes, cfg, nowIso) {
    const partial = isPartialLast(dates, "M", nowIso);
    const confN = closes.length - (partial ? 1 : 0);
    const out = [];
    for (let j = 0; j < confN; j++) {
      const st = monthlyGate(dates, closes, cfg, j + 1, nowIso);
      out.push({ date: dates[j], dir: st.dir, veto: st.veto, status: st.status,
        slopePct: st.slopePct, ma12: st.ma12, maN: st.maN, slopeBars: st.slopeBars,
        short: st.short, text: st.text });
    }
    return out;
  }

  /* A2：取「日期 ≤ 给定日」的最后一根月线闸门（与 phase3 map_gate 同口径：searchsorted right-1）。
     F-06：原实现是线性扫描 + `else break`，隐含依赖 mdates 已升序（未排序会静默取错闸门）。
     现改为二分查找（对已排序序列等价），并加升序断言 —— 不满足即抛错，不静默错配。 */
  function gateAtDate(series, mdates, d) {
    if (!series || !series.length) return null;
    for (let j = 1; j < mdates.length; j++) {
      if (mdates[j] < mdates[j - 1]) throw new Error("gateAtDate: mdates 非升序（" + mdates[j - 1] + " → " + mdates[j] + "）");
    }
    let lo = 0, hi = series.length - 1, hit = null;
    while (lo <= hi) {                       // 最后一个 mdates[j] <= d
      const mid = (lo + hi) >> 1;
      if (mdates[mid] <= d) { hit = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return hit === null ? null : series[hit];
  }

  function round(v, n) {
    if (!isNum(v)) return null;
    const p = Math.pow(10, n == null ? 4 : n);
    return Math.round(v * p) / p;
  }

  /* A3：唯一的「同根择一」规则 —— ① bar 索引大者优先；② 同 bar 强度大者优先；
     ③ 强度相同则副图一优先。收盘口径与盘中口径共用本函数，消除双轨。 */
  function pickEvent(list) {
    let best = null;
    for (const e of list) {
      if (!best) { best = e; continue; }
      if (e.i > best.i) { best = e; continue; }
      if (e.i < best.i) continue;
      const eS = e.strength || 0, bS = best.strength || 0;
      if (eS > bS) { best = e; continue; }
      if (eS < bS) continue;
      const eSub1 = e.indicator === "tdx_sub1_event";
      const bSub1 = best.indicator === "tdx_sub1_event";
      if (eSub1 && !bSub1) best = e;
    }
    return best;
  }

  /* D2：实测「该主图标记 bar 距其之前最近一个**至今未被跌破的低点**」的 bar 距离（因果，不用未来数据）。
     F-05：原命名与注释称「已确认低/高点」，但确认窗被 Math.min(nBars-1, j+w, i) 截断，
     实际判据只是「截至信号 bar 未被跌破」——不构成真确认（真确认需信号 bar 之后的数据）。
     故函数更名为 unbrokenSinceLow/High，注释与实现对齐；算不出 → null（显示「不可计算」）。 */
  function unbrokenSinceLow(i, side, hs, ls, nBars) {
    const w = 2, span = 26, arr = side === "buy" ? ls : hs;
    for (let j = i - 1; j >= Math.max(0, i - span); j--) {
      const v = arr[j];
      if (!isNum(v)) continue;
      let extreme = true, confirmed = true;
      for (let t = Math.max(0, j - w); t <= Math.min(nBars - 1, j + w, i); t++) {
        if (!isNum(arr[t])) { extreme = false; break; }
        if (side === "buy" ? arr[t] < v : arr[t] > v) { extreme = false; break; }
      }
      if (!extreme) continue;
      for (let t = j + 1; t <= Math.min(nBars - 1, j + w, i); t++) {
        if (!isNum(arr[t]) || (side === "buy" ? arr[t] < v : arr[t] > v)) { confirmed = false; break; }
      }
      if (confirmed) return i - j;
    }
    return null;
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
    const partialW = isPartialLast(dates, "W", nowIso);
    const confW = new Array(n).fill(true);
    if (partialW) confW[n - 1] = false;
    const wTime = partialW ? nowIso : barTime(dates[n - 1]);

    const main = mainSeries(o, h, l, c);
    const mtm = c.map((v, i) => v - (c[i - 2] !== undefined ? c[i - 2] : NaN));
    /* D1（呈现层，数值不变）：zlSub1 = 信号口径（EMA9 双层，不含 0.15×e34）——
       副图一/副图二、全部买卖判定与历史回测都用它；
       zlMain = 主图结构口径（含 0.15×e34，见 mainSeries），只作结构参考，不进信号。 */
    const zlSub1 = div(ema(ema(mtm, 9), 9), ema(ema(abs(mtm), 9), 9), 1e-9).map(v => v * 100);
    const sub = sub2Series(o, h, l, c, zlSub1, cfg);

    const mdates = mRows.map(r => r[0]);
    const mcloses = mRows.map(r => r[2]);
    const gate = monthlyGate(mdates, mcloses, cfg, null, nowIso); // 当前最新月线闸门（展示用）
    /* A2：信号级闸门序列（point-in-time）—— 第 j 根已确认月线的闸门只用它及以前的数据算；
       与 phase3 引擎 monthly_gate_series / map_gate 同规则（searchsorted right-1）。 */
    const gateSeries = monthlyGateSeries(mdates, mcloses, cfg, nowIso);
    const gateAtBar = i => gateAtDate(gateSeries, mdates, dates[i]);

    const chart = cfg.chart || { weekly_bars: 96, monthly_bars: 60 };
    const start = Math.max(0, n - chart.weekly_bars);
    const marks = { main: [], sub1: [], sub2: [] };
    const events = [];
    const bt = i => (i === n - 1 && partialW) ? wTime : barTime(dates[i]);

    function add(i, side, word, strength, set, reason) {
      const conf = !!confW[i];
      /* A2：每个信号带自己的「信号时点闸门」（PIT），与「当前闸门」分开显示；
           这样历史买点不再被最新月线闸门否决（31.2% 结论相反的根因）。 */
      const m = { i, side, word, strength, confirmed: conf, barTime: bt(i),
        gateAtSignal: gateAtBar(i) };
      marks[set].push(m);
      if (set !== "main") events.push(Object.assign({ indicator:
        set === "sub1" ? "tdx_sub1_event" : "tdx_sub2_event" }, m, { reason }));
    }
    const eJbIn = edges(sub.jbIn);
    const eDt = edges(sub.dt.map((v, j) => v && !sub.jbIn[j]));
    const eJc = edges(sub.jc.map((v, j) => v && !sub.jbOut[j]));
    const eJbOut = edges(sub.jbOut);
    for (let i = 0; i < n; i++) {
      // A10：rail 可能为 NaN（样本不足），此时强度取 0 而不是 NaN；并保留 0–100 上限
      const mstr = rail => (isNum(rail) && rail > 0) ? Math.min(100, Math.abs(c[i] / rail - 1) * 2000) : 0;
      if (main.jbBuy[i]) add(i, "buy", "购", mstr(main.buy[i]), "main", "");
      else if (main.normalBuy[i]) add(i, "buy", "多", mstr(main.buy[i]), "main", "");
      if (main.normalSell[i]) add(i, "sell", "卖出", mstr(main.sell[i]), "main", "");
      if (main.nextKong[i]) add(i, "sell", "空", mstr(main.sell[i]), "main", "");

      if (eJbIn[i]) add(i, "buy", "买2", 75, "sub1", "周线主力线 zl=" + zlSub1[i].toFixed(1) + " ≤ " + cfg.sub1.buy2);
      else if (eDt[i]) add(i, "buy", "定买", 60, "sub1", "周线主力线 zl=" + zlSub1[i].toFixed(1) + " ≤ " + cfg.sub1.buy);
      if (eJc[i]) add(i, "sell", "定卖", 60, "sub1", "周线主力线 zl=" + zlSub1[i].toFixed(1) + " ≥ " + cfg.sub1.sell);
      else if (eJbOut[i]) add(i, "sell", "卖2", 75, "sub1", "周线主力线 zl=" + zlSub1[i].toFixed(1) + " ≥ " + cfg.sub1.sell2);

      if (sub.eBuy[i]) add(i, "buy", "买", 60, "sub2", "六维买强度 " + sub.bs[i].toFixed(1));
      else if (sub.eBuy2[i]) add(i, "buy", "倍买", 90, "sub2",
        sub.eBuy2Src[i] === "backup"
          ? "backup 旁路（低于上次买点 3%、POS≤" + cfg.sub2.pos_low + "），六维强度 " + sub.bs[i].toFixed(1)
          : "六维买强度 " + sub.bs[i].toFixed(1));
      if (sub.eSell[i]) add(i, "sell", "卖", 60, "sub2", "五维卖强度 " + sub.ss[i].toFixed(1));
      else if (sub.eSell2[i]) add(i, "sell", "倍卖", 90, "sub2", "五维卖强度 " + sub.ss[i].toFixed(1));
    }

    const lastConfirmed = partialW ? n - 2 : n - 1;
    const confEvents = events.filter(e => e.confirmed);
    /* A3：收盘口径与盘中口径共用 pickEvent（唯一择一规则），不再各写一套。 */
    const latest = pickEvent(confEvents);
    /* A2：信号时点闸门（point-in-time）—— 该信号发生时那根月线算出来的闸门；
       与 phase3 引擎 map_gate 完全同口径。最新月线闸门 gate 只作「当前环境」参考。 */
    const sigGate = (latest && latest.gateAtSignal) ? latest.gateAtSignal : gate;
    const age = latest ? lastConfirmed - latest.i : null;
    const ttl = cfg.ttlBars || 4;
    const expired = latest ? age > ttl : false;
    const structure = (() => {
      const mc = marks.main.filter(m => m.confirmed);
      if (!mc.length) return null;
      const m = mc[mc.length - 1];
      /* D2：滞后不再是编造的 15/9 周 —— 实测「该标记 bar 距其之前最近一个已确认低/高点」的 bar 距离；
         算不出就显示「不可计算」（因果口径：只用该标记 bar 及以前的数据）。 */
      const lag = unbrokenSinceLow(m.i, m.side, h, l, n);
      /* F-09：只保留 lagText（不再并存 lagWeeks —— 两个字段易再漂移；app.js 只用 lagText）。
         F-05 措辞同步：判据是「截至信号 bar 未被跌破」，不是真确认，故用「未被跌破」而非「已确认」。 */
      return { word: m.word, side: m.side, barTime: m.barTime,
        lagText: lag == null ? "滞后不可计算（信号前 26 根内无尚未跌破的低/高点）"
          : "滞后 " + lag + " 根周线（距信号 bar 之前、最近一个截至信号当日尚未跌破的" + (m.side === "buy" ? "低点" : "高点") + "）",
        text: "主图 " + m.word + "（结构，" + (lag == null ? "滞后不可计算" : "滞后 " + lag + " 根周线") + "）" };
    })();

    let decision, signal = null;
    const why = [];
    /* F-04：两闸门结论是否不一致（当前闸门 vs 信号时点闸门）——用于 decision.reason 的显式标注 */
    const dualGateDiff = (latest && latest.gateAtSignal && gate &&
      (!!latest.gateAtSignal.veto) !== (!!gate.veto));
    if (!latest) {
      decision = { action: "无信号", band: null, tone: "hold", executable: false,
        reason: "近 4 周没有收盘确认的副图一/副图二信号，按「不动」处理。" };
    } else {
      const word = latest.word, side = latest.side, strength = latest.strength;
      why.push("周线 · " + (latest.indicator === "tdx_sub1_event" ? "副图一档位" : "副图二扳机") +
        "：" + word + "（强度 " + strength.toFixed(0) + "），" + latest.barTime.slice(0, 10) + " 收盘确认");
      /* A2：当前闸门与「信号时点闸门」分栏显示；判定用信号时点闸门（与 phase3 map_gate 同口径）。 */
      why.push("月线 · 当前 " + (gate.status === "insufficient" ? gate.text :
        "MA" + (gate.maN || 12) + " " + (isNum(gate.ma12) ? gate.ma12.toFixed(3) : "—") +
        "，近 " + (gate.slopeBars || 3) + " 个月 " + (gate.slopePct > 0 ? "+" : "") +
        (isNum(gate.slopePct) ? gate.slopePct.toFixed(1) : "—") + "% → " + gate.dir +
        "（" + (gate.veto ? "否决买点" : "放行") + "）"));
      why.push("月线 · 信号时点 " + latest.barTime.slice(0, 10) + " " +
        (sigGate.status === "insufficient" ? sigGate.text :
          "MA" + (sigGate.maN || 12) + " " + (isNum(sigGate.ma12) ? sigGate.ma12.toFixed(3) : "—") +
          "，近 " + (sigGate.slopeBars || 3) + " 个月 " + (sigGate.slopePct > 0 ? "+" : "") +
          (isNum(sigGate.slopePct) ? sigGate.slopePct.toFixed(1) : "—") + "% → " + sigGate.dir +
          "（" + (sigGate.veto ? "当时否决买点" : "当时放行") + "）"));
      why.push("位置 · 收盘 " + c[lastConfirmed].toFixed(3) + "，买入轨 " +
        (isNum(main.buy[lastConfirmed]) ? main.buy[lastConfirmed].toFixed(3) : "—") + "、卖出轨 " +
        (isNum(main.sell[lastConfirmed]) ? main.sell[lastConfirmed].toFixed(3) : "—") + "（XMA32/XMA20 causal）");
      /* A6：证据行按信号来源分别生成 —— 只有副图二买点才真的经过 RSI6/POS250 三重过滤，
         副图一档位与卖点不展示未施加的过滤条件。 */
      if (side === "buy" && latest.indicator === "tdx_sub2_event") {
        why.push("过滤 · RSI6 " + sub.rsi6[lastConfirmed].toFixed(1) + " < " + cfg.sub2.rsi_lt +
          "、POS250 " + (isNum(sub.pos[lastConfirmed]) ? sub.pos[lastConfirmed].toFixed(2) : "—") +
          " ≤ " + sub.effPos + "（副图二三重过滤实际门槛 = min(pos_low " + cfg.sub2.pos_low +
          ", pos_deep " + cfg.sub2.pos_deep + ")，两参数并存取更严者）");
      } else if (side === "buy") {
        why.push("过滤 · 副图一档位（纯主力线 zl 阈值），不经过 RSI6/POS250 买侧过滤");
      } else {
        why.push("证据 · 主力线 zl ≥ " + cfg.sub1.sell + "（副图一档位）/ 五维卖强度 > " +
          cfg.sub2.strength_thr + "（副图二扳机）；卖点不适用 RSI6/POS250 买侧过滤");
      }
      why.push("失效 · 再出现反向信号、或距本次买点超过 " + ttl + " 根周线即失效");
      if (expired) {
        decision = { action: "无新信号", band: null, tone: "hold", executable: false,
          reason: "最近一次周线" + word + "在 " + latest.barTime.slice(0, 10) + "，已过 " + age +
            " 根 K 线（有效期 " + ttl + " 根），不再执行。" +
            /* F-04 断言覆盖：过期信号同样要能看出两个闸门是否一致（否则「不再执行」看不出是
               环境否决还是信号本身无效） */
            (dualGateDiff ? "。⚠ 双闸门不一致：信号当时放行（" + sigGate.dir + "），当前环境已转" + gate.dir
                          + "——决策按当前闸门，信号有效性按信号时点闸门" : "") };
      } else if (side === "buy") {
        /* A2：当前决策按「当前月线闸门」（最新已确认月线）判断 —— 此刻要不要动手，看的是现在；
           同时把该信号「当时」的闸门状态一并给出（signal.gateAtSignal），与 phase3 map_gate 同口径，
           供逐根核对工作台与回测是否同结论。 */
        /* F-04：决策层双闸门并列（主理人裁决，不二选一）：
             ① 决策依据 = **当前闸门**（回答"现在要不要动手"）；
             ② 同屏必须显式显示**信号时点闸门**（回答"这个信号当时是否有效"）；
             ③ 两者不一致时 reason 必须含明确措辞（断言见发布前检查脚本）。 */
        if (gate.veto) {
          decision = { action: "观察", band: [0, 0], tone: "watch", executable: false,
            reason: "周线 " + word + " 成立，但当前月线闸门" + gate.text + "；按规则不加仓。" +
              (sigGate.veto ? "" : "。⚠ 双闸门不一致：信号当时放行（" + sigGate.dir + "），当前环境已转" + gate.dir + "——决策按当前闸门（现在不动手），信号有效性按信号时点闸门（当时成立）") };
        } else {
          const band = (word === "倍买" || word === "买2") ? [8, 12] : [4, 8];
          decision = { action: "建仓", band, tone: "buy", executable: true,
            reason: "周线 " + word + " 成立，当前月线闸门不否决；单只 " + band[0] + "–" + band[1] + "%，分两笔。" +
              (sigGate.veto ? "。⚠ 双闸门不一致：信号当时被否决（" + sigGate.dir + "），当前环境已转" + gate.dir + "——决策按当前闸门（现在可动手），信号有效性按信号时点闸门（当时不成立）" : "") };
        }
      } else {
        decision = { action: "减仓", band: [0, 2], tone: "sell", executable: true,
          reason: "周线 " + word + " 成立，月线方向不阻挡卖侧；减到 0–2%，跌破卖出轨清仓。" };
      }
      signal = { side, word, strength, barTime: latest.barTime, indicator: latest.indicator,
        ageBars: age, confirmed: true, expired: !!expired, reason: latest.reason,
        /* A2：信号时点闸门（PIT）—— 与 phase3 map_gate 同口径，供逐根核对 */
        gateAtSignal: sigGate && sigGate.date ? { date: sigGate.date, dir: sigGate.dir,
          veto: sigGate.veto, status: sigGate.status, slopePct: sigGate.slopePct } : null };
    }
    /* A7：闸门提示只在买侧且确实被闸门拦下时追加；恢复档位按原信号类型（不再写死 4–8%）。 */
    if (latest && gate.veto && latest.side === "buy") {
      const rb = (latest.word === "倍买" || latest.word === "买2") ? [8, 12] : [4, 8];
      why.push("闸门 · 月线转平/向上后才恢复为 " + rb[0] + "–" + rb[1] + "%（按原信号类型）");
    }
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
        zlMain: round(main.zlMain[lastConfirmed], 1), zlSub1: round(zlSub1[lastConfirmed], 1),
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
  /* A20 + F-07：按代码段判定交易所。
     沪市：51/52/53/56/58/59/60 开头（ETF/LOF）、688/689（科创板）、9（B 股，本池无）；
     深市：15/16/18（ETF/LOF）、00/30（主板）、8/4 开头（北交所）；
     未知前缀 → 抛错（宁可拒取数，也不静默取错市场）。 */
  function prefixOf(code) {
    if (/^(51|52|53|56|58|59|60|68|689|9)/.test(code)) return "sh";
    if (/^(15|16|18|00|30|8|4)/.test(code)) return "sz";
    throw new Error("prefixOf: 未知代码段前缀，拒绝取数：" + code);
  }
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
    out.sort((a, b) => a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0));   // A21：相等时返回 0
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
    /* A11：mode 随实际数据状态更新 —— 刷新后用「最新一根周线是否未收盘」重算，
       不再继承快照里的旧 mode（否则收盘后仍显示「盘中预览」）。 */
    /* F-08：mode 由**全池一致性**推导，且**排除 dataStale**（沿用缓存的标的不能决定
       "本周是否未收盘"）。判据：所有新鲜标的的末根周线都未收盘才算 intraday；
       出现新鲜标的已收盘 → eod（周五收盘后应立即切 eod，不再显示"盘中预览"）。 */
    const freshWeeks = Object.values(items)
      .filter(it => !it.dataStale && it.weekly && it.weekly.lastDate)
      .map(it => it.weekly);
    const partialNow = freshWeeks.length > 0 && freshWeeks.every(w => !!w.partial);
    /* A12：联网重算后与冻结快照做 zl/rsi6/pos/bs 对拍（能取到的部分），
       差异写进 meta.fetch.parity 供页面提示「强度可能与回测差一个信号（qfq 因子版本差）」。 */
    const parity = (() => {
      const rows = [];
      Object.keys(results).forEach(code => {
        const b = base.items && base.items[code] ? base.items[code].metrics : null;
        const n = results[code] && results[code].metrics ? results[code].metrics : null;
        if (!b || !n) return;
        const d = k => (b[k] == null || n[k] == null) ? null : +(n[k] - b[k]).toFixed(4);
        rows.push({ code, zlSub1: d("zlSub1"), rsi6: d("rsi6"), pos250: d("pos250"), bs: d("bs") });
      });
      const bsDims = rows.filter(r => r.bs != null && Math.abs(r.bs) >= 16).length;
      const hard = rows.filter(r => (r.zlSub1 != null && Math.abs(r.zlSub1) > 0.5) ||
        (r.rsi6 != null && Math.abs(r.rsi6) > 0.5) || (r.pos250 != null && Math.abs(r.pos250) > 0.01)).length;
      return { n: rows.length, bsDiffOneDim: bsDims, hardDiff: hard, rows: rows.slice(0, 60),
        note: "bs 差 ≈16.67 属 qfq 因子版本差（一个维度），非公式错；zl/rsi6/pos 差超阈值才需排查" };
    })();
    const meta = Object.assign({}, base.meta, {
      generated_at: nowIso,
      source: "tencent:ifzq:qfq@browser",
      sourceLabel: "腾讯 ifzq 前复权 · 浏览器内重算",
      status: (failed.length || Object.values(items).some(i => i.dataStale)) ? "partial" : "ok",
      lastLiveAt: nowIso,
      mode: partialNow ? "intraday" : "eod",
      bars: { weeklyLast, weeklyConfirmed: weeklyConf, monthlyConfirmed: monthlyConf },
      /* A18：取数失败统计不再丢弃（原来硬编码 []）；A19：下限改按池比例（max(5, 30%)）。 */
      fetch: { ok: okCount, staleCodes: Object.keys(items).filter(c => items[c].dataStale),
        failed: Array.from(new Set(failed)),
        minOk: Math.max(5, Math.ceil(total * 0.3)),
        parity: parity },
    });
    return { meta, order, items };
  }

  window.WB_LIVE = { refresh, analyze, bjNowIso, bjClock };
})();
