// Pure command parsing and rule evaluation for loop-guard.
//
// This module has no side effects and no pi imports: everything here is plain
// string/array logic so it can be table-tested without a pi runtime. root.ts and
// lane.ts own the stateful wiring (tool_call handlers, hook-script adapter,
// async-run tracking) and call into these pure functions for the actual verdict.
//
// Stated honestly (SEAMS.md): this is an honest-mistake fence against
// plainly typed commands, not a security boundary.
//
// Design decision: the guard exists only to stop genuinely
// dangerous actions (force/destructive pushes, bulk add/commit, background
// detach; for lanes also secret-store writes, `gh release create` and
// mutating `gh api`). Inline interpreters are not
// blocked as such, and input the parser cannot read is neither failed closed
// nor warned about: it gets a conservative text scan (fallbackScan) that blocks
// only when a dangerous pattern literally appears. The parser below unwraps the
// common obfuscations named in the plan (env/nice/timeout/xargs wrappers, `bash -c`,
// `$(...)`/backtick substitution) but is not a full POSIX shell grammar. Redirection
// operators (`>`, `>>`, `<`) are dropped rather than fully parsed, which is safe for
// the checks below (they scan for specific subcommands/flags, not "no unknown
// tokens") but means a redirect target that happens to look like a flag is inert
// noise, never a false negative on the rules we do check. Heredocs and
// here-strings are cut out by a quote-aware pre-pass (stripHeredocs) before any
// other stage sees the text; their bodies are then treated by the command that
// receives them (see parseCommand).

import { posix } from "node:path";
import type { GateDeclarations } from "./gates.ts";
import { BRIEF_HEADER_FORM, parseBrief } from "../loop-state/core.ts";
import { subagentCallView, subagentFields } from "./subagent-view.ts";
import { guardBlock, stripGuardPrefix } from "./guard-tag.ts";

export type Role = "root" | "lane";

export interface Decision {
  /** True when the call must be blocked. */
  block: boolean;
  /** Model-facing reason, set whenever block is true. */
  reason?: string;
  /** Retained for root.ts's notify path. The rules never set it since the
   *  Design decision: unparseable input gets the fallback scan and
   *  is either blocked or allowed silently. */
  warning?: string;
}

function allow(): Decision {
  return { block: false };
}

function block(reason: string): Decision {
  return guardBlock("loop-rule", reason);
}

// ---------------------------------------------------------------------------
// The agent set (SEAMS.md "Roles"): the only names the root may spawn. Frozen; a change here means
// re-freezing SEAMS.md first. `senior` is the only parent (depth 2); the rest are leaves. The
// export keeps its C3 name for the callers that import it.
// ---------------------------------------------------------------------------
export const C3_AGENTS: ReadonlySet<string> = new Set(["worker", "composer", "senior", "senior-escalation", "reviewer", "scout"]);

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

/** `target` is set on a `redir` op: the word a redirection writes to (`>`, `>>`, `>|`, `&>`,
 *  `<>`, `N>&M`). An input redirection (`<`, `N<`, `<&N`) carries no target; it sets `input` and
 *  `source`, the word it reads from.
 *  `stdout` is set when an output redirection targets fd 1 (bare `>`, `1>`, `&>`, `>&`, `>>`, `1>>`),
 *  not stderr (`2>/dev/null`) or another descriptor. */
type Op = { op: string; target?: string; source?: string; input?: true; stdout?: true };
type Token = string | Op;

function isOp(tok: Token): tok is Op {
  return typeof tok === "object" && tok !== null && "op" in tok;
}

/** Lex one shell command string into words and control operators.
 *
 * Recognises `;`, `&&`, `||`, `|`, `\n`, a bare background `&` and unquoted
 * `(` / `)` (subshells, function definitions, case arms) as operators.
 * Redirect operators (`<`, `>`, `>>`, `>|`, `<>`) and their file word become one
 * `redir` op (carrying the target for a write), never a command word; an
 * unquoted all-digit word written right before the operator is its fd number
 * and is dropped with it. An `&` immediately adjacent to `>` (covers `>&`, `&>`,
 * `N>&M`) is treated as part of a redirect, never as the background operator. Heredocs
 * and here-strings are replaced by placeholder words in stripHeredocs before
 * this runs; a `<<` that still reaches the lexer means the pre-pass did not
 * recognise it and fails the lex (return null): the caller falls back to the
 * text scan.
 */
const STDOUT_DEVICE_PATHS = new Set(["/dev/stdout", "/dev/fd/1", "/proc/self/fd/1"]);

function lex(command: string): Token[] | null {
  const tokens: Token[] = [];
  let word = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  // Set after a redirection operator: the next word is its file, not a command word.
  let redirect: "in" | "out" | null = null;
  let redirectFd: number | null = null;
  let redirectDup = false;
  // The current word has (or had) quoted characters: never an fd number.
  let wordQuoted = false;
  let i = 0;
  const n = command.length;

  const flush = () => {
    if (started) {
      if (redirect) {
        const isStdoutFile =
          redirect === "out" &&
          !redirectDup &&
          (redirectFd === null || redirectFd === 1) &&
          !STDOUT_DEVICE_PATHS.has(word);
        tokens.push({
          op: "redir",
          ...(redirect === "out" ? { target: word } : { input: true as const, source: word }),
          ...(isStdoutFile ? { stdout: true as const } : {}),
        });
      } else {
        tokens.push(word);
      }
      redirect = null;
      redirectFd = null;
      redirectDup = false;
      word = "";
      started = false;
      wordQuoted = false;
    }
  };
  const pushOp = (op: string) => {
    redirect = null;
    redirectFd = null;
    redirectDup = false;
    tokens.push({ op });
  };
  /** At a redirection operator: record and drop an adjacent unquoted fd number, else end the word. */
  const startRedirect = (mode: "in" | "out") => {
    if (started && !wordQuoted && !redirect && /^[0-9]+$/.test(word)) {
      redirectFd = Number(word);
      word = "";
      started = false;
    } else {
      flush();
    }
    redirect = mode === "out" || redirect === "out" ? "out" : "in";
    redirectDup = false;
  };

  while (i < n) {
    const c = command[i];
    if (quote) {
      if (c === quote) {
        quote = null;
        i++;
        continue;
      }
      if (c === "\\" && quote === '"' && i + 1 < n && '$`"\\\n'.includes(command[i + 1])) {
        i++;
        if (command[i] !== "\n") {
          word += command[i];
          started = true;
        }
        i++;
        continue;
      }
      word += c;
      started = true;
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c as '"' | "'";
      started = true;
      wordQuoted = true;
      i++;
      continue;
    }
    if (c === "\\") {
      if (i + 1 >= n) return null; // trailing escape
      i++;
      if (command[i] !== "\n") {
        word += command[i];
        started = true;
        wordQuoted = true;
      }
      i++;
      continue;
    }
    if (c === "#" && !started) {
      const nl = command.indexOf("\n", i);
      i = nl < 0 ? n : nl;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      flush();
      i++;
      continue;
    }
    if (c === "\n") {
      flush();
      pushOp("\n");
      i++;
      continue;
    }
    if (c === ";") {
      flush();
      pushOp(";");
      i++;
      continue;
    }
    if (c === "(" || c === ")") {
      flush();
      pushOp(c);
      i++;
      continue;
    }
    if (c === "|") {
      flush();
      if (command[i + 1] === "|") {
        pushOp("||");
        i += 2;
      } else {
        pushOp("|");
        i += 1;
      }
      continue;
    }
    if (c === "&") {
      const prev = i > 0 ? command[i - 1] : "";
      const next = command[i + 1] ?? "";
      if (prev === ">" || prev === "<" || next === ">") {
        // Part of a redirect (`>&`, `<&`, `&>`, `N>&M`), never a background operator.
        if (prev === ">") redirectDup = true;
        if (next === ">") flush();
        i += 1;
        continue;
      }
      flush();
      if (next === "&") {
        pushOp("&&");
        i += 2;
        continue;
      }
      pushOp("&");
      i += 1;
      continue;
    }
    if (c === "<") {
      if (command[i + 1] === "<") return null; // heredoc unsupported
      startRedirect("in");
      i += 1;
      continue;
    }
    if (c === ">") {
      startRedirect("out");
      i += 1;
      if (command[i] === ">" || command[i] === "|") i += 1; // >> and >|
      continue;
    }
    word += c;
    started = true;
    i++;
  }
  if (quote) return null; // unterminated quote
  flush();
  if (redirect) {
    const isStdoutFile = redirect === "out" && !redirectDup && (redirectFd === null || redirectFd === 1);
    tokens.push({
      op: "redir",
      ...(redirect === "in" ? { input: true as const } : {}),
      ...(isStdoutFile ? { stdout: true as const } : {}),
    });
  } // operator with no file word: keep it out of every segment
  return tokens;
}

type ScopeKind = "subshell" | "brace";

type ScopeEvent =
  | { kind: "push"; opBefore: string; scopeKind: ScopeKind }
  | { kind: "pop"; scopeKind: ScopeKind }
  | { kind: "seg"; index: number; opBefore: string; opAfter: string };

const SUBST_PLACEHOLDER_RE = /\u0000subst_(\d+)\u0000/g;
const BRACE_PREFIX_WORDS = new Set(["{", "!", "if", "then", "elif", "else", "do", "while", "until", "time"]);

function extractSubstIndices(text: string): number[] {
  const indices: number[] = [];
  for (const m of text.matchAll(SUBST_PLACEHOLDER_RE)) {
    indices.push(Number(m[1]));
  }
  return indices;
}

/** Split lexed tokens into segments at `;`, `&&`, `||`, `|`, newline, `&`,
 *  `(`, `)`, and command-position `{` / `}` brace groups.
 *  Returns the segments, whether each one pipes its stdout into the next
 *  (`pipesToNext[i]`), whether each one reads stdin from an input redirection
 *  (`stdinRedirected[i]`), whether a bare background `&` operator occurred,
 *  every file a redirection writes to, shell-scope events for directory/env tracking,
 *  and substitution placeholder indices referenced in each segment (words or redirect targets/sources). */
function splitSegments(tokens: Token[]): {
  segments: string[][];
  pipesToNext: boolean[];
  stdinRedirected: boolean[];
  stdoutRedirected: boolean[];
  hasBackground: boolean;
  writeTargets: string[];
  readTargets: string[];
  scopeEvents: ScopeEvent[];
  segmentSubsts: number[][];
  segmentInputSubsts: number[][];
} {
  const segments: string[][] = [];
  const pipesToNext: boolean[] = [];
  const stdinRedirected: boolean[] = [];
  const stdoutRedirected: boolean[] = [];
  const writeTargets: string[] = [];
  const readTargets: string[] = [];
  const scopeEvents: ScopeEvent[] = [];
  const segmentSubsts: number[][] = [];
  const segmentInputSubsts: number[][] = [];
  const openScopes: ScopeKind[] = [];
  let current: string[] = [];
  let currentSubsts: number[] = [];
  let currentInputSubsts: number[] = [];
  let currentInput = false;
  let currentOutput = false;
  let hasBackground = false;
  let prevOp = "";
  const SEPARATORS = new Set([";", "&&", "||", "|", "\n", "&", "(", ")"]);
  const emitSegment = (opAfter: string) => {
    const index = segments.length;
    segments.push(current);
    pipesToNext.push(opAfter === "|");
    stdinRedirected.push(currentInput);
    stdoutRedirected.push(currentOutput);
    scopeEvents.push({ kind: "seg", index, opBefore: prevOp, opAfter });
    segmentSubsts.push(currentSubsts);
    segmentInputSubsts.push(currentInputSubsts);
    current = [];
    currentSubsts = [];
    currentInputSubsts = [];
    currentInput = false;
    currentOutput = false;
  };
  for (const tok of tokens) {
    if (isOp(tok) && tok.op === "redir") {
      if (tok.target !== undefined) {
        writeTargets.push(tok.target);
        currentSubsts.push(...extractSubstIndices(tok.target));
      }
      if (tok.source !== undefined) {
        readTargets.push(tok.source);
        const sourceSubsts = extractSubstIndices(tok.source);
        currentSubsts.push(...sourceSubsts);
        if (tok.input) currentInputSubsts.push(...sourceSubsts);
      }
      if (tok.input) currentInput = true;
      if (tok.stdout) currentOutput = true;
    } else if (isOp(tok) && SEPARATORS.has(tok.op)) {
      if (tok.op === "&") hasBackground = true;
      if (current.length || currentInput || currentOutput) emitSegment(tok.op);
      if (tok.op === "(") {
        openScopes.push("subshell");
        scopeEvents.push({ kind: "push", opBefore: prevOp, scopeKind: "subshell" });
      } else if (tok.op === ")") {
        const subIdx = openScopes.lastIndexOf("subshell");
        if (subIdx >= 0) openScopes.length = subIdx;
        scopeEvents.push({ kind: "pop", scopeKind: "subshell" });
      }
      prevOp = tok.op === "(" || tok.op === ")" ? "" : tok.op;
    } else if (!isOp(tok) && tok === "{" && !currentInput && !currentOutput && current.every((w) => BRACE_PREFIX_WORDS.has(w))) {
      openScopes.push("brace");
      scopeEvents.push({ kind: "push", opBefore: prevOp, scopeKind: "brace" });
      current = [];
      currentSubsts = [];
      currentInputSubsts = [];
      prevOp = "";
    } else if (!isOp(tok) && tok === "}" && !currentInput && !currentOutput && current.length === 0 && openScopes[openScopes.length - 1] === "brace") {
      openScopes.pop();
      scopeEvents.push({ kind: "pop", scopeKind: "brace" });
      prevOp = "";
    } else if (!isOp(tok)) {
      current.push(tok);
      currentSubsts.push(...extractSubstIndices(tok));
    }
  }
  if (current.length || currentInput || currentOutput) emitSegment("");
  return { segments, pipesToNext, stdinRedirected, stdoutRedirected, hasBackground, writeTargets, readTargets, scopeEvents, segmentSubsts, segmentInputSubsts };
}

// ---------------------------------------------------------------------------
// Heredocs (`<<WORD`, `<<'WORD'`, `<<"WORD"`, `<<\WORD`, `<<-WORD`) and
// here-strings (`<<<word`), first-live-loop fix.
//
// stripHeredocs runs on the raw text before every other stage. It tracks shell
// quoting (single, double, ANSI-C `$'...'`, backslash), `$(...)`/`(...)`/
// backtick nesting and comments, so a `<<` inside a string is never taken for
// an operator. Each unquoted heredoc operator and its delimiter word become a
// placeholder word; at the next unquoted newline the pending bodies are cut
// out line by line up to their exact delimiter line (after leading-tab
// stripping for `<<-`). A heredoc with no delimiter line before the end of the
// input is unterminated and fails the parse (bash would accept it with a
// warning; this fence fails closed instead). Each `<<<` becomes a marker word
// immediately before the here-string's own word, which stays in the text so
// the normal stages still extract any substitution inside it.
//
// The bodies live in a ParseContext shared across one whole parse tree, so a
// placeholder inside a `$(...)` resolves after extraction. parseCommand then
// decides what a body means from the command that receives it.
// ---------------------------------------------------------------------------

interface HeredocBody {
  body: string;
  /** Delimiter had any quoting: the body is literal, no expansion at all. */
  quoted: boolean;
}

interface ParseContext {
  heredocs: HeredocBody[];
}

// The parser's own placeholder words are NUL-delimited. No typed command can contain NUL (it is
// refused up front), and quote splicing cannot produce one, so they can never be forged.
const NUL = "\u0000";
const HEREDOC_PLACEHOLDER = /^\u0000heredoc_(\d+)\u0000$/;
const HERESTRING_MARKER = `${NUL}herestring${NUL}`;

type ScanContext = "sq" | "dq" | "ansi" | "bt" | "subst" | "paren";

/** Characters that end an unquoted heredoc delimiter word. */
const WORD_BREAK = " \t\r\n;&|()<>";
/** Characters after which an unquoted `#` starts a comment. Deliberately
 *  narrower than bash where unsure: a `#` wrongly kept is harmless text, a
 *  `#` wrongly taken as a comment would hide the rest of the line. */
const COMMENT_MAY_FOLLOW = " \t\r\n;&|(";

function stripHeredocs(command: string, ctx: ParseContext): string | null {
  let out = "";
  const stack: ScanContext[] = [];
  const pending: { index: number; delim: string; stripTabs: boolean }[] = [];
  let atWordStart = true;
  let i = 0;
  const n = command.length;

  /** Reads the heredoc delimiter word starting at `j` (after `<<`/`<<-` and
   *  blanks). Any quoting anywhere in the word makes the body literal. */
  const readDelimiter = (start: number): { delim: string; quoted: boolean; next: number } | null => {
    let j = start;
    let delim = "";
    let quoted = false;
    while (j < n) {
      const d = command[j];
      if (WORD_BREAK.includes(d)) break;
      if (d === "'") {
        const end = command.indexOf("'", j + 1);
        if (end < 0) return null;
        delim += command.slice(j + 1, end);
        quoted = true;
        j = end + 1;
        continue;
      }
      if (d === '"') {
        let k = j + 1;
        while (k < n && command[k] !== '"') {
          if (command[k] === "\\" && k + 1 < n && '$`"\\\n'.includes(command[k + 1])) k++;
          delim += command[k];
          k++;
        }
        if (k >= n) return null;
        quoted = true;
        j = k + 1;
        continue;
      }
      if (d === "\\") {
        if (j + 1 >= n) return null;
        delim += command[j + 1];
        quoted = true;
        j += 2;
        continue;
      }
      // A substitution-shaped delimiter is never a plain mistake; refuse it.
      if (d === "`" || (d === "$" && (command[j + 1] === "(" || command[j + 1] === "'"))) return null;
      delim += d;
      j++;
    }
    if (delim.length === 0) return null;
    return { delim, quoted, next: j };
  };

  /** Consumes one heredoc body starting at `start` (the first body line).
   *  Returns the body and the index just past its delimiter line. */
  const readBody = (start: number, delim: string, stripTabs: boolean): { body: string; next: number } | null => {
    const lines: string[] = [];
    let pos = start;
    while (pos <= n) {
      if (pos === n) return null; // no delimiter line: unterminated
      const nl = command.indexOf("\n", pos);
      const lineEnd = nl < 0 ? n : nl;
      let line = command.slice(pos, lineEnd);
      if (stripTabs) line = line.replace(/^\t+/, "");
      if (line === delim) return { body: lines.join("\n"), next: nl < 0 ? n : nl + 1 };
      lines.push(line);
      if (nl < 0) return null;
      pos = nl + 1;
    }
    return null;
  };

  while (i < n) {
    const c = command[i];
    const top = stack[stack.length - 1];

    if (top === "sq") {
      out += c;
      if (c === "'") stack.pop();
      i++;
      continue;
    }
    if (top === "ansi") {
      if (c === "\\" && i + 1 < n) {
        out += c + command[i + 1];
        i += 2;
        continue;
      }
      out += c;
      if (c === "'") stack.pop();
      i++;
      continue;
    }
    if (top === "dq") {
      if (c === "\\" && i + 1 < n) {
        out += c + command[i + 1];
        i += 2;
        continue;
      }
      if (c === '"') stack.pop();
      else if (c === "$" && command[i + 1] === "(") {
        stack.push("subst");
        out += "$(";
        i += 2;
        atWordStart = true;
        continue;
      } else if (c === "`") {
        stack.push("bt");
        out += c;
        i++;
        atWordStart = true;
        continue;
      }
      out += c;
      i++;
      continue;
    }

    // Unquoted: top level, inside $(...), (...) or backticks.
    if (c === "\\") {
      out += i + 1 < n ? c + command[i + 1] : c;
      i += 2;
      atWordStart = false;
      continue;
    }
    if (c === "#" && atWordStart) {
      // A comment runs to the end of the line; it is dropped (the lexer drops
      // it too), so an apostrophe in it cannot unbalance a later stage.
      const nl = command.indexOf("\n", i);
      i = nl < 0 ? n : nl;
      continue;
    }
    if (c === "<" && command[i + 1] === "<") {
      if (command[i + 2] === "<") {
        out += ` ${HERESTRING_MARKER} `;
        i += 3;
        atWordStart = true;
        continue;
      }
      let j = i + 2;
      let stripTabs = false;
      if (command[j] === "-") {
        stripTabs = true;
        j++;
      }
      while (j < n && (command[j] === " " || command[j] === "\t")) j++;
      const word = readDelimiter(j);
      if (!word) return null;
      const index = ctx.heredocs.length;
      ctx.heredocs.push({ body: "", quoted: word.quoted });
      pending.push({ index, delim: word.delim, stripTabs });
      out += ` ${NUL}heredoc_${index}${NUL} `;
      i = word.next;
      atWordStart = true;
      continue;
    }
    if (c === "\n") {
      out += c;
      i++;
      atWordStart = true;
      while (pending.length) {
        const h = pending.shift()!;
        const read = readBody(i, h.delim, h.stripTabs);
        if (!read) return null;
        ctx.heredocs[h.index].body = read.body;
        i = read.next;
      }
      continue;
    }
    if (c === "'") {
      stack.push("sq");
    } else if (c === "$" && command[i + 1] === "'") {
      stack.push("ansi");
      out += "$'";
      i += 2;
      atWordStart = false;
      continue;
    } else if (c === '"') {
      stack.push("dq");
    } else if (c === "`") {
      if (top === "bt") stack.pop();
      else {
        stack.push("bt");
        out += c;
        i++;
        atWordStart = true;
        continue;
      }
    } else if (c === "$" && command[i + 1] === "(") {
      stack.push("subst");
      out += "$(";
      i += 2;
      atWordStart = true;
      continue;
    } else if (c === "(") {
      stack.push("paren");
    } else if (c === ")") {
      if (top === "subst" || top === "paren") stack.pop();
    }
    out += c;
    i++;
    // Only a blank or a command-separating character starts a new word. After
    // a closing `)`, backtick or quote the word continues, so a `#` there is
    // literal text, never a comment (`$(true)# ; cmd` still runs `cmd`).
    atWordStart = COMMENT_MAY_FOLLOW.includes(c);
  }

  if (stack.length || pending.length) return null;
  return out;
}

/** The `$(...)` and backtick commands inside an UNQUOTED-delimiter heredoc
 *  body, which the outer shell runs whatever command receives the body.
 *  Quotes are not special in a heredoc body (`'$(x)'` still runs `x`); only a
 *  backslash escapes. Null when a substitution is unbalanced. */
function extractBodySubstitutions(body: string): string[] | null {
  const inner: string[] = [];
  let i = 0;
  const n = body.length;
  while (i < n) {
    const c = body[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "$" && body[i + 1] === "(") {
      const start = i + 2;
      let depth = 1;
      let j = start;
      while (j < n && depth > 0) {
        if (body[j] === "(") depth++;
        else if (body[j] === ")") depth--;
        if (depth > 0) j++;
      }
      if (depth !== 0) return null;
      inner.push(body.slice(start, j));
      i = j + 1;
      continue;
    }
    if (c === "`") {
      let j = i + 1;
      while (j < n && body[j] !== "`") j += body[j] === "\\" ? 2 : 1;
      if (j >= n) return null;
      inner.push(body.slice(i + 1, j));
      i = j + 1;
      continue;
    }
    i++;
  }
  return inner;
}

/** What a shell reading an unquoted-delimiter body actually receives: the
 *  outer shell removes `\` before `$`, backtick and `\`, and drops `\`-newline
 *  (so `\$(x)` reaches the inner shell as a live `$(x)`). */
