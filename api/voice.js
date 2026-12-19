// api/voice.js — озвучка реплик сотрудника в симуляторе (Yandex SpeechKit, синтез речи v3)
// Вход: POST { scenario_id, text }, заголовок x-access-code. Выход: audio/mpeg.
// Голос берётся из сценария (scenarios/<id>.json → ai_persona.voice), а не из запроса клиента:
// так чужой скрипт не сможет выбирать голоса и гонять синтез на произвольном тексте под вашим ключом.
// Голос необязателен: при любом сбое клиент остаётся в текстовом режиме (503/404 → «Голос недоступен»).
// Ключ: переменная окружения YANDEX_SPEECHKIT_API_KEY (API-ключ сервисного аккаунта с ролью ai.speechkit-tts.user).
// Аудио нигде не хранится; в логе остаётся только счётчик символов (см. console.log ниже).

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

// Режем по предложениям, затем склеиваем до CHUNK_MAX; слишком длинное предложение режем по пробелам
export function splitForTts(raw) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX);
  if (!text) return [];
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
  if (voice.speed) hints.push({ speed: voice.speed });
  const r = await fetch(TTS_URL, {
    method: 'POST',
    headers: { Authorization: 'Api-Key ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      hints,
      outputAudioSpec: { containerAudio: { containerAudioType: 'MP3' } },
      loudnessNormalizationType: 'LUFS'
    }),
    signal: AbortSignal.timeout(9000)
  });
  const body = await r.text();
  if (!r.ok) throw new Error('tts ' + r.status + ': ' + body.slice(0, 160));
  const audio = parseTtsBody(body);
  if (!audio.length) throw new Error('tts: пустое аудио');
  return audio;
}

function readVoice(scenarioId) {
  const p = path.join(process.cwd(), 'scenarios', `${scenarioId}.json`);
  const scenario = JSON.parse(fs.readFileSync(p, 'utf8'));
  const v = scenario.ai_persona && scenario.ai_persona.voice;
  if (!v || !VOICES.has(v.id)) return null;
  const speed = Number(v.speed);
  return {
    id: v.id,
    role: ROLES.has(v.role) ? v.role : null,
    speed: speed >= 0.5 && speed <= 1.5 ? speed : null
  };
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

  const key = process.env.YANDEX_SPEECHKIT_API_KEY;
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
    const parts = await Promise.all(chunks.map(c => synthChunk(c, voice, key)));
    const audio = Buffer.concat(parts);

    // Учёт расхода: символы синтеза по сценарию (Vercel → Logs, фильтр по "voice_usage")
    console.log(JSON.stringify({
      voice_usage: true, scenario_id: scenarioId, voice: voice.id,
      chars: chunks.reduce((n, c) => n + c.length, 0), chunks: chunks.length, ms: Date.now() - t0
    }));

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
