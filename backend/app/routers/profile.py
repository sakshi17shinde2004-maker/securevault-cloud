import re
import uuid

from fastapi import APIRouter, Depends, File, HTTPException, Request, Response, UploadFile
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import client_ip, current_user
from ..models import User
from ..security import hash_password, verify_password
from ..services import grant_bonus, log, user_out
from ..storage import get_storage

router = APIRouter(prefix="/api/profile", tags=["profile"])
AVATAR_MAX = 2 * 1024 * 1024
AVATAR_TYPES = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
                "gif": "image/gif", "webp": "image/webp"}


def _looks_like(ext: str, data: bytes) -> bool:
    if ext == "png":
        return data.startswith(b"\x89PNG\r\n\x1a\n")
    if ext in ("jpg", "jpeg"):
        return data.startswith(b"\xff\xd8\xff")
    if ext == "gif":
        return data.startswith((b"GIF87a", b"GIF89a"))
    if ext == "webp":
        return data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    return False


class ProfileIn(BaseModel):
    display_name: str = Field(max_length=60)


class PasswordIn(BaseModel):
    current_password: str = Field(min_length=1, max_length=200)
    new_password: str = Field(min_length=8, max_length=72)

    @field_validator("new_password")
    @classmethod
    def strong(cls, v: str):
        if not re.search(r"[A-Za-z]", v) or not re.search(r"\d", v):
            raise ValueError("Password must contain at least one letter and one digit")
        return v


@router.patch("")
def update_profile(body: ProfileIn, request: Request, user: User = Depends(current_user),
                   db: Session = Depends(get_db)):
    name = re.sub(r"[\x00-\x1f\x7f]", "", body.display_name).strip()
    user.display_name = name or None
    log(db, user.id, "profile_update", None, "display name", client_ip(request))
    db.commit()
    return user_out(user)


@router.post("/avatar")
def set_avatar(request: Request, file: UploadFile = File(...), user: User = Depends(current_user),
               db: Session = Depends(get_db)):
    data = file.file.read(AVATAR_MAX + 1)
    name = (file.filename or "").rsplit(".", 1)
    ext = name[1].lower() if len(name) == 2 else ""
    if ext not in AVATAR_TYPES:
        raise HTTPException(415, "Profile photo must be PNG, JPG, GIF or WEBP")
    if not data:
        raise HTTPException(400, "Empty file")
    if len(data) > AVATAR_MAX:
        raise HTTPException(413, "Profile photo must be smaller than 2 MB")
    if not _looks_like(ext, data):
        raise HTTPException(415, "File content does not match its extension")
    storage = get_storage()
    key = f"avatars/{user.id}/{uuid.uuid4().hex}.{ext}"
    storage.save(key, data, AVATAR_TYPES[ext])
    old, user.avatar_path = user.avatar_path, key
    log(db, user.id, "avatar_update", None, "", client_ip(request))
    grant_bonus(db, user, "profile_photo", client_ip(request))
    db.commit()
    if old:
        try:
            storage.delete(old)
        except Exception:
            pass
    return user_out(user)


@router.get("/avatar")
def get_avatar(user: User = Depends(current_user)):
    if not user.avatar_path:
        raise HTTPException(404, "No profile photo")
    ext = user.avatar_path.rsplit(".", 1)[-1]
    try:
        data = get_storage().read(user.avatar_path)
    except Exception:
        raise HTTPException(404, "No profile photo")
    return Response(content=data, media_type=AVATAR_TYPES.get(ext, "application/octet-stream"),
                    headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-cache"})


@router.delete("/avatar", status_code=204)
def remove_avatar(request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    old, user.avatar_path = user.avatar_path, None
    log(db, user.id, "avatar_remove", None, "", client_ip(request))
    db.commit()
    if old:
        try:
            get_storage().delete(old)
        except Exception:
            pass


@router.post("/password")
def change_password(body: PasswordIn, request: Request, user: User = Depends(current_user),
                    db: Session = Depends(get_db)):
    # 400 (not 401) on purpose: a wrong current password must not sign the user out
    if not verify_password(body.current_password, user.password_hash):
        raise HTTPException(400, "Current password is incorrect")
    if body.current_password == body.new_password:
        raise HTTPException(400, "New password must be different from the current one")
    user.password_hash = hash_password(body.new_password)
    log(db, user.id, "password_change", None, "", client_ip(request))
    db.commit()
    return {"changed": True}
