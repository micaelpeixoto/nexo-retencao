import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Worker} from 'node:worker_threads';
import {fixture,fixtureId,quotaFixture,scope} from './fixtures.mjs';
import {prepareRetention} from './plan.mjs';
import {initializeSimulationLedger,openSimulationLedger,operationalDay} from './quota.mjs';
import {memoryAdapter,reconcileOnly,simulateOnce} from './supervisor.mjs';
const time=Date.parse('2026-04-15T12:00:00Z');
const now=()=>time;
const evidence=quotaFixture(time);

function privatePath(t,name='quota.db') {
  const dir=mkdtempSync(join(tmpdir(),'nexo-quota-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return join(dir,name);
}

function withLedger(t) {
  const path=privatePath(t);
  initializeSimulationLedger(path,scope.project);
  const ledger=openSimulationLedger(path,scope.project);
  t.after(()=>ledger.close());
  return {path,ledger};
}

test('ordem determinística, alvos futuros, proteção das três cópias e retenção sucessiva',async t=>{
  const {ledger}=withLedger(t);
  const version=await fixture({first:1041,count:5});
  version.manifests.reverse();
  version.parts.reverse();
  const first=await prepareRetention(version,scope);
  const adapter=memoryAdapter(version);
  assert.deepEqual(first.protectedIds,[1045,1044,1043].map(fixtureId));
  assert.equal(first.fields.through,1041);
  const run=()=>simulateOnce({adapter,scope,ledger,evidence,now});
  assert.equal((await run()).state,'confirmed');
  assert.equal(adapter.snapshot().receipt.through,1041);
  assert.equal((await run()).state,'confirmed');
  assert.equal(adapter.snapshot().receipt.through,1042);
  assert.equal((await run()).state,'no-action');
  assert.equal(adapter.attempts(),2);
  assert.deepEqual(adapter.snapshot().manifests.map(row=>row.id),[1045,1044,1043].map(fixtureId));
  const duplicate=await simulateOnce({adapter:memoryAdapter(version),scope,ledger,evidence,now});
  assert.equal(duplicate.reason,'ALREADY_ATTEMPTED');
});

test('multipart e upload selado com inclusão exata, dentro e acima do orçamento das Rules',async t=>{
  const {ledger}=withLedger(t);
  const multipart=await fixture({operations:600,count:4});
  assert.equal(multipart.manifests[0].parts,2);
  const plan=await prepareRetention(multipart,scope);
  assert.equal(plan.removals.length,3);
  const adapter=memoryAdapter(multipart);
  assert.equal((await simulateOnce({adapter,scope,ledger,evidence,now})).documents,3);
  const tooBig=await fixture({operations:600,count:4,sealedUpload:true});
  await assert.rejects(prepareRetention(tooBig,scope),{code:'RULE_BUDGET_EXCEEDED'});
  const sealed=await fixture({first:60,count:4,sealedUpload:true});
  const sealedPlan=await prepareRetention(sealed,scope);
  assert.equal(sealedPlan.removals.length,3);
  assert.match(sealedPlan.removals.at(-1).path,/\/uploads\//);
});

test('inventário incompleto, lacunas, titularidade, uploads, fragmentos e backups inválidos bloqueiam',async()=>{
  const source=await fixture();
  const cases=[
    ['INCOMPLETE_INVENTORY',s=>{s.complete=false;}],
    ['VERSION_GAP',s=>s.manifests.splice(2,1)],
    ['AMBIGUOUS_MANIFEST',s=>{s.manifests[2].id=s.manifests[1].id;}],
    ['INVALID_CHAIN',s=>{s.manifests[2].ownerId='outra-carteira';}],
    ['INVALID_CHAIN',s=>{s.manifests[2].parent=s.manifests[2].id;}],
    ['AMBIGUOUS_RECEIPT',s=>{s.receipt={through:41,revision:'legacy'};}],
    ['AMBIGUOUS_ANCHOR',s=>{s.receipt.removedId=fixtureId(10);} ],
    ['INVALID_PART',s=>{s.parts[2].index=1;}],
    ['INVALID_PART',s=>{s.parts[2].payload='?'+s.parts[2].payload.slice(1);} ],
    ['INVALID_BACKUP',s=>{s.manifests[2].digest='0'.repeat(64);} ],
    ['AMBIGUOUS_UPLOAD',s=>s.uploads.push({id:s.manifests[0].id,revision:'u1',stage:'pending',parts:1})],
  ];
  for(const [code,mutate] of cases) {
    const state=structuredClone(source);
    mutate(state);
    await assert.rejects(prepareRetention(state,scope),{code});
  }
  await assert.rejects(prepareRetention(source,{...scope,project:'projeto-real'}),{code:'INVALID_SCOPE'});
  await assert.rejects(prepareRetention(source,{...scope,wallet:'outra-carteira'}),{code:'INCOMPLETE_INVENTORY'});
  await assert.rejects(prepareRetention(source,{...scope,worker:scope.wallet}),{code:'INVALID_SCOPE'});
});

test('conflitos do marcador, recibo e protegido, troca de dados e revogação sem efeito parcial',async t=>{
  const mutations=[
    data=>{data.head.revision='changed-head';},
    data=>{data.receipt.revision='changed-receipt';},
    data=>{data.parts.at(-1).revision='changed-protected';},
    data=>{data.parts.at(-1).payload='other';},
    data=>{data.uploads.push({id:data.manifests[0].id,revision:'new-upload',stage:'pending',parts:1});},
    (_data,_grant,revoke)=>revoke(),
  ];
  for(const [index,beforeCommit] of mutations.entries()) {
    const {ledger}=withLedger(t);
    const initial=await fixture({first:400+index*10});
    const adapter=memoryAdapter(initial,{beforeCommit});
    const output=await simulateOnce({adapter,scope,ledger,evidence,now});
    assert.equal(output.state,'blocked');
    assert.equal(output.reason,'TRANSACTION_PRECONDITION');
    assert.equal(adapter.snapshot().manifests.length,initial.manifests.length);
    assert.equal(adapter.snapshot().receipt.through,initial.receipt.through);
    assert.equal(adapter.attempts(),1);
  }
  const {ledger}=withLedger(t);
  const adapter=memoryAdapter(await fixture());
  let call=0;
  const expiringClock=()=>time+(call++>0 ? 180_001:0);
  assert.equal((await simulateOnce({adapter,scope,ledger,evidence,now:expiringClock})).reason,'TRANSACTION_PRECONDITION');
  assert.equal(adapter.snapshot().manifests.length,5);
});

test('perda de resposta e reinício bloqueiam repetição e permitem reconciliar a leitura',async t=>{
  const path=privatePath(t);
  initializeSimulationLedger(path,scope.project);
  let ledger=openSimulationLedger(path,scope.project);
  const initial=await fixture();
  const plan=await prepareRetention(initial,scope);
  const online=memoryAdapter(initial,{afterCommit(){throw new Error('fictitious details');}});
  const outcome=await simulateOnce({adapter:online,scope,ledger,evidence,now});
  ledger.close();
  assert.equal(outcome.state,'uncertain');
  assert.equal(outcome.code,30);
  ledger=openSimulationLedger(path,scope.project);
  t.after(()=>ledger.close());
  const restart=memoryAdapter(online.snapshot());
  const resumed=await simulateOnce({adapter:restart,scope,ledger,evidence,now});
  assert.equal(resumed.state,'uncertain');
  assert.equal(restart.attempts(),0);
  assert.equal(reconcileOnly({adapter:restart,ledger,operation:plan.operation,evidence,now}).reason,'POSSIBLE_IN_FLIGHT_COMMIT');
  const later=time+301_000;
  const checked=reconcileOnly({adapter:restart,ledger,operation:plan.operation,evidence:quotaFixture(later),now:()=>later});
  assert.equal(checked.state,'confirmed');
  assert.equal(restart.attempts(),0);
  assert.equal(ledger.prior(plan.operation).state,'confirmed');
});

test('interrupção após reserva persistida pode provar ausência de efeito sem Commit',async t=>{
  const {ledger}=withLedger(t);
  const initial=await fixture();
  const plan=await prepareRetention(initial,scope);
  ledger.arm(plan,evidence,time);
  const adapter=memoryAdapter(initial);
  const later=time+301_000;
  const verdict=reconcileOnly({adapter,ledger,operation:plan.operation,evidence:quotaFixture(later),now:()=>later});
  assert.equal(verdict.state,'no-action');
  assert.equal(verdict.reason,'UNCHANGED_RECONCILED');
  assert.equal(adapter.attempts(),0);
  assert.equal(ledger.prior(plan.operation).state,'unchanged');
});

test('cinco limites, ausência de medição, relógio, encerramento de dia e ledger inválido',async t=>{
  const {ledger}=withLedger(t);
  const plan=await prepareRetention(await fixture(),scope);
  const insufficient={reads:975,writes:194,deletes:49,auth:19,hostingBytes:24_500_001};
  for(const [key,value] of Object.entries(insufficient)) {
    assert.throws(()=>ledger.arm(plan,{...evidence,upperBounds:{...evidence.upperBounds,[key]:value}},time),
      {code:'QUOTA_EXHAUSTED'});
  }
  for(const category of Object.keys(evidence.upperBounds)) {
    const missing={...evidence.upperBounds};
    delete missing[category];
    assert.throws(()=>ledger.arm(plan,{...evidence,upperBounds:missing},time),{code:'QUOTA_UNPROVEN'});
  }
  assert.throws(()=>ledger.arm(plan,{...evidence,includesOtherWriters:false},time),{code:'QUOTA_UNPROVEN'});
  assert.throws(()=>ledger.arm(plan,evidence,time+300_001),{code:'QUOTA_UNPROVEN'});
  const endDay=Date.parse('2026-11-02T07:58:00Z');
  assert.throws(()=>ledger.arm(plan,quotaFixture(endDay),endDay),{code:'DAY_ROLLOVER'});
  assert.equal(operationalDay(Date.parse('2026-11-02T08:00:00Z')),'2026-11-02');
  const missingLedger=privatePath(t);
  assert.throws(()=>openSimulationLedger(missingLedger,scope.project),{code:'QUOTA_LEDGER_INVALID'});
  writeFileSync(missingLedger,'broken',{mode:0o600});
  assert.throws(()=>openSimulationLedger(missingLedger,scope.project),{code:'QUOTA_LEDGER_INVALID'});
});

test('dois executores concorrentes não reservam o mesmo saldo e reserva sobrevive ao reinício',async t=>{
  const path=privatePath(t);
  initializeSimulationLedger(path,scope.project);
  const plans=await Promise.all([42,79].map(first=>fixture({first}).then(state=>prepareRetention(state,scope))));
  const useEvidence={...evidence,upperBounds:{...evidence.upperBounds,deletes:47}};
  const script=`
    import {parentPort,workerData} from 'node:worker_threads';
    import {openSimulationLedger} from ${JSON.stringify(new URL('./quota.mjs',import.meta.url).href)};
    const {path,plan,evidence,time}=workerData;
    const ledger=openSimulationLedger(path,plan.project);
    try { ledger.arm(plan,evidence,time); ledger.settle(plan.operation,'blocked'); parentPort.postMessage('RESERVED'); }
    catch (error) { parentPort.postMessage(error.code); }
    finally { ledger.close(); }
  `;
  const run=plan=>new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('data:text/javascript,'+encodeURIComponent(script)),{
      workerData:{path,plan,evidence:useEvidence,time},
    });
    worker.once('message',resolve);
    worker.once('error',reject);
  });
  const results=await Promise.all(plans.map(run));
  assert.equal(results.filter(x=>x==='RESERVED').length,1);
  assert.ok(results.every(x=>['RESERVED','QUOTA_EXHAUSTED','PENDING_RECONCILIATION'].includes(x)));
  const ledger=openSimulationLedger(path,scope.project);
  t.after(()=>ledger.close());
  const other=plans[results.findIndex(x=>x!=='RESERVED')];
  assert.throws(()=>ledger.arm(other,useEvidence,time),{code:'QUOTA_EXHAUSTED'});
  assert.throws(()=>ledger.arm(other,evidence,time),{code:'QUOTA_EVIDENCE_REGRESSED'});
  const nextDay=time+86_400_000;
  ledger.arm(other,quotaFixture(nextDay),nextDay);
  assert.equal(ledger.prior(other.operation).state,'armed');
  assert.throws(()=>ledger.arm(plans[0],evidence,time),{code:'PENDING_RECONCILIATION'});
});

test('resultado divergente segue incerto na reconciliação e não permite outra tentativa',async t=>{
  const {ledger}=withLedger(t);
  const initial=await fixture();
  const plan=await prepareRetention(initial,scope);
  const adapter=memoryAdapter(initial,{afterCommit(){throw new Error('response lost');}});
  const initialResult=await simulateOnce({adapter,scope,ledger,evidence,now});
  assert.equal(initialResult.state,'uncertain');
  const snapshot=adapter.snapshot();
  snapshot.parts[0].payload='corrupted-without-revision';
  const changed=memoryAdapter(snapshot);
  const later=time+301_000;
  const reconciled=reconcileOnly({adapter:changed,ledger,operation:plan.operation,evidence:quotaFixture(later),now:()=>later});
  assert.equal(reconciled.reason,'STATE_DIVERGED');
  assert.equal(ledger.prior(plan.operation).state,'uncertain');
  assert.equal(changed.attempts(),0);
  assert.equal(reconcileOnly({adapter:changed,ledger,operation:plan.operation,evidence:quotaFixture(later),now:()=>later}).reason,
    'RECONCILIATION_ALREADY_RESERVED');
});
