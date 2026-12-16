/*
 * 📒 오버나이트 모의투자 장부
 *  매일 '🌙 오버나이트 후보'를 그날 종가에 샀다고 치고, 다음 거래일 시가에 팔았을 때의 수익률을 쌓아 보여 준다.
 *  후보·종가·시가는 모두 실제 일봉에서 나오는 값이라, 시작일부터 매번 똑같이 다시 계산된다(저장 불필요).
 *  확정된 날의 후보 목록만 계산 속도를 위해 이 브라우저에 캐시한다.
 */
(function () {
  const DEF = { start: "2026-12-16", amount: 10000000, cost: 0.25 };
  const cfg = () => { try { return Object.assign({}, DEF, JSON.parse(localStorage.getItem("pt_cfg") || "{}")); } catch (e) { return { ...DEF }; } };
  const saveCfg = c => { try { localStorage.setItem("pt_cfg", JSON.stringify(c)); } catch (e) {} };
  const CK = d => "pt_day_v1_" + d;
  const codeCache = {};
  let busy = false, last = null;

  const bars = code => merged(code, !!S.quotes[code]);

  function tradingDays(from) {
    const ref = S.hist["005930"] ? bars("005930") : bars(Object.keys(S.hist)[0]);
    return ref.d.filter(d => d >= from);
  }

  // 그날 종가 기준 오버나이트 후보 (+8% 이상 오른 종목만 패턴 계산 → 빠름)
  function picksFor(D, final) {
    if (final) { try { const c = localStorage.getItem(CK(D)); if (c) return JSON.parse(c); } catch (e) {} }
    const picks = [];
    for (const code of Object.keys(S.hist)) {
      const b = bars(code), i = b.d.indexOf(D);
      if (i < 130) continue;
      const chg = (b.c[i] / b.c[i - 1] - 1) * 100;
      if (!(chg >= 8 && chg < 29)) continue;
      let tv = 0; for (let j = i - 19; j <= i; j++) tv += b.c[j] * b.v[j];
      if (tv / 20 < 1e9) continue;
      const sub = { d: b.d, o: b.o.slice(0, i + 1), h: b.h.slice(0, i + 1), l: b.l.slice(0, i + 1), c: b.c.slice(0, i + 1), v: b.v.slice(0, i + 1) };
      let r = null;
      try { r = Engine.evaluate(sub, Engine.PATTERN, 1, (codeCache[code] = codeCache[code] || {})); } catch (e) {}
      if (!r || r.wy_stage !== "breakout") continue;
      const m = S.meta[code] || {};
      picks.push({ code, name: m.name || code, market: m.market || "", size: sizeOf(code, m.market), buy: b.c[i], chg: Math.round(chg * 100) / 100 });
    }
    picks.sort((a, b) => b.chg - a.chg);
    if (final) { try { localStorage.setItem(CK(D), JSON.stringify(picks)); } catch (e) {} }
    return picks;
  }

  // 다음 거래일 시가 (아직이면 null)
  function sellOf(code, D) {
    const b = bars(code), i = b.d.indexOf(D);
    if (i < 0 || i + 1 >= b.d.length) return null;
    const nd = b.d[i + 1], today = Data.kst().date;
    if (nd === today && Data.session().phase === "pre") return null;   // 오늘 09:00 전
    const o = b.o[i + 1];
    return o > 0 ? { date: nd, price: o } : null;
  }

  function compute() {
    const c = cfg(), k = Data.kst(), ses = Data.session();
    const days = tradingDays(c.start);
    const out = [];
    for (const D of days) {
      const final = D < k.date || ses.phase === "closed";
      const isToday = D === k.date;
      const provisional = isToday && ses.phase === "open";   // 장중: 아직 확정 아님
      const picks = picksFor(D, final && !provisional);
      const rows = picks.map(p => {
        const s = sellOf(p.code, D);
        const ret = s ? (s.price / p.buy - 1) * 100 - c.cost : null;
        return { ...p, sellDate: s && s.date, sell: s && s.price, ret };
      });
      const done = rows.filter(r => r.ret != null);
      const dayRet = done.length ? done.reduce((a, r) => a + r.ret, 0) / done.length : null;
      out.push({ date: D, rows, provisional, pending: rows.length > 0 && done.length < rows.length, dayRet,
        pnl: dayRet == null ? null : c.amount * dayRet / 100 });
    }
    // 누적
    let cum = 0, eq = 1, peak = 1, mdd = 0;
    const settled = out.filter(d => d.dayRet != null);
    for (const d of out) {
      if (d.dayRet == null) continue;
      cum += d.pnl; eq *= 1 + d.dayRet / 100; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1);
      d.cum = cum; d.eq = eq;
    }
    const trades = out.flatMap(d => d.rows.filter(r => r.ret != null));
    const wins = trades.filter(t => t.ret > 0);
    return {
      c, out,
      sum: {
        days: out.length, tradeDays: settled.length, noPickDays: out.filter(d => !d.rows.length).length,
        trades: trades.length, win: trades.length ? wins.length / trades.length * 100 : 0,
        avg: trades.length ? trades.reduce((a, t) => a + t.ret, 0) / trades.length : 0,
        cumPnl: cum, compound: (eq - 1) * 100, mdd: mdd * 100,
        dayWin: settled.length ? settled.filter(d => d.dayRet > 0).length / settled.length * 100 : 0,
      },
    };
  }

  const won = n => (n >= 0 ? "+" : "−") + Math.abs(Math.round(n)).toLocaleString("ko-KR") + "원";
  const pctc = n => n == null ? "-" : `<span class="${n > 0 ? "up" : n < 0 ? "down" : ""}">${n > 0 ? "+" : ""}${n.toFixed(2)}%</span>`;

  function render(force) {
    const el = document.getElementById("ptOut");
    if (!el) return;
    if (!Object.keys(S.hist).length) { el.innerHTML = `<div class="card">일봉을 불러오는 중입니다… 잠시 후 자동으로 표시됩니다.</div>`; return; }
    if (busy) return;
    busy = true;
    try { last = compute(); } catch (e) { el.innerHTML = `<div class="card err">계산 오류: ${e.message}</div>`; busy = false; return; }
    busy = false;
    const { c, out, sum } = last;
    const pend = out.filter(d => d.pending || d.provisional);
    const hist = out.filter(d => !d.provisional).slice().reverse();
    el.innerHTML = `
      <div class="cards">
        <div class="card"><span>기간</span><b style="font-size:16px">${c.start} ~ 오늘</b><div class="small">${sum.days}거래일 · 후보 없던 날 ${sum.noPickDays}일</div></div>
        <div class="card"><span>누적 손익 (하루 ${Math.round(c.amount / 10000).toLocaleString()}만원 투입)</span><b class="${sum.cumPnl > 0 ? "up" : sum.cumPnl < 0 ? "down" : ""}">${won(sum.cumPnl)}</b></div>
        <div class="card"><span>복리 누적 수익률</span><b>${pctc(sum.compound)}</b></div>
        <div class="card"><span>매매 / 승률</span><b style="font-size:18px">${sum.trades}건 · ${sum.win.toFixed(1)}%</b></div>
        <div class="card"><span>건당 평균 (비용 후)</span><b>${pctc(sum.avg)}</b></div>
        <div class="card"><span>수익 난 날 / 최대 낙폭</span><b style="font-size:18px">${sum.dayWin.toFixed(0)}% · ${pctc(sum.mdd)}</b></div>
      </div>
      ${pend.length ? pend.map(d => `<div class="onban go" style="display:block;margin:0 0 12px">
        <b class="h">${d.provisional ? "⏳ 오늘 장중 후보 (15:30 종가로 확정)" : "📌 보유 중 — " + d.date + " 종가 매수분"}</b><br>
        ${d.rows.length ? `<table>${d.rows.map(r => `<tr><td>${r.name}<span class="cd">${r.code}</span>${r.size ? `<span class="sz">${r.size}</span>` : ""}</td>
          <td class="small">당일 +${r.chg.toFixed(1)}%</td><td>매수 ${fmt(r.buy)}</td>
          <td>${r.sell ? "매도 " + fmt(r.sell) + " " + pctc(r.ret) : "다음 거래일 09:00 시가 매도 예정"}</td></tr>`).join("")}</table>` : "후보 없음"}</div>`).join("") : ""}
      <canvas id="ptEq" style="width:100%;height:200px;background:var(--panel);border-radius:12px;display:block;margin-bottom:12px"></canvas>
      <div style="display:flex;justify-content:flex-end;margin-bottom:8px"><button class="btn" id="ptCsv">엑셀(CSV) 내려받기</button></div>
      <table><thead><tr><th class="l">매수일(종가)</th><th class="l">종목</th><th>당일 등락</th><th>매수가</th><th>매도일(시가)</th><th>매도가</th><th>수익률</th>
        <th>그날 평균</th><th>그날 손익</th><th>누적 손익</th></tr></thead><tbody>
      ${hist.map(d => !d.rows.length
        ? `<tr><td class="l">${d.date}</td><td class="l small" colspan="9">후보 없음 (매매 안 함)</td></tr>`
        : d.rows.map((r, k) => `<tr>${k === 0 ? `<td class="l" rowspan="${d.rows.length}">${d.date}</td>` : ""}
            <td class="l">${r.name}<span class="cd">${r.code}</span>${r.size ? `<span class="sz">${r.size}</span>` : ""}</td>
            <td class="up">+${r.chg.toFixed(1)}%</td><td>${fmt(r.buy)}</td><td>${r.sellDate || "-"}</td><td>${r.sell ? fmt(r.sell) : "대기"}</td><td><b>${pctc(r.ret)}</b></td>
            ${k === 0 ? `<td rowspan="${d.rows.length}">${pctc(d.dayRet)}</td><td rowspan="${d.rows.length}" class="${d.pnl > 0 ? "up" : d.pnl < 0 ? "down" : ""}">${d.pnl == null ? "-" : won(d.pnl)}</td>
              <td rowspan="${d.rows.length}">${d.cum == null ? "-" : won(d.cum)}</td>` : ""}</tr>`).join("")).join("")}
      </tbody></table>`;
    drawEq(document.getElementById("ptEq"), out.filter(d => d.cum != null));
    document.getElementById("ptCsv").onclick = () => {
      const lines = ["매수일,종목,코드,시장,규모,당일등락%,매수가,매도일,매도가,수익률%"];
      for (const d of out) for (const r of d.rows) lines.push([d.date, r.name, r.code, r.market, r.size, r.chg, r.buy, r.sellDate || "", r.sell || "", r.ret == null ? "" : r.ret.toFixed(2)].join(","));
      const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["﻿" + lines.join("\n")], { type: "text/csv" }));
      a.download = `모의투자_오버나이트_${c.start}.csv`; a.click();
    };
  }

  function drawEq(cv, pts) {
    const dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight; cv.width = W * dpr; cv.height = H * dpr;
    const g = cv.getContext("2d"); g.scale(dpr, dpr); g.font = "11px system-ui"; g.fillStyle = "#9aa1aa";
    g.fillText("누적 손익 (원)", 12, 16);
    if (pts.length < 1) { g.fillText("매도까지 끝난 거래가 생기면 그래프가 그려집니다.", 12, 40); return; }
    const vals = [0, ...pts.map(p => p.cum)], lo = Math.min(...vals), hi = Math.max(...vals), pad = (hi - lo) * 0.1 || 1;
    const x0 = 70, x1 = W - 14, y0 = 24, y1 = H - 22;
    const X = i => x0 + (x1 - x0) * (vals.length === 1 ? 0 : i / (vals.length - 1)), Y = v => y1 - (v - (lo - pad)) / (hi - lo + 2 * pad) * (y1 - y0);
    g.strokeStyle = "#2a2e34"; g.beginPath(); g.moveTo(x0, Y(0)); g.lineTo(x1, Y(0)); g.stroke();
    g.fillStyle = "#6b727c"; g.fillText("0", x0 - 14, Y(0) + 4);
    g.fillText(Math.round(hi / 10000).toLocaleString() + "만", 6, Y(hi) + 4); if (lo < 0) g.fillText(Math.round(lo / 10000).toLocaleString() + "만", 6, Y(lo) + 4);
    g.strokeStyle = vals[vals.length - 1] >= 0 ? "#e5484d" : "#3e8ef7"; g.lineWidth = 2; g.beginPath();
    vals.forEach((v, i) => i ? g.lineTo(X(i), Y(v)) : g.moveTo(X(i), Y(v))); g.stroke();
    g.fillStyle = "#9aa1aa"; g.fillText(pts[0].date.slice(5), x0, H - 6); g.fillText(pts[pts.length - 1].date.slice(5), x1 - 34, H - 6);
  }

  function init() {
    const c = cfg();
    const s = document.getElementById("ptStart"), a = document.getElementById("ptAmt"), k = document.getElementById("ptCost");
    s.value = c.start; a.value = Math.round(c.amount / 10000); k.value = c.cost;
    const apply = () => { saveCfg({ start: s.value || DEF.start, amount: Math.max(1, +a.value || 1000) * 10000, cost: +k.value || 0 }); render(true); };
    [s, a, k].forEach(x => x.addEventListener("change", apply));
    document.querySelectorAll("[data-ps]").forEach(b => b.onclick = () => {
      const m = b.dataset.ps, now = new Date(Data.kst().ms);
      if (m === "today") s.value = Data.kst().date;
      else { const d = new Date(now); d.setUTCMonth(d.getUTCMonth() - (+m)); s.value = d.toISOString().slice(0, 10); }
      apply();
    });
  }

  window.PT = { render, init, compute };
})();
