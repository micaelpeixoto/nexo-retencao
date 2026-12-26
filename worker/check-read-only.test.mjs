import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkRevokedWorker} from './check-read-only.mjs';

const env = {
  GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REPOSITORY:'micaelpeixoto/nexo-retencao',
  GITHUB_REF:'refs/heads/retencao',GITHUB_ACTOR:'micaelpeixoto',GITHUB_RUN_ATTEMPT:'1',
  NEXO_RETENTION_ENABLED:'false',NEXO_RETENTION_COST_CONFIRMED:'false',NEXO_RETENTION_PROJECT:'ecossistema-nexo-d40c0',
  NEXO_RETENTION_OWNER_UID:'fictitious-owner',NEXO_RETENTION_WORKER_UID:'fictitious-worker',
  NEXO_RETENTION_API_KEY:'stub-key',NEXO_RETENTION_EMAIL:'fixture@example.invalid',NEXO_RETENTION_PASSWORD:'stub-password',
};

function stubNetwork(t, {uid=env.NEXO_RETENTION_WORKER_UID,readStatus=403,serviceCode='PERMISSION_DENIED'} = {}) {
  const requests = [];
  t.mock.method(globalThis,'fetch',async (destination,options)=>{
    const url = new URL(destination);
    const method = options.method;
    requests.push([method,url.hostname,url.pathname]);
    if (method === 'POST' && url.hostname === 'identitytoolkit.googleapis.com' &&
        url.pathname === '/v1/accounts:signInWithPassword') {
      return Response.json({localId:uid,idToken:'synthetic-token'});
    }
    if (method === 'GET' && url.hostname === 'firestore.googleapis.com' &&
        url.pathname.endsWith('/copies/fictitious-owner/state/head')) {
      assert.equal(options.headers.Authorization,'Bearer synthetic-token');
      assert.equal(options.body,undefined);
      if (readStatus === 200) return Response.json({name:url.pathname.slice('/v1/'.length),fields:{},updateTime:'fixture'});
      return Response.json({error:{status:serviceCode}}, {status:readStatus});
    }
    assert.fail('Método ou rota inesperados na verificação.');
  });
  return requests;
}

test('permite uma autenticação e uma leitura negada, com orçamento de escrita zero',async t=>{
  const requests=stubNetwork(t);
  assert.deepEqual(await checkRevokedWorker(env),{reads:3,writes:0,deletes:0,auth:1,hostingBytes:0});
  assert.deepEqual(requests.map(([method])=>method),['POST','GET']);
});

test('recusa a identidade trocada antes de consultar o Firestore',async t=>{
  const requests=stubNetwork(t,{uid:'other-worker'});
  await assert.rejects(checkRevokedWorker(env),{code:'IDENTITY'});
  assert.deepEqual(requests.map(([method])=>method),['POST']);
});

test('reprova a leitura inesperadamente concedida',async t=>{
  const requests=stubNetwork(t,{readStatus:200});
  await assert.rejects(checkRevokedWorker(env),/leitura deveria ter sido negada/);
  assert.deepEqual(requests.map(([method])=>method),['POST','GET']);
});

test('interrompe diante de cota insuficiente',async t=>{
  const requests=stubNetwork(t,{readStatus:429,serviceCode:'RESOURCE_EXHAUSTED'});
  await assert.rejects(checkRevokedWorker(env),{code:'RESOURCE_EXHAUSTED'});
  assert.equal(requests.length,2);
});

test('rejeita disparos e alvos fora do escopo antes de autenticar',async t=>{
  const requests=stubNetwork(t);
  const cases = [
    ['GITHUB_EVENT_NAME','pull_request'],['GITHUB_ACTOR','different-user'],['GITHUB_RUN_ATTEMPT','2'],
    ['GITHUB_REF','refs/heads/outra'],['GITHUB_REPOSITORY','outra/retencao'],
    ['NEXO_RETENTION_PROJECT','outro-projeto'],['NEXO_RETENTION_ENABLED','true'],
    ['NEXO_RETENTION_COST_CONFIRMED','true'],['NEXO_RETENTION_OWNER_UID',env.NEXO_RETENTION_WORKER_UID],
  ];
  for (const [key,value] of cases) await assert.rejects(checkRevokedWorker({...env,[key]:value}));
  assert.equal(requests.length,0);
});
