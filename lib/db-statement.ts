/**
 * Single-table SQL subset behind the Redis compatibility shim (`lib/db.ts`).
 *
 * Supported, with `?` or `$n` parameters:
 *   SELECT ... FROM t [WHERE ...] [ORDER BY col [ASC|DESC], ...] [LIMIT n]
 *   UPDATE t SET col = value, ... [WHERE ...] [RETURNING *]
 *   DELETE FROM t [WHERE ...] [RETURNING *]
 *   WHERE: `col op value` (= != <> < <= > >=), `IS [NOT] NULL`, `IN (...)`,
 *   joined by AND / OR (AND binds tighter, no nested parentheses).
 *
 * Everything else (joins, aggregates, expressions) parses to `null`, so the
 * caller can say "unsupported" instead of pretending the statement ran.
 */
export type SqlValue = string | number | boolean | null | undefined | object
type Row = Record<string, any>

export interface SqlCondition {
  column: string
  op: "=" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "null" | "not_null" | "true"
  values: SqlValue[]
}

export interface SqlStatement {
  kind: "select" | "update" | "delete"
  table: string
  assignments: Array<{ column: string; value: SqlValue }>
  /** Disjunction of conjunctions; empty means every row. */
  where: SqlCondition[][]
  orderBy: Array<{ column: string; descending: boolean }>
  limit: number | null
}

const TOKEN = /\s*(?:('(?:[^']|'')*')|(\$\d+|\?)|(-?\d+(?:\.\d+)?)|([A-Za-z_][\w.]*)|(<=|>=|<>|!=|[=<>(),*;]))/y
const NOW = Symbol("now")

type Token = { type: "string" | "param" | "number" | "word" | "symbol"; text: string }

function tokenize(text: string): Token[] | null {
  const tokens: Token[] = []
  TOKEN.lastIndex = 0
  const source = text.trim()
  while (TOKEN.lastIndex < source.length) {
    const match = TOKEN.exec(source)
    if (!match) return null
    if (match[1] !== undefined) tokens.push({ type: "string", text: match[1].slice(1, -1).replace(/''/g, "'") })
    else if (match[2] !== undefined) tokens.push({ type: "param", text: match[2] })
    else if (match[3] !== undefined) tokens.push({ type: "number", text: match[3] })
    else if (match[4] !== undefined) tokens.push({ type: "word", text: match[4] })
    else if (match[5] !== ";") tokens.push({ type: "symbol", text: match[5] })
  }
  return tokens
}

class Unsupported extends Error {}

class Parser {
  private position = 0
  private nextPositional = 0

  constructor(private readonly tokens: Token[], private readonly params: SqlValue[]) {}

  get done(): boolean { return this.position >= this.tokens.length }

  get nextIsWord(): boolean { return this.tokens[this.position]?.type === "word" }

  isWord(...words: string[]): boolean {
    return words.every((word, offset) => {
      const token = this.tokens[this.position + offset]
      return token?.type === "word" && token.text.toUpperCase() === word
    })
  }

  takeWord(...words: string[]): boolean {
    if (!this.isWord(...words)) return false
    this.position += words.length
    return true
  }

  takeSymbol(symbol: string): boolean {
    const token = this.tokens[this.position]
    if (token?.type !== "symbol" || token.text !== symbol) return false
    this.position++
    return true
  }

  expect(ok: boolean): void { if (!ok) throw new Unsupported() }

  identifier(): string {
    const token = this.tokens[this.position++]
    if (token?.type !== "word" || token.text.includes(".")) throw new Unsupported()
    return token.text.toLowerCase()
  }

  operator(): string {
    const token = this.tokens[this.position++]
    if (token?.type !== "symbol") throw new Unsupported()
    return token.text
  }

  /** Skip a SELECT column list; only plain columns are supported. */
  columns(): void {
    if (this.takeSymbol("*")) return
    do { this.identifier() } while (this.takeSymbol(","))
  }

  value(): SqlValue | typeof NOW {
    const token = this.tokens[this.position++]
    if (!token) throw new Unsupported()
    if (token.type === "string") return token.text
    if (token.type === "number") return Number(token.text)
    if (token.type === "param") {
      const index = token.text === "?" ? this.nextPositional++ : Number(token.text.slice(1)) - 1
      if (index < 0 || index >= this.params.length) throw new Unsupported()
      return this.params[index]
    }
    const word = token.text.toUpperCase()
    if (token.type === "word") {
      if (word === "TRUE") return true
      if (word === "FALSE") return false
      if (word === "NULL") return null
      if (word === "CURRENT_TIMESTAMP") return NOW
      if (word === "NOW") {
        this.expect(this.takeSymbol("(") && this.takeSymbol(")"))
        return NOW
      }
      if (word === "DATETIME") {
        this.expect(this.takeSymbol("("))
        this.expect(this.value() === "now")
        this.expect(this.takeSymbol(")"))
        return NOW
      }
    }
    throw new Unsupported()
  }
}

