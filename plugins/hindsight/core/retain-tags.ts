/**
 * `{placeholder}` tag template renderer for Auto-Retain.
 *
 * Semantics:
 * - Static tags without placeholders pass through verbatim (after light trimming).
 * - Known placeholders (`{provider}`, `{machine}`, `{os}`, `{project}`, `{branch}`,
 *   `{workspace}`, `{thread}`, plus `{bb_*}` aliases) are substituted and sanitized.
 * - Any tag referencing a known placeholder whose resolved value is empty is cleanly
 *   dropped (so e.g. `branch:{branch}` outside a git repo emits no dangling tag).
 * - Unknown placeholders are kept verbatim rather than throwing.
 */

export interface RetainTagContext {
  provider?: string | null;
  /** Execution machine where the agent/worktree runs (`environment.hostId`). */
  machine?: string | null;
  /** Connected BB client device the user is talking from (e.g. `Mac`, `Phone`). */
  client?: string | null;
  os?: string | null;
  project?: string | null;
  branch?: string | null;
  workspace?: string | null;
  thread?: string | null;
}

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;
const MAX_TAG_LENGTH = 96;

/**
 * Extract a concise device name from a BB access credential label such as:
 * - `"bb desktop on Mac"` → `"Mac"`
 * - `"bb desktop on workstation"` → `"workstation"`
 * - `"bb mobile on Phone"` → `"Phone"`
 * - `"Chrome on Laptop"` → `"Laptop"`
 */
export function extractClientDeviceName(rawLabel: string | null | undefined): string {
  if (!rawLabel) return "";
  const trimmed = rawLabel.trim();
  if (!trimmed) return "";
  const onMatch = /\bon\s+(.+)$/i.exec(trimmed);
  return (onMatch?.[1] ?? trimmed).trim();
}

/** Sanitize one placeholder value so rendered tags remain clean & filter-friendly. */
export function sanitizeTagValue(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._:/@-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/** Extract the final path segment (folder name) from a workspace path. */
export function workspaceBasename(path: string | null | undefined): string {
  if (!path) return "";
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : trimmed;
}

function buildPlaceholderMap(ctx: RetainTagContext): Record<string, string> {
  const provider = sanitizeTagValue(ctx.provider);
  const machine = sanitizeTagValue(ctx.machine);
  const client = sanitizeTagValue(extractClientDeviceName(ctx.client));
  const os = sanitizeTagValue(ctx.os);
  const project = sanitizeTagValue(ctx.project);
  const branch = sanitizeTagValue(ctx.branch);
  const workspace = sanitizeTagValue(workspaceBasename(ctx.workspace));
  const thread = sanitizeTagValue(ctx.thread);

  return {
    // Primary short names
    provider,
    agent: provider,
    machine,
    client,
    device: client,
    os,
    project,
    branch,
    workspace,
    thread,
    // Explicit `{bb_*}` aliases
    bb_provider: provider,
    bb_machine: machine,
    bb_client: client,
    bb_os: os,
    bb_project: project,
    bb_branch: branch,
    bb_workspace: workspace,
    bb_thread_id: thread,
  };
}

/**
 * Render tag templates against runtime thread/host metadata and return a
 * deduplicated list of clean Hindsight tags.
 */
export function renderRetainTags(
  templates: readonly string[],
  ctx: RetainTagContext,
): string[] {
  const map = buildPlaceholderMap(ctx);
  const knownKeys = new Set(Object.keys(map));
  const seen = new Set<string>();
  const out: string[] = [];

  for (const rawTemplate of templates) {
    const template = rawTemplate.trim();
    if (!template) continue;

    PLACEHOLDER_RE.lastIndex = 0;
    const referenced: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = PLACEHOLDER_RE.exec(template)) !== null) {
      referenced.push(match[1]!);
    }

    let rendered: string;
    if (referenced.length === 0) {
      rendered = template;
    } else if (referenced.some((key) => !knownKeys.has(key))) {
      // Unknown placeholder — preserve verbatim.
      rendered = template;
    } else if (referenced.some((key) => !map[key])) {
      // One or more known placeholders resolved empty — drop this tag cleanly.
      continue;
    } else {
      rendered = template.replace(PLACEHOLDER_RE, (_, key: string) => map[key] ?? "");
    }

    const finalTag = rendered.trim().slice(0, MAX_TAG_LENGTH);
    if (!finalTag || seen.has(finalTag)) continue;
    seen.add(finalTag);
    out.push(finalTag);
  }

  return out;
}

/** True when a template list will emit a `thread:<id>` tag for current-thread exclusion. */
export function hasThreadTagTemplate(templates: readonly string[]): boolean {
  return templates.some((t) => {
    const trimmed = t.trim();
    return (
      trimmed === "thread:{thread}" ||
      trimmed === "thread:{bb_thread_id}"
    );
  });
}
