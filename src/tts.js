// Free Microsoft Edge neural TTS client — zero npm dependencies.
// Speaks over the same Read Aloud WebSocket Edge uses, so Hindi/Hinglish and
// Indian English voices sound natural on a phone call. No API key, no quota.
import tls from 'node:tls';
import crypto from 'node:crypto';

const EDGE_HOST = 'speech.platform.bing.com';
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_VERSION = '2-143.0.3650.96';
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const MAX_TEXT_CHARS = 2000;

export const EDGE_VOICES = [
  { id: 'hi-IN-SwaraNeural', name: 'Swara — Hindi Female (Natural)', lang: 'hi-IN', gender: 'Female', friendly: 'Hannah Female' },
  { id: 'hi-IN-MadhurNeural', name: 'Madhur — Hindi Male (Natural)', lang: 'hi-IN', gender: 'Male', friendly: 'Rohan Male (Hinglish)' },
  { id: 'en-IN-NeerjaNeural', name: 'Neerja — Indian English Female', lang: 'en-IN', gender: 'Female', friendly: 'Aria Female' },
  { id: 'en-IN-PrabhatNeural', name: 'Prabhat — Indian English Male', lang: 'en-IN', gender: 'Male', friendly: 'Kabir Male' },
  { id: 'en-US-AriaNeural', name: 'Aria — US English Female', lang: 'en-US', gender: 'Female', friendly: '' },
  { id: 'en-US-GuyNeural', name: 'Guy — US English Male', lang: 'en-US', gender: 'Male', friendly: '' },
];

const VOICE_ALIASES = {
  'hannah female': 'hi-IN-SwaraNeural',
  'aria female': 'en-IN-NeerjaNeural',
  'nisha female (hinglish)': 'hi-IN-SwaraNeural',
  'rohan male (hinglish)': 'hi-IN-MadhurNeural',
  'kabir male': 'en-IN-PrabhatNeural',
  'custom voice': 'hi-IN-SwaraNeural',
};

