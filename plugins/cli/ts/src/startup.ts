import { type BrowserSeen, browserSeen } from "./browser-process.ts";

export const STARTUP_GRACE = 15;
const UPTIME_RESOLUTION = 1;
const POLL_MS = 250;

export type StartupWatch = { seen: () => BrowserSeen; now: () => number; sleep: (ms: number) => Promise<void> };

export const SYSTEM_WATCH: StartupWatch = {
  seen: browserSeen,
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export function startupGrace(): number {
  const given = Number(process.env["ARDIA_TEST_STARTUP_GRACE_S"]);
  return process.env["ARDIA_TEST_STARTUP_GRACE_S"] !== undefined && Number.isFinite(given) && given >= 0 ? given : STARTUP_GRACE;
}

export function starting(seen: BrowserSeen, grace: number = startupGrace()): seen is { running: true; uptime: number } {
  return seen.running && seen.uptime !== null && seen.uptime < grace;
}

export async function whileStarting<T>(attempt: () => Promise<T>, missing: (error: unknown) => boolean, watch: StartupWatch = SYSTEM_WATCH): Promise<T> {
  let deadline: number | undefined;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (!missing(error)) throw error;
      if (deadline === undefined) {
        const grace = startupGrace();
        const seen = watch.seen();
        if (!starting(seen, grace)) throw error;
        deadline = watch.now() + (grace + UPTIME_RESOLUTION - seen.uptime) * 1000;
      }
      const left = deadline - watch.now();
      if (left <= 0) throw error;
      await watch.sleep(Math.min(POLL_MS, left));
    }
  }
}