function unescapeHeredocBody(body: string): string {
  return body.replace(/\\([$`\\\n])/g, (_m, ch: string) => (ch === "\n" ? "" : ch));
}

// ---------------------------------------------------------------------------
// $(...) and backtick substitution extraction (C4 item 5: "inspect $(...) and
// backtick contents"). Scans the raw string tracking quote state.
//
// Only a single quote makes shell content literal: `'$(...)' ` and `` '`...`' ``
// are real shell text, never expanded, so they are left alone. A DOUBLE quote
// does NOT suppress `$(...)`/backtick expansion (matching real shell
// semantics: `echo "$(git push --force)"` runs the substitution), so this
// scans and extracts them from inside double quotes too, correcting an
// earlier version of this function that wrongly treated both quote kinds as
// literal (course correction, main thread, 2026-09-27) - that version let
// `echo "$(git push --force)"` and `` echo "`nohup x &`" `` past every check.
//
// Replaces each top-level substitution with an inert placeholder word and
// returns the extracted inner command texts for recursive parsing.
// ---------------------------------------------------------------------------

type SubstKind = "subst" | "proc_in" | "proc_out";

function extractSubstitutions(command: string): { text: string; inner: string[]; innerKinds: SubstKind[] } | null {
  let out = "";
  const inner: string[] = [];
  const innerKinds: SubstKind[] = [];
  let quote: '"' | "'" | null = null;
  let i = 0;
  const n = command.length;
  let placeholderIndex = 0;

  const extractDollarParen = (kind: SubstKind): boolean => {
    // Precondition: command[i] is "$", "<" or ">" and command[i+1] === "(".
    const start = i + 2;
    let depth = 1;
    let j = start;
    while (j < n && depth > 0) {
      if (command[j] === "(") depth++;
      else if (command[j] === ")") depth--;
      if (depth > 0) j++;
    }
    if (depth !== 0) return false; // unbalanced
    inner.push(command.slice(start, j));
    innerKinds.push(kind);
    out += `${NUL}subst_${placeholderIndex++}${NUL}`;
    i = j + 1;
    return true;
  };

  const extractBacktick = (): boolean => {
    // Precondition: command[i] === "`".
    const end = command.indexOf("`", i + 1);
    if (end < 0) return false; // unterminated
    inner.push(command.slice(i + 1, end));
    innerKinds.push("subst");
    out += `${NUL}subst_${placeholderIndex++}${NUL}`;
    i = end + 1;
    return true;
  };

  while (i < n) {
    const c = command[i];
    if (quote === "'") {
      // Single quotes: fully literal, no escapes, no substitution.
      out += c;
      if (c === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      if (c === "\\" && i + 1 < n) {
        out += c + command[i + 1];
        i += 2;
        continue;
      }
      if (c === '"') {
        out += c;
        quote = null;
        i++;
        continue;
      }
      if (c === "$" && command[i + 1] === "(") {
        if (!extractDollarParen("subst")) return null;
        continue;
      }
      if (c === "`") {
        if (!extractBacktick()) return null;
        continue;
      }
      out += c;
      i++;
      continue;
    }
    // Unquoted.
    if (c === "'" || c === '"') {
      quote = c as '"' | "'";
      out += c;
      i++;
      continue;
    }
    if (c === "\\" && i + 1 < n) {
      out += c + command[i + 1];
      i += 2;
      continue;
    }
    if (c === "$" && command[i + 1] === "(") {
      if (!extractDollarParen("subst")) return null;
      continue;
    }
    if ((c === "<" || c === ">") && command[i + 1] === "(") {
      // Process substitution `<(...)`/`>(...)` (unquoted only): the inner
      // command runs, so it is extracted and evaluated like `$(...)`. The
      // leading `<`/`>` is consumed with it, never left as a redirect.
      if (!extractDollarParen(c === "<" ? "proc_in" : "proc_out")) return null;
      continue;
    }
    if (c === "`") {
      if (!extractBacktick()) return null;
      continue;
    }
    out += c;
    i++;
  }
  if (quote) return null;
  return { text: out, inner, innerKinds };
}

/** Defense in depth for the extraction above: after replacing every
 *  unquoted/double-quoted `$(...)` and backtick span with a placeholder, the
 *  only place a raw `$(` or backtick may legitimately remain is inside a
 *  single-quoted literal (real shell text, never expanded). Scanning only for
 *  single-quote state and finding either construct outside one means
 *  extraction missed something - an unforeseen construct, not a proven-safe
 *  literal - so for lanes the parse fails and the fallback text scan decides. */
export function hasUnextractedSubstitution(text: string): boolean {
  let inSingleQuote = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inSingleQuote) {
      if (c === "'") inSingleQuote = false;
      continue;
    }
    if (c === "'") {
      inSingleQuote = true;
      continue;
    }
    if (c === "$" && text[i + 1] === "(") return true;
    if (c === "`") return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Prefix stripping: env / command / nice / timeout / xargs wrappers and leading
// `VAR=value` assignments (C4 item 5: "strip env, command, nice, timeout, xargs
// prefixes").
// ---------------------------------------------------------------------------

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

// Wrapper commands to strip to reach the effective command (C4 item 5, extended
// by a course correction from the main thread, 2026-09-27, to also cover
// `time`, `exec`, `sudo`, `doas`, `stdbuf`, `ionice`, `chrt`, `taskset`,
// `unbuffer`, `setpriv`). Each maps to its value-taking flags (a flag whose
// argument is a separate following token, not `--flag=value`).
const VALUE_FLAGS: Record<string, Set<string>> = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-a", "--argv0", "-f", "--file"]),
  nice: new Set(["-n", "--adjustment"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  xargs: new Set([
    "-I", "-L", "-n", "-P", "-s", "-a", "-d", "-E",
    "--max-args", "--max-procs", "--max-chars", "--arg-file", "--delimiter",
  ]),
  time: new Set(["-o", "--output", "-f", "--format"]),
  exec: new Set(["-a"]),
  sudo: new Set([
    "-u", "--user", "-U", "--other-user", "-g", "--group", "-h", "--host", "-p", "--prompt",
    "-C", "--close-from", "-D", "--chdir", "-R", "--chroot", "-r", "--role", "-t", "--type",
    "-T", "--timeout", "--command-timeout",
  ]),
  doas: new Set(["-u", "-C"]),
  stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"]),
  // chrt and taskset take their own positional argument (priority / cpu mask)
  // before the wrapped command, handled by SKIP_POSITIONAL_AFTER_FLAGS below,
  // like timeout's duration; their flags themselves are all no-value in the
  // common "wrap a command" invocation form.
  chrt: new Set(),
  taskset: new Set(),
  unbuffer: new Set(),
  // setpriv's options are practically always self-contained `--flag=value`
  // tokens, so an empty value-flag set is the safe default: treating a
  // no-value setpriv flag as value-taking would wrongly eat the real command.
  setpriv: new Set(),
};

const WRAPPER_COMMANDS = new Set(Object.keys(VALUE_FLAGS));

// timeout's duration, chrt's priority and taskset's cpu mask are each one
// bare positional argument between the flags and the wrapped command.
const SKIP_POSITIONAL_AFTER_FLAGS = new Set(["timeout", "chrt", "taskset"]);

export function basename(token: string): string {
  const parts = token.split("/");
  return parts[parts.length - 1];
}

function splitEnvString(raw: string): string[] | null {
  const lexed = lex(raw);
  if (!lexed) return null;
  const words: string[] = [];
  for (const tok of lexed) {
    if (isOp(tok)) return null;
    words.push(tok);
  }
  return words;
}

const SUDO_VALUE_SHORT = new Set(["C", "D", "g", "h", "p", "R", "r", "t", "T", "u", "U"]);
const SUDO_NON_EXEC_SHORT = new Set(["K", "l", "v", "V", "e"]);
const SUDO_NON_EXEC_LONG = new Set(["--remove-timestamp", "--list", "--validate", "--version", "--edit", "--help"]);
const ENV_VALUE_SHORT = new Set(["u", "C", "a", "f"]);

interface WrapperEffects {
  envCleared: boolean;
  envUnset: Set<string>;
  localStartup: Map<string, string>;
  sudoStartsShell: boolean;
}

function stripOneWrapper(tokens: string[], effects?: WrapperEffects): string[] | null {
  if (tokens.length === 0) return null;
  if (ASSIGNMENT.test(tokens[0])) {
    if (effects) {
      const eq = tokens[0].indexOf("=");
      const name = tokens[0].slice(0, eq);
      if (SHELL_STARTUP_VARIABLES.has(name)) effects.localStartup.set(name, tokens[0].slice(eq + 1));
    }
    return tokens.slice(1);
  }
  const head = basename(tokens[0]);
  if (head === "builtin") {
    const rest = tokens.slice(1);
    return rest[0] === "--" ? rest.slice(1) : rest;
  }
  if (head === "command") {
    let idx = 1;
    while (idx < tokens.length && tokens[idx].startsWith("-") && tokens[idx] !== "--") {
      // `command -v` / `command -V` inspect without running.
      if (tokens[idx].slice(1).includes("v") || tokens[idx].slice(1).includes("V")) return null;
      idx++;
    }
    if (tokens[idx] === "--") idx++;
    return tokens.slice(idx);
  }
  if (WRAPPER_COMMANDS.has(head)) {
    const valueFlags = VALUE_FLAGS[head];
    let idx = 1;
    let sudoShell = false;
    let sudoNonExec = false;
    while (idx < tokens.length && tokens[idx].startsWith("-") && tokens[idx] !== "--") {
      const tok = tokens[idx];
      if (head === "env") {
        if (tok === "-" || tok === "--ignore-environment") {
          if (effects) {
            effects.envCleared = true;
            effects.envUnset.clear();
            effects.localStartup.clear();
          }
          idx++;
          continue;
        }
        if (tok === "--unset" || tok.startsWith("--unset=")) {
          const unsetName = tok === "--unset" ? (tokens[idx + 1] ?? "") : tok.slice("--unset=".length);
          if (effects) {
            effects.envUnset.add(unsetName);
            effects.localStartup.delete(unsetName);
          }
          idx += tok === "--unset" ? 2 : 1;
          continue;
        }
        if (tok === "--split-string" || tok.startsWith("--split-string=")) {
          const rawSplit = tok.startsWith("--split-string=") ? tok.slice("--split-string=".length) : (tokens[idx + 1] ?? "");
          idx += tok.startsWith("--split-string=") ? 1 : 2;
          const pieces = splitEnvString(rawSplit);
          if (!pieces) return null;
          return [...pieces, ...tokens.slice(idx)];
        }
        if (!tok.startsWith("--")) {
          const letters = tok.slice(1);
          let splitPiece: string[] | null = null;
          for (let k = 0; k < letters.length; k++) {
            const ch = letters[k];
            if (ch === "i") {
              if (effects) {
                effects.envCleared = true;
                effects.envUnset.clear();
                effects.localStartup.clear();
              }
            } else if (ch === "u") {
              const unsetName = k + 1 < letters.length ? letters.slice(k + 1) : (tokens[idx + 1] ?? "");
              if (effects) {
                effects.envUnset.add(unsetName);
                effects.localStartup.delete(unsetName);
              }
              if (k + 1 === letters.length) idx++;
              break;
            } else if (ch === "S") {
              const rawSplit = k + 1 < letters.length ? letters.slice(k + 1) : (tokens[idx + 1] ?? "");
              if (k + 1 === letters.length) idx++;
              idx++;
              splitPiece = splitEnvString(rawSplit);
              if (!splitPiece) return null;
              return [...splitPiece, ...tokens.slice(idx)];
            } else if (ENV_VALUE_SHORT.has(ch)) {
              if (k + 1 === letters.length) idx++;
              break;
            }
          }
          idx++;
          continue;
        }
      }
      if (head === "sudo") {
        if (tok === "--shell" || tok === "--login") {
          sudoShell = true;
          idx++;
          continue;
        }
        if (SUDO_NON_EXEC_LONG.has(tok)) {
          sudoNonExec = true;
          idx++;
          continue;
        }
        if (tok === "-h" && idx + 1 >= tokens.length) {
          // Bare `sudo -h` with no trailing host/command is `--help` (non-executing).
          sudoNonExec = true;
          idx++;
          continue;
        }
        if (!tok.startsWith("--")) {
          const letters = tok.slice(1);
          for (let k = 0; k < letters.length; k++) {
            const ch = letters[k];
            if (ch === "s" || ch === "i") sudoShell = true;
            else if (SUDO_NON_EXEC_SHORT.has(ch)) sudoNonExec = true;
            else if (SUDO_VALUE_SHORT.has(ch)) {
              if (ch === "h" && k + 1 === letters.length && idx + 1 >= tokens.length) {
                sudoNonExec = true;
              } else if (k + 1 === letters.length) {
                idx++;
              }
              break;
            }
          }
          idx++;
          continue;
        }
      }
      const flag = tok.split("=")[0];
      const takesValue = valueFlags.has(flag) && !tok.includes("=");
      idx++;
      if (takesValue) idx++;
    }
    if (tokens[idx] === "--") idx++;
    if (SKIP_POSITIONAL_AFTER_FLAGS.has(head)) {
      // Skip the duration/priority/mask argument itself.
      if (idx < tokens.length) idx++;
    }
    const rest = tokens.slice(idx);
    if (effects && head === "sudo" && sudoShell && !sudoNonExec && rest.length === 0) {
      effects.sudoStartsShell = true;
    }
    return rest;
  }
  return null;
}

function analyzeWrappers(tokens: string[]): { stripped: string[]; effects: WrapperEffects } {
  const effects: WrapperEffects = {
    envCleared: false,
    envUnset: new Set(),
    localStartup: new Map(),
    sudoStartsShell: false,
  };
  let current = tokens;
  for (let guard = 0; guard < 16; guard++) {
    const next = stripOneWrapper(current, effects);
    if (next === null) return { stripped: current, effects };
    current = next;
  }
  return { stripped: current, effects };
}

/** Repeatedly strip assignment/env/command/nice/timeout/xargs prefixes to
 *  reach the effective command tokens. */
export function stripWrappers(tokens: string[]): string[] {
  return analyzeWrappers(tokens).stripped;
}

// ---------------------------------------------------------------------------
// `bash -c` / `sh -c` (and zsh/dash/ksh) unwrap, matching the shared
// backlog-guard.py's SHELL_BINARIES set for consistency across guards.
// ---------------------------------------------------------------------------

const SHELL_BINARIES = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const SHELL_LONG_VALUE_OPTIONS = new Set(["--rcfile", "--init-file"]);

function hasDashC(tokens: string[]): number {
  // Returns the index of the string argument following a -c-ish flag, or -1.
  let i = 0;
  let commandFlag = false;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "--") {
      i += 1;
      break;
    }
    const sign = t[0];
    // `+o`/`+O` are bash's option-DISABLE form (e.g. `set +o pipefail`),
    // syntactically identical to `-o`/`-O` for scanning purposes (CodeRabbit
    // finding, main-thread course correction, 2026-09-27).
    if (sign !== "-" && sign !== "+") break; // reached a positional argument
    if (sign === "-" && t.startsWith("--")) {
      i += SHELL_LONG_VALUE_OPTIONS.has(t) ? 2 : 1;
      continue;
    }
    const flags = t.slice(1);
    if (flags.includes("c")) {
      // bash reads `+c` as `-c`: either runs a command string.
      commandFlag = true;
    }
    let extra = 0;
    for (const ch of flags) {
      if (ch === "o" || ch === "O") extra += 1;
    }
    i += 1 + extra;
    if (commandFlag && extra === 0 && (tokens[i] === "--" || (tokens[i] !== undefined && tokens[i][0] !== "-" && tokens[i][0] !== "+"))) {
      if (tokens[i] === "--") i += 1;
      return i < tokens.length ? i : -1;
    }
  }
  return commandFlag && i < tokens.length ? i : -1;
}

/** If `tokens` (already wrapper-stripped) is a shell invoked with a -c-ish
 *  flag, return the string argument to recursively parse. Otherwise null. */
function unwrapShellC(tokens: string[]): string | null {
  if (tokens.length === 0) return null;
  const head = basename(tokens[0]);
  if (!SHELL_BINARIES.has(head)) return null;
  const idx = hasDashC(tokens.slice(1));
  if (idx < 0) return null;
  return tokens.slice(1)[idx] ?? null;
}

// ---------------------------------------------------------------------------
// Shell reserved words: parse what is cheap.
// A segment's leading opener words are stripped so the real command is its
// head (`do git push -f`, `if ! git ...`, `{ git ...`); a segment that starts
// with a closer holds only redirect targets after it (`} > file`, `done <
// <(cmd)`) and is dropped. The command inside a process substitution after a
// closer is extracted separately and still evaluated.
// ---------------------------------------------------------------------------

const RESERVED_OPENERS = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until"]);
const RESERVED_CLOSERS = new Set(["}", "fi", "done", "esac"]);

export function stripReservedWords(tokens: string[]): string[] {
  let k = 0;
  while (k < tokens.length && RESERVED_OPENERS.has(tokens[k])) k++;
  if (k < tokens.length && RESERVED_CLOSERS.has(tokens[k])) return [];
  return tokens.slice(k);
}

// ---------------------------------------------------------------------------
// Top-level parser
// ---------------------------------------------------------------------------

export interface DirState {
  currentDir: string | undefined;
  relSubdir: string | undefined;
}

function applyDirStep(state: DirState, target: string | undefined): DirState {
  if (!target || target.startsWith("-") || target.startsWith("~") || /[$`*?\\{]/.test(target)) {
    return { currentDir: undefined, relSubdir: undefined };
  }
  if (target.startsWith("/")) {
    return { currentDir: posix.normalize(target), relSubdir: "" };
  }
  return {
    currentDir: state.currentDir !== undefined ? posix.resolve(state.currentDir, target) : undefined,
    relSubdir: normalisePosix(target, state.relSubdir ?? ""),
  };
}

function dedupeDirs(states: DirState[]): DirState[] {
  const seen = new Set<string>();
  const out: DirState[] = [];
  for (const s of states) {
    const key = `${s.currentDir ?? "<undef>"}\0${s.relSubdir ?? "<undef>"}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(s);
    }
  }
  return out.length > 16 ? [{ currentDir: undefined, relSubdir: undefined }] : out;
}

function hasExternalWrapperBeforeCommand(rawSegment: string[]): boolean {
  let current = rawSegment;
  for (let guard = 0; guard < 16 && current.length > 0; guard++) {
    if (ASSIGNMENT.test(current[0])) {
      current = current.slice(1);
      continue;
    }
    const head = basename(current[0]);
    if (WRAPPER_COMMANDS.has(head)) return true;
    if (head === "builtin") {
      const rest = current.slice(1);
      current = rest[0] === "--" ? rest.slice(1) : rest;
      continue;
    }
    if (head === "command") {
      let idx = 1;
      while (idx < current.length && current[idx].startsWith("-") && current[idx] !== "--") idx++;
      if (current[idx] === "--") idx++;
      current = current.slice(idx);
      continue;
    }
    break;
  }
  return false;
}

export interface ParsedCommand {
  /** Every segment that needs rule-checking: original segments plus the
   *  recursively unwrapped contents of `bash -c`/substitutions and of any
   *  heredoc or here-string a shell reads as its script. */
  segments: string[][];
  hasBackgroundOperator: boolean;
  /** Script texts a heredoc or here-string feeds to an interpreter reading
   *  its script from stdin (`python3 - <<EOF`, `cat <<EOF | node`). Not
   *  blocked as such; evaluateBashCommand gives each the fallback text scan. */
  interpreterScripts: string[];
  /** Every file an output redirection writes to, nested parses included. */
  writeTargets: string[];
  /** Every file an input redirection reads from, nested parses included. */
  readTargets: string[];
  /** The entries of `segments` (the same array objects) whose stdin is an input redirection
   *  (`< file`, `N< file`, `<&N`), nested parses included. */
  stdinRedirectedSegments: string[][];
  /** Literal arguments from `echo`/`printf` piped directly into an interpreter reading stdin. */
  pipedInterpreterInputs: string[];
  /** Scoped directory states each recorded segment may run in (subshells, pipelines and `bash -c`
   *  inherit parent directories without leaking their `cd` back to the parent shell). */
  segmentDirs: Map<string[], DirState[]>;
}

const MAX_DEPTH = 8;

/** One stdin input attached to a segment: a heredoc body or a here-string. */
interface StdinInput {
  text: string;
  /** Unquoted-delimiter heredoc: the outer shell expands the body. */
  expandable: boolean;
  /** What an `echo` or `printf` printed: its exact output when certain, and its strict readings. */
  printed?: PrintedOutput;
  /** Exact stdout stream texts (including newlines) for combining multiple commands in a group. */
  streamTexts?: string[];
  /** Set on the copy the next pipeline stage reads straight from a lone producer run as itself. */
  direct?: boolean;
}

/** `input` as a stage past the next one, or a nested command, reads it: never as exact output. */
function indirect(input: StdinInput): StdinInput {
  return input.direct ? { ...input, direct: false } : input;
}

/** True when a segment's `words` run `head` as itself: only NAME=value assignments before it. */
function runsBare(words: string[], head: string | undefined): boolean {
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i += 1;
  return head !== undefined && words[i] === head;
}

/** The scripts a shell reading `input` runs: an `echo` or `printf` output is its exact output only
 *  when it came `direct` into a shell run bare (`bare`), else all its strict readings. */
function stdinScripts(input: StdinInput, bare: boolean): string[] {
  if (input.printed) {
    return bare && input.direct && input.printed.exact !== null ? [input.printed.exact] : input.printed.strict;
  }
  return [input.expandable ? unescapeHeredocBody(input.text) : input.text];
}

function isProcInPlaceholder(word: string, innerKinds: readonly SubstKind[]): boolean {
  const m = /^\u0000subst_(\d+)\u0000$/.exec(word);
  return m !== null && innerKinds[Number(m[1])] === "proc_in";
}

/** True when `tokens` (wrapper-stripped) is a shell or shell builtin that
 *  would run its stdin as a script. `sudoStartsShell` is set when a `sudo -s`/`-i`
 *  wrapper ended with no command of its own. */
function runsStdinAsScript(
  tokens: string[],
  sudoStartsShell: boolean,
  startupEnv: ReadonlyMap<string, string> = EMPTY_STARTUP_MAP,
  innerKinds: readonly SubstKind[] = [],
): boolean {
  if (tokens.length === 0) return sudoStartsShell;
  const head = basename(tokens[0]);
  if (SHELL_BINARIES.has(head) && shellStartupReadsStdin(tokens.slice(1), startupEnv, innerKinds)) return true;
  if (unwrapShellC(tokens) !== null) return false;
  // `eval` is not here: its text is parsed with this stdin, so it counts only when that text runs it.
  if (head === "source" || head === ".") {
    const operand = tokens[1] === "--" ? tokens[2] : tokens[1];
    return operand !== undefined && !isProcInPlaceholder(operand, innerKinds) && scriptWordReadsStdin(operand);
  }
  return SHELL_BINARIES.has(head) && shellReadsStdin(tokens.slice(1), innerKinds);
}

/** A script operand a shell reads from stdin: stdin's own paths, or one only known when it runs. */
const STDIN_SCRIPT_PATH = /(?:^|\/)(?:dev\/stdin|dev\/fd\/0|proc\/(?:self|thread-self|[0-9]+)\/fd\/0)$/;
const SHELL_VALUE_OPTIONS = new Set(["-o", "+o", "-O", "+O", ...SHELL_LONG_VALUE_OPTIONS]);
/** A startup file a shell runs before its commands, even with -c: named by these options or variables. */
const SHELL_STARTUP_OPTIONS = SHELL_LONG_VALUE_OPTIONS;
const SHELL_STARTUP_VARIABLES = new Set(["BASH_ENV", "ENV"]);

/** True when a shell runs a startup file read from stdin, which it does even with -c: `--rcfile` or
 *  `--init-file` naming stdin, or BASH_ENV or ENV active in `startupEnv` pointing to it. */
function shellStartupReadsStdin(
  args: string[],
  startupEnv: ReadonlyMap<string, string>,
  innerKinds: readonly SubstKind[] = [],
): boolean {
  for (const name of SHELL_STARTUP_VARIABLES) {
    const val = startupEnv.get(name);
    if (val !== undefined && scriptWordReadsStdin(val)) return true;
  }
  return args.some((arg, i) => {
    const equals = arg.indexOf("=");
    const option = equals < 0 ? arg : arg.slice(0, equals);
    const val = equals < 0 ? (args[i + 1] ?? "") : arg.slice(equals + 1);
    return SHELL_STARTUP_OPTIONS.has(option) && !isProcInPlaceholder(val, innerKinds) && scriptWordReadsStdin(val);
  });
}

/** True when a shell's script operand is stdin itself, or a word only known when it runs (a
 *  variable, a substitution placeholder or a process substitution). */
function scriptWordReadsStdin(word: string): boolean {
  return STDIN_SCRIPT_PATH.test(posix.normalize(word)) || /[$`\x00]/.test(word) || word.startsWith("<(") || word.startsWith(">(");
}

function shellScriptOperand(args: string[]): { fromStdin: boolean; scriptArg?: string } {
  let i = 0;
  let fromStdin = false;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--" || arg === "-") {
      i += 1;
      break;
    }
    if (SHELL_VALUE_OPTIONS.has(arg)) {
      i += 2;
      continue;
    }
    if (arg.startsWith("--")) {
      i += 1;
      continue;
    }
    if (arg[0] !== "-" && arg[0] !== "+") break;
    const letters = arg.slice(1);
    // bash reads `+c` and `+s` as `-c` and `-s`. A `-c` with no command string here gets it from a
    // wrapper such as xargs, which builds it from stdin.
    if (letters.includes("c")) {
      const rest = args.slice(i + 1 + [...letters].filter((ch) => ch === "o" || ch === "O").length);
      return { fromStdin: rest.slice(rest[0] === "--" ? 1 : 0).length === 0 };
    }
    if (letters.includes("s")) fromStdin = true;
    i += 1 + [...letters].filter((ch) => ch === "o" || ch === "O").length;
  }
  return { fromStdin, scriptArg: args[i] };
}

/** True when a shell given these arguments reads its commands from stdin: no -c, and no script
 *  file unless -s is given or the script is stdin itself. */
function shellReadsStdin(args: string[], innerKinds: readonly SubstKind[] = []): boolean {
  const { fromStdin, scriptArg } = shellScriptOperand(args);
  return fromStdin || scriptArg === undefined || (!isProcInPlaceholder(scriptArg, innerKinds) && scriptWordReadsStdin(scriptArg));
}

/** Substitution placeholder indices a shell or `source`/`.` command actually executes as a
 *  script or startup file (ignoring extra positional arguments like `$1`). */
function shellExecutedSubstIndices(tokens: string[]): number[] {
  if (tokens.length === 0) return [];
  const head = basename(tokens[0]);
  const args = tokens.slice(1);
  if (head === "source" || head === ".") {
    const operand = args[0] === "--" ? args[1] : args[0];
    return operand ? extractSubstIndices(operand) : [];
  }
  if (!SHELL_BINARIES.has(head)) return [];
  const indices: number[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const eq = arg.indexOf("=");
    const option = eq < 0 ? arg : arg.slice(0, eq);
    if (SHELL_STARTUP_OPTIONS.has(option)) {
      indices.push(...extractSubstIndices(eq < 0 ? (args[i + 1] ?? "") : arg.slice(eq + 1)));
    }
  }
  const { fromStdin, scriptArg } = shellScriptOperand(args);
  if (!fromStdin && scriptArg !== undefined) indices.push(...extractSubstIndices(scriptArg));
  return indices;
}

const PRINTF_ESCAPES: Record<string, string> = {
  "\\": "\\", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", '"': '"', "'": "'", "?": "?",
};
const PRINTF_HEX_DIGITS: Record<string, RegExp> = { x: /^[0-9A-Fa-f]{1,2}/, u: /^[0-9A-Fa-f]{1,4}/, U: /^[0-9A-Fa-f]{1,8}/ };

/** printf's backslash escapes decoded, in its format or (`inArgument`) in a `%b` argument, where
 *  `\0NNN` is octal and `\c` ends all output. */
function printfUnescape(text: string, inArgument = false): { text: string; stopped: boolean } {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "\\" || i + 1 >= text.length) {
      out += text[i];
      i += 1;
      continue;
    }
    const next = text[i + 1];
    if (Object.hasOwn(PRINTF_ESCAPES, next)) {
      out += PRINTF_ESCAPES[next];
      i += 2;
      continue;
    }
    if (inArgument && next === "c") return { text: out, stopped: true };
    if (next >= "0" && next <= "7") {
      const digits = (inArgument && next === "0" ? /^0[0-7]{0,3}/ : /^[0-7]{1,3}/).exec(text.slice(i + 1))?.[0] ?? next;
      out += String.fromCharCode(Number.parseInt(digits, 8) & 0xff);
      i += 1 + digits.length;
      continue;
    }
    const hex = PRINTF_HEX_DIGITS[next]?.exec(text.slice(i + 2))?.[0];
    if (hex) {
      out += String.fromCodePoint(Math.min(Number.parseInt(hex, 16), 0x10ffff));
      i += 2 + hex.length;
      continue;
    }
    out += text.slice(i, i + 2);
    i += 2;
  }
  return { text: out, stopped: false };
}

/** A best guess at what `printf args...` writes, for when the exact output is unknown: escapes
 *  decoded and conversions filled, the format reused while arguments remain; `%q` shell-quotes its argument and `%b` decodes it. Any other
 *  conversion is filled with its argument as written, which holds all the text printf could print.
 *  With `echoEscapes` the format's escapes are read as zsh's printf reads them (`\0NNN` is octal there). */
function printfOutput(argv: string[], echoEscapes = false): string {
  let args = argv;
  if (args[0] === "--") args = args.slice(1);
  if (args.length === 0 || args[0] === "-v") return "";
  const [format, ...rest] = args;
  const spec = /%([-+ #0']*)(\*|[0-9]*)(?:\.(\*|[0-9]*))?([a-zA-Z%]?)/g;
  const pieces: (string | RegExpExecArray)[] = [];
  let last = 0;
  for (const match of format.matchAll(spec)) {
    const index = match.index ?? 0;
    pieces.push(printfUnescape(format.slice(last, index), echoEscapes).text, match as RegExpExecArray);
    last = index + match[0].length;
  }
  pieces.push(printfUnescape(format.slice(last), echoEscapes).text);
  let out = "";
  let pos = 0;
  for (;;) {
    const start = pos;
    for (const piece of pieces) {
      if (typeof piece === "string") {
        out += piece;
        continue;
      }
      const [all, , width, precision, conversion] = piece;
      if (conversion === "" || conversion === "%") {
        out += conversion === "" ? all : "%";
        continue;
      }
      pos += (width === "*" ? 1 : 0) + (precision === "*" ? 1 : 0);
      const argument = rest[pos] ?? "";
      pos += 1;
      if (conversion === "b") {
        const decoded = printfUnescape(argument, true);
        out += decoded.text;
        if (decoded.stopped) return out;
      } else if (conversion === "q" || conversion === "Q") {
        out += `'${argument.replaceAll("'", "'\\''")}'`;
      } else {
        out += argument;
      }
    }
    if (pos === start || pos >= rest.length) return out;
  }
}

/** printf's output as the first shell-stdin check read it: `\n` decoded and every conversion filled
 *  with its argument as written, the format reused while arguments remain. */
function printfVerbatim(args: string[]): string {
  if (args.length === 0) return "";
  const format = args[0].replace(/\\n/g, "\n");
  const conversion = /%(%|[-+ #0-9.]*[a-zA-Z])/g;
  const used = format.match(conversion)?.filter((c) => c !== "%%").length ?? 0;
  const rest = args.slice(1);
  let out = "";
  let next = 0;
  do {
    out += format.replace(conversion, (all) => (all === "%%" ? "%" : (rest[next++] ?? "")));
  } while (used > 0 && next < rest.length);
  return out;
}

/** printf's raw format, the format filled with its arguments and the arguments, one per line: what
 *  the estate guards' first shell-stdin check read. */
function printfCodeView(args: string[]): string {
  if (args.length === 0 || !args[0].includes("%")) return args.join(" ");
  const rest = args.slice(1);
  let next = 0;
  const filled = args[0].replace(/%[-+ #0]*[0-9]*(?:\.[0-9]+)?[a-zA-Z]/g, () =>
    rest.length === 0 ? "" : (rest[next++] ?? rest[rest.length - 1]),
  );
  return [args[0], filled, ...rest].join("\n");
}

/** What a shell reading printf output that is not known exactly runs when that printf mentions AWS:
 *  an AWS call through a profile no one can name, which aws-non-sso denies. */
const PRINTF_UNKNOWN_AWS = "aws --profile '(printf output not known)' sts get-caller-identity";

/** The escapes bash and zsh print alike in a printf format. */
const PRINTF_EXACT_ESCAPES: Record<string, string> = { n: "\n", t: "\t", "\\": "\\" };

/** True when printf output after `prefix` starts a plain shell word: after a separator and outside
 *  quotes, comments, backticks, `$'...'`, heredocs and arithmetic, where any quoting of one word reads
 *  the same. */
function printfQWordSafe(prefix: string): boolean {
  if (["<<", "$'", '$"', "((", "`"].some((mark) => prefix.includes(mark))) return false;
  if (prefix.length > 0 && !" \t\n;&|(=".includes(prefix[prefix.length - 1])) return false;
  let quote = "";
  let comment = false;
  let escaped = false;
  let prev = "\n";
  for (const char of prefix) {
    if (comment) comment = char !== "\n";
    else if (escaped) escaped = false;
    else if (quote === "'") quote = char === "'" ? "" : quote;
    else if (char === "\\") escaped = true;
    else if (quote === '"') quote = char === '"' ? "" : quote;
    else if (char === "'" || char === '"') quote = char;
    else if (char === "#" && " \t\n;&|()".includes(prev)) comment = true;
    prev = char;
  }
  return !quote && !comment && !escaped;
}

/** What `printf args...` writes, when that is certain, else null. Certain means the format holds only
 *  `\n`, `\t` and `\\` escapes, `%%`, `%s` and `%q`, with each `%q` given an argument without control
 *  characters where it starts a plain word (there a single-quoted copy reads as bash's and zsh's own
 *  quoting does). Anything else (`%c`, `%b`, flags, widths, precisions, other escapes) prints what this
 *  does not model. */
function printfExact(argv: string[]): string | null {
  let args = argv;
  if (args[0] === "--") args = args.slice(1);
  if (args.length === 0 || args[0] === "-v") return "";
  const [format, ...rest] = args;
  const pieces: { kind: "text" | "conversion"; value: string }[] = [];
  let last = 0;
  const matches = [...format.matchAll(/%([-+ #0']*)(\*|[0-9]*)(?:\.(\*|[0-9]*))?([a-zA-Z%]?)/g)];
  for (const match of [...matches, null]) {
    const literal = format.slice(last, match ? (match.index ?? 0) : format.length);
    let text = "";
    for (let i = 0; i < literal.length; i++) {
      if (literal[i] !== "\\") {
        text += literal[i];
        continue;
      }
      const decoded = PRINTF_EXACT_ESCAPES[literal[i + 1] ?? ""];
      if (decoded === undefined || !Object.hasOwn(PRINTF_EXACT_ESCAPES, literal[i + 1])) return null;
      text += decoded;
      i += 1;
    }
    pieces.push({ kind: "text", value: text });
    if (match) {
      if (match[0] !== "%%" && match[0] !== "%s" && match[0] !== "%q") return null;
      pieces.push({ kind: "conversion", value: match[0][1] });
      last = (match.index ?? 0) + match[0].length;
    }
  }
  let out = "";
  let pos = 0;
  for (;;) {
    const start = pos;
    for (const { kind, value } of pieces) {
      if (kind === "text" || value === "%") {
        out += value;
        continue;
      }
      const argument = rest[pos];
      pos += 1;
      if (value === "s") {
        out += argument ?? "";
      } else if (argument === undefined || /[\x00-\x1f\x7f]/.test(argument) || !printfQWordSafe(out)) {
        return null;
      } else {
        out += `'${argument.replaceAll("'", "'\\''")}'`;
      }
    }
    if (pos === start || pos >= rest.length) return out;
  }
}

/** A word whose value may differ from what the shell passes at run time (an expansion or quoting kept
 *  as written, a glob, a brace or a tilde), or holds a quote or backslash: echo and printf output is
 *  exact only without these. A printf format may hold quotes and backslashes, which printf reads. */
const LITERAL_UNSAFE = /[$`\\'"*?[\]{}~\x00-\x1f\x7f]/;
const FORMAT_UNSAFE = /[$`*?[\]{}~\x00-\x1f\x7f]/;

interface PrintedOutput {
  exact: string | null;
  strict: string[];
  streamTexts: string[];
}

/** What `echo`/`printf` (given these arguments) prints. The output is certain (`exact`) only for
 *  literal words (none matches LITERAL_UNSAFE, nor a printf format FORMAT_UNSAFE) and, for printf, a
 *  format printfExact renders. The strict readings are every reading of it (for printf the raw format
 *  view, the verbatim fill and the bash and zsh guesses; for echo the text as written and decoded,
 *  since bash prints backslashes and sh, zsh and `echo -e` decode them), plus PRINTF_UNKNOWN_AWS when
 *  the words mention AWS. */
function printedOutput(producer: string, args: string[]): PrintedOutput {
  let exact: string | null;
  let strict: string[];
  let streamTexts: string[];
  if (producer === "echo") {
    let words = args;
    let noNewline = false;
    while (words.length > 0 && /^-[neE]+$/.test(words[0])) {
      if (words[0].includes("n")) noNewline = true;
      words = words.slice(1);
    }
    const echoed = words.join(" ");
    const suffix = noNewline ? "" : "\n";
    const unescaped = printfUnescape(echoed, true).text;
    exact = words.some((word) => LITERAL_UNSAFE.test(word)) ? null : echoed;
    strict = [...new Set([args.join(" "), echoed, unescaped])];
    streamTexts = [...new Set([echoed + suffix, unescaped + suffix])];
  } else {
    const body = args[0] === "--" ? args.slice(1) : args;
    const literal = !(body.length > 0 && FORMAT_UNSAFE.test(body[0])) && !body.slice(1).some((arg) => LITERAL_UNSAFE.test(arg));
    exact = literal ? printfExact(args) : null;
    const outDefault = printfOutput(args);
    const outEcho = printfOutput(args, true);
    strict = [...new Set([printfCodeView(args), printfVerbatim(args), outDefault, outEcho])];
    streamTexts = exact !== null ? [exact] : [...new Set([outDefault, outEcho])];
  }
  if (exact !== null) strict = [...new Set([exact, ...strict])];
  if ([...args, ...strict].some((text) => text.toLowerCase().includes("aws"))) strict.push(PRINTF_UNKNOWN_AWS);
  return { exact, strict, streamTexts };
}

interface StartupState {
  values: ReadonlyMap<string, string>;
  exported: ReadonlySet<string>;
  allexport: boolean;
}

const EMPTY_STARTUP_MAP: ReadonlyMap<string, string> = new Map();
const EMPTY_STARTUP_STATE: StartupState = {
  values: EMPTY_STARTUP_MAP,
  exported: new Set(),
  allexport: false,
};

function exportedStartupVars(state: StartupState): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of state.exported) {
    const value = state.values.get(name);
    if (value !== undefined) out.set(name, value);
  }
  return out;
}

function mergeStartupState(first: StartupState, second: StartupState): StartupState {
  const values = new Map<string, string>();
  const exported = new Set<string>();
  for (const name of SHELL_STARTUP_VARIABLES) {
    const v1 = first.values.get(name);
    const v2 = second.values.get(name);
    const e1 = first.exported.has(name);
    const e2 = second.exported.has(name);
    if (e1 && v1 !== undefined && scriptWordReadsStdin(v1)) {
      values.set(name, v1);
      exported.add(name);
    } else if (e2 && v2 !== undefined && scriptWordReadsStdin(v2)) {
      values.set(name, v2);
      exported.add(name);
    } else if (v1 !== undefined && scriptWordReadsStdin(v1)) {
      values.set(name, v1);
      if (e1 || e2) exported.add(name);
    } else if (v2 !== undefined && scriptWordReadsStdin(v2)) {
      values.set(name, v2);
      if (e1 || e2) exported.add(name);
    } else if (v2 !== undefined) {
      values.set(name, v2);
      if (e2) exported.add(name);
    } else if (v1 !== undefined) {
      values.set(name, v1);
      if (e1) exported.add(name);
    }
  }
  return { values, exported, allexport: first.allexport || second.allexport };
}

function updateStartupState(state: StartupState, rawSegment: string[]): StartupState {
  if (rawSegment.length === 0 || hasExternalWrapperBeforeCommand(rawSegment)) return state;
  let args = rawSegment;
  while (args.length > 0) {
    const head = args[0];
    if (head === "builtin") {
      args = args.slice(1);
      if (args[0] === "--") args = args.slice(1);
      continue;
    }
    if (head === "command") {
      let probe = 1;
      while (probe < args.length && args[probe].startsWith("-") && args[probe] !== "--") {
        if (args[probe].slice(1).includes("v") || args[probe].slice(1).includes("V")) return state;
        probe++;
      }
      if (args[probe] === "--") probe++;
      args = args.slice(probe);
      continue;
    }
    break;
  }
  if (args.length === 0) return state;

  const values = new Map(state.values);
  const exported = new Set(state.exported);
  let allexport = state.allexport;

  if (args.every((w) => ASSIGNMENT.test(w))) {
    for (const w of args) {
      const eq = w.indexOf("=");
      const name = w.slice(0, eq);
      if (SHELL_STARTUP_VARIABLES.has(name)) {
        values.set(name, w.slice(eq + 1));
        if (allexport) exported.add(name);
      }
    }
    return { values, exported, allexport };
  }

  const head = args[0];
  if (head === "export") {
    let unexport = false;
    let i = 1;
    while (i < args.length && args[i].startsWith("-") && args[i] !== "--") {
      if (args[i].slice(1).includes("n")) unexport = true;
      i++;
    }
    if (args[i] === "--") i++;
    for (const w of args.slice(i)) {
      if (ASSIGNMENT.test(w)) {
        const eq = w.indexOf("=");
        const name = w.slice(0, eq);
        if (SHELL_STARTUP_VARIABLES.has(name)) {
          values.set(name, w.slice(eq + 1));
          if (unexport) exported.delete(name);
          else exported.add(name);
        }
      } else if (SHELL_STARTUP_VARIABLES.has(w)) {
        if (unexport) exported.delete(w);
        else exported.add(w);
      }
    }
    return { values, exported, allexport };
  }

  if (head === "declare" || head === "typeset") {
    let doExport = false;
    let doUnexport = false;
    let i = 1;
    while (i < args.length && args[i] !== "--" && args[i].length > 1 && (args[i][0] === "-" || args[i][0] === "+")) {
      const opt = args[i];
      if (opt[0] === "-" && opt.slice(1).includes("x")) {
        doExport = true;
        doUnexport = false;
      } else if (opt[0] === "+" && opt.slice(1).includes("x")) {
        doUnexport = true;
        doExport = false;
      }
      i++;
    }
    if (args[i] === "--") i++;
    for (const w of args.slice(i)) {
      if (ASSIGNMENT.test(w)) {
        const eq = w.indexOf("=");
        const name = w.slice(0, eq);
        if (SHELL_STARTUP_VARIABLES.has(name)) {
          values.set(name, w.slice(eq + 1));
          if (doUnexport) exported.delete(name);
          else if (doExport || allexport) exported.add(name);
        }
      } else if (SHELL_STARTUP_VARIABLES.has(w)) {
        if (doUnexport) exported.delete(w);
        else if (doExport) exported.add(w);
      }
    }
    return { values, exported, allexport };
  }

  if (head === "unset") {
    let funcOnly = false;
    let i = 1;
    while (i < args.length && args[i].startsWith("-") && args[i] !== "--") {
      if (args[i].slice(1).includes("f") && !args[i].slice(1).includes("v")) funcOnly = true;
      i++;
    }
    if (args[i] === "--") i++;
    if (!funcOnly) {
      for (const w of args.slice(i)) {
        if (SHELL_STARTUP_VARIABLES.has(w)) {
          values.delete(w);
          exported.delete(w);
        }
      }
    }
    return { values, exported, allexport };
  }

  if (head === "set") {
    let i = 1;
    while (i < args.length && args[i] !== "--" && args[i].length > 1 && (args[i][0] === "-" || args[i][0] === "+")) {
      const opt = args[i];
      const enable = opt[0] === "-";
      if (opt === "-o" || opt === "+o") {
        if (args[i + 1] === "allexport") allexport = enable;
        i += 2;
        continue;
      }
      if (opt.slice(1).includes("a")) allexport = enable;
      if (opt.slice(1).includes("o") && i + 1 < args.length) {
        if (args[i + 1] === "allexport") allexport = enable;
        i += 2;
        continue;
      }
      i++;
    }
    return { values, exported, allexport };
  }

  return state;
}

function inputStreamTexts(input: StdinInput): string[] {
  if (input.streamTexts) return input.streamTexts;
  if (input.printed) return input.printed.streamTexts;
  const text = input.expandable ? unescapeHeredocBody(input.text) : input.text;
  return [`${text}\n`];
}

function combineChunks(chunks: string[][]): string[] {
  if (chunks.length <= 1) return [];
  const first = chunks.map((c) => c[0] ?? "").join("");
  const last = chunks.map((c) => c[c.length - 1] ?? "").join("");
  return [...new Set([first, last].filter((s) => s.length > 0))];
}

interface InternalParsedCommand extends ParsedCommand {
  outStdin: StdinInput[];
  outChunks: string[][];
  finalStartup: StartupState;
}

function parseCommandInternal(
  command: string,
  role?: Role,
  depth = 0,
  ctx: ParseContext = { heredocs: [] },
  initialDir: DirState = { currentDir: undefined, relSubdir: undefined },
  inheritedStdin: StdinInput[] = [],
  initialStartup: StartupState = EMPTY_STARTUP_STATE,
): InternalParsedCommand | null {
  if (depth > MAX_DEPTH) return null;
  const withoutHeredocs = stripHeredocs(command, ctx);
  if (withoutHeredocs === null) return null;
  const extracted = extractSubstitutions(withoutHeredocs);
  if (!extracted) return null;
  // Defense in depth (course correction, main thread, 2026-09-27): lanes fail
  // closed if a raw `$(` or backtick survives extraction anywhere outside a
  // single-quoted literal - that can only mean an unforeseen construct the
  // extractor did not recognise, not a proven-safe pass-through.
  if (role === "lane" && hasUnextractedSubstitution(extracted.text)) return null;
  const tokens = lex(extracted.text);
  if (!tokens) return null;
  const { segments: rawSegments, pipesToNext, stdinRedirected, stdoutRedirected, hasBackground, writeTargets, readTargets, scopeEvents, segmentSubsts, segmentInputSubsts } = splitSegments(tokens);

  const segments: string[][] = [];
  const stdinRedirectedSegments: string[][] = [];
  let hasBackgroundOperator = hasBackground;
  const interpreterScripts: string[] = [];
  const pipedInterpreterInputs: string[] = [];
  const segmentDirs = new Map<string[], DirState[]>();
  const substDirs = new Map<number, DirState[]>();
  const evaluatedSubsts = new Set<number>();

  const absorb = (nested: ParsedCommand) => {
    segments.push(...nested.segments);
    hasBackgroundOperator = hasBackgroundOperator || nested.hasBackgroundOperator;
    interpreterScripts.push(...nested.interpreterScripts);
    writeTargets.push(...nested.writeTargets);
    readTargets.push(...nested.readTargets);
    stdinRedirectedSegments.push(...nested.stdinRedirectedSegments);
    pipedInterpreterInputs.push(...nested.pipedInterpreterInputs);
    for (const [seg, dirs] of nested.segmentDirs) segmentDirs.set(seg, dirs);
  };

  // Pull heredoc placeholders and here-string markers out of every segment,
  // leaving the command's real words and recording what it reads on stdin.
  const cleaned: string[][] = [];
  const stdinInputs: StdinInput[][] = [];
  for (const segment of rawSegments) {
    const words: string[] = [];
    const inputs: StdinInput[] = [];
    for (let k = 0; k < segment.length; k++) {
      const tok = segment[k];
      const m = HEREDOC_PLACEHOLDER.exec(tok);
      if (m) {
        const heredoc = ctx.heredocs[Number(m[1])];
        if (!heredoc) return null;
        inputs.push({ text: heredoc.body, expandable: !heredoc.quoted });
        continue;
      }
      if (tok === HERESTRING_MARKER) {
        const word = segment[k + 1];
        if (word === undefined) return null;
        inputs.push({ text: word, expandable: false });
        k++;
        continue;
      }
      words.push(tok);
    }
    cleaned.push(stripReservedWords(words));
    stdinInputs.push(inputs);
  }

  // Track which segments belong to each `(...)` or `{ ...; }` group so a trailing redirection
  // like `(python3 -) <<'PY'` attaches its stdin inputs to the group's commands.
  const groupStack: number[][] = [];
  const groupSegsByAfterSeg = new Map<number, number[]>();
  let lastPoppedGroup: number[] | null = null;
  for (const ev of scopeEvents) {
    if (ev.kind === "push") {
      groupStack.push([]);
      lastPoppedGroup = null;
    } else if (ev.kind === "pop") {
      lastPoppedGroup = groupStack.pop() ?? null;
    } else {
      if (lastPoppedGroup !== null && cleaned[ev.index].length === 0 && stdinInputs[ev.index].length > 0) {
        groupSegsByAfterSeg.set(ev.index, lastPoppedGroup);
      }
      lastPoppedGroup = null;
      for (const frame of groupStack) frame.push(ev.index);
    }
  }
  // Attach group-level heredocs/herestrings to inner segments that do not override stdin.
  for (const [afterIdx, innerIndices] of groupSegsByAfterSeg) {
    const inputs = stdinInputs[afterIdx];
    for (const innerIdx of innerIndices) {
      if (stdinInputs[innerIdx].length === 0 && !stdinRedirected[innerIdx]) {
        stdinInputs[innerIdx] = [...inputs];
      }
    }
  }

  // Track directory and startup-env states with shell-scope isolation: `(...)`, pipelines and
  // `bash -c` inherit their parent's state without leaking `cd`/`export` back out, whereas
  // `{ ...; }` brace groups run in the current shell and persist unless in a pipeline.
  interface ScopeFrame {
    scopeKind: "root" | ScopeKind;
    opBefore: string;
    dirs: DirState[];
    seedDirs: DirState[];
    ok: DirState[];
    fail: DirState[];
    cdFail: DirState[];
    pipelineDirs: DirState[];
    startup: StartupState;
    seedStartup: StartupState;
    okStartup: StartupState;
    failStartup: StartupState;
    stdin: StdinInput[];
    outStdin: StdinInput[];
    outChunks: string[][];
  }
  const makeFrame = (
    scopeKind: "root" | ScopeKind,
    opBefore: string,
    dirs: DirState[],
    stdin: StdinInput[],
    startup: StartupState,
  ): ScopeFrame => ({
    scopeKind,
    opBefore,
    dirs,
    seedDirs: dirs,
    ok: [],
    fail: [],
    cdFail: [],
    pipelineDirs: dirs,
    startup,
    seedStartup: startup,
    okStartup: startup,
    failStartup: startup,
    stdin,
    outStdin: [],
    outChunks: [],
  });
  const scopeStack: ScopeFrame[] = [makeFrame("root", "", [initialDir], inheritedStdin, initialStartup)];

  const applyFrameOutcome = (
    frame: ScopeFrame,
    opBefore: string,
    opAfter: string,
    segOk: DirState[],
    segFail: DirState[],
    segCdFail: DirState[],
    segStartup: StartupState,
  ) => {
    const inPipeline = opBefore === "|" || opAfter === "|";
    if (opBefore === "&&") {
      frame.ok = segOk;
      frame.fail = dedupeDirs([...frame.fail, ...segFail]);
      frame.cdFail = dedupeDirs([...frame.cdFail, ...segCdFail]);
      frame.okStartup = segStartup;
      frame.failStartup = mergeStartupState(frame.failStartup, segStartup);
    } else if (opBefore === "||") {
      frame.ok = dedupeDirs([...frame.ok, ...segOk]);
      frame.fail = segFail;
      frame.cdFail = segCdFail;
      frame.okStartup = mergeStartupState(frame.okStartup, segStartup);
      frame.failStartup = segStartup;
    } else if (!inPipeline) {
      frame.ok = segOk;
      frame.fail = segFail;
      frame.cdFail = segCdFail;
      frame.okStartup = segStartup;
      frame.failStartup = segStartup;
    }
    if (opAfter !== "&&" && opAfter !== "||" && opAfter !== "|") {
      const combined = dedupeDirs([...frame.ok, ...frame.fail]);
      if (combined.length) frame.dirs = combined;
      frame.ok = [];
      frame.fail = [];
      frame.cdFail = [];
      frame.startup = mergeStartupState(frame.okStartup, frame.failStartup);
      frame.okStartup = frame.startup;
      frame.failStartup = frame.startup;
    }
  };

  const finalizeFrameOut = (frame: ScopeFrame): { outStdin: StdinInput[]; outChunks: string[][] } => {
    const preserveDirect = frame.scopeKind === "root" && frame.outStdin.length === 1 && frame.outChunks.length === 1;
    const baseOut = preserveDirect ? frame.outStdin : frame.outStdin.map(indirect);
    const combined = combineChunks(frame.outChunks);
    const outStdin = [
      ...baseOut,
      ...combined.map((text): StdinInput => ({ text, expandable: false, streamTexts: [text] })),
    ];
    const outChunks = frame.outChunks.length > 1
      ? (combined.length ? [combined] : [])
      : frame.outChunks;
    return { outStdin, outChunks };
  };

  const popOpAfter = (evIdx: number): string => {
    const next = scopeEvents[evIdx + 1];
    if (!next) return "";
    if (next.kind === "seg") {
      return cleaned[next.index].length === 0 && next.opBefore === "" ? next.opAfter : next.opBefore;
    }
    if (next.kind === "push") return next.opBefore;
    return "";
  };

  // Track pipeline-carried stdin inputs so `cat <<'PY' | bash -c 'python3 -'` delivers PY to `python3 -`.
  let pipelineStdin: StdinInput[] = [];
  let pendingPop: { outStdin: StdinInput[]; outChunks: string[][] } | null = null;

  const flushPendingPop = (pipedOut: boolean) => {
    if (!pendingPop) return;
    if (!pipedOut) {
      const frame = scopeStack[scopeStack.length - 1];
      frame.outStdin.push(...pendingPop.outStdin.map(indirect));
      frame.outChunks.push(...pendingPop.outChunks);
    }
    pendingPop = null;
  };

  for (let evIdx = 0; evIdx < scopeEvents.length; evIdx++) {
    const ev = scopeEvents[evIdx];
    if (ev.kind === "push") {
      flushPendingPop(ev.opBefore === "|");
      const parent = scopeStack[scopeStack.length - 1];
      let seed = parent.dirs;
      let seedStartup = parent.startup;
      if (ev.opBefore === "&&") {
        if (parent.ok.length) seed = parent.ok;
        seedStartup = parent.okStartup;
      } else if (ev.opBefore === "||") {
        const failed = dedupeDirs([...parent.fail, ...parent.cdFail]);
        if (failed.length) seed = failed;
        seedStartup = parent.failStartup;
      } else if (ev.opBefore === "|") {
        seed = parent.pipelineDirs;
      } else {
        parent.ok = [];
        parent.fail = [];
        parent.cdFail = [];
        parent.okStartup = parent.startup;
        parent.failStartup = parent.startup;
      }
      if (ev.opBefore !== "|") parent.pipelineDirs = seed;
      const childStdin = (ev.opBefore === "|" ? pipelineStdin : parent.stdin).map(indirect);
      pipelineStdin = [];
      scopeStack.push(makeFrame(ev.scopeKind, ev.opBefore, [...seed], childStdin, seedStartup));
      continue;
    }
    if (ev.kind === "pop") {
      flushPendingPop(false);
      if (scopeStack.length > 1) {
        const popped = scopeStack.pop()!;
        const parent = scopeStack[scopeStack.length - 1];
        const finalized = finalizeFrameOut(popped);
        pendingPop = finalized;
        pipelineStdin = finalized.outStdin;
        const afterOp = popOpAfter(evIdx);
        // Brace groups export their directory/env changes; subshells keep their parent's seeded
        // state while still finalizing any pending `&&`/`||` chain at list completion.
        if (popped.scopeKind === "brace") {
          applyFrameOutcome(parent, popped.opBefore, afterOp, popped.dirs, popped.dirs, [], popped.startup);
        } else {
          applyFrameOutcome(parent, popped.opBefore, afterOp, popped.seedDirs, popped.seedDirs, [], popped.seedStartup);
        }
      }
      continue;
    }

    const s = ev.index;
    const segment = cleaned[s];
    // Handle trailing redirections right after `}` or `)` (e.g. `} >/dev/null | bash`).
    if (segment.length === 0 && ev.opBefore === "" && pendingPop !== null) {
      const frame = scopeStack[scopeStack.length - 1];
      if (!stdoutRedirected[s]) {
        if (ev.opAfter === "|") {
          pipelineStdin = pendingPop.outStdin;
        } else {
          frame.outStdin.push(...pendingPop.outStdin.map(indirect));
          frame.outChunks.push(...pendingPop.outChunks);
          pipelineStdin = [];
        }
      } else {
        pipelineStdin = [];
      }
      pendingPop = null;
      continue;
    }

    flushPendingPop(ev.opBefore === "|");
    const frame = scopeStack[scopeStack.length - 1];
    let entering: DirState[];
    let enteringStartup: StartupState;
    if (ev.opBefore === "&&") {
      entering = frame.ok.length ? frame.ok : frame.dirs;
      enteringStartup = frame.okStartup;
      pipelineStdin = [];
    } else if (ev.opBefore === "||") {
      const failed = dedupeDirs([...frame.fail, ...frame.cdFail]);
      entering = failed.length ? failed : frame.dirs;
      enteringStartup = frame.failStartup;
      pipelineStdin = [];
    } else if (ev.opBefore === "|") {
      entering = frame.pipelineDirs;
      enteringStartup = frame.startup;
    } else {
      entering = frame.dirs;
      enteringStartup = frame.startup;
      frame.ok = [];
      frame.fail = [];
      frame.cdFail = [];
      frame.okStartup = frame.startup;
      frame.failStartup = frame.startup;
      pipelineStdin = [];
    }
    if (ev.opBefore !== "|") frame.pipelineDirs = entering;

    if (segment.length) {
      segments.push(segment);
      segmentDirs.set(segment, entering);
    }
    for (const substIdx of segmentSubsts[s] ?? []) {
      substDirs.set(substIdx, dedupeDirs([...(substDirs.get(substIdx) ?? []), ...entering]));
    }
    if (segment.length && stdinRedirected[s]) stdinRedirectedSegments.push(segment);

    const { stripped, effects } = analyzeWrappers(segment);
    const effectiveStartup = effects.envCleared ? new Map<string, string>() : exportedStartupVars(enteringStartup);
    for (const name of effects.envUnset) effectiveStartup.delete(name);
    for (const [name, value] of effects.localStartup) effectiveStartup.set(name, value);

    const inPipeline = ev.opBefore === "|" || ev.opAfter === "|";
    let segOk = entering;
    let segFail = entering;
    let segCdFail: DirState[] = [];
    if (!inPipeline && !hasExternalWrapperBeforeCommand(segment) && stripped.length > 0 && basename(stripped[0]) === "cd") {
      const cdArgs = stripped[1] === "--" ? stripped.slice(2) : stripped.slice(1);
      const target = cdArgs.length === 1 ? cdArgs[0] : undefined;
      segOk = dedupeDirs(entering.map((d) => applyDirStep(d, target)));
      segFail = [];
      segCdFail = entering;
    }
    let segStartup = inPipeline ? enteringStartup : updateStartupState(enteringStartup, segment);

    // Evaluate `<(...)` input process substitutions separately from `< <(...)` fd-0 stdin:
    // fd-0 `< <(...)` feeds `effectiveStdinForSegment` (only executed as script when the shell
    // actually reads stdin), whereas executed script/startup operands (`bash <(...)`, `--rcfile`)
    // inherit fd-0 stdin and have their stdout executed directly as scripts.
    const stdinRedirectProcOut: StdinInput[] = [];
    for (const substIdx of segmentInputSubsts[s] ?? []) {
      if (extracted.innerKinds[substIdx] !== "proc_in" || evaluatedSubsts.has(substIdx)) continue;
      evaluatedSubsts.add(substIdx);
      for (const substDir of entering) {
        const nested = parseCommandInternal(extracted.inner[substIdx], role, depth + 1, ctx, substDir, [], enteringStartup);
        if (!nested) return null;
        absorb(nested);
        const lone = nested.outStdin.length === 1 && nested.outChunks.length === 1;
        for (const outItem of nested.outStdin) stdinRedirectProcOut.push(lone ? outItem : indirect(outItem));
      }
    }

    const ownStdin = stdinInputs[s].length > 0 || stdinRedirected[s];
    const baseStdin = ownStdin
      ? stdinInputs[s]
      : ev.opBefore === "|"
        ? pipelineStdin
        : frame.stdin;
    const effectiveStdinForSegment = [...baseStdin, ...stdinRedirectProcOut];

    const scriptProcOut: StdinInput[] = [];
    for (const substIdx of shellExecutedSubstIndices(stripped)) {
      if (extracted.innerKinds[substIdx] !== "proc_in" || evaluatedSubsts.has(substIdx)) continue;
      evaluatedSubsts.add(substIdx);
      for (const substDir of entering) {
        const nested = parseCommandInternal(
          extracted.inner[substIdx],
          role,
          depth + 1,
          ctx,
          substDir,
          effectiveStdinForSegment.map(indirect),
          enteringStartup,
        );
        if (!nested) return null;
        absorb(nested);
        const lone = nested.outStdin.length === 1 && nested.outChunks.length === 1;
        for (const outItem of nested.outStdin) scriptProcOut.push(lone ? outItem : indirect(outItem));
      }
    }

    const inner = unwrapShellC(stripped);
    if (inner !== null) {
      let childDir = entering[0] ?? initialDir;
      for (const chdir of wrapperChdirs(segment)) childDir = applyDirStep(childDir, chdir);
      const childStartup: StartupState = {
        values: new Map(effectiveStartup),
        exported: new Set(effectiveStartup.keys()),
        allexport: false,
      };
      const nested = parseCommandInternal(inner, role, depth + 1, ctx, childDir, effectiveStdinForSegment.map(indirect), childStartup);
      if (!nested) return null;
      absorb(nested);
    }
    if (stripped.length > 1 && basename(stripped[0]) === "eval") {
      // `eval` joins its arguments with spaces and runs the result as a
      // script: evaluate it with the same rules and startup environment.
      const nested = parseCommandInternal(
        stripped.slice(1).join(" "),
        role,
        depth + 1,
        ctx,
        entering[0] ?? initialDir,
        effectiveStdinForSegment.map(indirect),
        enteringStartup,
      );
      if (!nested) return null;
      absorb(nested);
      if (!inPipeline && !hasExternalWrapperBeforeCommand(segment)) segStartup = nested.finalStartup;
    }

    applyFrameOutcome(frame, ev.opBefore, ev.opAfter, segOk, segFail, segCdFail, segStartup);

    if (scriptProcOut.length > 0) {
      const bare = runsBare(segment, stripped[0]);
      for (const input of scriptProcOut) {
        for (const script of stdinScripts(input, bare)) {
          const nested = parseCommandInternal(script, role, depth + 1, ctx, entering[0] ?? initialDir);
          if (!nested) return null;
          absorb(nested);
        }
      }
    }

    const nonHeredocStdin = ownStdin ? stdinRedirectProcOut : effectiveStdinForSegment;
    if (nonHeredocStdin.length > 0) {
      if (readsScriptFromStdin(stripped, true)) {
        for (const input of nonHeredocStdin) {
          interpreterScripts.push(...stdinScripts(input, false), ...(input.printed?.exact != null ? [input.printed.exact] : []));
        }
      }
      if (runsStdinAsScript(stripped, effects.sudoStartsShell, effectiveStartup, extracted.innerKinds)) {
        const bare = runsBare(segment, stripped[0]);
        for (const input of nonHeredocStdin) {
          for (const script of stdinScripts(input, bare)) {
            const nested = parseCommandInternal(script, role, depth + 1, ctx, entering[0] ?? initialDir);
            if (!nested) return null;
            absorb(nested);
          }
        }
      }
    }

    for (const input of stdinInputs[s]) {
      // An unquoted body's substitutions run in the outer shell whatever
      // receives the body, so they are always evaluated.
      if (input.expandable) {
        const subs = extractBodySubstitutions(input.text);
        if (!subs) return null;
        for (const sub of subs) {
          const nested = parseCommandInternal(sub, role, depth + 1, ctx, entering[0] ?? initialDir, [], enteringStartup);
          if (!nested) return null;
          absorb(nested);
        }
      }
      // The body reaches the receiving command (and downstream pipeline stages via `pipelineStdin`).
      const script = input.expandable ? unescapeHeredocBody(input.text) : input.text;
      if (readsScriptFromStdin(stripped, true)) interpreterScripts.push(script);
      if (runsStdinAsScript(stripped, effects.sudoStartsShell, effectiveStartup, extracted.innerKinds)) {
        const nested = parseCommandInternal(script, role, depth + 1, ctx, entering[0] ?? initialDir);
        if (!nested) return null;
        absorb(nested);
      }
    }

    // What an `echo` or `printf` prints reaches the next command's stdin just as a heredoc body
    // does, so a shell reading it (or an `eval` or `bash -c` whose text runs one) is judged on it.
    // Only the next stage, when this one runs the producer as itself, may read its exact output.
    // Text only printed stays inert.
    const producer = stripped.length > 1 ? basename(stripped[0]) : "";
    const printed: StdinInput[] = [];
    if (!stdoutRedirected[s] && (producer === "echo" || producer === "printf")) {
      const out = printedOutput(producer, stripped.slice(1));
      printed.push({
        text: out.exact ?? out.strict[0],
        expandable: false,
        printed: out,
        streamTexts: out.streamTexts,
        direct: runsBare(segment, stripped[0]),
      });
    }
    const output = producer === "echo" || producer === "printf" ? printed : [...effectiveStdinForSegment.map(indirect), ...printed];
    if (!stdoutRedirected[s] && ev.opAfter !== "|" && output.length > 0) {
      for (const item of output) {
        frame.outStdin.push(item);
        frame.outChunks.push(inputStreamTexts(item));
      }
    }
    pipelineStdin = pipesToNext[s] && !stdoutRedirected[s] ? output : [];
    if (pipesToNext[s] && printed.length > 0 && readsScriptFromStdin(stripWrappers(cleaned[s + 1] ?? []), true)) {
      pipedInterpreterInputs.push(stripped.slice(1).join(" "));
    }
  }
  flushPendingPop(false);

  for (let idx = 0; idx < extracted.inner.length; idx++) {
    if (evaluatedSubsts.has(idx)) continue;
    const innerCommand = extracted.inner[idx];
    const dirsForSubst = substDirs.get(idx) ?? [initialDir];
    for (const substDir of dirsForSubst) {
      const nested = parseCommandInternal(innerCommand, role, depth + 1, ctx, substDir);
      if (!nested) return null;
      absorb(nested);
    }
  }

  const rootOut = finalizeFrameOut(scopeStack[0]);
  return {
    segments,
    hasBackgroundOperator,
    interpreterScripts,
    writeTargets,
    readTargets,
    stdinRedirectedSegments,
    pipedInterpreterInputs,
    segmentDirs,
    outStdin: rootOut.outStdin,
    outChunks: rootOut.outChunks,
    finalStartup: scopeStack[0].startup,
  };
}

export function parseCommand(
  command: string,
  role?: Role,
  depth = 0,
  ctx: ParseContext = { heredocs: [] },
  initialDir: DirState = { currentDir: undefined, relSubdir: undefined },
  inheritedStdin: StdinInput[] = [],
): ParsedCommand | null {
  return parseCommandInternal(command, role, depth, ctx, initialDir, inheritedStdin, EMPTY_STARTUP_STATE);
}

// ---------------------------------------------------------------------------
// git argument resolution: skip global options (`-c`, `-C`, `--git-dir`,
// `--work-tree`, `--namespace`) to reach the subcommand and its own args,
// matching staging-guard.py's git_arguments() and the plan's "treat
// `git -c alias.*` as its target command" (a `-c` override is a global option
// to skip past, not the subcommand itself).
// ---------------------------------------------------------------------------

const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  "-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix",
]);

export function gitArguments(tokens: string[]): string[] {
  // tokens[0] is expected to be "git" (basename-resolved by the caller).
  let rest = tokens.slice(1);
  while (rest.length && rest[0].startsWith("-")) {
    const opt = rest[0];
    const bareOpt = opt.split("=")[0];
    rest = rest.slice(1);
    if (GIT_GLOBAL_VALUE_OPTIONS.has(bareOpt) && !opt.includes("=")) {
      rest = rest.slice(1);
    }
  }
  return rest;
}

export interface ResolvedGitCommand {
  /** The effective subcommand and its arguments, after resolving a
   *  `-c alias.<name>=<value>` in the subcommand position (plan C4 item 5:
   *  "treat `git -c alias.<name>=<cmd> <name> ...` as `git <cmd> ...`"). One
   *  level of alias resolution only, matching real git's own non-recursive
   *  expansion (recorded here, not covered by the plan). */
  args: string[];
  /** Set instead of `args` when the resolved alias is a `!`-shell alias: the
   *  shell command text to evaluate in place of the git subcommand, with the
   *  call's own trailing arguments appended, each individually shell-quoted
   *  so an argument containing shell metacharacters (`;`, `&&`, ...) stays
   *  one inert string argument rather than being re-split into a second
   *  command (CodeRabbit finding, main-thread course correction,
   *  2026-09-27). */
  shellCommand?: string;
  /** Set when the resolved alias's own body could not itself be lexed (e.g.
   *  an unterminated quote): the alias must not be silently treated as an
   *  inert literal subcommand string, since that would let an
   *  unparseable-but-dangerous alias body straight past every check with no
   *  warning (CodeRabbit finding, main-thread course correction,
   *  2026-09-27). Same posture as any other unparseable input: the fallback
   *  text scan, over `aliasText`. */
  unparseable?: boolean;
  /** With `unparseable`: `git <alias body> <trailing args>` for the scan. */
  aliasText?: string;
}

/** Shell-quotes one literal argument (wraps in single quotes, escaping any
 *  embedded single quote as `'\''`) so it survives being joined back into a
 *  command string and re-lexed as exactly one word. */
function quoteForShell(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Like `gitArguments`, but also collects every `-c alias.<name>=<value>`
 *  seen among the global options and, when the resolved subcommand position
 *  names one of those aliases, expands it: either into the alias's own git
 *  subcommand text (plus the call's trailing args), or, for a `!`-prefixed
 *  alias, into a shell command to evaluate. */
export function resolveGitArguments(tokens: string[]): ResolvedGitCommand {
  // tokens[0] is expected to be "git" (basename-resolved by the caller).
  let rest = tokens.slice(1);
  const aliases = new Map<string, string>();
  while (rest.length && rest[0].startsWith("-")) {
    const opt = rest[0];
    const eq = opt.indexOf("=");
    const bareOpt = eq >= 0 ? opt.slice(0, eq) : opt;
    let value = eq >= 0 ? opt.slice(eq + 1) : undefined;
    rest = rest.slice(1);
    if (bareOpt === "-c") {
      if (value === undefined) {
        value = rest[0];
        rest = rest.slice(1);
      }
      const m = value !== undefined ? /^alias\.([^=\s]+)=([\s\S]*)$/.exec(value) : null;
      // git's own config-key lookup is case-insensitive for the variable
      // name (verified live: `git -c alias.wtf=status WTF` and `git -c
      // alias.WTF=status wtf` both run `status`), so the name is normalized
      // to lowercase on both storage and lookup (CodeRabbit finding,
      // main-thread course correction, 2026-09-27).
      if (m) aliases.set(m[1].toLowerCase(), m[2]);
      continue;
    }
    if (GIT_GLOBAL_VALUE_OPTIONS.has(bareOpt) && value === undefined) {
      rest = rest.slice(1);
    }
  }

  const sub = rest[0];
  const aliasValue = sub !== undefined ? aliases.get(sub.toLowerCase()) : undefined;
  if (aliasValue !== undefined) {
    const trailing = rest.slice(1);
    if (aliasValue.startsWith("!")) {
      const shellPart = aliasValue.slice(1).trim();
      const quotedTrailing = trailing.map(quoteForShell);
      const shellCommand = [shellPart, ...quotedTrailing].filter((part) => part.length > 0).join(" ");
      return { args: rest, shellCommand };
    }
    const aliasTokens = lex(aliasValue);
    if (aliasTokens === null) {
      return { args: rest, unparseable: true, aliasText: ["git", aliasValue, ...trailing].join(" ") };
    }
    const flatAliasTokens = aliasTokens.filter((t): t is string => typeof t === "string");
    return { args: [...flatAliasTokens, ...trailing] };
  }
  return { args: rest };
}

// ---------------------------------------------------------------------------
// Every-role git rules (C4 item 2)
// ---------------------------------------------------------------------------

// A short-flag cluster is a single `-` followed by only letters (`-uf`,
// `-Av`): never a long `--flag` and never a flag's own value (a value token
// is a separate array element, so this regex only ever matches a flag
// position, not an argument like `-m "-a"`'s "-a").
const SHORT_FLAG_CLUSTER = /^-[a-zA-Z]+$/;

/** True for `full` or a prefix of it at least as long as `shortest` (gitcli(7)), with or without `=value`. */
function isGitLongOption(tok: string, full: string, shortest: string): boolean {
  const name = tok.split("=", 1)[0];
  return name.startsWith(shortest) && full.startsWith(name);
}

function isForcePush(pushArgs: string[]): boolean {
  // After `--`, a remaining token is a plain refspec, never an option
  // (verified live: `git push origin -- -f` fails with "src refspec -f does
  // not match any", never force-pushes) - CodeRabbit finding. But a
  // refspec's OWN `+`/`:` syntax keeps forcing regardless of `--` (verified
  // live: `git push origin -- +feature:feature` still force-updates), so
  // only the option-shaped checks stop at `--`, never the refspec-shaped ones.
  let optionsEnded = false;
  for (const tok of pushArgs) {
    if (tok === "--") {
      optionsEnded = true;
      continue;
    }
    if (tok.startsWith("+")) return true; // +refspec forces the update
    if (tok.startsWith(":") && tok.length > 1) return true; // :branch deletes the remote ref
    if (optionsEnded) continue;
    if (tok === "--force") return true;
    if (isGitLongOption(tok, "--force-with-lease", "--force-w")) return true;
    if (isGitLongOption(tok, "--mirror", "--m")) return true;
    if (isGitLongOption(tok, "--delete", "--de")) return true; // `--d` could be `--dry-run`: git refuses it
    // Combined short-flag clusters (`-uf`, `-fu`, `-d`, ...): `f` is
    // `--force` and `d` is `--delete` in any position within the cluster.
    if (SHORT_FLAG_CLUSTER.test(tok) && (tok.includes("f") || tok.includes("d"))) return true;
  }
  return false;
}

/** Push options whose value is the next word, in any prefix (`-o` may end a cluster). */
const PUSH_VALUE_WORD = /^(?:-[a-zA-Z]*o|--(?:rep|pus|rec|e)[a-z-]*)$/;

/** `git push --prune` that is not a dry run. A dry-run word that is another option's value does not count. */
function isPrunePush(pushArgs: string[]): boolean {
  const end = pushArgs.indexOf("--");
  const options = end < 0 ? pushArgs : pushArgs.slice(0, end);
  if (!options.some((tok) => isGitLongOption(tok, "--prune", "--pru"))) return false;
  const dryRun = options.some(
    (tok, i) =>
      !PUSH_VALUE_WORD.test(options[i - 1] ?? "") &&
      (isGitLongOption(tok, "--dry-run", "--dr") || (SHORT_FLAG_CLUSTER.test(tok) && tok.includes("n") && !tok.includes("o"))),
  );
  return !dryRun || options.some((tok) => tok.startsWith("--no-d"));
}

// The reaper separately checks the closed draft and unchanged remote tip.
const SCRATCH_BRANCH = /^(?:refs\/heads\/)?(run-\d{8}-\d+)\/[A-Za-z0-9._/-]+-never-merge$/;

/** The one strict delete form both root delete rules accept: exactly one `--delete` or `-d`, a plain
 *  remote name, then branch words; nothing else is checked here (each rule judges the branches). */
function strictDelete(pushArgs: string[]): { remote: string; branches: string[] } | undefined {
  const deletes = pushArgs.filter((tok) => tok === "--delete" || tok === "-d");
  const rest = pushArgs.filter((tok) => tok !== "--delete" && tok !== "-d");
  if (deletes.length !== 1 || rest.length < 2) return undefined;
  const [remote, ...branches] = rest;
  if (!/^[A-Za-z0-9._-]+$/.test(remote) || remote.startsWith("-")) return undefined;
  return { remote, branches };
}

/** Allow only a root's deletion of its own run's scratch branches, without extra options or refspecs. */
function isScratchDelete(pushArgs: string[], scratchRun: LaneContext["scratchRun"]): boolean {
  const form = strictDelete(pushArgs);
  if (!form) return false;
  const run = scratchRun?.();
  return !!run && form.branches.every((b) => SCRATCH_BRANCH.exec(b)?.[1] === run && !b.includes(".."));
}

function isBulkAdd(addArgs: string[]): boolean {
  const end = addArgs.indexOf("--");
  const options = end < 0 ? addArgs : addArgs.slice(0, end);
  return (
    addArgs.includes(".") ||
    options.some(
      (tok) =>
        isGitLongOption(tok, "--all", "--a") ||
        isGitLongOption(tok, "--no-ignore-removal", "--no-ignore-r") || // git's other name for --all
        (SHORT_FLAG_CLUSTER.test(tok) && tok.includes("A")),
    )
  );
}

// git commit flags that take a following value token, so that value is never
// mistaken for a flag of its own (fixes the false positive on
// `git commit -m "-a" -- f`, where "-a" is -m's argument, not a real flag).
const COMMIT_VALUE_FLAGS = new Set([
  "-m", "--message",
  "-F", "--file",
  "-c", "-C", "--reuse-message", "--reedit-message",
  "--fixup", "--squash",
  "--author", "--date",
  "--template",
]);

function isCommitDashA(commitArgs: string[]): boolean {
  for (let i = 0; i < commitArgs.length; i++) {
    const tok = commitArgs[i];
    const bareTok = tok.split("=")[0];
    if (COMMIT_VALUE_FLAGS.has(bareTok) && !tok.includes("=")) {
      i++; // skip the value token: it is an argument, never a flag.
      continue;
    }
    if (tok === "--all" || (SHORT_FLAG_CLUSTER.test(tok) && tok.includes("a"))) return true;
  }
  return false;
}

const LISTED_DELETE_WHOLE_CALL =
  "loop-guard: a branch delete the owner listed (branch-deletes.txt) must be the whole bash call: run " +
  "`git push <remote> --delete <branch>...` on its own, optionally after one `cd <path> &&` (an absolute, ./ or " +
  "../ path), with no other command, pipe, quote, variable, substitution or redirection.";

/** The whole bash command of an owner-listed delete: one plain `git push` of bare words, optionally after one
 *  `cd` to a literal absolute, ./ or ../ path. Anything else in the call (another command, an operator, a
 *  quote, a variable, a newline) does not match, so the remote the guard checked is the one the push uses. */
const LISTED_DELETE_CALL =
  /^[ \t]*(?:cd[ \t]+(?:\/|\.\/|\.\.\/)[A-Za-z0-9._/-]*[ \t]*&&[ \t]*)?git[ \t]+push(?:[ \t]+[A-Za-z0-9._/-]+)+[ \t]*$/;

/** The three every-role git subcommand checks (force push, bulk add, commit
 *  -a), applied to one resolved `gitArgs` reading (subcommand + its own
 *  args). Returns the block Decision for the first violation found, or null
 *  if this reading raises none. Shared so evaluateBashCommand can run it
 *  against both the unexpanded and the alias-expanded reading of a `git`
 *  invocation (course correction, main thread, 2026-09-27: a `-c
 *  alias.<name>=<value>` whose <name> shadows a real built-in is ignored by
 *  real git, so relying on the expanded reading alone would miss it). */
function checkGitPushAddCommit(gitArgs: string[], role: Role, lane: LaneContext, listedCwd?: string): Decision | null {
  const sub = gitArgs[0];
  if (sub === "push" && role === "root" && isScratchDelete(gitArgs.slice(1), lane.scratchRun)) return null;
  // An owner-listed delete (SEAMS "Push authority"): the root, the strict delete form, and a directory the
  // caller could name because the delete is the whole tool call. The callback returns the refusal, or
  // undefined to allow.
  if (sub === "push" && role === "root" && lane.listedDelete) {
    const form = strictDelete(gitArgs.slice(1));
    if (form && listedCwd === undefined) return block(LISTED_DELETE_WHOLE_CALL);
    if (form && listedCwd !== undefined) {
      const refusal = lane.listedDelete(form.remote, form.branches, listedCwd);
      return refusal === undefined ? null : block(refusal);
    }
  }
  if (sub === "push" && isForcePush(gitArgs.slice(1))) {
    return block("loop-guard: force-push forms are blocked for every role (SEAMS.md push grant).");
  }
  if (sub === "push" && isPrunePush(gitArgs.slice(1))) {
    return block("loop-guard: `git push --prune` is blocked for every role unless it is a dry run (SEAMS.md push authority).");
  }
  if (sub === "push" && role === "lane") {
    return block("loop-guard: lanes never push; only the root runs `git push` (SEAMS.md push authority).");
  }
  if (sub === "add" && isBulkAdd(gitArgs.slice(1))) {
    return block("loop-guard: `git add -A`, `.` or `--all` is blocked; add explicit pathspecs.");
  }
  if (sub === "commit" && isCommitDashA(gitArgs.slice(1))) {
    return block("loop-guard: `git commit -a` is blocked; commit explicit pathspecs instead.");
  }
  return null;
}

// ---------------------------------------------------------------------------
// Lane-only rules (C4 item 3)
// ---------------------------------------------------------------------------

// `python`, `python3`, or a versioned interpreter (`python3.12`, `python2.7`).
const PYTHON_INTERPRETER = /^python[0-9]*(\.[0-9]+)?$/;

// Interpreter flags whose value is the following token, so that value is never
// taken for the script-file positional. Honest-fence coverage of the common
// forms, not every flag each runtime has.
const INTERPRETER_VALUE_FLAGS: Record<string, Set<string>> = {
  python: new Set(["-W", "-X", "-Q"]),
  node: new Set([
    "-r", "--require", "--import", "--loader", "--experimental-loader", "--input-type",
    "-C", "--conditions", "--env-file", "--title",
  ]),
  ruby: new Set(["-I", "-r", "-C", "-E"]),
  perl: new Set(),
  deno: new Set(["-c", "--config", "--import-map", "--location", "--cert", "--lock", "--env-file"]),
  bun: new Set(),
};

/** True when `tokens` (wrapper-stripped) is an interpreter that takes its
 *  script from stdin: an explicit `-` script argument (`python3 -`, `node
 *  --input-type=module -`, `deno run -`, `bun -`), or, when
 *  `implicitStdin` is set because a heredoc or here-string feeds it, no
 *  script argument at all (`python3 <<EOF`). A module run (`python3 -m
 *  json.tool`) or a script file reads stdin as data, not code. */
function readsScriptFromStdin(tokens: string[], implicitStdin: boolean): boolean {
  if (inlineInterpreterCode(tokens).length > 0) return false;
  const effective = unwrapUvRun(tokens);
  if (effective.length === 0) return false;
  const head = basename(effective[0]);
  let family: string;
  let args = effective.slice(1);
  if (PYTHON_INTERPRETER.test(head)) family = "python";
  else if (head === "node" || head === "nodejs") family = "node";
  else if (head === "ruby" || head === "perl") family = head;
  else if (head === "deno") {
    if (args[0] !== "run") return false;
    family = "deno";
    args = args.slice(1);
  } else if (head === "bun") {
    family = "bun";
    if (args[0] === "run") args = args.slice(1);
    // `bun` or `bun run` with no script prints help or lists package scripts.
    implicitStdin = false;
  } else return false;

  const valueFlags = INTERPRETER_VALUE_FLAGS[family];
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === "-") return true;
    if (tok === "--") return args[i + 1] === "-" || (args[i + 1] === undefined && implicitStdin);
    if (!tok.startsWith("-")) return false; // a script file
    if (family === "python" && !tok.startsWith("--")) {
      const letters = tok.slice(1);
      if (letters.startsWith("W") || letters.startsWith("X") || letters.startsWith("Q")) {
        if (letters.length === 1) i++;
        continue;
      }
      if (letters.includes("c") || letters.includes("m")) return false;
      if (letters.length > 0 && ["W", "X", "Q"].includes(letters[letters.length - 1])) i++;
      continue;
    }
    if (valueFlags.has(tok)) i++;
  }
  return implicitStdin;
}

/** Interpreters whose inline code (`-c`, `-e`, `--eval`, `-p`, or any other
 *  argument) gets the fallback text scan. Not blocked as such (owner
 *  decision, 2026-09-28). */
export function isInterpreterHead(head: string): boolean {
  return PYTHON_INTERPRETER.test(head) || ["node", "nodejs", "perl", "ruby", "deno", "bun"].includes(head);
}

export type ForbiddenCategory = "release" | "workflow" | "api" | "secret" | "credential";

export interface ForbiddenCommand {
  label: string;
  category: ForbiddenCategory;
}

/** Skip boolean short flags. The first value-taking flag owns the rest of the word. */
function ghApiOption(word: string): string {
  if (!word.startsWith("-") || word.startsWith("--")) return word;
  let i = 1;
  while (word[i] === "i" || word[i] === "h") i++;
  return i > 1 && i < word.length && "XfF".includes(word[i]) ? `-${word.slice(i)}` : word;
}

/** The method written inside one `ghApiOption` word: `--method=PUT`, `-XPUT` or `-X=PUT`. */
function ghApiInlineMethod(word: string): string | undefined {
  return /^(?:--method=|-X=?)(.+)$/s.exec(word)?.[1];
}

/** `gh api` with a mutating method or a request body (`-X/--method POST|PUT|PATCH|DELETE` in any
 *  spelling, `-f/-F/--field/--raw-field`, `--input`). */
function isMutatingGhApi(rest: string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const t = ghApiOption(rest[i]);
    const method = t === "-X" || t === "--method" ? rest[i + 1] : ghApiInlineMethod(t);
    if (method !== undefined && /^(POST|PUT|PATCH|DELETE)$/i.test(method)) return true;
    if (["-f", "-F", "--field", "--raw-field", "--input"].includes(t)) return true;
    if (/^-[fF]./.test(t) || /^--(field|raw-field|input)=/.test(t)) return true;
  }
  return false;
}

const AWS_SECRET_WRITES = new Set(["put-secret-value", "create-secret", "update-secret"]);
const AWS_IAM_CREDENTIALS = new Set([
  "create-access-key",
  "create-login-profile",
  "update-login-profile",
  "create-service-specific-credential",
  "reset-service-specific-credential",
]);

const OP_GLOBAL_VALUE_OPTIONS = new Set(["--account", "--config", "--encoding", "--format", "--session"]);
const OP_GLOBAL_BOOL_OPTIONS = new Set(["--cache", "--debug", "--help", "-h", "--iso-timestamps", "--no-color", "--version", "-v"]);
// The AWS CLI reference's global options that take the next word as their value.
const AWS_GLOBAL_VALUE_OPTIONS = new Set([
  "--profile", "--region", "--output", "--endpoint-url", "--query", "--color", "--ca-bundle",
  "--cli-read-timeout", "--cli-connect-timeout", "--cli-binary-format", "--cli-error-format",
]);
const AWS_GLOBAL_BOOL_OPTIONS = new Set([
  "--debug", "--no-verify-ssl", "--no-paginate", "--no-sign-request", "--no-cli-pager",
  "--cli-auto-prompt", "--no-cli-auto-prompt", "--version", "--help",
]);
const GCLOUD_GLOBAL_VALUE_OPTIONS = new Set([
  "--account", "--billing-project", "--configuration", "--flags-file", "--flatten", "--format",
  "--project", "--verbosity", "--access-token-file", "--impersonate-service-account", "--trace-token",
]);
const GCLOUD_GLOBAL_BOOL_OPTIONS = new Set([
  "--quiet", "-q", "--no-quiet", "--help", "-h", "--version", "-v",
  "--log-http", "--no-log-http", "--user-output-enabled", "--no-user-output-enabled",
]);

/** Classify a flag token against `valueOptions` and `boolOptions`. When `allowAbbrev` is true
 *  (matching AWS CLI's long-option prefix resolution), an unambiguous `--` prefix resolves to its
 *  unique match across both sets. */
function classifyCliOption(
  token: string,
  valueOptions: ReadonlySet<string>,
  boolOptions: ReadonlySet<string>,
  allowAbbrev: boolean,
): "value" | "bool" | undefined {
  if (valueOptions.has(token)) return "value";
  if (boolOptions.has(token)) return "bool";
  if (!allowAbbrev || !token.startsWith("--") || token.length <= 2) return undefined;
  let match: "value" | "bool" | undefined;
  for (const opt of valueOptions) {
    if (!opt.startsWith(token)) continue;
    if (match !== undefined) return undefined;
    match = "value";
  }
  for (const opt of boolOptions) {
    if (!opt.startsWith(token)) continue;
    if (match !== undefined) return undefined;
    match = "bool";
  }
  return match;
}

/** Leading command words past known global options (in `--x value`, `--x=value` or boolean form).
 *  Stops at the first unknown flag without `=` so its value is never read as a command word. */
function cliCommandWords(
  rest: string[],
  valueOptions: ReadonlySet<string>,
  boolOptions: ReadonlySet<string>,
  allowAbbrev = false,
): string[] {
  const words: string[] = [];
  let optionsEnded = false;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (!optionsEnded) {
      if (t === "--") {
        optionsEnded = true;
        continue;
      }
      if (t.startsWith("-")) {
        if (t.includes("=")) continue;
        const kind = classifyCliOption(t, valueOptions, boolOptions, allowAbbrev);
        if (kind === "value") {
          i++;
          continue;
        }
        if (kind === "bool") continue;
        break;
      }
    }
    words.push(t);
  }
  return words;
}

/** gh's arguments with every `-R X`, `-RX`, `-R=X`, `--repo X` and `--repo=X` removed, so the
 *  subcommand words match wherever the repository flag sits (`gh -R a/b release delete`,
 *  `gh workflow --repo a/b run`). */
function withoutGhRepoFlag(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === "-R" || t === "--repo") {
      i++;
      continue;
    }
    if (t.startsWith("--repo=") || (t.startsWith("-R") && t.length > 2)) continue;
    out.push(t);
  }
  return out;
}

