"""Supabase bazasi bilan ishlash (hozircha faqat O'QISH).

Bot va Mini App ishlatayotgan o'sha jadvallardan o'qiymiz:
  firms          — firmalar (Air, Doctor, Timson, ...; SA esa ombor: kind='sklad')
  entries        — firmalar bilan yuklar (kind='shipment', summa `total`) va to'lovlar (kind='payment', summa `amount`)
  dealers        — dillerlar (mijozlar)
  dealer_entries — dillerlar bilan harakatlar, 3 valyutada: usd ($), tim (Timson $), uzs (so'm)
  stock_docs     — SA omboridagi kirim/chiqim (korobka)
Rasmlar Supabase Storage'dagi «originals» papkasida turadi; ularga vaqtinchalik havola olamiz.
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


def _headers() -> dict:
    headers = {"apikey": SB_KEY}
    # Eski (legacy) kalit "eyJ..." bilan boshlanadi va Authorization'da ham yuboriladi.
    # Yangi "sb_secret_..." kalitga faqat apikey sarlavhasi kifoya.
    if SB_KEY.startswith("eyJ"):
        headers["Authorization"] = f"Bearer {SB_KEY}"
    return headers


def _open(req: urllib.request.Request):
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return json.loads(res.read())
    except urllib.error.HTTPError as e:
        # Supabase nima deganini aniq ko'rsatamiz, shunda xatoni tushunish oson bo'ladi.
        raise RuntimeError(f"Supabase {e.code}: {e.read().decode(errors='replace')}") from e


def select(table: str, **params: str) -> list[dict]:
    """Jadvaldan qatorlarni oladi. Masalan: select("firms", select="id,name", order="sort").

    Supabase bir so'rovda ko'pi bilan 1000 qator beradi, shuning uchun 1000 talab bo'lib olamiz.
    """
    rows, step = [], 1000
    while True:
        query = urllib.parse.urlencode({**params, "limit": step, "offset": len(rows)})
        part = _open(urllib.request.Request(f"{SB_URL}/rest/v1/{table}?{query}", headers=_headers()))
        rows += part
        if len(part) < step:
            return rows


def photo_url(path: str) -> str:
    """Rasm uchun 1 soatlik havola (rasmlar ochiq emas, faqat shunday ko'rsatiladi)."""
    req = urllib.request.Request(
        f"{SB_URL}/storage/v1/object/sign/originals/{urllib.parse.quote(path)}",
        data=json.dumps({"expiresIn": 3600}).encode(),
        headers={**_headers(), "Content-Type": "application/json"},
        method="POST",
    )
    return f"{SB_URL}/storage/v1{_open(req)['signedURL']}"


# ---------- firmalar ----------

def list_firms() -> list[dict]:
    return select("firms", select="id,name,kind", order="sort,name")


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
    """Firmaning ikki sana oralig'idagi yuk va to'lovlari, eng yangisi tepada (tovarlar va asli bilan)."""
    return select(
        "entries",
        select="id,kind,date,note,items,total,gross,discount_pct,method,amount,sum_uzs,rate,sender,source,original",
        firm=f"eq.{firm_id}",
        order="date.desc,created_at.desc",
        **{"and": f"(date.gte.{dan},date.lte.{gacha})"},
    )


# ---------- dillerlar ----------
# Har bir diller va valyuta uchun: oxirgi «ostatka» (opening) + undan keyingi harakatlar.
# Ostatka sanasida va undan oldin bo'lgan yozuvlar ostatkaning ichida, qayta qo'shilmaydi.
# To'lov qarzni kamaytiradi (minus to'lov esa qaytarilgan pul, qarzga qo'shiladi).

VALYUTALAR = ("usd", "tim", "uzs")


def _dealer_balances(entries: list[dict]) -> dict:
    """{(diller, valyuta): qoldiq} — Mini App'dagi dlBalance bilan bir xil hisob."""
    groups: dict = {}
    for e in entries:
        groups.setdefault((e["dealer"], e["cur"]), []).append(e)
    out = {}
    for key, own in groups.items():
        openings = sorted((e for e in own if e["kind"] == "opening"), key=lambda e: e["date"])
        op = openings[-1] if openings else None
        s = float(op["amount"]) if op else 0.0
        for e in own:
            if e["kind"] == "opening" or (op and e["date"] <= op["date"]):
                continue
            a = float(e["amount"] or 0)
            s += -a if e["kind"] == "payment" else a
        out[key] = round(s, 2)
    return out


def list_dealers() -> list[dict]:
    """Dillerlar alifbo tartibida, har birining 3 ta qoldig'i bilan."""
    dealers = select("dealers", select="id,name,region,phone", order="name")
    bal = _dealer_balances(select("dealer_entries", select="dealer,cur,kind,date,amount"))
    for d in dealers:
        d["qoldiq"] = {c: bal.get((d["id"], c), 0.0) for c in VALYUTALAR}
    return dealers


def dealer_detail(dealer_id: str) -> dict:
    """Bitta diller: ma'lumoti, qoldiqlari va har bir harakatdan keyingi qoldiq bilan yozuvlari."""
    found = select("dealers", select="id,name,region,phone", id=f"eq.{dealer_id}")
    if not found:
        return {}
    d = found[0]
    rows = select("dealer_entries", select="*", dealer=f"eq.{dealer_id}", order="date.asc,created_at.asc")
    bal = _dealer_balances(rows)
    d["qoldiq"] = {c: bal.get((dealer_id, c), 0.0) for c in VALYUTALAR}
    # Har bir harakatdan keyingi qoldiq (daftardagidek), valyuta bo'yicha alohida.
    for c in VALYUTALAR:
        own = [e for e in rows if e["cur"] == c]
        openings = sorted((e for e in own if e["kind"] == "opening"), key=lambda e: e["date"])
        op = openings[-1] if openings else None
        s = float(op["amount"]) if op else 0.0
        for e in own:
            e["hisobga_kirdi"] = not (e["kind"] == "opening" or (op and e["date"] <= op["date"]))
            if e is op:
                e["keyin"] = s
            elif e["hisobga_kirdi"]:
                a = float(e["amount"] or 0)
                s = round(s + (-a if e["kind"] == "payment" else a), 2)
                e["keyin"] = s
    rows.reverse()  # eng yangisi tepada
    d["harakatlar"] = rows
    return d


# ---------- ombor (SA) ----------

def stock(firm_id: str) -> dict:
    """Ombor qoldig'i: ostatka + prixod + vozvrat − chiqim ± tuzatish (korobka).

    Ostatkadan oldingi sanadagi harakatlar ostatkaning ichida, qayta qo'shilmaydi.
    """
    docs = select("stock_docs", select="*", firm=f"eq.{firm_id}", order="date.desc,created_at.desc")
    opening = next((d for d in docs if d["kind"] == "opening"), None)
    rows: dict = {}
    for d in docs:
        if d["kind"] != "opening" and opening and d["date"] < opening["date"]:
            continue
        for i in d.get("items") or []:
            r = rows.setdefault(i["sku"], {"ostatka": 0, "chiqim": 0, "prixod": 0, "vozvrat": 0, "tuzatish": 0})
            col = {"opening": "ostatka", "out": "chiqim", "in": "prixod", "return": "vozvrat", "adjust": "tuzatish"}[d["kind"]]
            r[col] += float(i.get("qty") or 0)
    for r in rows.values():
        r["qoldi"] = r["ostatka"] + r["prixod"] + r["vozvrat"] - r["chiqim"] + r["tuzatish"]
    return {
        "ostatka_sanasi": opening["date"] if opening else None,
        "tovarlar": dict(sorted(rows.items())),
        "harakatlar": [d for d in docs if d["kind"] != "opening"],
    }
