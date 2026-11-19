/**
 * SVG emission — `Layout` → markup.
 *
 * Deliberately dumb: every positioning decision was made in `layout.ts`, so this pass
 * only scales staff spaces to pixels and writes tags. Nothing here should ever need to
 * know what a notehead is.
 *
 * Glyphs are emitted as `<path>`, never `<text>`, so the output is self-contained — it
 * renders correctly pasted into a page, saved to a file, or mailed, with no font
 * installed and no @font-face rule. See ARCHITECTURE.md on the glyph-source decision.
 */

import {
  type CompatibilityMode,
  defaultMode,
  isStrict,
} from "../core/model.js";
import {
  ABCJS_ARC,
  ABCJS_FONT_FACE,
  ABCJS_LINE_PX,
  ABCJS_PITCH,
  ABCJS_PX,
  ABCJS_RATIO,
  ABCJS_YCORR,
  spaces,
  spacesOfPitch,
  STAFF_SPACE_PX,
  UNIT_PX,
  ENV,
} from "./abcjs-constants.js";
import { SMUFL_TO_ABCJS } from "./glyph-map.js";
import { glyphsFor } from "./glyph-table.js";
import { GLYPHS, type GlyphName } from "./glyphs.js";

/**
 * **FNV-1a over the glyph outlines, as the `<defs>` id prefix.**
 *
 * An SVG id is DOCUMENT-global and a page holds many SVGs, so `g0` cannot be the id — but
 * a COUNTER cannot be either: `extended-snapshot`'s own "renders a tune the same alone as
 * after forty others" is exactly the property a counter breaks, and it is the right
 * property to keep. Hashing the outlines gives both: distinct scores get distinct ids,
 * the same score always renders identically, and two IDENTICAL scores on one page share
 * ids that point at the same outline, which is correct rather than a collision.
 */
const outlineHash = (parts: readonly string[]): string => {
  let h = 0x811c9dc5;
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 1) {
      h ^= part.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(36);
};
import { boxInkAt, ENGRAVE, } from "./layout.js";
import type {
  ConnectorSpan,
  Layout,
  LayoutElement,
  PartRole,
  PlacedCurve,
  PlacedGlyph,
  PlacedLine,
  PlacedText,
} from "./layout.js";

/**
 * One thing a host can click, RECORDED AS IT IS WRITTEN.
 *
 * abcjs builds its selectable array inside the drawing — `Selectables.add` at eleven sites
 * in `write/draw/` — and the index it writes into `data-index` is simply how many were
 * added before it. The emitter is therefore the only place that knows the ORDER: a
 * dynamic, a curve, a triplet and an ending are merged into abcjs's `otherchildren` by ADD
 * ORDER rather than by kind, and re-deriving that merge outside would be a second
 * implementation of the thing the byte gates already prove.
 *
 * `kind` is what abcjs would have wrapped; the compat layer turns it into an `abcelem`,
 * because that shape is abcjs's PUBLIC one and this file knows nothing about it.
 */
export interface SelectableRecord {
  /** `data-index`, the same number the markup carries. */
  readonly index: number;
  readonly kind:
    | "element"
    | "text"
    | "voiceName"
    | "brace"
    | "ending"
    | "triplet"
    | "curve"
    | "dynamic";
  /** The laid-out element, when the record came from one. */
  readonly element?: LayoutElement;
  /**
   * **`Selectables.add`'s FOURTH ARGUMENT, AND ONLY `drawAbsolute` PASSES ONE.** Three
   * call sites hand it down (`draw/absolute.js:55`, `:62`, `:65`); every one of the ten
   * `wrapSvgEl` sites — a text row, a voice name, a brace, an ending, a triplet, a curve,
   * a glissando, both dynamics — calls `this.add(absEl, el, false)` with no fourth
   * argument at all (`draw/selectables.js:47-56`). So it is present on exactly the
   * `"element"` records and absent from the rest, and `Selectables.add` guards on
   * `!== undefined` rather than writing a null.
   *
   * A host reads it off the click's `analysis` — it is what turns a click's y into a
   * PITCH, which is the whole reason a drag can be reported in steps.
   *
   *     { top: startY, zero: renderer.y, height: params.height * spacing.STEP }
   *
   * (`draw/staff-group.js:112-116`.) `startY` is the page cursor at the START of the
   * staff GROUP, before the first staff's `moveY` — so every staff of a system reports
   * the same `top` and `height` and its own `zero`.
   */
  readonly staffPos?: {
    readonly top: number;
    readonly zero: number;
    readonly height: number;
  };
  /**
   * The whole `abcelem` for a record with NO laid-out element behind it — abcjs's
   * `wrapSvgEl` argument, which for a text row is
   * `{el_type, name, startChar, endChar, text}` (`draw/non-music.js:24-30`). It is built
   * here rather than in the compat layer because only the drawing knows which rows carry
   * an `absElemType` at all.
   */
  readonly abcelem?: Readonly<Record<string, string | number>>;
  /**
   * A CURVE'S TWO ANCHOR ELEMENTS. abcjs reads the span off them —
   * `anchor1.parent.abcelem.startChar - 1` and `anchor2.parent.abcelem.endChar + 1`, "we
   * assume that the parenthesis are just to the outside of that" (`draw/tie.js:18-26`) —
   * and BOTH are `-1` when the curve is a TIE, whose two ends are the same pitch and carry
   * no parentheses to be outside of.
   *
   * The elements travel rather than the numbers because the drawing knows WHICH elements
   * and only the projection knows their spans. Omitted entirely for a tie.
   */
  readonly anchors?: {
    readonly start?: LayoutElement;
    readonly end?: LayoutElement;
  };
  /**
   * The `x`/`y` the wrapped element carries, AS WRITTEN. abcjs's `svgEl` is the live DOM
   * node, so a host reads its attributes off it — and a `<text>` row has both while a
   * `<g>` (a boxed row, a brace, a closed group) has neither. The strings travel because
   * the emitter is the only thing that knows how they were formatted.
   */
  readonly xy?: { readonly x: string; readonly y: string };
}

/**
 * **ONE DRAWN ABSOLUTE ELEMENT, FOR A HOST THAT HAS TO FIND IT IN THE DOM AGAIN.**
 *
 * abcjs keeps the SVG node itself — `params.elemset.push(g)` in `draw/absolute.js:57` —
 * because it draws through a DOM. We emit a STRING, so the join back has to be something
 * the markup carries: the group's `data-name` and how many groups of that name were
 * written before it. `rangeHighlight` walks `g[data-name="…"]` in document order, which is
 * emission order, and takes the `ordinal`-th.
 *
 * Pushed for every element group the drawing OPENS, so a caller sees exactly the groups
 * abcjs's `elemset` would have held — and nothing for a `y` spacer or a voice name, which
 * open none.
 */
export interface DrawnElement {
  /** The `data-name` written on the group. */
  readonly name: string;
  /** How many groups of that same name were written before this one. */
  readonly ordinal: number;
  readonly element: LayoutElement;
}

export interface RenderOptions {
  /**
   * **`lineThickness` — AND IT IS A DRAWN WIDTH, NEVER A PLACEMENT.**
   *
   * `renderer.lineThickness` is read in the DRAW functions alone (`draw/staff.js:14`,
   * `:25`, `draw/relative.js:61-66`); the ENGRAVER never sees it, so abcjs moves NOTHING
   * for it at any value. Folding it into `LINE_WEIGHTS`, which the layout also reads, leaked
   * it into where things go — a tuplet number over a beam moved where abcjs's does not.
   *
   * ⚠️ **AND THE TERM IS NOT THE SAME SIZE AT EVERY SITE**, because the two primitives
   * disagree about what their width argument means — see `lineWeightsFor`, which still
   * documents the four. A staff line and a ledger gain **2 ×** (`printLine`'s `dy` is a
   * HALF, drawn `y - dy` to `y + dy`); a barline and a stem gain **one** (`printStem`'s
   * `dx` is the whole width). And a stem's is a SIGN rather than a size: `linewidth`
   * carries the direction and the magnitude grows either way.
   *
   * ⚠️ **AND A STEM'S ANCHOR MUST NOT MOVE WITH IT.** abcjs leaves `printStem`'s `x` alone
   * and grows `dx`; ours places a stem by its CENTRE, so growing the thickness symmetrically
   * moves an edge abcjs holds still. The anchor is built from the BASE weight here and only
   * the width takes the term — the structural difference an earlier attempt measured at 622
   * of 685 by placing the stem at its base weight instead.
   */
  readonly lineThickness?: number;
  /** Pixels per staff space. 8 gives a ~32px staff, close to typical engraving size. */
  readonly staffSpace?: number;
  /**
   * Where to record what a host can click, in DRAWING ORDER. Absent for every caller that
   * does not want it, and pushed to only where `data-index` is written — so a run with no
   * sink writes exactly the bytes it wrote before.
   */
  readonly selectables?: SelectableRecord[];
  /**
   * Where to record every absolute element the drawing gave a group to, in the order the
   * groups were written — see `DrawnElement`. Absent for every caller that does not want
   * it, and it changes no byte either way.
   */
  readonly drawn?: DrawnElement[];
  /**
   * abcjs's `selectTypes` — which element types a host may click, and it decides the
   * ATTRIBUTES as well as the set: without it an element is `selectable="false"` carrying
   * only its index, with it a real tab stop (`draw/selectables.js:19-23`).
   */
  readonly selectTypes?: boolean | readonly string[];
  /** Emitted as a `class` on every element, for host styling. */
  readonly className?: string;
  /**
   * Which naming to put in the DOM.
   *
   * `abcts` is core's own. `abcjs` reproduces abcjs's class names, `data-name` hooks and
   * group structure, so a page that styles `.abcjs-notehead` or attaches a handler to
   * `[data-name="note"]` keeps working when abcts replaces abcjs. That, not byte
   * identity, is what a drop-in actually needs.
   */
  readonly classes?: "abcts" | "abcjs";
  /**
   * abcjs's `add_classes` — the per-element `l`/`m`/`mm`/`v`/`n` class scheme and the
   * `staff-wrapper`/`staff` groups, which abcjs emits ONLY when a host asks for them
   * (`Classes.shouldAddClasses`). The per-PART names (`abcjs-notehead`, `abcjs-stem`) are
   * not gated on it here and never were: they are the hooks a stylesheet needs whatever
   * the host asked for, and they cost a word each. This scheme costs a line each.
   */
  readonly addClasses?: boolean;
  /**
   * The tune's title, for the root's `aria-label`. abcjs writes
   * `Sheet Music for "…"` when `metaText.title` is set and a bare `Sheet Music` when it is
   * not (`write/renderer.js`), with the quotes HTML-escaped by the DOM serializer.
   */
  readonly title?: string;
  /**
   * **ONE PER TUNE, WHEN A STACKED BOOK IS RENDERED — AND THE `<style>`/`<title>` PAIR
   * REPEATS.** `setPaperSize` runs per tune and both `setTitle` and `insertStyles`
   * PREPEND to the `<svg>` (`write/svg.js:26-31`, `:88-93`), with the style prepended
   * last, so a three-tune book opens `style, title(tune 2), style, title(tune 1), style,
   * title(tune 0)` — the pairs in REVERSE tune order, with the bodies after them in
   * forward order. The `aria-label` is a `setAttribute`, so it is the LAST tune's alone.
   * Measured from `tunebook-3-stacked.svg`.
   */
  readonly titles?: readonly (string | undefined)[];
  /**
   * **THE HOST'S `ariaLabel`, AND ITS EMPTY STRING TURNS THE WHOLE BLOCK OFF.**
   *
   *     if (renderer.ariaLabel !== '') {
   *       var text = "Sheet Music"; …
   *       renderer.paper.setTitle(text);
   *       var label = renderer.ariaLabel ? renderer.ariaLabel : text;
   *       renderer.paper.setAttribute("aria-label", label);
   *     }
   *
   * (`draw/set-paper-size.js:9-16`.) So three states, and the middle one is the surprise:
   * absent gives the default label and `<title>`; a STRING replaces the attribute and
   * leaves the `<title>` saying `Sheet Music for "…"`; and `''` emits NEITHER the attribute
   * NOR the `<title>` element at all. Measured in WebKit before it was written.
   */
  readonly ariaLabel?: string;
  /**
   * Force the drawing's width in pixels, rather than fitting the content.
   *
   * abcjs pads its SVG to the requested page width even when the music is narrower —
   * `simple-c` is 700px wide with the staff ending at 422. A page that swapped a
   * 700px-wide element for a 186px one would reflow, so compat sets this.
   */
  readonly pageWidth?: number;
  /**
   * Deduplicate glyph outlines into `<defs>` and place them with `<use>`.
   *
   * Path data is 67–86% of an abcts SVG and the same handful of outlines repeat all
   * through it — `ave-verum-corpus` draws 145 glyphs from 20 distinct shapes. Emitting
   * each shape once cuts that file from 162KB to about 33KB.
   *
   * TRI-STATE:
   *   `undefined` → the mode decides. Strict says NO, because `<defs>`/`<use>` is
   *                 different markup from abcjs's and strict's job is byte parity.
   *                 `abcjs-extended` say yes.
   *   `true`/`false` → override, whatever the mode.
   *
   * The DOM contract is preserved either way: every class and `data-name` that was on
   * the `<path>` moves to the `<use>`, so a stylesheet or a click handler cannot tell
   * the difference. That is the whole point — smaller bytes, identical hooks.
   */
  readonly optimizeSVG?: boolean;
  /** Which dialect is being rendered; decides `optimizeSVG` when it is not set. */
  readonly mode?: CompatibilityMode;
}

/**
 * Core's part roles → abcjs's class names.
 *
 * abcjs classes PARTS, not elements: a note group holds an `abcjs-notehead`, an
 * `abcjs-stem` and maybe an `abcjs-ledger`, and consumers style and hit-test each. A
 * role core does not map here simply gets no class, which is also what abcjs does for
 * most of its parts — only some are named.
 */
const ABCJS_CLASSES: Readonly<Record<string, string>> = {
  notehead: "abcjs-notehead",
  grace: "abcjs-notehead",
  stem: "abcjs-stem",
  ledger: "abcjs-ledger",
  // A DYNAMIC MARK IS CLASSED AND NAMED, and ours carried neither. abcjs's
  // `createDecoration` routes `!p!`/`!mf!` through `decoration.js` with
  // `classes.generate('decoration dynamics')`, which its own golden shows as
  // `class="abcjs-decoration abcjs-dynamics …" data-name="dynamics"`. Finding 92: it is
  // not a notehead and it had no handle, so no comparison could reach one.
  dynamic: "abcjs-decoration abcjs-dynamics",
};

/**
 * The music's own texts that carry a generated class and name themselves after it
 * (`draw/relative.js:41-52`). The key is BOTH the class stem and the `data-name`, which is
 * why one set covers both.
 */
const MUSIC_TEXT_NAMES: ReadonlySet<string> = new Set([
  "lyric",
  "chord",
  "annotation",
]);

/** abcjs's `data-name` hooks, which its interaction code keys on. */
const ABCJS_DATA_NAMES: Readonly<Record<string, string>> = {
  stem: "stem",
  ledger: "ledger",
  // abcjs gives a barline NO class and a `data-name` — `printStem(…, null, "bar")`
  // (`abstract-engraver.js:992`). It is the only handle either engine offers on one, so
  // without it nothing downstream can ask a question about barlines at all.
  bar: "bar",
  dynamic: "dynamics",
};

/**
 * Element kinds → abcjs's `data-name` for the group.
 *
 * abcjs calls the staff prefix items "staff-extra clef" and "staff-extra time-signature",
 * which is what its layout dump and its DOM both use.
 *
 * CORRECTED: abcjs also puts a `data-name` on each GLYPH, and those ARE reproduced now —
 * `SMUFL_TO_ABCJS` was already there for `getYCorr`, so the "second table" this note said
 * it would cost did not exist. The one still missing is the NOTEHEAD's, which abcjs names
 * with the written note rather than the glyph; see `glyphMarkup`.
 */
export const ABCJS_ELEMENT_NAMES: Readonly<Record<string, string>> = {
  clef: "staff-extra clef",
  keySignature: "staff-extra key-signature",
  timeSignature: "staff-extra time-signature",
  voiceName: "voice-name",
};

/** Our element types as abcjs's `abcelem.el_type` names them — what `canSelect` tests. */
const ABCJS_EL_TYPES: Readonly<Record<string, string>> = {
  note: "note",
  // **A REST IS A NOTE ELEMENT TO abcjs**, which is why the default admits it.
  rest: "note",
  bar: "bar",
  clef: "clef",
  keySignature: "keySignature",
  timeSignature: "timeSignature",
  tempo: "tempo",
  part: "part",
  voiceName: "voiceName",
};

/**
 * Where an `otherchildren` entry's `Selectables.add` attributes go once the run is sorted
 * into draw order. Not a character any ABC text can produce, so the substitution cannot
 * hit anything else.
 */
const SEL_SLOT = "\u0000sel\u0000";

/** SVG needs `&` and `<` escaped; attribute values here also carry `"`. */
const escapeAttr = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

/**
 * Character data. Escaped, not sanitised: ABC text is untrusted input — a `T:` or `Q:`
 * field carries whatever the file said — and it is being spliced into markup that a host
 * will put in a page. `&` first, or it would double-escape the entities added after it.
 */
const escapeText = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    // A browser's XML serializer writes U+00A0 as the ENTITY, not as the raw byte — which
    // is how abcjs's `text.replace(/^\n/, "\xA0\n")` reaches the file as `&nbsp;`.
    .replace(/ /g, "&nbsp;");

/**
 * `%%jazzchords`' markup for one chord — `svg.js:198-211`, verbatim.
 *
 * The root is the outer tspan's own text; the modifier and the bass note are nested
 * `font-size:0.7em` tspans, raised and dropped. The bass's drop depends on whether a
 * modifier preceded it: `0.4em` clear of a raised one, `0.1em` from the baseline.
 */
/**
 * **THE ROW'S OWN `<tspan x>` IS THE OUTER ONE.** `Svg.text` splits the string on `\n` and
 * wraps EVERY line in a `<tspan x>`; the jazz-chord markup is what goes INSIDE that, not a
 * second wrapper round it (`svg.js:170-200`). Ours built its own outer tspan and then
 * `abcjsText` added another, so every jazz chord came out doubly nested.
 */
const jazzChordMarkup = (
  jazz: readonly [string, string, string],
  /** The row's x, when the CALLER writes no `<tspan x>` of its own — the core path. */
  x?: string,
): string => {
  const [root, modifier, bass] = jazz;
  const small = (dy: string, text: string): string =>
    `<tspan dy="${dy}" style="font-size:0.7em">${escapeText(text)}</tspan>`;
  const inner =
    escapeText(root) +
    `${modifier === "" ? "" : small("-0.3em", modifier)}` +
    `${bass === "" ? "" : small(modifier === "" ? "0.1em" : "0.4em", bass)}`;
  return x === undefined ? inner : `<tspan x="${x}">${inner}</tspan>`;
};

/**
 * THE EMISSION QUANTUM, in staff spaces — a hundred-thousandth, or 7.75e-5 of a pixel.
 *
 * Was a THOUSANDTH, which is 0.00775px and looks finer than the 0.01px abcjs itself
 * rounds its lines to. It is not, because of WHERE each engine spends it: abcjs writes one
 * absolute pixel coordinate per element, and we write a nested chain — a system translate,
 * a staff translate, the element's own offset, and a viewBox the host divides by — each
 * quantised, with the errors adding. Measured against abcjs's own output, a thousandth of
 * a space put a notehead up to 5.1e-3px out; a hundred-thousandth reaches 1.5e-4, which is
 * the floor (1e-6 gains nothing). At that point the residual is no longer ours.
 *
 * Five decimals rather than full precision because full precision writes seventeen digits
 * for numbers like 4.838709677419355 and buys nothing measurable.
 */
const PRECISION = 100000;

/**
 * `roundNumber` — abcjs rounds every coordinate it writes into path data to TWO DECIMALS
 * (`write/svg.js`), which is why its staff line ends at `193.9` where the arithmetic gives
 * 193.90447. The root's width and height are the exception and go out raw.
 */
/**
 * **A `%%sep` RULE IS ITS OWN EMITTER** — `drawSeparator` builds the path by hand
 * (`draw/separator.js`) and shares nothing with `printLine`:
 *
 *   - `y = Math.round(renderer.y)` — the cursor rounded to a WHOLE PIXEL,
 *   - the rect is `y` to `y + 1`, one pixel, not a thickness either side,
 *   - FIVE points, closing back to the start before the `z`,
 *   - `fill="rgba(0,0,0,255)"` and `stroke="rgba(0,0,0,0)"`, not `none`/`currentColor`,
 *   - and a `defined-text` class rather than a line's.
 */
const separatorPath = (
  x1: number,
  y: number,
  x2: number,
  klass: string,
): string => {
  const top = Math.round(y);
  return (
    `<path d="M ${x1} ${top} L ${x2} ${top} L ${x2} ${top + 1} L ${x1} ${top + 1} ` +
    `L ${x1} ${top} z" stroke="rgba(0,0,0,0)" fill="rgba(0,0,0,255)" class="${klass}"></path>`
  );
};

/**
 * **abcjs's `roundNumber` IS `parseFloat(x.toFixed(2))`, AND THAT IS NOT
 * `Math.round(x * 100) / 100`.** The two disagree on a decimal half: `toFixed` rounds the
 * BINARY value correctly, where multiplying by 100 first introduces its own error and can
 * tip the result the other way. 171.945 is one — `toFixed` gives 171.94 and the multiply
 * gives 171.95 — and a beam's second edge is computed FROM the rounded first, so the
 * 0.01 propagates.
 */
// abcjs-debt: §1.3 — string formatting in a hot path, because `toFixed` and
// `Math.round(x*100)/100` disagree on a decimal half.
/**
 * The host's `lineThickness`, in LAYOUT units — 0 unless a host sets one. Read ONLY by
 * `lineToRect`; see `RenderOptions.lineThickness` for why it may not reach the layout.
 */
let LINE_THICKNESS = 0;

/** What this line's own width gains, by the rule abcjs applies at each of its four sites. */
const thickenBy = (role: PartRole | undefined): number => {
  if (LINE_THICKNESS === 0) return 0;
  // `printStem`'s `dx` is the WHOLE width: a barline is `linewidth + lineThickness` and a
  // stem `linewidth ± lineThickness` (`draw/relative.js:61-66`).
  if (role === "bar" || role === "stem") return LINE_THICKNESS;
  // `printLine`'s `dy` is a HALF, drawn `y - dy` to `y + dy`: a staff line is
  // `dy + lineThickness` (`draw/staff.js:14`, `:25`) and a ledger `0.35 + lineThickness`
  // (`draw/relative.js:66`), so both gain twice. A staff line carries no `role` at all.
  if (role === undefined || role === "ledger" || role === "staff") return LINE_THICKNESS * 2;
  // Nothing else takes it — a BEAM is a filled path rather than a `printStem`, the
  // staff-group CONNECTOR passes a bare 0.6 (`draw/staff-group.js:143`), and a glissando
  // and a `%%sep` are their own emitters.
  return 0;
};

const roundNumber = (n: number): number => Number.parseFloat(n.toFixed(2));
const round2 = (n: number): string => {
  const r = roundNumber(n);
  return Object.is(r, -0) ? "0" : String(r);
};

const num = (n: number): string => {
  const r = Math.round(n * PRECISION) / PRECISION;
  return Object.is(r, -0) ? "0" : String(r);
};

/**
 * A SCALE is not a coordinate, and rounding it like one is a RELATIVE error.
 *
 * `num` quantises to a thousandth of a STAFF SPACE — 0.00775px, finer than the hundredth
 * of a pixel abcjs writes, which is right for a position. A scale has no unit: the error
 * it carries is multiplied by every number in the path it transforms. abcjs's outlines are
 * in ITS pixels, so each one is drawn at `1 / 7.75` = 0.12903225806451613, and `num` made
 * that `0.129` — a quarter of a per-mille, but applied to a 37px-tall clef it is 0.0012px
 * and to a notehead's 6.09px offset another 0.0015.
 *
 * Emitted at full precision instead. Nothing downstream reads it as text, and an SVG
 * `scale()` takes as many digits as it is given.
 */
const scaleNum = (n: number): string => (Object.is(n, -0) ? "0" : String(n));

/**
 * A line is emitted as a filled rect rather than a stroked line: SVG strokes straddle
 * the path, so a staff line of thickness t centred on y covers y ± t/2 — which is what
 * engraving means, but stroke rendering also picks up linecap and antialiasing
 * differences between renderers. A rect is unambiguous.
 */
function lineToRect(
  line: PlacedLine,
  attr: string,
  asPath = false,
  /**
   * `renderer.foregroundColor` AT THE MOMENT OF DRAWING — `printLine` fills with it
   * (`draw/print-line.js:5`), and inside a voice `drawVoice` has swapped it for
   * `%%voicecolor`. A LEDGER is drawn inside its note's group and so takes it; a STAFF LINE
   * is `printStaff`'s, drawn before the swap, and keeps the host's. See `fg`.
   */
  ink = "currentColor",
): string {
  // A SLOPED line — only a beam is — is neither a horizontal nor a vertical rect. Drawn
  // as a parallelogram with vertical ends, which is how beams are cut in engraving, and
  // which a rect would silently render as a vertical bar.
  if (line.y1 !== line.y2 && line.x1 !== line.x2) {
    const half = line.thickness / 2;
    const points = [
      `${num(line.x1)},${num(line.y1 - half)}`,
      `${num(line.x2)},${num(line.y2 - half)}`,
      `${num(line.x2)},${num(line.y2 + half)}`,
      `${num(line.x1)},${num(line.y1 + half)}`,
    ].join(" ");
    return `<polygon${attr} points="${points}"/>`;
  }

  /**
   * **THE HOST'S `lineThickness` IS ADDED HERE AND NOWHERE ELSE** — see
   * `RenderOptions.lineThickness`. A HORIZONTAL rule is centred, so the term goes on both
   * edges (`printLine` draws `y - dy` to `y + dy`); a VERTICAL one keeps its anchor and
   * only the width grows, because abcjs leaves `printStem`'s `x` alone.
   */
  const extra = thickenBy(line.role);
  const drawn = line.thickness + extra;
  const horizontal = line.y1 === line.y2;
  const x = horizontal
    ? Math.min(line.x1, line.x2)
    : line.x1 - line.thickness / 2;
  const y = horizontal
    ? line.y1 - drawn / 2
    : Math.min(line.y1, line.y2);
  const w = horizontal ? Math.abs(line.x2 - line.x1) : drawn;
  const h = horizontal ? drawn : Math.abs(line.y2 - line.y1);
  /**
   * **A LINE IS A CLOSED PATH IN ABCJS, NOT A `<rect>`** — `printStem` and `printStaff`
   * both build `M x y L x2 y L x2 y2 L x y2 z` and fill it (`write/draw/*`), so a staff
   * line, a stem, a ledger and a beam are all four-point polygons.
   *
   * The attribute ORDER is abcjs's too — `d`, `stroke`, `fill`, then the class — and the
   * tag is written open-and-close rather than self-closing, which is what a browser's
   * serializer does to an element it built. Both are bytes.
   */
  if (asPath) {
    /**
     * **A STEM AND A BARLINE COME OUT OF A DIFFERENT EMITTER FROM A STAFF LINE, AND IT
     * WRITES A DIFFERENT PATH.** `printStem` joins each command's parts with a space and
     * CONCATENATES the commands with NOTHING between them — `M 80.66 49.86L 80.66 75.69…`
     * — where `printLine` builds one `sprintf` with spaces throughout
     * (`draw/print-stem.js:33-36`, `draw/print-line.js:29`). They also start at different
     * CORNERS and order their attributes differently.
     *
     * The corner is `x` then `x + dx`, with `dx` NEGATIVE for an up stem and the two y's
     * swapped when it is (`print-stem.js:5-14`) — so an up stem runs
     * right-top → right-bottom → left-bottom → left-top and a down stem or a barline runs
     * left-bottom → left-top → right-top → right-bottom. Measured on a control carrying
     * both directions and a bar.
     *
     * AND A STEM CARRIES NO `stroke`/`fill`: `printStem` adds them only when it is NOT
     * inside an element group, and a stem always is.
     */
    if (line.role === "stem" || line.role === "bar") {
      const up = line.role === "stem" && line.y2 < line.y1;
      /**
       * **THE FAR EDGE IS BUILT FROM THE *ROUNDED* ANCHOR** — `x = roundNumber(x); var x2 =
       * roundNumber(x + dx)` (`draw/print-stem.js:14-15`), so the second corner is a
       * hundredth off the first and NOT the other side of an unrounded centre. The two
       * agree in exact arithmetic and disagree whenever the centre lands on a rounding
       * boundary: `visual-svg-per-line-02-scaled` wrote `264.39` against abcjs's `264.4`,
       * because our anchor is `264.995…` and `(264.995 - 0.3) - 0.3` is `264.395`.
       *
       * The BEAM's emitter above chains the same way for the same reason; this is the one
       * place that did not.
       */
      /**
       * ⚠️ **AND AN UP STEM'S ANCHOR IS THE CENTRE PLUS A HALF, NOT `(centre - half) + w`.**
       * abcjs hands `printStem` ONE number — `x = abselem.x + heads[0].w`, the stem's right
       * edge, with `dx = -0.6` (`abstract-engraver.js:747, 762`) — where this rebuilt it out
       * of the rect's left edge and its width. The two are equal in algebra and not in
       * doubles: on `K:C clef=alto2` the third stem is `153.91499999999999204` this way and
       * abcjs's own `153.91500000000002046`, which round to 153.91 and 153.92. Three K:
       * clefs showed it — `alto2`, `perc` and `none` — because only a clef whose width
       * lands the line on a `.xx5` boundary can.
       */
      /**
       * **AND THE ANCHOR IS CARRIED RATHER THAN RECOVERED WHERE THE PRODUCER KNEW IT** —
       * `PlacedLine.anchorX`. `(edge + half) - half` is not `edge`, and on a rule that
       * lands on a `.xx5` boundary the two round opposite ways: `rests-and-bars-tune13`'s
       * bar is exactly 119.955 in abcjs and `119.95500000000001` recovered, so it printed
       * 119.96 against abcjs's 119.95 under `timeBasedLayout`.
       *
       * The recovery stays as the fallback, and a carried anchor that disagrees with it by
       * more than a rounding tail is ignored — so a pass that shifts `x1` and forgets the
       * anchor cannot move a stem, it only gives the hundredth back.
       */
      const recovered = up ? line.x1 + line.thickness / 2 : x;
      const carried = line.anchorX;
      const anchor = roundNumber(
        carried !== undefined && Math.abs(carried - recovered) < 1e-6 ? carried : recovered,
      );
      const [xa, xb] = [anchor, roundNumber(anchor + (up ? -w : w))];
      const [ya, yb] = up ? [y, y + h] : [y + h, y];
      return (
        `<path d="M ${round2(xa)} ${round2(ya)}L ${round2(xa)} ${round2(yb)}` +
        `L ${round2(xb)} ${round2(yb)}L ${round2(xb)} ${round2(ya)}z"${attr}></path>`
      );
    }
    // `printLine`'s options are `{path, stroke, fill, data-name, class}` in that order —
    // the NAME before the CLASS, which is the opposite of everywhere else here.
    //
    // **AND ITS TWO EDGES ARE ROUNDED INDEPENDENTLY FROM THE CENTRE** — `y1 =
    // roundNumber(y - dy)` and `y2 = roundNumber(y + dy)` (`draw/print-line.js:8-9`),
    // NOT one from the other. Ours built the top edge and added the whole thickness to
    // it, which is the same number in exact arithmetic and one hundredth out in doubles:
    // a staff line came out `65.54` where abcjs writes `65.53`. The BEAM is the mirror
    // case and genuinely does chain its second edge off the rounded first, so the two
    // emitters must differ here exactly as abcjs's do.
    const klass = / class="[^"]*"/.exec(attr)?.[0] ?? "";
    // …and the host's `lineThickness` is on BOTH edges here — `printLine`'s `dy` is a HALF.
    const half = drawn / 2;
    const [cx, cy] = horizontal
      ? [0, (line.y1 + line.y2) / 2]
      : [(line.x1 + line.x2) / 2, 0];
    const [a1, a2] = horizontal
      ? [round2(cy - half), round2(cy + half)]
      : [round2(cx - half), round2(cx + half)];
    const [x1, x2] = horizontal ? [round2(x), round2(x + w)] : [a1, a2];
    const [y1, y2] = horizontal ? [a1, a2] : [round2(y), round2(y + h)];
    return (
      `<path d="M ${x1} ${y1} L ${x2} ${y1} ` +
      `L ${x2} ${y2} L ${x1} ${y2} z" ` +
      `stroke="none" fill="${ink}"${attr.replace(klass, "")}${klass}></path>`
    );
  }
  return `<rect${attr} x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}"/>`;
}

