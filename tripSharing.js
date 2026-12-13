'use strict';

const Decimal = require('./decimal-json');
const Data = require('./public/data-contract');
const equal = (a, b) => Decimal.canonical(a) === Decimal.canonical(b);
const clone = value => value === undefined ? undefined : Decimal.parse(JSON.stringify(value));
const record = Decimal.record;
const keyed = value => Array.isArray(value) && value.every(row => record(row) && typeof row.id === 'string');

// Apply only the participant's changes since their last read. Records created
// by other devices, and edits to unrelated fields, must survive a stale save.
function mergeChanges(base, edited, latest) {
  if (equal(base, edited)) return clone(latest);
  if (record(base) && record(edited) && record(latest)) {
    const result = clone(latest);
    for (const key of new Set([...Object.keys(base), ...Object.keys(edited)])) {
      if (!Object.hasOwn(edited, key)) delete result[key];
      else if (Object.hasOwn(base, key) && Object.hasOwn(latest, key)) {
        result[key] = mergeChanges(base[key], edited[key], latest[key]);
      } else if (!Object.hasOwn(base, key)) result[key] = clone(edited[key]);
    }
    return result;
  }
  if (keyed(base) && keyed(edited) && keyed(latest)) {
    const original = new Map(base.map(row => [row.id, row]));
    const changes = new Map(edited.map(row => [row.id, row]));
    const result = clone(latest.filter(row => !original.has(row.id) || changes.has(row.id)));
    for (const row of edited) {
      const index = result.findIndex(current => current.id === row.id);
      if (index >= 0) result[index] = mergeChanges(original.get(row.id) || {}, row, result[index]);
      else if (!original.has(row.id)) result.push(clone(row));
    }
    return result;
  }
  return clone(edited);
}

function creatorMemberId(trip) {
  return trip.creatorMemberId || trip.members?.find(member => member.linkedPersonId === 'me')?.id || trip.members?.[0]?.id || '';
}

function validateTrip(trip, tripId) {
  if (!record(trip) || trip.id !== tripId) throw new Error('Trip does not match invite');
  Data.state({trips:{trips:[trip]}});
  for (const key of ['name','icon','startDateISO','endDateISO','currency','notes']) {
    if (trip[key] !== undefined && (typeof trip[key] !== 'string' || trip[key].length > 10000)) throw new Error('Invalid trip text');
  }
  if (trip.isArchived !== undefined && typeof trip.isArchived !== 'boolean') throw new Error('Invalid archive flag');
  if (!Array.isArray(trip.members) || !Array.isArray(trip.expenses)) throw new Error('Expected members and expenses');
  for (const member of trip.members) if (typeof member.name !== 'string') throw new Error('Invalid member');
  const members = new Set(trip.members.map(member => member.id));
  for (const expense of trip.expenses) {
    if (typeof expense.name !== 'string' || !Decimal.amount(expense.amount) || !record(expense.paidByAmounts) ||
        !Array.isArray(expense.splitBetweenIds || []) || new Set(expense.splitBetweenIds || []).size !== (expense.splitBetweenIds || []).length ||
        (expense.splitBetweenIds || []).some(id => !members.has(id)) ||
        Object.entries(expense.paidByAmounts).some(([id, amount]) => !members.has(id) || !Decimal.amount(amount))) throw new Error('Invalid expense');
    for (const key of ['sourceAmount','exchangeRate']) if (expense[key] !== undefined &&
        (!Decimal.number(expense[key]) || Decimal.compare(expense[key],0) < 0 || (key === 'exchangeRate' && Decimal.compare(expense[key],0) === 0))) throw new Error('Invalid conversion');
  }
  for (const settlement of trip.settlements || []) {
    if (!Decimal.amount(settlement.amount) || !members.has(settlement.fromMemberId) || !members.has(settlement.toMemberId) ||
        settlement.fromMemberId === settlement.toMemberId) throw new Error('Invalid settlement');
  }
  if (trip.paymentRequestDates !== undefined && (!record(trip.paymentRequestDates) ||
      Object.values(trip.paymentRequestDates).some(value => typeof value !== 'string'))) throw new Error('Invalid payment request dates');
}

