/* ============================================================
   CRV — consumo da cota do Firestore no "dia da cota" atual (só leitura).
   Lê as métricas do Cloud Monitoring (papel "Visualizador de monitoramento"
   na conta de serviço). A cota gratuita zera à meia-noite do Pacífico
   (05:00 de Brasília em dezembro).
   Mostra leituras e gravações hora a hora e o total vs. limite gratuito.
   ============================================================ */
const { admin, cabecalho, rodar } = require('./comum');

const LIMITE = { 'document/read_count': 50000, 'document/write_count': 20000, 'document/delete_count': 20000 };

rodar(async () => {
  cabecalho('Consumo da cota do Firestore — hoje (só leitura)');
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || 'null');
  if (!sa) throw new Error('Secret FIREBASE_SERVICE_ACCOUNT não configurado.');
  const { access_token } = await admin.credential.cert(sa).getAccessToken();

  // Início do dia da cota = meia-noite em America/Los_Angeles
  const agora = new Date();
  const la = new Date(agora.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  const desdeMeiaNoiteLA = (la.getHours() * 3600 + la.getMinutes() * 60 + la.getSeconds()) * 1000;
  const inicio = new Date(Math.floor((agora.getTime() - desdeMeiaNoiteLA) / 1000) * 1000);
  const fim = new Date(Math.ceil(agora.getTime() / 3600000) * 3600000);   // próxima hora cheia

  const hora = d => d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
  console.log(`Dia da cota: desde ${hora(inicio)} (Brasília) · agora ${hora(agora)}\n`);

  const porHora = {};
  for (const metrica of Object.keys(LIMITE)) {
    const p = new URLSearchParams({
      filter: `metric.type="firestore.googleapis.com/${metrica}"`,
      'interval.startTime': inicio.toISOString(),
      'interval.endTime': fim.toISOString(),
      'aggregation.alignmentPeriod': '3600s',
      'aggregation.perSeriesAligner': 'ALIGN_SUM',
      'aggregation.crossSeriesReducer': 'REDUCE_SUM',
    });
    const r = await fetch(`https://monitoring.googleapis.com/v3/projects/${sa.project_id}/timeSeries?${p}`,
      { headers: { Authorization: 'Bearer ' + access_token } });
    const j = await r.json();
    if (!r.ok) throw new Error(`Monitoring HTTP ${r.status}: ${JSON.stringify(j.error || j)}`);
    const pontos = (j.timeSeries?.[0]?.points || []);
    let total = 0;
    pontos.forEach(pt => {
      const v = Number(pt.value.int64Value || pt.value.doubleValue || 0);
      total += v;
      const h = hora(new Date(pt.interval.endTime));
      (porHora[h] = porHora[h] || {})[metrica] = v;
    });
    const nome = metrica.split('/')[1].replace('_count', '');
    console.log(`${nome.padEnd(7)} total ${String(total).padStart(7)}  de ${LIMITE[metrica]}  (${(100 * total / LIMITE[metrica]).toFixed(0)}%)`);
  }

  console.log('\nHora (fim)   leituras  gravações');
  Object.keys(porHora).sort().forEach(h => {
    const x = porHora[h];
    console.log(`${h.padEnd(11)} ${String(x['document/read_count'] || 0).padStart(9)} ${String(x['document/write_count'] || 0).padStart(10)}`);
  });
  console.log('\n(as métricas do Google podem atrasar alguns minutos)');
});
