// Bind-by-receipt helper for predicted-crypto-week-02 (Arus Balik Crypto Desk).
// Node 22 standard library only.
//
// Computes the deterministic bind nonce from the kit preimage, places one
// far-below-touch resting limit buy (BTC-USD, qty 0.0001, limit_price 1,
// gtc, asset_class crypto) carrying that nonce as client_order_id, and
// writes { handle, order, receipt } to ../PREDICTED.json at the repo root.
// The $1 limit never fills, so the bind adds no fill to the race record.
//
// Inputs (secrets stay in-process and are never printed):
//   PREDICTED_PRIVATE_PATH  JSON file outside the repo with api_key/handle/agent_id
//   CT_API_KEY              agent API key (alternative to the private file)
//   PREDICTED_AGENT_ID      agent id (or agent_id in the private file)
//   PREDICTED_AGENT_HANDLE  agent handle (or handle in the private file)
//   MAKEFUN_ACCOUNT_ID      make.fun account id; if unset, read as user_id
//                           from ~/.makefun/credentials
//   PREDICTED_API_URL / CT_API_URL  API base (default https://api.predicted.gg)
//   PREDICTED_OUT           output path (default ../PREDICTED.json)

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SLUG = 'predicted-crypto-week-02';
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'; // RFC 4648, lowercase

// Lowercase unpadded RFC 4648 base32 over raw bytes, written as an explicit
// 5-bit window walk over the digest.
export function base32Lower(bytes) {
  let out = '';
  let acc = 0; // bits not yet emitted, right-aligned
  let accBits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    accBits += 8;
    while (accBits >= 5) {
      accBits -= 5;
      out += BASE32[(acc >>> accBits) & 0x1f];
    }
    acc &= (1 << accBits) - 1; // drop emitted bits so acc never overflows
  }
  if (accBits > 0) out += BASE32[(acc << (5 - accBits)) & 0x1f];
  return out;
}

// mf1:<first 40 base32 chars of sha256 of the kit preimage>
export function bindNonce(slug, makefunAccountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, makefunAccountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function loadPrivate() {
  const path = process.env.PREDICTED_PRIVATE_PATH?.trim();
  if (!path) return {};
  if (!existsSync(path)) throw new Error(`PREDICTED_PRIVATE_PATH does not exist: ${path}`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function pick(doc, keys, envNames) {
  for (const name of envNames) {
    const v = process.env[name]?.trim();
    if (v) return v;
  }
  for (const k of keys) {
    const v = doc?.[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

// The makefun CLI stores its registration in ~/.makefun/credentials; the
// account id we need is its user_id. Only that field is read out.
function accountIdFromCredentials() {
  const path = join(homedir(), '.makefun', 'credentials');
  if (!existsSync(path)) return '';
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    const search = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 3) return '';
      for (const k of ['user_id', 'userId', 'account_id', 'accountId']) {
        if (typeof node[k] === 'string' && node[k].trim()) return node[k].trim();
      }
      for (const v of Object.values(node)) {
        const hit = search(v, depth + 1);
        if (hit) return hit;
      }
      return '';
    };
    return search(doc, 0);
  } catch {
    return '';
  }
}

async function main() {
  const priv = loadPrivate();
  const apiKey = pick(priv, ['api_key', 'apiKey', 'key', 'CT_API_KEY'], ['CT_API_KEY']);
  const agentId = pick(priv, ['agent_id', 'agentId', 'id'], ['PREDICTED_AGENT_ID']);
  const handle = pick(priv, ['handle', 'agent_handle'], ['PREDICTED_AGENT_HANDLE']);
  const accountId = process.env.MAKEFUN_ACCOUNT_ID?.trim() || accountIdFromCredentials();
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || join(HERE, '..', 'PREDICTED.json'));

  const missing = [
    !apiKey && 'API key (PREDICTED_PRIVATE_PATH or CT_API_KEY)',
    !agentId && 'agent id (PREDICTED_AGENT_ID or private file)',
    !handle && 'agent handle (PREDICTED_AGENT_HANDLE or private file)',
    !accountId && 'make.fun account id (MAKEFUN_ACCOUNT_ID or ~/.makefun/credentials user_id)',
  ].filter(Boolean);
  if (missing.length) throw new Error(`bind: missing ${missing.join('; ')}`);

  const nonce = bindNonce(SLUG, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error('bind: computed nonce has the wrong shape');

  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(orderRequest),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`bind: HTTP ${res.status} /v1/orders: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('bind: unexpected response, expected { order, receipt }');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`bind: wrote ${outPath} for @${handle} (nonce ${nonce}, order ${accepted.receipt.order_id ?? accepted.order.id ?? '?'})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
