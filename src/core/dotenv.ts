// Minimal, dependency-free .env reader and writer. Handles `export`, comments, single and double
// quotes, escaped newlines and multi-line double-quoted values.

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
    } else if (rest.startsWith("'")) {
      const end = rest.indexOf("'", 1);
      value = end === -1 ? rest.slice(1) : rest.slice(1, end);
    } else if (rest.startsWith("`")) {
      const end = rest.indexOf("`", 1);
      value = end === -1 ? rest.slice(1) : rest.slice(1, end);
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