/** Releases, workflow dispatch, mutating `gh api`, secret-store writes and credential creation,
 *  blocked for every lane.
 *
 * Design decision: lanes may deploy, change clusters and cloud resources, and ssh.
 * - release: `gh release create|edit|delete`.
 * - workflow: `gh workflow run`.
 * - api: mutating `gh api`.
 * - secret: `gh secret set`, `vault write` / `vault kv put`, `bao write` / `bao kv put` /
 *   `bao secret put`, `op item create|edit`, `aws secretsmanager put-secret-value|create-secret|
 *   update-secret`.
 * - credential: `vault|bao token create`, `aws iam create-access-key|create-login-profile|
 *   update-login-profile|create-service-specific-credential|reset-service-specific-credential`,
 *   `gcloud iam service-accounts keys create`, `gh ssh-key|gpg-key add`,
 *   `az ad sp|app credential reset`, `az ad sp create-for-rbac`, `op service-account create`,
 *   `op connect token create`.
 */
export function classifyLaneForbidden(tokens: string[], options: { proto?: boolean } = {}): ForbiddenCommand | undefined {
  if (tokens.length === 0) return undefined;
  const head = basename(tokens[0]);
  const rest = tokens.slice(1);
  const found = (label: string, category: ForbiddenCategory): ForbiddenCommand => ({ label, category });
  if (head === "gh") {
    const words = withoutGhRepoFlag(rest);
    if (words[0] === "release" && ["create", "edit", "delete"].includes(words[1])) return found(`gh release ${words[1]}`, "release");
    // With the run marker (SEAMS "Launch arming"): merging a pull request lands it like a release.
    if (options.proto && words[0] === "pr" && words[1] === "merge") return found(PR_MERGE_LABEL, "release");
    if (words[0] === "workflow" && words[1] === "run") return found("gh workflow run", "workflow");
    if (words[0] === "secret" && words[1] === "set") return found("gh secret set", "secret");
    if (words[0] === "api" && isMutatingGhApi(words.slice(1))) return found("gh api (mutating)", "api");
    if ((words[0] === "ssh-key" || words[0] === "gpg-key") && words[1] === "add") return found(`gh ${words[0]} add`, "credential");
  }
  if (head === "vault" || head === "bao") {
    if (rest[0] === "write" || (rest[0] === "kv" && rest[1] === "put")) return found(`${head} write`, "secret");
    if (head === "bao" && rest[0] === "secret" && rest[1] === "put") return found("bao write", "secret");
    if (rest[0] === "token" && rest[1] === "create") return found(`${head} token create`, "credential");
  }
  if (head === "op") {
    const words = cliCommandWords(rest, OP_GLOBAL_VALUE_OPTIONS, OP_GLOBAL_BOOL_OPTIONS);
    if (words[0] === "item" && ["create", "edit"].includes(words[1])) return found("op item write", "secret");
    if (words[0] === "service-account" && words[1] === "create") return found("op service-account create", "credential");
    if (words[0] === "connect" && words[1] === "token" && words[2] === "create") return found("op connect token create", "credential");
  }
  if (head === "aws") {
    const words = cliCommandWords(rest, AWS_GLOBAL_VALUE_OPTIONS, AWS_GLOBAL_BOOL_OPTIONS, true);
    if (words[0] === "secretsmanager" && AWS_SECRET_WRITES.has(words[1] ?? "")) return found("aws secretsmanager write", "secret");
    if (words[0] === "iam" && AWS_IAM_CREDENTIALS.has(words[1] ?? "")) return found(`aws iam ${words[1]}`, "credential");
  }
  if (head === "gcloud") {
    const words = cliCommandWords(rest, GCLOUD_GLOBAL_VALUE_OPTIONS, GCLOUD_GLOBAL_BOOL_OPTIONS);
    const start = words[0] === "alpha" || words[0] === "beta" ? 1 : 0;
    if (words[start] === "iam" && words[start + 1] === "service-accounts" && words[start + 2] === "keys" && words[start + 3] === "create")
      return found("gcloud iam service-accounts keys create", "credential");
  }
  if (head === "az" && rest[0] === "ad") {
    if ((rest[1] === "sp" || rest[1] === "app") && rest[2] === "credential" && rest[3] === "reset")
      return found(`az ad ${rest[1]} credential reset`, "credential");
    if (rest[1] === "sp" && rest[2] === "create-for-rbac") return found("az ad sp create-for-rbac", "credential");
  }
  return undefined;
}

