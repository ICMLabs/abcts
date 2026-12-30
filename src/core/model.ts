/**
 * Core music model.
 *
 * Deliberate representation choices:
 *  - Source offsets are UTF-16 (JS-native string indices), not UTF-8 bytes. This also
 *    makes them directly comparable to abcjs `startChar`/`endChar`.
 *  - An optional value is modelled as `| null`, never `?:`. `exactOptionalPropertyTypes`
 *    makes an omitted property and an explicit `undefined` different types; null sidesteps
 *    that and survives a JSON round-trip.
 */

import { ABCJS_KEYS } from './keys-abcjs.js'

// ─── Compatibility mode ──────────────────────────────────────────────────────

/**
 * Which dialect and which look abcts produces.
 *
 * - `abcjs-strict` — reproduce abcjs, INCLUDING its bugs. The default, because abcts
 *   exists to replace abcjs and a replacement whose default output differs from the
 *   thing it replaces is not one. Someone swapping the import should see their page
 *   unchanged; opting into corrections should be a choice they make.
 * - `abcjs-extended` — abcjs's parsing bugs fixed AND the engraving features abcm2ps and
 *   abc2svg have that abcjs lacks. One opt-in, not a ladder of them.
 *
 * The mode gates BEHAVIOUR, not just appearance. Where core deliberately departs from
 * abcjs — `+:` continuations, a dropped decoration, a spaced lyric hyphen — the
 * departure IS the mode, and strict reproduces abcjs instead.
 *
 * ⚠️ **THERE WERE THREE OF THESE AND `abcjs-extended` WAS NEVER A MODE** (owner's call,
 * 2026-09-04). It was meant to be the middle rung — the standard read correctly, with
 * conventional engraving — but **every mode branch in `src/` is `isStrict(mode)`**, one
 * comparison, this file. Not one site ever distinguished it from `extended`, so on all 691
 * corpus cases the two were byte-identical, and both intended tiers had landed in the same
 * bucket: the `+:`/`[U:`/`I:` parsing fixes beside the styled noteheads, tremolos,
 * three-quarter-tone glyphs and per-segment lyric fonts. A host asking for `abcjs-extended` got the
 * beyond-standard engraving too, and a host asking for `extended` got nothing extra.
 *
 * So the third name is gone rather than implemented, and the survivor is renamed
 * `abcjs-extended` to say what it is: abcjs, extended. `tests/mode-partition.test.ts` keeps
 * the two apart by NAMED behaviour, so the split cannot quietly collapse again.
 */
export type CompatibilityMode = 'abcjs-strict' | 'abcjs-extended'

export const defaultMode: CompatibilityMode = 'abcjs-strict'

/** True when the mode wants abcjs's behaviour rather than the standard's. */
export const isStrict = (mode: CompatibilityMode): boolean => mode === 'abcjs-strict'

// ─── Rational ────────────────────────────────────────────────────────────────
// Durations are exact rationals, never floats. This is a locked decision in
// the reference design and one of the abcjs bugs core exists to fix: abcjs stores
// duration as a double, so a triplet eighth is 0.041666666666666664.

// Iterative, not recursive: a non-finite input made the recursive form spin on NaN until
// the stack blew. Callers are validated too, but this is the last line of defence.
function gcd(a: number, b: number): number {
  let x = Math.abs(a)
  let y = Math.abs(b)
  while (y !== 0) {
    const t = y
    y = x % y
    x = t
  }
  return x
}

export interface Rational {
  readonly numerator: number
  readonly denominator: number
}

/** Always reduced with a positive denominator, so equality is structural. */
export function rational(numerator: number, denominator = 1): Rational {
  // Validated rather than assumed: ABC durations come from untrusted text, and an
  // overflowed digit run (`C` followed by 400 nines) arrives here as Infinity.
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator)) {
    throw new Error(
      `rational: numerator and denominator must be safe integers, got ${numerator}/${denominator}`,
    )
  }
  if (denominator === 0) throw new Error('rational: zero denominator')
  const sign = denominator < 0 ? -1 : 1
  const divisor = gcd(numerator, denominator) || 1
  return { numerator: (sign * numerator) / divisor, denominator: (sign * denominator) / divisor }
}

export const ratMul = (a: Rational, b: Rational): Rational =>
  rational(a.numerator * b.numerator, a.denominator * b.denominator)

export const ratEq = (a: Rational, b: Rational): boolean =>
  a.numerator === b.numerator && a.denominator === b.denominator

export const ratLt = (a: Rational, b: Rational): boolean =>
  a.numerator * b.denominator < b.numerator * a.denominator

/** Lossy — for comparison against abcjs goldens only, never for internal math. */
export const ratToNumber = (r: Rational): number => r.numerator / r.denominator

// ─── Pitch ───────────────────────────────────────────────────────────────────

export type DiatonicStep = 'c' | 'd' | 'e' | 'f' | 'g' | 'a' | 'b'

const STEPS: readonly DiatonicStep[] = ['c', 'd', 'e', 'f', 'g', 'a', 'b']
export const stepIndex = (step: DiatonicStep): number => STEPS.indexOf(step)

/** Numeric so it doubles as the semitone alteration. */
export const Accidental = {
  doubleFlat: -2,
  flat: -1,
  natural: 0,
  sharp: 1,
  doubleSharp: 2,
} as const
export type Accidental = (typeof Accidental)[keyof typeof Accidental]

export interface Pitch {
  readonly step: DiatonicStep
  /** Scientific octave — middle C is C4. */
  readonly octave: number
  /** `null` means "inherit from the key signature". Key resolution is deferred to engrave. */
  readonly accidental: Accidental | null
  /**
   * **THE LETTER AND OCTAVE MARKS EXACTLY AS WRITTEN**, without the accidental — `c,`,
   * `C`, `b'`. Absent when the pitch was not read from source (the DSL, a converter).
   *
   * It is NOT derivable from the pitch, which is the whole reason it is here: `c,` and `C`
   * are the same note and abcjs keeps whichever the writer typed. `el.name = line[index]`
   * then one `,` or `'` appended per mark (`abc_parse_music.js:1116-1147`), and it is what
   * a notehead's `data-name` carries (`create-note-head.js:34`). See `writtenNote`.
   */
  readonly written?: string
  /**
   * **`!style=x!` WRITTEN ON THIS HEAD, NOT ON THE CHORD** — and it is the ONE decoration
   * inside brackets that is not the chord's.
   *
   *     if (accent[0] > 0) { // If we found a style above, it modifies the individual
   *                          // pitch, not the entire chord.
   *       if (accent[1].indexOf("style=") === 0)
   *         el.pitches[el.pitches.length-1].style = accent[1].substr(6);
   *     }
   *
   * (`abc_parse_music.js:375-379`, abcjs's own comment.) Every other `!…!` inside a chord
   * goes onto `el.decoration`, the chord's list — see `chordDecoration`.
   *
   * The ENGRAVER reads it per head: `if (elem.pitches[p].style) c =
   * chartable[elem.pitches[p].style][-durlog]` (`abstract-engraver.js:679-681`), so
   * `[!style=harmonic!CEG]` draws ONE diamond and two ordinary heads.
   */
  readonly style?: NoteStyle
  /**
   * **A SLUR WRITTEN ON THIS HEAD, NOT ON THE ELEMENT** — `[(CE)G]` opens on the chord's
   * first pitch and closes on its second, and a grace group's `{(CD)}` does the same to its
   * own notes.
   *
   * abcjs numbers them at CHORD POSITION `p + 1` — 101, 201, … — where a mark on the
   * ELEMENT takes position 0 and a grace takes 20 (`tune-builder.js:723-790`). The two
   * cannot be one field: a slur round a whole chord belongs to no single head, and a slur
   * inside one belongs to exactly one. See `markSlurs`.
   */
  readonly slurStarts?: number
  readonly slurEnds?: number
  /**
   * The ACCIDENTAL as abcjs names it, when that is not derivable from `accidental` alone.
   *
   * `el.name = accMap[el.accidental] + el.name` (`abc_parse_music.js:1118`) and `accMap`
   * has SEVEN entries — `__ _ = ^ ^^` and the two quarter tones `_/` and `^/`
   * (`abc_parse_settings.js:147-155`). Our `Accidental` is a whole-semitone enum with the
   * deviation in `microtoneCents`, so a quarter tone would otherwise print its BASE sign.
   */
  readonly writtenAccidental?: string
}

export interface PitchClass {
  readonly step: DiatonicStep
  readonly accidental: Accidental
}

// ─── Key signature ───────────────────────────────────────────────────────────
// Derived from the circle of fifths, never stored as an accidental list.

/**
 * Canonical modes only. ABC's `ionian` and `aeolian` are accepted on input and folded to
 * `major`/`minor` by the parser, so two KeySignatures that denote the same key are always
 * structurally equal — the same guarantee `rational()` makes for durations.
 */
export type Mode = 'major' | 'mixolydian' | 'dorian' | 'minor' | 'phrygian' | 'locrian' | 'lydian'

/** One accidental written explicitly on a `K:` field, after the key and mode. */
export interface KeyAccidental {
  readonly step: DiatonicStep
  /** In QUARTER tones, so a half-sharp is 1 and a sharp is 2 — see `KeySignature.extra`. */
  readonly quarters: number
  /** Drawn where a SHARP on this letter goes: the natural G of `K:Hp`, at the top of the staff. */
  readonly high?: true
}

export interface KeySignature {
  readonly tonic: PitchClass
  readonly mode: Mode
  /**
   * `K: C ^/f _/B _A ^D` — accidentals written on the field itself, printed in the key
   * signature after the mode's own and inherited by every note on those steps.
   *
   * abcjs reads them with `getKeyAccidentals2` (`abc_tokenizer.js:283-340`), which accepts
   * `^`, `^^`, `^/`, `_`, `__`, `_/` and `=` before a note letter, and then REPLACES a
   * standard accidental on the same letter or appends
   * (`abc_parse_key_voice.js:320-350`). Held in QUARTER tones because the field can write
   * quarter sharps and flats that `Accidental` cannot.
   */
  readonly extra?: readonly KeyAccidental[]
  /**
   * `K:none` — no key signature at all. Distinct from C major, which also alters nothing
   * but IS a key: a renderer draws nothing here, and no step is implicitly altered.
   */
  readonly none: boolean
  /**
   * `K:HP` and `K:Hp`, the Highland bagpipe keys. Both sound F and C sharp and turn on
   * `%%bagpipes`; `Hp` prints them, with a natural G, and `HP` prints nothing.
   */
  readonly bagpipe?: 'HP' | 'Hp'
}

/** The signature `K:Hp` prints, in abcjs's order (`abc_parse_key_voice.js:251`). */
export const BAGPIPE_ACCIDENTALS: readonly KeyAccidental[] = [
  { step: 'g', quarters: 0, high: true },
  { step: 'f', quarters: 2 },
  { step: 'c', quarters: 2 },
]

// ─── Clef ────────────────────────────────────────────────────────────────────

/**
 * The letter a clef is built from. `percussion` and `none` are ABC's `clef=perc` and
 * `clef=none`, which carry no pitch reference at all.
 */
/**
 * `unknown` is `clef=<anything else>` — a name abcjs's own switch does not recognise.
 *
 * ⚠️ **AN UNKNOWN NAME IS STILL A CLEF, NOT A FALLBACK TO TREBLE.** `parseKey`'s clef arm
 * warns `Expected clef name. Found x`, BREAKS, and then falls straight through to
 * `multilineVars.clef = {type: clef.token, …}` with `foundClef = true`
 * (`abc_parse_key_voice.js:500-517`) — so the literal name becomes the clef's type.
 * `createClef` then finds no case for it, adds NO glyph, and puts a `type: "debug"` child
 * in its place (`create-clef.js:13-29`). Measured: abcjs draws no clef at all and the
 * element reserves a POINT AT PITCH 15 — 1.2756 pitch, 4.943px of page, constant across
 * `clef=x`, `clef=zzz`, `clef=q2` and both the `K:` and `V:` spellings.
 *
 * Ours fell back to the tune's clef and drew a TREBLE — a clef the user did not ask for.
 */
export type ClefShape = 'G' | 'F' | 'C' | 'percussion' | 'none' | 'unknown'

/**
 * A clef as shape plus the staff line it sits on, rather than a closed enum of named
 * clefs.
 *
 * The reference design models this as `enum Clef { treble, bass, alto, tenor, percussion, none }`,
 * which cannot express three clefs the corpus actually uses: ABC writes the baritone as
 * `bass3`, the mezzo-soprano as `alto2` and the soprano as `alto1`, and the `clefs`
 * fixture has all three. The digit in those names IS the staff line, so shape + line
 * covers every ABC clef including ones nobody named, and it makes staff position a
 * formula instead of a lookup table — see `middleLineIndex` in the renderer.
 */
export interface Clef {
  readonly shape: ClefShape
  /**
   * **THE TOKEN AS WRITTEN, KEPT ONLY WHEN abcjs DID NOT RECOGNISE IT** — `shape` is
   * `unknown` exactly then. `fixClef` rewrites `clef.type` from its own table and leaves it
   * ALONE on a miss (`abc_parse_key_voice.js:75-81`), so abcjs's parsed clef for `clef=q2`
   * reports `type: "q2"` — the letters, the digit and any `±8`, assembled by the arm that
   * warned about it (`:490-513`). Projecting a `treble` there was one fact showing as two
   * divergences: the wrong `type` AND a `clefPos` abcjs never assigns.
   */
  readonly name?: string
  /** Staff line the clef's reference pitch sits on, 1 = bottom line, 3 = middle. */
  readonly line: number
  /**
   * `clef=treble-8` — sounds an octave lower than written. A SOUNDING shift: it moves no
   * notehead, unlike `Voice.octaveShift`, whose written/sounding status is still open.
   */
  readonly octaveShift: number
  /**
   * `V:… middle=<pitch>` — the diatonic index that sits on the MIDDLE staff line, which
   * overrides the one the clef's shape and line imply. `null` when no `middle=` was given.
   *
   * abcjs's `clef.verticalPos`: a WRITTEN-position shift, not a sounding one, so unlike
   * `octaveShift` it moves noteheads. `clef=bass middle=d` puts D5 (index 36) on the middle
   * line where plain bass puts D3 (22), dropping that voice's high notes onto the staff.
   * Independent of `transpose=`, which is sounding-only and moves nothing on the page.
   */
  readonly middleOverride: number | null
  /**
   * `V:… stafflines=<n>` — how many staff lines to DRAW, 5 unless stated.
   *
   * A drawing count, not a coordinate system: notes keep their normal pitches and a
   * `stafflines=1` rhythm staff still reads as a treble staff with four of its lines
   * hidden. abcjs carries it on the clef for the same reason (`clef.stafflines`,
   * `abstract-engraver.js:182`) and leaves the staff's own top/bottom limits at the
   * five-line values — its `staff-group-element.js:53` records that as an open question,
   * and matching it is what keeps a short staff from re-spacing everything around it.
   */
  readonly staffLines: number
  /**
   * **WAS `stafflines=` ACTUALLY WRITTEN.** abcjs assigns `multilineVars.clef.stafflines`
   * ONLY from the token (`abc_parse_key_voice.js:429`, `parse/tune-builder.js:1009-1011`)
   * and `abstract-engraver.js:182` defaults an absent one to 5 at draw time — so `K:C
   * stafflines=5` and a bare `K:C` DRAW identically and publish different clef objects.
   *
   * Carried because the count alone cannot say: this had a `ponytail:` on the projection
   * reading "an EXPLICIT `stafflines=5` is indistinguishable from the default here …
   * neither corpus has one; give `Clef` a written-flag if one ever turns up."
   * `abcts-model-gaps.abc` writes two.
   */
  readonly staffLinesWritten?: true
}

/** Five, as every ABC clef is unless `stafflines=` says otherwise. */
export const DEFAULT_STAFF_LINES = 5

export const defaultClef: Clef = {
  shape: 'G',
  line: 2,
  octaveShift: 0,
  middleOverride: null,
  staffLines: DEFAULT_STAFF_LINES,
}

// ─── Meter ───────────────────────────────────────────────────────────────────

/**
 * `numeric`, `C`, `C|` — and the four tempus signs abcjs draws from `timesig.perfectum` & co.,
 * named as abcjs's own `meter.type` names them (`abc_parse_header.js:38-60`).
 */
export type MeterSymbol =
  | 'numeric'
  | 'common'
  | 'cut'
  | 'tempus_perfectum'
  | 'tempus_imperfectum'
  | 'tempus_perfectum_prolatio'
  | 'tempus_imperfectum_prolatio'

export interface Meter {
  readonly numerator: number
  readonly denominator: number
  readonly symbol: MeterSymbol
  /**
   * `M:2+3/8` — the numerator as WRITTEN, so it can be drawn as `2+3` rather than `5`.
   *
   * Absent for a plain meter. abcjs keeps the whole string and lays out one glyph per
   * character with a `+` between the terms, each `getSymbolWidth("+") + 2` wide
   * (`create-time-signature.js:12-16`) — 17.08px more prefix than a single digit on
   * `2+3/8`, which moves the music. `numerator` stays the SUM, since that is the bar's
   * duration either way.
   */
  readonly numeratorParts?: readonly number[]
  /**
   * **abcjs's `value` ARRAY, WHERE ONE FRACTION CANNOT SAY IT** — several terms
   * (`M:2/4 3/8`), a numerator with no denominator (`M:3`), a dotted numerator
   * (`M:3.2/8`). Drawn term by term, a `+` between (`create-time-signature.js:10-33`).
   * `numerator`/`denominator` stay `getMeterFraction`'s answer from the FIRST term, and
   * the missing denominator abcjs reads as `NaN` is 4 here.
   */
  readonly terms?: readonly { readonly num: string; readonly den?: string }[]
}

export const measureDuration = (m: Meter): Rational => rational(m.numerator, m.denominator)

// ─── Fonts ───────────────────────────────────────────────────────────────────

