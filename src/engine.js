'use strict';

const { Funnels, Conversations, Instances, Logs } = require('./db');
const evo = require('./evolution');

// phoneKey -> { waitingReply: bool }
const state = new Map();

let rrIndex = 0;

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function extractPhoneKey(phone) {
  return phone.replace(/\D/g, '').slice(-8);
}

function getNextInstance() {
  const list = Instances.getActive();
  if (!list.length) {
    Logs.add('ERROR', 'INSTANCE', 'Nenhuma instancia ativa cadastrada');
    return null;
  }
  const inst = list[rrIndex % list.length];
  rrIndex++;
  Instances.markUsed(inst.name);
  return inst.name;
}

// Tenta enviar usando a instancia da conversa, com fallback para outras ativas
async function sendWithFallback(conv, type, content, mediaUrl, phoneKey) {
  const phone    = conv.customer_phone;
  const primary  = conv.instance_name;
  const allActive = Instances.getActive().map(i => i.name);

  // Coloca a instancia principal na frente
  const order = [primary, ...allActive.filter(n => n !== primary)];

  for (const instance of order) {
    let result = { ok: false };
    try {
      switch (type) {
        case 'text':  result = await evo.sendText(instance, phone, content);                break;
        case 'image': result = await evo.sendImage(instance, phone, mediaUrl, content);     break;
        case 'video': result = await evo.sendVideo(instance, phone, mediaUrl, content);     break;
        case 'audio': result = await evo.sendAudio(instance, phone, mediaUrl);              break;
      }
    } catch (e) {
      Logs.add('WARNING', 'ENGINE_SEND', `Excecao na instancia ${instance}: ${e.message}`, null, phoneKey);
      continue;
    }

    if (result.ok) {
      // Atualiza instancia usada se mudou
      if (instance !== primary) {
        Conversations.updateInstance(phoneKey, instance);
        Logs.add('INFO', 'ENGINE_FALLBACK', `Trocou para instancia ${instance}`, null, phoneKey);
      }
      Instances.markUsed(instance);
      return { ok: true };
    }

    Logs.add('WARNING', 'ENGINE_SEND', `Falha na instancia ${instance}`, { error: result.error }, phoneKey);
  }

  return { ok: false, error: 'Todas as instancias falharam' };
}

async function executeStep(phoneKey) {
  const s = state.get(phoneKey);
  if (!s || s.waitingReply) return;

  const conv = Conversations.get(phoneKey);
  if (!conv || conv.status === 'completed' || conv.status === 'canceled' || conv.status === 'error') {
    state.delete(phoneKey);
    return;
  }

  const funnel = Funnels.get(conv.funnel_id);
  if (!funnel || !funnel.steps || funnel.steps.length === 0) {
    Logs.add('ERROR', 'ENGINE', 'Funil nao encontrado ou vazio', { funnelId: conv.funnel_id }, phoneKey);
    Conversations.setError(phoneKey, 'Funil nao encontrado ou vazio');
    state.delete(phoneKey);
    return;
  }

  const step = funnel.steps[conv.step_index];
  if (!step) {
    Conversations.complete(phoneKey);
    state.delete(phoneKey);
    Logs.add('INFO', 'ENGINE', `Funil concluido`, null, phoneKey);
    return;
  }

  Logs.add('INFO', 'ENGINE_STEP',
    `Executando passo ${conv.step_index + 1}/${funnel.steps.length} (${step.type}) via ${conv.instance_name}`,
    { phoneKey, type: step.type, instance: conv.instance_name }, phoneKey
  );

  try {
    if (step.delay_before > 0) await sleep(step.delay_before * 1000);
    if (step.show_typing && step.type !== 'delay') await sleep(2500);

    // Variaveis dinamicas
    const firstName = (conv.customer_name || 'Cliente').split(' ')[0];
    function applyVars(text) {
      return (text || '')
        .replace(/\{\{nome\}\}/gi,    firstName)
        .replace(/\{\{email\}\}/gi,   conv.customer_email || '')
        .replace(/\{\{produto\}\}/gi, conv.product_name   || '');
    }

    let result = { ok: true };

    if (step.type === 'delay') {
      await sleep((step.delay_seconds || 5) * 1000);
    } else {
      result = await sendWithFallback(
        conv,
        step.type,
        applyVars(step.content),
        step.media_url,
        phoneKey
      );
    }

    if (!result.ok) {
      Logs.add('ERROR', 'ENGINE_SEND', `Falha definitiva no passo ${conv.step_index + 1}`, { error: result.error }, phoneKey);
      Conversations.setError(phoneKey, result.error);
      state.delete(phoneKey);
      return;
    }

    if (step.wait_for_reply && step.type !== 'delay') {
      Conversations.setStep(phoneKey, conv.step_index, 'waiting_reply');
      state.set(phoneKey, { waitingReply: true });
      Logs.add('INFO', 'ENGINE', `Aguardando resposta no passo ${conv.step_index + 1}`, null, phoneKey);
      return;
    }

    const next = conv.step_index + 1;
    Conversations.setStep(phoneKey, next, 'active');
    setTimeout(() => executeStep(phoneKey), 400);

  } catch (err) {
    Logs.add('CRITICAL', 'ENGINE_EXCEPTION', err.message, { stack: err.stack }, phoneKey);
    Conversations.setError(phoneKey, err.message);
    state.delete(phoneKey);
  }
}

