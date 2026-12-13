// Backend for the Mini App. Every request carries Telegram's signed initData in the
// X-Telegram-Init-Data header; only users listed in OWNER_IDS may read or change the ledger.
// Viewers (meta key "viewers": {"<telegram id>": {name, firms: ["sa", …] or "*"}}) may only look,
// and only at the firms listed for them.

import {
  deleteEntry, Entry, Firm, getMeta, listEntries, listFirms, photoUrl, rest, rowToEntry, shipmentTotals, slugify, updateFirm, upsertEntry,
} from "../_shared/db.ts";
import { verifyInitData } from "../_shared/telegram.ts";
import { hasOcrKey, readListPhoto } from "../_shared/ocr.ts";
import { norm } from "../_shared/parse.ts";
import { listDealerEntries, listDealers } from "../_shared/dealers.ts";

const VIEW_ACTIONS = ["load", "original", "stockPhoto", "dealerPhoto"];
const OWNER_IDS = (Deno.env.get("OWNER_IDS") || "6158024788").split(",").map((s) => Number(s.trim()));

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-telegram-init-data",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const num = (v: unknown) => (typeof v === "number" && isFinite(v) ? v : Number(v) || 0);
const isDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

function cleanEntry(e: any, firms: Firm[]): Entry | null {
  const firm = e?.firm || "air";
  const f = firms.find((x) => x.id === firm);
  if (!e || !isDate(e.date) || !f) return null;
  const base = {
    firm,
    id: typeof e.id === "string" && e.id ? e.id.slice(0, 80) : `app-${crypto.randomUUID()}`,
    date: e.date,
    note: String(e.note ?? "").slice(0, 500),
    createdAt: num(e.createdAt) || Date.now(),
    source: typeof e.source === "string" ? e.source.slice(0, 20) : "app",
  };
  if (e.kind === "shipment") {
    const items = (Array.isArray(e.items) ? e.items : [])
      .map((i: any) => ({ name: String(i?.name ?? "").trim().slice(0, 100), qty: num(i?.qty), price: num(i?.price) }))
      .filter((i: any) => i.name && i.qty > 0);
    if (!items.length) return null;
    const pct = e.discountPct == null ? Number(f.discount_pct) || 0 : Math.min(100, Math.max(0, num(e.discountPct)));
    const { gross, total } = shipmentTotals(items, pct);
    return { ...base, kind: "shipment", items, total, gross, discountPct: pct, sender: e.sender ?? null };
  }
  if (e.kind === "payment") {
    // Negative = money back to us (adds to the balance); zero is not a payment.
    const amount = num(e.amount);
    if (!amount) return null;
    return {
      ...base,
      kind: "payment",
      method: e.method === "perechisleniya" ? "perechisleniya" : "naqd",
      amount,
      sumUzs: e.sumUzs ? num(e.sumUzs) : null,
      rate: e.rate ? num(e.rate) : null,
      sender: e.sender ?? null,
    };
  }
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const user = await verifyInitData(req.headers.get("X-Telegram-Init-Data") || "");
  if (!user) return json({ error: "auth", message: "Ilovani Telegram ichidan oching." }, 401);
  const owner = OWNER_IDS.includes(user.id);
  const viewer = owner ? null : ((await getMeta("viewers")) || {})[String(user.id)];
  if (!owner && !viewer) return json({ error: "forbidden", message: `Sizga ruxsat berilmagan. Telegram ID: ${user.id}` }, 403);
  const sees = (firmId: string) => owner || viewer.firms === "*" || (viewer.firms || []).includes(firmId);

  const body = await req.json().catch(() => ({}));
  if (!owner && !VIEW_ACTIONS.includes(body.action)) return json({ error: "forbidden", message: "Sizda faqat ko'rish huquqi bor." }, 403);
  try {
    switch (body.action) {
      case "load": {
        const [allEntries, allFirms, telegram, allStock] = await Promise.all([
          listEntries(), listFirms(), getMeta("telegram"),
          rest("stock_docs?select=id,firm,kind,date,party,items,sender,original,created_at&order=date.asc,created_at.asc"),
        ]);
        const firms = allFirms.filter((f) => sees(f.id));
        const entries = allEntries.filter((e) => sees(e.firm || "air"));
        const stock = allStock.filter((d: any) => sees(d.firm));
        // Warehouse firms (SA): stock in boxes, shown in their own tab of the app.
        const sklad = firms.filter((f) => f.kind === "sklad").map((f) => ({
          id: f.id, name: f.name, skus: f.skus || {},
          docs: stock.filter((d: any) => d.firm === f.id).map((d: any) => ({ ...d, createdAt: Number(d.created_at), created_at: undefined })),
        }));
        // Dealers (dillerlar): their own tab; a viewer sees it only with "dillerlar" in their list.
        const dealers = sees("dillerlar") ? { list: await listDealers(), entries: await listDealerEntries() } : null;
        return json({ dealers, sklad, entries, firms: firms.filter((f) => f.kind !== "sklad").map((f) => ({ id: f.id, name: f.name, prices: f.prices || {}, packs: f.packs || {}, discountPct: Number(f.discount_pct) || 0, linked: !!f.chat_id, unit: f.unit || null })), ocr: hasOcrKey(), telegram: { lastRun: telegram.lastRun, lastError: telegram.lastError, lastShipmentAt: telegram.lastShipmentAt }, user: { id: user.id, first_name: user.first_name, role: owner ? "owner" : "viewer" } });
      }
      case "save": {
        const e = cleanEntry(body.entry, await listFirms());
        if (!e) return json({ error: "invalid", message: "Yozuv noto'g'ri to'ldirilgan." }, 400);
        const [row] = await upsertEntry(e);
        return json({ ok: true, id: row.id });
      }
      case "delete": {
        if (typeof body.id !== "string" || !body.id) return json({ error: "invalid" }, 400);
        await deleteEntry(body.id);
        return json({ ok: true });
      }
      case "prices": {
        const items: Record<string, number> = {};
        for (const [k, v] of Object.entries(body.items || {})) {
          const name = String(k).toLowerCase().replace(/\s+/g, " ").trim().slice(0, 100);
          if (name) items[name] = Math.max(0, num(v)); // 0 = product known, price not set yet
        }
        if (typeof body.firm !== "string" || !(await listFirms()).some((f) => f.id === body.firm)) {
          return json({ error: "invalid", message: "Firma topilmadi." }, 400);
        }
        // Pieces per box, kept only for products in the list (whole numbers, 0 = unknown).
        const packs: Record<string, number> = {};
        for (const [k, v] of Object.entries(body.packs || {})) {
          const name = String(k).toLowerCase().replace(/\s+/g, " ").trim().slice(0, 100);
          const n = Math.round(num(v));
          if (name in items && n > 0) packs[name] = n;
        }
        await updateFirm(body.firm, { prices: items, packs });
        // Renamed products take the new name in old shipments too; then fill in shipments that were
        // recorded before the product had a price.
        const renames: Record<string, string> = {};
        for (const [from, to] of Object.entries(body.renames || {})) {
          const t = String(to).replace(/\s+/g, " ").trim().slice(0, 100);
          if (t && norm(from) !== norm(t)) renames[norm(from)] = t;
        }
        const map: Record<string, number> = {};
        for (const [k, v] of Object.entries(items)) map[norm(k)] = v;
        let filled = 0;
        for (const e of await listEntries(body.firm)) {
          if (e.kind !== "shipment") continue;
          const renamed = (e.items || []).map((i) => (renames[norm(i.name)] ? { ...i, name: renames[norm(i.name)] } : i));
          const changed = renamed.some((i, n) => i !== e.items![n]);
          if (!changed && !renamed.some((i) => !i.price && map[norm(i.name)])) continue;
          const its = renamed.map((i) => (i.price ? i : { ...i, price: map[norm(i.name)] || 0 }));
          await upsertEntry({ ...e, items: its, ...shipmentTotals(its, e.discountPct || 0) });
          filled++;
        }
        return json({ ok: true, items, packs, filled });
      }
      case "firm": {
        const f = (await listFirms()).find((x) => x.id === body.firm);
        if (!f) return json({ error: "invalid", message: "Firma topilmadi." }, 400);
        const pct = num(body.discountPct);
        if (pct < 0 || pct >= 100) return json({ error: "invalid", message: "Chegirma 0 dan 99 gacha bo'lsin." }, 400);
        await updateFirm(f.id, { discount_pct: pct });
        return json({ ok: true, discountPct: pct });
      }
      case "original": {
        // The Telegram post a shipment came from: its text and/or a short-lived link to the photo.
        if (typeof body.id !== "string" || !body.id) return json({ error: "invalid" }, 400);
        const [row] = await rest(`entries?id=eq.${encodeURIComponent(body.id)}&select=*`);
        const o = row && sees(row.firm || "air") && rowToEntry(row).original;
        if (!o) return json({ error: "none", message: "Bu yukning asl nusxasi saqlanmagan." }, 404);
        return json({ ok: true, text: o.text || "", from: o.from || "", at: o.at || null, editedAt: o.editedAt || null, deletedAt: o.deletedAt || null, history: o.history || [], photo: o.photo ? await photoUrl(o.photo) : null });
      }
      case "stockSave": {
        // A warehouse move (or the opening stock) added or corrected by hand in the app.
        const d = body.doc || {};
        const f = (await listFirms()).find((x) => x.id === d.firm && x.kind === "sklad");
        if (!f) return json({ error: "invalid", message: "Ombor topilmadi." }, 400);
        if (!["out", "in", "return", "opening", "adjust"].includes(d.kind)) return json({ error: "invalid", message: "Harakat turi noto'g'ri." }, 400);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d.date || ""))) return json({ error: "invalid", message: "Sana noto'g'ri." }, 400);
        const items = (Array.isArray(d.items) ? d.items : [])
          .map((i: any) => ({ sku: String(i.sku || "").replace(/\s+/g, " ").trim().slice(0, 100), qty: Math.round(num(i.qty)) }))
          // A correction («adjust») adds (+) or takes away (−) boxes; every other move counts up.
          .filter((i: any) => i.sku && (d.kind === "adjust" ? i.qty !== 0 : i.qty > 0));
        if (!items.length) return json({ error: "invalid", message: "Kamida bitta tovar va sonini kiriting." }, 400);
        const party = String(d.party || "").trim().slice(0, 200);
        const now = Date.now();
        if (d.id) {
          const [old] = await rest(`stock_docs?id=eq.${encodeURIComponent(d.id)}&firm=eq.${encodeURIComponent(f.id)}&select=*`);
          if (!old) return json({ error: "invalid", message: "Harakat topilmadi." }, 404);
          if ((old.kind === "opening") !== (d.kind === "opening")) return json({ error: "invalid", message: "Ostatkani boshqa harakatga aylantirib bo'lmaydi." }, 400);
          // The previous version is kept, so a wrong correction can be traced back.
          const original = { ...(old.original || {}), editedInAppAt: now,
            appHistory: [...((old.original || {}).appHistory || []), { at: now, kind: old.kind, date: old.date, party: old.party, items: old.items }].slice(-20) };
          await rest(`stock_docs?id=eq.${encodeURIComponent(d.id)}`, {
            method: "PATCH", headers: { Prefer: "return=minimal" },
            body: JSON.stringify({ kind: d.kind, date: d.date, party, items, original, updated_at: new Date().toISOString() }),
          });
          return json({ ok: true, id: d.id });
        }
        if (d.kind === "opening") return json({ error: "invalid", message: "Ostatka allaqachon bor, uni tahrirlang." }, 400);
        const id = `app-${now.toString(36)}`;
        await rest("stock_docs", {
          method: "POST", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ id, firm: f.id, kind: d.kind, date: d.date, party, items, source: "app", sender: user.first_name || "", original: { from: user.first_name || "", at: now }, created_at: now, updated_at: new Date().toISOString() }),
        });
        return json({ ok: true, id });
      }
      case "stockDelete": {
        if (typeof body.id !== "string" || !body.id) return json({ error: "invalid" }, 400);
        const [row] = await rest(`stock_docs?id=eq.${encodeURIComponent(body.id)}&select=kind`);
        if (!row) return json({ error: "invalid", message: "Harakat topilmadi." }, 404);
        if (row.kind === "opening") return json({ error: "invalid", message: "Ostatkani o'chirib bo'lmaydi, uni tahrirlang." }, 400);
        await rest(`stock_docs?id=eq.${encodeURIComponent(body.id)}`, { method: "DELETE" });
        return json({ ok: true });
      }
      case "stockPhoto": {
        if (typeof body.id !== "string" || !body.id) return json({ error: "invalid" }, 400);
        const [row] = await rest(`stock_docs?id=eq.${encodeURIComponent(body.id)}&select=firm,original`);
        const path = row && sees(row.firm) && row.original?.photo;
        if (!path) return json({ error: "none", message: "Rasm saqlanmagan." }, 404);
        return json({ ok: true, photo: await photoUrl(path) });
      }
      case "ocr": {
        if (!hasOcrKey()) return json({ error: "ocr", message: "Rasm o'qish uchun GEMINI_API_KEY yoki ANTHROPIC_API_KEY qo'yilmagan." }, 400);
        const f = (await listFirms()).find((x) => x.id === body.firm);
        if (!f || typeof body.image !== "string" || body.image.length > 7_000_000) {
          return json({ error: "invalid", message: "Rasm juda katta yoki firma topilmadi." }, 400);
        }
        const media = ["image/jpeg", "image/png", "image/webp"].includes(body.mediaType) ? body.mediaType : "image/jpeg";
        try {
          const lists = await readListPhoto(body.image, media, Object.keys(f.prices || {}));
          return json({ ok: true, lists });
        } catch (err) {
          console.error(err);
          return json({ error: "ocr", message: `Rasmni o'qib bo'lmadi: ${String(err).slice(0, 200)}` }, 502);
        }
      }
      case "dealerSave": {
        // Add a dealer or change its name, region, phone and the other spellings the bot matches.
        const d = body.dealer || {};
        const name = String(d.name || "").replace(/\s+/g, " ").trim().slice(0, 100);
        if (!name) return json({ error: "invalid", message: "Diller ismini yozing." }, 400);
        const fields = {
          name, region: String(d.region || "").trim().slice(0, 100), phone: String(d.phone || "").trim().slice(0, 60),
          aliases: (Array.isArray(d.aliases) ? d.aliases : String(d.aliases || "").split(","))
            .map((a: unknown) => String(a).replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 20),
        };
        if (d.id) {
          const rows = await rest(`dealers?id=eq.${encodeURIComponent(d.id)}`, { method: "PATCH", body: JSON.stringify(fields) });
          if (!rows.length) return json({ error: "invalid", message: "Diller topilmadi." }, 404);
          return json({ ok: true, id: d.id });
        }
        const all = await listDealers();
        let id = slugify(name);
        while (all.some((x) => x.id === id)) id += "-2";
        await rest("dealers", { method: "POST", body: JSON.stringify({ id, ...fields, sort: all.length }) });
        return json({ ok: true, id });
      }
      case "dealerDelete": {
        if (typeof body.id !== "string" || !body.id) return json({ error: "invalid" }, 400);
        const used = await rest(`dealer_entries?dealer=eq.${encodeURIComponent(body.id)}&select=id&limit=1`);
        if (used.length) return json({ error: "invalid", message: "Bu dillerning yozuvlari bor. Avval ularni o'chiring yoki boshqa dillerga o'tkazing." }, 400);
        await rest(`dealers?id=eq.${encodeURIComponent(body.id)}`, { method: "DELETE" });
        return json({ ok: true });
      }
      case "dealerEntrySave": {
        const e = body.entry || {};
        const dealers = await listDealers();
        if (!dealers.some((d) => d.id === e.dealer)) return json({ error: "invalid", message: "Diller topilmadi." }, 400);
        if (!isDate(e.date)) return json({ error: "invalid", message: "Sana noto'g'ri." }, 400);
        if (!["opening", "shipment", "payment", "adjust"].includes(e.kind)) return json({ error: "invalid", message: "Turi noto'g'ri." }, 400);
        const method = e.kind === "payment" ? (e.method === "perechisleniya" ? "perechisleniya" : "naqd") : null;
        // A bank transfer in so'm off a dollar balance: amount = so'm ÷ kurs; no kurs yet = waiting (0).
        const sumUzs = method === "perechisleniya" && e.cur !== "uzs" && num(e.sum_uzs) > 0 ? num(e.sum_uzs) : null;
        const rate = sumUzs && num(e.rate) > 0 ? num(e.rate) : null;
        const amount = sumUzs ? (rate ? Math.round((sumUzs / rate) * 100) / 100 : 0) : Math.round(num(e.amount) * 100) / 100;
        // Ostatka and Tuzatish may be 0 (owner, 12.12: a wrong correction is set back to 0 by editing it).
        if (!amount && e.kind !== "opening" && e.kind !== "adjust" && !sumUzs) return json({ error: "invalid", message: "Summani yozing." }, 400);
        const row: Record<string, unknown> = {
          dealer: e.dealer, cur: e.cur === "uzs" ? "uzs" : e.cur === "tim" ? "tim" : "usd", kind: e.kind, method, sum_uzs: sumUzs, rate,
          date: e.date, amount, note: String(e.note ?? "").slice(0, 500), doubt: null, updated_at: new Date().toISOString(),
        };
        if (typeof e.id === "string" && e.id) {
          const [old] = await rest(`dealer_entries?id=eq.${encodeURIComponent(e.id)}&select=*`);
          if (!old) return json({ error: "invalid", message: "Yozuv topilmadi." }, 404);
          // The previous version is kept, so a wrong correction can be traced back.
          const original = { ...(old.original || {}), editedInAppAt: Date.now(),
            appHistory: [...((old.original || {}).appHistory || []), { at: Date.now(), dealer: old.dealer, cur: old.cur, kind: old.kind, date: old.date, amount: Number(old.amount), sum_uzs: old.sum_uzs, rate: old.rate }].slice(-20) };
          await rest(`dealer_entries?id=eq.${encodeURIComponent(e.id)}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ...row, original }) });
          return json({ ok: true, id: e.id });
        }
        const id = `app-${crypto.randomUUID()}`;
        await rest("dealer_entries", {
          method: "POST", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ id, ...row, items: [], source: "app", sender: user.first_name || "", original: { from: user.first_name || "", at: Date.now() }, created_at: Date.now() }),
        });
        return json({ ok: true, id });
      }
      case "dealerEntryDelete": {
        if (typeof body.id !== "string" || !body.id) return json({ error: "invalid" }, 400);
        await rest(`dealer_entries?id=eq.${encodeURIComponent(body.id)}`, { method: "DELETE" });
        return json({ ok: true });
      }
      case "dealerPhoto": {
        if (typeof body.id !== "string" || !body.id || !sees("dillerlar")) return json({ error: "invalid" }, 400);
        const [row] = await rest(`dealer_entries?id=eq.${encodeURIComponent(body.id)}&select=original`);
        // The entry's own photo, or a reply screenshot kept with it (only paths stored on that entry).
        const o = row?.original || {};
        const path = typeof body.path === "string" && body.path
          ? ((o.replies || []).some((r: any) => r.photo === body.path) || o.photo === body.path ? body.path : null)
          : o.photo;
        if (!path) return json({ error: "none", message: "Rasm saqlanmagan." }, 404);
        return json({ ok: true, photo: await photoUrl(path) });
      }
      default:
        return json({ error: "action" }, 400);
    }
  } catch (err) {
    console.error(err);
    return json({ error: "server", message: "Serverda xatolik, qayta urinib ko'ring." }, 500);
  }
});
