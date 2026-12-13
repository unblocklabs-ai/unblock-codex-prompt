import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { agentCodexHome, assertDedicatedCodexHome } from "./codex-home.js";
import { parseCodexModelFamily, type CodexModelFamily } from "./model-family.js";
import { readPromptPointer, setPromptPointer } from "./toml.js";

export const RUNTIMES = ["codex", "claude-cli", "openclaw"] as const;
export const WORKER_RUNTIME_HINT = "deploy the fleet-prompt Worker with runtime support first";
export type ManagedRuntime = typeof RUNTIMES[number];
/** previousPointer is Codex's original model_instructions_file; unused by non-Codex enrollment. */
export type Enrollment = { active: boolean; previousPointer: string | null; runtimes: ManagedRuntime[]; codexHome?: string };
/** A fetched fleet policy and its provenance. Metadata (never `text`) is safe to report. */
export type PolicyReceipt = { url: string; revision: string; checkedAt: number };
export type StoredPolicy = PolicyReceipt & { text: string };
export type ClaudePolicy = StoredPolicy;
/**
 * `policy` stays "" (0.3 runtimes require the field; they read only `schema`, `policy` and
 * `promptSha256`). The primary Codex policy is the prompt-file prefix, with `basePromptLength`
 * and `remotePrompt` describing it. Both Codex model-family policies (`codexDefaultPolicy`,
 * `codexGpt62Policy`), Claude CLI's policy (`claudePolicy`), and the OpenClaw embedded harness
 * policy (`openclawPolicy`) live in the bundle so each turn picks the right artifact for its
 * active runtime/model without re-syncing.
 */
export type FrozenBundle = { schema: 1; policy: string; basePromptLength?: number;
  remotePrompt?: { url: string; revision: string; checkedAt?: number };
  codexDefaultPolicy?: StoredPolicy; codexGpt62Policy?: StoredPolicy; codexGpt63Policy?: StoredPolicy; codexPrimaryFamily?: CodexModelFamily;
  claudePolicy?: ClaudePolicy; openclawPolicy?: StoredPolicy; agentContext?: string };
/** First heading of the agent context, the boundary after the shared policy prefix. */
export const MEMORY_REFERENCE_HEADER = "\n\n## Memory reference\n";
/**
 * Accepted boundaries: the current first heading, then the 0.4 branch builds' `## Agent context`
 * and the 0.3 `## Frozen agent context`, so their prompt files still refresh in place.
 */
export const CONTEXT_BOUNDARY_HEADERS = [MEMORY_REFERENCE_HEADER, "\n\n## Agent context\n", "\n\n## Frozen agent context\n"] as const;

export function isCodexPolicyBoundary(prompt: string, boundary: unknown): boundary is number {
  return typeof boundary === "number" && Number.isInteger(boundary) && boundary > 0 &&
    CONTEXT_BOUNDARY_HEADERS.some(header => prompt.startsWith(header, boundary));
}

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }

/** Strict shape check for a stored policy; throws on anything else. */
export function parseStoredPolicy(value: unknown, label = "Stored policy"): StoredPolicy {
  if (!record(value) || typeof value.text !== "string" || !value.text.trim() || typeof value.url !== "string" || !value.url ||
      typeof value.revision !== "string" || !value.revision || typeof value.checkedAt !== "number" || !Number.isFinite(value.checkedAt)) {
    throw new Error(`${label} missing or invalid; run codex-prompt sync`);
  }
  return { text: value.text, url: value.url, revision: value.revision, checkedAt: value.checkedAt };
}

/** Strict shape check for a stored Claude policy; throws on anything else. */
export function parseClaudePolicy(value: unknown): ClaudePolicy {
  return parseStoredPolicy(value, "Claude policy");
}

/** Strict shape check for a stored OpenClaw embedded-harness policy; throws on anything else. */
export function parseOpenClawPolicy(value: unknown): StoredPolicy {
  return parseStoredPolicy(value, "OpenClaw policy");
}
export type PromptTarget = { agentDir: string; prompt: string; bundle?: FrozenBundle; codexHome?: string };

