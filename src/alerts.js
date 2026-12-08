import { utcDate, parsePositiveNumber } from './utils.js';
import { fetchPairSnapshot, resolveToken } from './scanner.js';

const ACTIVE = "'armed','sending','triggered_waiting_deadband','delivery_unknown'";
const DEFAULT_FREE = 3;

export async function autoResume(env, tgId, now = Math.floor(Date.now() / 1000)) {
  const user = await env.DB.prepare('SELECT vip_tier, vip_expires_at, ad_bonus_today, ad_bonus_date FROM users WHERE tg_id = ?').bind(tgId).first();
  if (!user) return;
  const today = utcDate(now);
  const allowed = user.vip_tier && user.vip_expires_at > now ? ({ starter: 12, trader: 17, pro: 23, whale: 30 }[user.vip_tier] || 3) : DEFAULT_FREE + (user.ad_bonus_date === today ? Math.min(3, user.ad_bonus_today) : 0);
  const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM alerts WHERE tg_id=? AND status IN (${ACTIVE})`).bind(tgId).first();
  const limit = Math.max(0, allowed - Number(count?.n || 0));
  if (!limit) return;
  await env.DB.prepare(`UPDATE alerts SET status='triggered_waiting_deadband', cadence=CASE WHEN EXISTS (SELECT 1 FROM users u WHERE u.tg_id=alerts.tg_id AND u.vip_tier IS NOT NULL AND u.vip_expires_at>?) THEN 1 ELSE 2 + (unicode(substr(pair_address,-1)) % 2) END WHERE id IN (SELECT id FROM alerts WHERE tg_id=? AND status='suspended_limit' ORDER BY created_at,id LIMIT ?)`).bind(now, tgId, limit).run();
}

export async function listAlerts(env, tgId) {
  return env.DB.prepare('SELECT id, chain, symbol, alert_type, target_high, target_low, status FROM alerts WHERE tg_id=? ORDER BY created_at DESC,id DESC LIMIT 30').bind(tgId).all();
}

export async function deleteAlert(env, tgId, id, now = Math.floor(Date.now() / 1000)) {
  const result = await env.DB.prepare('DELETE FROM alerts WHERE tg_id=? AND id=?').bind(tgId, id).run();
  if (result.meta?.changes) await autoResume(env, tgId, now);
  return Boolean(result.meta?.changes);
}

export async function beginAlert(env, tgId, alertType, chain, ca, pair) {
  const actionType = alertType === 'price_range' ? 'price_range' : alertType;
  const step = actionType === 'price_range' ? 'range' : 'direction';
  await env.DB.prepare('INSERT OR REPLACE INTO pending_actions (tg_id,action_type,chain,ca,pair_address,symbol,step,temp_low,expires_at) VALUES (?,?,?,?,?,?,?,?,?)').bind(tgId, actionType, chain, ca, pair.pairAddress, pair.baseToken?.symbol || '', step, null, Math.floor(Date.now() / 1000) + 300).run();
  return step;
}

export async function consumePending(env, tgId, update, sendText, now = Math.floor(Date.now() / 1000)) {
  const action = await env.DB.prepare('SELECT * FROM pending_actions WHERE tg_id=? AND expires_at>?').bind(tgId, now).first();
  if (!action) return false;
  if (action.action_type !== 'price_range' && action.step === 'direction') {
    const dir = String(update).trim().toLowerCase();
    if (!['above', 'below'].includes(dir)) { await sendText('Choose Above or Below first.'); return true; }
    await env.DB.prepare('UPDATE pending_actions SET action_type=?, step=? WHERE tg_id=? AND expires_at>?').bind(`mcap_${dir}`, 'target', tgId, now).run();
    await sendText('Send a target market cap in USD (for example 500k or 1.2m).');
    return true;
  }
  let high, low = null;
  if (action.action_type === 'price_range') {
    const pieces = String(update).trim().split(/[\s,]+/);
    if (pieces.length === 2) { low = parsePositiveNumber(pieces[0]); high = parsePositiveNumber(pieces[1]); }
    else if (action.step === 'high' && action.temp_low) { low = Number(action.temp_low); high = parsePositiveNumber(update); }
    else {
      low = parsePositiveNumber(update);
      if (!Number.isFinite(low) || low <= 0 || low > 1e15) { await sendText('Enter a positive low price.'); return true; }
      await env.DB.prepare('UPDATE pending_actions SET temp_low=?, step=? WHERE tg_id=? AND expires_at>?').bind(low, 'high', tgId, now).run();
      await sendText('Send the high price, or send low and high together.');
      return true;
    }
    if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || high <= low || high > 1e15 || (high - low) / low < 0.07) {
      await sendText('Range must satisfy 0 < low < high ≤ 1e15 and have at least 7% spread.'); return true;
    }
  } else {
    high = parsePositiveNumber(update);
    if (!Number.isFinite(high) || high <= 0 || high > 1e15) { await sendText('Enter a positive target up to 1e15 (500k or 1.2m also work).'); return true; }
  }
  const snapshot = await fetchPairSnapshot(action.chain, action.pair_address);
  const current = action.action_type.startsWith('mcap_') ? Number(snapshot?.marketCap) : Number(snapshot?.priceUsd);
  if (!Number.isFinite(current) || current <= 0) { await sendText(action.action_type.startsWith('mcap_') ? 'Market cap unavailable; alert not created.' : 'Current price unavailable; alert not created.'); return true; }
  const already = action.action_type === 'mcap_above' ? current >= high : action.action_type === 'mcap_below' ? current <= high : current <= low || current >= high;
  if (already) { await sendText(`Already true: current ${current}`); return true; }
  const consumed = await env.DB.prepare('DELETE FROM pending_actions WHERE tg_id=? AND expires_at>? RETURNING *').bind(tgId, now).first();
  if (!consumed) { await sendText('Alert setup expired. Please start again.'); return true; }
  let inserted;
  try {
    inserted = await env.DB.prepare(`INSERT INTO alerts (tg_id,chain,ca,pair_address,symbol,alert_type,target_high,target_low,status,cadence) SELECT ?,?,?,?,?,?,?,?,'armed', CASE WHEN u.vip_tier IS NOT NULL AND u.vip_expires_at>? THEN 1 ELSE 2 + (unicode(substr(?, -1)) % 2) END FROM users u WHERE u.tg_id=? AND (SELECT COUNT(*) FROM alerts a WHERE a.tg_id=? AND a.status IN (${ACTIVE})) < CASE WHEN u.vip_tier IS NOT NULL AND u.vip_expires_at>? THEN CASE u.vip_tier WHEN 'starter' THEN 12 WHEN 'trader' THEN 17 WHEN 'pro' THEN 23 WHEN 'whale' THEN 30 ELSE 3 END ELSE 3 + CASE WHEN u.ad_bonus_date=? THEN MIN(3,u.ad_bonus_today) ELSE 0 END END`).bind(tgId, consumed.chain, consumed.ca, consumed.pair_address, consumed.symbol, consumed.action_type, high, low, now, consumed.pair_address, tgId, tgId, now, utcDate(now)).run();
  } catch (error) {
    if (String(error?.message || error).includes('UNIQUE')) { await sendText('Duplicate alert already exists.'); return true; }
    throw error;
  }
  if (inserted.meta?.changes === 1) await sendText('Alert armed.');
  else await sendText('Alert limit reached.');
  return true;
}

async function readState(env, keys) {
  const result = await env.DB.prepare('SELECT key,value FROM cron_state WHERE key IN (SELECT value FROM json_each(?))').bind(JSON.stringify(keys)).all();
  return { values: Object.fromEntries((result.results || []).map(row => [row.key, row.value])), rowsRead: Number(result.meta?.rows_read || 0) };
}

async function writeState(env, values) {
  const entries = Object.entries(values).map(([key, value]) => ({ key, value: String(value) }));
  if (!entries.length) return 0;
  const result = await env.DB.prepare("INSERT OR REPLACE INTO cron_state(key,value) SELECT json_extract(value,'$.key'),json_extract(value,'$.value') FROM json_each(?)").bind(JSON.stringify(entries)).run();
  return Number(result.meta?.rows_read || 0);
}

async function housekeeping(env, now, date) {
  const expiredVips = "SELECT tg_id FROM users WHERE vip_tier IS NOT NULL AND vip_expires_at<=? ORDER BY vip_expires_at LIMIT 5";
  const staleBonus = "SELECT tg_id FROM users WHERE ad_bonus_date<>? AND ad_bonus_today>0 ORDER BY ad_bonus_date LIMIT 5";
  await env.DB.batch([
    env.DB.prepare(`UPDATE users SET vip_tier=CASE WHEN tg_id IN (${expiredVips}) THEN NULL ELSE vip_tier END,ad_bonus_today=CASE WHEN tg_id IN (${staleBonus}) THEN 0 ELSE ad_bonus_today END WHERE tg_id IN (${expiredVips}) OR tg_id IN (${staleBonus})`).bind(now, date, now, date),
    env.DB.prepare(`UPDATE alerts SET cadence=CASE WHEN EXISTS(SELECT 1 FROM users u WHERE u.tg_id=alerts.tg_id AND u.vip_tier IS NOT NULL AND u.vip_expires_at>?) THEN 1 ELSE 2+(unicode(substr(pair_address,-1))%2) END,status=CASE WHEN status='sending' AND lease_until<? THEN 'delivery_unknown' WHEN status='delivery_unknown' AND lease_until<? THEN CASE WHEN send_attempts<2 THEN 'armed' ELSE 'triggered_waiting_deadband' END WHEN status IN ('armed','triggered_waiting_deadband') AND (SELECT COUNT(*) FROM alerts older WHERE older.tg_id=alerts.tg_id AND older.status IN ('armed','triggered_waiting_deadband') AND (older.created_at<alerts.created_at OR (older.created_at=alerts.created_at AND older.id<=alerts.id)))>COALESCE((SELECT CASE WHEN u.vip_tier IS NOT NULL AND u.vip_expires_at>? THEN CASE u.vip_tier WHEN 'starter' THEN 12 WHEN 'trader' THEN 17 WHEN 'pro' THEN 23 WHEN 'whale' THEN 30 ELSE 3 END ELSE 3+CASE WHEN u.ad_bonus_date=? THEN MIN(3,u.ad_bonus_today) ELSE 0 END END FROM users u WHERE u.tg_id=alerts.tg_id),3) THEN 'suspended_limit' ELSE status END WHERE status IN ('armed','sending','triggered_waiting_deadband','delivery_unknown')`).bind(now, now, now, now, date),
  ]);
  if (new Date(now * 1000).getUTCMinutes() % 10 === 0) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM token_cache WHERE fetched_at<?').bind(now - 300),
      env.DB.prepare('DELETE FROM purchase_intents WHERE expires_at<? OR used=1').bind(now),
      env.DB.prepare('DELETE FROM pending_actions WHERE expires_at<=?').bind(now)
    ]);
  }
}

export async function cronTick(event, env) {
  const now = Math.floor(Date.now() / 1000), date = utcDate(now);
  const cron = event.cron;
  const cadence = cron === '* * * * *' ? 1 : (new Date(now * 1000).getUTCMinutes() % 2 === 0 ? 2 : 3);
  const readsKey = 'reads_today', dateKey = 'reads_date';
  const cursorKey = `cursor_${cadence}`;
  const states = await readState(env, [dateKey, readsKey, cursorKey, 'tg_block_until']);
  let readsDate = states[dateKey] || '', readsToday = Number(states[readsKey] || 0);
  if (readsDate !== date) { readsDate = date; readsToday = 0; }
  if (cadence === 1) await housekeeping(env, now, date);
  if (cadence !== 1 && readsToday > 4000000) {
    await writeState(env, { [dateKey]: date, [readsKey]: readsToday });
    return;
  }
  let cursor = ['', '', 0];
  try { if (states[cursorKey]) cursor = JSON.parse(states[cursorKey]); } catch {}
  const query = await env.DB.prepare(`SELECT id,tg_id,chain,ca,pair_address,symbol,alert_type,target_high,target_low,status,cadence,fires_today,fires_date,miss_since,created_at FROM alerts WHERE cadence=? AND status IN ('armed','triggered_waiting_deadband') AND (chain,pair_address,id)>(?,?,?) ORDER BY chain,pair_address,id LIMIT 80`).bind(cadence, ...cursor).all();
  readsToday += Number(query.meta?.rows_read || query.results?.length || 0);
  const rows = query.results || [];
  const maxPairs = Math.max(1, Math.min(30, Number(env.MAX_PAIRS_PER_BATCH) || 30));
  const groups = new Map();
  for (const row of rows) { if (!groups.has(row.chain)) groups.set(row.chain, new Map()); groups.get(row.chain).set(row.pair_address, row); }
  const priceMap = new Map();
  const requestedPairKeys = new Set();
  let fetchCount = 0;
  for (const [chain, pairs] of groups) {
    const addresses = [...pairs.keys()];
    for (let i = 0; i < addresses.length && fetchCount < 6; i += maxPairs) {
      const part = addresses.slice(i, i + maxPairs); fetchCount++;
      for (const address of part) requestedPairKeys.add(`${chain}:${String(address).toLowerCase()}`);
      const response = await fetch(`https://api.dexscreener.com/latest/dex/pairs/${chain}/${part.map(encodeURIComponent).join(',')}`);
      if (!response.ok) { try { await response.body?.cancel(); } catch {} continue; }
      try {
        const body = await response.text();
        if (body.length <= 600000) {
          const data = JSON.parse(body);
          for (const pair of data.pairs || []) priceMap.set(`${chain}:${String(pair.pairAddress).toLowerCase()}`, pair);
        }
      } catch {}
    }
  }
  const rowsToProcess = rows.filter(row => requestedPairKeys.has(`${row.chain}:${String(row.pair_address).toLowerCase()}`));
  const changes = [], claims = [], missingNotices = [];
  let reResolveCount = 0;
  for (const row of rowsToProcess) {
    const pair = priceMap.get(`${row.chain}:${String(row.pair_address).toLowerCase()}`);
    const liq = Number(pair?.liquidity?.usd);
    const healthy = pair && Number.isFinite(liq) && liq > 0;
    if (!healthy) {
      const miss = row.miss_since || now;
      changes.push({ id: row.id, status: row.status, miss_since: miss });
      if (row.miss_since && now - row.miss_since >= 86400) {
        changes.push({ id: row.id, status: 'pair_missing', miss_since: row.miss_since });
        missingNotices.push({ tg_id: row.tg_id, symbol: row.symbol, id: row.id });
      }
      else if (row.miss_since && now - row.miss_since >= 600 && reResolveCount < 2) {
        reResolveCount++;
        const resolved = await resolveToken(row.ca, row.chain);
        const best = resolved.matches?.[0]?.pair;
        if (best && best.pairAddress !== row.pair_address) changes.push({ id: row.id, pair_address: best.pairAddress, cadence: row.cadence === 1 ? 1 : 2 + (String(best.pairAddress).codePointAt(String(best.pairAddress).length - 1) % 2), miss_since: null });
      }
      continue;
    }
    if (row.miss_since) changes.push({ id: row.id, miss_since: null });
    const value = row.alert_type.startsWith('mcap_') ? Number(pair.marketCap) : Number(pair.priceUsd);
    if (!Number.isFinite(value) || value <= 0) continue;
    const todayCount = row.fires_date === date ? row.fires_today : 0;
    if (row.status === 'triggered_waiting_deadband') {
      if (todayCount >= 5) continue;
      const rearm = row.alert_type === 'mcap_above' ? value <= 0.97 * row.target_high : row.alert_type === 'mcap_below' ? value >= 1.03 * row.target_high : value >= 1.03 * row.target_low && value <= 0.97 * row.target_high;
      if (rearm) changes.push({ id: row.id, status: 'armed' });
    } else {
      const fires = row.alert_type === 'mcap_above' ? value >= row.target_high : row.alert_type === 'mcap_below' ? value <= row.target_high : value <= row.target_low || value >= row.target_high;
      if (fires && todayCount < 5) claims.push({ id: row.id, tg_id: row.tg_id, alert_type: row.alert_type, symbol: row.symbol, value, fires_today: todayCount, fires_date: row.fires_date });
    }
  }
  if (changes.length) {
    const merged = new Map();
    for (const change of changes) merged.set(change.id, { ...(merged.get(change.id) || {}), ...change });
    const json = JSON.stringify([...merged.values()]);
    const upd = await env.DB.prepare(`UPDATE alerts SET status=COALESCE(json_extract((SELECT value FROM json_each(?) WHERE json_extract(value,'$.id')=alerts.id),'$.status'),status), miss_since=CASE WHEN json_type((SELECT value FROM json_each(?) WHERE json_extract(value,'$.id')=alerts.id),'$.miss_since')='null' THEN NULL ELSE COALESCE(json_extract((SELECT value FROM json_each(?) WHERE json_extract(value,'$.id')=alerts.id),'$.miss_since'),miss_since) END, pair_address=COALESCE(json_extract((SELECT value FROM json_each(?) WHERE json_extract(value,'$.id')=alerts.id),'$.pair_address'),pair_address),cadence=COALESCE(json_extract((SELECT value FROM json_each(?) WHERE json_extract(value,'$.id')=alerts.id),'$.cadence'),cadence) WHERE id IN (SELECT json_extract(value,'$.id') FROM json_each(?))`).bind(json, json, json, json, json, json).run();
    readsToday += Number(upd.meta?.rows_read || 0);
  }
  const tgBlock = Number(states.tg_block_until || 0);
  const noticeLimit = Math.min(10, missingNotices.length);
  const toClaim = tgBlock > now ? [] : claims.slice(0, 10 - noticeLimit);
  let sentTelegram = 0, retryBlock = 0, sendPaused = false;
  if (toClaim.length) {
    const ids = JSON.stringify(toClaim.map(x => x.id));
    const claimRes = await env.DB.prepare("UPDATE alerts SET status='sending',lease_until=?,send_attempts=send_attempts+1 WHERE id IN (SELECT value FROM json_each(?)) AND status='armed' RETURNING id").bind(now + 120, ids).all();
    const claimedIds = new Set((claimRes.results || []).map(x => Number(x.id)));
    const sendable = toClaim.filter(x => claimedIds.has(x.id));
    const sendResults = [];
    for (let i = 0; i < sendable.length; i += 5) {
      const group = await Promise.all(sendable.slice(i, i + 5).map(async item => ({ item, result: await telegramSend(env, item.tg_id, `🔔 ${item.symbol}: ${item.alert_type} threshold reached at ${item.value}`) })));
      sendResults.push(...group);
      if (group.some(x => x.result.http === 429)) break;
    }
    sentTelegram = sendResults.length;
    const delivery = [];
    for (const { item, result } of sendResults) {
      if (result.data?.ok === true && result.data.result?.message_id) delivery.push({ id: item.id, status: 'triggered_waiting_deadband', price: item.value, fire: 1, fires_today: item.fires_today, fires_date: item.fires_date });
      else if (result.http === 429) { delivery.push({ id: item.id, status: 'armed' }); retryBlock = now + Math.max(1, Number(result.data?.parameters?.retry_after) || 30); sendPaused = true; break; }
      else if (result.http === 403 || (result.http === 400 && JSON.stringify(result.data || {}).toLowerCase().includes('chat not found'))) delivery.push({ id: item.id, blocked: 1 });
      else delivery.push({ id: item.id, status: 'delivery_unknown' });
    }
    if (delivery.length) {
      const json = JSON.stringify(delivery);
      await env.DB.prepare(`UPDATE alerts SET status=COALESCE(json_extract((SELECT value FROM json_each(?) WHERE json_extract(value,'$.id')=alerts.id),'$.status'),status),last_triggered_price=COALESCE(json_extract((SELECT value FROM json_each(?) WHERE json_extract(value,'$.id')=alerts.id),'$.price'),last_triggered_price),fires_today=CASE WHEN json_extract((SELECT value FROM json_each(?) WHERE json_extract(value,'$.id')=alerts.id),'$.fire')=1 THEN CASE WHEN fires_date=? THEN fires_today+1 ELSE 1 END ELSE fires_today END,fires_date=CASE WHEN json_extract((SELECT value FROM json_each(?) WHERE json_extract(value,'$.id')=alerts.id),'$.fire')=1 THEN ? ELSE fires_date END WHERE id IN (SELECT json_extract(value,'$.id') FROM json_each(?))`).bind(json, json, json, date, json, date, json).run();
      const blocked = delivery.filter(x => x.blocked).map(x => toClaim.find(c => c.id === x.id)?.tg_id).filter(Boolean);
      if (blocked.length) {
        const ids = JSON.stringify([...new Set(blocked)]);
        await env.DB.batch([
          env.DB.prepare('UPDATE users SET is_blocked=1 WHERE tg_id IN (SELECT value FROM json_each(?))').bind(ids),
          env.DB.prepare("UPDATE alerts SET status='paused_blocked' WHERE tg_id IN (SELECT value FROM json_each(?)) AND status IN ('armed','sending','triggered_waiting_deadband','delivery_unknown')").bind(ids)
        ]);
      }
    }
    if (retryBlock) await writeState(env, { tg_block_until: retryBlock });
  }
  if (tgBlock <= now && !sendPaused) {
    const notices = missingNotices.slice(0, Math.max(0, 10 - sentTelegram));
    for (let i = 0; i < notices.length; i += 5) {
      const group = await Promise.all(notices.slice(i, i + 5).map(item => telegramSend(env, item.tg_id, `⚫ ${item.symbol}: pair #${item.id} has been missing for 24 hours and was marked pair_missing.`)));
      sentTelegram += group.length;
      if (group.some(result => result.http === 429)) break;
    }
  }
  const overflow = rowsToProcess.length < rows.length || rows.length === 80;
  const cursorRow = rowsToProcess.at(-1);
  const nextCursor = overflow && cursorRow ? [cursorRow.chain, cursorRow.pair_address, cursorRow.id] : ['', '', 0];
  await writeState(env, { [cursorKey]: JSON.stringify(nextCursor), [dateKey]: date, [readsKey]: readsToday });
}

async function telegramSend(env, chatId, text) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }), signal: controller.signal });
    if (!response.ok) { let data = {}; try { data = await response.json(); } catch { try { await response.body?.cancel(); } catch {} } return { http: response.status, data }; }
    try { return { http: response.status, data: await response.json() }; } catch { return { http: response.status, malformed: true }; }
  } catch { return { http: 0 }; } finally { clearTimeout(timer); }
}
