import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/cli.ts";
import {
  installService,
  repairService,
  saveGatewayState,
  serviceDefinition,
  serviceEntry,
} from "../src/gateway.ts";
import { cliEntry } from "../src/platform.ts";

let root: string;
let home: string;
let state: string;
let prefix: string;
let savedEnv: Record<string, string | undefined>;
let savedArgv: string[];
let platform: PropertyDescriptor;
let execPath: PropertyDescriptor;
const environmentKeys = [
  "HOME",
  "PATH",
  "KIMCHI_BASE_URL",
  "KIMCHI_API_KEY",
  "KIMCHI_BRIDGE_CONFIG_HOME",
  "KIMCHI_BRIDGE_HOME",
  "KIMCHI_BRIDGE_PREFIX",
  "KIMCHI_BRIDGE_SERVICE",
  "KIMCHI_TEST_SERVICE_LOG",
  "KIMCHI_TEST_SPAWN_LOG",
  "KIMCHI_TEST_LAUNCHCTL_COUNTER",
  "KIMCHI_TEST_LAUNCHCTL_FAIL",
  "KIMCHI_TEST_LAUNCHCTL_FAIL_TIMES",
  "KIMCHI_TEST_LAUNCHCTL_LOADED",
  "KIMCHI_TEST_LAUNCHCTL_BOOTOUT_POLLS",
  "KIMCHI_TEST_LAUNCHCTL_BOOTOUT_COUNTER",
  "KIMCHI_TEST_LAUNCHCTL_KEEP_LOADED",
  "KIMCHI_TEST_DISABLE_ON_BOOTSTRAP",
  "KIMCHI_TEST_SYSTEMCTL_COUNTER",
  "KIMCHI_TEST_SYSTEMCTL_ENABLED",
  "KIMCHI_TEST_SYSTEMCTL_FAIL",
  "KIMCHI_TEST_SYSTEMCTL_FAIL_TIMES",
  "BUN_BE_BUN",
];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kimchi-bridge-service-"));
  home = join(root, "home");
  state = join(root, "state");
  prefix = join(root, "prefix");
  mkdirSync(home, { recursive: true });
  mkdirSync(prefix, { recursive: true });
  savedEnv = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.KIMCHI_BRIDGE_CONFIG_HOME = home;
  process.env.KIMCHI_BRIDGE_HOME = state;
  process.env.KIMCHI_BRIDGE_PREFIX = prefix;
  process.env.KIMCHI_TEST_SERVICE_LOG = join(root, "service-calls");
  process.env.KIMCHI_TEST_SPAWN_LOG = join(root, "spawned-command");
  process.env.KIMCHI_TEST_LAUNCHCTL_COUNTER = join(root, "launchctl-count");
  process.env.KIMCHI_TEST_LAUNCHCTL_LOADED = join(root, "launchd-loaded");
  process.env.KIMCHI_TEST_LAUNCHCTL_BOOTOUT_COUNTER = join(root, "bootout-count");
  process.env.KIMCHI_TEST_SYSTEMCTL_COUNTER = join(root, "systemctl-count");
  process.env.KIMCHI_TEST_SYSTEMCTL_ENABLED = join(root, "systemd-enabled");
  delete process.env.KIMCHI_TEST_LAUNCHCTL_FAIL;
  delete process.env.KIMCHI_TEST_LAUNCHCTL_FAIL_TIMES;
  delete process.env.KIMCHI_TEST_LAUNCHCTL_BOOTOUT_POLLS;
  delete process.env.KIMCHI_TEST_LAUNCHCTL_KEEP_LOADED;
  delete process.env.KIMCHI_TEST_DISABLE_ON_BOOTSTRAP;
  delete process.env.KIMCHI_TEST_SYSTEMCTL_FAIL;
  delete process.env.KIMCHI_TEST_SYSTEMCTL_FAIL_TIMES;
  delete process.env.KIMCHI_BRIDGE_SERVICE;
  delete process.env.KIMCHI_BASE_URL;
  delete process.env.KIMCHI_API_KEY;
  delete process.env.BUN_BE_BUN;

  const tools = join(root, "tools");
  mkdirSync(tools);
  process.env.PATH = [tools, process.env.PATH].filter(Boolean).join(":");
  const recorder = `#!/bin/sh
tool=\${0##*/}
printf '%s\n' "$tool $*" >> "$KIMCHI_TEST_SERVICE_LOG"
if [ "$tool" = launchctl ] && [ "$1" = "\${KIMCHI_TEST_LAUNCHCTL_FAIL:-}" ]; then
  count=0
  if [ -f "$KIMCHI_TEST_LAUNCHCTL_COUNTER" ]; then
    count=$(cat "$KIMCHI_TEST_LAUNCHCTL_COUNTER")
  fi
  count=$((count + 1))
  printf '%s\n' "$count" > "$KIMCHI_TEST_LAUNCHCTL_COUNTER"
  if [ "$count" -le "\${KIMCHI_TEST_LAUNCHCTL_FAIL_TIMES:-999}" ]; then
    exit 1
  fi
fi
if [ "$tool" = systemctl ] && [ "$2" = "\${KIMCHI_TEST_SYSTEMCTL_FAIL:-}" ]; then
  count=0
  if [ -f "$KIMCHI_TEST_SYSTEMCTL_COUNTER" ]; then
    count=$(cat "$KIMCHI_TEST_SYSTEMCTL_COUNTER")
  fi
  count=$((count + 1))
  printf '%s\n' "$count" > "$KIMCHI_TEST_SYSTEMCTL_COUNTER"
  if [ "$count" -le "\${KIMCHI_TEST_SYSTEMCTL_FAIL_TIMES:-999}" ]; then
    exit 1
  fi
fi
if [ "$tool" = systemctl ] && { [ "$2" = is-enabled ] || [ "$2" = is-active ]; }; then
  [ -f "$KIMCHI_TEST_SYSTEMCTL_ENABLED" ] || exit 1
fi
if [ "$tool" = launchctl ]; then
  case "$1" in
    print)
      [ -f "$KIMCHI_TEST_LAUNCHCTL_LOADED" ] || exit 1
      [ -z "\${KIMCHI_TEST_LAUNCHCTL_KEEP_LOADED:-}" ] || exit 0
      if [ -f "$KIMCHI_TEST_LAUNCHCTL_BOOTOUT_COUNTER" ]; then
        count=$(cat "$KIMCHI_TEST_LAUNCHCTL_BOOTOUT_COUNTER")
        count=$((count + 1))
        printf '%s\n' "$count" > "$KIMCHI_TEST_LAUNCHCTL_BOOTOUT_COUNTER"
        if [ "$count" -ge "\${KIMCHI_TEST_LAUNCHCTL_BOOTOUT_POLLS:-1}" ]; then
          rm -f "$KIMCHI_TEST_LAUNCHCTL_LOADED" "$KIMCHI_TEST_LAUNCHCTL_BOOTOUT_COUNTER"
          exit 1
        fi
      fi
      exit 0
      ;;
    bootout)
      [ -f "$KIMCHI_TEST_LAUNCHCTL_LOADED" ] || exit 1
      [ -z "\${KIMCHI_TEST_LAUNCHCTL_KEEP_LOADED:-}" ] || exit 0
      if [ -n "\${KIMCHI_TEST_LAUNCHCTL_BOOTOUT_POLLS:-}" ]; then
        printf '0\n' > "$KIMCHI_TEST_LAUNCHCTL_BOOTOUT_COUNTER"
      else
        rm -f "$KIMCHI_TEST_LAUNCHCTL_LOADED" "$KIMCHI_TEST_LAUNCHCTL_BOOTOUT_COUNTER"
      fi
      exit 0
      ;;
    bootstrap)
      [ ! -f "$KIMCHI_TEST_LAUNCHCTL_LOADED" ] || exit 1
      if [ -n "\${KIMCHI_TEST_DISABLE_ON_BOOTSTRAP:-}" ]; then
        printf '%s\n' '{"enabled":false,"mode":"proxy"}' > "$KIMCHI_BRIDGE_HOME/gateway.json"
      fi
      cp "$3" "$KIMCHI_TEST_LAUNCHCTL_LOADED"
      exit 0
      ;;
  esac
fi
exit 0
`;
  for (const tool of ["launchctl", "systemctl"]) {
    const path = join(tools, tool);
    writeFileSync(path, recorder, { mode: 0o755 });
    chmodSync(path, 0o755);
  }

  savedArgv = process.argv;
  platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  execPath = Object.getOwnPropertyDescriptor(process, "execPath")!;
  Object.defineProperty(process, "platform", { value: "darwin" });
  const entry = join(root, "entry.mjs");
  writeFileSync(entry, "export {};\n");
  process.argv = [process.execPath, entry];
});

