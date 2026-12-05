from conftest import pdf, up


def mk(client, h, name, parent=None):
    return client.post("/api/folders", headers=h, json={"name": name, "parent_id": parent})


def test_create_nested_browse_and_rules(client, make_user):
    u = make_user(); h = u["h"]
    a = mk(client, h, "Work"); assert a.status_code == 201
    aid = a.json()["id"]
    assert mk(client, h, "work").status_code == 409
    assert mk(client, h, "bad/name").status_code == 400
    assert mk(client, h, "   ").status_code in (400, 422)
    mk(client, h, "Reports", aid)
    assert mk(client, h, "Work", aid).status_code == 201
    root = client.get("/api/browse", headers=h).json()
    assert [f["name"] for f in root["folders"]] == ["Work"] and root["path"] == []
    inner = client.get(f"/api/browse?folder_id={aid}", headers=h).json()
    assert [p["name"] for p in inner["path"]] == ["Work"] and len(inner["folders"]) == 2
    cur = aid
    for n in ("L2", "L3", "L4"):
        r = mk(client, h, n, cur)
        if r.status_code == 201:
            cur = r.json()["id"]
    assert mk(client, h, "TooDeep", cur).status_code == 400
    flat = client.get("/api/folders", headers=h).json()
    assert any(x["path"] == "Work / Reports" for x in flat)


def test_upload_into_folder_move_and_delete(client, make_user):
    u = make_user(); h = u["h"]
    f1 = mk(client, h, "Docs").json()["id"]
    f2 = mk(client, h, "Photos").json()["id"]
    r = up(client, h, "in.pdf", pdf(), extra={"folder_id": str(f1)})
    assert r.status_code == 201 and r.json()["folder_id"] == f1
    fid = r.json()["id"]
    assert client.get("/api/browse", headers=h).json()["files"] == []
    assert [x["id"] for x in client.get(f"/api/browse?folder_id={f1}", headers=h).json()["files"]] == [fid]
    assert any(x["id"] == fid for x in client.get("/api/files", headers=h).json())
    docs = [f for f in client.get("/api/browse", headers=h).json()["folders"] if f["id"] == f1][0]
    assert docs["file_count"] == 1
    assert client.post(f"/api/files/{fid}/move", headers=h, json={"folder_id": f2}).json()["folder_id"] == f2
    assert client.post(f"/api/files/{fid}/move", headers=h, json={"folder_id": None}).json()["folder_id"] is None
    client.post(f"/api/files/{fid}/move", headers=h, json={"folder_id": f1})
    assert client.delete(f"/api/folders/{f1}", headers=h).status_code == 400
    client.post(f"/api/files/{fid}/move", headers=h, json={"folder_id": None})
    assert client.delete(f"/api/folders/{f1}", headers=h).status_code == 204
    assert client.get(f"/api/browse?folder_id={f1}", headers=h).status_code == 404
    assert client.patch(f"/api/folders/{f2}", headers=h, json={"name": "Pictures"}).json()["name"] == "Pictures"


def test_folders_are_private_and_vault_files_have_none(client, make_user):
    a, b = make_user(), make_user()
    fa = mk(client, a["h"], "Secret plans").json()["id"]
    assert client.get(f"/api/browse?folder_id={fa}", headers=b["h"]).status_code == 404
    assert client.patch(f"/api/folders/{fa}", headers=b["h"], json={"name": "x"}).status_code == 404
    assert client.delete(f"/api/folders/{fa}", headers=b["h"]).status_code == 404
    assert up(client, b["h"], "x.pdf", pdf(), extra={"folder_id": str(fa)}).status_code == 404
    assert client.get("/api/folders", headers=b["h"]).json() == []
    h = a["h"]
    client.post("/api/vault/setup", headers=h, json={"pin": "4812"})
    tok = client.post("/api/vault/unlock", headers=h, json={"pin": "4812"}).json()["vault_token"]
    fid = up(client, h, "f.pdf", pdf(), extra={"folder_id": str(fa)}).json()["id"]
    mv = client.post(f"/api/vault/files/{fid}/move", headers={**h, "X-Vault-Token": tok}, json={"to_vault": True})
    assert mv.status_code == 200 and mv.json()["folder_id"] is None and mv.json()["is_vault"] is True
    assert client.post(f"/api/files/{fid}/move", headers={**h, "X-Vault-Token": tok}, json={"folder_id": fa}).status_code == 400


def test_trashed_file_returns_to_top_level_when_folder_deleted(client, make_user):
    u = make_user(); h = u["h"]
    fd = mk(client, h, "Temp").json()["id"]
    fid = up(client, h, "t.pdf", pdf(), extra={"folder_id": str(fd)}).json()["id"]
    client.delete(f"/api/files/{fid}", headers=h)
    assert client.delete(f"/api/folders/{fd}", headers=h).status_code == 204
    assert client.post(f"/api/trash/{fid}/restore", headers=h).json()["folder_id"] is None
