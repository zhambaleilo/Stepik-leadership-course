-- Market Intel: лимит платного шага «Разбор идеи» (конкуренты, стратегия, 3 шага, ориентир по цене).
-- Применить один раз в Supabase → SQL Editor. До применения разбор просто недоступен, остальное работает.
alter table public.intel_accesses
  add column if not exists deep_limit integer not null default 0;

comment on column public.intel_accesses.deep_limit is
  'Сколько разборов идеи доступно по этому коду. 0 — шаг выключен. Списывается разбор, прошедший проверки (intel_runs.report.deep.ok = true).';

-- Пример выдачи (подставьте свою метку или id):
-- update public.intel_accesses set deep_limit = 3 where label = 'Название';
