// Lumen Search: Express server that proxies the Geekflare Search API (no credit card on free tier).
// Run: npm install && npm start   (put your key in .env first)
require("dotenv").config();
const express = require("express");
const path = require("path");

const KEY = process.env.GEEKFLARE_API_KEY;
const PORT = process.env.PORT || 3000;
const USE_SERP = process.env.GOOGLE_SERP === "true"; // true = real Google page (first ~10 results only)
const PER_PAGE = 10, FETCH_LIMIT = 50; // one API call fetches 50 results; pages 1-5 are served from cache
const app = express();
app.use(express.static(path.join(__dirname, "public")));

const cache = new Map(), hits = new Map();
const TTL = 30 * 60 * 1000; // cache 30 min so paging and repeat searches cost no credits
function limiter(max) { return (req, res, next) => {
  const now = Date.now(), ip = req.ip;
  const h = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (h.length >= max) return res.status(429).json({ error: "Too many requests. Wait a minute." });
  h.push(now); hits.set(ip, h); next();
}; }
app.use("/api/search", limiter(30));
app.use("/api/suggest", limiter(200));

const TIME = { pd: "d", pw: "w", pm: "m", py: "y" };
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };

async function callApi(body) {
  const r = await fetch("https://api.geekflare.com/search", {
    method: "POST",
    headers: { "x-api-key": KEY, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  const failed = !r.ok || j.apiStatus === "failure";
  if (failed) console.error("Geekflare error", r.status, JSON.stringify(j).slice(0, 500), "request:", JSON.stringify(body));
  return { r, j, failed };
}

async function fetchAll(q, kind, time) {
  const body = { query: q, limit: kind === "images" ? 30 : FETCH_LIMIT, source: kind };
  if (time) body.time = time;
  if (USE_SERP) { body.serp = true; body.limit = 10; }
  let { r, j, failed } = await callApi(body);
  if (failed && kind === "images") {            // retry images in the simplest form
    ({ r, j, failed } = await callApi({ query: q, source: "images" }));
  }
  if (failed) {
    const e = new Error(`${j.message || j.error || "Search failed"} (code ${j.apiCode || r.status})`);
    e.status = r.status === 401 || r.status === 403 ? 401 : 502; throw e;
  }
  let data = j.data;
  if (USE_SERP && data && !Array.isArray(data)) data = data[kind === "web" ? "organic" : kind] || [];
  if (!Array.isArray(data)) data = [];
  return data.map(x => kind === "images"
    ? { title: x.title, url: x.sourceUrl || x.imageUrl, thumb: x.imageUrl || x.thumbnail }
    : { title: x.title, url: x.url || x.link, snippet: x.snippet || x.description || "",
        age: x.date || "", site: x.source || host(x.url || x.link) })
    .filter(x => x.url);
}

app.get("/api/search", async (req, res) => {
  if (!KEY) return res.status(500).json({ error: "GEEKFLARE_API_KEY is missing in .env" });
  const q = String(req.query.q || "").trim().slice(0, 400);
  const kind = ["web", "news", "images"].includes(req.query.type) ? req.query.type : "web";
  const time = TIME[req.query.time] || "";
  const page = Math.min(Math.max(+req.query.page || 1, 1), 10);
  if (!q) return res.status(400).json({ error: "Type something to search." });

  const ck = [q, kind, time].join("|");
  try {
    const t0 = Date.now();
    let hit = cache.get(ck), cached = true;
    if (!hit || Date.now() - hit.t > TTL) {
      cached = false;
      hit = { t: Date.now(), list: await fetchAll(q, kind, time) };
      cache.set(ck, hit);
      if (cache.size > 300) cache.delete(cache.keys().next().value);
    }
    const per = kind === "images" ? 30 : PER_PAGE;
    res.json({
      q, kind, cached, ms: Date.now() - t0,
      pages: Math.max(1, Math.ceil(hit.list.length / per)),
      results: hit.list.slice((page - 1) * per, page * per),
    });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.status === 401 ? "API key rejected. Check GEEKFLARE_API_KEY in .env." : e.message });
  }
});

// ---- instant keyword suggestions (free, no key): Google first, DuckDuckGo as backup ----
const sugCache = new Map();
async function getJson(url) {
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(2500) });
  if (!r.ok) throw new Error("bad status");
  return r.json();
}
app.get("/api/suggest", async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 100);
  if (!q) return res.json({ suggestions: [] });
  const hit = sugCache.get(q.toLowerCase());
  if (hit && Date.now() - hit.t < 3600000) return res.json({ suggestions: hit.s });
  let s = [];
  try { s = (await getJson("https://suggestqueries.google.com/complete/search?client=firefox&hl=en&gl=in&q=" + encodeURIComponent(q)))[1] || []; } catch (e) {}
  if (!s.length) {
    try { s = (await getJson("https://duckduckgo.com/ac/?type=list&q=" + encodeURIComponent(q)))[1] || []; } catch (e) {}
  }
  s = s.filter(x => typeof x === "string").slice(0, 8);
  if (s.length) { sugCache.set(q.toLowerCase(), { t: Date.now(), s }); if (sugCache.size > 2000) sugCache.delete(sugCache.keys().next().value); }
  res.json({ suggestions: s });
});

app.listen(PORT, () => console.log(`Lumen running at http://localhost:${PORT}`));
