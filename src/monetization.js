import { autoResume } from './alerts.js';
import { utcDate } from './utils.js';

export const TIERS = Object.freeze({
  starter: { stars: 250, days: 20, slots: 12 },
  trader: { stars: 400, days: 25, slots: 17 },
  pro: { stars: 500, days: 30, slots: 23 },
  whale: { stars: 750, days: 40, slots: 30 }
});
const RANK = { starter: 1, trader: 2, pro: 3, whale: 4 };

export async function sendTelegram(env, method, payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), method === 'answerPreCheckoutQuery' ? 8000 : 10000);
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: controller.signal
    });
    if (!response.ok) { try { await response.body?.cancel(); } catch {} return { ok: false, status: response.status }; }
    try { return await response.json(); } catch { return { ok: false }; }
  } catch { return { ok: false }; } finally { clearTimeout(timer); }
}

export async function createPurchaseIntent(env, tgId, tier, now = Math.floor(Date.now() / 1000)) {
  const config = TIERS[tier];
  if (!config) return { error: 'Unknown VIP tier.' };
  const user = await env.DB.prepare('SELECT vip_tier,vip_expires_at FROM users WHERE tg_id=?').bind(tgId).first();
  if (user?.vip_tier && user.vip_expires_at > now && RANK[tier] < RANK[user.vip_tier]) return { error: 'An active VIP tier cannot be downgraded.' };
  const active = await env.DB.prepare('SELECT COUNT(*) AS n FROM purchase_intents WHERE tg_id=? AND used=0 AND expires_at>?').bind(tgId, now).first();
  if (Number(active?.n || 0) >= 5) return { error: 'You already have five active purchase intents. Please finish or wait for one to expire.' };
  const purchaseId = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO purchase_intents(purchase_id,tg_id,tier,stars_amount,expires_at,used) VALUES(?,?,?,?,?,0)').bind(purchaseId, tgId, tier, config.stars, now + 900).run();
  const response = await sendTelegram(env, 'sendInvoice', { chat_id: tgId, title: `${tier[0].toUpperCase()}${tier.slice(1)} VIP`, description: `${config.days} days VIP access, ${config.slots} alert slots, 1-minute checks and no ads.`, payload: purchaseId, currency: 'XTR', prices: [{ label: `${tier} VIP`, amount: config.stars }] });
  if (!response?.ok) { await env.DB.prepare('DELETE FROM purchase_intents WHERE purchase_id=? AND used=0').bind(purchaseId).run(); return { error: 'Could not create invoice. Try again shortly.' }; }
  return { ok: true };
}

export async function validatePreCheckout(env, query, now = Math.floor(Date.now() / 1000)) {
  const intent = await env.DB.prepare('SELECT * FROM purchase_intents WHERE purchase_id=?').bind(query.invoice_payload).first();
  const valid = query.currency === 'XTR' && intent && intent.used === 0 && intent.expires_at > now && intent.tg_id === Number(query.from?.id) && intent.stars_amount === Number(query.total_amount);
  const result = await sendTelegram(env, 'answerPreCheckoutQuery', { pre_checkout_query_id: query.id, ok: Boolean(valid), ...(valid ? {} : { error_message: 'This invoice is invalid or expired. Please start again.' }) });
  if (!result?.ok) throw new Error('Could not answer pre-checkout query');
}

