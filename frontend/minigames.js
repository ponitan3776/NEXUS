/* =====================================================================
   🕹 ミニゲーム集 (v3.2) — テトリス/ブロックブラスト風とは関係ない、独立した6本のゲーム
   ・script.js が公開する window.CB (コイン・XP・イベント報告など)を使って報酬を渡す
   ・各ゲームは  start(stage, api) → 後片付け関数  を返す。終わったら api.finish({...}) を呼ぶだけ
   ===================================================================== */
(function(){
  'use strict';
  const CB = ()=> window.CB || {};
  const $ = (tag, cls, html)=>{ const e = document.createElement(tag); if(cls) e.className = cls; if(html != null) e.innerHTML = html; return e; };
  const clamp = (v,a,b)=> Math.max(a, Math.min(b, v));
  const rnd = (n)=> Math.floor(Math.random()*n);
  const shuffle = (a)=>{ for(let i=a.length-1;i>0;i--){ const j = rnd(i+1); [a[i],a[j]] = [a[j],a[i]]; } return a; };
  const REC_KEY = 'nexus-mini-v1';
  let rec = {};
  try{ rec = JSON.parse(localStorage.getItem(REC_KEY) || '{}'); }catch(e){}
  const saveRec = ()=>{ try{ localStorage.setItem(REC_KEY, JSON.stringify(rec)); }catch(e){} };

  /* ---------- テストしやすいよう、純粋なロジックは外に出しておく ---------- */
  // 2048: 1行(0=空き)を左に寄せる計画を立てる。各タイルの移動先と、どれが合体するかを返す(アニメーション用)
  //   → { moves:[{from, to, merge}], result:[...], gain }   merge=true のタイルは、to にいる先客と合体して消える
  function planSlide(values){
    const moves = []; let dest = 0, last = null, gain = 0;
    values.forEach((v, from)=>{
      if(!v) return;
      if(last && !last.merged && last.v === v){
        moves.push({ from, to:last.to, merge:true }); last.merged = true; gain += v*2;
      } else {
        const m = { from, to:dest++, v, merge:false, merged:false }; moves.push(m); last = m;
      }
    });
    const result = new Array(values.length).fill(0);
    moves.forEach(m=>{ if(!m.merge) result[m.to] = values[m.from]; });
    moves.forEach(m=>{ if(m.merge) result[m.to] *= 2; });
    return { moves: moves.map(m=>({ from:m.from, to:m.to, merge:m.merge })), result, gain };
  }
  function slideLine(line){ const p = planSlide(line); return [p.result, p.gain]; }
  // マインスイーパー: 8近傍
  function neighbors(i, R, C){
    const r = Math.floor(i/C), c = i%C, out = [];
    for(let dr=-1;dr<=1;dr++) for(let dc=-1;dc<=1;dc++){
      if(!dr && !dc) continue;
      const rr = r+dr, cc = c+dc;
      if(rr>=0 && rr<R && cc>=0 && cc<C) out.push(rr*C+cc);
    }
    return out;
  }
  // 最初に開けたマス(とその周り)には地雷を置かない
  function genMines(R, C, M, safe){
    const ban = new Set([safe, ...neighbors(safe, R, C)]);
    const pool = []; for(let i=0;i<R*C;i++) if(!ban.has(i)) pool.push(i);
    shuffle(pool);
    const mine = new Array(R*C).fill(false);
    pool.slice(0, M).forEach(i=> mine[i] = true);
    const adj = mine.map((_,i)=> mine[i] ? -1 : neighbors(i,R,C).filter(n=>mine[n]).length);
    return { mine, adj };
  }

  /* =====================================================================
     ① 2048 — タイルがスライドして、合体でぽんっと弾む
     ===================================================================== */
  function game2048(stage, api){
    const N = 4, SLIDE_MS = 120;
    const wrap = $('div','g2048'), sc = $('div','g-score'), board = $('div','g2048-board'),
          hint = $('div','g-hint','スワイプ / 矢印キーで動かそう'), quit = $('button','mg-btn ghost','ここで終了して報酬をもらう');
    quit.type = 'button';
    const bg = $('div','g2048-bg'), layer = $('div','g2048-tiles');
    for(let i=0;i<N*N;i++) bg.append($('div','slot'));
    board.append(bg, layer); wrap.append(sc, board, hint, quit); stage.append(wrap);
    let tiles = [], score = 0, over = false, busy = false, pending = null, won = false, timers = [];
    const colorOf = (v)=> `hsl(${(Math.log2(v)*37 + 18) % 360} 68% ${clamp(60 - Math.log2(v)*1.6, 38, 60)}%)`;
    const at = (r,c)=> tiles.find(t=>t.r === r && t.c === c);
    function paint(t){
      t.inner.textContent = t.v; t.inner.style.background = colorOf(t.v);
      t.inner.style.fontSize = t.v >= 1024 ? '17px' : t.v >= 128 ? '22px' : '27px';
      t.el.style.setProperty('--r', t.r); t.el.style.setProperty('--c', t.c);
    }
    function makeTile(r, c, v, cls){
      const el = $('div','tile'), inner = $('span','tin'); el.append(inner); layer.append(el);
      const t = { r, c, v, el, inner }; tiles.push(t); paint(t);
      if(cls){ inner.classList.add(cls); }
      return t;
    }
    function addTile(){
      const e = []; for(let r=0;r<N;r++) for(let c=0;c<N;c++) if(!at(r,c)) e.push([r,c]);
      if(!e.length) return;
      const [r,c] = e[rnd(e.length)]; makeTile(r, c, Math.random() < .9 ? 2 : 4, 'spawn');
    }
    const pos = (dir,i,j)=> dir===0 ? [i,j] : dir===2 ? [i,N-1-j] : dir===1 ? [j,i] : [N-1-j,i];   // 0左 1上 2右 3下
    function canMove(){
      const g = Array.from({length:N}, ()=>new Array(N).fill(0)); tiles.forEach(t=>{ g[t.r][t.c] = t.v; });
      for(let d=0; d<4; d++) for(let i=0;i<N;i++){
        const line = []; for(let j=0;j<N;j++){ const [r,c] = pos(d,i,j); line.push(g[r][c]); }
        if(slideLine(line)[0].some((v,j)=>v !== line[j])) return true;
      }
      return false;
    }
    function floatPt(text){
      const f = $('div','float-pt pos', text); f.style.left = '50%'; f.style.top = '8%'; board.append(f); setTimeout(()=>f.remove(), 700);
    }
    function move(dir){
      if(over) return;
      if(busy){ pending = dir; return; }                      // アニメ中の入力は1つだけ覚えておく
      let moved = false, gain = 0; const dying = [], grown = [];
      for(let i=0;i<N;i++){
        const lineTiles = [], values = [];
        for(let j=0;j<N;j++){ const [r,c] = pos(dir,i,j); const t = at(r,c); lineTiles.push(t); values.push(t ? t.v : 0); }
        const plan = planSlide(values); gain += plan.gain;
        const destTile = {};
        plan.moves.forEach(m=>{
          const t = lineTiles[m.from], [r,c] = pos(dir,i,m.to);
          if(m.merge){ t.r = r; t.c = c; dying.push(t); grown.push(destTile[m.to]); moved = true; }
          else { destTile[m.to] = t; if(t.r !== r || t.c !== c) moved = true; t.r = r; t.c = c; }
        });
      }
      if(!moved) return;
      busy = true; score += gain; sc.textContent = `スコア ${score}`;
      tiles.forEach(paint);                                    // --r/--c が変わる → CSSのtransitionでスライド
      CB().sound && CB().sound('place');
      timers.push(setTimeout(()=>{
        dying.forEach(t=>{ t.el.remove(); tiles = tiles.filter(x=>x !== t); });
        grown.forEach(t=>{ t.v *= 2; paint(t); t.inner.classList.remove('spawn','merge'); void t.inner.offsetWidth; t.inner.classList.add('merge'); });
        if(gain){ floatPt(`+${gain}`); CB().sound && CB().sound('coin'); CB().vibrate && CB().vibrate(8); }
        if(!won && tiles.some(t=>t.v >= 2048)){ won = true; CB().toast && CB().toast('🎉 2048達成！ まだまだ続けられます'); }
        addTile();
        busy = false;
        if(!canMove()){ over = true; timers.push(setTimeout(end, 700)); return; }
        if(pending != null){ const d = pending; pending = null; move(d); }
      }, SLIDE_MS));
    }
    function end(){
      const max = Math.max(0, ...tiles.map(t=>t.v));
      api.finish({ rating: clamp(Math.round(score/45), 0, 100), score, better:'high', text:`スコア ${score} ／ 最大タイル ${max}`, valid:true });
    }
    let sx = 0, sy = 0, down = false;
    board.addEventListener('pointerdown', e=>{ sx = e.clientX; sy = e.clientY; down = true; });
    board.addEventListener('pointerup', e=>{
      if(!down) return; down = false;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if(Math.max(Math.abs(dx), Math.abs(dy)) < 24) return;
      move(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 2 : 0) : (dy > 0 ? 3 : 1));
    });
    const onKey = (e)=>{ const m = { ArrowLeft:0, ArrowUp:1, ArrowRight:2, ArrowDown:3, a:0, w:1, d:2, s:3 }[e.key]; if(m != null){ e.preventDefault(); move(m); } };
    window.addEventListener('keydown', onKey);
    quit.addEventListener('click', ()=>{ if(!over){ over = true; end(); } });
    sc.textContent = 'スコア 0'; addTile(); addTile();
    if(api.bot) api.bot({ over:()=> over, busy:()=> busy, score:()=> score, move, quit:()=> quit.click(),
      grid:()=>{ const g = Array.from({length:N}, ()=> new Array(N).fill(0)); tiles.forEach(t=>{ g[t.r][t.c] = t.v; }); return g; } });
    return ()=>{ window.removeEventListener('keydown', onKey); timers.forEach(clearTimeout); };
  }

  /* =====================================================================
     ② スノー・スネーク — 1マスずつ飛ばず、なめらかに滑るように動く
        ・論理は「1マス進む」で動かし、描画は毎フレーム「前の位置→今の位置」を補間する
        ・体は曲線でつなぎ、曲がり角も丸くなめらかに
     ===================================================================== */
  const lerp = (a,b,t)=> a + (b-a)*t;
  function gameSnake(stage, api){
    const N = 15, S = 24, DPR = Math.min(2, (window.devicePixelRatio || 1));
    const wrap = $('div','gsnake'), info = $('div','g-score','❄ 0 個'), cv = $('canvas','gs-canvas');
    cv.width = cv.height = N*S*DPR;
    const ctx = cv.getContext('2d'); ctx.scale(DPR, DPR);
    // ★軽量化: 背景(市松模様)とかぼちゃは最初に1回だけ描いておき、毎フレームは貼るだけにする
    //   (絵文字の描画と shadowBlur は、iPadなどでとても重いため)
    const bgCv = document.createElement('canvas'); bgCv.width = bgCv.height = N*S*DPR;
    { const b = bgCv.getContext('2d'); b.scale(DPR, DPR); b.fillStyle = '#120a22'; b.fillRect(0,0,N*S,N*S);
      b.fillStyle = 'rgba(255,255,255,.035)';
      for(let x=0;x<N;x++) for(let y=0;y<N;y++) if((x+y)%2===0) b.fillRect(x*S, y*S, S, S); }
    const PUMP = S + 16, pumpCv = document.createElement('canvas'); pumpCv.width = pumpCv.height = Math.ceil(PUMP*DPR);
    { const p = pumpCv.getContext('2d'); p.scale(DPR, DPR);
      p.shadowColor = 'rgba(255,140,30,.8)'; p.shadowBlur = 12;
      p.font = `${S-3}px serif`; p.textAlign = 'center'; p.textBaseline = 'middle'; p.fillText('❄', PUMP/2, PUMP/2 + 1); }
    const pad = $('div','dpad', `<button type="button" data-d="up" class="up">▲</button><button type="button" data-d="left" class="left">◀</button><button type="button" data-d="right" class="right">▶</button><button type="button" data-d="down" class="down">▼</button>`);
    const msg = $('div','g-hint','スワイプ / 矢印キー / 下のボタンでスタート');
    wrap.append(info, cv, msg, pad); stage.append(wrap);
    let snake = [{x:7,y:7},{x:6,y:7},{x:5,y:7}], prev = snake.map(s=>({...s})), dir = {x:1,y:0}, queue = [];
    let food = null, score = 0, speed = 150, acc = 0, started = false, dead = false, raf = 0, last = 0, particles = [], deadAt = 0;
    function place(){ do{ food = { x:rnd(N), y:rnd(N) }; } while(snake.some(s=>s.x===food.x && s.y===food.y)); }
    function tick(){
      prev = snake.map(s=>({...s}));
      while(queue.length){                                       // 入力は最大2つまで先読み。真後ろ・同方向は捨てる
        const d = queue.shift();
        if((d.x === -dir.x && d.y === -dir.y) || (d.x === dir.x && d.y === dir.y)) continue;
        dir = d; CB().sound && CB().sound('snakeTurn'); break;
      }
      const h = { x:snake[0].x + dir.x, y:snake[0].y + dir.y };
      const tail = snake[snake.length-1];
      const willEat = h.x === food.x && h.y === food.y;
      const hitSelf = snake.some((s,i)=> s.x===h.x && s.y===h.y && (willEat || s !== tail));
      if(h.x<0 || h.y<0 || h.x>=N || h.y>=N || hitSelf) return die();
      snake.unshift(h);
      if(willEat){
        score++; info.textContent = `❄ ${score} 個`;
        for(let i=0;i<10;i++){ const a = Math.random()*6.283, v = .05 + Math.random()*.09; particles.push({ x:food.x+.5, y:food.y+.5, vx:Math.cos(a)*v, vy:Math.sin(a)*v, life:1 }); }
        place(); speed = Math.max(75, 150 - score*3);
        CB().sound && CB().sound('snakeEat'); CB().vibrate && CB().vibrate(10);
      } else snake.pop();
    }
    function die(){
      if(dead) return; dead = true; deadAt = performance.now();
      CB().sound && CB().sound('snakeDie'); CB().vibrate && CB().vibrate([30,30,60]);
      cv.classList.add('shake');
      setTimeout(()=> api.finish({ rating: clamp(score*5, 0, 100), score, better:'high', text:`雪の結晶を ${score} 個 食べた`, valid:true }), 750);
    }
    function bodyPoints(t){
      return snake.map((s,i)=>{ const f = prev[i] || prev[prev.length-1]; return { x:lerp(f.x, s.x, t) + .5, y:lerp(f.y, s.y, t) + .5 }; });
    }
    function draw(ts, t){
      ctx.drawImage(bgCv, 0, 0, N*S, N*S);
      // かぼちゃ(ゆらゆら脈打つ)
      const pulse = 1 + Math.sin(ts/170)*.07;
      ctx.save(); ctx.translate((food.x+.5)*S, (food.y+.5)*S); ctx.scale(pulse, pulse);
      ctx.drawImage(pumpCv, -PUMP/2, -PUMP/2, PUMP, PUMP); ctx.restore();
      // 体(曲線でなめらかに)
      const pts = bodyPoints(t).map(p=>({ x:p.x*S, y:p.y*S }));
      const path = ()=>{
        ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y);
        for(let i=1;i<pts.length-1;i++){ const mx = (pts[i].x + pts[i+1].x)/2, my = (pts[i].y + pts[i+1].y)/2; ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my); }
        if(pts.length > 1){ const l = pts[pts.length-1]; ctx.lineTo(l.x, l.y); }
      };
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      if(pts.length > 1){
        ctx.strokeStyle = dead ? '#5a1a2a' : '#2f5a14'; ctx.lineWidth = S*.84; path(); ctx.stroke();
        ctx.strokeStyle = dead ? '#a03a52' : '#7fc22a'; ctx.lineWidth = S*.66; path(); ctx.stroke();
        ctx.strokeStyle = 'rgba(255,255,255,.18)'; ctx.lineWidth = S*.2; ctx.translate(-S*.08, -S*.1); path(); ctx.stroke(); ctx.translate(S*.08, S*.1);
      }
      // 頭と目(進んでいる向きを見る)
      const h = pts[0]; ctx.fillStyle = dead ? '#c04a64' : '#a6e83c'; ctx.beginPath(); ctx.arc(h.x, h.y, S*.46, 0, 6.283); ctx.fill();
      const px = -dir.y, py = dir.x;
      [-1,1].forEach(sd=>{
        const ex = h.x + dir.x*S*.16 + px*sd*S*.2, ey = h.y + dir.y*S*.16 + py*sd*S*.2;
        ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(ex, ey, S*.12, 0, 6.283); ctx.fill();
        ctx.fillStyle = '#120a22'; ctx.beginPath(); ctx.arc(ex + dir.x*S*.04, ey + dir.y*S*.04, S*.06, 0, 6.283); ctx.fill();
      });
      // かぼちゃをとったときの火花
      particles = particles.filter(p=>p.life > 0);
      particles.forEach(p=>{ p.x += p.vx; p.y += p.vy; p.life -= .045; ctx.globalAlpha = Math.max(0, p.life); ctx.fillStyle = '#ffb347'; ctx.beginPath(); ctx.arc(p.x*S, p.y*S, 2.6, 0, 6.283); ctx.fill(); });
      ctx.globalAlpha = 1;
    }
    function frame(ts){
      raf = requestAnimationFrame(frame);
      const dt = Math.min(50, ts - (last || ts)); last = ts;
      if(started && !dead){ acc += dt; while(acc >= speed && !dead){ acc -= speed; tick(); } }
      draw(ts, dead ? 1 : (started ? clamp(acc/speed, 0, 1) : 0));
    }
    function turn(dx, dy){
      if(dead) return;
      if(!started){ started = true; msg.style.visibility = 'hidden'; CB().sound && CB().sound('snakeStart'); if(dx === -dir.x && dy === -dir.y) return; }
      if(queue.length < 2) queue.push({ x:dx, y:dy });
    }
    const keyMap = { ArrowUp:[0,-1], ArrowDown:[0,1], ArrowLeft:[-1,0], ArrowRight:[1,0], w:[0,-1], s:[0,1], a:[-1,0], d:[1,0] };
    const onKey = (e)=>{ const m = keyMap[e.key]; if(m){ e.preventDefault(); turn(m[0], m[1]); } };
    window.addEventListener('keydown', onKey);
    pad.addEventListener('pointerdown', e=>{ const b = e.target.closest('button'); if(!b) return; e.preventDefault(); const m = { up:[0,-1], down:[0,1], left:[-1,0], right:[1,0] }[b.dataset.d]; turn(m[0], m[1]); });
    let sx = 0, sy = 0;
    cv.addEventListener('pointerdown', e=>{ sx = e.clientX; sy = e.clientY; });
    cv.addEventListener('pointerup', e=>{
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if(Math.max(Math.abs(dx), Math.abs(dy)) < 18) return;
      if(Math.abs(dx) > Math.abs(dy)) turn(dx > 0 ? 1 : -1, 0); else turn(0, dy > 0 ? 1 : -1);
    });
    place(); raf = requestAnimationFrame(frame);
    if(api.bot) api.bot({ N, snake:()=> snake, food:()=> food, dir:()=> dir, dead:()=> dead, turn });
    return ()=>{ cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
  }

  /* =====================================================================
     ③ ゆきの神経衰弱 — 同じ絵を少ない手数でそろえる
     ===================================================================== */
  function gameMemory(stage, api){
    const EM = ['❄','⛄','🐧','🧊','🍪','🧣','🦌','⛷'];
    const deck = shuffle([...EM, ...EM]);
    const wrap = $('div','gmem'), info = $('div','g-score','0 手 ／ 0 秒'), grid = $('div','gmem-grid');
    wrap.append(info, grid); stage.append(wrap);
    let first = null, lock = false, moves = 0, matched = 0, t0 = 0, clock = null; const timeouts = [];
    deck.forEach((emoji, i)=>{
      const card = $('button','mcard', `<span class="mc-inner"><span class="mc-face mc-back">🌙</span><span class="mc-face mc-front">${emoji}</span></span>`);
      card.type = 'button'; card.dataset.e = emoji;
      card.addEventListener('click', ()=> flip(card));
      grid.append(card);
    });
    function updateInfo(){ info.textContent = `${moves} 手 ／ ${t0 ? Math.floor((performance.now() - t0)/1000) : 0} 秒`; }
    function flip(card){
      if(lock || card.classList.contains('open') || card.classList.contains('done')) return;
      if(!t0){ t0 = performance.now(); clock = setInterval(updateInfo, 500); }
      card.classList.add('open'); CB().sound && CB().sound('place');
      if(!first){ first = card; return; }
      moves++; updateInfo();
      if(first.dataset.e === card.dataset.e){
        first.classList.add('done'); card.classList.add('done'); first = null; matched++;
        CB().sound && CB().sound('coin');
        if(matched === EM.length){
          clearInterval(clock);
          const sec = Math.floor((performance.now() - t0)/1000);
          timeouts.push(setTimeout(()=> api.finish({ rating: clamp(100 - (moves-EM.length)*6, 20, 100), score: moves, better:'low', text:`${moves} 手 ／ ${sec} 秒 でクリア`, valid:true }), 700));
        }
      } else {
        lock = true; const a = first, b = card; first = null;
        timeouts.push(setTimeout(()=>{ a.classList.remove('open'); b.classList.remove('open'); lock = false; }, 750));
      }
    }
    return ()=>{ clearInterval(clock); timeouts.forEach(clearTimeout); };
  }

  /* =====================================================================
     ④ ゆきだるまたたき — 30秒でどれだけ叩けるか
     ===================================================================== */
  function gameWhack(stage, api){
    const TOTAL = 30000;
    const wrap = $('div','gwhack'), info = $('div','g-score','⛄ 0 点 ／ 残り 30 秒'), grid = $('div','gwhack-grid');
    const hint = $('div','g-hint','⛄=+10 ／ ❄=+30 ／ 🔥はさわっちゃダメ(-15)');
    wrap.append(info, grid, hint); stage.append(wrap);
    const holes = []; const timeouts = new Set();
    for(let i=0;i<9;i++){
      const h = $('button','hole','<span class="mole"></span>'); h.type = 'button';
      h.addEventListener('pointerdown', e=>{ e.preventDefault(); hit(i); });
      grid.append(h); holes.push({ el:h, mole:h.firstChild, type:null, timer:null });
    }
    let score = 0, t0 = performance.now(), nextSpawn = t0 + 500, ended = false, combo = 0;
    const TYPES = { ghost:{ e:'⛄', pts:10 }, gold:{ e:'❄', pts:30 }, bad:{ e:'🔥', pts:-15 } };
    function show(i, type, life){
      const h = holes[i]; h.type = type; h.mole.textContent = TYPES[type].e; h.el.classList.add('up'); h.el.dataset.t = type;
      h.timer = setTimeout(()=> hide(i, true), life); timeouts.add(h.timer);
    }
    function hide(i, expired){
      const h = holes[i]; clearTimeout(h.timer);
      if(expired && h.type && h.type !== 'bad') combo = 0;
      h.type = null; h.el.classList.remove('up'); delete h.el.dataset.t;
    }
    function spawn(el){
      const free = holes.map((h,i)=>h.type ? -1 : i).filter(i=>i>=0);
      if(!free.length) return;
      const i = free[rnd(free.length)], r = Math.random();
      const type = r < .62 ? 'ghost' : r < .78 ? 'gold' : 'bad';
      const life = clamp(1000 - el*0.014, 520, 1000) * (type === 'gold' ? .75 : 1);
      show(i, type, life);
    }
    function pop(i, text, cls){
      const f = $('div','float-pt ' + cls, text); holes[i].el.append(f); setTimeout(()=>f.remove(), 700);
    }
    function hit(i){
      if(ended) return;
      const h = holes[i];
      if(!h.type){ combo = 0; return; }
      const t = TYPES[h.type];
      if(h.type === 'bad'){ score = Math.max(0, score + t.pts); combo = 0; pop(i, `${t.pts}`, 'neg'); CB().sound && CB().sound('gameover'); CB().vibrate && CB().vibrate(40); }
      else { combo++; const bonus = combo >= 5 ? 5 : 0; score += t.pts + bonus; pop(i, `+${t.pts + bonus}`, 'pos'); CB().sound && CB().sound('coin'); CB().vibrate && CB().vibrate(8); }
      hide(i, false);
    }
    let lastLabel = '';
    const loop = setInterval(()=>{
      const now = performance.now(), el = now - t0;
      const label = `⛄ ${score} 点 ／ 残り ${Math.max(0, Math.ceil((TOTAL - el)/1000))} 秒${combo >= 5 ? ' 🔥COMBO' : ''}`;
      if(label !== lastLabel){ lastLabel = label; info.textContent = label; }
      if(el >= TOTAL){ finish(); return; }
      if(now >= nextSpawn){ spawn(el); nextSpawn = now + clamp(760 - el*0.012, 380, 760); }
    }, 60);
    function finish(){
      if(ended) return; ended = true; clearInterval(loop); holes.forEach((_,i)=>hide(i,false));
      api.finish({ rating: clamp(Math.round(score/3.5), 0, 100), score, better:'high', text:`${score} 点`, valid:true });
    }
    return ()=>{ ended = true; clearInterval(loop); timeouts.forEach(clearTimeout); };
  }

  /* =====================================================================
     ⑤ マイン・ハンター — 9×9 / 地雷10個
     ===================================================================== */
  function gameMines(stage, api){
    const R = 9, C = 9, M = 10;
    const wrap = $('div','gmine'), bar = $('div','gmine-bar'), grid = $('div','gmine-grid'), hint = $('div','g-hint','タップ=開ける ／ 長押し(PCは右クリック)=旗');
    const left = $('span','','💣 10'), time = $('span','','⏱ 0'), flagBtn = $('button','mg-btn small','🚩 旗モード: OFF'); flagBtn.type = 'button';
    bar.append(left, time, flagBtn); wrap.append(bar, grid, hint); stage.append(wrap);
    let mine = null, adj = null, open = new Array(R*C).fill(false), flag = new Array(R*C).fill(false), started = false, ended = false, flagMode = false, t0 = 0, clock = null, opened = 0;
    const btns = [];
    for(let i=0;i<R*C;i++){
      const b = $('button','mc'); b.type = 'button'; btns.push(b); grid.append(b);
      let lp = null, fired = false;
      b.addEventListener('pointerdown', ()=>{ fired = false; lp = setTimeout(()=>{ fired = true; toggleFlag(i); CB().vibrate && CB().vibrate(20); }, 420); });
      const up = ()=>{ clearTimeout(lp); };
      b.addEventListener('pointerup', ()=>{ up(); if(!fired) tap(i); });
      b.addEventListener('pointerleave', up); b.addEventListener('pointercancel', up);
      b.addEventListener('contextmenu', e=>{ e.preventDefault(); toggleFlag(i); });
    }
    flagBtn.addEventListener('click', ()=>{ flagMode = !flagMode; flagBtn.textContent = `🚩 旗モード: ${flagMode ? 'ON' : 'OFF'}`; flagBtn.classList.toggle('on', flagMode); });
    function paint(i){
      const b = btns[i];
      if(open[i]){ b.className = 'mc open' + (mine && mine[i] ? ' boom' : ''); b.textContent = mine && mine[i] ? '💣' : (adj[i] || ''); if(adj && adj[i] > 0) b.dataset.n = adj[i]; }
      else { b.className = 'mc'; b.textContent = flag[i] ? '🚩' : ''; }
    }
    function toggleFlag(i){
      if(ended || open[i]) return;
      flag[i] = !flag[i]; paint(i);
      left.textContent = `💣 ${M - flag.filter(Boolean).length}`;
    }
    function tap(i){ if(ended) return; if(flagMode) toggleFlag(i); else reveal(i); }
    function reveal(i){
      if(open[i] || flag[i]) return;
      if(!started){
        started = true; ({ mine, adj } = genMines(R, C, M, i)); t0 = performance.now();
        clock = setInterval(()=>{ time.textContent = `⏱ ${Math.floor((performance.now() - t0)/1000)}`; }, 500);
      }
      if(mine[i]){ open[i] = true; return lose(i); }
      const q = [i];
      while(q.length){
        const k = q.pop();
        if(open[k] || flag[k]) continue;
        open[k] = true; opened++; paint(k);
        if(adj[k] === 0) neighbors(k, R, C).forEach(n=>{ if(!open[n]) q.push(n); });
      }
      CB().sound && CB().sound('place');
      if(opened === R*C - M) win();
    }
    function lose(hitIdx){
      ended = true; clearInterval(clock);
      mine.forEach((m,i)=>{ if(m){ open[i] = true; paint(i); } });
      CB().sound && CB().sound('gameover'); CB().vibrate && CB().vibrate([40,40,80]);
      setTimeout(()=> api.finish({ rating: Math.min(40, Math.round(opened/(R*C-M)*40)), score: 0, better:'low', valid:false, text:`地雷を踏んだ… ${opened} / ${R*C-M} マス開けた` }), 1000);
    }
    function win(){
      ended = true; clearInterval(clock);
      const ms = Math.round(performance.now() - t0), sec = Math.floor(ms/1000);        // 記録はミリ秒(0秒台も、そのまま記録する)
      CB().sound && CB().sound('coin');
      setTimeout(()=> api.finish({ rating: clamp(100 - Math.floor(sec/4), 50, 100), score: ms, better:'low', valid:true, text:`クリア！ ${(ms/1000).toFixed(2)} 秒` }), 600);
    }
    return ()=>{ clearInterval(clock); };
  }

  /* =====================================================================
     ⑥ スノー・フライト — タップで羽ばたいて氷柱をよける
     ===================================================================== */
  function gameFlight(stage, api){
    const W = 320, H = 480, GX = 80, PW = 54, GAP = 142, GROUND = 438;
    const wrap = $('div','gflight'), info = $('div','g-score','🏔 0 本'), cv = $('canvas','gf-canvas');
    cv.width = W; cv.height = H; const ctx = cv.getContext('2d');
    // ★軽量化: グラデーションと月は1回だけ描いておく / おばけ(絵文字)も画像にしておく
    const bgCv = document.createElement('canvas'); bgCv.width = W; bgCv.height = H;
    { const b = bgCv.getContext('2d'); const g = b.createLinearGradient(0,0,0,H); g.addColorStop(0,'#150b2e'); g.addColorStop(.7,'#3a1650'); g.addColorStop(1,'#5a2060');
      b.fillStyle = g; b.fillRect(0,0,W,H);
      b.fillStyle = '#ffe9a8'; b.beginPath(); b.arc(250,70,26,0,7); b.fill();
      b.fillStyle = 'rgba(255,233,168,.12)'; b.beginPath(); b.arc(250,70,46,0,7); b.fill(); }
    const ghostCv = document.createElement('canvas'); ghostCv.width = ghostCv.height = 56;
    { const gc = ghostCv.getContext('2d'); gc.font = '32px serif'; gc.textAlign = 'center'; gc.textBaseline = 'middle'; gc.fillText('🦉', 28, 28); }
    const msg = $('div','g-hint','タップ / スペースで羽ばたく');
    wrap.append(info, cv, msg); stage.append(wrap);
    let y = 220, vy = 0, pipes = [], score = 0, started = false, dead = false, raf = 0, last = 0, spawnX = W + 40, bgx = 0;
    const GRAV = 1450, FLAP = -420, SPEED = 125;
    function addPipe(x){ pipes.push({ x, top: 70 + rnd(GROUND - GAP - 140), passed:false }); }
    addPipe(W + 60); addPipe(W + 60 + 190); addPipe(W + 60 + 380);
    function flap(){ if(dead) return; if(!started){ started = true; msg.style.visibility = 'hidden'; } vy = FLAP; CB().sound && CB().sound('place'); }
    function frame(t){
      raf = requestAnimationFrame(frame);
      const dt = Math.min(.033, (t - (last || t))/1000); last = t;
      if(started && !dead){
        vy += GRAV*dt; y += vy*dt; bgx = (bgx + SPEED*dt*.3) % W;
        pipes.forEach(p=>{ p.x -= SPEED*dt; });
        if(pipes[0].x + PW < -4){ pipes.shift(); addPipe(pipes[pipes.length-1].x + 190); }
        pipes.forEach(p=>{ if(!p.passed && p.x + PW < GX){ p.passed = true; score++; info.textContent = `🏔 ${score} 本`; CB().sound && CB().sound('coin'); } });
        const hitPipe = pipes.some(p=> GX+13 > p.x && GX-13 < p.x+PW && (y-13 < p.top || y+13 > p.top+GAP));
        if(hitPipe || y+14 > GROUND || y-14 < 0){ die(); }
      } else if(!started){ y = 220 + Math.sin(t/260)*8; }
      draw();
    }
    function draw(){
      ctx.drawImage(bgCv, 0, 0);
      ctx.fillStyle = 'rgba(255,255,255,.7)';
      [[30,40],[90,110],[160,50],[210,150],[290,170],[60,200],[130,260]].forEach(([sx,sy],i)=>ctx.fillRect((sx - bgx*(i%2?.5:1) + W) % W, sy, 2, 2));
      pipes.forEach(p=>{
        ctx.fillStyle = '#6b6f86';
        ctx.fillRect(p.x, 0, PW, p.top); ctx.fillRect(p.x, p.top+GAP, PW, GROUND - p.top - GAP);
        ctx.fillStyle = '#8b90a8'; ctx.fillRect(p.x-4, p.top-16, PW+8, 16); ctx.fillRect(p.x-4, p.top+GAP, PW+8, 16);
        ctx.fillStyle = 'rgba(0,0,0,.25)'; ctx.fillRect(p.x+PW-8, 0, 8, p.top); ctx.fillRect(p.x+PW-8, p.top+GAP, 8, GROUND - p.top - GAP);
      });
      ctx.fillStyle = '#1b0f2c'; ctx.fillRect(0, GROUND, W, H-GROUND);
      ctx.fillStyle = '#ff8a1f'; ctx.fillRect(0, GROUND, W, 3);
      ctx.save(); ctx.translate(GX, y); ctx.rotate(clamp(vy/900, -.5, .7));
      ctx.drawImage(ghostCv, -28, -28); ctx.restore();
    }
    function die(){
      if(dead) return; dead = true; CB().sound && CB().sound('gameover'); CB().vibrate && CB().vibrate(60);
      cv.classList.add('shake');
      setTimeout(()=> api.finish({ rating: clamp(score*5, 0, 100), score, better:'high', valid:true, text:`氷柱を ${score} 本 通過` }), 700);
    }
    const onKey = (e)=>{ if(e.code === 'Space' || e.key === 'ArrowUp'){ e.preventDefault(); flap(); } };
    window.addEventListener('keydown', onKey);
    wrap.addEventListener('pointerdown', e=>{ e.preventDefault(); flap(); });
    raf = requestAnimationFrame(frame);
    if(api.bot) api.bot({ k:{ PW, GX, GAP, GROUND, GRAV }, dead:()=> dead, flap, state:()=> ({ y, vy, started, pipes, score }) });
    return ()=>{ cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
  }

  /* =====================================================================
     ミニゲームの共通画面(メニュー / プレイ / 結果)
     ===================================================================== */
  const GAMES = [
    { id:'g2048',  emoji:'🔢', name:'2048',               desc:'スワイプで数字を合体させよう',     unit:'点', better:'high', genre:'puzzle', start:game2048 },
    { id:'snake',  emoji:'🐍', name:'スノー・スネーク', desc:'雪の結晶を食べて長くなろう',       unit:'個', better:'high', genre:'action', start:gameSnake },
    { id:'memory', emoji:'🃏', name:'ゆきの神経衰弱',         desc:'同じ絵を少ない手数でそろえよう',   unit:'手', better:'low',  genre:'brain', start:gameMemory },
    { id:'whack',  emoji:'⛄', name:'ゆきだるまたたき',     desc:'30秒でゆきだるまをたたきまくれ！',     unit:'点', better:'high', genre:'reflex', start:gameWhack },
    { id:'mines',  emoji:'💣', name:'マイン・ハンター',     desc:'9×9の地雷さがし。最速クリアを狙え', unit:'ms', better:'low',  genre:'puzzle', start:gameMines, fmt:(n)=> (n/1000).toFixed(2) + '秒' },
    { id:'flight', emoji:'🦉', name:'スノー・フライト',     desc:'タップで飛んで氷柱をよけよう',     unit:'本', better:'high', genre:'action', start:gameFlight }
  ];
  let root = null, body = null, resultEl = null, titleEl = null, bestEl = null, cleanup = null, current = null, rankView = false, summary = null;

  function ensureRoot(){
    if(root) return;
    root = $('div'); root.id = 'miniScreen';
    root.innerHTML = `<div class="mg-bar"><button class="mg-back" type="button">‹ 戻る</button><div class="mg-title">🕹 ミニゲーム</div><div class="mg-bestline"></div></div><div class="mg-body"></div><div class="mg-result"></div>`;
    document.body.appendChild(root);
    body = root.querySelector('.mg-body'); resultEl = root.querySelector('.mg-result');
    titleEl = root.querySelector('.mg-title'); bestEl = root.querySelector('.mg-bestline');
    root.querySelector('.mg-back').addEventListener('click', ()=>{ if(current || rankView) openMenu(); else close(); if(window.CBBot) window.CBBot.userLeft(); });
  }
  let session = 0;      // ゲームを切り替えたあとに、前のゲームの終了処理が遅れて届かないようにする
  function stopGame(){ session++; if(cleanup){ try{ cleanup(); }catch(e){} cleanup = null; } }
  function close(){ stopGame(); current = null; document.body.classList.remove('mg-open'); if(root){ root.classList.remove('show'); } }

  /* ====================================================================
     v4.3 メニュー刷新: 検索 / カテゴリ / お気に入り / 最近 / おすすめ / ランダム / ★評価 / あそびかた
     保存先は v43.js の store(この端末 + アカウントのクラウド)。ランキングは「ゲームを選ぶ」だけのシンプルな画面
     ==================================================================== */
  const GENRES = [
    ['all', '🕹 ぜんぶ'], ['fav', '💖 お気に入り'], ['recent', '🕘 最近'], ['action', '🏃 アクション'], ['puzzle', '🧩 パズル'], ['reflex', '⚡ はんしゃ'], ['brain', '🧠 あたま']
  ];
  const GENRE_NAME = { action:'アクション', puzzle:'パズル', reflex:'はんしゃ', brain:'あたま' };
  let menuFilter = 'all', menuQuery = '';
  const esc = (v)=> String(v == null ? '' : v).replace(/[&<>"']/g, c=>({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
  const V = ()=> window.CBV43Core;
  const STORE0 = { favs:[], ratings:{}, recent:[], plays:{}, howto:{} };
  const sto = ()=> (V() ? V().store : STORE0);
  const isFav = (id)=> sto().favs.includes(id);
  function toggleFav(id){
    const s = sto(), i = s.favs.indexOf(id);
    if(i >= 0) s.favs.splice(i, 1); else s.favs.push(id);
    if(V()) V().touch();
    return i < 0;
  }
  function setRating(id, n){ sto().ratings[id] = n; if(V()) V().touch(); }
  function noteRecent(id){
    const s = sto();
    s.recent = [{ g:id, t:Date.now() }, ...(s.recent || []).filter(r=> r.g !== id)].slice(0, 30);
    s.plays = s.plays || {}; s.plays[id] = (s.plays[id] || 0) + 1;
    if(V()) V().touch();
  }
  const fmtVal = (g, n)=> g.fmt ? g.fmt(n) : `${n}${g.unit}`;
  function bestText(g){
    const r = rec[g.id];
    return r && r.best != null ? `ベスト ${fmtVal(g, r.best)}` : 'まだ記録なし';
  }
  // 遊び方(はじめて遊ぶ前に出る。メニューの「あそびかた」からも見られる)
  const HOWTO = {
    g2048:   ['同じ数字のタイルをぶつけて合体させ、大きな数字を作ります。', 'スワイプ(PCは矢印キー / WASD)で、全部のタイルがその向きに動きます。', '大きい数字を角に集めると崩れにくいよ。動かせなくなったら終了です。'],
    snake:   ['雪の結晶を食べるたびに長くなります。壁や自分の体にぶつかると終了。', 'スワイプ / 矢印キーで向きを変えます。', '壁ぎわをぐるっと回るようにすると安全です。'],
    memory:  ['同じ絵のカードを2枚そろえます。少ない手数ほど高評価。', 'カードをタップしてめくります。', 'はずれたカードの場所も覚えておくと、手数が減ります。'],
    whack:   ['出てくるキャラをたたいて点数をかせぎます(30秒)。', 'タップでたたく。⛄=+10 ／ ❄=+30 ／ 🔥はさわるとマイナス。', 'つづけてたたくとコンボ。🔥だけはよけよう。'],
    mines:   ['9×9のマスから、地雷をさけて全部の安全なマスを開けます。数字は「まわり8マスの地雷の数」。', 'タップ=開ける ／ 長押し(PCは右クリック)=旗。', '数字から地雷の場所を推理しよう。最速クリアほど高評価です。'],
    flight:  ['タップで羽ばたいて、氷柱のすき間をぬけて進みます。', 'タップ / スペースで羽ばたきます。', '連打しすぎず、一定のリズムで。ぶつかると終了です。'],
    dino:    ['走りながら障害物をよけて、遠くまで行きます。', 'タップ / スペース / ↑ でジャンプ、↓(またはボタン長押し)でしゃがむ。', '低い障害はジャンプ、高い位置のはしゃがんでよけよう。'],
    breakout:['ボールを打ち返して、上のブロックを全部こわすとステージクリア。ライフは3つ。ステージは、どこまでも続きます。', 'ドラッグ / ←→ でバーを動かす。タップ(スペース)でボール発射。ブロックから落ちるアイテムを、バーで受けとろう。', '🔀マルチボール ↔ワイド 🔥ファイア(つらぬく) 🐌スロー ⚡レーザー ❤ライフ+1 🛡シールド。バーに当てずに続けてこわすと、コンボで点が ×5 まで増えます。💣は、まわりのブロックもまきこんでこわします。'],
    catch:   ['落ちてくる雪のかけらをカゴで受けます。', 'ドラッグ / ←→ でカゴを動かす。❄を集めて🔥はよけよう。', '🔥に3回当たると終了。欲ばりすぎないこと。'],
    stack:   ['動くブロックをタップで置いて、ぴったり積み上げます。', 'タップでブロックを置く。', 'ずれた部分は切り落とされます。ぴったり置くほど幅が保たれます。'],
    maze:    ['迷路を最速で抜けて出口(🚪)をめざします。', 'スワイプ / 矢印 / ボタンで進む(曲がり角まで一気に進みます)。', '行き止まりに入らないよう、先を読んで進もう。'],
    slide:   ['1〜8のタイルを、順番に並べるパズルです。少ない手数ほど高評価。', 'となりの空きマスにタップで動かします。', '上の段から順にそろえると、解きやすいです。'],
    lights:  ['ろうそくを全部消せばクリア。', 'タップすると、そのろうそくと上下左右が反転します。', '1個ずつ上の段から消していくと整理しやすいです。'],
    reflex:  ['画面が変わった「いま！」で、すぐにタップ。5回の平均(ミリ秒)で競います。', '「いま！」の表示が出るまで待って、出たらタップ。', '早押しは失敗になります。落ち着いて待とう。'],
    numtouch:['1〜16を順番に、できるだけ早くタップします。', '次の数字を探してタップ。', 'まちがえると +0.5秒。目で次の数字を先に探しておこう。'],
    stroop:  ['文字の「色」を答えます(読んだ文字ではなく、色!)。30秒間。', '下のボタンから、文字の色と同じものをタップ。', '文字を読まず、色だけを見るのがコツです。'],
    simon:   ['光る順番を覚えて、同じ順にタップします。', '光ったあとに、同じ順番でパッドをタップ。', 'ラウンドが進むほど長くなります。声に出して覚えるのもおすすめ。'],
    math:    ['30秒で、できるだけたくさんの計算を解きます。', '答えを選んでタップ。', 'まちがえても続けられます。スピードと正確さのバランスで。'],
    tapspeed:['10秒間で、どれだけタップできるか。', 'タップではじめて、あとはひたすら連打!', '指を2本使うと回数が伸びます。'],
    timing:  ['動くマークを、真ん中でピタッと止めます。', 'タイミングよくタップ。', '真ん中に近いほど高得点。動きのリズムをつかもう。'],
    holdexact:['押している間だけ時間が進みます。最初の1秒だけ数字が見えて、そのあと隠れます。', '押して、ちょうど5.00秒で離す。3回のズレの平均で競います。', '心の中で数えるより、リズムで覚えるとズレにくいです。'],
    oddone:  ['ほんの少しちがう1つを、30秒で見つけます。', '見つけたらタップ。', '全体をぼんやり見ると、ちがいが浮き上がります。'],
    sortg:   ['出てきたものを「あったかい」か「つめたい」に仕分けます(30秒)。', 'あったかいものは右、つめたいものは左のボタン。', 'まちがえると −2秒。落ち着いて、でもすばやく。'],
    highlow: ['次の数字(1〜13)は、いまより大きい? 小さい?', '「大きい」「小さい」のボタンで予想。同じ数字ならひきわけ。', '連勝を伸ばそう。自信のないときは、確率の高いほうを。'],
    rps:     ['ゆきだるまとじゃんけん。何連勝できるかな?', 'グー・チョキ・パーをタップ。あいこは続行。', '負けると終了。パターンを読まれないよう、バラバラに出そう。'],
    pumpcount:['一瞬だけ出る雪の結晶の数を当てます。', '出た数を答えてタップ。', '数えるより、まとまりで見ると当たりやすいです。'],
    batdodge:['3本のレーンで、降ってくるつららをよけます。', '画面の左タップで左へ、右タップで右へ(キーボードの ← → もOK)。', 'つららに3回ぶつかると終了。先に空いているレーンを見よう。'],
    glowmem: ['光った場所を覚えて、全部タップします。', '光り終わったら、覚えた場所をタップ。', 'ラウンドが進むほど増えます。まちがえたら終わり。'],
    rhythm:  ['降ってくる雪の結晶を、ラインにきたらタップします。', 'タップ(キーボードはキー)でレーンを叩く。', '連続でつなぐとコンボ。ミスするとコンボが途切れます。'],
    puffpump:['風船をふくらませて、破裂する前に「ためる」でキープ。5回戦の合計点で競います。', 'ふくらませるほど1回の点が増えます。いつ割れるかは分からない!', '破裂したら、その回は0点。欲ばりすぎず、引き際が大事。'],
    wordscr: ['ばらばらの文字を、正しい順番にタップして「ふゆのことば」にします。45秒。', '文字を順にタップ。わからなければスキップできます。', '2〜3文字目から推理すると、早くつくれます。']
  };
  const listed = ()=> GAMES.filter(g=> !g.limited);          // メニューに出すゲーム(限定モードのゲームは、プレミアム画面から遊ぶ)
  function recommend(n){
    const s = sto(), plays = s.plays || {};
    const total = Object.values(plays).reduce((a, b)=> a + b, 0);
    const aff = {};
    listed().forEach(g=>{ aff[g.genre] = (aff[g.genre] || 0) + (plays[g.id] || 0); });
    const recentIds = (s.recent || []).slice(0, 2).map(r=> r.g);
    const day = new Date().getDate();
    return listed().filter(g=> !recentIds.includes(g.id)).map(g=>{
      const p = plays[g.id] || 0, ra = (s.ratings || {})[g.id] || 0;
      const share = total ? (aff[g.genre] || 0) / total : 0.25;
      const sc = share * 3 + (p === 0 ? 2.5 : 0) + (ra ? (ra - 3) * 0.6 : 0) + (isFav(g.id) ? 0.6 : 0) - Math.min(p, 20) * 0.04 + ((g.id.charCodeAt(0) + g.id.length + day) % 7) * 0.05;
      const why = p === 0 ? '✨ まだ遊んでいない' : (ra >= 4 ? '👍 高く評価したゲーム' : (share >= 0.35 ? '🎯 よく遊ぶジャンル' : '🎲 気分転換に'));
      return { g, sc, why };
    }).sort((a, b)=> b.sc - a.sc).slice(0, n);
  }
  function filteredGames(){
    const q = menuQuery.trim().toLowerCase();
    let list = listed();
    if(menuFilter === 'fav') list = list.filter(g=> isFav(g.id));
    else if(menuFilter === 'recent'){
      const order = (sto().recent || []).map(r=> r.g);
      list = order.map(id=> GAMES.find(g=> g.id === id)).filter(Boolean);
    } else if(menuFilter !== 'all') list = list.filter(g=> g.genre === menuFilter);
    if(q) list = list.filter(g=> `${g.name} ${g.desc} ${g.emoji} ${GENRE_NAME[g.genre] || ''} ${g.id}`.toLowerCase().includes(q));
    return list;
  }
  const MED = ['', '🥉', '🥈', '🥇', '💠', '💎', '👑'];
  const medalOf = (id)=>{ const m = (window.CBMastery || {})[id]; return m && m.rank ? `<span class="mg-medal" title="マスタリー ${m.mp}${m.next ? ' / ' + m.next : ' MAX'}">${MED[m.rank]}</span>` : ''; };
  const starsOf = (id)=>{ const r = (sto().ratings || {})[id] || 0; return r ? `<span class="mg-rate">${'★'.repeat(r)}</span>` : ''; };

  function openMenu(opts){
    ensureRoot(); stopGame(); current = null; rankView = false;
    if(opts && typeof opts === 'object' && opts.filter){ menuFilter = opts.filter; }
    root.classList.add('show'); document.body.classList.add('mg-open'); resultEl.className = 'mg-result'; resultEl.innerHTML = '';
    titleEl.textContent = '🕹 ミニゲーム'; bestEl.textContent = '';
    body.className = 'mg-body menu';
    const stamped = listed().filter(g=> rec[g.id] && rec[g.id].plays > 0).length;
    body.innerHTML = `<div class="mg-top"><label class="mg-search"><span>🔍</span><input id="mgQ" type="search" inputmode="search" autocomplete="off" placeholder="ゲームを探す(名前・ことば)" value="${esc(menuQuery)}"></label>
        <button class="mg-rand" id="mgRand" type="button" aria-label="ランダムに遊ぶ">🎲<small>ランダム</small></button></div>
      <div class="mg-genres mg-chips">${GENRES.map(([k,l])=>`<button type="button" class="mg-gchip ${k===menuFilter?'active':''}" data-genre="${k}">${l}</button>`).join('')}</div>
      <div class="mg-reco" id="mgReco"></div>
      <div class="mg-count" id="mgCount"></div>
      <div class="mg-grid"></div>
      <div class="mg-foot"><button class="mg-footbtn" id="mgRankBtn" type="button">🏆 ランキング</button><button class="mg-footbtn" id="mgStatBtn" type="button">📊 プレイ統計</button></div>
      <div class="mg-lead">遊んだ種類 <b>${stamped} / ${listed().length}</b> ・ 遊ぶと 🪙コイン と ❄XP がもらえます。♡でお気に入り登録できます。</div>`;
    const grid = body.querySelector('.mg-grid'), reco = body.querySelector('#mgReco'), cnt = body.querySelector('#mgCount');
    const bestEls = {};
    const bestLine = (g)=>{ const sm = summary && summary[g.id]; return sm && sm.rank ? `${bestText(g)}(全体 ${sm.rank}位)` : bestText(g); };
    const cardHtml = (g, extra)=>{
      const played = rec[g.id] && rec[g.id].plays > 0;
      return `${g.isNew ? '<span class="mg-new">NEW</span>' : ''}<span class="mg-genre">${GENRE_NAME[g.genre] || ''}</span><span class="mg-emo">${g.emoji}</span><span class="mg-name">${g.name}</span><span class="mg-desc">${extra || g.desc}</span>
        <span class="mg-meta"><span class="mg-best">${bestLine(g)}</span>${medalOf(g.id)}${starsOf(g.id)}</span>${played ? '<span class="mg-stamp" title="遊んだ！">✔</span>' : ''}
        <span class="mg-fav ${isFav(g.id) ? 'on' : ''}" role="button" tabindex="0" aria-label="お気に入り" data-fav="${g.id}">${isFav(g.id) ? '♥' : '♡'}</span>`;
    };
    const bindCard = (card, g)=>{
      card.type = 'button';
      card.addEventListener('click', (e)=>{
        const fv = e.target.closest && e.target.closest('[data-fav]');
        if(fv){ e.stopPropagation(); const on = toggleFav(g.id); fv.classList.toggle('on', on); fv.textContent = on ? '♥' : '♡'; if(menuFilter === 'fav' && !on) setTimeout(draw, 150); return; }
        startGame(g.id);
      });
      bestEls[g.id] = card.querySelector('.mg-best');
    };
    const draw = ()=>{
      grid.innerHTML = ''; Object.keys(bestEls).forEach(k=> delete bestEls[k]);
      const list = filteredGames();
      cnt.textContent = list.length ? `${list.length} 本` : '';
      list.forEach((g, i)=>{
        const card = $('button', 'mg-card g-' + (g.genre || 'action'), cardHtml(g));
        card.style.animationDelay = Math.min(i, 12) * 0.035 + 's'; bindCard(card, g); grid.append(card);
      });
      if(!list.length){
        const msg = menuQuery.trim() ? `「${esc(menuQuery.trim())}」に合うゲームが見つかりません。` : (menuFilter === 'fav' ? 'まだお気に入りがありません。カードの♡をタップして登録しよう！' : menuFilter === 'recent' ? 'まだ遊んだゲームがありません。' : 'ゲームがありません。');
        grid.innerHTML = `<div class="empty-hint mg-empty">${msg}</div>`;
      }
      // おすすめ(「ぜんぶ」で、検索していないときだけ)
      reco.innerHTML = '';
      if(menuFilter === 'all' && !menuQuery.trim()){
        const picks = recommend(3);
        if(picks.length){
          reco.innerHTML = `<div class="mg-reco-h">👍 あなたへのおすすめ</div><div class="mg-reco-row"></div>`;
          const row = reco.querySelector('.mg-reco-row');
          picks.forEach(({ g, why })=>{
            const c = $('button', 'mg-card mg-rcard g-' + (g.genre || 'action'), cardHtml(g, why)); bindCard(c, g); row.append(c);
          });
        }
      }
    };
    draw();
    const q = body.querySelector('#mgQ');
    q.addEventListener('input', ()=>{ menuQuery = q.value; draw(); });
    body.querySelectorAll('.mg-gchip').forEach(b=> b.addEventListener('click', ()=>{
      menuFilter = b.dataset.genre;
      body.querySelectorAll('.mg-gchip').forEach(x=> x.classList.toggle('active', x === b)); draw();       // チップの列は作り直さない(横スクロールの位置を保つ)
    }));
    const activeChip = body.querySelector('.mg-gchip.active'); if(activeChip && activeChip.scrollIntoView){ try{ activeChip.scrollIntoView({ inline:'center', block:'nearest' }); }catch(e){} }
    body.querySelector('#mgRand').addEventListener('click', ()=>{
      const pool = filteredGames(); const list = pool.length ? pool : listed();
      const lastId = (sto().recent || [])[0] && sto().recent[0].g;
      const cand = list.filter(g=> g.id !== lastId); const g = (cand.length ? cand : list)[rnd((cand.length ? cand : list).length)];
      if(V()) V().notify(`🎲 ${g.emoji} ${g.name} に決定！`, 'mini', 1600);
      setTimeout(()=> startGame(g.id), 380);
    });
    body.querySelector('#mgRankBtn').addEventListener('click', ()=> openRanking((GAMES.find(g=> rec[g.id] && rec[g.id].plays) || GAMES[0]).id));
    body.querySelector('#mgStatBtn').addEventListener('click', ()=>{ if(window.CBV43 && window.CBV43.openStats) window.CBV43.openStats(); });
    // ログイン中なら、自分の順位を取ってきて表示する
    if(CB().isLoggedIn && CB().isLoggedIn() && CB().api){
      CB().api('/api/mini/summary').then(d=>{
        summary = d.games; if(rankView || current) return;
        GAMES.forEach(g=>{ if(bestEls[g.id]) bestEls[g.id].textContent = bestLine(g); });
      }).catch(()=>{});
    }
  }

  // ---------- ランキング画面(v4.3: 通常のランキングと同じように「ゲームを選ぶ → 一覧」だけ) ----------
  const fmtScore = (g, n)=> fmtVal(g, n);
  function openRanking(gameId){
    ensureRoot(); stopGame(); current = null; rankView = true;
    const idx = Math.max(0, GAMES.findIndex(x=> x.id === gameId)); const g = GAMES[idx];
    root.classList.add('show'); document.body.classList.add('mg-open'); resultEl.className = 'mg-result'; resultEl.innerHTML = '';
    titleEl.textContent = '🏆 ランキング'; bestEl.textContent = '';
    body.className = 'mg-body rank';
    body.innerHTML = `<div class="mg-rkhead"><button class="mg-rknav" type="button" data-d="-1" aria-label="前のゲーム">‹</button>
        <button class="mg-rkpick" id="mgPick" type="button"><span class="mg-emo">${g.emoji}</span><span class="mg-rkname">${g.name}</span><i>▾</i></button>
        <button class="mg-rknav" type="button" data-d="1" aria-label="次のゲーム">›</button></div>
      <div class="mg-rankinfo">${g.better === 'low' ? '少ないほど上位' : '高いほど上位'}(1人1記録・自己ベスト)</div>
      <div class="mg-ranklist"><div class="empty-hint">読み込み中...</div></div><div class="mg-rankme"></div>`;
    body.querySelectorAll('.mg-rknav').forEach(b=> b.addEventListener('click', ()=> openRanking(GAMES[(idx + Number(b.dataset.d) + GAMES.length) % GAMES.length].id)));
    body.querySelector('#mgPick').addEventListener('click', ()=> openPicker(g.id));
    const list = body.querySelector('.mg-ranklist'), meEl = body.querySelector('.mg-rankme');
    if(!CB().api){ list.innerHTML = '<div class="empty-hint">ランキングを読み込めません</div>'; return; }
    CB().api('/api/mini/ranking?game=' + encodeURIComponent(g.id)).then(d=>{
      if(!rankView) return;
      const me = d.me, meId = me && me.id;
      let html = d.ranking.map((r,i)=>`<div class="mg-rankrow ${r.id===meId?'me':''} ${i<3?'top':''}"><span class="rk">${['🥇','🥈','🥉'][i] || (i+1)}</span><span class="nm">${CB().who ? CB().who(r) : esc(r.name || r.id)}</span><span class="sc">${fmtScore(g, r.score)}</span></div>`).join('');
      if(!d.ranking.length) html = '<div class="empty-hint">まだ記録がありません。一番乗りを目指そう！</div>';
      list.innerHTML = html;
      meEl.innerHTML = me ? `あなた: ${me.rank ? `<b>${me.rank}位</b> / ${fmtScore(g, me.best)}` : 'まだ記録なし'}` : 'ログインすると、あなたの記録がランキングに載ります';
    }).catch(err=>{ list.innerHTML = `<div class="empty-hint">${esc(err.message || '読み込みに失敗しました')}</div>`; });
  }
  // ゲームを選ぶシート(検索つき)
  function openPicker(currentId){
    const old = root.querySelector('.mg-pick'); if(old) old.remove();
    const wrap = $('div', 'mg-pick', `<div class="mg-pick-box"><div class="mg-pick-h"><b>ゲームを選ぶ</b><button type="button" class="mg-pick-x" aria-label="閉じる">✕</button></div>
      <label class="mg-search"><span>🔍</span><input type="search" placeholder="ゲームを探す" autocomplete="off"></label><div class="mg-pick-list"></div></div>`);
    root.append(wrap);
    requestAnimationFrame(()=> wrap.classList.add('in'));
    const listEl = wrap.querySelector('.mg-pick-list'), inp = wrap.querySelector('input');
    const draw = ()=>{
      const q = inp.value.trim().toLowerCase();
      const items = GAMES.filter(g=> !q || `${g.name} ${g.desc} ${g.emoji}`.toLowerCase().includes(q));
      listEl.innerHTML = items.map(g=>{
        const sm = summary && summary[g.id];
        return `<button type="button" class="mg-pick-item ${g.id === currentId ? 'cur' : ''}" data-g="${g.id}"><span class="mg-emo">${g.emoji}</span><span class="pn">${g.name}<small>${GENRE_NAME[g.genre] || ''}${sm && sm.rank ? ` ・ あなた ${sm.rank}位` : ''}</small></span></button>`;
      }).join('') || '<div class="empty-hint">見つかりません</div>';
    };
    draw(); inp.addEventListener('input', draw);
    const closeIt = ()=>{ wrap.classList.remove('in'); setTimeout(()=> wrap.remove(), 220); };
    wrap.addEventListener('click', (e)=>{
      if(e.target === wrap || (e.target.closest && e.target.closest('.mg-pick-x'))) return closeIt();
      const it = e.target.closest && e.target.closest('.mg-pick-item'); if(it){ closeIt(); openRanking(it.dataset.g); }
    });
    const cur = listEl.querySelector('.cur'); if(cur && cur.scrollIntoView){ try{ cur.scrollIntoView({ block:'center' }); }catch(e){} }
  }
  // あそびかた(はじめて遊ぶ前に出る)
  function showHowto(g, onStart){
    const t = HOWTO[g.id];
    const old = root.querySelector('.mg-howto'); if(old) old.remove();
    const wrap = $('div', 'mg-howto', `<div class="mg-howto-box"><div class="mg-howto-emo">${g.emoji}</div><div class="mg-howto-name">${g.name}</div>
      <div class="mg-howto-desc">${g.desc}</div>
      ${t ? `<div class="mg-howto-sec"><b>📘 ルール</b><p>${t[0]}</p></div><div class="mg-howto-sec"><b>🎮 そうさ</b><p>${t[1]}</p></div><div class="mg-howto-sec"><b>💡 コツ</b><p>${t[2]}</p></div>` : ''}
      <button type="button" class="mg-btn" id="mgHowGo">はじめる</button></div>`);
    root.append(wrap);
    requestAnimationFrame(()=> wrap.classList.add('in'));
    wrap.querySelector('#mgHowGo').addEventListener('click', ()=>{ wrap.classList.remove('in'); setTimeout(()=> wrap.remove(), 220); onStart(); });
  }
  function startGame(id, skipHowto){
    ensureRoot(); stopGame(); rankView = false;
    current = GAMES.find(g=>g.id === id);
    root.classList.add('show'); document.body.classList.add('mg-open'); resultEl.className = 'mg-result'; resultEl.innerHTML = '';
    titleEl.textContent = `${current.emoji} ${current.name}`; bestEl.textContent = bestText(current);
    body.className = 'mg-body play'; body.innerHTML = '';
    const stage = $('div','mg-stage'); body.append(stage);
    const g = current, sid = session;
    const launch = ()=>{
      if(sid !== session || current !== g) return;
      noteRecent(g.id); sto().howto = sto().howto || {}; if(!sto().howto[g.id]){ sto().howto[g.id] = 1; if(V()) V().touch(); }
      const api = { finish: (r)=>{ if(sid === session) finish(r); }, best: rec[g.id] ? rec[g.id].best : null };
      api.bot = (spec)=>{ if(window.CBBot) window.CBBot.attach(g.id, stage, spec, sid === session); };   // 🤖 管理者のAI自動プレイ用(管理者以外では何も起きません)
      cleanup = g.start(stage, api);
      if(window.CBBot) window.CBBot.gameStarted(g.id, stage);
    };
    // はじめて遊ぶゲームは、先にあそびかたを見せる(管理者のAI自動プレイ中は省略)
    if(!skipHowto && !(sto().howto || {})[g.id] && HOWTO[g.id] && !(window.CBBot && window.CBBot.running())) showHowto(g, launch);
    else launch();
  }

  function finish(res){
    stopGame();
    const g = current; if(!g) return;
    const rating = clamp(Math.round(res.rating || 0), 0, 100);
    let coins = Math.round(rating * 1.5);          // ⏱ コインブースト(永久2倍・ブースト券)で、あとから増えることがある
    // 記録更新
    let newBest = false;
    if(res.valid){
      const r = rec[g.id] = rec[g.id] || { best:null, plays:0 };
      const better = (res.better || g.better) === 'low' ? (r.best == null || res.score < r.best) : (r.best == null || res.score > r.best);
      if(better && (res.better || g.better) !== undefined){ r.best = res.score; newBest = true; }
    }
    const r2 = rec[g.id] = rec[g.id] || { best:null, plays:0 }; r2.plays = (r2.plays || 0) + 1; saveRec();
    // 報酬
    if(window.NXBoost && coins > 0) coins = Math.floor(coins * window.NXBoost.coin());       // ⏱ コインブースト(永久2倍・ブースト券)
    if(coins > 0 && CB().addCoins) CB().addCoins(coins);
    if(CB().xp) CB().xp(rating * 30);
    if(CB().report) CB().report({ mode:'mini-' + g.id, score: rating * 120 });
    if(CB().sync) CB().sync();
    // 結果表示
    const stars = rating === 0 ? 0 : Math.min(5, Math.ceil(rating/20));
    resultEl.className = 'mg-result show';
    resultEl.innerHTML = `<div class="mg-rcard">
      <div class="mg-remo">${rating >= 80 ? '🎉' : rating >= 40 ? '👏' : '💪'}</div>
      <div class="mg-rtitle">${g.name}</div>
      <div class="mg-rtext">${res.text || ''}</div>
      <div class="mg-stars">${'★'.repeat(stars)}<span>${'★'.repeat(5 - stars)}</span></div>
      ${newBest ? '<div class="mg-newbest">🎉 ベスト更新！</div>' : ''}
      <div class="mg-reward">🪙 +${coins}</div>
      <div class="mg-rankline" id="mgRankLine">${res.valid ? (CB().isLoggedIn && CB().isLoggedIn() ? '🏆 ランキングに記録中...' : '🏆 ログインするとランキングに載ります') : ''}</div>
      <div class="mg-btns"><button class="mg-btn" id="mgAgain" type="button">もう一度</button><button class="mg-btn ghost" id="mgMenu" type="button">メニューへ</button></div>
      <div class="mg-ratebox" id="mgRateBox"><span>このゲームを評価</span><span class="mg-ratestars">${[1,2,3,4,5].map(n=>`<button type="button" class="mg-rstar ${((sto().ratings||{})[g.id]||0) >= n ? 'on' : ''}" data-n="${n}" aria-label="${n}つ星">★</button>`).join('')}</span>
        <button type="button" class="mg-favbtn ${isFav(g.id) ? 'on' : ''}" id="mgFavBtn">${isFav(g.id) ? '♥ お気に入り' : '♡ お気に入り'}</button></div>
      <button class="mg-linkbtn" id="mgRank" type="button">🏆 ランキングを見る</button>
      ${window.CBEngage ? window.CBEngage.signupLine() : ''}
    </div>`;
    resultEl.querySelector('#mgAgain').addEventListener('click', ()=> startGame(g.id, true));
    resultEl.querySelector('#mgMenu').addEventListener('click', ()=> openMenu());
    resultEl.querySelectorAll('.mg-rstar').forEach(b=> b.addEventListener('click', ()=>{
      const n = Number(b.dataset.n); setRating(g.id, n);
      resultEl.querySelectorAll('.mg-rstar').forEach(x=> x.classList.toggle('on', Number(x.dataset.n) <= n));
    }));
    resultEl.querySelector('#mgFavBtn').addEventListener('click', (e)=>{ const on = toggleFav(g.id); e.currentTarget.classList.toggle('on', on); e.currentTarget.textContent = on ? '♥ お気に入り' : '♡ お気に入り'; });
    resultEl.querySelector('#mgRank').addEventListener('click', ()=> openRanking(g.id));
    { const su = resultEl.querySelector('#mgSignup'); if(su) su.addEventListener('click', ()=>{ if(CB().openRegister) CB().openRegister(); }); }
    bestEl.textContent = bestText(g);
    try{ if(window.CBV43) window.CBV43.onMiniEnd({ game: g.id, rating, score: res.score, valid: !!res.valid, newBest }); }catch(e){}
    try{ if(window.CBBot) window.CBBot.gameEnded(g.id, { again: ()=> startGame(g.id, true), menu: ()=> openMenu() }); }catch(e){}
    // ランキングに記録して、順位を表示する
    if(res.valid && CB().isLoggedIn && CB().isLoggedIn() && CB().api){
      CB().api('/api/mini/score', 'POST', { game:g.id, score:res.score }).then(d=>{
        const line = resultEl.querySelector('#mgRankLine');
        if(d && d.rank){ if(summary) summary[g.id] = { ...(summary[g.id]||{}), best:d.best, rank:d.rank }; if(line) line.textContent = `🏆 全体 ${d.rank}位(自己ベスト ${fmtVal(g, d.best)})`; }
        else if(line) line.textContent = (d && d.ignored) ? '⚠ ランキングに記録できませんでした(記録の範囲外か、サーバーがこのゲームにまだ対応していません)' : '';
      }).catch((err)=>{ const line = resultEl.querySelector('#mgRankLine'); if(line) line.textContent = `⚠ ランキングに記録できませんでした(${(err && err.message) || '通信エラー'})`; });
    }
  }

  // 新しいゲームを足す窓口(minigames2.js から呼ぶ)。同じ id は上書き
  function register(def){
    const i = GAMES.findIndex(g=>g.id === def.id);
    if(i >= 0) GAMES[i] = def; else GAMES.push(def);
  }
  window.CBMini = { open: openMenu, close, games: GAMES, listed, register, start: startGame, howto: HOWTO, rank: openRanking, recommend, isFav, toggleFav, rec: ()=> rec, _t: { slideLine, planSlide, neighbors, genMines } };
  const btn = document.getElementById('titleMiniBtn');
  if(btn) btn.addEventListener('click', ()=> openMenu());
})();

/* =====================================================================
   🕹 ミニゲーム パート2 (v3.6) — 新しい12本
   ・minigames.js の後に読み込み、CBMini.register() で仲間に入れる
   ・各ゲームは  start(stage, api) → 後片付け関数  を返し、終わったら api.finish({...}) を呼ぶだけ
   ・api.best = 自己ベスト(なければ null)
   ===================================================================== */
(function(){
  'use strict';
  if(!window.CBMini) return;
  const CB = ()=> window.CB || {};
  const $ = (tag, cls, html)=>{ const e = document.createElement(tag); if(cls) e.className = cls; if(html != null) e.innerHTML = html; return e; };
  const clamp = (v,a,b)=> Math.max(a, Math.min(b, v));
  const rnd = (n)=> Math.floor(Math.random()*n);
  const pick = (a)=> a[rnd(a.length)];
  const shuffle = (a)=>{ for(let i=a.length-1;i>0;i--){ const j = rnd(i+1); [a[i],a[j]] = [a[j],a[i]]; } return a; };
  const snd = (n, a)=>{ CB().sound && CB().sound(n, a); };
  const vib = (p)=>{ CB().vibrate && CB().vibrate(p); };
  const DPR = ()=> Math.min(2, window.devicePixelRatio || 1);
  const mix = (a, b, t)=> a + (b-a)*t;
  const hex = (h)=> [parseInt(h.slice(1,3),16), parseInt(h.slice(3,5),16), parseInt(h.slice(5,7),16)];
  const mixCol = (c1, c2, t)=>{ const a = hex(c1), b = hex(c2); return `rgb(${Math.round(mix(a[0],b[0],t))},${Math.round(mix(a[1],b[1],t))},${Math.round(mix(a[2],b[2],t))})`; };
  function emojiSprite(ch, size){      // 絵文字は毎フレーム描くと重いので、先に画像にしておく
    const d = DPR(), c = document.createElement('canvas'); c.width = c.height = Math.ceil(size*d);
    const x = c.getContext('2d'); x.scale(d, d); x.font = `${size*.8}px serif`; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(ch, size/2, size/2 + size*.04);
    return c;
  }
  function hiCanvas(w, h, cls){
    const cv = $('canvas', cls || 'm2-canvas'), d = DPR();
    cv.width = Math.round(w*d); cv.height = Math.round(h*d);
    const ctx = cv.getContext('2d'); ctx.scale(d, d);
    return { cv, ctx };
  }
  // 画面を触っても、ページがスクロール・ズームしないようにする
  const noScroll = (el)=>{ el.style.touchAction = 'none'; };

  /* =====================================================================
     ① ウィンター・ラン — Chromeの恐竜ゲーム風(ジャンプ / しゃがむ)
     ===================================================================== */
  function gameDino(stage, api){
    const W = 480, H = 200, GROUND = 170, X0 = 56;
    const wrap = $('div','m2-wrap'), { cv, ctx } = hiCanvas(W, H, 'm2-canvas wide');
    const duckBtn = $('button','mg-btn ghost m2-duck','⬇ しゃがむ(ながおし)'); duckBtn.type = 'button';
    const hint = $('div','g-hint','タップ / スペース / ↑ でジャンプ・↓(またはボタン長押し)でしゃがむ');
    noScroll(cv); wrap.append(cv, duckBtn, hint); stage.append(wrap);
    let dist = 0, speed = 6, score = 0, hi = api.best || 0, started = false, dead = false, raf = 0, last = 0, acc = 0, frame = 0;
    let y = GROUND - 47, vy = 0, duck = false, obs = [], nextGap = 220, night = 0, nightTarget = 0, blink = 0, clouds = [], stars = [];
    for(let i=0;i<3;i++) clouds.push({ x: rnd(W), y: 24 + rnd(60), s: .3 + Math.random()*.3 });
    for(let i=0;i<18;i++) stars.push({ x: rnd(W), y: 8 + rnd(110), r: Math.random()*1.4 + .4 });
    const bumps = []; for(let i=0;i<40;i++) bumps.push({ x: rnd(W*2), w: 2 + rnd(6) });
    const GRAV = .62, JUMP = -11.4;
    function dinoBox(){ return duck && y >= GROUND - 47 - .1 ? { x:X0, y:GROUND-24, w:52, h:22 } : { x:X0+10, y:y+3, w:30, h:42 }; }
    function jump(){
      if(dead) return;
      if(!started){ started = true; hint.style.visibility = 'hidden'; }
      if(y >= GROUND - 47 - .1 && !duck){ vy = JUMP; snd('jump'); }
    }
    function spawn(){
      const sc = score, kind = Math.random();
      let o;
      if(sc >= 250 && kind < .22){ const ys = [138, 108, 72]; o = { t:'bat', w:40, h:28, y:pick(ys), x:W + 20 }; }
      else if(kind < .5){ const n = 1 + rnd(3); o = { t:'tomb', n, w:18*n + 6*(n-1), h:36, y:GROUND-36, x:W + 20 }; }
      else if(kind < .72){ o = { t:'tomb2', w:26, h:48, y:GROUND-48, x:W + 20 }; }
      else { const n = 1 + rnd(2); o = { t:'pump', n, w:30*n + 4*(n-1), h:28, y:GROUND-28, x:W + 20 }; }
      obs.push(o);
      nextGap = o.w + speed*(34 + Math.random()*30) + 40;
    }
    function step(){
      frame++;
      if(!started || dead) return;
      speed = Math.min(13, speed + .0016);
      dist += speed; const ns = Math.floor(dist*.025);
      if(ns > score){
        const prev = score; score = ns;
        if(Math.floor(prev/100) < Math.floor(score/100)){ snd('point'); blink = 70; nightTarget = Math.floor(score/100) % 7 >= 3 && Math.floor(score/100) % 7 <= 5 ? 1 : 0; }
      }
      night += clamp(nightTarget - night, -.02, .02);
      vy += GRAV + (duck && y < GROUND-47 ? 1.1 : 0); y += vy;
      if(y >= GROUND - 47){ y = GROUND - 47; vy = 0; }
      obs.forEach(o=>{ o.x -= speed; });
      obs = obs.filter(o=> o.x + o.w > -10);
      const lastOb = obs[obs.length-1];
      if(!lastOb || (W - (lastOb.x + lastOb.w)) > nextGap) spawn();
      clouds.forEach(c=>{ c.x -= c.s*speed*.3; if(c.x < -40) c.x = W + 20 + rnd(80); });
      bumps.forEach(b=>{ b.x -= speed; if(b.x < -10) b.x += W*2; });
      if(blink > 0) blink--;
      const d = dinoBox();
      for(const o of obs){
        const m = o.t === 'bat' ? 6 : 3;
        if(d.x < o.x + o.w - m && d.x + d.w > o.x + m && d.y < o.y + o.h - m && d.y + d.h > o.y + m){ return die(); }
      }
    }
    function die(){
      if(dead) return; dead = true; snd('hit'); vib([30,30,60]);
      if(score > hi) hi = score;
      cv.classList.add('shake');
      setTimeout(()=> api.finish({ rating: clamp(Math.floor(score/12), 0, 100), score, better:'high', valid:true, text:`${score} 点 走りぬけた` }), 900);
    }
    function drawDino(fg, bg){
      const x = X0;
      ctx.fillStyle = fg;
      const runF = Math.floor(frame/6) % 2;
      if(duck && y >= GROUND - 47 - .1 && started){
        const yy = GROUND - 26;
        ctx.fillRect(x+36, yy, 22, 14); ctx.fillRect(x+6, yy+4, 34, 14); ctx.fillRect(x, yy+4, 8, 6);
        ctx.fillRect(x+12, yy+18, 7, runF ? 8 : 3); ctx.fillRect(x+26, yy+18, 7, runF ? 3 : 8);
        ctx.fillStyle = bg; ctx.fillRect(x+47, yy+3, 4, 4);
        ctx.fillStyle = '#8a4dff'; ctx.beginPath(); ctx.moveTo(x+38, yy); ctx.lineTo(x+48, yy-10); ctx.lineTo(x+56, yy); ctx.fill();
        return;
      }
      ctx.fillRect(x+20, y, 24, 17); ctx.fillRect(x+20, y+17, 12, 8); ctx.fillRect(x+8, y+22, 28, 14); ctx.fillRect(x, y+20, 10, 7); ctx.fillRect(x+34, y+28, 8, 3);
      const air = y < GROUND - 47 - .1 || !started;
      ctx.fillRect(x+12, y+36, 7, air ? 11 : (runF ? 11 : 5)); ctx.fillRect(x+24, y+36, 7, air ? 11 : (runF ? 5 : 11));
      ctx.fillStyle = bg;
      if(dead){ ctx.strokeStyle = bg; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(x+29, y+3); ctx.lineTo(x+35, y+9); ctx.moveTo(x+35, y+3); ctx.lineTo(x+29, y+9); ctx.stroke(); }
      else ctx.fillRect(x+30, y+4, 5, 5);
      ctx.fillRect(x+34, y+13, 10, 2);
      ctx.fillStyle = '#8a4dff'; ctx.beginPath(); ctx.moveTo(x+22, y); ctx.lineTo(x+33, y-17); ctx.lineTo(x+42, y); ctx.fill();   // 魔女の帽子
      ctx.fillStyle = '#ff8a1f'; ctx.fillRect(x+22, y-4, 20, 4);
    }
    function drawObs(o, fg, bg){
      if(o.t === 'tomb' || o.t === 'tomb2'){
        const n = o.t === 'tomb' ? o.n : 1, w = o.t === 'tomb' ? 18 : 26, h = o.h;
        for(let i=0;i<n;i++){
          const x = o.x + i*(w+6);
          ctx.fillStyle = fg; ctx.beginPath(); ctx.moveTo(x, o.y+h); ctx.lineTo(x, o.y+w/2); ctx.arc(x+w/2, o.y+w/2, w/2, Math.PI, 0); ctx.lineTo(x+w, o.y+h); ctx.closePath(); ctx.fill();
          ctx.fillStyle = bg; ctx.fillRect(x+w/2-1, o.y+8, 2, 11); ctx.fillRect(x+w/2-4, o.y+11, 8, 2);
        }
      } else if(o.t === 'pump'){
        for(let i=0;i<o.n;i++){
          const x = o.x + i*34;
          ctx.fillStyle = '#ff8a1f'; ctx.beginPath(); ctx.ellipse(x+15, o.y+16, 15, 12, 0, 0, 7); ctx.fill();
          ctx.fillStyle = '#c85a00'; ctx.fillRect(x+13, o.y+2, 4, 5); ctx.fillStyle = '#3d8a2a'; ctx.fillRect(x+13, o.y, 5, 4);
          ctx.fillStyle = bg; ctx.beginPath(); ctx.moveTo(x+7, o.y+11); ctx.lineTo(x+12, o.y+11); ctx.lineTo(x+9, o.y+16); ctx.fill();
          ctx.beginPath(); ctx.moveTo(x+18, o.y+11); ctx.lineTo(x+23, o.y+11); ctx.lineTo(x+21, o.y+16); ctx.fill(); ctx.fillRect(x+9, o.y+20, 12, 2);
        }
      } else if(o.t === 'bat'){
        const f = Math.floor(frame/8) % 2, x = o.x, yy = o.y;
        ctx.fillStyle = fg; ctx.beginPath(); ctx.ellipse(x+20, yy+16, 7, 8, 0, 0, 7); ctx.fill();
        ctx.beginPath(); ctx.moveTo(x+16, yy+9); ctx.lineTo(x+17, yy+2); ctx.lineTo(x+20, yy+8); ctx.lineTo(x+23, yy+2); ctx.lineTo(x+24, yy+9); ctx.fill();
        ctx.beginPath();
        if(f){ ctx.moveTo(x+14, yy+14); ctx.lineTo(x, yy+4); ctx.lineTo(x+4, yy+16); ctx.lineTo(x+14, yy+22); ctx.moveTo(x+26, yy+14); ctx.lineTo(x+40, yy+4); ctx.lineTo(x+36, yy+16); ctx.lineTo(x+26, yy+22); }
        else { ctx.moveTo(x+14, yy+16); ctx.lineTo(x+1, yy+26); ctx.lineTo(x+8, yy+14); ctx.lineTo(x+14, yy+12); ctx.moveTo(x+26, yy+16); ctx.lineTo(x+39, yy+26); ctx.lineTo(x+32, yy+14); ctx.lineTo(x+26, yy+12); }
        ctx.fill(); ctx.fillStyle = bg; ctx.fillRect(x+17, yy+14, 2, 2); ctx.fillRect(x+22, yy+14, 2, 2);
      }
    }
    function draw(){
      const bgc = mixCol('#f6f1e8', '#150c28', night), fg = mixCol('#4b3d5e', '#e3d8ff', night);
      ctx.fillStyle = bgc; ctx.fillRect(0, 0, W, H);
      if(night > .3){ ctx.globalAlpha = night; ctx.fillStyle = '#fff'; stars.forEach(s=> ctx.fillRect(s.x, s.y, s.r, s.r)); ctx.fillStyle = '#ffe9a8'; ctx.beginPath(); ctx.arc(400, 46, 15, 0, 7); ctx.fill(); ctx.globalAlpha = 1; }
      ctx.fillStyle = mixCol('#d9d2c6', '#2c1f4a', night);
      clouds.forEach(c=>{ ctx.beginPath(); ctx.ellipse(c.x, c.y, 22, 7, 0, 0, 7); ctx.ellipse(c.x+12, c.y-4, 12, 7, 0, 0, 7); ctx.fill(); });
      ctx.fillStyle = fg; ctx.fillRect(0, GROUND, W, 2);
      bumps.forEach(b=> ctx.fillRect(b.x, GROUND + 6, b.w, 1));
      obs.forEach(o=> drawObs(o, fg, bgc));
      drawDino(fg, bgc);
      ctx.font = '700 15px "Courier New", monospace'; ctx.textAlign = 'right'; ctx.fillStyle = fg;
      const pad = (n)=> String(n).padStart(5, '0');
      if(!(blink > 0 && Math.floor(blink/7) % 2 === 0)) ctx.fillText(pad(score), W-12, 22);
      ctx.globalAlpha = .55; ctx.fillText('HI ' + pad(hi), W-70, 22); ctx.globalAlpha = 1;
      if(dead){ ctx.textAlign = 'center'; ctx.font = '700 18px "Courier New", monospace'; ctx.fillText('G A M E  O V E R', W/2, 80); }
    }
    function frameLoop(ts){
      raf = requestAnimationFrame(frameLoop);
      const dt = Math.min(100, ts - (last || ts)); last = ts; acc += dt;
      while(acc >= 16.667){ acc -= 16.667; step(); }
      draw();
    }
    const onKey = (e)=>{
      if(e.type === 'keydown'){
        if(e.code === 'Space' || e.key === 'ArrowUp' || e.key === 'w'){ e.preventDefault(); jump(); }
        else if(e.key === 'ArrowDown' || e.key === 's'){ e.preventDefault(); duck = true; }
      } else if(e.key === 'ArrowDown' || e.key === 's'){ duck = false; }
    };
    window.addEventListener('keydown', onKey); window.addEventListener('keyup', onKey);
    cv.addEventListener('pointerdown', e=>{ e.preventDefault(); jump(); });
    const dOn = (e)=>{ e.preventDefault(); duck = true; if(!started){ started = true; hint.style.visibility = 'hidden'; } }, dOff = ()=>{ duck = false; };
    duckBtn.addEventListener('pointerdown', dOn); ['pointerup','pointerleave','pointercancel'].forEach(ev=> duckBtn.addEventListener(ev, dOff));
    if(api.bot) api.bot({ k:{ GROUND, X0, GRAV, JUMP }, jump, setDuck:(v)=>{ duck = !!v; },
      state:()=> ({ y, vy, duck, speed, obs, started, dead, score }) });
    raf = requestAnimationFrame(frameLoop);
    return ()=>{ cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); window.removeEventListener('keyup', onKey); };
  }

  /* =====================================================================
     ② アイスブロック崩し
     ===================================================================== */
  function gameBreakout(stage, api){
    /* ====================================================================
       アイスブロック崩し(v4.3 リニューアル)
       ・ステージごとに配置がかわる(5種類をぐるぐる)。かたい氷ブロック(ひび割れ)と、まわりをまきこむ💣ブロック
       ・ブロックをこわすと、たまにアイテムが落ちてくる(バーで受け取る):
         🔀マルチボール(3つに分裂) ↔ワイド(バーがのびる) 🔥ファイア(ブロックをつらぬく) 🐌スロー ⚡レーザー(バーから連射) ❤ライフ+1 🛡シールド(1回だけ下で跳ね返す)
       ・コンボ: バーに当てずに、つづけてこわすほど、点が ×2 ×3 ×4 ×5 に。音も高くなる
       ・ボールの尾・火花・画面ゆれ・スコアのポップで、爽快感アップ
       ・上限なし: ライフがなくなるまで、ステージはどこまでも続く
       ==================================================================== */
    const W = 320, H = 440, PW0 = 66, PH = 10, PY = 404, BR = 6, COLS = 10, ROWS = 9, BW = 28, BH = 12, GAP = 3, LEFT = 6, TOP = 44;     // 本家のように、ブロックがぎっしり(最大 10×9)
    const wrap = $('div','m2-wrap'), info = $('div','g-score',''), { cv, ctx } = hiCanvas(W, H);
    const hint = $('div','g-hint','ドラッグ / ←→ でバーを動かす。タップでボール発射。アイテムをバーで受けとろう！'); noScroll(cv);
    wrap.append(info, cv, hint); stage.append(wrap);
    const COLORS = ['#ff8a1f', '#ff4d6d', '#b14dff', '#3ddc84', '#ffd23d', '#4dc3ff'];
    const ITEMS = {
      multi:  { e:'🔀', c:'#6fd6ff', w:22 }, wide:  { e:'↔️', c:'#7dffa0', w:18 }, fire:  { e:'🔥', c:'#ff9040', w:14 },
      slow:   { e:'🐌', c:'#d6ff7a', w:12 }, laser: { e:'⚡', c:'#ffee66', w:14 }, life:  { e:'❤️', c:'#ff7aa8', w:6 }, shield:{ e:'🛡️', c:'#9ccaff', w:14 }
    };
    const ITEM_KEYS = Object.keys(ITEMS), ITEM_W = ITEM_KEYS.reduce((a, k)=> a + ITEMS[k].w, 0);
    const PATTERNS = [
      (r, c)=> r < 7,                                                  // ぎっしり7だん(70こ)
      (r, c)=> r < 8 && (r + c) % 2 === 0,                             // いちまつ模様
      (r, c)=> r < 8 && Math.abs(c - 4.5) + Math.abs(r - 3.5) <= 6,    // ダイヤ
      (r, c)=> r < 8 && (c % 2 === 0 || r < 2),                        // たてのくし
      (r, c)=> r < 8 && !(r >= 2 && r <= 5 && c >= 3 && c <= 6),       // まんなかに穴
      (r, c)=> r < 9 && r % 3 !== 2                                    // よこじま
    ];
    let px = W/2, pw = PW0, balls = [], bricks = [], drops = [], bolts = [], parts = [], pops = [], stars = [];
    let lives = 3, score = 0, level = 1, combo = 0, raf = 0, last = 0, over = false, baseSpd = 6.2, shake = 0, flash = 0, banner = '', bannerT = 0, time = 0, squish = 0, laserT = 0;
    const fx = { wide: 0, fire: 0, slow: 0, laser: 0, shield: false };       // のこり時間(ミリ秒)
    for(let i = 0; i < 26; i++) stars.push({ x: Math.random()*W, y: Math.random()*H, r: Math.random()*1.4 + .3, v: .08 + Math.random()*.2 });

    const mult = ()=> Math.min(5, 1 + Math.floor(combo / 4));
    const speed = ()=> baseSpd * (fx.slow > 0 ? .72 : 1);
    function pick(){ let t = Math.random()*ITEM_W; for(const k of ITEM_KEYS){ t -= ITEMS[k].w; if(t <= 0) return k; } return 'multi'; }
    function build(){
      bricks = []; const pat = PATTERNS[(level - 1) % PATTERNS.length];
      for(let r = 0; r < ROWS; r++) for(let c = 0; c < COLS; c++){
        if(!pat(r, c)) continue;
        let hp = 1, kind = 'n';
        if(level >= 2 && Math.random() < Math.min(.4, .08 + level*.04)) { hp = level >= 4 && Math.random() < .35 ? 3 : 2; kind = 'ice'; }
        else if(r === 0 && level === 1 && c % 3 === 0) hp = 2;
        if(kind === 'n' && Math.random() < .05) kind = 'bomb';
        bricks.push({ x: LEFT + c*(BW + GAP), y: TOP + r*(BH + GAP), r, c, hp, max: hp, kind, hit: 0 });
      }
    }
    function resetBall(){ balls = [{ x: px, y: PY - BR - 1, vx: 0, vy: 0, stuck: true, trail: [] }]; combo = 0; hint.style.visibility = 'visible'; }
    function launch(){
      if(over) return; const b = balls.find(x=> x.stuck); if(!b) return;
      balls.forEach(x=>{ if(x.stuck){ x.stuck = false; const a = (Math.random()*.6 - .3), s = speed(); x.vx = s*Math.sin(a); x.vy = -s*Math.cos(a); } });
      snd('place'); hint.style.visibility = 'hidden';
    }
    function hud(){
      const ef = [fx.wide > 0 ? '↔️' : '', fx.fire > 0 ? '🔥' : '', fx.slow > 0 ? '🐌' : '', fx.laser > 0 ? '⚡' : '', fx.shield ? '🛡️' : ''].join('');
      info.textContent = `❄ ${score} 点${combo >= 4 ? `  ×${mult()}` : ''}   ${'❤'.repeat(lives)}${'♡'.repeat(Math.max(0, 3 - lives))}   Lv.${level}  ${ef}`;
    }
    const burst = (x, y, col, n, power)=>{ for(let i = 0; i < n; i++){ const a = Math.random()*6.283, s = (.6 + Math.random())*power; parts.push({ x, y, vx: Math.cos(a)*s, vy: Math.sin(a)*s - .6, life: 1, col, sz: 1.5 + Math.random()*2.5 }); } };
    const pop = (x, y, text, col)=> pops.push({ x, y, t: 1, text, col: col || '#fff' });
    function destroy(b, chain){
      const i = bricks.indexOf(b); if(i < 0) return; bricks.splice(i, 1);
      baseSpd = Math.min(11, baseSpd + .012);
      const m = mult(), pts = (10 + (8 - b.r) + (b.max - 1)*6) * m; score += pts;
      burst(b.x + BW/2, b.y + BH/2, b.kind === 'bomb' ? '#ffb040' : COLORS[b.r % COLORS.length], b.kind === 'bomb' ? 22 : 12, 2.4);
      pop(b.x + BW/2, b.y, `+${pts}`, m >= 3 ? '#ffe066' : '#fff'); snd('note', 330 + Math.min(combo, 16)*28); shake = Math.max(shake, b.kind === 'bomb' ? 7 : 1.6);
      if(b.kind === 'bomb'){
        flash = .5; snd('pop'); vib(30);
        bricks.slice().forEach(o=>{ if(Math.abs(o.x - b.x) < BW*2.4 && Math.abs(o.y - b.y) < BH*2.6 && o !== b){ o.hp = 0; destroy(o, true); } });
      } else if(!chain && Math.random() < .13) drops.push({ x: b.x + BW/2, y: b.y + BH/2, vy: 1.35, t: pick(), ph: Math.random()*6 });
      if(!bricks.length) stageClear();
    }
    function hitBrick(b, dmg){
      b.hit = 1; b.hp -= dmg;
      if(b.hp <= 0) destroy(b, false); else { snd('tick'); burst(b.x + BW/2, b.y + BH/2, '#dff6ff', 4, 1.6); pop(b.x + BW/2, b.y, `+${3*mult()}`, '#bfe9ff'); score += 3*mult(); }
    }
    function stageClear(){
      score += 150 + lives*50; level++; baseSpd = Math.min(11, baseSpd + .5); banner = `STAGE ${level}`; bannerT = 1.4; flash = .6; snd('win'); vib([30, 40, 60]);
      for(let i = 0; i < 40; i++) burst(Math.random()*W, 80 + Math.random()*120, COLORS[i % COLORS.length], 1, 3);
      drops = []; bolts = []; fx.wide = fx.fire = fx.slow = fx.laser = 0; pw = PW0; build(); resetBall();
    }
    function collect(t){
      const it = ITEMS[t]; snd('coin'); vib(15); flash = .25; pop(px, PY - 14, it.e, it.c);
      if(t === 'multi'){ const src = balls.filter(b=> !b.stuck)[0] || balls[0]; if(src && !src.stuck){ const s = Math.hypot(src.vx, src.vy) || speed(), a0 = Math.atan2(src.vx, -src.vy);
        [-.45, .45].forEach(d=> balls.push({ x: src.x, y: src.y, vx: s*Math.sin(a0 + d), vy: -s*Math.cos(a0 + d), stuck: false, trail: [] })); } }
      else if(t === 'wide') fx.wide = 12000;
      else if(t === 'fire') fx.fire = 7000;
      else if(t === 'slow') fx.slow = 8000;
      else if(t === 'laser') fx.laser = 8000;
      else if(t === 'life') lives = Math.min(5, lives + 1);
      else if(t === 'shield') fx.shield = true;
      score += 20; hud();
    }
    function stepBall(b, k){
      const spd = Math.hypot(b.vx, b.vy) || 1, want = speed() * (1 + Math.min(.35, (score / 5000)*.35));      // スコアが高いほど、ほんの少し速く
      if(Math.abs(spd - want) > .05){ const f = (spd + (want - spd)*.05)/spd; b.vx *= f; b.vy *= f; }
      const dist = Math.hypot(b.vx, b.vy)*k, n = Math.max(1, Math.ceil(dist / 3)), fk = k / n;
      for(let s = 0; s < n; s++){
        b.x += b.vx*fk; b.y += b.vy*fk;
        if(b.x < BR){ b.x = BR; b.vx = Math.abs(b.vx); } else if(b.x > W - BR){ b.x = W - BR; b.vx = -Math.abs(b.vx); }
        if(b.y < BR){ b.y = BR; b.vy = Math.abs(b.vy); }
        if(b.vy > 0 && b.y + BR >= PY && b.y + BR <= PY + PH + 7 && b.x > px - pw/2 - BR && b.x < px + pw/2 + BR){
          const rel = clamp((b.x - px)/(pw/2), -1, 1), a = rel*1.05, sp = Math.hypot(b.vx, b.vy);
          b.vx = sp*Math.sin(a); b.vy = -sp*Math.cos(a); b.y = PY - BR; snd('tick'); squish = 1; combo = 0; hud();
        }
        for(const br of bricks){
          const cx = clamp(b.x, br.x, br.x + BW), cy = clamp(b.y, br.y, br.y + BH), dx = b.x - cx, dy = b.y - cy;
          if(dx*dx + dy*dy > BR*BR) continue;
          if(fx.fire > 0){ if(time - (br.fireT || -1e9) > 110){ br.fireT = time; combo++; hitBrick(br, 2); hud(); } continue; }     // ファイア: つらぬく
          if(Math.abs(dx) > Math.abs(dy)) b.vx = dx > 0 ? Math.abs(b.vx) : -Math.abs(b.vx); else b.vy = dy > 0 ? Math.abs(b.vy) : -Math.abs(b.vy);
          combo++; hitBrick(br, 1); hud(); break;
        }
      }
      b.trail.push({ x: b.x, y: b.y }); if(b.trail.length > 9) b.trail.shift();
    }
    function end(){
      if(over) return; over = true; snd('gameover'); cv.classList.add('shake');
      setTimeout(()=> api.finish({ rating: clamp(Math.floor(score/80), 0, 100), score, better:'high', valid:true, text:`${score} 点(Lv.${level})` }), 800);
    }
    function update(dt){
      const k = dt/16.667; time += dt;
      ['wide', 'fire', 'slow', 'laser'].forEach(n=>{ if(fx[n] > 0){ fx[n] = Math.max(0, fx[n] - dt); if(fx[n] === 0) hud(); } });
      const tw = fx.wide > 0 ? PW0*1.55 : PW0; pw += (tw - pw)*Math.min(1, .18*k); px = clamp(px, pw/2, W - pw/2);
      balls.forEach(b=>{ if(b.stuck){ b.x = px; b.y = PY - BR - 1; } });
      balls.forEach(b=>{ if(!b.stuck){ stepBall(b, k/2); stepBall(b, k/2); } });
      // ボールが落ちた
      for(let i = balls.length - 1; i >= 0; i--){
        const b = balls[i]; if(b.y <= H + 10) continue;
        if(fx.shield){ fx.shield = false; b.vy = -Math.abs(b.vy); b.y = H - 6; snd('coin'); flash = .3; burst(b.x, H - 4, '#9ccaff', 18, 2.2); hud(); continue; }
        balls.splice(i, 1);
      }
      if(!balls.length && !over){
        lives--; combo = 0; snd('bad'); vib(40); shake = 8; fx.wide = fx.fire = fx.slow = fx.laser = 0; hud();
        if(lives <= 0) end(); else resetBall();
      }
      // アイテム
      for(let i = drops.length - 1; i >= 0; i--){
        const d = drops[i]; d.y += d.vy*k; d.ph += .08*k;
        if(d.y > PY - 6 && d.y < PY + PH + 12 && Math.abs(d.x - px) < pw/2 + 12){ drops.splice(i, 1); collect(d.t); continue; }
        if(d.y > H + 20) drops.splice(i, 1);
      }
      // レーザー
      if(fx.laser > 0 && !over){ laserT -= dt; if(laserT <= 0){ laserT = 260; [-1, 1].forEach(s=> bolts.push({ x: px + s*(pw/2 - 6), y: PY - 4 })); snd('tick'); } }
      for(let i = bolts.length - 1; i >= 0; i--){
        const t = bolts[i]; t.y -= 10*k; let gone = t.y < -10;
        if(!gone) for(const br of bricks){ if(t.x >= br.x && t.x <= br.x + BW && t.y <= br.y + BH && t.y >= br.y - 6){ combo++; hitBrick(br, 1); hud(); gone = true; break; } }
        if(gone) bolts.splice(i, 1);
      }
      // 演出
      parts.forEach(p=>{ p.x += p.vx*k; p.y += p.vy*k; p.vy += .09*k; p.life -= .026*k; }); parts = parts.filter(p=> p.life > 0);
      pops.forEach(p=>{ p.y -= .55*k; p.t -= .018*k; }); pops = pops.filter(p=> p.t > 0);
      bricks.forEach(b=>{ if(b.hit > 0) b.hit = Math.max(0, b.hit - .12*k); });
      stars.forEach(s=>{ s.y += s.v*k; if(s.y > H){ s.y = -2; s.x = Math.random()*W; } });
      shake = Math.max(0, shake - .45*k); flash = Math.max(0, flash - .03*k); squish = Math.max(0, squish - .1*k); bannerT = Math.max(0, bannerT - .016*k);
    }
    function draw(){
      ctx.save();
      const g = ctx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#0e1230'); g.addColorStop(1, '#1c0f33'); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = 'rgba(210,235,255,.55)'; stars.forEach(s=>{ ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, 7); ctx.fill(); });
      if(shake > .1) ctx.translate((Math.random() - .5)*shake, (Math.random() - .5)*shake);
      // ブロック
      bricks.forEach(b=>{
        const base = b.kind === 'bomb' ? '#ff8a2a' : b.max > 1 ? '#8fd8ff' : COLORS[b.r % COLORS.length];
        ctx.fillStyle = base; ctx.fillRect(b.x, b.y, BW, BH);
        ctx.fillStyle = 'rgba(255,255,255,.28)'; ctx.fillRect(b.x, b.y, BW, 3);
        ctx.fillStyle = 'rgba(0,0,0,.16)'; ctx.fillRect(b.x, b.y + BH - 2, BW, 2);
        if(b.max > 1){ ctx.fillStyle = 'rgba(40,110,170,.55)'; ctx.fillRect(b.x, b.y, BW, 2); ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 1;
          if(b.hp < b.max){ ctx.beginPath(); ctx.moveTo(b.x + 8, b.y); ctx.lineTo(b.x + 16, b.y + 8); ctx.lineTo(b.x + 12, b.y + BH); ctx.stroke(); }
          if(b.hp < b.max - 1 || (b.max === 2 && b.hp === 1)){ ctx.beginPath(); ctx.moveTo(b.x + 28, b.y); ctx.lineTo(b.x + 22, b.y + 9); ctx.lineTo(b.x + 30, b.y + BH); ctx.stroke(); } }
        if(b.kind === 'bomb'){ ctx.font = '10px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff'; ctx.fillText('💣', b.x + BW/2, b.y + BH/2 + 1); }
        if(b.hit > 0){ ctx.fillStyle = `rgba(255,255,255,${b.hit*.7})`; ctx.fillRect(b.x, b.y, BW, BH); }
      });
      // アイテム
      drops.forEach(d=>{
        const it = ITEMS[d.t], r = 11 + Math.sin(d.ph)*1.2; ctx.save(); ctx.shadowColor = it.c; ctx.shadowBlur = 12;
        ctx.fillStyle = 'rgba(20,16,50,.9)'; ctx.strokeStyle = it.c; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(d.x, d.y, r, 0, 7); ctx.fill(); ctx.stroke(); ctx.restore();
        ctx.font = '13px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff'; ctx.fillText(it.e, d.x, d.y + 1);
      });
      // レーザー
      ctx.fillStyle = '#fff7a8'; bolts.forEach(t=>{ ctx.shadowColor = '#ffee66'; ctx.shadowBlur = 8; ctx.fillRect(t.x - 1.5, t.y - 9, 3, 12); }); ctx.shadowBlur = 0;
      // シールド
      if(fx.shield){ ctx.fillStyle = `rgba(150,200,255,${.55 + Math.sin(time/120)*.2})`; ctx.fillRect(0, H - 4, W, 4); }
      // バー
      const sq = squish*3, ph = PH - sq*.6, py = PY + sq*.6;
      ctx.save(); if(fx.laser > 0 || fx.wide > 0){ ctx.shadowColor = fx.laser > 0 ? '#ffee66' : '#7dffa0'; ctx.shadowBlur = 12; }
      ctx.fillStyle = '#e8dcff'; ctx.fillRect(px - pw/2, py, pw, ph); ctx.fillStyle = fx.laser > 0 ? '#ffee66' : '#ff8a1f'; ctx.fillRect(px - pw/2, py, pw, 3); ctx.restore();
      if(fx.laser > 0){ ctx.fillStyle = '#ffee66'; ctx.fillRect(px - pw/2 + 3, py - 4, 4, 4); ctx.fillRect(px + pw/2 - 7, py - 4, 4, 4); }
      // ボール(尾つき)
      balls.forEach(b=>{
        const fire = fx.fire > 0; b.trail.forEach((t, i)=>{ ctx.fillStyle = fire ? `rgba(255,${120 + i*8},40,${i/b.trail.length*.45})` : `rgba(255,233,168,${i/b.trail.length*.35})`; ctx.beginPath(); ctx.arc(t.x, t.y, BR*(.35 + i/b.trail.length*.55), 0, 7); ctx.fill(); });
        ctx.save(); ctx.shadowColor = fire ? '#ff6a1f' : '#ffe9a8'; ctx.shadowBlur = fire ? 16 : 9; ctx.fillStyle = fire ? '#ffb347' : '#ffe9a8'; ctx.beginPath(); ctx.arc(b.x, b.y, BR, 0, 7); ctx.fill(); ctx.restore();
      });
      // 火花・スコア
      parts.forEach(p=>{ ctx.globalAlpha = Math.max(0, p.life); ctx.fillStyle = p.col; ctx.fillRect(p.x, p.y, p.sz, p.sz); }); ctx.globalAlpha = 1;
      ctx.font = '800 11px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      pops.forEach(p=>{ ctx.globalAlpha = Math.max(0, p.t); ctx.fillStyle = p.col; ctx.fillText(p.text, p.x, p.y); }); ctx.globalAlpha = 1;
      if(flash > 0){ ctx.fillStyle = `rgba(255,255,255,${flash*.35})`; ctx.fillRect(0, 0, W, H); }
      if(bannerT > 0){ ctx.globalAlpha = Math.min(1, bannerT*2); ctx.font = '900 34px sans-serif'; ctx.fillStyle = '#ffe9a8'; ctx.shadowColor = '#ff8a1f'; ctx.shadowBlur = 16; ctx.fillText(banner, W/2, H*.46 - (1.4 - bannerT)*14); ctx.shadowBlur = 0; ctx.globalAlpha = 1; }
      ctx.restore();
    }
    function frame(ts){
      raf = requestAnimationFrame(frame);
      const dt = Math.min(40, ts - (last || ts)); last = ts;
      if(!over || balls.length) update(over ? Math.min(dt, 16) : dt);
      draw();
    }
    const move = (clientX)=>{ const r = cv.getBoundingClientRect(); px = clamp((clientX - r.left)/r.width*W, pw/2, W - pw/2); };
    cv.addEventListener('pointermove', e=> move(e.clientX));
    cv.addEventListener('pointerdown', e=>{ move(e.clientX); launch(); });
    const onKey = (e)=>{
      if(e.key === 'ArrowLeft' || e.key === 'a'){ px = clamp(px - 26, pw/2, W - pw/2); }
      else if(e.key === 'ArrowRight' || e.key === 'd'){ px = clamp(px + 26, pw/2, W - pw/2); }
      else if(e.code === 'Space' || e.key === 'ArrowUp'){ e.preventDefault(); launch(); }
    };
    window.addEventListener('keydown', onKey);
    build(); resetBall(); hud(); raf = requestAnimationFrame(frame);
    if(api.bot) api.bot({ k:{ W, H, PW0, PY, BR, BW, BH }, over:()=> over, launch, score:()=> score, bricks:()=> bricks, px:()=> px, pw:()=> pw,
      balls:()=> balls.map(b=> ({ x:b.x, y:b.y, vx:b.vx, vy:b.vy, launched: !b.stuck })), drops:()=> drops.map(d=> ({ x:d.x, y:d.y, vy:d.vy, t:d.t })), fire:()=> fx.fire > 0 });
    return ()=>{ cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
  }

  /* =====================================================================
     ③ ろうそくシモン — 光る順番をおぼえて、同じ順番でタップ
     ===================================================================== */
  function gameSimon(stage, api){
    const wrap = $('div','m2-wrap'), info = $('div','g-score','ラウンド 0'), msg = $('div','m2-simon-msg','ようい…'), grid = $('div','m2-simon');
    const PADS = [{ c:'#ff8a1f', f:262 }, { c:'#b14dff', f:330 }, { c:'#3ddc84', f:392 }, { c:'#ff4d9a', f:494 }];
    const els = PADS.map((p,i)=>{ const b = $('button','m2-pad', '🕯'); b.type = 'button'; b.style.setProperty('--c', p.c); b.dataset.i = i; grid.append(b); return b; });
    wrap.append(info, msg, grid); stage.append(wrap);
    let seq = [], idx = 0, accept = false, over = false, timers = [];
    const later = (fn, ms)=>{ const t = setTimeout(fn, ms); timers.push(t); return t; };
    function flash(i, ms){ els[i].classList.add('lit'); snd('note', PADS[i].f); later(()=> els[i].classList.remove('lit'), ms); }
    function round(){
      seq.push(rnd(4)); idx = 0; accept = false; info.textContent = `ラウンド ${seq.length - 1}`; msg.textContent = '👀 よく見て…';
      const gap = Math.max(260, 560 - seq.length*22);
      seq.forEach((n,k)=> later(()=> flash(n, gap*.7), 700 + k*gap));
      later(()=>{ accept = true; msg.textContent = '👆 あなたの番！'; }, 700 + seq.length*gap);
    }
    function tap(i){
      if(!accept || over) return;
      flash(i, 180);
      if(seq[idx] !== i){ over = true; accept = false; msg.textContent = '💥 まちがい！'; snd('gameover'); vib([30,30,60]); const done = seq.length - 1;
        later(()=> api.finish({ rating: clamp(done*8, 0, 100), score: done, better:'high', valid:true, text:`${done} ラウンド成功` }), 900); return; }
      idx++;
      if(idx >= seq.length){ accept = false; msg.textContent = '✨ せいかい！'; snd('coin'); later(round, 800); }
    }
    els.forEach(b=> b.addEventListener('pointerdown', e=>{ e.preventDefault(); tap(+b.dataset.i); }));
    later(round, 700);
    return ()=>{ timers.forEach(clearTimeout); };
  }

  /* =====================================================================
     ④ アイス反射神経 — 「いま！」で一瞬でタップ(5回の平均)
     ===================================================================== */
  function gameReflex(stage, api){
    const ROUNDS = 5;
    const wrap = $('div','m2-wrap'), info = $('div','g-score',`1 / ${ROUNDS} 回目`), pad = $('button','m2-reflex wait','<span class="rf-emo">🧊</span><span class="rf-txt">タップしてスタート</span>'), list = $('div','m2-rflist');
    pad.type = 'button'; wrap.append(info, pad, list); stage.append(wrap);
    const emo = pad.querySelector('.rf-emo'), txt = pad.querySelector('.rf-txt');
    let state = 'idle', t0 = 0, timer = 0, times = [], penalty = 0, round = 0;
    function set(cls, e, t){ pad.className = 'm2-reflex ' + cls; emo.textContent = e; txt.textContent = t; }
    function arm(){
      state = 'wait'; set('wait', '🌑', 'まだ…… 光るまで待って'); info.textContent = `${round + 1} / ${ROUNDS} 回目`;
      timer = setTimeout(()=>{ state = 'go'; t0 = performance.now(); set('go', '⚡', 'いま！！'); snd('pop'); }, 1300 + Math.random()*2800);
    }
    pad.addEventListener('pointerdown', e=>{
      e.preventDefault();
      if(state === 'idle'){ arm(); return; }
      if(state === 'wait'){ clearTimeout(timer); penalty += 150; snd('bad'); state = 'idle'; set('early', '⚠', 'はやすぎ！(ペナルティ +150ms) タップでやりなおし'); return; }
      if(state === 'go'){
        const ms = Math.round(performance.now() - t0) + penalty; penalty = 0; times.push(ms); round++; snd('coin');
        list.innerHTML = times.map((t,i)=>`<span>${i+1}回目 <b>${t}ms</b></span>`).join('');
        if(round >= ROUNDS){ state = 'done'; const avg = Math.round(times.reduce((a,b)=>a+b, 0)/ROUNDS); set('wait', '🏁', `平均 ${avg}ms`);
          setTimeout(()=> api.finish({ rating: clamp(Math.round((500 - avg)/3), 0, 100), score: avg, better:'low', valid:true, text:`平均 ${avg}ms` }), 800); return; }
        state = 'idle'; set('wait', '✅', `${ms}ms！ タップで次へ`);
      }
    });
    return ()=>{ clearTimeout(timer); };
  }

  /* =====================================================================
     ⑤ スノーフレークキャッチ — 落ちてくる雪のかけらをカゴで受けよう(🔥はダメ)
     ===================================================================== */
  function gameCatch(stage, api){
    const W = 320, H = 440, BWID = 64, BY = 396, TIME = 30;
    const wrap = $('div','m2-wrap'), info = $('div','g-score',''), { cv, ctx } = hiCanvas(W, H), hint = $('div','g-hint','ドラッグ / ←→ でカゴを動かす。❄を集めて🔥はよけよう');
    noScroll(cv); wrap.append(info, cv, hint); stage.append(wrap);
    const SP = { candy: emojiSprite('❄', 30), lolli: emojiSprite('⛄', 30), pump: emojiSprite('🌟', 32), skull: emojiSprite('🔥', 30), basket: emojiSprite('🧺', 52) };
    let x = W/2, items = [], score = 0, lives = 3, tLeft = TIME, spawnIn = .4, raf = 0, last = 0, over = false, elapsed = 0, floats = [];
    const hud = ()=>{ info.textContent = `❄ ${score} 点   ${'❤'.repeat(lives)}${'♡'.repeat(3-lives)}   ⏱ ${Math.ceil(tLeft)}`; };
    function spawn(){
      const r = Math.random(); let t = 'candy';
      if(r < .22) t = 'skull'; else if(r < .34) t = 'lolli'; else if(r < .40) t = 'pump';
      items.push({ t, x: 18 + rnd(W - 36), y: -20, v: 110 + Math.random()*70 + elapsed*3.2 });
    }
    function end(msg){
      if(over) return; over = true; snd(lives > 0 ? 'win' : 'gameover');
      setTimeout(()=> api.finish({ rating: clamp(Math.round(score/5), 0, 100), score, better:'high', valid:true, text:`${msg} ${score} 点` }), 700);
    }
    function frame(ts){
      raf = requestAnimationFrame(frame);
      const dt = Math.min(.05, (ts - (last || ts))/1000); last = ts;
      if(!over){
        tLeft -= dt; elapsed += dt; spawnIn -= dt;
        if(spawnIn <= 0){ spawn(); spawnIn = Math.max(.25, .62 - elapsed*.008) * (.7 + Math.random()*.6); }
        items.forEach(it=>{ it.y += it.v*dt; });
        items = items.filter(it=>{
          if(it.y > BY - 14 && it.y < BY + 22 && Math.abs(it.x - x) < BWID/2 + 6){
            if(it.t === 'skull'){ lives--; snd('bad'); vib(40); floats.push({ x:it.x, y:it.y, s:'💥', life:1 }); if(lives <= 0) end('🔥に当たった…'); }
            else { const p = it.t === 'pump' ? 50 : it.t === 'lolli' ? 30 : 10; score += p; snd('pop'); floats.push({ x:it.x, y:it.y, s:'+'+p, life:1 }); }
            hud(); return false;
          }
          return it.y < H + 20;
        });
        if(tLeft <= 0){ tLeft = 0; end('タイムアップ！'); }
        hud();
      }
      ctx.fillStyle = '#120a22'; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = 'rgba(255,255,255,.04)'; for(let i=0;i<10;i++) ctx.fillRect((i*37 + elapsed*6)%W, (i*53)%H, 2, 2);
      items.forEach(it=> ctx.drawImage(SP[it.t], it.x - 15, it.y - 15, 30, 30));
      ctx.drawImage(SP.basket, x - 26, BY - 8, 52, 52);
      floats = floats.filter(f=> f.life > 0);
      floats.forEach(f=>{ f.y -= 36*dt; f.life -= dt*1.6; ctx.globalAlpha = Math.max(0, f.life); ctx.fillStyle = '#ffd23d'; ctx.font = '800 15px sans-serif'; ctx.textAlign = 'center'; ctx.fillText(f.s, f.x, f.y); });
      ctx.globalAlpha = 1;
    }
    const move = (clientX)=>{ const r = cv.getBoundingClientRect(); x = clamp((clientX - r.left)/r.width*W, BWID/2, W - BWID/2); };
    cv.addEventListener('pointermove', e=> move(e.clientX)); cv.addEventListener('pointerdown', e=> move(e.clientX));
    const onKey = (e)=>{ if(e.key === 'ArrowLeft' || e.key === 'a') x = clamp(x - 30, BWID/2, W - BWID/2); else if(e.key === 'ArrowRight' || e.key === 'd') x = clamp(x + 30, BWID/2, W - BWID/2); };
    window.addEventListener('keydown', onKey);
    if(api.bot) api.bot({ k:{ W, BY, BWID }, over:()=> over, items:()=> items, x:()=> x });

    hud(); raf = requestAnimationFrame(frame);
    return ()=>{ cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
  }

  /* =====================================================================
     ⑥ ゆきゆき計算 — 30秒で、できるだけたくさん正解しよう
     ===================================================================== */
  function makeQuestion(n){
    // n = これまでの正解数。進むほど難しく
    let a, b, op, ans;
    const r = Math.random();
    if(n < 4 || r < .45){ op = '+'; a = 2 + rnd(8 + n*2); b = 2 + rnd(8 + n*2); ans = a + b; }
    else if(r < .75){ op = '−'; a = 6 + rnd(10 + n*2); b = 1 + rnd(a - 1); ans = a - b; }
    else { op = '×'; a = 2 + rnd(Math.min(9, 4 + Math.floor(n/3))); b = 2 + rnd(Math.min(9, 4 + Math.floor(n/3))); ans = a*b; }
    const opts = new Set([ans]);
    while(opts.size < 4){ const d = (1 + rnd(4)) * (Math.random() < .5 ? -1 : 1); const v = ans + d; if(v >= 0) opts.add(v); }
    return { text: `${a} ${op} ${b} = ?`, ans, options: shuffle([...opts]) };
  }
  function gameMath(stage, api){
    const TIME = 30;
    const wrap = $('div','m2-wrap'), info = $('div','g-score',''), q = $('div','m2-q',''), opts = $('div','m2-opts'), bar = $('div','m2-timebar','<i></i>');
    wrap.append(info, bar, q, opts); stage.append(wrap);
    let score = 0, tLeft = TIME, cur = null, over = false, iv = 0, miss = 0, lock = false;
    const hud = ()=>{ info.textContent = `➕ ${score} 問正解  ⏱ ${Math.ceil(tLeft)}`; bar.firstChild.style.width = (tLeft/TIME*100) + '%'; };
    function next(){
      cur = makeQuestion(score); q.textContent = cur.text; q.classList.remove('bad','good'); opts.innerHTML = '';
      cur.options.forEach(v=>{ const b = $('button','m2-opt', String(v)); b.type = 'button'; b.addEventListener('pointerdown', e=>{ e.preventDefault(); answer(v, b); }); opts.append(b); });
      lock = false;
    }
    function answer(v, b){
      if(over || lock) return; lock = true;
      if(v === cur.ans){ score++; snd('pop'); q.classList.add('good'); b.classList.add('ok'); }
      else { miss++; tLeft = Math.max(0, tLeft - 2); snd('bad'); q.classList.add('bad'); b.classList.add('ng'); vib(30); }
      hud(); setTimeout(()=>{ if(!over) next(); }, 180);
    }
    iv = setInterval(()=>{
      tLeft -= .1; hud();
      if(tLeft <= 0 && !over){ over = true; clearInterval(iv); snd('win');
        setTimeout(()=> api.finish({ rating: clamp(score*4, 0, 100), score, better:'high', valid:true, text:`${score} 問 正解(まちがい ${miss})` }), 500); }
    }, 100);
    hud(); next();
    return ()=>{ clearInterval(iv); };
  }

  /* =====================================================================
     ⑦ こおりの迷宮 — 迷路をぬけて出口へ(スワイプは曲がり角まで一気に進む)
     ===================================================================== */
  function genMaze(cells){
    // cells×cells の部屋 → (2*cells+1) の格子。1=壁 0=通路。穴掘り法(DFS)
    const N = cells*2 + 1, g = Array.from({length:N}, ()=> new Array(N).fill(1));
    const stack = [[1,1]]; g[1][1] = 0;
    while(stack.length){
      const [cx, cy] = stack[stack.length-1];
      const ns = shuffle([[2,0],[-2,0],[0,2],[0,-2]]).map(([dx,dy])=>[cx+dx, cy+dy, dx, dy]).filter(([x,y])=> x > 0 && y > 0 && x < N-1 && y < N-1 && g[y][x] === 1);
      if(!ns.length){ stack.pop(); continue; }
      const [nx, ny, dx, dy] = ns[0]; g[cy + dy/2][cx + dx/2] = 0; g[ny][nx] = 0; stack.push([nx, ny]);
    }
    return g;
  }
  function gameMaze(stage, api){
    const CELLS = 10, N = CELLS*2 + 1, S = 16, SIZE = N*S;
    const wrap = $('div','m2-wrap'), info = $('div','g-score','⏱ 0 秒'), { cv, ctx } = hiCanvas(SIZE, SIZE, 'm2-canvas sq');
    const pad = $('div','dpad', `<button type="button" data-d="up" class="up">▲</button><button type="button" data-d="left" class="left">◀</button><button type="button" data-d="right" class="right">▶</button><button type="button" data-d="down" class="down">▼</button>`);
    const hint = $('div','g-hint','スワイプ / 矢印 / ボタンで進む(曲がり角まで一気に進みます)'); noScroll(cv);
    wrap.append(info, cv, hint, pad); stage.append(wrap);
    const g = genMaze(CELLS), px0 = 1, EX = N-2, EY = N-2;
    const SPR = { me: emojiSprite('🐧', S+2), exit: emojiSprite('🚪', S+2) };
    let px = px0, py = 1, t0 = 0, iv = 0, over = false; const seen = new Set(['1,1']);
    const open = (x, y)=> x >= 0 && y >= 0 && x < N && y < N && g[y][x] === 0;
    function draw(){
      ctx.fillStyle = '#120a22'; ctx.fillRect(0, 0, SIZE, SIZE);
      for(let y=0;y<N;y++) for(let x=0;x<N;x++){
        if(g[y][x]){ ctx.fillStyle = (x+y)%2 ? '#3a2466' : '#43296f'; ctx.fillRect(x*S, y*S, S, S); }
        else if(seen.has(x+','+y)){ ctx.fillStyle = 'rgba(255,138,31,.16)'; ctx.fillRect(x*S, y*S, S, S); }
      }
      ctx.drawImage(SPR.exit, EX*S - 1, EY*S - 1, S+2, S+2); ctx.drawImage(SPR.me, px*S - 1, py*S - 1, S+2, S+2);
    }
    function go(dx, dy){
      if(over) return;
      if(!t0){ t0 = performance.now(); iv = setInterval(()=>{ info.textContent = `⏱ ${Math.floor((performance.now() - t0)/1000)} 秒`; }, 250); }
      let moved = 0;
      while(open(px + dx, py + dy)){
        px += dx; py += dy; moved++; seen.add(px + ',' + py);
        if(px === EX && py === EY) break;
        const exits = [[1,0],[-1,0],[0,1],[0,-1]].filter(([a,b])=> !(a === -dx && b === -dy) && open(px + a, py + b)).length;
        if(exits !== 1) break;          // 分かれ道か行き止まり → そこで止まる(まっすぐ進めなくなったら次のループで止まる)
      }
      if(moved) snd('tick');
      draw();
      if(px === EX && py === EY){
        over = true; clearInterval(iv); const ms = Math.round(performance.now() - t0), sec = ms/1000; snd('win');          // 最低秒数は設けない(0.00秒でも、そのまま記録)
        setTimeout(()=> api.finish({ rating: clamp(Math.round(110 - sec*1.8), 30, 100), score: ms, better:'low', valid:true, text:`脱出！ ${sec.toFixed(2)} 秒` }), 500);
      }
    }
    const map = { ArrowUp:[0,-1], ArrowDown:[0,1], ArrowLeft:[-1,0], ArrowRight:[1,0], w:[0,-1], s:[0,1], a:[-1,0], d:[1,0] };
    const onKey = (e)=>{ const m = map[e.key]; if(m){ e.preventDefault(); go(m[0], m[1]); } };
    window.addEventListener('keydown', onKey);
    pad.addEventListener('pointerdown', e=>{ const b = e.target.closest('button'); if(!b) return; e.preventDefault(); const m = { up:[0,-1], down:[0,1], left:[-1,0], right:[1,0] }[b.dataset.d]; go(m[0], m[1]); });
    let sx = 0, sy = 0;
    cv.addEventListener('pointerdown', e=>{ sx = e.clientX; sy = e.clientY; });
    cv.addEventListener('pointerup', e=>{ const dx = e.clientX - sx, dy = e.clientY - sy; if(Math.max(Math.abs(dx), Math.abs(dy)) < 14) return; if(Math.abs(dx) > Math.abs(dy)) go(dx > 0 ? 1 : -1, 0); else go(0, dy > 0 ? 1 : -1); });
    if(api.bot) api.bot({ grid:()=> g, pos:()=> [px, py], exit:[EX, EY], go, over:()=> over });
    draw();
    return ()=>{ clearInterval(iv); window.removeEventListener('keydown', onKey); };
  }

  /* =====================================================================
     ⑧ ゆきスライドパズル — 3×3、少ない手数で並べよう
     ===================================================================== */
  const SLIDE_EMO = ['❄','⛄','🐧','🧊','⛷','🍪','🕯','🧣'];
  function slideShuffle(){
    // 解ける盤面だけを作る: 完成形から、空きマスを何回かランダムに動かす
    const b = [1,2,3,4,5,6,7,8,0]; let blank = 8, prev = -1;
    const nb = (i)=>{ const r = Math.floor(i/3), c = i%3, o = []; if(r>0) o.push(i-3); if(r<2) o.push(i+3); if(c>0) o.push(i-1); if(c<2) o.push(i+1); return o; };
    for(let k=0;k<140;k++){
      const c = nb(blank).filter(x=> x !== prev); const t = pick(c);
      b[blank] = b[t]; b[t] = 0; prev = blank; blank = t;
    }
    return b;
  }
  const slideSolved = (b)=> b.every((v,i)=> v === (i === 8 ? 0 : i+1));
  function gameSlide(stage, api){
    const wrap = $('div','m2-wrap'), info = $('div','g-score','手数 0'), grid = $('div','m2-slide'), hint = $('div','g-hint','となりの空きマスにタップで動かす。1〜8の順に並べよう');
    wrap.append(info, grid, hint); stage.append(wrap);
    let b = slideShuffle(); while(slideSolved(b)) b = slideShuffle();
    let moves = 0, over = false;
    function paint(){
      grid.innerHTML = '';
      b.forEach((v,i)=>{
        const t = $('button','m2-tile' + (v ? '' : ' blank') + (v && v === i+1 ? ' right' : ''), v ? `<span class="e">${SLIDE_EMO[v-1]}</span><span class="n">${v}</span>` : ''); t.type = 'button';
        if(v) t.addEventListener('pointerdown', e=>{ e.preventDefault(); tap(i); });
        grid.append(t);
      });
      info.textContent = `手数 ${moves}`;
    }
    function tap(i){
      if(over) return; const z = b.indexOf(0), r = Math.floor(i/3), c = i%3, zr = Math.floor(z/3), zc = z%3;
      if(Math.abs(r - zr) + Math.abs(c - zc) !== 1) return;
      b[z] = b[i]; b[i] = 0; moves++; snd('tick'); paint();
      if(slideSolved(b)){ over = true; snd('win'); setTimeout(()=> api.finish({ rating: clamp(Math.round(130 - moves*1.5), 30, 100), score: moves, better:'low', valid:true, text:`${moves} 手でクリア！` }), 600); }
    }
    paint();
    return ()=>{};
  }

  /* =====================================================================
     ⑨ ともしびライツアウト — 全部のろうそくを消そう(押すと上下左右も反転)
     ===================================================================== */
  function lightsGen(){
    let g, presses;
    do{
      g = new Array(25).fill(false); presses = 6 + rnd(5);
      const cells = shuffle([...Array(25).keys()]).slice(0, presses);
      cells.forEach(i=> lightsToggle(g, i));
    } while(g.filter(Boolean).length < 5);
    return { g, par: presses };
  }
  function lightsToggle(g, i){
    const r = Math.floor(i/5), c = i%5;
    [[0,0],[1,0],[-1,0],[0,1],[0,-1]].forEach(([dr,dc])=>{ const rr = r+dr, cc = c+dc; if(rr>=0 && rr<5 && cc>=0 && cc<5) g[rr*5+cc] = !g[rr*5+cc]; });
  }
  function gameLights(stage, api){
    const wrap = $('div','m2-wrap'), info = $('div','g-score','手数 0'), grid = $('div','m2-lights'), hint = $('div','g-hint','タップすると、そのろうそくと上下左右が反転。全部消せばクリア！');
    wrap.append(info, grid, hint); stage.append(wrap);
    const { g, par } = lightsGen(); let moves = 0, over = false;
    const cells = [];
    for(let i=0;i<25;i++){ const b = $('button','m2-light','<span>🕯</span>'); b.type = 'button'; b.addEventListener('pointerdown', e=>{ e.preventDefault(); tap(i); }); grid.append(b); cells.push(b); }
    function paint(){ cells.forEach((b,i)=> b.classList.toggle('on', g[i])); info.textContent = `手数 ${moves}   🔥 ${g.filter(Boolean).length}`; }
    function tap(i){
      if(over) return; lightsToggle(g, i); moves++; snd('tick'); paint();
      if(!g.some(Boolean)){ over = true; snd('win'); setTimeout(()=> api.finish({ rating: clamp(Math.round(100 - Math.max(0, moves - par)*6), 30, 100), score: moves, better:'low', valid:true, text:`${moves} 手で全部消した！` }), 600); }
    }
    paint();
    return ()=>{};
  }

  /* =====================================================================
     ⑩ ナンバータッチ — 1〜16を、順番にできるだけ速くタップ
     ===================================================================== */
  function gameNumTouch(stage, api){
    const wrap = $('div','m2-wrap'), info = $('div','g-score','次は 1'), grid = $('div','m2-num'), hint = $('div','g-hint','1から16まで順番にタップ！まちがえると +0.5秒');
    wrap.append(info, grid, hint); stage.append(wrap);
    const nums = shuffle([...Array(16).keys()].map(n=>n+1)); let next = 1, t0 = 0, pen = 0, iv = 0, over = false;
    const btns = nums.map(n=>{ const b = $('button','m2-n', String(n)); b.type = 'button'; b.style.setProperty('--h', (n*22)%360); b.addEventListener('pointerdown', e=>{ e.preventDefault(); tap(n, b); }); grid.append(b); return b; });
    function tap(n, b){
      if(over) return;
      if(!t0){ t0 = performance.now(); iv = setInterval(()=>{ info.textContent = `次は ${Math.min(next,16)}   ⏱ ${((performance.now() - t0 + pen)/1000).toFixed(1)}`; }, 100); }
      if(n !== next){ pen += 500; snd('bad'); b.classList.add('ng'); setTimeout(()=> b.classList.remove('ng'), 220); return; }
      b.classList.add('done'); snd('tick'); next++;
      if(next > 16){
        over = true; clearInterval(iv); const ms = performance.now() - t0 + pen, ds = Math.round(ms), sec = ms/1000;          // 時間のクランプはしない snd('win');
        info.textContent = `⏱ ${sec.toFixed(1)} 秒`;
        setTimeout(()=> api.finish({ rating: clamp(Math.round(150 - sec*5), 20, 100), score: ds, better:'low', valid:true, text:`${sec.toFixed(1)} 秒でクリア！` }), 600);
      }
    }
    return ()=>{ clearInterval(iv); };
  }

  /* =====================================================================
     ⑪ いろいろモンスター — 文字の「色」をえらべ！(ストループ)
     ===================================================================== */
  const INKS = [{ n:'あか', c:'#ff4d4d' }, { n:'あお', c:'#4d8dff' }, { n:'みどり', c:'#3ddc84' }, { n:'きいろ', c:'#ffd23d' }];
  function gameStroop(stage, api){
    const TIME = 30;
    const wrap = $('div','m2-wrap'), info = $('div','g-score',''), bar = $('div','m2-timebar','<i></i>'), word = $('div','m2-word',''), opts = $('div','m2-inks'), hint = $('div','g-hint','文字が「何色で書かれているか」をえらぼう(読んだ文字ではなく、色！)');
    wrap.append(info, bar, word, opts, hint); stage.append(wrap);
    let score = 0, miss = 0, tLeft = TIME, iv = 0, over = false, cur = null, lock = false;
    INKS.forEach((k,i)=>{ const b = $('button','m2-ink', k.n); b.type = 'button'; b.style.background = k.c; b.addEventListener('pointerdown', e=>{ e.preventDefault(); answer(i); }); opts.append(b); });
    const hud = ()=>{ info.textContent = `🎨 ${score} 問正解  ⏱ ${Math.ceil(tLeft)}`; bar.firstChild.style.width = (tLeft/TIME*100) + '%'; };
    function next(){
      const w = rnd(4); let ink = rnd(4); if(Math.random() < .75) while(ink === w) ink = rnd(4);
      cur = { w, ink }; word.textContent = INKS[w].n; word.style.color = INKS[ink].c; lock = false;
    }
    function answer(i){
      if(over || lock) return; lock = true;
      if(i === cur.ink){ score++; snd('pop'); } else { miss++; tLeft = Math.max(0, tLeft - 2); snd('bad'); vib(30); word.classList.add('ng'); setTimeout(()=> word.classList.remove('ng'), 200); }
      hud(); setTimeout(()=>{ if(!over) next(); }, 120);
    }
    iv = setInterval(()=>{
      tLeft -= .1; hud();
      if(tLeft <= 0 && !over){ over = true; clearInterval(iv); snd('win'); setTimeout(()=> api.finish({ rating: clamp(score*4, 0, 100), score, better:'high', valid:true, text:`${score} 問 正解(まちがい ${miss})` }), 500); }
    }, 100);
    hud(); next();
    return ()=>{ clearInterval(iv); };
  }

  /* =====================================================================
     ⑫ アイス・タワー — ブロックをぴったり積み上げよう
     ===================================================================== */
  function gameStack(stage, api){
    const W = 280, H = 440, BH = 22, MAXW = 150;
    const wrap = $('div','m2-wrap'), info = $('div','g-score','🏰 0 段'), { cv, ctx } = hiCanvas(W, H), hint = $('div','g-hint','タップでブロックを置く。ずれた部分は切り落とされるよ');
    noScroll(cv); wrap.append(info, cv, hint); stage.append(wrap);
    let tower = [{ x: (W - MAXW)/2, w: MAXW }], cur = { x: 0, w: MAXW, dir: 1 }, speed = 2.2, score = 0, over = false, raf = 0, last = 0, streak = 0, cam = 0, camT = 0, falling = [];
    const hue = (i)=> (i*23 + 20) % 360;
    function place(){
      if(over) return;
      const top = tower[tower.length-1], l = Math.max(cur.x, top.x), r = Math.min(cur.x + cur.w, top.x + top.w), ov = r - l;
      if(ov <= 0){ falling.push({ x:cur.x, w:cur.w, y:(tower.length)*BH, vy:0, h:hue(tower.length) }); over = true; snd('gameover'); vib([30,30,60]); cv.classList.add('shake');
        setTimeout(()=> api.finish({ rating: clamp(score*4, 0, 100), score, better:'high', valid:true, text:`${score} 段 積んだ` }), 900); return; }
      let nx = l, nw = ov;
      if(Math.abs(cur.x - top.x) < 4){ nx = top.x; nw = top.w; streak++; snd('win'); if(streak >= 3){ nw = Math.min(MAXW, nw + 6); nx = Math.max(0, nx - 3); } }
      else { streak = 0; snd('place'); const cutL = l - cur.x, cutR = (cur.x + cur.w) - r; if(cutL > 0) falling.push({ x:cur.x, w:cutL, y:tower.length*BH, vy:0, h:hue(tower.length) }); if(cutR > 0) falling.push({ x:r, w:cutR, y:tower.length*BH, vy:0, h:hue(tower.length) }); }
      tower.push({ x: nx, w: nw }); score++; info.textContent = `🏰 ${score} 段`;
      speed = Math.min(6.5, 2.2 + score*.09); camT = Math.max(0, (tower.length - 9)*BH);
      cur = { x: cur.dir > 0 ? W - nw : 0, w: nw, dir: -cur.dir };
    }
    function frame(ts){
      raf = requestAnimationFrame(frame);
      const dt = Math.min(40, ts - (last || ts)); last = ts; const k = dt/16.667;
      if(!over){ cur.x += cur.dir*speed*k; if(cur.x < 0){ cur.x = 0; cur.dir = 1; } else if(cur.x + cur.w > W){ cur.x = W - cur.w; cur.dir = -1; } }
      cam += (camT - cam)*.12;
      falling.forEach(f=>{ f.vy += .6*k; f.y -= f.vy*k; });
      ctx.fillStyle = '#120a22'; ctx.fillRect(0, 0, W, H);
      const g = ctx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, 'rgba(120,60,200,.25)'); g.addColorStop(1, 'rgba(255,120,30,.18)'); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#ffe9a8'; ctx.beginPath(); ctx.arc(230, 60, 20, 0, 7); ctx.fill();
      const yOf = (i)=> H - 20 - (i+1)*BH + cam;
      tower.forEach((b,i)=>{ ctx.fillStyle = `hsl(${hue(i)} 65% 55%)`; ctx.fillRect(b.x, yOf(i), b.w, BH - 2); ctx.fillStyle = 'rgba(255,255,255,.2)'; ctx.fillRect(b.x, yOf(i), b.w, 4); });
      if(!over){ const i = tower.length; ctx.fillStyle = `hsl(${hue(i)} 70% 62%)`; ctx.fillRect(cur.x, yOf(i), cur.w, BH - 2); }
      falling.forEach(f=>{ ctx.fillStyle = `hsl(${f.h} 50% 45%)`; ctx.fillRect(f.x, H - 20 - (f.y/BH + 1)*BH + cam, f.w, BH - 2); });
      falling = falling.filter(f=> f.vy < 25);
    }
    cv.addEventListener('pointerdown', e=>{ e.preventDefault(); place(); });
    if(api.bot) api.bot({ over:()=> over, cur:()=> cur, top:()=> tower[tower.length-1], place, score:()=> score, speed:()=> speed });
    const onKey = (e)=>{ if(e.code === 'Space' || e.key === 'ArrowDown'){ e.preventDefault(); place(); } };
    window.addEventListener('keydown', onKey);
    raf = requestAnimationFrame(frame);
    return ()=>{ cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
  }

  /* ---------- 登録 ---------- */
  const NEW = [
    { id:'dino',     emoji:'🦖', name:'ウィンター・ラン',     desc:'ジャンプ＆しゃがみで障害物をよけて走れ！', unit:'点',     better:'high', genre:'action', start:gameDino },
    { id:'breakout', emoji:'🧱', name:'アイスブロック崩し',   desc:'ボールを打ち返して全部こわそう',           unit:'点',     better:'high', genre:'action', start:gameBreakout },
    { id:'catch',    emoji:'🧺', name:'スノーフレークキャッチ', desc:'雪のかけらをキャッチ！🔥はよけて',             unit:'点',     better:'high', genre:'action', start:gameCatch },
    { id:'stack',    emoji:'🏰', name:'アイス・タワー',       desc:'ぴったり積んで、氷の塔を高く！',           unit:'段',     better:'high', genre:'action', start:gameStack },
    { id:'maze',     emoji:'🌀', name:'こおりの迷宮',           desc:'迷路を最速で脱出しよう',                   unit:'ms',     better:'low',  genre:'puzzle', start:gameMaze, fmt:(n)=> (n/1000).toFixed(2) + '秒' },
    { id:'slide',    emoji:'🧩', name:'ゆきスライド',         desc:'少ない手数で1〜8を並べよう',               unit:'手',     better:'low',  genre:'puzzle', start:gameSlide },
    { id:'lights',   emoji:'💡', name:'ともしびライツアウト', desc:'ろうそくを全部消せ！',                     unit:'手',     better:'low',  genre:'puzzle', start:gameLights },
    { id:'reflex',   emoji:'⚡', name:'アイス反射神経',       desc:'「いま！」で即タップ。5回の平均',           unit:'ms',     better:'low',  genre:'reflex', start:gameReflex, fmt:(n)=> n + 'ms' },
    { id:'numtouch', emoji:'🔢', name:'ナンバータッチ',       desc:'1〜16を順番にすばやくタップ',               unit:'ms',  better:'low',  genre:'reflex', start:gameNumTouch, fmt:(n)=> (n/1000).toFixed(2) + '秒' },
    { id:'stroop',   emoji:'🎨', name:'いろいろモンスター',   desc:'文字の「色」をえらべ！30秒',               unit:'問',     better:'high', genre:'reflex', start:gameStroop },
    { id:'simon',    emoji:'🕯', name:'ろうそくシモン',       desc:'光る順番をおぼえて、同じ順にタップ',       unit:'ラウンド', better:'high', genre:'brain', start:gameSimon },
    { id:'math',     emoji:'➕', name:'ゆきゆき計算',           desc:'30秒で何問とけるかな？',                   unit:'問',     better:'high', genre:'brain',  start:gameMath }
  ];
  NEW.forEach(g=> window.CBMini.register({ ...g, isNew:true }));
  window.CBMini._t2 = { genMaze, slideShuffle, slideSolved, lightsGen, lightsToggle, makeQuestion };
})();


/* =====================================================================
   ▼ パート3: ミニゲーム追加 8本(旧 minigames3.js をここに統合) — 上のパート(ゲームの土台 + 18本)の後に実行される
   ===================================================================== */
/* =====================================================================
   🕹 ミニゲーム追加 v3.9(ハロウィン パート3)— 8本
   おばけ10秒れんだ / ぴったりストップ / ぴったり5秒 / ちがうのはどれ？
   おばけ仕分け / ハイ＆ロー / おばけじゃんけん / かぼちゃ数え

   足し方は README の「ミニゲーム追加の手順」と同じ:
     ① backend/minigames.py の GAMES に範囲を足す  ② ここの NEW3 に { id, emoji, name, desc, unit, better, genre, start } を足す
     ③ スタンプラリー用に backend/halloween.py の C.MINI_GAME_IDS にも足す
   終わったら api.finish({ rating:0〜100, score, better, valid:true, text })
   ===================================================================== */
(function(){
  'use strict';
  if(!window.CBMini || !window.CBMini.register) return;      // minigames.js が先に読み込まれている必要がある
  const CB = ()=> window.CB || {};
  const $ = (tag, cls, html)=>{ const e = document.createElement(tag); if(cls) e.className = cls; if(html != null) e.innerHTML = html; return e; };
  const snd = (n, a)=>{ try{ CB().sound && CB().sound(n, a); }catch(e){} };
  const vib = (p)=>{ try{ CB().vibrate && CB().vibrate(p); }catch(e){} };
  const clamp = (v, a, b)=> Math.min(b, Math.max(a, v));
  const rnd = (n)=> Math.floor(Math.random() * n);
  const pick = (arr)=> arr[rnd(arr.length)];
  const shuffle = (a)=>{ a = a.slice(); for(let i = a.length - 1; i > 0; i--){ const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const press = (el, fn)=> el.addEventListener('pointerdown', (e)=>{ e.preventDefault(); fn(e); });

  /* ---------- 1) おばけ10秒れんだ ---------- */
  function gameTapSpeed(stage, api){
    const TIME = 10;
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', '⛄ 0 回'), bar = $('div', 'm2-timebar', '<i></i>');
    const btn = $('button', 'm3-bigtap', '<span>⛄</span><small>タップではじめる！</small>'); btn.type = 'button';
    wrap.append(info, bar, btn); stage.append(wrap);
    let n = 0, started = false, t0 = 0, iv = 0, over = false;
    const left = ()=> started ? Math.max(0, TIME - (performance.now() - t0) / 1000) : TIME;
    const hud = ()=>{ const l = left(); info.textContent = `⛄ ${n} 回  ⏱ ${l.toFixed(1)}`; bar.firstChild.style.width = (l / TIME * 100) + '%'; };
    function end(){
      if(over) return; over = true; clearInterval(iv); snd('win');
      setTimeout(()=> api.finish({ rating: clamp(Math.round(n / 70 * 100), 0, 100), score: n, better: 'high', valid: true, text: `10秒で ${n} 回！(1秒に ${(n / 10).toFixed(1)} 回)` }), 400);
    }
    press(btn, ()=>{
      if(over) return;
      if(started && performance.now() - t0 >= TIME * 1000){ end(); return; }
      if(!started){ started = true; t0 = performance.now(); iv = setInterval(()=>{ hud(); if(left() <= 0) end(); }, 50); btn.querySelector('small').textContent = 'れんだ！！'; }
      n++; btn.classList.add('hit'); setTimeout(()=> btn.classList.remove('hit'), 60);
      if(n % 5 === 0) snd('tick'); hud();
    });
    btn.addEventListener('keydown', (e)=>{ if((e.key === ' ' || e.key === 'Enter') && !e.repeat){ e.preventDefault(); btn.dispatchEvent(new Event('pointerdown')); } });   // パソコンのキー連打(スペース/Enter)も数える
    hud();
    return ()=>{ over = true; clearInterval(iv); };
  }

  /* ---------- 2) ぴったりストップ ---------- */
  function gameTiming(stage, api){
    const ROUNDS = 5;
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', ''), track = $('div', 'm3-track', '<i class="m3-zone"></i><b class="m3-mark"></b>');
    const msg = $('div', 'm3-msg', 'マークが真ん中に来たら、ストップ！'), btn = $('button', 'primary-btn m3-stop', '🛑 ストップ！'); btn.type = 'button';
    wrap.append(info, track, msg, btn); stage.append(wrap);
    const mark = track.querySelector('.m3-mark');
    let round = 1, total = 0, speed = 0.9, t0 = performance.now(), raf = 0, stopped = false, over = false;
    const pos = (t)=>{ const p = ((t - t0) / 1000 * speed) % 2; return p <= 1 ? p : 2 - p; };
    const hud = ()=>{ info.textContent = `🎯 ${round} / ${ROUNDS} 回目   合計 ${total} 点`; };
    function frame(t){ if(over) return; mark.style.left = (pos(t) * 100) + '%'; raf = requestAnimationFrame(frame); }
    function stop(){
      if(over || stopped) return; stopped = true;
      const p = pos(performance.now()), pts = clamp(Math.round(100 - Math.abs(p - 0.5) * 400), 0, 100);
      total += pts; cancelAnimationFrame(raf); mark.style.left = (p * 100) + '%';
      msg.textContent = pts >= 95 ? `🎉 パーフェクト！ +${pts}` : pts >= 70 ? `👏 いいね！ +${pts}` : `+${pts}`; snd(pts >= 70 ? 'pop' : 'bad'); vib(pts >= 95 ? [20, 30, 20] : 15); hud();
      setTimeout(()=>{
        if(over) return;
        if(round >= ROUNDS){ over = true; snd('win'); api.finish({ rating: clamp(Math.round(total / 5), 0, 100), score: total, better: 'high', valid: true, text: `合計 ${total} 点 / 500点` }); return; }
        round++; speed *= 1.18; stopped = false; t0 = performance.now(); msg.textContent = 'つぎは、もっと速いよ！'; hud(); raf = requestAnimationFrame(frame);
      }, 800);
    }
    press(btn, stop); press(track, stop);
    hud(); raf = requestAnimationFrame(frame);
    return ()=>{ over = true; cancelAnimationFrame(raf); };
  }

  /* ---------- 3) ぴったり5秒 ---------- */
  function gameHold(stage, api){
    const TRIES = 3, TARGET = 5000;
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', ''), disp = $('div', 'm3-clock', '0.00'), msg = $('div', 'm3-msg', '');
    const btn = $('button', 'm3-bigtap hold', '<span>⏳</span><small>押しているあいだ、数えよう</small>'); btn.type = 'button';
    const hint = $('div', 'g-hint', '押している間だけ時間が進みます。最初の1秒だけ数字が見えて、そのあと隠れます。ちょうど 5.00 秒で離そう！');
    wrap.append(info, disp, btn, msg, hint); stage.append(wrap);
    let tryNo = 1, errs = [], down = 0, raf = 0, over = false, locked = false;
    const hud = ()=>{ info.textContent = `⏳ ${tryNo} / ${TRIES} 回目` + (errs.length ? `   ズレ ${errs.map(e=> e + 'ms').join(' / ')}` : ''); };
    function tick(){
      if(!down) return;
      const el = performance.now() - down;
      disp.textContent = el < 1000 ? (el / 1000).toFixed(2) : '?.??';
      if(el >= 10000){ release(); return; }
      raf = requestAnimationFrame(tick);
    }
    function start(){ if(over || locked || down) return; down = performance.now(); btn.classList.add('hit'); snd('tick'); raf = requestAnimationFrame(tick); }
    function release(){
      if(!down) return;
      const held = Math.min(10000, performance.now() - down); down = 0; cancelAnimationFrame(raf); btn.classList.remove('hit');
      const err = Math.min(5000, Math.round(Math.abs(held - TARGET)));
      errs.push(err); disp.textContent = (held / 1000).toFixed(2); locked = true; hud();
      msg.textContent = err <= 50 ? `🎉 ほぼピッタリ！ ズレ ${err}ms` : `ズレ ${err}ms(${held < TARGET ? '早い' : '遅い'})`; snd(err <= 150 ? 'pop' : 'bad');
      setTimeout(()=>{
        if(over) return;
        if(errs.length >= TRIES){
          over = true; const avg = Math.round(errs.reduce((a, b)=> a + b, 0) / errs.length); snd('win');
          api.finish({ rating: clamp(Math.round(100 - avg / 10), 0, 100), score: avg, better: 'low', valid: true, text: `3回の平均ズレ ${avg}ms` }); return;
        }
        tryNo++; locked = false; disp.textContent = '0.00'; msg.textContent = ''; hud();
      }, 1100);
    }
    press(btn, start);
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev=> btn.addEventListener(ev, release));
    hud();
    return ()=>{ over = true; cancelAnimationFrame(raf); };
  }

  /* ---------- 4) ちがうのはどれ？ ---------- */
  const PAIRS = [['❄', '✳️'], ['⛄', '☃️'], ['🍪', '🍘'], ['🧊', '🔷'], ['⛷', '🏂'], ['🌙', '🌛'], ['⭐', '🌟'], ['🍎', '🍅'], ['😀', '😃'], ['🐱', '🐈'], ['🔵', '🟦'], ['🟠', '🟧']];
  function gameOdd(stage, api){
    const TIME = 30;
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', ''), bar = $('div', 'm2-timebar', '<i></i>'), grid = $('div', 'm3-grid');
    wrap.append(info, bar, grid); stage.append(wrap);
    let score = 0, miss = 0, tLeft = TIME, over = false, iv = 0, lock = false;
    const hud = ()=>{ info.textContent = `🔎 ${score} 問正解  ⏱ ${Math.ceil(tLeft)}`; bar.firstChild.style.width = (tLeft / TIME * 100) + '%'; };
    function next(){
      const n = score < 5 ? 3 : score < 12 ? 4 : score < 22 ? 5 : 6, [a, b] = shuffle(pick(PAIRS)), odd = rnd(n * n);
      grid.style.gridTemplateColumns = `repeat(${n}, 1fr)`; grid.innerHTML = ''; lock = false;
      for(let i = 0; i < n * n; i++){
        const c = $('button', 'm3-cell', i === odd ? b : a); c.type = 'button'; c.style.fontSize = (n >= 5 ? 26 : 32) + 'px';
        press(c, ()=> answer(i === odd, c)); grid.append(c);
      }
    }
    function answer(ok, c){
      if(over || lock) return; lock = true;
      if(ok){ score++; snd('pop'); c.classList.add('ok'); } else { miss++; tLeft = Math.max(0, tLeft - 2); snd('bad'); vib(30); c.classList.add('ng'); }
      hud(); setTimeout(()=>{ if(!over) next(); }, 140);
    }
    iv = setInterval(()=>{
      tLeft -= .1; hud();
      if(tLeft <= 0 && !over){ over = true; clearInterval(iv); snd('win'); setTimeout(()=> api.finish({ rating: clamp(score * 5, 0, 100), score, better: 'high', valid: true, text: `${score} 問 正解(まちがい ${miss})` }), 500); }
    }, 100);
    hud(); next();
    return ()=>{ over = true; clearInterval(iv); };
  }

  /* ---------- 5) おばけ仕分け ---------- */
  const TREATS = ['☕', '🍲', '🔥', '🧣', '🧤', '🍜', '🫖'], TRICKS = ['🧊', '❄', '⛄', '🥶', '🏔', '🌨', '🍦'];   // TREATS=あったかい(右) / TRICKS=つめたい(左)
  function gameSort(stage, api){
    const TIME = 30;
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', ''), bar = $('div', 'm2-timebar', '<i></i>'), card = $('div', 'm3-card', '');
    const row = $('div', 'm3-two'), bTrick = $('button', 'm3-side trick', '🧊<small>つめたい</small>'), bTreat = $('button', 'm3-side treat', '☕<small>あったかい</small>');
    bTrick.type = bTreat.type = 'button'; row.append(bTrick, bTreat);
    wrap.append(info, bar, card, row, $('div', 'g-hint', 'あったかいものは右、つめたいものは左！ まちがえると −2秒')); stage.append(wrap);
    let score = 0, miss = 0, tLeft = TIME, over = false, iv = 0, cur = null;
    const hud = ()=>{ info.textContent = `☕ ${score} 問正解  ⏱ ${Math.ceil(tLeft)}`; bar.firstChild.style.width = (tLeft / TIME * 100) + '%'; };
    function next(){ const treat = Math.random() < .5; cur = { treat, e: pick(treat ? TREATS : TRICKS) }; card.textContent = cur.e; card.classList.remove('ok', 'ng'); }
    function answer(treat){
      if(over) return;
      if(treat === cur.treat){ score++; snd('pop'); card.classList.add('ok'); } else { miss++; tLeft = Math.max(0, tLeft - 2); snd('bad'); vib(30); card.classList.add('ng'); }
      hud(); setTimeout(()=>{ if(!over) next(); }, 90);
    }
    press(bTreat, ()=> answer(true)); press(bTrick, ()=> answer(false));
    iv = setInterval(()=>{
      tLeft -= .1; hud();
      if(tLeft <= 0 && !over){ over = true; clearInterval(iv); snd('win'); setTimeout(()=> api.finish({ rating: clamp(Math.round(score * 2.2), 0, 100), score, better: 'high', valid: true, text: `${score} 問 正解(まちがい ${miss})` }), 500); }
    }, 100);
    hud(); next();
    return ()=>{ over = true; clearInterval(iv); };
  }

  /* ---------- 6) ハイ＆ロー ---------- */
  function gameHighLow(stage, api){
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', ''), card = $('div', 'm3-card num', '');
    const row = $('div', 'm3-two'), bLow = $('button', 'm3-side', '⬇<small>もっと小さい</small>'), bHigh = $('button', 'm3-side', '⬆<small>もっと大きい</small>');
    const msg = $('div', 'm3-msg', '');
    bLow.type = bHigh.type = 'button'; row.append(bLow, bHigh);
    wrap.append(info, card, msg, row, $('div', 'g-hint', '次の数字(1〜13)は、いまより大きい？ 小さい？ 同じ数字ならひきわけ。連勝を伸ばそう！')); stage.append(wrap);
    let cur = 1 + rnd(13), streak = 0, over = false, lock = false;
    const show = ()=>{ card.textContent = cur; info.textContent = `🃏 ${streak} 連勝`; };
    function guess(high){
      if(over || lock) return; lock = true;
      const nx = 1 + rnd(13);
      card.textContent = nx;
      if(nx === cur){ msg.textContent = '😐 ひきわけ!'; snd('tick'); setTimeout(()=>{ msg.textContent = ''; lock = false; show(); }, 600); return; }
      if((nx > cur) === high){
        streak++; cur = nx; msg.textContent = '⭕ 正解！'; snd('pop');
        setTimeout(()=>{ msg.textContent = ''; lock = false; show(); }, 550);
      } else {
        over = true; msg.textContent = '❌ ざんねん…'; snd('bad'); vib(40); info.textContent = `🃏 ${streak} 連勝`;
        setTimeout(()=> api.finish({ rating: clamp(streak * 8, 0, 100), score: streak, better: 'high', valid: true, text: `${streak} 連勝` }), 900);
      }
    }
    press(bHigh, ()=> guess(true)); press(bLow, ()=> guess(false));
    show();
    return ()=>{ over = true; };
  }

  /* ---------- 7) おばけじゃんけん ---------- */
  function gameRps(stage, api){
    const H = ['✊', '✌️', '🖐'];       // 0=グー 1=チョキ 2=パー(i は (i+1)%3 に勝つ)
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', ''), cpu = $('div', 'm3-card', '⛄'), msg = $('div', 'm3-msg', 'ゆきだるまに勝ち続けよう！');
    const row = $('div', 'm3-three');
    H.forEach((h, i)=>{ const b = $('button', 'm3-hand', h); b.type = 'button'; press(b, ()=> play(i)); row.append(b); });
    wrap.append(info, cpu, msg, row); stage.append(wrap);
    let streak = 0, over = false, lock = false;
    const hud = ()=>{ info.textContent = `✌️ ${streak} 連勝`; };
    function play(me){
      if(over || lock) return; lock = true;
      const c = rnd(3); cpu.textContent = H[c];
      if(me === c){ msg.textContent = '😐 あいこ！'; snd('tick'); setTimeout(()=>{ lock = false; cpu.textContent = '⛄'; msg.textContent = 'もういちど！'; }, 600); return; }
      const win = ((me + 1) % 3) === c;           // グー(0)→チョキ(1)、チョキ(1)→パー(2)、パー(2)→グー(0) に勝つ
      if(win){
        streak++; msg.textContent = '⭕ かった！'; snd('pop'); hud();
        setTimeout(()=>{ lock = false; cpu.textContent = '⛄'; msg.textContent = 'つぎも勝とう！'; }, 650);
      } else {
        over = true; msg.textContent = '❌ まけた…'; snd('bad'); vib(40);
        setTimeout(()=> api.finish({ rating: clamp(streak * 8, 0, 100), score: streak, better: 'high', valid: true, text: `${streak} 連勝` }), 900);
      }
    }
    hud();
    return ()=>{ over = true; };
  }

  /* ---------- 8) かぼちゃ数え ---------- */
  function gamePump(stage, api){
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', ''), field = $('div', 'm3-field'), msg = $('div', 'm3-msg', ''), opts = $('div', 'm2-opts');
    wrap.append(info, field, msg, opts); stage.append(wrap);
    let level = 0, over = false, timer = 0, ans = 0, prevN = 0;
    const hud = ()=>{ info.textContent = `❄ ${level} 問クリア`; };
    function round(){
      opts.innerHTML = ''; msg.textContent = 'よーく見て…！'; field.innerHTML = '';
      // 個数は「問が進むほど多くなりやすい」だけで、毎回ばらばら(+1ずつ増えるような規則性は出さない)。直前と同じ数も出さない
      const lo = Math.min(16, 3 + Math.floor(level * 0.7)), hi = Math.min(20, lo + 2 + Math.floor(level / 3));
      let n; do{ n = lo + rnd(hi - lo + 1); }while(n === prevN && hi > lo);
      prevN = n;
      const cells = shuffle(Array.from({ length: 20 }, (_, i)=> i)).slice(0, n);
      ans = n;
      cells.forEach(ci=>{
        const e = $('span', 'm3-pump', '❄'); e.style.left = ((ci % 5) * 20 + 2 + rnd(6)) + '%'; e.style.top = (Math.floor(ci / 5) * 25 + 2 + rnd(8)) + '%'; field.append(e);
      });
      timer = setTimeout(()=>{
        if(over) return; field.innerHTML = '<div class="m3-q">❓</div>'; msg.textContent = 'いくつあった？';
        const set = new Set([ans]); while(set.size < 4){ const d = ans + (rnd(7) - 3); if(d >= 1) set.add(d); }
        shuffle([...set]).forEach(v=>{ const b = $('button', 'm2-opt', String(v)); b.type = 'button'; press(b, ()=> answer(v, b)); opts.append(b); });
      }, clamp(1500 - level * 40, 700, 1500));
    }
    function answer(v, b){
      if(over) return;
      opts.querySelectorAll('button').forEach(x=> x.disabled = true);
      if(v === ans){
        level++; hud(); snd('pop'); b.classList.add('ok'); msg.textContent = '⭕ 正解！';
        timer = setTimeout(round, 600);
      } else {
        over = true; b.classList.add('ng'); snd('bad'); vib(40); msg.textContent = `❌ 正解は ${ans} 個でした`;
        timer = setTimeout(()=> api.finish({ rating: clamp(level * 7, 0, 100), score: level, better: 'high', valid: true, text: `${level} 問クリア` }), 1100);
      }
    }
    hud(); round();
    return ()=>{ over = true; clearTimeout(timer); };
  }

  /* ---------- 登録 ---------- */
  const NEW3 = [
    { id:'tapspeed',  emoji:'⛄', name:'ゆきだるま10秒れんだ',   desc:'10秒でどれだけタップできる？',               unit:'回',   better:'high', genre:'reflex', start:gameTapSpeed },
    { id:'timing',    emoji:'🎯', name:'ぴったりストップ',   desc:'動くマークを真ん中でピタッと止めろ！',         unit:'点',   better:'high', genre:'reflex', start:gameTiming },
    { id:'holdexact', emoji:'⏳', name:'ぴったり5秒',        desc:'押して、ちょうど5秒で離そう(3回の平均のズレ)', unit:'ms',   better:'low',  genre:'reflex', start:gameHold, fmt:(n)=> n + 'ms' },
    { id:'oddone',    emoji:'🔎', name:'ちがうのはどれ？',   desc:'ほんの少しちがう1つを、30秒で見つけろ',        unit:'問',   better:'high', genre:'puzzle', start:gameOdd },
    { id:'sortg',     emoji:'☕', name:'あったか仕分け',     desc:'あったかい？ つめたい？ すばやく仕分け！30秒',     unit:'問',   better:'high', genre:'action', start:gameSort },
    { id:'highlow',   emoji:'🃏', name:'ハイ＆ロー',         desc:'次の数字は大きい？小さい？ 連勝をめざせ',      unit:'連勝', better:'high', genre:'brain',  start:gameHighLow },
    { id:'rps',       emoji:'✌️', name:'ゆきだるまじゃんけん', desc:'ゆきだるまに何連勝できるかな？',                   unit:'連勝', better:'high', genre:'brain',  start:gameRps },
    { id:'pumpcount', emoji:'❄', name:'ゆきの結晶数え',     desc:'一瞬だけ出る雪の結晶の数を当てよう',           unit:'問',   better:'high', genre:'brain',  start:gamePump }
  ];
  NEW3.forEach(g=> window.CBMini.register({ ...g, isNew: true }));
})();


/* =====================================================================
   ▼ パート4: ミニゲーム追加 5本(旧 minigames4.js をここに統合) — 合計31本
   ===================================================================== */
/* =====================================================================
   🕹 ミニゲーム追加 v4.0(ハロウィン パート3 拡張)— 5本
   コウモリよけ / ともしびメモリー / ガイコツ・ビート / かぼちゃふくらまし / もじならべ

   足し方は minigames.js(このファイルの「パート3」) と同じ:
     ① backend/minigames.py の GAMES に範囲を足す  ② ここの NEW4 に { id, emoji, name, desc, unit, better, genre, start } を足す
     ③ スタンプラリー用に backend/halloween.py の C.MINI_GAME_IDS にも足す
   終わったら api.finish({ rating:0〜100, score, better, valid:true, text })
   ===================================================================== */
(function(){
  'use strict';
  if(!window.CBMini || !window.CBMini.register) return;      // minigames.js が先に読み込まれている必要がある
  const CB = ()=> window.CB || {};
  const $ = (tag, cls, html)=>{ const e = document.createElement(tag); if(cls) e.className = cls; if(html != null) e.innerHTML = html; return e; };
  const snd = (n, a)=>{ try{ CB().sound && CB().sound(n, a); }catch(e){} };
  const vib = (p)=>{ try{ CB().vibrate && CB().vibrate(p); }catch(e){} };
  const clamp = (v, a, b)=> Math.min(b, Math.max(a, v));
  const rnd = (n)=> Math.floor(Math.random() * n);
  const shuffle = (a)=>{ a = a.slice(); for(let i = a.length - 1; i > 0; i--){ const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const press = (el, fn)=> el.addEventListener('pointerdown', (e)=>{ e.preventDefault(); fn(e); });

  /* ---------- 1) コウモリよけ ---------- */
  function gameBatDodge(stage, api){
    const W = 340, H = 300, LANES = 3, LW = W / LANES, LIVES = 3;
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', ''), field = $('div', 'm4-field');
    field.style.height = H + 'px';
    for(let i = 1; i < LANES; i++){ const l = $('i', 'm4-laneline'); l.style.left = (i * LW) + 'px'; field.append(l); }
    const me = $('div', 'm4-me', '🐧'); field.append(me);
    wrap.append(info, field, $('div', 'g-hint', '画面の左をタップで左へ、右をタップで右へ(キーボードの ← → もOK)。つららに3回ぶつかるまでに、何本よけられる？'));
    stage.append(wrap);
    let lane = 1, lives = LIVES, score = 0, bats = [], over = false, raf = 0, last = performance.now(), t0 = last, spawn = 0.6;
    const setMe = ()=>{ me.style.left = (lane * LW + LW / 2) + 'px'; };
    const hud = ()=>{ info.textContent = `🧊 よけた ${score} 本   ${'❤️'.repeat(lives)}${'🖤'.repeat(LIVES - lives)}`; };
    function move(d){ if(over) return; lane = clamp(lane + d, 0, LANES - 1); setMe(); snd('tick'); }
    function frame(t){
      if(over) return;
      const dt = Math.min(0.05, (t - last) / 1000); last = t;
      const el = (t - t0) / 1000, speed = 150 + el * 8;
      spawn -= dt;
      if(spawn <= 0){
        const ln = rnd(LANES), b = $('div', 'm4-bat', '🧊');
        b.style.left = (ln * LW + LW / 2) + 'px'; field.append(b);
        bats.push({ el: b, lane: ln, y: -30, k: 0.85 + Math.random() * 0.4 });
        spawn = Math.max(0.26, 0.85 - el * 0.011) * (0.7 + Math.random() * 0.6);
      }
      const keep = [];
      for(const b of bats){
        b.y += speed * dt * b.k; b.el.style.top = b.y + 'px';
        if(b.lane === lane && b.y > H - 64 && b.y < H - 14){
          b.el.remove(); lives--; hud(); snd('bad'); vib(60); field.classList.add('hurt'); setTimeout(()=> field.classList.remove('hurt'), 180);
          if(lives <= 0){ end(); return; }
        }else if(b.y > H + 10){ b.el.remove(); score++; hud(); if(score % 5 === 0) snd('point'); }
        else keep.push(b);
      }
      bats = keep; raf = requestAnimationFrame(frame);
    }
    function end(){
      if(over) return; over = true; cancelAnimationFrame(raf); snd('win');
      setTimeout(()=> api.finish({ rating: clamp(Math.round(score * 2.2), 0, 100), score, better: 'high', valid: true, text: `つららを ${score} 本 よけた！` }), 500);
    }
    press(field, (e)=>{ const r = field.getBoundingClientRect(); move(e.clientX < r.left + r.width / 2 ? -1 : 1); });
    const key = (e)=>{ if(e.key === 'ArrowLeft'){ e.preventDefault(); move(-1); } else if(e.key === 'ArrowRight'){ e.preventDefault(); move(1); } };
    document.addEventListener('keydown', key);
    setMe(); hud(); raf = requestAnimationFrame(frame);
    if(api.bot) api.bot({ k:{ H }, over:()=> over, lane:()=> lane, bats:()=> bats, move, score:()=> score,
      speed:()=> 150 + ((performance.now() - t0) / 1000) * 8 });
    return ()=>{ over = true; cancelAnimationFrame(raf); document.removeEventListener('keydown', key); };
  }

  /* ---------- 2) ともしびメモリー ---------- */
  function gameGlowMem(stage, api){
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', ''), grid = $('div', 'm3-grid'), msg = $('div', 'm3-msg', '');
    wrap.append(info, grid, msg, $('div', 'g-hint', '光ったともしびの場所を覚えて、全部タップ！ ラウンドが進むほど増えていきます。まちがえたら終わり。'));
    stage.append(wrap);
    let level = 1, size = 0, cells = [], targets = new Set(), picked = new Set(), phase = 'show', over = false; const timers = [];
    const later = (fn, ms)=>{ const t = setTimeout(fn, ms); timers.push(t); return t; };
    const hud = ()=>{ info.textContent = `🕯 ラウンド ${level}`; };
    function build(sz){
      size = sz; grid.innerHTML = ''; grid.style.gridTemplateColumns = `repeat(${sz}, 1fr)`; cells = [];
      for(let i = 0; i < sz * sz; i++){ const c = $('button', 'm3-cell', '🕯'); c.type = 'button'; c.style.opacity = '.35'; press(c, ()=> tap(i)); grid.append(c); cells.push(c); }
    }
    function reset(){ cells.forEach(c=>{ c.classList.remove('ok', 'ng', 'm4-lit'); c.style.opacity = '.35'; }); }
    function round(){
      const sz = level < 5 ? 3 : 4; if(sz !== size) build(sz); reset(); hud();
      const count = Math.min(sz * sz - 2, 2 + Math.floor((level + 1) / 2));
      targets = new Set(shuffle([...Array(sz * sz).keys()]).slice(0, count)); picked = new Set(); phase = 'show'; msg.textContent = '👀 覚えて…';
      later(()=>{ targets.forEach(i=>{ cells[i].classList.add('m4-lit'); cells[i].style.opacity = '1'; }); snd('note', 520); }, 500);
      later(()=>{ reset(); phase = 'input'; msg.textContent = `👆 ${count} か所、タップ！`; }, 500 + 700 + count * 220);
    }
    function tap(i){
      if(over || phase !== 'input' || picked.has(i)) return;
      if(targets.has(i)){
        picked.add(i); cells[i].classList.add('m4-lit', 'ok'); cells[i].style.opacity = '1'; snd('pop');
        if(picked.size === targets.size){ phase = 'wait'; msg.textContent = '✨ せいかい！'; snd('point'); level++; later(round, 800); }
      }else{
        phase = 'wait'; cells[i].classList.add('ng'); cells[i].style.opacity = '1'; snd('bad'); vib(60);
        targets.forEach(t=>{ if(!picked.has(t)){ cells[t].classList.add('m4-lit'); cells[t].style.opacity = '1'; } });
        msg.textContent = '💥 まちがい…'; over = true; const done = level - 1;
        later(()=> api.finish({ rating: clamp(done * 7, 0, 100), score: done, better: 'high', valid: true, text: `${done} ラウンド 成功` }), 1200);
      }
    }
    round();
    return ()=>{ over = true; timers.forEach(clearTimeout); };
  }

  /* ---------- 3) ガイコツ・ビート ---------- */
  function gameRhythm(stage, api){
    const LANES = 4, W = 340, H = 300, HIT = 262, SPEED = 250, GOOD = 0.2, PERFECT = 0.085, KEYS = ['d', 'f', 'j', 'k'];
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', ''), field = $('div', 'm4-field m4-rhythm'), msg = $('div', 'm3-msg', '雪の結晶が降ってきたら、ラインでタップ！');
    field.style.height = H + 'px'; field.style.width = W + 'px';
    const line = $('i', 'm4-hitline'); line.style.top = HIT + 'px'; field.append(line);
    const pads = $('div', 'm4-pads'), padEls = [];
    for(let i = 0; i < LANES; i++){ const p = $('button', 'm4-pad', `<span>${['🧊', '❄', '🧊', '❄'][i]}</span><small>${KEYS[i].toUpperCase()}</small>`); p.type = 'button'; pads.append(p); padEls.push(p); }
    wrap.append(info, field, pads, msg); stage.append(wrap);
    const notes = []; let tt = 1.4;
    for(let k = 0; k < 64; k++){ notes.push({ t: tt, lane: rnd(LANES), done: false, el: null }); if(k > 14 && Math.random() < 0.22) notes.push({ t: tt, lane: (notes[notes.length - 1].lane + 1 + rnd(LANES - 1)) % LANES, done: false, el: null }); tt += 0.42 + Math.random() * 0.1; }
    const endAt = tt + 0.8;
    let score = 0, combo = 0, best = 0, perfect = 0, over = false, raf = 0; const t0 = performance.now();
    const hud = ()=>{ info.textContent = `❄ ${score} 点   コンボ ${combo}`; };
    function judge(lane){
      if(over) return; const now = (performance.now() - t0) / 1000;
      padEls[lane].classList.add('hit'); setTimeout(()=> padEls[lane].classList.remove('hit'), 90);
      let target = null;
      for(const n of notes){ if(!n.done && n.lane === lane && Math.abs(n.t - now) <= GOOD && (!target || n.t < target.t)) target = n; }
      if(!target) return;
      const d = Math.abs(target.t - now); target.done = true; if(target.el){ target.el.remove(); target.el = null; }
      combo++; best = Math.max(best, combo);
      const pts = (d <= PERFECT ? 3 : 2) + (combo >= 10 ? 1 : 0); if(d <= PERFECT) perfect++;
      score += pts; msg.textContent = d <= PERFECT ? `🎉 パーフェクト！ +${pts}` : `いいね +${pts}`; snd(d <= PERFECT ? 'point' : 'pop'); hud();
    }
    function frame(){
      if(over) return; const now = (performance.now() - t0) / 1000;
      for(const n of notes){
        if(n.done) continue;
        const y = HIT - (n.t - now) * SPEED;
        if(!n.el && y > -40){ n.el = $('div', 'm4-note', '❄'); n.el.style.left = (n.lane * (W / LANES) + W / LANES / 2) + 'px'; field.append(n.el); }
        if(n.el) n.el.style.top = y + 'px';
        if(now - n.t > GOOD){ n.done = true; if(n.el){ n.el.remove(); n.el = null; } if(combo > 0){ msg.textContent = '…ミス'; snd('bad'); } combo = 0; hud(); }
      }
      if(now > endAt){ end(); return; }
      raf = requestAnimationFrame(frame);
    }
    function end(){
      if(over) return; over = true; cancelAnimationFrame(raf); snd('win');
      setTimeout(()=> api.finish({ rating: clamp(Math.round(score / 2), 0, 100), score, better: 'high', valid: true, text: `${score} 点(パーフェクト ${perfect} 回 / 最大コンボ ${best})` }), 500);
    }
    padEls.forEach((p, i)=> press(p, ()=> judge(i)));
    if(api.bot) api.bot({ over:()=> over, now:()=> (performance.now() - t0) / 1000, notes:()=> notes, judge });
    press(field, (e)=>{ const r = field.getBoundingClientRect(); judge(clamp(Math.floor((e.clientX - r.left) / r.width * LANES), 0, LANES - 1)); });
    const key = (e)=>{ if(e.repeat) return; const i = KEYS.indexOf((e.key || '').toLowerCase()); if(i >= 0){ e.preventDefault(); judge(i); } };
    document.addEventListener('keydown', key);
    hud(); raf = requestAnimationFrame(frame);
    return ()=>{ over = true; cancelAnimationFrame(raf); document.removeEventListener('keydown', key); };
  }

  /* ---------- 4) かぼちゃふくらまし(チキンレース) ---------- */
  function gamePuff(stage, api){
    const ROUNDS = 5;
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', ''), box = $('div', 'm4-pumpbox'), pump = $('div', 'm4-pump', '🎈'), now = $('div', 'm3-msg', '');
    box.append(pump);
    const row = $('div', 'm3-two'), puff = $('button', 'm3-side treat', '<span>💨</span><small>ふくらます</small>'), bank = $('button', 'm3-side', '<span>💰</span><small>ためる</small>');
    puff.type = bank.type = 'button'; row.append(puff, bank);
    wrap.append(info, box, now, row, $('div', 'g-hint', 'ふくらませるほど1回ごとの点が増えるけど、いつ破裂するかは分からない！ 「ためる」で点数をキープ。破裂したらその回の点は0。5回戦の合計点で勝負。')); stage.append(wrap);
    let round = 1, taps = 0, burst = 0, pts = 0, total = 0, locked = false, over = false; const timers = [];
    const later = (fn, ms)=>{ const t = setTimeout(fn, ms); timers.push(t); return t; };
    const hud = ()=>{ info.textContent = `🎈 ${round} / ${ROUNDS} 回戦   合計 ${total} 点`; };
    function fresh(){ taps = 0; pts = 0; burst = 7 + rnd(18); locked = false; pump.textContent = '🎈'; pump.style.transform = 'scale(.6)'; now.textContent = 'ふくらませて、いいところで「ためる」！'; hud(); }
    function nextRound(){
      if(round >= ROUNDS){ over = true; snd('win'); api.finish({ rating: clamp(Math.round(total / 3.2), 0, 100), score: total, better: 'high', valid: true, text: `合計 ${total} 点` }); return; }
      round++; fresh();
    }
    press(puff, ()=>{
      if(over || locked) return; taps++;
      if(taps >= burst){ locked = true; pump.textContent = '💥'; pump.style.transform = 'scale(1.5)'; now.textContent = `💥 破裂！ ${pts} 点がパー…`; snd('bad'); vib([40, 30, 40]); later(nextRound, 1100); return; }
      pts += taps; pump.style.transform = `scale(${(0.6 + taps * 0.045).toFixed(3)})`; now.textContent = `この回: ${pts} 点(次は +${taps + 1})`; snd('tick');
    });
    press(bank, ()=>{
      if(over || locked) return; if(pts <= 0){ now.textContent = 'まず、ふくらませてね'; return; }
      locked = true; total += pts; now.textContent = `💰 ${pts} 点ゲット！`; snd('point'); later(nextRound, 800);
    });
    fresh();
    return ()=>{ over = true; timers.forEach(clearTimeout); };
  }

  /* ---------- 5) もじならべ ---------- */
  const WORDS = ['ゆきだるま', 'こたつ', 'みかん', 'てぶくろ', 'こおり', 'つらら', 'そり', 'かまくら', 'ぺんぎん', 'しろくま', 'おんせん', 'ゆきがっせん', 'ほっかいろ', 'おでん', 'ゆきおんな', 'ふくろう', 'ふぶき', 'きたかぜ', 'しもばしら', 'おおみそか', 'おしょうがつ', 'こなゆき', 'ふゆやすみ', 'まふらー', 'ゆげ', 'すけーと', 'ほうせき', 'ひだまり'];
  function gameWord(stage, api){
    const TIME = 45;
    const wrap = $('div', 'm3-wrap'), info = $('div', 'g-score', ''), bar = $('div', 'm2-timebar', '<i></i>'), slots = $('div', 'm4-slots'), tiles = $('div', 'm4-tiles'), msg = $('div', 'm3-msg', '');
    const skip = $('button', 'mg-btn ghost', 'パス'); skip.type = 'button';
    wrap.append(info, bar, slots, tiles, msg, skip, $('div', 'g-hint', 'ばらばらの文字を、正しい順番にタップ！ ことばは全部ふゆのもの。45秒で何個つくれる？')); stage.append(wrap);
    let score = 0, deck = shuffle(WORDS), di = 0, word = [], pos = 0, over = false, t0 = performance.now(), iv = 0;
    const left = ()=> Math.max(0, TIME - (performance.now() - t0) / 1000);
    const hud = ()=>{ const l = left(); info.textContent = `🔤 ${score} 語   ⏱ ${l.toFixed(0)}`; bar.firstChild.style.width = (l / TIME * 100) + '%'; };
    function next(){
      if(di >= deck.length){ deck = shuffle(WORDS); di = 0; }
      word = [...deck[di++]]; pos = 0; slots.innerHTML = ''; tiles.innerHTML = ''; msg.textContent = '';
      word.forEach(()=> slots.append($('span', 'm4-slot', '')));
      let order; do{ order = shuffle(word.map((_, i)=> i)); }while(word.length > 1 && order.every((v, i)=> word[v] === word[i]));
      order.forEach(i=>{ const b = $('button', 'm4-tile', word[i]); b.type = 'button'; press(b, ()=> tap(b, word[i])); tiles.append(b); });
    }
    function tap(b, ch){
      if(over || b.disabled) return;
      if(ch === word[pos]){
        b.disabled = true; b.classList.add('used'); slots.children[pos].textContent = ch; slots.children[pos].classList.add('on'); pos++; snd('tick');
        if(pos >= word.length){ score++; snd('point'); msg.textContent = '✨ せいかい！'; hud(); setTimeout(()=>{ if(!over) next(); }, 350); }
      }else{ b.classList.add('shake'); setTimeout(()=> b.classList.remove('shake'), 300); snd('bad'); vib(30); }
    }
    function end(){
      if(over) return; over = true; clearInterval(iv); snd('win');
      setTimeout(()=> api.finish({ rating: clamp(score * 10, 0, 100), score, better: 'high', valid: true, text: `${score} 語 つくった` }), 400);
    }
    press(skip, ()=>{ if(!over) next(); });
    iv = setInterval(()=>{ hud(); if(left() <= 0) end(); }, 100);
    if(api.bot) api.bot({ words: WORDS });
    next(); hud();
    return ()=>{ over = true; clearInterval(iv); };
  }

  /* ---------- 登録 ---------- */
  const NEW4 = [
    { id:'batdodge', emoji:'🧊', name:'つららよけ',         desc:'3本のレーンで、降ってくるつららをよけろ！',     unit:'本',     better:'high', genre:'action', start:gameBatDodge },
    { id:'glowmem',  emoji:'🕯', name:'ともしびメモリー',   desc:'光った場所を覚えて、全部タップ',               unit:'ラウンド', better:'high', genre:'brain',  start:gameGlowMem },
    { id:'rhythm',   emoji:'❄', name:'アイス・ビート',     desc:'降ってくる雪の結晶を、リズムに合わせてタップ',  unit:'点',     better:'high', genre:'reflex', start:gameRhythm },
    { id:'puffpump', emoji:'🎈', name:'バルーンふくらまし', desc:'破裂する前に「ためる」！ チキンレース',        unit:'点',     better:'high', genre:'brain',  start:gamePuff },
    { id:'wordscr',  emoji:'🔤', name:'もじならべ',         desc:'ばらばらの文字を並べて、ふゆのことばに',  unit:'語',     better:'high', genre:'puzzle', start:gameWord }
  ];
  NEW4.forEach(g=> window.CBMini.register({ ...g, isNew: true }));
})();


/* =====================================================================
   ▼ パート5: ミニゲーム追加 13本(v4.3。ウィンターのミニゲーム大量追加)
     雪玉シューター / ペンギンジャンプ / そりレース / アイススカッシュ / つり / スロットストップ / ふうせんわり /
     ゆきのピアノ / ゆきだまターゲット / ナンバードロップ / カラーフラッド / ハノイのとう / (限定モード)ブリザード・ラッシュ
   足し方: ① backend/minigames.py の GAMES に範囲を足す ② 下の NEW5 に { id, emoji, name, desc, unit, better, genre, start } を足す
           ③ HOWTO(あそびかた)に足す ④ bots2.js にAIを足す。終わったら api.finish({ rating:0〜100, score, better, valid:true, text })
   ===================================================================== */
(function(){
  'use strict';
  if(!window.CBMini || !window.CBMini.register) return;
  const CB = ()=> window.CB || {};
  const $ = (tag, cls, html)=>{ const e = document.createElement(tag); if(cls) e.className = cls; if(html != null) e.innerHTML = html; return e; };
  const snd = (n, a)=>{ try{ CB().sound && CB().sound(n, a); }catch(e){} };
  const vib = (p)=>{ try{ CB().vibrate && CB().vibrate(p); }catch(e){} };
  const clamp = (v, a, b)=> Math.min(b, Math.max(a, v));
  const rnd = (n)=> Math.floor(Math.random() * n);
  const rr = (a, b)=> a + Math.random() * (b - a);
  const press = (el, fn)=> el.addEventListener('pointerdown', (e)=>{ e.preventDefault(); fn(e); });
  const DPR = ()=> Math.min(2, window.devicePixelRatio || 1);
  function hiCanvas(w, h){
    const cv = $('canvas', 'm2-canvas'), d = DPR(); cv.width = Math.round(w*d); cv.height = Math.round(h*d);
    const ctx = cv.getContext('2d'); ctx.scale(d, d); cv.style.touchAction = 'none'; return { cv, ctx };
  }
  const xOf = (cv, e, W)=>{ const r = cv.getBoundingClientRect(); return clamp((e.clientX - r.left)/r.width*W, 0, W); };
  const yOf = (cv, e, H)=>{ const r = cv.getBoundingClientRect(); return clamp((e.clientY - r.top)/r.height*H, 0, H); };
  const shell = (stage, hintText)=>{ const wrap = $('div', 'm2-wrap'), info = $('div', 'g-score', ''), hint = $('div', 'g-hint', hintText); wrap.append(info); return { wrap, info, hint }; };
  const endIn = (api, ms, res)=> setTimeout(()=> api.finish(res), ms);
  const bgGrad = (ctx, W, H, a, b)=>{ const g = ctx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, a); g.addColorStop(1, b); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H); };

  /* ---------- 1) 雪玉シューター(インベーダー風) ---------- */
  function gameSnowShoot(stage, api){
    const W = 320, H = 440, PY = 400, { cv, ctx } = hiCanvas(W, H), { wrap, info, hint } = shell(stage, 'ドラッグ / ←→ でうごく。雪玉は自動で発射！ せめてくる敵を、ぜんぶ倒そう。弾にあたるとライフが減る');
    wrap.append(cv, hint); stage.append(wrap);
    const ROW_E = ['🥶', '👹', '⛄', '🧊', '🐻‍❄️'];
    let px = W/2, lives = 3, score = 0, wave = 1, over = false, raf = 0, last = 0, fireT = 0, shots = [], bombs = [], inv = [], dir = 1, spd = 22, bombT = 1.2, flash = 0, parts = [], banner = 0;
    function spawnWave(){ inv = []; const rows = Math.min(5, 3 + Math.floor(wave/3)); for(let r = 0; r < rows; r++) for(let c = 0; c < 7; c++) inv.push({ x: 34 + c*40, y: 46 + r*30, r, alive: true }); dir = 1; spd = 20 + wave*5; }
    const hud = ()=>{ info.textContent = `⛄ ${score} 点   ${'❤'.repeat(lives)}${'♡'.repeat(Math.max(0, 3 - lives))}   WAVE ${wave}`; };
    const boom = (x, y, col)=>{ for(let i = 0; i < 9; i++){ const a = Math.random()*6.28, s = rr(.6, 2.2); parts.push({ x, y, vx: Math.cos(a)*s, vy: Math.sin(a)*s, l: 1, col }); } };
    function end(){ if(over) return; over = true; snd('gameover'); endIn(api, 700, { rating: clamp(Math.floor(score/60), 0, 100), score, better: 'high', valid: true, text: `${score} 点(WAVE ${wave})` }); }
    function frame(ts){
      raf = requestAnimationFrame(frame); const dt = Math.min(.05, (ts - (last || ts))/1000); last = ts;
      if(!over){
        const alive = inv.filter(i=> i.alive); let edge = false;
        alive.forEach(i=>{ i.x += dir*spd*dt; if(i.x > W - 16 || i.x < 16) edge = true; });
        if(edge){ dir = -dir; alive.forEach(i=>{ i.y += 14; i.x += dir*4; }); }
        if(alive.some(i=> i.y > PY - 26)) end();
        fireT -= dt; if(fireT <= 0){ shots.push({ x: px, y: PY - 14 }); fireT = .3; snd('tick'); }
        shots.forEach(s=>{ s.y -= 440*dt; });
        for(const s of shots){ for(const i of alive){ if(i.alive && Math.abs(s.x - i.x) < 16 && Math.abs(s.y - i.y) < 14){ i.alive = false; s.y = -99; score += 10 + (4 - i.r)*3 + wave*2; spd *= 1.012; boom(i.x, i.y, '#dff6ff'); snd('note', 440 + i.r*60); hud(); break; } } }
        shots = shots.filter(s=> s.y > -10);
        bombT -= dt;
        if(bombT <= 0 && alive.length){
          const cols = {}; alive.forEach(i=>{ const k = Math.round(i.x/38); if(!cols[k] || i.y > cols[k].y) cols[k] = i; });
          const arr = Object.values(cols), b = arr[rnd(arr.length)]; bombs.push({ x: b.x, y: b.y + 14, vy: 120 + wave*9 });
          bombT = Math.max(.32, 1.1 - wave*.07) * rr(.6, 1.3);
        }
        bombs.forEach(b=>{ b.y += b.vy*dt; });
        bombs = bombs.filter(b=>{ if(b.y > PY - 8 && b.y < PY + 12 && Math.abs(b.x - px) < 16){ lives--; flash = .5; snd('bad'); vib(40); boom(px, PY, '#ff6a6a'); hud(); if(lives <= 0) end(); return false; } return b.y < H + 10; });
        if(!inv.some(i=> i.alive) && !over){ wave++; score += 100*wave; banner = 1.3; snd('win'); shots = []; bombs = []; spawnWave(); hud(); }
      }
      parts.forEach(p=>{ p.x += p.vx; p.y += p.vy; p.l -= .035; }); parts = parts.filter(p=> p.l > 0); flash = Math.max(0, flash - dt*1.6); banner = Math.max(0, banner - dt);
      bgGrad(ctx, W, H, '#0b1230', '#1a1040');
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.font = '22px sans-serif';
      inv.forEach(i=>{ if(i.alive) ctx.fillText(ROW_E[i.r % 5], i.x, i.y); });
      ctx.fillStyle = '#e8f6ff'; shots.forEach(s=>{ ctx.beginPath(); ctx.arc(s.x, s.y, 3.4, 0, 7); ctx.fill(); });
      ctx.fillStyle = '#ff8a6a'; bombs.forEach(b=>{ ctx.beginPath(); ctx.arc(b.x, b.y, 4.5, 0, 7); ctx.fill(); });
      ctx.font = '26px sans-serif'; ctx.fillText('🐧', px, PY);
      parts.forEach(p=>{ ctx.globalAlpha = Math.max(0, p.l); ctx.fillStyle = p.col; ctx.fillRect(p.x, p.y, 3, 3); }); ctx.globalAlpha = 1;
      if(flash > 0){ ctx.fillStyle = `rgba(255,80,80,${flash*.4})`; ctx.fillRect(0, 0, W, H); }
      if(banner > 0){ ctx.globalAlpha = Math.min(1, banner*2); ctx.font = '900 30px sans-serif'; ctx.fillStyle = '#ffe9a8'; ctx.fillText('WAVE ' + wave, W/2, H*.4); ctx.globalAlpha = 1; }
    }
    const mv = (e)=>{ px = clamp(xOf(cv, e, W), 16, W - 16); };
    cv.addEventListener('pointermove', mv); cv.addEventListener('pointerdown', mv);
    const onKey = (e)=>{ if(e.key === 'ArrowLeft' || e.key === 'a') px = clamp(px - 22, 16, W - 16); else if(e.key === 'ArrowRight' || e.key === 'd') px = clamp(px + 22, 16, W - 16); };
    window.addEventListener('keydown', onKey);
    spawnWave(); hud(); raf = requestAnimationFrame(frame);
    if(api.bot) api.bot({ k: { W, H, PY }, over: ()=> over, px: ()=> px, invaders: ()=> inv.filter(i=> i.alive).map(i=> ({ x: i.x, y: i.y })), bombs: ()=> bombs.map(b=> ({ x: b.x, y: b.y, vy: b.vy })) });
    return ()=>{ over = true; cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
  }

  /* ---------- 2) ペンギンジャンプ(上へ上へ) ---------- */
  function gamePenguinJump(stage, api){
    const W = 320, H = 460, { cv, ctx } = hiCanvas(W, H), { wrap, info, hint } = shell(stage, 'ドラッグ / ←→ で左右にうごく。自動でジャンプ！ 足場にのって、どこまでも高く。🟫の足場は、のると消えるよ');
    wrap.append(cv, hint); stage.append(wrap);
    const JUMP = -10.4, SPRING = -16.5, G = .42, PW = 62;
    let p = { x: W/2, y: H - 80, vy: JUMP }, tx = W/2, plats = [], height = 0, over = false, raf = 0, last = 0, flash = 0, topY = 0;
    const gapMax = ()=> Math.min(112, 70 + height/40);
    function addPlat(y){
      const t = Math.random(), type = height > 300 && t < .14 ? 'break' : height > 150 && t < .3 ? 'move' : (t > .93 ? 'spring' : 'n');
      plats.push({ x: rr(PW/2 + 4, W - PW/2 - 4), y, type, dx: rr(40, 80)*(Math.random() < .5 ? -1 : 1), dead: false });
    }
    (function init(){ plats.push({ x: W/2, y: H - 40, type: 'n', dx: 0 }); let y = H - 40; while(y > -40){ y -= rr(52, gapMax()); addPlat(y); } topY = y; })();
    const hud = ()=>{ info.textContent = `🐧 ${Math.floor(height/10)} m`; };
    function end(){ if(over) return; over = true; snd('gameover'); const sc = Math.floor(height/10); endIn(api, 600, { rating: clamp(Math.floor(sc/12), 0, 100), score: sc, better: 'high', valid: true, text: `${sc} m` }); }
    function frame(ts){
      raf = requestAnimationFrame(frame); const dt = Math.min(.04, (ts - (last || ts))/1000); last = ts; const k = dt*60;
      if(!over){
        p.x += (tx - p.x)*Math.min(1, .3*k); if(p.x < -10) p.x = W + 10; if(p.x > W + 10) p.x = -10;
        const prevY = p.y; p.vy += G*k; p.y += p.vy*k;
        plats.forEach(q=>{ if(q.type === 'move'){ q.x += q.dx*dt; if(q.x < PW/2 || q.x > W - PW/2) q.dx = -q.dx; } });
        if(p.vy > 0){
          for(const q of plats){
            if(q.dead) continue;
            if(prevY + 14 <= q.y + 2 && p.y + 14 >= q.y && Math.abs(p.x - q.x) < PW/2 + 8){
              if(q.type === 'break'){ q.dead = true; snd('bad'); continue; }
              p.vy = q.type === 'spring' ? SPRING : JUMP; snd(q.type === 'spring' ? 'win' : 'tick'); flash = q.type === 'spring' ? .3 : 0; break;
            }
          }
        }
        if(p.y < H*.42){ const d = H*.42 - p.y; p.y = H*.42; height += d; plats.forEach(q=>{ q.y += d; }); topY += d; }
        plats = plats.filter(q=> q.y < H + 30 && !q.dead);
        while(topY > -30){ topY -= rr(52, gapMax()); addPlat(topY); }
        if(p.y > H + 30) end();
        hud();
      }
      flash = Math.max(0, flash - dt*2);
      bgGrad(ctx, W, H, '#0a1a3a', '#173a66');
      plats.forEach(q=>{ ctx.fillStyle = q.type === 'break' ? '#a0724a' : q.type === 'move' ? '#ffd23d' : q.type === 'spring' ? '#ff7aa8' : '#bfe9ff'; ctx.fillRect(q.x - PW/2, q.y, PW, 8); ctx.fillStyle = 'rgba(255,255,255,.35)'; ctx.fillRect(q.x - PW/2, q.y, PW, 2); });
      ctx.font = '28px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('🐧', p.x, p.y);
      if(flash > 0){ ctx.fillStyle = `rgba(255,255,255,${flash*.3})`; ctx.fillRect(0, 0, W, H); }
    }
    const mv = (e)=>{ tx = xOf(cv, e, W); };
    cv.addEventListener('pointermove', mv); cv.addEventListener('pointerdown', mv);
    const onKey = (e)=>{ if(e.key === 'ArrowLeft' || e.key === 'a') tx = clamp(tx - 40, 0, W); else if(e.key === 'ArrowRight' || e.key === 'd') tx = clamp(tx + 40, 0, W); };
    window.addEventListener('keydown', onKey);
    hud(); raf = requestAnimationFrame(frame);
    if(api.bot) api.bot({ k: { W, H, PW }, over: ()=> over, state: ()=> ({ x: p.x, y: p.y, vy: p.vy }), plats: ()=> plats.filter(q=> !q.dead).map(q=> ({ x: q.x, y: q.y, type: q.type, dx: q.dx })), setX: (x)=>{ tx = x; } });
    return ()=>{ over = true; cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
  }

  /* ---------- 3) そりレース / 13) ブリザード・ラッシュ(同じ仕組み: 落ちてくる/流れてくるものをよける) ---------- */
  function makeDodge(cfg){
    return function(stage, api){
      const W = 300, H = 460, PY = 392, { cv, ctx } = hiCanvas(W, H), { wrap, info, hint } = shell(stage, cfg.hint);
      wrap.append(cv, hint); stage.append(wrap);
      let px = W/2, objs = [], flakes = 0, dist = 0, over = false, raf = 0, last = 0, el = 0, spawn = .5, flash = 0, stars = [];
      for(let i = 0; i < 24; i++) stars.push({ x: Math.random()*W, y: Math.random()*H, r: Math.random()*1.3 + .3 });
      const speed = ()=> Math.min(cfg.vMax, cfg.v0 + el*cfg.acc);
      const score = ()=> Math.floor(dist/cfg.dDiv) + flakes*cfg.flakePts;
      const hud = ()=>{ info.textContent = `${cfg.icon} ${score()} 点   ❄ ${flakes}   ${Math.floor(el)} 秒`; };
      function end(){ if(over) return; over = true; snd('gameover'); vib(60); flash = .6; const sc = score(); endIn(api, 700, { rating: clamp(Math.floor(sc/cfg.ratingDiv), 0, 100), score: sc, better: 'high', valid: true, text: `${sc} 点(${Math.floor(el)} 秒)` }); }
      function frame(ts){
        raf = requestAnimationFrame(frame); const dt = Math.min(.05, (ts - (last || ts))/1000); last = ts;
        if(!over){
          el += dt; const v = speed(); dist += v*dt; spawn -= dt;
          if(spawn <= 0){
            const n = Math.random() < Math.min(.6, .15 + el*.012) ? 2 : 1;
            for(let i = 0; i < n; i++) objs.push({ t: Math.random() < cfg.coinRate ? 'coin' : 'obs', x: rr(20, W - 20), y: -24, e: cfg.obsEmoji[rnd(cfg.obsEmoji.length)], w: rr(cfg.wMin, cfg.wMax) });
            spawn = Math.max(cfg.sMin, cfg.s0 - el*cfg.sAcc) * rr(.7, 1.2);
          }
          objs.forEach(o=>{ o.y += v*dt; });
          objs = objs.filter(o=>{
            if(Math.abs(o.y - PY) < 20 && Math.abs(o.x - px) < (o.t === 'coin' ? 20 : (o.w + 20)/2)){
              if(o.t === 'coin'){ flakes++; snd('coin'); hud(); return false; }
              end(); return true;
            }
            return o.y < H + 30;
          });
          hud();
        }
        flash = Math.max(0, flash - dt*1.5);
        bgGrad(ctx, W, H, cfg.bg0, cfg.bg1);
        ctx.fillStyle = 'rgba(220,240,255,.6)'; stars.forEach(s=>{ s.y += speed()*dt*.3; if(s.y > H){ s.y = -2; s.x = Math.random()*W; } ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, 7); ctx.fill(); });
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        objs.forEach(o=>{ ctx.font = (o.t === 'coin' ? 20 : o.w) + 'px sans-serif'; ctx.fillText(o.t === 'coin' ? '❄' : o.e, o.x, o.y); });
        ctx.font = '30px sans-serif'; ctx.fillText(cfg.me, px, PY);
        if(flash > 0){ ctx.fillStyle = `rgba(255,70,70,${flash*.4})`; ctx.fillRect(0, 0, W, H); }
      }
      const mv = (e)=>{ px = clamp(xOf(cv, e, W), 16, W - 16); };
      cv.addEventListener('pointermove', mv); cv.addEventListener('pointerdown', mv);
      const onKey = (e)=>{ if(e.key === 'ArrowLeft' || e.key === 'a') px = clamp(px - 26, 16, W - 16); else if(e.key === 'ArrowRight' || e.key === 'd') px = clamp(px + 26, 16, W - 16); };
      window.addEventListener('keydown', onKey);
      hud(); raf = requestAnimationFrame(frame);
      if(api.bot) api.bot({ k: { W, H, PY }, over: ()=> over, px: ()=> px, objs: ()=> objs.map(o=> ({ x: o.x, y: o.y, t: o.t, w: o.w })), speed, score });
      return ()=>{ over = true; cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
    };
  }
  const gameSled = makeDodge({ hint: 'ドラッグ / ←→ でそりを動かす。🌲や🪨をよけて、❄を集めよう。どんどん速くなるよ！', icon: '🛷', me: '🛷', obsEmoji: ['🌲', '🌲', '🪨', '⛄'], v0: 240, vMax: 700, acc: 7, dDiv: 14, flakePts: 20, ratingDiv: 40, coinRate: .22, wMin: 24, wMax: 34, s0: .55, sMin: .2, sAcc: .006, bg0: '#0d2a4a', bg1: '#e9f6ff' });
  const gameBlizzard = makeDodge({ hint: '【限定モード】ドラッグ / ←→ で動く。吹きつける氷の破片を、よけつづけろ！ ❄は集めると高得点。1回あたると終わり。', icon: '🌨', me: '🐧', obsEmoji: ['🧊', '🧊', '🔷', '☄️'], v0: 300, vMax: 900, acc: 11, dDiv: 10, flakePts: 25, ratingDiv: 50, coinRate: .16, wMin: 20, wMax: 36, s0: .4, sMin: .13, sAcc: .006, bg0: '#050c24', bg1: '#16264a' });

  /* ---------- 4) アイススカッシュ(壁にボールを打ちつづける) ---------- */
  function gameSquash(stage, api){
    const W = 320, H = 440, PY = 404, BR = 7, { cv, ctx } = hiCanvas(W, H), { wrap, info, hint } = shell(stage, 'ドラッグ / ←→ でバーを動かして、ボールを打ち返そう。打つたびに、少しずつ速くなる！ 3回ミスで終わり');
    wrap.append(cv, hint); stage.append(wrap);
    let px = W/2, pw = 74, b = null, lives = 3, hits = 0, over = false, raf = 0, last = 0, spd = 5.2, flash = 0, trail = [], star = null, starT = 6;
    const reset = ()=>{ b = { x: W/2, y: 140, vx: rr(-2, 2), vy: spd*.9 }; trail = []; };
    const hud = ()=>{ info.textContent = `🏓 ${hits} 回   ${'❤'.repeat(lives)}${'♡'.repeat(Math.max(0, 3 - lives))}`; };
    function end(){ if(over) return; over = true; snd('gameover'); endIn(api, 700, { rating: clamp(Math.floor(hits*2), 0, 100), score: hits, better: 'high', valid: true, text: `${hits} 回` }); }
    function frame(ts){
      raf = requestAnimationFrame(frame); const dt = Math.min(.04, (ts - (last || ts))/1000), k = dt*60; last = ts;
      if(!over){
        const sp0 = Math.hypot(b.vx, b.vy) || 1, f = spd/sp0; b.vx *= f; b.vy *= f;
        const n = Math.max(1, Math.ceil(spd*k/3)); for(let s = 0; s < n; s++){
          b.x += b.vx*k/n; b.y += b.vy*k/n;
          if(b.x < BR){ b.x = BR; b.vx = Math.abs(b.vx); snd('tick'); } else if(b.x > W - BR){ b.x = W - BR; b.vx = -Math.abs(b.vx); snd('tick'); }
          if(b.y < BR){ b.y = BR; b.vy = Math.abs(b.vy); snd('tick'); }
          if(b.vy > 0 && b.y + BR >= PY && b.y + BR <= PY + 16 && b.x > px - pw/2 - BR && b.x < px + pw/2 + BR){
            const rel = clamp((b.x - px)/(pw/2), -1, 1), a = rel*1.0; b.vx = Math.sin(a)*spd; b.vy = -Math.cos(a)*spd; b.y = PY - BR;
            hits++; spd = Math.min(15, spd + .22); pw = Math.max(46, pw - .35); snd('note', 300 + Math.min(hits, 30)*18); flash = .15; hud();
          }
          if(star && Math.hypot(star.x - b.x, star.y - b.y) < 16){ hits += 5; star = null; snd('coin'); hud(); }
        }
        trail.push({ x: b.x, y: b.y }); if(trail.length > 8) trail.shift();
        starT -= dt; if(starT <= 0 && !star){ star = { x: rr(40, W - 40), y: rr(90, 260), t: 5 }; starT = 8; } if(star){ star.t -= dt; if(star.t <= 0) star = null; }
        if(b.y > H + 10){ lives--; snd('bad'); vib(40); hud(); if(lives <= 0) end(); else { spd = Math.max(5.2, spd*.8); reset(); } }
      }
      flash = Math.max(0, flash - dt*2);
      bgGrad(ctx, W, H, '#0e1738', '#1a1040');
      ctx.strokeStyle = 'rgba(160,210,255,.4)'; ctx.lineWidth = 3; ctx.strokeRect(1.5, 1.5, W - 3, H*2);
      if(star){ ctx.font = '22px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.globalAlpha = Math.min(1, star.t); ctx.fillText('⭐', star.x, star.y); ctx.globalAlpha = 1; }
      trail.forEach((t, i)=>{ ctx.fillStyle = `rgba(255,233,168,${i/trail.length*.4})`; ctx.beginPath(); ctx.arc(t.x, t.y, BR*(.4 + i/trail.length*.5), 0, 7); ctx.fill(); });
      ctx.save(); ctx.shadowColor = '#ffe9a8'; ctx.shadowBlur = 10; ctx.fillStyle = '#ffe9a8'; ctx.beginPath(); ctx.arc(b.x, b.y, BR, 0, 7); ctx.fill(); ctx.restore();
      ctx.fillStyle = '#e8dcff'; ctx.fillRect(px - pw/2, PY, pw, 10); ctx.fillStyle = '#6fd6ff'; ctx.fillRect(px - pw/2, PY, pw, 3);
      if(flash > 0){ ctx.fillStyle = `rgba(255,255,255,${flash*.5})`; ctx.fillRect(0, 0, W, H); }
    }
    const mv = (e)=>{ px = clamp(xOf(cv, e, W), pw/2, W - pw/2); };
    cv.addEventListener('pointermove', mv); cv.addEventListener('pointerdown', mv);
    const onKey = (e)=>{ if(e.key === 'ArrowLeft' || e.key === 'a') px = clamp(px - 26, pw/2, W - pw/2); else if(e.key === 'ArrowRight' || e.key === 'd') px = clamp(px + 26, pw/2, W - pw/2); };
    window.addEventListener('keydown', onKey);
    reset(); hud(); raf = requestAnimationFrame(frame);
    if(api.bot) api.bot({ k: { W, H, PY, BR }, over: ()=> over, ball: ()=> ({ x: b.x, y: b.y, vx: b.vx, vy: b.vy }), pw: ()=> pw, star: ()=> star ? { x: star.x, y: star.y } : null });
    return ()=>{ over = true; cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
  }

  /* ---------- 5) 氷上つり(30秒) ---------- */
  function gameIceAngling(stage, api){
    const W = 320, H = 360, LANES = 3, LH = H/LANES, CX = W/2, { cv, ctx } = hiCanvas(W, H), { wrap, info, hint } = shell(stage, 'レーンをタップして、さかなが まんなかを通る瞬間に、つり糸をたらそう！ 🐡はダメ。30秒でどれだけ釣れる？');
    wrap.append(cv, hint); stage.append(wrap);
    const KINDS = [{ e: '🐟', pts: 10, v: 70, w: 5 }, { e: '🐠', pts: 25, v: 110, w: 3 }, { e: '🐡', pts: -20, v: 90, w: 2 }, { e: '🐋', pts: 80, v: 170, w: 1 }];
    let fish = [], tLeft = 30, score = 0, caught = 0, over = false, raf = 0, last = 0, spawn = 0, pops = [], hooks = [];
    const pickKind = ()=>{ let t = Math.random()*11; for(const k of KINDS){ t -= k.w; if(t <= 0) return k; } return KINDS[0]; };
    const hud = ()=>{ info.textContent = `🎣 ${score} 点   🐟 ${caught} 匹   ⏱ ${Math.ceil(tLeft)}`; };
    function end(){ if(over) return; over = true; snd('win'); endIn(api, 500, { rating: clamp(Math.floor(score/6), 0, 100), score: Math.max(0, score), better: 'high', valid: true, text: `${Math.max(0, score)} 点(${caught} 匹)` }); }
    function drop(lane){
      if(over) return; hooks.push({ lane, t: .25 });
      const f = fish.filter(x=> x.lane === lane && Math.abs(x.x - CX) < 30).sort((a, b)=> Math.abs(a.x - CX) - Math.abs(b.x - CX))[0];
      if(f){ fish.splice(fish.indexOf(f), 1); score += f.k.pts; if(f.k.pts > 0){ caught++; snd('coin'); } else { snd('bad'); vib(30); } pops.push({ x: f.x, y: lane*LH + LH/2, t: 1, text: (f.k.pts > 0 ? '+' : '') + f.k.pts }); hud(); }
      else { snd('tick'); tLeft = Math.max(0, tLeft - .6); pops.push({ x: CX, y: lane*LH + LH/2, t: 1, text: '空振り' }); }
    }
    function frame(ts){
      raf = requestAnimationFrame(frame); const dt = Math.min(.05, (ts - (last || ts))/1000); last = ts;
      if(!over){
        tLeft -= dt; if(tLeft <= 0){ tLeft = 0; end(); }
        spawn -= dt; if(spawn <= 0){ const k = pickKind(), dir = Math.random() < .5 ? 1 : -1; fish.push({ lane: rnd(LANES), x: dir > 0 ? -20 : W + 20, dir, k }); spawn = rr(.35, .8); }
        fish.forEach(f=>{ f.x += f.dir*f.k.v*dt; }); fish = fish.filter(f=> f.x > -40 && f.x < W + 40);
        hud();
      }
      hooks.forEach(h=>{ h.t -= dt; }); hooks = hooks.filter(h=> h.t > 0); pops.forEach(p=>{ p.t -= dt*1.2; p.y -= 20*dt; }); pops = pops.filter(p=> p.t > 0);
      bgGrad(ctx, W, H, '#cfeaff', '#2a6fa8');
      for(let i = 0; i < LANES; i++){ ctx.fillStyle = i % 2 ? 'rgba(10,50,100,.18)' : 'rgba(10,50,100,.08)'; ctx.fillRect(0, i*LH, W, LH); }
      ctx.strokeStyle = 'rgba(255,255,255,.55)'; ctx.setLineDash([5, 5]); ctx.beginPath(); ctx.moveTo(CX, 0); ctx.lineTo(CX, H); ctx.stroke(); ctx.setLineDash([]);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.font = '28px sans-serif';
      fish.forEach(f=>{ ctx.save(); ctx.translate(f.x, f.lane*LH + LH/2); ctx.scale(f.dir > 0 ? -1 : 1, 1); ctx.fillText(f.k.e, 0, 0); ctx.restore(); });
      hooks.forEach(h=>{ ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(CX, 0); ctx.lineTo(CX, h.lane*LH + LH/2); ctx.stroke(); ctx.font = '20px sans-serif'; ctx.fillText('🪝', CX, h.lane*LH + LH/2); });
      ctx.font = '800 14px sans-serif'; pops.forEach(p=>{ ctx.globalAlpha = Math.max(0, p.t); ctx.fillStyle = '#fff'; ctx.strokeStyle = 'rgba(0,0,0,.5)'; ctx.lineWidth = 3; ctx.strokeText(p.text, p.x, p.y); ctx.fillText(p.text, p.x, p.y); }); ctx.globalAlpha = 1;
    }
    cv.addEventListener('pointerdown', (e)=>{ e.preventDefault(); drop(clamp(Math.floor(yOf(cv, e, H)/LH), 0, LANES - 1)); });
    hud(); raf = requestAnimationFrame(frame);
    if(api.bot) api.bot({ k: { W, H, LH, CX, LANES }, over: ()=> over, fish: ()=> fish.map(f=> ({ lane: f.lane, x: f.x, dir: f.dir, v: f.k.v, pts: f.k.pts })) });
    return ()=>{ over = true; cancelAnimationFrame(raf); };
  }

  /* ---------- 6) スロットストップ(10回戦。目押しで、そろえろ) ---------- */
  function gameSlotStop(stage, api){
    const SYM = ['🍒', '🔔', '⭐', '💎', '7️⃣', '❄️', '🍒', '🔔', '⭐', '❄️'], N = SYM.length, SPEED = [4.6, 5.8, 7.2];
    const PAY = { '7️⃣': 700, '💎': 500, '⭐': 300, '🔔': 200, '🍒': 150, '❄️': 100 }, ROUNDS = 10;
    const wrap = $('div', 'm2-wrap'), info = $('div', 'g-score', ''), box = $('div', 'm5-slot'), msg = $('div', 'm3-msg', ''), btn = $('button', 'mg-btn m5-stop', 'STOP');
    const reels = [0, 1, 2].map(()=>{ const r = $('div', 'm5-reel', ''); r.append($('span', 'm5-sym prev', ''), $('span', 'm5-sym cur', ''), $('span', 'm5-sym next', '')); box.append(r); return r; });
    wrap.append(info, box, msg, btn, $('div', 'g-hint', '3つのリールを、順番にSTOPで止める。同じ絵がそろえば高得点！ 7️⃣が最高(700点)。10回戦')); stage.append(wrap);
    let round = 1, score = 0, stopped = [null, null, null], t0 = performance.now(), over = false, raf = 0, lock = false;
    const idxOf = (r, t)=> Math.floor(((t - t0)/1000*SPEED[r]) % N);
    const hud = ()=>{ info.textContent = `🎰 ${score} 点   ${round} / ${ROUNDS} 回戦`; };
    function paint(){
      const t = performance.now();
      reels.forEach((el, r)=>{ const i = stopped[r] != null ? stopped[r] : idxOf(r, t); el.children[0].textContent = SYM[(i + N - 1) % N]; el.children[1].textContent = SYM[i]; el.children[2].textContent = SYM[(i + 1) % N]; el.classList.toggle('stopped', stopped[r] != null); });
      if(!over) raf = requestAnimationFrame(paint);
    }
    function stop(){
      if(over || lock) return; const r = stopped.findIndex(x=> x == null); if(r < 0) return;
      stopped[r] = idxOf(r, performance.now()); snd('tick'); vib(10);
      if(r === 2){
        lock = true; const s = stopped.map(i=> SYM[i]); let pts = 0, label = 'ざんねん…';
        if(s[0] === s[1] && s[1] === s[2]){ pts = PAY[s[0]]; label = `🎉 ${s[0]}${s[0]}${s[0]} そろった！ +${pts}`; snd('win'); vib([30, 30, 60]); }
        else if(s[0] === s[1] || s[1] === s[2] || s[0] === s[2]){ pts = 30; label = '2つそろい +30'; snd('coin'); }
        else snd('bad');
        score += pts; msg.textContent = label; hud();
        setTimeout(()=>{ if(over) return; if(round >= ROUNDS){ end(); return; } round++; stopped = [null, null, null]; t0 = performance.now() - rnd(5000); msg.textContent = ''; lock = false; hud(); }, 900);
      }
    }
    function end(){ if(over) return; over = true; snd('win'); endIn(api, 300, { rating: clamp(Math.floor(score/50), 0, 100), score, better: 'high', valid: true, text: `${score} 点` }); }
    press(btn, stop); reels.forEach(r=> press(r, stop));
    const onKey = (e)=>{ if(e.code === 'Space'){ e.preventDefault(); stop(); } }; window.addEventListener('keydown', onKey);
    hud(); paint();
    if(api.bot) api.bot({ over: ()=> over, SYM, N, SPEED, idx: (r)=> idxOf(r, performance.now()), stoppedCount: ()=> stopped.filter(x=> x != null).length, locked: ()=> lock, stop });
    return ()=>{ over = true; cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
  }

  /* ---------- 7) ふうせんわり(30秒) ---------- */
  function gameBalloon(stage, api){
    const W = 320, H = 380, { wrap, info, hint } = shell(stage, 'ふうせんをタップして割ろう！ ⭐は高得点。💣は割ると減点。つづけて割ると、コンボで得点アップ');
    const field = $('div', 'm5-field'); field.style.height = H + 'px'; wrap.append(field, hint); stage.append(wrap);
    const HUES = [0, 40, 120, 200, 280, 330];
    let balls = [], tLeft = 30, score = 0, combo = 0, popped = 0, over = false, raf = 0, last = 0, spawn = 0, el = 0;
    const mult = ()=> Math.min(5, 1 + Math.floor(combo/4));
    const hud = ()=>{ info.textContent = `🎈 ${score} 点${combo >= 4 ? `  ×${mult()}` : ''}   ⏱ ${Math.ceil(tLeft)}`; };
    function end(){ if(over) return; over = true; snd('win'); endIn(api, 500, { rating: clamp(Math.floor(score/12), 0, 100), score: Math.max(0, score), better: 'high', valid: true, text: `${Math.max(0, score)} 点(${popped} こ)` }); }
    function spawnOne(){
      const r = Math.random(), type = r < .12 ? 'bomb' : r < .22 ? 'star' : 'n', size = type === 'star' ? 40 : rr(44, 62);
      const d = $('button', 'm5-bal ' + type, type === 'bomb' ? '💣' : type === 'star' ? '⭐' : '🎈'); d.type = 'button';
      d.style.fontSize = size + 'px'; if(type === 'n') d.style.filter = `hue-rotate(${HUES[rnd(HUES.length)]}deg)`;
      const b = { el: d, x: rr(size/2, W - size/2), y: H + size, v: type === 'star' ? rr(120, 170) : rr(55, 120) + el*1.4, type, size, dead: false };
      d.style.left = b.x + 'px'; field.append(d); balls.push(b);
      press(d, ()=>{ if(over || b.dead) return; b.dead = true; d.remove();
        if(type === 'bomb'){ score -= 60; combo = 0; snd('bad'); vib(40); popFx(b, '-60'); }
        else { combo++; const pts = (type === 'star' ? 50 : 10) * mult(); score += pts; popped++; snd('note', 380 + Math.min(combo, 14)*26); popFx(b, '+' + pts); }
        hud(); });
    }
    function popFx(b, text){ const p = $('div', 'm5-pop', text); p.style.left = b.x + 'px'; p.style.top = b.y + 'px'; field.append(p); setTimeout(()=> p.remove(), 600); }
    function frame(ts){
      raf = requestAnimationFrame(frame); const dt = Math.min(.05, (ts - (last || ts))/1000); last = ts;
      if(over) return;
      el += dt; tLeft -= dt; if(tLeft <= 0){ tLeft = 0; end(); }
      spawn -= dt; if(spawn <= 0){ spawnOne(); spawn = Math.max(.22, .62 - el*.012)*rr(.7, 1.2); }
      balls.forEach(b=>{ b.y -= b.v*dt; b.el.style.top = b.y + 'px'; });
      balls = balls.filter(b=>{ if(b.dead) return false; if(b.y < -b.size){ b.el.remove(); return false; } return true; });
      hud();
    }
    hud(); raf = requestAnimationFrame(frame);
    if(api.bot) api.bot({ over: ()=> over });
    return ()=>{ over = true; cancelAnimationFrame(raf); };
  }

  /* ---------- 8) ゆきのピアノ(黒いタイルだけをタップ) ---------- */
  function gamePiano(stage, api){
    const W = 280, H = 440, LANES = 4, LW = W/LANES, TH = 110, { cv, ctx } = hiCanvas(W, H), { wrap, info, hint } = shell(stage, '黒いタイル(❄)を、下のほうから順番にタップ！ 白いところをタップしたり、見のがしたら終わり。どんどん速くなるよ');
    wrap.append(cv, hint); stage.append(wrap);
    let tiles = [], score = 0, over = false, raf = 0, last = 0, topY = H - TH, bad = null, speed = 230, el = 0;
    function addRow(){ topY -= TH; tiles.push({ lane: rnd(LANES), y: topY, hit: false }); }
    for(let i = 0; i < 6; i++) addRow();
    const hud = ()=>{ info.textContent = `🎹 ${score} 枚`; };
    function end(lane){ if(over) return; over = true; bad = lane; snd('gameover'); vib(60); endIn(api, 800, { rating: clamp(Math.floor(score/1.2), 0, 100), score, better: 'high', valid: true, text: `${score} 枚` }); }
    function tap(lane){
      if(over) return; const t = tiles.filter(x=> !x.hit).sort((a, b)=> b.y - a.y)[0];
      if(!t) return;
      if(t.y + TH < 0) return;                                  // まだ画面に出ていない
      if(t.lane !== lane){ end(lane); return; }
      t.hit = true; score++; snd('note', 330 + (score % 8)*55); hud();
    }
    function frame(ts){
      raf = requestAnimationFrame(frame); const dt = Math.min(.05, (ts - (last || ts))/1000); last = ts;
      if(!over){
        el += dt; speed = Math.min(780, 230 + score*4.5);
        tiles.forEach(t=>{ t.y += speed*dt; }); topY += speed*dt;
        while(topY > -TH*1.5) addRow();
        const low = tiles.filter(x=> !x.hit).sort((a, b)=> b.y - a.y)[0];
        if(low && low.y > H){ end(low.lane); }
        tiles = tiles.filter(t=> t.y < H + TH*2);
      }
      ctx.fillStyle = '#eef6ff'; ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = 'rgba(80,120,170,.35)'; ctx.lineWidth = 1; for(let i = 1; i < LANES; i++){ ctx.beginPath(); ctx.moveTo(i*LW, 0); ctx.lineTo(i*LW, H); ctx.stroke(); }
      tiles.forEach(t=>{ if(t.hit){ ctx.fillStyle = 'rgba(90,150,220,.25)'; ctx.fillRect(t.lane*LW + 2, t.y + 2, LW - 4, TH - 4); } else { ctx.fillStyle = '#10182c'; ctx.fillRect(t.lane*LW + 2, t.y + 2, LW - 4, TH - 4); ctx.fillStyle = '#9fd0ff'; ctx.font = '26px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('❄', t.lane*LW + LW/2, t.y + TH/2); } });
      if(bad != null){ ctx.fillStyle = 'rgba(255,60,60,.45)'; ctx.fillRect(bad*LW, 0, LW, H); }
    }
    cv.addEventListener('pointerdown', (e)=>{ e.preventDefault(); tap(clamp(Math.floor(xOf(cv, e, W)/LW), 0, LANES - 1)); });
    const KEYS = { d: 0, f: 1, j: 2, k: 3, ArrowLeft: 0, ArrowDown: 1, ArrowUp: 2, ArrowRight: 3 };
    const onKey = (e)=>{ if(KEYS[e.key] != null){ e.preventDefault(); tap(KEYS[e.key]); } }; window.addEventListener('keydown', onKey);
    hud(); raf = requestAnimationFrame(frame);
    if(api.bot) api.bot({ k: { W, H, LANES, LW, TH }, over: ()=> over, tiles: ()=> tiles.filter(t=> !t.hit).map(t=> ({ lane: t.lane, y: t.y })), tap });
    return ()=>{ over = true; cancelAnimationFrame(raf); window.removeEventListener('keydown', onKey); };
  }

  /* ---------- 9) ゆきだまターゲット(30秒。まん中をねらえ) ---------- */
  function gameTargetShoot(stage, api){
    const W = 320, H = 400, { cv, ctx } = hiCanvas(W, H), { wrap, info, hint } = shell(stage, '出てくるまとを、タップ！ まん中に近いほど高得点(最大100)。まとは、だんだん縮んで消えるよ。何もないところをタップすると減点');
    wrap.append(cv, hint); stage.append(wrap);
    let targets = [], tLeft = 30, score = 0, hits = 0, over = false, raf = 0, last = 0, spawn = 0, el = 0, pops = [];
    const hud = ()=>{ info.textContent = `🎯 ${score} 点   ⏱ ${Math.ceil(tLeft)}`; };
    function end(){ if(over) return; over = true; snd('win'); endIn(api, 500, { rating: clamp(Math.floor(score/20), 0, 100), score: Math.max(0, score), better: 'high', valid: true, text: `${Math.max(0, score)} 点(命中 ${hits})` }); }
    function shoot(x, y){
      if(over) return; const t = targets.filter(o=> Math.hypot(o.x - x, o.y - y) <= o.r).sort((a, b)=> Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y))[0];
      if(!t){ score -= 10; snd('bad'); pops.push({ x, y, t: 1, text: '-10', col: '#ff8a8a' }); hud(); return; }
      const f = Math.hypot(t.x - x, t.y - y)/t.r, pts = f < .25 ? 100 : f < .6 ? 50 : 20; score += pts; hits++; targets.splice(targets.indexOf(t), 1);
      snd(pts === 100 ? 'win' : 'coin'); pops.push({ x: t.x, y: t.y, t: 1, text: '+' + pts, col: pts === 100 ? '#ffe066' : '#fff' }); hud();
    }
    function frame(ts){
      raf = requestAnimationFrame(frame); const dt = Math.min(.05, (ts - (last || ts))/1000); last = ts;
      if(!over){
        el += dt; tLeft -= dt; if(tLeft <= 0){ tLeft = 0; end(); }
        spawn -= dt; if(spawn <= 0 && targets.length < 4){ const life = Math.max(.9, 1.7 - el*.025); targets.push({ x: rr(44, W - 44), y: rr(50, H - 50), r0: rr(26, 36), r: 0, age: 0, life, vx: el > 8 ? rr(-30, 30) : 0, vy: el > 8 ? rr(-20, 20) : 0 }); spawn = Math.max(.25, .6 - el*.01); }
        targets.forEach(o=>{ o.age += dt; o.x = clamp(o.x + o.vx*dt, 30, W - 30); o.y = clamp(o.y + o.vy*dt, 40, H - 40); const f = o.age/o.life; o.r = o.r0*(f < .12 ? f/.12 : 1 - (f - .12)/.88*.55); });
        targets = targets.filter(o=> o.age < o.life);
        hud();
      }
      pops.forEach(p=>{ p.t -= dt*1.4; p.y -= 24*dt; }); pops = pops.filter(p=> p.t > 0);
      bgGrad(ctx, W, H, '#10224a', '#1d3a6a');
      targets.forEach(o=>{ const cols = ['#ff5a5a', '#ffffff', '#ff5a5a', '#ffffff']; for(let i = 0; i < 4; i++){ ctx.fillStyle = cols[i]; ctx.beginPath(); ctx.arc(o.x, o.y, o.r*(1 - i*.22), 0, 7); ctx.fill(); } ctx.fillStyle = '#ffd23d'; ctx.beginPath(); ctx.arc(o.x, o.y, o.r*.12, 0, 7); ctx.fill(); });
      ctx.font = '800 15px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      pops.forEach(p=>{ ctx.globalAlpha = Math.max(0, p.t); ctx.fillStyle = p.col; ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.lineWidth = 3; ctx.strokeText(p.text, p.x, p.y); ctx.fillText(p.text, p.x, p.y); }); ctx.globalAlpha = 1;
    }
    cv.addEventListener('pointerdown', (e)=>{ e.preventDefault(); shoot(xOf(cv, e, W), yOf(cv, e, H)); });
    hud(); raf = requestAnimationFrame(frame);
    if(api.bot) api.bot({ k: { W, H }, over: ()=> over, targets: ()=> targets.map(o=> ({ x: o.x, y: o.y, r: o.r, age: o.age, life: o.life })) });
    return ()=>{ over = true; cancelAnimationFrame(raf); };
  }

  /* ---------- 10) ナンバードロップ(同じ数字をあわせて、どんどん大きく) ---------- */
  function gameNumDrop(stage, api){
    const COLS = 5, ROWS = 7, wrap = $('div', 'm2-wrap'), info = $('div', 'g-score', ''), nextEl = $('div', 'm5-next', ''), board = $('div', 'm5-nd'), colBtns = $('div', 'm5-nd-cols');
    wrap.append(info, nextEl, board, colBtns, $('div', 'g-hint', '数字をおとす列をタップ。同じ数字がとなりあう(下・左・右)と、合体して大きくなる！ 列がいっぱいになったら終わり')); stage.append(wrap);
    let grid = Array.from({ length: ROWS }, ()=> new Array(COLS).fill(0)), score = 0, over = false, busy = false, nextV = 2, dropped = 0, best = 2;
    const pickNext = ()=>{ const hi = Math.max(8, Math.min(best/2, 64)); const pool = []; for(let v = 2; v <= hi; v *= 2) pool.push(v, ...(v <= 8 ? [v] : [])); return pool[rnd(pool.length)]; };
    const gravity = (g)=>{ for(let c = 0; c < COLS; c++){ const col = []; for(let r = ROWS - 1; r >= 0; r--) if(g[r][c]) col.push(g[r][c]); for(let r = ROWS - 1, i = 0; r >= 0; r--, i++) g[r][c] = col[i] || 0; } };
    // 盤面のコピーに、列 c へ v をおとして、合体を最後まで進める。戻り値: { grid, gain, ok }
    function simulate(g0, c, v){
      const g = g0.map(r=> r.slice()); let r = -1;
      for(let i = ROWS - 1; i >= 0; i--) if(!g[i][c]){ r = i; break; }
      if(r < 0){ if(g[0][c] === v){ g[0][c] = v*2; return { grid: g, gain: v*2, ok: true }; } return { grid: g, gain: 0, ok: false }; }
      g[r][c] = v; let gain = 0;
      for(let guard = 0; guard < 60; guard++){
        let merged = false;
        for(let i = ROWS - 1; i >= 0 && !merged; i--) for(let j = 0; j < COLS && !merged; j++){
          const x = g[i][j]; if(!x) continue;
          const nb = [[i + 1, j], [i, j - 1], [i, j + 1], [i - 1, j]].filter(([a, b])=> a >= 0 && a < ROWS && b >= 0 && b < COLS && g[a][b] === x);
          if(nb.length){ nb.forEach(([a, b])=>{ g[a][b] = 0; }); g[i][j] = x * Math.pow(2, nb.length); gain += g[i][j]; merged = true; }
        }
        if(!merged) break; gravity(g);
      }
      return { grid: g, gain, ok: true };
    }
    const cells = []; for(let r = 0; r < ROWS; r++) for(let c = 0; c < COLS; c++){ const d = $('div', 'm5-nd-cell', ''); board.append(d); cells.push(d); }
    const paint = ()=>{ grid.forEach((row, r)=> row.forEach((v, c)=>{ const d = cells[r*COLS + c]; d.textContent = v || ''; d.className = 'm5-nd-cell' + (v ? ' v' + Math.min(11, Math.log2(v)) : ''); })); nextEl.innerHTML = `つぎ <b class="m5-nd-chip v${Math.min(11, Math.log2(nextV))}">${nextV}</b>`; info.textContent = `🔢 ${score} 点`; };
    function end(){ if(over) return; over = true; snd('gameover'); endIn(api, 700, { rating: clamp(Math.floor(score/60), 0, 100), score, better: 'high', valid: true, text: `${score} 点(最大 ${best})` }); }
    function drop(c){
      if(over || busy) return;
      const res = simulate(grid, c, nextV);
      if(!res.ok){ end(); return; }
      busy = true; grid = res.grid; score += nextV + res.gain; dropped++;
      grid.forEach(r=> r.forEach(v=>{ if(v > best) best = v; }));
      snd(res.gain ? 'coin' : 'tick'); if(res.gain >= 64){ snd('win'); vib(30); }
      nextV = pickNext(); paint();
      const full = grid[0].every(v=> v) && [0, 1, 2, 3, 4].every(cc=> !simulate(grid, cc, nextV).ok);
      setTimeout(()=>{ busy = false; if(full) end(); }, 120);
    }
    for(let c = 0; c < COLS; c++){ const b = $('button', 'm5-nd-col', '▼'); b.type = 'button'; press(b, ()=> drop(c)); colBtns.append(b); }
    const onKey = (e)=>{ const n = Number(e.key); if(n >= 1 && n <= COLS){ e.preventDefault(); drop(n - 1); } }; window.addEventListener('keydown', onKey);
    nextV = pickNext(); paint();
    if(api.bot) api.bot({ over: ()=> over, grid: ()=> grid, next: ()=> nextV, simulate, drop, busy: ()=> busy, COLS, ROWS });
    return ()=>{ over = true; window.removeEventListener('keydown', onKey); };
  }

  /* ---------- 11) カラーフラッド(左上から、色をぬりひろげて、ぜんぶ同じ色に) ---------- */
  function gameFlood(stage, api){
    const N = 12, NC = 6, LIMIT = 25, COLORS = ['#ff5a6a', '#ffb13d', '#ffe14d', '#4fd982', '#4da8ff', '#b46bff'];
    const wrap = $('div', 'm2-wrap'), info = $('div', 'g-score', ''), board = $('div', 'm5-fl'), pal = $('div', 'm5-fl-pal');
    wrap.append(info, board, pal, $('div', 'g-hint', '下の色をタップすると、左上のかたまりが、その色にかわって広がる。25手いないに、ぜんぶ同じ色にしよう！ 少ない手数ほど高得点')); stage.append(wrap);
    let g = Array.from({ length: N }, ()=> Array.from({ length: N }, ()=> rnd(NC))), movesLeft = LIMIT, over = false, score = 0;
    const cells = []; for(let r = 0; r < N; r++) for(let c = 0; c < N; c++){ const d = $('div', 'm5-fl-cell', ''); board.append(d); cells.push(d); }
    const region = (grid)=>{ const col = grid[0][0], seen = new Set(['0,0']), q = [[0, 0]]; while(q.length){ const [r, c] = q.pop(); for(const [a, b] of [[r + 1, c], [r - 1, c], [r, c + 1], [r, c - 1]]){ if(a < 0 || b < 0 || a >= N || b >= N) continue; const k = a + ',' + b; if(!seen.has(k) && grid[a][b] === col){ seen.add(k); q.push([a, b]); } } } return seen; };
    const paint = ()=>{ g.forEach((row, r)=> row.forEach((v, c)=>{ cells[r*N + c].style.background = COLORS[v]; })); const n = region(g).size; info.textContent = `🎨 のこり ${movesLeft} 手   ぬった面積 ${n} / ${N*N}`; };
    function apply(grid, col){ const reg = region(grid); const out = grid.map(r=> r.slice()); reg.forEach(k=>{ const [r, c] = k.split(',').map(Number); out[r][c] = col; }); return out; }
    function finish(win){
      if(over) return; over = true; const n = region(g).size; score = n*5 + (win ? 500 + movesLeft*100 : 0);
      snd(win ? 'win' : 'gameover'); if(win) vib([30, 40, 60]);
      endIn(api, 700, { rating: clamp(Math.floor(score/17), 0, 100), score, better: 'high', valid: true, text: win ? `クリア！ のこり ${movesLeft} 手(${score} 点)` : `${n} マスまで(${score} 点)` });
    }
    function pick(col){
      if(over || col === g[0][0]) return; g = apply(g, col); movesLeft--; snd('tick'); paint();
      if(region(g).size === N*N) finish(true); else if(movesLeft <= 0) finish(false);
    }
    COLORS.forEach((cl, i)=>{ const b = $('button', 'm5-fl-btn', ''); b.type = 'button'; b.style.background = cl; press(b, ()=> pick(i)); pal.append(b); });
    paint();
    if(api.bot) api.bot({ over: ()=> over, grid: ()=> g, pick, movesLeft: ()=> movesLeft, N, NC, apply, region: (gr)=> region(gr).size });
    return ()=>{ over = true; };
  }

  /* ---------- 12) ハノイのとう(5まいを、ぜんぶ右の棒へ。少ない手数ほど上位) ---------- */
  function gameHanoi(stage, api){
    const D = 5, wrap = $('div', 'm2-wrap'), info = $('div', 'g-score', ''), pegsEl = $('div', 'm5-hn'), msg = $('div', 'm3-msg', '');
    wrap.append(info, pegsEl, msg, $('div', 'g-hint', 'うごかしたい棒をタップ → 行き先の棒をタップ。小さい円盤の上にだけ、大きい円盤は のせられない。5まいぜんぶを右の棒へ！(いちばん少ない手数は 31 手)')); stage.append(wrap);
    const pegs = [[5, 4, 3, 2, 1], [], []]; let sel = -1, moves = 0, over = false;
    const els = [0, 1, 2].map(i=>{ const p = $('button', 'm5-peg', ''); p.type = 'button'; pegsEl.append(p); press(p, ()=> tapPeg(i)); return p; });
    const hud = ()=>{ info.textContent = `🗼 ${moves} 手   (さいてい 31 手)`; };
    function paint(){ els.forEach((p, i)=>{ p.innerHTML = '<i class="m5-pole"></i>' + pegs[i].map((d, k)=> `<b class="m5-disk d${d}" style="bottom:${k*26 + 6}px;width:${34 + d*24}px"></b>`).join(''); p.classList.toggle('sel', sel === i); }); hud(); }
    function move(a, b){
      if(a === b || !pegs[a].length) return false; const d = pegs[a][pegs[a].length - 1];
      if(pegs[b].length && pegs[b][pegs[b].length - 1] < d){ msg.textContent = '小さい円盤の上には、のせられません'; snd('bad'); return false; }
      pegs[a].pop(); pegs[b].push(d); moves++; msg.textContent = ''; snd('tick'); paint();
      if(pegs[2].length === D){ over = true; snd('win'); vib([30, 40, 60]); endIn(api, 700, { rating: clamp(Math.round(100 - (moves - 31)*2.5), 20, 100), score: moves, better: 'low', valid: true, text: `${moves} 手でクリア！` }); }
      return true;
    }
    function tapPeg(i){ if(over) return; if(sel < 0){ if(pegs[i].length){ sel = i; paint(); } } else { const a = sel; sel = -1; if(!move(a, i)) paint(); } }
    paint();
    if(api.bot) api.bot({ over: ()=> over, tapPeg, D, moves: ()=> moves, sel: ()=> sel });
    return ()=>{ over = true; };
  }

  /* ---------- あそびかた(ゲーム選択画面・はじめて遊ぶとき) ---------- */
  Object.assign(window.CBMini.howto, {
  "snowshoot": [
    "せめてくる敵(🥶👹⛄🧊)を、雪玉でぜんぶ倒すとWAVEクリア。ライフは3つ。WAVEはどこまでも続きます。",
    "ドラッグ / ←→ で左右に動く。雪玉は自動で出ます。敵が落とす弾に、あたらないように。",
    "端の列から倒すと、動きがゆっくりになります。敵が下まで来る前に、減らそう。"
  ],
  "penguinjump": [
    "ペンギンが自動でジャンプ。足場をのりついで、高く登った距離(m)で競います。下に落ちたら終わり。",
    "ドラッグ / ←→ で左右に動く。画面の端から出ると、反対側から出てきます。",
    "🟫の足場は、のると消えます。ピンクの足場は、大きくジャンプできます。"
  ],
  "sled": [
    "そりで雪の斜面をすべります。🌲や🪨にあたると終わり。❄を集めると高得点。",
    "ドラッグ / ←→ で左右に動く。",
    "どんどん速くなります。先の障害物を見て、早めによけよう。"
  ],
  "squash": [
    "壁にボールを打ちつづけます。バーで打ち返した回数で競います。ライフは3つ。",
    "ドラッグ / ←→ でバーを動かす。バーの端で打つと、角度がつきます。",
    "⭐にボールをあてると +5回ぶん。打つたびに、少しずつ速くなります。"
  ],
  "blizzard": [
    "【限定モード】氷の破片をよけつづけます。1回あたると終わり。長く生きるほど、プレミアムコインが落ちる確率が少しだけ上がります。",
    "ドラッグ / ←→ で左右に動く。",
    "❄を集めると高得点。ひとつ前の障害物ではなく、少し先を見て動こう。"
  ],
  "iceangling": [
    "氷の下の魚が、まんなかの線を通る瞬間に、そのレーンをタップして釣ります。30秒の合計点で競います。",
    "タップしたレーンに、つり糸がおります。まんなかの線の近くにいる魚が釣れます。",
    "🐟10 🐠25 🐋80点。🐡は釣ると減点。空振りは、時間が少し減ります。"
  ],
  "slotstop": [
    "3つのリールを順番にSTOPで止めて、同じ絵をそろえます。10回戦の合計点。",
    "STOPボタン(または リールをタップ / スペース)で、左から順に止まります。",
    "絵が切りかわるリズムを覚えて、目押しをしよう。7️⃣がそろうと700点！"
  ],
  "balloonpop": [
    "のぼってくるふうせんを、タップして割ります(30秒)。",
    "ふうせんをタップ。⭐は50点、🎈は10点。連続で割ると、コンボで ×5まで。",
    "💣を割ると減点で、コンボも切れます。見分けてタップしよう。"
  ],
  "pianotiles": [
    "黒い(❄の)タイルを、下のほうから順番にタップします。",
    "タイルのレーンをタップ(キーボードは D F J K)。白いところをタップしたり、見のがすと終わり。",
    "タイルの数だけ速くなります。いちばん下のタイルだけを見て、リズムよく。"
  ],
  "targetshoot": [
    "出てくるまとを、タップで撃ちます(30秒)。まん中に近いほど高得点。",
    "まとをタップ。まん中=100点、中=50点、外=20点。何もないところをタップすると −10点。",
    "まとは、だんだん縮みます。大きいうちに、まん中を狙おう。"
  ],
  "numdrop": [
    "数字のタイルを、5つの列のどれかに落とします。同じ数字が下・左・右でとなりあうと、合体して2倍(3つなら4倍)に。",
    "落とす列の「▼」をタップ(キーボードは 1〜5)。",
    "大きい数字は、すみにまとめると崩れにくいです。列がいっぱいで落とせなくなると終わり。"
  ],
  "floodit": [
    "12×12のマスの、左上のかたまりを、色をえらんでぬりひろげます。25手いないに、ぜんぶ同じ色にすれば大成功。",
    "下の色のボタンをタップ。左上のかたまりが、その色にかわって、となりの同じ色を取りこみます。",
    "残りの手数が多いほど高得点。いちばん広がる色を、先読みして選ぼう。"
  ],
  "hanoi": [
    "3本の棒のうち、左の棒にある5まいの円盤を、ぜんぶ右の棒に移します。",
    "動かしたい棒をタップ → 行き先の棒をタップ。小さい円盤の上に、大きい円盤はのせられません。",
    "最少は31手。ふつうに考えると難しいけれど、「小さい円盤から交互に動かす」とうまくいきます。"
  ]
});

  /* ---------- 登録 ---------- */
  const NEW5 = [
    { id:'snowshoot', emoji:'⛄', name:'雪玉シューター', desc:'せめてくる敵を、雪玉でうちおとせ！', unit:'点', better:'high', genre:'action', start:gameSnowShoot },
    { id:'penguinjump', emoji:'🐧', name:'ペンギンジャンプ', desc:'足場をのりついで、どこまでも高く！', unit:'m', better:'high', genre:'action', start:gamePenguinJump },
    { id:'sled', emoji:'🛷', name:'そりレース', desc:'木や岩をよけて、雪の斜面をすべりぬけろ', unit:'点', better:'high', genre:'action', start:gameSled },
    { id:'squash', emoji:'🏓', name:'アイススカッシュ', desc:'ボールを打ちつづけろ。だんだん速くなる！', unit:'回', better:'high', genre:'reflex', start:gameSquash },
    { id:'blizzard', emoji:'🌨', name:'ブリザード・ラッシュ', desc:'【限定】吹きつける氷を、よけつづけろ', unit:'点', better:'high', genre:'action', start:gameBlizzard, limited:true },
    { id:'iceangling', emoji:'🎣', name:'氷上つり', desc:'まんなかを通る瞬間に、つり糸をたらせ！', unit:'匹', better:'high', genre:'reflex', start:gameIceAngling },
    { id:'slotstop', emoji:'🎰', name:'スロットストップ', desc:'目押しで、7️⃣をそろえろ！ 10回戦', unit:'点', better:'high', genre:'reflex', start:gameSlotStop },
    { id:'balloonpop', emoji:'🎈', name:'ふうせんわり', desc:'💣をさけて、ふうせんを割りまくれ(30秒)', unit:'点', better:'high', genre:'reflex', start:gameBalloon },
    { id:'pianotiles', emoji:'🎹', name:'ゆきのピアノ', desc:'黒いタイルだけをタップ。どんどん速くなる', unit:'枚', better:'high', genre:'reflex', start:gamePiano },
    { id:'targetshoot', emoji:'🎯', name:'ゆきだまターゲット', desc:'まとのまん中をねらえ！(30秒)', unit:'点', better:'high', genre:'reflex', start:gameTargetShoot },
    { id:'numdrop', emoji:'🔢', name:'ナンバードロップ', desc:'同じ数字を合体させて、どんどん大きく！', unit:'点', better:'high', genre:'puzzle', start:gameNumDrop },
    { id:'floodit', emoji:'🎨', name:'カラーフラッド', desc:'色をぬりひろげて、ぜんぶ同じ色にしよう', unit:'点', better:'high', genre:'puzzle', start:gameFlood },
    { id:'hanoi', emoji:'🗼', name:'ハノイのとう', desc:'円盤を、少ない手数で右の棒へうつそう', unit:'手', better:'low', genre:'brain', start:gameHanoi }
  ];
  NEW5.forEach(g=> window.CBMini.register({ ...g, isNew: true }));
})();