/**
 * A font named by `%%vocalfont` (or `I: vocalfont`), reduced to what can be DRAWN.
 *
 * `size` is in points, as the directive writes it — converted to staff spaces at layout,
 * so a change to the staff-space scale does not have to be chased through the parser.
 *
 * ponytail: the FACE is recorded but not emitted. Output asks for `font-family="serif"`
 * and lets the viewer supply the face, which is the same call the rest of the text layer
 * makes and the reason the width table is an estimate. Weight, style and size are what
 * Gonzato §4.1.4 actually distinguishes — Times-Roman 12, Times-Bold 16, Times-Italic 12
 * are three visibly different runs on those three axes alone. Emit `font-family` when
 * something needs a face that is not a serif, and expect the width estimate to be wrong
 * for it until there are real metrics.
 */
export interface LyricFont {
  readonly face: string
  /** Points, as written in the directive. */
  readonly size: number
  readonly bold: boolean
  readonly italic: boolean
  /**
   * `box` after the size — a frame round the text, on the eleven types abcjs allows it on
   * (`fontTypeCanHaveBox`, `abc_parse_directive.js:60`).
   *
   * It is a LAYOUT term, not decoration: `getTextSize` returns `height + padding * 4` and
   * `width + padding * 4` for a boxed font (`helpers/get-text-size.js:46-48`) with
   * `padding = size * fontboxpadding` (default 0.1), so the row or lane grows with it.
   * `%%partsfont box` costs a `P:` row 33px against the plain 24.
   */
  readonly box?: boolean
}

/**
 * The font types abcjs names, each `%%<type>font`.
 *
 * CHANGING vs GLOBAL is abcjs's own split (`abc_parse_directive.js:1019-1037`): the first
 * eleven can change mid-tune and belong on the element, the rest are tune-level. We record
 * both here; only `vocalfont` and `gchordfont` are stamped per element so far, and the
 * others take the last value, which is what a header-only directive means either way.
 * `barlabelfont`, `barnumberfont` and `barnumfont` are aliases of `measurefont`.
 */
export type AbcFontType =
  | 'gchordfont'
  | 'partsfont'
  | 'tripletfont'
  | 'vocalfont'
  | 'textfont'
  | 'annotationfont'
  | 'historyfont'
  | 'infofont'
  | 'measurefont'
  | 'repeatfont'
  | 'wordsfont'
  | 'composerfont'
  | 'subtitlefont'
  | 'tempofont'
  | 'titlefont'
  | 'voicefont'
  | 'footerfont'
  | 'headerfont'

/**
 * abcjs's own defaults, in POINTS (`abc_parse_directive.js:21-42`).
 *
 * A size reaches the page as `round(pt * 4 / 3)` px (`get-font-and-attr.js:28`), and the
 * eighteen defaults land on exactly seven distinct pixel sizes — which is why the golden
 * generator's height table has seven entries and covers every tune that sets no font.
 */
export const ABC_FONT_DEFAULT_PT: Readonly<Record<AbcFontType, number>> = {
  gchordfont: 12,
  partsfont: 15,
  tripletfont: 11,
  vocalfont: 13,
  textfont: 16,
  annotationfont: 12,
  historyfont: 16,
  infofont: 14,
  measurefont: 14,
  repeatfont: 13,
  wordsfont: 16,
  composerfont: 14,
  subtitlefont: 16,
  tempofont: 15,
  titlefont: 20,
  voicefont: 13,
  footerfont: 12,
  headerfont: 12,
}

/**
 * The point size `%%vocalfont` is understood to be changing FROM.
 *
 * 13, measured — abcjs's `formatting.vocalfont` reports size 13 when nothing has set one,
 * and this has to agree with it or every explicit size is scaled against the wrong
 * baseline. It is the DENOMINATOR in the pt-to-staff-space conversion, not a default that
 * anything gets compared against: a tune with no `%%vocalfont` has `lyricFont: null` and
 * never reaches this constant at all.
 *
 * That distinction is the safety property. A "differs from the default" guard is exactly
 * how a font change leaks into the measurement path of every font-free tune, and the
 * leak shows up as sub-pixel drift that only a snapshot suite catches.
 */
export const DEFAULT_VOCALFONT_PT = 13

/** One `%%center`, `%%text`, or `%%begintext` … `%%endtext` block. */
export interface FreeTextBlock {
  /** One entry per line. A `%%begintext` block is the only one that holds more than one. */
  readonly lines: readonly string[]
  /**
   * `%%center` centres on the STAFF width — 335, not the paper's 350 the title uses.
   * `%%text` and `%%begintext` sit at the left margin, `anchor: "start"`.
   */
  readonly align: 'center' | 'left'
  /**
   * **A `%%vskip` STANDING BEFORE THIS BLOCK, WHICH IS THE BLOCK'S OWN FIRST ROW.**
   * `pushLine` stamps a pending vskip onto whatever LINE is pushed next — a text line as
   * readily as a staff one (`tune-builder.js:904-908`) — and `FreeText(info, vskip)` opens
   * its row list with `if (vskip) rows.push({ move: vskip })` (`free-text.js:5-6`).
   *
   * Ours held it on the SYSTEM alone, so it was spent AFTER the text: the page total was
   * right to the digit on every rung and the text sat 20px high. **A SUM CANNOT SEE AN
   * ORDER**, for the sixth time on this branch. `%%text` then `%%vskip` is exact either
   * way, which is what says the rule is the order rather than the number.
   */
  readonly vskip?: number
  /**
   * A mid-tune `T:` — a SUBTITLE line, not free text. It takes `subtitlefont` and abcjs's
   * `spacing.subtitle` above it, and its own measured height below with no `* 1.1`
   * (`elements/subtitle.js`). Measured on a control pair: 27.05px against `%%text`'s 33.77.
   */
  readonly role?: 'text' | 'subtitle' | 'separator'
  /**
   * **A `%%begintext` BLOCK'S TEXT ENDS WITH A NEWLINE, BECAUSE EVERY LINE CONTRIBUTES
   * ONE.** abcjs builds it as `textBlock += line.trim() + "\n"` per line
   * (`abc_parse_directive.js:948-964`), so a block of one EMPTY line is `"\n"` and never
   * the empty string. Ours joined the lines WITH newlines instead of appending one to
   * each, which is the same string for every block except at its end — and all four
   * blocks in both corpora differ there.
   *
   * A `%%text` line is not built that way and carries no trailing newline, which is why
   * this is a flag on the block rather than a rule in the emitter.
   */
  readonly fromBlock?: true
  /**
   * **A MID-TUNE `T:` IS RICH TEXT, LIKE EVERY OTHER `T:`.** `setTitle` is handed
   * `parseFontChangeLine(theReverser(restOfLine))` and only THEN decides whether this is
   * the title or a subtitle (`abc_parse_header.js:14-22`, `:543`) — so a `$1bold$0`
   * inside one comes back as PHRASES either way. Ours ran the reverser and skipped the
   * font split for the subtitle branch alone, and published a flat string.
   */
  readonly rich?: RichText
  /**
   * `%%sep` — a horizontal rule, centred on the STAFF width, with a space above and below.
   * All three in POINTS and each `Math.round`ed at parse (`tune-builder.js:309`); bare
   * `%%sep` is 14 / 14 / 85 (`abc_parse_directive.js:883`). The rule itself costs no
   * height at all — `drawSeparator` paints at `renderer.y` and moves nothing — so the
   * line's whole cost is `above + below`, measured at 28 bare and 22 for `0.4cm` each way.
   */
  readonly separator?: { readonly above: number; readonly below: number; readonly length: number }
  /**
   * The directive line's own span — `{startChar: iChar, endChar: iChar + restOfString.length
   * + 7}` for `%%text` (`abc_parse_directive.js:983`), which is the whole line, and the
   * `T:` line's span for a mid-tune subtitle.
   *
   * ABSENT FOR `%%center`: `addCentered` takes no `info` at all
   * (`abc_parse_directive.js:986`), so abcjs's own row carries `startChar: undefined`.
   */
  readonly sourceRange?: SourceRange
}

/**
 * **THE BLOCK'S TEXT AS abcjs HOLDS IT** — one string, and a `%%begintext` block's every
 * line contributes its OWN newline (`FreeTextBlock.fromBlock`), so a block of one empty
 * line is `"\n"` and never the empty string.
 *
 * It is `info.text` on both surfaces abcjs publishes it through — the `tune.lines` entry
 * and the `nonMusic` row the engraver hangs on it, which is also what the row's selectable
 * carries (`draw/non-music.js:29`) — so ONE function serves both rather than two joins
 * drifting apart.
 */
export const freeTextOf = (block: FreeTextBlock): string =>
  block.fromBlock === true
    ? block.lines.map((l) => `${l}\n`).join('')
    : block.lines.join('\n')


// ─── Tempo ───────────────────────────────────────────────────────────────────

/**
 * A `Q:` field. Every part is optional because ABC allows each on its own:
 * `Q:1/4=120`, `Q:"Adagio"`, and `Q:"Allegro" 1/4=120` are all legal.
 */
export interface Tempo {
  /** The note value the rate counts — the `1/4` in `Q:1/4=120`. */
  readonly beatUnit: Rational | null
  /** Beats per minute. */
  readonly bpm: number | null
  /** A quoted direction BEFORE the rate — abcjs's `preString`, e.g. `Q:"Allegro" 1/4=120`. */
  readonly text: string | null
  /**
   * A quoted direction AFTER the rate — abcjs's `postString`.
   *
   * `Q:` takes a quote on either side of the rate and draws them on either side of the
   * mark: `[Q:"left" 1/4=170"right"]` prints `left ♩ = 170 right`
   * (`parse/abc_parse_header.js:257-330`, `write/draw/tempo.js:18-38`). Which side a lone
   * quote falls on is decided by POSITION, not by content — one written before the rate is
   * the pre-string even when it reads like a marking.
   */
  readonly postText?: string | null
  /**
   * **A LONE TEMPO WORD CARRIES A RATE AND DOES NOT PRINT IT.** `Q:"Adagio"` with nothing
   * else looks the word up in a 26-entry table and stamps `bpm` from it, with
   * `suppressBpm: true` so the mark still draws only the word
   * (`abc_parse_header.js:204-268`). So the tune SOUNDS at 68 and READS as "Adagio", and
   * a renderer that ignored the flag would print `Adagio ♩ = 68`.
   *
   * `ave-verum-corpus` is the case: every SVG gate was green on it while `getBpm` said
   * 180 — the default — because nothing in the audio corpus writes a bare tempo word.
   */
  readonly suppressBpm?: boolean
  /**
   * **`%%printtempo false` — THE MARK IS NOT DRAWN, AND THAT IS NOT THE SAME AS ABSENT.**
   *
   * `parseTempo` stamps `tempo.suppress = true` when `multilineVars.printTempo === false`
   * (`abc_parse_header.js:333-334`), and the engraver reads it in TWO places that behave
   * DIFFERENTLY:
   *
   *   • the HEADER tempo is skipped outright — `if (!this.tempoSet && tempo &&
   *     !tempo.suppress)`, so no element is built at all (`abstract-engraver.js:263`);
   *   • a MID-TUNE `[Q:]` still builds its `AbsoluteElement` and simply gets no
   *     `TempoElement` child — `if (!elem.suppress) abselem3.addFixedX(…)`
   *     (`:352-356`, under abcjs's own comment "For %%printtempo after initial header").
   *
   * So a suppressed mid-tune tempo is an EMPTY element that still takes its turn in the
   * stream and still spends its `minspacing`, where a suppressed header one is nothing.
   * The flag rides the tempo rather than the tune because the directive is running state:
   * `%%printtempo` between two `Q:` fields governs only the second.
   */
  readonly suppress?: boolean
}

// ─── Events ──────────────────────────────────────────────────────────────────

/** Notehead shape, set by `!style=…!` or `K: style=…`. */
export type NoteStyle = 'normal' | 'x' | 'harmonic' | 'triangle' | 'rhythm'

/** Membership in a tuplet group. `number` is the p in `(p`, drawn over the bracket. */
export interface TupletMark {
  /** Tune-unique id, so adjacent tuplets of the same size stay distinguishable. */
  readonly group: number
  readonly number: number
  /**
   * **DOES THIS EVENT OPEN THE GROUP?** — abcjs's `startTriplet`, which it sets on the note
   * the `(p` was written before (`abc_parse_music.js`) and reads in exactly one place:
   * `BeamElem` multiplies by the tuplet ratio only `if (firstElement.startTriplet)`
   * (`write/creation/elements/beam-element.js:31-36`), so a beam whose first note OPENS a
   * tuplet classes on the SOUNDING duration and one whose first note merely belongs to it
   * classes on the NOTATED one.
   *
   * ⚠️ **IT IS A PROPERTY OF THE EVENT AND MUST NOT BE RE-DERIVED.** The renderer used to
   * infer it — "the first member of this group I have seen" — inside the per-MEASURE
   * builder, so a tuplet crossing a barline opened a second time and the beam after the bar
   * classed `abcjs-d0-083` where abcjs writes `abcjs-d0-125` (`(3CD|EFGA|`,
   * `bars-graces-and-groups` tune 19). The set that tracked it was reset per measure, which
   * no amount of widening could fix: only the parser knows where the `(p` stood.
   */
  readonly opens?: true
  /**
   * **DOES THIS EVENT CLOSE IT?** — abcjs's `endTriplet`, set on the member that brings
   * `tripletNotesLeft` to zero (`abc_parse_music.js:540-545`), and **a group that never
   * gets one DRAWS NOTHING AT ALL**: no bracket, no number, no reserved lane. `(3CD|` is
   * two ordinary eighths in abcjs and `(9CDEF|` four, where this engine drew a bracket over
   * each — 19.4px of page on a shape a user makes by typing `(3` and stopping.
   *
   * Measured on a ladder (`(3CDE|` closes, `(3CD|` and `(4CDE|` do not), and it is the same
   * rule an ENDING has: "an ending with no `end` emits nothing", which this repo had already
   * ported for the volta and not for the tuplet.
   */
  readonly closes?: true
}

/** A compound meter beats in threes — 6/8, 9/8, 12/8 — which changes the default tuplet q. */
export const isCompoundMeter = (m: Meter): boolean =>
  m.numerator % 3 === 0 && m.numerator > 3 && [4, 8, 16].includes(m.denominator)

