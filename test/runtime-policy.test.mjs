import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../dist/index.js";
import { fetchAndCompile } from "../dist/compiler.js";
import { refreshSharedPrompt, restorePrompt, sha256, syncPrompt } from "../dist/manager.js";
import { policyFetchers } from "../dist/remote.js";
import { refreshFailure } from "../dist/refresh-error.js";
import { classifyCodexModel, configuredCodexModelFamily } from "../dist/model-family.js";
import { readClaudeManagedContext, readCodexBaseInstructions, readFrozenPolicy } from "../dist/runtime.js";

/** The managed part of the Claude prompt: policy, then the memory reference (workspace files follow in the hook). */
function readClaudeManagedPrompt(agentDir) {
  const managed = readClaudeManagedContext(agentDir);
  return managed && `${managed.policy}\n\n${managed.agentContext}`;
}

const { Command } = createRequire(import.meta.resolve("openclaw/plugin-sdk/plugin-entry"))("commander");
const url = "https://fleet-prompt.example.test/prompt?channel=prod";

/** A stand-in for the fleet-prompt Worker. `legacy` models a pre-runtime Worker: unknown parameters are HTTP 400. */
function worker({ legacy = false, confirmRuntime = true } = {}) {
  const served = { codex: "CODEX POLICY A", "codex-gpt-6.2": "CODEX GPT-6.2 POLICY A", "codex-gpt-6.3": "CODEX GPT-6.3 POLICY A", claude: "CLAUDE POLICY A" };
  const calls = [];
  const request = async target => {
    const requested = new URL(String(target));
    calls.push(requested);
    const runtime = requested.searchParams.get("runtime");
    if (legacy && runtime) return new Response("unknown parameter", { status: 400, headers: { "content-type": "text/plain" } });
    const body = served[runtime ?? "codex"];
    return new Response(body, { headers: { "content-type": "text/plain; charset=utf-8", "x-prompt-revision": sha256(body),
      ...!legacy && (confirmRuntime || !runtime) ? { "x-prompt-runtime": runtime ?? "codex" } : {} } });
  };
  return { served, calls, request, fetchers: policyFetchers(url, request) };
}

const dir = async name => mkdtemp(join(await realpath(tmpdir()), `${name}-`));
const files = agentDir => {
  const home = join(agentDir, "codex-home");
  return { home, prompt: join(home, "unblock-codex-prompt.md"), bundle: join(home, ".unblock-codex-prompt-bundle.json") };
};
const bundleOf = async agentDir => JSON.parse(await readFile(files(agentDir).bundle, "utf8"));

async function sync(agentDir, w, { codex, claude, adopt = false, primaryFamily }) {
  const { compiled } = await fetchAndCompile({ codex, claude, promptUrl: url, workspaceDir: agentDir, primaryFamily, request: w.request, now: 100 });
  return syncPrompt({ agentDir, ...compiled }, { runtimes: [...codex ? ["codex"] : [], ...claude ? ["claude-cli"] : []], adopt });
}

