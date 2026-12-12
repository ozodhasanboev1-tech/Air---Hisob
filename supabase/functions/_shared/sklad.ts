// Warehouse (sklad) posts, for firms kept as stock in boxes rather than money (SA Turkmenistan).
// No Deno APIs here, so it can be unit-tested with node.
//
//   15.10.26                 <- date (optional; the post's own date otherwise)
//   Мухаммад Али Андижон     <- customer, or «Prixod» / «Vozvrat Алишер»
//   Са 5л.     290           <- SKU and boxes
//   Са спрей.  20
//   70 ta                    <- no SKU means 5л (owner, 18.10.2026)

export type SkladKind = "out" | "in" | "return";
export type SkladItem = { sku: string; qty: number; doubt?: string };
export type SkladDoc = { kind: SkladKind; date: string | null; party: string; items: SkladItem[] };

export const DEFAULT_SKU = "5л";
export const KIND_LABEL: Record<SkladKind | "opening" | "adjust", string> = {
  out: "Chiqim", in: "Prixod", return: "Vozvrat", opening: "Ostatka", adjust: "Tuzatish",
};

// Spaces around the separators happen too: «19.  10.26».
const DATE_LINE = /^\s*(\d{1,2})\s*[./,]\s*(\d{1,2})\s*[./,]\s*(\d{2,4})\s*(?:й\.?|y\.?|yil)?\s*$/i;
const DATE_THEN_NAME = /^\s*(\d{1,2}\s*[./,]\s*\d{1,2}\s*[./,]\s*\d{2,4})\s*(?:й\.?|y\.?|yil)?\s+(\p{L}.*)$/iu;
const IN_RE = /^(prix|прих|приx|kirim|кирим|kelgan|келган)/i;
const RET_RE = /^(vozv|возв|vazv|qaytd|qaytar|қайт|кайт)/i;
// Brand prefix: Cyrillic «Са», Latin «SA», or a Latin «C» standing in for «С».
const BRAND_RE = /^(?:са|sa|ca|сa|cа)(?![\p{L}])\.?\s*/iu;
// Other brands kept in the warehouse (owner, 12.12: «Сес 4л»): the brand stays part of the product name.
const OTHER_BRAND_RE = /^(сес|ses|сэс|cec)(?![\p{L}])\.?\s*/iu;
// "<anything> <qty> [ta|k|kor…]" with the quantity separated from what precedes it.
const QTY_TAIL = /^(.*?)(?:^|[\s\-–—:=])(\d+)\s*(?:ta|та|т|k|к|kor\w*|кор\w*|шт|sht)?\.?\s*$/iu;

export function parseDateLine(line: string): string | null {
  const m = line.match(DATE_LINE);
  if (!m) return null;
  const d = +m[1], mo = +m[2];
  let y = +m[3];
  if (y < 100) y += 2000;
  if (d < 1 || d > 31 || mo < 1 || mo > 12) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// "5л.", "5", "5 l", "1.5.", "1,5л", "3л к/н.", "спрей." -> "5л", "1.5л", "3л к/н", "спрей"
export function skuKey(raw: string): string {
  let t = raw.toLowerCase().replace(BRAND_RE, "").replace(/,/g, ".").replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "");
  if (!t) return DEFAULT_SKU;
  if (/^(спр|spr|сpr)/.test(t)) return "спрей";
  // «5 lt», «5 ltr», «5 литр» are litres too (Alisher, 27.10).
  const m = t.match(/^(\d+(?:\.\d+)?)\s*(?:литр\w*|litr\w*|ltr|lt|л|l)?\.?\s*(.*)$/);
  if (!m) return t;
  // «3л k/n» is кондиционер «3л к/н»; any other tail («kanditsaner») is kept as written.
  const rest = m[2].replace(/[.\s]/g, "");
  const tail = /^[kк]\/?[nн]$/i.test(rest) ? "к/н" : rest;
  return `${m[1]}л${tail ? " " + tail : ""}`;
}

type Line = { sku: string; qty: number } | null;

// An item line: optional brand + SKU, then the box count; a bare count means 5л.
export function parseItemLine(line: string): Line {
  // A note in brackets after the count is dropped: «Sa 5 lt 150 ( tojik)».
  const s = line.replace(/\([^)]*\)\s*$/, "").trim();
  const m = s.match(QTY_TAIL);
  if (!m) return null;
  const prefix = m[1].trim();
  const qty = Number(m[2]);
  if (!qty) return null;
  if (!prefix) return { sku: DEFAULT_SKU, qty };
  if (OTHER_BRAND_RE.test(prefix)) return { sku: `сес ${skuKey(prefix.replace(OTHER_BRAND_RE, ""))}`, qty };
  if (BRAND_RE.test(prefix) || /^\d/.test(prefix) || /^(спр|spr)/i.test(prefix)) {
    // "SA5 70": brand glued to the volume.
    return { sku: skuKey(prefix.replace(/^(са|sa|ca)(?=\d)/i, "")), qty };
  }
  return null;
}

