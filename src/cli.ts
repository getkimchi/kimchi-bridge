import { appendFileSync, existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  IdentityError,
  authenticate,
  baseUrl,
  credentialHash,
  fetchOrgEndpoint,
  kimchiReportingEnabled,
  kimchiSignIn,
  secureEndpoint,
  type SignIn,
} from "./kimchi.ts";
import {
  decodeOtlp,
  loadConfig,
  saveConfig,
  sessionStateDir,
  stateDir,
  verifySignIn,
  type Config,
} from "./settings.ts";
import {
  loginStatus,
  readLoginProgress,
  saveCredential,
  seedFromKimchi,
  signInFlow,
  storedSignIn,
  writeLoginProgress,
  type RegionId,
} from "./oauth.ts";
import { Recorder, type Native } from "./work/capture.ts";
import { workspaceActivityEnabled } from "./work/workspace.ts";
import { workspaceCommand } from "./work/workspace-command.ts";
import { claudeTraceEnv, codexTraceConfig } from "./work/commits.ts";
import { flush, flushOtlp } from "./work/delivery.ts";
import { Store } from "./work/ledger.ts";
import { encodeEvent, eventKind, parseJson, stringifyJson } from "./work/protocol.ts";
import { sync } from "./work/sync.ts";
import { cliEntry, installPrefix } from "./platform.ts";

declare const BUILD_VERSION: string | undefined;
const version = typeof BUILD_VERSION === "string" ? BUILD_VERSION : "dev";

async function input(limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const part = Buffer.from(chunk);
    length += part.length;
    if (length > limit) throw new Error("input exceeds size bound");
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}

export function csvText(value: string): string {
  return ["=", "+", "-", "@", "\t", "\r"].includes(value[0]) ? "'" + value : value;
}
function csvCell(value: string): string {
  const text = csvText(value);
  return ['"', ",", "\r", "\n"].some((char) => text.includes(char))
    ? `"${text.replaceAll('"', '""')}"`
    : text;
}

// The bearer the endpoint an admin saved gets without a sign-in: its proxy replaces it with the
// user's identity, as the gateway's local proxy replaces gateway.ts's PROXY_PLACEHOLDER.
const PROXY_PLACEHOLDER = "kimchi-gateway";

/**
 * The sign-in the plugins report with: the placeholder when the endpoint in use is the
 * organization's; else an explicit key, then this helper's own OAuth credential, then Kimchi's
 * saved sign-in (key or SSO), else the placeholder when the endpoint in use is the one an admin saved.
 */
function resolveSignIn(
  environmentKey: string | undefined,
  savedEndpoint?: string,
  orgEndpoint?: string,
): SignIn {
  // Security: the endpoint an organization admin set in Kimchi gets only the placeholder, never a
  // real Kimchi credential, so the setting cannot collect developers' tokens; the organization's
  // gateway adds the user's identity. Real credentials go only to Kimchi's API or to an endpoint
  // set on this machine (KIMCHI_REMOTE_ENDPOINT, or the one activate saved), which wins.
  if (orgEndpoint && !process.env.KIMCHI_REMOTE_ENDPOINT)
    return { apiUrl: orgEndpoint, token: PROXY_PLACEHOLDER };
  if (environmentKey) return kimchiSignIn(environmentKey);
  const stored = storedSignIn();
  if (stored) return stored;
  const k = kimchiSignIn(environmentKey);
  if (!k.token && k.apiUrl === savedEndpoint) k.token = PROXY_PLACEHOLDER;
  return k;
}

// A starting session reports to the account Kimchi's sign-in verifies as. A sign-in that cannot be
// read (Kimchi rewriting auth.json) keeps the verified account, and so does an unreachable API for
// an SSO token of that same organization, as after a token refresh. Otherwise the account is
// unknown, and the session stays on this machine. So does a session that starts while Kimchi's PR
// reporting is off.
async function sessionAccount(c: Config, environmentKey?: string): Promise<Config> {
  if (!kimchiReportingEnabled(c.organizationId)) return {};
  let k: SignIn;
  try {
    k = resolveSignIn(environmentKey, c.remoteEndpoint, c.orgEndpoint);
  } catch {
    return c;
  }
  if (!k.token) return {};
  try {
    return await verifySignIn(k, AbortSignal.timeout(1000));
  } catch (error) {
    const refreshed =
      !(error instanceof IdentityError) &&
      k.organizationId !== undefined &&
      k.organizationId.toLowerCase() === c.organizationId &&
      baseUrl(k.apiUrl) === c.apiUrl;
    return refreshed ? c : {};
  }
}

