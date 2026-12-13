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
