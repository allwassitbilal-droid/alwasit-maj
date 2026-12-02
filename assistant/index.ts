// 🤖 Al Wasit — assistant de l'agence sur Telegram (Supabase Edge Function «assistant»).
// On lui envoie un texte, un vocal, une photo ou un PDF ; l'IA (OpenRouter) comprend, propose les changements
// (nouveau client, RDV, paiement, tâche, fichier, caisse) et les enregistre après ✅ dans les mêmes tables que
// les extensions et le téléphone (clients = BLS 🇪🇸, clients_tls = TLS 🇫🇷, caisse).
// Secrets (Edge Functions → Secrets) : TELEGRAM_TOKEN, OPENROUTER_KEY, JOIN_CODE, WEBHOOK_SECRET [, AI_MODEL].
// SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY sont fournis par Supabase.
// «Verify JWT» doit être désactivé pour cette fonction (Telegram n'envoie pas de JWT ; WEBHOOK_SECRET protège).

import { strFromU8, strToU8, unzipSync, zipSync } from 'https://esm.sh/fflate@0.8.2';

const env = (k: string) => Deno.env.get(k) || '';
const TG = env('TELEGRAM_TOKEN');
const SB = env('SUPABASE_URL');
const SK = env('SUPABASE_SERVICE_ROLE_KEY');
const MODEL = env('AI_MODEL') || 'google/gemini-3-flash-preview';
const TZ = 'Africa/Casablanca';
// WEBHOOK_SECRET may hold any characters (or a stray space / new line): Telegram gets its SHA-256 (hex only).
const SECRET = () => env('WEBHOOK_SECRET').trim();
async function hookToken() {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('alwasit:' + SECRET()));
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const APPS: Record<string, { table: string; bucket: string; slots: string[]; label: string }> = {
  bls: { table: 'clients', bucket: 'fichiers', slots: ['formulaire', 'photo', 'passeport', 'lettre', 'assurance'], label: 'BLS 🇪🇸' },
  tls: { table: 'clients_tls', bucket: 'fichiers-tls', slots: ['formulaire', 'photo', 'passeport', 'assurance'], label: 'TLS 🇫🇷' },
};
const TEAM = '__equipe__';
const CAISSE_IN = ['rdv-es', 'rdv-fr', 'vfs', 'reservation', 'formulaire', 'traduction', 'divers-in'];
const CAISSE_OUT = ['achat-rdv', 'frais-vfs', 'traducteur', 'loyer', 'charges', 'salaires', 'fournitures', 'divers-out'];
const FIELDS = ['prenom', 'nom', 'passeport', 'naissance', 'expire', 'delivre', 'lieu', 'mobile', 'gmail', 'num', 'prix', 'paye', 'dossier', 'lien', 'notes', 'manque', 'etape', 'pret', 'archive'];

// ---------- small helpers ----------
const today = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const nowText = () => new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date());
const fr = (iso?: string) => (iso ? iso.split('-').reverse().join('/') : '');
const nameOf = (c: any) => `${c?.prenom || ''} ${c?.nom || ''}`.trim() || '(sans nom)';
const rid = () => crypto.randomUUID().replace(/-/g, '').slice(0, 10);
const num = (v: any) => { const n = parseFloat(String(v ?? '').replace(',', '.').replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : 0; };
function b64(buf: ArrayBuffer) {
  const u = new Uint8Array(buf); let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

// ---------- Supabase (REST, service role) ----------
async function sb(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB}/rest/v1/${path}`, {
    ...init, headers: { apikey: SK, Authorization: `Bearer ${SK}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
async function getRow(table: string, id: string) {
  const rows = await sb(`${table}?id=eq.${encodeURIComponent(id)}&select=id,data`);
  return rows?.[0]?.data ?? null;
}
async function putRow(table: string, id: string, data: any, by: string) {
  await sb(`${table}?on_conflict=id`, {
    method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ id, data: JSON.parse(JSON.stringify(data)), updated_at: new Date().toISOString(), updated_by: by }),
  });
}
async function delRow(table: string, id: string) { await sb(`${table}?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE' }); }
async function allRows(table: string) {
  const out: any[] = [];
  for (let from = 0; ; from += 1000) {
    const rows = await sb(`${table}?select=id,data&order=id`, { headers: { Range: `${from}-${from + 999}` } });
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}
async function upload(bucket: string, path: string, bytes: ArrayBuffer, type: string) {
  const r = await fetch(`${SB}/storage/v1/object/${bucket}/${path}`, {
    method: 'POST', headers: { apikey: SK, Authorization: `Bearer ${SK}`, 'Content-Type': type || 'application/octet-stream', 'x-upsert': 'true' }, body: bytes,
  });
  if (!r.ok) throw new Error(`Fichier ${r.status}: ${(await r.text()).slice(0, 150)}`);
}
async function listFiles(bucket: string, prefix: string) {
  const r = await fetch(`${SB}/storage/v1/object/list/${bucket}`, {
    method: 'POST', headers: { apikey: SK, Authorization: `Bearer ${SK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefix, limit: 20 }),
  });
  return r.ok ? (await r.json()).filter((f: any) => f.id).map((f: any) => `${prefix}/${f.name}`) : [];
}
async function moveFile(bucket: string, from: string, to: string) {
  const r = await fetch(`${SB}/storage/v1/object/move`, {
    method: 'POST', headers: { apikey: SK, Authorization: `Bearer ${SK}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ bucketId: bucket, sourceKey: from, destinationKey: to }),
  });
  if (!r.ok) throw new Error(`Déplacement ${r.status}: ${(await r.text()).slice(0, 150)}`);
}
async function removeFiles(bucket: string, paths: string[]) {
  if (!paths.length) return;
  await fetch(`${SB}/storage/v1/object/${bucket}`, {
    method: 'DELETE', headers: { apikey: SK, Authorization: `Bearer ${SK}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: paths }),
  });
}

// The assistant's own small table: users, pending proposals, short chat memory.
const A = 'assistant';
const aGet = (id: string) => getRow(A, id);
const aPut = (id: string, data: any) => putRow(A, id, data, 'assistant');

