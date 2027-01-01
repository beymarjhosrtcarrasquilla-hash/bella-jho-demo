// Bellajho Distribuidores — Capa de sincronización dual (Demo localStorage + Firebase Firestore)
// Para activar Firebase real: pega tus credenciales en window.BJ_FIREBASE_CONFIG (o desde admin.html -> Config).
window.BJ_FIREBASE_CONFIG = window.BJ_FIREBASE_CONFIG || {
  apiKey: "",
  authDomain: "",
  projectId: "",
  storageBucket: "",
  messagingSenderId: "",
  appId: ""
};
window.BJ_ADMIN_EMAILS = window.BJ_ADMIN_EMAILS || [
  "beymarjhosrtcarrasquilla@gmail.com"
];
// Backend seguro en Google Cloud Run (la clave de Gemini vive solo en el servidor)
window.BJ_CHAT_API_URL = window.BJ_CHAT_API_URL || "https://bella-jho-chat-36418472404.us-east1.run.app";

(function () {
  const KEYS = {
    products: "bj_v2_products",
    deletedProducts: "bj_v2_deleted_products",
    internal: "bj_v2_internal",
    orders: "bj_v2_orders",
    sales: "bj_v2_sales",
    fbCfg: "bj_v2_firebase_cfg",
    chatUrl: "bj_v2_chat_api_url",
    storeConfig: "bj_v2_store_config",
    customerChats: "bj_v2_customer_chats",
    theme: "bj_theme"
  };

  // Load saved firebase config override if user configured it from admin.html
  try {
    const savedCfg = JSON.parse(localStorage.getItem(KEYS.fbCfg) || "null");
    if (savedCfg && savedCfg.apiKey && savedCfg.projectId) {
      window.BJ_FIREBASE_CONFIG = savedCfg;
    }
  } catch (e) {}

  const bc = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("bella_jho_sync") : null;
  const listeners = new Set();

  function notify(event, payload) {
    listeners.forEach(fn => { try { fn(event, payload); } catch (e) {} });
  }
  if (bc) {
    bc.onmessage = e => notify(e.data?.type || "sync", e.data?.payload);
  }
  window.addEventListener("storage", e => {
    if (Object.values(KEYS).includes(e.key)) notify("sync", { key: e.key });
  });

  function broadcast(type, payload) {
    if (bc) bc.postMessage({ type, payload });
    notify(type, payload);
  }

  function readJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }
  function writeJSON(key, val) {
    localStorage.setItem(key, JSON.stringify(val));
  }

  // Merge static seed catalog with any live local edits and exclusions
  function getDeletedIds() {
    const arr = readJSON(KEYS.deletedProducts, []);
    return new Set(Array.isArray(arr) ? arr.map(Number) : []);
  }
  function getProducts() {
    const seed = Array.isArray(window.BJ_CATALOG) ? window.BJ_CATALOG : [];
    const deleted = getDeletedIds();
    const saved = readJSON(KEYS.products, null);
    if (!saved || !Array.isArray(saved) || !saved.length) {
      return seed.filter(s => !deleted.has(Number(s.id))).map(x => ({ ...x }));
    }
    const savedById = new Map(saved.map(x => [x.id, x]));
    const merged = seed
      .filter(s => !deleted.has(Number(s.id)))
      .map(s => {
        const ov = savedById.get(s.id);
        if (!ov) return { ...s };
        const mergedItem = { ...s, ...ov };
        if (!(Number(ov.price) > 0) && Number(s.price) > 0) mergedItem.price = s.price;
        return mergedItem;
      });
    // Include any brand-new items created in admin
    const seedIds = new Set(seed.map(s => s.id));
    saved.forEach(x => { if (!seedIds.has(x.id) && !deleted.has(Number(x.id))) merged.push(x); });
    return merged;
  }

  function saveProducts(list) {
    writeJSON(KEYS.products, list);
    broadcast("products", list);
    if (fbState.db && fbState.ready) {
      // Async cloud mirror (best-effort)
      list.slice(0, 200).forEach(p => {
        try { fbState.db.collection("products").doc(String(p.id)).set(p, { merge: true }); } catch (e) {}
      });
    }
  }

  function updateProduct(id, patch) {
    const list = getProducts();
    const idx = list.findIndex(p => p.id === id);
    if (idx < 0) return null;
    list[idx] = { ...list[idx], ...patch };
    saveProducts(list);
    if (fbState.db && fbState.ready) {
      try { fbState.db.collection("products").doc(String(id)).set(list[idx], { merge: true }); } catch (e) {}
    }
    return list[idx];
  }

  function deleteProduct(id) {
    const numId = Number(id);
    const deleted = getDeletedIds();
    deleted.add(numId);
    writeJSON(KEYS.deletedProducts, [...deleted]);
    const list = getProducts().filter(p => Number(p.id) !== numId);
    saveProducts(list);
    if (fbState.db && fbState.ready) {
      try { fbState.db.collection("products").doc(String(numId)).delete(); } catch (e) {}
    }
    return true;
  }

  // Internal (admin.html ONLY)
  function getInternal() {
    const seed = window.BJ_INTERNAL || {};
    const saved = readJSON(KEYS.internal, null);
    if (!saved) return JSON.parse(JSON.stringify(seed));
    return { ...seed, ...saved };
  }

  function saveInternal(map) {
    writeJSON(KEYS.internal, map);
    broadcast("internal", map);
  }

  function transferBodegaToTienda(id, qty) {
    const q = Math.max(1, Number(qty) || 1);
    const intl = getInternal();
    const key = String(id);
    if (!intl[key]) intl[key] = { cost: 0, bodega: 0, supplier: "Inventario Tienda" };
    const move = Math.min(q, intl[key].bodega || 0);
    if (move <= 0) return { moved: 0, prod: null, bodega: 0 };
    intl[key].bodega -= move;
    saveInternal(intl);
    const p = getProducts().find(x => x.id === id);
    const updated = p ? updateProduct(id, { stock: (p.stock || 0) + move }) : null;
    if (fbState.db && fbState.ready) {
      try { fbState.db.collection("internal").doc(key).set(intl[key], { merge: true }); } catch (e) {}
    }
    return { moved: move, prod: updated, bodega: intl[key].bodega };
  }

  // Orders (public can create; admin reads & updates status)
  function getOrders() {
    return readJSON(KEYS.orders, []);
  }

  function createOrder(order) {
    const orders = getOrders();
    const code = "BJ-" + String(Date.now()).slice(-4) + Math.floor(Math.random() * 9);
    const doc = {
      id: code,
      createdAt: new Date().toISOString(),
      status: "Nuevo",
      channel: order.channel || "Tienda Web",
      customer: order.customer || "Cliente Web",
      phone: order.phone || "",
      payment: order.payment || "Por confirmar",
      paymentStatus: order.paymentStatus || "Por pagar",
      note: order.note || "",
      items: order.items || [],
      total: Number(order.total) || 0
    };
    orders.unshift(doc);
    writeJSON(KEYS.orders, orders);
    broadcast("orders", orders);
    if (fbState.db && fbState.ready) {
      try { fbState.db.collection("orders").doc(code).set(doc); } catch (e) {}
    }
    const api = getChatApiUrl();
    if (api && typeof fetch === "function") {
      fetch(api + "/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(doc)
      }).catch(() => {});
    }
    return doc;
  }

  function mirrorOrderUpdate(orderId, patch) {
    const api = getChatApiUrl();
    if (!api || typeof fetch !== "function") return;
    const key = localStorage.getItem("bj_v2_admin_secret") || sessionStorage.getItem("bj_v2_session_pin") || "";
    if (!key) return;
    fetch(api + "/orders/update", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Key": key },
      body: JSON.stringify({ id: orderId, ...patch })
    }).catch(() => {});
  }

  function updateOrderStatus(orderId, status) {
    const orders = getOrders();
    const o = orders.find(x => x.id === orderId);
    if (!o) return null;
    const prev = o.status;
    o.status = status;
    o.updatedAt = new Date().toISOString();
    writeJSON(KEYS.orders, orders);
    // Deduct stock once when moving to Confirmado or Entregado
    if (prev === "Nuevo" && (status === "Confirmado" || status === "Entregado") && !o.stockDeducted) {
      o.stockDeducted = true;
      o.items.forEach(it => {
        const p = getProducts().find(x => x.id === it.id);
        if (p) updateProduct(p.id, { stock: Math.max(0, (p.stock || 0) - (it.qty || 1)) });
      });
      // Register as sale when delivered
      if (status === "Entregado") {
        o.paymentStatus = "Pagado";
        recordSale({ total: o.total, payment: o.payment === "Por confirmar" ? "Nequi" : o.payment, items: o.items, source: "Web " + o.id });
      }
      writeJSON(KEYS.orders, orders);
    }
    broadcast("orders", orders);
    if (fbState.db && fbState.ready) {
      try { fbState.db.collection("orders").doc(orderId).set(o, { merge: true }); } catch (e) {}
    }
    mirrorOrderUpdate(orderId, { status: o.status, paymentStatus: o.paymentStatus });
    return o;
  }

  function updateOrderPayment(orderId, paymentStatus) {
    const orders = getOrders();
    const o = orders.find(x => x.id === orderId);
    if (!o) return null;
    o.paymentStatus = paymentStatus;
    o.updatedAt = new Date().toISOString();
    writeJSON(KEYS.orders, orders);
    broadcast("orders", orders);
    if (fbState.db && fbState.ready) {
      try { fbState.db.collection("orders").doc(orderId).set(o, { merge: true }); } catch (e) {}
    }
    mirrorOrderUpdate(orderId, { paymentStatus });
    return o;
  }

  // Sales (admin POS + delivered web orders)
  function seedSalesIfEmpty() {
    let sales = readJSON(KEYS.sales, null);
    if (sales && Array.isArray(sales)) return sales;
    const now = new Date();
    const mk = (hrsAgo, total, payment, itemsCount, src) => ({
      id: "V-" + Math.random().toString(36).slice(2, 7).toUpperCase(),
      createdAt: new Date(now.getTime() - hrsAgo * 3600000).toISOString(),
      total, payment, itemsCount, source: src
    });
    sales = [
      mk(1.2, 48000, "Nequi", 2, "POS"),
      mk(2.6, 35000, "Efectivo", 1, "POS"),
      mk(4.1, 60000, "Daviplata", 2, "POS"),
      mk(26, 85000, "Nequi", 3, "POS"),
      mk(50, 72000, "Efectivo", 4, "POS"),
      mk(98, 128000, "Nequi", 5, "Web")
    ];
    writeJSON(KEYS.sales, sales);
    return sales;
  }

  function getSales() {
    return seedSalesIfEmpty();
  }

  function recordSale({ total, payment, items, source, invoiceId }) {
    const sales = getSales();
    const s = {
      id: "V-" + Date.now().toString().slice(-5),
      invoiceId: invoiceId || null,
      createdAt: new Date().toISOString(),
      total: Number(total) || 0,
      payment: payment || "Efectivo",
      itemsCount: Array.isArray(items) ? items.reduce((a, b) => a + (b.qty || 1), 0) : 1,
      items: items || [],
      source: source || "POS"
    };
    sales.unshift(s);
    writeJSON(KEYS.sales, sales);
    broadcast("sales", sales);
    if (fbState.db && fbState.ready) {
      try { fbState.db.collection("sales").doc(s.id).set(s); } catch (e) {}
    }
    return s;
  }

  function updateSale(saleId, patch) {
    const sales = getSales();
    const idx = sales.findIndex(x => x.id === saleId);
    if (idx < 0) return null;
    const prev = sales[idx];
    const items = Array.isArray(patch.items) ? patch.items : (prev.items || []);
    const next = {
      ...prev,
      ...patch,
      items,
      itemsCount: items.length ? items.reduce((a, b) => a + (Number(b.qty) || 0), 0) : (patch.itemsCount ?? prev.itemsCount ?? 1),
      updatedAt: new Date().toISOString()
    };
    sales[idx] = next;
    writeJSON(KEYS.sales, sales);
    broadcast("sales", sales);
    if (fbState.db && fbState.ready) {
      try { fbState.db.collection("sales").doc(saleId).set(next, { merge: true }); } catch (e) {}
    }
    return next;
  }

  function deleteSale(saleId) {
    const sales = getSales();
    const idx = sales.findIndex(x => x.id === saleId);
    if (idx < 0) return null;
    const [removed] = sales.splice(idx, 1);
    writeJSON(KEYS.sales, sales);
    broadcast("sales", sales);
    if (fbState.db && fbState.ready) {
      try { fbState.db.collection("sales").doc(saleId).delete(); } catch (e) {}
    }
    return removed;
  }

  // Optional Firebase live initialization (only if SDK loaded and apiKey present)
  const fbState = { ready: false, mode: "local", db: null, auth: null, user: null, error: null };
  function hasFirebaseConfig() {
    const c = window.BJ_FIREBASE_CONFIG;
    return !!(c && c.apiKey && c.projectId);
  }
  function initFirebaseIfConfigured() {
    if (!hasFirebaseConfig() || typeof window.firebase === "undefined") {
      fbState.mode = "local";
      return false;
    }
    try {
      if (!window.firebase.apps.length) {
        window.firebase.initializeApp(window.BJ_FIREBASE_CONFIG);
      }
      fbState.db = window.firebase.firestore();
      fbState.auth = window.firebase.auth();
      fbState.ready = true;
      fbState.mode = "firebase";
      fbState.auth.onAuthStateChanged(u => {
        fbState.user = u;
        notify("auth", u);
      });
      return true;
    } catch (e) {
      fbState.error = String(e.message || e);
      fbState.mode = "local";
      return false;
    }
  }
  function saveFirebaseConfig(cfg) {
    if (!cfg || !cfg.apiKey || !cfg.projectId) {
      localStorage.removeItem(KEYS.fbCfg);
      return false;
    }
    writeJSON(KEYS.fbCfg, cfg);
    window.BJ_FIREBASE_CONFIG = cfg;
    return true;
  }

  function getChatApiUrl() {
    return (localStorage.getItem(KEYS.chatUrl) || window.BJ_CHAT_API_URL || "").trim().replace(/\/+$/, "");
  }
  function setChatApiUrl(u) {
    const clean = String(u || "").trim().replace(/\/+$/, "");
    if (!clean) localStorage.removeItem(KEYS.chatUrl);
    else localStorage.setItem(KEYS.chatUrl, clean);
    window.BJ_CHAT_API_URL = clean;
    return clean;
  }
  function getGeminiKey() {
    return (localStorage.getItem("bj_v2_gemini_key") || "").trim();
  }
  function setGeminiKey(k) {
    const clean = String(k || "").trim();
    if (!clean) localStorage.removeItem("bj_v2_gemini_key");
    else localStorage.setItem("bj_v2_gemini_key", clean);
    try { sessionStorage.removeItem("bj_v2_gemini_models"); } catch {}
    return clean;
  }
  async function discoverGeminiModels(apiKey) {
    const cached = sessionStorage.getItem("bj_v2_gemini_models");
    if (cached) {
      try { const arr = JSON.parse(cached); if (Array.isArray(arr) && arr.length) return arr; } catch {}
    }
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`);
    if (!res.ok) {
      let msg = "";
      try { const ej = await res.json(); msg = ej?.error?.message || ""; } catch {}
      throw new Error(`ListModels HTTP ${res.status}${msg ? ": " + msg.slice(0, 90) : ""}`);
    }
    const data = await res.json();
    const list = (data.models || [])
      .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
      .map(m => String(m.name || "").replace(/^models\//, ""))
      .filter(n => n && !/embedding|imagen|veo|tts|audio|live|gemma|bisect|robotics/i.test(n));

    // Prioriza los alias activos y gratuitos (flash-lite-latest -> flash-latest -> 2.5 -> pro)
    const score = n => {
      let s = 0;
      if (n === "gemini-flash-lite-latest") s += 100;
      else if (n === "gemini-flash-latest") s += 90;
      else if (/flash-lite/i.test(n)) s += 50;
      else if (/flash/i.test(n)) s += 40;
      else if (/pro/i.test(n)) s += 10;
      if (/preview|exp/i.test(n)) s -= 5;
      const vm = n.match(/gemini-(\d+)(?:\.(\d+))?/i);
      if (vm) s += Number(vm[1]) * 3 + (Number(vm[2] || 0) * 0.5);
      return s;
    };
    list.sort((a, b) => score(b) - score(a));
    if (!list.length) throw new Error("Tu clave API no tiene modelos generateContent disponibles.");
    sessionStorage.setItem("bj_v2_gemini_models", JSON.stringify(list));
    return list;
  }

  async function callGeminiDirect(apiKey, systemPrompt, history, message) {
    const models = await discoverGeminiModels(apiKey);
    const contents = [];
    if (Array.isArray(history)) {
      for (const h of history.slice(-6)) {
        if (!h || !h.text) continue;
        contents.push({ role: h.role === "usr" ? "user" : "model", parts: [{ text: String(h.text).slice(0, 500) }] });
      }
    }
    contents.push({ role: "user", parts: [{ text: String(message).slice(0, 800) }] });

    let lastErr = "Error desconocido";
    for (const model of models.slice(0, 5)) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents,
          generationConfig: { temperature: 0.45, maxOutputTokens: 500 }
        })
      });
      if (!res.ok) {
        let msg = "";
        try { const ej = await res.json(); msg = ej?.error?.message || ""; } catch {}
        lastErr = `${model} HTTP ${res.status}${msg ? ": " + msg.slice(0, 90) : ""}`;
        if (res.status === 404 || res.status === 429 || res.status === 503 || res.status === 400) continue;
        throw new Error(lastErr);
      }
      const data = await res.json();
      let raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      raw = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
      try {
        const parsed = JSON.parse(raw);
        parsed._model = model;
        return parsed;
      } catch {
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) {
          try { const p = JSON.parse(m[0]); p._model = model; return p; } catch {}
        }
        return { reply: raw || "Sin respuesta.", productIds: [], _model: model };
      }
    }
    throw new Error(lastErr);
  }

  // Store info & AI instructions (shared between customer bot and admin bot)
  function normalizeWaDigits(raw) {
    const d = String(raw || "").replace(/\D/g, "");
    if (!d) return "";
    return (d.length === 10 && d.startsWith("3")) ? "57" + d : d;
  }
  function getStoreConfig() {
    const base = {
      name: "Bellajho Distribuidores",
      whatsapp: "573188851711",
      whatsappLabel: "318 885 17 11",
      address: "",
      city: "Colombia",
      payments: ["Efectivo", "Nequi", "Daviplata", "Transferencia"],
      hours: "Lun–Sáb 9:00 a. m. – 7:00 p. m.",
      delivery: "Domicilio local y envíos nacionales",
      customerNote: "",
      adminNote: "",
      ...(window.BJ_STORE || {})
    };
    const saved = readJSON(KEYS.storeConfig, null);
    return saved && typeof saved === "object" ? { ...base, ...saved } : base;
  }
  function saveStoreConfig(patch = {}) {
    const cur = getStoreConfig();
    const next = { ...cur };
    for (const k of ["name", "whatsapp", "whatsappLabel", "address", "city", "hours", "delivery", "customerNote", "adminNote"]) {
      if (typeof patch[k] === "string") next[k] = patch[k].trim();
    }
    if (Array.isArray(patch.payments) && patch.payments.length) {
      next.payments = patch.payments.map(x => String(x || "").trim()).filter(Boolean);
    }
    if (typeof patch.whatsappLabel === "string" && patch.whatsappLabel.trim()) {
      const d = normalizeWaDigits(patch.whatsapp || patch.whatsappLabel);
      if (d) next.whatsapp = d;
    } else if (typeof patch.whatsapp === "string" && patch.whatsapp.trim()) {
      const d = normalizeWaDigits(patch.whatsapp);
      if (d) next.whatsapp = d;
    }
    next.updatedAt = patch.updatedAt || new Date().toISOString();
    writeJSON(KEYS.storeConfig, next);
    if (window.BJ_STORE && typeof window.BJ_STORE === "object") {
      Object.assign(window.BJ_STORE, next);
    }
    broadcast("storeConfig", next);
    if (fbState.db && fbState.ready) {
      try { fbState.db.collection("config").doc("store").set(next, { merge: true }); } catch (e) {}
    }
    return next;
  }
  async function pullStoreConfig(apiUrl) {
    const url = (apiUrl || getChatApiUrl() || "").trim().replace(/\/+$/, "");
    if (!url) return getStoreConfig();
    try {
      const res = await fetch(url + "/store-config");
      if (!res.ok) return getStoreConfig();
      const data = await res.json();
      if (data && data.config && data.config.updatedAt) {
        return saveStoreConfig(data.config);
      }
    } catch (e) {}
    return getStoreConfig();
  }
  async function pushStoreConfig(apiUrl, adminKey, patch) {
    const url = (apiUrl || getChatApiUrl() || "").trim().replace(/\/+$/, "");
    const localNext = saveStoreConfig(patch);
    if (!url) return { ok: false, config: localNext, reason: "no-api" };
    try {
      const res = await fetch(url + "/store-config", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Key": String(adminKey || "").trim() },
        body: JSON.stringify({ config: localNext })
      });
      if (!res.ok) return { ok: false, config: localNext, status: res.status };
      const data = await res.json();
      const finalCfg = data && data.config ? saveStoreConfig(data.config) : localNext;
      return { ok: true, config: finalCfg };
    } catch (e) {
      return { ok: false, config: localNext, error: String(e.message || e) };
    }
  }

  // Bounded local customer chat log (cross-tab live sync + fallback before Cloud Run redeploy)
  function shortClientTag(sid) {
    const s = String(sid || "anon");
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    return "Cliente #" + Math.abs(h).toString(36).toUpperCase().slice(0, 4).padStart(4, "0");
  }
  function getCustomerChats() {
    const list = readJSON(KEYS.customerChats, []);
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    return (Array.isArray(list) ? list : [])
      .filter(t => t && new Date(t.updatedAt || 0).getTime() >= cutoff)
      .sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime());
  }
  function recordCustomerChat(sessionId, userMsg, botReply, productNames = [], missingItem = null) {
    const id = shortClientTag(sessionId);
    const now = new Date().toISOString();
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const list = getCustomerChats();
    let th = list.find(t => t.id === id);
    if (!th) {
      th = { id, date, createdAt: now, updatedAt: now, hasMissing: false, missingItems: [], messages: [] };
      list.unshift(th);
    }
    th.date = date;
    th.updatedAt = now;
    const cu = String(userMsg || "").trim().slice(0, 400);
    const cb = String(botReply || "").trim().slice(0, 600);
    const cm = missingItem && String(missingItem).toLowerCase() !== "null" ? String(missingItem).trim().slice(0, 60) : null;
    if (cu) th.messages.push({ role: "usr", text: cu, at: now });
    if (cb) th.messages.push({ role: "bot", text: cb, at: now, products: (productNames || []).slice(0, 5), missingItem: cm });
    if (cm) {
      th.hasMissing = true;
      if (!Array.isArray(th.missingItems)) th.missingItems = [];
      if (!th.missingItems.includes(cm)) th.missingItems.push(cm);
    }
    if (th.messages.length > 20) th.messages = th.messages.slice(-20);
    const trimmed = list
      .sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime())
      .slice(0, 40);
    writeJSON(KEYS.customerChats, trimmed);
    broadcast("customerChats", trimmed);
    return th;
  }

  // Theme helper
  function getTheme() { return localStorage.getItem(KEYS.theme) || "light"; }
  function applyTheme(t) {
    if (t === "dark") document.documentElement.setAttribute("data-theme", "dark");
    else document.documentElement.removeAttribute("data-theme");
    localStorage.setItem(KEYS.theme, t);
  }

  window.BJ_SYNC = {
    KEYS,
    fbState,
    hasFirebaseConfig,
    initFirebaseIfConfigured,
    saveFirebaseConfig,
    getChatApiUrl, setChatApiUrl,
    getGeminiKey, setGeminiKey, callGeminiDirect,
    onChange: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    getProducts, saveProducts, updateProduct, deleteProduct,
    getInternal, saveInternal, transferBodegaToTienda,
    getOrders, createOrder, updateOrderStatus, updateOrderPayment,
    getSales, recordSale, updateSale, deleteSale,
    getStoreConfig, saveStoreConfig, pullStoreConfig, pushStoreConfig,
    getCustomerChats, recordCustomerChat,
    getTheme, applyTheme
  };
})();
