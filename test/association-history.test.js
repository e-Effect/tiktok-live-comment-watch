import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {LiveAiAssist} from '../lib/live-ai-assist.js';
import {associationHistory} from '../lib/association-history.js';
import {setupGameHistory} from '../public/live-ai-assist.js';

const tick = () => new Promise(resolve=>setImmediate(resolve));
const words = ['車','キッチンカー','たこ焼き'];
const reply = {ok:true,json:async()=>({status:'completed',output:[{content:[{type:'output_text',text:'屋台'}]}]})};

test('rating overrides cached paths and teaches only the game request',async t=>{
  const sent=[],saved=[];
  const ai=new LiveAiAssist({apiKey:'fixture',fetchImpl:async(_,o)=>{sent.push(JSON.parse(o.body));return reply;}});
  t.after(()=>ai.dispose());
  ai.onGame = item=>saved.push(item);
  ai.configure('s',true,'fast',false,true);
  const send=()=>ai.submit('s',{text:'車→たこ焼き',at:Date.now(),nickname:'private'});
  send();
  assert.deepEqual(saved[0].words,words);
  ai.setExamples([{words,rating:'×'}]);
  send();await tick();
  assert.equal(sent.length,1);
  assert.deepEqual(JSON.parse(sent[0].input).examples,[{words,rating:'×'}]);
  assert.ok(!sent[0].input.includes('private'));
  assert.equal(saved[1].words[1],'屋台');
  ai.setExamples([{words,rating:'◎'}]);
  send();
  assert.equal(sent.length,1);
  assert.deepEqual(saved[2].words,words);
});

test('replay uses stored topic once and never publishes to live',async t=>{
  let stored;
  const ai=new LiveAiAssist({apiKey:'fixture',fetchImpl:async()=>reply});
  t.after(()=>ai.dispose());
  const history=associationHistory({ready:true,pool:{query:async(sql,args)=>{
    if(sql.includes('FROM live_events')) return {rows:[{comment_text:'車▶︎たこ焼き',event_at:new Date()}]};
    if(sql.startsWith('INSERT')) stored={words:args[2],replay:args[3]};
    return {rows:stored?[stored]:[]};
  }}},ai);
  const result=await history.replay('test');
  assert.equal(result.replay,true);
  assert.deepEqual(result.words,['車','屋台','たこ焼き']);
  assert.deepEqual(await history.replay('test'),result);
  assert.equal(ai.calls.length,1);
  assert.equal(ai.states.size,0);
  assert.equal(await history.rate('bogus','bad'),undefined);
});

test('practice uses rated examples without submitting a live event',async t=>{
  const examples=[{words,rating:'◎'}];
  const calls=[];
  const ai=new LiveAiAssist({apiKey:'fixture',fetchImpl:async(_,o)=>{calls.push(JSON.parse(o.body));return reply;}});
  t.after(()=>ai.dispose());
  const history=associationHistory({ready:true,pool:{query:async(sql,args)=>{
    assert.ok(!sql.includes('live_events'));
    if(sql.includes('rated_at DESC'))return {rows:examples};
    if(sql.startsWith('INSERT'))return {rows:[{words:args[2],practice:args[4].startsWith('practice:')}]};
    return {rows:[]};
  }}},ai);
  assert.equal(await history.practice('A→B→C'),undefined);
  const item=await history.practice('海→祭り');
  assert.equal(item.exampleCount,1);
  assert.ok(item.practice);
  assert.deepEqual(JSON.parse(calls[0].input),{start:'海',goal:'祭り',examples});
  assert.equal(ai.states.size,0);
  assert.equal(ai.calls.length,1);
  assert.equal(await history.practice('海→祭り','unknown'),undefined);
  for (const model of ['gpt-6.3-astra','gpt-6.1-terra','gpt-6-luna']) {
    const result=await history.practice('海→祭り',model);
    assert.ok(result.elapsedMs>=0);
    assert.deepEqual(calls.at(-1),{...calls[0],model});
  }
  assert.equal(ai.calls.length,4);
  assert.equal(ai.profile('association').model,'gpt-6.2-sol');
});

