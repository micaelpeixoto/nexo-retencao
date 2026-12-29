import {closeSync, fsyncSync, lstatSync, openSync} from 'node:fs';
import {dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {requireSafe} from './result.mjs';

export const CAPS = Object.freeze({reads:1000,writes:200,deletes:50,auth:20,hostingBytes:25_000_000});
export const MARGIN = Object.freeze({reads:25,writes:6,deletes:1,auth:1,hostingBytes:500_000});
const clock = new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Los_Angeles'});
const keys = Object.keys(CAPS);
const maxAgeMs = 300_000;
const safetyWindowMs = 360_000;
const keyPattern = /^[a-f0-9]{64}$/;
export const operationalDay = time => clock.format(time);
const vector = data => data && Object.keys(data).length === keys.length && keys.every(key =>
  Object.hasOwn(data,key) && Number.isSafeInteger(data[key]) && data[key]>=0 && data[key]<=CAPS[key]);

function evidenceAt(evidence, project, time) {
  requireSafe(Number.isSafeInteger(time), 'QUOTA_CLOCK');
  const day = operationalDay(time);
  requireSafe(operationalDay(time+safetyWindowMs) === day, 'DAY_ROLLOVER');
  requireSafe(evidence?.schema === 1 && evidence.project === project && evidence.day === day &&
    evidence.coverage === 'bounded-upper-limit' && evidence.includesOtherWriters === true &&
    Number.isSafeInteger(evidence.observedAt) && Number.isSafeInteger(evidence.validThrough) &&
    evidence.observedAt <= time && time-evidence.observedAt <= maxAgeMs &&
    evidence.validThrough >= time+safetyWindowMs && vector(evidence.upperBounds), 'QUOTA_UNPROVEN');
  return day;
}

function connect(path) {
  const db = new DatabaseSync(path,{timeout:2000});
  try {
    db.exec('PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Explicit provisioning for fixtures only. An ordinary run will not create a new ledger.
export function initializeSimulationLedger(path, project) {
  requireSafe(typeof project==='string' && /^demo-[a-z0-9][a-z0-9-]{1,23}$/.test(project), 'INVALID_QUOTA_SCOPE');
  closeSync(openSync(path,'wx',0o600));
  const db=connect(path);
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE control (singleton INTEGER PRIMARY KEY CHECK(singleton=1), schema INTEGER NOT NULL, project TEXT NOT NULL) STRICT;
      CREATE TABLE days (day TEXT PRIMARY KEY, observed INTEGER NOT NULL, bounds TEXT NOT NULL) STRICT;
      CREATE TABLE reservations (day TEXT NOT NULL REFERENCES days(day), operation TEXT NOT NULL, purpose TEXT NOT NULL,
        vector TEXT NOT NULL, PRIMARY KEY(operation,purpose)) STRICT;
      CREATE TABLE intents (operation TEXT PRIMARY KEY, state TEXT NOT NULL
        CHECK(state IN ('armed','uncertain','confirmed','blocked','unchanged')), plan TEXT NOT NULL, reconcile_after INTEGER NOT NULL) STRICT;
      COMMIT;
    `);
    db.prepare('INSERT INTO control VALUES(1,1,?)').run(project);
  } finally { db.close(); }
  const directory=openSync(dirname(path),'r');
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

export function openSimulationLedger(path, project) {
  let db;
  try {
    const file=lstatSync(path);
    requireSafe(file.isFile() && (file.mode & 0o077)===0, 'QUOTA_LEDGER_INVALID');
    db=connect(path);
    const control=db.prepare('SELECT schema,project FROM control WHERE singleton=1').get();
    const orphan=db.prepare(`
      SELECT 1 FROM intents i WHERE NOT EXISTS (
        SELECT 1 FROM reservations r WHERE r.operation=i.operation AND r.purpose='attempt'
      ) LIMIT 1
    `).get();
    requireSafe(control?.schema===1 && control.project===project && !orphan &&
      db.prepare('PRAGMA quick_check').get().quick_check==='ok' &&
      !db.prepare('PRAGMA foreign_key_check').get(), 'QUOTA_LEDGER_INVALID');
  } catch {
    db?.close();
    requireSafe(false, 'QUOTA_LEDGER_INVALID');
  }

  function atomic(action) {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch {
      requireSafe(false, 'QUOTA_LEDGER_BUSY');
    }
    try {
      const value=action();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function reserve(operation, purpose, envelope, evidence, time) {
    const day=evidenceAt(evidence,project,time);
    requireSafe(vector(envelope) && envelope.hostingBytes===0, 'QUOTA_RESERVATION_INVALID');
    const last=db.prepare('SELECT day,observed,bounds FROM days ORDER BY day DESC LIMIT 1').get();
    requireSafe(!last || day>=last.day, 'QUOTA_CLOCK_REGRESSED');
    const old=last?.day===day ? JSON.parse(last.bounds) : null;
    const bounds=evidence.upperBounds;
    requireSafe(!old || vector(old) && evidence.observedAt>=last.observed &&
      keys.every(key => bounds[key]>=old[key]), 'QUOTA_EVIDENCE_REGRESSED');
    const used=Object.fromEntries(keys.map(key=>[key,0]));
    for (const row of db.prepare('SELECT vector FROM reservations WHERE day=?').iterate(day)) {
      const delta=JSON.parse(row.vector);
      requireSafe(vector(delta), 'QUOTA_LEDGER_INVALID');
      for (const key of keys) used[key]+=delta[key];
    }
    requireSafe(keys.every(key => used[key]+bounds[key]+envelope[key]+MARGIN[key]<=CAPS[key]), 'QUOTA_EXHAUSTED');
    db.prepare('INSERT INTO days VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET observed=excluded.observed,bounds=excluded.bounds')
      .run(day,evidence.observedAt,JSON.stringify(bounds));
    db.prepare('INSERT INTO reservations VALUES(?,?,?,?)').run(day,operation,purpose,JSON.stringify(envelope));
  }

  return {
    close: () => db.close(),
    pending:()=>Boolean(db.prepare("SELECT 1 FROM intents WHERE state IN ('armed','uncertain') LIMIT 1").get()),
    prior(operation) {
      requireSafe(keyPattern.test(operation), 'QUOTA_RESERVATION_INVALID');
      const item=db.prepare('SELECT state,plan FROM intents WHERE operation=?').get(operation);
      return item ? {state:item.state,plan:JSON.parse(item.plan)} : null;
    },
    arm(plan,evidence,time) {
      requireSafe(keyPattern.test(plan.operation), 'QUOTA_RESERVATION_INVALID');
      atomic(()=>{
        requireSafe(!db.prepare("SELECT 1 FROM intents WHERE state IN ('armed','uncertain') LIMIT 1").get(),
          'PENDING_RECONCILIATION');
        requireSafe(!db.prepare('SELECT 1 FROM intents WHERE operation=?').get(plan.operation), 'ALREADY_ATTEMPTED');
        reserve(plan.operation,'attempt',plan.budget,evidence,time);
        db.prepare("INSERT INTO intents VALUES(?,'armed',?,?)").run(plan.operation,JSON.stringify(plan),time+maxAgeMs);
      });
    },
    reserveReconciliation(plan,evidence,time) {
      atomic(()=>{
        const item=db.prepare('SELECT state,reconcile_after FROM intents WHERE operation=?').get(plan.operation);
        requireSafe(item && ['armed','uncertain'].includes(item.state), 'RECONCILIATION_NOT_PENDING');
        requireSafe(Number.isSafeInteger(time) && time>=item.reconcile_after, 'POSSIBLE_IN_FLIGHT_COMMIT');
        requireSafe(!db.prepare("SELECT 1 FROM reservations WHERE operation=? AND purpose='reconcile'").get(plan.operation),
          'RECONCILIATION_ALREADY_RESERVED');
        reserve(plan.operation,'reconcile',{reads:plan.budget.reads,writes:0,deletes:0,auth:0,hostingBytes:0},evidence,time);
      });
    },
    settle(operation,state) {
      requireSafe(['confirmed','blocked','uncertain','unchanged'].includes(state), 'QUOTA_RESERVATION_INVALID');
      atomic(()=>{
        const change=db.prepare("UPDATE intents SET state=? WHERE operation=? AND state IN ('armed','uncertain')")
          .run(state,operation);
        requireSafe(change.changes===1, 'QUOTA_INTENT_DIVERGED');
      });
    },
  };
}