afterEach(() => {
  process.argv = savedArgv;
  Object.defineProperty(process, "platform", platform);
  Object.defineProperty(process, "execPath", execPath);
  for (const key of environmentKeys) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function definition(platform: "darwin" | "linux" = "darwin", launch = serviceEntry()) {
  return serviceDefinition({
    platform,
    argv: [...launch.argv, "gateway", "run"],
    home,
    logPath: join(state, "gateway.log"),
  });
}

function markerPath(): string {
  return join(state, "gateway-service.reload-pending");
}

function xmlUnescape(value: string): string {
  return value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function programArguments(plist: string): string[] {
  const block = plist.split("<key>ProgramArguments</key>")[1]!.split("</array>")[0]!;
  return block
    .split("<string>")
    .slice(1)
    .map((part) => xmlUnescape(part.split("</string>")[0]!));
}

function serviceCalls(): string[] {
  const path = process.env.KIMCHI_TEST_SERVICE_LOG!;
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean);
}

function enableProxy(): void {
  saveGatewayState({ enabled: true, mode: "proxy" });
}

function writeStaleDefinition(): { path: string; content: string } {
  const current = definition();
  mkdirSync(dirname(current.path), { recursive: true });
  writeFileSync(current.path, "stale release command\n");
  return current;
}

test("the launchd command runs the stable bridge entry with its guarded runtime", () => {
  const runtime = join(prefix, "runtime");
  writeFileSync(
    runtime,
    `#!/bin/sh
printf '%s\n' "\${BUN_BE_BUN:-unset}" "\${KIMCHI_MEMORY:-unset}"
printf '<%s>\n' "$@"
`,
    { mode: 0o755 },
  );
  writeFileSync(join(prefix, "current.mjs"), "// stable release link\n");
  process.argv = [runtime, join(prefix, "releases", "v1.2.3", "kimchi-bridge.mjs")];
  const rendered = definition();

  const result = Bun.spawnSync(programArguments(rendered.content), {
    env: {},
    stdout: "pipe",
    stderr: "pipe",
  });

  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).toBe("");
  const lines = result.stdout.toString().trim().split("\n");
  expect(lines.slice(0, 2)).toEqual(["1", "off"]);
  expect(lines.slice(2).map((part) => part.slice(1, -1))).toEqual([
    "--no-env-file",
    "--config=/dev/null",
    join(prefix, "current.mjs"),
    "gateway",
    "run",
  ]);
});

test("the service descriptor uses stable links only for a release with both links", () => {
  const runtime = join(prefix, "runtime");
  const current = join(prefix, "current.mjs");
  writeFileSync(runtime, "runtime\n");
  writeFileSync(current, "export {};\n");
  process.argv = [runtime, join(prefix, "releases", "v1.2.3", "kimchi-bridge.mjs")];

  expect(serviceEntry()).toEqual(cliEntry({ entry: current, execPath: runtime }));

  rmSync(runtime);
  expect(serviceEntry()).toEqual(cliEntry());
  writeFileSync(runtime, "runtime\n");
  rmSync(current);
  expect(serviceEntry()).toEqual(cliEntry());
  process.argv = [runtime, join(root, "entry.mjs")];
  expect(serviceEntry()).toEqual(cliEntry());
});

test("the service descriptor uses stable links when the prefix is reached through a link", () => {
  const real = join(root, "real-prefix");
  const release = join(real, "releases", "v1.2.3", "lib", "kimchi-bridge.mjs");
  mkdirSync(dirname(release), { recursive: true });
  writeFileSync(release, "export {};\n");
  writeFileSync(join(real, "runtime"), "runtime\n");
  writeFileSync(join(real, "current.mjs"), "export {};\n");
  const linked = join(root, "linked-prefix");
  symlinkSync(real, linked);
  process.env.KIMCHI_BRIDGE_PREFIX = linked;
  // The runtime hands the script its resolved path, not the path through the link.
  process.argv = [join(linked, "runtime"), realpathSync(release)];

  expect(serviceEntry()).toEqual(
    cliEntry({ entry: join(linked, "current.mjs"), execPath: join(linked, "runtime") }),
  );
});

test("two releases render one definition and activation only checks the loaded service", async () => {
  const runtime = join(prefix, "runtime");
  writeFileSync(runtime, "runtime\n");
  writeFileSync(join(prefix, "current.mjs"), "export {};\n");
  process.argv = [runtime, join(prefix, "releases", "v1.2.3", "kimchi-bridge.mjs")];
  const first = definition();
  mkdirSync(dirname(first.path), { recursive: true });
  writeFileSync(first.path, first.content);
  writeFileSync(process.env.KIMCHI_TEST_LAUNCHCTL_LOADED!, first.content);

  process.argv = [runtime, join(prefix, "releases", "v1.2.4", "kimchi-bridge.mjs")];
  const second = definition();
  expect(second).toEqual(first);
  enableProxy();
  await run(
    ["activate"],
    async () => Buffer.alloc(0),
    () => {},
  );

  expect(serviceCalls()).toHaveLength(1);
  expect(serviceCalls()[0]).toContain("launchctl print gui/");
});

test("definition rendering escapes plist strings and quotes every systemd argument", () => {
  home = join(root, "home & <test>");
  const argv = ["/tmp/release & <one>", 'quote"', "slash\\", "100%", "$HOME", "line\n\ttab\rend"];
  const mac = serviceDefinition({
    platform: "darwin",
    argv,
    home,
    logPath: join(state, "gateway & log"),
  });
  expect(mac.content).toContain("<string>/tmp/release &amp; &lt;one&gt;</string>");
  expect(mac.content).toContain(
    `<key>WorkingDirectory</key><string>${root}/home &amp; &lt;test&gt;</string>`,
  );
  expect(mac.content).toContain(
    `<key>StandardOutPath</key><string>${state}/gateway &amp; log</string>`,
  );
  expect(mac.content).not.toContain("KIMCHI_BRIDGE_RUN_AS_SERVICE");

  const linux = serviceDefinition({ platform: "linux", argv, home, logPath: "unused" });
  expect(linux.content).toContain(
    'ExecStart="/tmp/release & <one>" "quote\\\"" "slash\\\\" "100%%" "$$HOME" "line\\n\\ttab\\rend"\n',
  );
  expect(linux.content.split("\n").filter((line) => line.startsWith("ExecStart="))).toHaveLength(1);
  expect(linux.content).toContain(
    'Restart=always\nRestartSec=10\nEnvironment="KIMCHI_BRIDGE_RUN_AS_SERVICE=1"\n',
  );
});

test("repair rewrites a stale launchd definition, reloads once, then only checks loaded", () => {
  enableProxy();
  const current = writeStaleDefinition();

  repairService();

  expect(readFileSync(current.path, "utf8")).toBe(current.content);
  expect(existsSync(markerPath())).toBe(false);
  expect(serviceCalls()).toHaveLength(3);
  expect(serviceCalls()[0]).toContain("launchctl bootout gui/");
  expect(serviceCalls()[0]).toContain("/dev.kimchi.bridge.gateway");
  expect(serviceCalls()[1]).toContain("launchctl print gui/");
  expect(serviceCalls()[2]).toContain("launchctl bootstrap gui/");
  expect(serviceCalls()[2]).toContain(current.path);

  repairService();
  expect(serviceCalls()).toHaveLength(4);
  expect(serviceCalls()[3]).toContain("launchctl print gui/");
});

test("repair removes a service disabled while its reload was in progress", () => {
  enableProxy();
  const current = writeStaleDefinition();
  process.env.KIMCHI_TEST_DISABLE_ON_BOOTSTRAP = "1";

  expect(() => repairService()).not.toThrow();

  expect(existsSync(current.path)).toBe(false);
  expect(existsSync(join(state, "gateway.log"))).toBe(false);
  const calls = serviceCalls();
  const load = calls.findIndex((call) => call.includes("launchctl bootstrap gui/"));
  expect(load).toBeGreaterThanOrEqual(0);
  expect(calls[load + 1]).toContain("launchctl bootout gui/");
  expect(calls[load + 1]).toContain("/dev.kimchi.bridge.gateway");
});

test("repair reloads an identical launchd definition when the job is not loaded", () => {
  enableProxy();
  const current = definition();
  mkdirSync(dirname(current.path), { recursive: true });
  writeFileSync(current.path, current.content);
  process.env.KIMCHI_TEST_LAUNCHCTL_FAIL = "print";
  process.env.KIMCHI_TEST_LAUNCHCTL_FAIL_TIMES = "1";

  repairService();

  expect(readFileSync(current.path, "utf8")).toBe(current.content);
  expect(serviceCalls()).toHaveLength(4);
  expect(serviceCalls()[0]).toContain("launchctl print gui/");
  expect(serviceCalls()[1]).toContain("launchctl bootout gui/");
  expect(serviceCalls()[2]).toContain("launchctl print gui/");
  expect(serviceCalls()[3]).toContain("launchctl bootstrap gui/");
});

test("repair retries one launchd bootstrap failure without logging", () => {
  enableProxy();
  process.env.KIMCHI_TEST_LAUNCHCTL_FAIL = "bootstrap";
  process.env.KIMCHI_TEST_LAUNCHCTL_FAIL_TIMES = "1";

  expect(() => repairService()).not.toThrow();

  expect(serviceCalls()).toHaveLength(4);
  expect(serviceCalls()[0]).toContain("launchctl bootout gui/");
  expect(serviceCalls()[1]).toContain("launchctl print gui/");
  expect(serviceCalls()[2]).toContain("launchctl bootstrap gui/");
  expect(serviceCalls()[3]).toContain("launchctl bootstrap gui/");
  expect(existsSync(join(state, "gateway.log"))).toBe(false);
});

test("repair logs persistent launchd bootstrap failures without throwing", () => {
  enableProxy();
  process.env.KIMCHI_TEST_LAUNCHCTL_FAIL = "bootstrap";

  expect(() => repairService()).not.toThrow();

  expect(serviceCalls()).toHaveLength(5);
  for (const call of serviceCalls().slice(2)) expect(call).toContain("launchctl bootstrap gui/");
  expect(existsSync(markerPath())).toBe(true);
  expect(readFileSync(join(state, "gateway.log"), "utf8")).toContain(
    "gateway service repair failed: the service definition could not be loaded",
  );
});

test("repair waits for a slow launchd bootout before bootstrapping", () => {
  enableProxy();
  const current = writeStaleDefinition();
  writeFileSync(process.env.KIMCHI_TEST_LAUNCHCTL_LOADED!, "old release command\n");
  process.env.KIMCHI_TEST_LAUNCHCTL_BOOTOUT_POLLS = "3";

  repairService();

  expect(readFileSync(current.path, "utf8")).toBe(current.content);
  expect(readFileSync(process.env.KIMCHI_TEST_LAUNCHCTL_LOADED!, "utf8")).toBe(current.content);
  expect(serviceCalls()).toHaveLength(5);
  expect(serviceCalls()[0]).toContain("launchctl bootout gui/");
  for (const call of serviceCalls().slice(1, 4)) expect(call).toContain("launchctl print gui/");
  expect(serviceCalls()[4]).toContain("launchctl bootstrap gui/");
});

test("a launchd label that stays loaded leaves the new file and marker for a retry", () => {
  enableProxy();
  const current = writeStaleDefinition();
  writeFileSync(process.env.KIMCHI_TEST_LAUNCHCTL_LOADED!, "old release command\n");
  process.env.KIMCHI_TEST_LAUNCHCTL_KEEP_LOADED = "1";

  expect(() => repairService()).not.toThrow();

  expect(readFileSync(current.path, "utf8")).toBe(current.content);
  expect(existsSync(markerPath())).toBe(true);
  expect(readFileSync(join(state, "gateway.log"), "utf8")).toContain(
    "gateway service repair failed: the service definition could not be loaded",
  );

  delete process.env.KIMCHI_TEST_LAUNCHCTL_KEEP_LOADED;
  writeFileSync(process.env.KIMCHI_TEST_SERVICE_LOG!, "");
  repairService();

  expect(readFileSync(current.path, "utf8")).toBe(current.content);
  expect(readFileSync(process.env.KIMCHI_TEST_LAUNCHCTL_LOADED!, "utf8")).toBe(current.content);
  expect(existsSync(markerPath())).toBe(false);
  expect(serviceCalls()[0]).toContain("launchctl print gui/");
  expect(serviceCalls()[1]).toContain("launchctl bootout gui/");
  expect(serviceCalls().at(-1)).toContain("launchctl bootstrap gui/");
}, 15_000);

test("repair retries an interrupted reload with an identical definition and loaded job", () => {
  enableProxy();
  const current = definition();
  mkdirSync(dirname(current.path), { recursive: true });
  writeFileSync(current.path, current.content);
  writeFileSync(process.env.KIMCHI_TEST_LAUNCHCTL_LOADED!, current.content);
  writeFileSync(markerPath(), "");

  repairService();

  expect(readFileSync(current.path, "utf8")).toBe(current.content);
  expect(existsSync(markerPath())).toBe(false);
  expect(serviceCalls()).toHaveLength(4);
  expect(serviceCalls()[0]).toContain("launchctl print gui/");
  expect(serviceCalls()[1]).toContain("launchctl bootout gui/");
  expect(serviceCalls()[2]).toContain("launchctl print gui/");
  expect(serviceCalls()[3]).toContain("launchctl bootstrap gui/");
});

test("repair reloads and restarts a stale systemd unit", () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  enableProxy();
  const current = serviceDefinition({
    platform: "linux",
    argv: [...serviceEntry().argv, "gateway", "run"],
    home,
    logPath: join(state, "gateway.log"),
  });
  mkdirSync(dirname(current.path), { recursive: true });
  writeFileSync(current.path, "stale release command\n");

  repairService();

  expect(readFileSync(current.path, "utf8")).toBe(current.content);
  expect(serviceCalls()).toEqual([
    "systemctl --user daemon-reload",
    "systemctl --user enable kimchi-bridge-gateway",
    "systemctl --user restart kimchi-bridge-gateway",
  ]);
});

