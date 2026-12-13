# Python servisi (yangi, parallel)

Hozirgi bot va Mini App'ga tegmaydi: shu papkada alohida yashaydi va o'sha Supabase bazasidan o'qiydi.

## 1-qadam: faqat o'qish

    cd python-service
    python -m venv .venv
    .venv\Scripts\activate          # Windows (Mac/Linux: source .venv/bin/activate)
    pip install -r requirements.txt
    copy .env.example .env          # keyin .env ichiga kalitni qo'ying
    uvicorn main:app --reload

Brauzerda http://127.0.0.1:8000/docs ni oching: `/firmalar` va `/firmalar/air/balans` ni sinab ko'ring.
