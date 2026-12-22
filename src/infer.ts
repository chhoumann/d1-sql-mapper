import { parse, traverse } from "sqlite3-parser";
import { DATE_FUNCTIONS, FUNCTIONS, isAggregate } from "./functions.ts";
import type { Schema, Table } from "./schema.ts";
import { ANY, fold, kindsOfDeclaredType, NUM, TEXT, union, UNKNOWN, type SqlType } from "./types.ts";

type Stmt = Extract<ReturnType<typeof parse>, { status: "ok" }>["root"]["cmds"][number];
type Node = Parameters<typeof traverse>[0];
type NodeOf<Type extends Node["type"]> = Extract<Node, { type: Type }>;
type Select = NodeOf<"Select">;
type SelectFrom = NodeOf<"SelectFrom">;
type Expr = NonNullable<SelectFrom["whereClause"]>;
type From = NodeOf<"FromClause">;
type FromItem = NonNullable<From["select"]>;
type Sets = NodeOf<"UpdateStmt">["sets"];
type Returning = NodeOf<"UpdateStmt">["returning"];

export interface Span {
  start: number;
  length: number;
}

/** What a position accepts: `soft` positions take NULL without an error, but never match it. */
interface Expected {
  kinds: number;
  null: "yes" | "soft" | "no";
  label?: string;
}

export interface Param {
  label: string;
  type: SqlType;
  span: Span;
}

interface Column {
  name: string;
  type: SqlType;
  span: Span;
  /** The table column this value is read from, when it is a plain reference. */
  origin?: string;
}

interface SourceColumn {
  name: string;
  type: SqlType;
  visible: boolean;
  origin?: string;
}

/** One table in a FROM clause. Its columns belong to this query alone, so narrowing them is local. */
interface Source {
  name: string;
  columns: SourceColumn[];
  hasRowid: boolean;
  /** An outer join can leave this table without a row. */
  optional: boolean;
}

interface Scope {
  parent: Scope | undefined;
  tables: Tables;
  sources: Source[];
  aliases: Map<string, SqlType>;
  /** Columns joined by USING or NATURAL, which `*` returns once. */
  merged: Set<string>;
  /** A RIGHT or FULL join is present, so a merged column can come from either side. */
  rightJoined: boolean;
  grouped: boolean;
  aggregated: boolean;
  /** An aggregate without GROUP BY returns one row even when no row matched. */
  mayBeEmpty: boolean;
  inAggregate: boolean;
}

interface Result {
  columns: Column[];
  exactlyOneRow: boolean;
}

/** Common table expressions by name. */
type Tables = ReadonlyMap<string, SourceColumn[]>;
type Ref = { source: Source; column: SourceColumn };

const LEFT = 8;
const RIGHT = 16;
const NATURAL = 4;
const NONE: Tables = new Map();
const NUMBER: SqlType = { kinds: NUM, nullable: false };
const BOTTOM: SqlType = { kinds: 0, nullable: false };
const ARITHMETIC = new Set(["Add", "Subtract", "Multiply", "Divide", "Modulus", "BitwiseAnd", "BitwiseOr", "LeftShift", "RightShift"]);
const COMPARISON = new Set(["Equals", "NotEquals", "Less", "LessEquals", "Greater", "GreaterEquals"]);
const ROWID = new Set(["rowid", "_rowid_", "oid"]);
const JSON_EACH: [string, SqlType, boolean][] = [
  ["key", { kinds: NUM | TEXT, nullable: true }, true],
  ["value", { kinds: NUM | TEXT, nullable: true }, true],
  ["type", { kinds: TEXT, nullable: false }, true],
  ["atom", { kinds: NUM | TEXT, nullable: true }, true],
  ["id", NUMBER, true],
  ["parent", { kinds: NUM, nullable: true }, true],
  ["fullkey", { kinds: TEXT, nullable: false }, true],
  ["path", { kinds: TEXT, nullable: false }, true],
  ["json", UNKNOWN, false],
  ["root", UNKNOWN, false],
];

const spanOf = (node: { span: { offset: number; length: number } }): Span => ({ start: node.span.offset, length: node.span.length });
const newScope = (parent: Scope | undefined, tables: Tables): Scope => ({
  parent, tables, sources: [], aliases: new Map(), merged: new Set(), rightJoined: false, grouped: false, aggregated: false, mayBeEmpty: false, inAggregate: false,
});

/** Removes the wrappers that pass a value through unchanged. */
function bare(expr: Expr): Expr {
  if (expr.type === "ParenthesizedExpr" && expr.exprs.length === 1) return bare(expr.exprs[0]!);
  if (expr.type === "CollateExpr" || (expr.type === "UnaryExpr" && expr.op === "Positive")) return bare(expr.expr);
  return expr;
}

const isParam = (expr: Expr) => bare(expr).type === "VariableExpr";

/**
 * Infers what a statement takes and returns. SQLite has already accepted the statement, so this only has to
 * understand it: anything it does not recognise is typed as unknown, never guessed.
 */
