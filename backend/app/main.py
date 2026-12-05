import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from sqlalchemy import inspect, text

from .config import settings
from .database import Base, SessionLocal, engine
from .models import User
from .routers import admin, auth, files, folders, profile, share, storage, vault
from .security import hash_password

logger = logging.getLogger("securevault")


def ensure_columns(eng=engine):
    """Adds new columns to tables created by an older version (simple auto-migration)."""
    insp = inspect(eng)
    ucols = {c["name"] for c in insp.get_columns("users")}
    fcols = {c["name"] for c in insp.get_columns("files")}
    with eng.begin() as conn:
        if "display_name" not in ucols:
            conn.execute(text("ALTER TABLE users ADD COLUMN display_name VARCHAR(60) NULL"))
        if "avatar_path" not in ucols:
            conn.execute(text("ALTER TABLE users ADD COLUMN avatar_path VARCHAR(300) NULL"))
        if "folder_id" not in fcols:
            conn.execute(text("ALTER TABLE files ADD COLUMN folder_id INTEGER NULL"))
            if eng.dialect.name == "mysql":
                conn.execute(text("ALTER TABLE files ADD CONSTRAINT fk_files_folder "
                                  "FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE SET NULL"))


def seed_admin():
    if not (settings.ADMIN_USERNAME and settings.ADMIN_EMAIL and settings.ADMIN_PASSWORD):
        logger.warning("ADMIN_* not set in .env - no admin account created")
        return
    with SessionLocal() as db:
        if db.query(User).filter(User.role == "ADMIN").first():
            return
        db.add(User(username=settings.ADMIN_USERNAME, email=settings.ADMIN_EMAIL.lower(),
                    password_hash=hash_password(settings.ADMIN_PASSWORD), role="ADMIN",
                    quota_bytes=settings.DEFAULT_QUOTA))
        db.commit()
        logger.warning("Admin account '%s' created", settings.ADMIN_USERNAME)


@asynccontextmanager
async def lifespan(app: FastAPI):
    Base.metadata.create_all(engine)     # creates missing tables (incl. new ones)
    ensure_columns()                     # adds missing columns to old tables
    seed_admin()
    yield


app = FastAPI(title=settings.APP_NAME, lifespan=lifespan)


@app.middleware("http")
async def security_headers(request, call_next):
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    return response


@app.get("/api/health")
def health():
    return {"status": "ok", "storage": settings.STORAGE_BACKEND}


for r in (auth.router, profile.router, folders.router, storage.router, files.router,
          share.router, vault.router, admin.router):
    app.include_router(r)

# Frontend is served last so /api/* routes always win
app.mount("/", StaticFiles(directory=settings.FRONTEND_DIR, html=True), name="frontend")
