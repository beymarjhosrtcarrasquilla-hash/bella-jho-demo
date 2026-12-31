import http from "node:http";

const PORT = Number(process.env.PORT || 8080);
const WEBHOOK_SECRET = (process.env.RADAR_WEBHOOK_SECRET || "").trim();
const TG_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TG_CHAT = (process.env.TELEGRAM_CHAT_ID || "").trim();
const BELLAJHO_API_URL = (process.env.BELLAJHO_API_URL || "https://bella-jho-chat-36418472404.us-east1.run.app").trim().replace(/\/+$/, "");
const BELLAJHO_ADMIN_KEY = (process.env.BELLAJHO_ADMIN_KEY || "1234").trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const GEMINI_MODELS = ["gemini-flash-lite-latest", "gemini-flash-latest"];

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
  lines.push("");
  lines.push("¿Qué quieres hacer con esta solicitud?");
  return lines.join("\n").slice(0, 3500);
}

function buildTicketKeyboard(ticketId) {
  if (!ticketId) return undefined;
  return {
    inline_keyboard: [
      [
        { text: "✅ Aprobar mejora", callback_data: `approve:${ticketId}` },
        { text: "🧠 Analizar primero", callback_data: `analyze:${ticketId}` }
      ],
      [
        { text: "❌ Descartar", callback_data: `dismiss:${ticketId}` }
      ]
    ]
  };
}

async function tgCall(method, body) {
  if (!TG_TOKEN) return { ok: false, reason: "telegram_not_configured" };
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.ok) return { ok: false, reason: `telegram_http_${r.status}`, desc: data.description || null };
    return { ok: true, result: data.result };
  } catch {
    return { ok: false, reason: "telegram_network_error" };
  }
}

async function sendTelegram(text, replyMarkup) {
  if (!TG_TOKEN || !TG_CHAT) return { sent: false, reason: "telegram_not_configured" };
  const payload = { chat_id: TG_CHAT, text, disable_web_page_preview: true };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  const res = await tgCall("sendMessage", payload);
  return { sent: res.ok, reason: res.reason || null };
}

