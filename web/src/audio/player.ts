/** Audio playback: Scripps word MP3s first, Groq Orpheus narration for
 *  everything else, Web Speech API as the offline fallback.
 *
 *  In the web app Groq is reached through our own edge function
 *  (POST /api/tts { text, voice, cheerful }) so the API key never touches
 *  the browser. Until the backend exists, speakText falls back to speechSynthesis.
 */

import { supabase, SUPABASE_ANON_KEY, SUPABASE_URL } from '../lib/supabase';

export type GroqVoiceId = 'autumn' | 'diana' | 'hannah' | 'austin' | 'daniel' | 'troy';

export const GROQ_VOICES: { id: GroqVoiceId; label: string }[] = [
  { id: 'autumn', label: 'Autumn' },
  { id: 'diana', label: 'Diana' },
  { id: 'hannah', label: 'Hannah' },
  { id: 'austin', label: 'Austin' },
  { id: 'daniel', label: 'Daniel' },
  { id: 'troy', label: 'Troy' },
];

const TTS_URL = SUPABASE_URL ? `${SUPABASE_URL}/functions/v1/tts` : null;
const VOICE_KEY = 'beekeeper.voice';
const SYSTEM_VOICE_KEY = 'beekeeper.systemVoiceURI';
const EXPLANATION_SPEED_KEY = 'beekeeper.explanationSpeed';
export const DEFAULT_EXPLANATION_SPEED = 0.82;
export const MIN_EXPLANATION_SPEED = 0.6;
export const MAX_EXPLANATION_SPEED = 1.2;
const ttsCache = new Map<string, string>(); // cacheKey -> object URL
/** Set when the server reports 503 (no GROQ_API_KEY yet): skip Groq and
 *  go straight to system speech for the rest of this page load. */
let groqKnownMissing = false;
const GROQ_COOLDOWN_KEY = 'beekeeper.groqCooldownUntil';
const TTS_CACHE_INDEX_KEY = 'beekeeper.ttsCacheIndex';
let groqCooldownUntil = Number(localStorage.getItem(GROQ_COOLDOWN_KEY) ?? 0) || 0;

function cacheKey(
  text: string,
  voice: GroqVoiceId,
  cheerful: boolean,
  speed: number,
): string {
  return `wav-v3|${voice}|${speed.toFixed(2)}|${cheerful ? 'c' : 'n'}|${text}`;
}

function clampExplanationSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return DEFAULT_EXPLANATION_SPEED;
  return Math.min(
    MAX_EXPLANATION_SPEED,
    Math.max(MIN_EXPLANATION_SPEED, Math.round(speed * 100) / 100),
  );
}

export function getExplanationSpeed(): number {
  const raw = Number(localStorage.getItem(EXPLANATION_SPEED_KEY));
  return raw > 0 ? clampExplanationSpeed(raw) : DEFAULT_EXPLANATION_SPEED;
}

export function setExplanationSpeed(speed: number): number {
  const clamped = clampExplanationSpeed(speed);
  localStorage.setItem(EXPLANATION_SPEED_KEY, clamped.toFixed(2));
  return clamped;
}

export function getVoice(): GroqVoiceId {
  const v = localStorage.getItem(VOICE_KEY);
  return GROQ_VOICES.some((g) => g.id === v) ? (v as GroqVoiceId) : 'autumn';
}

export function setVoice(v: GroqVoiceId): void {
  localStorage.setItem(VOICE_KEY, v);
}

/** Preview a Groq voice (Parents voice picker): selects it and speaks a
 *  sample hint so you can judge clarity. Tapping a voice IS selecting it. */
export function previewVoice(v: GroqVoiceId): void {
  setVoice(v);
  void speakSegments([
    'Correct spelling:',
    ...'PHOTOSYNTHESIS'.split('').map((letter) => `${letter}.`),
  ]);
}

export function previewExplanationSpeed(): void {
  void speakSegments([
    'Good try.',
    'Correct spelling:',
    ...'PHOTOSYNTHESIS'.split('').map((letter) => `${letter}.`),
  ]);
}

/** Default explanation speed. Feedback and summaries default slower than
 *  natural speech because spelled letters were unintelligible at 1.10x.
 *  Parents can adjust this in 0.01 increments. Word pronunciations are
 *  separate and stay at their recorded speed. */
export const NARRATION_RATE = DEFAULT_EXPLANATION_SPEED;

let currentAudio: HTMLAudioElement | null = null;
/**
 * One generation counter for every sound the app makes: word pronunciation,
 * hints, feedback, summaries, and explicit stops. The old counter covered
 * narration only, so tapping Next played the next word without invalidating
 * a feedback clip that was still being fetched. That clip then arrived and
 * talked over the new word.
 */
