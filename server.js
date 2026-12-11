const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = 8089;
const BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || "");
const DATA_DIR = process.env.DIME_DATA_DIR || path.join(__dirname, "data");
const MEDIA_DIR = path.join(DATA_DIR, "media");
const STORE_FILE = path.join(DATA_DIR, "social-store.json");
const CITIES = ["Реж", "Артёмовский", "Екатеринбург"];
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const APP_URL = String(process.env.APP_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? "https://" + process.env.RAILWAY_PUBLIC_DOMAIN : "")).replace(/\/+$/, "");
const WEBHOOK_SECRET = String(process.env.TELEGRAM_WEBHOOK_SECRET || "");

app.use(express.json({ limit: "12mb" }));
app.use(express.static(path.join(__dirname, "public")));

function readStore() {
  try {
    const data = JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
    return { users: data.users || {}, votes: data.votes || {}, responses: data.responses || {}, deliveries: data.deliveries || {}, starsLog: data.starsLog || {}, loginCodes: data.loginCodes || {}, collectionStates: data.collectionStates || {}, collectionLinks: data.collectionLinks || {}, collections: data.collections || {} };
  } catch {
    return { users: {}, votes: {}, responses: {}, deliveries: {}, starsLog: {}, loginCodes: {}, collectionStates: {}, collectionLinks: {}, collections: {} };
  }
}
let store = readStore();
function saveStore() {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const tmp = STORE_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(store));
  fs.renameSync(tmp, STORE_FILE);
}
function telegramUser(initData) {
  try {
    if (!BOT_TOKEN || !initData) return null;
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    params.delete("hash");
    const authDate = Number(params.get("auth_date"));
    if (!hash || !Number.isFinite(authDate) || Date.now() / 1000 - authDate > 86400 || authDate > Date.now() / 1000 + 60) return null;
    const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + "=" + v).join("\n");
    const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const expected = crypto.createHmac("sha256", secret).update(check).digest("hex");
    const a = Buffer.from(hash, "hex"), b = Buffer.from(expected, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const user = JSON.parse(params.get("user") || "{}");
    return user.id ? user : null;
  } catch { return null; }
}
function signSession(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", BOT_TOKEN).update("session:" + encoded).digest("hex");
  return encoded + "." + signature;
}
function sessionUser(token) {
  try {
    if (!BOT_TOKEN || !token) return null;
    const [encoded, signature] = String(token).split(".");
    if (!encoded || !signature) return null;
    const expected = crypto.createHmac("sha256", BOT_TOKEN).update("session:" + encoded).digest("hex");
    const a = Buffer.from(signature, "hex"), b = Buffer.from(expected, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!payload.user?.id || !Number.isFinite(payload.exp) || payload.exp < Date.now()) return null;
    return payload.user;
  } catch { return null; }
}
function auth(req, res, next) {
  const cookie = String(req.headers.cookie || "").split(";").map(x => x.trim()).find(x => x.startsWith("ekb_session="));
  const token = cookie ? decodeURIComponent(cookie.slice("ekb_session=".length)) : "";
  const user = telegramUser(req.get("X-Telegram-Init-Data")) || sessionUser(token);
  if (!user) return res.status(401).json({ error: "Войди через Telegram, чтобы продолжить.", authRequired: true });
  req.telegramUser = user;
  req.userId = String(user.id);
  next();
}
function verifyTelegramLogin(data) {
  try {
    if (!BOT_TOKEN || !data || typeof data !== "object") return null;
    const values = { ...data };
    const hash = String(values.hash || "");
    delete values.hash;
    const authDate = Number(values.auth_date);
    if (!/^[a-f0-9]{64}$/i.test(hash) || !Number.isFinite(authDate) ||
        Date.now() / 1000 - authDate > 86400 || authDate > Date.now() / 1000 + 60) return null;
    const check = Object.keys(values).sort().map(k => k + "=" + String(values[k])).join("\n");
    const secret = crypto.createHash("sha256").update(BOT_TOKEN).digest();
    const expected = crypto.createHmac("sha256", secret).update(check).digest("hex");
    const a = Buffer.from(hash, "hex"), b = Buffer.from(expected, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const id = Number(values.id);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    return { id, first_name: String(values.first_name || ""), last_name: String(values.last_name || ""),
      username: String(values.username || ""), photo_url: String(values.photo_url || "") };
  } catch { return null; }
}
app.get("/api/config", async (_req, res) => {
  if (!BOT_TOKEN) return res.status(503).json({ error: "Авторизация Telegram не настроена." });
  try {
    const r = await fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/getMe");
    const d = await r.json();
    if (!d.ok || !d.result?.username) return res.status(503).json({ error: "Не удалось получить имя Telegram-бота." });
    res.json({ botUsername: d.result.username });
  } catch { res.status(503).json({ error: "Не удалось подключиться к Telegram." }); }
});
app.post("/api/auth/telegram", (req, res) => {
  const user = verifyTelegramLogin(req.body);
  if (!user) return res.status(401).json({ error: "Telegram не подтвердил вход. Попробуй ещё раз." });
  const token = signSession({ user, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 });
  res.setHeader("Set-Cookie", "ekb_session=" + encodeURIComponent(token) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000");
  res.json({ ok: true });
});
app.post("/api/auth/code", (req, res) => {
  const code = String(req.body?.code || "").trim().toUpperCase().replace(/\s+/g, "");
  if (!/^[A-HJ-NP-Z2-9]{8}$/.test(code)) return res.status(400).json({ error: "Введи восьмизначный код из Telegram." });
  const digest = crypto.createHash("sha256").update(code).digest("hex");
  const entry = store.loginCodes[digest];
  if (!entry || entry.used || entry.expiresAt < Date.now()) return res.status(401).json({ error: "Код неверный или уже истёк. Получи новый код у бота." });
  delete store.loginCodes[digest];
  saveStore();
  const user = { id: Number(entry.userId), first_name: entry.firstName || "", username: entry.username || "" };
  const token = signSession({ user, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 });
  res.setHeader("Set-Cookie", "ekb_session=" + encodeURIComponent(token) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000");
  res.json({ ok: true });
});
app.post("/api/auth/logout", (_req, res) => {
  res.setHeader("Set-Cookie", "ekb_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
  res.json({ ok: true });
});
function currentUser(id) {
  return store.users[id] || null;
}
function ageGroup(age) { return Number(age) < 18 ? "minor" : "adult"; }
function publicProfile(u) {
  return {
    id: u.id, name: u.name, city: u.city, age: u.age, gender: u.gender,
    showGender: u.showGender, photo: u.photo ? "/api/media/" + encodeURIComponent(u.photo) : null,
    likes: Number(u.likes) || 0, dislikes: Number(u.dislikes) || 0,
    stars: Number(u.stars) || 0, createdAt: u.createdAt
  };
}
function requireProfile(req, res, next) {
  const u = currentUser(req.userId);
  if (!u || !u.published) return res.status(409).json({ error: "Сначала заполни и опубликуй анкету." });
  req.profile = u;
  next();
}
function decodePhoto(dataUrl) {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!match || !ALLOWED_MIME.has(match[1])) throw new Error("Загрузи изображение JPG, PNG или WebP.");
  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length || buffer.length > MAX_PHOTO_BYTES) throw new Error("Размер фотографии должен быть не больше 8 МБ.");
  return { buffer, ext: ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" })[match[1]] };
}
function savePhoto(dataUrl) {
  const { buffer, ext } = decodePhoto(dataUrl);
  const id = crypto.randomBytes(18).toString("hex") + "." + ext;
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  fs.writeFileSync(path.join(MEDIA_DIR, id), buffer, { flag: "wx" });
  return id;
}
function sameAudience(a, b) {
  return ageGroup(a.age) === ageGroup(b.age) && a.gender === b.showGender && b.gender === a.showGender;
}

app.get("/api/me", auth, (req, res) => {
  const u = currentUser(req.userId);
  if (!u) return res.json({ registered: false, telegram: { id: req.telegramUser.id, firstName: req.telegramUser.first_name || "", username: req.telegramUser.username || "" } });
  res.json({ registered: true, profile: publicProfile(u), published: !!u.published, telegram: { id: req.telegramUser.id, firstName: req.telegramUser.first_name || "", username: req.telegramUser.username || "" } });
});
app.post("/api/profile/photo", auth, (req, res) => {
  try {
    const id = savePhoto(req.body.dataUrl);
    const old = currentUser(req.userId)?.photo;
    const u = currentUser(req.userId) || (store.users[req.userId] = { id: req.userId, stars: 0, likes: 0, dislikes: 0 });
    u.photo = id;
    u.telegramName = req.telegramUser.first_name || "";
    if (old && old !== id && !Object.values(store.deliveries).some(d => d.photo === old)) { try { fs.unlinkSync(path.join(MEDIA_DIR, old)); } catch {} }
    saveStore();
    res.json({ ok: true, photo: "/api/media/" + encodeURIComponent(id) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.put("/api/profile", auth, (req, res) => {
  const { name, city, age, gender, showGender } = req.body || {};
  const old = currentUser(req.userId) || {};
  const cleanName = name === undefined ? (old.name || "") : String(name || "").trim();
  const selectedCity = city === undefined ? old.city : city;
  const nAge = age === undefined || age === null || age === "" ? old.age : Number(age);
  if (cleanName && cleanName.length > 32) return res.status(400).json({ error: "Имя должно содержать не больше 32 символов." });
  if (selectedCity && !CITIES.includes(selectedCity)) return res.status(400).json({ error: "Выбери город из списка." });
  if (nAge !== undefined && nAge !== null && (!Number.isInteger(nAge) || nAge < 16 || nAge > 30)) return res.status(400).json({ error: "Возраст должен быть от 16 до 30 лет." });
  if ((gender && !["male", "female"].includes(gender)) || (showGender && !["male", "female"].includes(showGender))) return res.status(400).json({ error: "Некорректные настройки анкет." });
  store.users[req.userId] = {
    ...old, id: req.userId, name: cleanName, city: selectedCity || null, age: nAge || null,
    gender: gender || old.gender || null, showGender: showGender || old.showGender || null,
    stars: Number(old.stars) || 0, likes: Number(old.likes) || 0, dislikes: Number(old.dislikes) || 0,
    telegramName: req.telegramUser.first_name || old.telegramName || "",
    createdAt: old.createdAt || Date.now(), published: false
  };
  saveStore();
  res.json({ ok: true, profile: publicProfile(store.users[req.userId]) });
});
app.post("/api/profile/publish", auth, (req, res) => {
  const u = currentUser(req.userId);
  if (!u || !u.photo || !u.name || !u.city || !u.age) return res.status(409).json({ error: "Заполни все четыре раздела и загрузи фотографию." });
  u.published = true; u.publishedAt = Date.now(); saveStore();
  res.json({ ok: true, profile: publicProfile(u) });
});
app.get("/api/media/:id", auth, (req, res) => {
  const id = path.basename(String(req.params.id || ""));
  if (!/^[a-f0-9]{36}\.(jpg|png|webp)$/.test(id)) return res.sendStatus(404);
  const owner = Object.values(store.users).find(u => u.photo === id);
  const delivery = Object.values(store.deliveries).find(d => d.photo === id && d.to === req.userId);
  if (!owner && !delivery) return res.sendStatus(404);
  if (owner && owner.id !== req.userId && !delivery) {
    const viewer = currentUser(req.userId);
    if (!owner.published || !viewer || !viewer.published || !sameAudience(viewer, owner)) return res.sendStatus(403);
  }
  if (delivery && delivery.to !== req.userId) return res.sendStatus(403);
  const file = path.join(MEDIA_DIR, id);
  if (!fs.existsSync(file)) return res.sendStatus(404);
  res.setHeader("Cache-Control", "private, max-age=300");
  res.sendFile(file);
});
app.put("/api/preferences", auth, requireProfile, (req, res) => {
  const { gender, showGender } = req.body || {};
  if (!["male", "female"].includes(gender) || !["male", "female"].includes(showGender)) return res.status(400).json({ error: "Выбери оба варианта пола." });
  req.profile.gender = gender; req.profile.showGender = showGender; saveStore();
  res.json({ ok: true });
});
app.get("/api/feed", auth, requireProfile, (req, res) => {
  const viewer = req.profile;
  if (!viewer.gender || !viewer.showGender) return res.status(409).json({ error: "Сначала укажи свой пол и кого хочешь видеть.", preferencesRequired: true });
  const skip = new Set([req.userId, ...Object.keys(store.votes).filter(k => k.startsWith(req.userId + ":")).map(k => k.split(":")[1])]);
  const profiles = Object.values(store.users).filter(u => u.published && u.photo && !skip.has(u.id) && sameAudience(viewer, u))
    .sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0)).slice(0, 40);
  res.json({ profiles: profiles.map(publicProfile) });
});
app.post("/api/vote", auth, requireProfile, (req, res) => {
  const targetId = String(req.body.targetId || "");
  const type = req.body.type;
  const target = currentUser(targetId);
  if (!target || !target.published || !["like", "dislike"].includes(type) || !sameAudience(req.profile, target) || targetId === req.userId)
    return res.status(400).json({ error: "Эта анкета сейчас недоступна." });
  const key = req.userId + ":" + targetId;
  const previous = store.votes[key];
  if (previous === type) return res.json({ ok: true, unchanged: true, likes: target.likes, dislikes: target.dislikes });
  if (previous === "like") target.likes = Math.max(0, (Number(target.likes) || 0) - 1);
  if (previous === "dislike") target.dislikes = Math.max(0, (Number(target.dislikes) || 0) - 1);
  if (type === "like") target.likes = (Number(target.likes) || 0) + 1;
  else target.dislikes = (Number(target.dislikes) || 0) + 1;
  store.votes[key] = type; req.profile.lastVoteAt = Date.now(); saveStore();
  res.json({ ok: true, likes: target.likes, dislikes: target.dislikes });
});
app.get("/api/notifications", auth, requireProfile, (req, res) => {
  const uid = req.userId;
  const items = [];
  for (const [key, type] of Object.entries(store.votes)) {
    const [fromId, toId] = key.split(":");
    if (toId !== uid || !currentUser(fromId)) continue;
    const state = store.responses[uid + ":" + fromId];
    if (state === "ignored" || state === "mutual" || state === "seen") continue;
    items.push({ id: fromId, kind: "vote", vote: type, profile: publicProfile(currentUser(fromId)), createdAt: currentUser(fromId).lastVoteAt || currentUser(fromId).createdAt || 0 });
  }
  for (const [key, state] of Object.entries(store.responses)) {
    if (state !== "mutual") continue;
    const [responderId, voterId] = key.split(":");
    if (voterId !== uid || !currentUser(responderId)) continue;
    items.push({ id: responderId, kind: "mutual", profile: publicProfile(currentUser(responderId)), createdAt: currentUser(responderId).lastVoteAt || currentUser(responderId).createdAt || 0 });
  }
  items.sort((a, b) => b.createdAt - a.createdAt);
  res.json({ items, pending: items.length });
});
app.post("/api/notifications/respond", auth, requireProfile, (req, res) => {
  const fromId = String(req.body.fromId || "");
  const action = req.body.action;
  const other = currentUser(fromId);
  if (!other || !other.published || !sameAudience(req.profile, other) || fromId === req.userId)
    return res.status(404).json({ error: "Пользователь недоступен." });
  const voteKey = fromId + ":" + req.userId;
  if (action === "mutual") {
    if (!store.votes[voteKey]) return res.status(409).json({ error: "Уведомление уже недоступно." });
    store.responses[req.userId + ":" + fromId] = "mutual";
  } else if (action === "ignore") {
    store.responses[req.userId + ":" + fromId] = "ignored";
  } else if (action === "seen") {
    if (store.responses[fromId + ":" + req.userId] === "mutual") store.responses[fromId + ":" + req.userId] = "seen";
    else return res.status(409).json({ error: "Уведомление уже просмотрено." });
  } else {
    return res.status(400).json({ error: "Неизвестное действие." });
  }
  saveStore();
  res.json({ ok: true });
});
app.post("/api/send-photo", auth, requireProfile, (req, res) => {
  const targetId = String(req.body.targetId || "");
  const target = currentUser(targetId);
  if (!target || !target.published || !sameAudience(req.profile, target) || targetId === req.userId)
    return res.status(400).json({ error: "Получатель недоступен." });
  if ((Number(req.profile.stars) || 0) < 25) return res.status(409).json({ error: "Для отправки фотографии нужно 25 ⭐️." });
  const deliveryId = crypto.randomBytes(12).toString("hex");
  req.profile.stars = (Number(req.profile.stars) || 0) - 25;
  store.deliveries[deliveryId] = { id: deliveryId, from: req.userId, to: targetId, photo: req.profile.photo, createdAt: Date.now(), cost: 25 };
  (store.starsLog[req.userId] ||= []).unshift({ type: "photo", amount: -25, at: Date.now(), detail: "Отправка фото" });
  saveStore();
  res.json({ ok: true, balance: req.profile.stars });
});
app.get("/api/inbox", auth, requireProfile, (req, res) => {
  const items = Object.values(store.deliveries).filter(d => d.to === req.userId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(d => ({ id: d.id, from: publicProfile(currentUser(d.from) || { id: d.from, name: "Пользователь", age: "?", city: "", gender: "male", likes: 0, dislikes: 0 }), photo: "/api/media/" + encodeURIComponent(d.photo), createdAt: d.createdAt }));
  res.json({ items });
});
app.get("/api/top", auth, requireProfile, (req, res) => {
  const mode = req.query.mode === "dislikes" ? "dislikes" : "likes";
  const list = Object.values(store.users).filter(u => u.published && ageGroup(req.profile.age) === ageGroup(u.age))
    .sort((a, b) => (Number(b[mode]) || 0) - (Number(a[mode]) || 0) || (Number(b.likes) || 0) - (Number(a.likes) || 0))
    .slice(0, 50).map((u, i) => ({ ...publicProfile(u), rank: i + 1 }));
  res.json({ mode, profiles: list });
});
app.get("/api/stars", auth, (req, res) => {
  const u = currentUser(req.userId);
  res.json({ balance: Number(u?.stars) || 0, history: (store.starsLog[req.userId] || []).slice(0, 50), photoPrice: 25 });
});
app.get("/api/menu", auth, requireProfile, (req, res) => {
  res.json({ profile: publicProfile(req.profile), inboxCount: Object.values(store.deliveries).filter(d => d.to === req.userId).length });
});
async function finishCollectionSetup(uid, chatId, state, telegram) {
  const me = await telegram("getMe", {});
  const username = me?.result?.username;
  if (!me?.ok || !username) {
    await telegram("sendMessage", { chat_id: chatId, text: "Не удалось создать ссылку. Попробуй ещё раз.", reply_markup: { inline_keyboard: [[{ text: "В меню", callback_data: "collection_menu" }]] } });
    return;
  }
  store.users[uid] = { ...(store.users[uid] || {}), bank: state.bank, phone: state.phone };
  store.collections[uid] ||= [];
  const number = store.collections[uid].reduce((max, x) => Math.max(max, Number(x.number) || 0), 0) + 1;
  const id = crypto.randomBytes(8).toString("hex"), token = crypto.randomBytes(18).toString("hex");
  const link = "https://t.me/" + username + "?start=collect_" + token;
  const item = { id, number, bank: state.bank, phone: state.phone, comment: state.comment || "", link, createdAt: Date.now() };
  store.collections[uid].push(item);
  store.collectionLinks[token] = { userId: uid, collectionId: id, createdAt: Date.now() };
  delete store.collectionStates[uid];
  saveStore();
  await telegram("sendMessage", { chat_id: chatId, text: "Сбор №" + number + " создан!\\n" + (item.comment ? "Комментарий: " + item.comment + "\\n" : "") + "\\nИндивидуальная ссылка:\\n" + link, reply_markup: { inline_keyboard: [[{ text: "Мои сборы", callback_data: "collection_list" }], [{ text: "В меню", callback_data: "collection_menu" }]] } });
}
app.post("/telegram/webhook", async (req, res) => {
  if (WEBHOOK_SECRET && req.get("X-Telegram-Bot-Api-Secret-Token") !== WEBHOOK_SECRET) return res.sendStatus(403);
  res.sendStatus(200);
  const update = req.body || {}, msg = update.message, callback = update.callback_query;
  if (!BOT_TOKEN) return;
  async function telegram(method, body) {
    const r = await fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/" + method, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return r.json();
  }
  try {
    const mainMenu = async (chatId, text = "Выбери действие:") => {
      await telegram("sendMessage", { chat_id: chatId, text, reply_markup: { inline_keyboard: [
        [{ text: "Создать сбор", callback_data: "collection_create" }],
        [{ text: "Мои сборы", callback_data: "collection_list" }],
        [{ text: "Мои реквизиты", callback_data: "collection_details" }]
      ] } });
    };
    const cancelKeyboard = [[{ text: "Отмена", callback_data: "collection_menu" }]];
    const sendBankChoices = async (chatId, mode) => telegram("sendMessage", { chat_id: chatId, text: mode === "edit" ? "Изменение реквизитов. Выбери банк:" : "Выбери банк для нового сбора:", reply_markup: { inline_keyboard: [
      [{ text: "Сбер", callback_data: "collection_bank_sber" }],
      [{ text: "Т-Банк", callback_data: "collection_bank_tbank" }],
      [{ text: "ВТБ", callback_data: "collection_bank_vtb" }],
      [{ text: "Озон", callback_data: "collection_bank_ozon" }],
      cancelKeyboard[0]
    ] } });
    if (callback?.data === "collection_menu" && callback.message?.chat?.id) {
      delete store.collectionStates[String(callback.from.id)];
      saveStore();
      await telegram("answerCallbackQuery", { callback_query_id: callback.id });
      await mainMenu(callback.message.chat.id);
      return;
    }
    if (callback?.data === "collection_create" || callback?.data === "collection_details") {
      const uid = String(callback.from.id);
      const mode = callback.data === "collection_create" ? "create" : "edit";
      store.collectionStates[uid] = { mode, step: "bank" };
      saveStore();
      await telegram("answerCallbackQuery", { callback_query_id: callback.id });
      await sendBankChoices(callback.message.chat.id, mode);
      return;
    }
    if (callback?.data === "collection_list") {
      const uid = String(callback.from.id);
      const list = (store.collections[uid] || []).slice().sort((x, y) => x.number - y.number);
      await telegram("answerCallbackQuery", { callback_query_id: callback.id });
      if (!list.length) {
        await telegram("sendMessage", { chat_id: callback.message.chat.id, text: "У тебя пока нет созданных сборов.", reply_markup: { inline_keyboard: [[{ text: "Создать сбор", callback_data: "collection_create" }], ...cancelKeyboard] } });
      } else {
        const rows = list.map(item => [{ text: "Сбор №" + item.number, callback_data: "collection_show_" + item.id }]);
        rows.push(cancelKeyboard[0]);
        await telegram("sendMessage", { chat_id: callback.message.chat.id, text: "Твои сборы. Выбери номер, чтобы посмотреть ссылку:", reply_markup: { inline_keyboard: rows } });
      }
      return;
    }
    if (callback?.data?.startsWith("collection_show_")) {
      const uid = String(callback.from.id);
      const id = callback.data.slice("collection_show_".length);
      const item = (store.collections[uid] || []).find(x => x.id === id);
      await telegram("answerCallbackQuery", { callback_query_id: callback.id });
      if (!item) {
        await telegram("sendMessage", { chat_id: callback.message.chat.id, text: "Сбор не найден.", reply_markup: { inline_keyboard: cancelKeyboard } });
        return;
      }
      await telegram("sendMessage", { chat_id: callback.message.chat.id, text: "Сбор №" + item.number + "\\nБанк: " + item.bank + "\\nНомер: " + item.phone + (item.comment ? "\\nКомментарий: " + item.comment : "") + "\\n\\nИндивидуальная ссылка:\\n" + item.link, reply_markup: { inline_keyboard: [[{ text: "Назад к моим сборам", callback_data: "collection_list" }], cancelKeyboard[0]] } });
      return;
    }
    if (callback?.data?.startsWith("collection_bank_")) {
      const uid = String(callback.from.id);
      const state = store.collectionStates[uid];
      const banks = { sber: "Сбер", tbank: "Т-Банк", vtb: "ВТБ", ozon: "Озон" };
      const bank = banks[callback.data.slice("collection_bank_".length)];
      if (!state || !bank) {
        await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Начни настройку заново." });
        return;
      }
      state.bank = bank;
      state.step = "phone";
      saveStore();
      await telegram("answerCallbackQuery", { callback_query_id: callback.id });
      await telegram("sendMessage", { chat_id: callback.message.chat.id, text: "Введи номер телефона, привязанный к выбранному банку:", reply_markup: { inline_keyboard: cancelKeyboard } });
      return;
    }
    if (callback?.data === "collection_skip_comment") {
      const uid = String(callback.from.id), state = store.collectionStates[uid];
      if (!state || state.step !== "comment") {
        await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Шаг уже завершён." });
        return;
      }
      state.comment = "";
      state.step = "finish";
      await telegram("answerCallbackQuery", { callback_query_id: callback.id });
      const msgText = state.mode === "edit" ? "Реквизиты сохранены." : "Комментарий пропущен. Сбор будет создан.";
      await telegram("sendMessage", { chat_id: callback.message.chat.id, text: msgText, reply_markup: { inline_keyboard: [[{ text: "Продолжить", callback_data: "collection_finish" }], cancelKeyboard[0]] } });
      return;
    }
    if (callback?.data === "collection_finish") {
      const uid = String(callback.from.id), state = store.collectionStates[uid];
      if (!state || state.step !== "finish") {
        await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Начни заново через меню." });
        return;
      }
      await telegram("answerCallbackQuery", { callback_query_id: callback.id });
      await finishCollectionSetup(uid, callback.message.chat.id, state, telegram);
      return;
    }
    if (msg?.text && msg.chat?.id && !msg.text.trim().startsWith("/")) {
      const uid = String(msg.from.id), state = store.collectionStates[uid];
      if (state?.step === "phone") {
        const phone = msg.text.trim(), digits = phone.replace(/\\D/g, "");
        if (digits.length < 10 || digits.length > 15) {
          await telegram("sendMessage", { chat_id: msg.chat.id, text: "Проверь номер: нужно от 10 до 15 цифр. Введи номер ещё раз или нажми «Отмена».", reply_markup: { inline_keyboard: cancelKeyboard } });
          return;
        }
        state.phone = phone;
        if (state.mode === "edit") {
          store.users[uid] = { ...(store.users[uid] || {}), bank: state.bank, phone };
          for (const item of (store.collections[uid] || [])) { item.bank = state.bank; item.phone = phone; }
          delete store.collectionStates[uid];
          saveStore();
          await telegram("sendMessage", { chat_id: msg.chat.id, text: "Реквизиты сохранены и обновлены во всех твоих сборах.", reply_markup: { inline_keyboard: [[{ text: "Мои сборы", callback_data: "collection_list" }], cancelKeyboard[0]] } });
        } else {
          state.step = "comment";
          saveStore();
          await telegram("sendMessage", { chat_id: msg.chat.id, text: "Добавь комментарий к сбору: на что собираешь? Его увидят люди перед переводом. Можно пропустить.", reply_markup: { inline_keyboard: [[{ text: "Без комментария", callback_data: "collection_skip_comment" }], cancelKeyboard[0]] } });
        }
        return;
      }
      if (state?.step === "comment") {
        state.comment = msg.text.trim().slice(0, 500);
        state.step = "finish";
        saveStore();
        await finishCollectionSetup(uid, msg.chat.id, state, telegram);
        return;
      }
    }
    if (msg?.text && msg.chat?.id && msg.text.trim().split(/\\s+/)[0].startsWith("/start")) {
      const payload = msg.text.trim().split(/\\s+/)[1] || "";
      if (payload.startsWith("collect_")) {
        const token = payload.slice("collect_".length), link = store.collectionLinks[token];
        const owner = link && store.users[link.userId];
        const collection = link?.collectionId && (store.collections[link.userId] || []).find(x => x.id === link.collectionId);
        const bank = collection?.bank || owner?.bank, phone = collection?.phone || owner?.phone;
        const comment = collection?.comment || "";
        if (!bank || !phone) await telegram("sendMessage", { chat_id: msg.chat.id, text: "Эта ссылка больше недействительна или реквизиты ещё не настроены." });
        else await telegram("sendMessage", { chat_id: msg.chat.id, text: "Сбор №" + (collection?.number || "") + (comment ? "\\nНа что собирают: " + comment : "") + "\\n\\nРеквизиты для перевода:\\nБанк: " + bank + "\\nНомер телефона: " + phone });
        return;
      }
      await mainMenu(msg.chat.id);
      return;
    }
    if (callback?.data === "get_login_code" && callback.from?.id && callback.message?.chat?.id) {
      const userId = String(callback.from.id);
      for (const [hash, entry] of Object.entries(store.loginCodes)) if (entry.userId === userId || entry.expiresAt < Date.now()) delete store.loginCodes[hash];
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let code = "";
      for (let i = 0; i < 8; i++) code += alphabet[crypto.randomInt(alphabet.length)];
      const digest = crypto.createHash("sha256").update(code).digest("hex");
      store.loginCodes[digest] = { userId, firstName: callback.from.first_name || "", username: callback.from.username || "", expiresAt: Date.now() + 5 * 60 * 1000, used: false };
      saveStore();
      await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Код готов. Он действует 5 минут." });
      await telegram("editMessageText", { chat_id: callback.message.chat.id, message_id: callback.message.message_id, text: "Твой код для входа:\n\n" + code + "\n\nВведи его на сайте. Код одноразовый и действует 5 минут. Никому его не пересылай." });
      return;
    }
    if (msg?.text && msg.chat?.id && msg.text.trim().split(/\s+/)[0].startsWith("/start")) {
      await telegram("sendMessage", { chat_id: msg.chat.id, text: "Открывай приложение по кнопке ниже 👇", reply_markup: { inline_keyboard: [[{ text: "Открыть приложение", url: APP_URL }]] } });
      return;
    }
    if (msg?.text && msg.chat?.id && msg.text.trim().split(/\s+/)[0].startsWith("/code")) {
      await telegram("sendMessage", { chat_id: msg.chat.id, text: "Нажми кнопку, чтобы получить одноразовый код для входа на сайте. Код действует 5 минут.", reply_markup: { inline_keyboard: [[{ text: "Получить код", callback_data: "get_login_code" }]] } });
    }
  } catch (e) { console.error("Telegram webhook error:", e.message); }
});
app.get("/health", (_req, res) => res.json({ ok: true }));
app.use((err, _req, res, _next) => { console.error(err); res.status(500).json({ error: "Внутренняя ошибка сервера." }); });

fs.mkdirSync(MEDIA_DIR, { recursive: true });
if (BOT_TOKEN) {
  const webhookUrl = (APP_URL || "").replace(/\/+$/, "") + "/telegram/webhook";
  if (webhookUrl.startsWith("https://")) {
    fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/setWebhook", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: webhookUrl, ...(WEBHOOK_SECRET ? { secret_token: WEBHOOK_SECRET } : {}) })
    }).then(r => r.json()).then(d => console.log("Telegram webhook:", d.ok ? "registered" : d.description)).catch(e => console.error("Webhook setup failed:", e.message));
  }
}
app.listen(PORT, "0.0.0.0", () => console.log("Social app listening on 0.0.0.0:" + PORT));
