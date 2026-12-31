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
export function createGreetings(db){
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
    if(action==='pair'||action==='unlink'){
      if(action==='pair'){
        if(!/^[a-f0-9]{64}$/.test(proof))throw Error('URLを確認してください');
        await sql('INSERT INTO koguma_links(host,verifier) VALUES($1,$2) ON CONFLICT(host) DO UPDATE SET verifier=$2',[host,hash(proof)]);
      }else await sql('DELETE FROM koguma_links WHERE host=$1',[host]);
      await loading;expiry=0;
      for(let i=queue.length-1;i>=0;i--)if(queue[i].host===host)queue.splice(i,1);
      return {ok:true};
    }
    if(!userId)throw Error('IDが必要です');
    if(action==='forget')await sql('DELETE FROM koguma_names WHERE host=$1 AND uid=$2',[host,userId]);
    return {name:(await sql('SELECT name FROM koguma_names WHERE host=$1 AND uid=$2',[host,userId])).rows[0]?.name||''};
  }
  async function poll(proof,since){
    if(!/^[a-f0-9]{64}$/.test(proof))return null;
    const link=(await settings()).find(l=>l.verifier===hash(proof));
    if(!link)return null;
    const now=Date.now();
    return {now,calls:queue.filter(c=>c.host===link.host&&c.at>Math.max(now-45000,Number(since)||0)).map(c=>c.reply)};
  }
  function event(session,e){
    if(!session.recordingEnabled||e.source==='initial'||!e.id)return Promise.resolve(false);
    const host=stream(session.username),uid=String(e.userId),key=host+':'+uid;
    const join=e.type==='join',request=join?null:parseName(e.text),birth=join?null:parseBirthday(e.text);
    if(!join&&!birth&&!request)return Promise.resolve(false);
    const task=(chain.get(key)||Promise.resolve()).then(async()=>{
      if(!(await settings()).some(l=>l.host===host))return false;
      if(!stable(e)||String(e.userId)===String(e.nickname).toLowerCase()&&!e.uniqueId)return true;
      const id=key+':'+e.type+':'+e.id,now=Date.now(),day=japanCalendarDay(now);
      if(recent.has(id))return true;
      if(join&&recent.get(key)>now-90000)return true;
      const sql=(q,...args)=>db().query(q,args);
      const row=(await sql('SELECT (SELECT name FROM koguma_names WHERE host=$1 AND uid=$2) AS name,(SELECT birthday FROM listener_birthdays WHERE user_id=$2) AS birthday',host,uid)).rows[0];
      let name=row.name,text='',kind='learn';
      if(join){
        const greeting=row.birthday&&birthdayGreeting(birthdayLabel(row.birthday),new Date(now));
        if(greeting){
          const claimed=await sql('INSERT INTO koguma_days(host,uid,day) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING day',host,uid,day);
          if(!claimed.rows.length)return true;
        }
        kind=greeting?'special':'welcome';
        text=greeting||(name?'おかえり！':'いらっしゃい！');
        recent.set(key,now);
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
      queue.push({host,at:Date.now(),reply:{id:randomUUID(),name:name||Array.from(e.nickname||e.uniqueId||'ゲスト').slice(0,16).join('')+'さん',photo,text,kind}});
      while(queue.length>120||queue[0]?.at<now-45000)queue.shift();
      return true;
    }).catch(()=>{console.warn('Koguma greeting unavailable');return false});
    chain.set(key,task);task.finally(()=>{if(chain.get(key)===task)chain.delete(key)});
    return task;
  }
  return {event,poll,admin};
}
