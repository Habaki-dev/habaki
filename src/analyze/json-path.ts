type PathSegment =
  | { kind: "prop"; name: string }
  | { kind: "index"; index: number }
  | { kind: "wildcard" };

export function parseSanitizedJsonPath(jsonPath: string): PathSegment[] {
  const segs: PathSegment[] = [];
  let s = jsonPath.trim();
  if (s.startsWith("$")) s = s.slice(1);
  let i = 0;
  while (i < s.length) {
    if (s[i] === ".") {
      i++;
      const start = i;
      while (i < s.length && s[i] !== "." && s[i] !== "[") i++;
      const name = s.slice(start, i);
      if (name) segs.push({ kind: "prop", name });
    } else if (s[i] === "[") {
      const close = s.indexOf("]", i);
      if (close === -1) break;
      const inner = s.slice(i + 1, close).trim();
      if (inner === "*" || inner.startsWith("${CONST_")) {
        segs.push({ kind: "wildcard" });
      } else if (/^\d+$/.test(inner)) {
        segs.push({ kind: "index", index: Number(inner) });
      } else {
        const unquoted = inner.replace(/^['"]|['"]$/g, "");
        if (unquoted) segs.push({ kind: "prop", name: unquoted });
      }
      i = close + 1;
    } else {
      const start = i;
      while (i < s.length && s[i] !== "." && s[i] !== "[") i++;
      const name = s.slice(start, i);
      if (name) segs.push({ kind: "prop", name });
    }
  }
  return segs;
}

/** How many lists two paths go through together: 1 for `$.orders[*].id` and `$.orders[*].lines[*].sku`. */
export function sharedLists(a: string, b: string): number {
  const [x, y] = [parseSanitizedJsonPath(a), parseSanitizedJsonPath(b)];
  let count = 0;
  for (let i = 0; i < Math.min(x.length, y.length) && JSON.stringify(x[i]) === JSON.stringify(y[i]); i++) if (x[i]!.kind === "wildcard") count++;
  return count;
}
