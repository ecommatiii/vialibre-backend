import "dotenv/config";
import express from "express";
import cors from "cors";

const app = express();
app.use(cors());

const FINNHUB_KEY = process.env.FINNHUB_API_KEY;
const BASE = "https://finnhub.io/api/v1";

if (!FINNHUB_KEY) {
  console.warn(
    "⚠️  Falta FINNHUB_API_KEY en el entorno. Crea un archivo .env a partir de .env.example."
  );
}

// Cesta de tickers representativos por sector. Ajusta libremente.
const TICKER_BASKETS = {
  tecnologia: ["AAPL", "MSFT", "NVDA", "GOOGL"],
  inmobiliario: ["PLD", "AMT", "SPG", "O"],
  "materias-primas": ["XOM", "CVX", "FCX", "NEM"],
  estetica: ["EL", "COTY", "ULTA", "LVMUY"],
};

// Un solo símbolo de referencia por sector para calcular el score (en vez de uno por empresa):
// reduce a la mitad las peticiones a Finnhub por pestaña.
const SECTOR_PROXY = {
  tecnologia: "QQQ",
  inmobiliario: "VNQ",
  "materias-primas": "DBC",
  estetica: "EL",
};

// Cache simple en memoria para no agotar la cuota de la API con cada visita.
const cache = new Map();
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutos

function getCached(key) {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.data;
  return null;
}
function setCached(key, data) {
  cache.set(key, { data, expires: Date.now() + CACHE_TTL_MS });
}
function setCachedWithTtl(key, data, ttlMs) {
  cache.set(key, { data, expires: Date.now() + ttlMs });
}

// Si Finnhub devuelve 429 (demasiadas peticiones), espera un poco y reintenta antes de rendirse.
async function finnhubGet(path, params = {}, attempt = 0) {
  const url = new URL(BASE + path);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  url.searchParams.set("token", FINNHUB_KEY);
  const response = await fetch(url);

  if (response.status === 429 && attempt < 2) {
    await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    return finnhubGet(path, params, attempt + 1);
  }
  if (!response.ok) {
    console.error(`Finnhub GET ${path} failed: ${response.status}`);
    throw new Error(`Finnhub ${path} devolvió ${response.status}`);
  }
  return response.json();
}

function isoDaysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}

// Convierte el % de variación diaria del precio en un score 0-100 para el semáforo.
// dp=0% -> 50 (neutral). Escala x8 para que movimientos típicos (±2-6%) crucen las zonas.
function scoreFromChangePercent(dp) {
  if (typeof dp !== "number" || Number.isNaN(dp)) return null;
  const score = Math.round(50 + dp * 8);
  return Math.max(0, Math.min(100, score));
}

// Noticias generales de mercado o de divisas. Usan un "termómetro" (índice o par de referencia)
// como aproximación de score, ya que no están ligadas a una sola empresa.
async function getGeneralNews(finnhubCategory, ourCategory, proxySymbol) {
  const cacheKey = `general:${finnhubCategory}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const [items, quote] = await Promise.all([
    finnhubGet("/news", { category: finnhubCategory }),
    proxySymbol ? finnhubGet("/quote", { symbol: proxySymbol }).catch(() => null) : Promise.resolve(null),
  ]);
  const score = quote ? scoreFromChangePercent(quote.dp) : null;

  const mapped = items.slice(0, 12).map((n) => ({
    id: `${finnhubCategory}-${n.id}`,
    category: ourCategory,
    title: n.headline,
    source: n.source,
    time: new Date(n.datetime * 1000).toISOString(),
    summary: n.summary,
    score,
  }));

  if (mapped.length > 0) setCached(cacheKey, mapped);
  return mapped;
}

// Noticias por sector: junta company-news de la cesta + una sola variación de precio de referencia.
async function getSectorNews(sector) {
  const cacheKey = `sector:${sector}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const tickers = TICKER_BASKETS[sector];
  const proxySymbol = SECTOR_PROXY[sector];
  const from = isoDaysAgo(7);
  const to = isoDaysAgo(0);

  const [newsLists, quote] = await Promise.all([
    Promise.all(tickers.map((symbol) => finnhubGet("/company-news", { symbol, from, to }).catch(() => []))),
    proxySymbol ? finnhubGet("/quote", { symbol: proxySymbol }).catch(() => null) : Promise.resolve(null),
  ]);

  const score = scoreFromChangePercent(quote?.dp);

  const merged = tickers
    .flatMap((symbol, i) =>
      newsLists[i].slice(0, 3).map((n) => ({
        id: `${symbol}-${n.id}`,
        category: sector,
        title: n.headline,
        source: n.source,
        time: new Date(n.datetime * 1000).toISOString(),
        summary: n.summary,
        score,
      }))
    )
    .sort((a, b) => new Date(b.time) - new Date(a.time))
    .slice(0, 9);

  if (merged.length > 0) setCached(cacheKey, merged);
  return merged;
}

app.get("/api/news", async (req, res) => {
  const category = req.query.category || "todas";
  try {
    let data;
    if (category === "todas") {
      data = await getGeneralNews("general", "todas", "SPY");
    } else if (category === "divisas") {
      data = await getGeneralNews("forex", "divisas", "OANDA:EUR_USD");
    } else if (TICKER_BASKETS[category]) {
      data = await getSectorNews(category);
    } else {
      return res.status(400).json({ error: "Categoría desconocida" });
    }
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: "No se pudo obtener noticias en este momento" });
  }
});

// Cinta de cotizaciones para el ticker superior. Usa ETFs/pares como proxy de índices/materias primas.
const TICKER_TAPE = [
  { label: "S&P 500 (SPY)", symbol: "SPY" },
  { label: "Nasdaq 100 (QQQ)", symbol: "QQQ" },
  { label: "Gold (GLD)", symbol: "GLD" },
  { label: "Oil (USO)", symbol: "USO" },
  { label: "EUR/USD", symbol: "OANDA:EUR_USD" },
  { label: "Bitcoin", symbol: "BINANCE:BTCUSDT" },
];