/**
 * A slur or tie as a filled lens: out along the top edge, back along the bottom.
 *
 * Drawn as a closed shape rather than a stroked spline because a slur is not a constant
 * width — it tapers to a hairline at both ends and swells in the middle, which is what
 * SMuFL's separate endpoint and midpoint thicknesses describe. Two cubics with control
 * points at the thirds give the shallow, even arc *Behind Bars* asks for.
 */
function curveToPath(
  curve: PlacedCurve,
  attr: string,
  strict: boolean,
  k = 1,
): string {
  const { x1, y1, x2, y2, bulge } = curve;
  // ── ABCJS'S ARC, WHICH IS NOT A LENS ON THE THIRDS ─────────────────────────
  //
  // `drawArc` (`draw/tie.js:57-102`) builds the whole shape from the UNIT VECTOR between
  // the endpoints, so every term is measured along the chord rather than along x:
  //
  //     flatten = norm / 3.5                       control points, along the chord
  //     curve   = ±min(isTie ? 10 : 25, max(4, flatten))    bulge, PERPENDICULAR
  //     c1 = (x1 + flatten*ux − curve*uy, y1 + flatten*uy + curve*ux)
  //     c2 = (x2 − flatten*ux − curve*uy, y2 − flatten*uy + curve*ux)
  //     back edge = the same two controls displaced by `thickness = 2` perpendicular
  //
  // THREE THINGS DIFFER FROM OURS AND ALL THREE ARE VISIBLE. Controls sit at `1 / 3.5` of
  // the span, not a third. The bulge is CLAMPED — a tie at 10px, a slur at 25, with a floor
  // of 4 — where ours is a ratio between its own two limits. And the second edge is offset
  // PERPENDICULARLY by a flat 2px, where ours drops a vertical `midThickness`.
  //
  // That flat 2 is why the audit's `slurEndpoint` / `slurMidpoint` / `tieEndpoint` /
  // `tieMidpoint` had no abcjs counterpart to port: abcjs has no endpoint-versus-midpoint
  // notion at all. Its arc comes to a POINT at both ends, because the path returns through
  // the same x1,y1 it started from, and is a flat 2px wide everywhere between. The four
  // Bravura constants are not wrong numbers — they are the wrong MODEL, and strict now
  // reads none of them.
  if (strict) {
    // abcjs-debt: §1.2 — rounded twice, on purpose.
    /**
     * **THE ENDPOINTS ARE ROUNDED BEFORE THE ARC IS BUILT, NOT AFTER.** `drawArc` opens
     * `x1 = roundNumber(x1 + 6); x2 = roundNumber(x2 + 4)` and `y1 = roundNumber(calcY(…))`
     * (`draw/tie.js:63-67`), so `norm`, `flatten` and every control point are derived from
     * the ROUNDED chord. Ours rounded only on the way out, which put a control point on the
     * far side of a `toFixed(2)` boundary — 155.47 against abcjs's 155.46 — while both
     * endpoints printed the same.
     */
    const r = (n: number): number => Number.parseFloat(n.toFixed(2));
    const [x1, y1, x2, y2] = [
      r(curve.x1),
      r(curve.y1),
      r(curve.x2),
      r(curve.y2),
    ];
    const dx = x2 - x1;
    const dy = y2 - y1;
    // abcjs-debt: §1.1 — `hypot` is better and therefore wrong.
    // **`Math.sqrt(dx * dx + dy * dy)`, NOT `Math.hypot`.** `hypot` is the more accurate
    // of the two — it scales to avoid overflow — and that is precisely why it is wrong
    // here: every control point is derived from `norm`, so one ULP of difference lands on
    // a `toFixed(2)` boundary and prints 155.47 where abcjs prints 155.46
    // (`draw/tie.js:69`). A better formula is still a different formula.
    const norm = Math.sqrt(dx * dx + dy * dy);
    if (norm === 0) return "";
    const ux = dx / norm;
    const uy = dy / norm;
    const flatten = norm / ABCJS_ARC.flattenDivisor;
    const cap =
      curve.kind === "tie" ? ABCJS_ARC.tieMaxBulge : ABCJS_ARC.slurMaxBulge;
    // `bulge` carries our sign convention: negative is ABOVE, which is abcjs's `-1`.
    const arc =
      Math.sign(bulge) *
      Math.min(
        spaces(cap) * k,
        Math.max(spaces(ABCJS_ARC.minBulge) * k, flatten),
      );
    const t = spaces(ABCJS_ARC.thickness) * k;
    const c1x = x1 + flatten * ux - arc * uy;
    const c1y = y1 + flatten * uy + arc * ux;
    const c2x = x2 - flatten * ux - arc * uy;
    const c2y = y2 - flatten * uy + arc * ux;
    /**
     * **abcjs's OWN `d`, AND EVERY COORDINATE IS `roundNumber`d.**
     *
     *     sprintf("M %f %f C %f %f %f %f %f %f C %f %f %f %f %f %f z", …)
     *
     * (`draw/tie.js:83-99`.) Spaces, not commas; a lower-case `z`; the four control
     * points rounded BEFORE the second curve is derived from them, because `drawArc`
     * rounds them on the way in and only the two mirrored points are rounded again. And
     * the attributes are `paper.path`'s key order — `d`, `stroke`, `fill`, `class`,
     * `data-name` — where ours put the name first.
     */
    const [rx1, ry1, rx2, ry2] = [x1, y1, x2, y2];
    const [rc1x, rc1y, rc2x, rc2y] = [r(c1x), r(c1y), r(c2x), r(c2y)];
    const klass = / class="[^"]*"/.exec(attr)?.[0] ?? "";
    const name = / data-name="[^"]*"/.exec(attr)?.[0] ?? "";
    /**
     * ⚠️ **AND THE SELECTABLE SLOT, WHICH THIS DROPPED** — measured 2026-09-09 with
     * `selectTypes: true`: both engines put the curve in the selectables ARRAY, at the
     * same index, and abcjs alone stamped the `<path>` —
     * `selectables.wrapSvgEl({el_type: "slur", startChar, endChar}, el)`
     * (`draw/tie.js:28`). A host that clicks a slur could not select it here.
     *
     * The two lines above pull `class` and `data-name` out of the attribute string and
     * this branch wrote NOTHING ELSE from it, so the slot the caller put there went out
     * with the rest. `tests/selection.test.ts` compares the ARRAY and was green through
     * all of it — the DOM half had no gate at all until `selection-dom`.
     */
    const sel = new RegExp(`${SEL_SLOT}`).exec(attr)?.[0] ?? "";
    /**
     * **A DOTTED CURVE IS THE OUTWARD HALF ALONE, STROKED.** `drawArc`'s other arm writes
     * one cubic and gives it `stroke: foregroundColor`, `fill: "none"` and
     * `stroke-dasharray: "5 5"` (`draw/tie.js:89-95`) — no mirrored return, no `z`. Its
     * class gains `dotted`, which is appended BEFORE `generate` runs, so it lands inside
     * the generated string rather than after it.
     */
    if (curve.dotted === true) {
      return (
        `<path d="M ${rx1} ${ry1} C ${rc1x} ${rc1y} ${rc2x} ${rc2y} ${rx2} ${ry2}" ` +
        `stroke="currentColor" fill="none" stroke-dasharray="5 5"${klass}${name}${sel}></path>`
      );
    }
    return (
      `<path d="M ${rx1} ${ry1} C ${rc1x} ${rc1y} ${rc2x} ${rc2y} ${rx2} ${ry2} ` +
      `C ${r(rc2x - t * uy)} ${r(rc2y + t * ux)} ${r(rc1x - t * uy)} ${r(rc1y + t * ux)} ` +
      `${rx1} ${ry1} z" stroke="none" fill="currentColor"${klass}${name}${sel}></path>`
    );
  }
  const dx = x2 - x1;
  // Control points at the thirds, pushed out by the bulge. The outer edge carries the
  // full arc; the inner edge falls short by the midpoint thickness, which opens the lens.
  const inner = bulge - Math.sign(bulge) * curve.midThickness;
  const cx1 = x1 + dx / 3;
  const cx2 = x1 + (dx * 2) / 3;
  const lift = (t: number) => (v: number) => v + t;

  const outer = `C${num(cx1)},${num(lift(bulge)(y1))} ${num(cx2)},${num(lift(bulge)(y2))} ${num(x2)},${num(y2)}`;
  const back = `C${num(cx2)},${num(lift(inner)(y2))} ${num(cx1)},${num(lift(inner)(y1))} ${num(x1)},${num(y1)}`;
  return `<path${attr} d="M${num(x1)},${num(y1)} ${outer} ${back}Z"/>`;
}

/**
 * abcjs's `Classes.generate` — the `add_classes` class string, ported from
 * `write/helpers/classes.js`.
 *
 * It is a STATEFUL COUNTER walked in draw order, not a property of any element, which is
 * why it lives in the writer: `l` is the line, `m` the measure within it, `mm` the measure
 * within the TUNE, `v` the voice, and `n` the note within the measure — and `n` is added
 * only for a class naming a note, a rest or a lyric.
 *
 * `mm` is the one that cannot be guessed from a single tune: it is
 * `sum(measureTotalPerLine[0 … line-1]) + measureNumber`, and `measureTotalPerLine` is
 * written by `newMeasure()` at the END of a line rather than counted as it goes.
 */
class Classes {
  constructor(private readonly on: boolean) {}
  private line: number | null = null;
  private voice: number | null = null;
  private measure: number | null = null;
  private note: number | null = null;
  private readonly perLine: number[] = [];

  /** `classes.js:6-12` — and `perLine` is emptied with the rest. */
  reset(): void {
    this.line = null;
    this.voice = null;
    this.measure = null;
    this.note = null;
    this.perLine.length = 0;
  }
  incrLine(): void {
    this.line = this.line === null ? 0 : this.line + 1;
    this.voice = null;
    this.measure = null;
    this.note = null;
  }
  incrVoice(): void {
    this.voice = this.voice === null ? 0 : this.voice + 1;
    this.measure = null;
    this.note = null;
  }
  newMeasure(): void {
    // `if (this.measureNumber)` — a FALSY test, so a line whose measure counter is still 0
    // records nothing. That is abcjs's own line and it is why `mm` can lag.
    if (this.measure && this.line !== null)
      this.perLine[this.line] = this.measure;
    this.measure = null;
    this.note = null;
  }
  startMeasure(): void {
    this.measure = 0;
    this.note = 0;
  }
  incrMeasure(): void {
    this.measure = (this.measure ?? 0) + 1;
    this.note = 0;
  }
  isInMeasure(): boolean {
    return this.measure !== null;
  }
  incrNote(): void {
    this.note = (this.note ?? 0) + 1;
  }
  private measureTotal(): number {
    let total = 0;
    for (let i = 0; i < (this.line ?? 0); i += 1) total += this.perLine[i] ?? 0;
    if (this.measure) total += this.measure;
    return total;
  }
  /**
   * `generate` as of a GIVEN measure, without moving the running one.
   *
   * abcjs's `otherchildren` is ONE interleaved list — endings, triplets, ties and `"bar"`
   * markers together — so its measure counter only ever goes forward as it walks. Ours
   * are separate buckets per staff, walked in an order of our own, so the counter has to
   * be addressed rather than advanced. Measured on a ladder: an ending's number is the
   * count of `"bar"` markers pushed before it, which is its measure index within the LINE
   * minus one, since the ending is added ahead of its own barline.
   */
  /** abcjs's `getCurrent()` — the counters an element's group was named with. */
  current(): { measure: number; note: number } {
    return { measure: this.measure ?? 0, note: this.note ?? 0 };
  }
  generateAt(c: string, measure: number): string {
    const saved = this.measure;
    this.measure = measure;
    const out = this.generate(c);
    this.measure = saved;
    return out;
  }
  generate(c: string): string {
    if (!this.on) return "";
    const ret: string[] = [];
    if (c.length > 0) ret.push(c);
    if (this.line !== null) ret.push(`l${this.line}`);
    if (this.measure !== null) ret.push(`m${this.measure}`);
    // "measureNumber is null between measures so this is still the test for measureTotal"
    if (this.measure !== null) ret.push(`mm${this.measureTotal()}`);
    if (this.voice !== null) ret.push(`v${this.voice}`);
    if (
      (c.includes("note") || c.includes("rest") || c.includes("lyric")) &&
      this.note !== null
    ) {
      ret.push(`n${this.note}`);
    }
    return ret
      .join(" ")
      .split(" ")
      .filter((x) => x.length > 0)
      .map((x) => (x.startsWith("abcjs-") ? x : `abcjs-${x}`))
      .join(" ");
  }
}

