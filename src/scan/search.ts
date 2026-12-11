// Same matching rules as `envtrove search`.
export function matcher(pattern: string): (name: string) => boolean {
  const m = /^\/(.+)\/([a-z]*)$/.exec(pattern);
  if (m) {
    try {
      const re = new RegExp(m[1], m[2].includes("i") ? m[2] : m[2] + "i");
      return (n) => re.test(n);
    } catch {
      return () => false;
    }
  }
  if (!/[*?]/.test(pattern)) return (n) => n.toLowerCase().includes(pattern.toLowerCase());
  const re = new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i");
  return (n) => re.test(n);
}

export function searchIndex(index: { path: string; names: string[] }[], pattern: string) {
  const hit = matcher(pattern);
  const rows: { name: string; file: string }[] = [];
  for (const f of index) for (const n of f.names) if (hit(n)) rows.push({ name: n, file: f.path });
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file));
}
