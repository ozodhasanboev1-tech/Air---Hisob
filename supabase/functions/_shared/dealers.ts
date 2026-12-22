// Dealers (dillerlar): goods we send to dealers and the money they pay us, from the group
// «Хисоб китоблар». Two balances per dealer, kept apart: so'm (SA, LEAF) and dollars (the rest).
//
// Posts in that group:
//   • Muhammad / Abdurahim aka — cash (kassa): "30.11.26 / Aziz Qoraqalpoq / Kassa Şa 160.000.000"
//   • Izzat aka — photos: printed invoices (yellow header: date + DEALER), notes stuck in the
//     notebook ("01.12.26 Икболжон Фаргона SA 5л 1170×42000 −10% 176904000"), and photos of the
//     dealer's notebook page (running balance). The caption is the dealer's name.

import Anthropic from "npm:@anthropic-ai/sdk";
import { rest } from "./db.ts";

export type Cur = "usd" | "uzs" | "tim"; // tim = Timson goods, dollars, kept apart
export type Dealer = { id: string; name: string; region: string; phone: string; aliases: string[]; sort: number };
export type DealerEntry = {
  id: string; dealer: string; cur: Cur; kind: "opening" | "shipment" | "payment" | "adjust";
  method?: "naqd" | "perechisleniya" | null; date: string; amount: number;
  items?: { name: string; qty: number; price: number; sum?: number }[]; note?: string; doubt?: string | null;
  source?: string; sender?: string | null; original?: any; created_at?: number;
  sum_uzs?: number | null; rate?: number | null; firm?: string;
};

