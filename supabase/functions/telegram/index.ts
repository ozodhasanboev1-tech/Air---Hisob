// Telegram webhook for @Air_Hisobi_bot.
// - Each firm (Air, Timson, ...) has its own Telegram group. Shipment lists posted there by the
//   firm's poster (Бобур for Air) become shipments of that firm.
// - The owner (OWNER_IDS) records payments (the bot asks which firm with buttons), cancels them
//   (otkaz), asks for the balance (qoldiq), links a group to a firm (/firma Nomi) and marks who
//   posts shipments (/yuk as a reply to that person's message).
// Telegram calls this URL with the X-Telegram-Bot-Api-Secret-Token header set by setWebhook.

import {
  createFirm, deleteEntry, Entry, Firm, firmByChat, firmsByChat, fmt, getMeta, listEntries, listFirms, loadPhoto, rest, rowToEntry,
  setMeta, shipmentTotals, storePhoto, slugify, summary, tashkentDate, tashkentNow, updateFirm, upsertEntry,
} from "../_shared/db.ts";
import { downloadFile, send, tg } from "../_shared/telegram.ts";
import { bytesToBase64, hasOcrKey, INVOICE_HINT, ocrErrorText, readListPhoto } from "../_shared/ocr.ts";
import { canonical, exactSku, fuzzySku, itemsText, KIND_LABEL, parseSklad, SkladDoc, skuKey, stockOf } from "../_shared/sklad.ts";
import { BALANCE_RE, CANCEL_RE, norm, parseCancel, parsePayment, parseShipments, Payment, unreadLines } from "../_shared/parse.ts";
import {
  balanceOf, createDealer, Cur, Dealer, DealerEntry, deleteDealerEntries, kassaFirmId, Kassa, listDealerEntries, listDealers, matchDealer, parseKassa,
  parseKurs, parsePrixod, TIMSON_RE, readDealerPhoto, upsertDealerEntry,
} from "../_shared/dealers.ts";

const SECRET = Deno.env.get("TG_WEBHOOK_SECRET") || "";
const OWNER_IDS = (Deno.env.get("OWNER_IDS") || "6158024788").split(",").map((s) => Number(s.trim()));
const APP_URL = Deno.env.get("APP_URL") || "";

const METHOD_LABEL = { naqd: "Naqd", perechisleniya: "Perechisleniya" } as const;
const docId = (chatId: number, msgId: number) => `tg-${String(chatId).replace("-", "")}-${msgId}`;
const ddmm = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;
const FIRM_CMD_RE = /^\/?firma(?:@\w+)?\s+(.+)$/i;
const POSTER_CMD_RE = /^\/yuk(?:@\w+)?\s*$/i;
const SKLAD_RE = /^\/?(sklad|склад|ombor|омбор)(?![\p{L}])/iu;
const OSTATKA_RE = /^\/?(ostatka|остатка|ostatok)(?![\p{L}])/iu;

const HELP = [
  "Air hisob-kitobi boti.",
  "",
  "To'lov: «naqd 500$», «perech 785 $ Elyor uchun», «perech 5 000 000 so'm kurs 12650». Bot qaysi firmaga ekanini so'raydi. Firma nomini oldinga yozsangiz so'ramaydi: «timson naqd 500$».",
  "Qo'shish (qoldiqqa qo'shiladi): summa oldiga minus — «naqd -500$» yoki «timson naqd -500 000 so'm kurs 12650».",
  "O'qilmagan rasmlar: «qayta o'qi»",
  "Bekor qilish: «otkaz perech 04.10» yoki «otkaz naqd 04.10 500$» (yoki ✅ xabariga javoban «otkaz»)",
  "Qoldiq: «qoldiq» (hamma firmalar) yoki «qoldiq timson»",
  "Ombor (SA): «sklad» — qoldiq va bugungi chiqim; «sklad 17.10» — o'sha kun",
  "Ombor ostatkasi: «ostatka» va keyingi qatorlarda «Са 5л 1000», «Са 2л 300» (sana qatori ixtiyoriy)",
  "",
  "Yangi firma: botni o'sha firmaning guruhiga qo'shing va guruhda «/firma Nomi» deb yozing.",
  "Yuk tashlovchi: o'sha odamning ro'yxatiga javoban «/yuk» deb yozing.",
  APP_URL ? "\nTo'liq hisobot: pastdagi «Hisob» tugmasi." : "",
].join("\n");

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  if (!SECRET || req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== SECRET) {
    return new Response("forbidden", { status: 403 });
  }
  const update = await req.json().catch(() => null);
  try {
    if (update?.callback_query) await onButton(update.callback_query);
    else if (update?.my_chat_member) await onAddedToGroup(update.my_chat_member);
    else if (update) await handle(update);
    await background(maybeCheckDeleted());
  } catch (err) {
    console.error(err);
    const t = await getMeta("telegram").catch(() => ({}));
    await setMeta("telegram", { ...t, lastRun: new Date().toISOString(), lastError: String(err).slice(0, 200) })
      .catch(() => {});
  }
  // Always 200 so Telegram does not resend the same update forever.
  return new Response("ok");
});

async function handle(update: any) {
  const msg = update.message || update.edited_message;
  if (!msg) return;
  const text: string = (msg.text || msg.caption || "").trim();
  const chat = msg.chat;
  const from = msg.from || {};
  const isPrivate = chat.type === "private";
  const isGroup = chat.type === "group" || chat.type === "supergroup";

  // A basic group upgraded to a supergroup gets a new id.
  if (msg.migrate_to_chat_id) {
    const f = await firmByChat(chat.id);
    if (f) await updateFirm(f.id, { chat_id: msg.migrate_to_chat_id });
    return;
  }
  const group = isGroup ? await firmsByChat(chat.id) : [];
  // One group shared by several brands (Timson, Ojifu, Morfose): its own handling below.
  if (group.length > 1) return void await brandGroupPost(msg, text, group, !!update.edited_message);
  const firm = group[0] ?? null;
  // The dealers' group («Хисоб китоблар»): cash posts and Izzat aka's photos go to the dealer ledger.
  if (isGroup && !firm) {
    const dg = await getMeta("dealersGroup").catch(() => ({}));
    if (dg?.chat_id && Number(dg.chat_id) === chat.id) {
      await saveInbox(msg, !!update.edited_message).catch((e) => console.error("inbox", e));
      return void await dealersPost(msg, dg, !!update.edited_message);
    }
  }
  // Groups not linked to a firm: keep every message raw so its format can be studied first.
  if (isGroup && !firm && !(OWNER_IDS.includes(from.id) && FIRM_CMD_RE.test(text))) {
    return void await saveInbox(msg, !!update.edited_message).catch((e) => console.error("inbox", e));
  }
  if (isGroup && firm?.kind === "sklad") {
    if (OWNER_IDS.includes(from.id) && FIRM_CMD_RE.test(text)) return void await linkGroup(msg, text.match(FIRM_CMD_RE)![1].trim());
    return void await skladPost(msg, firm, !!update.edited_message);
  }
  if (isGroup && firm && msg.photo && !update.edited_message) {
    // Remember the group's latest photo so a bare «/yuk» can point at it.
    if (msg.from && !msg.from.is_bot) {
      await setMeta(`lastPhoto:${chat.id}`, { message_id: msg.message_id, date: msg.date, chat: { id: chat.id }, from: msg.from, photo: msg.photo });
    }
    return void await photoShipment(msg, firm);
  }
  // An edited photo post (new picture or caption): not re-read, but the owner is told.
  if (isGroup && firm && msg.photo && update.edited_message) return void await photoEdited(msg, firm);
  if (!text) return;

  if (OWNER_IDS.includes(from.id)) {
    if (isPrivate && /^\/(start|help|yordam)/i.test(text)) return void await send(chat.id, HELP);
    if (isGroup && FIRM_CMD_RE.test(text)) return void await linkGroup(msg, text.match(FIRM_CMD_RE)![1].trim());
    if (isGroup && POSTER_CMD_RE.test(text)) return void await markPoster(msg, firm);
    if (isPrivate && /^\/?qayta\b/i.test(text)) return void await rereadNow(chat.id);
    if (isPrivate && SKLAD_RE.test(text)) return void await skladReport(chat.id, text.replace(SKLAD_RE, ""));
    if (isPrivate && OSTATKA_RE.test(text)) return void await skladOpening(msg, text.replace(OSTATKA_RE, ""));
    if (isPrivate && BALANCE_RE.test(text)) return void await balance(chat.id, text);
    if (CANCEL_RE.test(text)) return void await cancel(msg, text, isPrivate);
    if (await payment(msg, text, isPrivate, firm, !!update.edited_message)) return;
    if (isPrivate) return void await send(chat.id, "Tushunmadim.\n\n" + HELP);
  }

  // Someone else writes to the bot (to get view access to the app): the owner gets their id.
  if (isPrivate && !OWNER_IDS.includes(from.id)) {
    if (!/^\/start/i.test(text)) return;
    await send(chat.id, "Assalomu alaykum! So'rovingiz egasiga yuborildi. Ruxsat berilgach, «Hisob» tugmasi orqali hisobotni ko'rasiz.");
    return void await notifyOwners(`👤 Botga ${who(from)}${from.username ? " (@" + from.username + ")" : ""} yozdi. Telegram ID: ${from.id}\nUnga hisobotni ko'rishga ruxsat berish uchun shu ID ni Claude'ga yuboring.`);
  }

  if (isGroup && firm) await shipment(msg, text, firm, !!update.edited_message);
}

// ---------- groups and firms ----------
async function saveInbox(msg: any, edited: boolean) {
  const f = msg.from || {};
  await rest("inbox?on_conflict=id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({
      id: `${msg.chat.id}:${msg.message_id}${edited ? ":" + (msg.edit_date || 0) : ""}`,
      chat_id: msg.chat.id, chat_title: msg.chat.title ?? null, message_id: msg.message_id,
      date: new Date(msg.date * 1000).toISOString(), from_id: f.id ?? null,
      from_name: [f.first_name, f.last_name].filter(Boolean).join(" ") || f.username || null,
      text: msg.text || msg.caption || null, edited, raw: msg,
    }),
  });
}

async function onAddedToGroup(m: any) {
  const isGroup = m.chat.type === "group" || m.chat.type === "supergroup";
  const was = m.old_chat_member?.status, now = m.new_chat_member?.status;
  const joined = (was === "left" || was === "kicked") && (now === "member" || now === "administrator");
  if (!isGroup || !joined) return;
  const firm = await firmByChat(m.chat.id);
  if (!firm) await setMeta(`joined:${m.chat.id}`, { title: m.chat.title ?? null, at: new Date().toISOString(), by: m.from?.id ?? null });
  await send(m.chat.id, firm
    ? `Salom! Bu guruh «${firm.name}» hisobiga ulangan.`
    : "Salom! Bu guruh qaysi firmaniki? Ozodbek, guruhda «/firma Nomi» deb yozing (masalan «/firma Timson»).");
}

async function linkGroup(msg: any, name: string) {
  const chatId = msg.chat.id;
  // «/firma Timson, Ojifu, Morfose»: one group for several brands, each with its own account.
  const names = name.split(/\s*,\s*/).filter(Boolean);
  if (names.length > 1) {
    const linked: Firm[] = [];
    for (const n of names) {
      const all = await listFirms();
      const f = all.find((x) => norm(x.name) === norm(n) || x.id === slugify(n));
      linked.push(f ? await updateFirm(f.id, { chat_id: chatId })
        : await createFirm({ id: slugify(n), name: n, chat_id: chatId, sort: all.length, unit: "dona" }));
    }
    for (const f of await firmsByChat(chatId)) if (!linked.some((x) => x.id === f.id)) await updateFirm(f.id, { chat_id: null });
    return void await send(chatId, `✅ Bu guruhda ${linked.map((f) => "«" + f.name + "»").join(", ")} hisobi yuritiladi, har biri alohida.`, msg.message_id);
  }
  const firms = await listFirms();
  let firm = firms.find((f) => norm(f.name) === norm(name) || f.id === slugify(name));
  const old = firms.find((f) => f.chat_id === chatId);
  if (old && old.id !== firm?.id) await updateFirm(old.id, { chat_id: null });
  if (firm) firm = await updateFirm(firm.id, { chat_id: chatId });
  else {
    let id = slugify(name);
    if (firms.some((f) => f.id === id)) id = `${id}-${Date.now().toString(36)}`;
    firm = await createFirm({ id, name, chat_id: chatId, sort: firms.length });
  }
  await send(chatId, firm.kind === "sklad"
    ? `✅ Bu guruh endi «${firm.name}» ombori. Chiqim, prixod va vozvratlar korobka bo'yicha hisoblanadi.`
    : `✅ Bu guruh endi «${firm.name}» hisobi.\nYuk ro'yxatini kim tashlasa, uning xabariga javoban «/yuk» deb yozing.`, msg.message_id);
}

