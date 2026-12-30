// MCP-сервер контента median.agency (Cloudflare Worker).
// Даёт Claude те же права, что у админки /admin: создать и править кейсы (проект и серия),
// вакансии, настройки (пиктограммы цифр, страница вакансий), загрузить фото и видео.
// КП сюда сознательно не входят — их правят в /admin или в чате с Claude.
// Каждое изменение — коммит в main через GitHub API, дальше сайт собирается как после /admin.
//
// Протокол: MCP Streamable HTTP без сессий (POST JSON-RPC → JSON). Адрес: https://<воркер>/mcp/<MCP_SECRET>
// Секреты воркера: GH_TOKEN (fine-grained токен GitHub на этот репозиторий: Contents и Actions — read and write), MCP_SECRET.
// Настройка и деплой — mcp/README.md.

import { connect } from 'cloudflare:sockets';
import { queueRegistration, checkRegistration } from './guest-registration.mjs';

const REPO = 'nazyrovruslan/median-site';
const BRANCH = 'main';
const SITE = 'https://median.agency/';
const PROTOCOL = '2025-06-18';

// коллекции, как в admin/config.yml
const COLLECTIONS = {
  cases: { dir: 'content/cases', label: 'кейс' },
  vacancies: { dir: 'content/vacancies', label: 'вакансия' },
};
const SETTINGS = {
  icons: 'content/settings/icons.json', // пиктограммы к цифрам
  jobs: 'content/settings/jobs.json', // страница вакансий: почта, вступление, руководитель
  forms: 'content/settings/forms.json', // куда приходят заявки с форм сайта: to (адреса через запятую)
  counters: 'content/settings/counters.json', // счётчики и пиксели в <head> всех страниц: metrika, ga, vk, head (свой код)
};
const MEDIA = {
  cases: 'media/cases', video: 'media/video', vacancies: 'media/vacancies', team: 'media/team', icons: 'media/icons',
  home: 'media/home', about: 'media/about', founders: 'media/founders', awards: 'media/awards', clients: 'media/clients', southhub: 'media/southhub', reels: 'media/reels',
};
// папки, где фото сжимаются в webp до 2400 px (в clients и awards — логотипы, их не трогаем)
const PHOTO_FOLDERS = ['cases', 'vacancies', 'team', 'home', 'about', 'founders', 'southhub'];

