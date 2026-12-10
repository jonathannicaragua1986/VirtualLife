"use strict";
const { createHmac, timingSafeEqual } = require("node:crypto");
const { generateReply } = require("../../services/chatService");
const MAX_BYTES = 256 * 1024;
const RECENT_MS = 24 * 60 * 60_000;
const EVENT_ACK = "EVENT_RECEIVED";
const ACCEPTED = new Map();
const IN_FLIGHT = new Map();

function validSignature(raw, signature, secret) {
  if (!Buffer.isBuffer(raw) || typeof signature !== "string" || !/^sha256=[a-fA-F0-9]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

async function readRaw(req) {
  if (Buffer.isBuffer(req.rawBody)) {
    if (req.rawBody.length > MAX_BYTES) throw new Error("limit");
    return req.rawBody;
  }
  const chunks = [];
  let length = 0;
  for await (const part of req) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    length += chunk.length;
    if (length > MAX_BYTES) throw new Error("limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function readMessages(body, phoneId, now) {
  if (body?.object !== "whatsapp_business_account") return [];
  const selected = new Map();
  for (const entry of Array.isArray(body.entry) ? body.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const val = change?.value;
      if (change?.field !== "messages" || val?.metadata?.phone_number_id !== phoneId) continue;
      for (const message of Array.isArray(val.messages) ? val.messages : []) {
        const time = Number(message?.timestamp) * 1000;
        if (!Number.isFinite(time) || time < now - RECENT_MS || time > now + 5 * 60_000) continue;
        if (typeof message.from !== "string" || !/^\d{7,15}$/.test(message.from)) continue;
        if (typeof message.id !== "string" || !message.id || message.id.length > 512) continue;
        if (!selected.has(message.id)) selected.set(message.id, message);
      }
    }
  }
  return [...selected.values()];
}

function replyFor(message) {
  const q = typeof message.text?.body === "string"
    ? message.text.body.slice(0, 350).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    : "";
  if (message.type !== "text" || !q.trim()) return "¡Hola! Por ahora puedo orientarte con mensajes de texto. Escribime tu pregunta o los detalles del evento.";
  if (/\b(precio|precios|costo|costos|tarifa|tarifas|cuanto|cotizar|cotizacion)\b/.test(q))
    return "El precio depende del municipio, la duración y el número de participantes. Contanos el tipo de evento, fecha tentativa, municipio y cuántas personas jugarán. El equipo te confirma el precio por este chat.";
  if (/\b(sede|local|direccion|ubicacion|cobertura|doral|llegan)\b/.test(q))
    return "Virtual Life lleva la realidad virtual al lugar de tu evento. No atendemos en un local. Decinos el municipio para que el equipo confirme cobertura y traslado.";
  if (/\b(horario|horarios|fecha|reservar|reserva|disponibilidad|agenda|agendar)\b/.test(q))
    return "Trabajamos por reservación. Escribinos la fecha, el municipio, el tipo de evento y cuántas personas participarían. Este mensaje no confirma disponibilidad ni reserva.";
  if (/\b(juego|juegos|visores|espacio|edad|ninos)\b/.test(q))
    return "Coordinamos juegos y equipo según edades, espacio y participantes. Decinos cómo es tu evento para que el equipo te confirme las opciones.";
  if (/\b(hola|buenas|buenos)\b/.test(q))
    return "¡Hola! Soy María, asistente de Virtual Life. Llevamos realidad virtual a cumpleaños, reuniones y eventos de empresa. Puedo orientarte sobre precios, cobertura y reservas. ¿Qué estás organizando?";
  return "Gracias por escribir a Virtual Life. Contanos el tipo de evento, la fecha tentativa, el municipio y el número de participantes. El equipo debe confirmar por este chat los detalles que no puedo resolver.";
}

function createHandler({ env = process.env, request = globalThis.fetch, log = console, now = Date.now, generate = generateReply, save = async () => {}, accepted = new Map(), pending = new Map() } = {}) {
  async function send(message, phoneId, token) {
    if (accepted.has(message.id)) return "duplicate";
    if (pending.has(message.id)) return pending.get(message.id);
    const task = (async () => {
      let ai = null;
      if (message.type === "text" && typeof message.text?.body === "string" && message.text.body.trim()) {
        try { ai = await generate(message.text.body, [], env, {budgetMs:10500, log, channel:"whatsapp"}); }
        catch (_) { log.warn("[WA] generation_unavailable"); }
      }
      const source = ai?.response ? "whatsapp-gemini" : "whatsapp-guided";
      const reply = ai?.response || replyFor(message);
      try {
        const version = /^v\d+\.\d+$/.test(env.WHATSAPP_GRAPH_VERSION || "") ? env.WHATSAPP_GRAPH_VERSION : "v21.0";
        const response = await request("https://graph.facebook.com/" + version + "/" + phoneId + "/messages", {
          method: "POST", signal: AbortSignal.timeout(2800),
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual",
            to: message.from, type: "text", text: { preview_url: false, body: reply } })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          log.error("[WA] graph_rejected", { status: response.status, code: data.error?.code ?? null, subcode: data.error?.error_subcode ?? null });
          return response.status >= 500 || response.status === 429 ? "retry" : "rejected";
        }
        if (typeof data.messages?.[0]?.id !== "string" || !data.messages[0].id) {
          log.warn("[WA] acceptance_unconfirmed");
          return "unknown";
        }
        accepted.set(message.id, now());
        while (accepted.size > 2048) accepted.delete(accepted.keys().next().value);
        log.info("[WA] outbound_accepted", { source });
        // Existing CRM is best effort and never decides whether to answer.
        let timer;
        try {
          await Promise.race([Promise.resolve().then(() => save(message, reply, source)), new Promise(resolve => {
            timer = setTimeout(() => { log.warn("[WA] crm_budget_expired"); resolve(); }, 1000);
          })]);
        } catch (_) { log.warn("[WA] crm_write_failed"); }
        finally { clearTimeout(timer); }
        return "accepted";
      } catch (_) {
        // A disconnected response does not prove the provider rejected the send.
        log.warn("[WA] outbound_result_unknown");
        return "unknown";
      }
    })().finally(() => pending.delete(message.id));
    pending.set(message.id, task);
    return task;
  }

  return async function handler(req, res) {
    if (req.method === "GET") {
      const token = env.WHATSAPP_VERIFY_TOKEN;
      const query = req.query || Object.fromEntries(new URL(req.url, "https://localhost").searchParams);
      return token && query["hub.mode"] === "subscribe" && query["hub.verify_token"] === token &&
        typeof query["hub.challenge"] === "string"
        ? res.status(200).send(query["hub.challenge"]) : res.status(403).send("Verification rejected");
    }
    if (req.method !== "POST") return res.status(405).send("Method not allowed");
    const secret = env.WHATSAPP_APP_SECRET || env.META_APP_SECRET;
    const token = env.WHATSAPP_TOKEN?.trim(), phoneId = env.WHATSAPP_PHONE_ID?.trim();
    if (!secret || !token || !/^\d{6,25}$/.test(phoneId || "")) {
      log.warn("[WA] missing_required_configuration");
      return res.status(503).send("Temporarily unavailable");
    }
    if (!req.headers?.["x-hub-signature-256"]) return res.status(401).send("Unauthorized");
    try {
      const raw = await readRaw(req);
      if (!validSignature(raw, req.headers["x-hub-signature-256"], secret)) return res.status(401).send("Unauthorized");
      const body = JSON.parse(raw.toString("utf8"));
      const instant = now();
      for (const [key, stamp] of accepted) if (stamp < instant - RECENT_MS) accepted.delete(key);
      const messages = readMessages(body, phoneId, instant);
      if (messages.length > 16) {
        log.warn("[WA] unusual_batch_size", { count: messages.length });
        return res.status(503).send("Temporary batch limit");
      }
      if (!messages.length) return res.status(200).send(EVENT_ACK);
      log.info("[WA] inbound_authenticated", { count: messages.length });
      const results = await Promise.all(messages.map(message => send(message, phoneId, token)));
      return results.includes("retry") ? res.status(503).send("Retry later") : res.status(200).send(EVENT_ACK);
    } catch (error) {
      return res.status(error.message === "limit" ? 413 : 400).send("Invalid body");
    }
  };
}

let db;
async function saveToCrm(message, reply, source) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY || message.type !== "text") return;
  if (!db) {
    const { createClient } = require("@supabase/supabase-js");
    db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
      global: { fetch: (url, options = {}) => globalThis.fetch(url, {
        ...options,
        signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(750)]) : AbortSignal.timeout(750)
      }) }
    });
  }
  const { findOrCreateLead, findOrCreateConversation, saveMessage } = require("../../services/conversationService");
  const lead = await findOrCreateLead(db, { phone: message.from, channel: "whatsapp" });
  const { conversation } = await findOrCreateConversation(db, lead.id, "whatsapp");
  await saveMessage(db, { conversationId: conversation.id, role: "usuario", content: message.text.body,
    metadata: { whatsapp_msg_id: message.id } });
  await saveMessage(db, { conversationId: conversation.id, role: "asistente", content: reply, metadata: { source } });
}

module.exports = createHandler({ save: saveToCrm, accepted: ACCEPTED, pending: IN_FLIGHT });
module.exports.createHandler = createHandler;
module.exports.config = { api: { bodyParser: false } };
