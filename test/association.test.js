import test from 'node:test';
import assert from 'node:assert/strict';
import {LiveAiAssist} from '../lib/live-ai-assist.js';
import {topicOf, middleOf, seeds, everydayPath} from '../lib/association.js';
import {techniques, playbook} from '../lib/association-playbook.js';

test('association playbook uses distinct, renderable examples and keeps the single-answer contract',()=>{
  const lines=techniques.flatMap(([,examples])=>examples);
  assert.ok(lines.length>=50 && lines.length<=100);
  assert.equal(new Set(lines).size,lines.length);
  for (const line of lines) {
    const words=line.split('→');
    assert.deepEqual(middleOf(line,[words[0],words.at(-1)]),words.slice(1,-1));
    assert.ok(playbook.includes(line));
  }
});

const tick=()=>new Promise(r=>setImmediate(r));
const reply=text=>({ok:true,json:async()=>({status:'completed',output:[{content:[{type:'output_text',text}]}]})});

test('association: decorated separators and requests only change the parsed endpoints',()=>{
  assert.deepEqual(topicOf('お金······▸趣味'),['お金','趣味']);
  assert.deepEqual(topicOf('猫⤴おじいさん'),['猫','おじいさん']);
  assert.deepEqual(topicOf('りんご→たこ焼きでお願いします'),['りんご','たこ焼き']);
  assert.deepEqual(topicOf('りんご→坊主！'),['りんご','坊主']);
  for(const mark of ['👉🏻','↪️','→→','⏩','➡️','⤵︎','⇛','ー＞','==>','>>','➜','⬇️']){
    assert.deepEqual(topicOf('車 '+mark+' たこ焼き、お願いします！🙏'),['車','たこ焼き']);
  }
  for(const text of ['こんばんは！','犬→猫→空！','→お願いします','猫→！','猫→お願いします！'])
    assert.equal(topicOf(text),undefined);
  const ai=new LiveAiAssist({apiKey:'fixture'});
  ai.configure('s',true,'smart',false,true);
  for(const text of ['車······▸たこ焼きでお願いします','車⤴たこ焼き！']){
    ai.submit('s',{text,at:Date.now()});
    assert.equal(ai.snapshot('s').items[0].comment,text);
    assert.deepEqual(ai.snapshot('s').items[0].words,['車','キッチンカー','たこ焼き']);
  }
  assert.equal(ai.calls.length,0);
  ai.dispose();
});

test('association: examples, arrows, strict two endpoints and plain output only',()=>{
  assert.deepEqual(topicOf('いちご➞いす'),['いちご','いす']);
  for (const mark of ['▶︎','▶️','▶','▷','▸','▹','►','▻']) {
    assert.deepEqual(topicOf('いちご'+mark+'いす'),['いちご','いす']);
  }
  for (const bad of ['▶︎再生','いちご▶','いちご▶︎いす→車','左◀右']) assert.equal(topicOf(bad),undefined);
  for(const arrow of ['➡','➡️','→','⇒','->','－＞','➞','➝','➟','➜','➔','➤','⇨','⮕','⟹','=>','＝＞']) assert.deepEqual(topicOf(' 車 '+arrow+'　たこ焼き '),['車','たこ焼き']);
  for(const bad of ['いちご➞いす→車','➞いす','いちご➞','左←右','A>B']) assert.equal(topicOf(bad),undefined);
  for(const bad of ['こんにちは','→','→花','花→','花→空→海','A -> B?','https://x→海']) assert.equal(topicOf(bad),undefined);
  for(const bad of ['理由：海','海→海','海\n船','']) assert.throws(()=>middleOf(bad,['A','B']));
  const ai=new LiveAiAssist({apiKey:'fixture'});
  ai.configure('s',true,'smart',false,true);
  for(const [text,mid] of seeds) {
    ai.submit('s',{text,at:Date.now()});
    const [a,b]=topicOf(text);
    assert.deepEqual(ai.snapshot('s').items[0].words,[a,...mid,b]);
  }
  assert.equal(ai.calls.length,0);
  ai.submit('s',{text:'花火 ⇒ 図書館',at:Date.now()});
  assert.deepEqual(ai.snapshot('s').items[0].words,['花火','夏休み','読書感想文','図書館']);
  ai.submit('s',{text:'ほうれん草 → 自転車',at:Date.now()});
  assert.deepEqual(ai.snapshot('s').items[0].words,['ほうれん草','鉄分','鉄','自転車']);
  ai.submit('s',{text:'リモコン ➡ 子ども',at:Date.now()});
  assert.deepEqual(ai.snapshot('s').items[0].words,['リモコン','ボタン','押す','ブランコ','子ども']);
  ai.submit('s',{text:'エアコン -> 段ボール',at:Date.now()});
  assert.deepEqual(ai.snapshot('s').items[0].words,['エアコン','風','送る','荷物','段ボール']);
  assert.equal(ai.calls.length,0);
  ai.dispose();
});

