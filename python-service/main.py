"""AIR hisob-kitobi — Python servisi.

Ishga tushirish:  python -m uvicorn main:app --reload
Keyin brauzerda:  http://127.0.0.1:8000/docs
"""

import os

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse

import db


def tokenni_tekshir(request: Request, x_token: str = Header(default="")):
    """Har bir so'rovdan oldin ishlaydi: token noto'g'ri bo'lsa, 401 qaytaradi.

    Faqat "/" ochiq: hosting (Render) servis tirikligini shu manzil orqali tekshiradi.
    """
    if request.url.path == "/":
        return
    if x_token != os.environ["APP_TOKEN"]:
        raise HTTPException(401, "Token noto'g'ri")


app = FastAPI(title="AIR hisob-kitobi servisi", dependencies=[Depends(tokenni_tekshir)])


@app.exception_handler(Exception)
def xato(request: Request, exc: Exception):
    """Kutilmagan xato bo'lsa, sababini ko'rsatadi (faqat o'rganish vaqtida)."""
    return JSONResponse(status_code=500, content={"xato": f"{type(exc).__name__}: {exc}"})


@app.get("/")
def salom():
    return {"xabar": "Servis ishlayapti"}


@app.get("/firmalar")
def firmalar():
    """Barcha firmalar ro'yxati."""
    return db.list_firms()


@app.get("/firmalar/{firm_id}/balans")
def balans(firm_id: str):
    """Bitta firmaning qoldig'i: yuklar − to'lovlar."""
    if firm_id not in {f["id"] for f in db.list_firms()}:
        raise HTTPException(404, "Bunday firma yo'q")
    return db.firm_balance(firm_id)


@app.get("/firmalar/{firm_id}/harakatlar")
def harakatlar(firm_id: str, dan: str = "2026-12-01", gacha: str = "2026-12-31"):
    """Yuk va to'lovlar ro'yxati. Sanalar: YYYY-MM-DD."""
    return db.list_entries(firm_id, dan, gacha)