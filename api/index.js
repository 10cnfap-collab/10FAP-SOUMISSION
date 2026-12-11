/**
 * API — Plateforme de soumission des résumés, 10ème Congrès National de la FAP
 * Fonction serverless Vercel (Node.js).
 *
 * Base de données : Upstash Redis (Vercel › Storage › Marketplace › Upstash for Redis)
 *   -> variables injectées automatiquement : KV_REST_API_URL / KV_REST_API_TOKEN
 *      (ou UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)
 * Administration : ADMIN_PASSWORD (obligatoire), SESSION_SECRET (recommandé)
 * E-mails : SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM  — ou RESEND_API_KEY + MAIL_FROM
 *
 * Toutes les requêtes : POST /api  { "fn": "<action>", "args": [...] }
 */
const crypto = require('crypto');
const { Redis } = require('@upstash/redis');
const nodemailer = require('nodemailer');

/* ---------------- Configuration ---------------- */
const DEFAULTS = {
  edition: '10ème Congrès National de la Fédération Algérienne de Pharmacie',
  short: '10ème Congrès FAP',
  themeGeneral: '',
  dates: '22 – 23 décembre 2026',
  lieu: 'Centre International de Conférences (CIC), Alger',
  submissionMode: 'auto',
  deadline: '2026-11-30T23:59',
  maxWords: 300,
  ackAuto: true,
  signature: 'Le Comité scientifique'
};
const PREFIX = 'FAP10-';
const NS = process.env.DB_PREFIX || 'fap10';
const K = {
  absSeq: `${NS}:abs:seq`, abs: `${NS}:abs`,
  msgSeq: `${NS}:msg:seq`, msg: `${NS}:msg`,
  log: `${NS}:log`, cfg: `${NS}:cfg`
};
const ABS_FIELDS = ['nom','prenom','email','tel','statut_pro','etablissement','wilaya','titre','type_travail',
  'thematique','mode','auteurs','affiliations','introduction','methodes','resultats','conclusion','motscles','conflits','engagements',
  'whatsapp','bourse','age','lettre'];
const OPTIONAL = ['engagements','whatsapp','bourse','age','lettre'];
const REQUIRED = ABS_FIELDS.filter(f => !OPTIONAL.includes(f));
function checkBourse(a, c) {
  const B = Object.assign({ enabled: true, lettreMax: 500 }, c.bourse || {});
  a.whatsapp = a.whatsapp === 'Oui' ? 'Oui' : a.whatsapp === 'Non' ? 'Non' : '';
  a.bourse = B.enabled && a.bourse === 'Oui' ? 'Oui' : 'Non';
  if (a.bourse === 'Oui') {
    const n = Number(a.age);
    if (!Number.isInteger(n) || n < 18 || n > 90) fail('Âge non valide pour la candidature à la bourse.');
    if (!a.lettre) fail('La lettre de motivation est obligatoire pour candidater à la bourse.');
    const w = words(a.lettre);
    if (w > B.lettreMax) fail(`La lettre de motivation dépasse ${B.lettreMax} mots (${w}).`);
  } else { a.lettre = ''; }
}
const STATUS_LABEL = { en_attente: 'En évaluation', revision: 'Révision demandée', orale: 'Accepté – Communication orale', poster: 'Accepté – Poster', refuse: 'Refusé' };
const ACK_FALLBACK = {
  subject: 'Accusé de réception {{ref}} – {{congres_court}}',
  body: 'Bonjour {{prenom}} {{nom}},\n\nNous accusons réception de votre résumé « {{titre}} », enregistré sous la référence {{ref}}.\n\nLe comité scientifique vous communiquera sa décision par e-mail.\n\nBien cordialement,'
};

/* ---------------- Helpers ---------------- */
class UserError extends Error {}
const fail = m => { throw new UserError(m); };
const clean = (s, max = 5000) => String(s == null ? '' : s).trim().slice(0, max);
const words = s => (String(s || '').trim().match(/\S+/g) || []).length;
const validEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(s));
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const nowIso = () => new Date().toISOString();
const pad = n => String(n).padStart(4, '0');

