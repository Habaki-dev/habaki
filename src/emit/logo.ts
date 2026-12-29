// The Habaki logo. Everything that Habaki writes with a logo on it takes it from here.
const SYMBOL_PATH =
  "M310 207H630L524 275V343H416V243L362 275V441.87L310 487Z M630 527H310L416 459V391H524V491L578 459V292.13L630 247Z";
const LETTER_A =
  "M982 326Q1019 296 1068 296C1125 296 1158 323 1158 372V488H1106V468Q1082 495 1045 495C1002 495 974 471 974 435C974 395 1008 372 1062 372H1106C1106 351 1090 340 1065 340Q1037 340 1007 363ZM1106 408H1066C1040 408 1028 416 1028 432C1028 445 1039 452 1057 452C1086 452 1106 434 1106 408Z";
const ORANGE = "#E45119";

const paths = (word: string): string =>
  `<path fill="${ORANGE}" d="${SYMBOL_PATH}"/><g ${word} fill-rule="evenodd">` +
  '<path d="M727 257l56-33v109h112v-76l56-33v264h-56V383H783v105h-56z"/>' +
  `<path d="${LETTER_A}"/><path transform="translate(425)" d="${LETTER_A}"/>` +
  '<path d="M1183 251l53-31v99Q1258 296 1293 296C1347 296 1386 337 1386 395S1347 495 1293 495Q1258 495 1236 470V488H1183ZM1236 395C1236 425 1256 447 1285 447S1333 425 1333 395S1314 344 1285 344S1236 365 1236 395Z"/>' +
  '<path d="M1608 255l53-31v146l68-67h67l-81 81 85 104h-68l-53-68-18 18v50h-53zM1810 255l52-31v42l-52 30zM1810 325l52-30v193h-52z"/></g>';

const VIEW_BOX = "302 199 1568 336";

/** The logo for a page. LOGO_CSS gives it its size and the colour that fits the page's theme. */
export const LOGO_HTML = `<svg class="brand-logo" viewBox="${VIEW_BOX}" role="img" aria-label="Habaki">${paths('class="word"')}</svg>`;

export const LOGO_CSS = `.brand-logo { display: block; flex: none; width: 103px; height: 22px; }
    .brand-logo .word { fill: #101115; }
    [data-theme="dark"] .brand-logo .word { fill: #FAF5E9; }`;

/** Width of the logo at a height, for drawings that place something next to it. */
export const logoWidth = (height: number): number => Math.ceil((height * 1568) / 336);

/** The logo inside another SVG. */
export const logoSvg = (height: number, dark: boolean): string =>
  `<svg width="${logoWidth(height)}" height="${height}" viewBox="${VIEW_BOX}">${paths(`fill="${dark ? "#FAF5E9" : "#101115"}"`)}</svg>`;

/** The H alone, for a browser tab. */
export const FAVICON_SVG_DATA_URI =
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="310 207 320 320"><path fill="${ORANGE}" d="${SYMBOL_PATH}"/></svg>`,
  );
