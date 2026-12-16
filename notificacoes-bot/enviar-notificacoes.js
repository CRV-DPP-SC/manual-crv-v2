/* ============================================================
   CRV — Bot de Notificações
   Roda periodicamente (GitHub Actions). Verifica no Firestore o
   que foi criado desde a última verificação e dispara push pelo
   OneSignal.

   Dois tipos de destino:
   • Por UNIDADE — tag "emailUnidade" (Diretor, CPEN e Superintendente):
       assinaturas pendentes e novos cadastros de servidor.
   • Por PESSOA — External ID = e-mail (aplicado pelo site em
       js/notificacoes.js com OneSignal.login; sr01@ e sr01sr@ viram sr01sr@):
       avisos do Mural, mensagens do chat e recados.
       Também: pedidos de troca de plantão (Escala) e as respostas.
   A equipe CRV não recebe assinaturas/cadastros; recebe avisos e mensagens.

   Por privacidade, o push de mensagem/recado diz só QUEM escreveu
   (o texto aparece apenas dentro do portal).

   Variáveis de ambiente esperadas:
     FIREBASE_SERVICE_ACCOUNT — JSON completo da conta de serviço
     ONESIGNAL_API_KEY        — REST API Key do app OneSignal
   ============================================================ */

const fs    = require('fs');
const path  = require('path');
const admin = require('firebase-admin');

const ONESIGNAL_APP_ID = 'd8932eb7-fa75-4f11-b0a2-68974e0afe42';
const URL_SITE          = 'https://crv-dpp-sc.github.io/manual-crv-v2/';
const URL_PAINEL        = URL_SITE + 'painel.html';
const ESTADO_DOC        = ['sistema_estado', 'notificacoes_bot'];

admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
});
const db = admin.firestore();

// ── Equipe CRV: mesma lista do site (js/config-crv.js) ──
const EMAILS_CRV = (() => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'config-crv.js'), 'utf8');
  const bloco = (src.match(/EMAILS_CRV\s*=\s*\[([\s\S]*?)\]/) || [])[1] || '';
  return [...bloco.matchAll(/'([^']+)'/g)].map(m => m[1].toLowerCase());
})();

// Logins alternativos de Diretor(a): mesma lista do site (ALIAS_DIRETOR em js/config-crv.js)
const ALIAS_DIRETOR = (() => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'config-crv.js'), 'utf8');
  const bloco = (src.match(/ALIAS_DIRETOR\s*=\s*\{([\s\S]*?)\}/) || [])[1] || '';
  return Object.fromEntries([...bloco.matchAll(/'([^']+)'\s*:\s*'([^']+)'/g)].map(m => [m[1].toLowerCase(), m[2].toLowerCase()]));
})();

// sr01@ e sr01sr@ → sr01sr@; cogri@ → cogridir@ (mesma regra do site: emailCanonico em js/config-crv.js)
const RE_SR = /^(sr0[1-8])(?:sr)?@pp\.sc\.gov\.br$/;
const canonico = e => {
  const x = (e || '').toLowerCase();
  if (ALIAS_DIRETOR[x]) return ALIAS_DIRETOR[x];
  const m = x.match(RE_SR);
  return m ? m[1] + 'sr@pp.sc.gov.br' : x;
};

// ── Envio ──
async function _enviar(corpoReq, descricao) {
  const resp = await fetch('https://api.onesignal.com/notifications', {
    method: 'POST',
    headers: {
      'Content-Type':  'application/json',
      'Authorization': 'Key ' + process.env.ONESIGNAL_API_KEY,
    },
    body: JSON.stringify({ app_id: ONESIGNAL_APP_ID, target_channel: 'push', ...corpoReq }),
  });
  const txt = await resp.text();
  let json = {};
  try { json = JSON.parse(txt); } catch (_) {}
  if (!resp.ok) { console.warn('[OneSignal] falha —', descricao, resp.status, txt); return; }
  // 200 sem "id" = o OneSignal não achou nenhum aparelho inscrito para esse destino
  if (!json.id) console.warn('[OneSignal] NENHUM APARELHO inscrito —', descricao, '—', corpoReq.headings.en, '—', JSON.stringify(json.errors || json));
  else          console.log('[OneSignal] enviado —', descricao, '—', corpoReq.headings.en);
  const invalidos = json.errors?.invalid_aliases?.external_id;
  if (invalidos?.length) console.log('   sem aparelho vinculado:', invalidos.join(', '));
}

