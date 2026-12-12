/* ============================================================
   CRV — Contas institucionais (Diretor, CPEN, Superintendente)

   1. Lista todas as contas ...dir@, ...cpen@, sr0Xsr@ e sr0X@pp.sc.gov.br
      (Superintendente: os dois e-mails da regional valem igualmente).
   2. Marca como "e-mail confirmado" as que correspondem a uma unidade
      real (ou a uma SR). As regras do Firestore só reconhecem esses
      perfis com e-mail confirmado — isso impede contas falsas criadas
      por terceiros de ganharem o perfil.
   3. Aponta contas suspeitas (padrão institucional, mas sem unidade
      correspondente) e contas esperadas que ainda não existem.
   4. Com --criar-sr, cria os logins sr01sr@ … sr08sr@ e sr01@ … sr08@ que faltarem,
      já confirmados e com senha aleatória que ninguém conhece. Cada
      Superintendente define a própria senha em "Esqueci minha senha"
      na tela de login do site (o link chega na própria caixa de e-mail).
   5. Grava a LISTA FECHADA de Diretor(a)/CPEN (coleção perfis_institucionais):
      uma entrada para cada conta de função das unidades cadastradas hoje
      (xxxdir@ e xxxcpen@). As regras do Firestore só dão o perfil a quem está
      nessa lista — um e-mail que apenas "termina em dir@" (ex.: valdir@) não ganha.
      Entradas que já existem não são alteradas (nem reativadas).

   Confirmação de e-mail: a partir de 12/2026 NADA é confirmado automaticamente.
   Só as contas informadas em --confirmar=a@pp.sc.gov.br,b@pp.sc.gov.br (campo
   "confirmar" do workflow) — quem roda confere antes, no Console, quem criou cada uma.

   Uso:  node contas-institucionais.js [--criar-sr] [--confirmar=e1,e2] [--executar]
   ============================================================ */
const crypto = require('crypto');
const { EXECUTAR, iniciar, cabecalho, rodape, rodar } = require('./comum');

const CRIAR_SR = process.argv.includes('--criar-sr');
const CONFIRMAR_PEDIDAS = new Set(
  ((process.argv.find(a => a.startsWith('--confirmar=')) || '').split('=')[1] || '')
    .split(',').map(e => e.trim().toLowerCase()).filter(Boolean)
);

// Logins alternativos de Diretor(a) (ALIAS_DIRETOR em js/config-crv.js): também são
// esperados, confirmados e — com --criar-sr — criados se ainda não existirem.
const ALIAS_DIRETOR = (() => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'js', 'config-crv.js'), 'utf8');
  const bloco = (src.match(/ALIAS_DIRETOR\s*=\s*\{([\s\S]*?)\}/) || [])[1] || '';
  return new Map([...bloco.matchAll(/'([^']+)'\s*:\s*'([^']+)'/g)].map(m => [m[1].toLowerCase(), m[2].toLowerCase()]));
})();
const SRS = ['SR01','SR02','SR03','SR04','SR05','SR06','SR07','SR08'];
const DOMINIO = '@pp.sc.gov.br';

async function listarTodas(auth) {
  const todas = [];
  let token;
  do {
    const pagina = await auth.listUsers(1000, token);
    todas.push(...pagina.users);
    token = pagina.pageToken;
  } while (token);
  return todas;
}

function fmt(data) { return data ? new Date(data).toLocaleString('pt-BR') : '—'; }

