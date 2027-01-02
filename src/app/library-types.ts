export interface Profile {
  category: string;
  env: string;
  project: string; // Empty means category defaults in this environment.
}
export interface LibraryView {
  revision: string;
  profiles: (Profile & { names: string[]; inherited: string[]; pending: boolean; destination?: { dir: string; file: string } })[];
  reused: string[][];
  conflicts: string[];
  preview?: { target: string; token: string; added: string[]; changed: string[]; removed: string[] };
}

// The engine and the desktop use the same identifiers for comparison links.
export const profileLabel = (p: Profile) => [p.category, p.env, p.project || "(defaults)"].join("/");
export const entryLabel = (p: Profile, name: string) => profileLabel(p) + " · " + name;
export const scopedLabel = (p: Profile, name: string) => p.category + "/" + p.env + " · " + name;
