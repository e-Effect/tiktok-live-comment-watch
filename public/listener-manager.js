import {setupRankingStatus} from './ranking-status.js?v=20261023-rank1';
import {setupListenerCount} from './listener-count-status.js?v=20261023-search1';
import {setupScreenshotRecords} from './screenshot-records-panel.js?v=20261029-records2';
import {formatObservedWatchTime} from './listener-history-format.js?v=20261110-watch1';
const storageKey = "tiktok-listener-admin-key";
const state = {
  key: normalizeAdminKey(localStorage.getItem(storageKey)), items: [], summary: {},
  selectedUserId: "", avatarObjectUrls: new Map(),
  detailData: null,
  detailController: null,
  searchController: null,
  searchRevision: 0,
  listenerPage: 0, listenerPageSize: 100, listenerTotal: 0, listenerHasMore:false,
  lastListenerSearch: null, pendingListenerSearch: null, rankingRetryTimer: null
};
const el = Object.fromEntries([...document.querySelectorAll("[id]")].map((node) => [node.id, node]));
const number = new Intl.NumberFormat("ja-JP");
const dateTime = new Intl.DateTimeFormat("ja-JP", { month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit" });
const historyDateTime = new Intl.DateTimeFormat("ja-JP", { year:"numeric", month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit" });
const rankingStatus = setupRankingStatus({button:el.refreshRanking,status:el.rankingStatus,api,username:cleanUsername,
  onComplete:()=>refreshListeners()});
const listenerCount = setupListenerCount({api});
let reservedRequest=0;
async function reservedIds(method="GET",id="") {
  const request=++reservedRequest, scope=el.reservedScope.value.trim();
  el.reservedStatus.textContent="確認中…";
  el.reservedList.replaceChildren();
  try {
    const response=await api("/api/attention-reservations?username="+encodeURIComponent(scope),
      method==="GET"?{}:{method,headers:{"Content-Type":"application/json"},body:JSON.stringify({id})});
    const result=await response.json();
    if(request!==reservedRequest || el.reservedScope.value.trim()!==scope)return;
    if(!response.ok)throw Error(result.error||"台帳にログインしてください");
    for(const handle of result.items){
      const li=document.createElement("li"), button=document.createElement("button");
      button.type="button";button.textContent="解除";
      button.onclick=()=>{if(confirm("@"+handle+" の要注意事前登録を解除しますか？"))reservedIds("DELETE",handle);};
      li.append("@"+handle+" ",button);el.reservedList.append(li);
    }
    if(method==="POST")el.reservedId.value="";
    el.reservedStatus.textContent=(method==="POST"?"登録しました。":method==="DELETE"?"解除しました。":"")+"登録 "+result.items.length+" 件";
  } catch(error){if(request===reservedRequest)el.reservedStatus.textContent=error.message;}
}

document.querySelector('#koronFriends').onclick=async()=>{
  if(cleanUsername().toLowerCase().replace(/^@/,'')!=='mentalist_k')return alert('配信者IDを確認してください');
  const panel=document.createElement('dialog');
  panel.style.cssText='width:min(95vw,940px);max-height:85dvh;overflow:auto;border:0;border-radius:8px;padding:18px;color:#28263a;background:white';
  panel.innerHTML='<form method="dialog"><button style="float:right">閉じる</button></form><h2>ころんの交友関係</h2><section></section><p role="status"></p><button type="button">さらに表示</button>';
  document.body.append(panel);
  panel.onclose=()=>panel.remove();
  panel.showModal();
  const list=panel.querySelector('section'),status=panel.querySelector('p'),more=panel.lastElementChild;
  const labels=['好き度','なつき度','信頼度','親近感','感謝度','期待度','思い出度','遊びたい度'];
  let cursor='';
  more.onclick=async()=>{
    more.disabled=true;status.textContent='読み込み中…';
    try{
      const {items,next}=await koguma('friends',cursor,null,'mentalist_k');
      if(!panel.open)return;
      for(const {name,handle,score:s} of items){
        const row=document.createElement('details'),title=document.createElement('summary');
        row.style.cssText='border-bottom:1px solid #ddd;padding:12px 0';
        title.style.cursor='pointer';
        title.textContent=name+(handle?'  @'+handle:'')+'　来訪 '+s.visits+'日　好き度 '+s.values[0];
        row.append(title);
        const info=document.createElement('p');
        info.textContent='最終集計 '+new Date(s.asOf*86400000).toISOString().slice(0,10)+' 時点　連続 '+s.streak+'日　ハートミー '+s.hearts+'日　コメント '+s.comments+'件　応援 '+s.total+'コイン';
        row.append(info);
        const grid=document.createElement('div');
        grid.style.cssText='display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px';
        labels.forEach((label,i)=>{
          const cell=document.createElement('div'),bar=document.createElement('meter');
          bar.max=100;bar.value=s.values[i];bar.style.width='95%';
          cell.append(label+' '+s.values[i],document.createElement('br'),bar);grid.append(cell);
        });
        row.append(grid);list.append(row);
      }
      cursor=next;more.hidden=!next;
      status.textContent=list.childElementCount?list.childElementCount+'人を表示中':'まだ記録がありません';
    }catch{status.textContent='取得できませんでした。管理キーと接続をご確認ください。'}
    finally{more.disabled=false}
  };
  more.click();
};
el.reservedPanel.addEventListener("toggle",()=>{if(el.reservedPanel.open)reservedIds();});
el.reservedScope.addEventListener("change",()=>reservedIds());
el.reservedForm.addEventListener("submit",event=>{event.preventDefault();reservedIds("POST",el.reservedId.value.trim());});
const screenshotPanel = setupScreenshotRecords({root:el.screenshotRecordsPanel,getUsername:()=>cleanUsername()||el.screenshotScope.value});
el.streamUsername.addEventListener('change',()=>{if(state.key)screenshotPanel.setScope();});
el.streamUsername.addEventListener('change',()=>rankingStatus.refresh());

el.loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  state.key = normalizeAdminKey(el.adminKey.value);
  el.adminKey.value = state.key;
  if (!state.key) return;
  await authenticate();
});
el.logout.addEventListener("click", logout);
el.backfillAvatars.addEventListener("click", backfillAvatars);
el.compactAvatars.addEventListener("click", compactAvatars);
el.listenerSearchForm.addEventListener("submit", event => {
  event.preventDefault();
  state.listenerPage = 0;
  refreshListeners();
});
el.refreshSummary.addEventListener("click", () => refreshSummary({fresh:true}));
el.exportCsv.addEventListener("click", exportCsv);
el.search.addEventListener("input", markSearchPending);
el.largeSearchPage?.addEventListener("change", () => {
  markSearchPending();
  refreshListeners();
});
el.streamUsername.addEventListener("input", markSearchPending);
el.sort.addEventListener("change", markSearchPending);
el.classificationFilter.addEventListener("change", markSearchPending);
el.blockFilter.addEventListener("change", markSearchPending);
el.attentionFilter.addEventListener("change", markSearchPending);
el.welcomeFilter.addEventListener("change", markSearchPending);
el.screenshotFilter.addEventListener('change',markSearchPending);
function showScreenshotHistory() {
  el.streamUsername.value=el.screenshotScope.value.trim().replace(/^@/,'');
  el.search.value='';el.sort.value='last_seen';el.screenshotFilter.value='yes';
  for(const field of ['classificationFilter','blockFilter','attentionFilter','welcomeFilter','giftExperience','commentExperience'])el[field].value='all';
  markSearchPending();
  refreshListeners();
  el.listenerRows.closest('article').scrollIntoView({behavior:'smooth',block:'start'});
}
el.showScreenshotHistory.addEventListener('click',showScreenshotHistory);
el.showScreenshotHistoryTop.addEventListener('click',showScreenshotHistory);
el.giftExperience.addEventListener("change", markSearchPending);
el.commentExperience.addEventListener("change", markSearchPending);
const commentTextState = {cursor:null,search:"",username:"",scanned:0,found:0,busy:false};
el.commentTextForm.addEventListener("submit",event=>{event.preventDefault();runCommentTextSearch(false);});
el.commentTextMore.addEventListener("click",()=>runCommentTextSearch(true));
async function runCommentTextSearch(more) {
  if(commentTextState.busy)return;
  if(more && (el.commentTextQuery.value.trim()!==commentTextState.search || el.streamUsername.value.trim().replace(/^@/,"")!==commentTextState.username)) {
    el.commentTextStatus.textContent="条件が変わっています。「コメントを検索」を押し直してください。";return;
  }
  if(!more){Object.assign(commentTextState,{cursor:null,search:el.commentTextQuery.value.trim(),username:el.streamUsername.value.trim().replace(/^@/,""),scanned:0,found:0});el.commentTextResults.replaceChildren();}
  commentTextState.busy=true;el.commentTextSubmit.disabled=true;el.commentTextMore.disabled=true;
  el.commentTextStatus.textContent="保存済みコメントを検索中です…";
  try {
    const params=new URLSearchParams({search:commentTextState.search,username:commentTextState.username});
    if(commentTextState.cursor)params.set("cursor",commentTextState.cursor);
    const response=await api(`/api/listeners/comment-search?${params}`);
    const data=await response.json();if(!response.ok)throw new Error(data.error||"検索に失敗しました");
    commentTextState.scanned+=data.scanned;commentTextState.found+=data.items.length;commentTextState.cursor=data.nextCursor;
    // Replace each result page to keep long searches from growing the DOM indefinitely.
    el.commentTextResults.innerHTML=data.items.map(item=>`<article class="card"><button type="button" data-comment-user="${escapeAttr(item.userId)}">${escapeHtml(item.nickname||item.userId)} の詳細</button><small> ${escapeHtml(formatHistoryDate(item.at))}</small><p style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHtml(item.text)}</p></article>`).join("");
    el.commentTextResults.querySelectorAll("[data-comment-user]").forEach(button=>button.addEventListener("click",()=>openDetail(button.dataset.commentUser)));
    el.commentTextStatus.textContent=`${number.format(commentTextState.scanned)}件を確認／一致は累計${number.format(commentTextState.found)}件（今回${data.items.length}件を表示）。`+(data.complete?"保存中の対象コメントを最後まで検索しました。":"未検索の履歴があります。「続きから検索」で進めます。");
    el.commentTextMore.hidden=!data.nextCursor;
  } catch(error) {el.commentTextStatus.textContent=`検索を完了できませんでした：${error.message}。「該当なし」ではありません。`;}
  finally {commentTextState.busy=false;el.commentTextSubmit.disabled=false;el.commentTextMore.disabled=false;}
}

function markSearchPending() {
  state.searchRevision += 1;
  listenerCount.cancel();
  state.searchController?.abort();
  clearTimeout(state.rankingRetryTimer);
  state.listenerPage = 0;
  el.listenerPrev.disabled = el.listenerNext.disabled = true;
  el.searchHelp.textContent = "条件を変更しました。「検索」を押すと一覧に反映されます。";
}
el.listenerPrev.addEventListener("click", () => {
  if (state.listenerPage <= 0) return;
  state.listenerPage -= 1;
  refreshListeners();
});
el.listenerNext.addEventListener("click", () => {
  if (!state.listenerHasMore) return;
  state.listenerPage += 1;
  refreshListeners();
});
el.detailClose.addEventListener("click", closeDetail);
el.detailBackdrop.addEventListener("click", closeDetail);
document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeDetail(); });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.key) {
    refreshRestoredSearch();
  }
});
window.addEventListener("pageshow", scheduleRestoredSearchChecks);