export interface Note {
  /**
   * **A TIE THE `-` REACHED BACK FOR, WHICH DRAWS AND DOES NOT CARRY.**
   * `addTieToLastNote` writes `el.pitches[0].startTie = {}` and **nothing else**
   * (`tune-builder.js:162-172`) — where a `-` read inside the note's own token goes through
   * `core.startTie`, which the caller turns into `setIsInTie(true)`
   * (`abc_parse_music.js:537`). So the voice-level carry is opened by a tie written AFTER
   * the note and NOT by one written after the BARLINE, and the difference shows the moment
   * a REST follows: `C -z D|` closes on the rest and `C|-z C|` closes on nothing at all.
   *
   * Two more properties of that function, both here: it ties `pitches[0]` ALONE (its own
   * TODO asks "if this is a chord, which note?"), so `[CE]|-D|` ties the C and not the E;
   * and it searches `tune.lines[tune.lineNum]` — THIS LINE's voice — so it cannot reach
   * across a line break, and a rest it meets on the way stops it rather than being skipped.
   */
  readonly tieReachedBack?: true
  /**
   * **A `-` WRITTEN BEFORE THIS EVENT RATHER THAN AFTER THE ONE BEFORE IT.** `getCoreNote`
   * starting on a `-` is in state `startSlur`, and its arm does TWO things
   * (`abc_parse_music.js:1221-1226`): `addTieToLastNote` — which is `tieLast` here — and
   * `el.endTie = true` on the element it is building. The caller turns that into
   * `setIsInTie(true)` BEFORE it tests `isInTie` for the same element
   * (`:495`, `:529`), so **the note the `-` precedes closes the tie itself**, whether or
   * not anything opened one.
   *
   * That is what makes `-CDEF|`, `CDEF|-GABc|`, `C2 -D2|` and `C2|[-1 D2|]` all give the
   * note after the `-` an `endTie` — a whole family of the tune-object oracles. The back
   * half (`tieLast`) was ported when the row was about the C; this is the forward half.
   */
  readonly tieLeading?: true
  readonly type: 'note'
  readonly pitch: Pitch
  /** Sounding duration — includes tuplet scaling. */
  readonly duration: Rational
  /** Written duration — length and dots, excluding any tuplet ratio. */
  readonly notatedDuration: Rational
  /** `-` ties this event into the next; they sound as one. */
  readonly tiedToNext: boolean
  /**
   * `.-` and `.(` — a DOTTED tie and a DOTTED slur, drawn as a dashed open curve rather
   * than a filled lens (`draw/tie.js:89-95`). The leading `.` is NOT a staccato: abcjs's
   * decoration lexer breaks out of the `case '.'` when `(` or `-` follows
   * (`abc_parse_music.js:783-786`), and the flag rides on the ELEMENT, one for the tie it
   * starts and one for the slurs opening on it (`:896`, `:1062-1066`).
   */
  readonly tieDotted?: boolean
  readonly slurDotted?: boolean
  /** How many slurs open on this event, and how many close on it. */
  readonly slurStarts: number
  readonly slurEnds: number
  /** `{gfe}` ornament pitches played before this event; empty means none. */
  readonly graceNotes: readonly GracePitch[]
  /** Shared id across a beamed run; null when this event beams with nothing. */
  readonly beamGroup: number | null
  /** First-verse syllable sung on this event, if any. */
  readonly lyric: string | null
  readonly lyricSourceRange: SourceRange | null
  /**
   * The `%%vocalfont` in force when THIS SYLLABLE's line was parsed; null for the
   * default. Per note because one lyric line can carry several fonts — see `LyricFont`.
   */
  readonly lyricFont: LyricFont | null
  /**
   * `_` in a `w:` line — this note CONTINUES the previous syllable rather than being
   * wordless. Distinct from `lyric: null` with `lyricMelisma: false`, which is `*`:
   * genuinely nothing sung here.
   *
   * A renderer draws an extension line under a melisma, in NON-STRICT modes only — abcjs
   * draws no line and prints the `_` literally, so strict does too. See
   * `lyricMelismaStart`.
   *
   * CORRECTED: this said the line "must span the full horizontal extent the note
   * OCCUPIES — a whole note is wider than a half — rather than stopping at the next
   * notehead's x". That is the one geometry Gould singles out as wrong. *Behind Bars*
   * p.447 puts the endpoint at the last written NOTE rather than at the end of that
   * note's duration, and prints the over-long form as a captioned example of the
   * mistake to avoid — so the error was the documented one. The endpoint is
   * the last held NOTEHEAD's right edge. Two independent engines both landed there.
   */
  readonly lyricMelisma: boolean
  /**
   * Set on the syllable a melisma run HOLDS — the note carrying `lyric`, not the held
   * notes carrying `lyricMelisma`.
   *
   * Both ends are needed and neither implies the other locally: the syllable knows the
   * text and where the line starts, the holds know where it stops. Recorded at parse
   * because it is structural, and consumed differently per mode — strict prints a literal
   * `_` after the syllable the way abcjs does, non-strict suppresses it and strokes a line.
   */
  readonly lyricMelismaStart: boolean
  /** Verses 2..n, parallel and positional — null where a verse skips this event. */
  readonly extraVerses: readonly (string | null)[]
  /**
   * `lyricMelismaStart` for verses 2..n, parallel to `extraVerses`.
   *
   * abcjs appends the divider to EVERY verse of a note, not to the first —
   * `elem.lyric.forEach(ly => lyricStr += ly.syllable + div + "\n")`
   * (`abstract-engraver.js:769-774`) — so `w:a_ b` over `w:e_ f` prints `e_` on the
   * second row as well. Tracking the flag on verse 1 alone dropped it, which
   * `scripts/zzledger.mjs` measured as a strict-mode byte divergence.
   */
  readonly extraVerseMelismaStarts: readonly boolean[]
  readonly style: NoteStyle
  /**
   * **THE `!style=x!` DECORATION ALONE**, where `style` is the effective one — the
   * decoration's if it wrote one, and the voice's standing `K: style=` otherwise.
   *
   * abcjs keeps only the decoration on the element (`el.style = ret[1].substring(6)`,
   * `abc_parse_music.js:228`); a `K: style=` never reaches a note at all, it becomes the
   * line's own `style` element. So the two cannot be one field: `U:n = !style=normal!`
   * inside a `rhythm` voice writes `normal` explicitly, and "differs from the default" is
   * not the test. `resolveStyle` already answers null for absent.
   */
  readonly styleMark?: NoteStyle
  /**
   * Microtonal detune in cents from a fractional accidental — `^/` is +50, `_/` is -50,
   * `^3/2` is +150. The printed accidental stays the base sign; this is the sounding
   * deviation, realized as a MIDI pitch bend. 0 means none.
   */
  readonly microtoneCents: number
  readonly tuplet: TupletMark | null
  /** `"Am7"` printed above the staff, if one precedes this event. */
  readonly chordSymbol: string | null
  readonly chordSymbolSourceRange: SourceRange | null
  /**
   * The `%%gchordfont` in force where this event was written, or null while none has been.
   *
   * PER EVENT because abcjs makes it a CHANGING font (`abc_parse_directive.js:1019-1029`,
   * `getChangingFont`) — `visual-tablature-17` sets it four times between music lines and
   * each staff's chord symbols take the size in force above them.
   */
  readonly chordFont: LyricFont | null
  /**
   * **THE RUNNING `%%…font` SET WHEN A MID-LINE DIRECTIVE CHANGED IT**, absent otherwise.
   *
   * `addFormattingOptions` reads `multilineVars.<font>` at the moment each element is
   * appended (`abc_parse.js:120-138`), so what a note publishes as `fonts` is the RUNNING
   * value, compared against the header's. Everywhere else that value changes on a line of
   * its own and the LINE-level delta says it — which is why the projection carried a
   * `ponytail:` reading "an inline `[I:gchordfont …]` mid-line would need the running
   * value per EVENT; neither corpus writes one." `abcts-model-gaps` tune 5 writes one.
   */
  readonly runningFonts?: Readonly<Partial<Record<AbcFontType, LyricFont>>>
  /**
   * **`%%vocal` / `%%dynamic` / `%%gchord` / `%%ornament` / `%%volume`, IN FORCE AT THIS
   * ELEMENT** — abcjs's five `positionChoices` directives (`abc_parse_directive.js:824-828`,
   * `751`), absent while every one of them is `auto`.
   *
   * The same running-state shape `runningFonts` has and for the same reason:
   * `addFormattingOptions` reads `multilineVars.<x>Position` as each element is appended
   * (`abc_parse.js:120-138`), so a directive part-way down a tune governs only what follows
   * it. ⚠️ **AND `auto` IS NOT A VALUE THAT TRAVELS** — the arm is
   * `if (this.vocalPosition !== 'auto') addPositioning(…)`, so an explicit `%%vocal auto`
   * publishes nothing and the engraver takes its own default, which is NOT always the same
   * answer as the matching explicit word.
   */
  readonly positioning?: Readonly<Partial<Record<PositionKind, ElementPosition>>>
  /** `!trill!`, `.` staccato, and the shorthand letters. */
  /**
   * **`!class=name!` IS NOT A DECORATION** — `abc_parse_music.js:227-231` handles it in
   * the same `if` as `!style=…!` and stamps `el.extraClass`. It is styling only: under
   * `add_classes` `endGroup` appends it to the element group's generated class
   * (`draw/group-elements.js:45-59`), and with no classes at all it is dropped, because
   * that append happens inside `if (c)`.
   */
  readonly extraClass?: string
  readonly decorations: readonly string[]
  /** Parallel to `decorations`. */
  readonly decorationSourceRanges: readonly SourceRange[]
  /** `"^above"` / `"_below"` free text, which is NOT a chord symbol. */
  readonly annotations: readonly string[]
  /** Parallel to `annotations`. */
  readonly annotationSourceRanges: readonly SourceRange[]
  readonly sourceRange: SourceRange
}

/**
 * A grace note — a pitch plus the LENGTH it was written with.
 *
 * `{B2c/d/}` is three graces of 2, 1/2 and 1/2, and abcjs spends them proportionally:
 * `multiplier = companionDuration / 2 / graceDuration` over their SUM, then each grace
 * takes `its own duration × multiplier` (`abc_midi_flattener.js:691-714`). Because the
 * multiplier normalises, only the RATIOS matter and the unit note length cancels — which
 * is why this is a bare multiplier and not a duration.
 *
 * `1` when the grace wrote no length at all, which is every grace in the corpus but one.
 * The engraver does not read it: abcjs draws every grace as the same small head.
 */
export interface GracePitch extends Pitch {
  readonly length: Rational
  /**
   * **THE SLASH BELONGS TO THE GRACE NOTE IT PRECEDES, AND ANY OF THEM CAN HAVE ONE.**
   * abcjs re-declares `var acciaccatura = false` at the TOP of every iteration of the
   * group's own loop, so a `/` wherever a note is expected marks THAT note
   * (`abc_parse_music.js:686-697`), and `addGraceNotes` draws one `flags.ugrace` per
   * flagged head (`abstract-engraver.js:501-505`).
   *
   * ⚠️ **AND `{A/B}` IS NOT ONE OF THEM.** `getCoreNote` reads a length greedily, so the
   * `/` after `A` is `A`'s duration — a half-length grace — and the group has NO slash at
   * all. `{A /B}` does, because the space ends `A` and the next iteration opens on the `/`.
   * This carried a `ponytail:` calling `{A/B}` "a flag per note, and nothing in either
   * corpus writes one"; the premise was wrong and the shape it predicted is right for the
   * spelling beside it.
   */
  readonly acciaccatura?: true
  /**
   * **A SPACE AFTER A GRACE NOTE ENDS ITS BEAM**, exactly as one after an ordinary note
   * does. abcjs reaches it two ways and they agree: `getCoreNote` sets `end_beam` when a
   * complete note is followed by whitespace (`abc_parse_music.js:1243-1246`, copied onto
   * `endBeam` at `:714-716`), and the group loop's else-arm sets it on the PREVIOUS grace
   * when the space is what it lands on (`:719-723`).
   *
   * Ours skipped the space silently, so `{A /B}` published no `endBeam` at all.
   */
  readonly endBeam?: true
  /**
   * **A `-` INSIDE A GRACE GROUP TIES ONE GRACE TO THE NEXT**, and the group carries the
   * state itself: `var inTie = false` is declared OUTSIDE the group's loop, `getCoreNote`
   * puts `startTie` on the grace whose `-` it read, and the NEXT iteration takes
   * `note.endTie = true` from it (`abc_parse_music.js:685-712`).
   *
   * So `{a-a}` is `startTie` then `endTie`, `{a-a-a}` gives the middle grace BOTH, and
   * the two ends need not share a pitch — `{a-b}` ties `a` to `b`, because the carry is
   * positional and nothing compares them.
   *
   * ⚠️ **AND A TRAILING `{a-}` KEEPS ITS `startTie` WITH NOTHING TO CLOSE IT.** The flag
   * is written before the group ends and abcjs never withdraws it; the main note that
   * follows takes no `endTie`, so the tie is declared and never drawn.
   *
   * ⚠️ **AND A LEADING `-` IS A DIFFERENT MECHANISM** — `{a.-a}` gives the second grace an
   * `endTie` that abcjs writes FIRST in the object, because `getCoreNote` read the `-`
   * before the pitch rather than after it. Measured, not built: see the checkpoint.
   */
  readonly startTie?: true
  /** The other end of the rule above. */
  readonly endTie?: true
  /**
   * **A `)` WRITTEN AFTER A GRACE GROUP CLOSES ON THE LAST GRACE, NOT ON THE NOTE**, and a
   * `(` inside one opens on the grace it precedes. Both are `Pitch.slurStarts`/`slurEnds`
   * now — the same two counts a chord's own head carries, because abcjs numbers them the
   * same way and only the CHORD POSITION differs: 20 for a grace, `p + 1` for a head.
   *
   * abcjs's parser puts the close there — `(f3 {a})y` gives the grace
   * `{"pitch":12,"name":"a","endSlur":[101]}` — and `addSlursAndTies` runs for grace notes
   * as well as pitches (`abstract-engraver.js:498`, `:728`), so the curve's `anchor2` is
   * the GRACE head. It never runs for a rest, which is why the `y` spacer after it closes
   * nothing at all.
   */
}

export type RestKind = 'normal' | 'invisible' | 'multiMeasure' | 'invisibleMultiMeasure' | 'spacer'

export interface Rest {
  /**
   * **A `-` AFTER A REST OPENS A TIE, AND THE REST CARRIES THE FLAG.** `el.rest.startTie =
   * core.startTie` and the caller then runs `setIsInTie(true)` for `core.startTie` like any
   * note's (`abc_parse_music.js:519, 537`), so `z-C|` gives the REST a `startTie` and the C
   * an `endTie` — and abcjs DRAWS nothing for it, there being no head to hang a curve on.
   *
   * ⚠️ **THE REACH-BACK IS THE OTHER DIRECTION AND A REST REFUSES IT**: `getLastNote`
   * returns the last `el_type === 'note'` and `addTieToLastNote` fails its `el.pitches`
   * guard, so `C z|-D|` ties nothing at all. See `Note.tieReachedBack`.
   */
  readonly tiedToNext?: true
  /** A `-` written BEFORE this event — see `Note.tieLeading`. */
  readonly tieLeading?: true
  readonly type: 'rest'
  readonly duration: Rational
  readonly notatedDuration: Rational
  /**
   * **THE PARSER'S WHOLE-REST RULE ALREADY FIRED** — `el.duration === 1 &&
   * durationOfMeasure <= 1` (`abc_parse_music.js:549-555`), which sets the type AND
   * rewrites the duration to the measure's.
   *
   * Carried rather than re-derived, because the rewrite DESTROYS its own test: once
   * `notatedDuration` is the measure's, "was this written as a whole note" cannot be asked
   * again. `M:6/8 L:1/4 z4` is a whole note in a three-quarter bar and reads 0.75 after.
   *
   * The ENGRAVER has a SECOND rule — `measureLength === duration`
   * (`abstract-engraver.js:812`) — which is not this one and fires on different rests.
   */
  readonly wholeRest?: true
  /**
   * **A STAND-IN, NOT SOMETHING ANYONE WROTE.** `resolveOverlays` fills the measures an `&`
   * layer does not sing in with invisible rests — one summed rest for a measure on the
   * layer's own line, one per note for a line back-filled from a later `&` — so that the
   * layer is a VOICE for its whole line rather than a fragment (`core/overlays.ts`).
   *
   * It carries the span of the note or barline it stands in for, exactly as abcjs's does,
   * which is why the projection cannot tell it from a written rest by its range alone and
   * reads this flag instead.
   */
  readonly overlayPad?: boolean
  /**
   * The note this pad stands in for, when it is a BACK-FILL rather than a whole measure.
   *
   * abcjs's back-filled rest copies the note's `startChar`/`endChar` — and abcjs's spans are
   * the TOKENIZER's, which swallow a note's trailing whitespace where our model's raw range
   * does not. So the span a host must see is the PROJECTED one of the note this mirrors,
   * not this rest's own; the reference is what makes that lookup possible.
   */
  readonly overlayMirrors?: MusicEvent
  /**
   * Shared id across a beamed run — a rest INSIDE one is a member of it.
   *
   * `BeamElem.add` takes every element the group covers and only tracks `allrests`
   * separately; a rest's `minpitch`/`maxpitch` are `restpitch` — 7, or 11 when the stems
   * are up and 3 when they are down (`abstract-engraver.js:559-560`) — and they feed the
   * beam's `min`/`max` like any note's. `ragtime-nightingale` beams `[de]/4[de]/4 x/4
   * [de]/4[de]/4` with the stems up, so the invisible rest reports pitch 11 and lifts the
   * whole beam two pitch above the `de` chords that surround it.
   *
   * Optional because only the beam pass reads it, and null for a rest that beams with
   * nothing.
   */
  readonly beamGroup?: number | null
  readonly kind: RestKind
  /**
   * `!fermata!z4` is idiomatic, so a rest does carry decorations — but not ties, slurs or
   * lyrics, none of which apply to silence.
   */
  /**
   * **`!class=name!` IS NOT A DECORATION** — `abc_parse_music.js:227-231` handles it in
   * the same `if` as `!style=…!` and stamps `el.extraClass`. It is styling only: under
   * `add_classes` `endGroup` appends it to the element group's generated class
   * (`draw/group-elements.js:45-59`), and with no classes at all it is dropped, because
   * that append happens inside `if (c)`.
   */
  readonly extraClass?: string
  readonly decorations: readonly string[]
  readonly decorationSourceRanges: readonly SourceRange[]
  /**
   * …AND A CHORD SYMBOL, which is NOT the same question. abcjs runs `addChord` over every
   * abselem's `elem.chord` regardless of type (`abstract-engraver.js:853`), so `"Eb7"z`
   * prints the chord over the rest and reserves the whole chord lane for it — 22.4px of
   * staff on a tune that opens that way, and the mark itself lost outright before this.
   */
  readonly chordSymbol: string | null
  readonly chordSymbolSourceRange: SourceRange | null
  readonly chordFont: LyricFont | null
  /**
   * **THE RUNNING `%%…font` SET WHEN A MID-LINE DIRECTIVE CHANGED IT**, absent otherwise.
   *
   * `addFormattingOptions` reads `multilineVars.<font>` at the moment each element is
   * appended (`abc_parse.js:120-138`), so what a note publishes as `fonts` is the RUNNING
   * value, compared against the header's. Everywhere else that value changes on a line of
   * its own and the LINE-level delta says it — which is why the projection carried a
   * `ponytail:` reading "an inline `[I:gchordfont …]` mid-line would need the running
   * value per EVENT; neither corpus writes one." `abcts-model-gaps` tune 5 writes one.
   */
  readonly runningFonts?: Readonly<Partial<Record<AbcFontType, LyricFont>>>
  /**
   * **`%%vocal` / `%%dynamic` / `%%gchord` / `%%ornament` / `%%volume`, IN FORCE AT THIS
   * ELEMENT** — abcjs's five `positionChoices` directives (`abc_parse_directive.js:824-828`,
   * `751`), absent while every one of them is `auto`.
   *
   * The same running-state shape `runningFonts` has and for the same reason:
   * `addFormattingOptions` reads `multilineVars.<x>Position` as each element is appended
   * (`abc_parse.js:120-138`), so a directive part-way down a tune governs only what follows
   * it. ⚠️ **AND `auto` IS NOT A VALUE THAT TRAVELS** — the arm is
   * `if (this.vocalPosition !== 'auto') addPositioning(…)`, so an explicit `%%vocal auto`
   * publishes nothing and the engraver takes its own default, which is NOT always the same
   * answer as the matching explicit word.
   */
  readonly positioning?: Readonly<Partial<Record<PositionKind, ElementPosition>>>
  readonly annotations: readonly string[]
  readonly annotationSourceRanges: readonly SourceRange[]
  /**
   * …AND ITS GRACE NOTES, for the same reason and by the same line. `createNote` calls
   * `addGraceNotes` OUTSIDE its rest/note branch — `if (elem.gracenotes !== undefined)` at
   * `abstract-engraver.js:834`, after both arms have run — so `{a}z` and `{a}y` engrave
   * their graces exactly as `{a}c` does.
   *
   * This field's absence used to be justified here in so many words: "not ties, slurs,
   * grace notes or lyrics, none of which apply to silence." Three of those four are right.
   * The fourth was reasoned rather than measured, and abcjs draws the note: `(f3 {a})y`
   * came out one notehead short and 9.6px high on every axis that reads the staff.
   */
  readonly graceNotes: readonly GracePitch[]
  readonly tuplet: TupletMark | null
  /**
   * **A `)` CLOSES ON A REST AND A `(` DOES NOT OPEN ON ONE**, which is not symmetry anyone
   * would guess and is one line of abcjs: the rest arm assigns both
   * (`abc_parse_music.js:516-518`) and then `delete el.startSlur` runs unconditionally four
   * lines later (`:527`), where nothing deletes `endSlur`. So `(Cz)` puts `endSlur: [101]`
   * on the REST element and `(zC)` opens nothing at all — the `)` on the note after it
   * invents its own label out of `addEndSlur`'s last arm.
   *
   * There is deliberately no `slurStarts` here. See `markSlurs`.
   */
  readonly slurEnds?: number
  /**
   * How many BARS a `Z`/`X` stands for — the number printed over the multi-measure bar.
   * Zero for every other rest. abcjs keeps it as `rest.text` and draws it at pitch 16
   * (`abstract-engraver.js:596`).
   */
  readonly measureCount: number
  readonly sourceRange: SourceRange | null
}