export function pickVoice(voice, language = '') {
  const raw = String(voice || '').trim();
  const alias = VOICE_ALIASES[raw.toLowerCase()];
  if (alias) return alias;
  if (/^[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural$/.test(raw)) return raw;
  if (/english/i.test(String(language || ''))) return 'en-IN-NeerjaNeural';
  return 'hi-IN-SwaraNeural';
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function cleanText(text) {
  return String(text || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

// Sec-MS-GEC v2 token required by Edge Read Aloud since 2025.
const EDGE_COPYRIGHT = 'Copyright (C) Microsoft Corporation. All rights reserved.';
const SWAP_FIRST_WORD = { swappedWord: 0xEF0569FB, swappedSum: 0x76F50F34, swappedProduct: 0xC3EFEA97 };
const SWAP_SECOND_WORD = { swappedWord: 0xC31713DB, swappedSum: 0x1881CE3C, swappedProduct: 0x35BD1EC9 };
const MIX_FIRST_WORD = [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83];
const MIX_SECOND_WORD = [0xA27416F5, 0xD38396FF, 0x7C932B89, 0xBFA49F69];

const swapHalves = (v) => ((v << 16) | (v >>> 16)) >>> 0;
function swapTerm(word, key, m) {
  const sum = (Math.imul(word, key) + Math.imul(swapHalves(word), m.swappedWord)) | 0;
  const product = Math.imul(swapHalves(sum), m.swappedSum) >>> 0;
  return (Math.imul(swapHalves(product), m.swappedProduct) + product) >>> 0;
}
function swapMultiply(value, multipliers) {
  let v = value;
  for (const m of multipliers) v = Math.imul(swapHalves(v), m) >>> 0;
  return v;
}
function cs64(message, digest) {
  const dv = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const firstKey = (dv.getUint32(0, true) | 1) >>> 0;
  const secondKey = (dv.getUint32(4, true) | 1) >>> 0;
  const padded = new Uint8Array(Math.ceil(message.length / 8) * 8);
  padded.set(message);
  const words = new DataView(padded.buffer);
  let swapSum = 0, lastSwap = 0, mix = 0, mixSum = 0;
  for (let offset = 0; offset < padded.length; offset += 8) {
    const firstWord = words.getUint32(offset, true);
    const secondWord = words.getUint32(offset + 4, true);
    const firstSwap = swapTerm(firstWord, firstKey, SWAP_FIRST_WORD);
    lastSwap = swapTerm(secondWord, secondKey, SWAP_SECOND_WORD);
    swapSum = (swapSum + firstSwap + lastSwap) >>> 0;
    mix = swapMultiply(Math.imul(mix + firstWord, firstKey), MIX_FIRST_WORD);
    mixSum = (mixSum + mix) >>> 0;
    mix = swapMultiply(Math.imul(mix + secondWord, secondKey), MIX_SECOND_WORD);
    mixSum = (mixSum + mix) >>> 0;
  }
  const checksum = new Uint8Array(8);
  const cv = new DataView(checksum.buffer);
  cv.setUint32(0, (lastSwap ^ mix) >>> 0, true);
  cv.setUint32(4, (swapSum ^ mixSum) >>> 0, true);
  return checksum;
}
const toUpperHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();

function secMsGecV2() {
  let ticks = BigInt(Math.floor(Date.now() / 1000) + 11644473600) * 10000000n;
  ticks -= ticks % 3000000000n;
  const input = ticks.toString() + TRUSTED_CLIENT_TOKEN;
  const message = new TextEncoder().encode(EDGE_COPYRIGHT + input);
  const digest = new Uint8Array(crypto.createHash('sha256').update(message).digest());
  return `${toUpperHex(cs64(message, digest))}-${toUpperHex(digest)}`;
}

function makeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  let lenHeader;
  if (data.length < 126) lenHeader = Buffer.from([data.length]);
  else if (data.length < 65536) {
    lenHeader = Buffer.alloc(3);
    lenHeader[0] = 126;
    lenHeader.writeUInt16BE(data.length, 1);
  } else {
    lenHeader = Buffer.alloc(9);
    lenHeader[0] = 127;
    lenHeader.writeBigUInt64BE(BigInt(data.length), 1);
  }
  const maskKey = crypto.randomBytes(4);
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ maskKey[i % 4];
  return Buffer.concat([Buffer.from([0x80 | opcode, lenHeader[0] | 0x80]), lenHeader.subarray(1), maskKey, masked]);
}

export function synthesizeEdgeTts({ text, voice = '', language = '', rate = 0, timeoutMs = 15000 }) {
  const speakText = cleanText(text);
  if (!speakText) return Promise.reject(new Error('text required'));
  const voiceName = pickVoice(voice, language);
  const langCode = /^([a-z]{2}-[A-Z]{2})-/.exec(voiceName)?.[1] || 'hi-IN';
  const ratePct = Math.max(-50, Math.min(100, Math.round(Number(rate) || 0)));
  const rateStr = `${ratePct >= 0 ? '+' : ''}${ratePct}%`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let upgraded = false;
    let buf = Buffer.alloc(0);
    const audioChunks = [];
    let socket;

    const finish = (err, audio) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.destroy(); } catch {}
      if (err) reject(err);
      else resolve(audio);
    };

    const timer = setTimeout(() => finish(new Error('Edge TTS timeout')), Math.max(3000, timeoutMs));

    const connectionId = crypto.randomUUID().replace(/-/g, '');
    const wsPath = `/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`
      + `&Sec-MS-GEC=${secMsGecV2()}&Sec-MS-GEC-Version=${EDGE_VERSION}&ConnectionId=${connectionId}`;
    const wsKey = crypto.randomBytes(16).toString('base64');

    socket = tls.connect({ host: EDGE_HOST, port: 443, servername: EDGE_HOST }, () => {
      socket.write(
        `GET ${wsPath} HTTP/1.1\r\n`
        + `Host: ${EDGE_HOST}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Key: ${wsKey}\r\n`
        + 'Sec-WebSocket-Version: 13\r\n'
        + 'Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold\r\n'
        + 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0\r\n'
        + '\r\n'
      );
    });

    const handleMessage = (opcode, payload) => {
      if (opcode === 0x1) {
        const s = payload.toString('utf8');
        if (s.includes('Path:turn.end')) {
          const audio = Buffer.concat(audioChunks);
          if (!audio.length) return finish(new Error('Edge TTS returned empty audio'));
          finish(null, audio);
        } else if (s.includes('Path:error')) {
          finish(new Error('Edge TTS protocol error: ' + s.slice(0, 200)));
        }
      } else if (opcode === 0x2) {
        if (payload.length < 2) return;
        const headerLen = payload.readUInt16BE(0);
        if (payload.length < 2 + headerLen) return;
        const headers = payload.subarray(2, 2 + headerLen).toString('utf8');
        if (headers.includes('Path:audio')) audioChunks.push(payload.subarray(2 + headerLen));
      }
    };

    const parseFrames = () => {
      while (buf.length >= 2 && !settled) {
        const b0 = buf[0], b1 = buf[1];
        const opcode = b0 & 0x0f;
        const masked = b1 & 0x80;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
          if (!Number.isSafeInteger(len) || len > 16 * 1024 * 1024) return finish(new Error('Edge TTS frame too large'));
        }
        let maskKey = null;
        if (masked) {
          if (buf.length < off + 4) return;
          maskKey = buf.subarray(off, off + 4);
          off += 4;
        }
        if (buf.length < off + len) return;
        let payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (masked) {
          const p = Buffer.alloc(len);
          for (let i = 0; i < len; i++) p[i] = payload[i] ^ maskKey[i % 4];
          payload = p;
        }
        if (opcode === 0x9) { socket.write(makeFrame(0xA, payload)); continue; }
        if (opcode === 0x8) { finish(new Error('Edge TTS closed connection')); return; }
        handleMessage(opcode, payload);
      }
    };

    socket.on('data', (chunk) => {
      if (settled) return;
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) {
          if (buf.length > 8192) finish(new Error('Edge TTS handshake too large'));
          return;
        }
        const head = buf.subarray(0, idx).toString('utf8');
        const statusLine = head.split('\r\n')[0] || '';
        if (!/ 101 /.test(statusLine)) return finish(new Error('Edge TTS handshake failed: ' + statusLine));
        buf = buf.subarray(idx + 4);
        upgraded = true;
        const timestamp = new Date().toUTCString();
        const config = {
          context: {
            synthesis: {
              audio: {
                metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
                outputFormat: OUTPUT_FORMAT,
              },
            },
          },
        };
        socket.write(makeFrame(0x1,
          `X-Timestamp:${timestamp}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${JSON.stringify(config)}`));
        const requestId = crypto.randomUUID().replace(/-/g, '');
        const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${langCode}'>`
          + `<voice name='${voiceName}'><prosody pitch='+0Hz' rate='${rateStr}' volume='+0%'>${xmlEscape(speakText)}</prosody></voice></speak>`;
        socket.write(makeFrame(0x1,
          `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${timestamp}\r\nPath:ssml\r\n\r\n${ssml}`));
      }
      parseFrames();
    });
    socket.on('error', (e) => finish(new Error('Edge TTS socket error: ' + e.message)));
    socket.on('close', () => { if (!settled) finish(new Error('Edge TTS connection closed')); });
  });
}
