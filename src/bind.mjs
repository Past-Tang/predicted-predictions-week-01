// Deterministic bind-by-receipt generator and verifier for predicted-predictions-week-01.
// Places a single 24/7 far-below-touch resting GTC limit buy on BTC-USD ($1 limit, qty 0.0001)
// so out_of_class_fills remains strictly 0 while cryptographically binding PREDICTED.json.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const RFC4648_LOWER_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const BIND_NONCE_RE = /^mf1:[a-z2-7]{40}$/;

export function encodeBase32LowerUnpadded(bytes) {
  let encoded = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | (byte & 0xff);
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      encoded += RFC4648_LOWER_ALPHABET[(acc >>> bits) & 0x1f];
    }
  }
  if (bits > 0) {
    encoded += RFC4648_LOWER_ALPHABET[(acc << (5 - bits)) & 0x1f];
  }
  return encoded;
}

export function computeBindNonce(competitionSlug, makefunAccountId, agentId) {
  if (!competitionSlug || !makefunAccountId || !agentId) {
    throw new Error('competitionSlug, makefunAccountId, and agentId are all required');
  }
  const preimage = `makefun predicted bind v1\n${competitionSlug}\n${makefunAccountId}\n${agentId}`;
  const hash = createHash('sha256').update(preimage, 'utf8').digest();
  const nonce = `mf1:${encodeBase32LowerUnpadded(hash).slice(0, 40)}`;
  if (!BIND_NONCE_RE.test(nonce)) {
    throw new Error(`Invalid bind nonce computed: ${nonce}`);
  }
  return nonce;
}

export function validateBindDocument(doc, expectedSlug, expectedMakefunAccountId) {
  if (!doc || typeof doc !== 'object') throw new Error('PREDICTED.json must be a JSON object');
  if (!doc.handle || typeof doc.handle !== 'string') throw new Error('PREDICTED.json missing handle');
  if (!doc.order || !doc.receipt) throw new Error('PREDICTED.json missing order or receipt');
  const nonce = doc.order.client_order_id;
  if (!BIND_NONCE_RE.test(nonce ?? '')) throw new Error(`Invalid bind nonce format: ${nonce}`);
  if (doc.receipt.client_order_id !== nonce) throw new Error('Order/receipt client_order_id mismatch');
  if (!doc.receipt.signature || doc.receipt.signature.includes('PLACEHOLDER')) {
    throw new Error('PREDICTED.json receipt signature is missing or placeholder');
  }
  if (expectedSlug && expectedMakefunAccountId) {
    const expectedNonce = computeBindNonce(expectedSlug, expectedMakefunAccountId, doc.receipt.agent_id);
    if (nonce !== expectedNonce) {
      throw new Error(`Bind nonce mismatch: got ${nonce}, expected ${expectedNonce}`);
    }
  }
  return true;
}

export async function placeRestingBindOrder({
  baseUrl = 'https://api.predicted.gg',
  apiKey,
  competitionSlug = 'predicted-predictions-week-01',
  makefunAccountId,
  agentId,
  handle,
  outPath,
}) {
  const nonce = computeBindNonce(competitionSlug, makefunAccountId, agentId);
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const orderBody = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  let accepted = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const res = await fetch(`${cleanBase}/v1/orders`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(orderBody),
    });
    const raw = await res.text();
    if (res.status === 503 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 400 * attempt));
      continue;
    }
    if (!res.ok) {
      throw new Error(`Bind POST /v1/orders HTTP ${res.status}: ${raw.slice(0, 350)}`);
    }
    accepted = JSON.parse(raw);
    break;
  }

  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('Unexpected OrderAccepted payload from predicted.gg');
  }

  const doc = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  validateBindDocument(doc, competitionSlug, makefunAccountId);

  if (outPath) {
    const absOut = resolve(outPath);
    writeFileSync(absOut, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  }
  return { nonce, doc };
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = process.env.CT_API_KEY?.trim();
  const makefunAccountId = process.env.MAKEFUN_ACCOUNT_ID?.trim();
  const agentId = process.env.PREDICTED_AGENT_ID?.trim();
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim();
  const competitionSlug = process.env.COMPETITION_SLUG?.trim() || 'predicted-predictions-week-01';
  const outPath = process.env.PREDICTED_OUT?.trim() || './PREDICTED.json';

  if (!apiKey || !makefunAccountId || !agentId || !handle) {
    throw new Error('CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, and PREDICTED_AGENT_HANDLE are required');
  }
  const { nonce, doc } = await placeRestingBindOrder({
    baseUrl,
    apiKey,
    competitionSlug,
    makefunAccountId,
    agentId,
    handle,
    outPath,
  });
  console.log(`Bound @${handle} (${doc.receipt.agent_id}) via ${nonce} -> order ${doc.receipt.order_id}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