const PR_MERGE_LABEL = "gh pr merge";

function laneForbiddenCommand(tokens: string[], proto = false): string | undefined {
  return classifyLaneForbidden(tokens, { proto })?.label;
}

const LANE_FORBIDDEN_REASON =
  "is a release, workflow dispatch, mutating gh api, secret-store write or credential creation, blocked for lanes";

// ---------------------------------------------------------------------------
// The context every role's bash check takes.
// ---------------------------------------------------------------------------

export interface LaneContext {
  /** The root's protocol run folder name, queried only for scratch branch deletion. */
  scratchRun?: () => string | undefined;
  /** The root's owner-listed branch deletes: the refusal for `git push <remote> --delete <branch>...` run in
   *  `cwd`, or undefined when every branch is approved. Built by root.ts (listed-delete.ts does the file
   *  and git reads); without it, or for a lane, every delete other than a scratch branch stays blocked. */
  listedDelete?: (remote: string, branches: string[], cwd: string) => string | undefined;
  /** Explicit LOOP.md heavy gates; prose mutexes are never inferred. */
  gates?: GateDeclarations;
  /** The working directory, for resolving relative write targets. */
  cwd?: string;
  /** The run dir carries the `loop-pi-proto` marker (SEAMS "Launch arming"). Every refusal gated
   *  on the marker applies only when this is true. */
  proto?: boolean;
  /** With `proto`: the reason a bash write target is protected (the run dir for every role, the
   *  standing-authority registry for lanes), or undefined. Built by the extension entries, which
   *  own the file system lookups; this module stays pure. */
  protectedPath?: (path: string) => string | undefined;
  /** The real path of an existing absolute directory in the checkout holding `cwd` (outside its
   *  `.git`, never a nested or other checkout), else undefined. Built by the extension entries
   *  (gates.ts); without it a gate's `cd` steps are refused. */
  inWorktree?: (path: string) => string | undefined;
  /** Nearest ancestor directory holding a `.git` entry for `dir`, else undefined. Built by the
   *  extension entries (guard-paths.ts); keeps this module free of filesystem I/O. */
  repoRoot?: (dir: string) => string | undefined;
  /** True when the AWS config file names `profile` as an AWS SSO profile. Built by the extension
   *  entries (guard-paths.ts); without it every named profile counts as not SSO. */
  awsProfileIsSso?: (profile: string) => boolean;
}

