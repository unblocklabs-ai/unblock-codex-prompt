import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MEMORY_REFERENCE_HEADER, readOptional, type ClaudePolicy, type FrozenBundle, type StoredPolicy } from "./manager.js";
import type { CodexModelFamily } from "./model-family.js";
import { assertSupportedVersion } from "./compatibility.js";
import { policyFetchers } from "./remote.js";

export async function openclawRoot() {
  let directory = dirname(fileURLToPath(import.meta.resolve("openclaw/plugin-sdk/agent-runtime")));
  for (;;) {
    const source = await readOptional(join(directory, "package.json"));
    if (source) {
      const pkg: unknown = JSON.parse(source);
      if (pkg && typeof pkg === "object" && "name" in pkg && pkg.name === "openclaw") {
        assertSupportedVersion("version" in pkg ? pkg.version : undefined, "OpenClaw");
        return directory;
      }
    }
    const parent = dirname(directory);
    if (parent === directory) throw new Error("Cannot locate the running OpenClaw package");
    directory = parent;
  }
}

/**
 * Shared agent context, identical for every runtime: a pointer to the memory tools and the
 * workspace MEMORY.md. Identity and workspace files reach each runtime through its own assembly.
 */
function agentContextText(workspaceDir: string) {
  return `${MEMORY_REFERENCE_HEADER.trimStart()}When prior context matters, use the available memory tools and follow their schemas. If retrieval is unavailable, say so; do not invent results. The workspace memory reference is ${join(workspaceDir, "MEMORY.md")}. Read it only when the active session's privacy policy permits; do not expose private memory in group or customer conversations.`;
}

/**
 * Compile the prompt file and bundle for the enrolled runtimes. Skills are never compiled: all
 * runtimes receive OpenClaw's per-session skills catalog (or whisperer) through their own assembly.
 * - Codex (`base` given): the file is the Codex policy followed by the agent context. The bundle
 *   keeps `policy: ""`.
 * - Claude (`claude` given): the bundle also stores the Claude policy and the agent context text.
 * - OpenClaw (`openclaw` given): the bundle stores `openclawPolicy` for `before_prompt_build`
 *   `prependSystemContext` (OpenClaw keeps its own native dynamic sections intact).
 * - Non-Codex only (`base` null): nothing Codex-specific is built. The file holds just the agent
 *   context, so its hash still anchors the bundle and refresh has no prefix to replace.
 */
export async function compilePrompt(base: string | null, workspaceDir: string, claude?: ClaudePolicy,
  codexPolicies?: { default: StoredPolicy; gpt62: StoredPolicy; gpt63?: StoredPolicy; primaryFamily: CodexModelFamily },
  openclaw?: StoredPolicy) {
  if (base === null && !claude && !openclaw) throw new Error("compilePrompt needs a Codex base, a Claude policy, an OpenClaw policy, or a combination");
  const agentContext = agentContextText(workspaceDir);
  const claudeFields = claude ? { claudePolicy: { ...claude, text: claude.text.trim() }, agentContext } : {};
  const openclawFields = openclaw ? { openclawPolicy: { ...openclaw, text: openclaw.text.trim() } } : {};
  const codexFields = codexPolicies ? {
    codexDefaultPolicy: { ...codexPolicies.default, text: codexPolicies.default.text.trim() },
    codexGpt62Policy: { ...codexPolicies.gpt62, text: codexPolicies.gpt62.text.trim() },
    ...codexPolicies.gpt63 ? { codexGpt63Policy: { ...codexPolicies.gpt63, text: codexPolicies.gpt63.text.trim() } } : {},
    codexPrimaryFamily: codexPolicies.primaryFamily,
  } : {};
  if (base === null) return { prompt: agentContext, bundle: { schema: 1 as const, policy: "", ...claudeFields, ...openclawFields } satisfies FrozenBundle };
  return { prompt: `${base.trim()}\n\n${agentContext}\n`, bundle: { schema: 1 as const, policy: "",
    basePromptLength: base.trim().length, ...codexFields, ...claudeFields, ...openclawFields } satisfies FrozenBundle };
}

/**
 * Everything a sync needs before it may write: every enrolled runtime's policy is fetched first
 * (Codex: standard without `runtime`, GPT-6.2 with `runtime=codex-gpt-6.2`, and GPT-6.3 with
 * `runtime=codex-gpt-6.3`; Claude CLI: with `runtime=claude`; OpenClaw embedded harness: with
 * `runtime=openclaw`). Any failure throws here, so nothing has been written.
 */
export async function fetchAndCompile(options: { codex: boolean; claude: boolean; openclaw?: boolean; promptUrl: string; workspaceDir: string;
  primaryFamily?: CodexModelFamily; request?: typeof fetch; now?: number }) {
  const fetchers = policyFetchers(options.promptUrl, options.request);
  const [codexDefaultRemote, codexGpt62Remote, codexGpt63Remote, claudeRemote, openclawRemote] = await Promise.all([
    options.codex ? fetchers.codex() : undefined,
    options.codex ? fetchers.codexGpt62() : undefined,
    options.codex ? fetchers.codexGpt63() : undefined,
    options.claude ? fetchers.claude() : undefined,
    options.openclaw ? fetchers.openclaw() : undefined,
  ]);
  const checkedAt = options.now ?? Date.now();
  const primaryFamily: CodexModelFamily = options.primaryFamily ?? "default";
  const codexDefault = codexDefaultRemote ? { text: codexDefaultRemote.prompt, ...codexDefaultRemote.source, checkedAt } : undefined;
  const codexGpt62 = codexGpt62Remote ? { text: codexGpt62Remote.prompt, ...codexGpt62Remote.source, checkedAt } : undefined;
  const codexGpt63 = codexGpt63Remote ? { text: codexGpt63Remote.prompt, ...codexGpt63Remote.source, checkedAt } : undefined;
  const fileRemote = codexDefaultRemote
    ? (primaryFamily === "gpt-6.3" && codexGpt63Remote
      ? codexGpt63Remote
      : primaryFamily === "gpt-6.2" && codexGpt62Remote
        ? codexGpt62Remote
        : codexDefaultRemote)
    : undefined;
  const claudePolicy = claudeRemote ? { text: claudeRemote.prompt, ...claudeRemote.source, checkedAt } : undefined;
  const openclawPolicy = openclawRemote ? { text: openclawRemote.prompt, ...openclawRemote.source, checkedAt } : undefined;
  const compiled = await compilePrompt(fileRemote?.prompt ?? null, options.workspaceDir, claudePolicy,
    codexDefault && codexGpt62 && codexGpt63 ? { default: codexDefault, gpt62: codexGpt62, gpt63: codexGpt63, primaryFamily } : undefined, openclawPolicy);
  if (fileRemote) Object.assign(compiled.bundle, { remotePrompt: { ...fileRemote.source, checkedAt } });
  const codexPolicies = codexDefault && codexGpt62 && codexGpt63 ? {
    primaryFamily,
    default: { url: codexDefault.url, revision: codexDefault.revision, checkedAt },
    "gpt-6.2": { url: codexGpt62.url, revision: codexGpt62.revision, checkedAt },
    "gpt-6.3": { url: codexGpt63.url, revision: codexGpt63.revision, checkedAt },
  } : undefined;
  return { compiled, remote: fileRemote?.source, codexPolicies,
    claudePolicy: claudePolicy && { url: claudePolicy.url, revision: claudePolicy.revision, checkedAt },
    openclawPolicy: openclawPolicy && { url: openclawPolicy.url, revision: openclawPolicy.revision, checkedAt } };
}
