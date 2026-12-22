import { parse, tokenize, traverse } from "sqlite3-parser";
import { Inference, type Param, type Span } from "./infer.ts";
import type { ResultColumn, Schema } from "./schema.ts";
import { fold, UNKNOWN, type SqlType } from "./types.ts";

export interface Problem extends Span {
  message: string;
}

export interface Analysis {
  params: Param[];
  columns: { name: string; type: SqlType; span: Span }[];
  /** The statement's first word, which stands for the query as a whole. */
  start: Span;
}

type Token = ReturnType<typeof tokenize> extends Iterable<infer T> ? T : never;

const PARAM = /^[?:@$]/;

/** Works out what a query takes and returns, or why D1 would refuse it. */
export function analyze(sql: string, schema: Schema): Analysis | Problem {
  const tokens = readTokens(sql);
  const first = tokens[0];
  if (!first) return { message: "this file holds no SQL statement", start: 0, length: 0 };

  const parsed = parse(sql);
  const described = schema.describe(sql);
  if (typeof described === "string") return { message: described, ...locate(sql, described, tokens, schema) };
  const misused = misusedQuotes(sql, tokens, schema);
  if (misused !== undefined) return { message: misused, ...locate(sql, misused, tokens, schema) };
  if (parsed.status === "error") {
    const { message, span } = parsed.errors[0]!;
    return { message: `this syntax is not supported yet: ${message}`, start: span.offset, length: span.length };
  }

  const [stmt, next] = parsed.root.cmds;
  if (!stmt) return { message: "this file holds no SQL statement", start: 0, length: 0 };
  if (next) return { message: "a query file holds one statement", start: next.span.offset, length: next.span.length };
  const tail = textAfterSemicolon(sql, tokens);
  if (tail) return { message: "D1 refuses text after the final semicolon; move it above the statement", ...tail };

  const inference = new Inference(schema, sql);
  const inferred = inference.statement(stmt) ?? [];
  const columns = described.map((column, i) => {
    const own = inferred.length === described.length ? inferred[i] : undefined;
    const trusted = own && agrees(own.origin, column);
    return { name: column.name, type: trusted ? own.type : UNKNOWN, span: own?.span ?? spanOf(first) };
  });
  const duplicate = columns.find((c, i) => columns.findIndex((other) => other.name === c.name) < i);
  if (duplicate) return { message: `two result columns are named ${duplicate.name}, and D1 keeps only the last; rename one with AS`, ...duplicate.span };
  return { params: inference.params(tokens.filter((t) => PARAM.test(t.text))), columns, start: spanOf(first) };
}

const spanOf = (token: Token): Span => ({ start: token.span.offset, length: token.span.length });

/** SQLite names the table column behind a plain reference, which guards against resolving a name differently. */
const agrees = (origin: string | undefined, { table, column }: ResultColumn): boolean =>
  origin === undefined || table === null || column === null || origin === `${fold(table)}.${fold(column)}`;

function readTokens(sql: string): Token[] {
  const tokens: Token[] = [];
  try {
    for (const token of tokenize(sql)) tokens.push(token);
  } catch {
    // An unreadable token ends the list. SQLite reports it.
  }
  return tokens;
}

function textAfterSemicolon(sql: string, tokens: readonly Token[]): Span | undefined {
  const semicolon = tokens.find((t) => t.text === ";");
  if (!semicolon) return undefined;
  const from = semicolon.span.offset + 1;
  const rest = sql.slice(from);
  const text = rest.trim();
  return text ? { start: from + rest.indexOf(text), length: text.length } : undefined;
}

/** SQLite reads an unknown name in double quotes as a string, which hides a misspelled column. */
function misusedQuotes(sql: string, tokens: readonly Token[], schema: Schema): string | undefined {
  const quoted = tokens.filter((t) => /^"[^"\]]+"$/.test(t.text));
  if (!quoted.length) return undefined;
  const strict = quoted.reduce((text, t) => splice(text, spanOf(t), `[${t.text.slice(1, -1)}]`), sql);
  const error = schema.errorOf(strict);
  return error?.startsWith("no such column") ? `${error}; use single quotes for a string` : undefined;
}

const splice = (text: string, { start, length }: Span, replacement: string): string => text.slice(0, start) + replacement + text.slice(start + length);

/** Finds what an SQLite error is about. SQLite knows the position but does not pass it on through Node. */
export function locate(sql: string, message: string, tokens: readonly Token[], schema: Schema): Span {
  const first = tokens[0];
  const last = tokens.at(-1);
  if (!first || !last) return { start: 0, length: sql.length };
  const parsed = parse(sql);
  if (parsed.status === "error") {
    const { span } = parsed.errors[0]!;
    if (span.length) return { start: span.offset, length: span.length };
    return spanOf(last);
  }

  const subject = /has no column named (.+)$/.exec(message)?.[1] ?? message;
  const candidates = new Map<string, { span: Span; stand: string }>();
  const add = (node: { span: { offset: number; length: number } }, name: string, stand: string) => {
    if (!mentions(subject, name)) return;
    const span = { start: node.span.offset, length: node.span.length };
    candidates.set(`${span.start}:${span.length}`, { span, stand });
  };
  for (const cmd of parsed.root.cmds) {
    traverse(cmd, {
      nodes: {
        Id: (n) => add(n, n.name, "NULL"),
        QualifiedExpr: (n) => add(n, `${n.table.text}.${n.column.text}`, "NULL"),
        FunctionCallExpr: (n) => add(n, n.name.name, "NULL"),
        FunctionCallStarExpr: (n) => add(n, n.name.name, "NULL"),
        QualifiedName: (n) => add(n, n.objName.text, "sqlite_schema"),
        Name: (n) => add(n, n.text, n.text),
      },
    });
  }
  const found = [...candidates.values()].toSorted((a, b) => a.span.start - b.span.start || b.span.length - a.span.length);
  // The culprit is the mention whose removal changes the error.
  const culprit = found.find(({ span, stand }) => schema.errorOf(splice(sql, span, stand)) !== message) ?? found[0];
  return culprit?.span ?? { start: first.span.offset, length: last.span.offset + last.span.length - first.span.offset };
}

/** Whether an SQLite message names `name`, as in `no such column: c.titel` or `wrong number of arguments to function MAX()`. */
function mentions(message: string, name: string): boolean {
  const text = fold(message);
  const wanted = fold(name);
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    if (!/[\w$\u0080-\uffff.]/.test(text[at - 1] ?? "") && !/[\w$\u0080-\uffff]/.test(text[at + wanted.length] ?? "")) return wanted !== "";
  }
  return false;
}