// ---------- storage ----------
export async function listDealers(): Promise<Dealer[]> {
  return await rest("dealers?select=*&order=sort.asc,name.asc");
}
export async function listDealerEntries(dealer?: string): Promise<DealerEntry[]> {
  const f = dealer ? `dealer=eq.${encodeURIComponent(dealer)}&` : "";
  const rows = await rest(`dealer_entries?${f}select=*&order=date.asc,created_at.asc`);
  return rows.map((r: any) => ({ ...r, amount: Number(r.amount) || 0, created_at: Number(r.created_at),
    sum_uzs: r.sum_uzs == null ? null : Number(r.sum_uzs), rate: r.rate == null ? null : Number(r.rate) }));
}
export async function upsertDealerEntry(e: DealerEntry) {
  return await rest("dealer_entries?on_conflict=id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify({ ...e, items: e.items ?? [], note: e.note ?? "", updated_at: new Date().toISOString() }),
  });
}
export async function deleteDealerEntries(idPrefix: string) {
  return await rest(`dealer_entries?id=like.${encodeURIComponent(idPrefix)}*`, { method: "DELETE" });
}
// Dealer names are kept in Latin script (owner, 17.12.2026); the spelling from the post stays an alias.
const UZ: Record<string, string> = { а: "a", б: "b", в: "v", г: "g", ғ: "g'", д: "d", е: "e", ё: "yo", ж: "j", з: "z", и: "i", й: "y", к: "k", қ: "q", л: "l", м: "m", н: "n", о: "o", ў: "o'", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "x", ҳ: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sh", ъ: "'", ь: "", ы: "i", э: "e", ю: "yu", я: "ya" };
export function latinName(name: string): string {
  if (!/[а-яёўқғҳ]/i.test(name)) return name.trim();
  return name.trim().toLowerCase().replace(/[а-яёўқғҳ]/g, (c) => UZ[c] ?? c)
    .replace(/(^|[\s(\-])([a-z])/g, (_m, p, c) => p + c.toUpperCase())
    .replace(/\b(Aka|Opa)\b/g, (w) => w.toLowerCase());
}

export async function createDealer(name: string, aliases: string[] = []): Promise<Dealer> {
  const all = await listDealers();
  const latinN = latinName(name);
  if (latinN !== name.trim() && !aliases.includes(name.trim())) aliases = [...aliases, name.trim()];
  name = latinN;
  let id = latin(name).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || `d-${Date.now().toString(36)}`;
  while (all.some((d) => d.id === id)) id += "-2";
  const [row] = await rest("dealers", {
    method: "POST",
    body: JSON.stringify({ id, name: name.trim().slice(0, 100), aliases, sort: all.length }),
  });
  return row;
}

// Balance of one dealer in one currency: the latest opening, then everything dated after it.
// `upTo` (YYYY-MM-DD) stops at that day, to compare with a notebook page.
export function balanceOf(entries: DealerEntry[], dealer: string, cur: Cur, upTo?: string): number {
  const own = entries.filter((e) => e.dealer === dealer && e.cur === cur && (!upTo || e.date <= upTo));
  const opening = own.filter((e) => e.kind === "opening").sort((a, b) => a.date.localeCompare(b.date)).pop();
  let sum = opening ? opening.amount : 0;
  for (const e of own) {
    if (e.kind === "opening" || (opening && e.date <= opening.date)) continue;
    sum += e.kind === "payment" ? -e.amount : e.amount;
  }
  return Math.round(sum * 100) / 100;
}

// ---------- names ----------
const CYR: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "yo", ж: "j", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m",
  н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "x", ц: "ts", ч: "ch", ш: "sh", щ: "sh",
  ъ: "", ы: "i", ь: "", э: "e", ю: "yu", я: "ya", ў: "o", қ: "q", ғ: "g", ҳ: "h",
};
// Latin form, lower case: "Икболжон Фаргона" → "ikboljon fargona", "Afğon" → "afgon".
export function latin(s: string): string {
  return s.toLowerCase().split("").map((c) => CYR[c] ?? c).join("")
    .replace(/[ğ]/g, "g").replace(/[ş]/g, "sh").replace(/[ç]/g, "ch").replace(/[ʻʼ'`’‘]/g, "")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "");
}
// Folds the spellings that vary between writers: q/k, x/h, sh/s, double letters, "aka".
function key(word: string): string {
  return word.replace(/q/g, "k").replace(/x/g, "h").replace(/sh/g, "s").replace(/ch/g, "c").replace(/[yj]o/g, "o")
    .replace(/v/g, "f").replace(/(.)\1+/g, "$1");
}
const STOP = new Set(["aka", "opa", "kassa", "kasa", "ka", "dan", "ga", "obl", "oblast", "viloyat"]);
export function nameWords(s: string): string[] {
  return latin(s).replace(/aka(?=[a-z])/g, "aka ").split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w)).map(key);
}
function lev(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}
// Same word, a small typo, or a short form of the name (Inom / Inomjon, Ikbol / Ikboljon).
const close = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 4 &&
  (a.startsWith(b) || b.startsWith(a) || lev(a, b) <= Math.max(1, Math.floor(Math.max(a.length, b.length) / 4))));

// Best dealer for a written name: the first word (the person) must match; the region decides
// between two dealers with the same first name (Otabek Xorazm / Otabek Toshkent).
export function matchDealer(written: string, dealers: Dealer[]): { dealer: Dealer; sure: boolean } | null {
  const w = nameWords(written);
  if (!w.length) return null;
  let best: { dealer: Dealer; score: number } | null = null;
  for (const d of dealers) {
    for (const n of [d.name, ...(d.aliases || [])]) {
      const dw = nameWords(n);
      if (!dw.length || !close(w[0], dw[0])) continue;
      const rest = w.slice(1).filter((x) => dw.slice(1).some((y) => close(x, y))).length;
      const score = 10 + rest * 5 - Math.abs(dw.length - w.length);
      if (!best || score > best.score) best = { dealer: d, score };
    }
  }
  if (!best) return null;
  const rivals = dealers.filter((d) => d.id !== best!.dealer.id && [d.name, ...(d.aliases || [])].some((n) => {
    const dw = nameWords(n); return dw.length && close(w[0], dw[0]);
  }));
  return { dealer: best.dealer, sure: best.score > 10 || !rivals.length };
}

