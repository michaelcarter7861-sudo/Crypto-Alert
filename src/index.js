import adUnlockHtml from '../public/ad-unlock.html';
import { escapeHtml, timingSafeEqual, verifyTelegramInitData, parseAddress, callbackChain, jsonResponse } from './utils.js';
import { resolveToken, getSecurity, riskCard, chooserMarkup } from './scanner.js';
import { autoResume, listAlerts, deleteAlert, beginAlert, consumePending, cronTick } from './alerts.js';
import { TIERS, sendTelegram, createPurchaseIntent, validatePreCheckout, applySuccessfulPayment, refundPayment, grantAdReward, nativeAd } from './monetization.js';

const nowSec = () => Math.floor(Date.now() / 1000);

async function send(env, chatId, text, reply_markup = undefined, extra = {}) {
  return sendTelegram(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...(reply_markup ? { reply_markup } : {}), ...extra });
}

function vipKeyboard() {
  return { inline_keyboard: [[
    { text: 'Starter · 250 Stars', callback_data: 'vip:starter' },
    { text: 'Trader · 400 Stars', callback_data: 'vip:trader' }
  ], [
    { text: 'Pro · 500 Stars', callback_data: 'vip:pro' },
    { text: 'Whale · 750 Stars', callback_data: 'vip:whale' }
  ]] };
}

async function handleCommand(env, message) {
  const tgId = message.from.id, chatId = message.chat.id, text = String(message.text || '').trim();
  const command = text.split(/\s+/, 1)[0].split('@')[0].toLowerCase();
  if (command === '/start') {
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET is_blocked=0 WHERE tg_id=?').bind(tgId),
      env.DB.prepare("UPDATE alerts SET status='armed' WHERE tg_id=? AND status='paused_blocked'").bind(tgId)
    ]);
    await send(env, chatId, 'Welcome to Zinda Parchi.\nFree: 3 active alerts, checked every 2–4 min, plus +1 slot per rewarded ad (up to 3/day).\nVIP: 1-minute checks and 0 ads. Paste a token contract address to see a raw pre-check.');
    return true;
  }
  if (command === '/alerts') {
    const result = await listAlerts(env, tgId), rows = result.results || [];
    const statuses = { armed: '🟢', sending: '⏳', triggered_waiting_deadband: '🔁', delivery_unknown: '❔', suspended_limit: '⏸', paused_blocked: '🚫', pair_missing: '⚫' };
    let textOut = rows.length ? rows.map(a => `${statuses[a.status] || '•'} #${a.id} ${escapeHtml(a.symbol)} · ${escapeHtml(a.chain)} · ${escapeHtml(a.alert_type)} ${a.target_low === null ? a.target_high : `${a.target_low}–${a.target_high}`} · ${escapeHtml(a.status)}`).join('\n') : 'You have no alerts.';
    const buttons = rows.slice(0, 30).map(a => [{ text: `Delete #${a.id}`, callback_data: `d:${a.id}` }]);
    const user = await env.DB.prepare('SELECT vip_tier,vip_expires_at,ad_bonus_today,ad_bonus_date FROM users WHERE tg_id=?').bind(tgId).first();
    if (!(user?.vip_tier && user.vip_expires_at > nowSec()) && (user?.ad_bonus_date !== new Date().toISOString().slice(0, 10) || user.ad_bonus_today < 3) && env.ADSGRAM_REWARD_BLOCK_ID) {
      const origin = new URL(env.PUBLIC_BASE_URL || 'https://example.invalid');
      buttons.push([{ text: 'Watch Ad (+1 Slot)', web_app: { url: `${origin.origin}/ad-unlock` } }]);
    }
    textOut = textOut.slice(0, 3900);
    await send(env, chatId, textOut, buttons.length ? { inline_keyboard: buttons } : undefined);
    return true;
  }
  if (command === '/cancel') {
    await env.DB.prepare('DELETE FROM pending_actions WHERE tg_id=? AND expires_at>?').bind(tgId, nowSec()).run();
    await send(env, chatId, 'Pending alert setup cancelled.');
    return true;
  }
  if (command === '/vip') {
    const user = await env.DB.prepare('SELECT vip_tier,vip_expires_at FROM users WHERE tg_id=?').bind(tgId).first();
    const status = user?.vip_tier && user.vip_expires_at > nowSec() ? `Current: ${escapeHtml(user.vip_tier)} VIP until ${new Date(user.vip_expires_at * 1000).toISOString()}.` : 'Current: Free tier.';
    await send(env, chatId, `${status}\nVIP includes 1-minute checks and 0 ads. Purchases use Telegram Stars (XTR).`, vipKeyboard());
    return true;
  }
  if (command === '/paysupport') {
    await send(env, chatId, 'Telegram Stars billing support: include your Telegram account and payment charge details when requesting help. Refunds are handled through Telegram payment support and applicable platform rules.');
    return true;
  }
  return false;
}

