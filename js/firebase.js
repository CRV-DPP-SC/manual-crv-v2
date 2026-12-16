// ================================================
// CRV — Manual Operacional V2
// firebase.js — Autenticação, área restrita e cadastro
// ================================================
import { initializeApp }               from "https://www.gstatic.com/firebasejs/10.11.0/firebase-app.js";
import { getAuth, signInWithEmailAndPassword, createUserWithEmailAndPassword,
         updatePassword, reauthenticateWithCredential, EmailAuthProvider,
         sendPasswordResetEmail, onAuthStateChanged, signOut, verifyBeforeUpdateEmail }
                                        from "https://www.gstatic.com/firebasejs/10.11.0/firebase-auth.js";
import { getFirestore, doc, getDoc, setDoc, deleteDoc, collection, getDocs, query, where,
         serverTimestamp, getCountFromServer }
                                        from "https://www.gstatic.com/firebasejs/10.11.0/firebase-firestore.js";
import { FIREBASE_CONFIG, EMAILS_CRV, escHtml, RE_SUPERINTENDENTE, srDoSuperintendente, emailCanonico } from "./config-crv.js?v=8";
import { garantirEquipe } from "./equipe-crv.js?v=2";

const app  = initializeApp(FIREBASE_CONFIG);
const auth = getAuth(app);
const db   = getFirestore(app);

let usuarioAtual = null;
/* Senha usada no login do primeiro acesso — só em memória, para impedir que a
   nova senha seja igual à temporária (sem deixar a senha temporária no código). */
let _senhaPrimeiroAcesso = null;

// ══════════════════════════════════════════════
// PRESENÇA — usuários online
// ══════════════════════════════════════════════
const PRESENCA_INTERVALO_MS = 5 * 60 * 1000;    // envia sinal de vida a cada 5 min
const PRESENCA_TOLERANCIA_MS = 6 * 60 * 1000;   // considera "online" até 6 min sem sinal
let _presencaTimer = null;
let _presencaInfo  = null; // { tipo, unidadeEmail, unidadeNome, srCod, nome }

// ══════════════════════════════════════════════
// PERFIL — resolve localmente por padrão de e-mail
// ══════════════════════════════════════════════
function _resolverPerfil(email) {
  const e = emailCanonico(email);   // cogri@ → cogridir@ (logins alternativos)
  if (EMAILS_CRV.includes(e))                return { tipo: 'crv',   label: 'CRV',             cor: '#3b82f6' };
  if (RE_SUPERINTENDENTE.test(e))           return { tipo: 'super', label: 'Superintendente', cor: '#7c3aed' };
  if (/^.+dir@pp\.sc\.gov\.br$/.test(e))    return { tipo: 'dir',   label: 'Diretor(a)',      cor: '#15803d' };
  if (/^.+cpen@pp\.sc\.gov\.br$/.test(e))   return { tipo: 'cpen',  label: 'Coord. Penal',   cor: '#b45309' };
  return null; // e-mail particular — verificado no Firestore
}

// ══════════════════════════════════════════════
// TOPBAR — indicador de usuário logado
// ══════════════════════════════════════════════
function _nomeExibicao(email) {
  if (!email) return '';
  const prefix = email.split('@')[0];
  const partes = prefix.split('.');
  if (partes.length > 1) return partes[0].charAt(0).toUpperCase() + partes[0].slice(1).toLowerCase();
  return prefix.toUpperCase();
}

function _mostrarTopbarVisitante() {
  const area = document.getElementById('topbar-user-area');
  if (!area) return;
  area.innerHTML = `<button class="btn-topbar-login" onclick="window._abrirModalLogin()">Entrar</button>`;
  const btnS = document.getElementById('sidebar-btn-senha');
  if (btnS) btnS.style.display = 'none';
  const btnM = document.getElementById('sidebar-btn-mensagens');
  if (btnM) btnM.style.display = 'none';
  const atalhos = document.getElementById('sidebar-painel-atalhos');
  if (atalhos) atalhos.style.display = 'none';
  _mostrarSubMenuCRV(false);
  _mostrarSubMenuPainel(false);
}

function _iniciaisPerfil(email) {
  const e = emailCanonico(email);
  // SR: sr01sr@pp.sc.gov.br → SR01
  const srCodIni = srDoSuperintendente(e);
  if (srCodIni) return srCodIni;
  // DIR: pr01dir@ → PR01 | itapemadir@ → IT
  const dirM = e.match(/^(.+?)dir@pp\.sc\.gov\.br$/);
  if (dirM) {
    const numM = dirM[1].match(/^([a-z]{2,3})(\d+)$/);
    if (numM) return (numM[1] + numM[2]).toUpperCase();
    return dirM[1].substring(0, 2).toUpperCase();
  }
  // CPEN: pr01cpen@ → PE01 | itapemacpen@ → PE
  const cpenM = e.match(/^(.+?)cpen@pp\.sc\.gov\.br$/);
  if (cpenM) {
    const numM = cpenM[1].match(/^[a-z]+(\d+)$/);
    if (numM) return 'PE' + numM[1];
    return 'PE';
  }
  // fallback: 2 primeiros caracteres
  return e.split('@')[0].substring(0, 2).toUpperCase();
}

// ── Aguarda o carregamento de window.UNIDADES (evita corrida com _sincronizarUnidadesFirestore) ──
async function _aguardarUnidades(tentativas = 15) {
  while ((!window.UNIDADES || !window.UNIDADES.length) && tentativas-- > 0) {
    await new Promise(r => setTimeout(r, 300));
  }
}

// ── Envia a unidade/SR escolhida pro iframe do Painel (mesmo contrato de trocarUnidade) ──
function _enviarSelecaoPainel(valor) {
  const frame = document.getElementById('painel-embed-iframe');
  if (!frame) return;
  const jaCarregado = frame.src && frame.src.includes('painel');
  if (window.navegarPara) window.navegarPara('painel-embed');
  const enviar = () => frame.contentWindow?.postMessage({ crvSelecionarUnidade: valor }, '*');
  if (jaCarregado) enviar();
  else frame.addEventListener('load', enviar, { once: true });
}

// ── Posiciona a lista suspensa logo abaixo do botão ──
// A lista é position:fixed porque a .topbar tem overflow:hidden (cortava o conteúdo).
function _posicionarPainelTopbar(panel) {
  const trigger = panel.parentElement?.querySelector('.topbar-tree-trigger');
  if (!trigger) return;
  const r = trigger.getBoundingClientRect();
  const largura = Math.max(panel.offsetWidth, 260);
  const left = Math.min(r.left, window.innerWidth - largura - 8);
  panel.style.top  = (r.bottom + 4) + 'px';
  panel.style.left = Math.max(8, left) + 'px';
  panel.style.maxHeight = Math.max(200, window.innerHeight - r.bottom - 16) + 'px';
}
// Rolar ou redimensionar a janela reposiciona a lista aberta (acompanha o botão)
['resize', 'scroll'].forEach(ev => window.addEventListener(ev, () => {
  const p = document.getElementById('topbar-tree-panel');
  if (p && p.style.display !== 'none') _posicionarPainelTopbar(p);
}, { passive: true }));
// ── Atalhos do menu lateral: abre o Painel direto numa tela ('mural' | 'transferencias' | 'usuarios') ──
window.abrirTelaPainel = function (tela) {
  const frame = document.getElementById('painel-embed-iframe');
  if (!frame) return;
  const jaCarregado = frame.src && frame.src.includes('painel');
  if (window.navegarPara) window.navegarPara('painel-embed');
  const enviar = () => frame.contentWindow?.postMessage({ crvAbrirTela: tela }, location.origin);
  if (jaCarregado) enviar();
  else frame.addEventListener('load', enviar, { once: true });
};

// ── Seletor de Unidade/SR na barra do site principal, para CRV e SUPER ──
// Substitui o antigo seletor interno do iframe do Painel (que ficava num cabeçalho
// duplicado). Mesmo widget de árvore (com sanfona por SR) usado dentro do Painel,
// só que vive aqui fora e comunica a escolha via postMessage.
async function _montarSeletorPainelTopbar(perfil, user) {
  const host = document.getElementById('topbar-painel-seletor-wrap');
  if (!host) return;
  await _aguardarUnidades();
  const unidades = window.UNIDADES || [];
  const srInfo   = window.SR_INFO  || {};

  if (perfil.tipo === 'crv')        _montarTopbarTreeCRV(host, unidades, srInfo);
  else if (perfil.tipo === 'super') _montarTopbarTreeSuper(host, unidades, srInfo, user);
}