/**
 * Notes sounding simultaneously — one event, N pitches.
 *
 * Both references group rather than flatten,
 * and grouping is what makes per-note audition possible: a consumer iterates `pitches` to
 * audition one notehead, or plays them together for the chord. Flattening to N separate
 * notes would lose the simultaneity that distinguishes a chord from a melody.
 */
export interface Chord {
  /** A tie the `-` reached back for — see `Note.tieReachedBack`. */
  readonly tieReachedBack?: true
  /** A `-` written BEFORE this event — see `Note.tieLeading`. */
  readonly tieLeading?: true
  readonly type: 'chord'
  readonly pitches: readonly Pitch[]
  readonly duration: Rational
  readonly notatedDuration: Rational
  /** `-` ties this event into the next; they sound as one. */
  readonly tiedToNext: boolean
  /**
   * Which of `pitches` carry a `-` of their OWN, in the same order — `[B-eg-b-]`.
   *
   * **THE `-` IS A PROPERTY OF THE PITCH.** `addSlursAndTies` is called once per pitch with
   * `pitchelem.startTie` (`abstract-engraver.js:737, 903-916`), so a chord can tie three of
   * its four heads. Absent when every head ties or none does — `[ceg]-` sets `tiedToNext`
   * instead, which is the whole-chord form the audio already understands.
   *
   * **MEASURED THROUGH BOTH ENGINES AND GATED** — `tests/chord-tie.test.ts` carries the
   * three controls and abcjs's algorithm (`abc_midi_flattener.js:287-325`: per-PITCH
   * duration, the tied head NULLED out of the later element, `element.duration` deleted).
   *
   * ✅ **THE FLATTENER READS THIS SINCE 2026-08-22, AND SINCE 2026-09-09 IT READS IT THE
   * WAY abcjs DOES.** A mark INSIDE the bracket is `multilineVars.inTieChord[position]`,
   * which only the chord loop reads, where a mark AFTER it is `isInTie`, which the next
   * element reads whatever it is (`abc_parse_music.js:381-386` against `:529-536`). So
   * this list is positional and waits for the next CHORD however far away, and
   * `tiedToNext` is the after-bracket mark alone — `[C-E-]` is NOT `[CE]-`, which this
   * parser used to collapse. See `chordTies` in `src/audio/flatten.ts`.
   */
  readonly tiedPitches?: readonly boolean[]
  /**
   * `.-` and `.(` — a DOTTED tie and a DOTTED slur, drawn as a dashed open curve rather
   * than a filled lens (`draw/tie.js:89-95`). The leading `.` is NOT a staccato: abcjs's
   * decoration lexer breaks out of the `case '.'` when `(` or `-` follows
   * (`abc_parse_music.js:783-786`), and the flag rides on the ELEMENT, one for the tie it
   * starts and one for the slurs opening on it (`:896`, `:1062-1066`).
   */
  readonly tieDotted?: boolean
  readonly slurDotted?: boolean
  /** How many slurs open on this event, and how many close on it. */
  readonly slurStarts: number
  readonly slurEnds: number
  /** `{gfe}` ornament pitches played before this event; empty means none. */
  readonly graceNotes: readonly GracePitch[]
  /** Shared id across a beamed run; null when this event beams with nothing. */
  readonly beamGroup: number | null
  /** First-verse syllable sung on this event, if any. */
  readonly lyric: string | null
  readonly lyricSourceRange: SourceRange | null
  /**
   * The `%%vocalfont` in force when THIS SYLLABLE's line was parsed; null for the
   * default. Per note because one lyric line can carry several fonts — see `LyricFont`.
   */
  readonly lyricFont: LyricFont | null
  /**
   * `_` in a `w:` line — this note CONTINUES the previous syllable rather than being
   * wordless. Distinct from `lyric: null` with `lyricMelisma: false`, which is `*`:
   * genuinely nothing sung here.
   *
   * A renderer draws an extension line under a melisma, in NON-STRICT modes only — abcjs
   * draws no line and prints the `_` literally, so strict does too. See
   * `lyricMelismaStart`.
   *
   * CORRECTED: this said the line "must span the full horizontal extent the note
   * OCCUPIES — a whole note is wider than a half — rather than stopping at the next
   * notehead's x". That is the one geometry Gould singles out as wrong. *Behind Bars*
   * p.447 puts the endpoint at the last written NOTE rather than at the end of that
   * note's duration, and prints the over-long form as a captioned example of the
   * mistake to avoid — so the error was the documented one. The endpoint is
   * the last held NOTEHEAD's right edge. Two independent engines both landed there.
   */
  readonly lyricMelisma: boolean
  /**
   * Set on the syllable a melisma run HOLDS — the note carrying `lyric`, not the held
   * notes carrying `lyricMelisma`.
   *
   * Both ends are needed and neither implies the other locally: the syllable knows the
   * text and where the line starts, the holds know where it stops. Recorded at parse
   * because it is structural, and consumed differently per mode — strict prints a literal
   * `_` after the syllable the way abcjs does, non-strict suppresses it and strokes a line.
   */
  readonly lyricMelismaStart: boolean
  /** Verses 2..n, parallel and positional — null where a verse skips this event. */
  readonly extraVerses: readonly (string | null)[]
  /**
   * `lyricMelismaStart` for verses 2..n, parallel to `extraVerses`.
   *
   * abcjs appends the divider to EVERY verse of a note, not to the first —
   * `elem.lyric.forEach(ly => lyricStr += ly.syllable + div + "\n")`
   * (`abstract-engraver.js:769-774`) — so `w:a_ b` over `w:e_ f` prints `e_` on the
   * second row as well. Tracking the flag on verse 1 alone dropped it, which
   * `scripts/zzledger.mjs` measured as a strict-mode byte divergence.
   */
  readonly extraVerseMelismaStarts: readonly boolean[]
  readonly style: NoteStyle
  /**
   * **THE `!style=x!` DECORATION ALONE**, where `style` is the effective one — the
   * decoration's if it wrote one, and the voice's standing `K: style=` otherwise.
   *
   * abcjs keeps only the decoration on the element (`el.style = ret[1].substring(6)`,
   * `abc_parse_music.js:228`); a `K: style=` never reaches a note at all, it becomes the
   * line's own `style` element. So the two cannot be one field: `U:n = !style=normal!`
   * inside a `rhythm` voice writes `normal` explicitly, and "differs from the default" is
   * not the test. `resolveStyle` already answers null for absent.
   */
  readonly styleMark?: NoteStyle
  /**
   * Per-notehead notated durations for a mixed-length chord (`[C2G]` → half + quarter),
   * parallel to `pitches`. Empty when uniform. Visual only — stems, flags and sounding
   * duration all follow the chord's own `notatedDuration`/`duration`.
   */
  readonly headDurations: readonly Rational[]
  /** See `Note.microtoneCents`. */
  readonly microtoneCents: number
  readonly tuplet: TupletMark | null
  /** `"Am7"` printed above the staff, if one precedes this event. */
  readonly chordSymbol: string | null
  readonly chordSymbolSourceRange: SourceRange | null
  /**
   * The `%%gchordfont` in force where this event was written, or null while none has been.
   *
   * PER EVENT because abcjs makes it a CHANGING font (`abc_parse_directive.js:1019-1029`,
   * `getChangingFont`) — `visual-tablature-17` sets it four times between music lines and
   * each staff's chord symbols take the size in force above them.
   */
  readonly chordFont: LyricFont | null
  /**
   * **THE RUNNING `%%…font` SET WHEN A MID-LINE DIRECTIVE CHANGED IT**, absent otherwise.
   *
   * `addFormattingOptions` reads `multilineVars.<font>` at the moment each element is
   * appended (`abc_parse.js:120-138`), so what a note publishes as `fonts` is the RUNNING
   * value, compared against the header's. Everywhere else that value changes on a line of
   * its own and the LINE-level delta says it — which is why the projection carried a
   * `ponytail:` reading "an inline `[I:gchordfont …]` mid-line would need the running
   * value per EVENT; neither corpus writes one." `abcts-model-gaps` tune 5 writes one.
   */
  readonly runningFonts?: Readonly<Partial<Record<AbcFontType, LyricFont>>>
  /**
   * **`%%vocal` / `%%dynamic` / `%%gchord` / `%%ornament` / `%%volume`, IN FORCE AT THIS
   * ELEMENT** — abcjs's five `positionChoices` directives (`abc_parse_directive.js:824-828`,
   * `751`), absent while every one of them is `auto`.
   *
   * The same running-state shape `runningFonts` has and for the same reason:
   * `addFormattingOptions` reads `multilineVars.<x>Position` as each element is appended
   * (`abc_parse.js:120-138`), so a directive part-way down a tune governs only what follows
   * it. ⚠️ **AND `auto` IS NOT A VALUE THAT TRAVELS** — the arm is
   * `if (this.vocalPosition !== 'auto') addPositioning(…)`, so an explicit `%%vocal auto`
   * publishes nothing and the engraver takes its own default, which is NOT always the same
   * answer as the matching explicit word.
   */
  readonly positioning?: Readonly<Partial<Record<PositionKind, ElementPosition>>>
  /** `!trill!`, `.` staccato, and the shorthand letters. */
  /**
   * **`!class=name!` IS NOT A DECORATION** — `abc_parse_music.js:227-231` handles it in
   * the same `if` as `!style=…!` and stamps `el.extraClass`. It is styling only: under
   * `add_classes` `endGroup` appends it to the element group's generated class
   * (`draw/group-elements.js:45-59`), and with no classes at all it is dropped, because
   * that append happens inside `if (c)`.
   */
  readonly extraClass?: string
  readonly decorations: readonly string[]
  /** Parallel to `decorations`. */
  readonly decorationSourceRanges: readonly SourceRange[]
  /** `"^above"` / `"_below"` free text, which is NOT a chord symbol. */
  readonly annotations: readonly string[]
  /** Parallel to `annotations`. */
  readonly annotationSourceRanges: readonly SourceRange[]
  readonly sourceRange: SourceRange | null
}

export type MusicEvent = Note | Rest | Chord

export interface SourceRange {
  readonly start: number
  readonly end: number
}

export const sourceRange = (start: number, end: number): SourceRange => ({ start, end })

/**
 * `invisible` is abcjs's `bar_invisible` — `[|]`, and a bare `[` before a digit or a
 * quote. It draws NOTHING and takes a thin bar's layout width: `addRight(new
 * RelativeElement(null, dx, 1, 2, { type: "none" }))` (`abstract-engraver.js:996-999`),
 * where a thin bar's own anchor differs only in `type: "bar"`.
 */
export type Barline =
  | 'thin'
  | 'double'
  /**
   * `[|` — a THICK rule then a thin one, which abcjs keeps apart from `||`:
   * `bar_thick_thin` sets `firstthin` false and `thick` true where `bar_thin_thin` does
   * the opposite (`abstract-engraver.js:974-977`). The two are 13px and 4px wide, and
   * folding `[|` into `double` was 9px of every line that opens with one — the whole of
   * `little swallow`'s prefix gap. Recorded in `ENGRAVE.barLayoutWidth`'s own comment as
   * "a model question, not a spacing one" before it was one.
   */
  | 'thickThin'
  | 'final'
  | 'repeatStart'
  | 'repeatEnd'
  | 'repeatBoth'
  | 'invisible'