function resolveNow(value: SqlValue | typeof NOW, nowIso: string): SqlValue {
  return value === NOW ? nowIso : value as SqlValue
}

function parseCondition(parser: Parser, nowIso: string): SqlCondition {
  // `1=1`, the usual anchor of an assembled filter.
  if (!parser.nextIsWord) {
    const left = parser.value()
    parser.expect(parser.operator() === "=" && parser.value() === left)
    return { column: "", op: "true", values: [] }
  }
  const column = parser.identifier()
  if (parser.takeWord("IS", "NOT", "NULL")) return { column, op: "not_null", values: [] }
  if (parser.takeWord("IS", "NULL")) return { column, op: "null", values: [] }
  if (parser.takeWord("IN")) {
    parser.expect(parser.takeSymbol("("))
    const values: SqlValue[] = []
    do { values.push(resolveNow(parser.value(), nowIso)) } while (parser.takeSymbol(","))
    parser.expect(parser.takeSymbol(")"))
    return { column, op: "in", values }
  }
  const raw = parser.operator()
  const op = raw === "<>" ? "!=" : raw
  parser.expect(["=", "!=", "<", "<=", ">", ">="].includes(op))
  return { column, op: op as SqlCondition["op"], values: [resolveNow(parser.value(), nowIso)] }
}

export function parseSqlStatement(
  text: string,
  params: SqlValue[] = [],
  nowIso = new Date().toISOString(),
): SqlStatement | null {
  const tokens = tokenize(text)
  if (!tokens) return null
  const parser = new Parser(tokens, params)
  try {
    const statement: SqlStatement = {
      kind: "select", table: "", assignments: [], where: [], orderBy: [], limit: null,
    }
    if (parser.takeWord("SELECT")) {
      parser.columns()
      parser.expect(parser.takeWord("FROM"))
      statement.table = parser.identifier()
    } else if (parser.takeWord("UPDATE")) {
      statement.kind = "update"
      statement.table = parser.identifier()
      parser.expect(parser.takeWord("SET"))
      do {
        const column = parser.identifier()
        parser.expect(parser.takeSymbol("="))
        statement.assignments.push({ column, value: resolveNow(parser.value(), nowIso) })
      } while (parser.takeSymbol(","))
    } else if (parser.takeWord("DELETE", "FROM")) {
      statement.kind = "delete"
      statement.table = parser.identifier()
    } else {
      return null
    }

    if (parser.takeWord("WHERE")) {
      do {
        const group: SqlCondition[] = []
        do { group.push(parseCondition(parser, nowIso)) } while (parser.takeWord("AND"))
        statement.where.push(group)
      } while (parser.takeWord("OR"))
    }
    if (statement.kind === "select") {
      if (parser.takeWord("ORDER", "BY")) {
        do {
          const column = parser.identifier()
          const descending = parser.takeWord("DESC")
          if (!descending) parser.takeWord("ASC")
          statement.orderBy.push({ column, descending })
        } while (parser.takeSymbol(","))
      }
      if (parser.takeWord("LIMIT")) {
        const limit = Number(parser.value())
        parser.expect(Number.isFinite(limit) && limit >= 0)
        statement.limit = Math.floor(limit)
      }
    } else if (parser.takeWord("RETURNING")) {
      parser.columns()
    }
    return parser.done ? statement : null
  } catch (error) {
    if (error instanceof Unsupported) return null
    throw error
  }
}

export interface SqlInsert {
  table: string
  columns: string[]
  values: SqlValue[]
  /** Columns of `ON CONFLICT (...)`; they identify the row when no id is given. */
  conflictColumns: string[]
  onExisting: "write" | "ignore"
}

/**
 * `INSERT [OR IGNORE|OR REPLACE] INTO t (cols) VALUES (...)` with an optional
 * `ON CONFLICT (cols) DO NOTHING | DO UPDATE ...`. A conflicting DO UPDATE row
 * takes every inserted column.
 */
