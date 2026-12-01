import argparse
import hashlib
import hmac
import ipaddress
import os
import secrets
import sqlite3
import time
from contextlib import closing
from io import BytesIO
from urllib.parse import urlsplit

import qrcode
from qrcode.image.svg import SvgPathImage
from flask import Flask, abort, jsonify, redirect, render_template, request, send_file, url_for


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def create_app(origin, database, demo_password, ttl=120, quick_demo=False, demo_user="demo"):
    app = Flask(__name__)
    secure = urlsplit(origin).scheme == "https"

    def connect():
        db = sqlite3.connect(database)
        db.row_factory = sqlite3.Row
        return db

    with closing(connect()) as db, db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS qr_requests (
                id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL,
                user TEXT, consumed INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY, role TEXT NOT NULL, user TEXT NOT NULL,
                expires INTEGER NOT NULL
            );
        """)

    def set_cookie(response, name, value, max_age):
        response.set_cookie(f"qr3d_{name}", value, max_age=max_age, httponly=True,
                            secure=secure, samesite="Lax", path=request.script_root or "/")
        return response

    def signed_in_as(role):
        token = request.cookies.get(f"qr3d_{role}", "")
        with closing(connect()) as db:
            row = db.execute(
                "SELECT user FROM sessions WHERE token=? AND role=? AND expires>?",
                (digest(token), role, int(time.time())),
            ).fetchone()
        return row["user"] if row else None

    def issue_session(db, role, user):
        token = secrets.token_urlsafe(32)
        db.execute("INSERT INTO sessions VALUES (?, ?, ?, ?)",
                   (digest(token), role, user, int(time.time()) + 3600))
        return token

    @app.before_request
    def check_request():
        if request.method == "POST" and request.headers.get("Origin") != origin:
            abort(403)

    @app.after_request
    def prevent_caching(response):
        response.headers["Cache-Control"] = "no-store"
        response.headers["Referrer-Policy"] = "same-origin"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; frame-ancestors 'none'; form-action 'self'"
        )
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.get("/")
    def desktop_page():
        return render_template("desktop.html", user=signed_in_as("desktop"))

    @app.get("/login")
    def desktop_login():
        if signed_in_as("desktop"):
            return redirect(url_for("desktop_page"))
        return render_template("login.html")

    @app.get("/preview")
    def public_preview():
        return render_template("preview.html")

    @app.route("/mobile", methods=["GET", "POST"])
    def mobile_page():
        if request.method == "GET":
            return render_template("mobile.html", user=signed_in_as("mobile"), quick_demo=quick_demo, demo_user=demo_user)
        password = request.form.get("password", "")
        quick_login = quick_demo and request.form.get("quick") == "1"
        if not quick_login and not hmac.compare_digest(password.encode(), demo_password.encode()):
            return render_template("mobile.html", error="测试口令错误", demo_user=demo_user), 401
        with closing(connect()) as db, db:
            token = issue_session(db, "mobile", demo_user)
        return set_cookie(redirect(url_for("mobile_page"), code=303), "mobile", token, 3600)

    @app.post("/api/requests")
    def create_request():
        owner = request.cookies.get("qr3d_qr_owner") or secrets.token_urlsafe(32)
        request_id = secrets.token_urlsafe(24)
        now = int(time.time())
        with closing(connect()) as db, db:
            db.execute("DELETE FROM qr_requests WHERE expires<=?", (now,))
            db.execute("DELETE FROM sessions WHERE expires<=?", (now,))
            db.execute("INSERT INTO qr_requests (id, owner, expires) VALUES (?, ?, ?)",
                       (request_id, digest(owner), now + ttl))
        return set_cookie(jsonify(id=request_id, expires_in=ttl),
                          "qr_owner", owner, 3600)

    def owned_request(request_id):
        with closing(connect()) as db:
            row = db.execute("SELECT * FROM qr_requests WHERE id=? AND owner=?",
                             (request_id, digest(request.cookies.get("qr3d_qr_owner", "")))).fetchone()
        if row is None:
            abort(404)
        return row

    @app.get("/api/requests/<request_id>/image")
    def qr_image(request_id):
        row = owned_request(request_id)
        if row["expires"] <= int(time.time()) or row["consumed"]:
            abort(410)
        svg = BytesIO()
        qrcode.make(origin + url_for("scan", request_id=request_id), image_factory=SvgPathImage).save(svg)
        svg.seek(0)
        return send_file(svg, mimetype="image/svg+xml")

    @app.get("/api/requests/<request_id>")
    def status(request_id):
        row = owned_request(request_id)
        if row["expires"] <= int(time.time()):
            state = "expired"
        elif row["consumed"]:
            state = "consumed"
        else:
            state = "approved" if row["user"] else "pending"
        return jsonify(state=state)

    @app.route("/scan/<request_id>", methods=["GET", "POST"])
    def scan(request_id):
        user = signed_in_as("mobile")
        if request.method == "POST":
            if not user:
                abort(401)
            with closing(connect()) as db, db:
                result = db.execute("""
                    UPDATE qr_requests SET user=?
                    WHERE id=? AND expires>? AND user IS NULL AND consumed=0
                """, (user, request_id, int(time.time())))
                if result.rowcount != 1:
                    abort(409)
            return redirect(url_for("scan", request_id=request_id), code=303)
        with closing(connect()) as db:
            row = db.execute("SELECT expires, user FROM qr_requests WHERE id=?",
                             (request_id,)).fetchone()
        if not row or row["expires"] <= int(time.time()):
            return render_template("scan.html", expired=True), 410
        return render_template("scan.html", user=user, approved=bool(row["user"]))

    @app.post("/api/requests/<request_id>/complete")
    def complete(request_id):
        owner = digest(request.cookies.get("qr3d_qr_owner", ""))
        with closing(connect()) as db, db:
            # Reserve SQLite's write lock before reading the request.
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("""
                SELECT user FROM qr_requests
                WHERE id=? AND owner=? AND expires>? AND user IS NOT NULL AND consumed=0
            """, (request_id, owner, int(time.time()))).fetchone()
            if row is None:
                abort(409)
            db.execute("UPDATE qr_requests SET consumed=1 WHERE id=?", (request_id,))
            db.execute("DELETE FROM sessions WHERE token=? AND role='desktop'",
                       (digest(request.cookies.get("qr3d_desktop", "")),))
            token = issue_session(db, "desktop", row["user"])
        return set_cookie(jsonify(ok=True), "desktop", token, 3600)

    @app.post("/logout")
    def logout():
        with closing(connect()) as db, db:
            db.execute("DELETE FROM sessions WHERE token=? AND role='desktop'",
                       (digest(request.cookies.get("qr3d_desktop", "")),))
        response = redirect(url_for("desktop_page"), code=303)
        response.delete_cookie("qr3d_desktop", secure=secure, httponly=True,
                               samesite="Lax", path=request.script_root or "/")
        return response

    return app


def main():
    from waitress import serve
    from werkzeug.exceptions import NotFound
    from werkzeug.middleware.dispatcher import DispatcherMiddleware
    parser = argparse.ArgumentParser()
    parser.add_argument("--origin", default="http://127.0.0.1:8000")
    parser.add_argument("--prefix", default="", choices=["", "/qr-3d"])
    parser.add_argument("--listen", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--db", default="qr-3d.sqlite3")
    parser.add_argument("--ttl", type=int, default=120)
    parser.add_argument("--quick-demo", action="store_true", help="One-tap login on a private IPv4 network")
    args = parser.parse_args()
    origin = args.origin.rstrip("/")
    url = urlsplit(origin)
    if (url.scheme not in ("http", "https") or not url.hostname or url.username
            or url.password or url.path or url.query or url.fragment or args.ttl < 1):
        parser.error("Provide an HTTP(S) origin and a positive TTL.")
    if args.quick_demo:
        private_networks = [ipaddress.ip_network(net) for net in
                            ("127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")]
        try:
            address = ipaddress.IPv4Address(url.hostname)
        except ValueError:
            parser.error("--quick-demo requires a private IPv4 origin")
        if not any(address in network for network in private_networks):
            parser.error("--quick-demo requires a private IPv4 origin")
    public_demo = os.environ.get("QR_DEMO_ONE_TAP") == "1"
    if public_demo and url.scheme != "https":
        parser.error("QR_DEMO_ONE_TAP requires an HTTPS origin.")
    quick_demo = args.quick_demo or public_demo
    password = os.environ.get("QR_DEMO_PASSWORD")
    if not password and not quick_demo:
        parser.error("Set QR_DEMO_PASSWORD to the fixed demo account password.")
    base = origin + args.prefix
    print(f"Desktop: {base}/\nMobile: {base}/mobile", flush=True)
    app = create_app(origin, args.db, password or secrets.token_urlsafe(32), args.ttl, quick_demo, os.environ.get("QR_DEMO_USER", "demo"))
    if args.prefix:
        app = DispatcherMiddleware(NotFound(), {args.prefix: app})
    serve(app, host=args.listen, port=args.port)


if __name__ == "__main__":
    main()
