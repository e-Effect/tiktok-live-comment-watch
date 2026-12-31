import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {createGreetings} from '../lib/koguma.js';
import {interaction,recorder} from '../lib/koron-friends.js';
import {evaluate,day} from '../lib/koron-score.js';
import {collect,credit} from '../lib/koron-company.js';

const session={username:'mentalist_k',status:'live',mode:'collector',recordingEnabled:true};
const now=Date.now(),uid='1234567891234567890';
const lease={mode:'live',remember:true,gifts:true,start:now-60000,until:now+600000};
const e={source:'live',id:'a',userId:uid,at:now,type:'comment',text:'ｺﾛﾝ、こんにちは'};
const gift={...e,id:'g',type:'gift',totalDiamonds:30000};
test('only live, consented, scoped collector data',()=>{
 for(const s of [{mode:'preview'},{status:'stopped'},{username:'other'},{recordingEnabled:false}])
   assert.equal(interaction({...session,...s},e,lease),undefined);
 for(const v of [{source:'initial'},{source:'preview'},{userId:'unknown'},{userId:'nickname'},
   {type:'share'},{type:'birthday_alert'},{type:'gift',totalDiamonds:0},{at:now-120000}])
   assert.equal(interaction(session,{...e,...v},lease),undefined);
 for(const l of [null,{...lease,until:now-1},{...lease,mode:'anonymous'},{...lease,remember:false},
   {...lease,gifts:false,mode:'memories'}])assert.equal(interaction(session,gift,l),undefined);
 for(const v of [{slotExcluded:true},{payload:{slotExcluded:true}}])
   assert.equal(interaction(session,{...gift,...v},lease),undefined);
 assert.ok(interaction(session,e,{...lease,mode:'memories',gifts:false}).called);
 assert.ok(!JSON.stringify(interaction(session,e,lease)).includes('こんにちは'));
 assert.equal(day(Date.parse('2026-10-01T15:00Z'))-day(Date.parse('2026-10-01T14:59:59Z')),1);
});
test('growth and attendance are based on distinct stream days',()=>{
 for(const [n,cap] of [[1,5],[30,50],[100,85],[200,100]]){
  const days=Array.from({length:n},(_,i)=>2*i);
  const rows=days.map(day=>({day,comments:5000,coins:1000000,likes:10000,calls:5000,duration:36000000,heart:true}));
  const score=evaluate(days,rows);
  assert.equal(score.values[0],cap);assert.equal(score.streak,n);
  assert.equal(score.values[4],n===1?75:100);
  assert.equal(evaluate([...days,500],rows).streak,0);
 }
});
test('paired display, isolation, retries, late delivery and reconnects',async t=>{
 const db=new PGlite();t.after(()=>db.close());
 await db.exec('CREATE TABLE koguma_links(host text primary key, verifier text unique not null)');
 const greetings=createGreetings(()=>db),proof='d'.repeat(64),username=session.username;
 await greetings.admin({action:'pair',username,proof});
 const display=()=>greetings.activeDisplay(username);
 assert.equal(display(),null);
 await greetings.poll(proof,0,'anonymous');
 assert.equal(interaction(session,{...e,at:Date.now()},display()),undefined);
 await greetings.poll(proof,0,'live');
 assert.ok(interaction(session,{...e,at:Date.now()},display()));
 await greetings.poll(proof,0,'off');assert.equal(display(),null);
 let fault=false;
 const pool=()=>({connect:async()=>({release(){},query(q,args){
  if(fault&&q.includes('INSERT INTO koron_scores'))throw Error('isolated');
  return db.query(q,args);
 }})});
 const r=recorder(pool);
 const start=Date.parse('2026-10-01T13:00Z');
 const screen={...lease,start};
 const send=(obj,min,writer=r)=>writer.accept(session,{...obj,at:start+min*60000},screen);
 send({...e,type:'join',id:'j'},0);
 send(e,10);send(e,10);send({...gift,isHeartMe:true},25);
 send({...gift,isHeartMe:true,id:'other'},26);
 send({...e,type:'like',id:'l',likeCount:70},45);
 send({...e,type:'join',id:'j2'},46);
 send(gift,48);
 await r.flush();
 const read=async()=> (await db.query('select score from koron_scores')).rows[0].score;
 const one=await read();
 const pulse=collect(screen);
 assert.equal(pulse.points,4.35);
 assert.deepEqual(Object.keys(pulse),['id','points']);
 assert.equal(collect(screen),undefined);
 assert.equal(one.minutes,19.5);assert.equal(one.hearts,1);assert.equal(one.total,30000);
 assert.equal(one.calls,1);assert.equal(one.likes,70);
 const again=recorder(pool);send(gift,48,again);send({...e,id:'late'},15,again);
 send({...gift,id:'next',isHeartMe:true},120,again);
 await again.flush();
 const two=await read();
 const second=collect(screen);
 assert.ok(second.points<1&&second.points>0);
 assert.equal(two.minutes,27);assert.equal(two.hearts,2);assert.equal(two.total,30000);
 assert.equal(two.visits,2);assert.equal(two.streak,2);
 fault=true;send({...gift,id:'fail'},125);await r.flush();
 assert.deepEqual(await read(),two);
 assert.equal(collect(screen),undefined);
 assert.equal((await db.query('SELECT count(*) FROM koron_interactions')).rows[0].count,8);
 assert.equal((await db.query('SELECT count(*) FROM koguma_links')).rows[0].count,1);
});
test('company caps repeated activity, isolates displays and ignores expired leases',()=>{
 const a={...lease},b={...lease};
 for(let i=0;i<100;i++)credit(a,'alice',3,now);
 assert.equal(collect(a).points,5);assert.equal(collect(b),undefined);
 credit(a,'alice',2,now+15000);credit(a,'bob',2,now+15000);
 assert.equal(collect(a).points,3);
 credit(a,'bob',2,a.until);assert.equal(collect(a),undefined);
});
