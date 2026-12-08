import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installService, spawnDaemon } from "../src/gateway.ts";
import { cliEntry } from "../src/platform.ts";

const entry = "/opt/kimchi/kimchi-bridge.mjs";
const execPath = "/opt/kimchi/kimchi";

function descriptors(env: NodeJS.ProcessEnv = { SAFE: "kept" }) {
  return cliEntry({ entry, execPath, env, fileExists: () => true });
}

test("the generated invocation executes a guarded runtime, not an agent harness", () => {
  const root = mkdtempSync(join(tmpdir(), "kimchi-runtime-dispatch-"));
  const guardedEntry = join(root, "kimchi-bridge.mjs");
  writeFileSync(guardedEntry, "// executed only by the real Bun runtime\n");
  const guardedRuntime = join(root, "fake-kimchi");
  writeFileSync(
    guardedRuntime,
    '#!/bin/sh\n[ "$BUN_BE_BUN" = "1" ] || { echo "wrong: agent harness"; exit 97; }\n[ "$KIMCHI_MEMORY" = "off" ] || { echo "wrong: memory active"; exit 98; }\nprintf "%s\\n" "bridge-runtime" "$@"\n',
    { mode: 0o755 },
  );
  try {
    const launch = cliEntry({ entry: guardedEntry, execPath: guardedRuntime, env: {} });
    const result = Bun.spawnSync([...launch.argv, "gateway", "run"], {
      env: launch.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("bridge-runtime\n");
    expect(result.stdout.toString()).toBe(
      `bridge-runtime\n--no-env-file\n--config=/dev/null\n${guardedEntry}\ngateway\nrun\n`,
    );
    expect(result.stdout.toString()).not.toContain("wrong:");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the shared runtime re-invocation stays Bun, not an agent harness", () => {
  const launch = descriptors();
  expect(launch.argv).toEqual([
    "/usr/bin/env",
    "BUN_BE_BUN=1",
    "KIMCHI_MEMORY=off",
    execPath,
    "--no-env-file",
    "--config=/dev/null",
    entry,
  ]);
  expect(launch.env).toMatchObject({ BUN_BE_BUN: "1", KIMCHI_MEMORY: "off", SAFE: "kept" });
});

test("a standalone bridge binary does not receive the Bun runtime switch", () => {
  const launch = cliEntry({
    entry: "/usr/local/bin/kimchi-bridge",
    execPath: "/usr/local/bin/kimchi-bridge",
    env: { BUN_BE_BUN: "inherited" },
    fileExists: () => true,
    compiled: true,
  });
  expect(launch.argv).toEqual([
    "/usr/bin/env",
    "KIMCHI_MEMORY=off",
    "/usr/local/bin/kimchi-bridge",
  ]);
  expect(launch.env.BUN_BE_BUN).toBeUndefined();
  expect(launch.env.KIMCHI_MEMORY).toBe("off");
});

test("a missing entry file is still passed to the runtime as an absolute path", () => {
  const missing = "/opt/kimchi/missing.mjs";
  const launch = cliEntry({
    entry: missing,
    execPath,
    env: { BUN_BE_BUN: "inherited" },
    fileExists: () => false,
    compiled: false,
  });
  expect(launch.argv).toEqual([
    "/usr/bin/env",
    "BUN_BE_BUN=1",
    "KIMCHI_MEMORY=off",
    execPath,
    "--no-env-file",
    "--config=/dev/null",
    missing,
  ]);
  expect(launch.env).toMatchObject({ BUN_BE_BUN: "1", KIMCHI_MEMORY: "off" });
});

test("a non-compiled launch without any entry throws instead of resolving a script", () => {
  const savedArgv = process.argv;
  process.argv = [execPath];
  try {
    expect(() => cliEntry({ execPath, env: {}, compiled: false })).toThrow(
      "kimchi-bridge has no entry script to start itself",
    );
  } finally {
    process.argv = savedArgv;
  }
});

test("detached daemon launch keeps runtime and memory containment in env", () => {
  let received: { argv?: string[]; env?: NodeJS.ProcessEnv } = {};
  const spawn = ((argv: string[], options: { env?: NodeJS.ProcessEnv }) => {
    received = { argv, env: options.env };
    return { unref: () => {} };
  }) as unknown as typeof Bun.spawn;
  spawnDaemon(spawn);
  expect(received.argv?.slice(0, 2)).toEqual(["/usr/bin/env", "BUN_BE_BUN=1"]);
  expect(received.argv?.at(-2)).toBe("gateway");
  expect(received.argv?.at(-1)).toBe("run");
  expect(received.env).toMatchObject({ BUN_BE_BUN: "1", KIMCHI_MEMORY: "off" });
});

test("persisted launchd and systemd entries carry the same safe runtime prefix", () => {
  const tempHome = mkdtempSync(join(tmpdir(), "kimchi-bridge-service-test-"));
  const previousHome = process.env.HOME;
  const previousConfigHome = process.env.KIMCHI_BRIDGE_CONFIG_HOME;
  const previousRoot = process.env.KIMCHI_BRIDGE_HOME;
  const previousService = process.env.KIMCHI_BRIDGE_SERVICE;
  process.env.HOME = tempHome;
  process.env.KIMCHI_BRIDGE_CONFIG_HOME = tempHome;
  process.env.KIMCHI_BRIDGE_HOME = join(tempHome, "state");
  delete process.env.KIMCHI_BRIDGE_SERVICE;
  const launch = descriptors();
  try {
    expect(
      installService(launch, {
        platform: "darwin",
        run: (_command, args) => ({ status: args[0] === "print" ? 1 : 0 }),
        sleep: () => {},
      }),
    ).toBe("launchd");
    const plist = readFileSync(
      join(tempHome, "Library/LaunchAgents/dev.kimchi.bridge.gateway.plist"),
      "utf8",
    );
    expect(plist).toContain("<string>/usr/bin/env</string>");
    expect(plist).toContain("<string>BUN_BE_BUN=1</string>");
    expect(plist).toContain("<string>KIMCHI_MEMORY=off</string>");
    expect(plist).toContain("<string>gateway</string>");
    expect(plist).toContain("<string>run</string>");

    let commands: string[][] = [];
    expect(
      installService(launch, {
        platform: "linux",
        run: (command, args) => {
          commands.push([command, ...args]);
          return { status: args.includes("is-enabled") || args.includes("is-active") ? 1 : 0 };
        },
        sleep: () => {},
      }),
    ).toBe("systemd");
    const service = readFileSync(
      join(tempHome, ".config/systemd/user/kimchi-bridge-gateway.service"),
      "utf8",
    );
    expect(service).toContain(
      `ExecStart="/usr/bin/env" "BUN_BE_BUN=1" "KIMCHI_MEMORY=off" "${execPath}" "--no-env-file" "--config=/dev/null" "${entry}" "gateway" "run"\nRestart=always\nRestartSec=10\nEnvironment="KIMCHI_BRIDGE_RUN_AS_SERVICE=1"`,
    );
    expect(service).toContain("KIMCHI_MEMORY=off");
    expect(commands).toEqual([
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "kimchi-bridge-gateway"],
      ["systemctl", "--user", "restart", "kimchi-bridge-gateway"],
    ]);
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousConfigHome === undefined) delete process.env.KIMCHI_BRIDGE_CONFIG_HOME;
    else process.env.KIMCHI_BRIDGE_CONFIG_HOME = previousConfigHome;
    if (previousRoot === undefined) delete process.env.KIMCHI_BRIDGE_HOME;
    else process.env.KIMCHI_BRIDGE_HOME = previousRoot;
    if (previousService === undefined) delete process.env.KIMCHI_BRIDGE_SERVICE;
    else process.env.KIMCHI_BRIDGE_SERVICE = previousService;
  }
});

test("a failed install writes its reload marker under KIMCHI_BRIDGE_HOME", () => {
  const tempHome = mkdtempSync(join(tmpdir(), "kimchi-bridge-marker-test-"));
  const previousConfigHome = process.env.KIMCHI_BRIDGE_CONFIG_HOME;
  const previousService = process.env.KIMCHI_BRIDGE_SERVICE;
  const suiteState = process.env.KIMCHI_BRIDGE_HOME;
  process.env.KIMCHI_BRIDGE_CONFIG_HOME = tempHome;
  delete process.env.KIMCHI_BRIDGE_SERVICE;
  try {
    expect(suiteState).toBeDefined();
    expect(
      installService(descriptors(), {
        platform: "darwin",
        run: (_command, args) => ({
          status: args[0] === "print" || args[0] === "bootstrap" ? 1 : 0,
        }),
        sleep: () => {},
      }),
    ).toBeNull();
    expect(existsSync(join(suiteState!, "gateway-service.reload-pending"))).toBe(true);
  } finally {
    if (suiteState) rmSync(join(suiteState, "gateway-service.reload-pending"), { force: true });
    rmSync(tempHome, { recursive: true, force: true });
    if (previousConfigHome === undefined) delete process.env.KIMCHI_BRIDGE_CONFIG_HOME;
    else process.env.KIMCHI_BRIDGE_CONFIG_HOME = previousConfigHome;
    if (previousService === undefined) delete process.env.KIMCHI_BRIDGE_SERVICE;
    else process.env.KIMCHI_BRIDGE_SERVICE = previousService;
  }
});