function _montarTopbarTreeCRV(host, unidades, srInfo) {
  const srs = [...new Set(unidades.map(u => u.sr))].sort();

  function buildTree(filtro) {
    filtro = (filtro || '').toLowerCase().trim();
    let html = '';
    srs.forEach(srCod => {
      const info  = srInfo[srCod] || {};
      const unids = unidades.filter(u => u.sr === srCod && (!filtro || u.nome.toLowerCase().includes(filtro)));
      if (filtro && !unids.length &&
          !srCod.toLowerCase().includes(filtro) &&
          !(info.nome || '').toLowerCase().includes(filtro)) return;
      const hasMatch = filtro && unids.length > 0;
      html += `<div class="topbar-tree-sr" id="tbtsr-${srCod}">
        <span class="topbar-tree-sr-arrow${hasMatch ? ' open' : ''}" id="tbtarr-${srCod}" onclick="event.stopPropagation();_tbTreeToggleSR('${srCod}')">▶</span>
        <span style="flex:1;cursor:pointer;" onclick="_tbTreeSelSR('${srCod}')">${srCod} — ${info.nome || srCod}</span>
      </div>
      <div class="topbar-tree-units${hasMatch ? ' open' : ''}" id="tbtunits-${srCod}">
        ${(filtro ? unids : unidades.filter(u => u.sr === srCod)).map(u =>
          `<div class="topbar-tree-unit" onclick="_tbTreeSelUnit('${u.email}')">${u.nome}</div>`
        ).join('')}
      </div>`;
    });
    return html;
  }

  host.innerHTML = `
    <div class="topbar-tree-wrap" id="topbar-tree-wrap">
      <button class="topbar-tree-trigger" onclick="_tbTreeAbrirFechar(event)" title="Escolher regional ou unidade" aria-label="Escolher regional ou unidade">
        <span id="topbar-tree-label">✦ CRV — Visão geral</span>
        <span class="topbar-tree-trigger-arrow" id="topbar-tree-trigger-arrow">▾</span>
      </button>
      <div class="topbar-tree-panel" id="topbar-tree-panel" style="display:none;">
        <input class="topbar-tree-search" placeholder="🔍 Buscar regional ou unidade…"
               oninput="_tbTreeFiltrar(this.value)" onclick="event.stopPropagation()">
        <div id="topbar-tree-body">
          <div class="topbar-tree-sr selecionado" onclick="_tbTreeSelCRV()"
               style="border-bottom:1px solid rgba(255,255,255,.1);margin-bottom:4px;">✦ CRV — Visão geral</div>
          ${buildTree('')}
        </div>
      </div>
    </div>`;

  function _fechar() {
    const panel = document.getElementById('topbar-tree-panel');
    const arrow = document.getElementById('topbar-tree-trigger-arrow');
    if (panel) panel.style.display = 'none';
    if (arrow) arrow.textContent = '▾';
  }
  function _atualizarLabel(txt) {
    const lbl = document.getElementById('topbar-tree-label');
    if (lbl) lbl.textContent = txt;
  }

  window._tbTreeAbrirFechar = function (e) {
    e.stopPropagation();
    const panel  = document.getElementById('topbar-tree-panel');
    const arrow  = document.getElementById('topbar-tree-trigger-arrow');
    const search = document.querySelector('#topbar-tree-panel .topbar-tree-search');
    if (!panel) return;
    const aberto = panel.style.display !== 'none';
    panel.style.display = aberto ? 'none' : 'block';
    if (!aberto) _posicionarPainelTopbar(panel);
    if (arrow) arrow.textContent = aberto ? '▾' : '▴';
    if (!aberto && search) { search.value = ''; window._tbTreeFiltrar(''); search.focus(); }
  };
  window._tbTreeSelSR = function (srCod) {
    _enviarSelecaoPainel('__sr_' + srCod + '__');
    _atualizarLabel(`${srCod} — ${(srInfo[srCod] || {}).nome || srCod}`);
    _fechar();
  };
  window._tbTreeSelCRV = function () {
    _enviarSelecaoPainel('__crv__');
    _atualizarLabel('✦ CRV — Visão geral');
    _fechar();
  };
  window._tbTreeSelUnit = function (email) {
    const u = unidades.find(x => x.email === email);
    _enviarSelecaoPainel(email);
    _atualizarLabel(u ? u.nome : email);
    _fechar();
  };
  window._tbTreeFiltrar = function (val) {
    const body = document.getElementById('topbar-tree-body');
    if (!body) return;
    const crvItem = body.querySelector('.topbar-tree-sr.selecionado');
    body.innerHTML = (crvItem ? crvItem.outerHTML : '') + buildTree(val);
  };
  // Efeito sanfona: abrir uma SR fecha as demais.
  window._tbTreeToggleSR = function (srCod) {
    const estavaAberto = document.getElementById('tbtunits-' + srCod)?.classList.contains('open');
    document.querySelectorAll('.topbar-tree-units.open').forEach(el => el.classList.remove('open'));
    document.querySelectorAll('.topbar-tree-sr-arrow.open').forEach(el => el.classList.remove('open'));
    if (!estavaAberto) {
      document.getElementById('tbtunits-' + srCod)?.classList.add('open');
      document.getElementById('tbtarr-' + srCod)?.classList.add('open');
    }
  };

  document.addEventListener('click', function _closeDrop(e) {
    const wrap = document.getElementById('topbar-tree-wrap');
    if (wrap && !wrap.contains(e.target)) _fechar();
  });
}

function _montarTopbarTreeSuper(host, unidades, srInfo, user) {
  const srCod = srDoSuperintendente(user.email);
  const nomeSr = srCod ? (srInfo[srCod]?.nome || srCod) : 'Minha SR';
  const unidadesSr = unidades.filter(u => u.sr === srCod);

  host.innerHTML = `
    <div class="topbar-tree-wrap" id="topbar-tree-wrap">
      <button class="topbar-tree-trigger" onclick="_tbTreeAbrirFechar(event)" title="Escolher regional ou unidade" aria-label="Escolher regional ou unidade">
        <span id="topbar-tree-label">✦ ${srCod || 'Minha SR'} — ${nomeSr}</span>
        <span class="topbar-tree-trigger-arrow" id="topbar-tree-trigger-arrow">▾</span>
      </button>
      <div class="topbar-tree-panel" id="topbar-tree-panel" style="display:none;">
        <div id="topbar-tree-body">
          <div class="topbar-tree-sr selecionado" onclick="_tbTreeSelSuperSR()"
               style="border-bottom:1px solid rgba(255,255,255,.1);margin-bottom:4px;">✦ ${srCod || 'Minha SR'} — ${nomeSr}</div>
          ${unidadesSr.map(u => `<div class="topbar-tree-unit" onclick="_tbTreeSelUnit('${u.email}')">${u.nome}</div>`).join('')}
        </div>
      </div>
    </div>`;

  function _fechar() {
    const panel = document.getElementById('topbar-tree-panel');
    const arrow = document.getElementById('topbar-tree-trigger-arrow');
    if (panel) panel.style.display = 'none';
    if (arrow) arrow.textContent = '▾';
  }
  function _atualizarLabel(txt) {
    const lbl = document.getElementById('topbar-tree-label');
    if (lbl) lbl.textContent = txt;
  }

  window._tbTreeAbrirFechar = function (e) {
    e.stopPropagation();
    const panel = document.getElementById('topbar-tree-panel');
    const arrow = document.getElementById('topbar-tree-trigger-arrow');
    if (!panel) return;
    const aberto = panel.style.display !== 'none';
    panel.style.display = aberto ? 'none' : 'block';
    if (!aberto) _posicionarPainelTopbar(panel);
    if (arrow) arrow.textContent = aberto ? '▾' : '▴';
  };
  window._tbTreeSelSuperSR = function () {
    _enviarSelecaoPainel('__sr__');
    _atualizarLabel(`✦ ${srCod || 'Minha SR'} — ${nomeSr}`);
    _fechar();
  };
  window._tbTreeSelUnit = function (email) {
    const u = unidadesSr.find(x => x.email === email);
    _enviarSelecaoPainel(email);
    _atualizarLabel(u ? u.nome : email);
    _fechar();
  };

  document.addEventListener('click', function _closeDrop(e) {
    const wrap = document.getElementById('topbar-tree-wrap');
    if (wrap && !wrap.contains(e.target)) _fechar();
  });
}

// ── Resolve escopo de presença (tipo + unidade/regional) e envia sinal de vida ──
async function _iniciarPresenca(user) {
  const email = (user.email || '').toLowerCase();
  const perfil = _resolverPerfil(email);
  let tipo = null, unidadeEmail = '', srCod = '';
  await _aguardarUnidades();

  if (perfil?.tipo === 'crv') {
    tipo = 'crv';
  } else if (perfil?.tipo === 'super') {
    tipo = 'super';
    srCod = srDoSuperintendente(email);
  } else if (perfil?.tipo === 'dir' || perfil?.tipo === 'cpen') {
    tipo = perfil.tipo;
    unidadeEmail = emailCanonico(email).replace(/dir@pp\.sc\.gov\.br$/, '@pp.sc.gov.br')
                         .replace(/cpen@pp\.sc\.gov\.br$/, '@pp.sc.gov.br');
    const unidade = (window.UNIDADES || []).find(u => u.email === unidadeEmail);
    srCod = unidade?.sr || '';
  } else {
    try {
      const snap = await getDoc(doc(db, 'usuarios_cadastrados', user.uid));
      if (snap.exists() && snap.data().status === 'aprovado') {
        tipo = 'servidor';
        const dados = snap.data();
        unidadeEmail = dados.emailUnidade || '';
        const unidade = (window.UNIDADES || []).find(u => u.email === unidadeEmail);
        srCod = unidade?.sr || dados.srUnidade || '';
        _presencaInfo = { tipo, unidadeEmail, srCod, nome: dados.nome || _nomeExibicao(email) };
      }
    } catch (_) { /* sem cadastro aprovado — não registra presença */ }
  }

  if (!tipo) return;
  if (!_presencaInfo) _presencaInfo = { tipo, unidadeEmail, srCod, nome: _nomeExibicao(email) };
  window._presencaInfo = _presencaInfo;

  const enviarPulso = async () => {
    if (document.hidden) return;
    try {
      await setDoc(doc(db, 'presencas', user.uid), {
        nome: _presencaInfo.nome, email, perfil: tipo,
        unidadeEmail, srCod,
        updatedAt: serverTimestamp()
      });
      await setDoc(doc(db, 'presencas_pulso', user.uid), { ts: serverTimestamp() });
    } catch (_) { /* falha de pulso não deve travar a navegação */ }
  };

  enviarPulso();
  clearInterval(_presencaTimer);
  _presencaTimer = setInterval(enviarPulso, PRESENCA_INTERVALO_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) enviarPulso(); });

  // Contador "online": cada atualização custa 1 leitura. Antes rodava a cada 5 min em
  // TODA aba aberta (inclusive esquecidas) — ~100 abas × 12/h. Agora atualiza ao entrar,
  // ao clicar no contador e quando a aba volta a ficar visível (no máx. a cada 30 min).
  _atualizarContadorOnline();
  clearInterval(window._presencaContadorTimer);
  if (!window._contadorVisivelOuvindo) {
    window._contadorVisivelOuvindo = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && usuarioAtual && Date.now() - (window._contadorOnlineEm || 0) > 30 * 60 * 1000) {
        _atualizarContadorOnline();
      }
    });
  }
}

function _pararPresenca(user) {
  clearInterval(_presencaTimer);
  clearInterval(window._presencaContadorTimer);
  _presencaTimer = null;
  _presencaInfo = null;
  window._presencaInfo = null;
  document.getElementById('online-panel')?.remove();
  document.getElementById('mensagens-panel')?.remove();
  if (user) {
    deleteDoc(doc(db, 'presencas', user.uid)).catch(() => {});
    deleteDoc(doc(db, 'presencas_pulso', user.uid)).catch(() => {});
  }
}