export class Inference {
  readonly #schema: Schema;
  readonly #text: string;
  readonly #uses = new Map<number, Expected>();
  /** Scopes that column references have resolved to, to find the query an aggregate belongs to. */
  #resolved = new Set<Scope>();

  constructor(schema: Schema, text: string) {
    this.#schema = schema;
    this.#text = text;
  }

  /** The columns a statement returns, or undefined when its result is not described by its syntax. */
  statement(stmt: Stmt): Column[] | undefined {
    switch (stmt.type) {
      case "SelectStmt":
        return this.#select(stmt.body, undefined, NONE).columns;
      case "InsertStmt":
        return this.#insert(stmt);
      case "UpdateStmt":
        return this.#update(stmt);
      case "DeleteStmt": {
        const scope = newScope(undefined, this.#with(stmt.with, NONE));
        scope.sources = [this.#target(stmt.tblName)];
        this.#where(stmt.whereClause, scope);
        return this.#returning(stmt.returning, scope);
      }
      default:
        return undefined;
    }
  }

  /** Parameters in binding order. `tokens` are the statement's parameter tokens in source order. */
  params(tokens: readonly { text: string; span: { offset: number; length: number } }[]): Param[] {
    const slots: { name?: string; span: Span; uses: Expected[] }[] = [];
    for (const token of tokens) {
      const sigil = token.text[0]!;
      const named = sigil !== "?";
      const known = named ? slots.findIndex((s) => s?.name === token.text) : -1;
      const index = known >= 0 ? known : /^\?\d/.test(token.text) ? Number(token.text.slice(1)) - 1 : slots.length;
      const slot = (slots[index] ??= { ...(named ? { name: token.text } : {}), span: spanOf(token), uses: [] });
      slot.uses.push(this.#uses.get(token.span.offset) ?? { kinds: ANY, null: "yes" });
    }
    const labels = new Set<string>();
    return Array.from(slots, (slot, i) => {
      if (!slot) return { label: `p${i + 1}`, type: UNKNOWN, span: { start: 0, length: 0 } }; // A gap such as ?2 without ?1.
      const { uses } = slot;
      const wanted = [slot.name?.slice(1), ...uses.map((u) => u.label)].find((l) => l && /^[A-Za-z_]\w*$/.test(l)) ?? `p${i + 1}`;
      const label = labels.has(wanted) ? `${wanted}_${i + 1}` : wanted;
      labels.add(label);
      // SQLite converts a bound value to suit each column, so `id = ?1 OR slug = ?1` takes either kind.
      const kinds = uses.reduce((all, u) => all & u.kinds, ANY) || uses.reduce((all, u) => all | u.kinds, 0);
      const nullable = !uses.some((u) => u.null === "no") && uses.some((u) => u.null === "yes");
      return { label, type: { kinds, nullable }, span: slot.span };
    });
  }

  // Statements

  #target(name: NodeOf<"QualifiedName">): Source {
    const table = this.#schema.table(name.objName.text);
    return this.#source(name.alias?.text ?? name.objName.text, table ? this.#tableColumns(name.objName.text, table) : [], table?.hasRowid);
  }

  #source(name: string, columns: readonly SourceColumn[], hasRowid = false): Source {
    return { name: fold(name), columns: columns.map((c) => ({ ...c })), hasRowid, optional: false };
  }

  #tableColumns(name: string, table: Table): SourceColumn[] {
    if (table.viewSql !== undefined) return this.#viewColumns(table);
    return table.columns.map((c) => ({ name: fold(c.name), type: c.type, visible: c.visible, origin: `${fold(name)}.${fold(c.name)}` }));
  }

  #viewColumns(table: Table): SourceColumn[] {
    const parsed = parse(table.viewSql!);
    const stmt = parsed.status === "ok" ? parsed.root.cmds[0] : undefined;
    const types = stmt?.type === "CreateViewStmt" ? new Inference(this.#schema, table.viewSql!).#select(stmt.select, undefined, NONE).columns : [];
    return table.columns.map((c, i) => ({ name: fold(c.name), type: types.length === table.columns.length ? types[i]!.type : UNKNOWN, visible: true }));
  }

