// Bot de Telegram dos Pedidos P&B (Supabase Edge Function "telegram-pedidos").
// Segredo necessário: TELEGRAM_TOKEN. "Verify JWT" tem de estar desligado: quem valida os pedidos é o próprio código.
const env = (k) => Deno.env.get(k) || '';
const TG = env('TELEGRAM_TOKEN').trim(), SB = env('SUPABASE_URL');
const CHAVE = env('SUPABASE_SERVICE_ROLE_KEY') || Object.values(JSON.parse(env('SUPABASE_SECRET_KEYS') || '{}'))[0] || '';
const P3 = ['1,5 kg', '500 g', '300 g'];
const PADRAO = [['Biscoitos de Manteiga', P3], ['Biscoitos de Azeite', P3], ['Biscoitos de Noz', P3], ['Biscoitos de Mel', P3], ['Biscoitos de Limão', P3], ['Biscoitos de Areia', P3], ['Bolo de Coco', P3], ['Mimos de Canela', P3], ['Bolema', P3], ['Palitos', P3], ['Bolo Rei', ['1 kg']], ['Rolos de Canela', ['Unidade']], ['Meia Torta', ['Unidade']], ['Bolo Finto Grande', ['Unidade']], ['Bolo Finto Esse', ['Unidade']]].map(([nome, f]) => ({ nome, f }));