// ---------- Telegram ----------
async function tg(method: string, body: any) {
  const r = await fetch(`https://api.telegram.org/bot${TG}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
}
const send = (chat: number, text: string, extra: any = {}) => tg('sendMessage', { chat_id: chat, text: text.slice(0, 4000), ...extra });
async function tgFile(fileId: string) {
  const f = await tg('getFile', { file_id: fileId });
  if (!f.ok) throw new Error('Telegram: fichier introuvable (max 20 Mo)');
  const r = await fetch(`https://api.telegram.org/file/bot${TG}/${f.result.file_path}`);
  return { bytes: await r.arrayBuffer(), path: f.result.file_path as string };
}
/** Envoie un fichier (document) à Telegram. */
async function tgDocument(chat: number, bytes: Uint8Array, filename: string, caption = '') {
  const fd = new FormData();
  fd.append('chat_id', String(chat));
  if (caption) fd.append('caption', caption);
  fd.append('document', new Blob([bytes as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), filename);
  const r = await fetch(`https://api.telegram.org/bot${TG}/sendDocument`, { method: 'POST', body: fd });
  return r.json();
}

// ---------- 📄 Dossier Word : remplir les cellules « passeport » du dossier de l'agent ----------
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const xmlEsc = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Cellules à remplir dans le tableau du dossier : { numéro de ligne : { numéro de colonne : clé } }.
const DOSSIER_CELLS: Record<number, Record<number, string>> = {
  4: { 1: 'naissance' }, 5: { 1: 'lieu_naissance' }, 6: { 1: 'passeport' }, 7: { 1: 'lieu_delivrance' },
  8: { 1: 'date_delivrance' }, 9: { 1: 'date_expiration' }, 23: { 1: 'cin' }, 24: { 1: 'pays_naissance' }, 25: { 1: 'etat_civil' },
};
/** Ce .docx ressemble-t-il au modèle de dossier de l'agence ? */
function looksLikeDossier(bytes: Uint8Array) {
  try { const xml = strFromU8(unzipSync(bytes)['word/document.xml']); return /Date of Birth|N° pass|Passport|Pays de naissance/i.test(xml); } catch { return false; }
}
/** Met `value` comme texte de la cellule : remplace le 1er <w:t>, vide les autres ; insère un run si la cellule est vide. */
function setCellText(cell: string, value: string) {
  const v = xmlEsc(value);
  if (/<w:t\b[^>]*>/.test(cell)) {
    let first = true;
    return cell.replace(/(<w:t\b[^>]*>)([\s\S]*?)(<\/w:t>)/g, (_m, open: string, _inner: string, close: string) => {
      if (first) { first = false; const o = /xml:space/.test(open) ? open : open.slice(0, -1) + ' xml:space="preserve">'; return o + v + close; }
      return open + close;
    });
  }
  const run = `<w:r><w:t xml:space="preserve">${v}</w:t></w:r>`;
  if (cell.includes('</w:p>')) return cell.replace('</w:p>', run + '</w:p>');
  if (cell.includes('<w:p/>')) return cell.replace('<w:p/>', `<w:p>${run}</w:p>`);
  return cell.replace('</w:tc>', `<w:p>${run}</w:p></w:tc>`);
}
/** Remplit uniquement les cellules « passeport » du dossier Word de l'agent, sans toucher au reste. */
function fillDossier(bytes: Uint8Array, data: Record<string, string>) {
  const files = unzipSync(bytes);
  let xml = strFromU8(files['word/document.xml']);
  const rows = xml.match(/<w:tr\b[\s\S]*?<\/w:tr>/g) || [];
  rows.forEach((rs, ri) => {
    const targets = DOSSIER_CELLS[ri];
    if (!targets) return;
    const cells = rs.match(/<w:tc\b[\s\S]*?<\/w:tc>/g) || [];
    let newrs = rs;
    for (const ci of Object.keys(targets).map(Number).sort((a, b) => b - a)) {
      const val = data[targets[ci]] || '';
      if (ci >= cells.length || !val) continue;
      const cell = cells[ci];
      const idx = newrs.indexOf(cell);
      if (idx >= 0) newrs = newrs.slice(0, idx) + setCellText(cell, val) + newrs.slice(idx + cell.length);
    }
    if (newrs !== rs) { const i = xml.indexOf(rs); if (i >= 0) xml = xml.slice(0, i) + newrs + xml.slice(i + rs.length); }
  });
  files['word/document.xml'] = strToU8(xml);
  return zipSync(files);
}

// ---------- 📋 fiche dossier (same lists as fiche.js in the extensions) ----------
const DOCS_COMMON: [string, string, number?][] = [['formulaire', 'الاستمارة'], ['photos', '02 صور'], ['recu', 'توصيل الأداء'], ['passeport', 'جواز السفر'],
  ['cin', 'بطاقة التعريف'], ['visas', 'تأشيرات شنغن السابقة', 1], ['etatcivil', 'عقد الزواج / العزوبة…'], ['livret', 'دفتر الحالة المدنية'],
  ['releves', 'كشوفات الحساب البنكي'], ['attbanque', 'الشهادة البنكية'], ['propriete', 'ملكية أو عقار', 1], ['assurance', 'تأمين السفر'],
  ['avion', 'حجز الطائرة'], ['hotel', 'حجز الفندق']];
const DOCS_PROFIL: Record<string, [string, string, number?][]> = {
  salarie: [['atttravail', 'شهادة العمل'], ['attsalaire', 'شهادة الأجرة'], ['bulletins', 'كشف الراتب 3 أشهر'], ['cnsscarte', 'بطاقة CNSS'], ['cnssdecl', 'التصريح بالأجور CNSS']],
  commerce: [['rc', 'السجل التجاري Model 7'], ['patente', 'شهادة الرسم المهني'], ['patenteq', 'الباتنتا'], ['revenu', 'شهادة الدخل'], ['igr', 'التصريح IGR'],
    ['fiscale', 'الوضعية الجبائية'], ['nonrole', 'عدم التسجيل بالجداول', 1], ['ca', 'رقم المعاملات', 1]],
  agri: [['attagri', 'شهادة فلاح'], ['terre', 'ملكية / كراء الأرض'], ['patenteagri', 'Patente', 1], ['cartefellah', 'بطاقة الفلاح', 1]],
  ouvrier: [['atttravailagri', 'شهادة العمل الفلاحي'], ['cnssagri', 'تصريح CNSS', 1], ['bulletinsagri', 'كشوفات الأجرة 3 أشهر']],
  charge: [['priseencharge', 'شهادة التكفل'], ['ressources', 'إثبات موارد'], ['relevesgarant', 'كشف حساب المتكفل'], ['lien', 'صلة القرابة'], ['naissance', 'شهادة الميلاد مترجمة']],
  autre: [],
};
function ficheLine(c: any) {
  const f = c.fiche;
  if (!f?.profil) return '';
  const list = [...DOCS_COMMON, ...(DOCS_PROFIL[f.profil] || []), ...(f.extra || []).map((x: any) => [x.k, x.ar] as [string, string])];
  let ok = 0, total = 0; const miss: string[] = [];
  for (const [k, ar, opt] of list) {
    const st = f.docs?.[k]?.s;
    const s = st === 'ok' || st === 'na' ? st : st === 'miss' ? '' : opt ? 'na' : '';
    if (s === 'na') continue;
    total++; if (s === 'ok') ok++; else miss.push(`${k}=${ar}`);
  }
  return `fiche ${f.profil} ${ok}/${total}${miss.length ? ' manque: ' + miss.join(', ') : ' complète'}`;
}

// ---------- context for the AI ----------
function clientLine(app: string, c: any, masked = false) {
  const r = app === 'bls' ? (c.reserve?.day ? `RDV ${c.reserve.day} ${c.reserve.time || ''}${c.reserve.centre ? ' ' + c.reserve.centre : ''}` : '')
    : (c.rdvDate ? `RDV ${c.rdvDate} ${c.rdvHeure || ''}${c.rdvCentre ? ' ' + c.rdvCentre : ''}` : '');
  const pay = c.prix != null && c.prix !== '' ? `prix ${num(c.prix)} payé ${num(c.paye)}` : '';
  return [app, c.id, c.num != null && c.num !== '' ? 'N°' + c.num : '', nameOf(c),
    masked ? (c.passeport && 'passeport ✓') : c.passeport, !masked && c.naissance && 'né ' + c.naissance,
    masked ? (c.mobile && 'tél ✓') : c.mobile, c.famille && 'famille ' + c.famille + (c.lien ? ' ' + c.lien : ''), c.etape && 'étape ' + c.etape, r, pay,
    ficheLine(c), c.pret && '⭐prêt', c.archive && 'archivé', c.manque && 'manque: ' + c.manque, c.dossier && 'dossier ' + c.dossier]
    .filter(Boolean).join(' | ');
}

/** Written tasks of both apps (À faire), deleted ones left out: one line each, with their id. */
function taskLines(data: any) {
  const out: string[] = [];
  for (const app of ['bls', 'tls']) {
    const byId = new Map(data[app].clients.map((c: any) => [c.id, c]));
    for (const t of data[app].team.tasks || []) {
      if (!t?.id || t.deleted || String(t.id).startsWith('auto:') || !t.text) continue;
      const c: any = t.clientId && byId.get(t.clientId);
      const added = t.cree ? new Date(t.cree).toISOString().slice(0, 10) : '';
      out.push([app, t.id, t.day || '', t.done ? `FAITE${t.doneBy ? ' par ' + t.doneBy : ''}` : (t.day && t.day < today() ? 'EN RETARD' : 'à faire'),
        t.text, c && 'client ' + nameOf(c), t.by && 'par ' + t.by, added && 'ajoutée ' + added].filter(Boolean).join(' | '));
    }
  }
  return out;
}

async function loadAll() {
  const [bls, tls, caisse, trad] = await Promise.all([allRows(APPS.bls.table), allRows(APPS.tls.table),
    allRows('caisse').catch(() => []), allRows('traductions').catch(() => [])]);
  const split = (rows: any[]) => ({ team: rows.find(r => r.id === TEAM)?.data || {}, clients: rows.filter(r => r.id !== TEAM && r.data).map(r => ({ ...r.data, id: r.id })) });
  return {
    bls: split(bls), tls: split(tls),
    caisse: caisse.filter(r => r.data && !String(r.id).startsWith('__')).map(r => ({ ...r.data, id: r.id })),
    trad: trad.filter(r => r.data && !String(r.id).startsWith('__')).map(r => ({ ...r.data, id: r.id })),
  };
}

/** Caisse: totals of the last 6 months, then every operation of this month and the last one. */
function caisseText(ops: any[]) {
  const t = today(), month = t.slice(0, 7);
  const prev = (() => { const [y, m] = month.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; })();
  const months = new Map<string, { in: number; out: number }>();
  for (const o of ops) {
    const k = String(o.date || '').slice(0, 7);
    if (!k) continue;
    const x = months.get(k) || { in: 0, out: 0 };
    x[o.sens === 'out' ? 'out' : 'in'] += num(o.montant);
    months.set(k, x);
  }
  const tot = [...months.entries()].sort().slice(-6).map(([k, x]) => `${k} : entrées ${x.in} DH, sorties ${x.out} DH, solde ${x.in - x.out} DH`);
  const lines = ops.filter(o => [month, prev].includes(String(o.date || '').slice(0, 7)))
    .sort((a, b) => String(a.date).localeCompare(String(b.date))).slice(-300)
    .map(o => [o.date, o.sens === 'out' ? 'SORTIE' : 'ENTRÉE', o.cat, num(o.montant) + ' DH', o.mode, o.client, o.note, o.par && 'par ' + o.par].filter(Boolean).join(' | '));
  return `Totaux par mois :\n${tot.join('\n') || '(rien)'}\nOpérations de ${prev} et ${month} (date | sens | catégorie | montant | mode | client | note | écrit par) :\n${lines.join('\n') || '(aucune)'}`;
}

/** Traductions: one line per document (the 300 most recent). */
function tradText(docs: any[]) {
  const t = today();
  return docs.sort((a, b) => (a.cree || 0) - (b.cree || 0)).slice(-300).map(d => {
    const prix = num(d.prix), paye = num(d.paye), cout = num(d.cout), cp = num(d.coutPaye);
    return [d.id, d.num, d.type, d.client, d.tel, (d.de || d.vers) && `${d.de || '?'}→${d.vers || '?'}`, d.pages && d.pages + ' p',
      'état ' + (d.etat || '?') + (d.livraison && d.etat !== 'remise' && d.livraison < t ? ' EN RETARD' : ''), d.traducteur && 'traducteur ' + d.traducteur,
      d.envoi && 'envoyé ' + d.envoi, d.livraison && 'prévu ' + d.livraison, d.remise && 'remis ' + d.remise,
      d.prix !== undefined && d.prix !== '' && `prix ${prix} payé ${paye}`, d.cout !== undefined && d.cout !== '' && `coût ${cout} payé au traducteur ${cp}`,
      d.notes].filter(Boolean).join(' | ');
  }).join('\n');
}

const SYSTEM = (who: string, ctx: string, tasks: string, caisse: string, trad: string) => `Tu es l'assistant de l'agence de visas «Al Wasit» (Maroc). Tu parles avec ${who}, un membre de l'équipe.
Il t'envoie des messages en darija (arabe ou latin), français, des vocaux, des photos (passeport, CIN, reçu…) ou des PDF (lettre de rendez-vous BLS/TLS…).
Deux activités : «bls» = visas Espagne (BLS), «tls» = visas France (TLS). Une famille partage le même champ «famille».
Date et heure actuelles : ${nowText()} (aujourd'hui = ${today()}).

Réponds UNIQUEMENT en JSON : {"heard": "...", "reply": "...", "actions": [...]}
- heard : si le message contient un vocal, ce que tu as entendu (transcription courte) ; sinon "".
- reply : réponse en DARIJA MAROCAINE écrite en lettres arabes, comme un collègue au bureau (ex : «عندنا 39 كليان»، «باقي ما خلصش»، «خاصو يجيب») — jamais d'arabe classique (pas «الزبناء الجاهزون», «لا توجد»), qui dit ce que tu as compris et ce que tu proposes. Pour une question, la réponse COMPLÈTE est dans reply : toutes les lignes (une par client : N°, nom, date, heure, centre…), séparées par \n. Ne mets jamais la liste dans un autre champ et ne termine jamais reply par «:» sans la liste.
- actions : les changements à enregistrer (vide si c'est juste une question ou si une info manque : alors demande-la dans reply).
Types d'actions (n'utilise QUE des ids de la liste des clients ci-dessous ; jamais d'id inventé) :
1. {"type":"create_client","app":"bls|tls","fields":{...},"attach":"passeport|photo|formulaire|lettre|null"} — nouveau client (ex : photo de passeport). Avant, vérifie qu'il n'existe pas déjà (même passeport ou même nom) : sinon update_client.
2. {"type":"update_client","app":"...","id":"...","fields":{...}}
3. {"type":"set_rdv","app":"...","id":"...","day":"YYYY-MM-DD","time":"HH:MM","centre":"Tétouan","ref":"TTU-123456-26"} — rendez-vous (lettre BLS : la date du RDV est la plage horaire «2026-11-23 08:50-09:10», pas la date de paiement).
4. {"type":"add_payment","app":"...","id":"...","montant":500,"caisse":false,"mode":"especes|virement|carte|cheque"} — le client a payé (ajouté à «paye»). caisse=true seulement si on demande aussi de l'écrire dans la caisse.
5. {"type":"add_task","app":"...","text":"...","day":"YYYY-MM-DD","id":"id client ou null"} — tâche «À faire».
5e. {"type":"set_docs","app":"...","id":"...","profil":"salarie|commerce|agri|ouvrier|charge|autre (seulement si on le dit)","docs":{"clé":"ok|na|miss"}} — 📋 fiche dossier : documents apportés (ok), pas nécessaires (na) ou à apporter (miss). Clés communes : ${DOCS_COMMON.map(d => d[0]).join(', ')} ; par profil : ${Object.entries(DOCS_PROFIL).map(([p, l]) => p + ' → ' + l.map(d => d[0]).join(', ')).join(' ; ')}. Ex : «فلان جاب كشف الحساب والشهادة البنكية» → docs {"releves":"ok","attbanque":"ok"}.
5c. {"type":"trad_add","fields":{"type":"...","client":"...","tel":"","de":"ar","vers":"fr","pages":1,"traducteur":"","envoi":"YYYY-MM-DD","livraison":"YYYY-MM-DD","etat":"traducteur|bureau|prete|remise","prix":0,"paye":0,"cout":0,"coutPaye":0,"notes":""}} — nouveau document à traduire (registre 📝 Traductions).
5d. {"type":"trad_update","id":"id du document","fields":{...mêmes champs, ex : etat, remise, paye, coutPaye}} — ex : «la traduction de X est prête / remise / payée».
5b. {"type":"task_done","app":"...","task":"id de la tâche","done":true} — cocher (ou décocher avec false) une tâche de la liste des tâches.
6b. {"type":"move_file","app":"...","id":"client","from":"formulaire|photo|passeport|lettre|assurance","to":"…","to_id":"autre client (si on change de client, sinon absent)"} — déplacer une pièce déjà dans les Fichiers du client vers une autre case (ex : «la pièce dans Formulaire, mets-la dans Assurance») ou vers un autre client.
6. {"type":"attach_file","app":"...","id":"...","slot":"passeport|photo|formulaire|lettre|assurance"} — ranger le fichier reçu dans le dossier («lettre» seulement pour bls ; «assurance» = attestation d'assurance voyage).
7. {"type":"caisse","sens":"in|out","cat":"${[...CAISSE_IN, ...CAISSE_OUT].join('|')}","montant":0,"date":"YYYY-MM-DD","mode":"especes","client":"nom ou vide","note":"..."} — opération de caisse demandée explicitement.
Champs possibles (fields) : ${FIELDS.join(', ')}. Dates en YYYY-MM-DD. Noms en MAJUSCULES comme sur le passeport (prenom, nom). tls «etape» : nouveau|docs|manque|complet|rdv. pret = true/false (⭐ prêt pour réserver).
Pour une lettre de RDV : set_rdv + attach_file slot «lettre» (bls) sur le bon client. Pour une photo de passeport d'un client existant : update_client (champs manquants) + attach_file «passeport».
Si l'activité (bls/tls) n'est pas claire : Espagne/BLS = bls, France/TLS = tls ; si le client n'existe que dans une liste, c'est celle-là ; sinon demande.
Trouve le client même si le nom est mal écrit ou en arabe. S'il y a plusieurs clients possibles, demande lequel (donne N° et nom) au lieu d'agir.
8. {"type":"clear_rdv","app":"...","id":"..."} — enlever un rendez-vous enregistré par erreur (seulement si on le demande).
Présentation des réponses : jamais le format brut de la liste (pas de «bls |», pas de dates AAAA-MM-JJ). Une ligne par client, triée par date : «• الخميس 26/11 مع 09:15 — N°12 Mohammed FAIZ (تطوان)». «Cette semaine / les prochains jours» = à partir d'aujourd'hui ; ne mélange pas les RDV passés avec ceux à venir (si utile, une ligne «فاتو:» à part).
Ne propose jamais de supprimer un client ou un fichier. Ne mets pas de mot de passe ni de code. «passeport ✓» / «tél ✓» = l'info existe mais est cachée ici : si on la demande, dis de la voir dans le dossier (✎) et ne l'invente jamais.

Rapports : pour «rapport / خلاصة / تقرير», donne un résumé clair par partie : BLS 🇪🇸 et TLS 🇫🇷 (nombre de clients, RDV à venir et aujourd'hui/demain, ⭐ prêts, reste à payer total + qui, dossiers où il manque des documents d'après la 📋 fiche : qui et quoi), 📋 tâches (en retard, aujourd'hui, à venir, faites récemment et par qui), 💵 caisse (ce mois : entrées, sorties, solde, par catégorie et par personne ; comparaison avec le mois d'avant), 📝 traductions (en cours, en retard, prêtes à remettre, reste à encaisser des clients, reste dû aux traducteurs, bénéfice du mois). Si on demande une seule partie, réponds seulement sur elle. Titres courts avec emoji, listes à puces, montants en DH.

💵 Caisse :
${caisse}

📝 Traductions (id | N° | type | client | tél | langues | pages | état | traducteur | dates | prix/payé | coût/payé | notes) :
${trad || '(aucune)'}

Tâches «À faire» (app | id tâche | jour | état | texte | client | ajoutée par | date d'ajout) :
${tasks || '(aucune)'}

Liste des clients (app | id | N° | nom | passeport | naissance | mobile | famille | étape | RDV | paiement | …) :
${ctx}`;

// Text only (no file) and a GEMINI_KEY: Google's free tier, with passports / phones / birth dates hidden.
// Documents, or when the free tier says no (quota…): OpenRouter (paid, data not used for training).
const FREE_MODEL = () => env('GEMINI_MODEL') || 'gemini-2.5-flash';
async function callAI(free: boolean, messages: any[]) {
  const url = free ? 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions' : 'https://openrouter.ai/api/v1/chat/completions';
  const body: any = free
    ? { model: FREE_MODEL(), temperature: 0.1, response_format: { type: 'json_object' }, max_tokens: 12000, reasoning_effort: 'low', messages }
    : { model: MODEL, temperature: 0.1, response_format: { type: 'json_object' }, max_tokens: 12000, reasoning: { effort: 'low' }, messages };
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${free ? env('GEMINI_KEY') : env('OPENROUTER_KEY')}`, 'Content-Type': 'application/json', ...(free ? {} : { 'X-Title': 'Al Wasit assistant' }) },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  const jj = Array.isArray(j) ? j[0] : j;
  if (!r.ok || jj?.error) throw new Error('IA ' + (free ? 'Gemini' : 'OpenRouter') + ' : ' + (jj?.error?.message || r.status));
  return jj;
}

/** Lit une photo de PASSEPORT et renvoie uniquement les champs d'identité (ceux qu'on remplit dans le dossier). */
async function extractDossier(imageUrl: string): Promise<Record<string, string>> {
  const sys = `Tu lis une photo de PASSEPORT (souvent marocain). Réponds UNIQUEMENT en JSON, ces clés exactes (valeur vide "" si l'info n'est pas visible) :
{"nom":"NOM Prénom","naissance":"JJ/MM/AAAA","lieu_naissance":"ville PAYS","passeport":"numéro du passeport","lieu_delivrance":"autorité/lieu de délivrance","date_delivrance":"JJ/MM/AAAA","date_expiration":"JJ/MM/AAAA","cin":"CIN si visible sinon vide","pays_naissance":"pays de naissance","etat_civil":"M si homme, F si femme"}
Dates au format JJ/MM/AAAA. N'invente rien : si tu n'es pas sûr, laisse "".`;
  const messages = [{ role: 'system', content: sys },
    { role: 'user', content: [{ type: 'text', text: 'Extrais les infos de ce passeport en JSON.' }, { type: 'image_url', image_url: { url: imageUrl } }] }];
  const j = await callAI(false, messages);
  const text = j.choices?.[0]?.message?.content || '';
  let obj: any = {}; try { obj = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] || '{}'); } catch { /* vide */ }
  const out: Record<string, string> = {};
  for (const k of ['nom', 'naissance', 'lieu_naissance', 'passeport', 'lieu_delivrance', 'date_delivrance', 'date_expiration', 'cin', 'pays_naissance', 'etat_civil'])
    out[k] = String(obj[k] ?? '').trim();
  return out;
}

async function ask(who: string, ctx: string, tasks: string, caisse: string, trad: string, history: any[], content: any[], freeCtx = '') {
  const hasFile = content.some((c: any) => c.type !== 'text');
  const tryFree = !!env('GEMINI_KEY') && !hasFile && !!freeCtx;
  const msgs = (c: string) => [{ role: 'system', content: SYSTEM(who, c, tasks, caisse, trad) }, ...history, { role: 'user', content }];
  let j: any = null;
  if (tryFree) {
    try { j = await callAI(true, msgs(freeCtx)); console.log('IA gratuite ✓'); }
    catch (e) { console.log('IA gratuite ✗', (e as Error).message); }
  }
  j ||= await callAI(false, msgs(ctx));
  const choice = j.choices?.[0] || {};
  const text = choice.message?.content || '';
  console.log('IA', choice.finish_reason, JSON.stringify(j.usage || {}), text.slice(0, 3000));
  const out = parseOut(text);
  if (choice.finish_reason === 'length') out.reply = (out.reply || '') + '\n\n✂️ الجواب طويل بزاف، سولني على جزء بوحدو.';
  return out;
}

/** The model's JSON; if it is cut or broken, at least the text of «reply». */
function parseOut(text: string): any {
  const m = text.match(/\{[\s\S]*\}/);
  try { return JSON.parse(m ? m[0] : text); } catch { /* below */ }
  const r = text.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)/);
  if (r) { try { return { reply: JSON.parse('"' + r[1] + '"'), actions: [] }; } catch { return { reply: r[1].replace(/\\n/g, '\n'), actions: [] }; } }
  return { reply: text.replace(/^[\s{]*/, '') || 'ما فهمتش، عاود من فضلك', actions: [] };
}

/** Anything the model put outside heard / reply / actions (a list…), as text, so nothing is lost. */
function extras(out: any): string[] {
  const line = (v: any): string => (v == null ? '' : typeof v !== 'object' ? String(v)
    : Array.isArray(v) ? v.map(x => '• ' + line(x)).join('\n') : Object.values(v).filter(x => x != null && x !== '').map(line).join(' · '));
  return Object.entries(out || {}).filter(([k]) => !['heard', 'reply', 'actions'].includes(k)).map(([, v]) => line(v)).filter(Boolean);
}

// ---------- describe and apply actions ----------
function find(data: any, app: string, id: string) { return data[app]?.clients.find((c: any) => c.id === id); }

function describe(a: any, data: any) {
  const ap = APPS[a.app]?.label || '';
  const c = a.id ? find(data, a.app, a.id) : null;
  const who = c ? `${c.num != null && c.num !== '' ? 'N°' + c.num + ' ' : ''}${nameOf(c)}` : '';
  const f = (o: any) => Object.entries(o || {}).filter(([, v]) => v !== null && v !== '' && v !== undefined).map(([k, v]) => `${k}: ${v}`).join('، ');
  switch (a.type) {
    case 'create_client': return `🆕 كليان جديد ${ap}: ${nameOf(a.fields)}\n   ${f(a.fields)}${a.attach ? `\n   📎 الوثيقة ← ${a.attach}` : ''}`;
    case 'update_client': return `✏️ ${who} (${ap}): ${f(a.fields)}`;
    case 'set_rdv': return `🗓 موعد ${ap} — ${who}: ${fr(a.day)} ${a.time || ''}${a.centre ? ' · ' + a.centre : ''}${a.ref ? ' · ' + a.ref : ''}`;
    case 'add_payment': return `💰 ${who} خلص ${num(a.montant)} DH${c ? ` (كان خالص ${num(c.paye)}${c.prix ? ' من ' + num(c.prix) : ''})` : ''}${a.caisse ? ' + فالكاسة' : ''}`;
    case 'add_task': return `📋 مهمة ${fr(a.day || today())}: ${a.text}${who ? ' — ' + who : ''}`;
    case 'task_done': {
      const t = (data[a.app]?.team.tasks || []).find((x: any) => x.id === a.task);
      return `${a.done === false ? '↩️ نرجعو للمهام' : '☑️ مهمة دارت'}: ${t?.text || a.task}`;
    }
    case 'attach_file': return `📎 الوثيقة ← ${who} (${a.slot})`;
    case 'trad_add': return `📝 ترجمة جديدة: ${a.fields?.type || ''} — ${a.fields?.client || ''}\n   ${Object.entries(a.fields || {}).filter(([k, v]) => v !== '' && v != null && !['type', 'client'].includes(k)).map(([k, v]) => `${k}: ${v}`).join('، ')}`;
    case 'trad_update': {
      const d = data.trad.find((x: any) => x.id === a.id);
      return `📝 ${d?.num || ''} ${d?.type || ''} — ${d?.client || ''}: ${Object.entries(a.fields || {}).map(([k, v]) => `${k}: ${v}`).join('، ')}`;
    }
    case 'set_docs': {
      const lab = (k: string) => [...DOCS_COMMON, ...Object.values(DOCS_PROFIL).flat()].find(d => d[0] === k)?.[1] || k;
      const ic: any = { ok: '✅', na: '➖', miss: '⬜' };
      return `📋 ${who}${a.profil ? ` — profil ${a.profil}` : ''}: ${Object.entries(a.docs || {}).map(([k, v]) => `${ic[v as string] || '?'} ${lab(k)}`).join('، ')}`;
    }
    case 'move_file': {
      const dest = a.to_id ? find(data, a.app, a.to_id) : null;
      return `📎 نحول الوثيقة ديال ${who}: من ${a.from} إلى ${a.to}${dest ? ` ديال ${nameOf(dest)}` : ''}`;
    }
    case 'clear_rdv': return `🗑 نحيد الموعد ديال ${who} (${ap})`;
    case 'caisse': return `💵 كاسة ${a.sens === 'out' ? 'خروج −' : 'دخول +'}${num(a.montant)} DH · ${a.cat}${a.client ? ' · ' + a.client : ''}${a.note ? ' · ' + a.note : ''}`;
    default: return '';
  }
}

/** Keeps only what can be applied: known types, known clients, a file when one is needed. */
function valid(actions: any[], data: any, hasFile: boolean) {
  return (Array.isArray(actions) ? actions : []).filter(a => {
    if (!a || typeof a !== 'object') return false;
    if (a.type === 'caisse') return num(a.montant) > 0;
    if (a.type === 'trad_add') return !!(a.fields?.client || a.fields?.type);
    if (a.type === 'trad_update') return data.trad.some((d: any) => d.id === a.id) && a.fields && typeof a.fields === 'object';
    if (!APPS[a.app]) return false;
    if (a.type === 'create_client') { if (!hasFile) a.attach = null; return !!(a.fields?.nom || a.fields?.prenom); }
    if (a.type === 'add_task') return !!a.text && (!a.id || !!find(data, a.app, a.id));
    if (a.type === 'task_done') return (data[a.app].team.tasks || []).some((t: any) => t.id === a.task && !t.deleted);
    if (!find(data, a.app, a.id)) return false;
    if (a.type === 'attach_file') return hasFile && APPS[a.app].slots.includes(a.slot);
    if (a.type === 'set_rdv') return /^\d{4}-\d{2}-\d{2}$/.test(a.day || '');
    if (a.type === 'add_payment') return num(a.montant) > 0;
    if (a.type === 'clear_rdv') return true;
    if (a.type === 'move_file') { const sl = APPS[a.app].slots; return sl.includes(a.from) && sl.includes(a.to) && (a.from !== a.to || (!!a.to_id && a.to_id !== a.id)) && (!a.to_id || !!find(data, a.app, a.to_id)); }
    if (a.type === 'set_docs') return (a.docs && typeof a.docs === 'object' && Object.keys(a.docs).length > 0) || !!DOCS_PROFIL[a.profil];
    return a.type === 'update_client';
  });
}

const clean = (fields: any) => Object.fromEntries(Object.entries(fields || {}).filter(([k, v]) => FIELDS.includes(k) && v !== null && v !== undefined && v !== ''));

async function saveFile(app: string, id: string, slot: string, file: any) {
  const { bucket } = APPS[app];
  const { bytes } = await tgFile(file.id);
  const ext = (file.name.match(/\.[a-z0-9]+$/i)?.[0] || (file.mime === 'application/pdf' ? '.pdf' : '.jpg')).toLowerCase();
  const name = (file.name || 'fichier').replace(/\.[^.]*$/, '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w.-]+/g, '_').slice(-60) + ext;
  const old = await listFiles(bucket, `${id}/${slot}`);
  await upload(bucket, `${id}/${slot}/${name}`, bytes, file.mime);
  await removeFiles(bucket, old.filter((p: string) => p !== `${id}/${slot}/${name}`));
}

/** Range des octets déjà en mémoire dans le slot d'un client (comme saveFile, mais sans passer par Telegram). */
async function putSlotBytes(app: string, id: string, slot: string, bytes: Uint8Array, filename: string, mime: string) {
  const { bucket } = APPS[app];
  const ext = (filename.match(/\.[a-z0-9]+$/i)?.[0] || '.docx').toLowerCase();
  const name = (filename.replace(/\.[^.]*$/, '') || 'fichier').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w.-]+/g, '_').slice(-60) + ext;
  const old = await listFiles(bucket, `${id}/${slot}`);
  await upload(bucket, `${id}/${slot}/${name}`, bytes as unknown as ArrayBuffer, mime);
  await removeFiles(bucket, old.filter((p: string) => p !== `${id}/${slot}/${name}`));
}

async function apply(p: any) {
  const by = p.by, done: string[] = [];
  for (const a of p.actions) {
    try {
      const T = APPS[a.app]?.table;
      if (a.type === 'create_client') {
        const id = crypto.randomUUID();
        await putRow(T, id, { ...clean(a.fields), id, ajout: { by, pc: 'assistant', at: Date.now(), sent: false } }, by);
        if (a.attach && p.file) await saveFile(a.app, id, a.attach, p.file);
        done.push(`✅ ${nameOf(a.fields)} تزاد`);
        continue;
      }
      if (a.type === 'caisse') {
        const id = crypto.randomUUID();
        const op = { id, sens: a.sens === 'out' ? 'out' : 'in', cat: a.cat || (a.sens === 'out' ? 'divers-out' : 'divers-in'), montant: num(a.montant),
          date: a.date || today(), mode: a.mode || 'especes', client: a.client || '', note: a.note || '', par: by, cree: Date.now(), by };
        await putRow('caisse', id, op, by);
        done.push(`✅ الكاسة: ${op.sens === 'in' ? '+' : '−'}${op.montant} DH`);
        continue;
      }
      if (a.type === 'trad_add' || a.type === 'trad_update') {
        const keep = (f: any) => Object.fromEntries(Object.entries(f || {}).filter(([k, v]) => ['type', 'client', 'tel', 'de', 'vers', 'pages', 'traducteur', 'envoi', 'livraison', 'remise', 'etat', 'prix', 'paye', 'cout', 'coutPaye', 'notes'].includes(k) && v !== null && v !== undefined && v !== ''));
        if (a.type === 'trad_add') {
          const id = crypto.randomUUID(), year = today().slice(0, 4);
          const docs = (await allRows('traductions')).map(r => r.data || {});
          const max = docs.reduce((m: number, d: any) => { const x = /^T-(\d{4})-(\d+)$/.exec(d.num || ''); return x && x[1] === year ? Math.max(m, +x[2]) : m; }, 0);
          const doc = { etat: 'traducteur', ...keep(a.fields), id, num: `T-${year}-${String(max + 1).padStart(4, '0')}`, cree: Date.now(), by };
          await putRow('traductions', id, doc, by);
          done.push(`✅ الترجمة تزادت (${doc.num})`);
        } else {
          const d = await getRow('traductions', a.id);
          if (!d) { done.push('⚠️ الوثيقة ما بقاتش'); continue; }
          await putRow('traductions', a.id, { ...d, ...keep(a.fields) }, by);
          done.push(`✅ ${d.num || 'الترجمة'} تبدلات`);
        }
        continue;
      }
      if (a.type === 'add_task') {
        const team = (await getRow(T, TEAM)) || {};
        const t = { id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), cree: Date.now(), at: Date.now(), text: a.text, day: a.day || today(), clientId: a.id || undefined, by };
        await putRow(T, TEAM, { ...team, tasks: [...(team.tasks || []), t] }, by);
        done.push(`✅ المهمة تزادت (${fr(t.day)})`);
        continue;
      }
      if (a.type === 'task_done') {
        const team = (await getRow(T, TEAM)) || {};
        const isDone = a.done !== false;
        const tasks = (team.tasks || []).map((t: any) => (t.id === a.task ? { ...t, done: isDone, doneBy: isDone ? by : undefined, at: Date.now() } : t));
        await putRow(T, TEAM, { ...team, tasks }, by);
        done.push(isDone ? '✅ المهمة تعلمات «دارت»' : '✅ المهمة رجعات «باقي»');
        continue;
      }
      const c = await getRow(T, a.id);
      if (!c) { done.push('⚠️ الكليان ما بقاش موجود'); continue; }
      if (a.type === 'update_client') {
        await putRow(T, a.id, { ...c, ...clean(a.fields) }, by);
        done.push(`✅ ${nameOf(c)} تبدل`);
      } else if (a.type === 'add_payment') {
        const paye = Math.round((num(c.paye) + num(a.montant)) * 100) / 100;
        await putRow(T, a.id, { ...c, paye }, by);
        if (a.caisse) {
          const id = crypto.randomUUID();
          await putRow('caisse', id, { id, sens: 'in', cat: a.app === 'bls' ? 'rdv-es' : 'rdv-fr', montant: num(a.montant), date: today(), mode: a.mode || 'especes', client: nameOf(c), note: 'Assistant', par: by, cree: Date.now(), by }, by);
        }
        const reste = c.prix ? Math.max(0, num(c.prix) - paye) : null;
        done.push(`✅ ${nameOf(c)}: خالص ${paye} DH${reste != null ? ` · باقي ${reste} DH` : ''}`);
      } else if (a.type === 'set_rdv') {
        if (a.app === 'bls') {
          const reserve = { day: a.day, time: a.time || '', at: Date.now(), manual: true, ...(a.centre && { centre: a.centre }), ...(a.ref && { ref: a.ref }) };
          const fam = c.famille ? (await allRows(T)).filter(r => r.data?.famille === c.famille).map(r => r.data) : [c];
          for (const m of fam) { const x = { ...m, reserve, pret: false }; delete x.lettre; await putRow(T, m.id, x, by); }
          done.push(`✅ الموعد تسجل ${fam.length > 1 ? `للعائلة (${fam.length})` : 'لـ ' + nameOf(c)}`);
        } else {
          await putRow(T, a.id, { ...c, etape: 'rdv', rdvDate: a.day, rdvHeure: a.time || '', ...(a.centre && { rdvCentre: a.centre }) }, by);
          done.push(`✅ الموعد تسجل لـ ${nameOf(c)}`);
        }
      } else if (a.type === 'set_docs') {
        const f = JSON.parse(JSON.stringify(c.fiche || {}));
        if (DOCS_PROFIL[a.profil]) f.profil = a.profil;
        f.docs = f.docs || {};
        for (const [k, v] of Object.entries(a.docs || {})) if (['ok', 'na', 'miss'].includes(v as string)) f.docs[k] = { s: v, at: Date.now(), by };
        f.at = Date.now();
        await putRow(T, a.id, { ...c, fiche: f }, by);
        done.push(`✅ الفيشة ديال ${nameOf(c)} تبدلات`);
      } else if (a.type === 'move_file') {
        const { bucket } = APPS[a.app];
        const src = await listFiles(bucket, `${a.id}/${a.from}`);
        if (!src.length) { done.push(`⚠️ ما لقيت حتى وثيقة فـ ${a.from} ديال ${nameOf(c)}`); continue; }
        const destId = a.to_id || a.id;
        const old = await listFiles(bucket, `${destId}/${a.to}`);
        await removeFiles(bucket, old);
        for (const path of src) await moveFile(bucket, path, `${destId}/${a.to}/${path.split('/').pop()}`);
        const destName = a.to_id ? nameOf(await getRow(T, a.to_id)) : nameOf(c);
        done.push(`✅ الوثيقة تحولات من ${a.from} إلى ${a.to}${a.to_id ? ` ديال ${destName}` : ''}${old.length ? ' (اللي كانت تما تمسحات)' : ''}`);
      } else if (a.type === 'clear_rdv') {
        if (a.app === 'bls') {
          const fam = c.famille ? (await allRows(T)).filter(r => r.data?.famille === c.famille).map(r => r.data) : [c];
          for (const m of fam) { const x = { ...m }; delete x.reserve; delete x.lettre; await putRow(T, m.id, x, by); }
        } else {
          const x = { ...c }; delete x.rdvDate; delete x.rdvHeure; delete x.rdvCentre; if (x.etape === 'rdv') x.etape = 'complet';
          await putRow(T, a.id, x, by);
        }
        done.push(`✅ الموعد ديال ${nameOf(c)} تحيد`);
      } else if (a.type === 'attach_file' && p.file) {
        await saveFile(a.app, a.id, a.slot, p.file);
        done.push(`✅ الوثيقة تحفظات فـ ${nameOf(c)} (${a.slot})`);
      }
    } catch (e) { done.push('❌ ' + (e as Error).message); }
  }
  return done;
}

// ---------- conversation ----------
async function users() { return ((await aGet('users')) || {}) as Record<string, { name: string; at: number }>; }

async function onMessage(m: any) {
  const chat = m.chat.id, uid = String(m.from?.id || '');
  const text = (m.text || m.caption || '').trim();
  const us = await users();
  const join = text.match(/^\/start\s+(\S+)/) || text.match(/^\/code\s+(\S+)/);
  if (join) {
    if (join[1] !== env('JOIN_CODE')) return send(chat, '⛔ الكود غالط.');
    us[uid] = { name: m.from?.first_name || 'Équipe', at: Date.now() };
    await aPut('users', us);
    return send(chat, `👋 مرحبا ${us[uid].name}! دابا تقدر تصيفط ليا:\n• ✍️ ميساج: «محمد فايز خلص 500 درهم»\n• 🎙 أوديو بالدارجة\n• 📷 تصويرة باسبور ولا وثيقة\n• 📄 PDF ديال لتر الموعد\n• ❓ سؤال: «شكون عندو موعد هاد السيمانة؟»\nوكنسولك ديما قبل ما نسجل.\nباش تبدل سميتك: /nom Bilal`);
  }
  if (!us[uid]) return send(chat, '🔒 هاد البوت خاص بالوكالة. صيفط: /start والكود ديال الإكيب.');
  const nm = text.match(/^\/nom\s+(.{2,30})$/);
  if (nm) { us[uid].name = nm[1].trim(); await aPut('users', us); return send(chat, `✓ سميتك دابا: ${us[uid].name}`); }
  if (text === '/start' || text === '/aide') return send(chat, 'صيفط ليا أوديو، تصويرة، PDF ولا ميساج، وأنا نسجل فالدوسيات من بعد ما توافق ✅');
  if (/^\/(rapport|report)\b/i.test(text) || /^(التقرير|تقرير)(\s*شهري)?$/.test(text)) {
    await tg('sendChatAction', { chat_id: chat, action: 'typing' });
    return send(chat, monthlyReport(await loadAll()));
  }
  const by = us[uid].name;

  // 📄 Dossier Word — 1) l'agent envoie SON dossier client (.docx) : on le garde en attente du passeport
  const docFile = m.document;
  if (docFile && (/\.docx$/i.test(docFile.file_name || '') || /wordprocessingml/.test(docFile.mime_type || ''))) {
    const { bytes } = await tgFile(docFile.file_id);
    if (!looksLikeDossier(new Uint8Array(bytes))) return send(chat, '⚠️ هاد الملف ما شبهش لورقة الدوسي. صيفط ورقة الكليان العادية (المعلومات الشخصية).');
    await aPut('work:' + uid, { b64: b64(bytes), name: docFile.file_name || 'dossier.docx', at: Date.now() });
    return send(chat, '✅ توصّلت بورقة الكليان. دابا صيفط تصويرة الباسبور، ونكمّل فيها معلومات الباسبور (الاسم/التيليفون/الإيميل/العنوان كيبقاو بحالهم).');
  }

  // 📄 Dossier Word — 2) une photo de passeport arrive et une ورقة en attente → on remplit les cellules passeport
  const passId = m.photo?.length ? m.photo[m.photo.length - 1].file_id : '';
  const pending = passId ? await aGet('work:' + uid) : null;
  if (passId && pending?.b64 && Date.now() - (pending.at || 0) < 20 * 60000) {
    await tg('sendChatAction', { chat_id: chat, action: 'upload_document' });
    try {
      const { bytes } = await tgFile(passId);
      const fields = await extractDossier(`data:image/jpeg;base64,${b64(bytes)}`);
      if (!fields.passeport && !fields.naissance) return send(chat, '⚠️ ما قدرتش نقرا الباسبور مزيان. صيفط تصويرة واضحة ومضوية.');
      const filled = fillDossier(unb64(pending.b64), fields);
      const base = (fields.nom || pending.name.replace(/\.docx$/i, '') || 'dossier');
      const cname = base.replace(/[^\p{L}\p{N} _-]/gu, '').trim().replace(/\s+/g, '_') || 'dossier';
      // ranger aussi le dossier dans la fiche du client (slot «formulaire»), si on le retrouve par passeport
      let note = '';
      try {
        if (fields.passeport) {
          const d = await loadAll();
          const norm = (s: any) => String(s || '').replace(/\s/g, '').toUpperCase();
          let app = '', cl: any = null;
          for (const a of ['bls', 'tls']) { const c = (d as any)[a].clients.find((x: any) => norm(x.passeport) === norm(fields.passeport)); if (c) { app = a; cl = c; break; } }
          if (cl) { await putSlotBytes(app, cl.id, 'formulaire', filled, `${cname}.docx`, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'); note = `\n📎 وزدتو تا للملف ديال ${nameOf(cl)} (${APPS[app].label} — Formulaire).`; }
          else note = '\nℹ️ ما لقيتش هاد الكليان فالسيستيم، فما زدتوش للفيش — غير فالتليجرام.';
        }
      } catch (e) { note = '\n⚠️ ما قدرتش نزيدو للفيش: ' + (e as Error).message; }
      const r = await tgDocument(chat, filled, `${cname}.docx`, '📄 الدوسي معمّر بمعلومات الباسبور' + note);
      await aPut('work:' + uid, { b64: '', name: '', at: 0 }); // vider l'attente
      if (!r.ok) return send(chat, '⚠️ تعذّر إرسال الملف: ' + (r.description || ''));
      return;
    } catch (e) { return send(chat, '⚠️ وقع مشكل فتعمير الدوسي: ' + (e as Error).message); }
  }
  if (/^(\/?dossier|دوسي)$/i.test(text.trim()))
    return send(chat, '📄 باش نعمّر الدوسي: صيفط أول ورقة الكليان (ملف Word)، من بعد صيفط تصويرة الباسبور — ونكمّل فيها معلومات الباسبور ونرجّعها ليك.');

  // the message's file (photo, PDF, image, voice)
  let file: any = null;
  if (m.photo?.length) file = { id: m.photo[m.photo.length - 1].file_id, mime: 'image/jpeg', name: 'photo.jpg', kind: 'image' };
  else if (m.document) {
    const mime = m.document.mime_type || '';
    if (/pdf|image\//.test(mime)) file = { id: m.document.file_id, mime, name: m.document.file_name || 'document', kind: /pdf/.test(mime) ? 'pdf' : 'image' };
    else return send(chat, '⚠️ كنقبل غير PDF ولا التصاور.');
  } else if (m.voice || m.audio) {
    const v = m.voice || m.audio;
    file = { id: v.file_id, mime: v.mime_type || 'audio/ogg', name: 'vocal.ogg', kind: 'audio' };
  }
  if (!text && !file) return;

  await tg('sendChatAction', { chat_id: chat, action: 'typing' });
  const content: any[] = [{ type: 'text', text: text || (file?.kind === 'audio' ? '(vocal)' : '(fichier sans texte : comprends ce que c\'est et propose)') }];
  if (file) {
    const { bytes, path } = await tgFile(file.id);
    const data = b64(bytes);
    if (file.kind === 'image') content.push({ type: 'image_url', image_url: { url: `data:${file.mime};base64,${data}` } });
    else if (file.kind === 'pdf') content.push({ type: 'file', file: { filename: file.name, file_data: `data:application/pdf;base64,${data}` } });
    else content.push({ type: 'input_audio', input_audio: { data, format: (path.split('.').pop() || 'ogg').replace('oga', 'ogg') } });
  }

  const data = await loadAll();
  const ctx = [...data.bls.clients.map(c => clientLine('bls', c)), ...data.tls.clients.map(c => clientLine('tls', c))].join('\n');
  const memKey = 'mem:' + chat;
  const mem = ((await aGet(memKey)) || { h: [] }).h.filter((x: any) => Date.now() - x.at < 2 * 3600_000);
  const history = mem.flatMap((x: any) => [{ role: 'user', content: x.u }, { role: 'assistant', content: x.a }]);

  const freeCtx = [...data.bls.clients.map(c => clientLine('bls', c, true)), ...data.tls.clients.map(c => clientLine('tls', c, true))].join('\n');
  const out = await ask(by, ctx, taskLines(data).join('\n'), caisseText(data.caisse), tradText(data.trad), history, content, freeCtx);
  out.reply = [out.reply, ...extras(out)].filter(Boolean).join('\n');
  // Only a heading («ها هو التقرير:») and nothing under it: ask once more for the whole text.
  if (!(out.actions || []).length && /[:：]\s*$/.test(out.reply || '') && (out.reply || '').length < 160) {
    const again = await ask(by, ctx, taskLines(data).join('\n'), caisseText(data.caisse), tradText(data.trad),
      [...history, { role: 'user', content }, { role: 'assistant', content: JSON.stringify(out) }],
      [{ type: 'text', text: 'Ta réponse s\'arrête après le titre. Réécris la réponse COMPLÈTE dans "reply" (texte avec \\n, pas d\'objet), actions vides.' }], freeCtx);
    out.reply = [again.reply, ...extras(again)].filter(Boolean).join('\n') || out.reply;
  }
  const actions = valid(out.actions, data, !!file);
  await aPut(memKey, { h: [...mem, { at: Date.now(), u: (out.heard ? '🎙 ' + out.heard : text || '(fichier)') + (file && file.kind !== 'audio' ? ` [${file.kind}]` : ''), a: JSON.stringify({ reply: out.reply, actions }) }].slice(-6) });

  const head = (out.heard ? `🎙 سمعت: «${out.heard}»\n\n` : '') + (out.reply || '');
  if (!actions.length) return send(chat, head || 'ما فهمتش، عاود من فضلك 🙏');
  const id = rid();
  await aPut('p:' + id, { chat, by, at: Date.now(), actions, file: file && file.kind !== 'audio' ? file : null });
  return send(chat, `${head}\n\n${actions.map(a => describe(a, data)).join('\n')}`, {
    reply_markup: { inline_keyboard: [[{ text: '✅ سجّل', callback_data: 'ok:' + id }, { text: '❌ لا', callback_data: 'no:' + id }]] },
  });
}

async function onCallback(q: any) {
  const [what, id] = String(q.data || '').split(':');
  const chat = q.message?.chat?.id, msgId = q.message?.message_id;
  const us = await users();
  if (!us[String(q.from?.id)]) return tg('answerCallbackQuery', { callback_query_id: q.id, text: '🔒' });
  const p = await aGet('p:' + id);
  const strip = (extra: string) => tg('editMessageText', { chat_id: chat, message_id: msgId, text: `${q.message?.text || ''}\n\n${extra}`.slice(0, 4000) });
  if (!p) { await tg('answerCallbackQuery', { callback_query_id: q.id, text: 'ديجا تدار' }); return; }
  await delRow(A, 'p:' + id);
  if (what === 'no') { await tg('answerCallbackQuery', { callback_query_id: q.id, text: 'تلغى' }); return strip('❌ تلغى، ما تسجل والو.'); }
  await tg('answerCallbackQuery', { callback_query_id: q.id, text: '⏳' });
  const done = await apply({ ...p, by: us[String(q.from?.id)].name });
  return strip(done.join('\n'));
}

/** Un tag court pour un client : «N°12 Mohammed FAIZ». */
function tagOf(c: any) { return `${c.num != null && c.num !== '' ? 'N°' + c.num + ' ' : ''}${nameOf(c)}`; }

/** Rapport mensuel d'observations (déterministe, sans IA) : impayés, sans responsable, sans prix, docs manquants. */
function monthlyReport(data: any) {
  const mois = new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, month: 'long', year: 'numeric' }).format(new Date());
  const out: string[] = [`📊 التقرير الشهري — ${mois}`, `🗓 ${nowText()}`, ''];
  let any = false;
  for (const app of ['bls', 'tls'] as const) {
    const clients = (data[app].clients as any[]).filter(c => !c.archive);
    const parts: string[] = [];
    const block = (title: string, items: string[], cap: number) => {
      if (!items.length) return;
      parts.push(`${title} — ${items.length}:\n` + items.slice(0, cap).map(s => '  • ' + s).join('\n') +
        (items.length > cap ? `\n  … +${items.length - cap}` : ''));
    };

    // 💰 بلا خلاص (reste à payer > 0)
    const unpaid = clients
      .map(c => ({ c, reste: (c.prix != null && c.prix !== '') ? num(c.prix) - num(c.paye) : 0 }))
      .filter(x => x.reste > 0).sort((a, b) => b.reste - a.reste);
    if (unpaid.length) {
      const tot = unpaid.reduce((s, x) => s + x.reste, 0);
      block(`💰 بلا خلاص (الباقي ${tot} DH)`, unpaid.map(x => `${tagOf(x.c)} — باقي ${x.reste} DH`), 25);
    }
    // ❓ ما عرف شكون ولاها (pas de responsable enregistré)
    block('❓ ما مسجلش شكون زادها', clients.filter(c => !(c.ajout && c.ajout.by)).map(tagOf), 25);
    // 💸 بلا ثمن (prix non saisi)
    block('💸 ما تسجلش الثمن', clients.filter(c => c.prix == null || c.prix === '').map(tagOf), 20);
    // 📋 نواقص فالوثائق (d'après la fiche 📋)
    block('📋 نواقص فالوثائق', clients.map(c => ({ c, f: ficheLine(c) })).filter(x => x.f.includes('manque:'))
      .map(x => `${tagOf(x.c)} — ${x.f.split('manque:')[1].trim()}`), 20);

    if (parts.length) { any = true; out.push(`── ${APPS[app].label} ──`, ...parts, ''); }
  }
  if (!any) out.push('✅ ما كاين حتى ملاحظة هاد الشهر. كلشي مضبوط.');
  out.push('—', '🤖 Al Wasit — تقرير تلقائي');
  return out.join('\n');
}

/** Envoie le rapport mensuel en privé à chaque membre de l'équipe. */
async function broadcastReport() {
  const txt = monthlyReport(await loadAll());
  const us = await users();
  let n = 0;
  for (const uid of Object.keys(us)) { try { await send(Number(uid), txt); n++; } catch (_) { /* membre qui a bloqué le bot */ } }
  return { n, total: Object.keys(us).length, txt };
}

async function handle(u: any) {
  const chat = u.message?.chat?.id;
  try {
    if (u.callback_query) await onCallback(u.callback_query);
    else if (u.message) await onMessage(u.message);
  } catch (e) {
    console.error(e);
    if (chat) await send(chat, '⚠️ وقع مشكل: ' + (e as Error).message);
  }
}

Deno.serve(async req => {
  const url = new URL(req.url);
  // One-time setup from the phone: open …/functions/v1/assistant?setup=<WEBHOOK_SECRET>
  if (req.method === 'GET') {
    // Rapport mensuel appelé par le Cron Supabase : …/assistant?rapport=<WEBHOOK_SECRET>[&envoi=1]
    const rap = (url.searchParams.get('rapport') || '').trim();
    if (rap) {
      const H = { 'Content-Type': 'text/plain; charset=utf-8' };
      if (rap !== SECRET()) return new Response('⛔ rapport= ne correspond pas à WEBHOOK_SECRET', { status: 403, headers: H });
      if (url.searchParams.get('envoi') === '1') {
        const r = await broadcastReport();
        return new Response(`✅ Rapport envoyé à ${r.n}/${r.total} membre(s).\n\n${r.txt}`, { headers: H });
      }
      return new Response(monthlyReport(await loadAll()), { headers: H }); // aperçu, rien n'est envoyé
    }
    const given = (url.searchParams.get('setup') || '').trim();
    if (!given) return new Response('Al Wasit assistant ✓', { status: 200 });
    if (given !== SECRET()) return new Response('⚠️ setup= ne correspond pas à WEBHOOK_SECRET (' + given.length + ' / ' + SECRET().length + ' caractères)', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    const missing = ['TELEGRAM_TOKEN', 'OPENROUTER_KEY', 'JOIN_CODE', 'WEBHOOK_SECRET'].filter(k => !env(k));
    if (missing.length) return new Response('Secrets manquants : ' + missing.join(', '), { status: 200 });
    const hook = `${SB}/functions/v1/assistant`;
    const r = await tg('setWebhook', { url: hook, secret_token: await hookToken(), allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
    await tg('setMyCommands', { commands: [
      { command: 'dossier', description: '📄 عمّر الدوسي من تصويرة الباسبور' },
      { command: 'rapport', description: '📊 التقرير الشهري' },
      { command: 'aide', description: 'كيفاش كيخدم' },
      { command: 'nom', description: 'بدّل سميتك' },
    ] });
    const t = await getRow(A, 'users').then(() => '✓ table assistant OK', e => '✗ table assistant : ' + e.message);
    return new Response(`${r.ok ? '✅ Webhook installé' : '❌ ' + r.description}\n${t}\nModèle : ${MODEL}\nGratuit (texte) : ${env('GEMINI_KEY') ? '✓ ' + FREE_MODEL() : '— (pas de GEMINI_KEY)'}`, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (!SECRET() || req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== await hookToken()) return new Response('forbidden', { status: 403 });
  const update = await req.json().catch(() => null);
  if (update) {
    const job = handle(update);
    // Answer Telegram at once; the work goes on in the background.
    // @ts-ignore EdgeRuntime exists on Supabase
    if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(job); else await job;
  }
  return new Response('ok');
});
