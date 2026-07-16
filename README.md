# VíaLibre — backend de datos reales

Proxy en Node/Express que oculta tu clave de API y sirve dos endpoints a la app:

- `GET /api/news?category=todas|tecnologia|inmobiliario|materias-primas|divisas|estetica`
- `GET /api/tickers` — cinta de cotizaciones (S&P 500, Nasdaq, oro, petróleo, EUR/USD, Bitcoin)

Usa [Finnhub](https://finnhub.io) (60 peticiones/minuto gratis) para noticias generales, noticias por empresa y sentimiento agregado por ticker. Las noticias de "Todas" y "Divisas" no llevan ticker asociado, así que no tienen score de sentimiento (la app lo muestra como "Sin datos").

## 1. Clave de API

Crea una cuenta gratis en https://finnhub.io/register y copia tu API key.

## 2. Configuración local

```bash
cp .env.example .env
# edita .env y pega tu clave en FINNHUB_API_KEY
npm install
npm start
```

Prueba en el navegador: `http://localhost:3001/api/news?category=todas`

## 3. Desplegar (para que la app pueda acceder desde internet)

Cualquier hosting de Node sirve. Con **Render.com** (tiene capa gratuita):

1. Sube esta carpeta a un repositorio de GitHub.
2. En Render: "New +" → "Web Service" → conecta el repo.
3. Build command: `npm install` — Start command: `npm start`.
4. En "Environment", añade la variable `FINNHUB_API_KEY` con tu clave.
5. Deploy. Render te da una URL pública, ej. `https://vialibre-backend.onrender.com`.

Alternativas equivalentes: Railway.app, Fly.io, Cyclic.

⚠️ En el plan gratuito de Render, el servicio "duerme" tras varios minutos sin uso y la primera petición tras eso tarda unos segundos en responder — normal, no es un error.

## 4. Conectar la app

Copia la URL pública de tu backend y pégala en la constante `BACKEND_URL` al inicio de `vialibre-noticias-mercado.jsx`.

## Límites a tener en cuenta

- Plan gratuito de Finnhub: 60 peticiones/minuto. El backend cachea cada respuesta 5 minutos para no agotarlo.
- El score de oportunidad es el porcentaje "bullish" agregado semanal de Finnhub para ese ticker — una aproximación, no una recomendación de inversión.
- Cobertura de "Bienes Raíces" y "Estética y Belleza" se basa en una cesta fija de tickers (puedes editar `TICKER_BASKETS` en `server.js` para ajustarla).
