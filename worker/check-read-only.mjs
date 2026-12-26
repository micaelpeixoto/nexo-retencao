import {pathToFileURL} from 'node:url';
import {connectRetention,retentionMeter} from './retention-worker.mjs';

const repository = 'micaelpeixoto/nexo-retencao';
const branch = 'refs/heads/retencao';
const firebaseProject = 'ecossistema-nexo-d40c0';
const budget = {reads:3,writes:0,deletes:0,auth:1,hostingBytes:0};
const uidPattern = /^[A-Za-z0-9_-]{1,128}$/;

export async function checkRevokedWorker(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      env.GITHUB_REPOSITORY !== repository || env.GITHUB_REF !== branch ||
      env.GITHUB_ACTOR !== 'micaelpeixoto' || env.GITHUB_RUN_ATTEMPT !== '1' ||
      env.NEXO_RETENTION_ENABLED !== 'false' || env.NEXO_RETENTION_COST_CONFIRMED !== 'false' ||
      env.NEXO_RETENTION_PROJECT !== firebaseProject) {
    throw new Error('Contexto de verificação inválido.');
  }
  const {NEXO_RETENTION_OWNER_UID:owner,NEXO_RETENTION_WORKER_UID:worker} = env;
  if (!owner || !worker || !uidPattern.test(owner) || !uidPattern.test(worker) || owner === worker) {
    throw new Error('Escopo de verificação inválido.');
  }
  const meter = retentionMeter(budget);
  const {get} = await connectRetention({mode:'spark',project:firebaseProject,
    apiKey:env.NEXO_RETENTION_API_KEY,email:env.NEXO_RETENTION_EMAIL,
    password:env.NEXO_RETENTION_PASSWORD,expectedUid:worker},meter);
  try {
    await get(`copies/${owner}/state/head`);
  } catch (error) {
    if (error?.code === 'PERMISSION_DENIED') return meter.totals();
    throw error;
  }
  throw new Error('A leitura deveria ter sido negada.');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await checkRevokedWorker(process.env);
    console.log('Autenticação e bloqueio de leitura verificados.');
  } catch {
    console.error('Verificação somente leitura interrompida.');
    process.exitCode = 1;
  }
}
