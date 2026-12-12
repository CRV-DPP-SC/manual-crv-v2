/* ============================================================
   MANDADO DE PRISÃO ANEXO — "Mandado de Prisão de Comarca Diversa"
   A unidade escolhe o PDF ou a(s) imagem(ns) do mandado e elas entram
   no final do ofício (página "Anexo — Mandado de Prisão") ao gerar o PDF.

   PRIVACIDADE: o arquivo é lido SÓ no navegador de quem está gerando.
   - Não entra no Estado do formulário (que vai para o Painel como estadoGerador).
   - As páginas do mandado têm a classe .anexo-mandado e são retiradas do
     conteúdo enviado ao Painel (ver _dadosDoPedido em app.js).
   - Nada é gravado no banco, no Drive ou no navegador (some ao fechar a página).
   O mandado continua obrigatório no i-PEN, que é o lugar oficial dele.
   ============================================================ */

var MandadoAnexo = (function () {
  var LADO_MAIOR = 3100;       // px do lado maior de cada página convertida (~260 dpi numa folha A4 — texto nítido)
  var MAX_PAGINAS = 20;        // por arquivo PDF
  var MAX_MB = 15;             // por arquivo
  var PDFJS = '../js/vendor/pdfjs/pdf.min.mjs';
  var PDFJS_WORKER = new URL('../js/vendor/pdfjs/pdf.worker.min.mjs', document.baseURI).href;

  var _arquivos = [];          // [{ nome, paginas: [{ src: dataURL, paisagem: bool }] }]
  var _processando = 0;
  var _erro = '';

  /* Página convertida: imagem + orientação (horizontal vai numa folha A4 deitada) */
  function _jpeg(canvas) { return { src: canvas.toDataURL('image/jpeg', 0.92), paisagem: canvas.width > canvas.height }; }

  /* Imagem → dataURL JPEG (reduz fotos de celular muito grandes) */
  function _lerImagem(file) {
    return new Promise(function (ok, erro) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var esc = Math.min(1, LADO_MAIOR / Math.max(img.naturalWidth, img.naturalHeight));
        var c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * esc);
        c.height = Math.round(img.naturalHeight * esc);
        var g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);   // PNG transparente → fundo branco
        g.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        ok([_jpeg(c)]);
      };
      img.onerror = function () { URL.revokeObjectURL(url); erro(new Error('não foi possível abrir a imagem')); };
      img.src = url;
    });
  }

  /* PDF → uma imagem por página (PDF.js, guardado no próprio site) */
  var _pdfjs = null;
  function _carregarPdfjs() {
    if (!_pdfjs) {
      _pdfjs = import(new URL(PDFJS, document.baseURI).href).then(function (m) {
        m.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
        return m;
      });
      _pdfjs = _pdfjs.catch(function () {
        _pdfjs = null;
        throw new Error('não foi possível carregar o leitor de PDF. Envie o mandado como imagem (JPG ou PNG) ou tente de novo mais tarde');
      });
    }
    return _pdfjs;
  }

  function _lerPdf(file) {
    var tarefa = null;   // loadingTask do PDF.js (é ela que libera a memória/worker no fim)
    function _liberar() { try { if (tarefa) tarefa.destroy(); } catch (_) {} }
    return Promise.all([_carregarPdfjs(), file.arrayBuffer()]).then(function (r) {
      var pdfjs = r[0];
      tarefa = pdfjs.getDocument({ data: new Uint8Array(r[1]), isEvalSupported: false });
      return tarefa.promise;
    }).then(function (pdf) {
      if (pdf.numPages > MAX_PAGINAS) throw new Error('o PDF tem ' + pdf.numPages + ' páginas (máximo ' + MAX_PAGINAS + ')');
      var paginas = [];
      var seq = Promise.resolve();
      for (var i = 1; i <= pdf.numPages; i++) {
        (function (n) {
          seq = seq.then(function () { return pdf.getPage(n); }).then(function (pg) {
            var v1 = pg.getViewport({ scale: 1 });
            var vp = pg.getViewport({ scale: LADO_MAIOR / Math.max(v1.width, v1.height) });
            var c = document.createElement('canvas');
            c.width = Math.round(vp.width); c.height = Math.round(vp.height);
            var g = c.getContext('2d');
            g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
            return pg.render({ canvasContext: g, viewport: vp }).promise.then(function () {
              paginas.push(_jpeg(c));
              pg.cleanup();
            });
          });
        })(i);
      }
      return seq.then(function () { _liberar(); return paginas; });
    }).catch(function (e) { _liberar(); throw e; });
  }

  function adicionar(input) {
    var files = Array.prototype.slice.call(input.files || []);
    input.value = '';
    _erro = '';
    files.forEach(function (f) {
      var ehPdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
      var ehImg = /^image\/(jpeg|png|webp|gif|bmp)$/.test(f.type);
      if (!ehPdf && !ehImg) { _erro = '"' + f.name + '": envie PDF ou imagem (JPG, PNG).'; return; }
      if (f.size > MAX_MB * 1024 * 1024) { _erro = '"' + f.name + '" passa de ' + MAX_MB + ' MB.'; return; }
      _processando++;
      _refresh();
      (ehPdf ? _lerPdf(f) : _lerImagem(f))
        .then(function (paginas) { _arquivos.push({ nome: f.name, paginas: paginas }); _erro = ''; })
        .catch(function (e) {
          console.error('Mandado anexo:', e);
          _erro = '"' + f.name + '": ' + (e && e.message ? e.message : 'não foi possível ler o arquivo') + '.';
        })
        .then(function () { _processando--; _refresh(); });
    });
    _refresh();
  }

  function remover(i) { _arquivos.splice(i, 1); _erro = ''; _refresh(); }
  function limpar() { _arquivos = []; _erro = ''; }
  function total() { return _arquivos.reduce(function (n, a) { return n + a.paginas.length; }, 0); }

  /* Atualiza a caixa do formulário e a pré-visualização do ofício */
  function _refresh() {
    var box = document.getElementById('mandado-anexo-box');
    if (box) box.innerHTML = _htmlCaixa();
    if (typeof _atualizarPreview === 'function') _atualizarPreview(Estado.get());
  }

  /* Caixa de envio, dentro de "Juízo expedidor do Mandado de Prisão" */
  function _htmlCaixa() {
    var lista = _arquivos.map(function (a, i) {
      return '<div class="mand-arq">'
        + '<span>' + (/\.pdf$/i.test(a.nome) ? '📄 ' : '🖼 ') + _esc(a.nome)
        + ' <small>(' + a.paginas.length + ' pág.)</small></span>'
        + '<button type="button" onclick="MandadoAnexo.remover(' + i + ')" title="Retirar do ofício">✕</button>'
        + '</div>';
    }).join('');
    return lista
      + (_processando ? '<div class="mand-proc">⏳ Preparando o arquivo…</div>' : '')
      + (_erro ? '<div class="mand-erro">⚠️ ' + _esc(_erro) + '</div>' : '')
      + '<label class="mand-btn">📎 ' + (_arquivos.length ? 'Anexar outro arquivo' : 'Anexar mandado (PDF ou imagem)')
      + '<input type="file" accept="application/pdf,.pdf,image/jpeg,image/png,image/webp" multiple hidden onchange="MandadoAnexo.adicionar(this)">'
      + '</label>'
      + '<div class="campo-hint" style="margin-top:6px;"><strong>Obrigatório.</strong> Entra no final do ofício, uma folha por página do mandado, ao gerar o PDF. '
      + 'O arquivo fica só neste computador: não é enviado ao Painel nem guardado no sistema. Continua obrigatório anexá-lo também no i-PEN.</div>';
  }

  function htmlCampo() {
    if (window._edicaoPedido && !_arquivos.length) {
      return '<div class="campo"><div class="campo-label">Mandado de Prisão (anexo ao ofício)</div>'
        + '<div id="mandado-anexo-box">' + _htmlCaixa() + '</div>'
        + '<div class="campo-hint">Na correção de um pedido já enviado o anexo é opcional (o mandado não fica guardado no sistema).</div></div>';
    }
    return '<div class="campo"><div class="campo-label">Mandado de Prisão (anexo ao ofício) <span style="color:#b91c1c">*</span></div>'
      + '<div id="mandado-anexo-box">' + _htmlCaixa() + '</div></div>';
  }

  /* Páginas do anexo no documento: cada página do mandado sozinha numa folha A4,
     sem cabeçalho/rodapé do ofício (o mandado já é um documento completo). */
  function htmlDocumento(s) {
    if (!s || s.mod !== 'mandado' || !_arquivos.length) return '';
    var paginas = [];
    _arquivos.forEach(function (a) { a.paginas.forEach(function (p) { paginas.push(p); }); });
    var n = paginas.length;
    return paginas.map(function (p, i) {
      return '<div class="page-break-preview ofc-no-print anexo-mandado">— Nova página: Mandado de Prisão'
        + (n > 1 ? ' (' + (i + 1) + '/' + n + ')' : '') + ' —</div>'
        + '<div class="anexo-mandado mand-pagina' + (p.paisagem ? ' mand-paisagem' : '') + '">'
        + '<img class="mand-img" src="' + p.src + '" alt="Mandado de Prisão — página ' + (i + 1) + '">'
        + '</div>';
    }).join('');
  }

  /* OBRIGATÓRIO em pedido novo de "Mandado de Comarca Diversa".
     Na edição de um pedido já enviado (Painel → Gerador) não é exigido de novo,
     porque o mandado não fica guardado com o pedido. */
  function faltando(s) {
    return !!(s && s.mod === 'mandado' && !window._edicaoPedido && total() === 0);
  }

  /* Bloqueia a ação se faltar o mandado: avisa e leva até o campo. Retorna true se bloqueou. */
  function exigir(s) {
    if (_processando) { _toast('Aguarde: o mandado ainda está sendo preparado.'); return true; }
    if (!faltando(s)) return false;
    _erro = 'Anexe o mandado de prisão (PDF ou imagem) para gerar o ofício.';
    _refresh();
    var box = document.getElementById('mandado-anexo-box');
    if (box) {
      box.scrollIntoView({ behavior: 'smooth', block: 'center' });
      box.classList.add('mand-faltando');
      setTimeout(function () { box.classList.remove('mand-faltando'); }, 2500);
    }
    _toast('Obrigatório: anexe o mandado de prisão.');
    return true;
  }

  /* Novo pedido / outro tipo de ofício: descarta o mandado escolhido */
  if (typeof Estado !== 'undefined') {
    Estado.onChange(function (s) { if (s.mod !== 'mandado' && _arquivos.length) limpar(); });
  }

  return { adicionar: adicionar, remover: remover, limpar: limpar, total: total, faltando: faltando, exigir: exigir,
           htmlCampo: htmlCampo, htmlDocumento: htmlDocumento };
})();

/* Conteúdo do ofício SEM o mandado (o que vai para o Painel) */
function _semAnexoMandado(html) {
  if (!html || html.indexOf('anexo-mandado') < 0) return html;
  var d = document.createElement('div');
  d.innerHTML = html;
  d.querySelectorAll('.anexo-mandado').forEach(function (el) { el.remove(); });
  return d.innerHTML;
}
