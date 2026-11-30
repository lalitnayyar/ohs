// Occupational Health Screening registration site.
// Zero dependencies: Node.js 18+ only. Data is kept in data/db.json.
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { tablePdf } = require("./pdf");
const { reportIntro } = require("./report");
const { buildDraft } = require("./import");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "db.json");
const SEED_FILE = path.join(__dirname, "seed", "roster.json");
const PUBLIC_DIR = path.join(__dirname, "public");
const TRUST_PROXY = process.env.TRUST_PROXY !== "0";

if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 8) {
  console.error("Set ADMIN_PASSWORD (at least 8 characters) before starting.");
  process.exit(1);
}

// ---------- normalisation & validation ----------
const fold = (s) => String(s).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
const normName = (s) => fold(s).replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean).sort().join(" ");
const normEmail = (s) => String(s || "").trim().toLowerCase();
function normPhone(s) {
  let d = String(s || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("971")) d = d.slice(3);
  if (d.startsWith("0")) d = d.slice(1);
  return d;
}
const phoneOk = (s) => { const d = normPhone(s); return d.length === 9 && d[0] === "5"; };
const phoneStore = (s) => (normPhone(s) ? "0" + normPhone(s) : "");
const emailOk = (e) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e);
const cleanName = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 120);
const status = (p) => (!p.phone ? "need" : phoneOk(p.phone) ? "done" : "check");

// Version of the page being served; the page reloads itself when this changes after an update.
const APP_VERSION = (() => {
  try { return crypto.createHash("sha256").update(fs.readFileSync(path.join(PUBLIC_DIR, "index.html"))).update(fs.readFileSync(__filename)).digest("hex").slice(0, 12); }
  catch { return String(Date.now()); }
})();

// ---------- storage ----------
let db = { people: [], log: [] };
function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DB_FILE)) {
    db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    db.log = db.log || [];
    return;
  }
  const seed = fs.existsSync(SEED_FILE) ? JSON.parse(fs.readFileSync(SEED_FILE, "utf8")).people || [] : [];
  const now = Date.now();
  db.people = seed.map((p) => ({
    id: crypto.randomUUID(), no: p.no, name: cleanName(p.name), phone: phoneStore(p.phone), email: normEmail(p.email),
    source: "list", createdAt: now, updatedAt: 0, updatedBy: "",
  }));
  save();
  console.log(`Seeded ${db.people.length} participants from ${SEED_FILE}`);
}
let saving = Promise.resolve();
function save() {
  const snapshot = JSON.stringify(db, null, 1);
  saving = saving.then(() => {
    const tmp = DB_FILE + ".tmp";
    fs.writeFileSync(tmp, snapshot);
    fs.renameSync(tmp, DB_FILE);
  }).catch((e) => console.error("Save failed:", e));
  return saving;
}
function backupDaily() {
  try {
    const dir = path.join(DATA_DIR, "backups");
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, "db-" + new Date().toISOString().slice(0, 10) + ".json");
    if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify(db));
  } catch (e) { console.error("Backup failed:", e); }
}
const addLog = (type, p, who) => {
  db.log.push({ at: Date.now(), type, id: p.id, name: p.name, who });
  if (db.log.length > 2000) db.log = db.log.slice(-2000);
};

// ---------- duplicate checks ----------
function findDup({ name, phone, email }, exceptId) {
  const n = name ? normName(name) : "", ph = phone ? normPhone(phone) : "", m = email ? normEmail(email) : "";
  const hit = {};
  for (const p of db.people) {
    if (p.id === exceptId) continue;
    if (n && !hit.name && normName(p.name) === n) hit.name = p;
    if (ph && !hit.phone && p.phone && normPhone(p.phone) === ph) hit.phone = p;
    if (m && !hit.email && p.email && normEmail(p.email) === m) hit.email = p;
  }
  return hit;
}
function dupMessages(hit) {
  const e = {};
  if (hit.name) e.name = "This name is already on the list.";
  if (hit.phone) e.phone = "This mobile number is already used by another participant.";
  if (hit.email) e.email = "This email is already used by another participant.";
  return e;
}