if (state.key) authenticate();

async function authenticate() {
  el.loginError.textContent = "";
  try {
    const response = await api("/api/listeners/auth");
    if (!response.ok) throw new Error((await response.json()).error || "管理キーが違います");
    localStorage.setItem(storageKey, state.key);
    el.loginPanel.hidden = true;
    el.app.hidden = false;
    el.connectionStatus.textContent = "データベース接続済み";
    el.connectionStatus.classList.remove("error");
    rankingStatus.refresh();
    screenshotPanel.setScope(true);
    await refreshAll();
    scheduleRestoredSearchChecks();
  } catch (error) {
    localStorage.removeItem(storageKey);
    state.key = "";
    el.app.hidden = true;
    el.loginPanel.hidden = false;
    el.adminKey.value = "";
    el.adminKey.focus();
    el.loginError.textContent = error.message || "管理キーを確認して、もう一度入力してください";
  }
}

function normalizeAdminKey(value) {
  return String(value || "").normalize("NFKC").replace(/\s+/g, "").trim();
}

function logout() {
  state.searchRevision += 1;
  state.searchController?.abort();
  closeDetail();
  screenshotPanel.cancel();
  listenerCount.cancel();
  rankingStatus.cancel();
  clearTimeout(state.rankingRetryTimer);
  localStorage.removeItem(storageKey);
  state.key = "";
  el.app.hidden = true;
  el.loginPanel.hidden = false;
  el.adminKey.value = "";
}

async function refreshAll(options = {}) {
  await refreshListeners(options);
  await refreshSummary(options);
}

