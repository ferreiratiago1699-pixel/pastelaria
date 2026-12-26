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

// Todos os dias referidos: "terça e quarta", "dias 29 e 30", "de terça a quinta". Em resto fica o texto sem os dias
function achaDias(txt, hoje) {
  let t = nrm(txt).replace(/\bamanha\s+e\s+depois\b(?!\s+de)/g, 'amanha e depois de amanha')
    .replace(new RegExp('\\b(\\d{1,2})((?:\\s*(?:,|e|a)\\s*\\d{1,2})+)\\s+de\\s+(' + MES.join('|') + ')\\b', 'g'), (_, a, b, m) => `${a} de ${m}${b.replace(/\d{1,2}/g, (x) => `${x} de ${m}`)}`)
    .replace(/\bdias?\s+(\d{1,2})((?:\s*(?:,|e|a|ate)\s*\d{1,2})+)\b(?!\s*(?:[/-]|de\s))/g, (_, a, b) => `dia ${a}${b.replace(/\d{1,2}/g, (x) => `dia ${x}`)}`).replace(/\bdias\b/g, 'dia');
  const l = []; let r; const lim = t;
  while (l.length < 15 && (r = achaData(t, hoje))) { l.push(r); t = t.slice(0, r.i) + ' '.repeat(r.n) + t.slice(r.i + r.n); }
  l.sort((a, b) => a.i - b.i); const dias = new Set();
  l.forEach((d, i) => {
    const a = l[i - 1];
    if (a && /^[\s-]*(?:a|ate)\b/.test(lim.slice(a.i + a.n, d.i + d.n))) { // intervalo
      let f = d.iso; if (f < a.iso) f = soma(f, 7); for (let x = a.iso, k = 0; x <= f && k < 14; x = soma(x, 1), k++) dias.add(x);
    } else dias.add(d.iso);
  });
  return { dias: [...dias].sort(), resto: t.replace(/[^a-z0-9]+/g, ' ').trim() };
}
const PALDIAS = new Set('o os a as e de do da dos das com mais para total totais pedido pedidos encomenda encomendas junta juntar junto juntos soma somar dia dias tudo quanto qual'.split(' '));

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
const KG = 'Ao quilo'; // produto vendido ao peso: cada encomenda diz o peso
const nomePeso = (g) => (g < 1000 ? `${g} g` : `${String(Math.round(g) / 1000).replace('.', ',')} kg`);
const gramas = (f) => { const m = /^(\d+(?:,\d+)?) (kg|g)$/.exec(f); return m ? Math.round(+m[1].replace(',', '.') * (m[2] === 'kg' ? 1000 : 1)) : 0; };
const PESO = /(?<![\d.,])(\d*[.,]?\d+)\s*(kg|kilos?|quilos?|k|g|grs?|gramas?)\b/g;
const lePeso = (m) => { const g = Math.round(+m[1].replace(',', '.') * (m[2][0] === 'g' ? 1 : 1000)); return g > 0 && g <= 100000 ? nomePeso(g) : null; };
const MEIOS = [[/\b(\d+|um|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez)\s*(?:quilos?|kilos?|kg)\s+e\s+meio\b/g, (m) => `${(+m[1] || NUM[m[1]]) + 0.5} kg`], [/\b(?:quilo|kilo)\s+e\s+meio\b/g, () => '1.5 kg'], [/\bmeio\s+(?:quilo|kilo|kg)\b/g, () => '0.5 kg']];
const vende = (p, f) => p.f.includes(f) || (p.f.includes(KG) && gramas(f) > 0);
const ordemF = (a, b) => (gramas(b) || (b === KG ? -1 : 0)) - (gramas(a) || (a === KG ? -1 : 0));
const NUM = { um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10 };

