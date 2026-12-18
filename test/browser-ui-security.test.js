'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const BHData = require('../public/data-contract');
const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('\ninit();'));

// Run the actual page handlers with synthetic data, without booting the app or contacting a server.
function page() {
  const calls = [], downloads = [], messages = [];
  const element = {addEventListener(){}, setAttribute(){}, querySelectorAll:()=>[], style:{}};
  class Session { hydrate(){} hide(){} }
  const ctx = vm.createContext({
    BHData, Headers, AbortController, Blob, structuredClone, setTimeout(){}, clearTimeout(){},
    URL:{createObjectURL:()=> 'blob:local', revokeObjectURL(){}},
    window:{addEventListener(){}},
    document:{...element, removeEventListener(){}, getElementById:id=>id==='bhModal'?null:element, querySelector:()=>element,
      createElement:()=>({click(){downloads.push(this.download);}})},
    RevisionClient:require('../public/revision-client'), SnapshotWriter:require('../public/persistence'),
    BillHiveCheckOwnerSession:Session, BillHiveCheckReviewSession:Session,
    BillHiveCheckRemovalSession:Session, BillHiveCheckReviewPage:{Page:Session,calculator(){}}, BillHiveCheckRemovalPage:Session,
    fetch:async (url,options={})=>{
      calls.push({url,options,headers:new Headers(options.headers)});
      return Response.json({error:'Account changed'}, {status:409});
    }
  });
  vm.runInContext(script,ctx);
  vm.runInContext("_currentUser='alice'; _loaded=true;",ctx);
  ctx.toast = msg=>messages.push(msg);
  return {ctx,calls,downloads,messages};
}

test('stale-tab actions send the loaded account and reject redirects on reads and writes', async()=>{
  const {ctx,calls,downloads}=page();
  ctx.showPrompt=(_,placeholder,callback)=>{ctx.create=callback;};
  await ctx.generateDeviceKey();
  await ctx.create('Test device');
  await ctx.loadDevices();
  await ctx.loadTripInvitesWeb('trip');
  await ctx.revokeTripInviteWeb('trip','member');
  ctx.flushPending=async()=>{};
  await ctx.exportData();
  ctx.reviewPaymentRequest=(_,send)=>send('dec');
  ctx.getPerson=()=>({name:'Test', email:'guest@example.test'});
  ctx.computePersonOwes=()=>({guest:{total:10,bills:[]}});
  ctx.monthLabelLong=String;
  await ctx.openPersonEmail('guest');
  assert.deepEqual(calls.map(c=>c.url),['/api/keys','/api/keys','/api/auth/settings','/api/trips/trip/invites',
    '/api/trips/trip/invite/member','/api/export','/api/email/send']);
  for(const {url,options,headers} of calls){
    assert.equal(headers.get('X-BillHive-User'),'alice',url);
    assert.equal(options.redirect,'error',url);
    assert.equal(options.mode,'same-origin',url);
  }
  assert.equal(calls[0].headers.get('Content-Type'),'application/json');
  assert.equal(JSON.parse(calls.at(-1).options.body).total,10);
  assert.deepEqual(downloads,[]);
});

test('a switched account stops further requests and late responses',async()=>{
  const {ctx,calls}=page();
  let finish,signal;
  ctx.fetch=(url,options)=>new Promise(resolve=>{finish=resolve;signal=options.signal;});
  const loading=ctx.loadTripInvitesWeb('trip');
  ctx.fetch=async url=>{calls.push(url);return Response.json({user:'bob'});};
  await assert.rejects(ctx.load(),/signed-in account changed/);
  assert.equal(signal.aborted,true);
  finish(Response.json([{memberId:'m',token:'stale'}]));
  await loading;
  assert.equal(ctx.inviteForMember('trip','m'),undefined);
  await ctx.loadDevices();
  assert.deepEqual(calls,['/api/health']);
});

test('legacy receipt and itinerary names cannot become markup or action arguments',()=>{
  const {ctx}=page();
  const names=['a";<b>sample</b>',"quote';name.pdf",'..','a/b','ok-file.pdf'];
  const entry={id:'entry',attachments:names.map(filename=>({filename}))};
  const trip={id:'trip',expenses:[entry],itinerary:[entry]};
  BHData.state({trips:{trips:[trip]}});
  for(const render of [ctx.renderTripExpenseAttachments,ctx.renderItineraryAttachments]){
    const markup=render(trip,entry);
    assert.doesNotMatch(markup,/<b>sample/);
    assert.match(markup,/&lt;b&gt;sample/);
    assert.equal(markup.match(/data-click=/g)?.length,2);
    assert.doesNotMatch(markup,/data-click="[^"]*ok-file/);
    assert.match(markup,/data-filename="ok-file.pdf"/);
  }
});

test('attachment downloads require a successful account-bound response',async()=>{
  const {ctx,calls,downloads}=page();
  await ctx.openTripExpenseAttachment('trip','expense','photo.jpg');
  assert.equal(calls[0].headers.get('X-BillHive-User'),'alice');
  assert.deepEqual(downloads,[]);
  ctx.fetch=async()=>new Response('synthetic',{headers:{'Content-Type':'application/octet-stream'}});
  await ctx.openItineraryAttachment('trip','event','ticket.pdf');
  assert.deepEqual(downloads,['ticket.pdf']);
});

test('initial load uses only the discovered user for both legacy reads and snapshots',async()=>{
  for (const syncProtocol of [0,1]) {
    const {ctx,calls}=page();
    vm.runInContext('_currentUser=null; _loaded=false;',ctx);
    ctx.fetch=async (url,options)=>{
      calls.push([url,new Headers(options.headers).get('X-BillHive-User')]);
      if(url==='/api/health') return Response.json({user:'bob',capabilities:{syncProtocol}});
      if(url==='/api/sync/snapshot') return Response.json({protocolVersion:1,userId:'bob',serverInstanceId:'host',
        householdId:'home',revision:0,state:{},monthly:{}});
      return Response.json({});
    };
    assert.equal(await ctx.load(),true);
    assert.deepEqual(calls,[['/api/health',null],...(syncProtocol ? [['/api/sync/snapshot','bob']] :
      [['/api/state','bob'],['/api/months','bob']])]);
  }
});

test('attachment actions pass the stored name as one value and ignore inherited handlers',()=>{
  const {ctx}=page();
  const html=ctx.renderItineraryAttachments({id:'t'},{id:'e',attachments:[{filename:'ticket.pdf'}]});
  const actions=[];
  const handlers=Object.create({inherited(){actions.push('unexpected');}});
  handlers.openItineraryAttachment=(...args)=>actions.push(args);
  const button={dataset:{filename:'ticket.pdf'}};
  ctx._runStmt(html.match(/data-click="([^"]+)"/)[1],button,{},handlers,'click');
  ctx._runStmt('inherited()',button,{},handlers,'click');
  assert.deepEqual(actions,[['t','e','ticket.pdf']]);
});
