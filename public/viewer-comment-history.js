import {formatObservedWatchTime} from './listener-history-format.js?v=20261110-watch1';

const commentHistoryLimit=40;

export function historyUrl(userId,username) {
  return `/api/listeners/${encodeURIComponent(userId)}/history?${new URLSearchParams({kind:'comments',limit:String(commentHistoryLimit),includeVisits:'1',deferVisits:'1',includeAnswers:'1',flags:'1',username})}`;
}

export function tiktokProfileUrl(uniqueId) {
  const id=String(uniqueId||'').trim().replace(/^@/,'');
  return /^[a-zA-Z0-9._]{1,24}$/.test(id) && !/^unknown$/i.test(id) ? `https://www.tiktok.com/@${encodeURIComponent(id)}` : '';
}

export function setupCommentHistory(list,getContext,onMarksChanged=()=>{}) {
  const dialog=document.getElementById('viewerCommentHistory');
  const title=document.getElementById('viewerCommentHistoryTitle');
  const status=document.getElementById('viewerCommentHistoryStatus');
  const results=document.getElementById('viewerCommentHistoryItems');
  const visits=document.getElementById('viewerRecentVisits');
  const visitStatus=document.getElementById('viewerRecentVisitsStatus');
  const visitResults=document.getElementById('viewerRecentVisitsItems');
  const keyForm=document.getElementById('viewerCommentHistoryKeyForm');
  const keyInput=document.getElementById('viewerCommentHistoryKey');
  const retry=document.getElementById('viewerCommentHistoryRetry');
  const profile=document.getElementById('viewerCommentHistoryProfile');
  const profileStatus=document.getElementById('viewerCommentHistoryProfileStatus');
  const storageKey='tiktok-listener-admin-key';
  const topic=document.getElementById('viewerPreviousTopic');
  const answerSection=document.getElementById('viewerPerformanceAnswers');
  function showAnswers(items){
    if(!answerSection)return;
    answerSection.hidden=!items?.length;
    const list=document.getElementById('viewerPerformanceAnswerList');list.replaceChildren();
    for(const item of items||[]){
      const line=document.createElement('p'),date=document.createElement('strong');
      date.textContent=new Date(item.at).toLocaleDateString('ja-JP',{timeZone:'Asia/Tokyo'});
      line.append(date,'　',item.summary);list.append(line);
    }
  }
  async function loadTopic(key,ticket,signal) {
    if(!topic || !target.sessionId)return;
    const text=document.getElementById('viewerPreviousText'),date=document.getElementById('viewerPreviousDate');
    topic.hidden=false;date.textContent='';text.textContent='確認中…';
    try {
      const r=await fetch('/api/listeners/previous-comment-note',{method:'POST',
        headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},
        body:JSON.stringify({sessionId:target.sessionId,userId:target.userId}),signal,cache:'no-store'});
      if(!r.ok)throw Error();
      const data=await r.json();
      if(ticket!==revision||!dialog.open)return;
      date.textContent=data.at?new Date(data.at).toLocaleDateString('ja-JP',{timeZone:'Asia/Tokyo'}):'';
      text.textContent=data.note||(data.at?'まとめられる話題はありません。':'以前の配信でのコメント記録はありません。');
    } catch {if(ticket===revision&&dialog.open)text.textContent='現在、要約を表示できません。';}
  }
  let target=null,controller=null,revision=0;
  const flags=document.getElementById('viewerFlags'), flagStatus=document.getElementById('viewerFlagStatus');
  const controls={goodImpression:document.getElementById('viewerGood'),needsAttention:document.getElementById('viewerAttention'),giftExcluded:document.getElementById('viewerExcluded')};
  function showFlags(values) {
    flags.hidden=false;
    flagStatus.textContent=values?'':'台帳の印を取得できません。再取得してください。';
    for(const [field,input] of Object.entries(controls)){
      input.checked=values?.[field]===true;
      input.disabled=!values;
    }
  }
  for(const [field,input] of Object.entries(controls)) input.addEventListener('change',async()=>{
    if(flags.hidden||input.disabled||!target||!dialog.open)return;
    const ticket=revision,value=input.checked,userId=target.userId;
    for(const control of Object.values(controls))control.disabled=true;
    flagStatus.textContent='保存中…';
    try {
      const response=await fetch('/api/listeners/'+encodeURIComponent(userId),{method:'PATCH',
        headers:{Authorization:'Bearer '+localStorage.getItem(storageKey),'Content-Type':'application/json'},
        body:JSON.stringify({[field]:value})});
      if(!response.ok)throw Error();
      const updated=await response.json();
      onMarksChanged();
      if(ticket!==revision||!dialog.open)return;
      showFlags(updated);flagStatus.textContent='保存済み';
    }catch{
      if(ticket!==revision||!dialog.open)return;
      input.checked=!value;flagStatus.textContent='保存を確認できません。再取得してください。';
    }
  });
  const cancel=()=>{revision++;controller?.abort();controller=null;flags.hidden=true;};
  const clearVisits=()=>{visits.hidden=true;visitStatus.textContent='';visitResults.replaceChildren();};
  async function loadVisits(key,ticket,signal) {
    visits.hidden=false;
    visitStatus.textContent='来訪履歴を読み込んでいます…';
    const query=new URLSearchParams({kind:'visits',recentOnly:'1',username:target.username});
    try {
      const response=await fetch(`/api/listeners/${encodeURIComponent(target.userId)}/history?${query}`,
        {headers:{Authorization:`Bearer ${key}`},signal,cache:'no-store'});
      const data=response.ok?await response.json():null;
      if(ticket===revision && dialog.open)showVisits(data?.recentVisits);
    }catch(error){
      if(error.name!=='AbortError' && ticket===revision && dialog.open)showVisits(null);
    }
  }
  function showVisits(items) {
    visits.hidden=false;
    visitStatus.textContent=!Array.isArray(items)?'来訪履歴を取得できませんでした。'
      :items.length?'':'保存済みの来訪記録はありません。';
    for(const item of Array.isArray(items)?items.slice(0,5):[]){
      const row=document.createElement('li'),date=document.createElement('span');
      const at=new Date(item.enteredAt||item.firstSeenAt||NaN);
      date.textContent=(item.enteredAt?'入室通知 ':'初回検知 ')+(Number.isNaN(at.getTime())?'日時不明':at.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'}));
      row.append(date);
      const duration=Number(item.observedStayMs);
      const measured=Number.isFinite(duration)&&duration>0;
      const stay=document.createElement('span');
      stay.className='viewer-recent-stay'+(measured?'':' is-unmeasured');
      stay.textContent=formatObservedWatchTime(item.observedStayMs);
      row.append(stay);
      visitResults.append(row);
    }
  }
  function showProfile(uniqueId) {
    const url=tiktokProfileUrl(uniqueId);
    profile.hidden=!url;
    if(url)profile.href=url;else profile.removeAttribute('href');
    profileStatus.textContent=url?'':'TikTok ID未取得';
  }
  async function loadProfile(key,ticket,signal) {
    if(tiktokProfileUrl(target.uniqueId))return;
    profileStatus.textContent='TikTok IDを確認中…';
    try {
      const response=await fetch(`/api/listeners/${encodeURIComponent(target.userId)}?${new URLSearchParams({username:target.username})}`,{headers:{Authorization:`Bearer ${key}`},signal,cache:'no-store'});
      if(!response.ok)throw Error();
      const data=await response.json();
      if(ticket!==revision || !dialog.open)return;
      target.uniqueId=data.listener?.uniqueId||'';
      showProfile(target.uniqueId);
    }catch(error){if(error.name!=='AbortError' && ticket===revision && dialog.open)showProfile('');}
  }
  document.getElementById('viewerCommentHistoryClose').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('close',()=>{cancel();keyInput.value='';});
  dialog.addEventListener('click',event=>{if(event.target===dialog){const r=dialog.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)dialog.close();}});
  async function load(key) {
    cancel();const ticket=revision;controller=new AbortController();
    results.replaceChildren();clearVisits();retry.hidden=true;
    if(topic)topic.hidden=true;
    if(!key){keyForm.hidden=false;status.textContent='履歴を見るには台帳の管理キーを入力してください。';keyInput.focus();return;}
    keyForm.hidden=true;status.textContent='履歴を読み込んでいます…';
    loadProfile(key,ticket,controller.signal);
    try {
      const response=await fetch(historyUrl(target.userId,target.username),{headers:{Authorization:`Bearer ${key}`},signal:controller.signal,cache:'no-store'});
      if(ticket!==revision || !dialog.open)return;
      if(response.status===401 || response.status===403){keyForm.hidden=false;status.textContent='管理キーを確認して入力してください。';keyInput.focus();return;}
      if(!response.ok)throw Error('履歴を取得できませんでした。「再取得」でお試しください。');
      const data=await response.json();
      if(ticket!==revision || !dialog.open)return;
      const changedKey=localStorage.getItem(storageKey)!==key;
      localStorage.setItem(storageKey,key);keyInput.value='';
      if(changedKey)onMarksChanged();
      showFlags(data.flags);
      if(data.visitsDeferred)void loadVisits(key,ticket,controller.signal);
      else showVisits(data.recentVisits);
      showAnswers(data.performanceAnswers);
      void loadTopic(key,ticket,controller.signal);
      const items=(data.items||[]).slice(0,commentHistoryLimit);
      status.textContent=items.length?`保存済みの最新${items.length}件です。直前のコメントは保存待ちの場合があります。`:'保存済みのコメントはまだありません。';
      for(const item of items){
        const row=document.createElement('li'),date=document.createElement('time'),text=document.createElement('p');
        const at=new Date(item.at);date.textContent=Number.isNaN(at.getTime())?'日時不明':at.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'});
        text.className='comment-text';text.textContent=String(item.text||'');row.append(date,text);results.append(row);
      }
      retry.hidden=false;
    }catch(error){if(error.name!=='AbortError' && ticket===revision){status.textContent=error.message;retry.hidden=false;}}
  }
  keyForm.addEventListener('submit',event=>{event.preventDefault();load(keyInput.value.normalize('NFKC').trim());});
  retry.addEventListener('click',()=>load(localStorage.getItem(storageKey)||''));
  const open=row=>{
    const context=getContext();
    if(!row?.dataset.userId || !context?.username)return;
    cancel();target={userId:row.dataset.userId,username:context.username,sessionId:context.sessionId,uniqueId:row.dataset.uniqueId||''};
    showAnswers([]);
    if(topic)topic.hidden=true;
    showProfile(context.preview?'':target.uniqueId);
    title.textContent=`${row.dataset.userName||target.userId}さんの履歴`;
    if(!dialog.open)dialog.showModal();
    if(context.preview){results.replaceChildren();clearVisits();keyForm.hidden=true;retry.hidden=true;status.textContent='テスト表示では保存された履歴はありません。';return;}
    load(localStorage.getItem(storageKey)||'');
  };
  for(const root of (Array.isArray(list)?list:[list]).filter(Boolean)) {
    root.addEventListener('click',event=>{
      if(event.target.closest('a,button,input,select,textarea') || window.getSelection()?.toString())return;
      open(event.target.closest('[data-comment-history][data-user-id]'));
    });
    root.addEventListener('keydown',event=>{
      if(event.repeat || (event.key!=='Enter' && event.key!==' '))return;
      const row=event.target.closest('[data-comment-history][data-user-id]');
      if(row && event.target===row){event.preventDefault();open(row);}
    });
  }
}