test('association: no batching, coalesce same topic, keep authors private, cancel stale answers',async t=>{
  const calls=[];
  const ai=new LiveAiAssist({apiKey:'fixture',fetchImpl:(_,opts)=>new Promise(resolve=>calls.push({body:JSON.parse(opts.body),resolve}))});
  t.after(()=>ai.dispose());
  ai.configure('s',true,'smart',false,true);
  const send=(text,nickname='秘密')=>ai.submit('s',{text,nickname,at:Date.now()});
  for(const text of ['これは何？','@name→海','A→B→C','通常コメント'])send(text);
  assert.equal(calls.length,0);
  send('Ａ ⤴ 海でお願いします！');send('Ａ->海','別人');send('牛→時計');
  assert.equal(calls.length,2);
  assert.equal(calls[0].body.model,'gpt-6.2-sol');
  assert.equal(calls[0].body.reasoning.effort,'medium');
  assert.equal(calls[0].body.max_output_tokens,6000);
  assert.equal(calls[0].body.instructions,playbook);
  assert.match(playbook,/ほうれん草→鉄分→鉄→自転車/);
  assert.match(playbook,/ボタンを押す／ブランコを押す/);
  assert.match(playbook,/同じ動詞が使えるだけでは不合格/);
  assert.match(playbook,/不合格：エアコン→切る→段ボール/);
  assert.match(playbook,/電話→かける→メガネ→目/);
  assert.equal(ai.snapshot('s').modeLabel,'GPT-6.2 Sol（中）');
  assert.equal(ai.snapshot('s').model,'gpt-6.2-sol');
  assert.throws(()=>middleOf('一→二→三→四→五→六',['A','B']));
  assert.deepEqual(JSON.parse(calls[0].body.input),{start:'Ａ',goal:'海'});
  calls[0].resolve(reply('波'));await tick();
  send('Ａ➡海','再度');
  assert.equal(calls.length,2);
  assert.deepEqual(ai.snapshot('s').items.map(i=>i.nickname),['再度','別人','秘密']);
  ai.configure('s',true,'smart',true,false);
  assert.equal(ai.snapshot('s').modeLabel,'5. Terra熟考');
  calls[1].resolve(reply('牛乳'));await tick();
  assert.equal(ai.snapshot('s').items.length,0);
  assert.equal(ai.configure('s',true,'smart',false,true).items.length,3);
});

test('private probe does not touch real sessions and charges only three requests',async ()=>{
  let n=0;
  const ai=new LiveAiAssist({apiKey:'fixture',fetchImpl:async()=>{n++;return reply('黄色')}});
  const rows=await ai.checkAssociation();
  assert.equal(rows.length,11);assert.equal(n,3);assert.equal(ai.states.size,0);
  ai.dispose();
});
test('everyday links work in reverse and keep unknown and far topics for AI',()=>{
  assert.deepEqual(everydayPath(['図書館','花火']),['静か','大きな音']);
  assert.deepEqual(everydayPath(['パンダ','ピアノ']),['白黒','鍵盤']);
  assert.equal(everydayPath(['未知の語','花火']),undefined);
  assert.equal(everydayPath(['パソコン','飛行機']),undefined);
});
