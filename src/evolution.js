'use strict';

const axios = require('axios');

const BASE_URL = (process.env.EVOLUTION_BASE_URL || 'https://sua-evolution-api.com')
  .replace(/\/$/, '')
  .replace(/\/manager$/, ''); // remove /manager se vier por engano
const API_KEY  = process.env.EVOLUTION_API_KEY || '';

// ── Helpers ───────────────────────────────────────────────────────────────────

function cleanPhone(phone) {
  const n = phone.replace(/\D/g, '');
  let f = n.startsWith('55') ? n : '55' + n;
  // Números com 12 dígitos (sem o 9) → adiciona o 9 após o DDD
  if (f.length === 12) f = f.slice(0, 4) + '9' + f.slice(4);
  return f;
}

function toJid(phone) {
  return cleanPhone(phone) + '@s.whatsapp.net';
}

// ── Requester ─────────────────────────────────────────────────────────────────

async function request(instance, endpoint, payload) {
  const url = `${BASE_URL}${endpoint}/${instance}`;
  try {
    const res = await axios.post(url, payload, {
      headers: { 'Content-Type': 'application/json', apikey: API_KEY },
      timeout: 15000
    });
    return { ok: true, data: res.data };
  } catch (err) {
    return {
      ok: false,
      error: err.response?.data || err.message,
      status: err.response?.status
    };
  }
}

// ── Senders ───────────────────────────────────────────────────────────────────

async function sendText(instance, phone, text) {
  return request(instance, '/message/sendText', {
    number: cleanPhone(phone),
    text
  });
}

async function sendImage(instance, phone, url, caption) {
  return request(instance, '/message/sendMedia', {
    number: cleanPhone(phone),
    mediatype: 'image',
    media: url,
    caption: caption || ''
  });
}

async function sendVideo(instance, phone, url, caption) {
  return request(instance, '/message/sendMedia', {
    number: cleanPhone(phone),
    mediatype: 'video',
    media: url,
    caption: caption || ''
  });
}

async function sendAudio(instance, phone, url) {
  // Tenta baixar e enviar como PTT em base64
  try {
    const res = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: 30000,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    const b64 = 'data:audio/mpeg;base64,' + Buffer.from(res.data).toString('base64');
    const r = await request(instance, '/message/sendWhatsAppAudio', {
      number: cleanPhone(phone),
      audio: b64,
      delay: 1200,
      encoding: true
    });
    if (r.ok) return r;
  } catch (_) { /* fallback abaixo */ }

  // Fallback: enviar por URL direta
  return request(instance, '/message/sendWhatsAppAudio', {
    number: cleanPhone(phone),
    audio: url,
    delay: 1200
  });
}

module.exports = { sendText, sendImage, sendVideo, sendAudio, toJid, cleanPhone };
