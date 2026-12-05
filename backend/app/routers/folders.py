import re
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import client_ip, current_user
from ..models import FileRecord, Folder, User
from ..services import file_out, get_folder_owned, iso, log

router = APIRouter(prefix="/api", tags=["folders"])
MAX_DEPTH = 4
MAX_FOLDERS = 200


class FolderIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    parent_id: Optional[int] = None


class RenameIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)


def clean_name(raw: str) -> str:
    name = re.sub(r"[\x00-\x1f\x7f]", "", raw).strip()
    if not name or re.search(r"[\\/]", name) or name in (".", ".."):
        raise HTTPException(400, "Folder name is not valid (no slashes, not empty)")
    return name


def chain(db: Session, folder: Folder):
    """Folders from the top level down to `folder`."""
    items, seen = [folder], {folder.id}
    while items[0].parent_id is not None:
        parent = db.get(Folder, items[0].parent_id)
        if not parent or parent.id in seen:
            break
        seen.add(parent.id)
        items.insert(0, parent)
    return items


def _sibling_exists(db, user, parent_id, name, exclude_id=None) -> bool:
    q = db.query(Folder).filter(Folder.owner_id == user.id, Folder.parent_id == parent_id,
                                func.lower(Folder.name) == name.lower())
    if exclude_id:
        q = q.filter(Folder.id != exclude_id)
    return q.first() is not None


def _active_files(db, user):
    return db.query(FileRecord).filter(FileRecord.owner_id == user.id, FileRecord.is_deleted.is_(False),
                                       FileRecord.is_vault.is_(False))


@router.get("/browse")
def browse(folder_id: Optional[int] = None, user: User = Depends(current_user), db: Session = Depends(get_db)):
    path, current = [], None
    if folder_id is not None:
        current = get_folder_owned(db, user, folder_id)
        path = [{"id": f.id, "name": f.name} for f in chain(db, current)]
    subs = (db.query(Folder).filter(Folder.owner_id == user.id, Folder.parent_id == folder_id)
            .order_by(func.lower(Folder.name)).all())
    folders = [{"id": s.id, "name": s.name, "created_at": iso(s.created_at),
                "file_count": _active_files(db, user).filter(FileRecord.folder_id == s.id).count(),
                "folder_count": db.query(Folder).filter(Folder.parent_id == s.id).count()} for s in subs]
    files = (_active_files(db, user).filter(FileRecord.folder_id == folder_id)
             .order_by(FileRecord.created_at.desc()).all())
    return {"folder": {"id": current.id, "name": current.name} if current else None,
            "path": path, "folders": folders, "files": [file_out(f) for f in files]}


@router.get("/folders")
def all_folders(user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Flat list with full path, used by the 'Move to folder' picker."""
    rows = db.query(Folder).filter(Folder.owner_id == user.id).all()
    by_id = {f.id: f for f in rows}
    out = []
    for f in rows:
        parts, cur, guard = [], f, 0
        while cur and guard < 20:
            parts.insert(0, cur.name)
            cur = by_id.get(cur.parent_id)
            guard += 1
        out.append({"id": f.id, "name": f.name, "path": " / ".join(parts), "depth": len(parts) - 1})
    return sorted(out, key=lambda x: x["path"].lower())


@router.post("/folders", status_code=201)
def create_folder(body: FolderIn, request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    name = clean_name(body.name)
    if body.parent_id is not None:
        parent = get_folder_owned(db, user, body.parent_id)
        if len(chain(db, parent)) >= MAX_DEPTH:
            raise HTTPException(400, f"Folders can be nested up to {MAX_DEPTH} levels")
    if db.query(func.count(Folder.id)).filter(Folder.owner_id == user.id).scalar() >= MAX_FOLDERS:
        raise HTTPException(400, f"You can have at most {MAX_FOLDERS} folders")
    if _sibling_exists(db, user, body.parent_id, name):
        raise HTTPException(409, "A folder with this name already exists here")
    fd = Folder(owner_id=user.id, parent_id=body.parent_id, name=name)
    db.add(fd)
    db.flush()
    log(db, user.id, "folder_create", None, name, client_ip(request))
    db.commit()
    return {"id": fd.id, "name": fd.name, "parent_id": fd.parent_id}


@router.patch("/folders/{folder_id}")
def rename_folder(folder_id: int, body: RenameIn, request: Request, user: User = Depends(current_user),
                  db: Session = Depends(get_db)):
    fd = get_folder_owned(db, user, folder_id)
    name = clean_name(body.name)
    if _sibling_exists(db, user, fd.parent_id, name, exclude_id=fd.id):
        raise HTTPException(409, "A folder with this name already exists here")
    fd.name = name
    log(db, user.id, "folder_rename", None, name, client_ip(request))
    db.commit()
    return {"id": fd.id, "name": fd.name}


@router.delete("/folders/{folder_id}", status_code=204)
def delete_folder(folder_id: int, request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    fd = get_folder_owned(db, user, folder_id)
    if db.query(Folder).filter(Folder.parent_id == fd.id).count() or \
            _active_files(db, user).filter(FileRecord.folder_id == fd.id).count():
        raise HTTPException(400, "Folder is not empty. Move or delete its contents first.")
    # files of this folder that sit in the Recycle bin go back to the top level
    db.query(FileRecord).filter(FileRecord.folder_id == fd.id).update({"folder_id": None})
    log(db, user.id, "folder_delete", None, fd.name, client_ip(request))
    db.delete(fd)
    db.commit()
