/* ============================================================
   FIREBASE V2 — Autenticação para o Gerador de Ofícios V2
   Módulo independente: detecta sessão ativa e expõe:
     window._v2Usuario  — Firebase user (ou null)
     window._v2Unidade  — objeto de unidade (ou null)
     window._v2CriarSolicitacaoAssinatura() — salva no Firestore
   Chama window._onV2AuthReady(user, unidade) quando pronto.
   ============================================================ */

import { initializeApp, getApps, getApp }
                             from "https://www.gstatic.com/firebasejs/10.11.0/firebase-app.js";
import { getAuth, onAuthStateChanged }
                             from "https://www.gstatic.com/firebasejs/10.11.0/firebase-auth.js";
import { getFirestore, doc, getDoc, addDoc, updateDoc, collection, serverTimestamp }
                             from "https://www.gstatic.com/firebasejs/10.11.0/firebase-firestore.js";
import { FIREBASE_CONFIG as firebaseConfig, emailCanonico, indiceSolicitacao, limparHtmlOficio } from "../../js/config-crv.js?v=8";

/*
 * Usa o app DEFAULT (sem nome) para compartilhar a sessão com o site
 * principal. App nomeado usaria chave de storage separada e nunca
 * encontraria a sessão do usuário já autenticado.
 */
const app  = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db   = getFirestore(app);

/*
 * Sincroniza diretor(a)/contato/endereço das unidades com o Firestore
 * (mesma fonte usada pelo editor "Atualizar Unidades" do site principal),
 * mantendo o array estático de dados.js como respaldo caso o Firestore
 * não esteja disponível. Faz merge in-place em UNS, então getUns() já
 * reflete os dados atualizados a partir daqui.
 */
(async function _sincronizarUnidadesV2() {
  try {
    const snap = await getDoc(doc(db, 'unidades_config', 'principal'));
    if (!snap.exists() || typeof UNS === 'undefined') return;
    const remotas = snap.data().unidades || [];
    remotas.forEach(function (ru) {
      var alvo = UNS.find(function (u) { return u.em === ru.email; });
      if (alvo) {
        alvo.n   = ru.nome    || alvo.n;
        alvo.c   = ru.cidade  || alvo.c;
        alvo.dir = ru.diretor || alvo.dir;
        alvo.tel = ru.tel     || alvo.tel;
        alvo.e   = ru.end     || alvo.e;
      }
    });
    /* nomes dos Superintendentes (busca do substituto em exercício e bloco de assinaturas) */
    const srs = snap.data().sr || {};
    if (typeof SR !== 'undefined') Object.keys(srs).forEach(function (cod) {
      if (SR[cod] && srs[cod].superintendente) SR[cod].s = srs[cod].superintendente;
    });
  } catch (_) { /* Firestore indisponível — mantém os dados estáticos de dados.js */ }
})();

/* Resolve unidade a partir do e-mail institucional ou Firestore */
async function _resolverUnidade(user) {
  const e = emailCanonico(user.email);   // cogri@ → cogridir@

  /* Diretor: pe01dir@pp.sc.gov.br → pe01@pp.sc.gov.br */
  const dirMatch = e.match(/^(.+)dir@pp\.sc\.gov\.br$/);
  if (dirMatch) {
    const base = dirMatch[1] + '@pp.sc.gov.br';
    const uns = typeof getUns === 'function' ? getUns() : (window._unsCache || []);
    return uns.find(u => u.em.toLowerCase() === base) || null;
  }

  /* Coord. Penal: pe01cpen@pp.sc.gov.br */
  const cpenMatch = e.match(/^(.+)cpen@pp\.sc\.gov\.br$/);
  if (cpenMatch) {
    const base = cpenMatch[1] + '@pp.sc.gov.br';
    const uns = typeof getUns === 'function' ? getUns() : (window._unsCache || []);
    return uns.find(u => u.em.toLowerCase() === base) || null;
  }

  /* Servidor particular — busca Firestore */
  if (!e.endsWith('@pp.sc.gov.br')) {
    try {
      const snap = await getDoc(doc(db, 'usuarios_cadastrados', user.uid));
      if (snap.exists()) {
        const d = snap.data();
        if (d.status === 'aprovado') {
          const uns = typeof getUns === 'function' ? getUns() : (window._unsCache || []);
          return uns.find(u => u.em === d.emailUnidade) || null;
        }
      }
    } catch (_) {}
  }

  return null;
}

/* Estado inicial explícito — antes do onAuthStateChanged disparar */
window._v2AuthPending = true;
window._v2Usuario     = null;
window._v2CriarSolicitacaoAssinatura = null;

/* Promise que resolve quando o auth state é conhecido pela primeira vez */
let _resolveV2Auth;
window._v2AuthReady = new Promise(function(resolve) { _resolveV2Auth = resolve; });

