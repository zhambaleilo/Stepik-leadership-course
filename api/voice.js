// api/voice.js — голосовой слой симулятора (Yandex SpeechKit). Один файл на два действия:
// на тарифе Hobby в Vercel не больше 12 функций, поэтому распознавание речи живёт здесь же, под ?action=stt.
//
// 1) Озвучка реплики сотрудника (синтез речи v3), по умолчанию:
//    POST /api/voice { scenario_id, text }, заголовок x-access-code → audio/mpeg.
// 2) Распознавание речи руководителя (синхронный API v1):
//    POST /api/voice?action=stt { audio: <base64 LPCM 16 кГц, 16 бит, моно>, sample_rate: 16000 } → { text }.
//    Лимиты распознавания: до 30 секунд, до 1 МБ, один канал. Нужна роль ai.speechkit-stt.user.
// Голос берётся из сценария (scenarios/<id>.json → ai_persona.voice), а не из запроса клиента:
// так чужой скрипт не сможет выбирать голоса и гонять синтез на произвольном тексте под вашим ключом.
// Голос необязателен: при любом сбое клиент остаётся в текстовом режиме (503/404 → «Голос недоступен»).
// Ключ: YANDEX_SPEECHKIT_API_KEY (API-ключ сервисного аккаунта с ролями ai.speechkit-tts.user и ai.speechkit-stt.user).
// Аудио нигде не хранится; в логе остаётся только счётчик символов или секунд (voice_usage / stt_usage).

import fs from 'fs';
import path from 'path';
import { guardPaid } from './_guard.js';

const TTS_URL = 'https://tts.api.cloud.yandex.net/tts/v3/utteranceSynthesis';
const CHUNK_MAX = 240;        // лимит v3 — 250 символов на запрос; берём с запасом
const TEXT_MAX = 720;         // реплика сотрудника — 1–3 предложения; длиннее не озвучиваем целиком
const CHUNKS_MAX = 4;
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const VOICES = new Set(['kirill', 'alexander', 'anton', 'ermil', 'zahar', 'filipp', 'madi_ru',
  'marina', 'julia', 'lera', 'masha', 'dasha', 'jane', 'omazh']);
const ROLES = new Set(['neutral', 'strict', 'good', 'friendly', 'whisper', 'evil']);
// Голоса «живой» модели LiveTTS (API v3, model: "livetts"): только русский, speed и pitchShift не поддерживаются
const LIVE_VOICES = new Set(['sofia', 'vera', 'vasily', 'sergey', 'denis', 'irina']);
const LIVE_ROLES = new Set(['casual', 'support', 'sales', 'formal', 'neutral', 'narrator']);