export async function applySuccessfulPayment(env, message, now = Math.floor(Date.now() / 1000)) {
  const payment = message.successful_payment;
  const existing = await env.DB.prepare('SELECT granted FROM payments WHERE charge_id=?').bind(payment.telegram_payment_charge_id).first();
  if (existing?.granted === 1) return;
  const intent = await env.DB.prepare('SELECT * FROM purchase_intents WHERE purchase_id=? AND tg_id=?').bind(payment.invoice_payload, message.from.id).first();
  if (!intent || intent.used !== 0 || intent.expires_at <= now || intent.stars_amount !== Number(payment.total_amount) || payment.currency !== 'XTR') throw new Error('Unmatched Stars payment');
  const config = TIERS[intent.tier];
  if (!config) throw new Error('Unknown paid tier');
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO payments (charge_id,tg_id,tier,stars_amount,granted_days,granted) VALUES (?,?,?,?,?,0)').bind(payment.telegram_payment_charge_id, message.from.id, intent.tier, payment.total_amount, config.days),
    env.DB.prepare('UPDATE users SET vip_tier=?,vip_expires_at=MAX(?,vip_expires_at)+(? * 86400) WHERE tg_id=? AND (SELECT granted FROM payments WHERE charge_id=?)=0').bind(intent.tier, now, config.days, message.from.id, payment.telegram_payment_charge_id),
    env.DB.prepare('UPDATE payments SET granted=1 WHERE charge_id=?').bind(payment.telegram_payment_charge_id),
    env.DB.prepare('UPDATE purchase_intents SET used=1 WHERE purchase_id=?').bind(intent.purchase_id)
  ]);
  await env.DB.prepare("UPDATE alerts SET cadence=1 WHERE tg_id=? AND status IN ('armed','triggered_waiting_deadband')").bind(message.from.id).run();
  await autoResume(env, message.from.id, now);
  await sendTelegram(env, 'sendMessage', { chat_id: message.from.id, text: `VIP payment received. ${intent.tier} access is active for ${config.days} days.` });
}

export async function refundPayment(env, message, now = Math.floor(Date.now() / 1000)) {
  const charge = message.refunded_payment?.telegram_payment_charge_id;
  if (!charge) return;
  const payment = await env.DB.prepare('UPDATE payments SET refunded_at=? WHERE charge_id=? AND refunded_at IS NULL RETURNING tg_id,granted_days').bind(now, charge).first();
  if (!payment) return;
  await env.DB.prepare('UPDATE users SET vip_expires_at=MAX(0,vip_expires_at-(? * 86400)),vip_tier=CASE WHEN vip_expires_at-(? * 86400)<=? THEN NULL ELSE vip_tier END WHERE tg_id=?').bind(payment.granted_days, payment.granted_days, now, payment.tg_id).run();
}

export async function grantAdReward(env, tgId, now = Math.floor(Date.now() / 1000)) {
  const date = utcDate(now);
  const result = await env.DB.prepare('UPDATE users SET ad_bonus_today=CASE WHEN ad_bonus_date=? THEN ad_bonus_today+1 ELSE 1 END,ad_bonus_date=?,ad_last_reward_at=? WHERE tg_id=? AND (ad_bonus_date<>? OR ad_bonus_today<3) AND ad_last_reward_at<=? - 15').bind(date, date, now, tgId, date, now).run();
  if (result.meta?.changes === 1) {
    await autoResume(env, tgId, now);
    await sendTelegram(env, 'sendMessage', { chat_id: tgId, text: '+1 alert slot unlocked for today' });
    return true;
  }
  return false;
}

export async function nativeAd(env, tgId, language = 'en') {
  if (env.ADSGRAM_ENABLED !== 'true' || !env.ADSGRAM_TOKEN || !env.ADSGRAM_BLOCK_ID) return;
  try {
    const url = new URL('https://api.adsgram.ai/advbot');
    url.search = new URLSearchParams({ tgid: String(tgId), blockid: env.ADSGRAM_BLOCK_ID, language, token: env.ADSGRAM_TOKEN });
    const response = await fetch(url);
    if (!response.ok) { try { await response.body?.cancel(); } catch {} return; }
    const bodyText = await response.text();
    if (bodyText.length > 600000) return;
    const data = JSON.parse(bodyText);
    if (data?.text_html) await sendTelegram(env, 'sendMessage', { chat_id: tgId, text: data.text_html, parse_mode: 'HTML', protect_content: true });
  } catch { /* Ad delivery is isolated from scan results. */ }
}
