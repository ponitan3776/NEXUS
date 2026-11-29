"""
NEXUS サーバー (Python / Flask 版)
元は Node.js / Express で書かれていた server.js を、機能・挙動をできるだけ
そのまま保ったうえで Python に移植したものです。
フロントエンド(index.html / styles.css / script.js)は変更していません。
"""
import os
import re
import unicodedata
import json
import base64
import random
import string
import secrets
import hashlib
import hmac
import threading
import time
import gzip
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import jwt
import bcrypt
import requests
import psycopg2
from flask import Flask, request, jsonify, g, has_request_context, redirect
from flask_cors import CORS
from psycopg2 import pool as pg_pool
import psycopg2.extensions as _pgext
from psycopg2.extras import RealDictCursor
from apscheduler.schedulers.background import BackgroundScheduler

# ===================== 巨大な数(v4.3) =====================
# コイン・XP・スコアなどの列は、桁数に制限のない NUMERIC(DBの BIGINT は約9.2×10^18 で「out of range」エラーになっていた)。
# NUMERIC は psycopg2 だと Decimal で返ってくるので、小数点のないものは Python の int(桁数の制限なし)に変換して受け取る。
def _numeric_to_py(value, cur):
    if value is None:
        return None
    if '.' in value or 'e' in value or 'E' in value or value in ('NaN', 'Infinity', '-Infinity'):
        try:
            f = float(value)
            return int(f) if f == int(f) else f
        except Exception:
            return 0
    return int(value)


_pgext.register_type(_pgext.new_type(_pgext.DECIMAL.values, 'NX_NUMERIC_INT', _numeric_to_py))

# ===================== 基本設定 =====================
app = Flask(__name__)

# GitHub Pages など、フロントエンドを置くオリジンだけに絞りたい場合は
# 環境変数 ALLOWED_ORIGINS にカンマ区切りで指定する(例: https://ユーザー名.github.io)。
# 未設定なら従来どおり全オリジン許可。
_allowed = [o.strip() for o in os.environ.get('ALLOWED_ORIGINS', '').split(',') if o.strip()]
# max_age: ブラウザに「事前確認(プリフライト)の結果」を覚えさせる。無いと、GitHub Pages → Render の呼び出しのたびに
#          本番のリクエストの前に OPTIONS が1往復余計に走っていた(Chromeは最大2時間まで覚える)
CORS(app, origins=_allowed or '*', max_age=7200, expose_headers=['Server-Timing'])

DATABASE_URL = os.environ.get('DATABASE_URL')
JWT_SECRET = os.environ.get('JWT_SECRET', 'your-secret-key')

# ★管理者アカウントのID(2026-10: 'spirit' → 'vortx' に変更)。
#   ここを1箇所変えるだけで管理者判定・全スキン無料付与などが全て切り替わる。
#   旧管理者 LEGACY_ADMIN_ID のアカウントは、起動時に自動でこのIDへ引っ越す(migrate_admin_id)。
ADMIN_USER_ID = 'vortx'
LEGACY_ADMIN_ID = 'spirit'

def _clean_webhook(raw):
    """環境変数に貼ったURLの、前後の空白・改行・引用符を取り除く(コピー時に混ざりやすく、これだけで送信エラーになる)。"""
    u = (raw or '').strip().strip('\'"').strip()
    u = u.split()[0] if u else ''
    return u.replace('://discordapp.com/', '://discord.com/')


DISCORD_WEBHOOK_AUTH = _clean_webhook(os.environ.get('DISCORD_WEBHOOK_AUTH'))
DISCORD_WEBHOOK_LOGIN = _clean_webhook(os.environ.get('DISCORD_WEBHOOK_LOGIN'))
DISCORD_WEBHOOK_FEATURE_REQUEST = _clean_webhook(os.environ.get('DISCORD_WEBHOOK_FEATURE_REQUEST'))
DISCORD_WEBHOOK_BUG_REPORT = _clean_webhook(os.environ.get('DISCORD_WEBHOOK_BUG_REPORT'))
# 🪪 IDが変更されたときの通知先。未設定なら DISCORD_WEBHOOK_AUTH(新規登録と同じチャンネル)に送る
DISCORD_WEBHOOK_ID_CHANGE = _clean_webhook(os.environ.get('DISCORD_WEBHOOK_ID_CHANGE'))

if not DATABASE_URL:
    print('❌ 環境変数 DATABASE_URL が設定されていません。RenderのEnvironmentタブでSupabaseの接続文字列を設定してください。')
if JWT_SECRET == 'your-secret-key':
    print('⚠️ JWT_SECRET が未設定です。必ず推測されにくい値を環境変数に設定してください。')

# ===================== DB接続プール(Supabase Postgres) =====================
# DATABASE_URL には Supabase の「Session pooler」または「Transaction pooler」の接続文字列を使う。
# (Renderの無料プランはIPv4のみのため、IPv6専用の Direct connection は使えない)
# Supabase は SSL 必須。プーラーが長時間アイドルの接続を切ることがあるため、
# TCP keepalive を有効にし、切れた接続は捨てて1回だけ自動リトライする。
DB_POOL_MAX = int(os.environ.get('DB_POOL_MAX', '10'))
DB_POOL_MIN = int(os.environ.get('DB_POOL_MIN', '4'))   # 先に繋いでおく本数(接続のたびにSSLを張る待ち時間をなくす)
_pool = None
_pool_sem = threading.BoundedSemaphore(DB_POOL_MAX)     # 満杯のときはエラーにせず、空くまで待つ
if DATABASE_URL:
    _pool = pg_pool.ThreadedConnectionPool(
        min(DB_POOL_MIN, DB_POOL_MAX), DB_POOL_MAX, dsn=DATABASE_URL, sslmode='require', connect_timeout=10,
        keepalives=1, keepalives_idle=30, keepalives_interval=10, keepalives_count=5
    )

_CONN_ERRORS = (psycopg2.OperationalError, psycopg2.InterfaceError)


_last_used = {}            # 接続ごとの最後に使った時刻(長いあいだ使っていない接続は、使う前に生きているか確かめる)
STALE_AFTER = 120          # 秒。Supabase のプーラーは、使われていない接続を黙って切ることがある
if _pool is not None:
    try:
        for _c in _pool._pool:
            _last_used[id(_c)] = time.monotonic()
    except Exception:
        pass


def _release(conn, broken):
    try:
        if broken or conn.closed:
            _last_used.pop(id(conn), None)
        else:
            _last_used[id(conn)] = time.monotonic()
        _pool.putconn(conn, close=bool(broken or conn.closed))
    finally:
        _pool_sem.release()


def _getconn():
    _pool_sem.acquire()
    try:
        for _ in range(DB_POOL_MAX + 1):
            conn = _pool.getconn()
            last = _last_used.get(id(conn))
            if last is not None and time.monotonic() - last > STALE_AFTER:
                try:                                   # 久しぶりの接続は、軽く確かめてから使う
                    conn.autocommit = True
                    with conn.cursor() as cur:
                        cur.execute('SELECT 1')
                except Exception:
                    _last_used.pop(id(conn), None)
                    _pool.putconn(conn, close=True)   # 死んでいたら捨てて、新しい接続に替える
                    continue
            return conn
        raise psycopg2.OperationalError('DB接続を取得できませんでした')
    except Exception:
        _pool_sem.release()
        raise


def _run_query(sql, params, fetch):
    _t0 = time.perf_counter()
    conn = _getconn()
    broken = False
    try:
        # autocommit: 1文だけの問い合わせは、BEGIN/COMMIT の往復を省く(COMMIT のぶん、DBとの往復が1回減る)
        if not conn.autocommit:
            conn.autocommit = True
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(sql, params or [])
            rows = cur.fetchall() if (fetch and cur.description is not None) else []
        return rows
    except _CONN_ERRORS:
        broken = True
        raise
    finally:
        _release(conn, broken)
        if has_request_context():       # このリクエストで DB に使った時間を足す(下の Server-Timing 用)
            g.db_ms = getattr(g, 'db_ms', 0.0) + (time.perf_counter() - _t0) * 1000
            g.db_n = getattr(g, 'db_n', 0) + 1


def db_query(sql, params=None, fetch=True):
    """1クエリを実行するショートカット。SELECT系はdictのリストを返す。
    接続が切れていたら捨てて再試行する(読むだけの問い合わせは2回まで、書き込みは二重実行を避けて1回まで)。"""
    retries = 2 if sql.lstrip()[:6].upper() in ('SELECT', 'WITH S') else 1
    for attempt in range(retries + 1):
        try:
            return _run_query(sql, params, fetch)
        except _CONN_ERRORS:
            if attempt >= retries:
                raise


def db_execute(sql, params=None):
    db_query(sql, params, fetch=False)


@contextmanager
def db_transaction():
    """複数クエリを1トランザクションで実行する(SELECT ... FOR UPDATE で二重消費を防ぐ用)。
    with ブロックを正常に抜けるとcommit、例外ならrollbackする。"""
    conn = _getconn()
    broken = False
    try:
        if conn.autocommit:
            conn.autocommit = False      # 複数クエリをひとまとめにするときだけ、通常のトランザクションに戻す
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            yield cur
        conn.commit()
    except _CONN_ERRORS:
        broken = True
        raise
    except Exception:
        try:
            conn.rollback()
        except Exception:
            broken = True
        raise
    finally:
        _release(conn, broken)


# ===================== 短時間キャッシュ(同じ内容を全員が何度も聞くAPI用) =====================
# 例: ランキング・チャット・イベント一覧は、全員が数秒おきに同じ内容を取りに来る。
# 数秒だけ結果を覚えておけば、DBへの問い合わせが「人数ぶん」から「数秒に1回」に減る。
_cache = {}
_cache_lock = threading.Lock()


def ttl_cache(key, ttl, fn):
    now = time.monotonic()
    hit = _cache.get(key)
    if hit and now - hit[0] < ttl:
        return hit[1]
    val = fn()
    with _cache_lock:
        if len(_cache) > 300:          # 溜まりすぎ防止
            _cache.clear()
        _cache[key] = (time.monotonic(), val)
    return val


def cache_drop(*prefixes):
    with _cache_lock:
        for k in list(_cache):
            if any(str(k).startswith(p) for p in prefixes):
                _cache.pop(k, None)


# ===================== Discord通知 =====================
def to_copy_block(text, limit=1500):
    """ご要望・不具合の本文を、コピーしやすい形で送る。
    ・💻 PC用: コードブロック(```)。ブロック右上にマウスを乗せると「コピー」ボタンが出る(```でのコピーはPCのみ)
    ・📱 スマホ用: 1行ごとに「`」1個で囲む(インラインコード)。タップするとコピーできる
    本文に ``` や ` が含まれると囲みが壊れるので、無害な文字に置き換える。"""
    body = (text or '').strip()[:limit]
    pc = body.replace('```', "'''")
    lines = [ln.strip().replace('`', '´') for ln in body.splitlines() if ln.strip()]
    mobile = '\n'.join(f'`{ln}`' for ln in lines[:40])
    return ('💻 **PC用**(右上のコピーボタンをクリック)\n```\n' + pc + '\n```\n'
            '📱 **スマホ用**(タップでコピー)\n' + mobile)


# --- 送信の仕組み ---
#  ・ログイン/登録/再設定の通知は「裏で送る」(Discordの応答を待たない → ログインなどが速くなる)
#  ・ご要望/不具合の報告は、成功したか失敗したかを利用者に返すので、その場で送る(wait=True)
#  ・429(送りすぎ)は待ち時間(retry_after)のあとに、5xx・通信エラーは少し待って、最大3回までやり直す
#  ・失敗した理由は Render のログに「Discord通知失敗(宛先): …」と出る。管理者コマンド /discordtest で全宛先を一括確認できる
_discord_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix='discord')
_discord_last_error = {}
_DISCORD_HEADERS = {'User-Agent': 'DiscordBot (https://github.com/vortx, 1.0)'}
_DISCORD_HOOKS = {'AUTH': 'DISCORD_WEBHOOK_AUTH', 'LOGIN': 'DISCORD_WEBHOOK_LOGIN',
                  'FEATURE_REQUEST': 'DISCORD_WEBHOOK_FEATURE_REQUEST', 'BUG_REPORT': 'DISCORD_WEBHOOK_BUG_REPORT',
                  'ID_CHANGE': 'DISCORD_WEBHOOK_ID_CHANGE'}


def _discord_label(url):
    for name, env in _DISCORD_HOOKS.items():
        if globals().get(env) == url:
            return name
    return 'unknown'


def _discord_hint(status):
    if status in (401, 404):
        return '(Webhookが削除されたか、URLが違います。Discordで作り直して環境変数を更新してください)'
    if status == 400:
        return '(送った内容の形式エラーです)'
    return ''


def _discord_send_now(webhook_url, embed, image_bytes, image_filename, image_mime_type):
    label = _discord_label(webhook_url)
    last = ''
    for attempt in range(3):
        try:
            if image_bytes:
                # payload_json側に attachments 配列で「どのファイルがどのattachment idか」を明示しないと、画像が届かないことがある
                embed = dict(embed, image={'url': f'attachment://{image_filename}'})
                payload = {'embeds': [embed], 'attachments': [{'id': 0, 'filename': image_filename}], 'allowed_mentions': {'parse': []}}
                resp = requests.post(webhook_url, data={'payload_json': json.dumps(payload)},
                                     files={'files[0]': (image_filename, image_bytes, image_mime_type)},
                                     headers=_DISCORD_HEADERS, timeout=(5, 20))
            else:
                resp = requests.post(webhook_url, json={'embeds': [embed], 'allowed_mentions': {'parse': []}},
                                     headers=_DISCORD_HEADERS, timeout=(5, 15))
            if resp.status_code < 300:
                _discord_last_error.pop(label, None)
                return True
            last = f'HTTP {resp.status_code} {resp.text[:300]}{_discord_hint(resp.status_code)}'
            if resp.status_code == 429:
                try:
                    wait = float(resp.json().get('retry_after', 1))
                except Exception:
                    wait = 1.0
                time.sleep(min(max(wait, 0.5), 5))
                continue
            if resp.status_code >= 500:
                time.sleep(1 + attempt)
                continue
            break                                   # 400/401/403/404 などは、やり直しても直らない
        except requests.RequestException as err:
            last = f'通信エラー: {err}'
            time.sleep(1 + attempt)
    _discord_last_error[label] = last
    print(f'Discord通知失敗({label}): {last}')
    return False


def send_discord_notification(webhook_url, title, description, color=0x5865F2,
                               fields=None, image_bytes=None, image_filename='image.png',
                               image_mime_type='image/png', wait=False):
    """埋め込みメッセージ(必要なら画像添付)をDiscordのWebhookへ送る。
    wait=True: 送り終わるまで待って、成功したかを返す / wait=False: 裏で送る(戻り値は「受け付けたか」)"""
    if not webhook_url:
        print('Discord通知スキップ: Webhook URL が未設定です(RenderのEnvironmentを確認してください)')
        return False
    # Discord の上限に収める(超えると 400 で丸ごと拒否される): タイトル256 / 本文4096 / 項目名256 / 項目値1024 / 項目25個まで
    safe_fields = []
    for f in (fields or [])[:25]:
        safe_fields.append({'name': (str(f.get('name') or '-').strip() or '-')[:256],
                            'value': (str(f.get('value') or '-').strip() or '-')[:1024],
                            'inline': bool(f.get('inline'))})
    embed = {
        'title': str(title)[:256], 'description': str(description or '-')[:4096], 'color': color,
        'timestamp': datetime.utcnow().isoformat() + 'Z',
        'fields': safe_fields, 'footer': {'text': 'NEXUS System'}
    }
    args = (webhook_url, embed, image_bytes, image_filename, image_mime_type)
    if wait:
        return _discord_send_now(*args)
    try:
        _discord_pool.submit(_discord_send_now, *args)
        return True
    except Exception as err:
        print(f'Discord通知失敗(キュー): {err}')
        return False


def discord_status_text():
    lines = []
    for name, env in _DISCORD_HOOKS.items():
        url = globals().get(env)
        if not url:
            lines.append(f'・{name}: ⚪ 未設定({env})' + ('  ※未設定なら AUTH のWebhookに送ります' if name == 'ID_CHANGE' else ''))
        elif not url.startswith('https://discord.com/api/webhooks/'):
            lines.append(f'・{name}: ❌ URLの形式が違います(https://discord.com/api/webhooks/… で始まる必要があります)')
        else:
            lines.append(f'・{name}: 設定あり')
    return '\n'.join(lines)


print('Discord Webhook 設定:\n' + discord_status_text())


# ===================== 認証ヘルパー =====================
class ApiError(Exception):
    def __init__(self, message, status=500):
        super().__init__(message)
        self.message = message
        self.status = status


def make_token(user_id):
    payload = {'id': user_id, 'exp': datetime.utcnow() + timedelta(days=7)}
    return jwt.encode(payload, JWT_SECRET, algorithm='HS256')


def get_token_from_request():
    auth = request.headers.get('Authorization', '')
    if auth.startswith('Bearer '):
        return auth[len('Bearer '):]
    return None


def require_auth():
    token = get_token_from_request()
    if not token:
        raise ApiError('認証が必要です', 401)
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=['HS256'])
        return payload['id']
    except Exception:
        raise ApiError('認証エラー', 401)


def _safe_big(v):
    """端末から来た数 → 0〜season.BIG_MAX の整数(桁数の制限は season.BIG_DIGITS)。数でない・NaN・無限大は None"""
    if v is None or isinstance(v, bool):
        return None
    try:
        if isinstance(v, float):
            if v != v or v in (float('inf'), float('-inf')):
                return None
            return max(0, min(season.BIG_MAX, int(v)))
        if isinstance(v, int):
            return max(0, min(season.BIG_MAX, v))
        return season.parse_big(v)
    except (ValueError, OverflowError):
        return None


def _same_as_float(exact, approx):
    try:
        return float(exact) == float(approx)
    except (OverflowError, ValueError, TypeError):
        return False


def get_user_id_optional():
    token = get_token_from_request()
    if not token:
        return 'ゲスト'
    try:
        return jwt.decode(token, JWT_SECRET, algorithms=['HS256'])['id']
    except Exception:
        return 'ゲスト'


def are_friends(a, b):
    rows = db_query('SELECT 1 FROM friends WHERE user_id = %s AND friend_id = %s', [a, b])
    return len(rows) > 0


def generate_recovery_code():
    parts = []
    for _ in range(4):
        chars = string.ascii_uppercase + string.digits
        parts.append(''.join(secrets.choice(chars) for _ in range(4)))
    return '-'.join(parts)


def hash_password(password):
    return bcrypt.hashpw(password.encode('utf-8'), bcrypt.gensalt(10)).decode('utf-8')


def check_password(password, hashed):
    try:
        return bcrypt.checkpw(password.encode('utf-8'), hashed.encode('utf-8'))
    except Exception:
        return False


