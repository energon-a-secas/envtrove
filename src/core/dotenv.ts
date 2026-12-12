// Minimal, dependency-free .env reader and writer. Handles `export`, comments, single and double
// quotes, escaped newlines and multi-line quoted values.

export function parseDotenv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const key = m[1];
    let rest = m[2];
    let value: string;
    if (rest.startsWith('"')) {
      let buf = rest.slice(1);
      while (!/(^|[^\\])(\\\\)*"/.test(buf) && i + 1 < lines.length) buf += "\n" + lines[++i];
      const end = findClosingQuote(buf);
      const ESC: Record<string, string> = { n: "\n", r: "\r", t: "\t" };
      value = buf.slice(0, end).replace(/\\([\s\S])/g, (_, ch: string) => ESC[ch] ?? ch);
    } else if (rest.startsWith("'") || rest.startsWith("`")) {
      // Like dotenv: a single or backtick quote may span lines (a PEM key, say), and its inner
      // lines are part of the value, never assignments, or a piece of the value would be indexed
      // as a name. It spans lines only when the first later line holding the quote closes there,
      // with nothing after it but spaces or a comment; otherwise (an apostrophe in a comment,
      // say) the quote is unclosed and the value is the rest of its own line.
      const q = rest[0];
      const end = rest.indexOf(q, 1);
      if (end !== -1) value = rest.slice(1, end);
      else {
        let j = i + 1;
        while (j < lines.length && !lines[j].includes(q)) j++;
        const close = j < lines.length ? lines[j].indexOf(q) : -1;
        if (close !== -1 && /^\s*(#.*)?$/.test(lines[j].slice(close + 1))) {
          value = [rest.slice(1), ...lines.slice(i + 1, j), lines[j].slice(0, close)].join("\n");
          i = j;
        } else value = rest.slice(1);
      }
    } else {
      value = rest.replace(/\s+#.*$/, "").trim();
    }
    out.set(key, value);
  }
  return out;
}

function findClosingQuote(buf: string): number {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === "\\") i++;
    else if (buf[i] === '"') return i;
  }
  return buf.length;
}

export function serializeDotenv(vars: Map<string, string>, header?: string): string {
  const lines: string[] = header ? header.split("\n").map((l) => `# ${l}`) : [];
  for (const [k, v] of [...vars].sort(([a], [b]) => a.localeCompare(b))) {
    const safe = /^[A-Za-z0-9_./:@+-]*$/.test(v);
    lines.push(safe ? `${k}=${v}` : `${k}="${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`);
  }
  return lines.join("\n") + "\n";
}