  #expectColumn(table: Table | undefined, name: string, inserting: boolean): Expected {
    const column = table?.columns.find((c) => fold(c.name) === fold(name));
    if (!column) return { kinds: ROWID.has(fold(name)) ? NUM : ANY, null: "yes", label: name };
    return { kinds: column.type.kinds, null: column.type.nullable || (inserting && column.autoKey) ? "yes" : "no", label: column.name };
  }

  #insert(stmt: NodeOf<"InsertStmt">): Column[] {
    const tables = this.#with(stmt.with, NONE);
    const table = this.#schema.table(stmt.tblName.objName.text);
    const scope = newScope(undefined, tables);
    scope.sources = [this.#target(stmt.tblName)];
    if (stmt.body.type === "SelectInsertBody") {
      const names = stmt.columns?.map((c) => c.text) ?? table?.columns.filter((c) => c.insertable).map((c) => c.name) ?? [];
      this.#select(stmt.body.select, undefined, tables, names.map((name) => this.#expectColumn(table, name, true)));
      const excluded = this.#target(stmt.tblName);
      const conflict = newScope(undefined, tables);
      conflict.sources = [this.#target(stmt.tblName), { ...excluded, name: "excluded" }];
      for (let upsert = stmt.body.upsert; upsert; upsert = upsert.next) {
        for (const target of upsert.index?.targets ?? []) this.#infer(target.expr, conflict);
        if (upsert.index?.whereClause) this.#infer(upsert.index.whereClause, conflict);
        if (upsert.doClause.type !== "SetUpsertDo") continue;
        this.#assign(upsert.doClause.sets, table, conflict);
        this.#where(upsert.doClause.whereClause, conflict);
      }
    }
    return this.#returning(stmt.returning, scope);
  }

  #update(stmt: NodeOf<"UpdateStmt">): Column[] {
    const scope = newScope(undefined, this.#with(stmt.with, NONE));
    const target = this.#target(stmt.tblName);
    scope.sources = [target];
    if (stmt.from) this.#from(stmt.from, scope);
    this.#assign(stmt.sets, this.#schema.table(stmt.tblName.objName.text), scope);
    this.#where(stmt.whereClause, scope);
    // RETURNING sees the new row, so what WHERE proved about a column holds only if it was not assigned.
    const assigned = new Set(stmt.sets.flatMap((s) => s.colNames.map((c) => fold(c.text))));
    const declared = this.#target(stmt.tblName);
    target.columns.forEach((column, i) => {
      if (assigned.has(column.name)) column.type = declared.columns[i]!.type;
    });
    scope.sources = [target];
    return this.#returning(stmt.returning, scope);
  }

  #assign(sets: Sets, table: Table | undefined, scope: Scope): void {
    for (const { colNames, expr } of sets) {
      const expected = colNames.map((c) => this.#expectColumn(table, c.text, false));
      if (expected.length === 1) this.#infer(expr, scope, expected[0]);
      else if (expr.type === "SubqueryExpr") this.#select(expr.select, scope, scope.tables, expected);
      else if (expr.type === "ParenthesizedExpr") expr.exprs.forEach((e, i) => this.#infer(e, scope, expected[i]));
    }
  }

  #returning(returning: Returning, scope: Scope): Column[] {
    return returning ? this.#resultColumns(returning, scope) : [];
  }

  #where(where: Expr | undefined, scope: Scope): void {
    if (!where) return;
    this.#infer(where, scope);
    this.#narrow(this.#proven(where, "true", scope));
  }

  // Queries

  #with(clause: Select["with"], tables: Tables): Tables {
    if (!clause) return tables;
    const known = new Map(tables);
    for (const cte of clause.ctes) {
      const name = fold(cte.tblName.text);
      const given = cte.columns?.map((c) => fold(c.colName.text));
      const evaluate = (): SourceColumn[] =>
        this.#select(cte.select, undefined, known).columns.map((c, i) => ({ name: given?.[i] ?? fold(c.name), type: c.type, visible: true }));
      known.delete(name);
      if (cte.select.compounds && mentions(cte.select, name)) {
        // Start from "no rows" and widen until another round adds nothing. Types only grow, so this ends.
        let columns = this.#select({ ...cte.select, compounds: undefined }, undefined, known).columns.map((c, i): SourceColumn => ({ name: given?.[i] ?? fold(c.name), type: BOTTOM, visible: true }));
        for (let changed = true; changed; ) {
          known.set(name, columns);
          const next = evaluate().map((c, i) => ({ ...c, type: union([c.type, columns[i]?.type ?? BOTTOM]) }));
          changed = next.some((c, i) => c.type.kinds !== columns[i]?.type.kinds || c.type.nullable !== columns[i]?.type.nullable);
          columns = next;
        }
      }
      known.set(name, evaluate());
    }
    return known;
  }

  #select(select: Select, parent: Scope | undefined, outerTables: Tables, expected: readonly Expected[] = []): Result {
    const tables = this.#with(select.with, outerTables);
    const arms = [select.select, ...(select.compounds?.map((c) => c.select) ?? [])];
    const results = arms.map((arm) => {
      if (arm.type === "SelectFrom") return this.#selectFrom(arm, parent, tables, expected, arms.length === 1 ? select.orderBy : undefined);
      const rows = arm.values.map((row) => row.values.map((value, i) => this.#infer(value, newScope(parent, tables), expected[i])));
      const columns = rows[0]!.map((_, i): Column => ({ name: `column${i + 1}`, type: union(rows.map((r) => r[i]!)), span: spanOf(arm) }));
      return { columns, exactlyOneRow: true };
    });
    const [first] = results as [Result];
    if (select.limit) {
      const scope = newScope(parent, tables);
      this.#infer(select.limit.expr, scope, { kinds: NUM, null: "no", label: "limit" });
      if (select.limit.offset) this.#infer(select.limit.offset, scope, { kinds: NUM, null: "no", label: "offset" });
    }
    if (results.length === 1) return { columns: first.columns, exactlyOneRow: first.exactlyOneRow && !select.limit };
    const columns = first.columns.map(({ origin: _origin, ...c }, i) => ({ ...c, type: union(results.map((r) => r.columns[i]?.type ?? UNKNOWN)) }));
    return { columns, exactlyOneRow: false };
  }

  #selectFrom(select: SelectFrom, parent: Scope | undefined, tables: Tables, expected: readonly Expected[], orderBy: Select["orderBy"]): Result {
    const evaluate = (mayBeEmpty: boolean) => {
      const scope = newScope(parent, tables);
      scope.grouped = select.groupBy !== undefined;
      if (select.from) this.#from(select.from, scope);
      this.#where(select.whereClause, scope);
      scope.mayBeEmpty = mayBeEmpty;
      const columns = this.#resultColumns(select.columns, scope, expected);
      for (const column of columns) scope.aliases.set(fold(column.name), column.type);
      for (const expr of select.groupBy ?? []) this.#infer(expr, scope);
      if (select.having) this.#infer(select.having, scope);
      for (const { window } of select.windowClause ?? []) this.#window(window, scope);
      for (const { expr } of orderBy ?? []) this.#infer(expr, scope);
      return { scope, columns };
    };
    const first = evaluate(false);
    const collapses = first.scope.aggregated && !select.groupBy;
    // Only now is it known that plain columns are read from a group that may hold no row.
    const { columns } = collapses ? evaluate(true) : first;
    return { columns, exactlyOneRow: !select.having && (collapses || (!select.from && !select.whereClause && !select.groupBy)) };
  }

  #resultColumns(items: SelectFrom["columns"], scope: Scope, expected: readonly Expected[] = []): Column[] {
    const columns: Column[] = [];
    for (const item of items) {
      if (item.type === "ExprResultColumn") {
        const type = this.#infer(item.expr, scope, expected[columns.length]);
        const inner = bare(item.expr);
        const written = inner.type === "QualifiedExpr" ? inner.column : inner;
        const name = item.alias?.name.text ?? (inner.type === "QualifiedExpr" ? inner.column.text : inner.type === "Id" ? inner.name : this.#textOf(item.expr));
        const ref = inner === item.expr ? this.#refs(inner, scope)?.[0] : undefined;
        columns.push({ name, type, span: spanOf(item.alias?.name ?? written), ...(ref?.column.origin ? { origin: ref.column.origin } : {}) });
        continue;
      }
      const star: Span = { start: item.span.offset + item.span.length - 1, length: 1 };
      const only = item.type === "TableStarResultColumn" ? fold(item.table.text) : undefined;
      const seen = new Set<string>();
      for (const source of scope.sources) {
        if (only !== undefined && source.name !== only) continue;
        for (const column of source.columns) {
          if (!column.visible) continue;
          const isMerged = only === undefined && scope.merged.has(column.name);
          if (isMerged && seen.has(column.name)) continue;
          seen.add(column.name);
          const refs = isMerged ? this.#lookup(scope, undefined, column.name)!.refs : [{ source, column }];
          const origin = refs.length === 1 && column.origin ? { origin: column.origin } : {};
          columns.push({ name: column.name, type: this.#read(refs, scope), span: star, ...origin });
        }
      }
    }
    return columns;
  }

  #textOf(node: { span: { offset: number; length: number } }): string {
    return this.#text.slice(node.span.offset, node.span.offset + node.span.length);
  }

  #from(from: From, scope: Scope): void {
    const joins = from.joins ?? [];
    scope.rightJoined ||= joins.some((j) => (joinType(j) & RIGHT) !== 0);
    if (from.select) scope.sources.push(...this.#fromItem(from.select, scope));
    for (const join of joins) {
      const type = joinType(join);
      const left = [...scope.sources];
      const right = this.#fromItem(join.table, scope);
      const shared = join.constraint?.type === "UsingJoinConstraint"
        ? join.constraint.columns.map((c) => fold(c.text))
        : type & NATURAL
          ? right.flatMap((s) => s.columns).map((c) => c.name).filter((name) => left.some((s) => s.columns.some((c) => c.name === name)))
          : [];
      if (type & LEFT) for (const source of right) source.optional = true;
      if (type & RIGHT) for (const source of left) source.optional = true;
      scope.sources.push(...right);
      for (const name of shared) scope.merged.add(name);
      if (join.constraint?.type === "OnJoinConstraint") {
        this.#infer(join.constraint.expr, scope);
        // An inner join keeps only rows its condition holds for. A later RIGHT join could still blank them.
        if (!(type & (LEFT | RIGHT)) && !scope.rightJoined) this.#narrow(this.#proven(join.constraint.expr, "true", scope));
      }
    }
  }

  #fromItem(item: FromItem, scope: Scope): Source[] {
    switch (item.type) {
      case "SubSelectTable": {
        const inner = newScope(scope.parent, scope.tables);
        this.#from(item.from, inner);
        for (const name of inner.merged) scope.merged.add(name);
        scope.rightJoined ||= inner.rightJoined;
        return inner.sources;
      }
      case "SelectSelectTable": {
        const { columns } = this.#select(item.select, scope.parent, scope.tables);
        return [this.#source(item.alias?.name.text ?? "", columns.map((c) => ({ name: fold(c.name), type: c.type, visible: true })))];
      }
      case "TableCallSelectTable": {
        const name = fold(item.tblName.objName.text);
        for (const arg of item.args ?? []) this.#infer(arg, scope, { kinds: TEXT, null: "yes" });
        const call = `${name}(${(item.args ?? []).map(() => "NULL").join()})`;
        const columns = name === "json_each" || name === "json_tree"
          ? JSON_EACH.map(([column, type, visible]) => ({ name: column, type, visible }))
          : this.#schema.functionColumns(call).map((c) => ({ name: fold(c.name), type: c.type, visible: c.visible }));
        return [this.#source(item.alias?.name.text ?? name, columns)];
      }
      case "TableSelectTable": {
        const name = item.tblName.objName.text;
        const alias = item.alias?.name.text ?? name;
        const cte = item.tblName.dbName ? undefined : scope.tables.get(fold(name));
        if (cte) return [this.#source(alias, cte)];
        const table = this.#schema.table(name);
        return [this.#source(alias, table ? this.#tableColumns(name, table) : [], table?.hasRowid)];
      }
    }
  }

  // Columns

  #lookup(scope: Scope, table: string | undefined, name: string): { scope: Scope; refs: Ref[]; alias?: SqlType } | undefined {
    for (let at: Scope | undefined = scope; at; at = at.parent) {
      const sources = table === undefined ? at.sources : at.sources.filter((s) => s.name === table);
      const refs = sources.flatMap((source) => source.columns.filter((c) => c.name === name).map((column) => ({ source, column })));
      // Without a RIGHT join, a merged column is the leftmost one.
      if (refs.length) return { scope: at, refs: at.rightJoined ? refs : refs.slice(0, 1) };
      const rowid = ROWID.has(name) ? sources.find((s) => s.hasRowid) : undefined;
      if (rowid) return { scope: at, refs: [{ source: rowid, column: { name, type: NUMBER, visible: false } }] };
      const alias = table === undefined ? at.aliases.get(name) : undefined;
      if (alias) return { scope: at, refs: [], alias };
    }
    return undefined;
  }

  #refs(expr: Expr, scope: Scope): Ref[] | undefined {
    if (expr.type === "Id") return this.#lookup(scope, undefined, fold(expr.name))?.refs;
    if (expr.type === "QualifiedExpr") return this.#lookup(scope, fold(expr.table.text), fold(expr.column.text))?.refs;
    return undefined;
  }

  #read(refs: readonly Ref[], scope: Scope): SqlType {
    const type = union(refs.map(({ source, column }) => ({ kinds: column.type.kinds, nullable: column.type.nullable || source.optional })));
    return { kinds: type.kinds, nullable: type.nullable || (scope.mayBeEmpty && !scope.inAggregate) };
  }

  #column(table: string | undefined, name: string, scope: Scope, isKeyword: boolean): SqlType {
    const found = this.#lookup(scope, table, name);
    if (!found) return isKeyword && (name === "true" || name === "false") ? NUMBER : UNKNOWN;
    this.#resolved.add(found.scope);
    return found.alias ?? this.#read(found.refs, found.scope);
  }

  // Expressions

  #infer(expr: Expr, scope: Scope, expected?: Expected): SqlType {
    switch (expr.type) {
      case "VariableExpr":
        this.#uses.set(expr.span.offset, expected ?? { kinds: ANY, null: "yes" });
        return UNKNOWN;
      case "ParenthesizedExpr":
        if (expr.exprs.length === 1) return this.#infer(expr.exprs[0]!, scope, expected);
        for (const e of expr.exprs) this.#infer(e, scope);
        return UNKNOWN;
      case "CollateExpr":
        return this.#infer(expr.expr, scope, expected);
      case "NumericLiteral":
        return { kinds: NUM, nullable: Number(expr.value) === Infinity }; // JSON has no infinity, so D1 returns null.
      case "StringLiteral":
      case "CurrentDateLiteral":
      case "CurrentTimeLiteral":
      case "CurrentTimestampLiteral":
        return { kinds: TEXT, nullable: false };
      case "BlobLiteral":
        return { kinds: ANY & ~(NUM | TEXT), nullable: false };
      case "NullLiteral":
        return { kinds: 0, nullable: true };
      case "Id":
        return this.#column(undefined, fold(expr.name), scope, /^[a-z]/i.test(this.#textOf(expr)));
      case "QualifiedExpr":
        return this.#column(fold(expr.table.text), fold(expr.column.text), scope, false);
      case "UnaryExpr": {
        if (expr.op === "Positive") return this.#infer(expr.expr, scope, expected);
        const { nullable } = this.#infer(expr.expr, scope, expr.op === "Not" ? undefined : { kinds: NUM, null: "soft" });
        return { kinds: NUM, nullable };
      }
      case "BinaryExpr":
        return this.#binary(expr, scope);
      case "BetweenExpr":
        return { kinds: NUM, nullable: this.#compare([expr.lhs, expr.start, expr.end], scope, "soft").nullable };
      case "InListExpr": {
        const { nullable } = this.#compare([expr.lhs, ...(expr.rhs ?? [])], scope, "soft");
        return { kinds: NUM, nullable: nullable && expr.rhs !== undefined };
      }
      case "InSelectExpr":
        return this.#inSelect(expr, scope);
      case "InTableExpr":
        this.#infer(expr.lhs, scope);
        for (const arg of expr.args ?? []) this.#infer(arg, scope, { kinds: TEXT, null: "yes" });
        return { kinds: NUM, nullable: true };
      case "LikeExpr": {
        const label = labelOf(expr.lhs);
        const text: Expected = { kinds: TEXT, null: "soft", ...(label ? { label } : {}) };
        const types = [expr.lhs, expr.rhs, ...(expr.escape ? [expr.escape] : [])].map((e) => this.#infer(e, scope, text));
        return { kinds: NUM, nullable: union(types).nullable };
      }
      case "IsNullExpr":
      case "NotNullExpr":
        this.#infer(expr.expr, scope);
        return NUMBER;
      case "ExistsExpr":
        this.#select(expr.select, scope, scope.tables);
        return NUMBER;
      case "SubqueryExpr": {
        const { columns, exactlyOneRow } = this.#select(expr.select, scope, scope.tables, expected ? [expected] : []);
        const type = columns[0]?.type ?? UNKNOWN;
        return { kinds: type.kinds, nullable: type.nullable || !exactlyOneRow };
      }
      case "CastExpr": {
        const { nullable } = this.#infer(expr.expr, scope);
        const kinds = kindsOfDeclaredType(expr.typeName?.name ?? "");
        // Unlike a NUMERIC column, a cast to NUMERIC always yields a number. A cast to no type yields a blob.
        return { kinds: kinds === (NUM | TEXT) ? NUM : kinds, nullable };
      }
      case "CaseExpr":
        return this.#case(expr.base, expr.whenThenPairs, expr.elseExpr, scope, expected);
      case "FunctionCallExpr":
      case "FunctionCallStarExpr":
        return this.#call(expr, scope, expected);
      default:
        return UNKNOWN;
    }
  }

  /** Types values that are compared with each other. A parameter among them takes the kind of the others. */
  #compare(exprs: readonly Expr[], scope: Scope, nulls: Expected["null"]): SqlType {
    const rows = exprs.map((e) => (e.type === "ParenthesizedExpr" && e.exprs.length > 1 ? e.exprs : undefined));
    if (rows[0] && rows.every((r) => r?.length === rows[0]!.length)) {
      return union(rows[0].map((_, i) => this.#compare(rows.map((r) => r![i]!), scope, nulls)));
    }
    const known = exprs.map((e) => (isParam(e) ? undefined : this.#infer(e, scope)));
    const kinds = known.reduce((all, t) => all | (t?.kinds ?? 0), 0) || ANY;
    const label = exprs.map(labelOf).find(Boolean);
    const expected: Expected = { kinds, null: nulls, ...(label ? { label } : {}) };
    return union(exprs.map((e, i) => known[i] ?? this.#infer(e, scope, expected)));
  }

  #inSelect(expr: NodeOf<"InSelectExpr">, scope: Scope): SqlType {
    const { columns } = this.#select(expr.rhs, scope, scope.tables);
    const values = expr.lhs.type === "ParenthesizedExpr" && expr.lhs.exprs.length > 1 ? expr.lhs.exprs : [expr.lhs];
    const types = values.map((v, i) => this.#infer(v, scope, { kinds: columns[i]?.type.kinds || ANY, null: "soft", label: columns[i]?.name ?? "" }));
    return { kinds: NUM, nullable: union([...types, ...columns.map((c) => c.type)]).nullable };
  }

  #binary(expr: NodeOf<"BinaryExpr">, scope: Scope): SqlType {
    const { left, op, right } = expr;
    if (COMPARISON.has(op)) return { kinds: NUM, nullable: this.#compare([left, right], scope, "soft").nullable };
    if (op === "Is" || op === "IsNot") {
      this.#compare([left, right], scope, "yes");
      return NUMBER;
    }
    const both = (kinds: number) => union([left, right].map((e) => this.#infer(e, scope, { kinds, null: "soft" }))).nullable;
    // D1 binds every number as REAL, so a number would join as "5.0".
    if (op === "Concat") return { kinds: TEXT, nullable: both(TEXT) };
    if (ARITHMETIC.has(op)) {
      const nullable = both(NUM);
      return { kinds: NUM, nullable: nullable || ((op === "Divide" || op === "Modulus") && !isSafeDivisor(right, op)) };
    }
    if (op === "And" || op === "Or") return { kinds: NUM, nullable: union([this.#infer(left, scope), this.#infer(right, scope)]).nullable };
    this.#infer(left, scope, { kinds: TEXT, null: "soft" });
    this.#infer(right, scope, { kinds: NUM | TEXT, null: "soft" });
    return { kinds: op === "ArrowRight" ? TEXT : NUM | TEXT, nullable: true };
  }

  #case(base: Expr | undefined, pairs: readonly { when: Expr; then: Expr }[], otherwise: Expr | undefined, scope: Scope, expected?: Expected): SqlType {
    if (base) this.#compare([base, ...pairs.map((p) => p.when)], scope, "soft");
    else for (const { when } of pairs) this.#infer(when, scope);
    const branches = [...pairs.map((p) => p.then), ...(otherwise ? [otherwise] : [])];
    const undo: (() => void)[] = [];
    const read = (branch: Expr, i: number, want?: Expected): SqlType => {
      const when = base ? undefined : pairs[i]?.when;
      const back = when ? this.#narrow(this.#proven(when, "true", scope)) : undefined;
      const type = this.#infer(branch, scope, want);
      back?.();
      if (when) undo.push(this.#narrow(this.#proven(when, "untrue", scope)));
      return type;
    };
    const types = branches.map((branch, i) => read(branch, i, expected));
    for (const back of undo.toReversed()) back();
    if (!expected && branches.some(isParam)) {
      const kinds = types.reduce((all, t, i) => all | (isParam(branches[i]!) ? 0 : t.kinds), 0) || ANY;
      for (const branch of branches) if (isParam(branch)) this.#infer(branch, scope, { kinds, null: "yes" });
    }
    return union(otherwise ? types : [...types, { kinds: 0, nullable: true }]);
  }

  #coalesce(args: readonly Expr[], scope: Scope, expected?: Expected): SqlType {
    const own = args.map((a) => (isParam(a) ? undefined : this.#infer(a, scope, expected && { ...expected, null: "yes" })));
    const kinds = expected?.kinds ?? (own.reduce((all, t) => all | (t?.kinds ?? 0), 0) || ANY);
    const label = expected?.label ?? args.map(labelOf).find(Boolean);
    const types = args.map((arg, i) => {
      const last = i === args.length - 1;
      return own[i] ?? this.#infer(arg, scope, { kinds, null: last ? (expected?.null ?? "yes") : "yes", ...(label ? { label } : {}) });
    });
    const settled = types.findIndex((t) => !t.nullable);
    const reachable = settled < 0 ? types : types.slice(0, settled + 1);
    return { kinds: union(reachable).kinds, nullable: settled < 0 };
  }

  #call(expr: NodeOf<"FunctionCallExpr" | "FunctionCallStarExpr">, scope: Scope, expected?: Expected): SqlType {
    const name = fold(expr.name.name);
    const args = expr.type === "FunctionCallExpr" ? (expr.args ?? []) : [];
    if (name === "coalesce" || name === "ifnull") return this.#coalesce(args, scope, expected);
    if (name === "nullif") {
      const kinds = args.map((a) => (isParam(a) ? undefined : this.#infer(a, scope))).find((t) => t)?.kinds ?? ANY;
      this.#compare(args, scope, "yes");
      return { kinds: args[0] && !isParam(args[0]) ? kinds : ANY, nullable: true };
    }
    if (name === "iif") {
      const pairs = Array.from({ length: Math.floor(args.length / 2) }, (_, i) => ({ when: args[2 * i]!, then: args[2 * i + 1]! }));
      return this.#case(undefined, pairs, args.length % 2 ? args.at(-1) : undefined, scope, expected);
    }

    const fn = FUNCTIONS.get(name);
    const over = expr.filterOver?.overClause;
    const filter = expr.filterOver?.filterClause;
    const aggregates = isAggregate(name, args.length);
    const outer = { resolved: this.#resolved, inAggregate: scope.inAggregate };
    this.#resolved = new Set();
    scope.inAggregate ||= aggregates && !over;
    const types = args.map((arg, i) => {
      const kinds = fn?.accepts[Math.min(i, fn.accepts.length - 1)] ?? ANY;
      return this.#infer(arg, scope, { kinds, null: kinds === ANY ? "yes" : "soft" });
    });
    if (aggregates && !over) this.#aggregateOwner(scope).aggregated = true;
    this.#resolved = outer.resolved.union(this.#resolved);
    if (filter) this.#infer(filter, scope);
    if (expr.type === "FunctionCallExpr" && expr.orderBy) {
      const sorted = expr.orderBy.type === "SortListFunctionCallOrder" ? expr.orderBy.columns.map((c) => c.expr) : [expr.orderBy.expr];
      for (const e of sorted) this.#infer(e, scope);
    }
    scope.inAggregate = outer.inAggregate;
    if (over?.type === "WindowOver") this.#window(over.window, scope);

    if (DATE_FUNCTIONS.has(name) && args.every((a) => a.type === "StringLiteral" || a.type === "NumericLiteral")) {
      return { kinds: fn!.result([], false).kinds, nullable: this.#schema.isNull(this.#textOf(expr)) };
    }
    // A window's default frame always holds the current row, and a group always holds a row.
    const nonEmpty = !filter && (over ? over.type === "WindowOver" && !over.window.frameClause && !over.window.base : scope.grouped);
    return fn?.result(types, nonEmpty) ?? UNKNOWN;
  }

  /** An aggregate over columns of an enclosing query alone belongs to that query. */
  #aggregateOwner(scope: Scope): Scope {
    if (!this.#resolved.size) return scope;
    for (let at: Scope | undefined = scope; at; at = at.parent) if (this.#resolved.has(at)) return at;
    return scope;
  }

  #window(window: NodeOf<"Window">, scope: Scope): void {
    for (const e of window.partitionBy ?? []) this.#infer(e, scope);
    for (const { expr } of window.orderBy ?? []) this.#infer(expr, scope);
    for (const bound of [window.frameClause?.start, window.frameClause?.end]) {
      if (bound && "expr" in bound) this.#infer(bound.expr, scope, { kinds: NUM, null: "no" });
    }
  }

  // Nullability

  /** Marks columns as not NULL, which also proves their table has a row. Returns a function that undoes it. */
  #narrow(refs: readonly Ref[]): () => void {
    const before = refs.map(({ source, column }) => ({ source, column, type: column.type, optional: source.optional }));
    for (const { source, column } of refs) {
      column.type = { ...column.type, nullable: false };
      source.optional = false;
    }
    return () => {
      for (const { source, column, type, optional } of before.toReversed()) {
        column.type = type;
        source.optional = optional;
      }
    };
  }

  /** Columns that cannot be NULL when `expr` is true, is false, or is anything but true ("untrue"). */
  #proven(expr: Expr, when: "true" | "false" | "untrue", scope: Scope): Ref[] {
    const e = bare(expr);
    const known = when !== "untrue";
    const strict = (...exprs: Expr[]) => exprs.flatMap((x) => this.#strict(x, scope));
    switch (e.type) {
      case "BinaryExpr": {
        const isNull = e.right.type === "NullLiteral" ? e.left : e.left.type === "NullLiteral" ? e.right : undefined;
        if (e.op === "Is" && isNull) return when === "true" ? [] : strict(isNull);
        if (e.op === "IsNot" && isNull) return when === "true" ? strict(isNull) : [];
        if (e.op === (when === "true" ? "And" : "Or")) return [...this.#proven(e.left, when, scope), ...this.#proven(e.right, when, scope)];
        if (e.op === "And" || e.op === "Or") {
          const right = new Set(this.#proven(e.right, when, scope).map((r) => r.column));
          return this.#proven(e.left, when, scope).filter((r) => right.has(r.column));
        }
        return known && e.op !== "Is" && e.op !== "IsNot" ? strict(e.left, e.right) : [];
      }
      case "UnaryExpr":
        if (e.op === "Not") return known ? this.#proven(e.expr, when === "true" ? "false" : "true", scope) : [];
        return known ? strict(e) : [];
      case "IsNullExpr":
        return when === "true" ? [] : strict(e.expr);
      case "NotNullExpr":
        return when === "true" ? strict(e.expr) : [];
      case "LikeExpr":
        return known ? strict(e.lhs, e.rhs) : [];
      case "BetweenExpr":
        return (when === "true") !== e.not && known ? strict(e.lhs, e.start, e.end) : known ? strict(e.lhs) : [];
      case "InListExpr":
        return known && e.rhs ? strict(e.lhs) : [];
      case "InSelectExpr":
        return known && (when === "true") !== e.not ? strict(e.lhs) : []; // NULL NOT IN (no rows) is true.
      default:
        return known ? strict(e) : [];
    }
  }

  /** Columns that make `expr` NULL whenever they are NULL. */
  #strict(expr: Expr, scope: Scope): Ref[] {
    const e = bare(expr);
    if (e.type === "Id" || e.type === "QualifiedExpr") {
      const refs = this.#refs(e, scope) ?? [];
      return refs.length === 1 ? refs : [];
    }
    if (e.type === "UnaryExpr" || e.type === "CastExpr") return this.#strict(e.expr, scope);
    if (e.type === "BinaryExpr" && (ARITHMETIC.has(e.op) || COMPARISON.has(e.op) || e.op === "Concat")) return [...this.#strict(e.left, scope), ...this.#strict(e.right, scope)];
    if (e.type === "FunctionCallExpr" && FUNCTIONS.get(fold(e.name.name))?.strict) return (e.args ?? []).flatMap((a) => this.#strict(a, scope));
    return [];
  }
}

const joinType = (join: NodeOf<"JoinedSelectTable">): number => (join.operator.type === "TypedJoinJoinOperator" ? (join.operator.joinType ?? 0) : 0);

function labelOf(expr: Expr): string | undefined {
  const e = bare(expr);
  return e.type === "Id" ? e.name : e.type === "QualifiedExpr" ? e.column.text : undefined;
}

/** Dividing by zero gives NULL, and `%` first drops the fraction of its operands. */
function isSafeDivisor(expr: Expr, op: string): boolean {
  const e = bare(expr);
  return e.type === "NumericLiteral" && Math.abs(Number(e.value)) >= (op === "Modulus" ? 1 : Number.MIN_VALUE);
}

function mentions(select: Select, table: string): boolean {
  let found = false;
  traverse(select, { nodes: { QualifiedName: (n) => void (found ||= fold(n.objName.text) === table) } });
  return found;
}