async function _atualizarContadorOnline() {
  const num = document.getElementById('online-count-num');
  if (!num) return;
  window._contadorOnlineEm = Date.now();
  try {
    const cutoff = new Date(Date.now() - PRESENCA_TOLERANCIA_MS);
    const q = query(collection(db, 'presencas_pulso'), where('ts', '>', cutoff));
    const snap = await getCountFromServer(q);
    num.textContent = snap.data().count;
  } catch (_) { num.textContent = '—'; }
}

// ── Painel de detalhamento (clique no contador) ──
window._toggleOnlinePanel = async function () {
  const existente = document.getElementById('online-panel');
  if (existente) { existente.remove(); return; }
  if (!usuarioAtual) return;
  _atualizarContadorOnline();

  const cutoff = new Date(Date.now() - PRESENCA_TOLERANCIA_MS);
  const cutoffMs = cutoff.getTime();
  let itens = [];
  try {
    const snap = await getDocs(query(collection(db, 'presencas'), where('updatedAt', '>', cutoff)));
    snap.forEach(d => {
      const p = d.data();
      if ((p.updatedAt?.toMillis?.() || 0) >= cutoffMs) itens.push(p);
    });
  } catch (e) { console.error('Erro ao carregar presenças:', e); }

  const SR_NOME_CURTO = {
    SR01: 'Grande Florianópolis', SR02: 'Sul', SR03: 'Norte', SR04: 'Vale do Itajaí',
    SR05: 'Serrana', SR06: 'Oeste', SR07: 'Médio Vale', SR08: 'Planalto Norte'
  };
  const nomeRegional = cod => SR_NOME_CURTO[cod] || window.SR_INFO?.[cod]?.nome || cod;
  const n2 = n => String(n).padStart(2, '0');
  const funcaoPrimaria = { super: 'Superintendente', dir: 'Diretor(a)', cpen: 'Coordenador de Execução Penal' };
  const rotuloBadge = { crv: 'DPP', servidor: 'Servidor' };
  const souDpp = _presencaInfo?.tipo === 'crv';
  const linha = p => {
    const funcao = funcaoPrimaria[p.perfil];
    const principal = escHtml(funcao || p.nome || p.email);
    const secundario = funcao ? '' : (rotuloBadge[p.perfil] || '');
    const mostrarMsg = souDpp && p.email !== usuarioAtual?.email?.toLowerCase();
    return `
    <div style="display:flex;align-items:center;gap:8px;padding:5px 6px 5px 24px;border-radius:6px;">
      <span style="width:6px;height:6px;border-radius:50%;background:#22c55e;flex-shrink:0;"></span>
      <span title="${principal}" style="font-size:.78rem;color:var(--cinza-900,#1a1a17);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${principal}</span>
      ${mostrarMsg ? `<span data-email="${escHtml(p.email)}" onclick="window._abrirConversaOnline && window._abrirConversaOnline(this.dataset.email)" title="Mandar mensagem" style="font-size:.72rem;flex-shrink:0;opacity:.55;cursor:pointer;">💬</span>` : ''}
      ${secundario ? `<span style="font-size:.62rem;color:var(--cinza-500,#8b897f);margin-left:auto;flex-shrink:0;">${secundario}</span>` : ''}
    </div>`;
  };
  const listaOu = lista => lista.length ? lista.map(linha).join('')
    : `<div style="font-size:.72rem;color:var(--cinza-500,#8b897f);padding:5px 6px 5px 24px;">Ninguém online no momento.</div>`;

  let _grupoSeq = 0;
  const linhaGrupo = (nivel, label, count, conteudoHtml) => {
    label = escHtml(label);
    const id = 'online-grp-' + (_grupoSeq++);
    return `
    <div>
      <div class="online-grupo-row" data-nivel="${nivel}" data-alvo="${id}" style="display:flex;align-items:center;gap:6px;padding:6px;border-radius:6px;cursor:pointer;">
        <span data-seta="${id}" style="display:inline-block;font-size:.6rem;color:var(--cinza-500,#8b897f);transition:transform .15s;flex-shrink:0;">▸</span>
        <span title="${label}" style="font-size:.72rem;font-weight:600;color:var(--cinza-800,#38372f);flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${label}</span>
        <span style="font-size:.64rem;font-weight:700;color:var(--cinza-500,#8b897f);margin-left:auto;flex-shrink:0;">${n2(count)}</span>
      </div>
      <div id="${id}" class="online-grupo-conteudo" style="display:none;">${conteudoHtml}</div>
    </div>`;
  };

  // Conteúdo de uma regional: pessoas ligadas direto à SR + uma linha por unidade
  const conteudoRegional = sr => {
    const direto = itens.filter(p => p.srCod === sr && !p.unidadeEmail);
    const unidades = (window.UNIDADES || []).filter(u => u.sr === sr);
    return listaOu(direto) + unidades.map(u => {
      const pessoas = itens.filter(p => p.unidadeEmail === u.email);
      return linhaGrupo(2, u.nome, pessoas.length, listaOu(pessoas));
    }).join('');
  };

  // Todo mundo vê a mesma árvore completa (regional → unidade → pessoa)
  const srCods = Object.keys(window.SR_INFO || {}).sort();
  let corpo = srCods.map(sr => {
    const count = itens.filter(p => p.srCod === sr).length;
    return linhaGrupo(1, `${sr} — ${nomeRegional(sr)}`.toUpperCase(), count, conteudoRegional(sr));
  }).join('');
  const dpp = itens.filter(p => p.perfil === 'crv');
  corpo += `<div style="border-top:1px solid rgba(0,0,0,.08);margin:6px 2px;"></div>`;
  corpo += linhaGrupo(1, 'SEJURI/DPP', dpp.length, listaOu(dpp));

  const painel = document.createElement('div');
  painel.id = 'online-panel';
  painel.className = 'topbar-online-panel';
  painel.innerHTML = `
    <div style="font-size:.6rem;color:var(--cinza-500,#8b897f);text-transform:uppercase;letter-spacing:.04em;font-weight:700;padding:2px 4px 6px;">Todas as regionais</div>
    <div style="max-height:360px;overflow-y:auto;">${corpo}</div>`;
  document.body.appendChild(painel);

  painel.addEventListener('click', ev => {
    const row = ev.target.closest('.online-grupo-row');
    if (!row) return;
    const alvo = document.getElementById(row.dataset.alvo);
    const seta = row.querySelector('[data-seta]');
    const vaiAbrir = alvo.style.display === 'none';
    const container = row.parentElement.parentElement;
    container.querySelectorAll(`.online-grupo-row[data-nivel="${row.dataset.nivel}"]`).forEach(r => {
      if (r !== row) {
        document.getElementById(r.dataset.alvo).style.display = 'none';
        r.querySelector('[data-seta]').style.transform = '';
        r.classList.remove('aberto');
      }
    });
    alvo.style.display = vaiAbrir ? 'block' : 'none';
    seta.style.transform = vaiAbrir ? 'rotate(90deg)' : '';
    row.classList.toggle('aberto', vaiAbrir);
  });

  const chip = document.getElementById('online-chip');
  if (chip) {
    const r = chip.getBoundingClientRect();
    painel.style.top = (r.bottom + 6) + 'px';
    painel.style.right = (window.innerWidth - r.right) + 'px';
  }
  const fechar = ev => {
    const caminho = ev.composedPath ? ev.composedPath() : [ev.target];
    if (!caminho.includes(painel) && !caminho.includes(document.getElementById('online-chip'))) {
      painel.remove();
      document.removeEventListener('click', fechar);
    }
  };
  setTimeout(() => document.addEventListener('click', fechar), 0);
};

function _mostrarTopbarUsuario(user, labelOverride) {
  const area = document.getElementById('topbar-user-area');
  if (!area) return;
  const perfil  = _resolverPerfil(user.email || '');
  const label   = labelOverride || perfil?.label || 'Servidor';
  const cor     = perfil?.cor   || '#64748b';
  const nome    = _nomeExibicao(user.email);
  const iniciais = _iniciaisPerfil(user.email || '');
  const btnSenha = document.getElementById('sidebar-btn-senha');
  if (btnSenha) btnSenha.style.display = '';
  const btnMsg = document.getElementById('sidebar-btn-mensagens');
  if (btnMsg) btnMsg.style.display = '';
  const atalhosP = document.getElementById('sidebar-painel-atalhos');
  if (atalhosP) atalhosP.style.display = '';
  const atalhoUs = document.getElementById('sidebar-atalho-usuarios');
  if (atalhoUs) atalhoUs.style.display = ['crv', 'super', 'dir', 'cpen'].includes(perfil?.tipo) ? '' : 'none';
  /* Submenus conforme perfil */
  _mostrarSubMenuCRV(perfil?.tipo === 'crv');
  /* Qualquer usuário autenticado (inclusive servidor aprovado) vê Manual/Ferramentas */
  _mostrarSubMenuPainel(true);

  area.innerHTML = `
    <div class="topbar-user-info">
      <span id="online-chip" class="topbar-online-chip" title="Usuários Online" onclick="window._toggleOnlinePanel()">
        <span class="topbar-online-dot"></span>
        <span id="online-count-num">—</span>
      </span>
      <span id="msg-chip" class="topbar-online-chip" title="Menu de Mensagens e Conversas" onclick="window._toggleMensagensPanel && window._toggleMensagensPanel()">
        <span style="font-size:.8rem;">✉️</span>
        <span id="msg-count-num" style="display:none;"></span>
      </span>
      <div id="topbar-painel-seletor-wrap"></div>
      <div class="topbar-user-avatar" style="background:${cor};">${iniciais}</div>
      <span class="topbar-user-nome">${nome}</span>
      <span class="topbar-user-badge">${label}</span>
      <button onclick="fazerLogout()" style="margin-left:6px;padding:4px 12px;background:rgba(220,38,38,.12);border:1px solid rgba(220,38,38,.3);color:#dc2626;border-radius:6px;font-size:.75rem;font-weight:600;cursor:pointer;font-family:inherit;">Sair</button>
    </div>`;
  _iniciarPresenca(user);
  if (perfil?.tipo === 'crv' || perfil?.tipo === 'super') _montarSeletorPainelTopbar(perfil, user);
}