async function resolveAndShow(env, chatId, ca, chain = null) {
  const result = await resolveToken(ca, chain);
  if (!result.matches?.length) { await send(env, chatId, 'No liquid matching pair was found for that contract.'); return; }
  if (!chain && result.matches.length > 1) {
    const markup = chooserMarkup(result.matches, ca);
    await send(env, chatId, 'This contract matches multiple EVM chains. Choose one to continue:', markup);
    return;
  }
  const chosen = result.matches[0];
  const security = await getSecurity(env, chosen.chain, ca);
  const card = riskCard(chosen.pair, chosen.chain, ca, security, env);
  await send(env, chatId, card.text, card.reply_markup);
}

async function handleMessage(env, message, ctx) {
  const tgId = Number(message.from?.id), chatId = message.chat?.id;
  if (!tgId || chatId === undefined) return;
  await env.DB.prepare('INSERT OR IGNORE INTO users (tg_id) VALUES (?)').bind(tgId).run();
  if (message.successful_payment) { await applySuccessfulPayment(env, message); return; }
  if (message.refunded_payment) { await refundPayment(env, message); return; }
  if (await handleCommand(env, message)) return;
  if (typeof message.text !== 'string') return;
  const address = parseAddress(message.text);
  if (address) {
    const row = await env.DB.prepare('UPDATE users SET scan_count=scan_count+1 WHERE tg_id=? AND (vip_tier IS NULL OR vip_expires_at<=?) RETURNING scan_count').bind(tgId, nowSec()).first();
    if (row && row.scan_count % 3 === 0 && env.ADSGRAM_ENABLED === 'true') ctx.waitUntil(nativeAd(env, tgId, message.from.language_code || 'en'));
    await resolveAndShow(env, chatId, address.ca);
    return;
  }
  await consumePending(env, tgId, message.text, text => send(env, chatId, text));
}

async function handleCallback(env, callback) {
  if (callback.from?.id) await env.DB.prepare('INSERT OR IGNORE INTO users (tg_id) VALUES (?)').bind(callback.from.id).run();
  await sendTelegram(env, 'answerCallbackQuery', { callback_query_id: callback.id });
  const data = String(callback.data || ''), tgId = Number(callback.from.id), chatId = callback.message?.chat?.id || tgId;
  if (data.startsWith('sc:')) {
    const [, code, ca] = data.split(':'); const chain = callbackChain(code);
    if (chain) await resolveAndShow(env, chatId, ca, chain);
    return;
  }
  if (data.startsWith('ma:') || data.startsWith('pr:')) {
    const [action, code, ca] = data.split(':'); const chain = callbackChain(code);
    if (!chain) return;
    const resolution = await resolveToken(ca, chain);
    const pair = resolution.matches?.[0]?.pair;
    if (!pair) { await send(env, chatId, 'Pair is no longer available.'); return; }
    const type = action === 'pr' ? 'price_range' : 'mcap_above';
    const step = await beginAlert(env, tgId, type, chain, ca, pair);
    if (step === 'direction') await send(env, chatId, 'Choose the market-cap direction:', { inline_keyboard: [[{ text: 'Above', callback_data: 'direction:above' }, { text: 'Below', callback_data: 'direction:below' }]] });
    else await send(env, chatId, 'Send low and high prices together, or send the low price first.');
    return;
  }
  if (data.startsWith('direction:')) { await consumePending(env, tgId, data.slice(10), text => send(env, chatId, text)); return; }
  if (data.startsWith('d:')) {
    const id = Number(data.slice(2));
    if (Number.isInteger(id)) await deleteAlert(env, tgId, id);
    await send(env, chatId, 'Alert deleted if it belonged to you.'); return;
  }
  if (data.startsWith('vip:')) {
    const tier = data.slice(4);
    const result = await createPurchaseIntent(env, tgId, tier);
    if (result.error) await send(env, chatId, escapeHtml(result.error));
    return;
  }
}

