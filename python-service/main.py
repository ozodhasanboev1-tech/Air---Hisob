"""AIR hisob-kitobi — Python servisi (1-qadam: faqat o'qish).

Ishga tushirish:  uvicorn main:app --reload
Keyin brauzerda:  http://127.0.0.1:8000/docs  (FastAPI o'zi chiroyli sahifa yasab beradi)
"""

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

import db

app = FastAPI(title="AIR hisob-kitobi servisi")


@app.exception_handler(Exception)
def xato(request: Request, exc: Exception):
    """Kutilmagan xato bo'lsa, "Internal Server Error" o'rniga sababini ko'rsatadi (faqat o'rganish vaqtida)."""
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