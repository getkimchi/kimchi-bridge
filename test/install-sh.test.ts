import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

/**
 * install.sh is the one artifact every install path funnels through (kimchi's
 * `bridge setup`, the bridge CLI, and the bootstrap), and it runs under
 * `set -euo pipefail` — so a single unguarded failure or a bash-only misuse
 * exits with whatever the failing command happened to print, often nothing.
 * These tests keep its failure modes loud and its argument contract intact.
 *
 * install.sh resolves its package relative to its own path ($0), so each
 * sandbox stages a full package copy — VERSION, lib, bin, markets,
 * bootstrap.sh — exactly like the shipped release layout.
 */

const repoRoot = join(import.meta.dir, "..");
const installShSource = join(repoRoot, "install.sh");
// Every sandbox binary records its arguments, so tests can assert the installer drove the
// bridge with the omp extension commands.
const recordingStub = '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HOME/bridge-calls"\nexit 0\n';

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface Sandbox {
  root: string;
  prefix: string;
  binDir: string;
  /** Executable shims to place on PATH, keyed by command name. */
  shims: Record<string, string>;
  run: (clientArg: string, extraArg?: string, action?: string) => RunResult;
  runRaw: (...args: string[]) => RunResult;
  /** The arguments the sandbox kimchi-bridge binary was invoked with, in order. */
  calls: () => string[];
}

