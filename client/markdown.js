// Minimal, safe Markdown → HTML for model replies. All text is escaped; only whitelisted tags are emitted.
function mdEscape(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function mdInline(text) {
  const codes = [];
  let s = String(text).replace(/`([^`\n]+)`/g, (_, code) => "\u0000" + (codes.push(code) - 1) + "\u0000");
  s = mdEscape(s);
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]*|#[^\s)]*)\)/g, (_, label, href) => {
    const external = /^https?:/.test(href);
    return '<a href="' + href + '"' + (external ? ' target="_blank" rel="noopener noreferrer"' : "") + ">" + label + "</a>";
  });
  s = s.replace(/\*\*([^*\n]+?)\*\*|__([^_\n]+?)__/g, (_, a, b) => "<strong>" + (a ?? b) + "</strong>");
  s = s.replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\w)|(^|[^\w_])_([^_\n]+?)_(?!\w)/g, (_, p1, a, p2, b) => (p1 ?? p2) + "<em>" + (a ?? b) + "</em>");
  s = s.replace(/~~([^~\n]+?)~~/g, "<del>$1</del>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => "<code>" + mdEscape(codes[Number(i)]) + "</code>");
}
function mdTableRow(line) {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
}
function renderMarkdown(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;
  const isBlockStart = (line) => /^(#{1,6}\s|```|>\s?|\s*[-*+]\s|\s*\d+[.)]\s|(?:-{3,}|\*{3,}|_{3,})\s*$)/.test(line);
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = line.match(/^```\s*([\w+-]*)/))) {
      const body = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) body.push(lines[i++]);
      i++;
      out.push('<pre class="md-code"' + (m[1] ? ' data-lang="' + mdEscape(m[1]) + '"' : "") + "><code>" + mdEscape(body.join("\n")) + "</code></pre>");
      continue;
    }
    if ((m = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/))) {
      const level = Math.min(6, m[1].length + 2);
      out.push("<h" + level + ' class="md-h">' + mdInline(m[2]) + "</h" + level + ">");
      i++; continue;
    }
    if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push("<hr>"); i++; continue; }
    if (/^>\s?/.test(line)) {
      const body = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) body.push(lines[i++].replace(/^>\s?/, ""));
      out.push("<blockquote>" + renderMarkdown(body.join("\n")) + "</blockquote>");
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      const head = mdTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(mdTableRow(lines[i++]));
      out.push('<div class="md-table"><table><thead><tr>' + head.map((c) => "<th>" + mdInline(c) + "</th>").join("") + "</tr></thead><tbody>"
        + rows.map((r) => "<tr>" + head.map((_, k) => "<td>" + mdInline(r[k] ?? "") + "</td>").join("") + "</tr>").join("") + "</tbody></table></div>");
      continue;
    }
    if ((m = line.match(/^(\s*)([-*+]|\d+[.)])\s+/))) {
      const ordered = /\d/.test(m[2]);
      const baseIndent = m[1].length;
      const start = ordered ? parseInt(m[2], 10) : 1;
      const items = [];
      while (i < lines.length) {
        const cur = lines[i];
        const im = cur.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
        if (im && im[1].length <= baseIndent && /\d/.test(im[2]) === ordered) { items.push([im[3]]); i++; continue; }
        if (!cur.trim()) {
          const next = lines[i + 1] ?? "";
          const nm = next.match(/^(\s*)([-*+]|\d+[.)])\s+/);
          if (/^\s{2,}\S/.test(next) || (nm && /\d/.test(nm[2]) === ordered)) { items[items.length - 1].push(""); i++; continue; }
          break;
        }
        if (/^\s+\S/.test(cur) || (!isBlockStart(cur) && items.length)) { items[items.length - 1].push(cur.replace(new RegExp("^\\s{0," + (baseIndent + 4) + "}"), "")); i++; continue; }
        break;
      }
      const tag = ordered ? "ol" : "ul";
      out.push("<" + tag + (ordered && start !== 1 ? ' start="' + start + '"' : "") + ">" + items.map((parts) => {
        const [first, ...rest] = parts;
        const nested = rest.join("\n").trim();
        return "<li>" + mdInline(first) + (nested ? renderMarkdown(nested) : "") + "</li>";
      }).join("") + "</" + tag + ">");
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) para.push(lines[i++]);
    if (!para.length) para.push(lines[i++]);
    out.push("<p>" + para.map(mdInline).join("<br>") + "</p>");
  }
  return out.join("");
}