test('retry asks Astra for a different chain once and keeps the live profile on Sol',async t=>{
  const calls=[],saved=[];
  const ai=new LiveAiAssist({apiKey:'fixture',fetchImpl:async(_,o)=>{calls.push(JSON.parse(o.body));return reply;}});
  t.after(()=>ai.dispose());
  const history=associationHistory({ready:true,pool:{query:async(sql,args)=>{
    if(sql.startsWith('SELECT words FROM'))return {rows:[{words}]};
    if(sql.startsWith('INSERT')) {saved.push(args);return {rows:[{words:args[4]}]};}
    return {rows:[]};
  }}},ai);
  const id='12345678-0000-4000-8000-123456789012';
  const results=await Promise.all([history.retry(id),history.retry(id)]);
  assert.equal(calls.length,1);
  assert.equal(calls[0].model,'gpt-6.3-astra');
  assert.equal(calls[0].reasoning.effort,'medium');
  assert.deepEqual(JSON.parse(calls[0].input).pastAnswers,[words]);
  assert.equal(saved.length,1);
  assert.match(saved[0][5],/^retry:[a-f0-9]{64}$/);
  assert.deepEqual(results.find(Boolean).words,['車','屋台','たこ焼き']);
  assert.equal(ai.profile('association').model,'gpt-6.2-sol');
});

test('retry rejects the first answer after later alternatives, including outside prompt limit',async t=>{
  const calls=[];
  const ai=new LiveAiAssist({apiKey:'fixture',fetchImpl:async(_,o)=>{calls.push(JSON.parse(o.body));return reply;}});
  t.after(()=>ai.dispose());
  const old={words:['車','屋 台','たこ焼き']};
  const others=Array.from({length:65},(_,i)=>({words:['車','別案'+i,'たこ焼き']}));
  const history=associationHistory({ready:true,pool:{query:async(sql,args)=>{
    if(sql.includes('WHERE id=$1')) return {rows:[{words}]};
    if(sql.includes('ORDER BY asked_at')) {
      assert.deepEqual(args,['車','たこ焼き']);
      return {rows:[...others,old]};
    }
    assert.ok(!sql.startsWith('INSERT'));
    return {rows:[]};
  }}},ai);
  const result=await history.retry('12345678-0000-4000-8000-123456789012');
  assert.deepEqual(result,{unchanged:true});
  const sent=JSON.parse(calls[0].input).pastAnswers;
  assert.equal(sent.length,60);
  assert.deepEqual(sent[1],others[0].words);
});

test('retry discards a duplicate that appeared while Astra was generating',async t=>{
  const ai=new LiveAiAssist({apiKey:'fixture',fetchImpl:async()=>reply});
  t.after(()=>ai.dispose());
  const history=associationHistory({ready:true,pool:{query:async(sql,args)=>{
    if(sql.includes('WHERE id=$1'))return {rows:[{words:['ＡＢ','他','たこ焼き']}]};
    if(sql.startsWith('INSERT')){
      assert.match(sql,/WHERE NOT EXISTS/);
      assert.deepEqual(args[6],['ab','屋台','たこ焼き']);
    }
    return {rows:[]};
  }}},ai);
  assert.deepEqual(await history.retry('12345678-0000-4000-8000-123456789012'),{unchanged:true});
});

test('history presents replay and allows rating, change and undo',async()=>{
  const doc=new JSDOM('<button></button><dialog><p role="status"></p><ol></ol><button type="button"></button></dialog>').window.document;
  const open=doc.querySelector('button'),dialog=doc.querySelector('dialog');
  dialog.showModal=()=>{};
  const ratings=[];
  setupGameHistory(open,dialog,async(_,opts)=>{
    if(!opts.body)return {ok:true,json:async()=>({items:[{id:'x',words,at:Date.now(),replay:true}]})};
    const {rating}=JSON.parse(opts.body);
    ratings.push(rating);
    return {ok:true,json:async()=>({rating})};
  },{getItem:()=>'test'});
  open.click();await tick();
  assert.match(dialog.textContent,/再回答/);
  const buttons=dialog.querySelectorAll('li button');
  for(const i of [0,3,3]) { buttons[i].click();await tick(); }
  assert.deepEqual(ratings,['◎','×',null]);
  assert.equal(dialog.querySelector('[aria-pressed=true]'),null);
});