/* ── ligações ── */
async function db(path, o = {}) {
  const r = await fetch(`${SB}/rest/v1/${path}`, { ...o, headers: { 'Content-Type': 'application/json', apikey: CHAVE, ...(CHAVE.startsWith('eyJ') ? { Authorization: `Bearer ${CHAVE}` } : {}), ...o.headers } });
  const t = await r.text();
  if (!r.ok) throw Error(`base de dados ${r.status}: ${t}`);
  return t ? JSON.parse(t) : null;
}
async function tg(metodo, corpo) {
  const r = await fetch(`https://api.telegram.org/bot${TG}/${metodo}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) });
  const j = await r.json();
  if (!j.ok) console.error(metodo, j.description);
  return j;
}
const cfg = async (chave) => (await db(`pedidos_config?chave=eq.${encodeURIComponent(chave)}`))[0]?.valor;
const poeCfg = (chave, valor) => db('pedidos_config?on_conflict=chave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({ chave, valor }) });
const tiraCfg = (chave) => db(`pedidos_config?chave=eq.${encodeURIComponent(chave)}`, { method: 'DELETE' });
async function segredo() {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('webhook:' + TG));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ── texto e datas ── */
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Tira acentos e maiúsculas sem mudar o comprimento, para as posições baterem certo com o original
const nrm = (s) => [...Array(s.length)].map((_, i) => { const c = s[i].normalize('NFD')[0].toLowerCase(); return c.length === 1 ? c : s[i]; }).join('');
const soma = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const diaLongo = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('pt-PT', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const hojeEm = (seg) => new Date(seg * 1000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Lisbon' });
const SEM = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];
const MES = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const PRE = '(?:\\b(?:para|pra|p/|ate|entregar|entrega)\\s+)?(?:\\b(?:a|o|na|no|ao|as|em)\\s+)?(?:(?:proxim[ao]|dia)\\s+)?';
function data(a, m, d) { const x = new Date(Date.UTC(a, m - 1, d, 12)); return x.getUTCMonth() === m - 1 && x.getUTCDate() === d ? x.toISOString().slice(0, 10) : null; }
// Procura uma data; devolve {iso, i, n} com a posição no texto
function achaData(t, hoje) {
  const [a, m, d] = hoje.split('-').map(Number); let r;
  const com = (iso) => ({ iso, i: r.index, n: r[0].length });
  if ((r = new RegExp(PRE + '\\b(\\d{1,2})\\s*(?:[/-]\\s*(\\d{1,2})(?:[/-](\\d{4}|\\d{2}))?|\\s+de\\s+(' + MES.join('|') + ')(?:\\s+de\\s+(\\d{4}))?)\\b').exec(t))) {
    const mes = r[4] ? MES.indexOf(r[4]) + 1 : +r[2]; let ano = +(r[3] || r[5] || 0); if (ano && ano < 100) ano += 2000;
    let iso = data(ano || a, mes, +r[1]); if (iso && !ano && iso < hoje) iso = data(a + 1, mes, +r[1]);
    if (iso) return com(iso);
  }
  if ((r = new RegExp(PRE.replace('(?:(?:proxim[ao]|dia)\\s+)?', '') + '\\bdia\\s+(\\d{1,2})\\b').exec(t))) {
    let iso = data(a, m, +r[1]); if (!iso || iso < hoje) iso = data(m === 12 ? a + 1 : a, m === 12 ? 1 : m + 1, +r[1]);
    if (iso) return com(iso);
  }
  if ((r = new RegExp(PRE + '\\b(depois de amanha|amanha|hoje)\\b').exec(t))) return com(soma(hoje, { hoje: 0, amanha: 1 }[r[1]] ?? 2));
  if ((r = new RegExp(PRE + '\\b(' + SEM.join('|') + ')(?:[\\s-]*feira)?\\b').exec(t))) {
    const w = new Date(hoje + 'T12:00:00Z').getUTCDay(); return com(soma(hoje, ((SEM.indexOf(r[1]) - w + 6) % 7) + 1));
  }
  return null;
}

/* ── perceber a encomenda ── */
const VAZIO = new Set('de da do das dos e a o as os com para x un uni unid unidade unidades cada mais quero queria pf por favor'.split(' '));
const GEN = new Set(['biscoito', 'bolo']);
const raiz = (w) => (w.length > 3 ? w.replace(/oes$/, 'ao').replace(/(z|r)es$/, '$1').replace(/s$/, '') : w);
const palavras = (s) => (s.match(/[a-z]+/g) || []).filter((w) => !VAZIO.has(w)).map(raiz);
function perto(a, b) { // até uma letra trocada, a mais ou a menos
  if (a === b) return true; if (a.length < 5 || b.length < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}
function achaProduto(ws, prods) {
  let top = 0, l = [];
  for (const p of prods) {
    const pw = palavras(nrm(p.nome)); let s = 0; const us = new Set();
    for (const w of pw) { const u = ws.find((x) => perto(x, w)); if (u) { s += GEN.has(w) ? 1 : 3; us.add(u); } }
    if (s < 3 && !(s && pw.every((w) => GEN.has(w)))) continue;
    if (s > top) { top = s; l = [{ p, us }]; } else if (s === top) l.push({ p, us });
  }
  return l;
}
const PESO = [[/\b(?:1[.,]5(?:0+)?\s*(?:kg|kilos?|quilos?|k)|1500\s*g(?:r|rs|ramas?)?|(?:um\s+)?(?:quilo|kilo) e meio)\b/g, '1,5 kg'], [/\b(?:0?[.,]5\s*(?:kg|k)|500\s*g(?:r|rs|ramas?)?|meio\s+(?:quilo|kilo|kg))\b/g, '500 g'], [/\b(?:0?[.,]3\s*(?:kg|k)|300\s*g(?:r|rs|ramas?)?)\b/g, '300 g'], [/\b1\s*(?:kg|kilo|quilo|k)\b/g, '1 kg']];
const NUM = { um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10 };

function perceber(texto, hoje, prods, clientes = []) {
  let o = texto.normalize('NFC').replace(/[*_`]/g, ' ').replace(/^\/pedido(@\w+)?\s*/i, ''), t = nrm(o);
  const tira = (i, n) => { const v = o.slice(i, i + n); o = o.slice(0, i) + ' '.repeat(n) + o.slice(i + n); t = t.slice(0, i) + ' '.repeat(n) + t.slice(i + n); return v.trim(); };
  const R = { cliente: '', telefone: null, data: null, items: [], notas: [], faltas: [], reagir: false }; let r;
  if ((r = /(?:\+?351\s?)?\b9\d{2}[ .]?\d{3}[ .]?\d{3}\b/.exec(t))) R.telefone = tira(r.index, r[0].length);
  if ((r = /\b(?:as|pelas|ate as)\s+\d{1,2}(?:\s*h\s*\d{0,2}|:\d{2})(?!\w)|\b\d{1,2}(?:h\d{0,2}|:\d{2})\b/.exec(t))) R.notas.push(tira(r.index, r[0].length));
  if ((r = achaData(t, hoje))) { R.data = r.iso; tira(r.i, r.n); }
  // Cliente: antes dos dois pontos, na primeira linha, ou antes da primeira quantidade
  let fim = t.indexOf(':'), ini;
  if (fim >= 0) ini = fim + 1;
  else {
    const sep = /[\n;]|,(?!\d)/g; let p = 0; fim = 0; ini = 0;
    while (p <= t.length) { sep.lastIndex = p; const s = sep.exec(t), f = s ? s.index : t.length, seg = t.slice(p, f);
      if (seg.trim()) { const q = /\d|\b(?:um|uma|dois|duas|tres|meia duzia)\b/.exec(seg); fim = q ? p + q.index : f; ini = q ? fim : f;
        if (q && achaProduto(palavras(t.slice(p, fim)), prods).length) { fim = ini = p; } break; }
      if (!s) break; p = f + 1; }
  }
  R.cliente = o.slice(0, fim).replace(/\s+/g, ' ').replace(/^[\s,.;:–-]+|[\s,.;:–-]+$/g, '').replace(/^(?:encomenda|pedido)\s+(?:d[aeo]s?\s+)?/i, '').replace(/\s+(?:quer|pediu|pede)$/i, '');
  const c = clientes.find((x) => nrm(x.cliente) === nrm(R.cliente)); if (c) { R.cliente = c.cliente; R.telefone ||= c.telefone || null; }
  let bo = o.slice(ini), b = t.slice(ini);
  const troca = (re, f) => { let x = '', y = '', p = 0; for (const m of b.matchAll(re)) { const v = f(m); x += b.slice(p, m.index) + v; y += bo.slice(p, m.index) + v; p = m.index + m[0].length; } b = x + b.slice(p); bo = y + bo.slice(p); };
  PESO.forEach(([re], i) => troca(re, () => ` §${'abcd'[i]} `));
  troca(/\bmeia\s+duzia\b/g, () => '6'); troca(/\b(?:(\d+|uma|duas|tres)\s+)?duzias?\b/g, (m) => String(12 * (+m[1] || NUM[m[1]] || 1)));
  troca(new RegExp('\\b(?:' + Object.keys(NUM).join('|') + ')\\b', 'g'), (m) => String(NUM[m[0]]));
  troca(/\b(?:caixas?|cxs?)\b/g, () => ' §a ');
  // Partir em linhas de produto
  const partes = []; let pos = 0;
  const corte = (f) => { if (b.slice(pos, f).trim()) partes.push([b.slice(pos, f), bo.slice(pos, f).trim()]); };
  for (const m of b.matchAll(/[\n;+]|,(?!\d)|(?<!\d),|\se\s|\.(?=\s|$)/g)) { corte(m.index); pos = m.index + m[0].length; } corte(b.length);
  const segs = [];
  for (const [s, so] of partes) {
    const qs = [...s.matchAll(/(?<![\d.,§])\d+(?![\d.,]*\d)/g)].map((m) => m.index);
    if (qs.length < 2) { segs.push([s, so]); continue; }
    const frente = !/[a-z]/.test(s.slice(0, qs[0]).replace(/§[a-d]/g, ''));
    const cs = frente ? qs.slice(1) : qs.slice(0, -1).map((i) => i + /^\d+/.exec(s.slice(i))[0].length); let p = 0;
    for (const i of [...cs, s.length]) { segs.push([s.slice(p, i), s.slice(p, i).trim()]); p = i; }
  }
  let ult = null;
  for (const [s, so] of segs) {
    const marcas = [...new Set((s.match(/§[a-d]/g) || []))].map((x) => PESO['abcd'.indexOf(x[1])][1]);
    const limpo = s.replace(/§[a-d]/g, ' '), qm = /\d+(?:[.,]\d+)?/.exec(limpo), ws = palavras(limpo.replace(/\b\d+\s*(?:kg|kilos?|quilos?|gr?)\b/g, ' '));
    let l = achaProduto(ws, prods);
    if (l.length > 1 && marcas.length) { const x = l.filter((y) => marcas.every((k) => y.p.f.includes(k))); if (x.length) l = x; }
    if (!qm && !marcas.length) l = l.filter((x) => [...x.us].some((u) => palavras(nrm(x.p.nome)).includes(u))); // sem quantidade, só nomes exatos
    let p = null, us = new Set();
    const ver = so.replace(/§([a-d])/g, (_, k) => PESO['abcd'.indexOf(k)][1]).replace(/\s+/g, ' ');
    if (l.length > 1) { R.reagir ||= !!(qm || marcas.length); R.faltas.push(`“${ver}” pode ser ${l.map((x) => x.p.nome).join(' ou ')}`); continue; }
    if (l.length) { p = l[0].p; us = l[0].us; } else if (!ws.length && ult && marcas.length) p = ult;
    if (!p) { if (qm || marcas.length) R.faltas.push(`não percebi “${ver}”`); else if (ws.length) R.notas.push(ver); continue; }
    ult = p; if (qm || marcas.length) R.reagir = true;
    const q = qm ? Number(qm[0].replace(',', '.')) : 1;
    if (!Number.isInteger(q) || q < 1 || q > 9999 || /\d\s*(?:kg|kilo|quilo|gr?\b)/.test(limpo)) { R.faltas.push(`não percebi a quantidade em “${ver}”`); continue; }
    const f = marcas.length === 1 && p.f.includes(marcas[0]) ? marcas[0] : !marcas.length && p.f.length === 1 ? p.f[0] : null;
    if (!f) { R.faltas.push(marcas.length ? `${p.nome} não existe em ${marcas.join(' e ')} (há em ${p.f.join(', ')})` : `o peso de ${p.nome} (${p.f.join(', ')})`); continue; }
    const resto = ws.filter((w) => !us.has(w) && !GEN.has(w) && w !== 'saco'); if (resto.length) R.notas.push(ver);
    const ja = R.items.find((x) => x.p === p.nome && x.f === f); if (ja) ja.q += q; else R.items.push({ p: p.nome, f, q });
  }
  if (!R.cliente) R.faltas.unshift('o nome do cliente');
  if (!R.data) R.faltas.unshift('o dia');
  if (!R.items.length && !R.faltas.some((x) => /[“(]/.test(x))) R.faltas.push('os produtos');
  R.notas = R.notas.join('; ') || null;
  return R;
}
const linhas = (items) => items.map((i) => `${i.q} × ${esc(i.p)}${i.f === 'Unidade' ? '' : ', ' + i.f}`).join('\n');
const resumo = (P) => `<b>${esc(P.cliente || 'Cliente?')}</b>\n${P.data ? diaLongo(P.data) : 'Dia?'}\n\n${linhas(P.items) || 'Sem produtos'}${P.notas ? `\n\nNotas: ${esc(P.notas)}` : ''}`;
const AJUDA = 'Escreve a encomenda assim:\n\n<code>Café Central, terça: 3 manteiga 1,5kg, 2 meia torta</code>\n\nEu mostro o que percebi e só guardo depois de carregares em Confirmar.\n\nPara saber o que falta fazer, escreve <code>o que falta para terça?</code>';

