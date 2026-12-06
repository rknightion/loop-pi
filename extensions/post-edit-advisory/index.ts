import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ExtensionAPI, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

const MAX_REQUEST = 4096;
const MAX_OUTPUT = 8192;
const MAX_LOCATION = 128 * 1024;
const MAX_FINDINGS = 16;
const TIMEOUT_MS = 3000;

type Binding = { interpreter: string; helper: string };

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function absolute(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\0") && resolve(value) === value;
}

function launcherBinding(raw: string | undefined): Binding | undefined {
  if (!raw || Buffer.byteLength(raw) > MAX_REQUEST) return;
  try {
    const value = object(JSON.parse(raw));
    if (value && Object.keys(value).length === 2 && absolute(value.interpreter) && absolute(value.helper)) {
      return { interpreter: value.interpreter, helper: value.helper };
    }
  } catch {
    // An invalid opt-in is the same as no opt-in.
  }
  return undefined;
}

function inside(workspace: string, path: string): boolean {
  const rel = relative(workspace, path);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

function completedPath(event: ToolResultEvent): string | undefined {
  if (event.isError !== false || event.parentToolCallId !== undefined || event.content.length !== 1) return;
  if (event.toolName !== "write" && event.toolName !== "edit") return;
  const path = event.input.path;
  const part = event.content[0];
  if (typeof path !== "string" || path.length > MAX_REQUEST || !part || part.type !== "text") return;
  if (event.toolName === "write" && part.text === `Successfully wrote to ${path}`) return path;
  if (event.toolName === "edit" && Array.isArray(event.input.edits)
    && part.text === `Successfully replaced ${event.input.edits.length} block(s) in ${path}.`
    && typeof object(event.details)?.patch === "string") return path;
  return undefined;
}

async function localTarget(workspace: string, path: string): Promise<string | undefined> {
  if (!absolute(workspace) || workspace === "/" || workspace.split("/").length > 33
    || Buffer.byteLength(workspace) > MAX_REQUEST || /[\u0000-\u001f\u00a0\u2000-\u200a\u202f\u205f\u3000]/.test(workspace)
    || await realpath(workspace) !== workspace) return;
  if (path.length > workspace.length + 241) return;
  const target = path.startsWith("/") ? path : `${workspace}/${path}`;
  if (!target.startsWith(`${workspace}/`)) return;
  const rel = target.slice(workspace.length + 1);
  const parts = rel.split("/");
  // A narrow spelling avoids discrepancies with Pi's tilde, Unicode, @, and file URL handling.
  if (rel.length > 240 || !rel.endsWith(".py") || parts.length > 12
    || parts.some(part => part.length < 1 || part.length > 128 || /[^a-zA-Z0-9_. -]/.test(part)
      || [".", "..", ".git"].includes(part))) return;
  let current = workspace;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    const info = await lstat(current);
    if (i === parts.length - 1 ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) return;
  }
  return await realpath(target) === target ? rel : undefined;
}

async function trustedFile(path: string, workspace: string): Promise<boolean> {
  return !inside(workspace, path) && await realpath(path) === path && (await lstat(path)).isFile();
}

function run(binding: Binding, input: string, signal: AbortSignal | undefined): Promise<string | undefined> {
  if (signal?.aborted || Buffer.byteLength(input) > MAX_REQUEST) return Promise.resolve(undefined);
  return new Promise((resolveOutput) => {
    const child = spawn(binding.interpreter, ["-I", binding.helper], {
      cwd: "/", detached: true, shell: false, env: { LANG: "C", LC_ALL: "C" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let failed = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    const stop = () => {
      if (failed) return;
      failed = true;
      if (child.pid !== undefined) {
        // A POSIX process group keeps the time bound even if the helper started a worker.
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already gone. */ }
      }
      child.stdin.destroy();
      child.stdout.destroy();
    };
    const timer = setTimeout(stop, TIMEOUT_MS);
    signal?.addEventListener("abort", stop, { once: true });
    child.on("error", stop);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) stop();
      else if (!failed) chunks.push(chunk);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (failed || code !== 0 || signal?.aborted) return resolveOutput(undefined);
      try {
        resolveOutput(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      } catch {
        resolveOutput(undefined);
      }
    });
    child.stdin.end(input);
  });
}

function location(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_LOCATION;
}

function advice(output: string | undefined, path: string): string | undefined {
  if (!output) return;
  const report = object(JSON.parse(output));
  if (!report || Object.keys(report).length !== 2) return;
  if (report.status === "unavailable" && (report.reason === "timeout" || report.reason === "tool")) {
    return "Post-edit advisory unavailable.";
  }
  if (report.status !== "findings" || !Array.isArray(report.findings)
    || report.findings.length < 1 || report.findings.length > MAX_FINDINGS) return;
  const lines: string[] = [];
  for (const value of report.findings) {
    const row = object(value);
    if (!row || Object.keys(row).length !== 4 || row.path !== path || typeof row.code !== "string"
      || /^[A-Z]{1,5}[0-9]{2,4}$/.exec(row.code)?.[0] !== row.code || !location(row.line) || !location(row.column)) return;
    lines.push(`${path}:${row.line}:${row.column} ${row.code}`);
  }
  return `Post-edit advisory:\n${[...new Set(lines)].join("\n")}`;
}

/** Attach the optional observer to a managed, local Pi session. Never a launch prerequisite. */
export function installPostEditAdvisory(pi: ExtensionAPI): void {
  if (process.platform !== "linux" && process.platform !== "darwin") return;
  const binding = launcherBinding(process.env.LOOP_PI_POST_EDIT_ADVISORY);
  if (!binding) return;
  let active = 0;
  pi.on("tool_result", async (event, ctx): Promise<ToolResultEventResult | undefined> => {
    const signal = ctx.signal;
    if (signal?.aborted || active >= 4) return;
    active++;
    try {
      const path = completedPath(event);
      if (!path) return;
      const source = pi.getAllTools().find(tool => tool.name === event.toolName)?.sourceInfo;
      if (source?.source !== "builtin" || source.path !== `builtin:${event.toolName}`) return;
      const workspace = ctx.cwd;
      const file = await localTarget(workspace, path);
      if (!file) return;
      if (!await trustedFile(binding.interpreter, workspace) || !await trustedFile(binding.helper, workspace)) return;
      const output = await run(binding, JSON.stringify({ workspace, paths: [file] }), signal);
      const text = advice(output, file);
      if (text && !signal?.aborted) {
        // Pi drops structuredContent on a content replacement unless passed back explicitly.
        return { content: [...event.content, { type: "text", text }], structuredContent: event.structuredContent };
      }
    } catch {
      // No path, transport, or helper error may replace the completed native result.
    } finally {
      active--;
    }
    return undefined;
  });
}