async function backfillAvatars() {
  const button = el.backfillAvatars;
  button.disabled = true;
  el.connectionStatus.textContent = "アイコンを取得中…";
  el.connectionStatus.classList.remove("error");
  try {
    const response = await api("/api/listeners/avatars/backfill", {
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({limit:10})
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "アイコンを取得できませんでした");
    el.connectionStatus.textContent = result.requested
      ? `アイコン ${result.updated}人取得・${result.failed}人失敗`
      : "未取得アイコンはありません";
    await refreshAll();
  } catch (error) {
    showConnectionError(error);
  } finally {
    button.disabled = false;
  }
}

async function compactAvatars() {
  const button = el.compactAvatars;
  button.disabled = true;
  let after = "";
  let scanned = 0;
  let updated = 0;
  let savedBytes = 0;
  try {
    for (let batch = 0; batch < 1000; batch += 1) {
      el.connectionStatus.textContent = `アイコン軽量化中… ${number.format(scanned)}件確認`;
      const response = await api("/api/listeners/avatars/compact", {
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({limit:25,after})
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "アイコンを軽量化できませんでした");
      scanned += Number(result.scanned || 0);
      updated += Number(result.updated || 0);
      savedBytes += Number(result.savedBytes || 0);
      after = result.nextAfter || "";
      if (result.done || !result.scanned) break;
    }
    el.connectionStatus.textContent = `アイコン ${number.format(updated)}件軽量化・${(savedBytes / 1024 / 1024).toFixed(1)}MB削減`;
  } catch (error) {
    showConnectionError(error);
  } finally {
    button.disabled = false;
  }
}

async function refreshSummary(options = {}) {
  el.refreshSummary.disabled = true;
  el.refreshSummary.textContent = "集計中…";
  try {
    const response = await api(`/api/listeners/summary${params(options.fresh ? {fresh:"1"} : {})}`);
    if (!response.ok) throw new Error("集計を取得できません");
    state.summary = await response.json();
    const cards = [
      ["記録リスナー", state.summary.listeners], ["本日活動", state.summary.activeToday],
      ["リピーター", state.summary.returning], ["スーパーファン", state.summary.superFans],
      ["ブロック済み", state.summary.blocked],
      ["潜り人", state.summary.lurkers],
      ["アイコン取得済み", state.summary.avatars],
      ["来訪回数", state.summary.visits], ["コメント", state.summary.comments],
      ["ギフト個数", state.summary.gifts], ["ギフトコイン", state.summary.coins, true], ["シェア", state.summary.shares]
    ];
    el.summary.innerHTML = cards.map(([label,value,highlight]) => `<article class="card summary-card ${highlight?"highlight":""}"><span>${label}</span><strong>${number.format(value||0)}</strong></article>`).join("");
    if (el.connectionStatus.textContent === "集計を取得できません") {
      el.connectionStatus.textContent = "データベース接続済み";
      el.connectionStatus.classList.remove("error");
    }
  } catch (error) { showConnectionError(error); }
  finally { el.refreshSummary.disabled = false; el.refreshSummary.textContent = "集計を更新"; }
}

async function refreshListeners(options = {}) {
  listenerCount.cancel();
  state.searchController?.abort();
  const controller = new AbortController();
  const revision = ++state.searchRevision;
  state.searchController = controller;
  try {
    const search = currentListenerSearch();
    state.listenerPageSize = search && !el.largeSearchPage?.checked ? 20 : 100;
    if (el.largeSearchLabel) el.largeSearchLabel.hidden = !search;
    el.listenerPrev.textContent = `前の${state.listenerPageSize}人`;
    el.listenerNext.textContent = `次の${state.listenerPageSize}人`;
    state.pendingListenerSearch = search;
    el.listenerRows.setAttribute("aria-busy", "true");
    el.refresh.disabled = true;
    el.refresh.textContent = "検索中…";
    el.emptyState.hidden = true;
    el.searchHelp.textContent = "検索中です。条件によっては20〜30秒ほどかかります。";
    el.resultCount.textContent = search ? `「${search}」を検索中…` : "一覧を読み込み中…";
    const query = new URLSearchParams({
      search, sort:el.sort.value, classification:el.classificationFilter.value, blocked:el.blockFilter.value,
      attention:el.attentionFilter.value,
      welcome:el.welcomeFilter.value,
      screenshot:el.screenshotFilter.value,
      giftExperience:el.giftExperience.value, commentExperience:el.commentExperience.value,
      direction:["first_seen","name"].includes(el.sort.value) ? "asc" : "desc",
      limit:String(state.listenerPageSize), offset:String(state.listenerPage * state.listenerPageSize)
    });
    if (options.fresh) query.set("fresh","1");
    const username = cleanUsername(); if (username) query.set("username",username);
    const response = await api(`/api/listeners?${query}`, {signal:controller.signal});
    if (!response.ok) throw new Error("一覧を取得できません");
    const data = await response.json();
    if (controller.signal.aborted || revision !== state.searchRevision || !state.key) return;
    state.items = data.items || [];
    rankingStatus.refresh();
    el.searchHelp.textContent = state.items.length ? "検索結果を表示しています。行を選ぶと詳細が開きます。" : "検索が完了しました。条件に一致するリスナーはいません。";
    if (el.connectionStatus.textContent === "一覧を取得できません") {
      el.connectionStatus.textContent = "データベース接続済み";
      el.connectionStatus.classList.remove("error");
    }
    state.lastListenerSearch = search;
    state.listenerTotal = Number(data.total || 0);
    const start = state.items.length ? state.listenerPage * state.listenerPageSize + 1 : 0;
    const end = start ? start + state.items.length - 1 : 0;
    el.resultCount.textContent = data.totalPending
      ? `${number.format(Math.max(0, end))}人以上（${number.format(start)}～${number.format(Math.max(start, end))}人を表示）`
      : `${number.format(state.listenerTotal)}人中 ${number.format(start)}～${number.format(Math.max(start, end))}人`;
    el.listenerPage.textContent = `${number.format(state.listenerPage + 1)}ページ目`;
    el.resultCount.textContent += data.rankingGeneratedAt
      ? ` ・ランク集計：${formatDate(data.rankingGeneratedAt)}`
      : " ・ランク未計算（ランク順を選ぶと計算）";
    el.listenerPrev.disabled = state.listenerPage <= 0;
    state.listenerHasMore = data.hasMore ?? ((state.listenerPage + 1) * state.listenerPageSize < state.listenerTotal);
    el.listenerNext.disabled = !state.listenerHasMore;
    el.emptyState.hidden = state.items.length > 0;
    if (data.rankingPending) {
      el.searchHelp.textContent = "90日ランクを計算中です。少人数ずつ処理しています。完了すると表示されます。";
      el.resultCount.textContent = "ランク計算中";
      el.emptyState.hidden = true;
    }
    renderListenerTable();
    if (data.totalPending && !data.rankingPending) {
      const rankLabel = data.rankingGeneratedAt ? ` ・ランク集計：${formatDate(data.rankingGeneratedAt)}` : " ・ランク未計算";
      el.resultCount.textContent += " ・総人数を確認中";
      listenerCount.start(query.toString(), count => {
        if (revision !== state.searchRevision || !state.key) return;
        if (count.error) {
          el.resultCount.textContent = `${number.format(start)}～${number.format(Math.max(0,end))}人を表示 ・総人数は取得できませんでした${rankLabel}`;
          return;
        }
        state.listenerTotal = Number(count.total || 0);
        el.resultCount.textContent = `${number.format(state.listenerTotal)}人中 ${number.format(state.items.length ? start : 0)}～${number.format(state.items.length ? end : 0)}人${rankLabel}`;
      });
    }
    clearTimeout(state.rankingRetryTimer);
    state.rankingRetryTimer = data.rankingPending ? setTimeout(() => {
      if (revision === state.searchRevision && state.key && !document.hidden && currentListenerSearch() === state.lastListenerSearch) refreshListeners();
    }, 10000) : null;
  } catch (error) {
    if (!controller.signal.aborted && revision === state.searchRevision && state.key && error?.name !== "AbortError") {
      el.resultCount.textContent = "検索を完了できませんでした";
      el.searchHelp.textContent = "検索に失敗しました。「該当者なし」ではありません。もう一度「検索」を押してください。";
      showConnectionError(error);
    }
  } finally {
    if (state.searchController === controller) {
      el.refresh.disabled = false;
      el.refresh.textContent = "検索";
      state.searchController = null;
      state.pendingListenerSearch = null;
      el.listenerRows.removeAttribute("aria-busy");
    }
  }
}

function normalizeListenerSearch(value) {
  return String(value || "").normalize("NFKC").trim().replace(/^@/, "");
}

function currentListenerSearch() {
  const search = normalizeListenerSearch(el.search.value);
  if (el.search.value !== search) el.search.value = search;
  return search;
}

function refreshRestoredSearch() {
  if (!state.key || el.app.hidden) return;
  const search = currentListenerSearch();
  if (!search || search === state.pendingListenerSearch || search === state.lastListenerSearch && state.items.length) return;
  markSearchPending();
}

function scheduleRestoredSearchChecks() {
  [50, 250, 750, 1500, 3000].forEach((delay) => setTimeout(refreshRestoredSearch, delay));
}




function rowHtml(item, attentionActive = false) {
  const rawName = item.nickname || item.uniqueId || item.userId;
  const name = escapeHtml(rawName);
  const sub = item.uniqueId ? `@${escapeHtml(item.uniqueId)}` : escapeHtml(item.userId);
  return `<tr class="listener-row ${item.isLurker?"lurker-row":""} ${item.isBlocked?"blocked-row":""} ${attentionActive?"attention-active":""}" data-user-id="${escapeAttr(item.userId)}"><td><div class="person">${avatar(item)}<div><strong>${name}${item.isBlocked?'<span class="blocked-badge">ブロック済み</span>':''}${item.isSuperFan?'<span class="fan">スパファン</span>':''}${item.isSuperLurker?'<span class="super-lurker-badge">スーパー潜り人</span>':''}${item.isLurker?'<span class="lurker-badge">潜り人</span>':''}${item.needsAttention?'<span class="attention-badge">要確認</span>':''}</strong><small>${sub}${attentionActive?'・<b class="attention-now">いま反応あり</b>':''}</small></div></div></td><td class="contribution-cell">${contributionCell(item)}</td><td class="follow-status-cell">${followBadge(item.hostFollowStatus)}</td><td class="fan-cell"><input class="fan-toggle" type="checkbox" ${item.isSuperFan?"checked":""} aria-label="${escapeAttr(rawName)}をスーパーファンとして管理"></td><td class="good-impression-cell"><input class="good-impression-toggle" type="checkbox" ${item.goodImpression?"checked":""} aria-label="${escapeAttr(rawName)}をいい印象として管理"></td><td class="good-impression-cell"><input class="gift-excluded-toggle good-impression-toggle" type="checkbox" ${item.giftExcluded?"checked":""} aria-label="${escapeAttr(rawName)}をギフト対象外として管理"></td><td class="good-impression-cell"><input class="welcome-notice-toggle good-impression-toggle" type="checkbox" ${item.welcomeNotice?"checked":""} aria-label="${escapeAttr(rawName)}の来訪お知らせ"></td><td class="attention-cell"><input class="attention-toggle" type="checkbox" ${item.needsAttention?"checked":""} aria-label="${escapeAttr(rawName)}を要確認として管理"></td><td class="super-lurker-cell"><input class="super-lurker-toggle" type="checkbox" ${item.isSuperLurker?"checked":""} aria-label="${escapeAttr(rawName)}をスーパー潜り人として管理"></td><td class="blocked-cell"><input class="blocked-toggle" type="checkbox" ${item.isBlocked?"checked":""} aria-label="${escapeAttr(rawName)}をブロック済みとして管理"></td><td>${number.format(item.visits||0)}</td><td>${number.format(item.comments||0)}</td><td>${number.format(item.gifts||0)}</td><td>${number.format(item.coins||0)}</td><td>${formatDate(item.lastSeenAt)}</td></tr>`;
}

function contributionCell(item) {
  return `<div class="contribution-ranks">${contributionLine("90日", item.contributionRank, item.contributionScore, item.contributionPosition)}</div>`;
}

function contributionLine(label, rank, score, position) {
  const normalized = String(rank || "未計算");
  const tierClass = /^[SABCD]$/.test(normalized) ? `tier-${normalized.toLowerCase()}` : "tier-none";
  const details = Number(position) > 0 ? `${number.format(score||0)}点・${number.format(position)}位` : Number(score) < 0 ? `${number.format(score)}点` : normalized;
  return `<span class="contribution-line"><small>${label}</small><b class="rank-badge ${tierClass}">${escapeHtml(normalized)}</b><em>${escapeHtml(details)}</em></span>`;
}

function renderListenerTable() {
  el.listenerRows.innerHTML = state.items.map(item => rowHtml(item)).join("");
  hydrateAvatars(el.listenerRows);
  el.listenerRows.querySelectorAll("tr[data-user-id]").forEach((row) => row.addEventListener("click", () => openDetail(row.dataset.userId)));
  el.listenerRows.querySelectorAll(".fan-cell,.good-impression-cell,.attention-cell,.super-lurker-cell,.blocked-cell").forEach((cell) => cell.addEventListener("click", (event) => event.stopPropagation()));
  el.listenerRows.querySelectorAll(".fan-toggle").forEach((input) => input.addEventListener("change", () => setInlineSuperFan(input)));
  el.listenerRows.querySelectorAll(".attention-toggle").forEach((input) => input.addEventListener("change", () => setInlineAttention(input)));
  el.listenerRows.querySelectorAll(".good-impression-toggle").forEach(input => input.addEventListener("change", () => setInlineGoodImpression(input)));
  el.listenerRows.querySelectorAll(".super-lurker-toggle").forEach((input) => input.addEventListener("change", () => setInlineSuperLurker(input)));
  el.listenerRows.querySelectorAll(".blocked-toggle").forEach((input) => input.addEventListener("change", () => setInlineBlocked(input)));
}


async function setInlineSuperFan(input) {
  const row = input.closest("tr[data-user-id]");
  const userId = row?.dataset.userId || "";
  const item = state.items.find((candidate) => candidate.userId === userId);
  if (!row || !item) return;
  const previous = Boolean(item.isSuperFan);
  input.disabled = true;
  try {
    const response = await api(`/api/listeners/${encodeURIComponent(userId)}`, {
      method:"PATCH",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({isSuperFan:Boolean(input.checked)})
    });
    if (!response.ok) throw new Error("スーパーファン設定を保存できませんでした");
    const updated = await response.json();
    item.isSuperFan = Boolean(updated.isSuperFan);
    input.checked = item.isSuperFan;
    const name = row.querySelector(".person strong");
    name?.querySelector(".fan")?.remove();
    if (item.isSuperFan && name) name.insertAdjacentHTML("beforeend", '<span class="fan">スパファン</span>');
    await refreshSummary({fresh:true});
  } catch (error) {
    input.checked = previous;
    showConnectionError(error);
  } finally {
    input.disabled = false;
  }
}

async function setInlineGoodImpression(input) {
  const field = input.classList.contains("welcome-notice-toggle") ? "welcomeNotice" : input.classList.contains("gift-excluded-toggle") ? "giftExcluded" : "goodImpression";
  const userId = input.closest("tr[data-user-id]")?.dataset.userId;
  const item = state.items.find(candidate => candidate.userId === userId);
  if (!item) return;
  const previous = Boolean(item[field]);
  input.disabled = true;
  try {
    const response = await api(`/api/listeners/${encodeURIComponent(userId)}`, {
      method:"PATCH", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({[field]:Boolean(input.checked)})
    });
    if (!response.ok) throw new Error("チェックの設定を保存できませんでした");
    const updated = await response.json();
    item[field] = Boolean(updated[field]);
    renderListenerTable();
  } catch (error) {
    input.checked = previous;
    showConnectionError(error);
  } finally {
    input.disabled = false;
  }
}

async function setInlineAttention(input) {
  const row = input.closest("tr[data-user-id]");
  const userId = row?.dataset.userId || "";
  const item = state.items.find((candidate) => candidate.userId === userId);
  if (!row || !item) return;
  const previous = Boolean(item.needsAttention);
  input.disabled = true;
  try {
    const response = await api(`/api/listeners/${encodeURIComponent(userId)}`, {
      method:"PATCH", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({needsAttention:Boolean(input.checked)})
    });
    if (!response.ok) throw new Error("要確認設定を保存できませんでした");
    const updated = await response.json();
    item.needsAttention = Boolean(updated.needsAttention);
    if (el.attentionFilter.value === "all") renderListenerTable();
    else await refreshListeners({fresh:true});
  } catch (error) {
    input.checked = previous;
    showConnectionError(error);
  } finally {
    input.disabled = false;
  }
}

async function setInlineSuperLurker(input) {
  const row = input.closest("tr[data-user-id]");
  const userId = row?.dataset.userId || "";
  const item = state.items.find((candidate) => candidate.userId === userId);
  if (!row || !item) return;
  const previous = Boolean(item.isSuperLurker);
  input.disabled = true;
  try {
    const response = await api(`/api/listeners/${encodeURIComponent(userId)}`, {
      method:"PATCH", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({isSuperLurker:Boolean(input.checked)})
    });
    if (!response.ok) throw new Error("スーパー潜り人設定を保存できませんでした");
    const updated = await response.json();
    item.isSuperLurker = Boolean(updated.isSuperLurker);
    renderListenerTable();
  } catch (error) {
    input.checked = previous;
    showConnectionError(error);
  } finally {
    input.disabled = false;
  }
}

async function setInlineBlocked(input) {
  const row = input.closest("tr[data-user-id]");
  const userId = row?.dataset.userId || "";
  const item = state.items.find((candidate) => candidate.userId === userId);
  if (!row || !item) return;
  const previous = Boolean(item.isBlocked);
  input.disabled = true;
  try {
    const response = await api(`/api/listeners/${encodeURIComponent(userId)}`, {
      method:"PATCH", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({isBlocked:Boolean(input.checked)})
    });
    if (!response.ok) throw new Error("ブロック済み設定を保存できませんでした");
    const updated = await response.json();
    item.isBlocked = Boolean(updated.isBlocked);
    input.checked = item.isBlocked;
    if (el.blockFilter.value === "all") renderListenerTable();
    else await refreshListeners({fresh:true});
    await refreshSummary({fresh:true});
  } catch (error) {
    input.checked = previous;
    showConnectionError(error);
  } finally {
    input.disabled = false;
  }
}


async function openDetail(userId) {
  state.detailController?.abort();
  const controller = new AbortController();
  state.detailController = controller;
  state.selectedUserId = userId;
  state.detailData = null;
  el.detailBackdrop.hidden = false; el.detailPanel.classList.add("open"); el.detailPanel.setAttribute("aria-hidden","false");
  el.detailContent.innerHTML = `<p class="empty">読み込み中…</p>`;
  try {
    const [response, commentsResponse, visitsResponse] = await Promise.all([
      api(`/api/listeners/${encodeURIComponent(userId)}${params()}`, {signal:controller.signal}),
      api(listenerHistoryUrl(userId,"comments",0), {signal:controller.signal}),
      api(listenerHistoryUrl(userId,"visits",0), {signal:controller.signal})
    ]);
    if (!response.ok || !commentsResponse.ok || !visitsResponse.ok) throw new Error("詳細を取得できません");
    const [data, commentHistory, visitHistory] = await Promise.all([
      response.json(), commentsResponse.json(), visitsResponse.json()
    ]);
    if (!isCurrentDetail(controller, userId)) return;
    if (String(data.listener?.userId) !== String(userId)) throw new Error("詳細の対象が一致しません。開き直してください");
    state.detailData = {...data, commentHistory, visitHistory};
    renderDetail(state.detailData);
  } catch (error) {
    if (isCurrentDetail(controller, userId) && error?.name !== "AbortError") el.detailContent.innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
  }
}

function isCurrentDetail(controller, userId) {
  return Boolean(controller && !controller.signal.aborted && state.detailController === controller &&
    state.selectedUserId === userId && state.key && el.detailPanel.classList.contains("open"));
}

function renderDetail(data) {
  const item = data.listener;
  const totals = (data.stats||[]).reduce((a,s)=>({visits:a.visits+s.visitCount,comments:a.comments+s.commentCount,gifts:a.gifts+s.giftCount,coins:a.coins+s.giftCoins}),{visits:0,comments:0,gifts:0,coins:0});
  const stampTotal = (data.stamps||[]).reduce((sum, stamp)=>sum+Number(stamp.quantity||1),0);
  const receiptTotal = (data.receiptPrints||[]).length;
  const lurking = classifyLurkingTotals(totals);
  el.detailContent.innerHTML = `
    <div class="detail-hero">${avatar(item)}<div><h2>${escapeHtml(item.nickname||item.uniqueId||item.userId)}</h2><p>${item.uniqueId?`@${escapeHtml(item.uniqueId)}`:""}</p><p>ユーザーID: ${escapeHtml(item.userId)}</p>${tiktokProfileLink(item.uniqueId)}</div></div>
    <div class="detail-metrics">${textMetric("分類",lurking.isLurker?"潜り人":"通常")}${metric("コメント／来訪",lurking.commentsPerVisit)}${metric("全コイン／来訪",lurking.allCoinsPerVisit)}${textMetric("直近90日ランク",contributionDetail(item,"lifetime"))}${Number(item.contributionPosition)>0?`${metric("90日・対象コイン",item.contributionCoins)}${metric("90日・コメント件数",item.contributionComments)}${metric("90日・来訪回数",item.contributionVisits)}`:''}${metric("来訪（全期間）",totals.visits)}${metric("コメント（全期間）",totals.comments)}${metric("ギフト個数（全期間）",totals.gifts)}${metric("全ギフトコイン（全期間）",totals.coins)}${metric("スタンプ",stampTotal)}${metric("印刷",receiptTotal)}</div>
    <p>90日でコメント10件以上・対象ギフト100コイン以上がランク対象です。1個10コイン以下のギフトは除外。コメントの自動減点は未導入です。</p>
    <p class="lurker-rule ${lurking.isLurker?"matched":""}">${lurking.isLurker?"潜り人に自動分類されています。":"潜り人の条件には該当していません。"} 判定基準：来訪5回以上・1来訪あたりコメント0.5件未満・1来訪あたり全ギフトコイン10未満。</p>
    <section class="detail-section"><h3>TikTokプロフィール</h3><div class="profile-facts"><div class="profile-fact"><span>あなたをフォロー</span><strong>${followBadge(item.hostFollowStatus)}</strong><small>${item.hostFollowStatusUpdatedAt?`最終確認 ${escapeHtml(formatHistoryDate(item.hostFollowStatusUpdatedAt))}`:"まだ確認できていません"}</small></div><div class="profile-fact"><span>本人のフォロー数</span><strong>${profileCount(item.followingCount)}</strong></div><div class="profile-fact"><span>本人のフォロワー数</span><strong>${profileCount(item.followerCount)}</strong></div><div class="profile-fact"><span>人数の更新</span><strong class="profile-updated">${item.profileCountsUpdatedAt?escapeHtml(formatHistoryDate(item.profileCountsUpdatedAt)):"未取得"}</strong></div></div><p class="profile-note">TikTokから最後に受信できたプロフィール情報です。未確認は未フォローという意味ではありません。</p></section>
    <section class="detail-section"><h3>管理情報</h3><form id="detailForm" class="detail-form"><label class="check blocked-check"><input id="detailBlocked" type="checkbox" ${item.isBlocked?"checked":""}> ブロック済みとして管理</label><label class="check"><input id="detailSuperFan" type="checkbox" ${item.isSuperFan?"checked":""}> スーパーファンとして管理</label><label class="check good-impression-check"><input id="detailGoodImpression" type="checkbox" ${item.goodImpression?"checked":""}> いい印象</label><label class="check"><input id="detailGiftExcluded" type="checkbox" ${item.giftExcluded?"checked":""}> ギフト対象外（だいすきを受信したらスマホに通知）</label><label class="check"><input id="detailWelcomeNotice" type="checkbox" ${item.welcomeNotice?"checked":""}> 来訪お知らせ（ビューアーに水色で30秒表示・配信ごとに1回）</label><label class="check attention-check"><input id="detailNeedsAttention" type="checkbox" ${item.needsAttention?"checked":""}> 要確認（ビューアー上部に赤で表示・配信内の初回10秒、2回目以降5秒）</label><label class="check super-lurker-check"><input id="detailSuperLurker" type="checkbox" ${item.isSuperLurker?"checked":""}> スーパー潜り人（配信中に来たらスマホへ大きく表示）</label><fieldset><legend>スタンプ時メッセージ</legend><p>スパファンは自動で表示対象です。それ以外は下のチェックで対象にできます。</p><label class="check"><input id="detailStampMessageEnabled" type="checkbox" ${item.stampMessageEnabled?"checked":""}> スタンプ時メッセージを表示</label><label>個別メッセージ（空欄なら自動表示）<textarea id="detailStampMessage" maxlength="120" rows="2" placeholder="{連続回数}回連続！&#10;いつもありがとう！">${escapeHtml(item.stampMessage||"")}</textarea></label><p>2行程度がおすすめです。{連続回数} を配信日ベースの連続回数に置き換えます。</p></fieldset><label>タグ（カンマ区切り）<input id="detailTags" value="${escapeAttr((item.tags||[]).join(", "))}"></label><label>メモ<textarea id="detailNotes">${escapeHtml(item.notes||"")}</textarea></label><button class="detail-save" type="submit">管理情報を保存</button><p id="detailSaveStatus"></p></form></section>
    ${historySection("visits",data.visitHistory)}
    <section class="detail-section"><h3>スタンプカード履歴</h3><div>${(data.stamps||[]).map(s=>`<div class="history-item"><time>${formatDate(s.stampedAt)}</time><strong>${escapeHtml(stampLabel(s.stampType))} × ${number.format(s.quantity||1)}</strong>${s.note?`<p>${escapeHtml(s.note)}</p>`:""}</div>`).join("")||'<p class="empty">スタンプ履歴なし</p>'}</div></section>
    <section class="detail-section"><h3>レシート印刷履歴</h3><div>${(data.receiptPrints||[]).map(p=>`<div class="history-item"><time>${formatDate(p.printedAt)}</time><strong>${escapeHtml(p.giftName||"ギフト")} × ${number.format(p.count||1)}</strong><p>${number.format(p.coins||0)}コイン${p.templateId?`・テンプレート ${escapeHtml(p.templateId)}`:""}</p></div>`).join("")||'<p class="empty">レシート印刷履歴なし</p>'}</div></section>
    <section class="detail-section"><h3>ギフト内訳</h3><div class="gift-grid">${(data.gifts||[]).map(g=>`<div class="gift-item"><strong>${escapeHtml(g.giftName||g.giftId||"ギフト")}</strong><small>${number.format(g.count||0)}個・${number.format(g.coins||0)}コイン</small></div>`).join("")||'<p class="empty">ギフト履歴なし</p>'}</div></section>
    ${historySection("comments",data.commentHistory)}
    <section class="detail-section"><h3>過去に確認した名前</h3><div>${(data.aliases||[]).map(a=>`<div class="history-item"><strong>${escapeHtml(a.nickname||"")}</strong> <small>${a.uniqueId?`@${escapeHtml(a.uniqueId)}`:""}</small><p>${formatDate(a.firstSeenAt)} ～ ${formatDate(a.lastSeenAt)}</p></div>`).join("")||'<p class="empty">別名履歴なし</p>'}</div></section>`;
  hydrateAvatars(el.detailContent);
  const birthdaySection = document.createElement("section");
  birthdaySection.className="detail-section";
  birthdaySection.innerHTML='<h3>誕生日（月日）</h3><p data-birthday-status>読み込み中…</p><label>月 <input data-birthday-month type="number" min="1" max="12" style="width:5em"></label> <label>日 <input data-birthday-day type="number" min="1" max="31" style="width:5em"></label> <button type="button" data-birthday-save>誕生日を保存・変更確認</button>';
  el.detailContent.querySelector('.detail-hero').after(birthdaySection);
  loadBirthdaySection(birthdaySection,item.userId);
  const form = document.getElementById("detailForm");
  if (form) { form.dataset.userId = item.userId; form.addEventListener("submit", saveDetail); }
  el.detailContent.querySelectorAll("[data-load-history]").forEach((button)=>button.addEventListener("click",()=>loadMoreHistory(button.dataset.loadHistory)));
}

async function loadBirthdaySection(section,userId) {
  const status=section.querySelector('[data-birthday-status]');
  const month=section.querySelector('[data-birthday-month]');
  const day=section.querySelector('[data-birthday-day]');
  const button=section.querySelector('[data-birthday-save]');
  const url=`/api/listeners/${encodeURIComponent(userId)}/birthday`;
  const host=cleanUsername();
  const clearBirthday=document.createElement('button');
  clearBirthday.type='button';clearBirthday.textContent='誕生日を削除';
  section.append(' ',clearBirthday);
  clearBirthday.onclick=async()=>{
    if(!confirm('登録済みの誕生日と変更希望を削除しますか？'))return;
    try{
      const r=await api(url,{method:'DELETE'});
      if(!r.ok)throw Error();
      month.value=day.value='';status.textContent='未登録';
    }catch{alert('削除できませんでした')}
  };
  if(host){
    const line=document.createElement('p'),forget=document.createElement('button');
    forget.type='button';forget.textContent='呼び名を解除';
    section.append(line);
    const show=({name})=>{
      line.textContent='こぐまの呼び名（@'+host+'）：'+(name||'未登録')+' ';
      if(name)line.append(forget);
    };
    koguma('get',userId,null,host).then(show).catch(()=>{line.textContent='呼び名を取得できませんでした'});
    forget.onclick=()=>{
      if(confirm('この呼び名を解除しますか？'))koguma('forget',userId,null,host).then(show).catch(()=>alert('解除できませんでした'));
    };
  }
  button.disabled=true;
  try {
    const response=await api(url); if(!response.ok) throw new Error('誕生日を取得できませんでした');
    const data=await response.json();
    status.textContent=data.birthday?`登録済み：${data.birthday.replace('-', '月')}日`:'未登録';
    if(data.pendingBirthday) status.textContent+=` ／変更希望：${data.pendingBirthday.replace('-', '月')}日（下の保存ボタンで承認）`;
    const value=data.pendingBirthday||data.birthday;
    if(value) [month.value,day.value]=value.split('-').map(Number);
    button.disabled=false;
  } catch(error) {status.textContent=error.message;}
  button.addEventListener('click',async()=>{
    button.disabled=true;
    try {
      const birthday=`${String(Number(month.value)).padStart(2,'0')}-${String(Number(day.value)).padStart(2,'0')}`;
      const response=await api(url,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({birthday})});
      const data=await response.json();if(!response.ok)throw new Error(data.error||'保存できませんでした');
      status.textContent=`保存しました：${Number(month.value)}月${Number(day.value)}日`;
    }catch(error){status.textContent=error.message;}finally{button.disabled=false;}
  });
}

async function koguma(action,userId,proof,username=cleanUsername()){
  const r=await api('/api/listeners/koguma',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username,action,userId,proof})});
  if(!r.ok)throw Error('配信者IDと連携先を確認してください');
  return r.json();
}
document.querySelector('#pairKoguma').onclick=async()=>{
  const host=cleanUsername();
  if(!host)return alert('先に配信者IDを入力してください');
  const s=prompt('@'+host+' のこぐまリモコンのURLを入力してください。連携をやめる場合は「解除」と入力してください。');
  if(!s)return;
  try{
    if(s==='解除'){
      if(!confirm('@'+host+' の連携を解除しますか？ 登録内容は残ります。'))return;
      await koguma('unlink',null,null,host);return alert('解除しました');
    }
    const room=/^https:\/\/koguma-studio-7uvowo\.pages\.dev\/(?:remote(?:\.html)?)?(?:\?[^#]*)?#([a-f0-9]{32})$/.exec(s.trim())?.[1];
    if(!room)return alert('リモコンのURLを末尾まで入力してください');
    if(!confirm('@'+host+' の呼び名と誕生日の挨拶を、この画面に表示しますか？'))return;
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('greetings:'+room));
    await koguma('pair',null,Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join(''),host);
    alert('連携しました。こぐまの表示画面を開き直してください。');
  }catch(e){alert(e.message)}
};
function historySection(kind, history = {}) {
  const items = history.items || [];
  const total = Number(history.total || 0);
  const isVisits = kind === "visits";
  const rows = isVisits
    ? items.map((visit)=>`<div class="history-item visit-day"><strong>${escapeHtml(formatVisitDay(visit.day))}</strong><p>初回検知 ${escapeHtml(formatTime(visit.firstSeenAt))}・最終検知 ${escapeHtml(formatTime(visit.lastSeenAt))}・配信 ${number.format(visit.liveCount||1)}回</p>${visitBroadcastRows(visit)}</div>`).join("")
    : items.map((comment)=>`<div class="history-item"><time>${formatHistoryDate(comment.at)}${comment.streamUsername?`・@${escapeHtml(comment.streamUsername)}`:""}</time><p>${escapeHtml(comment.text||"")}</p></div>`).join("");
  const remaining = Math.max(0,total-items.length);
  return `<section class="detail-section history-section"><h3>${isVisits?"入室した全ての日":"保存コメント（1人あたり最新1,500件・期限なし）"} <span>${number.format(total)}件</span></h3>${isVisits?"":"<p>累計コメント数は、本文削除後もそのまま残ります。</p>"}<div>${rows||`<p class="empty">${isVisits?"来訪日":"コメント"}履歴なし</p>`}</div>${remaining?`<button class="history-more" type="button" data-load-history="${kind}">続きを表示（残り${number.format(remaining)}件）</button>`:""}</section>`;
}

function visitBroadcastRows(visit) {
  if(!visit.broadcasts?.length)return '';
  return visit.broadcasts.map(live=>{
    const source=live.sources?.includes('roomUser')?'・roomUser補完':'';
    const label=live.enteredAt?'入室通知':'初回検知';
    const duration=Number(live.observedStayMs),measured=Number.isFinite(duration)&&duration>0;
    const stay=formatObservedWatchTime(live.observedStayMs);
    return `<p><small>@${escapeHtml(live.streamUsername||"")}・配信ID ${escapeHtml(live.roomId||live.liveKey||"")}・${label} ${escapeHtml(formatHistoryDate(live.enteredAt||live.firstSeenAt))}${source}</small><strong class="visit-watch-time${measured?'':' is-unmeasured'}">${escapeHtml(stay)}</strong></p>`;
  }).join('');
}

function listenerHistoryUrl(userId, kind, offset) {
  const query = new URLSearchParams({kind,limit:"200",offset:String(offset||0)});
  const username = cleanUsername(); if (username) query.set("username",username);
  return `/api/listeners/${encodeURIComponent(userId)}/history?${query}`;
}

async function loadMoreHistory(kind) {
  if (!state.selectedUserId || !state.detailData) return;
  const userId = state.selectedUserId;
  const controller = state.detailController;
  const detailData = state.detailData;
  const key = kind === "visits" ? "visitHistory" : "commentHistory";
  const current = state.detailData[key] || {items:[],total:0};
  const button = el.detailContent.querySelector(`[data-load-history="${kind}"]`);
  if (button) { button.disabled = true; button.textContent = "読み込み中…"; }
  try {
    const response = await api(listenerHistoryUrl(userId,kind,current.items.length), {signal:controller.signal});
    if (!response.ok) throw new Error("続きを取得できません");
    const next = await response.json();
    if (!isCurrentDetail(controller, userId) || state.detailData !== detailData) return;
    state.detailData[key] = {items:[...current.items,...(next.items||[])],total:Number(next.total||current.total||0)};
    const scrollTop = el.detailPanel.scrollTop;
    renderDetail(state.detailData);
    el.detailPanel.scrollTop = scrollTop;
  } catch (error) {
    if (isCurrentDetail(controller, userId) && error?.name !== "AbortError") { showConnectionError(error); if (button) button.disabled = false; }
  }
}

function stampLabel(type){return({visit:"来店スタンプ",action:"応援スタンプ",legacy:"過去分スタンプ",standard:"スタンプ"})[type]||type||"スタンプ"}

async function saveDetail(event) {
  event.preventDefault();
  const form = event.currentTarget || document.getElementById("detailForm");
  const userId = form?.dataset.userId;
  const controller = state.detailController;
  if (!userId || !isCurrentDetail(controller, userId) || String(state.detailData?.listener?.userId) !== userId) return;
  const superFan = document.getElementById("detailSuperFan");
  const needsAttention = document.getElementById("detailNeedsAttention");
  const superLurker = document.getElementById("detailSuperLurker");
  const blocked = document.getElementById("detailBlocked");
  const notes = document.getElementById("detailNotes");
  const tags = document.getElementById("detailTags");
  const saveStatus = document.getElementById("detailSaveStatus");
  const payload = { stampMessageEnabled:Boolean(document.getElementById("detailStampMessageEnabled")?.checked), stampMessage:document.getElementById("detailStampMessage")?.value || "", welcomeNotice:Boolean(document.getElementById("detailWelcomeNotice")?.checked), giftExcluded:Boolean(document.getElementById("detailGiftExcluded")?.checked), goodImpression:Boolean(document.getElementById("detailGoodImpression")?.checked), isSuperFan:Boolean(superFan?.checked), needsAttention:Boolean(needsAttention?.checked), isSuperLurker:Boolean(superLurker?.checked), isBlocked:Boolean(blocked?.checked), notes:notes?.value || "", tags:(tags?.value || "").split(",").map(v=>v.trim()).filter(Boolean) };
  try {
    const response = await api(`/api/listeners/${encodeURIComponent(userId)}`, {method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
    if (!isCurrentDetail(controller, userId)) return;
    if (saveStatus) saveStatus.textContent = response.ok ? "保存しました" : "保存できませんでした";
    if (response.ok) refreshAll();
  } catch (error) {
    if (isCurrentDetail(controller, userId) && saveStatus) saveStatus.textContent = "保存できませんでした。通信を確認してください";
  }
}

function closeDetail(){state.detailController?.abort();state.detailController=null;el.detailBackdrop.hidden=true;el.detailPanel.classList.remove("open");el.detailPanel.setAttribute("aria-hidden","true");state.selectedUserId="";state.detailData=null}
function metric(label,value){return `<div class="metric"><span>${label}</span><strong>${number.format(value||0)}</strong></div>`}
function textMetric(label,value){return `<div class="metric"><span>${label}</span><strong>${escapeHtml(value)}</strong></div>`}
function contributionDetail(item,range){const recent=range==="recent";const rank=recent?item.recentContributionRank:item.contributionRank;const score=recent?item.recentContributionScore:item.contributionScore;const position=recent?item.recentContributionPosition:item.contributionPosition;const total=recent?item.recentContributionTotal:item.contributionTotal;return Number(position)>0?`${rank}・${number.format(score||0)}点・${number.format(position)}/${number.format(total)}位`:Number(score)<0?`${rank}・${number.format(score)}点`:String(rank||"未計算")}
function classifyLurkingTotals(totals){const visits=Math.max(0,Number(totals.visits||0));const comments=Math.max(0,Number(totals.comments||0));const coins=Math.max(0,Number(totals.coins||0));const rawCommentsPerVisit=visits?comments/visits:0;const rawCoinsPerVisit=visits?coins/visits:0;return{isLurker:visits>=5&&rawCommentsPerVisit<.5&&rawCoinsPerVisit<10,commentsPerVisit:Math.round(rawCommentsPerVisit*100)/100,allCoinsPerVisit:Math.round(rawCoinsPerVisit*100)/100}}
function followBadge(status){const normalized=status==="following"?"following":status==="not_following"?"not-following":"unknown";const label=normalized==="following"?"フォロー中":normalized==="not-following"?"未フォロー":"未確認";return `<span class="follow-badge ${normalized}">${label}</span>`}
function profileCount(value){return value===null||value===undefined?'<span class="profile-missing">未取得</span>':number.format(value)}
function tiktokProfileLink(uniqueId){const id=String(uniqueId||"").trim().replace(/^@/,"");if(!id)return"";return `<a class="tiktok-profile-link" href="https://www.tiktok.com/@${encodeURIComponent(id)}" target="_blank" rel="noopener noreferrer">TikTokプロフィールを開く ↗</a>`}
function avatar(item){
  const first=Array.from(item.nickname||item.uniqueId||"?")[0]||"?";
  const cached=item.avatarCached?` data-avatar-user="${escapeAttr(item.userId)}"`:"";
  const image=!item.avatarCached&&item.avatarUrl?`<img class="avatar-image" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover" src="${escapeAttr(item.avatarUrl)}" alt="" referrerpolicy="no-referrer">`:"";
  return `<span class="avatar avatar-fallback avatar-shell" style="position:relative;overflow:hidden;flex:0 0 auto"${cached}>${escapeHtml(first)}${image}</span>`;
}
async function hydrateAvatars(root){
  root.querySelectorAll(".avatar-image").forEach((img)=>img.addEventListener("error",()=>img.remove(),{once:true}));
  for(const shell of root.querySelectorAll("[data-avatar-user]")){
    const userId=shell.dataset.avatarUser;
    try{
      let objectUrl=state.avatarObjectUrls.get(userId);
      if(!objectUrl){const response=await api(`/api/listeners/${encodeURIComponent(userId)}/avatar`);if(!response.ok)continue;objectUrl=URL.createObjectURL(await response.blob());state.avatarObjectUrls.set(userId,objectUrl)}
      shell.querySelector("img")?.remove();
      const img=document.createElement("img");img.className="avatar-image";img.style.cssText="position:absolute;inset:0;width:100%;height:100%;object-fit:cover";img.alt="";img.src=objectUrl;img.addEventListener("error",()=>img.remove(),{once:true});shell.appendChild(img);
    }catch{}
  }
}
function cleanUsername(){return el.streamUsername.value.trim().replace(/^@/,"")}
function params(extra={}){const q=new URLSearchParams(extra);const u=cleanUsername();if(u)q.set("username",u);const s=q.toString();return s?`?${s}`:""}
function api(path,options={}){return fetch(path,{...options,cache:"no-store",headers:{Authorization:`Bearer ${state.key}`,...(options.headers||{})}})}
function showConnectionError(error){el.connectionStatus.textContent=error.message;el.connectionStatus.classList.add("error")}
function formatDate(value){if(!value)return"-";const d=new Date(value);return Number.isNaN(d.getTime())?"-":dateTime.format(d)}
function formatHistoryDate(value){if(!value)return"-";const d=new Date(value);return Number.isNaN(d.getTime())?"-":historyDateTime.format(d)}
function formatTime(value){if(!value)return"-";const d=new Date(value);return Number.isNaN(d.getTime())?"-":new Intl.DateTimeFormat("ja-JP",{hour:"2-digit",minute:"2-digit"}).format(d)}
function formatVisitDay(value){const match=String(value||"").match(/^(\d{4})-(\d{2})-(\d{2})$/);if(!match)return String(value||"-");const date=new Date(`${value}T12:00:00+09:00`);const weekday=new Intl.DateTimeFormat("ja-JP",{weekday:"short"}).format(date);return `${Number(match[1])}/${Number(match[2])}/${Number(match[3])}（${weekday}）`}
function debounce(fn,ms){let id;return(...args)=>{clearTimeout(id);id=setTimeout(()=>fn(...args),ms)}}
function escapeHtml(value){return String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"})[c])}
function escapeAttr(value){return escapeHtml(value).replace(/`/g,"&#096;")}

async function exportCsv(){
  const button=el.exportCsv;button.disabled=true;el.connectionStatus.textContent="全件CSVを作成中…";
  try{
    const query=new URLSearchParams();const username=cleanUsername();if(username)query.set("username",username);const search=currentListenerSearch();if(search)query.set("search",search);
    const response=await api(`/api/listeners/export.csv?${query}`);if(!response.ok)throw new Error("CSVを作成できませんでした");
    const url=URL.createObjectURL(await response.blob());const a=document.createElement("a");a.href=url;a.download=`listeners-${new Date().toISOString().slice(0,10)}.csv`;a.click();URL.revokeObjectURL(url);
    el.connectionStatus.textContent="全件CSVを保存しました";el.connectionStatus.classList.remove("error");
  }catch(error){showConnectionError(error)}finally{button.disabled=false}
}
