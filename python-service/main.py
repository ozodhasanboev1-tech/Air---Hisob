"""AIR hisob-kitobi — Python servisi (hozircha faqat o'qish).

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


# ---------- firmalar ----------

@app.get("/firmalar")
def firmalar():
    """Barcha firmalar ro'yxati (kind='sklad' — ombor, masalan SA)."""
    return db.list_firms()


@app.get("/firmalar/{firm_id}/balans")
def balans(firm_id: str):
    """Bitta firmaning qoldig'i: yuklar − to'lovlar."""
    if firm_id not in {f["id"] for f in db.list_firms()}:
        raise HTTPException(404, "Bunday firma yo'q")
    return db.firm_balance(firm_id)


@app.get("/firmalar/{firm_id}/harakatlar")
def harakatlar(firm_id: str, dan: str = "2026-12-01", gacha: str = "2026-12-31"):
    """Yuk va to'lovlar ro'yxati (tovarlar va Telegramdagi asli bilan). Sanalar: YYYY-MM-DD."""
    return db.list_entries(firm_id, dan, gacha)


# ---------- dillerlar ----------

@app.get("/dillerlar")
def dillerlar():
    """Dillerlar va ularning 3 ta qoldig'i: $, Timson $, so'm."""
    return db.list_dealers()


@app.get("/dillerlar/{dealer_id}")
def diller(dealer_id: str):
    """Bitta diller: qoldiqlari va barcha harakatlari (har biridan keyingi qoldiq bilan)."""
    d = db.dealer_detail(dealer_id)
    if not d:
        raise HTTPException(404, "Bunday diller yo'q")
    return d


# ---------- ombor ----------

@app.get("/ombor/{firm_id}")
def ombor(firm_id: str):
    """Ombor (masalan SA): har bir tovar qoldig'i va kirim/chiqim harakatlari."""
    return db.stock(firm_id)


# ---------- rasmlar ----------

@app.get("/rasm")
def rasm(path: str):
    """Telegramdan saqlangan rasm (skrinshot) uchun 1 soatlik havola."""
    return {"url": db.photo_url(path)}