async function markPoster(msg: any, firm: Firm | null) {
  const chatId = msg.chat.id;
  if (!firm) return void await send(chatId, "Avval guruhni firmaga bog'lang: «/firma Nomi».", msg.message_id);
  let r = msg.reply_to_message;
  // A quote-reply can arrive as external_reply (the original's author in origin.sender_user).
  if ((!r?.from || r.from.is_bot) && msg.external_reply?.origin?.sender_user) {
    const x = msg.external_reply;
    r = { ...x, from: x.origin.sender_user, chat: x.chat || msg.chat, message_id: x.message_id ?? msg.message_id, date: x.origin.date ?? msg.date };
  }
  // No usable reply at all: use the last photo posted in this group.
  if (!r?.from || r.from.is_bot) {
    const last = await getMeta(`lastPhoto:${chatId}`).catch(() => null);
    await setMeta("debug_yuk", {
      at: new Date().toISOString(), keys: Object.keys(msg), reply: msg.reply_to_message ? Object.keys(msg.reply_to_message) : null,
      replyFromBot: msg.reply_to_message?.from?.is_bot ?? null, replyFromId: msg.reply_to_message?.from?.id ?? null,
      external: msg.external_reply ? Object.keys(msg.external_reply) : null, hadLast: !!last?.from,
    }).catch(() => {});
    if (last?.from) r = last;
  }
  if (!r?.from || r.from.is_bot) return void await send(chatId, "«/yuk» ni yuk tashlovchining xabariga javob qilib yozing.", msg.message_id);
  const ids = [...new Set([...(firm.poster_ids || []), r.from.id])];
  firm = await updateFirm(firm.id, { poster_ids: ids });
  const who = [r.from.first_name, r.from.last_name].filter(Boolean).join(" ");
  if (r.photo) {
    await send(chatId, `✅ ${who} endi «${firm.name}» yuklarini yozadi. Rasm o'qilyapti…`, msg.message_id);
    return void await photoShipment(r, firm);
  }
  const added = await shipment(r, (r.text || r.caption || "").trim(), firm);
  await send(chatId, `✅ ${who} endi «${firm.name}» yuklarini yozadi.${added ? " Bu ro'yxat ham yozildi." : ""}`, msg.message_id);
}

// The firm named at the start of a payment text ("timson naqd 500$"), if any.
function firmPrefix(text: string, firms: Firm[]): { firm?: Firm; rest: string } {
  const t = norm(text);
  for (const f of [...firms].sort((a, b) => b.name.length - a.name.length)) {
    for (const key of [norm(f.name), f.id, ...(f.aliases || []).map(norm)]) {
      if (t.startsWith(key + " ")) return { firm: f, rest: text.trim().slice(key.length).trim() };
    }
  }
  return { rest: text };
}

// ---------- payments ----------
async function payment(msg: any, text: string, isPrivate: boolean, groupFirm: Firm | null, edited: boolean, pool?: Firm[]): Promise<boolean> {
  // `pool`: in a multi-brand group only that group's brands can be named or offered.
  const firms = pool || await listFirms();
  const pre = firmPrefix(text, firms);
  const p = parsePayment(pre.rest);
  if (!p) return false;
  if (p.needRate) {
    if (isPrivate) {
      await send(msg.chat.id, `So'mdagi to'lov uchun kursni ham yozing, masalan:\n«${text} kurs 12650»`, msg.message_id);
    }
    return true;
  }
  const id = docId(msg.chat.id, msg.message_id);
  let firm = pre.firm || groupFirm || (firms.length === 1 ? firms[0] : undefined);
  if (!firm && edited) {
    const prev = await rest(`entries?id=eq.${id}&select=firm`);
    firm = firms.find((f) => f.id === prev[0]?.firm);
  }
  if (!firm) {
    // Ask which firm; the answer comes back in onButton with this message as reply_to_message.
    const rows = [];
    for (let i = 0; i < firms.length; i += 2) {
      rows.push(firms.slice(i, i + 2).map((f) => ({ text: f.name, callback_data: `pay:${f.id}` })));
    }
    rows.push([{ text: "✖️ Bekor", callback_data: "pay:-" }]);
    await send(msg.chat.id, `Qaysi firmaga? ${METHOD_LABEL[p.method]} ${fmt(p.amount!)} $`, msg.message_id, {
      reply_markup: { inline_keyboard: rows },
    });
    return true;
  }
  const date = await savePayment(msg, p, firm, id);
  const text2 = confirmText(p, firm, date);
  if (isPrivate) await send(msg.chat.id, text2, msg.message_id);
  else await react(msg);
  return true;
}

async function savePayment(msg: any, p: Payment, firm: Firm, id: string): Promise<string> {
  const date = tashkentDate(msg.date);
  await upsertEntry({
    id,
    firm: firm.id,
    kind: "payment",
    method: p.method,
    date,
    amount: p.amount!,
    sumUzs: p.sumUzs ?? null,
    rate: p.rate ?? null,
    note: p.note || "Telegram bot orqali",
    createdAt: msg.date * 1000,
    source: "telegram",
    sender: [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" "),
  });
  return date;
}

function confirmText(p: Payment, firm: Firm, date: string) {
  const uzs = p.sumUzs ? ` (${fmt(p.sumUzs)} so'm, kurs ${fmt(p.rate!)})` : "";
  // A minus amount is money back to us: it adds to the balance instead of reducing it.
  const back = p.amount! < 0 ? " — minus: qoldiqqa qo'shildi" : "";
  return `✅ ${METHOD_LABEL[p.method]} ${fmt(p.amount!)} $${uzs} yozildi (${ddmm(date)}) · ${firm.name}${back}`;
}

async function onButton(q: any) {
  const answer = (text?: string) => tg("answerCallbackQuery", { callback_query_id: q.id, ...(text ? { text } : {}) });
  const data: string = q.data || "";
  const prompt = q.message;
  if (data.startsWith("prx:") && prompt) {
    if (!OWNER_IDS.includes(q.from.id)) return void await answer("Ruxsat yo'q");
    const [, act, date] = data.split(":");
    const text = act === "ok" ? await applyPrixods(date) : `✖️ ${fmtDay(date)} prixodlari hozircha ayirilmadi. Kurs qayta yozilsa yoki yangi prixod kelsa, yana so'rayman.`;
    await tg("editMessageText", { chat_id: prompt.chat.id, message_id: prompt.message_id, text: `${prompt.text || ""}

${text}`.slice(-4000) });
    return void await answer(act === "ok" ? "Ayirildi" : "");
  }
  if (data.startsWith("kq:") && prompt) {
    if (!OWNER_IDS.includes(q.from.id)) return void await answer("Ruxsat yo'q");
    const text = await answerKassaWho(data);
    await tg("editMessageText", { chat_id: prompt.chat.id, message_id: prompt.message_id, text: `${prompt.text || ""}\n\n${text}`.slice(-4000) });
    return void await answer("Saqlandi");
  }
  if (data.startsWith("sku:") && prompt) {
    if (!OWNER_IDS.includes(q.from.id)) return void await answer("Ruxsat yo'q");
    const text = await answerSku(data);
    await tg("editMessageText", { chat_id: prompt.chat.id, message_id: prompt.message_id, text: `${prompt.text || ""}\n\n${text}`.slice(-4000) });
    return void await answer("Saqlandi");
  }
  if (!data.startsWith("pay:") || !prompt) return void await answer();
  const pressed = (await listFirms()).find((f) => f.id === data.slice(4));
  // The owner, or in a brand group the person who posts for that brand.
  if (!OWNER_IDS.includes(q.from.id) && !(pressed && (pressed.poster_ids || []).map(Number).includes(q.from.id))) {
    return void await answer("Ruxsat yo'q");
  }
  const edit = (text: string) => tg("editMessageText", { chat_id: prompt.chat.id, message_id: prompt.message_id, text });
  if (data === "pay:-") {
    await edit("✖️ To'lov yozilmadi");
    return void await answer();
  }
  const orig = prompt.reply_to_message;
  const firms = await listFirms();
  const firm = firms.find((f) => f.id === data.slice(4));
  const p = orig && parsePayment(firmPrefix((orig.text || "").trim(), firms).rest);
  if (!firm || !p || p.needRate) {
    await edit("Bu to'lovni topa olmadim, qaytadan yozing.");
    return void await answer();
  }
  const date = await savePayment(orig, p, firm, docId(orig.chat.id, orig.message_id));
  await edit(confirmText(p, firm, date));
  await answer("Yozildi");
}

async function react(msg: any) {
  await tg("setMessageReaction", {
    chat_id: msg.chat.id,
    message_id: msg.message_id,
    reaction: [{ type: "emoji", emoji: "👍" }],
  }).catch(() => {});
}