/* E-mails @pp.sc.gov.br são de funções/órgãos: não podem ser usados em cadastro pessoal */
const RE_EMAIL_INSTITUCIONAL = /@pp\.sc\.gov\.br$/i;

/* ── Modal Meu Cadastro (dados + e-mail + senha) ── */
window._abrirModalSenha = async function() {
  ['senha-atual','senha-nova','senha-confirmar','meucad-email-novo','meucad-email-senha'].forEach(id => {
    const el = document.getElementById(id); if (el) el.value = '';
  });
  ['senha-erro','meucad-email-erro'].forEach(id => { const el = document.getElementById(id); if (el) { el.textContent = ''; el.style.display = 'none'; } });
  const ok = document.getElementById('meucad-email-ok'); if (ok) ok.style.display = 'none';
  const btn = document.getElementById('btn-alterar-senha');
  if (btn) { btn.disabled = false; btn.textContent = 'Salvar nova senha'; }
  const btnE = document.getElementById('btn-alterar-email');
  if (btnE) { btnE.disabled = false; btnE.textContent = 'Enviar link de confirmação'; }
  const modal = document.getElementById('modal-senha');
  if (modal) modal.style.display = 'flex';

  // Dados da conta
  const dados = document.getElementById('meucad-dados');
  const blocoEmail = document.getElementById('meucad-email-bloco');
  const bloqueado = document.getElementById('meucad-email-bloqueado');
  if (!usuarioAtual || !dados) return;
  const perfil = _resolverPerfil(usuarioAtual.email);
  const linha = (rot, val) => `<div><span style="color:var(--txt-3);">${rot}:</span> <strong style="color:var(--txt-1);">${escHtml(val || '—')}</strong></div>`;
  if (perfil) {
    // Conta da função (Diretor, CPEN, Superintendente) ou da equipe CRV: e-mail fixo
    dados.innerHTML = linha('E-mail', usuarioAtual.email) + linha('Perfil', perfil.label);
    blocoEmail.style.display = 'none';
    bloqueado.style.display = 'block';
    bloqueado.textContent = perfil.tipo === 'crv'
      ? 'O e-mail da equipe CRV está ligado à lista de acesso da CRV. Para trocá-lo, fale com o administrador do portal.'
      : 'Este é o e-mail da função: ele não muda. Quando muda o titular, troque apenas a senha.';
  } else {
    dados.innerHTML = linha('E-mail', usuarioAtual.email) + '<div style="color:var(--txt-3);">Carregando…</div>';
    blocoEmail.style.display = 'block';
    bloqueado.style.display = 'none';
    try {
      const s = await getDoc(doc(db, 'usuarios_cadastrados', usuarioAtual.uid));
      const c = s.exists() ? s.data() : {};
      dados.innerHTML = linha('Nome', c.nome) + linha('E-mail', usuarioAtual.email)
        + linha('Unidade', c.nomeUnidade) + linha('Perfil', 'Servidor(a)');
    } catch (_) {
      dados.innerHTML = linha('E-mail', usuarioAtual.email) + linha('Perfil', 'Servidor(a)');
    }
  }
};

/* ── Alterar e-mail (só servidor): o Firebase envia um link ao NOVO e-mail ── */
window.confirmarAlteracaoEmail = async function() {
  const novo  = (document.getElementById('meucad-email-novo')?.value || '').trim().toLowerCase();
  const senha = document.getElementById('meucad-email-senha')?.value || '';
  const err = document.getElementById('meucad-email-erro');
  const ok  = document.getElementById('meucad-email-ok');
  const btn = document.getElementById('btn-alterar-email');
  const _erro = msg => { if (err) { err.textContent = msg; err.style.display = 'block'; } };
  if (err) { err.textContent = ''; err.style.display = 'none'; }
  if (ok) ok.style.display = 'none';

  if (!usuarioAtual) return _erro('Sessão expirada. Faça login novamente.');
  if (_resolverPerfil(usuarioAtual.email)) return _erro('O e-mail desta conta não pode ser alterado.');
  if (!novo || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(novo)) return _erro('Informe um e-mail válido.');
  if (RE_EMAIL_INSTITUCIONAL.test(novo)) return _erro('Use um e-mail pessoal. E-mails @pp.sc.gov.br não podem ser usados no cadastro.');
  if (novo === (usuarioAtual.email || '').toLowerCase()) return _erro('Este já é o seu e-mail.');
  if (!senha) return _erro('Informe sua senha atual.');

  if (btn) { btn.disabled = true; btn.textContent = 'Enviando…'; }
  try {
    await reauthenticateWithCredential(usuarioAtual, EmailAuthProvider.credential(usuarioAtual.email, senha));
    await verifyBeforeUpdateEmail(usuarioAtual, novo);
    if (ok) {
      ok.innerHTML = `Enviamos um link para <strong>${escHtml(novo)}</strong>. Abra esse e-mail e clique no link para concluir a troca. Depois, entre no portal com o novo e-mail.`;
      ok.style.display = 'block';
    }
    document.getElementById('meucad-email-senha').value = '';
    if (btn) { btn.disabled = false; btn.textContent = 'Enviar link de confirmação'; }
  } catch (e) {
    const msgs = {
      'auth/wrong-password':       'Senha atual incorreta.',
      'auth/invalid-credential':   'Senha atual incorreta.',
      'auth/email-already-in-use': 'Este e-mail já está em uso por outra conta.',
      'auth/invalid-email':        'E-mail inválido.',
      'auth/too-many-requests':    'Muitas tentativas. Aguarde alguns minutos.',
      'auth/requires-recent-login':'Por segurança, saia e entre de novo antes de trocar o e-mail.',
    };
    _erro(msgs[e.code] || 'Erro: ' + e.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Enviar link de confirmação'; }
  }
};

/* Depois que o servidor confirma a troca de e-mail, o cadastro passa a mostrar o novo endereço */
async function _sincronizarEmailCadastro(user) {
  if (!user || _resolverPerfil(user.email)) return;
  try {
    const ref = doc(db, 'usuarios_cadastrados', user.uid);
    const s = await getDoc(ref);
    if (s.exists() && (s.data().email || '').toLowerCase() !== (user.email || '').toLowerCase()) {
      await setDoc(ref, { email: (user.email || '').toLowerCase(), atualizadoEm: serverTimestamp() }, { merge: true });
    }
  } catch (_) { /* sem permissão ou offline: tenta de novo no próximo login */ }
}

window._fecharModalSenha = function() {
  const modal = document.getElementById('modal-senha');
  if (modal) modal.style.display = 'none';
};

window.confirmarAlteracaoSenha = async function() {
  const atual     = (document.getElementById('senha-atual')?.value    || '').trim();
  const nova      = (document.getElementById('senha-nova')?.value     || '').trim();
  const confirmar = (document.getElementById('senha-confirmar')?.value || '').trim();
  const err = document.getElementById('senha-erro');
  const btn = document.getElementById('btn-alterar-senha');
  const _erro = msg => { if (err) { err.textContent = msg; err.style.display = 'block'; } };

  if (!atual)          return _erro('Informe a senha atual.');
  if (nova.length < 8) return _erro('A nova senha deve ter pelo menos 8 caracteres.');
  if (nova !== confirmar) return _erro('As senhas não coincidem.');
  if (!usuarioAtual)   return _erro('Sessão expirada. Faça login novamente.');

  if (btn) { btn.disabled = true; btn.textContent = 'Salvando…'; }
  try {
    const cred = EmailAuthProvider.credential(usuarioAtual.email, atual);
    await reauthenticateWithCredential(usuarioAtual, cred);
    await updatePassword(usuarioAtual, nova);
    _fecharModalSenha();
    showToast('✅ Senha alterada com sucesso!');
  } catch(e) {
    const msgs = {
      'auth/wrong-password':      'Senha atual incorreta.',
      'auth/invalid-credential':  'Senha atual incorreta.',
      'auth/too-many-requests':   'Muitas tentativas. Aguarde alguns minutos.',
      'auth/weak-password':       'Nova senha muito fraca. Use pelo menos 8 caracteres.',
    };
    _erro(msgs[e.code] || 'Erro: ' + e.message);
    if (btn) { btn.disabled = false; btn.textContent = 'Salvar nova senha'; }
  }
};

window._abrirModalLogin = function () {
  _abrirModal('modal-login');
  setTimeout(() => document.getElementById('login-email')?.focus(), 80);
};

// ══════════════════════════════════════════════
// AUTH STATE — abre modal se sem sessão
onAuthStateChanged(auth, async (user) => {
  // Equipe CRV vem do banco (página Equipe CRV) — atualiza EMAILS_CRV antes de tudo
  if (user) await garantirEquipe(EMAILS_CRV);
  usuarioAtual = user || null;
  window._usuarioAtual = usuarioAtual;

  if (user) {
    _mostrarTopbarUsuario(user);
    _sincronizarEmailCadastro(user);
    const info = document.getElementById('restrito-usuario-info');
    if (info) info.textContent = 'Conectado como: ' + (user.email || '');
    _sincronizarUnidadesFirestore();
  } else {
    _pararPresenca();
    _mostrarTopbarVisitante();
    /* Popup automático de login desativado temporariamente — reativar quando o Painel entrar no ar */
  }
});

/* Também tenta sincronizar para visitantes, caso as regras do Firestore permitam leitura pública */
_sincronizarUnidadesFirestore();

// ══════════════════════════════════════════════
// ÁREA RESTRITA
// ══════════════════════════════════════════════
window.abrirAreaRestrita = function () {
  if (usuarioAtual) {
    const p = _resolverPerfil(usuarioAtual.email);
    if (p?.tipo === 'crv') {
      _mostrarConteudoRestrito(usuarioAtual);
    } else {
      // Perfis não-CRV estão autenticados mas não acessam ferramentas internas
      window.showToast && showToast('⛔ ACESSO NÃO PERMITIDO.');
    }
  } else {
    _abrirModal('modal-login');
    setTimeout(() => document.getElementById('login-email')?.focus(), 80);
  }
};

// ══════════════════════════════════════════════
// MODAL LOGIN — controle de telas
// ══════════════════════════════════════════════
function _mostrarTela(id) {
  ['tela-login','tela-trocar-senha','tela-cadastro','tela-aguardando','tela-recusado']
    .forEach(t => {
      const el = document.getElementById(t);
      if (el) el.style.display = (t === id) ? 'block' : 'none';
    });
}

window.fecharModalLogin = function () {
  _fecharModal('modal-login');
  _mostrarTela('tela-login');
  document.getElementById('login-erro').style.display  = 'none';
  document.getElementById('login-email').value         = '';
  document.getElementById('login-senha').value         = '';
};

// ══════════════════════════════════════════════
// LOGIN
// ══════════════════════════════════════════════
window.fazerLogin = async function () {
  const email  = document.getElementById('login-email').value.trim().toLowerCase();
  const senha  = document.getElementById('login-senha').value;
  const erroEl = document.getElementById('login-erro');
  const btn    = document.getElementById('btn-entrar');
  erroEl.style.display = 'none';

  if (!email || !senha) {
    erroEl.textContent = 'Preencha o e-mail e a senha.';
    erroEl.style.display = 'block'; return;
  }

  btn.textContent = 'Entrando…'; btn.disabled = true;

  try {
    const perfil = _resolverPerfil(email);

    if (perfil) {
      // ── E-mail institucional ou CRV ──
      const cred = await signInWithEmailAndPassword(auth, email, senha);
      usuarioAtual = cred.user;

      if (perfil.tipo === 'crv') {
        let primeiroAcesso = false;
        try {
          const snap = await getDoc(doc(db, 'usuarios', cred.user.uid));
          if (!snap.exists() || snap.data().senhaConfigurada !== true) primeiroAcesso = true;
        } catch (_) { /* sem acesso ao doc — segue como acesso normal */ }
        if (primeiroAcesso) {
          _senhaPrimeiroAcesso = senha;
          _mostrarTela('tela-trocar-senha'); return;
        }
        _fecharModal('modal-login');
        _mostrarTopbarUsuario(cred.user);
        await _entrarNaAreaRestrita(cred.user);
      } else {
        // SR, DIR, CPEN — autenticados mas sem acesso às ferramentas internas CRV
        /* Grava unidade de origem no localStorage para o Gerador de Ofícios V2 */
        if (perfil.tipo === 'dir' || perfil.tipo === 'cpen') {
          const emailBase = emailCanonico(email)
            .replace(/dir@pp\.sc\.gov\.br$/, '@pp.sc.gov.br')
            .replace(/cpen@pp\.sc\.gov\.br$/, '@pp.sc.gov.br');
          localStorage.setItem('crv_ori_email', emailBase);
        }
        _fecharModal('modal-login');
        _mostrarTopbarUsuario(cred.user);
        window.showToast && showToast('Login realizado. Acesse o Painel da Unidade.');
      }

    } else {
      // ── E-mail particular — verifica cadastro no Firestore ──
      const cred = await signInWithEmailAndPassword(auth, email, senha);
      const snap = await getDoc(doc(db, 'usuarios_cadastrados', cred.user.uid));

      if (!snap.exists()) {
        await signOut(auth);
        erroEl.textContent = 'Cadastro não encontrado. Por favor, cadastre-se.';
        erroEl.style.display = 'block'; return;
      }

      const dados = snap.data();

      if (dados.status === 'pendente') {
        await signOut(auth);
        _mostrarTela('tela-aguardando');
        return;
      }

      if (dados.status === 'recusado') {
        await signOut(auth);
        const motivoEl = document.getElementById('recusado-motivo');
        if (motivoEl) motivoEl.textContent = dados.motivoRecusa ? 'Motivo: ' + dados.motivoRecusa : '';
        _mostrarTela('tela-recusado');
        return;
      }

      if (dados.status === 'revogado') {
        await signOut(auth);
        erroEl.textContent = 'Seu acesso está suspenso. Entre em contato com o Diretor(a) ou CPEN da sua unidade.';
        erroEl.style.display = 'block';
        return;
      }

      if (dados.status === 'aprovado') {
        usuarioAtual = cred.user;
        localStorage.setItem('crv_ori_email', dados.emailUnidade || '');
        _fecharModal('modal-login');
        _mostrarTopbarUsuario(cred.user, 'Servidor');
        window.showToast && showToast('Login realizado. Acesse o Painel da Unidade.');
        return;
      }

      await signOut(auth);
      erroEl.textContent = 'Status de acesso desconhecido. Contate o administrador.';
      erroEl.style.display = 'block';
    }

  } catch (e) {
    let msg = 'Erro ao autenticar. Tente novamente.';
    if (['auth/invalid-credential','auth/wrong-password','auth/user-not-found'].includes(e.code))
      msg = 'E-mail ou senha incorretos.';
    else if (e.code === 'auth/too-many-requests')
      msg = 'Muitas tentativas. Aguarde alguns minutos.';
    else if (e.code === 'auth/network-request-failed')
      msg = 'Sem conexão. Verifique sua internet.';
    erroEl.textContent = msg; erroEl.style.display = 'block';
  } finally {
    btn.textContent = 'Entrar'; btn.disabled = false;
  }
};

// ══════════════════════════════════════════════
// ESQUECI MINHA SENHA — também usado pelos novos logins (ex.: sr01sr@)
// para definir a primeira senha. A mensagem é sempre a mesma, exista
// ou não a conta, para não revelar quais e-mails estão cadastrados.
// ══════════════════════════════════════════════
window.esqueciSenha = async function () {
  const email  = document.getElementById('login-email').value.trim().toLowerCase();
  const erroEl = document.getElementById('login-erro');
  const btn    = document.getElementById('btn-esqueci-senha');
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    erroEl.textContent = 'Digite seu e-mail no campo acima e clique novamente em "Esqueci minha senha".';
    erroEl.style.display = 'block';
    document.getElementById('login-email')?.focus();
    return;
  }
  if (btn) btn.disabled = true;
  try {
    await sendPasswordResetEmail(auth, email);
  } catch (e) {
    if (e.code === 'auth/too-many-requests') {
      erroEl.textContent = 'Muitas tentativas. Aguarde alguns minutos.';
      erroEl.style.display = 'block';
      if (btn) btn.disabled = false;
      return;
    }
    /* demais erros (inclusive usuário inexistente) caem na mensagem neutra abaixo */
  }
  erroEl.style.display = 'none';
  window.showToast && showToast('Se o e-mail estiver cadastrado, você receberá um link para definir a senha.');
  if (btn) btn.disabled = false;
};

