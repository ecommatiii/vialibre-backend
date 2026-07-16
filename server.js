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

// Cache simple en memoria para no agotar la cuota de la API con cada visita.
const cache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos

function getCached(key) {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.data;
  return null;
}
function setCached(key, data) {
  cache.set(key, { data, expires: Date.now() + CACHE_TTL_MS });
}

async function finnhubGet(path, params = {}) {
  const url = new URL(BASE + path);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  url.searchParams.set("token", FINNHUB_KEY);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Finnhub ${path} devolvió ${response.status}`);
  }
  return response.json();
}

function isoDaysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}

// Noticias generales de mercado o de divisas (sin ticker asociado -> sin score de sentimiento).
async function getGeneralNews(finnhubCategory, ourCategory) {
  const cacheKey = `general:${finnhubCategory}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const items = await finnhubGet("/news", { category: finnhubCategory });
  const mapped = items.slice(0, 12).map((n) => ({
    id: `${finnhubCategory}-${n.id}`,
    category: ourCategory,
    title: n.headline,
    source: n.source,
    time: new Date(n.datetime * 1000).toISOString(),
    summary: n.summary,
    score: null, // Finnhub no asocia sentimiento a noticias generales/forex
  }));

  setCached(cacheKey, mapped);
  return mapped;
}

// Noticias por sector: junta company-news + news-sentiment por cada ticker de la cesta.
async function getSectorNews(sector) {
  const cacheKey = `sector:${sector}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const tickers = TICKER_BASKETS[sector];
  const from = isoDaysAgo(7);
  const to = isoDaysAgo(0);

  const perTicker = await Promise.all(
    tickers.map(async (symbol) => {
      const [news, sentiment] = await Promise.all([
        finnhubGet("/company-news", { symbol, from, to }).catch(() => []),
        finnhubGet("/news-sentiment", { symbol }).catch(() => null),
      ]);

      const score = sentiment?.sentiment
        ? Math.round(sentiment.sentiment.bullishPercent * 100)
        : null;

      return news.slice(0, 3).map((n) => ({
        id: `${symbol}-${n.id}`,
        category: sector,
        title: n.headline,
        source: n.source,
        time: new Date(n.datetime * 1000).toISOString(),
        summary: n.summary,
        score,
      }));
    })
  );

  const merged = perTicker
    .flat()
    .sort((a, b) => new Date(b.time) - new Date(a.time))
    .slice(0, 9);

  setCached(cacheKey, merged);
  return merged;
}

app.get("/api/news", async (req, res) => {
  const category = req.query.category || "todas";
  try {
    let data;
    if (category === "todas") {
      data = await getGeneralNews("general", "todas");
    } else if (category === "divisas") {
      data = await getGeneralNews("forex", "divisas");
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
  { label: "Oro (GLD)", symbol: "GLD" },
  { label: "Petróleo (USO)", symbol: "USO" },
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

app.get("/", (req, res) => {
  res.send("VíaLibre backend activo. Prueba /api/news?category=todas o /api/tickers");
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`VíaLibre backend escuchando en el puerto ${PORT}`));