// ---------- views ----------
// Public hint shows the first 2 and last 2 digits only (e.g. "056 ••• ••79"), so it can't be used as proof.
const phoneHint = (p) => { const d = normPhone(p.phone); if (!d) return ""; return d.length >= 6 ? "0" + d.slice(0, 2) + " ••• ••" + d.slice(-2) : "•••"; };
const maskEmail = (e) => { if (!e) return ""; const [u, d] = e.split("@"); return (u ? u[0] : "") + "•••@" + (d || ""); };
function publicView(p) {
  return { id: p.id, no: p.no, name: p.name, status: status(p), phoneHint: phoneHint(p), email: maskEmail(p.email), hasEmail: !!p.email, source: p.source, updatedAt: p.updatedAt, confirmedAt: p.confirmedAt || 0 };
}
// Proving it's you = typing the full mobile number that is on file. Wrong tries are limited per name.
const ownsPhone = (p, typed) => { const t = normPhone(typed); return !!t && phoneOk(p.phone) && t === normPhone(p.phone); };
const proofFails = new Map();
function lockedOut(id) { const f = proofFails.get(id); return !!f && f.n >= 5 && Date.now() < f.until; }
function failedProof(id) {
  const now = Date.now(), f = proofFails.get(id);
  if (!f || now > f.until) proofFails.set(id, { n: 1, until: now + 3600 * 1000 }); else f.n++;
}
function adminView(p) {
  return { ...publicView(p), phone: p.phone, email: p.email, createdAt: p.createdAt, updatedBy: p.updatedBy };
}
function stats() {
  const all = db.people;
  const done = all.filter((p) => status(p) === "done").length;
  const fromList = all.filter((p) => p.source === "list" && status(p) === "done" && !p.phoneAddedLater).length;
  const dupIds = new Set();
  const seen = { n: new Map(), p: new Map(), m: new Map() };
  for (const p of all) for (const [k, key] of [["n", normName(p.name)], ["p", normPhone(p.phone)], ["m", normEmail(p.email)]]) {
    if (!key) continue;
    if (seen[k].has(key)) { dupIds.add(p.id); dupIds.add(seen[k].get(key)); } else seen[k].set(key, p.id);
  }
  const recent = db.log.slice(-8).reverse().map((l) => ({ at: l.at, type: l.type, name: l.name }));
  return {
    total: all.length, done, need: all.filter((p) => status(p) === "need").length, check: all.filter((p) => status(p) === "check").length,
    email: all.filter((p) => p.email).length, fromList, added: done - fromList,
    registered: all.filter((p) => p.source === "registered").length, onList: all.filter((p) => p.source === "list").length,
    duplicates: dupIds.size, recent,
    confirmed: all.filter((p) => p.confirmedAt).length,
    version: APP_VERSION,
  };
}

// ---------- http helpers ----------
const SEC_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
};
function send(res, code, obj, extra = {}) {
  const body = typeof obj === "string" ? obj : JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": typeof obj === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8", "Cache-Control": "no-store", ...SEC_HEADERS, ...extra });
  res.end(body);
}
function readJson(req, max = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > max) { reject(Object.assign(new Error("too large"), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { reject(Object.assign(new Error("bad json"), { code: 400 })); } });
    req.on("error", reject);
  });
}
// Only trust X-Forwarded-For when the request came from a local/private proxy (Caddy, nginx).
const isPrivate = (a) => /^(::ffff:)?(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^::1$/.test(a || "");
function clientIp(req) {
  const remote = req.socket.remoteAddress || "";
  const xf = TRUST_PROXY && isPrivate(remote) && req.headers["x-forwarded-for"];
  return (xf ? String(xf).split(",").pop() : remote).trim();
}
const buckets = new Map();
function limited(ip, key, max, windowMs) {
  const k = key + "|" + ip, now = Date.now();
  const b = buckets.get(k) || { n: 0, reset: now + windowMs };
  if (now > b.reset) { b.n = 0; b.reset = now + windowMs; }
  b.n++; buckets.set(k, b);
  return b.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k); }, 60000).unref();
function isAdmin(req) {
  const h = String(req.headers.authorization || "");
  if (!h.startsWith("Bearer ")) return false;
  const a = crypto.createHash("sha256").update(h.slice(7)).digest();
  const b = crypto.createHash("sha256").update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}