// Правка любых текстовых файлов сайта (вёрстка, тексты главной, «О нас», 404, стили, скрипты).
// Нельзя: workflow и сам MCP, КП (по просьбе Руслана), файлы, которые собирает деплой, и бинарные медиа (для них upload_media).
const FILE_EXT = /\.(html|css|js|mjs|json|md|ya?ml|svg|txt|xml)$/i;
const FILE_DENY = [
  [/^\.github\//, 'workflow GitHub'],
  [/^mcp\//, 'сам MCP-сервер'],
  [/^\.git\//, 'служебные файлы git'],
  [/^(clients|content\/kp|media\/kp)\/|^(js\/kp\.js|css\/kp\.css|content\/settings\/kp\.json|tools\/(build|og)-kp\.mjs)$/, 'КП (правятся в /admin)'],
  [/^js\/(cases|vacancies|icons)\.js$/, 'файл собирается при деплое из content/ — правьте content/ (кейсы и вакансии — create_item/update_item)'],
  [/^(sitemap\.xml|robots\.txt)$/, 'собирается при деплое (tools/build-seo.mjs)'],
];
const ID_RE = /^[a-z0-9-]+$/;

const INSTRUCTIONS = `Контент сайта median.agency (${SITE}). Источник правды — JSON в репозитории ${REPO}, ветка ${BRANCH}; каждое сохранение — коммит, сайт пересобирается сам за 2–4 минуты (проверить — site_status).
Кейсы двух видов в одной папке: kind "project" — один проект, kind "series" — ежегодный проект, роуд-шоу, сезоны (несколько проектов на одной странице).
Прежде чем создавать или менять запись: посмотри схему полей (get_schema) и похожий существующий кейс или вакансию (get_item) и повторяй их структуру и тон. Страница кейса собирается из blocks: [{t: тип, ...}] — типы и поля блоков в схеме.
Порядок (order): меньше — выше, шаг 10; первые 5 кейсов — баннер на главной. Новый кейс без явной просьбы ставь в конец списка или с hide: true, если пользователь не сказал публиковать.
Фото и видео сначала загрузи (upload_media), потом впиши возвращённый путь в поле. Фото сжимаются в webp, видео в mp4 h.264, upload_media сразу возвращает итоговый путь.
Удаление необратимо для сайта — переспроси пользователя перед delete_item.
Тексты, фото и списки главной (витрина, подкаст) и «О нас» (первый экран, принципы, основатели, история, клиенты, награды) — content/pages/home.json и content/pages/about.json (read_file → edit_files); куски index.html между <!-- cms:… --> и <!-- /cms:… --> собираются из них при деплое — их в index.html не править. Всё остальное (404, политика, подвал, стили, скрипты) — файлы репозитория: find_text → read_file → edit_files.
Перед правкой вёрстки прочитай NOTES.md (что где лежит) и DESIGN-SYSTEM.md (цвета, кегли, сетка, кнопки) — новые элементы делай по ней. Правь точечно: короткие уникальные фрагменты, несколько файлов одной правки — одним вызовом edit_files (один коммит). Кейсы и вакансии правь через create_item/update_item, а не файлами.
После правки — site_status; если что-то сломалось, revert_file вернёт файл к версии до последнего коммита.`;

const TOOLS = [
  {
    name: 'list_items',
    description: 'Список кейсов или вакансий: id, порядок, название, вид кейса (project/series), скрыт ли. Отсортирован по order.',
    inputSchema: { type: 'object', properties: { collection: { type: 'string', enum: Object.keys(COLLECTIONS) } }, required: ['collection'] },
  },
  {
    name: 'get_item',
    description: 'Полный JSON кейса или вакансии по id.',
    inputSchema: { type: 'object', properties: { collection: { type: 'string', enum: Object.keys(COLLECTIONS) }, id: { type: 'string' } }, required: ['collection', 'id'] },
  },
  {
    name: 'get_schema',
    description: 'Описание полей из настроек админки (admin/config.yml): названия, подсказки, варианты значений, типы блоков страницы кейса. cases — проект, series — серия проектов.',
    inputSchema: { type: 'object', properties: { collection: { type: 'string', enum: ['cases', 'series', 'vacancies', 'settings'] } }, required: ['collection'] },
  },
  {
    name: 'create_item',
    description: 'Создать кейс или вакансию. data — JSON записи как в существующих файлах; id в data проставится сам. Для кейса укажи kind: "project" или "series". Ошибка, если такой id уже есть.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'string', enum: Object.keys(COLLECTIONS) },
        id: { type: 'string', description: 'латиница в нижнем регистре, цифры, дефис; станет адресом страницы' },
        data: { type: 'object' },
      },
      required: ['collection', 'id', 'data'],
    },
  },
  {
    name: 'update_item',
    description: 'Изменить кейс или вакансию. По умолчанию patch сливается с записью: вложенные объекты сливаются, массивы (blocks, tags, sections…) заменяются целиком, null удаляет поле. replace: true — заменить запись целиком.',
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'string', enum: Object.keys(COLLECTIONS) },
        id: { type: 'string' },
        patch: { type: 'object' },
        replace: { type: 'boolean', default: false },
      },
      required: ['collection', 'id', 'patch'],
    },
  },
  {
    name: 'delete_item',
    description: 'Удалить кейс или вакансию (файл уйдёт из репозитория, страница — с сайта). Вакансию лучше скрыть: update_item с on: false; кейс — hide: true. Требует confirm_id, равный id.',
    inputSchema: {
      type: 'object',
      properties: { collection: { type: 'string', enum: Object.keys(COLLECTIONS) }, id: { type: 'string' }, confirm_id: { type: 'string' } },
      required: ['collection', 'id', 'confirm_id'],
    },
  },
  {
    name: 'get_settings',
    description: 'Настройки: icons — пиктограммы к цифрам кейсов, jobs — страница вакансий (почта, вступление, руководитель по умолчанию).',
    inputSchema: { type: 'object', properties: { name: { type: 'string', enum: Object.keys(SETTINGS) } }, required: ['name'] },
  },
  {
    name: 'update_settings',
    description: 'Изменить настройки icons или jobs. patch сливается так же, как в update_item; replace: true — заменить целиком.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', enum: Object.keys(SETTINGS) }, patch: { type: 'object' }, replace: { type: 'boolean', default: false } },
      required: ['name', 'patch'],
    },
  },
  {
    name: 'upload_media',
    description: 'Загрузить файл в репозиторий и получить путь для JSON. Источник — url (прямая ссылка; публичные ссылки на файл в Яндекс Диске и Google Drive тоже подходят) или base64 до 1 МБ (svg пиктограмм). Фото для cases/vacancies/team сжимаются в webp до 2400 px — вернётся путь уже с .webp. Видео (папка video) пережимаются в mp4 h.264 до 1920 px — можно давать исходник mov/4K, вернётся путь с .mp4; беззвучные обложки сборка дожмёт до 1280 px и уберёт звук. Папки: cases — фото кейсов, video — видео (обложки без звука 6–10 с, ролики), vacancies — обложки вакансий, team — портреты, icons — svg пиктограмм. Постеры и превью видео сделаются при деплое.',
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', enum: Object.keys(MEDIA) },
        filename: { type: 'string', description: 'латиница, например southhub-2026-1.jpg' },
        url: { type: 'string' },
        base64: { type: 'string' },
        overwrite: { type: 'boolean', default: false },
      },
      required: ['folder', 'filename'],
    },
  },
  {
    name: 'crop_media',
    description: 'Кадрировать фото или видео сайта (и обрезать видео по времени). Файл перережется на месте при ближайшей сборке (2–4 мин), путь не меняется, превью и постеры сделаются заново. Рамка — в долях кадра: x, y — левый верхний угол, w, h — ширина и высота (0…1). Например, вертикальный кадр 9:16 по центру из горизонтального 16:9: x 0.3418, y 0, w 0.3164, h 1. Если не знаешь, где в кадре важное, спроси пользователя или предложи страницу /admin/crop.html.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'media/…  (.webp, .jpg, .png, .mp4)' },
        x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' },
        t0: { type: 'number', description: 'видео: начало, с' }, t1: { type: 'number', description: 'видео: конец, с' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_media',
    description: 'Файлы в папке медиа (имя и размер), можно отфильтровать по началу имени.',
    inputSchema: { type: 'object', properties: { folder: { type: 'string', enum: Object.keys(MEDIA) }, prefix: { type: 'string' } }, required: ['folder'] },
  },
  {
    name: 'find_text',
    description: 'Найти текст в файлах сайта: строки с номерами. По умолчанию ищет в index.html, js/main.js, css/style.css, 404.html, privacy.html, consent.html; paths — свои файлы. Регистр не важен.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } }, regex: { type: 'boolean', default: false } },
      required: ['query'],
    },
  },
  {
    name: 'read_file',
    description: 'Прочитать текстовый файл репозитория с номерами строк. Большие файлы (main.js, style.css, index.html) читай кусками: from и to — номера строк.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, from: { type: 'integer' }, to: { type: 'integer' } }, required: ['path'] },
  },
  {
    name: 'list_files',
    description: 'Файлы и папки репозитория в папке dir (по умолчанию корень).',
    inputSchema: { type: 'object', properties: { dir: { type: 'string' } } },
  },
  {
    name: 'edit_files',
    description: 'Правка текстовых файлов одним коммитом. В каждой правке old — точный фрагмент из файла (как в read_file, без номеров строк), он должен встречаться ровно один раз (или all: true — заменить все вхождения); new — замена. Можно править несколько файлов сразу (HTML + CSS + JS одной правки). Нельзя: .github, mcp, КП, собираемые js/cases.js, js/vacancies.js, js/icons.js. JSON проверяется на валидность.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              edits: { type: 'array', items: { type: 'object', properties: { old: { type: 'string' }, new: { type: 'string' }, all: { type: 'boolean' } }, required: ['old', 'new'] } },
            },
            required: ['path', 'edits'],
          },
        },
        message: { type: 'string', description: 'что сделано, по-русски, коротко — попадёт в историю правок' },
      },
      required: ['files', 'message'],
    },
  },
  {
    name: 'write_file',
    description: 'Создать текстовый файл или заменить его целиком (например, новая страница). Существующий файл заменяется только с overwrite: true — для правок лучше edit_files.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' }, message: { type: 'string' }, overwrite: { type: 'boolean', default: false } },
      required: ['path', 'content', 'message'],
    },
  },
  {
    name: 'delete_file',
    description: 'Удалить файл из репозитория (текстовый или медиа). Требует confirm_path, равный path. Переспроси пользователя.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, confirm_path: { type: 'string' } }, required: ['path', 'confirm_path'] },
  },
  {
    name: 'file_history',
    description: 'Последние коммиты, менявшие файл: кто, когда, что.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'integer', default: 8 } }, required: ['path'] },
  },
  {
    name: 'revert_file',
    description: 'Вернуть файл к версии до коммита commit (sha из file_history; по умолчанию — до последнего коммита, менявшего файл). Если в том коммите файла не было — файл удалится.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, commit: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'site_status',
    description: 'Последние коммиты в main и статус сборки сайта: дошли ли правки до сайта.',
    inputSchema: { type: 'object', properties: {} },
  },
];

// ---------- HTTP ----------

