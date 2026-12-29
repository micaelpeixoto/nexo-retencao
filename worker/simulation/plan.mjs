import {createHash} from 'node:crypto';
import {canonicalBackupJson, decodeBackup, encodeBackup} from '../retention-worker.mjs';
import {requireSafe} from './result.mjs';

const KEPT = 3;
const LIVE_LIMIT = 6;
const PART_SIZE = 196608;
const BYTE_LIMIT = 8 * 1024 * 1024;
const id = /^[a-f0-9]{32}$/;
const scope = /^[A-Za-z0-9_-]{1,128}$/;
const digest = /^[a-f0-9]{64}$/;
const revision = value => typeof value === 'string' && /^[\w.:-]{1,100}$/.test(value);
const integer = (n, min = 0) => Number.isSafeInteger(n) && n >= min;
const validId = value => typeof value === 'string' && id.test(value);
const exactFields = (object, keys) => object != null && Object.keys(object).length === keys.length &&
  keys.every(key => Object.hasOwn(object, key));
const hash = value => createHash('sha256').update(value).digest('hex');

export const sealOf = value => hash(canonicalBackupJson(value));

export function validateScope(project, wallet, worker) {
  requireSafe(typeof project === 'string' && /^demo-[a-z0-9][a-z0-9-]{1,23}$/.test(project) &&
    typeof wallet === 'string' && scope.test(wallet) && typeof worker === 'string' &&
    scope.test(worker) && worker !== wallet, 'INVALID_SCOPE');
}

const rootOf = wallet => 'copies/' + wallet;
const pathFor = (wallet, kind, versionId, index) => {
  const prefix = rootOf(wallet);
  if (kind === 'head' || kind === 'receipt') return prefix + '/state/' + (kind === 'head' ? 'head' : 'retention');
  if (kind === 'upload') return prefix + '/uploads/' + versionId;
  const manifest = prefix + '/versions/' + versionId;
  return kind === 'part' ? manifest + '/parts/p' + index : manifest;
};

export function inventoryVersion(state) {
  // A simulated MVCC fence. The adapter validates every record revision and the inventory
  // fingerprint together, including the presence or absence of the target upload.
  const rows = [
    ['head', state.head], ['receipt', state.receipt],
    ...state.manifests.map(row => ['manifest:' + row.id, row]),
    ...state.parts.map(row => ['part:' + row.id + ':' + row.index, row.revision, hash(row.payload)]),
    ...state.uploads.map(row => ['upload:' + row.id, row]),
  ];
  const ordered = rows.sort((a,b) => a[0].localeCompare(b[0], 'en'));
  return hash(canonicalBackupJson([state.project, state.wallet, state.complete, ordered]));
}

function indexById(rows, reason) {
  const index = new Map();
  for (const row of rows) {
    requireSafe(row && validId(row.id) && revision(row.revision) && !index.has(row.id), reason);
    index.set(row.id, row);
  }
  return index;
}

async function recoverable(project, wallet, manifest, parts) {
  const encoded = [];
  for (let index = 0; index < manifest.parts; index++) {
    const part = parts.get(index);
    const size = Math.min(PART_SIZE, manifest.bytes - index * PART_SIZE);
    requireSafe(part && typeof part.payload === 'string' && part.payload.length === 4 * Math.ceil(size / 3), 'INVALID_PART');
    const bytes = Buffer.from(part.payload, 'base64');
    requireSafe(bytes.length === size && bytes.toString('base64') === part.payload, 'INVALID_PART');
    encoded.push(bytes);
  }
  try {
    const file = await decodeBackup(wallet, new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(encoded)));
    requireSafe(file.digest === manifest.digest && file.exportedAt === manifest.exportedAt, 'INVALID_BACKUP');
    const owner = 'firebase:' + project + ':' + wallet;
    const data = Object.fromEntries(Object.entries(file.modules.financeiro).map(([key,value]) =>
      [key, value === null ? null : {...value, ownerId: owner}]));
    const roundTrip = await decodeBackup(owner, await encodeBackup(owner, data, file.exportedAt));
    requireSafe(canonicalBackupJson(roundTrip.modules.financeiro) === canonicalBackupJson(data), 'INVALID_BACKUP');
  } catch {
    requireSafe(false, 'INVALID_BACKUP');
  }
}

function validateReceipt(receipt, head) {
  if (receipt === null) return 0;
  requireSafe(exactFields(receipt,['revision','through','removedId','headId','headSequence']) &&
    revision(receipt.revision) && integer(receipt.through,1) && validId(receipt.removedId) &&
    validId(receipt.headId) && integer(receipt.headSequence,receipt.through+KEPT) &&
    receipt.headSequence <= head.sequence && receipt.through <= head.sequence-KEPT, 'AMBIGUOUS_RECEIPT');
  return receipt.through;
}

