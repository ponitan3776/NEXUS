# -*- coding: utf-8 -*-
"""
🕹 ミニゲームのランキング

  POST /api/mini/score    {game, score}        自己ベストを記録(ログイン必須)
  GET  /api/mini/ranking?game=g2048            上位20人 + 自分の順位
  GET  /api/mini/summary                       全ゲームの「自分の順位」一覧(メニュー表示用)

* 「高いほど良い」ゲームと「低いほど良い」ゲームがあり、ここで決める(クライアントの自己申告は信用しない)
* ありえない値は無効として捨てる(簡易的な不正対策)。クライアントがコイン等を自己申告する作りなので、厳密な対策ではない
"""
from flask import request, jsonify

import season

BP_XP_PER_LEVEL = 1000                      # (旧)
bp_level_of = lambda xp: int(xp or 0) // 1000 + 1   # app.py が新しい計算(season.level_of)を入れてくれる

# game: (better, min, max, 単位)
#   better='high' → 大きいほど上位 / 'low' → 小さいほど上位
#   v4.2: 記録の制限をすべて撤廃。max=None は「上限なし」、min は 0(マイナスだけは無効)。数字を足すと、また制限をかけられる
GAMES = {
    'g2048':  ('high', 0, None, '点'),    # 2048(スコア)
    'snake':  ('high', 0, None,       '個'),    # 15×15マスなので最大でも220個
    'memory': ('low', 0, None,       '手'),    # 8組なので最短8手
    'whack':  ('high', 0, None,      '点'),    # 30秒
    'mines':  ('low', 0, None,      'ms'),    # 勝ったときのクリア時間(ミリ秒。v4.3 から)
    'flight': ('high', 0, None,      '枚'),
    # --- v3.6 で追加 ---
    'dino':     ('high', 0, None, '点'),     # ゴースト・ラン(走った距離)
    'breakout': ('high', 0, None, '点'),     # かぼちゃブロック崩し
    'simon':    ('high', 0, None,    'ラウンド'),  # ろうそくシモン
    'reflex':   ('low', 0, None,  'ms'),     # ガイコツ反射神経(5回の平均)
    'catch':    ('high', 0, None,  '点'),     # キャンディキャッチ
    'math':     ('high', 0, None,   '問'),     # ばけばけ計算
    'maze':     ('low', 0, None,  'ms'),     # こおりの迷宮(ミリ秒。v4.3 から。最低秒数の制限はなし)
    'slide':    ('low', 0, None,   '手'),     # スライドパズル
    'lights':   ('low', 0, None,   '手'),     # ともしびライツアウト
    'numtouch': ('low', 0, None,  'ms'),     # ナンバータッチ(ミリ秒。v4.3 から。以前は0.1秒単位)
    'stroop':   ('high', 0, None,   '問'),     # いろいろモンスター
    'stack':    ('high', 0, None,   '段'),     # ホーンテッド・スタック
    # --- v3.9 パート3 で追加 ---
    'tapspeed':  ('high', 0, None, '回'),     # 10秒れんだ(スコア上限なし。max=None は「上限を設けない」)
    'timing':    ('high', 0, None,  '点'),      # ぴったりストップ(5回・最大500点)
    'oddone':    ('high', 0, None,  '問'),      # ちがうのはどれ？(30秒)
    'sortg':     ('high', 0, None,  '問'),      # おばけ仕分け(30秒)
    'highlow':   ('high', 0, None,   '連勝'),    # ハイ＆ロー
    'rps':       ('high', 0, None,   '連勝'),    # おばけじゃんけん
    'pumpcount': ('high', 0, None,   '問'),      # かぼちゃ数え
    'holdexact': ('low', 0, None, 'ms'),      # ぴったり5秒(誤差)
    # --- v4.0 パート3 拡張で追加 ---
    'batdodge': ('high', 0, None, '本'),       # つららよけ
    'glowmem':  ('high', 0, None,   'ラウンド'), # ともしびメモリー
    'rhythm':   ('high', 0, None, '点'),       # ガイコツ・ビート
    'puffpump': ('high', 0, None, '点'),       # かぼちゃふくらまし
    'wordscr':  ('high', 0, None,   '語'),       # もじならべ
    # ---- v4.3 で追加(パート5)。下限0・上限なし ----
    'snowshoot':   ('high', 0, None, '点'),      # 雪玉シューター
    'penguinjump': ('high', 0, None, 'm'),       # ペンギンジャンプ(登った高さ)
    'sled':        ('high', 0, None, '点'),      # そりレース
    'squash':      ('high', 0, None, '回'),      # アイススカッシュ
    'blizzard':    ('high', 0, None, '点'),      # ブリザード・ラッシュ(限定モード)
    'iceangling':  ('high', 0, None, '匹'),      # 氷上つり
    'slotstop':    ('high', 0, None, '点'),      # スロットストップ
    'balloonpop':  ('high', 0, None, '点'),      # ふうせんわり
    'pianotiles':  ('high', 0, None, '枚'),      # ゆきのピアノ
    'targetshoot': ('high', 0, None, '点'),      # ゆきだまターゲット
    'numdrop':     ('high', 0, None, '点'),      # ナンバードロップ
    'floodit':     ('high', 0, None, '点'),      # カラーフラッド
    'hanoi':       ('low',  0, None, '手'),      # ハノイのとう(少ない手数ほど上位)
}


