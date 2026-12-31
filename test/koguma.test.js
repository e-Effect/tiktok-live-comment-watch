import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {createGreetings,parseBirthday,birthdayGreeting,parseName} from '../lib/koguma.js';
import {readFileSync} from 'node:fs';
test('75 formats, strict input, leap day and year crossing',()=>{
 let count=0;
 for(const prefix of ['','私の','わたしの','僕の','ぼくの','俺の'])
 for(const n of ['誕生日','お誕生日','たんじょうび','おたんじょうび'])
 for(const s of ['','です','だよ']){
   assert.equal(parseBirthday(prefix+n+'は ０５／１２'+s)?.date,'5月12日');count++;
 }
 for(const c of ['誕生日','誕生日登録','誕生日変更']){
   assert.equal(parseBirthday(c+'：2月29日')?.date,'2月29日');count++;
 }
 assert.equal(count,75);
 for(const c of ['5月12日が誕生日です','ぼく5月12日生まれ','誕生日解除','誕生日は2月30日','誕生日は2001/05/12'])assert.equal(parseBirthday(c),null);
 assert.match(birthdayGreeting('1月1日',new Date('2026-12-31T09:00Z')),/明日/);
 assert.equal(parseName('私のことをさくらちゃんと呼んでください').name,'さくらちゃん');
});
test('isolated accounts, replays, scoped read, persistence, removal',async()=>{
 const db=new PGlite();
 try{
 const source=readFileSync(new URL('../lib/event-store.js',import.meta.url),'utf8');
 await db.exec(source.slice(source.indexOf('CREATE TABLE IF NOT EXISTS koguma_links'),source.indexOf('CREATE TABLE IF NOT EXISTS listener_birthday_celebrations')));
 let g=createGreetings(()=>db),proof='c'.repeat(64),writes=0;
 const host={username:'test',recordingEnabled:true,async checkBirthday(e){writes++;await db.query('INSERT INTO listener_birthdays(user_id,birthday) VALUES($1,$2)',[e.userId,e.kogumaDate]);return {birthday:e.kogumaDate}}};
 const userId='123456789',send=(id,text,u=userId)=>g.event(host,{id,text,type:text?'comment':'join',userId:u,nickname:'同名'});
 await g.admin({action:'pair',username:'test',proof});
 assert.equal(await send(0,'名前登録：テスト'),false);
 await g.poll(proof,0,'live');
 await Promise.all([send(1,'さくらちゃんって呼んで'),send(1,'さくらちゃんって呼んで'),send(2,'誕生日は5月12日'),send(3,'誕生日：０５／１２')]);
 assert.equal(writes,1);assert.equal(await g.poll('a'.repeat(64),0),null);
 assert.deepEqual((await g.poll(proof,0,'live')).calls.map(c=>c.kind),['learn','learn','known']);
 g=createGreetings(()=>db);
 const heart=(id,u=userId)=>g.event(host,{id,type:'gift',isHeartMe:true,userId:u,nickname:'同名'});
 await g.poll(proof,0,'anonymous');
 await heart(11);
 assert.equal((await db.query('SELECT * FROM koguma_meetings')).rows.length,0);
 await g.poll(proof,0,'live');
 await send(4);await send(5,null,'123456788');
 assert.equal((await g.poll(proof,0,'live')).calls.length,0);
 await heart(12);await heart(13);await heart(14,'123456788');
 const rows=(await g.poll(proof,0,'live')).calls;
 assert.deepEqual(rows.map(c=>c.name),['さくらちゃん','同名さん']);
 assert.equal(rows[0].text,'はじめまして！');
 await g.poll(proof,0,'off');
 assert.equal(await send(15,'名前登録：テスト'),false);
 assert.equal((await g.poll(proof,0,'live')).calls.length,0);
 await send(6,'名前解除');await send(6,'名前解除');
 assert.equal((await g.admin({username:'test',userId})).name,'さくらちゃん');
 await send(7,'名前解除');
 assert.equal((await g.admin({username:'test',userId})).name,'');
 }finally{await db.close()}
});
