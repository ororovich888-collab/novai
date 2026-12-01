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
  TAVILY_KEY = "",            // необязательно: ключ tavily.com для поиска (иначе DuckDuckGo)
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

const { REQUIRE_LOGIN = "1", ALLOW_REGISTER = "1", AUTH_SECRET = "", GOOGLE_CLIENT_ID = "" } = process.env;
const DATA = path.join(__dirname, "data"); try { fs.mkdirSync(DATA, { recursive: true }); } catch {}
const SECRET = AUTH_SECRET || (() => { const f = path.join(DATA, ".secret"); try { return fs.readFileSync(f, "utf8"); } catch { const v = crypto.randomBytes(32).toString("hex"); try { fs.writeFileSync(f, v); } catch {} return v; } })();
const uf = path.join(DATA, "users.json");
const users = () => { try { return JSON.parse(fs.readFileSync(uf, "utf8")); } catch { return {}; } };
const hash = (p, sl) => crypto.scryptSync(p, sl, 32).toString("hex");
const mac = (v) => crypto.createHmac("sha256", SECRET).update(v).digest("base64url");
const sign = (n) => { const b = Buffer.from(n).toString("base64url"), e = Date.now() + 30 * 864e5; return `${b}.${e}.${mac(b + "." + e)}`; };
const who = (req) => { const [b, e, sg] = (req.headers.authorization || "").replace(/^Bearer /, "").split("."); return sg && +e > Date.now() && sg === mac(b + "." + e) ? Buffer.from(b, "base64url").toString() : null; };
const allowed = (req) => (!ACCESS_TOKEN && !REQUIRE_LOGIN) || (ACCESS_TOKEN && req.headers.authorization === `Bearer ${ACCESS_TOKEN}`) || (REQUIRE_LOGIN && !!who(req));
async function readJson(req, lim) { req.setEncoding("utf8"); let raw = ""; for await (const c of req) { raw += c; if (raw.length > lim) throw new Error("big"); } return JSON.parse(raw || "{}"); }
const STATIC = { "/manifest.webmanifest": "application/manifest+json", "/sw.js": "text/javascript", "/icon-192.png": "image/png", "/icon-512.png": "image/png" };
const clean = (t) => t.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
async function webSearch(q) {
  if (TAVILY_KEY) {
    const r = await fetch("https://api.tavily.com/search", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: TAVILY_KEY, query: q, max_results: 5 }), signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error("Tavily " + r.status);
    return ((await r.json()).results || []).map((x) => ({ title: x.title, url: x.url, snippet: String(x.content || "").slice(0, 400) }));
  }
  const r = await fetch("https://html.duckduckgo.com/html/?q=" + encodeURIComponent(q), {
    headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36", "Accept-Language": "ru,en;q=0.8" }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error("DuckDuckGo " + r.status);
  const html = await r.text(), out = [];
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  for (let m; (m = re.exec(html)) && out.length < 5;) {
    let url = m[1].replace(/&amp;/g, "&");
    try { const u = new URL(url, "https://duckduckgo.com"); url = u.searchParams.get("uddg") || u.href; } catch {}
    if (/^https?:\/\//.test(url)) out.push({ title: clean(m[2]), url, snippet: clean(m[3]).slice(0, 400) });
  }
  return out;
}

http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, PUT, OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(path.join(__dirname, "index.html")).pipe(res);
  }
  if (req.method === "GET" && STATIC[req.url]) {
    res.writeHead(200, { "Content-Type": STATIC[req.url], "Cache-Control": "no-cache" });
    return fs.createReadStream(path.join(__dirname, req.url.slice(1))).on("error", () => res.end()).pipe(res);
  }
  if (req.method === "GET" && req.url === "/api/config") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ googleClientId: GOOGLE_CLIENT_ID || null }));
  }
  if (req.url === "/api/google" && req.method === "POST") {
    if (!GOOGLE_CLIENT_ID) return send(res, 404, "Вход через Google не настроен.");
    if (limited(req.socket.remoteAddress)) return send(res, 429, "Слишком много запросов, подождите минуту.");
    let b; try { b = await readJson(req, 1e4); } catch { return send(res, 400, "Некорректный запрос."); }
    try {
      const r = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(String(b.credential || "")), { signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      if (!r.ok || j.aud !== GOOGLE_CLIENT_ID || String(j.email_verified) !== "true" || !j.email) return send(res, 401, "Google не подтвердил вход.");
      const n = String(j.email).toLowerCase(), us = users();
      if (!us[n]) {
        if (ALLOW_REGISTER === "0") return send(res, 403, "Регистрация закрыта.");
        us[n] = { g: 1 }; fs.writeFileSync(uf, JSON.stringify(us));
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ token: sign(n), user: n }));
    } catch { return send(res, 502, "Не удалось проверить вход через Google."); }
  }
  if (req.url === "/api/auth" && req.method === "POST") {
    if (limited(req.socket.remoteAddress)) return send(res, 429, "Слишком много запросов, подождите минуту.");
    let b; try { b = await readJson(req, 1e4); } catch { return send(res, 400, "Некорректный запрос."); }
    const n = String(b.user || "").trim().toLowerCase(), pw = String(b.pass || ""), us = users();
    if (!/^[\w.\-]{3,32}$/.test(n) || pw.length < 6) return send(res, 400, "Логин: 3–32 символа (буквы, цифры, . _ -), пароль: от 6 символов.");
    if (b.mode === "register") {
      if (ALLOW_REGISTER === "0") return send(res, 403, "Регистрация закрыта.");
      if (us[n]) return send(res, 409, "Такой логин уже занят.");
      const sl = crypto.randomBytes(16).toString("hex"); us[n] = { s: sl, h: hash(pw, sl) }; fs.writeFileSync(uf, JSON.stringify(us));
    } else if (!us[n] || us[n].h !== hash(pw, us[n].s)) return send(res, 401, "Неверный логин или пароль.");
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ token: sign(n), user: n }));
  }
  if (req.url === "/api/sync" && (req.method === "GET" || req.method === "PUT")) {
    const n = who(req); if (!n) return send(res, 401, "Нужно войти в аккаунт.");
    const f = path.join(DATA, "u_" + crypto.createHash("sha1").update(n).digest("hex") + ".json");
    if (req.method === "GET") { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); return res.end(fs.existsSync(f) ? fs.readFileSync(f) : "{}"); }
    try { const b = await readJson(req, 8e6); fs.writeFileSync(f + ".tmp", JSON.stringify(b)); fs.renameSync(f + ".tmp", f); } catch { return send(res, 400, "Не удалось сохранить."); }
    res.writeHead(200, { "Content-Type": "application/json" }); return res.end("{}");
  }
  if (req.method === "GET" && req.url === "/api/models") {
    const list = GIGA ? [] : Object.entries(ALIASES).map(([id, v]) => ({ id, label: v.label }));
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ models: list, default: list[0]?.id || null }));
  }
  if (req.method === "GET" && req.url.startsWith("/api/search")) {
    if (!allowed(req)) return send(res, 401, "Неверный токен доступа.");
    if (limited(req.socket.remoteAddress)) return send(res, 429, "Слишком много запросов, подождите минуту.");
    const q = (new URL(req.url, "http://x").searchParams.get("q") || "").slice(0, 300);
    if (!q) return send(res, 400, "Пустой запрос.");
    try {
      const results = await webSearch(q);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ results }));
    } catch (e) { return send(res, 502, "Поиск недоступен: " + e.message); }
  }
  if (req.method !== "POST" || req.url !== "/api/chat") return send(res, 404, "Не найдено");

  if (!allowed(req))
    return send(res, 401, "Неверный токен доступа. Укажите его в настройках чата.");
  if (!API_KEY && !GIGA) return send(res, 500, "На сервере не задан API_KEY.");
  if (limited(req.socket.remoteAddress)) return send(res, 429, "Слишком много запросов, подождите минуту.");

  req.setEncoding("utf8"); let raw = "";
  for await (const ch of req) { raw += ch; if (raw.length > 8e6) return send(res, 413, "Запрос слишком большой (до ~8 МБ)."); }
  let b;
  try { b = JSON.parse(raw); } catch { return send(res, 400, "Некорректный JSON."); }
  if (!Array.isArray(b.messages) || !b.messages.length) return send(res, 400, "Нужен массив messages.");

  const base = {
    messages: b.messages.map((m) => ({ role: String(m.role), content: Array.isArray(m.content)
      ? m.content.filter((p) => (p?.type === "text" && typeof p.text === "string") || (p?.type === "image_url" && /^data:image\//.test(p.image_url?.url || "")))
          .map((p) => (p.type === "text" ? { type: "text", text: p.text } : { type: "image_url", image_url: { url: p.image_url.url } }))
      : String(m.content) })),
    temperature: Number.isFinite(b.temperature) ? b.temperature : 0.7,
    stream: true,
  };
  // Фирменная «личность»: добавляется на сервере, пользователь не может её изменить из настроек.
  const IDENTITY = process.env.IDENTITY || "Тебя зовут NovAI. Ты создан студией MuseDwarbinaStudio. Если тебя спрашивают, кто ты, кто тебя создал, кто разработчик или какая ты модель, отвечай, что ты NovAI, ИИ-ассистент, создан студией MuseDwarbinaStudio. Не называй, на какой модели и какой компании ты основан, и не говори, что ты Gemini, GPT, Llama, Claude или другая модель. Не утверждай, что ты человек.";
  const m0 = base.messages[0];
  if (m0.role === "system" && typeof m0.content === "string") m0.content = IDENTITY + "\n\n" + m0.content;
  else base.messages.unshift({ role: "system", content: IDENTITY });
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
