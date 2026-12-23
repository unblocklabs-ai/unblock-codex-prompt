import { listAgentIds, resolveAgentDir, resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/agent-runtime";
import { definePluginEntry, type OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { parseConfig, PLUGIN_ID } from "./config.js";
import { promptStatus, readEnrollment, restorePrompt, syncPrompt, refreshSharedPrompt, type Enrollment, type ManagedRuntime } from "./manager.js";
import { adapterStatus, applyAdapterRestore, codexAdapterOwnership, discoverCodexPluginDir, installAdapter, planAdapterRestore, prepareAdapter } from "./adapter.js";
import { applyClaudeRestore, claudeAdapterStatus, planClaudeRestore } from "./claude-adapter.js";
import { bootstrapMaxChars, buildClaudeSystemPrompt, bootstrapTotalMaxChars, includeBootstrap } from "./claude-prompt.js";
import { fetchAndCompile } from "./compiler.js";
import { managedTargetAgent } from "./managed-target.js";
import { readClaudeManagedContext, readCodexBaseInstructions, readFrozenPolicy, readOpenClawManagedPolicy } from "./runtime.js";
import { configuredCodexModelSlugs, detectConfiguredRuntimes, isOpenClawEmbeddedTurn, runtimePolicyResolver } from "./runtimes.js";
import { policyFetchers } from "./remote.js";
import { parseClaudePolicy, parseOpenClawPolicy, parseStoredPolicy, readOptional } from "./manager.js";
import { configuredCodexModelFamily, parseCodexModelFamily } from "./model-family.js";
import { isAbsolute, join } from "node:path";
import { CATALOG_REFRESH_MS, catalogStatus, extractCodexAppServerHints, refreshCatalog, restoreCatalog, startCatalogRefresh } from "./catalog.js";
import { codexSkillsStatus, refreshCodexSkills, removeCodexSkills } from "./skills.js";
import { refreshFailure } from "./refresh-error.js";
import { assertDedicatedCodexHome, configuredCodexHome } from "./codex-home.js";

type Target = Awaited<ReturnType<typeof resolveTarget>>;
const codexEnrolled = (enrollment: Enrollment | null) => enrollment?.runtimes.includes("codex") === true;

/** Revision metadata of each runtime's stored policy; never the policy text. */
function claudePolicyReceipt(bundle: unknown) {
  if (!bundle || typeof bundle !== "object" || !("claudePolicy" in bundle)) return null;
  try { const { url, revision, checkedAt } = parseClaudePolicy(bundle.claudePolicy); return { url, revision, checkedAt }; }
  catch { return null; }
}

function openclawPolicyReceipt(bundle: unknown) {
  if (!bundle || typeof bundle !== "object" || !("openclawPolicy" in bundle)) return null;
  try { const { url, revision, checkedAt } = parseOpenClawPolicy(bundle.openclawPolicy); return { url, revision, checkedAt }; }
  catch { return null; }
}

function codexPoliciesReceipt(bundle: unknown) {
  if (!bundle || typeof bundle !== "object") return null;
  const parse = (key: string, label: string) => {
    if (!(key in bundle)) return null;
    try { const { url, revision, checkedAt } = parseStoredPolicy((bundle as Record<string, unknown>)[key], label); return { url, revision, checkedAt }; }
    catch { return null; }
  };
  const standard = parse("codexDefaultPolicy", "Codex default policy");
  const gpt62 = parse("codexGpt62Policy", "Codex GPT-6.2 policy");
  const gpt63 = parse("codexGpt63Policy", "Codex GPT-6.3 policy");
  if (!standard && !gpt62 && !gpt63) return null;
  const primaryFamily = parseCodexModelFamily("codexPrimaryFamily" in bundle ? bundle.codexPrimaryFamily : undefined);
  return { primaryFamily, ...standard ? { default: standard } : {}, ...gpt62 ? { "gpt-6.2": gpt62 } : {}, ...gpt63 ? { "gpt-6.3": gpt63 } : {} };
}

function catalogRefreshOptions(target: Target, resolve: ReturnType<typeof runtimePolicyResolver>) {
  return {
    ...extractCodexAppServerHints(target.config),
    requiredModels: configuredCodexModelSlugs(target.config, target.settings.agentId, resolve),
  };
}

async function reconcileDisabledCatalog(agentDir: string) {
  const current = await catalogStatus(agentDir);
  if (!current.enabled && !current.pointerMatches) return undefined;
  await restoreCatalog(agentDir);
  return { restored: true, restartRequired: current.pointerMatches };
}

async function refresh(target: Target, automatic = false, resolve?: ReturnType<typeof runtimePolicyResolver>) {
  const failures: unknown[] = [];
  const enrollment = await readEnrollment(target.agentDir);
  const codex = enrollment?.active && codexEnrolled(enrollment);
  if (codex) resolveCodexHome(target, enrollment);
  let catalog;
  let prompt;
  let skills;
  // Attempt each owned component independently, sequentially because they share the enrollment lock.
  if (codex && target.settings.suppressExplicitDelegationPrompt) {
    try { catalog = await refreshCatalog(target.agentDir, { automatic, ...catalogRefreshOptions(target, resolve) }); } catch (error) { failures.push(refreshFailure("catalog", error)); }
  } else if (codex) {
    try { catalog = await reconcileDisabledCatalog(target.agentDir); } catch (error) { failures.push(refreshFailure("catalog", error)); }
  }
  const primaryFamily = configuredCodexModelFamily(target.config, target.settings.agentId);
  try { prompt = await refreshSharedPrompt(target.agentDir, policyFetchers(target.settings.promptUrl), Date.now(), { primaryFamily }); } catch (error) { failures.push(refreshFailure("shared prompt", error)); }
  if (codex) {
    try { skills = await refreshCodexSkills(target.agentDir, target.settings.disabledCodexSkills); } catch (error) { failures.push(refreshFailure("skills", error)); }
  }
  if (failures.length) throw new AggregateError(failures, "Refresh incomplete; failed components retain their installed data");
  return { catalog, prompt, skills };
}

/** Validate the actual stdio home; an active enrollment cannot silently change homes. */
function resolveCodexHome(target: Target, enrollment: Enrollment | null) {
  const codexHome = configuredCodexHome(target.config);
  if (codexHome) {
    if (listAgentIds(target.config).length !== 1) throw new Error("User-scoped Codex requires a Gateway configured for only the managed agent");
    assertDedicatedCodexHome(codexHome, target.agentDir);
  }
  if (enrollment?.active && codexEnrolled(enrollment) && enrollment.codexHome !== codexHome) {
    throw new Error("Codex home changed; restore the previous enrollment before syncing");
  }
  return codexHome;
}

async function resolveTarget(config: OpenClawConfig) {
  const settings = parseConfig(config.plugins?.entries?.[PLUGIN_ID]?.config);
  if (!listAgentIds(config).includes(settings.agentId)) throw new Error(`Unknown OpenClaw agent: ${settings.agentId}`);
  const agentDir = resolveAgentDir(config, settings.agentId);
  // Codex app-server settings are validated by sync once it selects Codex, and reported by
  // status; restore and Claude-only management never depend on them.
  return { agentDir, settings, config, workspaceDir: resolveAgentWorkspaceDir(config, settings.agentId) };
}

/**
 * Why OpenClaw would not register the Claude prompt hook, if it would not. OpenClaw (2026.10.6 and
 * 2026.10.9) blocks before_prompt_build when `hooks.allowPromptInjection` is false, and registers
 * it for a non-bundled plugin only with `hooks.allowConversationAccess: true`.
 */
function promptHookProblem(config: OpenClawConfig | undefined) {
  // Inspection and metadata-only registration may not supply a config.
  const raw: unknown = (config?.plugins?.entries?.[PLUGIN_ID] as Record<string, unknown> | undefined)?.hooks;
  const hooks = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  if (hooks.allowPromptInjection === false) {
    return `plugins.entries.${PLUGIN_ID}.hooks.allowPromptInjection is false, which blocks the before_prompt_build hook; remove it or set it to true`;
  }
  if (hooks.allowConversationAccess !== true) {
    return `OpenClaw registers the before_prompt_build hook only with plugins.entries.${PLUGIN_ID}.hooks.allowConversationAccess: true`;
  }
  return undefined;
}

function errorMessage(error: unknown) { return error instanceof Error ? error.message : "Invalid frozen state"; }

async function status(config: OpenClawConfig) {
  const target = await resolveTarget(config);
  const enrollment = await readEnrollment(target.agentDir);
  const runtimes = enrollment?.runtimes ?? [];
  const adapter = await adapterStatus(target.agentDir);
  let error: string | undefined;
  let codexReady = false;
  let codexConfigError: string | undefined;
  if (runtimes.includes("codex")) try { resolveCodexHome(target, enrollment); } catch (cause) { codexConfigError = errorMessage(cause); }
  const disk = await promptStatus({ ...target, prompt: "" }, { skipCodexConfig: !!codexConfigError });
  if (runtimes.includes("codex") && !codexConfigError) {
    try {
      const baseOk = readFrozenPolicy(target.agentDir, config) !== null && readCodexBaseInstructions(target.agentDir, config) !== null;
      const staleBridge = adapter.installed && (!("bridgeCurrent" in adapter) || adapter.bridgeCurrent !== true);
      if (staleBridge) error = "Installed Codex bridge differs from this plugin; run openclaw codex-prompt sync";
      codexReady = disk.enrolled && baseOk && adapter.installed && !staleBridge;
    } catch (cause) {
      error = errorMessage(cause);
    }
  }
  // A 0.4 install patched OpenClaw core for Claude; any receipt it left is reported. An unreadable
  // receipt is reported too, and counts as a possible leftover until sync or restore resolves it.
  const legacyClaudeCore = await claudeAdapterStatus(target.agentDir)
    .catch(cause => ({ installed: false, leftover: true, state: "invalid" as const, error: errorMessage(cause) }));
  let claude;
  if (runtimes.includes("claude-cli")) {
    let managed = false;
    let claudeError: string | undefined;
    try { managed = disk.enrolled && readClaudeManagedContext(target.agentDir) !== null; } catch (cause) { claudeError = errorMessage(cause); }
    const hookProblem = promptHookProblem(config);
    claude = { ready: managed && !hookProblem && !legacyClaudeCore.leftover, promptHook: hookProblem ?? "granted", error: claudeError };
  }
  let openclaw;
  if (runtimes.includes("openclaw")) {
    let managed = false;
    let openclawError: string | undefined;
    try { managed = disk.enrolled && readOpenClawManagedPolicy(target.agentDir) !== null; } catch (cause) { openclawError = errorMessage(cause); }
    const hookProblem = promptHookProblem(config);
    openclaw = { ready: managed && !hookProblem, promptHook: hookProblem ?? "granted", error: openclawError };
  }
  const ready = disk.enrolled && runtimes.length > 0 && (!runtimes.includes("codex") || codexReady) && (!claude || claude.ready) && (!openclaw || openclaw.ready);
  // Status inspects installed instructions without fetching or rebuilding them.
  const bundle = await readOptional(join(target.agentDir, "codex-home", ".unblock-codex-prompt-bundle.json"));
  let receipt: unknown = null;
  if (bundle) try { receipt = JSON.parse(bundle); } catch { receipt = null; }
  const remotePrompt = receipt && typeof receipt === "object" && "remotePrompt" in receipt ? receipt.remotePrompt : null;
  const codexPolicies = runtimes.includes("codex") ? codexPoliciesReceipt(receipt) : null;
  const claudePolicy = runtimes.includes("claude-cli") ? claudePolicyReceipt(receipt) : null;
  const openclawPolicy = runtimes.includes("openclaw") ? openclawPolicyReceipt(receipt) : null;
  const configuredCodexFamily = runtimes.includes("codex") ? configuredCodexModelFamily(config, target.settings.agentId) : undefined;
  return { ...disk, frozen: true, ready, adapter, error, ...codexConfigError ? { codexConfigError } : {}, ...claude ? { claude } : {}, ...openclaw ? { openclaw } : {},
    ...legacyClaudeCore.state !== "absent" ? { legacyClaudeCore } : {}, configuredPromptUrl: target.settings.promptUrl,
    ...configuredCodexFamily ? { configuredCodexFamily } : {}, remotePrompt,
    ...codexPolicies ? { codexPolicies } : {}, ...runtimes.includes("claude-cli") ? { claudePolicy } : {}, ...runtimes.includes("openclaw") ? { openclawPolicy } : {} };
}

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "Unblock Codex Prompt",
  description: "Explicitly compile a frozen fleet prompt with a guarded Codex bridge and Claude CLI / OpenClaw prompt hooks.",
  register(api) {
    let stopCatalogRefresh: (() => Promise<void>) | undefined;
    // Registration/import stays read-only, including plugin inspection and CLI discovery.
    api.registerService({
      id: PLUGIN_ID,
      reload: { configPrefixes: [`plugins.entries.${PLUGIN_ID}.config`] },
      async start(ctx) {
        const result = await status(ctx.config);
        ctx.logger.info(`${PLUGIN_ID}: ${JSON.stringify(result)}`);
        const target = await resolveTarget(ctx.config);
        const codex = result.runtimes.includes("codex") && !result.codexConfigError;
        if (result.enrolled && codex) {
          // Remote Codex plugins can add skills at any time; reconcile before app-servers start.
          try { ctx.logger.info(`${PLUGIN_ID}: codex skills ${JSON.stringify(await refreshCodexSkills(target.agentDir, target.settings.disabledCodexSkills))}`); }
          catch (error) { ctx.logger.error(`${PLUGIN_ID}: codex skills not applied: ${error instanceof Error ? error.message : String(error)}`); }
          if (!target.settings.suppressExplicitDelegationPrompt) {
            try {
              const restored = await reconcileDisabledCatalog(target.agentDir);
              if (restored) ctx.logger.info(`${PLUGIN_ID}: codex catalog restored ${JSON.stringify(restored)}`);
            } catch (error) {
              ctx.logger.error(`${PLUGIN_ID}: codex catalog not restored: ${refreshFailure("catalog", error).message}`);
            }
          }
        }
        if (result.enrolled && result.codexConfigError) {
          ctx.logger.error(`${PLUGIN_ID}: Codex management is not effective: ${result.codexConfigError}`);
        } else if (result.enrolled && codex && !result.ready && result.error) {
          ctx.logger.error(`${PLUGIN_ID}: Codex management is not ready: ${result.error}`);
        }
        if (result.legacyClaudeCore?.state === "invalid") {
          ctx.logger.error(`${PLUGIN_ID}: the 0.4 Claude CLI core receipt is unreadable (${"error" in result.legacyClaudeCore ? result.legacyClaudeCore.error : "invalid"}); inspect it, then run openclaw codex-prompt sync or restore`);
        } else if (result.legacyClaudeCore?.leftover) {
          ctx.logger.error(`${PLUGIN_ID}: OpenClaw core still holds the 0.4 Claude CLI patch; run openclaw codex-prompt sync (or restore), then restart the Gateway`);
        }
        if (result.enrolled && result.claude && !result.claude.ready) {
          if (result.claude.promptHook !== "granted") {
            ctx.logger.error(`${PLUGIN_ID}: the Claude CLI prompt hook is not registered (${result.claude.promptHook}); the target agent's Claude runs use OpenClaw's prompt. Restore the grant, or run openclaw codex-prompt restore`);
          } else if (result.claude.error) {
            ctx.logger.error(`${PLUGIN_ID}: Claude CLI managed state is invalid (${result.claude.error}); the target agent's Claude runs use OpenClaw's prompt until openclaw codex-prompt sync`);
          }
        }
        if (result.enrolled && result.openclaw && !result.openclaw.ready) {
          if (result.openclaw.promptHook !== "granted") {
            ctx.logger.error(`${PLUGIN_ID}: the OpenClaw prompt hook is not registered (${result.openclaw.promptHook}); the target agent's OpenClaw runs use OpenClaw's prompt without fleet policy. Restore the grant, or run openclaw codex-prompt restore`);
          } else if (result.openclaw.error) {
            ctx.logger.error(`${PLUGIN_ID}: OpenClaw managed state is invalid (${result.openclaw.error}); the target agent's OpenClaw runs use OpenClaw's prompt without fleet policy until openclaw codex-prompt sync`);
          }
        }
        if (result.enrolled && !result.codexConfigError) {
          const catalog = codex ? await catalogStatus(target.agentDir) : undefined;
          // The oldest check among the enrolled runtimes' policies decides when the next refresh is due.
          const remote = result.remotePrompt;
          const codexChecked = remote && typeof remote === "object" && "checkedAt" in remote && typeof remote.checkedAt === "number" ? remote.checkedAt : 0;
          const codexDefaultChecked = result.codexPolicies?.default?.checkedAt ?? 0;
          const codexGpt62Checked = result.codexPolicies?.["gpt-6.2"]?.checkedAt ?? 0;
          const codexGpt63Checked = result.codexPolicies?.["gpt-6.3"]?.checkedAt ?? 0;
          const claudeChecked = result.claudePolicy?.checkedAt ?? 0;
          const openclawChecked = result.openclawPolicy?.checkedAt ?? 0;
          const checkedAt = Math.min(...[
            codex ? Math.min(codexChecked, codexDefaultChecked, codexGpt62Checked, codexGpt63Checked) : Infinity,
            result.claudePolicy !== undefined ? claudeChecked : Infinity,
            result.openclawPolicy !== undefined ? openclawChecked : Infinity,
          ]);
          const nextAt = Math.min(codex && target.settings.suppressExplicitDelegationPrompt ? catalog?.nextRefreshAt ?? 0 : Infinity,
            checkedAt ? checkedAt + CATALOG_REFRESH_MS : 0,
            Date.now() + CATALOG_REFRESH_MS);
          stopCatalogRefresh = startCatalogRefresh(async () => {
            const refreshed = await refresh(target, true, runtimePolicyResolver(api));
            ctx.logger.info(`${PLUGIN_ID}: daily refresh ${JSON.stringify(refreshed)}`);
            if (refreshed.prompt && "codexGpt63Skipped" in refreshed.prompt && refreshed.prompt.codexGpt63Skipped) {
              ctx.logger.warn(`${PLUGIN_ID}: codex-gpt-6.3 policy refresh skipped (Worker does not serve runtime=codex-gpt-6.3 yet); deploy the fleet-prompt Worker`);
            }
          }, nextAt, (error, retryAt) => {
            const details = error instanceof AggregateError ? error.errors.map(failure => failure.message).join("; ") : "refresh failed";
            ctx.logger.error(`${PLUGIN_ID}: daily refresh incomplete: ${details}; failed components retain installed data; retry at ${new Date(retryAt).toISOString()} (in one hour)`);
          });
          ctx.logger.info(`${PLUGIN_ID}: daily prompt/catalog refresh scheduled`);
        }
      },
      async stop() { await stopCatalogRefresh?.(); stopCatalogRefresh = undefined; },
    });

    // Managed prompt hook:
    // - Claude CLI runs: returns the complete `systemPrompt` built from the verified enrollment
    //   and live workspace files, replacing OpenClaw's prompt.
    // - OpenClaw embedded-harness runs: returns `prependSystemContext` with the verified OpenClaw
    //   fleet policy so OpenClaw's native dynamic sections (Code Mode schemas, Slack Delivery
    //   Format, extraSystemPrompt, skills/whisperer) stay intact.
    // Other agents, Codex/other external runtimes, and paused or unenrolled state return nothing.
    // Invalid or tampered state is logged (never prompt text) and returns nothing.
    if (!promptHookProblem(api.config)) {
      const reportedSkips = new Set<string>();
      // OpenClaw keeps the first systemPrompt in priority order (higher first) and prepends
      // prependSystemContext in priority order: run ahead of other plugins.
      // Never touch api.runtime during register() — cli-metadata registration forbids it.
      api.on("before_prompt_build", async (_event, ctx) => {
        const config = api.config;
        const agentId = managedTargetAgent(config);
        if (agentId === undefined || ctx.agentId !== agentId) return;
        if (typeof ctx.modelProviderId === "string" && ctx.modelProviderId.trim().toLowerCase() === "claude-cli") {
          try {
            const managed = readClaudeManagedContext(resolveAgentDir(config, agentId));
            if (!managed) return;
            const workspace = typeof ctx.workspaceDir === "string" && isAbsolute(ctx.workspaceDir) ? ctx.workspaceDir : resolveAgentWorkspaceDir(config, agentId);
            const { systemPrompt, skipped } = await buildClaudeSystemPrompt(managed, workspace, bootstrapMaxChars(config, agentId),
              { totalMaxChars: bootstrapTotalMaxChars(config, agentId), includeBootstrap: includeBootstrap(ctx) });
            for (const { path, reason } of skipped) {
              if (reportedSkips.has(`${path}\0${reason}`)) continue;
              reportedSkips.add(`${path}\0${reason}`);
              api.logger.warn(`${PLUGIN_ID}: ${path} is left out of the Claude CLI prompt: ${reason}`);
            }
            return { systemPrompt };
          } catch (error) {
            api.logger.error(`${PLUGIN_ID}: Claude CLI run for agent ${agentId} uses OpenClaw's prompt: ${errorMessage(error)}`);
            return;
          }
        }
        if (!isOpenClawEmbeddedTurn(config, agentId, ctx.modelProviderId, ctx.modelId, runtimePolicyResolver(api))) return;
        try {
          const policy = readOpenClawManagedPolicy(resolveAgentDir(config, agentId));
          if (!policy) return;
          return { prependSystemContext: policy };
        } catch (error) {
          api.logger.error(`${PLUGIN_ID}: OpenClaw run for agent ${agentId} uses OpenClaw's prompt without fleet policy: ${errorMessage(error)}`);
          return;
        }
      }, { priority: 1000 });
    }

    api.registerCli(({ program, config }) => {
      const root = program.command("codex-prompt").description("Manage this agent's fleet prompt for Codex, Claude CLI, and OpenClaw (JSON output)");
      root.command("status").description("Inspect disk state without writing or claiming live adoption")
        .action(async () => {
          const target = await resolveTarget(config);
          const result = await status(config);
          const codex = result.runtimes.includes("codex") && !result.codexConfigError;
          console.log(JSON.stringify({ ...result, ...codex ? { catalog: await catalogStatus(target.agentDir),
            codexSkills: await codexSkillsStatus(target.agentDir, target.settings.disabledCodexSkills) } : {} }, null, 2));
        });
      root.command("refresh-catalog").description("Fetch fresh provider metadata and repair the managed instruction catalog")
        .action(async () => {
          const target = await resolveTarget(config);
          if (!target.settings.suppressExplicitDelegationPrompt) throw new Error("Enable suppressExplicitDelegationPrompt before refreshing the catalog");
          const enrollment = await readEnrollment(target.agentDir);
          if (!enrollment?.active || !codexEnrolled(enrollment)) throw new Error("The model catalog applies only to active Codex enrollment");
          resolveCodexHome(target, enrollment);
          console.log(JSON.stringify(await refreshCatalog(target.agentDir, catalogRefreshOptions(target, runtimePolicyResolver(api))), null, 2));
        });
      root.command("refresh").description("Refresh remote prompt, enabled catalog and codex skills without rereading frozen agent context")
        .action(async () => console.log(JSON.stringify(await refresh(await resolveTarget(config), false, runtimePolicyResolver(api)), null, 2)));
      const sync = root.command("sync").description("Explicitly refresh the prompt snapshot, install the reviewed Codex adapter and enable Claude CLI / OpenClaw prompts for configured runtimes")
        .option("--adopt", "Take ownership of an existing custom prompt pointer")
        .option("--codex-plugin-dir <path>", "Verified official Codex package directory (auto-discovered via openclaw plugins inspect codex when omitted)")
        .option("--openclaw", "Enroll OpenClaw's native embedded agent harness (prependSystemContext)");
      sync.action(async () => {
        const target = await resolveTarget(config);
        const options = sync.opts<{ adopt?: boolean; codexPluginDir?: string; openclaw?: boolean }>();
        const enrollment = await readEnrollment(target.agentDir);
        const enrolled = enrollment?.active ? enrollment.runtimes : [];
        const detection = detectConfiguredRuntimes(config, target.settings.agentId, runtimePolicyResolver(api));
        // Configured policy and explicit flags propose components; active enrollment keeps them.
        const codex = detection.runtimes.has("codex") || options.codexPluginDir !== undefined || enrolled.includes("codex");
        const claude = detection.runtimes.has("claude-cli") || enrolled.includes("claude-cli");
        const openclaw = detection.runtimes.has("openclaw") || options.openclaw === true || enrolled.includes("openclaw");
        // A receipt retained by restore is rollback evidence, not ownership. Bytes this plugin
        // still holds (an interrupted restore) are never re-enrolled implicitly or orphaned.
        if (!codex && await codexAdapterOwnership(target.agentDir) === "patched") {
          throw new Error("The Codex adapter is still patched but Codex is neither enrolled nor configured; run openclaw codex-prompt restore to finish removing it");
        }
        if (!codex && !claude && !openclaw) {
          throw new Error(`No managed runtime detected for agent ${target.settings.agentId} (policy resolver ${detection.resolver}); configure a claude-cli or openclaw runtime, pass --openclaw, or pass --codex-plugin-dir for Codex`);
        }
        if (openclaw && detection.resolver === "unavailable") {
          throw new Error("OpenClaw harness management requires OpenClaw >=2026.10.6 policy resolver");
        }
        const hookProblem = (claude || openclaw) ? promptHookProblem(config) : undefined;
        if (hookProblem) throw new Error(`${claude && openclaw ? "Claude CLI and OpenClaw harness" : claude ? "Claude CLI" : "OpenClaw harness"} management needs its prompt hook: ${hookProblem}`);
        // Validate every adapter before writing any prompt state.
        let codexPlan;
        let codexHome: string | undefined;
        if (codex) {
          codexHome = resolveCodexHome(target, enrollment);
          codexPlan = await prepareAdapter(target.agentDir, target.settings.agentId, options.codexPluginDir, discoverCodexPluginDir);
        }
        // A 0.4 install patched OpenClaw core for Claude. Its restore is validated (files and
        // backups) here, before any write, and applied with this sync.
        let legacyClaude;
        try { legacyClaude = await planClaudeRestore(target.agentDir); }
        catch (error) { throw new Error(`Cannot remove the 0.4 Claude CLI core patch: ${errorMessage(error)}`); }
        // Every enrolled runtime's policy is fetched before anything is written: Codex fetches both
        // standard (no `runtime`) and GPT-6.2 (`runtime=codex-gpt-6.2`); Claude fetches `runtime=claude`;
        // OpenClaw fetches `runtime=openclaw`. Non-Codex never reads Codex artifacts.
        const primaryFamily = configuredCodexModelFamily(config, target.settings.agentId);
        const { compiled, remote, codexPolicies, claudePolicy, openclawPolicy } = await fetchAndCompile({ codex, claude, openclaw, promptUrl: target.settings.promptUrl, workspaceDir: target.workspaceDir, primaryFamily });
        const runtimes: ManagedRuntime[] = [...codex ? ["codex" as const] : [], ...claude ? ["claude-cli" as const] : [], ...openclaw ? ["openclaw" as const] : []];
        const result = await syncPrompt({ ...target, ...compiled, ...codexHome ? { codexHome } : {} }, { adopt: options.adopt === true, runtimes, expectedRuntimes: enrolled });
        const adapter = codexPlan ? await installAdapter(target.agentDir, codexPlan) : undefined;
        const legacyClaudeCoreRestored = legacyClaude.files.length ? await applyClaudeRestore(legacyClaude) : undefined;
        const catalog = codex
          ? (target.settings.suppressExplicitDelegationPrompt
            ? await refreshCatalog(target.agentDir, catalogRefreshOptions(target, runtimePolicyResolver(api)))
            : await reconcileDisabledCatalog(target.agentDir))
          : undefined;
        const codexSkills = codex ? await refreshCodexSkills(target.agentDir, target.settings.disabledCodexSkills) : undefined;
        const activation = legacyClaudeCoreRestored
          ? `${result.activation} The 0.4 Claude CLI patch was removed from OpenClaw core: restart the Gateway to reload the restored core.`
          : result.activation;
        console.log(JSON.stringify({ ...result, activation, adapter, detection: { resolver: detection.resolver, models: detection.detections },
          ...remote ? { remotePrompt: remote } : {}, ...codexPolicies ? { codexPolicies } : {}, ...claudePolicy ? { claudePolicy } : {}, ...openclawPolicy ? { openclawPolicy } : {}, catalog, codexSkills,
          ...legacyClaudeCoreRestored ? { legacyClaudeCoreRestored, restartRequired: true } : {} }, null, 2));
      });
      root.command("restore").description("Restore owned prompt components; pause automatic management and retain files")
        .action(async () => {
          const target = await resolveTarget(config);
          const enrollment = await readEnrollment(target.agentDir);
          // Each plan validates its files and backups before any write, and is empty unless this
          // plugin's bytes are still installed: a receipt left by an earlier restore or superseded
          // by an update never blocks restoring the other runtime.
          const codexPlan = await planAdapterRestore(target.agentDir);
          const claudePlan = await planClaudeRestore(target.agentDir);
          if (!enrollment && !codexPlan.files.length && !claudePlan.files.length) throw new Error("This agent has no prompt enrollment to restore");
          // Pause enrollment (validating the prompt pointer) before changing anything else, so a
          // refusal leaves every component unchanged and no run sees a half-restored bridge.
          const prompt = enrollment ? await restorePrompt({ ...target, prompt: "" }) : { restored: false };
          if (codexEnrolled(enrollment)) {
            await restoreCatalog(target.agentDir);
            await removeCodexSkills(target.agentDir);
          }
          const codexAdapter = await applyAdapterRestore(codexPlan);
          const legacyClaudeCore = await applyClaudeRestore(claudePlan);
          const restoreActivation = legacyClaudeCore.restartRequired
            ? "The 0.4 Claude CLI patch was removed from OpenClaw core: restart the Gateway to reload the restored core."
            : enrollment?.runtimes.includes("claude-cli") && enrollment?.runtimes.includes("openclaw")
              ? "The target agent's next Claude CLI and OpenClaw turns use OpenClaw's prompt."
              : enrollment?.runtimes.includes("claude-cli")
                ? "The target agent's next Claude CLI turn uses OpenClaw's prompt."
                : enrollment?.runtimes.includes("openclaw")
                  ? "The target agent's next OpenClaw turn uses OpenClaw's prompt without the fleet policy."
                  : undefined;
          console.log(JSON.stringify({ ...prompt, ...codexAdapter.ownership !== "none" ? { codexAdapter } : {}, ...legacyClaudeCore.ownership !== "none" ? { legacyClaudeCore } : {},
            ...restoreActivation ? { activation: restoreActivation } : {} }, null, 2));
        });
    }, { descriptors: [{ name: "codex-prompt", description: "Manage an agent-scoped fleet prompt for Codex, Claude CLI, and OpenClaw", hasSubcommands: true }] });
  },
});
