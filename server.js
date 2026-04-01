'use strict';

require('dotenv').config();

const express = require('express');
const path    = require('path');
const app     = express();

const { Funnels, Products, Instances, Conversations, Logs } = require('./src/db');
const engine = require('./src/engine');

const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── Helpers ───────────────────────────────────────────────────────────────────

function log(level, type, message, data, phoneKey) {
  Logs.add(level, type, message, data, phoneKey);
  console.log(`[${level}] ${type}: ${message}`);
}

function extractText(message) {
  if (!message) return '';
  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    '[MÍDIA]'
  );
}

// ── Webhook: Kiwify ───────────────────────────────────────────────────────────

app.post('/webhook/kiwify', async (req, res) => {
  const body = req.body;
  res.json({ received: true }); // responde imediatamente

  try {
    const order = body.order || body;

    // Verifica se é venda aprovada
    const eventType = order.webhook_event_type || order.order_status || '';
    const isApproved = eventType === 'order_approved' || eventType === 'paid';

    if (!isApproved) {
      log('DEBUG', 'KIWIFY', `Evento ignorado: ${eventType}`);
      return;
    }

    const customer    = order.Customer || {};
    const product     = order.Product  || {};
    const phone       = (customer.mobile || customer.phone || '').replace(/\D/g, '');
    const productId   = String(product.product_id || '');
    const productName = product.product_name || 'Produto';
    const orderId     = order.order_id || ('KW_' + Date.now());
    const customerName= customer.full_name || customer.first_name || 'Cliente';
    const customerEmail = customer.email || '';

    log('INFO', 'KIWIFY_RECEIVED', `Venda aprovada — ${customerName}`, {
      orderId, productId, productName, phone: phone.slice(-4)
    });

    if (!phone || phone.length < 8) {
      log('WARNING', 'KIWIFY', 'Telefone ausente ou inválido', { raw: customer.mobile });
      return;
    }

    const mapping = Products.findByPlatformProduct('kiwify', productId);
    if (!mapping || !mapping.funnel_id) {
      log('WARNING', 'KIWIFY_NO_MAPPING', `Produto sem funil mapeado: ${productId}`, { productName });
      return;
    }

    const result = await engine.startFunnel({
      phone,
      funnelId:      mapping.funnel_id,
      orderId,
      customerName,
      customerEmail,
      platform:      'kiwify',
      productName
    });

    log(result.ok ? 'INFO' : 'WARNING', 'KIWIFY_DISPATCH',
      result.ok ? `Funil iniciado — instância ${result.instance}` : result.reason,
      { orderId, phone: phone.slice(-4) }
    );

  } catch (err) {
    log('ERROR', 'KIWIFY_ERROR', err.message, { stack: err.stack });
  }
});

// ── Webhook: Ticto ────────────────────────────────────────────────────────────

app.post('/webhook/ticto', async (req, res) => {
  const body = req.body;
  res.json({ received: true });

  try {
    const status = String(body.status || '').toLowerCase();

    // Somente vendas autorizadas/aprovadas
    if (status !== 'authorized' && status !== 'approved' && status !== 'paid') {
      log('DEBUG', 'TICTO', `Evento ignorado: ${status}`);
      return;
    }

    const customer = body.customer || {};
    const item     = body.item     || {};
    const order    = body.order    || {};

    // Monta o telefone a partir dos campos ddi + ddd + number
    const phoneObj = customer.phone || {};
    const ddi    = String(phoneObj.ddi  || '55').replace(/\D/g, '');
    const ddd    = String(phoneObj.ddd  || '');
    const number = String(phoneObj.number || customer.phone_number || '');
    const phone  = (ddi + ddd + number).replace(/\D/g, '');

    const productId   = String(item.product_id || '');
    const productName = item.product_name || 'Produto';
    const orderId     = order.hash || order.id || ('TC_' + Date.now());
    const customerName= customer.name || 'Cliente';
    const customerEmail = customer.email || '';

    log('INFO', 'TICTO_RECEIVED', `Venda autorizada — ${customerName}`, {
      orderId, productId, productName, phone: phone.slice(-4)
    });

    if (!phone || phone.length < 8) {
      log('WARNING', 'TICTO', 'Telefone ausente ou inválido', { phoneObj });
      return;
    }

    const mapping = Products.findByPlatformProduct('ticto', productId);
    if (!mapping || !mapping.funnel_id) {
      log('WARNING', 'TICTO_NO_MAPPING', `Produto sem funil mapeado: ${productId}`, { productName });
      return;
    }

    const result = await engine.startFunnel({
      phone,
      funnelId:      mapping.funnel_id,
      orderId,
      customerName,
      customerEmail,
      platform:      'ticto',
      productName
    });

    log(result.ok ? 'INFO' : 'WARNING', 'TICTO_DISPATCH',
      result.ok ? `Funil iniciado — instância ${result.instance}` : result.reason,
      { orderId, phone: phone.slice(-4) }
    );

  } catch (err) {
    log('ERROR', 'TICTO_ERROR', err.message, { stack: err.stack });
  }
});