export async function run(
  args: string[],
  stdin = input,
  output: (text: string) => void = (text) => {
    process.stdout.write(text);
  },
): Promise<void> {
  const workspace = workspaceActivityEnabled();
  const environmentKey = workspace ? "" : process.env.KIMCHI_API_KEY;
  delete process.env.KIMCHI_API_KEY;
  // The endpoint an admin saved with activate stands in for KIMCHI_REMOTE_ENDPOINT; a set one wins.
  const environmentEndpoint = process.env.KIMCHI_REMOTE_ENDPOINT;
  let savedEndpoint: string | undefined, orgEndpoint: string | undefined;
  try {
    ({ remoteEndpoint: savedEndpoint, orgEndpoint } = loadConfig());
  } catch {
    // Unreadable settings fail the commands below that load them.
  }
  // The organization's endpoint stays out of the environment, where OAuth sign-in and the gateway
  // would send it real credentials: only resolveSignIn uses it, with the placeholder.
  if (!environmentEndpoint && savedEndpoint) process.env.KIMCHI_REMOTE_ENDPOINT = savedEndpoint;
  // Kimchi's runtime switch must not reach the git, gh and glab this starts.
  delete process.env.BUN_BE_BUN;
  const prefix = installPrefix();
  // Unreadable Kimchi settings mean no sign-in: local recording continues, uploads wait.
  const signIn = (): SignIn => {
    if (workspace) return { apiUrl: "" };
    try {
      return resolveSignIn(environmentKey, savedEndpoint, orgEndpoint);
    } catch {
      return { apiUrl: "" };
    }
  };
  if (!args.length)
    throw new Error(
      "usage: kimchi-bridge status | login | install claude|codex|omp|all | update [vX.Y.Z] | uninstall claude|codex|omp|all | enable | disable | flush | export jsonl|csv | gateway start|run|ensure|stop|status|enable|disable | version",
    );
  const command = args[0];
  // The workspace profile is capture-only. Legacy routing, sign-in and Git tracing
  // are intentionally inert, including calls from the installed hook manifests.
  if (workspace && ["gateway", "hint", "trace-env", "activate", "codex-trace"].includes(command))
    return;
  if (workspace && command === "login")
    throw new Error("workspace activity capture does not use Kimchi sign-in");
  if (command === "version") {
    output(version + "\n");
    return;
  }
  if (command === "hint") {
    // One line, and only when the plugin is not set up; silent otherwise. Kimchi's own sign-in sets it up too.
    const status = await loginStatus();
    if (status.state === "signed-out" && !signIn().token)
      output(
        "Kimchi is not signed in. Sign in with the /kimchi-login command (or run `kimchi-bridge login` in a terminal) to record work and route model requests through the Kimchi gateway.\n",
      );
    return;
  }
  if (command === "login") {
    const { parseArgs } = await import("node:util");
    if (args[1] === "status") {
      output(JSON.stringify(await loginStatus()) + "\n");
      return;
    }
    const { values } = parseArgs({
      args: args.slice(1),
      allowPositionals: false,
      options: {
        "from-kimchi": { type: "boolean" },
        "no-browser": { type: "boolean" },
        "reporting-only": { type: "boolean" },
        detached: { type: "boolean" },
        foreground: { type: "boolean" },
        region: { type: "string" },
        org: { type: "string" },
      },
    });
    if (values.detached && values.foreground)
      throw new Error("choose --detached or --foreground, not both");
    if (values.region && values.region !== "us" && values.region !== "eu")
      throw new Error("choose region us or eu");
    // One sign-in serves both surfaces: when a usable Kimchi sign-in already
    // exists (env key, global config key, or Kimchi's saved login) and the
    // bridge has no OAuth credential of its own, "login" has nothing to sign
    // in for — bind the existing sign-in and turn the gateway on, no browser.
    // A stored bridge credential keeps the browser flow (account switching).
    if (!values["from-kimchi"] && !storedSignIn()) {
      const existing = resolveSignIn(environmentKey, savedEndpoint, orgEndpoint);
      if (existing.token) {
        writeLoginProgress({ phase: "starting", startedAt: Date.now() });
        try {
          // SSO sign-ins adopt the refresh-bearing credential into the shared
          // store (proxy mode); key sign-ins stay direct with the embedded key.
          if (existing.organizationId) {
            const seeded = seedFromKimchi();
            if (seeded) saveCredential(seeded);
          }
          const bound = await verifySignIn(storedSignIn() ?? existing);
          writeLoginProgress({ phase: "done", startedAt: Date.now(), finishedAt: Date.now() });
          output(
            `Reporting configured with your Kimchi sign-in (organization ${bound.organizationId ?? ""}).` +
              "\n",
          );
          // Signing in does NOT route inference through the gateway by
          // default: Kimchi's sign-in is shared, and routing is opt-in via
          // `kimchi bridge setup` (or kimchi-bridge gateway enable).
          if (!values["reporting-only"]) {
            output(
              "Gateway not enabled: run `kimchi bridge setup` or `kimchi-bridge gateway enable` to route " +
                "Claude Code, Codex, and OMP through the Kimchi gateway.\n",
            );
          } else {
            output("Reporting only; inference settings are unchanged.\n");
          }
        } catch (error) {
          writeLoginProgress({
            phase: "error",
            startedAt: Date.now(),
            error: error instanceof Error ? error.message : "login failed",
            finishedAt: Date.now(),
          });
          throw error;
        }
        return;
      }
    }
    // The OAuth sign-in waits on a browser callback for up to five minutes;
    // shells driven by agents may not wait that long, so run detached there.
    const detached = values.detached || (!values.foreground && !process.stdout.isTTY);
    if (detached) {
      const launch = cliEntry();
      const child = Bun.spawn(
        [
          ...launch.argv,
          "login",
          "--foreground",
          ...args.slice(1).filter((arg) => arg !== "--detached"),
        ],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, env: launch.env },
      );
      child.unref();
      // Give the detached sign-in a moment to record its URL for the message.
      const deadline = Date.now() + 3000;
      let progress;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        progress = readLoginProgress();
        if (progress?.url) break;
      }
      output("CAST AI sign-in started in the background.\n");
      if (progress?.url) output(`If the browser does not open, visit: ${progress.url}\n`);
      output("Watch it finish with: kimchi-bridge login status\n");
      return;
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once("SIGTERM", cancel);
    process.once("SIGINT", cancel);
    try {
      writeLoginProgress({ phase: "starting", startedAt: Date.now() });
      const result = await signInFlow({
        fromKimchi: values["from-kimchi"],
        noBrowser: values["no-browser"],
        region: values.region as RegionId | undefined,
        org: values.org,
        signal: controller.signal,
        onMessage: (message) => output(message + "\n"),
        onStarted: (url) => writeLoginProgress({ phase: "waiting", startedAt: Date.now(), url }),
      });
      // Bind the verified account the way every sign-in does, then report it.
      const bound = await verifySignIn(storedSignIn() ?? { apiUrl: "", token: "" });
      output(
        `Reporting configured with your CAST AI sign-in for ${result.credential.orgName}` +
          ` (organization ${bound.organizationId ?? result.credential.orgId}).\n`,
      );
      writeLoginProgress({ phase: "done", startedAt: Date.now(), finishedAt: Date.now() });
      // A successful sign-in turns the gateway on in the matching mode; the
      // opt-out keeps the plugins reporting-only.
      if (!values["reporting-only"]) {
        try {
          const { enable } = await import("./gateway.ts");
          await enable(storedSignIn() ?? { apiUrl: "", token: "" }, (message) =>
            output(message + "\n"),
          );
        } catch (error) {
          output(
            `Gateway not enabled: ${error instanceof Error ? error.message : "unknown error"}\n`,
          );
        }
      } else {
        output("Reporting only; inference settings are unchanged.\n");
      }
    } catch (error) {
      writeLoginProgress({
        phase: "error",
        startedAt: Date.now(),
        error: error instanceof Error ? error.message : "login failed",
        finishedAt: Date.now(),
      });
      throw error;
    } finally {
      process.off("SIGTERM", cancel);
      process.off("SIGINT", cancel);
    }
    return;
  }
  if (command === "gateway") {
    const gateway = await import("./gateway.ts");
    const verb = args[1];
    const message = (text: string) => output(text + "\n");
    if (verb === "desktop-oauth") {
      if (args.length !== 2 || process.stdin.isTTY)
        throw new Error(
          "usage: supply a Claude setup-token on stdin to kimchi-bridge gateway desktop-oauth",
        );
      const { runDesktopOAuth } = await import("./desktop-oauth.ts");
      await runDesktopOAuth((await stdin(4096)).toString("utf8").trim(), message);
      return;
    }
    if (verb === "run") {
      await gateway.runDaemon();
      return;
    }
    if (verb === "start" || verb === "ensure") {
      // --quick is the hook path: spawn and return immediately.
      if (args.includes("--quick")) {
        gateway.ensureQuick();
        return;
      }
      const outcome = await gateway.ensure();
      if (outcome === "unauthenticated") throw new Error("run kimchi-bridge login first");
      output(outcome + "\n");
      return;
    }
    if (verb === "stop") {
      gateway.stop();
      output("Gateway proxy stopped.\n");
      return;
    }
    if (verb === "setup" || verb === "setup-claude-desktop" || verb === "enable") {
      const desktopOnly = verb === "setup-claude-desktop";
      if (verb === "enable" && args.length !== 2)
        throw new Error("usage: kimchi-bridge gateway enable");
      const { parseArgs } = await import("node:util");
      const { values } = parseArgs({
        args: args.slice(2),
        options: {
          mode: { type: "string" },
          provider: { type: "string" },
          reauthorize: { type: "boolean" },
        },
      });
      const { mode, provider, reauthorize } = values;
      if (mode !== undefined && mode !== "plan" && mode !== "usage-based")
        throw new Error("Choose --mode plan or --mode usage-based.");
      if (reauthorize && !desktopOnly)
        throw new Error("--reauthorize requires Desktop-only setup.");
      const onMac = process.platform === "darwin";
      if ((desktopOnly || mode === "plan") && !onMac)
        throw new Error("Claude Desktop and Claude plan setup require macOS.");
      const desktop = onMac ? await import("./desktop-oauth-setup.ts") : undefined;
      const acquire =
        desktop &&
        (() => {
          const claude = Bun.which("claude");
          if (!claude || !process.stdin.isTTY)
            throw new Error(
              "Open a terminal with Claude Code installed, then rerun Kimchi Bridge setup.",
            );
          return desktop.acquireDesktopToken(claude, message);
        });
      if (verb === "enable" && !gateway.loadGatewayState().claudeRouting) {
        await gateway.enable(
          signIn(),
          message,
          undefined,
          desktop &&
            acquire && {
              renew: false,
              store: desktop.desktopTokenStore,
              acquire,
            },
        );
        return;
      }
      if (verb === "enable") {
        await gateway.ensure();
        return;
      }
      const ask =
        process.stdin.isTTY && process.stdout.isTTY
          ? async (prompt: string) => {
              const { createInterface } = await import("node:readline/promises");
              const terminal = createInterface({ input: process.stdin, output: process.stdout });
              try {
                return (await terminal.question(prompt)).trim();
              } finally {
                terminal.close();
              }
            }
          : undefined;
      await gateway.setupSharedClaude(
        {
          desktopOnly,
          mode,
          provider,
          renew: reauthorize,
          acquire,
          chooseMode:
            onMac && ask
              ? async (current) => {
                  const choice = (
                    await ask(
                      current
                        ? "Claude Desktop currently uses a plan and Claude Code uses regular routing. Choose a shared mode [plan/usage-based]: "
                        : "Choose the shared Claude mode [plan/usage-based] (usage-based): ",
                    )
                  ).toLowerCase();
                  if (choice === "plan" || choice === "usage-based") return choice;
                  if (!choice && !current) return "usage-based";
                  throw new Error("Choose --mode plan or --mode usage-based.");
                }
              : undefined,
          chooseProvider:
            ask &&
            (async (providers, selectedMode) => {
              message(
                `Choose the Anthropic provider for Claude ${selectedMode === "plan" ? "plan" : "API-key"} requests.`,
              );
              providers.forEach((name, index) => message(`  ${index + 1}. ${name}`));
              const choice = await ask("Provider number: ");
              return providers.find((_, index) => String(index + 1) === choice);
            }),
          verify:
            ask &&
            (async (selectedMode) =>
              ["y", "yes"].includes(
                (
                  await ask(
                    `Send one short Claude ${selectedMode === "plan" ? "plan" : "API-key"} request to verify inference? [y/N] `,
                  )
                ).toLowerCase(),
              )),
        },
        message,
      );
      return;
    }
    if (verb === "disable") {
      await gateway.disable(message);
      return;
    }
    if (verb === "status") {
      output(JSON.stringify(await gateway.status()) + "\n");
      return;
    }
    throw new Error(
      "usage: kimchi-bridge gateway start|run|ensure|stop|status|enable|disable|setup|setup-claude-desktop|desktop-oauth",
    );
  }
  if (command === "install") {
    if (!["claude", "codex", "omp", "all", "both"].includes(args[1] ?? ""))
      throw new Error("choose claude, codex, omp or all");
    // Extract this build's package and let its own install.sh register the plugins.
    const { installPackage } = await import("./install.ts");
    await installPackage(args[1], prefix);
    return;
  }
  if (command === "update") {
    // A standalone binary replaces itself with a checked release; Kimchi's bundle updates with Kimchi.
    const { compiledBinary } = await import("./install.ts");
    const { update } = await import("./update.ts");
    await update({
      prefix,
      current: version,
      binary: compiledBinary(),
      requested: args[1],
      output,
    });
    return;
  }
  if (command === "uninstall") {
    if (!["claude", "codex", "omp", "all", "both"].includes(args[1]))
      throw new Error("choose claude, codex, omp or all");
    const proc = Bun.spawn(["bash", join(prefix, "install.sh"), ...args], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await proc.exited) !== 0) throw new Error("installer command failed");
    return;
  }
  if (command === "configure") {
    saveConfig({ ...loadConfig(), ...decodeOtlp(await stdin(32 << 10)) });
    output("OTLP export configured.\n");
    return;
  }
  let c = loadConfig();
  // Codex has no per-session environment: its agent commits are traced through its user config.
  const codexTrace = (enable: boolean) => {
    try {
      if (!codexTraceConfig(enable))
        output(
          "Codex already sets shell_environment_policy.set: its agent commits are not traced.\n",
        );
    } catch {
      output("Codex config unreadable: its agent commits are not traced.\n");
    }
  };
  if (command === "activate") {
    // Saved for sessions that start without KIMCHI_REMOTE_ENDPOINT; an update without it keeps it.
    if (environmentEndpoint) {
      secureEndpoint(environmentEndpoint);
      c.remoteEndpoint = savedEndpoint = environmentEndpoint;
    }
    saveConfig(c);
    if (existsSync(join(prefix, "installed", "codex"))) codexTrace(true);
    // Gateway routing moves from the old direct mode to the local proxy, which tags each request so it is priced
    // from its bill. A failure keeps the working direct connection.
    const gateway = await import("./gateway.ts");
    const routing = gateway.loadGatewayState();
    if (routing.enabled === true && routing.mode === "direct")
      await gateway
        .enable(signIn(), (text) => output(text + "\n"))
        .catch((error: unknown) =>
          output(`Gateway kept its direct connection: ${(error as Error).message}\n`),
        );
    gateway.repairService();
    try {
      gateway.ensureClaudeAutoMode();
    } catch {
      /* Claude Code's settings could not be read; the next activate retries. */
    }
    if (kimchiReportingEnabled(c.organizationId)) {
      // The organization's endpoint is read with Kimchi's sign-in, at Kimchi's API or this machine's
      // endpoint, never at the organization's own. A failure keeps the one saved.
      try {
        const k = resolveSignIn(environmentKey, savedEndpoint);
        if (!k.token) throw new Error("no Kimchi sign-in");
        // Saved as the reporting account only when sessions report with it too.
        const { organizationId } =
          credentialHash(k) === credentialHash(signIn())
            ? await verifySignIn(k)
            : await authenticate(k);
        orgEndpoint = await fetchOrgEndpoint(k, organizationId!);
        const latest = loadConfig();
        if (orgEndpoint) latest.orgEndpoint = orgEndpoint;
        else delete latest.orgEndpoint;
        saveConfig(latest);
      } catch {
        // Read again at the next activate.
      }
      // Verified with flush's 15-second limit, so the first session's one-second check finds it done.
      await verifySignIn(signIn()).catch(() => {});
    }
    return;
  }
  if (command === "codex-trace") {
    if (args[1] !== "on" && args[1] !== "off")
      throw new Error("usage: kimchi-bridge codex-trace on|off");
    codexTrace(args[1] === "on");
    return;
  }
  // The installer's omp registration: omp has no marketplace, so the extension payload is
  // copied into omp's own extensions directory, where omp discovers it.
  if (command === "omp-extension") {
    const { installOmpExtension, removeOmpExtension } = await import("./omp.ts");
    if (args[1] === "install" && args.length === 3) installOmpExtension(args[2]);
    else if (args[1] === "remove" && args.length === 2) removeOmpExtension();
    else throw new Error("usage: kimchi-bridge omp-extension install <source>|remove");
    return;
  }
  // Claude Code's SessionStart hook: trace the session's shell commands into its own directory.
  if (command === "trace-env") {
    const file = process.env.CLAUDE_ENV_FILE;
    if (c.disabled || !file || !isAbsolute(file)) return;
    try {
      const event = parseJson((await stdin(1 << 20)).toString("utf8")) as any;
      if (typeof event?.session_id === "string" && event.session_id)
        appendFileSync(file, claudeTraceEnv(event.session_id));
    } catch {
      // Fail open: without the trace, commits still match through native file revisions.
    }
    return;
  }
  if (command === "enable" || command === "disable") {
    c.disabled = command === "disable";
    saveConfig(c);
    output(`Capture ${command}d. Local records retained.\n`);
    return;
  }
  // worker is the command earlier releases ran for background sync.
  if (command === "sync" || command === "worker") {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once("SIGTERM", cancel);
    process.once("SIGINT", cancel);
    try {
      if (workspace) {
        await workspaceCommand(
          "sync",
          [],
          { readHookInput: () => stdin(4 << 20), output },
          controller.signal,
        );
      } else {
        // An expired OAuth bearer is refreshed before its sign-in is read.
        const { ensureFresh } = await import("./oauth.ts");
        await ensureFresh(controller.signal).catch(() => {});
        await sync(signIn(), controller.signal);
      }
    } finally {
      process.off("SIGTERM", cancel);
      process.off("SIGINT", cancel);
    }
    return;
  }
  if (command === "hook" && c.disabled) return;
  if (["hook", "flush", "status", "export"].includes(command) && workspace) {
    await workspaceCommand(command, args, {
      readHookInput: () => stdin(4 << 20),
      output,
    });
    return;
  }
  const k = command === "flush" || command === "status" ? signIn() : { apiUrl: "" };
  if (command === "flush") {
    if (!k.token) throw new Error("sign in to Kimchi to report; local records retained");
    if (!kimchiReportingEnabled(c.organizationId))
      throw new Error("Kimchi's PR reporting is off; local records retained");
    // Verify before opening the ledger, so records go only to the account this sign-in owns.
    c = await verifySignIn(k);
  }
  let s = new Store(stateDir(c));
  try {
    switch (command) {
      case "hook": {
        if (args.length !== 2 || !["claude-code", "codex"].includes(args[1]))
          throw new Error("missing hook source");
        let data: Buffer;
        try {
          data = await stdin(4 << 20);
        } catch {
          s.diagnostic("hook_input_too_large");
          return;
        }
        let native: Native;
        try {
          const parsed = parseJson(data.toString("utf8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
          // Claude Code's command hooks send the JSON a mod's classic.<event> hook receives.
          native = (
            args[1] === "codex"
              ? { event: parsed }
              : typeof parsed.hook_event_name === "string"
                ? { stage: `classic.${parsed.hook_event_name}`, event: parsed }
                : parsed
          ) as Native;
        } catch {
          s.diagnostic("hook_invalid_json");
          return;
        }
        const session = native.sessionId || native.event?.session_id;
        const stage = native.stage || native.event?.hook_event_name;
        const account =
          stage === "session.start" || stage === "SessionStart"
            ? await sessionAccount(c, environmentKey)
            : c;
        let dir: string;
        try {
          dir = sessionStateDir(account, args[1], typeof session === "string" ? session : "");
        } catch {
          s.diagnostic("session_account_binding_failed");
          return;
        }
        if (dir !== s.dir) {
          s.close();
          s = new Store(dir);
        }
        try {
          new Recorder(s, args[1], s.deviceId()).record(native);
        } catch {
          s.diagnostic("hook_capture_failed");
        }
        return;
      }
      case "status": {
        const { status: gatewayStatus } = await import("./gateway.ts");
        output(
          JSON.stringify({
            version,
            disabled: c.disabled ?? false,
            kimchiSignedIn: Boolean(k.token),
            kimchiReporting: kimchiReportingEnabled(c.organizationId),
            reportingVerified: Boolean(k.token) && c.credentialHash === credentialHash(k),
            signInSource:
              k.token === PROXY_PLACEHOLDER
                ? "placeholder"
                : environmentKey
                  ? "key"
                  : storedSignIn()
                    ? "oauth"
                    : k.token
                      ? "kimchi"
                      : "none",
            organizationId: c.organizationId ?? "",
            endpoint: k.apiUrl,
            endpointSource: environmentEndpoint
              ? "environment"
              : savedEndpoint
                ? "saved"
                : orgEndpoint
                  ? "org"
                  : "default",
            gateway: await gatewayStatus(),
            ledger: stateDir(c),
            accounting: s.status(),
          }) + "\n",
        );
        return;
      }
      case "recover":
      case "flush": {
        for (const source of ["claude-code", "codex"])
          new Recorder(s, source, s.deviceId()).recoverContext();
        if (command === "recover") return;
        while (await flush(s, c, k)) {
          /* durable queue advances only on receipts */
        }
        while (await flushOtlp(s, c)) {
          /* independent destination receipts */
        }
        output("All pending records acknowledged.\n");
        return;
      }
      case "export": {
        if (args.length !== 2 || !["jsonl", "csv"].includes(args[1]))
          throw new Error("export requires jsonl or csv");
        const events = s.events();
        if (args[1] === "jsonl") {
          for (const event of events) output(encodeEvent(event) + "\n");
          return;
        }
        output("event_id,kind,source,work_id,session_id,turn_id,observed_at,usage_json\n");
        for (const event of events)
          output(
            [
              event.id ?? "",
              eventKind(event),
              event.source,
              event.workId ?? "",
              event.sessionId ?? "",
              event.turnId ?? "",
              event.observeTime,
              event.usage ? stringifyJson(event.usage) : "",
            ]
              .map(csvCell)
              .join(",") + "\n",
          );
        return;
      }
      default:
        throw new Error(`unknown command ${JSON.stringify(command)}`);
    }
  } finally {
    s.close();
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  // Hooks and syncs fail silently: Codex shows their output in the session.
  const passive = ["hook", "sync", "worker"].includes(args[0]);
  void run(args).catch((error) => {
    if (!passive) {
      console.error(error instanceof Error ? error.message : "command failed");
      process.exitCode = 1;
    }
  });
}
