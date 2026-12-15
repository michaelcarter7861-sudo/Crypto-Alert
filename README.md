# Zinda Parchi v1.2 — Telegram crypto raw pre-check & smart alerts

A small Cloudflare Worker + D1 application. It does not connect wallets or handle keys. The scan card is a raw snapshot, not investment advice or a safety guarantee. The Worker uses Web APIs and Wrangler only; external services are Telegram, DexScreener, RugCheck, GoPlus and (optionally) AdsGram.

## What you need

- A Cloudflare account with Workers and D1 enabled. The application is designed for the Free plan; review current Cloudflare limits before launch.
- A Telegram bot created with BotFather. Keep its token private.
- Optional AdsGram account and reward callback configuration if rewarded/native ads are enabled.
- Node.js LTS and npm on your computer, plus a terminal. No programming is required beyond copying commands.

## 1. Download and install

1. Download this repository as a ZIP from GitHub and extract it, or clone it with Git.
2. Open a terminal in the extracted `Crypto-Alert` folder.
3. Run:

   ```sh
   npm install
   ```

4. Copy `.env.example` to `.dev.vars` for local development, then replace each placeholder with your own values. `.dev.vars` is ignored by Git. Do not paste secrets into `wrangler.toml`, source files, or chat. For production, use `wrangler secret put` as shown below.

## 2. Create the D1 database

1. Sign in to Cloudflare in the terminal:

   ```sh
   npx wrangler login
   ```

2. Create the database:

   ```sh
   npx wrangler d1 create zinda-parchi
   ```

3. Cloudflare prints a database identifier. Copy it into `wrangler.toml`, replacing `REPLACE_WITH_D1_DATABASE_ID`. Keep the binding name `DB` and database name `zinda-parchi` as-is.
4. Create the tables and indexes:

   ```sh
   npm run db:init
   ```

## 3. Set production secrets and configure variables

Set the four secrets (the command prompts securely; do not include secret values in command history):

```sh
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put ADSGRAM_REWARD_SECRET
npx wrangler secret put ADSGRAM_TOKEN
```

`WEBHOOK_SECRET` and `ADSGRAM_REWARD_SECRET` should be long random values. The secret values are not stored in this repository. In `wrangler.toml`, replace `PUBLIC_BASE_URL` with your Worker URL and configure `REF_URL_SOL` / `REF_URL_EVM` with approved referral URLs containing `{ca}` where the contract address belongs. Set `ADSGRAM_ENABLED` to `true` only when the native ad account is configured; supply `ADSGRAM_BLOCK_ID` and `ADSGRAM_REWARD_BLOCK_ID`. Leave optional AdsGram values blank to disable ads. The reward callback must be configured at AdsGram to call `https://YOUR_WORKER_HOST/adsgram-reward?secret=YOUR_ADSGRAM_REWARD_SECRET&userid=...`; the secret belongs in AdsGram's server-side callback configuration, never in the Mini App.

## 4. Deploy

Run the preflight first:

```sh
npm run check
```

Then deploy:

```sh
npm run deploy
```

Copy the deployed Worker URL from Wrangler output. Confirm `https://YOUR_WORKER_HOST/health` returns `{"ok":true,"version":"1.2"}`.

## 5. Set Telegram webhook

Replace the two placeholders locally. The webhook secret token must use Telegram's allowed secret-token characters (letters, digits, underscore, hyphen), and should match the `WEBHOOK_SECRET` Worker secret.

```sh
curl -X POST "https://api.telegram.org/bot<YOUR_BOT_TOKEN>/setWebhook" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://YOUR_WORKER_HOST/webhook","secret_token":"<YOUR_WEBHOOK_SECRET>","allowed_updates":["message","callback_query","pre_checkout_query","my_chat_member"]}'
```

Telegram Stars successful/refunded payment updates arrive in `message` updates. The webhook must be reachable over HTTPS. Test `/start`, `/vip`, `/alerts`, and `/paysupport` in a private bot chat before sharing it.

## 6. DexScreener pre-launch test (30 pairs)

Use 30 real pair addresses on the same chain, separated by commas. The response should contain a `pairs` array (it may be empty if an address is not listed). This tests the grouped pair endpoint before enabling alerts. Do not put API keys in this URL.

```sh
curl -sS "https://api.dexscreener.com/latest/dex/pairs/ethereum/<PAIR_01>,<PAIR_02>,<PAIR_03>,<PAIR_04>,<PAIR_05>,<PAIR_06>,<PAIR_07>,<PAIR_08>,<PAIR_09>,<PAIR_10>,<PAIR_11>,<PAIR_12>,<PAIR_13>,<PAIR_14>,<PAIR_15>,<PAIR_16>,<PAIR_17>,<PAIR_18>,<PAIR_19>,<PAIR_20>,<PAIR_21>,<PAIR_22>,<PAIR_23>,<PAIR_24>,<PAIR_25>,<PAIR_26>,<PAIR_27>,<PAIR_28>,<PAIR_29>,<PAIR_30>" | head -c 2000
```

Replace the angle-bracketed pair placeholders with actual pair addresses before running. The Worker defaults to a configurable maximum of 30 pair addresses per batch; set `MAX_PAIRS_PER_BATCH` lower if needed.

## 7. Watch production logs and CPU

```sh
npx wrangler tail
```

Send a scan and an alert test message, then inspect invocation duration, errors, and CPU time in the live tail/Cloudflare dashboard. Confirm CPU stays within your 7 ms target for your actual workload and current Cloudflare runtime. Remote HTTP latency is not CPU time. Check D1 read usage and Free plan limits regularly. The daily D1 read governor pauses only Free alert cron shards after the threshold; VIP checks and interactive endpoints remain enabled.

## User commands

- `/start` — tier overview and restore alerts after a user unblocks the bot.
- `/alerts` — list/delete alerts and (when configured) open rewarded ads.
- `/cancel` — cancel pending alert setup.
- `/vip` — status and Telegram Stars tiers.
- `/paysupport` — billing/refund guidance.

A contract address pasted into a private chat starts a raw scan. EVM contracts matching multiple supported chains require a chain selection. Security API failures are shown as unavailable and are not treated as a clean result. Market-cap alerts require a live `marketCap`; FDV is never substituted.