let _redis;
function db() {
  if (_redis) return _redis;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) fail('Base de données non configurée : connectez Upstash Redis au projet dans Vercel › Storage, puis redéployez.');
  _redis = new Redis({ url, token, automaticDeserialization: false });
  return _redis;
}
const parse = v => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch (e) { return null; } };
async function hAll(key) { const h = await db().hgetall(key); return h ? Object.values(h).map(parse).filter(Boolean) : []; }
async function hGet(key, id) { return parse(await db().hget(key, id)); }
async function hSet(key, id, obj) { await db().hset(key, { [id]: JSON.stringify(obj) }); }

async function settings() { return parse(await db().get(K.cfg)); }
async function cfg() { return Object.assign({}, DEFAULTS, (await settings()) || {}); }
const deadlineDate = c => new Date(String(c.deadline).length <= 16 ? c.deadline + ':00+01:00' : c.deadline);
const isOpen = c => c.submissionMode === 'open' ? true : c.submissionMode === 'closed' ? false : Date.now() <= deadlineDate(c).getTime();
const deadlineLabel = c => deadlineDate(c).toLocaleString('fr-FR', { timeZone: 'Africa/Algiers', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/* ---------------- Anti-abus ---------------- */
async function rateLimit(ctx, bucket, max, windowSec) {
  const key = `${NS}:rl:${bucket}:${ctx.ip}:${Math.floor(Date.now() / 1000 / windowSec)}`;
  const n = await db().incr(key);
  if (n === 1) await db().expire(key, windowSec + 5);
  if (n > max) fail('Trop de tentatives. Patientez quelques minutes avant de réessayer.');
}

/* ---------------- Authentification admin ---------------- */
const secret = () => process.env.SESSION_SECRET || ('fap10:' + (process.env.ADMIN_PASSWORD || ''));
const b64u = b => Buffer.from(b).toString('base64url');
const sign = p => crypto.createHmac('sha256', secret()).update(p).digest('base64url');
function makeToken() { const p = b64u(JSON.stringify({ exp: Date.now() + 8 * 3600e3 })); return p + '.' + sign(p); }
function auth(token) {
  const [p, s] = String(token || '').split('.');
  if (!p || !s) fail('Session expirée. Reconnectez-vous.');
  const a = Buffer.from(sign(p)), b = Buffer.from(s);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) fail('Session expirée. Reconnectez-vous.');
  const { exp } = JSON.parse(Buffer.from(p, 'base64url').toString());
  if (Date.now() > exp) fail('Session expirée. Reconnectez-vous.');
}

/* ---------------- E-mails ---------------- */
let _smtp;
const mailReady = () => !!((process.env.RESEND_API_KEY && process.env.MAIL_FROM) || (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS));
function fill(text, a, c) {
  const v = { prenom: a.prenom, nom: a.nom, ref: a.ref, titre: a.titre, thematique: a.thematique, mode_souhaite: a.mode,
    decision: STATUS_LABEL[a.decision] || '', commentaire: a.commentaire || '', congres: c.edition, congres_court: c.short,
    dates: c.dates, lieu: c.lieu, theme_general: c.themeGeneral || '', date_limite: deadlineLabel(c) };
  return String(text || '').replace(/\{\{(\w+)\}\}/g, (m, k) => (k in v ? String(v[k] == null ? '' : v[k]) : m));
}
function frame(bodyText, c, siteUrl) {
  const paras = String(bodyText).replace(/\n{3,}/g, '\n\n').split(/\n\s*\n/).filter(p => p.trim())
    .map(p => '<p style="margin:0 0 12px">' + esc(p).replace(/\n/g, '<br>') + '</p>').join('');
  return '<div style="font-family:Roboto,Arial,sans-serif;max-width:620px;margin:auto;border:1px solid #d3e1ec;border-radius:8px;overflow:hidden">' +
    '<div style="background:#0e87ce;color:#fff;padding:18px 24px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>' +
    (siteUrl ? '<td style="padding-right:16px"><img src="' + esc(siteUrl) + '/logo-email.png" width="130" alt="Fédération Algérienne de Pharmacie" style="display:block"></td>' : '') +
    '<td style="font-size:12px;color:#fff">' + esc(c.dates) + ' · ' + esc(c.lieu) + '<br><b style="font-size:15px">' + esc(c.edition) + '</b>' +
    (c.themeGeneral ? '<br><i>« ' + esc(c.themeGeneral) + ' »</i>' : '') + '</td></tr></table></div>' +
    '<div style="padding:22px 24px;color:#14232f;font-size:15px;line-height:1.6">' + paras +
    '<p style="margin:0">' + esc(c.signature) + '<br>' + esc(c.short) + '</p></div></div>';
}
async function sendMail(ctx, to, subject, text, c) {
  if (!mailReady()) fail("Envoi d'e-mails non configuré (variables SMTP ou RESEND_API_KEY).");
  const from = process.env.MAIL_FROM || `"${c.signature} – ${c.short}" <${process.env.SMTP_USER}>`;
  const replyTo = process.env.MAIL_REPLY_TO || undefined;
  const html = frame(text, c, ctx.siteUrl);
  const fullText = text + '\n\n' + c.signature + '\n' + c.short;
  if (process.env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, html, text: fullText, reply_to: replyTo })
    });
    if (!r.ok) throw new Error('Resend ' + r.status + ' : ' + (await r.text()).slice(0, 200));
    return;
  }
  if (!_smtp) {
    const port = Number(process.env.SMTP_PORT || 465);
    _smtp = nodemailer.createTransport({ host: process.env.SMTP_HOST, port, secure: port === 465,
      auth: { user: String(process.env.SMTP_USER).trim(), pass: String(process.env.SMTP_PASS).trim() },
      connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000 });
  }
  await _smtp.sendMail({ from, to, subject, text: fullText, html, replyTo });
}
function explainMail(e) {
  const m = String((e && (e.response || e.message)) || e);
  if (/EAUTH|535|Authentication failed|Invalid login|5\.7\.8/i.test(m)) return 'Identifiant ou clé SMTP refusés : vérifiez SMTP_USER (identifiant Brevo xxxx@smtp-brevo.com) et SMTP_PASS (clé SMTP xsmtpsib-…), puis redéployez.';
  if (/not yet activated|not activated|account.*(suspend|blocked)|5\.7\.0/i.test(m)) return 'Compte SMTP Brevo non activé ou suspendu : complétez le profil Brevo et attendez la validation, ou contactez le support Brevo.';
  if (/unauthori[sz]ed ip|IP address|not authorised|not authorized/i.test(m)) return 'Adresse IP refusée par Brevo : désactivez « Blocage d\'adresses IP non autorisées » pour les clés SMTP.';
  if (/sender|from address|not.*valid.*sender|unverified/i.test(m)) return 'Expéditeur refusé : l\'adresse de MAIL_FROM doit être un expéditeur vérifié dans Brevo.';
  if (/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|ESOCKET|ECONNECTION/i.test(m)) return 'Serveur SMTP injoignable : vérifiez SMTP_HOST (smtp-relay.brevo.com) et SMTP_PORT (587).';
  return m.slice(0, 250);
}
async function sendTpl(ctx, a, subject, body, c) { await sendMail(ctx, a.email, fill(subject, a, c), fill(body, a, c), c); }
async function addLog(modele, objet, refs, failed) {
  await db().lpush(K.log, JSON.stringify({ date: nowIso(), modele, objet, nb: refs.length - failed.length, refs: refs.join(', '),
    echecs: failed.map(f => f.ref + ' : ' + f.error).join(' | ') }));
  await db().ltrim(K.log, 0, 499);
}

