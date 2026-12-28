import { Command } from "commander";
import { ApiError } from "./core/api.js";
import { err } from "./core/ui.js";
import { register as devices } from "./commands/devices.js";
import { register as secrets } from "./commands/secrets.js";
import { register as discover } from "./commands/discover.js";
import { register as guard } from "./commands/guard.js";
import { register as files } from "./commands/files.js";
import { register as sync } from "./commands/sync.js";
import { register as projects } from "./commands/projects.js";
import { register as ci } from "./commands/ci.js";

const program = new Command()
  .name("envtrove")
  .description("Zero-knowledge .env manager. Values are encrypted on your machines; the vault stores ciphertext only.")
  .version("0.2.0")
  .showHelpAfterError();

devices(program);
secrets(program);
discover(program);
guard(program);
files(program);
sync(program);
projects(program);
ci(program);

program.parseAsync(process.argv).catch((e: unknown) => {
  const msg = e instanceof ApiError ? `vault: ${e.message}` : e instanceof Error ? e.message : String(e);
  err(`envtrove: ${msg}`);
  process.exit(process.exitCode && process.exitCode !== 0 ? process.exitCode : 2);
});