async function ackTicketInBellajho(ticketId, status) {
  if (!BELLAJHO_API_URL || !ticketId) return false;
  try {
    const r = await fetch(`${BELLAJHO_API_URL}/support/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Key": BELLAJHO_ADMIN_KEY },
      body: JSON.stringify({ id: ticketId, status })
    });
    return r.ok;
  } catch {
    return false;
  }
}

function buildPostAnalysisKeyboard(ticketId) {
  return {
    inline_keyboard: [
      [
        { text: "✅ Aprobar mejora", callback_data: `approve:${ticketId}` },
        { text: "❌ Descartar", callback_data: `dismiss:${ticketId}` }
      ]
    ]
  };
}

async function analyzeTicketWithGemini(ticket) {
  if (!GEMINI_API_KEY || !ticket) return null;
  const prompt = [
    `Eres el asistente técnico de Bellajho Distribuidores (index.html tienda pública, admin.html portal admin, firebase-sync.js sincronización, assets/shared.css estilos, backend/server.js Cloud Run IA).`,
    `Analiza brevemente este ticket de soporte en español claro (máximo 4 líneas cortas, sin markdown):`,
    `- Qué módulo/archivo probable toca`,
    `- Dificultad (Baja / Media / Alta)`,
    `- Riesgo (Bajo / Medio / Alto)`,
    `- Recomendación directa (aprobar, pedir más detalle o descartar)`,
    `Ticket ID: ${ticket.id}`,
    `Título: ${ticket.title || ""}`,
    `Detalle: ${ticket.details || ""}`
  ].join("\n");

  for (const model of GEMINI_MODELS) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 260 }
        })
      });
      if (!r.ok) continue;
      const d = await r.json();
      const txt = d?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      if (txt.trim()) return txt.trim().slice(0, 700);
    } catch {}
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
    return sendJson(res, 200, {
      ok: true,
      service: "radar-alerts-hub",
      secretConfigured: Boolean(WEBHOOK_SECRET),
      telegramConfigured: Boolean(TG_TOKEN && TG_CHAT),
      interactiveButtons: true,
      queued: events.length
    });
  }

  if (req.method === "GET" && url.pathname === "/events") {
    if (!checkAuth(req)) return sendJson(res, 401, { error: "No autorizado" });
    const statusFilter = (url.searchParams.get("status") || "").trim().toLowerCase();
    const list = statusFilter
      ? events.filter(e => String(e.ticket?.status || "").toLowerCase() === statusFilter)
      : events;
    return sendJson(res, 200, { events: list });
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
    const ticketId = payload.ticket?.id || null;
    const keyboard = payload.event === "support_ticket" && ticketId ? buildTicketKeyboard(ticketId) : undefined;
    const tg = await sendTelegram(text, keyboard);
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

  if (req.method === "POST" && url.pathname === "/telegram-webhook") {
    let update;
    try {
      update = await readBody(req);
    } catch {
      return sendJson(res, 200, { ok: true });
    }
    const cq = update && update.callback_query;
    if (!cq || !cq.data) return sendJson(res, 200, { ok: true });

    const fromChatId = String(cq.message?.chat?.id || "");
    if (TG_CHAT && fromChatId !== TG_CHAT) {
      await tgCall("answerCallbackQuery", { callback_query_id: cq.id, text: "No autorizado.", show_alert: true });
      return sendJson(res, 200, { ok: true });
    }

    const [action, ticketId] = String(cq.data).split(":");
    const statusMap = {
      approve: { status: "Aprobado", label: "✅ Aprobado para implementar", toast: "Ticket marcado como Aprobado" },
      analyze: { status: "En revisión", label: "🧠 En análisis / planeación", toast: "Ticket pasado a En revisión" },
      dismiss: { status: "Descartado", label: "❌ Descartado", toast: "Ticket descartado" }
    };
    const chosen = statusMap[action];
    if (!chosen || !ticketId) {
      await tgCall("answerCallbackQuery", { callback_query_id: cq.id, text: "Acción desconocida." });
      return sendJson(res, 200, { ok: true });
    }

    const ev = events.find(e => e.ticket && e.ticket.id === ticketId);
    if (ev && ev.ticket) {
      ev.ticket.status = chosen.status;
      ev.ticket.decidedAt = new Date().toISOString();
    }
    const synced = await ackTicketInBellajho(ticketId, chosen.status);

    await tgCall("answerCallbackQuery", { callback_query_id: cq.id, text: chosen.toast });
    const oldText = String(cq.message?.text || `Ticket ${ticketId}`).replace(/\n\n¿Qué quieres hacer con esta solicitud\?$/, "");

    if (action === "analyze") {
      const ticketObj = (ev && ev.ticket) || { id: ticketId, title: oldText.slice(0, 120), details: "" };
      const diag = await analyzeTicketWithGemini(ticketObj);
      const editPayload = {
        chat_id: fromChatId,
        message_id: cq.message.message_id,
        text: `${oldText}\n\nDecisión: ${chosen.label}${synced ? " (sincronizado con Bellajho)" : ""}${diag ? `\n\n🧠 Mini-diagnóstico:\n${diag}` : ""}`,
        reply_markup: buildPostAnalysisKeyboard(ticketId)
      };
      await tgCall("editMessageText", editPayload);
      return sendJson(res, 200, { ok: true, ticketId, status: chosen.status, synced, analyzed: Boolean(diag) });
    }

    await tgCall("editMessageText", {
      chat_id: fromChatId,
      message_id: cq.message.message_id,
      text: `${oldText}\n\nDecisión: ${chosen.label}${synced ? " (sincronizado con Bellajho)" : ""}`
    });

    return sendJson(res, 200, { ok: true, ticketId, status: chosen.status, synced });
  }

  return sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`radar-alerts-hub listening on :${PORT} (tg=${Boolean(TG_TOKEN && TG_CHAT)})`);
});