// ---------------------------------------------------------------------------
// Loop control files. Every lane is refused writes into the run files `codex/state-*`,
// `codex/charter-*`, `codex/launch-*` and `codex/closeout-*` (and the `codex` directory itself
// for removal-shaped commands). Edit and write
// tool paths are checked exactly (lane.ts); for bash this is best effort: redirection targets and
// the path arguments of common file-writing commands.
// ---------------------------------------------------------------------------

const LOOP_CONTROL_FILE = /(?:^|\/)codex\/(?:state|charter|launch|closeout)-[^/]*$/i;
const LOOP_CONTROL_DIR = /(?:^|\/)codex$/i;
const LOOP_CONTROL_SAMPLES = ["state-c-loop1.jsonl", "charter-c-loop1.md", "launch-c-loop1.txt", "closeout-c-loop1.md"];
// Root fence (marker-gated): the planner's files, the charter and the launch. The root writes its
// state log through loop-state and its closeout, never its own authority.
const ROOT_CONTROL_FILE = /(?:^|\/)codex\/(?:launch|charter)-[^/]*$/i;
const ROOT_CONTROL_SAMPLES = ["launch-c-loop1.txt", "charter-c-loop1.md"];

export interface LoopControlOptions {
  /** Root fence: match the planner's files (`codex/charter-*`, `codex/launch-*`) instead. */
  root?: boolean;
}

