const PREF = 'tiktok-live-ai-assist-enabled';
const ADMIN = 'tiktok-listener-admin-key';
const LABELS = { answer: '回答候補', word: 'ことば', reading: '読み方', quiz: 'なぞなぞ', check: '要確認' };
const AI_MODE_PREF = 'tiktok-live-ai-quality-v2';
const AI_MODE_LABELS = { fast: '1. 即答', light: '2. 軽く考える', thoughtful: '3. しっかり考える', balanced: '4. Terra標準', smart: '5. Terra熟考' };

function readGlossary(value) {
  return [...String(value || '').matchAll(/([\p{Script=Han}々ぁ-ゖァ-ヺー]{1,40})[（(]([ぁ-ゖー]{1,80})[）)]/gu)]
    .sort((a, b) => b[1].length - a[1].length);
}

const commonReadings = readGlossary('嚥下機能（えんげきのう） 嚥下（えんげ） 頸部前屈（けいぶぜんくつ） 頸部（けいぶ） 前屈（ぜんくつ） 仰臥位（ぎょうがい） 誤嚥（ごえん） 食事介助（しょくじかいじょ） 摂食中枢（せっしょくちゅうすう） 延髄（えんずい） 小脳（しょうのう） 下垂体（かすいたい） 視床下部（ししょうかぶ） 酸素投与器具（さんそとうよきぐ） 高濃度（こうのうど） 吸入（きゅうにゅう） 過量服用（かりょうふくよう） 臓器障害（ぞうきしょうがい） 肝障害（かんしょうがい） 肝機能障害（かんきのうしょうがい） 急性肝不全（きゅうせいかんふぜん） 傷害罪（しょうがいざい） 故意（こい） 因果関係（いんがかんけい） 売買契約（ばいばいけいやく） 口頭（こうとう） 瑕疵（かし） 過失（かしつ） 債務不履行（さいむふりこう）');

function writeWithRuby(node, value, terms) {
  let rest = String(value || '');
  while (rest) {
    let start = rest.length, term;
    for (const entry of terms) {
      const at = rest.indexOf(entry[1]);
      if (at >= 0 && at < start) { start = at; term = entry; }
    }
    node.append(rest.slice(0, start));
    if (!term) break;
    const ruby = node.ownerDocument.createElement('ruby');
    const rt = node.ownerDocument.createElement('rt');
    rt.textContent = term[2];
    ruby.append(term[1], rt);
    node.append(ruby);
    rest = rest.slice(start + term[1].length);
  }
}

function chainPath(doc, words) {
  const path = doc.createElement('p');
  path.className = 'ai-path';
  words.forEach((word,index)=>{
    if (index) {
      const arrow = doc.createElement('b');
      arrow.textContent = ' → ';
      path.append(arrow);
    }
    const part = doc.createElement('span');
    part.textContent = word;
    path.append(part);
  });
  return path;
}

function retryControls(doc, id, fetchImpl, storage) {
  const button = doc.createElement('button');
  button.className = 'game-retry';
  button.type = 'button';
  button.textContent = '再試行';
  button.title = 'GPT-6.3 Astra（中）で別の回答を作る';
  const output = doc.createElement('div');
  output.className = 'game-alternative';
  output.setAttribute('aria-live','polite');
  button.onclick = async () => {
    if(button.disabled) return;
    button.disabled = true;
    button.textContent = 'Astra 思考中…';
    const note = doc.createElement('small');
    output.querySelector('.retry-error')?.remove();
    try {
      const key=storage.getItem(ADMIN);
      if(!key) throw Error('auth');
      const res=await fetchImpl('/api/listeners/association-history',{
        method:'POST',cache:'no-store',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
        body:JSON.stringify({action:'retry',id}),signal:AbortSignal.timeout(70000)
      });
      if(!res.ok) throw Error('retry');
      const answer=await res.json();
      if(answer.unchanged) throw Error('same');
      note.textContent='GPT-6.3 Astra';
      output.replaceChildren(note,chainPath(doc,answer.words));
      id=answer.id;
    } catch(error) {
      note.className='retry-error';
      note.textContent=error.message==='same'?'過去と同じ回答のため、表示を変えませんでした。':'再試行できませんでした。少し待って再度お試しください。';
      output.append(note);
    } finally {
      button.disabled=false;
      button.textContent='再試行';
    }
  };
  return {button,output};
}

