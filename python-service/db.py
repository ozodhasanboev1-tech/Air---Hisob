"""Supabase bazasi bilan ishlash (hozircha faqat O'QISH).

Bot va Mini App ishlatayotgan o'sha jadvallardan o'qiymiz:
  firms   — firmalar (Air, Doctor, Timson, ...)
  entries — yuklar (kind='shipment', summasi `total`) va to'lovlar (kind='payment', summasi `amount`)

Supabase har bir jadvalni REST manzil sifatida beradi: {SUPABASE_URL}/rest/v1/<jadval>?...
Shuning uchun Python'ning o'zidagi `urllib` yetarli, qo'shimcha kutubxona kerak emas.
"""

import json
import os
import urllib.error
import urllib.parse
import urllib.request

from dotenv import load_dotenv

load_dotenv()  # .env faylidagi qiymatlarni o'qiydi

# .strip() — nusxalashda tushib qolgan probel va qo'shtirnoqlarni olib tashlaydi.
SB_URL = os.environ["SUPABASE_URL"].strip().strip('"').rstrip("/")
SB_KEY = os.environ["SUPABASE_SERVICE_KEY"].strip().strip('"')

# Ishga tushganda qaysi kalit o'qilganini qisman ko'rsatamiz (to'liq kalit hech qachon chiqarilmaydi).
print(f"Supabase: {SB_URL} | kalit: {SB_KEY[:12]}... ({len(SB_KEY)} belgi)")


def select(table: str, **params: str) -> list[dict]:
    """Jadvaldan qatorlarni oladi. Masalan: select("firms", select="id,name", order="sort")"""
    query = urllib.parse.urlencode(params)
    headers = {"apikey": SB_KEY}
    # Eski (legacy) kalit "eyJ..." bilan boshlanadi va Authorization'da ham yuboriladi.
    # Yangi "sb_secret_..." kalitga faqat apikey sarlavhasi kifoya.
    if SB_KEY.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {SB_KEY}"
    req = urllib.request.Request(f"{SB_URL}/rest/v1/{table}?{query}", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            return json.loads(res.read())
    except urllib.error.HTTPError as e:
        # Supabase nima deganini aniq ko'rsatamiz, shunda xatoni tushunish oson bo'ladi.
        raise RuntimeError(f"Supabase {e.code}: {e.read().decode(errors='replace')}") from e


def list_firms() -> list[dict]:
    return select("firms", select="id,name", order="sort,name")


def firm_balance(firm_id: str) -> dict:
    """Qoldiq = barcha yuklar summasi − barcha to'lovlar summasi (dollarda).

    Minus to'lov (pul qaytdi) ayirilganda o'zi qo'shilib ketadi, Mini App'dagi qoida bilan bir xil.
    """
    rows = select("entries", select="kind,total,amount", firm=f"eq.{firm_id}")
    shipped = sum(float(r["total"] or 0) for r in rows if r["kind"] == "shipment")
    paid = sum(float(r["amount"] or 0) for r in rows if r["kind"] == "payment")
    return {
        "firm": firm_id,
        "yuklar": round(shipped, 2),
        "tolovlar": round(paid, 2),
        "qoldiq": round(shipped - paid, 2),
        "yozuvlar_soni": len(rows),
    }
def list_entries(firm_id: str, dan: str, gacha: str) -> list[dict]:
    """Firmaning ikki sana oralig'idagi yuk va to'lovlari, eng yangisi tepada."""
    return select(
        "entries",
        select="id,kind,date,note,total,method,amount,sender",
        firm=f"eq.{firm_id}",
        order="date.desc,created_at.desc",
        **{"and": f"(date.gte.{dan},date.lte.{gacha})"},
    )