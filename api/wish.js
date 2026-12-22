// api/wish.js — Госчудо: принять заявку и отдать сводку для главной страницы
//   GET  /api/wish                              → { ok, total, today, top_service }
//   POST /api/wish { category, service, custom } → { ok, ticket, total }
// Персональных данных не принимает: имя, фото и текст желания остаются в браузере.
// Использует таблицу wishes и функции wish_submit / wish_stats (tools/wishes.sql).
// Лимиты — из api/_guard.js. Лимит по IP считается только в памяти инстанса (memOnly): IP-адрес в Supabase
// не записывается. Суточный потолок общий на всех (ключ без IP). Платных вызовов здесь нет, поэтому при
// сбое счётчика суточный потолок пропускает запрос.

import { rateLimit, dailyCap } from './_guard.js';

// Коды должны совпадать со списками в goschudo.html (CATEGORIES и SERVICES, поле id).
// 'custom' в категориях означает «своя категория»: сам текст на сервер не передаётся.
const CATEGORIES = new Set([
  'burnout', 'monday', 'chats', 'mfc_cat', 'mortgage', 'parent', 'student', 'freelance',
  'jobless', 'offer', 'rate', 'news', 'custom'
]);
const SERVICES = new Set([
  'nerves', 'sea', 'debts', 'sleep', 'raise', 'gym', 'inbox', 'savings', 'weekend', 'courage', 'calm', 'hire'
]);

const DAILY_CAP = 100000;

function sb() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return {
    url: process.env.SUPABASE_URL,
    h: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
  };
}

async function rpc(name, args) {
  const { url, h } = sb();
  const r = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method: 'POST', headers: h, body: JSON.stringify(args || {}),
    signal: AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined
  });
  if (!r.ok) throw new Error(`rpc ${name}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

function readBody(req) {
  const b = req.body;
  if (b && typeof b === 'object') return b;
  if (typeof b === 'string') { try { return JSON.parse(b); } catch (_) { return null; } }
  return null;
}

export default async function handler(req, res) {
  const allow = ['https://my-pro-skills.ru', 'http://localhost:8000'];
  const origin = req.headers.origin || '';
  if (allow.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({ ok: false, error: 'not_configured' });
  }

  // --- сводка для главной ---
  if (req.method === 'GET') {
    const rl = await rateLimit(req, 'wishstats', { limit: 60, windowSec: 60 }, { memOnly: true });
    if (!rl.ok) return res.status(429).json({ ok: false, error: 'too_many_requests' });
    try {
      const s = await rpc('wish_stats');
      res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=120');
      return res.status(200).json({
        ok: true,
        total: Number(s.total) || 0,
        today: Number(s.today) || 0,
        top_service: typeof s.top_service === 'string' ? s.top_service : null
      });
    } catch (e) {
      console.error('wish stats error:', e);
      return res.status(502).json({ ok: false, error: 'stats_unavailable' });
    }
  }

  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method_not_allowed' });

  // --- приём заявки ---
  const body = readBody(req);
  if (!body) return res.status(400).json({ ok: false, error: 'bad_json' });

  const category = String(body.category || '');
  const custom = body.custom === true;
  const service = custom ? 'custom' : String(body.service || '');
  if (!CATEGORIES.has(category)) return res.status(400).json({ ok: false, error: 'bad_category' });
  if (!custom && !SERVICES.has(service)) return res.status(400).json({ ok: false, error: 'bad_service' });

  const rl = await rateLimit(req, 'wish', { limit: 6, windowSec: 60 }, { memOnly: true });
  if (!rl.ok) {
    return res.status(429).json({
      ok: false, error: 'too_many_requests', retry_after: rl.retry_after,
      message: 'Слишком много заявок с одного адреса. Подождите минуту.'
    });
  }
  const cap = await dailyCap('wish', DAILY_CAP);
  if (!cap.ok && !cap.unavailable) {
    return res.status(429).json({
      ok: false, error: 'daily_cap',
      message: 'Окна закрыты на сегодня: суточный лимит заявок исчерпан. Приходите завтра.'
    });
  }

  try {
    const id = Number(await rpc('wish_submit', { p_category: category, p_service: service, p_custom: custom }));
    if (!Number.isFinite(id) || id < 1) throw new Error('wish_submit returned ' + id);
    return res.status(200).json({ ok: true, ticket: id, total: id });
  } catch (e) {
    console.error('wish submit error:', e);
    return res.status(502).json({ ok: false, error: 'submit_failed' });
  }
}
