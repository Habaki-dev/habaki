/** Deeper values are reported whole, so their keys never reach a path. */
export const MAX_PATH_DEPTH = 12;
/** Array items read per value, the same limit used when paths are listed. */
export const MAX_ARRAY_ITEMS = 200;

interface Observed {
  /** Runs in which this value was an object. */
  runs: Set<string>;
  keys: Map<string, { runs: Set<string>; value: Observed }>;
  items?: Observed;
}

/** One place in the recorded values, after per-run keys have been folded together. */
interface Place {
  fields: Map<string, Place>;
  anyKey?: Place;
  items?: Place;
}

const emptyObserved = (): Observed => ({ runs: new Set(), keys: new Map() });

/**
 * Tells field names apart from data used as keys, such as `{ "jane_doe": ... }`.
 *
 * A key counts as a field name when every run that recorded the object also recorded the key, and
 * at least two runs did. One run proves nothing: every key it holds is in "every run".
 */
export class KeyShape {
  private readonly root = emptyObserved();
  private resolved?: Place;

  observe(run: string, value: unknown): void {
    this.resolved = undefined;
    record(this.root, run, value, 0);
  }

  /** For each path segment, whether the key is a field name. Array segments are always false. */
  classify(segments: string[]): boolean[] {
    let place: Place | undefined = this.resolved ??= resolve([this.root]);
    return segments.map(segment => {
      if (segment === "[*]" || /^\[\d+\]$/.test(segment)) {
        place = place?.items;
        return false;
      }
      const field: Place | undefined = place?.fields.get(segment);
      place = field ?? place?.anyKey;
      return field !== undefined;
    });
  }
}

function record(node: Observed, run: string, value: unknown, depth: number): void {
  if (!value || typeof value !== "object" || depth >= MAX_PATH_DEPTH) return;
  if (Array.isArray(value)) {
    const items = node.items ??= emptyObserved();
    for (const item of value.slice(0, MAX_ARRAY_ITEMS)) record(items, run, item, depth + 1);
    return;
  }
  node.runs.add(run);
  for (const [key, child] of Object.entries(value)) {
    let entry = node.keys.get(key);
    if (!entry) node.keys.set(key, entry = { runs: new Set(), value: emptyObserved() });
    entry.runs.add(run);
    record(entry.value, run, child, depth + 1);
  }
}

function resolve(nodes: Observed[]): Place {
  const runs = new Set(nodes.flatMap(node => [...node.runs]));
  const byKey = new Map<string, { runs: Set<string>; values: Observed[] }>();
  for (const node of nodes) {
    for (const [key, entry] of node.keys) {
      let merged = byKey.get(key);
      if (!merged) byKey.set(key, merged = { runs: new Set(), values: [] });
      for (const run of entry.runs) merged.runs.add(run);
      merged.values.push(entry.value);
    }
  }
  const place: Place = { fields: new Map() };
  const dataKeys: Observed[] = [];
  for (const [key, { runs: keyRuns, values }] of byKey) {
    if (runs.size >= 2 && keyRuns.size === runs.size) place.fields.set(key, resolve(values));
    else dataKeys.push(...values);
  }
  // The values under per-run keys usually share a shape: `{ jane: { id }, omar: { id } }`.
  if (dataKeys.length) place.anyKey = resolve(dataKeys);
  const items = nodes.flatMap(node => node.items ?? []);
  if (items.length) place.items = resolve(items);
  return place;
}

/**
 * Everyday API field words. An optional argument such as `limit` or `due_date` is missing from some
 * runs, and hiding it would make reports hard to read. A key is recognised only if every word in it
 * is listed. Leave out words that are also common names of people or companies (mark, will, bill,
 * grace, target, stripe).
 */
const FIELD_WORDS = new Set((
  "access account action active actor add address after agent all allow amount and answer api append archived args " +
  "arguments array assigned assignee attachment attachments attempt attempts attribute attributes author auto " +
  "balance base batch bcc before body bool branch bucket by bytes cache calendar call callback cancel case category " +
  "cc channel channels charge check checksum city client code column columns command comment comments commit config " +
  "confirm confirmed content context count country create created currency current cursor custom customer data " +
  "database date day days debug default delete deleted delivered depth desc description destination details diff " +
  "digest dir direction directory display document documents domain draft dry due duration edit email emails " +
  "enabled encoding end ended engine entity entries entry env environment error errors event events exact exclude " +
  "exists expand expected expires extra fail failed failure field fields file filename files filter filters first " +
  "flag flags folder force format found from full function group groups has hash head header headers height history " +
  "host hour hours html http id ids ignore image images in include index info inline input inputs instructions " +
  "interval invoice is issue issues item items job json key keys kind label labels lang language last latest left " +
  "length level limit line lines link links list local locale location log logs mode model modified " +
  "month more name names namespace new next no node not note notes number object of offset ok old on only open " +
  "operation option optional options or order orders order organization origin output outputs override overwrite " +
  "owner page pages params parameters parent password path paths payload payment per permissions phone " +
  "ping plan policy port position prefix preview previous priority private product products project prompt " +
  "properties public pull query quantity queue range rate raw read reason receipt record records recipient " +
  "recipients recursive ref reference refund region related remote remove reply repo repository request required " +
  "resource resources response result results retry retries return review reviewer reviewers right role root route " +
  "row rows rule run schema scope score search section select selector sender sent sequence server service session " +
  "severity sha show size skip snippet sort source sql stage start started state status step steps stop string " +
  "style subject success suffix summary table tag tags task team template tenant text thread ticket tickets time " +
  "timeout timestamp timezone title to token tokens tool top topic total trace transaction tree type types unique " +
  "unit update updated upload uri url urls use user users utc uuid valid validate value values verbose version view " +
  "visibility warnings webhook width with workspace write year zone"
).split(" "));

export function isGenericFieldName(key: string): boolean {
  // "Max" and "Min" are also first names, so they count only as a prefix: max_results.
  const words = key.replace(/^(?:max|min)(?=[_A-Z])/, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/_+/).filter(Boolean);
  return words.length > 0 && words.every(word => FIELD_WORDS.has(word));
}