async function enviarPushUnidade({ emailUnidade, titulo, corpo, tag, url }) {
  if (!emailUnidade) return;
  await _enviar({
    filters: [{ field: 'tag', key: 'emailUnidade', relation: '=', value: emailUnidade }],
    headings: { en: titulo },
    contents: { en: corpo },
    data: { tag, url: url || URL_PAINEL },
  }, 'unidade ' + emailUnidade);
}

async function enviarPushPessoas({ emails, titulo, corpo, tag, url }) {
  const lista = [...new Set((emails || []).map(canonico).filter(Boolean))];
  for (let i = 0; i < lista.length; i += 2000) {
    const lote = lista.slice(i, i + 2000);
    await _enviar({
      include_aliases: { external_id: lote },
      headings: { en: titulo },
      contents: { en: corpo },
      url: url || URL_SITE,
      data: { tag, url: url || URL_SITE },
    }, lote.length <= 5 ? lote.join(', ') : lote.length + ' pessoa(s)');
  }
}

// ── Diretório de pessoas (carregado sob demanda, uma vez por execução) ──
// Para economizar a cota de leituras do Firestore, a lista montada fica guardada
// num único documento (sistema_estado/notificacoes_diretorio). Ela só é refeita
// quando algo muda — servidor aprovado/recusado/revogado/excluído, troca de unidade,
// equipe CRV ou cadastro de unidades — ou quando tem mais de 24 h (garantia).
// Conferir se algo mudou custa ~6 leituras; remontar custa uma leitura por servidor.
const DIRETORIO_DOC = ['sistema_estado', 'notificacoes_diretorio'];
const DIRETORIO_VALIDADE_MS = 24 * 60 * 60 * 1000;
let _diretorio = null;

async function _assinaturaDiretorio(cfgData) {
  const cad = db.collection('usuarios_cadastrados');
  const eq  = db.collection('equipe_crv');
  const conta = q => q.count().get().then(r => r.data().count);
  const maisRecente = campo => cad.orderBy(campo, 'desc').limit(1).get()
    .then(r => r.empty ? '' : String(r.docs[0].get(campo)?.toMillis?.() || ''));
  const partes = await Promise.all([
    conta(cad.where('status', '==', 'aprovado')),
    conta(cad),
    maisRecente('aprovadoEm'),
    maisRecente('unidadeAlteradaEm'),
    conta(eq),
    conta(eq.where('ativo', '==', true)),
  ]);
  const cfgHash = require('crypto').createHash('md5').update(JSON.stringify(cfgData || {})).digest('hex');
  return partes.join('|') + '|' + cfgHash;
}

async function diretorio() {
  if (_diretorio) return _diretorio;
  const cfg = await db.collection('unidades_config').doc('principal').get();
  const cfgData = cfg.exists ? cfg.data() : {};
  const cacheRef = db.collection(DIRETORIO_DOC[0]).doc(DIRETORIO_DOC[1]);
  let assinatura = null;
  try {
    assinatura = await _assinaturaDiretorio(cfgData);
    const cache = await cacheRef.get();
    const c = cache.exists ? cache.data() : null;
    if (c && c.assinatura === assinatura && Array.isArray(c.pessoas)
        && Date.now() - (c.montadoEm?.toMillis?.() || 0) < DIRETORIO_VALIDADE_MS) {
      const pessoas = c.pessoas;
      _diretorio = { pessoas, porEmail: new Map(pessoas.map(p => [canonico(p.email), p])) };
      console.log(`[diretório] lista guardada reaproveitada (${pessoas.length} pessoas).`);
      return _diretorio;
    }
  } catch (e) { console.warn('[diretório] não deu para usar a lista guardada:', e.message); }

  _diretorio = await _montarDiretorio(cfgData);
  if (assinatura) {
    try {
      await cacheRef.set({ assinatura, montadoEm: admin.firestore.Timestamp.now(),
                           pessoas: JSON.parse(JSON.stringify(_diretorio.pessoas)) });
      console.log(`[diretório] lista remontada e guardada (${_diretorio.pessoas.length} pessoas).`);
    } catch (e) { console.warn('[diretório] não deu para guardar a lista:', e.message); }
  }
  return _diretorio;
}

