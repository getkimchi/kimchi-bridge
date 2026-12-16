import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  type DesktopGatewayAuth,
  type DesktopOAuthModel,
  DESKTOP_OAUTH_UPSTREAM,
  fetchDesktopOAuthModels,
  isSetupToken,
  setupTokens,
} from "./desktop-oauth.ts";

export interface DesktopSubscription {
  credentialId: string;
  localKey: string;
  models: DesktopOAuthModel[];
}

export interface DesktopTokenStore {
  get(id: string): Promise<string | undefined>;
  save(id: string, token: string): Promise<void>;
  remove(id: string): Promise<void>;
}

const KEYCHAIN_SERVICE = "dev.kimchi.bridge.claude-desktop-subscription";

async function security(args: string[], input?: string) {
  const child = Bun.spawn(["/usr/bin/security", ...args], {
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "ignore",
    signal: AbortSignal.timeout(10_000),
  });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (child.signalCode) throw new Error("macOS Keychain did not respond.");
  return { code, output: output.trim() };
}

export const desktopTokenStore: DesktopTokenStore = {
  async get(id) {
    const result = await security([
      "find-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      id,
      "-w",
    ]);
    if (result.code === 44) return undefined;
    if (result.code !== 0 || !isSetupToken(result.output))
      throw new Error("The Desktop subscription token could not be read from macOS Keychain.");
    return result.output;
  },
  async save(id, token) {
    // The security REPL accepts the password through a private pipe, keeping it off argv.
    const result = await security(
      ["-i"],
      `add-generic-password -s ${KEYCHAIN_SERVICE} -a ${id} -T /usr/bin/security -w ${token}\n`,
    );
    if (result.code !== 0 || (await this.get(id)) !== token)
      throw new Error("The Desktop subscription token could not be stored in macOS Keychain.");
  },
  async remove(id) {
    const result = await security(["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", id]);
    if (result.code !== 0 && result.code !== 44)
      throw new Error("The Desktop subscription token could not be removed from macOS Keychain.");
  },
};

function authorizationLink(output: string): string | undefined {
  for (const word of output.replaceAll("\r", " ").replaceAll("\n", " ").split(" ")) {
    if (!word.startsWith("https://")) continue;
    const url = URL.parse(word);
    if (
      url?.origin === "https://claude.ai" &&
      url.pathname.endsWith("/authorize") &&
      url.searchParams.has("code_challenge") &&
      url.searchParams.has("client_id") &&
      url.searchParams.has("state")
    )
      return url.href;
  }
}

/** Claude Code owns the browser flow. Its private PTY is never copied to the user's terminal. */
export async function acquireDesktopToken(
  claude: string,
  log: (message: string) => void,
  stdin = process.stdin,
): Promise<string> {
  const env = { ...process.env };
  for (const name of Object.keys(env))
    if (name.startsWith("ANTHROPIC_") || name.startsWith("CLAUDE_CODE_USE_")) delete env[name];
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CLAUDECODE;
  env.ANTHROPIC_BASE_URL = "https://api.anthropic.com";

  const cwd = mkdtempSync(join(tmpdir(), "kimchi-claude-authorization-"));
  const cancel = new AbortController();
  const timeout = setTimeout(() => cancel.abort(), 300_000);
  const { promise: drained, resolve: onDrain } = Promise.withResolvers<void>();
  const finish = () => cancel.abort();
  const wasRaw = stdin.isRaw;
  const wasFlowing = stdin.readableFlowing === true;
  const decoder = new TextDecoder();
  let transcript = "";
  let showedLink = false;
  try {
    log("Approve Claude Code in your browser and choose the workspace to use in Desktop.");
    log(
      "If Claude shows a one-time authorization code, paste it here and press Return. Input is hidden.",
    );
    const child = Bun.spawn([claude, "setup-token"], {
      cwd,
      env,
      signal: cancel.signal,
      terminal: {
        cols: 240,
        rows: 55,
        data(_terminal, bytes) {
          transcript += decoder.decode(bytes, { stream: true });
          if (transcript.length > 1 << 20) {
            cancel.abort();
            return;
          }
          if (showedLink) return;
          const link = authorizationLink(stripVTControlCharacters(transcript));
          if (link) {
            log(`If your browser did not open, visit ${link}`);
            showedLink = true;
          }
        },
        exit: () => onDrain(),
      },
    });
    const terminal = child.terminal;
    if (!terminal) {
      child.kill();
      throw new Error("Claude Code could not open a private terminal.");
    }
    const send = (bytes: Buffer) => {
      if (bytes.length === 1 && bytes[0] === 3) cancel.abort();
      else if (!terminal.closed) terminal.write(bytes);
    };
    try {
      stdin.setRawMode?.(true);
      stdin.on("data", send);
      process.once("SIGINT", finish);
      process.once("SIGTERM", finish);
      const code = await child.exited;
      // The final PTY read can arrive after the process exit notification.
      if (code === 0 && !cancel.signal.aborted) {
        await Promise.race([
          drained,
          new Promise<void>((resolve) =>
            cancel.signal.addEventListener("abort", () => resolve(), { once: true }),
          ),
        ]);
      }
      if (cancel.signal.aborted || code !== 0)
        throw new Error("Claude authorization did not complete.");
      const output = stripVTControlCharacters(transcript + decoder.decode());
      const tokens = setupTokens(output);
      if (tokens.size !== 1) throw new Error("Claude Code did not return one subscription token.");
      return [...tokens][0];
    } finally {
      terminal.close();
      stdin.off("data", send);
      if (!wasFlowing) stdin.pause();
      if (stdin.isTTY) stdin.setRawMode(Boolean(wasRaw));
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
    }
  } finally {
    clearTimeout(timeout);
    rmSync(cwd, { force: true, recursive: true });
  }
}

export async function prepareDesktopSubscription(options: {
  previous?: DesktopSubscription;
  kimchiAuth: DesktopGatewayAuth | undefined;
  renew: boolean;
  loadModels?: typeof fetchDesktopOAuthModels;
  route?: { upstream: string; provider: string; localKey: string };
  acquire: () => Promise<string>;
  store: DesktopTokenStore;
}): Promise<DesktopSubscription | undefined> {
  const { previous, kimchiAuth, renew, acquire, store } = options;
  if (!kimchiAuth) {
    if (previous || renew)
      throw new Error(
        "Claude Desktop subscription setup requires a saved Kimchi API key or Kimchi SSO sign-in.",
      );
    return;
  }
  const models = await (options.loadModels ?? fetchDesktopOAuthModels)(
    kimchiAuth,
    options.route?.upstream ?? DESKTOP_OAUTH_UPSTREAM,
    !options.route && !previous && !renew,
    options.route?.provider,
  );
  if (!models.length) return;
  if (previous && !renew) {
    const token = await store.get(previous.credentialId);
    if (token && isSetupToken(token)) return { ...previous, models };
  }

  const token = await acquire();
  if (!isSetupToken(token))
    throw new Error("Claude Code did not return a valid subscription token.");
  const credentialId = randomUUID();
  try {
    await store.save(credentialId, token);
  } catch (error) {
    await store.remove(credentialId).catch(() => {});
    throw error;
  }
  return {
    credentialId,
    localKey:
      options.route?.localKey ?? previous?.localKey ?? randomBytes(32).toString("base64url"),
    models,
  };
}