// Текст реплики после языковой модели читается синтезом «как есть»: эмодзи, тире, скобки и кавычки
// превращаются в паузы и сбои интонации. Чистим до отправки.
export function speechText(raw) {
  let t = String(raw || '');
  t = t.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ');
  t = t.replace(/[*_`#~]+/g, '');
  t = t.replace(/\s[—–-]\s/g, ', ');
  t = t.replace(/[«»"“”„()\[\]{}]/g, '');
  t = t.replace(/\.{4,}/g, '...').replace(/…{2,}/g, '…').replace(/([!?])\1+/g, '$1');
  t = t.replace(/\s+([,.!?…])/g, '$1').replace(/,\s*,/g, ',');
  t = t.replace(/\s+/g, ' ').trim();
  if (t && !/[.!?…]$/.test(t)) t += '.';
  return t;
}

// Режем по предложениям, затем склеиваем до CHUNK_MAX; слишком длинное предложение режем по пробелам
export function splitForTts(raw) {
  const text = speechText(raw).slice(0, TEXT_MAX);
  if (!text || !/[\p{L}\p{N}]/u.test(text)) return [];
  const sentences = text.match(/[^.!?…]+(?:[.!?…]+|$)/g) || [text];
  const pieces = [];
  for (let s of sentences) {
    s = s.trim();
    while (s.length > CHUNK_MAX) {
      let cut = s.lastIndexOf(' ', CHUNK_MAX);
      if (cut < CHUNK_MAX / 2) cut = CHUNK_MAX;
      pieces.push(s.slice(0, cut).trim());
      s = s.slice(cut).trim();
    }
    if (s) pieces.push(s);
  }
  const chunks = [];
  for (const p of pieces) {
    const last = chunks.length - 1;
    if (last >= 0 && chunks[last].length + 1 + p.length <= CHUNK_MAX) chunks[last] += ' ' + p;
    else chunks.push(p);
  }
  return chunks.slice(0, CHUNKS_MAX);
}

// Ответ v3 по REST — поток JSON-объектов (по одному на строку): { result: { audioChunk: { data: base64 } } }
// Разбираем терпимо: строки, массив или один объект; с обёрткой result и без неё.
export function parseTtsBody(bodyText) {
  const t = String(bodyText || '').trim();
  if (!t) return Buffer.alloc(0);
  let objs = [];
  if (t[0] === '[') {
    objs = JSON.parse(t);
  } else {
    for (const line of t.split('\n')) {
      const l = line.trim();
      if (l) objs.push(JSON.parse(l));
    }
  }
  const parts = [];
  for (const o of objs) {
    if (o && o.error) throw new Error('tts error: ' + JSON.stringify(o.error).slice(0, 160));
    const data = o && ((o.result && o.result.audioChunk && o.result.audioChunk.data) || (o.audioChunk && o.audioChunk.data));
    if (data) parts.push(Buffer.from(data, 'base64'));
  }
  return Buffer.concat(parts);
}

async function synthChunk(text, voice, key) {
  const hints = [{ voice: voice.id }];
  if (voice.role) hints.push({ role: voice.role });
  if (voice.speed && voice.model !== 'livetts') hints.push({ speed: voice.speed });
  const payload = {
    text,
    hints,
    outputAudioSpec: { containerAudio: { containerAudioType: 'MP3' } },
    loudnessNormalizationType: 'LUFS'
  };
  if (voice.model === 'livetts') payload.model = 'livetts';
  const r = await fetch(TTS_URL, {
    method: 'POST',
    headers: { Authorization: 'Api-Key ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(voice.model === 'livetts' ? 5000 : 7000)
  });
  const body = await r.text();
  if (!r.ok) throw new Error('tts ' + r.status + ': ' + body.slice(0, 160));
  const audio = parseTtsBody(body);
  if (!audio.length) throw new Error('tts: пустое аудио');
  return audio;
}

function pickVoice(v) {
  if (!v || typeof v !== 'object') return null;
  const live = LIVE_VOICES.has(v.id);
  if (!live && !VOICES.has(v.id)) return null;
  const speed = Number(v.speed);
  return {
    id: v.id,
    model: live ? 'livetts' : null,
    role: (live ? LIVE_ROLES : ROLES).has(v.role) ? v.role : null,
    speed: !live && speed >= 0.5 && speed <= 1.5 ? speed : null
  };
}

// Голос берётся из сценария. Необязательное поле fallback — запасной голос на случай, если основной
// (например, новая модель LiveTTS) не ответил: реплика всё равно прозвучит.
function readVoice(scenarioId) {
  const p = path.join(process.cwd(), 'scenarios', `${scenarioId}.json`);
  const scenario = JSON.parse(fs.readFileSync(p, 'utf8'));
  const raw = scenario.ai_persona && scenario.ai_persona.voice;
  const main = pickVoice(raw);
  if (!main) return null;
  const fb = pickVoice(raw.fallback);
  main.fallback = fb && fb.id !== main.id ? fb : null;
  return main;
}

async function synthAll(chunks, voice, key) {
  return Buffer.concat(await Promise.all(chunks.map(c => synthChunk(c, voice, key))));
}

// ---------- Распознавание речи ----------
// Синхронный API v1 знаков препинания не расставляет. Их добавляет языковая модель, но слова она менять не вправе:
// ответ принимается, только если набор слов после очистки совпал с распознанным; иначе возвращаем текст как есть.
const PUNCT_SYS = 'Ты корректор расшифровки речи. Расставь знаки препинания и заглавные буквы в тексте. ' +
  'Строго запрещено менять, добавлять, удалять и переставлять слова, исправлять ошибки и менять числа. ' +
  'Ответ: только исправленный текст, без пояснений и кавычек.';
const wordsOf = s => String(s).toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
export function sameWords(a, b) {
  const x = wordsOf(a), y = wordsOf(b);
  return x.length === y.length && x.every((w, i) => w === y[i]);
}
export async function punctuate(text) {
  const key = process.env.GROQ_API_KEY;
  if (!key || !text || process.env.STT_PUNCTUATE === 'off') return { text, punct: 'skipped' };
  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.GROQ_PUNCT_MODEL || 'openai/gpt-oss-20b',
        temperature: 0, reasoning_effort: 'low', max_tokens: 1200,
        messages: [{ role: 'system', content: PUNCT_SYS }, { role: 'user', content: text }]
      }),
      signal: AbortSignal.timeout(3000)
    });
    if (!r.ok) return { text, punct: 'http_' + r.status };
    const out = String(((await r.json()).choices || [])[0]?.message?.content || '').trim().replace(/^["«]+|["»]+$/g, '').trim();
    if (!out || out.length > text.length * 1.5 + 20) return { text, punct: 'bad_length' };
    return sameWords(out, text) ? { text: out, punct: 'ok' } : { text, punct: 'words_changed' };
  } catch (e) {
    return { text, punct: 'error' };
  }
}
const STT_URL = 'https://stt.api.cloud.yandex.net/speech/v1/stt:recognize';
const STT_RATE = 16000;
const STT_BYTES_PER_SEC = STT_RATE * 2;                   // 16 бит = 2 байта на отсчёт, моно
const STT_MAX_BYTES = 30 * STT_BYTES_PER_SEC;             // 960 000 байт: укладывается и в 30 секунд, и в 1 МБ
const STT_MIN_BYTES = Math.round(0.3 * STT_BYTES_PER_SEC);

async function handleStt(req, res, key) {
  if (!(await guardPaid(req, res, { scope: 'stt', limit: 12, windowSec: 60, cap: Number(process.env.STT_DAILY_CAP) || 800 }))) return;
  try {
    const b = req.body || {};
    if (typeof b.audio !== 'string' || !b.audio) return res.status(400).json({ error: 'audio_required' });
    if (Number(b.sample_rate) !== STT_RATE) return res.status(400).json({ error: 'bad_sample_rate' });
    // заведомо большую строку отсекаем до декодирования, чтобы не раздувать память
    if (b.audio.length > Math.ceil(STT_MAX_BYTES / 3) * 4 + 8) return res.status(413).json({ error: 'audio_too_long' });
    const audio = Buffer.from(b.audio, 'base64');
    if (audio.length > STT_MAX_BYTES) return res.status(413).json({ error: 'audio_too_long' });
    if (audio.length < STT_MIN_BYTES) return res.status(400).json({ error: 'audio_too_short' });

    const qs = new URLSearchParams({ lang: 'ru-RU', topic: 'general', format: 'lpcm', sampleRateHertz: String(STT_RATE) });
    const t0 = Date.now();
    const r = await fetch(`${STT_URL}?${qs}`, {
      method: 'POST',
      headers: { Authorization: 'Api-Key ' + key, 'Content-Type': 'application/octet-stream' },
      body: audio,
      signal: AbortSignal.timeout(7000)
    });
    const body = await r.text();
    if (!r.ok) throw new Error('stt ' + r.status + ': ' + body.slice(0, 160));
    const rawText = String(JSON.parse(body).result || '').trim().slice(0, 1500);
    const { text, punct } = await punctuate(rawText);

    console.log(JSON.stringify({ stt_usage: true, seconds: Math.round(audio.length / STT_BYTES_PER_SEC * 10) / 10, chars: text.length, punct, ms: Date.now() - t0 }));
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).json({ text });
  } catch (e) {
    console.error('STT error:', e);
    const rateLimited = /\b429\b/.test(String(e.message || e));
    return res.status(rateLimited ? 429 : 502).json({ error: rateLimited ? 'rate_limited' : 'upstream_error' });
  }
}

export default async function handler(req, res) {
  const allow = ['https://my-pro-skills.ru', 'http://localhost:8000'];
  const origin = req.headers.origin || '';
  if (allow.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-access-code');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const action = (req.query && req.query.action) || new URL(req.url || '/', 'http://x').searchParams.get('action') || 'tts';
  const key = process.env.YANDEX_SPEECHKIT_API_KEY;
  if (action === 'stt') {
    if (!key) return res.status(503).json({ error: 'stt_unavailable' });
    return handleStt(req, res, key);
  }
  if (!key) return res.status(503).json({ error: 'voice_unavailable' });

  if (!(await guardPaid(req, res, { scope: 'voice', limit: 20, windowSec: 60, cap: Number(process.env.VOICE_DAILY_CAP) || 1500 }))) return;

  try {
    const b = req.body || {};
    const scenarioId = String(b.scenario_id || '');
    if (!SAFE_ID.test(scenarioId)) return res.status(400).json({ error: 'bad_scenario' });
    const chunks = splitForTts(b.text);
    if (!chunks.length) return res.status(400).json({ error: 'text_required' });

    let voice;
    try { voice = readVoice(scenarioId); } catch { return res.status(404).json({ error: 'scenario_not_found' }); }
    if (!voice) return res.status(404).json({ error: 'voice_not_configured' });

    const t0 = Date.now();
    let audio, used = voice;
    try {
      audio = await synthAll(chunks, voice, key);
    } catch (e) {
      if (voice.fallback && !/\b429\b/.test(String(e.message || e))) {
        console.error('Voice primary failed, using fallback:', e.message);
        used = voice.fallback;
        audio = await synthAll(chunks, voice.fallback, key);
      } else throw e;
    }

    // Учёт расхода: символы синтеза по сценарию (Vercel → Logs, фильтр по "voice_usage")
    console.log(JSON.stringify({
      voice_usage: true, scenario_id: scenarioId, voice: used.id, fallback_used: used !== voice,
      chars: chunks.reduce((n, c) => n + c.length, 0), chunks: chunks.length, ms: Date.now() - t0
    }));

    res.setHeader('X-Voice-Used', used.id);
    res.setHeader('Access-Control-Expose-Headers', 'X-Voice-Used');
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', audio.length);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).send(audio);
  } catch (e) {
    console.error('Voice error:', e);
    const rateLimited = /\b429\b/.test(String(e.message || e));
    return res.status(rateLimited ? 429 : 502).json({ error: rateLimited ? 'rate_limited' : 'upstream_error' });
  }
}
