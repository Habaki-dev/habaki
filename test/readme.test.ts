import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// What the README claims. test/docs-guides.test.ts runs its commands and compares its output.
const readme = readFileSync("README.md", "utf8");
const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { files: string[] };
const links = [...readme.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]!);

describe("README", () => {
  it("shows no command before the install steps", () => {
    const top = readme.slice(0, readme.indexOf("\n## "));
    expect(readme.indexOf("\n## ")).toBe(readme.indexOf("\n## Install\n"));
    expect(top).not.toContain("```bash");
    expect(top.split(/\s+/).length).toBeLessThan(200);
  });

  it("names only frameworks that the support matrix lists as working", () => {
    const claim = /^\*\*Frameworks\.\*\* Small agents built with (.*?) have been run/m.exec(readme)?.[1];
    const names = claim!.split(/, | and /).map((name) => name.replace(/^the /, ""));
    expect(names.length).toBeGreaterThan(3);
    const rows = readFileSync("docs/support-matrix.md", "utf8").split("\n").filter((line) => /^\|.*\| Works/.test(line));
    for (const name of names) expect(rows.some((row) => row.includes(name)), name).toBe(true);
  });

  it("links to guides that are in the npm package", () => {
    const guides = links.filter((link) => link.startsWith("./docs/")).map((link) => link.slice(2).split("#")[0]!);
    expect(guides.length).toBeGreaterThan(10);
    for (const guide of guides) {
      expect(existsSync(guide), guide).toBe(true);
      expect(pkg.files.some((file) => guide === file || guide.startsWith(`${file}/`)), `${guide} is in "files"`).toBe(true);
    }
  });

  it("never shows a reader the marker for the missing contact address", () => {
    // Passes before and after the address is filled in: the marker may only be the target of a mail link.
    expect(links.filter((link) => link.startsWith("mailto:")).length).toBeGreaterThan(0);
    const marker = ["CONTACT", "EMAIL", "NOT", "SET"].join("_"); // in parts, because the public copy may not hold the marker
    expect(readme.replaceAll(`](mailto:${marker})`, "")).not.toContain(marker);
  });

  it("avoids wording that isn't true", () => {
    expect(readme).not.toMatch(/\u2014|PII-free|zero-PII|HTTP-200|100% (?:offline|authentic)/i);
  });
});
