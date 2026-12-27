"""AIR hisob-kitobi — ilova (Flet). Hozircha kompyuterda, keyin telefonga o'tadi.

Bo'limlar (pastdagi menyu):
  Firmalar — qoldiqlar -> firma -> oyma-oy harakatlar -> yuk/to'lov tafsiloti (tovarlar, Telegramdagi asli, rasm)
  Dillerlar — 3 ta qoldiq -> diller daftari -> harakat tafsiloti (asli, javoblar, rasmlar)
  Ombor — SA tovar qoldiqlari va kirim/chiqim harakatlari

Ilova bazaga to'g'ridan-to'g'ri emas, bizning Python servisimizga (python-service) murojaat qiladi.
Ishga tushirish:  python main.py   (servis boshqa terminalda ishlab turishi kerak)
"""

import json
import os
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import flet as ft
from dotenv import load_dotenv

# Tokenni servisning .env faylidan olamiz (vaqtincha; telefonda kirish oynasi bo'ladi).
load_dotenv(Path(__file__).parent.parent / "python-service" / ".env")
SERVIS = "http://127.0.0.1:8000"
TOKEN = os.environ.get("APP_TOKEN", "")
TOSHKENT = timezone(timedelta(hours=5))

OYLAR = ["", "Yanvar", "Fevral", "Mart", "Aprel", "May", "Iyun",
         "Iyul", "Avgust", "Sentabr", "Oktabr", "Noyabr", "Dekabr"]
VALYUTA = {"usd": "$", "tim": "$ Timson", "uzs": "so'm"}
QIZIL, YASHIL, KULRANG, SARIQ = ft.Colors.RED_300, ft.Colors.GREEN_400, ft.Colors.GREY_500, ft.Colors.AMBER_300


# ---------- yordamchilar ----------

def sorov(yol: str):
    """Servisdan ma'lumot oladi. Masalan: sorov("/firmalar")"""
    req = urllib.request.Request(SERVIS + yol, headers={"X-Token": TOKEN})
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.loads(res.read())


def son(x) -> str:
    """12345.6 -> "12 345.6" (butun bo'lsa, kasrsiz)"""
    x = float(x or 0)
    s = f"{x:,.0f}" if x == int(x) else f"{x:,.2f}"
    return s.replace(",", " ")


def pul(x, cur: str = "usd") -> str:
    x = float(x or 0)
    if cur == "uzs":
        return son(round(x)) + " so'm"
    return f"{x:,.2f}".replace(",", " ") + " " + VALYUTA.get(cur, "$")


def sana(d: str) -> str:
    """"2026-12-24" -> "24.12.2026" """
    return f"{d[8:10]}.{d[5:7]}.{d[0:4]}" if d else ""


def vaqt(ms) -> str:
    """Telegram vaqti (millisekund) -> "24.12.26 14:05" (Toshkent vaqti)"""
    if not ms:
        return ""
    return datetime.fromtimestamp(ms / 1000, TOSHKENT).strftime("%d.%m.%y %H:%M")


def oy_boshi(d: date) -> date:
    return d.replace(day=1)


def oldingi_oy(d: date) -> date:
    """Berilgan oydan oldingi oyning 1-kuni."""
    return (oy_boshi(d) - timedelta(days=1)).replace(day=1)


def oy_oxiri(d: date) -> date:
    """Berilgan oyning oxirgi kuni."""
    keyingi = (d.replace(day=28) + timedelta(days=4)).replace(day=1)
    return keyingi - timedelta(days=1)


def matn(t, **kw) -> ft.Text:
    return ft.Text(str(t), **kw)


def sarlavha(t: str) -> ft.Text:
    return ft.Text(t, size=16, weight=ft.FontWeight.BOLD)