export interface Measure {
  readonly events: readonly MusicEvent[]
  /**
   * `&` overlay layers — additional simultaneous lines within this measure, each a
   * parallel stream to `events`. `G2 &E2 B2` puts `E2 B2` in overlay layer 0.
   */
  readonly overlays: readonly (readonly MusicEvent[])[]
  /**
   * A mid-tune `K:` taking effect at this measure. The Score's `key` stays the header
   * key; a consumer accumulates changes forward to get the key in force.
   */
  readonly keyChange: KeySignature | null
  /**
   * The clef abcjs PITCHES that change's accidentals for — present only when the change
   * came from an INLINE `[K:]`.
   *
   * `addPosToKey` shifts the accidentals off `clef.verticalPos`, and the inline field hands
   * it `params.clef`: whatever the field's own `clef=` named, or the DEFAULT TREBLE
   * (`parse/abc_parse_music.js:986`, `parse/abc_parse_key_voice.js:104-112`). A `K:` on its
   * own line goes the other way, through `:167` with the voice's real clef — so the two
   * spellings of a mid-tune key change disagree about where the flats go, and abcjs's own
   * probe on a `V:2 clef=bass` control says so in two lines:
   *
   *     ADDPOS mid -12 clefType bass    -> ["Bflat@4","eflat@7","Aflat@3"]    // the header
   *     ADDPOS mid 0   clefType treble  -> ["Bflat@6","eflat@9","Aflat@5"]    // the change
   *
   * Absent means "use the voice's clef", which is every other case.
   */
  readonly keyChangeClef?: Clef
  readonly keyChangeSourceRange: SourceRange | null
  /**
   * `[K:…]` rather than a standalone `K:` line, the same distinction `meterChangeInline`
   * draws — and it decides where the element lands in `tune.lines`, not just how it draws:
   * an INLINE field is appended to the stream where it stands, while a standalone one goes
   * through `appendStartingElement` and reaches the PREVIOUS line's voice (see
   * `src/compat/lines.ts`).
   */
  readonly keyChangeInline?: boolean
  /**
   * `%%keywarn` AS IT STOOD WHEN THIS `K:` WAS READ, not as it stands at the end of the
   * tune. abcjs tests `multilineVars.keywarn !== false` inside `parseKey` itself
   * (`abc_parse_key_voice.js:319`), so a directive between two key changes governs only the
   * changes after it — `abcjs-visual-parsing-x10` toggles it three times and its own second
   * `K:` draws no naturals while its third does. See `Score.keywarn`, which is the
   * tune-level default this overrides.
   */
  readonly keyChangeKeywarn?: boolean
  /**
   * **EVERY `[K:]` IN THE MEASURE, NOT JUST THE ONE IN FORCE** — the ones written BEFORE
   * `keyChange`, in order. abcjs appends each as an element where it stands and each cancels
   * the one before it (`appendStartingElement` + `impliedNaturals`), so `[K:D][K:Bb]` is two
   * elements, the second cancelling D, and `A[K:D]B[K:Bb]c` sounds `B` in D. `keyChange`
   * stays the LAST, the key in force after the measure — the role `meterChange` has beside
   * `meterChanges`. Absent unless a measure has more than one.
   */
  readonly earlierKeyChanges?: readonly {
    readonly key: KeySignature
    readonly range?: SourceRange
    readonly clef?: Clef
    readonly keywarn?: boolean
  }[]
  /**
   * Where the `K:` that named this clef was written, and whether it was bracketed.
   *
   * A CLEF is its own element in `tune.lines` — `if (result.foundClef)
   * appendStartingElement('clef', startChar, endChar, …)` runs whether or not a key came
   * with it (`abc_parse_header.js:508-509`, `:366-367`) — so `[K: treble+8]` puts a clef in
   * the stream and no key at all, and `getElementFromChar` answers `clef` for its
   * characters.
   */
  readonly clefChangeSourceRange?: SourceRange | null
  readonly clefChangeInline?: boolean
  /**
   * **A CLEF CHANGE WITH NOTHING AFTER IT — abcjs STILL DRAWS ONE.** `K:C clef=bass` on a
   * line of its own at the end of a voice's music, or `|[K:C bass]` after the last barline,
   * appends a `clef` element to the voice's stream all the same, so the line ends with a
   * cautionary `clefs.F` after its last note and the page is unchanged in height.
   *
   * It rides the LAST measure because there is no next one to carry it — the same shape the
   * trailing volta above takes, and for the same reason. The renderer feeds it into
   * `layoutMeasure`'s existing `nextClefChange` slot, which already draws a cautionary clef
   * for a change that leads the NEXT system; only the producer was missing.
   *
   * ⚠️ **AND IT IS ALSO A RUNNING VALUE**: the clef it names is what the next VOICE's line
   * opens in, so it has to reach `runningClefs` whether or not anything draws it.
   */
  /**
   * **THE CHANGE CARRIES A CLEF AND DRAWS NO CLEF ELEMENT.** A `K:` modifier written with
   * no clef NAME beside it — `[K:C stafflines=1]`, `K:C middle=d` — writes onto abcjs's
   * running `multilineVars.clef` all the same (`abc_parse_key_voice.js:409-438`), so the
   * line it leads opens with the new value; but `appendStartingElement('clef', …)` is
   * guarded on `result.foundClef`, which only a clef NAME sets, so nothing is printed.
   *
   * Measured: `[K:C stafflines=1]CDEF|` draws ONE staff line at 52.14 and no clef glyph
   * where ours drew five lines at 36.64 and the `staff-extra clef` it always had.
   */
  readonly clefChangeSilent?: boolean
  /**
   * **A `V:` CHANGED IT, SO THE LINE BEFORE ENDS WITH NO CAUTIONARY CLEF.** A body `K:`
   * appends its clef to the line still open (`appendStartingElement`,
   * `abc_parse_header.js:508-513`), which is the cautionary at that line's end; a `V:…
   * clef=` only writes the STAFF's clef, which the next line OPENS in, and appends nothing.
   */
  readonly clefChangeFromVoice?: true
  /**
   * **A `K:` WHOSE VOICE HAS ALREADY MOVED ONTO ITS NEXT LINE — NO CAUTIONARY EITHER.**
   * `appendStartingElement('clef', …)` lands on the voice's CURRENT line, and a `V:` switch
   * to a voice with music on this line has already opened its next one
   * (`setCurrentVoice`'s scan) — so the clef is at the HEAD of an empty line, the staff
   * opens in it, and nothing ends the line before. Unlike `clefChangeFromVoice` it IS the
   * tune's running clef, which every staff without its own clef follows.
   */
  readonly clefChangeAtLineHead?: true
  /** The same for a `K:` KEY — no courtesy key ends the line before. */
  readonly keyChangeAtLineHead?: true
  readonly trailingClef?: Clef | null
  readonly trailingClefSourceRange?: SourceRange | null
  /**
   * **AND THE KEY THAT CAME WITH IT — THE SAME SHAPE, AND THE REASON IT WAS MISSED IS
   * WORTH MORE THAN THE FIELD.** `trailingClef`'s own note ended "a trailing KEY change is
   * not this shape and needs nothing — measured, `CDEF|` then `K:Am` is byte-exact both
   * ways." That measurement was of the DRAWING and it is still true: abcjs draws no
   * trailing key signature either. It says nothing about the PARSE TREE, where abcjs
   * appends a `key` element for the field whatever it drew — and for `K:C clef=bass` it
   * appends BOTH, clef first, each spanning the whole `K:` line
   * (`abc_parse_header.js:508-509`).
   *
   * A claim scoped to one surface, read as general: four tunes in five gates
   * (`tests/open-rows.ts`'s `clef-midmeasure` family).
   */
  readonly trailingKey?: KeySignature | null
  readonly trailingKeySourceRange?: SourceRange | null
  /** A mid-tune `M:` taking effect at this measure. */
  readonly meterChange: Meter | null
  readonly meterChangeSourceRange: SourceRange | null
  /**
   * Was this meter written INLINE (`[M:]`) rather than as a standalone `M:` line?
   *
   * The two take different routes in abcjs and land in different places, so a renderer
   * that cannot tell them apart draws one of them wrong. `letter_to_inline_header`'s
   * `"[M:"` arm appends a `meter` element and leaves `multilineVars.meter` alone;
   * `setMeter` on a standalone `M:` line sets `multilineVars.meter`, which the next
   * `startNewLine` consumes into that line's `params.meter` and prints in its PREFIX.
   *
   * Measured on a pair of controls, `M:3/4` and `[M:3/4]` at the same point in the same
   * tune:
   *
   *   standalone  line 0 ends with its notes; line 1 opens `clef 15, timeSig 49.05 w=11.79`
   *   inline      line 0 ends `timeSig 673.20 w=11.79`; line 1 opens with the CLEF ALONE
   *
   * Absent (or false) means the standalone form. See `meterChangeLeadsLine` in the
   * renderer, which is the only thing that reads it.
   */
  readonly meterChangeInline?: boolean
  /**
   * The meter came off a standalone `M:` LINE, which is a THIRD state rather than the
   * negation of `meterChangeInline`: an `M:` after a `\` continuation is neither inline nor
   * standalone. Only the standalone one is absent from `tune.lines` — the header parser's
   * `M:` arm just fills `multilineVars.meter` for the next `startNewLine`
   * (`abc_parse_header.js:519-521`), never reaching `appendStartingElement`.
   */
  readonly meterChangeStandalone?: boolean
  /**
   * **EVERY `[M:]` IN THIS MEASURE, IN ORDER**, each with the number of events already
   * emitted when it was read — because abcjs treats a meter as an ORDINARY element in the
   * voice stream and draws it where it stands, so `[M:2/4]y[M:3/4]y[M:4/4]` is five
   * elements and three time signatures.
   *
   * Present only when a measure carries more than one, which is the only case the singular
   * `meterChange` cannot express. That field is the LAST entry's meter — the meter IN
   * FORCE, which is a different role from the DRAWN ones and is what audio, timing and the
   * chord grid read. Both are built from this list in one place (`takeChanges`), so they
   * cannot drift.
   */
  readonly meterChanges?: readonly {
    readonly meter: Meter | null
    readonly at: number
    /** Where THIS one was written — each is an element of `tune.lines` with its own span. */
    readonly range?: SourceRange
  }[]
  /**
   * A repeat ending (volta) starting at this measure — the `1` in `|1`, or `1,2`.
   *
   * ABC writes the number after the barline that opens the ending, and the ending runs
   * until the next one or the repeat that closes it. Without this a reader cannot tell
   * which pass through a repeat plays which bars, so it is structural rather than
   * decorative — and it is playback structure too, which is why it belongs in the model
   * rather than only in the renderer.
   */
  readonly volta: string | null
  readonly voltaSourceRange: SourceRange | null
  /**
   * **THE ENDING HANGS ON THIS MEASURE'S OWN CLOSING BARLINE, NOT ON THE NEXT MEASURE'S
   * OPENER.**
   *
   * A volta normally rides on the measure its barline OPENS, and the bracket hangs on the
   * previous measure's CLOSING bar — which is the same barline seen from the other side.
   * `C2|1`, with nothing whatever after the digit, has no such measure: no measure opens,
   * so the label is stamped onto the measure already pushed and the bracket has to be told
   * that the barline it wants is that measure's own closer. Without it the hook falls back
   * to the start of the system, 43.43px left of abcjs's on `C2|1`.
   */
  readonly voltaAtClose?: true
  /**
   * A `P:` part label taking effect at this measure — "A", or "PART - VERSE, CHORUS".
   * Printed above the staff.
   *
   * BODY `P:` only, and that is the whole of it: a `P:` in the HEADER is a part ORDER
   * ("ABAB"), a different thing entirely. ✅ **MEASURED 2026-09-16 and it is NOT a parity
   * gap** — abcjs records the order at `metaText.partOrder` and repeats no music for it,
   * and so do we: the SVG and the MIDI are byte-identical on `P:ABAB`. Expanding it would
   * be a NATIVE feature and a divergence FROM abcjs. `tests/part-order-header.test.ts`.
   */
  readonly partLabel: string | null
  readonly partLabelSourceRange: SourceRange | null
  /**
   * This measure opens a new SYSTEM, because a new line of music began in the source.
   *
   * ABC breaks staff lines where the FILE breaks them — one source music line is one
   * printed system — and abcjs has no line-breaking pass at all: it fits each source line
   * to the page width, compressing when the line is long rather than wrapping it. So the
   * break points are the author's and are recorded at parse, not recomputed at layout.
   */
  /**
   * A mid-tune clef, from a `K:… clef=` or an inline `[K: bass]`. A DELTA like
   * `keyChange`: null means "unchanged", and the consumer accumulates.
   *
   * abcjs reprints it at the head of every system after it, so the renderer has to carry
   * it forward into the prefix as well as draw it where it stands.
   */
  readonly clefChange?: Clef | null
  /**
   * Decorations written immediately before this measure's CLOSING barline, which is what
   * they attach to — `createBarLine` ends `if (elem.decoration)
   * this.decoration.createDecoration(voice, elem.decoration, 12, thick ? 3 : 1, abselem,
   * 0, "down", 2, …)` (`abstract-engraver.js:1002`), at a FIXED pitch 12 rather than any
   * note's extent. `CCCC!D.C.alcoda!|` is that, and it is how a navigation mark is
   * normally written.
   */
  readonly closingBarlineDecorations?: readonly string[]
  /**
   * …AND SO DO A CHORD SYMBOL AND ANNOTATIONS WRITTEN THERE, by the two lines after the
   * decoration transfer: `if (el.chord !== undefined) bar.chord = el.chord`, then `el =
   * {}` (`abc_parse_music.js:288-289, 305`). `createBarLine` ends by running the very
   * same `addChord` a note gets, at `roomTaken = 0` and `noteheadWidth = 0`
   * (`abstract-engraver.js:1047-1049`), so the mark is CENTRED on the barline itself and
   * `addCentered` gives the bar `w = chordWidth / 2` and `extraw = -chordWidth / 2` —
   * real spacing, over the flat `-5` a bare barline declares.
   *
   * `"D"|` is how a chord change on the downbeat is normally written, so this is not an
   * edge case: carrying it to the next note put our mark 15.8px right of abcjs's and
   * spread every notehead on the line by 0.93px.
   */
  readonly closingBarlineChord?: string
  readonly closingBarlineAnnotations?: readonly string[]
  /**
   * …AND SO DOES A BARLINE THAT **OPENS** A MEASURE, which is the same transfer read from
   * the other side and was missing entirely.
   *
   * abcjs has ONE bar element and does not care which measure it belongs to: `!coda!|:` and
   * `"^3x"|:` both leave `decoration` and `chord` on the `bar_left_repeat`
   * (measured — a dump of `you`'s delined voice prints
   * `bar type=bar_left_repeat chord=[{"name":"3x","position":"above"}] dec=["coda"]`).
   *
   * Ours split a leading barline off as the NEXT measure's opener, and the transfer had
   * nowhere to go: `closeMeasure` returns false on that path, so the decorations were
   * cleared unconditionally by the caller and **lost outright**, while the chord and the
   * annotations leaked onto the first note. The chord-grid arc is what surfaced it — a
   * `"^3x"` sitting on the note ahead of that note's own `"G"` makes the annotation the
   * FIRST entry of `element.chord`, and the grid reads only the first.
   */
  readonly openingBarlineDecorations?: readonly string[]
  readonly openingBarlineChord?: string
  readonly openingBarlineAnnotations?: readonly string[]
  /**
   * A `Q:` or `[Q:]` after the FIRST one, printed where it stands.
   *
   * The first `Q:` anywhere in the tune becomes `Score.tempo` and is drawn at the head of
   * system 1 — abcjs's `metaText.tempo`, which is why `frere-jacques`'s line-21 `Q:`
   * appears above music that precedes it. Every LATER one is an ordinary element in its
   * own voice's stream, on its own staff: `synth-flattener-31` has four across three
   * voices and abcjs draws all five marks.
   */
  readonly tempoChange?: Tempo | null
  /** Where it was WRITTEN — a tempo is an element of the stream and a host reads its span. */
  readonly tempoChangeSourceRange?: SourceRange | null
  /**
   * `%%MIDI` directives written inside the music, taking effect from this measure.
   *
   * abcjs splits them by POSITION: before the first note a `%%MIDI` is a tune setting on
   * `formatting.midi`, after it an ELEMENT in the stream (`abc_parse_directive.js:718-724`).
   * `%%MIDI program 40` in the header is the first kind; `%%MIDI gchord fzczfzcz` mid-tune
   * is the second. Params keep abcjs's own shape — a flat array of number-or-string — which
   * is what lets `program 4` and `program 2 4` be told apart by LENGTH.
   */
  readonly midiCommands?: readonly {
    readonly cmd: string
    readonly params: readonly (string | number)[]
    /** Where the directive was written — see `colorChange`. */
    readonly at?: number
  }[]
  /**
   * A `%%voicecolor` written after the music began — abcjs's `changeVoiceColor` appends a
   * `color` ELEMENT to the stream (`tune-builder.js:332-334`) and every line opened after it
   * carries the colour at its head. `at` is where the directive was written, which is where
   * the element sorts — a directive between two source lines can fall mid-measure.
   */
  readonly colorChange?: { readonly color: string; readonly at: number }
  readonly startsSystem: boolean
  /**
   * **A PLACEHOLDER, NOT A MEASURE** — this voice has no bar in this column of the system.
   * Set only by `alignVoiceLines`, which gives every voice's k-th SOURCE LINE to system k, as
   * abcjs does, and pads the shorter ones so a column is still one time slot. Nothing is
   * drawn, published or played for it.
   */
  readonly lineAbsent?: true
  /**
   * **A WRAP DISSOLVED THE SOURCE LINE BREAK HERE, AND THE LINE'S STAFF KEY / METER / CLEF
   * MUST BE RE-EMITTED AS A VOICE ELEMENT.**
   *
   * `deline` runs BEFORE `findLineBreaks`, and merging a line turns that line's STAFF
   * property into a voice element which it `unshift`s onto the front of the voice with
   * `startChar: -1` (`data/deline-tune.js:23-39`, `addKeyToVoices` and its two siblings at
   * `:126-151`). The wrap then dissolves the source break and BOTH survive: the previous
   * line's trailing WARNING, which carries the source range, and this injected copy, which
   * carries none. `keySignature@26 keySignature@-1` is the shape.
   *
   * ⚠️ **THE GUARD IS `objEqual` AGAINST THE PREVIOUS LINE'S HEAD VALUE, NOT "THIS MEASURE
   * HAS A CHANGE".** Two rungs settle it and they fall opposite ways:
   *
   *     CDEF| / K:C / GABc|        a RESTATED key    -> abcjs injects NOTHING
   *     CD[K:G]EF| / GABc|         an INLINE change  -> abcjs INJECTS, and the next
   *                                                     measure has no change at all
   *
   * — because `currentKey` tracks the STAFF key alone, so an inline `[K:]` never advances
   * it and the following line's head differs from it. See `injects` in `wrap.ts`.
   *
   * The VALUE is not carried: it is whatever is in force where the element is drawn, which
   * is the same thing on both routes.
   */
  readonly wrapInjectedKey?: true
  /**
   * **THIS MEASURE OPENED A SOURCE LINE, WHATEVER THE WRAP DID WITH THAT BREAK.**
   *
   * `startsSystem` is the wrap's answer and it overwrites the parser's, so a dissolved
   * break leaves nothing saying a source line ever opened here. Everything keyed on
   * abcjs's `startNewLine` — which runs at PARSE time, before `wrapLines` — needs this one
   * instead: the pending `impliedNaturals` a key change leaves are consumed by the next
   * `startNewLine` and dropped by a voice switch, and both events are source-line events.
   *
   * Absent when no wrap ran; `startsSystem` is the same fact then.
   */
  readonly wrapSourceLineStart?: true
  /**
   * **THIS `&` LAYER SAYS NOTHING HERE, AND THE INVISIBLE REST IN IT IS A STAND-IN.**
   *
   * `resolveOverlays` fills a layer's silent measures with an invisible rest of the
   * PARENT's duration, which is what keeps the layer's barline at the same musical time as
   * its parent's — a voice with no element at all wants its bar at time 0, and the shared
   * cursor then spends a whole bar rod before the parent's note instead of beside it.
   *
   * Carried because a PADDED measure is not a SINGING one: `overlaySilentHere` drops a
   * layer that says nothing across a whole system, and a real `x4` is an invisible rest
   * too, so the two cannot be told apart from the event alone. Set only by
   * `expandOverlays`; absent everywhere else.
   */
  readonly overlayPad?: true
  /**
   * **THE STEM DIRECTION AN `&` LEAVES ON THE VOICE IT INTERRUPTS.** `resolveOverlays` puts
   * a `stem up` before the barline that opens the `&`'s measure and a `stem auto` after the
   * one that closes it (`tune-builder.js:601-606`), and the engraver takes each as the
   * voice's `stemdir` until the next — `auto` is `undefined`, which beats even a declared
   * `stems=` (`abstract-engraver.js:342-343`). So the main voice's notes stem UP in the
   * `&`'s measure whatever their pitch, and fall back to pitch for the rest of the line.
   *
   * Absent where no marker is in force. Set by `padOverlays` from the markers themselves.
   */
  readonly overlayStem?: 'up' | 'auto'
  /**
   * **THE `&` LAYERS AS WRITTEN — EMPTY ONES INCLUDED.** `overlays` is what
   * `resolveOverlays` leaves, and it has DELETED a layer that sings nothing
   * (`voiceUseful`, `tune-builder.js:113-123`). But the `&` still stood in abcjs's stream
   * and `tune.lines` publishes what that stream resolves to — `stem note bar stem` for
   * `C&|` — so the projection reads the layers from here. Set by `padOverlays` wherever a
   * measure held an `&`.
   */
  readonly writtenOverlays?: readonly (readonly MusicEvent[])[]
  /** …the meter, on the same rule. See `wrapInjectedKey`. */
  readonly wrapInjectedMeter?: true
  /** …and the clef. See `wrapInjectedKey`. */
  readonly wrapInjectedClef?: true
  /**
   * **THE KEY A WRAPPED SYSTEM PRINTS AT ITS HEAD — WHICH IS NOT THE KEY IN FORCE THERE.**
   *
   *     if (lastKeySig[action.staff])
   *       outputLines[action.line].staff[action.staff].key = lastKeySig[action.staff];
   *     …
   *     lastKeySig[action.staff] = { root, acc, mode,
   *       accidentals: accidentals.filter(a => a.acc !== 'natural') }
   *
   * (`wrap_lines.js:49-50`, `:60-70`.) `lastKeySig` is taken from the last `key` ELEMENT of
   * the line just finished, so it reaches the NEXT line — and its naturals are FILTERED
   * OUT. Two consequences, and each shows on its own rung:
   *
   *   - **An inline `[K:]` that the wrap lands at a line head is NOT that line's key.** The
   *     head prints the key still in force and the change draws in the STREAM after it, so
   *     abcjs shows three sharps and then a Bb change on the same system. Ours made the Bb
   *     the head key and printed no sharps at all.
   *   - **A carried head key prints NO CANCELLING NATURALS**, because the filter removed
   *     them. Ours drew two flats and three naturals where abcjs draws two flats.
   *
   * Both are reproduced by printing THIS key as both the outgoing and the incoming one,
   * which is how a change with nothing to cancel is already stated here.
   *
   * Absent when no wrap ran, and the value is the key in force BEFORE this measure's own
   * change — see `applyLineBreaks`.
   */
  readonly wrapLineHeadKey?: KeySignature
  /**
   * **THE WRAP BROKE ON THIS MEASURE'S OPENING BARLINE, SO THAT BARLINE BELONGS TO THE
   * SYSTEM BEFORE IT.**
   *
   * `findLineBreaks` pushes `{start, end: e}` with `e` the BAR ITSELF, so a break-bar is
   * the LAST element of the line it closes (`wrap_lines.js:132-141`) — and an opening
   * `|:`, `[|]` or `[1` is a bar element like any other. Measured through `tune.lines` on
   * `CDEF|GABc|cdef|gabc| / [|]1 CDEF:| / [|]2 GABc|]`:
   *
   *     abcjs  L1: note×4 bar(bar_thin) bar(bar_invisible:E1)
   *     abcts  L1: note×4 bar(bar_thin)
   *            L2: bar(bar_invisible:E1) note×4 …
   *
   * It matters beyond the barline: an ending DECLARED on that bar opens where the bar is,
   * so abcjs draws the bracket's numbered head at the previous system's right edge and a
   * bare continuation on the next.
   *
   * ⚠️ **AND IT IS A WRAP RULE ONLY.** Without a wrap abcjs's lines ARE the source lines,
   * so an `[1` that opens one genuinely belongs to it; only `findLineBreaks`' slicing puts
   * a bar on the line it closes. Anchoring endings this way for every system break reddens
   * eight suites — see `Docs/ABCJS-DIFFERENCES.md` and the note in `layout.ts`.
   */
  readonly openingBarlineTrails?: true
  /**
   * **abcjs's `ogLine` — WHICH DELINED LINE THIS MEASURE CAME FROM.** Present only where
   * `renderAbc({wrap})` has re-lined the music, and it is the SECTION index rather than the
   * source line's, because `wrapLines` opens with `tune.deline({lineBreaks: false})`
   * (`wrap_lines.js:10`): every music line of a section is merged into ONE before the
   * breaks are applied.
   *
   * ⚠️ **AND IT EXISTS BECAUSE THE WRAP DESTROYS THE THING THE VOICE NAME IS KEYED ON.**
   * `fixTitles` resolves each staff's `title` to a STRING — `name` on the first music line,
   * `subname` after — inside `cleanUp`, which runs BEFORE `wrapLines`
   * (`tune-builder.js:634-658`, `abc_parse.js:600`). `addLineBreaks` then copies the
   * DELINED line's already-resolved title onto every output line cut from it. So a tune
   * whose seven source lines collapse into one section prints the FULL name on all six
   * wrapped systems — measured on abcjs's own quartet, which reads `Violin I` six times
   * wrapped and `Violin I, Vl.1, Vl.1, …` unwrapped.
   */
  readonly wrapSourceLine?: number
  /**
   * **THIS LINE WAS CUT OUT OF THE ONE ABOVE BY `%%barsperstaff`**, which is a PARSE-time
   * rewrite: `wrapMusicLines` copies the line with `JSON.parse(JSON.stringify(...))` and
   * empties its voices (`tune-builder.js:794-833`), so the new line's staff keeps the
   * `meter` a later line would not have — and the engraver therefore REPRINTS the time
   * signature on it. Measured through abcjs: two `staff-extra time-signature` groups where
   * an ordinary wrapped tune has one.
   */
  readonly wrappedLine?: true
  /**
   * **`%%vskip n` — BLANK VERTICAL SPACE ABOVE THIS SYSTEM**, in pixels.
   *
   * `addSpacing` parks the number on `tune.vskipPending` and `pushLine` stamps it onto the
   * NEXT line pushed, whatever kind that is (`tune-builder.js:304-306`, `:906-911`);
   * `draw()` then spends it with `moveY(abcLine.vskip)` BEFORE the staff separation
   * (`draw/draw.js:44-46`), and a nonMusic line spends it as `FreeText`'s first row
   * (`elements/free-text.js:5-6`).
   *
   * Measured through abcjs: two four-note lines are a 190.822px page and the same tune
   * with `%%vskip 40` between them is 230.822 — exactly 40 more, and nothing else moves.
   * The directive appears in abcjs's own tests and in NEITHER of our corpora, which is how
   * it went unbuilt; `tests/corpus-abcjs/fixtures/abcts-vskip.abc` is the control.
   */
  readonly vskip?: number
  /**
   * Free-text blocks and mid-tune subtitles standing between the PREVIOUS system and this
   * one. Empty for all but the first measure of a system, and empty on that one too
   * unless something non-musical stood above it.
   *
   * abcjs models each as a LINE of its own (`engraver-controller.js:229-247`), drawn
   * between the two staff groups and pushing everything below it down. Ours is the same
   * top-text block the tune's own title uses, hung on the first staff of the system after
   * it — which is what makes it enter `verticalExtent` rather than float over the page.
   */
  readonly textBefore?: readonly FreeTextBlock[]
  /**
   * **A `%%newpage` WRITTEN BETWEEN THIS SYSTEM AND THE ONE BEFORE IT.**
   *
   * `addNewPage` pushes a `{newpage: n}` LINE where the directive stands
   * (`tune-builder.js:306-308`) and nothing in `write/` reads it, so its whole cost is
   * the `staffSeparation` that any non-music line BEFORE THE FIRST STAFF spends
   * (`draw/draw.js:46-47`) — which a mid-tune one does not. It still occupies an index in
   * `tune.lines`, which is what a host reads, so it is carried here rather than dropped.
   *
   * A newpage written before any music is `ScoreMetadata.newPage` instead: that one IS
   * `lines[0]` and does spend the separation.
   */
  readonly newPageBefore?: number
  /** A `%%vskip` pending when that `%%newpage` was read — see `ScoreMetadata.newPageVskip`. */
  readonly newPageVskip?: number
  /**
   * A barline that OPENS this measure — a leading `|:` or `[|`, which belongs to the
   * measure after it rather than the one before. Distinct from `closingBarline` because
   * both can occur back to back: a line ending `:|` followed by one starting `|:` is two
   * printed barlines, and folding them into one loses a repeat structure.
   */
  readonly openingBarline: Barline | null
  readonly openingBarlineSourceRange: SourceRange | null
  /** `null` when the tune ends without a closing barline. */
  readonly closingBarline: Barline | null
  /**
   * `%%barnumbers N` — the bar number printed ON this measure's closing barline, which is
   * the number of the measure that barline OPENS.
   *
   * abcjs advances `currBarNumber` at each visible barline of the FIRST voice and stamps
   * `bar.barNumber` when `currBarNumber % barNumbers === 0`
   * (`abc_parse_music.js:296-301`). It is geometry as well as text: the number is a POINT
   * at pitch `vert + height / STEP` added by `addFixed`, so it enters the staff's ink and
   * pushes its top past the clef's — 10.5px on a plain treble tune.
   */
  readonly closingBarNumber?: number
  /**
   * **AND THE SAME NUMBER ON AN *OPENING* BARLINE, WHICH ONLY A WRAP PRODUCES.**
   *
   * `addLineBreaks` renumbers by walking BAR ELEMENTS — `if (currVoice[kk].el_type ===
   * 'bar') { currentBarNumber++; … currVoice[kk].barNumber = currentBarNumber }`
   * (`wrap_lines.js:78-88`) — and an opening `|:` or `|1` is one of them, so it takes a
   * number like any other. The parser's own `%%barnumbers` path never does: it stamps the
   * bar that CLOSES a measure (`abc_parse_music.js:296-301`), which is why
   * `closingBarNumber` was the only field for so long.
   *
   * Measured on `visual-options-01-fonts`, whose `%%measurenb 1` and `|1"C"CE…:|` put a
   * number on the opening bar of the first measure: abcjs draws `1` and `2`, ours drew `1`.
   */
  readonly openingBarNumber?: number
  /**
   * `%%barnumbers 0` — the number printed on this system's CLEF rather than on a barline,
   * which is a different mechanism and not a special case of `closingBarNumber`. abcjs
   * hangs it on the STAFF at `startNewLine` (`abc_parse_music.js:1036`) and
   * `createABCStaff` hands it to `addMeasureNumber(abcstaff.barNumber, clef)` — the only
   * path where `abselem.isClef` shifts the number right by half its width and the
   * `vert = 13.5` branch can fire. Absent on the first system, as abcjs's
   * `currBarNumber !== 1` says.
   */
  readonly systemBarNumber?: number
  /**
   * The note STYLE this line opened with, on the measure that opens it — abcjs's
   * `params.style` reaching `createVoice`, which appends a `style` ELEMENT at the head of
   * every voice of every line once a `style=` has been seen at all
   * (`abc_parse_music.js:1008-1009`, `tune-builder.js:971-972`). Absent until one has.
   */
  readonly lineStyle?: NoteStyle
  /**
   * **THE VOICE SCALE THIS LINE OPENED WITH** — abcjs's `scale` element, appended at the
   * head of every line by `createVoice` and again wherever `%%voicescale` stands
   * (`tune-builder.js:990-991`, `abc_parse_directive.js:858-860`). Present only on a
   * measure that STARTS a system, and only once a scale has been declared at all.
   *
   * It is per LINE and not per voice: `%%voicescale 1.5` then `%%voicescale 0.6` on the
   * next line draws the first line at 1.5 — measured, where a single per-voice value drew
   * both at 0.6.
   */
  readonly lineScale?: number
  /**
   * The changing fonts that DIFFER from the line above — abcjs's `setLineFont`, which
   * hangs them on the line's staff (`tune-builder.js:948-962`) for `deline` to unshift
   * back into the voices as `font` elements. Keyed by abcjs's own type name.
   */
  readonly lineFonts?: Readonly<Record<string, unknown>>
  readonly sourceRange: SourceRange | null
  readonly closingBarlineSourceRange: SourceRange | null
}