// ---------- otkaz ----------
async function cancel(msg: any, text: string, isPrivate: boolean) {
  const chatId = msg.chat.id;
  const reply = (t: string) => send(chatId, t, msg.message_id);
  const tashkentYear = Number(tashkentDate(msg.date).slice(0, 4));
  const firms = await listFirms();
  const firmName = (id?: string) => firms.find((f) => f.id === id)?.name || "";
  let { date, method, amount } = parseCancel(text, tashkentYear);
  let firmId = firms.find((f) => new RegExp(`(^|\\s)(${f.id}|${norm(f.name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(\\s|$)`, "i").test(norm(text)))?.id;
  const replied = msg.reply_to_message;

  let found: Entry[] = [];
  if (replied) {
    // Reply to the original payment message …
    const direct = await rest(`entries?id=eq.${docId(chatId, replied.message_id)}&kind=eq.payment&select=*`);
    found = direct.map(rowToEntry);
    // … or to the bot's "✅ Perechisleniya 785 $ yozildi (04.10) · Air" confirmation.
    if (!found.length && replied.text) {
      const p = parsePayment(replied.text.replace(/^✅\s*/, "").replace(/\(.*$/, ""));
      const d = replied.text.match(/\((\d{2})\.(\d{2})\)/);
      const fn = replied.text.match(/·\s*(.+)$/);
      if (p) { method ??= p.method; amount ??= p.amount; }
      if (d && !date) date = `${tashkentYear}-${d[2]}-${d[1]}`;
      if (fn && !firmId) firmId = firms.find((f) => f.name === fn[1].trim())?.id;
    }
  }
  if (!found.length) {
    if (!date) {
      if (isPrivate) await reply("Qaysi to'lovni bekor qilay? Sana bilan yozing: «otkaz perech 04.10» yoki «otkaz naqd 04.10 500$».");
      return;
    }
    let q = `entries?kind=eq.payment&date=eq.${date}&select=*&order=created_at.asc`;
    if (method) q += `&method=eq.${method}`;
    if (firmId) q += `&firm=eq.${firmId}`;
    found = (await rest(q)).map(rowToEntry);
    if (amount) found = found.filter((e) => Math.abs(Math.abs(e.amount || 0) - Math.abs(amount!)) < 0.01 || Math.abs(Math.abs(e.sumUzs || -1) - Math.abs(amount!)) < 1);
  }

  if (found.length === 0) return void await reply("Bu sanada bunday to'lov topilmadi.");
  if (found.length > 1) {
    const list = found.map((e, i) => `${i + 1}) ${firmName(e.firm)} · ${METHOD_LABEL[e.method!]} ${fmt(e.amount!)} $ ${e.note || ""}`.trim()).join("\n");
    return void await reply(`Bir nechta to'lov topildi:\n${list}\n\nFirma va summasi bilan qayta yozing, masalan «otkaz ${firmName(found[0].firm).toLowerCase()} naqd ${ddmm(found[0].date)} ${fmt(found[0].amount!)}$».`);
  }
  const e = found[0];
  await deleteEntry(e.id);
  await reply(`❌ ${METHOD_LABEL[e.method!]} ${fmt(e.amount!)} $ (${ddmm(e.date)}) · ${firmName(e.firm)} bekor qilindi`);
}

// ---------- qoldiq ----------
async function balance(chatId: number, text: string) {
  const firms = await listFirms();
  const entries = await listEntries();
  const asked = norm(text.replace(BALANCE_RE, ""));
  const pick = asked ? firms.filter((f) => norm(f.name).startsWith(asked) || f.id.startsWith(asked)) : firms.filter((f) => f.kind !== "sklad");
  if (pick.length && pick.every((f) => f.kind === "sklad")) return void await skladReport(chatId, asked.replace(/^\S+/, ""));
  if (!pick.length) return void await send(chatId, `«${asked}» degan firma yo'q. Firmalar: ${firms.map((f) => f.name).join(", ")}`);
  const blocks = pick.map((f) => {
    const s = summary(entries.filter((e) => e.firm === f.id));
    const head = s.balance >= 0
      ? `📊 ${f.name}: ${fmt(s.balance)} $ qarzimiz`
      : `📊 ${f.name}: ${fmt(-s.balance)} $ ortiqcha to'langan`;
    return `${head}\nYuklar: ${fmt(s.ship)} $ · Naqd: ${fmt(s.naqd)} $ · Perech: ${fmt(s.perech)} $`;
  });
  await send(chatId, `${blocks.join("\n\n")}\n\n${tashkentNow()}`);
}

// ---------- shipments ----------
async function isPoster(from: any, firm: Firm): Promise<boolean> {
  const posters = (firm.poster_ids || []).map(Number);
  if (posters.includes(from.id)) return true;
  const name = [from.first_name, from.last_name, from.username].filter(Boolean).join(" ");
  if (!posters.length && firm.poster_name && new RegExp(firm.poster_name, "i").test(name)) {
    await updateFirm(firm.id, { poster_ids: [from.id] });
    return true;
  }
  return false;
}

async function shipment(msg: any, text: string, firm: Firm, edited = false): Promise<boolean> {
  const from = msg.from || {};
  if (!text || !(await isPoster(from, firm))) return false;

  const base = docId(msg.chat.id, msg.message_id);
  // On an edit, the shipments this post produced before (one, or base-1, base-2… for several lists).
  const before: Entry[] = edited
    ? (await rest(`entries?or=(id.eq.${base},id.like.${base}-*)&select=*&order=created_at.asc`)).map(rowToEntry)
    : [];
  const lists = parseShipments(text);
  // Lines with numbers the parser could not read: never dropped silently (09.12 a whole post was lost).
  const unread = unreadLines(text);
  if (!lists.length) {
    if (before.length) {
      await notifyOwners(`✏️ «${firm.name}»: ${who(from)} ${when(msg.date)} dagi yuk xabarini o'zgartirdi, endi u yuk ro'yxatiga o'xshamaydi:\n«${text}»\n\nYozuv o'zgarmadi. Kerak bo'lsa ilovada tuzating yoki o'chiring.`);
    } else if (/\d/.test(text)) {
      await notifyOwners(`⚠️ «${firm.name}»: ${who(from)} ${when(msg.date)} dagi xabarini yuk sifatida o'qiy olmadim, hisobga yozilmadi:\n«${text}»\n\nBu yuk bo'lsa, ilovada qo'shing yoki Claude'ga ayting.`);
    }
    return false;
  }
  if (edited && !before.length) {
    // Never recorded, or deleted in the app: record it as new, but say so.
    edited = false;
    await notifyOwners(`✏️ «${firm.name}»: ${who(from)} ${when(msg.date)} dagi xabarni o'zgartirdi. Bu yuk bazada yo'q edi, shuning uchun yangi yuk sifatida yozildi. Keragi bo'lmasa ilovada o'chiring.`);
  }

  const prev = before[0]?.original;
  const history = prev?.text && prev.text !== text
    ? [...(prev.history || []), { text: prev.text, at: prev.editedAt || prev.at }]
    : prev?.history || [];
  const original = {
    text, from: who(from), at: msg.date * 1000,
    ...(msg.edit_date ? { editedAt: msg.edit_date * 1000 } : {}),
    ...(history.length ? { history } : {}),
  };

  const prices = await priceMap(firm);
  const ids: string[] = [];
  const lines: string[] = [];
  for (const [i, l] of lists.entries()) {
    const items = l.items.map((it) => ({ ...it, price: prices[norm(it.name)] || 0 }));
    const { gross, total } = shipmentTotals(items, firm.discount_pct);
    const id = lists.length > 1 ? `${base}-${i + 1}` : base;
    ids.push(id);
    lines.push(`${l.note || "Yuk"}: ${l.items.map((it) => `${it.name} ${it.qty}`).join(", ")} = ${fmt(total)} $`);
    await upsertEntry({
      id,
      firm: firm.id,
      kind: "shipment",
      date: l.date || tashkentDate(msg.date),
      note: l.note,
      items,
      total,
      gross,
      discountPct: Number(firm.discount_pct) || 0,
      createdAt: msg.date * 1000 + i,
      source: "telegram",
      sender: who(from),
      original,
    });
  }
  // The post now holds fewer lists than before: drop the shipments it no longer has.
  for (const b of before) if (!ids.includes(b.id)) await deleteEntry(b.id);

  if (unread.length) {
    await notifyOwners(`⚠️ «${firm.name}»: ${who(from)} ${when(msg.date)} dagi yukda bu qatorlarni tushunmadim, ular hisobga kirmadi:\n`
      + unread.map((l) => `• ${l}`).join("\n") + `\n\nXabar: «${text}»\nKerak bo'lsa ilovada tuzating yoki Claude'ga ayting.`);
  }
  // Products with no price yet (e.g. «Osvejitel (dona)», loose pieces): added to the firm's price list
  // at 0 so they show in «Tovarlar», and the owner is asked for the price. Setting it in the app
  // fills these shipments in.
  const noPrice = [...new Set(lists.flatMap((l) => l.items).map((it) => it.name).filter((n) => !(prices[norm(n)] > 0)))];
  if (noPrice.length) {
    const fp = { ...(firm.prices || {}) };
    let added = false;
    for (const n of noPrice) {
      const key = n.toLowerCase().replace(/\s+/g, " ").trim();
      if (!Object.keys(fp).some((k) => norm(k) === norm(key))) { fp[key] = 0; added = true; }
    }
    if (added) await updateFirm(firm.id, { prices: fp }).catch((e) => console.error("prices", e));
    await notifyOwners(`💲 «${firm.name}»: ${noPrice.join(", ")} narxi yo'q, shu yuk narxsiz yozildi.\n`
      + `Narxini ilovada «Tovarlar» bo'limida qo'ying (dona uchun — bir dona narxi), yuk o'zi qayta hisoblanadi.`);
  }

  if (edited) {
    const was = before.reduce((s, b) => s + (b.total || 0), 0);
    const now = (await rest(`entries?or=(id.eq.${base},id.like.${base}-*)&select=total`))
      .reduce((s: number, r: any) => s + Number(r.total || 0), 0);
    await notifyOwners(`✏️ «${firm.name}»: ${who(from)} ${when(msg.date)} dagi yukni o'zgartirdi.\n`
      + `Oldin: ${fmt(was)} $\nEndi: ${fmt(now)} $\n${lines.join("\n")}\n\n`
      + `Bot yozuvni yangisiga almashtirdi; eski matn ilovada «Asli» ichida turibdi.`);
  }
  const t = await getMeta("telegram");
  await setMeta("telegram", { ...t, lastRun: new Date().toISOString(), lastError: "", lastShipmentAt: new Date().toISOString() });
  return true;
}

const who = (from: any) => [from.first_name, from.last_name].filter(Boolean).join(" ");
// "05.10 09:09" in Tashkent time.
function when(unixSec: number): string {
  const d = new Date(unixSec * 1000 + 5 * 3600 * 1000).toISOString();
  return `${d.slice(8, 10)}.${d.slice(5, 7)} ${d.slice(11, 16)}`;
}

// The firm's price list first, then the latest positive price seen in its earlier shipments.
async function priceMap(firm: Firm): Promise<Record<string, number>> {
  const map: Record<string, number> = {};
  const rows = await rest(`entries?firm=eq.${encodeURIComponent(firm.id)}&kind=eq.shipment&select=items&order=date.asc,created_at.asc`);
  for (const r of rows) for (const it of r.items || []) if (it.price > 0) map[norm(it.name)] = it.price;
  const p = firm.prices || {};
  for (const k of Object.keys(p)) if (p[k] > 0) map[norm(k)] = p[k];
  return map;
}

// ---------- photo lists (Doctor: handwritten, one list per counterparty) ----------
function background(p: Promise<unknown>) {
  const rt = (globalThis as any).EdgeRuntime;
  const safe = p.catch((err) => console.error("photo", err));
  if (rt?.waitUntil) rt.waitUntil(safe);
  else return safe;
}

async function notifyOwners(text: string) {
  for (const id of OWNER_IDS) await send(id, text).catch(() => {});
}

async function photoShipment(msg: any, firm: Firm, checked = false) {
  if (!checked && !(await isPoster(msg.from || {}, firm))) return;
  if (AUTO_OCR && !hasOcrKey()) {
    return void await notifyOwners(`📷 «${firm.name}» guruhida rasm keldi, lekin uni o'qish uchun GEMINI_API_KEY yoki ANTHROPIC_API_KEY qo'yilmagan.`);
  }
  // Reading a photo takes a while; answer Telegram now and finish in the background.
  await background(readPhoto(msg, firm));
}

async function readPhoto(msg: any, firm: Firm) {
  const sizes = msg.photo;
  const { bytes, mediaType } = await downloadFile(sizes[sizes.length - 1].file_id);
  const sender = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ");
  // Keep the photo itself, exactly as posted, next to the shipments read from it.
  const ext = mediaType.includes("png") ? "png" : "jpg";
  const photo = await storePhoto(`${firm.id}/${docId(msg.chat.id, msg.message_id)}.${ext}`, bytes, mediaType)
    .catch((err) => (console.error("storePhoto", err), undefined));
  const original = { photo, text: (msg.caption || "").trim() || undefined, from: sender, at: msg.date * 1000 };
  if (!AUTO_OCR) {
    // Photos are read by Claude (a scheduled cloud session), not by the bot: keep an empty shipment
    // with the photo so the reader finds it, and tell the owner it is queued.
    const base = docId(msg.chat.id, msg.message_id);
    await upsertEntry({
      id: `${base}-1`, firm: firm.id, kind: "shipment", date: tashkentDate(msg.date), note: "📷 o'qilmagan rasm",
      items: [], total: 0, gross: 0, discountPct: Number(firm.discount_pct) || 0,
      createdAt: msg.date * 1000, source: "telegram", sender, original,
    });
    return void await notifyOwners(`📷 «${firm.name}»: ${sender} ${when(msg.date)} dagi rasm saqlandi. Claude uni o'qib, ro'yxatni kiritadi va shu yerga yozadi.`);
  }
  const base = docId(msg.chat.id, msg.message_id);
  // Saved as unread first, so a photo is never lost if the function is stopped mid-read: the hourly
  // job then picks it up like any other unread photo.
  await upsertEntry({
    id: `${base}-1`, firm: firm.id, kind: "shipment", date: tashkentDate(msg.date), note: "📷 o'qilmagan rasm",
    items: [], total: 0, gross: 0, discountPct: Number(firm.discount_pct) || 0,
    createdAt: msg.date * 1000, source: "telegram", sender, original,
  });
  await oneAtATime(() => ocrPhoto(firm, base, msg.date, sender, original, bytes, mediaType, false));
}

// Photos posted together are read one after another, not all at once: several photos at the same
// moment meant 4 to 6 parallel reads, and the API turned some of them away. A photo waits up to
// OCR_WAIT for the one before it; the lock expires by itself if a run is stopped while holding it.
const OCR_WAIT = 60_000;
const OCR_LOCK = 150_000;
async function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const me = crypto.randomUUID();
  const started = Date.now();
  for (;;) {
    const lock = await getMeta("ocrLock").catch(() => ({}));
    if (!lock?.until || lock.until < Date.now() || Date.now() - started > OCR_WAIT) break;
    await new Promise((r) => setTimeout(r, 3000 + Math.random() * 2000));
  }
  await setMeta("ocrLock", { by: me, until: Date.now() + OCR_LOCK }).catch(() => {});
  try {
    return await fn();
  } finally {
    const lock = await getMeta("ocrLock").catch(() => ({}));
    if (lock?.by === me) await setMeta("ocrLock", { until: 0 }).catch(() => {});
  }
}

// The bot reads photos itself when it has a Gemini or Claude key (Gemini first since 13.12.2026,
// see _shared/ocr.ts). Without any key, photos wait for the hourly Claude session (scripts/photos.py).
const AUTO_OCR = hasOcrKey();

