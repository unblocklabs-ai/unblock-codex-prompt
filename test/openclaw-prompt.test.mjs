import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import plugin from "../dist/index.js";
import { compilePrompt, fetchAndCompile } from "../dist/compiler.js";
import { readEnrollment, refreshSharedPrompt, restorePrompt, serializeEnrollment, sha256, syncPrompt } from "../dist/manager.js";
import { policyFetchers } from "../dist/remote.js";
import { refreshFailure } from "../dist/refresh-error.js";
import { readCodexBaseInstructions, readOpenClawManagedPolicy } from "../dist/runtime.js";
import { detectConfiguredRuntimes, isOpenClawEmbeddedTurn } from "../dist/runtimes.js";

const { Command } = createRequire(import.meta.resolve("openclaw/plugin-sdk/plugin-entry"))("commander");
const entryPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const URL_BASE = "https://fleet-prompt.example.test/prompt?channel=prod";

function worker({ legacy = false, confirmRuntime = true } = {}) {
  const served = {
    codex: "CODEX POLICY A",
    "codex-gpt-6.2": "CODEX GPT-6.2 POLICY A",
    "codex-gpt-6.3": "CODEX GPT-6.3 POLICY A",
    claude: "CLAUDE POLICY A",
    openclaw: "OPENCLAW POLICY A",
  };
  const calls = [];
  const request = async target => {
    const requested = new URL(String(target));
    calls.push(requested);
    const runtime = requested.searchParams.get("runtime");
    if (legacy && runtime) return new Response("unknown parameter", { status: 400, headers: { "content-type": "text/plain" } });
    const body = served[runtime ?? "codex"];
    return new Response(body, {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "x-prompt-revision": sha256(body),
        ...!legacy && (confirmRuntime || !runtime) ? { "x-prompt-runtime": runtime ?? "codex" } : {},
      },
    });
  };
  return { served, calls, request, fetchers: policyFetchers(URL_BASE, request) };
}

/** Exact 0.7.3 parseEnrollment check to verify live-upgrade & rollback compatibility. */
function parseEnrollment073(source) {
  const value = JSON.parse(source);
  if (!value || typeof value !== "object" || !("schema" in value) || (value.schema !== 1 && value.schema !== 2 && value.schema !== 3) ||
      !("active" in value) || typeof value.active !== "boolean" || !("previousPointer" in value) ||
      (value.previousPointer !== null && typeof value.previousPointer !== "string")) {
    throw new Error("Invalid prompt enrollment state");
  }
  if (value.schema === 1 && !("runtimes" in value) && !("codexHome" in value)) {
    return { active: value.active, previousPointer: value.previousPointer, runtimes: ["codex"] };
  }
  const runtimes = "runtimes" in value ? value.runtimes : undefined;
  if (!Array.isArray(runtimes) || !runtimes.length || new Set(runtimes).size !== runtimes.length ||
      runtimes.some(r => r !== "codex" && r !== "claude-cli")) {
    throw new Error("Invalid prompt enrollment state");
  }
  return { active: value.active, previousPointer: value.previousPointer, runtimes };
}

const tempDir = async name => mkdtemp(join(await realpath(tmpdir()), `${name}-`));
const policyObj = (text, runtime) => ({
  text,
  url: `${URL_BASE}&runtime=${runtime}`,
  revision: sha256(text),
  checkedAt: 100,
});

