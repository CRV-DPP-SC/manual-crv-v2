/* ============================================================
   CRV — cria os índices compostos do Firestore usados pelo Painel
   (janela de 30 dias: solicitações por unidade/regional + atualizadoEm).
   Seguro rodar várias vezes: índice já existente é ignorado.
   ============================================================ */
const { admin, EXECUTAR, cabecalho, rodape, rodar } = require('./comum');

const INDICES = [
  { colecao: 'solicitacoes', campos: [['unidades', 'CONTAINS'], ['atualizadoEm', 'ASCENDING']] },
  { colecao: 'solicitacoes', campos: [['srs',      'CONTAINS'], ['atualizadoEm', 'ASCENDING']] },
];

rodar(async () => {
  cabecalho('Criar índices compostos do Firestore');
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || 'null');
  if (!sa) throw new Error('Secret FIREBASE_SERVICE_ACCOUNT não configurado.');
  const { access_token } = await admin.credential.cert(sa).getAccessToken();
  const base = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/collectionGroups`;

  for (const ind of INDICES) {
    const desc = ind.colecao + ': ' + ind.campos.map(c => c.join(' ')).join(', ');
    if (!EXECUTAR) { console.log('• criaria  ' + desc); continue; }
    const corpo = {
      queryScope: 'COLLECTION',
      fields: ind.campos.map(([fieldPath, modo]) =>
        modo === 'CONTAINS' ? { fieldPath, arrayConfig: 'CONTAINS' } : { fieldPath, order: modo }),
    };
    const r = await fetch(`${base}/${ind.colecao}/indexes`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + access_token, 'Content-Type': 'application/json' },
      body: JSON.stringify(corpo),
    });
    const txt = await r.text();
    if (r.ok) console.log('✔ criando ' + desc + ' (fica pronto em alguns minutos)');
    else if (r.status === 409 || /already exists/i.test(txt)) console.log('= já existe ' + desc);
    else throw new Error(`Falha ao criar ${desc}: HTTP ${r.status} ${txt}`);
  }
  rodape();
});
