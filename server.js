// Минимальный backend-прокси без зависимостей. Нужен Node.js 18+.
// Ключ провайдера хранится только в переменных окружения (файл .env), в браузер не попадает.
const http = require("http");
const fs = require("fs");
const fsp = fs.promises;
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
  API_URL = process.env.OPENAI_API_KEY
    ? "https://api.openai.com/v1/chat/completions"
    : "https://openrouter.ai/api/v1/chat/completions",
  API_KEY = process.env.OPENAI_API_KEY || process.env.API_KEY || "",
  DEFAULT_MODEL = "gpt-6.2-sol",
  ACCESS_TOKEN = "",          // если задан — клиент с этим токеном работает без лимитов (это вы, владелец)
  ALLOWED_ORIGIN = "*",       // для публичного размещения укажите свой домен
  TAVILY_KEY = "",            // необязательно: ключ tavily.com для поиска (иначе DuckDuckGo)
  RATE_LIMIT = 30,            // запросов в минуту с одного IP (защита от всплесков)
  // --- Постоянное хранилище. Выберите ОДИН вариант (см. .env.example) ---
  DATA_DIR = "",              // папка для файлов; на Render — путь монтирования платного диска, напр. /var/data
  SUPABASE_URL = "",          // ИЛИ внешняя бесплатная БД: https://xxxx.supabase.co
  SUPABASE_KEY = "",          //   секретный ключ (service_role / secret) — только на сервере!
  // --- Лимиты на аккаунт, в сутки (0 = без лимита) ---
  DAILY_LIMIT = 50,           // сообщений ИИ
  IMAGE_LIMIT = 5,            // картинок (они дороже текста)
  SEARCH_LIMIT = 30,          // поисков в интернете
  LIMIT_TZ = "Europe/Moscow", // когда наступает новый день
  UNLIMITED_USERS = "",       // логины через запятую, для которых лимитов нет
  // --- Генерация картинок («NovAI Art»). Включается, если задан IMAGE_MODEL ---
  IMAGE_MODEL = "",           // настоящая модель провайдера; пользователи её не видят
  IMAGE_API_URL = "",         // по умолчанию берётся из API_URL
  IMAGE_API_KEY = "",         // по умолчанию = API_KEY
  IMAGE_STYLE = "",           // "openrouter" (картинка приходит из chat/completions) или "openai" (/images/generations)
  IMAGE_MODALITIES = "image,text", // только для openrouter; для чисто графических моделей (Flux и т.п.) — "image"
  IMAGE_SIZE = "1024x1024",   // только для openai-стиля
  // --- GigaChat (Сбер). Включается, если задан GIGACHAT_AUTH_KEY ---
  // --- Запасной провайдер Groq: включается, если задан GROQ_API_KEY. Берётся, когда основной даёт 429/5xx/ошибку ключа ---
  GROQ_API_KEY = "",
  GROQ_MODELS = "llama-3.3-70b-versatile,openai/gpt-oss-120b,llama-3.1-8b-instant",
  GROQ_URL = "https://api.groq.com/openai/v1/chat/completions",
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
  "novai-flash": { label: "NovAI Flash · быстрая", models: ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-astra"] },
  "novai-pro": { label: "NovAI Pro · умная", models: ["gpt-6.2-sol", "gpt-6-luna", "gpt-6.2-astra"] },
  "novai-max": { label: "NovAI Max · самая мощная", models: ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna"] },
  "novai-lite": { label: "NovAI Lite · лёгкая", models: ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-astra"] },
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

if (!API_KEY && !GIGA) console.warn("⚠ OPENAI_API_KEY (или API_KEY) не задан — запросы к ИИ будут отклонены.");

// ---------- Картинки («NovAI Art») ----------
const IMG_STYLE = IMAGE_STYLE || (/openrouter/i.test(IMAGE_API_URL || API_URL) ? "openrouter" : "openai");
const IMG_URL = IMAGE_API_URL || (IMG_STYLE === "openrouter" ? API_URL : API_URL.replace(/\/chat\/completions\/?$/, "/images/generations"));
const IMG_KEY = IMAGE_API_KEY || API_KEY;
const IMG_ON = !!(IMAGE_MODEL && IMG_KEY && IMG_URL);
const IMG_ALIAS = { id: "novai-art", label: "NovAI Art · рисует картинки" };
if (IMAGE_MODEL && !IMG_ON) console.warn("⚠ IMAGE_MODEL задан, но нет ключа или адреса — картинки отключены.");

// Прячем реальные названия моделей из текстов ошибок провайдера.
const hide = (s) => String(s).replace(/models\/[\w.\-]+|(?:google|openai|meta-llama|black-forest-labs|stability-ai)\/[\w.\-:]+|gemini[\w.\-]*|imagen[\w.\-]*|gpt-image[\w.\-]*|dall-e[\w.\-]*/gi, "модель");
const provMsg = (txt) => { let m = txt; try { const j = JSON.parse(txt); m = (Array.isArray(j) ? j[0] : j).error?.message || j.message || txt; } catch {} return hide(m).slice(0, 300); };

async function genImage(prompt, signal) {
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${IMG_KEY}` };
  let body;
  if (IMG_STYLE === "openrouter")
    body = { model: IMAGE_MODEL, messages: [{ role: "user", content: prompt }], modalities: IMAGE_MODALITIES.split(",").map((s) => s.trim()).filter(Boolean) };
  else {
    body = { model: IMAGE_MODEL, prompt, n: 1, size: IMAGE_SIZE };
    if (!/^gpt-image/i.test(IMAGE_MODEL)) body.response_format = "b64_json";
  }
  const r = await fetch(IMG_URL, { method: "POST", headers, body: JSON.stringify(body), signal });
  const txt = await r.text();
  if (!r.ok) { const e = new Error(provMsg(txt)); e.status = r.status; throw e; }
  let j; try { j = JSON.parse(txt); } catch { j = null; }
  let img = "", note = "";
  if (IMG_STYLE === "openrouter") {
    const m = j?.choices?.[0]?.message, im = m?.images?.[0];
    img = im?.image_url?.url || im?.imageUrl?.url || "";
    note = typeof m?.content === "string" ? m.content : "";
  } else {
    const d = j?.data?.[0];
    if (d?.b64_json) img = "data:image/png;base64," + d.b64_json;
    else if (/^https:\/\//.test(d?.url || "")) {
      const ir = await fetch(d.url, { signal });
      const buf = Buffer.from(await ir.arrayBuffer());
      if (ir.ok && buf.length < 15e6) img = `data:${ir.headers.get("content-type") || "image/png"};base64,${buf.toString("base64")}`;
    }
  }
  if (!/^data:image\//.test(img)) {
    const e = new Error(note ? hide(note).slice(0, 250) : "Модель не вернула картинку. Попробуйте переформулировать запрос.");
    e.status = 422; throw e;
  }
  return img;
}

// ---------- Постоянное хранилище ----------
// Два режима, код приложения одинаков:
//   • SUPABASE_URL + SUPABASE_KEY — внешняя БД (работает и на бесплатном Render);
//   • иначе — файлы в DATA_DIR (на Render нужен платный диск, иначе всё пропадёт при перезапуске).
const DATA = DATA_DIR || path.join(__dirname, "data");
const SB = !!(SUPABASE_URL && SUPABASE_KEY);
const sbBase = SUPABASE_URL.replace(/\/+$/, "") + "/rest/v1/kv";
const sbHead = { apikey: SUPABASE_KEY, "Content-Type": "application/json" };
if (SUPABASE_KEY.startsWith("eyJ")) sbHead.Authorization = "Bearer " + SUPABASE_KEY; // старые ключи — JWT, новые (sb_secret_…) идут только в apikey
const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");
// Имена файлов совместимы со старой версией: users.json и u_<sha1 логина>.json
const fileOf = (k) => path.join(DATA, k === "users" ? "users.json" : k.startsWith("u:") ? "u_" + sha1(k.slice(2)) + ".json" : "k_" + sha1(k) + ".json");

async function kvGet(k) {
  if (SB) {
    const r = await fetch(`${sbBase}?k=eq.${encodeURIComponent(k)}&select=v`, { headers: sbHead, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`хранилище ответило ${r.status}`);
    const a = await r.json();
    return a.length ? a[0].v : null;
  }
  try { return JSON.parse(await fsp.readFile(fileOf(k), "utf8")); }
  catch (e) { if (e.code === "ENOENT") return null; throw e; }
}
async function kvSet(k, v) {
  if (SB) {
    const r = await fetch(sbBase, { method: "POST", headers: { ...sbHead, Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ k, v }), signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`хранилище ответило ${r.status}`);
    return;
  }
  const f = fileOf(k), t = f + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
  await fsp.writeFile(t, JSON.stringify(v)); await fsp.rename(t, f);
}

const { REQUIRE_LOGIN = "1", ALLOW_REGISTER = "1", AUTH_SECRET = "", GOOGLE_CLIENT_ID = "" } = process.env;
let SECRET = "";
let USERS = {};                    // все аккаунты держим в памяти; запись — сразу в хранилище
let usersQ = Promise.resolve();
const saveUsers = () => { const p = usersQ.then(() => kvSet("users", USERS)); usersQ = p.catch(() => {}); return p; };
const hash = (p, sl) => crypto.scryptSync(p, sl, 32).toString("hex");
const mac = (v) => crypto.createHmac("sha256", SECRET).update(v).digest("base64url");
const sign = (n) => { const b = Buffer.from(n).toString("base64url"), e = Date.now() + 30 * 864e5; return `${b}.${e}.${mac(b + "." + e)}`; };
const who = (req) => { const [b, e, sg] = (req.headers.authorization || "").replace(/^Bearer /, "").split("."); return sg && +e > Date.now() && sg === mac(b + "." + e) ? Buffer.from(b, "base64url").toString() : null; };
const allowed = (req) => (!ACCESS_TOKEN && !REQUIRE_LOGIN) || (ACCESS_TOKEN && req.headers.authorization === `Bearer ${ACCESS_TOKEN}`) || (REQUIRE_LOGIN && !!who(req));

// ---------- Лимиты ----------
// IP-лимит — только от всплесков. Суточный лимит считается по аккаунту.
const hits = new Map();
const ipOf = (req) => String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "?";
const limited = (ip) => {
  const now = Date.now(), a = (hits.get(ip) || []).filter((t) => now - t < 60000);
  a.push(now); hits.set(ip, a);
  return a.length > RATE_LIMIT;
};
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.length || now - a[a.length - 1] > 60000) hits.delete(k); }, 60000).unref();

const num = (v, d) => (v !== "" && Number.isFinite(+v) ? +v : d);
const LIM = { chat: num(DAILY_LIMIT, 50), img: num(IMAGE_LIMIT, 5), search: num(SEARCH_LIMIT, 30) };
const FREE = new Set(UNLIMITED_USERS.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
const RESET = LIMIT_TZ === "Europe/Moscow" ? "в полночь по Москве" : `в полночь (${LIMIT_TZ})`;
let usage = { day: "", u: {} }, dirty = false;
const dayKey = () => { try { return new Date().toLocaleDateString("sv-SE", { timeZone: LIMIT_TZ }); } catch { return new Date().toISOString().slice(0, 10); } };
function roll() { const d = dayKey(); if (usage.day !== d) { usage = { day: d, u: {} }; dirty = true; } }
// Кого считаем: владельца с ACCESS_TOKEN и логины из UNLIMITED_USERS — никого (null); остальных — по аккаунту.
function subjectOf(req) {
  if (ACCESS_TOKEN && req.headers.authorization === `Bearer ${ACCESS_TOKEN}`) return null;
  const n = who(req);
  if (n) return FREE.has(n) ? null : "u:" + n;
  return "ip:" + ipOf(req); // без входа (только если REQUIRE_LOGIN=0)
}
function spend(subj, kind) {
  const lim = LIM[kind];
  if (!subj || !lim) return { ok: true, left: null, limit: null };
  roll();
  const u = (usage.u[subj] ||= { chat: 0, img: 0, search: 0 });
  if (u[kind] >= lim) return { ok: false, left: 0, limit: lim };
  u[kind]++; dirty = true;
  return { ok: true, left: lim - u[kind], limit: lim };
}
function refund(subj, kind) { const u = subj && usage.u[subj]; if (u && u[kind] > 0) { u[kind]--; dirty = true; } } // провайдер упал — запрос не считаем
function quotaOf(subj) {
  roll(); const u = (subj && usage.u[subj]) || {};
  const q = (k) => ({ used: u[k] || 0, limit: subj && LIM[k] ? LIM[k] : null });
  return { chat: q("chat"), img: q("img"), search: q("search") };
}
async function flushUsage() {
  if (!dirty) return; dirty = false;
  try { await kvSet("usage", usage); } catch (e) { dirty = true; console.warn("usage:", e.message); }
}

const send = (res, code, msg, errCode) => {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { message: msg, code: errCode } }));
};
const json = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(obj)); };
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

async function handle(req, res) {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, PUT, OPTIONS");
  res.setHeader("Access-Control-Expose-Headers", "X-Quota");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(path.join(__dirname, "index.html")).pipe(res);
  }
  if (req.method === "GET" && STATIC[req.url]) {
    res.writeHead(200, { "Content-Type": STATIC[req.url], "Cache-Control": "no-cache" });
    return fs.createReadStream(path.join(__dirname, req.url.slice(1))).on("error", () => res.end()).pipe(res);
  }
  if (req.method === "GET" && req.url === "/api/config") return json(res, 200, { googleClientId: GOOGLE_CLIENT_ID || null });

  if (req.url === "/api/google" && req.method === "POST") {
    if (!GOOGLE_CLIENT_ID) return send(res, 404, "Вход через Google не настроен.");
    if (limited(ipOf(req))) return send(res, 429, "Слишком много запросов, подождите минуту.");
    let b; try { b = await readJson(req, 1e4); } catch { return send(res, 400, "Некорректный запрос."); }
    let j;
    try {
      const r = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(String(b.credential || "")), { signal: AbortSignal.timeout(10000) });
      j = await r.json();
      if (!r.ok || j.aud !== GOOGLE_CLIENT_ID || String(j.email_verified) !== "true" || !j.email) return send(res, 401, "Google не подтвердил вход.");
    } catch { return send(res, 502, "Не удалось проверить вход через Google."); }
    const n = String(j.email).toLowerCase();
    if (!USERS[n]) {
      if (ALLOW_REGISTER === "0") return send(res, 403, "Регистрация закрыта.");
      USERS[n] = { g: 1 };
      try { await saveUsers(); } catch (e) { delete USERS[n]; console.error("users:", e.message); return send(res, 503, "Хранилище недоступно, попробуйте позже."); }
    }
    return json(res, 200, { token: sign(n), user: n });
  }
  if (req.url === "/api/auth" && req.method === "POST") {
    if (limited(ipOf(req))) return send(res, 429, "Слишком много запросов, подождите минуту.");
    let b; try { b = await readJson(req, 1e4); } catch { return send(res, 400, "Некорректный запрос."); }
    const n = String(b.user || "").trim().toLowerCase(), pw = String(b.pass || "");
    if (!/^[\w.\-]{3,32}$/.test(n) || pw.length < 6) return send(res, 400, "Логин: 3–32 символа (буквы, цифры, . _ -), пароль: от 6 символов.");
    if (b.mode === "register") {
      if (ALLOW_REGISTER === "0") return send(res, 403, "Регистрация закрыта.");
      if (USERS[n]) return send(res, 409, "Такой логин уже занят.");
      const sl = crypto.randomBytes(16).toString("hex"); USERS[n] = { s: sl, h: hash(pw, sl) };
      try { await saveUsers(); } catch (e) { delete USERS[n]; console.error("users:", e.message); return send(res, 503, "Хранилище недоступно, попробуйте позже."); }
    } else if (!USERS[n] || !USERS[n].s || USERS[n].h !== hash(pw, USERS[n].s)) return send(res, 401, "Неверный логин или пароль.");
    return json(res, 200, { token: sign(n), user: n });
  }
  if (req.url === "/api/sync" && (req.method === "GET" || req.method === "PUT")) {
    const n = who(req); if (!n) return send(res, 401, "Нужно войти в аккаунт.");
    if (req.method === "GET") {
      try { return json(res, 200, (await kvGet("u:" + n)) || {}); }
      catch (e) { console.error("sync get:", e.message); return send(res, 503, "Хранилище недоступно."); }
    }
    let b; try { b = await readJson(req, 8e6); } catch { return send(res, 400, "Не удалось сохранить: некорректные данные или слишком большой объём."); }
    if (!b || typeof b !== "object" || !Array.isArray(b.chats)) return send(res, 400, "Не удалось сохранить: некорректные данные.");
    try { await kvSet("u:" + n, b); } catch (e) { console.error("sync put:", e.message); return send(res, 503, "Хранилище недоступно, данные не сохранены."); }
    return json(res, 200, {});
  }
  if (req.method === "GET" && req.url === "/api/models") {
    const list = GIGA ? [] : Object.entries(ALIASES).map(([id, v]) => ({ id, label: v.label }));
    return json(res, 200, { models: list, default: list[0]?.id || null, image: IMG_ON ? IMG_ALIAS : null });
  }
  if (req.method === "GET" && req.url === "/api/usage") {
    if (!allowed(req)) return send(res, 401, "Нужно войти в аккаунт.");
    return json(res, 200, quotaOf(subjectOf(req)));
  }
  if (req.method === "GET" && req.url.startsWith("/api/search")) {
    if (!allowed(req)) return send(res, 401, "Неверный токен доступа.");
    if (limited(ipOf(req))) return send(res, 429, "Слишком много запросов, подождите минуту.");
    const q = (new URL(req.url, "http://x").searchParams.get("q") || "").slice(0, 300);
    if (!q) return send(res, 400, "Пустой запрос.");
    const subj = subjectOf(req), sq = spend(subj, "search");
    if (!sq.ok) return send(res, 429, `Лимит поисков на сегодня исчерпан (${sq.limit}). Он обновится ${RESET}.`, "limit");
    try { return json(res, 200, { results: await webSearch(q) }); }
    catch (e) { refund(subj, "search"); return send(res, 502, "Поиск недоступен: " + e.message); }
  }

  if (req.method === "POST" && req.url === "/api/image") {
    if (!allowed(req)) return send(res, 401, "Нужно войти в аккаунт.");
    if (!IMG_ON) return send(res, 404, "Генерация картинок не настроена на сервере.");
    if (limited(ipOf(req))) return send(res, 429, "Слишком много запросов, подождите минуту.");
    let b; try { b = await readJson(req, 2e4); } catch { return send(res, 400, "Некорректный запрос."); }
    const prompt = String(b.prompt || "").replace(/\s+/g, " ").trim().slice(0, 1000);
    if (prompt.length < 2) return send(res, 400, "Опишите, что нужно нарисовать.");
    const subj = subjectOf(req), q = spend(subj, "img");
    if (!q.ok) return send(res, 429, `Лимит картинок на сегодня исчерпан (${q.limit}). Он обновится ${RESET}.`, "limit");
    const ac = new AbortController(); let timedOut = false;
    const to = setTimeout(() => { timedOut = true; ac.abort(); }, 120000);
    res.on("close", () => ac.abort());
    try {
      const image = await genImage(prompt, ac.signal);
      return json(res, 200, { image });
    } catch (e) {
      if (e.name === "AbortError" && !timedOut) return res.end(); // пользователь нажал «стоп»
      refund(subj, "img");
      if (timedOut) return send(res, 504, "Картинка не успела нарисоваться. Попробуйте ещё раз.");
      console.warn("image:", e.status || "", e.message);
      return send(res, e.status === 429 ? 429 : e.status === 422 ? 422 : 502, "Не удалось нарисовать: " + hide(e.message).slice(0, 300));
    } finally { clearTimeout(to); }
  }

  if (req.method !== "POST" || req.url !== "/api/chat") return send(res, 404, "Не найдено");

  if (!allowed(req))
    return send(res, 401, "Неверный токен доступа. Укажите его в настройках чата.");
  if (!API_KEY && !GIGA) return send(res, 500, "На сервере не задан OPENAI_API_KEY.");
  if (limited(ipOf(req))) return send(res, 429, "Слишком много запросов, подождите минуту.");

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

  // Суточный лимит на аккаунт. Списываем до запроса, возвращаем, если провайдер не ответил.
  const subj = subjectOf(req), q = spend(subj, "chat");
  if (!q.ok) return send(res, 429, `Дневной лимит исчерпан: ${q.limit} сообщений в сутки. Он обновится ${RESET}.`, "limit");

  const ac = new AbortController();
  res.on("close", () => ac.abort()); // кнопка «стоп» в браузере останавливает и запрос к провайдеру
  try {
    const key = GIGA ? await gigaToken() : API_KEY;
    let up, errText = "";
    for (let i = 0; i < models.length; i++) {
      const call = (payload) => fetch(GIGA ? GIGACHAT_URL : API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify(payload),
        signal: ac.signal,
      });
      up = await call({ ...base, model: models[i] });
      if (up.ok) { console.log("модель:", models[i]); break; }
      errText = await up.text();
      // Некоторые модели принимают только temperature по умолчанию — повторяем без него.
      if (up.status === 400 && /temperature/i.test(errText)) {
        const { temperature, ...noTemp } = base;
        up = await call({ ...noTemp, model: models[i] });
        if (up.ok) { console.log("модель (без temperature):", models[i]); break; }
        errText = await up.text();
      }
      // Лимит «запросов в минуту»: один раз ждём пару секунд и пробуем ту же модель ещё раз.
      if (up.status === 429) {
        await new Promise((r) => setTimeout(r, 2500));
        up = await call({ ...base, model: models[i] });
        if (up.ok) { console.log("модель (после паузы):", models[i]); break; }
        errText = await up.text();
      }
      console.warn(`${models[i]} → ${up.status}`);
      if (![404, 429, 500, 503].includes(up.status) || i === models.length - 1) break;
    }
    // Основной провайдер не справился — пробуем Groq.
    if (!up.ok && GROQ_API_KEY && !GIGA && [401, 402, 403, 404, 429, 500, 502, 503].includes(up.status)) {
      for (const gm of GROQ_MODELS.split(",").map((x) => x.trim()).filter(Boolean)) {
        const gr = await fetch(GROQ_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${GROQ_API_KEY}` },
          body: JSON.stringify({ ...base, model: gm }),
          signal: ac.signal,
        });
        if (gr.ok) { console.log("запасной провайдер, модель:", gm); up = gr; break; }
        const gt = await gr.text();
        console.warn(`groq ${gm} → ${gr.status}`);
        if (![400, 404, 429, 500, 503].includes(gr.status)) { errText = gt; up = gr; break; }
      }
    }
    if (!up.ok) {
      refund(subj, "chat");
      return send(res, up.status, `Провайдер ИИ: ${provMsg(errText)}`);
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", ...(q.limit ? { "X-Quota": `${q.left}/${q.limit}` } : {}) });
    Readable.fromWeb(up.body).on("error", () => res.end()).pipe(res);
  } catch (e) {
    if (e.name !== "AbortError" && !res.headersSent) { refund(subj, "chat"); send(res, 502, e.message?.startsWith("GigaChat") ? e.message : "Не удалось связаться с провайдером ИИ."); }
    else res.end();
  }
}

