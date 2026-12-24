import { nanoid } from "nanoid"

import { execute, query } from "@/lib/db"
import { DEFAULT_TAKE_PROFIT_POSITION_COST_RATIO } from "@/lib/position-cost"
import { REALIZED_PROFIT_FACTOR_MIN_DEFAULT } from "@/lib/profit-factor-defaults"
import { isTruthyFlag } from "@/lib/boolean-utils"
import type { PresetConfigurationSet } from "@/lib/types-preset-coordination"

const TABLE = "preset_configuration_sets"

const TEXT_DEFAULTS = {
  name: "",
  description: "",
  symbol_mode: "main",
  exchange_order_by: "",
  indication_category: "",
  indication_type: "",
} as const

const NUMBER_DEFAULTS = {
  exchange_limit: 10,
  takeprofit_min: DEFAULT_TAKE_PROFIT_POSITION_COST_RATIO,
  takeprofit_max: 30,
  takeprofit_step: DEFAULT_TAKE_PROFIT_POSITION_COST_RATIO,
  stoploss_min: 0.3,
  stoploss_max: 3,
  stoploss_step: 0.3,
  range_days: 7,
  trades_per_48h_min: 5,
  profit_factor_min: REALIZED_PROFIT_FACTOR_MIN_DEFAULT,
  drawdown_time_max: 12,
  evaluation_positions_count1: 25,
  evaluation_positions_count2: 50,
  database_positions_per_set: 250,
  database_threshold_percent: 20,
} as const

const JSON_DEFAULTS = {
  symbols: [],
  indication_params: {},
  trail_starts: [0.5, 1, 1.5],
  trail_stops: [0.2, 0.4, 0.6],
} as const

const FLAG_DEFAULTS = { trailing_enabled: true, is_active: true } as const

export class PresetConfigurationSetInputError extends Error {}

function parseJson<T>(value: unknown, fallback: T): T {
  let parsed = value
  // Rows written before the store was typed can be encoded twice.
  for (let pass = 0; pass < 2 && typeof parsed === "string"; pass++) {
    try { parsed = JSON.parse(parsed) } catch { return fallback }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) !== Array.isArray(fallback)) return fallback
  return parsed as T
}

/** The stored string row with real numbers, flags, lists and parameters. */
export function parsePresetConfigurationSet(row: Record<string, any>): PresetConfigurationSet {
  const parsed: Record<string, any> = { ...row }
  for (const [field, fallback] of Object.entries(TEXT_DEFAULTS)) parsed[field] = String(row[field] ?? fallback)
  for (const [field, fallback] of Object.entries(NUMBER_DEFAULTS)) {
    const value = row[field] === undefined || row[field] === "" ? Number.NaN : Number(row[field])
    parsed[field] = Number.isFinite(value) ? value : fallback
  }
  for (const [field, fallback] of Object.entries(JSON_DEFAULTS)) parsed[field] = parseJson(row[field], fallback)
  for (const [field, fallback] of Object.entries(FLAG_DEFAULTS)) {
    parsed[field] = row[field] === undefined ? fallback : isTruthyFlag(row[field])
  }
  return parsed as PresetConfigurationSet
}

/** Validates the submitted fields and leaves out the ones that were not sent. */
function readInput(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new PresetConfigurationSetInputError("A configuration set object is required")
  }
  const input = body as Record<string, unknown>
  const values: Record<string, unknown> = {}
  for (const field of Object.keys(TEXT_DEFAULTS)) {
    if (input[field] !== undefined) values[field] = String(input[field] ?? "").trim()
  }
  for (const field of Object.keys(NUMBER_DEFAULTS)) {
    const value = input[field]
    if (value === undefined || value === null || value === "") continue
    const number = Number(value)
    if (!Number.isFinite(number) || number < 0) {
      throw new PresetConfigurationSetInputError(`${field} must be a number of zero or more`)
    }
    values[field] = number
  }
  for (const [field, fallback] of Object.entries(JSON_DEFAULTS)) {
    if (input[field] !== undefined && input[field] !== null) values[field] = JSON.stringify(parseJson(input[field], fallback))
  }
  for (const field of Object.keys(FLAG_DEFAULTS)) {
    if (input[field] !== undefined && input[field] !== null) values[field] = isTruthyFlag(input[field])
  }
  if (values.name === "") throw new PresetConfigurationSetInputError("Name is required")
  if (values.indication_type === "") throw new PresetConfigurationSetInputError("Indication type is required")
  return values
}

export async function listPresetConfigurationSets(): Promise<PresetConfigurationSet[]> {
  return (await query(`SELECT * FROM ${TABLE} ORDER BY created_at DESC`)).map(parsePresetConfigurationSet)
}

export async function getPresetConfigurationSet(id: string): Promise<PresetConfigurationSet | null> {
  const [row] = await query(`SELECT * FROM ${TABLE} WHERE id = ?`, [id])
  return row ? parsePresetConfigurationSet(row) : null
}

export async function createPresetConfigurationSet(body: unknown): Promise<PresetConfigurationSet> {
  const input = readInput(body)
  if (!input.name) throw new PresetConfigurationSetInputError("Name is required")
  if (!input.indication_type) throw new PresetConfigurationSetInputError("Indication type is required")
  const row: Record<string, unknown> = {
    ...TEXT_DEFAULTS,
    ...NUMBER_DEFAULTS,
    ...Object.fromEntries(Object.entries(JSON_DEFAULTS).map(([field, value]) => [field, JSON.stringify(value)])),
    ...FLAG_DEFAULTS,
    ...input,
    id: nanoid(),
  }
  const columns = Object.keys(row)
  const [created] = await query(
    `INSERT INTO ${TABLE} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    columns.map((column) => row[column]),
  )
  return parsePresetConfigurationSet(created)
}

async function writeFields(id: string, values: Record<string, unknown>): Promise<PresetConfigurationSet | null> {
  const row: Record<string, unknown> = { ...values, updated_at: new Date().toISOString() }
  const columns = Object.keys(row)
  const [updated] = await query(
    `UPDATE ${TABLE} SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE id = ? RETURNING *`,
    [...columns.map((column) => row[column]), id],
  )
  return updated ? parsePresetConfigurationSet(updated) : null
}

/** Fields the request leaves out keep their stored value; null when the set is unknown. */
export async function updatePresetConfigurationSet(id: string, body: unknown): Promise<PresetConfigurationSet | null> {
  return writeFields(id, readInput(body))
}

export async function deletePresetConfigurationSet(id: string): Promise<boolean> {
  return (await execute(`DELETE FROM ${TABLE} WHERE id = ?`, [id])).rowCount > 0
}

/** The hourly evaluator's stamp, and its switch-off when the set underperforms. */
export async function recordPresetConfigurationSetEvaluation(id: string, disabledReason?: string): Promise<void> {
  const now = new Date().toISOString()
  await writeFields(id, disabledReason
    ? { last_evaluation_at: now, is_active: false, auto_disabled_at: now, auto_disabled_reason: disabledReason }
    : { last_evaluation_at: now })
}