# ===================== テーブル作成(起動時に順番に実行) =====================
# Node版と同じく、CREATE TABLE IF NOT EXISTS は既存テーブルには効かないため、
# 後から追加した列は必ず ALTER TABLE ... ADD COLUMN IF NOT EXISTS で追加する。
def init_db():
    db_execute("""
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            password_hash TEXT NOT NULL,
            recovery_code TEXT,
            recovery_code_used BOOLEAN DEFAULT FALSE,
            best_score INTEGER DEFAULT 0,
            coins INTEGER DEFAULT 0,
            skins TEXT DEFAULT '["default"]',
            equipped_skin TEXT DEFAULT 'default',
            quests TEXT DEFAULT '[]',
            last_login TIMESTAMP,
            created_at TIMESTAMP DEFAULT NOW()
        );
    """)
    db_execute("""
        ALTER TABLE users ADD COLUMN IF NOT EXISTS best_scores JSONB DEFAULT '{}';
        ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_settings JSONB DEFAULT '{"disabledBlocks":[],"safetyMode":false}';
        ALTER TABLE users ADD COLUMN IF NOT EXISTS quest_progress JSONB DEFAULT '{}';
        ALTER TABLE users ADD COLUMN IF NOT EXISTS banned BOOLEAN DEFAULT FALSE;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS play_time INTEGER DEFAULT 0;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active TIMESTAMP;
        -- v4.3: BIGINT → NUMERIC(桁数の制限なし)。すでに NUMERIC なら何も起きない
        ALTER TABLE users ALTER COLUMN coins TYPE NUMERIC;
        ALTER TABLE users ALTER COLUMN best_score TYPE NUMERIC;
ALTER TABLE users ADD COLUMN IF NOT EXISTS gacha_state JSONB DEFAULT '{"totalPulls":0,"pityCounter":0}';
        ALTER TABLE users ADD COLUMN IF NOT EXISTS battlepass_xp NUMERIC DEFAULT 0;
        ALTER TABLE users ALTER COLUMN battlepass_xp TYPE NUMERIC;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS battlepass_claimed JSONB DEFAULT '[]';
        ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_forced_scores JSONB DEFAULT '{}';
    """)
    db_execute("""
        ALTER TABLE users ADD COLUMN IF NOT EXISTS titles JSONB DEFAULT '[]'::jsonb;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS equipped_title TEXT;
    """)
    db_execute("""
        ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS id_changed_at TIMESTAMP;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS icon TEXT;
        ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS image_id TEXT;
    """)
    # 🖼 アイコン・チャット画像(小さく圧縮した画像だけを入れる。容量の上限と保存期限は下の IMG_* で管理)
    db_execute("""
        CREATE TABLE IF NOT EXISTS images (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, mime TEXT NOT NULL,
            size INTEGER NOT NULL, data BYTEA NOT NULL, created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_images_kind_created ON images(kind, created_at);
        CREATE INDEX IF NOT EXISTS idx_images_owner ON images(owner, kind);
        ALTER TABLE images ENABLE ROW LEVEL SECURITY;
        -- v3.9: imgBB に置いた画像は url だけを持つ(data は空)。imgBB が使えないときは、これまで通り data に入れる
        ALTER TABLE images ADD COLUMN IF NOT EXISTS url TEXT;
        ALTER TABLE images ADD COLUMN IF NOT EXISTS thumb_url TEXT;        -- v4.1: imgBB の小さい版(アイコンの小さな表示用)
        ALTER TABLE images ALTER COLUMN data DROP NOT NULL;
    """)
    # 🔑 端末(HWID)ログイン: 端末ごとのIDと秘密のキー(キーはハッシュだけを保存)
    db_execute("""
        CREATE TABLE IF NOT EXISTS devices (
            device_id TEXT NOT NULL, user_id TEXT NOT NULL, key_hash TEXT NOT NULL, fp TEXT, ua TEXT,
            created_at TIMESTAMP NOT NULL DEFAULT NOW(), last_used TIMESTAMP NOT NULL DEFAULT NOW(),
            PRIMARY KEY (device_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id, last_used);
        ALTER TABLE devices ENABLE ROW LEVEL SECURITY;
    """)
    # v4.1: 1つのHWIDに紐づくアカウントは1つだけ。バグなどで複数あれば、いちばん新しくログインしたものを残す
    try:
        db_execute("""
            DELETE FROM devices d USING devices d2
             WHERE d.device_id = d2.device_id AND d.user_id <> d2.user_id
               AND (d.last_used < d2.last_used OR (d.last_used = d2.last_used AND d.user_id < d2.user_id));
            CREATE UNIQUE INDEX IF NOT EXISTS uq_devices_device ON devices(device_id);
        """)
    except Exception as err:
        print(f'devices unique index error: {err}')
    # 📮 サポートチャット(ご要望・不具合報告ごとの、運営との専用チャット)
    db_execute("""
        CREATE TABLE IF NOT EXISTS support_threads (
            id SERIAL PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
            title TEXT, reopened_from INTEGER, review TEXT, created_at TIMESTAMP NOT NULL DEFAULT NOW(),
            closed_at TIMESTAMP, last_at TIMESTAMP NOT NULL DEFAULT NOW(),
            user_unread INTEGER NOT NULL DEFAULT 0, admin_unread INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_support_threads_user ON support_threads(user_id, last_at);
        CREATE INDEX IF NOT EXISTS idx_support_threads_status ON support_threads(status, last_at);
        CREATE TABLE IF NOT EXISTS support_messages (
            id SERIAL PRIMARY KEY, thread_id INTEGER NOT NULL, sender TEXT NOT NULL, message TEXT NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_support_messages_thread ON support_messages(thread_id, id);
        ALTER TABLE support_threads ENABLE ROW LEVEL SECURITY;
        ALTER TABLE support_messages ENABLE ROW LEVEL SECURITY;
    """)
    print('✅ users テーブル準備完了')

    db_execute("""
        CREATE TABLE IF NOT EXISTS chat_messages (
            id SERIAL PRIMARY KEY, user_id TEXT NOT NULL, message TEXT NOT NULL,
            timestamp TIMESTAMP DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_chat_timestamp ON chat_messages(timestamp);
    """)
    print('✅ チャットテーブル作成完了')

    db_execute("""
        CREATE TABLE IF NOT EXISTS friend_requests (
            id SERIAL PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
            status TEXT DEFAULT 'pending', created_at TIMESTAMP DEFAULT NOW(),
            UNIQUE(from_id, to_id)
        );
        CREATE TABLE IF NOT EXISTS friends (
            id SERIAL PRIMARY KEY, user_id TEXT NOT NULL, friend_id TEXT NOT NULL,
            created_at TIMESTAMP DEFAULT NOW(), UNIQUE(user_id, friend_id)
        );
        CREATE TABLE IF NOT EXISTS dm_messages (
            id SERIAL PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL,
            message TEXT NOT NULL, is_read BOOLEAN DEFAULT FALSE, timestamp TIMESTAMP DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_dm_pair ON dm_messages(from_id, to_id);
    """)
    print('✅ フレンド／DMテーブル作成完了')

    db_execute("""
        CREATE TABLE IF NOT EXISTS announcements (
            id SERIAL PRIMARY KEY, message TEXT NOT NULL, created_at TIMESTAMP DEFAULT NOW()
        );
    """)
    print('✅ お知らせテーブル作成完了')

    db_execute("""
        CREATE TABLE IF NOT EXISTS duels (
            id SERIAL PRIMARY KEY, challenger_id TEXT NOT NULL, opponent_id TEXT NOT NULL,
            status TEXT DEFAULT 'pending', duration INTEGER DEFAULT 60,
            challenger_score NUMERIC, opponent_score NUMERIC, created_at TIMESTAMP DEFAULT NOW()
        );
        ALTER TABLE duels ALTER COLUMN challenger_score TYPE NUMERIC;
        ALTER TABLE duels ALTER COLUMN opponent_score TYPE NUMERIC;
    """)
    print('✅ 対決(デュエル)テーブル作成完了')

    db_execute("""
        CREATE TABLE IF NOT EXISTS scheduled_events (
            id SERIAL PRIMARY KEY, hour_jst INTEGER NOT NULL, ranking_mode TEXT NOT NULL,
            rank_position INTEGER NOT NULL, reward_coins NUMERIC NOT NULL,
            last_triggered_date TEXT, created_at TIMESTAMP DEFAULT NOW()
        );
    """)
    db_execute("""
        ALTER TABLE scheduled_events ADD COLUMN IF NOT EXISTS recurrence TEXT DEFAULT 'daily';
        ALTER TABLE scheduled_events ADD COLUMN IF NOT EXISTS minute_jst INTEGER DEFAULT 0;
        ALTER TABLE scheduled_events ADD COLUMN IF NOT EXISTS event_year INTEGER;
        ALTER TABLE scheduled_events ADD COLUMN IF NOT EXISTS event_month INTEGER;
        ALTER TABLE scheduled_events ADD COLUMN IF NOT EXISTS event_day INTEGER;
        ALTER TABLE scheduled_events ALTER COLUMN reward_coins TYPE NUMERIC;
    """)
    print('✅ スケジュールイベントテーブル作成完了')

    db_execute("""
        CREATE TABLE IF NOT EXISTS weekly_challenge (
            id SERIAL PRIMARY KEY, week_key TEXT UNIQUE NOT NULL, mode TEXT NOT NULL,
            size INTEGER NOT NULL, created_at TIMESTAMP DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS weekly_challenge_scores (
            id SERIAL PRIMARY KEY, week_key TEXT NOT NULL, user_id TEXT NOT NULL,
            score NUMERIC NOT NULL, created_at TIMESTAMP DEFAULT NOW(),
            UNIQUE(week_key, user_id)
        );
        ALTER TABLE weekly_challenge_scores ALTER COLUMN score TYPE NUMERIC;
    """)
    print('✅ 週替わりチャレンジテーブル作成完了')

    # 🔧 小さな設定の置き場(imgBB のAPIキーなど。環境変数が使えないときの予備)
    db_execute('''
        CREATE TABLE IF NOT EXISTS app_kv (k TEXT PRIMARY KEY, v TEXT, updated_at TIMESTAMP DEFAULT NOW());
        ALTER TABLE app_kv ENABLE ROW LEVEL SECURITY;
    ''')

    # 🕹 ミニゲームのランキング
    db_execute('''
        CREATE TABLE IF NOT EXISTS mini_scores (
            game TEXT NOT NULL, user_id TEXT NOT NULL, best NUMERIC NOT NULL,
            plays INTEGER DEFAULT 0, updated_at TIMESTAMP DEFAULT NOW(),
            PRIMARY KEY (game, user_id)
        );
        ALTER TABLE mini_scores ALTER COLUMN best TYPE NUMERIC;
    ''')

    # 🎃 イベント進行状況 / フレンド対決のゲーム種別
    db_execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS event_state JSONB DEFAULT '{}'::jsonb;")
    db_execute("ALTER TABLE duels ADD COLUMN IF NOT EXISTS game TEXT DEFAULT 'candy';")

    # 🗳 投票 / 🎁 ギフト / ✏️ チャット・DMの編集・取り消し用の列
    social.init_tables(db_execute)
    titles.init_tables(db_execute)                 # 🏷 管理者がつくる称号
    hub.init_tables(db_execute)                    # 🔗 リンク共有所
    halloween.eng_init_tables(db_execute)          # 📆 毎日ログインボーナス
    purge_images()                                 # 🖼 期限切れ・持ち主のいない画像を片付ける
    migrate_v43()                                  # ❄ v4.3: 巨大な数の列・ウィンターパス(シーズンの切り替え)・新しい列
    migrate_admin_id()                             # 👑 旧管理者IDを新しい管理者IDへ(1回だけ。済んでいれば何もしない)

    # ⚡ 読み込みを速くするための索引(無くても動くが、データが増えるほど遅くなる)
    db_execute('''
        CREATE INDEX IF NOT EXISTS idx_friend_req_to ON friend_requests (to_id, status);
        CREATE INDEX IF NOT EXISTS idx_friend_req_from ON friend_requests (from_id, status);
        CREATE INDEX IF NOT EXISTS idx_dm_to_unread ON dm_messages (to_id, is_read);
        CREATE INDEX IF NOT EXISTS idx_dm_pair_ts ON dm_messages (from_id, to_id, timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_users_coins ON users (coins DESC);
        CREATE INDEX IF NOT EXISTS idx_users_playtime ON users (play_time DESC);
        CREATE INDEX IF NOT EXISTS idx_poll_votes_user ON poll_votes (user_id);
    ''')

    # Supabase では public スキーマのテーブルが Data API(anonキー)から見えうるため、
    # 全テーブルでRLSを有効化(ポリシーなし = anon/authenticated は一切アクセス不可)。
    # このサーバーは postgres ロールで直接接続するのでRLSの影響を受けない。
    for t in ('users', 'chat_messages', 'friend_requests', 'friends', 'dm_messages',
              'announcements', 'duels', 'scheduled_events', 'weekly_challenge',
              'weekly_challenge_scores', 'mini_scores', 'daily_bonus'):
        db_execute(f'ALTER TABLE {t} ENABLE ROW LEVEL SECURITY;')
    print('✅ RLS有効化完了')


def migrate_v43():
    """v4.3.0 の移行。何度実行しても安全(済んでいれば何もしない)。1つ失敗しても、ほかは続ける。"""
    steps = [
        # 新しい列
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS unlocks JSONB DEFAULT '[]'::jsonb",      # バトルパス等で解放した演出・テーマ
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS v43 JSONB DEFAULT '{}'::jsonb",          # 統計・実績・クラウド保存(v43.py)
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS bp_archive JSONB DEFAULT '[]'::jsonb",   # 前のシーズンのバトルパスの記録
        # ギフトの数も、桁数の制限なし(管理者が何桁のXP・コインを贈ってもエラーにならない)
        'ALTER TABLE gifts ALTER COLUMN coins TYPE NUMERIC',
        'ALTER TABLE gifts ALTER COLUMN candies TYPE NUMERIC',
        'ALTER TABLE gifts ALTER COLUMN bp_xp TYPE NUMERIC',
        'ALTER TABLE gifts ALTER COLUMN event_xp TYPE NUMERIC',
        # SQLの中でレベルを出すための関数(season.level_of と同じ式。BASE=1000, STEP=25)
        '''CREATE OR REPLACE FUNCTION nx_bp_level(xp numeric) RETURNS numeric AS $$
           BEGIN
             RETURN floor((sqrt(1975.0 * 1975.0 + 200.0 * GREATEST(COALESCE(xp, 0), 0)) - 1975.0) / 50.0) + 1;
           END $$ LANGUAGE plpgsql IMMUTABLE''',
        'CREATE INDEX IF NOT EXISTS idx_users_bpxp ON users (battlepass_xp DESC)',
    ]
    for sql in steps:
        try:
            db_execute(sql)
        except Exception as err:
            print(f'⚠️ v4.3 移行の一部に失敗(続けます): {sql[:60].strip()} … {err}')
    # ⏱ 時間系ミニゲームの記録を、ミリ秒に換算する(1回だけ。迷路・マインは 秒→ms、ナンバータッチは 0.1秒→ms)
    for kv_key, game, mult in (('mini_unit_maze_ms', 'maze', 1000), ('mini_unit_mines_ms', 'mines', 1000), ('mini_unit_numtouch_ms', 'numtouch', 100)):
        try:
            with db_transaction() as cur:
                cur.execute('SELECT pg_advisory_xact_lock(430002)')
                cur.execute('SELECT v FROM app_kv WHERE k = %s', [kv_key])
                if not cur.fetchone():
                    cur.execute('UPDATE mini_scores SET best = best * %s WHERE game = %s', [mult, game])
                    cur.execute("INSERT INTO app_kv (k, v, updated_at) VALUES (%s, '1', NOW()) ON CONFLICT (k) DO NOTHING", [kv_key])
                    print(f'⏱ {game} の記録を ×{mult}(ミリ秒)に換算しました')
        except Exception as err:
            print(f'⚠️ {game} の記録の換算に失敗(次回の起動で再試行します): {err}')
    # ❄ シーズンの切り替え: 前のバトルパスの記録を保管して、全員のXPと受け取り記録を0に戻す(1回だけ)
    try:
        with db_transaction() as cur:
            cur.execute('SELECT pg_advisory_xact_lock(430001)')
            cur.execute("SELECT v FROM app_kv WHERE k = 'bp_season'")
            row = cur.fetchone()
            if not row or row['v'] != season.SEASON_ID:
                cur.execute("""
                    UPDATE users SET
                        bp_archive = COALESCE(bp_archive, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
                            'season', %s, 'xp', COALESCE(battlepass_xp, 0)::text, 'claimed', battlepass_claimed)),
                        battlepass_xp = 0,
                        battlepass_claimed = '{"upto": 0, "extra": []}'::jsonb
                    WHERE COALESCE(battlepass_xp, 0) > 0
                """, [row['v'] if row else 'autumn2026'])
                n = cur.rowcount
                cur.execute("INSERT INTO app_kv (k, v, updated_at) VALUES ('bp_season', %s, NOW()) "
                            "ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = NOW()", [season.SEASON_ID])
                print(f'❄ バトルパスを {season.SEASON_ID} にリセットしました({n}人の前シーズンの記録を保管)')
    except Exception as err:
        print(f'⚠️ バトルパスのシーズン切り替えに失敗(次回の起動で再試行します): {err}')


# ===================== 日本時間(JST)ヘルパー =====================
JST = ZoneInfo('Asia/Tokyo')


def jst_now():
    return datetime.now(JST)


def jst_date_key(d):
    return f'{d.year}-{d.month:02d}-{d.day:02d}'


# ===================== ガチャ・バトルパスの定数 =====================

GACHA_SKIN_IDS = [
    'gacha_cosmicdragon', 'gacha_celestialphoenix', 'gacha_voidempress',
    'gacha_abyssleviathan', 'gacha_thunderlord', 'gacha_celestialblossom',
    'gacha_eternalclockwork', 'gacha_prismaticqueen',
]

import halloween  # 🎃 期間限定イベント(別ファイル)
import social  # 💬🗳🎁 投票・ギフト・メッセージ編集(別ファイル)
import titles  # 🏷 称号(別ファイル)
import hub  # 🔗 リンク共有所(別ファイル)
import season  # ❄ ウィンターパスの計算・報酬表(別ファイル)
import v43  # 🆕 プロフィール・実績・統計・クラウド保存(別ファイル)
GACHA_SKIN_ID_SET = set(GACHA_SKIN_IDS) | halloween.ALL_SKIN_IDS | season.ALL_SKIN_IDS | v43.WG_ALL_IDS   # 自称で所持できない(サーバー付与のみ)スキン
GACHA_COST = 2000
GACHA_RATE_PER_SKIN = 0.0003  # 1スキンあたり0.03%(8種で合計0.24%) ← とても出にくい(天井1000回で必ず1つ)
GACHA_PITY_THRESHOLD = 1000
GACHA_DUPLICATE_COINS = 500
GACHA_MISS_COINS = 30

# ❄ バトルパス(v4.3): レベルが上がるほど必要XPが増える方式。計算と報酬表は season.py
BATTLEPASS_XP_PER_LEVEL = season.BASE_XP       # (旧)レベル1のぶんだけ。新しい計算は season.level_of()
WEEKLY_CHALLENGE_REWARD = 50000


# ===================== 🔎 速度の計測(Server-Timing) =====================
# 各レスポンスに「このリクエストでDBに何ms・何回使ったか / サーバー全体で何msか」を付ける。
# ブラウザの開発者ツール → Network → 遅いAPIを選ぶ → Timing で見られる。
#   db が大きい → DB(Supabase)側が遅い / app-db が大きい → サーバー(Render)側が遅い /
#   どちらも小さいのに遅い → ブラウザ↔サーバー間の通信距離(リージョン違い)や、サーバーの起動待ち
@app.before_request
def _timing_start():
    g.t0 = time.perf_counter()


@app.after_request
def _timing_end(resp):
    try:
        total = (time.perf_counter() - g.t0) * 1000
        db = getattr(g, 'db_ms', 0.0)
        # ※ HTTPヘッダーは英数字だけ(日本語を入れると、本番のgunicornで全APIがエラーになる)
        resp.headers['Server-Timing'] = f'db;dur={db:.0f};desc="queries {getattr(g, "db_n", 0)}", app;dur={max(0, total - db):.0f}, total;dur={total:.0f}'
        if total > 800:
            print(f'🐢 遅いリクエスト {request.method} {request.path}: 合計{total:.0f}ms(DB {db:.0f}ms / {getattr(g, "db_n", 0)}回)')
    except Exception:
        pass
    return resp


# ===================== 📦 JSONの圧縮(gzip) =====================
# 投票・バトルパス・チャットなど、1KBを超える応答は gzip で小さくして送る(モバイル回線で効く)
@app.after_request
def _gzip_json(resp):
    try:
        if (resp.status_code == 200 and not resp.direct_passthrough and resp.mimetype == 'application/json'
                and 'gzip' in request.headers.get('Accept-Encoding', '') and 'Content-Encoding' not in resp.headers):
            data = resp.get_data()
            if len(data) > 1024:
                resp.set_data(gzip.compress(data, compresslevel=5))
                resp.headers['Content-Encoding'] = 'gzip'
                resp.headers['Vary'] = 'Accept-Encoding'
    except Exception:
        pass
    return resp


# ===================== 共通エラーハンドラ =====================
@app.errorhandler(ApiError)
def handle_api_error(err):
    return jsonify({'error': err.message}), err.status


# ===================== 🖼 アイコン / チャット画像 (v3.8) =====================
# 容量を使いすぎないための工夫:
#   ① アプリ側で、送る前に小さく圧縮する(アイコン=128px・約10KB / チャット画像=長辺800px・約60KB。WebP、非対応なら JPEG)
#   ② サーバー側でも上限を確認(ICON_MAX_BYTES / CHAT_IMG_MAX_BYTES を超えたら受け付けない)
#   ③ チャット画像は IMG_CHAT_TTL_HOURS 時間たつと自動で消える。全体でも 件数・合計サイズ の上限があり、超えると古い順に消える
#   ④ アイコンは1人1枚(新しく設定すると古いのは消える)。プリセット(絵文字)のアイコンは画像を使わない=容量ゼロ
#   ⑤ v3.9: 画像の置き場は imgBB(https://imgbb.com)。Renderの環境変数 IMGBB_API_KEY に、自分のAPIキーを入れると有効になる。
#      キーが空、または imgBB が落ちている/失敗したときは、これまで通りサーバーのDBに保存する(下の「自前保存」)。
#      IMG_USE_IMGBB=0 にすると、キーがあっても imgBB を使わない(手動で切り替えたいとき)。
IMG_USE_IMGBB = os.environ.get('IMG_USE_IMGBB', '1').strip().lower() not in ('0', 'false', 'off', 'no')
IMGBB_ENDPOINT = 'https://api.imgbb.com/1/upload'
ICON_MAX_BYTES = 24_000                    # 圧縮版(imgBBが使えないとき)の上限
IMG_ORIGINAL_MAX_BYTES = 16_000_000        # オリジナル画像(imgBBに送るとき)の上限。これより大きいときは、アプリ側で圧縮に切り替わる
CHAT_IMG_MAX_BYTES = 150_000
IMG_CHAT_ENABLED = True                    # False にすると、チャットへの画像送信を止められる(荒れたとき用)
IMG_CHAT_TTL_HOURS = 72
IMG_CHAT_MAX_COUNT = 300
IMG_CHAT_MAX_TOTAL_BYTES = 30_000_000
IMG_RATE = {'icon': (6, 3600), 'chat': (15, 3600)}      # (回数, 秒) 1人あたり
ICON_COLOR_COUNT = 8
ICON_EMOJIS = ['🎃', '👻', '🦇', '🕷', '💀', '🧙', '🧛', '🧟', '🕯', '🍬', '🍭', '🐈‍⬛', '🐶', '🐱', '🐰', '🦊', '🐻', '🐼', '🐸', '🐵',
               '🦁', '🐯', '🐧', '🦉', '🐙', '🦄', '🐲', '🦖', '🐢', '🦋', '🌙', '⭐', '🌈', '🔥', '⚡', '❄️', '🌸', '🍀', '🍎', '🍕',
               '🍩', '🎮', '🎯', '🎲', '🧩', '🎧', '🎸', '🚀', '👑', '💎', '🏆', '⚔️', '🛡', '🤖', '👽', '😎', '🥳', '🤩', '😺', '🎭']
_img_hits = {}


def _sniff_image(data, any_format=False):
    """画像の種類を中身で判定する。any_format=True(オリジナル画像)なら PNG / GIF も許す"""
    if len(data) > 12 and data[:4] == b'RIFF' and data[8:12] == b'WEBP':
        return 'image/webp'
    if data[:3] == b'\xff\xd8\xff':
        return 'image/jpeg'
    if any_format:
        if data[:8] == b'\x89PNG\r\n\x1a\n':
            return 'image/png'
        if data[:6] in (b'GIF87a', b'GIF89a'):
            return 'image/gif'
    return None


def _img_rate_refund(user_id, kind):
    """失敗して圧縮版でやり直すとき、1回分を数えないように戻す"""
    hits = _img_hits.get((user_id, kind), [])
    if hits:
        hits.pop()


def _img_rate_check(user_id, kind):
    limit, window = IMG_RATE[kind]
    now = time.time()
    hits = [t for t in _img_hits.get((user_id, kind), []) if now - t < window]
    if len(hits) >= limit:
        raise ApiError(f'画像のアップロードが多すぎます。しばらく待ってからお試しください', 429)
    hits.append(now)
    _img_hits[(user_id, kind)] = hits


def purge_images():
    """期限切れ・送られなかった・持ち主のいない・上限超えの画像を消す(アップロードのたびと、起動時に呼ぶ)"""
    now = datetime.utcnow()
    try:
        db_query("DELETE FROM images WHERE kind = 'chat' AND created_at < %s RETURNING id", [now - timedelta(hours=IMG_CHAT_TTL_HOURS)])
        db_query("DELETE FROM images WHERE kind = 'chat' AND created_at < %s AND id NOT IN "
                 "(SELECT image_id FROM chat_messages WHERE image_id IS NOT NULL AND COALESCE(deleted, FALSE) = FALSE) RETURNING id",
                 [now - timedelta(hours=1)])
        db_query("DELETE FROM images WHERE kind = 'icon' AND owner NOT IN (SELECT id FROM users) RETURNING id")
        for _ in range(20):
            r = db_query("SELECT COUNT(*) AS c, COALESCE(SUM(size), 0) AS s FROM images WHERE kind = 'chat' AND url IS NULL")[0]
            if int(r['c']) <= IMG_CHAT_MAX_COUNT and int(r['s']) <= IMG_CHAT_MAX_TOTAL_BYTES:
                break
            db_query("DELETE FROM images WHERE id IN (SELECT id FROM images WHERE kind = 'chat' AND url IS NULL ORDER BY created_at ASC LIMIT 20) RETURNING id")
    except Exception as err:
        print(f'purge images error: {err}')


SERVER_STARTED_AT = datetime.utcnow()      # このサーバープロセスが起動した時刻(環境変数を変えたら、再起動されるまで反映されない)
_imgbb_last = {'ok': None, 'msg': '(まだ使われていません)', 'at': None}      # 直近の結果(管理者コマンド /imgbb で見られる)


def _test_png(w=48, h=48):
    """接続テスト用の、小さな本物のPNG(外部ライブラリなし)"""
    import zlib
    import struct

    def chunk(tag, body):
        c = struct.pack('>I', len(body)) + tag + body
        return c + struct.pack('>I', zlib.crc32(tag + body) & 0xffffffff)
    rows = b''.join(b'\x00' + b''.join(bytes((int(255 * x / w), int(255 * y / h), 170)) for x in range(w)) for y in range(h))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b'')


# --- imgBB のAPIキー(v4.0で見直し) ---
# 以前は起動時に1回だけ環境変数 IMGBB_API_KEY を読んでいたため、名前の打ち間違い・引用符つきの値・
# 「環境変数を変えたのに再起動されていない」ときに「認識されない」状態になっていた。
#   ① 呼ばれるたびに探す(起動後に変えても反映される)
#   ② 名前の別名(IMGBB_KEY など)・大文字小文字・前後の空白/引用符/「KEY=」の付けまちがいを許す
#   ③ 環境変数が使えないとき用に、管理者コマンド /imgbbkey <キー> でDBに保存できる(環境変数が優先)
_IMGBB_NAMES = ('IMGBB_API_KEY', 'IMGBB_KEY', 'IMGBB_APIKEY', 'IMGBB_TOKEN', 'IMG_BB_API_KEY', 'IMGBB_API', 'IMGBB')
_imgbb_db_cache = {'t': 0.0, 'v': ''}


def _clean_imgbb_key(v):
    v = (v or '').strip()
    m = re.match(r'^(?:export\s+)?[A-Za-z_]*(?:KEY|TOKEN|API)[A-Za-z_]*\s*=\s*(.+)$', v, re.I | re.S)
    if m:                                                    # 「IMGBB_API_KEY=abc…」まで貼ってしまった
        v = m.group(1)
    v = v.strip().strip('\'"`').strip()
    return re.sub(r'\s+', '', v)                             # 途中の空白・改行(コピー時に入りやすい)