test("OpenClaw-only sync, refresh, status, hook, and restore work without Codex config", async t => {
  const w = worker();
  const root = await tempDir("openclaw-only");
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  // An unrelated/symlinked config.toml in codex-home must not block non-Codex sync.
  await mkdir(join(agentDir, "codex-home"), { recursive: true });
  await writeFile(join(root, "other.toml"), "# unrelated\n");
  await symlink(join(root, "other.toml"), join(agentDir, "codex-home", "config.toml"));

  const { compiled, openclawPolicy } = await fetchAndCompile({
    codex: false,
    claude: false,
    openclaw: true,
    promptUrl: URL_BASE,
    workspaceDir: workspace,
    request: w.request,
    now: 100,
  });
  assert.deepEqual(w.calls.map(c => c.search), ["?channel=prod&runtime=openclaw"]);
  assert.deepEqual(openclawPolicy, {
    url: `${URL_BASE}&runtime=openclaw`,
    revision: sha256("OPENCLAW POLICY A"),
    checkedAt: 100,
  });

  const synced = await syncPrompt({ agentDir, ...compiled }, { runtimes: ["openclaw"] });
  assert.deepEqual(synced.runtimes, ["openclaw"]);
  assert.equal(synced.configChanged, false);
  assert.match(synced.activation, /prepends the OpenClaw fleet prompt on every turn/);
  const home = join(agentDir, "codex-home");
  const activeStateRaw = await readFile(join(home, ".unblock-codex-prompt.json"), "utf8");
  assert.deepEqual(JSON.parse(activeStateRaw), {
    schema: 4,
    active: true,
    previousPointer: null,
    openclaw: true,
  });
  // Active OpenClaw-only is refused by 0.7.3 (schema 4) rather than mismanaged as Codex.
  assert.throws(() => parseEnrollment073(activeStateRaw), /Invalid prompt enrollment state/);
  assert.equal(readOpenClawManagedPolicy(agentDir), "OPENCLAW POLICY A");

  // Refresh updates only openclawPolicy in the bundle; prompt file keeps its bytes, inode and mtime.
  const promptPath = join(home, "unblock-codex-prompt.md");
  const beforePrompt = await readFile(promptPath, "utf8");
  const beforeStat = await stat(promptPath);
  w.calls.length = 0;
  w.served.openclaw = "OPENCLAW POLICY B";
  const refreshed = await refreshSharedPrompt(agentDir, w.fetchers, 200);
  assert.deepEqual(w.calls.map(c => c.search), ["?channel=prod&runtime=openclaw"]);
  assert.equal(refreshed.changed, true);
  assert.equal(refreshed.nextOpenClawTurn, true);
  assert.equal(refreshed.openclawRevision, sha256("OPENCLAW POLICY B"));
  assert.equal("nextCodexTurn" in refreshed, false);
  assert.equal("nextClaudeProcess" in refreshed, false);
  const afterStat = await stat(promptPath);
  assert.equal(await readFile(promptPath, "utf8"), beforePrompt);
  assert.deepEqual([afterStat.ino, afterStat.mtimeMs], [beforeStat.ino, beforeStat.mtimeMs]);
  assert.equal(readOpenClawManagedPolicy(agentDir), "OPENCLAW POLICY B");

  // Status reports openclaw + openclawPolicy revision and never leaks policy text.
  const output = [];
  t.mock.method(console, "log", value => output.push(value));
  const config = {
    agents: { list: [{ id: "main", agentDir, workspace }] },
    plugins: {
      entries: {
        "unblock-codex-prompt": {
          enabled: true,
          hooks: { allowConversationAccess: true },
          config: { frozenContext: true, promptUrl: URL_BASE },
        },
      },
    },
  };
  let registerCli;
  const handlers = {};
  plugin.register({
    config,
    registerService() {},
    registerCli: handler => { registerCli = handler; },
    on: (name, handler) => { handlers[name] = handler; },
    logger: { info() {}, warn() {}, error() {} },
    runtime: {
      modelConfig: {
        resolveModelRuntimePolicy: ({ provider }) => ({
          policy: { id: provider === "anthropic" ? "openclaw" : undefined },
        }),
      },
    },
  });
  const program = new Command();
  registerCli({ program, config });
  await program.parseAsync(["node", "fixture", "codex-prompt", "status"]);
  const statusJson = JSON.parse(output.at(-1));
  assert.equal(statusJson.ready, true);
  assert.deepEqual(statusJson.openclaw, { ready: true, promptHook: "granted" });
  assert.deepEqual(statusJson.openclawPolicy, {
    url: `${URL_BASE}&runtime=openclaw`,
    revision: sha256("OPENCLAW POLICY B"),
    checkedAt: 200,
  });
  assert.equal("claude" in statusJson, false);
  assert.equal("claudePolicy" in statusJson, false);
  assert.doesNotMatch(output.at(-1), /OPENCLAW POLICY B|## Memory reference/);

  // Hook returns prependSystemContext (never systemPrompt) for explicit OpenClaw turns.
  const hookResult = await handlers.before_prompt_build(
    { prompt: "USER TURN", messages: [] },
    { agentId: "main", sessionKey: "agent:main:main", workspaceDir: workspace, modelProviderId: "anthropic", modelId: "claude-opus-5-5" },
  );
  assert.deepEqual(hookResult, { prependSystemContext: "OPENCLAW POLICY B" });

  // Restore pauses enrollment (schema 1, readable by 0.7.3 on rollback) and stops injection.
  const restoreProg = new Command();
  registerCli({ program: restoreProg, config });
  await restoreProg.parseAsync(["node", "fixture", "codex-prompt", "restore"]);
  const restored = JSON.parse(output.at(-1));
  assert.equal(restored.activation, "The target agent's next OpenClaw turn uses OpenClaw's prompt without the fleet policy.");
  const restoredRaw = await readFile(join(home, ".unblock-codex-prompt.json"), "utf8");
  assert.deepEqual(JSON.parse(restoredRaw), { schema: 1, active: false, previousPointer: null, openclaw: true });
  assert.deepEqual(parseEnrollment073(restoredRaw), { active: false, previousPointer: null, runtimes: ["codex"] });
  assert.deepEqual(await readEnrollment(agentDir), { active: false, previousPointer: null, runtimes: ["openclaw"] });
  assert.equal(readOpenClawManagedPolicy(agentDir), null);
  assert.equal(
    await handlers.before_prompt_build(
      { prompt: "USER TURN", messages: [] },
      { agentId: "main", sessionKey: "agent:main:main", workspaceDir: workspace, modelProviderId: "anthropic", modelId: "claude-opus-5-5" },
    ),
    undefined,
  );
});

test("register() never touches api.runtime during cli-metadata discovery", () => {
  const config = {
    agents: { list: [{ id: "main", agentDir: "/tmp/a", workspace: "/tmp/w" }] },
    plugins: {
      entries: {
        "unblock-codex-prompt": {
          enabled: true,
          hooks: { allowConversationAccess: true },
          config: { frozenContext: true, promptUrl: URL_BASE },
        },
      },
    },
  };
  let cliRegistered = false;
  let hookRegistered = false;
  const api = {
    config,
    registerService() {},
    registerCli() { cliRegistered = true; },
    on(name) { if (name === "before_prompt_build") hookRegistered = true; },
    get runtime() {
      throw new Error('runtime is intentionally unavailable during "cli-metadata" registration');
    },
  };
  plugin.register(api);
  assert.equal(cliRegistered, true);
  assert.equal(hookRegistered, true);
});

test("mixed codex + openclaw enrollment is 0.7.3-compatible, fails closed on ambiguous/Codex/CLI turns, and refreshes independently", async () => {
  const w = worker();
  const root = await tempDir("mixed-codex-openclaw");
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  await mkdir(workspace);

  const { compiled } = await fetchAndCompile({
    codex: true,
    claude: false,
    openclaw: true,
    promptUrl: URL_BASE,
    workspaceDir: workspace,
    request: w.request,
    now: 100,
  });
  await syncPrompt({ agentDir, ...compiled }, { runtimes: ["codex", "openclaw"] });
  const home = join(agentDir, "codex-home");
  const rawState = await readFile(join(home, ".unblock-codex-prompt.json"), "utf8");
  assert.deepEqual(JSON.parse(rawState), {
    schema: 1,
    active: true,
    previousPointer: null,
    runtimes: ["codex"],
    openclaw: true,
  });
  // Live-upgrade & rollback safety: 0.7.3 parses Codex+OpenClaw cleanly as Codex!
  assert.deepEqual(parseEnrollment073(rawState), { active: true, previousPointer: null, runtimes: ["codex"] });
  assert.deepEqual(await readEnrollment(agentDir), { active: true, previousPointer: null, runtimes: ["codex", "openclaw"] });

  // Verify 0.7.3 compatibility for Claude+OpenClaw and user-scoped Codex+OpenClaw too.
  assert.deepEqual(
    parseEnrollment073(serializeEnrollment({ active: true, previousPointer: null, runtimes: ["claude-cli", "openclaw"] })),
    { active: true, previousPointer: null, runtimes: ["claude-cli"] },
  );
  assert.deepEqual(
    parseEnrollment073(serializeEnrollment({ active: false, previousPointer: null, runtimes: ["claude-cli", "openclaw"] })),
    { active: false, previousPointer: null, runtimes: ["claude-cli"] },
  );
  assert.deepEqual(
    parseEnrollment073(serializeEnrollment({ active: true, previousPointer: null, runtimes: ["codex", "openclaw"], codexHome: "/dedicated/codex" })),
    { active: true, previousPointer: null, runtimes: ["codex"] },
  );

  const config = {
    agents: {
      list: [{ id: "main", agentDir, workspace }, { id: "other", agentDir: join(root, "other"), workspace }],
    },
    plugins: {
      entries: {
        "unblock-codex-prompt": {
          enabled: true,
          hooks: { allowConversationAccess: true },
          config: { frozenContext: true, promptUrl: URL_BASE },
        },
      },
    },
  };
  const resolve = ({ provider }) => {
    if (provider === "anthropic") return { policy: { id: "openclaw" } };
    if (provider === "anthropic-pi") return { policy: { id: "pi" } };
    if (provider === "openai-explicit-codex") return { policy: { id: "codex" } };
    if (provider === "gemini-ext") return { policy: { id: "gemini-cli" } };
    // Empty policy `{}` models implicit Codex (`openai/gpt-6.2-astra`) and plugin CLI backends (`google-gemini-cli`).
    return {};
  };

  const handlers = {};
  plugin.register({
    config,
    registerService() {},
    registerCli() {},
    on: (name, handler) => { handlers[name] = handler; },
    logger: { info() {}, warn() {}, error() {} },
    runtime: { modelConfig: { resolveModelRuntimePolicy: resolve } },
  });

  const call = ctx => handlers.before_prompt_build(
    { prompt: "hi", messages: [] },
    { agentId: "main", sessionKey: "agent:main:main", workspaceDir: workspace, ...ctx },
  );

  // Explicit openclaw & "pi" alias -> prepends policy.
  assert.deepEqual(await call({ modelProviderId: "anthropic", modelId: "claude-opus-5-5" }), { prependSystemContext: "OPENCLAW POLICY A" });
  assert.deepEqual(await call({ modelProviderId: "anthropic-pi", modelId: "claude-opus-5-5" }), { prependSystemContext: "OPENCLAW POLICY A" });

  // Implicit Codex (empty policy `{}`), explicit Codex, plugin CLI backends, built-in Codex/CLI providers, missing provider, other agent -> ALL skipped (fail closed)!
  for (const ctx of [
    { modelProviderId: "openai", modelId: "gpt-6.2-astra" },
    { modelProviderId: "openai-explicit-codex", modelId: "gpt-6-astra" },
    { modelProviderId: "google-gemini-cli", modelId: "gemini-3" },
    { modelProviderId: "gemini-ext", modelId: "gemini-3" },
    { modelProviderId: "codex", modelId: "gpt-6" },
    { modelProviderId: "openai-codex", modelId: "gpt-6" },
    { modelProviderId: "codex-cli", modelId: "gpt-6" },
    { modelProviderId: "claude-cli", modelId: "claude-opus-5" },
    { modelProviderId: undefined, modelId: "claude-opus-5" },
    { agentId: "other", modelProviderId: "anthropic", modelId: "claude-opus-5-5" },
  ]) {
    assert.equal(await call(ctx), undefined, JSON.stringify(ctx));
  }
  // Missing resolver or throwing resolver fails closed.
  assert.equal(isOpenClawEmbeddedTurn(config, "main", "anthropic", "claude-opus-5-5", undefined), false);
  assert.equal(isOpenClawEmbeddedTurn(config, "main", "anthropic", "claude-opus-5-5", () => { throw new Error("boom"); }), false);

  // Updating only OpenClaw policy leaves Codex prompt file bytes/inode/mtime untouched.
  const promptPath = join(home, "unblock-codex-prompt.md");
  const beforeBytes = await readFile(promptPath, "utf8");
  const beforeStat = await stat(promptPath);
  const beforeCodex = readCodexBaseInstructions(agentDir);
  w.served.openclaw = "OPENCLAW POLICY B";
  const refreshed = await refreshSharedPrompt(agentDir, w.fetchers, 300);
  assert.deepEqual([refreshed.changed, refreshed.nextCodexTurn, refreshed.nextOpenClawTurn], [true, false, true]);
  const afterStat = await stat(promptPath);
  assert.equal(await readFile(promptPath, "utf8"), beforeBytes);
  assert.deepEqual([afterStat.ino, afterStat.mtimeMs], [beforeStat.ino, beforeStat.mtimeMs]);
  assert.equal(readCodexBaseInstructions(agentDir), beforeCodex);
  assert.equal(readOpenClawManagedPolicy(agentDir), "OPENCLAW POLICY B");
});

test("overlapping sync that compiled without an already-enrolled runtime is refused inside the lock", async () => {
  const w = worker();
  const root = await tempDir("overlap-sync");
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  await mkdir(workspace);

  // Simulate: OpenClaw-only compile finishes before a concurrent Codex sync lands.
  const openclawOnly = await fetchAndCompile({
    codex: false,
    claude: false,
    openclaw: true,
    promptUrl: URL_BASE,
    workspaceDir: workspace,
    request: w.request,
    now: 100,
  });
  const codexOnly = await fetchAndCompile({
    codex: true,
    claude: false,
    openclaw: false,
    promptUrl: URL_BASE,
    workspaceDir: workspace,
    request: w.request,
    now: 101,
  });
  await syncPrompt({ agentDir, ...codexOnly.compiled }, { runtimes: ["codex"] });
  const beforeCodex = readCodexBaseInstructions(agentDir);

  await assert.rejects(
    syncPrompt({ agentDir, ...openclawOnly.compiled }, { runtimes: ["openclaw"], expectedRuntimes: [] }),
    /Enrollment changed during sync/,
  );
  assert.equal(readCodexBaseInstructions(agentDir), beforeCodex);
  assert.deepEqual((await readEnrollment(agentDir)).runtimes, ["codex"]);
});

test("mixed claude-cli + openclaw enrollment routes systemPrompt vs prependSystemContext cleanly", async () => {
  const root = await tempDir("mixed-claude-openclaw");
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  await writeFile(join(workspace, "SOUL.md"), "SOUL TEXT");

  const compiled = await compilePrompt(null, workspace, policyObj("CLAUDE POLICY", "claude"), undefined, policyObj("OPENCLAW POLICY", "openclaw"));
  await syncPrompt({ agentDir, ...compiled }, { runtimes: ["claude-cli", "openclaw"] });

  const config = {
    agents: { list: [{ id: "main", agentDir, workspace }] },
    plugins: {
      entries: {
        "unblock-codex-prompt": {
          enabled: true,
          hooks: { allowConversationAccess: true },
          config: { frozenContext: true, promptUrl: URL_BASE },
        },
      },
    },
  };
  const handlers = {};
  plugin.register({
    config,
    registerService() {},
    registerCli() {},
    on: (name, handler) => { handlers[name] = handler; },
    logger: { info() {}, warn() {}, error() {} },
    runtime: {
      modelConfig: {
        resolveModelRuntimePolicy: ({ provider }) => ({ policy: { id: provider === "anthropic" ? "openclaw" : undefined } }),
      },
    },
  });

  const claudeResult = await handlers.before_prompt_build(
    { prompt: "hi", messages: [] },
    { agentId: "main", sessionKey: "agent:main:main", workspaceDir: workspace, modelProviderId: "claude-cli", modelId: "claude-opus-5-5" },
  );
  assert.ok(claudeResult.systemPrompt.startsWith("CLAUDE POLICY\n\n## Memory reference\n"));
  assert.equal("prependSystemContext" in claudeResult, false);

  const openclawResult = await handlers.before_prompt_build(
    { prompt: "hi", messages: [] },
    { agentId: "main", sessionKey: "agent:main:main", workspaceDir: workspace, modelProviderId: "anthropic", modelId: "claude-opus-5-5" },
  );
  assert.deepEqual(openclawResult, { prependSystemContext: "OPENCLAW POLICY" });
});

test("sync detects openclaw/pi policy, supports --openclaw flag, enforces resolver & hook grant, and logs startup/tamper/corrupt-bundle safely", async t => {
  const root = await tempDir("openclaw-cli");
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const w = worker();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = w.request;
  t.after(() => { globalThis.fetch = originalFetch; });
  const output = [];
  t.mock.method(console, "log", value => output.push(value));

  const makeConfig = (grant = false) => ({
    agents: {
      defaults: { model: { primary: "anthropic/claude-opus-5-5" } },
      list: [{ id: "main", agentDir, workspace }],
    },
    plugins: {
      entries: {
        "unblock-codex-prompt": {
          enabled: true,
          ...grant ? { hooks: { allowConversationAccess: true } } : {},
          config: { frozenContext: true, promptUrl: URL_BASE },
        },
      },
    },
  });

  const openclawResolver = { runtime: { modelConfig: { resolveModelRuntimePolicy: () => ({ policy: { id: "openclaw" } }) } } };
  const piResolver = { runtime: { modelConfig: { resolveModelRuntimePolicy: () => ({ policy: { id: "pi" } }) } } };
  const emptyResolver = { runtime: { modelConfig: { resolveModelRuntimePolicy: () => ({}) } } };
  assert.deepEqual([...detectConfiguredRuntimes(makeConfig(), "main", openclawResolver.runtime.modelConfig.resolveModelRuntimePolicy).runtimes], ["openclaw"]);
  assert.deepEqual([...detectConfiguredRuntimes(makeConfig(), "main", piResolver.runtime.modelConfig.resolveModelRuntimePolicy).runtimes], ["openclaw"]);

  const runCli = async (cfg, api, ...args) => {
    let registerCli;
    plugin.register({ source: entryPath, config: cfg, registerService() {}, on() {}, registerCli: h => { registerCli = h; }, ...api });
    const program = new Command();
    program.exitOverride();
    registerCli({ program, config: cfg });
    await program.parseAsync(["node", "fixture", "codex-prompt", ...args]);
  };

  // Without policy resolver, --openclaw refuses cleanly.
  await assert.rejects(runCli(makeConfig(true), {}, "sync", "--openclaw"), /requires OpenClaw >=2026\.10\.6 policy resolver/);
  // Without hook grant, sync refuses before fetching or writing.
  await assert.rejects(runCli(makeConfig(false), openclawResolver, "sync"), /OpenClaw harness management needs its prompt hook/);
  assert.equal(w.calls.length, 0);
  await assert.rejects(readdir(agentDir), /ENOENT/);

  // Explicit --openclaw flag works when resolver is present even if primary has no explicit policy yet.
  await runCli(makeConfig(true), emptyResolver, "sync", "--openclaw");
  assert.deepEqual((await readEnrollment(agentDir)).runtimes, ["openclaw"]);

  // Revoking grant after enrollment logs a clear startup error.
  let service;
  plugin.register({ config: makeConfig(false), registerService: s => { service = s; }, registerCli() {}, on() {} });
  const startErrors = [];
  await service.start({ config: makeConfig(false), logger: { info() {}, error: msg => startErrors.push(msg) } });
  await service.stop();
  assert.equal(startErrors.length, 1);
  assert.match(startErrors[0], /OpenClaw prompt hook is not registered/);

  // Failed Worker runtime=openclaw check produces safe diagnostic.
  const legacy = worker({ legacy: true });
  const diag = await refreshSharedPrompt(agentDir, policyFetchers(URL_BASE, legacy.request)).catch(e => refreshFailure("shared prompt", e).message);
  assert.equal(diag, "shared prompt: Prompt endpoint returned HTTP 400 for runtime=openclaw; deploy the fleet-prompt Worker with runtime support first");

  // Tampered prompt file fails closed in before_prompt_build without logging policy text.
  const hookLogs = [];
  const handlers = {};
  plugin.register({
    config: makeConfig(true),
    registerService() {},
    registerCli() {},
    on: (name, handler) => { handlers[name] = handler; },
    logger: { info() {}, warn() {}, error: msg => hookLogs.push(msg) },
    ...openclawResolver,
  });
  const home = join(agentDir, "codex-home");
  await writeFile(join(home, "unblock-codex-prompt.md"), "TAMPERED");
  const res = await handlers.before_prompt_build(
    { prompt: "hi", messages: [] },
    { agentId: "main", sessionKey: "agent:main:main", workspaceDir: workspace, modelProviderId: "anthropic", modelId: "claude-opus-5-5" },
  );
  assert.equal(res, undefined);
  assert.equal(hookLogs.length, 1);
  assert.match(hookLogs[0], /OpenClaw run for agent main uses OpenClaw's prompt without fleet policy: Frozen prompt changed outside sync/);
  assert.doesNotMatch(hookLogs[0], /OPENCLAW POLICY/);

  // Corrupt bundle JSON never throws raw file snippets out of status().
  await writeFile(join(home, ".unblock-codex-prompt-bundle.json"), "SECRET_FIXTURE_NOT_JSON");
  await runCli(makeConfig(true), openclawResolver, "status");
  const corruptStatus = JSON.parse(output.at(-1));
  assert.equal(corruptStatus.ready, false);
  assert.equal(corruptStatus.openclaw.ready, false);
  assert.doesNotMatch(output.at(-1), /SECRET_FIXTURE_NOT_JSON/);

  await rm(root, { recursive: true, force: true });
});