function makeSandbox(standalone = false): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "kimchi-bridge-install-"));
  const pkg = join(root, "pkg");
  mkdirSync(pkg, { recursive: true });
  copyFileSync(installShSource, join(pkg, "install.sh"));
  writeFileSync(join(pkg, "VERSION"), "v0.0.0\n");
  if (standalone) {
    // The standalone package carries a marker instead of the bundle.
    writeFileSync(join(pkg, "standalone"), "1\n");
  } else {
    mkdirSync(join(pkg, "lib"), { recursive: true });
    writeFileSync(join(pkg, "lib/kimchi-bridge.mjs"), "export {}\n");
  }
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "bin/kimchi-bridge"), recordingStub);
  chmodSync(join(pkg, "bin/kimchi-bridge"), 0o755);
  mkdirSync(join(pkg, "markets"), { recursive: true });
  writeFileSync(join(pkg, "markets/claude"), "kimchi-bridge-0-0-0\n");
  writeFileSync(join(pkg, "markets/codex"), "kimchi-bridge-0-0-0\n");
  writeFileSync(join(pkg, "markets/omp"), "kimchi-work-0-0-0\n");
  // The omp extension payload the bridge copies into omp's extensions directory.
  mkdirSync(join(pkg, "plugins/kimchi-work/omp"), { recursive: true });
  writeFileSync(
    join(pkg, "plugins/kimchi-work/omp/index.js"),
    "export default function hook() {}\n",
  );
  writeFileSync(join(pkg, "bootstrap.sh"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(pkg, "bootstrap.sh"), 0o755);

  mkdirSync(join(root, "prefix"), { recursive: true });
  mkdirSync(join(root, "bin-dir"), { recursive: true });
  if (standalone) {
    // The extractor places the binary the package activates through.
    mkdirSync(join(root, "prefix", "bin"), { recursive: true });
    writeFileSync(join(root, "prefix", "bin", "kimchi-bridge"), recordingStub);
    chmodSync(join(root, "prefix", "bin", "kimchi-bridge"), 0o755);
  }
  const pathDir = join(root, "fake-path");
  mkdirSync(pathDir, { recursive: true });

  return {
    root,
    prefix: join(root, "prefix"),
    binDir: join(root, "bin-dir"),
    shims: {},
    run(clientArg: string, extraArg?: string, action = "install"): RunResult {
      return this.runRaw(
        ...(extraArg === undefined ? [action, clientArg] : [action, clientArg, extraArg]),
      );
    },
    runRaw(...args: string[]): RunResult {
      for (const [name, body] of Object.entries(this.shims)) {
        const shim = join(pathDir, name);
        writeFileSync(shim, body);
        chmodSync(shim, 0o755);
      }
      const proc = Bun.spawnSync(["bash", join(pkg, "install.sh"), ...args], {
        cwd: repoRoot,
        env: {
          PATH: [pathDir, "/usr/bin", "/bin"].join(":"),
          HOME: root,
          KIMCHI_BRIDGE_PREFIX: join(root, "prefix"),
          KIMCHI_BRIDGE_BIN_DIR: join(root, "bin-dir"),
          // Standalone must never consult a Kimchi binary; harness uses the fake.
          ...(standalone ? {} : { KIMCHI_BIN: "/bin/echo" }),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        exitCode: proc.exitCode ?? -1,
        stdout: proc.stdout.toString(),
        stderr: proc.stderr.toString(),
      };
    },
    calls(): string[] {
      const file = join(root, "bridge-calls");
      return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
    },
  };
}

describe("install.sh", () => {
  let sandbox: Sandbox;

  beforeEach(() => {
    sandbox = makeSandbox();
  });

  afterEach(() => {
    rmSync(sandbox.root, { recursive: true, force: true });
  });

  it("installs the bridge executable for Desktop without invoking plugin clients or activation", () => {
    const result = sandbox.run("both", undefined, "install-code");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(readlinkSync(join(sandbox.binDir, "kimchi-bridge"))).toBe(
      join(sandbox.prefix, "releases", "v0.0.0", "bin", "kimchi-bridge"),
    );
    expect(existsSync(join(sandbox.prefix, "installed", "claude"))).toBe(false);
    expect(existsSync(join(sandbox.prefix, "installed", "codex"))).toBe(false);
    expect(existsSync(join(sandbox.prefix, "install.sh"))).toBe(true);
    expect(result.stdout).toBe("");
  });

  it("parses as bash", () => {
    const proc = Bun.spawnSync(["bash", "-n", installShSource]);
    expect(proc.exitCode).toBe(0);
    expect(proc.stderr.toString()).toBe("");
  });

  it("reports an unsupported client CLI instead of dying on a bash error", () => {
    // Regression: the preflight failure path used `local` at top level,
    // which under `set -e` killed the script with "local: can only be used
    // in a function" before the intended message printed.
    sandbox.shims.claude =
      '#!/bin/sh\necho \'unknown command "plugin" for "claude"\' >&2\nexit 1\n';
    // codex only needs to exist; the run fails during claude's preflight.
    sandbox.shims.codex = "#!/bin/sh\nexit 0\n";

    const result = sandbox.run("both");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("claude does not support native plugins");
    expect(result.stderr).toContain("preflight failed");
    expect(result.stderr).not.toContain("local:");
  });

  it("names the missing client when none is on PATH", () => {
    // The caller contract: one client argument (claude|codex|omp|all). With a
    // sanitized PATH no client exists, so the script must fail with the
    // actionable message — proving it parsed the arguments and reached the
    // client loop rather than tripping an earlier check.
    const result = sandbox.run("all");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Install claude, codex or omp first.");
  });

  it("keeps the version-override slot diagnostic when it is not a version", () => {
    // Guard the documented contract: a third argument is a version
    // override, so a stray client name there must produce the explicit
    // version-mismatch failure, not silent misbehavior. Both clients must
    // exist so the run reaches the version check.
    sandbox.shims.claude = "#!/bin/sh\nexit 0\n";
    sandbox.shims.codex = "#!/bin/sh\nexit 0\n";

    const result = sandbox.run("claude", "codex");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Requested version differs from this package.");
  });

  it("installs for omp alone when neither claude nor codex exists", () => {
    sandbox.shims.omp = "#!/bin/sh\nexit 0\n";

    const result = sandbox.run("all");

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("Skipping claude: not installed.");
    expect(result.stderr).toContain("Skipping codex: not installed.");
    expect(result.stdout).toContain("Installed all v0.0.0");
    expect(result.stdout).toContain("omp extension installed");
    expect(result.stdout).toContain("Start a new Claude Code, Codex, or OMP session");
    expect(readFileSync(join(sandbox.prefix, "installed/omp"), "utf8")).toBe("kimchi-work-0-0-0\n");
    expect(existsSync(join(sandbox.prefix, "installed/claude"))).toBe(false);
    expect(existsSync(join(sandbox.prefix, "installed/codex"))).toBe(false);
    expect(readFileSync(join(sandbox.prefix, "installed/code"), "utf8")).toBe("v0.0.0\n");
    expect(sandbox.calls().some((call) => call.startsWith("omp-extension install"))).toBe(true);
  });

  it("treats both as the alias of all, for every released kimchi that passes it", () => {
    sandbox.shims.omp = "#!/bin/sh\nexit 0\n";

    const result = sandbox.run("both");

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Installed both v0.0.0");
    expect(readFileSync(join(sandbox.prefix, "installed/omp"), "utf8")).toBe("kimchi-work-0-0-0\n");
  });

  it("the omp selector registers only omp", () => {
    sandbox.shims.omp = "#!/bin/sh\nexit 0\n";
    sandbox.shims.claude = "#!/bin/sh\nexit 0\n";

    const result = sandbox.run("omp");

    expect(result.exitCode).toBe(0);
    expect(existsSync(join(sandbox.prefix, "installed/omp"))).toBe(true);
    expect(existsSync(join(sandbox.prefix, "installed/claude"))).toBe(false);
    expect(existsSync(join(sandbox.prefix, "installed/codex"))).toBe(false);
  });

  it("reinstalls the omp extension when its wiring tag changes", () => {
    sandbox.shims.omp = "#!/bin/sh\nexit 0\n";
    sandbox.run("omp");
    expect(sandbox.run("omp").stdout).toContain("omp extension already installed");

    writeFileSync(join(sandbox.root, "pkg", "markets", "omp"), "kimchi-work-9-9-9\n");
    const result = sandbox.run("omp");

    expect(result.stdout).toContain("omp extension installed");
    expect(readFileSync(join(sandbox.prefix, "installed/omp"), "utf8")).toBe("kimchi-work-9-9-9\n");
    expect(sandbox.calls().filter((call) => call.startsWith("omp-extension install"))).toHaveLength(
      2,
    );
  });

  it("uninstalls the omp extension without omp on PATH", () => {
    sandbox.shims.omp = "#!/bin/sh\nexit 0\n";
    sandbox.run("omp");

    const result = sandbox.runRaw("uninstall", "omp");

    expect(result.exitCode).toBe(0);
    expect(sandbox.calls()).toContain("omp-extension remove");
    // With no client receipt left at all, the bridge disables itself.
    expect(sandbox.calls()).toContain("disable");
    expect(existsSync(join(sandbox.prefix, "installed/omp"))).toBe(false);
  });
});

describe("install.sh standalone", () => {
  let sandbox: Sandbox;

  beforeEach(() => {
    sandbox = makeSandbox(true);
  });

  afterEach(() => {
    rmSync(sandbox.root, { recursive: true, force: true });
  });

  it("installs and registers with no Kimchi runtime at all", () => {
    sandbox.shims.claude = "#!/bin/sh\nexit 0\n";
    sandbox.shims.codex = "#!/bin/sh\nexit 0\n";

    const result = sandbox.run("both");

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Installed both v0.0.0");
    expect(result.stdout).toContain("Sign in: kimchi-bridge login");
    expect(result.stdout).toContain("kimchi-bridge update");
    // The standalone branch links nothing on Kimchi's side.
    expect(existsSync(join(sandbox.prefix, "runtime"))).toBe(false);
    expect(existsSync(join(sandbox.prefix, "current.mjs"))).toBe(false);
    // But registers identically and keeps the bootstrap for uninstalls.
    expect(readFileSync(join(sandbox.prefix, "installed/claude"), "utf8")).toBe(
      "kimchi-bridge-0-0-0\n",
    );
    expect(readFileSync(join(sandbox.prefix, "installed/codex"), "utf8")).toBe(
      "kimchi-bridge-0-0-0\n",
    );
    expect(readFileSync(join(sandbox.prefix, "installed/code"), "utf8")).toBe("v0.0.0\n");
    expect(existsSync(join(sandbox.prefix, "install.sh"))).toBe(true);
    expect(existsSync(join(sandbox.prefix, "releases/v0.0.0/standalone"))).toBe(true);
    // The user's command points at the binary, never a stub without a runtime.
    expect(readlinkSync(join(sandbox.binDir, "kimchi-bridge"))).toBe(
      join(sandbox.prefix, "bin", "kimchi-bridge"),
    );
  });

  it("without the marker the harness package gate applies", () => {
    sandbox.shims.claude = "#!/bin/sh\nexit 0\n";
    sandbox.shims.codex = "#!/bin/sh\nexit 0\n";
    rmSync(join(sandbox.root, "pkg", "standalone"));
    const result = sandbox.run("both");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("run the Kimchi installer");
  });

  it("never disturbs the harness-owned user command", () => {
    sandbox.shims.claude = "#!/bin/sh\nexit 0\n";
    sandbox.shims.codex = "#!/bin/sh\nexit 0\n";
    const harnessStub = join(sandbox.prefix, "releases/v0.0.0-harness/bin/kimchi-bridge");
    mkdirSync(join(sandbox.prefix, "releases/v0.0.0-harness/bin"), { recursive: true });
    writeFileSync(harnessStub, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    symlinkSync(harnessStub, join(sandbox.binDir, "kimchi-bridge"));

    const result = sandbox.run("both");

    expect(result.exitCode).toBe(0);
    expect(readlinkSync(join(sandbox.binDir, "kimchi-bridge"))).toBe(harnessStub);
  });

  it("replaces the dangling command a removed Kimchi release left", () => {
    sandbox.shims.claude = "#!/bin/sh\nexit 0\n";
    sandbox.shims.codex = "#!/bin/sh\nexit 0\n";
    const gone = join(sandbox.prefix, "releases/v0.0.0-gone/bin/kimchi-bridge");
    symlinkSync(gone, join(sandbox.binDir, "kimchi-bridge"));

    const result = sandbox.run("both");

    expect(result.exitCode).toBe(0);
    expect(readlinkSync(join(sandbox.binDir, "kimchi-bridge"))).toBe(
      join(sandbox.prefix, "bin", "kimchi-bridge"),
    );
  });

  it("leaves the plugins to Kimchi while Kimchi is installed", () => {
    sandbox.shims.claude = "#!/bin/sh\necho claude-called >&2\nexit 1\n";
    sandbox.shims.codex = "#!/bin/sh\necho codex-called >&2\nexit 1\n";
    symlinkSync("/bin/echo", join(sandbox.prefix, "runtime"));

    const result = sandbox.run("both");

    expect(result.exitCode).toBe(0);
    // omp is not installed in this sandbox: it is skipped with a warning, and the
    // early Kimchi gate leaves nothing else behind.
    expect(result.stderr).toBe("Skipping omp: not installed.\n");
    expect(result.stdout).toContain("Kimchi is installed: it runs and updates the plugins.");
    expect(existsSync(join(sandbox.prefix, "installed/claude"))).toBe(false);
    expect(existsSync(join(sandbox.prefix, "installed/code"))).toBe(false);
    expect(existsSync(join(sandbox.prefix, "releases"))).toBe(false);
    expect(existsSync(join(sandbox.binDir, "kimchi-bridge"))).toBe(false);
    expect(existsSync(join(sandbox.prefix, "install.lock"))).toBe(false);
  });

  it("refuses an unmanaged command, as Kimchi's install does", () => {
    sandbox.shims.claude = "#!/bin/sh\nexit 0\n";
    sandbox.shims.codex = "#!/bin/sh\nexit 0\n";
    writeFileSync(join(sandbox.binDir, "kimchi-bridge"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const result = sandbox.run("both");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Refusing to replace an unmanaged kimchi-bridge binary.");
    expect(existsSync(join(sandbox.prefix, "installed/claude"))).toBe(false);
  });
});