// ── Webhook: Evolution (mensagens recebidas) ──────────────────────────────────

app.post('/webhook/evolution', (req, res) => {
  res.json({ received: true });

  try {
    const data    = req.body?.data;
    const key     = data?.key;
    if (!data || !key) return;
    if (key.fromMe) return; // ignora mensagens próprias

    const remoteJid    = key.remoteJid || '';
    const phone        = remoteJid.replace('@s.whatsapp.net', '').replace('@g.us', '');
    const messageText  = extractText(data.message);
    const instanceName = req.body?.instance || null;

    if (!phone || remoteJid.includes('@g.us')) return; // ignora grupos

    log('DEBUG', 'EVOLUTION_IN', `Mensagem de ${phone.slice(-4)}: "${messageText.slice(0, 50)}"`, {
      phone: phone.slice(-4), instance: instanceName
    });

    engine.handleIncoming(phone, messageText, instanceName);

  } catch (err) {
    log('ERROR', 'EVOLUTION_ERROR', err.message);
  }
});

// ── API: Dashboard ────────────────────────────────────────────────────────────

app.get('/api/dashboard', (req, res) => {
  const convStats = Conversations.stats();
  const funnels   = Funnels.list();
  const products  = Products.list();
  const instances = Instances.getActive();

  res.json({
    ok: true,
    data: {
      conversations: convStats,
      total_funnels:    funnels.length,
      total_products:   products.length,
      active_instances: instances.length,
      recent_conversations: Conversations.list().slice(0, 10)
    }
  });
});

// ── API: Funnels ──────────────────────────────────────────────────────────────

app.get('/api/funnels', (req, res) => {
  res.json({ ok: true, data: Funnels.list() });
});

app.get('/api/funnels/:id', (req, res) => {
  const f = Funnels.get(req.params.id);
  if (!f) return res.status(404).json({ ok: false, error: 'Não encontrado' });
  res.json({ ok: true, data: f });
});

app.post('/api/funnels', (req, res) => {
  const { name, description } = req.body;
  if (!name?.trim()) return res.status(400).json({ ok: false, error: 'Nome obrigatório' });
  const id = Funnels.create({ name, description });
  res.json({ ok: true, id });
});

app.put('/api/funnels/:id', (req, res) => {
  const f = Funnels.get(req.params.id);
  if (!f) return res.status(404).json({ ok: false, error: 'Não encontrado' });
  Funnels.save(req.params.id, req.body);
  res.json({ ok: true });
});

app.delete('/api/funnels/:id', (req, res) => {
  Funnels.delete(req.params.id);
  res.json({ ok: true });
});

// ── API: Products ─────────────────────────────────────────────────────────────

app.get('/api/products', (req, res) => {
  res.json({ ok: true, data: Products.list() });
});

app.post('/api/products', (req, res) => {
  const { platform, product_id, product_name, funnel_id } = req.body;
  if (!platform || !product_id || !product_name) {
    return res.status(400).json({ ok: false, error: 'Campos obrigatórios: platform, product_id, product_name' });
  }
  try {
    const id = Products.create({ platform, product_id, product_name, funnel_id });
    res.json({ ok: true, id });
  } catch (e) {
    if (e.message.includes('UNIQUE')) {
      res.status(400).json({ ok: false, error: 'Produto já cadastrado para esta plataforma' });
    } else {
      res.status(500).json({ ok: false, error: e.message });
    }
  }
});

