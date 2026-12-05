from sqlalchemy import create_engine, inspect, text

from conftest import png, pdf, up

MB = 1024 * 1024


def me(client, h):
    return client.get("/api/auth/me", headers=h).json()


def test_bonuses_are_one_time(client, make_user):
    u = make_user(); h = u["h"]
    base = me(client, h)["quota_bytes"]
    up(client, h, "a.pdf", pdf())
    assert me(client, h)["quota_bytes"] == base + 20 * MB
    up(client, h, "b.pdf", pdf())
    assert me(client, h)["quota_bytes"] == base + 20 * MB
    client.post("/api/profile/avatar", headers=h, files={"file": ("a.png", png())})
    assert me(client, h)["quota_bytes"] == base + 30 * MB
    client.delete("/api/profile/avatar", headers=h)
    client.post("/api/profile/avatar", headers=h, files={"file": ("a.png", png())})
    assert me(client, h)["quota_bytes"] == base + 30 * MB
    client.post("/api/vault/setup", headers=h, json={"pin": "5921"})
    assert me(client, h)["quota_bytes"] == base + 50 * MB
    ov = client.get("/api/storage", headers=h).json()
    assert ov["bonus_earned_mb"] == 50 == ov["bonus_total_mb"] and all(b["earned"] for b in ov["bonuses"])


def test_request_and_approve_flow(client, make_user, admin_h):
    u, other = make_user(), make_user(); h = u["h"]
    assert client.post("/api/storage/requests", headers=h, json={"requested_mb": 0, "reason": "need"}).status_code == 422
    assert client.post("/api/storage/requests", headers=h, json={"requested_mb": 100, "reason": "x"}).status_code == 422
    r = client.post("/api/storage/requests", headers=h, json={"requested_mb": 100, "reason": "Project files"})
    assert r.status_code == 201
    assert client.post("/api/storage/requests", headers=h, json={"requested_mb": 50, "reason": "again"}).status_code == 409
    rid = r.json()["id"]
    assert client.post(f"/api/admin/storage-requests/{rid}/approve", headers=h).status_code == 403
    pending = [x for x in client.get("/api/admin/storage-requests", headers=admin_h).json() if x["id"] == rid][0]
    assert pending["status"] == "pending" and pending["username"] == u["name"]
    assert client.get("/api/admin/stats", headers=admin_h).json()["pending_requests"] >= 1
    before = me(client, h)["quota_bytes"]
    ok = client.post(f"/api/admin/storage-requests/{rid}/approve", headers=admin_h, json={"granted_mb": 60})
    assert ok.status_code == 200 and ok.json()["granted_mb"] == 60
    assert me(client, h)["quota_bytes"] == before + 60 * MB
    assert client.post(f"/api/admin/storage-requests/{rid}/reject", headers=admin_h).status_code == 409
    mine = client.get("/api/storage", headers=h).json()["requests"][0]
    assert mine["status"] == "approved" and mine["unseen"] is True
    client.post("/api/storage/requests/seen", headers=h)
    assert client.get("/api/storage", headers=h).json()["requests"][0]["unseen"] is False
    assert client.get("/api/storage", headers=other["h"]).json()["requests"] == []
    rid2 = client.post("/api/storage/requests", headers=h, json={"requested_mb": 500, "reason": "More please"}).json()["id"]
    q = me(client, h)["quota_bytes"]
    rj = client.post(f"/api/admin/storage-requests/{rid2}/reject", headers=admin_h, json={"note": "Too large"})
    assert rj.status_code == 200 and me(client, h)["quota_bytes"] == q
    assert client.get("/api/storage", headers=h).json()["requests"][0]["admin_note"] == "Too large"


def test_migration_adds_missing_columns_to_old_database(tmp_path):
    from app.database import Base
    from app.main import ensure_columns
    eng = create_engine(f"sqlite:///{tmp_path}/old.db")
    with eng.begin() as c:     # tables exactly as the ORIGINAL version created them
        c.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY, username VARCHAR(30), email VARCHAR(120), password_hash VARCHAR(100), role VARCHAR(10), quota_bytes BIGINT, used_bytes BIGINT, vault_pin_hash VARCHAR(100), vault_failed_attempts INTEGER, vault_locked_until DATETIME, is_active BOOLEAN, created_at DATETIME)"))
        c.execute(text("CREATE TABLE files (id INTEGER PRIMARY KEY, owner_id INTEGER, original_name VARCHAR(255), storage_path VARCHAR(300), mime_type VARCHAR(100), extension VARCHAR(10), size_bytes BIGINT, sha256 VARCHAR(64), category VARCHAR(30), is_vault BOOLEAN, is_deleted BOOLEAN, deleted_at DATETIME, current_version INTEGER, created_at DATETIME, updated_at DATETIME)"))
    Base.metadata.create_all(eng)
    ensure_columns(eng)
    insp = inspect(eng)
    assert {"display_name", "avatar_path"} <= {c["name"] for c in insp.get_columns("users")}
    assert "folder_id" in {c["name"] for c in insp.get_columns("files")}
    assert {"folders", "storage_requests", "storage_bonuses"} <= set(insp.get_table_names())
    ensure_columns(eng)