function paths(agentDir: string) {
  const home = agentCodexHome(agentDir);
  return {
    home,
    prompt: join(home, "unblock-codex-prompt.md"),
    state: join(home, ".unblock-codex-prompt.json"),
    lock: join(home, ".unblock-codex-prompt.lock"),
    bundle: join(home, ".unblock-codex-prompt-bundle.json"),
  };
}

function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function statOptional(path: string) {
  try { return await lstat(path); } catch (error) { if (isMissing(error)) return null; throw error; }
}

async function assertDirectoryChain(path: string): Promise<void> {
  const parent = dirname(path);
  if (parent !== path) await assertDirectoryChain(parent);
  const stat = await statOptional(path);
  if (stat && !stat.isDirectory()) throw new Error(`Expected a real directory, not a symlink or file: ${path}`);
}

export async function readOptional(path: string) {
  const stat = await statOptional(path);
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error(`Refusing non-regular, linked, or shared file: ${path}`);
  return readFile(path, "utf8");
}

export function parseEnrollment(source: string | null): Enrollment | null {
  if (source === null) return null;
  let value: unknown;
  try { value = JSON.parse(source); } catch { throw new Error("Invalid prompt enrollment state"); }
  if (!value || typeof value !== "object" || !("schema" in value) ||
      (value.schema !== 1 && value.schema !== 2 && value.schema !== 3 && value.schema !== 4) ||
      !("active" in value) || typeof value.active !== "boolean" || !("previousPointer" in value) ||
      (value.previousPointer !== null && typeof value.previousPointer !== "string")) {
    throw new Error("Invalid prompt enrollment state");
  }
  const openclaw: unknown = "openclaw" in value ? value.openclaw : undefined;
  if (openclaw !== undefined && typeof openclaw !== "boolean") throw new Error("Invalid prompt enrollment state");
  // Schema 4 is an active OpenClaw-only enrollment (unreadable by <=0.7.x so older plugins refuse it).
  if (value.schema === 4) {
    if (openclaw !== true || "runtimes" in value || "codexHome" in value) throw new Error("Invalid prompt enrollment state");
    return { active: value.active, previousPointer: value.previousPointer, runtimes: ["openclaw"] };
  }
  // Schema 1 without runtimes/codexHome: pre-0.4 Codex-only, or (when paused + openclaw:true) restored OpenClaw-only.
  if (value.schema === 1 && !("runtimes" in value) && !("codexHome" in value)) {
    if (openclaw === true) {
      if (value.active) throw new Error("Invalid prompt enrollment state");
      return { active: false, previousPointer: value.previousPointer, runtimes: ["openclaw"] };
    }
    return { active: value.active, previousPointer: value.previousPointer, runtimes: ["codex"] };
  }
  const runtimes: unknown = "runtimes" in value ? value.runtimes : undefined;
  if (!Array.isArray(runtimes) || !runtimes.length || new Set(runtimes).size !== runtimes.length ||
      runtimes.some(runtime => runtime !== "codex" && runtime !== "claude-cli")) throw new Error("Invalid prompt enrollment state");
  const codexHome = "codexHome" in value ? value.codexHome : undefined;
  if (value.schema === 3 ? typeof codexHome !== "string" || !isAbsolute(codexHome) || resolve(codexHome) !== codexHome || !runtimes.includes("codex") : codexHome !== undefined) {
    throw new Error("Invalid prompt enrollment Codex home");
  }
  const merged: ManagedRuntime[] = [...runtimes, ...openclaw === true ? ["openclaw" as const] : []];
  return { active: value.active, previousPointer: value.previousPointer, runtimes: sortRuntimes(merged), ...typeof codexHome === "string" ? { codexHome } : {} };
}

function sortRuntimes(runtimes: readonly ManagedRuntime[]) { return RUNTIMES.filter(runtime => runtimes.includes(runtime)); }