export default {
  async fetch(req, env, execution) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });
    if (url.pathname === '/' || url.pathname === '/health') return text('median MCP: ok');
    if (url.pathname.startsWith('/auth') || url.pathname === '/callback') return oauth(url, req, env);
    if (url.pathname === '/gh' || url.pathname.startsWith('/gh/')) return ghProxy(url, req, env);
    if (url.pathname === '/form' && req.method === 'HEAD' && req.headers.has('X-Guest-Check')) return checkRegistration(req, env);
    if (url.pathname === '/form') return formMail(req, env, execution);
    const who = await authorized(url, req, env);
    if (who === null) return text('not found', 404);
    if (req.method === 'GET') return text('MCP: POST JSON-RPC here', 405, { Allow: 'POST' });
    if (req.method === 'DELETE') return new Response(null, { status: 204, headers: cors() });
    if (req.method !== 'POST') return text('method not allowed', 405);

    let body;
    try { body = await req.json(); } catch { return json(rpcError(null, -32700, 'Parse error'), 400); }
    const ctx = { env, who, gh: github(env, who) };
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(m => handle(m, ctx)))).filter(Boolean);
      return out.length ? json(out) : new Response(null, { status: 202, headers: cors() });
    }
    const res = await handle(body, ctx);
    return res ? json(res) : new Response(null, { status: 202, headers: cors() });
  },
};