test("a failed systemd reload leaves the new unit and marker, then runs all three steps", () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  enableProxy();
  const current = serviceDefinition({
    platform: "linux",
    argv: [...serviceEntry().argv, "gateway", "run"],
    home,
    logPath: join(state, "gateway.log"),
  });
  mkdirSync(dirname(current.path), { recursive: true });
  writeFileSync(current.path, "old release command\n");
  process.env.KIMCHI_TEST_SYSTEMCTL_FAIL = "daemon-reload";
  process.env.KIMCHI_TEST_SYSTEMCTL_FAIL_TIMES = "1";

  repairService();

  expect(readFileSync(current.path, "utf8")).toBe(current.content);
  expect(existsSync(markerPath())).toBe(true);
  expect(readFileSync(join(state, "gateway.log"), "utf8")).toContain(
    "gateway service repair failed: the service definition could not be loaded",
  );

  writeFileSync(process.env.KIMCHI_TEST_SYSTEMCTL_ENABLED!, "");
  repairService();

  expect(readFileSync(current.path, "utf8")).toBe(current.content);
  expect(existsSync(markerPath())).toBe(false);
  expect(serviceCalls()).toEqual([
    "systemctl --user daemon-reload",
    "systemctl --user is-enabled --quiet kimchi-bridge-gateway",
    "systemctl --user is-active --quiet kimchi-bridge-gateway",
    "systemctl --user daemon-reload",
    "systemctl --user enable kimchi-bridge-gateway",
    "systemctl --user restart kimchi-bridge-gateway",
  ]);
});

