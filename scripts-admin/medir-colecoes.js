/* ============================================================
   CRV — mede o tamanho das coleções do Firestore (só leitura).
   Usa contagens agregadas: custa ~1 leitura para cada 1.000 documentos.
   Serve para entender o consumo da cota de leituras.
   ============================================================ */
const { iniciar, cabecalho, rodar } = require('./comum');

rodar(async () => {
  cabecalho('Tamanho das coleções do Firestore (somente leitura)');
  const { db } = iniciar();
  const dias = n => new Date(Date.now() - n * 864e5);

  const cols = await db.listCollections();
  console.log('Coleção'.padEnd(32) + 'documentos');
  for (const c of cols.sort((a, b) => a.id.localeCompare(b.id))) {
    const n = (await c.count().get()).data().count;
    console.log(c.id.padEnd(32) + n);
  }

  const sol = db.collection('solicitacoes');
  const cnt = async q => (await q.count().get()).data().count;
  console.log('\nsolicitacoes:');
  console.log('  total ...................... ' + await cnt(sol));
  console.log('  movimentadas em 30 dias .... ' + await cnt(sol.where('atualizadoEm', '>=', dias(30))));
  console.log('  movimentadas em 7 dias ..... ' + await cnt(sol.where('atualizadoEm', '>=', dias(7))));
  console.log('  criadas em 30 dias ......... ' + await cnt(sol.where('criadoEm', '>=', dias(30))));
  console.log('  sem atualizadoEm (antigas) . ' + (await cnt(sol) - await cnt(sol.where('atualizadoEm', '>=', new Date(0)))));

  for (let i = 1; i <= 8; i++) {
    const sr = 'SR0' + i;
    console.log(`  ${sr}: total ${await cnt(sol.where('srs', 'array-contains', sr))}, 30 dias ${await cnt(sol.where('srs', 'array-contains', sr).where('atualizadoEm', '>=', dias(30)))}`);
  }
});
