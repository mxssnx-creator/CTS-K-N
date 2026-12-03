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
  local parentCount = #ARGV - 1 - suffixCount
  local out = {}
  local total = redis.call('HLEN', KEYS[1])
  if total == 0 then return out end

  -- Sparse ledger: far fewer fields than lane probes (parents x suffixes). Walk the FIELDS once instead of probing every
  -- parent x suffix: a field is a lane of the request when it splits at a '#lastn-' marker into a requested parent and
  -- a requested suffix. Same answer as the probing loop below (a lane is answered when its exact field exists), with a
  -- cost that follows the number of lanes that hold closes, not the number of lanes asked about.
  if total * 4 < parentCount * suffixCount then
    local suffixIndex, parentIndex = {}, {}
    local usable = true
    for index = 1, suffixCount do
      local suffix = ARGV[1 + index]
      if string.sub(suffix, 1, 7) ~= '#lastn-' then usable = false break end
      local list = suffixIndex[suffix]
      if list then list[#list + 1] = index else suffixIndex[suffix] = { index } end
    end
    if usable then
      for index = 1, parentCount do
        local parent = ARGV[1 + suffixCount + index]
        local list = parentIndex[parent]
        if list then list[#list + 1] = index else parentIndex[parent] = { index } end
      end
      local flat = redis.call('HGETALL', KEYS[1])
      for position = 1, #flat, 2 do
        local field = flat[position]
        local marker = string.find(field, '#lastn-', 1, true)
        while marker do
          local parents = parentIndex[string.sub(field, 1, marker - 1)]
          if parents then
            local suffixes = suffixIndex[string.sub(field, marker)]
            if suffixes then
              local count = tonumber(flat[position + 1])
              if count == nil or count < 0 or count ~= math.floor(count) then count = -1 end
              if count ~= 0 then
                for _, parentNumber in ipairs(parents) do
                  for _, suffixNumber in ipairs(suffixes) do
                    out[#out + 1] = parentNumber
                    out[#out + 1] = suffixNumber
                    out[#out + 1] = count
                  end
                end
              end
            end
          end
          marker = string.find(field, '#lastn-', marker + 1, true)
        end
      end
      return out
    end
  end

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
    const rows: Array<[number, number, number]> = []
    for (let index = 0; index < reply.length; index += 3) {
      const parent = Number(reply[index]) - 1
      const lane = Number(reply[index + 1]) - 1
      const closes = Number(reply[index + 2])
      if (!Number.isInteger(parent) || parent < 0 || parent >= parents.length) return null
      if (!Number.isInteger(lane) || lane < 0 || lane >= suffixes.length) return null
      if (!Number.isSafeInteger(closes) || closes <= 0) return null
      rows.push([parent, lane, closes])
    }
    // The script may answer in hash order (sparse ledger) or probe order; callers always get (parent, lane) order.
    rows.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    const hits: LaneCloseHits = new Map()
    for (const [parent, lane, closes] of rows) {
      const list = hits.get(parent)
      if (list) list.push({ lane, closes })
      else hits.set(parent, [{ lane, closes }])
    }
    return hits
  } catch {
    return null
  }
}
