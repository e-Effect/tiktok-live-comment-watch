import {day} from './koron-score.js';

const milestones=new Set([3,5,7,10,15,20,30,50,100]);

// The current heart can arrive before its score batch commits. Count today exactly once.
export function welcomeScene(rows,today){
 let consecutive=1,best=0,previous=0,visits=0,last=null;
 for(const {day:d,present} of rows){
   if(d>=today)continue;
   if(present){
     visits++;previous++;last=d;
   }else{
     best=Math.max(best,previous);
     previous=0;
   }
 }
 consecutive+=previous;
 if(milestones.has(consecutive))return 'WarmDay'+consecutive;
 if(best>=3&&consecutive===best+1)return 'WarmDayBest';
 if(visits===1)return 'WarmAgain';
 if(visits===2)return 'WarmRemember';
 return last===today-1?'WarmYesterday':'WarmHome';
}
export async function chooseWelcome(pool,uid,now){
 const today=day(now);
 const {rows}=await pool.query({
   text:`SELECT d.day,v.uid IS NOT NULL AS present FROM koron_days d
         LEFT JOIN koron_daily v ON v.day=d.day AND v.uid=$1
         WHERE d.day<$2 ORDER BY d.day`,
   values:[uid,today],query_timeout:1200
 });
 return welcomeScene(rows,today);
}

// Admin only. A small keyset page, with no interaction text or sample records.
export async function friendsPage(pool,host,cursor){
 if(host!=='mentalist_k'||!/^\d{0,24}$/.test(cursor)||process.env.KORON_FRIENDS==='off')throw Error('unavailable');
 const {rows}=await pool.query(`SELECT f.uid, f.score,
   COALESCE(NULLIF(n.name,''),NULLIF(l.latest_nickname,''),NULLIF(l.latest_unique_id,''),'未登録') AS name,
   l.latest_unique_id AS handle
   FROM koron_scores f LEFT JOIN listeners l ON l.user_id=f.uid
   LEFT JOIN koguma_names n ON n.uid=f.uid AND n.host='mentalist_k'
   WHERE f.uid>$1 ORDER BY f.uid LIMIT 31`,[cursor]);
 return {items:rows.slice(0,30),next:rows.length>30?rows[29].uid:null};
}