export function toSVG(
  input: Layout | readonly Layout[],
  options: RenderOptions = {},
): string {
  LINE_THICKNESS = spaces(options.lineThickness ?? 0);
  const scale = options.staffSpace ?? 8;
  const prefix = options.className ?? "abcts";
  const abcjs = options.classes === "abcjs";
  /**
   * **THE EMITTER DRAWS abcjs'S SHAPES IN BOTH MODES** — owner's rule, 2026-09-07:
   * *extended must be byte-identical to strict except for the divergences we have
   * explicitly agreed*. Curve arcs, glyph ycorr and the unscaled-glyph quirk are ENGRAVING,
   * not a bug we refuse to reproduce, so they are no longer mode-split. Measured before the
   * flip: this one flag was 333 of the 675 fixtures on which the two modes disagreed.
   */
  /**
   * **HOW MANY OF EACH `data-name` HAVE BEEN DRAWN — a counter, not a scan.**
   *
   * ⚠️ This was `for (const d of drawn) if (d.name === name) ordinal += 1` over the WHOLE
   * `drawn` array, per element: O(n²) in a tune's elements, and `compat` supplies `drawn`
   * on every render, so every host paid it.
   *
   * ⚠️ **AND I MEASURED IT ONCE AND REJECTED IT** — 973ms → 975ms on the 231-file corpus,
   * and 34.6 → 34.5ms on `ragtime-nightingale`, the largest fixture there. Both true, and
   * both the wrong instrument: **a quadratic is invisible to a benchmark whose inputs are
   * all small.** A scaling harness found it at once — 32,768 notes went 45.9 → 18.5 µs a
   * note, and 65,536 notes now render at the same rate as 4,096, where before the curve was
   * still bending upward.
   */
  const drawnOrdinals = new Map<string, number>();
  const strict = true;
  // …but `<defs>`/`<use>` IS a declared divergence, so it still reads the MODE.
  const optimize =
    options.optimizeSVG ?? !isStrict(options.mode ?? defaultMode);
  // The OUTLINES from the same table layout took its metrics from. Drawing Bravura at
  // abcjs's advances would be the worst of both — correctly sized gaps around wrongly
  // sized shapes — which is the whole reason there are two tables rather than one set of
  // numbers. abcjs's paths are in ITS pixels, 7.75 to a staff space, so they carry a
  // scale; Bravura's are already in staff spaces and carry none.
  const table = glyphsFor(strict);
  const outline = (name: GlyphName): { path: string; scale: number } => {
    const g = table.get(name);
    // PATH UNITS → LAYOUT UNITS. A path unit is `STAFF_SPACE_PX / unitsPerSpace` abcjs
    // pixels — 1 for abcjs's outlines, 7.75 for Bravura's — and a layout unit is
    // `UNIT_PX` of them. Written as one expression so the flip carries it; identical to
    // the `1 / unitsPerSpace` it replaced while `UNIT_PX` is the staff space.
    if (g === undefined) {
      // Only a glyph NO table knows reaches here, and its Bravura outline is shipped by
      // construction — the omitted ones are exactly those abcjs's table answers for. A
      // missing path is a generator/mapping mismatch, not a drawable state. See `Glyph.path`.
      const path = GLYPHS[name]?.path;
      if (path === undefined)
        throw new Error(`abcts: no outline for glyph '${name}'`);
      return { path, scale: STAFF_SPACE_PX / UNIT_PX };
    }
    return {
      path: g.path,
      scale: STAFF_SPACE_PX / (g.unitsPerSpace * UNIT_PX),
    };
  };

  /**
   * Each distinct glyph outline, in first-use order, so `<defs>` can emit it once.
   *
   * Keyed by glyph NAME rather than by path text: two names never share an outline, and
   * hashing kilobytes of path data per glyph to discover that would cost more than it
   * saves.
   */

  /**
   * abcjs's own `<style>` text, byte for byte. It suppresses the OS text-selection callout
   * while a drag is in progress and does nothing else; reproducing it is part of byte parity
   * and nothing else reads it.
   */
  /**
   * abcjs writes the ROOT's width and height as raw JS numbers — `height="1081.3299999999997"`
   * — where every coordinate inside the drawing goes through its own rounding. Ours rounded
   * both, so the two agreed to two decimals and differed as bytes.
   */
  const raw = (n: number): string => String(n);

  /**
   * **A GLISSANDO IS A SQUIGGLE, NOT A RULE** — `drawSquiggly` (`draw/glissando.js:48-71`).
   *
   * Four constant segment lists sheared along the line's slope: a lead-in, `num` zig-zags
   * along the TOP, a turn at the right, `num` back along the BOTTOM, a lead-out, then `z`.
   * Each step is `'l' + dx + ' ' + roundNumber(dy + dx * slope)` — the dx RAW and the dy
   * rounded, concatenated with no separator between commands, which is `printStem`'s habit
   * rather than `printLine`'s.
   */
  const GLISS_LEAD_IN: readonly (readonly [number, number])[] = [[3.5, -4.8]];
  const GLISS_TURN: readonly (readonly [number, number])[] = [
    [1.5, -1],
    [0.3, -0.3],
    [-3.5, 3.8],
  ];
  const GLISS_LEAD_OUT: readonly (readonly [number, number])[] = [[-1.5, 2]];
  const GLISS_TOP: readonly (readonly [number, number])[] = [
    [3, 4],
    [3, -4],
  ];
  const GLISS_BOTTOM: readonly (readonly [number, number])[] = [
    [-3, 4],
    [-3, -4],
  ];

  const squigglyPath = (
    x: number,
    y: number,
    num: number,
    slope: number,
  ): string => {
    const seg = (arr: readonly (readonly [number, number])[]): string =>
      arr.map(([dx, dy]) => `l${raw(dx)} ${round2(dy + dx * slope)}`).join("");
    let d = `M ${raw(x)} ${raw(y)}` + seg(GLISS_LEAD_IN);
    for (let i = 0; i < num; i += 1) d += seg(GLISS_TOP);
    d += seg(GLISS_TURN);
    for (let i = 0; i < num; i += 1) d += seg(GLISS_BOTTOM);
    return `${d}${seg(GLISS_LEAD_OUT)}z`;
  };

  /**
   * abcjs's `<text>`, attribute for attribute — `stroke`, `font-size`, `font-style`,
   * `font-family`, `font-weight`, `text-decoration`, `class`, `text-anchor`, `x`, `y`,
   * `data-name`, and the content wrapped in a `<tspan x=…>` (`write/svg.js`).
   *
   * The `class=""` and the `text-decoration="none"` are written even when empty; that is the
   * DOM attribute abcjs sets, and a serializer writes what is set.
   */
  /**
   * **A `<text>`'s x AND y ARE ROUNDED TO TWO DECIMALS** — `hash.attr.x = roundNumber(…)`,
   * `hash.attr.y = roundNumber(…)` (`draw/text.js:63-64`), the same rule its paths take. The
   * callers pass `round2`'d strings; the `<tspan>` reuses the x, as abcjs does
   * (`svg.js:195`).
   */
  /**
   * **`font-family` STRIPS THE FACE'S OWN QUOTES** — `getFamily` returns
   * `type.substring(1, type.length - 1)` when the string both opens and closes with `"`
   * (`write/helpers/get-font-and-attr.js:17-22`). abcjs's `fontTranslation` stores
   * `"\"Times New Roman\""`, quotes included, so the attribute is the bare name.
   */
  const fontFamily = (face: string): string =>
    face.length > 1 && face.startsWith('"') && face.endsWith('"')
      ? face.slice(1, -1)
      : face;

  const abcjsText = (
    x: string,
    y: string,
    size: string,
    face: string,
    italic: boolean,
    bold: boolean,
    anchor: string,
    name: string,
    body: string,
    /** abcjs's own class for the row, empty unless `add_classes` asked for it. */
    klass = "",
    /** Extra lines of the SAME element — one `<tspan dy="1.2em">` each. */
    extra: readonly string[] = [],
    /** `dominant-baseline="middle"`, which the bottom block's multi-line rows carry. */
    middle = false,
    /**
     * `renderText`'s trailing `noClass` argument (`draw/text.js`), which omits the attribute
     * ENTIRELY rather than writing `class=""`. A bar number, a part label, a tuplet number,
     * an ending's number and a tempo's three parts all pass it; a lyric, a chord symbol and
     * an annotation do not, and their goldens carry the empty attribute.
     */
    noClass = false,
    /**
     * `Selectables.add`'s attributes, which `setAttributeOnElement` writes AFTER the
     * element exists — so they serialise LAST, past `data-name`, exactly as a notehead's
     * late `class` does (`draw/absolute.js:20-28`).
     */
    selectAttrs = "",
    /**
     * `stroke` is `"none"` on every text abcjs draws but one: `printSymbol`'s missing-glyph
     * marker sets `hash.attr.stroke = "#ff0000"` for `type: 'debugfont'`
     * (`draw/text.js:32`), whose font also carries the only `text-decoration` in the music
     * — see `PlacedText.debug`.
     */
    stroke = "none",
    decoration = "none",
  ): string =>
    `<text stroke="${stroke}" font-size="${size}" font-style="${italic ? "italic" : "normal"}" ` +
    `font-family="${fontFamily(face)}" font-weight="${bold ? "bold" : "normal"}" text-decoration="${decoration}" ` +
    `${noClass ? "" : `class="${klass}" `}text-anchor="${anchor}"${middle ? ' dominant-baseline="middle"' : ""}` +
    ` x="${x}" y="${y}"${name ? ` data-name="${name}"` : ""}${selectAttrs}>` +
    `<tspan x="${x}">${body}</tspan>` +
    extra.map((line) => `<tspan x="${x}" dy="1.2em">${line}</tspan>`).join("") +
    "</text>";

  /**
   * **`richTextLine` — one `<text>`, one `<tspan>` PER PHRASE** (`write/svg.js:242-269`).
   *
   * `renderText` returns early on `params.phrases` (`draw/text.js:7-10`), so none of the
   * rest of that function runs: no font size added to the baseline, no `roundNumber`, no
   * box, no `data-name`. The `class` is written UNCONDITIONALLY from `params.klass`, which
   * `richText` sets only when `add_classes` asked for one (`rich-text.js:24-25`) — so
   * without it `setAttribute("class", undefined)` serialises as the literal
   * `class="undefined"`. Reproduced, not corrected.
   *
   * A phrase attribute whose value is `''` is SKIPPED (`svg.js:255-257`).
   */
  const richTextLine = (
    phrases: NonNullable<PlacedText["phrases"]>,
    x: string,
    y: string,
    anchor: string,
    klass: string | undefined,
  ): string =>
    `<text stroke="none" class="${klass ?? "undefined"}" x="${x}" y="${y}" ` +
    `text-anchor="${anchor}" dominant-baseline="middle">` +
    phrases
      .map(
        (p) =>
          `<tspan font-family="${fontFamily(p.face)}" font-size="${num(p.size)}" ` +
          `font-weight="${p.bold ? "bold" : "normal"}" font-style="${p.italic ? "italic" : "normal"}" ` +
          `font-decoration="none">${escapeText(p.text)}</tspan>`,
      )
      .join("") +
    "</text>";

  /**
   * A top-text row's `data-name` → the class abcjs puts beside it, under `add_classes`.
   * Literal in `top-text.js` rather than run through `classes.generate`, so no line or
   * measure suffix joins it.
   */
  /**
   * abcjs's DEFAULT font face per `%%…font` type (`parse/abc_parse_directive.js:22-44`).
   *
   * The quotes are abcjs's own — it stores `"\"Times New Roman\""` and writes the face
   * straight into the attribute, where the serializer strips the inner quotes. `tripletfont`
   * is plain `Times` and NOT `Times New Roman`, which is a difference the goldens show.
   */

  const ABCJS_TEXT_CLASSES: Readonly<Record<string, string>> = {
    title: "abcjs-title",
    subtitle: "abcjs-text abcjs-subtitle",
    composer: "abcjs-composer",
    author: "abcjs-author",
    rhythm: "abcjs-rhythm",
    "part-order": "abcjs-part-order",
    header: "abcjs-header abcjs-meta-top",
  };

  /**
   * …**AND A ROW WHOSE CLASS IS GENERATED RATHER THAN LITERAL.** `FreeText` gives every row
   * `klass: 'defined-text'` (`elements/free-text.js:12, 29, 39`) and `renderText` runs
   * `classes.generate` on it, so a `%%text` or `%%center` row carries the LINE counter too —
   * `abcjs-defined-text abcjs-l2` on `center-text-classes`. The table above is literal
   * strings; this one has to be generated at the row's own line.
   */
  /**
   * ⚠️ **EVERY TEXT ROW'S CLASS IS GENERATED IN abcjs — the literal table above is only what
   * `generate` RETURNS while the counter is null.** `getFontAndAttr.calc` ends
   * `'class': this.classes.generate(klass)` whatever the klass is
   * (`helpers/get-font-and-attr.js:41`), and `getTextSize.calc` does the same for the
   * measurement's own attrs. A title, a composer, a `%%header` and a `part-order` row are
   * only ever drawn from `topText`, BEFORE the `tune.lines` loop, where `lineNumber` is still
   * `null` — so for those two readings coincide.
   *
   * **A SUBTITLE IS THE ONE THAT DOES NOT.** A `T:` with music before it is a nonMusic LINE
   * of its own, drawn inside the loop, and abcjs writes
   * `abcjs-text abcjs-subtitle abcjs-l2` there. Ours read the literal and dropped the
   * counter: `visual-mouse-click-01`, `visual-tablature-15` and
   * `text-udef-parts-overlays` tune 51.
   */
  const ABCJS_GENERATED_TEXT_CLASSES: Readonly<Record<string, string>> = {
    "free-text": "defined-text",
    subtitle: "text subtitle",
  };

  const ABCJS_STYLE =
    ".abcjs-dragging-in-progress text, .abcjs-dragging-in-progress tspan {-webkit-touch-callout: none; " +
    "-webkit-user-select: none; -khtml-user-select: none; -moz-user-select: none; -ms-user-select: none; " +
    "user-select: none;}";

  const attrIfAny = (cls: string): string => (cls ? ` class="${cls}"` : "");

  /** `setClass(params.elemset, "mark", "", "#00ff00")` — abcjs's own literal for `!mark!`. */
  const ABCJS_MARK_COLOUR = "#00ff00";

  /**
   * **A `%%…box` FONT DRAWS FOUR FILLED RULES ROUND ITS ROW.** `renderText` lays a rect that
   * `Svg.rect` writes as a PATH — "so that it can be hollow and the color changes with fill
   * instead of stroke" (`draw/text.js:78`, `svg.js:112-142`), and the doubled spaces in the
   * `d` are `lines.join(" ")` over four pieces that each already end with one.
   *
   * **THE TOP IS THE BASELINE LESS THE SIZE AND ONE PADDING** — abcjs writes
   * `rect.y = Math.round(y)` off the same `params.y` the baseline is built from
   * (`draw/text.js:29-30`, `:57`, `:78`) — so it is recovered from the drawn text rather
   * than carried, and a block's rect travels with its rows through every shift.
   */
  const boxRulesPath = (
    r: NonNullable<PlacedText["boxRect"]>,
    baseline: number,
    size: number,
    // The hook the rules wear. abcjs names them; core's own vocabulary classes them, which
    // is the only thing the two paths disagree about now — see the boxed-text site below.
    attr = ' data-name="box"',
  ): string => {
    /**
     * ⚠️ **MEASURED AND NOT YET PORTED: abcjs TAKES THIS OFF THE MEASURED HEIGHT.**
     *
     *     var deltaY = 0;
     *     if (params.centerVertically) deltaY = size.height - hash.font.padding;
     *     renderer.paper.rect({..., y: Math.round(y - deltaY), ...})
     *
     * (`draw/text.js:77-81`, over `var size = elem.getBBox()`.) This is a SIZE-based
     * approximation of that. It agrees on every box in the corpus except a
     * `centerVertically` one — the VOICE NAME: `%%voicefont Verdana 17 box` puts our rect
     * at y 296 against abcjs's 293, with the box's WIDTH and HEIGHT now exact (38 x 33
     * both sides), so only this offset is left. The measured height is recoverable here
     * as `r.height - 2 * padding`; what is not yet established is what the NON-centred
     * branch should be, since abcjs's `deltaY` is then 0 and this formula is evidently
     * reproducing something else that the rest of the corpus agrees with. Establish that
     * before changing it — every other box passes.
     */
    const y1 = Math.round(baseline - size * (1 + ABCJS_RATIO.fontBoxPadding));
    const [x1, x2, y2] = [r.x, r.x + r.width, y1 + r.height];
    const h = (yy: number): string =>
      `M ${x1} ${yy} l ${x2 - x1} 0 l 0 1  l ${x1 - x2} 0  z `;
    const v = (xx: number, from: number, to: number): string =>
      `M ${xx} ${from} l 0 ${to - from} l 1 0  l 0 ${from - to}  z `;
    // abcjs-debt: §3 — the doubled spaces are deliberate.
    const d = [h(y1), h(y2), v(x2, y1, y2), v(x1, y2, y1)].join(" ");
    return `<path d="${d}" stroke="none"${attr}></path>`;
  };

  /**
   * ⚠️ **A `<defs>` ID IS DOCUMENT-GLOBAL, SO IT MUST NOT BE `g0`.**
   *
   * `glyphDefs` is per render, so the ids restarted at `g0` for every SVG — and
   * `<use href="#g0">` resolves against the FIRST `#g0` in the DOCUMENT, not the one in
   * its own `<svg>`. Two extended renders on one page therefore draw each other's
   * glyphs: measured, `3 of 3` ids collided between two tunes, and a page of them showed
   * time-signature figures where noteheads belong.
   *
   * **NO GATE COULD SEE IT.** Every comparison in this repo renders ONE SVG and diffs it
   * against another engine's; a collision needs two in one document, which is a shape no
   * gate has. It took a human looking at three panes side by side.
   *
   * Only `abcjs-extended` is affected — strict emits no `<use>` at all (`abcjs-debt`: the
   * `<defs>`/`<use>` saving is an extended-only departure), so no byte golden moves.
   *
   * The counter is module-level and monotonic: unique across every render in a process,
   * which is what document-global means in a page that renders more than one tune.
   */
  const glyphDefs = new Map<GlyphName, string>();
  const defId = (name: GlyphName): string => {
    let id = glyphDefs.get(name);
    if (id === undefined) {
      // The PLACEHOLDER. Its document-unique form is stamped in at serialisation, once
      // every outline is known — see `stampDefIds`.
      id = `g${glyphDefs.size}`;
      glyphDefs.set(name, id);
    }
    return id;
  };
  /**
   * Rewrite the placeholder ids into document-unique ones. Done at the END because the
   * prefix is a hash of the OUTLINES, and the last of them is only known once the walk is.
   * Longest id first, so `g1` never eats the start of `g10`.
   */
  const stampDefIds = (markup: string): string => {
    if (glyphDefs.size === 0) return markup;
    // ⚠️ **THE OUTLINES ACTUALLY EMITTED, NOT BRAVURA'S.** This hashed `GLYPHS[n].path`,
    // which is the wrong string twice over: the `<defs>` hold whatever `outline()` resolved
    // — abcjs's shapes in both modes — and Bravura's copy of 89 of them is no longer shipped
    // at all, so the fallback silently hashed the glyph NAME instead. Hashing what is
    // written is what makes the id identify its own content, which is the point of it.
    const p = `a${outlineHash([...glyphDefs.keys()].map((n) => outline(n).path))}`;
    const ids = [...glyphDefs.values()].sort((x, y) => y.length - x.length);
    let out = markup;
    for (const id of ids) {
      out = out.split(`id="${id}"`).join(`id="${p}${id}"`);
      out = out.split(`href="#${id}"`).join(`href="#${p}${id}"`);
    }
    return out;
  };

  /**
   * One glyph, either as its own `<path>` or as a `<use>` of a shared definition.
   *
   * Both carry the same attributes, so the DOM a host sees is the same shape either way.
   * `<use>` takes x/y rather than a transform because a transform on `<use>` composes
   * with the referenced element's own coordinates, and these outlines are authored at
   * the origin — x/y says what is meant with less to get wrong. A scaled glyph keeps the
   * transform form, since `<use>` has no scale attribute.
   */
  const glyphMarkup = (
    name: GlyphName,
    x: number,
    y: number,
    scale: number | undefined,
    attributes: string,
    role?: string,
    dataName?: string,
    /**
     * `Selectables.add`'s attributes, or the slot they will be substituted into. Written
     * LAST because `setAttributeOnElement` runs after the element exists, like the
     * notehead's late `class`.
     */
    trailing = "",
    /** abcjs's `offset` for this glyph, where its producer holds one — see `drawPitch`. */
    drawPitch?: number,
    /** The pitch a CSS scale pivots about — see `PlacedGlyph.originPitch`. */
    originPitch?: number,
  ): string => {
    const ink = outline(name);
    /**
     * `getYCorr`, and it belongs HERE because abcjs applies it here and only here.
     *
     *     ycorr = glyphs.getYCorr(symbol);
     *     glyphs.printSymbol(x, renderer.calcY(offset + ycorr), symbol, …)
     *
     * (`draw/print-symbol.js:22`, `:33`.) A per-glyph alignment fix-up for abcjs's own
     * font, spent at DRAW time and never in a reserve — which is why the layout must not
     * carry it and why no extent gate could ever have seen it missing. Measured on one
     * control per glyph: ten of them, exact to the hundredth of a pixel, and the two
     * fermatas disagreeing by one pitch in OPPOSITE directions is what named it.
     *
     * Strict only, because the correction is a property of abcjs's outlines: Bravura's are
     * authored against one baseline and need none. The dynamics are the exception on both
     * counts — SMuFL precomposes `mf` where abcjs sets an `m` and an `f` side by side, so
     * there is no abcjs name to look up, and every letter abcjs spells the set out of
     * carries the same -4. A pitch is half a staff space, and y runs DOWN.
     */
    // A PITCH → A LENGTH, which is `spacesOfPitch` — written `0.5 *`, the same number only
    // while a staff space is the unit. `glyph-ycorr` and `above-lane-order` both caught it
    // under the flip, by 3.375px per pitch: exactly `3.875 - 0.5`.
    /**
     * ⚠️ **THE DYNAMIC'S DROP IS NOT STRICT-ONLY, AND THE NOTE ABOVE ALREADY SAID SO** —
     * "the dynamics are the exception on BOTH counts" — while the code kept it inside the
     * `strict` guard with everything else. So `abcjs-extended` placed every dynamic four
     * pitch high: measured on `!pppp!C !ffff!D !ppp!E !fff!F|`, strict draws them at
     * y 19.5, below the staff, and extended at 3.9 — ON the notes. 15.6px is 4 x 3.875,
     * the correction exactly.
     *
     * The rest of the table IS strict-only and stays so: those figures are a property of
     * abcjs's own outlines and Bravura's are authored against one baseline. The dynamic is
     * the exception because the four pitch is not an outline correction at all — it is
     * where abcjs PUTS the mark relative to its lane, and that is the same intent in
     * either font.
     */
    const ycorr = name.startsWith("dynamic")
      ? (ABCJS_YCORR.f ?? 0)
      : strict
        ? (ABCJS_YCORR[SMUFL_TO_ABCJS[name] ?? ""] ?? 0)
        : 0;
    /**
     * ⚠️ **AND WHERE THE PRODUCER HOLDS THE PITCH, THE CORRECTION JOINS IT THERE.** abcjs
     * draws at `renderer.calcY(offset + ycorr)` — one sum, one multiply
     * (`draw/print-symbol.js:21`, `:34`) — where subtracting the correction from the
     * finished y is `offset * STEP + ycorr * STEP`. The two agree on every tune in both
     * corpora and part by one ULP the moment the pitch has a long tail; see
     * `PlacedGlyph.drawPitch`, which is set on the dynamic alone for exactly that reason.
     */
    const corrected =
      drawPitch === undefined
        ? y - spacesOfPitch(ycorr)
        : -spacesOfPitch(drawPitch + ycorr);
    // ABCJS NEVER APPLIES A GLYPH'S SCALE AT DRAW TIME, and says so in its own source:
    // `printSymbol` takes `{scalex, scaley}` and passes NEITHER to `glyphs.printSymbol`,
    // under the comment "TODO-PER: what happened to scalex, and scaley? That might have
    // been a bug introduced in refactoring" (`draw/print-symbol.js:11`). So a grace
    // notehead, a grace flag and a clef's octave `8` all DRAW at full size while their
    // POSITIONS are computed from the scaled width — which is why the golden's grace path
    // is byte-identical to its main head's, 10px to the left.
    //
    // Reproducing the bug is the point: it is 1.99px on every graced note, which is
    // 0.4 of a notehead's ink centre, and it is `vree-grace-notes`' whole residual.
    // IN PIXEL MODE THE OUTLINE'S OWN SCALE CANCELS: abcjs's glyph paths are authored in
    // ITS pixels, and `ink.scale` is `1 / unitsPerSpace` — the conversion into staff
    // spaces. Multiply by the staff space again and it is 1, which is why abcjs writes no
    // `scale()` on a glyph at all.
    const total = (strict ? ink.scale : (scale ?? 1) * ink.scale) * PX;
    const scaled = total !== 1;
    const transform = `translate(${num(x * PX)},${num(corrected * PX + oy)})${scaled ? ` scale(${scaleNum(total)})` : ""}`;
    /**
     * **ABCJS WRITES NO `transform` ON A GLYPH EITHER — IT ADDS x AND y TO THE FIRST
     * `M`.** `Glyphs.printSymbol` clones the outline's command array, does
     * `pathArray[0][1] += x; pathArray[0][2] += y`, joins each command's parts with a
     * space and CONCATENATES the commands with nothing between them
     * (`creation/glyphs.js:132-142`) — which is why its `d` reads `M 20.67 88.4245c 0.24`
     * and why every coordinate after the first is untouched: they are all relative.
     *
     * The arithmetic is raw JS and so is the formatting: abcjs's own golden carries
     * `M 29.689999999999998 22.832000000000008` for a `clefs.G` at (20, 60.242). `num()`
     * would round it, so this does not use `num()`.
     *
     * AND THE NAME IS THE GLYPH'S OWN — `data-name="clefs.G"`, abcjs's key rather than
     * ours. `RelativeElement` defaults `this.name = this.c`, the symbol itself
     * (`relative-element.js:43-48`), and `printSymbol` passes it straight through.
     *
     * EXCEPT A NOTEHEAD, whose name abcjs overrides with the WRITTEN NOTE
     * (`create-note-head.js:34` — `name: pitchelem.name`). That arrives on the glyph as
     * `dataName`; see `writtenNote` in `layout.ts`.
     */
    if (abcjs && !scaled) {
      const head = /^M (-?[\d.]+) (-?[\d.]+)/.exec(ink.path);
      if (head?.[1] !== undefined && head[2] !== undefined) {
        const px = Number(head[1]) + x * PX;
        /**
         * **THE GLYPH'S OWN y IS ONE VALUE BEFORE THE OUTLINE SEES IT, AND THE BRACKETS
         * ARE THE WHOLE FINDING.** abcjs computes `renderer.calcY(offset + ycorr)` — one
         * number — and only then does `pathArray[0][2] += y`
         * (`draw/print-symbol.js:33`, `creation/glyphs.js:135`). Written flat as
         * `head + corrected * PX + oy` JS associates LEFT, so the outline's origin is
         * folded in before the staff's, and `-3.96 + -11.625 + 84.56` is `68.975` where
         * `-3.96 + (-11.625 + 84.56)` is `68.97500000000001` — which is what abcjs's own
         * golden carries for `accidentals.dblsharp` on `visual-transpose-03`.
         *
         * The x needs no bracket: `x * PX` is already the whole term abcjs adds.
         */
        const py = Number(head[2]) + (corrected * PX + oy);
        const named = dataName ?? SMUFL_TO_ABCJS[name] ?? name;
        /**
         * **A NOTEHEAD'S CLASS IS WRITTEN AFTER ITS `d`**, because it is not written with
         * the element at all. Inside an element group `printSymbol` passes ONLY
         * `data-name` and no `klass` (`draw/print-symbol.js:34-38`) — which is why a clef
         * glyph carries no class — and `drawAbsolute` comes back afterwards with
         * `el.setAttribute('class', 'abcjs-notehead')` for any symbol whose glyph name
         * contains `notehead`, appending `abcjs-chord-pos-N` to it the same way
         * (`draw/absolute.js:20-28`). A late `setAttribute` serialises LAST.
         */
        // BOTH classes `drawAbsolute` sets afterwards travel late — the notehead's and the
        // chord position's. A `flags.*` glyph carries neither, which is abcjs's own name
        // test rather than an omission here.
        const late =
          role === "notehead" ||
          role === "grace" ||
          attributes.includes("abcjs-chord-pos-")
            ? (/ class="[^"]*"/.exec(attributes)?.[0] ?? "")
            : "";
        /**
         * **A SCALED GLYPH IS TRANSFORM-SCALED, NOT DRAWN SMALL.** `drawRelativeElement`
         * ends with `if (params.scalex !== 1) scaleExistingElem(…)`, which sets
         * `transform="translate(X Y) scale(sx,sy) translate(-X -Y)"` on the element it
         * just made (6.7.1 `draw/relative.js:70-78`; 6.7.0 wrote the same pivot as a
         * CSS `style="transform:scale(…);transform-origin:…"`, the Safari-zoom fix being
         * 6.7.1's one behavioural change). That is the other half of the finding that
         * abcjs never applies a glyph's scale to its PATH: the outline really is
         * byte-identical to a full-size one, and the attribute shrinks it.
         *
         * The origin is `params.x` and `renderer.calcY(params.pitch)` — the RAW pitch,
         * before `getYCorr`, because `drawRelativeElement` computes that `y` at its top
         * and `printSymbol` applies the correction on its own. Raw JS number formatting
         * and raw `"-" + x` concatenation, so a negative origin would read `--`. And like
         * the notehead's class it is a late `setAttribute`, so it serialises AFTER the `d`.
         */
        // …**AND THE PIVOT IS THE DECLARED PITCH WHERE THE PRODUCER STATES ONE** —
        // `calcY(params.pitch)`, before `getYCorr`. See `PlacedGlyph.originPitch`.
        const originX = x * PX;
        const originY =
          originPitch === undefined ? y * PX + oy : -spacesOfPitch(originPitch) * PX + oy;
        const styleAttr =
          scale === undefined || scale === 1
            ? ""
            : ` transform="translate(${originX} ${originY}) scale(${scale},${scale})` +
              ` translate(-${originX} -${originY})"`;
        return (
          `<path${late ? attributes.replace(late, "") : attributes}${named ? ` data-name="${named}"` : ""} ` +
          `d="M ${px} ${py}${ink.path.slice(head[0].length)}"${styleAttr}${late}${trailing}></path>`
        );
      }
    }
    if (!optimize)
      return `<path${attributes}${trailing} transform="${transform}" d="${ink.path}"/>`;
    // A `<use>` takes a transform, so a scaled glyph dedupes like any other. It used to
    // fall back to an inline path when scaled, which was fine while only a stretched
    // brace was scaled — and stopped being fine the moment abcjs's outlines arrived,
    // since those are in ITS pixels and every one of them carries a scale.
    return scaled
      ? `<use${attributes}${trailing} href="#${defId(name)}" transform="${transform}"/>`
      : `<use${attributes}${trailing} href="#${defId(name)}" x="${num(x * PX)}" y="${num(corrected * PX + oy)}"/>`;
  };

  /**
   * Attributes for one drawn part. Core names by ELEMENT (`abcts-note` on everything a
   * note draws); abcjs names by PART and adds `data-name` hooks. Both are emitted from
   * the same role, so neither naming is the privileged one.
   */
  const attrs = (
    elementType: string,
    role: string | undefined,
    chordPos?: number,
  ): string => {
    if (!abcjs) return ` class="${prefix}-${elementType}"`;
    const base = role === undefined ? undefined : ABCJS_CLASSES[role];
    // abcjs APPENDS the chord position to whatever class the element already has, and sets
    // it ALONE when there is none: `klass = klass ? klass + ' abcjs-chord-pos-N' : 'abcjs-
    // chord-pos-N'` (`draw/absolute.js:23-28`). A chord's DOTS and ACCIDENTALS have no
    // class of their own and are still classed by it; a `flags.*` child is excluded by
    // name. Ours dropped it whenever there was no base class, which is every child but the
    // head.
    const pos =
      chordPos === undefined ? undefined : `abcjs-chord-pos-${chordPos}`;
    const cls =
      base !== undefined && pos !== undefined
        ? `${base} ${pos}`
        : (base ?? pos);
    const name = role === undefined ? undefined : ABCJS_DATA_NAMES[role];
    return `${cls ? ` class="${cls}"` : ""}${name ? ` data-name="${name}"` : ""}`;
  };

  /**
   * **ABCJS DRAWS IN ABSOLUTE PIXELS AND WE DRAW IN STAFF SPACES**, and the `viewBox` was
   * doing the conversion. It cannot: abcjs writes no `viewBox`, so byte parity needs the
   * pixels themselves.
   *
   * `PX` is the staff space in pixels and `OY` is the `viewBox`'s own min-y folded back in,
   * so a point that used to resolve through the view transform now arrives already
   * resolved. Applied by TRANSFORMING THE GEOMETRY on its way to the emitters rather than
   * by editing every `num()` — the same values reach the same string builders, which is why
   * every pixel gate in the repo stays green across this change.
   */
  // LAYOUT UNITS → OUTPUT PIXELS. The host's `staffSpace` is how many pixels it wants a
  // staff space to be, and a layout unit is `UNIT_PX` abcjs pixels of it — so compat's own
  // 7.75 resolves to EXACTLY 1 once the layout holds abcjs's pixels, and the emitter stops
  // multiplying at all.
  /**
   * LAYOUT UNITS → OUTPUT PIXELS, whatever the mode. The host's `staffSpace` is how many
   * pixels it wants a staff space to be and a layout unit is `UNIT_PX` abcjs pixels of
   * one, so compat's own 7.75 resolves to EXACTLY 1 once the layout holds abcjs's pixels.
   */
  const OUT = (scale * UNIT_PX) / STAFF_SPACE_PX;
  // The DRAWING is in output pixels under `abcjs` and in layout units under core, where a
  // `viewBox` does the conversion instead. The ROOT's size is `OUT` either way.
  const PX = abcjs ? OUT : 1;
  /**
   * **A STACKED TUNEBOOK IS ONE RENDERER DRAWING EVERY TUNE IN TURN.**
   * `engraveABC` resets ONCE and then runs `engraveTune` per tune, so `renderer.y` — and
   * with it every absolute coordinate — carries across (`engraver-controller.js:105-118`).
   * Each tune still opens with its own `moveY(padding.top)` and closes with the page's
   * `padding.bottom` only at the end, so tune k sits at `Σ(height − padding.bottom)` over
   * the tunes before it. Measured on `tunebook-3`: tune 0's staff at 77.2 and tune 1's at
   * 201.25, which is `139.052 − 15` exactly, and the whole markup of tune 0 appears
   * VERBATIM inside the stacked golden.
   *
   * `setPaperSize` runs per tune and the LAST call wins, which is why a stacked SVG takes
   * the last tune's width and the last tune's `aria-label` rather than the widest or the
   * first.
   */
  const docs: readonly Layout[] = Array.isArray(input)
    ? (input as readonly Layout[])
    : [input as Layout];
  const lastDoc = docs[docs.length - 1] as Layout;
  const parts: string[] = [];
  /** The y a coordinate is drawn against — reset per system, per staff and per tune. */
  let oy = 0;
  for (const doc of docs) {
    const OY = abcjs ? -doc.top : 0;
    /**
     * **A `<text>`'s x AND y ARE ROUNDED TO TWO DECIMALS IN ABCJS** — `hash.attr.x =
     * roundNumber(…)`, `hash.attr.y = roundNumber(…)` (`draw/text.js:63-64`), the same rule
     * its paths take. Core keeps the emission quantum, which is finer than a hundredth of a
     * STAFF SPACE and is what its baselines are recorded at.
     */
    const textNum = abcjs ? round2 : num;
    /**
     * **abcjs WRITES NO `transform` ANYWHERE** — its line group is a bare `<g>` and every
     * coordinate under it is already absolute. Ours nested a system translate inside a staff
     * translate, which is two more differences per line than the numbers themselves.
     *
     * `oy` is that nesting, flattened: the running origin in OUTPUT units, folded into every
     * coordinate on its way out. Zero in core mode, where the groups stay.
     */
    /**
     * The identity short-cut is `PX === 1 AND oy === 0`, not `PX === 1` alone.
     *
     * It was written when `PX === 1` meant CORE mode, where `oy` is zero by construction and
     * the groups carry the origin instead. Once the layout holds abcjs's own pixels, `PX` is
     * 1 in the abcjs path too — and there `oy` is the flattened origin and skipping it drops
     * the whole staff. It cost three byte-exact fixtures, whose top staff line came out at
     * `-15.85` where abcjs writes `22.21`: exactly the missing
     * `(system.originY + OY) + staff.originY`.
     */
    const moved = (): boolean => PX !== 1 || oy !== 0;
    /**
     * **A BRACE AND A BRACKET ARE ABCJS'S OWN ARITHMETIC**, not a glyph — `curvyPath` and
     * `straightPath` (`draw/brace.js:18-76`), absolute and with no transform. Every
     * coordinate is RAW: `sprintf`'s `%f` is `parseFloat`, so `132.87 + 110/3.14` prints as
     * `167.90184713375797`. Verified against a golden to the last digit.
     *
     * `STEP` is `spacing.STEP`, the pitch unit — `ENGRAVE.spacePerStep` here, which is
     * abcjs's 3.875 once the layout holds its pixels.
     */
    const connectorPath = (
      span: ConnectorSpan,
      yTop: number,
      yBottom: number,
    ): string => {
      const STEP = ENGRAVE.spacePerStep * PX;
      const xLeft = span.x * PX;
      const n = (v: number): string => String(v);
      if (span.kind === "brace") {
        const h = yBottom - yTop;
        const curve = (xC: readonly number[], yC: readonly number[]): string =>
          `M ${n(xLeft + (xC[0] ?? 0))} ${n(yTop + (yC[0] ?? 0))} ` +
          `C ${n(xLeft + (xC[1] ?? 0))} ${n(yTop + (yC[1] ?? 0))} ` +
          `${n(xLeft + (xC[2] ?? 0))} ${n(yTop + (yC[2] ?? 0))} ` +
          `${n(xLeft + (xC[3] ?? 0))} ${n(yTop + (yC[3] ?? 0))} ` +
          `C ${n(xLeft + (xC[4] ?? 0))} ${n(yTop + (yC[4] ?? 0))} ` +
          `${n(xLeft + (xC[5] ?? 0))} ${n(yTop + (yC[5] ?? 0))} ` +
          `${n(xLeft + (xC[6] ?? 0))} ${n(yTop + (yC[6] ?? 0))} z`;
        return (
          curve(
            [7.5, -8, 21, 0, 18.5, -10.5, 7.5],
            [0, h / 5.5, h / 3.14, h / 2, h / 2.93, h / 4.88, 0],
          ) +
          curve(
            [0, 17.5, -7.5, 6.6, -5, 20, 0],
            [h / 2, h / 1.46, h / 1.22, h, h / 1.19, h / 1.42, h / 2],
          )
        );
      }
      const x = xLeft + STEP;
      const w = STEP * 0.75;
      const overlap = STEP * 0.75;
      const h = yBottom - yTop;
      const wCurve = STEP * 2;
      const hCurve = STEP;
      return (
        `M ${n(x)} ${n(yTop - overlap)} l 0 ${n(h + overlap * 2)} l ${n(w)} 0 l 0 ${n(-(h + overlap * 2))} z` +
        `M ${n(x + w)} ${n(yTop - overlap)} q ${n(wCurve * 0.6)} ${n(hCurve * 0.2)} ${n(wCurve)} ${n(-hCurve)} ` +
        `q ${n(-wCurve * 0.1)} ${n(hCurve * 0.3)} ${n(-wCurve)} ${n(hCurve + STEP)} z` +
        `M ${n(x + w)} ${n(yTop + overlap + h)} q ${n(wCurve * 0.6)} ${n(-hCurve * 0.2)} ${n(wCurve)} ${n(hCurve)} ` +
        `q ${n(-wCurve * 0.1)} ${n(-hCurve * 0.3)} ${n(-wCurve)} ${n(-hCurve - STEP)} z`
      );
    };
    /** One placed line in output units. */
    const TL = (l: PlacedLine): PlacedLine =>
      !moved()
        ? l
        : {
            ...l,
            x1: l.x1 * PX,
            x2: l.x2 * PX,
            // …and the anchor takes the same scale — see `PlacedLine.anchorX`.
            ...(l.anchorX === undefined ? {} : { anchorX: l.anchorX * PX }),
            // …unless the line carries an ABSOLUTE end — see `PlacedLine.absY1`.
            y1: l.absY1 ?? l.y1 * PX + oy,
            y2: l.absY2 ?? l.y2 * PX + oy,
            thickness: l.thickness * PX,
          };
    /**
     * **A BEAM IS A `<path>`, AND ONE PATH HOLDS EVERY BEAM OF ITS GROUP.** `drawBeam`
     * concatenates each beam's four corners into a single `d` and writes one element
     * (`draw/beam.js:7-44`), so a sixteenth run is ONE path with two subpaths — and a GRACE
     * group goes through the same routine, where ours wrote a `<polygon>` per beam.
     *
     * The separators are abcjs's own and they are IRREGULAR — a space before the first and
     * third `L` and none before the second:
     *
     *     "M" + sx + " " + sy + " L" + ex + " " + ey + "L" + ex + " " + ey2 + " L" + sx + " " + sy2 + "z"
     *
     * The second edge is the first plus `dy`, the beam's thickness, which is why the corners
     * run start-top → end-top → end-bottom → start-bottom.
     */
    const beamPath = (members: readonly PlacedLine[]): string =>
      members
        .map((b) => {
          const t = TL(b);
          // …and the SECOND edge is rounded off the ALREADY-ROUNDED first, because abcjs
          // computes `startY2 = roundNumber(startY + dy)` from a `startY` that has been
          // through `roundNumber` itself (`draw/beam.js:37-42`).
          const r2 = (n: number): number => Number.parseFloat(n.toFixed(2));
          // `dy` is SIGNED — `+STEP` for stems up, `-STEP` for stems down — so the path opens
          // on the TOP edge of an up-stem beam and the BOTTOM edge of a down-stem one. See
          // `PlacedLine.stemsUp`.
          const dy = (b.stemsUp === false ? -1 : 1) * t.thickness;
          // …and a line that already holds the EDGE takes no shift at all — see `edgeY`.
          const half =
            b.edgeY === true
              ? 0
              : (b.stemsUp === false ? 1 : -1) * (t.thickness / 2);
          const seg = (
            x1: number,
            y1: number,
            x2: number,
            y2: number,
          ): string => {
            const [sx, ex] = [r2(x1), r2(x2)];
            const [sy, ey] = [r2(y1 + half), r2(y2 + half)];
            const [sy2, ey2] = [r2(sy + dy), r2(ey + dy)];
            return `M${sx} ${sy} L${ex} ${ey}L${ex} ${ey2} L${sx} ${sy2}z`;
          };
          /**
           * **A BEAM BROKEN BY `!beambr1!` IS DRAWN FROM A LIST OF x PAIRS**, each pair's y
           * interpolated along the WHOLE beam's slope — `getSlope(startX, startY, endX, endY)`
           * once, then `getY(startX, startY, slope, x)` per end (`draw/beam.js:11-20`). So
           * every segment lies on one line however the pairs are ordered, and abcjs's first
           * pair runs BACKWARDS. See `PlacedLine.split`.
           */
          if (b.split !== undefined) {
            const span = t.x2 - t.x1;
            const slope = span === 0 ? 0 : (t.y2 - t.y1) / span;
            const yAt = (x: number): number => t.y1 + slope * (x - t.x1);
            let out = "";
            for (let i = 0; i + 1 < b.split.length; i += 2) {
              const [a, c] = [
                (b.split[i] ?? 0) * PX,
                (b.split[i + 1] ?? 0) * PX,
              ];
              out += seg(a, yAt(a), c, yAt(c));
            }
            return out;
          }
          return seg(t.x1, t.y1, t.x2, t.y2);
        })
        .join("");

    const TC = (c: PlacedCurve): PlacedCurve =>
      !moved()
        ? c
        : {
            ...c,
            x1: c.x1 * PX,
            x2: c.x2 * PX,
            y1: c.y1 * PX + oy,
            y2: c.y2 * PX + oy,
            bulge: c.bulge * PX,
            midThickness: c.midThickness * PX,
          };

    /** abcjs's running counters. Inert unless `add_classes` asked for the markup. */
    const classes = new Classes(options.addClasses === true);
    /** A row whose class abcjs GENERATES at the row's own line, or `undefined` if it states one. */
    const generatedTextClass = (name: string): string | undefined => {
      const k = ABCJS_GENERATED_TEXT_CLASSES[name];
      return k === undefined ? undefined : classes.generate(k);
    };
    /** abcjs's `Selectables.elements.length` — one counter for the whole drawing. */
    let selectableIndex = 0;
    /**
     * `Selectables.add` — records the entry and RETURNS THE INDEX, so it reads inline where
     * the attribute is written and cannot drift from it. With no sink it is the identity.
     */
    /**
     * `Selectables.canSelect` over OUR element types — abcjs tests the abcelem's
     * `el_type`, and a REST is a note element to it, which is why the default admits both
     * and nothing else (`draw/selectables.js:31-45`).
     */
    const canSelectHere = (type: string): boolean => {
      const elType = ABCJS_EL_TYPES[type] ?? type;
      const types = options.selectTypes;
      if (types === false) return false;
      if (types === true) return true;
      if (types === undefined)
        return elType === "note" || elType === "tabNumber";
      return types.includes(elType);
    };
    /** `Selectables.add`'s two attribute shapes. */
    const selectableAttrs = (index: number): string =>
      options.selectTypes === undefined
        ? ` selectable="false" data-index="${index}"`
        : ` selectable="true" tabindex="0" data-index="${index}"`;
    /**
     * The staff being drawn, for `SelectableRecord.staffPos`. A mutable cursor rather than
     * a threaded argument because that is what `renderer.y` is in abcjs — and because the
     * one consumer, `record`, is called from inside the same staff loop that sets it.
     */
    let staffPosHere: SelectableRecord["staffPos"];
    const record = (
      index: number,
      kind: SelectableRecord["kind"],
      element?: LayoutElement,
    ): number => {
      options.selectables?.push(
        element === undefined
          ? { index, kind }
          : // ⚠️ **ONLY AN `"element"` RECORD GETS ONE** — see `SelectableRecord.staffPos`.
            { index, kind, element, ...(staffPosHere === undefined ? {} : { staffPos: staffPosHere }) },
      );
      return index;
    };
    /**
     * **AN ELEMENT THAT DREW NOTHING WAS NEVER SELECTABLE** — `Svg.closeGroup` removes any
     * `<g>` with no children, "because all the elements were invisible"
     * (`write/svg.js:364-372`), and `Selectables.add` runs on the group abcjs KEEPS. So
     * the index goes back and the record with it.
     *
     * ⚠️ **MEASURED 2026-09-09**: `abcts-endings` tune 3 — `C2|["first"] D2:|`, whose
     * ending label is its own barline — has two bar elements with no glyph, no line and no
     * text. Both took an index, neither drew, and every selectable after them was numbered
     * one high. NINE fixtures of the corpus differ on it, and no gate rendered with
     * `selectTypes` on until one was built for this.
     */
    const unrecord = (): void => {
      selectableIndex -= 1;
      options.selectables?.pop();
    };
    /**
     * **`nonMusic`'s `wrapSvgEl`, FOR A ROW THAT CARRIES AN `absElemType`.**
     * `{el_type, name, startChar, endChar, text}` (`draw/non-music.js:24-30`, `:38-45`),
     * and `canSelect` reads `el_type` — so with abcjs's DEFAULT `selectTypes` a title is
     * neither selectable nor counted, which is why 544 byte-exact `data-index` rows do
     * not move when these land.
     *
     * Returns the attributes to write, `""` when the row is not selectable at all.
     */
    const recordWrapped = (
      kind: SelectableRecord["kind"],
      abcelem: Readonly<Record<string, string | number>>,
      extra?: Pick<SelectableRecord, "anchors" | "xy">,
    ): string => {
      if (!canSelectHere(String(abcelem.el_type))) return "";
      const index = selectableIndex++;
      options.selectables?.push({ index, kind, abcelem, ...extra });
      return selectableAttrs(index);
    };
    const recordText = (
      t: PlacedText,
      xy?: { x: string; y: string },
    ): string => {
      const sel = t.selectable;
      /**
       * A RICH ROW IS NOT SELECTABLE — `richText`'s array branch pushes its phrases with
       * no `absElemType` (`rich-text.js:18-28`).
       *
       * ⚠️ **BUT ITS GROUP STILL IS.** An `endGroup` record belongs to the `<g>`, not to
       * the row it was stamped on (`draw/non-music.js:38-45`), so a `W:` block whose LAST
       * line changed font mid-line lost the whole block's selectable — measured 2026-09-09
       * on `abcjs-visual-misc-07-title-1bold-0-100-reg-the`, whose verse is one rich row.
       */
      if (sel === undefined || (t.phrases !== undefined && sel.onGroupClose !== true))
        return "";
      return recordWrapped(
        "text",
        {
          el_type: sel.elType,
          ...(t.dataName === undefined ? {} : { name: t.dataName }),
          ...(sel.startChar === undefined ? {} : { startChar: sel.startChar }),
          ...(sel.endChar === undefined ? {} : { endChar: sel.endChar }),
          text: sel.text ?? t.text,
        },
        // A BOXED row and a closed GROUP carry neither attribute — abcjs's own golden has
        // `partOrder`, the brace and the `W:` block with `data-index` alone.
        xy === undefined ? {} : { xy },
      );
    };

    /**
     * A TUNE WITH NO MUSIC still writes its title, in the same `abcjs-meta-top` group a
     * tune with a staff writes it in — `draw()` runs `nonMusic(topText)` before it looks at
     * a line at all (`draw/draw.js:12-17`). `doc.topText` is set only in that case; see
     * `layout.ts`.
     */
    if (abcjs && doc.topText !== undefined && doc.topText.length > 0) {
      oy = OY * PX;
      const block = doc.topText.map((t) =>
        abcjsText(
          round2(t.x * PX),
          round2(t.y * PX + oy),
          num(t.size * PX),
          "Times New Roman",
          t.italic === true,
          t.bold === true,
          t.anchor ?? "start",
          t.dataName ?? "",
          escapeText(t.text),
          options.addClasses === true && t.dataName !== undefined
            ? // …**AND THE BOTTOM BLOCK'S CLASS IS PER FIELD, NOT PER DRAWN NAME** — both
              // `N:` and `H:` draw as `data-name="description"` and carry
              // `abcjs-extra-text abcjs-notes` / `…-history` (`bottom-text.js:24-45, 67-79`),
              // which is what `PlacedText.groupClass` holds for those rows.
              (t.groupClass ??
                generatedTextClass(t.dataName) ??
                ABCJS_TEXT_CLASSES[t.dataName] ??
                "")
            : "",
          [],
          false,
          false,
          recordText(t, {
            x: round2(t.x * PX),
            y: round2(t.y * PX + oy),
          }),
        ),
      );
      parts.push(
        `<g${options.addClasses === true ? ' class="abcjs-meta-top"' : ""}>${block.join("")}</g>`,
      );
    }

    for (const [systemIndex, system] of doc.systems.entries()) {
      // The system's own origin, flattened into every coordinate under it.
      // **THE PAGE'S CURSOR, NOT A SUM OF OFFSETS** — see `LayoutStaff.absoluteY`.
      if (abcjs) oy = (system.absoluteY ?? system.originY + OY) * PX;
      // `drawStaffGroup`'s `startY`, taken ONCE per group and shared by every staff in it
      // — see `SelectableRecord.staffPos`. Computed whatever the mode, because the record
      // is pushed whatever the mode.
      const systemTopPx = (system.absoluteY ?? system.originY + OY) * PX;
      /**
       * **THE TOP TEXT COMES FIRST IN ABCJS'S BODY**, before any staff and before the braces
       * — `nonMusic()` runs the whole header block and only then does `drawStaffGroup` start
       * (`draw/draw.js`). Ours hung the block on the first staff, so a brace was written
       * ahead of the title on every grand-staff fixture.
       *
       * IT IS ITS OWN GROUP, AND A SIBLING OF THE LINE'S — `draw.js:12-17` opens a group
       * (`abcjs-meta-top` under `add_classes`, bare without), runs `nonMusic`, and CLOSES it
       * before the first staff-wrapper. Ours wrapped the whole drawing in one plain `<g>`
       * instead and never closed it, so every fixture carried one `<g>` too many and a
       * titled one had its text inside the wrapper rather than beside it.
       *
       * **AND AN EMPTY GROUP IS DELETED.** `Svg.closeGroup` removes a group whose children
       * are none — "all the elements were invisible" (`svg.js:364-372`) — which is why a
       * titleless tune's first child is the staff-wrapper and not an empty `<g></g>`.
       */
      if (abcjs) {
        /**
         * **THE TOP BLOCK IS NOT ONE GROUP — `abcjs-meta-top` CLOSES BEFORE THE FIRST
         * `%%text`.** `draw()` opens the meta-top group, runs `nonMusic(topText)`, closes it,
         * spends `spacing.music`, and only then walks `tune.lines`, opening ONE
         * `<g class="abcjs-non-music">` per nonMusic line (`draw/draw.js:12-58`). Measured on
         * a control with two `%%text` directives: two sibling groups, and the staff after
         * them is `abcjs-l2` because each ran `classes.incrLine()`.
         *
         * `nonMusicIndex` says which line a row came from; the rows with none are the title's
         * and stay in meta-top.
         */
        /**
         * ⚠️ **`s` IS A THUNK AND NOT A STRING, BECAUSE A SEPARATOR'S CLASS IS GENERATED AT
         * ITS OWN LINE.** `drawSeparator` writes
         * `'class': classes.generate('defined-text')` (`draw/separator.js:13`), so the rule
         * carries the LINE counter exactly as a `%%text` row does — and this list is built
         * BEFORE the group loop that advances the counter, where a text row's `renderRow`
         * runs inside it. Built eagerly the rule read `abcjs-defined-text` with no `abcjs-lN`
         * at all: `visual-mouse-click-01` and `visual-tablature-15`, byte 2825.
         */
        const block: {
          t?: PlacedText;
          s?: () => string;
          nonMusicIndex: number | undefined;
        }[] = [];
        const first = system.staves[0];
        if (first !== undefined) {
          oy = abcjs
            ? first.absoluteY * PX
            : (system.originY + OY) * PX + first.originY * PX;
          for (const el of first.elements) {
            if (el.blockHeight === undefined) continue;
            for (const t of el.texts)
              block.push({ t, nonMusicIndex: t.nonMusicIndex });
            for (const line of el.lines) {
              const t = TL(line);
              // **THE PAGE'S OWN y WHERE THERE IS ONE**, exactly as the block's texts take
              // `pageY` — and in the ROW it belongs to, so `nonMusic` draws it in its turn
              // rather than dropping every rule into `meta-top`. See `PlacedLine.pageY`.
              const ly = line.pageY === undefined ? t.y1 : line.pageY * PX;
              block.push({
                nonMusicIndex: line.nonMusicIndex,
                s: () =>
                  line.role === "separator"
                    ? separatorPath(
                        t.x1,
                        ly,
                        t.x2,
                        classes.generate("defined-text"),
                      )
                    : lineToRect(t, attrs(el.type, line.role), abcjs),
              });
            }
          }
        }
        // Rendered INSIDE the group loop, because a nonMusic row's class carries the LINE
        // counter and that counter advances group by group.
        /**
         * **A `%%…box` FONT DRAWS FOUR FILLED RULES ROUND ITS ROW, INSIDE A GROUP.**
         * `renderText` opens `<g fill data-name>`, DELETES the row's class, and after the
         * text lays a rect that `Svg.rect` writes as a PATH — "so that it can be hollow and
         * the color changes with fill instead of stroke" (`draw/text.js:48-81`,
         * `svg.js:112-142`). The double spaces in the `d` are `constructHLine`'s own.
         */
        // …and the SELECTABLE with it: a boxed row's attributes belong on the group the
        // rect and the text share, so the inner text must not claim a second index.
        const stripBox = (t: PlacedText): PlacedText => {
          const { boxRect: _drop, selectable: _sel, ...rest } = t;
          return { ...rest, noClass: true };
        };
        const boxPath = (
          t: PlacedText,
          r: NonNullable<PlacedText["boxRect"]>,
        ): string =>
          boxRulesPath(
            r,
            t.pageY === undefined ? t.y * PX + oy : t.pageY * PX,
            t.size * PX,
          );
        /**
         * ⚠️ **AND A ROW WITH AN EMPTY STRING IS PUBLISHED AND NEVER DRAWN.** `nonMusic`'s
         * arm is `else if (row.text || row.phrases)` (`draw/non-music.js:12`) — a JS
         * FALSY test — so an empty `%%center` puts a `{left, text: "", …}` row on
         * `abcLine.nonMusic` and reaches no `renderText` at all, falling past every
         * remaining arm to nothing. Ours drew `<text></text>`, which `svg-bytes` caught
         * the moment the row started being published.
         */
        /**
         * ⚠️ **AND A ROW WITH AN EMPTY STRING IS PUBLISHED AND NEVER DRAWN.** `nonMusic`'s
         * arm is `else if (row.text || row.phrases)` (`draw/non-music.js:12`) — a JS FALSY
         * test — so an empty `%%center` puts a `{left, text: "", …}` row on
         * `abcLine.nonMusic` and reaches no `renderText` at all, falling past every
         * remaining arm to nothing. Ours drew `<text></text>`, which `svg-bytes` caught the
         * moment the row started being published.
         */
        const renderRow = (b: { t?: PlacedText; s?: () => string }): string =>
          b.s !== undefined || b.t === undefined
            ? (b.s?.() ?? "")
            : b.t.phrases === undefined && b.t.text === ""
              ? ""
              : b.t.phrases !== undefined
              ? richTextLine(
                  b.t.phrases,
                  raw(b.t.x * PX),
                  raw(
                    b.t.pageY === undefined ? b.t.y * PX + oy : b.t.pageY * PX,
                  ),
                  b.t.anchor ?? "start",
                  // ⚠️ **AND A ROW WITH NO ENTRY IN THE TABLE PASSES `undefined`, NOT `""`.**
                  // `richText` sets the row's class only `if (klass)` — a falsy one leaves
                  // it UNSET (`elements/rich-text.js:22-23`) — and `openGroup` then writes
                  // `setAttribute('class', undefined)`, which serialises as the literal
                  // `class="undefined"`. `richTextLine` already emits that; coercing to `""`
                  // here turned it back into an empty class under `add_classes` alone,
                  // which is why the baseline row never saw it.
                  options.addClasses === true && b.t.dataName !== undefined
                    ? ABCJS_TEXT_CLASSES[b.t.dataName]
                    : undefined,
                )
              : b.t.boxRect !== undefined
                ? // **THE SELECT ATTRIBUTES GO ON WHATEVER `renderText` RETURNED** — the
                  // GROUP for a boxed row, which is why `partOrder`'s golden entry carries
                  // no `x` at all where every other text row does (`draw/text.js:48-81`).
                  // **AND A BOXED ROW'S GROUP CARRIES THE CLASS**, because `renderText`
                  // DELETES it from the text and opens a group for it
                  // (`draw/text.js:48-81`) — `openGroup` writes `class` before `fill`, so
                  // `partOrder` reads `<g class="abcjs-part-order" fill="currentColor" …>`.
                  // ⚠️ **AND IT IS THE GENERATED ONE WHERE THERE IS ONE.** This read the
                  // literal table only, which has no `free-text` entry at all, so a boxed
                  // `%%text` row's group went out with NO class where abcjs writes
                  // `abcjs-defined-text abcjs-l2` — `visual-options-01-fonts`'s
                  // `%%historyfont … box`. Same precedence as the unboxed row one screen down.
                  `<g${
                    options.addClasses === true && b.t.dataName !== undefined
                      ? attrIfAny(
                          generatedTextClass(b.t.dataName) ??
                            ABCJS_TEXT_CLASSES[b.t.dataName] ??
                            "",
                        )
                      : ""
                  } fill="currentColor" data-name="${b.t.dataName ?? ""}"${recordText(b.t)}>` +
                  `${renderRow({ t: stripBox(b.t) })}` +
                  `${boxPath(b.t, b.t.boxRect)}</g>`
                : abcjsText(
                    round2(b.t.x * PX),
                    // **THE PAGE'S OWN y WHERE THERE IS ONE** — see `PlacedText.pageY`. abcjs
                    // walks ONE cursor from `padding.top` and writes `renderer.y + font.size`;
                    // reaching the same point through the staff's frame is the same three
                    // terms in a different order, and a different double.
                    round2(
                      b.t.pageY === undefined
                        ? b.t.y * PX + oy
                        : b.t.pageY * PX,
                    ),
                    num(b.t.size * PX),
                    // …AND THE FACE A `%%<type>font` NAMES. Hard-coded here, so
                    // `%%titlefont cursive 23` drew in the default — the same half-realization
                    // `%%vocalfont` and the voice name each had.
                    b.t.face ?? "Times New Roman",
                    b.t.italic === true,
                    b.t.bold === true,
                    b.t.anchor ?? "start",
                    // abcjs names EVERY top-text row — `title`, `subtitle`, `composer`,
                    // `free-text` — from the `name` its `addTextIf`/`richText` call passes.
                    // This read a `text` key that was never in the table, so it was always ''.
                    b.t.dataName ?? "",
                    escapeText(b.t.text),
                    // A nonMusic ROW IS NOT A TOP-TEXT ROW: `renderText` classes it
                    // `classes.generate('defined-text')`, which carries the LINE number
                    // (`draw/text.js:36`), where a title's class is a flat literal from the table.
                    options.addClasses !== true
                      ? ""
                      : b.t.nonMusicIndex !== undefined
                        ? // EACH ROW CARRIES ITS OWN `klass` — `nonMusic` passes `row.klass` to
                          // `renderText` and `getFontAndAttr` runs `classes.generate` on it, so a
                          // `Subtitle` row is `text subtitle` where a `FreeText` row is
                          // `defined-text` (`subtitle.js:7`, `free-text.js:11`).
                          classes.generate(
                            b.t.dataName === "subtitle"
                              ? "text subtitle"
                              : "defined-text",
                          )
                        : b.t.dataName !== undefined
                          ? (generatedTextClass(b.t.dataName) ??
                            ABCJS_TEXT_CLASSES[b.t.dataName] ??
                            "")
                          : "",
                    (b.t.extraLines ?? []).map(escapeText),
                    b.t.middleBaseline === true,
                    // A BOXED row's class is DELETED, not emptied (`draw/text.js:58`).
                    b.t.noClass === true,
                    recordText(b.t, {
                      x: round2(b.t.x * PX),
                      y: round2(
                        b.t.pageY === undefined
                          ? b.t.y * PX + oy
                          : b.t.pageY * PX,
                      ),
                    }),
                  );
        // …and under `add_classes` the group is named: `abcjs-meta-top` for the tune's own
        // header block, `abcjs-non-music` for a nonMusic line (`draw/draw.js:11-12`, `:55`).
        // An EMPTY group is DELETED (`svg.js:364-372`), which is what the length tests are.
        const klassOf = (nonMusic: boolean): string =>
          options.addClasses === true
            ? ` class="${!nonMusic && systemIndex === 0 ? "abcjs-meta-top" : "abcjs-non-music"}"`
            : "";
        /**
         * ⚠️ **THE META BLOCK IS WRITTEN BEFORE THE COUNTER MOVES AT ALL, AND THAT ORDER IS
         * LOAD-BEARING.** `draw()` runs `nonMusic(topText)` and closes its group BEFORE the
         * `tune.lines` loop starts (`draw/draw.js:12-18`), so every row of it is generated
         * with `lineNumber` still `null` and carries no `abcjs-lN` — which is why the title's
         * class reads as a literal. Written after the leading-subtitle advances it would take
         * an `abcjs-l0` abcjs never writes; the two only looked equivalent while these classes
         * were literal strings rather than generated ones.
         */
        const meta = block.filter((b) => b.nonMusicIndex === undefined);
        if (meta.length > 0)
          parts.push(`<g${klassOf(false)}>${meta.map(renderRow).join("")}</g>`);
        // **AND A SUBTITLE LINE DRAWS NOTHING AND STILL COUNTS** — see
        // `RenderDoc.blankLeadingLines`.
        if (systemIndex === 0)
          for (let i = 0; i < (doc.blankLeadingLines ?? 0); i += 1)
            classes.incrLine();
        /**
         * ⚠️ **ONE LINE PER *BLOCK*, NOT PER BLOCK THAT DREW SOMETHING.** This walked the
         * distinct `nonMusicIndex` values among the ROWS it was handed, which silently skips
         * every block that paints nothing — a bare `%%text`, a bare `%%center`, the empty
         * nonMusic line a directive such as `%%bagpipes` leaves behind. abcjs runs
         * `classes.incrLine()` at the HEAD of each `tune.lines` iteration and only then asks
         * what the line is (`draw/draw.js:29-31`), so those advance the counter exactly like
         * a row of text.
         *
         * `LayoutSystem.nonMusicLines` is that count, carried rather than re-derived, because
         * a row that paints nothing leaves the emitter nothing to count. **Measured: six of
         * `zzopts`'s sixteen `add_classes` rows, every one of them a staff wrapper or a text
         * row an `abcjs-lN` short** — `Text Empty`, `Text Space`, `Center Empty`, and
         * `Text Empty Twice`, which is two short.
         *
         * ⚠️ **AND THE EMPTY GROUP MUST STILL NOT BE WRITTEN.** abcjs opens one for a
         * nonMusic line and `closeGroup` deletes it when nothing drew (`svg.js:364-372`), so
         * the counter advances and the markup does not.
         */
        const lineCount = Math.max(
          system.nonMusicLines ?? 0,
          ...block.map((b) => (b.nonMusicIndex === undefined ? 0 : b.nonMusicIndex + 1)),
        );
        for (let i = 0; i < lineCount; i += 1) {
          // BEFORE the group, not after it: `draw()` runs `classes.incrLine()` at the head of
          // every line it walks (`draw/draw.js:30-31`), so the FIRST `%%text` is `abcjs-l0`.
          classes.incrLine();
          const rows = block.filter((b) => b.nonMusicIndex === i);
          /**
           * …**AND A LINE WHOSE ROWS ALL DRAW NOTHING GETS NO GROUP EITHER.** The `<g>` is
           * OURS — abcjs's `nonMusic` opens none and the markup comes from `renderText`
           * itself — so a row that fails its falsy test (`draw/non-music.js:12`, an empty
           * `%%center`) left us an empty `<g></g>` abcjs has not got. Keyed on the drawn
           * STRING rather than on the row count, which is the thing that can be empty.
           */
          const drawn = rows.map(renderRow).join("");
          if (drawn !== "") parts.push(`<g${klassOf(true)}>${drawn}</g>`);
        }
      }

      // `abcjs-staff-wrapper abcjs-l{n}` wraps a whole music LINE (`draw/draw.js:40-42`),
      // and it is the outermost thing in abcjs's output — our very first contract row
      // differed on depth because it was missing.
      if (abcjs) classes.incrLine();
      // Each system is laid out in its own space and placed by translation, so nothing
      // inside it depends on how many systems precede it. Staves nest the same way, one
      // per voice, because a staff step means a different pitch under a different clef.
      parts.push(
        `<g${abcjs ? attrIfAny(classes.generate("staff-wrapper")) : ` class="${prefix}-system"`}` +
          `${abcjs ? "" : ` transform="translate(0,${num((system.originY + OY) * PX)})"`}>`,
      );
      // Braces and brackets first: they belong to the SYSTEM, joining staves rather than
      // sitting on one, and they are drawn at the left edge outside the music area.
      // A BRACKET'S STEM. abcjs classes it `abcjs-bracket` and names it `bracket`
      // (`draw/brace.js`, via `classes.generate`), and we emitted neither — so no comparison
      // could reach a bracket at all. Finding 92: the representation was missing a HANDLE.
      if (!abcjs)
        for (const line of system.connectorLines) {
          parts.push(lineToRect(TL(line), ` class="${prefix}-staff"`, abcjs));
        }
      // Under `abcjs` a connector is `curvyPath`/`straightPath` arithmetic drawn with its own
      // staff's lines — see `connectorPath` and the staff loop below.
      if (!abcjs)
        for (const g of system.connectorGlyphs) {
          // A brace stretches VERTICALLY to span its staves — `scale(1,n)`, not a uniform
          // scale — so it cannot share a definition with an unstretched one and stays a path.
          const scale =
            g.scale === undefined || g.scale === 1
              ? ""
              : ` scale(1,${num(g.scale)})`;
          // …and the same handle for the glyphs. abcjs draws a brace and a bracket as ONE path
          // each, so a `brace` name covers the whole shape and `bracket` covers its two arms.
          const named = g.name === "brace" ? "brace" : "bracket";
          const attr = ` class="${prefix}-staff"`;
          parts.push(
            scale === ""
              ? glyphMarkup(g.name, g.x, g.y, undefined, attr)
              : `<path${attr} transform="translate(${num(g.x * PX)},${num(g.y * PX + oy)})${scale}" d="${outline(g.name).path}"/>`,
          );
        }
      for (const [staffIndex, staff] of system.staves.entries()) {
        /** Connectors that START on this staff — written after its lines. */
        let connectorHere: readonly ConnectorSpan[] = [];
        /**
         * **EVERY BARLINE OF A JOINED STAFF RUNS UP TO THE STAFF ABOVE IT.**
         * `drawStaffGroup` sets `bartop = renderer.calcY(2)` after each voice — "this
         * connects the bar lines between two different staves" — and `relative.js`'s
         * `case "bar"` draws to it instead of its own `pitch2`, which is always 10
         * (`draw/staff-group.js:129-133`, `draw/relative.js:61`,
         * `abstract-engraver.js:992-1024`).
         *
         * **MEASURED ON A LADDER, because the source reads otherwise.** `drawVoice` spends
         * `bartop` on `params.barto || i === params.children.length - 1`, and `barto` comes
         * from a `|` in `%%score` while the voice's children — dumped from abcjs — are
         * `[staff-extra clef, bar, note]`, so neither clause should fire. Yet `%%staves
         * {RH LH}` and `%%staves {RH|LH}` draw IDENTICAL output and EVERY bar of the lower
         * staff spans, not just its last. So the rule is GROUP MEMBERSHIP, and the `|` makes
         * no difference at all. Two runs settled what three source reads could not.
         */
        /**
         * **A DUPLICATE VOICE'S BAR, METER, CLEF AND KEY ARE INVISIBLE.** Every voice after
         * the first on a staff is `voice.duplicate` ("bar lines and other duplicate info
         * need not be created"), and `createABCElement` marks exactly those four
         * `elemset[0].invisible = true` (`abstract-engraver.js:150`, `:319-340`);
         * `drawAbsolute` then returns before it opens a group, so they produce NO MARKUP at
         * all while still taking their width. An `&` overlay is such a voice, which is why
         * `visual-tablature-13` ended with one barline too many.
         */
        let duplicateFrom = Number.POSITIVE_INFINITY;
        if (abcjs && staff.voices.length > 1)
          duplicateFrom = staff.voices[0]?.length ?? 0;
        const previous =
          staffIndex === 0 ? undefined : system.staves[staffIndex - 1];
        // **ANY STAFF AFTER THE FIRST**, not only one inside a `%%score` group — `bartop`
        // is set after every non-duplicate voice, whatever joins them
        // (`draw/staff-group.js:129-133`). Measured: two bare `V:` voices with no `%%staves`
        // at all draw the lower staff's bars up to the upper staff's bottom line.
        // **ONE PRODUCT OFF THE STAFF ABOVE'S OWN `absoluteY`** — `bartop =
        // renderer.calcY(2 + tabNameHeight)` taken while `renderer.y` is that staff's origin
        // (`draw/staff-group.js:132`). See `PlacedLine.absY1`.
        const bartop =
          previous === undefined
            ? undefined
            : previous.absoluteY * PX -
              ENGRAVE.spacePerStep * ABCJS_PITCH.bottomLine * PX;
        // …and the staff's, on top of it. Reset per staff, since `staff.originY` is relative.
        if (abcjs) oy = staff.absoluteY * PX;
        // `drawVoice`'s fifth argument — the `zero` is THIS staff's origin while the other
        // two belong to the group (`draw/staff-group.js:112-116`).
        staffPosHere = {
          top: systemTopPx,
          zero: staff.absoluteY * PX,
          height: system.heightPitch * ENGRAVE.spacePerStep * PX,
        };
        let staffGroup = "";
        // CORRECTED, by the byte table: abcjs DOES group the staff lines, with or without
        // `add_classes` — `…</path></g><g fill="currentColor" stroke="none" data-name=
        // "staff-extra clef">` — so the group is real and the element groups are its
        // SIBLINGS. `add_classes` only puts a class on it. Removing it outright was right
        // about the transform and wrong about the group.
        if (!abcjs) {
          parts.push(
            `<g class="${prefix}-staff-group" transform="translate(0,${num(staff.originY * PX)})">`,
          );
        }
        // `incrVoice()` then `newMeasure()` then the staff lines — abcjs's own order
        // (`draw/staff-group.js:80-91`), which is why the staff's class carries `l` and `v`
        // but no `m`/`mm`: the measure counter is null across that call.
        if (abcjs) {
          classes.incrVoice();
          classes.newMeasure();
          // The staff-lines group exists ONLY under `add_classes`; without it abcjs draws
          // the lines straight into the wrapper, and an empty `<g>` would be a row of its own
          // on the contract table.
          staffGroup = classes.generate("staff");
          // …AND AN EMPTY ONE IS DELETED, like every other group `closeGroup` sees with no
          // children (`svg.js:364-372`). A `clef=none stafflines=0` staff draws no lines at
          // all, so abcjs's next child is the time signature and ours was an empty `<g>`.
          if (staff.staffLines.length > 0) {
            parts.push(staffGroup ? `<g class="${staffGroup}">` : "<g>");
          }
          // …and the CONNECTOR comes straight after this staff's lines, as
          // `drawStaffGroup` draws it — `printStaff`, then `printBrace(brace)`, then
          // `printBrace(bracket)`, then `drawVoice` (`draw/staff-group.js:74-113`). The
          // group closes below, so the connector is written after it.
          connectorHere = system.connectorSpans.filter(
            (c) => c.staffIndex === staffIndex,
          );
        }
        // abcjs classes only the TOP staff line; the other four carry no class at all.
        //
        // Found by the LOWEST y rather than by index. `staffLines[0]` is the BOTTOM line —
        // y is down and the array runs upward — so keying on index 0 put `abcjs-top-line`
        // on the bottom line, four staff spaces from where a stylesheet targeting it would
        // expect. Silent, because the class was present and the count was right.
        const ordered = abcjs
          ? [...staff.staffLines].reverse()
          : staff.staffLines;
        const topLine = ordered.reduce(
          (best, line, i) =>
            line.y1 < (ordered[best]?.y1 ?? Number.POSITIVE_INFINITY)
              ? i
              : best,
          0,
        );
        // **TOP-DOWN.** `staffLines[0]` is the BOTTOM line here — y is down and the array runs
        // upward — and abcjs's `printStaff` writes from the top. A pure ORDER difference,
        // invisible to every gate that compares positions and worth 31px of apparent offset
        // when the first line of each engine's output was read side by side.
        ordered.forEach((line, i) => {
          const attr = abcjs
            ? i === topLine
              ? ' class="abcjs-top-line"'
              : ""
            : ` class="${prefix}-staff"`;
          parts.push(lineToRect(TL(line), attr, abcjs));
        });
        if (abcjs && staff.staffLines.length > 0) parts.push("</g>");
        /**
         * …**AND THE MEASURE COUNTER IS STILL NULL WHILE THE CONNECTOR AND THE VOICE NAME
         * GO OUT.** `drawStaffGroup` runs `newMeasure()` before `printStaff` and only
         * `drawVoice` starts one, after it has drawn the voice name
         * (`draw/staff-group.js:92-113`, `draw/voice.js:19-34`). So a brace, a bracket and a
         * voice name carry `l` and `v` and NO `m`/`mm`, where the clef after them carries all
         * four. `ave-verum-corpus-classes` writes `abcjs-bracket abcjs-l0 abcjs-v0`; ours
         * started the measure before this loop and wrote `abcjs-m0 abcjs-mm0` into both.
         */
        for (const span of connectorHere) {
          // SYSTEM coordinates — `edge()` already carries each staff's own `originY`, so the
          // offset is the system's alone and not this staff's.
          const systemOy = (system.originY + OY) * PX;
          /**
           * **A BRACE'S ENDS COME OFF `staff.absoluteY`, ONE PRODUCT EACH.**
           *
           *     var startY = params.startVoice.staff.absoluteY - spacing.STEP * 10;
           *     params.endY = params.endVoice.staff.absoluteY - spacing.STEP * 2;
           *
           * (`draw/brace.js:8-14`) — 10 is the top staff line and 2 the bottom, in abcjs's
           * pitch frame. Ours summed a system-relative edge and the system's own origin,
           * which is the same terms in a different grouping: `visual-selection-01`'s curve
           * printed `452.5570454545454` against abcjs's `452.55704545454546`, because every
           * control point is `yTop + yHeight / k`.
           */
          const braceStaff = system.staves[span.staffIndex];
          const braceLast = system.staves[span.through];
          const yTop =
            braceStaff === undefined
              ? span.top * PX + systemOy
              : braceStaff.absoluteY * PX - ENGRAVE.spacePerStep * PX * 10;
          const yBottom =
            braceLast === undefined
              ? span.bottom * PX + systemOy
              : braceLast.absoluteY * PX - ENGRAVE.spacePerStep * PX * 2;
          /**
           * **A BRACE WITH A HEADER OWNS THE VOICE NAME, AND DRAWS IT ITSELF.**
           *
           *     if (header) {
           *       paper.openGroup({ klass: classes.generate("staff-extra voice-name"),
           *                         "data-name": type });
           *       var position = yTop + (yBottom - yTop) / 2;
           *       position = position - getTextSize.baselineToCenter(header, "voicefont",
           *                                'staff-extra voice-name', 0, 1);
           *       renderText(renderer, { x: renderer.padding.left, y: position, … });
           *     }
           *     …the path…
           *     if (header) ret = paper.closeGroup();
           *
           * (`draw/brace.js:78-98`.) The name is at the PAGE's left padding, not the
           * staff's, and centred on the BRACE rather than on either staff it joins — which
           * is why `BraceElem.setBottomStaff` deletes it off the voice. See
           * `ConnectorSpan.header`.
           */
          const header = span.header;
          /**
           * **`wrapSvgEl` TAKES WHATEVER `drawBrace` RETURNED** — the GROUP when the brace
           * owns a voice name, the PATH when it does not (`draw/brace.js:99-102`), and the
           * `el_type` is the connector's own kind, `brace` or `bracket`.
           */
          const braceAttrs = abcjs
            ? recordWrapped("brace", {
                el_type: span.kind,
                startChar: -1,
                endChar: -1,
              })
            : "";
          if (abcjs && header !== undefined) {
            const cls = classes.generate("staff-extra voice-name");
            parts.push(
              `<g${cls ? ` class="${cls}"` : ""} data-name="${span.kind}"${braceAttrs}>`,
            );
            const position =
              yTop + (yBottom - yTop) / 2 - header.baselineToCentre * PX;
            parts.push(
              abcjsText(
                textNum((doc.paddingLeft ?? ENGRAVE.marginX) * PX),
                textNum(position),
                num(header.size * PX),
                ABCJS_FONT_FACE.voicefont ?? "Times New Roman",
                false,
                true,
                "start",
                "",
                escapeText(header.text),
                cls,
              ),
            );
          }
          parts.push(
            `<path d="${connectorPath(span, yTop, yBottom)}" stroke="currentColor" ` +
              `fill="currentColor" class="${classes.generate(span.kind)}" ` +
              `data-name="${span.kind}"${header === undefined ? braceAttrs : ""}></path>`,
          );
          if (abcjs && header !== undefined) parts.push("</g>");
        }
        // `foundNote` — a barline before any note does not advance the measure counter.
        let foundNote = false;
        /**
         * **A DYNAMIC IS NOT A CHILD OF THE NOTE.** `!p!` becomes a `DynamicDecoration`
         * pushed onto the voice's `otherchildren` (`decoration.js:287`), so `drawVoice`
         * draws it AFTER every element and every beam, at the voice's own level — where a
         * hairpin already sat. Ours nested it in the note group at depth 2. Held back here
         * and flushed with the spanners below.
         */
        /**
         * …**AND EACH ONE REMEMBERS THE ELEMENT IT WAS ADDED AT**, which is what its class
         * counters come from — see `markerAt`.
         */
        const dynamics: { g: PlacedGlyph; at: number }[] = [];
        /**
         * The counters each element's GROUP was named with, by index — what abcjs stores as
         * `params.counters = classes.getCurrent()` inside `drawAbsolute`
         * (`draw/absolute.js:33`). A tie's and a slur's class quote them for both anchors.
         */
        const counters = new Map<number, { measure: number; note: number }>();
        /** Grace beams, held back to the voice's beam pass where abcjs draws them. */
        const graceBeams: PlacedLine[] = [];
        /**
         * **ONE VOICE AT A TIME, AND abcjs FINISHES IT BEFORE IT STARTS THE NEXT.**
         * `drawStaffGroup` loops `params.voices[i]` and `drawVoice` walks that voice's
         * children, then its BEAMS, then its OTHERCHILDREN (`draw/staff-group.js:112`,
         * `draw/voice.js:25-90`). Everything below used to run once for the whole staff, so a
         * shared staff drew both voices' notes and only then both voices' beams — the same
         * set in a different order, and 19 of the corpus's differing fixtures share a staff.
         *
         * `mine` is the filter; the accumulators (`dynamics`, `graceBeams`) are DRAINED
         * rather than filtered, since they were gathered by this voice's own elements.
         */
        /**
         * **`%%voicecolor` IS `drawVoice`'S SWAP, NOT A PROPERTY OF ANY ELEMENT.**
         *
         *     var saveColor = renderer.foregroundColor
         *     if (params.color) renderer.foregroundColor = params.color
         *     …
         *     renderer.foregroundColor = saveColor
         *
         * (`draw/voice.js:14-16`, `:93`) — so everything drawn between those two lines takes
         * it, including the voice's `staff-extra` clef and key, and nothing outside does. The
         * staff LINES are `printStaff`'s and are drawn BEFORE the swap, which is why abcjs's
         * own golden leaves them `currentColor` on a fully coloured tune.
         */
        const fg = (voiceHere: number): string =>
          staff.voiceColors?.[voiceHere] ?? "currentColor";
        const flushVoice = (voiceHere: number): void => {
          const ink = fg(voiceHere);
          /**
           * **A CURVE'S ANCHOR INDEX IS PER VOICE; `counters` IS KEYED PER STAFF.**
           * `staff.elements` is the voices concatenated (`fixed.flat()`), and only the FIRST
           * voice of a staff carries the staff-extras — so a lower voice's element 0 is a
           * NOTE at staff index `voiceEnds[v - 1]`. Looking a curve's anchor up unshifted
           * lands in the first voice's prefix: `ave-verum-corpus-classes` wrote
           * `abcjs-end-m0-n0` for abcjs's `abcjs-end-m1-n0`, the counter of a clef rather
           * than of the note the tie closes on. The two coincide for voice 0, which is why
           * the plain gate could never see it — no class, no counter, no difference.
           */
          const voiceBase =
            voiceHere === 0 ? 0 : (voiceEnds[voiceHere - 1] ?? 0);
          /**
           * **abcjs'S OWN ALGORITHM FOR THE `otherchildren` COUNTERS, NOT A RULE PER KIND.**
           * `otherchildren` is ONE list in add order with `'bar'` MARKERS interleaved, and
           * `drawVoice` restarts the counter and `incrMeasure()`s on each marker
           * (`draw/voice.js:59-70`). `addChild` pushes a marker for every bar element unless
           * everything before it is a `staff-extra` or a `tempo` (`voice-element.js:29-42`).
           * So the counter for anything `addOther`'d at element `e` is simply the number of
           * markers ahead of `e` — one walk, and no per-kind reasoning about which anchor a
           * tie, a triplet or a hairpin should read.
           *
           * Instrumented rather than inferred: `ABCJS_OTHER` prints the list and each item's
           * counter. `S1-decorations` tune 2 opens `["bar","DynamicDecoration" x4,"bar"]`, so
           * its four `mp` marks read `m=1 mm=3` where ours had 0 and 2.
           *
           * Keyed by STAFF-wide element index — `staff.elements` is the voices concatenated,
           * so a lower voice's per-voice index needs `voiceBase` first.
           */
          const markerAt = new Map<number, number>();
          {
            let n = 0;
            let seenReal = false;
            staff.elements.forEach((el, i) => {
              if (voiceOf(i) !== voiceHere) return;
              markerAt.set(i, n);
              if (el.type === "bar") {
                if (seenReal) n += 1;
              } else if (
                !(ABCJS_ELEMENT_NAMES[el.type] ?? el.type).startsWith(
                  "staff-extra",
                ) &&
                el.type !== "tempo" &&
                el.type !== "title" &&
                el.type !== "voiceName"
              ) {
                seenReal = true;
              }
              // …**AND THE POSITION AFTER IT**, which is where `endLine` adds. A hairpin the
              // line's end closes is `addOther`'d once every child is in, so it sees the
              // marker of the barline it closes on (`creation/decoration.js:304-313`).
              markerAt.set(i + 1, n);
            });
          }
          const mine = (x: { voice?: number }): boolean =>
            (x.voice ?? 0) === voiceHere;
          if (abcjs) classes.startMeasure();
          /** The group already written — see the one-path-per-group rule below. */
          let lastBeamGroup: number | undefined;
          /**
           * **THE BEAMS GO OUT IN ADD ORDER, AND A GRACE BEAM IS ADDED EARLIER THAN ITS
           * NEIGHBOURS' BEAMS.** `drawVoice` walks `params.beams` as it stands, and
           * `createBeam` pushes each member through `createNote` — which adds that element's
           * grace beam (`abstract-engraver.js:537`) — before pushing the group's own beam
           * (`:426`). Ours wrote every ordinary beam and then every grace beam, so
           * `{/GA}B` at the head of a tune put its grace beam after a beam 290px to the
           * right of it. Buffered and merged on `beamAt`; `Array.sort` is stable, so two
           * added at the same element keep their built order.
           */
          const beamOut: { at: number; s: string }[] = [];
          // A GRACE BEAM's own class is `beam-elem d0` — its `durationClass` is 0, since a
          // grace note has no sounding duration.
          // …**AND IT IS A `<path>` LIKE ANY OTHER BEAM, ONE PER GROUP.** `drawBeam` is the
          // same routine for both (`draw/beam.js:7-44`); ours wrote a `<polygon>` per grace
          // beam, so a two-level grace group came out as two elements of the wrong kind.
          {
            let last: number | undefined;
            for (const b of graceBeams) {
              if (b.group !== undefined && b.group === last) continue;
              last = b.group;
              const members =
                b.group === undefined
                  ? [b]
                  : graceBeams.filter((g) => g.group === b.group);
              // ALWAYS a `class`, empty or not — `svg.js`'s `path` sets every key it is
              // handed and `generate` returns `''` without `add_classes`, so the attribute is
              // written either way. Ours used `attrIfAny`, which omits it.
              beamOut.push({
                at: b.beamAt ?? 0,
                s:
                  `<path d="${beamPath(members)}" stroke="none" fill="${ink}"` +
                  // …and at the element the group hangs off, like any other beam.
                  ` class="${classes.generateAt("beam-elem d0", markerAt.get((b.beamAt ?? -1) + voiceBase) ?? 0)}"></path>`,
              });
            }
          }
          for (const beam of staff.beams.filter(mine)) {
            /**
             * **A BEAM'S CLASS IS GENERATED, NOT LITERAL** —
             * `classes.generate('beam-elem ' + durationClass)` with `.` → `-`
             * (`draw/beam.js:24-25`), so `add_classes` gives
             * `abcjs-beam-elem abcjs-d0-125 abcjs-l0 abcjs-m0 abcjs-mm0 abcjs-v0` and without it
             * an EMPTY `class=""` — abcjs passes `''` and `svg.js`'s path sets the attribute
             * anyway, because `'' !== undefined`. Ours wrote a literal `abcjs-beam`, which is a
             * class abcjs does not have at all.
             */
            /**
             * **AND A BEAM CARRIES THE MEASURE IT IS IN.** `drawVoice` restarts the counter
             * before the beam pass and `incrMeasure()`s on every `'bar'` MARKER interleaved
             * in `params.beams` (`draw/voice.js:54-60`), one per bar element that is not the
             * line's first item (`voice-element.js:29-42`). `S8-layout-classes-tune10`'s beam
             * reads `abcjs-beam-elem abcjs-d0-125 abcjs-l1 abcjs-m2 abcjs-mm5 abcjs-v0`; ours
             * generated at the counter as the ELEMENT pass had left it. The element's own
             * recorded counter is that same count — see `counters`.
             */
            const beamClass = abcjs
              ? ` class="${classes.generateAt(
                  `beam-elem d${Math.round((beam.durationClass ?? 0) * 1000) / 1000}`.replace(
                    /\./g,
                    "-",
                  ),
                  markerAt.get((beam.beamAt ?? -1) + voiceBase) ?? 0,
                )}"`
              : ` class="${prefix}-beam"`;
            if (!abcjs) {
              parts.push(lineToRect(TL(beam), beamClass, abcjs, ink));
              continue;
            }
            /**
             * **A BEAM IS A `<path>`, AND ONE PATH HOLDS EVERY BEAM OF ITS GROUP.** `drawBeam`
             * concatenates each beam's four corners into a single `d` and writes one element
             * (`draw/beam.js:7-44`), so a sixteenth run is ONE path with two subpaths. Ours was
             * a `<polygon>` per beam.
             *
             * The separators are abcjs's own and they are IRREGULAR — a space before the first
             * and third `L` and none before the second:
             *
             *     "M" + sx + " " + sy + " L" + ex + " " + ey + "L" + ex + " " + ey2 + " L" + sx + " " + sy2 + "z"
             *
             * and every coordinate is `roundNumber`d. The second edge is the first plus `dy`,
             * the beam's thickness, which is why the corners run start-top → end-top →
             * end-bottom → start-bottom.
             */
            if (beam.group !== undefined && beam.group === lastBeamGroup)
              continue;
            lastBeamGroup = beam.group;
            const members =
              beam.group === undefined
                ? [beam]
                : staff.beams
                    .filter(mine)
                    .filter((b) => b.group === beam.group);
            const d = beamPath(members);
            beamOut.push({
              at: beam.beamAt ?? 0,
              s: `<path d="${d}" stroke="none" fill="${ink}"${beamClass}></path>`,
            });
          }
          for (const b of beamOut.sort((p, q) => p.at - q.at)) parts.push(b.s);
          // A GRACE BEAM's own class is `beam-elem d0` — its `durationClass` is 0, since a
          // grace note has no sounding duration.
          // **`drawDynamics` AND `drawCrescendo` DISAGREE ON THE ORDER OF THEIR OWN TWO
          // CLASSES** — `generate('decoration dynamics')` for a volume mark
          // (`draw/dynamics.js:11`) and `generate('dynamics decoration')` for a hairpin
          // (`draw/crescendo.js:34`). abcjs's contract shows both spellings side by side, so
          // it is a quirk to reproduce rather than one of them to pick.
          /**
           * **A MULTI-LETTER DYNAMIC IS A GROUP OF PLAIN PATHS.** `printSymbol` opens
           * `<g data-name="dynamics" class="…">` and gives each LETTER only `{stroke, fill}` —
           * the class and the name belong to the group, not to its children
           * (`draw/print-symbol.js:16-31`). A single-letter one takes the other arm and carries
           * all four attributes itself. `PlacedGlyph.group` is what tells them apart.
           */
          /**
           * abcjs-debt: §2.3 — two buckets merged by x, an APPROXIMATION of abcjs's one
           * ordered list. The entry most likely to become a defect.
           *
           * **`otherchildren` IS ONE INTERLEAVED LIST IN ADD ORDER**, so a hairpin written
           * between two dynamics is DRAWN between them (`draw/voice.js:64-90`). Ours held two
           * buckets and emptied the dynamics one first. Merged by x below, which is the add
           * order for a single voice: a `CrescendoElem` is added where its `<(` is seen, which
           * is where its left arm starts.
           *
           * **A MULTI-LETTER DYNAMIC IS A GROUP OF PLAIN PATHS.** `printSymbol` opens
           * `<g data-name="dynamics" class="…">` and gives each LETTER only `{stroke, fill}` —
           * the class and the name belong to the group, not to its children
           * (`draw/print-symbol.js:16-31`). A single-letter one takes the other arm and carries
           * all four attributes itself. `PlacedGlyph.group` names the kind and `groupStart`
           * marks the occurrence.
           */
          /**
           * **THE `otherchildren` RUN IS SORTED AFTER IT IS BUILT, SO ITS SELECTABLE
           * INDICES CANNOT BE ALLOCATED WHILE IT IS.** Each entry carries the record it
           * wants and a SLOT in its markup; the indices are handed out once the run is in
           * draw order, which is the order abcjs's own array has them in.
           */
          const others: {
            x: number;
            s: string;
            k?: number;
            /** Order within one element's own `k` bucket — see `PlacedCurve.headOrder`. */
            h?: number;
            rec?: {
              kind: SelectableRecord["kind"];
              abcelem: Readonly<Record<string, string | number>>;
              anchors?: SelectableRecord["anchors"];
            };
          }[] = [];
          let dynBuf: string[] = [];
          let dynX = 0;
          let dynDec: string | undefined;
          const flushDynamic = (): void => {
            // `volumeDecoration` is `createDecoration`'s FIRST call, so a dynamic on an
            // element comes after its curves and before its hairpin (`decoration.js:379-385`).
            if (dynBuf.length > 0)
              others.push({
                x: dynX,
                k: 2,
                s: `${dynBuf.join("")}</g>`,
                // `drawDynamics` wraps the whole `<g data-name="dynamics">` it returns, so a
                // KERNED `mp` is two glyphs and ONE selectable (`draw/dynamics.js:16`).
                rec: {
                  kind: "dynamic",
                  abcelem: {
                    el_type: "dynamicDecoration",
                    startChar: -1,
                    endChar: -1,
                    ...(dynDec === undefined ? {} : { decoration: dynDec }),
                  },
                },
              });
            dynBuf = [];
            dynDec = undefined;
          };
          for (const { g, at: dynAt } of dynamics) {
            const dynM = markerAt.get(dynAt) ?? 0;
            const grp = g.group ?? null;
            if (grp === null) {
              flushDynamic();
              others.push({
                x: g.x,
                // …**AND A ONE-LETTER DYNAMIC IS ORDERED BY THE SAME RULE AS A KERNED ONE.**
                // `volumeDecoration` is `createDecoration`'s first call, so a dynamic comes
                // after its element's curves (`decoration.js:379-385`) — the `k: 2`
                // `flushDynamic` carries. Without it here `!p!` defaulted to 0, tied with the
                // curves on the same anchor x and won on build order: `({ge}CD)` with a `!p!`
                // wrote the dynamic ahead of both arcs where abcjs writes it after.
                k: 2,
                s: glyphMarkup(
                  g.name,
                  g.x,
                  g.y,
                  g.scale,
                  // The name goes in the ATTRIBUTES rather than through `dataName`, because a
                  // SCALED glyph takes `glyphMarkup`'s transform path, which writes the
                  // attribute string and nothing else. The ORDER is `svg.js:path`'s key order
                  // over `printSymbol`'s options — class, stroke, fill, then the name.
                  ` class="${classes.generateAt("decoration dynamics", dynM)}" stroke="none" ` +
                    `fill="${ink}" data-name="${ABCJS_DATA_NAMES.dynamic}"`,
                  g.role,
                  // The name is already in the attribute string above; `'' ?? x` is `''`, so
                  // this stops `glyphMarkup` adding a SECOND `data-name` from the glyph key.
                  "",
                  SEL_SLOT,
                  // abcjs's `offset` for this letter — see `PlacedGlyph.drawPitch`.
                  g.drawPitch,
                g.originPitch,
                ),
                rec: {
                  kind: "dynamic",
                  abcelem: {
                    el_type: "dynamicDecoration",
                    startChar: -1,
                    endChar: -1,
                    ...(g.decoration === undefined
                      ? {}
                      : { decoration: g.decoration }),
                  },
                },
              });
              continue;
            }
            if (g.groupStart === true) {
              flushDynamic();
              dynX = g.x;
              dynDec = g.decoration;
              dynBuf.push(
                `<g${attrIfAny(classes.generateAt("decoration dynamics", dynM))} data-name="${grp}"${SEL_SLOT}>`,
              );
            }
            dynBuf.push(
              glyphMarkup(
                g.name,
                g.x,
                g.y,
                g.scale,
                ` stroke="none" fill="${ink}"`,
                g.role,
                // Inside the group abcjs names NONE of the children — `printSymbol` hands them
                // `{stroke, fill}` and nothing else — and `'' ?? x` is `''`, so this suppresses
                // the attribute rather than falling back to the glyph key.
                "",
                "",
                g.drawPitch,
                g.originPitch,
              ),
            );
          }
          flushDynamic();
          /**
           * **A BRACKET IS A GROUP HOLDING ONE PATH AND ITS NUMBER.** Both `drawEnding` and
           * `drawTriplet` open a `<g>`, write EVERY segment as a single `printPath` `d`, add
           * the number as a `noClass` text naming itself, and close
           * (`draw/ending.js:27-50`, `draw/triplet.js:7-13`). We wrote a line per segment at
           * the voice's own level and a text beside them, which is four rows of the contract
           * where abcjs has three — and the `d` is `M … L … ` per segment WITH a trailing
           * space, from `sprintf`.
           */
          const bracketGroup = (
            lines: readonly PlacedLine[],
            text: PlacedText | undefined,
            name: string,
            pathName: string,
            fill: boolean,
            /**
             * Where to put it. A VOLTA goes straight out; a TRIPLET joins the `otherchildren`
             * merge below, because abcjs keeps ONE add-order list and a `TripletElem` and a
             * `DynamicDecoration` sit in it together — `visual-selection-01`'s golden writes
             * the dynamics group first.
             */
            into: typeof others | null = null,
          ): void => {
            if (text === undefined && lines.length === 0) return;
            /** Held rather than written when this group has to take its turn in the merge. */
            const sink: string[] = [];
            const emit = (piece: string): void => {
              if (into === null) parts.push(piece);
              else sink.push(piece);
            };
            // abcjs-debt: §3 — a stray space that is load-bearing.
            // **THE TWO SEGMENT WRITERS DISAGREE ON A TRAILING SPACE.** `drawEnding`'s
            // `sprintf("M %f %f L %f %f ", …)` ends each segment with one; `drawTriplet`'s
            // `drawLine` does not (`draw/ending.js:14`, `draw/triplet.js:18`). One byte per
            // segment, and a quirk to reproduce rather than one of them to pick.
            const gap = fill ? " " : "";
            const d = lines
              .map((l) => {
                const t = TL(l);
                // …and an UNANCHORED end goes in raw — see `PlacedLine.rawEnd`.
                const x2 = l.rawEnd === true ? raw(t.x2) : round2(t.x2);
                // …and an UNANCHORED START goes in raw for the same reason — see
                // `PlacedLine.rawStart`.
                const x1 = l.rawStart === true ? raw(t.x1) : round2(t.x1);
                return `M ${x1} ${round2(t.y1)} L ${x2} ${round2(t.y2)}${gap}`;
              })
              .join("");
            emit(
              `<g${attrIfAny(
                classes.generateAt(
                  text?.groupClass ?? name,
                  text?.measureElement === undefined
                    ? (text?.measure ?? 0)
                    : (markerAt.get(text.measureElement + voiceBase) ?? 0),
                ),
              )}` +
                `${fill ? ` fill="${ink}"` : ""} data-name="${name}"${SEL_SLOT}>`,
            );
            if (d) {
              emit(
                `<path d="${d}" stroke="${ink}"${fill ? ` fill="${ink}"` : ""} ` +
                  `data-name="${pathName}"></path>`,
              );
            }
            // **AND THE NUMBER IS `renderText`'s ELEMENT LIKE ANY OTHER** — `repeatfont` with
            // `noClass` for an ending, `tripletfont` with `noClass` and `centerVertically` for
            // a triplet (`draw/ending.js:40-49`, `draw/triplet.js:12`). Ours wrote an ad-hoc
            // `<text>` in `serif` with the attributes in another order.
            // A `%%repeatfont`/`%%tripletfont` that NAMES a face wins over the type's
            // default, exactly as it does for a music text — see `PlacedText.face`.
            // **THE NUMBER IS `if (params.anchor1)`'s** (`draw/ending.js:38-49`), so a
            // bracket carried over a system break has none — see `voltaCarried`.
            /**
             * **AN ENDING AND A TRIPLET ARE EACH `wrapSvgEl`'d ON THEIR CLOSED GROUP**, with
             * no span at all: `{el_type: "ending", startChar: -1, endChar: -1}`
             * (`draw/ending.js:51`) and the same three fields for a triplet
             * (`draw/triplet.js:14`). A CARRIED half — the one with no number — is still a
             * group and still an entry.
             */
            const rec = {
              kind: name === "ending" ? ("ending" as const) : ("triplet" as const),
              abcelem: { el_type: name, startChar: -1, endChar: -1 },
            };
            if (text === undefined) {
              emit("</g>");
              if (into !== null)
                into.push({
                  /**
                   * ⚠️ **THE SAME MIN THE NUMBERED BRACKET USES, NOT `lines[0]`.** A carried
                   * half's FIRST line is its closing HOOK — the opening one is skipped for
                   * `continued` — so keying on `lines[0].x1` used the bracket's RIGHT end
                   * and sorted it after everything on the line. abcjs adds the continuation
                   * at the HEAD of the line's voice, in `createABCVoice`'s
                   * `if (this.partstartelem)` (`abstract-engraver.js:230-233`), before any
                   * note and so before any note's decoration — which the min reproduces,
                   * because a carried bracket starts at `startx + 10`.
                   *
                   * Measured on `visual-selection-01`: abcjs writes the ending and THEN the
                   * dynamics at 113.82; ours wrote the dynamics first. Same coordinates,
                   * four elements, pure order.
                   */
                  x: Math.min(...lines.map((l) => Math.min(TL(l).x1, TL(l).x2))),
                  s: sink.join(""),
                  rec,
                });
              return;
            }
            const face =
              text.face ??
              (text.font === undefined
                ? undefined
                : ABCJS_FONT_FACE[text.font]);
            emit(
              face === undefined
                ? `<text${text.anchor === undefined ? "" : ` text-anchor="${text.anchor}"`} ` +
                    `x="${textNum(text.x * PX)}" y="${round2(text.y * PX + oy)}" ` +
                    `font-family="serif" font-size="${num(text.size * PX)}" ` +
                    `data-name="${escapeAttr(text.dataName ?? text.text)}">${escapeText(text.text)}</text>`
                : abcjsText(
                    textNum(text.x * PX),
                    round2(text.y * PX + oy),
                    num(text.size * PX),
                    face,
                    text.italic,
                    text.bold,
                    text.anchor ?? "start",
                    text.dataName ?? text.text,
                    escapeText(text.text),
                    "",
                    [],
                    false,
                    text.noClass === true,
                  ),
            );
            emit("</g>");
            /**
             * **AN ENDING AND A TRIPLET TAKE THEIR TURN AT THEIR START, WHERE A CURVE AND A
             * HAIRPIN TAKE THEIRS AT THEIR CLOSE.** Measured, not assumed: abcjs writes a
             * single-letter dynamic at x 120.63 BEFORE an ending spanning 309.86…777.54, and
             * that same ending BEFORE a hairpin closing at 698.49 — which only a start key
             * gives. The curve and the hairpin are added by their closing decoration and
             * need the other one; see below.
             */
            if (into !== null)
              into.push({
                x: Math.min(
                  text.x,
                  ...lines.map((l) => Math.min(TL(l).x1, TL(l).x2)),
                ),
                s: sink.join(""),
                rec,
              });
          };
          if (abcjs) {
            // …AND AN ENDING IS ON `otherchildren` TOO. `EndingElem` is `addOther`'d like a
            // curve and a hairpin, so it takes its turn in the one add-order list rather than
            // preceding all of them — abcjs writes a single-letter dynamic BEFORE the bracket
            // on `visual-selection-01`. Keyed on the CLOSING x, as the others are.
            // **KEYED ON THE BRACKET, NOT ON ITS NUMBER.** A carried half has no number at
            // all, and iterating the TEXTS dropped it entirely.
            const voltaGroups = [
              ...new Set(
                staff.voltaLines.filter(mine).map((l) => l.group ?? 0),
              ),
            ].sort((a, b) => a - b);
            for (const g of voltaGroups) {
              bracketGroup(
                staff.voltaLines
                  .filter(mine)
                  .filter((l) => (l.group ?? 0) === g),
                staff.voltaTexts.filter(mine).find((t) => t.group === g),
                "ending",
                "line",
                true,
                others,
              );
            }
          } else {
            for (const line of staff.voltaLines.filter(mine)) {
              parts.push(
                lineToRect(TL(line), ` class="${prefix}-volta"`, abcjs, ink),
              );
            }
            for (const t of staff.voltaTexts.filter(mine)) {
              parts.push(
                `<text class="${prefix}-volta" x="${textNum(t.x * PX)}" ` +
                  `y="${round2(t.y * PX + oy)}" font-family="serif" font-size="${num(t.size * PX)}">${escapeText(t.text)}</text>`,
              );
            }
          }
          // ABCJS CALLS IT A TRIPLET, whatever the number — `classes.generate('triplet ' +
          // durationClass)` on the group and `data-name="triplet-bracket"` on the path
          // (`draw/triplet.js:7-9`, `:42`). Ours said `abcjs-tuplet`, which is the right word
          // for the concept and the wrong one for compat: a stylesheet written against abcjs
          // selects `.abcjs-triplet`, and no comparison could match the bracket either.
          if (abcjs) {
            // …INTO THE `otherchildren` MERGE, not straight out. A `TripletElem` and a
            // `DynamicDecoration` share abcjs's one add-order list, and
            // `visual-selection-01`'s golden writes the dynamics group first.
            for (const t of staff.tupletTexts.filter(mine)) {
              bracketGroup(
                staff.tupletLines
                  .filter(mine)
                  .filter((l) => l.group === t.group),
                t,
                "triplet",
                "triplet-bracket",
                false,
                others,
              );
            }
          } else {
            for (const line of staff.tupletLines.filter(mine)) {
              parts.push(
                lineToRect(TL(line), ` class="${prefix}-tuplet"`, abcjs, ink),
              );
            }
          }
          // Never present in strict mode, where abcjs prints a literal `_` instead — so this
          // reuses abcjs's lyric class rather than inventing one it has no counterpart for.
          for (const line of staff.melismaLines.filter(mine)) {
            parts.push(
              lineToRect(
                TL(line),
                abcjs ? ' class="abcjs-lyric"' : ` class="${prefix}-lyric"`,
                abcjs,
                ink,
              ),
            );
          }
          // Hairpins and glissandi. THE COMMENT HERE USED TO SAY "abcjs paints these with no
          // class of its own" — reasoned, never measured, and its own output denies it:
          // `drawCrescendo` passes `classes.generate('dynamics decoration')` and
          // `"data-name": "dynamics"` (`draw/crescendo.js:34`), which comes out as
          // `class="abcjs-decoration abcjs-dynamics …" data-name="dynamics"`. A glissando is
          // `data-name="glissando"` on the same footing.
          /**
           * **A HAIRPIN IS ONE STROKED `<path>` WITH TWO SUBPATHS, NOT TWO LINES.**
           * `drawCrescendo` builds `M %f %f L %f %f M %f %f L %f %f` in a single `printPath`
           * (`draw/crescendo.js:16-35`), so both arms are one element and one row of the
           * contract. We drew an arm each, which read as a doubled dynamic. The arms arrive
           * adjacent and upper-first from `hairpin()` in `layout.ts`, which is the pairing.
           */
          const spanners = staff.spannerLines.filter(mine);
          for (let i = 0; i < spanners.length; i += 1) {
            const line = spanners[i];
            if (line === undefined) continue;
            const arm2 = line.role === "dynamic" ? spanners[i + 1] : undefined;
            if (abcjs && arm2 !== undefined) {
              i += 1;
              const [a, b] = [TL(line), TL(arm2)];
              const d =
                `M ${round2(a.x1)} ${round2(a.y1)} L ${round2(a.x2)} ${round2(a.y2)} ` +
                `M ${round2(b.x1)} ${round2(b.y1)} L ${round2(b.x2)} ${round2(b.y2)}`;
              others.push({
                // …and a HAIRPIN is added by its CLOSING decoration too, so it sorts on the
                // x it ENDS at — see the curve below.
                x: Math.max(a.x2, b.x2),
                // …and LAST of the four, `createDecoration` running after the graces.
                k: 3,
                s:
                  `<path d="${d}" highlight="stroke" stroke="${ink}" ` +
                  `class="${classes.generateAt("dynamics decoration", markerAt.get((line.atElement ?? -1) + voiceBase) ?? 0)}" data-name="dynamics"${SEL_SLOT}></path>`,
                // **A HAIRPIN CARRIES NO `decoration` KEY AT ALL** — `drawCrescendo` writes
                // the three fields and stops (`draw/crescendo.js:21`) where `drawDynamics`
                // adds `params.dec`. The golden shows the two side by side, so the absence
                // is the contract.
                rec: {
                  kind: "dynamic",
                  abcelem: {
                    el_type: "dynamicDecoration",
                    startChar: -1,
                    endChar: -1,
                  },
                },
              });
              continue;
            }
            const named = line.role === "dynamic" ? "dynamics" : "glissando";
            // …at the element it was `addOther`'d at, like everything else in the list.
            const spanM = markerAt.get((line.atElement ?? -1) + voiceBase) ?? 0;
            const cls =
              line.role === "dynamic"
                ? classes.generateAt("dynamics decoration", spanM)
                : // `classes.generate('decoration')` with `data-name: "glissando"` — the two
                  // are different strings (`draw/glissando.js:73`), and ours used the name for
                  // both.
                  classes.generateAt("decoration", spanM);
            const t = TL(line);
            others.push({
              x: t.x1,
              s:
                abcjs && line.squiggles !== undefined
                  ? `<path d="${squigglyPath(t.x1, roundNumber(t.y1), line.squiggles, line.slope ?? 0)}" ` +
                    `highlight="stroke" stroke="${ink}" class="${cls}" data-name="${named}"${SEL_SLOT}></path>`
                  : lineToRect(
                      t,
                      abcjs
                        ? ` class="${cls}" data-name="${named}"${SEL_SLOT}`
                        : ` class="${prefix}-decoration"`,
                      abcjs,
                    ),
              // A ONE-ARM hairpin — a `<` with no close — and a GLISSANDO, which has its own
              // `el_type` (`draw/glissando.js:24`).
              ...(abcjs
                ? {
                    rec: {
                      kind: "dynamic" as const,
                      abcelem: {
                        el_type:
                          line.role === "dynamic"
                            ? "dynamicDecoration"
                            : "glissando",
                        startChar: -1,
                        endChar: -1,
                      },
                    },
                  }
                : {}),
            });
          }
          // …and the two buckets go out as ONE list in x order. `Array.sort` is stable, so a
          // dynamic and a hairpin starting at the same x keep the order they were built in.
          // THE NUMBER CARRIES NO CLASS, and that is abcjs's choice rather than an omission:
          // `drawTriplet` passes `noClass: true` and `name: "" + params.number`
          // (`draw/triplet.js:11`), so its golden emits `data-name="3"` and nothing else. The
          // BRACKET beside it is classed `abcjs-triplet` through the group. Giving the number
          // that class too — which this did until now — invented a hook abcjs does not offer
          // and still left it unmatchable, since a comparison keyed on `data-name` found
          // nothing.
          // …and under `abcjs` the number is written INSIDE its group, by `bracketGroup`.
          if (!abcjs) {
            for (const t of staff.tupletTexts.filter(mine)) {
              const style = `${t.bold ? ' font-weight="bold"' : ""}${t.italic ? ' font-style="italic"' : ""}`;
              const anchor =
                t.anchor === undefined ? "" : ` text-anchor="${t.anchor}"`;
              parts.push(
                `<text class="${prefix}-tuplet"${anchor} x="${textNum(t.x * PX)}" ` +
                  `y="${round2(t.y * PX + oy)}" font-family="serif" font-size="${num(t.size * PX)}"${style}>${escapeText(t.text)}</text>`,
              );
            }
          }
          /**
           * **A SLUR AND A TIE NAME THE NOTES THEY JOIN.** `drawTie` builds
           * `abcjs-start-m{measure}-n{note} abcjs-end-m{measure}-n{note}` off each anchor's
           * `parent.counters` — an unanchored end is `abcjs-start-edge` / `abcjs-end-edge` —
           * and `drawArc` appends `slur` and then `tie` or `legato` before generating
           * (`draw/tie.js:6-20`, `:83-87`). `data-name` is `tie` or `slur`. Ours wrote a bare
           * `abcjs-tie`, which is a class abcjs only ever writes with the rest of that string.
           */
          const curveSink: string[] = [];
          // **AND `((` PUTS TWO CURVES ON ONE ELEMENT, WHICH NO x CAN TELL APART.** Both
          // are `addOther`'d at the same open, and abcjs's `for (i = 0; i < elem.startSlur
          // .length; i++)` adds the OUTER one first. Ours emits at CLOSE time, which is
          // inner-first. See `PlacedCurve.openSeq`.
          for (const curve of staff.curves
            .filter(mine)
            .slice()
            .sort((a, b) => (a.openSeq ?? 0) - (b.openSeq ?? 0))) {
            const end = (
              which: "start" | "end",
              index: number | undefined,
            ): string => {
              const c =
                index === undefined
                  ? undefined
                  : counters.get(index + voiceBase);
              return c === undefined
                ? `abcjs-${which}-edge`
                : `abcjs-${which}-m${c.measure}-n${c.note}`;
            };
            const klass =
              `${end("start", curve.startElement)} ${end("end", curve.endElement)}` +
              ` slur ${curve.kind === "tie" ? "tie" : "legato"}` +
              // …**AND `dotted` GOES IN BEFORE `generate` RUNS**, so it lands inside the
              // generated string and takes the `abcjs-` prefix like the rest
              // (`draw/tie.js:83-87`). `S3-note-syntax-classes-tune22` writes
              // `abcjs-slur abcjs-legato abcjs-dotted abcjs-l2 …`.
              `${curve.dotted === true ? " dotted" : ""}`;
            // Generated at the CLOSING note's measure: the curve is `addOther`'d when it
            // closes, so the count of `"bar"` markers ahead of it in `otherchildren` is that
            // note's own measure index within the line.
            /**
             * **A CURVE IS `addOther`'d WHERE IT OPENS**, so its class carries the OPENING
             * element's counters. `addSlursAndTies` builds the `TieElem` at the note that
             * starts the tie or slur and calls `voice.addOther(tie)` there
             * (`abstract-engraver.js:907-913, 948-953`); `setEndAnchor` only fills the far
             * end in. The `anchor2`-only form — a `)` with nothing open — is the exception,
             * and it is added at the CLOSING note (`:930-933`), which is the fallback here.
             *
             * `ave-verum-corpus-classes` ties across a barline and abcjs writes
             * `abcjs-l0 abcjs-m1 abcjs-mm1`; ours read the closing element and wrote `m2 mm2`.
             */
            const anchorEl = curve.startElement ?? curve.endElement;
            // …**AT THE MARKER COUNT, LIKE EVERY OTHER `addOther` ITEM** — see `markerAt`.
            // The `start-m`/`end-m` names above are a different quantity: those come from
            // `anchor.parent.counters`, the CHILDREN pass's own counter.
            const at =
              anchorEl === undefined
                ? 0
                : (markerAt.get(anchorEl + voiceBase) ?? 0);
            /**
             * **AND A CURVE IS ON `otherchildren` TOO**, so it interleaves with the hairpins,
             * the dynamics and the triplets rather than following all of them — `addOther` is
             * one list and `drawVoice` walks it once (`draw/voice.js:80-90`). Ours wrote every
             * curve last, which put `visual-selection-01`'s slur after a hairpin abcjs writes
             * after IT.
             *
             * **ORDERED BY THE CLOSING x, BECAUSE THAT IS WHEN IT IS ADDED.** A curve and a
             * hairpin are both `addOther`'d by their CLOSING decoration, so
             * `!<(! (bfdf) (3B2d2c2 !<)!` writes the slur first even though the hairpin opens
             * to its left — which is what `visual-selection-01`'s golden does and what sorting
             * on the opening x gets backwards.
             */
            curveSink.push(
              curveToPath(
                TC(curve),
                abcjs
                  ? // ALWAYS a `class`, empty or not: `generate` returns `''` and `svg.js`'s
                    // `path` sets every key it is handed, so the attribute is written either way.
                    ` class="${classes.generateAt(klass, at)}" data-name="${curve.kind}"${SEL_SLOT}`
                  : ` class="${prefix}-${curve.kind}"`,
                strict,
                PX,
              ),
            );
            // **A SLUR AND A TIE ARE ADDED AT THEIR OPEN**, not at their close:
            // `voice.addOther(slur)` sits inside `if (pitchelem.startSlur)` and the tie's
            // inside `if (pitchelem.startTie)` (`abstract-engraver.js:897-941`). A HAIRPIN is
            // the other way round — `new CrescendoElem(this.startCrescendoX, lastNote(...))`
            // is built when the CLOSE is seen (`creation/decoration.js:304-308`) — which is
            // why the two keys differ. The note here said both sorted on the close; the trace
            // of `voice.addOther` says otherwise, and `visual-svg-per-line-01` put a hairpin
            // where abcjs has a slur.
            /**
             * **AND A GRACE SLUR TAKES ITS PLACE AT THE MAIN NOTE, NOT AT THE GRACE.**
             * `addGraceNotes` runs at `abstract-engraver.js:840` and the pitch loop's
             * `addSlursAndTies` at `:732`, so within ONE element the WRITTEN curve is
             * `addOther`'d first and the automatic grace slur second — even though the grace
             * head sits well to the LEFT of the note. Traced through `voice.addOther` on
             * `visual-tablature-15`: grace, written, grace, written, with each written one
             * carrying `a2x null` because its close has not been seen yet.
             *
             * Keying a grace slur on its own `x1` put it before the written slur that opens
             * on the same note. Its `x2` is that note's head, which is where the list has it.
             * A grace slur is the only curve whose two ends are the SAME element.
             */
            const graceCurve =
              curve.startElement !== undefined &&
              curve.startElement === curve.endElement;
            others.push({
              /**
               * **THE KEY IS THE ANCHOR'S OWN x, NOT THE ARC'S** — `drawArc` adds 6 at the
               * start and 4 at the end (`draw/tie.js:60-61`), and a HAIRPIN closing on the
               * same note has neither. Keying the arc put a curve 6px right of the hairpin
               * that shares its element, and abcjs draws them the other way round.
               *
               * `k` is `createNote`'s own order for one element: the pitch loop's
               * `addSlursAndTies` at `abstract-engraver.js:732`, then `addGraceNotes` at
               * `:840`, then `createDecoration` at `:847` — whose first call is
               * `volumeDecoration` and whose second builds the `CrescendoElem`.
               */
              // **AN INCOMING HALF LEADS THE LINE — IF IT CAME FROM THE LINE ABOVE.** That
              // one is rebuilt and `addOther`'d before the new line's own elements are
              // walked, so nothing on the line can precede it (`abstract-engraver.js:236-242`).
              // See `PlacedCurve.carried`.
              //
              // **AN UNPAIRED HALF IS NOT THAT, AND KEYS ON ITS OWN ANCHOR.** `[(CE)G]`
              // builds TWO `TieElem`s at ONE element — the open on head 0, the close on
              // head 1, in that order — and both are `addOther`'d there. Keying the close
              // at −∞ because it has no `startElement` put it FIRST, and abcjs writes it
              // second. Its anchor is `anchor2`, which is the `x2` end, exactly as a grace
              // slur's is.
              x:
                curve.carried === true
                  ? Number.NEGATIVE_INFINITY
                  : graceCurve || curve.startElement === undefined
                    ? // …**AND EVERY CURVE OF A GRACE GROUP KEYS AT THE SAME x**, the auto
                      // slur's far end, so `graceSeq` can order them — see
                      // `PlacedCurve.graceSeq`.
                      TC(
                        curve.groupX === undefined ? curve : { ...curve, x2: curve.groupX },
                      ).x2 - spaces(ABCJS_ARC.endOffset)
                    : // …**AND A CHORD'S TIES ALL KEY ON THE ELEMENT**, not on the head each
                      // one hangs off — see `PlacedCurve.orderX1`. Transformed with the
                      // curve so the key stays in the drawn frame.
                      TC({ ...curve, x1: curve.orderX1 ?? curve.x1 })
                        .x1 - spaces(ABCJS_ARC.startOffset),
              k: graceCurve ? 1 : 0,
              // …**AND WITHIN ONE ELEMENT, BY THE HEAD THE CURVE WAS CREATED ON** —
              // `addSlursAndTies`'s own order inside the pitch loop. Curves on the SAME
              // head keep the order they were collected in; ranking a tie ahead of a slur
              // there instead took `curves-tune2` off the sibling gate's ratchet, five
              // rows. See `PlacedCurve.headOrder`.
              // …**AND A GRACE GROUP HAS ITS OWN SEQUENCE**, because the automatic slur
              // takes its turn among the group's marks — see `PlacedCurve.graceSeq`.
              h: curve.graceSeq ?? curve.headOrder ?? 0,
              s: curveSink.pop() ?? "",
              /**
               * **EVERY CURVE IS `el_type: "slur"`, WHATEVER IT DRAWS** (`draw/tie.js:28`),
               * and its span runs ANCHOR ELEMENT to ANCHOR ELEMENT — one character OUTSIDE
               * each, "we assume that the parenthesis are just to the outside of that"
               * (`:18-26`). **BOTH ENDS ARE `-1` FOR A TIE**, whose two ends share a pitch
               * and have no parentheses to be outside of — and `isTie` is recomputed at
               * draw time, which is what `curve.kind` already holds.
               *
               * The ELEMENTS travel, not the numbers: only the projection knows a note's
               * span. Omitted for a tie, where the answer is the default.
               */
              rec: {
                kind: "curve" as const,
                abcelem: { el_type: "slur" },
                ...(curve.kind === "tie"
                  ? {}
                  : {
                      anchors: {
                        ...(curve.startElement === undefined
                          ? {}
                          : {
                              start:
                                staff.elements[curve.startElement + voiceBase],
                            }),
                        ...(curve.endElement === undefined
                          ? {}
                          : {
                              end: staff.elements[curve.endElement + voiceBase],
                            }),
                      },
                    }),
              },
            });
          }
          // …and the whole `otherchildren` list goes out as ONE run in x order. `Array.sort`
          // is stable, so two things starting at the same x keep the order they were built in.
          const ordered = others.sort(
            (p1, p2) =>
              p1.x - p2.x || (p1.k ?? 0) - (p2.k ?? 0) || (p1.h ?? 0) - (p2.h ?? 0),
          );
          if (ENV.ABCTS_OTHER)
            for (const o of ordered)
              console.log(
                "OTHER x=",
                Number(o.x.toFixed(3)),
                "name=",
                /data-name="([^"]*)"/.exec(o.s)?.[1] ?? "?",
                "m=",
                /abcjs-m(\d+)/.exec(o.s)?.[1] ?? "-",
                "mm=",
                /abcjs-mm(\d+)/.exec(o.s)?.[1] ?? "-",
              );
          for (const o of ordered) {
            const attrs =
              o.rec === undefined
                ? ""
                : recordWrapped(
                    o.rec.kind,
                    o.rec.abcelem,
                    o.rec.anchors === undefined ? {} : { anchors: o.rec.anchors },
                  );
            parts.push(o.s.replace(SEL_SLOT, attrs));
          }
          dynamics.length = 0;
          graceBeams.length = 0;
          /**
           * **AND THE COUNTER ENDS THE VOICE AT THE LINE'S BAR COUNT**, which is what
           * `newMeasure()` banks into `measureTotalPerLine` for every LATER line's `mm`.
           * `drawVoice` gets there by `incrMeasure()`-ing on each `'bar'` MARKER in
           * `params.otherchildren` (`draw/voice.js:64-70`), and a marker is pushed for every
           * bar element except the line's FIRST item — `addChild` skips it when nothing but a
           * `staff-extra` or a `tempo` precedes (`voice-element.js:29-42`).
           */
          // …**AND IT IS THE SAME WALK `markerAt` MADE**, so it is that one's last value
          // rather than a second copy of the rule. The copy had drifted: it counted a LEADING
          // barline whenever a heading block or a voice name preceded it, because those are
          // ours and not abcjs children — `S4-bars-repeats` banked 4 for abcjs's 3 and every
          // later line's `mm` was one high.
          const bars = markerAt.get(voiceEnds[voiceHere] ?? 0) ?? 0;
          classes.startMeasure();
          for (let i = 0; i < bars; i += 1) classes.incrMeasure();
        };
        /**
         * Which VOICE each element belongs to. `staff.elements` is already voice-major —
         * `fixed.flat()` — so the boundaries are the running lengths of `staff.voices`.
         */
        const voiceEnds: number[] = [];
        {
          let n = 0;
          for (const v of staff.voices) {
            n += v.length;
            voiceEnds.push(n);
          }
        }
        const voiceOf = (i: number): number => {
          const at = voiceEnds.findIndex((end) => i < end);
          return at < 0 ? Math.max(0, staff.voices.length - 1) : at;
        };
        /** Where this element's own voice starts in `staff.elements` — see `voiceBase`. */
        const baseOf = (i: number): number => {
          const v = voiceOf(i);
          return v === 0 ? 0 : (voiceEnds[v - 1] ?? 0);
        };
        let openVoice = 0;
        staff.elements.forEach((el, elIndex) => {
          // …AND THE PREVIOUS VOICE IS FINISHED BEFORE THIS ONE OPENS — see `flushVoice`.
          if (abcjs && voiceOf(elIndex) !== openVoice) {
            flushVoice(openVoice);
            openVoice = voiceOf(elIndex);
            classes.incrVoice();
            // …**AND `foundNote` IS PER `drawVoice`**, declared inside it
            // (`draw/voice.js:26`). Ours was per STAFF, so the second voice of a shared
            // staff opened with it already true and its LEADING barline incremented the
            // measure where abcjs's does not.
            foundNote = false;
          }
          // Already written above, ahead of the braces. See the hoist.
          if (abcjs && el.blockHeight !== undefined) return;
          if (
            elIndex >= duplicateFrom &&
            (el.type === "bar" ||
              el.type === "timeSignature" ||
              el.type === "clef" ||
              el.type === "keySignature")
          ) {
            // The COUNTERS still advance: `drawVoice` runs them after `drawAbsolute`
            // returns, whatever it drew (`draw/voice.js:41-49`).
            if (el.type === "bar" && foundNote) classes.incrMeasure();
            return;
          }
          // abcjs wraps each element in a group carrying its kind and index, which is what
          // its interaction code walks. Core's own naming needs no wrapper.
          let gcls = "";
          /**
           * Where this element's own `<g>` was pushed, so an element that draws NOTHING can
           * take it back again. **AN EMPTY GROUP IS DELETED** (`svg.js:364-372`) and
           * `drawAbsolute` skips the whole append when `closeGroup` returns null — which is
           * how a `y` SPACER produces no markup at all. Ours wrote a `<g class="abcjs-rest">`
           * around nothing, so a spacer read as a rest on every gate that walks the DOM.
           * The same rule already governs `abcjs-meta-top` and the staff-lines group.
           */
          let openedAt = -1;
          /** The `DrawnElement` this group pushed — taken back with an empty group. */
          let drawnName: string | null = null;
          const undraw = (): void => {
            if (drawnName === null) return;
            options.drawn?.pop();
            drawnOrdinals.set(drawnName, (drawnOrdinals.get(drawnName) ?? 1) - 1);
            drawnName = null;
          };
          /** Whether this element took a `data-index` — see `unrecord`. */
          let tookIndex = false;
          /** The class counters this element advances — spent once its children are out. */
          let advance = (): void => {};
          /**
           * **A VOICE NAME IS NOT AN ELEMENT AND WEARS NO GROUP.** `drawVoice` renders it
           * before it walks `params.children` at all, with `alreadyInGroup = true`
           * (`draw/voice.js:17-20`) — so abcjs writes a bare `<text data-name="voice-name">`
           * as a SIBLING of the staff's elements. Ours made it an element like any other and
           * wrapped it in `<g fill stroke data-name>`.
           */
          const bare = el.type === "voiceName";
          /**
           * **AND THE MEASURE OPENS ONCE THE CONNECTOR AND THE NAME ARE OUT.**
           * `draw/voice.js:31` reads as though a `staff-extra` cannot open one —
           * `if (child.type !== 'staff-extra' && !isInMeasure()) startMeasure()` — but abcjs's
           * own OUTPUT gives the clef `abcjs-m0 abcjs-mm0`, so something upstream has already
           * started it. Measured rather than reasoned: the source lies here, the goldens are
           * the target, and what the source DOES pin is where it cannot have happened yet —
           * `drawStaffGroup` runs `newMeasure()` before `printStaff`, and the brace, the
           * bracket and the voice name all go out before the first child. All three carry
           * `l` and `v` and neither counter.
           */
          /**
           * **abcjs's GUARD IS A WHOLE-STRING COMPARISON AND NO CHILD EVER MATCHES IT.**
           * `if (child.type !== 'staff-extra' && !isInMeasure()) { startMeasure();
           * justInitializedMeasureNumber = true }` (`draw/voice.js:31-35`) — but a prefix
           * child's type is `'staff-extra clef'`, `'staff-extra key-signature'`, …, never the
           * bare `'staff-extra'`. So the FIRST child of every voice opens a measure whatever
           * it is, and `ABCJS_CHILD` prints `type= staff-extra clef … justInit= true` for it.
           *
           * That is the answer to the note this used to carry — "abcjs's own OUTPUT gives the
           * clef `abcjs-m0 abcjs-mm0`, so something upstream has already started it". Nothing
           * upstream did; the guard is inert.
           *
           * It matters twice: the clef gets the counters, AND `justInitialized` suppresses
           * the `incrMeasure` on a LEADING barline that is the voice's first child.
           */
          const startedHere = abcjs && !bare && !classes.isInMeasure();
          if (startedHere) classes.startMeasure();
          if (abcjs && !bare) {
            const name = ABCJS_ELEMENT_NAMES[el.type] ?? el.type;
            // `if (child.type !== 'staff-extra' && !isInMeasure()) startMeasure()`
            // (`draw/voice.js:31-34`) — a prefix element does not open a measure.
            const justStarted = startedHere;
            // `klass = params.type`, then ` d{durationClass}` with `.` → `-`, then one
            // ` p{pitch}` per pitch, for a note or a rest only
            // (`draw/absolute.js:31-40`).
            let klass = name;
            if (el.type === "note" || el.type === "rest") {
              klass +=
                ` d${Math.round((el.durationClass ?? 0) * 1000) / 1000}`.replace(
                  /\./g,
                  "-",
                );
              for (const p of el.abcjsPitches ?? []) klass += ` p${p}`;
            }
            gcls = classes.generate(klass);
            counters.set(elIndex, classes.current());
            if (
              (ENV.ABCTS_CT &&
                gcls.includes(`abcjs-v${ENV.ABCTS_CT} `)) ||
              (ENV.ABCTS_CT &&
                gcls.endsWith(`abcjs-v${ENV.ABCTS_CT}`))
            )
              console.log(
                "CT",
                elIndex,
                el.type,
                "m",
                classes.current().measure,
                "n",
                classes.current().note,
                "justStarted",
                justStarted,
                "foundNote",
                foundNote,
              );
            /**
             * abcjs's own attribute order on an element group: `fill`, `stroke`, the class
             * when there is one, then `data-name`.
             *
             * **AND `data-index` IS AN INDEX INTO THE SELECTABLES, NOT INTO THE CHILDREN.**
             * `Selectables.add` writes `{selectable: false, "data-index": elements.length}`
             * and only after `canSelect`, which with no `selectTypes` admits `el_type
             * 'note'` alone (`draw/selectables.js:15-45`) — abcjs's rests are note elements,
             * so both count and nothing else does. A barline, a clef and a key signature
             * carry NEITHER attribute; ours carried both, with the child index in them.
             */
            const selectable = canSelectHere(el.type);
            tookIndex = selectable;
            openedAt = parts.length;
            /**
             * **`!mark!` PAINTS THE GROUP GREEN AND APPENDS ITS CLASS LAST.**
             * `setClass(params.elemset, "mark", "", "#00ff00")` overwrites the group's `fill`
             * and then `setAttribute("class", …)` (`draw/absolute.js:68-69`,
             * `helpers/set-class.js`) — so with no `add_classes` the attribute is CREATED at
             * the end, after `data-index`, and with them it is appended to what is there.
             * See `LayoutElement.marked`.
             */
            const marked = el.marked === true;
            /**
             * **AND `!class=name!` GOES ON BEFORE `mark` DOES.** `endGroup(klass, name,
             * extraClass)` appends it to the generated class INSIDE its `if (c)`
             * (`draw/group-elements.js:45-59`) — so it is dropped entirely without
             * `add_classes` — and `absolute.js:42` runs that before the `!mark!` swap at
             * `:68-69`. See `LayoutElement.extraClass`.
             */
            const withExtra =
              gcls && el.extraClass !== undefined
                ? `${gcls} ${el.extraClass}`
                : gcls;
            const groupClass = marked
              ? withExtra
                ? `${withExtra} mark`
                : "mark"
              : withExtra;
            // The group is about to be written, so this is the order a DOM walk sees.
            {
              const drawn = options.drawn;
              if (drawn !== undefined) {
                const ordinal = drawnOrdinals.get(name) ?? 0;
                drawnOrdinals.set(name, ordinal + 1);
                drawn.push({ name, ordinal, element: el });
                drawnName = name;
              }
            }
            parts.push(
              // …AND THE GROUP'S OWN `fill` IS THE VOICE'S — see `fg` at `flushVoice`. An
              // element is drawn inside `drawVoice`, so it is inside the colour swap.
              //
              // **THE CLASS COMES FIRST WHEN THERE IS ONE.** `openGroup` sets `class`, then
              // `fill`, then `stroke`, then `data-name` (`write/svg.js:openGroup`), and a
              // falsy `klass` is skipped — so WITHOUT `add_classes` the run opens at `fill`
              // and the order the plain goldens show is the tail of the same list.
              `<g${gcls ? ` class="${escapeAttr(groupClass)}"` : ""}` +
                ` fill="${marked ? ABCJS_MARK_COLOUR : fg(voiceOf(elIndex))}" stroke="none"` +
                ` data-name="${name}"` +
                `${selectable ? selectableAttrs(record(selectableIndex++, "element", el)) : ""}` +
                `${marked && !gcls ? ` class="${groupClass}"` : ""}>`,
            );
            /**
             * **THE COUNTERS ADVANCE AFTER THE ELEMENT IS DRAWN, NOT BEFORE IT.** `drawVoice`
             * runs `drawAbsolute(…)` and only then `incrNote()` / `incrMeasure()`
             * (`draw/voice.js:41-46`), so a child generated INSIDE the element sees the
             * counters the group itself was named with. A BAR NUMBER is such a child, and
             * ours read `m1 mm1` where abcjs writes `m0 mm0`.
             */
            advance = () => {
              // `if (child.type === 'note' || isNonSpacerRest(child)) incrNote()`
              // (`draw/voice.js:47-48`) — see `LayoutElement.nonSpacerRest`.
              if (
                el.type === "note" ||
                (el.type === "rest" && el.nonSpacerRest === true)
              ) {
                classes.incrNote();
              }
              if (el.type === "bar" && !justStarted && foundNote)
                classes.incrMeasure();
              if (el.type === "note" || el.type === "rest") foundNote = true;
            };
          }
          /**
           * **A BAR NUMBER IS THE BAR'S FIRST CHILD**, ahead of the rule itself — abcjs's own
           * contract reads `bar-number` then `bar`. Every other element's text comes last,
           * which is why the texts are built here and placed by kind rather than in order.
           */
          const barTexts = abcjs && el.type === "bar";
          // Carries the ROLE beside the markup because a note's texts are not one bucket:
          // `createNote` adds the lyric before the ledger lines and the chord symbol after
          // them (`abstract-engraver.js:829-855`). See the split at the emission site.
          const textParts: {
            readonly role: PartRole | undefined;
            /** abcjs's own `name`, which is how a tempo's three parts tell each other apart. */
            readonly dataName?: string | undefined;
            /** The missing-glyph marker, which draws where its GLYPH would have — see below. */
            readonly debug?: boolean | undefined;
            /** `PlacedText.textFirst` — drawn before its `afterText` glyph. */
            readonly textFirst?: boolean | undefined;
            /** `PlacedText.afterLine` — a barline decoration's text. */
            readonly afterLine?: number | undefined;
            readonly s: string;
          }[] = [];
          for (const t of el.texts) {
            const style =
              (t.bold ? ' font-weight="bold"' : "") +
              (t.italic ? ' font-style="italic"' : "");
            /**
             * **A `P:` LABEL NAMES ITSELF AND CARRIES ITS GROUP'S CLASS TWICE.**
             * `renderText(…, { klass: classes.generate("part"), name: params.c }, true)`
             * (`draw/relative.js:58`), and abcjs's own contract shows the result DOUBLED —
             * `abcjs-part abcjs-l0 abcjs-m0 abcjs-mm0 abcjs-v0` repeated — because the group
             * around it was generated from the same key and the text appends the COUNTERS
             * again — `abcjs-part abcjs-l0 abcjs-m0 abcjs-mm0 abcjs-v0 abcjs-l0 abcjs-m0
             * abcjs-mm0 abcjs-v0`, the key once and the counters twice. Measured from the
             * contract, which is the oracle here; ours wrote neither the name nor the class.
             */
            // A BAR NUMBER carries a GENERATED class of its own — see `barNumberText`.
            const isBarNumber = abcjs && t.dataName === "bar-number";
            const isPart = abcjs && el.type === "part";
            /**
             * **A VOICE NAME NAMES ITSELF TOO.** `drawVoice` renders it with
             * `klass: 'staff-extra voice-name'` (`draw/voice.js:20`), and `getFontAndAttr`
             * runs `classes.generate` on that — so under `add_classes` it carries
             * `abcjs-staff-extra abcjs-voice-name` plus the line and voice counters, and NO
             * `m`/`mm`: the measure has not opened yet. It wears no GROUP, which is why the
             * class cannot be inherited from one.
             */
            const isVoiceName = abcjs && el.type === "voiceName";
            const counters = gcls.split(" ").slice(1).join(" ");
            const partAttr = isPart
              ? `${gcls ? ` class="${gcls}${counters ? ` ${counters}` : ""}"` : ""}` +
                ` data-name="${escapeAttr(t.text)}"`
              : isVoiceName
                ? `${attrIfAny(classes.generate("staff-extra voice-name"))} data-name="voice-name"`
                : isBarNumber
                  ? `${attrIfAny(classes.generate("bar-number"))} data-name="bar-number"`
                  : /**
                     * **A LYRIC, A CHORD SYMBOL AND AN ANNOTATION EACH NAME THEMSELVES** —
                     * `relative.js:41-52` gives all three `klass: classes.generate(<name>)` and
                     * the same string as `name`. The `n` counter joins only the lyric's, because
                     * `generate` appends it for a key containing `note`, `rest` or `lyric`
                     * (`helpers/classes.js:90`). Ours wrote neither the class nor the name.
                     */
                    abcjs && t.doubleClass === true
                    ? (() => {
                        // …**AND A TEXT DECORATION'S CLASS IS GENERATED TWICE**, so the
                        // counters repeat — see `PlacedText.doubleClass`. abcjs writes no
                        // `data-name` for one.
                        const once = classes.generate(t.groupClass ?? "");
                        const again = once.split(" ").slice(1).join(" ");
                        return once
                          ? ` class="${once}${again ? ` ${again}` : ""}"`
                          : ' class=""';
                      })()
                    : abcjs && MUSIC_TEXT_NAMES.has(t.dataName ?? "")
                      ? `${attrIfAny(classes.generate(t.dataName ?? ""))} data-name="${t.dataName}"`
                      : // **A TEMPO MARK'S PARTS NAME THEMSELVES AND CARRY NO CLASS** —
                        // `drawTempo` renders `pre`, `beats` and `post` with `noClass: true` and a
                        // `name` each (`draw/tempo.js:19`, `:31`, `:38`).
                        abcjs && t.dataName !== undefined
                        ? ` data-name="${t.dataName}"`
                        : attrs(el.type, "text");
            /**
             * **A MUSIC TEXT IS `renderText`'s ELEMENT, ATTRIBUTE FOR ATTRIBUTE** — the same
             * shape the top-text block already emitted, with the FACE, weight and style of
             * its own `%%…font` spelled out (`draw/text.js`, faces in
             * `parse/abc_parse_directive.js:22-44`). Ours wrote a short ad-hoc `<text>` with
             * `font-family="serif"` and the attributes in another order, which is ten rows of
             * the byte table and the first thing after a stem on most of them.
             */
            const body =
              t.jazz === undefined
                ? escapeText(t.text)
                : jazzChordMarkup(
                    t.jazz,
                    abcjs ? undefined : textNum(t.x * PX),
                  );
            // A `%%…font` that NAMES a face wins over the type's default — see `PlacedText.face`.
            const face =
              t.face ??
              (t.font === undefined ? undefined : ABCJS_FONT_FACE[t.font]);
            /**
             * **A BOXED MUSIC TEXT TAKES THE SAME GROUP-AND-FOUR-RULES AS A BOXED TOP-TEXT
             * ROW** — one `renderText`, one branch (`draw/text.js:48-81`). `padding` is
             * `font.size * 0.1`; the text moves IN by it on both axes (on x only for a
             * `start` or `end` anchor, which is where `hash.attr.x` is adjusted), its class
             * is DELETED, and the rect is measured from `getBBox()` — `PlacedText.boxSize`.
             */
            const pad = t.size * ABCJS_RATIO.fontBoxPadding;
            /**
             * ⭐ **AND THE RECT IS MEASURED AT THE x IT IS DRAWN AT, WHICH IS abcjs's SECOND
             * MEASUREMENT AND NOT THE LAYOUT'S.** `renderText` rounds `hash.attr.x`, builds
             * the element, and takes `elem.getBBox()` on THAT node (`draw/text.js:63-69`);
             * `PlacedText.boxSize` is the LAYOUT's ask, made before the line was solved and so
             * at no x at all. The two differ by one 1/64-px quantum whenever the drawn x has a
             * fractional part — and `visual-tablature-17` at `scale: 0.8` straddles a whole
             * pixel on it, `93.4982` against `93.5062`.
             *
             * ⚠️ **THE x IS THE ONE THIS EMITTER WRITES**, `roundNumber(t.x * PX)`, because
             * that is the attribute the browser lays the element out from.
             *
             * `boxInkAt` answers `null` with no live measurer, and then `boxSize` stands: node
             * has no `getBBox`, abcjs's generator had none either, and the 691 goldens ARE that
             * measurement. So this moves nothing headless and everything in a browser.
             */
            const bs =
              t.box !== true
                ? undefined
                : t.boxMeasure === undefined
                  ? t.boxSize
                  : (boxInkAt(
                      t.boxMeasure,
                      t.size,
                      Number(round2(t.x * PX)),
                      // …**AND THE ANCHOR GOES WITH THE x** — see `TextFont.anchor`. A
                      // chord is `text-anchor: middle`, which starts the run half a width
                      // left of the same x and quantises to a different 1/64.
                      t.anchor,
                    ) ?? t.boxSize);
            /**
             * **`renderText` BUILDS THE BASELINE AS THREE ADDS ONTO THE PAGE'S y, AND AN
             * ASSOCIATION IS A DECISION.**
             *
             *     hash.attr.y = y                                   draw/text.js:29
             *     if (!centerVertically) hash.attr.y += font.size    :30-31
             *     if (font.box)          hash.attr.y += font.padding :58
             *     hash.attr.y = roundNumber(hash.attr.y)             :64   — ONCE
             *
             * So the staff origin is in FIRST and the size and padding go on afterwards.
             * Ours was `(t.y + pad) * PX + oy`, which sums in the layout and converts at
             * the end — the same value by algebra and a different double:
             *
             *     ours    (t.y + pad) * PX + oy      382.81500000000005 -> "382.82"
             *     abcjs   ((rung + oy) + size) + pad 382.815            -> "382.81"
             *
             * `parseFloat((382.815).toFixed(2))` is `382.81`; the longer double rounds the
             * other way. One `P:` label on `abcjs-visual-options-01-fonts`, and the last
             * open row of the Chrome gate.
             *
             * ⚠️ **THE RUNG HAS TO BE RECOVERED, AND ONLY `centered` SAYS HOW.** Our `t.y`
             * is abcjs's `params.y` PLUS the font size on the ordinary branch and
             * `params.y` itself on the centred one, since that branch takes no
             * `+= hash.font.size`. Subtracting the size off a CENTRED row that never had it
             * moves the row by its whole font size — which is why all five of abcjs's
             * `centerVertically` sites had to be flagged before this could be written. A
             * first attempt at this regrouping moved three headless goldens for exactly
             * that reason: `centered` was set only inside the voice name's BOX object, so
             * every unboxed voice name took the wrong branch.
             */
            const baselineY =
              (t.centered === true ? t.y : t.y - t.size) * PX +
              oy +
              (t.centered === true ? 0 : t.size * PX) +
              (bs === undefined ? 0 : pad * PX);
            // The anchor the ATTRIBUTE carries, which is what `renderText` branches on —
            // `hash.attr["text-anchor"]`, defaulted to `start` a few lines down. An
            // annotation leaves `t.anchor` undefined and is still start-anchored, so reading
            // the field raw skipped its padding shift.
            const anchor = t.anchor ?? "start";
            const boxDelta =
              bs === undefined
                ? 0
                : anchor === "middle"
                  ? bs.width / 2 + pad
                  : anchor === "end"
                    ? bs.width + pad * 2
                    : 0;
            const boxDx =
              bs === undefined
                ? 0
                : anchor === "start"
                  ? pad
                  : anchor === "end"
                    ? -pad
                    : 0;
            textParts.push({
              role: t.role,
              dataName: t.dataName,
              debug: t.debug,
              textFirst: t.textFirst,
              afterLine: t.afterLine,
              s:
                abcjs && face !== undefined
                  ? abcjsText(
                      textNum((t.x + boxDx) * PX),
                      textNum(baselineY),
                      num(t.size * PX),
                      face,
                      t.italic,
                      t.bold,
                      t.anchor ?? "start",
                      t.dataName ?? "",
                      body,
                      // A DEBUG MARKER'S CLASS IS `classes.generate('debug-msg')`, which
                      // is empty unless `add_classes` asked — and it is never the tempo
                      // element's own.
                      t.debug === true
                        ? ""
                        : (/^ class="([^"]*)"/.exec(partAttr)?.[1] ?? ""),
                      // A music text can be multi-line too — a LYRIC always is, because
                      // `addLyric` ends every verse with a newline. This was `[]`.
                      (t.extraLines ?? []).map(escapeText),
                      false,
                      // A BOXED row's class is DELETED, not emptied (`draw/text.js:58`).
                      t.noClass === true || bs !== undefined,
                      /**
                       * **A VOICE NAME IS `wrapSvgEl`'d, AND IT IS THE ONE MUSIC TEXT THAT
                       * IS.** `drawVoice` renders it and wraps the returned `<text>` with
                       * `{el_type: "voiceName", startChar: -1, endChar: -1, text: params.header}`
                       * (`draw/voice.js:17-20`) — it has no source range at all because
                       * `params.header` comes off the VOICE, not off a field element. Every
                       * other music text goes out through `drawRelativeElement`, which
                       * never touches the selectables.
                       */
                      isVoiceName
                        ? recordWrapped(
                            "voiceName",
                            {
                              el_type: "voiceName",
                              startChar: -1,
                              endChar: -1,
                              text: t.text,
                            },
                            {
                              xy: {
                                x: textNum((t.x + boxDx) * PX),
                                y: textNum(baselineY),
                              },
                            },
                          )
                        : "",
                      // …**AND THE MISSING-GLYPH MARKER'S RED AND ITS UNDERLINE**, which no
                      // other music text carries — see `PlacedText.debug`.
                      t.debug === true ? "#ff0000" : "none",
                      t.debug === true ? "underline" : "none",
                    )
                  : // …AND THE BOX'S OWN SHIFTS APPLY HERE TOO. `boxDx` and `baselineY`
                    // are computed above for BOTH vocabularies and were read by the abcjs
                    // branch alone, so a boxed row on this path drew its text at the
                    // unshifted x and y — which is half of why it had no box worth drawing.
                    // Both are identities when `bs` is undefined, so an unboxed row is
                    // unmoved.
                    `<text${partAttr} x="${textNum((t.x + boxDx) * PX)}" y="${textNum(bs === undefined ? t.y * PX + oy : baselineY)}" ` +
                    `font-family="serif" font-size="${num(t.size * PX)}"${style}` +
                    // Only the top-text block sets one; the music's text is left-aligned.
                    `${t.anchor === undefined || t.anchor === "start" ? "" : ` text-anchor="${t.anchor}"`}` +
                    `>${body}</text>`,
            });
            // …and the BOX wraps whatever that produced. `Svg.rect` writes four one-pixel
            // bars and `lines.join(" ")` doubles the space at every joint (`svg.js:112-142`).
            /**
             * ⚠️ **THIS USED TO SAY `&& abcjs`, AND THAT MADE A `%%…box` DIRECTIVE DO
             * NOTHING ON THE CORE PATH — in BOTH modes.** Measured on
             * `%%titlefont Times-Roman 22 box`: `classes: 'abcjs'` drew 2 boxes, `'abcts'`
             * drew 0, identically in strict and extended.
             *
             * It was read as an extended-mode defect for an afternoon (the comparison
             * site's third column renders through core), and it is nothing of the kind: a
             * box is what the ABC ASKS FOR, not a naming convention. The only thing the
             * vocabulary decides is what the rules are CALLED — abcjs names the path
             * `data-name="box"` and wraps an out-of-group row in a named `<g>`; core wears
             * its own class and needs no name on the wrapper.
             */
            if (bs !== undefined) {
              const part = textParts[textParts.length - 1];
              if (part !== undefined) {
                const bx = Math.round((t.x - boxDelta) * PX);
                /**
                 * **AND A CENTRED ROW'S RECT IS MEASURED, NOT DERIVED** —
                 * `deltaY = size.height - padding` and `y: Math.round(y - deltaY)`
                 * (`draw/text.js:77-81`), over `getBBox()`. Our `t.y` is abcjs's `params.y`
                 * PLUS the font size on the ordinary branch and `params.y` itself on the
                 * centred one, since that branch takes no `+= hash.font.size` — so the
                 * ordinary rect is `t.y - size` and the centred one `t.y - inkHeight + pad`.
                 * See `PlacedText.centered`.
                 */
                const by = Math.round(
                  (t.centered === true ? t.y - bs.height + pad : t.y - t.size) * PX + oy,
                );
                const bw = Math.round((bs.width + pad * 2) * PX);
                const bh = Math.round((bs.height + pad * 2) * PX);
                const h = (yy: number): string =>
                  `M ${bx} ${yy} l ${bw} 0 l 0 1  l ${-bw} 0  z `;
                const v = (xx: number, from: number, to: number): string =>
                  `M ${xx} ${from} l 0 ${to - from} l 1 0  l 0 ${from - to}  z `;
                const d = [
                  h(by),
                  h(by + bh),
                  v(bx + bw, by, by + bh),
                  v(bx, by + bh, by),
                ].join(" ");
                // `if (!alreadyInGroup) openGroup(...)` — a `part` label is already inside
                // its element's group, so the rect is its text's SIBLING (`draw/text.js:50`,
                // `:80`). See `PlacedText.inGroup`.
                const boxSvg = abcjs
                  ? `<path d="${d}" stroke="none" data-name="box"></path>`
                  : `<path d="${d}" stroke="none" class="${prefix}-box"></path>`;
                /**
                 * ⚠️ **AND THE GROUP CARRIES THE ROW'S CLASS, WHICH IS WHY THE TEXT DOES
                 * NOT.** `renderText` opens
                 * `openGroup({ klass: hash.attr['class'], fill, "data-name": params.name })`
                 * and only THEN `delete hash.attr['class']` (`draw/text.js:50`, `:58`) — one
                 * generated string, MOVED from the text to the group rather than dropped. The
                 * suppression on the text was ported and the group was left bare, so a boxed
                 * `%%gchordfont` chord read `<g fill data-name>` where abcjs writes
                 * `<g class="abcjs-chord abcjs-l0 abcjs-m0 abcjs-mm0 abcjs-v0" fill
                 * data-name>` — `visual-tablature-17` and `visual-options-01-fonts`.
                 * The class comes FIRST: `openGroup` writes its keys in that order.
                 */
                const open = abcjs
                  ? `<g${attrIfAny(classes.generate(t.dataName ?? ""))} fill="currentColor" data-name="${t.dataName ?? ""}">`
                  : `<g fill="currentColor">`;
                textParts[textParts.length - 1] = {
                  ...part,
                  s:
                    t.inGroup === true
                      ? `${part.s}${boxSvg}`
                      : `${open}${part.s}${boxSvg}</g>`,
                };
              }
            }
            /**
             * **AND A TOP-TEXT ROW CARRIES ITS BOX AS A `boxRect`, NOT AS `box`/`boxSize`.**
             * Two shapes for one directive: a MUSIC text (a chord symbol, an annotation, a
             * voice name) measures its own rect, and a BLOCK row (`%%titlefont … box` and
             * the rest) is laid out with the rect already placed. abcjs's emitter reaches
             * both — the block rows through its own top-text pass — and core's reached
             * neither, so `%%gchordfont … box` came back the moment the guard above lost
             * its `&& abcjs` and `%%titlefont … box` did not.
             *
             * ⚠️ **THE abcjs PATH MUST NOT COME HERE.** Its block rows are drawn by the
             * top-text pass and skipped in this loop, so gating on `!abcjs` is what stops
             * the rect being written twice.
             */
            if (!abcjs && t.boxRect !== undefined) {
              const part = textParts[textParts.length - 1];
              if (part !== undefined)
                textParts[textParts.length - 1] = {
                  ...part,
                  s: `${part.s}${boxRulesPath(
                    t.boxRect,
                    t.pageY === undefined ? t.y * PX + oy : t.pageY * PX,
                    t.size * PX,
                    ` class="${prefix}-box"`,
                  )}`,
                };
            }
          }
          // …AND ONLY THE BAR NUMBER. The comment above says "every other element's text
          // comes last" and this line pushed ALL of a bar's texts first, bar number and
          // decoration alike. A `!D.C.alcoda!` written before a barline attaches to the
          // BARLINE (`abstract-engraver.js:1002`), and abcjs's `createBarLine` adds the rules
          // and only then the decorations — so the rule comes out before the text.
          if (barTexts)
            parts.push(
              ...textParts
                .filter((t) => t.dataName === "bar-number")
                .map((t) => t.s),
            );
          /**
           * **THE ORDER INSIDE AN ELEMENT GROUP IS THE ENGRAVER'S ADD ORDER**, and for a note
           * that is, measured against abcjs's own goldens:
           *
           *     [flag, dots, accidental, head] per pitch  ->  stem  ->  ledger  ->  decoration
           *
           * `dots.dot, accidentals.flat, _B,, abcjs-stem, ledger` on `visual-layout-04`, and
           * `e, abcjs-stem, scripts.trill` on `synth-flattener-11`. The per-pitch run is
           * assembled in `layoutNote`; the split here is what puts the RULES between it and
           * everything the engraver added after them. We wrote every glyph and then every
           * rule, so a fermata preceded its own stem.
           *
           * A MULTI-CHARACTER SYMBOL IS ONE GROUP with UNNAMED children — see
           * `PlacedGlyph.group`. Consecutive glyphs sharing the string are wrapped together.
           */
          const PITCH_ROLES = ["flag", "dot", "accidental", "notehead"];
          // Only a NOTE or a REST has rules between its glyphs; a clef, a key and a time
          // signature are glyphs alone, and splitting their run broke the `<g data-name="12">`
          // a multi-character figure is wrapped in — which the PASSING ratchet caught.
          // A BAR INTERLEAVES its rules and its dot columns — see `PlacedGlyph.afterLine` —
          // so it takes its own merge below and has no pitch run at all.
          const pitchEnd =
            abcjs && el.type === "bar"
              ? 0
              : abcjs && (el.type === "note" || el.type === "rest")
                ? (() => {
                    let i = 0;
                    // …and a GRACE's own flag and accidental wear those roles too, so the run
                    // would swallow them and print them before the main note's stem. abcjs adds
                    // every grace AFTER the stem (`addGraceNotes` runs from `createNote` well
                    // past `addRight(stem)`), so `graceIndex` is what ends the run.
                    while (
                      i < el.glyphs.length &&
                      PITCH_ROLES.includes(el.glyphs[i]?.role ?? "") &&
                      el.glyphs[i]?.graceIndex === undefined
                    )
                      i += 1;
                    /**
                     * ⚠️ **AND A MULTIMEASURE REST'S BAR ENDS THE RUN BY ITSELF.** Its
                     * glyph carries no pitch role, so the scan stops at zero and every
                     * glyph lands in the trailing run — which puts the count TEXT, flushed
                     * between the two runs, ahead of the bar it belongs to. abcjs writes
                     * bar, count, then any decoration (`abstract-engraver.js:592-596`,
                     * `:842`).
                     */
                    if (i === 0 && el.glyphs[0]?.name === "restHBar") return 1;
                    return i;
                  })()
                : el.glyphs.length;
          /**
           * **A TEMPO'S PARTS ARE INTERLEAVED, AND ITS `pre` COMES FIRST.** `drawTempo`
           * renders `params.tempo.preString`, THEN walks `params.note.children` for the
           * glyphs, THEN writes `"= " + bpm`, and finally `postString`
           * (`draw/tempo.js:18-38`). Ours put every glyph of the element out before any of
           * its texts, which is right for a note and wrong here — the mark reads
           * `♩ Easy Swing = 140` instead of `Easy Swing ♩ = 140`. Only `pre` moves; `beats`
           * and `post` already follow the glyphs.
           *
           * Keyed on `data-name`, which is abcjs's own `name: "pre"` and the same handle its
           * golden carries — not on the text's position, which is a consequence rather than
           * the rule.
           */
          if (abcjs && el.type === "tempo") {
            for (const t of textParts.filter((t) => t.dataName === "pre"))
              parts.push(t.s);
            /**
             * **AND THE MISSING-GLYPH MARKER DRAWS WHERE ITS GLYPH WOULD HAVE.**
             * `printSymbol` writes it in place of the path it could not find
             * (`draw/print-symbol.js:41-45`), and the only glyph in a tempo mark that can
             * go missing is the FLAG — abcjs's own first child. See `PlacedText.debug`.
             */
            for (const t of textParts.filter((t) => t.debug === true)) parts.push(t.s);
          }
          let openGlyphGroup: string | null = null;
          for (const g of el.glyphs.slice(0, pitchEnd)) {
            const group = abcjs ? (g.group ?? null) : null;
            if (group !== openGlyphGroup) {
              if (openGlyphGroup !== null) parts.push("</g>");
              if (group !== null)
                parts.push(`<g data-name="${escapeAttr(group)}">`);
              openGlyphGroup = group;
            }
            // The glyph path is authored at the origin, so a placement is all that is needed.
            parts.push(
              glyphMarkup(
                g.name,
                g.x,
                g.y,
                g.scale,
                attrs(el.type, g.role, g.chordPos),
                g.role,
                // Inside a group abcjs names NONE of the children — `printSymbol` passes
                // only `{stroke, fill}` there — and `'' ?? x` is `''`, so this suppresses
                // the attribute rather than falling back to the glyph key.
                group === null ? g.dataName : "",
                "",
                g.drawPitch,
                g.originPitch,
              ),
            );
          }
          if (openGlyphGroup !== null) parts.push("</g>");
          // A STEM PRECEDES A LEDGER — `abselem.addRight(stem)` runs after every pitch and the
          // ledgers follow it (`abstract-engraver.js:762`). Ours built the ledgers inside the
          // head loop, so they came first.
          // A GRACE's stem is written after every grace HEAD — see `PlacedLine.graceStem` —
          // so it is held back past the trailing glyphs entirely.
          const isGraceLine = (l: (typeof el.lines)[number]): boolean =>
            l.graceStem === true || l.graceIndex !== undefined;
          // A GRACE BEAM is hoisted to the voice's beam pass — see `PlacedLine.role`.
          const own = abcjs
            ? el.lines.filter((l) => !isGraceLine(l) && l.role !== "beam")
            : el.lines;
          // …stamped with the element that carries it, because `voice.beams` is drawn in ADD
          // order and a grace beam is added inside `createNote` while its group's own beam is
          // added after the whole group — see `PlacedLine.beamAt`.
          /**
           * ⚠️ **AND THE INDEX IS PER VOICE, BECAUSE THAT IS WHAT `beamAt` MEANS** — an
           * ordinary beam's is `Math.max(group.map(m => m.element))` off the voice's own plan
           * (`layout.ts`), and `flushVoice` adds `voiceBase` to both before it reads
           * `markerAt`. This walk's `elIndex` is STAFF-wide, so pushing it raw added the base
           * twice: the lookup missed, fell to `?? 0`, and every grace beam in a LOWER voice
           * was classed `abcjs-m0 abcjs-mm0`. **Invisible for voice 0, where the two are the
           * same number** — the same shape as the curve-anchor bug one screen up, and it is
           * what `visual-selection-01`, `-svg-per-line-01`, `visual-mouse-click-01` and
           * `visual-tablature-15` differed on: abcjs's `abcjs-m1 abcjs-mm1` against our 0.
           * It also put the grace beam in the wrong place in `beamOut`'s sort, which mixes
           * the two kinds.
           */
          if (abcjs)
            for (const l of el.lines)
              if (l.role === "beam")
                graceBeams.push({ ...l, beamAt: elIndex - baseOf(elIndex) });
          /**
           * **AN UNBEAMED GRACE'S STEM COMES BEFORE ITS OWN LEDGERS; A BEAMED GROUP'S COME
           * AFTER EVERY HEAD.** `addGraceNotes` runs `addExtra(stem)` and then
           * `ledgerLines(...)` inside the per-grace loop, so one grace reads
           * `flag, head, stem, ledger` — but when the group is BEAMED the stems are built by
           * the beam pass instead, and abcjs's contract for `{gab}c4|` reads
           * `c, g, a, ledger, b, ledger, stem, stem, stem` (measured).
           */
          const graceStems = abcjs
            ? el.lines.filter((l) => l.graceStem === true && l.beamed === true)
            : [];
          const soloGraceStems = abcjs
            ? el.lines.filter((l) => l.graceStem === true && l.beamed !== true)
            : [];
          // A grace's LEDGERS follow its OWN head — see `PlacedLine.graceIndex`.
          const graceLedgers = abcjs
            ? el.lines.filter(
                (l) => l.graceStem !== true && l.graceIndex !== undefined,
              )
            : [];
          const ordered = abcjs
            ? [
                ...own.filter((l) => l.role === "stem" && l.beamed !== true),
                ...own.filter((l) => l.role !== "stem"),
                ...own.filter((l) => l.role === "stem" && l.beamed === true),
              ]
            : own;
          /**
           * **A BARLINE'S DOT COLUMNS INTERLEAVE WITH ITS RULES.** abcjs's contract shows a
           * repeat END as `dots.dot, dots.dot, bar, bar` and a repeat START as
           * `bar, bar, dots.dot, dots.dot` — the leading column is added before the rules and
           * the trailing one after. `afterLine` carries how many rules precede each dot.
           */
          if (abcjs && el.type === "bar") {
            // …and if this is the voice's LAST element, its rules reach the staff above.
            const reach =
              bartop !== undefined &&
              (staff.connectBars ||
                elIndex === (voiceEnds[voiceOf(elIndex)] ?? 0) - 1);
            const stretched = (l: PlacedLine): PlacedLine =>
              !reach || bartop === undefined
                ? l
                : l.y1 < l.y2
                  ? { ...l, absY1: bartop }
                  : { ...l, absY2: bartop };
            let li = 0;
            /** Decoration texts not yet written — see `PlacedText.afterLine`. */
            const decoTexts = textParts.filter((t) => t.afterLine !== undefined);
            const flushTexts = (upTo: number, firstOnly = false): void => {
              for (let i = 0; i < decoTexts.length; ) {
                const t = decoTexts[i];
                if (
                  t !== undefined &&
                  (t.afterLine ?? 0) <= upTo &&
                  (firstOnly ? t.textFirst === true : t.textFirst !== true)
                ) {
                  parts.push(t.s);
                  decoTexts.splice(i, 1);
                } else i += 1;
              }
            };
            for (const g of el.glyphs) {
              while (li < ordered.length && li < (g.afterLine ?? 0)) {
                flushTexts(li);
                const line = ordered[li++];
                if (line !== undefined) {
                  parts.push(
                    lineToRect(
                      TL(stretched(line)),
                      attrs(el.type, line.role),
                      abcjs,
                      fg(voiceOf(elIndex)),
                    ),
                  );
                }
              }
              if (g.afterText === true) flushTexts(Number.POSITIVE_INFINITY, true);
              parts.push(
                glyphMarkup(
                  g.name,
                  g.x,
                  g.y,
                  g.scale,
                  attrs(el.type, g.role, g.chordPos),
                  g.role,
                  g.dataName,
                  "",
                  g.drawPitch,
                g.originPitch,
                ),
              );
            }
            while (li < ordered.length) {
              flushTexts(li);
              const line = ordered[li++];
              if (line !== undefined) {
                parts.push(
                  lineToRect(
                    TL(stretched(line)),
                    attrs(el.type, line.role),
                    abcjs,
                    fg(voiceOf(elIndex)),
                  ),
                );
              }
            }
            flushTexts(Number.POSITIVE_INFINITY, true);
            flushTexts(Number.POSITIVE_INFINITY);
            if (barTexts) {
              // …and everything that is NOT the bar number comes after the rules.
              parts.push(
                ...textParts
                  .filter((t) => t.dataName !== "bar-number" && t.afterLine === undefined)
                  .map((t) => t.s),
              );
            }
            advance();
            /**
             * **AND AN EMPTY GROUP IS DELETED HERE TOO.** `Svg.closeGroup` removes any `<g>`
             * whose `children.length === 0` — "if nothing was added to the group it is because
             * all the elements were invisible" (`write/svg.js:364-372`) — and this branch
             * pushed `</g>` unconditionally where the note branch below already obeyed it.
             *
             * A `[1` that opens a repeat ending at the START of a line IS such an element: it
             * is a bar with no rule and no glyph, its bracket belonging to the ending on
             * `otherchildren`. `visual-layout-09` has two, one per system.
             */
            if (openedAt >= 0 && parts.length === openedAt + 1) {
              parts.length = openedAt;
              // …**AND ITS `data-index` GOES BACK WITH IT** — see `unrecord`. This site is
              // the one the `[1`-at-a-line-start case reaches. So does its `DrawnElement`:
              // left behind, it shifted every later group's ordinal onto the wrong element.
              if (tookIndex) unrecord();
              undraw();
            } else parts.push("</g>");
            return;
          }
          /**
           * **THE LEDGER IS LAST, AND THE LYRIC, THE GRACES AND THE DECORATION COME BEFORE
           * IT.** `createNote` is a straight run of adders and `_addChild` is a plain push
           * (`absolute-element.js:181-190`), so DRAW ORDER IS CALL ORDER:
           *
           *     heads+stem → lyric → graces → decorations → barNumber → LEDGER → chord
           *
           * (`abstract-engraver.js:829-855`), which abcjs's own contract shows as
           * `C, stem, scripts.ufermata, ledger` and `C, stem, lyric, ledger`. We emitted
           * every rule together, so the ledger came out with the stem and everything the
           * engraver added after it followed. A LYRIC IS A `<text>`, so the "texts last"
           * rule has to bend: only the CHORD symbol is genuinely last.
           */
          /**
           * **WHICH TEXTS COME LAST — and it is a question about ADD ORDER, not about lanes.**
           *
           * Every annotation comes out of `addChord`, so it sits in the CHORD bucket that
           * `createNote` adds after the decorations (`abstract-engraver.js:829-855`). A
           * `"<2"` was therefore written BEFORE the `+1+` beside it, where abcjs writes the
           * fingering first.
           *
           * Keyed on `dataName` rather than on the ROLE, because the role also decides
           * whether a mark takes a CHORD LANE, and a left- or right-placed annotation does
           * not: giving these `role: 'chord'` fixed the order and cost `S2-fields-tune1`
           * 18.52px — one whole lane. Two questions, two fields.
           */
          const isChordText = (t: {
            role?: PartRole | undefined;
            dataName?: string | undefined;
          }): boolean =>
            t.role === "chord" ||
            t.role === "chordBelow" ||
            t.dataName === "annotation";
          const ledgers = abcjs ? own.filter((l) => l.role !== "stem") : [];
          for (const line of abcjs
            ? own.filter((l) => l.role === "stem" && l.beamed !== true)
            : ordered) {
            parts.push(
              lineToRect(
                TL(line),
                attrs(el.type, line.role),
                abcjs,
                fg(voiceOf(elIndex)),
              ),
            );
          }
          if (abcjs) {
            // …**AND A MULTIMEASURE REST'S COUNT WITH THEM**, which abcjs adds right after
            // the bar it belongs to and BEFORE any decoration on the element
            // (`abstract-engraver.js:592-596`, then `:842`): `!fermata!Z2` reads bar,
            // count, fermata. Its `role` is `rest`, the same handle the emitter already
            // uses for its class.
            for (const t of textParts.filter((t) => t.role === "lyric" || t.role === "rest"))
              parts.push(t.s);
          }
          // …and everything the engraver added AFTER the stem — decorations, graces.
          /**
           * **AN UNBEAMED GRACE'S STEM COMES AFTER ITS ACCIACCATURA SLASH**, because the
           * slash is `addRight`'d between the head and the stem:
           *
           *     abselem.addExtra(grace)                                   // the head
           *     if (acciaccatura) abselem.addRight("flags.ugrace", …)     // the slash
           *     else /* no beam *​/ abselem.addExtra(stem)
           *     ledgerLines(abselem, …)
           *
           * (`abstract-engraver.js:507-517`.) Firing the stem on the HEAD put it one glyph
           * early on every `{/x}` — `synth-flattener-28` at byte 21920 — so it fires on the
           * LAST glyph carrying the index instead, which is the slash where there is one.
           */
          const graceTail = new Map<number, number>();
          el.glyphs.forEach((g, k) => {
            if (g.graceIndex !== undefined) graceTail.set(g.graceIndex, k);
          });
          for (const [gi, g] of el.glyphs.slice(pitchEnd).entries()) {
            // Held whole rather than as markup: its class is `classes.generate`'d at FLUSH
            // time, after `startMeasure()` has reset the counters the group was named with.
            if (abcjs && g.role === "dynamic") {
              dynamics.push({ g, at: elIndex });
              continue;
            }
            if (g.afterText === true)
              for (const t of textParts.filter((t) => t.textFirst === true)) parts.push(t.s);
            parts.push(
              glyphMarkup(
                g.name,
                g.x,
                g.y,
                g.scale,
                attrs(el.type, g.role, g.chordPos),
                g.role,
                g.dataName,
                "",
                g.drawPitch,
                g.originPitch,
              ),
            );
            // A grace's stem and ledgers follow the LAST glyph carrying its index — the
            // acciaccatura slash where there is one, otherwise the head. See `graceTail`.
            if (
              g.graceIndex === undefined ||
              graceTail.get(g.graceIndex) !== pitchEnd + gi
            )
              continue;
            for (const line of soloGraceStems.filter(
              (l) => l.graceIndex === g.graceIndex,
            )) {
              parts.push(
                lineToRect(
                  TL(line),
                  attrs(el.type, line.role),
                  abcjs,
                  fg(voiceOf(elIndex)),
                ),
              );
            }
            for (const line of graceLedgers.filter(
              (l) => l.graceIndex === g.graceIndex,
            )) {
              parts.push(
                lineToRect(
                  TL(line),
                  attrs(el.type, line.role),
                  abcjs,
                  fg(voiceOf(elIndex)),
                ),
              );
            }
          }
          // (A BEAMED grace group's stems come out below, after the element's ledgers — see
          // `graceStems`.)
          // A TEXT DECORATION (`!D.C.!`) is `createDecoration`'s, so it precedes the ledger;
          // an ANNOTATION (`"^above"`) is `addChord`'s and follows it. Both draw with
          // `annotationfont`, so the ROLE is what tells them apart, not the markup.
          if (abcjs) {
            for (const t of textParts.filter(
              (t) =>
                t.role !== "lyric" &&
                // …and a MULTIMEASURE REST'S COUNT, flushed with them above.
                t.role !== "rest" &&
                !isChordText(t) &&
                !(el.type === "tempo" && t.dataName === "pre") &&
                t.debug !== true &&
                !(t.textFirst === true && el.glyphs.some((g) => g.afterText === true)),
            )) {
              parts.push(t.s);
            }
            for (const line of ledgers)
              parts.push(
                lineToRect(
                  TL(line),
                  attrs(el.type, line.role),
                  abcjs,
                  fg(voiceOf(elIndex)),
                ),
              );
          }
          // Prose is a real <text> in a generic family, unlike musical glyphs, which are
          // paths so the SVG stays self-contained. A missing serif face falls back to
          // another serif; a missing Bravura falls back to nothing legible. See layout.ts.
          if (!barTexts) {
            parts.push(
              ...textParts
                .filter((t) => !abcjs || isChordText(t))
                .map((t) => t.s),
            );
          }
          /**
           * **AND A BEAMED GRACE GROUP'S STEMS COME AFTER THE CHORD SYMBOL**, because they
           * are not built when the element is. `addGraceNotes` runs inside `createNote`,
           * before `ledgerLines` and before `addChord` — but a BEAMED group's stems come
           * from `createStems` in the LAYOUT phase, `stem.setX(parent.x);
           * parent.addRight(stem)` (`layout/beam.js:135-140`), appended to a child list
           * `createNote` finished with. An UNBEAMED grace's stem is built in the loop and
           * stays with its own head.
           *
           * ⚠️ **THEY USED TO GO BEFORE IT**, under a note that stopped at "after the
           * element's LEDGERS" — true, and one adder short: the chord is `createNote`'s
           * LAST. `"C"{ge}CDEF|` is the shape that separates them, and `"C"{g}CDEF|` is
           * not, because one grace is unbeamed.
           */
          for (const line of graceStems)
            parts.push(
              lineToRect(
                TL(line),
                attrs(el.type, line.role),
                abcjs,
                fg(voiceOf(elIndex)),
              ),
            );
          if (abcjs) {
            for (const line of own.filter(
              (l) => l.role === "stem" && l.beamed === true,
            )) {
              parts.push(
                lineToRect(
                  TL(line),
                  attrs(el.type, line.role),
                  abcjs,
                  fg(voiceOf(elIndex)),
                ),
              );
            }
          }
          advance();
          if (abcjs) {
            if (bare) {
              // nothing to close
            } else if (openedAt >= 0 && parts.length === openedAt + 1) {
              parts.length = openedAt;
              // The `data-index` it took is given back too, and the RECORD with it — see
              // `unrecord`. This read `if (el.type === "note" || el.type === "rest")` and
              // left the array's phantom behind in every case.
              if (tookIndex) unrecord();
              undraw();
            } else {
              parts.push("</g>");
            }
          }
        });
        /**
         * **abcjs DRAWS THE MUSIC FIRST, THEN THE BEAMS, THEN EVERYTHING ELSE** — and we
         * drew all of it before the first notehead.
         *
         * `drawVoice` walks `params.children` (the absolute elements), then
         * `params.beams` — "beams must be drawn first for proper printing of triplets,
         * slurs and ties" — then `params.otherchildren`, whose switch runs glissando,
         * crescendo, dynamics, triplet, ending and tie (`draw/voice.js:25-90`). So a beam
         * or a tie sits AFTER the group of the note it belongs to, not before it.
         *
         * 48 rows of the byte table first differed exactly here, on a `<polygon>` where
         * abcjs's next byte opens the following note's `<g>`. No positional gate could see
         * it: document order is not a coordinate.
         */
        // `classes.startMeasure()` runs before the beams and again before the otherchildren
        // (`draw/voice.js:50`, `:59`), and it RESETS the counter to 0 rather than opening the
        // next measure (`helpers/classes.js:44-46`). So every beam is `m0 mm0` whatever bar
        // it is in — ours carried the running count.
        // The LAST voice of the staff — the loop only flushes on a boundary.
        flushVoice(openVoice);
        /**
         * **AND THE LINE'S MEASURE COUNT IS BANKED WHEN THE STAFF ENDS.**
         * `drawStaffGroup` runs `newMeasure()` AFTER each staff's `drawVoice` and once more
         * after the whole loop (`draw/staff-group.js:130, 137`), and `newMeasure` is what
         * writes `measureTotalPerLine[lineNumber]` — the number every LATER line's `mm`
         * counter sums.
         *
         * **AND IT BANKS NOTHING UNTIL THE BEAM AND `otherchildren` PASSES COUNT THEIR BARS.**
         * `drawVoice` runs `startMeasure()` before each of those two loops and `incrMeasure()`
         * on every `'bar'` MARKER interleaved in them (`draw/voice.js:54-70`), so the counter
         * ends the staff at the line's bar count. Ours resets and never counts, so `measure`
         * is 0 here and `if (this.measureNumber)` — a falsy test, abcjs's own — banks nothing:
         * `S8-layout-classes-tune10`'s second line reads `abcjs-mm0` where abcjs has
         * `abcjs-mm3`. The markers are the missing half; see the beam pass.
         */
        if (abcjs) classes.newMeasure();
        if (!abcjs) parts.push("</g>");
      }
      if (abcjs) classes.newMeasure();
      /**
       * **AND A GROUP OF MORE THAN ONE STAFF IS CLOSED BY A PLAIN RULE DOWN ITS LEFT EDGE**
       * — `printStem(renderer, params.startx, 0.6, topLine, bottomLine, null)`, drawn after
       * every voice of the group, from the FIRST staff's top line to the LAST staff's
       * bottom (`draw/staff-group.js:139-144`). No class and no `data-name`, and it is
       * `printStem`'s path, so its handedness swaps the two y's: `dx > 0` with `y1 < y2`
       * means the `d` opens at the BOTTOM.
       */
      if (abcjs && system.staves.length > 1) {
        const first = system.staves[0];
        const last = system.staves[system.staves.length - 1];
        const x = first?.staffLines[0]?.x1;
        if (first !== undefined && last !== undefined && x !== undefined) {
          /**
           * **AND ITS TWO ENDS ARE `calcY` OFF EACH STAFF'S OWN `absoluteY`, ONE PRODUCT
           * EACH** — `topLine = renderer.calcY(10)` on the FIRST staff and
           * `bottomLine = renderer.calcY(linePitch)` on the LAST, both taken while
           * `renderer.y` is that staff's origin (`draw/staff-group.js:86-96`, `:142-143`),
           * and `calcY` is `this.y - ofs * spacing.STEP`. The same shape the BRACE above
           * already takes.
           *
           * Ours was `(staff.originY + stepToY(±4)) + systemOy` — THREE terms in the other
           * order — and it straddled a `roundNumber` boundary: `453.335 - 2 * 3.875` is the
           * double that prints `445.585` and rounds to `445.58`, where the three-term form
           * lands one ULP above and rounds to `445.59`. `visual-multi-voice-02`'s last 92
           * bytes.
           */
          /**
           * **AND THE TOP IS THE STAFF'S OWN TOP LINE, NOT PITCH 10.** `calcY(10)` is only
           * the fallback assigned before `printStaff` runs; what line 143 reads back is
           * `params.staffs[0].topLine`, which `printStaff` sets to `calcY(numLines *
           * linePitch)` — its highest drawn rule (`draw/staff.js:19-27`,
           * `draw/staff-group.js:86-97, 143`). A `V:1 stafflines=3` upper staff therefore
           * starts the rule at pitch 6, and ours started it at 10: 15.5px of rule hanging
           * above a staff that is not there.
           *
           * ⚠️ **A ONE-LINE STAFF IS THE EXCEPTION AND KEEPS THE FULL SPAN** — `printStaff`
           * draws its single rule at pitch 6 and then returns `calcY(10)`/`calcY(2)`
           * regardless (`draw/staff.js:14-17`). So does a staff with NO lines, which never
           * reaches `printStaff` at all and leaves `topLine` unset.
           */
          const n = first.staffLineCount;
          const topPitch = n > 1 ? n * 2 : ABCJS_PITCH.topLine;
          const top =
            first.absoluteY * PX - ENGRAVE.spacePerStep * topPitch * PX;
          const bottom =
            last.absoluteY * PX -
            ENGRAVE.spacePerStep * ABCJS_PITCH.bottomLine * PX;
          const w = spaces(ABCJS_LINE_PX.staffConnector) * PX;
          const r2 = (n: number): number => Number.parseFloat(n.toFixed(2));
          /**
           * **THE FAR EDGE IS BUILT FROM THE *ROUNDED* ANCHOR** — `printStem` does
           * `x = roundNumber(x); var x2 = roundNumber(x + dx)` (`print-stem.js:13-14`), and
           * `drawStaffGroup` draws this connector through it:
           * `printStem(renderer, params.startx, 0.6, topLine, bottomLine, null)`
           * (`staff-group.js:143`).
           *
           * The two agree in exact arithmetic and part company on a rounding boundary:
           * `visual-wrap-04` in BLINK has this anchor at 107.875, so `r2(107.875 + 0.6)` is
           * `108.47` where `r2(r2(107.875) + 0.6)` is abcjs's `108.48`. The same rule is
           * already ported at `lineToRect`'s stem/bar branch and at the beam's second edge;
           * this was the third site and the only one still chaining off the raw number.
           *
           * ⚠️ **AND ONLY BLINK COULD SHOW IT.** In WebKit the upstream text metrics put
           * this anchor nowhere near a `.xx5`, so the file is byte-identical there and the
           * live gate read 0 of 685 throughout.
           */
          const x1 = r2(x * PX);
          const x2 = r2(x1 + w);
          parts.push(
            `<path d="M ${x1} ${r2(bottom)}L ${x1} ${r2(top)}L ${x2} ${r2(top)}L ${x2} ${r2(bottom)}z" ` +
              `stroke="none" fill="currentColor"></path>`,
          );
        }
      }
      parts.push("</g>");
    }

    /**
     * **THE PAGE IS `doc.pageWidth`, NOT THE INK AND NOT A HOST CONSTANT.** abcjs sizes the
     * root from `maxwidth + padding.left + padding.right` (`draw/set-paper-size.js:2`), and
     * `maxwidth` is the requested staff width raised by any line too stiff to compress to
     * it. So `%%staffwidth 5` gives 44.985 and a tune too wide for 670 gives 752.491 —
     * neither expressible by the host, which is why `options.pageWidth` is core-only now.
     */
    /**
     * **THE BOTTOM BLOCK CLOSES THE DRAWING** — `draw()` runs it after every line, in its own
     * group (`abcjs-meta-bottom` under `add_classes`) and after a bare `moveY(24)`
     * (`draw/draw.js:64-72`). Its y already carries that gap; see `layout.ts`.
     */
    if (
      abcjs &&
      ((doc.bottomText !== undefined && doc.bottomText.length > 0) ||
        (doc.bottomLines !== undefined && doc.bottomLines.length > 0))
    ) {
      oy = OY * PX;
      /**
       * **A RUN OF ROWS SHARING A `groupName` IS ITS OWN NESTED `<g data-name="…">`.**
       * `addMultiLine`'s ARRAY branch pushes `{ startGroup: groupName }` before its rows
       * (`bottom-text.js:48`) where its string branch does not, and `W:` is the only field
       * that reaches it — `simplifyMetaText` joins `notes` and `history` into single strings.
       * See `PlacedText.groupName`.
       */
      let openGroup: string | undefined;
      /**
       * **A TRAILING nonMusic LINE IS STILL A LINE, AND THE BOTTOM TEXT IS NOT.** `draw()`
       * runs `classes.incrLine()` at the head of every `tune.lines` iteration — a nonMusic
       * line included — and then `classes.reset()` before the bottom block
       * (`draw/draw.js:30`, `:54-58`, `:61`), so a trailing `%%center` is `abcjs-l2` where a
       * `W:` row carries no counter at all. Ours generated both off whatever the last
       * SYSTEM left behind, which is where `abcjs-l1 abcjs-v0` came from.
       */
      let lastNonMusicIndex: number | undefined | -1 = -1;
      const rowsIn = doc.bottomText ?? [];
      /**
       * **A GROUP'S CLOSING SELECTABLE IS TAKEN WHERE ITS `</g>` IS WRITTEN**, which is
       * BEFORE the next block's rows — `addMultiLine` pushes `{endGroup, absElemType}`
       * ahead of the `extraText` rows that follow it (`bottom-text.js:61`, `:67-79`), and
       * abcjs's own array has the `W:` entry before both of them. Held here so the index
       * is allocated in DRAW order even though the `</g>` is written a pass later.
       */
      const groupAttrs = new Map<string, string>();
      const closeIfEnded = (i: number): void => {
        const prev = rowsIn[i - 1];
        if (prev?.selectable?.onGroupClose !== true) return;
        const here = rowsIn[i];
        const id = prev.groupId ?? prev.groupName;
        if (here !== undefined && (here.groupId ?? here.groupName) === id) return;
        if (id !== undefined) groupAttrs.set(id, recordText(prev));
      };
      const rendered = rowsIn
        .map((t, rowIndex) => {
          closeIfEnded(rowIndex);
          if (t.nonMusicIndex !== lastNonMusicIndex) {
            lastNonMusicIndex = t.nonMusicIndex;
            if (t.nonMusicIndex === undefined) classes.reset();
            else classes.incrLine();
          }
          // …AND A ROW THAT CHANGED FONT MID-LINE IS `richTextLine`'s, here as anywhere else.
          if (t.phrases !== undefined) {
            return richTextLine(
              t.phrases,
              raw(t.x * PX),
              // **THE PAGE'S OWN y WHERE THERE IS ONE** — see `PlacedText.pageY`.
              raw(t.pageY === undefined ? t.y * PX + oy : t.pageY * PX),
              t.anchor ?? "start",
              /**
               * ⚠️ **A GROUPED ROW'S CLASS IS THE `<g>`'s, AND AN UNGROUPED ONE'S IS ITS
               * OWN — THE TWO CALLERS DIFFER BY ONE ARGUMENT.** `addMultiLine`'s array
               * branch opens a group with the klass and hands `richText` a literal `''`
               * (`bottom-text.js:48`, `:57`), which `if (klass)` leaves UNSET, so the row
               * serialises as `class="undefined"`. `addSingleLine` has no group and passes
               * the klass straight through (`:32`), so a `B:` book row really does read
               * `class="abcjs-extra-text abcjs-book"`.
               *
               * Dropping `groupClass` for BOTH lost the second, and keeping it for both put
               * the group's class on every row inside it. `groupName` is what tells them
               * apart.
               */
              options.addClasses === true && t.dataName !== undefined
                ? (t.groupName !== undefined
                    ? (generatedTextClass(t.dataName) ?? ABCJS_TEXT_CLASSES[t.dataName])
                    : (generatedTextClass(t.dataName) ??
                      t.groupClass ??
                      ABCJS_TEXT_CLASSES[t.dataName]))
                : undefined,
            );
          }
          const base = round2(t.pageY === undefined ? t.y * PX + oy : t.pageY * PX);
          const markup = abcjsText(
            round2(t.x * PX),
            base,
            num(t.size * PX),
            // …AND THE FACE A `%%<type>font` NAMES, as every other `renderText` element takes
            // it. Hard-coded here, so a trailing `%%text` under `%%textfont Verdana 21` drew
            // in the default.
            t.face ?? "Times New Roman",
            t.italic === true,
            t.bold === true,
            t.anchor ?? "start",
            t.dataName ?? "",
            escapeText(t.text),
            options.addClasses === true &&
              t.dataName !== undefined &&
              t.groupName === undefined
              ? // ⚠️ **A GENERATED CLASS WINS OVER THE FIELD'S OWN.** `renderText` runs
                // `classes.generate` on the row's klass, which appends the LINE counter —
                // a `%%text` row is `abcjs-defined-text abcjs-l2`, not `abcjs-defined-text`
                // (`draw/text.js`, `helpers/classes.js`). Reading `groupClass` first
                // returned the ungenerated stem and dropped the counter.
                (generatedTextClass(t.dataName) ??
                  t.groupClass ??
                  ABCJS_TEXT_CLASSES[t.dataName] ??
                  "")
              : "",
            (t.extraLines ?? []).map(escapeText),
            t.middleBaseline === true,
            // A BOXED row's class is DELETED, not emptied (`draw/text.js:58`).
            t.boxRect !== undefined,
            // …and a row that CLOSES a group is not itself selectable; its `endGroup`
            // record is taken by `closeIfEnded` on the pass after it.
            //
            // ⚠️ **AND NEITHER IS A BOXED ROW: `renderText` RETURNS THE GROUP IT OPENED**
            // for one — `if (!alreadyInGroup) elem = renderer.paper.closeGroup()`
            // (`draw/text.js:81`) — and `wrapSvgEl` stamps whatever it returned. The top
            // block already put the attributes on the `<g>`; this one wrote them on the
            // inner `<text>`, which a host cannot select the box with. Measured 2026-09-09
            // on `visual-options-01-fonts`, whose `%%historyfont … box` gives its four
            // `description` and `free-text` rows a group each.
            t.selectable?.onGroupClose === true || t.boxRect !== undefined
              ? ""
              : recordText(t, { x: round2(t.x * PX), y: base }),
          );
          // …and the same group-and-four-rules a boxed row takes anywhere else.
          return t.boxRect === undefined
            ? markup
            : // …**AND ITS GROUP CARRIES THE GENERATED CLASS**, exactly as the top block's
              // does — `renderText` moves it off the text and onto the group it opens
              // (`draw/text.js:50`, `:58`).
              `<g${
                options.addClasses === true && t.dataName !== undefined
                  ? attrIfAny(
                      generatedTextClass(t.dataName) ??
                        t.groupClass ??
                        ABCJS_TEXT_CLASSES[t.dataName] ??
                        "",
                    )
                  : ""
              } fill="currentColor" data-name="${t.dataName ?? ""}"${recordText(t)}>` +
                `${markup}${boxRulesPath(
                  t.boxRect,
                  t.pageY === undefined ? t.y * PX + oy : t.pageY * PX,
                  t.size * PX,
                )}</g>`;
        });
      /**
       * ⚠️ **AND THE LAST GROUP CLOSES TOO.** `closeIfEnded` looks BACK from each row, so a
       * block that ends the bottom text was never looked back at: its `endGroup` record was
       * never taken and the `<g>` went out unstamped. Measured 2026-09-09 —
       * `abcts-directives-2` tune 3 and `abcts-tempo-rung` tune 3 end in a `W:` block, and
       * `visual-options-01-fonts` has one FOLLOWED by the description rows, which is why it
       * was right there and wrong in the other two.
       */
      closeIfEnded(rowsIn.length);
      const block = rendered
        .map((markup, i) => {
          const row = (doc.bottomText ?? [])[i];
          const name = row?.groupName;
          const id = row?.groupId ?? name;
          let out = "";
          if (id !== openGroup) {
            if (openGroup !== undefined) out += "</g>";
            openGroup = id;
            if (id !== undefined)
              // **AND THE ARRAY BRANCH'S CLASS IS THE GROUP'S, NOT THE ROWS'.**
              // `addMultiLine` pushes `{ startGroup, klass, name }` and `openGroup` writes
              // `class` before `data-name` (`bottom-text.js:48`, `draw/non-music.js:36-37`),
              // while its `richText` rows are handed `''` (`:57`). The STRING branch is the
              // other way round — no group at all and the klass on the text.
              // …**AND `%%footer`'s IS THE TWO-KEY CALL** — a literal class and no
              // `data-name` at all, written whether or not `add_classes` is on. See
              // `PlacedText.groupLiteral`.
              out += `<g${
                (options.addClasses === true || row?.groupLiteral === true) &&
                row?.groupClass !== undefined
                  ? ` class="${escapeAttr(row.groupClass)}"`
                  : ""
              }${
                row?.groupLiteral === true
                  ? ""
                  : ` data-name="${escapeAttr(name ?? "")}"`
              }${groupAttrs.get(id) ?? ""}>`;
          }
          return out + markup;
        });
      closeIfEnded(rowsIn.length);
      if (openGroup !== undefined) block.push("</g>");
      /**
       * **AND A TRAILING nonMusic LINE IS A SIBLING GROUP, NOT THE HEAD OF THIS ONE.**
       * `draw()` writes one `<g>` per nonMusic line and opens ANOTHER for the bottom text
       * (`draw/draw.js:55`, `:64-72`). Ours ran the two together, so `visual-tablature-15`'s
       * `T:Inserted subtitle` and its `W:` block shared a group where abcjs closes one and
       * opens the next. See `nonMusicIndex` on the trailing rows.
       */
      const trailingCount = (doc.bottomText ?? []).filter(
        (t) => t.nonMusicIndex !== undefined,
      ).length;
      // …and a trailing `%%sep`'s rule, which is INK on the same block.
      for (const line of doc.bottomLines ?? []) {
        const t = TL(line);
        block.push(
          separatorPath(t.x1, t.y1, t.x2, classes.generate("defined-text")),
        );
      }
      const klassBottom =
        options.addClasses === true ? ' class="abcjs-meta-bottom"' : "";
      const klassNonMusic =
        options.addClasses === true ? ' class="abcjs-non-music"' : "";
      if (trailingCount > 0)
        parts.push(
          `<g${klassNonMusic}>${block.slice(0, trailingCount).join("")}</g>`,
        );
      const rest = block.slice(trailingCount);
      if (rest.length > 0) parts.push(`<g${klassBottom}>${rest.join("")}</g>`);
    }
  }

  /**
   * **THE PAGE IS abcjs'S OWN PIXEL SUM WHERE THE LAYOUT COULD GIVE ONE** — see
   * `Layout.pageWidthPx`. `pageWidth * OUT` is the space-domain page multiplied back out,
   * which is a different grouping from `maxwidth + padding.left + padding.right` and wrote
   * `1037.3333333333335` for abcjs's `…333`.
   *
   * Only at the default output scale: `OUT` also carries a host's own `staffSpace`, and a
   * page in abcjs pixels means nothing to a host that asked for a different one.
   */
  const wRaw = abcjs
    ? (OUT === UNIT_PX ? lastDoc.pageWidthPx : undefined) ?? lastDoc.pageWidth * OUT
    : (options.pageWidth ?? lastDoc.width * OUT);
  // …and the LAST tune's height IS the whole page, because its own walk was seeded with
  // the tune above's `endY` — see `LayoutOptions.pageTop`.
  const h = lastDoc.height * OUT;
  /**
   * **A SCALE IS A CSS TRANSFORM ON THE ROOT; THE ELEVEN-INCH FLOOR IS PRINT'S ALONE.**
   * `setPaperSize` computes `w`/`h` at the scale and then hands `setSize` `w / scale` and
   * `h / scale` whenever the scale is under 1 (`draw/set-paper-size.js:1-41`), so the two
   * divisions cancel on the WIDTH — and the floor, `if (renderer.isPrint) h = max(h, 1056)`
   * (`:5`), is gated on PRINT and not on the scale, so a screen `%%scale 0.8` takes the
   * transform without it. Reading the two as one flag made such a page 1320px tall. `setScale` then writes the transform
   * (`write/svg.js:71-83`) — and jsdom serialises only the three properties it knows, so
   * the `-ms-` pair and the `-*-transform-origin-x/y` four are absent from the goldens.
   */
  /** One per tune — see `RenderOptions.titles`. */
  const titles: readonly (string | undefined)[] = options.titles ?? [
    options.title,
  ];
  const lastTitle = titles[titles.length - 1];
  const printScale = lastDoc.printScale ?? 1;
  /**
   * ⚠️ **AND THE DIVISION IS ONLY TAKEN WHEN THE SCALE IS UNDER 1.**
   *
   *     if (scale < 1) { renderer.paper.setSize(w / scale, h / scale) }
   *     else renderer.paper.setSize(w, h)
   *
   * (`draw/set-paper-size.js:33-38`), where `w` and `h` were multiplied by the scale two
   * lines up. So the two operations cancel BELOW 1 and compound AT OR ABOVE it: a host
   * `{scale: 2}` page is 700x258.334 where `{scale: 0.5}` is 1400x174.167. Print is
   * always 0.75, so only the cancelling branch was ever exercised here and the asymmetry
   * read as an identity.
   */
  const scaleUp = printScale > 1
  /**
   * …and the WIDTH takes the same asymmetry — see `printH`.
   *
   * ⚠️ **AND THE TWO OPERATIONS DO NOT CANCEL, WHICH IS THE WHOLE POINT.** `(x * 0.75) /
   * 0.75` is not `x` in binary floating point, and abcjs writes exactly that expression:
   * `w` is multiplied by the scale at `set-paper-size.js:2` and `setSize` is handed
   * `w / scale` at `:37`. This read `wRaw` — the algebraic identity — and was one ULP out
   * on the root `width` of every print page whose sum is not exactly representable.
   * `printH` beside it already took the round trip, which is why the HEIGHT agreed and the
   * width did not.
   *
   * Measured rather than reasoned: applying `x * 0.75 / 0.75` to OUR value reproduces
   * abcjs's byte for byte — `196.31833333333333` to `196.3183333333333` and
   * `238.7183333333333` to `238.71833333333333`, in opposite directions.
   */
  const w = scaleUp ? wRaw * printScale : (wRaw * printScale) / printScale
  const printH =
    lastDoc.print === true
      ? Math.max(h * printScale, ABCJS_PX.printMinHeight) / printScale
      : printScale === 1
        ? h
        : scaleUp
          ? h * printScale
          : (h * printScale) / printScale;
  const printStyle =
    printScale === 1
      ? ""
      : ` style="transform: scale(${printScale},${printScale}); ` +
        `-webkit-transform: scale(${printScale},${printScale}); transform-origin: 0 0;"`;
  // The viewBox must widen with the page, or forcing the width would just scale the
  // music up to fill it instead of leaving the margin abcjs leaves.
  const viewWidth =
    options.pageWidth === undefined ? lastDoc.width : options.pageWidth / OUT;
  // viewBox carries the staff-space coordinate system, including the negative y above
  // the middle line, so nothing downstream has to know about the origin offset.
  const viewBox = `0 ${num(lastDoc.top)} ${num(viewWidth)} ${num(lastDoc.height)}`;

  /**
   * ABCJS'S ROOT ELEMENT, ATTRIBUTE FOR ATTRIBUTE — and it is what a browser's serializer
   * writes back out of the DOM abcjs built, which is why there is no `xmlns` (an inline
   * `<svg>` inherits it) and why `xmlns:xlink` is there instead.
   *
   * The `<style>` block and the `<title>` are abcjs's own, emitted on every render
   * (`write/renderer.js`), and they are byte-for-byte fixed text — a drag-in-progress
   * rule and an accessible label. Neither draws anything, and both are 300-odd bytes of
   * the contract.
   *
   * NO `viewBox`: abcjs draws in ABSOLUTE PIXELS. Ours carries a staff-space coordinate
   * system and scales it, which is why the whole body still differs after this — that is
   * the next and much larger piece, and the byte table is what will rank it.
   */
  if (abcjs) {
    return stampDefIds(
      `<svg xmlns:xlink="http://www.w3.org/1999/xlink" role="img" fill="currentColor" ` +
      `stroke="currentColor" ${
        // `ariaLabel: ''` suppresses the attribute outright — see `RenderOptions.ariaLabel`.
        options.ariaLabel === ""
          ? ""
          : `aria-label="${
              options.ariaLabel === undefined
                ? `Sheet Music${
                    lastTitle === undefined || lastTitle === ""
                      ? ""
                      : ` for &quot;${escapeText(lastTitle)}&quot;`
                  }`
                : escapeAttr(options.ariaLabel)
            }" `
      }width="${raw(w)}" height="${raw(printH)}"${printStyle}` +
      /**
       * **NO `viewBox`.** abcjs draws in ABSOLUTE PIXELS and writes none; the drawing above
       * is now emitted in pixels too, so there is nothing left for a view transform to do.
       *
       * This is what took 196 tests red when it was tried on its own: `tests/pixel-geometry.ts`
       * reads the `viewBox` to resolve our staff spaces, and every geometry gate is built
       * on it. Removing the attribute AND emitting pixels are one change, and together they
       * make the gates compare like with like instead of converting first.
       */
      `>` +
      // The TITLE element carries the same phrase with REAL quotes — it is text content,
      // where the `aria-label` is an attribute and the serializer escapes them there.
      [...titles]
        .reverse()
        .map(
          (t) =>
            `<style>${ABCJS_STYLE}</style>${
              // …and the `<title>` goes with it, because `setTitle` is INSIDE the same
              // guard. The `<style>` is not: `insertStyles` runs unconditionally.
              options.ariaLabel === ""
                ? ""
                : `<title>Sheet Music${
                    t === undefined || t === "" ? "" : ` for "${escapeText(t)}"`
                  }</title>`
            }`,
        )
        .join("") +
      (glyphDefs.size === 0
        ? ""
        : `<defs>${[...glyphDefs]
            .map(([name, id]) => `<path id="${id}" d="${outline(name).path}"/>`)
            .join("")}</defs>`) +
      // NO WRAPPER ROUND THE WHOLE DRAWING. abcjs's `fill` lives on the `<svg>` and its
      // outermost children are SIBLINGS: the meta-top group, then one staff-wrapper per
      // line, then the meta-bottom group. The `<g>` that used to be here was read as
      // abcjs's outer group and is in fact its `abcjs-meta-top`, which now sits with the
      // top text that fills it.
      parts.join("") +
      "</svg>"
    );
  }

  return stampDefIds(
    `<svg xmlns="http://www.w3.org/2000/svg"${abcjs ? "" : ` class="${escapeAttr(prefix)}"`} ` +
    // abcjs SETS `fill` ON THE `<svg>` ITSELF and wraps nothing round the music, so its
    // outermost child is the staff-wrapper. Ours carried an extra `<g fill>`, which put
    // every element ONE DEPTH deeper than abcjs's and made the very first contract row
    // differ — a difference no positional gate could express, since a group with no
    // transform moves nothing.
    `${abcjs ? 'fill="currentColor" ' : ""}` +
    `width="${num(w)}" height="${num(h)}" viewBox="${viewBox}">` +
    // Built while walking the music, so it can only be serialised now that the walk is
    // done — which is why `parts` is assembled first and the document assembled last.
    (glyphDefs.size === 0
      ? ""
      : `<defs>${[...glyphDefs]
          .map(([name, id]) => `<path id="${id}" d="${outline(name).path}"/>`)
          .join("")}</defs>`) +
    (abcjs ? parts.join("") : `<g fill="currentColor">${parts.join("")}</g>`) +
    `</svg>`
  );
}
