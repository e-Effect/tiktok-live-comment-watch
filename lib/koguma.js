import {chooseWelcome,friendsPage} from './koron-visits.js';
import {createHash,randomUUID} from 'node:crypto';
import {birthdayLabel,japanCalendarDay} from './birthday.js';
const clusters=new Intl.Segmenter('ja',{granularity:'grapheme'});
export function validName(s){
  return typeof s==='string'&&s.length<=96&&s===s.trim()&&s.length>0&&
    !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s.replace(/\u200d/gu,''))&&
    /^[\p{L}\p{N}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d・ー _-]+$/u.test(s)&&
    /[\p{L}\p{N}]/u.test(s)&&[...clusters.segment(s)].length<=12;
}

export function parseName(raw){
  if(typeof raw!=='string'||raw.length>200||/[\r\n\u2028\u2029]/u.test(raw))return null;
  const line=raw.trim();
  if(line==='名前解除')return {kind:'remove'};
  const command=/^名前(?:登録|変更)\s*[:：]\s*(.*)$/u.exec(line);
  const request=/^(?:これから[、 　]*)?(?:私のこと(?:を|は)?|私を|僕を)?[「『]?(.+?)[」』]?\s*(?:って呼んで(?:ください|下さい|ね)?|と呼んで(?:ください|下さい))[！!。]?$/u.exec(line);
  if(!command&&!request)return null;
  const name=(command||request)[1].trim().normalize('NFC');
  if(!validName(name))return {kind:'invalid'};
  return {kind:'set',name};
}


const date = String.raw`(\d{1,2})(?:月(\d{1,2})日|/(\d{1,2}))`;
const label = '(?:お)?(?:誕生日|たんじょうび)';
const command = new RegExp('^誕生日(?:登録|変更)?:'+date+'[!。]*$');
const sentence = new RegExp('^(?:(?:私|わたし|僕|ぼく|俺)の)?'+label+'は、?'+date+'(?:です|だよ)?[!。]*$');

export function parseBirthday(raw){
  if(typeof raw!=='string'||raw.length>120||/[\r\n\u2028\u2029]/u.test(raw))return null;
  const line=raw.normalize('NFKC').replace(/ /g,'');
  const match=sentence.exec(line)||command.exec(line);
  if(!match)return null;
  const month=Number(match[1]),day=Number(match[2]||match[3]);
  if(month<1||month>12||day<1||day>new Date(Date.UTC(2000,month,0)).getUTCDate())return null;
  return {kind:'set',date:month+'月'+day+'日'};
}

export function birthdayGreeting(date,now=new Date()){
  if(!date)return null;
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Tokyo',year:'numeric',month:'numeric',day:'numeric'}).formatToParts(now);
  const {year,month,day}=Object.fromEntries(parts.map(p=>[p.type,Number(p.value)]));
  for(const [offset,text] of [[0,'お誕生日\nおめでとう！'],[1,'明日が\nお誕生日だね！'],[7,'もうすぐ\nお誕生日だね！'],[-1,'昨日が\nお誕生日だね！']]){
    const d=new Date(Date.UTC(year,month-1,day+offset));
    if(date===(d.getUTCMonth()+1)+'月'+d.getUTCDate()+'日')return text;
  }
  return null;
}


