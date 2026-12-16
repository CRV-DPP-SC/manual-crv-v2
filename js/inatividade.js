/* ============================================================
   Logout automático por inatividade — SÓ EM COMPUTADOR.
   Celular/tablet nunca é desconectado (o logout desvincula o aparelho
   das notificações push).

   • Qualquer mexida (mouse, teclado, clique, rolagem, toque) em qualquer aba
     ou no painel embutido conta como uso — fica gravado em localStorage,
     compartilhado entre as abas do mesmo site.
   • 1 minuto antes aparece um aviso com "Continuar conectado".
   • Ao sair, a página recarrega (equivale a um F5: já abre na versão mais nova).
   Incluído em index.html e painel.html; só a janela principal desconecta.
   ============================================================ */
(function () {
  const LIMITE_MS = 2 * 60 * 60 * 1000;  // 2 horas sem uso
  const AVISO_MS  = 60 * 1000;           // aviso 1 minuto antes
  const CHAVE     = 'crv_ultima_atividade';

  const ehCelular = /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)          // iPad "modo desktop"
    || (matchMedia('(pointer: coarse)').matches && !matchMedia('(pointer: fine)').matches);
  if (ehCelular) return;

  let ultimaGravacao = 0;
  const registrar = () => {
    const agora = Date.now();
    if (agora - ultimaGravacao < 15000) return;       // grava no máximo a cada 15 s
    ultimaGravacao = agora;
    try { localStorage.setItem(CHAVE, String(agora)); } catch (_) {}
  };
  ['mousemove', 'mousedown', 'keydown', 'scroll', 'wheel', 'touchstart'].forEach(ev =>
    window.addEventListener(ev, registrar, { passive: true, capture: true }));
  registrar();

  if (window.top !== window) return;                  // dentro de iframe: só registra uso

  // Site principal (index.html): recarrega sozinho quando há versão nova do firebase.js
  // (confere no GitHub Pages a cada 15 min — não gasta cota do Firestore). Só recarrega
  // com a aba escondida, para não interromper ninguém. Vale para computador.
  (function () {
    const tag = document.querySelector('script[src*="js/firebase.js?v="]');
    const minha = tag && (tag.getAttribute('src').match(/v=(\w+)/) || [])[1];
    if (!minha) return;
    let nova = false;
    document.addEventListener('visibilitychange', () => { if (nova && document.hidden) location.reload(); });
    setInterval(async () => {
      if (nova) return;
      try {
        const html = await (await fetch('index.html?_=' + Date.now(), { cache: 'no-store' })).text();
        const v = (html.match(/js\/firebase\.js\?v=(\w+)/) || [])[1];
        if (v && v !== minha) { nova = true; if (document.hidden) location.reload(); }
      } catch (_) {}
    }, 15 * 60 * 1000);
  })();

  const logado = () => !!(window._usuarioAtual || window._painelLogado);
  const ultima = () => { try { return parseInt(localStorage.getItem(CHAVE), 10) || Date.now(); } catch (_) { return Date.now(); } };

  let aviso = null;
  const fecharAviso = () => { aviso?.remove(); aviso = null; };
  const mostrarAviso = (seg) => {
    if (!aviso) {
      aviso = document.createElement('div');
      aviso.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;font-family:inherit;';
      aviso.innerHTML = '<div style="background:#fff;color:#1a2a4a;padding:22px 24px;border-radius:12px;max-width:360px;text-align:center;box-shadow:0 10px 40px rgba(0,0,0,.3);">'
        + '<div style="font-weight:700;font-size:1rem;margin-bottom:8px;">Você será desconectado por inatividade</div>'
        + '<div style="font-size:.88rem;margin-bottom:16px;">Saída em <b class="seg"></b> segundos.</div>'
        + '<button style="padding:8px 16px;border:none;border-radius:8px;background:#1a2a4a;color:#fff;font-size:.88rem;cursor:pointer;">Continuar conectado</button></div>';
      aviso.querySelector('button').onclick = () => { ultimaGravacao = 0; registrar(); fecharAviso(); };
      document.body.appendChild(aviso);
    }
    aviso.querySelector('.seg').textContent = seg;
  };

  let saindo = false;
  const sair = async () => {
    if (saindo) return; saindo = true;
    fecharAviso();
    try {
      if (window.fazerLogout)           await window.fazerLogout();
      else if (window.fazerLogoutPainel) { await window.fazerLogoutPainel(); return; }   // já redireciona
    } catch (_) {}
    location.reload();
  };

  setInterval(() => {
    if (!logado() || saindo) { fecharAviso(); return; }
    const parado = Date.now() - ultima();
    if (parado >= LIMITE_MS) return sair();
    if (parado >= LIMITE_MS - AVISO_MS) mostrarAviso(Math.ceil((LIMITE_MS - parado) / 1000));
    else fecharAviso();
  }, 1000);
})();