function normalisePosix(path: string, cwd?: string): string {
  let p = path;
  if (cwd && !p.startsWith("/") && !p.startsWith("~") && !p.startsWith("$")) p = `${cwd.replace(/\/+$/, "")}/${p}`;
  const parts: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return (p.startsWith("/") ? "/" : "") + parts.join("/");
}

function globToRegExp(glob: string): RegExp | null {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end < 0) return null;
      out += `[${glob.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
      i = end;
    } else out += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  try {
    return new RegExp(`^${out}$`, "i");
  } catch {
    return null;
  }
}

/** True when `path` names a loop control file, or a glob in a `codex` directory that could. */
export function isLoopControlPath(path: string, cwd?: string, options: LoopControlOptions = {}): boolean {
  const p = normalisePosix(path.replace(/^file:\/\//, "").replace(/^@/, ""), cwd);
  if (options.root ? ROOT_CONTROL_FILE.test(p) : LOOP_CONTROL_FILE.test(p)) return true;
  const slash = p.lastIndexOf("/");
  const dir = slash >= 0 ? p.slice(0, slash) : "";
  const name = p.slice(slash + 1);
  if (/[*?[]/.test(name) && (LOOP_CONTROL_DIR.test(dir) || (dir === "" && LOOP_CONTROL_DIR.test(cwd ?? "")))) {
    const re = globToRegExp(name);
    const samples = options.root ? ROOT_CONTROL_SAMPLES : LOOP_CONTROL_SAMPLES;
    return re === null || samples.some((s) => re.test(s));
  }
  return false;
}

const WRITE_ALL_ARGS = new Set(["tee", "touch", "truncate", "rm", "unlink", "shred", "mv", "cp", "ln", "install", "rsync", "rmdir"]);
const REMOVES_DIRS = new Set(["rm", "mv", "rmdir", "rsync"]);

/** The loop control path a file-writing command touches, if any. */
function loopControlWrite(stripped: string[], cwd?: string, options: LoopControlOptions = {}): string | undefined {
  if (stripped.length === 0) return undefined;
  const head = basename(stripped[0]);
  const args = stripped.slice(1);
  let candidates: string[] = [];
  if (WRITE_ALL_ARGS.has(head)) candidates = args.map((a) => a.replace(/^--?[A-Za-z-]+=/, ""));
  else if (head === "dd") candidates = args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3));
  else if (head === "sed" || head === "perl" || head === "ruby") {
    const inPlace = args.some((a) => a.startsWith("--in-place") || (/^-[A-Za-z]/.test(a) && !a.startsWith("--") && a.slice(1).includes("i")));
    if (inPlace) candidates = args;
  } else if (head === "loop-state" && args[0] === "append") candidates = args.slice(1);
  for (const c of candidates) {
    if (isLoopControlPath(c, cwd, options)) return c;
    if (REMOVES_DIRS.has(head) && LOOP_CONTROL_DIR.test(normalisePosix(c, cwd))) return c;
  }
  return undefined;
}

/** Root fence (marker-gated), best effort for bash: the planner file a root command writes, if any.
 *  Only written files count (a `cp` source is a read); removing or moving `codex` itself counts. */
function rootControlWrite(stripped: string[], cwd?: string): string | undefined {
  if (stripped.length === 0) return undefined;
  const head = basename(stripped[0]);
  for (const c of fileWriteCandidates(stripped)) {
    if (isLoopControlPath(c, cwd, { root: true })) return c;
    if (REMOVES_DIRS.has(head) && LOOP_CONTROL_DIR.test(normalisePosix(c, cwd))) return c;
  }
  return undefined;
}

/** The refusal for a root write into a planner file (edit/write tool paths and bash). */
export function rootControlReason(path: string): string {
  return (
    `loop-guard: the root may not write '${path}': codex/charter-* and codex/launch-* ` +
    "are the planner's, and a loop never changes its own authority. Record the change you need in DECISIONS.md or QUESTIONS.md."
  );
}

export function loopControlReason(path: string): string {
  return `loop-guard: lanes may not write '${path}': codex/state-*, codex/charter-*, codex/launch-* and codex/closeout-* belong to the root.`;
}

// ---------------------------------------------------------------------------
// Marker-gated bash write targets (SEAMS "Run-dir files"), best effort: redirection targets plus the files a
// common file-writing command writes. Unlike the loop control check above, `cp`, `install`, `ln`
// and `rsync` count only their destination, so copying a run-dir file out stays a read. The
// extension's `protectedPath` decides what each candidate means.
// ---------------------------------------------------------------------------

const WRITES_EVERY_ARG = new Set(["tee", "touch", "truncate", "rm", "unlink", "shred", "mv", "rmdir"]);
const WRITES_DESTINATION = new Set(["cp", "install", "ln", "rsync"]);

function fileWriteCandidates(stripped: string[]): string[] {
  if (stripped.length === 0) return [];
  const head = basename(stripped[0]);
  const args = stripped.slice(1);
  const operands = (list: string[]) => list.map((a) => a.replace(/^--?[A-Za-z-]+=/, "")).filter((a) => a.length > 0 && !a.startsWith("-"));
  if (WRITES_EVERY_ARG.has(head)) return operands(args);
  if (WRITES_DESTINATION.has(head)) {
    const targets: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-t" && args[i + 1] !== undefined) targets.push(args[i + 1]);
      else if (args[i].startsWith("--target-directory=")) targets.push(args[i].slice("--target-directory=".length));
    }
    if (targets.length) return targets;
    const positional = operands(args);
    return positional.length > 1 ? [positional[positional.length - 1]] : [];
  }
  if (head === "dd") return args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3));
  if (head === "sed" || head === "perl" || head === "ruby") {
    const inPlace = args.some((a) => a.startsWith("--in-place") || (/^-[A-Za-z]/.test(a) && !a.startsWith("--") && a.slice(1).includes("i")));
    if (inPlace) return operands(args);
  }
  return [];
}

function protectedWrite(paths: string[], context: LaneContext): string | undefined {
  if (!context.proto || !context.protectedPath) return undefined;
  for (const path of paths) {
    const reason = context.protectedPath(path);
    if (reason) return reason;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Marker-gated root rule: `loop-state` events from the extension and the daemon are written by
// those writers, never by the root: a root call may not carry `--by ext|daemon` (either spelling), a `by=` field other than root, an event on stdin
// with a `by` field, an event on stdin from a file (`< file`, which the guard cannot read), or
// `--run-dir` (loop-state reads the launcher's run dir itself).
// ---------------------------------------------------------------------------

const FORGED_BY = new Set(["ext", "daemon"]);
const STDIN_BY_FIELD = /"by"\s*:/;

/** loop-state's own arguments when `stripped` runs it (directly or as `python3 <path>/loop-state`). */
function loopStateArgs(stripped: string[]): string[] | undefined {
  if (stripped.length === 0) return undefined;
  const head = basename(stripped[0]);
  if (head === "loop-state") return stripped.slice(1);
  if (PYTHON_INTERPRETER.test(head) && stripped[1] !== undefined && basename(stripped[1]) === "loop-state") return stripped.slice(2);
  return undefined;
}

const STDIN_FILE_REASON =
  "loop-guard: a root `loop-state append` may not read its event from a file (`< file`); the guard cannot inspect it. " +
  "Pass the event as `<ev> k=v ...` arguments or in a heredoc.";

const RUN_DIR_ASSIGNMENT = /(?:^|[\s;&|(])LOOP_PI_RUN_DIR=/;
const PIPED_INTO_APPEND = /\|\s*(?:\S*\/)?(?:python3?\s+\S*\/)?loop-state\s+append\s+\S+\s*(?:$|[;&|)])/;

function loopStateRefusal(stripped: string[], rawCommand: string, stdinFromFile = false): string | undefined {
  const args = loopStateArgs(stripped);
  if (!args) return undefined;
  if (RUN_DIR_ASSIGNMENT.test(rawCommand)) {
    return "loop-guard: a root loop-state call may not set LOOP_PI_RUN_DIR; loop-state reads the run dir the launcher set.";
  }
  if (PIPED_INTO_APPEND.test(rawCommand)) return STDIN_FILE_REASON.replace("from a file (`< file`)", "from a pipe");
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    let by: string | undefined;
    if (args[i] === "--run-dir" || args[i].startsWith("--run-dir=")) {
      return "loop-guard: a root loop-state call may not pass --run-dir; loop-state reads the run dir the launcher set ($LOOP_PI_RUN_DIR).";
    }
    if (args[i] === "--by") by = args[++i];
    else if (args[i].startsWith("--by=")) by = args[i].slice("--by=".length);
    else {
      positional.push(args[i]);
      continue;
    }
    if (by !== undefined && FORGED_BY.has(by)) {
      return `loop-guard: a root loop-state call may not carry --by ${by}; the extension and daemon write their own events.`;
    }
  }
  if (positional[0] !== "append") return undefined;
  // `loop-state append <log> <ev> k=v ...`: a `by=` field other than root forges another writer.
  for (const word of positional.slice(2)) {
    if (word.startsWith("by=") && word !== "by=root") {
      return `loop-guard: a root loop-state event may not carry '${word}'; the extension, daemon and lanes write their own events.`;
    }
  }
  // `loop-state append <log>` with no event reads the event as JSON from stdin.
  if (positional.length === 2) {
    if (stdinFromFile) return STDIN_FILE_REASON;
    if (STDIN_BY_FIELD.test(rawCommand)) {
      return "loop-guard: a root loop-state event read from stdin may not carry a \"by\" field; append it without one and loop-state records it as the root's.";
    }
  }
  return undefined;
}

/** Fallback scan only: the text has an input redirection (`<`, not a heredoc, here-string or
 *  process substitution, which the precise parser reads). */
const FALLBACK_STDIN_REDIRECT = /(?:^|[^<])<(?![<(])/;

// ---------------------------------------------------------------------------
// Public: evaluateBashCommand
// ---------------------------------------------------------------------------

const MAX_GIT_ALIAS_DEPTH = 4;

// ---------------------------------------------------------------------------
// Fallback text scan. Used for input the parser
// cannot read, for a non-shell interpreter's inline code and stdin script, for
// an unlexable git alias body and for a too-deep alias chain. It tokenises
// loosely and blocks only when a dangerous pattern for the role literally
// appears; otherwise it allows silently.
//
// Loose tokenising: backslashes and quote characters are deleted (so
// `'git','push'` and `"git push -f"` read as plain words), the text is cut
// into segments at `; & | newline ( ) { }` and backticks, and each segment is
// split into words at whitespace, `[ ] , < >`.
//
// Patterns:
//   every role - `nohup`/`setsid`/`disown` as any word; a trailing or
//     command-terminating `&` (followed by end, newline, `;`, `)`, `}` or a
//     backtick; never `&&`, `>&`, `&>`, `|&`); a word that is, or ends in
//     `=git`/`!git`, `git` followed by global options and `push` with a force
//     form, `add` with -A/./--all, or `commit` with -a/--all (the same
//     checks as the precise path, including `-c alias.` expansion).
//   lanes also - laneForbiddenCommand at each segment's command position
//     (after reserved words and wrappers, and after a shell's `-c` or
//     `eval`), so a lane-only command counts only as a command word, never as data.
// ---------------------------------------------------------------------------

const FALLBACK_SEGMENT_BREAK = /[;&|\n(){}`]+/;
const FALLBACK_WORD_BREAK = /[\s[\],<>]+/;
const FALLBACK_BACKGROUND = /(?:^|[^&|<>])&(?![&>])[ \t\r]*(?:$|[\n;)}`])/;
const DETACH_WORDS = new Set(["nohup", "setsid", "disown"]);
const MAX_FALLBACK_DEPTH = 4;

function fallbackReason(what: string): string {
  return `loop-guard (fallback scan): ${stripGuardPrefix(what)}`;
}

function looseSegments(clean: string): string[][] {
  return clean
    .split(FALLBACK_SEGMENT_BREAK)
    .map((seg) => seg.split(FALLBACK_WORD_BREAK).filter((w) => w.length > 0))
    .filter((seg) => seg.length > 0);
}

/** The lane rules at one loose segment's command position(s). */
function fallbackLaneCheck(segment: string[], proto = false): string | undefined {
  let words = stripWrappers(stripReservedWords(segment));
  for (let guard = 0; guard < 8 && words.length; guard++) {
    const forbidden = laneForbiddenCommand(words, proto);
    if (forbidden) return forbidden;
    const head = basename(words[0]);
    if (head === "eval") {
      words = stripWrappers(words.slice(1));
      continue;
    }
    if (SHELL_BINARIES.has(head)) {
      const idx = hasDashC(words.slice(1));
      if (idx < 0) return undefined;
      // Quotes are gone, so the script string is every word from here on.
      words = stripWrappers(stripReservedWords(words.slice(1 + idx)));
      continue;
    }
    return undefined;
  }
  return undefined;
}

/** True when loose text (an interpreter's code, a git alias's shell body, input the parser cannot
 *  read) spells a `git push` or a `gh pr merge`, with the fallback scan's tokenising: `'git','push'`
 *  inside a Python list reads as `git push`. Used to refuse pushes the push log cannot attribute. */
export function textRunsPush(text: string, depth = 0): boolean {
  const clean = text.replace(/[\\'"]/g, "");
  for (const segment of looseSegments(clean)) {
    for (let i = 0; i < segment.length; i++) {
      const bare = basename(segment[i].replace(/^.*[=!]/, ""));
      if (bare === "gh") {
        const words = segment.slice(i + 1).filter((w) => !w.startsWith("-"));
        if (words.some((w, j) => w === "pr" && words[j + 1] === "merge")) return true;
        continue;
      }
      if (bare !== "git") continue;
      const tokens = ["git", ...segment.slice(i + 1)];
      if (gitArguments(tokens)[0] === "push") return true;
      const resolved = resolveGitArguments(tokens);
      if (resolved.args[0] === "push") return true;
      const nested = resolved.shellCommand ?? resolved.aliasText;
      if (nested !== undefined && depth < MAX_FALLBACK_DEPTH && textRunsPush(nested, depth + 1)) return true;
    }
  }
  return false;
}

const FALLBACK_REDIRECT = />{1,2}\|?[ \t]*([^\s;&|()<>]+)/g;

// ---------------------------------------------------------------------------
// Promoted every-role command guards: revoked-secret, codex-staging,
// native-config-dir, repl-unicode-escape, aws-non-sso.
// ---------------------------------------------------------------------------

const REVOKED_SECRETS = new Set(["RELEASE_PLEASE_TOKEN", "DOCS_SYNC_PAT"]);
const REVOKED_SECRET_ENDPOINT = /(?:^|\/)secrets\/(RELEASE_PLEASE_TOKEN|DOCS_SYNC_PAT)(?:[/?]|$)/i;
const GH_WRITE_METHODS = new Set(["PUT", "POST", "PATCH"]);
const GH_GLOBAL_VALUE_OPTIONS = new Set(["-R", "--repo", "--hostname"]);
const GH_API_FIELD_OPTIONS = new Set(["-f", "-F", "--field", "--raw-field", "--input"]);

function skipGhOptions(words: string[], start: number): number {
  let i = start;
  while (i < words.length && words[i].startsWith("-") && words[i] !== "--") {
    i += GH_GLOBAL_VALUE_OPTIONS.has(words[i]) ? 2 : 1;
  }
  return i;
}

/** Revoked GitHub secret name written by `gh secret set` or a mutating `gh api` secrets call, in the
 *  upper case GitHub stores. */
function revokedSecretWrite(stripped: string[]): string | undefined {
  if (stripped.length === 0 || basename(stripped[0]) !== "gh") return undefined;
  let i = skipGhOptions(stripped, 1);
  if (i >= stripped.length) return undefined;
  if (stripped[i] === "secret") {
    i = skipGhOptions(stripped, i + 1);
    if (i < stripped.length && stripped[i] === "set") {
      return stripped.slice(i + 1).map((w) => w.toUpperCase()).find((w) => REVOKED_SECRETS.has(w));
    }
    return undefined;
  }
  if (stripped[i] !== "api") return undefined;
  let method: string | undefined;
  let hasFields = false;
  let endpoint: string | undefined;
  for (i = i + 1; i < stripped.length; i++) {
    const word = ghApiOption(stripped[i]);
    if ((word === "-X" || word === "--method") && i + 1 < stripped.length) {
      method = stripped[++i];
      continue;
    }
    const inline = ghApiInlineMethod(word);
    if (inline !== undefined) method = inline;
    else if (
      GH_API_FIELD_OPTIONS.has(word) ||
      word.startsWith("--field=") ||
      word.startsWith("--raw-field=") ||
      word.startsWith("--input=") ||
      /^-[fF]./.test(word)
    ) {
      hasFields = true;
    } else if (!word.startsWith("-")) {
      const m = REVOKED_SECRET_ENDPOINT.exec(word);
      if (m) endpoint = m[1].toUpperCase();
    }
  }
  if (endpoint === undefined) return undefined;
  const writes = method !== undefined ? GH_WRITE_METHODS.has(method.toUpperCase()) : hasFields;
  return writes ? endpoint : undefined;
}

const GIT_COMMIT_VALUE_OPTIONS = new Set([
  "--message", "--file", "--author", "--date", "--reuse-message", "--reedit-message",
  "--fixup", "--squash", "--cleanup", "--template", "--trailer", "--pathspec-from-file",
]);
const GIT_COMMIT_VALUE_LETTERS = "mFCct";
const GIT_ADD_VALUE_OPTIONS = new Set(["--chmod", "--pathspec-from-file", "--unified", "--inter-hunk-context"]);
const GIT_ADD_VALUE_LETTERS = "U";

function shortOptionConsumesNext(word: string, valueLetters: string): boolean {
  // Walk short flags left-to-right: the first value-taking letter consumes either
  // the rest of this token (attached value, e.g. `-mtest`) or the next argv token
  // only when it is the final character of the cluster (e.g. `-m`, `-am`).
  for (let k = 1; k < word.length; k++) {
    if (valueLetters.includes(word[k])) {
      return k === word.length - 1;
    }
  }
  return false;
}

function gitPathspecs(subcommand: "add" | "commit", args: string[]): string[] {
  const paths: string[] = [];
  let onlyPaths = false;
  for (let i = 0; i < args.length; ) {
    const word = args[i++];
    if (onlyPaths || !word.startsWith("-") || word === "-") {
      paths.push(word);
    } else if (word === "--") {
      onlyPaths = true;
    } else if (subcommand === "commit") {
      if (word.startsWith("--")) {
        if (GIT_COMMIT_VALUE_OPTIONS.has(word)) i++;
      } else if (shortOptionConsumesNext(word, GIT_COMMIT_VALUE_LETTERS)) {
        i++;
      }
    } else if (word.startsWith("--")) {
      if (GIT_ADD_VALUE_OPTIONS.has(word)) i++;
    } else if (shortOptionConsumesNext(word, GIT_ADD_VALUE_LETTERS)) {
      i++;
    }
  }
  return paths;
}

function gitCDirs(tokens: string[]): string[] {
  const dirs: string[] = [];
  let rest = tokens.slice(1);
  while (rest.length && rest[0].startsWith("-") && rest[0] !== "--") {
    const opt = rest[0];
    const eq = opt.indexOf("=");
    const bareOpt = eq >= 0 ? opt.slice(0, eq) : opt;
    const inlineVal = eq >= 0 ? opt.slice(eq + 1) : undefined;
    rest = rest.slice(1);
    if (bareOpt === "-C") {
      const val = inlineVal ?? rest[0];
      if (inlineVal === undefined) rest = rest.slice(1);
      if (val) dirs.push(val);
      continue;
    }
    if (opt.startsWith("-C") && opt.length > 2 && eq < 0) {
      dirs.push(opt.slice(2));
      continue;
    }
    if (GIT_GLOBAL_VALUE_OPTIONS.has(bareOpt) && inlineVal === undefined) {
      rest = rest.slice(1);
    }
  }
  return dirs;
}

/** Leading `env -C/--chdir` and `sudo -D/--chdir` directories from a raw segment before its command. */
function wrapperChdirs(rawSegment: string[]): string[] {
  const dirs: string[] = [];
  let current = rawSegment;
  for (let guard = 0; guard < 16 && current.length > 0; guard++) {
    if (ASSIGNMENT.test(current[0])) {
      current = current.slice(1);
      continue;
    }
    const head = basename(current[0]);
    if (head === "env" || head === "sudo") {
      const valueFlags = VALUE_FLAGS[head];
      const chdirShort = head === "env" ? "-C" : "-D";
      let idx = 1;
      while (idx < current.length && current[idx].startsWith("-") && current[idx] !== "--") {
        const tok = current[idx];
        const flag = tok.split("=")[0];
        if (flag === chdirShort || flag === "--chdir") {
          const val = tok.includes("=") ? tok.slice(tok.indexOf("=") + 1) : current[++idx];
          if (val) dirs.push(val);
        } else if (head === "env" && tok.startsWith("-C") && tok.length > 2) {
          dirs.push(tok.slice(2));
        } else if (head === "sudo" && tok.startsWith("-D") && tok.length > 2) {
          dirs.push(tok.slice(2));
        } else if (valueFlags.has(flag) && !tok.includes("=")) {
          idx++;
        }
        idx++;
      }
      if (current[idx] === "--") idx++;
      current = current.slice(idx);
      continue;
    }
    const next = stripOneWrapper(current);
    if (next === null) break;
    current = next;
  }
  return dirs;
}

function isTopLevelCodexRel(rel: string, icase = false): boolean {
  const norm = icase ? rel.toLowerCase() : rel;
  return norm === "codex" || norm.startsWith("codex/");
}

/** Parse Git pathspec magic (`:(...)` long form and `:/`, `:!`, `:^`, `::` short forms). */
function parseGitPathspec(spec: string): { pattern: string; exclude: boolean; top: boolean; icase: boolean } | null {
  if (!spec.startsWith(":")) return { pattern: spec, exclude: false, top: false, icase: false };
  if (spec.startsWith(":(")) {
    const end = spec.indexOf(")");
    if (end < 0) return null;
    const words = spec
      .slice(2, end)
      .split(",")
      .map((w) => w.trim());
    return {
      pattern: spec.slice(end + 1),
      exclude: words.some((w) => w === "exclude" || w === "!" || w === "^"),
      top: words.some((w) => w === "top" || w === "/"),
      icase: words.includes("icase"),
    };
  }
  let idx = 1;
  let exclude = false;
  let top = false;
  while (idx < spec.length && "/!^".includes(spec[idx])) {
    if (spec[idx] === "!" || spec[idx] === "^") exclude = true;
    if (spec[idx] === "/") top = true;
    idx++;
  }
  if (idx < spec.length && spec[idx] === ":") idx++;
  if (idx === 1) return null;
  return { pattern: spec.slice(idx), exclude, top, icase: false };
}

function codexStagedPath(
  gitArgs: string[],
  cDirs: string[],
  currentDir: string | undefined,
  relSubdir: string | undefined,
  repoRoot?: (dir: string) => string | undefined,
): string | undefined {
  const sub = gitArgs[0];
  if (sub !== "add" && sub !== "stage" && sub !== "commit") return undefined;
  let effectiveDir = currentDir;
  let effectiveRel = relSubdir;
  for (const d of cDirs) {
    if (d.startsWith("/")) {
      effectiveDir = posix.normalize(d);
      effectiveRel = "";
    } else if (d.startsWith("~") || /[$`*?\\{]/.test(d)) {
      effectiveDir = undefined;
      effectiveRel = undefined;
    } else {
      effectiveDir = effectiveDir !== undefined ? posix.resolve(effectiveDir, d) : undefined;
      effectiveRel = normalisePosix(d, effectiveRel ?? "");
    }
  }
  const pathspecs = gitPathspecs(sub === "commit" ? "commit" : "add", gitArgs.slice(1));
  for (const spec of pathspecs) {
    const parsed = parseGitPathspec(spec);
    if (!parsed || parsed.exclude) continue;
    const { pattern, top, icase } = parsed;

    if (top) {
      if (effectiveDir !== undefined && repoRoot !== undefined) {
        const root = repoRoot(effectiveDir);
        if (root === undefined) continue;
        const rel = posix.relative(root, posix.resolve(root, pattern));
        if (isTopLevelCodexRel(rel, icase)) return spec;
      } else {
        const rel = normalisePosix(pattern);
        if (isTopLevelCodexRel(rel, icase)) return spec;
      }
      continue;
    }

    if (effectiveDir !== undefined && repoRoot !== undefined) {
      const root = repoRoot(effectiveDir);
      if (root === undefined) continue;
      const abs = posix.resolve(effectiveDir, pattern);
      const rel = posix.relative(root, abs);
      if (isTopLevelCodexRel(rel, icase)) return spec;
      continue;
    }

    if (pattern.startsWith("/")) {
      if (effectiveDir !== undefined) {
        const rel = posix.relative(effectiveDir, posix.normalize(pattern));
        if (isTopLevelCodexRel(rel, icase)) return spec;
      }
      continue;
    }

    const joined = normalisePosix(pattern, effectiveRel ?? "");
    if (isTopLevelCodexRel(joined, icase)) return spec;
  }
  return undefined;
}

