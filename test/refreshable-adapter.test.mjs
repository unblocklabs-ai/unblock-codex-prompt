import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { patchAdapterSources, prepareAdapter, installAdapter, planAdapterRestore, applyAdapterRestore, adapterStatus, parseInspectedCodexPluginDir } from "../dist/adapter.js";
import { compilePrompt } from "../dist/compiler.js";
import { restorePrompt, syncPrompt } from "../dist/manager.js";
const restoreAdapter = async agentDir => applyAdapterRestore(await planAdapterRestore(agentDir));
import * as runtime from "../dist/runtime.js";

const fixture = JSON.parse(await readFile(new URL("./fixtures/adapter-refreshable.json", import.meta.url), "utf8"));
const sources = Object.values(fixture.bundles);

async function enroll(t, prompt, bundle = { schema: 1, policy: "" }) {
  const agentDir = await mkdtemp(join(await realpath(tmpdir()), "codex-bridge-context-"));
  t.after(() => rm(agentDir, { recursive: true }));
  await syncPrompt({ agentDir, prompt, bundle });
  return agentDir;
}

test("refreshable layout delivers the live skills catalog and persona in thread developer instructions without a prompt-plugin install", async t => {
  const compiled = await compilePrompt("FLEET BASE A", "/workspace");
  const agentDir = await enroll(t, compiled.prompt, compiled.bundle);
  const patched = patchAdapterSources(sources, agentDir, "main");
  let liveTag = "A";
  let harnessContext = true;
  const handoffs = [];
  const globals = {
    unblockPromptCreateRequire: createRequire,
    joinPresentSections: (...parts) => parts.filter(part => part?.trim()).join("\n\n"),
    flattenCodexDynamicToolFunctions: specs => specs.flatMap(spec => spec.tools ?? [spec]),
    normalizeLowercaseStringOrEmpty: value => value?.toLowerCase() ?? "",
    shouldIncludeAgentHarnessRuntimeContext: () => harnessContext,
    isMessageOnlyCodexSourceReply: () => false,
    resolveAgentWorkspaceMemoryRouting: () => ({ memoryToolNames: ["memory_search"], memoryToolRouted: true }),
    prepareAgentWorkspaceContext: async () => ({
      bootstrapFiles: [], contextFiles: [], promptContextFiles: [], memoryReferenceFiles: [], memoryToolRoutedBootstrapFiles: [], personaFiles: [],
      instructionSnapshot: { files: ["AGENTS.md"], instructions: "NATIVE AGENTS" },
      personaInstructions: `LIVE PERSONA ${liveTag}`, sharedPersonaInstructions: `LIVE PERSONA ${liveTag}`,
      memoryRecallInstructions: `LIVE MEMORY ${liveTag}`,
    }),
    renderCodexWorkspaceBootstrapPromptContext: () => "OPERATIONAL CONTEXT",
    renderCodexWorkspaceMemoryInstructions: ({ memoryRecallInstructions }) => memoryRecallInstructions,
    CODEX_NATIVE_PROJECT_DOC_BASENAMES: new Set(["agents.md"]),
    CODEX_BOOTSTRAP_CONTEXT_ORDER: new Map(),
    embeddedAgentLog: { warn: (...args) => { throw new Error(JSON.stringify(args)); } },
    buildCodexRuntimeThreadConfigForRun: (_params, config) => config,
    resolveDirectOnlyToolNamespaces: () => [],
    resolveCodexThreadApprovalsReviewer: () => "user",
    codexThreadSandboxOrPermissions: () => ({ sandbox: "read-only" }),
    listRegisteredPluginAgentPromptGuidance: () => [],
    SKILL_WORKSHOP_TOOL_NAME: "skill_workshop",
    buildCredentialSafetyPrompt: () => "NATIVE CREDENTIAL GUIDANCE",
    resolveCodexAppServerRequestModelSelection: () => ({ model: "test-model" }),
    readCodexRuntimeModelId: () => "test-model",
    resolveCodexAppServerReasoningEffort: () => "medium",
    readCodexSupportedReasoningEfforts: () => [],
    injectCodexThreadDeveloperHandoff: async (_params, text) => handoffs.push(text),
  };
  const contexts = patched.map(source => {
    const context = vm.createContext({ ...globals });
    vm.runInContext(source.replace(/^import .*;\n/mu, "").replace("import.meta.url", '"file:///adapter.js"'), context);
    return context;
  });
  const owner = name => contexts.find(context => typeof context[name] === "function");
  const params = { agentId: "main", disableTools: true, extraSystemPrompt: "ROUTING", gitCoauthorPrompt: "COAUTHOR", config: { plugins: { entries: { "unblock-codex-prompt": { enabled: true, config: { frozenContext: true } } } } } };
  // The reviewed prepareCodexAttemptContext order: workspace context, skills, then the thread request.
  const render = async (attempt, { dynamicTools = [], skillsPrompt = `LIVE SKILLS ${liveTag}`, cachedWorkspaceInstructions } = {}) => {
    const workspace = await owner("buildCodexWorkspaceBootstrapContext").buildCodexWorkspaceBootstrapContext({
      params: attempt, agentWorkspaceDeveloperInstructions: cachedWorkspaceInstructions,
      resolvedWorkspace: "/workspace", executionWorkspace: "/project", effectiveWorkspace: "/project", sessionAgentId: "main", tools: dynamicTools,
    });
    const skills = owner("renderCodexSkillsInstructions").renderCodexSkillsInstructions({ attempt, skillsPrompt, dynamicTools });
    const refreshable = globals.joinPresentSections(skills, workspace.sharedPersonaInstructions, workspace.memoryInstructions) || undefined;
    const request = owner("buildCodexThreadConfiguration").buildCodexThreadConfiguration(attempt, {
      config: { keep: true }, cwd: "/project", appServer: { start: {}, approvalPolicy: "never" }, refreshableInstructions: refreshable,
    });
    const parent = owner("buildCodexParentLocalInstructions").buildCodexParentLocalInstructions(attempt, {
      personaInstructions: workspace.personaInstructions, skillsInstructions: skills, memoryInstructions: workspace.memoryInstructions,
    });
    return { workspace, refreshable, request, parent };
  };
  const initial = await render(params);
  // Exactly upstream's skills rendering, then the persona, then the retained additions.
  assert.equal(initial.request.developerInstructions, "## OpenClaw Skills\nLIVE SKILLS A\n\nLIVE PERSONA A\n\nCOAUTHOR\n\nROUTING");
  assert.equal(initial.request.baseInstructions, compiled.prompt);
  // The relay is non-enumerable: request fingerprints and serialized params do not see it.
  assert.equal(JSON.stringify(params).includes("LIVE"), false);
  assert.deepEqual(Object.getOwnPropertySymbols(params).map(String), ["Symbol(unblock-codex-prompt.live-context)"]);
  // Skills are in neither the refreshable nor the parent-local carrier.
  assert.equal(initial.refreshable, undefined);
  assert.equal(initial.parent, null);
  assert.equal(initial.workspace.threadDeveloperInstructions, "NATIVE AGENTS");
  assert.equal(initial.workspace.promptContext, "OPERATIONAL CONTEXT");
  assert.equal(initial.request.cwd, "/project");
  assert.equal(initial.request.approvalPolicy, "never");
  assert.equal(initial.request.sandbox, "read-only");
  const lightweight = { ...params, bootstrapContextMode: "lightweight" };
  const worker = await render(lightweight, { cachedWorkspaceInstructions: "CACHED AGENTS" });
  assert.equal(worker.request.baseInstructions, "FLEET BASE A");
  assert.equal(worker.request.developerInstructions, "COAUTHOR\n\nROUTING");
  assert.equal(worker.workspace.threadDeveloperInstructions, undefined);
  assert.equal(worker.workspace.promptContext, undefined);
  assert.equal(worker.refreshable, undefined);
  assert.equal(worker.parent, null);
  for (const key of ["cwd", "approvalPolicy", "sandbox"]) assert.equal(worker.request[key], initial.request[key]);
  const cron = await render({ ...params, trigger: "cron" });
  assert.match(cron.parent, /OpenClaw cron automation turn/);
  assert.doesNotMatch(cron.parent, /LIVE/);
  const mode = owner("buildTurnCollaborationMode");
  assert.match(mode.buildTurnCollaborationMode({ ...params, trigger: "cron" }).settings.developer_instructions, /Execute the cron payload directly/);
  assert.equal(mode.buildTurnCollaborationMode(params).settings.developer_instructions, null);

  liveTag = "B";
  await syncPrompt({ agentDir, prompt: "FLEET BASE B", bundle: { schema: 1, policy: "" } });
  const reused = await render(params);
  // Catalog changes, persona edits and policy refreshes reach the next turn's thread request (a change re-syncs the thread).
  assert.equal(reused.request.developerInstructions, "## OpenClaw Skills\nLIVE SKILLS B\n\nLIVE PERSONA B\n\nCOAUTHOR\n\nROUTING");
  assert.equal(reused.request.baseInstructions, "FLEET BASE B");
  assert.equal(reused.refreshable, undefined);
  assert.equal(reused.parent, null);
  await owner("refreshCodexThreadInstructions").refreshCodexThreadInstructions({ refreshableInstructions: reused.refreshable });
  assert.match(handoffs.at(-1), /earlier OpenClaw-supplied skills, persona, and memory instructions are withdrawn/);
  const count = handoffs.length;
  const retained = { refreshableInstructions: reused.refreshable, nativeRefreshableInstructions: initial.refreshable };
  assert.equal(await owner("restoreCodexThreadInstructionsAfterCompaction").restoreCodexThreadInstructionsAfterCompaction({ ephemeralPolicy: retained }), retained);
  assert.equal(handoffs.length, count);

  for (const attempt of [{ ...params, agentId: "other" }, { ...params, config: { plugins: { enabled: false } } }]) {
    const ordinary = await render(attempt);
    assert.match(ordinary.refreshable, /LIVE PERSONA B/);
    assert.match(ordinary.refreshable, /LIVE SKILLS B/);
    assert.match(ordinary.refreshable, /LIVE MEMORY B/);
    assert.match(ordinary.parent, /LIVE PERSONA B[^]*LIVE SKILLS B/);
    assert.match(ordinary.request.developerInstructions, /NATIVE CREDENTIAL GUIDANCE/);
    // Upstream appends its own refreshable section; nothing is relayed ahead of the native policy.
    assert.match(ordinary.request.developerInstructions, /^You are a personal agent running inside OpenClaw\./);
    assert.equal(ordinary.request.developerInstructions.split("LIVE SKILLS B").length, 2);
    assert.equal("baseInstructions" in ordinary.request, false);
  }
  // A run without harness runtime context gets no skills (nor persona) from upstream, so none are relayed.
  harnessContext = false;
  const noHarness = await render({ ...params });
  assert.equal(noHarness.request.developerInstructions, "COAUTHOR\n\nROUTING");
  assert.equal(noHarness.refreshable, undefined);
  harnessContext = true;
  // Upstream's skills_search/skills_read hints pass through unchanged, with or without a prompt.
  const tools = [{ name: "skills_search" }, { name: "skills_read" }];
  const hinted = await render({ ...params }, { dynamicTools: tools });
  assert.equal(hinted.request.developerInstructions, ["## OpenClaw Skills",
    "The directory is bounded. Use OpenClaw's skills_search tool to find relevant installed skills omitted from it. Search does not install skills.",
    "Use OpenClaw's skills_read tool with an exact name for complete instructions; a known name does not require search first.",
    "LIVE SKILLS B"].join("\n") + "\n\nLIVE PERSONA B\n\nCOAUTHOR\n\nROUTING");
  const searchOnly = await render({ ...params }, { dynamicTools: [{ name: "skills_search" }], skillsPrompt: "" });
  assert.match(searchOnly.request.developerInstructions, /^## OpenClaw Skills\nThe directory is bounded\. Use OpenClaw's skills_search tool[^\n]*\n\nLIVE PERSONA B/);
  assert.equal((await render({ ...params }, { skillsPrompt: "" })).request.developerInstructions, "LIVE PERSONA B\n\nCOAUTHOR\n\nROUTING");
  // A copy of the params (paths that never assembled this attempt's context) carries no live context.
  const assembled = { ...params };
  await render(assembled);
  const copy = owner("buildCodexThreadConfiguration").buildCodexThreadConfiguration({ ...assembled }, { config: {}, cwd: "/project", appServer: { start: {}, approvalPolicy: "never" } });
  assert.equal(copy.developerInstructions, "COAUTHOR\n\nROUTING");
  assert.equal(owner("buildDeveloperInstructions").buildDeveloperInstructions({ ...assembled }), "COAUTHOR\n\nROUTING");

  await writeFile(join(agentDir, "codex-home", "unblock-codex-prompt.md"), "foreign edit");
  await assert.rejects(render(lightweight), /Frozen prompt changed outside sync/);
  await restorePrompt({ agentDir, prompt: "" });
  const paused = await render(params);
  assert.match(paused.refreshable, /LIVE SKILLS B[^]*LIVE PERSONA B/);
  assert.match(paused.request.developerInstructions, /^You are a personal agent running inside OpenClaw\./);
});

test("managed request assembly removes only reviewed additions and preserves per-turn delivery and execution facts", async t => {
  const operational = JSON.parse(await readFile(new URL("./fixtures/adapter-operational.json", import.meta.url), "utf8"));
  const producers = JSON.parse(await readFile(new URL("./fixtures/openclaw-additions.json", import.meta.url), "utf8"));
  const agentDir = await enroll(t, "FLEET BASE");
  const patched = patchAdapterSources([...sources, Object.values(operational.functions).join("\n")], agentDir, "main");
  const handoffs = [];
  const context = vm.createContext({
    unblockPromptCreateRequire: createRequire,
    normalizeOptionalLowercaseString: value => value?.toLowerCase(),
    normalizeGroupActivation: value => value,
    normalizeChatChannelId: value => value,
    getLoadedChannelPluginForRead: () => ({ messaging: { defaultMarkdownTableMode: "block" } }),
    resolveProviderLabel: () => "Slack",
    normalizeChatType: value => value,
    normalizePromptMetadataString: value => value,
    resolveInboundChannel: () => "slack",
    buildDeliveryFormatPrompt: () => undefined,
    resolveCodexAppServerRequestModelSelection: () => ({ model: "fixture" }),
    resolveCodexAppServerReasoningEffort: () => "medium",
    readCodexSupportedReasoningEfforts: () => [],
    buildTemporalContextText: () => "Current date: 2026-11-01\nTimezone: America/New_York\nFor the exact current time, use `session_status`.",
    readCodexCurrentSender: () => ({ id: "U123", name: "Bek" }),
    buildCodexUserInput: text => [{ type: "text", text }],
    codexSandboxPolicyForTurn: sandbox => ({ type: sandbox }),
    CODEX_NATIVE_PERSONALITY_NONE: "none",
    CRON_COLLABORATION_INSTRUCTIONS: "Execute the cron payload directly.",
    injectCodexThreadDeveloperHandoff: async (_params, text) => handoffs.push(text),
  });
  vm.runInContext(Object.values(producers.functions).join("\n"), context);
  // Only request/operational functions are needed here; the other carriers have
  // their lifecycle coverage above. All bytes come from the published package.
  const operationalSource = patched.at(-1);
  const modeSource = sources.find(source => source.includes("function buildTurnCollaborationMode"));
  vm.runInContext(modeSource + "\n" + operationalSource.replace(/^import .*;\n/gmu, "").replace("import.meta.url", '"file:///adapter.js"'), context);
  const params = { agentId: "main", trigger: "user", modelId: "fixture", prompt: "CURRENT REQUEST",
    config: { plugins: { entries: { "unblock-codex-prompt": { enabled: true, config: { frozenContext: true } } } } },
    hostCapabilities: { activeComputerContext: () => "Current active computer: someone else's Mac" },
  };
  const options = { threadId: "thread", cwd: "/project", appServer: { start: {}, sandbox: "danger-full-access", approvalPolicy: "never" }, messageToolAvailable: true, requireExplicitMessageTarget: false, historyProvenancePrefix: "" };
  for (const mode of ["automatic", "message_tool_only"]) {
    const current = { ...params, sourceReplyDeliveryMode: mode };
    const request = context.buildTurnStartParams(current, options);
    assert.equal(request.additionalContext.openclaw_active_computer, undefined);
    assert.match(request.additionalContext.openclaw_temporal_context.value, /2026-11-01\nTimezone: America\/New_York/);
    assert.doesNotMatch(request.additionalContext.openclaw_temporal_context.value, /session_status/);
    const delivery = request.additionalContext.openclaw_source_delivery.value;
    assert.match(delivery, mode === "automatic" ? /automatically delivered/ : /private.*message/);
    assert.match(delivery, /Commentary.*hidden/);
    assert.match(delivery, /final=false/);
    if (mode === "message_tool_only") assert.match(delivery, /final=true/);
    assert.doesNotMatch(delivery, /pending|then continue|Do not repeat/);
    assert.equal(request.approvalPolicy, "never");
    assert.equal(request.sandboxPolicy.type, "danger-full-access");
    assert.equal(request.collaborationMode.mode, "default");
    assert.equal(request.collaborationMode.settings.developer_instructions, null);
    assert.equal(JSON.parse(request.additionalContext.openclaw_current_sender.value).sender.id, "U123");
    assert.equal(request.input[0].text, "CURRENT REQUEST");
    const reused = context.buildTurnStartParams(current, options);
    assert.equal(JSON.stringify(reused), JSON.stringify(request));
    const unrelated = context.buildTurnStartParams({ ...current, agentId: "other" }, options);
    assert.match(unrelated.additionalContext.openclaw_active_computer.value, /someone else's Mac/);
    assert.match(unrelated.additionalContext.openclaw_source_delivery.value, /still-pending/);
  }
  assert.match(context.buildTurnStartParams({ ...params, trigger: "cron" }, options).collaborationMode.settings.developer_instructions, /cron payload/);
  const noTool = context.buildTurnStartParams({ ...params, sourceReplyDeliveryMode: "message_tool_only" }, { ...options, messageToolAvailable: false });
  assert.match(noTool.additionalContext.openclaw_source_delivery.value, /No source-conversation reply can be sent/);
  const explicitTarget = context.buildTurnStartParams(params, { ...options, requireExplicitMessageTarget: true });
  assert.match(explicitTarget.additionalContext.openclaw_source_delivery.value, /target required this turn/);
  const group = context.buildGroupChatContext({ sessionCtx: { Provider: "slack", ChatType: "channel" } });
  const metadata = context.buildInboundMetaSystemPrompt({ ChatType: "channel", AccountId: "account", Provider: "slack", Surface: "slack" }, {});
  const active = context.buildGroupIntro({ activation: "mention" });
  const steadyExec = context.buildExecOverridePromptHint({ elevatedLevel: "on" });
  const routedExec = context.buildExecOverridePromptHint({ elevatedLevel: "on", execOverrides: { node: "fleet-node", security: "full" } });
  const incognito = "This chat is incognito; do not store its conversation content in memory files or long-term notes.";
  const clean = runtime.normalizeOpenClawAdditions([group, metadata, active, steadyExec, routedExec, producers.progressCard, incognito, "## Unknown policy\nKEEP EXACT"].join("\n\n"));
  assert.doesNotMatch(clean, /mostly lurk|only when explicitly mentioned|Write like a human|Current elevated level|Current Exec Session State|delegate.*early|Create a card with progress_card/);
  assert.match(clean, /OpenClaw Gateway exec override: node=fleet-node security=full\.|OpenClaw Gateway exec override: security=full node=fleet-node\./);
  assert.match(clean, /OpenClaw supplies routing metadata/);
  assert.match(clean, /"account_id": "account"/);
  assert.ok(clean.includes(incognito));
  assert.ok(clean.includes("## Unknown policy\nKEEP EXACT"));
  const quoted = '```json\n{"body":"' + active + '"}\n```';
  assert.equal(runtime.normalizeOpenClawAdditions(quoted), quoted);
  const renderer = { schema: "openclaw.delivery_format.v1", channel: "slack", response_format: { rules: [
    "Write replies in standard Markdown; OpenClaw converts them to Slack mrkdwn.",
    "Bold uses **double asterisks**; *single asterisks* or _underscores_ produce italics.",
    "Links use [label](url). Keep Slack mentions as <@USER_ID>.",
    "Use presentation table blocks for tabular data; Markdown pipe tables are not auto-promoted.",
    "Only raw Block Kit or presentation text fields use Slack mrkdwn directly: *bold*, _italic_, ~strike~, and <url|label> links. Avoid Markdown headings or pipe tables in those fields.",
    "CUSTOM RENDERER RULE",
  ] } };
  const renderContext = "### Delivery Format\nGenerated by OpenClaw.\n\n```json\n" + JSON.stringify(renderer, null, 2) + "\n```";
  const rendered = runtime.normalizeOpenClawAdditions(renderContext);
  const retained = JSON.parse(rendered.split("```json\n")[1].split("\n```")[0]);
  assert.deepEqual(retained.response_format.rules, renderer.response_format.rules.slice(1));
  assert.ok(retained.response_format.rules.includes("Bold uses **double asterisks**; *single asterisks* or _underscores_ produce italics."));
  assert.ok(retained.response_format.rules.includes("Links use [label](url). Keep Slack mentions as <@USER_ID>."));
  const unfamiliarExec = steadyExec + "\nUNREVIEWED EXEC CONTEXT";
  assert.equal(runtime.normalizeOpenClawAdditions(unfamiliarExec), unfamiliarExec);
  await context.refreshCodexThreadPolicy({ unblockManaged: true, developerInstructions: "" });
  assert.equal(handoffs.at(-1), "Follow the OpenClaw developer instructions below in place of any earlier OpenClaw developer instructions in this conversation.\n\n");
  await context.refreshCodexThreadPolicy({ developerInstructions: "OTHER POLICY" });
  assert.match(handoffs.at(-1), /Independently supplied native/);
  for (const name of Object.keys(operational.functions)) {
    const changed = Object.values(operational.functions).join("\n").replace(`function ${name}(`, `function renamed_${name}(`);
    assert.throws(() => patchAdapterSources([...sources, changed], "/agent", "main"), /Unsupported Codex operational context/);
  }
});

test("refreshable bundles install idempotently, reject upstream/foreign changes and restore exact originals", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "adapter-refreshable-"));
  const agentDir = join(root, "agent");
  const packageDir = join(root, "codex");
  await mkdir(join(agentDir, "codex-home"), { recursive: true });
  await mkdir(join(packageDir, "dist", ".setup"), { recursive: true });
  await writeFile(join(packageDir, "package.json"), JSON.stringify({ name: "@openclaw/codex", version: "2026.10.8" }));
  const paths = Object.keys(fixture.bundles).map(name => join(packageDir, "dist", ".setup", name));
  for (const [i, path] of paths.entries()) await writeFile(path, sources[i]);
  const plan = await prepareAdapter(agentDir, "main", packageDir);
  await installAdapter(agentDir, plan);
  assert.equal((await adapterStatus(agentDir)).installed, true);
  assert.equal((await installAdapter(agentDir, await prepareAdapter(agentDir, "main", undefined))).adapterChanged, false);
  const operations = JSON.parse(await readFile(new URL("./fixtures/adapter-operational.json", import.meta.url), "utf8"));
  const newPath = join(packageDir, "dist", ".setup", "thread-lifecycle-operations-reviewed.mjs");
  const newSource = Object.values(operations.functions).join("\n");
  await writeFile(newPath, newSource);
  const expanded = await prepareAdapter(agentDir, "main", undefined);
  await installAdapter(agentDir, expanded);
  assert.equal((await adapterStatus(agentDir)).installed, true);
  assert.ok(expanded.files.some(file => file.path === newPath));
  const first = plan.files[0];
  await writeFile(first.path, first.patched + "// foreign edit");
  await assert.rejects(restoreAdapter(agentDir), /Foreign adapter edit/);
  await writeFile(first.path, first.patched);
  await restoreAdapter(agentDir);
  assert.deepEqual(await Promise.all(paths.map(path => readFile(path, "utf8"))), sources);
  assert.equal(await readFile(newPath, "utf8"), newSource);
  for (const name of ["buildCodexWorkspaceBootstrapContext", "renderCodexSkillsInstructions", "prepareCodexAttemptContext", "buildCodexParentLocalInstructions", "buildCodexThreadConfiguration", "refreshCodexThreadInstructions", "restoreCodexThreadInstructionsAfterCompaction"]) {
    const changed = sources.map(source => source.replace(`function ${name}(`, `function ${name}(/* changed upstream */`));
    assert.throws(() => patchAdapterSources(changed, agentDir, "main"), /Unsupported Codex context assembly/);
  }
});

