#!/usr/bin/env node
// Market Intel: новый код доступа. Печатает случайный код и SQL для Supabase → SQL Editor.
// Код в базу не попадает: сохраняется только его хэш SHA-256 (так проверяет вход api/intel.js).
//
//   node tools/intel_new_access.js --label "Иван" --runs 3 --deep 1
//
//   --label  метка владельца (видна в таблице intel_accesses)
//   --runs   сколько базовых анализов включено (package_limit)
//   --deep   сколько разборов идеи включено (deep_limit; нужна tools/intel_deep_dive.sql), по умолчанию 0
//
// Код показывается один раз и нигде не сохраняется: отправьте его человеку сразу.
import crypto from 'node:crypto';

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[String(process.argv[i]).replace(/^--/, '')] = process.argv[i + 1];

const label = String(args.label || '').trim();
const runs = Number.parseInt(args.runs, 10);
const deep = args.deep == null ? 0 : Number.parseInt(args.deep, 10);
if (!label || !Number.isInteger(runs) || runs < 0 || !Number.isInteger(deep) || deep < 0) {
  console.error('Использование: node tools/intel_new_access.js --label "Имя" --runs 3 [--deep 1]');
  process.exit(1);
}

// 16 символов из 32-символьного алфавита без похожих знаков: 80 бит случайности, группами по 4.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const raw = Array.from(crypto.randomBytes(16), b => ALPHABET[b % 32]).slice(0, 16).join('');
const code = raw.match(/.{4}/g).join('-');
const hash = crypto.createHash('sha256').update(code, 'utf8').digest('hex');
const q = s => "'" + s.replace(/'/g, "''") + "'";

console.log(`Код доступа (покажите человеку один раз): ${code}\n`);
console.log('-- SQL для Supabase → SQL Editor:');
console.log(
  `insert into public.intel_accesses (label, password_hash, is_active, package_limit${deep ? ', deep_limit' : ''})\n` +
  `values (${q(label)}, '${hash}', true, ${runs}${deep ? ', ' + deep : ''});`
);
