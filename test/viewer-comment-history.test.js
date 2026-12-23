import test from 'node:test';
import assert from 'node:assert/strict';
import {historyUrl,setupCommentHistory,tiktokProfileUrl} from '../public/viewer-comment-history.js';
test('history URL requests forty comments scoped to streamer',()=>{
 const u=new URL(historyUrl('id/one','host'),'https://example.com');
 assert.equal(u.pathname,'/api/listeners/id%2Fone/history');assert.equal(u.searchParams.get('limit'),'40');assert.equal(u.searchParams.get('username'),'host');
 assert.equal(u.searchParams.get('includeVisits'),'1');
});
test('no background fetch, click loads authenticated history safely, capped at forty',async()=>{
 const previous={document:globalThis.document,window:globalThis.window,localStorage:globalThis.localStorage,fetch:globalThis.fetch};
 function node(){return {handlers:{},children:[],value:'',open:false,dataset:{},removeAttribute(k){delete this[k];},addEventListener(k,fn){this.handlers[k]=fn;},replaceChildren(){this.children=[];},append(...v){this.children.push(...v);},showModal(){this.open=true;},close(){this.open=false;this.handlers.close?.();},focus(){}};}
 const nodes=new Map(),list=node();let calls=0;
 try {
 globalThis.document={getElementById(id){if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);},createElement:node};
 globalThis.window={getSelection:()=>({toString:()=>''})};globalThis.localStorage={getItem:()=> 'test-key',setItem(){}};
 globalThis.fetch=async(url,options)=>{calls++;assert.equal(options.headers.Authorization,'Bearer test-key');assert.match(url,/limit=40/);return {ok:true,json:async()=>({
  items:Array.from({length:42},(_,index)=>({at:'2026-09-21T00:00:00Z',text:index===0?'<img onerror=bad>':`コメント${index+1}`})),
  recentVisits:Array.from({length:6},(_,i)=>i===0?{enteredAt:'2026-11-03T10:00:00Z',observedStayMs:125000}:{firstSeenAt:'2026-11-02T10:00:00Z',observedStayMs:null})
 })};};
 setupCommentHistory(list,()=>({username:'host'}));assert.equal(calls,0);
 list.handlers.click({target:{closest:selector=>selector.startsWith('[data-')?{dataset:{userId:'user',userName:'名前',uniqueId:'test.viewer'}}:null}});
 await new Promise(r=>setImmediate(r));
 assert.equal(calls,1);assert.equal(nodes.get('viewerCommentHistoryItems').children.length,40);
 assert.equal(nodes.get('viewerCommentHistoryItems').children[0].children[1].textContent,'<img onerror=bad>');
 assert.equal(nodes.get('viewerCommentHistoryItems').children[39].children[1].textContent,'コメント40');
 assert.match(nodes.get('viewerCommentHistoryStatus').textContent,/最新40件/);
 assert.match(nodes.get('viewerCommentHistoryTitle').textContent,/名前/);
 assert.equal(nodes.get('viewerCommentHistoryProfile').href,'https://www.tiktok.com/@test.viewer');
 const visits=nodes.get('viewerRecentVisitsItems').children;
 assert.equal(visits.length,5);
 assert.match(visits[0].children[0].textContent,/入室通知.*19:00:00/);
 assert.equal(visits[0].children[1].textContent,'推定視聴 約2分5秒');
 assert.match(visits[1].children[0].textContent,/初回検知/);
 assert.equal(visits[1].children[1].textContent,'視聴時間 未計測');
 nodes.get('viewerCommentHistoryClose').handlers.click();assert.equal(nodes.get('viewerCommentHistory').open,false);
 } finally {Object.assign(globalThis,previous);}
});

test('profile links use handles only and cannot become arbitrary URLs',()=>{
 assert.equal(tiktokProfileUrl(' @a.b_123 '),'https://www.tiktok.com/@a.b_123');
 for(const value of ['', 'unknown', 'javascript:alert(1)', 'https://other.test', '../other', 'a/b', 'a" onclick="bad', '表示名']) assert.equal(tiktokProfileUrl(value),'');
});

