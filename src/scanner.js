import { escapeHtml, safeFetch, CHAIN_CODES } from './utils.js';

const EVM = ['ethereum', 'base', 'bsc'];
const CHAIN_NUM = { ethereum: 1, bsc: 56, base: 8453 };
const dexChain = chain => chain === 'solana' ? 'solana' : chain;

export function normalizeCa(chain, ca) {
  if (chain === 'solana') return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(ca) ? ca : null;
  if (EVM.includes(chain) && /^0x[a-fA-F0-9]{40}$/.test(ca)) return ca.toLowerCase();
  return null;
}

function pairMatches(pair, chain, ca) {
  if (!pair || !pair.baseToken?.address || !pair.pairAddress) return false;
  const address = String(pair.baseToken.address);
  const matches = chain === 'solana' ? address === ca : address.toLowerCase() === ca.toLowerCase();
  return matches && Number.isFinite(Number(pair.liquidity?.usd)) && Number(pair.liquidity.usd) > 0;
}

export function selectBestPair(pairs, chain, ca) {
  return (Array.isArray(pairs) ? pairs : []).filter(p => pairMatches(p, chain, ca)).sort((a, b) => {
    const liquidity = Number(b.liquidity.usd) - Number(a.liquidity.usd);
    return liquidity || String(a.pairAddress).localeCompare(String(b.pairAddress));
  })[0] || null;
}

async function loadDexTokens(chain, ca) {
  const result = await safeFetch(`https://api.dexscreener.com/tokens/v1/${dexChain(chain)}/${encodeURIComponent(ca)}`, { headers: { accept: 'application/json' } });
  if (!result.ok) return [];
  try { return JSON.parse(result.text); } catch { return []; }
}

export async function resolveToken(ca, preferredChain = null) {
  const normalized = preferredChain ? normalizeCa(preferredChain, ca) : ca;
  if (!normalized) return { error: 'Invalid contract address', matches: [] };
  if (preferredChain) {
    const pairs = await loadDexTokens(preferredChain, normalized);
    return { matches: [{ chain: preferredChain, pair: selectBestPair(pairs, preferredChain, normalized) }].filter(x => x.pair) };
  }
  if (/^0x/i.test(normalized)) {
    const results = await Promise.all(EVM.map(async chain => ({ chain, pairs: await loadDexTokens(chain, normalized) })));
    return { matches: results.map(({ chain, pairs }) => ({ chain, pair: selectBestPair(pairs, chain, normalized) })).filter(x => x.pair) };
  }
  const pairs = await loadDexTokens('solana', normalized);
  return { matches: [{ chain: 'solana', pair: selectBestPair(pairs, 'solana', normalized) }].filter(x => x.pair) };
}

function asFlag(value) {
  if (value === true || value === '1' || value === 1 || value === 'true') return 'Yes';
  if (value === false || value === '0' || value === 0 || value === 'false') return 'No';
  return 'Unavailable';
}

function summarizeSecurity(chain, data) {
  if (chain === 'solana') {
    const risks = Array.isArray(data?.risks) ? data.risks.slice(0, 5).map(r => String(r.name || r.level || 'Flag')).join(', ') : '';
    return { status: 'available', flags: `Mintable: ${asFlag(data?.mintAuthority)} / Freezable: ${asFlag(data?.freezeAuthority)}${risks ? `; ${risks}` : ''}` };
  }
  const s = data || {};
  const holders = Array.isArray(s.holders) ? s.holders.slice(0, 10).reduce((sum, h) => sum + (Number(h.percent) || 0), 0) : NaN;
  return {
    status: 'available',
    flags: `Honeypot: ${asFlag(s.is_honeypot)} / Buy tax: ${s.buy_tax ?? 'Unavailable'} / Sell tax: ${s.sell_tax ?? 'Unavailable'} / Owner: ${asFlag(s.can_take_back_ownership)} / Top holders: ${Number.isFinite(holders) ? `${holders.toFixed(1)}%` : 'Unavailable'}`
  };
}

