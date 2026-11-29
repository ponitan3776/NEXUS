# -*- coding: utf-8 -*-
"""
🔗 リンク共有所(v4.4)
  自分が作ったゲームなどのリンクを共有して、みんながレビュー(★1〜5 + ひとこと)を書ける場所。
  * NEXUS のイベント・ミッション・コイン・XP などには一切つながない(独立した画面)
  * Gemini のリンクだけ「安全」扱い。それ以外のリンクは、開く前に警告(運営は責任を負わない)を出す
    → 判定は **サーバー** が行い(`safe` を返す)、画面はそれに従う

  GET    /api/hub/posts?sort=new|top&q=        一覧(ゲストも閲覧OK)。各投稿に平均評価・最新レビュー3件
  GET    /api/hub/posts/<id>                   1件(レビュー全件・最大100)
  POST   /api/hub/posts {title,url,description}        投稿(ログイン必須)
  DELETE /api/hub/posts/<id>                   投稿の削除(本人 or 管理者)
  POST   /api/hub/posts/<id>/review {rating,comment}   レビュー(1人1件・やり直し可・自分の投稿には不可)
  DELETE /api/hub/posts/<id>/review?user=      レビューの削除(本人 / 管理者は ?user= で他人のも)

  👑 管理者だけ(公式マーク)
  GET    /api/hub/admin/official               公式マークの人 + 「評価が高い人」の候補
  POST   /api/hub/admin/official {userId,on}   公式マークを付ける / 外す
"""
import re
from urllib.parse import urlsplit

from flask import request, jsonify

import titles as T

# ---------------------------------------------------------------- 設定(ここを変えるだけで調整できる)
# 「安全」とみなすリンク先。ホスト名が完全一致、または、そのサブドメインのときだけ(gemini.google.com.evil.com は不可)
SAFE_HOSTS = ('gemini.google.com', 'gemini.google')
# ホスト名 → 許可するパスの先頭(短縮リンク g.co は gemini の共有だけ許可)
SAFE_PATH_HOSTS = {'g.co': '/gemini'}

TITLE_MAX, URL_MAX, DESC_MAX, COMMENT_MAX = 40, 500, 200, 200
MAX_POSTS_PER_USER = 20            # 1人が出せる投稿の数
POST_PER_HOUR = 5                  # 1時間に出せる投稿の数
REVIEW_PER_HOUR = 40               # 1時間に書けるレビューの数
LIST_LIMIT = 60
INLINE_REVIEWS = 3                 # 一覧に出すレビューの数(「すべて見る」で全件)
DETAIL_REVIEWS = 100
# 公式マーク候補の目安(その人の投稿に付いたレビューの平均が高く、数も足りている人)
CAND_MIN_REVIEWS = 3
CAND_MIN_AVG = 4.0

INIT_SQL = """
CREATE TABLE IF NOT EXISTS hub_posts (
    id SERIAL PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '', created_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS hub_posts_user_idx ON hub_posts (user_id);
CREATE TABLE IF NOT EXISTS hub_reviews (
    post_id INTEGER NOT NULL REFERENCES hub_posts(id) ON DELETE CASCADE, user_id TEXT NOT NULL,
    rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5), comment TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP DEFAULT NOW(), PRIMARY KEY (post_id, user_id)
);
CREATE INDEX IF NOT EXISTS hub_reviews_user_idx ON hub_reviews (user_id);
CREATE TABLE IF NOT EXISTS hub_official (
    user_id TEXT PRIMARY KEY, granted_at TIMESTAMP DEFAULT NOW()
);
ALTER TABLE hub_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub_official ENABLE ROW LEVEL SECURITY;
"""


def init_tables(db_execute):
    db_execute(INIT_SQL)


# ===================== 検証ヘルパー(テストしやすいよう外に出す) =====================
_BAD_TEXT = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f<>]')


def clean_text(raw, max_len, what, required=True):
    s = re.sub(r'[ \t\u3000]+', ' ', str(raw or '').replace('\r', '')).strip()
    if _BAD_TEXT.search(s):
        raise ValueError(f'{what}に使えない文字が入っています(< > など)')
    if required and not s:
        raise ValueError(f'{what}を入力してください')
    if len(s) > max_len:
        raise ValueError(f'{what}は{max_len}文字までです')
    return s


