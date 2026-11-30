// Import a pasted list (e.g. a WhatsApp "INTERESTED STUDENTS LIST"), compare it with the
// participants on file, and build a draft of changes for an organiser to approve.
"use strict";

// "12. Name – +971 50 123 4567", "Name-0501234567", "Name——05566209277", "Name 0502798011",
// or the number alone on the next line.
const PHONE_AT_END = /(\+?\d[\d\s().-]{5,}\d)\s*$/;
const PHONE_ONLY = /^\+?[\d\s().-]{7,}$/;

function parseList(text) {
  const entries = [];
  const lines = String(text || "").replace(/\r/g, "").split("\n");
  lines.forEach((raw, idx) => {
    const line = raw.replace(/[‎‏‪-‮]/g, "").trim();
    if (!line) return;
    const m = line.match(/^(\d{1,4})\s*[.)\-]\s*(.+)$/);
    if (m) {
      const rest = m[2].trim();
      const pm = rest.match(PHONE_AT_END);
      let name = pm ? rest.slice(0, pm.index) : rest;
      name = name.replace(/[\s\-–—:,|/]+$/u, "").replace(/\s+/g, " ").trim();
      if (!name) return;
      if (name === name.toLowerCase()) name = name.replace(/(^|[\s'-])\p{L}/gu, (c) => c.toUpperCase());
      entries.push({ line: idx + 1, listNo: +m[1], name, phoneRaw: pm ? pm[1].trim() : "", text: line });
      return;
    }
    // a number on its own line belongs to the entry above it
    const last = entries[entries.length - 1];
    if (last && !last.phoneRaw && PHONE_ONLY.test(line)) { last.phoneRaw = line; last.text += " " + line; }
    // anything else is a heading ("ATTENTION TO ALL STUDENTS", ...) and is ignored
  });
  return entries;
}

function lev(a, b) {
  if (a === b) return 0;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
// Two names look alike when at least two words match (allowing one typo in longer words).
function similar(tokA, tokB) {
  let hits = 0; const used = new Set();
  for (const a of tokA) {
    const j = tokB.findIndex((b, k) => !used.has(k) && (a === b || (a.length >= 4 && b.length >= 4 && lev(a, b) <= 1)));
    if (j >= 0) { used.add(j); hits++; }
  }
  return hits >= 2;
}

/**
 * h = { normName, normPhone, phoneOk, phoneStore }
 * Returns { items, summary }. Each item: { key, kind, name, phone, phoneOld, existing, note, on, actionable }
 *   kind: add | phone-add | phone-update | same | attention
 */
function buildDraft(text, people, h) {
  const entries = parseList(text);
  const byName = new Map(people.map((p) => [h.normName(p.name), p]));
  const byPhone = new Map(people.filter((p) => p.phone).map((p) => [h.normPhone(p.phone), p]));
  const tokens = people.map((p) => ({ p, t: h.normName(p.name).split(" ") }));
  const seen = new Map();            // pasted name -> first entry
  const pastedPhones = new Map();    // pasted phone -> name
  const items = [];
  const ref = (p) => p ? { id: p.id, no: p.no, name: p.name, phone: p.phone || "" } : null;

  for (const e of entries) {
    const nk = h.normName(e.name);
    const ph = e.phoneRaw ? h.normPhone(e.phoneRaw) : "";
    const phoneValid = ph ? h.phoneOk(ph) : false;
    const base = { line: e.line, listNo: e.listNo, name: e.name, text: e.text, phone: phoneValid ? h.phoneStore(ph) : "", phoneRaw: e.phoneRaw };

    // same name twice in the pasted list
    if (seen.has(nk)) {
      const first = seen.get(nk);
      const samePhone = !ph || !first.ph || ph === first.ph;
      items.push({ ...base, key: "dup:" + e.line, kind: samePhone ? "same" : "attention", actionable: false,
        note: samePhone ? `Listed twice (also line ${first.line}). Counted once.` : `Listed twice with different numbers (line ${first.line} has ${first.phoneRaw || "none"}). Check which is right.` });
      continue;
    }
    seen.set(nk, { line: e.line, ph, phoneRaw: e.phoneRaw });

    if (ph && !phoneValid) {
      const ex = byName.get(nk);
      items.push({ ...base, key: "bad:" + e.line, kind: "attention", actionable: false, existing: ref(ex),
        note: `“${e.phoneRaw}” is not a valid UAE mobile (needs 9 digits after 0 / +971, starting with 5). ${ex ? "Not changed." : "Not added."}` });
      continue;
    }
    // the same number twice in the pasted list
    if (ph && pastedPhones.has(ph) && pastedPhones.get(ph) !== nk) {
      items.push({ ...base, key: "pdup:" + e.line, kind: "attention", actionable: false, note: `This number is also given for “${pastedPhones.get(ph)}” in the pasted list.` });
      continue;
    }
    if (ph) pastedPhones.set(ph, nk);

    const ex = byName.get(nk);
    const owner = ph ? byPhone.get(ph) : null;

    if (ex) {
      const cur = ex.phone ? h.normPhone(ex.phone) : "";
      if (!ph || ph === cur) {
        items.push({ ...base, key: "same:" + ex.id, kind: "same", actionable: false, existing: ref(ex), note: !ph && cur ? "No number in the pasted list; keeping the one on file." : "" });
      } else if (owner && owner.id !== ex.id) {
        items.push({ ...base, key: "own:" + ex.id, kind: "attention", actionable: false, existing: ref(ex), note: `This number already belongs to #${owner.no} ${owner.name}.` });
      } else if (!cur || !h.phoneOk(cur)) {
        items.push({ ...base, key: "padd:" + ex.id, kind: "phone-add", actionable: true, on: true, existing: ref(ex), phoneOld: ex.phone || "",
          note: cur ? "Replaces an incomplete number." : "" });
      } else {
        const byParticipant = ex.updatedBy === "participant";
        items.push({ ...base, key: "pupd:" + ex.id, kind: "phone-update", actionable: true, on: !byParticipant, existing: ref(ex), phoneOld: ex.phone,
          note: byParticipant ? "The number on file was entered by the participant on the site. Left unticked." : "" });
      }
      continue;
    }

    // not on file: a new person (unless the number is taken)
    if (owner) {
      items.push({ ...base, key: "own:" + e.line, kind: "attention", actionable: false, existing: ref(owner), note: `This number already belongs to #${owner.no} ${owner.name}. Same person with a different spelling?` });
      continue;
    }
    const t = nk.split(" ");
    const look = tokens.find((x) => similar(t, x.t));
    items.push({ ...base, key: "add:" + nk, kind: "add", actionable: true, on: !look, existing: ref(look && look.p),
      note: look ? `Looks like #${look.p.no} ${look.p.name}. Left unticked; tick only if this is a different person.` : "" });
  }

  const pastedNames = new Set(seen.keys());
  const notInPaste = people.filter((p) => !pastedNames.has(h.normName(p.name))).length;
  const count = (k) => items.filter((i) => i.kind === k).length;
  return {
    items,
    summary: { lines: entries.length, add: count("add"), phoneAdd: count("phone-add"), phoneUpdate: count("phone-update"), same: count("same"), attention: count("attention"), notInPaste },
  };
}

module.exports = { parseList, buildDraft };
