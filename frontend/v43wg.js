/* =====================================================================
   ❄ ウィンターガチャ(v4.3.0)  サーバー: backend/v43.py (/api/v43/wgacha/...)
   ・ロビーの「ガチャ」を押すと、ふつうのガチャ / ウィンターガチャ を選ぶ画面が出る
   ・冬のスキン18種(レア8・エピック6・レジェンド4)。1回 1,500 / 10回 13,500(10%おトク)。確率は画面にも表示
   ・天井(エピック以上 40回 / レジェンド 200回)・10連の保証・重複はコインに返金
   ===================================================================== */
(function(){
  'use strict';
  const C = window.CBV43Core; if(!C) return;
  const CB = ()=> window.CB || {};
  const { esc, fmt, modalOpen, modalIs, logged } = C;
  const TIER = { rare: ['レア', '#6fb6ff'], epic: ['エピック', '#c08cff'], legend: ['レジェンド', '#ffd27c'], miss: ['ハズレ', '#8a96ad'] };
  let st = null, busy = false, last = null;

  const skinOf = (id)=> { const info = CB().skinsInfo ? CB().skinsInfo() : { list: [], owned: [] }; return { s: info.list.find(x=> x.id === id) || { id, name: id, colors: [] }, owned: info.owned.includes(id) }; };
  const swatch = (s)=> `<span class="wg-sw">${(s.colors || []).slice(0, 5).map(c=> `<i style="background:${c}"></i>`).join('')}</span>`;
  async function load(){ if(!logged()) return null; try{ st = await CB().api('/api/v43/wgacha/state'); }catch(e){ st = null; } return st; }

  function hub(){
    C.goLobbyHide();
    modalOpen('v43-ghub', `<h2>🎰 ガチャ</h2>
      <button type="button" class="gh-card" id="ghNormal"><span class="gh-ic">🎰</span><span class="gh-tx"><b>ふつうのガチャ</b><small>超高難度(1スキン 0.03%)。引くたびに、天井が近づきます</small></span><i>›</i></button>
      <button type="button" class="gh-card gh-winter" id="ghWinter"><span class="gh-ic">❄</span><span class="gh-tx"><b>ウィンターガチャ</b><small>冬のスキン18種。レア25% / エピック4.4% / レジェンド0.6%。天井・10連保証あり</small></span><i>›</i><em>NEW</em></button>`);
    const m = CB().modal().el;
    m.querySelector('#ghNormal').addEventListener('click', ()=>{ CB().closeModal(); setTimeout(()=> CB().openGacha(), 120); });
    m.querySelector('#ghWinter').addEventListener('click', open);
  }

  const pityBar = (v, max)=> `<div class="v43-bar"><i style="width:${Math.max(0, Math.min(100, v / max * 100))}%"></i></div>`;
  function renderMain(){
    if(!modalIs('v43-wgacha')) return;
    if(!st){ modalOpen('v43-wgacha', '<h2>❄ ウィンターガチャ</h2><div class="empty-hint">読み込めませんでした。</div>'); return; }
    const coins = Number(st.coins) || 0, m = CB().modal().el, keep = m.scrollTop;
    const owned = new Set(st.owned);
    const row = (tier)=> `<div class="wg-tier" style="--tc:${TIER[tier][1]}"><h3>${TIER[tier][0]} <small>${st.pool[tier].filter(id=> owned.has(id)).length} / ${st.pool[tier].length}</small></h3>
      <div class="wg-pool">${st.pool[tier].map(id=>{ const { s } = skinOf(id); return `<div class="wg-it ${owned.has(id) ? 'own' : ''}">${swatch(s)}<b>${esc(s.name)}</b>${owned.has(id) ? '<em>✓</em>' : ''}</div>`; }).join('')}</div></div>`;
    modalOpen('v43-wgacha', `<h2 class="wp-title">❄ ウィンターガチャ</h2>
      <div class="wg-hero"><div class="wp-snow"></div><div class="wg-coins">🪙 ${fmt(coins)}</div>
        <div class="wg-pity"><div><span>エピック以上まで あと</span><b>${st.pity.epicIn}</b><span>回</span>${pityBar(st.pityMax.epic - st.pity.epicIn, st.pityMax.epic)}</div>
          <div><span>レジェンド確定まで あと</span><b>${st.pity.legendIn}</b><span>回</span>${pityBar(st.pityMax.legend - st.pity.legendIn, st.pityMax.legend)}</div></div></div>
      ${last ? `<div class="wp-notice">${last}</div>` : ''}
      <div class="wg-btns"><button type="button" class="primary-btn" id="wg1" ${coins < st.cost ? 'disabled' : ''}>1回 <small>🪙 ${st.cost.toLocaleString('ja-JP')}</small></button>
        <button type="button" class="primary-btn wg-ten" id="wg10" ${coins < st.cost10 ? 'disabled' : ''}>10回 <small>🪙 ${st.cost10.toLocaleString('ja-JP')}</small><em>10%おトク・レア以上1つ保証</em></button></div>
      ${row('legend')}${row('epic')}${row('rare')}
      <div class="col-sec"><h3>📊 提供割合</h3><div class="wg-rates">
        <div style="--tc:${TIER.legend[1]}"><b>レジェンド</b><span>${st.rate.legend}%</span><small>(1種ごと ${(st.rate.legend / 4).toFixed(2)}%)</small></div>
        <div style="--tc:${TIER.epic[1]}"><b>エピック</b><span>${st.rate.epic}%</span><small>(1種ごと ${(st.rate.epic / 6).toFixed(2)}%)</small></div>
        <div style="--tc:${TIER.rare[1]}"><b>レア</b><span>${st.rate.rare}%</span><small>(1種ごと ${(st.rate.rare / 8).toFixed(3)}%)</small></div>
        <div style="--tc:${TIER.miss[1]}"><b>ハズレ</b><span>${(100 - st.rate.legend - st.rate.epic - st.rate.rare).toFixed(1)}%</span><small>🪙${st.refund.miss} 返金</small></div></div>
        <div class="sub wg-note">・エピック以上が ${st.pityMax.epic} 回出ないと、次は必ずエピック以上(レジェンドの可能性も) ・レジェンドが ${st.pityMax.legend} 回出ないと、次は必ずレジェンド<br>
          ・もっているスキンが出たときは、🪙に返金(レア ${st.refund.rare} / エピック ${st.refund.epic.toLocaleString('ja-JP')} / レジェンド ${st.refund.legend.toLocaleString('ja-JP')}) ・これまでに ${st.pulls} 回 引きました</div></div>`);
    const m2 = CB().modal().el; m2.scrollTop = keep;
    m2.querySelector('#wg1').addEventListener('click', ()=> pull(1));
    m2.querySelector('#wg10').addEventListener('click', ()=> pull(10));
  }

  async function pull(n){
    if(busy) return; busy = true;
    try{
      const d = await CB().api('/api/v43/wgacha/pull', 'POST', { count: n });
      st = d; last = ''; if(CB().setCoins) CB().setCoins(d.coins); if(CB().setOwnedSkins) CB().setOwnedSkins(d.skins);
      await reveal(d.results);
    }catch(e){ last = esc(e.message || 'ガチャを引けませんでした'); }
    busy = false; renderMain();
  }

  // ---- 結果のお披露目(1枚ずつ、めくれる) ----
  function reveal(results){
    return new Promise(resolve=>{
      const ov = document.createElement('div'); ov.className = 'wg-reveal';
      ov.innerHTML = `<div class="wg-rv-box"><div class="wg-rv-title">❄ けっか</div><div class="wg-rv-grid"></div><button type="button" class="primary-btn wg-rv-ok" disabled>閉じる</button></div>`;
      document.body.appendChild(ov); requestAnimationFrame(()=> ov.classList.add('in'));
      const grid = ov.querySelector('.wg-rv-grid'), ok = ov.querySelector('.wg-rv-ok'), RANK = { miss: 0, rare: 1, epic: 2, legend: 3 };
      const top = results.reduce((a, r)=> Math.max(a, RANK[r.tier]), 0);
      let refund = 0, newCount = 0;
      results.forEach((r, i)=>{
        const { s } = r.skin ? skinOf(r.skin) : { s: null };
        const card = document.createElement('div'); card.className = `wg-card t-${r.tier}`; card.style.setProperty('--tc', TIER[r.tier][1]); card.style.animationDelay = (i * .14) + 's';
        card.innerHTML = r.skin ? `${swatch(s)}<b>${esc(s.name)}</b><span class="wg-tag">${TIER[r.tier][0]}</span>${r.dup ? `<em class="wg-dup">重複 → 🪙+${r.refund.toLocaleString('ja-JP')}</em>` : '<em class="wg-new">NEW!</em>'}` : `<span class="wg-miss">❄</span><b>ハズレ</b><em class="wg-dup">🪙+${r.refund}</em>`;
        grid.appendChild(card); refund += r.refund; if(r.skin && !r.dup) newCount++;
        setTimeout(()=>{ if(CB().sound) CB().sound(r.tier === 'legend' ? 'win' : r.tier === 'epic' ? 'coin' : 'tick'); }, i * 140);
      });
      setTimeout(()=>{ if(top === 3) C.rareFx('❄ レジェンドを引きあてた！'); else if(top === 2) C.victoryFx('<b>EPIC!</b>'); ok.disabled = false; }, results.length * 140 + 300);
      last = `${results.length}回の結果: 新しいスキン ${newCount} 個 ・ 返金 🪙${refund.toLocaleString('ja-JP')}`;
      ok.addEventListener('click', ()=>{ ov.classList.remove('in'); setTimeout(()=>{ ov.remove(); resolve(); }, 250); });
    });
  }

  async function open(){
    if(!logged()){ if(window.CBV43) window.CBV43.go('profile'); return; }
    C.goLobbyHide(); last = '';
    modalOpen('v43-wgacha', '<h2 class="wp-title">❄ ウィンターガチャ</h2><div class="empty-hint">読み込み中...</div>');
    await load(); renderMain();
  }

  // ロビーの「ガチャ」ボタンは、ふつう/ウィンターを選ぶ画面にする(元の動きは、その中の「ふつうのガチャ」から)
  const btn = document.getElementById('titleGachaBtn');
  if(btn) btn.addEventListener('click', (e)=>{ e.stopImmediatePropagation(); e.preventDefault(); if(logged()) hub(); else CB().openGacha(); }, true);
  window.CBWGacha = { open, hub };
})();
