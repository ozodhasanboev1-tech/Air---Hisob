// Reads a photo of a handwritten shipment list (Doctor: "Мухиддин 3.10.26 / 750х — 10 / ...").
// 13.12.2026 owner: Claude credits ran out too fast, so Google Gemini (free keys) reads first and
// Claude only steps in when Gemini fails. OCR_PRIMARY=claude puts Claude first again.
// GEMINI_API_KEY may hold several free keys separated by commas: a key out of quota passes to the next.
// Each photo is still read at least twice and compared (see readListPhoto). GEMINI_MODEL overrides the model.

import Anthropic from "npm:@anthropic-ai/sdk";

export type PhotoItem = { name: string; qty: number; price?: number; doubt?: string };
export type PhotoList = { counterparty: string; date: string | null; items: PhotoItem[] };

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["lists"],
  properties: {
    lists: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["counterparty", "date", "items"],
        properties: {
          counterparty: { type: "string" },
          date: { type: ["string", "null"], description: "YYYY-MM-DD" },
          items: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "qty", "price", "unsure"],
              properties: {
                name: { type: "string" },
                qty: { type: "number" },
                price: { type: ["number", "null"], description: "unit price printed on the line (printed invoices); null for handwritten lists" },
                unsure: { type: "boolean", description: "true if any digit of this line is overwritten, smudged or could be read two ways" },
              },
            },
          },
        },
      },
    },
  },
};

const SYSTEM =
  "You transcribe photos of handwritten shipment lists from a wholesale business in Uzbekistan. " +
  "A photo holds one or more lists. Each list starts with a header line: a counterparty (customer) name, " +
  "often followed by a number (e.g. 'Д 95', 'Мухиддин 2'), then a date like 3.10.26 (day.month.year). " +
  "The number belongs to the counterparty name. Under the header are lines " +
  "'<product code> — <quantity>', the quantity being boxes. Product codes are short, e.g. 1000к, 1200сц, 1200т, 750х, 770, Б550, 2100х: " +
  "keep the digits and the Cyrillic letter suffix or prefix exactly as written, without spaces. " +
  "Return every list in the order it appears, the date as YYYY-MM-DD (null if missing), and each line's " +
  "code as name and the number after the dash as qty. Skip crossed-out lines. " +
  "Money depends on every quantity, so read each digit slowly. Handwritten 8 and 9, 1 and 7, 3 and 8, 0 and 6 " +
  "are easy to confuse, and the writer sometimes corrects a digit by writing over it: then the digit drawn last " +
  "(on top, usually with heavier ink) is the real one. Set unsure to true for any line where a digit is " +
  "overwritten, smudged or could be read two ways.";

export function hasOcrKey() {
  return !!(geminiKeys().length || Deno.env.get("ANTHROPIC_API_KEY"));
}

function geminiKeys() {
  return (Deno.env.get("GEMINI_API_KEY") || "").split(/[\s,;]+/).filter(Boolean);
}

function knownText(knownNames: string[], extra = "") {
  return (knownNames.length
    ? `Known product codes for this supplier (use exactly these spellings when a line matches one): ${knownNames.join(", ")}.`
    : "") + (extra ? ` ${extra}` : "");
}