def _env_imgbb_key():
    """(キー, 見つかった環境変数名)。見つからなければ ('', None)"""
    for n in _IMGBB_NAMES:
        v = _clean_imgbb_key(os.environ.get(n))
        if v:
            return v, n
    for n, val in os.environ.items():                        # 大文字小文字・ハイフンなどの違い(IMG_USE_IMGBB のような設定名は除く)
        low = n.lower()
        if 'imgbb' in low and any(w in low for w in ('key', 'api', 'token')):
            v = _clean_imgbb_key(val)
            if v:
                return v, n
    return '', None


def _imgbb_env_names_seen():
    """診断用: 環境変数の「名前」だけ(値は出さない)で imgbb らしいもの"""
    return sorted(n for n in os.environ if 'imgbb' in n.lower() or n.lower().replace('_', '').startswith('imgb'))


def get_imgbb_key():
    """(キー, 取得元)。取得元 = 'env:名前' / 'db' / 'none'"""
    v, name = _env_imgbb_key()
    if v:
        return v, f'env:{name}'
    if time.time() - _imgbb_db_cache['t'] > 60:
        try:
            rows = db_query("SELECT v FROM app_kv WHERE k = 'imgbb_api_key'")
            _imgbb_db_cache['v'] = _clean_imgbb_key(rows[0]['v']) if rows else ''
        except Exception as err:
            print(f'imgbb key (db) error: {err}')
            _imgbb_db_cache['v'] = ''
        _imgbb_db_cache['t'] = time.time()
    if _imgbb_db_cache['v']:
        return _imgbb_db_cache['v'], 'db'
    return '', 'none'


def set_imgbb_key_db(value):
    value = _clean_imgbb_key(value)
    if value:
        db_execute("INSERT INTO app_kv (k, v, updated_at) VALUES ('imgbb_api_key', %s, NOW()) "
                   "ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = NOW()", [value])
    else:
        db_execute("DELETE FROM app_kv WHERE k = 'imgbb_api_key'")
    _imgbb_db_cache.update({'t': 0.0, 'v': value})


def _key_hint(key):
    return (key[:4] + '…' + key[-4:] + f'({len(key)}文字)') if len(key) >= 10 else (f'({len(key)}文字・短すぎます)' if key else '未設定')


_EXT = {'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif'}


def _imgbb_post(key, data, name, mime, ttl_seconds, as_base64):
    """1回だけ imgBB に送る。(URL か None, 説明, APIキーの問題か)"""
    params = {'key': key}
    if ttl_seconds:
        params['expiration'] = str(max(60, min(int(ttl_seconds), 15552000)))     # imgBB の範囲: 60秒〜180日
    if as_base64:
        files = {'image': (None, base64.b64encode(data).decode('ascii')), 'name': (None, name)}
    else:                                                                       # 本物のファイルとして送るのが、いちばん確実
        files = {'image': (f'{name}.{_EXT.get(mime, "bin")}', data, mime or 'application/octet-stream')}
    r = requests.post(IMGBB_ENDPOINT, params=params, files=files, timeout=(6, 60), headers={'Accept': 'application/json'})
    try:
        j = r.json()
    except ValueError:
        j = {}
    d = j.get('data') if isinstance(j.get('data'), dict) else {}
    if r.status_code == 200 and j.get('success'):
        url = d.get('url') or d.get('display_url') or (d.get('image') or {}).get('url')
        if url and str(url).startswith('http'):
            url = 'https://' + str(url)[len('http://'):] if str(url).startswith('http://') else str(url)
            thumb = (d.get('thumb') or {}).get('url') if isinstance(d.get('thumb'), dict) else None
            if thumb and str(thumb).startswith('http://'):
                thumb = 'https://' + str(thumb)[len('http://'):]
            return {'url': url, 'thumb': thumb or None}, f'成功 (HTTP 200) {url}', False
    e = j.get('error')
    err = (e.get('message') if isinstance(e, dict) else e) or (r.text or '')[:160]
    code = e.get('code') if isinstance(e, dict) else None
    bad_key = (code == 100) or r.status_code in (400, 401, 403) and 'key' in str(err).lower()
    return None, f'失敗 (HTTP {r.status_code}) {err}', bool(bad_key)


def imgbb_upload_full(data, name, ttl_seconds=None, mime=None):
    """imgBB にアップロードする。({'url','thumb'} か None, 結果の説明) を返す。
    ①ファイルとして送る → ②だめならbase64で送る → ③期限つきが原因かもしれないので、期限なしでもう一度。
    (APIキーが間違っているときは、何度やっても同じなので、すぐやめる。大きい画像は、時間がかかるので1回だけ)"""
    key, src = get_imgbb_key()
    if not key:
        return None, 'APIキーが見つかりません(Renderの環境変数 IMGBB_API_KEY か、管理者コマンド /imgbbkey で設定してください)'
    if not IMG_USE_IMGBB:
        return None, 'IMG_USE_IMGBB=0 のため、imgBB は使いません'
    mime = mime or _sniff_image(data, True)
    tries = [(ttl_seconds, False), (ttl_seconds, True)] + ([(None, False)] if ttl_seconds else [])
    if len(data) > 1_500_000:
        tries = tries[:1]
    last = ''
    for ttl, b64 in tries:
        try:
            info, msg, bad_key = _imgbb_post(key, data, name, mime, ttl, b64)
        except Exception as err:
            info, msg, bad_key = None, f'通信エラー: {err}', False
        if info:
            return info, msg
        last = f"{'base64' if b64 else 'ファイル'}送信{'(期限なし)' if not ttl and ttl_seconds else ''}: {msg}"
        if bad_key:
            return None, f'{msg} → APIキーが正しくありません(取得元: {src})'
    return None, last


def imgbb_upload_ex(data, name, ttl_seconds=None, mime=None):
    info, msg = imgbb_upload_full(data, name, ttl_seconds, mime)
    return (info['url'] if info else None), msg


_imgbb_status = {'t': 0.0, 'ok': False, 'msg': ''}


def imgbb_check(force=False):
    """imgBB につながるか・APIキーが通るかを、画像を送らずに確認する(結果は45秒おぼえておく)。(OKか, 理由)
    画像なしで送ると、キーが正しければ「画像がない」というエラーが返り、キーがまちがいなら「キーが不正」と返る"""
    if not force and time.time() - _imgbb_status['t'] < 45:
        return _imgbb_status['ok'], _imgbb_status['msg']
    ok, msg = False, ''
    key, _src = get_imgbb_key()
    if not key:
        msg = 'APIキーが設定されていません'
    elif not IMG_USE_IMGBB:
        msg = 'imgBB は使わない設定です'
    else:
        try:
            r = requests.post(IMGBB_ENDPOINT, params={'key': key}, timeout=(4, 8), headers={'Accept': 'application/json'})
            try:
                j = r.json()
            except ValueError:
                j = {}
            e = j.get('error')
            em = str((e.get('message') if isinstance(e, dict) else e) or '')
            code = e.get('code') if isinstance(e, dict) else None
            if r.status_code >= 500 or r.status_code == 429:
                msg = f'imgBB が混み合っています (HTTP {r.status_code})'
            elif code == 100 or 'key' in em.lower():
                msg = 'APIキーが正しくありません'
            elif j:
                ok, msg = True, '接続OK'                       # キーは通って、画像がないと言われた = つながっている
            else:
                msg = f'imgBB の返事が読めません (HTTP {r.status_code})'
        except Exception as err:
            msg = f'imgBB につながりません: {err}'
    _imgbb_status.update({'t': time.time(), 'ok': ok, 'msg': msg})
    return ok, msg


def imgbb_upload(data, name, ttl_seconds=None, mime=None):
    """imgBB にアップロードして {'url','thumb'} を返す。使えない・失敗したときは None"""
    info, msg = imgbb_upload_full(data, name, ttl_seconds, mime)
    _imgbb_last.update({'ok': bool(info), 'msg': msg, 'at': datetime.utcnow()})
    print(('☁️ imgBB OK: ' if info else '⚠️ imgBB 失敗: ') + msg)
    if not info:
        _imgbb_status.update({'t': 0.0})                       # 次の確認では、もう一度ちゃんと調べる
    return info


@app.get('/api/img/status')
def img_status():
    """ステップ①: 画像を送る前の「imgBB につながるか」の確認。ok=True ならオリジナル画質のまま送れる"""
    try:
        require_auth()
        ok, msg = imgbb_check()
        return jsonify({'ok': True, 'imgbb': bool(ok), 'reason': msg, 'originalMax': IMG_ORIGINAL_MAX_BYTES})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.post('/api/img/upload')
def img_upload():
    """画像のアップロード。2つのやり方(mode):
      mode=original   … ステップ②-A: imgBB へ「オリジナルのまま」送る。成功したらURLだけをDBに保存。
                         失敗したら fallback=true を返す(アプリ側が圧縮版でやり直す)
      mode=compressed … ステップ②-B: アプリ側で圧縮済みの小さな画像を、サーバーのDBに保存する(imgBB が使えないとき用)"""
    kind, user_id, counted = None, None, False
    try:
        user_id = require_auth()
        kind = request.args.get('kind')
        mode = 'original' if request.args.get('mode') == 'original' else 'compressed'
        if kind not in ('icon', 'chat'):
            raise ApiError('画像の種類が不正です', 400)
        if kind == 'chat' and not IMG_CHAT_ENABLED:
            raise ApiError('チャットへの画像送信は現在オフです', 403)
        original = mode == 'original'
        limit = IMG_ORIGINAL_MAX_BYTES if original else (ICON_MAX_BYTES if kind == 'icon' else CHAT_IMG_MAX_BYTES)
        too_big = {'error': f'画像が大きすぎます({limit // 1000}KBまで)', 'fallback': original}
        if request.content_length and request.content_length > limit + 4096:
            return jsonify(too_big), 413
        data = request.get_data(cache=False)
        if not data:
            raise ApiError('画像が空です', 400)
        if len(data) > limit:
            return jsonify(too_big), 413
        mime = _sniff_image(data, any_format=original)
        if not mime:
            return jsonify({'error': 'この形式の画像は使えません' + ('' if original else '(WebP / JPEG のみ)'), 'fallback': original}), 400
        _img_rate_check(user_id, kind)
        counted = True
        img_id = secrets.token_hex(8)
        info = None
        if original:                                                              # ②-A オリジナルのまま imgBB へ
            ttl = IMG_CHAT_TTL_HOURS * 3600 if kind == 'chat' else None            # チャット画像は imgBB 側でも期限つき
            info = imgbb_upload(data, f'{kind}-{img_id}', ttl, mime)
            if not info:
                _img_rate_refund(user_id, kind)
                return jsonify({'error': 'imgBB に送れませんでした', 'fallback': True}), 502
            db_execute('INSERT INTO images (id, owner, kind, mime, size, data, url, thumb_url, created_at) VALUES (%s, %s, %s, %s, %s, NULL, %s, %s, %s)',
                       [img_id, user_id, kind, mime, len(data), info['url'], info.get('thumb'), datetime.utcnow()])
        else:                                                                     # ②-B 圧縮版を、自前保存(DB)
            db_execute('INSERT INTO images (id, owner, kind, mime, size, data, created_at) VALUES (%s, %s, %s, %s, %s, %s, %s)',
                       [img_id, user_id, kind, mime, len(data), psycopg2.Binary(data), datetime.utcnow()])
        if kind == 'icon':
            db_execute('UPDATE users SET icon = %s WHERE id = %s', [f'i:{img_id}', user_id])
            db_execute("DELETE FROM images WHERE owner = %s AND kind = 'icon' AND id <> %s", [user_id, img_id])     # 古いアイコンは消す
            cache_drop('chat:', 'rank:')
        else:
            purge_images()
        return jsonify({'ok': True, 'id': img_id, 'icon': f'i:{img_id}' if kind == 'icon' else None, 'size': len(data),
                        'host': 'imgbb' if info else 'local', 'url': info['url'] if info else None})
    except ApiError as e:
        return jsonify({'error': e.message, 'fallback': False}), e.status
    except Exception as err:
        print(f'img upload error: {err}')
        if counted and user_id and kind:
            _img_rate_refund(user_id, kind)
        return jsonify({'error': 'アップロードに失敗しました', 'fallback': request.args.get('mode') == 'original'}), 500


@app.get('/api/img/<img_id>')
def img_get(img_id):
    if not re.match(r'^[0-9a-f]{16}$', img_id or ''):
        return jsonify({'error': 'not found'}), 404
    try:
        rows = db_query('SELECT mime, data, url, thumb_url FROM images WHERE id = %s', [img_id])
        if not rows:
            return jsonify({'error': 'not found'}), 404
        if rows[0].get('url'):                                                    # imgBB の画像 → そちらへ案内(1日はブラウザが覚える)
            # ?s=t … 小さな表示(アイコンの丸など)用。imgBB の小さい版があればそれを、なければオリジナルを返す
            target = (rows[0].get('thumb_url') or rows[0]['url']) if request.args.get('s') == 't' else rows[0]['url']
            if request.args.get('px') == '1':
                # ?px=1 … サーバー経由。端末が imgBB に直接つなげないとき(iPad・フィルター・ブロッカーなど)用。
                #         アプリ側が、直接の読み込みに失敗したときだけ、自動でこちらに切り替える
                try:
                    up = requests.get(target, timeout=(4, 20), stream=True)
                    ctype = (up.headers.get('Content-Type') or '').split(';')[0].strip().lower()
                    if up.status_code != 200 or not ctype.startswith('image/'):
                        return jsonify({'error': 'not found'}), 404
                    body, size = [], 0
                    for chunk in up.iter_content(65536):
                        size += len(chunk)
                        if size > IMG_ORIGINAL_MAX_BYTES + 1_000_000:
                            return jsonify({'error': 'too large'}), 413
                        body.append(chunk)
                    resp = app.response_class(b''.join(body), mimetype=ctype)
                    resp.headers['Cache-Control'] = 'public, max-age=86400'
                    resp.headers['X-Content-Type-Options'] = 'nosniff'
                    resp.headers['Cross-Origin-Resource-Policy'] = 'cross-origin'
                    return resp
                except Exception as err:
                    print(f'img proxy error: {err}')
                    return jsonify({'error': 'error'}), 502
            resp = redirect(target, code=302)
            resp.headers['Cache-Control'] = 'public, max-age=86400'
            return resp
        if rows[0].get('data') is None:
            return jsonify({'error': 'not found'}), 404
        resp = app.response_class(bytes(rows[0]['data']), mimetype=rows[0]['mime'])
        resp.headers['Cache-Control'] = 'public, max-age=31536000, immutable'      # 画像のIDは作り直すたびに変わるので、ずっと使い回してOK
        resp.headers['X-Content-Type-Options'] = 'nosniff'
        resp.headers['Cross-Origin-Resource-Policy'] = 'cross-origin'
        return resp
    except Exception as err:
        print(f'img get error: {err}')
        return jsonify({'error': 'error'}), 500


@app.post('/api/account/icon')
def account_icon():
    """プリセット(絵文字+色)のアイコンに切り替える/アイコンを初期状態に戻す(画像のアップロードは /api/img/upload?kind=icon)"""
    try:
        user_id = require_auth()
        raw = str((request.get_json(silent=True) or {}).get('icon') or '')
        value = None
        if raw:
            parts = raw.split(':')
            if len(parts) != 3 or parts[0] != 'e' or parts[1] not in ICON_EMOJIS or not parts[2].isdigit() or int(parts[2]) >= ICON_COLOR_COUNT:
                raise ApiError('アイコンが不正です', 400)
            value = raw
        db_execute('UPDATE users SET icon = %s WHERE id = %s', [value, user_id])
        db_execute("DELETE FROM images WHERE owner = %s AND kind = 'icon'", [user_id])          # 使わなくなった画像は消して容量を空ける
        cache_drop('chat:', 'rank:')
        return jsonify({'ok': True, 'icon': value or ''})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


# ===================== 📮 サポートチャット (v3.8) =====================
# ご要望・不具合報告を送ると、運営(管理者)との専用チャットが開く。
#   ・普通のチャットのように、運営が1つずつ返信する
#   ・運営が「終了」すると、どちらからも送れなくなる → 送った人に 👍/👎 の評価が出る
#   ・👍 → 「問題は解決しました / リクエストありがとうございました」で完了
#   ・👎 → 別のチャットが新しく開く(元の内容つき)
SUPPORT_MAX_MSG = 500
SUPPORT_MAX_OPEN = 5
SUPPORT_LABEL = {'feature': '💡 ご要望', 'bug': '🐞 不具合報告'}
SUPPORT_RESULT_TEXT = {'feature': '👍 リクエストありがとうございました！ ご要望は大切に検討します。',
                       'bug': '👍 問題は解決しました。ご報告ありがとうございました！'}
_support_last = {}


def _iso(dt):
    return (dt.isoformat() + 'Z') if dt else None


def support_add_message(tid, sender, message, now=None):
    db_execute('INSERT INTO support_messages (thread_id, sender, message, created_at) VALUES (%s, %s, %s, %s)',
               [tid, sender, message, now or datetime.utcnow()])


def support_notify(kind, title, text, fields):
    send_discord_notification(DISCORD_WEBHOOK_BUG_REPORT if kind == 'bug' else DISCORD_WEBHOOK_FEATURE_REQUEST,
                              title, to_copy_block(text), 0xFF5555 if kind == 'bug' else 0xFFD93D, fields)


def support_create_thread(user_id, kind, first_message, title=None, reopened_from=None, system_note=None):
    """新しいチャットを作る。戻り値=チャットID(開いているチャットが多すぎるときは None)"""
    if db_query("SELECT COUNT(*) AS c FROM support_threads WHERE user_id = %s AND status = 'open'", [user_id])[0]['c'] >= SUPPORT_MAX_OPEN:
        return None
    now = datetime.utcnow()
    first = (first_message or '').strip()
    rows = db_query('INSERT INTO support_threads (user_id, kind, status, title, reopened_from, created_at, last_at, admin_unread, user_unread) '
                    'VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id',
                    [user_id, kind, 'open', (title or first.replace('\n', ' '))[:30], reopened_from, now, now, 1, 0])
    tid = rows[0]['id']
    if system_note:
        support_add_message(tid, 'system', system_note, now)
    if first:
        support_add_message(tid, 'user', first[:SUPPORT_MAX_MSG * 3], now)
    return tid


def _support_thread_for(user_id, tid):
    rows = db_query('SELECT t.*, u.display_name, u.icon, u.battlepass_xp FROM support_threads t LEFT JOIN users u ON u.id = t.user_id WHERE t.id = %s', [tid])
    if not rows:
        raise ApiError('チャットが見つかりません', 404)
    t = rows[0]
    if t['user_id'] != user_id and user_id != ADMIN_USER_ID:
        raise ApiError('このチャットは見られません', 403)
    return t


def _thread_view(t, viewer):
    is_admin = viewer == ADMIN_USER_ID and t['user_id'] != viewer
    return {'id': t['id'], 'kind': t['kind'], 'title': t.get('title') or '', 'status': t['status'], 'review': t.get('review'),
            'reopenedFrom': t.get('reopened_from'), 'userId': t['user_id'], 'userName': t.get('display_name') or t['user_id'],
            'userIcon': t.get('icon') or '', 'userLv': bp_level_of(t.get('battlepass_xp')),
            'lastAt': _iso(t.get('last_at')), 'createdAt': _iso(t.get('created_at')), 'closedAt': _iso(t.get('closed_at')),
            'unread': int(t['admin_unread'] if is_admin else t['user_unread'] or 0)}


@app.get('/api/support/threads')
def support_threads():
    try:
        user_id = require_auth()
        scope = request.args.get('scope')
        if scope == 'admin':
            if user_id != ADMIN_USER_ID:
                raise ApiError('管理者のみ', 403)
            rows = db_query("SELECT t.*, u.display_name, u.icon, u.battlepass_xp, (SELECT message FROM support_messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS preview "
                            "FROM support_threads t LEFT JOIN users u ON u.id = t.user_id ORDER BY CASE WHEN t.status = 'open' THEN 0 ELSE 1 END, t.last_at DESC LIMIT 100")
        else:
            rows = db_query("SELECT t.*, u.display_name, u.icon, u.battlepass_xp, (SELECT message FROM support_messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS preview "
                            "FROM support_threads t LEFT JOIN users u ON u.id = t.user_id WHERE t.user_id = %s ORDER BY t.last_at DESC LIMIT 60", [user_id])
        out = []
        for t in rows:
            v = _thread_view(t, user_id if scope == 'admin' else t['user_id'])
            v['preview'] = (t.get('preview') or '')[:60]
            out.append(v)
        return jsonify({'threads': out})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.get('/api/support/thread/<int:tid>')
def support_thread(tid):
    try:
        user_id = require_auth()
        t = _support_thread_for(user_id, tid)
        msgs = db_query('SELECT id, sender, message, created_at FROM support_messages WHERE thread_id = %s ORDER BY id ASC LIMIT 300', [tid])
        mine_is_owner = (t['user_id'] == user_id)
        # 開いた側の「未読」を0にする(運営が他人のチャットを開いたときは運営側の未読だけ0)
        db_execute('UPDATE support_threads SET ' + ('user_unread' if mine_is_owner else 'admin_unread') + ' = 0 WHERE id = %s', [tid])
        v = _thread_view(t, user_id if not mine_is_owner else t['user_id'])
        v['unread'] = 0
        return jsonify({'thread': v, 'canReview': mine_is_owner and t['status'] == 'closed' and not t.get('review'),
                        'isAdminView': (not mine_is_owner) and user_id == ADMIN_USER_ID,
                        'messages': [{'id': m['id'], 'sender': m['sender'], 'message': m['message'], 'at': _iso(m['created_at'])} for m in msgs]})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.post('/api/support/thread/<int:tid>/send')
def support_send(tid):
    try:
        user_id = require_auth()
        t = _support_thread_for(user_id, tid)
        message = str((request.get_json(silent=True) or {}).get('message') or '').strip()
        if not message:
            raise ApiError('メッセージを入力してください', 400)
        if len(message) > SUPPORT_MAX_MSG:
            raise ApiError(f'メッセージは{SUPPORT_MAX_MSG}文字以内にしてください', 400)
        if t['status'] != 'open':
            raise ApiError('このチャットは終了しました', 400)
        now_t = time.time()
        if now_t - _support_last.get(user_id, 0) < 1.0:
            raise ApiError('送信が早すぎます。少し待ってください', 429)
        _support_last[user_id] = now_t
        from_owner = (t['user_id'] == user_id)
        support_add_message(tid, 'user' if from_owner else 'admin', message)
        # 相手側の「未読」を増やす
        col = 'admin_unread' if from_owner else 'user_unread'
        db_execute(f'UPDATE support_threads SET last_at = %s, {col} = {col} + 1 WHERE id = %s', [datetime.utcnow(), tid])
        if from_owner and user_id != ADMIN_USER_ID:
            support_notify(t['kind'], f'💬 サポートチャットに新しいメッセージ #{tid}', message,
                           [{'name': '送信者', 'value': user_id, 'inline': True}, {'name': '種類', 'value': SUPPORT_LABEL.get(t['kind'], t['kind']), 'inline': True}])
        return jsonify({'ok': True})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.post('/api/support/thread/<int:tid>/close')
def support_close(tid):
    """管理者だけ。終了すると、どちらからも送れなくなり、相手に評価(👍/👎)が出る"""
    try:
        user_id = require_auth()
        if user_id != ADMIN_USER_ID:
            raise ApiError('管理者のみ', 403)
        t = _support_thread_for(user_id, tid)
        if t['status'] != 'open':
            raise ApiError('このチャットはもう終了しています', 400)
        now = datetime.utcnow()
        support_add_message(tid, 'system', '🔒 運営がこのチャットを終了しました。', now)
        db_execute("UPDATE support_threads SET status = 'closed', closed_at = %s, last_at = %s, user_unread = user_unread + 1, admin_unread = 0 WHERE id = %s", [now, now, tid])
        return jsonify({'ok': True})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.post('/api/support/thread/<int:tid>/review')
