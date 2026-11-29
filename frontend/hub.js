/* =====================================================================
   🔗 リンク共有所 (v4.4)
   ・自分が作ったゲームなどのリンクを共有 → みんながレビュー(★1〜5 + ひとこと)を書ける
   ・Gemini のリンクだけ「安全」。それ以外は、開く前に警告(運営は責任を負わない)を出し、同意してから開く
     ※ 安全かどうかの判定はサーバー(backend/hub.py)。この画面は、サーバーが返した safe に従うだけ
   ・NEXUS のイベントやコイン・XP とはつながない(独立した画面)
   ・管理者: 公式マーク(✔公式)を付ける / 外す。称号は「称号」画面(titles.js)でつくる
   サーバー: /api/hub/...  (backend/hub.py)
   ===================================================================== */
(function(){
  'use strict';
  const CB = ()=> window.CB || {};
  const esc = (s)=> String(s == null ? '' : s).replace(/[&<>"']/g, c=>({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
  const mc = ()=> document.getElementById('modalContent');
  const mo = ()=> document.getElementById('modalOverlay');
  const logged = ()=> !!(CB().isLoggedIn && CB().isLoggedIn());

  let posts = [];
  let meta = { canPost:false, isAdmin:false, limits:{ title:40, desc:200, comment:200, maxPosts:20 } };
  let sort = 'new';
  let query = '';
  let view = { name:'list' };            // list / new / post / admin
  let token = 0;                         // 開き直したら古い通信の結果を捨てる
  let busy = false;

  const active = (t)=> t === token && mo().classList.contains('show') && mc().dataset.mode === 'hub';

  // ---- 見た目の部品 ----
  const stars = (n)=> '★'.repeat(n) + '☆'.repeat(5 - n);
  const nameHtml = (u)=> `<span class="hub-name">${esc(u.name)}</span>`
    + (u.official ? '<span class="hub-official" title="運営が認めた公式マーク">✔ 公式</span>' : '')
    + (u.title ? `<span class="ttl r-${esc(u.title.r)}">${esc(u.title.n)}</span>` : '');
  const rateHtml = (p)=> p.count
    ? `<b>★${p.avg.toFixed(1)}</b><small>${p.count}件</small>`
    : `<b class="none">★ -</b><small>まだ評価なし</small>`;
  const safeBadge = (p)=> p.safe
    ? '<span class="hub-badge ok">✓ Gemini</span>'
    : '<span class="hub-badge warn">⚠ 外部リンク</span>';
  const linkHtml = (p)=> {
    const label = `🔗 ${esc(p.host)}`;
    return p.safe
      ? `<a class="hub-link safe" href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : `<button type="button" class="hub-link ext" data-open="${p.id}">${label}</button>`;
  };
  // 「表示名 ★★★★★: ひとこと」の1行の形
  const reviewLine = (r, p, deletable)=> `<div class="hub-rv">${nameHtml(r.user)}<span class="hub-stars">${stars(r.rating)}</span>${r.comment ? `<span class="hub-colon">:</span> <span class="hub-rv-c">${esc(r.comment)}</span>` : ''}${deletable ? `<button type="button" class="hub-x" data-rvdel="${esc(r.user.id)}" data-post="${p.id}" aria-label="このレビューを消す">🗑</button>` : ''}</div>`;
  const note = (html, cls)=> `<div class="hw-banner ${cls || ''}" style="margin:8px 0;text-align:left;">${html}</div>`;

  const skeleton = ()=> head() + '<div class="hub-skel" aria-label="読み込み中"><div></div><div></div><div></div></div>';

  // ---- 通信 ----
  async function loadList(){
    const d = await CB().api(`/api/hub/posts?sort=${encodeURIComponent(sort)}${query ? '&q=' + encodeURIComponent(query) : ''}`);
    posts = d.posts || [];
    meta = { canPost: !!d.canPost, isAdmin: !!d.isAdmin, limits: d.limits || meta.limits };
  }
  // ---- 画面 ----
  function head(){ return `<h2 style="color:var(--gold);">🔗 リンク共有所</h2>`; }

  function renderList(){
    const body = mc();
    let html = head()
      + `<div class="sub" style="margin-bottom:6px;">みんなが作ったゲームなどのリンクと、レビューを見られます。NEXUSのイベントやコインとは関係ありません。</div>`
      + note('⚠ <b>Geminiのリンク以外</b>は、運営が内容を確認していません。開く前に警告が出ます。リンク先で起きたことに、運営は責任を負いません。', 'warn')
      + `<div class="hub-bar"><div class="tab-row hub-tabs">${[['new', '🆕 新着'], ['top', '⭐ 高評価']].map(([k, l])=> `<button type="button" class="tab-btn ${sort === k ? 'active' : ''}" data-sort="${k}">${l}</button>`).join('')}</div>
         <input id="hubQ" class="hub-q" type="search" maxlength="30" placeholder="🔍 さがす" value="${esc(query)}" autocomplete="off"></div>
       <div class="hub-btns">${logged() ? `<button type="button" class="primary-btn hub-new" id="hubNew">＋ 投稿する</button>` : ''}${meta.isAdmin ? `<button type="button" class="ghost-btn" id="hubAdmin">👑 管理</button>` : ''}</div>`;
    if(!logged()) html += note('ゲストは見るだけです。投稿やレビューは、ログインすると使えます。');
    html += posts.length
      ? `<div class="hub-list">${posts.map(cardHtml).join('')}</div>`
      : `<div class="empty-hint">${query ? '見つかりませんでした。' : 'まだ投稿がありません。最初の1件を投稿してみましょう!'}</div>`;
    const keep = body.scrollTop;
    body.innerHTML = html; body.scrollTop = keep;
    wireList(body);
  }

  function cardHtml(p){
    const rv = p.reviews.length ? `<div class="hub-rvs">${p.reviews.map(r=> reviewLine(r, p, false)).join('')}</div>` : '';
    const more = p.count > p.reviews.length ? `すべて見る(${p.count})` : '';
    return `<div class="hub-card ${p.safe ? '' : 'ext'}" data-id="${p.id}">
      <div class="hub-top">
        <div class="hub-main"><div class="hub-title">${esc(p.title)}</div><div class="hub-linkrow">${linkHtml(p)}${safeBadge(p)}</div></div>
        <div class="hub-rate">${rateHtml(p)}</div>
      </div>
      ${p.description ? `<div class="hub-desc">${esc(p.description)}</div>` : ''}
      <div class="hub-by">投稿: ${nameHtml(p.author)}</div>
      ${rv}
      <div class="hub-actions"><button type="button" class="hub-act" data-detail="${p.id}">💬 ${logged() ? 'レビューを書く' : 'レビューを見る'}</button>${more ? `<button type="button" class="hub-act" data-detail="${p.id}">${more}</button>` : ''}${p.canDelete ? `<button type="button" class="hub-act del" data-del="${p.id}">🗑 削除</button>` : ''}</div>
    </div>`;
  }

  function wireList(body){
    body.querySelectorAll('[data-sort]').forEach(b=> b.addEventListener('click', ()=>{ sort = b.dataset.sort; refreshList(); }));
    const q = body.querySelector('#hubQ');
    if(q){ let tm; q.addEventListener('input', ()=>{ clearTimeout(tm); tm = setTimeout(()=>{ query = q.value.trim(); refreshList(true); }, 450); }); }
    const nb = body.querySelector('#hubNew'); if(nb) nb.addEventListener('click', ()=>{ view = { name:'new' }; render(); });
    const ab = body.querySelector('#hubAdmin'); if(ab) ab.addEventListener('click', ()=>{ view = { name:'admin' }; render(); });
    wireCommon(body);
  }

  // 一覧・詳細の両方で使うボタン
  function wireCommon(body){
    body.querySelectorAll('[data-open]').forEach(b=> b.addEventListener('click', ()=>{ const p = posts.find(x=> x.id === parseInt(b.dataset.open)); if(p) warnOpen(p); }));
    body.querySelectorAll('[data-detail]').forEach(b=> b.addEventListener('click', ()=>{ openDetail(parseInt(b.dataset.detail)); }));
    body.querySelectorAll('[data-del]').forEach(b=> b.addEventListener('click', ()=> delPost(parseInt(b.dataset.del))));
  }

  // ---- ⚠ 外部リンクを開く前の警告 ----
  function warnOpen(p){
    closeWarn();
    const w = document.createElement('div');
    w.className = 'hub-warn-wrap'; w.id = 'hubWarn';
    w.innerHTML = `<div class="hub-warn" role="alertdialog" aria-modal="true">
      <div class="hub-warn-h">⚠ 外部サイトへ移動します</div>
      <div class="hub-warn-b">
        このリンクは <b>Gemini 以外</b> のサイトです。<b>運営(NEXUS)はリンク先の内容を確認しておらず、リンク先で起きたこと(ウイルス・詐欺・個人情報の流出・課金・不具合・不快な内容など)について、一切の責任を負いません。</b>
        <ul><li>パスワードや個人情報は入力しない</li><li>知らないファイルはダウンロードしない</li><li>少しでも怪しいと思ったら、開かない</li></ul>
        <div class="hub-warn-url">移動先: ${esc(p.url.length > 160 ? p.url.slice(0, 160) + '…' : p.url)}</div>
      </div>
      <label class="hub-warn-ck"><input type="checkbox" id="hubWarnCk"><span>内容を理解し、<b>自己責任</b>で開きます</span></label>
      <div class="hub-warn-btns"><button type="button" class="ghost-btn" id="hubWarnNo">やめる</button><button type="button" class="primary-btn" id="hubWarnGo" disabled>開く</button></div>
    </div>`;
    document.body.appendChild(w);
    const ck = w.querySelector('#hubWarnCk'), go = w.querySelector('#hubWarnGo');
    ck.addEventListener('change', ()=>{ go.disabled = !ck.checked; });
    w.querySelector('#hubWarnNo').addEventListener('click', closeWarn);
    w.addEventListener('click', (e)=>{ if(e.target === w) closeWarn(); });
    go.addEventListener('click', ()=>{
      if(!ck.checked) return;
      window.open(p.url, '_blank', 'noopener,noreferrer');
      closeWarn();
    });
  }
  function closeWarn(){ const w = document.getElementById('hubWarn'); if(w) w.remove(); }

  // ---- 投稿フォーム ----
  function renderNew(){
    const L = meta.limits;
    mc().innerHTML = head() + `<button type="button" class="hub-back" id="hubBack">‹ 一覧へ</button>
      <div class="hub-form">
        <label>タイトル<input id="hfTitle" type="text" maxlength="${L.title}" placeholder="例: RPGゲーム" autocomplete="off"></label>
        <label>リンク<input id="hfUrl" type="url" inputmode="url" maxlength="500" placeholder="https://gemini.google.com/share/…" autocomplete="off"></label>
        <div id="hfHint" class="hub-hint"></div>
        <label>説明(省略できます)<textarea id="hfDesc" rows="3" maxlength="${L.desc}" placeholder="どんなゲーム?遊び方は?"></textarea></label>
        ${note('投稿するリンクの内容は、<b>投稿した人の責任</b>です。他の人に迷惑・危険なものは、運営が消すことがあります。')}
        <div id="hfErr" class="hub-err"></div>
        <button type="button" class="primary-btn" id="hfSend">投稿する</button>
      </div>`;
    const body = mc();
    body.querySelector('#hubBack').addEventListener('click', ()=>{ view = { name:'list' }; refreshList(); });
    const urlEl = body.querySelector('#hfUrl'), hint = body.querySelector('#hfHint');
    const updHint = ()=>{
      const s = urlEl.value.trim();
      if(!s){ hint.innerHTML = ''; return; }
      hint.innerHTML = looksSafe(s)
        ? '<span class="hub-badge ok">✓ Gemini</span> 警告なしで開けます'
        : '<span class="hub-badge warn">⚠ 外部リンク</span> 開く人には警告が出ます(Geminiのリンクなら出ません)';
    };
    urlEl.addEventListener('input', updHint);
    body.querySelector('#hfSend').addEventListener('click', async ()=>{
      if(busy) return; busy = true;
      const btn = body.querySelector('#hfSend'), err = body.querySelector('#hfErr');
      btn.disabled = true; err.textContent = '';
      const t = token;
      try{
        const d = await CB().api('/api/hub/posts', 'POST', { title: body.querySelector('#hfTitle').value, url: urlEl.value, description: body.querySelector('#hfDesc').value });
        if(CB().sound) CB().sound('coin');
        if(CB().toast) CB().toast('🔗 リンクを投稿しました');
        if(!active(t)) return;
        sort = 'new'; query = ''; view = { name:'list' };
        await loadList(); if(active(t)){ render(); const c = mc().querySelector('.hub-card'); if(c) c.classList.add('fresh'); }
      }catch(e){ if(active(t)){ err.textContent = e.message || '投稿できませんでした'; btn.disabled = false; } }
      finally{ busy = false; }
    });
  }
  // 入力中のヒント用(本当の判定はサーバー。ここは「たぶんこうなる」と見せるだけ)
  function looksSafe(raw){
    try{
      let s = String(raw).trim(); if(s.indexOf('://') < 0) s = 'https://' + s;
      const u = new URL(s); const h = u.hostname.toLowerCase();
      if(u.protocol !== 'https:' || u.username || u.password) return false;
      if(h === 'gemini.google.com' || h.endsWith('.gemini.google.com') || h === 'gemini.google' || h.endsWith('.gemini.google')) return true;
      return h === 'g.co' && (u.pathname === '/gemini' || u.pathname.startsWith('/gemini/'));
    }catch(e){ return false; }
  }

  // ---- 詳細 + レビュー ----
  async function openDetail(id){
    view = { name:'post', id };
    const t = token;
    const cached = posts.find(x=> x.id === id);
    if(cached) render(); else mc().innerHTML = skeleton();
    try{
      const d = await CB().api(`/api/hub/posts/${id}`);
      if(!active(t) || view.name !== 'post' || view.id !== id) return;
      upsertFull(d.post); render();
    }catch(e){ if(active(t)){ alert(e.message || '読み込めませんでした'); view = { name:'list' }; refreshList(); } }
  }
  function upsertFull(post){
    const i = posts.findIndex(x=> x.id === post.id);
    if(i >= 0) posts[i] = post; else posts.unshift(post);
  }

  function renderPost(){
    const p = posts.find(x=> x.id === view.id);
    if(!p){ view = { name:'list' }; renderList(); return; }
    const me = logged() ? CB().userId() : null;
    const isMine = me && p.author.id === me;
    const mine = p.mine || null;
    let form;
    if(!logged()) form = note('レビューを書くには、ログインしてください。');
    else if(isMine) form = note('自分の投稿には、レビューを書けません。');
    else {
      const cur = view.rating != null ? view.rating : (mine ? mine.rating : 0);
      form = `<div class="hub-rvform">
        <div class="hub-rvform-h">${mine ? '✏️ あなたのレビュー(書き直せます)' : '✍️ レビューを書く'}</div>
        <div class="hub-pick" id="hubPick">${[1, 2, 3, 4, 5].map(n=> `<button type="button" class="hub-star ${n <= cur ? 'on' : ''}" data-r="${n}" aria-label="★${n}">★</button>`).join('')}</div>
        <textarea id="hrText" rows="3" maxlength="${meta.limits.comment}" placeholder="ひとこと(省略できます)例: このゲームマジでいい!">${esc(view.text != null ? view.text : (mine ? mine.comment : ''))}</textarea>
        <div id="hrErr" class="hub-err"></div>
        <div class="hub-btns"><button type="button" class="primary-btn" id="hrSend">${mine ? '更新する' : '送信'}</button>${mine ? `<button type="button" class="ghost-btn" id="hrDel">取り消す</button>` : ''}</div>
      </div>`;
    }
    const canModerate = meta.isAdmin;
    const reviews = p.reviews.length
      ? p.reviews.map(r=> reviewLine(r, p, canModerate || (me && r.user.id === me))).join('')
      : '<div class="empty-hint">まだレビューがありません。</div>';
    mc().innerHTML = head() + `<button type="button" class="hub-back" id="hubBack">‹ 一覧へ</button>
      <div class="hub-card ${p.safe ? '' : 'ext'}">
        <div class="hub-top"><div class="hub-main"><div class="hub-title">${esc(p.title)}</div><div class="hub-linkrow">${linkHtml(p)}${safeBadge(p)}</div></div><div class="hub-rate">${rateHtml(p)}</div></div>
        ${p.description ? `<div class="hub-desc">${esc(p.description)}</div>` : ''}
        <div class="hub-by">投稿: ${nameHtml(p.author)}</div>
        ${p.safe ? '' : '<div class="hub-extnote">⚠ Gemini以外のリンクです。開くときに警告が出ます。</div>'}
        <div class="hub-actions">${p.canDelete ? `<button type="button" class="hub-act del" data-del="${p.id}">🗑 この投稿を削除</button>` : ''}</div>
      </div>
      ${form}
      <div class="hub-rvs-h">みんなのレビュー(${p.count})</div>
      <div class="hub-rvs full">${reviews}</div>`;
    const body = mc();
    body.querySelector('#hubBack').addEventListener('click', ()=>{ view = { name:'list' }; renderList(); refreshList(true); });
    wireCommon(body);
    body.querySelectorAll('[data-r]').forEach(b=> b.addEventListener('click', ()=>{
      view.rating = parseInt(b.dataset.r); view.text = body.querySelector('#hrText').value;
      body.querySelectorAll('[data-r]').forEach(x=>{ const on = parseInt(x.dataset.r) <= view.rating; x.classList.toggle('on', on); x.classList.remove('pop'); if(on){ void x.offsetWidth; x.classList.add('pop'); } });
      if(CB().vibrate) CB().vibrate(10);
    }));
    const send = body.querySelector('#hrSend');
    if(send) send.addEventListener('click', ()=> sendReview(p, body));
    const del = body.querySelector('#hrDel');
    if(del) del.addEventListener('click', ()=> removeReview(p.id, null));
    body.querySelectorAll('[data-rvdel]').forEach(b=> b.addEventListener('click', ()=> removeReview(parseInt(b.dataset.post), b.dataset.rvdel)));
  }

  async function sendReview(p, body){
    if(busy) return;
    const rating = view.rating != null ? view.rating : (p.mine ? p.mine.rating : 0);
    const err = body.querySelector('#hrErr');
    if(!rating){ err.textContent = '★を選んでください'; return; }
    busy = true; err.textContent = '';
    const t = token, btn = body.querySelector('#hrSend'); btn.disabled = true;
    try{
      await CB().api(`/api/hub/posts/${p.id}/review`, 'POST', { rating, comment: body.querySelector('#hrText').value });
      if(CB().sound) CB().sound('coin');
      view.rating = null; view.text = null;
      if(!active(t)) return;
      const d = await CB().api(`/api/hub/posts/${p.id}`);
      if(active(t) && view.name === 'post'){ upsertFull(d.post); render(); }
    }catch(e){ if(active(t)){ err.textContent = e.message || '送信できませんでした'; btn.disabled = false; } }
    finally{ busy = false; }
  }

  async function removeReview(pid, userId){
    if(!confirm(userId ? 'このレビューを消しますか?' : 'あなたのレビューを取り消しますか?')) return;
    const t = token;
    try{
      await CB().api(`/api/hub/posts/${pid}/review${userId ? '?user=' + encodeURIComponent(userId) : ''}`, 'DELETE');
      view.rating = null; view.text = null;
      const d = await CB().api(`/api/hub/posts/${pid}`);
      if(active(t) && view.name === 'post'){ upsertFull(d.post); render(); }
    }catch(e){ alert(e.message || '消せませんでした'); }
  }

  async function delPost(id){
    if(!confirm('この投稿を削除しますか?(レビューも一緒に消えます)')) return;
    const t = token;
    try{
      await CB().api(`/api/hub/posts/${id}`, 'DELETE');
      posts = posts.filter(x=> x.id !== id);
      if(!active(t)) return;
      view = { name:'list' }; render();
    }catch(e){ alert(e.message || '消せませんでした'); }
  }

  // ---- 👑 管理者: 公式マーク ----
  let adm = null;      // { officials, candidates, rule }
  let admFound = [];
  async function renderAdmin(){
    const body = mc(); const t = token;
    body.innerHTML = head() + `<button type="button" class="hub-back" id="hubBack">‹ 一覧へ</button><div class="empty-hint">読み込み中...</div>`;
    body.querySelector('#hubBack').addEventListener('click', ()=>{ view = { name:'list' }; refreshList(); });
    try{ adm = await CB().api('/api/hub/admin/official'); }catch(e){ if(active(t)) body.innerHTML = head() + `<div class="empty-hint">${esc(e.message || '読み込めませんでした')}</div>`; return; }
    if(active(t) && view.name === 'admin') paintAdmin();
  }
  function paintAdmin(){
    const body = mc(); if(!adm) return;
    const row = (u, extra, official)=> `<div class="hub-arow"><div class="hub-ainfo"><b>${esc(u.name || u.id)}</b><small>ID: ${esc(u.id)}${extra ? ' ・ ' + extra : ''}</small></div>
      <button type="button" class="${official ? 'ghost-btn' : 'primary-btn'} hub-abtn" data-off="${esc(u.id)}" data-on="${official ? 0 : 1}">${official ? '外す' : '✔ 公式にする'}</button></div>`;
    const keep = body.scrollTop;
    body.innerHTML = head() + `<button type="button" class="hub-back" id="hubBack">‹ 一覧へ</button>
      <div class="hub-asec"><div class="hub-asec-h">🏷 称号</div>
        <div class="sub" style="margin:0 0 8px;">オリジナルの称号をつくって、好きな人にあげられます。</div>
        <button type="button" class="ghost-btn" id="hubToTitles">🏷 称号をつくる・あげる</button></div>
      <div class="hub-asec"><div class="hub-asec-h">✔ 公式マーク</div>
        <div class="sub" style="margin:0 0 8px;">付けた人は、この画面の名前の横に「✔ 公式」が出ます。</div>
        <div class="hub-asub">いま公式の人(${adm.officials.length})</div>
        ${adm.officials.length ? adm.officials.map(u=> row(u, '', true)).join('') : '<div class="empty-hint">まだいません</div>'}
        <div class="hub-asub">評価が高い人(投稿のレビューが${adm.rule.minReviews}件以上で、平均★${adm.rule.minAvg}以上)</div>
        ${adm.candidates.length ? adm.candidates.map(u=> row(u, `平均★${u.avg.toFixed(1)}(${u.reviews}件・投稿${u.posts}件)`, u.official)).join('') : '<div class="empty-hint">まだ当てはまる人がいません</div>'}
        <div class="hub-asub">IDか名前でさがす</div>
        <input id="hubAQ" class="hub-q" type="search" maxlength="30" placeholder="🔍 ユーザーをさがす" autocomplete="off">
        <div id="hubAFound">${admFound.map(u=> row(u, '', adm.officials.some(o=> o.id === u.id))).join('')}</div>
      </div>`;
    body.scrollTop = keep;
    body.querySelector('#hubBack').addEventListener('click', ()=>{ view = { name:'list' }; refreshList(); });
    body.querySelector('#hubToTitles').addEventListener('click', ()=>{ if(window.CBTitles && CBTitles.openAdmin) CBTitles.openAdmin(); });
    wireAdminRows(body);
    const q = body.querySelector('#hubAQ'); let tm;
    q.addEventListener('input', ()=>{
      clearTimeout(tm);
      tm = setTimeout(async ()=>{
        const s = q.value.trim(); if(!s){ admFound = []; body.querySelector('#hubAFound').innerHTML = ''; return; }
        try{
          const d = await CB().api('/api/admin/users?q=' + encodeURIComponent(s));
          admFound = (d.users || []).slice(0, 12);
          const box = body.querySelector('#hubAFound'); if(!box) return;
          box.innerHTML = admFound.map(u=> row(u, '', adm.officials.some(o=> o.id === u.id))).join('') || '<div class="empty-hint">見つかりません</div>';
          wireAdminRows(box);
        }catch(e){}
      }, 350);
    });
  }
  function wireAdminRows(root){
    root.querySelectorAll('[data-off]').forEach(b=> b.addEventListener('click', async ()=>{
      if(busy) return; busy = true; b.disabled = true;
      const t = token;
      try{
        await CB().api('/api/hub/admin/official', 'POST', { userId: b.dataset.off, on: b.dataset.on === '1' });
        adm = await CB().api('/api/hub/admin/official');
        if(active(t) && view.name === 'admin') paintAdmin();
      }catch(e){ alert(e.message || '変更できませんでした'); b.disabled = false; }
      finally{ busy = false; }
    }));
  }

  // ---- 全体 ----
  function render(){
    if(!mo().classList.contains('show') || mc().dataset.mode !== 'hub') return;
    if(view.name === 'new') renderNew();
    else if(view.name === 'post') renderPost();
    else if(view.name === 'admin') renderAdmin();
    else renderList();
  }
  async function refreshList(keepFocus){
    const t = token;
    const hadFocus = keepFocus && document.activeElement && document.activeElement.id === 'hubQ';
    try{ await loadList(); }catch(e){ if(active(t) && !posts.length){ mc().innerHTML = head() + `<div class="empty-hint">${esc(e.message || '読み込めませんでした')}</div>`; } return; }
    if(!active(t) || view.name !== 'list') return;
    renderList();
    if(hadFocus){ const q = mc().querySelector('#hubQ'); if(q){ q.focus(); const n = q.value.length; try{ q.setSelectionRange(n, n); }catch(e){} } }
  }

  async function open(){
    const body = mc(); if(!body) return;
    token++;
    closeWarn();
    body.dataset.mode = 'hub';
    mo().classList.add('show');
    view = { name:'list' }; sort = 'new'; query = '';
    body.innerHTML = skeleton();
    await refreshList();
  }

  const btn = document.getElementById('titleHubBtn');
  if(btn) btn.addEventListener('click', ()=>{ if(CB().hideTitle) CB().hideTitle(); open(); });
  // モーダルが閉じられたら、警告も一緒に消す
  const ob = mo();
  if(ob) new MutationObserver(()=>{ if(!ob.classList.contains('show')) closeWarn(); }).observe(ob, { attributes:true, attributeFilter:['class'] });

  window.CBHub = { open };
})();
