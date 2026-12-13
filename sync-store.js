'use strict';

const crypto = require('node:crypto');
const Data = require('./public/data-contract');
const Decimal = require('./decimal-json');

class SyncError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new SyncError(status, code, message); };
const record = Decimal.record;
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !['__proto__','constructor','prototype'].includes(value);
const canonical = Decimal.canonical;
const requestHash = value => crypto.createHash('sha256').update(value).digest('hex');
function verifyReceipt(receipt, input, hash) {
  if (receipt.hash_version === 1 && Decimal.legacyReceiptRisk(input)) {
    // Old hashes discarded these digits. They cannot prove which original
    // decimal request committed, so leave the client's immutable journal intact.
    fail(409, 'LEGACY_DECIMAL_RECEIPT_AMBIGUOUS', 'This older receipt cannot verify the original decimal values. Review the saved data before resolving this draft.');
  }
  const expected = receipt.hash_version === 1 ? requestHash(Decimal.legacyCanonical(input)) : hash;
  if (receipt.request_hash !== expected) fail(409, 'MUTATION_ID_REUSED', 'This mutation ID was already used with different data.');
}

/** One revision stream per authenticated household. Triggers cover every JSON writer, including guests and older clients. */
class SyncStore {
  constructor(db, {requirePreconditions = false} = {}) {
    this.db = db;
    this.requirePreconditions = requirePreconditions;
    this.householdReset = null;
    this.validateReferences = () => {};
    this.validateCheckSharePreconditions = (_userId, guards) => {
      if (guards) fail(428, 'CHECK_SHARE_GUARD_UNSUPPORTED', 'Update the server before applying reviewed check claims.');
    };
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sync_revisions (
          user_id TEXT PRIMARY KEY,
          household_id TEXT NOT NULL UNIQUE,
          revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0 AND revision <= 9007199254740991)
        );
        CREATE TABLE IF NOT EXISTS sync_receipts (
          user_id TEXT NOT NULL,
          mutation_id TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          revision INTEGER NOT NULL,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          PRIMARY KEY(user_id, mutation_id)
        );
      `);
      if (!db.prepare('PRAGMA table_info(sync_receipts)').all().some(column => column.name === 'hash_version'))
        db.exec('ALTER TABLE sync_receipts ADD COLUMN hash_version INTEGER NOT NULL DEFAULT 1');
      db.prepare('INSERT OR IGNORE INTO app_settings (key,value) VALUES (?,?)').run('syncInstanceId', crypto.randomUUID());
      // Revisions are opaque monotonically increasing tokens, not counts of API calls.
      // A multi-row transaction may advance several times; readers only see its final revision.
      for (const table of ['user_state', 'monthly_data']) for (const operation of ['INSERT','UPDATE','DELETE']) {
        const row = operation === 'DELETE' ? 'OLD' : 'NEW';
        db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_${operation.toLowerCase()}
          AFTER ${operation} ON ${table} BEGIN
            INSERT INTO sync_revisions(user_id,household_id,revision)
            VALUES (${row}.user_id,lower(hex(randomblob(16))),1)
            ON CONFLICT(user_id) DO UPDATE SET revision=revision+1;
          END;`);
      }
    }).immediate();
    this.instanceId = db.prepare('SELECT value FROM app_settings WHERE key=?').get('syncInstanceId').value;
    this.ensure = db.prepare('INSERT OR IGNORE INTO sync_revisions(user_id,household_id,revision) VALUES (?,lower(hex(randomblob(16))),0)');
    this.readRevision = db.prepare('SELECT household_id,revision FROM sync_revisions WHERE user_id=?');
    this.readState = db.prepare('SELECT key,value FROM user_state WHERE user_id=? ORDER BY key');
    this.readMonths = db.prepare('SELECT month_key,data FROM monthly_data WHERE user_id=? ORDER BY month_key');
    this.setState = db.prepare('INSERT INTO user_state(user_id,key,value) VALUES (?,?,?) ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value,updated_at=unixepoch() WHERE value != excluded.value');
    this.setMonth = db.prepare('INSERT INTO monthly_data(user_id,month_key,data) VALUES (?,?,?) ON CONFLICT(user_id,month_key) DO UPDATE SET data=excluded.data,updated_at=unixepoch() WHERE data != excluded.data');
    this.deleteState = db.prepare('DELETE FROM user_state WHERE user_id=? AND key=?');
    this.deleteMonth = db.prepare('DELETE FROM monthly_data WHERE user_id=? AND month_key=?');
    this.receipt = db.prepare('SELECT request_hash,revision,hash_version FROM sync_receipts WHERE user_id=? AND mutation_id=?');
    this.saveReceipt = db.prepare('INSERT INTO sync_receipts(user_id,mutation_id,request_hash,revision,hash_version) VALUES (?,?,?,?,2)');
  }

  metadata(userId) {
    this.ensure.run(userId);
    const row = this.readRevision.get(userId);
    return {serverInstanceId:this.instanceId, householdId:row.household_id, revision:row.revision};
  }
  etag(metadata) { return `"bh1:${metadata.serverInstanceId}:${metadata.householdId}:${metadata.revision}"`; }
  snapshotInside(userId) {
    const state = Object.fromEntries(this.readState.all(userId).map(row => [row.key, Decimal.parse(row.value)]));
    const monthly = Object.fromEntries(this.readMonths.all(userId).map(row => [row.month_key, Decimal.parse(row.data)]));
    Data.state(state); Data.months(monthly);
    return {protocolVersion:1, decimalJSONProtocol:1, requiresDecimalClient:Decimal.legacyReceiptRisk({state,monthly}), userId, ...this.metadata(userId), state, monthly};
  }
  snapshot(userId) { return this.db.transaction(() => this.snapshotInside(userId)).immediate(); }

  /** Used by existing routes; check and write share a SQLite write transaction. */
  write(userId, ifMatch, operation, {decimalClient=false, input=null}={}) {
    return this.db.transaction(() => {
      const metadata = this.metadata(userId);
      if (!ifMatch && this.requirePreconditions) fail(428, 'PRECONDITION_REQUIRED', 'Refresh with a compatible client before saving.');
      if (ifMatch && ifMatch !== this.etag(metadata)) fail(409, 'REVISION_CONFLICT', 'The household changed. Your edits were not applied.');
      this.requireDecimalClient(userId, input, decimalClient);
      const value = operation();
      if (value && typeof value.then === 'function') throw new Error('Sync transactions must be synchronous');
      this.validateReferences(userId);
      return {value, metadata:this.metadata(userId)};
    }).immediate();
  }

  requireDecimalClient(userId, input, supported) {
    if (!supported && (Decimal.legacyReceiptRisk(input) || this.snapshotInside(userId).requiresDecimalClient))
      fail(428, 'DECIMAL_CLIENT_REQUIRED', 'Use a client with exact decimal support to save this household. Your server data has been kept.');
  }

  validateCommit(body) {
    if (!record(body)) fail(400, 'INVALID_COMMIT', 'Expected a sync commit object.');
    const allowed = new Set(['serverInstanceId','householdId','baseRevision','mutationId','state','monthly','deleteStateKeys','deleteMonths','checkSharePreconditions','decimalJSONProtocol','householdReset']);
    if (Object.keys(body).some(key => !allowed.has(key))) fail(400, 'INVALID_COMMIT', 'Unknown sync commit field.');
    if (Object.hasOwn(body,'decimalJSONProtocol') && body.decimalJSONProtocol !== 1) fail(400,'INVALID_COMMIT','Unsupported decimal protocol.');
    if (!identifier(body.serverInstanceId) || !identifier(body.householdId) || !identifier(body.mutationId) || body.mutationId.length < 16 ||
        !Number.isSafeInteger(body.baseRevision) || body.baseRevision < 0) fail(400, 'INVALID_COMMIT', 'Invalid sync identity, revision or mutation ID.');
    try { Data.state(body.state); Data.months(body.monthly); }
    catch (_) { fail(400, 'INVALID_COMMIT', 'Invalid household state or monthly data.'); }
    if (Object.hasOwn(body,'householdReset')) {
      if (!this.householdReset) fail(428,'RESET_UNSUPPORTED','Update this server before resetting a household.');
      this.householdReset.validateInput(body);
    }
    if (Object.hasOwn(body,'checkSharePreconditions')) {
      const guards = body.checkSharePreconditions;
      if (!Array.isArray(guards) || guards.length < 1 || guards.length > 100 || guards.some(guard =>
        !record(guard) || Object.keys(guard).length !== 3 || !['checkId','shareId','shareRevision'].every(key => Object.hasOwn(guard,key)) ||
        !identifier(guard.checkId) || !Number.isSafeInteger(guard.shareRevision) || guard.shareRevision < 0 ||
        !(guard.shareId === null || typeof guard.shareId === 'string' && /^[a-f0-9]{64}$/.test(guard.shareId))) ||
        new Set(guards.map(guard => guard.checkId)).size !== guards.length)
        fail(400, 'INVALID_COMMIT', 'Invalid check sharing preconditions.');
    }
    const deleteStateKeys = body.deleteStateKeys ?? []; const deleteMonths = body.deleteMonths ?? [];
    if (!Array.isArray(deleteStateKeys) || !Array.isArray(deleteMonths) ||
        deleteStateKeys.some(key => !identifier(key) || Object.hasOwn(body.state, key)) ||
        deleteMonths.some(key => !Data.monthKey(key) || Object.hasOwn(body.monthly, key)) ||
        new Set(deleteStateKeys).size !== deleteStateKeys.length || new Set(deleteMonths).size !== deleteMonths.length) {
      fail(400, 'INVALID_COMMIT', 'Invalid or overlapping deleted keys.');
    }
    return {...body, deleteStateKeys, deleteMonths};
  }

  commit(userId, body, {requireProtection=false, decimalClient=false}={}) {
    const input = this.validateCommit(body);
    const hash = requestHash(canonical(input));
    return this.db.transaction(() => {
      const metadata = this.metadata(userId);
      if (input.serverInstanceId !== metadata.serverInstanceId || input.householdId !== metadata.householdId) {
        fail(409, 'HOUSEHOLD_CHANGED', 'The server or signed-in household changed. Reconnect before saving.');
      }
      const receipt = this.receipt.get(userId, input.mutationId);
      if (receipt) {
        verifyReceipt(receipt, input, hash);
        return {...this.snapshotInside(userId), mutationId:input.mutationId, committedRevision:receipt.revision, replayed:true,
          ...(input.householdReset ? {householdReset:this.householdReset.receipt(userId,input.mutationId)} : {})};
      }
      // A persisted receipt acknowledges an earlier write even after protection
      // is disabled. Only new requests depend on the current protection policy.
      if (requireProtection && !this.requirePreconditions) fail(428, 'PROTECTION_DISABLED', 'Enable server revision protection before saving with this client.');
      if (input.baseRevision !== metadata.revision) fail(409, 'REVISION_CONFLICT', 'The household changed. Your edits were not applied.');
      this.requireDecimalClient(userId, input, decimalClient);
      // Shares advance independently of household JSON. Guard both streams while
      // holding the same write transaction, after exact-request receipt lookup.
      this.validateCheckSharePreconditions(userId,input.checkSharePreconditions);
      // Fail closed on corrupt persisted data before any overwrite, including unknown fields.
      const current = this.snapshotInside(userId);
      const reset = input.householdReset ? this.householdReset.prepare(userId,input,current) : null;
      if (input.state.trips && !reset && !input.restore) {
        require('./tripSharing').enforceOwnerTrips(current.state.trips, input.state.trips);
      }
      for (const [key,value] of Object.entries(input.state)) this.setState.run(userId,key,JSON.stringify(value));
      for (const [key,value] of Object.entries(input.monthly)) this.setMonth.run(userId,key,JSON.stringify(value));
      for (const key of input.deleteStateKeys) this.deleteState.run(userId,key);
      for (const key of input.deleteMonths) this.deleteMonth.run(userId,key);
      if (reset) this.householdReset.apply(userId,input,reset);
      this.validateReferences(userId);
      const snapshot = this.snapshotInside(userId);
      this.saveReceipt.run(userId,input.mutationId,hash,snapshot.revision);
      return {...snapshot, mutationId:input.mutationId, committedRevision:snapshot.revision, replayed:false,
        ...(reset ? {householdReset:this.householdReset.receipt(userId,input.mutationId)} : {})};
    }).immediate();
  }

  /** Read-only preflight of a complete replacement. The eventual commit still checks its revision. */
  validateRestore(userId, body, inspectFiles) {
    const input = this.validateCommit(body);
    if (input.householdReset) fail(400,'INVALID_RESTORE','Review household resets through the reset preview.');
    return this.db.transaction(() => {
      if (!this.requirePreconditions) fail(428, 'PROTECTION_DISABLED', 'Enable revision protection before restoring.');
      const current = this.snapshotInside(userId);
      if (input.serverInstanceId !== current.serverInstanceId || input.householdId !== current.householdId) {
        fail(409, 'HOUSEHOLD_CHANGED', 'The server or signed-in household changed.');
      }
      if (input.baseRevision !== current.revision) fail(409, 'REVISION_CONFLICT', 'The household changed. Review the restore again.');
      this.validateCheckSharePreconditions(userId,input.checkSharePreconditions);
      for (const [before, after, deleted] of [[current.state,input.state,input.deleteStateKeys], [current.monthly,input.monthly,input.deleteMonths]]) {
        if (Object.keys(before).some(key => !Object.hasOwn(after,key) && !deleted.includes(key))) {
          fail(400, 'INVALID_RESTORE', 'A restore must explicitly replace all household records and history.');
        }
      }
      return {protocolVersion:1, userId, serverInstanceId:current.serverInstanceId, householdId:current.householdId,
        baseRevision:current.revision, mutationId:input.mutationId, missing:inspectFiles(input.state)};
    }).immediate();
  }
}
module.exports = {SyncStore, SyncError, verifyReceipt};