// so: a mensagem só traz produtos (resposta a um botão); base: produtos do pedido a mudar; zero: aceita quantidade 0
function perceber(texto, hoje, prods, clientes = [], { so = false, base = null, zero = false } = {}) {
  let o = texto.normalize('NFC').replace(/[*_`]/g, ' ').replace(/^\/pedido(@\w+)?\s*/i, ''), t = nrm(o);
  const tira = (i, n) => { const v = o.slice(i, i + n); o = o.slice(0, i) + ' '.repeat(n) + o.slice(i + n); t = t.slice(0, i) + ' '.repeat(n) + t.slice(i + n); return v.trim(); };
  const R = { cliente: '', telefone: null, data: null, items: [], notas: [], faltas: [], reagir: false }; let r;
  if ((r = /(?:\+?351\s?)?\b9\d{2}[ .]?\d{3}[ .]?\d{3}\b/.exec(t))) R.telefone = tira(r.index, r[0].length);
  if ((r = /\b(?:as|pelas|ate as)\s+\d{1,2}(?:\s*h\s*\d{0,2}|:\d{2})(?!\w)|\b\d{1,2}(?:h\d{0,2}|:\d{2})\b/.exec(t))) R.notas.push(tira(r.index, r[0].length));
  if ((r = achaData(t, hoje))) { R.data = r.iso; tira(r.i, r.n); }
  // Cliente: antes dos dois pontos, na primeira linha, ou antes da primeira quantidade
  let fim = t.indexOf(':'), ini;
  const conhecido = fim < 0 && !so && clientes.map((x) => nrm(x.cliente)).filter((x) => {
    const a = t.search(/\S/), resto = t.slice(a + x.length); if (a < 0 || !x || !t.startsWith(x, a) || !/^[\s,;]/.test(resto)) return false;
    const w = /^[\s,;]*(?:mais\s+)?([a-z]+|\d)/.exec(resto)?.[1]; return !!w && (/\d/.test(w) || w in NUM || w === 'meia' || achaProduto([raiz(w)], prods).length > 0);
  }).sort((a, b) => b.length - a.length)[0];
  if (so) fim = ini = 0;
  else if (fim >= 0) ini = fim + 1;
  else if (conhecido) fim = ini = t.search(/\S/) + conhecido.length;
  else {
    const sep = /[\n;]|,(?!\d)/g; let p = 0; fim = 0; ini = 0;
    while (p <= t.length) { sep.lastIndex = p; const s = sep.exec(t), f = s ? s.index : t.length, seg = t.slice(p, f);
      if (seg.trim()) { const q = /\d|\b(?:um|uma|dois|duas|tres|meia duzia)\b/.exec(seg); fim = q ? p + q.index : f; ini = q ? fim : f;
        if (q && achaProduto(palavras(t.slice(p, fim)), prods).length) { fim = ini = p; } break; }
      if (!s) break; p = f + 1; }
  }
  R.cliente = o.slice(0, fim).replace(/\s+/g, ' ').replace(/^[\s,.;:–-]+|[\s,.;:–-]+$/g, '').replace(/^(?:encomenda|pedido)\s+(?:d[aeo]s?\s+)?/i, '').replace(/\s+(?:quer|pediu|pede|mais|com)$/i, '');
  const c = clientes.find((x) => nrm(x.cliente) === nrm(R.cliente)); if (c) { R.cliente = c.cliente; R.telefone ||= c.telefone || null; }
  let bo = o.slice(ini), b = t.slice(ini);
  const troca = (re, f) => { let x = '', y = '', p = 0; for (const m of b.matchAll(re)) { const v = f(m); x += b.slice(p, m.index) + v; y += bo.slice(p, m.index) + v; p = m.index + m[0].length; } b = x + b.slice(p); bo = y + bo.slice(p); };
  const W = ['1,5 kg'], marca = (f) => { let i = W.indexOf(f); if (i < 0) i = W.push(f) - 1; return ` §${String.fromCharCode(97 + Math.min(i, 25))} `; }, daMarca = (c) => W[c.charCodeAt(0) - 97];
  for (const [re, f] of MEIOS) troca(re, f);
  troca(/\bmeia\s+duzia\b/g, () => '6'); troca(/\b(?:(\d+|uma|duas|tres)\s+)?duzias?\b/g, (m) => String(12 * (+m[1] || NUM[m[1]] || 1)));
  troca(new RegExp('\\b(?:' + Object.keys(NUM).join('|') + ')\\b', 'g'), (m) => String(NUM[m[0]]));
  troca(PESO, (m) => { const f = lePeso(m); return f ? marca(f) : m[0]; });
  troca(/\b(?:caixas?|cxs?)\b/g, () => ' §a ');
  // Partir em linhas de produto
  const partes = []; let pos = 0;
  const corte = (f) => { if (b.slice(pos, f).trim()) partes.push([b.slice(pos, f), bo.slice(pos, f).trim()]); };
  for (const m of b.matchAll(/[\n;+]|,(?!\d)|(?<!\d),|\se\s|\.(?=\s|$)/g)) { corte(m.index); pos = m.index + m[0].length; } corte(b.length);
  const segs = [];
  for (const [s, so] of partes) {
    const qs = [...s.matchAll(/(?<![\d.,§])\d+(?![\d.,]*\d)/g)].map((m) => m.index);
    if (qs.length < 2) { segs.push([s, so]); continue; }
    const frente = !/[a-z]/.test(s.slice(0, qs[0]).replace(/§[a-z]/g, ''));
    const cs = frente ? qs.slice(1) : qs.slice(0, -1).map((i) => i + /^\d+/.exec(s.slice(i))[0].length); let p = 0;
    for (const i of [...cs, s.length]) { segs.push([s.slice(p, i), s.slice(p, i).trim()]); p = i; }
  }
  let ult = null;
  for (const [s, so] of segs) {
    const marcas = [...new Set((s.match(/§[a-z]/g) || []))].map((x) => daMarca(x[1]));
    const limpo = s.replace(/§[a-z]/g, ' '), qm = /\d+(?:[.,]\d+)?/.exec(limpo), ws = palavras(limpo.replace(/\b\d+\s*(?:kg|kilos?|quilos?|gr?)\b/g, ' '));
    let l = achaProduto(ws, prods);
    if (l.length > 1 && marcas.length) { const x = l.filter((y) => marcas.every((k) => vende(y.p, k))); if (x.length) l = x; }
    if (!qm && !marcas.length) l = l.filter((x) => [...x.us].some((u) => palavras(nrm(x.p.nome)).includes(u))); // sem quantidade, só nomes exatos
    let p = null, us = new Set();
    const ver = so.replace(/§([a-z])/g, (_, k) => daMarca(k)).replace(/\s+/g, ' ');
    if (l.length > 1) { R.reagir ||= !!(qm || marcas.length); R.faltas.push(`“${ver}” pode ser ${l.map((x) => x.p.nome).join(' ou ')}`); continue; }
    if (l.length) { p = l[0].p; us = l[0].us; } else if (!ws.length && ult && marcas.length) p = ult;
    if (!p) { if (qm || marcas.length) R.faltas.push(`não percebi “${ver}”`); else if (ws.length) R.notas.push(ver); continue; }
    ult = p; if (qm || marcas.length) R.reagir = true;
    const q = qm ? Number(qm[0].replace(',', '.')) : 1;
    if (!Number.isInteger(q) || q < (zero ? 0 : 1) || q > 9999 || /\d\s*(?:kg|kilo|quilo|gr?\b)/.test(limpo)) { R.faltas.push(`não percebi a quantidade em “${ver}”`); continue; }
    const fixos = p.f.filter((x) => x !== KG), aoKg = p.f.includes(KG);
    const f = marcas.length === 1 && vende(p, marcas[0]) ? marcas[0] : marcas.length ? null : fixos.length === 1 && (!aoKg || fixos[0] === 'Unidade') ? fixos[0] : base?.filter((x) => x.p === p.nome).length === 1 ? base.find((x) => x.p === p.nome).f : null;
    if (!f) { R.faltas.push(marcas.length ? `${p.nome} não existe em ${marcas.join(' e ')} (há em ${p.f.join(', ')})` : aoKg ? `o peso de ${p.nome} (por exemplo: ${q} ${p.nome.toLowerCase()} 500g)` : `o peso de ${p.nome} (${p.f.join(', ')})`); continue; }
    const resto = ws.filter((w) => !us.has(w) && !GEN.has(w) && w !== 'saco'); if (resto.length) R.notas.push(ver);
    const ja = R.items.find((x) => x.p === p.nome && x.f === f); if (ja) ja.q += q; else R.items.push({ p: p.nome, f, q, ...(qm ? {} : { semQ: true }), ...(aoKg && f !== 'Unidade' ? { kg: true } : {}) });
  }
  if (!R.cliente && !so) R.faltas.unshift('o nome do cliente');
  if (!R.data && !so) R.faltas.unshift('o dia');
  if (!R.items.length && !(so && R.data) && !R.faltas.some((x) => /[“(]/.test(x))) R.faltas.push('os produtos');
  R.notas = R.notas.join('; ') || null;
  return R;
}
const linhas = (items) => items.map((i) => `${i.q} × ${esc(i.p)}${i.f === 'Unidade' ? '' : ', ' + i.f}${i.dias ? ` (${i.dias})` : ''}`).join('\n');
const resumo = (P) => `<b>${esc(P.cliente || 'Cliente?')}</b>\n${P.data ? diaLongo(P.data) : 'Dia?'}\n\n${linhas(P.items) || 'Sem produtos'}${P.notas ? `\n\nNotas: ${esc(P.notas)}` : ''}`;
const AJUDA = `<b>Apontar</b>
<code>Café Central, terça: 3 manteiga 1,5kg, 2 meia torta</code>

<b>Mudar um pedido</b>
<code>acrescenta Café Central, terça: 2 noz 500g</code>
<code>altera Café Central, terça: 5 manteiga 1,5kg</code>
<code>tira Café Central, terça: meia torta</code>
<code>apaga Café Central, terça</code>

<b>Ver</b>
<code>o que falta para terça?</code> dá o total a fazer
<code>o que falta para terça e quarta?</code> soma os dois dias
<code>pedidos de terça</code> dá a lista por cliente

<b>Lista de produtos</b>
<code>produtos</code>
<code>produto novo: Cookie de Aveia, unidade</code>
<code>produto novo: Pão de Ló, ao quilo</code>
<code>muda produto Palitos: 500g, 300g</code>
<code>tira produto Bolema</code>

O dia é sempre o da entrega. Só guardo depois de carregares em Confirmar.`;

/* ── consultas ── */
const daqui = (ds) => `${ds}&order=data_entrega,created_at`;
const proximo = async (hoje, filtro) => (await db(`pedidos?select=data_entrega&${filtro}&data_entrega=gte.${hoje}&order=data_entrega&limit=1`))[0]?.data_entrega;
function totais(items) { // uma linha por formato e, se houver vários pesos, a soma em quilos
  return [...new Set(items.map((i) => i.p))].sort((a, b) => a.localeCompare(b)).map((p) => {
    const l = items.filter((i) => i.p === p).sort((a, b) => ordemF(a.f, b.f)), ps = l.filter((i) => gramas(i.f));
    return linhas(l) + (ps.length > 1 ? `\n    ao todo ${nomePeso(ps.reduce((t, i) => t + gramas(i.f) * i.q, 0))} de ${esc(p)}` : '');
  }).join('\n');
}
const juntaE = (l) => (l.length > 1 ? `${l.slice(0, -1).join(', ')} e ${l.at(-1)}` : l[0]);
async function falta(txt, hoje) {
  let { dias } = achaDias(txt, hoje);
  if (!dias.length) { const d = await proximo(hoje, 'estado=eq.por_fazer'); if (!d) return 'Não há pedidos por fazer de hoje em diante.'; dias = [d]; }
  const ps = await db(`pedidos?select=items,data_entrega&estado=eq.por_fazer&data_entrega=in.(${dias.join(',')})`), nomes = juntaE(dias.map(diaLongo));
  if (!ps.length) return `Não há nada por fazer para ${nomes}.`;
  const curto = (d) => (dias.length <= 7 && soma(dias[0], 7) > dias.at(-1) ? ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'][new Date(d + 'T12:00:00Z').getUTCDay()] : `${+d.slice(8)}/${+d.slice(5, 7)}`), m = new Map();
  for (const p of ps) for (const i of p.items) { const k = i.p + '|' + i.f; if (!m.has(k)) m.set(k, { p: i.p, f: i.f, q: 0, d: {} }); const x = m.get(k); x.q += +i.q; x.d[p.data_entrega] = (x.d[p.data_entrega] || 0) + +i.q; }
  const varios = dias.length > 1, conta = (n) => `${n} ${n === 1 ? 'pedido' : 'pedidos'}`;
  if (varios) for (const x of m.values()) x.dias = dias.filter((d) => x.d[d]).map((d) => `${curto(d)} ${x.d[d]}`).join(', ');
  return `<b>Falta fazer para ${nomes}</b>\n${varios ? dias.map((d) => `${curto(d)}: ${conta(ps.filter((p) => p.data_entrega === d).length)}`).join(', ') : conta(ps.length)}\n\n${totais([...m.values()])}`;
}
const deBD = (p) => ({ cliente: p.cliente, data: p.data_entrega, items: p.items, notas: p.notas });
const umPedido = async (id) => (await db(`pedidos?id=eq.${id}`))[0];
const botoes = (id) => ({ inline_keyboard: [[{ text: 'Acrescentar', callback_data: `mais:${id}` }, { text: 'Alterar', callback_data: `muda:${id}` }, { text: 'Apagar', callback_data: `del:${id}` }]] });
const certeza = (id) => ({ inline_keyboard: [[{ text: 'Sim, apagar', callback_data: `sim:${id}` }, { text: 'Não', callback_data: `nao:${id}` }]] });
// Pedidos por entregar deste cliente: nome igual ou, se não houver, parte do nome
async function procura(nome, data, hoje) {
  const l = await db(daqui(`pedidos?estado=neq.entregue&${data ? `data_entrega=eq.${data}` : `data_entrega=gte.${hoje}`}`)), n = nrm(nome.trim());
  const ig = l.filter((p) => nrm(p.cliente) === n);
  return ig.length || n.length < 3 ? ig : l.filter((p) => nrm(p.cliente).includes(n) || (p.cliente.length > 2 && n.includes(nrm(p.cliente))));
}
const VERBO = [[/^(?:acrescent|adicion|junt)[a-z]*\b/, 'mais'], [/^(?:alter|mud|corrig|troc)[a-z]*\b/, 'muda'], [/^(?:tir|retir|remov)[a-z]*\b/, 'tira'], [/^(?:apag|elimin|cancel)[a-z]*\b/, 'del']];
function verbo(txt) {
  const n = nrm(txt.trim());
  for (const [re, op] of VERBO) { const r = re.exec(n); if (r) { let resto = txt.trim().slice(r[0].length);
    const a = /^\s*:?\s*(?:(?:(?:ao|a|o|no|na|do|da)\s+)?(?:pedido|encomenda)\s+(?:d[aeo]s?\s+)?|(?:ao|a|no|na|do|da)\s+)?/.exec(nrm(resto)); return { op, resto: resto.slice(a[0].length) }; } }
  return null;
}
function aplica(items, op, novos) { // devolve {items, erro}
  const l = items.map((i) => ({ ...i, q: +i.q }));
  for (const { p, f, q, semQ, kg } of novos) {
    const x = l.find((i) => i.p === p && i.f === f), nome = p + (f === 'Unidade' ? '' : ' ' + f);
    if (op === 'mais') { if (x) x.q += q; else l.push({ p, f, q }); }
    else if (op === 'muda' && kg && !x && q > 0 && l.filter((i) => i.p === p && gramas(i.f)).length === 1) { const y = l.find((i) => i.p === p && gramas(i.f)); y.f = f; if (!semQ) y.q = q; }
    else if (op === 'muda' && kg && semQ) { if (!x) l.push({ p, f, q }); }
    else if (op === 'muda') { if (semQ) return { erro: `falta a quantidade de ${nome}` }; if (x) x.q = q; else l.push({ p, f, q }); }
    else { if (!x) return { erro: `este pedido não tem ${nome}` }; if (!semQ && q > x.q) return { erro: `este pedido só tem ${x.q} de ${nome}` }; x.q = semQ ? 0 : x.q - q; }
  }
  return { items: l.filter((i) => i.q > 0) };
}

/* ── nomes de clientes parecidos ── */
const TIPO = new Set('o a os as do da dos das de e cafe cafes restaurante pastelaria padaria mercearia bar snack hotel mini mercado minimercado supermercado tasca quiosque loja sr sra dona'.split(' '));
function trocas(a, b) { // letras diferentes entre duas palavras
  let l = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) { const m = [i]; for (let j = 1; j <= b.length; j++) m[j] = Math.min(l[j] + 1, m[j - 1] + 1, l[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); l = m; }
  return l[b.length];
}
function parecidos(nome, clientes) {
  const pal = (x) => nrm(x).match(/[a-z0-9]+/g) || [], so = (l) => (l.some((w) => !TIPO.has(w)) ? l.filter((w) => !TIPO.has(w)) : l).join(''), a = pal(nome), ja = so(a), vistos = new Set(), R = [];
  if (clientes.some((c) => nrm(c.cliente) === nrm(nome))) return [];
  for (const c of clientes) {
    const b = pal(c.cliente), k = so(b); if (vistos.has(nrm(c.cliente))) continue; vistos.add(nrm(c.cliente));
    const [m, g] = a.length <= b.length ? [a, b] : [b, a], proprias = m.filter((w) => !TIPO.has(w));
    const dentro = proprias.length > 0 && proprias.every((w) => g.some((x) => x === w || perto(x, w)));
    const n = Math.min(ja.length, k.length), d = trocas(ja, k); // só o nome próprio, sem "Café", "Mercearia"...
    if (dentro || (n >= 4 && d <= (n >= 6 ? 2 : 1))) R.push({ cliente: c.cliente, telefone: c.telefone || null, d });
  }
  return R.sort((x, y) => x.d - y.d).slice(0, 3);
}
const teclasNome = (sug, k) => ({ inline_keyboard: [...sug.map((c, i) => [{ text: `Sim, é ${c.cliente.slice(0, 40)}`, callback_data: `cli:${k}:${i}` }]), [{ text: 'Não, é um cliente novo', callback_data: `cli:${k}:n` }], [{ text: 'Cancelar', callback_data: `no:${k}` }]] });
const perguntaNome = (nome, sug) => `Ainda não tenho nenhum cliente <b>${esc(nome)}</b>. Querias dizer ${sug.map((c) => `<b>${esc(c.cliente)}</b>`).join(' ou ')}?`;

/* ── lista de produtos ── */
const PROD = [[/^(?:produto\s+novo|novo\s+produto|(?:acrescent|adicion|cri|junt)[a-z]*\s+(?:(?:o|um)\s+)?(?:novo\s+)?produto(?:\s+novo)?)\b\s*:?\s*/, 'novo'], [/^(?:alter|mud|corrig)[a-z]*\s+(?:o\s+)?produto\b\s*:?\s*/, 'muda'], [/^(?:tir|retir|remov|apag|elimin)[a-z]*\s+(?:o\s+)?produto\b\s*:?\s*/, 'tira']];
const linhaP = (p) => `<b>${esc(p.nome)}</b>: ${p.f.map((x) => (x === 'Unidade' ? 'à unidade' : x === KG ? 'ao quilo (qualquer peso)' : x)).join(', ')}`;
const mesmo = (a, b) => nrm(a) === nrm(b) || [...new Set(palavras(nrm(a)))].sort().join() === [...new Set(palavras(nrm(b)))].sort().join();
function ordemProduto(txt) {
  const o = txt.normalize('NFC').trim(), t = nrm(o);
  for (const [re, op] of PROD) { const r = re.exec(t); if (r) return { op, resto: o.slice(r[0].length) }; }
  return null;
}
function lerProduto(resto) { // "Cookie de Aveia: 500g, unidade" → {nome, f, sobra}
  let t = nrm(resto), ini = resto.length; const f = new Set();
  const tira = (re, nome) => { t = t.replace(re, (...a) => { const n = typeof nome === 'string' ? nome : nome(a); if (!n) return a[0]; ini = Math.min(ini, a.at(-2)); f.add(n); return ' '.repeat(a[0].length); }); };
  tira(/\b(?:(?:vendid[oa]|vende-se)\s+)?(?:ao|a|por)\s+(?:quilo|kilo|kg|peso)\b/g, KG);
  tira(/\b(?:quilo|kilo)\s+e\s+meio\b/g, '1,5 kg'); tira(/\bmeio\s+(?:quilo|kilo|kg)\b/g, '500 g'); tira(PESO, lePeso);
  tira(/\b(?:(?:a|as|por)\s+)?(?:unidades?|unid|uni|un)\b/g, 'Unidade');
  const dp = t.indexOf(':'); if (dp >= 0) ini = Math.min(ini, dp);
  const num = /[,;]?\s*\d/.exec(t); if (num) ini = Math.min(ini, num.index);
  return { nome: resto.slice(0, ini).replace(/\s+/g, ' ').replace(/^[\s,.;:–-]+|[\s,.;:–-]+$/g, '').replace(/\s+(?:em|de|a|por)$/i, ''), f: [...f].sort(ordemF), sobra: t.slice(ini).replace(/\b(?:e|em|de|por|so|formatos?|kg|caixas?|sacos?)\b/g, ' ').replace(/[\s,.;:–-]+/g, ' ').trim() };
}
async function produtos({ op, resto }, prods, diz, chat, msg) {
  const { nome, f, sobra } = lerProduto(resto), quais = 'Podes usar pesos (500g, 1,5kg), <code>unidade</code> ou <code>ao quilo</code>.';
  if (!nome) return diz(`Falta o nome do produto. Exemplo:\n<code>${op === 'novo' ? 'produto novo: Cookie de Aveia, unidade' : op === 'muda' ? 'muda produto Palitos: 500g, 300g' : 'tira produto Bolema'}</code>`);
  if (op !== 'tira' && sobra) return diz(`⚠️ Não mudei a lista. Não percebi “${esc(sobra)}”.\n${quais}`);
  if (op !== 'tira' && !f.length) return diz(`Falta dizer como se vende <b>${esc(nome)}</b>.\n${quais}\n\nExemplo: <code>${op === 'novo' ? 'produto novo' : 'muda produto'} ${esc(nome)}: ${op === 'novo' ? 'unidade' : '500g, 300g'}</code>`);
  let P, ver;
  if (op === 'novo') {
    const ja = prods.find((p) => mesmo(p.nome, nome)); if (ja) return diz(`Esse produto já existe:\n${linhaP(ja)}\n\nPara mudar os formatos: <code>muda produto ${esc(ja.nome)}: ...</code>`);
    if (nome.length > 60 || /[|<>]/.test(nome) || !palavras(nrm(nome)).length) return diz('Esse nome não serve. Usa um nome curto, só com palavras.');
    P = { nome: nome[0].toUpperCase() + nome.slice(1), f }; ver = `Produto novo:\n${linhaP(P)}`;
  } else {
    const ex = prods.filter((p) => mesmo(p.nome, nome)), l = ex.length ? ex : achaProduto(palavras(nrm(nome)), prods).map((x) => x.p);
    if (!l.length) return diz(`Não encontrei <b>${esc(nome)}</b> na lista. Escreve <code>produtos</code> para a veres.`);
    if (l.length > 1) return diz(`“${esc(nome)}” pode ser ${l.map((p) => esc(p.nome)).join(' ou ')}. Escreve o nome completo.`);
    if (op === 'tira' && prods.length === 1) return diz('É o único produto da lista, por isso não o tiro.');
    P = { nome: l[0].nome, f: op === 'tira' ? l[0].f : f };
    ver = op === 'tira' ? `Tirar da lista:\n${linhaP(P)}\n\nOs pedidos já apontados ficam como estão.` : `Antes:\n${linhaP(l[0])}\n\nPassa a:\n${linhaP(P)}`;
  }
  await poeCfg(`tg:${chat.id}:${msg.message_id}`, { produto: op, nome: P.nome, f: P.f });
  await diz(`${ver}\n\nEstá certo?`, { reply_markup: simNao(msg.message_id) });
}
// Junta à lista os produtos que o pedido já tem mas que entretanto saíram dela
const comBase = (prods, items) => { const l = [...prods]; for (const i of items) if (!l.some((p) => p.nome === i.p)) l.push({ nome: i.p, f: [...new Set(items.filter((x) => x.p === i.p).map((x) => x.f))] }); return l; };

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
  if (cb) return void await botao(cb, chat);
  const txt = msg.text; if (!txt || msg.from?.is_bot) return;
  const diz = (text, x = {}) => tg('sendMessage', { chat_id: chat.id, text, parse_mode: 'HTML', reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true }, ...x });
  if (/^\/(start|ajuda|help)\b/.test(txt)) return void await diz(AJUDA);
  const hoje = hojeEm(msg.date), n = nrm(txt.trim()), v = verbo(txt);
  const listas = () => Promise.all([cfg('produtos').then((x) => x || PADRAO), db('pedidos?select=cliente,telefone&order=created_at.desc&limit=500')]);

  const op = ordemProduto(txt);
  if (op) { const [prods] = await listas(); return void await produtos(op, prods, diz, chat, msg); }
  if (/^\/?(?:(?:ver|lista|mostra|quais)\s+(?:sao\s+)?(?:d?[ao]s\s+|de\s+)?)?produtos\s*\??$/.test(n)) {
    const [prods] = await listas(); return void await diz(`<b>Produtos</b>\n\n${prods.map(linhaP).join('\n')}`);
  }

  // Resposta a um pedido guardado, ou à pergunta que o bot faz depois de um botão
  const rep = msg.reply_to_message;
  if (rep?.from?.is_bot) {
    const chave = `tgr:${chat.id}:${rep.message_id}`, st = await cfg(chave);
    const id = st?.id || /^(?:mais|muda|del):([0-9a-f-]{36})$/.exec(rep.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data || '')?.[1];
    if (id) {
      const op = v?.op || st?.op || 'mais', p = await umPedido(id);
      if (!p) return void await diz('Esse pedido já não existe.');
      if (op === 'del') return void await diz(`${resumo(deBD(p))}\n\nApagar este pedido?`, { reply_markup: certeza(p.id) });
      const [prods] = await listas(); return void await mudar(p, op, v ? v.resto : txt, { prods, hoje, so: true, diz, k: msg.message_id, chat });
    }
  }
  if (!n.includes(':') && !/^\/?(?:pedidos|encomendas)\b/.test(n)) { // "total de terça e quarta", "junta terça com quarta"
    const D = achaDias(n, hoje);
    if (D.dias.length && /\b(?:total|totais|junt[a-z]*|som[a-z]*|pedido|encomenda)\b/.test(D.resto) && D.resto.split(' ').every((w) => PALDIAS.has(w))) return void await diz(await falta(n, hoje));
  }
  if (!v && !n.includes(':') && (/^\/falta\b/.test(n) || /\bfalta(?:m)?\b.*(?:\?|\bfazer\b|\bpara\b)/.test(n))) return void await diz(await falta(txt, hoje));
  if (!n.includes(':') && /^\/?(?:(?:ver|lista|mostra|quais)\s+(?:sao\s+)?(?:d?[ao]s\s+|de\s+)?)?(?:pedidos|encomendas)\b/.test(n)) return void await lista(txt, hoje, diz);

  const [prods, clientes] = await listas();
  if (v) return void await porVerbo(v, { hoje, prods, clientes, diz, chat, msg });
  const P = perceber(txt, hoje, prods, clientes);
  if (!P.reagir) { if (chat.type === 'private' || /^\/pedido\b/.test(txt)) await diz('Não percebi nenhuma encomenda.\n\n' + AJUDA); return; }
  if (P.faltas.length) return void await diz(`${resumo(P)}\n\n⚠️ <b>Ainda não guardei.</b> Falta:\n${P.faltas.map((x) => '• ' + esc(x)).join('\n')}\n\nCorrige e envia a encomenda completa outra vez.${NOVO(P.faltas)}`);
  await novo(P, diz, chat, msg, parecidos(P.cliente, clientes), 'Está certo?');
}
const NOVO = (l) => (l.some((x) => x.startsWith('não percebi “')) ? '\n\nSe for um bolo novo, cria-o primeiro: <code>produto novo: Nome do bolo, unidade</code>' : '');
// forca: nome já escolhido num botão ({cliente}) ou confirmado como novo ({})
async function porVerbo(v, { hoje, prods, clientes, diz, chat, msg, forca }) {
  let P = perceber(v.resto, hoje, prods, clientes, { zero: v.op === 'muda' });
  if (!P.reagir && !P.data && !P.items.length && v.op !== 'del') return; // conversa normal que começa por um destes verbos
  if (forca?.cliente) P.cliente = forca.cliente;
  if (!P.cliente) { if (P.reagir || P.data) await diz('Falta o nome do cliente. Exemplo:\n<code>acrescenta Café Central, terça: 2 noz 500g</code>'); return; }
  const l = await procura(P.cliente, P.data, hoje), quando = P.data ? ` para ${diaLongo(P.data)}` : '';
  if (!l.length) {
    const sug = !forca && (P.reagir || P.data) ? parecidos(P.cliente, clientes) : [];
    if (sug.length) {
      await poeCfg(`tg:${chat.id}:${msg.message_id}`, { refaz: v, hoje, sug, cliente: P.cliente });
      return void await diz(perguntaNome(P.cliente, sug), { reply_markup: teclasNome(sug, msg.message_id) });
    }
    if (v.op !== 'mais' || !P.data || P.faltas.length) { if (P.reagir || P.data || clientes.some((c) => nrm(c.cliente) === nrm(P.cliente))) await diz(`Não encontrei nenhum pedido de <b>${esc(P.cliente)}</b>${quando}.`); return; }
    return void await novo(P, diz, chat, msg, [],`Não havia pedido de ${esc(P.cliente)}${quando}. Guardo como pedido novo?`);
  }
  if (l.length > 1) return void await diz(`Há ${l.length} pedidos que podem ser esse. Qual é?`, { reply_markup: { inline_keyboard: l.slice(0, 20).map((p) => [{ text: `${p.cliente}, ${diaLongo(p.data_entrega)}`, callback_data: `ver:${p.id}` }]) } });
  if (v.op === 'del') return void await diz(`${resumo(deBD(l[0]))}\n\nApagar este pedido?`, { reply_markup: certeza(l[0].id) });
  P = perceber(v.resto, hoje, comBase(prods, l[0].items), clientes, { zero: v.op === 'muda', base: l[0].items });
  return void await mudar(l[0], v.op, null, { P, prods, hoje, diz, k: msg.message_id, chat });
}
const simNao = (k) => ({ inline_keyboard: [[{ text: 'Confirmar', callback_data: `ok:${k}` }, { text: 'Cancelar', callback_data: `no:${k}` }]] });
const limpa = (items) => items.map(({ p, f, q }) => ({ p, f, q }));
// Pedidos por entregar do mesmo cliente para o mesmo dia
const repetidos = async (P) => (await db(daqui(`pedidos?estado=neq.entregue&data_entrega=eq.${P.data}`))).filter((p) => nrm(p.cliente) === nrm(P.cliente));
const chaveItems = (l) => l.map((i) => `${i.p}|${i.f}|${+i.q}`).sort().join();
function avisoRep(P, l, k) {
  const igual = l.some((p) => chaveItems(p.items) === chaveItems(P.items));
  return [`⚠️ <b>${esc(P.cliente)}</b> já tem ${l.length > 1 ? `${l.length} pedidos` : 'um pedido'} para ${diaLongo(P.data)}:\n${l.map((p) => linhas(p.items)).join('\n\n')}\n\n<b>Agora escreveste:</b>\n${linhas(P.items)}${P.notas ? `\nNotas: ${esc(P.notas)}` : ''}\n\n${igual ? 'É igual ao que já está apontado. Se for a mesma encomenda, cancela.' : 'Se for a mesma encomenda, cancela. Se for para somar, junta.'}`,
    { inline_keyboard: [[{ text: 'Juntar ao que já existe', callback_data: `jun:${k}` }], [{ text: 'Guardar à parte', callback_data: `ok:${k}` }], [{ text: 'Cancelar', callback_data: `no:${k}` }]] }];
}
async function novo(P, diz, chat, msg, sug, pergunta) {
  P.items = limpa(P.items);
  const rep = sug.length ? [] : await repetidos(P);
  await poeCfg(`tg:${chat.id}:${msg.message_id}`, { id: crypto.randomUUID(), cliente: P.cliente, telefone: P.telefone, data: P.data, items: P.items, notas: P.notas, ...(sug.length ? { sug } : {}), ...(rep.length ? { visto: rep.map((p) => p.id) } : {}) });
  if (rep.length) { const [texto, reply_markup] = avisoRep(P, rep, msg.message_id); return void await diz(texto, { reply_markup }); }
  if (sug.length) return void await diz(`${resumo(P)}\n\n${perguntaNome(P.cliente, sug)}\nQuando responderes, guardo o pedido.`, { reply_markup: teclasNome(sug, msg.message_id) });
  await diz(`${resumo(P)}\n\n${pergunta}`, { reply_markup: simNao(msg.message_id) });
}
async function mudar(p, op, texto, { P, prods, hoje, so, diz, k, chat }) {
  P ||= perceber(texto, hoje, comBase(prods, p.items), [], { so, base: p.items, zero: op === 'muda' });
  const faltas = P.faltas.filter((x) => x !== 'o dia'), r = aplica(p.items, op, P.items); if (r.erro) faltas.push(r.erro);
  const data = so && P.data ? P.data : p.data_entrega; // numa resposta, um dia quer dizer mudar o dia
  if (!faltas.length && !r.items.length) return void await diz(`Assim o pedido ficava vazio. Queres apagá-lo?`, { reply_markup: certeza(p.id) });
  if (faltas.length) return void await diz(`⚠️ <b>Não mudei nada</b> no pedido de ${esc(p.cliente)}. Falta:\n${faltas.map((x) => '• ' + esc(x)).join('\n')}\n\nCorrige e envia outra vez.${NOVO(faltas)}`);
  const N = { cliente: p.cliente, data, items: r.items, notas: [p.notas, P.notas].filter(Boolean).join('; ') || null };
  await poeCfg(`tg:${chat.id}:${k}`, { ...N, id: p.id, muda: p.updated_at });
  await diz(`O pedido fica assim:\n\n${resumo(N)}\n\nEstá certo?`, { reply_markup: simNao(k) });
}
async function lista(txt, hoje, diz) {
  let { dias } = achaDias(txt, hoje);
  if (!dias.length) { const d = await proximo(hoje, 'estado=neq.entregue'); if (!d) return diz('Não há pedidos por entregar de hoje em diante.'); dias = [d]; }
  for (const d of dias) await listaDia(d, diz);
}
async function listaDia(dia, diz) {
  const l = await db(daqui(`pedidos?estado=neq.entregue&data_entrega=eq.${dia}`));
  if (!l.length) return diz(`Não há pedidos por entregar para ${diaLongo(dia)}.`);
  const blocos = [`<b>Pedidos para ${diaLongo(dia)}</b>`];
  for (const p of l) { const b = `<b>${esc(p.cliente)}</b>${p.estado === 'pronto' ? ' (pronto)' : ''}\n${linhas(p.items)}${p.notas ? `\nNotas: ${esc(p.notas)}` : ''}`; const u = blocos.length - 1; if (blocos[u].length + b.length > 3500) blocos.push(b); else blocos[u] += '\n\n' + b; }
  const teclas = l.slice(0, 40).map((p) => ({ text: p.cliente.slice(0, 40), callback_data: `ver:${p.id}` })), filas = [];
  for (let i = 0; i < teclas.length; i += 2) filas.push(teclas.slice(i, i + 2));
  for (const [i, b] of blocos.entries()) await diz(i === blocos.length - 1 ? b + '\n\nPara mudar um pedido, carrega no cliente.' : b, i === blocos.length - 1 ? { reply_markup: { inline_keyboard: filas } } : {});
}
async function botao(cb, chat) {
  const [ac, k, x] = (cb.data || '').split(':'), quem = esc(cb.from.first_name || '');
  const avisa = (text) => tg('answerCallbackQuery', { callback_query_id: cb.id, ...(text ? { text } : {}) });
  const edita = (text, reply_markup) => tg('editMessageText', { chat_id: chat.id, message_id: cb.message.message_id, parse_mode: 'HTML', text, ...(reply_markup ? { reply_markup } : {}) });
  if (['ok', 'no', 'cli', 'jun'].includes(ac)) {
    const chave = `tg:${chat.id}:${k}`, P = await cfg(chave);
    if (!P) return void await avisa('Este pedido já foi tratado.');
    if (ac === 'cli') {
      const c = P.sug?.[Number(x)]; if (x !== 'n' && !c) return void await avisa();
      if (c) { P.cliente = c.cliente; P.telefone ||= c.telefone; }
      if (P.refaz) {
        await tiraCfg(chave); await avisa(); await edita(c ? `É <b>${esc(c.cliente)}</b>.` : `<b>${esc(P.cliente)}</b> é um cliente novo.`);
        const [prods, clientes] = await Promise.all([cfg('produtos').then((y) => y || PADRAO), db('pedidos?select=cliente,telefone&order=created_at.desc&limit=500')]);
        const diz = (text, y = {}) => tg('sendMessage', { chat_id: chat.id, text, parse_mode: 'HTML', ...y });
        return void await porVerbo(P.refaz, { hoje: P.hoje, prods, clientes, diz, chat, msg: { message_id: k }, forca: c ? { cliente: c.cliente } : {} });
      }
    }
    if (P.produto) {
      await tiraCfg(chave);
      if (ac === 'no') { await avisa('Cancelado'); return void await edita(`Cancelado por ${quem}. A lista de produtos ficou como estava.`); }
      const l = (await cfg('produtos')) || PADRAO, i = l.findIndex((p) => p.nome === P.nome), N = { nome: P.nome, f: P.f };
      const nova = P.produto === 'tira' ? l.filter((p) => p.nome !== P.nome) : i < 0 ? [...l, N] : l.map((p, j) => (j === i ? N : p));
      if (!nova.length) return void await avisa('A lista não pode ficar vazia.');
      await poeCfg('produtos', nova); await avisa('Lista guardada');
      return void await edita(`✅ ${{ novo: 'Criado', muda: 'Alterado', tira: 'Tirado da lista' }[P.produto]} por ${quem}\n\n${linhaP(N)}`);
    }
    if (ac === 'no') { await tiraCfg(chave); await avisa('Cancelado'); return void await edita(P.refaz ? `Cancelado por ${quem}. Não mudei nada.` : P.muda ? `Alteração cancelada por ${quem}. O pedido de ${esc(P.cliente)} ficou como estava.` : `Cancelado por ${quem}: ${esc(P.cliente)}, ${diaLongo(P.data)}`); }
    if (ac === 'jun') {
      const [p] = (await repetidos(P)).sort((a, b) => (P.visto || []).includes(b.id) - (P.visto || []).includes(a.id));
      if (p) {
        const N = { cliente: p.cliente, data: P.data, items: aplica(p.items, 'mais', P.items).items, notas: [p.notas, P.notas].filter(Boolean).join('; ') || null };
        const r = await db(`pedidos?id=eq.${p.id}&updated_at=eq.${encodeURIComponent(p.updated_at)}`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ items: N.items, notas: N.notas, estado: 'por_fazer' }) });
        if (!r.length) return void await avisa('O pedido mudou agora mesmo. Carrega outra vez.');
        await tiraCfg(chave); await avisa('Pedido guardado');
        return void await edita(`✅ Juntado por ${quem}\n\n${resumo(N)}`, botoes(p.id));
      } // o outro pedido já não existe: guarda este como novo
    } else if (!P.muda) { // alguém pode ter guardado o mesmo pedido entretanto
      const rep = (await repetidos(P)).filter((p) => p.id !== P.id && !(P.visto || []).includes(p.id));
      if (rep.length) {
        const { sug, ...Q } = P, [texto, tecl] = avisoRep(P, rep, k); await poeCfg(chave, { ...Q, visto: [...(P.visto || []), ...rep.map((p) => p.id)] });
        await avisa(); return void await edita(texto, tecl);
      }
    }
    if (P.muda) {
      const r = await db(`pedidos?id=eq.${P.id}&updated_at=eq.${encodeURIComponent(P.muda)}`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ data_entrega: P.data, items: P.items, notas: P.notas, estado: 'por_fazer' }) });
      await tiraCfg(chave);
      if (!r.length) { await avisa('Não ficou guardado'); return void await edita(`⚠️ Não guardei: o pedido de ${esc(P.cliente)} foi mudado ou apagado entretanto. Faz a alteração outra vez.`); }
    } else {
      await db('pedidos?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates' }, body: JSON.stringify({ id: P.id, cliente: P.cliente, telefone: P.telefone, data_entrega: P.data, items: P.items, notas: P.notas }) });
      await tiraCfg(chave);
    }
    await avisa('Pedido guardado');
    return void await edita(`✅ ${P.muda ? 'Alterado' : 'Guardado'} por ${quem}\n\n${resumo(P)}`, botoes(P.id));
  }
  if (!/^[0-9a-f-]{36}$/.test(k || '')) return void await avisa();
  const p = await umPedido(k);
  if (!p) { await avisa('Este pedido já não existe.'); if (ac !== 'ver') await tg('editMessageReplyMarkup', { chat_id: chat.id, message_id: cb.message.message_id }); return; }
  if (ac === 'ver') { await avisa(); return void await tg('sendMessage', { chat_id: chat.id, parse_mode: 'HTML', text: resumo(deBD(p)), reply_markup: botoes(p.id) }); }
  if (ac === 'del') { await avisa(); return void await edita(`${resumo(deBD(p))}\n\nApagar este pedido?`, certeza(p.id)); }
  if (ac === 'nao') { await avisa('Não apaguei'); return void await edita(resumo(deBD(p)), botoes(p.id)); }
  if (ac === 'sim') { await db(`pedidos?id=eq.${p.id}`, { method: 'DELETE' }); await avisa('Apagado'); return void await edita(`🗑 Apagado por ${quem}\n\n<s>${resumo(deBD(p))}</s>`); }
  if (ac === 'mais' || ac === 'muda') {
    await avisa();
    const r = await tg('sendMessage', { chat_id: chat.id, parse_mode: 'HTML', reply_markup: { force_reply: true, input_field_placeholder: ac === 'mais' ? '2 noz 500g, 1 meia torta' : '5 manteiga 1,5kg' },
      text: ac === 'mais' ? `<b>Acrescentar a ${esc(p.cliente)}, ${diaLongo(p.data_entrega)}</b>\nResponde a esta mensagem com os bolos a mais. Exemplo: <code>2 noz 500g, 1 meia torta</code>` : `<b>Alterar ${esc(p.cliente)}, ${diaLongo(p.data_entrega)}</b>\nResponde a esta mensagem com a quantidade certa, ou com o novo dia. Exemplos:\n<code>5 manteiga 1,5kg</code>\n<code>0 meia torta</code> para tirar\n<code>quinta</code> para mudar o dia` });
    if (r.ok) await poeCfg(`tgr:${chat.id}:${r.result.message_id}`, { id: p.id, op: ac });
  }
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