for (const verb of ["enable", "restart"] as const) {
  test(`a failed systemd ${verb} leaves the new unit and marker and returns null`, () => {
    const current = definition("linux");
    mkdirSync(dirname(current.path), { recursive: true });
    writeFileSync(current.path, "old release command\n");
    process.env.KIMCHI_TEST_SYSTEMCTL_FAIL = verb;

    expect(installService(serviceEntry(), { platform: "linux", sleep: () => {} })).toBeNull();

    expect(readFileSync(current.path, "utf8")).toBe(current.content);
    expect(existsSync(markerPath())).toBe(true);
  });
}

test("an enabled but inactive identical systemd unit is reloaded", () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  const current = definition("linux");
  mkdirSync(dirname(current.path), { recursive: true });
  writeFileSync(current.path, current.content);
  const calls: string[][] = [];

  expect(
    installService(serviceEntry(), {
      platform: "linux",
      run: (command, args) => {
        calls.push([command, ...args]);
        return { status: args.includes("is-active") ? 1 : 0 };
      },
      sleep: () => {},
    }),
  ).toBe("systemd");

  expect(calls).toEqual([
    ["systemctl", "--user", "is-enabled", "--quiet", "kimchi-bridge-gateway"],
    ["systemctl", "--user", "is-active", "--quiet", "kimchi-bridge-gateway"],
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "enable", "kimchi-bridge-gateway"],
    ["systemctl", "--user", "restart", "kimchi-bridge-gateway"],
  ]);
});

