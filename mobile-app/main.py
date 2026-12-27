"""AIR hisob-kitobi — telefon ilovasi (Flet).

Ekranlar: firmalar va qoldiqlar (bosh ekran) -> firmani bosganda uning harakatlari.

Ilova to'g'ridan-to'g'ri bazaga emas, bizning Python servisimizga murojaat qiladi.
Hozircha servis kompyuteringizda ishlaydi (127.0.0.1:8000), shuning uchun ilovani ham
kompyuterda oyna sifatida ochamiz:  python main.py
"""

import json
import os
import urllib.request
from datetime import date, timedelta
from pathlib import Path

import flet as ft
from dotenv import load_dotenv

# Tokenni servisning .env faylidan olamiz (vaqtincha; telefonda kirish oynasi bo'ladi).
load_dotenv(Path(__file__).parent.parent / "python-service" / ".env")
SERVIS = "http://127.0.0.1:8000"
TOKEN = os.environ.get("APP_TOKEN", "")


def sorov(yol: str):
    """Servisdan ma'lumot oladi. Masalan: sorov("/firmalar")"""
    req = urllib.request.Request(SERVIS + yol, headers={"X-Token": TOKEN})
    with urllib.request.urlopen(req, timeout=20) as res:
        return json.loads(res.read())


def pul(x: float) -> str:
    """12345.6 -> "12 345.60 $" """
    return f"{x:,.2f}".replace(",", " ") + " $"


def oy_boshi(d: date) -> date:
    return d.replace(day=1)


def oldingi_oy(d: date) -> date:
    """Berilgan oydan oldingi oyning 1-kuni."""
    return (oy_boshi(d) - timedelta(days=1)).replace(day=1)


def oy_oxiri(d: date) -> date:
    """Berilgan oyning oxirgi kuni."""
    keyingi = (d.replace(day=28) + timedelta(days=4)).replace(day=1)
    return keyingi - timedelta(days=1)


OYLAR = ["", "Yanvar", "Fevral", "Mart", "Aprel", "May", "Iyun",
         "Iyul", "Avgust", "Sentabr", "Oktabr", "Noyabr", "Dekabr"]


def harakat_qatori(e: dict) -> ft.Control:
    """Bitta yuk yoki to'lov uchun kartochka."""
    if e["kind"] == "shipment":
        turi, summa, rang, belgi = "Yuk", e["total"], ft.Colors.RED, ft.Icons.LOCAL_SHIPPING
    else:
        turi = "Perech." if e["method"] == "perechisleniya" else "Naqd"
        summa, rang, belgi = e["amount"], ft.Colors.GREEN, ft.Icons.PAYMENTS
    kim = f" · {e['sender']}" if e.get("sender") else ""
    izoh = f"\n{e['note']}" if e.get("note") else ""
    kun = e["date"][8:10] + "." + e["date"][5:7]
    return ft.Card(
        content=ft.ListTile(
            leading=ft.Icon(belgi, color=rang),
            title=ft.Text(f"{kun}  {turi}{kim}"),
            subtitle=ft.Text(izoh.strip()) if izoh else None,
            trailing=ft.Text(pul(summa), size=15, weight=ft.FontWeight.BOLD, color=rang),
        )
    )


def main(page: ft.Page):
    page.title = "AIR hisob"
    page.window.width = 420   # kompyuterda telefon o'lchamidagi oyna
    page.window.height = 760
    page.padding = 16

    # ---------- 1-ekran: firmalar ----------
    def firmalar_ekrani(e=None):
        royxat = ft.Column(spacing=8, scroll=ft.ScrollMode.AUTO, expand=True)
        holat = ft.Text("Yuklanmoqda...", color=ft.Colors.GREY)
        page.controls.clear()
        page.add(
            ft.Row(
                [
                    ft.Text("Firmalar", size=24, weight=ft.FontWeight.BOLD),
                    ft.IconButton(icon=ft.Icons.REFRESH, tooltip="Yangilash", on_click=firmalar_ekrani),
                ],
                alignment=ft.MainAxisAlignment.SPACE_BETWEEN,
            ),
            holat,
            royxat,
        )
        try:
            for f in sorov("/firmalar"):
                b = sorov(f"/firmalar/{f['id']}/balans")
                q = b["qoldiq"]
                royxat.controls.append(
                    ft.Card(
                        content=ft.ListTile(
                            title=ft.Text(f["name"], weight=ft.FontWeight.BOLD),
                            subtitle=ft.Text(f"{b['yozuvlar_soni']} ta yozuv"),
                            trailing=ft.Text(
                                pul(q),
                                size=16,
                                weight=ft.FontWeight.BOLD,
                                # qarzimiz bo'lsa qizil, ular bizdan qarz bo'lsa yashil
                                color=ft.Colors.RED if q > 0 else ft.Colors.GREEN,
                            ),
                            # bosilganda shu firmaning harakatlari ochiladi
                            on_click=lambda e, f=f, q=q: harakatlar_ekrani(f, q, date.today()),
                        )
                    )
                )
            holat.value = "Qoldiq = yuklar − to'lovlar. Firmani bosing."
        except Exception as xato:
            holat.value = f"Xato: {xato}"
        page.update()

    # ---------- 2-ekran: bitta firmaning harakatlari ----------
    def harakatlar_ekrani(firma: dict, qoldiq: float, oy: date):
        royxat = ft.Column(spacing=6, scroll=ft.ScrollMode.AUTO, expand=True)
        jami = ft.Text("Yuklanmoqda...", color=ft.Colors.GREY)
        page.controls.clear()
        page.add(
            ft.Row(
                [
                    ft.IconButton(icon=ft.Icons.ARROW_BACK, tooltip="Orqaga", on_click=firmalar_ekrani),
                    ft.Text(firma["name"], size=22, weight=ft.FontWeight.BOLD, expand=True),
                    ft.Text(pul(qoldiq), size=16, weight=ft.FontWeight.BOLD,
                            color=ft.Colors.RED if qoldiq > 0 else ft.Colors.GREEN),
                ],
            ),
            # oy tanlash: ‹ Dekabr 2026 ›
            ft.Row(
                [
                    ft.IconButton(icon=ft.Icons.CHEVRON_LEFT, tooltip="Oldingi oy",
                                  on_click=lambda e: harakatlar_ekrani(firma, qoldiq, oldingi_oy(oy))),
                    ft.Text(f"{OYLAR[oy.month]} {oy.year}", size=16),
                    ft.IconButton(icon=ft.Icons.CHEVRON_RIGHT, tooltip="Keyingi oy",
                                  on_click=lambda e: harakatlar_ekrani(firma, qoldiq, oy_oxiri(oy) + timedelta(days=1))),
                ],
                alignment=ft.MainAxisAlignment.CENTER,
            ),
            jami,
            royxat,
        )
        try:
            dan, gacha = oy_boshi(oy).isoformat(), oy_oxiri(oy).isoformat()
            rows = sorov(f"/firmalar/{firma['id']}/harakatlar?dan={dan}&gacha={gacha}")
            for e in rows:
                royxat.controls.append(harakat_qatori(e))
            yuk = sum(e["total"] for e in rows if e["kind"] == "shipment")
            tolov = sum(e["amount"] for e in rows if e["kind"] == "payment")
            jami.value = f"Shu oyda: yuk {pul(yuk)} · to'lov {pul(tolov)}" if rows else "Bu oyda harakat yo'q."
        except Exception as xato:
            jami.value = f"Xato: {xato}"
        page.update()

    firmalar_ekrani()


ft.run(main)
