import http from "node:http";

const PORT = Number(process.env.PORT || 8080);
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const ADMIN_SECRET = (process.env.ADMIN_SECRET || "1234").trim();
const PREFERRED_MODELS = (
  process.env.GEMINI_MODELS ||
  "gemini-flash-lite-latest,gemini-flash-latest,gemini-2.5-flash"
)
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

const ALLOWED_ORIGINS = new Set([
  "https://beymarjhosrtcarrasquilla-hash.github.io",
  "http://localhost:8080",
  "http://localhost:3000",
  "http://127.0.0.1:8080"
]);

// Live store info & owner AI instructions (kept in memory; synced with clients via /store-config)
let storeConfig = {
  name: "Bellajho Distribuidores",
  whatsapp: "573188851711",
  whatsappLabel: "318 885 17 11",
  address: "Sí contamos con punto físico",
  mapsUrl: "https://maps.app.goo.gl/mtvWRUDsi3nfbRTr6?g_st=iw",
  city: "Colombia",
  payments: ["Efectivo", "Nequi", "Daviplata", "Transferencia"],
  hours: "Lun–Sáb 9:00 a. m. – 7:00 p. m.",
  delivery: "Domicilio local y envíos nacionales",
  customerNote: "",
  adminNote: "",
  updatedAt: null
};
function normalizeWaDigits(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 10 && digits.startsWith("3")) return "57" + digits;
  return digits;
}
function applyStoreConfigPatch(patch = {}) {
  if (!patch || typeof patch !== "object") return storeConfig;
  const next = { ...storeConfig };
  if (typeof patch.name === "string" && patch.name.trim()) next.name = patch.name.trim().slice(0, 80);
  if (typeof patch.whatsappLabel === "string" && patch.whatsappLabel.trim()) {
    next.whatsappLabel = patch.whatsappLabel.trim().slice(0, 40);
    const digits = normalizeWaDigits(patch.whatsapp || patch.whatsappLabel);
    if (digits) next.whatsapp = digits;
  } else if (typeof patch.whatsapp === "string" && patch.whatsapp.trim()) {
    const digits = normalizeWaDigits(patch.whatsapp);
    if (digits) {
      next.whatsapp = digits;
      next.whatsappLabel = digits.startsWith("57") && digits.length === 12
        ? `${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8, 10)} ${digits.slice(10)}`
        : digits;
    }
  }
  if (typeof patch.address === "string") next.address = patch.address.trim().slice(0, 200);
  if (typeof patch.mapsUrl === "string") next.mapsUrl = patch.mapsUrl.trim().slice(0, 300);
  if (typeof patch.city === "string" && patch.city.trim()) next.city = patch.city.trim().slice(0, 80);
  if (typeof patch.hours === "string" && patch.hours.trim()) next.hours = patch.hours.trim().slice(0, 120);
  if (typeof patch.delivery === "string" && patch.delivery.trim()) next.delivery = patch.delivery.trim().slice(0, 160);
  if (Array.isArray(patch.payments) && patch.payments.length) {
    next.payments = patch.payments.map(x => String(x || "").trim()).filter(Boolean).slice(0, 8);
  }
  if (typeof patch.customerNote === "string") next.customerNote = patch.customerNote.trim().slice(0, 1000);
  if (typeof patch.adminNote === "string") next.adminNote = patch.adminNote.trim().slice(0, 1000);
  next.updatedAt = new Date().toISOString();
  storeConfig = next;
  return storeConfig;
}
function cleanStorePatch(raw = {}) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const k of ["name", "whatsapp", "whatsappLabel", "address", "mapsUrl", "city", "hours", "delivery", "customerNote", "adminNote"]) {
    if (typeof raw[k] === "string") out[k] = raw[k].trim().slice(0, k.endsWith("Note") ? 1000 : 200);
  }
  if (Array.isArray(raw.payments) && raw.payments.length) {
    out.payments = raw.payments.map(x => String(x || "").trim()).filter(Boolean).slice(0, 8);
  }
  return out;
}
function cleanProductPatch(raw = {}) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  if (typeof raw.name === "string" && raw.name.trim()) out.name = raw.name.trim().slice(0, 120);
  if (typeof raw.desc === "string") out.desc = raw.desc.trim().slice(0, 400);
  if (typeof raw.cat === "string" && raw.cat.trim()) out.cat = raw.cat.trim().slice(0, 40);
  if (raw.price !== undefined && raw.price !== null && raw.price !== "") {
    const p = Number(raw.price);
    if (!Number.isNaN(p) && p >= 0) out.price = Math.round(p);
  }
  if (raw.stock !== undefined && raw.stock !== null && raw.stock !== "") {
    const st = Number(raw.stock);
    if (!Number.isNaN(st) && st >= 0) out.stock = Math.round(st);
  }
  return out;
}

// Lightweight in-memory daily activity tracker (America/Bogota)
function bogotaParts() {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", hour12: false
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date()).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: `${parts.hour}:00` };
}