const hash=s=>createHash('sha256').update(s).digest('hex');
const stream=s=>String(s??'').trim().replace(/^@/,'').toLowerCase();
const stable=e=>/^\d{8,24}$/.test(e.userId) || (e.uniqueId && stream(e.uniqueId)===stream(e.userId) && /^[a-z0-9_.]{2,32}$/.test(stream(e.userId)));
import {collect} from './koron-company.js';
import {firstProof} from './koron-proof.js';
export function createGreetings(db){
  const lookup=firstProof(db);
  // Renew only while the paired display is actively polling in live mode.
  const leases=new Map();
  let config,expiry=0,loading;
  const chain=new Map(),recent=new Map(),queue=[],removals=new Map();
  async function settings(){
    if(Date.now()<expiry)return config;
    if(!loading)loading=db().query('SELECT * FROM koguma_links').then(r=>{
      config=r.rows;expiry=Date.now()+30000;return config;
    }).finally(()=>{loading=null});
    return loading;
  }
  async function admin({username,proof,userId,action}){
    const host=stream(username);
    if(!/^[a-z0-9_.]{1,32}$/.test(host))throw Error('配信者IDを指定してください');
    const sql=(q,args)=>db().query(q,args);
    if(action==='friends')return friendsPage(db(),host,String(userId??''));
    if(action==='pair'||action==='unlink'){
      if(action==='pair'){
        if(!/^[a-f0-9]{64}$/.test(proof))throw Error('URLを確認してください');
        await sql('INSERT INTO koguma_links(host,verifier) VALUES($1,$2) ON CONFLICT(host) DO UPDATE SET verifier=$2',[host,hash(proof)]);
      }else await sql('DELETE FROM koguma_links WHERE host=$1',[host]);
      await loading;expiry=0;
      leases.delete(host);
      for(let i=queue.length-1;i>=0;i--)if(queue[i].host===host)queue.splice(i,1);
      return {ok:true};
    }
    if(!userId)throw Error('IDが必要です');
    if(action==='forget')await sql('DELETE FROM koguma_names WHERE host=$1 AND uid=$2',[host,userId]);
    return {name:(await sql('SELECT name FROM koguma_names WHERE host=$1 AND uid=$2',[host,userId])).rows[0]?.name||''};
  }
  async function poll(proof,since,mode){
    if(!/^[a-f0-9]{64}$/.test(proof))return null;
    const link=(await settings()).find(l=>l.verifier===hash(proof));
    if(!link)return null;
    const now=Date.now();
    let lease=leases.get(link.host);
    if(!['live','anonymous','memories','off'].includes(mode))return {now,calls:[]};
    if(mode==='off'){
      leases.delete(link.host);
      return {now,calls:[],mode};
    }
    if(!lease||lease.until<=now||lease.mode!==mode){
      lease={mode,start:now,remember:mode!=='anonymous',gifts:mode!=='memories'};
      leases.set(link.host,lease);
    }
    lease.until=now+12000;
    const company=collect(lease);
    const calls=queue.filter(c=>c.lease===lease&&c.at>Math.max(now-45000,Number(since)||0)).map(c=>c.reply);
    return {now,mode,...(company?{company}:{}),calls:calls.filter(c=>c.kind!=='firstCard'),
      ...(mode==='live'&&link.host==='mentalist_k'?{proofs:calls.filter(c=>c.kind==='firstCard')}:{})};
  }
  function event(session,e){
    if(!session.recordingEnabled||e.source==='initial'||!e.id)return Promise.resolve(false);
    const host=stream(session.username),uid=String(e.userId),key=host+':'+uid;
    const lease=leases.get(host),gift=e.type==='gift',heart=gift&&e.isHeartMe;
    if(!lease||lease.until<=Date.now()||e.type==='join'||!(gift?lease.gifts:lease.remember))return Promise.resolve(false);
    if(!gift&&host==='mentalist_k'&&lease.mode==='live'&&String(e.text).includes('初見')){
      lookup(session,e,lease,()=>leases.get(host)===lease&&lease.until>Date.now()).then(reply=>{
        if(!reply)return;
        queue.push({host,lease,at:Date.now(),reply});
        while(queue.length>120)queue.shift();
      }).catch(()=>{});
    }
    const request=gift?null:parseName(e.text),birth=gift?null:parseBirthday(e.text);
    if(!gift&&!birth&&!request)return Promise.resolve(false);
    const task=(chain.get(key)||Promise.resolve()).then(async()=>{
      if(leases.get(host)!==lease||lease.until<=Date.now())return false;
      if(!stable(e)||String(e.userId)===String(e.nickname).toLowerCase()&&!e.uniqueId)return true;
      const id=key+':'+e.type+':'+e.id,now=Date.now(),day=japanCalendarDay(now);
      if(recent.has(id))return true;
      const sql=(q,...args)=>db().query(q,args);
      const row=lease.remember&&(!gift||heart)?(await sql('SELECT (SELECT name FROM koguma_names WHERE host=$1 AND uid=$2) AS name,(SELECT birthday FROM listener_birthdays WHERE user_id=$2) AS birthday',host,uid)).rows[0]:{};
      if(leases.get(host)!==lease||lease.until<=Date.now())return false;
      let name=row.name,text='',kind='learn',scene;
      if(heart){
        const meeting=lease.remember?await sql('INSERT INTO koguma_meetings(host,uid,day,first_day) VALUES($1,$2,$3,$3) ON CONFLICT(host,uid) DO UPDATE SET day=$3 WHERE koguma_meetings.day<$3 RETURNING day=first_day AS first',host,uid,day):null;
        if(meeting&&!meeting.rows.length)return true;
        const first=meeting?.rows[0].first;
        const greeting=!first&&row.birthday&&birthdayGreeting(birthdayLabel(row.birthday),new Date(now));
        kind=greeting?'special':'welcome';
        if(meeting&&!greeting&&host==='mentalist_k'&&lease.mode==='live'&&process.env.KORON_FRIENDS!=='off'){
          scene=first?'WarmFirst':await chooseWelcome(db(),uid,now).catch(()=>'WarmHome');
          if(leases.get(host)!==lease||lease.until<=Date.now())return false;
        }
        text=first?'はじめまして！':greeting||(meeting?'おかえり！':'いらっしゃい！');
      }else if(gift){
        kind='gift';
      }else if(birth){
        const date=birth.date.match(/\d+/g).map(s=>s.padStart(2,'0')).join('-');
        if(date===row.birthday){kind='known';text='誕生日\n知ってるよ！'}
        else {
          const result=await session.checkBirthday({...e,kogumaDate:date});
          if(!result)return true;
          text=result.birthday===date?birth.date+'だね！\n覚えたよ！':'変更のおねがい\n届いたよ！';
        }
      }else if(request.kind==='set'){
        if(/(?:死ね|ころす|殺す|ちんこ|まんこ|セックス|おっぱい|うんこ|\d{8,}|公式運営|管理者)/iu.test(request.name.normalize('NFKC')))return true;
        name=request.name;
        await sql('INSERT INTO koguma_names(host,uid,name) VALUES($1,$2,$3) ON CONFLICT(host,uid) DO UPDATE SET name=$3',host,uid,name);
        removals.delete(key);
      }else if(request.kind==='remove'&&name){
        if(removals.get(key)>now){
          await admin({username:host,userId:uid,action:'forget'});name=null;removals.delete(key);text='元に戻したよ！';
        }else{
          removals.set(key,now+60000);text='もう一度「名前解除」\nで解除するよ';
        }
      }else return true;
      recent.set(id,now);
      if(recent.size>5000)for(const [k,v] of recent)if(now-v>120000||recent.size>5000)recent.delete(k);
      for(const [k,v] of removals)if(v<now)removals.delete(k);
      const photo=/^https:\/\/(?:[\w-]+\.)+(?:tiktokcdn(?:-us|-eu)?|tiktok|byteoversea|ibytedtos|muscdn)\.com\//i.test(e.avatarUrl)?e.avatarUrl:'';
      queue.push({host,lease,at:Date.now(),reply:kind==='gift'?{id:randomUUID(),kind,giftId:e.giftId,count:e.repeatCount,...(e.diamondCount>0?{careCoins:e.diamondCount}:{})}:{id:randomUUID(),name:name||Array.from(e.nickname||e.uniqueId||'ゲスト').slice(0,16).join('')+'さん',photo,text,kind,...(scene?{scene}:{})}});
      while(queue.length>120||queue[0]?.at<now-45000)queue.shift();
      return true;
    }).catch(()=>{console.warn('Koguma greeting unavailable');return false});
    chain.set(key,task);task.finally(()=>{if(chain.get(key)===task)chain.delete(key)});
    return task;
  }
  function activeDisplay(username){
    const lease=leases.get(stream(username));
    return lease?.until>Date.now()?lease:null;
  }
  return {event,poll,admin,activeDisplay};
}