def support_review(tid):
    """終了したチャットの持ち主が 👍/👎 を選ぶ。👍=完了 / 👎=新しいチャットが開く"""
    try:
        user_id = require_auth()
        t = _support_thread_for(user_id, tid)
        if t['user_id'] != user_id:
            raise ApiError('評価できるのは、チャットを始めた本人だけです', 403)
        result = str((request.get_json(silent=True) or {}).get('result') or '')
        if result not in ('up', 'down'):
            raise ApiError('評価が不正です', 400)
        if t['status'] != 'closed':
            raise ApiError('チャットが終了してから評価できます', 400)
        if t.get('review'):
            raise ApiError('もう評価済みです', 400)
        now = datetime.utcnow()
        db_execute('UPDATE support_threads SET review = %s, user_unread = 0 WHERE id = %s', [result, tid])
        if result == 'up':
            text = SUPPORT_RESULT_TEXT.get(t['kind'], '👍 ありがとうございました！')
            support_add_message(tid, 'system', text, now)
            return jsonify({'ok': True, 'result': 'up', 'text': text})
        # 👎: 元の内容を引き継いだ新しいチャットを開く
        first = db_query("SELECT message FROM support_messages WHERE thread_id = %s AND sender = 'user' ORDER BY id ASC LIMIT 1", [tid])
        original = first[0]['message'] if first else ''
        new_id = support_create_thread(user_id, t['kind'], '【元の内容】' + original, title='(再)' + (t.get('title') or ''), reopened_from=tid,
                                       system_note=f'👎 前回のチャット #{tid} は未解決として再オープンされました。')
        if new_id is None:                                     # 開いているチャットが多すぎて作れなかったとき
            db_execute("UPDATE support_threads SET review = NULL WHERE id = %s", [tid])
            raise ApiError(f'開いているチャットが{SUPPORT_MAX_OPEN}件あります。終わってから評価してください', 400)
        support_add_message(tid, 'system', '👎 未解決として、新しいチャットを開きました。', now)
        support_notify(t['kind'], f'👎 未解決で再オープン #{new_id}(元 #{tid})', original,
                       [{'name': '送信者', 'value': user_id, 'inline': True}, {'name': '種類', 'value': SUPPORT_LABEL.get(t['kind'], t['kind']), 'inline': True}])
        return jsonify({'ok': True, 'result': 'down', 'newThreadId': new_id, 'text': '👎 ご不便をおかけしました。新しいチャットを開きました。'})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.get('/api/support/summary')
def support_summary():
    """通知バッジ用: 運営からの未読 / 評価待ち / (管理者なら)未対応のチャット数"""
    try:
        user_id = require_auth()
        unread = db_query('SELECT COUNT(*) AS c FROM support_threads WHERE user_id = %s AND user_unread > 0', [user_id])[0]['c']
        review = db_query("SELECT COUNT(*) AS c FROM support_threads WHERE user_id = %s AND status = 'closed' AND review IS NULL", [user_id])[0]['c']
        out = {'unread': int(unread), 'pendingReview': int(review), 'adminUnread': 0, 'adminOpen': 0}
        if user_id == ADMIN_USER_ID:
            out['adminUnread'] = int(db_query("SELECT COUNT(*) AS c FROM support_threads WHERE status = 'open' AND admin_unread > 0")[0]['c'])
            out['adminOpen'] = int(db_query("SELECT COUNT(*) AS c FROM support_threads WHERE status = 'open'")[0]['c'])
        return jsonify(out)
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


# ===================== 🪪 表示名 / ID変更 / 管理者IDの引っ越し (v3.7) =====================
# ・ID = ログインに使う名前(半角英数字とアンダースコア3〜20文字)。7日に1回だけ変更できる。変えると通知がDiscordに届く
# ・表示名 = ランキング・チャット・フレンドなどに出る名前(日本語OK・16文字まで・何度でも変更OK・同じ名前の人がいてもOK)
ID_CHANGE_DAYS = 7
DISPLAY_NAME_MAX = 16
RESERVED_IDS = {ADMIN_USER_ID.lower(), LEGACY_ADMIN_ID.lower(), 'admin', 'administrator', 'nexus', 'system', 'owner', 'staff', 'moderator'}
RESERVED_NAME_EXACT = {'nexus', 'admin', 'system', 'spirit', 'owner'}
RESERVED_NAME_WORDS = ('vortx', '運営', '管理者', '管理人', 'ゲスト')       # 運営のなりすまし防止(管理者本人は使える)
_DN_SYMBOLS = set('・ー〜～★☆♪♡♥!?！？._-＿')
_DN_FORBIDDEN = set('<>&"\'`\\')

# ユーザーIDが入っている列の一覧(ID変更・管理者IDの引っ越しで、全部まとめて書き換える)
USER_ID_COLUMNS = [
    ('chat_messages', 'user_id'), ('friend_requests', 'from_id'), ('friend_requests', 'to_id'),
    ('friends', 'user_id'), ('friends', 'friend_id'), ('dm_messages', 'from_id'), ('dm_messages', 'to_id'),
    ('duels', 'challenger_id'), ('duels', 'opponent_id'), ('weekly_challenge_scores', 'user_id'),
    ('mini_scores', 'user_id'), ('poll_votes', 'user_id'), ('polls', 'created_by'),
    ('gifts', 'to_user'), ('gifts', 'from_user'), ('daily_bonus', 'user_id'),
    ('images', 'owner'), ('support_threads', 'user_id'), ('devices', 'user_id'),
    ('hub_posts', 'user_id'), ('hub_reviews', 'user_id'), ('hub_official', 'user_id'),
]
# 新しいIDに「持ち主のいない古いデータ」(アカウント削除の残り)があると重複エラーになる表は、先に片付ける
ORPHAN_PURGE = [('friend_requests', 'from_id'), ('friend_requests', 'to_id'), ('friends', 'user_id'), ('friends', 'friend_id'),
                ('weekly_challenge_scores', 'user_id'), ('mini_scores', 'user_id'), ('poll_votes', 'user_id'), ('daily_bonus', 'user_id'), ('devices', 'user_id'),
                ('hub_reviews', 'user_id'), ('hub_official', 'user_id')]


def rename_user(cur, old_id, new_id):
    """同じトランザクションの中で、全テーブルのIDを old_id → new_id に書き換える"""
    for tbl, col in ORPHAN_PURGE:
        cur.execute(f'DELETE FROM {tbl} WHERE {col} = %s', [new_id])
    cur.execute('UPDATE users SET id = %s WHERE id = %s', [new_id, old_id])
    for tbl, col in USER_ID_COLUMNS:
        cur.execute(f'UPDATE {tbl} SET {col} = %s WHERE {col} = %s', [new_id, old_id])


def migrate_admin_id():
    """旧管理者(LEGACY_ADMIN_ID)のアカウントを ADMIN_USER_ID に引っ越す。パスワード・スキン・フレンド等は全てそのまま。
    新IDを既に誰かが使っているときは何もしない(ログに警告だけ出す)。"""
    if LEGACY_ADMIN_ID == ADMIN_USER_ID:
        return
    try:
        with db_transaction() as cur:
            cur.execute('SELECT id FROM users WHERE id IN (%s, %s) FOR UPDATE', [LEGACY_ADMIN_ID, ADMIN_USER_ID])
            ids = {r['id'] for r in cur.fetchall()}
            if LEGACY_ADMIN_ID in ids and ADMIN_USER_ID not in ids:
                rename_user(cur, LEGACY_ADMIN_ID, ADMIN_USER_ID)
                print(f'👑 管理者IDを引っ越しました: {LEGACY_ADMIN_ID} → {ADMIN_USER_ID}')
            elif LEGACY_ADMIN_ID in ids and ADMIN_USER_ID in ids:
                print(f'⚠️ 管理者IDの引っ越しをスキップ: {ADMIN_USER_ID} は既に別のアカウントで使われています')
    except Exception as err:
        print(f'管理者IDの引っ越しに失敗: {err}')


def bootstrap_admin():
    """管理者アカウント(ADMIN_USER_ID)が無いとき、環境変数 ADMIN_INIT_PASSWORD があれば、起動時に作る(復旧用)。
    ・管理者のIDは予約IDなので、普通の /api/register では作れない。消してしまったときは、これで作り直す
    ・すでにあるときは、何もしない(パスワードを上書きしない)。作ったあとは、環境変数を消すこと
    ・ログインに使うパスワードは、ADMIN_INIT_PASSWORD の値(8文字以上)。復元コードは、サーバーのログに1回だけ出る"""
    pw = (os.getenv('ADMIN_INIT_PASSWORD') or '').strip()
    if not pw:
        return
    try:
        if db_query('SELECT 1 FROM users WHERE id = %s', [ADMIN_USER_ID]):
            print(f'👑 ADMIN_INIT_PASSWORD が設定されたままです。管理者アカウント({ADMIN_USER_ID})は すでにあるので、何もしません。この環境変数は、削除してください')
            return
        if len(pw) < 8:
            print('⚠️ ADMIN_INIT_PASSWORD は 8文字以上にしてください。管理者アカウントは作りませんでした')
            return
        code = generate_recovery_code()
        with db_transaction() as cur:
            for tbl, col in ORPHAN_PURGE:                          # 消えたアカウントの「持ち主のいない古いデータ」を片付ける(重複エラー防止)
                cur.execute(f'DELETE FROM {tbl} WHERE {col} = %s', [ADMIN_USER_ID])
            cur.execute('INSERT INTO users (id, password_hash, recovery_code, recovery_code_used, display_name) VALUES (%s, %s, %s, %s, %s)',
                        [ADMIN_USER_ID, hash_password(pw), code, False, ADMIN_USER_ID])
        print(f'👑 管理者アカウント({ADMIN_USER_ID})を作りました。パスワードは ADMIN_INIT_PASSWORD の値です。復元コード: {code}')
        print('   ★ もう、環境変数 ADMIN_INIT_PASSWORD は不要です。Render の Environment から削除してください(残しても、上書きはされません)')
    except Exception as err:
        print(f'⚠️ 管理者アカウントの作成に失敗: {err}')


def id_is_reserved(user_id):
    return str(user_id or '').lower() in RESERVED_IDS


def clean_display_name(raw, is_admin=False):
    """表示名を検査して整える。空文字なら「IDをそのまま表示」に戻す。不正なら ApiError"""
    name = unicodedata.normalize('NFC', str(raw or '')).strip()
    name = re.sub(r'[\s\u3000]+', ' ', name)
    if not name:
        return ''
    if len(name) > DISPLAY_NAME_MAX:
        raise ApiError(f'表示名は{DISPLAY_NAME_MAX}文字以内にしてください', 400)
    marks = 0
    for ch in name:
        cat = unicodedata.category(ch)
        marks = marks + 1 if cat[0] == 'M' else 0
        ok = (ch == ' ' or cat[0] in 'LN' or cat[0] == 'M' or ch in _DN_SYMBOLS or cat in ('So', 'Sk') or ch in '\u200d\ufe0f')
        if ch in _DN_FORBIDDEN or not ok or marks > 2:
            raise ApiError('表示名に使えない文字が含まれています(日本語・英数字・一部の記号・絵文字が使えます)', 400)
    if re.search(r'https?:|www\.|\.(com|net|jp|gg|io)\b', name, re.I):
        raise ApiError('表示名にURLは使えません', 400)
    if not is_admin:
        norm = unicodedata.normalize('NFKC', name).casefold().replace(' ', '')
        norm = norm.translate(str.maketrans('01345@$', 'oleasas'))        # 0→o 1→l 3→e 4→a 5→s など、似た文字での言い換えも見破る
        if norm in RESERVED_NAME_EXACT or any(w in norm for w in RESERVED_NAME_WORDS):
            raise ApiError('その表示名は使えません', 400)
    return name


def card_map(ids):
    """{ID: {'name': 表示名(未設定ならID), 'icon': アイコン, 'lv': バトルパスLv}} をまとめて取る"""
    ids = list({i for i in ids if i})
    if not ids:
        return {}
    rows = db_query('SELECT id, display_name, icon, battlepass_xp FROM users WHERE id = ANY(%s)', [ids])
    out = {r['id']: {'name': r.get('display_name') or r['id'], 'icon': r.get('icon') or '', 'lv': bp_level_of(r.get('battlepass_xp'))} for r in rows}
    return {i: out.get(i, {'name': i, 'icon': '', 'lv': None}) for i in ids}


def name_map(ids):
    """{ID: 表示名(未設定ならID)} をまとめて取る"""
    return {i: c['name'] for i, c in card_map(ids).items()}


def _wait_text(sec):
    sec = int(sec)
    d, h, m = sec // 86400, (sec % 86400) // 3600, (sec % 3600) // 60
    return f'{d}日{h}時間' if d else (f'{h}時間{m}分' if h else f'{max(1, m)}分')


@app.get('/api/account/info')
def account_info():
    try:
        user_id = require_auth()
        rows = db_query("SELECT display_name, icon, id_changed_at, "
                        "GREATEST(0, COALESCE(EXTRACT(EPOCH FROM ((id_changed_at + make_interval(days => %s))::timestamptz - NOW())), 0))::bigint AS wait_sec "
                        "FROM users WHERE id = %s", [ID_CHANGE_DAYS, user_id])
        if not rows:
            raise ApiError('ユーザーが見つかりません', 404)
        r = rows[0]
        icon_now = r.get('icon') or ''
        return jsonify({'id': user_id, 'displayName': r.get('display_name') or '', 'idChangeDays': ID_CHANGE_DAYS,
                        'waitSec': int(r['wait_sec'] or 0), 'canChangeId': int(r['wait_sec'] or 0) == 0 and user_id != ADMIN_USER_ID,
                        'isAdmin': user_id == ADMIN_USER_ID, 'nameMax': DISPLAY_NAME_MAX,
                        'icon': icon_now, 'iconEmojis': ICON_EMOJIS, 'iconColors': ICON_COLOR_COUNT, 'iconMaxBytes': ICON_MAX_BYTES,
                        'chatImages': IMG_CHAT_ENABLED, 'chatImageMaxBytes': CHAT_IMG_MAX_BYTES, 'chatImageTtlHours': IMG_CHAT_TTL_HOURS})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.post('/api/account/display-name')
def account_display_name():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        name = clean_display_name(body.get('name'), is_admin=(user_id == ADMIN_USER_ID))
        db_execute('UPDATE users SET display_name = %s WHERE id = %s', [name or None, user_id])
        cache_drop('chat:', 'rank:')
        return jsonify({'ok': True, 'displayName': name, 'name': name or user_id})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        print(f'display name error: {err}')
        return jsonify({'error': 'サーバーエラー'}), 500


@app.post('/api/account/change-id')
def account_change_id():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        new_id = str(body.get('newId') or '').strip()
        password = body.get('password')
        if user_id == ADMIN_USER_ID:
            raise ApiError('管理者アカウントのIDは変更できません', 403)
        if not password:
            raise ApiError('確認のため、パスワードを入力してください', 400)
        if not re.match(r'^[a-zA-Z0-9_]{3,20}$', new_id):
            raise ApiError('IDは半角英数字とアンダースコアで3〜20文字です', 400)
        if new_id == user_id:
            raise ApiError('今のIDと同じです', 400)
        if id_is_reserved(new_id):
            raise ApiError('このIDは使えません', 400)
        with db_transaction() as cur:
            cur.execute("SELECT password_hash, banned, display_name, "
                        "GREATEST(0, COALESCE(EXTRACT(EPOCH FROM ((id_changed_at + make_interval(days => %s))::timestamptz - NOW())), 0))::bigint AS wait_sec "
                        "FROM users WHERE id = %s FOR UPDATE", [ID_CHANGE_DAYS, user_id])
            row = cur.fetchone()
            if not row:
                raise ApiError('ユーザーが見つかりません', 404)
            if row.get('banned'):
                raise ApiError('このアカウントはBANされています', 403)
            if not check_password(password, row['password_hash']):
                raise ApiError('パスワードが違います', 401)
            if int(row['wait_sec'] or 0) > 0:
                raise ApiError(f'IDは{ID_CHANGE_DAYS}日に1回だけ変更できます。あと{_wait_text(row["wait_sec"])}で変更できます', 429)
            cur.execute('SELECT 1 FROM users WHERE id = %s', [new_id])
            if cur.fetchone():
                raise ApiError('このIDは既に使われています', 400)
            rename_user(cur, user_id, new_id)
            cur.execute('UPDATE users SET id_changed_at = NOW() WHERE id = %s', [new_id])
            display = row.get('display_name') or ''
        cache_drop('chat:', 'rank:')
        token = make_token(new_id)
        send_discord_notification(
            DISCORD_WEBHOOK_ID_CHANGE or DISCORD_WEBHOOK_AUTH, '🪪 IDが変更されました', f'**{user_id}** → **{new_id}**', 0xFFA500,
            [{'name': '旧ID', 'value': f'`{user_id}`', 'inline': True}, {'name': '新ID', 'value': f'`{new_id}`', 'inline': True},
             {'name': '表示名', 'value': display or '(未設定)', 'inline': True},
             {'name': '📅 変更日時', 'value': datetime.now().strftime('%Y/%m/%d %H:%M:%S'), 'inline': True},
             {'name': '⏳ 次に変更できるのは', 'value': f'{ID_CHANGE_DAYS}日後', 'inline': True}]
        )
        return jsonify({'ok': True, 'id': new_id, 'token': token, 'waitSec': ID_CHANGE_DAYS * 86400})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        if 'unique' in str(err).lower() or 'duplicate' in str(err).lower():
            return jsonify({'error': 'このIDは既に使われています'}), 400
        print(f'change id error: {err}')
        return jsonify({'error': 'サーバーエラー'}), 500


# ===================== ユーザー登録 =====================
@app.post('/api/register')
def register():
    body = request.get_json(silent=True) or {}
    user_id = body.get('id')
    password = body.get('password')
    if not user_id or not password or len(password) < 6:
        return jsonify({'error': 'IDとパスワード(6文字以上)が必要です'}), 400
    if not re.match(r'^[a-zA-Z0-9_]{3,20}$', user_id):
        return jsonify({'error': 'IDは半角英数字とアンダースコアで3〜20文字です'}), 400
    if id_is_reserved(user_id):
        return jsonify({'error': 'このIDは使えません'}), 400
    try:
        display_name = clean_display_name(body.get('displayName'))          # 任意(日本語OK)。空ならIDがそのまま表示名
        if db_query('SELECT * FROM users WHERE id = %s', [user_id]):
            return jsonify({'error': 'このIDは既に使われています'}), 400
        pw_hash = hash_password(password)
        recovery_code = generate_recovery_code()
        db_execute(
            'INSERT INTO users (id, password_hash, recovery_code, recovery_code_used, display_name) VALUES (%s, %s, %s, %s, %s)',
            [user_id, pw_hash, recovery_code, False, display_name or None]
        )
        token = make_token(user_id)
        halloween.eng_send_welcome_gift(db_query, user_id)      # 🎁 ウェルカムギフト(ログイン後に開封できる)
        send_discord_notification(
            DISCORD_WEBHOOK_AUTH, '📝 新規ユーザー登録', f'ユーザー **{user_id}** が新規登録しました！', 0x00FF00,
            [{'name': '🔑 復元コード', 'value': f'`{recovery_code}`', 'inline': False},
             {'name': '📅 登録日時', 'value': datetime.now().strftime('%Y/%m/%d %H:%M:%S'), 'inline': True}]
        )
        return jsonify({'token': token, 'id': user_id, 'displayName': display_name, 'icon': '', 'lv': 1, 'recoveryCode': recovery_code})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        print(err)
        return jsonify({'error': 'サーバーエラー'}), 500


# ===================== ログイン =====================
@app.post('/api/login')
def login():
    body = request.get_json(silent=True) or {}
    user_id = body.get('id')
    password = body.get('password')
    try:
        rows = db_query('SELECT * FROM users WHERE id = %s', [user_id])
        if not rows:
            return jsonify({'error': 'IDまたはパスワードが間違っています'}), 401
        user = rows[0]
        if user.get('banned'):
            return jsonify({'error': 'このアカウントはBANされています'}), 403
        if not password or not check_password(password, user['password_hash']):
            return jsonify({'error': 'IDまたはパスワードが間違っています'}), 401
        db_execute('UPDATE users SET last_login = NOW() WHERE id = %s', [user_id])
        token = make_token(user_id)
        send_discord_notification(
            DISCORD_WEBHOOK_LOGIN, '🔐 ログイン検出', f'ユーザー **{user_id}** がログインしました。', 0x5865F2,
            [{'name': '🕐 ログイン日時', 'value': datetime.now().strftime('%Y/%m/%d %H:%M:%S'), 'inline': True},
             {'name': '🏆 現在のベストスコア', 'value': f"{user.get('best_score') or 0}点", 'inline': True}]
        )
        return jsonify({
            'token': token, 'id': user_id, 'displayName': user.get('display_name') or '', 'icon': user.get('icon') or '', 'lv': bp_level_of(user.get('battlepass_xp')),
            'bestScore': user.get('best_score'), 'bestScores': user.get('best_scores') or {},
            'coins': int(user.get('coins') or 0), 'playTime': user.get('play_time') or 0,
            'lastLogin': user.get('last_login').isoformat() if user.get('last_login') else None
        })
    except Exception as err:
        print(err)
        return jsonify({'error': 'サーバーエラー'}), 500


# ===================== 🔑 端末(HWID)ログイン (v3.9) =====================
# Cookie の代わりに、端末ごとの「端末ID(HWID)+秘密のキー」でログインを保存する。
#   ・端末IDはブラウザが1回だけ作る(ブラウザはパソコンのシリアル番号などの本当のハードウェアIDを読めないため、乱数で作る)
#   ・秘密のキーは、ログインのあとサーバーが発行する。サーバーにはハッシュだけを保存する(端末IDだけでは入れない)
#   ・v4.1: 1つの端末(HWID)に紐づくアカウントは1つだけ。ログイン/新規登録で紐づき、ログアウトで外れる。
#     ページを開くたびにHWIDを確認し、紐づいたアカウントがあればそのままログイン、なければゲスト。
#     バグなどで複数に紐づいていたら、いちばん新しくログインしたアカウントにそろえる
#   ・1アカウントにつき最大8台(古い順に外れる)。管理者コマンド /devices・/revokedevices で確認・解除できる
DEVICE_MAX_PER_USER = 8
_DEVICE_ID_RE = re.compile(r'^[0-9a-f]{32,64}$')
_device_hits = {}


def _hash_key(key):
    return hashlib.sha256((key or '').encode('utf-8')).hexdigest()


def _client_ip():
    return (request.headers.get('X-Forwarded-For', '').split(',')[0].strip() or request.remote_addr or '?')


def _device_rate(key, limit=20, window=60):
    now = time.time()
    hits = [t for t in _device_hits.get(key, []) if now - t < window]
    if len(hits) >= limit:
        raise ApiError('しばらく待ってからお試しください', 429)
    hits.append(now)
    _device_hits[key] = hits
    if len(_device_hits) > 5000:
        _device_hits.clear()


@app.post('/api/device/register')
def device_register():
    """ログイン直後に呼ぶ。この端末を登録して、秘密のキーを1回だけ返す"""
    try:
        user_id = require_auth()
        b = request.get_json(silent=True) or {}
        device_id = str(b.get('deviceId') or '').lower()
        if not _DEVICE_ID_RE.match(device_id):
            raise ApiError('端末IDが不正です', 400)
        _device_rate('reg:' + user_id)
        key = secrets.token_urlsafe(32)
        # このHWIDを、いまログインしているアカウントだけに紐づける(前に紐づいていた別アカウントは外れる)
        db_execute("DELETE FROM devices WHERE device_id = %s AND user_id <> %s", [device_id, user_id])
        db_execute("""INSERT INTO devices (device_id, user_id, key_hash, fp, ua) VALUES (%s, %s, %s, %s, %s)
                      ON CONFLICT (device_id, user_id) DO UPDATE SET key_hash = EXCLUDED.key_hash, fp = EXCLUDED.fp, ua = EXCLUDED.ua, last_used = NOW()""",
                   [device_id, user_id, _hash_key(key), str(b.get('fp') or '')[:64], (request.headers.get('User-Agent') or '')[:200]])
        db_execute("""DELETE FROM devices WHERE user_id = %s AND device_id NOT IN
                      (SELECT device_id FROM devices WHERE user_id = %s ORDER BY last_used DESC LIMIT %s)""",
                   [user_id, user_id, DEVICE_MAX_PER_USER])
        return jsonify({'ok': True, 'deviceKey': key})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        print(f'device register error: {err}')
        return jsonify({'error': 'サーバーエラー'}), 500


