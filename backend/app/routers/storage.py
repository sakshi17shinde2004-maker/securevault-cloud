from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import client_ip, current_user
from ..models import StorageBonus, StorageRequest, User
from ..services import BONUSES, iso, log

router = APIRouter(prefix="/api/storage", tags=["storage"])


class RequestIn(BaseModel):
    requested_mb: int = Field(ge=1, le=5120)
    reason: str = Field(min_length=3, max_length=255)


def request_out(r: StorageRequest) -> dict:
    return {"id": r.id, "requested_mb": r.requested_mb, "reason": r.reason, "status": r.status,
            "granted_mb": r.granted_mb, "admin_note": r.admin_note, "created_at": iso(r.created_at),
            "decided_at": iso(r.decided_at), "unseen": r.status != "pending" and not r.user_seen}


@router.get("")
def overview(user: User = Depends(current_user), db: Session = Depends(get_db)):
    earned = {b.kind for b in db.query(StorageBonus).filter(StorageBonus.user_id == user.id)}
    reqs = (db.query(StorageRequest).filter(StorageRequest.user_id == user.id)
            .order_by(StorageRequest.id.desc()).limit(10).all())
    return {"quota_bytes": user.quota_bytes, "used_bytes": user.used_bytes,
            "bonuses": [{"kind": k, "label": label, "mb": mb, "earned": k in earned}
                        for k, (mb, label) in BONUSES.items()],
            "bonus_earned_mb": sum(BONUSES[k][0] for k in earned if k in BONUSES),
            "bonus_total_mb": sum(mb for mb, _ in BONUSES.values()),
            "requests": [request_out(r) for r in reqs]}


@router.post("/requests", status_code=201)
def create_request(body: RequestIn, request: Request, user: User = Depends(current_user),
                   db: Session = Depends(get_db)):
    if db.query(StorageRequest).filter(StorageRequest.user_id == user.id,
                                       StorageRequest.status == "pending").first():
        raise HTTPException(409, "You already have a pending request. Please wait for the admin.")
    r = StorageRequest(user_id=user.id, requested_mb=body.requested_mb, reason=body.reason.strip())
    db.add(r)
    db.flush()
    log(db, user.id, "storage_request", None, f"{body.requested_mb} MB", client_ip(request))
    db.commit()
    return request_out(r)


@router.post("/requests/seen")
def mark_seen(user: User = Depends(current_user), db: Session = Depends(get_db)):
    db.query(StorageRequest).filter(StorageRequest.user_id == user.id, StorageRequest.status != "pending",
                                    StorageRequest.user_seen.is_(False)).update({"user_seen": True})
    db.commit()
    return {"ok": True}