function harness(t,fetcher,sessionId) {
 const previous={document:globalThis.document,window:globalThis.window,localStorage:globalThis.localStorage,fetch:globalThis.fetch};
 const node=()=>({handlers:{},children:[],value:'',open:false,dataset:{},removeAttribute(k){delete this[k];},addEventListener(k,fn){this.handlers[k]=fn;},replaceChildren(){this.children=[];},append(...v){this.children.push(...v);},showModal(){this.open=true;},close(){this.open=false;this.handlers.close?.();},focus(){}});
 const nodes=new Map(),roots=[node(),node(),node(),node()];let selection='',preview=false;
 globalThis.document={getElementById(id){if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);},createElement:node};
 globalThis.window={getSelection:()=>({toString:()=>selection})};globalThis.localStorage={getItem:()=> 'test-key',setItem(){}};globalThis.fetch=fetcher;
 t.after(()=>Object.assign(globalThis,previous));
 setupCommentHistory(roots,()=>({username:'host',preview,sessionId}));
 const row=(userId,uniqueId='')=>({dataset:{userId,userName:userId,uniqueId},closest(selector){return selector.startsWith('[data-')?this:null;}});
 return {nodes,roots,row,select:v=>selection=v,preview:v=>preview=v};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('comments display before visits; late visits never replace another listener',async t=>{
 let finish;
 const h=harness(t,async url=>{
   if(url.includes('recentOnly=1'))return new Promise(resolve=>{finish=resolve;});
   return {ok:true,json:async()=>({items:[{at:1,text:'先に表示'}],visitsDeferred:url.includes('/first/'),recentVisits:[]})};
 });
 h.roots[0].handlers.click({target:h.row('first','first')});
 await tick();
 assert.equal(h.nodes.get('viewerCommentHistoryItems').children[0].children[1].textContent,'先に表示');
 h.roots[0].handlers.click({target:h.row('second','second')});
 await tick();
 finish({ok:true,json:async()=>({recentVisits:[{firstSeenAt:1}]})});
 await tick();
 assert.equal(h.nodes.get('viewerRecentVisitsItems').children.length,0);
});
test('quick flags load existing marks and patch only the selected field',async t=>{
 const writes=[];
 const h=harness(t,async(url,opts)=>{
   if(opts.method==='PATCH'){
     assert.equal(url,'/api/listeners/test');assert.equal(opts.headers.Authorization,'Bearer test-key');
     writes.push(JSON.parse(opts.body));return {ok:true,json:async()=>({goodImpression:true,needsAttention:true})};
   }
   return {ok:true,json:async()=>({items:[],flags:{goodImpression:true,needsAttention:false}})};
 });
 h.roots[0].handlers.click({target:h.row('test','test')});await tick();
 assert.equal(h.nodes.get('viewerGood').checked,true);
 const control=h.nodes.get('viewerAttention');assert.equal(control.checked,false);
 control.checked=true;await control.handlers.change();
 assert.deepEqual(writes,[{needsAttention:true}]);assert.equal(control.disabled,false);
 assert.equal(h.nodes.get('viewerFlagStatus').textContent,'保存済み');
 h.preview(true);h.roots[0].handlers.click({target:h.row('preview','test')});
 assert.equal(h.nodes.get('viewerFlags').hidden,true);
});
test('performance answers appear separately with JST date and clear on the next listener',async t=>{
 const h=harness(t,async url=>({ok:true,json:async()=>({items:[],performanceAnswers:url.includes('/one/history')
   ?[{at:'2026-10-25T20:05:00Z',summary:'年上で優しい人'}]:[]})}));
 h.roots[1].handlers.click({target:h.row('one','known')});await tick();
 assert.equal(h.nodes.get('viewerPerformanceAnswers').hidden,false);
 const line=h.nodes.get('viewerPerformanceAnswerList').children[0];
 assert.match(line.children[0].textContent,/2026\/10\/26/);
 assert.equal(line.children.at(-1),'年上で優しい人');
 h.roots[2].handlers.click({target:h.row('two','known')});await tick();
 assert.equal(h.nodes.get('viewerPerformanceAnswers').hidden,true);
 assert.equal(h.nodes.get('viewerPerformanceAnswerList').children.length,0);
});
test('previous note loads after history and late answers cannot replace the next listener',async t=>{
 const finish=[];
 const h=harness(t,async(url,opts)=>{
   if(url.includes('/history?'))return {ok:true,json:async()=>({items:[{at:1,text:'履歴'}]})};
   assert.equal(url,'/api/listeners/previous-comment-note');
   const {userId,sessionId}=JSON.parse(opts.body);assert.equal(sessionId,'session');
   return new Promise(resolve=>finish.push(()=>resolve({ok:true,json:async()=>({at:'2026-11-10',note:userId})})));
 },'session');
 for(const id of ['first','second']){
   h.roots[0].handlers.click({target:h.row(id,'known')});await tick();
   assert.equal(h.nodes.get('viewerCommentHistoryItems').children.length,1);
 }
 finish[1]();await tick();finish[0]();await tick();
 assert.equal(h.nodes.get('viewerPreviousText').textContent,'second');
});
test('all four lists open history by click or keyboard, but selection and nested controls do not',async t=>{
 const calls=[];const h=harness(t,async(url)=>{calls.push(url);return {ok:true,json:async()=>({items:[]})};});
 for(const [i,root] of h.roots.entries()){
  root.handlers.click({target:h.row('user'+i,'known')});await tick();
  assert.match(calls.at(-1),new RegExp('/user'+i+'/history'));
 }
 assert.equal(calls.length,4);
 h.select('選択した文字');h.roots[0].handlers.click({target:h.row('skip','known')});h.select('');
 h.roots[0].handlers.click({target:{closest:()=>({tagName:'A'})}});
 assert.equal(calls.length,4);
 let prevented=0;
 for(const key of ['Enter',' ']){h.roots[1].handlers.keydown({key,target:h.row('key','known'),preventDefault(){prevented++;}});await tick();}
 assert.equal(prevented,2);assert.equal(calls.length,6);
 h.roots[1].handlers.keydown({key:' ',repeat:true,target:h.row('key','known')});
 assert.equal(calls.length,6);
});
test('missing handle resolves from saved profile without blocking comment history',async t=>{
 const h=harness(t,async(url,options)=>{
  assert.equal(options.headers.Authorization,'Bearer test-key');
  return {ok:true,json:async()=>url.includes('/history?')?{items:[{at:1,text:'履歴'}]}:{listener:{uniqueId:'saved.handle'}}};
 });
 h.roots[2].handlers.click({target:h.row('123456')});await tick();
 assert.equal(h.nodes.get('viewerCommentHistoryProfile').href,'https://www.tiktok.com/@saved.handle');
 assert.equal(h.nodes.get('viewerCommentHistoryItems').children.length,1);
});
test('late profile responses cannot replace a different listener, and preview makes no requests',async t=>{
 let finish,calls=0;
 const h=harness(t,async url=>{
  calls++;
  if(!url.includes('/history?'))return new Promise(resolve=>{finish=()=>resolve({ok:true,json:async()=>({listener:{uniqueId:'old.handle'}})});});
  return {ok:true,json:async()=>({items:[]})};
 });
 h.roots[0].handlers.click({target:h.row('old')});await tick();
 h.roots[1].handlers.click({target:h.row('new','new.handle')});finish();await tick();
 assert.equal(h.nodes.get('viewerCommentHistoryProfile').href,'https://www.tiktok.com/@new.handle');
 const previousCalls=calls;h.preview(true);h.roots[2].handlers.click({target:h.row('demo','fake.handle')});await tick();
 assert.equal(calls,previousCalls);assert.equal(h.nodes.get('viewerCommentHistoryProfile').hidden,true);
 assert.equal(h.nodes.get('viewerCommentHistoryProfile').href,undefined);
});
test('unknown profile is never guessed from a numeric user ID and does not hide comments',async t=>{
 const h=harness(t,async url=>({ok:url.includes('/history?'),json:async()=>({items:[]})}));
 h.roots[2].handlers.click({target:h.row('987654321')});await tick();
 assert.equal(h.nodes.get('viewerCommentHistoryProfile').hidden,true);
 assert.equal(h.nodes.get('viewerCommentHistoryProfile').href,undefined);
 assert.match(h.nodes.get('viewerCommentHistoryStatus').textContent,/まだありません/);
});

test('missing visits do not hide comments, and switching to preview clears the previous listener',async t=>{
 const h=harness(t,async()=>({ok:true,json:async()=>({items:[{at:1,text:'コメント'}],recentVisits:null})}));
 h.roots[0].handlers.click({target:h.row('one','known')});await tick();
 assert.match(h.nodes.get('viewerRecentVisitsStatus').textContent,/取得できません/);
 assert.equal(h.nodes.get('viewerCommentHistoryItems').children.length,1);
 h.preview(true);h.roots[1].handlers.click({target:h.row('demo','known')});await tick();
 assert.equal(h.nodes.get('viewerRecentVisits').hidden,true);
 assert.equal(h.nodes.get('viewerRecentVisitsItems').children.length,0);
});