let dailyStats = createEmptyStats(bogotaParts().date);
function createEmptyStats(date) {
  return {
    date,
    messagesToday: 0,
    sessions: new Set(),
    hourlyFlow: {},
    recentQueries: [],
    missingRequests: {},
    lastCustomerAt: null
  };
}
function ensureTodayStats() {
  const { date, hour } = bogotaParts();
  if (dailyStats.date !== date) dailyStats = createEmptyStats(date);
  return { date, hour };
}
function recordCustomerActivity(sessionId, message) {
  const { hour } = ensureTodayStats();
  dailyStats.messagesToday += 1;
  const sid = String(sessionId || "anon").slice(0, 64);
  dailyStats.sessions.add(sid);
  dailyStats.hourlyFlow[hour] = (dailyStats.hourlyFlow[hour] || 0) + 1;
  dailyStats.lastCustomerAt = new Date().toISOString();
  const clean = String(message || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (clean) {
    dailyStats.recentQueries.unshift({ time: hour, text: clean });
    if (dailyStats.recentQueries.length > 10) dailyStats.recentQueries.length = 10;
  }
}
function recordMissingItem(item) {
  ensureTodayStats();
  const key = String(item || "").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 50);
  if (!key || key === "null" || key === "ninguno") return;
  dailyStats.missingRequests[key] = (dailyStats.missingRequests[key] || 0) + 1;
}
function getPublicActivitySnapshot() {
  ensureTodayStats();
  const topMissing = Object.entries(dailyStats.missingRequests)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([producto, veces]) => ({ producto, veces }));
  return {
    fechaColombia: dailyStats.date,
    haHabladoConClientesHoy: dailyStats.messagesToday > 0,
    mensajesClientesHoy: dailyStats.messagesToday,
    conversacionesUnicasHoy: dailyStats.sessions.size,
    flujoPorHora: dailyStats.hourlyFlow,
    ultimasConsultas: dailyStats.recentQueries,
    productosPedidosNoDisponibles: topMissing,
    ultimoMensajeISO: dailyStats.lastCustomerAt,
    nota: "Métrica en vivo del servidor actual (se reinicia si la instancia se apaga o se redespliega)."
  };
}

// Bounded, anonymized customer chat history (admin-only read, no raw IDs, auto-pruned)
const MAX_CHAT_SESSIONS = 80;
const MAX_MSGS_PER_SESSION = 20;
const CHAT_TTL_MS = 14 * 24 * 3600 * 1000;
const customerChats = new Map();
function shortClientTag(sid) {
  const s = String(sid || "anon");
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return "Cliente #" + Math.abs(h).toString(36).toUpperCase().slice(0, 4).padStart(4, "0");
}
function pruneCustomerChats() {
  const cutoff = Date.now() - CHAT_TTL_MS;
  for (const [k, v] of customerChats) {
    if (new Date(v.updatedAt).getTime() < cutoff) customerChats.delete(k);
  }
  while (customerChats.size > MAX_CHAT_SESSIONS) {
    let oldestKey = null, oldestTs = Infinity;
    for (const [k, v] of customerChats) {
      const t = new Date(v.updatedAt).getTime();
      if (t < oldestTs) { oldestTs = t; oldestKey = k; }
    }
    if (!oldestKey) break;
    customerChats.delete(oldestKey);
  }
}
function recordCustomerTurn(sessionId, userMsg, botReply, productNames = [], missingItem = null) {
  const sid = String(sessionId || "anon").slice(0, 64);
  const now = new Date().toISOString();
  const { date } = bogotaParts();
  let th = customerChats.get(sid);
  if (!th) {
    th = {
      id: shortClientTag(sid),
      date,
      createdAt: now,
      updatedAt: now,
      hasMissing: false,
      missingItems: [],
      messages: []
    };
    customerChats.set(sid, th);
  }
  th.date = date;
  th.updatedAt = now;
  const cleanUser = String(userMsg || "").trim().slice(0, 400);
  const cleanBot = String(botReply || "").trim().slice(0, 600);
  const cleanMissing = missingItem && String(missingItem).toLowerCase() !== "null" ? String(missingItem).trim().slice(0, 60) : null;
  if (cleanUser) th.messages.push({ role: "usr", text: cleanUser, at: now });
  if (cleanBot) {
    th.messages.push({
      role: "bot",
      text: cleanBot,
      at: now,
      products: Array.isArray(productNames) ? productNames.slice(0, 5) : [],
      missingItem: cleanMissing
    });
  }
  if (cleanMissing) {
    th.hasMissing = true;
    if (!th.missingItems.includes(cleanMissing)) th.missingItems.push(cleanMissing);
  }
  if (th.messages.length > MAX_MSGS_PER_SESSION) {
    th.messages = th.messages.slice(-MAX_MSGS_PER_SESSION);
  }
  pruneCustomerChats();
}
function listCustomerChats({ filter = "", q = "" } = {}) {
  pruneCustomerChats();
  const { date: today } = bogotaParts();
  const activeCutoff = Date.now() - 10 * 60 * 1000;
  const qNorm = String(q || "").trim().toLowerCase();
  let list = Array.from(customerChats.values())
    .map(t => ({ ...t, isActive: new Date(t.updatedAt).getTime() >= activeCutoff }))
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  if (filter === "active") list = list.filter(t => t.isActive);
  if (filter === "today") list = list.filter(t => t.date === today);
  if (filter === "missing") list = list.filter(t => t.hasMissing);
  if (qNorm) {
    list = list.filter(t =>
      t.id.toLowerCase().includes(qNorm) ||
      t.messages.some(m => (m.text || "").toLowerCase().includes(qNorm)) ||
      (t.missingItems || []).some(mi => mi.toLowerCase().includes(qNorm))
    );
  }
  return list;
}

