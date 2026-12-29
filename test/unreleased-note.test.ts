import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * People with the published version read the pages on GitHub too. Until the next version is out, each page that uses
 * something new says so and links to the page as it was. For the release, change the version and take the notes out.
 */
const PUBLISHED = "1.0.0-rc.2";
const NEW = /--check-lookup|--id-seen-earlier|saysDone|says_done|onlyOnce|plain rule|says_?unsure|repeat_?reply|cut_?connection|web\.(?:routes|workflow)/i;
const NOTE = "**This page is about the next version, which isn't on npm yet.**";

const list = (folder: string) => readdirSync(folder, { recursive: true, encoding: "utf8" })
  .filter(file => file.endsWith(".md") && !file.includes("node_modules")).map(file => `${folder}/${file.replaceAll("\\", "/")}`);
const pages = ["README.md", ...list("docs"), ...list("examples")];
const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };

describe("the note about the next version", () => {
  it.runIf(version === PUBLISHED)("is on each page that uses something new", () => {
    expect(pages.filter(file => { const text = readFileSync(file, "utf8"); return NEW.test(text) && !text.includes(NOTE); })).toEqual([]);
  });

  it.runIf(version !== PUBLISHED)("is gone once that version is out", () => {
    expect(pages.filter(file => readFileSync(file, "utf8").includes(NOTE))).toEqual([]);
  });
});
