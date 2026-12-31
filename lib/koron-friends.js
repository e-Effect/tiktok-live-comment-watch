import {createHash} from 'node:crypto';
import {day,evaluate} from './koron-score.js';
import {credit} from './koron-company.js';

// Private to mentalist_k. No reads from, or foreign keys to, the listener ledger.
export const schema=[
  'CREATE TABLE IF NOT EXISTS koron_days(day integer PRIMARY KEY)',
  `CREATE TABLE IF NOT EXISTS koron_interactions(
    uid text NOT NULL, token text NOT NULL, day integer NOT NULL, at_ms bigint NOT NULL,
    kind text NOT NULL, amount integer NOT NULL, called boolean NOT NULL, PRIMARY KEY(uid,token))`,
  'CREATE INDEX IF NOT EXISTS koron_by_day ON koron_interactions(uid,day,at_ms)',
  `CREATE TABLE IF NOT EXISTS koron_daily(uid text,day integer, summary jsonb NOT NULL,PRIMARY KEY(uid,day))`,
  'CREATE TABLE IF NOT EXISTS koron_scores(uid text PRIMARY KEY, score jsonb NOT NULL)'
];

export function interaction(session,e,lease,now=Date.now()){
  if(session.mode!=='collector'||session.status!=='live'||!session.recordingEnabled||
     session.username?.toLowerCase().replace(/^@/,'')!=='mentalist_k'||!lease?.remember||
     !['live','memories'].includes(lease.mode)||lease.until<=now||!e.id)return;
  const uid=String(e.userId),at=Number(e.at);
  if(!/^\d{8,24}$/.test(uid)||/^0+$/.test(uid)||(!e.uniqueId&&uid===e.nickname)||!Number.isFinite(lease.start)||
     !Number.isSafeInteger(at)||at<Math.floor(lease.start/1000)*1000||at>now+5000)return;
  const snapshot=e.type==='room_user_visit'&&e.source==='roomUser';
  if(!snapshot&&e.source!=='live')return;
  let kind=snapshot?'presence':e.type,amount=1;
  if(kind==='gift'){
    if(!lease.gifts||e.slotExcluded||e.payload?.slotExcluded)return;
    if(e.isHeartMe)kind='heart';
    else amount=e.totalDiamonds;
  }else if(kind==='like')amount=e.likeCount;
  else if(kind==='join')kind='visit';
  else if(!snapshot&&kind!=='comment')return;
  if(!Number.isSafeInteger(amount)||amount<1||amount>10000000)return;
  const d=day(at);
  const token=kind==='heart'?'heart:'+d:createHash('sha256').update(kind+':'+e.id).digest('hex');
  return {uid,token,day:d,at_ms:at,kind,amount,called:kind==='comment'&&/ころん|コロン/.test(String(e.text).normalize('NFKC'))};
}

function updateStay(s,e){
  const at=Number(e.at_ms),gap=at-s.last;
  if(s.last&&e.kind!=='visit')s.duration+=gap<=600000?gap:gap<1200000?gap/2:0;
  s.last=at;
}
function accumulate(s,e){
  updateStay(s,e);
  if(e.kind==='gift')s.coins+=e.amount;
  if(e.kind==='heart')s.heart=true;
  if(e.kind==='like')s.likes+=e.amount;
  if(e.kind==='comment'){s.comments++;if(e.called)s.calls++}
}