/* ---------------- Actions publiques ---------------- */
async function getPublicConfig() {
  const s = await settings();
  if (!s) return null;
  delete s.templates;
  return s;
}
async function submitAbstract(ctx, o) {
  o = o || {};
  const c = await cfg();
  if (!isOpen(c)) fail('Les soumissions sont closes.');
  await rateLimit(ctx, 'sub', 30, 3600);
  const a = {};
  ABS_FIELDS.forEach(f => a[f] = clean(o[f], f === 'titre' ? 300 : f === 'lettre' ? 8000 : 4000));
  if (!a.whatsapp) fail('Indiquez si votre numéro est joignable sur WhatsApp.');
  REQUIRED.forEach(f => { if (!a[f]) fail('Champ obligatoire manquant : ' + f + '.'); });
  if (!validEmail(a.email)) fail('Adresse e-mail non valide.');
  const n = words(a.introduction) + words(a.methodes) + words(a.resultats) + words(a.conclusion);
  if (n > c.maxWords) fail(`Le résumé dépasse ${c.maxWords} mots (${n}).`);
  checkBourse(a, c);
  a.ref = PREFIX + pad(await db().incr(K.absSeq));
  Object.assign(a, { email: a.email.toLowerCase(), date: nowIso(), decision: 'en_attente', commentaire: '', note_interne: '', date_decision: '', notifie: '',
    bourse_note: '', bourse_orig: '', bourse_statut: '', bourse_notifie: '' });
  await hSet(K.abs, a.ref, a);
  if (c.ackAuto !== false && mailReady()) {
    const t = (c.templates || []).find(x => x.trigger === 'ack') || ACK_FALLBACK;
    try { await sendTpl(ctx, a, t.subject, t.body, c); } catch (e) { _smtp = null; console.error('ack', explainMail(e)); }
  }
  return { ref: a.ref };
}
async function getStatus(ctx, ref, email) {
  await rateLimit(ctx, 'st', 30, 600);
  const a = await hGet(K.abs, clean(ref, 30).toUpperCase());
  if (!a || a.email.toLowerCase() !== clean(email, 200).toLowerCase()) fail('Aucune soumission ne correspond à cette référence et cette adresse e-mail.');
  return { ref: a.ref, titre: a.titre, date: a.date, decision: a.decision || 'en_attente', commentaire: a.commentaire };
}
async function sendContact(ctx, o) {
  o = o || {};
  await rateLimit(ctx, 'ct', 6, 3600);
  const m = { nom: clean(o.nom, 200), email: clean(o.email, 200), objet: clean(o.objet, 100), ref: clean(o.ref, 30), message: clean(o.message, 5000) };
  if (!m.nom || !m.objet || !m.message) fail("Renseignez votre nom, l'objet et votre message.");
  if (!validEmail(m.email)) fail('Adresse e-mail non valide.');
  m.id = 'M-' + pad(await db().incr(K.msgSeq));
  Object.assign(m, { date: nowIso(), lu: '', reponse: '', date_reponse: '' });
  await hSet(K.msg, m.id, m);
  return { ok: true };
}
async function adminLogin(ctx, pw) {
  const real = process.env.ADMIN_PASSWORD;
  if (!real) fail('Mot de passe administrateur non configuré (variable ADMIN_PASSWORD dans Vercel).');
  await rateLimit(ctx, 'login', 10, 900);
  const h = x => crypto.createHash('sha256').update(String(x)).digest();
  if (!crypto.timingSafeEqual(h(pw), h(real))) fail('Mot de passe incorrect.');
  return makeToken();
}

