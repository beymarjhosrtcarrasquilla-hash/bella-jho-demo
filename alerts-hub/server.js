import http from "node:http";

const PORT = Number(process.env.PORT || 8080);
const WEBHOOK_SECRET = (process.env.RADAR_WEBHOOK_SECRET || "").trim();
const TG_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TG_CHAT = (process.env.TELEGRAM_CHAT_ID || "").trim();

const events = [];

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req, maxBytes = 100_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", c => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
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

function checkAuth(req) {
  if (!WEBHOOK_SECRET) return true;
  const provided = String(req.headers["x-radar-key"] || "").trim();
  return provided === WEBHOOK_SECRET;
}

function formatTelegramMessage(payload) {
  const src = String(payload.source || "app").toUpperCase();
  const evt = String(payload.event || "alert");
  const t = payload.ticket || {};
  const prio = t.priority === "alta" ? "🚨 ALTA" : "📩 Normal";
  const lines = [
    `🔔 [${src}] ${evt === "support_ticket" ? "Nuevo ticket de soporte" : evt}`,
    `Prioridad: ${prio}`
  ];
  if (t.id) lines.push(`ID: ${t.id}`);
  if (t.title) lines.push(`Título: ${t.title}`);
  if (t.details) lines.push(`Detalle: ${t.details}`);
  if (!t.title && payload.message) lines.push(`Mensaje: ${payload.message}`);
  return lines.join("\n").slice(0, 3500);
}

async function sendTelegram(text) {
  if (!TG_TOKEN || !TG_CHAT) return { sent: false, reason: "telegram_not_configured" };
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: TG_CHAT, text, disable_web_page_preview: true })
    });
    if (!r.ok) return { sent: false, reason: `telegram_http_${r.status}` };
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: "telegram_network_error" };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
    return sendJson(res, 200, {
      ok: true,
      service: "radar-alerts-hub",
      secretConfigured: Boolean(WEBHOOK_SECRET),
      telegramConfigured: Boolean(TG_TOKEN && TG_CHAT),
      queued: events.length
    });
  }

  if (req.method === "GET" && url.pathname === "/events") {
    if (!checkAuth(req)) return sendJson(res, 401, { error: "No autorizado" });
    return sendJson(res, 200, { events });
  }

  if (req.method === "POST" && url.pathname === "/webhook") {
    if (!checkAuth(req)) return sendJson(res, 401, { error: "No autorizado" });
    let payload;
    try {
      payload = await readBody(req);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    const text = formatTelegramMessage(payload);
    const tg = await sendTelegram(text);
    const record = {
      id: "ALT-" + String(Date.now()).slice(-6),
      receivedAt: new Date().toISOString(),
      source: String(payload.source || "unknown").slice(0, 40),
      event: String(payload.event || "alert").slice(0, 60),
      ticket: payload.ticket || null,
      telegramSent: tg.sent,
      telegramReason: tg.reason || null
    };
    events.unshift(record);
    if (events.length > 100) events.length = 100;
    return sendJson(res, 200, { ok: true, alert: record, telegram: tg });
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`radar-alerts-hub listening on :${PORT} (tg=${Boolean(TG_TOKEN && TG_CHAT)})`);
});