export async function writeBatch(client,batch){
  const sql=(q,args)=>client.query(q,args).then(r=>r.rows);
  // Serialize writers during a rolling deploy. Retrying an acknowledged batch is safe.
  await sql('SELECT pg_advisory_xact_lock(81947163)');
  const fresh=await sql(`INSERT INTO koron_interactions
    SELECT * FROM jsonb_populate_recordset(NULL::koron_interactions,$1::jsonb)
    ON CONFLICT DO NOTHING RETURNING *`,[JSON.stringify(batch)]);
  if(!fresh.length)return [];
  const ids=[...new Set(fresh.map(e=>e.uid))];
  await sql('INSERT INTO koron_days SELECT DISTINCT unnest($1::int[]) ON CONFLICT DO NOTHING',[fresh.map(e=>e.day)]);
  const days=(await sql('SELECT day FROM koron_days ORDER BY day')).map(r=>r.day);
  const histories=new Map(ids.map(id=>[id,new Map()]));
  for(const r of await sql('SELECT * FROM koron_daily WHERE uid=ANY($1::text[]) ORDER BY day',[ids]))
    histories.get(r.uid).set(r.day,r.summary);

  const changes=new Map(),late=new Set();
  const first=new Set(),contacts=[];
  const seen=new Set([...histories].filter(([,days])=>[...days.values()].some(s=>s.comments)).map(([uid])=>uid));
  for(const e of fresh.sort((a,b)=>a.at_ms-b.at_ms||Number(b.kind==='visit')-Number(a.kind==='visit'))){
    if(e.kind==='comment'&&!seen.has(e.uid)){first.add(e.token+':'+e.uid);seen.add(e.uid)}
    if(e.kind==='comment'||e.kind==='like')contacts.push(e);
    const history=histories.get(e.uid),key=e.uid+':'+e.day;
    const s=history.get(e.day)??{coins:0,comments:0,calls:0,likes:0,heart:false,duration:0,last:0};
    if(s.last>Number(e.at_ms)||s.last===Number(e.at_ms)&&e.kind==='visit')late.add(key);
    accumulate(s,e);
    history.set(e.day,s);
    changes.set(key,{uid:e.uid,day:e.day,summary:s});
  }
  // Out-of-order arrivals only replay affected user-days, never the whole stream.
  if(late.size){
    const targets=[...late].map(k=>changes.get(k));
    for(const t of targets)Object.assign(t.summary,{last:0,duration:0});
    for(const r of await sql(`SELECT uid,day,at_ms,kind FROM koron_interactions
      JOIN jsonb_to_recordset($1::jsonb) AS t(uid text,day int) USING(uid,day)
      ORDER BY at_ms,kind='visit' DESC`,[JSON.stringify(targets)])){
      updateStay(histories.get(r.uid).get(r.day),r);
    }
  }
  await sql(`INSERT INTO koron_daily SELECT * FROM jsonb_populate_recordset(NULL::koron_daily,$1::jsonb)
    ON CONFLICT(uid,day) DO UPDATE SET summary=excluded.summary`,[JSON.stringify([...changes.values()])]);
  const scores=ids.map(uid=>({uid,score:evaluate(days,[...histories.get(uid)].map(([day,s])=>({day,...s})))}));
  await sql(`INSERT INTO koron_scores SELECT * FROM jsonb_populate_recordset(NULL::koron_scores,$1::jsonb)
    ON CONFLICT(uid) DO UPDATE SET score=excluded.score`,[JSON.stringify(scores)]);
  return contacts.map(e=>({uid:e.uid,token:e.token,bonus:first.has(e.token+':'+e.uid)?2:0}));
}

export function recorder(pool){
  let initialized=false,running=false,failures=0,next=0,overflow=0;
  const queue=[];
  async function flush(){
    if(running||Date.now()<next||initialized&&!queue.length)return;
    running=true;
    let client;
    try{
      const db=pool();
      if(!db||db.waitingCount>0||db.idleCount===0&&db.totalCount>=db.options.max)return;
      client=await db.connect();
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='250ms'");
      await client.query("SET LOCAL statement_timeout='1500ms'");
      if(!initialized)for(const q of schema)await client.query(q);
      const batch=queue.slice(0,200);
      const contacts=batch.length?await writeBatch(client,batch.map(x=>x.row)):[];
      await client.query('COMMIT');
      queue.splice(0,batch.length);
      const sent=new Map(batch.map(x=>[x.row.token+':'+x.row.uid,x]));
      for(const c of contacts){
        const entry=sent.get(c.token+':'+c.uid);
        if(entry)credit(entry.lease,c.uid,entry.points+c.bonus);
      }
      if(!initialized||failures)console.info('Koron scores ready');
      initialized=true;failures=0;
    }catch(err){
      if(client)await client.query('ROLLBACK').catch(()=>{});
      next=Date.now()+Math.min(60000,1000*2**Math.min(6,++failures));
      console.warn('Koron scores deferred',err.code||'database');
    }finally{
      running=false;client?.release();
    }
  }
  function accept(session,e,lease){
    try{
      const row=interaction(session,e,lease);
      if(!row)return;
      if(queue.length>=5000){
        if(++overflow%1000===1)console.warn('Koron scores backlog full');
        return;
      }
      const points=row.kind==='like'?row.amount*.005:!row.called?.1:
        /かわいい|可愛い|カワイイ|かわいすぎ|だいすき|大好き/.test(String(e.text).normalize('NFKC'))?3:2;
      queue.push({row,lease,points});
    }catch{console.warn('Koron scores skipped invalid event')}
  }
  return {accept,flush};
}