async function _montarDiretorio(cfgData) {
  const unidades = cfgData.unidades || [];
  const srs      = Object.keys(cfgData.sr || {});
  const pessoas = [];
  // Equipe CRV: mesma regra de js/equipe-crv.js (fixos + lista antiga sem documento + ativos da coleção)
  const fixos = ['rodrigo.l.pastore@gmail.com', 'jessicaveiga9@gmail.com'];
  const eqSnap = await db.collection('equipe_crv').get();
  const eqDocs = new Map(eqSnap.docs.map(d => [d.id, d.data()]));
  const equipe = new Set(fixos);
  EMAILS_CRV.forEach(e => { const d = eqDocs.get(e); if (!d || d.ativo) equipe.add(e); });
  eqDocs.forEach((d, e) => { if (d.ativo) equipe.add(e); });
  equipe.forEach(email => pessoas.push({ email, tipo: 'crv', unidadeEmail: '', srCod: '', nome: 'CRV/DPP' }));
  srs.forEach(sr => pessoas.push({ email: sr.toLowerCase() + 'sr@pp.sc.gov.br', tipo: 'super', unidadeEmail: '', srCod: sr, nome: 'Superintendente ' + sr }));
  unidades.forEach(u => {
    const base = u.email.toLowerCase().split('@')[0];
    pessoas.push({ email: base + 'dir@pp.sc.gov.br',  tipo: 'dir',  unidadeEmail: u.email.toLowerCase(), srCod: u.sr, nome: 'Diretor(a) — ' + u.nome });
    pessoas.push({ email: base + 'cpen@pp.sc.gov.br', tipo: 'cpen', unidadeEmail: u.email.toLowerCase(), srCod: u.sr, nome: 'CPEN — ' + u.nome });
  });
  const cad = await db.collection('usuarios_cadastrados').where('status', '==', 'aprovado').get();
  cad.forEach(d => {
    const c = d.data();
    if (!c.email) return;
    const un = unidades.find(u => u.email === c.emailUnidade);
    pessoas.push({ email: c.email.toLowerCase(), tipo: 'servidor', unidadeEmail: (c.emailUnidade || '').toLowerCase(),
                   srCod: c.srUnidade || un?.sr || '', nome: (c.nome || c.email) + (un ? ' — ' + un.nome : '') });
  });
  const porEmail = new Map(pessoas.map(p => [canonico(p.email), p]));
  return { pessoas, porEmail };
}

async function nomeDe(email) {
  const { porEmail } = await diretorio();
  return porEmail.get(canonico(email))?.nome || email;
}

// ── Assinaturas e cadastros (por unidade) ──
async function processarCadastros(desde) {
  const snap = await db.collection('usuarios_cadastrados')
    .where('criadoEm', '>', desde)
    .get();

  for (const doc of snap.docs) {
    const data = doc.data();
    if (data.status !== 'pendente' || !data.emailUnidade) continue;
    await enviarPushUnidade({
      emailUnidade: data.emailUnidade,
      titulo: '🆕 Nova Solicitação de Cadastro',
      corpo:  (data.nome || data.email || 'Novo usuário') + ' solicitou acesso a ' + (data.nomeUnidade || data.emailUnidade) + '.',
      tag:    'cadastro-' + doc.id,
    });
  }
}

