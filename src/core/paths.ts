import os from "node:os";
import path from "node:path";

/** Expands ~, %USERPROFILE% and $HOME, and normalises separators for this OS. */
export function expandPath(p: string): string {
  let out = p.trim();
  if (out === "~" || out.startsWith("~/") || out.startsWith("~\\")) out = path.join(os.homedir(), out.slice(1));
  out = out.replace(/%USERPROFILE%/gi, os.homedir()).replace(/^\$HOME(?=$|[\\/])/, os.homedir());
  return path.resolve(out);
}

export function configDir(): string {
  if (process.env.ENVTROVE_HOME) return path.join(process.env.ENVTROVE_HOME, "config");
  if (process.platform === "win32") return path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "envtrove");
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "envtrove");
}

export function cacheDir(): string {
  if (process.env.ENVTROVE_HOME) return path.join(process.env.ENVTROVE_HOME, "cache");
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "envtrove");
  return path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "envtrove");
}

/** True when `child` is `parent` or inside it, comparing case-insensitively on Windows and macOS. */
export function isInside(parent: string, child: string): boolean {
  const norm = (x: string) => (process.platform === "linux" ? path.resolve(x) : path.resolve(x).toLowerCase());
  const rel = path.relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
