/* =====================================================================
   💎 プレミアム画面 / ⏱ ブースト / 🌨 限定モード (v4.3.0)  サーバー: backend/v43.py (/api/v43/eco ほか)
   ・💎プレミアムコイン: とても入手困難。ウィンターパスの高レベル報酬と、限定モードの挑戦の、超低確率ドロップだけ
   ・ショップ: 💎で、永久コイン2倍・経験値/コイン/イベント通貨の2〜5倍ブースト券を買う
   ・お金での購入は、まだありません(「参考価格」の表示だけ)。実装するときは backend/v43.py の PREMIUM_PACKS と purchasable を見ること
   ・コインのブースト倍率は、ここ(window.NXBoost)から script.js / minigames.js が読む。経験値・イベント通貨は、サーバーが掛ける
   ===================================================================== */
(function(){
  'use strict';
  const C = window.CBV43Core; if(!C) return;
  const CB = ()=> window.CB || {};
  const { esc, fmt, notify, modalOpen, modalIs, logged } = C;
  const $id = (id)=> document.getElementById(id);
  const yen = (n)=> '¥' + Number(n).toLocaleString('ja-JP');
  let eco = null, ecoAt = 0, busy = false, note = '';

  // ---- コインのブースト倍率(画面で数えるコインに掛ける) ----
  function calc(kind){
    if(!eco) return 1; const el = (Date.now() - ecoAt) / 1000; let m = 1;
    (eco.boosts || []).forEach(b=>{ if(b.kind === kind && b.left - el > 0) m = Math.max(m, b.mult); });
    if(kind === 'coin' && eco.perm && eco.perm.coin2) m *= 2;
    return m;
  }
  window.NXBoost = { coin: ()=> calc('coin'), xp: ()=> calc('xp'), event: ()=> calc('event') };

  async function refresh(){
    if(!logged()){ eco = null; chip(); return null; }
    try{ eco = await CB().api('/api/v43/eco'); ecoAt = Date.now(); }catch(e){}
    chip(); if(modalIs('v43-premium')) render();
    return eco;
  }
  const left = (b)=> Math.max(0, Math.floor(b.left - (Date.now() - ecoAt) / 1000));
  const clock = (sec)=> { const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); };
  const KIND = { xp: ['❄', '経験値'], coin: ['🪙', 'コイン'], event: ['🍬', 'イベント通貨'] };

  // ---- ロビーのチップ(💎の枚数と、発動中のブースト) ----
  function setupChip(){
    const hero = document.querySelector('.lobby-hero'); if(!hero || $id('nxChips')) return;
    const row = document.createElement('div'); row.id = 'nxChips'; row.className = 'lobby-chips';
    row.innerHTML = '<button type="button" class="chip-prem" id="chipPrem">💎 <b id="chipPremN">–</b></button><button type="button" class="chip-boost" id="chipBoost">⏱ ブースト</button>';
    const xm = $id('lobbyXmas'); hero.insertBefore(row, xm || null);
    row.querySelectorAll('button').forEach(b=> b.addEventListener('click', open));
  }
  function chip(){
    setupChip(); const n = $id('chipPremN'), b = $id('chipBoost'); if(!n || !b) return;
    if(!eco){ n.textContent = '–'; b.textContent = '⏱ ブースト'; b.classList.remove('on'); return; }
    n.textContent = fmt(eco.premium);
    const act = (eco.boosts || []).filter(x=> left(x) > 0).sort((p, q)=> left(q) - left(p));
    const perm = eco.perm && eco.perm.coin2 ? ' 🪙永久×2' : '';
    b.classList.toggle('on', act.length > 0 || !!perm);
    b.textContent = act.length ? '⏱ ' + act.slice(0, 2).map(x=> `${KIND[x.kind][0]}×${x.mult} ${clock(left(x))}`).join('  ') + perm : '⏱ ブースト' + perm;
  }
  setInterval(()=>{ chip(); if(modalIs('v43-premium')) tick(); }, 1000);
  function tick(){ document.querySelectorAll('[data-left]').forEach(el=>{ const k = el.dataset.left; const bst = (eco.boosts || []).find(x=> x.kind === k); if(bst) el.textContent = clock(left(bst)); }); }

  // ---- プレミアム画面 ----
  function render(){
    if(!modalIs('v43-premium')) return;
    if(!eco){ modalOpen('v43-premium', '<h2>💎 プレミアム</h2><div class="empty-hint">読み込めませんでした。</div>'); return; }
    const m = CB().modal().el, keep = m.scrollTop;
    const act = (eco.boosts || []).filter(x=> left(x) > 0);
    modalOpen('v43-premium', `<h2>💎 プレミアム</h2>
      <div class="pr-hero"><div class="pr-n">💎 <b>${fmt(eco.premium)}</b> 枚</div><small>これまでに ${fmt(eco.premiumTotal)} 枚 手に入れた ・ とても入手困難なコインです</small>
        <div class="pr-act">${act.length || (eco.perm && eco.perm.coin2) ? act.map(x=> `<span class="pr-pill">${KIND[x.kind][0]} ${KIND[x.kind][1]} ×${x.mult} <b data-left="${x.kind}">${clock(left(x))}</b></span>`).join('') + (eco.perm && eco.perm.coin2 ? '<span class="pr-pill perm">🪙 コイン ×2 (ずっと)</span>' : '') : '<span class="pr-none">いま発動中のブーストは、ありません</span>'}</div></div>
      ${note ? `<div class="wp-notice">${note}</div>` : ''}
      <div class="col-sec"><h3>⏱ ブースト券 <small>${(eco.inv || []).reduce((a, t)=> a + t.n, 0)} 枚</small></h3>
        ${(eco.inv || []).length ? (eco.inv || []).map(t=> `<div class="pr-row"><div class="pr-nm">${esc(t.label)}<small>× ${t.n} 枚</small></div><button type="button" class="ghost-btn" data-use='${esc(JSON.stringify({ kind: t.kind, mult: t.mult, minutes: t.minutes }))}'>使う</button></div>`).join('') : '<div class="empty-hint">ブースト券は、ありません。ウィンターパスの報酬や、ショップで手に入ります。</div>'}
        <div class="sub" style="margin-top:6px;">使うと、その時間のあいだ、経験値・コイン・イベント通貨が増えます。同じ種類は、同じ倍率なら時間が足されます。</div></div>
      <div class="col-sec"><h3>🛒 ショップ <small>💎で買います</small></h3>
        ${(eco.shop || []).map(x=> `<div class="pr-row"><div class="pr-nm">${esc(x.name)}<small>${esc(x.desc)}</small><small class="pr-ref">参考価格 ${yen(x.refYen)} 相当(仮・お金では まだ買えません)</small></div>
          <button type="button" class="primary-btn pr-buy" data-buy="${esc(x.id)}" ${x.owned || eco.premium < x.cost ? 'disabled' : ''}>${x.owned ? '購入ずみ' : `💎 ${x.cost}`}</button></div>`).join('')}</div>
      <div class="col-sec"><h3>🌨 限定モード「ブリザード・ラッシュ」</h3>
        <div class="pr-lim"><div>吹きつける氷をよけつづける、1回きりのチャレンジ。<b>遊ぶたびに、とても低い確率で💎が1枚</b>落ちます(1回 ${(eco.limited.dropRate.base * 100).toFixed(1)}〜${(eco.limited.dropRate.max * 100).toFixed(1)}%。スコアが ${fmt(eco.limited.dropRate.fullScore)} 点で最大)。15秒以上遊ぶと抽選されます。</div>
          <div class="pr-left">今日あと <b>${eco.limited.left}</b> / ${eco.limited.perDay} 回</div>
          <button type="button" class="primary-btn" id="prLimited" ${eco.limited.left ? '' : 'disabled'}>🌨 挑戦する</button></div></div>
      <div class="col-sec"><h3>💳 💎をお金で買う <small>準備中</small></h3>
        <div class="pr-packs">${(eco.packs || []).map(p=> `<div class="pr-pack"><b>💎 ${p.coins}</b><span>${yen(p.yen)}</span><small>1枚 ${yen(Math.round(p.yen / p.coins))}</small></div>`).join('')}</div>
        <div class="sub pr-warn">※ 表示は<b>参考価格(仮)</b>です。いまは、お金での購入はできません(準備中)。💎は、ゲームを遊んで手に入れられます。確率はすべて上の表示のとおりです。</div></div>`);
    const m2 = CB().modal().el; m2.scrollTop = keep;
    m2.querySelectorAll('[data-use]').forEach(b=> b.addEventListener('click', ()=> useBoost(JSON.parse(b.dataset.use))));
    m2.querySelectorAll('[data-buy]').forEach(b=> b.addEventListener('click', ()=> buy(b.dataset.buy)));
    const lim = m2.querySelector('#prLimited'); if(lim) lim.addEventListener('click', startLimited);
  }
  async function open(){
    if(!logged()){ if(window.CBV43) window.CBV43.go('profile'); return; }
    C.goLobbyHide(); note = '';
    modalOpen('v43-premium', '<h2>💎 プレミアム</h2><div class="empty-hint">読み込み中...</div>');
    await refresh(); render();
  }
  async function useBoost(t){
    if(busy) return; busy = true;
    try{ eco = await CB().api('/api/v43/boost/use', 'POST', t); ecoAt = Date.now(); note = '⏱ ブーストを使いました！'; if(CB().sound) CB().sound('coin'); }
    catch(e){ note = esc(e.message || '使えませんでした'); }
    busy = false; chip(); render();
  }
  async function buy(id){
    if(busy) return; busy = true;
    try{ const d = await CB().api('/api/v43/shop/buy', 'POST', { item: id }); eco = d; ecoAt = Date.now(); note = `🛒 ${esc(d.bought)} を買いました！`; if(CB().sound) CB().sound('win'); }
    catch(e){ note = esc(e.message || '買えませんでした'); }
    busy = false; chip(); render();
  }

  // ---- 限定モード: はじめる → ゲーム → 結果を送って、抽選 ----
  async function startLimited(){
    if(busy) return; busy = true;
    try{
      const d = await CB().api('/api/v43/limited/start', 'POST', {});
      window.__nxLimited = { token: d.token, at: Date.now() };
      CB().closeModal();
      if(window.CBMini){ window.CBMini.start('blizzard', true); }
    }catch(e){ note = esc(e.message || 'はじめられませんでした'); render(); }
    busy = false;
  }
  async function finishLimited(score){
    const lim = window.__nxLimited; if(!lim) return; window.__nxLimited = null;
    try{
      const d = await CB().api('/api/v43/limited/finish', 'POST', { token: lim.token, score: String(score) });
      eco = d; ecoAt = Date.now(); chip();
      if(d.bonusCoins && CB().refreshFromServer) CB().refreshFromServer();
      setTimeout(()=>{
        if(d.dropped){ C.rareFx('💎 プレミアムコインを手に入れた！'); notify('<span class="ach-ic">💎</span><span class="ach-tx"><b>とても低い確率を、引きあてました！</b><em>プレミアムコイン +1</em><span>プレミアムの画面で使えます</span></span>', 'ach', 6000); }
        else notify(`<span class="ach-ic">🌨</span><span class="ach-tx"><b>おつかれさま！</b><em>今日あと ${d.limited.left} 回</em><span>🪙+${fmt(d.bonusCoins)} ❄+${fmt(d.bonusXp)}XP ・ 💎のドロップ確率 ${(d.chance * 100).toFixed(2)}%</span></span>`, '', 5200);
      }, 900);
    }catch(e){ notify(`<span class="ach-tx"><b>${esc(e.message || '結果を送れませんでした')}</b></span>`, '', 3600); }
  }
  // ゲーム終了のフックに、限定モードの結果送信を足す
  const wait = setInterval(()=>{
    if(!window.CBV43 || !window.CBV43.onMiniEnd) return; clearInterval(wait);
    const orig = window.CBV43.onMiniEnd;
    window.CBV43.onMiniEnd = function(r){ if(r && r.game === 'blizzard' && window.__nxLimited) finishLimited(r.score); return orig.apply(this, arguments); };
  }, 300);

  window.CBEco = { open, refresh, info: ()=> eco };
  let was = false;
  setInterval(()=>{ const now = logged(); if(now && !was){ was = true; refresh(); } if(!now){ was = false; if(eco){ eco = null; chip(); } } }, 1500);
  window.addEventListener('load', ()=> setTimeout(()=>{ setupChip(); if(logged()) refresh(); else chip(); }, 2200));
  setInterval(()=>{ if(logged() && !document.hidden) refresh(); }, 90000);
})();
