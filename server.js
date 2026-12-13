"use strict";
// Site Foundry server: accounts, online saving, publishing, orders, bookings, payments. Node 22.13+, no packages.
const http = require("node:http"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, "data");
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const PAYSTACK = process.env.PAYSTACK_BASE || "https://api.paystack.co";
const PLATFORM_KEY = process.env.PLATFORM_PAYSTACK_KEY || "";      // your key: owners pay you
const PLAN_PRICE = Number(process.env.PLAN_PRICE || 0);            // naira per 30 days; 0 = publishing is free
const HOST = process.env.HOST || "0.0.0.0";

fs.mkdirSync(DATA, { recursive: true });
const secretFile = path.join(DATA, "secret");
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32), { mode: 0o600 });
const SECRET = fs.readFileSync(secretFile);

// The same code that draws the editor preview renders published sites.
const app = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
const block = id => app.match(new RegExp(`<(script|style) id="${id}">([\\s\\S]*?)</\\1>`))[2];
const sandbox = {}; vm.createContext(sandbox); vm.runInContext(block("core"), sandbox);
const core = sandbox.core, CSS = block("site-css"), FONTS = block("fonts");

const db = new DatabaseSync(path.join(DATA, "foundry.db"));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, phone TEXT UNIQUE, salt BLOB, hash BLOB, paykey TEXT, paid_until INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user INTEGER, expires INTEGER);
CREATE TABLE IF NOT EXISTS sites(user INTEGER, id TEXT, doc TEXT, slug TEXT UNIQUE, live TEXT, PRIMARY KEY(user,id));
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, user INTEGER, site TEXT, ref TEXT UNIQUE, kobo INTEGER, name TEXT, phone TEXT, summary TEXT, status TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS bookings(id INTEGER PRIMARY KEY, user INTEGER, site TEXT, day TEXT, time TEXT, name TEXT, phone TEXT, summary TEXT, status TEXT, created INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS one_slot ON bookings(user,site,day,time) WHERE status!='cancelled';
CREATE TABLE IF NOT EXISTS plans(ref TEXT PRIMARY KEY, user INTEGER, done INTEGER DEFAULT 0);`);
const get = (q, ...a) => db.prepare(q).get(...a), all = (q, ...a) => db.prepare(q).all(...a), run = (q, ...a) => db.prepare(q).run(...a);

class Fail extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const sha = t => crypto.createHash("sha256").update(t).digest("hex");
const seal = t => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", SECRET, iv); const b = Buffer.concat([c.update(t), c.final()]); return [iv, b, c.getAuthTag()].map(x => x.toString("base64")).join("."); };
const unseal = t => { const [iv, b, tag] = t.split(".").map(x => Buffer.from(x, "base64")); const d = crypto.createDecipheriv("aes-256-gcm", SECRET, iv); d.setAuthTag(tag); return Buffer.concat([d.update(b), d.final()]).toString(); };
const text = (v, max = 120) => String(v ?? "").trim().slice(0, max);
const need = (v, msg) => { if (!v) throw new Fail(400, msg); return v; };

const hits = new Map();
function limit(key, max, mins) {
  const now = Date.now(), h = (hits.get(key) || []).filter(t => now - t < mins * 60000);
  if (h.length >= max) throw new Fail(429, "Too many tries. Wait a few minutes.");
  h.push(now); hits.set(key, h);
  if (hits.size > 20000) hits.clear();
}
async function body(req, max) {
  let size = 0; const parts = [];
  for await (const c of req) { size += c.length; if (size > max) throw new Fail(413, "That is too large. Use smaller pictures or a video link."); parts.push(c); }
  try { return JSON.parse(Buffer.concat(parts).toString() || "{}") || {}; } catch { throw new Fail(400, "Bad request"); }
}
function session(userId) {
  const t = crypto.randomBytes(32).toString("hex");
  run("INSERT INTO sessions VALUES(?,?,?)", sha(t), userId, Date.now() + 30 * 864e5);
  return { token: t };
}
function who(req) {
  const t = (req.headers.authorization || "").replace("Bearer ", "");
  const u = t && get("SELECT u.* FROM sessions s JOIN users u ON u.id=s.user WHERE s.token=? AND s.expires>?", sha(t), Date.now());
  if (!u) throw new Fail(401, "Please sign in");
  return u;
}
const planRequired = () => PLAN_PRICE > 0 && !!PLATFORM_KEY;
const active = u => !planRequired() || u.paid_until > Date.now();

async function paystack(key, pathname, payload) {
  const r = await fetch(PAYSTACK + pathname, { method: payload ? "POST" : "GET", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" }, body: payload && JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.status) throw new Fail(502, "The payment company did not accept the request");
  return j.data;
}
// An order counts as paid only when Paystack itself confirms the reference and the amount.
async function settle(ref) {
  const o = get("SELECT * FROM orders WHERE ref=?", ref);
  if (o) {
    if (o.status !== "awaiting payment") return o.status === "paid" || o.status === "done";
    const d = await paystack(unseal(get("SELECT paykey FROM users WHERE id=?", o.user).paykey), "/transaction/verify/" + ref);
    if (d.status !== "success" || d.amount !== o.kobo || d.currency !== "NGN") return false;
    run("UPDATE orders SET status='paid' WHERE id=?", o.id); return true;
  }
  const p = get("SELECT * FROM plans WHERE ref=?", ref);
  if (!p) return false;
  if (p.done) return true;
  const d = await paystack(PLATFORM_KEY, "/transaction/verify/" + ref);
  if (d.status !== "success" || d.amount !== PLAN_PRICE * 100 || d.currency !== "NGN") return false;
  if (run("UPDATE plans SET done=1 WHERE ref=? AND done=0", ref).changes)
    run("UPDATE users SET paid_until=max(paid_until,?)+? WHERE id=?", Date.now(), 30 * 864e5, p.user);
  return true;
}

function send(res, code, data, type = "application/json", extra = {}) {
  res.writeHead(code, { "Content-Type": type + "; charset=utf-8", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin", ...extra });
  res.end(type === "application/json" ? JSON.stringify(data) : data);
}

async function handle(req, res) {
  const url = new URL(req.url, "http://x"), p = url.pathname.split("/").filter(Boolean), m = req.method;
  const ip = req.socket.remoteAddress;
  if (m === "GET" && !p.length) return send(res, 200, app, "text/html", { "X-Frame-Options": "DENY" });
  if (url.pathname === "/api/ping") return send(res, 200, { foundry: true });

  if (m === "POST" && (url.pathname === "/api/signup" || url.pathname === "/api/login")) {
    const b = await body(req, 2000), phone = String(b.phone || "").replace(/\D/g, ""), pin = String(b.pin || "");
    need(phone.length >= 7 && phone.length <= 15, "Enter a phone number");
    need(/^\d{6,12}$/.test(pin), "The PIN must be 6 to 12 digits");
    limit("ip" + ip, 40, 15); limit("ph" + phone, 8, 15);
    let u = get("SELECT * FROM users WHERE phone=?", phone);
    if (p[1] === "signup") {
      need(!u, "That number already has an account");
      const salt = crypto.randomBytes(16);
      return send(res, 200, session(Number(run("INSERT INTO users(phone,salt,hash) VALUES(?,?,?)", phone, salt, crypto.scryptSync(pin, salt, 32)).lastInsertRowid)));
    }
    if (!u || !crypto.timingSafeEqual(Buffer.from(u.hash), crypto.scryptSync(pin, Buffer.from(u.salt), 32))) throw new Fail(401, "Wrong phone number or PIN");
    return send(res, 200, session(u.id));
  }

  // Published websites
  if (m === "GET" && p[0] === "s" && p[1]) {
    const site = get("SELECT * FROM sites WHERE slug=?", p[1]);
    if (!site || !site.live) return send(res, 404, "<h1>Website not found</h1>", "text/html");
    return send(res, 200, core.buildPage(JSON.parse(site.live), CSS, FONTS, "/api/public/" + site.slug), "text/html");
  }
  if (p[0] === "api" && p[1] === "public" && m === "POST") {
    const site = need(get("SELECT * FROM sites WHERE slug=?", p[2]), "Website not found");
    limit("pub" + ip, 30, 10);
    const doc = JSON.parse(site.live), b = await body(req, 20000);
    const name = need(text(b.name, 60), "Enter your name"), phone = need(text(b.phone, 30), "Enter your phone number");
    if (p[3] === "booking") {
      const s = need(core.allSections(doc).find(x => x.type === "booking" && x.items?.some(i => i.title === b.service) && String(x.times).split(",").map(t => t.trim()).includes(b.time)), "That time is not offered");
      need(/^\d{4}-\d{2}-\d{2}$/.test(b.date) && Date.parse(b.date) >= Date.now() - 2 * 864e5, "Choose a coming day");
      try { run("INSERT INTO bookings(user,site,day,time,name,phone,summary,status,created) VALUES(?,?,?,?,?,?,?,'new',?)", site.user, site.id, b.date, b.time, name, phone, `${text(b.service, 60)} on ${b.date} at ${text(b.time, 20)}`, Date.now()); }
      catch { throw new Fail(409, "That time has just been taken. Choose another."); }
      return send(res, 200, { ok: true });
    }
    if (p[3] === "order") {
      need(doc.shop?.on && Array.isArray(b.items) && b.items.length && b.items.length <= 30, "Your cart is empty");
      // Prices come from the stored website, never from the buyer's browser.
      let naira = 0; const lines = [];
      for (const it of b.items) {
        const [sec, i] = String(it.key).split(":"), qty = Number(it.qty);
        const item = core.allSections(doc).find(x => x.id === sec && x.type === "offers")?.items?.[Number(i)];
        const price = item && core.priceOf(item.price);
        need(price > 0 && Number.isInteger(qty) && qty > 0 && qty <= 99, "Something in your cart has changed. Reload the page.");
        naira += price * qty; lines.push(`${qty} x ${text(item.title, 60)}`);
      }
      const owner = get("SELECT * FROM users WHERE id=?", site.user), email = text(b.email, 100);
      const card = !!owner.paykey && doc.shop.currency === "₦";
      if (card) need(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Enter your email to pay by card");
      const ref = "sf-" + crypto.randomBytes(10).toString("hex"), kobo = Math.round(naira * 100);
      let pay;
      if (card) pay = (await paystack(unseal(owner.paykey), "/transaction/initialize", { email, amount: kobo, currency: "NGN", reference: ref, callback_url: PUBLIC_URL + "/pay/callback" })).authorization_url;
      const summary = `${lines.join(", ")} = ${doc.shop.currency}${naira.toLocaleString("en-US")}${b.address ? ". Deliver to " + text(b.address, 200) : ""}`;
      run("INSERT INTO orders(user,site,ref,kobo,name,phone,summary,status,created) VALUES(?,?,?,?,?,?,?,?,?)", site.user, site.id, ref, kobo, name, phone, summary, card ? "awaiting payment" : "new", Date.now());
      return send(res, 200, { ok: true, pay });
    }
  }
  if (m === "GET" && url.pathname === "/pay/callback") {
    limit("pay" + ip, 30, 10);
    const ok = await settle(String(url.searchParams.get("reference")).replace(/[^\w-]/g, "")).catch(() => false);
    return send(res, 200, `<meta name="viewport" content="width=device-width"><body style="font:20px sans-serif;padding:40px;text-align:center"><h1>${ok ? "Payment received" : "Payment not confirmed"}</h1><p>${ok ? "Thank you." : "If money left your account, contact the seller with your receipt."}</p>`, "text/html");
  }
  // Paystack webhook: the body is only a hint. The reference is verified with Paystack before anything changes.
  if (m === "POST" && url.pathname === "/api/webhooks/paystack") {
    limit("hook" + ip, 600, 10);
    const b = await body(req, 100000);
    if (b.event === "charge.success") await settle(String(b.data?.reference).replace(/[^\w-]/g, ""));
    return send(res, 200, { ok: true });
  }

  // Owner-only routes
  if (p[0] !== "api") throw new Fail(404, "Not found");
  const u = who(req);
  if (url.pathname === "/api/logout") { run("DELETE FROM sessions WHERE token=?", sha(req.headers.authorization.replace("Bearer ", ""))); return send(res, 200, { ok: true }); }
  if (url.pathname === "/api/me") return send(res, 200, { phone: u.phone, payments: !!u.paykey, planRequired: planRequired(), active: active(u) });
  if (url.pathname === "/api/me/paystack" && m === "POST") {
    const key = text((await body(req, 2000)).key, 100);
    need(!key || /^sk_(test|live)_\w+$/.test(key), "A secret key starts with sk_test_ or sk_live_");
    run("UPDATE users SET paykey=? WHERE id=?", key ? seal(key) : null, u.id); return send(res, 200, { ok: true });
  }
  if (url.pathname === "/api/me/subscribe" && m === "POST") {
    need(planRequired(), "Publishing is free on this server");
    const email = need(text((await body(req, 2000)).email, 100), "Enter your email"), ref = "plan-" + crypto.randomBytes(10).toString("hex");
    const d = await paystack(PLATFORM_KEY, "/transaction/initialize", { email, amount: PLAN_PRICE * 100, currency: "NGN", reference: ref, callback_url: PUBLIC_URL + "/pay/callback" });
    run("INSERT INTO plans(ref,user) VALUES(?,?)", ref, u.id); return send(res, 200, { pay: d.authorization_url });
  }
  if (p[1] === "sites" && !p[2]) return send(res, 200, { sites: all("SELECT id,doc FROM sites WHERE user=?", u.id).map(r => ({ id: r.id, doc: JSON.parse(r.doc) })) });
  const id = String(p[2] || ""); need(p[1] === "sites" && /^[\w-]{1,60}$/.test(id), "Not found");
  if (m === "PUT" && !p[3]) {
    let doc; const raw = await body(req, 40e6);
    try { doc = core.normalize(raw); } catch { throw new Fail(400, "That is not a website file"); }
    need(get("SELECT 1 FROM sites WHERE user=? AND id=?", u.id, id) || get("SELECT count(*) n FROM sites WHERE user=?", u.id).n < 20, "Website limit reached");
    run("INSERT INTO sites(user,id,doc) VALUES(?,?,?) ON CONFLICT(user,id) DO UPDATE SET doc=excluded.doc", u.id, id, JSON.stringify(doc));
    return send(res, 200, { ok: true });
  }
  const site = need(get("SELECT * FROM sites WHERE user=? AND id=?", u.id, id), "Save the website first");
  if (m === "POST" && p[3] === "publish") {
    if (!active(u)) throw new Fail(402, "Choose Plan to pay before publishing");
    const name = JSON.parse(site.doc).name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "site";
    const slug = site.slug || name + "-" + crypto.randomBytes(3).toString("hex");
    run("UPDATE sites SET slug=?, live=doc WHERE user=? AND id=?", slug, u.id, id);
    return send(res, 200, { path: "/s/" + slug });
  }
  if (p[3] === "orders" || p[3] === "bookings") {
    const table = p[3];
    if (m === "GET") return send(res, 200, { rows: all(`SELECT id,name,phone,summary,status FROM ${table} WHERE user=? AND site=? ORDER BY id DESC LIMIT 200`, u.id, id) });
    const status = (await body(req, 500)).status; need(["done", "cancelled"].includes(status), "Unknown status");
    run(`UPDATE ${table} SET status=? WHERE id=? AND user=?`, status, Number(p[4]), u.id);
    return send(res, 200, { ok: true });
  }
  throw new Fail(404, "Not found");
}

http.createServer((req, res) => handle(req, res).catch(e => {
  if (!(e instanceof Fail)) console.error(e.message);
  if (!res.headersSent) send(res, e instanceof Fail ? e.code : 500, { error: e instanceof Fail ? e.message : "Something went wrong" });
})).listen(PORT, HOST, () => console.log("Site Foundry on " + PUBLIC_URL));
