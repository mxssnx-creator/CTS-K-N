/**
 * Closed counts of Last-N lanes, asked per PARENT instead of per lane key.
 *
 * A lane key is `${parent}${suffix}`: the parent Set key (about 300 characters once a configuration is encoded) plus a
 * short, policy-only suffix (`#lastn-main:l20:s8p:m2n:a4`). A Base pass looks at tens of thousands of lanes and almost
 * none of them has a single close. Sending every `${parent}${suffix}` to Redis made the key payload (encoding, socket
 * writes, reply parsing) the largest cost of a strategy pass; the server can build the same fields itself.
 *
 * `scriptedLaneClosedCounts` sends each parent once with the suffix list and gets back only the lanes that hold closes.
 * It answers null whenever it cannot answer exactly (no scripting, an error, an unreadable count), and the caller then
 * reads the built keys the ordinary way. It never throws and never guesses.
 */

export interface LaneCloseHit {
  /** Index into the suffix list. */
  lane: number
  closes: number
}

/** parent index -> lanes with at least one close. Parents without any close are absent. */
export type LaneCloseHits = Map<number, LaneCloseHit[]>

// ARGV[1] = suffix count, ARGV[2 .. 1 + n] = suffixes, ARGV[2 + n ..] = parents.
// Returns flat triples: parent index, suffix index (both 1-based), closes. A field that is present but is not a
// non-negative integer is returned as -1 so the caller can refuse the whole answer.
const LANE_CLOSED_COUNTS_LUA = `
  local suffixCount = tonumber(ARGV[1])
  local out = {}
  for parentArg = 2 + suffixCount, #ARGV do
    local parent = ARGV[parentArg]
    local parentIndex = parentArg - 1 - suffixCount
    local first = 1
    while first <= suffixCount do
      local last = math.min(first + 499, suffixCount)
      local fields = {}
      for suffixIndex = first, last do fields[#fields + 1] = parent .. ARGV[1 + suffixIndex] end
      local values = redis.call('HMGET', KEYS[1], unpack(fields))
      for offset = 1, #values do
        local value = values[offset]
        if value then
          local count = tonumber(value)
          if count == nil or count < 0 or count ~= math.floor(count) then count = -1 end
          if count ~= 0 then
            out[#out + 1] = parentIndex
            out[#out + 1] = first + offset - 1
            out[#out + 1] = count
          end
        end
      end
      first = last + 1
    end
  end
  return out
`

export async function scriptedLaneClosedCounts(
  client: any,
  hashKey: string,
  parents: readonly string[],
  suffixes: readonly string[],
): Promise<LaneCloseHits | null> {
  if (parents.length === 0 || suffixes.length === 0) return new Map()
  if (typeof client?.eval !== "function") return null
  try {
    const reply = await client.eval(LANE_CLOSED_COUNTS_LUA, {
      keys: [hashKey],
      arguments: [String(suffixes.length), ...suffixes, ...parents],
    })
    if (!Array.isArray(reply) || reply.length % 3 !== 0) return null
    const hits: LaneCloseHits = new Map()
    for (let index = 0; index < reply.length; index += 3) {
      const parent = Number(reply[index]) - 1
      const lane = Number(reply[index + 1]) - 1
      const closes = Number(reply[index + 2])
      if (!Number.isInteger(parent) || parent < 0 || parent >= parents.length) return null
      if (!Number.isInteger(lane) || lane < 0 || lane >= suffixes.length) return null
      if (!Number.isSafeInteger(closes) || closes <= 0) return null
      const list = hits.get(parent)
      if (list) list.push({ lane, closes })
      else hits.set(parent, [{ lane, closes }])
    }
    return hits
  } catch {
    return null
  }
}