// ══════════════════════════════════════════════
// CADASTRO DE SERVIDOR
// ══════════════════════════════════════════════
window.abrirCadastro = function () {
  _mostrarTela('tela-cadastro');
  document.getElementById('cad-erro').style.display = 'none';
  _construirSelectUnidades();
  setTimeout(() => document.getElementById('cad-nome')?.focus(), 80);
};

window.voltarParaLogin = function () {
  _mostrarTela('tela-login');
  document.getElementById('login-erro').style.display = 'none';
};

function _construirSelectUnidades() {
  const sel = document.getElementById('cad-unidade');
  if (!sel) return;
  const unidades = window.UNIDADES || [];
  if (!unidades.length) {
    setTimeout(_construirSelectUnidades, 800);
    return;
  }
  sel.innerHTML = '<option value="">Selecione a unidade...</option>';
  const srs = [...new Set(unidades.map(u => u.sr))].sort();
  srs.forEach(srCod => {
    const info = window.SR_INFO?.[srCod] || {};
    const grp  = document.createElement('optgroup');
    grp.label  = srCod + ' — ' + (info.nome || srCod);
    unidades.filter(u => u.sr === srCod).forEach(u => {
      const o = document.createElement('option');
      o.value = u.email;
      o.textContent = u.nome;
      grp.appendChild(o);
    });
    sel.appendChild(grp);
  });
}

window._mascaraCPF = function (input) {
  let v = input.value.replace(/\D/g, '');
  v = v.replace(/(\d{3})(\d)/, '$1.$2');
  v = v.replace(/(\d{3})(\d)/, '$1.$2');
  v = v.replace(/(\d{3})(\d{1,2})$/, '$1-$2');
  input.value = v;
};

function _validarCPF(cpf) {
  const c = cpf.replace(/\D/g, '');
  if (c.length !== 11 || /^(\d)\1{10}$/.test(c)) return false;
  let soma = 0, r;
  for (let i = 0; i < 9; i++) soma += parseInt(c[i]) * (10 - i);
  r = (soma * 10) % 11; if (r === 10 || r === 11) r = 0;
  if (r !== parseInt(c[9])) return false;
  soma = 0;
  for (let i = 0; i < 10; i++) soma += parseInt(c[i]) * (11 - i);
  r = (soma * 10) % 11; if (r === 10 || r === 11) r = 0;
  return r === parseInt(c[10]);
}

