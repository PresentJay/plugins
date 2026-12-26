import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_STDIN } from "../src/browse/read/args.ts";
import { AUTO_REGISTRY, AUTO_SESSION_CAP } from "../src/browse/session.ts";
import { PROGRAM, scratch } from "./m3/daemon-helpers.ts";
import { CHROME_ENV, launchChrome, stop } from "./m3/harness/infra.ts";

test("read refuses an oversized URL list without fetching its prefix", async () => {
  const t = scratch();
  const requests: string[] = [];
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname);
      return new Response("<title>Fixture</title><h1>Local fixture</h1>", { headers: { "content-type": "text/html" } });
    },
  });
  const first = `${site.url}first\n`;
  const full = first + "#" + "🦦".repeat(MAX_STDIN - first.length - 2) + "\n";
  const oversized = full + `${site.url}second\n`;
  const run = async (argv: string[], stdin: string) => {
    const child = Bun.spawn([PROGRAM, "browse", "read", "--json", ...argv], {
      cwd: t.root,
      env: { ARDIA_DATA_DIR: t.data, ARDIA_CLI_HOME: t.root, ARDIA_TELEMETRY: "off" },
      stdin: Buffer.from(stdin),
      stdout: "pipe",
      timeout: 10_000,
    });
    const [status, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return { status, answer: JSON.parse(stdout) };
  };
  try {
    const localForms = [["--http", "--raw", "--stdin"], ["--http", "--raw", "-"]];
    for (const argv of [...localForms, ["-"]]) {
      const result = await run(argv, oversized);
      expect(result.status).toBe(1);
      expect(result.answer).toMatchObject({
        success: false,
        code: "usage",
        error: "The URL list from stdin is over 1,048,576 characters; split it into smaller lists",
      });
      expect(requests).toEqual([]);
    }
    expect(existsSync(t.browse)).toBe(false);
    for (const argv of localForms) {
      const atLimit = await run(argv, full);
      expect(atLimit.status).toBe(0);
      expect(atLimit.answer.success).toBe(true);
    }
    expect(requests).toEqual(["/first", "/first"]);
  } finally {
    site.stop(true);
    t.done();
  }
}, 20_000);

test("an invalid idle timeout is reported without waiting for the URL list", async () => {
  const t = scratch();
  const child = Bun.spawn([PROGRAM, "browse", "read", "--json", "--idle-timeout=invalid", "-"], {
    cwd: t.root,
    env: { ARDIA_DATA_DIR: t.data, ARDIA_CLI_HOME: t.root, ARDIA_TELEMETRY: "off" },
    stdin: "pipe",
    stdout: "pipe",
    timeout: 3_000,
  });
  try {
    const [status, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(status).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      success: false,
      code: "usage_error",
      error: "--idle-timeout takes 10s, 3m, 1h or milliseconds",
    });
    expect(existsSync(t.browse)).toBe(false);
  } finally {
    child.stdin.end();
    t.done();
  }
});

test.skipIf(!process.env[CHROME_ENV])("a slow URL list keeps its existing automatic session when another agent needs a slot", async () => {
  const t = scratch();
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => new Response(`<title>Fixture</title><main>${new URL(request.url).pathname} retained its session.</main>`,
      { headers: { "content-type": "text/html" } }),
  });
  const profile = join(t.root, "profile");
  let chrome: Awaited<ReturnType<typeof launchChrome>> | null = null;
  const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = portProbe.port!;
  await portProbe.stop(true);
  const env = { PATH: process.env.PATH, HOME: t.root, ARDIA_DATA_DIR: t.data, ARDIA_CLI_HOME: t.root,
    ARDIA_TELEMETRY: "off", ARDIA_BROWSE_AUTO_SESSION: "1" };
  const args = (...command: string[]) => [PROGRAM, "browse", "--port", String(port), "--json", ...command];
  const run = async (agent: string, command: string[], stdin?: Buffer) => {
    const child = Bun.spawn(args(...command), {
      cwd: t.root, env: { ...env, ARDIA_AGENT_ID: agent }, stdin, stdout: "pipe", timeout: 10_000,
    });
    const [exit, output] = await Promise.all([child.exited, child.stdout.text()]);
    return { exit, output };
  };
  try {
    chrome = await launchChrome(port, profile, [800, 600]);
    const file = join(t.browse, AUTO_REGISTRY);
    const registry = () => JSON.parse(readFileSync(file, "utf8"));
    const keys = new Set<string>();
    for (let i = 0; i < AUTO_SESSION_CAP; i += 1) {
      const opened = await run(String(i), ["open", `${site.url}start-${i}`]);
      expect(opened.exit, opened.output).toBe(0);
      for (const key of Object.keys(registry().sessions)) keys.add(key);
    }
    expect(keys.size).toBe(AUTO_SESSION_CAP);
    const [reading, next] = [...keys] as [string, string, ...string[]];
    const ranked = registry();
    const now = Math.trunc(Date.now() / 1000);
    ranked.sessions = Object.fromEntries([...keys].map((key, i) => [key, now - 100 + i]));
    const original = JSON.stringify(ranked);
    writeFileSync(file, original);

    const metadata = join(t.browse, `${reading}.json`);
    chmodSync(metadata, 0o644);
    try {
      const oversized = await run("0", ["read", "-"], Buffer.from("#".repeat(MAX_STDIN + 1)));
      expect(oversized.exit).toBe(1);
      expect(JSON.parse(oversized.output).code).toBe("usage");
      expect(statSync(metadata).mode & 0o777).toBe(0o644);
      expect(readFileSync(file, "utf8")).toBe(original);
    } finally {
      chmodSync(metadata, 0o600);
    }

    const child = Bun.spawn(args("read", "-"), {
      cwd: t.root, env: { ...env, ARDIA_AGENT_ID: "0" }, stdin: "pipe", stdout: "pipe", timeout: 15_000,
    });
    try {
      // The prefix exceeds the pipe buffer, so flushing it waits for the child to start reading.
      child.stdin.write(`#${" ".repeat(256 * 1024)}\n`);
      await child.stdin.flush();
      expect(readFileSync(file, "utf8")).toBe(original);
      const competing = await run("new", ["session", "list"]);
      expect(competing.exit, competing.output).toBe(0);
      const during = registry();
      expect(Object.keys(during.evicted)).toEqual([next]);
      expect(during.sessions[reading]).toBe(ranked.sessions[reading]);

      child.stdin.write("/relative\n");
      await child.stdin.flush();
      child.stdin.end();
      const [exit, output] = await Promise.all([child.exited, child.stdout.text()]);
      expect(exit, output).toBe(0);
      expect(output).toContain("/relative retained its session.");
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  } finally {
    if (chrome !== null) await run("cleanup", ["--session", "cleanup", "close", "--all"]);
    await stop(chrome);
    site.stop(true);
    t.done();
  }
}, 45_000);