export function renderAssistItems(root, items, document = root.ownerDocument, game = false, retries) {
  const fragment = document.createDocumentFragment();
  for (const item of items) {
    const article = document.createElement('article');
    article.className = `ai-note ai-note-${Object.hasOwn(LABELS, item.kind) ? item.kind : 'check'}`;
    const header = document.createElement('header');
    const type = document.createElement('span');
    type.className = 'ai-kind';
    type.textContent = ['verified', 'high'].includes(item.confidence) ? '●●●　自信：高' : item.confidence === 'candidate' ? '●●○　自信：中' : '●○○　自信：低';
    const time = document.createElement('time');
    time.textContent = new Date(item.at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    header.append(type, time);
    if (item.kind === 'association') {
      article.className = 'ai-note ai-chain';
      type.className = 'ai-author';
      type.textContent = item.nickname || '匿名';
      const prompt = document.createElement('p');
      prompt.className = 'ai-prompt';
      prompt.textContent = item.comment;
      article.append(header,prompt,chainPath(document,item.words));
      const retry=retries?.get(item.id);
      if(retry) {
        header.append(retry.button);
        article.append(retry.output);
      }
      fragment.append(article);
      continue;
    }
    const title = document.createElement('h3');
    const supplied = readGlossary(item.reading);
    const terms = [...commonReadings, ...supplied].sort((a,b) => b[1].length - a[1].length);
    writeWithRuby(title, item.title, terms);
    article.append(header);
    const answer = document.createElement('p');
    answer.className = 'ai-answer';
    writeWithRuby(answer, item.answer, terms);
    article.append(answer, title);
    if (item.reading && !supplied.length) {
      const reading = document.createElement('p');
      reading.className = 'ai-reading';
      reading.textContent = item.reading;
      article.append(reading);
    }
    if (item.detail) {
      const detail = document.createElement('p');
      detail.className = 'ai-detail';
      writeWithRuby(detail, item.detail, terms);
      article.append(detail);
    }
    const comment = document.createElement('blockquote');
    if (item.nickname) comment.append(item.nickname + '：');
    writeWithRuby(comment, item.comment, terms);
    article.append(comment);
    fragment.append(article);
  }
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = game ? '質問・ことば・連想のお題を待っています。' : '補足が必要なコメントを待っています。';
    fragment.append(empty);
  }
  root.replaceChildren(fragment);
}

export function setupGameHistory(open, dialog, fetchImpl, storage) {
  if (!open || !dialog) return;
  const doc = dialog.ownerDocument;
  const list = dialog.querySelector('ol');
  const more = dialog.querySelector('button[type="button"]');
  const status = dialog.querySelector('[role="status"]');
  let cursor, generation = 0;
  async function request(query, body) {
    const key = storage.getItem(ADMIN);
    if (!key) throw Error('台帳の管理キーで接続してください。');
    const result = await fetchImpl('/api/listeners/association-history'+query, {
      method:body?'POST':'GET', cache:'no-store',
      headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
      body:body ? JSON.stringify(body) : undefined
    });
    if (!result.ok) throw Error(body?'評価を保存できませんでした。':'履歴を取得できませんでした。');
    return result.json();
  }
  function append(item) {
    const li = doc.createElement('li');
    const date = doc.createElement('small');
    const label = item.retry ? '再試行 · Astra' : item.practice ? '練習 · '+(item.model || 'gpt-6.3-astra') : item.replay?'再回答':'配信時';
    date.textContent = new Date(item.at).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}) + '　'+label;
    const chain = doc.createElement('strong');
    chain.textContent = item.words.join(' → ');
    const group = doc.createElement('div');
    for (const mark of ['◎','○','△','×']) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.textContent = mark;
      button.setAttribute('aria-pressed',String(item.rating===mark));
      button.onclick = async () => {
        const current = generation;
        const marks=group.querySelectorAll('[aria-pressed]');
        for(const b of marks) b.disabled = true;
        try {
          const saved = await request('',{id:item.id,rating:item.rating===mark?null:mark});
          if(current!==generation) return;
          item.rating = saved.rating;
          for(const b of marks) b.setAttribute('aria-pressed',String(b.textContent===item.rating));
          status.textContent = item.rating?'評価を保存しました':'評価を取り消しました';
        } catch(error) { if(current===generation) status.textContent=error.message; }
        finally { for(const b of marks) b.disabled=false; }
      };
      group.append(button);
    }
    const retry=retryControls(doc,item.id,fetchImpl,storage);
    group.append(retry.button);
    li.append(date,chain,group,retry.output);
    list.append(li);
  }
  async function load() {
    const current = generation;
    more.hidden = true;
    status.textContent = '取得中…';
    try {
      const {items} = await request(cursor?'?before='+encodeURIComponent(cursor):'');
      if(current!==generation) return;
      items.forEach(append);
      cursor = items.at(-1)?.id;
      more.hidden = items.length<60;
      status.textContent = list.children.length?'':'まだ履歴がありません';
    } catch(error) { if(current===generation) status.textContent=error.message; }
  }
  more.onclick = load;
  open.onclick = () => {
    generation++;
    cursor = null;
    list.replaceChildren();
    dialog.showModal();
    void load();
  };
}

