import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FAVICON_SVG_DATA_URI, LOGO_HTML, logoSvg } from "../src/emit/logo.js";

const read = (file: string): string => readFileSync(file, "utf8");
const shapes = (svg: string): string[] => [...svg.matchAll(/ d="([^"]+)"/g)].map((match) => match[1]!);

describe("the logo", () => {
  it("has the shapes and colours of the two files in docs/assets", () => {
    for (const [name, dark] of [["dark", true], ["light", false]] as const) {
      const file = read(`docs/assets/logo-${name}.svg`);
      const drawn = logoSvg(32, dark);
      expect(new Set(shapes(drawn))).toEqual(new Set(shapes(file)));
      expect(new Set(drawn.match(/#[0-9A-F]{6}/g))).toEqual(new Set(file.match(/#[0-9A-F]{6}/g)));
    }
  });

  it("is the same on the static pages", () => {
    for (const page of ["docs/showcase/index.html", "docs/private-launch/index.html"]) {
      expect(read(page).split(LOGO_HTML)).toHaveLength(3);
      expect(read(page)).toContain(`href="${FAVICON_SVG_DATA_URI}"`);
    }
  });
});
