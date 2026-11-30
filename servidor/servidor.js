/* ============================================================
   Base de conhecimento pessoal — servidor.
   Node puro, sem dependência. Serve o app (site/) e a API (/api).
   Variáveis: SENHA_APP (obrigatória), TOKEN_API (MCP e outros
   sistemas), OPENROUTER_API_KEY, OPENROUTER_MODELO, PASTA_DADOS,
   PORTA.
   ============================================================ */

import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { extname, join, normalize } from 'node:path';
import * as seg from './seguranca.js';
import * as base from './dados.js';
import * as ia from './ia.js';
import * as push from './push.js';
import { legendaDoYoutube, trechosDeTexto, textoDoDocx } from './fontes-externas.js';

const PORTA = Number(process.env.PORTA || 3000);
const SITE = process.env.PASTA_SITE || new URL('../site', import.meta.url).pathname;
const TIPOS = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };
const PUBLICOS = /^\/(entrar\.html|manifest\.webmanifest|sw\.js|icone[\w-]*\.(png|svg)|fontes\/[\w.-]+)$/;

const erro = (msg, status = 400) => Object.assign(new Error(msg), { status });
function json(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
async function lerCorpo(req, limite) {
  const pedacos = [];
  let total = 0;
  for await (const p of req) {
    if ((total += p.length) > limite) throw erro('Arquivo grande demais.', 413);
    pedacos.push(p);
  }
  return Buffer.concat(pedacos);
}
async function lerJson(req, limite = 2e6) {
  const b = await lerCorpo(req, limite);
  try { return JSON.parse(b.toString('utf8') || '{}'); } catch { throw erro('Dados inválidos.'); }
}
/* os arquivos do site não mudam dentro da imagem: ETag pelo conteúdo, 304 quando o navegador já tem */
async function servirArquivo(req, res, caminho) {
  const alvo = normalize(join(SITE, caminho === '/' ? 'index.html' : caminho));
  if (!alvo.startsWith(SITE)) return json(res, 403, { erro: 'Proibido.' });
  try {
    const dado = await readFile(alvo);
    const ext = extname(alvo);
    const cab = { etag: '"' + createHash('sha1').update(dado).digest('base64url') + '"', 'cache-control': ext === '.woff2' || ext === '.png' ? 'public, max-age=604800' : 'no-cache' };
    if (req.headers['if-none-match'] === cab.etag) { res.writeHead(304, cab); return res.end(); }
    res.writeHead(200, { ...cab, 'content-type': TIPOS[ext] || 'application/octet-stream' });
    res.end(dado);
  } catch { json(res, 404, { erro: 'Não encontrado.' }); }
}

/* ---------- registrar: a IA organiza e a base guarda ---------- */
async function registrar(d) {
  const texto = String(d.texto || '').trim();
  if (!texto) throw erro('Mande o conteúdo antes de registrar.');
  const arvoreAntes = base.caminhos();
  const candidatos = base.candidatos(texto);
  let org = null, aviso = '';
  if (ia.temIA()) {
    try { org = await ia.organizar({ texto, origem: d.origem, fonte: d.fonte, arvore: arvoreAntes, candidatos }); }
    catch (e) { console.error('organizar', e.message); aviso = 'A IA não respondeu agora; guardei em "Sem tema" para organizar depois.'; }
  } else aviso = 'Sem chave da IA configurada; guardei em "Sem tema".';
  if (!org || !org.titulo || org.caminho.length < 2) {
    const frases = texto.split(/(?<=[.!?])\s+/);
    org = { titulo: frases[0].slice(0, 180), corpo: frases.length > 1 ? [texto] : [], caminho: ['Sem tema', 'Para organizar'], prioridade: 3, motivo: '', ligacoes: [], fonte: d.fonte || '' };
  }
  /* quem registra pode fixar o caminho (MCP, importação); a IA continua escrevendo título, corpo e ligações */
  if (Array.isArray(d.caminho) && d.caminho.filter(Boolean).length >= 2) org.caminho = d.caminho.filter(Boolean).map((s) => String(s).trim()).slice(0, 3);
  const escolhida = Number(d.prioridade);
  /* uma foto continua em "imagem" (como antes); várias vão também em "imagens" */
  const fotosValidas = (d) => {
    const ok = [...(Array.isArray(d.imagens) ? d.imagens : []), d.imagem].filter((i) => /^[a-f0-9]{24}\.jpg$/.test(i || '')).slice(0, 20);
    return !ok.length ? {} : ok.length === 1 ? { imagem: ok[0] } : { imagem: ok[0], imagens: ok };
  };
  const item = base.adicionar({
    t: org.titulo, corpo: org.corpo, c: org.caminho, f: org.fonte || d.fonte || '',
    o: base.ORIGENS.includes(d.origem) ? d.origem : 'nota',
    tipo: d.tipo || 'texto', p: escolhida >= 1 && escolhida <= 5 ? escolhida : org.prioridade, pIA: org.prioridade,
    extras: { ...(base.ehUrl(String(d.url || '').trim()) ? { url: String(d.url).trim() } : {}), ...fotosValidas(d), orig: texto },
  });
  /* importação: data em que foi escrito (aaaa-mm-dd, nunca no futuro) */
  if (/^\d{4}-\d{2}-\d{2}$/.test(d.data || '') && d.data < item.d) { item.d = d.data; item.criado = d.data + 'T12:00:00'; }
  org.ligacoes.forEach((id) => base.ligar(item.id, id));
  await base.salvar();
  const galhoNovo = !arvoreAntes[item.c.slice(0, 2).join(' > ')];
  atualizarResumo(item.c.slice(0, 2));
  return { item, galhoNovo, motivo: org.motivo, ligados: base.ligacoesDe(item.id).map(base.porId), aviso };
}

/* resumo do galho em segundo plano: quem registrou não espera por ele */
function atualizarResumo(cam) {
  if (!ia.temIA()) return;
  const chave = cam.join('>');
  const itens = base.tudo().itens.filter((x) => cam.every((p, i) => x.c[i] === p)).sort((a, b) => b.p - a.p).slice(0, 25);
  if (itens.length < 2) return;
  ia.resumirGalho(cam.join(' > '), itens).then((t) => { base.tudo().resumos[chave] = t; base.salvar(); }).catch(() => {});
}

/* ---------- rotas da API ---------- */
async function api(req, res, url) {
  const rota = `${req.method} ${url.pathname}`;
  const idRota = url.pathname.match(/^\/api\/conhecimentos\/(\d+)$/);

  if (rota === 'GET /api/base') {
    const b = base.tudo();
    /* o texto original fica fora da carga inicial (pesa); o app busca ao tocar em "Ver original" */
    return json(res, 200, { itens: b.itens.map(({ orig, ...x }) => (orig ? { ...x, temOrig: true } : x)), ligacoes: b.ligacoes, resumos: b.resumos, hoje: base.hoje(), ia: ia.temIA() });
  }
  if (rota === 'POST /api/mesclar') {
    /* juntar não perde nada: os originais ficam na lixeira; por isso o token também pode */
    const { ids, ...campos } = await lerJson(req);
    const x = Array.isArray(ids) ? base.mesclar(ids, campos) : null;
    if (!x) throw erro('Mande pelo menos 2 ids existentes em "ids".', 400);
    await base.salvar();
    return json(res, 200, { item: x, ligados: base.ligacoesDe(x.id).map(base.porId) });
  }
  if (rota === 'POST /api/registrar') return json(res, 200, await registrar(await lerJson(req)));
  /* notificação do próprio app: chave pública, inscrever o aparelho e mandar um teste */
  if (rota === 'GET /api/push/chave') return json(res, 200, { chave: await push.chavePublica() });
  if (rota === 'POST /api/push/inscrever') return json(res, 200, { aparelhos: await push.inscrever(await lerJson(req)) });
  if (rota === 'POST /api/push/sair') return json(res, 200, { aparelhos: await push.sair(String((await lerJson(req)).endpoint || '')) });
  if (rota === 'POST /api/push/teste') return json(res, 200, await push.avisar({ titulo: 'Notificações ligadas', texto: 'Os avisos da Base de conhecimento vão chegar aqui.', url: '/' }));
  if (rota === 'POST /api/revisar') {
    const d = await lerJson(req);
    const r = base.marcarRevisao(Number(d.id), d.lembrou, d.temp);
    if (!r) throw erro('Conhecimento não encontrado.', 404);
    await base.salvar();
    return json(res, 200, { ...r, hoje: base.hoje() });
  }
  if (rota === 'POST /api/transcrever') {
    if (!ia.temIA()) throw erro('A IA não está configurada no servidor.', 503);
    const wav = await lerCorpo(req, 15e6);
    const texto = await ia.transcrever(wav);
    if (!texto) throw erro('Não ouvi nada no áudio. Tente gravar de novo.', 422);
    return json(res, 200, { texto });
  }
  if (rota === 'POST /api/foto') {
    if (!ia.temIA()) throw erro('A IA não está configurada no servidor.', 503);
    const img = await lerCorpo(req, 12e6);
    const tipo = req.headers['content-type'] || 'image/jpeg';
    const r = await ia.lerFoto(`data:${tipo};base64,${img.toString('base64')}`, url.searchParams.get('marcado') === '1');
    return json(res, 200, r);
  }
  if (rota === 'POST /api/corrigir') {
    if (!ia.temIA()) throw erro('A IA não está configurada no servidor.', 503);
    const texto = String((await lerJson(req)).texto || '').trim();
    if (!texto) throw erro('Não há texto para corrigir.');
    return json(res, 200, { texto: await ia.corrigir(texto) });
  }
  if (rota === 'POST /api/imagem') {
    /* a versão leve da foto (o app reduz antes de mandar), guardada para aparecer no conhecimento */
    const img = await lerCorpo(req, 3e6);
    if (img[0] !== 0xff || img[1] !== 0xd8) throw erro('Mande a imagem em JPEG.', 415);
    const imagem = randomBytes(12).toString('hex') + '.jpg';
    await mkdir(join(base.PASTA_DADOS, 'imagens'), { recursive: true });
    await writeFile(join(base.PASTA_DADOS, 'imagens', imagem), img);
    return json(res, 200, { imagem });
  }
  if (rota === 'POST /api/arquivo') {
    const nome = decodeURIComponent(String(req.headers['x-nome'] || 'arquivo'));
    const bytes = await lerCorpo(req, 25e6);
    const ext = (nome.split('.').pop() || '').toLowerCase();
    if (['txt', 'md', 'csv'].includes(ext)) return json(res, 200, { titulo: nome, trechos: trechosDeTexto(bytes.toString('utf8')) });
    if (ext === 'docx') return json(res, 200, { titulo: nome, trechos: trechosDeTexto(textoDoDocx(bytes)) });
    if (!ia.temIA()) throw erro('Para ler PDF e imagem a IA precisa estar configurada.', 503);
    if (ext === 'pdf') return json(res, 200, await ia.lerPdf(bytes, nome));
    if (['jpg', 'jpeg', 'png', 'webp', 'heic'].includes(ext)) {
      const r = await ia.lerFoto(`data:${req.headers['content-type'] || 'image/jpeg'};base64,${bytes.toString('base64')}`, false);
      return json(res, 200, { titulo: nome, trechos: r.trechos.map((t, i) => ({ h: `§ ${i + 1}`, t })) });
    }
    throw erro('Tipo de arquivo não suportado. Use PDF, Word, texto ou imagem.', 415);
  }
  if (rota === 'POST /api/youtube') {
    const link = String((await lerJson(req)).url || '');
    try { return json(res, 200, await legendaDoYoutube(link)); }
    catch (e) {
      if (e.status === 400 || !ia.temIA()) throw e;
      /* sem legenda pública: o Gemini assiste o vídeo pelo link */
      const r = await ia.videoDoYoutube(link).catch(() => null);
      if (!r || !r.trechos.length) throw erro('Não consegui puxar o texto deste vídeo. Abra no YouTube, toque em "Mostrar transcrição", copie e cole no campo Texto.', 422);
      return json(res, 200, { canal: '', minutos: 0, ...(e.info || {}), titulo: e.info?.titulo || r.titulo, idioma: 'pela IA', automatica: true, trechos: r.trechos });
    }
  }
  if (rota === 'POST /api/assistente') {
    if (!ia.temIA()) throw erro('A IA não está configurada no servidor.', 503);
    const d = await lerJson(req);
    const pergunta = String(d.pergunta || '').trim();
    if (!pergunta) throw erro('Escreva a pergunta.');
    const contexto = [...(d.historico || []).slice(-2).map((m) => m.texto), pergunta].join(' ');
    let itens = base.buscar(contexto, 25);
    if (!itens.length) itens = [...base.tudo().itens].sort((a, b) => b.p - a.p).slice(0, 14);
    return json(res, 200, await ia.responder(pergunta, d.historico, itens, base.tudo().itens));
  }
  if (rota === 'GET /api/buscar') return json(res, 200, { itens: base.buscar(url.searchParams.get('q') || '', Number(url.searchParams.get('limite')) || 15) });
  if (rota === 'GET /api/arvore') return json(res, 200, { caminhos: base.caminhos(), total: base.tudo().itens.length });
  if (idRota && req.method === 'GET') {
    const x = base.porId(idRota[1]);
    if (!x) throw erro('Conhecimento não encontrado.', 404);
    return json(res, 200, { item: x, ligados: base.ligacoesDe(x.id).map(base.porId) });
  }
  const imgRota = url.pathname.match(/^\/api\/imagens\/([a-f0-9]{24}\.jpg)$/);
  if (imgRota && req.method === 'GET') {
    const dado = await readFile(join(base.PASTA_DADOS, 'imagens', imgRota[1])).catch(() => null);
    if (!dado) throw erro('Imagem não encontrada.', 404);
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=31536000, immutable' });
    return res.end(dado);
  }
  if (idRota && req.method === 'DELETE') {
    /* apagar só pelo app (sessão); o MCP e outros sistemas não apagam */
    if (!seg.peloApp(req)) throw erro('Apagar só pelo aplicativo.', 403);
    const x = base.apagar(idRota[1]);
    if (!x) throw erro('Conhecimento não encontrado.', 404);
    await base.salvar();
    return json(res, 200, { apagado: x.id });
  }
  if (idRota && req.method === 'PATCH') {
    const x = base.editar(idRota[1], await lerJson(req));
    if (!x) throw erro('Conhecimento não encontrado.', 404);
    await base.salvar();
    return json(res, 200, { item: x });
  }
  throw erro('Rota não encontrada.', 404);
}

/* ---------- servidor ---------- */
await base.carregar();

createServer(async (req, res) => {
  let url;
  try {
    url = new URL('http://x' + req.url); /* dentro do try: endereço estranho ("//", "*") não pode derrubar o servidor */
    if (url.pathname === '/estado') return json(res, 200, { ok: true });

    if (url.pathname === '/entrar' && req.method === 'POST') {
      const espera = seg.bloqueado(req);
      if (espera) { res.writeHead(303, { location: '/entrar.html?erro=bloqueado' }); return res.end(); }
      const senha = new URLSearchParams((await lerCorpo(req, 1e4)).toString()).get('senha');
      if (!seg.senhaCerta(senha)) { seg.registrarFalha(req); res.writeHead(303, { location: '/entrar.html?erro=senha' }); return res.end(); }
      seg.limparFalhas(req);
      res.writeHead(303, { location: '/', 'set-cookie': seg.cookieDeSessao(req, seg.criarSessao()) });
      return res.end();
    }
    if (url.pathname === '/sair') { res.writeHead(303, { location: '/entrar.html', 'set-cookie': seg.cookieDeSaida() }); return res.end(); }
    if (PUBLICOS.test(url.pathname)) return servirArquivo(req, res, url.pathname);

    if (!seg.liberado(req)) {
      if (url.pathname.startsWith('/api/')) return json(res, 401, { erro: 'Entre de novo.', entrar: true });
      res.writeHead(303, { location: '/entrar.html' });
      return res.end();
    }
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET') return json(res, 405, { erro: 'Método não permitido.' });
    return servirArquivo(req, res, url.pathname);
  } catch (e) {
    if (!e.status) console.error(e);
    json(res, e.status || 500, { erro: e.status ? e.message : 'Algo deu errado no servidor. Tente de novo.' });
  }
}).listen(PORTA, process.env.HOSTNAME || '0.0.0.0', () => console.log(`Base de conhecimento na porta ${PORTA}`));

/* Lembrete diário às 6h de Brasília: os conteúdos mais importantes do "Lembrar hoje".
   Confere a cada minuto; só manda dentro da hora certa e uma vez por dia. Sem nada para lembrar, não manda. */
const HORA_LEMBRETE = Number(process.env.HORA_LEMBRETE || 6);
const agoraBrasilia = () => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map((p) => [p.type, p.value]));
setInterval(async () => {
  const b = agoraBrasilia();
  if (Number(b.hour) !== HORA_LEMBRETE) return;
  try {
    if (!(await push.primeiraVezHoje(`${b.year}-${b.month}-${b.day}`))) return;
    const itens = base.hoje().fila.map(base.porId).filter(Boolean);   /* já vem do mais importante para o menos */
    if (!itens.length) return console.log('lembrete: nada para lembrar hoje');
    const n = itens.length;
    const r = await push.avisar({
      titulo: `Lembrar hoje: ${n} ${n === 1 ? 'conteúdo' : 'conteúdos'}`,
      texto: itens.slice(0, 3).map((x) => '• ' + x.t).join('\n') + (n > 3 ? `\ne mais ${n - 3}` : ''),
      url: '/#hoje',
    });
    console.log('lembrete enviado', r);
  } catch (e) { console.error('lembrete', e.message); }
}, 60_000);
