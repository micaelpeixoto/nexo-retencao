import {writeSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {scope, fixture, quotaFixture} from './fixtures.mjs';
import {initializeSimulationLedger, openSimulationLedger} from './quota.mjs';
import {memoryAdapter, simulateOnce} from './supervisor.mjs';
import {Blocked, result} from './result.mjs';

let outcome;
let ledger;
try {
  const {values}=parseArgs({options:{fixture:{type:'string'},ledger:{type:'string'},
    'init-fixture-ledger':{type:'boolean'}}});
  if (!['success','none','blocked','uncertain'].includes(values.fixture) || !values.ledger) {
    throw new Error('INVALID_RUNNER_ARGUMENTS');
  }
  if (values['init-fixture-ledger']) initializeSimulationLedger(values.ledger,scope.project);
  ledger=openSimulationLedger(values.ledger,scope.project);
  const time=Date.parse('2026-04-15T12:00:00Z');
  const counts={success:5,none:3,blocked:5,uncertain:5};
  const input=await fixture({count:counts[values.fixture]});
  if (values.fixture==='blocked') input.complete=false;
  const fault=values.fixture==='uncertain'?{afterCommit(){throw new Error('SIMULATED_RESPONSE_LOSS');}}:{};
  outcome=await simulateOnce({adapter:memoryAdapter(input,fault),scope,ledger,evidence:quotaFixture(time),now:()=>time});
} catch (error) {
  outcome=error instanceof Blocked ? result('blocked',error.code) : result('error','EXECUTOR_ERROR');
} finally {
  ledger?.close();
}
writeSync(1,JSON.stringify(outcome)+'\n');
process.exitCode=outcome.code;