// Reads one list photo into shipments `${base}-1`, `${base}-2`, …; an unread photo leaves one empty
// shipment (so the photo is kept and can be filled in the app), which the hourly job retries.
async function ocrPhoto(
  firm: Firm, base: string, unixDate: number, sender: string, original: any,
  bytes: Uint8Array, mediaType: string, retry: boolean,
): Promise<boolean> {
  // A group shared by several brands: printed invoices with their own prices, split by brand.
  const group = firm.chat_id ? await firmsByChat(firm.chat_id) : [];
  const multi = group.length > 1;
  const priceMaps: Record<string, Record<string, number>> = {};
  const pricesOf = async (f: Firm) => priceMaps[f.id] || (priceMaps[f.id] = await priceMap(f));
  // A retry must never overwrite a shipment that was filled in meanwhile (in the app or by hand).
  const stillUnread = async () => {
    if (!retry) return true;
    const [row] = await rest(`entries?id=eq.${encodeURIComponent(`${base}-1`)}&select=note,items`);
    return !!row && row.note === "📷 o'qilmagan rasm" && !(row.items || []).length;
  };
  const unread = async (why: string) => {
    if (!(await stillUnread())) return;
    const tries = (original.ocrTries || 0) + 1;
    // The last reason is kept on the photo (original.ocrError) so a failure can be looked up later.
    await upsertEntry({
      id: `${base}-1`, firm: firm.id, kind: "shipment", date: tashkentDate(unixDate), note: "📷 o'qilmagan rasm",
      items: [], total: 0, gross: 0, discountPct: Number(firm.discount_pct) || 0,
      createdAt: unixDate * 1000, source: "telegram", sender,
      original: { ...original, ocrTries: tries, ocrError: why, ocrErrorAt: new Date().toISOString() },
    });
    if (!retry) {
      await notifyOwners(`📷 «${firm.name}»: ${why}. Bot bir soatdan keyin yana urinib ko'radi; rasm ilovada saqlandi.`);
    } else if (tries >= RETRY_LIMIT) {
      await notifyOwners(`📷 «${firm.name}»: ${sender} ${when(unixDate)} dagi rasmni ${tries} marta o'qib bo'lmadi (${why}). Ro'yxatni ilovada qo'lda kiriting.`);
    }
  };
  let lists;
  try {
    lists = multi
      ? await readListPhoto(bytesToBase64(bytes), mediaType, group.flatMap((f) => Object.keys(f.prices || {})), INVOICE_HINT)
      : await readListPhoto(bytesToBase64(bytes), mediaType, Object.keys(firm.prices || {}));
  } catch (err) {
    console.error("ocr", ocrErrorText(err));
    await unread(`rasmni o'qib bo'lmadi (${ocrErrorText(err)})`);
    return false;
  }
  if (!lists.length) {
    await unread("rasmda ro'yxat topilmadi");
    return false;
  }
  if (!(await stillUnread())) return false;
  const { ocrTries: _, ocrError: _e, ocrErrorAt: _a, ...kept } = original;
  const lines: string[] = [];
  const doubts: string[] = [];
  let sum = 0;
  // One shipment per list, or in a brand group one per list and brand.
  const docs: { f: Firm; l: (typeof lists)[number]; read: (typeof lists)[number]["items"] }[] = [];
  const unknown: string[] = [];
  // A line whose brand matches no firm of the group is never dropped: it goes to the group's main
  // firm (the first by sort, e.g. Timson, which also sells other Chinese brands) and the owner is told.
  const main = group[0];
  const brandIn = (name: string) => brandOf(name, group) || main;
  for (const l of lists) {
    if (!multi) { docs.push({ f: firm, l, read: l.items }); continue; }
    for (const f of group) {
      const read = l.items.filter((it) => brandIn(it.name)?.id === f.id);
      if (read.length) docs.push({ f, l, read });
    }
    for (const it of l.items) if (!brandOf(it.name, group)) unknown.push(`• ${it.name} — ${fmt(it.qty)} ta`);
  }
  if (!docs.length) {
    await unread("rasmdagi tovarlarning brendi aniqlanmadi");
    if (unknown.length) await notifyOwners(`Rasmdagi qatorlar:\n${unknown.join("\n")}`);
    return false;
  }
  if (unknown.length) doubts.push(`• Yangi brend, «${main.name}» hisobiga yozildi (boshqa firmaniki bo'lsa ilovada ko'chiring):\n${unknown.join("\n")}`);
  for (const [i, { f, l, read }] of docs.entries()) {
    for (const it of read) if (it.doubt) doubts.push(`• ${l.counterparty || "?"}: ${it.name} — ${it.doubt}`);
    const prices = await pricesOf(f);
    // Printed invoices carry their own price; otherwise the firm's price list.
    const items = read.map(({ doubt: _d, ...it }) => ({ ...it, price: (multi && it.price) || prices[norm(it.name)] || 0 }));
    const { gross, total } = shipmentTotals(items, f.discount_pct);
    const date = l.date || tashkentDate(unixDate);
    await upsertEntry({
      id: `${base}-${i + 1}`,
      firm: f.id,
      kind: "shipment",
      date,
      note: l.counterparty,
      items,
      total,
      gross,
      discountPct: Number(f.discount_pct) || 0,
      createdAt: unixDate * 1000 + i,
      source: "telegram",
      sender,
      original: kept,
    });
    sum += total;
    const noPrice = items.filter((it) => !it.price).length;
    const qty = items.reduce((s, it) => s + it.qty, 0);
    lines.push(`• ${multi ? f.name + ", " : ""}${l.counterparty || "?"} (${ddmm(date)}): ${items.length} xil, ${fmt(qty)} ${unitOf(f)} →${fmt(total)} $${noPrice ? ` (${noPrice} tasi narxsiz)` : ""}`);
  }
  const t = await getMeta("telegram");
  await setMeta("telegram", { ...t, lastRun: new Date().toISOString(), lastError: "", lastShipmentAt: new Date().toISOString() });
  const disc = !multi && firm.discount_pct ? `, −${fmt(firm.discount_pct)}% bilan` : "";
  const head = retry ? `📷 «${firm.name}»: ${sender} ${when(unixDate)} dagi rasm qayta urinishda o'qildi${disc}` : `📷 «${firm.name}» rasmi o'qildi${disc}`;
  const check = doubts.length ? `\n\n⚠️ Rasmda shu sonlar aniq emas, tekshirib qo'ying:\n${doubts.join("\n")}` : "";
  await notifyOwners(`${head}:\n${lines.join("\n")}\nJami: ${fmt(sum)} $${check}\n\nXato bo'lsa ilovada «Tahrirlash» bilan tuzating.`);
  return true;
}

const RETRY_LIMIT = 5;

const unitOf = (f: Firm) => (f.unit === "dona" ? "ta" : "k");

// Which brand of a shared group a product line belongs to: its name holds the brand's name or an alias.
function brandOf(name: string, group: Firm[]): Firm | undefined {
  const n = norm(name);
  return group.find((f) => [f.name, ...(f.aliases || [])].some((a) => a && n.includes(norm(a))));
}

// Posts in a group shared by several brands. The poster (or the owner) posts invoice photos and
// payments; a payment names its brand («Timson naqd 500$»), otherwise the bot asks with buttons.
async function brandGroupPost(msg: any, text: string, group: Firm[], edited: boolean) {
  const from = msg.from || {};
  if (from.is_bot) return;
  const owner = OWNER_IDS.includes(from.id);
  if (owner && FIRM_CMD_RE.test(text)) return void await linkGroup(msg, text.match(FIRM_CMD_RE)![1].trim());
  let poster = false;
  for (const f of group) if (await isPoster(from, f)) poster = true;
  if (!owner && !poster) return;
  if (msg.photo) {
    if (edited) return void await photoEdited(msg, group[0]);
    return void await photoShipment(msg, group[0], true);
  }
  if (!text) return;
  if (owner && CANCEL_RE.test(text)) return void await cancel(msg, text, false);
  await payment(msg, text, false, null, edited, group);
}

// «qayta o'qi» from the owner: retry unread photos right away instead of waiting for the hourly job.
async function rereadNow(chatId: number) {
  if (!AUTO_OCR) {
    const rows = await rest(`entries?kind=eq.shipment&note=eq.${encodeURIComponent("📷 o'qilmagan rasm")}&select=id`);
    return void await send(chatId, rows.length ? `📷 ${rows.length} ta rasm navbatda, Claude ularni o'qib kiritadi.` : "O'qilmagan rasm yo'q ✅");
  }
  const rows = await rest(`entries?kind=eq.shipment&note=eq.${encodeURIComponent("📷 o'qilmagan rasm")}&select=id`);
  if (!rows.length) return void await send(chatId, "O'qilmagan rasm yo'q ✅");
  await send(chatId, `🔄 ${rows.length} ta o'qilmagan rasmni qayta o'qiyapman, natijasini shu yerga yozaman.`);
  await background((async () => {
    await retryUnreadPhotos(true);
    const left = await rest(`entries?kind=eq.shipment&note=eq.${encodeURIComponent("📷 o'qilmagan rasm")}&select=id`);
    if (left.length) await send(chatId, `⏳ ${left.length} ta rasm hali o'qilmadi (o'qish xizmati band bo'lishi mumkin). Bot har soatda yana urinadi, yoki birozdan keyin yana «qayta o'qi» deb yozing.`);
  })());
}

// Photos left unread (OCR busy or down), retried once an hour from the same hourly job.
async function retryUnreadPhotos(manual = false) {
  if (!AUTO_OCR || !hasOcrKey()) return;
  const rows: Entry[] = (await rest(`entries?kind=eq.shipment&source=eq.telegram&note=eq.${encodeURIComponent("📷 o'qilmagan rasm")}&select=*&order=created_at.asc`))
    .map(rowToEntry)
    .filter((e: Entry) => e.original?.photo && !e.original?.deletedAt && !(e.items || []).length && (manual || ((e.original as any).ocrTries || 1) < RETRY_LIMIT)
      // A photo posted in the last 10 minutes with no failed try yet is still being read.
      && ((e.original as any).ocrTries || Date.now() - (e.original!.at || 0) > 600_000));
  if (!rows.length) return;
  const firms = await listFirms();
  const started = Date.now();
  for (const e of rows) {
    if (Date.now() - started > 60_000) break; // stay well inside the function's time limit
    const firm = firms.find((f) => f.id === e.firm);
    if (!firm) continue;
    const { bytes, mediaType } = await loadPhoto(e.original!.photo!);
    await oneAtATime(() => ocrPhoto(firm, e.id.replace(/-1$/, ""), Math.floor((e.original!.at || e.createdAt || Date.now()) / 1000),
      e.sender || e.original!.from || "", e.original, bytes, mediaType, true));
  }
}

async function photoEdited(msg: any, firm: Firm) {
  const from = msg.from || {};
  if (!(await isPoster(from, firm))) return;
  const base = docId(msg.chat.id, msg.message_id);
  const rows = await rest(`entries?or=(id.eq.${base},id.like.${base}-*)&select=id`);
  if (!rows.length) return;
  await notifyOwners(`✏️ «${firm.name}»: ${who(from)} ${when(msg.date)} dagi rasmli yukni o'zgartirdi.`
    + `\nBot rasmni qayta o'qimadi: ilovada «Asli» bilan solishtirib, kerak bo'lsa yukni tuzating.`);
}

// ---------- deleted posts ----------
// Runs at most once an hour, riding on whatever update arrives (the groups are busy enough).
async function maybeCheckDeleted() {
  const t = await getMeta("deletedCheck");
  if (t.at && Date.now() - Date.parse(t.at) < 3600_000) return;
  await setMeta("deletedCheck", { at: new Date().toISOString() });
  await checkDeleted().catch((err) => console.error("checkDeleted", err));
  await retryUnreadPhotos().catch((err) => console.error("retryUnreadPhotos", err));
}