test("an identical failed reload leaves neither a marker nor a rewritten unit", () => {
  const current = definition("linux");
  mkdirSync(dirname(current.path), { recursive: true });
  writeFileSync(current.path, current.content);
  const timestamp = new Date("2000-01-01T00:00:00.000Z");
  utimesSync(current.path, timestamp, timestamp);
  const modified = statSync(current.path).mtimeMs;
  const calls: string[][] = [];

  expect(
    installService(serviceEntry(), {
      platform: "linux",
      run: (command, args) => {
        calls.push([command, ...args]);
        return { status: 1 };
      },
      sleep: () => {},
    }),
  ).toBeNull();

  expect(existsSync(markerPath())).toBe(false);
  expect(statSync(current.path).mtimeMs).toBe(modified);
  expect(calls).toEqual([
    ["systemctl", "--user", "is-enabled", "--quiet", "kimchi-bridge-gateway"],
    ["systemctl", "--user", "daemon-reload"],
  ]);
});

test("installService honors every service opt-out without calling a tool", () => {
  const calls: string[][] = [];
  const current = definition("linux");
  for (const value of ["0", "false", "no", "off"]) {
    process.env.KIMCHI_BRIDGE_SERVICE = value;
    expect(
      installService(serviceEntry(), {
        platform: "linux",
        run: (command, args) => {
          calls.push([command, ...args]);
          return { status: 0 };
        },
      }),
    ).toBeNull();
  }

  expect(calls).toEqual([]);
  expect(existsSync(current.path)).toBe(false);
  expect(existsSync(markerPath())).toBe(false);
});

