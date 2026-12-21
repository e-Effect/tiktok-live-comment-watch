import {removeReader} from './ledger-reader.js';
// Only the operator starts a build. A ready view is published after the last
// batch; the original ledger remains authoritative for every displayed row.
const columns = ['user_id','first_seen_at','last_seen_at','profile_follower_count',
  'profile_following_count','is_blocked','needs_attention','welcome_notice'];
const target = [...columns,'needle','display_name_sort'];
const values = alias => [
  ...columns.map(k=>alias+'.'+k),
  `LOWER(normalize(${alias}.user_id || ' ' || ${alias}.latest_unique_id || ' ' || ${alias}.latest_nickname || ' ' || ${alias}.notes, NFKC))`,
  `LOWER(COALESCE(NULLIF(${alias}.latest_nickname,''), NULLIF(${alias}.latest_unique_id,''),${alias}.user_id))`
].join(', ');

export const directorySchema = `
  CREATE TABLE IF NOT EXISTS ledger_profiles_v1 (
    user_id TEXT PRIMARY KEY, first_seen_at TIMESTAMPTZ, last_seen_at TIMESTAMPTZ,
    profile_follower_count BIGINT, profile_following_count BIGINT,
    is_blocked BOOLEAN, needs_attention BOOLEAN, welcome_notice BOOLEAN,
    needle TEXT, display_name_sort TEXT
  ) WITH (fillfactor=85);
  CREATE OR REPLACE FUNCTION ledger_sync_profile_v1() RETURNS trigger LANGUAGE plpgsql AS $body$
  BEGIN
    IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND OLD.user_id<>NEW.user_id) THEN
      -- During a build a batch may still see the deleted version. Reserve
      -- its key so an older snapshot cannot resurrect the profile.
      IF to_regclass('ledger_ready_v1') IS NULL THEN
        INSERT INTO ledger_profiles_v1 (user_id) VALUES (OLD.user_id)
        ON CONFLICT(user_id) DO UPDATE SET needle=NULL;
      ELSE
        DELETE FROM ledger_profiles_v1 WHERE user_id=OLD.user_id;
      END IF;
    END IF;
    IF TG_OP<>'DELETE' THEN
      INSERT INTO ledger_profiles_v1 (${target}) VALUES (${values('NEW')})
      ON CONFLICT(user_id) DO UPDATE SET
      ${target.slice(1).map(k=>k+'=EXCLUDED.'+k).join(',')};
    END IF;
    RETURN NULL;
  END $body$;
  CREATE OR REPLACE TRIGGER ledger_profile_sync_v1
    AFTER INSERT OR DELETE OR UPDATE OF ${columns}, latest_unique_id, latest_nickname, notes
    ON listeners FOR EACH ROW EXECUTE FUNCTION ledger_sync_profile_v1();
`;

export const directoryReady = `SELECT to_regclass('ledger_ready_v1') IS NOT NULL
  AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='listeners'::regclass
    AND tgname='ledger_profile_sync_v1' AND tgenabled IN ('O','A')) AS ready`;

export const directoryBatch = `INSERT INTO ledger_profiles_v1 (${target})
  SELECT ${values('p')} FROM listeners p
  WHERE p.ctid >= $1::tid AND p.ctid < $2::tid
  ON CONFLICT(user_id) DO NOTHING`;

export const publishDirectory = `CREATE OR REPLACE VIEW ledger_ready_v1 AS
  SELECT * FROM ledger_profiles_v1 WHERE needle IS NOT NULL`;
export const removeDirectory = `${removeReader} DROP TRIGGER IF EXISTS ledger_profile_sync_v1 ON listeners;
  DROP VIEW IF EXISTS ledger_ready_v1;
  DROP FUNCTION IF EXISTS ledger_sync_profile_v1();
  DROP TABLE IF EXISTS ledger_profiles_v1`;

export async function buildDirectory(pool, progress, quiet, remove=false) {
  const client=await pool.connect();
  try {
    const run=(text,values)=>client.query({text,values,query_timeout:35000});
    if (!(await run('SELECT pg_try_advisory_lock(20261221,54) AS ok')).rows[0].ok) throw Error('busy');
    await run("SET lock_timeout='1500ms'");
    if(!quiet()) throw Error('not idle');
    if(remove) {
      await run(removeDirectory);
      progress.state='disabled';
      return;
    }
    if(!(await run(directoryReady)).rows[0].ready) {
      await run(directorySchema);
      const blocks=Number((await run("SELECT pg_relation_size('listeners')/current_setting('block_size')::int AS n")).rows[0].n);
      progress.blocks=blocks;
      // TID range scans avoid random profile lookups and long transactions.
      // Concurrent inserts and edits win over backfill via ON CONFLICT.
      for(let start=0; start<blocks; start+=1024) {
        if(!quiet()) throw Error('not idle');
        const end=Math.min(start+1024,blocks);
        await run(directoryBatch,[`(${start},0)`,`(${end},0)`]);
        progress.done=end;
        await new Promise(resolve=>setTimeout(resolve,75));
      }
      if(!quiet()) throw Error('not idle');
      await run('ANALYZE ledger_profiles_v1');
      if(!quiet()) throw Error('not idle');
      await run(publishDirectory);
    }
    progress.state='ready';
  } finally {
    client.release(true);
  }
}