// ---------- формы сайта → письмо на hello@median.agency (Руслан 24.11: «со всех трёх форм слать на почту») ----------
// POST /form, JSON { form, subject, fields: [[подпись, значение], …], reply_to, page, website (ловушка для ботов) }.
// Получатели — админка → Настройки → «Заявки с форм» (content/settings/forms.json). Письмо уходит по SMTP с ящика info@median.agency (Gmail / Google Workspace): секреты воркера SMTP_USER, SMTP_PASS (пароль приложения Google), адреса и сервер — [vars] в wrangler.toml.
// Ответ { ok: true } или { ok: false, error } — сайт при ошибке открывает письмо в почтовой программе посетителя.
const FORM_ORIGINS = /^https:\/\/((www\.)?median\.agency|nazyrovruslan\.github\.io)$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const FORM_KINDS = { brief: 'Заявка с сайта', vacancy: 'Отклик на вакансию', event: 'Регистрация на мероприятие' };
const formHits = new Map(); // ip → время последних отправок (в пределах одного экземпляра воркера)
async function formMail(req, env, execution) {
  if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
  const origin = req.headers.get('Origin') || '';
  if (origin && !FORM_ORIGINS.test(origin)) return json({ ok: false, error: 'origin' }, 403);
  if (!env.SMTP_USER || !env.SMTP_PASS) return json({ ok: false, error: 'not configured' }, 503);
  const raw = await req.text();
  if (raw.length > 30000) return json({ ok: false, error: 'too large' }, 413);
  let d; try { d = JSON.parse(raw); } catch { return json({ ok: false, error: 'bad json' }, 400); }
  if (d.website) return json({ ok: true }); // бот заполнил скрытое поле — делаем вид, что всё хорошо
  const ip = req.headers.get('CF-Connecting-IP') || '', now = Date.now();
  const hits = (formHits.get(ip) || []).filter(t => now - t < 600000);
  if (hits.length >= 8) return json({ ok: false, error: 'rate' }, 429);
  hits.push(now); formHits.set(ip, hits);
  const one = (v, n) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, n);
  const fields = (Array.isArray(d.fields) ? d.fields : []).slice(0, 30)
    .map(f => [one(f && f[0], 80), String((f && f[1]) ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 5000)]).filter(f => f[0] && f[1]);
  if (!fields.length) return json({ ok: false, error: 'empty' }, 400);
  if (d.form === 'event') queueRegistration(execution, env, origin, d, fields);
  const kind = FORM_KINDS[d.form] || 'Форма сайта';
  const subject = one(d.subject, 160) || kind;
  const replyTo = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(one(d.reply_to, 200)) ? one(d.reply_to, 200) : '';
  const body = [...fields.map(([k, v]) => v.includes('\n') ? `${k}:\n${v}` : `${k}: ${v}`), '',
    `Форма: ${kind}`, d.page && `Страница: ${one(d.page, 500)}`, `Время: ${new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} (МСК)`,
    ip && `IP: ${ip}`].filter(x => typeof x === 'string').join('\n');
  const to = await formsTo(env);
  try {
    await withTimeout(smtpSend(env, { subject, body, replyTo, to }), 20000);
    return json({ ok: true });
  } catch (e) {
    console.error('form mail', e && e.message);
    return json({ ok: false, error: 'mail', to: to.join(',') }, 502); // сайт откроет письмо на этот адрес в почте посетителя
  }
}
// получатели — из админки (Настройки → «Заявки с форм», content/settings/forms.json), кэш на минуту; не прочиталось — MAIL_TO из wrangler.toml
let formsCache = { at: 0, to: null };
const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
async function formsTo(env) {
  const parse = s => String(s || '').split(/[,;\s]+/).map(x => x.trim()).filter(x => EMAIL_RE.test(x)).slice(0, 10);
  const fallback = parse(env.MAIL_TO).length ? parse(env.MAIL_TO) : ['hello@median.agency'];
  if (formsCache.to && Date.now() - formsCache.at < 60000) return formsCache.to;
  try {
    const raw = env.GH_TOKEN ? await withTimeout(github(env).getRaw(SETTINGS.forms), 5000) : null;
    const to = raw ? parse(JSON.parse(raw).to) : [];
    formsCache = { at: Date.now(), to: to.length ? to : fallback };
  } catch (e) {
    console.error('forms settings', e && e.message);
    return formsCache.to || fallback;
  }
  return formsCache.to;
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('SMTP: нет ответа')), ms))]);
const b64 = s => { const b = new TextEncoder().encode(s); let x = ''; for (let i = 0; i < b.length; i++) x += String.fromCharCode(b[i]); return btoa(x); };
// заголовок с кириллицей: кусками по 20 символов, каждый — =?UTF-8?B?…?=
const mimeWord = s => /^[\x20-\x7e]*$/.test(s) ? s : (s.match(/[\s\S]{1,20}/gu) || ['']).map(c => `=?UTF-8?B?${b64(c)}?=`).join('\r\n ');
async function smtpSend(env, { subject, body, replyTo, to }) {
  const host = env.SMTP_HOST || 'smtp.gmail.com', port = Number(env.SMTP_PORT || 465);
  const from = env.MAIL_FROM || env.SMTP_USER;
  const sock = connect({ hostname: host, port }, { secureTransport: 'on' });
  const w = sock.writable.getWriter(), r = sock.readable.getReader(), enc = new TextEncoder(), dec = new TextDecoder();
  let buf = '';
  const reply = async () => {
    for (;;) {
      const lines = buf.split('\r\n');
      for (let i = 0; i < lines.length - 1; i++) if (/^\d{3}(?: |$)/.test(lines[i])) {
        buf = lines.slice(i + 1).join('\r\n');
        return { code: Number(lines[i].slice(0, 3)), text: lines.slice(0, i + 1).join(' | ') };
      }
      const { value, done } = await r.read();
      if (done) throw new Error('SMTP: соединение закрыто');
      buf += dec.decode(value, { stream: true });
    }
  };
  const step = async (line, ok) => {
    if (line !== null) await w.write(enc.encode(line + '\r\n'));
    const res = await reply();
    if (!ok.includes(res.code)) throw new Error(`SMTP ${res.text}`);
  };
  try {
    await step(null, [220]);
    await step('EHLO median.agency', [250]);
    await step('AUTH LOGIN', [334]);
    await step(btoa(env.SMTP_USER), [334]);
    await step(b64(String(env.SMTP_PASS).replace(/\s+/g, '')), [235]); // пароль приложения Google показывают с пробелами — они не нужны
    await step(`MAIL FROM:<${from}>`, [250]);
    for (const t of to) await step(`RCPT TO:<${t}>`, [250, 251]);
    await step('DATA', [354]);
    const msg = [
      `From: ${mimeWord('Сайт median.agency')} <${from}>`,
      `To: ${to.map(t => `<${t}>`).join(', ')}`,
      replyTo ? `Reply-To: <${replyTo}>` : null,
      `Subject: ${mimeWord(subject)}`,
      `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: <${crypto.randomUUID()}@median.agency>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      b64(body).replace(/.{1,76}/g, '$&\r\n').trimEnd(),
    ].filter(x => x !== null).join('\r\n');
    await step(msg + '\r\n.', [250]);
    try { await w.write(enc.encode('QUIT\r\n')); } catch {}
  } finally {
    try { await sock.close(); } catch {}
  }
}

// ---------- вход в /admin через GitHub (OAuth для Sveltia CMS) ----------
// admin/config.yml: backend.base_url = этот воркер, auth_endpoint = auth. Нужны секреты воркера OAUTH_CLIENT_ID и OAUTH_CLIENT_SECRET
// (GitHub OAuth App, callback https://median-mcp.nazyrov-ruslan.workers.dev/callback; ставит mcp.yml из одноимённых секретов репозитория).
// Пока их нет — /auth/ready отвечает 404, и admin/index.html прячет кнопку «Войти через GitHub».
const ADMIN_ORIGINS = ['https://median.agency', 'https://www.median.agency', 'https://nazyrovruslan.github.io'];
async function oauth(url, req, env) {
  const ready = !!(env.OAUTH_CLIENT_ID && env.OAUTH_CLIENT_SECRET);
  if (url.pathname === '/auth/ready') return text(ready ? 'ok' : 'no', ready ? 200 : 404);
  if (!ready) return text('Вход через GitHub ещё не настроен', 404);
  if (url.pathname === '/auth' || url.pathname === '/auth/') {
    const state = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
    const q = new URLSearchParams({ client_id: env.OAUTH_CLIENT_ID, redirect_uri: url.origin + '/callback', scope: url.searchParams.get('scope') || 'repo', state });
    return new Response(null, { status: 302, headers: { Location: 'https://github.com/login/oauth/authorize?' + q, 'Set-Cookie': `mstate=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600` } });
  }
  if (url.pathname === '/callback') {
    const cookie = (req.headers.get('cookie') || '').match(/(?:^|;\s*)mstate=([0-9a-f]+)/);
    let msg;
    if (!cookie || cookie[1] !== url.searchParams.get('state')) msg = 'error:' + JSON.stringify({ message: 'Вход устарел, попробуйте ещё раз' });
    else {
      const r = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'median-mcp' },
        body: JSON.stringify({ client_id: env.OAUTH_CLIENT_ID, client_secret: env.OAUTH_CLIENT_SECRET, code: url.searchParams.get('code') || '' }),
      });
      const d = await r.json().catch(() => ({}));
      msg = d.access_token ? 'success:' + JSON.stringify({ token: d.access_token, provider: 'github' }) : 'error:' + JSON.stringify({ message: d.error_description || d.error || 'GitHub не выдал токен' });
    }
    // протокол Decap/Sveltia: окно сообщает «authorizing», админка отвечает, окно присылает токен на её адрес (только нашим доменам)
    const page = `<!doctype html><meta charset="utf-8"><title>Вход</title><p style="font:16px system-ui;padding:24px">Входим в админку…</p><script>
(function(){var M=${JSON.stringify('authorization:github:' + msg)},O=${JSON.stringify(ADMIN_ORIGINS)};
window.addEventListener('message',function(e){if(O.indexOf(e.origin)<0)return;window.opener.postMessage(M,e.origin);setTimeout(function(){window.close()},300)});
if(window.opener)window.opener.postMessage('authorizing:github','*');else document.body.textContent='Откройте вход из админки.';})();
<\/script>`;
    return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'Set-Cookie': 'mstate=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax' } });
  }
  return text('not found', 404);
}

// ---------- вход в /admin без своего GitHub: прокси GitHub API ----------
// admin/config.yml: backend.api_root = <воркер>/gh. Коллега входит «по токену», вставляя личный ключ из /admin/mcp.html
// (тот же, что в его ссылке на MCP; хэш — в mcp/users.json). Воркер подменяет ключ на GH_TOKEN и пересылает запрос в api.github.com.
// Настоящие GitHub-токены (Руслан, вход через GitHub) идут как есть. Коллегам нельзя менять .github/ и mcp/ (список доступа, сам воркер).
const GH_TOKEN_RE = /^(gh[pousr]_|github_pat_)/;
async function ghProxy(url, req, env) {
  const given = (req.headers.get('authorization') || '').replace(/^(token|bearer)\s+/i, '').trim();
  let token = given, who = null;
  if (given && !GH_TOKEN_RE.test(given)) {
    who = env.MCP_SECRET && safeEqual(given, env.MCP_SECRET) ? 'владелец' : null;
    if (who === null) {
      const hash = await sha256hex(given);
      const u = (await mcpUsers(env)).find(u => u && u.on !== false && typeof u.hash === 'string' && safeEqual(u.hash, hash));
      if (!u) return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401, headers: { 'content-type': 'application/json', ...cors() } });
      who = String(u.name || 'коллега').slice(0, 40);
    }
    token = env.GH_TOKEN;
  }
  let path = url.pathname.replace(/^\/gh(\/api\/v3)?/, '') || '/';
  if (/\/graphql$/.test(path)) path = '/graphql';
  let body = ['GET', 'HEAD'].includes(req.method) ? undefined : await req.text();
  if (who !== null && body) {
    if (who !== 'владелец' && (/"(path|filePath)"\s*:\s*"\/?(\.github|mcp)\//.test(body) || /\/contents\/(\.github|mcp)\//.test(path)))
      return new Response(JSON.stringify({ message: 'Эти файлы может менять только владелец' }), { status: 403, headers: { 'content-type': 'application/json', ...cors() } });
    // подпись в истории правок: к сообщению коммита добавляется имя коллеги
    try {
      const j = JSON.parse(body), tag = who === 'владелец' ? '' : ` (${who})`;
      if (typeof j.message === 'string' && /\/git\/commits$|\/contents\//.test(path)) j.message += tag;
      const m = j.variables?.input?.message;
      if (m && typeof m.headline === 'string') m.headline += tag;
      body = JSON.stringify(j);
    } catch {}
  }
  const h = { Accept: req.headers.get('accept') || 'application/vnd.github+json', 'User-Agent': 'median-admin-proxy' };
  if (token) h.Authorization = 'Bearer ' + token;
  if (req.headers.get('content-type')) h['Content-Type'] = req.headers.get('content-type');
  for (const k of ['If-None-Match', 'X-GitHub-Api-Version']) if (req.headers.get(k)) h[k] = req.headers.get(k);
  const r = await fetch('https://api.github.com' + path + url.search, { method: req.method, headers: h, body });
  const out = new Headers(r.headers);
  for (const [k, v] of Object.entries(cors())) out.set(k, v);
  out.delete('content-encoding'); out.delete('content-length');
  // в админке показываем имя коллеги, а не владельца токена
  if (who !== null && path === '/user' && r.ok) {
    const u = await r.json();
    return new Response(JSON.stringify({ ...u, name: who === 'владелец' ? u.name : who }), { status: 200, headers: out });
  }
  return new Response(r.body, { status: r.status, headers: out });
}

// Кто пришёл: '' — владелец (MCP_SECRET), имя — коллега из mcp/users.json (личные ссылки, выдаются в /admin/mcp.html), null — чужой.
async function authorized(url, req, env) {
  const m = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  let given = '';
  try { given = m ? decodeURIComponent(m[1]) : url.pathname.replace(/\/$/, '') === '/mcp' ? bearer || url.searchParams.get('key') || '' : ''; } catch { return null; }
  if (!given) return null;
  if (env.MCP_SECRET && safeEqual(given, env.MCP_SECRET)) return '';
  const hash = await sha256hex(given);
  const user = (await mcpUsers(env)).find(u => u && u.on !== false && typeof u.hash === 'string' && safeEqual(u.hash, hash));
  return user ? String(user.name || 'коллега').slice(0, 40) : null;
}

// Список коллег (хэши ключей, не сами ключи) — mcp/users.json в репозитории; держим в памяти воркера минуту,
// чтобы отключение в админке срабатывало быстро, а каждый запрос не ходил в GitHub.
let usersCache = { at: 0, list: [] };
async function mcpUsers(env) {
  if (Date.now() - usersCache.at < 60_000) return usersCache.list;
  try {
    const raw = await github(env).getRaw('mcp/users.json');
    const list = raw ? JSON.parse(raw) : [];
    usersCache = { at: Date.now(), list: Array.isArray(list) ? list : list.users || [] };
  } catch {
    usersCache.at = Date.now() - 50_000; // GitHub не ответил — повторим через 10 с, пока работаем по старому списку
  }
  return usersCache.list;
}

async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const cors = () => ({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, If-None-Match, X-GitHub-Api-Version, *', 'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS', 'Access-Control-Expose-Headers': '*', 'Access-Control-Max-Age': '86400' });
const text = (s, status = 200, h = {}) => new Response(s, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...cors(), ...h } });
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...cors() } });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

// ---------- JSON-RPC ----------

export async function handle(msg, ctx) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id ?? null, -32600, 'Invalid Request');
  const { id, method, params = {} } = msg;
  const isNotification = id === undefined;
  try {
    let result;
    switch (method) {
      case 'initialize':
        result = {
          protocolVersion: params.protocolVersion || PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'median-site', title: 'Сайт median.agency', version: '1.0.0' },
          instructions: INSTRUCTIONS,
        };
        break;
      case 'ping':
        result = {};
        break;
      case 'tools/list':
        result = { tools: TOOLS };
        break;
      case 'tools/call':
        result = await callTool(params.name, params.arguments || {}, ctx);
        break;
      default:
        if (method.startsWith('notifications/')) return null;
        return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`);
    }
    return isNotification ? null : { jsonrpc: '2.0', id, result };
  } catch (e) {
    return isNotification ? null : rpcError(id, -32603, String(e?.message || e));
  }
}

