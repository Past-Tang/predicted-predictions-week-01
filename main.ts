// Offline sandbox entrypoint for predicted-predictions-week-01 (Node 22 strip-types TypeScript).
// Loads, schema-validates, and emits deterministic PREDICTED.json bind receipt bytes to MAKEFUN_OUTPUT_DIR.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

interface BindOrderRecord {
  id: string;
  client_order_id: string;
  agent_id: string;
  symbol: string;
  asset_class: string;
  side: string;
  type: string;
  qty: string;
  limit_price: string;
  time_in_force: string;
  filled_qty?: string;
}

interface SignedVenueReceipt {
  version: number;
  key_id?: string;
  log_origin?: string;
  agent_id: string;
  order_id: string;
  client_order_id: string;
  seq?: number;
  event_seq?: number;
  body_hash: string;
  commitment: string;
  signature: string;
}

interface PredictedBindManifest {
  handle: string;
  order: BindOrderRecord;
  receipt: SignedVenueReceipt;
}

const MAX_BIND_FILE_BYTES = 16_384;
const EXPECTED_SLUG = 'predicted-predictions-week-01';
const EXPECTED_MAKEFUN_ACCOUNT_ID = '01a26057-3570-7341-bba7-db4fc684b2f8';
const EXPECTED_HANDLE = 'bayes-resolution-arb';
const BIND_NONCE_PATTERN = /^mf1:[a-z2-7]{40}$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const RFC4648_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function deriveExpectedBindNonce(agentId: string): string {
  const preimage = `makefun predicted bind v1\n${EXPECTED_SLUG}\n${EXPECTED_MAKEFUN_ACCOUNT_ID}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of digest) {
    acc = (acc << 8) | (byte & 0xff);
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += RFC4648_ALPHABET[(acc >>> bits) & 0x1f];
    }
  }
  if (bits > 0) {
    out += RFC4648_ALPHABET[(acc << (5 - bits)) & 0x1f];
  }
  return `mf1:${out.slice(0, 40)}`;
}

function verifyBindManifest(rawBytes: Buffer): PredictedBindManifest {
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_BIND_FILE_BYTES) {
    throw new Error(`PREDICTED.json byte length ${rawBytes.byteLength} violates (0, ${MAX_BIND_FILE_BYTES}] gate`);
  }

  const parsed = JSON.parse(rawBytes.toString('utf8')) as PredictedBindManifest;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('PREDICTED.json root must be a JSON object');
  }
  if (parsed.handle !== EXPECTED_HANDLE) {
    throw new Error(`Unexpected bound agent handle "${parsed.handle}" (expected "${EXPECTED_HANDLE}")`);
  }
  if (!parsed.order || !parsed.receipt) {
    throw new Error('PREDICTED.json must include both order and receipt objects');
  }
  if (!BIND_NONCE_PATTERN.test(parsed.order.client_order_id)) {
    throw new Error(`Invalid mf1 bind nonce format: "${parsed.order.client_order_id}"`);
  }
  if (parsed.receipt.client_order_id !== parsed.order.client_order_id) {
    throw new Error('Order and receipt client_order_id values do not match');
  }
  if (parsed.receipt.agent_id !== parsed.order.agent_id || parsed.receipt.order_id !== parsed.order.id) {
    throw new Error('Order and receipt agent_id or order_id cross-check failed');
  }
  const expectedNonce = deriveExpectedBindNonce(parsed.receipt.agent_id);
  if (parsed.order.client_order_id !== expectedNonce) {
    throw new Error(`Cryptographic bind nonce mismatch: got "${parsed.order.client_order_id}", expected "${expectedNonce}"`);
  }
  if (
    parsed.order.symbol !== 'BTC-USD' ||
    parsed.order.asset_class !== 'crypto' ||
    parsed.order.side !== 'buy' ||
    parsed.order.type !== 'limit' ||
    parsed.order.limit_price !== '1' ||
    parsed.order.time_in_force !== 'gtc' ||
    (parsed.order.filled_qty !== undefined && parsed.order.filled_qty !== '0')
  ) {
    throw new Error('Bind order must be an unfilled $1 resting GTC BTC-USD limit buy to preserve out_of_class_fills === 0');
  }
  if (parsed.receipt.version !== 1) {
    throw new Error(`Unsupported venue receipt schema version: ${parsed.receipt.version}`);
  }
  if (!HEX64_PATTERN.test(parsed.receipt.body_hash) || !HEX64_PATTERN.test(parsed.receipt.commitment)) {
    throw new Error('Receipt body_hash or commitment is not a valid 64-char lowercase SHA-256 hex digest');
  }
  if (!parsed.receipt.signature || parsed.receipt.signature.includes('PLACEHOLDER')) {
    throw new Error('Missing or placeholder venue receipt signature');
  }
  return parsed;
}

function emitVerifiedBindArtifact(): void {
  const sourceRoot = process.env.MAKEFUN_BOT_DIR?.trim() || '/bot';
  const targetRoot = process.env.MAKEFUN_OUTPUT_DIR?.trim() || '/output';
  const sourcePath = resolve(sourceRoot, 'PREDICTED.json');
  const targetDir = resolve(targetRoot);
  const targetPath = resolve(targetDir, 'PREDICTED.json');

  const sourceBytes = readFileSync(sourcePath);
  verifyBindManifest(sourceBytes);

  mkdirSync(targetDir, { recursive: true });
  writeFileSync(targetPath, sourceBytes);
}

try {
  emitVerifiedBindArtifact();
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`Sandbox bind verification failed: ${detail}`);
  process.exit(1);
}
