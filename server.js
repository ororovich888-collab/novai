// Минимальный backend-прокси без зависимостей. Нужен Node.js 18+.
// Ключ провайдера хранится только в переменных окружения (файл .env), в браузер не попадает.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");

// Простая загрузка .env
try {
  for (const l of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}

const {
  PORT = 3000,
  API_URL = "https://openrouter.ai/api/v1/chat/completions",
  API_KEY = "",
  DEFAULT_MODEL = "meta-llama/llama-3.3-70b-instruct:free",
  ACCESS_TOKEN = "",          // если задан — клиент обязан передать его как Bearer
  ALLOWED_ORIGIN = "*",       // для публичного размещения укажите свой домен
  RATE_LIMIT = 30,            // запросов в минуту с одного IP
} = process.env;

if (!API_KEY) console.warn("⚠ API_KEY не задан — запросы к ИИ будут отклонены.");

const hits = new Map();
const limited = (ip) => {
  const now = Date.now(), a = (hits.get(ip) || []).filter((t) => now - t < 60000);
  a.push(now); hits.set(ip, a);
  return a.length > RATE_LIMIT;
};

const send = (res, code, obj) => {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { message: obj } }));
};

http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(path.join(__dirname, "index.html")).pipe(res);
  }
  if (req.method !== "POST" || req.url !== "/api/chat") return send(res, 404, "Не найдено");

  if (ACCESS_TOKEN && req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`)
    return send(res, 401, "Неверный токен доступа. Укажите его в настройках чата.");
  if (!API_KEY) return send(res, 500, "На сервере не задан API_KEY.");
  if (limited(req.socket.remoteAddress)) return send(res, 429, "Слишком много запросов, подождите минуту.");

  let raw = "";
  for await (const ch of req) { raw += ch; if (raw.length > 1e6) return send(res, 413, "Запрос слишком большой."); }
  let b;
  try { b = JSON.parse(raw); } catch { return send(res, 400, "Некорректный JSON."); }
  if (!Array.isArray(b.messages) || !b.messages.length) return send(res, 400, "Нужен массив messages.");

  const payload = {
    model: b.model || DEFAULT_MODEL,
    messages: b.messages.map((m) => ({ role: String(m.role), content: String(m.content) })),
    temperature: Number.isFinite(b.temperature) ? b.temperature : 0.7,
    stream: true,
  };

  const ac = new AbortController();
  res.on("close", () => ac.abort()); // кнопка «стоп» в браузере останавливает и запрос к провайдеру
  try {
    const up = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    if (!up.ok) {
      const t = await up.text();
      let m = t; try { const j = JSON.parse(t); m = j.error?.message || j.message || t; } catch {}
      return send(res, up.status, `Провайдер ИИ: ${String(m).slice(0, 300)}`);
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    Readable.fromWeb(up.body).on("error", () => res.end()).pipe(res);
  } catch (e) {
    if (e.name !== "AbortError" && !res.headersSent) send(res, 502, "Не удалось связаться с провайдером ИИ.");
    else res.end();
  }
}).listen(PORT, () => console.log(`Готово: http://localhost:${PORT}`));