@app.post('/api/device/login')
def device_login():
    """ページを開くたびに呼ばれる。このHWIDに紐づいたアカウントがあれば、そのアカウントでログインする。
    なければ 401(→ アプリ側はゲストになる)。複数のアカウントに紐づいていたら、いちばん新しいログインのものを使う"""
    try:
        b = request.get_json(silent=True) or {}
        device_id, key = str(b.get('deviceId') or '').lower(), str(b.get('deviceKey') or '')
        if not _DEVICE_ID_RE.match(device_id) or not key:
            raise ApiError('この端末はまだ登録されていません', 401)
        _device_rate('ip:' + _client_ip(), 60)
        _device_rate('dev:' + device_id)
        rows = db_query('SELECT user_id, key_hash, last_used FROM devices WHERE device_id = %s ORDER BY last_used DESC', [device_id])
        want = _hash_key(key)
        match = next((r for r in rows if hmac.compare_digest(r['key_hash'], want)), None)      # 新しい順なので、最初に合ったものが最新
        if not match:
            raise ApiError('この端末のログインは無効になりました', 401)
        users = db_query('SELECT * FROM users WHERE id = %s', [match['user_id']])
        if not users:
            db_execute('DELETE FROM devices WHERE device_id = %s AND user_id = %s', [device_id, match['user_id']])
            raise ApiError('アカウントが見つかりません', 401)
        u = users[0]
        if u.get('banned'):
            raise ApiError('このアカウントはBANされています', 403)
        if len(rows) > 1:                                                                       # 重複していた分は片づける(最新だけ残す)
            db_execute('DELETE FROM devices WHERE device_id = %s AND user_id <> %s', [device_id, u['id']])
        db_execute('UPDATE devices SET last_used = NOW() WHERE device_id = %s AND user_id = %s', [device_id, u['id']])
        db_execute('UPDATE users SET last_login = NOW() WHERE id = %s', [u['id']])
        return jsonify({'token': make_token(u['id']), 'id': u['id'], 'displayName': u.get('display_name') or '',
                        'icon': u.get('icon') or '', 'lv': bp_level_of(u.get('battlepass_xp'))})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        print(f'device login error: {err}')
        return jsonify({'error': 'サーバーエラー'}), 500


@app.post('/api/device/logout')
def device_logout():
    """ログアウトしたとき、この端末の自動ログインを消す"""
    try:
        user_id = require_auth()
        device_id = str((request.get_json(silent=True) or {}).get('deviceId') or '').lower()
        if _DEVICE_ID_RE.match(device_id):
            db_execute('DELETE FROM devices WHERE device_id = %s', [device_id])        # ログアウト = この端末とアカウントの紐付けを無しにする
        return jsonify({'ok': True})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


# ===================== パスワード復元 =====================
@app.post('/api/recover')
def recover():
    body = request.get_json(silent=True) or {}
    user_id = body.get('id')
    recovery_code = body.get('recoveryCode')
    new_password = body.get('newPassword')
    if not new_password or len(new_password) < 6:
        return jsonify({'error': '新しいパスワードは6文字以上が必要です'}), 400
    try:
        rows = db_query(
            'SELECT * FROM users WHERE id = %s AND recovery_code = %s AND recovery_code_used = false',
            [user_id, recovery_code]
        )
        if not rows:
            return jsonify({'error': '無効な復元コードです（既に使われたか期限切れです）'}), 400
        pw_hash = hash_password(new_password)
        new_recovery_code = generate_recovery_code()
        db_execute(
            'UPDATE users SET password_hash = %s, recovery_code = %s, recovery_code_used = false WHERE id = %s',
            [pw_hash, new_recovery_code, user_id]
        )
        send_discord_notification(
            DISCORD_WEBHOOK_AUTH, '🔄 パスワード再設定', f'ユーザー **{user_id}** のパスワードが再設定されました。', 0xFFA500,
            [{'name': '🆕 新しい復元コード', 'value': f'`{new_recovery_code}`', 'inline': False},
             {'name': '⚠️ 注意', 'value': 'このコードは使い捨てです。次回再設定時に再発行されます。', 'inline': False}]
        )
        return jsonify({'success': True, 'message': 'パスワードを再設定しました。', 'newRecoveryCode': new_recovery_code})
    except Exception as err:
        print(err)
        return jsonify({'error': 'サーバーエラー'}), 500


# ===================== 復元コード再発行 =====================
@app.post('/api/renew-recovery')
def renew_recovery():
    body = request.get_json(silent=True) or {}
    user_id = body.get('id')
    if not user_id:
        return jsonify({'error': 'IDが必要です'}), 400
    try:
        if not db_query('SELECT * FROM users WHERE id = %s', [user_id]):
            return jsonify({'error': 'ユーザーが見つかりません'}), 404
        new_recovery_code = generate_recovery_code()
        db_execute('UPDATE users SET recovery_code = %s, recovery_code_used = false WHERE id = %s',
                   [new_recovery_code, user_id])
        send_discord_notification(
            DISCORD_WEBHOOK_AUTH, '🔑 復元コード再発行', f'ユーザー **{user_id}** の復元コードが再発行されました。', 0x9B59B6,
            [{'name': '🆕 新しい復元コード', 'value': f'`{new_recovery_code}`', 'inline': False}]
        )
        return jsonify({'success': True, 'recoveryCode': new_recovery_code})
    except Exception as err:
        print(err)
        return jsonify({'error': 'サーバーエラー'}), 500


# ===================== データ同期 =====================
@app.post('/api/sync')
def sync_post():
    token = get_token_from_request()
    if not token:
        return jsonify({'error': '認証が必要です'}), 401
    try:
        user_id = jwt.decode(token, JWT_SECRET, algorithms=['HS256'])['id']
    except Exception:
        return jsonify({'error': '認証エラー'}), 401
    try:
        body = request.get_json(silent=True) or {}
        best_score = _safe_big(body.get('bestScore'))        # v4.3: 巨大な数・NaN・無限大でもエラーにしない
        coins = body.get('coins')
        skins = body.get('skins')
        equipped_skin = body.get('equippedSkin')
        quests = body.get('quests')
        mode = body.get('mode')
        play_time = body.get('playTime')
        if play_time is not None:
            try:
                play_time = max(0, min(2_000_000_000, int(play_time)))
            except (TypeError, ValueError, OverflowError):
                play_time = None

        update_fields = []
        values = []

        # 以前は「size===8のときだけ保存」という条件があり、8×8以外の盤面サイズで遊んだ
        # soft/baked/hardモードのスコアがサーバーに一切保存されないバグがあった。

# フロントから「これは実際にプレイした結果だよ」という印（fromPlay）が来る。
        # 管理者コマンドで入れた仮のスコアは、この印が来たときだけ上書きを許可する。
        from_play = bool(body.get('fromPlay'))
        if mode and best_score is not None:
            rows = db_query('SELECT best_scores, best_score, admin_forced_scores FROM users WHERE id = %s', [user_id])
            best_scores = (rows[0]['best_scores'] if rows else None) or {}
            forced = (rows[0].get('admin_forced_scores') if rows else None) or {}
            if from_play and forced.get(mode):
                # 管理者が /setscore で入れた値は「1回だけ有効」。
                # 実際のプレイ結果が届いたら、それを正として上書きし、フタを外す。
                best_scores[mode] = best_score
                forced.pop(mode, None)
                update_fields.append('best_scores = %s')
                values.append(json.dumps(best_scores))
                update_fields.append('admin_forced_scores = %s')
                values.append(json.dumps(forced))
            elif not best_scores.get(mode) or best_score > best_scores[mode]:
                best_scores[mode] = best_score
                update_fields.append('best_scores = %s')
                values.append(json.dumps(best_scores))
            if best_score > 0:
                current_best = int((rows[0].get('best_score') if rows else 0) or 0)
                if best_score > current_best:
                    update_fields.append('best_score = %s')
                    values.append(best_score)

        if coins is not None:
            # コインは桁数の制限なし。端末が送ってくるのはJavaScriptの数(約15桁を超えると丸まる)なので、
            # 「サーバーの正確な値を丸めたものと同じ」なら、端末は変えていないとみなして上書きしない(正確な桁を守る)
            new_coins = _safe_big(coins)
            if new_coins is not None:
                cur_rows = db_query('SELECT coins FROM users WHERE id = %s', [user_id])
                cur_coins = int((cur_rows[0].get('coins') if cur_rows else 0) or 0)
                if not (cur_coins > 2 ** 53 and _same_as_float(cur_coins, coins)):
                    update_fields.append('coins = %s')
                    values.append(new_coins)
        if skins is not None:
            existing_rows = db_query('SELECT skins FROM users WHERE id = %s', [user_id])
            existing_skins = json.loads((existing_rows[0]['skins'] if existing_rows else None) or '["default"]')
            safe_skins = [s for s in (skins if isinstance(skins, list) else [])
                          if s in existing_skins or s not in GACHA_SKIN_ID_SET]
            update_fields.append('skins = %s')
            values.append(json.dumps(safe_skins))
        if equipped_skin is not None:
            update_fields.append('equipped_skin = %s')
            values.append(equipped_skin or 'default')
        if quests is not None:
            update_fields.append('quests = %s')
            values.append(json.dumps(quests or []))
        if play_time is not None:
            update_fields.append('play_time = %s')
            values.append(play_time or 0)

        if not update_fields:
            rows = db_query('SELECT best_scores, coins FROM users WHERE id = %s', [user_id])
            return jsonify({'success': True,
                            'bestScores': (rows[0]['best_scores'] if rows else None) or {},
                            'coins': int((rows[0]['coins'] if rows else 0) or 0)})
        values.append(user_id)
        query = f"UPDATE users SET {', '.join(update_fields)} WHERE id = %s"
        db_execute(query, values)
        rows = db_query('SELECT best_scores, coins FROM users WHERE id = %s', [user_id])
        return jsonify({'success': True,
                        'bestScores': (rows[0]['best_scores'] if rows else None) or {},
                        'coins': int((rows[0]['coins'] if rows else 0) or 0)})
    except Exception as err:
        print(err)
        return jsonify({'error': '認証エラー'}), 401


@app.get('/api/sync')
def sync_get():
    token = get_token_from_request()
    if not token:
        return jsonify({'error': '認証が必要です'}), 401
    try:
        user_id = jwt.decode(token, JWT_SECRET, algorithms=['HS256'])['id']
        # 1回の問い合わせで「オンライン時刻の更新(8秒以上空いたときだけ)」と「データ取得」を済ませる
        rows = db_query("""
            WITH touch AS (
                UPDATE users SET last_active = NOW()
                WHERE id = %s AND (last_active IS NULL OR last_active < NOW() - INTERVAL '8 seconds') RETURNING 1
            )
            SELECT best_score, best_scores, coins, play_time, skins, equipped_skin, quests, display_name, icon, battlepass_xp FROM users WHERE id = %s
        """, [user_id, user_id])
        if not rows:
            return jsonify({'error': 'ユーザーが見つかりません'}), 404
        user = rows[0]
        return jsonify({
            'bestScore': user.get('best_score'), 'bestScores': user.get('best_scores') or {},
            'coins': int(user.get('coins') or 0), 'playTime': user.get('play_time') or 0,
            'skins': json.loads(user.get('skins') or '["default"]'),
            'equippedSkin': user.get('equipped_skin') or 'default',
            'quests': json.loads(user.get('quests') or '[]'),
            'displayName': user.get('display_name') or '', 'icon': user.get('icon') or '', 'lv': bp_level_of(user.get('battlepass_xp'))
        })
    except Exception:
        return jsonify({'error': '認証エラー'}), 401


# ===================== ランキング =====================
RANK_CACHE_SEC = 5


def _rank_build(mode, rtype):
    if rtype == 'playtime':
        val, where, order = 'play_time', 'play_time IS NOT NULL AND play_time > 0', 'play_time'
    elif rtype == 'coins':
        val, where, order = 'coins', 'coins IS NOT NULL AND coins > 0', 'coins'
    else:
        val = f"(best_scores->>'{mode}')::numeric"
        where = f"best_scores->>'{mode}' IS NOT NULL AND best_scores->>'{mode}' != '0'"
        order = val
    rows = db_query(f"SELECT id, display_name, icon, battlepass_xp, {val} AS value, equipped_title, COUNT(*) OVER() AS total FROM users "
                    f"WHERE {where} ORDER BY {order} DESC LIMIT 50")
    total = int(rows[0]['total']) if rows else 0
    top = [{'id': r['id'], 'name': r.get('display_name') or r['id'], 'icon': r.get('icon') or '', 'lv': bp_level_of(r.get('battlepass_xp')), 'value': int(r['value']), 'title': titles.view_of(r.get('equipped_title'), r['id'], ADMIN_USER_ID)}
           for r in rows]
    return {'top': top, 'totalUsers': total}


@app.get('/api/ranking')
def ranking():
    mode = request.args.get('mode', 'soft')
    rtype = request.args.get('type', 'score')
    try:
        if rtype not in ('playtime', 'coins'):
            rtype = 'score'
            if mode not in ['soft', 'baked', 'hard', 'extreme', 'items', 'tetris', 'timeattack']:
                mode = 'soft'
        data = ttl_cache(f'rank:{rtype}:{mode}', RANK_CACHE_SEC, lambda: _rank_build(mode, rtype))
        out = dict(data)
        # 自分の値も一緒に返す(以前はアプリが /api/sync をもう1回呼んでいて、表示が遅かった)
        me = get_user_id_optional()
        if me != 'ゲスト':
            col = {'playtime': 'play_time', 'coins': 'coins'}.get(rtype)
            if col:
                r = db_query(f'SELECT {col} AS v FROM users WHERE id = %s', [me])
                out['me'] = int((r[0]['v'] if r else 0) or 0)
            else:
                r = db_query("SELECT best_scores->>%s AS v FROM users WHERE id = %s", [mode, me])
                out['me'] = int((r[0]['v'] if r else 0) or 0)
        return jsonify(out)
    except Exception as err:
        print(err)
        return jsonify({'error': 'ランキング取得エラー'}), 500


# ===================== 🆕 ガチャ(限定スキン、低確率、天井あり) =====================
@app.get('/api/gacha/state')
def gacha_state():
    try:
        user_id = require_auth()
        rows = db_query('SELECT coins, gacha_state, skins FROM users WHERE id = %s', [user_id])
        if not rows:
            raise ApiError('ユーザーが見つかりません', 404)
        u = rows[0]
        gs = u.get('gacha_state') or {'totalPulls': 0, 'pityCounter': 0}
        return jsonify({
            'coins': int(u.get('coins') or 0), 'totalPulls': gs.get('totalPulls', 0),
            'pityCounter': gs.get('pityCounter', 0), 'pityThreshold': GACHA_PITY_THRESHOLD,
            'cost': GACHA_COST, 'freeTickets': gs.get('freeTickets', 0),
            'ratePerSkin': GACHA_RATE_PER_SKIN, 'rateTotal': round(GACHA_RATE_PER_SKIN * len(GACHA_SKIN_IDS), 4),
            'ownedSkins': json.loads(u.get('skins') or '["default"]')
        })
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        return jsonify({'error': str(err) or 'サーバーエラー'}), 500


def _gacha_roll_once(gs, owned_skins):
    """1回分の抽選。gs と owned_skins をその場で更新し、結果dictを返す(コインの増減は呼び出し側)。"""
    gs['totalPulls'] = (gs.get('totalPulls') or 0) + 1
    gs['pityCounter'] = (gs.get('pityCounter') or 0) + 1

    roll = random.random()
    natural_win = roll < GACHA_RATE_PER_SKIN * len(GACHA_SKIN_IDS)
    pity_win = (not natural_win) and gs['pityCounter'] >= GACHA_PITY_THRESHOLD
    won_skin_id = random.choice(GACHA_SKIN_IDS) if (natural_win or pity_win) else None

    if not won_skin_id:
        return {'resultType': 'miss', 'skinId': None, 'coinsGained': GACHA_MISS_COINS, 'pityTriggered': False}

    gs['pityCounter'] = 0
    if won_skin_id in owned_skins:
        return {'resultType': 'duplicate', 'skinId': won_skin_id,
                'coinsGained': GACHA_DUPLICATE_COINS, 'pityTriggered': pity_win}
    owned_skins.append(won_skin_id)
    return {'resultType': 'win', 'skinId': won_skin_id, 'coinsGained': 0, 'pityTriggered': pity_win}


@app.post('/api/gacha/pull')
def gacha_pull():
    """body: {"count": 1 | 10}(省略時は1)。無料チケットを先に使い、足りない分をコインで支払う。
    10連は10回ぶん全額を払えるときだけ実行(途中で足りなくなることはない)。"""
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        try:
            count = int(body.get('count') or 1)
        except (TypeError, ValueError):
            count = 0
        if count not in (1, 10):
            raise ApiError('回数が不正です', 400)

        with db_transaction() as cur:
            cur.execute('SELECT coins, gacha_state, skins FROM users WHERE id = %s FOR UPDATE', [user_id])
            u = cur.fetchone()
            if not u:
                raise ApiError('ユーザーが見つかりません', 404)
            coins = int(u.get('coins') or 0)
            gs = u.get('gacha_state') or {'totalPulls': 0, 'pityCounter': 0}
            owned_skins = json.loads(u.get('skins') or '[\"default\"]')

            tickets = gs.get('freeTickets') or 0
            tickets_used = min(tickets, count)
            coins_needed = (count - tickets_used) * GACHA_COST
            if coins < coins_needed:
                raise ApiError('コインが足りません', 400)
            coins -= coins_needed
            gs['freeTickets'] = tickets - tickets_used

            results = []
            for i in range(count):
                r = _gacha_roll_once(gs, owned_skins)
                r['usedFreeTicket'] = i < tickets_used
                coins += r['coinsGained']
                results.append(r)

            cur.execute('UPDATE users SET coins=%s, gacha_state=%s, skins=%s WHERE id=%s',
                        [coins, json.dumps(gs), json.dumps(owned_skins), user_id])

        resp = {
            'count': count, 'results': results, 'spentCoins': coins_needed, 'ticketsUsed': tickets_used,
            'coins': coins, 'totalPulls': gs['totalPulls'], 'pityCounter': gs['pityCounter'],
            'pityThreshold': GACHA_PITY_THRESHOLD, 'freeTickets': gs.get('freeTickets', 0),
            'ownedSkins': owned_skins
        }
        if count == 1:
            resp.update(results[0])  # 旧フロントとの互換(resultType, skinId, ... を直下にも置く)
        return jsonify(resp)
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        return jsonify({'error': str(err) or 'サーバーエラー'}), 500


# ===================== ❄ ウィンターパス(経験値でレベルアップ。必要XPはレベルごとに増える。レベル上限なし) =====================
# ★ レベルがどれだけ大きくなっても(ギフトで何桁ものXPをもらっても)重くならないようにしてある:
#    ・レベル/XPの変換は、ループなしの式(整数の平方根) …… season.level_of
#    ・受取済みは「1〜upto まで全部受取済み」+「それ以外に個別に受け取ったレベル(extra)」で保存する
#    ・未受取の件数・合計は、式で一瞬に計算する(1レベルずつ数えない)
#    ・画面に返す報酬一覧は、「受け取れるもの(新しい順に最大30)」+「これから(12レベル)」+「特別報酬の一覧(1000レベルまで)」だけ
# 「1000レベル限定」の報酬は、1000レベルまでしか手に入らない(1001以降は基本報酬だけが続く)
BATTLEPASS_VIEW_LIMIT = season.VIEW_PENDING_MAX


def bp_level_of(xp):
    return season.level_of(xp)


bp_load_claimed = season.load_claimed
bp_normalize = season.normalize
bp_dump_claimed = season.dump_claimed
bp_is_claimed = season.is_claimed


def _bp_grant(cur, user_id, items, u):
    """報酬(基本 + 特別)をユーザーに付与する。u = SELECT した行(coins / gacha_state / skins / unlocks / titles)。
    coins と gacha_state は呼び出し側が最後に書く。戻り値: (コイン合計, チケット合計, 付与したスキン, 付与した演出・テーマ)"""
    coins = tickets = 0
    skins_new, cos_new = [], []
    try:
        skins = json.loads(u.get('skins') or '["default"]') if isinstance(u.get('skins'), str) else (u.get('skins') or ['default'])
    except Exception:
        skins = ['default']
    unlocks = list(u.get('unlocks') or [])
    eco_items = [it for it in items if it['type'] in ('boost', 'premium')]
    if eco_items:                                  # ⏱ブースト券・💎プレミアムコインは users.v43 に入る(v43.py)
        v = v43._as_json(u.get('v43'), {})
        v43.grant_items(v, eco_items)
        cur.execute('UPDATE users SET v43 = %s WHERE id = %s', [json.dumps(v), user_id])
    for it in items:
        t = it['type']
        if t == 'coins':
            coins += it['amount']
        elif t == 'ticket':
            tickets += it['amount']
        elif t == 'skin' and it['id'] not in skins:
            skins.append(it['id'])
            skins_new.append(it['id'])
        elif t == 'cosmetic' and it['id'] not in unlocks:
            unlocks.append(it['id'])
            cos_new.append(it['id'])
        # 称号('title')は、レベルに到達した時点で称号システムが自動で渡す(ここでは何もしない)
    if skins_new:
        cur.execute('UPDATE users SET skins = %s WHERE id = %s', [json.dumps(skins), user_id])
    if cos_new:
        cur.execute('UPDATE users SET unlocks = %s WHERE id = %s', [json.dumps(unlocks), user_id])
    return coins, tickets, skins_new, cos_new


@app.get('/api/battlepass/state')
def battlepass_state():
    try:
        user_id = require_auth()
        rows = db_query('SELECT battlepass_xp, battlepass_claimed FROM users WHERE id = %s', [user_id])
        if not rows:
            raise ApiError('ユーザーが見つかりません', 404)
        xp = int(rows[0].get('battlepass_xp') or 0)
        upto, extra = season.load_claimed(rows[0].get('battlepass_claimed'))
        level, into, need = season.progress_of(xp)
        window = sorted(season.view_window(level, upto, extra), key=lambda r: r['level'])
        # 古い画面(旧クライアント)でも読めるよう、基本報酬を type / amount でも付ける
        for r in window:
            p = r['items'][0]
            r['type'], r['amount'] = p['type'], p['amount']
        p_count, p_coins, p_tickets, p_specials = season.pending(level, upto, extra)
        nxt = next((x for x in season.specials_view(level, upto, extra) if not x['reached']), None)
        return jsonify({'season': {'id': season.SEASON_ID, 'name': season.SEASON_NAME, 'limitedMax': season.LIMITED_MAX},
                        'xp': xp, 'level': level, 'xpIntoLevel': into, 'xpPerLevel': need,
                        'rewards': window, 'specials': season.specials_view(level, upto, extra), 'nextSpecial': nxt,
                        'pendingCount': p_count, 'pendingCoins': p_coins, 'pendingTickets': p_tickets,
                        'pendingItems': [{'level': x['level'], 'labels': [i['label'] for i in x['items'] if i['type'] in ('skin', 'cosmetic', 'title', 'premium', 'boost')]} for x in p_specials
                                         if any(i['type'] in ('skin', 'cosmetic', 'title', 'premium', 'boost') for i in x['items'])]})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        print(f'battlepass state error: {err}')
        return jsonify({'error': str(err) or 'サーバーエラー'}), 500


