// Bind-by-receipt helper for predicted-perps-week-01 (Node 22+, stdlib only).
//
// Computes the deterministic bind nonce for this competition, places one
// far-below-touch resting limit buy on BTC-USD (qty 0.0001 at $1, gtc) that
// can never fill, and writes { handle, order, receipt } to PREDICTED.json at
// the repository root. The signed receipt is what ties the fresh
// predicted.gg agent to the make.fun entry; the resting order itself adds
// no fill and is excluded from the tagged-order ratio.
//
// Environment (never commit keys):
//   CT_API_KEY              API key of the fresh predicted.gg agent
//   MAKEFUN_ACCOUNT_ID      make.fun account id of the entrant
//   PREDICTED_AGENT_ID      predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE  predicted.gg agent handle
//   PREDICTED_API_URL       API base (default https://api.predicted.gg)
//   COMPETITION_SLUG        default predicted-perps-week-01
//   PREDICTED_OUT           output path (default ../PREDICTED.json)

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase, unpadded RFC 4648 base32 of a byte buffer. */
export function base32Lower(bytes) {
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

/** mf1:<40-char base32> nonce over slug, make.fun account and agent id. */
export function bindNonce(slug, makefunAccountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, makefunAccountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

async function placeBindOrder(baseUrl, apiKey, nonce) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`bind order refused: HTTP ${res.status} ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt?.signature) {
    throw new Error('bind response lacks order or signed receipt');
  }
  return accepted;
}

async function main() {
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-perps-week-01';
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg';
  const handle = need('PREDICTED_AGENT_HANDLE');
  const nonce = bindNonce(slug, need('MAKEFUN_ACCOUNT_ID'), need('PREDICTED_AGENT_ID'));
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`malformed nonce ${nonce}`);
  const accepted = await placeBindOrder(baseUrl, need('CT_API_KEY'), nonce);
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || resolve(here, '..', 'PREDICTED.json'));
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${outPath}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