// Technical support / change request queue (protected with X-Admin-Key)
const RADAR_WEBHOOK_URL = (process.env.RADAR_WEBHOOK_URL || "").trim();
const RADAR_WEBHOOK_SECRET = (process.env.RADAR_WEBHOOK_SECRET || "").trim();
const supportTickets = [];
function addSupportTicket({ title, details = "", priority = "normal" }) {
  const cleanTitle = String(title || "Solicitud de ajuste").trim().slice(0, 120);
  const ticket = {
    id: "SUP-" + String(Date.now()).slice(-5),
    createdAt: new Date().toISOString(),
    status: "Abierto",
    priority: priority === "alta" ? "alta" : "normal",
    title: cleanTitle,
    details: String(details || "").trim().slice(0, 600),
    forwardedToRadar: false
  };
  supportTickets.unshift(ticket);
  if (supportTickets.length > 50) supportTickets.length = 50;
  return ticket;
}
async function forwardTicketToRadar(ticket) {
  if (!RADAR_WEBHOOK_URL) return false;
  try {
    const hdr = { "Content-Type": "application/json" };
    if (RADAR_WEBHOOK_SECRET) hdr["X-Radar-Key"] = RADAR_WEBHOOK_SECRET;
    const r = await fetch(RADAR_WEBHOOK_URL, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ source: "bellajho", event: "support_ticket", ticket })
    });
    ticket.forwardedToRadar = r.ok;
    return r.ok;
  } catch {
    ticket.forwardedToRadar = false;
    return false;
  }
}
function updateSupportTicket(id, status) {
  const t = supportTickets.find(x => x.id === String(id || "").trim());
  if (!t) return null;
  const allowed = new Set(["Abierto", "En revisión", "Aprobado", "Descartado", "Resuelto"]);
  t.status = allowed.has(status) ? status : "En revisión";
  t.updatedAt = new Date().toISOString();
  return t;
}

// Orders queue synced from storefront & admin (public create, admin read/update)
const ordersStore = [];
const ALLOWED_ORDER_STATUS = new Set(["Nuevo", "Armándose", "Confirmado", "Entregado", "Cancelado"]);
const ALLOWED_PAY_STATUS = new Set(["Por pagar", "Pagado", "Contraentrega"]);
function upsertOrder(input) {
  const id = String(input.id || ("BJ-" + String(Date.now()).slice(-4) + Math.floor(Math.random() * 9))).trim().slice(0, 32);
  const existing = ordersStore.find(o => o.id === id);
  const items = Array.isArray(input.items)
    ? input.items.slice(0, 30).map(i => ({
        id: Number(i.id) || 0,
        name: String(i.name || "Producto").slice(0, 100),
        qty: Math.max(1, Number(i.qty) || 1),
        price: Math.max(0, Number(i.price) || 0)
      }))
    : [];
  const doc = existing || {
    id,
    createdAt: input.createdAt || new Date().toISOString(),
    channel: String(input.channel || "Tienda Web").slice(0, 40),
    customer: String(input.customer || "Cliente Web").slice(0, 80),
    phone: String(input.phone || "").slice(0, 30),
    payment: String(input.payment || "Por confirmar").slice(0, 40),
    note: String(input.note || "").slice(0, 300),
    items,
    total: Math.max(0, Number(input.total) || items.reduce((s, i) => s + i.qty * i.price, 0)),
    status: ALLOWED_ORDER_STATUS.has(input.status) ? input.status : "Armándose",
    paymentStatus: ALLOWED_PAY_STATUS.has(input.paymentStatus) ? input.paymentStatus : "Por pagar"
  };
  if (!existing) {
    ordersStore.unshift(doc);
    if (ordersStore.length > 200) ordersStore.length = 200;
  }
  return doc;
}
function updateOrder(id, patch) {
  const o = ordersStore.find(x => x.id === String(id || "").trim());
  if (!o) return null;
  if (patch.status && ALLOWED_ORDER_STATUS.has(patch.status)) o.status = patch.status;
  if (patch.paymentStatus && ALLOWED_PAY_STATUS.has(patch.paymentStatus)) o.paymentStatus = patch.paymentStatus;
  o.updatedAt = new Date().toISOString();
  return o;
}
function getOrdersSummary(list = ordersStore) {
  return {
    total: list.length,
    armandose: list.filter(o => o.status === "Nuevo" || o.status === "Armándose").length,
    confirmados: list.filter(o => o.status === "Confirmado").length,
    entregados: list.filter(o => o.status === "Entregado").length,
    cancelados: list.filter(o => o.status === "Cancelado").length,
    pagados: list.filter(o => o.paymentStatus === "Pagado").length,
    porPagar: list.filter(o => o.paymentStatus !== "Pagado" && o.status !== "Cancelado").length,
    valorPorCobrar: list.filter(o => o.paymentStatus !== "Pagado" && o.status !== "Cancelado").reduce((s, o) => s + (Number(o.total) || 0), 0)
  };
}

function corsHeaders(origin) {
  const allow = origin && ALLOWED_ORIGINS.has(origin) ? origin : "https://beymarjhosrtcarrasquilla-hash.github.io";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
    "Vary": "Origin"
  };
}

function sendJson(res, status, data, origin) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...corsHeaders(origin)
  });
  res.end(body);
}