// ── Índices das solicitações (mesma regra de indiceSolicitacao em js/config-crv.js) ──
// O site consulta as solicitações por estes campos, em vez de ler a coleção inteira.
function pendentesDe(assinantes, statusGeral) {
  const lista = assinantes || [];
  if (statusGeral === 'cancelado' || lista.some(a => a.status === 'negado')) return [];
  return [...new Set(lista.filter(a => a.status === 'pendente' && a.email).map(a => canonico(a.email)))];
}
let _unidadesCfg = null;
async function unidadesCfg() {
  if (!_unidadesCfg) {
    const cfg = await db.collection('unidades_config').doc('principal').get();
    _unidadesCfg = cfg.exists ? (cfg.data().unidades || []) : [];
  }
  return _unidadesCfg;
}
// 'pr24dir@…' → 'pr24@…'; 'sr06sr@…' → 'sr06@…' (mesma regra de unidadeDoLogin em js/config-crv.js)
function unidadeDoLogin(email) {
  const e = canonico(email);
  const sr = e.match(/^(sr0[1-8])(?:sr)?@pp\.sc\.gov\.br$/);
  if (sr) return sr[1] + '@pp.sc.gov.br';
  const m = e.match(/^(.+)(dir|cpen)@pp\.sc\.gov\.br$/);
  return m ? m[1] + '@pp.sc.gov.br' : '';
}
async function indiceSolicitacao(s) {
  const lista = await unidadesCfg();
  const exercicio = (s.assinantes || []).filter(a => a.emExercicio).map(a => unidadeDoLogin(a.email));
  const unidades = [...new Set([s.emailUnidadeOrigem, ...(s.assinantes || []).map(a => a.emailUnidade), ...exercicio]
    .filter(Boolean).map(e => e.toLowerCase()))];
  const srs = new Set();
  unidades.forEach(e => {
    const m = e.match(/^(sr0[1-8])@/);
    if (m) { srs.add(m[1].toUpperCase()); return; }
    const u = lista.find(x => (x.email || '').toLowerCase() === e);
    if (u?.sr) srs.add(u.sr);
  });
  return { pendentesDe: pendentesDe(s.assinantes, s.statusGeral), unidades, srs: [...srs] };
}
const _igual = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort());
// Grava os índices só se estiverem faltando ou diferentes. Devolve true se gravou.
async function corrigirIndice(doc) {
  const s = doc.data();
  const ind = await indiceSolicitacao(s);
  if (_igual(s.pendentesDe, ind.pendentesDe) && _igual(s.unidades, ind.unidades) && _igual(s.srs, ind.srs)) return false;
  await doc.ref.update(ind);   // não mexe em atualizadoEm
  return true;
}

// Uma única vez: preenche os índices de todas as solicitações antigas
async function indexarTudoUmaVez(estadoRef, estado) {
  if (estado.indicesSolicitacoesV1) return;   // já feito (marca no mesmo documento de estado do bot)
  const snap = await db.collection('solicitacoes').get();
  let n = 0;
  for (const doc of snap.docs) if (await corrigirIndice(doc)) n++;
  await estadoRef.set({ indicesSolicitacoesV1: admin.firestore.Timestamp.now() }, { merge: true });
  console.log(`[índices] ${n} de ${snap.size} solicitações indexadas (execução única).`);
}

async function processarSolicitacoes(desde) {
  // Uma consulta só: tudo que foi criado OU alterado desde a última verificação.
  // Criadas → push de assinatura; todas → índices conferidos (quem ainda usa
  // a versão antiga do site assina sem atualizar o campo pendentesDe).
  const snap = await db.collection('solicitacoes')
    .where('atualizadoEm', '>', desde)
    .get();

  for (const doc of snap.docs) {
    try { await corrigirIndice(doc); } catch (e) { console.warn('[índices]', doc.id, e.message); }
    const data = doc.data();
    // só as novas (ou corrigidas e reenviadas para assinatura) geram push
    const nova      = data.criadoEm && data.criadoEm.toMillis() > desde.toMillis();
    const reenviada = data.reenviadoEm && data.reenviadoEm.toMillis() > desde.toMillis();
    if (!nova && !reenviada) continue;
    const sufixo = reenviada && !nova ? ' (documento corrigido)' : '';
    const tagV   = reenviada && !nova ? '-v' + (data.versao || 2) : '';
    const pendentes = (data.assinantes || []).filter(a => a.status === 'pendente' && a.emailUnidade);
    // Em exercício: o push vai para a pessoa (substituto/a), não para a unidade do lugar
    const unidadesUnicas = [...new Set(pendentes.filter(a => !a.emExercicio).map(a => a.emailUnidade))];
    const substitutos = pendentes.filter(a => a.emExercicio);
    const titulo  = data.titulo || 'Solicitação de transferência';
    const criador = data.nomeCriador || data.emailCriador || 'Alguém';

    for (const emailUnidade of unidadesUnicas) {
      await enviarPushUnidade({
        emailUnidade,
        titulo: '✍️ Assinatura Pendente' + sufixo,
        corpo:  criador + ' solicitou sua anuência em: ' + titulo,
        tag:    'assinatura-' + doc.id + tagV,
      });
    }
    for (const a of substitutos) {
      await enviarPushPessoas({
        emails: [a.email],
        titulo: '✍️ Assinatura Pendente (em exercício)' + sufixo,
        corpo:  criador + ' solicitou sua anuência, como ' + (a.cargo || 'substituto(a)') + ' — ' + (a.unidade || '') + ', em: ' + titulo,
        tag:    'assinatura-' + doc.id + tagV,
      });
    }
  }
}

