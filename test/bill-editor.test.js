'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const math = require('../public/bill-math');
const {owes} = require('../bills-invite-money');
const page = fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
function functions(start, end) {
  const a = page.indexOf('function '+start+'(');
  const b = page.indexOf('function '+end+'(', a);
  assert.ok(a >= 0 && b > a);
  return page.slice(a,b);
}
function fixture() {
  const S = {people:[{id:'me'},{id:'guest',name:'Guest'}],bills:[
    {id:'water',name:'Water',paidById:'me',splitType:'pct',lines:[
      {id:'a',personId:'me',value:50},{id:'b',personId:'guest',value:50}]}]};
  const month = {totals:{water:100.01},amounts:{}};
  const scope = vm.createContext({S,BHBillMath:math,_currFmt:new Intl.NumberFormat('en',{style:'currency',currency:'USD'}),
    getMonthData:()=>month, refreshBillBody(){},recalcAll(){},save(){},updateBillComputedDisplays(){},toast(){}});
  vm.runInContext(functions('getBillTotalForMonth','renderTrendsBillView')+functions('getBillTotal','ensureChecklistMonth')+
    functions('updateLinePct','updateLineCoveredBy')+functions('removeLine','removeBill'),scope);
  return {scope,bill:S.bills[0],month};
}
test('percentage edits keep the bill total, even while the user is editing the other lines',()=>{
  const {scope,bill,month} = fixture();
  scope.updateLinePct('water','a','75');
  assert.equal(month.totals.water,100.01);
  assert.deepEqual(bill.lines.map(line=>line.value),[75,50]);
  assert.match(math.shareHint(bill.lines),/125%/);
  scope.updateLinePct('water','b','25');
  assert.equal(math.shareHint(bill.lines),'');
  assert.deepEqual({...scope.computeBillSplit(bill)},{me:75.01,guest:25});
});
test('a single line receives the total and the last line cannot disappear',()=>{
  const {scope,bill}=fixture();
  bill.remainderLineId='a';
  scope.removeLine('water','a');
  scope.removeLine('water','b');
  assert.equal(bill.lines.length,1);
  assert.equal(bill.remainderLineId,'b');
  assert.equal(scope.computeBillSplit(bill).guest,100.01);
  assert.match(math.shareHint(bill.lines),/50%/);
});
test('currency rounding, zero weights and even splits follow the same rule as invites',()=>{
  for (const [total, weights, currency, expected] of [
    [100.01,[50,50],'USD',[50,50.01]], [1,[0,0,0],'USD',[0.33,0.33,0.34]],
    [10,[33.33,33.33,33.34],'USD',[3.33,3.33,3.34]], [1.005,[100],'USD',[1.01]],
    [5,[50,50],'JPY',[2,3]], [0.003,[1,1],'KWD',[0.002,0.001]], [1,[20,10],'USD',[0.67,0.33]]
  ]) {
    const lines = weights.map((value,i)=>({id:'line'+i,personId:'member'+i,value}));
    const digits = new Intl.NumberFormat('en',{style:'currency',currency}).resolvedOptions().maximumFractionDigits;
    const amounts = math.percentages(lines,total,digits);
    assert.deepEqual(amounts,expected);
    const result=owes([], [{id:'rent',lines,splitType:'pct'}], {totals:{rent:total}},currency);
    assert.deepEqual(lines.map(line=>result[line.personId]?.total || 0),amounts);
  }
});
test('covered lines, other payers and payment direction agree with the invite service',()=>{
  const {scope,bill,month}=fixture();
  for (const payer of ['guest','me']) {
    bill.paidById=payer;
    for (const covered of [null,'guest']) {
      bill.lines[0].coveredById=covered;
      assert.equal(scope.computePersonOwes().guest.total,owes(scope.S.people,[bill],month,'USD').guest?.total ?? 0);
    }
  }
});
test('fixed splits recover a stale remainder and keep explicit zero totals',()=>{
  const {scope,bill,month}=fixture();
  bill.splitType='fixed';bill.remainderLineId='old';month.amounts.water={a:5,b:30};
  assert.equal(scope.computeBillSplit(bill).me,70.01);
  delete month.totals.water;
  assert.equal(scope.getBillTotal('water'),30);
  month.totals.water=0;
  assert.equal(scope.getBillTotal('water'),0);
  assert.equal(scope.computeBillSplit(bill).me,0);
});
test('calendar days span year boundaries and clamp end-of-month dates',()=>{
  const now=new Date(2026,11,30,22);
  assert.deepEqual(math.dueDate('2027-01',1,now),{day:1,urgency:'soon'});
  assert.equal(math.dueDate('2026-11',31,now).urgency,'overdue');
  assert.equal(math.dueDate('2027-02',31,now).day,28);
  assert.equal(math.dueDate('2028-02',31,now).day,29);
  assert.equal(math.dueDate('2027-13',1,now),null);
});
test('opening a payment site and enabling auto-pay are not receipts',()=>{
  assert.doesNotMatch(functions('renderSendCards','buildChecklistDefs'),/markCheck\(/);
  const scope=vm.createContext({BHBillMath:math,S:{bills:[{id:'b',autoPay:true}],checklist:{'2026-02':{}}},
    monthKey:()=>'2026-02',ordinal:day=>day+'th'});
  vm.runInContext(functions('dueUrgency','togglePayReceived'),scope);
  assert.match(scope.dueBadgeHtml(31,'b'),/Auto-pay · 28th/);
  scope.S.checklist['2026-02'].pay_b=true;
  assert.match(scope.dueBadgeHtml(31,'b'),/Paid/);
});

test('opening a month leaves its saved history intact and does not create an empty month', () => {
  const month = {totals:{water:48}, _owes:{guest:8}, _myTotal:40};
  const ctx = vm.createContext({S:{monthly:{saved:month}}, monthKey:()=>'empty',
    saveMonthSnapshot(){assert.fail('a read must not write a snapshot');},
    renderSummary(){}, renderSendPay(){}, updateTabBadge(){}, autoFillPreservedBills(){},
    renderBills(){ctx.recalcAll(false);}});
  ctx.S.bills=[{id:'water'}];
  vm.runInContext(functions('getMonthData','getBillTotal')+
    functions('recalcAll','saveMonthSnapshot')+functions('onMonthChange','autoFillPreservedBills'),ctx);
  ctx.onMonthChange();
  assert.equal(Object.keys(ctx.getMonthData().totals).length,0);
  assert.ok(!Object.hasOwn(ctx.S.monthly,'empty'));
  ctx.monthKey=()=>'saved';
  ctx.onMonthChange();
  assert.equal(ctx.getMonthData().totals.water,48);
  assert.deepEqual(month,{totals:{water:48}, _owes:{guest:8}, _myTotal:40});
});

test('request review rejects a paid balance, a cancellation, and a stale amount', () => {
  let decision, calls=0, total=35, paid=false;
  const ctx=vm.createContext({S:{requestDates:{dec:{guest:'2026-12-10'}}},monthKey:()=>'dec',
    getPerson:()=>({name:'Alex'}), computePersonOwes:()=>({guest:{total}}),
    getResolvedCurrency:()=>'USD', isPaymentReceived:()=>paid, fmtCurrency:String, toast(){},
    showConfirm:(_,callback)=>{decision=callback;}});
  vm.runInContext(functions('reviewPaymentRequest','openPersonEmail'),ctx);
  const act=()=>ctx.reviewPaymentRequest('guest',()=>calls++);
  act();decision(false);assert.equal(calls,0);
  act();total=10;decision(true);assert.equal(calls,0);
  act();decision(true);assert.equal(calls,1);
  paid=true;act();assert.equal(calls,1);
  paid=false;total=-10;act();assert.equal(calls,1);
});

test('email sends no recipient payment handle and records the reviewed month only on success', async () => {
  let payload, key='dec', recorded=[], opened=false, decision;
  const ctx=vm.createContext({API:'/api',monthKey:()=>key,monthLabelLong:String,
    getPerson:()=>({name:'Alex',email:'alex@example.test',payMethod:'paypal',payId:'GuestHandle'}),
    document:{querySelectorAll:()=>[]},computePersonOwes:()=>({guest:{total:10,bills:[]}}),
    getResolvedCurrency:()=>'USD',isPaymentReceived:()=>false,toast(){},
    markCheck:(_,k)=>recorded.push(k),recordPaymentRequest:(_,k)=>recorded.push(k),
    fetch:async (_,opts)=>{payload=JSON.parse(opts.body);key='jan';return {ok:true,json:async()=>({})};},
    window:{open(){opened=true;}},showConfirm:(_,callback)=>{decision=callback;},buildPersonEmail:()=>''});
  vm.runInContext('async '+functions('sendPersonSummary','copyPersonEmail')+functions('confirmRequestSent','requestPayment'),ctx);
  await ctx.sendPersonSummary('guest','dec');
  assert.equal(payload.payMethod,'none');assert.equal(payload.payId,undefined);
  assert.deepEqual(recorded,['dec','dec']);
  recorded=[];
  ctx.fetch=async()=>({ok:false,json:async()=>({error:'No email provider configured'})});
  await ctx.sendPersonSummary('guest','jan');
  assert.ok(opened);assert.deepEqual(recorded,[]);
  decision(false);assert.deepEqual(recorded,[]);
});

test('checklist treats synchronized labels as text and exposes check state to keyboard users', () => {
  const previous={dataset:{itemId:'rent'}};
  let restored=false;
  const el={
    contains:node=>node===previous,
    querySelectorAll:()=>[
      {dataset:{itemId:'other'},focus(){assert.fail('focus moved to a different bill');}},
      {dataset:{itemId:'rent'},focus(){restored=true;}}
    ]
  };
  const ctx=vm.createContext({S:{checklist:{dec:{rent:true}}},monthKey:()=>'dec',
    document:{getElementById:()=>el},buildChecklistDefs:()=>[{id:'rent',label:'Rent <June> & utilities',meta:'Pay'}]});
  vm.runInContext(functions('esc','safeWebUrl')+functions('renderChecklist','toggleCheck'),ctx);
  ctx.renderChecklist();
  assert.match(el.innerHTML,/Rent &lt;June&gt; &amp; utilities/);
  assert.match(el.innerHTML,/<button[^>]*aria-pressed="true"/);
  ctx.document.activeElement=previous;
  ctx.renderChecklist();
  assert.equal(restored,true);
});

test('shared household fixtures exercise owner and guest balances at and after cutover',()=>{
  for(const item of require('./fixtures/household-bills.json')) {
    const {scope,month,bill}=fixture();
    const people=['me','alice','bob'];
    scope.S.people=people.map(id=>({id,name:id}));
    bill.lines=item.values.map((value,n)=>({id:'l'+n,personId:people[n],value,coveredById:item.cover&&n===1?'bob':null}));
    bill.splitType=item.fixed?'fixed':'pct';
    bill.remainderLineId='l1';
    bill.paidById=item.payer;
    month.totals.water=item.total;
    if(item.fixed) month.amounts.water={l0:item.values[0]};
    scope.S.settings={billCalculationCutover:'2027-01'};
    scope._currFmt=new Intl.NumberFormat('en',{style:'currency',currency:item.currency});
    const scale=10**scope.currencyDigits();
    for(const key of ['2027-01','2027-02']){
      scope.S.monthly={[key]:month}; scope.monthKey=()=>key;
      const guest=owes(scope.S.people,[bill],month,item.currency,scope.S.settings,key);
      const split=scope.computeBillSplit(bill);
      const owner=scope.computePersonOwes();
      assert.deepEqual(item.allocation.map((_,n)=>Math.round(split[people[n]]*scale)),item.allocation,item.name);
      for(const source of [owner,guest])assert.deepEqual(people.slice(1).map(id=>Math.round((source[id]?.total||0)*scale)),item.balances,item.name);
    }
  }
});

test('a historical snapshot and amountless receipt survive the household cutover',()=>{
  const {scope,bill,month}=fixture();
  month.totals.water=1800;
  month.payReceived={guest:true};
  month._owes={guest:599.94};
  scope.S.settings={billCalculationCutover:'2027-01'};
  scope.S.monthly={'2026-12':month};
  scope.monthKey=()=>'2026-12';
  const initial=JSON.stringify(month);
  assert.equal(scope.computePersonOwes().guest.total,599.94);
  assert.equal(owes(scope.S.people,[bill],month,'USD',scope.S.settings,'2026-12').guest.total,599.94);
  assert.equal(owes(scope.S.people,[bill],month,'USD',scope.S.settings,'2027-01').guest.total,900);
  assert.equal(JSON.stringify(month),initial);
  assert.deepEqual(math.legacyPercentages([{value:33.33},{value:33.33},{value:33.34}],1800,2),[599.94,599.94,600.12]);
});
