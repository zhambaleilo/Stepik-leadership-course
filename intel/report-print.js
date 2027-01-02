// Market Intel — печатная версия отчёта. Собирает самодостаточный HTML для «Сохранить как PDF».
// Ссылки остаются кликабельными: браузер переносит <a href> в PDF как активные ссылки.
(function (root) {
  'use strict';
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var url = function (u) { return /^https?:\/\//i.test(String(u || '')) ? String(u) : ''; };
  var SIGNALS = [
    ['demand', 'Спрос'], ['unresolved_pain', 'Нерешённая боль'], ['willingness_to_pay', 'Готовность платить'],
    ['competition', 'Слабость конкурентов'], ['audience_reach', 'Доступность аудитории']
  ];
  var CSS = '@page{size:A4;margin:16mm 14mm}' +
    '*{box-sizing:border-box}body{font:11pt/1.5 -apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:#12202b;margin:0}' +
    'h1{font-size:22pt;margin:0 0 4pt}h2{font-size:14pt;margin:20pt 0 6pt;padding-bottom:3pt;border-bottom:1px solid #c5d0d5;break-after:avoid}' +
    'h3{font-size:11.5pt;margin:10pt 0 3pt;break-after:avoid}p{margin:4pt 0}ul{margin:4pt 0;padding-left:16pt}li{margin:2pt 0}' +
    'a{color:#0a6e78}.muted{color:#4d6a70;font-size:10pt}.score{font-size:30pt;font-weight:700;line-height:1}' +
    '.head{display:flex;gap:16pt;align-items:center;margin:10pt 0}.box{border:1px solid #c5d0d5;border-radius:6pt;padding:8pt 10pt;margin:6pt 0;break-inside:avoid}' +
    '.tag{display:inline-block;font-size:9pt;border:1px solid #8aa;border-radius:8pt;padding:0 6pt;margin-right:6pt}' +
    '.sig{display:grid;grid-template-columns:150pt 1fr;gap:10pt;margin:5pt 0;break-inside:avoid}' +
    '.bar{height:6pt;background:#e3ecea;border-radius:3pt;margin:2pt 0 4pt}.bar i{display:block;height:100%;background:#0a7ea4;border-radius:3pt}' +
    '.notice{background:#fff6e0;border:1px solid #e8c36a;border-radius:6pt;padding:6pt 10pt;margin:8pt 0;font-size:10pt}' +
    '.q{border-left:3px solid #c5d0d5;padding-left:8pt;color:#33484f;margin:4pt 0}' +
    '.tr li{margin:5pt 0;break-inside:avoid}.tr small{display:block;color:#4d6a70}' +
    '.url{display:block;color:#4d6a70;font-size:8.5pt;word-break:break-all}.noprint{background:#fff4d6;border:1px solid #e0c36a;border-radius:6pt;padding:8pt 10pt;margin:0 0 12pt;font-size:10.5pt}@media print{.noprint{display:none}}' +
    '.foot{margin-top:22pt;padding-top:6pt;border-top:1px solid #c5d0d5;font-size:9pt;color:#4d6a70}';

  function chips(idx, all) {
    return (idx || []).map(function (i) {
      var s = all[i], u = s && url(s.link);
      return u ? '<a href="' + esc(u) + '">[' + (i + 1) + ']</a> ' : '[' + (i + 1) + '] ';
    }).join('');
  }
  function list(arr) {
    arr = (arr || []).filter(Boolean);
    return arr.length ? '<ul>' + arr.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '';
  }
  function dateStr(s) {
    try { return new Date(s).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }); } catch (e) { return ''; }
  }

  function confNote(rep) {
    var c = rep && rep.confidence;
    if (!c || !Array.isArray(c.score_range)) return '';
    var names = { demand: 'спрос', unresolved_pain: 'боль', willingness_to_pay: 'готовность платить', competition: 'конкуренты', audience_reach: 'доступность аудитории' };
    var list2 = function (a) { return (a || []).map(function (k) { return names[k] || k; }).join(', '); };
    var parts = ['Подтверждено сигналов: ' + c.verified_signals + ' из 5.'];
    if (c.weak_signals && c.weak_signals.length) parts.push('Без подтверждающей цитаты, в итог не входят: ' + list2(c.weak_signals) + '.');
    if (c.missing_signals && c.missing_signals.length) parts.push('Нет подтверждающих следов в найденной выборке: ' + list2(c.missing_signals) + '.');
    if (c.degraded_sources && c.degraded_sources.length) parts.push('Источники ответили ошибкой или лимитом: ' + c.degraded_sources.join(', ') + '.');
    if (rep.version !== 2 && c.score_range[0] !== c.score_range[1]) parts.push('Если неподтверждённые сигналы оказались бы худшими или лучшими, балл лежал бы между ' + c.score_range[0] + ' и ' + c.score_range[1] + '.');
    if (rep.version === 2) {
      if (rep.verified === false) parts.push('Проверка выводов моделью не выполнена (лимит или сбой): смысл цитат не проверен.');
      parts.push('Спрос оценён по публикациям, а не по числу поисковых запросов: статистика запросов пока не подключена.');
      var cv = rep.coverage || {};
      if (cv.read && cv.not_read) parts.push('Читаем: ' + cv.read.join('; ') + '. Не читаем: ' + cv.not_read.join('; ') + '. «Не найдено» значит «не найдено в этих источниках», а не «этого не обсуждают».');
    }
    return parts.join(' ');
  }
  function build(run, opts) {
    opts = opts || {};
    var rep = run.report || {}, sig = rep.signals || {}, base = Array.isArray(run.signals) ? run.signals : [];
    var deep = rep.deep && rep.deep.ok ? rep.deep : null;
    var all = base.concat(deep && Array.isArray(deep.traces) ? deep.traces : []);
    var b = run.brief || {}, cov = rep.coverage;
    var out = [];

    out.push('<h1>' + esc(b.product_name || 'Market Intel') + '</h1>');
    out.push('<p class="muted">' + esc([opts.geo, b.category, dateStr(run.created_at)].filter(Boolean).join(' · ')) + '</p>');
    if (opts.demo) out.push('<div class="notice"><b>Демо-отчёт.</b> Продукт и следы вымышлены для показа интерфейса.</div>');
    var v2 = rep.version === 2 && rep.evidence;
    out.push('<div class="head"><div class="score">' + (v2 ? esc(rep.evidence.passed) + '<span class="muted"> из ' + esc(rep.evidence.total) + '</span>' : esc(run.score) + '<span class="muted"> / 100</span>') + '</div>' +
      '<div><b>' + esc(run.verdict) + '</b>' + (b.description ? '<div class="muted">' + esc(b.description) + '</div>' : '') + '</div></div>');
    if (rep.summary) out.push('<p>' + esc(rep.summary) + '</p>');
    if (rep.confidence) {
      out.push('<div class="notice"><b>Надёжность оценки.</b> ' + esc(confNote(rep)) + '</div>');
    } else if (cov && cov.measured_signals != null && cov.measured_signals < 5) {
      out.push('<div class="notice"><b>По неполным данным.</b> Измерено ' + esc(cov.measured_signals) + ' из 5 сигналов: непокрытые исключены из итога, балл пересчитан по измеренным.</div>');
    }

    if (v2) {
      out.push('<h2>Что доказано</h2><p class="muted">Каждый пункт проверяется кодом по найденным следам и дословным цитатам, а не оценкой модели. «Нет» значит, что подтверждение нужного уровня не достигнуто; под ним написано, как добрать.</p>');
      if (rep.evidence.critical) out.push('<p class="muted">Критичных гипотез подтверждено: ' + esc(rep.evidence.critical.passed) + ' из ' + esc(rep.evidence.critical.total) + '.</p>');
      (rep.evidence.items || []).forEach(function (it) {
        out.push('<div class="sig"><div><b>' + (it.state === 'ok' ? 'есть' : it.state === 'na' ? 'не применимо' : 'нет') + '</b></div><div>' + esc(it.label) + (it.state === 'no' && it.hint ? '<br><span class="muted">' + esc(it.hint) + '</span>' : '') + '</div></div>');
      });
    }
    out.push('<h2>Сигналы</h2>');
    SIGNALS.forEach(function (m) {
      var s = sig[m[0]] || {}, ok = s.measured !== false && (s.evidence_idx || []).length > 0;
      if (v2) {
        var st = s.state || (ok ? 'confirmed' : 'not_found'), dir = m[0] === 'competition' ? { for: 'конкуренты слабые', against: 'конкуренты сильные', unclear: 'умеренная конкуренция' } : { for: 'за', against: 'против', unclear: 'неясно' };
        var body = st === 'confirmed'
          ? '<b>Подтверждено · ' + esc(dir[s.direction] || 'неясно') + '.</b> ' + esc(s.comment || '') +
            (s.quotes && s.quotes.length ? '<div class="muted">' + s.quotes.map(function (q) { return '«' + esc(q.quote) + '» [' + (Number(q.idx) + 1) + ']'; }).join('<br>') + '</div>' : '') +
            '<div class="muted">' + chips(s.evidence_idx, all) + '</div>'
          : st === 'na'
            ? '<b>Не применимо</b> для этого типа идеи: нужны юнит-экономика, карты и проходимость.'
            : '<b>Не найдено.</b> ' + esc(s.weak_reason ? s.weak_reason[0].toUpperCase() + s.weak_reason.slice(1) + '. ' : 'Не найдено в источниках, которые мы читаем (список в блоке про покрытие). ') + 'Это не значит, что явления нет: оно не доказано найденным.';
        out.push('<div class="sig"><div><b>' + esc(m[1]) + '</b></div><div>' + body + '</div></div>');
        return;
      }
      out.push('<div class="sig"><div><b>' + esc(m[1]) + '</b></div><div>' +
        '<div class="bar"><i style="width:' + (ok ? Math.max(2, s.score || 0) : 0) + '%"></i></div>' +
        '<div>' + (ok ? '<b>' + esc(s.score) + '/100.</b> ' : '<b>Нет подтверждающих следов.</b> Это не значит, что явления нет: оно не найдено в собранной выборке. Сигнал исключён из итога. ') + esc(s.comment || '') + '</div>' +
        (ok && s.weak ? '<div class="muted"><b>' + (rep.confidence ? 'Не входит в итог:' : 'Оценка ограничена 50:') + '</b> ' + esc(s.weak_reason || 'нет подтверждения') + '.</div>' : '') +
        (ok && s.quotes && s.quotes.length ? '<div class="muted">' + s.quotes.map(function (q) { return '«' + esc(q.quote) + '» [' + (Number(q.idx) + 1) + ']'; }).join('<br>') + '</div>' : '') +
        (ok ? '<div class="muted">' + chips(s.evidence_idx, all) + '</div>' : '') + '</div></div>');
    });

    if ((rep.competitors || []).length) {
      out.push('<h2>Конкуренты</h2>');
      rep.competitors.forEach(function (c) {
        out.push('<div class="box"><span class="tag">' + (c.type === 'indirect' ? 'косвенный' : 'прямой') + '</span><b>' + esc(c.name) + '</b>' +
          '<div>' + esc(c.positioning) + '</div><div class="muted">Слабое место (оценка модели' + (rep.version === 2 ? ', не цитата' : '') + '): ' + esc(c.weakness) + '</div><div class="muted">' + chips(c.evidence_idx, all) + '</div></div>');
      });
    }
    if ((rep.trends || []).length) {
      out.push('<h2>Тренды</h2>');
      rep.trends.forEach(function (t) {
        out.push('<div class="box"><b>' + esc(t.trend) + '</b><div>' + esc(t.opportunity) + '</div><div class="muted">' + chips(t.evidence_idx, all) + '</div></div>');
      });
    }
    if ((rep.base_segments || []).length) {
      out.push('<h2>Сегменты аудитории</h2>');
      rep.base_segments.forEach(function (x) {
        out.push('<div class="box"><b>' + esc(x.name) + '</b><div>' + esc(x.pain) + '</div>' +
          '<div class="muted">Где искать: ' + esc((x.habitats || []).join(', ') || '—') + '</div>' +
          '<div>Гипотеза оффера: ' + esc(x.offer_hypothesis) + '</div><div class="muted">' + chips(x.evidence_idx, all) + '</div></div>');
      });
    }
    if ((rep.segments || []).length) {
      out.push('<h2>Сегменты с цитатами</h2>');
      rep.segments.forEach(function (x) {
        out.push('<div class="box"><b>' + esc(x.name) + '</b>' + (x.pain_quote ? '<div class="q">«' + esc(x.pain_quote) + '»</div>' : '') +
          '<div class="muted">Где искать: ' + esc((x.habitats || []).join(', ') || '—') + '</div><div>' + esc(x.offer_hypothesis) + '</div></div>');
      });
    }

    if (deep) {
      out.push('<h2>Разбор идеи</h2>');
      out.push('<div class="notice">Рекомендации сформулированы моделью по найденным следам. Шаги без ссылок помечены как гипотезы и требуют проверки.</div>');
      (deep.competitor_analysis || []).forEach(function (c) {
        out.push('<div class="box"><b>' + esc(c.name) + '</b>' +
          (c.strengths && c.strengths.length ? '<h3>Сильные стороны</h3>' + list(c.strengths) : '') +
          (c.weaknesses && c.weaknesses.length ? '<h3>Слабые стороны</h3>' + list(c.weaknesses) : '') +
          '<div class="muted">' + chips(c.evidence_idx, all) + '</div></div>');
      });
      if (deep.positioning) out.push('<h3>Как отстроиться</h3><p>' + esc(deep.positioning) + '</p>');
      var st = deep.strategy || {};
      if (st.summary) {
        out.push('<h3>Стратегия</h3><p>' + esc(st.summary) + '</p>');
        if ((st.differentiators || []).length) out.push('<h3>Чем отличаться</h3>' + list(st.differentiators));
        if ((st.channels || []).length) out.push('<h3>Каналы</h3>' + list(st.channels));
        if ((st.risks || []).length) out.push('<h3>Риски</h3>' + list(st.risks));
      }
      out.push('<h3>Три следующих шага</h3>');
      (deep.next_steps || []).forEach(function (x, i) {
        out.push('<div class="box"><b>' + (i + 1) + '. ' + esc(x.title) + '</b>' + (x.hypothesis ? ' <span class="tag">гипотеза</span>' : '') +
          '<div>' + esc(x.details) + '</div>' +
          (x.success_metric ? '<div class="muted">Как проверить: ' + esc(x.success_metric) + '</div>' : '') +
          (x.based_on ? '<div class="muted">Основание: ' + esc(x.based_on) + '</div>' : '') +
          (x.evidence_idx && x.evidence_idx.length ? '<div class="muted">' + chips(x.evidence_idx, all) + '</div>' : '') + '</div>');
      });
      var pr = deep.pricing || {};
      out.push('<h3>Ориентир по цене</h3>');
      if ((pr.price_points || []).length) {
        out.push('<ul>' + pr.price_points.map(function (p) {
          return '<li>' + esc(p.competitor) + ': «' + esc(p.price_quote) + '» ' + chips(p.evidence_idx, all) + '</li>';
        }).join('') + '</ul>');
      }
      if (pr.advice) out.push('<p>' + esc(pr.advice) + '</p>');
    }

    out.push('<h2>Найденные следы (' + base.length + ')</h2><ul class="tr">' + base.map(function (s, i) {
      var u = url(s.link);
      return '<li><b>[' + (i + 1) + ']</b> ' + (u ? '<a href="' + esc(u) + '">' + esc(s.title) + '</a>' : esc(s.title)) +
        '<small>' + esc(s.source) + '</small>' + (s.snippet ? '<small>' + esc(s.snippet) + '</small>' : '') + (u ? '<span class="url">' + esc(u) + '</span>' : '') + '</li>';
    }).join('') + '</ul>');
    if (deep && (deep.traces || []).length) {
      out.push('<h2>Следы разбора (' + deep.traces.length + ')</h2><ul class="tr">' + deep.traces.map(function (s) {
        var u = url(s.link);
        return '<li><b>[' + (s.idx + 1) + ']</b> ' + (u ? '<a href="' + esc(u) + '">' + esc(s.title) + '</a>' : esc(s.title)) +
          '<small>' + esc(s.source) + (s.competitor ? ' · о конкуренте ' + esc(s.competitor) : '') + '</small>' + (s.snippet ? '<small>' + esc(s.snippet) + '</small>' : '') + (u ? '<span class="url">' + esc(u) + '</span>' : '') + '</li>';
      }).join('') + '</ul>');
    }
    out.push('<div class="foot">Market Intel, my-pro-skills.ru/intel. Нет следов — нет вывода: каждый вывод в отчёте ссылается на найденный источник.</div>');

    return '<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Market Intel — ' + esc(b.product_name || 'отчёт') + '</title>' +
      '<meta name="viewport" content="width=device-width,initial-scale=1"><style>' + CSS + '</style></head><body><div class="noprint"><b>Как сохранить с кликабельными ссылками.</b> В окне печати выберите принтер «Сохранить как PDF» (Chrome, Edge), а не «Microsoft Print to PDF»: он теряет ссылки. Это сообщение в файл не попадёт. Полные адреса источников напечатаны текстом и в нижнем списке.</div>' + out.join('\n') + '</body></html>';
  }

  root.IntelReport = { build: build };
})(typeof window !== 'undefined' ? window : this);