export function setupLiveAiAssist({ root, fetchImpl = fetch, storage = localStorage }) {
  if (!root) return { setSession() {}, notifyReady() {} };
  setupGameHistory(root.querySelector('#gameHistoryOpen'),root.ownerDocument.querySelector('#gameHistory'),fetchImpl,storage);
  const list = root.querySelector('#aiAssistList');
  // Keep in-flight retries attached to their original answers across feed updates.
  const retries = new Map();
  const status = root.querySelector('#aiAssistStatus');
  const toggle = root.querySelector('#aiAssistEnabled');
  const quiz = root.querySelector('#aiQuizMode');
  const game = root.querySelector('#aiAssociation');
  let requestedGame;
  let requestedQuiz;
  const keyForm = root.querySelector('#aiAssistKeyForm');
  const keyInput = root.querySelector('#aiAssistKey');
  const usage = root.querySelector('#aiAssistUsage');
  const modeInputs = [...root.ownerDocument.querySelectorAll('[name="aiQuality"]')];
  const modeStatus = root.ownerDocument.querySelector('#aiQualityStatus');
  let selectedMode = Object.hasOwn(AI_MODE_LABELS, storage.getItem(AI_MODE_PREF)) ? storage.getItem(AI_MODE_PREF) : 'fast';
  let session = null;
  let generation = 0;
  let timer = null;
  let controller = null;
  let lastVersion = null;
  let configuredGeneration = -1;
  let pendingReady = false;
  toggle.checked = storage.getItem(PREF) !== 'false';
  const syncMode = () => modeInputs.forEach(input => { input.checked = input.value === selectedMode; });
  const setModeStatus = text => { if (modeStatus) modeStatus.textContent = text; };
  syncMode();
  setModeStatus('保存済み');

  async function request(method, body, signal) {
    const key = storage.getItem(ADMIN) || '';
    if (!key) throw new Error('auth');
    const since = method === 'GET' && lastVersion !== null ? `?version=${encodeURIComponent(lastVersion)}` : '';
    const response = await fetchImpl(`/api/session/${encodeURIComponent(session.id)}/ai-assist${since}`, {
      method, headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), cache: 'no-store', signal
    });
    if ([401, 403].includes(response.status)) throw new Error('auth');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'AI補足に接続できません。');
    return data;
  }

  function cancel() {
    generation += 1;
    clearTimeout(timer);
    controller?.abort();
    controller = null;
    pendingReady = false;
  }

  async function refresh() {
    const current = generation;
    clearTimeout(timer);
    if (!session?.id) { status.textContent = '配信を選択してください'; keyForm.hidden = true; setModeStatus('次の配信に適用'); return; }
    if (!storage.getItem(ADMIN)) {
      status.textContent = toggle.checked ? '管理キーで接続' : '停止中';
      keyForm.hidden = !toggle.checked;
      setModeStatus('管理キーで接続');
      return;
    }
    const activeController = new AbortController();
    controller = activeController;
    let retry = true;
    const timeout = setTimeout(() => activeController.abort(), 10000);
    try {
      const ended = Boolean(session.stoppedAt) || ['stopped', 'ended'].includes(session.status);
      let data = await request(configuredGeneration === current || ended ? 'GET' : 'POST',
        configuredGeneration === current || ended ? null : { enabled: toggle.checked, mode: selectedMode, quiz: requestedQuiz, association: requestedGame }, activeController.signal);
      if (current !== generation) return;
      // Only version zero is an unconfigured server state, not another viewer's OFF command.
      if (!ended && data.version === 0 && !data.enabled && (toggle.checked || data.mode !== selectedMode)) {
        data = await request('POST', { enabled: toggle.checked, mode: selectedMode }, activeController.signal);
        if (current !== generation) return;
      }
      configuredGeneration = current;
      requestedQuiz = undefined;
      requestedGame = undefined;
      const switched = game && game.dataset.active !== String(Boolean(data.association));
      if (game) {
        game.dataset.active = String(Boolean(data.association));
        game.checked = Boolean(data.association) && !ended;
        game.disabled = ended || !data.enabled || !data.configured;
      }
      if (quiz) { quiz.checked = Boolean(data.quiz) && !ended; quiz.disabled = ended || !data.enabled || !data.configured; }
      keyForm.hidden = true;
      if (!ended && Object.hasOwn(AI_MODE_LABELS, data.mode) && selectedMode !== data.mode) {
        selectedMode = data.mode;
        storage.setItem(AI_MODE_PREF, selectedMode);
        syncMode();
      }
      setModeStatus(ended ? '次の配信に適用' : data.configured ? '適用済み' : 'APIキー未設定');
      const stateText = ended ? '配信終了' : !data.enabled ? '停止中' : data.association
        ? (data.pending ? `回答中 · ${data.pending}件` : '自動補足 ON')
        : data.pending ? `補足を確認中 · ${data.pending}件` : '自動補足 ON';
      const appliedLabel = (AI_MODE_LABELS[data.mode] || '') + (data.association ? ' ＋ 連想ゲーム・' + data.modeLabel : '');
      status.textContent = !data.configured ? 'APIキー未設定' : data.error || `${stateText}${appliedLabel ? ` · ${appliedLabel}` : ''}`;
      usage.textContent = `直近24h ${data.dailyCalls} / ${data.dailyLimit} 回${data.skipped ? ` · 省略 ${data.skipped}件` : ''}`;
      if (lastVersion !== data.version) {
        lastVersion = data.version;
        const oldTop = list.scrollTop;
        const oldHeight = list.scrollHeight;
        const items=data.items || [];
        for(const id of retries.keys()) if(!items.some(i=>i.id===id)) retries.delete(id);
        for(const item of items) if(item.kind==='association' && !retries.has(item.id)) {
          retries.set(item.id,retryControls(list.ownerDocument,item.id,fetchImpl,storage));
        }
        renderAssistItems(list, items, list.ownerDocument, data.association,retries);
        if (switched) list.scrollTop=0;
        else if (oldTop > 40) list.scrollTop = oldTop + list.scrollHeight - oldHeight;
      }
    } catch (error) {
      if (current !== generation) return;
      retry = error.message !== 'auth';
      if (!retry) {
        lastVersion=null;
        renderAssistItems(list,[]);
        for (const control of [quiz,game]) if (control) control.disabled=true;
      }
      keyForm.hidden = error.message !== 'auth' || !toggle.checked;
      status.textContent = error.message === 'auth' ? '管理キーで接続' : 'AI補足は再接続待ち';
      setModeStatus(error.message === 'auth' ? '管理キーで接続' : '未反映・再接続待ち');
    } finally {
      clearTimeout(timeout);
      if (current === generation) {
        controller = null;
        if (retry && session?.id) timer = setTimeout(refresh, pendingReady && !document.hidden ? 0 : document.hidden ? 15000 : 2500);
        pendingReady = false;
      }
    }
  }

  toggle.addEventListener('change', () => {
    storage.setItem(PREF, String(toggle.checked));
    cancel();
    void refresh();
  });
  quiz?.addEventListener('change', () => {
    requestedGame = false;
    requestedQuiz = quiz.checked;
    quiz.disabled = true;
    cancel();
    void refresh();
  });
  game?.addEventListener('change', () => {
    requestedGame = game.checked;
    requestedQuiz = false;
    game.disabled = true;
    cancel();
    void refresh();
  });
  modeInputs.forEach(input => input.addEventListener('change', () => {
    if (!input.checked || !Object.hasOwn(AI_MODE_LABELS, input.value)) return;
    selectedMode = input.value;
    storage.setItem(AI_MODE_PREF, selectedMode);
    syncMode();
    setModeStatus('反映中…');
    cancel();
    void refresh();
  }));
  window.addEventListener('storage', event => {
    if (event.key !== AI_MODE_PREF || !Object.hasOwn(AI_MODE_LABELS, event.newValue)) return;
    selectedMode = event.newValue;
    syncMode();
    cancel();
    void refresh();
  });
  keyForm.addEventListener('submit', event => {
    event.preventDefault();
    storage.setItem(ADMIN, keyInput.value.trim());
    keyInput.value = '';
    cancel();
    void refresh();
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { cancel(); void refresh(); } });
  window.addEventListener('pagehide', cancel);
  for (const event of ['pageshow', 'online']) window.addEventListener(event, () => { cancel(); void refresh(); });
  return { notifyReady(id) {
    if (session?.id !== id || document.hidden || !toggle.checked || !storage.getItem(ADMIN)) return;
    if (controller) { pendingReady = true; return; }
    if (configuredGeneration !== generation) return;
    clearTimeout(timer);
    timer = setTimeout(refresh, 0);
  }, setSession(next) {
    if (session?.id === next?.id && session?.status === next?.status && session?.stoppedAt === next?.stoppedAt) return;
    const changedId = session?.id !== next?.id;
    if (changedId) {
      requestedQuiz = requestedGame = undefined;
      for (const control of [quiz,game]) if (control) { control.checked = false; control.disabled = true; }
    }
    cancel();
    session = next;
    if (changedId) { retries.clear(); lastVersion = null; renderAssistItems(list, []); usage.textContent = ''; }
    void refresh();
  } };
}