let audioGeneration = 0;
let activeNarrationAbort: AbortController | null = null;

function beginAudio(): number {
  const gen = ++audioGeneration;
  activeNarrationAbort?.abort();
  activeNarrationAbort = null;
  stopCurrent();
  return gen;
}

function isCurrent(gen: number): boolean {
  return gen === audioGeneration;
}


function persistentCacheIndex(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(TTS_CACHE_INDEX_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function persistentCacheUrl(key: string): string {
  return `https://beekeeper.local/tts/${encodeURIComponent(key)}`;
}

async function loadPersistentCache(key: string): Promise<string | null> {
  if (!('caches' in window)) return null;
  try {
    const cache = await caches.open('beekeeper-tts-v1');
    const response = await cache.match(persistentCacheUrl(key));
    if (!response) return null;
    const url = URL.createObjectURL(await response.blob());
    ttsCache.set(key, url);
    return url;
  } catch {
    return null;
  }
}

async function storePersistentCache(key: string, blob: Blob): Promise<void> {
  try {
    const index = persistentCacheIndex();
    if (!index.includes(key)) {
      index.push(key);
      localStorage.setItem(TTS_CACHE_INDEX_KEY, JSON.stringify(index.slice(-500)));
    }
    if ('caches' in window) {
      const cache = await caches.open('beekeeper-tts-v1');
      await cache.put(
        persistentCacheUrl(key),
        new Response(blob, { headers: { 'Content-Type': 'audio/wav' } }),
      );
    }
  } catch {
    /* cache is an optimization, never a playback blocker */
  }
}

/** Start playback only once the browser has decoded enough audio. Starting
 *  a blob immediately can make iOS end playback at a buffer boundary. */
async function playAudioElement(
  audio: HTMLAudioElement,
  gen: number,
  playbackRate = 1,
): Promise<void> {
  audio.preload = 'auto';
  if (audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      audio.addEventListener('canplaythrough', done, { once: true });
      audio.addEventListener('error', done, { once: true });
      setTimeout(done, 3000);
      audio.load();
    });
  }
  // Next, Quit, replay, or a hint may have superseded this clip while it was
  // loading. Do not resurrect it after stopCurrent() paused it.
  if (!isCurrent(gen) || currentAudio !== audio) {
    audio.pause();
    audio.currentTime = 0;
    return;
  }
  audio.playbackRate = playbackRate;
  audio.preservesPitch = true;
  await audio.play();
}

function stopCurrent(): void {
  if (currentAudio) {
    currentAudio.pause();
    currentAudio.currentTime = 0;
    currentAudio = null;
  }
  if ('speechSynthesis' in window) {
    const synth = window.speechSynthesis;
    // Only cancel when something is actually queued/playing: on iOS a
    // no-op cancel() immediately followed by speak() can swallow the
    // new utterance.
    if (synth.speaking || synth.pending) synth.cancel();
  }
}

/** Play the official Scripps pronunciation MP3 for a word. Starting a word
 *  invalidates any feedback or hint audio still being prepared. */
export function playWordAudio(audioUrl: string | undefined, spelling: string): Promise<void> {
  const gen = beginAudio();
  if (!audioUrl) {
    speakWithFallback(`The word is: ${spelling}`);
    return Promise.resolve();
  }
  const audio = new Audio(audioUrl);
  currentAudio = audio;
  return playAudioElement(audio, gen).catch(() => {
    if (isCurrent(gen)) speakWithFallback(`The word is: ${spelling}`);
  });
}

type NarrationClip = { url: string; fromCache: boolean };

/** Fetch one narration clip through memory, device, and shared server
 *  caches before Groq. Always ask the edge function even during a Groq
 *  cooldown: a shared-cache hit costs no quota and must still play in the
 *  selected natural voice. */