@app.post('/api/battlepass/addxp')
def battlepass_addxp():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        try:
            add_amount = season.parse_big(body.get('amount'), 'XP')
        except ValueError:
            add_amount = 0
        add_amount = max(0, min(5000, add_amount))          # ゲームの結果から増える分は、1回5000まで(ギフトや報酬は別の経路)
        if add_amount:
            vrows = db_query('SELECT v43 FROM users WHERE id = %s', [user_id])
            add_amount *= v43.mult_of(v43._as_json(vrows[0].get('v43'), {}) if vrows else {}, 'xp')       # ⏱ 経験値ブースト(v4.3)
            db_execute('UPDATE users SET battlepass_xp = COALESCE(battlepass_xp, 0) + %s WHERE id = %s', [add_amount, user_id])
        return jsonify({'ok': True})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        return jsonify({'error': str(err) or 'サーバーエラー'}), 500


@app.post('/api/battlepass/claim')
def battlepass_claim():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        try:
            lv = season.parse_big(body.get('level'), 'レベル')
        except ValueError:
            lv = 0
        if lv < 1:
            raise ApiError('レベルを指定してください', 400)
        with db_transaction() as cur:
            cur.execute('SELECT coins, battlepass_xp, battlepass_claimed, gacha_state, skins, unlocks, v43 '
                        'FROM users WHERE id = %s FOR UPDATE', [user_id])
            u = cur.fetchone()
            if not u:
                raise ApiError('ユーザーが見つかりません', 404)
            if lv > bp_level_of(u.get('battlepass_xp')):
                raise ApiError('まだそのレベルに到達していません', 400)
            upto, extra = season.load_claimed(u.get('battlepass_claimed'))
            if season.is_claimed(lv, upto, extra):
                raise ApiError('すでに受け取り済みです', 400)
            items = season.reward_items(lv)
            g_coins, g_tickets, skins_new, cos_new = _bp_grant(cur, user_id, items, u)
            coins = int(u.get('coins') or 0) + g_coins
            gs = u.get('gacha_state') or {'totalPulls': 0, 'pityCounter': 0}
            gs['freeTickets'] = (gs.get('freeTickets') or 0) + g_tickets
            extra.add(lv)
            upto, extra = season.normalize(upto, extra)
            cur.execute('UPDATE users SET coins=%s, battlepass_claimed=%s, gacha_state=%s WHERE id=%s',
                        [coins, season.dump_claimed(upto, extra), json.dumps(gs), user_id])
        return jsonify({'ok': True, 'reward': items[0], 'items': items, 'coins': coins, 'freeTickets': gs['freeTickets'],
                        'newSkins': skins_new, 'newCosmetics': cos_new, 'newEco': [i['label'] for i in items if i['type'] in ('boost', 'premium')]})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        print(f'battlepass claim error: {err}')
        return jsonify({'error': str(err) or 'サーバーエラー'}), 500


@app.post('/api/battlepass/claim-all')
def battlepass_claim_all():
    """到達済みで未受け取りの報酬を全部まとめて受け取る(何桁ものレベルぶんでも一瞬)。"""
    try:
        user_id = require_auth()
        with db_transaction() as cur:
            cur.execute('SELECT coins, battlepass_xp, battlepass_claimed, gacha_state, skins, unlocks, v43 '
                        'FROM users WHERE id = %s FOR UPDATE', [user_id])
            u = cur.fetchone()
            if not u:
                raise ApiError('ユーザーが見つかりません', 404)
            level = bp_level_of(u.get('battlepass_xp'))
            upto, extra = season.load_claimed(u.get('battlepass_claimed'))
            count, total_coins, total_tickets, specials = season.pending(level, upto, extra)
            if count <= 0:
                raise ApiError('受け取れる報酬がありません', 400)
            special_items = [i for x in specials for i in x['items'] if i['type'] in ('skin', 'cosmetic', 'boost', 'premium')]
            _c, _t, skins_new, cos_new = _bp_grant(cur, user_id, special_items, u)
            coins = int(u.get('coins') or 0) + total_coins
            gs = u.get('gacha_state') or {'totalPulls': 0, 'pityCounter': 0}
            gs['freeTickets'] = (gs.get('freeTickets') or 0) + total_tickets
            cur.execute('UPDATE users SET coins=%s, battlepass_claimed=%s, gacha_state=%s WHERE id=%s',
                        [coins, season.dump_claimed(level, set()), json.dumps(gs), user_id])
        return jsonify({'ok': True, 'claimedCount': count, 'totalCoins': total_coins,
                        'totalTickets': total_tickets, 'coins': coins, 'freeTickets': gs['freeTickets'],
                        'newSkins': skins_new, 'newCosmetics': cos_new, 'newEco': [i['label'] for i in special_items if i['type'] in ('boost', 'premium')]})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        print(f'battlepass claim-all error: {err}')
        return jsonify({'error': str(err) or 'サーバーエラー'}), 500


# ===================== 🆕 スケジュールイベント(自動報酬) =====================
def compute_next_trigger(e, now):
    next_dt = now.replace(second=0, microsecond=0)
    recurrence = e['recurrence']
    if recurrence == 'once':
        try:
            next_dt = next_dt.replace(year=e['event_year'], month=e['event_month'], day=e['event_day'],
                                       hour=e['hour_jst'], minute=e['minute_jst'] or 0)
        except Exception:
            return None
        return next_dt if next_dt > now else None
    if recurrence == 'daily':
        next_dt = next_dt.replace(hour=e['hour_jst'], minute=e['minute_jst'] or 0)
        if next_dt <= now:
            next_dt += timedelta(days=1)
        return next_dt
    if recurrence == 'weekly':
        next_dt = next_dt.replace(hour=e['hour_jst'], minute=e['minute_jst'] or 0)
        target_dow_js = e['event_day']
        current_dow_js = (now.weekday() + 1) % 7
        diff = (target_dow_js - current_dow_js + 7) % 7
        if diff == 0 and next_dt <= now:
            diff = 7
        next_dt += timedelta(days=diff)
        return next_dt
    if recurrence == 'monthly':
        try:
            next_dt = next_dt.replace(day=e['event_day'], hour=e['hour_jst'], minute=e['minute_jst'] or 0)
        except Exception:
            return None
        if next_dt <= now:
            if next_dt.month == 12:
                next_dt = next_dt.replace(year=next_dt.year + 1, month=1)
            else:
                next_dt = next_dt.replace(month=next_dt.month + 1)
        return next_dt
    return None


@app.get('/api/events/list')
def events_list():
    try:
        rows = ttl_cache('events:rows', 5, lambda: db_query('SELECT * FROM scheduled_events ORDER BY id'))
        now = jst_now()
        events = []
        for e in rows:
            next_dt = compute_next_trigger(e, now)
            if next_dt is None:
                continue
            events.append({
                'id': e['id'], 'recurrence': e['recurrence'], 'hourJst': e['hour_jst'],
                'minuteJst': e.get('minute_jst') or 0, 'eventYear': e.get('event_year'),
                'eventMonth': e.get('event_month'), 'eventDay': e.get('event_day'),
                'rankingMode': e['ranking_mode'], 'rankPosition': e['rank_position'],
                'rewardCoins': e['reward_coins'],
                'secondsUntilNext': round((next_dt - now).total_seconds())
            })
        return jsonify({'events': events})
    except Exception:
        return jsonify({'events': []})


def run_event_scheduler():
    try:
        now = jst_now()
        hour, minute = now.hour, now.minute
        date_key = jst_date_key(now)
        rows = db_query('SELECT * FROM scheduled_events WHERE hour_jst = %s AND minute_jst = %s', [hour, minute])
        for ev in rows:
            recurrence = ev['recurrence']
            should_fire = False
            if recurrence == 'once':
                should_fire = (not ev['last_triggered_date'] and ev.get('event_year') == now.year and
                               ev.get('event_month') == now.month and ev.get('event_day') == now.day)
            elif recurrence == 'daily':
                should_fire = ev['last_triggered_date'] != date_key
            elif recurrence == 'weekly':
                current_dow_js = (now.weekday() + 1) % 7
                should_fire = current_dow_js == ev.get('event_day') and ev['last_triggered_date'] != date_key
            elif recurrence == 'monthly':
                should_fire = now.day == ev.get('event_day') and ev['last_triggered_date'] != date_key
            if not should_fire:
                continue
            mode = ev['ranking_mode']
            rank_rows = db_query(f"""
                SELECT id FROM users
                WHERE best_scores->>'{mode}' IS NOT NULL AND best_scores->>'{mode}' != '0'
                ORDER BY (best_scores->>'{mode}')::numeric DESC LIMIT 1 OFFSET %s
            """, [ev['rank_position'] - 1])
            if rank_rows:
                target_id = rank_rows[0]['id']
                db_execute('UPDATE users SET coins = coins + %s WHERE id = %s', [ev['reward_coins'], target_id])
                print(f"🎁 イベント報酬配布: {target_id} に {ev['reward_coins']}コイン（{mode}ランキング{ev['rank_position']}位）")
            if recurrence == 'once':
                db_execute('DELETE FROM scheduled_events WHERE id = %s', [ev['id']])
                cache_drop('events:')
            else:
                db_execute('UPDATE scheduled_events SET last_triggered_date = %s WHERE id = %s', [date_key, ev['id']])
    except Exception as err:
        print(f'イベントスケジューラーエラー: {err}')


# ===================== 🆕 週替わりチャレンジ =====================
def get_weekly_challenge_week_key(now):
    d = now.replace(hour=0, minute=0, second=0, microsecond=0)
    d -= timedelta(days=(d.weekday() + 1) % 7)
    sunday_9am = d.replace(hour=9, minute=0)
    if now < sunday_9am:
        d -= timedelta(days=7)
    return jst_date_key(d)


def run_weekly_challenge_scheduler():
    try:
        now = jst_now()
        week_key = get_weekly_challenge_week_key(now)
        if db_query('SELECT * FROM weekly_challenge WHERE week_key = %s', [week_key]):
            return
        prev = db_query('SELECT * FROM weekly_challenge ORDER BY id DESC LIMIT 1')
        if prev:
            prev_week_key = prev[0]['week_key']
            top = db_query('SELECT user_id FROM weekly_challenge_scores WHERE week_key=%s ORDER BY score DESC LIMIT 1',
                           [prev_week_key])
            if top:
                db_execute('UPDATE users SET coins = coins + %s WHERE id = %s',
                           [WEEKLY_CHALLENGE_REWARD, top[0]['user_id']])
                print(f"🎁 週替わりチャレンジ報酬: {top[0]['user_id']} に{WEEKLY_CHALLENGE_REWARD}コイン")
        modes = ['soft', 'baked', 'hard', 'extreme', 'items']
        db_execute(
            'INSERT INTO weekly_challenge (week_key, mode, size) VALUES (%s, %s, %s) ON CONFLICT (week_key) DO NOTHING',
            [week_key, random.choice(modes), random.randint(5, 18)]
        )
        print(f'🎲 新しい週替わりチャレンジを生成しました ({week_key})')
    except Exception as err:
        print(f'週替わりチャレンジスケジューラーエラー: {err}')


@app.get('/api/weekly-challenge')
def weekly_challenge_get():
    try:
        now = jst_now()
        week_key = get_weekly_challenge_week_key(now)
        challenge_rows = db_query('SELECT * FROM weekly_challenge WHERE week_key = %s', [week_key])
        if not challenge_rows:
            return jsonify({'challenge': None})
        challenge = challenge_rows[0]
        ranking_rows = db_query(
            'SELECT user_id, score FROM weekly_challenge_scores WHERE week_key=%s ORDER BY score DESC LIMIT 10',
            [week_key]
        )
        _cards = card_map([r['user_id'] for r in ranking_rows])
        my_score = None
        token = get_token_from_request()
        if token:
            try:
                my_id = jwt.decode(token, JWT_SECRET, algorithms=['HS256'])['id']
                mine = db_query('SELECT score FROM weekly_challenge_scores WHERE week_key=%s AND user_id=%s',
                               [week_key, my_id])
                if mine:
                    my_score = mine[0]['score']
            except Exception:
                pass
        y, m, d = [int(p) for p in week_key.split('-')]
        next_reset = now.replace(year=y, month=m, day=d, hour=9, minute=0, second=0, microsecond=0) + timedelta(days=7)
        return jsonify({
            'challenge': {'weekKey': week_key, 'mode': challenge['mode'], 'size': challenge['size'],
                         'reward': WEEKLY_CHALLENGE_REWARD,
                         'secondsUntilReset': round((next_reset - now).total_seconds())},
            'ranking': [{'id': r['user_id'], **_cards.get(r['user_id'], {}), 'score': r['score']} for r in ranking_rows],
            'myScore': my_score, 'hasPlayed': my_score is not None
        })
    except Exception as err:
        print(err)
        return jsonify({'error': '取得に失敗しました'}), 500


@app.post('/api/weekly-challenge/submit')
def weekly_challenge_submit():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        score = body.get('score')
        if not isinstance(score, (int, float)) or score < 0:
            raise ApiError('正しいスコアを送信してください', 400)
        now = jst_now()
        week_key = get_weekly_challenge_week_key(now)
        if not db_query('SELECT * FROM weekly_challenge WHERE week_key = %s', [week_key]):
            raise ApiError('現在挑戦できるチャレンジがありません', 400)
        if db_query('SELECT * FROM weekly_challenge_scores WHERE week_key=%s AND user_id=%s', [week_key, user_id]):
            raise ApiError('今週はすでに挑戦済みです（1人1回まで）', 400)
        db_execute('INSERT INTO weekly_challenge_scores (week_key, user_id, score) VALUES (%s, %s, %s)',
                   [week_key, user_id, score])
        return jsonify({'ok': True})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        if 'unique' in str(err).lower() or 'duplicate' in str(err).lower():
            return jsonify({'error': '今週はすでに挑戦済みです（1人1回まで）'}), 400
        return jsonify({'error': '送信に失敗しました'}), 500


# ===================== お知らせ(管理者コマンド /announce の配信を表示) =====================
@app.get('/api/announcements/latest')
def announcements_latest():
    try:
        rows = ttl_cache('ann:latest', 10, lambda: db_query('SELECT id, message, created_at FROM announcements ORDER BY id DESC LIMIT 1'))
        if not rows:
            return jsonify({'announcement': None})
        return jsonify({'announcement': rows[0]})
    except Exception:
        return jsonify({'announcement': None})


# ===================== 🆕 ご要望・不具合報告(Discordへ転送) =====================
def _open_support_for(user_id, kind, message):
    """ログイン中なら、運営との専用チャットを開く(ゲストは Discord への送信だけ)。失敗しても報告そのものは成功扱い"""
    if not user_id or user_id == 'ゲスト':
        return None
    try:
        return support_create_thread(user_id, kind, message)
    except Exception as err:
        print(f'support thread error: {err}')
        return None


@app.post('/api/feedback/request')
def feedback_request():
    body = request.get_json(silent=True) or {}
    message = (body.get('message') or '').strip()
    if not message:
        return jsonify({'error': 'メッセージを入力してください'}), 400
    user_id = get_user_id_optional()
    try:
        sent = send_discord_notification(
            DISCORD_WEBHOOK_FEATURE_REQUEST, '💡 新しいご要望', to_copy_block(message), 0xFFD93D,
            [{'name': '送信者', 'value': user_id, 'inline': True}], wait=True
        )
        if not sent:
            return jsonify({'error': 'Discordへの送信に失敗しました。時間をおいて再度お試しください。'}), 502
        return jsonify({'ok': True, 'threadId': _open_support_for(user_id, 'feature', message)})
    except Exception as err:
        print('要望送信エラー:', err)
        return jsonify({'error': '送信に失敗しました'}), 500


@app.post('/api/feedback/report')
def feedback_report():
    body = request.get_json(silent=True) or {}
    message = (body.get('message') or '').strip()
    image_base64 = body.get('imageBase64')
    if not message:
        return jsonify({'error': 'メッセージを入力してください'}), 400
    user_id = get_user_id_optional()
    try:
        image_bytes = None
        image_mime_type = 'image/png'
        image_ext = 'png'
        if image_base64:
            match = re.match(r'^data:(image/(\w+));base64,(.+)$', image_base64)
            if match:
                image_mime_type = match.group(1)
                image_ext = 'jpg' if match.group(2) == 'jpeg' else match.group(2)
                base64_data = match.group(3)
            else:
                base64_data = re.sub(r'^data:image/\w+;base64,', '', image_base64)
            image_bytes = base64.b64decode(base64_data)
            if len(image_bytes) > 8 * 1024 * 1024:
                return jsonify({'error': '画像サイズが大きすぎます（8MBまで）'}), 400
        sent = send_discord_notification(
            DISCORD_WEBHOOK_BUG_REPORT, '🐞 不具合の報告', to_copy_block(message), 0xFF5555,
            [{'name': '報告者', 'value': user_id, 'inline': True}],
            image_bytes, f'report.{image_ext}', image_mime_type, wait=True
        )
        if not sent:
            return jsonify({'error': 'Discordへの送信に失敗しました。時間をおいて再度お試しください。'}), 502
        return jsonify({'ok': True, 'threadId': _open_support_for(user_id, 'bug', message + ('\n(画像つき)' if image_bytes else ''))})
    except Exception as err:
        print('報告送信エラー:', err)
        return jsonify({'error': '送信に失敗しました'}), 500


# ===================== クエスト管理API =====================
@app.get('/api/quests/progress')
def quests_progress():
    try:
        user_id = require_auth()
        rows = db_query('SELECT quest_progress FROM users WHERE id = %s', [user_id])
        return jsonify({'progress': (rows[0].get('quest_progress') if rows else None) or {}})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.post('/api/quests/update')
def quests_update():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        quest_id = body.get('questId')
        rows = db_query('SELECT quest_progress FROM users WHERE id = %s', [user_id])
        quest_progress = (rows[0].get('quest_progress') if rows else None) or {}
        quest_progress[quest_id] = {'progress': body.get('progress'), 'claimed': body.get('claimed') or False}
        db_execute('UPDATE users SET quest_progress = %s WHERE id = %s', [json.dumps(quest_progress), user_id])
        return jsonify({'success': True, 'questProgress': quest_progress})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.post('/api/quests/claim')
def quests_claim():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        quest_id = body.get('questId')
        reward = body.get('reward') or 0
        rows = db_query('SELECT quest_progress, coins FROM users WHERE id = %s', [user_id])
        quest_progress = (rows[0].get('quest_progress') if rows else None) or {}
        current_coins = int((rows[0].get('coins') if rows else 0) or 0)
        if (quest_progress.get(quest_id) or {}).get('claimed'):
            return jsonify({'error': 'このクエストは既に受け取り済みです'}), 400
        new_coins = current_coins + reward
        quest_progress[quest_id] = {'progress': (quest_progress.get(quest_id) or {}).get('progress', 0), 'claimed': True}
        db_execute('UPDATE users SET quest_progress = %s, coins = %s WHERE id = %s',
                   [json.dumps(quest_progress), new_coins, user_id])
        return jsonify({'success': True, 'coins': new_coins, 'questProgress': quest_progress})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


# ===================== アカウント削除 =====================
@app.delete('/api/account/delete')
def account_delete():
    try:
        user_id = require_auth()
        if user_id == ADMIN_USER_ID:
            # 管理者のIDは「予約ID」で、普通の新規登録では作れない。消すと作り直せなくなるので、アプリからは消せないようにしている
            # (消してしまったときの復旧は、README の「管理者アカウントを消してしまったとき」)
            return jsonify({'error': '管理者アカウントは、アプリからは削除できません(消すと作り直せなくなるため)'}), 403
        db_execute('DELETE FROM devices WHERE user_id = %s', [user_id])
        db_execute('DELETE FROM users WHERE id = %s', [user_id])
        try:                                                    # 画像・サポートチャットも一緒に消す
            db_execute('DELETE FROM images WHERE owner = %s', [user_id])
            db_execute('DELETE FROM hub_posts WHERE user_id = %s', [user_id])      # 🔗 投稿(レビューも一緒に消える)
            db_execute('DELETE FROM hub_reviews WHERE user_id = %s', [user_id])
            db_execute('DELETE FROM hub_official WHERE user_id = %s', [user_id])
            db_execute('DELETE FROM support_messages WHERE thread_id IN (SELECT id FROM support_threads WHERE user_id = %s)', [user_id])
            db_execute('DELETE FROM support_threads WHERE user_id = %s', [user_id])
        except Exception as err:
            print(f'account cleanup error: {err}')
        return jsonify({'success': True})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


# ===================== 🆕 フレンドAPI =====================
@app.get('/api/users/search')
def users_search():
    """フレンド申請用のユーザー一覧/検索(v3.9)。IDにも表示名にも当てはまる。表示名が同じ人は全員出す。
    並び: ①IDが完全一致 → ②表示名が完全一致 → ③IDの前方一致 → ④表示名の前方一致 → ⑤IDの部分一致 → ⑥表示名の部分一致"""
    try:
        user_id = require_auth()
        q = (request.args.get('q') or '').strip()[:30]
        try:
            offset = max(0, min(int(request.args.get('offset') or 0), 2000))
        except ValueError:
            offset = 0
        if q:
            esc = re.sub(r'([%_\\])', r'\\\1', q)
            pre, con = esc + '%', '%' + esc + '%'
            rows = db_query("""
                SELECT id, display_name, icon, battlepass_xp,
                  CASE WHEN LOWER(id) = LOWER(%s) THEN 0
                       WHEN LOWER(COALESCE(display_name, '')) = LOWER(%s) THEN 1
                       WHEN id ILIKE %s THEN 2
                       WHEN COALESCE(display_name, '') ILIKE %s THEN 3
                       WHEN id ILIKE %s THEN 4 ELSE 5 END AS rk
                FROM users
                WHERE COALESCE(banned, FALSE) = FALSE AND id <> %s AND (id ILIKE %s OR COALESCE(display_name, '') ILIKE %s)
                ORDER BY rk, last_login DESC NULLS LAST, id ASC LIMIT 31 OFFSET %s""",
                [q, q, pre, pre, con, user_id, con, con, offset])
        else:
            rows = db_query("""
                SELECT id, display_name, icon, battlepass_xp FROM users
                WHERE COALESCE(banned, FALSE) = FALSE AND id <> %s
                ORDER BY last_login DESC NULLS LAST, id ASC LIMIT 31 OFFSET %s""", [user_id, offset])
        more = len(rows) > 30
        rows = rows[:30]
        ids = [r['id'] for r in rows]
        friends, sent, incoming = set(), set(), set()
        if ids:
            friends = {r['friend_id'] for r in db_query('SELECT friend_id FROM friends WHERE user_id = %s AND friend_id = ANY(%s)', [user_id, ids])}
            for r in db_query("SELECT from_id, to_id FROM friend_requests WHERE status = 'pending' AND ((from_id = %s AND to_id = ANY(%s)) OR (to_id = %s AND from_id = ANY(%s)))",
                              [user_id, ids, user_id, ids]):
                (sent if r['from_id'] == user_id else incoming).add(r['to_id'] if r['from_id'] == user_id else r['from_id'])
        return jsonify({'users': [{'id': r['id'], 'name': r.get('display_name') or '', 'icon': r.get('icon') or '',
                                   'lv': bp_level_of(r.get('battlepass_xp')), 'friend': r['id'] in friends,
                                   'requested': r['id'] in sent, 'incoming': r['id'] in incoming} for r in rows],
                        'more': more, 'offset': offset})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        print(f'users search error: {err}')
        return jsonify({'error': 'サーバーエラー'}), 500


@app.post('/api/friends/request')
def friends_request():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        to_id = body.get('toId')
        if not to_id or to_id == user_id:
            return jsonify({'error': '有効なユーザーIDを指定してください'}), 400
        if not db_query('SELECT id FROM users WHERE id = %s', [to_id]):
            return jsonify({'error': 'ユーザーが見つかりません'}), 404
        if are_friends(user_id, to_id):
            return jsonify({'error': '既にフレンドです'}), 400
        existing = db_query(
            'SELECT * FROM friend_requests WHERE (from_id=%s AND to_id=%s) OR (from_id=%s AND to_id=%s)',
            [user_id, to_id, to_id, user_id]
        )
        pending_opposite = next((r for r in existing if r['status'] == 'pending' and r['from_id'] == to_id and r['to_id'] == user_id), None)
        if pending_opposite:
            db_execute('DELETE FROM friend_requests WHERE id = %s', [pending_opposite['id']])
            db_execute('INSERT INTO friends (user_id, friend_id) VALUES (%s,%s),(%s,%s) ON CONFLICT DO NOTHING',
                       [user_id, to_id, to_id, user_id])
            return jsonify({'success': True, 'autoAccepted': True})
        pending_same = next((r for r in existing if r['status'] == 'pending' and r['from_id'] == user_id and r['to_id'] == to_id), None)
        if pending_same:
            return jsonify({'error': '既に申請済みです'}), 400
        db_execute("""
            INSERT INTO friend_requests (from_id, to_id, status) VALUES (%s,%s,'pending')
            ON CONFLICT (from_id, to_id) DO UPDATE SET status='pending', created_at=NOW()
        """, [user_id, to_id])
        return jsonify({'success': True})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        return jsonify({'error': str(err) or 'サーバーエラー'}), 500


