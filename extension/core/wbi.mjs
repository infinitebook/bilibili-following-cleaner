const WBI_MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13
];

const MD5_SHIFTS = [
  [7, 12, 17, 22],
  [5, 9, 14, 20],
  [4, 11, 16, 23],
  [6, 10, 15, 21]
];

const MD5_K = Array.from({ length: 64 }, (_, i) =>
  Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32)
);

/**
 * Pure JavaScript MD5 implementation (Web Crypto SubtleCrypto does not support MD5).
 */
export function md5(text) {
  const input = new TextEncoder().encode(String(text));
  const paddedLength = Math.ceil((input.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setBigUint64(paddedLength - 8, BigInt(input.length) * 8n, true);

  const state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];

  for (let offset = 0; offset < paddedLength; offset += 64) {
    let [a, b, c, d] = state;
    for (let i = 0; i < 64; i++) {
      const round = i >> 4;
      let f;
      let g;
      if (round === 0) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (round === 1) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (round === 2) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }

      const word = view.getUint32(offset + g * 4, true);
      const sum = (a + f + MD5_K[i] + word) | 0;
      const shift = MD5_SHIFTS[round][i % 4];
      const rotated = (sum << shift) | (sum >>> (32 - shift));
      a = d;
      d = c;
      c = b;
      b = (b + rotated) | 0;
    }

    state[0] = (state[0] + a) | 0;
    state[1] = (state[1] + b) | 0;
    state[2] = (state[2] + c) | 0;
    state[3] = (state[3] + d) | 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) {
    outView.setUint32(i * 4, state[i], true);
  }
  return Array.from(out, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function extractWbiMixinKey(wbiImg) {
  const imgKey = /\/([a-f0-9]{32})\.png(?:\?|$)/i.exec(wbiImg?.img_url ?? "")?.[1];
  const subKey = /\/([a-f0-9]{32})\.png(?:\?|$)/i.exec(wbiImg?.sub_url ?? "")?.[1];
  if (!imgKey || !subKey) return null;
  const raw = imgKey + subKey;
  return WBI_MIXIN_KEY_ENC_TAB.map(idx => raw[idx]).join("");
}

export function isWbiKeyStale(fetchedAt, now = Date.now()) {
  if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) return true;
  if (now - fetchedAt > 6 * 3600_000) return true;
  // Bilibili rotates WBI keys daily around midnight UTC+8.
  const toCstDay = ts => Math.floor((ts + 8 * 3600_000) / 86_400_000);
  return toCstDay(fetchedAt) !== toCstDay(now);
}

export function signWbiQuery(params, wbiImg, epochSeconds = Math.floor(Date.now() / 1000)) {
  const mixinKey = typeof wbiImg === "string" ? wbiImg : extractWbiMixinKey(wbiImg);
  if (!mixinKey) return { ...params };

  const signed = { ...params, wts: Math.round(epochSeconds) };
  const query = Object.keys(signed)
    .sort()
    .map(key => {
      const cleaned = String(signed[key] ?? "").replace(/[!'()*]/g, "");
      return `${encodeURIComponent(key)}=${encodeURIComponent(cleaned)}`;
    })
    .join("&");

  signed.w_rid = md5(query + mixinKey);
  return signed;
}