/* ---------------- Actions admin ---------------- */
async function adminData(ctx, token) {
  auth(token);
  const [abstracts, messages, logRaw, s] = await Promise.all([hAll(K.abs), hAll(K.msg), db().lrange(K.log, 0, 199), settings()]);
  return { abstracts, messages, log: (logRaw || []).map(parse).filter(Boolean).reverse(), settings: s, sheetUrl: '', quota: null, mailReady: mailReady() };
}
async function adminSaveSettings(ctx, token, s) {
  auth(token);
  const json = JSON.stringify(s || {});
  if (json.length > 500000) fail('Paramètres trop volumineux.');
  await db().set(K.cfg, json);
  return true;
}
async function adminDecide(ctx, token, ref, decision, commentaire, note, mail) {
  auth(token);
  if (!STATUS_LABEL[decision]) fail('Statut inconnu.');
  const a = await hGet(K.abs, ref);
  if (!a) fail('Résumé introuvable : ' + ref);
  Object.assign(a, { decision, commentaire: clean(commentaire), note_interne: clean(note), date_decision: nowIso() });
  let mailError = '';
  if (mail && mail.subject && mail.body) {
    try {
      const c = await cfg();
      await sendTpl(ctx, a, mail.subject, mail.body, c);
      a.notifie = 'oui – ' + nowIso();
      await addLog(mail.name || STATUS_LABEL[decision], fill(mail.subject, a, c), [ref], []);
    } catch (e) { mailError = explainMail(e); _smtp = null; }
  }
  await hSet(K.abs, ref, a);
  return Object.assign({}, a, mailError ? { mailError } : {});
}
const FINALE = { orale: 'orale', poster: 'poster', oral_poster: 'poster', refuse: 'refuse' };
async function adminBulkDecide(ctx, token, items, sync) {
  auth(token);
  if (!Array.isArray(items) || !items.length) fail('Aucun résumé sélectionné.');
  if (items.length > 600) fail('600 résumés maximum par lot.');
  const list = items.map(x => ({ ref: String(x && x.ref || '').trim().toUpperCase(), f: String(x && x.finale || '') })).filter(x => x.ref);
  if (list.some(x => x.f && !FINALE[x.f])) fail('Décision finale inconnue.');
  const refs = [...new Set(list.map(x => x.ref))];
  const raw = (await db().hmget(K.abs, ...refs)) || {};
  const byRef = {}; refs.forEach((r, i) => { const v = parse(Array.isArray(raw) ? raw[i] : raw[r]); if (v) byRef[r] = v; });
  const out = [], missing = [], now = nowIso();
  for (const x of list) {
    const a = byRef[x.ref]; if (!a) { missing.push(x.ref); continue; }
    if (x.f) { a.decision_finale = x.f; a.date_decision_finale = now; if (sync) { a.decision = FINALE[x.f]; a.date_decision = now; } }
    else { delete a.decision_finale; delete a.date_decision_finale; }
    if (!out.includes(a)) out.push(a);
  }
  if (out.length) { const h = {}; out.forEach(a => { h[a.ref] = JSON.stringify(a); }); await db().hset(K.abs, h); }
  return { updated: out, missing };
}
async function adminSendMail(ctx, token, refs, subject, body, modele, mark) {
  auth(token);
  if (!Array.isArray(refs) || !refs.length) fail('Aucun destinataire.');
  if (refs.length > 50) fail('50 destinataires maximum par lot.');
  if (!subject || !body) fail('Objet et message obligatoires.');
  if (!mailReady()) fail("Envoi d'e-mails non configuré (variables SMTP ou RESEND_API_KEY).");
  const c = await cfg();
  const list = (await db().hmget(K.abs, ...refs)) || {};
  const targets = refs.map(r => parse(Array.isArray(list) ? list[refs.indexOf(r)] : list[r])).filter(Boolean);
  let sent = 0; const failed = [];
  for (const a of targets) {
    try {
      await sendTpl(ctx, a, subject, body, c); sent++;
      if (mark === 'bourse') { a.bourse_notifie = nowIso(); await hSet(K.abs, a.ref, a); }
    }
    catch (e) { failed.push({ ref: a.ref, error: explainMail(e) }); _smtp = null; }
  }
  await addLog(modele || 'Message libre', subject, targets.map(a => a.ref), failed);
  return { sent, failed, quota: null };
}
async function adminUpdateAbstract(ctx, token, ref, o) {
  auth(token);
  const a = await hGet(K.abs, ref);
  if (!a) fail('Résumé introuvable : ' + ref);
  o = o || {};
  const editable = ABS_FIELDS.filter(f => f !== 'engagements');
  editable.forEach(f => { if (f in o) a[f] = clean(o[f], f === 'titre' ? 300 : f === 'lettre' ? 8000 : 4000); });
  checkBourse(a, await cfg());
  REQUIRED.forEach(f => { if (!a[f]) fail('Champ obligatoire vide : ' + f + '.'); });
  if (!validEmail(a.email)) fail('Adresse e-mail non valide.');
  a.email = a.email.toLowerCase();
  a.modifie = nowIso();
  await hSet(K.abs, ref, a);
  return a;
}
async function adminBourseSave(ctx, token, updates) {
  auth(token);
  if (!Array.isArray(updates) || !updates.length) fail('Aucune modification.');
  if (updates.length > 500) fail('Trop de modifications en une fois.');
  const num = (v, label) => { v = String(v == null ? '' : v).trim(); if (v === '') return ''; const n = Number(v); if (!(n >= 0 && n <= 10)) fail(label + ' : note de 0 à 10.'); return String(Math.round(n * 2) / 2); };
  const out = [];
  for (const u of updates) {
    const a = await hGet(K.abs, String(u.ref || ''));
    if (!a) continue;
    if ('bourse_note' in u) a.bourse_note = num(u.bourse_note, 'Note du comité');
    if ('bourse_orig' in u) a.bourse_orig = num(u.bourse_orig, 'Originalité');
    if ('bourse_statut' in u) { if (!['', 'retenu', 'attente', 'non_retenu'].includes(u.bourse_statut)) fail('Décision bourse inconnue.'); a.bourse_statut = u.bourse_statut; }
    await hSet(K.abs, a.ref, a);
    out.push(a);
  }
  return out;
}
/* ---------------- Évaluation scientifique ---------------- */
function cleanEval(ev) {
  ev = ev || {};
  const by = clean(ev.by, 80);
  if (!by) fail("Indiquez le nom de l'évaluateur.");
  const notes = {};
  const src = ev.notes && typeof ev.notes === 'object' ? ev.notes : {};
  Object.keys(src).slice(0, 20).forEach(k => {
    const id = String(k).replace(/[^a-z0-9_-]/gi, '').slice(0, 30); if (!id) return;
    const v = String(src[k] == null ? '' : src[k]).trim(); if (v === '') return;
    const n = Number(v); if (!(n >= 0 && n <= 10)) fail('Les notes vont de 0 à 10.');
    notes[id] = Math.round(n * 2) / 2;
  });
  if (!Object.keys(notes).length) fail('Saisissez au moins une note.');
  const avis = ['', 'orale', 'poster', 'revision', 'refuse'].includes(ev.avis) ? ev.avis : '';
  const four = x => Array.isArray(x) ? x.slice(0, 4).map(v => (v === null || v === '' || v === undefined) ? null : Math.max(1, Math.min(5, Math.round(Number(v) || 0)))) : [];
  const pick = (v, list) => list.includes(v) ? v : '';
  const APP = ['Très favorable', 'Favorable', 'Peu favorable'];
  return { by, notes, avis, commentaire: clean(ev.commentaire, 3000), source: clean(ev.source, 40), at: nowIso(),
    oral: four(ev.oral), poster: four(ev.poster), oralApp: pick(ev.oralApp, APP), posterApp: pick(ev.posterApp, APP),
    forts: clean(ev.forts, 2000), faibles: clean(ev.faibles, 2000), ameliorations: clean(ev.ameliorations, 2000),
    decision: pick(ev.decision, ['orale', 'poster', 'reserve', 'attente', 'refus', 'reorientation']),
    confiance: pick(ev.confiance, ['Élevé', 'Moyen', 'Faible']), conflit: pick(ev.conflit, ['Aucun', 'Potentiel']) || 'Aucun',
    doublon: clean(ev.doublon, 20).toUpperCase(), equite: clean(ev.equite, 300) };
}
function upsertEval(a, e) {
  const L = Array.isArray(a.evals) ? a.evals.filter(x => String(x.by).toLowerCase() !== e.by.toLowerCase()) : [];
  L.push(e); a.evals = L.slice(-20);
}
async function adminEvalSave(ctx, token, ref, ev) {
  auth(token);
  const a = await hGet(K.abs, ref);
  if (!a) fail('Résumé introuvable : ' + ref);
  upsertEval(a, cleanEval(ev));
  await hSet(K.abs, ref, a);
  return a;
}
async function adminEvalDelete(ctx, token, ref, by) {
  auth(token);
  const a = await hGet(K.abs, ref);
  if (!a) fail('Résumé introuvable : ' + ref);
  a.evals = (a.evals || []).filter(x => String(x.by).toLowerCase() !== String(by || '').toLowerCase());
  await hSet(K.abs, ref, a);
  return a;
}
async function adminEvalImport(ctx, token, list) {
  auth(token);
  if (!Array.isArray(list) || !list.length) fail('Aucune évaluation dans le fichier.');
  if (list.length > 2000) fail('Fichier trop volumineux (2000 évaluations au maximum).');
  const out = [], missing = [];
  /* 2 appels à la base par lot (lecture groupée puis écriture groupée) : rapide, sans risque de délai dépassé */
  const refs = [...new Set(list.map(ev => String(ev && ev.ref || '').trim().toUpperCase()).filter(Boolean))];
  const raw = refs.length ? ((await db().hmget(K.abs, ...refs)) || {}) : {};
  const byRef = {}; refs.forEach((r, i) => { const v = parse(Array.isArray(raw) ? raw[i] : raw[r]); if (v) byRef[r] = v; });
  for (const ev of list) {
    const ref = String(ev && ev.ref || '').trim().toUpperCase();
    const a = byRef[ref];
    if (!a) { missing.push(ref || '?'); continue; }
    upsertEval(a, cleanEval(ev));
    if (!out.includes(a)) out.push(a);
  }
  if (out.length) { const h = {}; out.forEach(a => { h[a.ref] = JSON.stringify(a); }); await db().hset(K.abs, h); }
  return { updated: out, missing };
}
async function adminDeleteAbstract(ctx, token, ref) {
  auth(token);
  const a = await hGet(K.abs, ref);
  if (!a) fail('Résumé introuvable : ' + ref);
  await db().hdel(K.abs, ref);
  await db().lpush(`${NS}:trash`, JSON.stringify(Object.assign({}, a, { supprime_le: nowIso() })));
  await db().ltrim(`${NS}:trash`, 0, 999);
  return { ok: true, ref };
}
async function adminTestMail(ctx, token, to) {
  auth(token);
  to = clean(to, 200);
  if (!validEmail(to)) fail('Adresse e-mail de test non valide.');
  const c = await cfg();
  const info = { host: process.env.SMTP_HOST || '(Resend)', port: process.env.SMTP_PORT || '', user: process.env.SMTP_USER || '', from: process.env.MAIL_FROM || '' };
  try {
    await sendMail(ctx, to, 'Test d\'envoi – ' + c.short, 'Bonjour,\n\nCet e-mail de test confirme que la plateforme des résumés envoie correctement les messages.', c);
    return { ok: true, info };
  } catch (e) {
    _smtp = null;
    return { ok: false, error: explainMail(e), raw: String(e.message || e).slice(0, 300), info };
  }
}
async function adminMarkRead(ctx, token, id) {
  auth(token);
  const m = await hGet(K.msg, id);
  if (m) { m.lu = 'oui'; await hSet(K.msg, id, m); }
  return true;
}
async function adminReply(ctx, token, id, text) {
  auth(token);
  text = clean(text);
  if (!text) fail('Réponse vide.');
  const m = await hGet(K.msg, id);
  if (!m) fail('Message introuvable.');
  const c = await cfg();
  const d = new Date(m.date).toLocaleDateString('fr-FR', { timeZone: 'Africa/Algiers' });
  await sendMail(ctx, m.email, 'Re : ' + m.objet + ' – ' + c.short, 'Bonjour ' + m.nom + ',\n\n' + text + '\n\n———\nVotre message du ' + d + ' :\n' + m.message, c);
  Object.assign(m, { reponse: text, date_reponse: nowIso(), lu: 'oui' });
  await hSet(K.msg, id, m);
  return m;
}


