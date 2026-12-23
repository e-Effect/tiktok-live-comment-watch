import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {createSnapshotGuard,patchCommentRows} from '../public/viewer-updates.js';
import {createCommentUpdateGate} from '../public/comment-selection-search.js';
import {normalizeCollectorEvent} from '../lib/external-collector.js';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('replayed collector gifts have stable storage IDs without changing native message IDs', () => {
  const raw={event:'gift',collectorEventId:'durable-123',data:{giftId:'g',repeatCount:2,userId:'viewer'}};
  const a=normalizeCollectorEvent(raw),b=normalizeCollectorEvent(structuredClone(raw));
  assert.equal(a.data.msgId,b.data.msgId);
  assert.ok(a.data.msgId);
  assert.notEqual(a.data.msgId,normalizeCollectorEvent({...raw,collectorEventId:'durable-124'}).data.msgId);
  assert.equal(raw.data.msgId,undefined,'do not mutate the received packet');
  assert.equal(normalizeCollectorEvent({...raw,data:{...raw.data,msgId:'native-id'}}).data.msgId,'native-id');
});

test('a live update or a newer completed request invalidates an older snapshot', async () => {
  const guard=createSnapshotGuard();
  const oldRequest=guard.capture('session');
  await Promise.resolve();
  guard.changed('session');
  assert.equal(guard.isCurrent('session',oldRequest),false);
  assert.equal(guard.isCurrent('other',0),true);
  const newRequest=guard.capture('session');
  assert.equal(guard.isCurrent('session',newRequest),true);
  guard.changed('session');
  assert.equal(guard.isCurrent('session',newRequest),false);
});

test('new comments reuse existing DOM and preserve keyboard focus; changed badges update', t => {
  const dom=new JSDOM('<main></main>');t.after(()=>dom.window.close());
  const list=dom.window.document.querySelector('main');
  const render=c=>`<article class="comment" tabindex="0"><p>${c.text}</p><b>${c.rank||''}</b></article>`;
  const a={id:'a',text:'first'},b={id:'b',text:'second'},c={id:'c',text:'third'};
  patchCommentRows(list,[b,a],render,'empty');
  const oldA=list.children[1],oldB=list.children[0];oldA.focus();
  patchCommentRows(list,[c,b,a],render,'empty');
  assert.equal(list.children[1],oldB);assert.equal(list.children[2],oldA);
  assert.equal(dom.window.document.activeElement,oldA);
  patchCommentRows(list,[c,{...b,rank:'S'},a],render,'empty');
  assert.notEqual(list.children[1],oldB);assert.equal(list.children[1].querySelector('b').textContent,'S');
  assert.equal(list.children[2],oldA);
  patchCommentRows(list,[c,a],render,'empty');assert.equal(list.children.length,2);
  let paused=true;const gate=createCommentUpdateGate(()=>paused);
  gate.update(()=>patchCommentRows(list,[a],render,'empty'));assert.equal(list.children.length,2);
  paused=false;gate.flush();assert.equal(list.children[0],oldA);assert.equal(list.children.length,1);
  patchCommentRows(list,[],render,'empty');assert.equal(list.textContent,'empty');
  patchCommentRows(list,[a],render,'empty');assert.equal(list.children.length,1);assert.equal(list.textContent,'first');
});