def validate(game, score):
    """(ok, score:int) を返す。不明なゲーム・数字でない値・マイナスは ok=False。
    記録の上限/下限は GAMES で決める(v4.2 からは、上限なし・下限0 / v4.3 からは桁数の制限も300桁だけ)"""
    spec = GAMES.get(game)
    if not spec:
        return False, 0
    try:
        if isinstance(score, bool):
            return False, 0
        if isinstance(score, float):
            if score != score or score in (float('inf'), float('-inf')):      # NaN・無限大は数ではない
                return False, 0
            s = int(score)
        elif isinstance(score, int):
            s = score
        else:
            s = season.parse_big(score)                                       # '123456789012345678901234567890' のような文字列もOK
    except (TypeError, ValueError, OverflowError):
        return False, 0
    _, lo, hi, _ = spec
    if (lo is not None and s < lo) or (hi is not None and s > hi):
        return False, 0
    if s < 0 or s > season.BIG_MAX:        # v4.3: マイナスと、300桁を超える値だけを捨てる(DBは桁数制限なしの NUMERIC なのでエラーにならない)
        return False, 0
    return True, s


# ---------- DB(テストで差し替えやすいよう分離) ----------
def db_upsert(db_query, game, user, score, better):
    fn = 'GREATEST' if better == 'high' else 'LEAST'
    rows = db_query(
        f"INSERT INTO mini_scores (game, user_id, best, plays) VALUES (%s, %s, %s, 1) "
        f"ON CONFLICT (game, user_id) DO UPDATE SET best = {fn}(mini_scores.best, EXCLUDED.best), "
        f"plays = mini_scores.plays + 1, updated_at = NOW() RETURNING best", [game, user, score])
    return int(rows[0]['best']) if rows else score


def db_top(db_query, game, better, limit=20):
    order = 'DESC' if better == 'high' else 'ASC'
    rows = db_query(f"SELECT m.user_id, m.best, u.display_name, u.icon, u.battlepass_xp FROM mini_scores m LEFT JOIN users u ON u.id = m.user_id "
                    f"WHERE m.game = %s ORDER BY m.best {order}, m.updated_at ASC LIMIT %s", [game, limit])
    return [{'id': r['user_id'], 'name': r.get('display_name') or r['user_id'], 'icon': r.get('icon') or '', 'lv': bp_level_of(r.get('battlepass_xp')), 'score': int(r['best'])} for r in rows]


def db_mine(db_query, game, user, better):
    """(自分のベスト or None, 順位 or None)"""
    mine = db_query("SELECT best FROM mini_scores WHERE game = %s AND user_id = %s", [game, user])
    if not mine:
        return None, None
    best = int(mine[0]['best'])
    cmp_ = '>' if better == 'high' else '<'
    n = db_query(f"SELECT COUNT(*) AS n FROM mini_scores WHERE game = %s AND best {cmp_} %s", [game, best])
    return best, int(n[0]['n']) + 1


def register(app, db_query, require_auth, ApiError):
    def fail(e):
        return jsonify({'error': e.message}), e.status

    @app.post('/api/mini/score')
    def mini_score():
        try:
            user = require_auth()
            b = request.get_json(silent=True) or {}
            game = b.get('game')
            ok, score = validate(game, b.get('score'))
            if not ok:
                return jsonify({'ok': False, 'ignored': True})       # 範囲外は静かに無視(エラーにはしない)
            better = GAMES[game][0]
            best = db_upsert(db_query, game, user, score, better)
            _, rank = db_mine(db_query, game, user, better)
            return jsonify({'ok': True, 'best': best, 'rank': rank})
        except ApiError as e:
            return fail(e)
        except Exception as err:
            print(f'mini score error: {err}')
            return jsonify({'error': 'サーバーエラー'}), 500

    @app.get('/api/mini/ranking')
    def mini_ranking():
        try:
            game = request.args.get('game')
            if game not in GAMES:
                raise ApiError('ゲームが不明です', 400)
            better, _, _, unit = GAMES[game]
            top = db_top(db_query, game, better)
            me = None
            try:
                user = require_auth()
                best, rank = db_mine(db_query, game, user, better)
                me = {'id': user, 'best': best, 'rank': rank}
            except ApiError:
                pass                                                   # 未ログインでも一覧は見られる
            return jsonify({'game': game, 'better': better, 'unit': unit, 'ranking': top, 'me': me})
        except ApiError as e:
            return fail(e)
        except Exception as err:
            print(f'mini ranking error: {err}')
            return jsonify({'error': 'サーバーエラー'}), 500

    @app.get('/api/mini/summary')
    def mini_summary():
        try:
            user = require_auth()
            out = {}
            for game, (better, _, _, unit) in GAMES.items():
                best, rank = db_mine(db_query, game, user, better)
                out[game] = {'best': best, 'rank': rank, 'unit': unit}
            return jsonify({'games': out})
        except ApiError as e:
            return fail(e)
        except Exception as err:
            print(f'mini summary error: {err}')
            return jsonify({'error': 'サーバーエラー'}), 500
