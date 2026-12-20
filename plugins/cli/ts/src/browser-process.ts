import { spawnSync } from "node:child_process";
import { readlinkSync } from "node:fs";
import { uid } from "./paths.ts";

export type BrowserSeen = { running: false } | { running: true; uptime: number | null };

export function elapsedSeconds(text: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/u.exec(text);
  if (match === null) return null;
  const [, days, hours, minutes, seconds] = match;
  return ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

function youngest(ages: readonly (number | null)[]): BrowserSeen {
  if (ages.length === 0) return { running: false };
  if (ages.some((age) => age === null)) return { running: true, uptime: null };
  return { running: true, uptime: Math.min(...(ages as number[])) };
}

export function browserProcesses(listing: string, platform: NodeJS.Platform, executable = (pid: string) => readlinkSync(`/proc/${pid}/exe`)): BrowserSeen {
  const ages: (number | null)[] = [];
  for (const line of listing.split(/\r?\n/u)) {
    if (platform === "win32") {
      const match = /^"Ardia\.exe","(\d+)",/iu.exec(line);
      if (match && Number(match[1]) !== process.pid) ages.push(null);
      continue;
    }
    const row = /^\s*(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/u.exec(line);
    if (!row?.[1] || Number(row[1]) === process.pid || row[2]?.startsWith("Z")) continue;
    const age = elapsedSeconds(row[3] ?? "");
    const command = row[4] ?? "";
    if (platform === "darwin" && /\.app\/Contents\/MacOS\/[Aa]rdia$/u.test(command)) ages.push(age);
    if (platform === "linux" && command === "chrome") {
      try {
        if (executable(row[1]).replace(/ \(deleted\)$/u, "").endsWith("/lib/ardia/chrome")) ages.push(age);
      } catch {}
    }
  }
  return youngest(ages);
}

export function browserProcess(listing: string, platform: NodeJS.Platform, executable?: (pid: string) => string): boolean {
  return browserProcesses(listing, platform, executable).running;
}

export function windowsAges(listing: string, self: number = process.pid): BrowserSeen {
  const ages: number[] = [];
  for (const line of listing.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line);
    if (match && Number(match[1]) !== self) ages.push(Number(match[2]));
  }
  return ages.length === 0 ? { running: true, uptime: null } : youngest(ages);
}

const WINDOWS_AGES = `Get-Process -Name Ardia -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $([long]((Get-Date) - $_.StartTime).TotalSeconds)" }`;

function windowsUptime(): BrowserSeen {
  const result = spawnSync("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_AGES], {
    encoding: "utf8",
    timeout: 3000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? windowsAges(result.stdout) : { running: true, uptime: null };
}

export function browserSeen(): BrowserSeen {
  try {
    const windows = process.platform === "win32";
    const command = windows ? "C:\\Windows\\System32\\tasklist.exe" : "/bin/ps";
    const args = windows ? ["/FI", "IMAGENAME eq Ardia.exe", "/FO", "CSV", "/NH"] : ["-U", String(uid()), "-o", "pid=,stat=,etime=,comm="];
    const result = spawnSync(command, args, { encoding: "utf8", timeout: 500, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    if (result.status !== 0) return { running: false };
    const seen = browserProcesses(result.stdout, process.platform);
    return windows && seen.running ? windowsUptime() : seen;
  } catch {
    return { running: false };
  }
}