// ── Avisos do Mural (por pessoa, conforme os destinatários do aviso) ──
// Mesma regra de js/avisos.js (avisoParaMim)
function avisoPara(a, p) {
  const pub = a.publico || { tipo: 'todos' };
  if (Array.isArray(pub.perfis) && pub.perfis.length && !pub.perfis.includes(p.tipo)) return false;
  if (pub.tipo === 'regional') return !!p.srCod && p.srCod === pub.valor;
  if (pub.tipo === 'unidade')  return !!p.unidadeEmail && p.unidadeEmail === (pub.valor || '').toLowerCase();
  return true;
}

async function processarAvisos(desde) {
  const snap = await db.collection('avisos').where('criadoEm', '>', desde).get();
  if (snap.empty) return;
  const { pessoas } = await diretorio();
  const agora = Date.now();
  for (const doc of snap.docs) {
    const a = doc.data();
    if (a.ativo === false) continue;
    if (a.expiraEm && a.expiraEm.toMillis() <= agora) continue;
    const autor = canonico(a.criadoPor);
    const emails = pessoas.filter(p => avisoPara(a, p) && canonico(p.email) !== autor).map(p => p.email);
    if (!emails.length) continue;
    await enviarPushPessoas({
      emails,
      titulo: (a.importante ? '⚠️ ' : '📢 ') + 'Novo aviso da CRV',
      corpo:  (a.titulo || 'Aviso') + ' — toque para ler e confirmar.',
      tag:    'aviso-' + doc.id,
    });
  }
}

// ── Mensagens do chat (por pessoa: o outro participante da conversa) ──
async function processarMensagens(desde) {
  const convs = await db.collection('conversas').where('ultimaMensagemEm', '>', desde).get();
  for (const c of convs.docs) {
    const participantes = c.data().participantes || [];
    const msgs = await c.ref.collection('mensagens').where('enviadaEm', '>', desde).get();
    // remetente → quantidade de mensagens novas
    const porRemetente = new Map();
    msgs.forEach(m => {
      const d = m.data();
      if (d.tipo === 'encerramento' || !d.de) return;
      const de = canonico(d.de);
      porRemetente.set(de, (porRemetente.get(de) || 0) + 1);
    });
    for (const [de, n] of porRemetente) {
      const destinatarios = participantes.filter(p => canonico(p) !== de);
      if (!destinatarios.length) continue;
      await enviarPushPessoas({
        emails: destinatarios,
        titulo: '💬 ' + (n > 1 ? n + ' novas mensagens' : 'Nova mensagem'),
        corpo:  'De ' + await nomeDe(de) + '. Abra o portal para ler.',
        tag:    'conversa-' + c.id,
      });
    }
  }
}