async function callTool(name, args, ctx) {
  const fn = HANDLERS[name];
  if (!fn) throw new Error(`Нет инструмента ${name}`);
  try {
    const out = await fn(args, ctx);
    return { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 2) }] };
  } catch (e) {
    // ошибки инструмента возвращаем модели как результат, чтобы она могла поправиться
    return { isError: true, content: [{ type: 'text', text: String(e?.message || e) }] };
  }
}

// ---------- инструменты ----------

const HANDLERS = {
  async list_items({ collection }, { gh }) {
    const c = coll(collection);
    const files = await gh.readDir(c.dir);
    return files
      .map(f => {
        const d = safeParse(f.text) || {};
        const row = { id: d.id || f.name.replace(/\.json$/, ''), order: d.order, name: d.name };
        if (collection === 'cases') Object.assign(row, { kind: d.kind || 'project', sub: d.sub, year: d.year, hide: !!d.hide, url: SITE + row.id });
        else Object.assign(row, { on: d.on !== false, url: SITE + 'vacancy-' + row.id });
        return row;
      })
      .sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9));
  },

  async get_item({ collection, id }, { gh }) {
    const f = await gh.getFile(itemPath(collection, id));
    if (!f) throw new Error(`Не найдено: ${collection}/${id}`);
    return f.text;
  },

  async get_schema({ collection }, { gh }) {
    const f = await gh.getFile('admin/config.yml');
    const cfg = f.text;
    if (collection === 'settings') return yamlSection(cfg, 'settings').replace(/\n {6}- name: kp\n[\s\S]*$/, '\n') + '\n# настройки КП в MCP не правятся';
    const parts = collection === 'series' ? ['series', 'cases'] : [collection];
    const head = collection === 'series' ? '# Серия проектов. Поля с *cf_… описаны якорями &cf_… в секции cases (ниже).\n' : '';
    return head + parts.map(p => yamlSection(cfg, p)).join('\n');
  },

  async create_item({ collection, id, data }, { gh }) {
    const path = itemPath(collection, id);
    if (await gh.getFile(path)) throw new Error(`${collection}/${id} уже есть — используйте update_item или другой id`);
    const rec = normalize(collection, id, { ...data });
    await gh.putText(path, serialize(rec), `MCP: создан ${collection} ${id}`);
    return { ok: true, path, url: pageUrl(collection, id), note: 'Сайт обновится через 2–4 минуты (site_status).' };
  },

  async update_item({ collection, id, patch, replace = false }, { gh }) {
    const path = itemPath(collection, id);
    const f = await gh.getFile(path);
    if (!f) throw new Error(`Не найдено: ${collection}/${id}`);
    const cur = JSON.parse(f.text);
    const next = normalize(collection, id, replace ? { ...patch } : merge(cur, patch));
    const out = serialize(next);
    if (out === f.text) return { ok: true, unchanged: true };
    await gh.putText(path, out, `MCP: правка — ${collection} ${id}`, f.sha);
    return { ok: true, path, url: pageUrl(collection, id), changed: changedKeys(cur, next) };
  },

  async delete_item({ collection, id, confirm_id }, { gh }) {
    if (confirm_id !== id) throw new Error('confirm_id должен совпадать с id');
    const path = itemPath(collection, id);
    const f = await gh.getFile(path);
    if (!f) throw new Error(`Не найдено: ${collection}/${id}`);
    await gh.del(path, `MCP: удалён ${collection} ${id}`, f.sha);
    return { ok: true, deleted: path };
  },

  async get_settings({ name }, { gh }) {
    const f = await gh.getFile(settingsPath(name));
    return f ? f.text : '{}';
  },

  async update_settings({ name, patch, replace = false }, { gh }) {
    const path = settingsPath(name);
    const f = await gh.getFile(path);
    const cur = f ? JSON.parse(f.text) : {};
    const out = serialize(replace ? patch : merge(cur, patch));
    if (f && out === f.text) return { ok: true, unchanged: true };
    await gh.putText(path, out, `MCP: правка — settings ${name}`, f?.sha);
    return { ok: true, path };
  },

  async upload_media({ folder, filename, url, base64, overwrite = false }, { gh }) {
    const dir = MEDIA[folder];
    if (!dir) throw new Error(`Папка: ${Object.keys(MEDIA).join(', ')}`);
    let name = cleanName(filename);
    // фото кейсов, обложки вакансий и портреты на сайте — webp до 2400 px (как в /admin)
    const toWebp = /\.(jpe?g|png|webp|heic|heif)$/i.test(name) && PHOTO_FOLDERS.includes(folder);
    if (toWebp) name = name.replace(/\.\w+$/, '.webp');
    // видео (mov, hevc с iPhone, 4K…) пережимаются в mp4 h.264 в GitHub Actions — путь сразу с .mp4
    const toMp4 = /\.(mov|m4v|webm|avi|mkv|mp4)$/i.test(name) && folder === 'video';
    if (toMp4) name = name.replace(/\.\w+$/, '.mp4');
    const path = `${dir}/${name}`;
    const old = await gh.meta(path);
    if (old && !overwrite) throw new Error(`${path} уже есть — другое имя или overwrite: true`);
    if (base64) {
      // небольшие файлы (svg, маленькие картинки) — сразу коммитом
      const bytes = b64ToBytes(base64.replace(/^data:[^,]+,/, ''));
      if (bytes.length > 1024 * 1024) throw new Error('base64 больше 1 МБ — дайте ссылку (url)');
      if (toWebp || toMp4) throw new Error('Фото и видео через base64 не сжимаются — дайте ссылку (url) или загрузите в /admin');
      await gh.putBytes(path, bytes, `MCP: загружен файл ${path}`, old?.sha);
      return { ok: true, path, size: bytes.length };
    }
    if (!/^https:\/\//.test(url || '')) throw new Error('Нужен url (https) или base64');
    // скачивание, сжатие и коммит — в GitHub Actions (.github/workflows/media.yml): там нет лимитов воркера и есть ffmpeg
    await gh.dispatch('media.yml', { url, path });
    return {
      ok: true,
      path,
      queued: true,
      note: 'Файл скачивается и сжимается в GitHub Actions, в репозитории появится через ~1 минуту, после чего сайт пересоберётся сам. Путь можно сразу вписывать в JSON. Если не появился — site_status покажет ошибку загрузки.',
    };
  },

  async crop_media({ path, x = 0, y = 0, w = 1, h = 1, t0, t1 }, { gh }) {
    const src = String(path || '').replace(/^\//, '');
    if (!/^media\/[\w\/.-]+\.(webp|jpe?g|png|mp4)$/i.test(src) || src.includes('..')) throw new Error('Путь вида media/cases/имя.webp или media/video/имя.mp4');
    if (!(await gh.meta(src))) throw new Error(`${src} нет в репозитории`);
    for (const v of [x, y, w, h]) if (typeof v !== 'number' || v < 0 || v > 1) throw new Error('x, y, w, h — доли кадра от 0 до 1');
    if (x + w > 1.0001 || y + h > 1.0001) throw new Error('Рамка выходит за кадр: x + w и y + h не больше 1');
    const job = { src, x, y, w, h, ...(t0 != null ? { t0 } : {}), ...(t1 != null ? { t1 } : {}), at: new Date().toISOString() };
    const file = `content/crops/${Date.now()}-${src.split('/').pop().replace(/[^\w.-]+/g, '_')}.json`;
    await gh.putText(file, JSON.stringify(job, null, 2) + '\n', `MCP: кадрирование ${src}`);
    return { ok: true, path: src, queued: true, note: 'Файл перережется при сборке сайта через 2–4 минуты, путь прежний. Проверить — site_status.' };
  },

  async list_media({ folder, prefix = '' }, { gh }) {
    const dir = MEDIA[folder];
    if (!dir) throw new Error(`Папка: ${Object.keys(MEDIA).join(', ')}`);
    const list = await gh.api(`/contents/${dir}?ref=${BRANCH}`);
    return list.filter(f => f.type === 'file' && f.name.startsWith(prefix)).map(f => ({ path: f.path, size: f.size }));
  },

  async find_text({ query, paths, regex = false }, { gh }) {
    if (!query) throw new Error('Пустой запрос');
    const list = (paths?.length ? paths : DEFAULT_SEARCH).map(cleanPath);
    if (list.length > 12) throw new Error('Не больше 12 файлов за раз');
    const re = regex ? new RegExp(query, 'i') : null;
    const q = query.toLowerCase();
    const out = [];
    for (const path of list) {
      const text = await gh.getRaw(path);
      if (text === null) { out.push(`${path}: нет файла`); continue; }
      const lines = text.split('\n');
      let n = 0;
      for (let i = 0; i < lines.length && n < 40; i++) {
        if (re ? re.test(lines[i]) : lines[i].toLowerCase().includes(q)) {
          out.push(`${path}:${i + 1}: ${clip(lines[i].trim(), 300)}`);
          n++;
        }
      }
      if (n === 40) out.push(`${path}: … больше 40 совпадений, уточните запрос`);
    }
    return out.length ? out.join('\n') : 'Не найдено';
  },

  async read_file({ path, from, to }, { gh }) {
    path = cleanPath(path);
    if (!FILE_EXT.test(path)) {
      const m = await gh.meta(path);
      if (!m) throw new Error(`Нет файла ${path}`);
      return `${path}: бинарный файл (${m.size} байт) — смотреть на сайте`;
    }
    const text = await gh.getRaw(path);
    if (text === null) throw new Error(`Нет файла ${path}`);
    const lines = text.split('\n');
    const a = Math.max(1, from || 1);
    const b = Math.min(lines.length, to || a + 399);
    const body = lines.slice(a - 1, b).map((l, i) => `${String(a + i).padStart(5)}  ${l}`).join('\n');
    return `${path} — строки ${a}–${b} из ${lines.length}${b < lines.length ? ' (дальше — from: ' + (b + 1) + ')' : ''}\n${body}`;
  },

  async list_files({ dir = '' }, { gh }) {
    dir = dir ? cleanPath(dir) : '';
    const list = await gh.api(`/contents/${dir}?ref=${BRANCH}`);
    if (!Array.isArray(list)) throw new Error(`${dir} — файл, а не папка`);
    return list.map(f => (f.type === 'dir' ? f.path + '/' : `${f.path}  ${f.size} Б`)).join('\n');
  },

  async edit_files({ files, message }, { gh }) {
    if (!files?.length) throw new Error('Нет файлов');
    if (!message) throw new Error('Нужно message — что сделано');
    return gh.commit(async read => {
      const changes = [];
      for (const { path: p, edits } of files) {
        const path = writablePath(p);
        const cur = await read(path);
        if (cur === null) throw new Error(`Нет файла ${path} — новый файл создаёт write_file`);
        let text = cur;
        for (const [i, e] of (edits || []).entries()) {
          if (!e.old) throw new Error(`${path}, правка ${i + 1}: пустой old`);
          const n = text.split(e.old).length - 1;
          if (!n) throw new Error(`${path}, правка ${i + 1}: фрагмент не найден — перечитайте файл (read_file) и скопируйте точно, без номеров строк`);
          if (n > 1 && !e.all) throw new Error(`${path}, правка ${i + 1}: фрагмент встречается ${n} раз — возьмите длиннее или all: true`);
          text = e.all ? text.split(e.old).join(e.new) : text.replace(e.old, () => e.new);
        }
        checkText(path, text);
        if (text !== cur) changes.push({ path, content: text });
      }
      return { changes, message: `MCP: ${message}` };
    });
  },

  async write_file({ path, content, message, overwrite = false }, { gh }) {
    path = writablePath(path);
    if (typeof content !== 'string') throw new Error('content — текст');
    checkText(path, content);
    return gh.commit(async read => {
      const cur = await read(path);
      if (cur !== null && !overwrite) throw new Error(`${path} уже есть — edit_files или overwrite: true`);
      return { changes: cur === content ? [] : [{ path, content }], message: `MCP: ${message || (cur === null ? 'создан ' : 'перезаписан ') + path}` };
    });
  },

  async delete_file({ path, confirm_path }, { gh }) {
    path = cleanPath(path);
    if (confirm_path !== path) throw new Error('confirm_path должен совпадать с path');
    denyCheck(path);
    if (/^content\/(cases|vacancies)\//.test(path)) throw new Error('Кейсы и вакансии удаляет delete_item');
    return gh.commit(async (read, exists) => {
      if (!(await exists(path))) throw new Error(`Нет файла ${path}`);
      return { changes: [{ path, content: null }], message: `MCP: удалён файл ${path}` };
    });
  },

  async file_history({ path, limit = 8 }, { gh }) {
    path = cleanPath(path);
    const list = await gh.api(`/commits?sha=${BRANCH}&path=${encodeURIComponent(path)}&per_page=${Math.min(30, limit)}`);
    return list.map(c => ({ commit: c.sha.slice(0, 7), date: c.commit.author.date, author: c.commit.author.name, message: c.commit.message.split('\n')[0] }));
  },

  async revert_file({ path, commit }, { gh }) {
    path = writablePath(path);
    let sha = commit;
    if (!sha) {
      const [last] = await gh.api(`/commits?sha=${BRANCH}&path=${encodeURIComponent(path)}&per_page=1`);
      if (!last) throw new Error(`У ${path} нет истории`);
      sha = last.sha;
    }
    const c = await gh.api(`/commits/${sha}`);
    const parent = c.parents?.[0]?.sha;
    if (!parent) throw new Error('У коммита нет родителя');
    const old = await gh.getRaw(path, parent);
    return gh.commit(async read => {
      const cur = await read(path);
      const next = old;
      if (cur === next) return { changes: [], message: '' };
      return { changes: [{ path, content: next }], message: `MCP: откат ${path} к версии до ${sha.slice(0, 7)}` };
    });
  },

  async site_status(_, { gh }) {
    const commits = await gh.api(`/commits?sha=${BRANCH}&per_page=6`);
    const runs = async wf => {
      try {
        const r = await gh.api(`/actions/workflows/${wf}/runs?per_page=4`);
        return r.workflow_runs.map(w => ({ status: w.status, result: w.conclusion, title: w.display_title, started: w.created_at, url: w.html_url }));
      } catch (e) {
        return [{ note: 'Нет доступа к Actions у токена (нужно Actions: read and write)' }];
      }
    };
    return {
      site: SITE,
      commits: commits.map(c => ({ sha: c.sha.slice(0, 7), date: c.commit.author.date, message: c.commit.message.split('\n')[0] })),
      builds: await runs('pages.yml'),
      uploads: await runs('media.yml'),
      hint: 'Сборка с [skip ci] — это бот сохранил сгенерированные файлы. Правка на сайте, когда сборка её коммита completed/success.',
    };
  },
};

// ---------- файлы ----------

const DEFAULT_SEARCH = ['index.html', 'js/main.js', 'css/style.css', '404.html', 'privacy.html', 'consent.html'];
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);

function cleanPath(p) {
  const s = String(p || '').trim().replace(/^\/+/, '').replace(/^median-site\//, '');
  if (!s || s.split('/').some(x => x === '..' || x === '.')) throw new Error('Путь относительно корня репозитория, например index.html или css/style.css');
  return s;
}

function denyCheck(path) {
  for (const [re, why] of FILE_DENY) if (re.test(path)) throw new Error(`${path}: через MCP не правится — ${why}`);
}

function writablePath(p) {
  const path = cleanPath(p);
  denyCheck(path);
  if (!FILE_EXT.test(path)) throw new Error(`${path}: правятся только текстовые файлы (html, css, js, json, md, yml, svg, txt, xml); фото и видео — upload_media`);
  return path;
}

function checkText(path, text) {
  if (/\.json$/i.test(path)) {
    try { JSON.parse(text); } catch (e) { throw new Error(`${path}: после правки JSON невалиден — ${e.message}`); }
  }
  if (text.length > 900 * 1024) throw new Error(`${path}: файл больше 900 КБ`);
}

// ---------- данные ----------

function coll(collection) {
  const c = COLLECTIONS[collection];
  if (!c) throw new Error(`Коллекция: ${Object.keys(COLLECTIONS).join(', ')} (КП через MCP не правятся)`);
  return c;
}

function itemPath(collection, id) {
  const c = coll(collection);
  if (!ID_RE.test(id || '')) throw new Error('id: только латиница в нижнем регистре, цифры и дефис');
  return `${c.dir}/${id}.json`;
}

const settingsPath = name => SETTINGS[name] || (() => { throw new Error(`Настройки: ${Object.keys(SETTINGS).join(', ')}`); })();
const pageUrl = (collection, id) => SITE + (collection === 'vacancies' ? 'vacancy-' : '') + id;

function normalize(collection, id, d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('data должен быть объектом');
  if (d.id && d.id !== id) throw new Error(`id в data (${d.id}) не совпадает с ${id}; переименование — создать новый и удалить старый`);
  if (!d.name) throw new Error('Нужно поле name');
  if (d.order !== undefined && typeof d.order !== 'number') d.order = Number(d.order);
  if (d.order !== undefined && !Number.isFinite(d.order)) throw new Error('order — число');
  // id и kind — в начале, как пишет админка
  const head = { order: d.order, id };
  if (collection === 'cases') {
    const kind = d.kind || 'project';
    if (!['project', 'series'].includes(kind)) throw new Error('kind: project или series');
    head.kind = kind;
  }
  const out = { ...head, ...d, id };
  if (out.order === undefined) delete out.order;
  if (collection === 'cases') out.kind = head.kind;
  return out;
}

function merge(a, b) {
  if (!isObj(a) || !isObj(b)) return b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (v === null) delete out[k];
    else out[k] = isObj(v) && isObj(a[k]) ? merge(a[k], v) : v;
  }
  return out;
}

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const serialize = o => JSON.stringify(o, null, 2) + '\n';
const safeParse = s => { try { return JSON.parse(s); } catch { return null; } };
const changedKeys = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => JSON.stringify(a[k]) !== JSON.stringify(b[k]));

