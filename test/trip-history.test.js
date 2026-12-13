'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {guestFixture, guestBody, commit, commitBody, snapshot, request} = require('../test-support/trip-http');

test('owner roster edits freeze old shares, retain history and keep independent invitation access',async()=>{
  const f=await guestFixture();
  async function edit(change) {
    const owner=await snapshot(f.headers);
    change(owner.data.state.trips.trips[0]);
    return commit(commitBody(owner.data,{state:{trips:owner.data.state.trips}}),f.headers);
  }
  assert.equal((await edit(t=>t.members.push({id:'carol',name:'Carol'}))).status,200);
  const before=await f.read();
  assert.deepEqual(before.trip.expenses[0].splitBetweenIds,['host','guest']);
  const wrong=guestBody(before,{kind:'recordSettlement',settlement:{id:'wrong',fromMemberId:'host',toMemberId:'carol',amount:1}});
  assert.equal((await f.send(wrong)).status,403);
  const changed=structuredClone(before.trip);changed.notes='Do not publish';changed.members.pop();
  const legacy=await request(f.prefix+'/trip',{headers:{}});
  const put=trip=>request(f.prefix+'/trip',{method:'PUT',headers:{'If-Match':legacy.headers.get('etag')},body:{base:before.trip,trip}});
  assert.equal((await put(changed)).status,403);
  assert.deepEqual(await f.read(),before);
  assert.equal((await edit(t=>t.members[1].retired=true)).status,200);
  assert.equal((await edit(t=>t.members=t.members.filter(m=>m.id!=='guest'))).status,409);
  const retired=await f.read();
  assert.equal(retired.trip.members[1].retired,true);
  const pay=guestBody(retired,{kind:'recordSettlement',settlement:{id:'transfer',fromMemberId:'host',toMemberId:'guest',amount:7}});
  assert.equal((await f.send(pay)).status,200);
  assert.equal((await (await f.send(pay)).json()).replayed,true);
  assert.equal((await edit(t=>t.isArchived=true)).status,200);
  assert.equal((await f.read()).trip.isArchived,true);
  assert.equal((await edit(t=>t.notes='blocked while archived')).status,409);
  assert.equal((await f.send(guestBody(await f.read(),{...pay.operation,settlement:{...pay.operation.settlement,id:'extra'}}))).status,409);
  assert.equal((await edit(t=>t.isArchived=false)).status,200);
  assert.equal((await f.read()).trip.isArchived,false);
  assert.equal((await edit(t=>t.isArchived=true)).status,200);
  assert.equal((await request('/api/trips/guest-trip/invite/guest',{method:'DELETE',headers:f.headers})).status,200);
  assert.equal((await edit(t=>t.isArchived=false)).status,200);
  assert.equal((await request(f.prefix+'/sync/snapshot',{headers:{}})).status,410);
});

test('expense actor, concurrent duplicate review, owner replacement and exact retry share one ledger',async()=>{
  const f=await guestFixture();
  const first=await f.read();
  const edited={id:'expense',name:'Train fare',amount:20,paidByAmounts:{host:20},splitBetweenIds:['host','guest']};
  assert.equal((await f.send(guestBody(first,{kind:'upsertExpense',expense:edited}))).status,200);
  const baseline=await f.read();
  assert.equal(baseline.trip.expenses[0].editedByMemberId,'guest');
  assert.deepEqual(baseline.trip.expenses[0].paidByAmounts,{host:20});
  const payment=id=>({id,fromMemberId:'guest',toMemberId:'host',amount:10});
  const post=(snap,id,extra={})=>f.send(guestBody(snap,{kind:'recordSettlement',settlement:{...payment(id),...extra}}));
  const statuses=await Promise.all(['one','two'].map(async id=>(await post(baseline,id)).status));
  assert.deepEqual(statuses.sort(),[200,409]);
  const paid=await f.read(),original=paid.trip.settlements[0];
  const denied=await post(paid,'independent');
  assert.equal((await denied.json()).code,'SETTLEMENT_REVIEW_REQUIRED');
  assert.equal((await f.read()).trip.settlements.length,1);
  assert.equal((await post(paid,'independent',{distinctFromId:original.id})).status,200);
  const current=await snapshot(f.headers);
  const ledger=current.data.state.trips.trips[0].settlements;
  ledger[0].voidedById='replacement';
  const write=()=>commitBody(current.data,{state:{trips:current.data.state.trips}});
  assert.equal((await commit(write(),f.headers)).status,409);
  assert.equal((await f.read()).trip.settlements[0].voidedById,undefined);
  ledger.push({...payment('replacement'),replacesId:original.id,amount:8});
  const replacement=write();
  assert.equal((await commit(replacement,f.headers)).status,200);
  assert.equal((await (await commit(replacement,f.headers)).json()).replayed,true);
  const final=(await f.read()).trip.settlements;
  assert.equal(final.length,3);
  assert.equal(final.filter(s=>!s.voidedById).reduce((sum,t)=>sum+t.amount,0),18);
  assert.equal(final[2].replacesId,original.id);
});