test("managed Codex delivers the live skills catalog and the full host persona, personal overlay included, in instructions native children inherit", async t => {
  const agentDir = await enroll(t, "FLEET BASE", { schema: 1, policy: "FLEET" });
  const patched = patchAdapterSources(sources, agentDir, "main");
  const intro = "OpenClaw loaded these workspace instruction files from the active agent workspace. HOST PERSONAL RULE";
  const personaFiles = [{ path: "/workspace/SOUL.md", content: "LIVE SHARED SOUL" }, { path: "/workspace/users/p1/USER.md", content: "LIVE PERSONAL", personalUser: true }];
  const render = files => ["## OpenClaw Agent Soul", "", intro, "", "<AGENT_SOUL>", "", ...files.flatMap(file => [`### ${file.path}`, "", file.content, ""]), "</AGENT_SOUL>"].join("\n").trim();
  const owner = (name) => patched.find(source => source.includes(`function ${name}(`));
  const globals = {
    unblockPromptCreateRequire: createRequire,
    flattenCodexDynamicToolFunctions: () => [], normalizeLowercaseStringOrEmpty: value => value?.toLowerCase() ?? "",
    shouldIncludeAgentHarnessRuntimeContext: () => true, isMessageOnlyCodexSourceReply: () => false,
    resolveAgentWorkspaceMemoryRouting: () => ({ memoryToolNames: [], memoryToolRouted: false }),
    prepareAgentWorkspaceContext: async () => ({ bootstrapFiles: [], contextFiles: [], promptContextFiles: [], memoryReferenceFiles: [], memoryToolRoutedBootstrapFiles: [],
      personaFiles, instructionSnapshot: { files: [], instructions: "" }, personaInstructions: render(personaFiles),
      sharedPersonaInstructions: render(personaFiles.slice(0, 1)), memoryRecallInstructions: "LIVE MEMORY" }),
    renderCodexWorkspaceBootstrapPromptContext: () => "", renderCodexWorkspaceMemoryInstructions: () => "LIVE MEMORY",
    CODEX_NATIVE_PROJECT_DOC_BASENAMES: new Set(), CODEX_BOOTSTRAP_CONTEXT_ORDER: new Map(),
    embeddedAgentLog: { warn: (...args) => { throw new Error(JSON.stringify(args)); } },
    listRegisteredPluginAgentPromptGuidance: () => [], SKILL_WORKSHOP_TOOL_NAME: "skill_workshop", buildCredentialSafetyPrompt: () => "NATIVE CREDENTIAL GUIDANCE",
  };
  // Separate bundles in separate realms: the relay key is a registered (cross-realm) symbol.
  const load = name => {
    const bundle = vm.createContext({ ...globals });
    vm.runInContext(owner(name).replace(/^import .*;\n/mu, "").replace("import.meta.url", '"file:///adapter.js"'), bundle);
    return bundle;
  };
  const realms = { workspace: load("buildCodexWorkspaceBootstrapContext"), skills: load("renderCodexSkillsInstructions"), developer: load("buildDeveloperInstructions") };
  assert.equal(new Set(Object.values(realms)).size, 3);
  const context = { buildCodexWorkspaceBootstrapContext: realms.workspace.buildCodexWorkspaceBootstrapContext,
    renderCodexSkillsInstructions: realms.skills.renderCodexSkillsInstructions, buildDeveloperInstructions: realms.developer.buildDeveloperInstructions };
  const params = { agentId: "main", config: { plugins: { entries: { "unblock-codex-prompt": { enabled: true, config: { frozenContext: true } } } } } };
  const workspace = await context.buildCodexWorkspaceBootstrapContext({ params, resolvedWorkspace: "/workspace", effectiveWorkspace: "/workspace", sessionAgentId: "main", tools: [] });
  const catalog = "<available_skills><skill><name>live</name><location>/workspace/skills/live/SKILL.md</location></skill></available_skills>";
  assert.equal(context.renderCodexSkillsInstructions({ attempt: params, skillsPrompt: catalog, dynamicTools: [] }), undefined);
  // Not parent-only and not the refreshable section: thread developer instructions carry it all.
  assert.equal(workspace.personaInstructions, undefined);
  assert.equal(workspace.sharedPersonaInstructions, undefined);
  assert.equal(workspace.memoryInstructions, undefined);
  assert.equal(context.buildDeveloperInstructions(params), "FLEET\n\n## OpenClaw Skills\n" + catalog + "\n\n" + render(personaFiles));
  // Paths that never assembled workspace context (an upstream session fork) start without it;
  // the thread's next turn differs and re-syncs it with the live catalog and persona.
  assert.equal(context.buildDeveloperInstructions({ ...params }), "FLEET");
  const upstream = await context.buildCodexWorkspaceBootstrapContext({ params: { ...params, agentId: "other" }, resolvedWorkspace: "/workspace", effectiveWorkspace: "/workspace", sessionAgentId: "other", tools: [] });
  assert.match(upstream.personaInstructions, /LIVE SHARED SOUL[^]*LIVE PERSONAL/);
  assert.match(upstream.sharedPersonaInstructions, /LIVE SHARED SOUL/);
  assert.equal(context.renderCodexSkillsInstructions({ attempt: { ...params, agentId: "other" }, skillsPrompt: catalog, dynamicTools: [] }), "## OpenClaw Skills\n" + catalog);
});

