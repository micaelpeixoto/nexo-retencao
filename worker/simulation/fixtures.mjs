import {encodeBackup} from '../retention-worker.mjs';
import {operationalDay} from './quota.mjs';

export const scope = Object.freeze({project:'demo-nexo-retencao',wallet:'carteira-ficticia',worker:'worker-ficticio'});
const date = '2026-04-15T12:00:00.000Z';
export const fixtureId = sequence => sequence.toString(16).padStart(32,'0');

export function quotaFixture(time, overrides={}) {
  return {schema:1,project:scope.project,day:operationalDay(time),coverage:'bounded-upper-limit',
    includesOtherWriters:true,observedAt:time,validThrough:time+900_000,
    upperBounds:{reads:100,writes:10,deletes:1,auth:2,hostingBytes:0},...overrides};
}

export async function fixture({first=42, count=5, operations=0, sealedUpload=false}={}) {
  const last=first+count-1;
  const head={id:fixtureId(last),sequence:last,revision:'marker-'+last};
  const receipt=first===1?null:{through:first-1,removedId:fixtureId(first-1),
    headId:fixtureId(first+2),headSequence:first+2,revision:'previous-receipt'};
  const manifests=[], parts=[], uploads=[];
  for (let sequence=first;sequence<=last;sequence++) {
    const id=fixtureId(sequence);
    const rows=sequence===first ? operations : 0;
    const entries=Array.from({length:rows},(_,index)=>({kind:'entry',id:'ficticio_'+index,
      description:'🧾'.repeat(75),amount:100,category:'Despesas',dueDate:'2026-04-15'}));
    const data={wallet:rows?{ownerId:scope.wallet,schemaVersion:1,revision:rows,operations:entries}:null,
      budget:null,preview:null};
    const bytes=Buffer.from(await encodeBackup(scope.wallet,data,date));
    const digest=JSON.parse(bytes).digest;
    const partCount=Math.ceil(bytes.length/196608);
    manifests.push({id,revision:'manifest-'+sequence,sequence,ownerId:scope.wallet,version:1,
      parent:sequence===1?'':fixtureId(sequence-1),digest,exportedAt:date,bytes:bytes.length,parts:partCount});
    for (let index=0;index<partCount;index++) {
      parts.push({id,index,revision:'part-'+sequence+'-'+index,
        payload:bytes.subarray(index*196608,(index+1)*196608).toString('base64')});
    }
    if(sealedUpload && sequence===first)uploads.push({id,revision:'upload-'+sequence,stage:'sealed',parts:partCount,sequence});
  }
  return {project:scope.project,wallet:scope.wallet,complete:true,head,receipt,manifests,parts,uploads};
}
