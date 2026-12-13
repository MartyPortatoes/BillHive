'use strict';

const crypto = require('node:crypto');
const Data = require('./public/data-contract');
const Decimal = require('./decimal-json');
const {SyncError, verifyReceipt} = require('./sync-store');
const {validateTrip, TripDeletionHistory,enforceLedger} = require('./tripSharing');
const record = Decimal.record;
const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !['__proto__','constructor','prototype'].includes(value);
const fail = (status, code, message) => { throw new SyncError(status, code, message); };
const expenseFields = new Set(['id','name','amount','paidByAmounts','splitBetweenIds','dateISO','category',
  'customCategoryName','customCategoryIconName','sourceAmount','sourceCurrency','exchangeRate',
  'exchangeRateTargetCurrency','exchangeRateIsLocked','exchangeRateDateISO','exchangeRateSource','notes','editedByMemberId']);
const settlementFields = new Set(['id','fromMemberId','toMemberId','amount','settledAtISO','notes','sourceActionId','distinctFromId']);
const conversionFields = ['sourceAmount','sourceCurrency','exchangeRate','exchangeRateTargetCurrency','exchangeRateIsLocked','exchangeRateDateISO','exchangeRateSource'];
const canonical = Decimal.canonical;
function fields(value, allowed) { return record(value) && Object.keys(value).every(key => allowed.has(key)); }
function hasUnsharedFields(value, projected) {
  if (Array.isArray(value)) return value.some((row,index)=>hasUnsharedFields(row,projected?.[index]));
  if (!record(value)) return false;
  return Object.keys(value).some(key=>!Object.hasOwn(projected || {},key) || hasUnsharedFields(value[key],projected[key]));
}
// The version and baseline have already been checked. Apply only the public
// proposal, keeping private fields and unchanged exact numeric wire values.
function applyProposal(original, baseline, proposed) {
  if (canonical(baseline)===canonical(proposed)) return original;
  if (record(baseline) && record(proposed)) {
    const result={...original};
    for (const key of new Set([...Object.keys(baseline),...Object.keys(proposed)])) {
      if (!Object.hasOwn(proposed,key)) delete result[key];
      else {
        const value=applyProposal(original?.[key],baseline[key],proposed[key]);
        if (value===undefined) delete result[key]; else result[key]=value;
      }
    }
    return result;
  }
  if (Array.isArray(baseline) && Array.isArray(proposed) && proposed.every(row=>record(row) && id(row.id))) {
    return proposed.map(row=>applyProposal(original?.find(item=>item.id===row.id),baseline.find(item=>item.id===row.id),row));
  }
  return proposed;
}
function expenseFinance(expense, members) {
  return canonical([expense.amount, expense.paidByAmounts,
    [...new Set(expense.splitBetweenIds?.length ? expense.splitBetweenIds : [...members])].sort()]);
}
function exactUnits(amount,currency) {
  if (typeof currency!=='string' || !/^[A-Z]{3}$/.test(currency) || !Decimal.amount(amount)) fail(400,'INVALID_GUEST_COMMIT','Invalid currency amount.');
  const digits=new Intl.NumberFormat('en',{style:'currency',currency}).resolvedOptions().maximumFractionDigits;
  const units=Decimal.units(amount,digits);
  if (Decimal.compare(amount,Decimal.fromUnits(units,digits))!==0) fail(400,'INVALID_GUEST_COMMIT','Use the exact currency precision.');
  return units;
}
function amountText(amount, currency) {
  if (!Decimal.number(amount) || Decimal.compare(amount, 0) === 0) return '';
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return String(amount);
  try {
    const digits = new Intl.NumberFormat('en', {style:'currency', currency}).resolvedOptions().maximumFractionDigits;
    return currency + ' ' + Decimal.fixed(amount, digits);
  } catch (_) { return String(amount); }
}

// The owner history stays private: public trip projection deliberately omits it.
function recordGuestActivity(trip, change, invite, mutationId, now = new Date()) {
  if (!change) return;
  const actor = (trip.members || []).find(member => member.id === invite.member_id);
  const eventId = 'activity-' + crypto.createHash('sha256').update(invite.token + ':' + mutationId).digest('hex');
  const events = Array.isArray(trip.activity) ? trip.activity : [];
  if (events.some(event => event?.id === eventId)) return;
  const event = {id:eventId, ...change, actorName:actor?.name || 'Trip guest', actorMemberId:invite.member_id,
    createdAtISO:now.toISOString().replace(/\.\d{3}Z$/, 'Z')}; // Apple's trip activity decoder expects whole seconds.
  // Keep this confirmed change even if imported events contain future dates.
  const timestamp = event => { const value=Date.parse(event?.createdAtISO);return Number.isFinite(value)?value:Number.NEGATIVE_INFINITY; };
  const ordered = events.slice().sort((a,b) => timestamp(b) - timestamp(a));
  trip.activity = [event, ...ordered.slice(0,99)];
}