/* ---------------- Liaison avec la plateforme du programme ----------------
   La plateforme du programme appelle ces deux fonctions de serveur à serveur, avec la clé partagée
   ABSTRACTS_LINK_KEY (même valeur dans les deux projets Vercel). Elles ne renvoient que ce qu'il faut
   pour construire le programme : titre, thématique, auteurs, coordonnées de l'auteur présentateur. */
function linkAuth(key) {
  const real = process.env.ABSTRACTS_LINK_KEY;
  if (!real) fail('Liaison non configurée : ajoutez la variable ABSTRACTS_LINK_KEY dans le projet Vercel des résumés.');
  const h = x => crypto.createHash('sha256').update(String(x || '')).digest();
  if (!crypto.timingSafeEqual(h(key), h(real))) fail('Clé de liaison incorrecte : ABSTRACTS_LINK_KEY doit avoir la même valeur dans les deux projets.');
}
const normRef = r => { const x = clean(r, 30).toUpperCase().replace(/\s+/g, ''); return /^\d{1,4}$/.test(x) ? PREFIX + x.padStart(4, '0') : x; };
const sessFormat = s => s.format || (/^\s*orale/i.test(s.note || '') ? 'Orale' : /^\s*poster/i.test(s.note || '') ? 'Poster' : '');
async function programmeLookup(ctx, key, refs) {
  linkAuth(key); await rateLimit(ctx, 'lk', 300, 600);
  const L = [...new Set((Array.isArray(refs) ? refs : [refs]).map(normRef).filter(Boolean))].slice(0, 60);
  if (!L.length) fail('Indiquez au moins une référence de résumé.');
  const c = await cfg(), S = Array.isArray(c.sessions) ? c.sessions : [];
  const out = [];
  for (const ref of L) {
    const a = await hGet(K.abs, ref);
    if (!a) { out.push({ ref, found: false }); continue; }
    const se = S.find(x => (x.refs || []).includes(ref));
    out.push({ ref, found: true, titre: a.titre, thematique: a.thematique, type_travail: a.type_travail, mode: a.mode,
      auteurs: a.auteurs, affiliations: a.affiliations, motscles: a.motscles, decision: a.decision || 'en_attente',
      session: se ? { id: se.id, name: se.name, format: sessFormat(se) } : null,
      presenter: { prenom: a.prenom, nom: a.nom, email: a.email, tel: a.tel, statut_pro: a.statut_pro, etablissement: a.etablissement, wilaya: a.wilaya } });
  }
  return out;
}
async function programmeSessions(ctx, key) {
  linkAuth(key); await rateLimit(ctx, 'lk', 300, 600);
  const c = await cfg();
  return (Array.isArray(c.sessions) ? c.sessions : []).map(s => ({ id: s.id, name: s.name, theme: s.theme || '', format: sessFormat(s), refs: s.refs || [] }));
}


