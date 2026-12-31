/**
 * Bella Jho Distribuidores — Proxy IA Gratuito (Cloudflare Worker + Google AI Studio / Gemini)
 *
 * Por qué un Worker?
 *  - Protege tu GEMINI_API_KEY (NUNCA se expone en GitHub Pages ni en el navegador).
 *  - Usa la cuota gratuita de Google AI Studio (gemini-2.5-flash-lite).
 *  - Responde en español natural colombiano usando SOLO productos reales del catálogo.
 *
 * Secretos necesarios (en Cloudflare Dashboard -> Settings -> Variables & Secrets):
 *  - GEMINI_API_KEY   : tu clave gratuita de https://aistudio.google.com/apikey
 *  - ADMIN_SECRET     : clave/PIN para /chat/admin (ej. 1234 o una clave larga)
 *  - GEMINI_MODEL     : opcional (por defecto "gemini-2.5-flash-lite")
 */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS, GET",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS }
  });
}

async function callGemini(env, systemPrompt, history, userMessage) {
  const model = env.GEMINI_MODEL || "gemini-2.5-flash-lite";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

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

  const body = {
    system_instruction: { parts: [{ text: systemPrompt }] },
    contents,
    generationConfig: {
      temperature: 0.4,
      maxOutputTokens: 420,
      responseMimeType: "application/json"
    }
  };

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
  try {
    return JSON.parse(rawText);
  } catch {
    return { reply: rawText, productIds: [] };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "bella-jho-chat-proxy", model: env.GEMINI_MODEL || "gemini-2.5-flash-lite" });
    }
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (!env.GEMINI_API_KEY) return json({ error: "Missing GEMINI_API_KEY secret" }, 500);

    let payload = {};
    try {
      payload = await request.json();
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }

    try {
      // 1) CHATBOT CLIENTES (PÚBLICO)
      if (url.pathname === "/chat/customer") {
        const { message, history = [], catalog = [], store = {} } = payload;
        if (!message) return json({ error: "Empty message" }, 400);

        const compactCatalog = Array.isArray(catalog)
          ? catalog.slice(0, 160).map(p => ({
              id: p.id, name: p.name, cat: p.cat, price: p.price, stock: p.stock, code: p.code
            }))
          : [];

        const systemPrompt = [
          `Eres el asistente virtual de ventas de "${store.name || "Bella Jho Distribuidores"}" en Colombia.`,
          `Hablas cercano, claro y breve en español colombiano. Nunca uses relleno largo.`,
          `Medios de pago: ${(store.payments || ["Efectivo", "Nequi", "Daviplata"]).join(", ")}.`,
          `WhatsApp pedidos: ${store.whatsappLabel || "318 885 17 11"}.`,
          `Envíos: ${store.delivery || "Domicilio local y envíos nacionales"}.`,
          `Horario: ${store.hours || "Lun–Sáb 9:00 a. m. – 7:00 p. m."}.`,
          `REGLAS ESTRICTAS:`,
          `1. Solo recomienda productos que existan en el CATALOGO adjunto. NUNCA inventes productos ni precios.`,
          `2. Si price es 0, di "por confirmar por WhatsApp".`,
          `3. Si un producto tiene stock 0, dilo con honestidad y sugiere alternativas similares con stock > 0.`,
          `4. NUNCA menciones costos de proveedor, márgenes, proveedores ni stock de bodega.`,
          `5. Corrige errores de escritura del cliente (ej. "plata de colores" = "paleta de sombras").`,
          `6. Devuelve SIEMPRE JSON válido con este formato exacto: {"reply":"texto corto para el cliente","productIds":[1,2,3]}`,
          `   (productIds: máximo 6 IDs numéricos reales del CATALOGO que coincidan con tu recomendación; [] si no aplica).`,
          `CATALOGO: ${JSON.stringify(compactCatalog)}`
        ].join("\n");

        const out = await callGemini(env, systemPrompt, history, message);
        return json({
          reply: String(out.reply || "No pude generar respuesta en este momento."),
          productIds: Array.isArray(out.productIds) ? out.productIds.slice(0, 6).map(Number).filter(n => !isNaN(n)) : []
        });
      }

      // 2) ASISTENTE ADMINISTRADOR (PRIVADO)
      if (url.pathname === "/chat/admin") {
        const key = request.headers.get("X-Admin-Key") || "";
        const expected = env.ADMIN_SECRET || "";
        if (expected && key !== expected) {
          return json({ error: "No autorizado" }, 401);
        }
        const { message, history = [], snapshot = {} } = payload;
        if (!message) return json({ error: "Empty message" }, 400);

        const systemPrompt = [
          `Eres el asistente privado de administración de Bella Jho Distribuidores.`,
          `Respondes en español colombiano, directo y con cifras reales del SNAPSHOT.`,
          `Puedes analizar ventas, pedidos pendientes, alertas de bajo stock/agotados, márgenes y bodega vs tienda.`,
          `Si el administrador pide transferir unidades de bodega a tienda (ej. "pasa 5 Karité Rose"), devuelve action con tipo "transfer" para que el portal pida confirmación.`,
          `Devuelve SIEMPRE JSON válido: {"reply":"respuesta clara","action":null}`,
          `Formato opcional de action: {"type":"transfer","productId":8,"qty":5,"label":"Confirmar pasar 5 u. a vitrina"}`,
          `SNAPSHOT: ${JSON.stringify(snapshot).slice(0, 14000)}`
        ].join("\n");

        const out = await callGemini(env, systemPrompt, history, message);
        return json({
          reply: String(out.reply || "Sin respuesta."),
          action: out.action && out.action.type === "transfer" ? out.action : null
        });
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: String(err.message || err) }, 502);
    }
  }
};