function exportRows(admin, filter) {
  const label = { need: "Missing mobile", check: "Check number", done: "Complete" };
  return [...db.people].sort((a, b) => a.no - b.no)
    .filter((x) => filter === "missing" ? status(x) !== "done" : filter === "done" ? status(x) === "done" : true)
    .map((x) => ({
      no: x.no, name: x.name,
      // spaced format keeps the leading 0 when the CSV is opened in Excel
      mobile: admin ? (normPhone(x.phone).length === 9 ? "0" + normPhone(x.phone).replace(/^(\d{2})(\d{3})(\d{4})$/, "$1 $2 $3") : x.phone) : phoneHint(x),
      email: admin ? x.email : maskEmail(x.email),
      status: label[status(x)],
      source: x.source === "list" ? "Original list" : "New registration",
      updated: x.updatedAt ? new Date(x.updatedAt).toISOString().replace("T", " ").slice(0, 16) : "",
    }));
}
const csvCell = (s) => { let t = String(s ?? ""); if (/^[=+\-@]/.test(t)) t = "'" + t; return '"' + t.replace(/"/g, '""') + '"'; };

// ---------- routes ----------
async function api(req, res, url) {
  const ip = clientIp(req);
  const admin = isAdmin(req);
  const m = req.method;
  const p = url.pathname;

  if (m === "GET" && p === "/api/participants") return send(res, 200, { admin, people: db.people.map(admin ? adminView : publicView) });
  if (m === "GET" && p === "/api/stats") return send(res, 200, stats());

  if (m === "POST" && p === "/api/admin/login") {
    if (limited(ip, "login", 10, 15 * 60000)) return send(res, 429, { error: "Too many attempts. Try again in 15 minutes." });
    return admin ? send(res, 200, { ok: true }) : send(res, 401, { error: "Wrong password." });
  }

  if (m === "POST" && p === "/api/check") {
    if (limited(ip, "check", 60, 10 * 60000)) return send(res, 429, { error: "Too many checks. Wait a few minutes." });
    const b = await readJson(req);
    const q = String(b.q || "").trim().slice(0, 160);
    const hit = findDup({ name: q, phone: normPhone(q).length >= 9 ? q : "", email: q.includes("@") ? q : "" });
    return send(res, 200, { name: !!hit.name, phone: !!hit.phone, email: !!hit.email });
  }

  // participant adds or updates own contact details
  let mm = p.match(/^\/api\/participants\/([0-9a-f-]{36})\/contact$/);
  if (m === "POST" && mm) {
    if (!admin && limited(ip, "write", 20, 10 * 60000)) return send(res, 429, { error: "Too many changes from this connection. Wait a few minutes." });
    const person = db.people.find((x) => x.id === mm[1]);
    if (!person) return send(res, 404, { error: "This name is no longer on the list. Refresh the page." });
    const b = await readJson(req);
    const phone = String(b.phone || "").trim(), email = String(b.email || "").trim();
    const errors = {};
    const hasValidPhone = phoneOk(person.phone);
    if (phone) { if (!phoneOk(phone)) errors.phone = "Enter a UAE mobile number, for example 050 123 4567."; }
    else if (!hasValidPhone) errors.phone = "Enter your mobile number.";
    if (email && !emailOk(email)) errors.email = "Enter a valid email, or leave it empty.";
    if (!phone && !email) errors.email = errors.email || "Enter a mobile number or an email to save.";
    // changing details already on file needs the current full mobile number
    const changingPhone = phone && hasValidPhone && normPhone(phone) !== normPhone(person.phone);
    const changingEmail = email && person.email && normEmail(email) !== person.email && hasValidPhone;
    if (!admin && (changingPhone || changingEmail)) {
      if (lockedOut(person.id)) return send(res, 429, { error: "Too many wrong numbers for this name. Try again in an hour, or ask the organiser." });
      if (!ownsPhone(person, b.currentPhone)) { failedProof(person.id); errors.currentPhone = "Enter the mobile number that is on file now, so we know it's you."; }
    }
    if (Object.keys(errors).length) return send(res, 400, { errors });
    const dup = dupMessages(findDup({ phone, email }, person.id));
    if (Object.keys(dup).length) return send(res, 409, { errors: dup });
    if (phone) { if (person.source === "list" && !hasValidPhone) person.phoneAddedLater = true; person.phone = phoneStore(phone); }
    if (email) person.email = normEmail(email);
    person.updatedAt = Date.now(); person.updatedBy = admin ? "organiser" : "participant";
    if (!admin) person.confirmedAt = person.updatedAt;
    addLog("updated", person, person.updatedBy);
    await save();
    return send(res, 200, { person: admin ? adminView(person) : publicView(person) });
  }

  // participant proves it's them (full current mobile) and gets their real details to edit
  mm = p.match(/^\/api\/participants\/([0-9a-f-]{36})\/unlock$/);
  if (m === "POST" && mm) {
    if (!admin && limited(ip, "unlock", 15, 10 * 60000)) return send(res, 429, { error: "Too many tries from this connection. Wait a few minutes." });
    const person = db.people.find((x) => x.id === mm[1]);
    if (!person) return send(res, 404, { error: "This name is no longer on the list. Refresh the page." });
    if (!admin && lockedOut(person.id)) return send(res, 429, { error: "Too many wrong numbers for this name. Try again in an hour, or ask the organiser." });
    const b = await readJson(req);
    if (!admin && !ownsPhone(person, b.currentPhone)) {
      failedProof(person.id);
      return send(res, 400, { errors: { currentPhone: "That number doesn't match the one on file. Check it and try again." } });
    }
    proofFails.delete(person.id);
    return send(res, 200, { phone: person.phone, email: person.email });
  }

  // participant confirms the details on file are correct
  mm = p.match(/^\/api\/participants\/([0-9a-f-]{36})\/confirm$/);
  if (m === "POST" && mm) {
    if (!admin && limited(ip, "write", 20, 10 * 60000)) return send(res, 429, { error: "Too many changes from this connection. Wait a few minutes." });
    const person = db.people.find((x) => x.id === mm[1]);
    if (!person) return send(res, 404, { error: "This name is no longer on the list. Refresh the page." });
    if (status(person) !== "done") return send(res, 400, { errors: { phone: "Please add your mobile number first." } });
    person.confirmedAt = Date.now();
    addLog("confirmed", person, "participant");
    await save();
    return send(res, 200, { person: admin ? adminView(person) : publicView(person) });
  }

  // new registration
  if (m === "POST" && p === "/api/participants") {
    if (!admin && limited(ip, "write", 20, 10 * 60000)) return send(res, 429, { error: "Too many changes from this connection. Wait a few minutes." });
    const b = await readJson(req);
    const name = cleanName(b.name), phone = String(b.phone || "").trim(), email = String(b.email || "").trim();
    const errors = {};
    if (normName(name).length < 3) errors.name = "Enter the participant's full name.";
    else if (normName(name).split(" ").length < 2) errors.name = "Enter first and last name.";
    if (!phone) errors.phone = "Enter a mobile number."; else if (!phoneOk(phone)) errors.phone = "Enter a UAE mobile number, for example 050 123 4567.";
    if (email && !emailOk(email)) errors.email = "Enter a valid email, or leave it empty.";
    if (Object.keys(errors).length) return send(res, 400, { errors });
    const hit = findDup({ name, phone, email });
    const dup = dupMessages(hit);
    if (hit.name && hit.name.source === "list") dup.name = "This name is already on the list. Use “Add my number” instead.";
    if (Object.keys(dup).length) return send(res, 409, { errors: dup });
    const person = { id: crypto.randomUUID(), no: Math.max(0, ...db.people.map((x) => x.no || 0)) + 1, name, phone: phoneStore(phone), email: normEmail(email),
      source: "registered", createdAt: Date.now(), updatedAt: Date.now(), updatedBy: admin ? "organiser" : "participant", confirmedAt: admin ? 0 : Date.now() };
    db.people.push(person);
    addLog("registered", person, person.updatedBy);
    await save();
    return send(res, 201, { person: admin ? adminView(person) : publicView(person) });
  }

  // organiser only
  mm = p.match(/^\/api\/participants\/([0-9a-f-]{36})$/);
  if (mm && (m === "PUT" || m === "DELETE")) {
    if (!admin) return send(res, 401, { error: "Organiser password required." });
    const i = db.people.findIndex((x) => x.id === mm[1]);
    if (i < 0) return send(res, 404, { error: "Not found." });
    const person = db.people[i];
    if (m === "DELETE") { db.people.splice(i, 1); addLog("removed", person, "organiser"); await save(); return send(res, 200, { ok: true }); }
    const b = await readJson(req);
    const name = b.name != null ? cleanName(b.name) : person.name;
    const phone = b.phone != null ? String(b.phone).trim() : person.phone;
    const email = b.email != null ? String(b.email).trim() : person.email;
    const errors = {};
    if (normName(name).length < 3) errors.name = "Enter a full name.";
    if (phone && !phoneOk(phone)) errors.phone = "Enter a UAE mobile number, or leave it empty.";
    if (email && !emailOk(email)) errors.email = "Enter a valid email, or leave it empty.";
    if (Object.keys(errors).length) return send(res, 400, { errors });
    const dup = dupMessages(findDup({ name, phone, email }, person.id));
    if (Object.keys(dup).length) return send(res, 409, { errors: dup });
    Object.assign(person, { name, phone: phoneStore(phone), email: normEmail(email), updatedAt: Date.now(), updatedBy: "organiser" });
    addLog("edited", person, "organiser");
    await save();
    return send(res, 200, { person: adminView(person) });
  }

  // Import a pasted list: preview a draft of changes, then apply only what the organiser approved.
  if (m === "POST" && (p === "/api/import/preview" || p === "/api/import/apply")) {
    if (!admin) return send(res, 401, { error: "Organiser password required." });
    const b = await readJson(req, 256 * 1024);
    const text = String(b.text || "");
    if (!text.trim()) return send(res, 400, { error: "Paste a list first." });
    const H = { normName, normPhone, phoneOk, phoneStore };
    const draft = buildDraft(text, db.people, H);
    if (p === "/api/import/preview") return send(res, 200, draft);

    const accept = new Set(Array.isArray(b.accept) ? b.accept.map(String) : []);
    const chosen = draft.items.filter((i) => i.actionable && accept.has(i.key));
    if (!chosen.length) return send(res, 400, { error: "Nothing selected to apply." });
    // safety copy of the data before any change
    try {
      const dir = path.join(DATA_DIR, "backups"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "pre-import-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json"), JSON.stringify(db));
    } catch (e) { return send(res, 500, { error: "Could not make a backup, so nothing was changed." }); }
    const done = [], skipped = [];
    for (const it of chosen) {
      if (it.kind === "add") {
        const dup = findDup({ name: it.name, phone: it.phone });
        if (dup.name || dup.phone) { skipped.push({ name: it.name, reason: dup.name ? "name already on the list" : "number already used" }); continue; }
        const person = { id: crypto.randomUUID(), no: Math.max(0, ...db.people.map((x) => x.no || 0)) + 1, name: cleanName(it.name), phone: it.phone, email: "",
          source: "list", createdAt: Date.now(), updatedAt: Date.now(), updatedBy: "organiser", confirmedAt: 0 };
        db.people.push(person); addLog("imported", person, "organiser"); done.push({ name: person.name, what: "added" });
      } else {
        const person = it.existing && db.people.find((x) => x.id === it.existing.id);
        if (!person) { skipped.push({ name: it.name, reason: "no longer on the list" }); continue; }
        const dup = findDup({ phone: it.phone }, person.id);
        if (dup.phone) { skipped.push({ name: it.name, reason: "number already used by " + dup.phone.name }); continue; }
        Object.assign(person, { phone: it.phone, updatedAt: Date.now(), updatedBy: "organiser" });
        addLog("import-phone", person, "organiser"); done.push({ name: person.name, what: it.kind === "phone-add" ? "phone added" : "phone updated" });
      }
    }
    await save();
    return send(res, 200, { applied: done.length, done, skipped });
  }

  // Plain-text list in the style of the WhatsApp message. Real numbers, so organisers only.
  if (m === "GET" && p === "/api/report.txt") {
    if (!admin) return send(res, 401, { error: "Sign in as organiser to get the text list." });
    // one unbroken number (e.g. +971581588266) so phones detect it as a tappable number
    const intl = (ph) => { const d = normPhone(ph); return d ? `+971${d}` : ""; };
    const list = [...db.people].sort((a, b) => a.no - b.no)
      .filter((x) => { const f = url.searchParams.get("filter"); return f === "missing" ? status(x) !== "done" : f === "done" ? status(x) === "done" : true; });
    // "1. Name – +971 .." with no padding, so WhatsApp shows it as a numbered list
    const lines = list.map((x, i) => `${i + 1}. ${x.name}${x.phone ? " – " + intl(x.phone) : ""}`);
    const text = ["ATTENTION TO ALL STUDENTS", "", "If you are interested, kindly find the updated list below.", "", "INTERESTED STUDENTS LIST", "", ...lines, ""].join("\n");
    const stamp = new Date().toISOString().slice(0, 10);
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `attachment; filename="interested-students-list-${stamp}.txt"`, "Cache-Control": "no-store", ...SEC_HEADERS });
    return res.end(text);
  }

  // Invitation report: event header + SL No / Full Name / Phone Number. Real numbers, so organisers only.
  if (m === "GET" && p === "/api/report.pdf") {
    if (!admin) return send(res, 401, { error: "Sign in as organiser to download the invitation report." });
    const rows = exportRows(true, String(url.searchParams.get("filter") || "all"))
      .map((r, i) => ({ sl: i + 1, name: r.name, phone: r.mobile }));
    const generated = new Date().toLocaleString("en-GB", { timeZone: process.env.TZ || "Asia/Dubai", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
    const pdf = tablePdf({
      portrait: true, size: 10, rowH: 19,
      title: "Occupational Health Screening – World Record Attempt",
      subtitle: `Registered participants (${rows.length}) · generated ${generated}`,
      intro: reportIntro({ count: rows.length, generated }),
      footerNote: "Occupational Health Screening World Record Attempt · RTA and Aster Hospital · Organiser copy, keep private",
      columns: [
        { title: "SL No", width: 60, key: "sl" },
        { title: "Full Name", width: 303, key: "name" },
        { title: "Phone Number", width: 160, key: "phone" },
      ],
      rows,
    });
    const stamp = new Date().toISOString().slice(0, 10);
    res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="health-screening-invitation-report-${stamp}.pdf"`, "Content-Length": pdf.length, "Cache-Control": "no-store", ...SEC_HEADERS });
    return res.end(pdf);
  }

  // Downloads for everyone: visitors get the same partly hidden details as on screen, organisers get full details.
  const ex = p.match(/^\/api\/export\.(csv|pdf)$/);
  if (m === "GET" && ex) {
    if (!admin && limited(ip, "export", 20, 10 * 60000)) return send(res, 429, { error: "Too many downloads. Wait a few minutes." });
    const rows = exportRows(admin, String(url.searchParams.get("filter") || "all"));
    const stamp = new Date().toISOString().slice(0, 10);
    const name = `health-screening-participants-${stamp}${admin ? "-full" : ""}`;
    if (ex[1] === "csv") {
      const head = ["No", "Name", "Mobile", "Email", "Status", "Source", "Last updated"];
      const lines = [head.map(csvCell).join(",")].concat(rows.map((r) => [r.no, r.name, r.mobile, r.email, r.status, r.source, r.updated].map(csvCell).join(",")));
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}.csv"`, "Cache-Control": "no-store", ...SEC_HEADERS });
      return res.end("﻿" + lines.join("\r\n"));
    }
    const filterLabel = { missing: "Missing mobile", done: "Mobile on file" }[url.searchParams.get("filter")] || "All participants";
    const when = new Date().toLocaleString("en-GB", { timeZone: process.env.TZ || "Asia/Dubai", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
    const STATUS_COLOR = { "Complete": "#17803d", "Missing mobile": "#a4570a", "Check number": "#b3261e" };
    const pdf = tablePdf({
      title: "Occupational Health Screening at RTA",
      subtitle: `Participant list · ${filterLabel} · ${rows.length} participants · generated ${when}`,
      footerNote: admin ? "Full details: organiser copy. Keep private." : "Mobile numbers and emails are partly hidden.",
      columns: [
        { title: "No", width: 34, key: "no" },
        { title: "Name", width: 220, key: "name" },
        { title: "Mobile", width: 112, key: "mobile" },
        { title: "Email", width: 190, key: "email" },
        { title: "Status", width: 100, key: "status", color: (r) => STATUS_COLOR[r.status] },
        { title: "Source", width: 114, key: "source" },
      ],
      rows,
    });
    res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${name}.pdf"`, "Content-Length": pdf.length, "Cache-Control": "no-store", ...SEC_HEADERS });
    return res.end(pdf);
  }

  return send(res, 404, { error: "Not found." });
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".png": "image/png" };
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/" || !path.extname(rel)) rel = "/index.html";
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, "Forbidden");
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, "Not found");
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache", ...SEC_HEADERS });
    res.end(buf);
  });
}

load();
backupDaily();
setInterval(backupDaily, 6 * 3600 * 1000).unref();

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed");
    return serveStatic(req, res, url);
  } catch (e) {
    if (e && e.code === 413) return send(res, 413, { error: "Request too large." });
    if (e && e.code === 400) return send(res, 400, { error: "Bad request." });
    console.error(e);
    return send(res, 500, { error: "Something went wrong on the server. Try again." });
  }
}).listen(PORT, HOST, () => console.log(`Health screening site on http://${HOST}:${PORT}`));