export function parseSqlInsert(
  text: string,
  params: SqlValue[] = [],
  nowIso = new Date().toISOString(),
): SqlInsert | null {
  const tokens = tokenize(text)
  if (!tokens) return null
  const parser = new Parser(tokens, params)
  try {
    if (!parser.takeWord("INSERT")) return null
    const insert: SqlInsert = { table: "", columns: [], values: [], conflictColumns: [], onExisting: "write" }
    if (parser.takeWord("OR", "IGNORE")) insert.onExisting = "ignore"
    else parser.takeWord("OR", "REPLACE")
    parser.expect(parser.takeWord("INTO"))
    insert.table = parser.identifier()
    parser.expect(parser.takeSymbol("("))
    do { insert.columns.push(parser.identifier()) } while (parser.takeSymbol(","))
    parser.expect(parser.takeSymbol(")") && parser.takeWord("VALUES") && parser.takeSymbol("("))
    do { insert.values.push(resolveNow(parser.value(), nowIso)) } while (parser.takeSymbol(","))
    parser.expect(parser.takeSymbol(")") && insert.values.length === insert.columns.length)
    if (parser.takeWord("ON", "CONFLICT")) {
      parser.expect(parser.takeSymbol("("))
      do { insert.conflictColumns.push(parser.identifier()) } while (parser.takeSymbol(","))
      parser.expect(parser.takeSymbol(")") && parser.takeWord("DO"))
      if (parser.takeWord("NOTHING")) insert.onExisting = "ignore"
      else parser.expect(parser.takeWord("UPDATE"))
      return insert
    }
    if (parser.takeWord("RETURNING")) parser.columns()
    return parser.done ? insert : null
  } catch (error) {
    if (error instanceof Unsupported) return null
    throw error
  }
}

function isNullish(value: unknown): boolean {
  return value === null || value === undefined || value === ""
}

/** Hash fields are strings: compare booleans and numbers by meaning. */
function compare(stored: unknown, wanted: SqlValue): number {
  if (typeof wanted === "boolean" || wanted === "true" || wanted === "false") {
    const flag = (value: unknown) => value === true || value === 1 || value === "1" || value === "true" ? 1 : 0
    return flag(stored) - flag(wanted)
  }
  if (typeof wanted === "number" && (stored === "true" || stored === "false")) {
    return (stored === "true" ? 1 : 0) - wanted
  }
  const left = Number(stored)
  const right = Number(wanted)
  if (Number.isFinite(left) && Number.isFinite(right)) return left - right
  const a = String(stored)
  const b = String(wanted)
  return a < b ? -1 : a > b ? 1 : 0
}

function matchesCondition(row: Row, condition: SqlCondition): boolean {
  if (condition.op === "true") return true
  const stored = row[condition.column]
  if (condition.op === "null") return isNullish(stored)
  if (condition.op === "not_null") return !isNullish(stored)
  // SQL semantics: a comparison with NULL on either side is never true.
  if (isNullish(stored) || condition.values.every((value) => value === null || value === undefined)) return false
  if (condition.op === "in") return condition.values.some((value) => !isNullish(value) && compare(stored, value) === 0)
  const order = compare(stored, condition.values[0])
  switch (condition.op) {
    case "=": return order === 0
    case "!=": return order !== 0
    case "<": return order < 0
    case "<=": return order <= 0
    case ">": return order > 0
    default: return order >= 0
  }
}

export function rowMatches(row: Row, where: SqlCondition[][]): boolean {
  return where.length === 0 || where.some((group) => group.every((condition) => matchesCondition(row, condition)))
}

export function orderAndLimit(rows: Row[], statement: Pick<SqlStatement, "orderBy" | "limit">): Row[] {
  let result = rows
  if (statement.orderBy.length > 0) {
    result = [...rows].sort((a, b) => {
      for (const { column, descending } of statement.orderBy) {
        const left = a[column]
        const right = b[column]
        // Rows without the column go last in either direction.
        if (isNullish(left) || isNullish(right)) {
          if (isNullish(left) && isNullish(right)) continue
          return isNullish(left) ? 1 : -1
        }
        const order = compare(left, right)
        if (order !== 0) return descending ? -order : order
      }
      return 0
    })
  }
  return statement.limit === null ? result : result.slice(0, statement.limit)
}

/** The ids a WHERE clause pins down (`id = x`), or null when it needs a scan. */
export function idsFromWhere(where: SqlCondition[][]): string[] | null {
  if (where.length === 0) return null
  const ids = new Set<string>()
  for (const group of where) {
    const pinned = group.find((condition) => condition.column === "id" && (condition.op === "=" || condition.op === "in"))
    if (!pinned) return null
    for (const value of pinned.values) if (!isNullish(value)) ids.add(String(value))
  }
  return [...ids]
}

/** Redis hash encoding; `null` clears the field, `undefined` means "not given". */
export function encodeSqlValue(value: SqlValue): string {
  if ((value as unknown) instanceof Date) return (value as unknown as Date).toISOString()
  return typeof value === "object" ? JSON.stringify(value) : String(value)
}
