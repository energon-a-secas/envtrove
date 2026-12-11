// Reads what a repo declares it needs. Varlock's .env.schema syntax (decorators in comments) is
// read, not reimplemented: @required, @optional, @sensitive, @public and the root defaults.
import { parseDotenv } from "../core/dotenv.js";

export interface Declared {
  name: string;
  required: boolean;
  sensitive: boolean;
  source: string;
}

type Flags = Record<string, string | true>;

function decorators(line: string): Flags {
  const out: Flags = {};
  for (const m of line.matchAll(/@([A-Za-z]+)(?:=("[^"]*"|'[^']*'|\S+))?/g)) out[m[1]] = m[2] === undefined ? true : m[2].replace(/^["']|["']$/g, "");
  return out;
}
const truthy = (x: string | true | undefined) => x === true || x === "true";

export function parseSchema(text: string, source = ".env.schema"): Declared[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  // Root decorators: the leading comment block, which Varlock ends at a `# ---` divider or the first blank line.
  const root: Flags = {};
  let i = 0;
  for (; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l.startsWith("#")) break;
    if (/^#\s*-{3,}/.test(l)) {
      i++;
      break;
    }
    Object.assign(root, decorators(l));
  }
  if (Object.keys(root).length === 0) i = 0; // no header block: every comment belongs to items
  const defaultRequired = root.defaultRequired ?? "infer";
  const defaultSensitive = truthy(root.defaultSensitive);
  const out: Declared[] = [];
  let pending: Flags = {};
  for (; i < lines.length; i++) {
    const l = lines[i].trim();
    if (l === "") {
      pending = {};
      continue;
    }
    if (l.startsWith("#")) {
      Object.assign(pending, decorators(l));
      continue;
    }
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(l);
    if (m) {
      const hasValue = m[2].replace(/\s+#.*$/, "").trim() !== "";
      let required: boolean;
      if (pending.required !== undefined) required = truthy(pending.required);
      else if (pending.optional !== undefined) required = !truthy(pending.optional);
      else if (defaultRequired === "infer") required = !hasValue;
      else required = truthy(defaultRequired);
      let sensitive = defaultSensitive;
      if (pending.sensitive !== undefined) sensitive = truthy(pending.sensitive);
      if (pending.public !== undefined) sensitive = !truthy(pending.public);
      out.push({ name: m[1], required, sensitive, source });
    }
    pending = {};
  }
  return out;
}

/** .env.example and friends: names only, every one treated as required. */
export function parseExample(text: string, source: string): Declared[] {
  return [...parseDotenv(text).keys()].map((name) => ({ name, required: true, sensitive: true, source }));
}