// ── Recados (para a unidade inteira ou para a Superintendência) ──
async function processarRecados(desde) {
  const snap = await db.collection('recados').where('enviadoEm', '>', desde).get();
  if (snap.empty) return;
  const { pessoas } = await diretorio();
  for (const doc of snap.docs) {
    const r = doc.data();
    const de = canonico(r.de);
    let emails = [];
    if (r.destinoTipo === 'unidade') {
      const un = (r.destino || '').toLowerCase();
      emails = pessoas.filter(p => ['dir', 'cpen', 'servidor'].includes(p.tipo) && p.unidadeEmail === un).map(p => p.email);
    } else if (r.destinoTipo === 'regional') {
      emails = pessoas.filter(p => p.tipo === 'super' && p.srCod === r.destino).map(p => p.email);
    }
    emails = emails.filter(e => canonico(e) !== de);
    if (!emails.length) continue;
    await enviarPushPessoas({
      emails,
      titulo: '📨 Novo recado',
      corpo:  'De ' + await nomeDe(de) + '. Abra o portal para ler.',
      tag:    'recado-' + doc.id,
    });
  }
}

// ── Escala de Plantão: pedidos de troca e respostas ──
// escala_eventos guarda criadoEm/respondidoEm em milissegundos (Date.now()).
const HORARIOS_EXTRA = { D08: '08:00 às 16:00', D10: '10:00 às 18:00', D12: '12:00 às 20:00', D16: '16:00 às 00:00', N22: '22:00 às 06:00', N00: '00:00 às 08:00' };
const dataBr = iso => iso ? iso.slice(8, 10) + '/' + iso.slice(5, 7) : '—';
async function processarTrocasPlantao(desde) {
  const ms = desde.toMillis();
  const [novos, respondidos] = await Promise.all([
    db.collection('escala_eventos').where('criadoEm', '>', ms).get(),
    db.collection('escala_eventos').where('respondidoEm', '>', ms).get(),
  ]);
  const lotesAvisados = new Set();   // extras marcados juntos: um push só
  for (const doc of novos.docs) {
    const t = doc.data();
    if (t.lote) { if (lotesAvisados.has('n' + t.lote)) continue; lotesAvisados.add('n' + t.lote); }
    if (t.tipo === 'movimentacao' && t.status === 'pendente' && t.solicitadoEmail) {
      await enviarPushPessoas({
        emails: [t.solicitadoEmail],
        titulo: '✋ Movimentação na escala',
        corpo:  `${t.solicitanteNome || t.criadoPor} quer movimentar você: ${t.de ? dataBr(t.de) + ' → ' : 'plantão extra em '}${dataBr(t.para)}. Abra o portal para autorizar ou negar.`,
        tag:    'mov-' + doc.id,
      });
      continue;
    }
    if (t.tipo === 'extra' && t.status === 'pendente' && t.solicitadoEmail) {
      await enviarPushPessoas({
        emails: [t.solicitadoEmail],
        titulo: '⏱️ Plantão extra marcado para você',
        corpo:  `${t.solicitanteNome || t.criadoPor} marcou plantão extra para você em ${dataBr(t.dia)} (${novos.docs.map(d => d.data()).filter(x => t.lote ? x.lote === t.lote : x === t).map(x => HORARIOS_EXTRA[x.horario] || x.horario).join(", ") || HORARIOS_EXTRA[t.horario]}). Abra o portal para aceitar ou recusar.`,
        tag:    'extra-' + doc.id,
      });
      continue;
    }
    if (t.tipo !== 'permuta' || t.status !== 'pendente' || !t.solicitadoEmail) continue;
    // Quem responde: respondeEmail (trocas novas) ou o solicitado (antigas)
    const cadastrouPeloSolicitante = t.respondeEmail && t.respondeEmail === t.solicitanteEmail;
    await enviarPushPessoas({
      emails: [t.respondeEmail || t.solicitadoEmail],
      titulo: cadastrouPeloSolicitante ? '⇄ Confirme a troca de plantão' : '⇄ Pedido de troca de plantão',
      corpo:  cadastrouPeloSolicitante
        ? `${t.solicitadoNome || t.solicitadoEmail} cadastrou a troca que você pediu: você trabalha ${dataBr(t.dia2)} e ele(a) trabalha ${dataBr(t.dia1)}. Abra o portal para confirmar.`
        : `${t.solicitanteNome || t.solicitanteEmail}: você trabalha ${dataBr(t.dia1)} e ele(a) trabalha ${dataBr(t.dia2)}. Abra o portal para aceitar ou recusar.`,
      tag:    'troca-' + doc.id,
    });
  }
  for (const doc of respondidos.docs) {
    const t = doc.data();
    if (t.lote) { if (lotesAvisados.has('r' + t.lote)) continue; lotesAvisados.add('r' + t.lote); }
    if (t.tipo === 'extra' && ['aprovada', 'negada'].includes(t.status) && t.criadoPor && t.solicitadoEmail) {
      await enviarPushPessoas({
        emails: [t.criadoPor],
        titulo: t.status === 'aprovada' ? '✅ Plantão extra aceito' : '❌ Plantão extra recusado',
        corpo:  `${t.solicitadoNome || t.servidorEmail} ${t.status === 'aprovada' ? 'aceitou' : 'recusou'} o plantão extra de ${dataBr(t.dia)}.`
                + (t.motivoRecusa ? ' Motivo: ' + t.motivoRecusa : ''),
        tag:    'extra-resp-' + doc.id,
      });
      continue;
    }
    if (t.tipo === 'movimentacao' && ['aprovada', 'negada'].includes(t.status) && t.criadoPor) {
      await enviarPushPessoas({
        emails: [t.criadoPor],
        titulo: t.status === 'aprovada' ? '✅ Movimentação autorizada' : '❌ Movimentação negada',
        corpo:  `${t.solicitadoNome || t.servidorEmail} ${t.status === 'aprovada' ? 'autorizou' : 'negou'} a movimentação para ${dataBr(t.para)}.`
                + (t.motivoRecusa ? ' Motivo: ' + t.motivoRecusa : ''),
        tag:    'mov-resp-' + doc.id,
      });
      continue;
    }
    if (t.tipo !== 'permuta' || !['aceita', 'recusada'].includes(t.status) || !t.solicitanteEmail) continue;
    // Resposta vai para quem cadastrou a troca
    const respNome = t.respondeEmail === t.solicitanteEmail ? (t.solicitanteNome || t.solicitanteEmail) : (t.solicitadoNome || t.solicitadoEmail);
    await enviarPushPessoas({
      emails: [t.criadoPor || t.solicitanteEmail],
      titulo: t.status === 'aceita' ? '✅ Troca de plantão aceita' : '❌ Troca de plantão recusada',
      corpo:  `${respNome} ${t.status === 'aceita' ? 'aceitou' : 'recusou'} a troca de ${dataBr(t.dia1)} por ${dataBr(t.dia2)}.`
              + (t.motivoRecusa ? ' Motivo: ' + t.motivoRecusa : ''),
      tag:    'troca-resp-' + doc.id,
    });
  }
}

