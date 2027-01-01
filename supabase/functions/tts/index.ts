// Supabase Edge Function: Groq Orpheus TTS proxy.
// POST /functions/v1/tts { text, voice, cheerful, speed }
// The Groq API key lives in function secrets and never touches the browser.
// Kids use anonymous Supabase auth; parents may use their signed-in session.

import { serve } from 'https://deno.land/std@0.208.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const GROQ_API_KEY = Deno.env.get('GROQ_API_KEY')!;
const GROQ_MODEL = 'canopylabs/orpheus-v1-english';
const GROQ_URL = 'https://api.groq.com/openai/v1/audio/speech';
const VOICES = new Set(['autumn', 'diana', 'hannah', 'austin', 'daniel', 'troy']);
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Expose-Headers': 'Retry-After, X-Beekeeper-TTS-Cache, X-Beekeeper-TTS-Version',
};

type NormalizedWav = {
  audio: ArrayBuffer;
  durationSec: number;
  declaredBytes: number;
  actualBytes: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
};

function fourCc(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function writeFourCc(view: DataView, offset: number, value: string): void {
  for (let i = 0; i < 4; i++) view.setUint8(offset + i, value.charCodeAt(i));
}

/**
 * Groq/Orpheus WAVs can carry streaming-style RIFF/data sizes that do not
 * match the bytes actually returned. Treating that mismatch as truncation
 * rejected every otherwise playable clip, burned the 10 RPM quota on
 * deterministic retries, and forced the unreliable iOS speech fallback.
 *
 * Parse the chunks, keep the PCM that is actually present, rebuild a
 * canonical header around it, and append 400 ms of silence. The exact
 * duration lets iOS finish the final phoneme instead of stopping at an
 * ambiguous stream boundary.
 */
function normalizeWav(input: ArrayBuffer): NormalizedWav | null {
  if (input.byteLength < 44) return null;
  const source = new DataView(input);
  if (fourCc(source, 0) !== 'RIFF' || fourCc(source, 8) !== 'WAVE') return null;

  let fmtOffset = -1;
  let fmtSize = 0;
  let dataOffset = -1;
  let dataDeclared = 0;
  let dataAvailable = 0;

  for (let offset = 12; offset + 8 <= input.byteLength;) {
    const id = fourCc(source, offset);
    const declared = source.getUint32(offset + 4, true);
    const available = input.byteLength - (offset + 8);
    const present = Math.min(declared, available);

    if (id === 'fmt ') {
      fmtOffset = offset + 8;
      fmtSize = present;
    } else if (id === 'data') {
      dataOffset = offset + 8;
      dataDeclared = declared;
      dataAvailable = available;
      // Audio data is the final meaningful chunk. If its declared size is a
      // placeholder, all remaining bytes are PCM; do not try to walk beyond.
      break;
    }

    if (declared > available) break;
    offset += 8 + declared + (declared % 2);
  }

  if (fmtOffset < 0 || fmtSize < 16 || dataOffset < 0) return null;

  const audioFormat = source.getUint16(fmtOffset, true);
  const channels = source.getUint16(fmtOffset + 2, true);
  const sampleRate = source.getUint32(fmtOffset + 4, true);
  const byteRate = source.getUint32(fmtOffset + 8, true);
  const blockAlign = source.getUint16(fmtOffset + 12, true);
  const bitsPerSample = source.getUint16(fmtOffset + 14, true);

  if (
    ![1, 3].includes(audioFormat) ||
    channels < 1 || channels > 8 ||
    sampleRate < 8000 || sampleRate > 192000 ||
    byteRate < 1 || blockAlign < 1 || bitsPerSample < 8
  ) return null;

  // If the declared data size is plausible and smaller than the remaining
  // bytes, honor it. A huge streaming placeholder means use what arrived.
  const rawPcmBytes = dataDeclared > 0 && dataDeclared <= dataAvailable
    ? dataDeclared
    : dataAvailable;
  const pcmBytes = rawPcmBytes - (rawPcmBytes % blockAlign);
  if (pcmBytes < byteRate * 0.25) return null;

  const silenceBytes = Math.ceil((sampleRate * 0.4)) * blockAlign;
  const outputDataBytes = pcmBytes + silenceBytes;
  const output = new ArrayBuffer(44 + outputDataBytes);
  const target = new DataView(output);
  const targetBytes = new Uint8Array(output);

  writeFourCc(target, 0, 'RIFF');
  target.setUint32(4, 36 + outputDataBytes, true);
  writeFourCc(target, 8, 'WAVE');
  writeFourCc(target, 12, 'fmt ');
  target.setUint32(16, 16, true);
  target.setUint16(20, audioFormat, true);
  target.setUint16(22, channels, true);
  target.setUint32(24, sampleRate, true);
  target.setUint32(28, byteRate, true);
  target.setUint16(32, blockAlign, true);
  target.setUint16(34, bitsPerSample, true);
  writeFourCc(target, 36, 'data');
  target.setUint32(40, outputDataBytes, true);
  targetBytes.set(new Uint8Array(input, dataOffset, pcmBytes), 44);

  // Unsigned 8-bit PCM silence is 128; signed/float silence is zero, which
  // is already the ArrayBuffer default.
  if (audioFormat === 1 && bitsPerSample === 8) {
    targetBytes.fill(128, 44 + pcmBytes);
  }

  return {
    audio: output,
    durationSec: pcmBytes / byteRate,
    declaredBytes: source.getUint32(4, true) + 8,
    actualBytes: input.byteLength,
    sampleRate,
    channels,
    bitsPerSample,
  };
}

function minDurationSec(text: string): number {
  // Single-letter feedback segments legitimately render in under a second.
  // A 1.2s floor retried most of them and burned scarce free-tier quota.
  return Math.max(text.length <= 3 ? 0.35 : 0.8, text.length * 0.04);
}

// In-memory per-user rate limiter. Keep it below Groq's account-wide
// 10 requests/minute so one device cannot consume the whole quota.
const hits = new Map<string, number[]>();
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function retryAfterSec(detail: string): number {
  const match = detail.match(/try again in (?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i);
  if (!match) return 60;
  const seconds = Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0);
  return Math.min(7200, Math.max(60, Math.ceil(seconds || 60)));
}

function rateLimited(userId: string): boolean {
  const now = Date.now();
  const fresh = (hits.get(userId) ?? []).filter((t) => now - t < 60_000);
  hits.set(userId, fresh);
  if (fresh.length >= 8) return true;
  fresh.push(now);
  return false;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') {
    return new Response('method not allowed', { status: 405, headers: CORS });
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: req.headers.get('Authorization')! } } },
  );
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return new Response('unauthorized', { status: 401, headers: CORS });

  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
  } catch {
    return new Response('invalid json', { status: 400, headers: CORS });
  }
  const { text, voice, cheerful, speed } = payload;
  if (typeof text !== 'string' || text.length === 0 || text.length > 180) {
    return new Response('text must be 1-180 chars', { status: 400, headers: CORS });
  }
  if (typeof voice !== 'string' || !VOICES.has(voice)) {
    return new Response('unknown voice', { status: 400, headers: CORS });
  }
  const ttsSpeed = typeof speed === 'number' && speed >= 0.25 && speed <= 4 ? speed : 1;
  const input = cheerful ? `*cheerful* ${text}` : text;

  // Shared family cache. Groq's free Orpheus allowance is only 3,600
  // tokens/day for the whole organization, so a repeated preview, hint, or
  // correction must never consume quota again on any device.
  const cacheKey = `${await sha256Hex(
    `${voice}|${ttsSpeed.toFixed(2)}|${cheerful ? 'c' : 'n'}|${text}`,
  )}.wav`;
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const admin = serviceRoleKey
    ? createClient(Deno.env.get('SUPABASE_URL')!, serviceRoleKey)
    : null;
  if (admin) {
    const { data: cached } = await admin.storage.from('tts-cache').download(cacheKey);
    if (cached) {
      return new Response(await cached.arrayBuffer(), {
        headers: {
          ...CORS,
          'Content-Type': 'audio/wav',
          'Cache-Control': 'no-store',
          'X-Beekeeper-TTS-Version': 'wav-normalized-v2',
          'X-Beekeeper-TTS-Cache': 'hit',
        },
      });
    }
  }

  if (rateLimited(user.id)) {
    return new Response('rate limited', {
      status: 429,
      headers: { ...CORS, 'Retry-After': '60' },
    });
  }

  const fetchGroq = async (): Promise<
    | { ok: true; wav: NormalizedWav }
    | { ok: false; status: number; detail: string }
  > => {
    const response = await fetch(GROQ_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        'Content-Type': 'application/json',
      },
      // WAV is the reliable Orpheus format; MP3 requests failed in Oct 2026.
      body: JSON.stringify({
        model: GROQ_MODEL,
        input,
        voice,
        response_format: 'wav',
        speed: ttsSpeed,
      }),
    });
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        detail: (await response.text()).slice(0, 300),
      };
    }
    const wav = normalizeWav(await response.arrayBuffer());
    if (!wav) return { ok: false, status: 502, detail: 'unparseable wav' };
    return { ok: true, wav };
  };

  let result = await fetchGroq();
  if (!result.ok) {
    console.error('groq tts failed', result.status, result.detail);
    return new Response('tts provider error', {
      status: result.status === 429 ? 429 : 502,
      headers: {
        ...CORS,
        ...(result.status === 429
          ? { 'Retry-After': String(retryAfterSec(result.detail)) }
          : {}),
      },
    });
  }

  // Retry only a genuinely implausible render, not a header-size mismatch.
  if (result.wav.durationSec < minDurationSec(text)) {
    console.error('groq wav too short', {
      durationSec: result.wav.durationSec,
      minDurationSec: minDurationSec(text),
      textLength: text.length,
    });
    const retry = await fetchGroq();
    if (retry.ok && retry.wav.durationSec > result.wav.durationSec) result = retry;
  }

  console.log('groq wav normalized', {
    actualBytes: result.wav.actualBytes,
    declaredBytes: result.wav.declaredBytes,
    durationSec: Number(result.wav.durationSec.toFixed(2)),
    sampleRate: result.wav.sampleRate,
    channels: result.wav.channels,
    bitsPerSample: result.wav.bitsPerSample,
    textLength: text.length,
  });

  if (admin) {
    await admin.storage.createBucket('tts-cache', { public: false }).catch(() => null);
    const { error: cacheError } = await admin.storage
      .from('tts-cache')
      .upload(cacheKey, result.wav.audio, {
        contentType: 'audio/wav',
        upsert: true,
      });
    if (cacheError) console.error('tts cache upload failed', cacheError.message);
  }

  return new Response(result.wav.audio, {
    headers: {
      ...CORS,
      'Content-Type': 'audio/wav',
      'Cache-Control': 'no-store',
      'X-Beekeeper-TTS-Version': 'wav-normalized-v2',
      'X-Beekeeper-TTS-Cache': 'miss',
    },
  });
});
