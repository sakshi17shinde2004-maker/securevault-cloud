import os

from conftest import PASSWORD, png, up


def test_display_name_and_me(client, make_user):
    u = make_user()
    r = client.patch("/api/profile", headers=u["h"], json={"display_name": "  Sakshi Shinde  "})
    assert r.status_code == 200 and r.json()["display_name"] == "Sakshi Shinde"
    assert client.get("/api/auth/me", headers=u["h"]).json()["display_name"] == "Sakshi Shinde"
    assert client.patch("/api/profile", headers=u["h"], json={"display_name": ""}).json()["display_name"] is None
    assert client.patch("/api/profile", json={"display_name": "x"}).status_code == 401


def test_avatar_upload_replace_remove(client, make_user):
    u = make_user()
    h = u["h"]
    assert client.get("/api/profile/avatar", headers=h).status_code == 404
    img = png(3000)
    r = client.post("/api/profile/avatar", headers=h, files={"file": ("me.png", img)})
    assert r.status_code == 200 and r.json()["has_avatar"] is True
    g = client.get("/api/profile/avatar", headers=h)
    assert g.status_code == 200 and g.content == img and g.headers["content-type"] == "image/png"
    img2 = png(4000)
    assert client.post("/api/profile/avatar", headers=h, files={"file": ("me2.png", img2)}).status_code == 200
    assert client.get("/api/profile/avatar", headers=h).content == img2
    assert client.get("/api/files", headers=h).json() == []
    assert client.get("/api/auth/me", headers=h).json()["used_bytes"] == 0
    assert client.delete("/api/profile/avatar", headers=h).status_code == 204
    assert client.get("/api/profile/avatar", headers=h).status_code == 404


def test_avatar_rejects_bad_files_and_is_private(client, make_user):
    a, b = make_user(), make_user()
    ha = a["h"]
    assert client.post("/api/profile/avatar", headers=ha, files={"file": ("x.exe", b"MZ" + os.urandom(50))}).status_code == 415
    assert client.post("/api/profile/avatar", headers=ha, files={"file": ("x.png", b"not a png")}).status_code == 415
    assert client.post("/api/profile/avatar", headers=ha, files={"file": ("big.png", png(2 * 1024 * 1024 + 10))}).status_code == 413
    client.post("/api/profile/avatar", headers=ha, files={"file": ("me.png", png())})
    assert client.get("/api/profile/avatar", headers=b["h"]).status_code == 404


def test_change_password(client, make_user):
    u = make_user()
    h = u["h"]
    assert client.post("/api/profile/password", headers=h, json={"current_password": "Wrong123x", "new_password": "NewPass123"}).status_code == 400
    assert client.post("/api/profile/password", headers=h, json={"current_password": PASSWORD, "new_password": "short"}).status_code == 422
    assert client.post("/api/profile/password", headers=h, json={"current_password": PASSWORD, "new_password": PASSWORD}).status_code == 400
    assert client.post("/api/profile/password", headers=h, json={"current_password": PASSWORD, "new_password": "NewPass123"}).status_code == 200
    assert client.post("/api/auth/login", json={"username": u["name"], "password": PASSWORD}).status_code == 401
    assert client.post("/api/auth/login", json={"username": u["name"], "password": "NewPass123"}).status_code == 200
    assert client.get("/api/files", headers=h).status_code == 200