async function falta(txt, hoje) {
  let dia = achaData(nrm(txt), hoje)?.iso;
  if (!dia) dia = (await db(`pedidos?select=data_entrega&estado=eq.por_fazer&order=data_entrega&limit=1`))[0]?.data_entrega;
  if (!dia) return 'Não falta fazer nada. Não há pedidos por fazer.';
  const m = new Map(), ps = await db(`pedidos?select=items&estado=eq.por_fazer&data_entrega=eq.${dia}`);
  for (const p of ps) for (const i of p.items) { const k = i.p + '|' + i.f; if (m.has(k)) m.get(k).q += +i.q; else m.set(k, { ...i, q: +i.q }); }
  return ps.length ? `<b>Falta fazer para ${diaLongo(dia)}</b>\n\n${linhas([...m.values()].sort((a, b) => a.p.localeCompare(b.p)))}` : `Não há nada por fazer para ${diaLongo(dia)}.`;
}

/* ── mensagens ── */
async function tratar(u) {
  const msg = u.message, cb = u.callback_query, chat = msg?.chat || cb?.message?.chat; if (!chat) return;
  const lig = (await cfg('telegram')) || { chats: [] };
  if (msg?.migrate_to_chat_id && lig.chats.includes(chat.id)) return void await poeCfg('telegram', { ...lig, chats: [...lig.chats.filter((x) => x !== chat.id), msg.migrate_to_chat_id] });
  if (!lig.chats.includes(chat.id)) {
    if (cb) await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Esta conversa não está autorizada.' });
    else if (msg.text?.startsWith('/')) await tg('sendMessage', { chat_id: chat.id, text: `Esta conversa ainda não está autorizada.\nNúmero: ${chat.id}` });
    return;
  }
  if (cb) {
    const [ac, k] = (cb.data || '').split(':'), chave = `tg:${chat.id}:${k}`, P = await cfg(chave), quem = esc(cb.from.first_name || '');
    if (!P) return void await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Este pedido já foi tratado.' });
    if (ac === 'ok') await db('pedidos?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates' }, body: JSON.stringify({ id: P.id, cliente: P.cliente, telefone: P.telefone, data_entrega: P.data, items: P.items, notas: P.notas }) });
    await tiraCfg(chave);
    await tg('answerCallbackQuery', { callback_query_id: cb.id, text: ac === 'ok' ? 'Pedido guardado' : 'Cancelado' });
    return void await tg('editMessageText', { chat_id: chat.id, message_id: cb.message.message_id, parse_mode: 'HTML', text: ac === 'ok' ? `✅ Guardado por ${quem}\n\n${resumo(P)}` : `Cancelado por ${quem}: ${esc(P.cliente)}, ${diaLongo(P.data)}` });
  }
  const txt = msg.text; if (!txt || msg.from?.is_bot) return;
  const diz = (text, x = {}) => tg('sendMessage', { chat_id: chat.id, text, parse_mode: 'HTML', reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true }, ...x });
  if (/^\/(start|ajuda|help)\b/.test(txt)) return void await diz(AJUDA);
  const hoje = hojeEm(msg.date), n = nrm(txt);
  if (/^\/falta\b/.test(txt) || /\bfalta(?:m)?\b.*(?:\?|\bfazer\b|\bpara\b)/.test(n) && !n.includes(':')) return void await diz(await falta(txt, hoje));
  const [prods, clientes] = await Promise.all([cfg('produtos'), db('pedidos?select=cliente,telefone&order=created_at.desc&limit=500')]);
  const P = perceber(txt, hoje, prods || PADRAO, clientes);
  if (!P.reagir) { if (chat.type === 'private' || /^\/pedido\b/.test(txt)) await diz('Não percebi nenhuma encomenda. ' + AJUDA); return; }
  if (P.faltas.length) return void await diz(`${resumo(P)}\n\n⚠️ <b>Ainda não guardei.</b> Falta:\n${P.faltas.map((x) => '• ' + esc(x)).join('\n')}\n\nCorrige e envia a encomenda completa outra vez.`);
  await poeCfg(`tg:${chat.id}:${msg.message_id}`, { id: crypto.randomUUID(), cliente: P.cliente, telefone: P.telefone, data: P.data, items: P.items, notas: P.notas });
  await diz(`${resumo(P)}\n\nEstá certo?`, { reply_markup: { inline_keyboard: [[{ text: 'Confirmar', callback_data: `ok:${msg.message_id}` }, { text: 'Cancelar', callback_data: `no:${msg.message_id}` }]] } });
}

Deno.serve(async (req) => {
  if (!TG) return new Response('Falta o TELEGRAM_TOKEN', { status: 500 });
  if (req.method === 'GET') { // liga o bot a este endereço; pode repetir-se sem problema
    const r = await tg('setWebhook', { url: `${SB}/functions/v1/telegram-pedidos`, secret_token: await segredo(), allowed_updates: ['message', 'callback_query'] });
    return new Response(r.ok ? 'Bot ligado' : 'Erro: ' + r.description, { status: r.ok ? 200 : 500 });
  }
  if (req.headers.get('x-telegram-bot-api-secret-token') !== await segredo()) return new Response('não', { status: 401 });
  const u = await req.json();
  try { await tratar(u); } catch (e) {
    console.error(e);
    const chat = u.message?.chat || u.callback_query?.message?.chat;
    if (u.callback_query) await tg('answerCallbackQuery', { callback_query_id: u.callback_query.id, text: 'Deu erro e não ficou guardado. Tenta outra vez.', show_alert: true });
    else if (chat) await tg('sendMessage', { chat_id: chat.id, text: 'Deu erro e não ficou guardado. Tenta outra vez daqui a pouco.' });
  }
  return new Response('ok');
});