test("Codex-only sync and refresh fetch standard Codex, GPT-6.2, and GPT-6.3 and switch per session model", async () => {
  const w = worker();
  const agentDir = await dir("codex-policy");
  await sync(agentDir, w, { codex: true, claude: false });
  await refreshSharedPrompt(agentDir, w.fetchers);
  assert.equal(w.calls.length, 6);
  const standardCalls = w.calls.filter(call => !call.searchParams.has("runtime"));
  const gpt62Calls = w.calls.filter(call => call.searchParams.get("runtime") === "codex-gpt-6.2");
  const gpt63Calls = w.calls.filter(call => call.searchParams.get("runtime") === "codex-gpt-6.3");
  assert.equal(standardCalls.length, 2);
  assert.equal(gpt62Calls.length, 2);
  assert.equal(gpt63Calls.length, 2);
  for (const call of standardCalls) assert.equal(call.href, url, "standard Codex requests the configured URL as written");
  assert.equal(readFrozenPolicy(agentDir), "");
  assert.match(readCodexBaseInstructions(agentDir), /^CODEX POLICY A\n\n## Memory reference\n[^]*conversations\.\n$/);
  assert.match(readCodexBaseInstructions(agentDir, undefined, "full", "openai/gpt-6.2-astra"), /^CODEX GPT-6\.2 POLICY A\n\n## Memory reference\n[^]*conversations\.\n$/);
  assert.match(readCodexBaseInstructions(agentDir, undefined, "full", "openai/gpt-6.3-astra"), /^CODEX GPT-6\.3 POLICY A\n\n## Memory reference\n[^]*conversations\.\n$/);
  assert.equal(readCodexBaseInstructions(agentDir, undefined, "lightweight", "gpt-6.3-astra"), "CODEX GPT-6.3 POLICY A");
  assert.equal(readCodexBaseInstructions(agentDir, undefined, "lightweight", "gpt-6.2-sol"), "CODEX GPT-6.2 POLICY A");
  assert.equal(readCodexBaseInstructions(agentDir, undefined, "lightweight", "gpt-6"), "CODEX POLICY A");
  assert.doesNotMatch(readCodexBaseInstructions(agentDir), /skills catalog/i);
  const bundle = await bundleOf(agentDir);
  assert.equal("claudePolicy" in bundle || "agentContext" in bundle, false);
  assert.equal(bundle.policy, "");
  assert.equal(bundle.remotePrompt.url, url);
  assert.equal(bundle.codexGpt62Policy.url, `${url}&runtime=codex-gpt-6.2`);
  assert.equal(bundle.codexGpt63Policy.url, `${url}&runtime=codex-gpt-6.3`);
});

test("model-family classification and openclaw.json primary detection route gpt-6.3+, gpt-6.2*, and default models cleanly", async () => {
  for (const id of ["gpt-6.3", "gpt-6.3-astra", "gpt-6.3-astra:medium", "gpt-6.4-astra", "gpt-6.20", "gpt-6.30", "openai/gpt-6.3-astra", "codex-lb/gpt-6.3-astra", "OPENAI/GPT-6.3_PREVIEW"]) {
    assert.equal(classifyCodexModel(id), "gpt-6.3", id);
  }
  for (const id of ["gpt-6.2", "gpt-6.2:high", "gpt-6.2-astra", "gpt-6.2-sol", "openai/gpt-6.2-astra", "openai-codex/gpt-6.2-2026-11-18", "OPENAI/GPT-6.2_PREVIEW"]) {
    assert.equal(classifyCodexModel(id), "gpt-6.2", id);
  }
  for (const id of ["gpt-6", "gpt-6.0", "gpt-6.1", "gpt-6.2beta", "gpt-6.3beta", "openai/gpt-6-astra", "gpt-5.4", "claude-opus-5", "", undefined, null]) {
    assert.equal(classifyCodexModel(id), "default", String(id));
  }
  const gpt63Config = { agents: { defaults: { model: { primary: "openai/gpt-6.3-astra" } }, list: [{ id: "main" }] } };
  const gpt62Config = { agents: { defaults: { model: { primary: "openai/gpt-6" } }, list: [{ id: "main", model: { primary: "openai/gpt-6.2-astra" } }] } };
  const defaultConfig = { agents: { defaults: { model: { primary: "openai/gpt-6" } }, list: [{ id: "main" }] } };
  assert.equal(configuredCodexModelFamily(gpt63Config, "main"), "gpt-6.3");
  assert.equal(configuredCodexModelFamily(gpt62Config, "main"), "gpt-6.2");
  assert.equal(configuredCodexModelFamily(defaultConfig, "main"), "default");

  // Primary GPT-6.3 writes the GPT-6.3 policy into the fallback prompt file while retaining GPT-6.2 and standard Codex in the bundle.
  const w = worker();
  const agentDir = await dir("codex-primary-63");
  await sync(agentDir, w, { codex: true, claude: false, primaryFamily: "gpt-6.3" });
  const promptFile = await readFile(files(agentDir).prompt, "utf8");
  assert.match(promptFile, /^CODEX GPT-6\.3 POLICY A\n\n## Memory reference\n/);
  // Without session modelId, config's primary model decides (falling back to bundle primary when config omits it); an explicit session modelId overrides config.
  assert.match(readCodexBaseInstructions(agentDir, {}), /^CODEX GPT-6\.3 POLICY A\n\n## Memory reference\n/);
  assert.match(readCodexBaseInstructions(agentDir, gpt63Config), /^CODEX GPT-6\.3 POLICY A\n\n## Memory reference\n/);
  assert.match(readCodexBaseInstructions(agentDir, gpt62Config), /^CODEX GPT-6\.2 POLICY A\n\n## Memory reference\n/);
  assert.match(readCodexBaseInstructions(agentDir, defaultConfig), /^CODEX POLICY A\n\n## Memory reference\n/);
  assert.match(readCodexBaseInstructions(agentDir, gpt63Config, "full", "openai/gpt-6.2-sol"), /^CODEX GPT-6\.2 POLICY A\n\n## Memory reference\n/);
  assert.match(readCodexBaseInstructions(agentDir, gpt63Config, "full", "openai/gpt-6"), /^CODEX POLICY A\n\n## Memory reference\n/);
  assert.match(readCodexBaseInstructions(agentDir, defaultConfig, "full", "openai/gpt-6.3-astra"), /^CODEX GPT-6\.3 POLICY A\n\n## Memory reference\n/);

  // Updating only the GPT-6.3 policy on refresh flags nextCodexTurn and updates both file and bundle.
  w.served["codex-gpt-6.3"] = "CODEX GPT-6.3 POLICY B";
  const refreshed = await refreshSharedPrompt(agentDir, w.fetchers, 200, { primaryFamily: "gpt-6.3" });
  assert.equal(refreshed.changed, true);
  assert.equal(refreshed.nextCodexTurn, true);
  assert.equal(refreshed.codexGpt63Revision, sha256("CODEX GPT-6.3 POLICY B"));
  assert.match(await readFile(files(agentDir).prompt, "utf8"), /^CODEX GPT-6\.3 POLICY B\n\n## Memory reference\n/);
  assert.match(readCodexBaseInstructions(agentDir, gpt63Config, "full", "gpt-6.2-sol"), /^CODEX GPT-6\.2 POLICY A\n\n## Memory reference\n/);
  assert.match(readCodexBaseInstructions(agentDir, gpt63Config, "full", "gpt-6"), /^CODEX POLICY A\n\n## Memory reference\n/);
});

test("Claude-only sync never requests the Codex artifact; the prompt file is the agent context", async () => {
  const w = worker();
  const agentDir = await dir("claude-policy");
  await sync(agentDir, w, { codex: false, claude: true });
  assert.deepEqual(w.calls.map(call => call.search), ["?channel=prod&runtime=claude"]);
  const bundle = await bundleOf(agentDir);
  const file = await readFile(files(agentDir).prompt, "utf8");
  // Claude-only choice: the prompt file holds exactly the shared agent context (no policy),
  // so its hash still anchors the bundle and refresh has no Codex prefix to replace.
  assert.equal(file, bundle.agentContext);
  assert.match(file, /^## Memory reference\n/);
  assert.doesNotMatch(file, /CLAUDE POLICY|CODEX POLICY|skills catalog/);
  assert.deepEqual([bundle.policy, "sources" in bundle, "skillCount" in bundle, "remotePrompt" in bundle, "basePromptLength" in bundle], ["", false, false, false, false]);
  assert.deepEqual(bundle.claudePolicy, { text: "CLAUDE POLICY A", url: `${url}&runtime=claude`, revision: sha256("CLAUDE POLICY A"), checkedAt: 100 });
  assert.deepEqual(readClaudeManagedContext(agentDir), { policy: "CLAUDE POLICY A", agentContext: bundle.agentContext });
  assert.throws(() => readFrozenPolicy(agentDir), /without Codex enrollment/);

  w.calls.length = 0;
  w.served.claude = "CLAUDE POLICY B";
  const refreshed = await refreshSharedPrompt(agentDir, w.fetchers, 200);
  assert.deepEqual(w.calls.map(call => call.search), ["?channel=prod&runtime=claude"]);
  assert.deepEqual([refreshed.changed, refreshed.nextClaudeProcess, "nextCodexTurn" in refreshed, "revision" in refreshed], [true, true, false, false]);
  assert.equal(await readFile(files(agentDir).prompt, "utf8"), file, "the Claude-only prompt file is untouched");
  assert.match(readClaudeManagedPrompt(agentDir), /^CLAUDE POLICY B\n\n## Memory reference\n/);
});

test("a both-runtime sync fetches Codex (default + gpt-6.2 + gpt-6.3) and Claude, channel preserved", async () => {
  const w = worker();
  const agentDir = await dir("both-policy");
  const { remote, codexPolicies, claudePolicy } = await fetchAndCompile({ codex: true, claude: true, promptUrl: url, workspaceDir: agentDir, request: w.request, now: 5 });
  assert.equal(w.calls.length, 4);
  const [codexCall] = w.calls.filter(call => !call.searchParams.has("runtime"));
  const [gpt62Call] = w.calls.filter(call => call.searchParams.get("runtime") === "codex-gpt-6.2");
  const [gpt63Call] = w.calls.filter(call => call.searchParams.get("runtime") === "codex-gpt-6.3");
  const [claudeCall] = w.calls.filter(call => call.searchParams.get("runtime") === "claude");
  assert.equal(codexCall.href, url);
  assert.deepEqual([...gpt62Call.searchParams], [["channel", "prod"], ["runtime", "codex-gpt-6.2"]]);
  assert.deepEqual([...gpt63Call.searchParams], [["channel", "prod"], ["runtime", "codex-gpt-6.3"]]);
  assert.deepEqual([...claudeCall.searchParams], [["channel", "prod"], ["runtime", "claude"]]);
  assert.deepEqual([remote.url, claudePolicy], [url, { url: claudeCall.href, revision: sha256("CLAUDE POLICY A"), checkedAt: 5 }]);
  assert.deepEqual(codexPolicies, {
    primaryFamily: "default",
    default: { url, revision: sha256("CODEX POLICY A"), checkedAt: 5 },
    "gpt-6.2": { url: gpt62Call.href, revision: sha256("CODEX GPT-6.2 POLICY A"), checkedAt: 5 },
    "gpt-6.3": { url: gpt63Call.href, revision: sha256("CODEX GPT-6.3 POLICY A"), checkedAt: 5 },
  });
  await sync(agentDir, w, { codex: true, claude: true });
  const bundle = await bundleOf(agentDir);
  assert.equal(bundle.claudePolicy.text, "CLAUDE POLICY A");
  assert.equal(bundle.remotePrompt.revision, sha256("CODEX POLICY A"));
  // Each runtime sees only its own policy; neither file carries a skills catalog.
  const managed = readClaudeManagedPrompt(agentDir);
  assert.equal(managed.split("CLAUDE POLICY A").length, 2);
  assert.doesNotMatch(managed, /CODEX POLICY|skills catalog/i);
  const codexPrompt = readCodexBaseInstructions(agentDir);
  assert.doesNotMatch(codexPrompt, /CLAUDE POLICY/);
  assert.match(codexPrompt, /^CODEX POLICY A\n\n/);
  assert.doesNotMatch(codexPrompt, /skills catalog/i);
});

async function bothEnrolled() {
  const w = worker();
  const agentDir = await dir("both-refresh");
  await sync(agentDir, w, { codex: true, claude: true });
  return { w, agentDir, ...files(agentDir) };
}

test("a changed Claude revision changes only the Claude prompt: the Codex file keeps its bytes, inode and mtime", async () => {
  const { w, agentDir, prompt } = await bothEnrolled();
  const before = { bytes: await readFile(prompt, "utf8"), stat: await stat(prompt), managed: readClaudeManagedPrompt(agentDir), codex: readCodexBaseInstructions(agentDir) };
  w.served.claude = "CLAUDE POLICY B";
  const refreshed = await refreshSharedPrompt(agentDir, w.fetchers, 300);
  assert.deepEqual([refreshed.changed, refreshed.nextClaudeProcess, refreshed.nextCodexTurn], [true, true, false]);
  assert.equal(refreshed.claudeRevision, sha256("CLAUDE POLICY B"));
  assert.equal(refreshed.revision, sha256("CODEX POLICY A"));
  const after = await stat(prompt);
  assert.equal(await readFile(prompt, "utf8"), before.bytes);
  assert.deepEqual([after.ino, after.mtimeMs], [before.stat.ino, before.stat.mtimeMs]);
  assert.equal(readCodexBaseInstructions(agentDir), before.codex);
  assert.equal(readClaudeManagedPrompt(agentDir), before.managed.replace("CLAUDE POLICY A", "CLAUDE POLICY B"));
  const bundle = await bundleOf(agentDir);
  assert.equal(bundle.claudePolicy.checkedAt, 300);
  assert.equal(bundle.remotePrompt.checkedAt, 300);
  assert.equal(bundle.promptSha256, sha256(before.bytes));
  // Nothing changed: the Claude prompt is stable and neither runtime is flagged.
  const again = await refreshSharedPrompt(agentDir, w.fetchers, 400);
  assert.deepEqual([again.changed, again.nextClaudeProcess, again.nextCodexTurn], [false, false, false]);
});

test("a changed Codex revision changes only the Codex policy prefix; the Claude prompt is identical", async () => {
  const { w, agentDir, prompt } = await bothEnrolled();
  const before = { bytes: await readFile(prompt, "utf8"), managed: readClaudeManagedPrompt(agentDir), claude: (await bundleOf(agentDir)).claudePolicy };
  w.served.codex = "CODEX POLICY B";
  const refreshed = await refreshSharedPrompt(agentDir, w.fetchers, 300);
  assert.deepEqual([refreshed.changed, refreshed.nextCodexTurn, refreshed.nextClaudeProcess], [true, true, false]);
  const bytes = await readFile(prompt, "utf8");
  assert.equal(bytes, before.bytes.replace("CODEX POLICY A", "CODEX POLICY B"));
  assert.equal(readCodexBaseInstructions(agentDir), bytes);
  assert.deepEqual(readClaudeManagedPrompt(agentDir), before.managed);
  assert.deepEqual((await bundleOf(agentDir)).claudePolicy, { ...before.claude, checkedAt: 300 });
});

test("a failed fetch of either runtime writes nothing, and a Worker without runtime support names the deploy", async () => {
  const { w, agentDir, prompt, bundle } = await bothEnrolled();
  const snapshot = async () => [await readFile(prompt, "utf8"), await readFile(bundle, "utf8"), (await stat(prompt)).ino];
  const before = await snapshot();
  w.served.codex = "CODEX POLICY B";
  w.served.claude = "CLAUDE POLICY B";
  const legacy = worker({ legacy: true });
  legacy.served.codex = "CODEX POLICY B";
  const failures = [
    [legacy.request, /HTTP 400 for runtime=(?:codex-gpt-6\.[23]|claude); deploy the fleet-prompt Worker with runtime support first/],
    [worker({ confirmRuntime: false }).request, /did not confirm runtime=(?:codex-gpt-6\.[23]|claude); deploy the fleet-prompt Worker/],
    [async target => { if (new URL(String(target)).searchParams.has("runtime")) throw new Error("offline"); return w.request(target); }, /offline/],
    [async target => new URL(String(target)).searchParams.has("runtime") ? new Response("down", { status: 503, headers: { "content-type": "text/plain" } }) : w.request(target), /HTTP 503/],
  ];
  for (const [request, error] of failures) {
    // Codex is fetched successfully (and would have changed) but another runtime fails: nothing may be written.
    await assert.rejects(refreshSharedPrompt(agentDir, policyFetchers(url, request), 999), error);
    assert.deepEqual(await snapshot(), before);
    await assert.rejects(sync(await dir("failed-sync"), { request }, { codex: true, claude: true }), error);
  }
  const fresh = await dir("failed-sync-nothing");
  await assert.rejects(sync(fresh, { request: legacy.request }, { codex: false, claude: true }), /deploy the fleet-prompt Worker/);
  await assert.rejects(readdir(join(fresh, "codex-home")), /ENOENT/);
  // The safe daily-refresh diagnostic keeps the actionable cause and nothing else.
  const diagnostic = await refreshSharedPrompt(agentDir, policyFetchers(url, legacy.request)).catch(error => refreshFailure("shared prompt", error).message);
  assert.match(diagnostic, /^shared prompt: Prompt endpoint returned HTTP 400 for runtime=(?:codex-gpt-6\.[23]|claude); deploy the fleet-prompt Worker with runtime support first$/);

  // Mid-upgrade worker (serves codex, codex-gpt-6.2, claude, but not yet codex-gpt-6.3):
  // non-6.3 primary refreshes cleanly while retaining previous codexGpt63Policy; primary gpt-6.3 fails closed.
  const pre63Request = async target => {
    const requested = new URL(String(target));
    if (requested.searchParams.get("runtime") === "codex-gpt-6.3") {
      return new Response("unknown runtime", { status: 400, headers: { "content-type": "text/plain" } });
    }
    return w.request(target);
  };
  const softRefreshed = await refreshSharedPrompt(agentDir, policyFetchers(url, pre63Request), 500, { primaryFamily: "default" });
  assert.equal(softRefreshed.changed, true);
  assert.equal(softRefreshed.codexGpt63Skipped, true);
  assert.equal((await bundleOf(agentDir)).codexGpt63Policy.text, "CODEX GPT-6.3 POLICY A");
  await assert.rejects(
    refreshSharedPrompt(agentDir, policyFetchers(url, pre63Request), 600, { primaryFamily: "gpt-6.3" }),
    /HTTP 400 for runtime=codex-gpt-6\.3; deploy the fleet-prompt Worker with runtime support first/,
  );
});

test("a Claude-enrolled bundle without a valid Claude policy is an invalid state, never an upstream render", async () => {
  const w = worker();
  const agentDir = await dir("missing-claude");
  await sync(agentDir, w, { codex: false, claude: true });
  const f = files(agentDir);
  const good = await readFile(f.bundle, "utf8");
  for (const mutate of [bundle => { delete bundle.claudePolicy; }, bundle => { bundle.claudePolicy.text = " "; }, bundle => { bundle.claudePolicy.revision = 7; },
    bundle => { delete bundle.claudePolicy.checkedAt; }, bundle => { delete bundle.agentContext; }, bundle => { bundle.agentContext = 4; }]) {
    const bundle = JSON.parse(good);
    mutate(bundle);
    await writeFile(f.bundle, JSON.stringify(bundle));
    assert.throws(() => readClaudeManagedPrompt(agentDir), /run codex-prompt sync/);
    await assert.rejects(refreshSharedPrompt(agentDir, { claude: () => assert.fail("must not fetch") }), /run codex-prompt sync/);
  }
  await writeFile(f.bundle, good);
  assert.ok(readClaudeManagedPrompt(agentDir));
});

test("the bundle is the trust root: editing claudePolicy changes the managed prompt; an unverified prompt file fails closed", async () => {
  const w = worker();
  const agentDir = await dir("tamper-claude");
  await sync(agentDir, w, { codex: false, claude: true });
  const f = files(agentDir);
  const bundle = await bundleOf(agentDir);
  // An edit to the receipt is indistinguishable from a sync: whoever can write the bundle owns the policy.
  await writeFile(f.bundle, JSON.stringify({ ...bundle, claudePolicy: { ...bundle.claudePolicy, text: "TAMPERED POLICY" } }));
  assert.equal(readClaudeManagedPrompt(agentDir).startsWith("TAMPERED POLICY\n\n## Memory reference\n"), true);
  // The prompt file is verified against the bundle's hash; a bundle written without re-hashing it fails closed.
  await writeFile(f.bundle, JSON.stringify({ ...bundle, promptSha256: sha256("other") }));
  assert.throws(() => readClaudeManagedContext(agentDir), /changed outside sync/);
  await writeFile(f.bundle, JSON.stringify(bundle));
  await writeFile(f.prompt, "tampered");
  assert.throws(() => readClaudeManagedContext(agentDir), /changed outside sync/);
  await writeFile(join(f.home, ".unblock-codex-prompt.json"), "{");
  assert.throws(() => readClaudeManagedContext(agentDir), /Invalid frozen bridge enrollment/);
});

test("status reports each runtime's policy revision and never policy text", async t => {
  const w = worker();
  const agentDir = await dir("status-policy");
  await sync(agentDir, w, { codex: true, claude: true });
  const output = [];
  t.mock.method(console, "log", value => output.push(value));
  const config = { agents: { list: [{ id: "main", agentDir, workspace: agentDir }] }, plugins: { entries: { "unblock-codex-prompt": {
    enabled: true, hooks: { allowConversationAccess: true }, config: { frozenContext: true, promptUrl: url } } } } };
  let registerCli;
  plugin.register({ config, registerService() {}, on() {}, registerCli: handler => { registerCli = handler; } });
  const program = new Command();
  registerCli({ program, config });
  await program.parseAsync(["node", "fixture", "codex-prompt", "status"]);
  const status = JSON.parse(output.at(-1));
  assert.deepEqual(status.remotePrompt, { url, revision: sha256("CODEX POLICY A"), checkedAt: 100 });
  assert.deepEqual(status.codexPolicies, {
    primaryFamily: "default",
    default: { url, revision: sha256("CODEX POLICY A"), checkedAt: 100 },
    "gpt-6.2": { url: `${url}&runtime=codex-gpt-6.2`, revision: sha256("CODEX GPT-6.2 POLICY A"), checkedAt: 100 },
    "gpt-6.3": { url: `${url}&runtime=codex-gpt-6.3`, revision: sha256("CODEX GPT-6.3 POLICY A"), checkedAt: 100 },
  });
  assert.equal(status.configuredCodexFamily, "default");
  assert.deepEqual(status.claudePolicy, { url: `${url}&runtime=claude`, revision: sha256("CLAUDE POLICY A"), checkedAt: 100 });
  assert.doesNotMatch(output.at(-1), /CLAUDE POLICY A|CODEX POLICY A|CODEX GPT-6\.2 POLICY A|CODEX GPT-6\.3 POLICY A|## Memory reference/);

  await restorePrompt({ agentDir, prompt: "" });
  output.length = 0;
  const codexOnly = await dir("status-codex");
  await sync(codexOnly, w, { codex: true, claude: false });
  const other = { ...config, agents: { list: [{ id: "main", agentDir: codexOnly, workspace: codexOnly }] } };
  const second = new Command();
  registerCli({ program: second, config: other });
  await second.parseAsync(["node", "fixture", "codex-prompt", "status"]);
  assert.equal("claudePolicy" in JSON.parse(output.at(-1)), false);
});