// With Claude the photo is read twice independently, and a third time when the two reads disagree.
// The majority value is kept; every line where the reads differ or the model was unsure gets a `doubt`
// so the owner is told exactly which number to check.
// `extra` adds firm-specific layout notes to the prompt (e.g. the SA warehouse notebook).
export async function readListPhoto(base64: string, mediaType: string, knownNames: string[], extra = ""): Promise<PhotoList[]> {
  const gemini = () => readWithGemini(base64, mediaType, knownNames, extra);
  const claude = () => readWithClaude(base64, mediaType, knownNames, extra);
  const engines = [
    ...(geminiKeys().length ? [gemini] : []),
    ...(Deno.env.get("ANTHROPIC_API_KEY") ? [claude] : []),
  ];
  if ((Deno.env.get("OCR_PRIMARY") || "").toLowerCase() === "claude") engines.reverse();
  // One read: the first engine that answers; a failed engine hands the read to the next one.
  const once = async () => {
    let last: unknown = new Error("OCR kaliti yo'q");
    for (const engine of engines) {
      try { return cleanLists(await engine()); } catch (err) { last = err; console.error("ocr engine", ocrErrorText(err)); }
    }
    throw last;
  };
  // Each read gets one more try after a short pause (the API is sometimes busy or rate-limited when
  // several photos arrive together); one failed read no longer sinks the whole photo.
  const read = () => once().catch(async (err) => {
    console.error("ocr read", ocrErrorText(err));
    await new Promise((r) => setTimeout(r, 5000));
    return once();
  });
  const settled = await Promise.allSettled([read(), read()]);
  const reads = settled.filter((s) => s.status === "fulfilled").map((s) => (s as PromiseFulfilledResult<PhotoList[]>).value);
  if (!reads.length) throw (settled[0] as PromiseRejectedResult).reason;
  if (reads.length === 1 || !sameReads(reads[0], reads[1])) {
    const third = await read().catch((err) => (console.error("ocr read", ocrErrorText(err)), null));
    if (third) reads.push(third);
  }
  return mergeReads(reads);
}

// A short, readable reason for a failed read (API status and message), kept with the unread photo.
export function ocrErrorText(err: unknown): string {
  const e = err as any;
  const status = e?.status ? `${e.status} ` : "";
  const msg = e?.error?.error?.message || e?.message || String(err);
  return `${status}${msg}`.replace(/\s+/g, " ").slice(0, 200);
}

const key = (s: string) => s.toLowerCase().replace(/[\s.-]/g, "");

function sameReads(a: PhotoList[], b: PhotoList[]) {
  const flat = (ls: PhotoList[]) => JSON.stringify(ls.map((l) => [key(l.counterparty), l.items.map((i) => [key(i.name), i.qty])]));
  return flat(a) === flat(b);
}

function mergeReads(reads: PhotoList[][]): PhotoList[] {
  // The read whose list/line layout most others share is the base; quantities are voted line by line.
  const shape = (ls: PhotoList[]) => JSON.stringify(ls.map((l) => l.items.map((i) => key(i.name))));
  const base = reads.find((r) => reads.filter((o) => shape(o) === shape(r)).length > 1) || reads[0];
  return base.map((list, li) => ({
    ...list,
    items: list.items.map((item, ii) => {
      const match = (r: PhotoList[]) => {
        const items = r[li]?.items || [];
        return key(items[ii]?.name || "") === key(item.name) ? items[ii] : items.find((x) => key(x.name) === key(item.name));
      };
      const seen = reads.map((r) => match(r)?.qty);
      const counts = new Map<number, number>();
      for (const q of seen) if (q !== undefined) counts.set(q, (counts.get(q) || 0) + 1);
      const [best] = [...counts.entries()].sort((a, b) => b[1] - a[1]);
      const qty = best && best[1] > 1 ? best[0] : item.qty;
      const unsure = reads.some((r) => (match(r) as any)?.unsure);
      const others = [...counts.keys()].filter((q) => q !== qty);
      const missing = seen.some((q) => q === undefined);
      const doubt = others.length ? `${qty} yoki ${others.join(" / ")}?`
        : unsure ? `${qty} aniq emas`
        : missing ? "bu qator bir o'qishda chiqmadi"
        : undefined;
      const out: PhotoItem = { name: item.name, qty };
      if (item.price) out.price = item.price;
      return doubt ? { ...out, doubt } : out;
    }),
  }));
}

// Gemini's response schema is an OpenAPI subset: no additionalProperties, nullable instead of type unions.
const GEMINI_SCHEMA = {
  type: "OBJECT",
  required: ["lists"],
  properties: {
    lists: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        required: ["counterparty", "date", "items"],
        properties: {
          counterparty: { type: "STRING" },
          date: { type: "STRING", nullable: true, description: "YYYY-MM-DD" },
          items: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              required: ["name", "qty"],
              properties: { name: { type: "STRING" }, qty: { type: "NUMBER" }, price: { type: "NUMBER", nullable: true } },
            },
          },
        },
      },
    },
  },
};