async function fetchNarrationClip(
  text: string,
  voice: GroqVoiceId,
  cheerful: boolean,
  speed: number,
  gen: number,
  abort: AbortController,
): Promise<NarrationClip | null> {
  const key = cacheKey(text, voice, cheerful, speed);
  const memory = ttsCache.get(key);
  if (memory) return { url: memory, fromCache: true };
  if (persistentCacheIndex().includes(key)) {
    const persistent = await loadPersistentCache(key);
    if (persistent) return { url: persistent, fromCache: true };
  }
  if (!TTS_URL || !SUPABASE_ANON_KEY || groqKnownMissing || !isCurrent(gen)) {
    return null;
  }
  try {
    let token: string | null = null;
    if (supabase) {
      const { data } = await supabase.auth.getSession();
      token = data.session?.access_token ?? null;
      if (!token) {
        const { data: anon } = await supabase.auth.signInAnonymously();
        token = anon.session?.access_token ?? null;
      }
    }
    if (!isCurrent(gen)) return null;
    const doFetch = (t: string | null) =>
      fetch(TTS_URL as string, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${t ?? SUPABASE_ANON_KEY}`,
        },
        body: JSON.stringify({ text, voice, cheerful, speed }),
        signal: abort.signal,
      });
    let res = await doFetch(token);
    if (res.status === 401 && supabase) {
      const { data } = await supabase.auth.refreshSession();
      token = data.session?.access_token ?? null;
      res = await doFetch(token);
    }
    if (!res.ok) {
      if (res.status === 503) groqKnownMissing = true;
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('Retry-After') ?? 60);
        const cooldownSec = Math.min(7200, Math.max(60, retryAfter || 60));
        groqCooldownUntil = Date.now() + cooldownSec * 1000;
        localStorage.setItem(GROQ_COOLDOWN_KEY, String(groqCooldownUntil));
      }
      return null;
    }
    const fromCache = res.headers.get('X-Beekeeper-TTS-Cache') === 'hit';
    const blob = await res.blob();
    await storePersistentCache(key, blob);
    const url = URL.createObjectURL(blob);
    ttsCache.set(key, url);
    return { url, fromCache };
  } catch {
    return null;
  }
}

/** Narrate non-word text in the selected natural American voice. */
export async function speakText(
  text: string,
  cheerful = false,
  rate?: number,
): Promise<void> {
  const gen = beginAudio();
  const effectiveRate = clampExplanationSpeed(rate ?? getExplanationSpeed());
  const abort = new AbortController();
  activeNarrationAbort = abort;
  try {
    const clip = await fetchNarrationClip(
      text,
      getVoice(),
      cheerful,
      effectiveRate,
      gen,
      abort,
    );
    if (!isCurrent(gen)) return;
    if (!clip) {
      speakWithFallback(text, effectiveRate);
      return;
    }
    const audio = new Audio(clip.url);
    currentAudio = audio;
    await playAudioElement(audio, gen).catch(() => {
      if (isCurrent(gen)) speakWithFallback(text, effectiveRate);
    });
  } finally {
    if (activeNarrationAbort === abort) activeNarrationAbort = null;
  }
}

function waitForSegmentEnd(
  audio: HTMLAudioElement,
  gen: number,
  playbackRate: number,
): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    audio.addEventListener('ended', finish, { once: true });
    audio.addEventListener('error', finish, { once: true });
    const check = () => {
      if (done) return;
      if (!isCurrent(gen) || currentAudio !== audio || audio.paused) {
        finish();
        return;
      }
      // Server clips carry 400 ms of appended silence. Trim most of it
      // between segments so spelled letters stay clear without dragging.
      if (Number.isFinite(audio.duration) && audio.duration > 0.5) {
        if (audio.currentTime >= audio.duration - 0.32) {
          audio.pause();
          finish();
          return;
        }
      }
      setTimeout(check, 40);
    };
    setTimeout(check, 40);
    setTimeout(finish, 20000 / playbackRate);
  });
}

/**
 * Speak reusable segments: praise/lesson plus one cached clip per letter.
 * Groq's free allowance is only 3,600 tokens/day and Developer upgrades are
 * currently unavailable, so a unique full-sentence render for every answer
 * cannot be the design. Segments are generated once per voice at 1.0x,
 * shared through the server cache, and played at the parent's speed.
 * Resolves when the first segment starts, for the Next-button gate.
 */
export function speakSegments(
  segments: string[],
  cheerful = false,
): Promise<void> {
  const gen = beginAudio();
  const rate = getExplanationSpeed();
  const voice = getVoice();
  const abort = new AbortController();
  activeNarrationAbort = abort;
  let resolveStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  void (async () => {
    try {
      let nextClip: Promise<NarrationClip | null> | null = null;
      for (let i = 0; i < segments.length; i++) {
        if (!isCurrent(gen)) return;
        const clipPromise =
          nextClip ??
          fetchNarrationClip(segments[i], voice, cheerful && i === 0, 1, gen, abort);
        nextClip = null;
        const clip = await clipPromise;
        if (!isCurrent(gen)) return;
        if (!clip) {
          speakWithFallback(segments.slice(i).join(' '), rate);
          resolveStarted();
          return;
        }
        if (i + 1 < segments.length) {
          nextClip = fetchNarrationClip(
            segments[i + 1],
            voice,
            false,
            1,
            gen,
            abort,
          );
        }
        const audio = new Audio(clip.url);
        currentAudio = audio;
        try {
          await playAudioElement(audio, gen, rate);
        } catch {
          if (isCurrent(gen)) {
            speakWithFallback(segments.slice(i).join(' '), rate);
          }
          resolveStarted();
          return;
        }
        resolveStarted();
        await waitForSegmentEnd(audio, gen, rate);
      }
    } finally {
      resolveStarted();
      if (activeNarrationAbort === abort) activeNarrationAbort = null;
    }
  })();

  return started;
}

/** Warm reusable segment clips in the background, respecting Groq's
 *  10 requests/minute ceiling on cache misses. */
export async function warmNarrationSegments(segments: string[]): Promise<void> {
  const gen = audioGeneration;
  const voice = getVoice();
  const abort = new AbortController();
  for (const segment of segments) {
    if (gen !== audioGeneration || voice !== getVoice()) return;
    const clip = await fetchNarrationClip(segment, voice, false, 1, gen, abort);
    if (!clip) return;
    if (!clip.fromCache) {
      await new Promise((resolve) => setTimeout(resolve, 7000));
    }
  }
}

export interface AmericanVoiceOption {
  uri: string;
  name: string;
  lang: string;
}

const PREFERRED_AMERICAN_VOICES = [
  'samantha',
  'ava',
  'allison',
  'susan',
  'jennifer',
  'zira',
  'aria',
  'jenny',
  'guy',
  'christopher',
  'eric',
  'tom',
  'alex',
  'fred',
];

function americanVoices(): SpeechSynthesisVoice[] {
  if (!('speechSynthesis' in window)) return [];
  return window.speechSynthesis
    .getVoices()
    .filter((v) => v.lang?.toLowerCase().replace('_', '-') === 'en-us')
    .sort((a, b) => {
      const rank = (v: SpeechSynthesisVoice) => {
        const name = v.name.toLowerCase();
        const preferred = PREFERRED_AMERICAN_VOICES.findIndex((n) => name.includes(n));
        return (preferred === -1 ? 100 : preferred) - (v.localService ? 0 : 0.5);
      };
      return rank(a) - rank(b) || a.name.localeCompare(b.name);
    });
}

export function listAmericanVoices(): AmericanVoiceOption[] {
  return americanVoices().map((v) => ({ uri: v.voiceURI, name: v.name, lang: v.lang }));
}

export function getSystemVoiceURI(): string {
  return localStorage.getItem(SYSTEM_VOICE_KEY) ?? '';
}

export function setSystemVoiceURI(uri: string): void {
  if (uri) localStorage.setItem(SYSTEM_VOICE_KEY, uri);
  else localStorage.removeItem(SYSTEM_VOICE_KEY);
  preferredVoice = null;
}

export function previewSystemVoice(uri: string): void {
  setSystemVoiceURI(uri);
  beginAudio();
  speakWithFallback(
    'Good try. The correct spelling is: P. H. O. T. O. S. Y. N. T. H. E. S. I. S.',
    getExplanationSpeed(),
  );
}

/** Best available American English system voice. The device language is
 *  never allowed to choose the accent: only en-US voices are eligible, and
 *  every utterance also declares lang="en-US". */
let preferredVoice: SpeechSynthesisVoice | null = null;

function pickVoice(): void {
  const voices = americanVoices();
  if (voices.length === 0) {
    preferredVoice = null;
    return;
  }
  const selectedURI = getSystemVoiceURI();
  preferredVoice = voices.find((v) => v.voiceURI === selectedURI) ?? voices[0] ?? null;
}

if ('speechSynthesis' in window) {
  pickVoice();
  window.speechSynthesis.addEventListener('voiceschanged', pickVoice);
}

/** Offline / no-backend fallback: American English browser speech. */
function speakWithFallback(text: string, rate = DEFAULT_EXPLANATION_SPEED): void {
  if (!('speechSynthesis' in window)) return;
  const synth = window.speechSynthesis;
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-US';
  u.rate = clampExplanationSpeed(rate);
  pickVoice();
  if (preferredVoice) u.voice = preferredVoice;
  synth.speak(u);
  if (synth.paused) synth.resume();
}

/** Spell a word aloud letter by letter: "A. B. A. F. T" (no trailing
 *  period — see grading.ts). */
export function spelledAloud(spelling: string): string {
  return spelling.toUpperCase().split('').join('. ');
}

export function stopAudio(): void {
  beginAudio();
}