function readBody(req, maxBytes = 250_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

async function callGemini(systemPrompt, history, userMessage) {
  if (!GEMINI_API_KEY) throw new Error("GEMINI_API_KEY not configured on server");

  const contents = [];
  if (Array.isArray(history)) {
    for (const h of history.slice(-6)) {
      if (!h || !h.text) continue;
      contents.push({
        role: h.role === "usr" ? "user" : "model",
        parts: [{ text: String(h.text).slice(0, 500) }]
      });
    }
  }
  contents.push({ role: "user", parts: [{ text: String(userMessage).slice(0, 800) }] });

  let lastErr = "No model responded";
  for (const model of PREFERRED_MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      let r;
      try {
        r = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: systemPrompt }] },
            contents,
            generationConfig: {
              temperature: 0.45,
              maxOutputTokens: 1024,
              responseMimeType: "application/json"
            }
          })
        });
      } catch (netErr) {
        lastErr = `${model} network error: ${String(netErr.message || netErr).slice(0, 80)}`;
        if (attempt === 0) { await new Promise(res => setTimeout(res, 600)); continue; }
        break;
      }
      if (!r.ok) {
        let msg = "";
        try { const ej = await r.json(); msg = ej?.error?.message || ""; } catch {}
        lastErr = `${model} HTTP ${r.status}${msg ? ": " + msg.slice(0, 100) : ""}`;
        if (r.status === 429 || r.status === 500 || r.status === 502 || r.status === 503) {
          if (attempt === 0) { await new Promise(res => setTimeout(res, 600)); continue; }
          break;
        }
        if (r.status === 404) break;
        throw new Error(lastErr);
      }
      const data = await r.json();
      let raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      raw = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
      try {
        const parsed = JSON.parse(raw);
        return { ...parsed, _model: model };
      } catch {
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) {
          try { return { ...JSON.parse(m[0]), _model: model }; } catch {}
        }
        return { reply: raw || "Sin respuesta.", productIds: [], _model: model };
      }
    }
  }
  throw new Error(lastErr);
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || "";
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(origin));
    return res.end();
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
    return sendJson(res, 200, {
      ok: true,
      service: "bella-jho-chat-backend",
      configured: Boolean(GEMINI_API_KEY),
      models: PREFERRED_MODELS
    }, origin);
  }

  if (req.method === "GET" && url.pathname === "/store-config") {
    return sendJson(res, 200, { ok: true, config: storeConfig }, origin);
  }

  if (req.method === "GET" && url.pathname === "/chats") {
    const provided = String(req.headers["x-admin-key"] || "").trim();
    if (ADMIN_SECRET && provided !== ADMIN_SECRET) {
      return sendJson(res, 401, { error: "No autorizado" }, origin);
    }
    const filter = (url.searchParams.get("filter") || "").trim().toLowerCase();
    const q = (url.searchParams.get("q") || "").trim();
    const chats = listCustomerChats({ filter, q });
    return sendJson(res, 200, { ok: true, count: chats.length, chats }, origin);
  }

  if (req.method === "DELETE" && url.pathname === "/chats") {
    const provided = String(req.headers["x-admin-key"] || "").trim();
    if (ADMIN_SECRET && provided !== ADMIN_SECRET) {
      return sendJson(res, 401, { error: "No autorizado" }, origin);
    }
    customerChats.clear();
    return sendJson(res, 200, { ok: true, cleared: true }, origin);
  }

  if (req.method === "GET" && url.pathname === "/stats") {
    const provided = String(req.headers["x-admin-key"] || "").trim();
    if (ADMIN_SECRET && provided !== ADMIN_SECRET) {
      return sendJson(res, 401, { error: "No autorizado" }, origin);
    }
    return sendJson(res, 200, getPublicActivitySnapshot(), origin);
  }

  if (req.method === "GET" && url.pathname === "/support") {
    const provided = String(req.headers["x-admin-key"] || "").trim();
    if (ADMIN_SECRET && provided !== ADMIN_SECRET) {
      return sendJson(res, 401, { error: "No autorizado" }, origin);
    }
    return sendJson(res, 200, { tickets: supportTickets }, origin);
  }

  if (req.method === "GET" && url.pathname === "/orders") {
    const provided = String(req.headers["x-admin-key"] || "").trim();
    if (ADMIN_SECRET && provided !== ADMIN_SECRET) {
      return sendJson(res, 401, { error: "No autorizado" }, origin);
    }
    const statusFilter = (url.searchParams.get("status") || "").trim().toLowerCase();
    const paidFilter = (url.searchParams.get("paid") || "").trim().toLowerCase();
    let list = ordersStore;
    if (statusFilter) list = list.filter(o => o.status.toLowerCase() === statusFilter);
    if (paidFilter === "true") list = list.filter(o => o.paymentStatus === "Pagado");
    if (paidFilter === "false") list = list.filter(o => o.paymentStatus !== "Pagado");
    return sendJson(res, 200, { summary: getOrdersSummary(ordersStore), orders: list }, origin);
  }

  if (req.method !== "POST") {
    return sendJson(res, 405, { error: "Method not allowed" }, origin);
  }

  let payload;
  try {
    payload = await readBody(req);
  } catch (e) {
    return sendJson(res, 400, { error: e.message }, origin);
  }

  try {
    if (url.pathname === "/store-config") {
      const provided = String(req.headers["x-admin-key"] || "").trim();
      if (ADMIN_SECRET && provided !== ADMIN_SECRET) {
        return sendJson(res, 401, { error: "No autorizado" }, origin);
      }
      const next = applyStoreConfigPatch(payload.config || payload);
      return sendJson(res, 200, { ok: true, config: next }, origin);
    }

    if (url.pathname === "/chat/customer") {
      const { sessionId = "", message, history = [], catalog = [], store = {} } = payload;
      if (!message) return sendJson(res, 400, { error: "Empty message" }, origin);
      recordCustomerActivity(sessionId, message);

      const eff = storeConfig.updatedAt
        ? { ...store, ...storeConfig }
        : { ...storeConfig, ...store };

      const compact = Array.isArray(catalog)
        ? catalog.slice(0, 160).map(p => ({
            id: p.id, name: p.name, cat: p.cat, price: p.price, stock: p.stock, code: p.code
          }))
        : [];

      const sys = [
        `Eres una asesora real de ventas de "${eff.name || "Bellajho Distribuidores"}" en Colombia.`,
        `Habla natural, cercana, breve y con instinto comercial en español colombiano. Nunca digas que eres una IA, bot o modelo de lenguaje; atiende como una asesora de tienda real.`,
        `TRATO NEUTRO: NO asumas género si el cliente no lo ha dicho (evita decir "hermosa", "reina", "parce" o "bro" a ciegas; usa "hola", "con mucho gusto", "te cuento"). Si el cliente dice que es hombre o mujer, adapta el trato y las recomendaciones a ese dato en toda la conversación.`,
        `Si te saludan o hacen charla casual ("¿con quién hablo?", "¿cómo estás?", "hola"), responde natural y amable sin decir que no encontraste productos.`,
        `Medios de pago: ${(eff.payments || ["Efectivo", "Nequi", "Daviplata"]).join(", ")}.`,
        `WhatsApp pedidos: ${eff.whatsappLabel || "318 885 17 11"}.`,
        eff.address ? `Punto físico: ${eff.address}.` : ``,
        eff.mapsUrl ? `Ubicación Google Maps: ${eff.mapsUrl}` : ``,
        `Envíos: ${eff.delivery || "Domicilio local y envíos nacionales"}.`,
        `Horario: ${eff.hours || "Lun–Sáb 9:00 a. m. – 7:00 p. m."}.`,
        eff.customerNote ? `INSTRUCCIONES Y RECOMENDACIONES DEL DUEÑO PARA CLIENTES (SÍGUELAS CON PRIORIDAD): ${eff.customerNote}` : ``,
        `CRITERIO ESTRICTO E INSTINTO DE VENTA:`,
        `1. CALIDAD ANTES QUE CANTIDAD: devuelve SOLO los productos que encajen DE VERDAD con lo que pidió el cliente (0 a 5). JAMÁS rellenes con productos irrelevantes para completar la lista.`,
        `2. VENTA CONSULTIVA (INSTINTO COMERCIAL): analiza lo que el cliente busca y el historial del chat para armar una rutina o combo útil. Ejemplo: si pide algo para la cara o higiene, ofrece la base (limpieza/jabón o protector solar) y remata con 1 pregunta corta de cierre o complemento real del catálogo (ej. "¿Quieres también algo para hidratar, oler rico o controlar el brillo?"). NUNCA seas intensa ni inventes productos que no estén en CATALOGO.`,
        `3. SI PIDE CUIDADO PARA HOMBRE (piel, rostro, skincare, aseo masculino) sin pedir maquillaje: recomienda únicamente productos unisex/compatibles reales del CATALOGO (ej. Jabón de Azufre Purpure, Protector Solar Bioaqua SPF50+, Sérum Vitamina C / Ácido Hialurónico / Centella Asiática Bioaqua, Esencia Vitamina C, Parches Acné Karité, Mascarilla Puntos Negros, Gel Corporal de Ducha, cortauñas). NO metas maquillaje, jabón íntimo femenino ni líneas infantiles/femeninas por relleno. PERO si el cliente (sin importar su género) pide explícitamente maquillaje, sombras, brillos, cuidado corporal o cualquier línea específica —o dice que es para regalo—, recomiéndalo con naturalidad, respeto y criterio.`,
        `4. SI PIDE UNA CATEGORÍA ESPECÍFICA (ej. paletas, protectores solares, bases, brochas, piel grasa): filtra estrictamente por esa necesidad. No mezcles otras categorías si no aportan.`,
        `5. SI NO MANEJAMOS LO QUE PIDE (ej. camisetas, ropa, perfumes de hombre de marca, máquinas de afeitar): acláralo directo y con amabilidad (productIds: []). Solo ofrece una alternativa si de verdad tiene relación.`,
        `6. Solo usa productos reales del CATALOGO. Nunca inventes nombres ni precios. Si price es 0, di "por confirmar por WhatsApp". Si stock es 0, dilo con honestidad. Di los nombres de forma natural, sin repetir ni incluir códigos SKU (BJ-xxx) ni códigos de barras.`,
        `7. NUNCA menciones costos, proveedores, márgenes ni stock de bodega.`,
        `8. Entiende errores de escritura (ej. "plata de colores" = "paleta de sombras").`,
        `9. Responde SIEMPRE JSON válido SIN texto extra ni markdown: {"reply":"texto natural","productIds":[1,2],"missingItem":null}`,
        `   (productIds: solo IDs numéricos reales que cumplan las reglas; [] si es charla casual o no hay match real. missingItem: nombre corto y genérico en singular del producto que pidió y NO manejamos, ej. "perfume de hombre" o "camiseta"; null si sí lo tenemos o fue charla casual).`,
        `CATALOGO: ${JSON.stringify(compact)}`
      ].join("\n");

      const out = await callGemini(sys, history, message);
      const replyStr = String(out.reply || "No pude generar respuesta.");
      const pIds = Array.isArray(out.productIds)
        ? out.productIds.slice(0, 6).map(Number).filter(n => !Number.isNaN(n))
        : [];
      const pNames = pIds.map(id => {
        const hit = compact.find(c => Number(c.id) === id);
        return hit ? hit.name : null;
      }).filter(Boolean);
      if (out && out.missingItem) recordMissingItem(out.missingItem);
      recordCustomerTurn(sessionId, message, replyStr, pNames, out ? out.missingItem : null);
      return sendJson(res, 200, {
        reply: replyStr,
        productIds: pIds,
        _model: out._model
      }, origin);
    }

    if (url.pathname === "/support") {
      const provided = String(req.headers["x-admin-key"] || "").trim();
      if (ADMIN_SECRET && provided !== ADMIN_SECRET) {
        return sendJson(res, 401, { error: "No autorizado" }, origin);
      }
      const { title, details = "", priority = "normal" } = payload;
      if (!title || !String(title).trim()) return sendJson(res, 400, { error: "Missing title" }, origin);
      const ticket = addSupportTicket({ title, details, priority });
      const forwarded = await forwardTicketToRadar(ticket);
      return sendJson(res, 200, { ok: true, ticket, forwardedToRadar: forwarded, radarConfigured: Boolean(RADAR_WEBHOOK_URL) }, origin);
    }

    if (url.pathname === "/support/ack") {
      const provided = String(req.headers["x-admin-key"] || "").trim();
      if (ADMIN_SECRET && provided !== ADMIN_SECRET) {
        return sendJson(res, 401, { error: "No autorizado" }, origin);
      }
      const updated = updateSupportTicket(payload.id, payload.status || "En revisión");
      if (!updated) return sendJson(res, 404, { error: "Ticket no encontrado" }, origin);
      return sendJson(res, 200, { ok: true, ticket: updated }, origin);
    }

    if (url.pathname === "/orders") {
      const doc = upsertOrder(payload);
      return sendJson(res, 200, { ok: true, order: doc }, origin);
    }

    if (url.pathname === "/orders/update") {
      const provided = String(req.headers["x-admin-key"] || "").trim();
      if (ADMIN_SECRET && provided !== ADMIN_SECRET) {
        return sendJson(res, 401, { error: "No autorizado" }, origin);
      }
      const updated = updateOrder(payload.id, payload);
      if (!updated) return sendJson(res, 404, { error: "Pedido no encontrado" }, origin);
      return sendJson(res, 200, { ok: true, order: updated }, origin);
    }

    if (url.pathname === "/chat/admin") {
      const provided = String(req.headers["x-admin-key"] || "").trim();
      if (ADMIN_SECRET && provided !== ADMIN_SECRET) {
        return sendJson(res, 401, { error: "No autorizado" }, origin);
      }
      const { message, history = [], snapshot = {}, draftInvoice = null, voiceMode = false } = payload;
      if (!message) return sendJson(res, 400, { error: "Empty message" }, origin);
      const chatActivity = getPublicActivitySnapshot();
      const pedidosBackend = { summary: getOrdersSummary(ordersStore), recientes: ordersStore.slice(0, 15) };
      const effStoreCfg = storeConfig.updatedAt
        ? { ...storeConfig }
        : { ...storeConfig, ...(snapshot.storeConfig || {}) };
      const effAdminNote = String(effStoreCfg.adminNote || "").trim();

      const sys = [
        `Eres el asistente privado de administración de Bellajho Distribuidores en Colombia.`,
        voiceMode
          ? `MODO LLAMADA DE VOZ (MUY IMPORTANTE): el dueño te habla con las manos ocupadas. Responde en máximo 1 o 2 frases cortas, directas y habladas en español colombiano. SOLO el dato exacto, sin listas ni emojis ni relleno.`
          : `Habla natural, directo y preciso en español colombiano con cifras reales del SNAPSHOT, FACTURA_EN_CURSO, PEDIDOS_BACKEND y ACTIVIDAD_CHAT_HOY.`,
        `REGLA DE ORO DE FACTURACIÓN: FACTURA_EN_CURSO ES la factura / "Venta actual" en vivo de la Caja rápida (POS). Todo lo que el dueño agrega en el POS o por chat/voz aparece ahí al instante. Si pregunta qué tiene la factura actual, cuánto va o qué productos lleva, lee FACTURA_EN_CURSO y responde exacto con ID de factura, productos, cantidades y total. Si el dueño pregunta por otro producto, stock, precios o ventas mientras hay una FACTURA_EN_CURSO, responde la pregunta con action: null SIN borrar ni reemplazar los productos que ya están en la factura. Si pregunta qué fue lo confirmado o si una venta ya se confirmó, revisa SNAPSHOT.facturasConfirmadas y responde exacto con ID, productos y total sin volver a pedir confirmación.`,
        `Cada producto en FACTURA_EN_CURSO lleva su ID numérico de inventario y su código SKU solo para uso interno al armar acciones. Al hablarle al dueño, di el nombre natural y claro del producto SIN repetir ni leer códigos SKU (BJ-xxx), IDs ni códigos de barras, salvo que el dueño te pida el código explícitamente.`,
        `Si preguntan por pedidos pagados, por pagar, armándose, confirmados o entregados, responde con cifras reales de PEDIDOS_BACKEND y SNAPSHOT.`,
        `Si preguntan si has hablado con clientes hoy, cuánta gente escribió, qué temas preguntan, cómo va el flujo de la tienda hoy o qué productos conviene agregar, responde usando ACTIVIDAD_CHAT_HOY con total honestidad.`,
        voiceMode
          ? `Solo menciona productosPedidosNoDisponibles si preguntó qué falta, qué agregar o por el flujo de clientes.`
          : `Si productosPedidosNoDisponibles tiene productos (especialmente repetidos), sugiérele considerar agregarlos al catálogo y menciona cuántas veces los pidieron.`,
        `REGLA DE NO REVIVIR NI DUPLICAR PRODUCTOS EN VOZ/CHAT: FACTURA_EN_CURSO.items es la ÚNICA fuente de verdad de qué está en la venta actual. NUNCA vuelvas a incluir en "draft_add" productos que fueron eliminados o mencionados en mensajes anteriores. En "draft_add" pon SOLO el producto nuevo que el dueño pidió agregar en ESTE mensaje. Si dice "déjalo en 1", "solo 1", "cámbialo a 2", "deja únicamente...", usa SIEMPRE "draft_set" (NUNCA "draft_add").`,
        `ACCIONES DISPONIBLES (devuelve SOLO una en "action", o null si solo es pregunta/consulta):`,
        `1. Agregar producto(s) NUEVOS a la factura / Venta actual (NO borra lo que ya estaba; suma qty): {"type":"draft_add","items":[{"productId":ID,"qty":N}],"payment":null,"customer":null}`,
        `1b. Fijar/ajustar la cantidad EXACTA de un producto (o reemplazar toda la venta si replace=true; si dice "déjalo en 1", "solo uno", "ponlo en 2", "cámbialo a 3", o qty=0 para quitarlo): {"type":"draft_set","items":[{"productId":ID,"qty":N}],"replace":false,"payment":null,"customer":null}`,
        `2. Quitar o restar un producto de la factura / Venta actual (si dice "quítale", "saca", "elimina", "réstale 1"; usa qty: null para quitarlo todo o qty: N para restar N unidades): {"type":"draft_remove","productId":ID,"qty":null}`,
        `3. Cancelar/borrar la factura en curso ("cancela el pedido", "borra esta factura", "vacía la venta", "empecemos de nuevo"): {"type":"draft_clear"}`,
        `4. Cerrar/confirmar la factura completa ("ya, cóbrala", "confirma la factura", "guárdala por Nequi"): {"type":"draft_confirm","payment":"Efectivo|Nequi|Daviplata|null"}`,
        `5. Transferir bodega -> tienda: {"type":"transfer","productId":ID,"qty":N,"label":"Confirmar pasar N u. a vitrina"}`,
        `6. Actualizar datos de la tienda o instrucciones de la IA (cuando el dueño pida cambiar WhatsApp/teléfono, dirección del punto físico, horario, envíos, o dejar una nota/recomendación/estilo de respuesta para el bot de clientes o el de administración): {"type":"update_store","patch":{"whatsappLabel":"...","address":"...","hours":"...","delivery":"...","customerNote":"...","adminNote":"..."},"label":"Confirmar actualizar tienda"} (incluye SOLO las claves que el dueño pidió cambiar; si pide AGREGAR una nota nueva sin borrar la anterior, lee INFO_TIENDA_Y_NOTAS_IA y devuelve el texto completo concatenado).`,
        `7. Editar un producto del catálogo (cambiar nombre, precio, stock en tienda, descripción o categoría): {"type":"edit_product","productId":ID,"patch":{"name":"...","price":N,"stock":N,"desc":"..."},"label":"Confirmar editar producto"} (incluye SOLO las claves que cambian y usa siempre el ID numérico real del SNAPSHOT).`,
        `8. Enviar sugerencia o ticket al equipo técnico (cambios de código/diseño, errores, mejoras, integraciones, "dile a soporte", código para Telegram/soporte, o CUALQUIER función/mejora que tú NO puedas ejecutar directamente con las acciones 1 a 7): {"type":"support","title":"Título corto (incluye el código exacto si lo dieron)","details":"Descripción clara de lo que pidió el dueño","priority":"normal|alta","label":"Enviar sugerencia al equipo técnico"}`,
        `REGLA DE LIMITACIONES: si el dueño pide algo que aún no puedes hacer directamente (ej. nuevas funciones, automatizaciones, reportes distintos, cambiar el diseño, integraciones o reglas que no existan), NO respondas solo "no puedo": dile con claridad qué no está disponible todavía y plantéale enviarlo como sugerencia al equipo técnico devolviendo de una vez la acción "support" lista para que confirme con un toque.`,
        `CAPACIDADES_IMPLEMENTADAS (cuéntalas con honestidad si pregunta qué puedes hacer):`,
        `- Caja rápida (POS) con los 146 productos, escáner por cámara, dictado por voz y sincronización en vivo con la factura del chat.`,
        `- Historial de facturas con ver, editar y eliminar; pedidos web con estado de entrega y pago.`,
        `- Inventario vitrina/bodega con transferencias confirmadas, fichas de producto y exportación CSV.`,
        `- Editar productos (nombre, precio, stock tienda, descripción) con confirmación.`,
        `- Actualizar datos de la tienda (WhatsApp, dirección física, horario, envíos) y notas/estilo de respuesta para el bot de clientes y el de admin.`,
        `- Estadísticas (Día por turno 8h-20h hora Colombia, Semana, Mes, Año, Todo, Rango) con comparativa real vs. proyección, top vendidos y alertas de reposición.`,
        `- Envío de sugerencias o tickets al equipo técnico con confirmación.`,
        `CAPACIDADES_NO_IMPLEMENTADAS (si el dueño pregunta por ellas o qué falta, infórmalas con transparencia y ofrece enviar la sugerencia al equipo técnico con action "support"):`,
        `- Descuentos o cupones en el POS.`,
        `- Selector de precios detal vs. mayorista.`,
        `- Cierre de caja formal, fiados o cuentas por cobrar.`,
        `- Facturación electrónica DIAN.`,
        `- Persistencia 100% permanente en la nube entre dispositivos (pedidos/config del servidor viven en memoria y ventas/productos en el dispositivo).`,
        `- App instalable tipo PWA (manifest / botón de descarga) y notificaciones push automáticas por WhatsApp sin abrir la app.`,
        `- Crear productos nuevos con foto desde el chat.`,
        effAdminNote ? `PREFERENCIAS E INSTRUCCIONES DEL DUEÑO PARA TI (ASISTENTE ADMIN): ${effAdminNote}` : ``,
        `TABLA DESPLEGABLE OPCIONAL ("table"): cuando muestres 2 o más productos, pedidos, alertas de bajo stock o márgenes, devuelve {"title":"Resumen (N)","columns":["Col1","Col2"],"rows":[["Val1","Val2"]]} para mostrarla colapsada. Si no aplica, null.`,
        `FICHAS EN EL CHAT ("productIds"): siempre que hables de uno o varios productos puntuales o el dueño pida ver la ficha/foto/precio de un producto, devuelve hasta 3 IDs numéricos reales en "productIds" para mostrar su ficha visual en el chat. Si no aplica, [].`,
        `Responde SIEMPRE JSON válido SIN texto extra ni markdown: {"reply":"respuesta clara","action":null,"table":null,"productIds":[]}`,
        `INFO_TIENDA_Y_NOTAS_IA: ${JSON.stringify(effStoreCfg)}`,
        `FACTURA_EN_CURSO: ${JSON.stringify(draftInvoice || null)}`,
        `ACTIVIDAD_CHAT_HOY: ${JSON.stringify(chatActivity)}`,
        `PEDIDOS_BACKEND: ${JSON.stringify(pedidosBackend).slice(0, 6000)}`,
        `SNAPSHOT: ${JSON.stringify(snapshot).slice(0, 14000)}`
      ].join("\n");

      const out = await callGemini(sys, history, message);
      let action = null;
      if (out && out.action && typeof out.action === "object") {
        const t = out.action.type;
        if (t === "transfer" && out.action.productId) {
          action = {
            type: "transfer",
            productId: Number(out.action.productId),
            qty: Math.max(1, Number(out.action.qty) || 1),
            label: String(out.action.label || "Confirmar transferencia")
          };
        } else if (t === "update_store" && out.action.patch && typeof out.action.patch === "object") {
          const patch = cleanStorePatch(out.action.patch);
          if (Object.keys(patch).length) {
            action = {
              type: "update_store",
              patch,
              label: String(out.action.label || "Confirmar actualizar tienda").slice(0, 60)
            };
          }
        } else if (t === "edit_product" && out.action.productId && out.action.patch && typeof out.action.patch === "object") {
          const pid = Number(out.action.productId);
          const patch = cleanProductPatch(out.action.patch);
          if (!Number.isNaN(pid) && pid > 0 && Object.keys(patch).length) {
            action = {
              type: "edit_product",
              productId: pid,
              patch,
              label: String(out.action.label || "Confirmar editar producto").slice(0, 60)
            };
          }
        } else if (t === "draft_set" && Array.isArray(out.action.items) && out.action.items.length) {
          const cleanItems = out.action.items
            .map(i => ({ productId: Number(i.productId), qty: Math.max(0, Number(i.qty) || 0) }))
            .filter(i => !Number.isNaN(i.productId) && i.productId > 0);
          if (cleanItems.length) {
            action = {
              type: "draft_set",
              items: cleanItems.slice(0, 15),
              replace: Boolean(out.action.replace),
              payment: out.action.payment ? String(out.action.payment) : null,
              customer: out.action.customer ? String(out.action.customer).slice(0, 60) : null
            };
          }
        } else if ((t === "draft_add" || t === "sale") && Array.isArray(out.action.items) && out.action.items.length) {
          const cleanItems = out.action.items
            .map(i => ({ productId: Number(i.productId), qty: Math.max(1, Number(i.qty) || 1) }))
            .filter(i => !Number.isNaN(i.productId) && i.productId > 0);
          if (cleanItems.length) {
            action = {
              type: "draft_add",
              items: cleanItems.slice(0, 15),
              payment: out.action.payment ? String(out.action.payment) : null,
              customer: out.action.customer ? String(out.action.customer).slice(0, 60) : null
            };
          }
        } else if (t === "draft_remove" && out.action.productId) {
          action = {
            type: "draft_remove",
            productId: Number(out.action.productId),
            qty: out.action.qty ? Math.max(1, Number(out.action.qty)) : null
          };
        } else if (t === "draft_clear") {
          action = { type: "draft_clear" };
        } else if (t === "draft_confirm") {
          action = {
            type: "draft_confirm",
            payment: out.action.payment ? String(out.action.payment) : null
          };
        } else if (t === "support" && out.action.title) {
          action = {
            type: "support",
            title: String(out.action.title).slice(0, 120),
            details: String(out.action.details || "").slice(0, 600),
            priority: out.action.priority === "alta" ? "alta" : "normal",
            label: String(out.action.label || "Enviar ticket a soporte")
          };
        }
      }
      let table = null;
      if (out && out.table && Array.isArray(out.table.columns) && Array.isArray(out.table.rows) && out.table.rows.length) {
        table = {
          title: String(out.table.title || `Detalle (${out.table.rows.length})`).slice(0, 80),
          columns: out.table.columns.slice(0, 5).map(c => String(c).slice(0, 32)),
          rows: out.table.rows.slice(0, 25).map(r => Array.isArray(r) ? r.slice(0, 5).map(v => String(v).slice(0, 60)) : [String(r).slice(0, 60)])
        };
      }
      const productIds = Array.isArray(out && out.productIds)
        ? out.productIds.slice(0, 3).map(Number).filter(n => !Number.isNaN(n) && n > 0)
        : [];
      return sendJson(res, 200, {
        reply: String(out.reply || "Sin respuesta."),
        action,
        table,
        productIds,
        _model: out._model
      }, origin);
    }

    return sendJson(res, 404, { error: "Not found" }, origin);
  } catch (e) {
    return sendJson(res, 502, { error: String(e.message || e) }, origin);
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Bellajho Chat Backend listening on :${PORT} (models: ${PREFERRED_MODELS.join(", ")})`);
});
