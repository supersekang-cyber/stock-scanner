/* 시세 불러오기 · 장 시간 판단 · 설정 */
(function (root) {
  const ALL = 9999;   // 전 종목
  const DEFAULTS = { kospiN: ALL, kosdaqN: ALL, minTv: 10, interval: 15, history: 260, watchlist: "" }; // minTv: 억원
  function loadCfg() {
    try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem("scanner_cfg_v2") || "{}")); }
    catch (e) { return Object.assign({}, DEFAULTS); }
  }
  function saveCfg(c) { try { localStorage.setItem("scanner_cfg_v2", JSON.stringify(c)); } catch (e) {} }

  // 휴장일 — 매년 KRX 공지 보고 추가
  const HOLIDAYS = new Set([
    "2026-12-25", "2026-12-31", "2027-01-01",
  ]);
  const SPECIAL_OPEN = { "2027-01-04": 600 };   // 개장 지연일 → 분(10:00 = 600)
  const OPEN = 540, CLOSE = 930;                 // 09:00, 15:30

  const AT = (typeof location !== "undefined" && /[?&]at=(\d\d):(\d\d)/.exec(location.search)) || null;  // 화면 점검용 시각 지정
  function kst(date) {
    let base = date ? date.getTime() : Date.now();
    if (AT && !date) { const n = new Date(base + 9 * 3600 * 1000); n.setUTCHours(+AT[1], +AT[2]); base = n.getTime() - 9 * 3600 * 1000; }
    const t = new Date(base + 9 * 3600 * 1000);
    const iso = t.toISOString();
    return { date: iso.slice(0, 10), time: iso.slice(11, 19), minutes: t.getUTCHours() * 60 + t.getUTCMinutes() + t.getUTCSeconds() / 60,
      weekday: t.getUTCDay(), ms: t.getTime() };
  }
  const isTradingDay = (ds, wd) => wd >= 1 && wd <= 5 && !HOLIDAYS.has(ds);

  function session() {
    const k = kst();
    if (!isTradingDay(k.date, k.weekday)) return { phase: "holiday", label: "휴장일", frac: 1 };
    const o = SPECIAL_OPEN[k.date] || OPEN;
    if (k.minutes < o) return { phase: "pre", label: "장 시작 전", frac: 0 };
    if (k.minutes <= CLOSE + 2) return { phase: "open", label: "장중 실시간", frac: Math.max(0.02, Math.min(1, (k.minutes - o) / (CLOSE - o))) };
    return { phase: "closed", label: "장 마감", frac: 1 };
  }

  // 일봉을 새로 받아야 하는 기준 날짜 (08:30 이후 거래일이면 오늘, 아니면 직전 거래일)
  function historyKey() {
    const k = kst();
    if (isTradingDay(k.date, k.weekday) && k.minutes >= 510) return k.date;
    let t = new Date(k.ms - 86400000);
    for (let i = 0; i < 15; i++) {
      const ds = t.toISOString().slice(0, 10);
      if (isTradingDay(ds, t.getUTCDay())) return ds;
      t = new Date(t.getTime() - 86400000);
    }
    return k.date;
  }

  async function api(params) {
    const qs = new URLSearchParams(params).toString();
    const r = await fetch("/api/naver?" + qs);
    if (!r.ok) {
      let msg = r.status + "";
      try { msg = (await r.json()).error || msg; } catch (e) {}
      throw new Error("시세 서버 오류: " + msg);
    }
    return r.json();
  }

  async function loadUniverse(cfg) {
    const out = [];
    for (const [market, n] of [["KOSPI", cfg.kospiN], ["KOSDAQ", cfg.kosdaqN]]) {
      let got = 0;
      for (let page = 1; got < n && page <= 40; page++) {
        const j = await api({ t: "universe", market, page });
        if (!j.stocks) break;
        for (const s of j.stocks) { if (got >= n) break; out.push(s); got++; }
        if ((j.raw ?? j.stocks.length) < 100) break;   // 마지막 페이지
      }
    }
    const have = new Set(out.map(s => s.code));
    for (const code of (cfg.watchlist || "").split(/[\s,]+/).filter(c => /^[0-9A-Z]{6}$/.test(c)))
      if (!have.has(code)) out.push({ code, name: code, market: "관심" });
    return out;
  }

  async function loadHistory(codes, count, key, onProg) {
    const hist = {};
    const batches = [];
    for (let i = 0; i < codes.length; i += 25) batches.push(codes.slice(i, i + 25));
    let done = 0, idx = 0;
    async function worker() {
      while (idx < batches.length) {
        const b = batches[idx++];
        try {
          const j = await api({ t: "daily", codes: b.join(","), count, k: key });
          for (const [c, bars] of Object.entries(j)) if (bars && bars.c.length >= 60) hist[c] = bars;
        } catch (e) { /* 한 묶음 실패는 건너뜀 */ }
        done += b.length;
        onProg && onProg(Math.min(done, codes.length), codes.length);
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);
    return hist;
  }

  async function fetchQuotes(codes) {
    const out = {};
    const chunks = [];
    for (let i = 0; i < codes.length; i += 900) chunks.push(codes.slice(i, i + 900));
    const res = await Promise.allSettled(chunks.map(ch => api({ t: "quote", codes: ch.join(","), _: Math.floor(Date.now() / 5000) })));
    let err = null;
    for (const r of res) { if (r.status === "fulfilled") Object.assign(out, r.value); else err = r.reason; }
    if (err && !Object.keys(out).length) throw err;
    return out;
  }

  root.Data = { loadCfg, saveCfg, kst, session, historyKey, loadUniverse, loadHistory, fetchQuotes, api };
})(window);
