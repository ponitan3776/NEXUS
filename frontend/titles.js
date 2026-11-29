/* =====================================================================
   🏷 称号 (v3.5)
   ・遊び方に合わせて称号が集まり、1つを名前の横に飾れる(ランキング・チャット・フレンド・プロフィールに表示)
   ・管理者だけの特別な称号は、管理者アカウントの一覧にだけ出る(判定はサーバー)
   ・v4.4: 管理者は、ゲーム内でオリジナルの称号をつくり、好きな人にあげる/取り上げることができる(「🛠 称号をつくる・あげる」)
   サーバー: GET /api/titles  /  POST /api/titles/equip {id}   (定義は backend/titles.py の TITLES)
            管理者: /api/admin/titles/custom ・ /api/admin/titles/grant
   ===================================================================== */
(function(){
  'use strict';
  const CB = ()=> window.CB || {};
  const esc = (s)=> String(s == null ? '' : s).replace(/[&<>"]/g, c=>({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c]));
  const mc = ()=> document.getElementById('modalContent');
  const mo = ()=> document.getElementById('modalOverlay');
  const RLABEL = { common:'ノーマル', rare:'レア', epic:'エピック', legendary:'レジェンド', admin:'特別' };
  const fmt = (n)=> Number(n || 0).toLocaleString('ja-JP');

  let data = null;        // { titles, equipped }
  let filter = 'all';
  let busy = false;
  let adminOn = false;     // 管理者の「称号をつくる・あげる」画面を開いているか
  let adm = { titles:[], limits:{ name:20, desc:60, max:100 } };
  let admView = { mode:'list', titleId:null, editing:null, found:[], holders:[], q:'' };
  const isAdmin = ()=> !!(CB().isAdmin && CB().isAdmin());

  const nameOf = (id)=>{ const t = data && data.titles.find(x=>x.id === id); return t ? t.name : ''; };
  const rarityOf = (id)=>{ const t = data && data.titles.find(x=>x.id === id); return t ? t.rarity : 'common'; };

  // ロビーの自分の名前の下に、付けている称号を出す
  function paintLobby(){
    const el = document.getElementById('lobbyAccountTitle'); if(!el) return;
    const id = data && data.equipped;
    el.textContent = id ? nameOf(id) : '';
    el.className = 'lc-title' + (id ? ' r-' + rarityOf(id) : '');
    el.style.display = id ? '' : 'none';
    if(CB().setMyTitle) CB().setMyTitle(id ? { id, n: nameOf(id), r: rarityOf(id) } : null);
  }

  async function load(){
    if(!(CB().isLoggedIn && CB().isLoggedIn())){ data = null; paintLobby(); return false; }
    try{
      const d = await CB().api('/api/titles');
      data = d;
      paintLobby();
      if(d.newlyUnlocked && d.newlyUnlocked.length && CB().toast){
        const names = d.newlyUnlocked.map(nameOf).filter(Boolean);
        if(names.length) CB().toast('🏷 新しい称号を獲得: ' + names.slice(0, 2).join(' / ') + (names.length > 2 ? ` ほか${names.length - 2}件` : ''));
      }
      return true;
    }catch(e){ return false; }
  }

  function itemHtml(t){
    const eq = data.equipped === t.id;
    let right;
    if(t.owned) right = eq ? `<button type="button" class="ttl-btn on" data-off="1">装備中 ✓</button>` : `<button type="button" class="ttl-btn" data-eq="${esc(t.id)}">つける</button>`;
    else right = `<span class="ttl-lock">🔒</span>`;
    const prog = (!t.owned && t.need) ? `<div class="ttl-prog"><i style="width:${Math.min(100, Math.floor(t.progress / t.need * 100))}%"></i></div><div class="ttl-pn">${fmt(t.progress)} / ${fmt(t.need)}</div>` : '';
    return `<div class="ttl-item r-${t.rarity} ${t.owned ? 'owned' : 'locked'} ${eq ? 'eq' : ''}">
      <div class="ttl-main">
        <div class="ttl-row"><span class="ttl r-${t.rarity}">${esc(t.name)}</span><small class="ttl-rar">${RLABEL[t.rarity] || ''}</small></div>
        <div class="ttl-desc">${esc(t.desc)}</div>${prog}
      </div><div class="ttl-side">${right}</div>
    </div>`;
  }

  function render(){
    const body = mc(); if(!body || body.dataset.mode !== 'titles') return;
    if(adminOn && isAdmin()){ renderAdmin(); return; }
    const logged = !!(CB().isLoggedIn && CB().isLoggedIn());
    let html = `<h2 style="color:var(--gold);">🏷 称号</h2>`;
    if(!logged){ body.innerHTML = html + `<div class="empty-hint">ログインすると、称号を集めて飾れます。</div>`; return; }
    if(!data){ body.innerHTML = html + `<div class="empty-hint">読み込みに失敗しました。もう一度開いてください。</div>`; return; }
    const owned = data.titles.filter(t=>t.owned).length;
    if(isAdmin()) html += `<button type="button" class="ghost-btn ttl-admin-open" id="ttlAdminOpen" style="width:100%;margin:0 0 8px;">🛠 称号をつくる・あげる(管理者)</button>`;
    html += `<div class="sub">遊ぶと称号が手に入ります。つけた称号は、名前の横に表示されます。</div>
      <div class="ttl-now">${data.equipped ? `<span class="ttl r-${rarityOf(data.equipped)}">${esc(nameOf(data.equipped))}</span>` : '<span class="ttl-none">称号をつけていません</span>'}
        <small>${owned} / ${data.titles.length} 獲得</small></div>
      <div class="tab-row ttl-tabs">${[['all','すべて'],['owned','獲得済み'],['locked','未獲得']].map(([k,l])=>`<button type="button" class="tab-btn ${filter === k ? 'active' : ''}" data-tf="${k}">${l}</button>`).join('')}</div>`;
    const rank = (r)=> RARITY_ORDER.indexOf(r);
    const list = data.titles.filter(t=> filter === 'all' || (filter === 'owned' ? t.owned : !t.owned))
      .sort((a, b)=> (b.owned - a.owned) || (rank(b.rarity) - rank(a.rarity)));
    html += `<div class="ttl-list">${list.length ? list.map(itemHtml).join('') : '<div class="empty-hint">ここには、まだありません。</div>'}</div>`;
    const keep = body.scrollTop;
    body.innerHTML = html; body.scrollTop = keep;
    body.querySelectorAll('[data-tf]').forEach(b=> b.addEventListener('click', ()=>{ filter = b.dataset.tf; render(); }));
    body.querySelectorAll('[data-eq]').forEach(b=> b.addEventListener('click', ()=> equip(b.dataset.eq)));
    body.querySelectorAll('[data-off]').forEach(b=> b.addEventListener('click', ()=> equip(null)));
    const ao = body.querySelector('#ttlAdminOpen'); if(ao) ao.addEventListener('click', ()=> openAdmin());
  }
  const RARITY_ORDER = ['common', 'rare', 'epic', 'legendary', 'admin'];

  async function equip(id){
    if(busy) return; busy = true;
    const prev = data.equipped;
    data.equipped = id; paintLobby(); render();          // 先に画面へ反映(返事を待たない)
    try{
      await CB().api('/api/titles/equip', 'POST', { id });
      if(CB().sound) CB().sound('coin');
    }catch(e){
      data.equipped = prev; paintLobby(); render();
      alert(e.message || '変更できませんでした');
    }
    busy = false;
  }

  async function open(){
    const body = mc(); if(!body) return;
    body.dataset.mode = 'titles';
    adminOn = false;
    mo().classList.add('show');
    if(data) render(); else body.innerHTML = `<h2 style="color:var(--gold);">🏷 称号</h2><div class="empty-hint">読み込み中...</div>`;
    await load();
    if(mo().classList.contains('show') && mc().dataset.mode === 'titles') render();
  }

  const btn = document.getElementById('titleTitlesBtn');
  if(btn) btn.addEventListener('click', ()=>{ if(CB().hideTitle) CB().hideTitle(); open(); });

  // ログインしたとき・別のアカウントに替わったときに、付けている称号を読み直す
  let lastUser = null;
  function watch(){
    const u = (CB().isLoggedIn && CB().isLoggedIn()) ? CB().userId() : null;
    if(u !== lastUser){ lastUser = u; data = null; paintLobby(); if(u) load(); }
  }
  setTimeout(watch, 1500);
  setInterval(()=>{ if(!document.hidden) watch(); }, 5000);

  // ===================== 🛠 管理者: オリジナルの称号 =====================
  const RARITIES = [['common', 'ノーマル'], ['rare', 'レア'], ['epic', 'エピック'], ['legendary', 'レジェンド']];
  const adminActive = ()=> adminOn && mo().classList.contains('show') && mc().dataset.mode === 'titles';

  async function openAdmin(){
    if(!isAdmin()) return;
    const body = mc(); if(!body) return;
    body.dataset.mode = 'titles';
    adminOn = true;
    admView = { mode:'list', titleId:null, editing:null, found:[], holders:[], q:'' };
    mo().classList.add('show');
    body.innerHTML = `<h2 style="color:var(--gold);">🛠 称号をつくる</h2><div class="empty-hint">読み込み中...</div>`;
    await loadAdmin();
  }
  async function loadAdmin(){
    try{ adm = await CB().api('/api/admin/titles/custom'); }
    catch(e){ if(adminActive()) mc().innerHTML = `<h2 style="color:var(--gold);">🛠 称号をつくる</h2><div class="empty-hint">${esc(e.message || '読み込めませんでした')}</div>`; return; }
    if(adminActive()) renderAdmin();
  }
  const rarSel = (cur)=> `<select id="tcRar" class="tc-in">${RARITIES.map(([k, l])=> `<option value="${k}" ${k === cur ? 'selected' : ''}>${l}</option>`).join('')}</select>`;

  function renderAdmin(){
    const body = mc(); if(!body) return;
    const keep = body.scrollTop;
    const ed = admView.editing ? adm.titles.find(t=> t.id === admView.editing) : null;
    const L = adm.limits;
    let html = `<h2 style="color:var(--gold);">🛠 称号をつくる</h2>
      <button type="button" class="tc-back" id="tcBack">‹ 称号の一覧へ</button>`;
    if(admView.mode === 'grant'){
      const t = adm.titles.find(x=> x.id === admView.titleId);
      if(!t){ admView.mode = 'list'; return renderAdmin(); }
      html += `<div class="ttl-item r-${t.rarity} owned"><div class="ttl-main"><div class="ttl-row"><span class="ttl r-${t.rarity}">${esc(t.name)}</span><small class="ttl-rar">${esc(RLABEL[t.rarity] || '')}</small></div>
          <div class="ttl-desc">${esc(t.desc || '(説明なし)')} ・ 持っている人: ${t.holders}人</div></div></div>
        <div class="tc-sec"><div class="tc-h">いま持っている人</div>
          ${admView.holders.length ? admView.holders.map(u=> `<div class="tc-urow"><span><b>${esc(u.name || u.id)}</b><small>ID: ${esc(u.id)}</small></span><button type="button" class="ghost-btn tc-sbtn" data-rev="${esc(u.id)}">取り上げる</button></div>`).join('') : '<div class="empty-hint">まだ誰も持っていません</div>'}</div>
        <div class="tc-sec"><div class="tc-h">あげる相手をさがす</div>
          <input id="tcUq" class="tc-in" type="search" maxlength="30" placeholder="🔍 IDか名前" value="${esc(admView.q)}" autocomplete="off">
          <div id="tcFound">${foundHtml()}</div>
          <button type="button" class="ghost-btn" id="tcAll" style="width:100%;margin-top:8px;">🎁 全員にあげる</button></div>`;
    }else{
      html += `<div class="tc-sec"><div class="tc-h">${ed ? '✏️ 称号をなおす' : '✨ 新しい称号をつくる'}</div>
          <input id="tcName" class="tc-in" type="text" maxlength="${L.name}" placeholder="名前(絵文字もOK)例: 🌟 ゲーム神" value="${esc(ed ? ed.name : '')}" autocomplete="off">
          <input id="tcDesc" class="tc-in" type="text" maxlength="${L.desc}" placeholder="説明(省略できます)" value="${esc(ed ? ed.desc : '')}" autocomplete="off">
          ${rarSel(ed ? ed.rarity : 'rare')}
          <div class="tc-prev">見た目: <span class="ttl r-rare" id="tcPrev">${esc(ed ? ed.name : '名前')}</span></div>
          <div id="tcErr" class="tc-err"></div>
          <div class="tc-btns"><button type="button" class="primary-btn" id="tcSave">${ed ? '保存する' : 'つくる'}</button>${ed ? `<button type="button" class="ghost-btn" id="tcCancel">やめる</button>` : ''}</div></div>
        <div class="tc-sec"><div class="tc-h">つくった称号(${adm.titles.length} / ${L.max})</div>
          ${adm.titles.length ? adm.titles.map(t=> `<div class="ttl-item r-${t.rarity} owned"><div class="ttl-main"><div class="ttl-row"><span class="ttl r-${t.rarity}">${esc(t.name)}</span><small class="ttl-rar">${esc(RLABEL[t.rarity] || '')}</small></div>
              <div class="ttl-desc">${esc(t.desc || '(説明なし)')} ・ ${t.holders}人が持っています</div>
              <div class="tc-acts"><button type="button" class="ttl-btn" data-give="${esc(t.id)}">🎁 あげる/取り上げる</button><button type="button" class="ttl-btn" data-edit="${esc(t.id)}">✏️</button><button type="button" class="ttl-btn" data-rm="${esc(t.id)}">🗑</button></div></div></div>`).join('') : '<div class="empty-hint">まだありません。上のフォームからつくってみましょう</div>'}</div>`;
    }
    body.innerHTML = html; body.scrollTop = keep;
    wireAdmin(body);
  }
  function foundHtml(){
    const has = new Set(admView.holders.map(u=> u.id));
    return admView.found.map(u=> `<div class="tc-urow"><span><b>${esc(u.name || u.id)}</b><small>ID: ${esc(u.id)}</small></span>${has.has(u.id)
      ? `<button type="button" class="ghost-btn tc-sbtn" data-rev="${esc(u.id)}">取り上げる</button>`
      : `<button type="button" class="primary-btn tc-sbtn" data-gv="${esc(u.id)}">あげる</button>`}</div>`).join('') || (admView.q ? '<div class="empty-hint">見つかりません</div>' : '');
  }

  async function grant(titleId, userIds, on, all){
    if(busy) return; busy = true;
    try{
      const d = await CB().api('/api/admin/titles/grant', 'POST', all ? { titleId, to:'all', on } : { titleId, userIds, on });
      if(CB().toast) CB().toast(`${on ? '🎁 あげました' : '取り上げました'}(${d.count}人)`);
      await loadAdmin();
      if(admView.mode === 'grant') await loadHolders(titleId);
    }catch(e){ alert(e.message || '変更できませんでした'); }
    busy = false;
  }
  async function loadHolders(titleId){
    try{ const d = await CB().api(`/api/admin/titles/custom/${titleId.slice(2)}/holders`); admView.holders = d.holders || []; }catch(e){ admView.holders = []; }
    if(adminActive() && admView.mode === 'grant') renderAdmin();
  }

  function wireAdmin(body){
    const back = body.querySelector('#tcBack');
    back.addEventListener('click', ()=>{
      if(admView.mode === 'grant'){ admView = { mode:'list', titleId:null, editing:null, found:[], holders:[], q:'' }; renderAdmin(); }
      else { adminOn = false; render(); }
    });
    const nm = body.querySelector('#tcName'), rar = body.querySelector('#tcRar'), prev = body.querySelector('#tcPrev');
    if(nm){
      const upd = ()=>{ prev.textContent = nm.value.trim() || '名前'; prev.className = 'ttl r-' + rar.value; };
      nm.addEventListener('input', upd); rar.addEventListener('change', upd); upd();
      const err = body.querySelector('#tcErr');
      body.querySelector('#tcSave').addEventListener('click', async ()=>{
        if(busy) return; busy = true; err.textContent = '';
        const payload = { name: nm.value, desc: body.querySelector('#tcDesc').value, rarity: rar.value };
        try{
          if(admView.editing) await CB().api(`/api/admin/titles/custom/${admView.editing.slice(2)}/update`, 'POST', payload);
          else await CB().api('/api/admin/titles/custom', 'POST', payload);
          admView.editing = null; await loadAdmin();
          if(CB().toast) CB().toast('🏷 称号を保存しました');
          load();                                      // 自分の称号一覧も読み直す
        }catch(e){ err.textContent = e.message || '保存できませんでした'; }
        busy = false;
      });
      const cc = body.querySelector('#tcCancel'); if(cc) cc.addEventListener('click', ()=>{ admView.editing = null; renderAdmin(); });
    }
    body.querySelectorAll('[data-edit]').forEach(b=> b.addEventListener('click', ()=>{ admView.editing = b.dataset.edit; renderAdmin(); body.scrollTop = 0; mc().scrollTop = 0; }));
    body.querySelectorAll('[data-give]').forEach(b=> b.addEventListener('click', ()=>{
      admView = { mode:'grant', titleId:b.dataset.give, editing:null, found:[], holders:[], q:'' };
      renderAdmin(); mc().scrollTop = 0; loadHolders(b.dataset.give);
    }));
    body.querySelectorAll('[data-rm]').forEach(b=> b.addEventListener('click', async ()=>{
      const t = adm.titles.find(x=> x.id === b.dataset.rm); if(!t) return;
      if(!confirm(`「${t.name}」を消しますか?\n持っている ${t.holders} 人からも消えます。`)) return;
      try{ await CB().api(`/api/admin/titles/custom/${t.id.slice(2)}`, 'DELETE'); await loadAdmin(); load(); }catch(e){ alert(e.message || '消せませんでした'); }
    }));
    const uq = body.querySelector('#tcUq');
    if(uq){
      let tm;
      uq.addEventListener('input', ()=>{
        clearTimeout(tm);
        tm = setTimeout(async ()=>{
          admView.q = uq.value.trim();
          if(!admView.q){ admView.found = []; }
          else{ try{ const d = await CB().api('/api/admin/users?q=' + encodeURIComponent(admView.q)); admView.found = (d.users || []).slice(0, 12); }catch(e){ admView.found = []; } }
          const box = body.querySelector('#tcFound'); if(box && adminActive()){ box.innerHTML = foundHtml(); wireRows(body); }
        }, 350);
      });
      const all = body.querySelector('#tcAll');
      if(all) all.addEventListener('click', ()=>{ const t = adm.titles.find(x=> x.id === admView.titleId); if(t && confirm(`「${t.name}」を、登録している全員にあげますか?`)) grant(admView.titleId, null, true, true); });
    }
    wireRows(body);
  }
  function wireRows(body){
    body.querySelectorAll('[data-gv]').forEach(b=> b.onclick = ()=> grant(admView.titleId, [b.dataset.gv], true));
    body.querySelectorAll('[data-rev]').forEach(b=> b.onclick = ()=> grant(admView.titleId, [b.dataset.rev], false));
  }

  window.CBTitles = { open, reload: load, openAdmin };
})();