async function startFunnel({ phone, funnelId, orderId, customerName, customerEmail, platform, productName }) {
  const phoneKey = extractPhoneKey(phone);

  if (!phoneKey || phoneKey.length < 6) {
    Logs.add('WARNING', 'ENGINE', 'Telefone invalido ou muito curto', { phone });
    return { ok: false, reason: 'Telefone invalido' };
  }

  const existing = Conversations.get(phoneKey);
  if (existing && (existing.status === 'active' || existing.status === 'waiting_reply')) {
    Logs.add('WARNING', 'ENGINE', 'Conversa ativa ja existe, ignorando duplicata', { phoneKey }, phoneKey);
    return { ok: false, reason: 'Conversa ativa ja existe para este numero' };
  }

  const funnel = Funnels.get(funnelId);
  if (!funnel || !funnel.steps || funnel.steps.length === 0) {
    Logs.add('ERROR', 'ENGINE', 'Funil invalido ou sem passos', { funnelId });
    return { ok: false, reason: 'Funil nao encontrado ou sem passos' };
  }

  const instance = getNextInstance();
  if (!instance) return { ok: false, reason: 'Nenhuma instancia ativa disponivel — cadastre no painel' };

  Conversations.upsert({
    phone_key:      phoneKey,
    remote_jid:     evo.toJid(phone),
    funnel_id:      funnelId,
    step_index:     0,
    customer_name:  customerName  || 'Cliente',
    customer_phone: phone,
    customer_email: customerEmail || '',
    order_id:       orderId       || null,
    platform:       platform      || null,
    product_name:   productName   || null,
    instance_name:  instance,
    status:         'active'
  });

  state.set(phoneKey, { waitingReply: false });

  Logs.add('INFO', 'ENGINE_START', `Funil "${funnel.name}" iniciado via ${instance}`, {
    phone: phone.slice(-4), phoneKey, instance, platform, orderId
  }, phoneKey);

  executeStep(phoneKey).catch(err =>
    Logs.add('CRITICAL', 'ENGINE_ASYNC', err.message, { phoneKey }, phoneKey)
  );

  return { ok: true, phoneKey, instance };
}

function handleIncoming(phone, messageText, instanceName) {
  const phoneKey = extractPhoneKey(phone);
  if (!phoneKey) return false;

  const conv = Conversations.get(phoneKey);
  if (!conv || conv.status !== 'waiting_reply') return false;

  Logs.add('INFO', 'ENGINE_REPLY', `Resposta do cliente — avancando funil`, { phoneKey, preview: messageText.slice(0, 40) }, phoneKey);

  const next = conv.step_index + 1;
  Conversations.setStep(phoneKey, next, 'active');
  state.set(phoneKey, { waitingReply: false });

  executeStep(phoneKey).catch(err =>
    Logs.add('CRITICAL', 'ENGINE_REPLY_ERR', err.message, { phoneKey }, phoneKey)
  );

  return true;
}

module.exports = { startFunnel, handleIncoming, extractPhoneKey };