// Persist deleted IDs so retrying a previously accepted addition after another
// participant deleted it cannot bring it back. Writes run in the owner's sync transaction.
class TripDeletionHistory {
  constructor(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS trip_collaboration_deletions (
      owner_id TEXT NOT NULL, trip_id TEXT NOT NULL, collection TEXT NOT NULL, record_id TEXT NOT NULL,
      PRIMARY KEY(owner_id,trip_id,collection,record_id))`);
    this.read = db.prepare('SELECT record_id FROM trip_collaboration_deletions WHERE owner_id=? AND trip_id=? AND collection=?');
    this.remember = db.prepare('INSERT OR IGNORE INTO trip_collaboration_deletions VALUES(?,?,?,?)');
    // The canonical state is also written by owner sync and older routes.
    // Remember their removals in the same transaction as the canonical write.
    for (const [event,suffix,remaining] of [['UPDATE OF value','update','new.value'],['DELETE','delete',"'{\"trips\":[]}'"]]) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS trip_deletions_${suffix} AFTER ${event} ON user_state
        WHEN old.key='trips' BEGIN
        INSERT OR IGNORE INTO trip_collaboration_deletions(owner_id,trip_id,collection,record_id)
        SELECT old.user_id,json_extract(t.value,'$.id'),c.value,json_extract(r.value,'$.id')
        FROM json_each(old.value,'$.trips') t,
          json_each('["expenses","settlements","itinerary","members","checklistItems"]') c,
          json_each(t.value,'$.'||c.value) r
        WHERE NOT EXISTS (
          SELECT 1 FROM json_each(${remaining},'$.trips') n,json_each(n.value,'$.'||c.value) v
          WHERE json_extract(n.value,'$.id')=json_extract(t.value,'$.id')
            AND json_extract(v.value,'$.id')=json_extract(r.value,'$.id'));
        END`);
    }
  }
  hasDeletedAddition(owner, tripId, original, proposed) {
    for (const key of ['expenses','settlements','itinerary','members','checklistItems']) {
      const current=new Set((original[key] || []).map(row=>row.id));
      const deleted=new Set(this.read.all(owner,tripId,key).map(row=>row.record_id));
      if ((proposed[key] || []).some(row=>!current.has(row.id) && deleted.has(row.id))) return true;
    }
    return false;
  }
  apply(owner, tripId, original, merged) {
    for (const key of ['expenses','settlements','itinerary','members','checklistItems']) {
      const current = new Set((original[key] || []).map(row => row.id));
      const deleted = new Set(this.read.all(owner,tripId,key).map(row => row.record_id));
      merged[key] = (merged[key] || []).filter(row => current.has(row.id) || !deleted.has(row.id));
      const remaining = new Set(merged[key].map(row => row.id));
      for (const id of current) if (!remaining.has(id)) this.remember.run(owner,tripId,key,id);
    }
  }
}