export interface Voice {
  readonly id: string
  /**
   * **AN `&` DELETED THIS VOICE, AND ONLY `tune.lines` STILL SEES WHERE IT STOOD.** After
   * resolving overlays abcjs deletes every voice that sings nothing — no pitched note, no
   * chord symbol — across the whole tune (`voiceUseful`/`deleteVoice`,
   * `tune-builder.js:113-123`), the MAIN voice included: `&|` leaves a staff with no
   * voices, a 37.56px page, where we drew a staff and a barline. The drawing skips it; the
   * projection keeps it, because abcjs's `lines` still holds the empty staff.
   */
  readonly deletedByOverlay?: true
  /**
   * **WHERE THIS VOICE'S `V:` STANDS, WHICH IS NOT WHERE `%%score` PUTS IT.**
   *
   * `voices` is ordered for DRAWING — `%%score` first, as `drawStaffGroup` walks the
   * staffgroup's flat list. abcjs keeps a second order beside it: `abcstaff.voices` is the
   * parser's per-staff array keyed by `tune.voiceNum`, and `headerPosition` indexes THAT
   * (`abstract-engraver.js:155`, `parse/tune-builder.js:969-972`). So a staff can draw its
   * voices one way round and stack their NAMES the other, which `%%score (V2 V1)` with
   * `V:V1 name="Melody"` does: abcjs reports `v 0 header "Melody"` while `Harmony`'s
   * notes are the first stream drawn.
   */
  readonly declaredIndex: number
  /**
   * `V:… octave=±n` — a sounding shift in octaves, NOT baked into `Pitch.octave`.
   * Pitches stay as written; consumers (audio, engrave) apply this. abcjs bakes the
   * shift into its pitch numbers instead, so any comparison against it must add it back.
   */
  readonly octaveShift: number
  /**
   * `V:… transpose=n` — semitones, SOUNDING ONLY. Nothing on the page moves.
   *
   * abcjs hangs it on the CLEF (`multilineVars.clef.transpose`, copied from
   * `currentVoice.transpose`) and the renderer never reads it: `src/write/` has zero
   * references and only `src/synth/` uses it. It lives on the voice here because a `V:`
   * may declare one with no `clef=` beside it, and putting it on the tune's shared clef
   * would leak it to every other voice.
   *
   * It is a SEMITONE count, unlike `octaveShift`, and the clef's own `+8`/`-8` OVERRIDES
   * it rather than adding: abcjs pushes both as `transpose` elements in that order and the
   * flattener's `case "transpose"` assigns.
   */
  readonly transpose: number
  /** `V:… clef=`. `null` means this voice takes the tune's clef from `Score.clef`. */
  readonly clef: Clef | null
  /**
   * `V:… stafflines=<n>` given WITHOUT a `clef=` beside it. `null` when absent.
   *
   * Separate from `clef.staffLines` because the two inherit differently: a bare
   * `stafflines=` must not materialise a clef, or the voice would stop taking the tune's
   * (`V:1 stafflines=1` above a `K:C bass` would silently turn treble). So the count rides
   * on the voice and is applied to whichever clef resolution picks.
   */
  readonly staffLineOverride: number | null
  /**
   * `V:… stems=up|down` — every stem in this voice forced one way. `null` when absent.
   *
   * It WINS over the shared-staff convention rather than combining with it, which is
   * abcjs's own precedence: `createVoice` takes `if (params.stem) … else if (voiceNum > 0)`
   * (`parse/tune-builder.js:971-986`), so a declared `stems=` also suppresses the `up`
   * that would otherwise be back-filled onto the staff's first voice. It beats the BEAM's
   * choice too — abcjs hands it to `BeamElem` as `forceup`/`forcedown`, checked before the
   * average-pitch rule (`beam-element.js:74-86`).
   */
  readonly stemDirection: 'up' | 'down' | null
  /**
   * **`V:… scale=<n>` / `V:… cue=on` — EVERYTHING THIS VOICE DRAWS, SMALLER OR LARGER.**
   * `null` when the voice declares neither.
   *
   * `cue=on` is `scale = 0.6` and anything else is `1` (`abc_parse_key_voice.js:809-815`),
   * so `cue=off` really does declare a scale of one rather than clearing it. The value
   * reaches the engraver as an element — `if (params.scale) appendElement('scale', null,
   * null, {size: params.scale})` at the head of every LINE of the voice, `createVoice`
   * running per line (`tune-builder.js:990-991`) — and `this.voiceScale = elem.size`
   * (`abstract-engraver.js:373`).
   *
   * ⚠️ **AND UNLIKE `style` IT IS SAVED AND RESTORED PER VOICE.** `pushCrossLineElems`
   * keeps `scaleByVoice[voiceId]` (`abstract-engraver.js:96`, `:105-106`), so a scaled
   * voice does not leak into the next one engraved — which is exactly what `style` DOES do
   * and is why that one is still unreproduced. See `Voice.style`.
   *
   * Six things read it: the notehead, the rest, the flag and the dots as a glyph SCALE; the
   * stem as `Math.round(70 * scale) / 10` — ⚠️ **QUANTISED TO A TENTH OF A PITCH**, abcjs's
   * own rounding (`abstract-engraver.js:740`); the beam as `stemHeight * voiceScale`; and a
   * grace as `gracescale * voiceScale`, the two multiplying.
   */
  readonly scale: number | null
  /**
   * `%%voicecolor <colour>` — every mark this voice makes is drawn in it. `null` means the
   * host's `foregroundColor`, which abcjs writes as the literal `currentColor`.
   *
   * The token is taken RAW and never validated: abcjs stores whatever word or quoted string
   * followed the directive (`abc_parse_directive.js:863-870`) and hands it straight to the
   * SVG `fill`, so `blue`, `#c00` and nonsense all reach the attribute alike.
   */
  readonly color: string | null
  /**
   * The colour set BEFORE the music began — what the first line's head carries. A later
   * `%%voicecolor` is `Measure.colorChange` instead, and `color` is the last of them.
   */
  readonly headColor?: string
  /**
   * `V:… name=` — the label printed to the left of the FIRST system. `null` means none.
   * abcjs reserves horizontal space for it, shifting the staff (and its notes) right.
   */
  readonly name: string | null
  /** `V:… subname=`/`sname=` — the label on LATER systems. `null` means none. */
  readonly subname: string | null
  readonly measures: readonly Measure[]
}

/**
 * One run of text in ONE font, inside a header field that changed font mid-line.
 *
 * `$1` switches to `%%setfont-1` and `$0` switches back, so `T:Title $1bold$0 reg` is three
 * phrases (`abc_parse_directive.js:727-748`). A `null` font means the field's own default.
 */
export interface RichPhrase {
  readonly font: LyricFont | null
  readonly text: string
}

/**
 * A header field that may or may not have changed font part-way through.
 *
 * A UNION rather than always-an-array, because that is exactly what abcjs returns:
 * `parseFontChangeLine` gives back the plain string when the line holds no `$N` — or when
 * it does but no `%%setfont` defined that number — and an ARRAY of phrases otherwise. The
 * distinction is not cosmetic. It selects a different ROW HEIGHT downstream, and the two
 * differ by 10% and a rounding on every affected row. See `richTextRowHeight`.
 */
export type RichText = string | readonly RichPhrase[]

/** The text of a rich field with its font changes flattened away. */
export const plainText = (value: RichText | null): string =>
  value === null ? '' : typeof value === 'string' ? value : value.map((p) => p.text).join('')

/**
 * `%%header` / `%%footer` — a three-part running head, `left \t center \t right`, drawn only
 * when printing (`top-text.js:6-14`, `bottom-text.js:83-92`).
 *
 * ONE tab gives `{left: "", center: a, right: ""}`, two give `{left: a, center: b, right: ""}`
 * and three or more take the first three, with a warning past that
 * (`abc_parse_directive.js:1166-1181`). A surrounding pair of quotes is stripped.
 */
export interface RunningHead {
  readonly left: string
  readonly center: string
  readonly right: string
}

