"""AIR hisob-kitobi — telefon ilovasi (Flet). 4-qadam: firmalar va qoldiqlar ekrani.

Ilova to'g'ridan-to'g'ri bazaga emas, bizning Python servisimizga murojaat qiladi.
Hozircha servis kompyuteringizda ishlaydi (127.0.0.1:8000), shuning uchun ilovani ham
kompyuterda oyna sifatida ochamiz:  python main.py
"""

import json
import os
import urllib.request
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


def main(page: ft.Page):
    page.title = "AIR hisob"
    page.window.width = 420   # kompyuterda telefon o'lchamidagi oyna
    page.window.height = 760
    page.padding = 16

    royxat = ft.Column(spacing=8, scroll=ft.ScrollMode.AUTO, expand=True)
    holat = ft.Text("Yuklanmoqda...", color=ft.Colors.GREY)

    def yangila(e=None):
        holat.value = "Yuklanmoqda..."
        royxat.controls.clear()
        page.update()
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
                        )
                    )
                )
            holat.value = "Qoldiq = yuklar − to'lovlar"
        except Exception as xato:
            holat.value = f"Xato: {xato}"
        page.update()

    page.add(
        ft.Row(
            [
                ft.Text("Firmalar", size=24, weight=ft.FontWeight.BOLD),
                ft.IconButton(icon=ft.Icons.REFRESH, tooltip="Yangilash", on_click=yangila),
            ],
            alignment=ft.MainAxisAlignment.SPACE_BETWEEN,
        ),
        holat,
        royxat,
    )
    yangila()


ft.run(main)