const ASSIGNMENT_VALUE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const CONFIG_PREFIX_WORDS = new Set([
  "export", "env", "command", "builtin", "exec", "sudo", "nohup", "setsid", "caffeinate",
  "time", "timeout", "gtimeout", "nice", "xargs", "declare", "typeset", "local",
  "if", "then", "do", "else", "elif", "!", "{",
]);
const CONFIG_WRAPPER_VALUE_OPTIONS: Record<string, Set<string>> = {
  env: new Set(["-u", "-C", "--unset", "--chdir", "--argv0", "--file"]),
  sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "--user", "--group", "--host", "--prompt", "--chdir"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  gtimeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  nice: new Set(["-n", "--adjustment"]),
  xargs: new Set([
    "-n", "-I", "-L", "-P", "-s", "-a", "-d", "-E",
    "--max-args", "--max-procs", "--max-chars", "--arg-file", "--delimiter",
  ]),
  caffeinate: new Set(["-t", "-w"]),
  time: new Set(["-o", "-f", "--output", "--format"]),
};
const DURATION_WORD = /^\d+(?:\.\d+)?[smhd]?$/;
const NATIVE_CLAUDE_HOME = /^(?:~[^/]*|\$HOME|\$\{HOME\}|\/(?:Users|home)\/[^/]+)\/\.claude$/;

/** The `NAME=value` words a segment assigns before its command: bare prefixes, and those after
 *  `export`, `declare`, `env`, `sudo` and the other wrappers in CONFIG_PREFIX_WORDS. */
function leadingAssignments(rawSegment: string[]): [name: string, value: string][] {
  const found: [string, string][] = [];
  let wrapper: string | undefined;
  for (let i = 0; i < rawSegment.length; i++) {
    const word = rawSegment[i];
    const m = ASSIGNMENT_VALUE.exec(word);
    if (m) {
      found.push([m[1], m[2]]);
      continue;
    }
    if (word === "--") {
      wrapper = undefined;
      continue;
    }
    if (wrapper !== undefined && CONFIG_WRAPPER_VALUE_OPTIONS[wrapper]?.has(word)) {
      i++;
      continue;
    }
    if (word.startsWith("-")) {
      continue;
    }
    const base = basename(word);
    if (CONFIG_PREFIX_WORDS.has(base)) {
      wrapper = base;
      continue;
    }
    if (DURATION_WORD.test(word)) {
      continue;
    }
    break;
  }
  return found;
}

/** Value when a segment assigns `CLAUDE_CONFIG_DIR` to the native Claude home. */
function nativeConfigDirValue(rawSegment: string[]): string | undefined {
  for (const [name, value] of leadingAssignments(rawSegment)) {
    if (name === "CLAUDE_CONFIG_DIR" && NATIVE_CLAUDE_HOME.test(value.replace(/\/+$/, ""))) return value;
  }
  return undefined;
}

// aws-non-sso: AWS is reached only through AWS SSO. A profile counts as SSO when the AWS config file says
// so (`LaneContext.awsProfileIsSso`); a profile the file does not name, an unreadable file and a value that
// is not a literal do not. The shared credentials file is never read.
const AWS_PROFILE_VARIABLES = new Set(["AWS_PROFILE", "AWS_DEFAULT_PROFILE"]);
// Static key variables, and AWS_CONFIG_FILE: a command's own config would make the guard judge its profile
// against the wrong file.
const AWS_KEY_VARIABLES = new Set([
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE",
]);
const AWS_KEY_FIELDS = new Set(["aws_access_key_id", "aws_secret_access_key", "aws_session_token"]);
// `aws configure` alone prompts for static keys; these subcommands list profiles or expose or write keys.
const AWS_CONFIGURE_DENIED = new Set(["list-profiles", "export-credentials", "import", "mfa-login"]);
// A word naming the shared credentials file under a home directory, alone or as an option's value. A word
// with a space in it (a commit message, say) is prose, not a path.
const AWS_CREDENTIALS_WORD =
  /(?:^|=)(?:(?:~[A-Za-z0-9._-]*|\$HOME|\$\{HOME\}|\/(?:Users|home)\/[A-Za-z0-9._-]+|\/root)\/+|(?:\.\/+)?)\.aws\/+credentials(?![\w-])/;
const AWS_CREDENTIALS_IN_CODE = /\.aws\/+credentials/;

