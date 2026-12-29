import {isDeepStrictEqual} from 'node:util';
import {sealOf, inventoryVersion, prepareRetention, visibleRevisions} from './plan.mjs';
import {Blocked, requireSafe, result} from './result.mjs';

const ttl = 180_000;
const fieldsOf = ({revision, ...fields}) => fields;

function reconcileView(state, plan) {
  if (state.complete !== true || state.project !== plan.project || state.wallet !== plan.wallet ||
      state.head?.revision !== plan.headRevision || state.head.id!==plan.fields.headId ||
      state.head.sequence!==plan.fields.headSequence) return 'uncertain';
  const documents = visibleRevisions(state);
  if (documents.size!==state.manifests.length+state.parts.length+state.uploads.length) return 'uncertain';
  if (state.receipt && isDeepStrictEqual(fieldsOf(state.receipt),plan.fields) &&
      state.receipt.revision !== plan.receiptRevision && documents.size === plan.survivingRevisions.length &&
      plan.survivingRevisions.every(([path,revision])=>documents.get(path)===revision) &&
      inventoryVersion({...state,receipt:null})===plan.survivingInventory &&
      plan.removals.every(({path})=>!documents.has(path))) return 'confirmed';
  if (inventoryVersion(state)===plan.fingerprint) return 'unchanged';
  return 'uncertain';
}

function authenticate(adapter, plan, evidence, time) {
  const grant = Object.freeze({
    project:plan.project, wallet:plan.wallet, uid:plan.worker, issued:time, expires:time+ttl,
    operation:plan.operation, seal:plan.seal,
  });
  requireSafe(evidence.validThrough>=grant.expires, 'QUOTA_UNPROVEN');
  adapter.activate(grant);
  return grant;
}

export async function simulateOnce({adapter, scope, ledger, evidence, now=Date.now}) {
  let plan, armed=false, invoked=false, grant, outcome;
  try {
    if (ledger.pending()) return result('uncertain','PENDING_RECONCILIATION');
    plan=await prepareRetention(adapter.snapshot(),scope);
    if (!plan) return result('no-action','NOTHING_ELIGIBLE');
    const time=now();
    ledger.arm(plan,evidence,time);
    armed=true;
    grant=authenticate(adapter,plan,evidence,time);
    invoked=true;
    adapter.commit(plan,grant,now());
    requireSafe(reconcileView(adapter.snapshot(),plan)==='confirmed', 'POSTCONDITION_UNCONFIRMED');
    outcome=result('confirmed','ATOMIC_EFFECT_VERIFIED',plan.removals.length);
  } catch (error) {
    const knownSafetyBlock=error instanceof Blocked && (!invoked || error.code==='TRANSACTION_PRECONDITION');
    if (knownSafetyBlock) {
      outcome=error.code==='PENDING_RECONCILIATION'?
        result('uncertain','PENDING_RECONCILIATION'):result('blocked',error.code);
    } else if (armed) {
      outcome=result('uncertain','RECONCILIATION_REQUIRED');
    } else {
      outcome=result('error','EXECUTOR_ERROR');
    }
  } finally {
    if (grant) {
      try {
        adapter.revoke(grant);
        requireSafe(adapter.probe(grant,now())===403, 'REVOCATION_UNCONFIRMED');
      } catch {
        outcome=result('uncertain','REVOCATION_UNCONFIRMED');
      }
    }
  }
  if (armed) {
    try { ledger.settle(plan.operation,outcome.state); }
    catch { return result('uncertain','LEDGER_SETTLEMENT_UNCONFIRMED'); }
  }
  return outcome;
}

export function reconcileOnly({adapter, ledger, operation, evidence, now=Date.now}) {
  try {
    const prior=ledger.prior(operation);
    if (!prior) return result('blocked','UNKNOWN_INTENT');
    const {plan,state}=prior;
    if (state==='confirmed') return result('confirmed','RECEIPT_ALREADY_VERIFIED',plan.removals.length);
    if (!['armed','uncertain'].includes(state)) return result('no-action','INTENT_ALREADY_CLOSED');
    ledger.reserveReconciliation(plan,evidence,now());
    if (adapter.probeOperation(plan.operation) !== 403) return result('uncertain','REVOCATION_UNCONFIRMED');
    const verdict=reconcileView(adapter.snapshot(),plan);
    if (verdict==='uncertain') return result('uncertain','STATE_DIVERGED');
    ledger.settle(operation,verdict);
    return verdict==='confirmed' ? result('confirmed','RECEIPT_RECONCILED',plan.removals.length) :
      result('no-action','UNCHANGED_RECONCILED');
  } catch (error) {
    return error instanceof Blocked ? result('blocked',error.code) : result('uncertain','RECONCILIATION_UNCONFIRMED');
  }
}

// Pure offline adapter. There is no transport or production execution mode.
export function memoryAdapter(initial, {beforeCommit, afterCommit}={}) {
  let data=structuredClone(initial), grant=null, attempts=0;
  const valid=(candidate,at)=>grant!==null && candidate===grant && candidate.project===data.project &&
    candidate.wallet===data.wallet && candidate.issued<=at && at<candidate.expires &&
    candidate.expires-candidate.issued<=300_000;
  return {
    snapshot:()=>structuredClone(data),
    attempts:()=>attempts,
    activate(candidate) {
      requireSafe(!grant && candidate.project===data.project && candidate.wallet===data.wallet, 'INVALID_GRANT');
      grant=candidate;
    },
    probe(candidate,at) { return valid(candidate,at)?200:403; },
    probeOperation(operation) { return grant?.operation===operation?200:403; },
    revoke(candidate) {
      requireSafe(grant===null || grant===candidate,'REVOCATION_UNCONFIRMED');
      grant=null;
    },
    commit(plan,candidate,at) {
      attempts++;
      beforeCommit?.(data,candidate,()=>{grant=null;});
      const {seal,budget,...effect}=plan;
      const fingerprint=inventoryVersion(data);
      requireSafe(valid(candidate,at) && plan.worker===candidate.uid && plan.operation===candidate.operation &&
        plan.seal===candidate.seal && seal===sealOf(effect) &&
        fingerprint===plan.fingerprint, 'TRANSACTION_PRECONDITION');
      const version=plan.fields.removedId;
      const next=structuredClone(data);
      next.manifests=next.manifests.filter(row=>row.id!==version);
      next.parts=next.parts.filter(row=>row.id!==version);
      next.uploads=next.uploads.filter(row=>row.id!==version);
      next.receipt={...plan.fields,revision:'receipt-'+plan.operation};
      const before=visibleRevisions(data), after=visibleRevisions(next);
      requireSafe(plan.removals.length===before.size-after.size &&
        plan.removals.every(({path,revision})=>before.get(path)===revision && !after.has(path)) &&
        reconcileView(next,plan)==='confirmed','TRANSACTION_PRECONDITION');
      data=next;
      afterCommit?.();
    },
  };
}