export interface ScoreMetadata {
  readonly tuneNumber: number | null
  readonly titles: readonly RichText[]
  readonly composer: RichText | null
  readonly rhythm: RichText | null
  /** `O:` — where the tune comes from. Printed in the top-text block beside the composer. */
  readonly origin: RichText | null
  /**
   * `A:` — the author of the words. Its own row at the foot of the top-text block, drawn
   * right-aligned in `composerfont` (`top-text.js:68-71`), and it costs 23px whether or
   * not a composer row precedes it. Measured on a control pair.
   */
  readonly author: RichText | null
  /**
   * A HEADER `P:` — the part ORDER, `AABB`. A different field from the body `P:` that
   * labels a part, and a different font: it closes the top-text block left-aligned in
   * `partsfont` (`top-text.js:73-77`), for 24px.
   */
  readonly partOrder: RichText | null
  /**
   * **THE BOTTOM-TEXT FIELDS.** abcjs draws these BELOW the last staff, in the order
   * `BottomText` lists them and each with its literal English prefix
   * (`creation/elements/bottom-text.js`): `W:` unaligned words first, then
   * `"Book: "`, `"Source: "`, `"Discography: "`, `"Notes:"`, `"Transcription: "`,
   * `"History:"`.
   *
   * `N:`, `H:` and `W:` are MULTI-LINE — `addMetaTextArray` accumulates one entry per
   * field line (`abc_parse_header.js:484-503`), and `H:` keeps swallowing following lines
   * until one of them looks like a field. The rest are single.
   */
  readonly book: RichText | null
  readonly source: RichText | null
  readonly discography: RichText | null
  readonly transcription: RichText | null
  /**
   * `%%abc-copyright`, `%%abc-creator`, `%%abc-edited-by`, `%%abc-version`, `%%abc-charset`
   * — keyed by abcjs's own `metaText` name (`abc-copyright`, …) and held as PLAIN STRINGS,
   * because `addMetaText(cmd + subCmd, arr.join(' '), …)` never runs the font-change split
   * (`abc_parse_directive.js:1150-1161`).
   *
   * The first three draw a `"Copyright: "` / `"Creator: "` / `"Edited By: "` row at the
   * foot of the tune (`bottom-text.js:77-79`); the other two are metaText and no ink.
   */
  readonly abcMeta: Readonly<Partial<Record<string, string>>>
  readonly notes: readonly RichText[]
  readonly history: readonly RichText[]
  readonly unalignedWords: readonly RichText[]
  /**
   * **WHERE EACH FIELD WAS WRITTEN** — abcjs's `metaTextInfo`, keyed by its own field
   * names, and the range is the FIELD LINE'S OWN SPAN:
   * `{startChar: iChar, endChar: iChar + line.length}` (`abc_parse_header.js:486-489`),
   * so `title 202…219` is `T: Selection Test`.
   *
   * A field written twice keeps its FIRST start and takes the LAST end — `addMetaText`
   * updates `endChar` alone on the second visit (`tune-builder.js:433-448`).
   *
   * ONE PIECE OF PLUMBING THAT PAYS FOUR TIMES: `metaTextInfo` itself, and the
   * `startChar`/`endChar` of the selectable `title` / `subtitle` / `rhythm` / `composer` /
   * `author` / `partOrder` rows, which `TopText` builds with `info: metaTextInfo.<field>`
   * (`top-text.js:11-13`, `:23`, `:39`, `:64`, `:70`, `:75`) — that `info` is exactly what
   * `nonMusic` hands `wrapSvgEl` (`draw/non-music.js:24-30`).
   *
   * `title` is NOT here: it is `titleRanges[0]`, since a subtitle needs its own line's
   * span and the two come off the same `T:` handler.
   */
  /**
   * `G:` — the tune's GROUP. abcjs records it in `metaText`/`metaTextInfo`
   * (`abc_parse_header.js:469`) and neither `TopText` nor `BottomText` ever reads it, so it
   * is a value with no ink. Kept because a host reads `metaText`.
   */
  readonly group: RichText | null
  /** `%%header` / `%%footer`, by name — see `RunningHead`. Print-only and unbuilt in layout. */
  readonly runningHead: Readonly<Partial<Record<'header' | 'footer', RunningHead>>>
  readonly fieldRanges: Readonly<Partial<Record<string, SourceRange>>>
  /** One per entry of `titles` — `[0]` is `metaTextInfo.title`, the rest are subtitles. */
  readonly titleRanges: readonly SourceRange[]
  /**
   * **THE `%%vskip` A SUBTITLE LINE CARRIES**, parallel to `titleRanges` — `pushLine`
   * stamps a pending one onto the `{subtitle}` line like any other
   * (`tune-builder.js:904-908`), so it is part of `tune.lines`. **Nothing SPENDS it**: the
   * controller builds `Subtitle` without a vskip argument (`engraver-controller.js:239`),
   * which is why abcjs's page is byte-identical with and without the directive. See
   * `FreeTextBlock.vskip` for the same number on a block that does spend it.
   */
  readonly titleVskips: readonly (number | undefined)[]
}

/**
 * One STAFF, and the voices printed on it — the parsed result of `%%score` / `%%staves`.
 *
 * A staff is not a voice. `%%score {1 (2 3)}` puts voices 2 and 3 on ONE staff, so three
 * voices become two staves. Without this the directive's grouping punctuation is thrown
 * away and every voice gets a staff of its own, which is what abcts did until 2026-07-20
 * — five staves for a piano rag that abcjs renders on two.
 *
 * SHAPE follows abcjs's `abc_parse_directive.js` line for
 * line, rather than a grouping TREE. A tree is closer to the source
 * syntax and better for round-tripping, but it records `( … )` with its merge explicitly
 * deferred — the one thing this exists to do. A renderer needs the flattened answer:
 * which staves exist, and which voices are on each.
 */
export interface StaffGroup {
  /** Voice ids on this staff, in order. The first is the upper voice. */
  readonly voiceIds: readonly string[]
  /** `{ … }` — a brace, as on a piano grand staff. */
  readonly brace: StaffConnector | null
  /** `[ … ]` — a bracket, as over an instrument family. */
  readonly bracket: StaffConnector | null
  /**
   * Whether barlines run through to the staff below. `%%staves` connects every staff;
   * `%%score` connects only where the directive writes `|`. That is the entire difference
   * between the two spellings.
   */
  readonly connectBarLines: StaffConnector | null
}

/** Where a staff sits in a run of grouped staves. */
export type StaffConnector = 'start' | 'continue' | 'end'

/**
 * One `%%percmap <abc-note> <drum-sound> [<note-head>]` entry, as abcjs stores it.
 *
 * BOTH halves are needed and they serve different engines: `noteHead` is what the engraver
 * draws (`abstract-engraver.js:681-688`) and `sound` is the GM percussion pitch the
 * flattener plays (`writeNote`, via `pitches-to-perc.js`). abcjs keeps them in one object
 * on `tune.formatting.percmap` and so does this.
 *
 * The sound is either a MIDI number in 35–81 or one of abcjs's 47 drum names, resolved as
 * `drumNames.indexOf(name) + 35` (`abc_parse_directive.js:393-409`).
 */
export interface PercMapEntry {
  readonly sound: number
  readonly noteHead?: string
}

export interface Score {
  readonly metadata: ScoreMetadata
  readonly key: KeySignature
  /** The tune's clef, from `K:… clef=` or a bare clef name on `K:`. Defaults to treble. */
  readonly clef: Clef
  /** The *initial* meter, frozen at the header `K:`. `null` means free meter. */
  readonly meter: Meter | null
  /**
   * The tune's `Q:`, from wherever in the file it sits — abcjs models tempo tune-level
   * (`metaText.tempo`) and draws it at the head of the first system even when the field
   * is mid-tune, so a mid-tune `Q:` lands here rather than on a Measure. First one wins.
   */
  readonly tempo: Tempo | null
  /**
   * Where the tune's own `Q:` was written. abcjs draws the mark at the head of system 1
   * WHEREVER the field sits, and the element it makes still carries the field's own span —
   * which is what `tune.lines` and the selectable array hand back.
   */
  readonly tempoSourceRange?: SourceRange | null
  /**
   * The tune's `Q:` was written INLINE (`[Q:1/4=129]`) rather than as a field.
   *
   * abcjs DRAWS the mark either way — its SVG carries a `data-name="tempo"` for the inline
   * form — but only the FIELD form reaches `metaText.tempo`, which is what its audio reads.
   * Measured on a control pair: `[Q:1/4=129]CDEF` reports `tempo: 180` from `setUpAudio`
   * where `Q:1/4=129` reports 129. So the page and the clock disagree on purpose, and this
   * is what lets each take its own.
   */
  readonly tempoInline?: boolean
  readonly unitNoteLength: Rational
  /**
   * **A STANDALONE `K:` IN THE BODY RESTAMPS ONE STAFF'S KEY SIGNATURE, AGAINST THE
   * `K:`-CLEF RATHER THAN THAT STAFF'S OWN.**
   *
   * `appendStartingElement('key', …, fixKey(multilineVars.clef, multilineVars.key))` lands
   * on `staff[tune.staffNum].key` when the current voice has no note or bar yet
   * (`parse/tune-builder.js:294`), and `multilineVars.clef` is written by a `K:`'s own
   * `clef=` and by NOTHING else — a `V:… clef=bass` never touches it
   * (`abc_parse_key_voice.js:513`). So a `K:` line written after a `V:` block draws
   * TREBLE-positioned accidentals on that voice's BASS staff.
   *
   * Named here rather than folded into the voice's clef because it is deliberately
   * narrow, and a six-rung ladder through abcjs pins every edge: only the CURRENT voice's
   * staff is restamped (staff 0 keeps its own positions), and only the line that was open
   * when the `K:` was read — a second music line draws bass again. `null` when no such
   * `K:` exists, which is every tune in both corpora but one.
   *
   * ponytail: scoped to the FIRST SYSTEM rather than to abcjs's tune LINE. The two differ
   * only when the first source line WRAPS, where `wrap_lines.js:50` copies the running key
   * signature onto the continuation. **MEASURED: `abcts-ledger-gaps-4` tune 5 wraps its
   * first line and changes key after it, and is byte-exact.**
   */
  readonly firstLineKeyClef?: { readonly voiceId: string; readonly clef: Clef }
  readonly voices: readonly Voice[]
  /**
   * One entry per STAFF, in top-to-bottom order. Empty when the tune has no
   * `%%score`/`%%staves`, in which case every voice takes a staff of its own.
   */
  readonly staves: readonly StaffGroup[]
  /**
   * `%%staffsep` — minimum gap between one system's bottom staff LINE and the next
   * system's top staff line, in PIXELS at a 7.75px staff space. `null` takes the engine
   * default. abcjs reads the directive in points and scales it by 4/3, so the value here
   * is already in pixels (`staffsep * 4 / 3`).
   */
  readonly staffSep: number | null
  /** `%%sysstaffsep` — the same minimum, but between staves WITHIN a system. Pixels, or null. */
  readonly sysStaffSep: number | null
  /**
   * `%%musicspace` — the gap between the top text and the FIRST staff, in pixels.
   *
   * Spent once, before the first staff group (`write/draw/draw.js:17`), which is why a
   * mid-tune block between two groups costs nothing extra. `null` takes the engine
   * default; abcjs scales the directive's points by 4/3 (`write/renderer.js:155-156`).
   */
  readonly musicSpace: number | null
  /**
   * **abcjs's `oneParameterMeasurement` DIRECTIVES, IN PIXELS** — keyed by the directive's
   * own name. Every one of them is written in POINTS and multiplied by `4 / 3` on the way
   * in (`abc_parse_directive.js:417-423`, `write/renderer.js:140-170`), which is the same
   * conversion `%%musicspace` and `%%staffwidth` beside them already make.
   *
   * The four margins land on `renderer.padding` (screen default 15 a side, print 38 top and
   * bottom and 68 left and right) and the rest on `renderer.spacing`.
   */
  readonly measurements: Readonly<Partial<Record<string, number>>>
  /**
   * The same directives — `%%staffsep` and `%%sysstaffsep` too — in POINTS AS WRITTEN, which
   * is what `tune.formatting[cmd]` holds (`abc_parse_directive.js:421`). Carried, not
   * recovered: `(p * 4 / 3) * 3 / 4` is not `p`, and `%%titlespace 0.4in` came back as
   * `28.799999999999997` for abcjs's `28.8`.
   */
  readonly measuredPoints?: Readonly<Partial<Record<string, number>>>
  /**
   * `%%papersize legal|A4` and `%%landscape` — read ONCE, after the whole tune, to default
   * `formatting.pagewidth`/`pageheight` when no `%%pagewidth`/`%%pageheight` set them
   * (`abc_parse.js:579-594`): letter 612×792, legal 612×1008, A4 597.6×842.4, swapped by
   * `landscape`. Nothing in the drawing reads them.
   * ponytail: not carried from a FILE header to each tune the way `measurements` is.
   * ✅ MEASURED 2026-09-24: a file-header `%%papersize A4` and `%%landscape 1` reach every
   * tune's page size in both engines (`zzledger` row `model.ts:2178`).
   */
  readonly papersize?: string
  readonly landscape?: boolean
  /**
   * `%%titleleft` — the title and every subtitle anchored at the LEFT MARGIN rather than
   * centred on the page (`top-text.js:19-20`, `elements/subtitle.js:5-6`).
   */
  readonly titleLeft: boolean
  /**
   * `%%bagpipes` — `createABCVoice` opens each line with `this.stemdir = "down"` instead of
   * null (`abstract-engraver.js:229`), so every stem points down and every beam with it.
   */
  readonly bagpipes: boolean
  /** `%%flatbeams` — `calcSlant` returns 0 (`write/layout/beam.js:57-59`). */
  readonly flatBeams: boolean
  /**
   * `%%graceslurs` — the curve a grace group draws to its note. UNSET is TRUE:
   * `graceSlurs: abcTune.formatting.graceSlurs !== false` (`engraver-controller.js:197`).
   */
  readonly graceSlurs: boolean
  /**
   * `%%newpage [n]` — abcjs pushes a LINE of its own (`tune-builder.js:306-308`) that
   * draws nothing at all; `write/` never reads it. What it costs is the
   * `spacing.staffSeparation` that any non-music line standing before the first staff
   * costs (`draw/draw.js`, new in 6.7.0), which is 61.33px.
   *
   * ✅ **THE HEADER POSITION ONLY, AND A MID-TUNE ONE IS `Measure.newPageBefore`** —
   * closed 2026-09-09. A header one is `lines[0]` and spends the `staffSeparation` a
   * non-music line before the first staff spends; a mid-tune one spends nothing and is
   * simply a line where it stands.
   */
  readonly newPage: number | null
  /** Where `%%newpage` was written, so the projection can slot its LINE in source order. */
  readonly newPageAt: number | null
  /**
   * **AND IT TAKES A PENDING `%%vskip` LIKE ANY OTHER LINE** — `pushLine` stamps
   * `hash.vskip` before it pushes, whatever kind of line it is pushing
   * (`tune-builder.js:904-908`), so `%%vskip 20` then `%%newpage` puts the 20 on the
   * NEWPAGE line and leaves the staff below with none. See `FreeTextBlock.vskip` for the
   * same number on a text block and `Measure.newPageVskip` for a mid-tune one.
   */
  readonly newPageVskip?: number
  /**
   * `%%partsbox` — draw a box round every `P:` label.
   *
   * It is not only decoration: a boxed font measures `height + padding * 4` and
   * `width + padding * 4` (`write/helpers/get-text-size.js:46-48`), so the part's whole
   * reserved lane grows with it. Probed on `frere-jacques`, `partHeightAbove` is 5.7187
   * pitch without the directive and 7.7832 with it.
   */
  readonly partsBox: boolean
  /**
   * `%%jazzchords` — set a chord symbol's modifier and bass note as small sub/superscripts.
   *
   * `translateChord` (`write/creation/translate-chord.js:12-34`) splits every chord into
   * root, modifier and `/bass` and rejoins them round a `\x03` marker; `svg.js:198-211`
   * then reads that marker and nests a `font-size:0.7em` tspan for each part present.
   *
   * It is not only cosmetic: the golden generator counts a text's NESTED tspans as
   * separate LINES, `h + (n-1) * fontSize * 1.2` (`dump-svg.js:120-124`), so `"x/C"`
   * measures three lines high and its chord lane reserves 38.4px more than a plain one.
   *
   * abcjs has no way to turn it off again — the directive only ever sets it TRUE
   * (`abc_parse_directive.js:791`).
   */
  /**
   * **`%%keywarn 0` STOPS A MID-TUNE `K:` BEING DRAWN**, without stopping it taking
   * effect.
   *
   * `appendStartingElement('key', …)` is guarded on `multilineVars.keywarn !== false`
   * (`abc_parse_header.js:435-437`, `:511`), so with the directive off no key element
   * enters the stream — while `multilineVars.key` is set either way, so every note after
   * it is still spelled in the new key. The name says "warn" and the effect is the
   * DRAWING.
   *
   * **AND IT TAKES 0 OR 1, NOT `false`** — `tokens[0].intt !== 1 && tokens[0].intt !== 0`
   * is an error and the directive is dropped (`abc_parse_directive.js:941-946`), so
   * `%%keywarn false` does nothing at all. Measured: `%%keywarn 0` moves the second line's
   * first notehead from 209.316 to 213.878 and takes 1,766 bytes off the page;
   * `%%keywarn false` is byte-identical to no directive.
   */
  readonly keywarn: boolean
  /**
   * **WHETHER `%%barnumbers` / `%%measurenb` APPEARED AT ALL** — which is a different
   * question from what it was set to, and the only thing a wrap asks.
   *
   *     if (barNumbers !== undefined && …)                       // wrap_lines.js:37, :78
   *
   * `wrapLines` is handed `multilineVars.barNumbers`, and on that test alone it RENUMBERS
   * EVERY BAR from 1 with its own counter and hangs the running value on each output
   * line's staff. ⚠️ **So a wrapped tune loses both `%%setbarnb` and the FREQUENCY.**
   * Measured: `%%barnumbers 5` + `%%setbarnb 24` over eight bars draws `25 30` unwrapped
   * and `1 2 3 4 5 6 7 8` wrapped, in abcjs. `%%barnumbers 50` — which fires on no bar at
   * all — and `%%barnumbers 0`, which numbers the CLEF rather than a barline, both number
   * every bar once a wrap runs.
   *
   * ⚠️ **WHICH IS WHY "SOME MEASURE CARRIES A NUMBER" IS NOT A USABLE PROXY** and this
   * field exists: those last two shapes carry none and still renumber.
   */
  readonly barNumbersDirective?: true
  readonly jazzChords: boolean
  /**
   * `%%percmap <abc-note> <drum-sound> [<note-head>]` — the NOTEHEAD a written pitch draws
   * on a percussion staff, keyed by the note as the directive spells it (`D`, `^B`, `_c'`).
   *
   * abcjs stores the whole entry on `tune.formatting.percmap` and the engraver reads only
   * `noteHead` (`abstract-engraver.js:681-688`), looking the pitch up through
   * `pitchesToPerc` — the accidental's first letter plus the vertical position, mapped back
   * to an ABC spelling (`synth/pitches-to-perc.js`). Out of that table's range, or on a
   * double accidental, there is no entry and the head is the ordinary one.
   *
   * The `sound` half is audio and is not modelled here.
   */
  /** `%%MIDI` written before the first note — the tune's own audio settings. */
  readonly midi?: Readonly<Record<string, readonly (string | number)[]>>
  /**
   * **THE ORDER `tune.formatting` WAS FILLED IN**, for the directives that reach it.
   * abcjs writes `tune.formatting[cmd] = …` as each directive is read
   * (`abc_parse_directive.js:321`, `:421`, `:723`, `:1220`), so the object's KEY ORDER is
   * the source's — and a key already present keeps its position when set again. The
   * twenty-one FONTS are not here: `initFormatting` seeds every one of them before any
   * directive is read, so their order is fixed and known; nor are `pagewidth` and
   * `pageheight`, which abcjs appends LAST whatever the source said.
   */
  readonly formattingOrder?: readonly string[]
  /**
   * `%%map`, `%%playtempo`, `%%auquality`, `%%continuous`, `%%nobarcheck` — abcjs records
   * `tune.formatting[cmd] = restOfString` (the line after the command, comment stripped and
   * trimmed) and implements none of them (`abc_parse_directive.js:1214-1220`). The value is
   * published so `tune.formatting` serialises as abcjs's.
   */
  readonly recordedDirectives?: Readonly<Record<string, string>>
  readonly percMap: Readonly<Record<string, PercMapEntry>>
  /**
   * `%%MIDI drummap <abc-note> <midi>` — the written LETTER to a GM percussion pitch.
   *
   * abcjs stamps the result onto the note at PARSE time (`abc_parse_music.js:1127-1134`),
   * keyed by the raw source character plus any accidental prefix, and only on a percussion
   * clef. `adjustPitch` then returns that pitch outright — no key signature, no transpose.
   * Kept as a map rather than baked onto the note because the renderer has no use for it.
   */
  readonly drumMap?: Readonly<Record<string, number>>
  /**
   * `%%stretchlast` — whether to justify the LAST music line, and how nearly full it has
   * to be first. `null` when the directive is absent, which is a different rule and not a
   * default: abcjs then falls back to "justify only if the line is at least 66% of the
   * page", kept "for backward compatibility. The break isn't quite the same for some
   * reason" (`write/layout/layout.js:100-102`).
   *
   * With a value, the test is on how much the line LACKS:
   * `stretch = 1 - (lineWidth + padding) / targetWidth < stretchlast`
   * (`:104-107`). Bare `%%stretchlast` and `true` are 1, `false` is 0, and a number 0..1
   * is itself (`abc_parse_directive.js:1294-1305`).
   */
  readonly stretchLast: number | null
  /**
   * **`%%staffnonote 0` — DROP EVERY STAFF THAT HOLDS NOTHING BUT RESTS.**
   *
   * ⚠️ **THE SENSE OF THE BOOLEAN IS INVERTED, AND abcjs'S OWN COMMENT SAYS SO** — *"The
   * sense of the boolean is opposite here. `0` means true"*
   * (`abc_parse_directive.js:906-916`). So this is TRUE for `%%staffnonote 0` and false for
   * `1`, which is the default.
   *
   * `cleanUp` then nulls any STAFF — not voice — none of whose voices satisfies
   * `containsNotesStrict`, and filters the nulls out (`tune-builder.js:70-93`). That test is
   * `el_type === 'note' && (rest === undefined || chord !== undefined)`, so **a rest
   * carrying a chord symbol keeps its staff alive** where a bare rest does not.
   *
   * Measured on a two-voice tune whose second voice is `zzzz|`: abcjs draws ONE staff and no
   * rests at all where we drew two staves and four rests — 78.83px of page.
   */
  readonly staffNoNote: boolean
  /** `%%staffwidth` — the music area in PIXELS, or `null` for the engine default. */
  readonly staffWidth: number | null
  /**
   * `%%scale` — the whole page CSS-scaled, and every unscaled item divided back out.
   *
   * `adjustNonScaledItems` divides the music width, all four page margins and the header
   * and footer font sizes by it (`engraver-controller.js:124-126`, `renderer.js:79-86`),
   * then `setPaperSize` CSS-scales the finished SVG — so the tune is laid out LARGER and
   * drawn smaller, which is why a `%%scale 0.8` page is `700 / 0.8` wide.
   *
   * It WINS over print's own 0.75 (`engraver-controller.js:213-216`), and `NaN` or `0` is
   * no directive at all (`abc_parse_directive.js:336-339`).
   */
  readonly scale: number | null
  /**
   * `%%maxStaves` — an INCIPIT: draw at most this many staff lines and stop.
   *
   * abcjs counts them as it draws and `break`s past the limit
   * (`write/draw/draw.js:33-38`), so the rest of the tune is laid out and never painted.
   */
  readonly maxStaves: number | null
  /**
   * Free-text blocks standing BEFORE any music, in source order — one per `%%center`,
   * one per `%%text`, and ONE per `%%begintext` … `%%endtext` however many lines it holds.
   *
   * abcjs builds one `FreeText` per directive (`creation/elements/free-text.js`) and the
   * two spellings differ in more than alignment: `%%center` emits its row bare, `%%text`
   * spends `{ move: fontSize / 2 }` first. Measured on abcjs's own output with a control
   * pair — `%%center A` costs 23.27px and `%%text A` costs 33.77, and their rows sit
   * exactly that 10.5 apart.
   */
  /**
   * Characters the music scan could not read — a bare `#`, or the `^3/2` of a microtone
   * strict refuses. abcjs answers NULL for them (`startI` is taken per iteration and an
   * iteration that appends nothing leaves its characters to nobody), so `tune.lines` must
   * not tile an element's span back over one.
   */
  readonly unreadable?: readonly SourceRange[]
  readonly textAbove: readonly FreeTextBlock[]
  /**
   * **A WRAP RAN AND THE MUSIC IS NOT ON OUTPUT LINE 0, SO NO LINE PRINTS THE METER.**
   *
   * `addLineBreaks` copies every key of the input staff onto each output line except
   * `voices`, and skips one more:
   *
   *     if (keys[k] === "meter" && action.line !== 0) skip = true;      // wrap_lines.js:43
   *
   * ⚠️ **AND `action.line` IS THE OUTPUT LINE INDEX OVER THE WHOLE TUNE, COUNTING THE
   * NON-MUSIC ROWS.** `findLineBreaks` advances one `outputLine` for a subtitle, a
   * `%%text`, a `%%sep` and a `%%newpage` exactly as it does for a staff line
   * (`wrap_lines.js:150-153`) — so a tune whose first row is a subtitle has its music on
   * line 1 and loses the meter on EVERY system, the first included. The name reads as
   * though it only suppresses the REPRINTS.
   *
   * Measured over the corpus under `{wrap, staffwidth: 400}`: 41 of 685 fixtures put the
   * music off line 0, and `staff.meter` is absent on all 41.
   */
  readonly wrapDroppedMeter?: true
  /**
   * The same standing AFTER the music. As well as being drawn, these make the last music
   * line no longer the LAST line, so abcjs justifies it like any other.
   *
   * Free text BETWEEN two music lines does not land here — it is placed where it is
   * written, byte-identical to abcjs (`scripts/zzledger.mjs`, `model.ts:2003`).
   */
  readonly textBelow: readonly FreeTextBlock[]
  /**
   * Every `%%<type>font` the tune set. Absent entries mean "abcjs's default", and the
   * renderer answers those with its own constant rather than by computing a size that
   * happens to equal it — the same load-bearing null `vocalFont` has.
   */
  readonly fonts: Readonly<Partial<Record<AbcFontType, LyricFont>>>
  /**
   * **THE FONTS AS THEY STOOD AT THE END OF THE HEADER**, which is what `tune.formatting`
   * reports for the ELEVEN CHANGING types. `getChangingFont` writes `tune.formatting[cmd]`
   * only `if (multilineVars.is_in_header)` — "If the font appears in the header, then it
   * becomes the default font" (`abc_parse_directive.js:315-322`) — so a `%%gchordfont` in
   * the BODY changes what is DRAWN and not what `formatting` reports. The other ten go
   * through `getGlobalFont` and always report the latest.
   */
  readonly headerFonts?: Readonly<Partial<Record<AbcFontType, LyricFont>>>
  readonly sourceStartOffset: number
  readonly keySourceRange: SourceRange | null
  readonly meterSourceRange: SourceRange | null
}