def clean_url(raw):
    """URL を整える。http / https だけ。https:// が無ければ補う。不正なら ValueError"""
    s = str(raw or '').strip()
    if not s:
        raise ValueError('リンクを入力してください')
    if len(s) > URL_MAX:
        raise ValueError(f'リンクが長すぎます({URL_MAX}文字まで)')
    if re.search(r'[\s\x00-\x1f\x7f<>"\'`\\]', s):
        raise ValueError('リンクに使えない文字が入っています')
    if '://' not in s:
        s = 'https://' + s
    try:
        p = urlsplit(s)
        host = (p.hostname or '').lower().rstrip('.')
        p.port                                               # 不正なポートはここで例外
    except ValueError:
        raise ValueError('リンクの形が正しくありません')
    if p.scheme not in ('http', 'https'):
        raise ValueError('リンクは http:// か https:// で始まるものだけです')
    if p.username is not None or p.password is not None or '@' in (p.netloc or ''):
        raise ValueError('ユーザー名つきのリンクは使えません')
    if not host or '.' not in host or len(host) > 253:
        raise ValueError('リンクの形が正しくありません')
    return s


def host_of(url):
    try:
        return (urlsplit(url).hostname or '').lower().rstrip('.')
    except ValueError:
        return ''


def is_safe_url(url):
    """Gemini のリンクだけ True(それ以外は、開く前に警告)。https のみ"""
    try:
        p = urlsplit(url)
    except ValueError:
        return False
    host = (p.hostname or '').lower().rstrip('.')
    if p.scheme != 'https' or not host or p.username is not None or p.password is not None:
        return False
    for d in SAFE_HOSTS:
        if host == d or host.endswith('.' + d):
            return True
    pre = SAFE_PATH_HOSTS.get(host)
    if pre:
        path = p.path or ''
        return path == pre or path.startswith(pre + '/')
    return False


def clean_rating(raw):
    try:
        n = int(raw)
    except (TypeError, ValueError):
        raise ValueError('評価(★1〜5)を選んでください')
    if not 1 <= n <= 5:
        raise ValueError('評価は★1〜5です')
    return n


def set_official(db_query, target, on):
    """公式マークを付ける/外す(管理者コマンド・画面の両方から使う)。ユーザーがいなければ ValueError"""
    if not target or not db_query('SELECT 1 FROM users WHERE id = %s', [target]):
        raise ValueError('そのユーザーが見つかりません')
    if on:
        db_query('INSERT INTO hub_official (user_id) VALUES (%s) ON CONFLICT (user_id) DO NOTHING RETURNING user_id', [target])
    else:
        db_query('DELETE FROM hub_official WHERE user_id = %s RETURNING user_id', [target])


def official_text(db_query):
    rows = db_query("SELECT o.user_id AS id, u.display_name AS name FROM hub_official o LEFT JOIN users u ON u.id = o.user_id ORDER BY o.granted_at DESC")
    if not rows:
        return '✔ 公式マークの人はまだいません。/official <ID> on で付けられます'
    return f'✔ 公式マークの人({len(rows)}人):\n' + '\n'.join(f"  {r['id']}" + (f"({r['name']})" if r.get('name') else '') for r in rows)


