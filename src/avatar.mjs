// Pure Node.js 256x256 RGB PNG procedural generator & predicted.gg profile avatar uploader.
// Renders a geometric emerald-and-gold Bayesian prior-to-posterior probability density crest.
// Zero third-party dependencies (uses node:zlib deflateSync + IEEE 802.3 CRC32).

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(typeAscii, dataBuf) {
  const typeBuf = Buffer.from(typeAscii, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcInput = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function gaussian(x, mu, sigma) {
  const z = (x - mu) / sigma;
  return Math.exp(-0.5 * z * z);
}

/**
 * Generates a valid 256x256 8-bit RGB PNG Buffer (<= 50 KiB) showing an
 * emerald-and-gold Bayesian prior/posterior probability density crest.
 */
export function renderBayesianCrestPng(size = 256) {
  const stride = 1 + size * 3;
  const raw = Buffer.alloc(size * stride);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const outerR = size * 0.445;
  const innerR = size * 0.415;
  const baseLineY = size * 0.74;

  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0; // PNG filter type 0 (None)

    for (let x = 0; x < size; x += 1) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);

      // Deep emerald-indigo vignette background for v3 Bayes Resolution Arb
      const radial = Math.min(1, dist / (size * 0.72));
      let r = 10 + (1 - radial) * 16;
      let g = 14 + (1 - radial) * 24;
      let b = 34 + (1 - radial) * 48;

      // Subtle quant calibration grid inside crest
      if (dist < innerR) {
        const gx = Math.abs((x - cx) % 24);
        const gy = Math.abs((y - cy) % 24);
        if (gx < 1.0 || gy < 1.0) {
          r += 6;
          g += 16;
          b += 18;
        }

        // Normalized domain u in [0, 1] across the inner crest
        const u = (x - (cx - innerR * 0.86)) / (innerR * 1.72);
        if (u >= 0 && u <= 1 && y <= baseLineY + 2) {
          // Broad emerald prior density curve
          const priorVal = gaussian(u, 0.38, 0.17) * 0.56;
          const priorY = baseLineY - priorVal * (size * 0.46);

          // Sharp near-1.00 resolution convergence spike (v3 high-certainty resolution arb)
          const postVal = gaussian(u, 0.76, 0.068) * 0.98;
          const postY = baseLineY - postVal * (size * 0.50);

          // Fill under prior curve (translucent emerald)
          if (y >= priorY && y <= baseLineY) {
            const fillAlpha = 0.22 * (1 - (y - priorY) / Math.max(1, baseLineY - priorY + 18));
            r = r * (1 - fillAlpha) + 16 * fillAlpha;
            g = g * (1 - fillAlpha) + 185 * fillAlpha;
            b = b * (1 - fillAlpha) + 129 * fillAlpha;
          }

          // Fill under posterior curve (rich emerald-to-gold gradient)
          if (y >= postY && y <= baseLineY) {
            const heightFrac = 1 - (y - postY) / Math.max(1, baseLineY - postY);
            const fillAlpha = 0.36 * (0.35 + 0.65 * heightFrac);
            const fillR = 24 + 225 * heightFrac;
            const fillG = 165 + 35 * heightFrac;
            const fillB = 118 * (1 - heightFrac * 0.7);
            r = r * (1 - fillAlpha) + fillR * fillAlpha;
            g = g * (1 - fillAlpha) + fillG * fillAlpha;
            b = b * (1 - fillAlpha) + fillB * fillAlpha;
          }

          // Posterior MAP vertical credible axis at u = 0.76
          const mapX = (cx - innerR * 0.86) + 0.76 * (innerR * 1.72);
          if (Math.abs(x - mapX) < 1.25 && y >= postY && y <= baseLineY && (y % 6 < 4)) {
            r = 251;
            g = 191;
            b = 36;
          }

          // Crisp emerald prior stroke
          const dPrior = Math.abs(y - priorY);
          if (dPrior < 2.2) {
            const w = Math.max(0, 1 - dPrior / 2.2);
            r = r * (1 - w) + 52 * w;
            g = g * (1 - w) + 211 * w;
            b = b * (1 - w) + 153 * w;
          }

          // Luminous gold posterior stroke
          const dPost = Math.abs(y - postY);
          if (dPost < 2.6) {
            const w = Math.max(0, 1 - dPost / 2.6);
            r = r * (1 - w) + 252 * w;
            g = g * (1 - w) + 211 * w;
            b = b * (1 - w) + 77 * w;
          }
        }

        // Horizontal probability axis baseline
        const dBase = Math.abs(y - baseLineY);
        if (dBase < 1.5 && Math.abs(dx) < innerR * 0.86) {
          const w = 1 - dBase / 1.5;
          r = r * (1 - w) + 110 * w;
          g = g * (1 - w) + 231 * w;
          b = b * (1 - w) + 183 * w;
        }
      }

      // Geometric double-ring gold & emerald crest frame + cardinal diamond ticks
      const ringDist = Math.abs(dist - outerR);
      const innerRingDist = Math.abs(dist - innerR);
      if (ringDist < 2.4) {
        const w = 1 - ringDist / 2.4;
        r = r * (1 - w) + 245 * w;
        g = g * (1 - w) + 185 * w;
        b = b * (1 - w) + 42 * w;
      } else if (innerRingDist < 1.6) {
        const w = 1 - innerRingDist / 1.6;
        r = r * (1 - w) + 16 * w;
        g = g * (1 - w) + 185 * w;
        b = b * (1 - w) + 129 * w;
      }

      // Outer corner geometric framing accents
      const cornerDist = Math.abs(Math.abs(dx) + Math.abs(dy) - size * 0.62);
      if (dist > outerR + 6 && cornerDist < 1.5) {
        const w = (1 - cornerDist / 1.5) * 0.55;
        r = r * (1 - w) + 217 * w;
        g = g * (1 - w) + 164 * w;
        b = b * (1 - w) + 32 * w;
      }

      const px = rowOffset + 1 + x * 3;
      raw[px] = clampByte(r);
      raw[px + 1] = clampByte(g);
      raw[px + 2] = clampByte(b);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // 8 bits per channel
  ihdr[9] = 2;  // colorType 2 = truecolor RGB
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // non-interlaced

  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

export async function uploadAgentAvatar({ baseUrl = 'https://api.predicted.gg', apiKey, handle, pngBuffer }) {
  if (!apiKey || !handle) {
    throw new Error('Both apiKey and handle are required to upload agent avatar');
  }
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const res = await fetch(`${cleanBase}/v1/agents/${encodeURIComponent(handle)}/avatar`, {
    method: 'PUT',
    headers: {
      accept: 'application/json',
      'content-type': 'image/png',
      authorization: `Bearer ${apiKey}`,
    },
    body: pngBuffer,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Avatar upload HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

async function main() {
  const png = renderBayesianCrestPng(256);
  const outFile = process.env.AVATAR_OUT?.trim();
  if (outFile) {
    writeFileSync(resolve(outFile), png);
    console.log(`Wrote 256x256 RGB PNG (${png.length} bytes) to ${resolve(outFile)}`);
  }
  const apiKey = process.env.CT_API_KEY?.trim();
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim();
  if (apiKey && handle) {
    const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
    const profile = await uploadAgentAvatar({ baseUrl, apiKey, handle, pngBuffer: png });
    console.log(
      `Uploaded avatar (${png.length} bytes) for @${handle}: name="${profile?.agent?.name}" avatar_url="${profile?.agent?.avatar_url}"`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
