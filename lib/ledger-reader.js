import {Worker} from 'node:worker_threads';

export const installReader=`
  CREATE INDEX IF NOT EXISTS ledger_name_v1 ON ledger_profiles_v1(display_name_sort,last_seen_at DESC,user_id);
  CREATE OR REPLACE FUNCTION ledger_changed_v1() RETURNS trigger LANGUAGE plpgsql AS $body$
  BEGIN
    IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND OLD.user_id<>NEW.user_id) THEN
      PERFORM pg_notify('ledger_changed_v1',OLD.user_id);
    END IF;
    IF TG_OP<>'DELETE' THEN PERFORM pg_notify('ledger_changed_v1',NEW.user_id); END IF;
    RETURN NULL;
  END $body$;
  CREATE OR REPLACE TRIGGER ledger_change_v1 AFTER INSERT OR DELETE OR UPDATE OF
    user_id,latest_nickname,latest_unique_id,first_seen_at,last_seen_at,profile_follower_count,
    profile_following_count,notes,is_blocked,needs_attention,welcome_notice
    ON listeners FOR EACH ROW EXECUTE FUNCTION ledger_changed_v1();
  CREATE OR REPLACE TRIGGER ledger_change_v1 AFTER INSERT OR DELETE OR UPDATE ON
    listener_stream_stats FOR EACH ROW EXECUTE FUNCTION ledger_changed_v1();`;

export const removeReader=`
  DROP TRIGGER IF EXISTS ledger_change_v1 ON listeners;
  DROP TRIGGER IF EXISTS ledger_change_v1 ON listener_stream_stats;
  DROP FUNCTION IF EXISTS ledger_changed_v1();
  DROP INDEX IF EXISTS ledger_name_v1;`;

export class LedgerReader {
  constructor(workerData) {
    this.status={state:'starting'};
    this.seq=0;
    this.jobs=new Map();
    this.attempts=0;
    this.start(workerData);
  }
  start(workerData) {
    const retry=code=>{
      this.close(code);
      if(this.attempts++<3)
        this.retryTimer=setTimeout(()=>this.start(workerData),60000*this.attempts).unref();
    };
    this.status={state:'starting'};
    try {
    this.worker=new Worker(new URL('./ledger-worker.js',import.meta.url),{workerData,execArgv:[]});
    } catch {return retry('start');}
    const worker=this.worker;
    this.worker.on('error',()=>{if(this.worker===worker)retry('error');});
    this.worker.on('exit',()=>{if(this.worker===worker)retry('exit');});
    this.worker.on('message',message=>{
      if(this.worker!==worker)return;
      if(message.state==='unavailable') return retry(message.code);
      if(message.state==='ready')this.attempts=0;
      if(message.state) this.status=message;
      else this.jobs.get(message.id)?.(message.result);
    });
  }
  close(code='closed'){
    clearTimeout(this.retryTimer);
    this.status={state:'unavailable',code};
    if(!this.worker)return;
    void this.worker.terminate();
    this.worker=null;
    for(const resolve of this.jobs.values())resolve(null);
  }
  find(options) {
    if(this.status.state!=='ready'||!this.worker||this.jobs.size>=4)return null;
    const id=++this.seq;
    return new Promise(resolve=>{
      const timer=setTimeout(()=>this.jobs.get(id)?.(null),5000);
      this.jobs.set(id,result=>{clearTimeout(timer);this.jobs.delete(id);resolve(result);});
      this.worker.postMessage({id,options});
    });
  }
}