app.get('/api/products/:id', (req, res) => {
  const p = Products.get(req.params.id);
  if (!p) return res.status(404).json({ ok: false, error: 'Não encontrado' });
  res.json({ ok: true, data: p });
});

app.put('/api/products/:id', (req, res) => {
  const p = Products.get(req.params.id);
  if (!p) return res.status(404).json({ ok: false, error: 'Não encontrado' });
  Products.update(req.params.id, { ...p, ...req.body });
  res.json({ ok: true });
});

app.delete('/api/products/:id', (req, res) => {
  Products.delete(req.params.id);
  res.json({ ok: true });
});

// ── API: Instances ────────────────────────────────────────────────────────────

app.get('/api/instances', (req, res) => {
  res.json({ ok: true, data: Instances.list() });
});

// Verifica status real de uma instância na Evolution API
app.get('/api/instances/:name/status', async (req, res) => {
  const name = req.params.name;
  const BASE = (process.env.EVOLUTION_BASE_URL || '').replace(/\/$/, '').replace(/\/manager$/, '');
  const KEY  = process.env.EVOLUTION_API_KEY || '';
  try {
    const axios = require('axios');
    const r = await axios.get(`${BASE}/instance/connectionState/${name}`, {
      headers: { apikey: KEY },
      timeout: 6000
    });
    const state = r.data?.instance?.state || r.data?.state || 'unknown';
    res.json({ ok: true, name, state, connected: state === 'open' });
  } catch (err) {
    const state = err.response?.status === 404 ? 'not_found' : 'error';
    res.json({ ok: false, name, state, connected: false, error: err.message });
  }
});

app.post('/api/instances', (req, res) => {
  const { name } = req.body;
  if (!name?.trim()) return res.status(400).json({ ok: false, error: 'Nome obrigatório' });
  Instances.add(name);
  res.json({ ok: true });
});

app.patch('/api/instances/:name/toggle', (req, res) => {
  const { active } = req.body;
  Instances.toggle(req.params.name, active);
  res.json({ ok: true });
});

app.delete('/api/instances/:name', (req, res) => {
  Instances.remove(req.params.name);
  res.json({ ok: true });
});

// ── API: Conversations ────────────────────────────────────────────────────────

app.get('/api/conversations', (req, res) => {
  res.json({ ok: true, data: Conversations.list() });
});

// ── API: Logs ─────────────────────────────────────────────────────────────────

app.get('/api/logs', (req, res) => {
  const { level, type, phoneKey, limit } = req.query;
  res.json({ ok: true, data: Logs.list({ level, type, phoneKey, limit }) });
});

// ── Fallback SPA ──────────────────────────────────────────────────────────────

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Start ─────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log('');
  console.log('  ███╗   ██╗███████╗██╗  ██╗███████╗ █████╗ ██████╗ ');
  console.log('  ████╗  ██║██╔════╝╚██╗██╔╝╚════██║██╔══██╗██╔══██╗');
  console.log('  ██╔██╗ ██║█████╗   ╚███╔╝     ██╔╝███████║██████╔╝');
  console.log('  ██║╚██╗██║██╔══╝   ██╔██╗    ██╔╝ ██╔══██║██╔═══╝ ');
  console.log('  ██║ ╚████║███████╗██╔╝ ██╗   ██║  ██║  ██║██║     ');
  console.log('  ╚═╝  ╚═══╝╚══════╝╚═╝  ╚═╝   ╚═╝  ╚═╝  ╚═╝╚═╝     ');
  console.log('');
  console.log(`  Sistema de Automação WhatsApp — v1.0`);
  console.log(`  Porta: ${PORT}`);
  console.log(`  Evolution: ${process.env.EVOLUTION_BASE_URL || 'não configurada'}`);
  console.log('');
  console.log('  Webhooks:');
  console.log(`    POST /webhook/kiwify    → Kiwify`);
  console.log(`    POST /webhook/ticto     → Ticto`);
  console.log(`    POST /webhook/evolution → Evolution (mensagens)`);
  console.log('');
});