@app.post('/api/friends/respond')
def friends_respond():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        from_id = body.get('fromId')
        action = body.get('action')
        if not from_id or action not in ('accept', 'decline'):
            return jsonify({'error': '不正なリクエストです'}), 400
        if not db_query("SELECT * FROM friend_requests WHERE from_id=%s AND to_id=%s AND status='pending'", [from_id, user_id]):
            return jsonify({'error': '申請が見つかりません'}), 404
        db_execute('DELETE FROM friend_requests WHERE from_id=%s AND to_id=%s', [from_id, user_id])
        if action == 'accept':
            db_execute('INSERT INTO friends (user_id, friend_id) VALUES (%s,%s),(%s,%s) ON CONFLICT DO NOTHING',
                       [user_id, from_id, from_id, user_id])
        return jsonify({'success': True})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.post('/api/friends/cancel')
def friends_cancel():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        db_execute("DELETE FROM friend_requests WHERE from_id=%s AND to_id=%s AND status='pending'",
                   [user_id, body.get('toId')])
        return jsonify({'success': True})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.delete('/api/friends/remove')
def friends_remove():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        friend_id = body.get('friendId')
        db_execute('DELETE FROM friends WHERE (user_id=%s AND friend_id=%s) OR (user_id=%s AND friend_id=%s)',
                   [user_id, friend_id, friend_id, user_id])
        return jsonify({'success': True})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


FRIENDS_SQL = """
SELECT
 (SELECT COALESCE(json_agg(t ORDER BY t.id), '[]'::json) FROM (
    SELECT u.id, u.display_name AS name, u.icon, nx_bp_level(u.battlepass_xp) AS lv, u.best_score, u.coins, u.equipped_title,
           (u.last_active IS NOT NULL AND u.last_active > NOW() - INTERVAL '20 seconds') AS online
    FROM friends f JOIN users u ON u.id = f.friend_id WHERE f.user_id = %s) t) AS friends,
 (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
    SELECT fr.from_id AS id, u.display_name AS name, u.icon, nx_bp_level(u.battlepass_xp) AS lv, fr.created_at FROM friend_requests fr LEFT JOIN users u ON u.id = fr.from_id WHERE fr.to_id = %s AND fr.status = 'pending' ORDER BY fr.created_at DESC) t) AS incoming,
 (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
    SELECT fr.to_id AS id, u.display_name AS name, u.icon, nx_bp_level(u.battlepass_xp) AS lv, fr.created_at FROM friend_requests fr LEFT JOIN users u ON u.id = fr.to_id WHERE fr.from_id = %s AND fr.status = 'pending' ORDER BY fr.created_at DESC) t) AS outgoing
"""



def _friends_payload(user_id):
    r = db_query(FRIENDS_SQL, [user_id, user_id, user_id])[0]
    friends = r['friends'] or []
    for f in friends:
        f['title'] = titles.view_of(f.pop('equipped_title', None), f['id'], ADMIN_USER_ID)
    return {'friends': friends, 'incoming': r['incoming'] or [], 'outgoing': r['outgoing'] or []}


def _dm_unread_payload(user_id):
    rows = db_query('SELECT from_id, message FROM dm_messages WHERE to_id=%s AND is_read=FALSE '
                    'AND COALESCE(deleted, FALSE)=FALSE LIMIT 500', [user_id])
    mention_re = re.compile(r'@' + re.escape(user_id) + r'\b', re.IGNORECASE)
    per_friend = {}
    for r in rows:
        per_friend[r['from_id']] = per_friend.get(r['from_id'], 0) + 1
    return {'total': len(rows), 'mentions': sum(1 for r in rows if mention_re.search(r['message'] or '')),
            'perFriend': per_friend}


@app.get('/api/friends/list')
def friends_list():
    try:
        user_id = require_auth()
        return jsonify(_friends_payload(user_id))
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.get('/api/social/summary')
def social_summary():
    """フレンド一覧 + リクエスト + DM未読を1回でまとめて返す(裏の定期チェック用。以前は2回に分けていた)"""
    try:
        user_id = require_auth()
        out = _friends_payload(user_id)
        out['dm'] = _dm_unread_payload(user_id)
        return jsonify(out)
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


# ===================== 🆕 フレンド対決(デュエル) =====================
@app.post('/api/duels/challenge')
def duels_challenge():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        opponent_id = body.get('opponentId')
        if not opponent_id:
            raise ApiError('対戦相手を指定してください', 400)
        if not are_friends(user_id, opponent_id):
            raise ApiError('フレンドのみ対決できます', 403)
        game = body.get('game') if body.get('game') in ('candy', 'tetris') else 'candy'
        rows = db_query('INSERT INTO duels (challenger_id, opponent_id, game) VALUES (%s, %s, %s) RETURNING *',
                        [user_id, opponent_id, game])
        return jsonify({'duel': rows[0]})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status
    except Exception as err:
        return jsonify({'error': str(err) or 'サーバーエラー'}), 500


@app.post('/api/duels/<duel_id>/respond')
def duels_respond(duel_id):
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        accept = body.get('accept')
        rows = db_query('SELECT * FROM duels WHERE id=%s', [duel_id])
        if not rows:
            raise ApiError('対決が見つかりません', 404)
        if rows[0]['opponent_id'] != user_id:
            raise ApiError('権限がありません', 403)
        new_status = 'accepted' if accept else 'declined'
        db_execute('UPDATE duels SET status=%s WHERE id=%s', [new_status, duel_id])
        return jsonify({'ok': True, 'status': new_status})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.get('/api/duels/list')
def duels_list():
    try:
        user_id = require_auth()
        rows = db_query('SELECT * FROM duels WHERE challenger_id=%s OR opponent_id=%s ORDER BY created_at DESC LIMIT 30',
                        [user_id, user_id])
        _ids = list({i for r in rows for i in (r['challenger_id'], r['opponent_id'])})
        _cards = card_map(_ids)
        return jsonify({'duels': rows, 'names': {i: c['name'] for i, c in _cards.items()}, 'cards': _cards})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.post('/api/duels/<duel_id>/submit-score')
def duels_submit_score(duel_id):
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        try:
            score = max(0, min(int(body.get('score') or 0), 2_000_000_000))
        except (TypeError, ValueError):
            raise ApiError('スコアが不正です', 400)
        rows = db_query('SELECT * FROM duels WHERE id=%s', [duel_id])
        if not rows:
            raise ApiError('対決が見つかりません', 404)
        duel = rows[0]
        if duel['challenger_id'] != user_id and duel['opponent_id'] != user_id:
            raise ApiError('権限がありません', 403)
        if duel['status'] not in ('accepted', 'completed'):
            raise ApiError('この対決はまだ受諾されていません', 400)
        column = 'challenger_score' if duel['challenger_id'] == user_id else 'opponent_score'
        db_execute(f'UPDATE duels SET {column} = %s WHERE id = %s', [score, duel_id])
        d = db_query('SELECT * FROM duels WHERE id=%s', [duel_id])[0]
        if d['challenger_score'] is not None and d['opponent_score'] is not None and d['status'] != 'completed':
            db_execute("UPDATE duels SET status='completed' WHERE id=%s", [duel_id])
            d['status'] = 'completed'
            WIN_REWARD, DRAW_REWARD = 200, 50
            if d['challenger_score'] > d['opponent_score']:
                db_execute('UPDATE users SET coins = coins + %s WHERE id = %s', [WIN_REWARD, d['challenger_id']])
            elif d['opponent_score'] > d['challenger_score']:
                db_execute('UPDATE users SET coins = coins + %s WHERE id = %s', [WIN_REWARD, d['opponent_id']])
            else:
                db_execute('UPDATE users SET coins = coins + %s WHERE id = %s', [DRAW_REWARD, d['challenger_id']])
                db_execute('UPDATE users SET coins = coins + %s WHERE id = %s', [DRAW_REWARD, d['opponent_id']])
        return jsonify({'duel': d})
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


# ===================== DM API =====================
@app.get('/api/dm/messages/<friend_id>')
def dm_messages(friend_id):
    try:
        user_id = require_auth()
        if not are_friends(user_id, friend_id):
            raise ApiError('フレンドのみDMできます', 403)
        rows = db_query("""
            SELECT id, from_id, to_id, CASE WHEN COALESCE(deleted, FALSE) THEN '' ELSE message END AS message, timestamp,
                   (edited_at IS NOT NULL) AS edited, COALESCE(deleted, FALSE) AS deleted FROM dm_messages
            WHERE (from_id=%s AND to_id=%s) OR (from_id=%s AND to_id=%s)
            ORDER BY timestamp DESC LIMIT 100
        """, [user_id, friend_id, friend_id, user_id])
        db_execute("UPDATE dm_messages SET is_read = TRUE WHERE from_id=%s AND to_id=%s AND is_read=FALSE",
                   [friend_id, user_id])
        return jsonify(list(reversed(rows)))
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.post('/api/dm/send')
def dm_send():
    try:
        user_id = require_auth()
        body = request.get_json(silent=True) or {}
        to_id = body.get('toId')
        message = body.get('message')
        if not message or not message.strip():
            raise ApiError('メッセージを入力してください', 400)
        if len(message) > 300:
            raise ApiError('メッセージは300文字以内にしてください', 400)
        if not are_friends(user_id, to_id):
            raise ApiError('フレンドのみDMできます', 403)
        rows = db_query(
            'INSERT INTO dm_messages (from_id, to_id, message) VALUES (%s,%s,%s) RETURNING id, from_id, to_id, message, timestamp',
            [user_id, to_id, message.strip()]
        )
        return jsonify(rows[0])
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


@app.get('/api/dm/unread-summary')
def dm_unread_summary():
    try:
        user_id = require_auth()
        return jsonify(_dm_unread_payload(user_id))
    except ApiError as e:
        return jsonify({'error': e.message}), e.status


# ===================== 管理者コマンド =====================
@app.post('/api/admin/command')
def admin_command():
    token = get_token_from_request()
    if not token:
        return jsonify({'error': '認証が必要です'}), 401
    try:
        user_id = jwt.decode(token, JWT_SECRET, algorithms=['HS256'])['id']
    except Exception:
        return jsonify({'error': '認証エラー'}), 401
    if user_id != ADMIN_USER_ID:
        return jsonify({'error': '管理者権限がありません'}), 403

    body = request.get_json(silent=True) or {}
    command = body.get('command')
    if not command:
        return jsonify({'error': 'コマンドを入力してください'}), 400

    parts = command.strip().split()
    cmd = parts[0].lower()
    args = parts[1:]
    result = ''

    def to_int(s):
        try:
            n = int(s)
        except (TypeError, ValueError):
            return None
        return n if abs(n) <= season.BIG_MAX else None        # v4.3: 何桁でもOK(DBは桁数の制限なし)。300桁を超える数だけ、受け付けない

    try:
        if cmd == '/setcoins':
            if len(args) < 2:
                raise ValueError('使用法: /setcoins <ユーザーID> <amount>')
            target_id = args[0]
            amount = to_int(args[1])
            if amount is None or amount < 0:
                raise ValueError('正しいコイン数を指定してください')
            if not db_query('SELECT id FROM users WHERE id = %s', [target_id]):
                raise ValueError(f'ユーザー {target_id} は見つかりません')
            db_execute('UPDATE users SET coins = %s WHERE id = %s', [amount, target_id])
            result = f'✅ {target_id} のコインを {amount} に設定しました。'

        elif cmd == '/addcoins':
            if len(args) < 2:
                raise ValueError('使用法: /addcoins <ユーザーID> <amount>')
            target_id = args[0]
            amount = to_int(args[1])
            if amount is None:
                raise ValueError('正しいコイン数を指定してください')
            rows = db_query('SELECT coins FROM users WHERE id = %s', [target_id])
            if not rows:
                raise ValueError(f'ユーザー {target_id} は見つかりません')
            new_total = max(0, int(rows[0].get('coins') or 0) + amount)
            db_execute('UPDATE users SET coins = %s WHERE id = %s', [new_total, target_id])
            result = f'✅ {target_id} のコインに {amount} を加算しました（合計: {new_total}）。'

        elif cmd == '/setscore':
            if len(args) < 3:
                raise ValueError('使用法: /setscore <ユーザーID> <mode> <score>')
            target_id, mode = args[0], args[1]
            score = to_int(args[2])
            valid_modes = ['soft', 'baked', 'hard', 'extreme', 'items', 'tetris', 'timeattack']
            if mode not in valid_modes:
                raise ValueError(f"モードは {', '.join(valid_modes)} のいずれかです")
            if score is None or score < 0:
                raise ValueError('正しいスコアを指定してください')
            rows = db_query('SELECT best_scores, admin_forced_scores FROM users WHERE id = %s', [target_id])
            if not rows:
                raise ValueError(f'ユーザー {target_id} は見つかりません')
            best_scores = rows[0].get('best_scores') or {}
            best_scores[mode] = score
            # 「管理者が入れた仮の値」に印を付ける。
            # 次にそのモードを実際にプレイしたら、この値は消えて本物の結果で上書きされる。
            forced = rows[0].get('admin_forced_scores') or {}
            forced[mode] = True
            regular_modes = ['soft', 'baked', 'hard', 'extreme', 'items']
            regular_scores = [best_scores[m] for m in regular_modes if isinstance(best_scores.get(m), (int, float))]
            max_score = max(regular_scores) if regular_scores else 0
            db_execute('UPDATE users SET best_scores = %s, best_score = %s, admin_forced_scores = %s WHERE id = %s',
                       [json.dumps(best_scores), max_score, json.dumps(forced), target_id])
            result = (f'✅ {target_id} の {mode}モードのベストスコアを {score} に設定しました。\n'
                      f'※ これは「1回だけ有効」な仮の値です。次に {mode} をプレイすると、その結果で上書きされます。')

        elif cmd == '/premium':
            # 使い方: /premium <ユーザーID> <枚数>   💎プレミアムコインを贈る(マイナスで減らす)
            if len(args) < 2:
                raise ValueError('使い方: /premium <ユーザーID> <枚数>')
            n = to_int(args[1])
            if n is None:
                raise ValueError('枚数は整数で指定してください')
            with db_transaction() as cur:
                cur.execute('SELECT v43 FROM users WHERE id = %s FOR UPDATE', [args[0]])
                row = cur.fetchone()
                if not row:
                    raise ValueError('ユーザーが見つかりません')
                vv = v43._as_json(row.get('v43'), {}); ee = v43.eco_of(vv)
                ee['premium'] = max(0, ee['premium'] + n)
                if n > 0:
                    ee['premiumTotal'] += n
                cur.execute('UPDATE users SET v43 = %s WHERE id = %s', [json.dumps(vv), args[0]])
            result = f'✅ {args[0]} の💎プレミアムコインを {n:+d} しました(いま {ee["premium"]} 枚)'

        elif cmd == '/safety':
            if len(args) == 0:
                rows = db_query('SELECT admin_settings FROM users WHERE id = %s', [user_id])
                settings = (rows[0].get('admin_settings') if rows else None) or {'safetyMode': False}
                result = f"現在のセーフティモード: {'ON' if settings.get('safetyMode') else 'OFF'}"
            else:
                mode = args[0].lower()
                if mode not in ('on', 'off'):
                    raise ValueError('on または off を指定してください')
                safety_mode = mode == 'on'
                rows = db_query('SELECT admin_settings FROM users WHERE id = %s', [user_id])
                settings = (rows[0].get('admin_settings') if rows else None) or {'disabledBlocks': [], 'safetyMode': False}
                settings['safetyMode'] = safety_mode
                db_execute('UPDATE users SET admin_settings = %s WHERE id = %s', [json.dumps(settings), user_id])
                result = f'✅ 強制セーフティモードを {mode} に設定しました。'

        elif cmd == '/resetquests':
            db_execute('UPDATE users SET quest_progress = %s', [json.dumps({})])
            result = '✅ 全ユーザーのクエスト進捗をリセットしました。'

        elif cmd == '/setplaytime':
            time_val = to_int(args[0]) if args else None
            if time_val is None or time_val < 0:
                raise ValueError('正しいプレイ時間（秒）を指定してください')
            db_execute('UPDATE users SET play_time = %s WHERE id = %s', [time_val, user_id])
            result = f'✅ プレイ時間を {time_val}秒 に設定しました。'

        elif cmd == '/ban':
            target_id = args[0] if args else None
            if not target_id:
                raise ValueError('使用法: /ban <ユーザーID>')
            db_execute('UPDATE users SET banned = true WHERE id = %s', [target_id])
            result = f'✅ {target_id} をBANしました。'

        elif cmd == '/unban':
            target_id = args[0] if args else None
            if not target_id:
                raise ValueError('使用法: /unban <ユーザーID>')
            db_execute('UPDATE users SET banned = false WHERE id = %s', [target_id])
            result = f'✅ {target_id} のBANを解除しました。'

        elif cmd == '/resetuser':
            target_id = args[0] if args else None
            if not target_id:
                raise ValueError('使用法: /resetuser <ユーザーID>')
            db_execute("""
                UPDATE users SET best_score = 0, best_scores = '{}', coins = 0,
                    skins = '["default"]', quest_progress = '{}', play_time = 0
                WHERE id = %s
            """, [target_id])
            result = f'✅ {target_id} のデータをリセットしました。'

        elif cmd == '/listusers':
            rows = db_query('SELECT id, display_name, best_score, coins, play_time FROM users ORDER BY best_score DESC LIMIT 20')
            result = '📊 ユーザー一覧 (TOP20):\n' + '\n'.join(
                f"{u['id']}({u.get('display_name') or '-'}): {u['best_score']}点, {u['coins']}コイン, {u['play_time']}秒" for u in rows
            )

        elif cmd == '/search':
            target_id = args[0] if args else None
            if not target_id:
                raise ValueError('使用法: /search <ユーザーID>')
            rows = db_query('SELECT * FROM users WHERE id = %s', [target_id])
            if not rows:
                raise ValueError(f'ユーザー {target_id} は見つかりません')
            u = rows[0]
            created_str = u['created_at'].strftime('%Y/%m/%d %H:%M:%S') if u.get('created_at') else '不明'
            last_login_str = u['last_login'].strftime('%Y/%m/%d %H:%M:%S') if u.get('last_login') else 'なし'
            result = (f"🔍 ユーザー情報:\nID: {u['id']}\n🏆 ベストスコア: {u['best_score']}\n"
                     f"🪙 コイン: {u['coins']}\n⏱️ プレイ時間: {u.get('play_time') or 0}秒\n"
                     f"🚫 BAN: {'BAN中' if u.get('banned') else 'なし'}\n📅 作成日: {created_str}\n"
                     f"📅 最終ログイン: {last_login_str}")

        elif cmd == '/imgbbkey':
            # imgBB のAPIキーを、データベースに保存する(Renderの環境変数が使えないとき用。環境変数があれば、そちらが優先)
            #   /imgbbkey <キー> で保存 / /imgbbkey clear で削除
            if not args:
                raise ValueError('使用法: /imgbbkey <imgBBのAPIキー>   (消すとき: /imgbbkey clear)')
            if args[0].lower() == 'clear':
                set_imgbb_key_db('')
                result = '🗑 DBに保存した imgBB のAPIキーを削除しました'
            else:
                set_imgbb_key_db(' '.join(args))
                k, src = get_imgbb_key()
                result = (f'💾 imgBB のAPIキーを保存しました: {_key_hint(k)}(取得元: {src})\n'
                          + ('※ 環境変数のキーがあるので、そちらが使われます\n' if src.startswith('env:') else '')
                          + '続けて「☁️ imgBB 接続テスト」(/imgbb)で確認してください')

        elif cmd == '/imgbb':
            # テスト用に、小さな本物のPNG(48x48のグラデーション)を作って、実際に imgBB へ送る。
            #   ①期限つき(600秒。チャット画像と同じ種類) ②だめなら 期限なし(アイコンと同じ種類)も試して、原因を切り分ける
            key, src = get_imgbb_key()
            png = _test_png()
            u1, m1 = imgbb_upload_ex(png, 'nexus-test', 600)
            u2, m2 = (None, '(①が成功したので省略)') if u1 else imgbb_upload_ex(png, 'nexus-test2', None)
            seen = _imgbb_env_names_seen()
            last = _imgbb_last
            last_s = '(まだ使われていません)' if last['ok'] is None else \
                f"{'✅' if last['ok'] else '⚠️'} {last['at'].strftime('%m/%d %H:%M:%S')} UTC {last['msg'][:120]}"
            okay = bool(u1 or u2)
            result = (f"☁️ imgBB 接続テスト\nAPIキー: {_key_hint(key)}  取得元: {src}\n"
                      f"imgBBっぽい環境変数の名前: {', '.join(seen) if seen else '(1つも見つかりません → Render の Environment に入れた名前・サービスを確認)'}\n"
                      f"使う設定: {'ON' if IMG_USE_IMGBB else 'OFF(IMG_USE_IMGBB=0)'}\n"
                      f"サーバーの起動: {SERVER_STARTED_AT.strftime('%m/%d %H:%M:%S')} UTC\n"
                      f"①期限つき(チャット画像と同じ): {'✅ ' if u1 else '❌ '}{m1}\n"
                      f"②期限なし(アイコンと同じ): {'✅ ' if u2 else ('➖ ' if u1 else '❌ ')}{m2}\n"
                      f"直近の実際のアップロード: {last_s}\n"
                      + ('→ imgBB は使えています。画像は imgBB に保存されます。' if okay else
                         '→ いまは自前保存(サーバーのDB)に切り替わります。\n   キー未設定なら /imgbbkey <キー> でも設定できます。'))

        elif cmd == '/recovery':
            if not args:
                raise ValueError('使用法: /recovery <ユーザーID>')
            rows = db_query('SELECT id, display_name, recovery_code, recovery_code_used FROM users WHERE id = %s', [args[0]])
            if not rows:
                raise ValueError(f'ユーザー {args[0]} は見つかりません')
            u = rows[0]
            result = (f"🔑 復元コード\nID: {u['id']}({u.get('display_name') or '表示名なし'})\n"
                      f"コード: {u.get('recovery_code') or '(未設定)'}\n状態: {'使用済み(無効)→ /reissue で再発行できます' if u.get('recovery_code_used') else '有効'}")

        elif cmd == '/recoverylist':
            q = ' '.join(args).strip()
            esc = re.sub(r'([%_\\])', r'\\\1', q)
            rows = db_query("SELECT id, display_name, recovery_code, recovery_code_used FROM users WHERE (%s = '' OR id ILIKE %s OR COALESCE(display_name, '') ILIKE %s) "
                            "ORDER BY last_login DESC NULLS LAST, id LIMIT 60", [q, f'%{esc}%', f'%{esc}%'])
            result = f"🔑 復元コード一覧(最大60件{' / 検索: ' + q if q else ''}):\n" + '\n'.join(
                f"{u['id']}({u.get('display_name') or '-'}): {u.get('recovery_code') or '(未設定)'}{' ※使用済み' if u.get('recovery_code_used') else ''}" for u in rows)

        elif cmd == '/reissue':
            if not args:
                raise ValueError('使用法: /reissue <ユーザーID>')
            new_code = generate_recovery_code()
            rows = db_query('UPDATE users SET recovery_code = %s, recovery_code_used = false WHERE id = %s RETURNING id', [new_code, args[0]])
            if not rows:
                raise ValueError(f'ユーザー {args[0]} は見つかりません')
            result = f'🆕 {args[0]} の復元コードを再発行しました(古いコードは使えなくなります)\nコード: {new_code}'

        elif cmd == '/devices':
            if not args:
                raise ValueError('使用法: /devices <ユーザーID>')
            rows = db_query('SELECT device_id, ua, created_at, last_used FROM devices WHERE user_id = %s ORDER BY last_used DESC', [args[0]])
            result = f'📱 {args[0]} の登録端末({len(rows)}台):\n' + ('\n'.join(
                f"・{d['device_id'][:8]}… 最終 {d['last_used'].strftime('%m/%d %H:%M')} / {(d.get('ua') or '')[:60]}" for d in rows) or '(なし)')

        elif cmd == '/revokedevices':
            if not args:
                raise ValueError('使用法: /revokedevices <ユーザーID>')
            rows = db_query('DELETE FROM devices WHERE user_id = %s RETURNING device_id', [args[0]])
            result = f'✅ {args[0]} の登録端末 {len(rows)} 台を解除しました(次回はIDとパスワードでログインが必要)'

        elif cmd == '/gift':
            if len(args) < 6:
                raise ValueError('使用法: /gift <ユーザーID|all> <コイン> <イベント通貨> <XP> <イベントXP> <メッセージ>\n'
                                 '例) /gift all 1000 0 0 0 お詫びのギフトです')
            amounts = [to_int(x) for x in args[1:5]]
            if None in amounts:
                raise ValueError('コイン・イベント通貨・XP・イベントXPは数字で指定してください')
            n, _batch = social.create_gift(db_query, user_id, args[0], ' '.join(args[5:]), *amounts)
            result = f'🎁 ギフトを {n}人 に送りました。受け取り側がログイン/ゲームオーバー後に開封します。'

        elif cmd == '/official':
            if len(args) < 2 or args[1].lower() not in ('on', 'off'):
                raise ValueError('使用法: /official <ユーザーID> <on|off>\n例) /official taro on')
            hub.set_official(db_query, args[0], args[1].lower() == 'on')
            result = f'✔ {args[0]} の公式マークを{"付けました" if args[1].lower() == "on" else "外しました"}'

        elif cmd == '/officiallist':
            result = hub.official_text(db_query)

        elif cmd == '/titlelist':
            result = titles.list_custom_text(db_query)

        elif cmd == '/titlecreate':
            rest = command.strip()[len(parts[0]):].strip()
            bits = rest.split(None, 1)
            if len(bits) < 2:
                raise ValueError('使用法: /titlecreate <common|rare|epic|legendary> <名前> | <説明>\n例) /titlecreate epic 🌟 ゲーム神 | 最高のゲームを作った人')
            name, _, desc = bits[1].partition('|')
            cid = titles.create_custom(db_query, name.strip(), desc.strip(), bits[0].lower())
            result = f'🏷 称号をつくりました(番号 {cid[2:]}): {name.strip()}\n/titlegive <ユーザーID|all> {cid[2:]} であげられます'

        elif cmd in ('/titlegive', '/titletake'):
            if len(args) < 2 or not args[1].isdigit():
                raise ValueError(f'使用法: {cmd} <ユーザーID|all> <称号の番号>(番号は /titlelist で確認)')
            on = cmd == '/titlegive'
            n, missing = titles.grant_custom(db_query, 'c_' + args[1], None if args[0] == 'all' else [args[0]], on)
            result = f'🏷 {n}人に称号 c_{args[1]} を{"あげました" if on else "取り上げました"}' + (f'(見つからないID: {", ".join(missing)})' if missing else '')

        elif cmd == '/titledelete':
            if not args or not args[0].isdigit():
                raise ValueError('使用法: /titledelete <称号の番号>(持っている人からも消えます)')
            titles.delete_custom(db_query, args[0])
            result = f'🗑 称号 c_{args[0]} を消しました'

        elif cmd == '/announce':
            message = ' '.join(args)
            if not message:
                raise ValueError('使用法: /announce <メッセージ>')
            db_execute('INSERT INTO announcements (message) VALUES (%s)', [message])
            cache_drop('ann:')
            result = f'📢 全ユーザーにお知らせを配信しました:\n「{message}」'

        elif cmd == '/discordtest':
            lines = [discord_status_text(), '', '🔎 テスト送信の結果:']
            for name, env in _DISCORD_HOOKS.items():
                url = globals().get(env)
                if not url:
                    lines.append(f'・{name}: ⚪ 未設定のため送っていません')
                    continue
                ok = send_discord_notification(url, '🔧 接続テスト', 'このメッセージが見えれば、このWebhookは正常です。', 0x00C2A8, wait=True)
                lines.append(f'・{name}: ' + ('✅ 送信できました' if ok else f"❌ 失敗 — {_discord_last_error.get(name, '原因不明')}"))
            result = '\n'.join(lines)

        elif cmd == '/stats':
            total_users = db_query('SELECT COUNT(*) AS c FROM users')[0]['c']
            total_score = db_query('SELECT SUM(best_score) AS s FROM users')[0]['s'] or 0
            total_coins = db_query('SELECT SUM(coins) AS s FROM users')[0]['s'] or 0
            total_playtime = db_query('SELECT SUM(play_time) AS s FROM users')[0]['s'] or 0
            result = (f'📊 サーバー統計:\n👤 総ユーザー数: {total_users}\n🏆 総スコア: {total_score}\n'
                     f'🪙 総コイン: {total_coins}\n⏱️ 総プレイ時間: {total_playtime}秒')

        elif cmd == '/eventadd':
            if len(args) < 9:
                raise ValueError(
                    '使用法: /eventadd <once|daily|weekly|monthly> <mode> <順位> <コイン> <年> <月> <日> <時> <分>\n'
                    '例1) 一度だけ: /eventadd once baked 1 500 2026 12 25 20 0\n'
                    '例2) 毎日: /eventadd daily baked 1 500 0 0 0 20 0\n'
                    '例3) 毎週(3=水曜): /eventadd weekly baked 1 500 0 0 3 20 0\n'
                    '例4) 毎月(15日): /eventadd monthly baked 1 500 0 0 15 20 0'
                )
            recurrence = args[0].lower()
            ev_mode = args[1]
            rank_pos = to_int(args[2])
            reward_coins = to_int(args[3])
            ev_year, ev_month, ev_day = to_int(args[4]), to_int(args[5]), to_int(args[6])
            hour_jst, minute_jst = to_int(args[7]), to_int(args[8])
            valid_modes2 = ['soft', 'baked', 'hard', 'extreme', 'items', 'tetris', 'timeattack']
            valid_recurrence = ['once', 'daily', 'weekly', 'monthly']
            if recurrence not in valid_recurrence:
                raise ValueError(f"繰り返しは {', '.join(valid_recurrence)} のいずれかです")
            if ev_mode not in valid_modes2:
                raise ValueError(f"モードは {', '.join(valid_modes2)} のいずれかです")
            if rank_pos is None or rank_pos < 1:
                raise ValueError('順位は1以上で指定してください')
            if reward_coins is None:
                raise ValueError('コイン数を指定してください')
            if hour_jst is None or hour_jst < 0 or hour_jst > 23:
                raise ValueError('時間は0〜23で指定してください（日本時間）')
            if minute_jst is None or minute_jst < 0 or minute_jst > 59:
                raise ValueError('分は0〜59で指定してください')
            if recurrence == 'once' and (ev_year is None or ev_month is None or ev_day is None):
                raise ValueError('onceの場合は年・月・日を正しく指定してください')
            if recurrence == 'weekly' and (ev_day is None or ev_day < 0 or ev_day > 6):
                raise ValueError('weeklyの場合は「日」を曜日(0=日〜6=土)で指定してください')
            if recurrence == 'monthly' and (ev_day is None or ev_day < 1 or ev_day > 31):
                raise ValueError('monthlyの場合は「日」を日付(1〜31)で指定してください')
            rows = db_query("""
                INSERT INTO scheduled_events (recurrence, ranking_mode, rank_position, reward_coins, event_year, event_month, event_day, hour_jst, minute_jst)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *
            """, [recurrence, ev_mode, rank_pos, reward_coins, ev_year or None, ev_month or None, ev_day if ev_day is not None else None, hour_jst, minute_jst])
            cache_drop('events:')
            result = f'✅ イベントを追加しました（ID: {rows[0]["id"]}）: [{recurrence}] 「{ev_mode}」ランキング{rank_pos}位へ{reward_coins}コインを自動配布します。'

        elif cmd == '/eventlist':
            rows = db_query('SELECT * FROM scheduled_events ORDER BY id')
            if not rows:
                result = '登録されているイベントはありません。'
            else:
                lines = []
                wdays = ['日', '月', '火', '水', '木', '金', '土']
                for e in rows:
                    time_str = f"{e['hour_jst']:02d}:{(e.get('minute_jst') or 0):02d}"
                    if e['recurrence'] == 'once':
                        when_str = f"{e['event_year']}/{e['event_month']}/{e['event_day']} {time_str}に一度だけ"
                    elif e['recurrence'] == 'daily':
                        when_str = f'毎日{time_str}'
                    elif e['recurrence'] == 'weekly':
                        when_str = f"毎週{wdays[e['event_day']]}曜 {time_str}"
                    elif e['recurrence'] == 'monthly':
                        when_str = f"毎月{e['event_day']}日 {time_str}"
                    else:
                        when_str = time_str
                    lines.append(f"ID{e['id']}: {when_str}(JST) 「{e['ranking_mode']}」{e['rank_position']}位 → {e['reward_coins']}コイン")
                result = '📅 登録済みイベント一覧:\n' + '\n'.join(lines)

        elif cmd == '/eventremove':
            if not args:
                raise ValueError('使用法: /eventremove <ID>')
            rows = db_query('DELETE FROM scheduled_events WHERE id=%s RETURNING *', [args[0]])
            cache_drop('events:')
            if not rows:
                raise ValueError(f'イベントID {args[0]} は見つかりません')
            result = f'✅ イベントID {args[0]} を削除しました。'

        else:
            result = """📋 使用可能なコマンド:
  /setcoins <ユーザーID> <amount> - 指定ユーザーのコインを設定
  /addcoins <ユーザーID> <amount> - 指定ユーザーのコインに加算（元のコイン+amount）
  /setscore <ユーザーID> <mode> <score> - 指定ユーザーのモード別スコア設定 (soft, baked, hard, extreme, items, tetris, timeattack)
  /safety [on|off] - 強制セーフティモード（引数なしで状態表示）
  /announce <メッセージ> - 全ユーザーにお知らせを配信
  /official <ユーザーID> <on|off> - 公式マーク(リンク共有所)を付ける/外す
  /officiallist - 公式マークの人の一覧
  /titlecreate <レアリティ> <名前> | <説明> - オリジナルの称号をつくる
  /titlelist - つくった称号の一覧
  /titlegive <ユーザーID|all> <番号> - 称号をあげる
  /titletake <ユーザーID|all> <番号> - 称号を取り上げる
  /titledelete <番号> - 称号を消す
  /eventadd <once|daily|weekly|monthly> <mode> <順位> <コイン> <年> <月> <日> <時> <分> - ランキング順位者へコインを自動配布するイベントを追加(JST基準)
  /eventlist - 登録済みイベント一覧を表示
  /eventremove <ID> - イベントを削除
  /resetquests - 全ユーザーのクエスト進捗リセット
  /setplaytime <seconds> - プレイ時間を設定
  /ban <ID> - ユーザーをBAN
  /unban <ID> - BAN解除
  /resetuser <ID> - ユーザーデータリセット
  /listusers - ユーザー一覧表示
  /search <ID> - ユーザー情報検索
  /stats - サーバー統計情報
  /help - このヘルプ"""

        return jsonify({'success': True, 'result': result})
    except ValueError as ve:
        return jsonify({'error': str(ve)}), 400
    except Exception as err:
        return jsonify({'error': str(err) or 'サーバーエラー'}), 400