onAuthStateChanged(auth, async (user) => {
  window._v2AuthPending = false;
  window._v2Usuario = user || null;

  if (user) {
    window._v2CriarSolicitacaoAssinatura = async function ({ titulo, conteudo, unidadeOrigem, assinantes, presos, resumo, transf, estadoGerador }) {
      const uns  = typeof getUns === 'function' ? getUns()
                 : (typeof UNS !== 'undefined'  ? UNS : []);
      const uObj = uns.find(u => u.em === unidadeOrigem) || {};
      const dados = {
        titulo,
        conteudo:           limparHtmlOficio(conteudo),
        resumo:             resumo || '',
        presos:             (presos || []).map(p => ({ nome: p.nome || '', ipen: p.ipen || '' })),
        emailUnidadeOrigem: unidadeOrigem,
        nomeUnidadeOrigem:  uObj.n || '',
        emailCriador:       user.email,
        nomeCriador:        user.displayName || user.email,
        assinantes: assinantes.map(a => ({
          email:        a.email,
          nome:         a.nome,
          emailUnidade: a.emailUnidade || '',
          status:       'pendente',
          dataAcao:     null,
          motivo:       null,
          // assinatura em exercício (substituto.js): quem assina não é o(a) titular do lugar
          ...(a.emExercicio ? { emExercicio: true, cargo: a.cargo || '', unidade: a.unidade || '' } : {}),
        })),
        statusGeral:  'em_andamento',
        // dados organizados da transferência (para gerar as comunicações no Painel)
        ...(transf ? { transf } : {}),
        // respostas do formulário (JSON): reabrir o pedido no Gerador para editar
        ...(estadoGerador ? { estadoGerador } : {}),
        criadoEm:     serverTimestamp(),
        atualizadoEm: serverTimestamp(),
      };
      // índices para as consultas por pessoa/unidade/regional (ver indiceSolicitacao em js/config-crv.js)
      const ref  = await addDoc(collection(db, 'solicitacoes'), { ...dados, ...indiceSolicitacao(dados, uns) });
      return ref.id;
    };
    /* Edição de pedido reaberto no Gerador (edicao-pedido.js)
       modo 'reenvio' → unidade de origem/quem criou: todas as assinaturas voltam a pendente
       modo 'crv'     → retificação da CRV: mantém as assinaturas; registro em /retificacoes */
    window._v2AtualizarSolicitacao = async function (id, { modo, titulo, conteudo, presos, resumo, transf, estadoGerador, assinantes, motivo }) {
      const ref   = doc(db, 'solicitacoes', id);
      const snap  = await getDoc(ref);
      if (!snap.exists()) throw new Error('Pedido não encontrado.');
      const atual = snap.data();
      const uns   = typeof getUns === 'function' ? getUns() : (typeof UNS !== 'undefined' ? UNS : []);
      const comuns = { titulo, conteudo: limparHtmlOficio(conteudo), resumo, estadoGerador,
                       presos: (presos || []).map(p => ({ nome: p.nome || '', ipen: p.ipen || '' })),
                       ...(transf ? { transf } : {}) };
      if (modo === 'crv') {
        const email = user.email.toLowerCase();
        await addDoc(collection(db, 'retificacoes'), {
          solicitacaoId: id, titulo: atual.titulo || '', porEmail: email,
          porNome: user.displayName || email, em: serverTimestamp(), justificativa: motivo,
          antes: { conteudo: atual.conteudo || '', presos: atual.presos || [], resumo: atual.resumo || '' },
        });
        await updateDoc(ref, { ...comuns, retificado: true });
        return;
      }
      /* Reenvio: os SIGNATÁRIOS NÃO MUDAM (mesmas pessoas, mesma ordem). Só voltam a
         pendente. Para trocar quem assina, cancela-se o pedido e cria-se outro.
         (As regras do Firestore recusam qualquer troca.) */
      const chave = l => (l || []).map(a => emailCanonico(a.email)).sort().join('|');
      if (chave(assinantes) !== chave(atual.assinantes)) {
        throw new Error('Os signatários não podem ser alterados no reenvio. Para mudar quem assina, cancele este pedido e crie um novo.');
      }
      // mesma ordem do pedido original; nome/cargo podem ser atualizados (ex.: novo Diretor na mesma conta)
      const novos = (atual.assinantes || []).map(a => {
        const n = assinantes.find(x => emailCanonico(x.email) === emailCanonico(a.email)) || {};
        return {
          email: a.email, nome: n.nome || a.nome, emailUnidade: a.emailUnidade || '',
          status: 'pendente', dataAcao: null, motivo: null,
          ...(n.emExercicio || a.emExercicio
              ? { emExercicio: true, cargo: n.cargo || a.cargo || '', unidade: n.unidade || a.unidade || '' } : {}),
        };
      });
      const novo = { ...atual, assinantes: novos, statusGeral: 'em_andamento' };
      await updateDoc(ref, {
        ...comuns,
        assinantes: novos, statusGeral: 'em_andamento', acoesEm: {},
        versao: (atual.versao || 1) + 1,
        correcao: { motivo, porEmail: user.email, porNome: user.displayName || user.email, em: Date.now() },
        reenviadoEm: serverTimestamp(), atualizadoEm: serverTimestamp(),
        ...indiceSolicitacao(novo, uns),
      });
    };

    /* Comunicações de entrada/saída geradas a partir do Painel */
    window._v2LerSolicitacao = async function (id) {
      const snap = await getDoc(doc(db, 'solicitacoes', id));
      return snap.exists() ? { id: snap.id, ...snap.data() } : null;
    };
    window._v2SalvarComunicacao = async function (id, chave, dados) {
      await updateDoc(doc(db, 'solicitacoes', id), {
        ['comunicacoes.' + chave]: { ...dados, salvoEm: Date.now(), salvoPor: user.email },
      });
    };
  } else {
    window._v2CriarSolicitacaoAssinatura = null;
  }

  /* Resolve a Promise de auth — libera quem aguardava no modal */
  if (typeof _resolveV2Auth === 'function') _resolveV2Auth(user);

  /* Resolve unidade (pode ser async para servidor via Firestore) */
  const unidade = user ? await _resolverUnidade(user) : null;
  window._v2Unidade = unidade;

  if (typeof window._onV2AuthReady === 'function') {
    window._onV2AuthReady(user, unidade);
  }
});