export function parseSklad(text: string): SkladDoc[] {
  const docs: SkladDoc[] = [];
  let date: string | null = null;
  let cur = null as SkladDoc | null;
  const start = (kind: SkladKind, party: string) => {
    if (cur?.items.length) docs.push(cur);
    cur = { kind, date, party, items: [] };
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // «28.10.26 Alisher»: the date and who it is for on one line.
    const dn = line.match(DATE_THEN_NAME);
    if (dn && parseDateLine(dn[1])) {
      if (cur?.items.length) docs.push(cur);
      date = parseDateLine(dn[1]);
      cur = { kind: "out", date, party: dn[2].trim(), items: [] };
      continue;
    }
    const d = parseDateLine(line);
    if (d) {
      if (cur?.items.length) { docs.push(cur); cur = null; }
      date = d;
      if (cur) cur.date = d;
      continue;
    }
    // «Prixod 1170 ta» / «Vozvrat Алишер» on one line.
    const word = line.split(/[\s:]+/)[0];
    if (IN_RE.test(word) || RET_RE.test(word)) {
      const kind: SkladKind = IN_RE.test(word) ? "in" : "return";
      const rest = line.slice(word.length).replace(/^[\s:\-–—]+/, "");
      const item = rest ? parseItemLine(rest) : null;
      start(kind, kind === "in" ? "Prixod" : (item ? "" : rest));
      if (item) cur!.items.push(item);
      continue;
    }
    const item = parseItemLine(line);
    if (item) {
      if (!cur) start("out", "");
      cur!.items.push(item);
      continue;
    }
    // Inside a prixod every «<name> <count>» line is goods, never a customer (11.12: «Сес 4л 10» split a prixod).
    const tail = cur?.kind === "in" ? line.replace(/\([^)]*\)\s*$/, "").trim().match(QTY_TAIL) : null;
    if (tail && tail[1].trim() && Number(tail[2])) {
      cur!.items.push({ sku: skuKey(tail[1].trim()), qty: Number(tail[2]) });
      continue;
    }
    // Any other line names the customer (or, right after «Vozvrat», who returned it).
    if (cur && !cur.items.length) cur.party = cur.party ? `${cur.party} ${line}` : line;
    else start("out", line);
  }
  if (cur?.items.length) docs.push(cur);
  return docs;
}

// Stock per SKU from documents: opening + prixod + vozvrat − chiqim.
// «adjust» (a hand correction in the app) carries signed quantities, so it simply adds up.
export function stockOf(docs: { kind: string; items: { sku: string; qty: number }[] }[]): Record<string, number> {
  const s: Record<string, number> = {};
  for (const d of docs) {
    const sign = d.kind === "out" ? -1 : 1;
    for (const it of d.items || []) s[it.sku] = (s[it.sku] || 0) + sign * Number(it.qty || 0);
  }
  return s;
}

export function itemsText(items: SkladItem[]) {
  return items.map((i) => `${i.sku} ${i.qty}`).join(", ");
}

// The firm's SKU list (firms.skus): {"гель 5л (баклажка)": {code: "00001", aliases: ["5л"]}, …}.
// What a post says («Са 5л») is mapped to the catalogue name. A misspelling («5л опалсквтел»,
// «450 парошк») is matched by volume + word skeleton when exactly one product fits; otherwise the
// SKU stays as written and the bot asks the owner which product it is (see suggestSkus).
export type Catalog = Record<string, { code?: string; aliases?: string[] }>;
const flat = (s: string) => s.toLowerCase().replace(/[\s.()-]/g, "").replace(/,/g, ".");

export function exactSku(sku: string, catalog: Catalog): string | null {
  const f = flat(sku);
  for (const [name, c] of Object.entries(catalog || {})) {
    if (flat(name) === f || (c.aliases || []).some((a) => flat(a) === f)) return name;
  }
  return null;
}

export function canonical(sku: string, catalog: Catalog): string {
  return exactSku(sku, catalog) || fuzzySku(sku, catalog).sure || sku;
}