export async function prepareRetention(state, {project, wallet, worker}) {
  validateScope(project, wallet, worker);
  requireSafe(state?.project === project && state.wallet === wallet && state.complete === true &&
    Array.isArray(state.manifests) && state.manifests.length <= LIVE_LIMIT &&
    Array.isArray(state.parts) && state.parts.length <= LIVE_LIMIT * Math.ceil(BYTE_LIMIT/PART_SIZE) &&
    Array.isArray(state.uploads) && state.uploads.length <= LIVE_LIMIT, 'INCOMPLETE_INVENTORY');
  const {head, receipt} = state;
  if (head === null) {
    requireSafe(receipt === null && !state.manifests.length && !state.parts.length && !state.uploads.length,
      'AMBIGUOUS_EMPTY_WALLET');
    return null;
  }
  requireSafe(exactFields(head,['id','sequence','revision']) && validId(head.id) && integer(head.sequence,1) && revision(head.revision), 'INVALID_HEAD');
  const through = validateReceipt(receipt,head);
  requireSafe(state.manifests.length === head.sequence-through && state.manifests.length <= LIVE_LIMIT, 'VERSION_GAP');
  const manifests = indexById(state.manifests,'AMBIGUOUS_MANIFEST');
  const uploads = indexById(state.uploads,'AMBIGUOUS_UPLOAD');
  const partsByVersion = new Map();
  for (const part of state.parts) {
    requireSafe(exactFields(part,['id','index','revision','payload']) && manifests.has(part.id) && integer(part.index) && revision(part.revision), 'INVALID_PART');
    const parts = partsByVersion.get(part.id) ?? new Map();
    requireSafe(!parts.has(part.index), 'INVALID_PART');
    parts.set(part.index, part);
    partsByVersion.set(part.id, parts);
  }
  for (const upload of uploads.values()) {
    const manifest = manifests.get(upload.id);
    requireSafe(manifest && upload.stage === 'sealed' && upload.parts === manifest.parts &&
      (upload.sequence === undefined || upload.sequence === manifest.sequence), 'AMBIGUOUS_UPLOAD');
  }
  const chain = [];
  let next = head.id;
  for (let sequence = head.sequence; sequence > through; sequence--) {
    const manifest = manifests.get(next);
    requireSafe(exactFields(manifest,['id','revision','ownerId','sequence','parent','version','digest','bytes','parts','exportedAt']) &&
      manifest.ownerId === wallet && manifest.sequence === sequence &&
      manifest.version === 1 && integer(manifest.bytes,1) && manifest.bytes <= BYTE_LIMIT &&
      manifest.parts === Math.ceil(manifest.bytes/PART_SIZE) && typeof manifest.digest === 'string' &&
      digest.test(manifest.digest) && (sequence === 1 ? manifest.parent === '' : validId(manifest.parent)), 'INVALID_CHAIN');
    const parts = partsByVersion.get(next);
    requireSafe(parts?.size === manifest.parts, 'INVALID_PART');
    await recoverable(project, wallet, manifest, parts);
    chain.push(manifest);
    next = manifest.parent;
  }
  requireSafe(next === (receipt?.removedId ?? '') && !manifests.has(next) &&
    (!receipt || chain.find(row => row.sequence === receipt.headSequence)?.id === receipt.headId), 'AMBIGUOUS_ANCHOR');
  if (chain.length <= KEPT) return null;

  const target = chain.at(-1);
  const upload = uploads.get(target.id);
  const removals = [
    {path:pathFor(wallet,'manifest',target.id), revision:target.revision},
    ...[...partsByVersion.get(target.id).values()].sort((a,b)=>a.index-b.index).map(part =>
      ({path:pathFor(wallet,'part',target.id,part.index),revision:part.revision})),
    ...(upload ? [{path:pathFor(wallet,'upload',target.id),revision:upload.revision}] : []),
  ];
  // Admission is conservative for the proposed shape. It is not a server Rules proof.
  requireSafe(8 + 4 * removals.length <= 20, 'RULE_BUDGET_EXCEEDED');
  const protectedIds = chain.slice(0,KEPT).map(row=>row.id);
  const survivingRevisions = chain.slice(0,-1).flatMap(manifest => [
    [pathFor(wallet,'manifest',manifest.id),manifest.revision],
    ...[...partsByVersion.get(manifest.id).values()].sort((a,b)=>a.index-b.index)
      .map(part => [pathFor(wallet,'part',manifest.id,part.index),part.revision]),
    ...(uploads.has(manifest.id) ? [[pathFor(wallet,'upload',manifest.id),uploads.get(manifest.id).revision]] : []),
  ]);
  const fingerprint = inventoryVersion(state);
  const survivingInventory = inventoryVersion({...state,receipt:null,
    manifests:state.manifests.filter(row=>row.id!==target.id),
    parts:state.parts.filter(row=>row.id!==target.id),
    uploads:state.uploads.filter(row=>row.id!==target.id),
  });
  const operation = sealOf([project,wallet,target.sequence,target.id]);
  const fields = {through:target.sequence,removedId:target.id,headId:head.id,headSequence:head.sequence};
  const effect = {
    project,wallet,worker,operation,fingerprint,headRevision:head.revision,receiptRevision:receipt?.revision ?? null,
    fields,protectedIds,survivingInventory,survivingRevisions,removals,absentUpload: upload ? null : pathFor(wallet,'upload',target.id),
  };
  // Discovery, re-read, revocation check and reconciliation allowance. A missing GET
  // and its dependent reads are reserved just like a successful request.
  const readsPerFullInventory = 3 * (6 + state.manifests.length + state.parts.length + state.uploads.length);
  return {...effect,seal:sealOf(effect),budget:{
    reads:3 * readsPerFullInventory + 45, writes:3, deletes:removals.length, auth:2, hostingBytes:0,
  }};
}

export function visibleRevisions(state) {
  const wallet = state.wallet;
  return new Map([
    ...state.manifests.map(row=>[pathFor(wallet,'manifest',row.id),row.revision]),
    ...state.parts.map(row=>[pathFor(wallet,'part',row.id,row.index),row.revision]),
    ...state.uploads.map(row=>[pathFor(wallet,'upload',row.id),row.revision]),
  ]);
}