// Check the whole proposal before it can reach a persistence boundary. The
// caller holds the household transaction and supplies the authenticated actor.
function enforceLedger(previous, next, guest, confirmations = []) {
  const reject = (code, message, status = 403) => {
    const {SyncError} = require('./sync-store');
    throw new SyncError(status, code, message);
  };
  const rows = (trip, key) => trip?.[key] || [];
  const byId = (trip, key) => new Map(rows(trip, key).map(row => [row.id, row]));
  const oldMembers = byId(previous, 'members'), members = byId(next, 'members');
  const oldExpenses = byId(previous, 'expenses'), expenses = byId(next, 'expenses');
  const oldPayments = byId(previous, 'settlements'), payments = byId(next, 'settlements');
  const active = roster => [...roster.values()].filter(m => m.retired !== true).map(m => m.id);
  const oldActive = active(oldMembers), newActive = active(members);
  const split = (e, fallback) => e.splitBetweenIds?.length ? e.splitBetweenIds : fallback;
  const roster = t => rows(t,'members').map(m => [m.id,m.name,m.retired === true]);
  const changedRoster = previous && !equal(roster(previous),roster(next));
  const actor = guest || creatorMemberId(next);
  const retired = members.get(guest)?.retired === true;
  if (previous?.isArchived) {
    const content = ({isArchived,activity,...rest}) => rest;
    if (!equal(content(previous),content(next))) reject('TRIP_ARCHIVED','Reopen this trip before editing.',409);
  }
  if (guest && previous.isArchived) reject('TRIP_ARCHIVED','Reopen this trip before editing.',409);
  if (guest && (changedRoster || !!previous.isArchived !== !!next.isArchived ||
      creatorMemberId(previous) !== creatorMemberId(next)))
    reject('OWNER_ONLY_CHANGE','Only the owner can change the roster or archive status.');
  for (const [id] of oldMembers) {
    if (!members.has(id) && ([...oldExpenses.values()].some(e => split(e,oldActive).includes(id) ||
        Object.hasOwn(e.paidByAmounts || {}, id)) ||
        [...oldPayments.values()].some(s => [s.fromMemberId,s.toMemberId].includes(id))))
      reject('MEMBER_HISTORY','Retire this member to preserve the ledger.',409);
  }
  if (guest && [...oldExpenses.keys()].some(id => !expenses.has(id)))
    reject('OWNER_ONLY_CHANGE','Only the owner can delete an expense.');
  if (retired && ['name','currency','icon','notes','startDateISO','endDateISO','itinerary','checklistItems'].some(key =>
      !equal(previous[key] ?? (['itinerary','checklistItems'].includes(key) ? [] : ''),next[key] ?? (['itinerary','checklistItems'].includes(key) ? [] : ''))))
    reject('MEMBER_RETIRED','Retired participants can only settle balances.');
  const comparable = ({editedByMemberId, ...rest}) => rest;
  for (const [id,e] of expenses) {
    const before = oldExpenses.get(id);
    if (!e.splitBetweenIds?.length) {
      const ids = before ? split(before, oldActive) : newActive;
      if (ids.length && (previous || e.splitBetweenIds) && (!before || changedRoster || before.splitBetweenIds?.length)) e.splitBetweenIds = [...ids];
    }
    const ids = split(e,newActive);
    if (ids.some(m => !members.has(m)) || Object.keys(e.paidByAmounts || {}).some(m => !members.has(m)))
      reject('INVALID_GUEST_EXPENSE','Choose existing participants.',400);
    // A native client may pin a legacy split in ID order instead of roster order.
    if (before && changedRoster && (!equal([...split(before,oldActive)].sort(),[...ids].sort()) ||
        !equal(before.paidByAmounts,e.paidByAmounts)))
      reject('MEMBER_HISTORY','Save the roster before explicitly correcting a split.',409);
    for (const m of members.values()) if (m.retired === true &&
        ((ids.includes(m.id) && !(before && split(before,oldActive).includes(m.id))) ||
        (Object.hasOwn(e.paidByAmounts || {}, m.id) && !Object.hasOwn(before?.paidByAmounts || {}, m.id))))
      reject('MEMBER_RETIRED','Choose active participants for new expenses.',409);
    const changed = !before || !equal(comparable(before),comparable(e));
    if (before && changedRoster && !equal(before.amount,e.amount))
      reject('MEMBER_HISTORY','Keep existing expense amounts when changing the roster.',409);
    if (changed && retired) reject('MEMBER_RETIRED','Retired participants can only settle balances.');
    if (changed && (guest || before) && actor && !changedRoster) e.editedByMemberId = actor;
    else if (before?.editedByMemberId) e.editedByMemberId = before.editedByMemberId;
    else if (guest) delete e.editedByMemberId;
  }
  for (const [id,old] of oldPayments) {
    const row = payments.get(id);
    if (row && equal(old,row)) continue;
    const replacement = payments.get(row?.voidedById);
    const unchanged = row && equal({...old,voidedById:row.voidedById},row);
    if (guest || !unchanged || old.voidedById || !replacement || oldPayments.has(replacement.id) || replacement.replacesId !== id)
      reject('SETTLEMENT_HISTORY','Only the owner can replace a settlement. Keep the original in history.',409);
  }
  const accepted = [...oldPayments.keys()].map(id => payments.get(id)).filter(s => !s.voidedById);
  for (const [id,s] of payments) {
    if (oldPayments.has(id)) continue;
    if (guest && ![s.fromMemberId,s.toMemberId].includes(guest))
      reject('SETTLEMENT_PARTY_REQUIRED','Only a party can record this transfer.');
    if (!members.has(s.fromMemberId) || !members.has(s.toMemberId) || s.fromMemberId === s.toMemberId ||
        !Decimal.amount(s.amount) || Decimal.compare(s.amount,0)<=0)
      reject('INVALID_SETTLEMENT','Check the amount and participants.',400);
    if (s.voidedById || s.replacesId && (guest || !oldPayments.has(s.replacesId) || payments.get(s.replacesId)?.voidedById !== id))
      reject('SETTLEMENT_HISTORY','Link the original settlement and replacement in one save.',409);
    if (s.sourceActionId && [...payments.values()].some(other => other.id !== id && other.sourceActionId === s.sourceActionId))
      reject('SETTLEMENT_ID_REUSED','This transfer was already recorded.',409);
    const duplicate = accepted.findLast(row => row.fromMemberId === s.fromMemberId &&
      row.toMemberId === s.toMemberId && Decimal.compare(row.amount,s.amount) === 0);
    if (duplicate && s.distinctFromId !== duplicate.id && !confirmations.includes(id))
      reject('SETTLEMENT_REVIEW_REQUIRED','Review the earlier settlement before counting another transfer.',409);
    accepted.push(s);
  }
}

function enforceOwnerTrips(before, after) {
  const existing = new Map((before?.trips || []).map(t => [t.id,t]));
  for (const trip of after?.trips || []) enforceLedger(existing.get(trip.id),trip);
}

module.exports = {enforceLedger, enforceOwnerTrips, mergeChanges, validateTrip, TripDeletionHistory, creatorMemberId};
