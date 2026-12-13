// Shared by the scanner and desktop, including older cached indexes.
export function templateKind(name: string): "template" | "default" | null {
  const parts = name.toLowerCase().split(".");
  if (parts.some(p => ["example", "sample", "template", "dist", "schema"].includes(p))) return "template";
  if (parts.some(p => p === "default" || p === "defaults")) return "default";
  return null;
}
export const isTemplate = (name: string) => templateKind(name) !== null;
