from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import case, func
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import client_ip, require_admin
from ..models import ActivityLog, FileRecord, StorageRequest, User, utcnow
from ..services import iso, log, user_out

router = APIRouter(prefix="/api/admin", tags=["admin"], dependencies=[Depends(require_admin)])


class UserPatch(BaseModel):
    quota_mb: Optional[int] = Field(None, ge=1, le=102400)    # sets the user's TOTAL quota
    is_active: Optional[bool] = None


class DecisionIn(BaseModel):
    granted_mb: Optional[int] = Field(None, ge=1, le=102400)
    note: Optional[str] = Field(None, max_length=255)


@router.get("/stats")
def stats(db: Session = Depends(get_db)):
    return {"users": db.query(func.count(User.id)).scalar(),
            "files": db.query(func.count(FileRecord.id)).filter(FileRecord.is_deleted.is_(False)).scalar(),
            "used_bytes": int(db.query(func.coalesce(func.sum(User.used_bytes), 0)).scalar()),
            "log_entries": db.query(func.count(ActivityLog.id)).scalar(),
            "pending_requests": db.query(func.count(StorageRequest.id))
                                  .filter(StorageRequest.status == "pending").scalar()}


@router.get("/users")
def users(db: Session = Depends(get_db)):
    counts = dict(db.query(FileRecord.owner_id, func.count(FileRecord.id))
                  .filter(FileRecord.is_deleted.is_(False)).group_by(FileRecord.owner_id).all())
    return [{**user_out(u), "file_count": counts.get(u.id, 0)} for u in db.query(User).order_by(User.id)]


@router.patch("/users/{user_id}")
def patch_user(user_id: int, body: UserPatch, request: Request, admin: User = Depends(require_admin),
               db: Session = Depends(get_db)):
    u = db.get(User, user_id)
    if not u:
        raise HTTPException(404, "User not found")
    if body.is_active is False and u.id == admin.id:
        raise HTTPException(400, "You cannot disable your own account")
    if body.quota_mb is not None:
        u.quota_bytes = body.quota_mb * 1024 * 1024
    if body.is_active is not None:
        u.is_active = body.is_active
    log(db, admin.id, "admin_update_user", None, f"user #{u.id}", client_ip(request))
    db.commit()
    return user_out(u)


@router.get("/logs")
def logs(limit: int = 200, db: Session = Depends(get_db)):
    rows = (db.query(ActivityLog, User.username).outerjoin(User, User.id == ActivityLog.user_id)
            .order_by(ActivityLog.id.desc()).limit(min(max(limit, 1), 1000)).all())
    return [{"id": r.id, "user": name, "action": r.action, "file_id": r.file_id, "detail": r.detail,
             "ip": r.ip_address, "created_at": iso(r.created_at)} for r, name in rows]


@router.get("/storage-requests")
def storage_requests(db: Session = Depends(get_db)):
    rows = (db.query(StorageRequest, User.username).join(User, User.id == StorageRequest.user_id)
            .order_by(case((StorageRequest.status == "pending", 0), else_=1), StorageRequest.id.desc())
            .limit(50).all())
    return [{"id": r.id, "username": name, "requested_mb": r.requested_mb, "reason": r.reason,
             "status": r.status, "granted_mb": r.granted_mb, "admin_note": r.admin_note,
             "created_at": iso(r.created_at)} for r, name in rows]


def _decide(db, rid, admin, request, body, approve):
    r = db.get(StorageRequest, rid)
    if not r:
        raise HTTPException(404, "Request not found")
    if r.status != "pending":
        raise HTTPException(409, "This request was already decided")
    body = body or DecisionIn()
    user = db.get(User, r.user_id)
    if approve:
        granted = body.granted_mb or r.requested_mb
        user.quota_bytes += granted * 1024 * 1024
        r.status, r.granted_mb = "approved", granted
    else:
        r.status = "rejected"
    r.admin_note = (body.note or "").strip() or None
    r.decided_by, r.decided_at = admin.id, utcnow()
    log(db, admin.id, "admin_storage_approve" if approve else "admin_storage_reject", None,
        f"request #{r.id} user #{user.id}" + (f" +{r.granted_mb} MB" if approve else ""), client_ip(request))
    db.commit()
    return {"id": r.id, "status": r.status, "granted_mb": r.granted_mb}


@router.post("/storage-requests/{rid}/approve")
def approve_request(rid: int, request: Request, body: Optional[DecisionIn] = None,
                    admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    return _decide(db, rid, admin, request, body, True)


@router.post("/storage-requests/{rid}/reject")
def reject_request(rid: int, request: Request, body: Optional[DecisionIn] = None,
                   admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    return _decide(db, rid, admin, request, body, False)