# ===================== 管理者API（ブロック設定用） =====================
@app.get('/api/admin/block-settings')
def admin_block_settings():
    token = get_token_from_request()
    if not token:
        return jsonify({'error': '認証が必要です'}), 401
    try:
        user_id = jwt.decode(token, JWT_SECRET, algorithms=['HS256'])['id']
        if user_id != ADMIN_USER_ID:
            return jsonify({'error': '管理者権限がありません'}), 403
        rows = db_query('SELECT admin_settings FROM users WHERE id = %s', [user_id])
        settings = (rows[0].get('admin_settings') if rows else None) or {'disabledBlocks': [], 'safetyMode': False}
        return jsonify(settings)
    except Exception:
        return jsonify({'error': '認証エラー'}), 401


@app.post('/api/admin/block-toggle')
def admin_block_toggle():
    token = get_token_from_request()
    if not token:
        return jsonify({'error': '認証が必要です'}), 401
    try:
        user_id = jwt.decode(token, JWT_SECRET, algorithms=['HS256'])['id']
        if user_id != ADMIN_USER_ID:
            return jsonify({'error': '管理者権限がありません'}), 403
        body = request.get_json(silent=True) or {}
        block_index = body.get('blockIndex')
        enabled = body.get('enabled')
        rows = db_query('SELECT admin_settings FROM users WHERE id = %s', [user_id])
        settings = (rows[0].get('admin_settings') if rows else None) or {'disabledBlocks': [], 'safetyMode': False}
        if enabled:
            settings['disabledBlocks'] = [i for i in settings.get('disabledBlocks', []) if i != block_index]
        else:
            if block_index not in settings.get('disabledBlocks', []):
                settings.setdefault('disabledBlocks', []).append(block_index)
        db_execute('UPDATE users SET admin_settings = %s WHERE id = %s', [json.dumps(settings), user_id])
        return jsonify({'success': True, 'settings': settings})
    except Exception:
        return jsonify({'error': '認証エラー'}), 401


# ===================== 管理者には全スキンを無料で贈呈 =====================
# スキンIDの「正式な一覧」はフロントエンド(script.js の SKINS/GACHA_SKINS、および
# 模様入りスキンの自動生成)にしかない。そのため、通常のプロフィール同期(/api/profile)の
# safe_skins チェック(ガチャ限定スキンを勝手に自称できないようにする仕組み)を迂回せず、
# 管理者アカウント自身が「今のフロントエンドが把握している全スキンID」を送ってきた場合に
# 限って、そのIDだけをまとめて所持済みにする専用エンドポイント。
@app.post('/api/admin/grant-all-skins')
def admin_grant_all_skins():
    token = get_token_from_request()
    if not token:
        return jsonify({'error': '認証が必要です'}), 401
    try:
        user_id = jwt.decode(token, JWT_SECRET, algorithms=['HS256'])['id']
        if user_id != ADMIN_USER_ID:
            return jsonify({'error': '管理者権限がありません'}), 403
        body = request.get_json(silent=True) or {}
        skin_ids = body.get('skinIds')
        if not isinstance(skin_ids, list) or not skin_ids:
            return jsonify({'error': 'skinIdsを指定してください'}), 400
        skin_ids = [s for s in skin_ids if isinstance(s, str)][:2000]  # 念のため上限を設ける

        rows = db_query('SELECT skins FROM users WHERE id = %s', [user_id])
        if not rows:
            return jsonify({'error': 'ユーザーが見つかりません'}), 404
        existing_skins = json.loads((rows[0].get('skins')) or '["default"]')
        merged = sorted(set(existing_skins) | set(skin_ids))
        db_execute('UPDATE users SET skins = %s WHERE id = %s', [json.dumps(merged), user_id])
        return jsonify({'success': True, 'skins': merged})
    except Exception:
        return jsonify({'error': '認証エラー'}), 401


# ===================== 🆕 チャットAPI =====================
CHAT_CACHE_SEC = 1.5


def _chat_load():
    rows = db_query("SELECT c.id, c.user_id, CASE WHEN COALESCE(c.deleted, FALSE) THEN '' ELSE c.message END AS message, c.timestamp, "
                    "(c.edited_at IS NOT NULL) AS edited, COALESCE(c.deleted, FALSE) AS deleted, u.equipped_title, u.display_name AS name, u.icon, "
                    f"nx_bp_level(u.battlepass_xp) AS lv, CASE WHEN COALESCE(c.deleted, FALSE) THEN NULL ELSE c.image_id END AS image_id "
                    "FROM (SELECT * FROM chat_messages ORDER BY id DESC LIMIT 50) c LEFT JOIN users u ON u.id = c.user_id ORDER BY c.id")
    for r in rows:
        r['title'] = titles.view_of(r.pop('equipped_title', None), r['user_id'], ADMIN_USER_ID)
        r['name'] = r.get('name') or r['user_id']
        r['icon'] = r.get('icon') or ''
    return rows


@app.get('/api/chat/messages')
def chat_messages():
    try:
        # 全員が数秒おきに同じ50件を取りに来るので、1.5秒だけ使い回す(送信・編集・取り消しですぐ作り直す)
        return jsonify(ttl_cache('chat:msgs', CHAT_CACHE_SEC, _chat_load))
    except Exception as err:
        print(err)
        return jsonify({'error': 'メッセージ取得エラー'}), 500


_chat_sends = 0


@app.post('/api/chat/send')
def chat_send():
    global _chat_sends
    token = get_token_from_request()
    if not token:
        return jsonify({'error': '認証が必要です'}), 401
    try:
        user_id = jwt.decode(token, JWT_SECRET, algorithms=['HS256'])['id']
    except Exception:
        return jsonify({'error': '認証エラー'}), 401
    try:
        body = request.get_json(silent=True) or {}
        message = body.get('message') or ''
        image_id = (body.get('imageId') or '').strip() or None
        if not message.strip() and not image_id:
            return jsonify({'error': 'メッセージを入力してください'}), 400
        if len(message) > 200:
            return jsonify({'error': 'メッセージは200文字以内にしてください'}), 400
        if image_id:
            if not IMG_CHAT_ENABLED:
                return jsonify({'error': 'チャットへの画像送信は現在オフです'}), 403
            img = db_query("SELECT owner FROM images WHERE id = %s AND kind = 'chat'", [image_id])
            if not img or img[0]['owner'] != user_id:
                return jsonify({'error': '画像が見つかりません(アップロードからやり直してください)'}), 400
            if db_query('SELECT 1 FROM chat_messages WHERE image_id = %s', [image_id]):
                return jsonify({'error': 'この画像はもう送信されています'}), 400
        rows = db_query(
            'INSERT INTO chat_messages (user_id, message, image_id) VALUES (%s, %s, %s) RETURNING id, user_id, message, timestamp, image_id',
            [user_id, message.strip(), image_id]
        )
        cache_drop('chat:')
        # 古いメッセージの掃除は、毎回ではなく20回に1回だけ(以前は送信のたびに全件を並べ替えていて遅かった)
        _chat_sends += 1
        if _chat_sends % 20 == 0:
            try:
                db_execute("DELETE FROM chat_messages WHERE id < (SELECT id FROM chat_messages ORDER BY id DESC OFFSET 49 LIMIT 1)")
            except Exception as err:
                print(f'chat prune error: {err}')
        out = dict(rows[0])
        out.update(card_map([user_id]).get(user_id, {}))
        return jsonify(out)
    except Exception as err:
        print(err)
        return jsonify({'error': '送信に失敗しました'}), 500


# ===================== 🆕 プロフィールAPI =====================
@app.get('/api/user/profile/<user_id_param>')
def user_profile(user_id_param):
    try:
        rows = db_query('SELECT id, display_name, icon, battlepass_xp, best_score, coins, play_time, created_at, equipped_title FROM users WHERE id = %s', [user_id_param])
        if not rows:
            return jsonify({'error': 'ユーザーが見つかりません'}), 404
        user = rows[0]
        return jsonify({
            'userId': user['id'], 'name': user.get('display_name') or user['id'], 'icon': user.get('icon') or '', 'lv': bp_level_of(user.get('battlepass_xp')), 'bestScore': user['best_score'], 'coins': int(user['coins'] or 0),
            'playTime': user.get('play_time') or 0,
            'title': titles.view_of(user.get('equipped_title'), user['id'], ADMIN_USER_ID),
            'joinedAt': user['created_at'].isoformat() if user.get('created_at') else None
        })
    except Exception as err:
        print(err)
        return jsonify({'error': 'プロフィール取得エラー'}), 500


# ===================== 🎃 ハロウィンイベントのAPIを登録 =====================
halloween.BP_XP_PER_LEVEL = BATTLEPASS_XP_PER_LEVEL        # (旧)
halloween.bp_level_of = bp_level_of                        # ランキングに出すバトルパスLv(新しい計算)


def _event_mult(uid):
    rows = db_query('SELECT v43 FROM users WHERE id = %s', [uid])
    return v43.mult_of(v43._as_json(rows[0].get('v43'), {}) if rows else {}, 'event')


halloween.event_mult = _event_mult                         # ⏱ イベント通貨ブースト券(v4.3)
halloween.register(app, db_query, db_transaction, require_auth, ApiError)
import minigames  # 🕹 ミニゲームのランキング(別ファイル)
minigames.BP_XP_PER_LEVEL = BATTLEPASS_XP_PER_LEVEL
minigames.bp_level_of = bp_level_of
minigames.register(app, db_query, require_auth, ApiError)
social.register(app, db_query, db_transaction, require_auth, get_user_id_optional, ApiError, ADMIN_USER_ID,
                on_chat_change=lambda: cache_drop('chat:'))
titles.register(app, db_query, require_auth, ApiError, ADMIN_USER_ID)
hub.register(app, db_query, require_auth, get_user_id_optional, ApiError, ADMIN_USER_ID)
v43.register(app, db_query, db_transaction, require_auth, ApiError, ADMIN_USER_ID,
             bp_level_of=bp_level_of, get_user_id_optional=get_user_id_optional)
halloween.eng_register(app, db_query, db_transaction, require_auth, ApiError)


# ===================== ヘルスチェック / スリープ対策 =====================
@app.get('/healthz')
def healthz():
    """外部の監視サービス・GitHub Actions・フロントエンドからの起こす用。?db=1 でDBにも軽く触れる
    (Supabaseの無料プランは1週間アクセスがないと一時停止されるため)。"""
    if request.args.get('db'):
        try:
            db_query('SELECT 1')
        except Exception as err:
            return jsonify({'ok': False, 'error': str(err)}), 503
    return jsonify({'ok': True})


# Render が自動で設定する RENDER_EXTERNAL_URL(または SELF_PING_URL)宛てに10分ごとに自分でアクセスして、
# 無料プランの「15分アクセスなしでスリープ」を防ぐ。
SELF_PING_URL = os.environ.get('SELF_PING_URL') or os.environ.get('RENDER_EXTERNAL_URL') or ''


def keep_alive_ping():
    if not SELF_PING_URL:
        return
    try:
        requests.get(SELF_PING_URL.rstrip('/') + '/healthz', timeout=20)
    except Exception as err:
        print(f'keep-alive ping 失敗: {err}')


# ===================== 起動処理 =====================
def start_app():
    try:
        init_db()
        print('✅ データベース初期化完了')
        bootstrap_admin()                       # 👑 管理者アカウントが無いとき(消してしまったとき)の復旧
    except Exception as err:
        # テーブル作成に失敗しても、原因（大抵はDATABASE_URLかSSL設定）が
        # ログに残るようにしつつ、プロセス自体は落とさない
        print(f'❌ データベース初期化エラー: {err}')

    scheduler = BackgroundScheduler(timezone='UTC')
    scheduler.add_job(run_event_scheduler, 'interval', seconds=60, id='event_scheduler')
    scheduler.add_job(run_weekly_challenge_scheduler, 'interval', seconds=60, id='weekly_challenge_scheduler')
    if SELF_PING_URL:
        scheduler.add_job(keep_alive_ping, 'interval', minutes=10, id='keep_alive')
    scheduler.start()
    # 起動直後にも一度実行しておく(未生成の週替わりチャレンジをすぐ生成するため)
    run_weekly_challenge_scheduler()


start_app()

if __name__ == '__main__':
    port = int(os.environ.get('PORT', 3000))
    app.run(host='0.0.0.0', port=port)