window.fazerCadastro = async function () {
  const nome         = document.getElementById('cad-nome').value.trim();
  const email        = document.getElementById('cad-email').value.trim().toLowerCase();
  const cpf          = document.getElementById('cad-cpf').value;
  const dataNasc     = document.getElementById('cad-data-nasc').value;
  const emailUnidade = document.getElementById('cad-unidade').value;
  const senha        = document.getElementById('cad-senha').value;
  const confirmar    = document.getElementById('cad-confirmar').value;
  const erroEl       = document.getElementById('cad-erro');
  const btn          = document.getElementById('btn-cadastrar');

  erroEl.style.display = 'none';

  if (!nome || nome.length < 3) {
    erroEl.textContent = 'Informe o nome completo.'; erroEl.style.display = 'block'; return;
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    erroEl.textContent = 'Informe um e-mail válido.'; erroEl.style.display = 'block'; return;
  }
  if (_resolverPerfil(email)) {
    erroEl.textContent = 'Este é um e-mail institucional. Use o login normal acima.';
    erroEl.style.display = 'block'; return;
  }
  if (RE_EMAIL_INSTITUCIONAL.test(email)) {
    erroEl.textContent = 'Use o seu e-mail pessoal (Gmail, Hotmail…). E-mails @pp.sc.gov.br não podem ser usados no cadastro de servidor.';
    erroEl.style.display = 'block'; return;
  }
  if (!_validarCPF(cpf)) {
    erroEl.textContent = 'CPF inválido.'; erroEl.style.display = 'block'; return;
  }
  if (!dataNasc) {
    erroEl.textContent = 'Informe a data de nascimento.'; erroEl.style.display = 'block'; return;
  }
  if (!emailUnidade) {
    erroEl.textContent = 'Selecione a unidade prisional.'; erroEl.style.display = 'block'; return;
  }
  if (senha.length < 8) {
    erroEl.textContent = 'A senha deve ter pelo menos 8 caracteres.'; erroEl.style.display = 'block'; return;
  }
  if (senha !== confirmar) {
    erroEl.textContent = 'As senhas não coincidem.'; erroEl.style.display = 'block'; return;
  }

  const unidade = window.UNIDADES?.find(u => u.email === emailUnidade);
  if (!unidade) {
    erroEl.textContent = 'Unidade não encontrada. Recarregue a página.'; erroEl.style.display = 'block'; return;
  }

  btn.textContent = 'Enviando…'; btn.disabled = true;

  try {
    let cred;
    try {
      cred = await createUserWithEmailAndPassword(auth, email, senha);
    } catch (authErr) {
      if (authErr.code === 'auth/email-already-in-use') {
        // E-mail já existe — pode ser re-cadastro após revogação ou recusa
        // Tenta login com a nova senha para verificar o status atual
        try {
          const relogin = await signInWithEmailAndPassword(auth, email, senha);
          const snap = await getDoc(doc(db, 'usuarios_cadastrados', relogin.user.uid));
          if (snap.exists() && ['recusado','revogado'].includes(snap.data().status)) {
            // Permite re-cadastro atualizando o registro existente para pendente
            await setDoc(doc(db, 'usuarios_cadastrados', relogin.user.uid), {
              nome, cpf: cpf.replace(/\D/g,''), dataNascimento: dataNasc,
              emailUnidade, nomeUnidade: unidade.nome, srUnidade: unidade.sr,
              status: 'pendente', aprovadoPor: null, aprovadoEm: null, motivoRecusa: null,
              atualizadoEm: serverTimestamp(),
            }, { merge: true });
            await signOut(auth);
            _mostrarTela('tela-aguardando');
            return;
          }
          await signOut(auth);
        } catch (_) {}
        erroEl.textContent = 'Este e-mail já possui cadastro. Faça login normalmente.';
        erroEl.style.display = 'block';
        btn.textContent = 'Solicitar acesso'; btn.disabled = false;
        return;
      }
      throw authErr;
    }

    await setDoc(doc(db, 'usuarios_cadastrados', cred.user.uid), {
      uid:           cred.user.uid,
      email,
      nome,
      cpf:           cpf.replace(/\D/g, ''),
      dataNascimento: dataNasc,
      emailUnidade,
      nomeUnidade:   unidade.nome,
      srUnidade:     unidade.sr,
      status:        'pendente',
      perfil:        'servidor',
      criadoEm:      serverTimestamp(),
      aprovadoPor:   null,
      aprovadoEm:    null,
      motivoRecusa:  null,
    });

    // Notificação de novo cadastro pendente é enviada pelo notificacoes-bot
    // (verifica o Firestore a cada minuto e dispara via OneSignal).

    // Desloga imediatamente — acesso liberado apenas após aprovação do CPEN
    await signOut(auth);

    _mostrarTela('tela-aguardando');

  } catch (e) {
    let msg = 'Erro ao cadastrar. Tente novamente.';
    if (e.code === 'auth/email-already-in-use') msg = 'Este e-mail já possui cadastro. Tente fazer login.';
    else if (e.code === 'auth/invalid-email')   msg = 'E-mail inválido.';
    else if (e.code === 'auth/weak-password')   msg = 'Senha muito fraca. Use pelo menos 8 caracteres.';
    erroEl.textContent = msg; erroEl.style.display = 'block';
  } finally {
    btn.textContent = 'Solicitar acesso'; btn.disabled = false;
  }
};

// ══════════════════════════════════════════════
// TROCAR SENHA (primeiro acesso CRV)
// ══════════════════════════════════════════════
window.trocarSenha = async function () {
  const nova   = document.getElementById('nova-senha').value;
  const conf   = document.getElementById('confirmar-senha').value;
  const erroEl = document.getElementById('trocar-erro');
  erroEl.style.display = 'none';
  if (nova.length < 8)            { erroEl.textContent = 'Mínimo 8 caracteres.'; erroEl.style.display = 'block'; return; }
  if (nova !== conf)              { erroEl.textContent = 'As senhas não coincidem.'; erroEl.style.display = 'block'; return; }
  if (_senhaPrimeiroAcesso && nova === _senhaPrimeiroAcesso) { erroEl.textContent = 'Escolha uma senha diferente da temporária.'; erroEl.style.display = 'block'; return; }
  try {
    await updatePassword(usuarioAtual, nova);
    _senhaPrimeiroAcesso = null;
    try { await setDoc(doc(db, 'usuarios', usuarioAtual.uid), { senhaConfigurada: true, email: usuarioAtual.email }, { merge: true }); } catch (_) {}
    _mostrarTopbarUsuario(usuarioAtual);
    _mostrarTela('tela-login');
    _fecharModal('modal-login');
    await _entrarNaAreaRestrita(usuarioAtual);
    window.showToast && showToast('Senha criada com sucesso! Bem-vindo(a)!');
  } catch (_) {
    erroEl.textContent = 'Erro ao salvar senha. Tente novamente.'; erroEl.style.display = 'block';
  }
};

// ══════════════════════════════════════════════
// LOGOUT
// ══════════════════════════════════════════════
window.fazerLogout = async function () {
  const user = auth.currentUser;
  await signOut(auth);
  localStorage.removeItem('crv_ori_email');
  usuarioAtual = null; window._usuarioAtual = null;
  _pararPresenca(user);
  _mostrarTopbarVisitante();
  window.navegarPara && navegarPara('inicio');
};

window.toggleSenhaVis = function (id) {
  const el = document.getElementById(id);
  if (el) el.type = el.type === 'password' ? 'text' : 'password';
};

window.fecharNovidades = function () {
  const m = document.getElementById('modal-novidades');
  if (m) m.classList.remove('aberto');
};

// ══════════════════════════════════════════════
// GERADOR DE OFÍCIOS — iframe em tela cheia
// (demais ferramentas abrem no centro da página via _abrirFerramenta)
// ══════════════════════════════════════════════
window.abrirGeradorOficios = function () {
  const f = document.getElementById('gerador-iframe');
  if (f && !f.src.includes('gerador-oficios')) f.src = 'gerador-oficios-v2/index.html';
  document.getElementById('modal-gerador')?.classList.add('aberto');
};
window.fecharGeradorOficios = function () { document.getElementById('modal-gerador')?.classList.remove('aberto'); };

// ══════════════════════════════════════════════
// EDITOR DE UNIDADES (usuários com acesso total — área restrita)
// ══════════════════════════════════════════════
window.abrirEditorUnidades = async function () {
  if (!usuarioAtual || !EMAILS_CRV.includes(usuarioAtual.email)) {
    showToast('Acesso restrito aos usuários com acesso total (área restrita).'); return;
  }
  _abrirModal('modal-editor-unidades');
  const lista = document.getElementById('editor-unidades-lista');
  const busca = document.getElementById('editor-unidades-busca');
  if (busca) busca.value = '';
  if (!lista) return;
  lista.innerHTML = '<p style="color:var(--txt-3);font-size:.85rem;padding:12px;">Carregando…</p>';

  try {
    const snap = await getDoc(doc(db, 'unidades_config', 'principal'));
    if (snap.exists()) {
      window.UNIDADES = snap.data().unidades;
      window.SR_INFO  = snap.data().sr;
    }
  } catch (_) { /* sem acesso ao Firestore agora — segue com os dados já carregados */ }

  const unidades = window.UNIDADES || [];
  if (!unidades.length) {
    lista.innerHTML = '<p style="color:#b91c1c;padding:12px;">Nenhuma unidade carregada. Recarregue a página.</p>'; return;
  }
  const srLabels = {
    SR01:'SR01 — Grande Florianópolis', SR02:'SR02 — Sul',
    SR03:'SR03 — Norte Catarinense',    SR04:'SR04 — Vale do Itajaí',
    SR05:'SR05 — Serrana',              SR06:'SR06 — Oeste',
    SR07:'SR07 — Médio Vale do Itajaí', SR08:'SR08 — Planalto Norte',
  };

  /* Agrupa por SR mantendo o índice global para salvarEdicaoUnidades */
  const grupos = {};
  unidades.forEach((u, idx) => {
    if (!grupos[u.sr]) grupos[u.sr] = [];
    grupos[u.sr].push({ u, idx });
  });

  const inputStyle = 'width:100%;padding:5px 8px;border:1.5px solid #d1d5db;border-radius:6px;font-size:.82rem;font-family:inherit;box-sizing:border-box;';
  const labelStyle = 'font-size:.7rem;font-weight:600;color:#6b7280;display:block;margin-bottom:2px;';

  lista.innerHTML = Object.keys(srLabels).filter(sr => grupos[sr]).map(sr => {
    const items  = grupos[sr];
    const srInfo = window.SR_INFO?.[sr] || {};
    return `
    <details class="ed-grupo" data-sr-grupo="${sr}" style="margin-bottom:10px;border:1px solid #cbd5e1;border-radius:8px;overflow:hidden;">
      <summary style="cursor:pointer;padding:10px 14px;background:#e2e8f0;font-weight:700;font-size:.83rem;color:#1a2a4a;list-style:none;display:flex;justify-content:space-between;align-items:center;">
        <span>🏛️ ${srLabels[sr]}</span>
        <span style="font-size:.72rem;font-weight:400;color:#64748b;">${items.length} unidade(s)</span>
      </summary>
      <div style="padding:10px 12px;display:flex;flex-direction:column;gap:8px;background:#f8fafc;">

        <!-- Campos da Superintendência -->
        <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;padding:10px 12px;">
          <div style="font-weight:700;color:#1e40af;font-size:.78rem;margin-bottom:8px;text-transform:uppercase;letter-spacing:.04em;">Superintendência Regional</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
            <div style="grid-column:1/-1;"><label style="${labelStyle}">Superintendente</label>
              <input data-sr="${sr}" data-campo-sr="superintendente" value="${escHtml(srInfo.superintendente)}" style="${inputStyle}" /></div>
            <div><label style="${labelStyle}">Telefone SR</label>
              <input data-sr="${sr}" data-campo-sr="tel" value="${escHtml(srInfo.tel)}" style="${inputStyle}" /></div>
            <div><label style="${labelStyle}">E-mail SR</label>
              <input data-sr="${sr}" data-campo-sr="email" value="${escHtml(srInfo.email)}" style="${inputStyle}" /></div>
          </div>
        </div>

        <!-- Unidades (cada uma colapsável) -->
        ${items.map(({ u, idx }) => `
        <details class="ed-unidade" data-idx="${idx}" data-busca="${escHtml((u.nome+' '+u.cidade+' '+(u.diretor||'')).toLowerCase())}" style="border:1px solid #e5e7eb;border-radius:6px;overflow:hidden;">
          <summary style="cursor:pointer;padding:8px 12px;background:#f1f5f9;font-weight:600;font-size:.82rem;color:#1a2a4a;list-style:none;display:flex;justify-content:space-between;align-items:center;">
            <span>${escHtml(u.nome)}</span>
            <span style="font-size:.72rem;font-weight:400;color:#94a3b8;">${escHtml(u.cidade)}</span>
          </summary>
          <div style="padding:10px 12px;background:#fff;">
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
              <div><label style="${labelStyle}">Diretor(a)</label>
                <input data-idx="${idx}" data-campo="diretor" value="${escHtml(u.diretor)}" style="${inputStyle}" /></div>
              <div><label style="${labelStyle}">E-mail</label>
                <input data-idx="${idx}" data-campo="email" value="${escHtml(u.email)}" style="${inputStyle}" /></div>
              <div><label style="${labelStyle}">Telefone</label>
                <input data-idx="${idx}" data-campo="tel" value="${escHtml(u.tel)}" style="${inputStyle}" /></div>
              <div><label style="${labelStyle}">Cidade</label>
                <input data-idx="${idx}" data-campo="cidade" value="${escHtml(u.cidade)}" style="${inputStyle}" /></div>
              <div style="grid-column:1/-1;"><label style="${labelStyle}">Endereço</label>
                <input data-idx="${idx}" data-campo="end" value="${escHtml(u.end)}" style="${inputStyle}" /></div>
            </div>
          </div>
        </details>`).join('')}

      </div>
    </details>`;
  }).join('');
};