test("repair leaves disabled, direct-mode, and opted-out gateways alone", () => {
  saveGatewayState({ enabled: false, mode: "proxy" });
  repairService();
  saveGatewayState({ enabled: true, mode: "direct" });
  repairService();
  saveGatewayState({ enabled: true, mode: "proxy" });
  process.env.KIMCHI_BRIDGE_SERVICE = "0";
  repairService();

  expect(serviceCalls()).toEqual([]);
  expect(existsSync(join(home, "Library", "LaunchAgents"))).toBe(false);
});

test("repair logs unreadable state instead of throwing", () => {
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "gateway.json"), "not json\n");

  expect(() => repairService()).not.toThrow();

  expect(readFileSync(join(state, "gateway.log"), "utf8")).toContain(
    "gateway service repair failed: gateway state is unreadable",
  );
  expect(serviceCalls()).toEqual([]);
});

test("activate repairs a stale enabled service through the CLI entry", async () => {
  enableProxy();
  const current = writeStaleDefinition();

  await run(
    ["activate"],
    async () => Buffer.alloc(0),
    () => {},
  );

  expect(readFileSync(current.path, "utf8")).toBe(current.content);
  expect(serviceCalls()).toHaveLength(3);
  expect(serviceCalls()[0]).toContain("launchctl bootout gui/");
  expect(serviceCalls()[1]).toContain("launchctl print gui/");
  expect(serviceCalls()[2]).toContain("launchctl bootstrap gui/");
});