/* Inscription au congrès : un communicant prouve qu'il est l'auteur correspondant (référence + e-mail du dépôt). */
async function programmeRegLookup(ctx, key, ref, email) {
  linkAuth(key); await rateLimit(ctx, 'lkr', 300, 600);
  const r = normRef(ref), e = clean(email, 160).toLowerCase();
  const a = r ? await hGet(K.abs, r) : null;
  if (!a || String(a.email || '').toLowerCase() !== e) fail('Référence ou adresse e-mail incorrecte : indiquez la référence de votre résumé (ex. FAP10-0078) et l\'adresse e-mail utilisée lors du dépôt.');
  if (!['orale', 'poster'].includes(a.decision)) fail('Le résumé ' + r + ' n\'est pas (encore) accepté par le comité scientifique : inscrivez-vous comme participant, sans référence.');
  return { ref: r, titre: a.titre, decision: a.decision, bourse: a.bourse_statut === 'retenu',
    prenom: a.prenom, nom: a.nom, email: a.email, tel: a.tel, statut_pro: a.statut_pro, etablissement: a.etablissement, wilaya: a.wilaya };
}
/* Envoi d'un e-mail pour la plateforme du programme (badge d'inscription), avec la configuration e-mail de ce site. */
async function programmeMail(ctx, key, to, subject, text) {
  linkAuth(key); await rateLimit(ctx, 'lkm', 200, 3600);
  const t = clean(to, 160).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(t)) fail('Adresse e-mail invalide.');
  const c = await cfg();
  try { await sendMail(ctx, t, clean(subject, 200), String(text || '').slice(0, 5000), c); } catch (e) { fail(explainMail(e)); }
  return true;
}

