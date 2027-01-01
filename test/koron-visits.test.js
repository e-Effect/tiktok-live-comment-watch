import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {welcomeScene,chooseWelcome,friendsPage} from '../lib/koron-visits.js';
import {createGreetings} from '../lib/koguma.js';

test('only recorded days count, milestones win over best, today is never doubled',()=>{
 const cue=present=>welcomeScene(present.map((p,i)=>({day:i*2,present:p})),present.length*2);
 assert.equal(cue([true]),'WarmAgain');
 assert.equal(cue([true,true]),'WarmDay3');
 assert.equal(cue([true,false,true]),'WarmRemember');
 assert.equal(cue([true,true,true,false,true,true,true]),'WarmDayBest');
 for(const n of [3,5,7,10,15,20,30,50,100])assert.equal(cue(Array(n-1).fill(true)),'WarmDay'+n);
 assert.equal(welcomeScene([{day:2,present:true},{day:3,present:true}],3),'WarmAgain');
});
test('private list is paged and limited to one host, no fixture data or writes',async t=>{
 const db=new PGlite();t.after(()=>db.close());
 await db.exec(`CREATE TABLE koron_days(day int);CREATE TABLE koron_daily(uid text,day int);
 INSERT INTO koron_days VALUES (1),(4);INSERT INTO koron_daily VALUES ('12345678',1),('12345678',4);
 CREATE TABLE listeners(user_id text,latest_unique_id text,latest_nickname text);
 CREATE TABLE koguma_names(uid text,name text,host text);
 CREATE TABLE koron_scores(uid text,score jsonb);
 INSERT INTO koron_scores SELECT (i+10000000)::text,'{}'::jsonb FROM generate_series(1,31)i;`);
 const host='mentalist_k';
 const g=createGreetings(()=>db);
 await assert.rejects(g.admin({action:'friends',username:'other'}));
 const page=await g.admin({action:'friends',username:host});
 assert.equal(page.items.length,30);
 assert.equal((await friendsPage(db,host,page.next)).items.length,1);
 const pool={query:q=>db.query(q.text,q.values)};
 assert.equal(await chooseWelcome(pool,'12345678',Date.now()),'WarmDay3');
});