test("detached sign-in starts the entry script with the runtime switch", async () => {
  const entry = join(root, "entry.mjs");
  const runtime = join(root, "fake-runtime");
  writeFileSync(
    runtime,
    `#!/bin/sh
: "\${KIMCHI_TEST_SPAWN_LOG:?missing spawn environment}"
{
  printf '%s\n' "\${BUN_BE_BUN:-unset}"
  printf '<%s>\n' "$@"
} > "$KIMCHI_TEST_SPAWN_LOG.tmp"
mv "$KIMCHI_TEST_SPAWN_LOG.tmp" "$KIMCHI_TEST_SPAWN_LOG"
mkdir -p "$KIMCHI_BRIDGE_HOME"
printf '%s\n' '{"phase":"waiting","startedAt":0,"url":"https://example.invalid/sign-in"}' > "$KIMCHI_BRIDGE_HOME/login-progress.json"
`,
    { mode: 0o755 },
  );
  Object.defineProperty(process, "execPath", { value: runtime });
  process.argv = [runtime, entry];

  await run(
    ["login", "--detached"],
    async () => Buffer.alloc(0),
    () => {},
  );

  for (let attempt = 0; attempt < 100 && !existsSync(process.env.KIMCHI_TEST_SPAWN_LOG!); attempt++)
    await Bun.sleep(10);
  const lines = readFileSync(process.env.KIMCHI_TEST_SPAWN_LOG!, "utf8").trim().split("\n");
  expect(lines).toEqual([
    "1",
    "<--no-env-file>",
    "<--config=/dev/null>",
    `<${entry}>`,
    "<login>",
    "<--foreground>",
  ]);
});