def chip(yozuv: str, faol: bool, bosilsa) -> ft.Container:
    """Tanlanadigan kichik tugma (masalan valyuta: $ / Timson / so'm)."""
    return ft.Container(
        content=ft.Text(yozuv, color=ft.Colors.BLACK if faol else None),
        bgcolor=ft.Colors.AMBER_300 if faol else ft.Colors.BLUE_GREY_800,
        padding=8,
        border_radius=16,
        on_click=bosilsa,
    )


def jadval(qatorlar: list[list], enlar: list[int]) -> ft.Column:
    """Oddiy jadval: birinchi qator sarlavha. enlar — har bir ustun kengligi."""
    out = []
    for n, q in enumerate(qatorlar):
        out.append(ft.Row([
            ft.Container(ft.Text(str(v), weight=ft.FontWeight.BOLD if n == 0 else None,
                                 color=KULRANG if n == 0 else None, size=13), width=w)
            for v, w in zip(q, enlar)
        ], spacing=4))
    return ft.Column(out, spacing=4)


# ---------- ilova ----------

def main(page: ft.Page):
    page.title = "AIR hisob"
    page.window.width = 440   # kompyuterda telefon o'lchamidagi oyna
    page.window.height = 820
    page.padding = 12
    page.theme_mode = ft.ThemeMode.DARK

    def ekran(*boshqaruvlar):
        """Ekranni tozalab, yangi narsalarni chizadi. Oxirgisi odatda aylanadigan ro'yxat."""
        page.controls.clear()
        page.add(*boshqaruvlar)
        page.update()

    def tepa(nom: str, orqaga=None, ong=None) -> ft.Row:
        """Ekran tepasi: ← tugma (bo'lsa), nom, o'ngda qo'shimcha narsa."""
        q = []
        if orqaga:
            q.append(ft.IconButton(icon=ft.Icons.ARROW_BACK, tooltip="Orqaga", on_click=lambda e: orqaga()))
        q.append(ft.Text(nom, size=22, weight=ft.FontWeight.BOLD, expand=True))
        if ong:
            q.append(ong)
        return ft.Row(q)

    def xato_ekrani(x: Exception, orqaga=None):
        ekran(tepa("Xato", orqaga), ft.Text(f"{x}", color=QIZIL),
              ft.Text("Servis ishlab turganini tekshiring (1-terminal).", color=KULRANG))

    # ---------- «Asli»: Telegramdagi xabar, rasm, tahrirlar va javoblar ----------

    def rasm_bloki(path: str) -> ft.Control:
        """«📷 Rasmni ochish» tugmasi; bosilganda rasm shu yerda ochiladi."""
        joy = ft.Column()

        def och(e):
            joy.controls = [ft.Text("Yuklanmoqda...", color=KULRANG)]
            page.update()
            try:
                url = sorov("/rasm?path=" + urllib.parse.quote(path))["url"]
                joy.controls = [ft.Image(src=url, width=400)]
            except Exception as x:
                joy.controls = [ft.Text(f"Rasm ochilmadi: {x}", color=QIZIL)]
            page.update()

        joy.controls = [ft.Container(ft.Text("📷 Rasmni ochish"), bgcolor=ft.Colors.BLUE_GREY_800,
                                     padding=10, border_radius=8, on_click=och)]
        return joy

    def xabar(m: dict, iqtibos: dict | None = None) -> ft.Container:
        """Bitta Telegram xabari (Telegramdagidek ko'rinishda)."""
        q = []
        if iqtibos:
            q.append(ft.Text("↪ " + (iqtibos.get("from") or "") + ": " +
                             str(iqtibos.get("text") or ("📷 Rasm" if iqtibos.get("photo") else ""))[:80],
                             size=12, color=KULRANG, italic=True))
        q.append(ft.Text(m.get("from") or "Noma'lum", weight=ft.FontWeight.BOLD, color=ft.Colors.LIGHT_BLUE_200))
        if m.get("photo"):
            q.append(rasm_bloki(m["photo"]))
        if m.get("text"):
            q.append(ft.Text(m["text"], selectable=True))
        izoh = []
        if m.get("editedAt"):
            izoh.append(f"tahrirlangan {vaqt(m['editedAt'])}")
        if m.get("deletedAt"):
            izoh.append(f"🗑 Telegramdan o'chirilgan ({vaqt(m['deletedAt'])} da sezildi)")
        izoh.append(vaqt(m.get("at")))
        q.append(ft.Text(" · ".join(i for i in izoh if i), size=11, color=KULRANG))
        return ft.Container(ft.Column(q, spacing=4), bgcolor=ft.Colors.BLUE_GREY_900, padding=10, border_radius=10)

    def asli_bloki(o: dict | None) -> list:
        if not o or not (o.get("text") or o.get("photo")):
            return [ft.Text("Telegramdagi asli saqlanmagan (qo'lda kiritilgan).", color=KULRANG)]
        out = [sarlavha("Telegramdagi asli"), xabar(o)]
        for h in o.get("history") or []:
            out.append(ft.Container(ft.Column([
                ft.Text(f"Oldingi matn ({vaqt(h.get('at'))}):", size=12, color=SARIQ),
                ft.Text(h.get("text") or "", selectable=True, size=13),
            ]), padding=8, border_radius=8, bgcolor=ft.Colors.BROWN_900))
        replies = o.get("replies") or []
        if replies:
            out.append(sarlavha(f"Javoblar ({len(replies)})"))
            out += [xabar(r, o) for r in replies]
        return out

    # ========== 1. FIRMALAR ==========

    def firmalar_ekrani():
        royxat = ft.Column(spacing=8, scroll=ft.ScrollMode.AUTO, expand=True)
        holat = ft.Text("Yuklanmoqda...", color=KULRANG)
        ekran(tepa("Firmalar", ong=ft.IconButton(icon=ft.Icons.REFRESH, tooltip="Yangilash",
                                                 on_click=lambda e: firmalar_ekrani())), holat, royxat)
        try:
            for f in sorov("/firmalar"):
                if f.get("kind") == "sklad":
                    continue  # SA — «Ombor» bo'limida
                b = sorov(f"/firmalar/{f['id']}/balans")
                q = b["qoldiq"]
                royxat.controls.append(ft.Card(content=ft.ListTile(
                    title=ft.Text(f["name"], weight=ft.FontWeight.BOLD),
                    subtitle=ft.Text(f"{b['yozuvlar_soni']} ta yozuv"),
                    trailing=ft.Text(pul(q), size=16, weight=ft.FontWeight.BOLD, color=QIZIL if q > 0 else YASHIL),
                    on_click=lambda e, f=f, q=q: firma_ekrani(f, q, date.today()),
                )))
            holat.value = "Qoldiq = yuklar − to'lovlar. Qizil: biz qarzmiz. Firmani bosing."
        except Exception as x:
            holat.value = f"Xato: {x}"
        page.update()

    def firma_ekrani(firma: dict, qoldiq: float, oy: date):
        royxat = ft.Column(spacing=6, scroll=ft.ScrollMode.AUTO, expand=True)
        jami = ft.Text("Yuklanmoqda...", color=KULRANG)
        ekran(
            tepa(firma["name"], firmalar_ekrani,
                 ft.Text(pul(qoldiq), size=16, weight=ft.FontWeight.BOLD, color=QIZIL if qoldiq > 0 else YASHIL)),
            ft.Row([
                ft.IconButton(icon=ft.Icons.CHEVRON_LEFT, tooltip="Oldingi oy",
                              on_click=lambda e: firma_ekrani(firma, qoldiq, oldingi_oy(oy))),
                ft.Text(f"{OYLAR[oy.month]} {oy.year}", size=16),
                ft.IconButton(icon=ft.Icons.CHEVRON_RIGHT, tooltip="Keyingi oy",
                              on_click=lambda e: firma_ekrani(firma, qoldiq, oy_oxiri(oy) + timedelta(days=1))),
            ], alignment=ft.MainAxisAlignment.CENTER),
            jami, royxat,
        )
        try:
            rows = sorov(f"/firmalar/{firma['id']}/harakatlar?dan={oy_boshi(oy)}&gacha={oy_oxiri(oy)}")
            for e in rows:
                if e["kind"] == "shipment":
                    turi, summa, rang, belgi = f"Yuk ({len(e.get('items') or [])} xil)", e["total"], QIZIL, ft.Icons.LOCAL_SHIPPING
                else:
                    turi = "Perech." if e["method"] == "perechisleniya" else "Naqd"
                    summa, rang, belgi = e["amount"], YASHIL, ft.Icons.PAYMENTS
                o = e.get("original") or {}
                belgilar = ("📷" if o.get("photo") else "") + ("✏️" if o.get("editedAt") else "") + ("🗑" if o.get("deletedAt") else "")
                kim = f" · {e['sender']}" if e.get("sender") else ""
                royxat.controls.append(ft.Card(content=ft.ListTile(
                    leading=ft.Icon(belgi, color=rang),
                    title=ft.Text(f"{e['date'][8:10]}.{e['date'][5:7]}  {turi}{kim} {belgilar}"),
                    subtitle=ft.Text(e["note"]) if e.get("note") else None,
                    trailing=ft.Text(pul(summa), size=15, weight=ft.FontWeight.BOLD, color=rang),
                    on_click=lambda ev, e=e: yozuv_ekrani(e, firma, lambda: firma_ekrani(firma, qoldiq, oy)),
                )))
            yuk = sum(e["total"] for e in rows if e["kind"] == "shipment")
            tolov = sum(e["amount"] for e in rows if e["kind"] == "payment")
            jami.value = f"Shu oyda: yuk {pul(yuk)} · to'lov {pul(tolov)}" if rows else "Bu oyda harakat yo'q."
        except Exception as x:
            jami.value = f"Xato: {x}"
        page.update()

    def yozuv_ekrani(e: dict, firma: dict, orqaga):
        """Bitta yuk yoki to'lovning hamma tafsiloti."""
        q = [matn(f"{sana(e['date'])} · {firma['name']}" + (f" · {e['sender']}" if e.get("sender") else ""), color=KULRANG)]
        if e.get("note"):
            q.append(matn(e["note"], size=15))
        if e["kind"] == "shipment":
            items = e.get("items") or []
            if items:
                q.append(sarlavha("Tovarlar"))
                q.append(jadval(
                    [["Tovar", "Soni", "Narxi", "Summa"]] +
                    [[i["name"], son(i["qty"]), son(i["price"]), son(round(i["qty"] * i["price"], 2))] for i in items],
                    [150, 60, 70, 90],
                ))
            if e.get("discount_pct"):
                q.append(matn(f"Jami: {pul(e.get('gross'))} − {son(e['discount_pct'])}% chegirma", color=KULRANG))
            q.append(matn(f"Yuk summasi: {pul(e['total'])}", size=18, weight=ft.FontWeight.BOLD, color=QIZIL))
        else:
            turi = "Perechisleniya" if e["method"] == "perechisleniya" else "Naqd"
            q.append(matn(f"{turi}: {pul(e['amount'])}", size=18, weight=ft.FontWeight.BOLD, color=YASHIL))
            if float(e["amount"] or 0) < 0:
                q.append(matn("Minus to'lov = pul qaytdi, qoldiqqa qo'shiladi.", color=SARIQ))
            if e.get("sum_uzs"):
                q.append(matn(f"{son(e['sum_uzs'])} so'm, kurs {son(e.get('rate'))}", color=KULRANG))
        q.append(ft.Divider())
        q += asli_bloki(e.get("original"))
        nom = "Yuk" if e["kind"] == "shipment" else "To'lov"
        ekran(tepa(nom, orqaga), ft.Column(q, spacing=8, scroll=ft.ScrollMode.AUTO, expand=True))

    # ========== 2. DILLERLAR ==========

    dillerlar_kesh: list = []

    def dillerlar_ekrani(qidiruv: str = ""):
        royxat = ft.Column(spacing=6, scroll=ft.ScrollMode.AUTO, expand=True)
        jami = ft.Text("Yuklanmoqda...", color=KULRANG)

        def chiz(filtr: str):
            royxat.controls.clear()
            f = filtr.lower().strip()
            for d in dillerlar_kesh:
                if f and f not in (d["name"] + " " + (d.get("region") or "")).lower():
                    continue
                qoldiqlar = [ft.Text(pul(v, c), color=QIZIL if v > 0 else YASHIL, size=13)
                             for c, v in d["qoldiq"].items() if v]
                royxat.controls.append(ft.Card(content=ft.ListTile(
                    title=ft.Text(d["name"], weight=ft.FontWeight.BOLD),
                    subtitle=ft.Column(qoldiqlar, spacing=0) if qoldiqlar else ft.Text("qarz yo'q", color=KULRANG),
                    on_click=lambda e, d=d: diller_ekrani(d["id"], "usd"),
                )))
            page.update()

        izla = ft.TextField(label="Qidirish (ism yoki viloyat)", value=qidiruv, on_change=lambda e: chiz(e.control.value))
        ekran(tepa("Dillerlar", ong=ft.IconButton(icon=ft.Icons.REFRESH, tooltip="Yangilash",
                                                  on_click=lambda e: (dillerlar_kesh.clear(), dillerlar_ekrani()))),
              izla, jami, royxat)
        try:
            if not dillerlar_kesh:
                dillerlar_kesh.extend(sorov("/dillerlar"))
            t = {c: sum(d["qoldiq"][c] for d in dillerlar_kesh) for c in VALYUTA}
            jami.value = (f"{len(dillerlar_kesh)} diller · jami qarz: {pul(t['usd'])} · "
                          f"{pul(t['tim'], 'tim')} · {pul(t['uzs'], 'uzs')}")
            chiz(qidiruv)
        except Exception as x:
            jami.value = f"Xato: {x}"
            page.update()

    TUR = {"opening": ("OSTATKA", KULRANG), "shipment": ("YUK", QIZIL), "payment": ("TO'LOV", YASHIL),
           "adjust": ("TUZATISH", SARIQ)}

    def diller_ekrani(dealer_id: str, cur: str):
        try:
            d = sorov(f"/dillerlar/{urllib.parse.quote(dealer_id)}")
        except Exception as x:
            return xato_ekrani(x, dillerlar_ekrani)
        royxat = ft.Column(spacing=6, scroll=ft.ScrollMode.AUTO, expand=True)
        for e in d["harakatlar"]:
            if e["cur"] != cur:
                continue
            nom, rang = TUR.get(e["kind"], (e["kind"], None))
            if e["kind"] == "payment":
                nom = "PERECH." if e.get("method") == "perechisleniya" else "NAQD"
            a = float(e["amount"] or 0)
            belgi = "" if e["kind"] == "opening" else ("−" if e["kind"] == "payment" and a >= 0 else "+" if a >= 0 else "")
            ichida = "" if e.get("hisobga_kirdi") or e["kind"] == "opening" else " · ostatka ichida"
            keyin = f"Qoldiq: {pul(e['keyin'], cur)}" if "keyin" in e else ""
            o = e.get("original") or {}
            belgilar = ("📷" if o.get("photo") else "") + (f" 💬{len(o['replies'])}" if o.get("replies") else "")
            royxat.controls.append(ft.Card(content=ft.ListTile(
                title=ft.Text(f"{e['date'][8:10]}.{e['date'][5:7]}.{e['date'][2:4]}  {nom} {belgilar}{ichida}",
                              color=KULRANG if ichida else None),
                subtitle=ft.Text("\n".join(x for x in [e.get("note") or "", keyin] if x)),
                trailing=ft.Text(belgi + pul(abs(a) if belgi else a, cur), size=15, weight=ft.FontWeight.BOLD, color=rang),
                on_click=lambda ev, e=e: diller_yozuv_ekrani(e, d, lambda: diller_ekrani(dealer_id, cur)),
            )))
        if not royxat.controls:
            royxat.controls.append(ft.Text("Bu valyutada harakat yo'q.", color=KULRANG))
        qoldiq = d["qoldiq"][cur]
        ekran(
            tepa(d["name"], dillerlar_ekrani),
            ft.Text(d.get("region") or "", color=KULRANG),
            ft.Row([chip(f"{VALYUTA[c]}: {pul(d['qoldiq'][c], c)}", c == cur,
                         lambda e, c=c: diller_ekrani(dealer_id, c)) for c in VALYUTA], wrap=True),
            ft.Text(f"Qoldiq: {pul(qoldiq, cur)}", size=18, weight=ft.FontWeight.BOLD, color=QIZIL if qoldiq > 0 else YASHIL),
            royxat,
        )

    def diller_yozuv_ekrani(e: dict, d: dict, orqaga):
        cur = e["cur"]
        nom, rang = TUR.get(e["kind"], (e["kind"], None))
        q = [matn(f"{sana(e['date'])} · {d['name']} · {VALYUTA[cur]}" + (f" · {e['sender']}" if e.get("sender") else ""),
                  color=KULRANG)]
        q.append(matn(f"{nom}: {pul(e['amount'], cur)}", size=18, weight=ft.FontWeight.BOLD, color=rang))
        if e.get("method"):
            q.append(matn("Perechisleniya" if e["method"] == "perechisleniya" else "Naqd"))
        if e.get("sum_uzs"):
            q.append(matn(f"{son(e['sum_uzs'])} so'm" + (f", kurs {son(e['rate'])}" if e.get("rate") else " (kurs kutilmoqda)"),
                          color=KULRANG))
        if "keyin" in e:
            q.append(matn(f"Shu harakatdan keyin qoldiq: {pul(e['keyin'], cur)}"))
        if e.get("note"):
            q.append(matn(e["note"], size=15))
        if e.get("doubt"):
            q.append(matn(f"⚠ Tekshirish kerak: {e['doubt']}", color=SARIQ))
        items = e.get("items") or []
        if items:
            q.append(sarlavha("Tovarlar"))
            q.append(jadval(
                [["Tovar", "Soni", "Narxi", "Summa"]] +
                [[i.get("name", ""), son(i.get("qty")), son(i.get("price")),
                  son(i.get("sum") or round(float(i.get("qty") or 0) * float(i.get("price") or 0), 2))] for i in items],
                [150, 60, 70, 90],
            ))
        q.append(ft.Divider())
        q += asli_bloki(e.get("original"))
        ekran(tepa(nom.capitalize(), orqaga), ft.Column(q, spacing=8, scroll=ft.ScrollMode.AUTO, expand=True))

    # ========== 3. OMBOR (SA) ==========

    OMBOR_TUR = {"out": ("CHIQIM", QIZIL), "in": ("PRIXOD", YASHIL), "return": ("VOZVRAT", ft.Colors.LIGHT_BLUE_200),
                 "adjust": ("TUZATISH", SARIQ)}

    def ombor_ekrani(firm_id: str = "sa", korinish: str = "qoldiq"):
        try:
            s = sorov(f"/ombor/{firm_id}")
        except Exception as x:
            return xato_ekrani(x)
        tanlov = ft.Row([chip("Qoldiq", korinish == "qoldiq", lambda e: ombor_ekrani(firm_id, "qoldiq")),
                         chip("Harakatlar", korinish == "harakat", lambda e: ombor_ekrani(firm_id, "harakat"))])
        royxat = ft.Column(spacing=6, scroll=ft.ScrollMode.AUTO, expand=True)
        if korinish == "qoldiq":
            qatorlar = [["Tovar", "Ostatka", "Chiqim", "Prixod", "Qoldi"]]
            for sku, r in s["tovarlar"].items():
                if not r["qoldi"] and not r["chiqim"] and not r["prixod"]:
                    continue  # bo'sh tovarlarni ko'rsatmaymiz (Mini App'dagidek)
                qatorlar.append([sku, son(r["ostatka"]), son(r["chiqim"]), son(r["prixod"] + r["vozvrat"] + r["tuzatish"]),
                                 son(r["qoldi"])])
            royxat.controls.append(jadval(qatorlar, [150, 55, 55, 55, 55]))
            royxat.controls.append(ft.Text("korobka · Prixod ustuniga vozvrat va tuzatish ham kiradi", size=12, color=KULRANG))
        else:
            for doc in s["harakatlar"]:
                nom, rang = OMBOR_TUR.get(doc["kind"], (doc["kind"], None))
                jami = sum(float(i.get("qty") or 0) for i in doc.get("items") or [])
                o = doc.get("original") or {}
                royxat.controls.append(ft.Card(content=ft.ListTile(
                    title=ft.Text(f"{doc['date'][8:10]}.{doc['date'][5:7]}  {nom} {'📷' if o.get('photo') else ''}"),
                    subtitle=ft.Text((doc.get("party") or "") + f" · {len(doc.get('items') or [])} xil"),
                    trailing=ft.Text(f"{son(jami)} kor.", color=rang, weight=ft.FontWeight.BOLD),
                    on_click=lambda ev, doc=doc: ombor_yozuv_ekrani(doc, lambda: ombor_ekrani(firm_id, "harakat")),
                )))
        ostatka = f"Ostatka sanasi: {sana(s['ostatka_sanasi'])}" if s.get("ostatka_sanasi") else "Ostatka kiritilmagan"
        ekran(tepa("SA ombori", ong=ft.IconButton(icon=ft.Icons.REFRESH, tooltip="Yangilash",
                                                  on_click=lambda e: ombor_ekrani(firm_id, korinish))),
              ft.Text(ostatka, color=KULRANG), tanlov, royxat)

    def ombor_yozuv_ekrani(doc: dict, orqaga):
        nom, rang = OMBOR_TUR.get(doc["kind"], (doc["kind"], None))
        q = [matn(f"{sana(doc['date'])}" + (f" · {doc['sender']}" if doc.get("sender") else ""), color=KULRANG)]
        if doc.get("party"):
            q.append(matn(doc["party"], size=16, weight=ft.FontWeight.BOLD))
        q.append(jadval([["Tovar", "Korobka"]] + [[i["sku"], son(i.get("qty")) + (" ⚠" if i.get("doubt") else "")]
                                                  for i in doc.get("items") or []], [230, 80]))
        q.append(ft.Divider())
        q += asli_bloki(doc.get("original"))
        ekran(tepa(nom.capitalize(), orqaga), ft.Column(q, spacing=8, scroll=ft.ScrollMode.AUTO, expand=True))

    # ---------- pastdagi menyu ----------

    def menyu(e):
        [firmalar_ekrani, dillerlar_ekrani, ombor_ekrani][e.control.selected_index]()

    page.navigation_bar = ft.NavigationBar(
        destinations=[
            ft.NavigationBarDestination(icon=ft.Icons.BUSINESS, label="Firmalar"),
            ft.NavigationBarDestination(icon=ft.Icons.PEOPLE, label="Dillerlar"),
            ft.NavigationBarDestination(icon=ft.Icons.INVENTORY_2, label="Ombor"),
        ],
        on_change=menyu,
    )
    firmalar_ekrani()


ft.run(main)