const ACTIONS = { getPublicConfig, submitAbstract, getStatus, sendContact, adminLogin, adminData,
  adminSaveSettings, adminDecide, adminBulkDecide, adminSendMail, adminMarkRead, adminReply, adminTestMail, adminUpdateAbstract, adminDeleteAbstract, adminBourseSave,
  adminEvalSave, adminEvalDelete, adminEvalImport, programmeLookup, programmeSessions, programmeRegLookup, programmeMail };

/* ---------------- Handler Vercel ---------------- */
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') {
    return res.status(200).json({ ok: true, service: 'API résumés – 10ème Congrès FAP', db: !!(process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL), mail: mailReady(), admin: !!process.env.ADMIN_PASSWORD, liaison: true, liaisonKey: !!process.env.ABSTRACTS_LINK_KEY });
  }
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Méthode non autorisée.' });
  try {
    let body = req.body;
    if (typeof body === 'string') body = JSON.parse(body || '{}');
    if (Buffer.isBuffer(body)) body = JSON.parse(body.toString('utf8') || '{}');
    const fn = ACTIONS[body && body.fn];
    if (!fn) fail('Action inconnue.');
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const ctx = {
      ip: String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'inconnu').split(',')[0].trim(),
      siteUrl: process.env.SITE_URL || (host ? 'https://' + host : '')
    };
    const data = await fn(ctx, ...(Array.isArray(body.args) ? body.args : []));
    return res.status(200).json({ ok: true, data });
  } catch (e) {
    if (!(e instanceof UserError)) console.error(e);
    return res.status(200).json({ ok: false, error: e instanceof UserError ? e.message : 'Erreur serveur : ' + (e.message || e) });
  }
};