app.get("/api/tickers", async (req, res) => {
  const cacheKey = "tickers";
  const cached = getCached(cacheKey);
  if (cached) return res.json(cached);

  try {
    const data = await Promise.all(
      TICKER_TAPE.map(async (t) => {
        const q = await finnhubGet("/quote", { symbol: t.symbol }).catch(() => null);
        const change = typeof q?.dp === "number" ? q.dp : 0;
        return {
          label: t.label,
          change: `${change >= 0 ? "+" : ""}${change.toFixed(2)}%`,
          dir: change >= 0 ? "up" : "down",
        };
      })
    );
    setCached(cacheKey, data);
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: "No se pudieron obtener cotizaciones" });
  }
});

// Búsqueda libre: resuelve el nombre/empresa a un símbolo real y trae sus noticias.
app.get("/api/search", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) return res.status(400).json({ error: "Falta el parámetro q" });

  const cacheKey = `search:${q.toLowerCase()}`;
  const cached = getCached(cacheKey);
  if (cached) return res.json(cached);

  try {
    const result = await finnhubGet("/search", { q });
    const candidates = result.result || [];
    // Prioriza el ticker principal de EE. UU. (sin sufijo de bolsa como ".MX" o ".DE"),
    // porque Finnhub suele tener más cobertura de noticias para esos.
    const match =
      candidates.find((r) => r.type === "Common Stock" && !r.symbol.includes(".")) ||
      candidates.find((r) => r.type === "Common Stock") ||
      candidates[0];
    if (!match) return res.json([]);

    const from = isoDaysAgo(14);
    const to = isoDaysAgo(0);
    const [news, quote] = await Promise.all([
      finnhubGet("/company-news", { symbol: match.symbol, from, to }).catch(() => []),
      finnhubGet("/quote", { symbol: match.symbol }).catch(() => null),
    ]);
    const score = scoreFromChangePercent(quote?.dp);

    const mapped = news.slice(0, 9).map((n) => ({
      id: `${match.symbol}-${n.id}`,
      category: "todas",
      title: n.headline,
      source: n.source,
      time: new Date(n.datetime * 1000).toISOString(),
      summary: n.summary,
      score,
    }));

    if (mapped.length > 0) setCached(cacheKey, mapped);
    res.json(mapped);
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: "No se pudo completar la búsqueda" });
  }
});

// Resuelve un nombre/empresa a su símbolo, para el buscador del gráfico (una sola llamada, sin noticias).
app.get("/api/resolve-symbol", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (!q) return res.status(400).json({ error: "Falta el parámetro q" });

  const cacheKey = `resolve:${q.toLowerCase()}`;
  const cached = getCached(cacheKey);
  if (cached) return res.json(cached);

  try {
    const result = await finnhubGet("/search", { q });
    const candidates = result.result || [];
    const match =
      candidates.find((r) => r.type === "Common Stock" && !r.symbol.includes(".")) ||
      candidates.find((r) => r.type === "Common Stock") ||
      candidates[0];
    if (!match) return res.json(null);

    const data = { symbol: match.symbol, description: match.description };
    setCached(cacheKey, data);
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: "No se pudo resolver el símbolo" });
  }
});

// Calendario económico de EE. UU.: Finnhub no lo ofrece de forma fiable en el plan gratuito,
// así que aquí usamos la API de Claude con búsqueda web (requiere tu propia ANTHROPIC_API_KEY).
// Se cachea 12h porque estos datos casi no cambian en el día y cada llamada tiene coste.
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;
const ECON_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

function econCalendarPrompt() {
  return `Search the web for the US economic calendar for the next 7 days (CPI, non-farm payrolls, Fed rate decision, GDP, retail sales, jobless claims, etc.). Return ONLY a JSON array (no extra text, no markdown) with at most 8 events, each with exactly this format:
{"date": string (e.g. "Jul 18"), "time": string (approximate time, e.g. "14:30" or "All day"), "event": string (indicator name in English), "importance": "high" | "medium" | "low"}
Sort by date ascending. Respond with ONLY the JSON array, nothing else.`;
}

app.get("/api/economic-calendar", async (req, res) => {
  if (!ANTHROPIC_KEY) {
    return res.status(501).json({
      error: "Calendario económico no configurado: falta ANTHROPIC_API_KEY en el servidor.",
    });
  }

  const cacheKey = "econ-calendar";
  const cached = getCached(cacheKey);
  if (cached) return res.json(cached);

  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": ANTHROPIC_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        max_tokens: 1024,
        messages: [{ role: "user", content: econCalendarPrompt() }],
        tools: [{ type: "web_search_20250305", name: "web_search" }],
      }),
    });
    if (!response.ok) throw new Error(`Anthropic API respondió ${response.status}`);
    const data = await response.json();
    const text = (data.content || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    const cleaned = text.replace(/```json/gi, "").replace(/```/g, "").trim();
    const start = cleaned.indexOf("[");
    const end = cleaned.lastIndexOf("]");
    if (start === -1 || end === -1) throw new Error("Formato inesperado de respuesta");
    const events = JSON.parse(cleaned.slice(start, end + 1));

    setCachedWithTtl(cacheKey, events, ECON_CACHE_TTL_MS);
    res.json(events);
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: "No se pudo obtener el calendario económico" });
  }
});

app.get("/", (req, res) => {
  res.send("VíaLibre backend activo. Prueba /api/news?category=todas o /api/tickers");
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`VíaLibre backend escuchando en el puerto ${PORT}`));
