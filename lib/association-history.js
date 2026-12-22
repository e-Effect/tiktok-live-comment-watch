import { createHash, randomUUID } from 'node:crypto';
import { associationRequest, middleOf, topicOf } from './association.js';
import { privateComment } from './live-ai-assist.js';

const models = ['gpt-6.3-astra','gpt-6.2-sol','gpt-6.1-terra','gpt-6-luna'];
const fields = `id, asked_at AS at, words, rating, replay, source_event LIKE 'practice:%' AS practice,
  CASE WHEN source_event LIKE 'practice:gpt-%:%' THEN split_part(source_event,':',2)
       WHEN source_event LIKE 'practice:%' THEN 'gpt-6.3-astra' END AS model`;
export function associationHistory(store, ai) {
  let init, revision = 0;
  const running = new Set();
  async function refresh() {
    const version = ++revision;
    const {rows} = await store.pool.query(`SELECT words,rating FROM association_history
      WHERE rating IS NOT NULL ORDER BY rated_at DESC LIMIT 24`);
    if (version === revision) ai.setExamples(rows);
  }
  async function ready() {
    if (!store.ready) throw Error('database not ready');
    init ??= store.pool.query(`CREATE TABLE IF NOT EXISTS association_history (
      id text PRIMARY KEY, asked_at timestamptz NOT NULL, words text[] NOT NULL,
      rating text CHECK (rating IN ('◎','○','△','×')), rated_at timestamptz,
      replay boolean NOT NULL DEFAULT false, source_event text UNIQUE
    )`).then(refresh).catch(error=>{init=undefined; throw error;});
    await init;
  }
  async function save(entry, source=null) {
    await ready();
    const {rows} = await store.pool.query(`INSERT INTO association_history(id,asked_at,words,replay,source_event)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING ${fields}`,
      [entry.id,new Date(entry.at),entry.words,source!==null,source]);
    return rows[0];
  }
  async function list(before) {
    await ready();
    const {rows} = await store.pool.query(`SELECT ${fields} FROM association_history
      WHERE $1::text IS NULL OR (asked_at,id)<(SELECT asked_at,id FROM association_history WHERE id=$1)
      ORDER BY asked_at DESC,id DESC LIMIT 60`,[before]);
    return rows;
  }
  async function rate(id, rating) {
    if (typeof id!=='string'||![null,'◎','○','△','×'].includes(rating)) return;
    await ready();
    const {rows} = await store.pool.query(`UPDATE association_history SET rating=$2,rated_at=now()
      WHERE id=$1 RETURNING ${fields}`,[id,rating]);
    if(rows.length) await refresh();
    return rows[0];
  }
  // Practice uses the live preferences; historical replay keeps the original baseline.
  async function practice(text, model = models[0]) {
    if (!models.includes(model)) return;
    const pair = topicOf(text);
    if (!pair || privateComment(text)!==text.normalize('NFKC').trim()) return;
    await ready();
    const examples = ai.examples || [];
    const digest = createHash('sha256').update(JSON.stringify([pair,examples])).digest('hex');
    // Keep the existing Astra keys so old practice topics stay cached.
    const prefix = model===models[0] ? 'practice:' : 'practice:'+model+':';
    const item = await generate(prefix+digest,{pair,examples,model});
    if (item) return {...item,exampleCount:examples.length};
  }
  async function replay(key) {
    if(typeof key!=='string'||key.startsWith('practice:')) return;
    return generate(key);
  }
  async function generate(key, trial) {
    await ready();
    if(typeof key!=='string'||!key||key.length>300||running.has(key)||running.size>=2) return;
    running.add(key);
    try {
      const prior=await store.pool.query(`SELECT ${fields} FROM association_history WHERE source_event=$1`,[key]);
      if(prior.rows.length) return prior.rows[0];
      let pair=trial?.pair, at=new Date();
      if(!trial) {
        const {rows:[row]}=await store.pool.query(`SELECT comment_text,event_at FROM live_events
          WHERE event_key=$1 AND event_type='comment' AND stream_username='mentalist_k'`,[key]);
        const text=row?.comment_text;
        pair=topicOf(text);
        if(!pair||privateComment(text)!==text.normalize('NFKC').trim()) return;
        at=row.event_at;
      }
      ai.trimCalls();
      if(!ai.apiKey||ai.backoffUntil>ai.now()||ai.calls.length>=ai.maxDailyCalls||
        ai.calls.filter(at=>ai.now()-at<3600000).length>=ai.maxHourlyCalls) return;
      ai.calls.push(ai.now());
      const base=ai.profile('association');
      const profile=trial ? {...base,model:trial.model} : base;
      const started=performance.now();
      const response=await ai.fetchImpl('https://api.openai.com/v1/responses',{
        method:'POST',headers:{Authorization:'Bearer '+ai.apiKey,'Content-Type':'application/json'},
        body:JSON.stringify(associationRequest(pair,profile,trial?.examples)),signal:AbortSignal.timeout(profile.timeoutMs)
      });
      if(!response.ok) throw Error('replay failed');
      const data=await response.json();
      if(data.status!=='completed') throw Error('incomplete replay');
      const output=data.output.flatMap(r=>(r.content||[]).filter(p=>p.type==='output_text').map(p=>p.text)).join('');
      const elapsedMs=Math.round(performance.now()-started);
      const saved=await save({id:randomUUID(),at,words:[pair[0],...middleOf(output,pair),pair[1]]},key);
      if (!trial || !saved) return saved;
      return {...saved, elapsedMs, inputTokens:data.usage?.input_tokens,
        cachedTokens:data.usage?.input_tokens_details?.cached_tokens,
        outputTokens:data.usage?.output_tokens};
    } finally { running.delete(key); }
  }
  return {ready,save,list,rate,replay,practice};
}
