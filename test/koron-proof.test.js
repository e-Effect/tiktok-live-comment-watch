import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {firstProof} from '../lib/koron-proof.js';
test('proof needs older evidence, current live lease, exact identity and a different room',async t=>{
 const db=new PGlite();t.after(()=>db.close());
 await db.exec(`CREATE TABLE live_sessions(id uuid,stream_username text,room_id text,started_at timestamptz);
 CREATE TABLE live_events(session_id uuid,user_id text,event_type text,stream_username text,event_at timestamptz);
 INSERT INTO live_sessions VALUES('00000000-0000-0000-0000-000000000001','mentalist_k','old','2025-01-01');
 INSERT INTO live_events SELECT id,'12345678','like',stream_username,'2025-01-01' FROM live_sessions;`);
 const session={id:'00000000-0000-0000-0000-000000000002',roomId:'new',mode:'collector',startedAt:Date.now(),recordingEnabled:true};
 const event={userId:'12345678',text:'初見です！',at:Date.now()},lease={mode:'live',start:0};
 const factory=()=>firstProof(()=>({query:({text,values})=>db.query(text,values)}));
 const run=(s={},e={},l={},valid=true)=>factory()({...session,...s},{...event,...e},{...lease,...l},()=>valid);
 assert.equal(await run(),undefined);
 for(const kind of ['comment','gift']){
 await db.exec(`INSERT INTO live_events SELECT id,'12345678','${kind}',stream_username,'2025-01-01 16:00+00' FROM live_sessions;`);
 assert.deepEqual((await run())?.proof,{kind,when:'1/2に'});
 }
 for(const args of [[{roomId:'old'}],[{recordingEnabled:false}],[{},{text:'初見ですか'}],[{},{source:'initial'}],[{},{userId:'12345679'}],[{},{},{mode:'anonymous'}],[{},{},{},false]])assert.equal(await run(...args),undefined);
 const f=factory(),go=()=>f(session,event,lease,()=>true);
 assert.equal((await Promise.all([go(),go()])).filter(Boolean).length,1);
 assert.equal(await firstProof(()=>null)(session,event,lease,()=>true),undefined);
});
