import { parentPort, workerData } from 'node:worker_threads';
import pg from 'pg';
import { createLocalLedger } from './ledger-local.js';

const db=createLocalLedger();
const client=new pg.Client({...workerData,application_name:'ledger-private-reader',
  connectionTimeoutMillis:5000,statement_timeout:15000,query_timeout:18000,keepAlive:true});
const changed=new Set();
let stopped=false;
function fail(error) {
  if(stopped)return;
  stopped=true;
  parentPort.postMessage({state:'unavailable',code:String(error?.code||'sync').slice(0,30)});
  client.end().catch(()=>{});
}
client.on('error',fail);
client.on('end',()=>fail());
client.on('notification',({payload})=>{
  if(!payload || changed.size>50000) return fail();
  changed.add(payload);
});

const time=field=>`(extract(epoch from ${field})*1000000)::bigint`;
const profiles=`SELECT user_id,needle,${time('first_seen_at')},${time('last_seen_at')},
  profile_follower_count,profile_following_count,is_blocked::int,needs_attention::int,welcome_notice::int
  FROM ledger_ready_v1 WHERE lower(user_id)<>'unknown'`;
const stats=`SELECT user_id,lower(stream_username),${time('first_seen_at')},${time('last_seen_at')},
  visit_count,comment_count,gift_count,gift_coins,share_count FROM listener_stream_stats WHERE lower(user_id)<>'unknown'`;
async function rows(text,values) {
  return (await client.query({text,values,rowMode:'array'})).rows;
}
async function bootstrap() {
  await client.connect();
  await client.query('LISTEN ledger_changed_v1');
  // LISTEN before snapshot: every concurrent change is included in the next
  // refresh, even when it arrived during a cursor fetch.
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  for(const [query,profile] of [[profiles,true],[stats,false]]) {
    await client.query('DECLARE batch NO SCROLL CURSOR FOR '+query);
    let count=0;
    for(;;) {
      const data=await rows('FETCH FORWARD 4096 FROM batch');
      if(!data.length) break;
      db.apply([],profile?data:[],profile?[]:data);
      count+=data.length;
      parentPort.postMessage({state:profile?'profiles':'stats',count});
    }
    await client.query('CLOSE batch');
  }
  await client.query('COMMIT');
  parentPort.postMessage({state:'ready'});
}

async function lookup({id,options}) {
  if(stopped)return;
  // This round trip also fences committed notifications on the same session.
  const [scope]=await rows(`SELECT lower($1::text),lower($2::text),
    (SELECT count(*) FROM pg_trigger WHERE tgname='ledger_change_v1'
     AND tgrelid IN ('listeners'::regclass,'listener_stream_stats'::regclass)
     AND tgenabled IN ('O','A'))`,[options.username,options.search]);
  if(Number(scope[2])!==2)throw Error('missing sync trigger');
  const ids=[...changed];
  changed.clear();
  for(let i=0;i<ids.length;i+=256){
    const part=ids.slice(i,i+256);
    const filter=' AND user_id=ANY($1::text[])';
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const p=await rows(profiles+filter,[part]);
    const s=await rows(stats+filter,[part]);
    await client.query('COMMIT');
    db.apply(part,p,s);
  }
  const result=db.page({...options,username:scope[0],search:scope[1]});
  parentPort.postMessage({id,result});
}
let serial=bootstrap().catch(fail);
parentPort.on('message',job=>{serial=serial.then(()=>lookup(job)).catch(fail);});
