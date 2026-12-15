// 네이버 금융 시세 중계 (Vercel 서버리스 함수, 서울 리전)
// 브라우저는 네이버에 직접 요청할 수 없어서(CORS) 이 함수가 대신 받아 정리해 돌려준다.
//   /api/naver?t=universe&market=KOSPI&page=1
//   /api/naver?t=daily&codes=005930,000660&count=260
//   /api/naver?t=quote&codes=005930,000660
const UA = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  Referer: "https://finance.naver.com/",
};
const CODE = /^[0-9A-Z]{6}$/;

const num = x => {
  if (x === null || x === undefined) return null;
  if (typeof x === "number") return x;
  const n = parseFloat(String(x).replace(/[,+]/g, ""));
  return Number.isFinite(n) ? n : null;
};

async function getText(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const buf = Buffer.from(await r.arrayBuffer());
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); }
  catch { return new TextDecoder("euc-kr").decode(buf); }
}

async function universe(market, page) {
  const url = `https://m.stock.naver.com/api/stocks/marketValue/${market}?page=${page}&pageSize=100`;
  const j = JSON.parse(await getText(url));
  const items = j.stocks || (j.result && j.result.stocks) || [];
  const list = items
    .filter(it => (it.stockEndType || "stock").toLowerCase() === "stock")
    .map(it => ({ code: String(it.itemCode || it.reutersCode || it.code), name: it.stockName || it.itemName || "", market }))
    .filter(it => CODE.test(it.code) && !/스팩|SPAC/i.test(it.name));
  return { stocks: list, raw: items.length };   // raw: 걸러내기 전 개수 (100 미만이면 마지막 페이지)
}

async function daily(code, count) {
  const url = `https://fchart.stock.naver.com/sise.nhn?symbol=${code}&timeframe=day&count=${count}&requestType=0`;
  const text = await getText(url);
  const out = { d: [], o: [], h: [], l: [], c: [], v: [] };
  for (const m of text.matchAll(/data="([^"]+)"/g)) {
    const p = m[1].split("|");
    if (p.length < 6) continue;
    const [o, h, l, c, v] = p.slice(1, 6).map(num);
    if ([o, h, l, c, v].some(x => x === null) || c <= 0) continue;
    const ds = p[0];
    out.d.push(`${ds.slice(0, 4)}-${ds.slice(4, 6)}-${ds.slice(6, 8)}`);
    out.o.push(o || c); out.h.push(h); out.l.push(l); out.c.push(c); out.v.push(v);
  }
  return out.c.length ? out : null;
}

async function quotes(codes) {
  const out = {};
  const chunks = [];
  for (let i = 0; i < codes.length; i += 50) chunks.push(codes.slice(i, i + 50));
  await Promise.all(chunks.map(async ch => {
    const j = JSON.parse(await getText("https://polling.finance.naver.com/api/realtime?query=SERVICE_ITEM:" + ch.join(",")));
    for (const area of (j.result && j.result.areas) || []) {
      for (const it of area.datas || []) {
        const price = num(it.nv);
        if (!it.cd || !price) continue;
        const prev = num(it.sv);
        out[it.cd] = {
          price, open: num(it.ov) || price, high: num(it.hv) || price, low: num(it.lv) || price,
          // 네이버 cr 값은 부호가 없어서(하락도 +) 전일 종가로 직접 계산
          volume: num(it.aq) || 0, prev_close: prev,
          change_pct: prev ? Math.round((price / prev - 1) * 10000) / 100 : num(it.cr), status: it.ms || null,
        };
      }
    }
  }));
  return out;
}

module.exports = async (req, res) => {
  const q = req.query || {};
  try {
    const codes = String(q.codes || "").split(",").filter(c => CODE.test(c));
    if (q.t === "universe") {
      const market = q.market === "KOSDAQ" ? "KOSDAQ" : "KOSPI";
      const page = Math.max(1, Math.min(40, parseInt(q.page) || 1));
      res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400");
      return res.status(200).json(await universe(market, page));
    }
    if (q.t === "daily") {
      if (!codes.length || codes.length > 30) return res.status(400).json({ error: "codes 1~30개" });
      const count = Math.max(30, Math.min(500, parseInt(q.count) || 260));
      const out = {};
      await Promise.all(codes.map(async c => { try { out[c] = await daily(c, count); } catch (e) { out[c] = null; } }));
      // 장중에는 오늘 봉이 바뀌므로 짧게, 그 외엔 길게 캐시 (브라우저가 날짜 파라미터를 붙여 하루 단위로 갈림)
      res.setHeader("Cache-Control", "public, s-maxage=900, stale-while-revalidate=3600");
      return res.status(200).json(out);
    }
    if (q.t === "quote") {
      if (!codes.length || codes.length > 1000) return res.status(400).json({ error: "codes 1~1000개" });
      res.setHeader("Cache-Control", "public, s-maxage=5");
      return res.status(200).json(await quotes(codes));
    }
    if (q.t === "ping") return res.status(200).json({ ok: true, region: process.env.VERCEL_REGION || null });
    return res.status(400).json({ error: "t=universe|daily|quote|ping" });
  } catch (e) {
    return res.status(502).json({ error: String(e && e.message || e).slice(0, 300) });
  }
};