// ─── Diagnostics ─────────────────────────────────────────────────────────────

export type Severity = 'error' | 'warning' | 'info'

/**
 * The five things a `%%`-directive can move to the other side of the staff, in
 * `addFormattingOptions`'s own order (`abc_parse.js:120-138`).
 *
 * ⚠️ **`measurefont` AND `repeatfont` HAVE NO POSITION COUNTERPART HERE ON PURPOSE.**
 * abcjs's `elType === 'bar'` arm sets four of these on `el` — and `el` is the ACCUMULATOR,
 * discarded one line later by `el = {}`, while `appendElement('bar', …, bar)` publishes
 * `bar` (`abc_parse_music.js:305-309`). So a bar's positioning is written to an object
 * nothing reads, and no bar abcjs produces has ever carried one. Measured on a control
 * with all five directives set: every note carries all five, the bars carry nothing.
 */
export type PositionKind =
  | 'vocalPosition'
  | 'dynamicPosition'
  | 'chordPosition'
  | 'ornamentPosition'
  | 'volumePosition'

/** `positionChoices` — `['auto', 'above', 'below', 'hidden']` (`abc_parse_directive.js:751`). */
export type ElementPosition = 'auto' | 'above' | 'below' | 'hidden'

export interface Diagnostic {
  /** Stable kebab-case identifier, e.g. `unknown-field`. */
  readonly code: string
  readonly severity: Severity
  readonly message: string
  readonly range: SourceRange | null
  /**
   * Where inside `range` the offending character stands, when the message cannot say.
   *
   * Almost every diagnostic points at its own range and needs none of this. A `K:` field's
   * `Unknown parameter` is the exception: its range is the whole FIELD VALUE, because that
   * is the text abcjs prints, and `K:C clef=alto =f` raises two of them on two ADJACENT
   * characters — so looking a token up in the text finds the `=` inside `clef=` for the
   * first and nothing for the second.
   */
  readonly column?: number
}

/** Position on the circle of fifths for a natural step: F=-1, C=0, G=1, D=2 … */
const NATURAL_FIFTHS: Readonly<Record<DiatonicStep, number>> = {
  f: -1,
  c: 0,
  g: 1,
  d: 2,
  a: 3,
  e: 4,
  b: 5,
}

/** How far each mode sits from major on the circle. D dorian has no accidentals, so -2. */
const MODE_FIFTHS: Readonly<Record<Mode, number>> = {
  lydian: 1,
  major: 0,
  mixolydian: -1,
  dorian: -2,
  minor: -3,
  phrygian: -4,
  locrian: -5,
}

/**
 * Signed accidental count for a key: positive is that many sharps, negative that many
 * flats. Derived from the circle of fifths rather than a lookup table of key names,
 * which is the reason `KeySignature` stores a tonic and a
 * mode instead of an accidental list.
 */
/**
 * ⚠️ **MEASURED AND NOT LANDED: 48 OF 168 KEY SPELLINGS DIFFER FROM abcjs** (2026-09-08,
 * `scripts/zzledger.mjs`). The clamp below is OURS; abcjs does not compute fifths at all.
 *
 *     K:D#     abcjs 3 flats     abcts 7 sharps
 *     K:Cbmin  abcjs 1 sharp     abcts 7 flats
 *     K:Fb     abcjs 0           abcts 7 flats
 *
 * **abcjs CONSULTS TWO TABLES AND HAS NO ARITHMETIC.** `relativeMajor` maps a key+mode
 * spelling to its relative major through a reverse index of 16 majors x 10 mode spellings,
 * then `keyAccidentals` looks THAT up in a 23-entry table — which carries five off-spec
 * enharmonics under abcjs's own comment *"These SOUND the same as what's written, but they
 * aren't right"* (`A#` 2 flats, `B#` 0, `D#` 3 flats, `E#` 1 flat, `G#` 4 flats). A name in
 * neither table returns `null`, and `transpose.keySignature`'s `if (!k) return
 * multilineVars.key` **KEEPS THE KEY IN FORCE** — no warning, no change.
 *
 * ✅ That last part is PROVEN rather than read: `[K:C#lyd]` after `K:D` draws D's two
 * sharps again, after `K:Bb` draws Bb's two flats. Three inline controls, three agreements.
 * ⚠️ What is NOT pinned is the HEADER seed — a bare `K:Cbmin` gives 1 sharp and a bare
 * `K:C#lyd` 5 sharps, and the value depends only on the MODE, not the root. Something sets
 * `multilineVars.key` before the fallback reads it and this has not been instrumented.
 *
 * So the mechanism is certain, one edge of it is not, and **a half-understood port is worth
 * less than a written-down measurement** — the rule this repo has paid for more than once.
 * Declared in `ABCJS-DIFFERENCES.md` and gated by the ledger sweep.
 */
export function keyFifths(key: KeySignature): number {
  if (key.none) return 0
  /**
   * **abcjs's OWN ANSWER WHEREVER IT HAS ONE.** It computes nothing here: `relativeMajor`
   * maps a spelling to its relative major and `keyAccidentals` looks that up in a 23-entry
   * table, which carries five off-spec enharmonics under abcjs's own comment *"These SOUND
   * the same as what's written, but they aren't right"*. Table and arithmetic agree on every
   * key that is physically possible and part company on the 37 groups that are not — which
   * was the whole of a 48-of-168-spelling divergence in strict mode. Harvested by RUNNING
   * abcjs (`scripts/harvest-abcjs-keys.mjs`), never transcribed.
   */
  const abcjs = ABCJS_KEYS[abcjsKeyId(key)]
  if (abcjs !== undefined) return abcjs.fifths
  // Each sharp on the tonic moves it seven places round the circle: C→C# is 0→7.
  const fifths = NATURAL_FIFTHS[key.tonic.step] + 7 * key.tonic.accidental + MODE_FIFTHS[key.mode]
  // Beyond ±7 the signature would need double accidentals. Real ABC does reach K:A#
  // (10 sharps); clamping draws seven rather than indexing off the end of the table.
  return Math.max(-7, Math.min(7, fifths))
}

/** `Cb|minor` — the shape `ABCJS_KEYS` is keyed by. See `keyFifths`. */
export function abcjsKeyId(key: KeySignature): string {
  const acc = key.tonic.accidental === 1 ? '#' : key.tonic.accidental === -1 ? 'b' : ''
  return `${key.tonic.step.toUpperCase()}${acc}|${key.mode}`
}

/**
 * **abcjs DOES NOT RECOGNISE THIS KEY AT ALL**, so `transpose.keySignature` returns the key
 * IN FORCE and only the mode is overwritten (`abc_parse_key_voice.js:314-317`). In a HEADER
 * that is the seed `keyFifths` reports; INLINE it means the key does not change at all.
 */
export function abcjsKeepsKey(key: KeySignature): boolean {
  return ABCJS_KEYS[abcjsKeyId(key)]?.keeps === true
}


/**
 * **EACH VOICE KEEPS ITS OWN SOURCE LINES — system k holds every voice's k-th line.**
 *
 * abcjs's `tune.lines[k]` is built from the k-th music line each voice wrote, so a voice
 * that writes two bars on one line beside a voice that splits them across two puts both of
 * its bars on line 0, and the second voice's second bar alone on line 1
 * (`tune-builder.js` `startNewLine` / `setCurrentVoice`). Ours broke every voice wherever ANY
 * voice broke. This regroups the measures by source line and pads each system's shorter
 * voices with `lineAbsent` placeholders, so a column is still one time slot.
 *
 * The IDENTITY on every tune whose voices break together — which is every tune whose voices
 * agree — so nothing downstream moves unless the voices disagree. Measured 2026-09-25.
 */
export function alignVoiceLines(score: Score): Score {
  const voices = alignVoiceMeasures(score.voices)
  return voices === score.voices ? score : { ...score, voices }
}

/** `alignVoiceLines` over the voices alone — the parser runs it before its later passes. */
export function alignVoiceMeasures<V extends Voice>(input: readonly V[]): readonly V[] {
  const score = { voices: input }
  const linesOf = (measures: readonly Measure[]): Measure[][] => {
    const lines: Measure[][] = []
    measures.forEach((m, i) => {
      if (i === 0 || m.startsSystem || lines.length === 0) lines.push([])
      lines[lines.length - 1]?.push(m)
    })
    return lines
  }
  const perVoice = score.voices.map((v) => linesOf(v.measures))
  const count = Math.max(0, ...perVoice.map((l) => l.length))
  const widths = Array.from({ length: count }, (_, k) =>
    Math.max(0, ...perVoice.map((l) => l[k]?.length ?? 0)),
  )
  const aligned = perVoice.every(
    (lines) =>
      lines.length === count && lines.every((line, k) => line.length === widths[k]),
  )
  if (aligned) return input
  const placeholder = (startsSystem: boolean): Measure => ({
    events: [],
    overlays: [],
    keyChange: null,
    keyChangeSourceRange: null,
    meterChange: null,
    meterChangeSourceRange: null,
    volta: null,
    voltaSourceRange: null,
    partLabel: null,
    partLabelSourceRange: null,
    startsSystem,
    lineAbsent: true,
    openingBarline: null,
    openingBarlineSourceRange: null,
    closingBarline: null,
    sourceRange: null,
    closingBarlineSourceRange: null,
  })
  return score.voices.map((voice, v) => ({
      ...voice,
      measures: widths.flatMap((width, k) => {
        const line = perVoice[v]?.[k] ?? []
        return [
          ...line.map((m, i) => (i === 0 && !m.startsSystem ? { ...m, startsSystem: true } : m)),
          ...Array.from({ length: width - line.length }, (_, i) =>
            placeholder(line.length === 0 && i === 0),
          ),
        ]
      }),
    }))
}
