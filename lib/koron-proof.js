import {randomUUID} from 'node:crypto';

// The viewer's broader first-visit warnings are not evidence for a public scene.
export function firstProof(db){
  const seen=new Map();
  let pending=0;
  return async function lookup(session,event,lease,valid){
    const uid=String(event.userId||''),room=String(session.roomId||'');
    const now=Date.now(),key=room+':'+uid;
    if(lease.mode!=='live'||!session.recordingEnabled||event.source==='initial'||
       session.mode!=='collector'||!room||!session.id||!Number.isSafeInteger(session.startedAt)||
       !/^\d{8,24}$/.test(uid)||typeof event.userId==='number'&&!Number.isSafeInteger(event.userId)||
       !/^初見です[!。]*$/u.test(String(event.text||'').normalize('NFKC').trim())||
       !(event.at>=lease.start&&event.at<=now+2000&&event.at>=now-45000)||pending>=3)return;
    const last=seen.get(key);
    if(last&&(last.sent||last.at+15000>now))return;
    if(seen.size>=4096)seen.delete(seen.keys().next().value);
    const mark={at:now,sent:false};
    seen.set(key,mark);pending++;
    try{
      const {rows}=await db().query({
        text:`/* koron:proof */
          SELECT k.kind, previous.event_at AS at
          FROM (VALUES ('comment'),('gift')) k(kind)
          CROSS JOIN LATERAL (
            SELECT e.event_at
            FROM live_events e JOIN live_sessions s ON e.session_id=s.id
            WHERE e.user_id=$1 AND e.event_type=k.kind
              AND LOWER(e.stream_username)='mentalist_k'
              AND LOWER(s.stream_username)='mentalist_k'
              AND s.room_id<>'' AND s.room_id<>$2 AND s.id<>$3
              AND e.event_at<$4 AND s.started_at<$4
            ORDER BY e.event_at DESC LIMIT 1
          ) previous
          ORDER BY (previous.event_at AT TIME ZONE 'Asia/Tokyo')::date DESC, k.kind DESC LIMIT 1`,
        values:[uid,room,session.id,new Date(session.startedAt)],query_timeout:3000
      });
      const row=rows[0];
      if(!row||!valid()||room!==String(session.roomId)||!session.recordingEnabled||
         !['gift','comment'].includes(row.kind))return;
      const at=new Date(row.at).getTime();
      if(!(at>0&&at<session.startedAt))return;
      const day=new Date(at+9*3600000);
      mark.sent=true;
      return {kind:'firstCard',id:randomUUID(),name:Array.from(String(event.nickname||event.uniqueId||'ゲスト').trim()).slice(0,24).join('')||'ゲスト',
        proof:{kind:row.kind,when:(day.getUTCMonth()+1)+'/'+day.getUTCDate()+'に'}};
    }catch{return}finally{pending--}
  };
}
