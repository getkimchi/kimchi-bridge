import { beforeEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CALL_VARIABLES } from "../src/work/commits.ts";
import { TRACE_VARIABLES } from "../src/work/git.ts";

// Tests must not depend on the developer's Git environment: trace variables the Kimchi harness or a
// shell may export would reach the bridge's own Git and the fixtures, and global or system Git
// configuration (such as an url.*.insteadOf rewrite) changes what a fixture's repository looks like.
for (const name of [...TRACE_VARIABLES, ...CALL_VARIABLES]) delete process.env[name];
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

const serviceTools = mkdtempSync(join(tmpdir(), "kimchi-bridge-test-services-"));
process.env.KIMCHI_TEST_SERVICE_TOOLS = serviceTools;
const fakeServiceTool = `#!/bin/sh
printf '%s %s\n' "\${0##*/}" "$*" >> "$KIMCHI_TEST_SERVICE_TOOLS/calls.log"
if [ "\${0##*/}" = launchctl ] && [ "$1" = print ]; then exit 1; fi
if [ "\${0##*/}" = systemctl ]; then
  for argument in "$@"; do
    if [ "$argument" = is-enabled ] || [ "$argument" = is-active ]; then exit 1; fi
  done
fi
exit 0
`;
for (const tool of ["launchctl", "systemctl"])
  writeFileSync(join(serviceTools, tool), fakeServiceTool, { mode: 0o755 });
process.env.PATH = [serviceTools, process.env.PATH].filter(Boolean).join(":");
process.on("exit", () => rmSync(serviceTools, { recursive: true, force: true }));

const bridgeHome = mkdtempSync(join(tmpdir(), "kimchi-bridge-test-state-"));
// Keep service markers and gateway state out of the developer's real state folder.
process.env.KIMCHI_BRIDGE_HOME = bridgeHome;
// Some test files clear the variable when they finish; put it back before every test.
beforeEach(() => {
  process.env.KIMCHI_BRIDGE_HOME ??= bridgeHome;
});
process.on("exit", () => rmSync(bridgeHome, { recursive: true, force: true }));

// Service installation is off by default in tests; removal still runs and reaches only the fakes.
process.env.KIMCHI_BRIDGE_SERVICE = "0";

// Bun.spawn and Bun.spawnSync without env still get the environment the runner started with, not
// this preloaded one; pass env: process.env. node:child_process sees these changes.
