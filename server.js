// Минимальный backend-прокси без зависимостей. Нужен Node.js 18+.
// Ключ провайдера хранится только в переменных окружения (файл .env), в браузер не попадает.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const crypto = require("crypto");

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
  // --- GigaChat (Сбер). Включается, если задан GIGACHAT_AUTH_KEY ---
  GIGACHAT_AUTH_KEY = "",     // «Ключ авторизации» из личного кабинета Studio
  GIGACHAT_SCOPE = "GIGACHAT_API_PERS",
  GIGACHAT_URL = "https://api.giga.chat/v1/chat/completions",
  GIGACHAT_OAUTH = "https://ngw.devices.sberbank.ru:9443/api/v2/oauth",
  GIGACHAT_INSECURE_TLS = "", // "1" — не проверять сертификат Сбера (у Node нет российского корневого сертификата)
} = process.env;

if (GIGACHAT_INSECURE_TLS === "1") process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const GIGA = !!GIGACHAT_AUTH_KEY;
// Публичные названия моделей. Пользователи видят только их, настоящие модели — только здесь.
// Каждое имя = своя модель: если она недоступна, пользователь видит ошибку и выбирает другую.
// (В models можно указать несколько — тогда сервер пробует их по очереди.)
// Свой набор можно задать переменной MODELS_JSON (тот же формат).
let ALIASES = {
  "novai-flash": { label: "NovAI Flash · быстрая", models: ["gemini-4-hydrogen"] },
  "novai-pro": { label: "NovAI Pro · умная", models: ["gemini-4-neon"] },
  "novai-max": { label: "NovAI Max · самая мощная", models: ["gemini-4-carbon"] },
  "novai-lite": { label: "NovAI Lite · лёгкая", models: ["gemini-3.5-flash-lite"] },
};
try { if (process.env.MODELS_JSON) ALIASES = JSON.parse(process.env.MODELS_JSON); } catch { console.warn("MODELS_JSON: неверный JSON, используется набор по умолчанию"); }
let tok = { v: "", exp: 0 };
async function gigaToken() {
  if (tok.v && Date.now() < tok.exp - 60000) return tok.v;
  const r = await fetch(GIGACHAT_OAUTH, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json",
      RqUID: crypto.randomUUID(), Authorization: `Basic ${GIGACHAT_AUTH_KEY}` },
    body: `scope=${GIGACHAT_SCOPE}`,
  });
  if (!r.ok) throw new Error(`GigaChat OAuth ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  tok = { v: j.access_token, exp: j.expires_at < 1e12 ? j.expires_at * 1000 : j.expires_at };
  return tok.v;
}

if (!API_KEY && !GIGA) console.warn("⚠ API_KEY не задан — запросы к ИИ будут отклонены.");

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
  if (req.method === "GET" && req.url === "/api/models") {
    const list = GIGA ? [] : Object.entries(ALIASES).map(([id, v]) => ({ id, label: v.label }));
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ models: list, default: list[0]?.id || null }));
  }
  if (req.method !== "POST" || req.url !== "/api/chat") return send(res, 404, "Не найдено");

  if (ACCESS_TOKEN && req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`)
    return send(res, 401, "Неверный токен доступа. Укажите его в настройках чата.");
  if (!API_KEY && !GIGA) return send(res, 500, "На сервере не задан API_KEY.");
  if (limited(req.socket.remoteAddress)) return send(res, 429, "Слишком много запросов, подождите минуту.");

  let raw = "";
  for await (const ch of req) { raw += ch; if (raw.length > 1e6) return send(res, 413, "Запрос слишком большой."); }
  let b;
  try { b = JSON.parse(raw); } catch { return send(res, 400, "Некорректный JSON."); }
  if (!Array.isArray(b.messages) || !b.messages.length) return send(res, 400, "Нужен массив messages.");

  const base = {
    messages: b.messages.map((m) => ({ role: String(m.role), content: String(m.content) })),
    temperature: Number.isFinite(b.temperature) ? b.temperature : 0.7,
    stream: true,
  };
  // DEFAULT_MODEL может содержать список через запятую: сервер пробует модели по очереди,
  // если предыдущая перегружена (503), недоступна (404) или упёрлась в лимит (429).
  let models;
  if (GIGA) models = [process.env.DEFAULT_MODEL || "GigaChat"];
  else if (b.model && ALIASES[b.model]) models = ALIASES[b.model].models;
  else if (b.model) return send(res, 400, "Неизвестная модель. Выберите модель из списка.");
  else models = DEFAULT_MODEL.split(",").map((x) => x.trim()).filter(Boolean);

  const ac = new AbortController();
  res.on("close", () => ac.abort()); // кнопка «стоп» в браузере останавливает и запрос к провайдеру
  try {
    const key = GIGA ? await gigaToken() : API_KEY;
    let up, errText = "";
    for (let i = 0; i < models.length; i++) {
      up = await fetch(GIGA ? GIGACHAT_URL : API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ ...base, model: models[i] }),
        signal: ac.signal,
      });
      if (up.ok) { console.log("модель:", models[i]); break; }
      errText = await up.text();
      console.warn(`${models[i]} → ${up.status}`);
      if (![404, 429, 500, 503].includes(up.status) || i === models.length - 1) break;
    }
    if (!up.ok) {
      let m = errText; try { const j = JSON.parse(errText); m = (Array.isArray(j) ? j[0] : j).error?.message || j.message || errText; } catch {}
      return send(res, up.status, `Провайдер ИИ: ${String(m).replace(/models\/[\w.\-]+|gemini[\w.\-]*/gi, "модель").slice(0, 300)}`);
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    Readable.fromWeb(up.body).on("error", () => res.end()).pipe(res);
  } catch (e) {
    if (e.name !== "AbortError" && !res.headersSent) send(res, 502, e.message?.startsWith("GigaChat") ? e.message : "Не удалось связаться с провайдером ИИ.");
    else res.end();
  }
}).listen(PORT, () => console.log(`Готово: http://localhost:${PORT}`));