async function readWithGemini(base64: string, mediaType: string, knownNames: string[], extra = "") {
  const preferred = Deno.env.get("GEMINI_MODEL");
  // Free-tier models get "503 high demand" at busy hours: wait and retry, then try the next model.
  // A key out of quota (429) or refused (400/401/403) passes to the next key.
  const models = preferred ? [preferred] : ["gemini-flash-latest", "gemini-2.5-flash", "gemini-2.5-flash-lite"];
  let lastError = "";
  for (const apiKey of geminiKeys()) {
    keyLoop: for (const model of models) {
      for (const wait of [0, 3000, 8000]) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: SYSTEM }] },
            contents: [{
              role: "user",
              parts: [
                { inline_data: { mime_type: mediaType, data: base64 } },
                { text: `Transcribe the shipment lists in this photo. ${knownText(knownNames, extra)}` },
              ],
            }],
            generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: GEMINI_SCHEMA },
          }),
        });
        const data = await res.json().catch(() => ({}));
        const why = `Gemini ${res.status}: ${data?.error?.message || "error"}`.slice(0, 160);
        if (res.status === 404) { lastError = `Gemini model ${model} not found`; break; }
        if (res.status === 429) { lastError = why; break keyLoop; } // quota: next key
        if ([400, 401, 403].includes(res.status) && /key|permission|billing|api_key/i.test(why)) { lastError = why; break keyLoop; }
        if ([500, 503].includes(res.status)) { lastError = why; continue; }
        if (!res.ok) throw new Error(why);
        const text = (data.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || "").join("");
        if (!text) throw new Error(`Gemini returned no text (${data.candidates?.[0]?.finishReason || data.promptFeedback?.blockReason || "empty"})`);
        return JSON.parse(text);
      }
    }
  }
  throw new Error(lastError || "Gemini: kalit yo'q");
}

async function readWithClaude(base64: string, mediaType: string, knownNames: string[], extra = "") {
  const client = new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY") });
  const response = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "high", format: { type: "json_schema", schema: SCHEMA } },
    system: SYSTEM,
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: mediaType as "image/jpeg", data: base64 } },
        { type: "text", text: `Transcribe the shipment lists in this photo. ${knownText(knownNames, extra)}` },
      ],
    }],
  } as any);
  if ((response as any).stop_reason === "refusal") throw new Error("OCR refused");
  const text = (response.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("");
  return JSON.parse(text);
}

function cleanLists(parsed: any): PhotoList[] {
  return (parsed?.lists || [])
    .map((l: any) => ({
      counterparty: String(l.counterparty || "").trim(),
      date: typeof l.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(l.date) ? l.date : null,
      items: (l.items || [])
        .map((i: any) => ({ name: String(i.name || "").trim(), qty: Number(i.qty) || 0, unsure: !!i.unsure, ...(Number(i.price) > 0 ? { price: Number(i.price) } : {}) }))
        .filter((i: any) => i.name && i.qty > 0),
    }))
    .filter((l: PhotoList) => l.items.length);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// Layout notes for printed invoices (the Timson / Ojifu / Morfose group): a table exported from the
// accounting program, one invoice per photo, with its own prices.
export const INVOICE_HINT =
  "This photo may instead show a printed invoice (a spreadsheet table with columns № / Название / Кол-во / Цена / Сумма). " +
  "Then make one list per invoice: counterparty = the name after 'Контрагент:', date = 'Дата заказа' as YYYY-MM-DD, " +
  "and one item per table row: name = the full product name exactly as printed (brand, product, size, colour and the code in brackets), " +
  "qty = Кол-во, price = Цена. Skip the Итого row. Quantities here are pieces, not boxes.";