test('older full saves preserve settlement and editor identity when editing unrelated details',async()=>{
  const f=await guestFixture(), snap=await f.read();
  const settlement={id:'paid',fromMemberId:'guest',toMemberId:'host',amount:10};
  assert.equal((await f.send(guestBody(snap,{kind:'recordSettlement',settlement}))).status,200);
  const before=await f.read();
  const legacy=await request(f.prefix+'/trip',{headers:{}});
  const edited=structuredClone(before.trip);edited.notes='Late checkout';
  const result=await request(f.prefix+'/trip',{method:'PUT',headers:{'If-Match':legacy.headers.get('etag')},body:{base:before.trip,trip:edited}});
  assert.equal(result.status,200);
  const after=await f.read();
  assert.deepEqual(after.trip.settlements,before.trip.settlements);
  assert.deepEqual(after.trip.expenses,before.trip.expenses);
  assert.equal(after.trip.notes,'Late checkout');
});

test('web review cancels cleanly, counts only replacements and keeps one-cent balances',()=>{
  const page=require('node:fs').readFileSync(require('node:path').join(__dirname,'../index.html'),'utf8');
  const slice=(start,end)=>page.slice(page.indexOf('function '+start+'('),page.indexOf(end,page.indexOf('function '+start+'(')));
  const members=['a','b','c'].map(id=>({id,name:id}));
  const trip={id:'t',currency:'USD',members,expenses:[{amount:120,paidByAmounts:{a:120},splitBetweenIds:['a','b']}],settlements:[]};
  let confirm, id=0;
  const scope={BHBillMath:require('../public/bill-math'),asList:v=>v||[],asNumber:Number,fmtCurrencyFor:String,
    findTrip:()=>trip,uid:()=>String(++id),renderTrips(){},save(){},shortDate:String,showConfirm:(_,cb)=>confirm=cb};
  require('node:vm').runInNewContext(slice('tripMembers','const EXPENSE_CATEGORIES')+slice('recordTripSettlementWeb','function removeTripSettlement('),scope);
  assert.equal(scope.tripMemberBalance(trip,'b'),-60);
  assert.equal(scope.tripMemberBalance(trip,'c'),0);
  const pay=(amount,original)=>scope.recordTripSettlementWeb('t','b','a',amount,original);
  pay(10);pay(10);confirm(false);
  assert.equal(trip.settlements.length,1);
  pay(10);confirm(true);
  assert.equal(trip.settlements[1].distinctFromId,'1');
  pay(49.99,'1');
  assert.equal(scope.tripMemberBalance(trip,'b'),-0.01);
  assert.equal(scope.tripSuggestedSettlements(trip)[0].amount,0.01);
  trip.expenses=[{amount:10,paidByAmounts:{a:10}}];trip.settlements=[];
  assert.equal(scope.tripMemberShare(trip,'a'),3.34);
  assert.equal(scope.tripMemberShare(trip,'b'),3.33);
  assert.equal(scope.tripMemberShare(trip,'c'),3.33);
});

test('pinning a legacy split in native ID order preserves the participants and editor',()=>{
  const {enforceLedger}=require('../tripSharing');
  const original={members:[{id:'host',name:'Alice'},{id:'guest',name:'Bob'}],expenses:[
    {id:'stay',amount:120,paidByAmounts:{host:120},splitBetweenIds:[],editedByMemberId:'guest'}]};
  const next=structuredClone(original);
  next.members.push({id:'new',name:'Carol'});
  next.expenses[0].splitBetweenIds=['guest','host'];
  enforceLedger(original,next);
  assert.equal(next.expenses[0].editedByMemberId,'guest');
  next.expenses[0].splitBetweenIds=['host','new'];
  assert.throws(()=>enforceLedger(original,next),{code:'MEMBER_HISTORY'});
});
