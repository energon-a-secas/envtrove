// Stands in for the packages only desktop/ installs, so that test/screens.test.ts can run the app's screens.
export const invoke = (cmd: string, args: unknown) => (globalThis as any).invoke(cmd, args);
export const relaunch = async () => {};
export const createElement = () => document.createElement("svg");