/** Invite-scoped receipts share the owner's revision but never return an owner's household snapshot. */
class GuestTripSync {
  constructor(db, sync, projectTrip) {
    this.db = db; this.sync = sync; this.projectTrip = projectTrip;
    this.deletions = new TripDeletionHistory(db);
    db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS sync_guest_receipts (
      token_hash TEXT NOT NULL, mutation_id TEXT NOT NULL, request_hash TEXT NOT NULL,
      user_id TEXT NOT NULL, trip_id TEXT NOT NULL, member_id TEXT NOT NULL,
      revision INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY(token_hash, mutation_id)
    )`);
    if (!db.prepare('PRAGMA table_info(sync_guest_receipts)').all().some(column => column.name === 'hash_version'))
      db.exec('ALTER TABLE sync_guest_receipts ADD COLUMN hash_version INTEGER NOT NULL DEFAULT 1');
    }).immediate();
    this.findInvite = db.prepare('SELECT * FROM trip_invites WHERE token=?');
    this.readTrips = db.prepare("SELECT value FROM user_state WHERE user_id=? AND key='trips'");
    this.findReceipt = db.prepare('SELECT * FROM sync_guest_receipts WHERE token_hash=? AND mutation_id=?');
    this.saveReceipt = db.prepare('INSERT INTO sync_guest_receipts(token_hash,mutation_id,request_hash,user_id,trip_id,member_id,revision,hash_version) VALUES (?,?,?,?,?,?,?,2)');
  }

  invite(token) {
    const invite = this.findInvite.get(token);
    if (!invite) fail(404, 'INVITE_NOT_FOUND', 'Invite not found.');
    return invite;
  }
  context(invite) {
    if (invite.revoked_at) return {access:'revoked'};
    if (!invite.joined_at) return {access:'notJoined'};
    const row = this.readTrips.get(invite.owner_user_id);
    if (!row) return {access:'tripRemoved'};
    const trips = Decimal.parse(row.value);
    Data.state({trips});
    const trip = trips.trips.find(item => item.id === invite.trip_id);
    if (!trip) return {access:'tripRemoved'};
    if (!(trip.members || []).some(member => member.id === invite.member_id)) return {access:'memberRemoved'};
    return {access:'active', trips, trip};
  }
  requireAccess(context) {
    const errors = {
      revoked:[410,'INVITE_REVOKED','This invite has been revoked.'],
      notJoined:[403,'INVITE_NOT_JOINED','Accept this invite before editing.'],
      tripRemoved:[404,'TRIP_NOT_FOUND','Trip not found.'],
      memberRemoved:[410,'MEMBER_REMOVED','This trip member was removed.'],
    };
    if (context.access !== 'active') fail(...errors[context.access]);
  }
  snapshotInside(invite, context) {
    this.requireAccess(context);
    return {protocolVersion:1, decimalJSONProtocol:1, guestDocumentProtocol:1, ...this.sync.metadata(invite.owner_user_id),
      invitationId:crypto.createHash('sha256').update(invite.token).digest('hex'),
      tripId:invite.trip_id, memberId:invite.member_id,
      revisionPreconditionsRequired:this.sync.requirePreconditions, trip:this.projectTrip(context.trip)};
  }
  snapshot(token) {
    return this.db.transaction(() => {
      const invite = this.invite(token);
      return this.snapshotInside(invite, this.context(invite));
    }).immediate();
  }

  validate(body) {
    const allowed = new Set(['serverInstanceId','householdId','invitationId','tripId','memberId','baseRevision','mutationId','operation','decimalJSONProtocol']);
    if (Object.hasOwn(body || {},'decimalJSONProtocol') && body.decimalJSONProtocol !== 1) fail(400,'INVALID_GUEST_COMMIT','Unsupported decimal protocol.');
    if (!fields(body, allowed) || !['serverInstanceId','householdId','invitationId','tripId','memberId','mutationId'].every(key => id(body[key])) ||
        body.mutationId.length < 16 || !Number.isSafeInteger(body.baseRevision) || body.baseRevision < 0) {
      fail(400, 'INVALID_GUEST_COMMIT', 'Invalid guest identity, revision or mutation ID.');
    }
    try { Data.tree(body); } catch (_) { fail(400, 'INVALID_GUEST_COMMIT', 'Invalid guest commit.'); }
    const operation = body.operation;
    if (!record(operation)) fail(400, 'INVALID_GUEST_COMMIT', 'Expected a guest operation.');
    if (operation.kind === 'updateTrip') {
      if (body.decimalJSONProtocol !== 1 || !fields(operation,new Set(['kind','base','trip','confirmedSettlementIds'])) ||
          !Array.isArray(operation.confirmedSettlementIds) || operation.confirmedSettlementIds.some(value=>!id(value)) ||
          new Set(operation.confirmedSettlementIds).size !== operation.confirmedSettlementIds.length) {
        fail(400,'INVALID_GUEST_COMMIT','Invalid complete Trip proposal.');
      }
      try { validateTrip(operation.base,body.tripId); validateTrip(operation.trip,body.tripId); }
      catch (_) { fail(400,'INVALID_GUEST_COMMIT','Invalid complete Trip proposal.'); }
      for (const key of ['members','expenses','settlements','itinerary','checklistItems']) {
        const rows=operation.trip[key];
        if (!Array.isArray(rows) || rows.some(row=>!record(row) || !id(row.id)) || new Set(rows.map(row=>row.id)).size!==rows.length)
          fail(400,'INVALID_GUEST_COMMIT','Invalid Trip entries.');
      }
      for (const [key,textFields] of [['itinerary',['dayISO','time','title','location','notes']],['checklistItems',['label','createdAtISO']]]) {
        for (const row of operation.trip[key]) {
          if (textFields.some(field=>field in row && (typeof row[field]!=='string' || row[field].length>10000)) ||
              key==='checklistItems' && typeof row.isDone!=='boolean') fail(400,'INVALID_GUEST_COMMIT','Invalid Trip entry.');
        }
      }
    } else if (operation.kind === 'upsertExpense') {
      const expense = operation.expense;
      if (!fields(operation, new Set(['kind','expense'])) || !fields(expense, expenseFields) || !id(expense.id) ||
          typeof expense.name !== 'string' || expense.name.length > 512 ||
          !Decimal.amount(expense.amount) ||
          !record(expense.paidByAmounts) || !Array.isArray(expense.splitBetweenIds) ||
          expense.splitBetweenIds.some(member => !id(member)) || new Set(expense.splitBetweenIds).size !== expense.splitBetweenIds.length ||
          Object.entries(expense.paidByAmounts).some(([member, amount]) => !id(member) || !Decimal.amount(amount))) {
        fail(400, 'INVALID_GUEST_COMMIT', 'Invalid guest expense.');
      }
      for (const key of ['dateISO','category','customCategoryName','customCategoryIconName','sourceCurrency',
        'exchangeRateTargetCurrency','exchangeRateDateISO','exchangeRateSource','notes']) {
        if (key in expense && (typeof expense[key] !== 'string' || expense[key].length > 10000)) fail(400, 'INVALID_GUEST_COMMIT', 'Invalid expense text.');
      }
      for (const key of ['sourceAmount','exchangeRate']) {
        if (key in expense && (!Decimal.number(expense[key]) || Decimal.compare(expense[key], 0) < 0 || (key === 'exchangeRate' && Decimal.compare(expense[key], 0) === 0))) fail(400, 'INVALID_GUEST_COMMIT', 'Invalid conversion amount.');
      }
      if ('exchangeRateIsLocked' in expense && typeof expense.exchangeRateIsLocked !== 'boolean') fail(400, 'INVALID_GUEST_COMMIT', 'Invalid conversion lock.');
    } else if (operation.kind === 'deleteExpense') {
      if (!fields(operation, new Set(['kind','expenseId'])) || !id(operation.expenseId)) fail(400, 'INVALID_GUEST_COMMIT', 'Invalid expense deletion.');
    } else if (operation.kind === 'recordSettlement') {
      const settlement = operation.settlement;
      if (!fields(operation, new Set(['kind','settlement'])) || !fields(settlement, settlementFields) ||
          !['id','fromMemberId','toMemberId'].every(key => id(settlement[key])) || settlement.fromMemberId === settlement.toMemberId ||
          !Decimal.amount(settlement.amount) || Decimal.compare(settlement.amount, 0) <= 0) fail(400, 'INVALID_GUEST_COMMIT', 'Invalid settlement.');
      for (const key of ['settledAtISO','notes']) {
        if (key in settlement && (typeof settlement[key] !== 'string' || settlement[key].length > 10000)) fail(400, 'INVALID_GUEST_COMMIT', 'Invalid settlement text.');
      }
      if (settlement.sourceActionId != null && !id(settlement.sourceActionId)) fail(400, 'INVALID_GUEST_COMMIT', 'Invalid settlement action ID.');
    } else fail(400, 'INVALID_GUEST_COMMIT', 'Unsupported guest operation.');
    return body;
  }

  applyDocument(context, operation, invite, mutationId) {
    const original=context.trip, publicTrip=this.projectTrip(original), proposed=operation.trip;
    if (canonical(operation.base)!==canonical(publicTrip)) fail(409,'BASE_CONFLICT','The proposal baseline is not the current Trip.');
    // A complete proposal is validated before any part is persisted. Owner-only
    // data is retained by applying the public delta to the original wire tree.
    if (hasUnsharedFields(proposed,this.projectTrip(proposed))) fail(400,'INVALID_GUEST_COMMIT','Unsupported Trip fields.');
    for (const key of ['id','creatorMemberId','members','isArchived']) {
      if (canonical(publicTrip[key])!==canonical(proposed[key])) fail(403,'OWNER_ONLY_CHANGE','Only the Trip owner can make this change.');
    }
    for (const key of ['expenses','settlements']) {
      for (const row of publicTrip[key]) {
        const next=proposed[key].find(item=>item.id===row.id);
        if (!next || key==='settlements' && canonical(next)!==canonical(row)) fail(403,'OWNER_ONLY_CHANGE','Keep existing financial history.');
      }
    }
    if (this.deletions.hasDeletedAddition(invite.owner_user_id,invite.trip_id,original,proposed)) fail(409,'DELETED_ENTRY','A removed Trip entry cannot be restored by a guest.');
    const merged=applyProposal(original,publicTrip,proposed);
    const members=new Set(proposed.members.map(member=>member.id));
    for (const expense of proposed.expenses) {
      const before=publicTrip.expenses.find(row=>row.id===expense.id);
      if (canonical(before)===canonical(expense) && publicTrip.currency===proposed.currency) continue;
      this.validate({serverInstanceId:'validation',householdId:'validation',invitationId:'validation',tripId:original.id,
        memberId:invite.member_id,baseRevision:0,mutationId,operation:{kind:'upsertExpense',expense}});
      if (!before || publicTrip.currency!==proposed.currency || expenseFinance(before,members)!==expenseFinance(expense,members)) {
        const amount=exactUnits(expense.amount,proposed.currency);
        const paid=Object.values(expense.paidByAmounts).reduce((sum,value)=>sum+exactUnits(value,proposed.currency),0n);
        if (amount!==paid) fail(400,'INVALID_GUEST_COMMIT','Payer amounts must equal the expense.');
      }
      if (expense.sourceCurrency && (!before || publicTrip.currency!==proposed.currency || canonical(before.amount)!==canonical(expense.amount) ||
          conversionFields.some(key=>canonical(before[key])!==canonical(expense[key])))) {
        exactUnits(expense.sourceAmount,expense.sourceCurrency);
        if (expense.exchangeRateTargetCurrency!==proposed.currency || !Decimal.number(expense.exchangeRate) || Decimal.compare(expense.exchangeRate,0)<=0)
          fail(400,'INVALID_GUEST_CONVERSION','The conversion must explain the expense.');
        const source=Decimal.parts(String(expense.sourceAmount)), rate=Decimal.parts(String(expense.exchangeRate));
        let converted;
        try { converted=Decimal.parse(String(BigInt(source.digits)*BigInt(rate.digits))+'e'+String(source.exponent+rate.exponent)); }
        catch (_) { fail(400,'INVALID_GUEST_CONVERSION','The conversion is outside the supported range.'); }
        const digits=new Intl.NumberFormat('en',{style:'currency',currency:proposed.currency}).resolvedOptions().maximumFractionDigits;
        if (Decimal.units(converted,digits)!==exactUnits(expense.amount,proposed.currency)) fail(400,'INVALID_GUEST_CONVERSION','The conversion must explain the expense.');
      }
      const change=this.apply(original,{kind:'upsertExpense',expense},{allowAllMembers:true});
      recordGuestActivity(original,change,invite,mutationId+':expense:'+expense.id);
    }
    for (const settlement of proposed.settlements) {
      if (publicTrip.currency!==proposed.currency) exactUnits(settlement.amount,proposed.currency);
      if (publicTrip.settlements.some(row=>row.id===settlement.id)) continue;
      this.validate({serverInstanceId:'validation',householdId:'validation',invitationId:'validation',tripId:original.id,
        memberId:invite.member_id,baseRevision:0,mutationId,operation:{kind:'recordSettlement',settlement}});
      if (![settlement.fromMemberId,settlement.toMemberId].includes(invite.member_id)) fail(403,'SETTLEMENT_PARTY_REQUIRED','Only a party can record this transfer.');
      exactUnits(settlement.amount,proposed.currency);
      if (settlement.sourceActionId && proposed.settlements.some(row=>row.id!==settlement.id && row.sourceActionId===settlement.sourceActionId))
        fail(409,'SETTLEMENT_ID_REUSED','This transfer action already has a settlement.');
      const duplicate=proposed.settlements.some(row=>row.id!==settlement.id && !row.voidedById && row.fromMemberId===settlement.fromMemberId && row.toMemberId===settlement.toMemberId && canonical(row.amount)===canonical(settlement.amount));
      if (duplicate && !operation.confirmedSettlementIds.includes(settlement.id)) fail(409,'SETTLEMENT_REVIEW_REQUIRED','Confirm that this is a distinct transfer.');
      const change=this.apply(original,{kind:'recordSettlement',settlement});
      recordGuestActivity(original,change,invite,mutationId+':settlement:'+settlement.id);
    }
    // apply() maintains payment request invalidation and private activity.
    if (original.activity!==undefined) merged.activity=original.activity;
    if (original.paymentRequestDates!==undefined && (canonical(publicTrip.expenses)!==canonical(proposed.expenses) || canonical(publicTrip.settlements)!==canonical(proposed.settlements))) merged.paymentRequestDates=original.paymentRequestDates;
    for (const key of Object.keys(original)) if (!Object.hasOwn(merged,key)) delete original[key];
    Object.assign(original,merged);
  }

  apply(trip, operation, {allowAllMembers=false} = {}) {
    const members = new Set((trip.members || []).map(member => member.id));
    if (operation.kind === 'upsertExpense') {
      const expense = operation.expense;
      if (Object.keys(expense.paidByAmounts).some(member => !members.has(member)) || expense.splitBetweenIds.some(member => !members.has(member)) ||
          !expense.splitBetweenIds.length && !allowAllMembers || !Object.values(expense.paidByAmounts).some(amount => Decimal.compare(amount, 0) > 0) && Decimal.compare(expense.amount, 0) > 0) {
        fail(400, 'INVALID_GUEST_EXPENSE', 'Choose current payers and split members.');
      }
      const expenses = trip.expenses || [];
      const index = expenses.findIndex(item => item.id === expense.id);
      const before = index >= 0 ? expenses[index] : null;
      // Public clients cannot replace host attachments/import metadata or future private fields.
      if (index >= 0) expenses[index] = {...expenses[index], ...expense}; else expenses.unshift(expense);
      trip.expenses = expenses;
      if (!before || expenseFinance(before, members) !== expenseFinance(expenses[index], members)) {
        if (record(trip.paymentRequestDates)) trip.paymentRequestDates = {};
      }
      if (before && canonical(before) === canonical(expenses[index])) return null;
      return {kind:before ? 'expenseUpdated' : 'expenseAdded', subjectId:expense.id, subjectName:expense.name,
        amountText:amountText(expense.amount, trip.currency), detail:''};
    } else if (operation.kind === 'deleteExpense') {
      const removed = (trip.expenses || []).find(item => item.id === operation.expenseId);
      trip.expenses = (trip.expenses || []).filter(item => item.id !== operation.expenseId);
      if (removed && record(trip.paymentRequestDates)) trip.paymentRequestDates = {};
      return removed ? {kind:'expenseDeleted', subjectId:removed.id, subjectName:removed.name || '',
        amountText:amountText(removed.amount, trip.currency), detail:''} : null;
    } else {
      const settlement = operation.settlement;
      if (!members.has(settlement.fromMemberId) || !members.has(settlement.toMemberId)) fail(400, 'INVALID_GUEST_SETTLEMENT', 'Choose current trip members.');
      const settlements = trip.settlements || [];
      const existing = settlements.find(item => item.id === settlement.id);
      if (existing && canonical(existing) !== canonical(settlement)) fail(409, 'SETTLEMENT_ID_REUSED', 'This settlement ID already exists.');
      if (!existing) settlements.push(settlement);
      trip.settlements = settlements;
      if (!existing && record(trip.paymentRequestDates)) delete trip.paymentRequestDates[settlement.fromMemberId + '_' + settlement.toMemberId];
      const from = trip.members.find(member => member.id === settlement.fromMemberId).name || 'Trip member';
      const to = trip.members.find(member => member.id === settlement.toMemberId).name || 'Trip member';
      return existing ? null : {kind:'settlementRecorded', subjectId:settlement.id, subjectName:'', amountText:'',
        detail:from + ' → ' + to + ' · ' + amountText(settlement.amount, trip.currency)};
    }
  }

  commit(token, body, {requireProtection = false, decimalClient = false} = {}) {
    const input = this.validate(body);
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const requestHash = crypto.createHash('sha256').update(canonical(input)).digest('hex');
    return this.db.transaction(() => {
      const invite = this.invite(token);
      const metadata = this.sync.metadata(invite.owner_user_id);
      if (input.serverInstanceId !== metadata.serverInstanceId || input.householdId !== metadata.householdId || input.invitationId !== tokenHash ||
          input.tripId !== invite.trip_id || input.memberId !== invite.member_id) {
        fail(409, 'HOUSEHOLD_CHANGED', 'The server, household or invitation changed.');
      }
      const receipt = this.findReceipt.get(tokenHash, input.mutationId);
      if (receipt) verifyReceipt(receipt, input, requestHash);
      const context = this.context(invite);
      const envelope = {protocolVersion:1, decimalJSONProtocol:1, serverInstanceId:metadata.serverInstanceId, householdId:metadata.householdId,
        invitationId:tokenHash, tripId:invite.trip_id, memberId:invite.member_id, mutationId:input.mutationId};
      if (receipt) {
        // A revoked token can acknowledge only its own prior request; it cannot see current trip data.
        return {userId:invite.owner_user_id, response:{...envelope, committedRevision:receipt.revision, replayed:true,
          access:context.access, snapshot:context.access === 'active' ? this.snapshotInside(invite, context) : null}};
      }
      this.requireAccess(context);
      if (requireProtection && !this.sync.requirePreconditions) fail(428, 'PROTECTION_DISABLED', 'Enable server revision protection before editing.');
      if (input.baseRevision !== metadata.revision) fail(409, 'REVISION_CONFLICT', 'The household changed. Your guest edit was not applied.');
      const before = input.operation.kind === 'upsertExpense' ? context.trip.expenses?.find(expense => expense.id === input.operation.expense.id) : null;
      if (!decimalClient && (Decimal.legacyReceiptRisk(input) || Decimal.legacyReceiptRisk(before)))
        fail(428, 'DECIMAL_CLIENT_REQUIRED', 'Use a client with exact decimal support to edit this expense. Your server data has been kept.');
      if (context.trip.isArchived) fail(409, 'TRIP_ARCHIVED', 'This trip is archived.');
      const previous = Decimal.parse(JSON.stringify(context.trip));
      if (input.operation.kind === 'deleteExpense') fail(403,'OWNER_ONLY_CHANGE','Only the owner can delete expenses.');
      if (input.operation.kind === 'updateTrip') this.applyDocument(context,input.operation,invite,input.mutationId);
      else {
        const change = this.apply(context.trip, input.operation);
        recordGuestActivity(context.trip, change, invite, input.mutationId);
      }
      enforceLedger(previous, context.trip, invite.member_id, input.operation.confirmedSettlementIds || []);
      Data.state({trips:context.trips});
      this.sync.setState.run(invite.owner_user_id, 'trips', JSON.stringify(context.trips));
      this.sync.validateReferences(invite.owner_user_id);
      const snapshot = this.snapshotInside(invite, context);
      this.saveReceipt.run(tokenHash,input.mutationId,requestHash,invite.owner_user_id,invite.trip_id,invite.member_id,snapshot.revision);
      return {userId:invite.owner_user_id, response:{...envelope, committedRevision:snapshot.revision, replayed:false, access:'active', snapshot}};
    }).immediate();
  }
}
module.exports = {GuestTripSync};