async function handleWebhook(request, env, ctx) {
  if (!env.WEBHOOK_SECRET || !env.TELEGRAM_BOT_TOKEN || !(await timingSafeEqual(request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '', env.WEBHOOK_SECRET))) return new Response('Unauthorized', { status: 401 });
  let update;
  try { update = await request.json(); } catch { return new Response('OK'); }
  try {
    if (update.pre_checkout_query) {
      await validatePreCheckout(env, update.pre_checkout_query);
      return new Response('OK');
    }
    if (update.message) { await handleMessage(env, update.message, ctx); return new Response('OK'); }
    if (update.callback_query) { await handleCallback(env, update.callback_query); return new Response('OK'); }
    if (update.my_chat_member) {
      const u = update.my_chat_member, tgId = u.chat?.id, status = u.new_chat_member?.status;
      if (tgId) {
        await env.DB.prepare('INSERT OR IGNORE INTO users (tg_id) VALUES (?)').bind(tgId).run();
        if (status === 'kicked') await env.DB.batch([
          env.DB.prepare('UPDATE users SET is_blocked=1 WHERE tg_id=?').bind(tgId),
          env.DB.prepare(`UPDATE alerts SET status='paused_blocked' WHERE tg_id=? AND status IN ('armed','sending','triggered_waiting_deadband','delivery_unknown')`).bind(tgId)
        ]);
        else if (status === 'member') await env.DB.batch([
          env.DB.prepare('UPDATE users SET is_blocked=0 WHERE tg_id=?').bind(tgId),
          env.DB.prepare("UPDATE alerts SET status='armed' WHERE tg_id=? AND status='paused_blocked'").bind(tgId)
        ]);
      }
    }
    return new Response('OK');
  } catch (error) {
    if (update.message?.successful_payment || update.pre_checkout_query) return new Response('Retry', { status: 500 });
    return new Response('OK');
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return jsonResponse({ ok: true, version: '1.2' });
    if (url.pathname === '/webhook' && request.method === 'POST') return handleWebhook(request, env, ctx);
    if (url.pathname === '/adsgram-reward') {
      try {
        const secret = url.searchParams.get('secret') || '';
        if (env.ADSGRAM_REWARD_SECRET && await timingSafeEqual(secret, env.ADSGRAM_REWARD_SECRET)) {
          const id = Number(url.searchParams.get('userid'));
          if (Number.isSafeInteger(id) && id > 0) await grantAdReward(env, id);
        }
      } catch {}
      return new Response('OK', { status: 200 });
    }
    if (url.pathname === '/api/verify-init' && request.method === 'POST') {
      try {
        const body = await request.json();
        const result = await verifyTelegramInitData(body?.initData, env.TELEGRAM_BOT_TOKEN);
        return result ? jsonResponse({ ok: true, userId: result.id }) : jsonResponse({ ok: false }, 401);
      } catch { return jsonResponse({ ok: false }, 400); }
    }
    if (url.pathname === '/ad-unlock' && request.method === 'GET') {
      const block = JSON.stringify(String(env.ADSGRAM_REWARD_BLOCK_ID || '')).replace(/</g, '\\u003c');
      return new Response(adUnlockHtml.replace('__ADSGRAM_REWARD_BLOCK_ID__', block), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    }
    return new Response('Not found', { status: 404 });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      if (event.cron === '* * * * *' || event.cron === '0-58/2 * * * *' || event.cron === '1-59/2 * * * *') await cronTick(event, env);
    })());
  }
};