// ---------- kassa text ----------
// "160.000.000" / "160 000 000" → 160000000, "112,41" → 112.41, "6 780" → 6780, "1533.11" → 1533.11
export function parseAmount(s: string): number | null {
  let t = s.replace(/[\s ]/g, "");
  if (!/\d/.test(t)) return null;
  if (/^\d{1,3}([.,]\d{3}){2,}$/.test(t) || /^\d{1,3}\.\d{3}$/.test(t)) t = t.replace(/[.,]/g, "");
  else t = t.replace(/,/g, ".");
  const v = parseFloat(t);
  return isFinite(v) ? v : null;
}
const DATE_RE = /(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/;
export function parseDate(s: string): string | null {
  const m = s.match(DATE_RE);
  if (!m) return null;
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const mo = Number(m[2]), d = Number(m[1]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
const KASSA_RE = /(kass?a|касс?а)/i;
const UZS_MARK_RE = /(^|[^\p{L}])(şa|sa|s\.a|ша|са|leaf|лиф|лиеф|so'?m|сўм|сум|сом)(?![\p{L}])/iu;
export const TIMSON_RE = /(timson|тимсон|timsan|тимсан)/i;
const USD_MARK_RE = /(\$|dollar|доллар|usd)/i;

// ---------- kassa to a firm ----------
// A kassa written to a firm's name («Air time (Санжар ака) Касса 65000», «Morfose (Расулга берилди) Касса»,
// «Иззат ва Облист Доктор Фреш Касса») is cash handed to that firm, not a dealer (owner, 08.12 and 10.12).
// Spellings in Latin and Cyrillic, with suffixes (Morfozga, Айрга) and small typos. SA/LEAF are so'm marks, not firms.
const FIRM_WORDS: Record<string, string[]> = {
  air: ["air", "айр", "эйр", "эир", "аир", "eyr"],
  doctor: ["doctor", "doktor", "доктор", "фреш", "fresh"],
  morfose: ["morfose", "morfoz", "морфоз", "морфос", "морфозе", "morfoza"],
  timson: ["timson", "тимсон", "timsan", "тимсан"],
  ojifu: ["ojifu", "ожифу"],
  omay: ["omay", "омай"],
};
const SUFFIX = /^(ga|ka|dan|ni|ning|niki|ning|da)$/;
export function kassaFirmId(name: string, firms: { id: string; name: string; aliases?: string[] | null }[]): string | null {
  const words = nameWords(name);
  if (!words.length) return null;
  for (const f of firms) {
    if (f.id === "sa") continue;
    const keys = [...(FIRM_WORDS[f.id] || []), f.name, ...(f.aliases || [])].flatMap((x) => nameWords(x)).filter((k) => k.length >= 3);
    for (const w of words) for (const k of keys) {
      if (w === k || (w.startsWith(k) && SUFFIX.test(w.slice(k.length)))) return f.id;
      if (k.length >= 5 && w.length >= 5 && close(w, k)) return f.id;
    }
  }
  return null;
}

// curSaid: the post itself says which debt it pays (so'm/SA/LEAF, Timson, $/dollar, Doctor/Fresh, Air, «общий»).
export type Kassa = { date: string | null; name: string; amount: number; cur: Cur; mark: string; curSaid: boolean };
const USD_FIRM_RE = /(доктор|doctor|doktor|фреш|fresh|(^|[^\p{L}])(air|айр|эйр)([^\p{L}]|$)|общ|obsh|umumiy|умумий)/iu;
// One cash post can hold one payment. The dealer's name is everything between the date and "Kassa".
export function parseKassa(text: string): Kassa | null {
  if (!KASSA_RE.test(text)) return null;
  const date = parseDate(text);
  const flat = text.replace(/\s+/g, " ").trim();
  const k = flat.search(KASSA_RE);
  const before = flat.slice(0, k).replace(DATE_RE, " ").replace(TIMSON_RE, " ").replace(/\([^)]*\)/g, " ").replace(/[.,:;]+/g, " ").trim();
  const after = flat.slice(k).replace(KASSA_RE, " ");
  const nums = [...after.matchAll(/\d[\d\s.,]*/g)].map((m) => m[0].trim().replace(/[.,]$/, ""));
  const amount = nums.length ? parseAmount(nums[nums.length - 1]) : null;
  // «Тимсон Касса 5000» alone: cash to the Timson firm (with a dealer's name Timson only marks the currency).
  const name = before.replace(/[^\p{L}]/gu, "").length < 2 && TIMSON_RE.test(flat.slice(0, k)) ? "Тимсон" : before;
  if (name.replace(/[^\p{L}]/gu, "").length < 2 || !amount) return null;
  const markM = after.match(UZS_MARK_RE);
  const somish = !USD_MARK_RE.test(after) && (!!markM || amount >= 100000);
  const cur: Cur = somish ? "uzs" : TIMSON_RE.test(flat) ? "tim" : "usd";
  const curSaid = somish || TIMSON_RE.test(flat) || USD_MARK_RE.test(flat) || USD_FIRM_RE.test(flat);
  return { date, name, amount, cur, mark: markM ? markM[2] : "", curSaid };
}

// ---------- bank prixod and kurs ----------
const MON: Record<string, number> = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
export type Prixod = { date: string | null; sum: number; firm: string; payer: string; bankPayer: string };
// "Prixod: 30-NOV-26 -> 2020…001 -> 27 000 000.00, Ost : 182 558 260.89 -> "NAFIS DUR" MCHJ (…) ;
//  Доктор-Фреш га тушди
//  Сирдарё Абийир Ака дан"
export function parsePrixod(text: string): Prixod | null {
  const m = text.match(/prixod\s*:?\s*(\d{1,2})-([A-Za-z]{3})-(\d{2,4})\s*->\s*[^>]*->\s*([\d\s ]+(?:[.,]\d{1,2})?)/i);
  if (!m) return null;
  const mo = MON[m[2].toUpperCase()];
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const date = mo ? `${y}-${String(mo).padStart(2, "0")}-${String(Number(m[1])).padStart(2, "0")}` : null;
  const sum = Number(m[4].replace(/[\s ]/g, "").replace(",", "."));
  if (!sum) return null;
  const bankPayer = (text.slice(m.index! + m[0].length).match(/->\s*([^\n;]*)/)?.[1] || "").trim().slice(0, 200);
  // Who it came from is written under the bank text, after «… га тушди».
  const tail = text.replace(/^[\s\S]*?prixod[^\n]*(\n[^\n]*?;)?/i, "");
  const t = tail.match(/([^\n]*?)\s*(?:га|ga)\s+(?:тушди|tushdi)\s*([\s\S]*)$/i);
  const firm = (t?.[1] || "").trim();
  const payer = (t ? t[2] : "").replace(/\s+/g, " ").replace(/\s*(дан|dan)\s*[.!]?$/i, "").trim();
  return { date, sum, firm, payer, bankPayer };
}

// "27.11.26 Курс. 12040", "Курс 12030", "kechagi kunga kurs 12 500" → {date | "yesterday" | null, rate}
export type Kurs = { date: string | null; yesterday: boolean; rate: number };
export function parseKurs(text: string): Kurs | null {
  if (!/(курс|kurs)/i.test(text) || /prixod|kass?a|касс?а/i.test(text)) return null;
  const date = parseDate(text);
  const rest = text.replace(DATE_RE, " ").replace(/(курс|kurs)/gi, " ");
  const nums = [...rest.matchAll(/\d[\d\s.,]*/g)].map((x) => parseAmount(x[0].trim().replace(/[.,]$/, ""))).filter((v): v is number => v != null);
  const rate = nums.find((v) => v >= 5000 && v <= 50000);
  if (!rate) return null;
  return { date, yesterday: !date && /(кеча|kecha)/i.test(text), rate };
}

// ---------- photos ----------
export type DealerPhoto = {
  kind: "invoice" | "note" | "ledger" | "other";
  dealer: string;
  shipments: { date: string | null; dealer: string; cur: Cur; total: number; items: { name: string; qty: number; price: number; sum: number }[]; unsure: boolean }[];
  ledger: { cur: Cur; balance: number; lastDate: string | null; unsure: boolean } | null;
};

const PHOTO_SCHEMA = {
  type: "object", additionalProperties: false, required: ["kind", "dealer", "shipments", "ledger"],
  properties: {
    kind: { type: "string", enum: ["invoice", "note", "ledger", "other"] },
    dealer: { type: "string", description: "dealer (customer) name as written on the photo" },
    shipments: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["date", "dealer", "cur", "total", "items", "unsure"],
        properties: {
          date: { type: ["string", "null"], description: "YYYY-MM-DD" },
          dealer: { type: "string" },
          cur: { type: "string", enum: ["usd", "uzs", "tim"] },
          total: { type: "number", description: "final amount the dealer owes for this shipment, after any discount" },
          items: {
            type: "array",
            items: {
              type: "object", additionalProperties: false, required: ["name", "qty", "price", "sum"],
              properties: { name: { type: "string" }, qty: { type: "number" }, price: { type: "number" }, sum: { type: "number" } },
            },
          },
          unsure: { type: "boolean" },
        },
      },
    },
    ledger: {
      type: ["object", "null"], additionalProperties: false, required: ["cur", "balance", "lastDate", "unsure"],
      properties: {
        cur: { type: "string", enum: ["usd", "uzs", "tim"] },
        balance: { type: "number", description: "the last running balance on the page; negative if written with a minus (dealer overpaid)" },
        lastDate: { type: ["string", "null"], description: "YYYY-MM-DD of the last dated line" },
        unsure: { type: "boolean" },
      },
    },
  },
};

const PHOTO_SYSTEM =
  "You read photos posted in the accounts group of a wholesale business in Uzbekistan that sells goods to dealers. " +
  "Dates are written day.month.year (03.12.26 = 2026-12-03). Numbers: a comma is the decimal separator (4231,77 = 4231.77); " +
  "spaces or dots group thousands in so'm amounts (176 904 000). Amounts in millions are so'm (uzs); amounts up to tens of thousands with cents are dollars (usd). " +
  "Each dealer owes in three separate accounts: so'm (uzs, SA and LEAF goods), Timson dollars (tim: goods of the Timson brand, or a notebook page / note marked Тимсон / Timson) and other dollars (usd: Air air fresheners / освежитель, Doctor products and the rest). " +
  "If a shipment is written as «Timson» / «Тимсон» / «Timson moli», it is tim. If one invoice mixes Timson goods with other dollar goods, return two shipments (one tim, one usd), each with its own items and total. " +
  "A photo is one of:\n" +
  "• invoice — a printed table with a yellow header: the date and the DEALER NAME (or 'Дата отгрузки', 'КЛИЕНТ'), columns Продукция / Количество / шт. в коробке / Цена / Скидка % / Сумма and a total 'Итого'. " +
  "Return one shipment: total = the Итого amount, items = every filled row (name, qty = Количество, price = Цена, sum = Сумма).\n" +
  "• note — a handwritten note with a date, a dealer name and goods, e.g. 'SA 5л 1170×42000 = 196560000, −10% → 176904000' or 'Айр 400×20×0,63 = 6048'. " +
  "Return one shipment with total = the final number after any discount.\n" +
  "• ledger — a notebook page titled with a dealer name, a running balance: each line adds (+) a shipment or subtracts (−) a payment, with the date beside it, " +
  "and the new balance under it. Red ink lines are payments. The page may have two columns; the right column continues the left one. " +
  "Return ledger.balance = the very last balance written on the page (if it ends with a subtraction and no balance under it, compute it); " +
  "'000' or '0000' means zero. A note may be stuck on a ledger page: then kind is ledger, and ALSO return that note as a shipment.\n" +
  "• other — anything else (a balance with a supplier such as 'D-F қарзимиз' or 'Тимсонни қарзи', a screenshot, a receipt): no shipments, ledger null.\n" +
  "Read every digit slowly; set unsure when a digit is overwritten, smudged or could be read two ways.";

async function readOnce(base64: string, mediaType: string, caption: string): Promise<DealerPhoto> {
  const client = new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY") });
  const response = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "high", format: { type: "json_schema", schema: PHOTO_SCHEMA } },
    system: PHOTO_SYSTEM,
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: mediaType as "image/jpeg", data: base64 } },
        { type: "text", text: `Read this photo.${caption ? ` Its caption (usually the dealer's name): «${caption}».` : ""}` },
      ],
    }],
  } as any);
  if ((response as any).stop_reason === "refusal") throw new Error("OCR refused");
  const text = (response.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("");
  const p = JSON.parse(text);
  const okDate = (d: unknown) => (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null);
  return {
    kind: p.kind, dealer: String(p.dealer || "").trim(),
    shipments: (p.shipments || []).filter((s: any) => Number(s.total) > 0).map((s: any) => ({
      date: okDate(s.date), dealer: String(s.dealer || "").trim(), cur: s.cur === "uzs" ? "uzs" : s.cur === "tim" ? "tim" : "usd",
      total: Math.round(Number(s.total) * 100) / 100, unsure: !!s.unsure,
      items: (s.items || []).map((i: any) => ({ name: String(i.name || "").trim(), qty: Number(i.qty) || 0, price: Number(i.price) || 0, sum: Number(i.sum) || 0 })).filter((i: any) => i.name),
    })),
    ledger: p.ledger && isFinite(Number(p.ledger.balance))
      ? { cur: p.ledger.cur === "uzs" ? "uzs" : p.ledger.cur === "tim" ? "tim" : "usd", balance: Math.round(Number(p.ledger.balance) * 100) / 100, lastDate: okDate(p.ledger.lastDate), unsure: !!p.ledger.unsure }
      : null,
  };
}

