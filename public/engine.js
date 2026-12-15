/*
 * 패턴 감지 엔진 (브라우저용) — 이미지 3장의 조건을 수치로 옮긴 것
 *  이미지 1: ① 매집 → ② 스프링 → ③ 돌파 → ④ 첫 눌림목 → ⑤⑥ 상승추세
 *  이미지 2·3: b쉐입 — 급락 후 하단 매물 누적, 하단 균형 상단 회복 → 되눌림 지지
 * bars = {d:[날짜], o:[], h:[], l:[], c:[], v:[]}  (마지막 봉 = 오늘, 장중이면 실시간 갱신)
 */
(function (root) {
  const PATTERN = {
    box_min_len: 20, box_max_len: 100, box_step: 5,
    box_min_width: 0.06, box_max_width: 0.40,
    touch_tol: 0.03, min_touches: 2, containment: 0.80, flatness: 0.5, prior_decline: 0.10,
    spring_depth: 0.005, spring_recover_bars: 3, spring_zone: 0.4,
    breakout_buffer: 0.005, breakout_vol_mult: 1.5, breakout_lookback: 25,
    pullback_tol: 0.04, pullback_hold: 0.03, pullback_min_run: 0.04, pullback_recent: 5,
    fail_level: 0.05, trend_extension: 0.15,
    vp_window: 60, vp_bins: 30, vp_recent: 8, vp_min_drop: 0.12, vp_top_zone: 0.6,
    vp_poc_pos: 0.40, vp_lower_share: 0.55, vp_upper_share: 0.20, vp_value_area: 0.70,
    vp_reclaim_buffer: 0.003, vp_min_run: 0.04, vp_retest_tol: 0.02, vp_fail: 0.02,
  };

  const WY_STAGES = {
    accum: ["① 매집 중", 10], near_break: ["돌파 임박", 18], spring: ["② 스프링", 24],
    breakout: ["③ 돌파", 26], approach: ["눌림 접근", 22], pullback: ["④ 첫 눌림목 진입", 32],
    pb_bounce: ["④ 첫 눌림목 반등", 42], trend: ["⑤⑥ 상승추세", 12], failed: ["돌파 실패", 0],
  };
  const B_STATES = {
    forming: ["b쉐입 형성", 12], reclaim: ["균형 상단 회복", 24], retest: ["되눌림 테스트", 28],
    hold: ["지지 확인", 38], failed: ["균형 복귀", 0],
  };

  const mean = (a, s = 0, e = a.length) => { let t = 0; for (let i = s; i < e; i++) t += a[i]; return e > s ? t / (e - s) : 0; };
  const kth = (a, s, e, k) => a.slice(s, e).sort((x, y) => x - y)[k];

  function pivots(arr, s, e, k, mode) {   // arr[s..e] 구간 안에서 국소 고/저점 (구간 상대 인덱스)
    const out = [];
    const n = e - s + 1;
    for (let i = 0; i < n; i++) {
      let ok = true;
      for (let j = i - k; j <= i + k; j++) {
        const jj = Math.min(n - 1, Math.max(0, j));
        if (mode === "high" ? arr[s + jj] > arr[s + i] : arr[s + jj] < arr[s + i]) { ok = false; break; }
      }
      if (ok) out.push(i);
    }
    return out;
  }
  function dedupe(idx, gap) {
    const out = [];
    for (const i of idx) if (!out.length || i - out[out.length - 1] > gap) out.push(i);
    return out;
  }

  function findBox(h, l, c, end, P) {
    let best = null;
    for (let L = P.box_min_len; L <= P.box_max_len; L += P.box_step) {
      const s = end - L + 1;
      if (s < 0) break;
      const R = kth(h, s, end + 1, Math.floor(L * 0.9));
      const S = kth(l, s, end + 1, Math.floor(L * 0.1));
      if (S <= 0) continue;
      const width = R / S - 1;
      if (width < P.box_min_width || width > P.box_max_width) continue;
      const tol = P.touch_tol;
      let inside = 0;
      for (let i = s; i <= end; i++) if (c[i] >= S * (1 - tol) && c[i] <= R * (1 + tol)) inside++;
      const contain = inside / L;
      if (contain < P.containment) continue;
      const third = Math.max(3, Math.floor(L / 3));
      const drift = Math.abs(mean(c, end + 1 - third, end + 1) - mean(c, s, s + third)) / ((R + S) / 2);
      if (drift > width * P.flatness) continue;
      const tops = dedupe(pivots(h, s, end, 2, "high").filter(i => h[s + i] >= R * (1 - tol)), 3);
      const bots = dedupe(pivots(l, s, end, 2, "low").filter(i => l[s + i] <= S * (1 + tol)), 3);
      if (tops.length < P.min_touches || bots.length < P.min_touches) continue;
      const score = contain * 2 + Math.min(tops.length, 4) * 0.5 + Math.min(bots.length, 4) * 0.5 + Math.min(L, 80) / 80;
      if (!best || score > best.score)
        best = { s, e: end, R, S, width, contain, tops: tops.length, bots: bots.length, score, len: L };
    }
    return best;
  }

  function findSpring(l, c, box, P) {
    const { s, e, S } = box;
    let i = s;
    for (let j = s; j <= e; j++) if (l[j] < l[i]) i = j;
    if (l[i] >= S * (1 - P.spring_depth)) return null;
    if (i < s + Math.floor((e - s + 1) * (1 - P.spring_zone))) return null;
    for (let j = i; j <= Math.min(e, i + P.spring_recover_bars); j++) if (c[j] >= S) return i;
    return null;
  }

  function analyzeWyckoff(b, P, volFrac = 1, cache = null) {
    const { o, h, l, c, v, d } = b;
    const N = c.length;
    if (N < P.box_min_len + 10) return null;
    const vp = v.slice();
    vp[N - 1] = vp[N - 1] / Math.max(volFrac, 0.05);
    const boxAt = end => {
      if (cache && end < N - 1) {
        const key = end + "|" + d[end];
        if (!(key in cache)) cache[key] = findBox(h, l, c, end, P);
        return cache[key];
      }
      return findBox(h, l, c, end, P);
    };
    const res = { stage: null };
    let brk = null;
    for (let bi = Math.max(P.box_min_len + 1, N - P.breakout_lookback); bi < N; bi++) {
      const box = boxAt(bi - 1);
      if (!box) continue;
      const R = box.R;
      if (c[bi] > R * (1 + P.breakout_buffer) && c[bi - 1] <= R * (1 + P.breakout_buffer)) {
        const avg = mean(vp, box.s, box.e + 1) || 1;
        brk = { b: bi, box, vol_ratio: vp[bi] / avg };
        break;
      }
    }
    const last = N - 1;
    if (brk) {
      const { box, b: bi } = brk;
      const { R, S } = box;
      const spring = findSpring(l, c, box, P);
      let peakI = bi;
      for (let j = bi; j < N; j++) if (h[j] > h[peakI]) peakI = j;
      const peak = h[peakI];
      const run = peak / R - 1;
      let failed = false;
      for (let j = bi + 1; j < N; j++) if (c[j] < R * (1 - P.fail_level)) { failed = true; break; }
      const touches = [];
      for (let j = peakI + 1; j < N; j++) if (l[j] <= R * (1 + P.pullback_tol)) touches.push(j);
      let stage, pb = null;
      if (failed) stage = "failed";
      else if (run >= P.pullback_min_run && touches.length) {
        const j0 = touches[0];
        const holding = c[last] >= R * (1 - P.pullback_hold);
        if (j0 >= N - P.pullback_recent && holding) {
          const bullish = c[last] > o[last] && (last === j0 || c[last] > c[last - 1]);
          const rng = h[last] - l[last];
          const hammer = last === j0 && rng > 0 && (c[last] - l[last]) / rng >= 0.6;
          stage = bullish && (last > j0 || hammer) ? "pb_bounce" : "pullback";
          let lo = Infinity; for (let j = j0; j < N; j++) lo = Math.min(lo, l[j]);
          const pv = N > peakI + 1 ? mean(vp, peakI + 1, N) : vp[last];
          pb = { first_touch: j0, low: lo, vol_dry: pv < 0.8 * vp[bi] };
        } else if (c[last] >= R * (1 + P.trend_extension) || h[last] >= peak) stage = "trend";
        else if (holding) stage = "trend";
        else stage = "failed";
      } else {
        if (last - bi <= 3 && c[last] >= R) stage = "breakout";
        else if (c[last] >= R * (1 + P.trend_extension)) stage = "trend";
        else if (c[last] <= R * (1 + P.pullback_tol * 2)) stage = "approach";
        else stage = "breakout";
      }
      Object.assign(res, { stage, box, breakout: bi, vol_ratio: brk.vol_ratio, vol_ok: brk.vol_ratio >= P.breakout_vol_mult,
        spring, peak, peak_i: peakI, pullback: pb, R, S });
    } else {
      const box = boxAt(N - 1);
      if (!box) return null;
      const { R, S } = box;
      const spring = findSpring(l, c, box, P);
      let stage;
      if (spring !== null && spring >= N - 10 && c[last] >= S) stage = "spring";
      else if (c[last] >= R * 0.97) stage = "near_break";
      else stage = "accum";
      Object.assign(res, { stage, box, breakout: null, spring, R, S });
    }
    const s0 = res.box.s;
    let preMax = -Infinity, preN = 0;
    for (let j = Math.max(0, s0 - 60); j < s0; j++) { preMax = Math.max(preMax, c[j]); preN++; }
    res.prior_decline = preN > 5 && preMax >= res.R * (1 + P.prior_decline);
    return res;
  }

  function volumeProfile(h, l, v, s, e, bins) {
    let lo = Infinity, hi = -Infinity;
    for (let i = s; i <= e; i++) { lo = Math.min(lo, l[i]); hi = Math.max(hi, h[i]); }
    if (hi <= lo) return null;
    const edges = []; for (let k = 0; k <= bins; k++) edges.push(lo + (hi - lo) * k / bins);
    const prof = new Array(bins).fill(0);
    for (let i = s; i <= e; i++) {
      const rng = Math.max(h[i] - l[i], (hi - lo) * 1e-6);
      for (let k = 0; k < bins; k++) {
        const ov = Math.min(h[i], edges[k + 1]) - Math.max(l[i], edges[k]);
        if (ov > 0) prof[k] += ov / rng * v[i];
      }
    }
    return { edges, prof };
  }

  function analyzeBshape(b, P) {
    const { o, h, l, c, v } = b;
    const N = c.length, W = P.vp_window, k = P.vp_recent;
    const e = N - 1 - k, s = e - W + 1;
    if (s < 0) return null;
    const vpres = volumeProfile(h, l, v, s, e, P.vp_bins);
    if (!vpres) return null;
    const { edges, prof } = vpres;
    const lo = edges[0], hi = edges[edges.length - 1];
    const total = prof.reduce((a, x) => a + x, 0);
    if (total <= 0) return null;
    const mids = prof.map((_, i) => (edges[i] + edges[i + 1]) / 2);
    const rel = mids.map(m => (m - lo) / (hi - lo));
    let topI = s; for (let i = s; i <= e; i++) if (h[i] > h[topI]) topI = i;
    topI -= s;
    const drop = (hi - lo) / hi;
    let poc = 0; prof.forEach((x, i) => { if (x > prof[poc]) poc = i; });
    let lowerS = 0, upperS = 0;
    prof.forEach((x, i) => { if (rel[i] <= 0.4) lowerS += x; if (rel[i] >= 0.6) upperS += x; });
    const lower_share = lowerS / total, upper_share = upperS / total;
    const checks = {
      fast_drop: drop >= P.vp_min_drop && topI <= W * P.vp_top_zone,
      poc_low: rel[poc] <= P.vp_poc_pos,
      lower_heavy: lower_share >= P.vp_lower_share,
      upper_thin: upper_share <= P.vp_upper_share,
    };
    if (!Object.values(checks).every(Boolean)) return { state: null, checks };
    let a = poc, bb = poc, acc = prof[poc];
    while (acc < total * P.vp_value_area) {
      const left = a > 0 ? prof[a - 1] : -1, right = bb < prof.length - 1 ? prof[bb + 1] : -1;
      if (left < 0 && right < 0) break;
      if (right >= left) { bb++; acc += prof[bb]; } else { a--; acc += prof[a]; }
    }
    const VAL = edges[a], VAH = edges[bb + 1], POC = mids[poc];
    const last = N - 1;
    const rec = []; for (let j = e + 1; j < N; j++) if (c[j] > VAH * (1 + P.vp_reclaim_buffer)) rec.push(j);
    let state = "forming", retestJ = null;
    if (rec.length) {
      const j1 = rec[0];
      let away = -1; for (let j = j1; j < N; j++) if (h[j] >= VAH * (1 + P.vp_min_run)) { away = j; break; }
      const rts = [];
      if (away >= 0) for (let j = away + 1; j < N; j++)
        if (l[j] <= VAH * (1 + P.vp_retest_tol) && c[j] >= VAH * (1 - 0.005)) rts.push(j);
      if (c[last] < VAH * (1 - P.vp_fail)) state = "failed";
      else if (rts.length) {
        retestJ = rts[0];
        const bounce = c[last] >= o[last] && (last === retestJ || c[last] >= c[last - 1]);
        state = bounce && c[last] >= VAH ? "hold" : "retest";
      } else state = "reclaim";
    } else if (c[last] > VAH * (1 + P.vp_retest_tol * 2)) state = null;
    return { state, checks, VAH, VAL, POC, hi, lo, lower_share, upper_share, window: [s, e], retest: retestJ,
      profile: { edges, vol: prof } };
  }

  const r0 = x => (x == null ? null : Math.round(x));
  const fmt = x => Math.round(x).toLocaleString("ko-KR");

  function evaluate(b, P = PATTERN, volFrac = 1, cache = null) {
    const wy = analyzeWyckoff(b, P, volFrac, cache);
    const bs = analyzeBshape(b, P);
    const price = b.c[b.c.length - 1];
    let score = 0, signal = null, entry = null, stop = null, target = null;
    const reasons = [];
    if (wy && wy.stage) {
      score += WY_STAGES[wy.stage][1];
      const { box, R, S } = wy;
      reasons.push(`매집 박스 ${box.len}봉 · 지지 ${fmt(S)} / 저항 ${fmt(R)} (폭 ${(box.width * 100).toFixed(1)}%)`);
      reasons.push(`지지 터치 ${box.bots}회 · 저항 터치 ${box.tops}회`);
      if (wy.prior_decline) { score += 4; reasons.push("박스 이전 하락 후 매집 진입"); }
      if (wy.spring !== null && wy.spring !== undefined) { score += 6; reasons.push(`스프링 ${b.d[wy.spring]} (지지선 이탈 후 복귀)`); }
      if (wy.breakout !== null && wy.breakout !== undefined) {
        reasons.push(`돌파 ${b.d[wy.breakout]} · 거래량 ${wy.vol_ratio.toFixed(1)}배` + (wy.vol_ok ? " ✓" : " (부족)"));
        if (wy.vol_ok) score += 8;
      }
      if (wy.pullback && wy.pullback.vol_dry) { score += 6; reasons.push("눌림 구간 거래량 감소 ✓"); }
      if (wy.stage === "pullback" || wy.stage === "pb_bounce") {
        entry = price; stop = Math.min(R * (1 - P.pullback_hold), wy.pullback.low * 0.99); target = R + (R - S);
      } else if (wy.stage === "spring") {
        entry = price; stop = b.l[wy.spring] * 0.99; target = R;
      } else if (wy.stage === "breakout" || wy.stage === "near_break") {
        entry = R; stop = R * (1 - P.pullback_hold); target = R + (R - S);
      }
      if (wy.stage === "pb_bounce") signal = "buy";
      else if (["pullback", "spring", "breakout", "near_break", "approach"].includes(wy.stage)) signal = "watch";
    }
    if (bs && bs.state) {
      score += B_STATES[bs.state][1];
      reasons.push(`b쉐입 하단 균형 ${fmt(bs.VAL)}~${fmt(bs.VAH)} · 하단 거래량 ${(bs.lower_share * 100).toFixed(0)}%`);
      if (bs.state === "hold") {
        signal = "buy";
        if (entry === null) { entry = price; stop = bs.VAH * 0.97; target = bs.hi; }
      } else if (["reclaim", "retest", "forming"].includes(bs.state) && signal === null) {
        signal = "watch";
        if (entry === null && bs.state !== "forming") { entry = bs.VAH; stop = bs.VAH * 0.97; target = bs.hi; }
      }
    }
    const both = wy && ["pullback", "pb_bounce", "breakout", "spring"].includes(wy.stage) &&
      bs && ["reclaim", "retest", "hold"].includes(bs.state);
    if (both) { score += 10; reasons.push("와이코프 + b쉐입 동시 충족"); }
    if ((wy && wy.stage === "failed") || (bs && bs.state === "failed")) { if (signal !== "buy") signal = null; }
    const wyOk = wy && wy.stage && wy.stage !== "failed";
    const bOk = bs && bs.state && bs.state !== "failed";
    if (!wyOk && !bOk) return null;
    const d = b.d;
    return {
      score: Math.min(100, score), signal, reasons,
      wy_stage: wy ? wy.stage : null, wy_label: wy && wy.stage ? WY_STAGES[wy.stage][0] : null,
      b_state: bs ? bs.state : null, b_label: bs && bs.state ? B_STATES[bs.state][0] : null,
      entry: r0(entry), stop: r0(stop), target: r0(target),
      wy: wy ? {
        stage: wy.stage, R: wy.R, S: wy.S, box_start: d[wy.box.s], box_end: d[wy.box.e],
        spring: wy.spring != null ? d[wy.spring] : null, breakout: wy.breakout != null ? d[wy.breakout] : null,
        vol_ratio: wy.vol_ratio || 0, pullback: wy.pullback ? d[wy.pullback.first_touch] : null, prior_decline: wy.prior_decline,
      } : null,
      bs: bs && bs.state ? {
        state: bs.state, VAH: bs.VAH, VAL: bs.VAL, POC: bs.POC, hi: bs.hi, lo: bs.lo,
        window_start: d[bs.window[0]], window_end: d[bs.window[1]],
        retest: bs.retest != null ? d[bs.retest] : null, profile: bs.profile,
      } : null,
    };
  }

  // ───────── 백테스트 ─────────
  function sliceBars(b, n) {
    return { d: b.d.slice(0, n), o: b.o.slice(0, n), h: b.h.slice(0, n), l: b.l.slice(0, n), c: b.c.slice(0, n), v: b.v.slice(0, n) };
  }

  function simulate(b, iSig, entryMode, stop, target, maxHold, cost) {
    const { d, o, h, l, c } = b, N = c.length;
    let iIn, pxIn, first;
    if (entryMode === "close") { iIn = iSig; pxIn = c[iSig]; first = iSig + 1; }
    else { if (iSig + 1 >= N) return null; iIn = iSig + 1; pxIn = o[iSig + 1]; first = iSig + 1; }
    let exitI = null, exitPx = null, reason = null;
    const lastI = Math.min(N - 1, iIn + maxHold);
    for (let j = first; j <= lastI; j++) {
      if (stop && l[j] <= stop) { exitI = j; reason = "손절"; exitPx = o[j] <= stop ? o[j] : stop; break; }
      if (target && h[j] >= target) { exitI = j; reason = "목표"; exitPx = (o[j] >= target && j > iIn) ? o[j] : target; break; }
    }
    if (exitI === null) { exitI = lastI; exitPx = c[lastI]; reason = lastI === iIn + maxHold ? "보유기간 만료" : "보유 중(평가)"; }
    const a = exitI >= first ? first : iIn;
    let sh = -Infinity, sl = Infinity;
    for (let j = a; j <= exitI; j++) { sh = Math.max(sh, h[j]); sl = Math.min(sl, l[j]); }
    const ret = (exitPx / pxIn - 1) * 100 - cost;
    const r2 = x => Math.round(x * 100) / 100;
    return { buy_date: d[iIn], buy: Math.round(pxIn), sell_date: d[exitI], sell: Math.round(exitPx), ret: r2(ret),
      days: exitI - iIn, reason, mfe: r2((sh / pxIn - 1) * 100), mae: r2((sl / pxIn - 1) * 100) };
  }

  function summarize(trades) {
    if (!trades.length) return { n: 0 };
    const rets = trades.map(t => t.ret);
    const wins = rets.filter(x => x > 0), losses = rets.filter(x => x <= 0);
    const avg = a => a.reduce((s, x) => s + x, 0) / a.length;
    const sorted = [...rets].sort((a, b) => a - b), m = sorted.length;
    const med = m % 2 ? sorted[(m - 1) / 2] : (sorted[m / 2 - 1] + sorted[m / 2]) / 2;
    const r2 = x => Math.round(x * 100) / 100;
    const sl = losses.reduce((s, x) => s + x, 0);
    return {
      n: rets.length, win_rate: Math.round(wins.length / rets.length * 1000) / 10, avg: r2(avg(rets)), median: r2(med),
      best: Math.max(...rets), worst: Math.min(...rets),
      avg_win: wins.length ? r2(avg(wins)) : 0, avg_loss: losses.length ? r2(avg(losses)) : 0,
      profit_factor: losses.length && sl ? r2(wins.reduce((s, x) => s + x, 0) / Math.abs(sl)) : null,
      avg_days: Math.round(avg(trades.map(t => t.days)) * 10) / 10,
      stop_hits: trades.filter(t => t.reason === "손절").length,
      target_hits: trades.filter(t => t.reason === "목표").length,
      open_pos: trades.filter(t => t.reason === "보유 중(평가)").length,
    };
  }

  async function runBacktest(hist, meta, opt, progress) {
    const { start, end, signals = ["buy"], min_score = 0, entry = "next_open", max_hold = 20, cost = 0.25,
      min_tv = 1e9, P = PATTERN } = opt;
    const trades = [];
    const codes = Object.keys(hist);
    for (let k = 0; k < codes.length; k++) {
      const code = codes[k], b = hist[code], d = b.d;
      const cache = {};
      let holdUntil = null;
      for (let i = 0; i < d.length; i++) {
        if (d[i] < start || d[i] > end) continue;
        if (holdUntil !== null && d[i] <= holdUntil) continue;
        const sub = sliceBars(b, i + 1);
        let r = null;
        try { r = evaluate(sub, P, 1, cache); } catch (e) { r = null; }
        if (!r || !signals.includes(r.signal) || r.score < min_score) continue;
        let tv = 0; const n = Math.min(20, sub.c.length);
        for (let j = sub.c.length - n; j < sub.c.length; j++) tv += sub.c[j] * sub.v[j];
        if (tv / n < min_tv && (meta[code] || {}).market !== "관심") continue;
        const stop = r.stop || sub.c[sub.c.length - 1] * 0.93;
        const t = simulate(b, i, entry, stop, r.target, max_hold, cost);
        if (!t) continue;
        const kind = ["pb_bounce", "pullback"].includes(r.wy_stage) && ["hold", "retest", "reclaim"].includes(r.b_state) ? "both"
          : ["pb_bounce", "pullback", "spring", "breakout", "near_break", "approach"].includes(r.wy_stage) ? "wyckoff" : "bshape";
        trades.push({ signal_date: d[i], code, name: (meta[code] || {}).name || code, market: (meta[code] || {}).market || "",
          signal: r.signal, score: r.score, wy: r.wy_label || "", b: r.b_label || "", kind, stop: r.stop, target: r.target, ...t });
        holdUntil = t.sell_date;
      }
      if (progress && k % 10 === 0) { progress(k + 1, codes.length); await new Promise(res => setTimeout(res, 0)); }
    }
    if (progress) progress(codes.length, codes.length);
    trades.sort((a, b) => a.signal_date < b.signal_date ? -1 : a.signal_date > b.signal_date ? 1 : b.score - a.score);
    const by_kind = {};
    for (const kd of ["both", "wyckoff", "bshape"]) by_kind[kd] = summarize(trades.filter(t => t.kind === kd));
    return { trades, summary: summarize(trades), by_kind };
  }

  const api = { PATTERN, WY_STAGES, B_STATES, evaluate, analyzeWyckoff, analyzeBshape, runBacktest, simulate, summarize };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Engine = api;
})(typeof window !== "undefined" ? window : globalThis);