// Telegram never tells a bot that a message was deleted. Clearing the bot's (absent) reaction on a
// post changes nothing that people can see, but fails with "message to react not found" once the post
// is gone, so it tells us which recent shipment posts were deleted.
async function checkDeleted(): Promise<number> {
  const since = tashkentDate(Date.now() / 1000 - 60 * 86400);
  const rows: Entry[] = (await rest(
    `entries?kind=eq.shipment&source=eq.telegram&id=like.tg-*&date=gte.${since}&select=*&order=created_at.asc`,
  )).map(rowToEntry).filter((e: Entry) => !e.original?.deletedAt);
  const posts = new Map<string, Entry[]>();
  for (const e of rows) {
    const m = e.id.match(/^tg-(\d+)-(\d+)(?:-\d+)?$/);
    if (!m) continue;
    const key = `${m[1]}-${m[2]}`;
    posts.set(key, [...(posts.get(key) || []), e]);
  }
  const firms = await listFirms();
  for (const [key, list] of posts) {
    const [chat, msgId] = key.split("-").map(Number);
    const r = await tg("setMessageReaction", { chat_id: -chat, message_id: msgId, reaction: [] });
    if (r?.ok || !/message to react not found/i.test(r?.description || "")) continue;
    const at = Date.now();
    for (const e of list) {
      await rest(`entries?id=eq.${encodeURIComponent(e.id)}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ original: { ...(e.original || {}), deletedAt: at } }),
      });
    }
    const e0 = list[0], o = e0.original || {};
    const firm = firms.find((f) => f.id === e0.firm)?.name || e0.firm;
    const sum = list.reduce((s, e) => s + (e.total || 0), 0);
    await notifyOwners(`🗑 «${firm}»: ${o.from || e0.sender || "yuk tashlovchi"} ${o.at ? when(o.at / 1000) : e0.date} dagi yuk xabarini Telegramdan o'chirdi.`
      + (o.text ? `\n«${o.text.slice(0, 300)}»` : o.photo ? "\n(rasm edi)" : "")
      + `\n\nIlovada bu yuk hali turibdi: ${fmt(sum)} $. Haqiqatan bekor bo'lgan bo'lsa, ilovada o'chiring.`);
  }
  return posts.size;
}

// ---------- ombor (sklad): SA Turkmenistan, boxes per SKU, no money ----------
type StockRow = { id: string; firm: string; kind: string; date: string; party: string; items: { sku: string; qty: number; doubt?: string }[]; created_at: number; original?: any };

const SKLAD_PHOTO_HINT =
  "This photo is a page of a warehouse notebook, not a price list. Each record: first line the date (dd.mm.yy), " +
  "next line the customer name — or «Приход»/«Prixod» for incoming stock, or «Возврат»/«Vozvrat» (then the customer) for a return — " +
  "then lines like «SA 5л 60», «SA 2л 30», «SA5 70»: the brand SA, a volume in litres, and the number of boxes. " +
  "Use the customer (or Приход / Возврат <customer>) as counterparty. Give each item name without the SA prefix, e.g. 5л, 2л, 1.5л, 3л к/н, спрей.";

async function stockRows(firmId: string): Promise<StockRow[]> {
  return await rest(`stock_docs?firm=eq.${encodeURIComponent(firmId)}&select=*&order=date.asc,created_at.asc`);
}

// Moves before the opening stock's date are already inside it, so they are kept but not counted.
function counted(rows: StockRow[]) {
  const opening = rows.find((r) => r.kind === "opening");
  return { opening, rows: rows.filter((r) => r.kind === "opening" || !opening || r.date >= opening.date) };
}

async function isSkladPoster(from: any, firm: Firm) {
  if (from.is_bot) return false;
  if ((firm.poster_ids || []).map(Number).includes(from.id)) return true;
  const name = [from.first_name, from.last_name, from.username].filter(Boolean).join(" ");
  return !!firm.poster_name && new RegExp(firm.poster_name, "i").test(name);
}

async function skladPost(msg: any, firm: Firm, edited: boolean) {
  const from = msg.from || {};
  if (!(await isSkladPoster(from, firm))) return;
  if (msg.photo) {
    if (edited) return void await notifyOwners(`✏️ «${firm.name}»: ${who(from)} ${when(msg.date)} dagi rasmni o'zgartirdi. Rasm qayta o'qilmadi, kerak bo'lsa menga ayting.`);
    return void await background(skladPhoto(msg, firm));
  }
  const text = (msg.text || "").trim();
  if (!text) return;
  const base = docId(msg.chat.id, msg.message_id);
  const before: StockRow[] = edited ? await rest(`stock_docs?id=like.${base}-*&select=*&order=created_at.asc`) : [];
  const docs = parseSklad(text);
  if (!docs.length) {
    if (before.length) await notifyOwners(`✏️ «${firm.name}»: ${who(from)} ${when(msg.date)} dagi xabarni o'zgartirdi, endi u ro'yxatga o'xshamaydi:\n«${text}»\nOmbordagi yozuv o'zgarmadi.`);
    return;
  }
  const prev = before[0]?.original;
  const history = prev?.text && prev.text !== text ? [...(prev.history || []), { text: prev.text, at: prev.editedAt || prev.at }] : prev?.history || [];
  const original = { text, from: who(from), at: msg.date * 1000, ...(msg.edit_date ? { editedAt: msg.edit_date * 1000 } : {}), ...(history.length ? { history } : {}) };
  await saveSklad(firm, base, docs, msg.date, who(from), original, before);
}

async function skladPhoto(msg: any, firm: Firm) {
  const base = docId(msg.chat.id, msg.message_id);
  const sender = who(msg.from || {});
  const sizes = msg.photo;
  const { bytes, mediaType } = await downloadFile(sizes[sizes.length - 1].file_id);
  const photo = await storePhoto(`${firm.id}/${base}.${mediaType.includes("png") ? "png" : "jpg"}`, bytes, mediaType)
    .catch((err) => (console.error("storePhoto", err), undefined));
  const original = { photo, text: (msg.caption || "").trim() || undefined, from: sender, at: msg.date * 1000 };
  if (!AUTO_OCR) return void await notifyOwners(`📷 «${firm.name}»: ${sender} ${when(msg.date)} dagi rasm saqlandi, lekin bot rasm o'qiy olmaydi (ANTHROPIC_API_KEY yo'q).`);
  const known = [...new Set([...Object.values(firm.skus || {}).flatMap((c) => c.aliases || []), ...(await stockRows(firm.id)).flatMap((r) => r.items.map((i) => i.sku))])];
  let lists;
  try {
    lists = await readListPhoto(bytesToBase64(bytes), mediaType, known, SKLAD_PHOTO_HINT);
  } catch (err) {
    console.error("sklad ocr", err);
    return void await notifyOwners(`📷 «${firm.name}»: ${sender} ${when(msg.date)} dagi rasmni o'qiy olmadim (${String(err).slice(0, 80)}). Iltimos, matn qilib yuboring.`);
  }
  const docs: SkladDoc[] = [];
  for (const l of lists) {
    // Reuse the text parser on the header so «Приход» / «Возврат Алишер» get the right kind.
    const head = parseSklad(`${l.counterparty}\n1`)[0] || { kind: "out", party: l.counterparty };
    docs.push({
      kind: head.kind, date: l.date, party: head.kind === "in" ? "Prixod" : head.party,
      items: l.items.map((i) => ({ sku: skuKey(i.name), qty: i.qty, ...(i.doubt ? { doubt: i.doubt } : {}) })),
    });
  }
  if (!docs.length) return void await notifyOwners(`📷 «${firm.name}»: ${sender} ${when(msg.date)} dagi rasmda ro'yxat topilmadi. Rasmni tekshiring.`);
  await saveSklad(firm, base, docs, msg.date, sender, original, []);
}

async function saveSklad(firm: Firm, base: string, docs: SkladDoc[], unixDate: number, sender: string, original: any, before: StockRow[]) {
  // Catalogue name for each line. A misspelling that fits one product only is booked to it;
  // anything else stays as written and the owner picks the product with buttons (owner, 10.12.2026:
  // «Са 5л опалсквтел» / «Са 450 парошк» had become new products).
  const cat = firm.skus || {};
  const guessed: string[] = [];
  docs = docs.map((d) => ({
    ...d,
    items: d.items.map((i) => {
      const exact = exactSku(i.sku, cat);
      if (exact) return { ...i, sku: exact };
      const f = fuzzySku(i.sku, cat);
      if (f.sure) {
        guessed.push(`🔎 «${i.sku}» → ${f.sure} deb oldim (noto'g'ri bo'lsa ayting).`);
        return { ...i, sku: f.sure };
      }
      return { ...i, ask: f.options.slice(0, 3) };
    }),
  }));
  const all = await stockRows(firm.id);
  const ids: string[] = [];
  const lines: string[] = [];
  const warn: string[] = [];
  const opening = all.find((r) => r.kind === "opening");
  for (const [i, d] of docs.entries()) {
    const id = `${base}-${i + 1}`;
    const date = d.date || tashkentDate(unixDate);
    ids.push(id);
    await rest("stock_docs?on_conflict=id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ id, firm: firm.id, kind: d.kind, date, party: d.party, items: d.items, source: "telegram", sender, original, created_at: unixDate * 1000 + i, updated_at: new Date().toISOString() }),
    });
    lines.push(`${KIND_LABEL[d.kind]} ${ddmm(date)}${d.party && d.kind !== "in" ? ` — ${d.party}` : ""}: ${itemsText(d.items)}`);
    for (const it of d.items) {
      if (it.doubt) warn.push(`⚠️ ${d.party || KIND_LABEL[d.kind]}: ${it.sku} — ${it.doubt}`);
    }
    if (opening && date < opening.date) warn.push(`ℹ️ Sana ${ddmm(date)} ostatkadan (${ddmm(opening.date)}) oldin — qoldiqqa qo'shilmadi.`);
    if (!d.party && d.kind === "out") warn.push("⚠️ Mijoz nomi yozilmagan.");
  }
  for (const b of before) if (!ids.includes(b.id)) await rest(`stock_docs?id=eq.${encodeURIComponent(b.id)}`, { method: "DELETE" });

  const stock = stockOf(counted(await stockRows(firm.id)).rows);
  const touched = [...new Set(docs.flatMap((d) => d.items.map((i) => i.sku)))];
  for (const k of touched) if ((stock[k] || 0) < 0 && opening) warn.push(`❗ ${k} qoldig'i manfiy: ${stock[k]}`);
  const head = before.length ? `✏️ «${firm.name}»: ${sender} ${when(unixDate)} dagi xabarni o'zgartirdi. Oldin: ${before.map((b) => itemsText(b.items)).join("; ")}` : `📦 «${firm.name}» · ${sender} ${when(unixDate)}`;
  await notifyOwners([
    head, ...lines, "",
    opening ? `Qoldiq: ${touched.map((k) => `${k} ${stock[k] || 0}`).join(" · ")}` : "Ostatka hali kiritilmagan, qoldiq hisoblanmadi.",
    ...(warn.length || guessed.length ? ["", ...guessed, ...warn] : []),
  ].join("\n"));
  for (const [i, d] of docs.entries()) {
    for (const [n, it] of d.items.entries()) if ((it as any).ask) await askSku(firm, `${base}-${i + 1}`, n, d.party || KIND_LABEL[d.kind], it as any);
  }
}

// «Qaysi tovar?» with one button per likely product and one for a new product.
async function askSku(firm: Firm, docId: string, n: number, party: string, it: { sku: string; qty: number; ask: string[] }) {
  const rows = it.ask.map((name, k) => [{ text: `→ ${name}`, callback_data: `sku:${docId}:${n}:${k}` }]);
  rows.push([{ text: "🆕 Yangi tovar", callback_data: `sku:${docId}:${n}:new` }]);
  for (const id of OWNER_IDS) {
    await send(id, `❓ «${firm.name}» · ${party}: «${it.sku}» — ${fmt(it.qty)} korobka.\nBunday tovar ro'yxatda yo'q. Qaysi tovar? Tanlaganingiz keyingi safar o'zi taniladi.`, undefined,
      { reply_markup: { inline_keyboard: rows } }).catch(() => {});
  }
}