window.filtrarEditorUnidades = function () {
  const termo = (document.getElementById('editor-unidades-busca')?.value || '').trim().toLowerCase();
  document.querySelectorAll('#editor-unidades-lista .ed-grupo').forEach(grupo => {
    let algumVisivel = false;
    grupo.querySelectorAll('.ed-unidade').forEach(det => {
      const bate = !termo || det.dataset.busca.includes(termo);
      det.style.display = bate ? '' : 'none';
      det.open = !!termo && bate;
      if (bate) algumVisivel = true;
    });
    grupo.style.display = algumVisivel ? '' : 'none';
    grupo.open = !!termo && algumVisivel;
  });
};

window.salvarEdicaoUnidades = async function () {
  document.querySelectorAll('#editor-unidades-lista input[data-idx]').forEach(input => {
    const idx = parseInt(input.dataset.idx), campo = input.dataset.campo;
    if (window.UNIDADES?.[idx]) window.UNIDADES[idx][campo] = input.value;
  });
  document.querySelectorAll('#editor-unidades-lista input[data-sr]').forEach(input => {
    const sr = input.dataset.sr, campo = input.dataset.campoSr;
    if (window.SR_INFO?.[sr]) window.SR_INFO[sr][campo] = input.value;
  });
  try {
    await setDoc(doc(db, 'unidades_config', 'principal'), {
      sr: window.SR_INFO, unidades: window.UNIDADES,
      atualizadoPor: usuarioAtual?.email || '', atualizadoEm: serverTimestamp()
    });
    if (typeof renderizarUnidades === 'function') renderizarUnidades();
    showToast('✅ Unidades atualizadas! Já vale para todo mundo.');
    _fecharModal('modal-editor-unidades');
  } catch (e) {
    showToast('Erro ao salvar: ' + e.message);
  }
};

window.fecharEditorUnidades = function () { _fecharModal('modal-editor-unidades'); };

async function _sincronizarUnidadesFirestore() {
  try {
    const snap = await getDoc(doc(db, 'unidades_config', 'principal'));
    if (snap.exists()) {
      window.UNIDADES = snap.data().unidades;
      window.SR_INFO  = snap.data().sr;
      if (typeof window.renderizarUnidades === 'function') window.renderizarUnidades();
    }
  } catch (_) { /* Firestore indisponível — mantém os dados do JSON estático */ }
}

// ══════════════════════════════════════════════
// HELPERS INTERNOS
// ══════════════════════════════════════════════
async function _entrarNaAreaRestrita(user) {
  const agoraISO = new Date().toISOString();
  let ultimoAcesso = null;
  try {
    const ref  = doc(db, 'usuarios', user.uid);
    const snap = await getDoc(ref);
    if (snap.exists()) ultimoAcesso = snap.data().ultimoAcesso || null;
    await setDoc(ref, { ultimoAcesso: agoraISO, email: user.email }, { merge: true });
  } catch (_) {}
  if (ultimoAcesso) {
    try {
      const novSnap = await getDocs(collection(db, 'novidades'));
      const novas = [];
      novSnap.forEach(d => { const n = d.data(); if (n.data && n.data > ultimoAcesso) novas.push(n); });
      if (novas.length > 0) {
        novas.sort((a, b) => b.data.localeCompare(a.data));
        const el = document.getElementById('novidades-conteudo');
        if (el) el.innerHTML = novas.map(n =>
          `<div style="margin-bottom:.8rem;padding-bottom:.8rem;border-bottom:1px solid #e5e7eb;">
            <div style="font-weight:600;color:#1a2a4a;">${escHtml(n.titulo)}</div>
            <div style="color:#4b5563;font-size:.84rem;margin-top:.2rem;">${escHtml(n.descricao)}</div>
          </div>`).join('');
        document.getElementById('modal-novidades')?.classList.add('aberto');
      }
    } catch (_) {}
  }
  _mostrarConteudoRestrito(user);
}

function _mostrarConteudoRestrito(user) {
  const placeholder = document.getElementById('restrito-placeholder');
  if (placeholder && placeholder.children.length === 0) placeholder.innerHTML = _htmlConteudoRestrito();
  window.navegarPara && navegarPara('restrito');
  const info = document.getElementById('restrito-usuario-info');
  if (info) info.textContent = 'Conectado como: ' + (user.email || '');
}

function _abrirModal(id)  { document.getElementById(id)?.classList.add('aberto'); }
function _fecharModal(id) { document.getElementById(id)?.classList.remove('aberto'); }

function _htmlConteudoRestrito() {
  return `
  <div class="restrito-lista">
    <button class="restrito-row" onclick="_abrirGrupoRestrito('crv')" style="--cor:#3b82f6;">
      <span class="restrito-row-icon">📁</span>
      <div class="restrito-row-corpo">
        <div class="restrito-row-titulo">CRV <span class="restrito-row-badge" style="background:#3b82f6;">SETOR</span></div>
        <div class="restrito-row-sub">Ferramentas internas do setor</div>
      </div>
      <span class="restrito-row-arrow">›</span>
    </button>
    <button class="restrito-row" onclick="_abrirGrupoRestrito('jud')" style="--cor:#818cf8;">
      <span class="restrito-row-icon">⚖️</span>
      <div class="restrito-row-corpo">
        <div class="restrito-row-titulo">Sistemas — Judiciário <span class="restrito-row-badge" style="background:#818cf8;">JUDICIÁRIO</span></div>
        <div class="restrito-row-sub">SEEU · EPROC 1º · EPROC 2º</div>
      </div>
      <span class="restrito-row-arrow">›</span>
    </button>
    <button class="restrito-row" onclick="_abrirGrupoRestrito('estado')" style="--cor:#34d399;">
      <span class="restrito-row-icon">🏛️</span>
      <div class="restrito-row-corpo">
        <div class="restrito-row-titulo">Sistemas — Estado <span class="restrito-row-badge" style="background:#34d399;">ESTADO</span></div>
        <div class="restrito-row-sub">SIGRHPORTAL · iPEN · SGPe</div>
      </div>
      <span class="restrito-row-arrow">›</span>
    </button>
  </div>
  <div style="margin-top:8px;margin-bottom:20px;">
    <button onclick="fazerLogout()" style="height:38px;padding:0 18px;background:#fff;border:1.5px solid #dc2626;color:#dc2626;border-radius:8px;font-size:.82rem;font-weight:600;cursor:pointer;">Sair</button>
  </div>`;
}

/* ── Abre um grupo do Acesso Restrito na própria tela (sem modal), com botão de voltar ── */
function _btnVoltarRestrito() {
  return `<button onclick="_voltarRestrito()" style="display:flex;align-items:center;gap:5px;margin-bottom:16px;font-size:.82rem;background:none;border:none;color:var(--azul-500);cursor:pointer;font-family:inherit;padding:0;">← Voltar</button>`;
}

window._voltarRestrito = function () {
  const pl = document.getElementById('restrito-placeholder');
  if (pl) pl.innerHTML = _htmlConteudoRestrito();
};

window._abrirGrupoRestrito = function (grupo) {
  const pl = document.getElementById('restrito-placeholder');
  if (!pl) return;
  if (grupo === 'crv')    pl.innerHTML = _htmlGrupoCRV();
  if (grupo === 'jud')    pl.innerHTML = _htmlGrupoJud();
  if (grupo === 'estado') pl.innerHTML = _htmlGrupoEstado();
};