async function main() {
  const estadoRef = db.collection(ESTADO_DOC[0]).doc(ESTADO_DOC[1]);
  const estadoSnap = await estadoRef.get();
  const agora = admin.firestore.Timestamp.now();

  // Primeira execução: olha as últimas 24h (não o histórico todo), pra não
  // reenviar pendências muito antigas mas ainda pegar algo recente/de teste.
  const desde = estadoSnap.exists
    ? estadoSnap.data().ultimaVerificacao
    : admin.firestore.Timestamp.fromMillis(agora.toMillis() - 24 * 60 * 60 * 1000);

  try { await indexarTudoUmaVez(estadoRef, estadoSnap.exists ? estadoSnap.data() : {}); } catch (e) { console.error('Erro ao indexar solicitações:', e.message); }

  // Cada etapa independente: a falha de uma não impede as outras
  // processarMensagens/processarRecados desligados: chat e recados foram removidos do site (dez/2026)
  const etapas = { processarCadastros, processarSolicitacoes, processarAvisos, processarTrocasPlantao };
  const resultados = await Promise.allSettled(Object.values(etapas).map(f => f(desde)));
  let falhou = false;
  resultados.forEach((r, i) => {
    if (r.status === 'rejected') { falhou = true; console.error('Erro em', Object.keys(etapas)[i] + ':', r.reason); }
  });
  await estadoRef.set({ ultimaVerificacao: agora }, { merge: true });
  if (falhou) process.exitCode = 1;
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch(e => { console.error(e); process.exit(1); });