// Latin spellings in Cyrillic letters, so «poroshok», «kanditsaner», «opalaskivatel» meet their Cyrillic forms.
const LAT: [RegExp, string][] = [
  [/sh/g, "ш"], [/ch/g, "ч"], [/ts/g, "ц"], [/yo/g, "ё"], [/ya/g, "я"], [/yu/g, "ю"], [/kh/g, "х"], [/zh/g, "ж"],
  [/a/g, "а"], [/b/g, "б"], [/c/g, "к"], [/d/g, "д"], [/e/g, "е"], [/f/g, "ф"], [/g/g, "г"], [/h/g, "х"], [/i/g, "и"],
  [/j/g, "ж"], [/k/g, "к"], [/l/g, "л"], [/m/g, "м"], [/n/g, "н"], [/o/g, "о"], [/p/g, "п"], [/q/g, "к"], [/r/g, "р"],
  [/s/g, "с"], [/t/g, "т"], [/u/g, "у"], [/v/g, "в"], [/w/g, "в"], [/x/g, "кс"], [/y/g, "й"], [/z/g, "з"],
];
// Units and fillers that say nothing about which product it is.
const NOISE = /^(л|l|мл|ml|гр|gr|г|g|кг|kg|lt|ltr|литр\w*|litr\w*|шт|sht|ta|та|са|sa|ca)$/i;
// Consonants only, doubles collapsed: «ополаскиватель» and «опалсквтел» both give «плсквтл».
export function skeleton(word: string): string {
  let w = word.toLowerCase().replace(/[ʻʼ'`’]/g, "");
  for (const [re, c] of LAT) w = w.replace(re, c);
  w = w.replace(/[аоуэыяеёюиійъьў]|[^\p{L}]/gu, "").replace(/қ/g, "к").replace(/ғ/g, "г").replace(/ҳ/g, "х");
  return w.replace(/(.)\1+/g, "$1");
}

type Parts = { vol: number | null; words: string[] };
function parts(s: string): Parts {
  const t = s.toLowerCase().replace(BRAND_RE, "").replace(/,/g, ".");
  const num = t.match(/\d+(?:\.\d+)?/);
  let vol = num ? Number(num[0]) : null;
  if (vol !== null && vol >= 1000 && vol % 100 === 0) vol = vol / 1000; // «1500 кондиционер» is 1.5л
  const words = t.replace(/\d+(?:\.\d+)?/g, " ").split(/[\s.()\-/,]+/)
    .filter((w) => w && !NOISE.test(w)).map(skeleton).filter(Boolean);
  return { vol, words };
}

function lev(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return d[b.length];
}
const wordFits = (w: string, c: string) =>
  w === c || (w.length >= 5 && c.length >= 5 && lev(w, c) <= 1) || (w.length >= 3 && c.startsWith(w)) || (c.length >= 3 && w.startsWith(c));

// Every product whose name or alias fits the written SKU: same volume (when both say one) and
// every written word close to a word of that form.
function fits(written: Parts, catalog: Catalog, needVol: boolean): string[] {
  const out: string[] = [];
  for (const [name, c] of Object.entries(catalog || {})) {
    const forms = [name, ...(c.aliases || [])].map(parts);
    // Volumes the product is known by (name and aliases): «авт. 450мл» is also written «400гр».
    const vols = forms.map((p) => p.vol).filter((v) => v !== null);
    if (needVol && written.vol !== null && vols.length && !vols.includes(written.vol)) continue;
    const ok = forms.some((p) => p.words.length && written.words.every((w) => p.words.some((cw) => wordFits(w, cw))));
    if (ok) out.push(name);
  }
  return out;
}

export function fuzzySku(sku: string, catalog: Catalog): { sure: string | null; options: string[] } {
  const w = parts(sku);
  if (!w.words.length) return { sure: null, options: [] };
  const strict = fits(w, catalog, true);
  if (strict.length === 1) return { sure: strict[0], options: strict };
  if (strict.length > 1) return { sure: null, options: strict };
  // Nothing with that volume: offer the same kind of product in other volumes, then same volume only.
  const loose = fits(w, catalog, false);
  const sameVol = w.vol === null ? [] : Object.keys(catalog || {}).filter((n) => parts(n).vol === w.vol);
  return { sure: null, options: [...new Set([...loose, ...sameVol])] };
}

// Up to 3 products to offer the owner for an SKU the catalogue does not know.
export function suggestSkus(sku: string, catalog: Catalog): string[] {
  return fuzzySku(sku, catalog).options.slice(0, 3);
}