function _htmlGrupoCRV() {
  return _btnVoltarRestrito() + `
    <h2 style="font-size:1.1rem;font-weight:700;color:var(--txt-1);margin:0 0 4px;">📁 CRV — Ferramentas do Setor</h2>
    <p style="font-size:.85rem;color:var(--txt-3);margin:0 0 20px;">Central de Regulação de Vagas · DPP/SC</p>
    <div class="grupo-grid">
      <div class="grupo-item" onclick="_abrirFerramenta('calculadora-prisional.html','📊 Calculadora de Gestão de Vagas')">
        <div class="grupo-item-icon">📊</div>
        <div class="grupo-item-titulo">Calculadora de Gestão de Vagas</div>
        <div class="grupo-item-sub">Déficit, excedente e taxa de ocupação</div>
      </div>
      <div class="grupo-item" onclick="_abrirFerramenta('calculadora-lotacional.html','🧮 Calculadora de Projeção Lotacional')">
        <div class="grupo-item-icon">🧮</div>
        <div class="grupo-item-titulo">Calculadora de Projeção Lotacional</div>
        <div class="grupo-item-sub">Simular ocupação e quantos presos a unidade comporta</div>
      </div>
      <div class="grupo-item" onclick="_abrirFerramenta('gerador_despachos_crv.html','⚖️ Gerador de Despachos')">
        <div class="grupo-item-icon">⚖️</div>
        <div class="grupo-item-titulo">Gerador de Despachos</div>
        <div class="grupo-item-sub">Deferir, Indeferir e Devolver — CRV</div>
      </div>
      <div class="grupo-item" onclick="_abrirFerramenta('consolidacao-ipen.html','📑 Consolidação i-PEN')">
        <div class="grupo-item-icon">📑</div>
        <div class="grupo-item-titulo">Consolidação i-PEN</div>
        <div class="grupo-item-sub">Planilha de presos a partir dos relatórios 2.13 e 1.2</div>
      </div>
      <div class="grupo-item" onclick="window.open('https://regulation-flow-pro.lovable.app/board/1966025a-82e4-4cc4-bfd9-fd88671ba682','_blank')">
        <div class="grupo-item-icon">📋</div>
        <div class="grupo-item-titulo">Trello CRV ↗</div>
        <div class="grupo-item-sub">Gestão de tarefas da equipe</div>
      </div>
      <div class="grupo-item" onclick="_abrirFerramenta('escala-plantao.html','📅 Escala de Plantão (nova)')">
        <div class="grupo-item-icon">📅</div>
        <div class="grupo-item-titulo">Escala de Plantão (nova)</div>
        <div class="grupo-item-sub">Escala, trocas, extras e folgas da equipe</div>
      </div>
      <div class="grupo-item" onclick="window.open('https://sparkle-spark-spark.lovable.app','_blank')">
        <div class="grupo-item-icon">📅</div>
        <div class="grupo-item-titulo">Escala de Plantão (antiga) ↗</div>
        <div class="grupo-item-sub">Sistema anterior (Lovable)</div>
      </div>
      <div class="grupo-item" onclick="_abrirFerramenta('caixinha-controle.html','☕ Caixinha do Setor')">
        <div class="grupo-item-icon">☕</div>
        <div class="grupo-item-titulo">Caixinha do Setor</div>
        <div class="grupo-item-sub">Controle de depósitos e prestação de contas</div>
      </div>
      <div class="grupo-item" onclick="_abrirFerramenta('formulario-diarias-sc.html','✈️ Sistema de Diárias')">
        <div class="grupo-item-icon">✈️</div>
        <div class="grupo-item-titulo">Sistema de Diárias</div>
        <div class="grupo-item-sub">MLR-41 e MLR-42</div>
      </div>
      <div class="grupo-item" onclick="_abrirFerramenta('controle-viagens.html','🗺️ Controle de Viagens')">
        <div class="grupo-item-icon">🗺️</div>
        <div class="grupo-item-titulo">Controle de Viagens</div>
        <div class="grupo-item-sub">Registro de saídas e itinerários</div>
      </div>
      <div class="grupo-item" onclick="_abrirFerramenta('equipe-crv.html','👥 Equipe CRV')">
        <div class="grupo-item-icon">👥</div>
        <div class="grupo-item-titulo">Equipe CRV</div>
        <div class="grupo-item-sub">Incluir, desativar e redefinir senha de quem tem acesso total</div>
      </div>
      <div class="grupo-item" onclick="abrirEditorUnidades()">
        <div class="grupo-item-icon">✏️</div>
        <div class="grupo-item-titulo">Atualização — Unidades Prisionais</div>
        <div class="grupo-item-sub">Editar diretores, e-mails e telefones</div>
      </div>
      <div class="grupo-item" style="position:relative;" onclick="_abrirFerramenta('beneficios-relatorio.html','📋 Antecipação de Benefícios')">
        <button type="button" class="grupo-item-link-btn" title="Copiar link do formulário público" onclick="event.stopPropagation();_copiarLinkBeneficios()">🔗</button>
        <div class="grupo-item-icon">📋</div>
        <div class="grupo-item-titulo">Antecipação de Benefícios</div>
        <div class="grupo-item-sub">Respostas, compilado por SR/unidade e anexos</div>
      </div>
    </div>`;
}

function _htmlGrupoJud() {
  return _btnVoltarRestrito() + `
    <h2 style="font-size:1.1rem;font-weight:700;color:var(--txt-1);margin:0 0 4px;">⚖️ Sistemas — Judiciário</h2>
    <p style="font-size:.85rem;color:var(--txt-3);margin:0 0 20px;">Sistemas do Poder Judiciário de SC</p>
    <div class="grupo-grid">
      <a class="grupo-item" href="https://seeu.pje.jus.br/seeu/" target="_blank"><div class="grupo-item-icon">⚖️</div><div class="grupo-item-titulo">SEEU</div><div class="grupo-item-sub">Sistema Eletrônico de Execução Unificado</div></a>
      <a class="grupo-item" href="https://eproc1g.tjsc.jus.br/eproc/" target="_blank"><div class="grupo-item-icon">🏛️</div><div class="grupo-item-titulo">EPROC 1º Grau</div><div class="grupo-item-sub">Processo eletrônico 1ª instância</div></a>
      <a class="grupo-item" href="https://eproc2g.tjsc.jus.br/eproc/externo_controlador.php?acao=principal" target="_blank"><div class="grupo-item-icon">🏛️</div><div class="grupo-item-titulo">EPROC 2º Grau</div><div class="grupo-item-sub">Processo eletrônico 2ª instância</div></a>
    </div>`;
}

function _htmlGrupoEstado() {
  return _btnVoltarRestrito() + `
    <h2 style="font-size:1.1rem;font-weight:700;color:var(--txt-1);margin:0 0 4px;">🏛️ Sistemas — Estado</h2>
    <p style="font-size:.85rem;color:var(--txt-3);margin:0 0 20px;">Sistemas do Estado de Santa Catarina</p>
    <div class="grupo-grid">
      <a class="grupo-item" href="https://sigrhportal.sea.sc.gov.br/SIGRHNovoPortal/#/auth" target="_blank"><div class="grupo-item-icon">👤</div><div class="grupo-item-titulo">SIGRHPORTAL</div><div class="grupo-item-sub">Recursos Humanos SC</div></a>
      <a class="grupo-item" href="https://www.sc.gov.br/sap/ipen/signin" target="_blank"><div class="grupo-item-icon">🔗</div><div class="grupo-item-titulo">i-PEN</div><div class="grupo-item-sub">Sistema prisional SC</div></a>
      <a class="grupo-item" href="https://sgpe.sea.sc.gov.br" target="_blank"><div class="grupo-item-icon">📄</div><div class="grupo-item-titulo">SGPe</div><div class="grupo-item-sub">Gestão de Processos Eletrônicos</div></a>
    </div>`;
}

/* ── Abre ferramenta interna no centro da página ── */
window._abrirFerramenta = function(url, titulo) {
  const iframe = document.getElementById('crv-tool-iframe');
  const tituloEl = document.getElementById('crv-tool-titulo');
  if (iframe) {
    iframe.src = ''; /* reset para recarregar mesmo URL */
    setTimeout(function() { iframe.src = url; }, 30);
  }
  if (tituloEl) tituloEl.textContent = titulo || '';
  window.navegarPara && navegarPara('crv-tool');
};

/* ── Copia o link público do formulário de Antecipação de Benefícios ── */
window._copiarLinkBeneficios = function() {
  const url = location.origin + location.pathname.replace(/[^/]*$/, '') + 'formulario-antecipacao-beneficios.html';
  const avisar = () => { window.showToast && showToast('🔗 Link copiado! Envie para as unidades responderem.'); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(avisar).catch(() => {
      window.showToast && showToast('Não foi possível copiar automaticamente. Link: ' + url);
    });
  } else {
    window.showToast && showToast('Copie manualmente: ' + url);
  }
};

/* ── Toggle dos grupos do submenu lateral ── */
window._sidebarToggle = function(subId, btn) {
  const sub = document.getElementById(subId);
  if (!sub) return;
  const open = sub.classList.contains('open');
  sub.classList.toggle('open', !open);
  const arrow = btn ? btn.querySelector('.nav-sub-arrow') : null;
  if (arrow) arrow.textContent = open ? '▶' : '▼';
};

/* ── Mostra/oculta submenu CRV no sidebar ── */
function _mostrarSubMenuCRV(show) {
  const sub = document.getElementById('sidebar-crv-sub');
  if (sub) sub.style.display = show ? 'block' : 'none';
}

function _mostrarSubMenuPainel(show) {
  const sub = document.getElementById('sidebar-painel-sub');
  if (!sub) return;
  sub.style.display = show ? 'block' : 'none';
  if (show) {
    ['sub-painel-manual', 'sub-painel-ferramentas'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.classList.add('open');
      const btn = el?.previousElementSibling;
      const arrow = btn?.querySelector('.nav-sub-arrow');
      if (arrow) arrow.textContent = '▼';
    });
  }
}
