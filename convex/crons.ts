import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval("sweep nonces and stale enrollments", { minutes: 15 }, internal.vault.sweep, {});
export default crons;
