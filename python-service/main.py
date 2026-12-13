"""AIR hisob-kitobi — Python servisi (1-qadam: faqat o'qish).

Ishga tushirish:  uvicorn main:app --reload
Keyin brauzerda:  http://127.0.0.1:8000/docs  (FastAPI o'zi chiroyli sahifa yasab beradi)
"""

from fastapi import FastAPI, HTTPException

import db

app = FastAPI(title="AIR hisob-kitobi servisi")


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