# ===================== API =====================
def register(app, db_query, require_auth, optional_user, ApiError, admin_id):
    def fail(e):
        return jsonify({'error': e.message}), e.status

    def guard(fn):
        def wrapper(*a, **k):
            try:
                return fn(*a, **k)
            except ApiError as e:
                return fail(e)
            except ValueError as e:
                return jsonify({'error': str(e)}), 400
            except Exception as err:
                print(f'hub error ({fn.__name__}): {err}')
                return jsonify({'error': 'サーバーエラー'}), 500
        wrapper.__name__ = fn.__name__
        return wrapper

    def require_admin():
        uid = require_auth()
        if uid != admin_id:
            raise ApiError('管理者権限がありません', 403)
        return uid

    def viewer():
        u = optional_user()
        return None if (not u or u == 'ゲスト') else u

    def require_member():
        """ログイン中で、利用停止になっていない人"""
        uid = require_auth()
        rows = db_query('SELECT COALESCE(banned, FALSE) AS banned FROM users WHERE id = %s', [uid])
        if not rows:
            raise ApiError('ユーザーが見つかりません', 404)
        if rows[0]['banned'] and uid != admin_id:
            raise ApiError('このアカウントは利用できません', 403)
        return uid

    def who(uid, name, icon, equipped, official):
        return {'id': uid, 'name': name or uid, 'icon': icon or '', 'official': bool(official),
                'title': T.view_of(equipped, uid, admin_id)}

    def build_posts(rows, me):
        """投稿の行 → 画面用の dict(最新レビューつき)"""
        if not rows:
            return []
        ids = [r['id'] for r in rows]
        rv = db_query(
            "SELECT * FROM (SELECT v.post_id, v.user_id, v.rating, v.comment, v.updated_at, u.display_name, u.icon, u.equipped_title, "
            "(o.user_id IS NOT NULL) AS official, ROW_NUMBER() OVER (PARTITION BY v.post_id ORDER BY v.updated_at DESC) AS rn "
            "FROM hub_reviews v LEFT JOIN users u ON u.id = v.user_id LEFT JOIN hub_official o ON o.user_id = v.user_id "
            "WHERE v.post_id = ANY(%s)) x WHERE x.rn <= %s ORDER BY x.post_id, x.rn", [ids, INLINE_REVIEWS])
        by_post = {}
        for v in rv:
            by_post.setdefault(v['post_id'], []).append(review_json(v))
        mine = {}
        if me:
            for m in db_query('SELECT post_id, rating, comment FROM hub_reviews WHERE user_id = %s AND post_id = ANY(%s)', [me, ids]):
                mine[m['post_id']] = {'rating': int(m['rating']), 'comment': m['comment']}
        out = []
        for r in rows:
            n = int(r['n'] or 0)
            out.append({
                'id': r['id'], 'title': r['title'], 'url': r['url'], 'host': host_of(r['url']),
                'safe': is_safe_url(r['url']), 'description': r['description'],
                'createdAt': r['created_at'].isoformat() if r.get('created_at') else None,
                'author': who(r['user_id'], r.get('display_name'), r.get('icon'), r.get('equipped_title'), r.get('official')),
                'avg': round(float(r['avg']), 2) if n else None, 'count': n,
                'reviews': by_post.get(r['id'], []), 'mine': mine.get(r['id']),
                'canDelete': bool(me) and (me == r['user_id'] or me == admin_id),
            })
        return out

    def review_json(v):
        return {'postId': v['post_id'], 'rating': int(v['rating']), 'comment': v['comment'],
                'at': v['updated_at'].isoformat() if v.get('updated_at') else None,
                'user': who(v['user_id'], v.get('display_name'), v.get('icon'), v.get('equipped_title'), v.get('official'))}

    POSTS_SQL = (
        "SELECT p.id, p.user_id, p.title, p.url, p.description, p.created_at, u.display_name, u.icon, u.equipped_title, "
        "(o.user_id IS NOT NULL) AS official, "
        "(SELECT COUNT(*) FROM hub_reviews v WHERE v.post_id = p.id) AS n, "
        "(SELECT AVG(v.rating) FROM hub_reviews v WHERE v.post_id = p.id) AS avg "
        "FROM hub_posts p LEFT JOIN users u ON u.id = p.user_id LEFT JOIN hub_official o ON o.user_id = p.user_id {where} {order} LIMIT %s")

    # ---------------------------------------------------------------- 一覧・1件
    @app.get('/api/hub/posts')
    @guard
    def hub_posts():
        me = viewer()
        sort = request.args.get('sort') or 'new'
        q = (request.args.get('q') or '').strip()[:30]
        where, params = '', []
        if q:
            esc = re.sub(r'([%_\\])', r'\\\1', q)
            where = "WHERE (p.title ILIKE %s OR p.description ILIKE %s OR COALESCE(u.display_name, p.user_id) ILIKE %s)"
            params += [f'%{esc}%'] * 3
        # 「高評価順」: レビューが少ないものが運で上に来ないよう、平均を少し控えめに補正(ベイズ平均: レビュー2件ぶんの★3を足す)
        order = ('ORDER BY (COALESCE((SELECT SUM(v.rating) FROM hub_reviews v WHERE v.post_id = p.id), 0) + 6.0) / '
                 '((SELECT COUNT(*) FROM hub_reviews v WHERE v.post_id = p.id) + 2.0) DESC, p.id DESC') if sort == 'top' else 'ORDER BY p.id DESC'
        rows = db_query(POSTS_SQL.format(where=where, order=order), params + [LIST_LIMIT])
        return jsonify({'posts': build_posts(rows, me), 'canPost': bool(me), 'isAdmin': me == admin_id,
                        'limits': {'title': TITLE_MAX, 'desc': DESC_MAX, 'comment': COMMENT_MAX, 'maxPosts': MAX_POSTS_PER_USER}})

    @app.get('/api/hub/posts/<int:pid>')
    @guard
    def hub_post(pid):
        me = viewer()
        rows = db_query(POSTS_SQL.format(where='WHERE p.id = %s', order=''), [pid, 1])
        if not rows:
            raise ApiError('その投稿は見つかりません', 404)
        post = build_posts(rows, me)[0]
        rv = db_query(
            "SELECT v.post_id, v.user_id, v.rating, v.comment, v.updated_at, u.display_name, u.icon, u.equipped_title, "
            "(o.user_id IS NOT NULL) AS official FROM hub_reviews v LEFT JOIN users u ON u.id = v.user_id "
            "LEFT JOIN hub_official o ON o.user_id = v.user_id WHERE v.post_id = %s ORDER BY v.updated_at DESC LIMIT %s", [pid, DETAIL_REVIEWS])
        post['reviews'] = [review_json(v) for v in rv]
        return jsonify({'post': post})

    # ---------------------------------------------------------------- 投稿
    @app.post('/api/hub/posts')
    @guard
    def hub_create():
        uid = require_member()
        b = request.get_json(silent=True) or {}
        title = clean_text(b.get('title'), TITLE_MAX, 'タイトル')
        url = clean_url(b.get('url'))
        desc = clean_text(b.get('description'), DESC_MAX, '説明', required=False)
        total = db_query('SELECT COUNT(*) AS n FROM hub_posts WHERE user_id = %s', [uid])[0]['n']
        if uid != admin_id and total >= MAX_POSTS_PER_USER:
            raise ApiError(f'投稿は1人{MAX_POSTS_PER_USER}件までです。古いものを消してから投稿してください', 429)
        recent = db_query("SELECT COUNT(*) AS n FROM hub_posts WHERE user_id = %s AND created_at > NOW() - INTERVAL '1 hour'", [uid])[0]['n']
        if uid != admin_id and recent >= POST_PER_HOUR:
            raise ApiError('短い時間に投稿しすぎです。少し待ってからもう一度どうぞ', 429)
        if db_query('SELECT 1 FROM hub_posts WHERE user_id = %s AND url = %s', [uid, url]):
            raise ValueError('そのリンクは、もう投稿しています')
        rows = db_query('INSERT INTO hub_posts (user_id, title, url, description) VALUES (%s, %s, %s, %s) RETURNING id', [uid, title, url, desc])
        pid = rows[0]['id']
        post = build_posts(db_query(POSTS_SQL.format(where='WHERE p.id = %s', order=''), [pid, 1]), uid)[0]
        return jsonify({'ok': True, 'post': post})

    @app.delete('/api/hub/posts/<int:pid>')
    @guard
    def hub_delete(pid):
        uid = require_auth()
        rows = db_query('SELECT user_id FROM hub_posts WHERE id = %s', [pid])
        if not rows:
            raise ApiError('その投稿は見つかりません', 404)
        if rows[0]['user_id'] != uid and uid != admin_id:
            raise ApiError('消せるのは自分の投稿だけです', 403)
        db_query('DELETE FROM hub_posts WHERE id = %s RETURNING id', [pid])      # レビューも一緒に消える(CASCADE)
        return jsonify({'ok': True})

    # ---------------------------------------------------------------- レビュー
    @app.post('/api/hub/posts/<int:pid>/review')
    @guard
    def hub_review(pid):
        uid = require_member()
        b = request.get_json(silent=True) or {}
        rating = clean_rating(b.get('rating'))
        comment = clean_text(b.get('comment'), COMMENT_MAX, 'ひとこと', required=False)
        rows = db_query('SELECT user_id FROM hub_posts WHERE id = %s', [pid])
        if not rows:
            raise ApiError('その投稿は見つかりません', 404)
        if rows[0]['user_id'] == uid:
            raise ApiError('自分の投稿には、レビューを書けません', 403)
        has = db_query('SELECT 1 FROM hub_reviews WHERE post_id = %s AND user_id = %s', [pid, uid])
        if not has:                      # 新しく書くときだけ、回数を数える(書き直しは何度でも)
            recent = db_query("SELECT COUNT(*) AS n FROM hub_reviews WHERE user_id = %s AND created_at > NOW() - INTERVAL '1 hour'", [uid])[0]['n']
            if uid != admin_id and recent >= REVIEW_PER_HOUR:
                raise ApiError('短い時間にレビューを書きすぎです。少し待ってからもう一度どうぞ', 429)
        db_query('INSERT INTO hub_reviews (post_id, user_id, rating, comment) VALUES (%s, %s, %s, %s) '
                 'ON CONFLICT (post_id, user_id) DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, updated_at = NOW() RETURNING post_id',
                 [pid, uid, rating, comment])
        post = build_posts(db_query(POSTS_SQL.format(where='WHERE p.id = %s', order=''), [pid, 1]), uid)[0]
        return jsonify({'ok': True, 'post': post})

    @app.delete('/api/hub/posts/<int:pid>/review')
    @guard
    def hub_review_delete(pid):
        uid = require_auth()
        target = (request.args.get('user') or '').strip() or uid
        if target != uid and uid != admin_id:
            raise ApiError('消せるのは自分のレビューだけです', 403)
        db_query('DELETE FROM hub_reviews WHERE post_id = %s AND user_id = %s RETURNING post_id', [pid, target])
        rows = db_query(POSTS_SQL.format(where='WHERE p.id = %s', order=''), [pid, 1])
        return jsonify({'ok': True, 'post': build_posts(rows, uid)[0] if rows else None})

    # ---------------------------------------------------------------- 👑 公式マーク
    @app.get('/api/hub/admin/official')
    @guard
    def hub_official_list():
        require_admin()
        officials = db_query("SELECT o.user_id AS id, u.display_name AS name, o.granted_at FROM hub_official o "
                             "LEFT JOIN users u ON u.id = o.user_id ORDER BY o.granted_at DESC")
        cands = db_query(
            "SELECT p.user_id AS id, u.display_name AS name, COUNT(v.rating) AS n, AVG(v.rating) AS avg, COUNT(DISTINCT p.id) AS posts, "
            "(o.user_id IS NOT NULL) AS official FROM hub_posts p JOIN hub_reviews v ON v.post_id = p.id "
            "LEFT JOIN users u ON u.id = p.user_id LEFT JOIN hub_official o ON o.user_id = p.user_id "
            "WHERE p.user_id <> %s GROUP BY p.user_id, u.display_name, o.user_id "
            "HAVING COUNT(v.rating) >= %s AND AVG(v.rating) >= %s ORDER BY AVG(v.rating) DESC, COUNT(v.rating) DESC LIMIT 30",
            [admin_id, CAND_MIN_REVIEWS, CAND_MIN_AVG])
        return jsonify({
            'officials': [{'id': r['id'], 'name': r.get('name') or r['id']} for r in officials],
            'candidates': [{'id': r['id'], 'name': r.get('name') or r['id'], 'reviews': int(r['n']), 'avg': round(float(r['avg']), 2),
                            'posts': int(r['posts']), 'official': bool(r['official'])} for r in cands],
            'rule': {'minReviews': CAND_MIN_REVIEWS, 'minAvg': CAND_MIN_AVG}})

    @app.post('/api/hub/admin/official')
    @guard
    def hub_official_set():
        require_admin()
        b = request.get_json(silent=True) or {}
        target = str(b.get('userId') or '').strip()
        on = bool(b.get('on'))
        try:
            set_official(db_query, target, on)
        except ValueError as e:
            raise ApiError(str(e), 404)
        return jsonify({'ok': True, 'userId': target, 'on': on})
