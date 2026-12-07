// Imported first by worker.ts, so it runs before Baileys or anything it
// bundles is loaded: libsignal and parts of Baileys write session notices and
// decrypt errors through `console`. The worker's own errors go through
// process.stderr.write and are not affected.
const silent = (): void => {};
for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) console[method] = silent;