// ---------- Запуск ----------
async function boot() {
  if (!SB) await fsp.mkdir(DATA, { recursive: true });
  // Если хранилище недоступно, сервер НЕ стартует: так он не перезапишет аккаунты пустыми данными.
  USERS = (await kvGet("users")) || {};
  SECRET = AUTH_SECRET || (await kvGet("secret"));
  if (!SECRET) { SECRET = crypto.randomBytes(32).toString("hex"); await kvSet("secret", SECRET); }
  const u = await kvGet("usage"); if (u?.day) usage = u; roll();
  console.log(`Хранилище: ${SB ? "Supabase" : "файлы в " + DATA}. Аккаунтов: ${Object.keys(USERS).length}.`);
  console.log(`Лимиты в сутки на аккаунт: сообщений ${LIM.chat || "∞"}, картинок ${LIM.img || "∞"}, поисков ${LIM.search || "∞"}.`);
  console.log(`Картинки (NovAI Art): ${IMG_ON ? "включены" : "выключены (задайте IMAGE_MODEL)"}.`);
  if (!SB && !DATA_DIR) console.warn("⚠ Данные лежат в папке проекта. На Render (без диска) они пропадут при перезапуске: задайте SUPABASE_URL и SUPABASE_KEY или DATA_DIR.");
}
boot().then(() => {
  http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error("ошибка запроса:", e);
      if (!res.headersSent) send(res, 500, "Внутренняя ошибка сервера."); else res.end();
    });
  }).listen(PORT, () => console.log(`Готово: http://localhost:${PORT}`));
  setInterval(flushUsage, 5000).unref();
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, async () => { await flushUsage(); process.exit(0); });
}).catch((e) => {
  console.error("Не удалось подключить хранилище:", e.message);
  if (SB) console.error("Проверьте SUPABASE_URL, SUPABASE_KEY и что таблица kv создана (SQL — в .env.example).");
  process.exit(1);
});