rodar(async () => {
  const { db, auth, projeto } = iniciar();
  cabecalho(`Contas institucionais — projeto ${projeto}${CRIAR_SR ? ' — criando logins de Superintendente' : ''}`);

  const cfg = await db.collection('unidades_config').doc('principal').get();
  if (!cfg.exists) throw new Error('unidades_config/principal não encontrado.');
  const unidades = cfg.data().unidades || [];
  const prefixos = new Map(unidades.map(u => [u.email.toLowerCase().split('@')[0], u.nome]));

  // Contas esperadas → descrição
  const esperadas = new Map();
  prefixos.forEach((nome, p) => {
    esperadas.set(p + 'dir' + DOMINIO,  'Diretor(a) — ' + nome);
    esperadas.set(p + 'cpen' + DOMINIO, 'CPEN — ' + nome);
  });
  SRS.forEach(sr => {
    esperadas.set(sr.toLowerCase() + 'sr' + DOMINIO, 'Superintendente — ' + sr + ' (e-mail do titular)');
    esperadas.set(sr.toLowerCase() + DOMINIO,        'Superintendente — ' + sr + ' (e-mail da Superintendência)');
  });
  ALIAS_DIRETOR.forEach((principal, alias) => {
    esperadas.set(alias, (esperadas.get(principal) || principal) + ' (login alternativo)');
  });

  const contas = await listarTodas(auth);
  const porEmail = new Map(contas.filter(u => u.email).map(u => [u.email.toLowerCase(), u]));
  const rePadrao = /^(.+?)(dir|cpen)@pp\.sc\.gov\.br$|^sr0[1-8](sr)?@pp\.sc\.gov\.br$/;

  const confirmar = [], jaConfirmadas = [], suspeitas = [];
  for (const u of contas) {
    const e = (u.email || '').toLowerCase();
    if (!rePadrao.test(e) && !ALIAS_DIRETOR.has(e)) continue;
    if (!esperadas.has(e)) { suspeitas.push(u); continue; }
    (u.emailVerified ? jaConfirmadas : confirmar).push(u);
  }
  const faltando = [...esperadas.keys()].filter(e => !porEmail.has(e));

  console.log(`Contas institucionais legítimas encontradas: ${confirmar.length + jaConfirmadas.length} de ${esperadas.size} esperadas`);
  console.log(`  já confirmadas: ${jaConfirmadas.length}`);
  console.log(`  NÃO confirmadas: ${confirmar.length}  (só são confirmadas as informadas em --confirmar=)`);
  confirmar.forEach(u => console.log(`    • ${u.email.padEnd(32)} ${esperadas.get(u.email.toLowerCase())}  (criada ${fmt(u.metadata.creationTime)})`
    + (CONFIRMAR_PEDIDAS.has(u.email.toLowerCase()) ? '  → SERÁ CONFIRMADA (pedida)' : '')));
  const pedidasInvalidas = [...CONFIRMAR_PEDIDAS].filter(e => !confirmar.some(u => u.email.toLowerCase() === e));
  if (pedidasInvalidas.length) console.log(`  ⚠ Ignoradas em --confirmar (não são contas esperadas pendentes): ${pedidasInvalidas.join(', ')}`);

  // Lista fechada de Diretor(a)/CPEN (perfis_institucionais) — contas de função das unidades atuais
  const perfis = new Map();   // e-mail → { perfil, unidade, nome }
  unidades.forEach(u => {
    const em = u.email.toLowerCase(), p = em.split('@')[0];
    perfis.set(p + 'dir' + DOMINIO,  { perfil: 'dir',  unidade: em, nome: u.nome || '' });
    perfis.set(p + 'cpen' + DOMINIO, { perfil: 'cpen', unidade: em, nome: u.nome || '' });
  });
  const colPerfis = db.collection('perfis_institucionais');
  const jaNaLista = new Set((await colPerfis.get()).docs.map(d => d.id));
  const novosPerfis = [...perfis.keys()].filter(e => !jaNaLista.has(e));
  console.log(`\nLista fechada de Diretor(a)/CPEN (perfis_institucionais): ${perfis.size} contas de função`);
  console.log(`  já na lista: ${perfis.size - novosPerfis.length} · a incluir: ${novosPerfis.length}`);
  if (novosPerfis.length <= 20) novosPerfis.forEach(e => console.log(`    + ${e.padEnd(32)} ${perfis.get(e).perfil === 'dir' ? 'Diretor(a)' : 'CPEN'} — ${perfis.get(e).nome}`));
  ALIAS_DIRETOR.forEach((principal, alias) => {
    if (!perfis.has(principal)) console.log(`  ⚠ login alternativo ${alias} aponta para ${principal}, que não é conta de unidade cadastrada.`);
  });

  if (suspeitas.length) {
    console.log(`\n⚠ CONTAS SUSPEITAS (padrão institucional sem unidade correspondente) — NÃO serão confirmadas.`);
    console.log(`  Confira no Console (Authentication) e exclua se não forem legítimas:`);
    suspeitas.forEach(u => console.log(`    • ${u.email.padEnd(32)} criada ${fmt(u.metadata.creationTime)} · último login ${fmt(u.metadata.lastSignInTime)}`));
  }

  const RE_SR = /^sr0[1-8](sr)?@/;
  const criavel = e => RE_SR.test(e) || ALIAS_DIRETOR.has(e);   // logins que esta tarefa cria
  const faltandoSR = faltando.filter(criavel);
  const faltandoUn = faltando.filter(e => !criavel(e));
  if (faltandoUn.length) {
    console.log(`\nContas de unidade que AINDA NÃO EXISTEM (${faltandoUn.length}) — crie no Console quando a unidade for usar o Painel:`);
    faltandoUn.forEach(e => console.log(`    • ${e.padEnd(32)} ${esperadas.get(e)}`));
  }
  if (faltandoSR.length) {
    console.log(`\nLogins de Superintendente / alternativos de Diretor que ainda não existem (${faltandoSR.length}):`);
    faltandoSR.forEach(e => console.log(`    • ${e}`));
    if (!CRIAR_SR) console.log('  → rode a tarefa "criar-logins-superintendentes" para criá-los.');
  }

  if (!EXECUTAR) { rodape(); return; }

  // 1) Lista fechada (só inclui o que falta; não mexe no que já existe)
  for (let i = 0; i < novosPerfis.length; i += 400) {
    const lote = db.batch();
    novosPerfis.slice(i, i + 400).forEach(e => lote.set(colPerfis.doc(e), {
      ...perfis.get(e), ativo: true, incluidoEm: new Date().toISOString(), incluidoPor: 'contas-institucionais',
    }));
    await lote.commit();
  }
  console.log(`\n✓ ${novosPerfis.length} conta(s) incluída(s) na lista fechada de Diretor(a)/CPEN.`);

  // 2) Confirmação de e-mail: só as pedidas explicitamente
  const aConfirmar = confirmar.filter(u => CONFIRMAR_PEDIDAS.has(u.email.toLowerCase()));
  for (const u of aConfirmar) await auth.updateUser(u.uid, { emailVerified: true });
  console.log(`✓ ${aConfirmar.length} conta(s) marcada(s) como confirmadas.`);

  if (CRIAR_SR) {
    for (const email of faltandoSR) {
      await auth.createUser({
        email,
        emailVerified: true,
        password: crypto.randomBytes(24).toString('base64url'), // descartada: o titular define a sua
        displayName: ALIAS_DIRETOR.has(email) ? 'Diretor(a) — login alternativo' : 'Superintendente ' + email.slice(0, 4).toUpperCase(),
      });
      console.log(`✓ criado ${email}`);
    }
    if (faltandoSR.length) console.log('\nCada Superintendente deve abrir o site → Entrar → digitar o e-mail → "Esqueci minha senha / definir senha".');
  }
});