/**
 * Schema 1 is the format 0.3.x–0.7.x read. OpenClaw enrollment is stored in a separate top-level
 * `openclaw: true` field rather than inside `runtimes` so 0.4–0.7.x parsers (including an already-loaded
 * pre-0.8 Codex bridge during live upgrades, and rollbacks after restore) never reject the state:
 * - Codex-only: schema 1 without `runtimes` (exact 0.3.x shape).
 * - Codex + OpenClaw (and/or Claude CLI): schema 1 (or 3 for user-scoped Codex) with legacy `runtimes`
 *   plus `openclaw: true`; 0.3–0.7.x continue managing Codex cleanly.
 * - Active Claude-only / Claude+OpenClaw: schema 2 with `runtimes: ["claude-cli"]` (+ `openclaw: true`).
 * - Active OpenClaw-only: schema 4 with `openclaw: true`, which <=0.7.x refuse rather than mismanaging;
 *   when paused (`active: false`), serialized as schema 1 + `openclaw: true` so rollback reads it cleanly.
 */
export function serializeEnrollment(enrollment: Enrollment) {
  const runtimes = sortRuntimes(enrollment.runtimes);
  const hasOpenClaw = runtimes.includes("openclaw");
  const legacyRuntimes = runtimes.filter((runtime): runtime is "codex" | "claude-cli" => runtime !== "openclaw");
  const codexOnly = legacyRuntimes.length === 1 && legacyRuntimes[0] === "codex" && !hasOpenClaw;
  const openclawOnly = legacyRuntimes.length === 0 && hasOpenClaw;
  const schema = enrollment.codexHome
    ? 3
    : openclawOnly
      ? (enrollment.active ? 4 : 1)
      : enrollment.active && !legacyRuntimes.includes("codex")
        ? 2
        : 1;
  const value = {
    schema,
    active: enrollment.active,
    previousPointer: enrollment.previousPointer,
    ...(codexOnly && !enrollment.codexHome) || openclawOnly ? {} : { runtimes: legacyRuntimes },
    ...hasOpenClaw ? { openclaw: true } : {},
    ...enrollment.codexHome ? { codexHome: enrollment.codexHome } : {},
  };
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function snapshot(target: PromptTarget, mode?: "sync" | "skip-config", includeCodexConfig = true) {
  const local = paths(target.agentDir);
  await assertDirectoryChain(local.home);
  const state = await readOptional(local.state);
  const enrollment = parseEnrollment(state);
  if (mode === "sync" && enrollment?.active && enrollment.runtimes.includes("codex") && enrollment.codexHome !== target.codexHome) {
    throw new Error("Codex home changed; restore the previous enrollment before syncing");
  }
  const codexHome = mode === "sync" ? target.codexHome : enrollment?.codexHome;
  if (codexHome && mode !== "skip-config") assertDedicatedCodexHome(codexHome, target.agentDir);
  const files = { ...local, config: join(codexHome ?? local.home, "config.toml") };
  const readCodexConfig = mode !== "skip-config" && (enrollment ? enrollment.runtimes.includes("codex") || (mode === "sync" && includeCodexConfig) : includeCodexConfig);
  const [config, prompt] = await Promise.all([readCodexConfig ? readOptional(files.config) : null, readOptional(files.prompt)]);
  // Non-Codex enrollment never parses or edits Codex configuration.
  const pointer = () => readPromptPointer(config ?? "");
  return { files, config, prompt, state, pointer, enrollment };
}

/** Disk-only enrollment for callers that select runtime components. */
export async function readEnrollment(agentDir: string) {
  const files = paths(agentDir);
  await assertDirectoryChain(files.home);
  return parseEnrollment(await readOptional(files.state));
}

/** For Codex TOML, skills and provider cache; ownership records stay agent-local. */
export async function recordedCodexHome(agentDir: string) {
  const enrollment = await readEnrollment(agentDir);
  if (enrollment?.codexHome) assertDedicatedCodexHome(enrollment.codexHome, agentDir);
  return enrollment?.codexHome ?? agentCodexHome(agentDir);
}

export function sha256(text: string) { return createHash("sha256").update(text).digest("hex"); }

/** Disk state only: this cannot attest to instructions retained by a live Codex thread or Claude process. */
export async function promptStatus(target: PromptTarget, { skipCodexConfig = false } = {}) {
  const s = await snapshot(target, skipCodexConfig ? "skip-config" : undefined);
  const codex = s.enrollment?.runtimes.includes("codex") ?? true;
  return {
    enrolled: s.enrollment?.active === true,
    restored: s.enrollment?.active === false,
    runtimes: s.enrollment?.runtimes ?? [],
    configPath: s.files.config,
    promptPath: s.files.prompt,
    pointerMatches: codex && !skipCodexConfig ? s.pointer() === s.files.prompt : null,
    actualSha256: s.prompt === null ? null : sha256(s.prompt),
    runtimeVerified: false,
  };
}

export async function replaceFile(path: string, previous: string | null, contents: string) {
  if (previous === contents) return false;
  const mode = (await statOptional(path))?.mode ?? 0o600;
  const temporary = join(dirname(path), `.${randomUUID()}.prompt-tmp`);
  try {
    await writeFile(temporary, contents, { flag: "wx", mode: mode & 0o777 });
    if (await readOptional(path) !== previous) throw new Error(`Concurrent edit detected; refusing to overwrite ${path}`);
    await rename(temporary, path);
  } finally {
    try { await unlink(temporary); } catch (error) { if (!isMissing(error)) throw error; }
  }
  return true;
}

export async function withLock<T>(target: PromptTarget, operation: () => Promise<T>) {
  const files = paths(target.agentDir);
  await assertDirectoryChain(files.home);
  await mkdir(files.home, { recursive: true, mode: 0o700 });
  try {
    await mkdir(files.lock, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error(`Prompt sync is locked: ${files.lock}. If its process crashed, remove this empty directory after confirming no sync is running.`);
    }
    throw error;
  }
  try { return await operation(); } finally { await rmdir(files.lock); }
}

export const ACTIVATION: Record<ManagedRuntime, string> = {
  codex: "Restart the managed app-server and use a new Codex session; existing threads may retain old instructions.",
  "claude-cli": "No restart is needed once the Gateway has loaded this plugin version: the plugin builds the Claude CLI prompt on every turn, so the target agent's next Claude turn uses it. A plugin install or update needs a Gateway restart to load the plugin. The new prompt starts a new Claude CLI process that may resume the existing conversation, whose earlier history is not cleaned.",
  openclaw: "No restart is needed once the Gateway has loaded this plugin version: the plugin prepends the OpenClaw fleet prompt on every turn, so the target agent's next OpenClaw-harness turn uses it. A plugin install or update needs a Gateway restart to load the plugin.",
};

export async function syncPrompt(target: PromptTarget, options: { adopt?: boolean; automatic?: boolean; runtimes?: readonly ManagedRuntime[]; expectedRuntimes?: readonly ManagedRuntime[] } = {}) {
  if (!target.prompt.trim()) throw new Error("Refusing an empty base prompt");
  const requested = sortRuntimes(options.runtimes ?? ["codex"]);
  if (!requested.length) throw new Error("Select at least one managed runtime");
  const requestedCodex = requested.includes("codex");
  // Reject invalid state before creating even the lock directory.
  await snapshot(target, "sync", requestedCodex);
  return withLock(target, async () => {
    const s = await snapshot(target, "sync", requestedCodex);
    if (s.enrollment?.active === false && options.automatic) return { changed: false, restored: true };
    const current = s.enrollment?.active ? s.enrollment : null;
    if (options.expectedRuntimes && sortRuntimes(current?.runtimes ?? []).join(",") !== sortRuntimes(options.expectedRuntimes).join(",")) {
      throw new Error("Enrollment changed during sync; retry openclaw codex-prompt sync");
    }
    // Sync adds components; removing one requires restore so its owned edits are reverted.
    const runtimes = sortRuntimes([...current?.runtimes ?? [], ...requested]);
    const codex = runtimes.includes("codex");
    const pointer = codex ? s.pointer() : null;
    const addingCodex = codex && !current?.runtimes.includes("codex");
    if (codex && pointer !== null && pointer !== s.files.prompt && !options.adopt) {
      throw new Error("A different model_instructions_file is configured. Review it, then run openclaw codex-prompt sync --adopt to take ownership.");
    }
    if (!s.enrollment && (s.prompt !== null || pointer === s.files.prompt)) {
      throw new Error("Managed prompt exists without enrollment state; recover the state before syncing");
    }
    const enrollment: Enrollment = {
      active: true, runtimes,
      previousPointer: addingCodex ? pointer : current?.previousPointer ?? null,
      ...codex && target.codexHome ? { codexHome: target.codexHome } : {},
    };
    // Save rollback information first; point Codex at the file only after it exists.
    const stateChanged = await replaceFile(s.files.state, s.state, serializeEnrollment(enrollment));
    const promptChanged = await replaceFile(s.files.prompt, s.prompt, target.prompt);
    const bundleChanged = target.bundle ? await replaceFile(s.files.bundle, await readOptional(s.files.bundle),
      `${JSON.stringify({ ...target.bundle, promptSha256: sha256(target.prompt) }, null, 2)}\n`) : false;
    const configChanged = codex ? await replaceFile(s.files.config, s.config, setPromptPointer(s.config ?? "", s.files.prompt)) : false;
    return { changed: stateChanged || promptChanged || configChanged || bundleChanged, promptChanged, configChanged, runtimes,
      sha256: sha256(target.prompt), activation: runtimes.map(runtime => ACTIVATION[runtime]).join(" ") };
  });
}

export async function restorePrompt(target: PromptTarget) {
  const initial = await snapshot(target);
  if (!initial.enrollment) throw new Error("This agent has no prompt enrollment to restore");
  return withLock(target, async () => {
    const s = await snapshot(target);
    if (!s.enrollment) throw new Error("Enrollment disappeared during restore");
    const codex = s.enrollment.runtimes.includes("codex");
    const pointer = codex ? s.pointer() : null;
    if (codex && pointer !== s.files.prompt && pointer !== s.enrollment.previousPointer) {
      throw new Error("Prompt pointer was changed by another writer; refusing to restore over it");
    }
    // A restart must not re-enroll while a restore is in progress.
    await replaceFile(s.files.state, s.state, serializeEnrollment({ ...s.enrollment, active: false }));
    const changed = codex ? await replaceFile(s.files.config, s.config, setPromptPointer(s.config ?? "", s.enrollment.previousPointer)) : false;
    return { changed, restored: true, runtimes: s.enrollment.runtimes, retainedPromptPath: s.files.prompt };
  });
}

export type FetchedPolicy = () => Promise<{ prompt: string; source: { url: string; revision: string } }>;

/**
 * Daily/explicit refresh of each enrolled runtime's fleet policy; it never rereads the agent
 * context. Every enrolled runtime is fetched before anything is written, so one failure leaves
 * all local state untouched. Then, in one locked write:
 * - Codex: only the policy prefix of the prompt file is replaced (the file keeps its inode when
 *   unchanged). Everything after `basePromptLength` is kept byte-for-byte, so a snapshot from an
 *   older sync keeps its frozen skills catalog tail until the next sync rewrites the file;
 * - Claude CLI / OpenClaw: only `claudePolicy` / `openclawPolicy` in the bundle is replaced;
 *   the prompt file is not touched for them.
 */
export async function refreshSharedPrompt(agentDir: string,
  fetchers: { codex?: FetchedPolicy; codexGpt62?: FetchedPolicy; codexGpt63?: FetchedPolicy; claude?: FetchedPolicy; openclaw?: FetchedPolicy },
  now = Date.now(), options: { primaryFamily?: CodexModelFamily } = {}) {
  const target = { agentDir, prompt: "" };
  return withLock(target, async () => {
    const s = await snapshot(target);
    if (!s.enrollment?.active) return { changed: false, skipped: true };
    const codex = s.enrollment.runtimes.includes("codex");
    const claude = s.enrollment.runtimes.includes("claude-cli");
    const openclaw = s.enrollment.runtimes.includes("openclaw");
    if ((codex && s.pointer() !== s.files.prompt) || s.prompt === null) throw new Error("Managed prompt pointer missing or changed; refusing refresh");
    const previousBundle = await readOptional(s.files.bundle);
    const bundle: unknown = JSON.parse(previousBundle ?? "null");
    if (!record(bundle) || bundle.schema !== 1 || bundle.promptSha256 !== sha256(s.prompt) || typeof bundle.policy !== "string" ||
        (codex && !bundle.remotePrompt)) {
      throw new Error("Valid enrolled remote snapshot required; run codex-prompt sync");
    }
    let previousClaude: ClaudePolicy | undefined;
    if (claude) {
      try { previousClaude = parseClaudePolicy(bundle.claudePolicy); } catch { throw new Error("Valid enrolled remote snapshot required; run codex-prompt sync"); }
      if (typeof bundle.agentContext !== "string" || !bundle.agentContext.trim()) throw new Error("Valid enrolled remote snapshot required; run codex-prompt sync");
    }
    let previousOpenClaw: StoredPolicy | undefined;
    if (openclaw) {
      try { previousOpenClaw = parseOpenClawPolicy(bundle.openclawPolicy); } catch { throw new Error("Valid enrolled remote snapshot required; run codex-prompt sync"); }
    }
    let previousCodexDefault: StoredPolicy | undefined;
    if (codex && "codexDefaultPolicy" in bundle && bundle.codexDefaultPolicy !== undefined) {
      try { previousCodexDefault = parseStoredPolicy(bundle.codexDefaultPolicy, "Codex default policy"); }
      catch { throw new Error("Valid enrolled remote snapshot required; run codex-prompt sync"); }
    }
    let previousCodexGpt62: StoredPolicy | undefined;
    if (codex && "codexGpt62Policy" in bundle && bundle.codexGpt62Policy !== undefined) {
      try { previousCodexGpt62 = parseStoredPolicy(bundle.codexGpt62Policy, "Codex GPT-6.2 policy"); }
      catch { throw new Error("Valid enrolled remote snapshot required; run codex-prompt sync"); }
    }
    let previousCodexGpt63: StoredPolicy | undefined;
    if (codex && "codexGpt63Policy" in bundle && bundle.codexGpt63Policy !== undefined) {
      try { previousCodexGpt63 = parseStoredPolicy(bundle.codexGpt63Policy, "Codex GPT-6.3 policy"); }
      catch { throw new Error("Valid enrolled remote snapshot required; run codex-prompt sync"); }
    }
    // Every remote snapshot records its prefix length (0.1.0 onwards); the agent context after it
    // starts with one of the accepted boundary headings (current, 0.4 branch or 0.3).
    const boundary = bundle.basePromptLength;
    if (codex && !isCodexPolicyBoundary(s.prompt, boundary)) {
      throw new Error("Frozen context boundary is ambiguous; run codex-prompt sync");
    }
    const primaryFamily: CodexModelFamily = options.primaryFamily ?? parseCodexModelFamily(bundle.codexPrimaryFamily);
    let codexGpt63Skipped = false;
    const fetchGpt63 = async () => {
      if (!codex || !fetchers.codexGpt63) return undefined;
      try {
        return await fetchers.codexGpt63();
      } catch (error) {
        if (primaryFamily !== "gpt-6.3" && error instanceof Error && error.message.includes(WORKER_RUNTIME_HINT)) {
          codexGpt63Skipped = true;
          return undefined;
        }
        throw error;
      }
    };
    const [codexRemote, codexGpt62Remote, codexGpt63Remote, claudeRemote, openclawRemote] = await Promise.all([
      codex ? fetchers.codex?.() : undefined,
      codex ? fetchers.codexGpt62?.() : undefined,
      fetchGpt63(),
      claude ? fetchers.claude?.() : undefined,
      openclaw ? fetchers.openclaw?.() : undefined,
    ]);
    if ((codex && !codexRemote) || (claude && !claudeRemote) || (openclaw && !openclawRemote)) throw new Error("Invalid shared prompt revision");
    for (const remote of [codexRemote, codexGpt62Remote, codexGpt63Remote, claudeRemote, openclawRemote]) {
      if (remote && (!remote.prompt.trim() || remote.source.revision !== sha256(remote.prompt))) throw new Error("Invalid shared prompt revision");
    }
    if ((codex && await readOptional(s.files.config) !== s.config) || await readOptional(s.files.state) !== s.state) throw new Error("Enrollment or configuration changed during refresh");
    const fileRemote = codexRemote
      ? (primaryFamily === "gpt-6.3" && codexGpt63Remote
        ? codexGpt63Remote
        : primaryFamily === "gpt-6.2" && codexGpt62Remote
          ? codexGpt62Remote
          : codexRemote)
      : undefined;
    const prompt = fileRemote ? fileRemote.prompt.trim() + s.prompt.slice(boundary as number) : s.prompt;
    const codexDefaultPolicy: StoredPolicy | undefined = codexRemote ? { text: codexRemote.prompt.trim(), url: codexRemote.source.url,
      revision: codexRemote.source.revision, checkedAt: now } : undefined;
    const codexGpt62Policy: StoredPolicy | undefined = codexGpt62Remote ? { text: codexGpt62Remote.prompt.trim(), url: codexGpt62Remote.source.url,
      revision: codexGpt62Remote.source.revision, checkedAt: now } : undefined;
    const codexGpt63Policy: StoredPolicy | undefined = codexGpt63Remote ? { text: codexGpt63Remote.prompt.trim(), url: codexGpt63Remote.source.url,
      revision: codexGpt63Remote.source.revision, checkedAt: now } : undefined;
    const claudePolicy: ClaudePolicy | undefined = claudeRemote ? { text: claudeRemote.prompt.trim(), url: claudeRemote.source.url,
      revision: claudeRemote.source.revision, checkedAt: now } : undefined;
    const openclawPolicy: StoredPolicy | undefined = openclawRemote ? { text: openclawRemote.prompt.trim(), url: openclawRemote.source.url,
      revision: openclawRemote.source.revision, checkedAt: now } : undefined;
    const nextBundle = `${JSON.stringify({ ...bundle,
      ...fileRemote ? { basePromptLength: fileRemote.prompt.trim().length, remotePrompt: { ...fileRemote.source, checkedAt: now } } : {},
      ...codexDefaultPolicy && codexGpt62Policy ? { codexDefaultPolicy, codexGpt62Policy, ...codexGpt63Policy ? { codexGpt63Policy } : {}, codexPrimaryFamily: primaryFamily } : {},
      ...claudePolicy ? { claudePolicy } : {}, ...openclawPolicy ? { openclawPolicy } : {}, promptSha256: sha256(prompt) }, null, 2)}\n`;
    const changed = await replaceFile(s.files.prompt, s.prompt, prompt);
    try { await replaceFile(s.files.bundle, previousBundle, nextBundle); }
    catch (error) {
      // Roll back the prompt if publishing its receipt failed; never overwrite a concurrent edit.
      if (changed) await replaceFile(s.files.prompt, prompt, s.prompt);
      throw error;
    }
    const codexDefaultChanged = codexDefaultPolicy !== undefined && previousCodexDefault !== undefined && codexDefaultPolicy.text !== previousCodexDefault.text;
    const codexGpt62Changed = codexGpt62Policy !== undefined && (previousCodexGpt62 === undefined || codexGpt62Policy.text !== previousCodexGpt62.text);
    const codexGpt63Changed = codexGpt63Policy !== undefined && (previousCodexGpt63 === undefined || codexGpt63Policy.text !== previousCodexGpt63.text);
    const codexChanged = changed || codexDefaultChanged || codexGpt62Changed || codexGpt63Changed;
    const claudeChanged = claudePolicy !== undefined && claudePolicy.text !== previousClaude?.text;
    const openclawChanged = openclawPolicy !== undefined && openclawPolicy.text !== previousOpenClaw?.text;
    // Codex's reviewed bridge resends the base file as each thread's base instructions, so a change
    // re-syncs existing threads on their next turn; Claude/OpenClaw prompt hooks read the policy every turn.
    return { changed: codexChanged || claudeChanged || openclawChanged, checkedAt: now,
      ...fileRemote ? { revision: fileRemote.source.revision, nextCodexTurn: codexChanged } : {},
      ...codexGpt62Remote ? { codexGpt62Revision: codexGpt62Remote.source.revision } : {},
      ...codexGpt63Remote ? { codexGpt63Revision: codexGpt63Remote.source.revision } : {},
      ...codexGpt63Skipped ? { codexGpt63Skipped: true } : {},
      ...claudeRemote ? { claudeRevision: claudeRemote.source.revision, nextClaudeProcess: claudeChanged } : {},
      ...openclawRemote ? { openclawRevision: openclawRemote.source.revision, nextOpenClawTurn: openclawChanged } : {} };
  });
}