// Money depends on every digit, so the photo is read twice, and a third time when the two reads
// disagree on a total; the majority wins and a disagreement is reported as a doubt.
export async function readDealerPhoto(base64: string, mediaType: string, caption: string): Promise<DealerPhoto & { doubts: string[] }> {
  const read = () => readOnce(base64, mediaType, caption).catch(async (err) => {
    console.error("dealer ocr", err);
    await new Promise((r) => setTimeout(r, 5000));
    return readOnce(base64, mediaType, caption);
  });
  const settled = await Promise.allSettled([read(), read()]);
  const reads = settled.filter((s) => s.status === "fulfilled").map((s) => (s as PromiseFulfilledResult<DealerPhoto>).value);
  if (!reads.length) throw (settled[0] as PromiseRejectedResult).reason;
  const sig = (r: DealerPhoto) => JSON.stringify([r.shipments.map((s) => s.total), r.ledger?.balance ?? null]);
  if (reads.length === 1 || sig(reads[0]) !== sig(reads[1])) {
    const third = await read().catch(() => null);
    if (third) reads.push(third);
  }
  const counts = new Map<string, number>();
  for (const r of reads) counts.set(sig(r), (counts.get(sig(r)) || 0) + 1);
  const [bestSig, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  const best = reads.find((r) => sig(r) === bestSig)!;
  const doubts: string[] = [];
  if (n < 2 && reads.length > 1) doubts.push(`raqamlar har o'qishda har xil chiqdi: ${[...counts.keys()].join(" / ")}`);
  if (best.shipments.some((s) => s.unsure) || best.ledger?.unsure) doubts.push("ba'zi raqamlar aniq o'qilmadi");
  return { ...best, doubts };
}