test("patched buildCodexThreadConfiguration selects GPT-6.3, GPT-6.2, or standard Codex baseInstructions per session modelId", async t => {
  const compiled = await compilePrompt("STD BASE", "/workspace", undefined, {
    default: { text: "STD BASE", url: "https://example.test/prompt", revision: "rev-std", checkedAt: 10 },
    gpt62: { text: "GPT62 BASE", url: "https://example.test/prompt?runtime=codex-gpt-6.2", revision: "rev-62", checkedAt: 10 },
    gpt63: { text: "GPT63 BASE", url: "https://example.test/prompt?runtime=codex-gpt-6.3", revision: "rev-63", checkedAt: 10 },
    primaryFamily: "default",
  });
  const agentDir = await enroll(t, compiled.prompt, compiled.bundle);
  const patched = patchAdapterSources(sources, agentDir, "main");
  const globals = {
    unblockPromptCreateRequire: createRequire,
    joinPresentSections: (...parts) => parts.filter(part => part?.trim()).join("\n\n"),
    buildCodexRuntimeThreadConfigForRun: (_params, config) => config,
    resolveDirectOnlyToolNamespaces: () => [],
    resolveCodexThreadApprovalsReviewer: () => "user",
    codexThreadSandboxOrPermissions: () => ({ sandbox: "read-only" }),
    listRegisteredPluginAgentPromptGuidance: () => [],
    SKILL_WORKSHOP_TOOL_NAME: "skill_workshop",
    buildCredentialSafetyPrompt: () => "",
    isMessageOnlyCodexSourceReply: () => false,
  };
  const owner = patched.map(source => {
    const ctx = vm.createContext({ ...globals });
    vm.runInContext(source.replace(/^import .*;\n/mu, "").replace("import.meta.url", '"file:///adapter.js"'), ctx);
    return ctx;
  }).find(ctx => typeof ctx.buildCodexThreadConfiguration === "function");
  const baseConfig = {
    agents: { list: [{ id: "main", model: { primary: "openai/gpt-6" } }] },
    plugins: { entries: { "unblock-codex-prompt": { enabled: true, config: { frozenContext: true } } } },
  };
  const opts = { config: {}, cwd: "/project", appServer: { start: {}, approvalPolicy: "never" } };
  const stdReq = owner.buildCodexThreadConfiguration({ agentId: "main", modelId: "openai/gpt-6", config: baseConfig }, opts);
  const gpt62Req = owner.buildCodexThreadConfiguration({ agentId: "main", modelId: "openai/gpt-6.2-astra", config: baseConfig }, opts);
  const gpt63Req = owner.buildCodexThreadConfiguration({ agentId: "main", modelId: "openai/gpt-6.3-astra", config: baseConfig }, opts);
  const light62Req = owner.buildCodexThreadConfiguration({ agentId: "main", modelId: "gpt-6.2-sol", bootstrapContextMode: "lightweight", config: baseConfig }, opts);
  const light63Req = owner.buildCodexThreadConfiguration({ agentId: "main", modelId: "gpt-6.3-astra", bootstrapContextMode: "lightweight", config: baseConfig }, opts);
  const overrideReq = owner.buildCodexThreadConfiguration({ agentId: "main", modelId: "gpt-6", config: baseConfig }, { ...opts, model: "gpt-6.3-astra" });
  const emptyOptionModelReq = owner.buildCodexThreadConfiguration({ agentId: "main", modelId: "openai/gpt-6.3-astra", config: baseConfig }, { ...opts, model: "   " });
  const configFallbackReq = owner.buildCodexThreadConfiguration({
    agentId: "main",
    config: { ...baseConfig, agents: { list: [{ id: "main", model: { primary: "openai/gpt-6.3-astra" } }] } },
  }, opts);
  assert.match(stdReq.baseInstructions, /^STD BASE\n\n## Memory reference\n/);
  assert.match(gpt62Req.baseInstructions, /^GPT62 BASE\n\n## Memory reference\n/);
  assert.match(gpt63Req.baseInstructions, /^GPT63 BASE\n\n## Memory reference\n/);
  assert.equal(light62Req.baseInstructions, "GPT62 BASE");
  assert.equal(light63Req.baseInstructions, "GPT63 BASE");
  assert.match(overrideReq.baseInstructions, /^GPT63 BASE\n\n## Memory reference\n/);
  assert.match(emptyOptionModelReq.baseInstructions, /^GPT63 BASE\n\n## Memory reference\n/);
  assert.match(configFallbackReq.baseInstructions, /^GPT63 BASE\n\n## Memory reference\n/);
});

test("2026.11.12 base-placement layout overrides placeCodexBaseInstructions and suppresses OpenClaw base prompt even with model_instructions_file", async t => {
  const bpFixture = JSON.parse(await readFile(new URL("./fixtures/adapter-base-placement.json", import.meta.url), "utf8"));
  const bpNames = Object.keys(bpFixture.bundles);
  const bpSources = Object.values(bpFixture.bundles);
  const compiled = await compilePrompt("STD BASE", "/workspace", undefined, {
    default: { text: "STD BASE", url: "https://example.test/prompt", revision: "rev-std", checkedAt: 10 },
    gpt62: { text: "GPT62 BASE", url: "https://example.test/prompt?runtime=codex-gpt-6.2", revision: "rev-62", checkedAt: 10 },
    primaryFamily: "default",
  });
  const agentDir = await enroll(t, compiled.prompt, compiled.bundle);
  const patched = patchAdapterSources(bpSources, agentDir, "main");
  const globals = {
    unblockPromptCreateRequire: createRequire,
    joinPresentSections: (...parts) => parts.filter(part => part?.trim()).join("\n\n"),
    flattenCodexDynamicToolFunctions: specs => specs.flatMap(spec => spec.tools ?? [spec]),
    normalizeLowercaseStringOrEmpty: value => value?.toLowerCase() ?? "",
    asOptionalRecord: value => value && typeof value === "object" ? value : undefined,
    shouldIncludeAgentHarnessRuntimeContext: () => true,
    isMessageOnlyCodexSourceReply: () => false,
    isCodexRingZeroThread: (params, hostSystemAgentActive) => Boolean(params.ringZero || hostSystemAgentActive),
    readCodexConfigValue: (config, key) => config?.[key],
    buildCodexBaseInstructions: () => "UPSTREAM STOCK OPENCLAW BASE",
    usesManagedCollaboration: () => false,
    buildCodexDefaultCollaborationPolicy: () => "<collaboration_mode>COLLAB</collaboration_mode>",
    buildCodexRuntimeThreadConfigForRun: (_params, config) => config ?? {},
    resolveDirectOnlyToolNamespaces: () => [],
    resolveCodexThreadApprovalsReviewer: () => "user",
    codexThreadSandboxOrPermissions: () => ({ sandbox: "read-only" }),
    listToolPromptGuidance: () => [],
    listRegisteredPluginAgentPromptGuidance: () => [],
    buildCredentialSafetyPrompt: () => "NATIVE CREDENTIAL GUIDANCE",
    buildDelegationGuidanceSection: () => [],
    buildUiPresentationPrompt: () => undefined,
    resolveMainSessionDelegationMode: () => "off",
    deniesCodexNativeDelegation: () => false,
    isCodexResponsesOAuthRun: () => false,
    isSystemAgentOnlyCodexDynamicToolAllowlist: () => false,
    shouldDisableCodexToolSearchForModel: () => false,
  };
  const owner = patched.map(source => {
    const ctx = vm.createContext({ ...globals });
    vm.runInContext(source.replace(/^import .*;\n/mu, "").replace("import.meta.url", '"file:///adapter.js"'), ctx);
    return ctx;
  }).find(ctx => typeof ctx.placeCodexBaseInstructions === "function");

  const config = {
    agents: { list: [{ id: "main", model: { primary: "openai/gpt-6.1-sol" } }] },
    plugins: { entries: { "unblock-codex-prompt": { enabled: true, config: { frozenContext: true } } } },
  };
  const authoredOpts = {
    config: { model_instructions_file: "/agent/codex-home/unblock-codex-prompt.md" },
    nativeConfig: { config: { model_instructions_file: "/agent/codex-home/unblock-codex-prompt.md" } },
    cwd: "/project",
    appServer: { start: {}, approvalPolicy: "never" },
  };

  // Managed standard session: OpenClaw stock base is suppressed, custom base placed in baseInstructions,
  // and developerInstructions only wraps our compact policy in <thread_policy>.
  const stdParams = { agentId: "main", modelId: "openai/gpt-6.1-sol", extraSystemPrompt: "ROUTING", config };
  assert.equal(owner.resolveCodexOpenClawBaseInstructions(stdParams, authoredOpts), undefined);
  const stdCfg = owner.buildCodexThreadConfiguration(stdParams, authoredOpts);
  const stdPlaced = owner.placeCodexBaseInstructions(stdParams, authoredOpts, stdCfg.developerInstructions, { baseInstructions: "" });
  assert.match(stdPlaced.baseInstructions, /^STD BASE\n\n## Memory reference\n/);
  assert.equal(stdPlaced.developerInstructions, "<thread_policy>\nROUTING\n</thread_policy>");
  assert.doesNotMatch(stdPlaced.developerInstructions, /UPSTREAM STOCK OPENCLAW BASE/);

  // Managed GPT-6.2 session switches dynamically per session modelId even with model_instructions_file set.
  const gpt62Params = { agentId: "main", modelId: "openai/gpt-6.2-astra", extraSystemPrompt: "ROUTING", config };
  const gpt62Placed = owner.placeCodexBaseInstructions(gpt62Params, authoredOpts, "ROUTING", { baseInstructions: "" });
  assert.match(gpt62Placed.baseInstructions, /^GPT62 BASE\n\n## Memory reference\n/);
  assert.equal(gpt62Placed.developerInstructions, "<thread_policy>\nROUTING\n</thread_policy>");

  // Lightweight managed session gets policy-only base.
  const lightPlaced = owner.placeCodexBaseInstructions({ ...gpt62Params, bootstrapContextMode: "lightweight" }, authoredOpts, "ROUTING", { baseInstructions: "" });
  assert.equal(lightPlaced.baseInstructions, "GPT62 BASE");

  // Ring-zero managed thread preserves OpenClaw's empty baseInstructions contract.
  const rzParams = { ...stdParams, ringZero: true };
  const rzCfg = owner.buildCodexThreadConfiguration(rzParams, authoredOpts);
  assert.equal("baseInstructions" in rzCfg, false);
  const rzPlaced = owner.placeCodexBaseInstructions(rzParams, authoredOpts, "RZ", { baseInstructions: "" });
  assert.equal(rzPlaced.baseInstructions, "");
  assert.equal(rzPlaced.developerInstructions, "<thread_policy>\nRZ\n</thread_policy>");

  // Unmanaged agent falls through to upstream behavior (places OpenClaw base into <thread_policy> when authored).
  const otherParams = { ...stdParams, agentId: "other" };
  assert.equal(owner.resolveCodexOpenClawBaseInstructions(otherParams, authoredOpts), "UPSTREAM STOCK OPENCLAW BASE");
  const otherPlaced = owner.placeCodexBaseInstructions(otherParams, authoredOpts, "DEV", { baseInstructions: "" });
  assert.equal("baseInstructions" in otherPlaced, false);
  assert.equal(otherPlaced.developerInstructions, "<thread_policy>\nUPSTREAM STOCK OPENCLAW BASE\n\nDEV\n</thread_policy>");

  // Hash-change fail-closed guard covers the new 2026.11.12 functions.
  for (const name of ["resolveCodexOpenClawBaseInstructions", "placeCodexBaseInstructions"]) {
    const mutated = bpSources.map(s => s.replace(`function ${name}(`, `function ${name}(/* changed */`));
    assert.throws(() => patchAdapterSources(mutated, agentDir, "main"), /Unsupported Codex context assembly/);
  }

  // Full install & restore lifecycle on a 2026.11.12 package layout.
  const root = await mkdtemp(join(await realpath(tmpdir()), "adapter-2026-11-12-"));
  t.after(() => rm(root, { recursive: true }));
  const pkgDir = join(root, "codex");
  const installAgentDir = join(root, "agent");
  await mkdir(join(installAgentDir, "codex-home"), { recursive: true });
  await mkdir(join(pkgDir, "dist", ".setup"), { recursive: true });
  await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name: "@openclaw/codex", version: "2026.11.12" }));
  for (const [i, name] of bpNames.entries()) await writeFile(join(pkgDir, "dist", ".setup", name), bpSources[i]);
  const plan = await prepareAdapter(installAgentDir, "main", pkgDir);
  await installAdapter(installAgentDir, plan);
  assert.equal((await adapterStatus(installAgentDir)).installed, true);
  assert.equal((await installAdapter(installAgentDir, await prepareAdapter(installAgentDir, "main", undefined))).adapterChanged, false);
  await restoreAdapter(installAgentDir);
  assert.deepEqual(await Promise.all(bpNames.map(name => readFile(join(pkgDir, "dist", ".setup", name), "utf8"))), bpSources);
});

test("2026.12.5 session-project layout preserves sessionProjectGuidance, compacts skills, overrides base placement, and auto-discovers upgraded generations", async t => {
  const spFixture = JSON.parse(await readFile(new URL("./fixtures/adapter-session-project.json", import.meta.url), "utf8"));
  const spNames = Object.keys(spFixture.bundles);
  const spSources = Object.values(spFixture.bundles);
  const compiled = await compilePrompt("STD BASE", "/workspace", undefined, {
    default: { text: "STD BASE", url: "https://example.test/prompt", revision: "rev-std", checkedAt: 10 },
    gpt62: { text: "GPT62 BASE", url: "https://example.test/prompt?runtime=codex-gpt-6.2", revision: "rev-62", checkedAt: 10 },
    primaryFamily: "default",
  });
  const agentDir = await enroll(t, compiled.prompt, compiled.bundle);
  const patched = patchAdapterSources(spSources, agentDir, "main");
  const globals = {
    unblockPromptCreateRequire: createRequire,
    joinPresentSections: (...parts) => parts.filter(part => part?.trim()).join("\n\n"),
    flattenCodexDynamicToolFunctions: specs => specs.flatMap(spec => spec.tools ?? [spec]),
    normalizeLowercaseStringOrEmpty: value => value?.toLowerCase() ?? "",
    asOptionalRecord: value => value && typeof value === "object" ? value : undefined,
    shouldIncludeAgentHarnessRuntimeContext: () => true,
    isMessageOnlyCodexSourceReply: () => false,
    isCodexRingZeroThread: (params, hostSystemAgentActive) => Boolean(params.ringZero || hostSystemAgentActive),
    readCodexConfigValue: (config, key) => config?.[key],
    buildCodexBaseInstructions: () => "UPSTREAM STOCK OPENCLAW BASE",
    usesManagedCollaboration: () => false,
    buildCodexDefaultCollaborationPolicy: () => "<collaboration_mode>COLLAB</collaboration_mode>",
    buildCodexRuntimeThreadConfigForRun: (_params, config) => config ?? {},
    resolveDirectOnlyToolNamespaces: () => [],
    resolveCodexThreadApprovalsReviewer: () => "user",
    codexThreadSandboxOrPermissions: () => ({ sandbox: "read-only" }),
    listToolPromptGuidance: () => [],
    listRegisteredPluginAgentPromptGuidance: () => [],
    buildCredentialSafetyPrompt: () => "NATIVE CREDENTIAL GUIDANCE",
    buildDelegationGuidanceSection: () => [],
    buildUiPresentationPrompt: () => undefined,
    resolveMainSessionDelegationMode: () => "off",
    deniesCodexNativeDelegation: () => false,
    isCodexResponsesOAuthRun: () => false,
    isSystemAgentOnlyCodexDynamicToolAllowlist: () => false,
    shouldDisableCodexToolSearchForModel: () => false,
    resolveAgentWorkspaceMemoryRouting: () => ({ memoryToolNames: ["memory_search"], memoryToolRouted: true }),
    prepareAgentWorkspaceContext: async () => ({
      bootstrapFiles: [], contextFiles: [], promptContextFiles: [], memoryReferenceFiles: [], memoryToolRoutedBootstrapFiles: [],
      personaFiles: [{ path: "USER.md", content: "PERSONAL USER", personalUser: true }],
      instructionSnapshot: { files: ["AGENTS.md"], instructions: "NATIVE AGENTS" },
      personaInstructions: "COMBINED PERSONA", sharedPersonaInstructions: "SHARED PERSONA",
      memoryRecallInstructions: "UPSTREAM MEMORY",
    }),
    renderCodexWorkspaceBootstrapPromptContext: () => "OPERATIONAL CONTEXT",
    renderCodexWorkspaceMemoryInstructions: ({ memoryRecallInstructions }) => memoryRecallInstructions,
    CODEX_NATIVE_PROJECT_DOC_BASENAMES: new Set(["agents.md"]),
    CODEX_BOOTSTRAP_CONTEXT_ORDER: new Map(),
    embeddedAgentLog: { warn: (...args) => { throw new Error(JSON.stringify(args)); } },
    compactCatalogForSkillRead: (trimmed, includeFull) => `COMPACT(${includeFull}): ${trimmed}`,
    withoutGatewayOnlySkillLocations: trimmed => trimmed,
  };
  const contexts = patched.map(source => {
    const ctx = vm.createContext({ ...globals });
    vm.runInContext(source.replace(/^import .*;\n/mu, "").replace("import.meta.url", '"file:///adapter.js"'), ctx);
    return ctx;
  });
  const owner = name => contexts.find(ctx => typeof ctx[name] === "function");

  const config = {
    agents: { list: [{ id: "main", model: { primary: "openai/gpt-6.1-sol" } }] },
    plugins: { entries: { "unblock-codex-prompt": { enabled: true, config: { frozenContext: true } } } },
  };
  const authoredOpts = {
    config: { model_instructions_file: "/agent/codex-home/unblock-codex-prompt.md" },
    nativeConfig: { config: { model_instructions_file: "/agent/codex-home/unblock-codex-prompt.md" } },
    cwd: "/project",
    appServer: { start: {}, approvalPolicy: "never" },
  };

  // Normal run: workspace preserves sessionProjectGuidance, relays shared persona & compacted skills, suppresses memory.
  const stdParams = {
    agentId: "main", modelId: "openai/gpt-6.1-sol", extraSystemPrompt: "ROUTING", config,
    prepareSessionProjectGuidance: async () => "PROJECT GUIDANCE",
  };
  const ws = await owner("buildCodexWorkspaceBootstrapContext").buildCodexWorkspaceBootstrapContext({
    params: stdParams, resolvedWorkspace: "/workspace", executionWorkspace: "/project", effectiveWorkspace: "/project",
    sessionAgentId: "main", tools: [{ name: "session_project" }, { name: "skills_read" }],
  });
  assert.equal(ws.sessionProjectGuidance, "PROJECT GUIDANCE");
  assert.equal(ws.sharedPersonaInstructions, undefined);
  assert.equal(ws.memoryInstructions, undefined);
  assert.match(ws.personaInstructions, /PERSONAL USER/);
  const skills = owner("renderCodexSkillsInstructions").renderCodexSkillsInstructions({
    attempt: stdParams, skillsPrompt: "SKILL LIST", dynamicTools: [{ name: "skills_read" }],
  });
  assert.equal(skills, undefined);
  const stdCfg = owner("buildCodexThreadConfiguration").buildCodexThreadConfiguration(stdParams, authoredOpts);
  assert.match(stdCfg.developerInstructions, /COMPACT\(true\): SKILL LIST/);
  assert.match(stdCfg.developerInstructions, /SHARED PERSONA/);
  assert.match(stdCfg.developerInstructions, /ROUTING/);
  const stdPlaced = owner("placeCodexBaseInstructions").placeCodexBaseInstructions(stdParams, authoredOpts, stdCfg.developerInstructions, { baseInstructions: "" });
  assert.match(stdPlaced.baseInstructions, /^STD BASE\n\n## Memory reference\n/);
  assert.doesNotMatch(stdPlaced.developerInstructions, /UPSTREAM STOCK OPENCLAW BASE/);

  // Lightweight run clears sessionProjectGuidance too.
  const lightWs = await owner("buildCodexWorkspaceBootstrapContext").buildCodexWorkspaceBootstrapContext({
    params: { ...stdParams, bootstrapContextMode: "lightweight" }, resolvedWorkspace: "/workspace",
    executionWorkspace: "/project", effectiveWorkspace: "/project", sessionAgentId: "main", tools: [{ name: "session_project" }],
  });
  assert.equal(lightWs.sessionProjectGuidance, undefined);

  // Split turn-scoped Slack/conversation context is normalized for managed runs (never leaking stripped prose).
  const turnBlock = [
    "### Delivery Format",
    "Generated by OpenClaw.",
    "",
    "```json",
    JSON.stringify({
      schema: "openclaw.delivery_format.v1",
      channel: "slack",
      response_format: {
        text_markup: "markdown",
        rules: [
          "Write replies in standard Markdown; OpenClaw converts them to Slack mrkdwn.",
          "Bold uses **double asterisks**; *single asterisks* or _underscores_ produce italics.",
          "Links use [label](url). Keep Slack mentions as <@USER_ID>.",
        ],
      },
    }, null, 2),
    "```",
    "",
    "### Conversation Behavior",
    "You are in a Slack channel. Be a good group participant: mostly lurk and follow the conversation; reply only when directly addressed or you can add clear value. Emoji reactions are welcome when available. Write like a human. Avoid Markdown tables. Minimize empty lines and use normal chat conventions, not document-style spacing. Don't type literal \\n sequences; use real line breaks sparingly. When subagent or session-spawn tools are available and a directly requested group-chat task will require several tool calls, prefer delegating bounded side investigations early so the channel gets a responsive path forward. Keep the critical path local, avoid subagents for simple one-step work, and only surface concise group-visible updates when they add value. If no text reply is needed, reply NO_REPLY.",
    "",
    "Activation: trigger-only (you are invoked only when explicitly mentioned; recent context may be included). Address the specific sender noted in the message context.",
  ].join("\n");
  const fullExtra = `PERSISTENT\n\n${turnBlock}`;
  const turnStart = fullExtra.indexOf(turnBlock);
  const splitManaged = owner("splitCodexExtraSystemPrompt").splitCodexExtraSystemPrompt({
    ...stdParams,
    extraSystemPrompt: fullExtra,
    extraSystemPromptTurnContext: { start: turnStart, text: turnBlock },
  });
  assert.equal(splitManaged.persistent, "PERSISTENT");
  assert.ok(splitManaged.turn);
  assert.doesNotMatch(splitManaged.turn, /mostly lurk|Write like a human|prefer delegating bounded side investigations|only when explicitly mentioned|Write replies in standard Markdown/);
  assert.match(splitManaged.turn, /Bold uses \*\*double asterisks\*\*/);
  assert.match(splitManaged.turn, /You are in a Slack channel\. If no text reply is needed/);
  const splitUnmanaged = owner("splitCodexExtraSystemPrompt").splitCodexExtraSystemPrompt({
    ...stdParams,
    agentId: "other",
    extraSystemPrompt: fullExtra,
    extraSystemPromptTurnContext: { start: turnStart, text: turnBlock },
  });
  assert.equal(splitUnmanaged.turn, turnBlock);

  // Hash-change fail-closed guard covers changed 2026.12.5 functions.
  for (const name of ["renderCodexSkillsInstructions", "refreshCodexThreadInstructions", "buildCodexParentLocalInstructions", "prepareCodexAttemptContext"]) {
    const mutated = spSources.map(s => s.replace(`function ${name}(`, `function ${name}(/* changed */`));
    assert.throws(() => patchAdapterSources(mutated, agentDir, "main"), /Unsupported Codex context assembly/);
  }
  const mutatedResume = spSources.map(s => s.replace("async function resumeExistingCodexThread(", "async function resumeExistingCodexThread(/* changed */"));
  assert.throws(() => patchAdapterSources(mutatedResume, agentDir, "main"), /Unsupported Codex operational context/);

  // parseInspectedCodexPluginDir accepts clean, leading/trailing log-wrapped official JSON and rejects untrusted/foreign payloads.
  assert.equal(parseInspectedCodexPluginDir(JSON.stringify({ plugin: { packageName: "@openclaw/codex", trustedOfficialInstall: true, rootDir: "/opt/codex" } })), "/opt/codex");
  assert.equal(parseInspectedCodexPluginDir("[plugins] {not json}\n" + JSON.stringify({ plugin: { packageName: "@openclaw/codex", trustedOfficialInstall: true, rootDir: "/opt/codex2" } }) + "\n[plugins] done\n"), "/opt/codex2");
  assert.equal(parseInspectedCodexPluginDir(JSON.stringify({ plugin: { packageName: "@openclaw/codex", trustedOfficialInstall: false, rootDir: "/opt/codex" } })), undefined);
  assert.equal(parseInspectedCodexPluginDir(JSON.stringify({ plugin: { packageName: "other/codex", trustedOfficialInstall: true, rootDir: "/opt/codex" } })), undefined);

  // Full install, first-sync discovery, generation-swap upgrade auto-discovery, active-root conflict check, idempotence & restore.
  const bpFixture = JSON.parse(await readFile(new URL("./fixtures/adapter-base-placement.json", import.meta.url), "utf8"));
  const root = await mkdtemp(join(await realpath(tmpdir()), "adapter-2026-12-5-"));
  t.after(() => rm(root, { recursive: true }));
  const oldPkgDir = join(root, "codex-old");
  const newPkgDir = join(root, "codex-new");
  const installAgentDir = join(root, "agent");
  await mkdir(join(installAgentDir, "codex-home"), { recursive: true });
  await mkdir(join(oldPkgDir, "dist", ".setup"), { recursive: true });
  await writeFile(join(oldPkgDir, "package.json"), JSON.stringify({ name: "@openclaw/codex", version: "2026.11.12" }));
  for (const [name, src] of Object.entries(bpFixture.bundles)) await writeFile(join(oldPkgDir, "dist", ".setup", name), src);

  // First sync auto-discovers without --codex-plugin-dir; failed discovery surfaces the reason.
  await assert.rejects(() => prepareAdapter(installAgentDir, "main", undefined, async () => { throw new Error("cli unavailable"); }), /auto-discovery failed: cli unavailable/);
  await installAdapter(installAgentDir, await prepareAdapter(installAgentDir, "main", undefined, async () => oldPkgDir));

  // If a new generation exists while the old one is still patched on disk, discovery refuses a silent stale re-patch.
  await mkdir(join(newPkgDir, "dist", ".setup"), { recursive: true });
  await writeFile(join(newPkgDir, "package.json"), JSON.stringify({ name: "@openclaw/codex", version: "2026.12.5" }));
  for (const [i, name] of spNames.entries()) await writeFile(join(newPkgDir, "dist", ".setup", name), spSources[i]);
  await assert.rejects(() => prepareAdapter(installAgentDir, "main", undefined, async () => newPkgDir), /Restore the previous adapter before changing Codex installations/);

  // Once the old generation is deleted (superseded by OpenClaw upgrade), discovery smoothly installs 2026.12.5.
  await rm(oldPkgDir, { recursive: true, force: true });
  await assert.rejects(() => prepareAdapter(installAgentDir, "main", undefined, async () => undefined), /Recorded @openclaw\/codex directory is missing.*auto-discovery failed/);
  const upgradedPlan = await prepareAdapter(installAgentDir, "main", undefined, async () => newPkgDir);
  await installAdapter(installAgentDir, upgradedPlan);
  const st = await adapterStatus(installAgentDir);
  assert.equal(st.installed, true);
  assert.equal(st.packageVersion, "2026.12.5");
  assert.equal((await installAdapter(installAgentDir, await prepareAdapter(installAgentDir, "main", undefined, async () => newPkgDir))).adapterChanged, false);
  await restoreAdapter(installAgentDir);
  assert.deepEqual(await Promise.all(spNames.map(name => readFile(join(newPkgDir, "dist", ".setup", name), "utf8"))), spSources);
});

test("2026.12.13 personal-persona layout relays shared persona, preserves personalPersonaInstructions, normalizes .turn, and propagates verbosity", async t => {
  const ppFixture = JSON.parse(await readFile(new URL("./fixtures/adapter-personal-persona.json", import.meta.url), "utf8"));
  const ppNames = Object.keys(ppFixture.bundles);
  const ppSources = Object.values(ppFixture.bundles);
  const compiled = await compilePrompt("STD BASE", "/workspace", undefined, {
    default: { text: "STD BASE", url: "https://example.test/prompt", revision: "rev-std", checkedAt: 10 },
    gpt62: { text: "GPT62 BASE", url: "https://example.test/prompt?runtime=codex-gpt-6.2", revision: "rev-62", checkedAt: 10 },
    gpt63: { text: "GPT63 BASE", url: "https://example.test/prompt?runtime=codex-gpt-6.3", revision: "rev-63", checkedAt: 10 },
    primaryFamily: "gpt-6.3",
  });
  const agentDir = await enroll(t, compiled.prompt, compiled.bundle);
  const patched = patchAdapterSources(ppSources, agentDir, "main");
  const globals = {
    unblockPromptCreateRequire: createRequire,
    joinPresentSections: (...parts) => parts.filter(part => part?.trim()).join("\n\n"),
    flattenCodexDynamicToolFunctions: specs => specs.flatMap(spec => spec.tools ?? [spec]),
    normalizeLowercaseStringOrEmpty: value => value?.toLowerCase() ?? "",
    asOptionalRecord: value => value && typeof value === "object" ? value : undefined,
    shouldIncludeAgentHarnessRuntimeContext: () => true,
    isMessageOnlyCodexSourceReply: () => false,
    isCodexRingZeroThread: (params, hostSystemAgentActive) => Boolean(params.ringZero || hostSystemAgentActive),
    readCodexConfigValue: (config, key) => config?.[key],
    buildCodexBaseInstructions: () => "UPSTREAM STOCK OPENCLAW BASE",
    usesManagedCollaboration: () => false,
    buildCodexDefaultCollaborationPolicy: () => "<collaboration_mode>COLLAB</collaboration_mode>",
    buildCodexRuntimeThreadConfigForRun: (_params, config) => config ?? {},
    resolveDirectOnlyToolNamespaces: () => [],
    resolveCodexThreadApprovalsReviewer: () => "user",
    codexThreadSandboxOrPermissions: () => ({ sandbox: "read-only" }),
    listToolPromptGuidance: () => [],
    listRegisteredPluginAgentPromptGuidance: () => [],
    buildCredentialSafetyPrompt: () => "NATIVE CREDENTIAL GUIDANCE",
    buildDelegationGuidanceSection: () => [],
    buildUiPresentationPrompt: () => undefined,
    resolveMainSessionDelegationMode: () => "off",
    resolveAgentWorkspaceMemoryRouting: () => ({ memoryToolNames: ["memory_search"], memoryToolRouted: true }),
    prepareAgentWorkspaceContext: async () => ({
      bootstrapFiles: [], contextFiles: [], promptContextFiles: [], memoryReferenceFiles: [], memoryToolRoutedBootstrapFiles: [],
      personaFiles: [{ path: "USER.md", content: "PERSONAL USER", personalUser: true }],
      instructionSnapshot: { files: ["AGENTS.md"], instructions: "NATIVE AGENTS" },
      sharedPersonaInstructions: "SHARED PERSONA", personalPersonaInstructions: "PERSONAL PERSONA",
      memoryRecallInstructions: "UPSTREAM MEMORY",
    }),
    renderCodexWorkspaceBootstrapPromptContext: () => "OPERATIONAL CONTEXT",
    renderCodexWorkspaceMemoryInstructions: ({ memoryRecallInstructions }) => memoryRecallInstructions,
    CODEX_NATIVE_PROJECT_DOC_BASENAMES: new Set(["agents.md"]),
    CODEX_BOOTSTRAP_CONTEXT_ORDER: new Map(),
    embeddedAgentLog: { warn: (...args) => { throw new Error(JSON.stringify(args)); } },
    compactCatalogForSkillRead: (trimmed, includeFull) => `COMPACT(${includeFull}): ${trimmed}`,
    withoutGatewayOnlySkillLocations: trimmed => trimmed,
  };
  const contexts = patched.map(source => {
    const ctx = vm.createContext({ ...globals });
    vm.runInContext(source.replace(/^import .*;\n/mu, "").replace("import.meta.url", '"file:///adapter.js"'), ctx);
    return ctx;
  });
  const owner = name => contexts.find(ctx => typeof ctx[name] === "function");

  const config = {
    agents: { list: [{ id: "main", model: { primary: "openai/gpt-6.3-astra" } }] },
    plugins: { entries: { "unblock-codex-prompt": { enabled: true, config: { frozenContext: true } } } },
  };
  const authoredOpts = {
    config: { model_instructions_file: "/agent/codex-home/unblock-codex-prompt.md" },
    nativeConfig: { config: { model_instructions_file: "/agent/codex-home/unblock-codex-prompt.md" }, origins: {} },
    preparedRuntimePrompt: { modelProfile: { resolved: { common: { behavior: { chat: { defaults: { generation: { verbosity: "low" } } } } } } } },
    cwd: "/project",
    appServer: { start: {}, approvalPolicy: "never" },
  };

  // Full run: relays shared persona & skills, preserves personalPersonaInstructions & sessionProjectGuidance, propagates model_verbosity.
  const params = {
    agentId: "main", modelId: "openai/gpt-6.3-astra", extraSystemPrompt: "ROUTING", config,
    prepareSessionProjectGuidance: async () => "PROJECT GUIDANCE",
  };
  const ws = await owner("buildCodexWorkspaceBootstrapContext").buildCodexWorkspaceBootstrapContext({
    params, resolvedWorkspace: "/workspace", executionWorkspace: "/project", effectiveWorkspace: "/project",
    sessionAgentId: "main", tools: [{ name: "session_project" }, { name: "skills_read" }],
  });
  assert.equal(ws.sharedPersonaInstructions, undefined);
  assert.equal(ws.memoryInstructions, undefined);
  assert.equal(ws.personalPersonaInstructions, "PERSONAL PERSONA");
  assert.equal(ws.sessionProjectGuidance, "PROJECT GUIDANCE");
  assert.equal(owner("buildCodexParentLocalInstructions").buildCodexParentLocalInstructions(params, ws.personalPersonaInstructions), "PERSONAL PERSONA");
  assert.equal(owner("renderCodexSkillsInstructions").renderCodexSkillsInstructions({ attempt: params, skillsPrompt: "SKILL LIST", dynamicTools: [{ name: "skills_read" }] }), undefined);
  const cfg = owner("buildCodexThreadConfiguration").buildCodexThreadConfiguration(params, authoredOpts);
  assert.equal(cfg.config.model_verbosity, "low");
  assert.match(cfg.baseInstructions, /^GPT63 BASE\n\n## Memory reference\n/);
  assert.match(cfg.developerInstructions, /COMPACT\(true\): SKILL LIST/);
  assert.match(cfg.developerInstructions, /SHARED PERSONA/);
  assert.match(cfg.developerInstructions, /ROUTING/);
  const placed = owner("placeCodexBaseInstructions").placeCodexBaseInstructions(params, authoredOpts, cfg.developerInstructions, { baseInstructions: "" });
  assert.match(placed.baseInstructions, /^GPT63 BASE\n\n## Memory reference\n/);
  assert.doesNotMatch(placed.developerInstructions, /UPSTREAM STOCK OPENCLAW BASE/);

  // Lightweight run clears personalPersonaInstructions and sessionProjectGuidance too.
  const lightWs = await owner("buildCodexWorkspaceBootstrapContext").buildCodexWorkspaceBootstrapContext({
    params: { ...params, bootstrapContextMode: "lightweight" }, resolvedWorkspace: "/workspace",
    executionWorkspace: "/project", effectiveWorkspace: "/project", sessionAgentId: "main", tools: [{ name: "session_project" }],
  });
  assert.equal(lightWs.personalPersonaInstructions, undefined);
  assert.equal(lightWs.sessionProjectGuidance, undefined);

  // Split .turn normalization still applies on 2026.12.13.
  const turnBlock = "You are in a Slack channel. Be a good group participant: mostly lurk and follow the conversation; reply only when directly addressed or you can add clear value. Emoji reactions are welcome when available. Reply NO_REPLY.";
  const split = owner("splitCodexExtraSystemPrompt").splitCodexExtraSystemPrompt({
    ...params,
    extraSystemPrompt: `PERSISTENT\n\n${turnBlock}`,
    extraSystemPromptTurnContext: { start: 12, text: turnBlock },
  });
  assert.equal(split.persistent, "PERSISTENT");
  assert.equal(split.turn, "You are in a Slack channel. Reply NO_REPLY.");

  // Hash-change fail-closed guards cover changed 2026.12.13 functions.
  for (const name of ["buildDeveloperInstructions", "prepareCodexAttemptContext", "buildCodexParentLocalInstructions", "buildCodexThreadConfiguration", "refreshCodexThreadInstructions"]) {
    const mutated = ppSources.map(s => s.replace(`function ${name}(`, `function ${name}(/* changed */`));
    assert.throws(() => patchAdapterSources(mutated, agentDir, "main"), /Unsupported Codex context assembly/);
  }
  for (const name of ["buildTurnStartParams", "buildCodexTemporalAdditionalContext", "resumeExistingCodexThread"]) {
    const mutated = ppSources.map(s => s.replace(`function ${name}(`, `function ${name}(/* changed */`));
    assert.throws(() => patchAdapterSources(mutated, agentDir, "main"), /Unsupported Codex operational context/);
  }

  // Full install, idempotence, and byte-exact restore on 2026.12.13 package layout.
  const root = await mkdtemp(join(await realpath(tmpdir()), "adapter-2026-12-13-"));
  t.after(() => rm(root, { recursive: true }));
  const pkgDir = join(root, "codex");
  const installAgentDir = join(root, "agent");
  await mkdir(join(installAgentDir, "codex-home"), { recursive: true });
  await mkdir(join(pkgDir, "dist", ".setup"), { recursive: true });
  await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name: "@openclaw/codex", version: "2026.12.13" }));
  for (const [i, name] of ppNames.entries()) await writeFile(join(pkgDir, "dist", ".setup", name), ppSources[i]);
  const plan = await prepareAdapter(installAgentDir, "main", pkgDir);
  await installAdapter(installAgentDir, plan);
  const st = await adapterStatus(installAgentDir);
  assert.equal(st.installed, true);
  assert.equal(st.packageVersion, "2026.12.13");
  assert.equal(st.bridgeCurrent, true);
  assert.equal((await installAdapter(installAgentDir, await prepareAdapter(installAgentDir, "main", undefined))).adapterChanged, false);
  await restoreAdapter(installAgentDir);
  assert.deepEqual(await Promise.all(ppNames.map(name => readFile(join(pkgDir, "dist", ".setup", name), "utf8"))), ppSources);
});
