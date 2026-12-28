/**
 * Decides whether a SQL text can only read. It is no SQL parser: it knows a short list of harmless forms, and answers
 * false for everything else. A function that isn't on the list may do anything, such as `pg_terminate_backend(1)`.
 */

/** A string, a quoted name or a comment. Doubled quotes stand for one quote. */
const QUOTED_OR_COMMENT_RE = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|--(?=\s|$)[^\n]*|\/\*(?![!+M])(?:(?!\/\*|\*\/)[\s\S])*\*\//g;
const STARTS_RE = /^(?:desc|describe|explain|select|show|with)\b/i;
/** Words that change data, settings or files, or that run something else. `SELECT ... INTO` makes a table, and `FOR UPDATE` locks rows. */
const CHANGES_RE = /\b(?:alter|analyze|attach|begin|call|commit|copy|create|declare|delete|detach|do|drop|dumpfile|exec|execute|export|for\s+(?:key\s+|no\s+key\s+)?(?:share|update)|grant|handler|import|insert|install|into|kill|load|lock|merge|next\s+value|nextval|outfile|perform|pragma|prepare|procedure|put|refresh|reindex|remove|rename|replace|reset|revoke|rollback|set|truncate|undrop|unload|update|upsert|use|vacuum|write)\b/i;
/** What may stand before a bracket: SQL's own words, and functions that only work something out. */
const BEFORE_BRACKET = new Set([
  "all", "and", "any", "as", "between", "by", "case", "distinct", "else", "except", "exists", "filter", "from", "group", "having", "in", "intersect",
  "join", "like", "not", "on", "or", "over", "select", "some", "then", "union", "using", "values", "when", "where", "within",
  "abs", "avg", "cast", "ceil", "ceiling", "char_length", "coalesce", "concat", "count", "date", "date_add", "date_diff", "date_format", "date_part", "date_sub",
  "date_trunc", "dateadd", "datediff", "day", "dense_rank", "extract", "first_value", "floor", "greatest", "hour", "ifnull", "iff", "isnull", "lag", "last_value",
  "lead", "least", "left", "length", "lower", "ltrim", "max", "median", "min", "minute", "month", "now", "ntile", "nullif", "numeric", "decimal", "nvl", "percent_rank", "quarter",
  "rank", "right", "round", "row_number", "rtrim", "sqrt", "stddev", "strftime", "string_agg", "substr", "substring", "sum", "to_char", "to_date", "to_timestamp",
  "trim", "upper", "varchar", "variance", "week", "year",
]);

export function onlyReadsBySql(sql: string): boolean {
  if (sql.length > 20_000) return false;
  // Databases read a backslash and `$$` in different ways, so what is inside a text could be a statement.
  if (/[\\\0]|\$\w*\$/.test(sql)) return false;
  // Quoted names stay visible, because `"my_function"(1)` is a call. A comment is a space.
  const bare = sql.replace(QUOTED_OR_COMMENT_RE, found => /^['"`]/.test(found) ? " ? " : " ");
  // Anything left over is a quote without its end, a comment that some databases run, or `#`, which only some know.
  if (/['"`#]|--|\/\*|\*\/|:=|\.{3}|…/.test(bare)) return false;
  const statements = bare.split(";").map(part => part.trim()).filter(Boolean);
  return statements.length > 0 && statements.every(statement => STARTS_RE.test(statement) && !CHANGES_RE.test(statement) &&
    [...statement.matchAll(/([^\s(])\s*\(/g)].every(({ 1: last, index }) => {
      if (/[\s,=<>+*/%|-]/.test(last!)) return true;
      const word = /(^|[^\w$.@])([a-z_]\w*)$/i.exec(statement.slice(0, index + 1))?.[2];
      return !!word && BEFORE_BRACKET.has(word.toLowerCase());
    }));
}
