// Minimal PDF table writer: A4 landscape, built-in Helvetica, no dependencies.
"use strict";

// Helvetica widths (per 1000 units) for WinAnsi 32..126; other characters use an average.
const HELV = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
const HELVB = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];

// Map text to WinAnsi (Latin-1 plus a few extras such as the bullet).
const EXTRA = { "•": 0x95, "–": 0x96, "—": 0x97, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "€": 0x80, "…": 0x85 };
function toWinAnsi(s) {
  const out = [];
  for (const ch of String(s ?? "")) {
    const c = ch.codePointAt(0);
    if (EXTRA[ch]) out.push(EXTRA[ch]);
    else if (c >= 32 && c <= 126) out.push(c);
    else if (c >= 160 && c <= 255) out.push(c);
    else {
      const base = ch.normalize("NFKD").replace(/[̀-ͯ]/g, "");
      out.push(...[...base].map((b) => { const k = b.codePointAt(0); return k >= 32 && k <= 126 ? k : 63; }));
    }
  }
  return out;
}
function textWidth(bytes, size, bold) {
  const t = bold ? HELVB : HELV;
  return bytes.reduce((w, b) => w + (b >= 32 && b <= 126 ? t[b - 32] : 556), 0) * size / 1000;
}
function fit(s, maxW, size, bold) {
  let b = toWinAnsi(s);
  if (textWidth(b, size, bold) <= maxW) return b;
  const dots = [0x85];
  while (b.length && textWidth(b.concat(dots), size, bold) > maxW) b = b.slice(0, -1);
  return b.concat(dots);
}
function pdfStr(bytes) {
  let s = "(";
  for (const b of bytes) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) s += "\\" + String.fromCharCode(b);
    else if (b < 32 || b > 126) s += "\\" + b.toString(8).padStart(3, "0");
    else s += String.fromCharCode(b);
  }
  return s + ")";
}
const rgb = (hex) => { const n = parseInt(hex.slice(1), 16); return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255].map((v) => v.toFixed(3)).join(" "); };

/**
 * columns: [{ title, width, key, color?: (row) => "#rrggbb" }]
 * rows: array of objects
 */
function tablePdf({ title, subtitle, columns, rows, footerNote }) {
  const W = 842, H = 595, M = 36, rowH = 17, size = 9, headH = 20;
  const top = H - M - 48;               // first table row baseline area
  const perPage = Math.max(1, Math.floor((top - M - 20) / rowH));
  const pages = [];
  for (let i = 0; i < Math.max(rows.length, 1); i += perPage) pages.push(rows.slice(i, i + perPage));
  const tableW = columns.reduce((a, c) => a + c.width, 0);

  const streams = pages.map((pageRows, pi) => {
    const ops = [];
    const text = (x, y, bytes, sz, bold, color) => ops.push(`BT /${bold ? "F2" : "F1"} ${sz} Tf ${color ? rgb(color) : "0.12 0.17 0.17"} rg ${x.toFixed(1)} ${y.toFixed(1)} Td ${pdfStr(bytes)} Tj ET`);
    // title block
    text(M, H - M - 14, toWinAnsi(title), 15, true, "#0f2a2a");
    text(M, H - M - 30, toWinAnsi(subtitle), 9, false, "#546b69");
    // header row
    let y = top;
    ops.push(`${rgb("#0b7a6e")} rg ${M} ${y - 6} ${tableW} ${headH} re f`);
    let x = M;
    for (const c of columns) { text(x + 5, y, fit(c.title, c.width - 10, size, true), size, true, "#ffffff"); x += c.width; }
    y -= headH;
    // body rows
    pageRows.forEach((r, i) => {
      if (i % 2 === 1) ops.push(`${rgb("#eef3f2")} rg ${M} ${y - 5} ${tableW} ${rowH} re f`);
      let cx = M;
      for (const c of columns) {
        const v = r[c.key];
        text(cx + 5, y, fit(v, c.width - 10, size, false), size, false, c.color ? c.color(r) : null);
        cx += c.width;
      }
      y -= rowH;
    });
    if (!rows.length) text(M + 5, y, toWinAnsi("No participants in this list."), size, false, "#546b69");
    // footer
    ops.push(`${rgb("#d3dedb")} RG 0.5 w ${M} ${M + 8} m ${W - M} ${M + 8} l S`);
    text(M, M - 4, toWinAnsi(footerNote || ""), 8, false, "#546b69");
    const pg = toWinAnsi(`Page ${pi + 1} of ${pages.length}`);
    text(W - M - textWidth(pg, 8, false), M - 4, pg, 8, false, "#546b69");
    return ops.join("\n");
  });

  // assemble objects: 1 catalog, 2 pages, 3 F1, 4 F2, then page+content pairs
  const objs = [];
  objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objs[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  const kids = [];
  streams.forEach((s, i) => {
    const pageId = 5 + i * 2, contentId = pageId + 1;
    kids.push(`${pageId} 0 R`);
    objs[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
    objs[contentId] = `<< /Length ${Buffer.byteLength(s, "latin1")} >>\nstream\n${s}\nendstream`;
  });
  objs[2] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;

  let out = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets = [];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = Buffer.byteLength(out, "latin1");
    out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i++) out += String(offsets[i]).padStart(10, "0") + " 00000 n \n";
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

module.exports = { tablePdf };