// секция коллекции из admin/config.yml: от «  - name: X» до следующей коллекции
export function yamlSection(cfg, name) {
  const lines = cfg.split('\n');
  const start = lines.findIndex(l => l === `  - name: ${name}`);
  if (start < 0) return '';
  let end = lines.findIndex((l, i) => i > start && /^ {2}- name: /.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start, end).join('\n');
}

function cleanName(s) {
  const n = String(s || '').trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9._-]/g, '');
  if (!/^[a-z0-9][a-z0-9._-]*\.[a-z0-9]{2,5}$/.test(n)) throw new Error('filename: латиница, цифры, дефис и расширение, например southhub-2026-1.jpg');
  return n;
}

// ---------- GitHub ----------

function github(env, who = '') {
  // в истории правок видно, кто из коллег правил: «MCP (Арина): …»
  const sign = msg => (who && typeof msg === 'string' ? msg.replace(/^MCP:/, `MCP (${who}):`) : msg);
  const base = `https://api.github.com/repos/${REPO}`;
  const headers = {
    authorization: `Bearer ${env.GH_TOKEN}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'median-mcp',
  };
  const api = async (p, init = {}) => {
    const r = await fetch(p.startsWith('http') ? p : base + p, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    if (r.status === 404) return null;
    const body = await r.text();
    if (!r.ok) throw new Error(`GitHub ${r.status}: ${body.slice(0, 300)}`);
    return body ? JSON.parse(body) : {};
  };
  const enc = p => p.split('/').map(encodeURIComponent).join('/');
  const meta = async (path, ref = BRANCH) => {
    const m = await api(`/contents/${enc(path)}?ref=${ref}`);
    return m && !Array.isArray(m) ? m : null;
  };
  const getFile = async (path, ref) => {
    const m = await meta(path, ref);
    if (!m) return null;
    // больше 1 МБ contents API отдаёт без содержимого — тогда через blob
    const b64 = m.content || (await api(`/git/blobs/${m.sha}`)).content;
    return { sha: m.sha, size: m.size, text: new TextDecoder().decode(b64ToBytes(b64)) };
  };
  // текст файла без base64 и JSON (дешевле по CPU воркера — важно для больших main.js и style.css)
  const getRaw = async (path, ref = BRANCH) => {
    const r = await fetch(`${base}/contents/${enc(path)}?ref=${ref}`, { headers: { ...headers, accept: 'application/vnd.github.raw' } });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return r.text();
  };
  // Один коммит из нескольких файлов (Git Data API). build(read, exists) читает файлы на текущей вершине main
  // и возвращает { changes: [{ path, content | null }], message }. Если main ушёл вперёд — пересобираем правку заново.
  const commit = async build => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const ref = await api(`/git/ref/heads/${BRANCH}`);
      const head = ref.object.sha;
      const read = path => getRaw(path, head);
      const exists = async path => !!(await meta(path, head));
      const { changes, message } = await build(read, exists);
      if (!changes.length) return { ok: true, unchanged: true };
      const base = await api(`/git/commits/${head}`);
      const tree = await api('/git/trees', {
        method: 'POST',
        body: JSON.stringify({
          base_tree: base.tree.sha,
          tree: changes.map(c => (c.content === null ? { path: c.path, mode: '100644', type: 'blob', sha: null } : { path: c.path, mode: '100644', type: 'blob', content: c.content })),
        }),
      });
      const next = await api('/git/commits', { method: 'POST', body: JSON.stringify({ message: sign(message), tree: tree.sha, parents: [head] }) });
      try {
        await api(`/git/refs/heads/${BRANCH}`, { method: 'PATCH', body: JSON.stringify({ sha: next.sha, force: false }) });
        return { ok: true, commit: next.sha.slice(0, 7), files: changes.map(c => c.path + (c.content === null ? ' (удалён)' : '')), note: 'Сайт обновится через 2–4 минуты (site_status).' };
      } catch (e) {
        if (!/GitHub 422/.test(e.message)) throw e; // 422 — main ушёл вперёд, пробуем ещё раз
      }
    }
    throw new Error('main всё время меняется — попробуйте ещё раз через минуту');
  };
  const put = async (path, b64, message, sha) =>
    api(`/contents/${enc(path)}`, { method: 'PUT', body: JSON.stringify({ message: sign(message), content: b64, branch: BRANCH, ...(sha ? { sha } : {}) }) });
  return {
    api: async p => {
      const r = await api(p);
      if (r === null) throw new Error('GitHub 404: ' + p);
      return r;
    },
    meta,
    getFile,
    getRaw,
    commit,
    putText: (path, s, message, sha) => put(path, bytesToB64(new TextEncoder().encode(s)), message, sha),
    putBytes: (path, bytes, message, sha) => put(path, bytesToB64(bytes), message, sha),
    dispatch: (wf, inputs) => api(`/actions/workflows/${wf}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: BRANCH, inputs }) }),
    del: (path, message, sha) => api(`/contents/${enc(path)}`, { method: 'DELETE', body: JSON.stringify({ message: sign(message), sha, branch: BRANCH }) }),
    // вся папка одним запросом (GraphQL), чтобы не упереться в лимит подзапросов воркера
    readDir: async dir => {
      const [owner, name] = REPO.split('/');
      const query = `query($o:String!,$n:String!,$e:String!){repository(owner:$o,name:$n){object(expression:$e){...on Tree{entries{name type object{...on Blob{text}}}}}}}`;
      const r = await api('https://api.github.com/graphql', { method: 'POST', body: JSON.stringify({ query, variables: { o: owner, n: name, e: `${BRANCH}:${dir}` } }) });
      if (r?.errors) throw new Error('GitHub GraphQL: ' + JSON.stringify(r.errors).slice(0, 300));
      const entries = r?.data?.repository?.object?.entries || [];
      return entries.filter(e => e.type === 'blob' && e.name.endsWith('.json')).map(e => ({ name: e.name, text: e.object?.text || '' }));
    },
  };
}

function b64ToBytes(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