/** True when `profile` is a literal name the AWS config file marks as AWS SSO. */
function awsProfileIsSso(profile: string, lane: LaneContext): boolean {
  if (!profile || /[$`\x00]/.test(profile)) return false;
  return lane.awsProfileIsSso?.(profile) ?? false;
}

/** What breaks aws-non-sso among NAME=value pairs: a static key variable, or a non-SSO profile. */
function awsAssignment(assignments: [string, string][], lane: LaneContext): string | undefined {
  for (const [name, value] of assignments) {
    if (AWS_KEY_VARIABLES.has(name)) return name;
    if (AWS_PROFILE_VARIABLES.has(name) && value && !awsProfileIsSso(value, lane)) return `${name}=${value}`;
  }
  return undefined;
}

/** What breaks aws-non-sso in an `aws` invocation (wrapper-stripped words): a non-SSO `--profile`, or a
 *  `configure` subcommand that lists profiles or prompts for, exposes or writes static keys. */
function awsInvocation(words: string[], lane: LaneContext): string | undefined {
  if (words.length === 0 || basename(words[0]) !== "aws") return undefined;
  const positional: string[] = [];
  for (let i = 1; i < words.length; ) {
    const word = words[i];
    if (word.startsWith("-")) {
      const equals = word.indexOf("=");
      const option = equals < 0 ? word : word.slice(0, equals);
      if (classifyCliOption(option, AWS_GLOBAL_VALUE_OPTIONS, AWS_GLOBAL_BOOL_OPTIONS, true) === "value") {
        if ("--profile".startsWith(option)) {
          const profile = equals < 0 ? words[i + 1] : word.slice(equals + 1);
          if (profile === undefined) break;
          if (!awsProfileIsSso(profile, lane)) return `--profile ${profile}`;
        }
        if (equals < 0) i++;
      }
    } else {
      positional.push(word);
    }
    i++;
  }
  if (positional[0] !== "configure") return undefined;
  const subcommand = positional[1];
  if (subcommand === undefined || AWS_CONFIGURE_DENIED.has(subcommand)) return `aws ${positional.slice(0, 2).join(" ")}`;
  if ((subcommand === "get" || subcommand === "set") && positional.length > 2) {
    const field = positional[2].slice(positional[2].lastIndexOf(".") + 1).toLowerCase();
    if (AWS_KEY_FIELDS.has(field)) return `aws configure ${subcommand} ${positional[2]}`;
  }
  return undefined;
}

/** A word naming ~/.aws/credentials, the file aws-non-sso never lets a command read or copy. */
function awsCredentialsWord(words: string[]): string | undefined {
  return words.find((word) => !/\s/.test(word) && AWS_CREDENTIALS_WORD.test(word));
}

/** True when one command segment breaks aws-non-sso. `stripped` is the segment after its wrappers. */
function awsNonSsoSegment(rawSegment: string[], stripped: string[], lane: LaneContext): boolean {
  return (
    awsAssignment(leadingAssignments(rawSegment), lane) !== undefined ||
    awsInvocation(stripped, lane) !== undefined ||
    awsCredentialsWord(rawSegment) !== undefined ||
    inlineInterpreterCode(stripped).some((code) => AWS_CREDENTIALS_IN_CODE.test(code))
  );
}

/** The scan for text the parser could not read: the same rules over loose words (quotes removed), and
 *  any mention of the credentials file, since prose cannot be told from a path there. */
function awsNonSsoLoose(text: string, lane: LaneContext): boolean {
  if (AWS_CREDENTIALS_IN_CODE.test(text)) return true;
  for (const segment of looseSegments(text.replace(/[\\'"]/g, ""))) {
    if (awsAssignment(leadingAssignments(segment), lane) !== undefined) return true;
    for (let i = 0; i < segment.length; i++) {
      if (awsInvocation(segment.slice(i), lane) !== undefined) return true;
    }
  }
  return false;
}

const FOUR_DIGIT_ESC = /\\u001b/i;
const UV_RUN_VALUE_FLAGS = new Set([
  "--with", "--with-editable", "--with-requirements", "--python", "-p",
  "--directory", "--project", "--index", "--default-index", "--index-url",
  "--extra-index-url", "--group", "--only-group", "--extra", "--env-file",
]);

function unwrapUvRun(stripped: string[]): string[] {
  if (stripped.length < 3 || basename(stripped[0]) !== "uv" || stripped[1] !== "run") return stripped;
  let i = 2;
  while (i < stripped.length) {
    const tok = stripped[i];
    if (tok === "--") {
      i++;
      break;
    }
    if (tok.startsWith("-")) {
      i += UV_RUN_VALUE_FLAGS.has(tok) ? 2 : 1;
      continue;
    }
    break;
  }
  return i < stripped.length ? stripped.slice(i) : stripped;
}

/** Inline script bodies passed directly to a REPL/interpreter invocation (`node -e`, `python3 -c`, etc.). */
function inlineInterpreterCode(stripped: string[]): string[] {
  const effective = unwrapUvRun(stripped);
  if (effective.length === 0) return [];
  const head = basename(effective[0]);
  const args = effective.slice(1);
  const code: string[] = [];

  if (head === "node" || head === "nodejs" || head === "bun") {
    const valueFlags = INTERPRETER_VALUE_FLAGS[head === "bun" ? "bun" : "node"];
    for (let i = 0; i < args.length; i++) {
      const tok = args[i];
      if (tok === "--") break;
      if (tok === "-e" || tok === "--eval" || tok === "-p" || tok === "--print") {
        if (args[i + 1] !== undefined) code.push(args[++i]);
        continue;
      }
      if (!tok.startsWith("--") && tok.length > 2 && (tok.startsWith("-e") || tok.startsWith("-p"))) {
        code.push(tok.slice(2));
        continue;
      }
      if (tok.startsWith("--eval=")) {
        code.push(tok.slice("--eval=".length));
        continue;
      }
      if (tok.startsWith("--print=")) {
        code.push(tok.slice("--print=".length));
        continue;
      }
      if (!tok.startsWith("-")) break; // script file
      if (valueFlags.has(tok)) i++;
    }
    return code;
  }

  if (head === "deno") {
    if (args[0] !== "eval") return [];
    let i = 1;
    while (i < args.length && args[i].startsWith("-") && args[i] !== "--") {
      if (INTERPRETER_VALUE_FLAGS.deno.has(args[i])) i++;
      i++;
    }
    if (args[i] === "--") i++;
    if (args[i] !== undefined) code.push(args[i]);
    return code;
  }

  if (PYTHON_INTERPRETER.test(head)) {
    for (let i = 0; i < args.length; i++) {
      const tok = args[i];
      if (tok === "-" || tok === "--") break;
      if (!tok.startsWith("-")) break;
      if (tok.startsWith("--")) continue;
      const letters = tok.slice(1);
      if (letters[0] === "W" || letters[0] === "X" || letters[0] === "Q") {
        if (letters.length === 1) i++;
        continue;
      }
      const cIdx = letters.indexOf("c");
      if (cIdx >= 0) {
        if (cIdx + 1 < letters.length) code.push(letters.slice(cIdx + 1));
        else if (args[i + 1] !== undefined) code.push(args[i + 1]);
        break;
      }
      if (letters.includes("m")) break;
      if (["W", "X", "Q"].includes(letters[letters.length - 1])) i++;
    }
    return code;
  }

  if (head === "ruby" || head === "perl") {
    const valueFlags = INTERPRETER_VALUE_FLAGS[head];
    for (let i = 0; i < args.length; i++) {
      const tok = args[i];
      if (tok === "--") break;
      if (tok === "-e" || (head === "perl" && tok === "-E")) {
        if (args[i + 1] !== undefined) code.push(args[++i]);
        continue;
      }
      if ((tok.startsWith("-e") || (head === "perl" && tok.startsWith("-E"))) && tok.length > 2) {
        code.push(tok.slice(2));
        continue;
      }
      if (!tok.startsWith("-")) break;
      if (valueFlags.has(tok)) i++;
    }
    return code;
  }

  return [];
}

const REVOKED_SECRET_REASON = (name: string) =>
  `loop-guard: setting revoked GitHub secret '${name}' is blocked; use short-lived OIDC or GitHub App tokens instead.`;
const CODEX_STAGING_REASON = (path: string) =>
  `loop-guard: \`codex/\` is machine-local and is never committed or staged (${path}). Leave it out of the commit.`;
const NATIVE_CONFIG_DIR_REASON = (value: string) =>
  `loop-guard: never set CLAUDE_CONFIG_DIR to the native Claude home (${value}); the native home runs without CLAUDE_CONFIG_DIR.`;
const AWS_NON_SSO_REASON =
  "BLOCKED: AWS is reached only through AWS SSO. If the SSO session has expired, stop and ask the user to run " +
  "'aws sso login' (name the profile); do not try other profiles, static keys or ~/.aws/credentials.";
const REPL_UNICODE_ESCAPE_REASON =
  "loop-guard: in a REPL script write `\\u{1b}` or `\\x1b`, never a four-digit unicode escape (`\\u001b`).";

export function fallbackScan(text: string, role: Role, depth = 0, lane: LaneContext = {}): Decision {
  const clean = text.replace(/[\\'"]/g, "");
  if (FALLBACK_BACKGROUND.test(clean)) {
    return block(
      fallbackReason(
        "a command-terminating `&` detaches a process outside loop-wait; use watch_start for long-running processes instead.",
      ),
    );
  }
  const hasRawFourDigitEsc = FOUR_DIGIT_ESC.test(text);
  for (const segment of looseSegments(clean)) {
    const nativeDir = nativeConfigDirValue(segment);
    if (nativeDir) return block(fallbackReason(NATIVE_CONFIG_DIR_REASON(nativeDir)));

    for (let i = 0; i < segment.length; i++) {
      const word = segment[i];
      const bare = basename(word.replace(/^.*[=!]/, ""));
      if (DETACH_WORDS.has(basename(word))) {
        return block(fallbackReason(`'${basename(word)}' detaches a process outside loop-wait; use watch_start instead.`));
      }
      if (bare === "gh") {
        const revoked = revokedSecretWrite(["gh", ...segment.slice(i + 1)]);
        if (revoked) return block(fallbackReason(REVOKED_SECRET_REASON(revoked)));
      }
      if (bare !== "git") continue;
      const tokens = ["git", ...segment.slice(i + 1)];
      const literal = checkGitPushAddCommit(gitArguments(tokens), role, lane);
      if (literal) return block(fallbackReason(literal.reason ?? ""));
      const literalCodex = codexStagedPath(gitArguments(tokens), gitCDirs(tokens), lane.cwd, undefined, lane.repoRoot);
      if (literalCodex) return block(fallbackReason(CODEX_STAGING_REASON(literalCodex)));
      const resolved = resolveGitArguments(tokens);
      if (resolved.shellCommand !== undefined && depth < MAX_FALLBACK_DEPTH) {
        const nested = fallbackScan(resolved.shellCommand, role, depth + 1, lane);
        if (nested.block) return nested;
      } else if (resolved.aliasText !== undefined && depth < MAX_FALLBACK_DEPTH) {
        const nested = fallbackScan(resolved.aliasText, role, depth + 1, lane);
        if (nested.block) return nested;
      } else {
        const expanded = checkGitPushAddCommit(resolved.args, role, lane);
        if (expanded) return block(fallbackReason(expanded.reason ?? ""));
        const expandedCodex = codexStagedPath(resolved.args, gitCDirs(tokens), lane.cwd, undefined, lane.repoRoot);
        if (expandedCodex) return block(fallbackReason(CODEX_STAGING_REASON(expandedCodex)));
      }
    }
    const words = stripWrappers(stripReservedWords(segment));
    if (hasRawFourDigitEsc && inlineInterpreterCode(words).length > 0) {
      return block(fallbackReason(REPL_UNICODE_ESCAPE_REASON));
    }
    if (role === "lane") {
      const forbidden = fallbackLaneCheck(segment, lane.proto);
      if (forbidden) return block(fallbackReason(`'${forbidden}' ${LANE_FORBIDDEN_REASON}.`));
      const control = loopControlWrite(words, lane.cwd);
      if (control) return block(fallbackReason(loopControlReason(control)));
    }
    if (lane.proto) {
      if (role === "root") {
        const forged = loopStateRefusal(words, text);
        if (forged) return block(fallbackReason(forged));
        // The loose words cannot tell a redirected file from an argument: any input redirection
        // in text that runs `loop-state append` is refused.
        if (loopStateArgs(words)?.[0] === "append" && FALLBACK_STDIN_REDIRECT.test(text)) return block(fallbackReason(STDIN_FILE_REASON));
        const control = rootControlWrite(words, lane.cwd);
        if (control) return block(fallbackReason(rootControlReason(control)));
      }
      const write = protectedWrite(fileWriteCandidates(words), lane);
      if (write) return block(fallbackReason(write));
    }
  }
  for (const m of clean.matchAll(FALLBACK_REDIRECT)) {
    if (role === "lane" && isLoopControlPath(m[1], lane.cwd)) {
      return block(fallbackReason(loopControlReason(m[1])));
    }
    if (role === "root" && lane.proto && isLoopControlPath(m[1], lane.cwd, { root: true })) {
      return block(fallbackReason(rootControlReason(m[1])));
    }
    const write = protectedWrite([m[1]], lane);
    if (write) return block(fallbackReason(write));
  }
  return allow();
}

// ---------------------------------------------------------------------------
// Public: evaluateBashCommand
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Declared gate invocation forms
// ---------------------------------------------------------------------------

/** One accepted gate invocation: `&&` steps (`cd`, `export`) before one pipeline whose first
 *  command is the wrapper under assignment, `env` and `timeout` prefixes, then `tail`. */
interface GateForm {
  steps: ({ cd: string } | { exports: string[] })[];
  prefix: string[];
  wrapper: string;
  name: string;
  mergeStderr: boolean;
  pipeline: string[][];
}

const GATE_FORM_REASON =
  "loop-guard: a declared gate runs as `loop-gate-lock <name>`, optionally after `cd <dir in this worktree> &&` and " +
  "`export NAME=value &&` steps, under `NAME=value`, `env NAME=value` and `timeout` prefixes, with `2>&1` and pipes " +
  "to `tail`; other commands, operators, substitutions, redirections and context-changing variables are refused " +
  "around it. The gate's output is returned by this tool, so tee is not accepted and no file is needed";
/** Variables that move a gate to another checkout, shell startup, loader or interpreter, or loop control. */
const GATE_CONTEXT_VARIABLE =
  /^(?:GIT_\w*|LOOP_PI_\w*|BASH_FUNC_\w*|LD_\w*|DYLD_\w*|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|IFS|CDPATH|PATH|HOME|PWD|OLDPWD|PS4|PROMPT_COMMAND|NODE_OPTIONS|PYTHONSTARTUP|PYTHONPATH|PERL5OPT|RUBYOPT)$/;
const GATE_STDERR_SENTINEL = "\x01stderr";
const GATE_DURATION = /^\d+(?:\.\d+)?[smhd]?$/;
/** More prefix words than `stripWrappers` strips are refused, so no prefix count hides the wrapper. */
const GATE_MAX_PREFIX_WORDS = 16;

function gateAssignment(word: string): boolean {
  return ASSIGNMENT.test(word) && !GATE_CONTEXT_VARIABLE.test(word.slice(0, word.indexOf("=")));
}

/** Parse the whole command as a gate invocation, or say why it is not one. */
function parseGateForm(command: string): GateForm | string {
  // `2>&1` is the one redirection kept; it becomes a word only the gate command may end with.
  if (/[\x01\n\r$`;<()]/.test(command)) return GATE_FORM_REASON;
  const text = command.replace(/(^|[ \t])2>&1(?=[ \t|]|$)/g, `$1 ${GATE_STDERR_SENTINEL} `);
  if (/[<>]/.test(text)) return GATE_FORM_REASON;
  const tokens = lex(text);
  if (!tokens) return GATE_FORM_REASON;
  const chain: string[][][] = [[[]]];
  for (const token of tokens) {
    const pipeline = chain[chain.length - 1];
    if (!isOp(token)) pipeline[pipeline.length - 1].push(token);
    else if (token.op === "|") pipeline.push([]);
    else if (token.op === "&&") chain.push([[]]);
    else return GATE_FORM_REASON;
  }
  if (chain.some((pipeline) => pipeline.some((segment) => segment.length === 0))) return GATE_FORM_REASON;

  const steps: GateForm["steps"] = [];
  for (const pipeline of chain.slice(0, -1)) {
    const step = pipeline.length === 1 ? pipeline[0] : [];
    if (step[0] === "cd" && step.length === 2) steps.push({ cd: step[1] });
    else if (step[0] === "export" && step.length > 1 && step.slice(1).every(gateAssignment)) steps.push({ exports: step.slice(1) });
    else return GATE_FORM_REASON;
  }

  const [gate, ...pipeline] = chain[chain.length - 1];
  let i = 0;
  while (i < gate.length) {
    const word = gate[i];
    if (gateAssignment(word)) { i++; continue; }
    if (word === "env") { i++; continue; }
    if (word === "timeout") {
      i++;
      while (/^-/.test(gate[i] ?? "")) {
        const flag = gate[i];
        if (/^(?:--foreground|--preserve-status|-v|--verbose|--signal=[A-Z0-9]+|-s[A-Z0-9]+|--kill-after=\d+(?:\.\d+)?[smhd]?|-k\d+(?:\.\d+)?[smhd]?)$/.test(flag)) i++;
        else if ((flag === "-s" || flag === "--signal") && /^[A-Z0-9]+$/.test(gate[i + 1] ?? "")) i += 2;
        else if ((flag === "-k" || flag === "--kill-after") && GATE_DURATION.test(gate[i + 1] ?? "")) i += 2;
        else return GATE_FORM_REASON;
      }
      if (!GATE_DURATION.test(gate[i] ?? "")) return GATE_FORM_REASON;
      i++;
      continue;
    }
    break;
  }
  if (i > GATE_MAX_PREFIX_WORDS) return GATE_FORM_REASON;
  const rest = gate.slice(i);
  const mergeStderr = rest[rest.length - 1] === GATE_STDERR_SENTINEL;
  if (mergeStderr) rest.pop();
  if (rest.length !== 2 || basename(rest[0]) !== "loop-gate-lock") return GATE_FORM_REASON;
  for (const segment of [...pipeline, ...chain.slice(0, -1).flat()]) {
    if (segment.includes(GATE_STDERR_SENTINEL)) return GATE_FORM_REASON;
  }
  for (const segment of pipeline) {
    const args = segment.slice(1);
    if (segment[0] === "tail") {
      const ok = args.every((arg, k) => /^(?:-\d+|-n\+?\d+|--lines=\+?\d+)$/.test(arg) ||
        (arg === "-n" && /^\+?\d+$/.test(args[k + 1] ?? "")) || (args[k - 1] === "-n" && /^\+?\d+$/.test(arg)));
      if (!ok) return GATE_FORM_REASON;
    } else {
      return GATE_FORM_REASON;
    }
  }
  return { steps, prefix: gate.slice(0, i), wrapper: rest[0], name: rest[1], mergeStderr, pipeline };
}

/** Why an accepted gate form is refused, or undefined: each `cd` target must be a directory in this
 * checkout, outside `.git`. The cd steps are checked so the form stays honest, but never run: the gate
 * runs in the bound cwd whatever they say, and the bound command carries none. */
function gateFormRefusal(form: GateForm, lane: LaneContext): string | undefined {
  let directory = lane.gates?.cwd ?? lane.cwd;
  for (const step of form.steps) {
    if (!("cd" in step)) continue;
    const target = step.cd;
    const next = directory && lane.inWorktree && !target.startsWith("-") && !/[*?[\]{}~]/.test(target)
      ? lane.inWorktree(posix.resolve(directory, target)) : undefined;
    if (!next) return `loop-guard: a declared gate's \`cd ${target}\` must stay inside this worktree and outside .git; other paths are refused.`;
    directory = next;
  }
  return undefined;
}

/** The checks for an accepted gate form: a declared name, its targets, and the declared command
 *  itself under every existing rule. */
function gateInvocationRefusal(form: GateForm, role: Role, gitAliasDepth: number, lane: LaneContext): Decision | undefined {
  const gate = lane.gates?.gates.find((g) => g.name === form.name);
  if (!gate) return block("loop-guard: loop-gate-lock takes exactly one declared gate name; execution binding flags are guard-owned.");
  const refusal = gateFormRefusal(form, lane);
  if (refusal) return block(refusal);
  const declared = parseCommand(gate.command, role);
  if (!declared || declared.segments.some((s) => basename(stripWrappers(s)[0] ?? "") === "loop-gate-lock")) {
    return block("loop-guard: nested gate wrappers are not supported in declarations.");
  }
  const decision = evaluateBashCommand(gate.command, role, gitAliasDepth, { ...lane, gates: undefined });
  return decision.block ? decision : undefined;
}

function quoteGateWord(word: string): string {
  const assignment = ASSIGNMENT.exec(word);
  return assignment ? `${assignment[0]}${quoteForShell(word.slice(assignment[0].length))}` : quoteForShell(word);
}

/** Bind an approved gate invocation: rebuild its accepted form with every word shell-quoted and the
 * guard-owned `--cwd` and `--sha256` after the gate name. The cd steps are dropped: the gate runs in the
 * bound cwd. A pipeline runs under `bash` (found on PATH, startup files unset) with `pipefail`, so a pipe
 * to `tail` still reports the gate's own exit status whatever shell runs the tool: `watch_process` uses
 * /bin/sh, which need not know pipefail.
 * Runtime handlers replace the model's tool input, never accept model-supplied binding flags. */
export function bindGateExecution(command: string, declarations: GateDeclarations): string {
  const form = parseGateForm(command);
  if (typeof form === "string") return command;
  if (!declarations.cwd || !declarations.sha256) throw new Error("gate approval has no execution binding");
  const gate = [...form.prefix.map(quoteGateWord), quoteForShell(form.wrapper), quoteForShell(form.name),
    "--cwd", quoteForShell(declarations.cwd), "--sha256", quoteForShell(declarations.sha256)].join(" ") +
    (form.mergeStderr ? " 2>&1" : "");
  const pipeline = [gate, ...form.pipeline.map((segment) => segment.map(quoteForShell).join(" "))].join(" | ");
  const steps = form.steps.flatMap((step) => "cd" in step ? [] : [`export ${step.exports.map(quoteGateWord).join(" ")}`]);
  const bound = [...steps, pipeline].join(" && ");
  return form.pipeline.length ? `env -u BASH_ENV -u ENV bash -c ${quoteForShell(`set -o pipefail; ${bound}`)}` : bound;
}

/** The declared command an accepted gate form runs, for the shared hook adapters. Read through the
 *  same parser as detection and binding. */
export function wrappedGateCommands(command: string, declarations: GateDeclarations): string[] {
  const form = parseGateForm(command);
  if (typeof form === "string") return [];
  const gate = declarations.gates.find((g) => g.name === form.name);
  return gate ? [gate.command] : [];
}

// Compare executable segments, not quoted inert text. Shell -c parents are redundant:
// their parsed children carry the commands. Prefix wrappers do not hide naked gates.
function gateSegments(parsed: ParsedCommand): string[][] {
  return parsed.segments.map(stripWrappers).filter((s) => s.length && unwrapShellC(s) === null);
}

function containsGate(segments: string[][], signature: string[][]): boolean {
  return signature.length > 0 && segments.some((_, start) => signature.every((wanted, i) => {
    const actual = segments[start + i];
    return actual !== undefined && wanted.length <= actual.length && wanted.every((word, j) => actual[j] === word);
  }));
}

export function evaluateBashCommand(
  command: string,
  role: Role,
  gitAliasDepth = 0,
  lane: LaneContext = {},
): Decision {
  if (command.includes(NUL)) {
    return block("loop-guard: a NUL character cannot appear in a command");
  }
  const parsed = parseCommand(command, role, 0, { heredocs: [] }, { currentDir: lane.cwd, relSubdir: undefined });
  if (lane.gates?.error) return block(`loop-guard: ${lane.gates.error}`);
  if (lane.gates?.gates.length) {
    const segments = parsed ? gateSegments(parsed) : [];
    for (const gate of lane.gates.gates) {
      const declared = parseCommand(gate.command, role);
      if (!declared) return block(`loop-guard: declared gate '${gate.name}' cannot be parsed.`);
      if (containsGate(segments, gateSegments(declared)) || (!parsed && command.includes(gate.command))) {
        return block(`loop-guard: declared gate '${gate.name}' must run through \`loop-gate-lock ${gate.name}\`.`);
      }
    }
  }
  if (!parsed && command.includes("loop-gate-lock")) {
    return block("loop-guard: unparseable gate wrapper commands are refused; use a direct name-only invocation.");
  }
  if (!parsed) {
    if (awsNonSsoLoose(command, lane)) return block(fallbackReason(AWS_NON_SSO_REASON));
    return fallbackScan(command, role, 0, lane);
  }
  if (parsed.interpreterScripts.some((script) => script.includes("loop-gate-lock")) || parsed.segments.some((raw) => {
    const words = stripWrappers(raw);
    return isInterpreterHead(basename(words[0] ?? "")) && words.slice(1).some((arg) => arg.includes("loop-gate-lock"));
  })) {
    return block("loop-guard: gate wrappers inside interpreter code are unsupported; use a direct name-only invocation.");
  }

  // One parser decides: an accepted gate form gets the gate checks here, and any other command that
  // reaches the wrapper (or hides it behind more prefixes than stripWrappers strips) is refused below.
  const gateForm = parseGateForm(command);
  if (typeof gateForm !== "string") {
    const refusal = gateInvocationRefusal(gateForm, role, gitAliasDepth, lane);
    if (refusal) return refusal;
  } else if (parsed.segments.some((raw) => stripOneWrapper(stripWrappers(raw)) !== null && raw.some((w) => basename(w) === "loop-gate-lock"))) {
    return block(`${gateForm}.`);
  }

  if (parsed.hasBackgroundOperator) {
    return block(
      "loop-guard: a command-terminating `&` (nohup/disown/setsid or a bare background operator) detaches a " +
        "process outside loop-wait; use watch_start for long-running processes instead.",
    );
  }

  const stdinRedirected = new Set(parsed.stdinRedirectedSegments);
  const fallbackDirs: DirState[] = [{ currentDir: lane.cwd, relSubdir: undefined }];
  for (const rawSegment of parsed.segments) {
    const stripped = stripWrappers(rawSegment);
    if (stripped.length > 0 && basename(stripped[0]) === "gh") {
      const revoked = revokedSecretWrite(stripped);
      if (revoked) return block(REVOKED_SECRET_REASON(revoked));
    }
  }
  for (const rawSegment of parsed.segments) {
    const nativeDir = nativeConfigDirValue(rawSegment);
    if (nativeDir) return block(NATIVE_CONFIG_DIR_REASON(nativeDir));

    const stripped = stripWrappers(rawSegment);
    if (stripped.length === 0) continue;
    const head = basename(stripped[0]);

    if (awsNonSsoSegment(rawSegment, stripped, lane)) return block(AWS_NON_SSO_REASON);

    if (inlineInterpreterCode(stripped).some((snippet) => FOUR_DIGIT_ESC.test(snippet))) {
      return block(REPL_UNICODE_ESCAPE_REASON);
    }

    if (head === "loop-gate-lock" && typeof gateForm === "string") {
      if (stripped.length !== 2 || !lane.gates?.gates.some((g) => g.name === stripped[1])) {
        return block("loop-guard: loop-gate-lock takes exactly one declared gate name; execution binding flags are guard-owned.");
      }
      return block(`${gateForm}.`);
    }

    if (head === "nohup" || head === "disown" || head === "setsid") {
      return block(`loop-guard: '${head}' detaches a process outside loop-wait; use watch_start instead.`);
    }

    if (head === "git") {
      // Evaluate the UNEXPANDED command first (main-thread course correction,
      // 2026-09-27): real git ignores an alias whose name shadows a built-in
      // subcommand - `git -c alias.push=status push --force origin main`
      // still runs the real `push --force`, never `status` - so the
      // alias-expanded reading alone would miss it. Rather than hardcode a
      // built-in-name list (which drifts against git's own set), always check
      // the literal subcommand token too and block if either reading blocks.
      const literalGitArgs = gitArguments(stripped);
      const cDirs = [...wrapperChdirs(rawSegment), ...gitCDirs(stripped)];
      const segDirs = parsed.segmentDirs.get(rawSegment) ?? fallbackDirs;
      // Only a bare `git push` that is the whole call (no env prefix, wrapper, global option such as -C or -c, or
      // other command before or after it, so nothing can repoint the remote after the check) run in one
      // known directory may use an owner-listed delete: the check reads that directory's remote.
      const plainGitPush = stripped.length === rawSegment.length && rawSegment[0] === "git" && stripped[1] === "push";
      const listedCwd = plainGitPush && LISTED_DELETE_CALL.test(command) && segDirs.length === 1 ? segDirs[0].currentDir : undefined;
      const literalDecision = checkGitPushAddCommit(literalGitArgs, role, lane, listedCwd);
      if (literalDecision) return literalDecision;
      for (const dir of segDirs) {
        const literalCodex = codexStagedPath(literalGitArgs, cDirs, dir.currentDir, dir.relSubdir, lane.repoRoot);
        if (literalCodex) return block(CODEX_STAGING_REASON(literalCodex));
      }

      const resolved = resolveGitArguments(stripped);
      if (resolved.shellCommand !== undefined) {
        // `git -c alias.<name>=!<shell>` (C4 item 5): the alias runs a shell
        // command, not a git subcommand, so evaluate it exactly like any
        // other nested shell command. Depth-bounded against a pathological
        // alias cycle; past the bound the alias text gets the fallback scan.
        const aliasDecision =
          gitAliasDepth >= MAX_GIT_ALIAS_DEPTH
            ? fallbackScan(resolved.shellCommand, role, 0, lane)
            : evaluateBashCommand(resolved.shellCommand, role, gitAliasDepth + 1, lane);
        if (aliasDecision.block) return aliasDecision;
      } else if (resolved.unparseable) {
        // The alias's own body could not be lexed (e.g. an unterminated
        // quote): never treat it as an inert literal subcommand string.
        const aliasDecision = fallbackScan(resolved.aliasText ?? rawSegment.join(" "), role, 0, lane);
        if (aliasDecision.block) return aliasDecision;
      } else {
        const aliasExpandedDecision = checkGitPushAddCommit(resolved.args, role, lane, listedCwd);
        if (aliasExpandedDecision) return aliasExpandedDecision;
        for (const dir of segDirs) {
          const expandedCodex = codexStagedPath(resolved.args, cDirs, dir.currentDir, dir.relSubdir, lane.repoRoot);
          if (expandedCodex) return block(CODEX_STAGING_REASON(expandedCodex));
        }
      }
    }

    if (isInterpreterHead(head)) {
      // Inline code is allowed; its text gets the fallback scan.
      for (const arg of stripped.slice(1)) {
        const decision = fallbackScan(arg, role, 0, lane);
        if (decision.block) return decision;
      }
    }

    if (lane.proto) {
      if (role === "root") {
        const forged = loopStateRefusal(stripped, command, stdinRedirected.has(rawSegment));
        if (forged) return block(forged);
        const control = rootControlWrite(stripped, lane.cwd);
        if (control) return block(rootControlReason(control));
      }
      const write = protectedWrite(fileWriteCandidates(stripped), lane);
      if (write) return block(write);
    }

    if (role === "lane") {
      const control = loopControlWrite(stripped, lane.cwd);
      if (control) return block(loopControlReason(control));
      const forbidden = classifyLaneForbidden(stripped, { proto: lane.proto });
      if (forbidden) return block(`loop-guard: '${forbidden.label}' ${LANE_FORBIDDEN_REASON}.`);
    }
  }

  if (role === "lane") {
    for (const target of parsed.writeTargets) {
      if (isLoopControlPath(target, lane.cwd)) return block(loopControlReason(target));
    }
  }
  if (role === "root" && lane.proto) {
    for (const target of parsed.writeTargets) {
      if (isLoopControlPath(target, lane.cwd, { root: true })) return block(rootControlReason(target));
    }
  }
  const redirected = protectedWrite(parsed.writeTargets, lane);
  if (redirected) return block(redirected);

  if (awsCredentialsWord(parsed.readTargets) !== undefined || awsCredentialsWord(parsed.writeTargets) !== undefined) {
    return block(AWS_NON_SSO_REASON);
  }
  for (const script of parsed.interpreterScripts) {
    if (AWS_CREDENTIALS_IN_CODE.test(script)) return block(AWS_NON_SSO_REASON);
    if (FOUR_DIGIT_ESC.test(script)) return block(REPL_UNICODE_ESCAPE_REASON);
    const decision = fallbackScan(script, role, 0, lane);
    if (decision.block) return decision;
  }
  for (const piped of parsed.pipedInterpreterInputs) {
    if (AWS_CREDENTIALS_IN_CODE.test(piped)) return block(AWS_NON_SSO_REASON);
    if (FOUR_DIGIT_ESC.test(piped)) return block(REPL_UNICODE_ESCAPE_REASON);
  }

  return allow();
}

// ---------------------------------------------------------------------------
// Root-only rules: subagent, watch_process, bg_wait (C4 item 4)
// ---------------------------------------------------------------------------

export interface SubagentInput {
  agent?: unknown;
  task?: unknown;
  machine?: unknown;
  acceptance?: unknown;
  gate?: unknown;
  workflow?: unknown;
  action?: unknown;
  async?: unknown;
  workflowScript?: unknown;
  workflowScriptPath?: unknown;
  [key: string]: unknown;
}

/** True for a call shape that launches a child (as opposed to a management,
 *  status, or control action): a direct `{agent, task}` launch, or a workflow
 *  launch via `workflowScript`/`workflowScriptPath`/the named `workflow`
 *  resource field. Used both to decide the agent-allowlist check and to track
 *  "is any async subagent run active" in root.ts. */
export function isSubagentLaunch(raw: SubagentInput): boolean {
  const input = subagentFields(raw);
  if (typeof input.agent === "string" && typeof input.task === "string") return true;
  if (Array.isArray(input.tasks)) return true;
  if (Array.isArray(input.chain)) return true;
  if (typeof input.workflowScript === "string") return true;
  if (typeof input.workflowScriptPath === "string") return true;
  // pi-subagents 0.83.0 takes script text as `options.script` and lowers it to `workflowScript`;
  // with an action (`validate`) it launches nothing.
  if (typeof input.script === "string" && input.action === undefined) return true;
  if (typeof input.workflow === "string") return true;
  return false;
}

/** True for a launch that runs in the background (the default for every
 *  launch shape unless the call explicitly sets `async: false`). */
export function isAsyncSubagentLaunch(input: SubagentInput): boolean {
  return isSubagentLaunch(input) && subagentFields(input).async !== false;
}

/** Every check reads the merged view (SEAMS: pi-subagents 0.77.0 `options`), so a field moved
 *  into `options` is refused exactly as at the top level. */
export function evaluateSubagentCall(raw: SubagentInput, roster: ReadonlySet<string> = C3_AGENTS): Decision {
  const merged = subagentCallView(raw);
  if (!merged.ok) return block(merged.reason);
  const input: SubagentInput = merged.view;
  if (input.machine !== undefined) {
    return block("loop-guard: `subagent` calls may not set `machine` (root rule, C4 item 4).");
  }
  const policy = evaluateSubagentPolicyFields(input);
  if (policy.block) return policy;
  if (isSubagentLaunch(input) && typeof input.agent === "string" && !roster.has(input.agent)) {
    return block(`loop-guard: '${input.agent}' is outside the agent set the root may spawn (${[...roster].join(", ")}).`);
  }
  return allow();
}

/** Armed-run rule: a launch whose first non-empty line `parseBrief` rejects is refused. Such a lane
 *  would be missing from the state log and from patch capture, with no signal to the root. Applies
 *  to every roster agent: reviewer and scout lanes are recorded from the same header. */
export function evaluateBriefHeader(raw: SubagentInput): Decision {
  const input = subagentFields(raw);
  if (input.action !== undefined || typeof input.agent !== "string" || typeof input.task !== "string") return allow();
  if (parseBrief(input.task)) return allow();
  const first = input.task.split(/\r?\n/).find((line) => line.trim() !== "")?.trim() ?? "";
  const seen = first.length > 100 ? `${first.slice(0, 100)}...` : first;
  return block(
    `loop-guard: the first non-empty line of a lane brief must be exactly \`${BRIEF_HEADER_FORM}\`, ` +
      "with a colon after Lane, Task and Tier, the middle dot as separator and no middle dot inside the title; " +
      "a lane whose header differs is missing from the state log and from patch capture. " +
      `Got: \`${seen}\`. Relaunch with the header corrected.`,
  );
}

const named = (value: unknown) => typeof value === "string" && value.trim() !== "";

/** A control action must name its run. 0.84.0 refuses an id-less interrupt itself
 *  (upstream #3081); the guard remains the backstop. A dir does not name an interrupt
 *  target; stop, steer and resume accept it. */
function controlTargetBlock(input: Record<string, unknown>): Decision | undefined {
  const action = typeof input.action === "string" ? input.action.trim() : undefined;
  // interrupt, stop and steer target `runId ?? id`; resume reads `id ?? runId`.
  // Preserve the package's precedence, including an empty runId beside a named id.
  const byId = named(action === "resume" ? input.id ?? input.runId : input.runId ?? input.id);
  if (action === "interrupt" && !byId) {
    return block("loop-guard: `interrupt` needs an explicit run `id` (without one the package interrupts the newest run, which may be another lane).");
  }
  if ((action === "stop" || action === "steer" || action === "resume") && !byId && !named(input.dir)) {
    return block(`loop-guard: \`${action}\` needs an explicit run \`id\` (or \`dir\`).`);
  }
  return undefined;
}

/** Shared host-execution policy only. Native child role/depth/allowlists stay native-owned. */
export function evaluateSubagentPolicyFields(raw: SubagentInput): Decision {
  const merged = subagentCallView(raw);
  if (!merged.ok) return block(merged.reason);
  const input = merged.view;
  if (input.acceptance !== undefined) {
    return block("loop-guard: `subagent` calls may not carry `acceptance` (spawns a shell in the host process).");
  }
  if (input.gate !== undefined) {
    return block("loop-guard: `subagent` calls may not carry `gate` (spawns a shell in the host process).");
  }
  if (input.fast !== undefined) {
    return block("loop-guard: `subagent` calls may not set `fast` (operator `/speed` owns the speed tier).");
  }
  const target = controlTargetBlock(input);
  if (target) return target;
  if (input.tasks !== undefined || input.chain !== undefined) {
    return block(
      "loop-guard: batch `tasks` and `chain` launches are not used in loop-pi. Launch each lane as its own async `subagent` call with {agent, task}.",
    );
  }
  // pi-subagents' own guidance asks for one workflow call holding
  // every child. The loop protocol launches each lane as its own async call instead:
  // only single-agent launches get the checkpoint steer before `timeoutMs`,
  // and each lane's completion wakes the root separately. pi-subagents 0.77.0
  // carries a workflow in one `workflow` field (`true` for the reply's js
  // block, a path, or a named resource); the removed `workflowScript` /
  // `workflowScriptPath` stay listed as a backstop. 0.83.0 also takes script text
  // as `options.script`, which it lowers to `workflowScript` after this hook runs.
  // `action: "validate"` with the removed fields launches nothing and stays allowed.
  const carriesWorkflow =
    input.workflow !== undefined || input.workflowScript !== undefined || input.workflowScriptPath !== undefined ||
    input.script !== undefined;
  if (carriesWorkflow && input.action === undefined) {
    return block(
      "loop-guard: workflows are not used in loop-pi (loop protocol, pi harness file). Launch each lane as its " +
        "own async `subagent` call with {agent, task}; the pi-subagents 'one workflow call' guidance does not " +
        "apply in this home.",
    );
  }
  if (input.workflow !== undefined) {
    return block("loop-guard: `subagent` calls may not carry a `workflow` (it runs host commands or children outside the loop protocol).");
  }
  // `validate` only checks a script; any other action with `options.script` (`schedule.create`) can run it.
  // The package already rejects the removed `workflowScript` / `workflowScriptPath` fields outside
  // `validate`; refusing them here as well keeps that true if it stops.
  const validating = typeof input.action === "string" && input.action.trim() === "validate";
  if (input.script !== undefined && !validating) {
    return block("loop-guard: `subagent` calls may not carry a workflow script (`options.script`) except to `validate` it.");
  }
  if ((input.workflowScript !== undefined || input.workflowScriptPath !== undefined) && !validating) {
    return block("loop-guard: `subagent` calls may not carry `workflowScript` or `workflowScriptPath` except to `validate` it.");
  }
  return allow();
}

function evaluateSplitSubagentCommon(raw: SubagentInput): { decision: Decision; input?: Record<string, unknown> } {
  const merged = subagentCallView(raw);
  if (!merged.ok) return { decision: block(merged.reason) };
  const input = merged.view;
  if (input.machine !== undefined) {
    return { decision: block("loop-guard: `subagent` calls may not set `machine` (root rule, C4 item 4).") };
  }
  const policy = evaluateSubagentPolicyFields(input);
  if (policy.block) return { decision: policy };
  return { decision: allow(), input };
}

export function evaluateSubagentResume(raw: SubagentInput): Decision {
  const common = evaluateSplitSubagentCommon(raw);
  if (common.decision.block) return common.decision;
  const input = common.input!;
  if (!named(input.id)) {
    return block("loop-guard: `subagent_resume` needs an explicit non-empty run `id`.");
  }
  return allow();
}

export function evaluateSubagentSteer(raw: SubagentInput): Decision {
  const common = evaluateSplitSubagentCommon(raw);
  if (common.decision.block) return common.decision;
  const input = common.input!;
  if (!named(input.id)) {
    return block("loop-guard: `subagent_steer` needs an explicit non-empty run `id`.");
  }
  return allow();
}

export function evaluateSubagentStop(raw: SubagentInput): Decision {
  const common = evaluateSplitSubagentCommon(raw);
  if (common.decision.block) return common.decision;
  const input = common.input!;
  const ids = input.ids;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every(named)) {
    return block("loop-guard: `subagent_stop` needs a non-empty `ids` array of explicit run ids.");
  }
  return allow();
}

export function evaluateSubagentReply(raw: SubagentInput): Decision {
  const common = evaluateSplitSubagentCommon(raw);
  if (common.decision.block) return common.decision;
  const input = common.input!;
  if (!named(input.replyTo)) {
    return block("loop-guard: `subagent_reply` needs an explicit non-empty `replyTo` id.");
  }
  return allow();
}

export function evaluateSubagentStatus(raw: SubagentInput): Decision {
  return evaluateSplitSubagentCommon(raw).decision;
}

export function evaluateSubagentAgents(raw: SubagentInput): Decision {
  return evaluateSplitSubagentCommon(raw).decision;
}

export function evaluateSubagentWorkflow(): Decision {
  return block(
    "loop-guard: `subagent_workflow` is blocked; loop-pi runs no workflows. Launch each lane as its own async `subagent` call with {agent, task}.",
  );
}

export function evaluateWatchProcess(asyncRunActive: boolean): Decision {
  if (asyncRunActive) {
    return block(
      "loop-guard: `watch_process` is blocked on the root while an async subagent run is active; it would " +
        "delay a pushed completion. Use `watch_start` instead.",
    );
  }
  return allow();
}

export function evaluateSubagentWait(): Decision {
  return block("loop-guard: `subagent_wait` is blocked; the root waits by push (loop-wait), never a blocking wait tool.");
}

export function evaluateBgWait(): Decision {
  return block("loop-guard: `bg_wait` is blocked; the root waits by push (loop-wait), never a blocking wait tool.");
}

/** pi-subagents 0.88.0 offers each workflow child start to `tool_call` handlers as a nested
 *  `subagent_launch` call (src/extension/subagent-launch-tool.js); its only callers are the scripted
 *  and foreground workflow child launches in subagent-executor.js. Loop-pi runs no workflows, so a
 *  child start that reaches this tool came from a path the `subagent` rules did not see: refuse it. */
export const SUBAGENT_LAUNCH_TOOL = "subagent_launch";

export function evaluateSubagentLaunchTool(): Decision {
  return block(
    "loop-guard: `subagent_launch` (a workflow child start) is refused; loop-pi runs no workflows. Launch each " +
      "lane as its own async `subagent` call with {agent, task}.",
  );
}