export async function getSecurity(env, chain, ca, now = Math.floor(Date.now() / 1000)) {
  const key = `${chain}:${ca}`;
  try {
    const cached = await env.DB.prepare('SELECT security_json, fetched_at FROM token_cache WHERE chain_ca = ?').bind(key).first();
    if (cached && now - cached.fetched_at < 300) return JSON.parse(cached.security_json);
  } catch {}
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    let url;
    if (chain === 'solana') url = `https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(ca)}/report/summary`;
    else url = `https://api.gopluslabs.io/api/v1/token_security/${CHAIN_NUM[chain]}?contract_addresses=${encodeURIComponent(ca)}`;
    const result = await safeFetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!result.ok || result.status === 429) return { status: 'unavailable', flags: 'Security check unavailable right now' };
    let raw;
    try { raw = JSON.parse(result.text); } catch { return { status: 'unavailable', flags: 'Security check unavailable right now' }; }
    const tokenData = chain === 'solana' ? raw : (raw?.result?.[ca.toLowerCase()] || raw?.result?.[ca]);
    if (!tokenData || typeof tokenData !== 'object' || (chain !== 'solana' && raw?.code !== 1 && raw?.code !== '1')) return { status: 'unavailable', flags: 'Security check unavailable right now' };
    if (chain === 'solana' && !('mintAuthority' in tokenData || 'freezeAuthority' in tokenData || Array.isArray(tokenData.risks))) return { status: 'unavailable', flags: 'Security check unavailable right now' };
    const extracted = summarizeSecurity(chain, tokenData);
    if (!extracted || extracted.status !== 'available') return { status: 'unavailable', flags: 'Security check unavailable right now' };
    extracted.flags = String(extracted.flags).slice(0, 250);
    await env.DB.prepare('INSERT OR REPLACE INTO token_cache (chain_ca, security_json, fetched_at) VALUES (?, ?, ?)').bind(key, JSON.stringify(extracted), now).run();
    return extracted;
  } catch {
    return { status: 'unavailable', flags: 'Security check unavailable right now' };
  } finally { clearTimeout(timer); }
}

const fmt = (n, digits = 6) => Number.isFinite(Number(n)) ? Number(n).toLocaleString('en-US', { maximumFractionDigits: digits }) : 'Unavailable';
function ageText(createdAt) {
  if (!Number.isFinite(Number(createdAt))) return 'Unavailable';
  const mins = Math.max(0, Math.floor((Date.now() - Number(createdAt)) / 60000));
  return mins < 60 ? `${mins}m` : mins < 1440 ? `${Math.floor(mins / 60)}h` : `${Math.floor(mins / 1440)}d`;
}

export function riskCard(pair, chain, ca, security, env) {
  const name = escapeHtml(pair.baseToken?.name || 'Unknown');
  const symbol = escapeHtml(pair.baseToken?.symbol || 'Unknown');
  const buys = Number(pair.txns?.h24?.buys), sells = Number(pair.txns?.h24?.sells);
  const volume = fmt(pair.volume?.h24, 0);
  const ratio = Number.isFinite(buys) && Number.isFinite(sells) ? `${buys}/${sells}` : 'Unavailable';
  const price = fmt(pair.priceUsd, 10), mc = fmt(pair.marketCap, 0), liquidity = fmt(pair.liquidity?.usd, 0);
  const flags = security?.status === 'available' ? escapeHtml(security.flags) : 'Security check unavailable right now';
  const text = `<b>${name} (${symbol}) · ${escapeHtml(chain)} · Pair age ${ageText(pair.pairCreatedAt)}</b>\nPrice: $${price} · Market cap: $${mc} · Liquidity: $${liquidity}\n24h volume: $${volume} · Buys/Sells: ${ratio}\nRaw security flags: ${flags}\nRaw on-chain snapshot only — not rug-proof.`;
  const chainCode = CHAIN_CODES[chain];
  const quickTrade = (chain === 'solana' ? env.REF_URL_SOL : env.REF_URL_EVM) || '';
  const url = quickTrade ? quickTrade.replaceAll('{ca}', encodeURIComponent(ca)) : 'https://dexscreener.com';
  return {
    text,
    reply_markup: { inline_keyboard: [[
      { text: 'Set MCap Alert', callback_data: `ma:${chainCode}:${ca}` },
      { text: 'Set Price Range Alert', callback_data: `pr:${chainCode}:${ca}` },
      { text: 'Quick Trade', url }
    ]] }
  };
}

export function chooserMarkup(matches, ca) {
  return { inline_keyboard: matches.map(({ chain }) => [{ text: chain, callback_data: `sc:${CHAIN_CODES[chain]}:${ca}` }]) };
}

export async function fetchPairSnapshot(chain, pairAddress) {
  const result = await safeFetch(`https://api.dexscreener.com/latest/dex/pairs/${chain}/${encodeURIComponent(pairAddress)}`, { headers: { accept: 'application/json' } });
  if (!result.ok) return null;
  try {
    const data = JSON.parse(result.text);
    return Array.isArray(data.pairs) ? data.pairs.find(p => String(p.pairAddress).toLowerCase() === pairAddress.toLowerCase()) || data.pairs[0] || null : null;
  } catch { return null; }
}