test('the actual viewer boots and renders live comments with incremental updates', async t => {
  const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
  const dom=new JSDOM(html,{url:'https://viewer.test/',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  dom.window.fetch=async()=>({ok:true,json:async()=>({ok:true,sessions:0,provider:{},collector:{},database:{}})});
  const files=['listener-history-format.js','viewer-comment-history.js','comment-selection-search.js','viewer-updates.js','screenshot-records-panel.js','live-ai-assist.js','app.js'];
  const sources=await Promise.all(files.map(file=>readFile(new URL('../public/'+file,import.meta.url),'utf8')));
  const script=sources.map(source=>source.replace(/^import .*;\r?\n/gm,'').replace(/^export /gm,'')).join('\n');
  vm.runInContext(script+'\n globalThis.auditViewer={renderSnapshot,applyRealtimePayload,sessions};',dom.getInternalVMContext());
  const {renderSnapshot,applyRealtimePayload}=dom.window.auditViewer;
  const snapshot={id:'audit',username:'audit',status:'connected',startedAt:Date.now(),comments:[],gifts:[],shares:[],topUsers:[],visitors:[],viewerStats:{},heartMeStats:{},followStats:{}};
  renderSnapshot(snapshot);
  renderSnapshot({...snapshot,screenshotAlerts:[{kind:'screenshot',userId:'u',nickname:'Recorded',expiresAt:Date.now()+60000}]});
  assert.match(dom.window.document.querySelector('.screenshot-arrival-alert').textContent,/スクショ記録ID/);
  applyRealtimePayload('audit','comment',{comment:{id:'c1',userId:'u',nickname:'Listener',text:'<safe text>',at:Date.now(),screenshotRecorded:true,contributionRank:'S',creatorLeague:'A1'},summary:{commentCount:1}});
  await new Promise(resolve=>setTimeout(resolve,100));
  const comment=dom.window.document.querySelector('article.comment');
  assert.ok(comment);assert.equal(comment.querySelector('.comment-text').textContent,'<safe text>');
  assert.equal(comment.querySelector('safe'),null);
  assert.ok(comment.querySelector('.screenshot-record-badge'));
  assert.equal(comment.querySelector('.viewer-league').textContent,'リーグ A1');
  assert.equal(comment.querySelector('.viewer-rank').textContent,'S');
  applyRealtimePayload('audit','presence',{users:[{userId:'u',nickname:'Listener',contributionRank:'S',creatorLeague:''}]});
  await new Promise(resolve=>setTimeout(resolve,1050));
  const updated=dom.window.document.querySelector('article.comment');
  assert.equal(updated.querySelector('.viewer-league'),null);
  assert.equal(updated.querySelector('.viewer-rank').textContent,'S');
  const share={id:'c1',userId:'v',nickname:'花子',at:Date.now()+1000};
  for(let i=0;i<2;i++) applyRealtimePayload('audit','share',{share,summary:{shareCount:1}});
  await new Promise(resolve=>setTimeout(resolve,100));
  const rows=dom.window.document.querySelectorAll('#commentList article');
  assert.equal(rows.length,2);
  assert.match(rows[0].querySelector('.share-notice').textContent,/花子さんがシェアしました$/);
  assert.ok(rows[0].matches('[data-comment-history][data-user-id="v"]'));
  assert.ok(rows[0].querySelector('.time').textContent);
  assert.equal(rows[1],updated);
  assert.equal(dom.window.auditViewer.sessions.get('audit').snapshot.comments.length,1);
  assert.equal(dom.window.document.querySelector('#commentCount').textContent,'1');
  assert.equal(dom.window.document.querySelector('[data-panel="shares"]'),null);
  dom.window.localStorage.setItem('tiktok-listener-admin-key','test');
  dom.window.fetch=async(url,options)=>{
    assert.equal(url,'/api/listeners/viewer-marks');
    assert.equal(options.headers.Authorization,'Bearer test');
    return {ok:true,json:async()=>({items:[{id:'u',good:true,excluded:true}]})};
  };
  await vm.runInContext('refreshLedgerMarks()',dom.getInternalVMContext());
  const person={userId:'u',nickname:'Listener',at:Date.now(),firstSeenAt:Date.now(),id:'test',giftName:'Test'};
  dom.window.auditPerson=person;
  vm.runInContext('renderComments([auditPerson],[]); renderVisitorHistory([auditPerson]); renderGiftHistory([auditPerson]);',dom.getInternalVMContext());
  for(const selector of ['#commentList','.visitor-row','.gift-card']){
    const row=dom.window.document.querySelector(selector);
    assert.equal(row.querySelector('.ledger-good').getAttribute('aria-label'),'いい印象');
    assert.equal(row.querySelector('.ledger-good').textContent,'✓');
    assert.equal(row.querySelector('.ledger-good-name').textContent,'Listener');
    assert.equal(row.querySelector('.ledger-excluded').textContent,'対象外');
    assert.ok(row.querySelector('.event-avatar + .name .ledger-excluded svg'));
  }
  const originalTimer=dom.window.setTimeout;
  let retry, attempts=0;
  dom.window.setTimeout=(fn,ms,...args)=>{
    if(ms===3000){retry=fn;return 0;}
    return originalTimer(fn,ms,...args);
  };
  dom.window.fetch=async()=>{attempts++;return {ok:false,status:503};};
  await vm.runInContext('refreshLedgerMarks()',dom.getInternalVMContext());
  assert.ok(dom.window.document.querySelector('.ledger-good-name'));
  const retryOnce=retry;
  retry=null;
  await retryOnce();
  assert.equal(attempts,2);
  assert.equal(retry,null);
  dom.window.setTimeout=originalTimer;
  dom.window.localStorage.removeItem('tiktok-listener-admin-key');
  await vm.runInContext('refreshLedgerMarks()',dom.getInternalVMContext());
  assert.equal(dom.window.document.querySelector('.ledger-good,.ledger-excluded'),null);
  const status = dom.window.document.getElementById('receiptState');
  for (const [error, count, label] of [['MP-B20: reconnecting',3,'再接続中・印刷待ち 3件'],['PRINTER_ERROR',1,'印刷要確認・待ち 1件'],['',0,'印刷待ち 0件']]) {
    dom.window.auditReceipt = {checkedAt:new Date().toISOString(),reachable:true,printerReady:true,queueCount:count,lastPrintError:error};
    vm.runInContext('renderReceiptState(auditReceipt)',dom.getInternalVMContext());
    assert.equal(status.textContent,label);
  }
  dom.window.auditReceipt.unconfirmed=2;
  vm.runInContext('renderReceiptState(auditReceipt)',dom.getInternalVMContext());
  assert.equal(status.textContent,'印刷未確認 2件');
});