// Owner's answer: put the line on the chosen product and remember the spelling as its alias,
// or keep it as a new product in the catalogue. Other lines with the same spelling move too.
async function answerSku(data: string): Promise<string> {
  const [, docId, nStr, pick] = data.split(":");
  const [doc] = await rest(`stock_docs?id=eq.${encodeURIComponent(docId)}&select=*`) as StockRow[];
  const it = doc?.items?.[Number(nStr)] as any;
  if (!doc || !it) return "Bu yozuv topilmadi (xabar o'zgargan bo'lishi mumkin).";
  const firm = (await listFirms()).find((f) => f.id === doc.firm);
  if (!firm) return "Firma topilmadi.";
  const written = it.sku as string;
  const skus = { ...(firm.skus || {}) };
  let target: string;
  if (pick === "new") {
    target = written;
    skus[target] = skus[target] || { aliases: [] };
  } else {
    target = (it.ask || [])[Number(pick)];
    if (!target || !skus[target]) return "Bu tovar ro'yxatda topilmadi.";
    const al = skus[target].aliases || [];
    if (!al.some((a) => a.toLowerCase() === written.toLowerCase())) skus[target] = { ...skus[target], aliases: [...al, written] };
  }
  await updateFirm(firm.id, { skus });
  let moved = 0;
  for (const r of await stockRows(firm.id)) {
    if (!r.items.some((x: any) => x.sku === written)) continue;
    const items = r.items.map((x: any) => {
      if (x.sku !== written) return x;
      moved++;
      const { ask: _a, ...rest_ } = x;
      return { ...rest_, sku: target };
    });
    await rest(`stock_docs?id=eq.${encodeURIComponent(r.id)}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ items, updated_at: new Date().toISOString() }) });
  }
  return pick === "new" ? `🆕 «${written}» yangi tovar sifatida qoldi (${moved} qator).` : `✅ «${written}» → ${target} (${moved} qator ko'chirildi). Keyingi safar o'zi taniladi.`;
}

function skladFirm(firms: Firm[], hint: string) {
  const h = norm(hint);
  const sk = firms.filter((f) => f.kind === "sklad");
  return sk.find((f) => h && (norm(f.name) === h || f.id === h)) || sk[0];
}

async function skladReport(chatId: number, rest_: string) {
  const firm = skladFirm(await listFirms(), "");
  if (!firm) return void await send(chatId, "Ombor firmasi yo'q.");
  const day = rest_.match(/(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?/);
  const today = tashkentDate(Date.now() / 1000);
  const date = day ? `${day[3] ? (day[3].length === 2 ? "20" + day[3] : day[3]) : today.slice(0, 4)}-${day[2].padStart(2, "0")}-${day[1].padStart(2, "0")}` : today;
  const { opening, rows } = counted(await stockRows(firm.id));
  const stock = stockOf(rows);
  // Catalogue order by code (as in the owner's stock list), then anything new.
  const codeOf = (k: string) => firm.skus?.[k]?.code || "99999";
  // Products with nothing left are not listed (owner, 24.10).
  const skus = Object.keys(stock).filter((k) => stock[k] !== 0).sort((a, b) => codeOf(a).localeCompare(codeOf(b)) || a.localeCompare(b));
  const dayRows = rows.filter((r) => r.date === date && r.kind !== "opening");
  const sum = (kind: string) => itemsText(Object.entries(stockOf(dayRows.filter((r) => r.kind === kind).map((r) => ({ kind: "in", items: r.items })))).map(([sku, qty]) => ({ sku, qty }))) || "—";
  const out = [
    `📦 ${firm.name} ombori`,
    opening ? `Qoldiq (korobka), ostatka ${ddmm(opening.date)} dan:` : "Ostatka hali kiritilmagan («ostatka» buyrug'i). Harakatlar yig'indisi:",
    ...(skus.length ? skus.map((k) => `  ${k} — ${fmt(stock[k])}`) : ["  —"]),
    "",
    `${ddmm(date)}: chiqim ${sum("out")} · prixod ${sum("in")} · vozvrat ${sum("return")}${dayRows.some((r) => r.kind === "adjust") ? ` · tuzatish ${sum("adjust")}` : ""}`,
    ...dayRows.map((r) => `  ${KIND_LABEL[r.kind as keyof typeof KIND_LABEL]}${r.party && r.kind !== "in" ? ` ${r.party}` : ""}: ${itemsText(r.items)}`),
    "",
    tashkentNow(),
  ];
  await send(chatId, out.join("\n"));
}

// «ostatka [SA]\n18.10.26\nСа 5л 1000\nСа 2л 300» — replaces the opening stock.
async function skladOpening(msg: any, body: string) {
  const firms = await listFirms();
  const [first, ...more] = body.split(/\r?\n/);
  const firm = skladFirm(firms, first.trim());
  if (!firm) return void await send(msg.chat.id, "Ombor firmasi yo'q.");
  // The first line may just name the firm («ostatka SA»); everything else is the list.
  const namesFirm = firms.some((f) => f.kind === "sklad" && norm(f.name) === norm(first.trim()));
  const docs = parseSklad((namesFirm ? "" : first + "\n") + more.join("\n"));
  const items: Record<string, number> = {};
  for (const d of docs) for (const it of d.items) {
    const k = canonical(it.sku, firm.skus || {});
    items[k] = (items[k] || 0) + it.qty;
  }
  if (!Object.keys(items).length) return void await send(msg.chat.id, "Ostatkani shunday yozing:\nostatka\n18.10.26\nСа 5л 1000\nСа 2л 300");
  const date = docs.find((d) => d.date)?.date || tashkentDate(msg.date);
  await rest("stock_docs?on_conflict=id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ id: `${firm.id}-opening`, firm: firm.id, kind: "opening", date, party: "", items: Object.entries(items).map(([sku, qty]) => ({ sku, qty })), source: "telegram", sender: who(msg.from || {}), original: { text: body, at: msg.date * 1000 }, created_at: msg.date * 1000, updated_at: new Date().toISOString() }),
  });
  await skladReport(msg.chat.id, ddmm(date));
}

// ---------- dealers (dillerlar): group «Хисоб китоблар» ----------
// Muhammad / Abdurahim aka write cash payments as text; Izzat aka posts invoices, notes and notebook
// pages as photos. Everything else (the owner's cash-order screenshots, chat) is only kept in inbox.
const CUR_LABEL: Record<Cur, string> = { usd: "$", uzs: "so'm", tim: "$ (Timson)" };
const money = (v: number, cur: Cur) => `${fmt(v)} ${CUR_LABEL[cur]}`;
const CUR_NAME: Record<Cur, string> = { usd: "Dollar", tim: "Timson", uzs: "So'm" };
// «Dollar: 32 146 $ → − 5 000 $ → 27 146 $» and all three balances of the dealer, for the owner's DM.
async function dealerState(dealerId: string, cur: Cur, entryId: string): Promise<string> {
  const all = await listDealerEntries(dealerId);
  const after = balanceOf(all, dealerId, cur);
  const before = balanceOf(all.filter((e) => e.id !== entryId), dealerId, cur);
  const d = Math.round((after - before) * 100) / 100;
  const move = d ? `${CUR_NAME[cur]}: ${money(before, cur)} → ${d < 0 ? "−" : "+"} ${money(Math.abs(d), cur)} → ${money(after, cur)}` : `${CUR_NAME[cur]}: ${money(after, cur)} (qoldiq o'zgarmadi)`;
  const tot = (["usd", "tim", "uzs"] as Cur[]).map((c) => `${CUR_NAME[c]} ${money(balanceOf(all, dealerId, c), c)}`).join(" · ");
  return `${move}\nHamma qarzi: ${tot}`;
}

async function dealerFor(written: string, dealers: Dealer[]): Promise<{ dealer: Dealer; isNew: boolean; sure: boolean }> {
  const m = matchDealer(written, dealers);
  if (m) {
    // Remember a new spelling, so the next post with it matches straight away.
    const spelled = written.trim().replace(/\s+/g, " ");
    if (m.sure && spelled && ![m.dealer.name, ...(m.dealer.aliases || [])].some((n) => norm(n) === norm(spelled))) {
      await rest(`dealers?id=eq.${encodeURIComponent(m.dealer.id)}`, {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ aliases: [...(m.dealer.aliases || []), spelled].slice(-20) }),
      }).catch(() => {});
    }
    return { dealer: m.dealer, isNew: false, sure: m.sure };
  }
  const d = await createDealer(written.trim().replace(/\s+/g, " "));
  dealers.push(d);
  return { dealer: d, isNew: true, sure: false };
}

async function dealersPost(msg: any, cfg: any, edited: boolean) {
  const from = msg.from || {};
  if (from.is_bot) return;
  // A reply to a booked post (the owner's cash-order screenshot, a «✅», a correction) is kept with that
  // entry, so the app shows the whole conversation as it looked in the group.
  const rt = msg.reply_to_message;
  if (rt && !(msg.text && (parseKassa(msg.text) || parseKurs(msg.text) || /prixod/i.test(msg.text)))) {
    const rows: any[] = await rest(`dealer_entries?id=like.${docId(msg.chat.id, rt.message_id)}*&select=id,original`);
    if (rows.length) return void await dealerReply(msg, rows);
  }
  const name = [from.first_name, from.last_name, from.username].filter(Boolean).join(" ");
  const is = (re?: string) => !!re && new RegExp(re, "i").test(name);
  if (msg.photo) {
    if (!is(cfg.photos)) return;
    if (edited) return void await notifyOwners(`✏️ Dillerlar: ${who(from)} ${when(msg.date)} dagi rasmni o'zgartirdi. Rasm qayta o'qilmadi, kerak bo'lsa ilovada tuzating.`);
    return void await background(oneAtATime(() => dealerPhoto(msg)));
  }
  const text = (msg.text || msg.caption || "").trim();
  if (!text) return;
  if (/prixod/i.test(text)) return void await dealerPrixod(msg, text, edited);
  if (!is(cfg.kassa)) return;
  if (parseKurs(text)) return void await dealerKurs(msg, text, edited);
  const id = docId(msg.chat.id, msg.message_id);
  const [old] = await rest(`dealer_entries?id=eq.${id}&select=*`);
  const k = parseKassa(text);
  if (!k) {
    const rec = (await rest(`meta?key=eq.${prxKey(id)}&select=value`))[0]?.value;
    if (rec) {
      await undoPrixod(id, rec, true);
      await notifyOwners(`✏️ Dillerlar: ${who(from)} firma kassasi xabarini o'zgartirdi, endi u kassaga o'xshamaydi. Oldingi yozuv olib tashlandi.`);
    }
    if (old) {
      await deleteDealerEntries(id);
      await notifyOwners(`✏️ Dillerlar: ${who(from)} kassa xabarini o'zgartirdi, endi u kassaga o'xshamaydi:\n«${text}»\nOldingi yozuv (${money(old.amount, old.cur)}) o'chirildi.`);
    }
    return;
  }
  // Written to a firm's name (Air, Doctor/Фреш, Morfose, Timson…): cash to that firm, never a new dealer.
  const firmId = kassaFirmId(k.name, await listFirms());
  if (firmId) {
    if (old) await deleteDealerEntries(id);
    await rest(`meta?key=eq.${kqKey(id)}`, { method: "DELETE" }).catch(() => {});
    return void await firmKassa(msg, text, k, edited, firmId);
  }
  const dealers = await listDealers();
  const m = matchDealer(k.name, dealers);
  const was = old && dealers.find((d) => d.id === old.dealer);
  // A name that is no dealer and no firm: ask the owner instead of opening a new dealer.
  if (!m && !was) return void await askKassaWho(msg, text, k, edited);
  await bookDealerKassa(msg, text, k, old, edited, m ? await dealerFor(k.name, dealers) : { dealer: was as Dealer, isNew: false, sure: true });
}

async function bookDealerKassa(msg: any, text: string, k: Kassa, old: any, edited: boolean, f: { dealer: Dealer; isNew: boolean; sure: boolean }) {
  const from = msg.from || {};
  const id = docId(msg.chat.id, msg.message_id);
  const { dealer, isNew, sure } = f;
  const prev = old?.original;
  const history = prev?.text && prev.text !== text ? [...(prev.history || []), { text: prev.text, at: prev.editedAt || prev.at }] : prev?.history || [];
  const doubt = isNew ? `yangi diller «${dealer.name}» ochildi` : !sure ? `«${k.name}» kimligi aniq emas, ${dealer.name} deb yozildi` : null;
  // A dollar kassa that names no debt goes where the dealer owes (owner, 22.12): the general $ debt, or the
  // Timson debt when only that one is open. An edited post keeps the currency it (or the owner) already has.
  let cur: Cur = k.cur, why = "";
  if (!k.curSaid && k.cur === "usd") {
    if (old && old.dealer === dealer.id && (old.cur === "usd" || old.cur === "tim")) cur = old.cur;
    else {
      const all = (await listDealerEntries(dealer.id)).filter((e) => e.id !== id);
      const usd = balanceOf(all, dealer.id, "usd"), tim = balanceOf(all, dealer.id, "tim");
      if (usd <= 0.004 && tim > 0.004) { cur = "tim"; why = `ℹ️ Dollarda qarzi yo'q, Timsonda ${money(tim, "tim")} qarzi bor edi, shuning uchun Timsondan ayirildi.`; }
    }
  }
  await upsertDealerEntry({
    id, dealer: dealer.id, cur, kind: "payment", method: "naqd", date: k.date || tashkentDate(msg.date),
    amount: k.amount, note: k.mark ? `Kassa ${k.mark}` : "Kassa", doubt, source: "telegram", sender: who(from),
    original: { text, from: who(from), at: msg.date * 1000, ...(msg.edit_date ? { editedAt: msg.edit_date * 1000 } : {}), ...(history.length ? { history } : {}) },
    created_at: old?.created_at ?? msg.date * 1000,
  });
  await react(msg);
  const state = await dealerState(dealer.id, cur, id);
  if (edited && old) {
    await notifyOwners(`✏️ Dillerlar: kassa o'zgartirildi. ${dealer.name}: ${money(old.amount, old.cur)} → ${money(k.amount, cur)}.\n${state}`);
  } else if (!old) {
    await notifyOwners(`💵 Kassa: ${dealer.name} (${who(from)})\n${state}${why ? `\n${why}` : ""}${doubt ? `\n⚠️ ${doubt}. Noto'g'ri bo'lsa ilovada «Dillerlar» bo'limida tuzating.` : ""}`);
  }
}

// ---- bank transfers: Izzat aka's «Prixod» (so'm) waits for Abdurahim's kurs of that day ----
const roundUsd = (v: number) => Math.round(v * 100) / 100;
async function dealerRates(): Promise<Record<string, number>> {
  return (await getMeta("dealerRates").catch(() => null)) || {};
}
const fmtDay = (iso: string) => iso.split("-").reverse().join(".");

// Non-dealer payers (the owner's own accounts, e.g. «Алишер»): their transfers come off the firm only.
const IGNORE_PAYERS_DEFAULT = ["алишер", "alisher"];
async function ignoredPayer(payer: string): Promise<boolean> {
  const m = await getMeta("dealersIgnorePayers").catch(() => null);
  const list: string[] = Array.isArray(m) ? m : IGNORE_PAYERS_DEFAULT;
  const n = norm(payer);
  return !!n && list.some((x) => norm(x) && n.includes(norm(x)));
}
// «Доктор-Фреш» → doctor, «Тимсон» → timson, «Air/Айр» → air.
function prixodFirm(text: string, firms: Firm[]): Firm | null {
  const id = TIMSON_RE.test(text) ? "timson" : /(доктор|doctor|doktor)/i.test(text) ? "doctor" : /(^|[^\p{L}])(air|айр|эйр)([^\p{L}]|$)/iu.test(text) ? "air" : "";
  return firms.find((f) => f.id === id) || firms.find((f) => text && norm(text).includes(norm(f.name))) || null;
}

// Each «Prixod» is kept as meta row prx-<msg id> = Prixod record. Nothing is taken off until the owner
// presses «Tasdiqlash» on that day's list, which the bot sends once the day's kurs is known.
type PrixodRec = {
  date: string; sum: number; firmText: string; firmId: string | null; payer: string; bankPayer: string;
  dealer: string | null; cur: Cur; status: "pending" | "done"; rate: number | null; amount: number; at: number; from: string;
  method?: "naqd" | "perechisleniya"; usd?: number | null;  // usd: a dollar kassa, needs no kurs
};
const prxKey = (id: string) => `prx-${id}`;
async function prixodsOf(date: string): Promise<{ id: string; r: PrixodRec }[]> {
  const rows: any[] = await rest(`meta?key=like.prx-*&value->>date=eq.${date}&select=key,value`);
  return rows.map((x) => ({ id: String(x.key).slice(4), r: x.value as PrixodRec }));
}

async function dealerPrixod(msg: any, text: string, edited: boolean) {
  const id = docId(msg.chat.id, msg.message_id);
  const [old] = await rest(`dealer_entries?id=eq.${id}&select=*`);
  const oldRec: PrixodRec | null = (await rest(`meta?key=eq.${prxKey(id)}&select=value`))[0]?.value || null;
  const p = parsePrixod(text);
  if (!p) {
    if (old || oldRec) {
      await undoPrixod(id, oldRec);
      await notifyOwners(`✏️ Dillerlar: prixod xabari o'zgartirildi va endi o'qilmayapti. Oldingi yozuv (${oldRec?.payer || old?.dealer}, ${fmt(Number(oldRec?.sum || old?.sum_uzs))} so'm) olib tashlandi.`);
    } else {
      await notifyOwners(`❓ Dillerlar: Prixod xabarini o'qiy olmadim:\n«${text.slice(0, 400)}»\nKerak bo'lsa ilovada qo'lda kiriting.`);
    }
    return;
  }
  const date = p.date || tashkentDate(msg.date);
  const firms = await listFirms();
  const firm = prixodFirm(p.firm, firms);
  const cur: Cur = TIMSON_RE.test(p.firm) ? "tim" : "usd";  // money that went to Timson pays off the Timson debt
  const notDealer = await ignoredPayer(p.payer);
  let dealer: Dealer | null = null, doubt: string | null = null;
  if (!notDealer) {
    const dealers = await listDealers();
    const f = await dealerFor(p.payer || "Noma'lum (prixod)", dealers);
    dealer = f.dealer;
    doubt = !p.payer ? "kimdan tushgani yozilmagan" : f.isNew ? `yangi diller «${dealer.name}» ochildi` : !f.sure ? `«${p.payer}» kimligi aniq emas, ${dealer.name} deb yozildi` : null;
  }
  const same = oldRec && oldRec.status === "done" && oldRec.sum === p.sum && oldRec.date === date && oldRec.dealer === (dealer?.id || null) &&
    oldRec.firmId === (firm?.id || null) && oldRec.cur === cur;
  // A changed post starts over: whatever was taken off for it is put back and it waits for confirmation again.
  if (oldRec && !same) await undoPrixod(id, oldRec, !!dealer);
  else if (old && !dealer) await deleteDealerEntries(id);
  const rec: PrixodRec = same ? { ...oldRec!, bankPayer: p.bankPayer, firmText: p.firm, payer: p.payer } : {
    date, sum: p.sum, firmText: p.firm, firmId: firm?.id || null, payer: p.payer, bankPayer: p.bankPayer, dealer: dealer?.id || null,
    cur, status: "pending", rate: null, amount: 0, at: msg.date * 1000, from: who(msg.from || {}),
  };
  await setMeta(prxKey(id), rec);
  if (dealer) {
    const prev = old?.original;
    const history = prev?.text && prev.text !== text ? [...(prev.history || []), { text: prev.text, at: prev.editedAt || prev.at }] : prev?.history || [];
    await upsertDealerEntry({
      id, dealer: dealer.id, cur, kind: "payment", method: "perechisleniya", date, amount: same ? rec.amount : 0, sum_uzs: p.sum,
      rate: same ? rec.rate : null, firm: p.firm,
      note: [`Prixod ${p.firm}`.trim(), p.bankPayer].filter(Boolean).join(" · ").slice(0, 300), doubt, source: "telegram", sender: who(msg.from || {}),
      original: { text, from: who(msg.from || {}), at: msg.date * 1000, ...(same ? { autoRate: true } : {}),
        ...(msg.edit_date ? { editedAt: msg.edit_date * 1000 } : {}), ...(history.length ? { history } : {}) },
      created_at: old?.created_at ?? msg.date * 1000,
    });
  }
  await react(msg);
  if (same) return;
  const whom = dealer ? dealer.name : `${p.payer || "?"} (diller emas, faqat firmadan ayiriladi)`;
  const head = `🏦 Prixod${edited && (old || oldRec) ? " (o'zgartirildi)" : ""}: ${fmt(p.sum)} so'm, ${fmtDay(date)}\nFirma: ${firm ? firm.name : `«${p.firm || "?"}» — qaysi firma ekanini topa olmadim`}\nKimdan: ${whom}`;
  const warn = doubt ? `\n⚠️ ${doubt}. Noto'g'ri bo'lsa ilovada tuzating.` : "";
  const rate = (await dealerRates())[date];
  await notifyOwners(`${head}${warn}\n${rate ? `${fmtDay(date)} kursi ${fmt(rate)} — tasdiqlash uchun ro'yxat alohida keladi.` : `${fmtDay(date)} kursi hali yo'q. Kurs kelganda shu kunning prixodlarini sizga ro'yxat qilib yuboraman, tasdiqlaganingizdan keyin ayiraman.`}`);
  if (rate) await askPrixods(date, rate);
}

// Put back what a confirmed prixod took off (firm entry deleted, dealer entry reset to waiting).
async function undoPrixod(id: string, rec: PrixodRec | null, keepDealerRow = false) {
  await deleteEntry(prxKey(id)).catch(() => {});
  if (!keepDealerRow) await deleteDealerEntries(id);
  if (rec) await rest(`meta?key=eq.${prxKey(id)}`, { method: "DELETE" }).catch(() => {});
}

// The day's list for the owner, with «Tasdiqlash». Dollar kassas need no kurs; so'm ones wait for it.
// Includes confirmed so'm ones whose kurs has since changed.
const usdOf = (r: PrixodRec, rate: number | null) => r.usd != null ? r.usd : rate ? roundUsd(r.sum / rate) : null;
const due = (r: PrixodRec, rate: number | null) =>
  r.usd != null ? r.status === "pending" : !!rate && (r.status === "pending" || (r.rate != null && r.rate !== rate));
async function askPrixods(date: string, rate: number | null, was?: number) {
  const list = (await prixodsOf(date)).filter(({ r }) => due(r, rate));
  if (!list.length) return false;
  const firms = await listFirms();
  const dealers = await listDealers();
  const lines = list.map(({ r }) => {
    const f = firms.find((x) => x.id === r.firmId)?.name || `«${r.firmText || "?"}» (firma topilmadi)`;
    const d = r.dealer ? dealers.find((x) => x.id === r.dealer)?.name || r.dealer : `${r.payer || "?"} — diller emas`;
    const kind = r.method === "naqd" ? "kassa (naqd)" : "perechisleniya";
    if (r.usd != null) return `• ${f} ← ${d}, ${kind}: ${fmt(r.usd)} $`;
    const again = r.status === "done" ? ` (oldin ${fmt(r.rate!)} bilan yozilgan, qayta hisoblanadi)` : "";
    return `• ${f} ← ${d}, ${kind}: ${fmt(r.sum)} so'm ÷ ${fmt(rate!)} = ${fmt(usdOf(r, rate)!)} $${r.cur === "tim" ? " (Timson)" : ""}${again}`;
  });
  const head = !rate ? `🗂 ${fmtDay(date)}:` : was && was !== rate ? `💱 ${fmtDay(date)} kursi ${fmt(was)} → ${fmt(rate)} ga o'zgardi.` : `💱 ${fmtDay(date)} kursi ${fmt(rate)}.`;
  const text = `${head}\nTasdiq kutayotganlar:\n${lines.join("\n")}\n\nTasdiqlasangiz firmadan ham, dillerdan ham ayiraman.`;
  for (const chat_id of OWNER_IDS) {
    await tg("sendMessage", {
      chat_id, text,
      reply_markup: { inline_keyboard: [[{ text: "✅ Tasdiqlash", callback_data: `prx:ok:${date}` }, { text: "✖️ Hozir emas", callback_data: `prx:no:${date}` }]] },
    }).catch(() => {});
  }
  return true;
}

async function applyPrixods(date: string): Promise<string> {
  const rate = (await dealerRates())[date] || null;
  const list = (await prixodsOf(date)).filter(({ r }) => due(r, rate));
  if (!list.length) return rate ? `${fmtDay(date)}: tasdiqlanadigan yozuv qolmagan.` : `${fmtDay(date)} kursi hali yo'q, so'mdagilar kurs kelguncha kutadi.`;
  const firms = await listFirms();
  const dealers = await listDealers();
  const out: string[] = [];
  for (const { id, r } of list) {
    const amount = usdOf(r, rate)!;
    const uzs = r.usd == null;
    const method = r.method || "perechisleniya";
    const firm = firms.find((x) => x.id === r.firmId);
    const parts: string[] = [];
    if (firm) {
      // The owner may have typed the same payment into the app already: same firm, day and sum.
      const dup: any[] = await rest(`entries?firm=eq.${firm.id}&kind=eq.payment&date=eq.${date}&${uzs ? `sum_uzs=eq.${r.sum}` : `amount=eq.${amount}`}&id=neq.${prxKey(id)}&select=id`);
      if (dup.length) parts.push(`${firm.name}: ilovada shu summa allaqachon bor, qayta yozilmadi`);
      else {
        await upsertEntry({
          id: prxKey(id), firm: firm.id, kind: "payment", method, date, amount, sumUzs: uzs ? r.sum : null, rate: uzs ? rate : null,
          note: `${method === "naqd" ? "Kassa" : "Prixod"}: ${r.payer || "?"}${r.bankPayer ? ` · ${r.bankPayer}` : ""}`.slice(0, 300),
          createdAt: r.at, source: "telegram", sender: r.from,
        });
        parts.push(`${firm.name} −${fmt(amount)} $`);
      }
    } else parts.push(`firma «${r.firmText || "?"}» topilmadi, firmaga yozilmadi`);
    if (r.dealer) {
      const [row] = await rest(`dealer_entries?id=eq.${encodeURIComponent(id)}&select=original`);
      if (row && !row.original?.editedInAppAt) {
        await rest(`dealer_entries?id=eq.${encodeURIComponent(id)}`, {
          method: "PATCH", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ rate, amount, original: { ...(row.original || {}), autoRate: true }, updated_at: new Date().toISOString() }),
        });
        const name = dealers.find((d) => d.id === r.dealer)?.name || r.dealer;
        parts.push(`${name}:\n${await dealerState(r.dealer, r.cur, id)}`);
      } else if (row) parts.push("diller yozuvi ilovada qo'lda o'zgartirilgan, tegmadim");
    }
    await setMeta(prxKey(id), { ...r, status: "done", rate: uzs ? rate : null, amount });
    out.push(`• ${uzs ? `${fmt(r.sum)} so'm = ` : ""}${fmt(amount)} $ · ${parts.join(" · ")}`);
  }
  const left = rate ? "" : (await prixodsOf(date)).some(({ r }) => r.usd == null && r.status === "pending") ? `\nSo'mdagilar ${fmtDay(date)} kursi kelguncha kutadi.` : "";
  return `✅ ${fmtDay(date)} ayirildi${rate ? ` (kurs ${fmt(rate)})` : ""}:\n${out.join("\n")}${left}`;
}

// «8.12.26 Иззат ва Облист Доктор Фреш Касса 100000», «Air time Касса 65000», «Morfose (Расулга берилди) Касса
// 150000+10%=165 000»: cash handed to a firm, not a dealer. Dollars unless so'm is written (owner, 08.12).
// It joins the same confirmation list as the bank prixods and comes off the firm only.
const SOM_WORD_RE = /(so'?m|сўм|сум|сом)(?![\p{L}])/iu;
async function firmKassa(msg: any, text: string, k: { date: string | null; name: string; amount: number }, edited: boolean, firmId: string) {
  const id = docId(msg.chat.id, msg.message_id);
  const firm = (await listFirms()).find((f) => f.id === firmId) || null;
  const date = k.date || tashkentDate(msg.date);
  const oldRec: PrixodRec | null = (await rest(`meta?key=eq.${prxKey(id)}&select=value`))[0]?.value || null;
  const uzs = SOM_WORD_RE.test(text);
  const same = oldRec && oldRec.date === date && (uzs ? oldRec.usd == null && oldRec.sum === k.amount : oldRec.usd === k.amount);
  if (same) return;
  if (oldRec) await undoPrixod(id, oldRec, true);
  await setMeta(prxKey(id), {
    date, sum: uzs ? k.amount : 0, usd: uzs ? null : k.amount, method: "naqd", firmText: k.name, firmId: firm?.id || null, payer: k.name,
    bankPayer: "", dealer: null, cur: "usd", status: "pending", rate: null, amount: 0, at: msg.date * 1000, from: who(msg.from || {}),
  } as PrixodRec);
  await react(msg);
  const rate = (await dealerRates())[date] || null;
  await notifyOwners(`💵 Kassa firmaga${edited && oldRec ? " (o'zgartirildi)" : ""}: ${k.name}, ${uzs ? `${fmt(k.amount)} so'm` : `${fmt(k.amount)} $`}, ${fmtDay(date)}. Dillerga yozilmaydi, faqat ${firm?.name || "firma"}dan ayiriladi.${uzs && !rate ? `\n${fmtDay(date)} kursi hali yo'q, kurs kelganda tasdiq so'rayman.` : ""}`);
  if (!uzs || rate) await askPrixods(date, rate);
}

// ---- a kassa whose name is neither a known dealer nor a firm: the owner decides ----
const kqKey = (id: string) => `kq-${id}`;
type KassaQ = { text: string; k: Kassa; edited: boolean; msg: { chat: { id: number }; message_id: number; date: number; edit_date?: number; from: any } };
async function askKassaWho(msg: any, text: string, k: Kassa, edited: boolean) {
  const id = docId(msg.chat.id, msg.message_id);
  await setMeta(kqKey(id), {
    text, k, edited, msg: { chat: { id: msg.chat.id }, message_id: msg.message_id, date: msg.date, edit_date: msg.edit_date, from: msg.from || {} },
  } as KassaQ);
  const firms = (await listFirms()).filter((f) => f.id !== "sa");
  const rows: any[] = [[{ text: `🆕 Yangi diller «${k.name.slice(0, 30)}»`, callback_data: `kq:${id}:new` }]];
  for (let i = 0; i < firms.length; i += 3) {
    rows.push(firms.slice(i, i + 3).map((f) => ({ text: `🏢 ${f.name} kassasi`, callback_data: `kq:${id}:f:${f.id}` })));
  }
  rows.push([{ text: "✖️ Yozilmasin", callback_data: `kq:${id}:x` }]);
  for (const o of OWNER_IDS) {
    await send(o, `❓ Kassa (${who(msg.from || {})}): «${k.name}» — ${money(k.amount, k.cur)}, ${fmtDay(k.date || tashkentDate(msg.date))}.
Bunday diller ham, firma ham topilmadi. Bu yangi dillermi yoki firmaga naqd kassami?
«${text.slice(0, 300)}»`, undefined,
      { reply_markup: { inline_keyboard: rows } }).catch(() => {});
  }
}
async function answerKassaWho(data: string): Promise<string> {
  const [, id, act, firmId] = data.split(":");
  const q: KassaQ | null = (await rest(`meta?key=eq.${kqKey(id)}&select=value`))[0]?.value || null;
  if (!q) return "Bu savolga allaqachon javob berilgan.";
  await rest(`meta?key=eq.${kqKey(id)}`, { method: "DELETE" }).catch(() => {});
  if (act === "x") return "✖️ Yozilmadi.";
  if (act === "f") {
    const firm = (await listFirms()).find((f) => f.id === firmId);
    await firmKassa(q.msg, q.text, q.k, q.edited, firmId);
    return `🏢 ${firm?.name || firmId} kassasi deb yozildi, tasdiq ro'yxatida chiqadi.`;
  }
  const [old] = await rest(`dealer_entries?id=eq.${id}&select=*`);
  const dealers = await listDealers();
  const d = matchDealer(q.k.name, dealers)?.dealer || await createDealer(q.k.name.trim().replace(/\s+/g, " "));
  await bookDealerKassa(q.msg, q.text, q.k, old, q.edited, { dealer: d, isNew: false, sure: true });
  return `🆕 «${d.name}» dilleriga yozildi.`;
}

async function dealerKurs(msg: any, text: string, edited: boolean) {
  const k = parseKurs(text)!;
  const today = tashkentDate(msg.date);
  const date = k.date || (k.yesterday ? new Date(Date.parse(today + "T00:00:00Z") - 86400000).toISOString().slice(0, 10) : today);
  const rates = await dealerRates();
  const was = rates[date];
  rates[date] = k.rate;
  await setMeta("dealerRates", rates);
  await react(msg);
  await askPrixods(date, k.rate, was);
}

async function dealerReply(msg: any, rows: any[]) {
  const key = docId(msg.chat.id, msg.message_id);
  let photo: string | undefined;
  if (msg.photo) {
    const sizes = msg.photo;
    const pick = sizes.filter((s: any) => (s.width || 0) <= 1280).pop() || sizes[sizes.length - 1];
    const { bytes, mediaType } = await downloadFile(pick.file_id);
    photo = await storePhoto(`dillerlar/rep-${key}.${mediaType.includes("png") ? "png" : "jpg"}`, bytes, mediaType)
      .catch((err) => (console.error("storePhoto", err), undefined));
  }
  const reply = { key, from: who(msg.from || {}), at: msg.date * 1000, text: (msg.text || msg.caption || "").trim() || undefined, photo,
    ...(msg.edit_date ? { editedAt: msg.edit_date * 1000 } : {}) };
  for (const r of rows) {
    const o = r.original || {};
    const replies = [...(o.replies || []).filter((x: any) => x.key !== key), reply].slice(-10);
    await rest(`dealer_entries?id=eq.${encodeURIComponent(r.id)}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ original: { ...o, replies } }),
    });
  }
}

async function dealerPhoto(msg: any) {
  const base = docId(msg.chat.id, msg.message_id);
  const sender = who(msg.from || {});
  const caption = (msg.caption || "").trim();
  const sizes = msg.photo;
  const { bytes, mediaType } = await downloadFile(sizes[sizes.length - 1].file_id);
  const photo = await storePhoto(`dillerlar/${base}.${mediaType.includes("png") ? "png" : "jpg"}`, bytes, mediaType)
    .catch((err) => (console.error("storePhoto", err), undefined));
  const original = { photo, text: caption || undefined, from: sender, at: msg.date * 1000, ...(msg.edit_date ? { editedAt: msg.edit_date * 1000 } : {}) };
  if (!AUTO_OCR) return void await notifyOwners(`📷 Dillerlar: ${sender} ${when(msg.date)} dagi rasm saqlandi, lekin bot rasm o'qiy olmaydi (ANTHROPIC_API_KEY yo'q).`);
  let r;
  try {
    r = await readDealerPhoto(bytesToBase64(bytes), mediaType, caption);
  } catch (err) {
    console.error("dealer photo", err);
    return void await notifyOwners(`📷 Dillerlar: ${sender} ${when(msg.date)} dagi rasmni o'qiy olmadim (${ocrErrorText(err).slice(0, 80)}). Kerak bo'lsa ilovada qo'lda kiriting.`);
  }
  if (r.kind === "other" && !r.shipments.length) return;
  const dealers = await listDealers();
  let entries = await listDealerEntries();
  const day = tashkentDate(msg.date);
  const notes: string[] = [];
  const doubt = r.doubts.length ? r.doubts.join("; ") : null;
  // A notebook page whose dealer has no carried-over balance yet in this currency gives it one;
  // a later page is compared with what the bot counted.
  let pageOpened = false;
  if (r.ledger) {
    const { dealer, isNew } = await dealerFor(caption || r.dealer, dealers);
    const cur: Cur = Math.abs(r.ledger.balance) >= 100000 ? "uzs" : r.ledger.cur;
    const hasOpening = entries.some((e) => e.dealer === dealer.id && e.cur === cur && e.kind === "opening");
    const asOf = r.ledger.lastDate && r.ledger.lastDate <= day ? r.ledger.lastDate : day;
    if (!hasOpening) {
      await upsertDealerEntry({
        id: `${base}-open`, dealer: dealer.id, cur, kind: "opening", method: null, date: asOf, amount: r.ledger.balance,
        note: "Daftardan ostatka", doubt, source: "telegram", sender, original, created_at: msg.date * 1000,
      });
      pageOpened = true;
      notes.push(`📒 ${dealer.name}${isNew ? " (yangi diller)" : ""}: daftardagi qoldiq ${money(r.ledger.balance, cur)} (${asOf.slice(8)}.${asOf.slice(5, 7)}) ostatka qilib qo'yildi.`);
    } else {
      const counted = balanceOf(entries, dealer.id, cur, asOf);
      const diff = Math.round((r.ledger.balance - counted) * 100) / 100;
      if (Math.abs(diff) > (cur === "uzs" ? 1000 : 1)) {
        notes.push(`⚠️ ${dealer.name}: daftarda ${money(r.ledger.balance, cur)}, botda ${money(counted, cur)} (${asOf.slice(8)}.${asOf.slice(5, 7)} gacha). Farq ${money(diff, cur)}. Yetishmagan yozuvni ilovada qo'shing yoki menga ayting.`);
      }
    }
  }
  // Invoices and notes become shipments, unless the page they sit on was just taken as the opening
  // (the page already counts them) or the same shipment was booked from another photo.
  if (!pageOpened) {
    let n = 0;
    for (const s of r.shipments) {
      n++;
      const { dealer, isNew, sure } = await dealerFor(r.kind === "ledger" ? (caption || r.dealer) : (s.dealer || caption || r.dealer), dealers);
      const cur: Cur = s.total >= 100000 ? "uzs" : s.cur;
      const date = s.date && s.date <= day ? s.date : day;
      const dup = entries.find((e) => e.dealer === dealer.id && e.cur === cur && e.kind === "shipment" && !e.id.startsWith(base)
        && Math.abs(e.amount - s.total) < 0.01 && Math.abs(Date.parse(e.date) - Date.parse(date)) <= 7 * 86400_000);
      if (dup) continue;
      const opening = entries.filter((e) => e.dealer === dealer.id && e.cur === cur && e.kind === "opening").sort((a, b) => a.date.localeCompare(b.date)).pop();
      const d = [doubt, isNew ? `yangi diller «${dealer.name}» ochildi` : !sure ? `diller aniq emas, ${dealer.name} deb yozildi` : null].filter(Boolean).join("; ") || null;
      await upsertDealerEntry({
        id: `${base}-${n}`, dealer: dealer.id, cur, kind: "shipment", method: null, date, amount: s.total,
        items: s.items, note: r.kind === "invoice" ? "Nakladnoy" : "Qog'oz", doubt: d, source: "telegram", sender, original,
        created_at: msg.date * 1000 + n,
      });
      entries = await listDealerEntries();
      const inOpening = opening && date <= opening.date;
      notes.push(`📦 Yuk: ${dealer.name}, ${money(s.total, cur)} (${date.slice(8)}.${date.slice(5, 7)})${inOpening ? " — sanasi ostatkadan oldin, qoldiqqa qo'shilmadi" : ""}\n${await dealerState(dealer.id, cur, `${base}-${n}`)}${d ? `\n⚠️ ${d}` : ""}`);
    }
  }
  if (notes.length || doubt) await notifyOwners(`Dillerlar, ${sender} ${when(msg.date)}:\n${notes.join("\n") || "Rasm o'qildi"}${doubt && !notes.length ? `\n(${doubt})` : ""}`);
}
