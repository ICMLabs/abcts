/**
 * ABC parser.
 *
 * Line-oriented and single-pass: this owns line splitting and field/music
 * classification, and runs the lexer only over music lines. It never throws — everything is lenient recovery plus collected
 * diagnostics.
 *
 * IMPLEMENTED: X/T/C/R/M/L/K/V headers and their inline `[V:2]` forms, notes, rests,
 * chords, barlines, measures, broken rhythm, tuplets, microtones, `&` overlays,
 * `%%score` voice ordering, `%%begintext` blocks, `+:` continuations, chord symbols,
 * annotations and decorations.
 * Also read: `U:` user-defined symbols, `P:` part labels, `w:`/`W:` lyrics, and the
 * `clef=` / `octave=` / `middle=` / `stafflines=` / `style=` modifiers on both `K:` and
 * `V:`.
 * Symbol lines (`s:`) and abcjs's `%%` directive switch are implemented.
 * ⚖️ The header part ORDER (`P:ABAB`) was on this list and is NOT a parity item: measured
 * 2026-09-16, abcjs carries it at `metaText.partOrder` and expands nothing, which is
 * exactly what happens here. See `tests/part-order-header.test.ts`.
 */

import {
  type OverlayElement,
  type OverlayLine,
  resolveOverlays,
} from '../core/overlays.js'
import {
  abcjsKeepsKey,
  alignVoiceMeasures,
  ABC_FONT_DEFAULT_PT,
  type AbcFontType,
  Accidental,
  BAGPIPE_ACCIDENTALS,
  type Barline,
  type Chord,
  type Clef,
  type ClefShape,
  type CompatibilityMode,
  DEFAULT_STAFF_LINES,
  DEFAULT_VOCALFONT_PT,
  type Diagnostic,
  type DiatonicStep,
  defaultClef,
  defaultMode,
  type FreeTextBlock,
  type GracePitch,
  isCompoundMeter,
  isStrict,
  type KeyAccidental,
  type KeySignature,
  type LyricFont,
  type Measure,
  type Meter,
  type Mode,
  type MusicEvent,
  measureDuration,
  type Note,
  type NoteStyle,
  type PercMapEntry,
  type Pitch,
  type Rational,
  type Rest,
  type RestKind,
  type RichText,
  ratEq,
  rational,
  ratToNumber,
  ratLt,
  ratMul,
  type Score,
  type RunningHead,
  type ScoreMetadata,
  type SourceRange,
  type StaffConnector,
  type StaffGroup,
  sourceRange,
  stepIndex,
  type Tempo,
  type Voice,
  type PositionKind,
  type ElementPosition,
} from '../core/model.js'
import { Lexer, type Token } from './lexer.js'
import { decodeTextString, setAbcjsEscapes } from './text.js'
import { visualTranspose } from './visual-transpose.js'

/** The host's `visualTranspose` param for this parse — see `ParseOptions`. */
let HOST_TRANSPOSE = 0

/**
 * Both branches carry everything.
 *
 * An ABC file is a collection of tunes, so a fatal error in one must not discard the
 * others — the original shape returned only `errors` on failure, throwing away every
 * successfully parsed score and every warning alongside it. `ok` reports whether any
 * diagnostic reached `error` severity; `scores` and `diagnostics` are always present, and
 * `errors` is the pre-filtered subset so a consumer need not filter by severity itself.
 *
 * Nothing currently emits `error` severity, so `ok` is always true today. The branch is
 * kept because ARCHITECTURE.md mandates a Result type and fatal errors are a plausible
 * near-term need — but it no longer loses work if one appears.
 */
export type ParseResult = {
  readonly scores: readonly Score[]
  readonly diagnostics: readonly Diagnostic[]
} & ({ readonly ok: true } | { readonly ok: false; readonly errors: readonly Diagnostic[] })

/**
 * abcjs's `drumNames` — General MIDI percussion 35 to 81, in order, one name per pitch.
 *
 * `%%percmap D bass-drum-1` resolves by POSITION: `drumNames.indexOf(name) + 35`
 * (`abc_parse_directive.js:343-406`). The list IS the mapping; there is no table of
 * name→number anywhere in abcjs, which is why the order is load-bearing and the entries
 * are reproduced verbatim rather than sorted or de-duplicated.
 */
const DRUM_NAMES: readonly string[] = [
  'acoustic-bass-drum',
  'bass-drum-1',
  'side-stick',
  'acoustic-snare',
  'hand-clap',
  'electric-snare',
  'low-floor-tom',
  'closed-hi-hat',
  'high-floor-tom',
  'pedal-hi-hat',
  'low-tom',
  'open-hi-hat',
  'low-mid-tom',
  'hi-mid-tom',
  'crash-cymbal-1',
  'high-tom',
  'ride-cymbal-1',
  'chinese-cymbal',
  'ride-bell',
  'tambourine',
  'splash-cymbal',
  'cowbell',
  'crash-cymbal-2',
  'vibraslap',
  'ride-cymbal-2',
  'hi-bongo',
  'low-bongo',
  'mute-hi-conga',
  'open-hi-conga',
  'low-conga',
  'high-timbale',
  'low-timbale',
  'high-agogo',
  'low-agogo',
  'cabasa',
  'maracas',
  'short-whistle',
  'long-whistle',
  'short-guiro',
  'long-guiro',
  'claves',
  'hi-wood-block',
  'low-wood-block',
  'mute-cuica',
  'open-cuica',
  'mute-triangle',
  'open-triangle',
]

// ─── Field parsing ───────────────────────────────────────────────────────────

const MODES: ReadonlyArray<readonly [string, Mode]> = [
  ['mix', 'mixolydian'],
  ['dor', 'dorian'],
  ['phr', 'phrygian'],
  ['lyd', 'lydian'],
  ['loc', 'locrian'],
  // ABC accepts `ionian` and `aeolian`; they are folded to their canonical names so key
  // equality stays structural.
  ['ion', 'major'],
  ['aeo', 'minor'],
  ['maj', 'major'],
  ['min', 'minor'],
  ['m', 'minor'],
]

/**
 * A fresh object each call. Returning one shared constant meant the first parse() froze a
 * module-level singleton — a cross-call side effect from a pure function — and made
 * `scoreA.key === scoreB.key` true for any two C-major tunes.
 */
const defaultKey = (): KeySignature => ({
  tonic: { step: 'c', accidental: Accidental.natural },
  mode: 'major',
  none: false,
})

function parseKey(content: string): KeySignature {
  // `K:none` means NO key signature — no alterations, and a renderer draws nothing. It is
  // not C major, even though both alter no steps.
  if (/^none\b/i.test(content.trim())) return { ...defaultKey(), none: true }
  // `clef=`, `octave=`, `middle=` and `stafflines=` also ride on K:, and are read by the
  // K: case in `field()` rather than here — this function returns the KEY alone.
  // `transpose=` is SOUNDING-ONLY and rides on `V:` — see `Voice.transpose`. abcjs's
  // renderer never reads it either, so no "written half" is owed; this line used to call
  // it unrealized, which reads as work outstanding where there is none.
  //
  // The `K:` FORM is read too, in the `case 'K'` arm rather than here: abcjs's modifier
  // switch is shared between the two fields (`abc_parse_key_voice.js:411-418`).
  const bagpipe = /^\s*(HP|Hp)(?![A-Za-z])/.exec(content)?.[1] as 'HP' | 'Hp' | undefined
  if (bagpipe !== undefined) {
    const own = parseKeyAccidentals(content.trim().slice(2))
    const printed = bagpipe === 'Hp' ? BAGPIPE_ACCIDENTALS : []
    const extra = [
      ...printed.map((a) => own.find((o) => o.step === a.step) ?? a),
      ...own.filter((o) => !printed.some((a) => a.step === o.step)),
    ]
    return { ...defaultKey(), none: true, bagpipe, ...(extra.length > 0 ? { extra } : {}) }
  }
  const spec = (content.split(/\s+/)[0] ?? '').trim()
  // UPPERCASE ONLY. abcjs's `getKeyPitch` is a switch on `A`..`G` with the lowercase cases
  // COMMENTED OUT (`abc_tokenizer.js:33-46`), so `K:cm` finds no key at all and the tune
  // is C major with nothing printed — `synth-midi-02-staccato` is exactly that, and
  // drawing C minor's three flats put every note in it 34.3px right of abcjs's.
  const head = spec[0]
  if (!head || head < 'A' || head > 'G') return defaultKey()

  let i = 1
  let accidental: Accidental = Accidental.natural
  if (spec[i] === '#') {
    accidental = Accidental.sharp
    i++
  } else if (spec[i] === 'b') {
    accidental = Accidental.flat
    i++
  }

  // THE MODE MAY BE ITS OWN TOKEN. `K:F# dor` is F# dorian — abcjs consumes the pitch and
  // the accidental and THEN calls `getMode` on whatever is left, across the space
  // (`abc_parse_key_voice.js:256-283`). Reading only the first token made it F# MAJOR:
  // six sharps against dorian's four, and `visual-transpose-output-06`'s single note sat
  // 20.5px right of abcjs's on two accidentals it should never have drawn.
  //
  /**
   * MATCHED ON THE FIRST THREE CHARACTERS, exactly as `getMode` does, and never as a
   * prefix of the whole word: `middle=B` reads `mid` and `merge` reads `mer`, neither of
   * which is a mode.
   *
   * ⚠️ **AND `m` IS MINOR WHENEVER THE NEXT CHARACTER IS ` `, `^`, `_` OR `=`.** That is
   * `getMode`'s own truncation — `firstThree = firstThree[0]`, with abcjs's comment "this
   * will handle the case of 'm'" (`abc_tokenizer.js`) — so `K:C m=B` is C MINOR, not a
   * middle-line override. This read `m` as a mode only when it stood ALONE, which put the
   * tune in C major and drew neither the three flats nor the natural.
   */
  const modeOf = (word: string): Mode | null => {
    const three = word.slice(0, 3).toLowerCase()
    const w = three.length > 1 && ' ^_='.includes(three[1] ?? '') ? (three[0] ?? '') : three
    return MODES.find(([prefix]) => prefix === w)?.[1] ?? null
  }
  const rest = spec.slice(i)
  const words = content.trim().split(/\s+/)
  const next = words[1] ?? ''
  const inlineMode = modeOf(rest)
  const nextMode = rest === '' ? modeOf(next) : null
  const mode = inlineMode ?? nextMode ?? 'major'
  /**
   * **AND `getMode` CONSUMES ONLY THE ALPHABETIC RUN IT MATCHED** — `len: skipAlpha(str, i)`
   * — so whatever follows it on the SAME token is still scanned for accidentals.
   * `K:C m=B` is C minor with a natural B, both drawn; abcjs's own probe reads two flats
   * and one natural. With the mode slot already filled (`K:Cmaj m=B`) the token never
   * reaches `getMode` at all and the modifier switch takes it as the middle override, which
   * is why the skip list below has to see the whole word in that case and not in this one.
   */
  const scanText =
    nextMode === null
      ? content
      : words.map((w, k) => (k === 1 ? w.replace(/^[A-Za-z]+/, '') : w)).join(' ')
  const extra = parseKeyAccidentals(scanText)
  return {
    tonic: { step: head.toLowerCase() as DiatonicStep, accidental },
    mode,
    none: false,
    ...(extra.length > 0 ? { extra } : {}),
  }
}

/**
 * `^/f`, `_B`, `__A`, `=c` — accidentals written on a `K:` field after the key and mode.
 *
 * abcjs's `getKeyAccidentals2` (`abc_tokenizer.js:283-340`): `^` optionally doubled or
 * followed by `/`, likewise `_`, or a bare `=`, then a note letter. In QUARTER tones,
 * because the field can write a half-sharp that `Accidental` has no value for.
 *
 * ⚠️ **AND A MODIFIER'S OWN `=` IS ONE OF THE THREE SIGNS.** The note here used to say a
 * scan over the whole value "cannot collide" with `clef=` and friends because none of them
 * carries a `^` or `_` before a letter — true, and beside the point: a BARE `=` is an
 * accidental too, so `K:C clef=C` read a natural on C, drew a key signature abcjs does not
 * and widened the staff by 15.4px. `clef=alto` escaped only because the `(?![A-Za-z=])`
 * guard saw the `l`.
 *
 * abcjs never scans the whole value: `getKeyAccidentals2` runs on what follows the key and
 * mode, and the MODIFIER LOOP takes over from the first keyword on
 * (`abc_parse_key_voice.js:380-520`). So the accidentals are a PREFIX, and the scan stops
 * at the first modifier word rather than skipping it — measured, because the two differ:
 * `K:C =f clef=alto` draws the natural and `K:C clef=alto =f` draws NOTHING, abcjs
 * warning "Unknown parameter: =" and dropping it.
 *
 * ⚠️ **AND NOT EVERY `x=y` IS A MODIFIER** — `K:C=c` really is a natural, measured — which
 * is why the stop tests the switch's own keywords and the bare clef names, and why the
 * KEY's own word is never one of them.
 */
/** `addFormattingOptions`'s own order for a note (`abc_parse.js:122-126`). */
const POSITION_KINDS: readonly PositionKind[] = [
  'vocalPosition',
  'dynamicPosition',
  'chordPosition',
  'ornamentPosition',
  'volumePosition',
]

/** `positionChoices` — `abc_parse_directive.js:751`. */
const POSITION_CHOICES: ReadonlySet<string> = new Set(['auto', 'above', 'below', 'hidden'])

/** The directive word each one answers to, in the switch's own order. */
const POSITION_DIRECTIVES: Readonly<Record<string, PositionKind>> = {
  vocal: 'vocalPosition',
  dynamic: 'dynamicPosition',
  gchord: 'chordPosition',
  ornament: 'ornamentPosition',
  volume: 'volumePosition',
}

const KEY_VOICE_MODIFIERS: ReadonlySet<string> = new Set([
  'clef', 'cl', 'middle', 'm', 'transpose', 'stafflines', 'staffscale', 'octave', 'style',
  'name', 'nm', 'subname', 'sname', 'snm', 'scale', 'score', 'space', 'spc', 'staves',
  'stave', 'stv', 'brace', 'brc', 'bracket', 'brk', 'volume', 'cue', 'gchords', 'gch',
  'stem', 'stems', 'merge',
])

function parseKeyAccidentals(content: string): KeyAccidental[] {
  const out: KeyAccidental[] = []
  const isModifier = (word: string): boolean =>
    KEY_VOICE_MODIFIERS.has((/^([A-Za-z]+)=/.exec(word)?.[1] ?? '').toLowerCase()) ||
    /^(?:treble|bass|alto|tenor|perc|none)/i.test(word)
  const words = content.trim().split(/\s+/)
  const stop = words.findIndex((w, i) => i > 0 && isModifier(w))
  const scanned = (stop < 0 ? words : words.slice(0, stop)).join(' ')
  for (const m of scanned.matchAll(/(\^\^|\^\/|\^|__|_\/|_|=)([A-Ga-g])(?![A-Za-z=])/g)) {
    const sign = m[1] ?? ''
    const quarters =
      sign === '^^'
        ? 4
        : sign === '^/'
          ? 1
          : sign === '^'
            ? 2
            : sign === '__'
              ? -4
              : sign === '_/'
                ? -1
                : sign === '_'
                  ? -2
                  : 0
    out.push({ step: (m[2] ?? 'c').toLowerCase() as DiatonicStep, quarters })
  }
  return out
}

/**
 * **A `K:` TOKEN THE MODIFIER LOOP DOES NOT RECOGNISE IS A WARNING, AND IT CARRIES ITS OWN
 * COLUMN.** `default: warn("Unknown parameter: " + tokens[0].token, str, tokens[0].start)`
 * (`abc_parse_key_voice.js:518-519`) — `tokens[0].start`, an offset abcjs has in hand and
 * which a reader cannot recover from the token's TEXT. `K:C clef=alto =f` is TWO warnings
 * on two ADJACENT characters, and looking either one up with `indexOf` finds the `=` inside
 * `clef=` instead.
 *
 * So this walks abcjs's own consumption — the key head, the two deprecated words, the
 * accidentals and then the modifier switch — and reports what the switch's `default` arm
 * reaches. NOTHING HERE IS APPLIED: the key, the clef and the style are read by their own
 * functions above, and this is the DIAGNOSTIC alone.
 *
 * ponytail: the `Unsupported key signature` early return is not reproduced, so a
 * `K:Cbmin clef=x` would report a parameter abcjs never reaches. No corpus tune writes an
 * impossible key with a modifier after it; add the guard when one does.
 *
 * ✅ **THE WARNING PREDICTION IS CORRECT AND THE CONTROL FOUND SOMETHING ELSE**
 * (`scripts/zzledger.mjs`, 2026-09-08). `K:Cbmin clef=bass` raises no warning in EITHER
 * engine and both take the bass clef — the early return is unreachable for every one of
 * the 189 key spellings probed, because `standardKey` returns a truthy object rather than
 * `undefined`. What the control actually caught is the SIGNATURE: see `keyFifths`.
 *
 * ✅ **AND `tune.lines` — FIXED 2026-09-24.** It published `root: "C", acc: "b"` where abcjs
 * publishes the seed's `none` / `""`; see `keyElement` in `compat/selectables.ts`.
 */
interface KeyToken {
  type: 'quote' | 'alpha' | 'number' | 'punct'
  token: string
  readonly start: number
}

/**
 * `tokenizer.tokenize(str, 0, str.length)` (`abc_tokenizer.js:445-503`), whole, with
 * `alphaUntilWhiteSpace` off — which is the call `parseKey` makes.
 *
 * ⚠️ **AND `i` IS DELIBERATELY STALE ACROSS ITERATIONS.** abcjs tests `line[i + 1]` for the
 * digit after a `.` or a `-` while `i` still holds the END of the PREVIOUS token, and that
 * is what makes `K:treble-8` one clef: at the `-`, `i` is the `treble` run's end, `line[i+1]`
 * is the `8`, and the number branch takes `-8` whole. Written the obvious way —
 * `line[start + 1]` — the `-` is punctuation and the clef loses its octave.
 */
const tokenizeKeyValue = (line: string): KeyToken[] => {
  const isLetter = (c: string | undefined): boolean =>
    c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'))
  const isNumber = (c: string | undefined): boolean =>
    c !== undefined && c >= '0' && c <= '9'
  // `getMeat` — the comment goes and both ends are trimmed (`abc_tokenizer.js:424-435`).
  const blank = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\x12'
  const comment = line.indexOf('%')
  let end = comment >= 0 ? comment : line.length
  let start = 0
  while (start < end && blank(line[start])) start += 1
  while (start < end && blank(line[end - 1])) end -= 1

  const tokens: KeyToken[] = []
  let i = Number.NaN
  while (start < end) {
    if (line[start] === '"') {
      i = start + 1
      while (i < end && line[i] !== '"') i += 1
      tokens.push({ type: 'quote', token: line.substring(start + 1, i), start: start + 1 })
      i += 1
    } else if (isLetter(line[start])) {
      i = start + 1
      while (i < end && isLetter(line[i])) i += 1
      tokens.push({ type: 'alpha', token: line.substring(start, i), start })
    } else if (
      (line[start] === '.' && isNumber(line[i + 1])) ||
      isNumber(line[start]) ||
      (line[start] === '-' && isNumber(line[i + 1]))
    ) {
      i = start + 1
      while (i < end && isNumber(line[i])) i += 1
      if (line[i] === '.' && isNumber(line[i + 1])) {
        i += 1
        while (i < end && isNumber(line[i])) i += 1
      }
      tokens.push({ type: 'number', token: line.substring(start, i), start })
    } else if (line[start] === ' ' || line[start] === '\t') {
      i = start + 1
    } else {
      tokens.push({ type: 'punct', token: line[start] ?? '', start })
      i = start + 1
    }
    start = i
  }
  return tokens
}

/**
 * `getMode`'s own `len > 0` (`abc_tokenizer.js:67-93`), for ONE TOKEN.
 *
 * Its truncation rule — "this will handle the case of 'm'" — tests the SECOND character for
 * a space, `^`, `_` or `=`, none of which can appear inside an alpha token, so on a token
 * stream the first three characters are the whole test. `parseKey` above needs the rule
 * itself because it reads WORDS.
 */
const isModeToken = (token: string): boolean =>
  ['mix', 'dor', 'phr', 'lyd', 'loc', 'aeo', 'maj', 'ion', 'min', 'm'].includes(
    token.slice(0, 3).toLowerCase(),
  )

/** `getKeyAccidentals2` (`abc_tokenizer.js:283-340`) — the CONSUMPTION alone. */
const eatKeyAccidentals = (tokens: KeyToken[]): void => {
  while (tokens.length > 0) {
    const sign = tokens[0]?.token
    if (sign === '^' || sign === '_') {
      tokens.shift()
      if (tokens.length === 0) return
      if (tokens[0]?.token === sign || tokens[0]?.token === '/') tokens.shift()
    } else if (sign === '=') tokens.shift()
    else return
    const note = tokens[0]
    if (note === undefined || !/^[A-Ga-g]/.test(note.token)) return
    if (note.token.length === 1) tokens.shift()
    else note.token = note.token.substring(1)
  }
}

/** `getPitchFromTokens` (`abc_tokenizer.js:266-281`) — the CONSUMPTION alone. */
const eatPitch = (tokens: KeyToken[]): void => {
  if (!/^[A-Ga-g]$/.test(tokens[0]?.token ?? '')) return
  tokens.shift()
  while (tokens.length > 0 && (tokens[0]?.token === ',' || tokens[0]?.token === "'"))
    tokens.shift()
}

/** The switch's own clef labels — and ⚠️ `C`, `F` and `G` are NOT among them, see below. */
const CLEF_TOKENS: ReadonlySet<string> = new Set([
  'treble', 'bass', 'alto', 'tenor', 'perc', 'none',
])
const STYLE_TOKENS: ReadonlySet<string> = new Set([
  'normal', 'harmonic', 'rhythm', 'x', 'triangle',
])

/** The tokens `parseKey`'s modifier switch reaches its `default` arm with, and where. */
function unknownKeyParameters(
  str: string,
): Array<{ token: string; column: number; expectedClef?: boolean }> {
  const tokens = tokenizeKeyValue(str)
  const out: Array<{ token: string; column: number; expectedClef?: boolean }> = []

  // The key itself (`abc_parse_key_voice.js:236-339`). `getKeyPitch`'s lowercase cases are
  // COMMENTED OUT, so only `A`..`G` is a key — see `parseKey` above.
  const first = tokens[0]
  if (first !== undefined) {
    if (first.token === 'HP' || first.token === 'Hp' || first.token === 'none') tokens.shift()
    else if (/^[A-G]/.test(first.token)) {
      // ⚠️ **THE TRUNCATION LEAVES `start` WHERE IT WAS** — abcjs's own
      // `tokens[0].token = tokens[0].token.substring(1)`, untouched `start` and all — so a
      // leftover that reaches the `default` arm reports the WHOLE token's column.
      if (first.token.length > 1) first.token = first.token.substring(1)
      else tokens.shift()
      // `getSharpFlat`, whose ONE exception is `bass` — a clef name that starts with a `b`.
      const acc = tokens[0]
      if (acc !== undefined && acc.token !== 'bass' && /^[#b]/.test(acc.token)) {
        if (acc.token.length > 1) acc.token = acc.token.substring(1)
        else tokens.shift()
      }
      if (isModeToken(tokens[0]?.token ?? '')) tokens.shift()
    }
  }
  // "There are two special cases of deprecated syntax. Ignore them if they occur."
  if (tokens[0]?.token === 'exp') tokens.shift()
  if (tokens[0]?.token === 'oct') tokens.shift()
  eatKeyAccidentals(tokens)

  while (tokens.length > 0) {
    const head = tokens[0]
    if (head === undefined) break
    const name = head.token
    if (
      name === 'm' || name === 'middle' || name === 'transpose' || name === 'stafflines' ||
      name === 'staffscale' || name === 'octave' || name === 'style' || name === 'clef'
    ) {
      tokens.shift()
      if (tokens.length === 0) return out
      // "Expected = after <name>" — and the token that was not an `=` is shifted with it.
      if (tokens.shift()?.token !== '=') continue
      if (tokens.length === 0) return out
      if (name === 'm' || name === 'middle') {
        eatPitch(tokens)
        continue
      }
      if (name === 'style') {
        // ⚠️ **A VALUE THE ARM REJECTS IS LEFT WHERE IT STANDS** — abcjs warns and `break`s
        // without shifting, so the switch sees it again and it becomes an unknown parameter.
        if (STYLE_TOKENS.has(tokens[0]?.token ?? '')) tokens.shift()
        continue
      }
      if (name !== 'clef') {
        if (tokens[0]?.type === 'number') tokens.shift()
        continue
      }
      // `clef=` FALLS THROUGH — abcjs's own comment, which is what makes it optional. And
      // ⚠️ **ONLY HERE DO `C`, `F` AND `G` NAME CLEFS**: a bare `K:C G` never reaches this
      // arm and is an unknown parameter.
    } else if (!CLEF_TOKENS.has(name)) {
      out.push({ token: name, column: head.start })
      tokens.shift()
      continue
    }
    // The clef arm: the name, then an optional line NUMBER, then an optional `±8`.
    /**
     * ⚠️ **AND A NAME THIS ARM DOES NOT RECOGNISE WARNS HERE, NOT AS AN UNKNOWN PARAMETER.**
     * `warn("Expected clef name. Found " + clef.token, str, clef.start)` and then a `break`
     * that falls out of the INNER switch only — the clef is still assigned and `foundClef`
     * still set (`abc_parse_key_voice.js:500-517`). So the field is consumed exactly as a
     * good clef would be, and only the message differs. See `ClefShape`'s `unknown`.
     */
    // …**AND THE SIX SINGLE-LETTER ALIASES ARE RECOGNISED**, each its own `case` mapping to
    // alto, bass or treble: `C`/`c`, `F`/`f`, `G`/`g` (`abc_parse_key_voice.js:494-499`).
    const clefName = tokens[0]
    const knownClef = (t: string): boolean =>
      CLEF_NAMES.some(([n]) => n === clefAlias(t).toLowerCase())
    if (clefName !== undefined && !knownClef(clefName.token))
      out.push({ token: clefName.token, column: clefName.start, expectedClef: true })
    tokens.shift()
    if (tokens[0]?.type === 'number') tokens.shift()
    if (
      tokens.length > 1 &&
      ['-', '+', '^', '_'].includes(tokens[0]?.token ?? '') &&
      tokens[1]?.token === '8'
    ) {
      tokens.shift()
      tokens.shift()
    }
  }
  return out
}

/**
 * **abcjs'S `setMeter` GRAMMAR** (`abc_parse_header.js:24-136`) — `[(] n [(+|.) n]… [)] / d`,
 * one or more terms — as the terms it reads, or the message it throws.
 *
 * ⚠️ **A THROW IS NO METER AT ALL**, not the part before it: `setMeter` catches, warns at
 * column 0 of the field's value, and returns `null`. So `M:3/4 x` draws no signature in
 * abcjs and a 3/4 here. And a `(` is SKIPPED, not kept — `(2+3)/8` is the num `"2+3"` —
 * where ours split the `(2` and got `NaN`, so the bar was 3/8 long.
 *
 * A token abcjs reads as `undefined` makes it throw a TypeError, which it then WARNS with
 * its own crash text (`M:3/` says `TypeError: undefined is not an object…`). That is
 * `null` here too and says nothing — declined, like the red debug string.
 */
function meterTerms(spec: string): { num: string; den?: string }[] | string | null {
  const tokens = tokenizeKeyValue(spec)
  const shift = (): KeyToken | undefined => tokens.shift()
  const CRASH = null
  const parseNum = (): { num: string } | string | null => {
    let num = ''
    let tok = shift()
    if (tok === undefined) return CRASH
    if (tok.token === '(') tok = shift()
    for (;;) {
      if (tok === undefined) return CRASH
      if (tok.type !== 'number') return 'Expected top number of meter'
      num += tok.token
      if (tokens.length === 0 || tokens[0]?.token === '/') return { num }
      tok = shift() as KeyToken
      if (tok.token === ')') {
        if (tokens.length === 0 || tokens[0]?.token === '/') return { num }
        return 'Unexpected paren in meter'
      }
      if (tok.token !== '.' && tok.token !== '+') return 'Expected top number of meter'
      num += tok.token
      if (tokens.length === 0) return 'Expected top number of meter'
      tok = shift()
    }
  }
  const parseFraction = (): { num: string; den?: string } | string | null => {
    const ret = parseNum()
    if (ret === null || typeof ret === 'string' || tokens.length === 0) return ret
    if (shift()?.token !== '/') return 'Expected slash in meter'
    const den = shift()
    if (den === undefined) return CRASH
    if (den.type !== 'number') return 'Expected bottom number of meter'
    return { num: ret.num, den: den.token }
  }
  if (tokens.length === 0) return 'Expected meter definition in M: line'
  const terms: { num: string; den?: string }[] = []
  for (;;) {
    const term = parseFraction()
    if (term === null || typeof term === 'string') return term
    terms.push(term)
    if (tokens.length === 0) return terms
  }
}

/** The spellings `setMeter` answers before its grammar runs. */
const METER_WORDS: Readonly<Record<string, Meter>> = {
  C: { numerator: 4, denominator: 4, symbol: 'common' },
  'C|': { numerator: 2, denominator: 2, symbol: 'cut' },
  // The tempus signs — 4/4 to `getMeterFraction`, which has no case for them.
  o: { numerator: 4, denominator: 4, symbol: 'tempus_perfectum' },
  c: { numerator: 4, denominator: 4, symbol: 'tempus_imperfectum' },
  'o.': { numerator: 4, denominator: 4, symbol: 'tempus_perfectum_prolatio' },
  'c.': { numerator: 4, denominator: 4, symbol: 'tempus_imperfectum_prolatio' },
}

/**
 * `M:` → a `Meter`, or `null` for `none`, an empty value — or, in strict, a value
 * `setMeter`'s grammar rejects, which it reports through `onError` (see `meterTerms`).
 *
 * The model's two numbers are `getMeterFraction`'s: the FIRST term, its `+`-parts summed
 * (`abc_tune.js:196-217`).
 *
 * The spellings one fraction cannot say keep abcjs's terms (`Meter.terms`); the tempus
 * signs are symbols. What is left for the lenient reading is extended mode's answer to a
 * value the grammar rejects.
 */
function parseMeter(
  content: string,
  strict = false,
  onError?: (message: string) => void,
): Meter | null {
  const cut = content.indexOf('%')
  const spec = (cut >= 0 ? content.slice(0, cut) : content).trim()
  const word = METER_WORDS[spec]
  if (word !== undefined) return word
  if (spec === '' || spec.toLowerCase() === 'none') return null

  const read = meterTerms(spec)
  if (typeof read === 'string') onError?.(read)
  if (strict && !Array.isArray(read)) return null
  const first = Array.isArray(read) ? read[0] : undefined
  // …and the spellings one fraction cannot hold keep abcjs's terms — see `Meter.terms`.
  if (
    Array.isArray(read) &&
    first !== undefined &&
    (read.length > 1 || first.den === undefined || first.num.includes('.'))
  ) {
    const parts =
      first.num.indexOf('+') > 0 ? first.num.split('+').map((p) => Number.parseInt(p, 10)) : null
    return {
      numerator: parts ? parts.reduce((sum, p) => sum + p, 0) : Number.parseInt(first.num, 10),
      denominator: first.den === undefined ? 4 : Number.parseInt(first.den, 10),
      symbol: 'numeric',
      ...(parts !== null && parts.length > 1 ? { numeratorParts: parts } : {}),
      terms: read,
    }
  }
  if (first !== undefined && first.den !== undefined && /^\d+(\+\d+)*$/.test(first.num)) {
    const parts = first.num.split('+').map((p) => Number.parseInt(p, 10))
    const numerator = parts.reduce((sum, p) => sum + p, 0)
    const denominator = Number.parseInt(first.den, 10)
    if (numerator > 0 && denominator > 0)
      return {
        numerator,
        denominator,
        symbol: 'numeric',
        ...(parts.length > 1 ? { numeratorParts: parts } : {}),
      }
  }

  // The lenient reading, for what the model cannot hold and for extended mode.
  const [top, bottom] = spec.split('/')
  const denominator = Number.parseInt(bottom ?? '', 10)
  if (!top || !Number.isFinite(denominator) || denominator <= 0) return null
  // Additive meters (`3+2+2/8`) sum for DURATION and are drawn term by term — see
  // `Meter.numeratorParts`.
  const parts = top.split('+').map((part) => Number.parseInt(part, 10) || 0)
  const numerator = parts.reduce((sum, part) => sum + part, 0)
  if (numerator <= 0) return null
  return {
    numerator,
    denominator,
    symbol: 'numeric',
    ...(parts.length > 1 ? { numeratorParts: parts } : {}),
  }
}

function parseUnitLength(content: string): Rational | null {
  const [top, bottom] = content.trim().split('/')
  const numerator = Number.parseInt(top ?? '', 10)
  const denominator = bottom === undefined ? 1 : Number.parseInt(bottom, 10)
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null
  return rational(numerator, denominator)
}

/**
 * ABC's meter-derived default: shorter than 3/4 implies 1/16, otherwise 1/8.
 *
 * ⚠️ **"SHORTER" IS EVERY TERM SUMMED** — `totalLength += ret.value` over the whole value
 * array, and a term with no denominator is its numerator undivided
 * (`abc_parse_header.js:97-131`). `M:2/4 3/8` is 0.875 and so eighths; its first term alone
 * said sixteenths and spread every note twice as wide.
 */
const defaultUnitLength = (meter: Meter | null): Rational => {
  if (!meter) return rational(1, 8)
  const total =
    meter.terms === undefined
      ? ratToNumber(measureDuration(meter))
      : meter.terms.reduce((sum, t) => {
          const num = t.num.split(/[+.]/).reduce((n, p) => n + (Number.parseInt(p, 10) || 0), 0)
          return sum + (t.den === undefined ? num : num / Number.parseInt(t.den, 10))
        }, 0)
  return total < 0.75 ? rational(1, 16) : rational(1, 8)
}

const BARLINES: Record<string, Barline> = {
  '[': 'invisible',
  '[|]': 'invisible',
  '|': 'thin',
  '||': 'double',
  '|]': 'final',
  '[|': 'thickThin',
  '|:': 'repeatStart',
  ':|': 'repeatEnd',
  '::': 'repeatBoth',
  ':||:': 'repeatBoth',
  // …and the two spellings the `]` branch of `getBarLine` reaches. ⚠️ **`:|:` IS NOT HERE**
  // — abcjs's tree stops at `:|` and warns on the stray colon; see `colonBarLength`.
  ':|]|:': 'repeatBoth',
  ':|]': 'repeatEnd',
  ':||': 'repeatEnd',
  /**
   * ⚠️ **AND THE SPELLINGS THE `|` TREE REACHES PAST TWO CHARACTERS**, which this table had
   * no rows for — so the lexer handed it `||:` and it fell through to a plain `thin`.
   * `getBarLine` answers `bar_left_repeat` for `||:` (len 3) and for `|` followed by ANY run
   * of colons, `{len: 1 + colons}` (`abc_tokenizer.js:224-232`), and `bar_left_repeat` /
   * `bar_invisible` for `[|:` / `[|]` (`:205-213`).
   *
   * `||||::|]` is the case that showed it: abcjs draws `thin_thin`, `left_repeat`,
   * `right_repeat` and ours drew the middle one thin.
   */
  '||:': 'repeatStart',
  '[|:': 'repeatStart',
}

/**
 * `|` FOLLOWED BY A RUN OF COLONS IS A LEFT REPEAT, whatever the run's length —
 * `{len: 1 + colons, token: "bar_left_repeat"}`. Spelled as a rule rather than as rows,
 * because the run is unbounded.
 */
const barlineOf = (text: string): Barline =>
  BARLINES[text] ?? (/^\|:+$/.test(text) ? 'repeatStart' : 'thin')

/**
 * **EVERY DURATION A NOTEHEAD CAN SPELL, SHORTER THAN A WHOLE NOTE** — abcjs's `durations`
 * (`abc_parse_settings.js:114-120`), which is each power of two from a half down to a 64th
 * followed by its five dotted forms. Anything else warns; see `emit`.
 *
 * Built rather than transcribed, because the list is a rule: `base * (2 - 2^-dots)`.
 */
const REPRESENTABLE: readonly Rational[] = [2, 4, 8, 16, 32, 64].flatMap((base) =>
  [0, 1, 2, 3, 4, 5].map((dots) =>
    rational(2 ** (dots + 1) - 1, base * 2 ** dots),
  ),
)

const DEFAULT_VOICE_ID = '1'

/**
 * **A STANDALONE `M:` IS abcjs's `multilineVars.meter`, AND IT REACHES EVERY STAFF.** The
 * next `startNewLine` copies it onto EVERY staff's own slot, takes its own, and clears the
 * shared one; each other staff takes its copy at ITS next line (`abc_parse_music.js:985-998`).
 * A voice no `V:` has named has no staff there and takes the shared value directly.
 * Ours kept it on the voice that was current when the `M:` was read, so after `V:1` had
 * already opened its next line the 3/4 was drawn on voice 1 — abcjs draws it on voice 2's,
 * and on voice 1's line after that.
 */
interface MeterSlot {
  value: { meter: Meter | null; range: SourceRange } | null
  readonly byStaff: Map<number, { meter: Meter | null; range: SourceRange }>
  readonly staffOf: (voiceId: string) => number
  readonly staves: () => readonly number[]
}

const takeMeter = (slot: MeterSlot, voiceId: string): MeterSlot['value'] => {
  const staff = slot.staffOf(voiceId)
  if (slot.value !== null) {
    const shared = slot.value
    slot.value = null
    if (staff < 0) return shared
    for (const s of slot.staves()) slot.byStaff.set(s, shared)
  }
  const own = staff < 0 ? undefined : slot.byStaff.get(staff)
  if (own === undefined) return null
  slot.byStaff.delete(staff)
  return own
}

/**
 * Named ABC clefs → shape and default staff line.
 *
 * The line is a DEFAULT because ABC lets a digit override it: `bass3` is an F clef on
 * line 3 (the baritone), `alto1` a C clef on line 1 (the soprano), `alto2` a C clef on
 * line 2 (the mezzo-soprano). That is why the model stores a line rather than a name —
 * ABC can spell clefs that have no common name at all.
 */
const CLEF_NAMES: ReadonlyArray<readonly [string, ClefShape, number]> = [
  // Longest first: `treble` must not be matched by a shorter prefix, and `perc` must be
  // tried before nothing at all.
  ['treble', 'G', 2],
  ['bass', 'F', 4],
  ['alto', 'C', 3],
  ['tenor', 'C', 4],
  ['baritone', 'F', 3],
  ['mezzosoprano', 'C', 2],
  ['soprano', 'C', 1],
  // **A PERCUSSION CLEF SITS ON THE MIDDLE LINE AND STILL READS LIKE TREBLE.** abcjs's
  // table gives it `{ pitch: 6, mid: 0 }` (`abc_parse_key_voice.js:35`) — where treble is
  // `{ pitch: 4, mid: 0 }` — so its two columns disagree: the GLYPH goes on line 3 and the
  // PITCH mapping is treble's. Ours derives the mapping FROM the line, so line 2 drew the
  // glyph 7.75px low on all four percussion fixtures; line 3 with a matching
  // `CLEF_REFERENCE` keeps B4 on the middle line and moves only the glyph.
  ['perc', 'percussion', 3],
  // `none` carries no `pitch` at all — it draws nothing — so its line is only a mapping.
  ['none', 'none', 2],
]

/**
 * A clef from a `K:` or `V:` field value, or `null` if the field names none.
 *
 * Accepts both ABC spellings: `clef=bass` and a bare clef name, as in `K:C bass`. The
 * optional trailing digit overrides the staff line and `+8` / `-8` sets the sounding
 * octave — `clef=treble-8` is the tenor's octave-down treble clef.
 */
export /**
 * **`C`, `F` AND `G` NAME CLEFS, IN EITHER CASE** — the inner switch of abcjs's clef arm
 * rewrites `C`/`c` to `alto`, `F`/`f` to `bass` and `G`/`g` to `treble`
 * (`abc_parse_key_voice.js:497-502`), the shapes' own letters.
 *
 * ⚠️ **ONLY AFTER `clef=`.** That inner switch is reached from `case "clef"` and from the
 * six full clef NAMES it falls through to, so a bare `K:C G` never gets there — `G` is not
 * a case of the OUTER switch and warns as an unknown parameter. Treating a bare letter as a
 * clef would make the key's own letter one.
 */
const clefAlias = (name: string): string =>
  ({ c: 'alto', f: 'bass', g: 'treble' })[name.toLowerCase()] ?? name

export function parseClef(spec: string): Clef | null {
  const middleOverride = middleLineOverride(spec)
  const staffLines = staffLineCount(spec)
  // See `Clef.staffLinesWritten` — the COUNT defaults, the flag does not.
  const written = staffLinesWritten(spec)
  const build = (name: string, digit: string, octave: string): Clef | null => {
    const entry = CLEF_NAMES.find(([n]) => n === name.toLowerCase())
    if (!entry) return null
    const [, shape, defaultLine] = entry
    const line = digit ? Number.parseInt(digit, 10) : defaultLine
    return {
      shape,
      line: line >= 1 && line <= 5 ? line : defaultLine,
      // **`^8` IS `+8` AND `_8` IS `-8`.** `parseKeyVoice` appends whichever of the four
      // signs it finds to the clef name verbatim — `'-' || '+' || '^' || '_'` followed by
      // an `8` (`abc_parse_key_voice.js:511`) — and the V: switch carries a case for each
      // of the eight spellings. Ours knew only the two ASCII ones, so `clef=treble^8` came
      // out a plain treble, 1361 bytes short of abcjs's.
      octaveShift:
        octave === '+8' || octave === '^8'
          ? 1
          : octave === '-8' || octave === '_8'
            ? -1
            : 0,
      middleOverride,
      staffLines,
      ...(written ? { staffLinesWritten: true as const } : {}),
    }
  }

  // **`cl=` IS `clef=`** — one case label sharing its arm (`abc_parse_key_voice.js:641`).
  // V:-only: abcjs's K: switch has no such alias, and reading it on both is a divergence
  // only a `K:C cl=bass` could show. No corpus writes one.
  const explicit = /\bcl(?:ef)?=([a-z]+)(\d?)([-+^_]8)?/i.exec(spec)
  if (explicit) {
    const named = build(clefAlias(explicit[1] ?? ''), explicit[2] ?? '', explicit[3] ?? '')
    /**
     * ⚠️ **A NAME abcjs DOES NOT KNOW IS STILL A CLEF — but ONLY after an explicit `clef=`.**
     * Its arm warns `Expected clef name. Found x`, BREAKS out of the inner switch, and falls
     * straight through to `multilineVars.clef = {type: clef.token, …}` with
     * `foundClef = true` (`abc_parse_key_voice.js:500-517`). `createClef` then has no case
     * for it, adds NO glyph, and puts a `type: "debug"` child in its place
     * (`create-clef.js:29`). Ours returned "this field names no clef", so the voice took the
     * tune's and we drew a TREBLE abcjs does not draw. See `ClefShape`'s `unknown`.
     *
     * ⚠️ **AND A BARE UNKNOWN WORD IS NOT THIS.** The outer switch's own cases are `clef`
     * and the six clef KEYWORDS; anything else reaches `default: warn("Unknown parameter")`
     * and never touches the clef. Applying it to the bare form too — where this function
     * tries EVERY word and leans on a null to skip the non-clefs — made the first word of
     * every `K:` an unknown clef and took nine gates red in one run.
     */
    return named ?? {
      shape: 'unknown',
      // …**AND THE WRITTEN TOKEN TRAVELS WITH IT** — see `Clef.name`. abcjs appends the
      // number and the `±8` to `clef.token` AFTER warning about the name
      // (`abc_parse_key_voice.js:504-512`), so `clef=q2` is the single token `q2`.
      name: `${explicit[1] ?? ''}${explicit[2] ?? ''}${explicit[3] ?? ''}`,
      line: 2,
      octaveShift: 0,
      middleOverride,
      staffLines,
      ...(written ? { staffLinesWritten: true as const } : {}),
    }
  }

  // Bare form, as in `K:C bass`. EVERY word is tried, not just the first: the first word
  // of a K: field is the key itself, so returning on the first non-clef match would never
  // reach the clef. A word that names no clef is simply some other token — a mode, a
  // `name=`, a `stafflines=` — and is skipped rather than defaulting to something.
  //
  // MATCHED BY PREFIX, NOT AS A WHOLE WORD. abcjs's `getClef` is a chain of
  // `startsWith` — `treble`, `bass3`, `bass`, `tenor`, `alto2`, `alto1`, `alto`, `perc` —
  // and after the name it consumes only `+8` or `-8`, leaving anything else where it is
  // (`abc_tokenizer.js:95-155`). So `bass,,` IS the bass clef with two stray commas, and
  // requiring the token to end at whitespace read it as no clef at all and defaulted the
  // voice to treble. `abcjs-visual-layout-07`'s lower staff is written that way.
  //
  // Quoted strings go first so a `name="Bass line"` cannot name a clef.
  //
  // AND THE FIRST TOKEN IS NEVER A CLEF. `parseKeyVoice` consumes it as the KEY (or, on a
  // `V:`, as the id) and SHIFTS IT OFF before the modifier switch that reads clef names
  // ever runs (`abc_parse_key_voice.js:227-250,440-470`). That is the whole difference
  // between `K:none` and `K:C none`: the first is the none KEY over a treble clef, the
  // second is C major with no clef at all, and abcjs draws them 34.05px apart. Reading
  // every word made both of them clef-less.
  //
  // "THE FIRST TOKEN" MEANS THE ONE `parseKeyVoice` ACTUALLY CONSUMED. It shifts the token
  // off only when it IS a key — `HP`, `Hp`, `none`, or an UPPERCASE A..G — and leaves it
  // in place otherwise. `K: bass` is the difference: `b` is not a key pitch to abcjs, so
  // `bass` stays and is read as the clef. Skipping the first word unconditionally lost
  // that and put `parse-note-id-01` 105px out.
  const first = spec.trim().split(/\s+/)[0] ?? ''
  const isKey = /^(HP|Hp|none$|[A-G])/.test(first)
  const modifiers = spec.replace(/"[^"]*"/g, ' ').replace(isKey ? /^\s*\S+/ : /^$/, '')
  for (const m of modifiers.matchAll(/(?:^|\s)([a-z]+)(\d?)([-+^_]8)?/gi)) {
    const clef = build(m[1] ?? '', m[2] ?? '', m[3] ?? '')
    if (clef) return clef
  }
  return null
}

/**
 * A `V:`/`K:` field's clef, or the one already in force with its `stafflines=` updated.
 *
 * `stafflines=` can appear with no clef beside it — `V:1 stafflines=1` is a perfectly good
 * rhythm staff — and `parseClef` rightly returns null there, since the field names no clef.
 * So the count is applied to whatever clef the voice already has rather than forcing a
 * default treble alongside it.
 */
function clefWith(current: Clef, spec: string): Clef {
  const named = parseClef(spec)
  if (named !== null) return named
  /**
   * ⚠️ **AND `middle=` REACHES THIS FALLBACK TOO.** abcjs writes it straight onto the
   * standing clef — `multilineVars.clef.verticalPos = pitch.position - 6`
   * (`abc_parse_key_voice.js:410`) — with no clef named beside it, exactly as
   * `stafflines=` does. A `K:C middle=d` therefore repositions the staff and ours dropped
   * it on the floor: `parseClef` rightly returns null for a field that names no clef, and
   * only the line count was being carried across.
   *
   * ⚠️ **AND THE PROBE THAT SAID OTHERWISE WAS `middle=B`.** B IS the treble middle line,
   * so both engines drew the untouched tune and the row read identical. `middle=d` and
   * `middle=G` are what see it — a "SAME" is only as good as the shape that asked.
   */
  const middle = middleLineOverride(spec)
  return {
    ...current,
    staffLines: staffLineCount(spec),
    ...(middle === null ? {} : { middleOverride: middle }),
    ...(staffLinesWritten(spec) ? { staffLinesWritten: true as const } : {}),
  }
}

/**
 * A `V:` field's OPTION tokens — the value with its quoted strings and its leading id
 * removed, so a bare keyword can be looked for without a voice called `up` or a
 * `name="merge"` matching it. abcjs reads the id first and then tokenises the rest
 * (`abc_parse_key_voice.js:518-800`); this is the same split.
 */
const voiceOptions = (spec: string): string =>
  ` ${spec
    .replace(/"[^"]*"/g, ' ')
    .replace(/'[^']*'/g, ' ')
    .trim()
    .split(/\s+/)
    .slice(1)
    .join(' ')} `

/**
 * `V:… stems=up|down`, or the BARE `up` / `down` that mean the same thing.
 *
 * abcjs gives them one case each and both assign `voices[id].stem`
 * (`abc_parse_key_voice.js:717-732`) — `stems=` goes through `getVoiceToken`, the bare
 * form is the token itself. ABC 2.1 §4.19 documents only the first spelling; abcjs accepts
 * both, and its own test fixtures use the bare one (`V:1 up`, `V:2 merge down`).
 */
/**
 * **THE V: SWITCH HAS NO `default:` ARM — IT IS COMMENTED OUT** (`:828-830`), so an
 * attribute abcjs does not know is DROPPED WITHOUT A WARNING and, crucially, **without its
 * value**: every recognised key eats its own token (`addNextTokenToStaffInfo` and friends)
 * and an unrecognised one eats nothing, leaving `up` or `down` standing alone for the
 * `case 'up'` arm to read.
 *
 * ⭐ **WHICH IS WHY `V:1 gstem=up` SETS THE STEM** — measured on `zzz=up`, `xstem=up` and
 * `GSTEM=up`, all three of which abcjs answers with `{el_type: 'stem', direction: 'up'}`
 * and no warning, so the mechanism is not the NAME at all. A source read predicts a warning
 * and no stem; the probe denies both. `abcts-stafflines-and-modifiers` tune 15.
 */
const VOICE_KEYS_THAT_EAT_THEIR_VALUE = new Set([
  'name', 'nm', 'subname', 'sname', 'snm', 'stem', 'stems', 'middle', 'm', 'gchords',
  'gch', 'space', 'spc', 'scale', 'score', 'sound', 'transpose', 'stafflines',
  'staffscale', 'octave', 'volume', 'cue', 'style', 'staves', 'stave', 'stv', 'brace',
  'brc', 'bracket', 'brk', 'clef',
])

function stemModifier(spec: string): 'up' | 'down' | null {
  // `stem=` AND `stems=`. abcjs's switch takes both spellings
  // (`abc_parse_key_voice.js:717-718`) and `synth-flattener-28` writes the singular —
  // which left its percussion voice stemming by pitch, 11.63px of staff.
  const explicit = /\bstems?=(up|down)\b/i.exec(spec)
  if (explicit?.[1] !== undefined) return explicit[1].toLowerCase() as 'up' | 'down'
  for (const word of voiceOptions(spec).trim().split(/\s+/)) {
    const [key, value] = word.split('=')
    const bare =
      value === undefined
        ? key
        : VOICE_KEYS_THAT_EAT_THEIR_VALUE.has((key ?? '').toLowerCase())
          ? undefined
          : value
    const low = bare?.toLowerCase()
    if (low === 'up' || low === 'down') return low
  }
  return null
}

/**
 * `V:… merge` — this voice shares the PREVIOUS voice's staff instead of opening its own.
 *
 * abcjs's algorithm, and it is the whole of it: a `V:` builds `staffInfo` with
 * `startStaff: isNew` — true the first time an id is seen — and `case 'merge'` sets it
 * false (`abc_parse_key_voice.js:518,714-716`). Then
 * `if (staffInfo.startStaff || staves.length === 0) staves.push(…)` and the voice takes
 * `staffNum = staves.length - 1` (`:803-810`), assigned once and never revised. So the
 * FIRST voice always gets a staff whatever it says, and a merging voice lands on whichever
 * staff was opened last.
 */
const mergesStaff = (spec: string): boolean => /\smerge\s/i.test(voiceOptions(spec))

/** `stafflines=` written with no `clef=` beside it — see `Voice.staffLineOverride`. */
const bareStaffLines = (spec: string): number | null =>
  /\bstafflines=/i.test(spec) && parseClef(spec) === null ? staffLineCount(spec) : null

/**
 * `V:… stafflines=<n>` → how many staff lines to draw, defaulting to five.
 *
 * abcjs clamps to 0–10 (`test/abc_parser_lint.js:164`) and treats anything else as absent,
 * which is what a non-integer or out-of-range value falls back to here. `stafflines=0` is a
 * real value, not "unset" — it draws no staff at all — so the range test has to admit it.
 */
const STAFFLINES = /\bstafflines=(-?\d+)/i

/** Whether the field wrote a usable `stafflines=` — see `Clef.staffLinesWritten`. */
function staffLinesWritten(spec: string): boolean {
  const m = STAFFLINES.exec(spec)
  if (!m) return false
  const n = Number.parseInt(m[1] ?? '', 10)
  return Number.isInteger(n) && n >= 0 && n <= 10
}

/**
 * The four CHANGING fonts at their built-in values — abcjs's `initialize` literals
 * (`abc_parse_directive.js:23-31`), which is what `runningLineFonts` is seeded with.
 * `box` is false on all four: none is written with one by default.
 */
const DEFAULT_CHANGING_FONTS: Readonly<Record<string, LyricFont>> = {
  annotationfont: { face: 'Helvetica', size: 12, bold: false, italic: false, box: false },
  gchordfont: { face: 'Helvetica', size: 12, bold: false, italic: false, box: false },
  tripletfont: { face: 'Times', size: 11, bold: false, italic: true, box: false },
  vocalfont: { face: '"Times New Roman"', size: 13, bold: true, italic: false, box: false },
}

function staffLineCount(spec: string): number {
  const m = STAFFLINES.exec(spec)
  if (!m) return DEFAULT_STAFF_LINES
  const n = Number.parseInt(m[1] ?? '', 10)
  return Number.isInteger(n) && n >= 0 && n <= 10 ? n : DEFAULT_STAFF_LINES
}

/**
 * `V:… middle=<pitch>` (or `m=`) → the diatonic index of the pitch on the MIDDLE staff
 * line, or `null` if absent. The pitch is written in ABC: an uppercase letter is octave 4,
 * lowercase octave 5, each `'` an octave up and each `,` down — so `middle=d` is D5.
 *
 * Diatonic index matches the renderer's `diatonicIndex`: `stepIndex(step) + 7 * octave`.
 * D5 = 1 + 7×5 = 36, which is what `clef=bass middle=d` puts on the middle line in place of
 * plain bass's D3 (22). Only diatonic letter + octave marks are read; a `middle=` with an
 * accidental (`middle=^c`) drops the accidental, which does not affect the LINE a pitch
 * sits on. No corpus fixture writes one.
 */
function middleLineOverride(spec: string): number | null {
  // `middle=` and `transpose=` interact — a vocal score writes its basses in treble range,
  // shifts them down whole octaves with `transpose=`, and repositions the clef with
  // `middle=` so they read correctly, the two nearly cancelling (`zocharti-loch`). Honour
  // `middle=` only when `transpose=` is absent, which is what abcjs's output does.
  //
  // NOT a placeholder for unimplemented work, though it was recorded as one. abcjs's
  // RENDERER never reads `transpose=` at all: `src/write/` has zero references to it and
  // only `src/synth/` uses it, so it is an audio-only field there and there is no "written
  // half" owed. (`create-clef.js:30-31` likewise has its `verticalPos` line commented out.)
  // Both `middle=` fixtures confirm the guard reproduces abcjs — `voice-middle-after-clef`
  // at dy 0.0 with it honoured, `zocharti-loch` at dy 0.9 with it suppressed. Measured, not
  // reasoned: honouring `middle=` here anyway sent zocharti to dy 72.
  if (/\btranspose=/.test(spec)) return null
  const m = /\b(?:middle|m)=\^*_*=?([A-Ga-g])([,']*)/.exec(spec)
  if (!m) return null
  const letter = m[1] ?? ''
  const step = stepIndex(letter.toLowerCase() as DiatonicStep)
  if (step < 0) return null
  let octave = letter === letter.toUpperCase() ? 4 : 5
  for (const mark of m[2] ?? '') octave += mark === "'" ? 1 : -1
  return step + 7 * octave
}

/**
 * A `Q:` tempo field.
 *
 * Handles every spelling the corpus uses — `Q:1/4=120`, `Q:"Adagio"`,
 * `Q:"Allegro" 1/4 = 120 % comment`, and the legacy bare `Q:120` — by looking for each
 * part independently rather than matching whole forms, since any part may be absent.
 * Returns null when none is found, so a malformed field declares no tempo instead of a
 * default one.
 */
/**
 * **THE TEMPO WORDS, AND THEIR RATES** — `abc_parse_header.js:204-232`, twenty-six of
 * them, matched case-insensitively against the WHOLE pre-string when a `Q:` states nothing
 * else. Reproduced verbatim because they are abcjs's numbers, not a convention: its
 * `moderato` is 112 where most tables say 108-120, and `marcia moderato` and `andante
 * moderato` are two-word keys.
 */
const TEMPO_WORDS: Readonly<Record<string, number>> = {
  larghissimo: 20,
  adagissimo: 24,
  sostenuto: 28,
  grave: 32,
  largo: 40,
  lento: 50,
  larghetto: 60,
  adagio: 68,
  adagietto: 74,
  andante: 80,
  andantino: 88,
  'marcia moderato': 84,
  'andante moderato': 100,
  moderato: 112,
  allegretto: 116,
  'allegro moderato': 120,
  allegro: 126,
  animato: 132,
  agitato: 140,
  veloce: 148,
  'mosso vivo': 156,
  vivace: 164,
  vivacissimo: 172,
  allegrissimo: 176,
  presto: 184,
  prestissimo: 210,
}

function parseTempo(
  content: string,
  /**
   * `multilineVars.printTempo === false` — `%%printtempo 0` or `false`. Stamped ON THE
   * TEMPO because the directive is running state, so one written between two `Q:` fields
   * governs only the second (`abc_parse_header.js:333-334`). See `Tempo.suppress`.
   */
  suppress = false,
): Tempo | null {
  // A `%` starts a comment; strip before parsing, or `% tempo` reads as a stray word.
  const spec = (content.split('%')[0] ?? '').trim()

  // `1/4=120`, tolerating spaces round the `=`. Take the beat unit only when it is
  // attached to a rate — a lone fraction is not a tempo.
  const rate = /(\d+)\s*\/\s*(\d+)\s*=\s*(\d+)/.exec(spec)
  /**
   * **WHICH SIDE OF THE RATE A QUOTE FALLS ON IS THE WHOLE RULE.** abcjs shifts tokens in
   * order: a leading `quote` is `preString`, and a `quote` still there once the rate has
   * been read is `postString` (`abc_parse_header.js:257-330`). So
   * `[Q:"left" 1/4=170"right"]` is two strings, one each side, and a lone quote before the
   * rate is the PRE one however it reads. Ours took the first quote and dropped any second.
   */
  const quotes = [...spec.matchAll(/"([^"]*)"/g)]
  const rateAt = rate?.index ?? Number.POSITIVE_INFINITY
  const text = quotes.find((q) => q.index < rateAt)?.[1] ?? null
  const postText = quotes.find((q) => q.index > rateAt)?.[1] ?? null
  let beatUnit: Rational | null = null
  let bpm: number | null = null
  if (rate) {
    const numerator = Number.parseInt(rate[1] ?? '', 10)
    const denominator = Number.parseInt(rate[2] ?? '', 10)
    if (Number.isSafeInteger(numerator) && Number.isSafeInteger(denominator) && denominator > 0) {
      beatUnit = rational(numerator, denominator)
    }
    bpm = Number.parseInt(rate[3] ?? '', 10)
  } else {
    // Legacy `Q:120` — a bare number is a rate with no stated unit. Guarded against
    // picking up a digit out of the quoted text.
    const bare = /(?:^|\s)(\d+)\s*$/.exec(spec.replace(/"[^"]*"/g, ''))
    if (bare) bpm = Number.parseInt(bare[1] ?? '', 10)
  }

  if (bpm !== null && !Number.isFinite(bpm)) bpm = null
  if (text === null && postText === null && bpm === null) return null
  /**
   * **AND A LONE TEMPO WORD IS A RATE.** `setTempo` shifts the leading quote, finds NO
   * tokens after it, and looks the string up in `tempoString` — `bpm` from the table and
   * `suppressBpm: true` so the number is not drawn (`abc_parse_header.js:257-268`). The
   * guard is "nothing else in the field at all", which is why `Q:"Allegro" 1/4=120` keeps
   * its stated 120 and `Q:"Allegro"` alone sounds at 126.
   */
  if (bpm === null && postText === null && text !== null) {
    const word = TEMPO_WORDS[text.toLowerCase()]
    if (word !== undefined)
      return {
        beatUnit,
        bpm: word,
        text,
        postText,
        suppressBpm: true,
        ...(suppress ? { suppress: true } : {}),
      }
  }
  return { beatUnit, bpm, text, postText, ...(suppress ? { suppress: true } : {}) }
}

/**
 * A `Q:` that states a rate but no beat unit gets one from the METER, not from `L:`.
 *
 * abcjs defers exactly this — `setTempo` returns `delaySet` for `Q:120` and `Q:C=120`
 * because the `M:` may not have been read yet, and `calcTempo` finishes the job at the end
 * of the header with `dur = 1 / meter.denominator`, falling back to a quarter
 * (`abc_parse_header.js:139-150`). Its `TempoElement` then draws that note beside the
 * number, `noteheads.quarter` and a stem for anything down to a quarter
 * (`tempo-element.js:15,32-56`).
 *
 * We resolved nothing and drew no note, so `ragtime-nightingale`'s `Q:80` came out as a
 * bare `= 80` — the one stem in its 1017 that abcjs draws and we did not, found by diffing
 * the two SVGs' stems rather than by reading either engine.
 *
 * `L:` is deliberately not consulted: ragtime is `M:2/4` with `L:1/4`, and abcjs's own
 * commented-out `default_length` line beside the meter one says it chose.
 */
function resolveBeatUnit(tempo: Tempo | null, meter: Meter | null): Tempo | null {
  if (tempo === null || tempo.bpm === null || tempo.beatUnit !== null) return tempo
  return { ...tempo, beatUnit: rational(1, meter?.denominator ?? 4) }
}

/** Move every written pitch in a measure by whole octaves — `V:… octave=±n`. */
function shiftMeasure(measure: Measure, octaves: number): Measure {
  const move = <P extends Pitch>(pitch: P): P => ({ ...pitch, octave: pitch.octave + octaves })
  const shift = (event: MusicEvent): MusicEvent => {
    if (event.type === 'rest') return event
    if (event.type === 'note') {
      return { ...event, pitch: move(event.pitch), graceNotes: event.graceNotes.map(move) }
    }
    return { ...event, pitches: event.pitches.map(move), graceNotes: event.graceNotes.map(move) }
  }
  return {
    ...measure,
    events: measure.events.map(shift),
    overlays: measure.overlays.map((layer) => layer.map(shift)),
  }
}

/**
 * **AN `&` OVERLAY IS A VOICE, AND WHICH LINES IT EXISTS ON IS abcjs'S OWN ANSWER.**
 *
 * This runs `core/overlays.ts` — the very pass `tune.lines` resolves with, and the very one
 * abcjs runs in `cleanUp` — over a line-structured view of the MODEL, so the renderer, the
 * clock and the flattener lay out the same voices a host reads. All three already expand
 * `measure.overlays` into a voice; what changed is what is IN it.
 *
 * ⚠️ **THE PADDING IS TWO DIFFERENT THINGS AND WE USED TO WRITE ONE.** On the layer's own
 * line, a measure that does not sing gets ONE invisible rest of the measure's summed
 * duration carrying the BARLINE's span (`tune-builder.js:572-575`); a line ABOVE one that
 * sings is BACK-FILLED with one invisible rest PER NOTE, each carrying that note's own span
 * (`:536-545`). A single per-measure rest with no span at all — what this used to write —
 * is neither, and it read as a `startCharArray` of `[82,82,82]` against abcjs's `[82,85]`.
 *
 * ⚠️ **AND HOW MANY LAYERS A LINE HAS IS NOT THE TUNE'S MAXIMUM.** The back-fill's guard —
 * `staff.voices.length < s.voices.length`, the CURRENT line's count against the earlier
 * line's and taken BEFORE the new voice is pushed — is what stops a line already carrying
 * its own layer from being back-filled by a later one. `synth-flattener-21` has five lines
 * and its fourth carries ONE layer where the tune's maximum is two. That rule was
 * re-derived wrong twice; this runs it instead of restating it.
 *
 * ponytail: ONE STAFF PER VOICE. abcjs back-fills a staff by copying EVERY voice on it, so
 * a two-voice staff gains two voices per pass where this gains one each. Nothing in either
 * corpus writes an `&` on a shared staff; the ranked tables will say so if anything does.
 *
 * ✅ **THE SHARED-STAFF CONTROL IS FIXED — 2026-09-24, AND IT WAS NOT THIS.** Its only
 * divergences were ORDER and STEMS: a staff's layers draw after all its voices, and a layer
 * takes its parent's head stem (`expandOverlays`, `stemForVoiceOn`). The back-fill rule
 * this marker names is still unmeasured by a live shape.
 */
const overlayElementFor = (event: MusicEvent): OverlayElement => {
  const range = event.sourceRange
  return {
    el_type: 'note',
    duration: ratToNumber(event.duration),
    ...(range == null ? {} : { startChar: range.start, endChar: range.end }),
    ...(event.type === 'rest' ? { rest: { type: event.kind } } : {}),
    // `voiceUseful` keeps a voice whose REST carries a chord symbol, so it has to be seen.
    ...(event.chordSymbol == null ? {} : { chord: [event.chordSymbol] }),
    ref: event,
  }
}

const invisibleRest = (
  duration: Rational,
  el: OverlayElement,
  mirrors?: MusicEvent,
): Rest => ({
  type: 'rest',
  kind: 'invisible',
  overlayPad: true,
  ...(mirrors === undefined ? {} : { overlayMirrors: mirrors }),
  duration,
  notatedDuration: duration,
  decorations: [],
  decorationSourceRanges: [],
  chordSymbol: null,
  chordSymbolSourceRange: null,
  chordFont: null,
  annotations: [],
  annotationSourceRanges: [],
  graceNotes: [],
  tuplet: null,
  measureCount: 0,
  sourceRange:
    el.startChar === undefined || el.endChar === undefined
      ? null
      : { start: el.startChar, end: el.endChar },
})

/** The measure's own sounding length — abcjs's `durationThisBar`, SPACERS EXCLUDED. */
const soundingLength = (measure: Measure): Rational =>
  measure.events.reduce(
    (sum, event) =>
      event.type === 'rest' && event.kind === 'spacer'
        ? sum
        : rational(
            sum.numerator * event.duration.denominator +
              event.duration.numerator * sum.denominator,
            sum.denominator * event.duration.denominator,
          ),
    rational(0, 1),
  )

function padOverlays(
  measures: readonly Measure[],
  _meter: Meter | null,
): { measures: Measure[]; mainDeleted: boolean } {
  if (!measures.some((m) => m.overlays.length > 0)) return { measures: [...measures], mainDeleted: false }

  // ── abcjs's own view: one LINE per system, one staff, one voice ──
  const lines: OverlayLine[] = []
  const lineMeasures: number[][] = []
  const measureOfBar = new Map<OverlayElement, number>()
  let voice: OverlayElement[] = []
  /** Each line's MAIN voice — `resolveOverlays` splices it in place, so this stays it. */
  const mains: OverlayElement[][] = []
  measures.forEach((measure, index) => {
    if (index === 0 || measure.startsSystem) {
      voice = []
      mains.push(voice)
      lines.push({ staff: [{ voices: [voice] }] })
      lineMeasures.push([])
    }
    lineMeasures[lineMeasures.length - 1]?.push(index)
    for (const event of measure.events) voice.push(overlayElementFor(event))
    for (const layer of measure.overlays) {
      voice.push({ el_type: 'overlay' })
      for (const event of layer) voice.push(overlayElementFor(event))
    }
    const range = measure.closingBarlineSourceRange
    const bar: OverlayElement = {
      el_type: 'bar',
      ...(range == null ? {} : { startChar: range.start, endChar: range.end }),
    }
    measureOfBar.set(bar, index)
    voice.push(bar)
  })

  resolveOverlays(lines)

  // ── The `stem` markers it left on each main voice, read the way the engraver reads them:
  // each is the voice's direction until the next, and a line starts with none.
  const stemOf = new Map<MusicEvent, 'up' | 'auto'>()
  for (const main of mains) {
    let dir: 'up' | 'auto' | undefined
    for (const el of main) {
      if (el.el_type === 'stem') dir = el.direction === 'up' ? 'up' : 'auto'
      else if (el.el_type === 'note' && dir !== undefined && el.ref !== undefined)
        stemOf.set(el.ref as MusicEvent, dir)
    }
  }

  // ── Read the layers back. A chunk NAMES its measure rather than being counted into it:
  // the bars in a layer voice are the very objects the main voice holds.
  const resolved: MusicEvent[][][] = measures.map(() => [])
  lines.forEach((line, l) => {
    const voices = line.staff?.[0]?.voices ?? []
    const indices = lineMeasures[l] ?? []
    for (let j = 1; j < voices.length; j += 1) {
      for (const index of indices) {
        const rows = resolved[index]
        if (rows !== undefined) rows[j - 1] = []
      }
      let chunk: MusicEvent[] = []
      let at = 0
      const put = (index: number | undefined): void => {
        const rows = index === undefined ? undefined : resolved[index]
        if (rows !== undefined) rows[j - 1] = chunk
        chunk = []
      }
      for (const el of voices[j] ?? []) {
        if (el.el_type === 'bar') {
          put(measureOfBar.get(el) ?? indices[at])
          at += 1
          continue
        }
        if (el.el_type !== 'note') continue
        const pad = el.pad as MusicEvent | undefined
        const ref = el.ref as MusicEvent | undefined
        if (pad !== undefined) chunk.push(invisibleRest(pad.duration, el, pad))
        else if (ref !== undefined) chunk.push(ref)
        else {
          const measure = measures[indices[at] ?? 0]
          chunk.push(
            invisibleRest(measure === undefined ? rational(0, 1) : soundingLength(measure), el),
          )
        }
      }
      // A line whose last measure has no closing barline leaves a chunk with no bar to name
      // it; it belongs to that measure.
      if (chunk.length > 0) put(indices[indices.length - 1])
    }
  })

  // `deleteVoice` removes an index across every line, so one line tells for all of them.
  const mainDeleted = lines[0]?.staff?.[0]?.voices[0] !== mains[0]
  const padded = measures.map((measure, index) => {
    const layers = resolved[index] ?? []
    const stem = measure.events.map((e) => stemOf.get(e)).find((d) => d !== undefined)
    if (layers.length === 0 && measure.overlays.length === 0 && stem === undefined) return measure
    return {
      ...measure,
      overlays: layers,
      ...(stem === undefined ? {} : { overlayStem: stem }),
      ...(measure.overlays.length === 0 ? {} : { writtenOverlays: measure.overlays }),
    }
  })
  return { measures: padded, mainDeleted }
}

/**
 * `%%score` / `%%staves` — which staves exist and which voices sit on each.
 *
 * A port of abcjs's `abc_parse_directive.js:1046-1132`, by way of an earlier port's
 * line-cited port of the same function. abcjs and that port agree here by construction, so
 * ONE implementation serves all three modes; there is no split to make.
 *
 * The whole sharing rule is `newStaff = !openParen || justOpenParen`: a voice opens a new
 * staff unless it is inside `( … )` and not the first one there. So `{1 (2 3)}` is two
 * staves, not three.
 *
 * `%%staves` differs from `%%score` in exactly one way — it connects barlines after EVERY
 * voice, where `%%score` connects only where the directive writes `|`.
 */
/**
 * **AND EVERY MISMATCHED BRACKET IS A WARNING, SIX OF THEM.** abcjs's loop is a switch over
 * the same three flags this one carries and warns at each: `Can't nest parenthesis in
 * %%score` / `Unexpected close parenthesis in %%score`, and the same pair for brackets and
 * braces (`abc_parse_directive.js:1080-1100`). ⚠️ **AND `justOpen…` IS PART OF THE CLOSE
 * TEST** — `if (!openParen || justOpenParen)` — so `()` warns on the `)` because the group is
 * EMPTY, where `(1 2)` does not.
 *
 * The flags were all here and none of them warned; `warn` is passed in because this is a
 * pure helper and the column abcjs reports is the token's offset within the directive body.
 */
function parseStaffGroups(
  spec: string,
  directive: 'score' | 'staves',
  warn: (message: string, at: number) => void = () => {},
): MutableStaffGroup[] {
  const staves: MutableStaffGroup[] = []
  const voiceStaff = new Map<string, number>()

  let openParen = false
  let openBracket = false
  let openBrace = false
  let justOpenParen = false
  let justOpenBracket = false
  let justOpenBrace = false
  let continueBar = false
  let lastStaff: number | null = null

  /** `|` — barlines run through to the staff below. */
  const addContinueBar = (): void => {
    continueBar = true
    if (lastStaff === null) return
    const previous = lastStaff > 0 ? staves[lastStaff - 1]?.connectBarLines : null
    const staff = staves[lastStaff]
    if (staff !== undefined) {
      staff.connectBarLines = previous === 'start' || previous === 'continue' ? 'continue' : 'start'
    }
  }

  const addVoice = (id: string, newStaff: boolean): void => {
    if (newStaff || staves.length === 0) {
      staves.push({ voiceIds: [], brace: null, bracket: null, connectBarLines: null })
    }
    const index = staves.length - 1
    const staff = staves[index]
    if (staff === undefined) return
    // First writer wins, matching abcjs: a group's opening mark is not overwritten by the
    // `continue` of a voice added after it.
    if (justOpenBracket) staff.bracket ??= 'start'
    else if (openBracket) staff.bracket ??= 'continue'
    if (justOpenBrace) staff.brace ??= 'start'
    else if (openBrace) staff.brace ??= 'continue'
    if (continueBar) staff.connectBarLines = 'end'
    if (!voiceStaff.has(id)) {
      voiceStaff.set(id, index)
      staff.voiceIds.push(id)
    }
    lastStaff = index
  }

  // Tokens are the punctuation characters and runs of everything else, which is what a
  // voice id is — `RH`, `LH`, `1`, `mpguitarlow`.
  for (const match of spec.matchAll(/[()[\]{}|]|[^\s()[\]{}|]+/g)) {
    const token = match[0]
    const at = match.index ?? 0
    switch (token) {
      case '(':
        if (openParen) warn("Can't nest parenthesis in %%score", at)
        else {
          openParen = true
          justOpenParen = true
        }
        break
      case ')':
        if (!openParen || justOpenParen) warn('Unexpected close parenthesis in %%score', at)
        openParen = false
        break
      case '[':
        if (openBracket) warn("Can't nest brackets in %%score", at)
        else {
          openBracket = true
          justOpenBracket = true
        }
        break
      case ']':
        if (!openBracket || justOpenBracket) warn('Unexpected close bracket in %%score', at)
        openBracket = false
        if (lastStaff !== null) {
          const staff = staves[lastStaff]
          if (staff !== undefined) staff.bracket = 'end'
        }
        break
      case '{':
        if (openBrace) warn("Can't nest braces in %%score", at)
        else {
          openBrace = true
          justOpenBrace = true
        }
        break
      case '}':
        if (!openBrace || justOpenBrace) warn('Unexpected close brace in %%score', at)
        openBrace = false
        if (lastStaff !== null) {
          const staff = staves[lastStaff]
          if (staff !== undefined) staff.brace = 'end'
        }
        break
      case '|':
        addContinueBar()
        break
      default: {
        addVoice(token, !openParen || justOpenParen)
        justOpenParen = false
        justOpenBracket = false
        justOpenBrace = false
        continueBar = false
        if (directive === 'staves') addContinueBar()
      }
    }
  }
  return staves
}

interface MutableStaffGroup {
  voiceIds: string[]
  brace: StaffConnector | null
  bracket: StaffConnector | null
  connectBarLines: StaffConnector | null
}

/**
 * `style=` on a `K:` or `V:` field — the notehead shape for everything that follows.
 * Distinct from the `!style=x!` decoration, which applies to one note.
 *
 * MEASURED DIVERGENCE. abcjs honours this in a tune header (`K:C treble style=rhythm`)
 * and on an inline field at the START of a music line (`[K: style=harmonic]G A B c`), but
 * IGNORES it mid-line: `C|[K: style=harmonic]G A|` keeps plain quarter heads there.
 * Probed directly against 6.6.3. We honour it in all three positions.
 *
 * Not reproduced, deliberately. Matching it means teaching the parser where a line begins
 * so it can discard the field it just read, and no golden covers the case — abcjs's
 * element dumps are FIRST TUNE ONLY, and the corpus's only mid-line `[K: style=]` is in
 * S5-directives tune 1. So the quirk cannot be gated, and an ungated reproduction of a
 * bug is just an untested branch. Tune 0, which the goldens do cover, matches exactly.
 */
function styleModifier(spec: string): NoteStyle | null {
  const named = /(?:^|\s)style=([a-z]+)/i.exec(spec)?.[1]?.toLowerCase() as NoteStyle | undefined
  return named !== undefined && NOTE_STYLES.includes(named) ? named : null
}

/**
 * Does this `K:` content actually name a key?
 *
 * `K: style=harmonic` carries no key at all, and `parseKey` falls back to C major for
 * anything it cannot read — so without this check a style change silently becomes a key
 * change, wiping the tune's accidentals from that bar on.
 */
function hasKeySpec(content: string): boolean {
  const first = content.trim().split(/\s+/)[0] ?? ''
  /**
   * **`getKeyPitch` IS UPPERCASE-ONLY** — its switch has `case 'A'` … `case 'G'` and the
   * lowercase arms are COMMENTED OUT in abcjs's own source (`abc_tokenizer.js:33-45`). So
   * `[K: bass-8]` and `[K: alto]` name a CLEF and no key, where lowercasing the token first
   * read them as B and A: `synth-flattener-20` grew a `keySignature` element beside each of
   * its two lowercase-initial clefs, and every accidental after them was wiped.
   */
  return /^none\b/.test(first.toLowerCase()) || /^([A-G]|H[Pp](?![A-Za-z]))/.test(first)
}

/**
 * `name=`/`nm=` and `subname=`/`sname=`/`snm=` on a `V:` field — the labels abcjs prints
 * to the left of the staff. Accepts a quoted value (`name="Violin I"`) or a bare single
 * token (`name=Vln`). Returns undefined when the attribute is absent, so a later `V:` for
 * the same voice does not clear a name an earlier one set.
 */
function voiceLabel(spec: string, keys: readonly string[]): string | undefined {
  const alt = keys.join('|')
  const match = new RegExp(`\\b(?:${alt})=(?:"([^"]*)"|(\\S+))`).exec(spec)
  if (match === null) return undefined
  return match[1] ?? match[2] ?? ''
}

/** `octave=±n` on a `V:` or `K:` field — a sounding shift, not a written-pitch change. */
function octaveModifier(spec: string): number | null {
  const match = /octave=(-?\d+)/.exec(spec)
  const value = match?.[1]
  return value === undefined ? null : Number.parseInt(value, 10)
}

const KNOWN_FIELDS = 'ABCDFGHIKLMNOPQRSTUVWXZmrsw'

/**
 * `d:|` at the head of a line is a note and a repeat, not a field. abcjs reads a line as a
 * field only for the letters below and hands every other one to the music parser
 * (`abc_parse_header.js:464-594`). `r:` is ABC 2.1's remark, which abcjs reads as music.
 */
const isMusicLine = (line: string, mode: CompatibilityMode): boolean =>
  !/^[A-DF-IK-XZEmsw]:/.test(line) && (isStrict(mode) || line[0] !== 'r')

/** Fields whose value is free text, so a `+:` continuation is meaningful. */
const CONTINUABLE_FIELDS = 'ABCDFGHNORSTZw'

// ─── Builders ────────────────────────────────────────────────────────────────

class VoiceBuilder {
  /**
   * Whether a `V:` or `[V:]` ever NAMED this voice, as against it being conjured by the
   * default `currentVoiceId` when the first music line began.
   *
   * `scanMusic` touches `builder.voice` to open the line before it has read the line's
   * tokens, so a tune whose every line starts with an inline `[V:T]` materialises an empty
   * voice `1` first. abcjs has no such voice: `setCurrentVoice` runs off the id the field
   * gives and nothing creates one otherwise. Left in, it took a whole extra staff on every
   * system of `visual-parsing-08` — three empty staves in a six-stave drawing.
   *
   * A tune with no `V:` at all still keeps its implicit voice: it holds the music, so it
   * is not empty.
   */
  explicit = false
  /**
   * `V:… octave=n` — the voice's OWN shift, or null when it never set one.
   *
   * Null is load-bearing: abcjs reads `currentVoice.octave !== undefined ?
   * currentVoice.octave : multilineVars.octave` PER NOTE
   * (`abc_parse_music.js:1113`), so a voice with no `octave=` of its own follows the
   * tune-level `K: octave=` — including one that arrives MID-TUNE.
   */
  octaveShift: number | null = null
  /** `V:… transpose=n` — semitones, sounding only. See `Voice.transpose`. */
  transpose = 0
  /** The effective shift as each measure CLOSED, since the tune-level one can change. */
  private readonly measureShifts: number[] = []
  /** `V:… stafflines=` with no `clef=` — see `Voice.staffLineOverride`. */
  staffLineOverride: number | null = null
  /** `V:… stems=up|down` — see `Voice.stemDirection`. */
  stemDirection: 'up' | 'down' | null = null
  /** `V:… scale=` / `cue=` — see `Voice.scale`. */
  scale: number | null = null
  /** `%%voicecolor` — see `Voice.color`. */
  color: string | null = null
  /** See `Voice.headColor`. */
  headColor: string | null = null
  clef: Clef | null = null
  /** `V:… name=` / `subname=` — labels printed left of the staff. See `Voice`. */
  name: string | null = null
  subname: string | null = null
  /**
   * Notehead shape set by `K: style=` / `V: style=`, in force until the next one. Voice
   * state rather than per-note, which is what makes `[K: style=harmonic]` apply to a whole
   * passage. An inline `!style=x!` still overrides it for the one note it precedes.
   */
  noteStyle: NoteStyle = 'normal'
  /**
   * **`V:… style=` — THE VOICE'S OWN, WHICH BEATS THE GLOBAL ONE.** `startNewLine` reads
   * `multilineVars.style` and then OVERWRITES it with `multilineVars.currentVoice.style`
   * where the voice has one (`abc_parse_music.js:1008-1009`, `:1027-1028`).
   */
  ownStyle: NoteStyle | null = null
  /**
   * **`K:… style=` IS GLOBAL, NOT THIS VOICE'S** — abcjs's `multilineVars.style`, mirrored
   * onto every voice by `ScoreBuilder.setGlobalStyle` so a `VoiceBuilder` needs no
   * back-reference. It was read as voice state, so a HEADER `K:C style=rhythm` over two
   * voices reached only the first: measured, abcjs draws slash heads in BOTH.
   */
  globalStyle: NoteStyle | null = null
  /**
   * ⚠️ **THE LINE'S STYLE IS FIXED WHEN THE VOICE-LINE OPENS, AND A `V:` FIELD OPENS ONE.**
   * That is the whole difference between a single-voice tune, where a leading `[K: style=]`
   * DOES reach its own line, and a multi-voice one, where it does not — measured on ten
   * rungs through both engines:
   *
   *     K:C / [K:C style=rhythm]CDEF|      the line IS rhythm     (no `V:`, capture is lazy)
   *     V:1 / [K:C style=rhythm]CDEF|      v1 is ROUND, v2 rhythm (`V:1` captured first)
   *     K:C style=rhythm over V:1 V:2      BOTH voices rhythm
   *     header rhythm, v1 [K:C style=normal]  v1 rhythm, v2 normal
   *
   * abcjs's own mechanism is `createVoice` appending a `style` ELEMENT from `params.style`
   * as the line opens (`tune-builder.js:971-973`), and `startNewLine` firing lazily unless
   * a `V:` has already run it.
   */
  private lineStyleCaptured = false
  /**
   * Whether a `V:` FIELD opened this voice-line, in which case the music line that follows
   * must not re-open it — the field and the line it introduces are ONE voice-line, and
   * `beginMusicLine` fires for the second half of it.
   */
  private lineOpenedByField = false
  /**
   * A `>`/`<` mark scales the NEXT event. It lives on the voice, not the scan of one
   * line: a plain line break does not end a measure, so `A>` at the end of one line and
   * `B` at the start of the next are still a broken-rhythm pair. Keeping it line-local
   * lengthened the first note and never shortened the second.
   */
  pendingBroken: Rational | null = null
  /**
   * Whether the event just emitted was scaled by a broken rhythm (`>` or `<`).
   *
   * Needed only by the beam rule: a broken rhythm cancels the chord-tie exception, and
   * `pendingBroken` is consumed at emit, so by the time the space is read it is gone.
   */
  lastBroken = false
  /** The tune's meter, so an empty overlay layer can be padded to a full measure. */
  meterForOverlays: Meter | null = null
  /** A mid-tune `K:`/`M:` applies to the measure it opens, so it pends until close. */
  private pendingKeyChange: KeySignature | null = null
  private pendingEarlierKeys: NonNullable<Measure['earlierKeyChanges']>[number][] = []
  /** The clef an INLINE `[K:]` pitches its accidentals for — see `Measure.keyChangeClef`. */
  private pendingKeyChangeClef: Clef | undefined = undefined
  /** `[K:…]` rather than a standalone `K:` line — see `Measure.keyChangeInline`. */
  private pendingKeyChangeInline = false
  /** `%%keywarn` as it stood at this `K:` — see `Measure.keyChangeKeywarn`. */
  private pendingKeyChangeKeywarn: boolean | undefined = undefined
  /** The meter came off a standalone `M:` LINE — see `Measure.meterChangeStandalone`. */
  private pendingMeterChangeStandalone = false
  /** Where the `K:` that named this clef was written — see `Measure.clefChangeSourceRange`. */
  private pendingClefChangeRange: SourceRange | null = null
  private pendingClefChangeInline = false
  private pendingClefChange: Clef | null = null
  private pendingTempoChange: Tempo | null = null
  private pendingTempoChangeRange: SourceRange | null = null
  private pendingMidi: { cmd: string; params: readonly (string | number)[]; at?: number }[] = []
  private pendingColor: { color: string; at: number } | null = null
  private pendingKeyChangeRange: SourceRange | null = null
  private pendingMeterChange: Meter | null = null
  private pendingMeterChangeRange: SourceRange | null = null
  private measures: Measure[] = []
  private events: MusicEvent[] = []
  private overlays: MusicEvent[][] = []
  /** Which `&` layer new events land in; null means the main line. */
  private overlayIndex: number | null = null
  private measureStart: number | null = null
  /** Lyric-bearing events emitted so far in the PRIMARY layer — the `w:` alignment index. */
  private noteCounter = 0
  /** The counter value when the current music line began; `w:` lines align from here. */
  private lineNoteStart = 0
  /**
   * `symbols` marks a line that came from `s:` rather than `w:`. In STRICT that line is
   * distributed as a lyric — abcjs prints `!trill!` as a syllable, its own TODO says so —
   * but by `addSymbols`, which differs from `addWords` in ONE line: its skip branch does
   * NOT push the empty `{syllable: "", divider: " "}` onto the element it waits through
   * (`abc_parse.js:378-388` against `:286-300`). So a `*` in an `s:` line leaves its note
   * with NO lyric where a `*` in a `w:` line leaves an empty one.
   */
  private readonly lyricLines: { start: number; syllables: Syllable[]; symbols?: boolean }[] =
    []
  /** `s:` symbol lines, aligned to notes exactly as `w:` is. Non-strict modes only. */
  private readonly symbolLines: { start: number; syllables: Syllable[] }[] = []

  constructor(
    /** Renamed once, by `ScoreBuilder.declareVoice` — see `adoptImplicitVoice`. */
    public id: string,
    /** The score's shared box of blocks waiting for the next system — see `ScoreBuilder`. */
    private readonly pendingTextBefore: { blocks: FreeTextBlock[] } = { blocks: [] },
    /** The tune-level `K: octave=`, shared and mutable — see `octaveShift`. */
    private readonly keyOctave: { value: number } = { value: 0 },
    /**
     * `%%barnumbers` / `%%measurenb` and the running count, shared across voices.
     *
     * abcjs keeps both on `multilineVars` and only the FIRST voice advances the counter
     * (`abc_parse_music.js:296-301`) — every other voice's barlines see the same numbers
     * without moving them. `every` is null while no directive has been seen; `%%setbarnb`
     * writes `current` directly.
     */
    private readonly barNumbering: {
      every: number | null
      current: number
      firstVoiceId: string | null
    } = { every: null, current: 1, firstVoiceId: null },
    /** `%%vskip` waiting for the next line, shared across voices as abcjs shares it. */
    readonly pendingVskip: { value: number | null } = { value: null },
    /**
     * `%%newpage` waiting for the next line — the same shape and the same reason.
     * `addNewPage` pushes a LINE where the directive stands (`tune-builder.js:306-308`),
     * so one written between two music lines belongs to the SECOND of them.
     */
    readonly pendingNewPage: { value: number | null } = { value: null },
    /** The `%%vskip` that `%%newpage`'s own line took — see `ScoreMetadata.newPageVskip`. */
    readonly pendingNewPageVskip: { value: number | null } = { value: null },
    /**
     * **THE STANDALONE `M:`, SHARED BY EVERY VOICE** — abcjs's `multilineVars.meter`, which
     * the NEXT `startNewLine` consumes whichever voice it opens. After `V:1` has already
     * opened its next line, `M:3/4` goes to V:2's, and abcjs draws it there. See
     * `setMeterForNextLine`.
     */
    private readonly meterSlot: MeterSlot = {
      value: null,
      byStaff: new Map(),
      staffOf: () => -1,
      staves: () => [],
    },
  ) {}

  /** `%%vskip n` — see `Measure.vskip`. */
  setPendingVskip(px: number): void {
    this.pendingVskip.value = px
  }

  /**
   * The number to print on the barline now closing, or null.
   *
   * `if (bar.type !== 'bar_invisible' && multilineVars.measureNotEmpty) { if
   * (isFirstVoice()) { currBarNumber++; if (barNumbers && currBarNumber % barNumbers ===
   * 0) bar.barNumber = currBarNumber } }`. So the number belongs to the measure the
   * barline OPENS, an empty measure does not advance it, and an invisible barline is not a
   * measure boundary for counting at all.
   */
  private takeBarNumber(barline: Barline, empty: boolean): { closingBarNumber?: number } {
    const n = this.barNumbering
    if (n.firstVoiceId !== this.id) return {}
    if (barline === 'invisible' || empty) return {}
    n.current += 1
    if (n.every === null || n.every === 0 || n.current % n.every !== 0) return {}
    return { closingBarNumber: n.current }
  }

  /**
   * `%%barnumbers 0` — THE NUMBER GOES ON THE STAFF, not on a barline.
   *
   *     if (multilineVars.barNumbers === 0 && isFirstVoice() && multilineVars.currBarNumber !== 1)
   *       params.barNumber = multilineVars.currBarNumber;
   *     tuneBuilder.startNewLine(params);
   *
   * (`abc_parse_music.js:1036-1038`.) A different mechanism from every other
   * `%%barnumbers N`, not a special case of one: `startNewLine` hangs it on the STAFF, and
   * `createABCStaff` passes it to `addMeasureNumber(abcstaff.barNumber, clef)` with the
   * CLEF as the element (`abstract-engraver.js:161`) — the only path on which
   * `abselem.isClef` and the `vert = 13.5` branch can fire at all.
   *
   * It is the number of the measure ABOUT to start, and `barNumbering.current` already IS
   * abcjs's `currBarNumber` — both start at 1 and both count the measure a barline OPENS —
   * so the guard is abcjs's own `!== 1` and the value needs no arithmetic.
   */
  private takeSystemBarNumber(startsSystem: boolean): { systemBarNumber?: number } {
    const n = this.barNumbering
    if (!startsSystem || n.every !== 0 || n.firstVoiceId !== this.id || n.current === 1) return {}
    return { systemBarNumber: n.current }
  }

  /** What `octave=` is worth for a measure closing NOW. */
  private takeOctave(): number {
    const shift = this.octaveShift ?? this.keyOctave.value
    this.measureShifts.push(shift)
    return shift
  }

  setKeyChange(
    key: KeySignature,
    range: SourceRange,
    clef?: Clef,
    inline = false,
    /** `%%keywarn` AT THIS `K:` — see `Measure.keyChangeKeywarn`. */
    keywarn?: boolean,
  ): void {
    // A SECOND `[K:]` in the measure does not replace the first — both are elements of the
    // stream. The earlier one is kept; see `Measure.earlierKeyChanges`.
    if (inline && this.pendingKeyChange !== null && this.pendingKeyChangeInline)
      this.pendingEarlierKeys.push({
        key: this.pendingKeyChange,
        ...(this.pendingKeyChangeRange === null ? {} : { range: this.pendingKeyChangeRange }),
        ...(this.pendingKeyChangeClef === undefined ? {} : { clef: this.pendingKeyChangeClef }),
        ...(this.pendingKeyChangeKeywarn === undefined
          ? {}
          : { keywarn: this.pendingKeyChangeKeywarn }),
      })
    this.pendingKeyChange = key
    // An INLINE one reaches the head only when a voice SWITCH opened the line — see
    // `openedBySwitch`. On a line ours opened eagerly abcjs has not, so it lands above.
    this.pendingKeyChangeAtLineHead = this.lineStartedEmpty && (!inline || this.openedBySwitch)
    this.pendingKeyChangeRange = range
    this.pendingKeyChangeClef = clef
    this.pendingKeyChangeInline = inline
    this.pendingKeyChangeKeywarn = keywarn
  }

  /** A mid-tune `K:… clef=` or `[K: bass]`. Delta, like the key change. */
  /** The clef the last `V:` gave this voice — see the `V:` arm. */
  lastVoiceClef: Clef | null = null

  setClefChange(
    clef: Clef,
    range: SourceRange | null = null,
    inline = false,
    /** No clef NAME was written, so nothing is drawn — see `Measure.clefChangeSilent`. */
    silent = false,
    /** A `V:` wrote it — see `Measure.clefChangeFromVoice`. */
    fromVoice = false,
  ): void {
    this.pendingClefChangeFromVoice = fromVoice
    // A line a switch already opened, with nothing on it yet — `Measure.clefChangeAtLineHead`.
    this.pendingClefChangeAtLineHead = this.lineStartedEmpty && (!inline || this.openedBySwitch)
    this.pendingClefChange = clef
    this.pendingClefChangeRange = range
    this.pendingClefChangeInline = inline
    this.pendingClefChangeSilent = silent
  }
  private pendingClefChangeSilent = false
  private pendingClefChangeFromVoice = false
  private pendingClefChangeAtLineHead = false
  /** See `Measure.keyChangeAtLineHead`. */
  private pendingKeyChangeAtLineHead = false

  /**
   * A `%%MIDI` written INSIDE the music — an element in the stream, not a tune setting.
   *
   * Attached to the measure being built, which is where the next `closeMeasure` will
   * carry it. abcjs appends it at the exact element position; a measure is close enough
   * for everything the flattener does with one (`gchord`, `drum`, `bassprog` and the
   * volume commands all take effect from a bar boundary either way).
   */
  addMidiCommand(cmd: string, params: readonly (string | number)[], at?: number): void {
    this.pendingMidi.push({ cmd, params, ...(at === undefined ? {} : { at }) })
  }

  /** A `%%voicecolor` inside the music — see `Measure.colorChange`. */
  addColorChange(color: string, at: number): void {
    this.pendingColor = { color, at }
  }

  /** A `Q:` after the first — printed where it stands. */
  setTempoChange(tempo: Tempo | null, range: SourceRange | null = null): void {
    this.pendingTempoChange = tempo
    this.pendingTempoChangeRange = range
  }

  setMeterChange(meter: Meter | null, range: SourceRange, inline = false): void {
    this.pendingMeterChange = meter
    this.pendingMeterChangeRange = range
    this.pendingMeterChangeInline = inline
    // …AND ITS POSITION IN THE STREAM, because a measure can carry more than one and
    // abcjs draws every one of them where it stands. See `Measure.meterChanges`.
    //
    // **AND ITS OWN SOURCE RANGE WITH IT**, because each is an ELEMENT of `tune.lines` and
    // a host reads its span: `[M:2/4]y[M:3/4]y[M:4/4]` is three time signatures and only
    // the LAST was reachable while the singular `meterChangeSourceRange` was the only one.
    this.pendingMeterChanges.push({ meter, at: this.events.length, range })
  }

  private pendingMeterChanges: {
    meter: Meter | null
    at: number
    range?: SourceRange
  }[] = []

  private pendingMeterChangeInline = false

  /**
   * A STANDALONE `M:` LINE BELONGS TO THE NEXT LINE, NOT TO THE MEASURE STILL OPEN.
   *
   * abcjs holds it in `multilineVars.meter` and the next `startNewLine` consumes it into
   * `params.meter`, which becomes that LINE's staff meter and prints in its prefix
   * (`abc_parse_music.js:984-993`). An INLINE `[M:]` takes a different route entirely and
   * prints where it stands — measured on a pair of controls, abcjs draws the standalone
   * one at x 49.051 (straight after the clef of the next system) and the inline one at
   * 413.48 (mid-line), and ours already matched both.
   *
   * The two only part when a measure is still OPEN as the `M:` is read, because then
   * `takeChanges` hands it to that measure instead of the next line's first. That is
   * `frere-jacques`: its `M:4/4` sits four lines below the `+:` prose that strict scans as
   * MUSIC, so the change landed on the prose's own measure — a line abcjs had already
   * started and could not put a meter on. abcjs's next `startNewLine` is the `V:1` line,
   * which merges with the `P:A` music, so its meter prints at the head of THAT system.
   */
  setMeterForNextLine(meter: Meter | null, range: SourceRange): void {
    this.meterSlot.value = { meter, range }
  }

  /**
   * `takeChanges`, with the changes a HELD opening barline carried merged UNDER them. A
   * change written before the `|:` and one written after both precede this measure's
   * notes, so both are this measure's — and where both set the same field, the later wins.
   */
  /**
   * **A HELD BARLINE WITH A KEY, CLEF OR METER ON BOTH SIDES IS ITS OWN MEASURE.** abcjs's
   * stream is flat: `[K:G]|:[K:D]CDEF|` is the line opening in G, the `|:`, and a `key` D
   * after it. Merged into one measure the later change won and the G was never drawn —
   * and a DIFFERENT field after it (`[K:G]|:[M:3/4]`) was drawn before the barline. So when
   * BOTH sides carry a change, the held barline goes out bare with what was written before
   * it, exactly as `[K:G]|[M:3/4]|` already does.
   */
  private flushClashingOpening(): void {
    const held = this.pendingOpening
    if (held === null) return
    const c = held.changes
    const before = c.keyChange !== null || c.clefChange !== null || c.meterChange !== null
    const after =
      this.pendingKeyChange !== null ||
      this.pendingClefChange !== null ||
      this.pendingMeterChange !== null
    if (!before || !after) return
    this.pendingOpening = null
    this.pushBareBarline(held)
  }

  private changesWith(held: ReturnType<VoiceBuilder['takeChanges']> | undefined) {
    const now = this.takeChanges()
    if (held === undefined) return now
    const merged: Record<string, unknown> = { ...held }
    for (const [key, value] of Object.entries(now)) {
      if (key === 'midiCommands') merged[key] = [...(held.midiCommands ?? []), ...(value as [])]
      else if (value !== null && value !== undefined) merged[key] = value
    }
    return merged as typeof now
  }

  takeChanges() {
    const changes = {
      keyChange: this.pendingKeyChange,
      ...(this.pendingEarlierKeys.length > 0 ? { earlierKeyChanges: this.pendingEarlierKeys } : {}),
      ...(this.pendingKeyChangeClef === undefined
        ? {}
        : { keyChangeClef: this.pendingKeyChangeClef }),
      clefChange: this.pendingClefChange,
      clefChangeSourceRange: this.pendingClefChangeRange,
      ...(this.pendingClefChangeInline ? { clefChangeInline: true } : {}),
      ...(this.pendingClefChangeSilent ? { clefChangeSilent: true } : {}),
      ...(this.pendingClefChangeFromVoice ? { clefChangeFromVoice: true as const } : {}),
      ...(this.pendingClefChangeAtLineHead ? { clefChangeAtLineHead: true as const } : {}),
      ...(this.pendingKeyChange !== null && this.pendingKeyChangeAtLineHead
        ? { keyChangeAtLineHead: true as const }
        : {}),
      tempoChange: this.pendingTempoChange,
      tempoChangeSourceRange: this.pendingTempoChangeRange,
      ...(this.pendingMidi.length > 0 ? { midiCommands: this.pendingMidi } : {}),
      ...(this.pendingColor === null ? {} : { colorChange: this.pendingColor }),
      keyChangeSourceRange: this.pendingKeyChangeRange,
      ...(this.pendingKeyChangeInline ? { keyChangeInline: true } : {}),
      ...(this.pendingKeyChangeKeywarn === undefined
        ? {}
        : { keyChangeKeywarn: this.pendingKeyChangeKeywarn }),
      meterChange: this.pendingMeterChange,
      meterChangeSourceRange: this.pendingMeterChangeRange,
      ...(this.pendingMeterChangeInline ? { meterChangeInline: true } : {}),
      ...(this.pendingMeterChangeStandalone ? { meterChangeStandalone: true } : {}),
      ...(this.pendingMeterChanges.length > 1
        ? { meterChanges: this.pendingMeterChanges }
        : {}),
    }
    this.pendingKeyChange = null
    this.pendingKeyChangeClef = undefined
    this.pendingKeyChangeInline = false
    this.pendingKeyChangeKeywarn = undefined
    this.pendingClefChange = null
    this.pendingClefChangeRange = null
    this.pendingClefChangeInline = false
    this.pendingClefChangeSilent = false
    this.pendingClefChangeFromVoice = false
    this.pendingClefChangeAtLineHead = false
    this.pendingKeyChangeAtLineHead = false
    this.pendingTempoChange = null
    this.pendingTempoChangeRange = null
    this.pendingMidi = []
    this.pendingColor = null
    this.pendingKeyChangeRange = null
    this.pendingEarlierKeys = []
    this.pendingMeterChange = null
    this.pendingMeterChangeStandalone = false
    this.pendingMeterChangeRange = null
    this.pendingMeterChangeInline = false
    this.pendingMeterChanges = []
    return changes
  }

  noteMeasureStart(offset: number): void {
    if (this.measureStart === null) this.measureStart = offset
  }

  /** `&` opens the next overlay layer; the layer resets at the barline. */
  startOverlay(): void {
    this.overlayIndex = this.overlayIndex === null ? 0 : this.overlayIndex + 1
    while (this.overlays.length <= this.overlayIndex) this.overlays.push([])
  }

  private get target(): MusicEvent[] {
    if (this.overlayIndex === null) return this.events
    return this.overlays[this.overlayIndex] as MusicEvent[]
  }

  /**
   * **abcjs's `inTie` HALF THAT REACHES FORWARD** — a standalone `-` sets
   * `el.endTie = true` on the element being built, so the NEXT event closes a tie whether
   * or not one was open. See `Note.tieLeading`, which is where it lands.
   */
  private leadingTie = false

  markLeadingTie(): void {
    this.leadingTie = true
  }

  push(event: MusicEvent): void {
    /**
     * **THE LINE'S STYLE IS READ WHERE `startNewLine` FIRES**, which is at the first
     * element appended and not at the line's first character — the same lazy line start
     * `styleForNextLine` is built on. See `Measure.lineStyle`.
     */
    if (!this.appendedSinceLineStart) this.captureLineStyle()
    this.target.push(this.leadingTie ? { ...event, tieLeading: true as const } : event)
    this.leadingTie = false
    this.appendedSinceLineStart = true
    // Lyrics align to the primary melody only: overlay notes do not advance the counter,
    // since an overlay plus lyrics is otherwise ambiguous. Rests bear no lyric.
    if (this.overlayIndex === null && event.type !== 'rest') this.noteCounter += 1
  }

  /** Called before scanning a music line, so following `w:` lines know where to start. */
  /**
   * A new line of music in the SOURCE, which is a new system on the page.
   *
   * ABC's default is one source line per printed staff line, and abcjs does not re-wrap
   * to fit — `parse/wrap_lines.js` runs only when a host passes BOTH `wrap` and
   * `staffwidth`, which the goldens do not. So the break points are the author's,
   * recorded here rather than recomputed.
   *
   * The measure is closed FIRST, barline-less, when a line ends mid-measure. abcjs starts
   * its new staff line at the source line whether or not a barline falls there, while our
   * systems break between measures — so without this the break has nowhere to land and
   * two source lines share one system. `frere-jacques` is the case that shows it: abcjs
   * parses its `+:` prose as music (a bug we reproduce), gives each prose line its own
   * staff line, and runs the last one straight into the first real bar.
   */
  /** Whether this voice has closed a measure since it last opened a line. */
  private wroteSinceLineStart = false
  /**
   * Whether anything at all has been appended since this line opened — abcjs's test for
   * whether `startNewLine` has FIRED yet. It fires lazily, once `parseMusicLine` is past
   * the inline statements at the head of the line (`abc_parse_music.js:152-156`), so a
   * field written before the first note or bar is still ahead of it. See `noteStyle`.
   */
  private appendedSinceLineStart = false
  /** The style this line opened with — see `push`. */
  private styleAtLineStart: NoteStyle | null = null
  /** The voice scale this line opened with — see `captureLineStyle`. */
  private scaleAtLineStart: number | null = null
  /** The fonts that changed as this line opened — see `ScoreBuilder.runningLineFonts`. */
  private lineFonts: Partial<Record<AbcFontType, LyricFont>> | undefined = undefined

  setLineFonts(fonts: Partial<Record<AbcFontType, LyricFont>> | undefined): void {
    this.lineFonts = fonts
  }

  /**
   * `K: style=` / `[K: style=]` — WHEN it takes effect, which is not where it stands.
   *
   * `parseKey` sets `multilineVars.style` immediately, but nothing reads it there: the
   * style reaches the drawing as an ELEMENT, appended by `createVoice` —
   * `if (params.style) self.appendElement('style', null, null, {head: params.style})`
   * (`tune-builder.js:963-971`) — and `createVoice` runs from `startNewLine`. So the
   * granularity is the music LINE, exactly as `%%vocalfont`'s is.
   *
   * MEASURED, because the source alone reads as "applies from here". On
   * `GAB2 !style=harmonic![gb]4|GAB2 [K: style=harmonic]gbgb|` abcjs draws the `[gb]` as
   * DIAMONDS and the four `gbgb` after the `[K:]` as ORDINARY OVAL HEADS — same path data
   * as the `G`, `A`, `B` before them, and its element probe reads `w = 9.810` for each
   * against the diamond's 7.500. The decoration form `!style=harmonic!` is per note and
   * immediate; the field form is not.
   *
   * A field at the HEAD of a line still applies to that line, because `startNewLine` has
   * not fired yet — the same lazy-line mechanism as findings 125 and 130.
   */
  /**
   * `createVoice`'s `if (params.style) appendElement('style', …)` — the value in force as
   * the voice-line opened, and NOTHING once it has. Idempotent per line.
   */
  captureLineStyle(byField = false, inherited: NoteStyle | null = null): NoteStyle | null {
    if (byField) this.lineOpenedByField = true
    // …and a line already captured still REPORTS what it captured, so the running value
    // sees it. A header `V:1 style=rhythm` captures at the field and the body `V:1` opens
    // the same line again; returning null there left `runningStyle` unset and the leak
    // never fired.
    if (this.lineStyleCaptured) return this.styleAtLineStart
    this.lineStyleCaptured = true
    const effective = this.ownStyle ?? this.globalStyle
    this.styleAtLineStart = effective
    /**
     * **AND `voiceScale` IS CAPTURED IN THE SAME BREATH, FOR THE SAME REASON.**
     * `createVoice` appends a `scale` ELEMENT from `params.scale` at the head of every line
     * (`tune-builder.js:990-991`), and `%%voicescale` appends one where it stands as well
     * (`abc_parse_directive.js:858-860`) — a directive line sits BETWEEN music lines, so
     * both land on a line boundary and the value is a property of the LINE.
     *
     * ⚠️ **UNLIKE `style` IT DOES NOT LEAK**: `pushCrossLineElems` keeps `scaleByVoice`
     * (`abstract-engraver.js:96`, `:105-106`), so there is no inherited value here.
     * Measured: two voices, one scaled, and the other draws at 9.81px where the scaled one
     * draws at 14.71.
     */
    this.scaleAtLineStart = this.scale
    /**
     * ⚠️ **AND A VOICE-LINE WITH NO STYLE OF ITS OWN INHERITS THE LAST ONE ENGRAVED.**
     * `this.style` is plain engraver state: `pushCrossLineElems`/`popCrossLineElems` save
     * and restore the slurs, the ties, the endings, the COLOUR and the SCALE per voice and
     * NOT the style (`abstract-engraver.js:92-107`), and `reset()` does not clear it
     * either. So a `V:1 style=rhythm` over a plain `V:2` draws slash heads on BOTH staves —
     * measured, and the lower staff never asked for them.
     *
     * `styleAtLineStart` stays null, because what is inherited is not a `style` ELEMENT and
     * `tune.lines` must not grow one.
     */
    this.noteStyle = effective ?? inherited ?? 'normal'
    return effective
  }

  /**
   * **`%%voicescale` / `V:… scale=` — AND THE DIRECTIVE REACHES THE LINE IT STANDS IN.**
   * abcjs does two things with it: `multilineVars.currentVoice.scale = value`, which every
   * later line head re-asserts, AND `tuneBuilder.changeVoiceScale(value)`, which appends a
   * `scale` ELEMENT right there (`abc_parse_directive.js:858-860`,
   * `tune-builder.js:329-331`). A `%%voicescale` written between a `V:` field and its music
   * therefore scales THAT line, where a `[K: style=]` in the same position does not scale
   * anything — the style has no immediate element, and that asymmetry is the whole reason
   * these are two methods and not one.
   */
  setVoiceScale(value: number): void {
    this.scale = value
    if (!this.appendedSinceLineStart) this.scaleAtLineStart = value
  }

  /** `V:… style=` — this voice's own, and it opens the line where one is not open yet. */
  setVoiceStyle(style: NoteStyle): void {
    this.ownStyle = style
    if (!this.appendedSinceLineStart) {
      this.lineStyleCaptured = false
      this.captureLineStyle()
    }
  }

  beginMusicLine(): void {
    const alreadyOpen = this.lineStartedEmpty
    // A standalone `V:` FIELD ran `startNewLine` itself, even for the voice already current;
    // an inline `[V:]` only sets `delayStartNewLine` and leaves the line lazy.
    const openedByField = this.openedByVoiceField
    this.openedByVoiceField = false
    this.lineNoteStart = this.noteCounter
    /**
     * **A BLOCK WRITTEN BETWEEN TWO LINES BELONGS TO THE LINE BELOW, NOT THE UNBARRED ONE
     * ABOVE.** `%%text`, `%%vskip` and `%%newpage` standing before this line are already in
     * the pending slots when it opens, and closing the previous line's unterminated measure
     * here would let THAT measure claim them (`takeTextBefore` on a system-opening measure)
     * — so `G,\n%%text C\nG,` put `C` above the second `G,` where abcjs `pushLine`s it
     * after (`tune-builder.js:296-320`; abcjs 6.7.1's own `visual/layout` "text A"
     * fixture). Held aside for the length of the close, which a barline-terminated line
     * never needs because its last measure closed before the block was read.
     */
    const heldText = this.pendingTextBefore.blocks
    const heldVskip = this.pendingVskip.value
    const heldNewPage = this.pendingNewPage.value
    this.pendingTextBefore.blocks = []
    this.pendingVskip.value = null
    this.pendingNewPage.value = null
    this.closeUnterminatedMeasure()
    this.pendingTextBefore.blocks = heldText
    this.pendingVskip.value = heldVskip
    this.pendingNewPage.value = heldNewPage
    this.pendingLineStart = true
    this.wroteSinceLineStart = false
    this.appendedSinceLineStart = false
    // …and the line's style is captured again — see `lineStyleCaptured`. The old
    // `styleForNextLine` promotion is gone: a mid-line `[K: style=]` now simply updates the
    // GLOBAL value, which the next voice-line reads when IT opens, which is abcjs's own
    // mechanism rather than a per-voice deferral of it.
    if (!this.lineOpenedByField) this.lineStyleCaptured = false
    this.lineOpenedByField = false
    // …AND THIS IS WHERE A STANDALONE `M:` LANDS — abcjs's `startNewLine` consuming
    // `multilineVars.meter`. See `setMeterForNextLine`. It is promoted AFTER
    // `closeUnterminatedMeasure`, so the measure this line opens gets it and the one it
    // closes does not.
    // …**BUT NOT ON A LINE A `V:` ALREADY OPENED.** abcjs's `V:` field runs `startNewLine`
    // itself (`abc_parse_header.js:550-551`), so a `M:` read after it is for the NEXT
    // line; ours reaches here again when the music under that `V:` begins.
    // It still TAKES it, copying it to every other staff: `startNewLine` runs for that
    // music line too, and a staff already made ignores the `params.meter` it hands over.
    this.freshLine = !alreadyOpen && !openedByField
    this.openedBySwitch = openedByField
    this.takeLineMeter(alreadyOpen)
  }

  /**
   * The line this scan opened itself and has put nothing on — the one abcjs has NOT opened
   * yet, because its `startNewLine` waits for the first music token after the inline
   * fields (`abc_parse_music.js:151-159`). Ours opens eagerly; see `retakeLineMeter`.
   */
  private freshLine = false
  /** See `beginMusicLine`'s `openedByField`. */
  openedByVoiceField = false

  /**
   * **AN INLINE `[M:]` AT THE LINE'S START REACHES THE LINE IT STARTS** — abcjs has not run
   * `startNewLine` yet, so the meter it parks on the staff is taken by this very line. Ours
   * opened the line before reading the field; re-running the take is the same answer. A line
   * a `V:` FIELD opened is not fresh, and there the meter waits, as it does in abcjs.
   */
  retakeLineMeter(): void {
    // …and a line a `V:` field opened is REUSED by that `startNewLine`, which still takes
    // the parked meter and discards it — `V:1` / `[M:3/4]GAB|` / … `CDE|` draws no 3/4 on
    // the line after either.
    if (this.lineStartedEmpty) this.takeLineMeter(!this.freshLine)
  }

  private takeLineMeter(alreadyOpen: boolean): void {
    const taken = takeMeter(this.meterSlot, this.id)
    const meterForNextLine = alreadyOpen ? null : taken
    if (meterForNextLine !== null) {
      // A SECOND take at the same spot OVERWRITES the first — `[M:3/4][M:2/4]` at a line's
      // start writes one staff slot twice, and the line takes what is left.
      const last = this.pendingMeterChanges[this.pendingMeterChanges.length - 1]
      if (this.pendingMeterChangeStandalone && last?.at === this.events.length)
        this.pendingMeterChanges.pop()
      this.pendingMeterChange = meterForNextLine.meter
      this.pendingMeterChangeRange = meterForNextLine.range
      this.pendingMeterChanges.push({
        meter: meterForNextLine.meter,
        at: this.events.length,
        ...(meterForNextLine.range == null ? {} : { range: meterForNextLine.range }),
      })
      // The standalone form, by construction — this is abcjs's `startNewLine` consuming
      // `multilineVars.meter`, which the inline arm never fills.
      this.pendingMeterChangeInline = false
      this.pendingMeterChangeStandalone = true
    }
  }

  /**
   * A `[V:x]` SWITCH opens a new line for x when x already has music on this one.
   *
   * abcjs's `setCurrentVoice` scans `tune.lines` from the top and points `lineNum` at the
   * first line where this voice is undefined or holds no notes
   * (`parse/tune-builder.js:410-428`); `startNewLine` does the same thing from the other
   * end, incrementing past any line whose voice `containsNotes` (`:334-357`). A voice only
   * ever appends, so both reduce to: if it has written here, move on.
   *
   * `[V:T]c|[V:B]A|[V:T]d|` is one source line and TWO printed systems because of it —
   * T's `d` cannot share a line with its own `c`.
   */
  /**
   * Whether this voice holds anything on the current line — `setCurrentVoice`'s "line full"
   * test is an ELEMENT, not a finished measure. ⚠️ `wroteSinceLineStart` alone turns true
   * only when a measure CLOSES, so `AB[V:1]cd` switched inside the line's first measure and
   * opened nothing, where abcjs puts `A B` and `c d` on two lines.
   */
  private get hasLineContent(): boolean {
    return (
      this.wroteSinceLineStart ||
      this.events.length > 0 ||
      this.overlays.length > 0 ||
      this.pendingOpening !== null
    )
  }

  switchedTo(): void {
    if (this.hasLineContent) this.beginMusicLine()
    // …and a switch onto a line already open and still EMPTY counts too.
    this.openedBySwitch = this.lineStartedEmpty
  }

  /**
   * A voice switch — a `V:` field, or an inline `[V:]` to a voice with music on this line —
   * opened the current line. For an inline `[K:]` read now abcjs has either run
   * `startNewLine` already or pointed `lineNum` past the last line, so the key never reaches
   * the line above: it is the new line's own.
   */
  private openedBySwitch = false

  /**
   * **A LINE `startNewLine` HAS ALREADY OPENED, WITH NOTHING ON IT YET** — by a `V:` switch
   * (the field runs it, `abc_parse_header.js:550-551`) or by a music line that produced no
   * element at all (`@@@`, or `+:two` lexed as junk). A standalone `K:` or `M:` read now is
   * at that line's HEAD, not the end of the one before: no courtesy clef or key, and a
   * `M:` the line takes and discards. Measured each way against abcjs.
   */
  private get lineStartedEmpty(): boolean {
    return this.pendingLineStart && !this.hasLineContent
  }

  /**
   * **AND AN INLINE `[V:` OPENS A LINE EVEN WHEN IT NAMES THE VOICE ALREADY CURRENT** —
   * abcjs's OTHER mechanism, and the one this engine was missing.
   *
   *     if (retInlineHeader[1] === 'V') delayStartNewLine = true;  // "fixes bug on this: c[V:2]d"
   *     …
   *     if (!tuneBuilder.hasBeginMusic() || (delayStartNewLine && !this.lineContinuation))
   *         this.startNewLine();
   *
   * (`abc_parse_music.js:151-159`.) ANY inline `[V:` sets the flag, a repeat included, and
   * it fires at the next non-header token unless the line is a CONTINUATION.
   *
   * ⚠️ **THERE ARE TWO MECHANISMS AND THEY ARE NOT THE SAME ONE.** `switchedTo` above is
   * `tuneBuilder.setCurrentVoice`'s line scan, which fires only on a REAL switch — a
   * repeat early-returns before ever reaching it (`abc_parse_key_voice.js:526-531`), which
   * is why `selectVoice`'s guard is correct and must stay. Conflating the two was tried:
   * removing that guard takes all six control shapes to abcjs's answer AND takes
   * `abcjs-visual-parsing-03-v-1-f` and `-09-score-t-b` — both `\`-continued — from
   * byte-exact to differing. Instrumenting BOTH sites at once is what separated them:
   * rows 4 and 5 of the ladder trace identically through this gate and differ entirely in
   * the other.
   */
  inlineVoiceField(continued: boolean): void {
    if (continued || !this.hasLineContent) return
    this.beginMusicLine()
  }

  addLyricLine(syllables: Syllable[], symbols = false): void {
    this.lyricLines.push({ start: this.lineNoteStart, syllables, ...(symbols ? { symbols } : {}) })
  }

  addSymbolLine(syllables: Syllable[]): void {
    this.symbolLines.push({ start: this.lineNoteStart, syllables })
  }

  /** Extend the lyric line in progress — a `\` continuation, not a new verse. */
  appendLyricLine(syllables: Syllable[]): void {
    const current = this.lyricLines[this.lyricLines.length - 1]
    if (current === undefined) {
      this.addLyricLine(syllables)
      return
    }
    current.syllables.push(...syllables)
  }

  /**
   * Distribute `s:` symbols onto notes by position — the CORRECT reading, which strict
   * mode never reaches.
   *
   * ABC 2.1 §8.2: an `s:` line aligns decorations under its music line the same way `w:`
   * aligns syllables, sharing that field's whole token grammar — space advances a note,
   * `*` skips one, `|` skips to the next barline. So it reuses the `w:` splitter and the
   * same index walk rather than growing a second one.
   *
   * abcjs does NOT do this. It reads `s:` with its `w:` parser and pushes the result onto
   * `el.lyric`, so the symbols come out as lyric TEXT under the staff — its own comment at
   * `parse/abc_parse.js:325` says "Currently copied from w: line. This needs to be read as
   * symbols instead." `abcjs-strict` reproduces that by routing the line to the lyric path
   * at the field, so nothing here runs in that mode; see the `s` case in `field`.
   *
   * The `!`/`+` delimiters are stripped so a symbol joins the same namespace `U:` and the
   * inline `!trill!` form use. A token that names no decoration is simply carried — the
   * renderer draws what it knows and ignores the rest, exactly as it does for an inline one.
   */
  private applySymbols(): void {
    if (this.symbolLines.length === 0) return
    const measureOf = this.measureOfNote()
    const symbols = new Map<number, string[]>()
    for (const line of this.symbolLines) {
      // THE SAME DISTRIBUTION `w:` GETS, because abcjs's `addSymbols` is a copy of
      // `addWords` — its own comment says so (`abc_parse.js:315`). Without it a `|` in an
      // `s:` line would leave an entry in the queue and shift every symbol after it.
      this.alignSyllables(line.syllables, line.start, measureOf, false).forEach((token, at) => {
        if (token.kind !== 'text' || token.text === null) return
        const name = token.text.replace(/^[!+]|[!+]$/g, '')
        if (name === '') return
        symbols.set(at, [...(symbols.get(at) ?? []), name])
      })
    }
    if (symbols.size === 0) return

    let index = 0
    // Rebuilt rather than mutated, for the reason `applyLyrics` gives.
    this.measures = this.measures.map((measure) => ({
      ...measure,
      events: measure.events.map((event) => {
        if (event.type === 'rest') return event
        const extra = symbols.get(index)
        index += 1
        // Appended, so an inline `!trill!` on the same note keeps its place in the stack.
        return extra === undefined
          ? event
          : { ...event, decorations: [...event.decorations, ...extra] }
      }),
    }))
  }

  /**
   * **THE MEASURE EACH LYRIC-BEARING EVENT SITS IN** — the barlines abcjs's distribution
   * loop walks past. Indexed by the same `noteCounter` a `w:` line aligns from, so a
   * measure with no notes in it simply contributes none.
   */
  private measureOfNote(): number[] {
    const out: number[] = []
    this.measures.forEach((measure, m) => {
      for (const event of measure.events) if (event.type !== 'rest') out.push(m)
    })
    return out
  }

  /**
   * **THE NOTE EACH SYLLABLE OF ONE `w:`/`s:` LINE LANDS ON.**
   *
   * abcjs walks the line's ELEMENTS — notes AND BARLINES — with the syllables as a queue
   * (`abc_parse.js:286-313`), and that is the whole content of the `|` hint: it enters the
   * queue as `{skip: true, to: 'bar'}`, is consumed by the next BAR element, and every
   * non-bar element it waits through takes an EMPTY syllable rather than nothing at all:
   *
   *     case 'bar': if (el.el_type === 'bar') word_list.shift(); break;
   *     …
   *     if (el.el_type !== 'bar') el.lyric.push({syllable: "", divider: " "})
   *
   * Our measures ARE those barlines, so `measureOf` is that element stream.
   */
  private alignSyllables(
    syllables: readonly Syllable[],
    start: number,
    measureOf: readonly number[],
    /**
     * Whether a SKIP leaves an empty syllable behind on the element it waits through.
     * `addWords` pushes one and `addSymbols` does not — the single line the two differ by.
     * See `lyricLines`.
     */
    fillSkips = true,
  ): Map<number, Syllable> {
    const placed = new Map<number, Syllable>()
    let at = start
    /**
     * **A BARLINE IS CONSUMED ONCE, BY WHICHEVER HINT IS AT THE HEAD AS THE WALK CROSSES
     * IT** — which is why this is a flag and not a test on whether `at` begins a measure.
     * `a b||c` takes TWO barlines: the first hint is shifted off at the bar, and the
     * second then waits through the whole of the next measure for the one after it.
     * At the START of a line it is false: a line's element array holds the barlines that
     * END its measures, so a leading hint waits for the first of those.
     */
    let barAhead = false
    for (const syllable of syllables) {
      if (at >= measureOf.length) break
      if (syllable.kind !== 'bar') {
        // A `*` or a `_` in an `s:` line consumes its note and writes nothing on it.
        if (fillSkips || syllable.kind === 'text') placed.set(at, syllable)
        at += 1
        barAhead = at < measureOf.length && measureOf[at] !== measureOf[at - 1]
        continue
      }
      if (barAhead) {
        barAhead = false
        continue
      }
      const measure = measureOf[at]
      while (at < measureOf.length && measureOf[at] === measure) {
        if (fillSkips) placed.set(at, EMPTY_SYLLABLE)
        at += 1
      }
      // The barline that ended the fill is the one this hint consumed.
      barAhead = false
    }
    return placed
  }

  /**
   * Distribute `w:` syllables onto lyric-bearing events by position.
   *
   * Several `w:` lines after the same music line are successive verses of that line, and
   * verse numbering is per music line — the second line's first `w:` continues verse 1.
   */
  private applyLyrics(): void {
    if (this.lyricLines.length === 0) return
    const measureOf = this.measureOfNote()
    const verses: Map<number, Syllable>[] = []
    const verseOfStart = new Map<number, number>()
    for (const line of this.lyricLines) {
      const verse = verseOfStart.get(line.start) ?? 0
      verseOfStart.set(line.start, verse + 1)
      while (verses.length <= verse) verses.push(new Map())
      this.alignSyllables(
        line.syllables,
        line.start,
        measureOf,
        line.symbols !== true,
      ).forEach((syllable, at) => {
        /**
         * **A `*` IS AN EMPTY SYLLABLE, NOT AN ABSENT ONE — MEASURED, NOT LANDED.**
         *
         * This note says a `skip` "need not be recorded", and abcjs's own SVG denies it:
         * `little swallow`'s `w:` lines carry 19 `*`s and abcjs draws 89 lyric elements
         * where we draw 70. Each `*` gets a `<text data-name="lyric">` of its own, and its
         * content falls out of `renderText`'s two rewrites: `addLyric` builds
         * `lyricStr += syllable + div + "\n"`, so two blank verses give `"\n\n"`, which
         * `/\n\n/g → "\n \n"` and `/^\n/ → "\xA0\n"` turn into the three tspans
         * abcjs writes — `&nbsp;`, a space, and an empty one.
         *
         * NOT LANDED because it is three pieces, not one: the parser has to keep the
         * syllable, the lyric emitter has to apply those two rewrites to the JOINED verse
         * string as `bottomTextBlock` already does for `N:`/`H:`, and the LANE counts
         * `versesHere` by non-empty text — which 19 new empty lyrics would change. One
         * row of the sibling byte table.
         */
        verses[verse]?.set(at, syllable)
      })
    }

    let index = 0
    // Rebuilt, not mutated: casting `readonly MusicEvent[]` to a mutable array and writing
    // through it deletes the compile-time check that enforces the immutable-AST rule, in
    // the one function that touches an already-built tree.
    this.measures = this.measures.map((measure) => ({
      ...measure,
      events: measure.events.map((event) => {
        if (event.type === 'rest') return event
        const first = verses[0]?.get(index)
        // …and a LATER verse tells "not covered" (null) from "covered, no syllable" ('')
        // the same way verse 1 does — see `lyric` below.
        const extras = verses.slice(1).map((verse) => {
          const sy = verse.get(index)
          return sy === undefined ? null : (sy.text ?? '')
        })
        // …and the melisma lookahead verse 1 gets below, per verse. abcjs's divider is a
        // field of the SYLLABLE and every verse of a note carries its own
        // (`abstract-engraver.js:769-774`), so verse 2 prints its `_` too.
        const extraStarts = verses.slice(1).map((verse) => {
          const sy = verse.get(index)
          return (
            sy !== undefined &&
            sy.kind !== 'melisma' &&
            sy.melismaDivider === true &&
            verse.get(index + 1)?.kind === 'melisma'
          )
        })
        // Named rather than read after `index += 1`: the lookahead is deliberate, and
        // spelling it out keeps it from reading as an off-by-one.
        const next = verses[0]?.get(index + 1)
        index += 1
        return {
          ...event,
          // **AN EMPTY SYLLABLE IS NOT AN ABSENT ONE.** A `*` (skip) and the note a `_`
          // holds over both reach `addLyric` in abcjs, which builds
          // `lyricStr = "" + div + "\n"` and draws `&nbsp;` — `null` here means the `w:`
          // line never covered this note at all. See the note above `verses`.
          lyric: first === undefined ? null : (first.text ?? ''),
          lyricSourceRange: first?.range ?? null,
          lyricFont: first?.font ?? null,
          lyricMelisma: first?.kind === 'melisma',
          // A run opens on the syllable BEFORE the first hold, so this is the one place
          // with both in view — `verses` is indexed by note position, and the holds are
          // the entries that follow. Looking ahead one is enough: a run of several holds
          // still starts at exactly one syllable.
          // ⚠️ **THE STRICT LITERAL IS THE DIVIDER, NOT "A HOLD FOLLOWS"** — `a_` prints an
          // underscore and `a _` does not, though both hold the next note. See
          // `Syllable.melismaDivider`.
          lyricMelismaStart:
            first !== undefined &&
            first.kind !== 'melisma' &&
            first.melismaDivider === true &&
            next?.kind === 'melisma',
          extraVerses: extras,
          extraVerseMelismaStarts: extraStarts,
        }
      }),
    }))
  }

  /** The event a broken-rhythm mark reaches back to. Null once a barline has closed. */
  get last(): MusicEvent | null {
    const target = this.target
    return target[target.length - 1] ?? null
  }

  replaceLast(event: MusicEvent): void {
    const target = this.target
    if (target.length > 0) target[target.length - 1] = event
  }

  /** Index of the event just pushed, within whichever layer it landed in. */
  get lastIndex(): number {
    return this.target.length - 1
  }

  /**
   * …**AND A REST INSIDE THE RUN IS STAMPED TOO** — see `Rest.beamGroup`. `BeamElem.add`
   * takes every element the group covers, and a rest's `restpitch` feeds the beam's
   * `min`/`max` like any note's.
   */
  /** Is the event at `index` a rest? `closeBeamRun` trims the run's trailing ones. */
  isRestAt(index: number): boolean {
    return this.target[index]?.type === 'rest'
  }

  setBeamGroup(index: number, group: number): void {
    const target = this.target
    const event = target[index]
    if (event) target[index] = { ...event, beamGroup: group }
  }

  /** `-` reaches back: the tie belongs to the note already emitted. Rests cannot tie. */
  tieLast(dotted = false): void {
    const last = this.last
    if (last && last.type !== 'rest') {
      this.replaceLast({ ...last, tiedToNext: true, ...(dotted ? { tieDotted: true } : {}) })
      return
    }
    /**
     * …**AND A REST TAKES ITS OWN `-`.** `el.rest.startTie = core.startTie` and the caller
     * opens the carry for it like any note's (`abc_parse_music.js:519, 537`), so `z-C|`
     * gives the rest a `startTie` and the C an `endTie`. Nothing is DRAWN — there is no
     * head to hang a curve on — which is why only the parse tree could say so. See
     * `Rest.tiedToNext`; the REACH-BACK below refuses a rest, which is the other direction.
     */
    if (last?.type === 'rest') {
      this.replaceLast({ ...last, tiedToNext: true })
      return
    }
    /**
     * ⚠️ **AND A `-` WRITTEN AFTER THE BARLINE STILL TIES THE NOTE BEFORE IT.** abcjs's
     * tie is a voice-level flag rather than a property of the measure being built, so
     * `C2|[-1 D2|]` — where the `[-1` reverts to a bare barline and the chord abandons at
     * the `-` — puts `startTie` on the C and `endTie` on the D across the bar. Ours looked
     * only at the measure just opened, which is empty, and drew nothing.
     *
     * Only reached where the current measure has no event yet: an ordinary `C2-|D2` writes
     * its `-` BEFORE the barline and never comes here.
     */
    if (last !== null) return
    /**
     * ⚠️ **AND IT CANNOT REACH ACROSS A LINE BREAK.** `getLastNote` reads
     * `tune.lines[tune.lineNum].staff[staffNum].voices[voiceNum]` — THIS LINE's voice and
     * no other (`tune-builder.js:859-872`) — so `C` then `-D|` on the next line ties
     * NOTHING, where the same pair on one line ties across the barline. `appendedSinceLineStart`
     * is the same lazy line start every other rule here reads.
     */
    if (!this.appendedSinceLineStart) return
    const previous = this.measures[this.measures.length - 1]
    const events = previous?.events
    const at = events === undefined ? -1 : events.length - 1
    const target = at < 0 ? undefined : events?.[at]
    if (previous === undefined || events === undefined || target === undefined) return
    // …**AND A REST STOPS THE SEARCH** rather than being skipped: `getLastNote` returns the
    // last `el_type === 'note'` and `addTieToLastNote` then fails its `el.pitches` guard.
    if (target.type === 'rest') return
    const replaced = [...events]
    replaced[at] = {
      ...target,
      tiedToNext: true,
      /** It draws and it does not carry — see `Note.tieReachedBack`. */
      tieReachedBack: true as const,
      // …**AND IT TIES `pitches[0]` ALONE**, whatever the chord holds.
      ...(target.type === 'chord'
        ? { tiedPitches: target.pitches.map((_, k) => k === 0) }
        : {}),
      ...(dotted ? { tieDotted: true } : {}),
    }
    this.measures[this.measures.length - 1] = { ...previous, events: replaced }
  }

  /**
   * `)` likewise closes the slur on the preceding event — **INCLUDING A REST.**
   *
   * ⚠️ That is not symmetry: a `(` does NOT open on one. abcjs's rest arm assigns both
   * (`abc_parse_music.js:516-518`) and then `delete el.startSlur` runs unconditionally four
   * lines later (`:527`), where nothing deletes `endSlur`. So `(Cz)` puts `endSlur: [101]`
   * on the REST and `(zC)` opens nothing at all. See `Rest.slurEnds`.
   *
   * This said "Rests cannot be slurred" and dropped the close, which is the rule the tie
   * beside it follows and the slur does not.
   */
  slurEndLast(): void {
    const last = this.last
    if (!last) return
    if (last.type === 'rest') {
      this.replaceLast({ ...last, slurEnds: (last.slurEnds ?? 0) + 1 })
      return
    }
    this.replaceLast({ ...last, slurEnds: last.slurEnds + 1 })
  }

  /**
   * The next measure opens a new SYSTEM, because a new source line just began.
   *
   * Held rather than applied immediately: a music line begins before its first event, and
   * the measure that event lands in may already be open — a measure continued across a
   * line break belongs to the line it STARTED on, and abcjs agrees, since it lays out
   * whatever the line contains and a half-measure is what it contains.
   */
  private pendingLineStart = false
  /** A leading barline awaiting the measure it opens. */
  private pendingOpening: {
    barline: Barline
    range: SourceRange
    decorations: readonly string[]
    chordSymbol: string | null
    annotations: readonly string[]
    /** The changes written BEFORE this barline — see `changesWith`. */
    changes: ReturnType<VoiceBuilder['takeChanges']>
  } | null = null
  /** A `P:` label awaiting the measure it marks. */
  private pendingPart: { label: string; range: SourceRange } | null = null
  /** A repeat ending awaiting the measure it opens. */
  private pendingVolta: { label: string; range: SourceRange } | null = null

  setVolta(label: string, range: SourceRange): void {
    this.pendingVolta = { label, range }
  }

  setPartLabel(label: string, range: SourceRange): void {
    this.pendingPart = { label, range }
  }

  /**
   * The barline, part label and volta this measure OPENED with.
   *
   * Called at CLOSE, which is right for a barline and a volta — both were seen before the
   * measure's events — and is a trap for a `P:`. A `P:` field read while a measure is
   * still buffered belongs to the measure that FOLLOWS it, and a line-ending measure is
   * not closed until the next music line arrives, so `frere-jacques`'s `P:A` — sitting
   * between the last `+:` prose line and the first real bar — was swept into the prose
   * measure and printed at the right-hand end of that system. abcjs prints it at the head
   * of the next one.
   *
   * So the part label is kept pending unless it precedes what is being closed. The
   * renderer's own `partIndex` handles a `P:` that lands BETWEEN two events of one
   * measure, which is a different case and still reachable.
   */
  private takeOpening(lastEventStart: number | null): {
    openingBarline: Barline | null
    openingBarlineSourceRange: SourceRange | null
    openingBarlineDecorations?: readonly string[]
    openingBarlineChord?: string
    openingBarlineAnnotations?: readonly string[]
    partLabel: string | null
    partLabelSourceRange: SourceRange | null
    volta: string | null
    voltaSourceRange: SourceRange | null
  } {
    const pending = this.pendingOpening
    this.pendingOpening = null
    const part =
      this.pendingPart !== null &&
      lastEventStart !== null &&
      this.pendingPart.range.start > lastEventStart
        ? null
        : this.pendingPart
    if (part !== null) this.pendingPart = null
    const volta = this.pendingVolta
    this.pendingVolta = null
    return {
      openingBarline: pending?.barline ?? null,
      openingBarlineSourceRange: pending?.range ?? null,
      ...(pending !== null && pending.decorations.length > 0
        ? { openingBarlineDecorations: pending.decorations }
        : {}),
      ...(pending?.chordSymbol != null ? { openingBarlineChord: pending.chordSymbol } : {}),
      ...(pending !== null && pending.annotations.length > 0
        ? { openingBarlineAnnotations: pending.annotations }
        : {}),
      partLabel: part?.label ?? null,
      partLabelSourceRange: part?.range ?? null,
      volta: volta?.label ?? null,
      voltaSourceRange: volta?.range ?? null,
    }
  }

  /**
   * Whether the measure being closed opened a system, clearing the flag as it goes.
   *
   * The FIRST measure of a voice never needs it — a voice starts a system by definition —
   * but it is set anyway so the flag means one thing everywhere.
   */
  private takeLineStart(): boolean {
    const value = this.pendingLineStart
    this.pendingLineStart = false
    this.wroteSinceLineStart = true
    return value
  }

  /**
   * The blocks waiting for this system, claimed by the FIRST measure that opens one.
   *
   * Returns nothing on every other measure, so the field stays absent rather than an
   * empty array — a measure carrying `textBefore: []` would read as "there was text".
   */
  /** `%%vskip` waiting for the next line — see `Measure.vskip`. */
  /**
   * ⚠️ **AND A TEXT BLOCK MAY HAVE TAKEN IT ALREADY** — `takeBlockVskip` clears the same
   * slot, because `pushLine` stamps a pending vskip onto whatever LINE comes next and a
   * `%%text` line is one. So this reads whatever is LEFT, which is the staff case.
   */
  /** `%%newpage` written between two systems — see `Measure.newPageBefore`. */
  private takeNewPage(startsSystem: boolean): {
    newPageBefore?: number
    newPageVskip?: number
  } {
    if (!startsSystem || this.pendingNewPage.value === null) return {}
    const n = this.pendingNewPage.value
    const carried = this.pendingNewPageVskip.value
    this.pendingNewPage.value = null
    this.pendingNewPageVskip.value = null
    return { newPageBefore: n, ...(carried === null ? {} : { newPageVskip: carried }) }
  }

  private takeVskip(startsSystem: boolean): { vskip?: number } {
    if (!startsSystem || this.pendingVskip.value === null) return {}
    const n = this.pendingVskip.value
    this.pendingVskip.value = null
    return { vskip: n }
  }

  private takeTextBefore(startsSystem: boolean): { textBefore?: readonly FreeTextBlock[] } {
    if (!startsSystem || this.pendingTextBefore.blocks.length === 0) return {}
    const blocks = this.pendingTextBefore.blocks
    this.pendingTextBefore.blocks = []
    return { textBefore: blocks }
  }

  /**
   * Returns `false` when the barline OPENED a measure instead of closing one, so the
   * caller knows its pending chord was not consumed and must stay on the next note.
   */
  closeMeasure(
    barline: Barline,
    barlineRange: SourceRange,
    /** Decorations still waiting when the bar arrived — they attach to IT. */
    decorations: readonly string[] = [],
    /**
     * A chord symbol and annotations still waiting when the bar arrived, which attach to
     * IT and not to the next note — `if (el.chord !== undefined) bar.chord = el.chord`
     * followed by `el = {}` (`abc_parse_music.js:288-289, 305`). abcjs then engraves them
     * with the very same `addChord` a note gets, at `noteheadWidth = 0`
     * (`abstract-engraver.js:1047-1049`), so `"D"|` centres the chord ON the barline.
     */
    chordSymbol: string | null = null,
    annotations: readonly string[] = [],
  ): boolean {
    // A BARLINE FIRES `startNewLine` TOO, which is why this is not gated on notes — see
    // `appendedSinceLineStart`. `closeUnterminatedMeasure` runs from `beginMusicLine`
    // BEFORE that flag is reset, so a line-ending measure cannot set it for the next line.
    this.appendedSinceLineStart = true
    // A barline with nothing before it (leading `|:`) opens rather than closes, so it is
    // held for the NEXT measure instead of being dropped. Dropping it lost a printed
    // barline wherever a line ended `:|` and the next began `|:`, and lost the opening
    // `[|` of any tune that starts with one.
    //
    // Overlay state must be checked too: `|&|` used to return early leaving overlayIndex
    // set, so every later note in the voice landed in an overlay layer and measure.events
    // stayed empty for the rest of the tune.
    if (this.events.length === 0 && this.measureStart === null && this.overlays.length === 0) {
      this.overlayIndex = null
      // Two openers in a row keep the first; `[|` then `|:` prints both, but nothing in
      // the corpus does it and one slot is enough until something does.
      //
      // AND AN OPENING BARLINE TAKES THE PENDING DECORATION AND CHORD, exactly as a
      // closing one does — abcjs has ONE bar element and does not distinguish them, so
      // `!coda!|:` leaves the coda on the `bar_left_repeat`. This branch used to keep
      // nothing: the caller cleared the decorations unconditionally and they were LOST,
      // while the chord leaked onto the next note ahead of that note's own.
      // …**AND A SECOND OPENER FLUSHES THE FIRST** — see `pushBareBarline`.
      if (this.pendingOpening !== null) {
        const held = this.pendingOpening
        this.pendingOpening = null
        this.pushBareBarline(held)
      }
      this.pendingOpening = {
        barline,
        range: barlineRange,
        decorations: [...decorations],
        chordSymbol,
        annotations: [...annotations],
        changes: this.takeChanges(),
      }
      return false
    }
    this.flushClashingOpening()
    this.measures.push({
      events: this.events,
      overlays: this.overlays,
      ...this.changesWith(this.pendingOpening?.changes),
      ...this.takeOpening(this.events[this.events.length - 1]?.sourceRange?.start ?? null),
      ...(() => {
        const startsSystem = this.takeLineStart()
        this.takeOctave()
        return {
          startsSystem,
          ...(startsSystem && this.scaleAtLineStart !== null
            ? { lineScale: this.scaleAtLineStart }
            : {}),
          ...(startsSystem && this.styleAtLineStart !== null
            ? { lineStyle: this.styleAtLineStart }
            : {}),
          ...(startsSystem && this.lineFonts !== undefined
            ? { lineFonts: this.lineFonts }
            : {}),
          ...this.takeSystemBarNumber(startsSystem),
          ...this.takeTextBefore(startsSystem),
          ...this.takeVskip(startsSystem),
          ...this.takeNewPage(startsSystem),
        }
      })(),
      closingBarline: barline,
      ...this.takeBarNumber(barline, this.events.length === 0 && this.overlays.length === 0),
      ...(decorations.length > 0 ? { closingBarlineDecorations: [...decorations] } : {}),
      ...(chordSymbol === null ? {} : { closingBarlineChord: chordSymbol }),
      ...(annotations.length > 0 ? { closingBarlineAnnotations: [...annotations] } : {}),
      sourceRange: sourceRange(this.measureStart ?? barlineRange.start, barlineRange.end),
      closingBarlineSourceRange: barlineRange,
    })
    this.events = []
    this.overlays = []
    this.overlayIndex = null
    this.measureStart = null
    return true
  }

  /**
   * Close whatever has accumulated as a measure with NO closing barline.
   *
   * Two callers, and the barline-less part is the point of both: the end of a tune whose
   * last bar is unterminated, and a source line that ends mid-measure. Nothing is drawn
   * for the missing barline — this only ends the measure as a LAYOUT unit.
   *
   * Overlays must be checked too: `AB|&cd` with no closing barline used to discard the
   * whole overlay layer, so whether the notes existed depended on a trailing `|`.
   */
  /**
   * **A BARLINE WITH NOTHING BEFORE OR AFTER IT IS STILL ITS OWN ELEMENT**, and abcjs emits
   * ONE PER TOKEN: `|||` is `bar_thin_thin` then `bar_thin`, `||||` is two `bar_thin_thin`,
   * and `|]|[|` is three bars (`abstract-engraver.js:957` draws whatever the stream holds).
   *
   * ⚠️ **THIS SLOT USED TO HOLD ONE AND SAID SO**: *"Two openers in a row keep the first;
   * `[|` then `|:` prints both, but nothing in the corpus does it and one slot is enough
   * until something does."* A `ponytail:` in all but name, and fuzzing malformed input
   * against abcjs is the something — every barline past the first was DROPPED.
   */
  private pushBareBarline(trailing: NonNullable<typeof this.pendingOpening>): void {
    const bare: Measure = {
      events: [],
      overlays: [],
      /**
       * ⚠️ **AND THE CHANGES WAITING FOR IT.** `[K:G]|` and `[M:3/4]|` open the line in G
       * and in 3/4 for abcjs — the field set `multilineVars` before any music, so the staff
       * starts with them — and this measure is the line's only one. It hard-coded `null`,
       * so the signature was never drawn: 55.05px of staff against abcjs's 73.3.
       *
       * EXACTLY the ones written before it: `[K:G]|[M:3/4]|` puts the meter after the first
       * bar, and a change written after this barline belongs to the measure after it.
       */
      ...trailing.changes,
      /**
       * ⚠️ **AND IT TAKES A REPEAT ENDING THAT NOTHING ELSE WILL.** A volta rides on
       * the measure the barline OPENS, and the projection matches it back to that
       * barline by position — so `C2|1 D2|` works because the `D2` measure closes and
       * consumes it. `C2|1|` has no such measure: the second `|` leaves a
       * `pendingOpening` and the line ends, so the label was set and never taken, and
       * abcjs writes `bar_thin startEnding "1"` spanning `|1`.
       *
       * The same one character costs the SPAN as well as the label, since the digit is
       * inside the barline's element in abcjs and outside ours.
       */
      volta: this.pendingVolta?.label ?? null,
      voltaSourceRange: this.pendingVolta?.range ?? null,
      partLabel: null,
      partLabelSourceRange: null,
      /**
       * ⚠️ **AND IT TAKES THE PENDING LINE START, BECAUSE IT IS THE LINE'S FIRST MEASURE.**
       * Left unconsumed, the flag went to the measure AFTER it and `|:|:C:|:|` came out as
       * TWO systems, 187px against abcjs's 94.789 — the bare barline on a line of its own.
       * Caught by `scripts/zzfuzz.mjs` in the same run that the flush landed in, which is
       * the gate doing its job on the change that needed it.
       */
      startsSystem: this.takeLineStart(),
      openingBarline: null,
      openingBarlineSourceRange: null,
      closingBarline: trailing.barline,
      closingBarlineSourceRange: trailing.range,
      sourceRange: trailing.range,
    }
    this.pendingVolta = null
    this.measures.push(
      trailing.decorations.length === 0
        ? bare
        : { ...bare, closingBarlineDecorations: [...trailing.decorations] },
    )
  }

  private closeUnterminatedMeasure(): void {
    /**
     * **A BARLINE WITH NOTHING AFTER IT IS STILL A BARLINE.**
     *
     * Two barlines in a row leave the second as a `pendingOpening`, waiting for a measure
     * to open. When nothing follows — `[|] |` at the end of a line, which
     * `visual-tablature-20` writes twice — that pending bar was DISCARDED, and abcjs draws
     * it: its voice children are a flat stream and every `|` is its own `bar` element
     * (`abstract-engraver.js:957`), so that fixture has SEVEN bar groups against our five
     * and its last staff line ran 16px short.
     *
     * Emitted as an empty measure whose CLOSING barline is the pending one, which is the
     * shape `layoutMeasure` already draws.
     */
    if (this.events.length === 0 && this.overlays.length === 0) {
      const trailing = this.pendingOpening
      /**
       * ⚠️ **AND WITH NOTHING AT ALL AFTER IT, THE ENDING GOES ON THE MEASURE ALREADY
       * PUSHED.** `C2|1` ends the line on the digit: no measure opens after that barline,
       * so nothing ever calls `takeOpening` and the label was set and dropped. abcjs
       * writes `bar_thin startEnding "1"`.
       *
       * The projection joins a volta to a barline BY POSITION — `voltaAt` is keyed on
       * `voltaSourceRange.start` and read against every measure's opening AND closing
       * barline range (`compat/lines.ts`) — so which measure carries the label does not
       * matter, only that one does. It goes on the last measure pushed, and only where
       * that measure has none of its own.
       */
      if (trailing === null && this.pendingVolta !== null) {
        const last = this.measures[this.measures.length - 1]
        if (last !== undefined && last.volta === null) {
          this.measures[this.measures.length - 1] = {
            ...last,
            volta: this.pendingVolta.label,
            voltaSourceRange: this.pendingVolta.range,
            // …and the bracket hangs on THIS measure's closer — see `Measure.voltaAtClose`.
            voltaAtClose: true,
          }
          this.pendingVolta = null
        }
      }
      if (trailing !== null) {
        this.pendingOpening = null
        this.pushBareBarline(trailing)
      }
      return
    }
    const last = this.events[this.events.length - 1]
    this.flushClashingOpening()
    this.measures.push({
      events: this.events,
      overlays: this.overlays,
      ...this.changesWith(this.pendingOpening?.changes),
      ...this.takeOpening(last?.sourceRange?.start ?? null),
      ...(() => {
        const startsSystem = this.takeLineStart()
        this.takeOctave()
        return {
          startsSystem,
          ...(startsSystem && this.scaleAtLineStart !== null
            ? { lineScale: this.scaleAtLineStart }
            : {}),
          ...(startsSystem && this.styleAtLineStart !== null
            ? { lineStyle: this.styleAtLineStart }
            : {}),
          ...(startsSystem && this.lineFonts !== undefined
            ? { lineFonts: this.lineFonts }
            : {}),
          ...this.takeSystemBarNumber(startsSystem),
          ...this.takeTextBefore(startsSystem),
          ...this.takeVskip(startsSystem),
          ...this.takeNewPage(startsSystem),
        }
      })(),
      closingBarline: null,
      sourceRange: sourceRange(this.measureStart ?? 0, last?.sourceRange?.end ?? 0),
      closingBarlineSourceRange: null,
    })
    this.events = []
    this.overlays = []
    this.overlayIndex = null
    this.measureStart = null
  }

  finish(): Omit<Voice, 'declaredIndex'> {
    this.closeUnterminatedMeasure()
    /**
     * ⚠️ **A CLEF CHANGE WITH NOTHING AFTER IT RIDES THE LAST MEASURE.** `CDEF|` then a
     * standalone `K:C clef=bass` line — or `CDEF|[K:C bass]` — leaves a pending change no
     * measure will ever close over, and it was DROPPED: abcjs draws a cautionary `clefs.F`
     * after the last note at the same page height, and the next VOICE's line opens in it.
     * See `Measure.trailingClef`.
     *
     * ⚠️ **HERE AND NOT IN `closeUnterminatedMeasure`**, which is also every LINE's flush:
     * put there, it stamped `CDEF| / K:C clef=bass / CDEF|`'s change onto measure 0 as a
     * trailing clef and nulled the pending, so measure 1 lost the change it was waiting for
     * and the cautionary at the end of line 1 went with it. A byte-exact rung of the same
     * ladder is what said so.
     *
     * ⚠️ **AND THE KEY RIDES IT TOO, WHICH THIS NOTE USED TO DENY.** It read "a trailing
     * KEY change is not this shape and needs nothing — measured, `CDEF|` then `K:Am` is
     * byte-exact both ways", and that measurement was of the DRAWING, which is still true.
     * The PARSE TREE is a second surface: abcjs appends a `key` element for the field
     * whatever it drew, and for `K:C clef=bass` it appends BOTH. See `Measure.trailingKey`.
     */
    if (this.pendingClefChange !== null || this.pendingKeyChange !== null) {
      const lastMeasure = this.measures[this.measures.length - 1]
      if (lastMeasure !== undefined) {
        this.measures[this.measures.length - 1] = {
          ...lastMeasure,
          ...(this.pendingClefChange === null
            ? {}
            : {
                trailingClef: this.pendingClefChange,
                trailingClefSourceRange: this.pendingClefChangeRange,
              }),
          ...(this.pendingKeyChange === null
            ? {}
            : {
                trailingKey: this.pendingKeyChange,
                trailingKeySourceRange: this.pendingKeyChangeRange,
              }),
        }
      }
      this.pendingClefChange = null
      this.pendingClefChangeRange = null
      this.pendingClefChangeInline = false
      this.pendingKeyChange = null
      this.pendingKeyChangeRange = null
    }
    this.applyLyrics()
    this.applySymbols()
    // `V:2 clef=bass octave=-2` moves the WRITTEN pitch, so it is baked into the model
    // here rather than left for a renderer to remember. Settled by probing abcjs 6.6.3,
    // which reports pitch -14 where an unshifted voice reports 0: the noteheads move.
    //
    // The model called this "a sounding shift, not a written-pitch change" and left the
    // question open in a comment, and the content gate compensated for it — adding the
    // shift back before comparing, which made the fixture pass while our noteheads sat
    // two octaves off abcjs's. The compensation went with this change, so the gate now
    // verifies the shift instead of normalising it away.
    //
    // ponytail: the voice's FINAL shift applies to all of its measures. A mid-body `V:`
    // that changes `octave=` partway would need this per-measure; none does.
    // ✅ MEASURED 2026-09-24: a mid-body `V:1 octave=1` agrees (`zzledger` row `parser.ts:2615`).
    // PER MEASURE, because the tune-level `K: octave=` can change mid-tune and a voice
    // with no `octave=` of its own follows it from that point.
    const measures = this.measureShifts.some((n) => n !== 0)
      ? this.measures.map((m, i) => shiftMeasure(m, this.measureShifts[i] ?? 0))
      : this.measures
    // An `&` overlay is a voice, so it spans the whole tune — see `padOverlays`.
    const padded = padOverlays(moveTrailingBarNumbers(measures), this.meterForOverlays)
    return {
      id: this.id,
      octaveShift: this.octaveShift ?? this.keyOctave.value,
      transpose: this.transpose,
      clef: this.clef,
      staffLineOverride: this.staffLineOverride,
      stemDirection: this.stemDirection,
      scale: this.scale,
      color: this.color,
      ...(this.headColor === null ? {} : { headColor: this.headColor }),
      name: this.name,
      subname: this.subname,
      measures: padded.measures,
      ...(padded.mainDeleted ? { deletedByOverlay: true as const } : {}),
    }
  }

  /**
   * ⚠️ **AND A PENDING BARLINE IS CONTENT, BECAUSE THIS IS READ BEFORE `finish()`.**
   * `closeUnterminatedMeasure` turns a trailing `pendingOpening` into a bare measure — "a
   * barline with nothing after it is still a barline" — but the score build asks
   * `explicit || !isEmpty` to decide whether the voice exists AT ALL, and it asks BEFORE
   * that flush. So a line of nothing but barlines had no voice, no staff and no line:
   * `X:1 / K:C / |` gives abcjs ONE bar element and a full staff (height 94.617) where this
   * engine drew nothing at all (37.56, the header-only page). `|`, `||`, `|]`, `[|]`,
   * `||||::|]` and `-|-` all reproduced it.
   *
   * Found by fuzzing malformed input against abcjs in one page — not by any corpus, because
   * every fixture in both corpora has notes. A GATE'S REACH IS A PROPERTY OF ITS ENUMERATION.
   */
  get isEmpty(): boolean {
    return (
      this.measures.length === 0 &&
      this.events.length === 0 &&
      this.overlays.length === 0 &&
      this.pendingOpening === null
    )
  }
}

/**
 * A BAR NUMBER ON THE LAST BARLINE OF A SOURCE LINE MOVES TO THE NEXT LINE'S STAFF.
 *
 *     if (voice.length > 0 && voice[voice.length - 1].barNumber) {
 *       // Don't hang a bar number on the last bar line: it should go on the next line.
 *       var nextLine = getNextMusicLine(tune.lines, i);
 *       if (nextLine)
 *         nextLine.staff[0].barNumber = voice[voice.length - 1].barNumber;
 *       delete voice[voice.length - 1].barNumber;
 *     }
 *
 * (`tune-builder.js:137-143`, abcjs's own comment.) It runs per LINE in `cleanUp`, so it
 * applies to EVERY `%%barnumbers N` and not only to 0 — the two mechanisms meet here, and
 * `startNewLine`'s is just the other way a staff comes to carry one. With no next line the
 * number is DELETED, which is why a tune ending `…|` prints no number on its final barline.
 *
 * Measured on `%%barnumbers 1` over two source lines of two bars: abcjs draws `2` on the
 * first line's inner barline, `3` on the SECOND LINE'S CLEF, `4` on its inner barline, and
 * nothing at all for 5. We drew 2, 3, 4 and 5 on the four barlines.
 */
function moveTrailingBarNumbers(measures: readonly Measure[]): Measure[] {
  if (!measures.some((m) => m.closingBarNumber !== undefined)) return [...measures]
  const out = measures.map((m) => ({ ...m }))
  for (let i = 0; i < out.length; i += 1) {
    const measure = out[i]
    if (measure?.closingBarNumber === undefined) continue
    const next = out[i + 1]
    // The last measure of a source line is the one whose successor OPENS one.
    if (next !== undefined && !next.startsSystem) continue
    /**
     * **A NUMBER PAST THIS VOICE'S LAST MEASURE IS NOT THIS VOICE'S TO DELETE.** abcjs
     * hands it to `getNextMusicLine(tune.lines, i).staff[0]` — the next LINE of the TUNE,
     * whichever voices are on it (`tune-builder.js:139-144`) — so a voice whose part ends
     * mid-tune passes its trailing number to whoever is still playing. Deleting it here
     * cost `%%barnumbers 1` its `3` on a system voice 0 had dropped out of. See
     * `carryDanglingBarNumbers`, which finishes the move and deletes what no later system
     * claims.
     */
    if (next === undefined) continue
    const moved = measure.closingBarNumber
    delete (measure as { closingBarNumber?: number }).closingBarNumber
    ;(next as { systemBarNumber?: number }).systemBarNumber = moved
  }
  return out
}

/**
 * **THE OTHER HALF OF `moveTrailingBarNumbers`, ACROSS VOICES.**
 *
 * A bar number left on a voice's LAST measure belongs to the next music LINE of the tune,
 * not to this voice — `nextLine.staff[0].barNumber` (`tune-builder.js:139-144`). So it
 * travels to the first measure that OPENS a system after it, in whichever voice still has
 * one, and is deleted only when the tune ends there, which is why a tune ending `…|`
 * prints no number on its final barline.
 */
function carryDanglingBarNumbers(voices: readonly Voice[]): void {
  // A `lineAbsent` placeholder is not a measure — see `alignVoiceLines`.
  const startsSystemAt = (index: number): Voice | undefined =>
    voices.find(
      (v) => v.measures[index]?.startsSystem === true && v.measures[index]?.lineAbsent !== true,
    )
  for (const voice of voices) {
    let last = voice.measures.length - 1
    while (last >= 0 && voice.measures[last]?.lineAbsent === true) last -= 1
    const measure = voice.measures[last]
    const number = measure?.closingBarNumber
    if (measure === undefined || number === undefined) continue
    delete (measure as { closingBarNumber?: number }).closingBarNumber
    const longest = Math.max(...voices.map((v) => v.measures.length))
    for (let j = last + 1; j < longest; j += 1) {
      const owner = startsSystemAt(j)
      if (owner === undefined) continue
      ;(owner.measures[j] as { systemBarNumber?: number }).systemBarNumber = number
      break
    }
  }
}

class ScoreBuilder {
  tuneNumber: number | null = null
  titles: RichText[] = []
  composer: RichText | null = null
  rhythm: RichText | null = null
  origin: RichText | null = null
  author: RichText | null = null
  partOrder: RichText | null = null
  // The bottom-text fields — see `ScoreMetadata`. `N:`, `H:` and `W:` accumulate.
  book: RichText | null = null
  source: RichText | null = null
  discography: RichText | null = null
  transcription: RichText | null = null
  /** `%%abc-copyright` and its four siblings — see `ScoreMetadata.abcMeta`. */
  abcMeta: Record<string, string> = {}
  notes: RichText[] = []
  history: RichText[] = []
  unalignedWords: RichText[] = []
  /** `G:` — the tune's group. Recorded and drawn by nothing; see `ScoreMetadata.group`. */
  group: RichText | null = null
  /**
   * **THE ORDER `tune.formatting` WAS FILLED IN**, for the directives that reach it — see
   * `Score.formattingOrder`. abcjs writes `tune.formatting[cmd] = …` as each directive is
   * read (`abc_parse_directive.js:321`, `:421`, `:723`, `:1220`), so the object's KEY ORDER
   * is the source's; a key already present keeps its position when it is set again.
   */
  formattingOrder: string[] = []
  /** First write wins the position, as an object key does. */
  noteFormatting(key: string): void {
    if (!this.formattingOrder.includes(key)) this.formattingOrder.push(key)
  }
  /** `%%map` and the four beside it — see `ScoreMetadata.recordedDirectives`. */
  recordedDirectives: Record<string, string> = {}
  /** `%%header` / `%%footer` — see `ScoreMetadata.runningHead`. */
  runningHead: Partial<Record<'header' | 'footer', RunningHead>> = {}
  /** `metaTextInfo` — see `ScoreMetadata.fieldRanges`. `title` lives in `titleRanges`. */
  fieldRanges: Record<string, SourceRange> = {}
  titleRanges: SourceRange[] = []
  /** The `%%vskip` each `T:` line carries — see `ScoreMetadata.titleVskips`. */
  titleVskips: (number | undefined)[] = []
  /**
   * `addMetaText`'s rule: the FIRST write sets both ends, a later one moves only the end
   * (`tune-builder.js:433-448`). `addMetaTextArray` does the same for `N:`/`H:`/`W:`.
   */
  recordField(key: string, range: SourceRange): void {
    const seen = this.fieldRanges[key]
    this.fieldRanges[key] = seen === undefined ? range : sourceRange(seen.start, range.end)
  }
  /**
   * **BEFORE THE FIRST `K:` THE KEY IS `none`, NOT C MAJOR** — abcjs opens
   * `multilineVars.key` at `{accidentals: [], root: 'none', acc: '', mode: ''}`
   * (`abc_parse.js:80`). The two alter nothing and print nothing, so only `root` can tell
   * them apart, and it shows wherever a music line is read before the `K:` — `frere-jacques`
   * is one, whose `S:`/`Z:` prose the music scan reads as notes. It is also what an
   * unparseable `K:` leaves in force, `K:cm` and a bare `K:` alike.
   */
  key: KeySignature = { ...defaultKey(), none: true }
  clef: Clef = defaultClef
  /**
   * **abcjs's `multilineVars.clef` — the RUNNING clef, mutated in place by every `K:`.**
   * `builder.clef` beside it is the tune's HEADER clef and stops moving once the body
   * opens; this one carries every mid-tune change, because a `K:` modifier with no clef
   * NAME beside it (`[K:C stafflines=1]`, `K:C middle=d`) writes onto the running object
   * and is otherwise lost (`abc_parse_key_voice.js:409-438`).
   *
   * See `Measure.clefChangeSilent` for what such a change draws, which is nothing.
   */
  clefInForce: Clef = defaultClef
  tempo: Tempo | null = null
  tempoSourceRange: SourceRange | null = null
  /** The tune's `Q:` was written INLINE — drawn, but not the audio clock's. */
  tempoInline = false
  meter: Meter | null = null
  unitNoteLength: Rational = rational(1, 8)
  unitExplicit = false
  bodyStarted = false
  /** abcjs's `is_in_header`, inverted — cleared by the first `K:` and by nothing else. */
  sawKey = false
  /**
   * **THE VOICE HAS SOMETHING IN IT** — what `appendStartingElement` branches on when it
   * decides between the staff and the stream, and what the standalone-`M:` and
   * `firstLineKeyClef` rules read. NOT abcjs's `hasBeginMusic()`, though it was named for
   * it: the two part company at a BODY `V:`, and the byte gate is what said so —
   * `visual-layout-07` moved an accidental 7.75px when they were merged.
   */
  musicStarted = false
  /**
   * **abcjs's `hasBeginMusic()` — "at least one LINE contains a staff"**, which a body `V:`
   * creates and a header one does not. Read by the `%%MIDI` split alone: a command reaches
   * `tune.formatting.midi` only while this is false, and becomes an ELEMENT in the voice's
   * stream once it is true (`abc_parse_directive.js:718-724`).
   *
   * **MEASURED ON A FIVE-RUNG LADDER through abcjs rather than reasoned**, because the
   * predicate is stated nowhere: `%%MIDI program 5` reaches `formatting` before `K:`, after
   * `K:` with no `V:`, and after a HEADER `V:` — and does NOT after a BODY `V:` or after a
   * note.
   */
  beganMusic = false
  /**
   * The `%%vocalfont` in force, or null while none has been seen.
   *
   * Null is load-bearing: it means "nothing said", and the renderer answers it with the
   * default constant rather than by computing a size that happens to equal it. A tune
   * with no `%%vocalfont` therefore takes a path with no font arithmetic on it at all,
   * which is the only way to guarantee its geometry cannot drift.
   */
  vocalFont: LyricFont | null = null
  /** …and the one the CURRENT music line started with, which is what a lyric draws in. */
  lineVocalFont: LyricFont | null = null
  /**
   * **abcjs's `tune.runningFonts`, SEEDED WHERE THE HEADER ENDS.** `parseLine` calls
   * `setRunningFont` for all four changing fonts the moment `is_in_header` goes false
   * (`abc_parse.js:556-561`), and `setLineFont` then stamps a line's staff only when the
   * current font DIFFERS from the running one (`tune-builder.js:948-962`). So a font set
   * in the header is on no line at all, and each later change is on exactly one.
   */
  runningLineFonts: Partial<Record<AbcFontType, LyricFont>> | null = null

  /** The fonts that CHANGED since the last line — abcjs's four `setLineFont` calls. */
  takeLineFonts(): Partial<Record<AbcFontType, LyricFont>> | undefined {
    const running = this.runningLineFonts
    if (running === null) return undefined
    const out: Partial<Record<AbcFontType, LyricFont>> = {}
    for (const type of ['annotationfont', 'gchordfont', 'tripletfont', 'vocalfont'] as const) {
      const font = this.fonts[type]
      if (font === undefined) continue
      const was = running[type]
      if (was !== undefined && JSON.stringify(was) !== JSON.stringify(font)) out[type] = font
      running[type] = font
    }
    return Object.keys(out).length > 0 ? out : undefined
  }
  /**
   * Has this music line got past its leading inline headers — see `takeLineStartFonts`.
   * A font directive read while this is FALSE belongs to the line's own snapshot; one read
   * while it is true is a MID-LINE change and rides the elements after it.
   */
  lineOpen = false
  /**
   * The running font set as of the last MID-LINE change, or null when the line has had
   * none. Stamped onto every event appended after it — see `MusicEvent.runningFonts`.
   */
  midLineFonts: Partial<Record<AbcFontType, LyricFont>> | null = null
  /**
   * **THE FIVE `positionChoices` DIRECTIVES IN FORCE** — `%%vocal`, `%%dynamic`,
   * `%%gchord`, `%%ornament` and `%%volume` (`abc_parse_directive.js:824-828`).
   *
   * `multilineVars.<x>Position` is TUNE-GLOBAL running state that only a directive writes,
   * and `addFormattingOptions` reads it as each element is appended — so a directive
   * part-way down a tune governs the elements after it and no others.
   *
   * ⚠️ **AND THE ABSENT STATE IS `auto`, WHICH IS NOT A POSITION.** The arm is
   * `if (this.vocalPosition !== 'auto')`, so `auto` publishes NOTHING and lets the engraver
   * pick — and its choice is not always the explicit word it looks like: measured on a ten-
   * rung ladder, `%%ornament above` MOVES abcjs's output on a tune whose ornaments already
   * draw above, and only `%%vocal below` is a true no-op.
   */
  positions: Partial<Record<PositionKind, ElementPosition>> = {}

  /** What `addFormattingOptions` stamps on a NOTE — absent while every one is `auto`. */
  stampedPositions(): Readonly<Partial<Record<PositionKind, ElementPosition>>> | undefined {
    let out: Partial<Record<PositionKind, ElementPosition>> | undefined
    for (const kind of POSITION_KINDS) {
      const at = this.positions[kind]
      if (at === undefined || at === 'auto') continue
      out ??= {}
      out[kind] = at
    }
    return out
  }
  /** The `%%gchordfont` in force — a CHANGING font, so it is stamped per event. */
  chordFont: LyricFont | null = null
  /**
   * `%%setfont-1` … `-9`, the numbered fonts `$N` switches a header field into.
   *
   * Sparse and 1-based, like abcjs's `multilineVars.setfont`, because `$0` means "back to
   * the field's own font" and is never a lookup. An UNDEFINED entry is not an error: a
   * `$5` with no `%%setfont-5` stays literal text, which is a branch of its own.
   */
  setfont: (LyricFont | undefined)[] = []
  /** Every `%%<type>font` set so far. The renderer defaults an absent entry itself. */
  fonts: Partial<Record<AbcFontType, LyricFont>> = {}
  /**
   * **THE ELEVEN CHANGING FONTS AS THEY STOOD AT THE END OF THE HEADER.**
   * `getChangingFont` writes `tune.formatting[cmd]` only `if (multilineVars.is_in_header)`
   * — "If the font appears in the header, then it becomes the default font"
   * (`abc_parse_directive.js:315-322`) — so a `%%gchordfont` in the BODY changes what is
   * drawn and not what `formatting` reports. `visual-tablature-17` sets it five times and
   * abcjs reports the FIRST.
   *
   * The other ten are `getGlobalFont` and always report the latest, so the snapshot is the
   * whole difference between the two arms. See `Score.headerFonts`.
   */
  headerFonts: Partial<Record<AbcFontType, LyricFont>> | null = null
  /** See `Score.firstLineKeyClef` — a standalone body `K:` read before any music. */
  firstLineKeyClef: { voiceId: string; clef: Clef } | null = null
  keySourceRange: SourceRange | null = null
  meterSourceRange: SourceRange | null = null
  /** Declaration order is output order — a Map preserves insertion order. */
  private readonly voices = new Map<string, VoiceBuilder>()
  /**
   * Staves from `%%score`/`%%staves` — one entry per staff, with the voices on it.
   * Empty when the tune has no directive, in which case every voice takes its own staff.
   */
  /**
   * `U:` user-defined symbols — one character standing for a decoration.
   *
   * These OVERRIDE the built-in shorthands rather than supplementing them, which is not a
   * detail: `frere-jacques` writes `U:u = !downbow!` and `U:v = !upbow!`, deliberately
   * swapping the two built-ins. Treating them as additions left us emitting the WRONG
   * decoration on those notes, not merely a missing one.
   */
  userSymbols = new Map<string, string>()
  staffGroups: StaffGroup[] = []
  /** `%%staffsep` / `%%sysstaffsep`, in PIXELS (directive points × 4/3). See `Score`. */
  staffSep: number | null = null
  /** `%%musicspace` in PIXELS, or null for the engine default. */
  musicSpace: number | null = null
  /** The other `oneParameterMeasurement` directives — see `ScoreMetadata.measurements`. */
  measurements: Record<string, number> = {}
  /** Those, `%%staffsep` and `%%sysstaffsep` in points as written — see `measuredPoints`. */
  measuredPoints: Record<string, number> = {}
  /** `%%papersize` / `%%landscape` — see `ScoreMetadata.papersize`. */
  papersize: string | null = null
  landscape = false
  /** `%%titleleft` — see `ScoreMetadata.titleLeft`. */
  titleLeft = false
  /** `%%bagpipes` — see `ScoreMetadata.bagpipes`. */
  bagpipes = false
  /** `%%flatbeams` — see `ScoreMetadata.flatBeams`. */
  flatBeams = false
  /** `%%graceslurs` — see `ScoreMetadata.graceSlurs`; UNSET is true. */
  graceSlurs = true
  /** `%%newpage` — see `ScoreMetadata.newPage`. */
  newPage: number | null = null
  /** `%%barsperstaff` — see the wrap pass in the score build. */
  barsPerStaff: number | null = null
  newPageAt: number | null = null
  /** See `ScoreMetadata.newPageVskip`. */
  newPageVskip: number | null = null
  partsBox = false
  /**
   * `%%printtempo` — `multilineVars.printTempo`. UNDEFINED until a directive says
   * otherwise, and only the literal `false` suppresses; see `Tempo.suppress`.
   */
  printTempo: boolean | undefined = undefined
  jazzChords = false
  /** `%%keywarn 0` stops a mid-tune `K:` being DRAWN — see `Score.keywarn`. */
  keywarn = true
  /** `%%visualTranspose n` — see `visualTranspose`. */
  visualTranspose = 0
  percMap: Record<string, PercMapEntry> = {}
  /** `%%MIDI drummap <abc-note> <midi>` — accumulated, one key per directive line. */
  drumMap: Record<string, number> = {}
  /** `%%MIDI` written before the first note — the tune's own audio settings. */
  midi: Record<string, readonly (string | number)[]> = {}
  stretchLast: number | null = null
  /** `%%staffnonote 0` — INVERTED sense; see `Score.staffNoNote`. */
  staffNoNote = false
  staffWidth: number | null = null
  scale: number | null = null
  maxStaves: number | null = null
  sysStaffSep: number | null = null

  /** `%%center` text, split by whether any music had been parsed when it was read. */
  textAbove: FreeTextBlock[] = []
  /**
   * **CHARACTERS THE MUSIC SCAN COULD NOT READ**, in source order — a bare `#`, and the
   * `^3/2` of a microtone strict must refuse. They belong to no element at all, which is
   * abcjs's own answer: `startI` is taken at the top of each `parseMusic` iteration, and
   * an iteration that appends nothing leaves its characters to nobody. `tune.lines` reads
   * this so its spans do not tile back over them. See `src/compat/lines.ts`.
   */
  unreadable: SourceRange[] = []
  textBelow: FreeTextBlock[] = []
  /** Voice ids from `%%score`/`%%staves`, which overrides declaration order. */
  scoreOrder: string[] | null = null
  /** Has any `V:`/`[V:` made a voice current — abcjs's `multilineVars.currentVoice`. */
  voiceSelected = false
  private tupletGroups = 0
  private beamGroups = 0

  nextBeamGroup(): number {
    this.beamGroups += 1
    return this.beamGroups
  }

  /** Tune-unique, so adjacent triplets stay distinguishable. */
  nextTupletGroup(): number {
    this.tupletGroups += 1
    return this.tupletGroups
  }
  private currentVoiceId = DEFAULT_VOICE_ID

  /**
   * Blocks read since the last music line — a `%%text`, a `%%center`, or a mid-tune `T:`.
   *
   * SHARED with every `VoiceBuilder`, because the blocks belong to the SYSTEM rather than
   * to a voice and the voice the next line opens in is not known until its tokens are
   * read. Whichever measure closes first with `startsSystem` takes them, and layout looks
   * at the first measure of the span across all voices.
   */
  readonly pendingTextBefore: { blocks: FreeTextBlock[] } = { blocks: [] }
  /** `%%vskip` waiting for the next line — see `Measure.vskip`. */
  readonly pendingVskip: { value: number | null } = { value: null }
  /** `%%newpage` written mid-tune — see `Measure.newPageBefore`. */
  readonly pendingNewPage: { value: number | null } = { value: null }
  /** The `%%vskip` that `%%newpage`'s own line took — see `ScoreMetadata.newPageVskip`. */
  readonly pendingNewPageVskip: { value: number | null } = { value: null }
  /** Every voice's `VoiceBuilder.meterSlot`, one object — see `MeterSlot`. */
  private readonly meterSlot: MeterSlot = {
    value: null,
    byStaff: new Map(),
    staffOf: (id) => this.staffOfVoice.get(id) ?? -1,
    staves: () => [...new Set(this.staffOfVoice.values())],
  }
  /**
   * The tune-level `K: octave=` — abcjs's `multilineVars.octave`, which is GLOBAL and can
   * change mid-tune. A voice that set its own `octave=` ignores it.
   */
  readonly keyOctave = { value: 0 }

  /**
   * **AN INLINE `[M:]` BEFORE A LINE'S MUSIC, ONCE A `V:` EXISTS, IS THE STAFF'S NEXT
   * METER** — `if (startLine && multilineVars.currentVoice && meter)
   * multilineVars.staves[currentVoice.staffNum].meter = meter` (`abc_parse_header.js:359-360`),
   * the declared voice's staff alone, taken by its next `startNewLine` like an `M:` field's
   * copy. A line a `V:` FIELD already opened takes and discards it, so after `V:1` / `[M:3/4]`
   * abcjs draws no meter anywhere, where ours pushed a cautionary onto the line above.
   */
  setStaffMeterForNextLine(meter: Meter | null, range: SourceRange): void {
    // ON THE TUNE'S FIRST MUSIC LINE the header `M:` is still `multilineVars.meter`, and
    // that line's `startNewLine` copies it over EVERY staff's slot before taking its own —
    // so the header meter wins and this one is gone (`abc_parse_music.js:985-998`).
    if (this.meter !== null && [...this.voices.values()].every((v) => v.isEmpty)) return
    const staff = this.declaredVoiceId === null ? -1 : this.meterSlot.staffOf(this.declaredVoiceId)
    if (staff < 0) this.meterSlot.value = { meter, range }
    else this.meterSlot.byStaff.set(staff, { meter, range })
  }

  constructor(readonly sourceStartOffset: number) {}

  /**
   * abcjs's `multilineVars.currentVoice` — the LAST `V:` read, header or body.
   *
   * Not `currentVoiceId`, which is where MUSIC lands and stays on the first voice through
   * a header `V:` block. The two differ exactly where this is needed: after `V:1 … V:4`,
   * abcjs's `tune.staffNum` is V:4's.
   */
  lastVoiceId = DEFAULT_VOICE_ID

  /** The voice music currently lands in. Created on demand for tunes with no `V:` at all. */
  get voice(): VoiceBuilder {
    return this.voiceFor(this.currentVoiceId)
  }

  /** `%%barnumbers` / `%%measurenb` / `%%setbarnb`, shared with every VoiceBuilder. */
  /** See `Score.barNumbersDirective` — that the directive APPEARED, not what it said. */
  barNumbersDirective?: true
  readonly barNumbering: { every: number | null; current: number; firstVoiceId: string | null } = {
    every: null,
    current: 1,
    firstVoiceId: null,
  }

  /**
   * A MULTI-MEASURE REST ADVANCES THE BAR COUNTER BY ITS WHOLE COUNT.
   *
   *     if (core.rest.type === 'multimeasure' && isFirstVoice())
   *       multilineVars.currBarNumber += core.rest.text - 1
   *
   * (`abc_parse_music.js:512-513`, with abcjs's own "The minus one is because the measure
   * with the rest is already counted once normally" beside it — the barline that closes
   * the rest's own measure does the last increment.)
   *
   * Ours counted `Z24` as ONE measure, so every bar number after a multi-measure rest was
   * 23 too low and `%%barnumbers 5` printed one where abcjs prints none. Instrumented on
   * `visual-parsing-10`: abcjs reaches `curr=47` at the first barline where we reached 24.
   */
  countMultiMeasureRest(bars: number): void {
    if (this.barNumbering.firstVoiceId !== this.currentVoiceId) return
    this.barNumbering.current += bars - 1
  }

  voiceFor(id: string): VoiceBuilder {
    let builder = this.voices.get(id)
    if (!builder) {
      builder = new VoiceBuilder(
        id,
        this.pendingTextBefore,
        this.keyOctave,
        this.barNumbering,
        this.pendingVskip,
        this.pendingNewPage,
        this.pendingNewPageVskip,
        this.meterSlot,
      )
      // …**AND A VOICE CONJURED AFTER THE `K:` STILL SEES THE GLOBAL STYLE** — abcjs reads
      // `multilineVars.style` at the line's open, so it does not matter when the voice was
      // made. Mirroring only onto the voices that already existed left a header
      // `K:C style=rhythm` unread on a tune whose voice is implicit.
      builder.globalStyle = this.globalStyle
      this.barNumbering.firstVoiceId ??= id
      this.voices.set(id, builder)
    }
    return builder
  }

  /**
   * Which staff each voice landed on, by abcjs's rule — see `mergesStaff`. Assigned once,
   * at the voice's FIRST `V:`, and never revised.
   */
  private staffOfVoice = new Map<string, number>()
  private staffCount = 0
  /** Whether any `V:… merge` was seen, so the default one-staff-per-voice path can stay. */
  private sawMerge = false

  /** Header `V:` — creates the voice, and makes the FIRST one declared current. */
  /**
   * **abcjs's `multilineVars.currentVoice`, WHICH IS NOT OUR `currentVoiceId`.**
   *
   * Every `V:` field sets it — a header DECLARATION as much as a body switch — and nothing
   * else does, so it is `undefined` for a tune that never writes one. Ours cannot be the
   * same value: a header `V:1` / `V:2` pair must leave voice 1 current or every note lands
   * in voice 2 (see `selectVoice`), where abcjs's is voice 2 and its music lands elsewhere.
   *
   * Two directives read it, and both do NOTHING when it is unset:
   * `%%voicecolor` and `%%voicescale` (`abc_parse_directive.js:854-871`).
   */
  declaredVoiceId: string | null = null

  /**
   * **abcjs's `multilineVars.style` — GLOBAL, and set by `K: style=` alone.** Mirrored onto
   * every `VoiceBuilder` rather than reached through a back-reference, because a voice
   * created later must see it too. `V: style=` is the voice's own and beats it — see
   * `VoiceBuilder.ownStyle`.
   */
  private globalStyle: NoteStyle | null = null

  setGlobalStyle(style: NoteStyle): void {
    this.globalStyle = style
    for (const v of this.voices.values()) v.globalStyle = style
  }

  /**
   * **A `V:` FIELD OPENS THE VOICE-LINE** — see `VoiceBuilder.captureLineStyle`. Without
   * this a leading `[K: style=]` on the line the field introduces would still reach it,
   * and abcjs draws that line unstyled.
   */
  /**
   * **THE RUNNING `this.style`** — the last style ELEMENT engraved, which no voice
   * restores. See `VoiceBuilder.captureLineStyle`.
   *
   * ponytail: this follows SOURCE order, which is engraving order for a tune whose voices
   * are interleaved line by line and for every single-staff tune — not for one written a
   * whole voice at a time, where abcjs engraves line 1 of every voice before line 2 of the
   * first. Upgrade path is a post-parse pass over `score.staves` and the `startsSystem`
   * boundaries, which is where the true (line, staff, voice) order lives.
   * ✅ MEASURED 2026-09-24: a whole-voice-at-a-time tune with a mid-voice `[K: style=]`
   * agrees (`zzledger` row `parser.ts:3798`).
   */
  private runningStyle: NoteStyle | null = null

  captureVoiceLine(v: VoiceBuilder, byField = false): void {
    const own = v.captureLineStyle(byField, this.runningStyle)
    if (own !== null) this.runningStyle = own
  }

  openVoiceLine(id: string): void {
    this.captureVoiceLine(this.voiceFor(id), true)
  }

  /**
   * **MUSIC WRITTEN BEFORE THE FIRST `V:` IS THAT VOICE.** abcjs gives the implicit voice no
   * entry in `multilineVars.voices`, so the first body `V:` naming a NEW id is handed staff
   * 0 and voice 0 — the very slot the implicit music is in — and `setCurrentVoice` then
   * finds that line full and opens the next (`abc_parse_key_voice.js:526-560`). So
   * `CDEF| / V:2 / GABc|` is ONE voice of two systems, and ours made a second voice of the
   * `V:2` and drew the two as simultaneous staves: different music, sounding different.
   *
   * A header `V:` has already named a voice, and a `V:` that names the default id is the
   * same voice anyway — neither reaches here.
   */
  private adoptImplicitVoice(id: string): void {
    if (!this.bodyStarted || this.voiceSelected || this.voices.has(id) || this.voices.size !== 1)
      return
    const implicit = this.voices.get(DEFAULT_VOICE_ID)
    if (implicit === undefined || implicit.explicit || implicit.isEmpty) return
    this.voices.delete(DEFAULT_VOICE_ID)
    implicit.id = id
    this.voices.set(id, implicit)
    if (this.barNumbering.firstVoiceId === DEFAULT_VOICE_ID) this.barNumbering.firstVoiceId = id
    if (this.currentVoiceId === DEFAULT_VOICE_ID) this.currentVoiceId = id
    if (this.lastVoiceId === DEFAULT_VOICE_ID) this.lastVoiceId = id
  }

  declareVoice(id: string, merge = false): void {
    this.adoptImplicitVoice(id)
    const isFirst = this.voices.size === 0
    this.declaredVoiceId = id
    this.voiceFor(id).explicit = true
    if (isFirst) this.currentVoiceId = id
    this.lastVoiceId = id
    // `startStaff || staves.length === 0` — the first voice opens a staff whatever it says.
    if (!this.staffOfVoice.has(id)) {
      if (!merge || this.staffCount === 0) this.staffCount += 1
      this.staffOfVoice.set(id, this.staffCount - 1)
      if (merge) this.sawMerge = true
    }
  }

  /**
   * A body `V:2` switches the voice music lands in.
   *
   * A `[V:x]` naming the voice ALREADY CURRENT is a no-op — probed, abcjs's
   * `setCurrentVoice` fires twice for `visual-parsing-08`'s six `[V:…]` lines, once per
   * distinct id, and the repeats change nothing. Only a real switch can open a line.
   */
  selectVoice(id: string): void {
    /**
     * ⚠️ **AND THE FIRST `V:` OF A TUNE IS ALWAYS A REAL SWITCH, EVEN NAMING THE DEFAULT.**
     * abcjs's guard is `if (multilineVars.currentVoice) { if (same index && staffNum)
     * return }` (`abc_parse_key_voice.js:526-531`) — the OUTER test is whether a voice has
     * ever been made current, and nothing sets it but a `V:`/`[V:`. So on
     * `CDEF|\` + `[V:1]GABc|` the implicit voice the first line wrote into is NOT
     * `currentVoice`, the `[V:1]` switches for real, and `tuneBuilder.setCurrentVoice`'s
     * scan finds line 0 already full and points past it. Probed: `had=NONE -> SWITCHING`.
     *
     * Ours seeds `currentVoiceId` with the default id, so a `[V:1]` looked like a repeat.
     */
    if (this.voiceSelected && id === this.currentVoiceId && this.voices.has(id)) return
    this.voiceSelected = true
    const voice = this.voiceFor(id)
    voice.explicit = true
    voice.switchedTo()
    this.currentVoiceId = id
    this.lastVoiceId = id
  }

  /**
   * Whether `flush` may drop this builder on the floor. abcjs has no such test — every
   * chunk of the book is a tune — so this only stands in for the chunking ours does
   * inline: a builder holding NOTHING is the gap between two tunes, not a tune.
   *
   * ⚠️ **A `W:` OR A `%%text` IS CONTENT.** The test was `X:`, `T:` and music only, so
   * `W:x` alone rendered 37.56px of empty page where abcjs draws the words and 134.09px,
   * and `%%text hi` alone lost its line outright.
   */
  get isEmpty(): boolean {
    return (
      this.tuneNumber === null &&
      this.titles.length === 0 &&
      Object.keys(this.fieldRanges).length === 0 &&
      this.textAbove.length === 0 &&
      this.textBelow.length === 0 &&
      this.pendingTextBefore.blocks.length === 0 &&
      [...this.voices.values()].every((v) => v.isEmpty)
    )
  }

  /**
   * `%%score` sets the staff layout, and with it the order voices are presented in.
   * Voices it does not mention keep declaration order, appended after the listed ones.
   */
  private orderedVoices(): VoiceBuilder[] {
    const real = (v: VoiceBuilder): boolean => v.explicit || !v.isEmpty
    if (!this.scoreOrder) return [...this.voices.values()].filter(real)
    const listed = this.scoreOrder.filter((id) => this.voices.has(id))
    const seen = new Set(listed)
    return [
      ...listed.map((id) => this.voiceFor(id)),
      ...[...this.voices.entries()].filter(([id]) => !seen.has(id)).map(([, v]) => v),
    ].filter(real)
  }

  /**
   * Staves as they actually exist, after dropping voices the directive names but the tune
   * never defines.
   *
   * `%%score` is written by hand and routinely lists a voice that is not there — a part
   * commented out, a template reused. abcjs warns and carries on; a staff left holding no
   * voices would otherwise render as an empty stave.
   */
  private resolvedStaves(): StaffGroup[] {
    // `V:… merge` with no `%%score` to override it — group by the staff each voice was
    // assigned at declaration. Only when a merge was actually seen: without one abcjs's
    // rule gives every voice its own staff, which is exactly what an empty list already
    // means here, and returning groups for every tune would put this on paths that have
    // no reason to change.
    if (this.staffGroups.length === 0 && this.sawMerge) {
      const byStaff = new Map<number, string[]>()
      for (const [id, staff] of this.staffOfVoice) {
        if (!this.voices.has(id)) continue
        byStaff.set(staff, [...(byStaff.get(staff) ?? []), id])
      }
      return [...byStaff.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, voiceIds]) => ({ voiceIds, brace: null, bracket: null, connectBarLines: null }))
    }
    if (this.staffGroups.length === 0) return []
    const declared = new Set(
      [...this.voices.entries()].filter(([, v]) => v.explicit || !v.isEmpty).map(([id]) => id),
    )
    const kept = this.staffGroups
      .map((g) => ({ ...g, voiceIds: g.voiceIds.filter((id) => declared.has(id)) }))
      .filter((g) => g.voiceIds.length > 0)
    // Voices the directive never mentions keep declaration order, each on its own staff,
    // appended after the listed ones — the same fallback `orderedVoices` uses.
    const listed = new Set(kept.flatMap((g) => g.voiceIds))
    const extra = [...declared]
      .filter((id) => !listed.has(id))
      .map((id) => ({ voiceIds: [id], brace: null, bracket: null, connectBarLines: null }))
    return [...kept, ...extra]
  }

  /** The score, each voice keeping its own source lines — see `alignVoiceLines`. */
  finish(): Score {
    const metadata: ScoreMetadata = {
      tuneNumber: this.tuneNumber,
      titles: this.titles,
      composer: this.composer,
      rhythm: this.rhythm,
      origin: this.origin,
      author: this.author,
      partOrder: this.partOrder,
      book: this.book,
      source: this.source,
      discography: this.discography,
      transcription: this.transcription,
      abcMeta: this.abcMeta,
      notes: this.notes,
      history: this.history,
      unalignedWords: this.unalignedWords,
      group: this.group,
      runningHead: this.runningHead,
      fieldRanges: this.fieldRanges,
      titleRanges: this.titleRanges,
      titleVskips: this.titleVskips,
    }
    return {
      metadata,
      key: this.key,
      clef: this.clef,
      meter: this.meter,
      tempo: resolveBeatUnit(this.tempo, this.meter),
      tempoSourceRange: this.tempoSourceRange,
      tempoInline: this.tempoInline,
      unitNoteLength: this.unitNoteLength,
      ...(this.firstLineKeyClef === null ? {} : { firstLineKeyClef: this.firstLineKeyClef }),
      voices: (() => {
        // **DECLARATION ORDER, STAMPED BEFORE `%%score` REORDERS THEM** — see
        // `Voice.declaredIndex`. `this.voices` is a Map, so its insertion order IS the
        // order the `V:` fields were read in.
        const declared = new Map([...this.voices.keys()].map((id, i) => [id, i]))
        // …**EACH VOICE KEEPING ITS OWN SOURCE LINES** — see `alignVoiceLines`. Done first,
        // so the passes below read the columns abcjs's lines have.
        const finished = alignVoiceMeasures(
          this.orderedVoices().map((v) => {
            // The meter lives on the score, and a voice needs it to pad an empty overlay
            // layer to a full measure's silence.
            v.meterForOverlays = this.meter
            return { ...v.finish(), declaredIndex: declared.get(v.id) ?? 0 }
          }),
        )
        // A trailing number crosses to whichever voice is still on the next line.
        carryDanglingBarNumbers(finished)
        /**
         * **`%%barsperstaff N` FORCES A LINE BREAK EVERY N BARS**, and it is a PARSE-time
         * rewrite rather than a layout one: `cleanUp` runs `while (wrapMusicLines(lines,
         * barsperstaff))` until nothing more splits, and each pass pushes everything after
         * the Nth barline of a line onto the next (`tune-builder.js:63-68`, `:794-833`).
         *
         * Our model says the same thing with `Measure.startsSystem`, so the rewrite is a
         * count: every N measures from the start of a line, the next one opens a line. It
         * only ever SPLITS — a line the source already broke shorter stays short, which is
         * what abcjs's repeated pass does too.
         */
        if (this.barsPerStaff !== null && this.barsPerStaff > 0) {
          const per = this.barsPerStaff
          for (const v of finished) {
            let bars = 0
            const measures = v.measures.map((m, i) => {
              if (i === 0 || m.startsSystem === true) bars = 0
              bars += 1
              if (bars > per && m.startsSystem !== true) {
                bars = 1
                // …**AND THE LINE IT OPENS REPRINTS THE METER**, because abcjs's copy of
                // the line carries `staff.meter` — see `Measure.wrappedLine`.
                return { ...m, startsSystem: true, wrappedLine: true as const }
              }
              return m
            })
            ;(v as { measures: readonly Measure[] }).measures = measures
          }
        }
        return finished
      })(),
      staves: this.resolvedStaves(),
      staffSep: this.staffSep,
      musicSpace: this.musicSpace,
      measurements: this.measurements,
      ...(Object.keys(this.measuredPoints).length === 0 ? {} : { measuredPoints: this.measuredPoints }),
      ...(this.papersize === null ? {} : { papersize: this.papersize }),
      ...(Object.keys(this.recordedDirectives).length === 0 ? {} : { recordedDirectives: this.recordedDirectives }),
      ...(this.landscape ? { landscape: true } : {}),
      titleLeft: this.titleLeft,
      bagpipes: this.bagpipes,
      flatBeams: this.flatBeams,
      graceSlurs: this.graceSlurs,
      newPage: this.newPage,
      newPageAt: this.newPageAt,
      ...(this.newPageVskip === null ? {} : { newPageVskip: this.newPageVskip }),
      partsBox: this.partsBox,
      jazzChords: this.jazzChords,
      keywarn: this.keywarn,
      ...(this.barNumbersDirective === true ? { barNumbersDirective: true as const } : {}),
      percMap: this.percMap,
      drumMap: this.drumMap,
      midi: this.midi,
      formattingOrder: this.formattingOrder,
      stretchLast: this.stretchLast,
      staffNoNote: this.staffNoNote,
      staffWidth: this.staffWidth,
      scale: this.scale,
      maxStaves: this.maxStaves,
      sysStaffSep: this.sysStaffSep,
      textAbove: this.textAbove,
      unreadable: this.unreadable,
      // …AND THE BLOCKS STILL WAITING FOR A SYSTEM THAT NEVER CAME. A mid-tune `T:` or
      // `%%text` moves to `pendingTextBefore` at the next system start; when the tune ends
      // before one, it sat there and was DRAWN NOWHERE. `visual-mouse-click-01`'s
      // `T:Inserted subtitle` vanished outright, and so did 23.175px of page.
      textBelow: [...this.textBelow, ...this.pendingTextBefore.blocks],
      fonts: this.fonts,
      headerFonts: this.headerFonts ?? this.fonts,
      sourceStartOffset: this.sourceStartOffset,
      keySourceRange: this.keySourceRange,
      meterSourceRange: this.meterSourceRange,
    }
  }
}

// ─── Parser ──────────────────────────────────────────────────────────────────

class Parser {
  private readonly scores: Score[] = []
  private readonly diagnostics: Diagnostic[] = []
  private builder: ScoreBuilder | null = null
  /**
   * **`%%beginps` … `%%endps` — abcjs SWALLOWS THE BLOCK AND WARNS ONCE.** Its arm reads
   * `line = tokenizer.nextLine(); while (line && line.indexOf('%%endps') !== 0)
   * { tokenizer.nextLine(); }` then `warn("Postscript ignored", str, 0)`
   * (`abc_parse_directive.js:969-975`), so the whole block is consumed and ONE warning is
   * raised — at the line the tokenizer stopped on, which is the `%%endps` line, column 0,
   * pointing into the text `beginps`.
   *
   * ⚠️ **AND THE LOOP NEVER REASSIGNS `line`, so a NON-EMPTY block never returns.** That is
   * a declared divergence (`ABCJS-DIFFERENCES.md`) — we decline to reproduce a hang, and a
   * host handing user-supplied ABC to a parser that can be made to spin forever has a
   * denial of service rather than a rendering difference. We consume the body and warn the
   * same once, which is what abcjs would do if its `line` were reassigned.
   */
  private inPsBlock = false
  private inTextBlock = false
  /** Lines gathered since `%%begintext`, closed into one block by `%%endtext`. */
  private textBlock: string[] = []
  private lastFieldLetter: string | null = null
  /** A `w:`/`+:` line ended in `\`, so the lyric is not finished. See the handler. */
  private lyricContinues = false

  constructor(
    private readonly src: string,
    private readonly mode: CompatibilityMode = defaultMode,
    /** Where abcjs's book split starts a tune — see `normalizeBook`. */
    private readonly chunkStarts: ReadonlySet<number> = new Set([0]),
    /** Where abcjs's book split cut a tune at a whitespace-only line — see `normalizeBook`. */
    private readonly blankCuts: ReadonlySet<number> = new Set(),
  ) {}

  parse(): ParseResult {
    /**
     * **THE BOOK IS STRIPPED BEFORE IT IS CUT INTO TUNES** — `book = strip(book)`, and the
     * leading whitespace is COUNTED rather than lost, so every offset still indexes the
     * source the host handed in (`abc_parse_book.js:9-16`). That is why a book opening with
     * blank lines is not a book whose first chunk ends immediately: there is no chunk
     * before the strip. Ours read those newlines as a chunk terminator and skipped the
     * whole file, and an INDENTED `X:1` was never a tune start at all.
     */
    let lineStart = /^\s*/.exec(this.src)?.[0].length ?? 0
    /**
     * **AND WHAT IS ABOVE THE FIRST `X:` IS NOT PARSED AT ALL — ONLY ITS `%%` LINES ARE.**
     * abcjs shifts that chunk off the book and keeps the directive lines alone, prepending
     * them to every tune (`abc_parse_book.js:22-31`); everything else up there is gone
     * before a parser ever sees it. Ours READ those lines and kept their warnings, so
     * `\first` above an `X:1` — a latex line abcjs does not even blank, because the blanking
     * needs a preceding newline — warned three times on a tune abcjs renders silently.
     *
     * One chunk means no leading chunk: an `X:`-less book is the tune, whatever it holds.
     */
    this.leadingEnd = this.src.startsWith('X:', lineStart)
      ? 0
      : Math.min(...[...this.chunkStarts].filter((c) => c > lineStart), Number.POSITIVE_INFINITY)
    if (!Number.isFinite(this.leadingEnd)) this.leadingEnd = 0
    while (lineStart <= this.src.length) {
      let lineEnd = this.src.indexOf('\n', lineStart)
      if (lineEnd === -1) lineEnd = this.src.length
      this.processLine(lineStart, lineEnd)
      if (lineEnd === this.src.length) break
      lineStart = lineEnd + 1
    }
    this.flush()

    /**
     * **AN EMPTY TUNE IS STILL A TUNE.** abcjs's splitter always hands the parser at least
     * one string — `numberOfTunes('')` is 1 (`abc_tunebook.js:26-33`) and `parseOnly`
     * builds one slot per counted tune — so `renderAbc(div, '')[0]` is a tune object with
     * `lines: []` and a page 37.56px tall. Ours dropped the empty builder on the floor and
     * handed back nothing, which is `undefined` where a host reads `[0]`.
     */
    if (this.scores.length === 0) {
      this.scores.push(this.ensureScore(0).finish())
      this.builder = null
    }

    const errors = this.diagnostics.filter((d) => d.severity === 'error')
    if (errors.length > 0) {
      return { ok: false, errors, scores: this.scores, diagnostics: this.diagnostics }
    }
    return { ok: true, scores: this.scores, diagnostics: this.diagnostics }
  }

  private warnAt(token: Token, code: string, message: string): void {
    this.warn(code, message, sourceRange(token.start, token.start + token.length))
  }

  private warn(
    code: string,
    message: string,
    range: SourceRange | null,
    /** Where inside `range` the caret goes, when the text cannot say — see `Diagnostic`. */
    column?: number,
  ): void {
    if (this.replaying) return
    this.diagnostics.push({
      code,
      severity: 'warning',
      message,
      range,
      ...(column === undefined ? {} : { column }),
    })
  }

  private info(code: string, message: string, range: SourceRange | null): void {
    if (this.replaying) return
    this.diagnostics.push({ code, severity: 'info', message, range })
  }

  private flush(): void {
    if (this.builder && !this.builder.isEmpty) {
      // **`%%visualTranspose` IS APPLIED TO THE FINISHED SCORE**, not woven through the
      // parse. abcjs transposes as it reads, but its `accidentalChange` is written against
      // the ORIGINAL and TARGET key signatures explicitly rather than against running
      // state, so the two are the same transform in different places — and this one cannot
      // leak into a tune that did not ask for it.
      // **THE HOST'S `visualTranspose` AND THE DIRECTIVE ARE THE SAME KNOB** — abcjs sets
      // `multilineVars.globalTranspose` from either (`abc_parse.js:529-536`,
      // `abc_parse_directive.js:1206-1212`), and its own test helper checks that by
      // writing the directive into the string. The directive wins where both are given,
      // because it is read later.
      const steps = this.builder.visualTranspose || HOST_TRANSPOSE
      this.scores.push(visualTranspose(this.builder.finish(), steps))
    }
    this.builder = null
  }

  /** One `FreeText` for the whole `%%begintext` block, above the music or below it. */
  private closeTextBlock(at: number): void {
    if (this.textBlock.length === 0) return
    const builder = this.ensureScore(at)
    const target = builder.voice.isEmpty ? builder.textAbove : builder.textBelow
    /**
     * **abcjs MEASURES THE BLOCK FROM ITS `%%endtext` LINE AND ADDS ITS OWN TEXT'S
     * LENGTH**, not the source's — `endChar: iChar + textBlock.length + 7`
     * (`abc_parse_directive.js:964`), where the `+ 7` is `"%%text "` and the end is a
     * LENGTH rather than an offset into the source.
     *
     * ⚠️ **AND `iChar` IS THE CLOSING LINE'S, NOT THE OPENING ONE'S.** The note here said
     * "still the opening directive's" — `tokenizer.nextLine()` advances it once per line
     * the block swallows, so by the time `addText` runs it points at `%%endtext`. abcjs's
     * own answer for `visual-misc-09` is 57…65 where the `%%begintext` line starts at 42.
     */
    target.push({
      lines: this.textBlock,
      align: 'left',
      fromBlock: true,
      ...this.takeBlockVskip(),
      sourceRange: sourceRange(
        at,
        at + this.textBlock.reduce((n, l) => n + l.length + 1, 0) + 7,
      ),
    })
    this.textBlock = []
  }

  /**
   * **THE LEADING CHUNK'S `%%` LINES, REPLAYED AT THE HEAD OF EVERY TUNE.** abcjs keeps
   * them as TEXT and prepends them to each tune's string (`abc_parse_book.js:22-37`), so
   * they are parsed again, in full, by every tune — a `%%text` or `%%center` up there is a
   * line in each tune, not a setting. This used to be a FORMATTING SNAPSHOT of the leading
   * chunk, which carried `%%stretchlast` and lost every directive that makes content:
   * `%%text hi` above `X:1` drew nothing, 95px and a whole row short.
   *
   * `[start, end]` in the source, each a whole line.
   */
  private readonly headerLines: (readonly [number, number])[] = []
  /** Set while `headerLines` replays: its warnings were raised once, on the first read. */
  private replaying = false

  private ensureScore(at: number): ScoreBuilder {
    if (!this.builder) {
      this.builder = new ScoreBuilder(at)
      if (this.leadingEnd > 0 && at >= this.leadingEnd) this.replayHeader(at)
    }
    return this.builder
  }

  /**
   * Replays `headerLines` into the tune opening at `at`.
   *
   * ⚠️ **AND THEY ARE REPORTED WHERE abcjs'S STRING PUTS THEM, NOT WHERE THEY WERE WRITTEN.**
   * The tune is parsed from `startPos - header.length` (`abc_tunebook.js:84`), so its own
   * lines keep their offsets and the prepended ones take the `header.length` characters
   * BEFORE the tune — packed end to end, whatever stood between them in the source.
   */
  private replayHeader(at: number): void {
    if (this.replaying) return
    const builder = this.builder as ScoreBuilder
    this.replaying = true
    let written = at - this.headerLines.reduce((n, [s, e]) => n + (e - s) + 1, 0)
    for (const [start, end] of this.headerLines) {
      const above = builder.textAbove.length
      const below = builder.textBelow.length
      this.processLine(start, end)
      const shift = written - start
      const move = (blocks: FreeTextBlock[], from: number): void => {
        for (let i = from; i < blocks.length; i += 1) {
          const b = blocks[i] as FreeTextBlock
          if (b.sourceRange)
            blocks[i] = {
              ...b,
              sourceRange: sourceRange(b.sourceRange.start + shift, b.sourceRange.end + shift),
            }
        }
      }
      move(builder.textAbove, above)
      move(builder.textBelow, below)
      written += end - start + 1
    }
    this.replaying = false
  }

  /** Set by an empty line: everything up to the next `X:` is not this book's. See below. */
  private skippingChunk = false
  /** End of the book's leading chunk, whose non-`%%` lines are not parsed. See `parse`. */
  private leadingEnd = 0

  private processLine(start: number, endIn: number): void {
    let end = endIn
    let line = this.src.slice(start, end).replace(/\r$/, '')

    if (this.skippingChunk) {
      if (!/^X:/.test(line) || !this.chunkStarts.has(start)) return
      this.skippingChunk = false
    }
    if (start < this.leadingEnd) {
      if (!line.startsWith('%%')) return
      if (!this.replaying) this.headerLines.push([start, end])
    }

    // A `%%begintext` block runs to `%%endtext`. Its content lines carry no `%%` prefix,
    // so they must be claimed here — otherwise ordinary English prose parses as music and
    // every a-g in it becomes a note. Checked before the blank-line flush: a blank line
    // inside the block is part of the text, not the end of the tune.
    //
    // The WHOLE block is ONE `FreeText`, however many lines it holds — abcjs draws it as a
    // single `<text>` with a `tspan` per line and reserves one multi-line height for it.
    if (this.inPsBlock) {
      // An `X:` closes it too, for the same reason `%%begintext` needs that arm: an
      // unterminated block must not swallow every remaining tune in the file.
      const closed = line.startsWith('%%endps')
      if (closed || /^X:/.test(line)) {
        this.inPsBlock = false
        // The range is THIS line's, because abcjs's warning carries the line number the
        // tokenizer stopped on rather than the one the directive was written on.
        this.warn('postscript-ignored', 'Postscript ignored', sourceRange(start, end))
        if (closed) return
      } else return
    }
    if (line.startsWith('%%beginps')) {
      this.inPsBlock = true
      return
    }
    if (this.inTextBlock) {
      if (line.startsWith('%%endtext')) {
        this.inTextBlock = false
        this.closeTextBlock(start)
        return
      }
      // An `X:` ends the block regardless: without this an unterminated `%%begintext`
      // swallowed every remaining tune in the file.
      if (!/^X:/.test(line)) {
        // A content line may or may not repeat the `%%`; abcjs accepts both.
        this.textBlock.push(decodeTextString(line.replace(/^%%\s?/, '').trim()))
        return
      }
      this.inTextBlock = false
      this.closeTextBlock(start)
      this.warn(
        'unterminated-text-block',
        '%%begintext was not closed by %%endtext',
        sourceRange(start, end),
      )
    }
    if (line.startsWith('%%begintext')) {
      this.inTextBlock = true
      this.textBlock = []
      return
    }

    /**
     * **A BLANK LINE DOES NOT START A NEW TUNE — IT ENDS THE CHUNK, AND THE REST OF THE
     * CHUNK IS THROWN AWAY.** abcjs cuts the book on `"\nX:"` and nothing else
     * (`abc_parse_book.js:12-33`), then walks ONE chunk with `while (line)`
     * (`abc_parse.js:548-563`) — so the first EMPTY line falls out of the loop and every
     * line after it in that chunk is never parsed. `X:1 / CDEF| / <blank> / GABc|` is ONE
     * tune of ONE line for abcjs; ours made a SECOND TUNE of `GABc|`, so
     * `renderAbc([d1, d2], abc)` wrote a staff into `d2` that abcjs leaves empty and
     * returned 2 where our own `numberOfTunes` says 1.
     *
     * ⚠️ **AND SINCE abcjs 6.7.3 A WHITESPACE-ONLY LINE ENDS IT TOO — BUT ONLY ON A `\n`.**
     * The book splitter now cuts at `/\n[ \t]*\n/` (`abc_parse_book.js:37`), RAW, so
     * `"  \n"` ends the tune; `"  \r\n"` does not match, reaches the walk as `"  "`, which
     * is TRUTHY, and `parseLine` strips it to nothing (`abc_parse.js:413-414`) — so on a CRLF
     * file a space-only line still joins two music lines into one tune. `blankCuts` holds
     * the cuts the raw text made; see `normalizeBook`.
     */
    if (line === '' || this.blankCuts.has(start)) {
      this.skippingChunk = true
      return
    }
    if (line.trim() === '') return
    if (line.startsWith('%%')) {
      // LEADING WHITESPACE IS NOT PART OF THE NAME. abcjs tokenizes the line and takes the
      // first WORD as the command (`abc_parse_directive.js:44-49`), so `%% barnumbers 1`
      // is the same directive as `%%barnumbers 1` — and `visual-tablature-04` writes it
      // the first way. Trailing space is left alone: `%%text` can end in one meaningfully.
      this.applyDirective(line.slice(2).replace(/^\s+/, ''), start, end)
      return
    }
    if (line.startsWith('%')) return // comment

    /**
     * A `%` ENDS THE LINE, wherever it is — and abcjs does it before anything else looks.
     *
     *     var i = line.indexOf('%');
     *     if (i >= 0) line = line.substring(0, i);
     *     line = line.replace(/\s+$/, '');
     *
     * (`abc_parse.js:408-411`, after the `%%` test and before every field and music
     * handler; `abc_parse_music.js:141` repeats the guard as a belt.) Unconditional: no
     * escape, no quoting awareness, so `T:100\% Amazing` really does become `T:100` and
     * `C2 "Play 100\% awesomely"G4 E2 C2|` really does become one note. That is abcjs
     * 6.6.3's answer, measured — its own SVG draws a single notehead — and ABC 2.1's `\%`
     * escape is simply not implemented there.
     *
     * WE DID NOT TRUNCATE AT ALL, and it took a fixture with a trailing comment to show it:
     * `C2 G4| % comment` parsed the `c` and the `e` of "comment" as two more notes. Nothing
     * in either corpus had one — `ragtime-nightingale` writes `| %4` on every line and got
     * away with it only because a digit is not a note letter.
     *
     * ponytail: non-strict stops at the first UNESCAPED `%` but does not yet UNESCAPE the
     * `\%` it keeps. Fixing that means rewriting the text after every field and music
     * handler has taken its source offsets, which is a bigger change than the one this
     * corrects.
     *
     * ⚠️ **AND THE SYMPTOM THE MARKER NAMED IS WRONG — MEASURED 2026-09-12.** It said
     * `abcjs-extended` "prints the backslash". It does not: `T:100\% done` renders as
     * `100​％ done` — a ZERO-WIDTH SPACE and a FULLWIDTH percent — in BOTH modes, and
     * **abcjs renders exactly the same thing**, so there is no divergence to fix on that
     * shape. A bare `T:100% done` truncates to `100` in both, and `CDEF| \% kept` parses
     * the same note count in both.
     *
     * ⚠️ **THE CONTROL IS STILL MUTE, THOUGH**: replacing this line with a plain
     * `line.indexOf('%')` changes none of the three, because a `T:` goes through the FIELD
     * handler and the escape is resolved in the text-escape table, not here. So the shape
     * that would exercise THIS line has not been found — do not read the agreement above as
     * covering it.
     */
    const comment = isStrict(this.mode) ? line.indexOf('%') : line.search(/(?<!\\)%/)
    if (comment >= 0) {
      // THE END OFFSET MOVES WITH THE TEXT. `scanMusic` takes OFFSETS and re-lexes from the
      // source, so truncating only the local string left the music path reading the comment
      // anyway — the control still parsed `% comment` as two notes.
      end = start + comment
      line = line.slice(0, comment)
    }
    // **AND THE TRAILING-WHITESPACE STRIP IS UNCONDITIONAL** — `line.replace(/\s+$/, '')`
    // is its own statement after the comment cut, not part of that branch
    // (`abc_parse.js:408-411`). We ran it only when a `%` was found, so a field line
    // written with a trailing space carried it in its span: `T:20. Subtitles, The ` gave
    // `metaTextInfo.title` 4…25 where abcjs gives 4…24. It is the same `end` every field
    // and every music element takes its offsets from.
    const trimmed = line.replace(/\s+$/, '')
    end -= line.length - trimmed.length
    line = trimmed
    if (line.length === 0) return

    // A `w:` line ending in `\` continues onto a later line, and what counts as "later"
    // is where abcjs and ABC 2.1 part company. MEASURED against abcjs 6.6.3 on Gonzato
    // §4.1.4, not assumed:
    //
    //   abcjs   swallows the VERY NEXT line whatever it is, strips its `X:` prefix and
    //           reads the rest as syllables — so `I: vocalfont Times-Bold 16` lands under
    //           the noteheads as "vocalfont", "Times", "Bold", "16". (`Times-Bold` is two
    //           syllables because `-` splits a word across notes.) It then drops the `+:`
    //           continuations entirely, because it does not implement `+:` at all and
    //           lexes those lines as MUSIC: 10 phantom notes, 4 of 16 syllables.
    //
    //   ABC 2.1 an interposed `%%` or `I:` line is FORMATTING, not lyric text. The lyric
    //           resumes at the next `+:`, giving all 16 syllables.
    //
    // Strict reproduces the first because reproducing abcjs is its job; every other mode
    // implements the second. Both are pinned by name in the lyric-continuation tests.
    if (this.lyricContinues) {
      if (isStrict(this.mode)) {
        // Whatever this line is, it is lyric now. Strip a field prefix if it has one.
        this.continueLyric(line.replace(/^[A-Za-z+]:/, ''), start, end)
        return
      }
      // `%%` was handled above and left `lyricContinues` set, which is the whole point:
      // formatting interposed in a continuation is transparent to it. `I:` is the same
      // directive spelled differently (ABC 2.1 §11.4) and is handled below.
      if (line.startsWith('+:')) {
        this.continueLyric(line.slice(2), start, end)
        return
      }
      if (!/^I:/.test(line)) this.lyricContinues = false
    }

    if (/^[A-Za-z]:/.test(line) && !isMusicLine(line, this.mode)) {
      // `I: <directive>` IS `%%<directive>` (ABC 2.1 §11.4) — mid-tune included, and
      // inside a lyric continuation included. abcjs does not implement this: it has no
      // `I:` case at all, which is why the field's text ends up sung. Strict keeps that
      // by falling through to the no-op below; every other mode routes it to the same
      // handler `%%` uses.
      //
      // Deliberately does NOT touch `lastFieldLetter`. It used to, by falling into the
      // generic dispatch, and that alone broke the `+:` chain after it: `I` is not a
      // continuable field, so the next `+:` stopped continuing the `w:` and fell through
      // to scanMusic as music. That was the leak, before any font question.
      if (!isStrict(this.mode) && line[0] === 'I') {
        this.applyDirective(line.slice(2).trim(), start, end)
        return
      }
      this.lastFieldLetter = line[0] as string
      this.applyField(this.lastFieldLetter, line.slice(2), start, end)
      return
    }
    // `+:` continues the previous field over another line. Restricted to text-bearing
    // fields: replaying it into K:/M:/L:/V: re-parsed prose as a field value and injected
    // a phantom mid-tune key change.
    // MODE-GATED. abcjs does not implement `+:` at all: it falls through and parses the
    // continuation line as MUSIC, so the prose of a copyright notice becomes noteheads
    // on the staff. `frere-jacques` is the fixture — 13 of abcjs's 45 "notes" there are
    // the words of "+:belongs to their respective owners". Strict mode reproduces that;
    // every other mode reads `+:` as ABC 2.1 defines it.
    if (
      !isStrict(this.mode) &&
      line.startsWith('+:') &&
      this.lastFieldLetter &&
      CONTINUABLE_FIELDS.includes(this.lastFieldLetter)
    ) {
      this.applyField(this.lastFieldLetter, line.slice(2), start, end)
      return
    }
    // A `\` AT THE END OF A MUSIC LINE JOINS IT TO THE NEXT — one printed system from two
    // source lines. abcjs marks it in preprocessing, `/\\([ \t]*)(%.*)*\n/` becoming
    // `\` + `\x12` (`abc_parse.js:511-515`), and then declines to open a line at all when
    // the PREVIOUS one carried the marker: `if (!hasBeginMusic() || (delayStartNewLine &&
    // !this.lineContinuation)) this.startNewLine()` (`abc_parse_music.js:154`), with
    // `lineContinuation` set from the line just finished (`:585`).
    //
    // We lexed `\` as whitespace and dropped the meaning, so every continued line opened a
    // system of its own — `visual-parsing-09` came out as three where abcjs draws one.
    //
    // Nothing of `beginMusicLine` runs on a continuation: the measure carries across, and
    // `lineNoteStart` must stay where the LOGICAL line began so a `w:` under it still
    // lines up with the first note of the pair.
    const continued = this.lineContinued || this.continueAll
    this.lineContinued = /\\[ \t]*(%.*)?$/.test(line)
    // FREE TEXT ONLY TRAILS IF NOTHING FOLLOWS IT. abcjs's justification rule is per
    // LINE — a music line is justified unless it is the LAST line — and a `%%begintext`
    // sitting BETWEEN two music lines makes the first one non-last while leaving the
    // second last. Measured on `S2-fields`'s BeginText tune: abcjs's first staff spans
    // the full 350 and its second stops at 211.
    //
    // Marking any post-music block as trailing justified the wrong line. So a block that
    // turns out to have music after it is dropped: mid-tune free text is still not drawn
    // (the `ponytail:` on `textBelow` says why), and it must not change the last line
    // either.
    // A BLOCK WITH MUSIC AFTER IT IS A LINE OF ITS OWN. abcjs builds one `nonMusic` line
    // per `%%text` / `%%center` / mid-tune `T:` and draws it between the two staff groups
    // (`engraver-controller.js:229-247`), so everything below it moves down. It moves to
    // the SYSTEM that follows, and only what is left when the tune ends stays `textBelow`.
    if (this.builder && this.builder.textBelow.length > 0) {
      this.builder.pendingTextBefore.blocks.push(...this.builder.textBelow)
      this.builder.textBelow = []
    }
    this.scanMusic(start, end, continued)
  }

  /**
   * A `%%directive` body, with the `%%` already stripped.
   *
   * Shared with `I:`, which ABC 2.1 §11.4 defines as the same thing spelled differently.
   * Extracted for that reason — the two must not drift apart, which they would as soon
   * as one of them grew a case the other did not.
   */
  private applyDirective(body: string, start: number, end: number): void {
    // `%%score [(S A) | (T B)]` / `%%staves` — grouping punctuation is layout; the bare
    // words are voice ids, and their order is the order voices are presented in.
    const scoreDirective = /^(score|staves)\s+(.*)$/.exec(body)
    if (scoreDirective?.[2]) {
      const builder = this.ensureScore(start)
      /**
       * …**AND ITS MISMATCHED BRACKETS WARN, AT THEIR OFFSET WITHIN THE DIRECTIVE BODY** —
       * abcjs's `warn(msg, str, t.start)` where `str` is the body without the `%%`, so the
       * column counts from `score` and not from the argument. See `parseStaffGroups`.
       */
      const argsAt = body.length - scoreDirective[2].length
      const groups = parseStaffGroups(
        scoreDirective[2],
        scoreDirective[1] as 'score' | 'staves',
        (message, at) => {
          this.warn('score-bracket', message, sourceRange(start, end), argsAt + at)
        },
      )
      builder.staffGroups = groups
      // Voice ORDER falls out of the grouping: staves top to bottom, voices within each.
      builder.scoreOrder = groups.flatMap((g) => g.voiceIds)
      return
    }
    // `%%vocalfont Times-Bold 16` — the font for lyric lines parsed AFTER it. Held on the
    // builder rather than applied to notes: the notes are already parsed by the time a
    // `w:` line below them is read, so a note-level stamp cannot carry this. It is
    // captured per SYLLABLE at the moment its line is parsed. See `parseLyricSyllables`.
    // `%%gchordfont` — the chord-symbol font, and a CHANGING one: abcjs routes it through
    // `getChangingFont` (`abc_parse_directive.js:1019-1029`) so a later occurrence applies
    // from there on rather than to the whole tune. `visual-tablature-17` sets it four
    // times between music lines and each staff takes the size above it.
    //
    // EVERY font goes through the same door — abcjs's does too: `getFontAndAttr.calc`
    // reads `formatting[type]` and nothing in the engraver knows a size any other way.
    // `barlabelfont` / `barnumberfont` / `barnumfont` are aliases of `measurefont`
    // (`abc_parse_directive.js:1039-1042`).
    // `%%setfont-N <face> <size> [weight] [style]`, N from 1 to 9 — the numbered fonts a
    // header field switches into with `$N`. abcjs requires at least four tokens and reads
    // the number as `-` followed by a digit (`abc_parse_directive.js:992-1006`).
    const setfont = /^setfont-([1-9])\s+(.*)$/.exec(body)
    if (setfont?.[1] !== undefined && setfont[2] !== undefined) {
      const builder = this.ensureScore(start)
      // No default to inherit: a `%%setfont` states its own size, and `parseFontSpec`
      // returning the fallback would silently give it the title's.
      builder.setfont[Number(setfont[1])] = parseFontSpec(setfont[2], 0, undefined, isStrict(this.mode))
      return
    }
    const fontDirective = /^(\w+font)\s+(.*)$/.exec(body)
    if (fontDirective?.[1] && fontDirective[2]) {
      const alias = fontDirective[1]
      const type = (FONT_ALIASES[alias] ?? alias) as AbcFontType
      if (type in ABC_FONT_DEFAULT_PT) {
        const builder = this.ensureScore(start)
        // `box` IS NOT LEGAL ON EVERY FONT. abcjs allows it on eleven types and rejects it
        // on the rest — `fontTypeCanHaveBox` (`abc_parse_directive.js:60`), which has no
        // `vocalfont`, `tempofont`, `repeatfont`, `tripletfont` or `wordsfont` in it. So
        // `%%vocalfont sans-serif 11 box` is a font with NO box, and honouring the word
        // gave `visual-options-01-fonts` a lyric lane four paddings too tall the moment
        // strict started realizing the directive at all.
        // What a directive leaves out comes from the font IN FORCE, not the default —
        // `getFontParameter`'s `currentSetting` (`abc_parse_directive.js:159-172, 282-296`).
        const current = builder.fonts[type] ?? DEFAULT_CHANGING_FONTS[type]
        const font = boxable(type)
          ? parseFontSpec(fontDirective[2], ABC_FONT_DEFAULT_PT[type], current, isStrict(this.mode))
          : { ...parseFontSpec(fontDirective[2], ABC_FONT_DEFAULT_PT[type], current, isStrict(this.mode)), box: false }
        /**
         * …**AND abcjs SAYS SO OUT LOUD**: `warn("This font style doesn't support \"box\"",
         * str, position)` where `str` is the directive's BODY and `position` is 0
         * (`abc_parse_directive.js:230-234`, `:262-266`) — so the warning underlines the
         * font's own first letter, not the word `box`. Measured on `visual-options-01-fonts`,
         * which trips it seven times.
         */
        if (!boxable(type) && /(^|\s)box(\s|$)/.test(fontDirective[2]))
          this.warn(
            'font-box-unsupported',
            `${type} does not support box`,
            // The BODY's own start: it runs to the end of the directive, so `end` less
            // its length is where it begins — `%%` and any space after it excluded.
            sourceRange(end - fontDirective[0].length, end),
          )
        builder.fonts[type] = font
        /**
         * …**AND A CHANGE MADE AFTER THE LINE OPENED IS CARRIED BY THE ELEMENTS.**
         * `addFormattingOptions` reads `multilineVars.<font>` — the RUNNING value — at the
         * moment each element is appended (`abc_parse.js:120-138`), so `C D [I:vocalfont
         * …] E F` stamps `fonts` on `E` and `F` and not on `C` and `D`. The line-level
         * delta cannot say that: a `%%` directive owns a line, so it was the only shape
         * either corpus had, and the projection carried a `ponytail:` predicting exactly
         * this. See `MusicEvent.runningFonts`.
         */
        if (builder.lineOpen) builder.midLineFonts = { ...builder.fonts }
        // The two that are also stamped PER ELEMENT, because they can change mid-tune and
        // a fixture does change them between music lines.
        if (type === 'gchordfont') builder.chordFont = font
        if (type === 'vocalfont') builder.vocalFont = font
        // `%%partsbox` and `%%partsfont … box` ARE THE SAME FLAG — the former is written
        // `multilineVars.partsfont.box = multilineVars.partsBox`
        // (`abc_parse_directive.js:924`). So the existing `partsBox` plumbing serves both.
        if (type === 'partsfont' && font.box === true) builder.partsBox = true
        return
      }
    }
    // `%%center <text>` — one line of centred free text. abcjs builds it as a `FreeText`
    // with `anchor: 'middle'` at `width / 2` (`write/creation/elements/free-text.js`),
    // where `width` is the STAFF width — so it centres on 335 where the title, which
    // centres on the paper, sits at 350.
    /**
     * **`%%voicecolor <colour>` — EVERY MARK THE CURRENT VOICE MAKES.**
     *
     * `multilineVars.currentVoice.color = voiceColor.token` (`abc_parse_directive.js:863-870`),
     * and `drawVoice` swaps `renderer.foregroundColor` for the whole voice
     * (`draw/voice.js:14-16`) — so its notes, bars, beams, ties, endings AND its
     * `staff-extra` clef and key all come out in it, while the staff LINES do not: they are
     * `printStaff`'s and are drawn before the swap.
     *
     * The token is taken raw and never validated — see `Voice.color`.
     *
     * abcjs appends a `color` ELEMENT to the voice stream (`Measure.colorChange` since
     * 2026-09-24, which is what `tune.lines` reads), so a second
     * `%%voicecolor` mid-tune repaints from there on and `drawVoice` colours the whole LINE
     * it lands in, retroactively. We hold ONE colour per voice.
     * ✅ **MEASURED 2026-09-09 AND THE PREDICTION HELD** — a second `%%voicecolor` between
     * two music lines paints BOTH of them in the new colour in abcjs as well, so one
     * colour per voice is that behaviour and not an approximation of it.
     *
     * ⚠️ **AND THE SAME CONTROL FOUND THE VOICE IT APPLIES TO WAS WRONG.** It is
     * `multilineVars.currentVoice` — the last `V:` FIELD, header declaration included —
     * and abcjs does nothing at all when no `V:` has been written, which is most tunes.
     * We coloured the voice music was landing in, so `%%voicecolor red` with no `V:`
     * painted a whole tune abcjs leaves black, and a colour written after a `V:1` / `V:2`
     * pair painted voice 1 where abcjs paints voice 2. See `declaredVoiceId`.
     */
    // `%%continueall` — `multilineVars.continueall = true`, whatever follows the word, `0`
    // included (`abc_parse_directive.js:966-968`). It was never read: the flag existed and
    // the directive warned "Unknown", so every line opened a system of its own.
    if (/^continueall(\s|$)/.test(body)) {
      this.continueAll = true
      return
    }
    const voiceColor = /^voicecolor\s+(\S+)\s*$/.exec(body)
    if (voiceColor?.[1] !== undefined) {
      const builder = this.ensureScore(start)
      if (builder.declaredVoiceId !== null) {
        const voice = builder.voiceFor(builder.declaredVoiceId)
        voice.color = voiceColor[1]
        // Before the music it is the head's colour; after, an element of the stream, which
        // `appendElement` puts on the voice music is LANDING in.
        if (this.musicHasBegun(builder)) builder.voice.addColorChange(voiceColor[1], start)
        else voice.headColor = voiceColor[1]
      }
      return
    }
    /**
     * **`%%voicescale <float>` — THE SAME DIRECTIVE AS `V:… scale=`, WRITTEN AS A LINE.**
     *
     * `multilineVars.currentVoice.scale = voiceScale.floatt` (`abc_parse_directive.js:854-862`)
     * — the arm directly above `voicecolor`'s and guarded the same way, so it applies to
     * the last `V:` FIELD and does nothing at all when no `V:` has been written. Same
     * `Voice.scale` the `V:` modifier sets, so nothing downstream is new.
     *
     * ⚠️ **MEASURED 2026-09-09 (`scripts/zzledger.mjs`): it was UNIMPLEMENTED AND WARNED.**
     * `%%voicescale 1.5` after a `V:1` renders 96.81px tall in abcjs and rendered 94.79
     * here, and both spellings raised `Unknown directive` — a warning abcjs does not,
     * which the warnings gate cannot see because no corpus tune writes one.
     *
     * abcjs REQUIRES a number and says so: "voicescale requires one float as a parameter".
     */
    const voiceScaleDirective = /^voicescale(?:\s+(\S+))?\s*$/.exec(body)
    if (voiceScaleDirective !== null) {
      const raw = voiceScaleDirective[1]
      const value = raw === undefined ? Number.NaN : Number(raw)
      if (!Number.isFinite(value)) {
        this.warn(
          'directive-parameter',
          'voicescale requires one float as a parameter',
          sourceRange(start, end),
        )
        return
      }
      const builder = this.ensureScore(start)
      if (builder.declaredVoiceId !== null)
        builder.voiceFor(builder.declaredVoiceId).setVoiceScale(value)
      return
    }
    // ⚠️ **`\s+` MADE A BARE `%%center` UNKNOWN.** abcjs's switch matches on the COMMAND
    // alone and hands `restOfString` on whatever it is, so `%%center` with nothing after it
    // is a centred EMPTY line and warns nothing at all. Ours fell through to
    // `Unknown directive: center`, which is the only warning in either corpus that abcjs
    // does not raise.
    const centred = /^center(?:\s+(.*))?$/.exec(body)
    if (centred !== null) {
      const builder = this.ensureScore(start)
      // Before any music it heads the tune; after it, it trails — and trailing text is
      // what stops the last music line being the last line, so abcjs justifies it.
      const target = builder.voice.isEmpty ? builder.textAbove : builder.textBelow
      target.push({
        lines: [decodeTextString((centred[1] ?? '').trim())],
        align: 'center',
        ...this.takeBlockVskip(),
      })
      return
    }
    // `%%text <line>` — the same element left-aligned, one block per directive. Two
    // `%%text` lines are two blocks, not one two-line block: measured, their rows sit
    // 33.77px apart, exactly one block's cost.
    const freeText = /^text(?:\s+(.*))?$/.exec(body)
    if (freeText !== null) {
      const builder = this.ensureScore(start)
      const target = builder.voice.isEmpty ? builder.textAbove : builder.textBelow
      const rest = (freeText[1] ?? '').trim()
      target.push({
        lines: [decodeTextString(rest)],
        align: 'left',
        /**
         * ⚠️ **AND THE SPAN IS `restOfString.length + 7`, NOT THE LINE** — abcjs builds it
         * arithmetically, `{startChar: iChar, endChar: iChar + restOfString.length + 7}`
         * (`abc_parse_directive.js:983`), where `restOfString` is the TRIMMED tail. So a
         * bare `%%text` spans SEVEN characters where the line is six, and `%%text  a `
         * spans eight where the line is ten: the two disagree in both directions and only
         * a directive with exactly one space and no trailing one reads the same either way
         * — which is every `%%text` in the corpus until these controls were written.
         */
        sourceRange: sourceRange(start, start + rest.length + 7),
        ...this.takeBlockVskip(),
      })
      return
    }
    // `%%sep` — a horizontal rule as a LINE of its own, with a space above and below. All
    // three numbers are POINTS, each `Math.round`ed (`tune-builder.js:309`), and a bare
    // `%%sep` is 14 / 14 / 85. The rule costs no height: `drawSeparator` paints at the
    // cursor and moves nothing, so the line is worth exactly `above + below`.
    // `%%header` / `%%footer` — a three-part running head, `left \t center \t right`,
    // drawn only when printing (`top-text.js:6-14`, `bottom-text.js:83-92`). abcjs records
    // it with `addMetaTextObj` (`abc_parse_directive.js:1183`), so it has a `metaTextInfo`
    // entry whether or not the media ever draws it. The TEXT is unmodelled — the rows are
    // print-only and no gate reads them yet — the POSITION is not.
    const headFoot = /^(header|footer)\b\s*(.*)$/.exec(body)
    if (headFoot?.[1] !== undefined) {
      /**
       * **THE PARTS ARE TAB-SEPARATED AND THE COUNT DECIDES WHICH SLOTS THEY FILL** — one
       * gives the CENTRE alone, two give left and centre, three or more take the first three
       * (`abc_parse_directive.js:1166-1181`). A surrounding pair of quotes is stripped, and
       * the string is `getMeat`ed first, which trims both ends.
       */
      const meat = (headFoot[2] ?? '').replace(/%.*$/, '').trim()
      const bare =
        meat.length > 1 && meat.startsWith('"') && meat.endsWith('"')
          ? meat.slice(1, -1)
          : meat
      const parts = bare.split('\t')
      const head: RunningHead =
        parts.length === 1
          ? { left: '', center: parts[0] ?? '', right: '' }
          : parts.length === 2
            ? { left: parts[0] ?? '', center: parts[1] ?? '', right: '' }
            : { left: parts[0] ?? '', center: parts[1] ?? '', right: parts[2] ?? '' }
      this.ensureScore(start).runningHead[headFoot[1] as 'header' | 'footer'] = head
      // **THE SPAN IS THE LINE WITHOUT ITS `%%`** — `iChar + str.length`, where `str` is
      // `addDirective`'s argument, `line.substring(2)` (`abc_parse.js:403`). So the range
      // STARTS at the `%` and is two characters SHORT of the line's end.
      this.ensureScore(start).recordField(headFoot[1], sourceRange(start, end - 2))
      return
    }
    /**
     * `%%abc-copyright` and its four siblings. **THE SUB-COMMAND IS SPLIT OFF THE FIRST
     * TOKEN AND THE REST IS JOINED BACK WITH SINGLE SPACES** — `restOfString.split(' ')`,
     * `arr.shift()`, `arr.join(' ')` — so a run of spaces inside the value collapses; and
     * the span is `iChar … iChar + restOfString.length + 5`, the five being `%%abc`
     * (`abc_parse_directive.js:1150-1161`). Anything else after `%%abc` is an unknown
     * directive rather than a value.
     */
    const abcMeta = /^abc(-copyright|-creator|-edited-by|-version|-charset)\b\s*(.*)$/.exec(body)
    if (abcMeta !== null) {
      const b = this.ensureScore(start)
      b.abcMeta[`abc${abcMeta[1]}`] = (abcMeta[2] ?? '').split(' ').filter((w) => w !== '').join(' ')
      /**
       * ⚠️ **AND `restOfString` IS WHAT FOLLOWS `%%abc`, NOT THE WHOLE DIRECTIVE.** The
       * span is `iChar … iChar + restOfString.length + 5` where the five is `%%abc`
       * itself, so the `abc` is counted ONCE and our `body` — which carries it — is three
       * characters long. Measured by `metaTextInfo`, whose oracle is abcjs's own object.
       */
      b.recordField(`abc${abcMeta[1]}`, sourceRange(start, start + body.length + 2))
      return
    }
    const sep = /^sep\b\s*(.*)$/.exec(body)
    if (sep !== null) {
      const args = (sep[1] ?? '').trim()
      let measured: (number | null)[] | null =
        args === '' ? null : args.split(/\s+/).map(parseMeasurement)
      // Strict reads them as abcjs does: three `getMeasurement`s off ONE token list, so
      // `0.5 cm 0.5 cm 5 cm` is three values, and a failed read is abcjs's error with no
      // separator at all (`abc_parse_directive.js:881-899`).
      if (isStrict(this.mode) && args !== '') {
        const m = abcjsMeasurements(args)
        measured = [m.next(), m.next(), m.next()]
        if (measured.some((n) => n === null) || !m.done()) {
          this.warn(
            'directive-parameter',
            'Directive "sep" requires 3 numbers: space above, space below, length of line',
            sourceRange(start, end),
          )
          return
        }
      }
      const [above, below, length] =
        measured === null || measured.length !== 3 || measured.some((n) => n === null)
          ? [14, 14, 85]
          : (measured as number[])
      const builder = this.ensureScore(start)
      const target = builder.voice.isEmpty ? builder.textAbove : builder.textBelow
      /**
       * ⚠️ **THE SPAN IS THE LINE'S START PLUS THE LENGTH OF A DIFFERENT STRING.**
       * `{startChar: multilineVars.iChar, endChar: multilineVars.iChar + restOfString.length}`
       * (`abc_parse_directive.js:899`), where `iChar` is at the first `%` and
       * `restOfString` is `str.substring(str.indexOf(tokens[0].token) + …)` — the ARGUMENT
       * TAIL with its leading space gone. So `%%sep 0.4cm 0.4cm 6cm` at 562 ends at 577,
       * fifteen characters in, which is neither the line's end nor the arguments' own
       * position. Instrumented: `SEP iChar=562 rest="0.4cm 0.4cm 6cm" len=15`.
       *
       * The no-argument form is a literal `iChar + 5` — the length of `%%sep`.
       */
      target.push({
        lines: [],
        align: 'center',
        role: 'separator',
        // …**AND A `%%sep` IS A LINE LIKE ANY OTHER, SO IT TAKES THE PENDING `%%vskip`** —
        // `pushLine` stamps it onto whatever is pushed next (`tune-builder.js:904-908`).
        // Left pending, it reached the STAFF below instead, which is 20px in the wrong place
        // and a `tune.lines` row abcjs does not have.
        ...this.takeBlockVskip(),
        sourceRange: sourceRange(start, start + (args === '' ? 5 : args.length)),
        separator: {
          above: Math.round(above ?? 14),
          below: Math.round(below ?? 14),
          length: Math.round(length ?? 85),
        },
      })
      return
    }
    /**
     * **`%%vskip n` — BLANK SPACE ABOVE THE NEXT LINE.** `addSpacing` parks the number and
     * `pushLine` stamps it onto whatever line is pushed next
     * (`abc_parse_directive.js:872-877`, `tune-builder.js:304-306`, `:906-911`). abcjs
     * ROUNDS the measurement, so `%%vskip 40` is 40 and `%%vskip 1cm` is 38.
     *
     * Found by the Phase 0 sweep: in abcjs's own tests, in NEITHER corpus, and it moves
     * the whole page — see `Measure.vskip`.
     */
    /**
     * `%%keywarn 0|1` — see `Score.keywarn`. **NOT `true`/`false`**: abcjs requires the
     * integer 0 or 1 and drops the directive otherwise
     * (`abc_parse_directive.js:941-946`), so `%%keywarn false` is a no-op.
     */
    /**
     * `%%visualTranspose n` — every pitch moved AT PARSE TIME, key signature and spelling
     * with it (`abc_parse_directive.js:1206-1212`). abcjs warns when the number is missing
     * and otherwise sets `multilineVars.globalTranspose`; the transform itself is
     * `src/parser/visual-transpose.ts`.
     */
    const visual = /^visualtranspose\s+(-?\d+)\s*$/i.exec(body)
    if (visual?.[1] !== undefined) {
      if (this.builder) this.builder.visualTranspose = Number.parseInt(visual[1], 10)
      return
    }
    const keywarn = /^keywarn\s+([01])\s*$/.exec(body)
    if (keywarn?.[1] !== undefined) {
      if (this.builder) this.builder.keywarn = keywarn[1] === '1'
      return
    }
    /**
     * …**AND ANYTHING ELSE AFTER `%%keywarn` IS A WARNING, NOT A SILENT NO-OP.** abcjs
     * RETURNS a message from the directive parser — `'Directive ' + cmd + ' requires 0 or 1
     * as a parameter.'` (`abc_parse_directive.js:941-946`) — and the caller warns with the
     * whole `%%` line at column 2, which is where every returned message lands.
     */
    if (/^keywarn(\s|$)/.test(body)) {
      this.warn(
        'directive-parameter',
        'keywarn requires 0 or 1',
        sourceRange(start, end),
      )
      return
    }
    /**
     * …**AND IN STRICT IT IS `Math.round(getRequiredMeasurement(…))`**
     * (`abc_parse_directive.js:873`), so a bare `30.6` is truncated to 30 BEFORE the round
     * and `1 cm` may be spaced. A failed read is no error at all: `Math.round` of the
     * error object is `NaN`, its `.error` is undefined, and `addSpacing(NaN)` parks a
     * falsy value `pushLine` never stamps — so nothing happens, silently.
     */
    const strictVskip = isStrict(this.mode) ? /^vskip\b\s*(.*)$/.exec(body) : null
    if (strictVskip !== null) {
      const points = abcjsMeasurement(strictVskip[1] ?? '')
      if (points !== null && this.builder) this.builder.pendingVskip.value = Math.round(points)
      return
    }
    const vskip = /^vskip\s+(-?\d+(?:\.\d+)?)\s*(cm|in|pt)?/.exec(body)
    if (vskip?.[1] !== undefined) {
      const n = Number.parseFloat(vskip[1])
      const unit = vskip[2]
      // **THE MEASUREMENT IS IN POINTS, AND `cm` GOES THROUGH INCHES** —
      // `case 'cm': value = parseFloat(num)/2.54*72` and `case 'in': value = num*72`,
      // while `pt` and `px` are taken as written (`abc_tokenizer.js:776-782`). So
      // `%%vskip 1cm` is 28px and not 38: abcjs converts to POINTS and then spends them as
      // pixels, which is a conflation and is the contract.
      const px = unit === 'cm' ? (n / 2.54) * 72 : unit === 'in' ? n * 72 : n
      // The directive can stand in the HEADER, before any voice exists, and abcjs parks it
      // on the TUNE either way — so it goes on the score's shared box, not the voice's.
      if (this.builder) this.builder.pendingVskip.value = Math.round(px)
      return
    }
    /**
     * **DIRECTIVES abcjs KNOWS AND DOES NOTHING WITH — silent, not unknown.**
     *
     * Its switch has an arm for each of these, so it raises NO warning; ours fell through
     * to `Unknown directive` and said so five times. **"Never mentioned in our parser" is
     * not "not implemented by abcjs"** — enumerating abcjs's own switch against this file
     * named eighteen such directives and SEVENTEEN were already byte-exact in the drawing.
     *
     * The four `%%-` info fields are `-charset`, `-version`, `-creator` and `-edited-by`,
     * which abcjs accepts and drops (`abc_parse_directive.js`, the arms beside `landscape`).
     *
     * `papersize` and `landscape` are NOT silent after all — this note once said "nothing
     * reads it", and `abc_parse.js:579-594` reads both once the tune is parsed, to default
     * `formatting.pagewidth`/`pageheight`. Found by the `formatting` gate the day the
     * oracle widened to `abcts-staffnonote-and-directives` (2026-09-22).
     */
    if (/^(-charset|-version|-creator|-edited-by)\b/.test(body)) return
    const paper = /^papersize\s+(\S*)/.exec(body)
    if (paper !== null) {
      this.ensureScore(start).papersize = paper[1] ?? ''
      return
    }
    if (/^landscape\b/.test(body)) {
      this.ensureScore(start).landscape = true
      return
    }
    /**
     * **`%%staffnonote` — AND THE SENSE OF THE BOOLEAN IS OPPOSITE.** abcjs's own comment
     * says so: *"The sense of the boolean is opposite here. `0` means true"*
     * (`abc_parse_directive.js:906-916`). `0` turns the DROP ON, `1` turns it off, and
     * anything else is a warning and no change. See `Score.staffNoNote`.
     */
    const staffNoNote = /^staffnonote\s+(\S+)/.exec(body)
    if (staffNoNote?.[1] !== undefined) {
      const builder = this.ensureScore(start)
      if (staffNoNote[1] === '0') builder.staffNoNote = true
      else if (staffNoNote[1] === '1') builder.staffNoNote = false
      // …and anything else is abcjs's own message, verbatim, with the value echoed back.
      else
        this.warn(
          'directive-message',
          `Directive staffnonote requires one parameter: 0 or 1 (received ${staffNoNote[1]})`,
          sourceRange(start, end),
        )
      builder.noteFormatting('staffnonote')
      return
    }
    // `%%staffsep` / `%%sysstaffsep` — minimum staff separations, given in POINTS and
    // scaled to pixels by 4/3 exactly as abcjs does (`write/renderer.js:148,160`).
    // …and in strict they are `oneParameterMeasurement`s (`abc_parse_directive.js:842,845`),
    // so a unit counts and a bare float is truncated — `2cm` was 2pt here, `50.2` 50.2.
    const staffSep = /^(staffsep|sysstaffsep)\s+(.*)$/.exec(body)
    const staffSepPoints =
      staffSep === null
        ? null
        : isStrict(this.mode)
          ? abcjsMeasurement(staffSep[2] ?? '')
          : /^-?\d+(?:\.\d+)?/.test(staffSep[2] ?? '')
            ? Number.parseFloat(staffSep[2] ?? '')
            : null
    if (staffSep !== null && staffSepPoints !== null) {
      const px = (staffSepPoints * 4) / 3
      const builder = this.ensureScore(start)
      if (staffSep[1] === 'staffsep') builder.staffSep = px
      else builder.sysStaffSep = px
      builder.measuredPoints[staffSep[1] ?? ''] = staffSepPoints
      builder.noteFormatting(staffSep[1] === 'staffsep' ? 'staffsep' : 'sysstaffsep')
      return
    }
    // `%%musicspace` — the gap between the top text and the first staff, in POINTS and
    // scaled by 4/3 like every other measurement (`write/renderer.js:155-156`). It is
    // spent ONCE, before the first staff group, so `%%musicspace 0` closes that gap and
    // nothing else moves. `visual-selection-01` sets it.
    const musicSpace = /^musicspace\s+(.+?)\s*$/.exec(body)
    if (musicSpace?.[1] !== undefined) {
      const px = isStrict(this.mode) ? abcjsMeasurement(musicSpace[1]) : parseMeasurement(musicSpace[1])
      if (px !== null) {
        const b = this.ensureScore(start)
        b.musicSpace = (px * 4) / 3
        b.measuredPoints.musicspace = px
        b.noteFormatting('musicspace')
        return
      }
    }
    /**
     * **THE OTHER `oneParameterMeasurement` DIRECTIVES**, which abcjs reads with ONE
     * function and stores by their own name (`abc_parse_directive.js:417-423`, `:830-853`).
     * Measured through abcjs before any was written: of the forty-one directives its switch
     * names and this parser did not, only TEN move its output on a plain tune, and these
     * seven are the measurements among them.
     */
    const measured =
      /^(topmargin|botmargin|leftmargin|rightmargin|titlespace|vocalspace|stafftopmargin|botspace|composerspace|indent|linesep|partsspace|pageheight|pagewidth|subtitlespace|systemsep|textspace|topspace|wordsspace)\s+(.+?)\s*$/.exec(
        body,
      )
    if (measured?.[1] !== undefined && measured[2] !== undefined) {
      const points = isStrict(this.mode) ? abcjsMeasurement(measured[2]) : parseMeasurement(measured[2])
      if (points !== null) {
        const b = this.ensureScore(start)
        /**
         * ⚠️ **A MARGIN IS USED RAW AND A SPACING TAKES THE `4 / 3`.** `setPaddingVariable`
         * assigns `formatting[key]` straight onto `renderer.padding`
         * (`write/renderer.js:55-73`) where every `spacing.*` line beside it multiplies
         * (`:140-170`) — so `%%topmargin 40` is FORTY PIXELS and `%%vocalspace 30` is
         * forty. Measured through abcjs on one tune: the margin moved the page by `40 - 15`
         * and the spacing by `30 * 4/3`. Reading both as points put every margin 13.33px
         * out.
         */
        const margin = measured[1].endsWith('margin') && measured[1] !== 'stafftopmargin'
        b.measurements[measured[1]] = margin ? points : (points * 4) / 3
        b.measuredPoints[measured[1]] = points
        b.noteFormatting(measured[1])
        return
      }
    }
    /**
     * The three FLAG directives among the ten that move abcjs's output: `%%titleleft` and
     * `%%bagpipes` are `tune.formatting.<name> = true` outright
     * (`abc_parse_directive.js:789`, `:821`), and `%%newpage` pushes a LINE
     * (`tune-builder.js:306-308`) whose only cost is the `staffSeparation` a non-music line
     * before the first staff spends.
     */
    const flag = /^(titleleft|bagpipes|flatbeams)\b/.exec(body)
    if (flag?.[1] !== undefined) {
      const b = this.ensureScore(start)
      if (flag[1] === 'titleleft') b.titleLeft = true
      else if (flag[1] === 'bagpipes') b.bagpipes = true
      else b.flatBeams = true
      b.noteFormatting(flag[1])
      return
    }
    /**
     * `%%graceslurs 0|1|true|false` — **ONE PARAMETER, AND ANYTHING ELSE IS A WARNING**
     * (`abc_parse_directive.js:796-805`). It is the only one of these flags that can be
     * turned OFF, which is why it is a tri-state on the model rather than a `true`.
     */
    const graceSlurs = /^graceslurs\s+(\S+)\s*$/.exec(body)
    if (graceSlurs?.[1] !== undefined) {
      const arg = graceSlurs[1]
      if (arg === '0' || arg === 'false' || arg === '1' || arg === 'true') {
        const b = this.ensureScore(start)
        b.graceSlurs = arg === '1' || arg === 'true'
        b.noteFormatting('graceSlurs')
      }
      return
    }
    const barsPerStaff = /^barsperstaff\s+(\d+)\s*$/.exec(body)
    if (barsPerStaff?.[1] !== undefined) {
      const b = this.ensureScore(start)
      b.barsPerStaff = Number.parseInt(barsPerStaff[1], 10)
      b.noteFormatting('barsperstaff')
      return
    }
    const newPage = /^newpage(?:\s+(-?\d+))?\s*$/.exec(body)
    if (newPage !== null) {
      // `pgNum.digits === 0 ? -1 : pgNum.value` — a bare `%%newpage` is -1.
      const b = this.ensureScore(start)
      const page = newPage[1] === undefined ? -1 : Number.parseInt(newPage[1], 10)
      /**
       * ⚠️ **AND WHERE IT STANDS IS THE WHOLE OF WHAT IT COSTS.** `addNewPage` pushes a
       * LINE at that point and nothing in `write/` reads it, so its only effect is the
       * `staffSeparation` a non-music line BEFORE THE FIRST STAFF spends
       * (`draw/draw.js:46-47`). Measured 2026-09-09 against abcjs 6.7.0: a header
       * `%%newpage` makes the page 61.33px taller and a MID-TUNE one changes nothing —
       * where ours spent the separation for either, and put the line at index 0 in both
       * (`["newpage","staff","staff"]` against abcjs's `["staff","newpage","staff"]`).
       * The marker here predicted this shape and said a mid-tune one "would be a line
       * where it stands"; it is, and `Measure.newPageBefore` is where it stands.
       */
      /**
       * …**AND THE LINE IT PUSHES TAKES A PENDING `%%vskip`**, like every other line
       * `pushLine` pushes (`tune-builder.js:904-908`) — so the staff below gets none. See
       * `ScoreMetadata.newPageVskip`.
       */
      const carried = this.takeBlockVskip()
      if (b.beganMusic) {
        b.pendingNewPage.value = page
        if (carried.vskip !== undefined) b.pendingNewPageVskip.value = carried.vskip
      } else {
        b.newPage = page
        b.newPageAt = start
        b.newPageVskip = carried.vskip ?? null
      }
      return
    }
    // `%%stretchlast` — bare or `true` is 1, `false` is 0, a number 0..1 is itself
    // (`abc_parse_directive.js:1294-1305`). Anything else abcjs rejects, so it stays null
    // and the 66% fallback applies.
    const stretch = /^stretchlast(?:\s+(\S+))?\s*$/.exec(body)
    if (stretch !== null) {
      const arg = stretch[1]
      const value =
        arg === undefined || arg === 'true'
          ? 1
          : arg === 'false'
            ? 0
            : Number.isFinite(Number.parseFloat(arg)) &&
                Number.parseFloat(arg) >= 0 &&
                Number.parseFloat(arg) <= 1
              ? Number.parseFloat(arg)
              : null
      if (value !== null) {
        const b = this.ensureScore(start)
        b.stretchLast = value
        b.noteFormatting('stretchlast')
        return
      }
    }
    // `%%staffwidth` IS IN POINTS, and the host's `staffwidth` param is in PIXELS.
    // abcjs converts only the directive: `this.width = formatting.staffwidth * 1.33`
    // with its own comment "the width is expressed in pt; convert to px"
    // (`engraver-controller.js:208`), where the param goes straight into
    // `staffwidthScreen` (`:55`). Reading the directive as pixels made
    // `%%staffwidth 400` a 400px staff against abcjs's 532.
    // …and in strict it is `oneParameterMeasurement`, so it takes any unit, a spaced one
    // too, and a bare float is truncated (`abc_parse_directive.js:843`).
    const staffWidthText = /^staffwidth\s+(.*)$/.exec(body)?.[1]
    const staffWidthPt =
      staffWidthText === undefined
        ? null
        : isStrict(this.mode)
          ? abcjsMeasurement(staffWidthText)
          : /^\d+(?:\.\d+)?\s*$/.test(staffWidthText)
            ? Number.parseFloat(staffWidthText)
            : null
    if (staffWidthPt !== null) {
      const b = this.ensureScore(start)
      b.staffWidth = staffWidthPt * 1.33
      b.noteFormatting('staffwidth')
      return
    }
    /**
     * `%%scale` — see `Score.scale`. **A NUMBER, AND `NaN` OR `0` IS NO DIRECTIVE AT
     * ALL** (`abc_parse_directive.js:336-339`), which is how a bare `%%scale` is ignored
     * rather than making the page infinite.
     */
    const scale = /^scale\s+(\S+)\s*$/.exec(body)
    if (scale?.[1] !== undefined) {
      const num = Number.parseFloat(scale[1])
      if (!Number.isNaN(num) && num !== 0) {
        const b = this.ensureScore(start)
        b.scale = num
        b.noteFormatting('scale')
      }
      return
    }
    // `%%maxStaves` — an incipit. abcjs matches the directive case-insensitively like
    // every other, so `%%maxStaves` and `%%maxstaves` are the same thing.
    const maxStaves = /^maxstaves\s+(\d+)\s*$/i.exec(body)
    if (maxStaves?.[1] !== undefined) {
      const b = this.ensureScore(start)
      b.maxStaves = Number.parseInt(maxStaves[1], 10)
      // **THE KEY IS CAMEL-CASE WHERE THE DIRECTIVE IS NOT** — `%%maxstaves` writes
      // `tune.formatting.maxStaves`, the only one of the nine that renames itself.
      b.noteFormatting('maxStaves')
      return
    }
    // `%%partsbox` — a box round every `P:` label, and a taller lane to hold it.
    const partsBox = /^partsbox(?:\s+(\d+))?/.exec(body)
    if (partsBox !== null) {
      this.ensureScore(start).partsBox = partsBox[1] !== '0'
      return
    }
    // `%%barnumbers N` / `%%measurenb N` — print a bar number every N bars. Two spellings
    // of one directive (`abc_parse_directive.js:930-933`).
    const barNumbers = /^(?:barnumbers|measurenb)\s+(-?\d+)/.exec(body)
    if (barNumbers?.[1] !== undefined) {
      const score = this.ensureScore(start)
      score.barNumbering.every = Number.parseInt(barNumbers[1], 10)
      // …**AND THAT IT APPEARED AT ALL IS A SEPARATE FACT**, which is the only thing a
      // wrap asks — see `Score.barNumbersDirective`.
      score.barNumbersDirective = true
      return
    }
    // `%%setbarnb N` — set the running count immediately, so the NEXT barline reads N + 1.
    const setBarNb = /^setbarnb\s+(\d+)/.exec(body)
    if (setBarNb?.[1] !== undefined) {
      this.ensureScore(start).barNumbering.current = Number.parseInt(setBarNb[1], 10)
      return
    }
    // `%%percmap <abc-note> <drum-sound> [<note-head>]` — the note head a written pitch
    // draws on a percussion staff. Two or three whitespace-separated tokens; anything else
    // is a warning and no entry (`abc_parse_directive.js:393-409`). Only the HEAD is
    // modelled; the drum sound is audio.
    /**
     * ⚠️ **AND BOTH OF ITS FAILURES WARN.** `interpretPercMap` returns an `error` for a
     * token count that is not 2 or 3 and for a sound that resolves to no drum, and the
     * caller raises it at column 8 (`abc_parse_directive.js:393-409`, `:1195-1198`). Ours
     * dropped the entry in silence, so `%%percmap E snare` — a plausible name that is not
     * in the 47-entry list — said nothing at all. **A feature's REFUSALS are part of its
     * contract**, which the chord-grid arc already found from the other side.
     */
    if (/^percmap\b/.test(body)) {
      const tokens = body.slice('percmap'.length).trim().split(/\s+/).filter((t) => t !== '')
      if (tokens.length !== 2 && tokens.length !== 3) {
        this.info(
          'percmap-parameters',
          'percmap expects 2 or 3 parameters',
          sourceRange(start, end),
        )
        return
      }
      const raw = tokens[1] ?? ''
      const asNumber = Number.parseInt(raw, 10)
      const resolved =
        Number.isNaN(asNumber) || asNumber < 35 || asNumber > 81
          ? DRUM_NAMES.indexOf(raw.toLowerCase()) + 35
          : asNumber
      if (resolved < 35 || resolved > 81) {
        this.info('percmap-drum-name', `percmap drum name: ${raw}`, sourceRange(start, end))
        return
      }
    }
    const percMap = /^percmap\s+(\S+)\s+(\S+)(?:\s+(\S+))?\s*$/.exec(body)
    if (percMap?.[1] !== undefined) {
      // THE SOUND IS A NUMBER **OR** A NAME, and abcjs resolves the name by POSITION in a
      // 47-entry list starting at GM 35: `drumNames.indexOf(tokens[1].toLowerCase()) + 35`
      // (`abc_parse_directive.js:398-406`). A number outside 35–81 is retried as a name,
      // and an unresolvable one drops the whole entry rather than defaulting.
      const raw = percMap[2] ?? ''
      const asNumber = Number.parseInt(raw, 10)
      const sound =
        Number.isNaN(asNumber) || asNumber < 35 || asNumber > 81
          ? DRUM_NAMES.indexOf(raw.toLowerCase()) + 35
          : asNumber
      if (sound >= 35 && sound <= 81) {
        const b = this.ensureScore(start)
        b.percMap[percMap[1]] = {
          sound,
          ...(percMap[3] === undefined ? {} : { noteHead: percMap[3] }),
        }
        b.noteFormatting('percmap')
      }
      return
    }
    /**
     * `%%MIDI <cmd> [params…]` — the audio directives, and WHERE they land is the point.
     *
     *     if (tuneBuilder.hasBeginMusic())
     *       tuneBuilder.appendElement('midi', -1, -1, { cmd, params });
     *     else
     *       tune.formatting['midi'][cmd] = params;
     *
     * (`abc_parse_directive.js:718-724`.) Before the first note it is a TUNE setting the
     * sequencer reads once; after it, an ELEMENT in the stream taking effect where it
     * stands. `%%MIDI program 40` in the header sets the instrument for the whole tune;
     * `%%MIDI gchord fzczfzcz` mid-tune changes the strum pattern from that bar on, and
     * `flatten-change-gchord` is exactly that case.
     *
     * The parameters are kept as an ARRAY of number-or-string, which is abcjs's own shape
     * — `midi_params` — and is what lets `program 4` and `program 2 4` be told apart by
     * LENGTH rather than by a schema.
     *
     * ⚠️ **AND ITS ARITY TABLE IS NOT ONLY WARNINGS.** That is what the note here used to
     * say, and enumerating abcjs's own eleven `midiCmdParam*` lists against this parser
     * denied it on two arms: `midiCmdParam1String` pushes `midi[0].token` — the RAW TEXT,
     * so `%%MIDI ptstress 1` is `["1"]` and not `[1]` — and `midiCmdParamFraction` pushes
     * TWO INTEGERS off a `n / m` triple, so `%%MIDI grace 1/4` is `[1, 4]` and not
     * `["1/4"]`. Both are VALUES a host reads off `tune.formatting.midi`, and the rest of
     * the table really is warnings.
     */
    const midiDirective = /^MIDI\s+(\S+)\s*(.*)$/.exec(body)
    if (midiDirective?.[1] !== undefined) {
      const cmd = midiDirective[1]
      const rest = midiDirective[2] ?? ''
      /**
       * ⚠️ **`%%MIDI` TOKENISES WITH `alphaUntilWhiteSpace`, WHICH IS WHY `1/4` SPLITS AND
       * `d2z/d/d` DOES NOT.** `tokenize(restOfString, 0, len, true)`
       * (`abc_parse_directive.js:1188`): a token that STARTS WITH A LETTER runs to the next
       * whitespace whatever is inside it, and only a token starting with a digit ends at
       * its digits, leaving the `/` as a `punct` of its own (`abc_tokenizer.js`, the
       * `alphaUntilWhiteSpace` arm).
       *
       * Splitting on `/` unconditionally is what a first cut did, and `flatten-drum`'s
       * `%%MIDI drum d2z/d/d 35 38 38 100 50 50` denied it — the pattern became three
       * tokens and the third line's drum track lost its beats.
       */
      const tokens = rest
        .split(/\s+/)
        .filter((t) => t !== '')
        .flatMap((word) =>
          /^[A-Za-z]/.test(word) ? [word] : (word.match(/-?\d+(?:\.\d+)?|./g) ?? []),
        )
      const params: (string | number)[] =
        MIDI_STRING_PARAM.has(cmd) && tokens.length === 1
          ? // **THE RAW TOKEN, NOT ITS VALUE** — `midi_params.push(midi[0].token)`
            // (`:550`). `%%MIDI ptstress 1` publishes the STRING `"1"`.
            [tokens[0] as string]
          : MIDI_FRACTION_PARAM.has(cmd) &&
              tokens.length === 3 &&
              tokens[1] === '/' &&
              /^-?\d+$/.test(tokens[0] ?? '') &&
              /^-?\d+$/.test(tokens[2] ?? '')
            ? // **A FRACTION IS TWO INTEGERS** — `push(midi[0].intt); push(midi[2].intt)`
              // (`:615-616`), the `/` dropped.
              [Number.parseInt(tokens[0] ?? '', 10), Number.parseInt(tokens[2] ?? '', 10)]
            : tokens.map((t) => (/^-?\d+$/.test(t) ? Number.parseInt(t, 10) : t))
      /**
       * **A ONE-PARAMETER `%%MIDI` COMMAND WITH THE WRONG COUNT IS A WARNING**, and the
       * text it points into is the REST OF THE STRING — `warn("Expected one parameter in
       * MIDI " + midi_cmd, restOfString, 0)` (`abc_parse_directive.js:546-554`), which for
       * a bare `%%MIDI gchord` is the word `gchord` alone, underlined at its first letter.
       * The three string-parameter commands are abcjs's own list (`:480-484`).
       */
      if (MIDI_STRING_PARAM.has(cmd) && params.length !== 1)
        this.warn(
          'midi-one-parameter',
          `${cmd} expects one parameter`,
          sourceRange(end - (midiDirective[0].length - 'MIDI '.length), end),
        )
      // `%%MIDI bassprog 10 octave=-1` — the octave arrives as a NUMBER, not as the token.
      // abcjs's `midiCmdParam1Integer1OptionalString` arm strips `octave=`, parses what is
      // left and CLAMPS it to [-1, 3] (`abc_parse_directive.js:686-716`), so the flattener
      // reads `params[1]` as a plain octave count. Keeping the raw string meant the chord
      // track's `bassprog?.length === 2` test never fired and both shifts stayed 0.
      if (cmd === 'bassprog' || cmd === 'chordprog') {
        const octave = typeof params[1] === 'string' ? /^octave=(-?\d+)$/.exec(params[1]) : null
        if (octave?.[1] !== undefined) {
          params[1] = Math.max(-1, Math.min(3, Number.parseInt(octave[1], 10)))
        }
      }
      const builder = this.ensureScore(start)
      // `drummap` ACCUMULATES where every other command replaces — abcjs builds
      // `tune.formatting.midi.drummap` as an OBJECT keyed by the written note
      // (`abc_parse_directive.js:592-600`), so a tune declares one line per drum. Storing
      // it as an array like the rest would keep only the last.
      if (cmd === 'drummap' && typeof params[0] === 'string' && typeof params[1] === 'number') {
        builder.drumMap[params[0]] = params[1]
        builder.noteFormatting('midi')
        return
      }
      // **A `%%MIDI` REACHES `formatting.midi` ONLY BEFORE THE MUSIC.**
      // `if (hasBeginMusic()) appendElement('midi', …) else formatting['midi'][cmd] = params`
      // (`abc_parse_directive.js:718-724`) — the two are exclusive, which is the same split
      // `addMidiCommand` already makes here.
      if (this.musicHasBegun(builder)) builder.voice.addMidiCommand(cmd, params, start)
      else {
        builder.midi[cmd] = params
        builder.noteFormatting('midi')
      }
      return
    }
    /**
     * **`%%printtempo 0` / `false` — THE `Q:` MARK IS NOT DRAWN.**
     * `addMultilineVarBool('printTempo', …)` takes `true`/`false` OR abcjs's
     * `oneParameter` `0`/`1` and reduces the latter with `=== 1`
     * (`abc_parse_directive.js:437-446`, `:917-920`). Running state, read at each `Q:`, so
     * one written between two of them governs only the second — see `Tempo.suppress`.
     */
    const printTempo = /^printtempo\s+(\S+)\s*$/.exec(body)
    if (printTempo?.[1] !== undefined) {
      const word = printTempo[1]
      if (word === 'true' || word === 'false')
        this.ensureScore(start).printTempo = word === 'true'
      else if (word === '0' || word === '1') this.ensureScore(start).printTempo = word === '1'
      return
    }
    /**
     * **THE FIVE POSITION DIRECTIVES** — `%%vocal`, `%%dynamic`, `%%gchord`, `%%ornament`
     * and `%%volume`, each `addMultilineVarOneParamChoice(<x>Position, cmd, tokens,
     * positionChoices)` (`abc_parse_directive.js:824-828`). Running state on the tune,
     * stamped onto every note element appended after it — see `ScoreBuilder.positions`.
     *
     * ⚠️ **THEY WERE SWEPT ONCE AND CALLED "SAME".** The 2026-08-22 directive enumeration
     * rendered one control with and without each of abcjs's 41 absent directives; these
     * five moved nothing, because that control had no lyric, no chord symbol, no dynamic
     * and no ornament — the only things they position. A control carrying all four makes
     * NINE of their ten forms move abcjs's own output. **A "SAME" IS ONLY AS GOOD AS THE
     * SHAPE THAT ASKED**, and the tenth (`%%vocal below`) is the default, so it is the one
     * rung that genuinely cannot move.
     */
    const position = /^(vocal|dynamic|gchord|ornament|volume)\s+(\S+)\s*$/.exec(body)
    const positionKind = POSITION_DIRECTIVES[position?.[1] ?? '']
    if (positionKind !== undefined && POSITION_CHOICES.has(position?.[2] ?? '')) {
      this.ensureScore(start).positions[positionKind] = position?.[2] as ElementPosition
      return
    }
    // `%%jazzchords` — chord modifiers and bass notes as small sub/superscripts. A bare
    // switch with no argument and no way back: `abc_parse_directive.js:791` only ever
    // assigns `true`.
    if (/^jazzchords\b/.test(body)) {
      const b = this.ensureScore(start)
      b.jazzChords = true
      b.noteFormatting('jazzchords')
      return
    }
    /**
     * ⚠️ **abcjs KNOWS `%%map` AND SAYS NOTHING ABOUT IT.** Its switch carries
     * `case "map": case "playtempo": case "auquality": case "continuous":
     * case "nobarcheck": tune.formatting[cmd] = restOfString` under a `TODO-PER: Actually
     * handle the parameters of these` (`abc_parse_directive.js:1214-1220`) — so they are
     * RECORDED and unimplemented rather than unknown, and only `%%voicemap` beside them
     * warns. Ours warned on all five.
     */
    const RECORDED_ONLY = /^(map|playtempo|auquality|continuous|nobarcheck)\b(.*)$/.exec(body)
    if (RECORDED_ONLY !== null) {
      const b = this.ensureScore(start)
      b.noteFormatting(RECORDED_ONLY[1] as string)
      // …and the VALUE is `restOfString` — the rest of the line, comment stripped, trimmed
      // (`abc_parse_directive.js:755-756`, `abc_tokenizer.js:723-728`).
      b.recordedDirectives[RECORDED_ONLY[1] as string] = (RECORDED_ONLY[2] ?? '')
        .replace(/%.*$/, '')
        .trim()
      return
    }
    this.info(
      'unknown-directive',
      `directive not yet implemented: %%${body}`,
      sourceRange(start, end),
    )
  }

  /**
   * Append to the lyric line already in progress, rather than starting a new one.
   *
   * `addLyricLine` would make this the NEXT VERSE — a second `w:` under the same music is
   * verse 2 — so a continuation that used it would stack the second half of one line
   * underneath the first instead of after it.
   */
  /**
   * **THE `%%vskip` WAITING FOR THE NEXT LINE, WHEN THAT LINE IS A TEXT BLOCK.**
   * `pushLine` stamps it onto whatever line is pushed next and a `%%text`, `%%center`,
   * `%%begintext` or mid-tune `T:` is one (`tune-builder.js:904-908`); `FreeText` and
   * `Subtitle` then open their rows with it. See `FreeTextBlock.vskip`.
   */
  /**
   * ⚠️ **AND A `%%vskip` BEFORE A SUBTITLE IS CONSUMED AND THROWN AWAY.** `pushLine` stamps
   * it onto the `{subtitle}` line like any other, but the controller builds
   * `new Subtitle(spacing.subtitle, formatting, abcLine.subtitle, center, padding.left,
   * getTextSize)` — **no vskip argument at all** (`engraver-controller.js:239`) — where the
   * FreeText arm one line below DOES take one. And `draw()`'s `if (abcLine.vskip)` only
   * fires for a line with a `staff`, so nothing else reads it either.
   *
   * MEASURED: abcjs's page for `T:t / K:C / %%vskip 20 / T:sub / CDEF|` is byte-identical
   * to the same tune without the directive — 226.45900000000003 both ways, subtitle at
   * 80.34, top staff line at 168.31. Ours spent it on the system and came out 20 taller.
   *
   * **The consuming is the point**: leaving it pending would hand it to the STAFF instead.
   */
  /**
   * ⚠️ **AND "THROWN AWAY" WAS TRUE OF THE PAGE AND FALSE OF THE PARSE TREE.** `pushLine`
   * stamps the pending vskip onto the `{subtitle}` line like any other, so abcjs's own
   * `tune.lines` reads `{subtitle: {...}, vskip: 20}` — measured. What the controller does
   * NOT do is hand it to `Subtitle`, so nothing SPENDS it and the page is byte-identical
   * with and without the directive. Both halves are now modelled: the block carries the
   * number for `tune.lines`, and the layout declines to spend it for a subtitle alone.
   */
  private dropVskipBeforeSubtitle(): { vskip?: number } {
    return this.takeBlockVskip()
  }

  private takeBlockVskip(): { vskip?: number } {
    const pending = this.builder?.pendingVskip
    if (pending?.value == null) return {}
    const n = pending.value
    pending.value = null
    return { vskip: n }
  }

  private continueLyric(content: string, start: number, end: number): void {
    const builder = this.ensureScore(start)
    const offset = start + (end - start - content.length)
    builder.voice.appendLyricLine(this.takeLyricLine(content, offset, builder))
  }

  /**
   * Syllables for one `w:`/`+:` line, and the continuation flag it leaves behind.
   *
   * A trailing `\` is a CONTINUATION MARK, not text. abcjs strips it too — its fourth
   * syllable is "la", not "la\" — so this is not mode-split.
   */
  private takeLyricLine(content: string, offset: number, builder: ScoreBuilder): Syllable[] {
    const continues = /\\\s*$/.test(content)
    this.lyricContinues = continues
    const text = continues ? content.replace(/\\\s*$/, '') : content
    // AND THE MODE SPLIT IS REAL HERE, though not the one that used to be recorded.
    // Strict takes the font its MUSIC LINE started with, because that is abcjs's staff-level
    // granularity. `abcjs-extended` take the one in force at this point in the
    // source, which is Gonzato §4.1.4's per-SEGMENT reading and the standard's intent.
    // What is NOT the split any more is "strict ignores `%%vocalfont` entirely" — abcjs
    // realizes it, and its own SVG says so in one attribute.
    return parseLyricSyllables(
      text,
      offset,
      this.mode,
      isStrict(this.mode) ? builder.lineVocalFont : builder.vocalFont,
    )
  }

  private applyField(
    letter: string,
    content: string,
    start: number,
    end: number,
    /** `[M:3/4]` written INSIDE a music line, which prints where it stands. */
    inline = false,
    /** Where `content` begins in the source, when it is not just past the `K:` — see `brokenField`. */
    contentAt?: number,
  ): void {
    const value = content.trim()
    const range = sourceRange(start, end)

    if (letter === 'X') {
      // ONLY abcjs's BOOK SPLIT STARTS A TUNE — an `X:` anywhere else is `case 'X': break;`
      // (`abc_parse_header.js:557-558`). See `normalizeBook`.
      if (!this.chunkStarts.has(start)) return
      // A `%%` DIRECTIVE BEFORE THE FIRST `X:` IS THE FILE HEADER and applies to every
      // tune (ABC 2.1 §4.1). The builder holding it looks EMPTY — no `X:`, no `T:`, no
      // music — so `flush` was dropping it and `%%stretchlast 1` written above `X:1`
      // never reached the tune below it, which is 241px of `visual-wrap-02` on its own.
      //
      // …AND IT IS THE WHOLE LEADING CHUNK THAT GOES, not just an empty one. abcjs splits
      // the book on `"\nX:"` and, when that gives more than one piece and the first does
      // not itself start with `X:`, SHIFTS IT OFF — keeping only its `%%` lines, which it
      // prepends to every tune (`abc_parse_book.js:12-33`, its own "assume the top of the
      // file is intertune"). Everything else in it is DISCARDED, `T:` included.
      //
      // `isEmpty` alone was not that test: it wants no `X:`, no `T:` AND no music, so
      // `%% example / T: wed / %%example / X:1` kept its leading block as a TUNE and we
      // rendered two where abcjs renders one. A builder still holding no `X:` when an
      // `X:` arrives IS the leading chunk, whatever else it has collected.
      if (this.builder !== null && this.builder.tuneNumber === null) this.builder = null
      this.flush()
      const builder = this.ensureScore(start)
      builder.tuneNumber = Number.parseInt(value, 10) || null
      return
    }

    const builder = this.ensureScore(start)
    switch (letter) {
      case 'T':
        // ONLY A HEADER `T:` IS IN THE TOP-TEXT BLOCK. abcjs takes the title from
        // `metaText.title` and then walks `lines` while `lines[index].subtitle` holds —
        // LEADING subtitle lines only (`top-text.js:25-32`). A `T:` between two music
        // lines is a subtitle LINE, drawn where it stands, and putting it in the block
        // cost `mouse-click-01` 29.78px on every staff.
        //
        // A MID-TUNE `T:` IS A SUBTITLE LINE, drawn where it stands. It takes the same
        // road as a mid-tune `%%text`: onto `textBelow`, then onto the next system.
        // `theReverser` runs on EVERY `T:`, before `setTitle` decides which it is
        // (`abc_parse_header.js:543`).
        //
        // **AND `setTitle` BRANCHES ON `hasMainTitle`, NOT ON POSITION**
        // (`abc_parse_header.js:14-22`). A `T:` after the music is the TITLE — drawn in the
        // TOP block — when no earlier one claimed it; only the SECOND and later become
        // subtitles. A tune whose only `T:` follows its notes therefore looks exactly like
        // a tune with a header title, and we drew it as a trailing subtitle: 13.51px, on a
        // control ladder run through abcjs 6.7.0.
        /**
         * ⚠️ **AND THE TEST IS `musicStarted`, NOT `bodyStarted`.** `addSubtitle` is a bare
         * `pushLine(tune, {subtitle})` (`tune-builder.js:298-300`), so a subtitle is
         * positioned by WHERE ITS LINE LANDS — and a `T:` written after `K:` but before any
         * note is line 0, ahead of the staff. `bodyStarted` is set by the `K:` itself, so it
         * sent that shape BELOW the music: abcjs draws it at y 80.34 against our 165.13, and
         * the page was 44px short. `musicStarted` is the narrower flag and already exists
         * for exactly this distinction — see its own note.
         *
         * Measured on six rungs: only this one moves. A `T:` in the header, one after the
         * music, one between two music lines and a tune whose ONLY `T:` follows its notes
         * are all exact either way.
         */
        /**
         * ⚠️ **AND A `%%text` BLOCK ALREADY STANDING BEFORE THE MUSIC IS A LINE TOO, SO THE
         * SUBTITLE GOES AFTER IT.** `addSubtitle` is `pushLine(tune, {subtitle})`
         * (`tune-builder.js:298-300`) — it APPENDS, so its position is simply "after
         * whatever lines exist", and a `%%text` before the music has already pushed one
         * (`draw/draw.js` walks them in order). Sending it to `titles` puts it in the TOP
         * BLOCK, which is drawn before every nonMusic line whatever the source said.
         *
         * Measured through abcjs 6.7.0, one variable per rung — only the first moves:
         *
         *     %%text then T:, no music before   ours 260.05  abcjs 257.32   ← 2.73px
         *     %%text then T:, MUSIC before      same
         *     T: then %%text, no music before   same
         *     T: alone / %%text alone           same
         *
         * The reversed-source rung is what named it: `T:` then `%%text` gives 260.05 in BOTH
         * engines — **our wrong answer for the forward order is exactly our right answer for
         * the reversed one**, which says we were emitting one fixed order rather than the
         * source's.
         *
         * ⚠️ **NO GOLDEN COVERS THIS SHAPE.** `svg-bytes` is 0 of 685 and 0 of 356 and stayed
         * there: every corpus `%%text` has music before it, which is the case that already
         * worked. A GATE'S REACH IS A PROPERTY OF ITS ENUMERATION.
         */
        // …and the clause's own BLOCK, so the declaration below cannot be reached from a
        // sibling `case` — `noSwitchDeclarations`, and the only one in the file.
        {
        const beforeMusicBlock = !builder.musicStarted && builder.textAbove.length > 0
        if ((builder.musicStarted || beforeMusicBlock) && builder.titles.length > 0) {
          // …**AND IT GOES THROUGH `parseFontChangeLine` LIKE THE TITLE DOES** — see
          // `FreeTextBlock.rich`. `setTitle` splits the fonts BEFORE it branches.
          const rich = parseFontChangeLine(theReverser(decodeTextString(value)), builder.setfont)
          const block: FreeTextBlock = {
            lines: [theReverser(decodeTextString(value))],
            align: 'center',
            role: 'subtitle',
            rich,
            sourceRange: range,
            ...this.dropVskipBeforeSubtitle(),
          }
          if (beforeMusicBlock) builder.textAbove.push(block)
          else builder.textBelow.push(block)
        } else {
          const carried = this.dropVskipBeforeSubtitle()
          // `T: C: O: A: P:` all run through `parseFontChangeLine`
          // (`abc_parse_header.js:484-541`), so any of them may come back as phrases.
          builder.titles.push(
            parseFontChangeLine(theReverser(decodeTextString(value)), builder.setfont),
          )
          builder.titleRanges.push(range)
          builder.titleVskips.push(carried.vskip)
        }
        }
        return
      case 'C':
        builder.composer = parseFontChangeLine(decodeTextString(value), builder.setfont)
        builder.recordField('composer', range)
        return
      case 'R':
        builder.rhythm = decodeTextString(value)
        builder.recordField('rhythm', range)
        return
      case 'O':
        builder.origin = parseFontChangeLine(decodeTextString(value), builder.setfont)
        builder.recordField('origin', range)
        return
      // `A:` — the author of the words, a row of its own in `composerfont`.
      case 'A':
        builder.author = parseFontChangeLine(decodeTextString(value), builder.setfont)
        builder.recordField('author', range)
        return
      /**
       * **THE BOTTOM-TEXT FIELDS** — `abc_parse_header.js:464-503`'s `metaTextHeaders`.
       * `N:`, `H:` and `W:` are the multi-line ones and ACCUMULATE, one entry per field
       * line; the rest are single and the last one written wins.
       *
       * `W:` is the UNALIGNED words — a whole verse printed under the tune — and is a
       * different field from `w:`, the aligned lyric that sits under its own notes.
       */
      case 'B':
        builder.book = parseFontChangeLine(decodeTextString(value), builder.setfont)
        builder.recordField('book', range)
        return
      case 'S':
        builder.source = parseFontChangeLine(decodeTextString(value), builder.setfont)
        builder.recordField('source', range)
        return
      case 'D':
        builder.discography = parseFontChangeLine(decodeTextString(value), builder.setfont)
        builder.recordField('discography', range)
        return
      case 'Z':
        builder.transcription = parseFontChangeLine(decodeTextString(value), builder.setfont)
        builder.recordField('transcription', range)
        return
      case 'N':
        builder.notes.push(parseFontChangeLine(decodeTextString(value), builder.setfont))
        builder.recordField('notes', range)
        return
      case 'H':
        builder.history.push(parseFontChangeLine(decodeTextString(value), builder.setfont))
        builder.recordField('history', range)
        return
      case 'W':
        builder.unalignedWords.push(parseFontChangeLine(decodeTextString(value), builder.setfont))
        builder.recordField('unalignedWords', range)
        return
      case 'M': {
        /**
         * `setMeter`'s own warning — `warn(e, line, 0)` over the field's VALUE, comment
         * stripped and trimmed (`abc_parse_header.js:132-134`) — and in strict its answer,
         * which is no meter at all. See `meterTerms`.
         */
        const meterAt =
          (contentAt ?? start + (inline ? 3 : 2)) + (content.length - content.trimStart().length)
        const meterText = (content.includes('%') ? content.slice(0, content.indexOf('%')) : content).trim()
        const meterOf = (): Meter | null =>
          parseMeter(value, isStrict(this.mode), (message) =>
            this.warn('meter', message, sourceRange(meterAt, meterAt + meterText.length), 0),
          )
        if (builder.bodyStarted) {
          // A STANDALONE `M:` ON A CONTINUED LINE DRAWS WHERE IT STANDS, and that is a
          // THIRD case rather than a variant of either other one.
          //
          // The discriminator is which of abcjs's two parsers ever sees the field. A `M:`
          // on a fresh line is taken by the HEADER parser, which only fills
          // `multilineVars.meter` for the next `startNewLine` — its `letter_to_body_header`
          // arm is never reached, probed and confirmed silent. After a `\` continuation the
          // line is fed to `parseMusicLine` instead, which DOES reach that arm, and it runs
          // `appendStartingElement('meter', …)` on a line whose voice already holds notes —
          // so the meter is pushed onto the end of the music so far, mid-system.
          //
          // Measured on `S8-layout` X:812, whose `"Em"ABc def |\` is followed by `M: 9/8`:
          // abcjs draws `timeSignature x=207.51 w=10.93` straight after that bar at 196.51.
          // Ours parked it for the next line, where the tune's own `M: 6/8` overwrote it,
          // and the 9/8 was lost outright — 20.12px of every notehead on the system.
          //
          // `this.lineContinued` still holds the PREVIOUS line's flag here: a field line
          // returns from `parseLine` before the music path reassigns it.
          if (inline && this.inlineFieldAtLineStart && builder.declaredVoiceId !== null) {
            builder.setStaffMeterForNextLine(meterOf(), range)
            builder.voice.retakeLineMeter()
          } else if (inline || this.lineContinued || this.continueAll) {
            builder.voice.setMeterChange(meterOf(), range, inline)
          } else builder.voice.setMeterForNextLine(meterOf(), range)
          return
        }
        builder.meter = meterOf()
        builder.meterSourceRange = range
        if (!builder.unitExplicit) builder.unitNoteLength = defaultUnitLength(builder.meter)
        return
      }
      case 'L': {
        const unit = parseUnitLength(value)
        if (!unit) {
          this.warn('malformed-field', `L: expected a fraction, got "${value}"`, range)
          return
        }
        builder.unitNoteLength = unit
        builder.unitExplicit = true
        return
      }
      case 'P': {
        // A body `P:` labels the part that starts here. A header `P:` is a part ORDER,
        // a different feature — it closes the top-text block in `partsfont` — and it is
        // the LAST row abcjs writes there (`top-text.js:73-77`), for 24px.
        if (builder.bodyStarted && value.trim() !== '') {
          if (inline && this.inlineFieldAtLineStart && this.inlineFieldOnContinuedLine)
            this.heldForNextLine.push(() => builder.voice.setPartLabel(value.trim(), range))
          else builder.voice.setPartLabel(value.trim(), range)
        } else if (!builder.bodyStarted) {
          builder.partOrder = parseFontChangeLine(decodeTextString(value), builder.setfont)
          builder.recordField('partOrder', range)
        }
        return
      }
      case 'Q': {
        // A mid-tune `Q:` sets the TUNE's tempo, not a tempo change at that point, because
        // that is what abcjs models: `tune.metaText.tempo` is tune-level wherever the field
        // sits, and its layout puts the mark at the head of the first system. Verified on
        // `frere-jacques`, whose only `Q:` is on line 21 and whose tempo element abcjs
        // emits on system 1, ahead of music that PRECEDES the field in the source.
        //
        // First one wins, matching abcjs's `if (!tune.metaText.tempo)`.
        //
        // A SECOND `Q:` IS NOT DROPPED, and that deferral is closed — the two paragraphs
        // below are what closed it. This used to read "a second `Q:` is dropped rather
        // than drawn as a tempo CHANGE in place… modelling one means a `tempoChange` on
        // Measure plus a renderer path with nothing to gate it." Both exist.
        // THE FIRST ONE ANYWHERE becomes the tune's, drawn at the head of system 1.
        // EVERY LATER ONE is an ordinary element in its own voice's stream, printed where
        // it stands — `synth-flattener-31` has four across three voices and abcjs draws
        // all five marks.
        //
        // …AND AN INLINE `[Q:]` IS THE TUNE'S TEMPO FOR THE PAGE AND NOT FOR THE CLOCK.
        // Measured on a control pair rather than read: abcjs DRAWS a head tempo mark for
        // `[Q:1/4=129]CDEF` — `data-name="tempo"` is in its SVG — and its `setUpAudio`
        // reports `tempo: 180`, the default, where the standalone `Q:1/4=129` form reports
        // 129. `metaText.tempo` is set by the FIELD parser and an inline field never
        // reaches it, so the mark is drawn from the element and the clock never hears it.
        // It still changes the tempo where it stands, so it is recorded as a change too —
        // `tempoInline` is what lets audio take the one and not the other.
        const setTempo = (): void => {
          const change = (): void =>
            builder.voice.setTempoChange(parseTempo(value, builder.printTempo === false), range)
          if (inline && this.inlineFieldAtLineStart && this.inlineFieldOnContinuedLine)
            this.heldForNextLine.push(change)
          else change()
        }
        if (builder.tempo === null) {
          builder.tempo = parseTempo(value, builder.printTempo === false)
          builder.tempoSourceRange = range
          builder.tempoInline = inline
          if (inline && builder.bodyStarted) setTempo()
        } else if (builder.bodyStarted) setTempo()
        return
      }
      case 'w': {
        /**
         * **A `w:` BEFORE ANY MUSIC IS A WARNING AND THE WORDS ARE DROPPED.**
         * `if (!line) { warn("Can't add words before the first line of music", line, 0);
         * return }` (`abc_parse.js:223`) — `line` being the last music line, so this fires
         * in the header and before the first note of the body alike.
         *
         * ⚠️ **AND THE TEXT abcjs SHOWS IS THE LITERAL `SPACE`**, because it hands `warn` the
         * EMPTY line it just failed to find and the formatter renders an empty string that
         * way. Reproduced rather than tidied: the format is as much of the contract as the
         * wording. Ours added the words to a voice with no music and said nothing.
         */
        if (!builder.beganMusic) {
          this.warn(
            'lyrics-before-music',
            "can't add words before the first line of music",
            sourceRange(start, end),
          )
          return
        }
        // `w:` follows the music line it belongs to. Offset by 2 for the `w:` prefix.
        // `takeLyricLine` also sets `lyricContinues` from a trailing `\`.
        builder.voice.addLyricLine(this.takeLyricLine(content, start + 2, builder))
        return
      }
      case 'V': {
        // `V:1 clef=treble name="..."` — the id is the first token; the rest is voice
        // configuration. `clef=`, `octave=`, `middle=`, `stafflines=`, `name=`, `subname=`
        // `style=` and `transpose=` are read. `transpose=` is SOUNDING-ONLY — abcjs's
        // renderer has zero references to it — which is why `middle=` guards on its
        // PRESENCE rather than combining with it.
        const id = value.split(/\s+/)[0]
        if (!id) return
        // In the header a `V:` only DECLARES. Only a `V:` in the body switches the
        // current voice — otherwise `V:1` / `V:2` in the header left voice 2 current and
        // every note landed in it.
        builder.declareVoice(id, mergesStaff(value))
        if (builder.bodyStarted) {
          builder.selectVoice(id)
          // …**AND AN INLINE ONE OPENS A LINE EVEN FOR THE VOICE ALREADY CURRENT**, unless
          // this line continues the one above it. abcjs's second mechanism — see
          // `VoiceBuilder.inlineVoiceField`, which is NOT the same as `switchedTo`.
          if (inline) builder.voice.inlineVoiceField(this.lineIsContinuation)
          builder.beganMusic = true
        }
        const octave = octaveModifier(value)
        if (octave !== null) builder.voiceFor(id).octaveShift = octave
        // `V:… transpose=-2` — SOUNDING only, and abcjs takes the sign from the token
        // rather than from a `+`: `tokens[0].intt` after the `=`.
        const shift = /\btranspose=\s*(-?\d+)/.exec(value)
        if (shift?.[1] !== undefined) {
          builder.voiceFor(id).transpose = Number.parseInt(shift[1], 10)
        }
        const voiceClef = parseClef(value)
        /**
         * ⚠️ **A `V:… stafflines=0` IS IGNORED, BECAUSE ABCJS'S GUARD IS FALSY.**
         * `if (multilineVars.currentVoice.stafflines) params.stafflines = …`
         * (`abc_parse_music.js:1019-1020`) — and `0` never gets past it, so the staff keeps
         * its five lines. Measured: `V:1 stafflines=0` draws all five in abcjs while
         * `K:C stafflines=0` draws NONE, because the `K:` path writes
         * `multilineVars.clef.stafflines` outright with no guard at all
         * (`abc_parse_key_voice.js:428`). **Two spellings of one setting that disagree only
         * at zero.**
         *
         * THIRD TIME ON THIS BRANCH that a declared value of 0 is not declared at all — a
         * stem's `bottom: p1 - 1` and a mezzosoprano clef's edge were the first two. Both
         * were written up as belonging to their own site; this is the rule.
         *
         * Our own doc block had reasoned the other way — "`stafflines=0` is a real value,
         * not 'unset' — it draws no staff at all — so the range test has to admit it". True
         * of the `K:` path, and an inference on the `V:` one.
         */
        const zeroDropped = /\bstafflines=0\b/i.test(value)
        if (voiceClef !== null) {
          const clef = zeroDropped ? { ...voiceClef, staffLines: DEFAULT_STAFF_LINES } : voiceClef
          const target = builder.voiceFor(id)
          /**
           * ⚠️ **A LATER `V:` CHANGES THE CLEF FROM HERE, NOT FROM THE BEGINNING.** It writes
           * the STAFF's clef, which the next line opens in (`abc_parse_key_voice.js`'s
           * `staves[staffNum].clef`, read by `startNewLine`). Ours set the VOICE's clef, so
           * `V:1 / CDEF| / V:1 clef=bass / C,D,E,F,|` redrew the first line in bass as well —
           * a part that moves to tenor clef rewrote everything before the move. A voice that
           * already holds music takes a pending CHANGE; the same clef again is no change.
           */
          if (builder.bodyStarted && !target.isEmpty) {
            const was = target.lastVoiceClef ?? target.clef ?? builder.clef
            if (JSON.stringify(was) !== JSON.stringify(clef))
              target.setClefChange(clef, range, inline, false, true)
          } else target.clef = clef
          target.lastVoiceClef = clef
        }
        const bare = zeroDropped ? null : bareStaffLines(value)
        if (bare !== null) builder.voiceFor(id).staffLineOverride = bare
        const stems = stemModifier(value)
        if (stems !== null) builder.voiceFor(id).stemDirection = stems
        /**
         * **`V:… style=` IS THE VOICE'S STANDING NOTEHEAD SHAPE** — `createVoice` appends
         * a `style` element carrying `params.style` at the head of every line of that
         * voice (`tune-builder.js:979-980`), which the engraver reads as `this.style` for
         * everything after. The comment above this arm has claimed `style=` was read since
         * the arm was written and it was not: `V:1 style=x` drew ordinary heads, 4705
         * bytes short of abcjs's.
         *
         * The same `setNoteStyle` the `K:` arm calls, and NOT inline: the element is
         * appended at the line's head, so it applies to the line the field opens.
         *
         * ✅ **AND IN abcjs IT LEAKS INTO EVERY VOICE ENGRAVED AFTER IT — REPRODUCED
         * 2026-09-09.** `this.style` is plain engraver state:
         * `pushCrossLineElems`/`popCrossLineElems` save and restore the slurs, the ties,
         * the endings, the COLOUR and the SCALE per voice, and not the style
         * (`abstract-engraver.js:92-107`); `reset()` does not clear it either. So a voice
         * with no style of its own inherits whatever the last one left, and `V:1 style=x`
         * draws x heads on the lower staff too.
         *
         * The marker here predicted a model change rather than a patch, and it was RIGHT.
         * Three rules, laddered over TEN rungs through both engines and all ten agreeing:
         * `K: style=` is GLOBAL where this read it as the voice's; a voice-line's style is
         * fixed WHEN THE LINE OPENS and a `V:` FIELD opens one; and a line with no style of
         * its own takes the running value. See `VoiceBuilder.captureLineStyle`.
         */
        const voiceStyle = styleModifier(value)
        if (voiceStyle !== null) builder.voiceFor(id).setVoiceStyle(voiceStyle)
        /**
         * **`scale=` AND `cue=` ARE ONE VALUE** — `voiceScale`. `cue=on` is `0.6` and
         * ANYTHING ELSE IS `1` (`abc_parse_key_voice.js:809-815`), so `cue=off` declares a
         * scale rather than clearing one, which is why the two arms are ordered: a `cue=`
         * written after a `scale=` overrides it, exactly as abcjs's switch does.
         */
        const voiceScale = /(?:^|\s)scale=([\d.]+)/i.exec(value)?.[1]
        if (voiceScale !== undefined && Number.isFinite(Number(voiceScale)))
          builder.voiceFor(id).setVoiceScale(Number(voiceScale))
        const cue = /(?:^|\s)cue=(\S+)/i.exec(value)?.[1]
        if (cue !== undefined) builder.voiceFor(id).setVoiceScale(cue === 'on' ? 0.6 : 1)
        const name = voiceLabel(value, ['name', 'nm'])
        if (name !== undefined) builder.voiceFor(id).name = name
        const subname = voiceLabel(value, ['subname', 'sname', 'snm'])
        if (subname !== undefined) builder.voiceFor(id).subname = subname
        /**
         * **AND THE FIELD OPENS THE VOICE-LINE — AFTER ITS OWN MODIFIERS, NOT BEFORE.**
         * `createVoice` appends the `style` and `scale` elements from `params`, which is
         * built once the whole field has been read (`tune-builder.js:965-991`). So a
         * `[K: style=]` on the line this field introduces is already too late for it —
         * while the field's OWN `style=`/`scale=` are in time. Opening first read
         * `V:1 scale=1.5`'s line as unscaled.
         */
        if (builder.bodyStarted) builder.openVoiceLine(id)
        if (builder.bodyStarted && !inline) builder.voiceFor(id).openedByVoiceField = true
        return
      }
      case 's': {
        // `s:` — decorations aligned under the music line, ABC 2.1 §8.2. Same token
        // grammar as `w:`, so the same splitter reads it.
        //
        // THE MODE SPLIT IS THE POINT. abcjs reads `s:` with its `w:` parser and pushes the
        // tokens onto `el.lyric` (`parse/abc_parse.js:317-395`), printing `!trill!` as a
        // lyric syllable — its own TODO at `:325` calls this out. Strict reproduces that by
        // handing the line to the lyric path, where an `s:` after a `w:` becomes the next
        // verse, which is what abcjs's `el.lyric.push` does. The other modes place them.
        const tokens = this.takeLyricLine(content, start + 2, builder)
        if (isStrict(this.mode)) builder.voice.addLyricLine(tokens, true)
        else builder.voice.addSymbolLine(tokens)
        return
      }
      /**
       * `[I:MIDI drumon]` — an INLINE instruction is a directive, in every mode.
       *
       * abcjs routes it unconditionally: `case "[I:": parseDirective.addDirective(…)`
       * (`abc_parse_header.js:353`), in the same switch as `[M:` and `[K:`. Nothing here
       * reached it — an inline field only dispatches on its LETTER and there was no `I`
       * arm — so `flatten-drum`'s `|[I:MIDI drumon]z4|` was silently dropped and the drum
       * track stayed off for the whole of its third line.
       *
       * Deliberately INLINE ONLY. A full-line `I:` is the mode-gated case above, whose
       * reasoning is about `+:` continuations and is not this question; abcjs's
       * `letter_to_body_header` does handle one, and strict's dropping it is a separate
       * open divergence with no case behind it yet.
       */
      case 'I': {
        if (inline) this.applyDirective(value, start, end)
        return
      }
      case 'U': {
        // `U:t = !tenuto!` — a single character standing for a decoration. The definition
        // is normally `!name!`; the delimiters are stripped so it joins the same namespace
        // the long form uses, and abcjs accepts `+name+` for the same thing.
        const define = /^\s*(\S)\s*=\s*(.+?)\s*$/.exec(value)
        const symbol = define?.[1]
        const body = define?.[2]?.replace(/^[!+]|[!+]$/g, '')
        if (symbol !== undefined && body !== undefined && body !== '') {
          this.ensureScore(start).userSymbols.set(symbol, body)
        }
        return
      }
      case 'K': {
        // `K:HP` and `K:Hp` run `addDirective("bagpipes")` (`abc_parse_key_voice.js:240, 250`).
        if (parseKey(value).bagpipe !== undefined) builder.bagpipes = true
        /**
         * **A TOKEN THE MODIFIER SWITCH DOES NOT RECOGNISE IS A WARNING** — `K:cm` is no key
         * at all (`getKeyPitch`'s lowercase cases are COMMENTED OUT), C major drawn, and one
         * warning, which is why that fixture renders byte-identically while saying nothing.
         * `unknownKeyParameters` walks abcjs's own consumption to find them; see it.
         *
         * The text such a warning points into is the FIELD's VALUE — `cm` alone, not the
         * `K:cm` line — and `start` is the FIELD's own start, so the value begins two
         * characters in, past the `K:`. The COLUMN travels with the diagnostic because two
         * of them can stand on adjacent characters and neither is findable by its text.
         */
        // …**AND AN INLINE FIELD'S VALUE BEGINS ONE CHARACTER LATER** — `[K:` against `K:`.
        // The mid-tune `[K:C clef=x]` reported its context as `:C clef=` for abcjs's
        // `C clef=x`, which is the whole span shifted by one.
        const valueAt = contentAt ?? start + (inline ? 3 : 2)
        for (const bad of unknownKeyParameters(content))
          this.warn(
            bad.expectedClef === true ? 'expected-clef-name' : 'unknown-parameter',
            bad.expectedClef === true
              ? `expected clef name: ${bad.token}`
              : `unknown parameter: ${bad.token}`,
            sourceRange(valueAt, valueAt + content.length),
            bad.column,
          )
        // `style=` rides on K: and sets the notehead shape for everything that follows,
        // until the next one — `[K: style=harmonic]`, then `[K: style=normal]` to end it.
        // It is voice state, not a property of the K: field.
        /**
         * ⚠️ **AND IT IS GLOBAL, NOT THIS VOICE'S.** `multilineVars.style` is read by every
         * voice-line that opens after it (`abc_parse_music.js:1008-1009`), so a header
         * `K:C style=rhythm` over two voices reaches BOTH — measured, and it reached only
         * the first here. The line it is written in keeps whatever it opened with, which
         * is why a mid-line one needs no deferral of its own any more.
         */
        const keyStyle = styleModifier(value)
        if (keyStyle !== null) builder.setGlobalStyle(keyStyle)
        /**
         * **THE FIRST `K:` OF A TUNE IS NEVER A KEY CHANGE, WHATEVER STOOD ABOVE IT.**
         * abcjs's guard is `!multilineVars.is_in_header` (`abc_parse_header.js:509`), and
         * `is_in_header` is cleared by the `K:` ITSELF and by nothing else — where
         * `bodyStarted` is also set by MUSIC, which strict makes of a `+:` prose line.
         * `frere-jacques` is that tune: its prose stands above its `K:C`, and reading
         * `bodyStarted` here put a `keySignature` element in the stream that abcjs keeps
         * on the staff. The METER is the other way round and stays on `bodyStarted` —
         * abcjs's `M:` arm tests `hasBeginMusic()`, which the prose does satisfy.
         */
        if (builder.sawKey) {
          /**
           * **A STANDALONE `K:` BEFORE ANY MUSIC RESTAMPS THE CURRENT VOICE'S STAFF KEY,
           * AGAINST THE `K:`-CLEF.** `appendStartingElement` lands on
           * `staff[tune.staffNum].key` while that voice is still empty
           * (`parse/tune-builder.js:294`), and it is positioned by `multilineVars.clef`,
           * which only a `K:`'s own `clef=` writes. See `Score.firstLineKeyClef` — the
           * ladder that pins it is in `CHECKPOINT-2026-08-14.md`.
           */
          if (!inline && !builder.musicStarted)
            builder.firstLineKeyClef = {
              voiceId: builder.lastVoiceId,
              clef: clefWith(builder.clef, value),
            }
          // A style-only K: must not touch the key. `parseKey` reads the first token and
          // falls back to C for anything that is not a key letter, so passing it
          // `style=harmonic` would silently transpose the rest of the tune to C major.
          // A MID-TUNE CLEF. `K:C clef=bass` and `[K: bass]` both land here, and abcjs
          // prints the new clef where it stands AND at the head of every system after it.
          const midClef = parseClef(value)
          // …and an INLINE change is PITCHED for the field's own clef or for TREBLE, never
          // for the voice's — see `Measure.keyChangeClef`.
          /**
           * ⚠️ **A KEY abcjs DOES NOT RECOGNISE STILL CHANGES THE KEY — TO THE ONE ALREADY
           * IN FORCE.** `transpose.keySignature` returns `multilineVars.key` for any
           * spelling missing from its table and only `.mode` is overwritten
           * (`abc_parse_key_voice.js:314-317`), so the assignment happens, an element is
           * emitted, and the signature it draws is the OLD one. 37 of the 147
           * (root, accidental, mode) groups are such spellings.
           *
           * ✅ PROVEN, and the first attempt got it wrong in an instructive way: skipping
           * the change outright drew NOTHING at the `[K:]`, where abcjs REDRAWS two sharps
           * after `K:D` and two flats after `K:Bb`. "abcjs ignores it" and "abcjs applies
           * the key it already had" look identical in the model and differ on the page.
           */
          if (hasKeySpec(value))
            builder.voice.setKeyChange(
              abcjsKeepsKey(parseKey(value)) ? builder.key : parseKey(value),
              range,
              // …the clef the last `K:` NAMED, not the voice's — abcjs's `multilineVars.clef`,
              // which a `V:` never writes. Treble until a `K:` says otherwise, which is
              // `ragtime-nightingale`'s bass staff; `[K:D clef=bass][K:Bb]` pitches the Bb
              // in bass. Measured 2026-09-24.
              inline ? (midClef ?? builder.clefInForce) : undefined,
              inline,
              builder.keywarn,
            )
          if (midClef !== null) {
            builder.clefInForce = midClef
            builder.voice.setClefChange(midClef, range, inline)
          } else if (staffLinesWritten(value) || middleLineOverride(value) !== null) {
            /**
             * **A `K:` MODIFIER WITH NO CLEF NAME STILL MOVES THE RUNNING CLEF.**
             * `parseKey`'s inner switch writes `multilineVars.clef.stafflines` /
             * `.verticalPos` outright (`abc_parse_key_voice.js:409-438`), and
             * `startNewLine` copies that object — so `[K:C stafflines=1]` opens its line
             * with ONE staff line. Nothing is DRAWN, because
             * `appendStartingElement('clef', …)` is guarded on `result.foundClef` and only
             * a clef NAME sets it. See `Measure.clefChangeSilent`.
             *
             * ⚠️ **AND IT IS BUILT ON THE RUNNING CLEF, NOT THE HEADER'S** —
             * `builder.clef` stops moving once the body opens, so reading it would put a
             * `[K:C stafflines=1]` after a `[K:C bass]` back into treble.
             */
            const changed = clefWith(builder.clefInForce, value)
            builder.clefInForce = changed
            builder.voice.setClefChange(changed, range, inline, true)
          }
          // A MID-TUNE `K: octave=` is GLOBAL and takes effect from here. abcjs reads it
          // per note as the fallback under the voice's own `octave=`, so `parse-note-id-01`
          // — whose second half is written an octave lower on purpose — printed 27.1px
          // (seven steps, one octave) below abcjs's.
          const midOctave = octaveModifier(value)
          if (midOctave !== null) builder.keyOctave.value = midOctave
          return
        }
        // **AND AN UNPARSEABLE `K:` LEAVES THE KEY IN FORCE**, exactly as the mid-tune arm
        // above already did: abcjs's `getKeyPitch` finds nothing in `cm`, a bare `K:` or a
        // `K: style=harmonic`, so `multilineVars.key` is never written and stays what it
        // was — `none` at the head of a tune, and the previous key after one. This side
        // reset it to C major, which is a DIFFERENT key that happens to print the same.
        /**
         * …and the same rule for the key the BUILDER carries, **but only once a key is in
         * force**. `sawKey` is the difference and it is the whole subtlety: an unrecognised
         * spelling keeps the key in force, and in a HEADER there is none — abcjs assigns
         * its seed, which is what `keyFifths` reports for these. Guarding the header too
         * left `K:C#lyd` drawing NOTHING against abcjs's five sharps, which is how the two
         * cases were told apart.
         */
        if (hasKeySpec(value) && !(builder.sawKey && abcjsKeepsKey(parseKey(value))))
          builder.key = parseKey(value)
        builder.keySourceRange = range
        // `K:C bass` sets the tune's clef; a `V:… clef=` still overrides it per voice.
        builder.clef = clefWith(builder.clef, value)
        // …and the RUNNING clef opens on the header's. See `clefInForce`.
        builder.clefInForce = builder.clef
        /**
         * **`transpose=` RIDES ON `K:` TOO, AND IT IS THE SAME SWITCH.** abcjs's clef
         * modifiers are read by ONE function for both fields, and its `case "transpose"`
         * writes `multilineVars.clef.transpose` outright (`abc_parse_key_voice.js:411-418`)
         * — which is why a `K:C transpose=2` staff reports `clef.transpose: 2` where the
         * page is unmoved: the renderer never reads it and only the synth does.
         *
         * ✅ **RETIRED 2026-09-16 — THE DIVERGENCE THIS PREDICTED DOES NOT EXIST**, and the
         * measurement that "confirmed" it could not have failed. This marker said a voice
         * DECLARED after such a `K:` takes the clef's copy in abcjs (`:514-515`) "where
         * here it would take its own default", and carried "✅ MEASURED 2026-09-08:
         * byte-identical in both engines" — but that was `zzledger`'s SVG, and the line
         * above says why it is mute: **`transpose` is read by the SYNTH and never by the
         * renderer.** An SVG comparison cannot see this rule at all.
         *
         * Re-measured on `getMidiFile` against abcjs 6.7.0 in WebKit: both engines
         * transpose, and agree byte for byte, on all four shapes —
         * `K: transpose=` + `V:1`, `transpose=` on the `V:` itself, the implicit voice,
         * and none. The rule is already implemented. `tests/voice-transpose-inherits.test.ts`
         * holds it, and its last row is the break that proves the probe.
         */
        const keyShift = /\btranspose=\s*(-?\d+)/.exec(value)
        if (keyShift?.[1] !== undefined)
          builder.voiceFor(builder.lastVoiceId).transpose = Number.parseInt(keyShift[1], 10)
        const keyOctave = octaveModifier(value)
        if (keyOctave !== null) builder.keyOctave.value = keyOctave
        // …and the header's fonts are frozen here, which is `is_in_header` going false.
        builder.headerFonts ??= { ...builder.fonts }
        /**
         * …and so are the four CHANGING ones, which is `setRunningFont` — see
         * `runningLineFonts`.
         *
         * ⚠️ **SEEDED WITH THE DEFAULTS, NOT WITH WHAT WAS SET.** abcjs hands
         * `setRunningFont` `multilineVars.<type>`, which is initialised to the built-in
         * font at tune start and only then overwritten by a header directive
         * (`abc_parse.js:557-562`, `abc_parse_directive.js:23-31`) — so it is NEVER
         * undefined, and `setLineFont`'s `if (tune.runningFonts[type])` guard passes from
         * the first line onward.
         *
         * Ours seeded from `builder.fonts`, which holds an entry only for a font the
         * SOURCE set. A tune with no header font directive therefore had
         * `runningLineFonts.vocalfont` undefined, `takeLineFonts`' `was !== undefined`
         * test failed, and the FIRST `%%vocalfont` of the body produced no delta at all —
         * so the staff never published it. `abcts-model-gaps` tunes 6 and 7 are exactly
         * that shape and nothing else in either corpus is.
         */
        builder.runningLineFonts ??= { ...DEFAULT_CHANGING_FONTS, ...builder.fonts }
        builder.bodyStarted = true // K: ends the header.
        builder.sawKey = true // …and this is abcjs's `is_in_header`, which ONLY a `K:` clears.
        return
      }
      // `G:` — the tune's GROUP. abcjs records it in `metaText`/`metaTextInfo`
      // (`abc_parse_header.js:469`) and neither `TopText` nor `BottomText` ever reads it,
      // so it is a position with no ink. The range is recorded because `metaTextInfo` is
      // where a host looks for it; the TEXT is not held, which is the same gap `metaText`
      // has for every field but `title`.
      case 'G':
        builder.group = parseFontChangeLine(decodeTextString(value), builder.setfont)
        builder.recordField('group', range)
        return
      default:
        if (!KNOWN_FIELDS.includes(letter)) {
          this.warn('unknown-field', `unknown information field "${letter}:"`, range)
        }
        return
    }
  }

  // **DECIDED, NOT DEFERRED: this lexer BUFFERS a line's tokens where a streaming lexer
  // streams.** It costs nothing at ABC line lengths and makes the lookahead in note
  // assembly (octave marks, then length) plain indexing instead of a peek/rewind
  // protocol. Nothing a caller can observe distinguishes the two, so there is no
  // measurement that would reopen it.
  /** Whether the music line just read ended with a `\`, so the next continues it. */
  private lineContinued = false
  /**
   * abcjs's `this.lineContinuation` as the CURRENT music line is scanned — whether this
   * line continues the one above it. Read by the inline `[V:` arm; see `switchedTo`.
   */
  private lineIsContinuation = false
  /** `%%continueall` — every music line continues (`abc_parse_directive.js:966`). */
  private continueAll = false
  /**
   * abcjs's `startLine` for the inline field being applied — `delayStartNewLine`, true
   * before the line's first music on a line that does not continue the one above
   * (`abc_parse_music.js:119-159`). See `setStaffMeterForNextLine`.
   */
  private inlineFieldAtLineStart = false
  /** …and whether that line CONTINUES the one above, so no `startNewLine` will run for it. */
  private inlineFieldOnContinuedLine = false
  /**
   * **`partForNextLine` AND `tempoForNextLine`** — an inline `[P:]` or `[Q:]` at a line's start
   * is held for the next `startNewLine` (`abc_parse_header.js:373-376, 390-395`). On a line
   * that continues the one above there is none, so it waits for the line after — abcjs puts
   * `CDEF|\` / `[Q:1/4=90]GABc|` / `cdef|`'s tempo on `cdef`. Replayed when that line opens.
   */
  private heldForNextLine: (() => void)[] = []
  /** The line being scanned is the tune's FIRST music line — see `musicHasBegun`. */
  private scanningFirstMusicLine = false
  /**
   * abcjs's `hasBeginMusic()` for a directive read NOW. Ours opens the first music line when
   * the scan starts; abcjs opens it at the first music token, so an inline `[I:…]` before
   * that token still finds no music — `[I:MIDI program 40]CDEF|` is a TUNE setting.
   */
  private musicHasBegun(builder: ScoreBuilder): boolean {
    return builder.beganMusic && !(this.inlineFieldAtLineStart && this.scanningFirstMusicLine)
  }

  private scanMusic(start: number, end: number, continued = false): void {
    // ⚠️ **AN INLINE `[V:` OPENS A LINE ON A NON-CONTINUED LINE, WHATEVER THE VOICE.** See
    // `VoiceBuilder.switchedTo`: abcjs's gate is `delayStartNewLine && !this.lineContinuation`
    // and the flag is set by ANY inline `[V:`, a repeat of the current voice included
    // (`abc_parse_music.js:151-159`). This is the half of it the field arm needs.
    this.lineIsContinuation = continued
    const builder = this.ensureScore(start)
    // Music ENDS the header, not just `K:`. Normally the two coincide; they come apart
    // when a line before the `K:` is scanned as music, which strict mode does to `+:`
    // because abcjs does. abcjs agrees: `frere-jacques`'s `M:4/4` sits on line 14 and its
    // time signature is printed on system 3, so the `+:` prose on line 8 had already made
    // every later field a mid-tune one.
    builder.headerFonts ??= { ...builder.fonts }
    builder.bodyStarted = true
    // …AND `musicStarted` IS THE NARROWER ONE. `bodyStarted` is also set by `K:`, which
    // ends the HEADER; abcjs's `hasBeginMusic()` asks whether a MUSIC LINE has been read,
    // and that is a different moment. `%%MIDI program 3` written on the line after `K:C`
    // and before the first note is a TUNE setting to abcjs and a mid-tune element to
    // anything that reads `bodyStarted` — `flatten-decorations` is exactly that shape.
    builder.musicStarted = true
    this.scanningFirstMusicLine = !builder.beganMusic
    builder.beganMusic = true
    // THE VOCALFONT A LYRIC DRAWS IN IS THE ONE IN FORCE WHEN ITS MUSIC LINE BEGAN, not
    // when its `w:` line was read. `%%vocalfont` is a CHANGING font
    // (`abc_parse_directive.js:1022-1030`): it always writes `multilineVars.vocalfont`, and
    // writes `tune.formatting` only in the header. The mid-tune value reaches the drawing
    // through the STAFF — `params.vocalfont` on the `abcstaff`
    // (`abc_parse_music.js:1000-1001`), applied by
    // `staffgroup.getTextSize.updateFonts(abcstaff)` (`abstract-engraver.js:143`) — so its
    // granularity is the music LINE, and it takes effect from the next one.
    //
    // Measured three ways on abcjs itself: a header `%%vocalfont Helvetica 24` draws every
    // syllable at 32; the same directive between two music lines draws 17,17,17,17 then
    // 32,32,32,32; and Gonzato's fixture, whose music all precedes its directives, draws
    // every syllable at the DEFAULT 17 however many `%%vocalfont` lines follow.
    /**
     * ⚠️ **AND THE SNAPSHOT IS TAKEN PAST THE LINE'S LEADING INLINE HEADERS, NOT AT ITS
     * FIRST CHARACTER.** abcjs's own comment says so where it calls `startNewLine`:
     * *"Wait until here to actually start the line because we know we're past the inline
     * statements"* (`abc_parse_music.js:143-157`) — the call sits in the ELSE arm of
     * `letter_to_inline_header`, so every `[…:…]` at the head of a line is read BEFORE the
     * line's `params` are built and every one after the first music element is read after.
     *
     * `[I:` routes straight to `addDirective` (`abc_parse_header.js:353`), so an inline
     * font directive is subject to exactly that split. Measured both ways on abcjs:
     * `C D [I:vocalfont Times-Roman 20] E F` draws its lyric at 17 and
     * `[I:vocalfont Times-Roman 20] C D E F` at 27, on the first line of a tune and on a
     * later one alike — 11.07px of page each. Ours took the snapshot before any token was
     * read, so the directive could only reach the NEXT line.
     *
     * A line of nothing but inline headers never reaches the else arm in abcjs either; it
     * fires here after the loop instead, because `beginMusicLine` is our own bookkeeping
     * and a line that opens none is not a shape abcjs has to model.
     */
    if (!continued) {
      builder.voice.beginMusicLine()
      const held = this.heldForNextLine
      this.heldForNextLine = []
      for (const apply of held) apply()
    }
    /**
     * ⚠️ **BOTH FONT SNAPSHOTS ARE DEFERRED, AND `beginMusicLine` IS NOT.** Deferring the
     * WHOLE block — the shape abcjs has — costs `flatten-treble-8` an octave on its first
     * note: `beginMusicLine` is OUR bookkeeping, not abcjs's, and the voice's clef is bound
     * by it, so running it past a `[V:1]` binds the wrong line's clef.
     *
     * The two that do move are `lineVocalFont` (what a lyric DRAWS in) and
     * `takeLineFonts` (what the STAFF publishes), and they move together because they read
     * the same running state. `takeLineFonts` also ADVANCES it, so it must run exactly once
     * per line — which is why this is a latch and not a re-take.
     */
    let lineFontsPending = !continued
    if (!continued) {
      builder.lineOpen = false
      builder.midLineFonts = null
    }
    const takeLineStartFonts = (): void => {
      if (!lineFontsPending) return
      lineFontsPending = false
      builder.lineVocalFont = builder.vocalFont
      builder.voice.setLineFonts(builder.takeLineFonts())
      builder.lineOpen = true
    }
    // Re-read through the builder rather than capturing: an inline `[V:2]` mid-line
    // switches which voice subsequent events belong to.
    const voice = () => builder.voice
    const lexer = new Lexer(this.src.slice(0, end), start, isStrict(this.mode))
    const tokens: Token[] = []
    for (;;) {
      const token = lexer.next()
      if (token.kind === 'eof' || token.kind === 'newline') break
      tokens.push(token)
    }

    let i = 0
    let pendingAccidental: Accidental | null = null
    let accidentalStart: number | null = null
    /** Cents from a fractional accidental (`^3/2G`), pending until the note letter. */
    let pendingMicrotone = 0
    // Tuplet state. The ratio scales SOUNDING duration only — notatedDuration keeps the
    // written value, which is the whole reason those are separate fields: a triplet
    // eighth is written as an eighth but sounds for a twelfth.
    let tupletRemaining = 0
    let tupletRatio: Rational | null = null
    let tupletNumber = 0
    let tupletGroup = 0
    /** …and whether the NEXT member is the one the `(p` stood before — see `TupletMark.opens`. */
    let tupletOpening = false

    const applyTuplet = (event: MusicEvent): MusicEvent => {
      if (tupletRemaining <= 0 || !tupletRatio) return event
      tupletRemaining--
      const opens = tupletOpening
      tupletOpening = false
      return {
        ...event,
        duration: ratMul(event.duration, tupletRatio),
        tuplet: {
          group: tupletGroup,
          number: tupletNumber,
          ...(opens ? { opens: true as const } : {}),
          // …and the member that spends the last of the count CLOSES it — see
          // `TupletMark.closes`. A group that never closes draws nothing.
          ...(tupletRemaining === 0 ? { closes: true as const } : {}),
        },
      }
    }

    /** Chord symbols, annotations and decorations bind to the next event. */
    let pending = noAttachments()
    /** `(` opens a slur on the NEXT event; `)` closes on the PREVIOUS one. */
    let pendingSlurStarts = 0
    /** `.(` / `.-` — see `Note.tieDotted`. Set by the dot, consumed by the mark it leads. */
    let pendingSlurDotted = false
    let dottedCurve = false
    let pendingGrace: GracePitch[] = []

    // ABC beaming: adjacent notes shorter than a quarter beam together. A space,
    // barline, rest, longer note, overlay boundary or end of line breaks the run.
    let beamRun: number[] = []
    const closeBeamRun = (): void => {
      /**
       * **THE GROUP RUNS TO THE `endBeam`, AND THAT IS ALWAYS A NOTE.** `getBeamGroup`
       * walks consecutive `el_type === 'note'` elements — a REST is one — and stops at the
       * first with `endBeam` (`abstract-engraver.js:381-395`), which the tune-builder only
       * ever sets on a note. So a rest BETWEEN two beamed notes is in the group and a
       * trailing one is not, and the run needs ≥ 2 NOTES rather than ≥ 2 members.
       */
      const run = [...beamRun]
      while (run.length > 0 && voice().isRestAt(run[run.length - 1] ?? -1)) run.pop()
      // …and a LEADING one is not in it either: `getBeamGroup` only opens on an element
      // with `startBeam`, which the tune-builder sets on a note.
      while (run.length > 0 && voice().isRestAt(run[0] ?? -1)) run.shift()
      if (run.filter((index) => !voice().isRestAt(index)).length >= 2) {
        const group = builder.nextBeamGroup()
        for (const index of run) voice().setBeamGroup(index, group)
      }
      beamRun = []
    }
    const beamAfterEmit = (): void => {
      const last = voice().last
      if (last === undefined || last === null) {
        closeBeamRun()
        return
      }
      // A NOTE LONGER THAN AN EIGHTH ENDS THE BEAM WHATEVER IT IS — abcjs tests the
      // duration first and unconditionally: `if (dur >= 0.25) endBeamLast(tune)`
      // (`tune-builder.js:186-187`), rest or note alike.
      if (!ratLt(last.notatedDuration, rational(1, 4))) {
        closeBeamRun()
        return
      }
      // A SHORT REST DOES NOT BREAK THE BEAM, AND DOES NOT JOIN IT EITHER.
      //
      // abcjs's chain ends `else if (hashParams.rest === undefined) { …start or extend… }`
      // (`tune-builder.js:195-203`), so a rest that reaches it falls off the end: it is
      // neither made `potentialEndBeam` nor allowed to close the run, and the beam simply
      // SPANS it. The beam's last member stays the last NOTE.
      //
      // Only an explicit break stops it, and that is the branch above this one: a space
      // sets `end_beam`, and on a REST it takes `endBeamLast` — the beam ends on the note
      // BEFORE it — where on a note it takes `endBeamHere` and the note itself closes it.
      // Both are already ours, through `closeBeamRun` at the whitespace case.
      //
      // We broke on every rest, so `(6cegczg` came out as two beamed pairs and a bracket
      // in fourteen pieces where abcjs draws one beam and three bracket paths.
      // …**AND IT IS IN THE GROUP ALL THE SAME**, because `getBeamGroup` spans every
      // consecutive `note` element and a rest is one. See `closeBeamRun`, which trims the
      // trailing ones the `endBeam` never reaches.
      beamRun.push(voice().lastIndex)
      if (last.type === 'rest') return
    }

    /**
     * A character abcjs warns "Unknown character ignored" about has been seen since the
     * last note. See the whitespace case — it swallows the beam break that a space would
     * otherwise make.
     */
    let ignoredSinceNote = false

    const emit = (event: MusicEvent): void => {
      ignoredSinceNote = false
      /**
       * ⚠️ **A DURATION NO NOTEHEAD CAN SPELL WARNS, AND THE TEST IS A TABLE.**
       * `if (el.duration < 1 && durations.indexOf(el.duration) === -1 && el.duration !== 0)
       * { if (!el.rest || el.rest.type !== 'spacer') warn("Duration not representable: " +
       * line.substring(startI, i), line, i) }` (`abc_parse_music.js:560-566`). `durations`
       * is every power of two from a half down to a 64th with up to five dots
       * (`abc_parse_settings.js:114-120`) — so under `L:1/8` a `C/16` is a 128th and warns
       * while the `C/8` beside it is a 64th and does not.
       *
       * ⚠️ **BEFORE the broken-rhythm scaling and the tuplet ratio**, which is where abcjs
       * asks: `el.duration` at this point is the WRITTEN length. And the position is the
       * end of the element's own source, TRAILING SPACE INCLUDED, because abcjs's `i` has
       * already walked past it — which is the same asymmetry that makes a note's span
       * close over its whitespace where a bar's does not.
       */
      if (event.type !== 'rest' || event.kind !== 'spacer') {
        const written = 'duration' in event ? event.duration : null
        if (
          written !== null &&
          ratLt(written, rational(1, 1)) &&
          written.numerator !== 0 &&
          !REPRESENTABLE.some((d) => d.numerator === written.numerator && d.denominator === written.denominator)
        ) {
          // …**PAST THE TRAILING SPACE**, which abcjs's note read has already consumed —
          // its `i` is one further than our range's end, and the reported text carries it.
          let end = event.sourceRange?.end
          while (end !== undefined && this.src[end] === ' ') end += 1
          if (end !== undefined)
            this.warn(
              'duration-not-representable',
              `duration not representable: ${this.src.slice(event.sourceRange?.start ?? end, end)}`,
              sourceRange(end, end + 1),
            )
        }
      }
      const broken = voice().pendingBroken
      voice().lastBroken = broken !== null
      const scaled = applyTuplet(broken ? scaleEvent(event, broken) : event)
      // A rest carries no ties and no slurs, but it still consumes the pending state so
      // they cannot leak past it.
      if (scaled.type === 'rest') {
        // A rest carries decorations, a chord symbol, annotations AND GRACE NOTES — but no
        // ties, slurs or lyrics. abcjs attaches `elem.chord` to whatever event follows the
        // `"…"`, rest included, and calls `addGraceNotes` outside its rest/note branch
        // entirely (`abstract-engraver.js:834`), so both engrave identically to a note's.
        voice().push({
          ...scaled,
          graceNotes: pendingGrace,
          decorations: pending.decorations,
          decorationSourceRanges: pending.decorationSourceRanges,
          ...(pending.extraClass === undefined ? {} : { extraClass: pending.extraClass }),
          chordSymbol: pending.chordSymbol,
          chordSymbolSourceRange: pending.chordSymbolSourceRange,
          chordFont: builder.chordFont,
          annotations: pending.annotations,
          annotationSourceRanges: pending.annotationSourceRanges,
        })
      } else {
        // Inline `!style=x!` wins for this note; otherwise the voice's standing style
        // from `K: style=` applies.
        const inline = resolveStyle(pending)
        // **THE LINE'S STYLE IS CAPTURED WHERE IT IS FIRST READ**, not where the event is
        // pushed: the event is BUILT before `push` runs, so capturing there left the first
        // note of every line on the previous value and the rest on the new one. See
        // `VoiceBuilder.captureLineStyle`.
        builder.captureVoiceLine(voice())
        const style = inline ?? voice().noteStyle
        const attached: Note | Chord = {
          ...scaled,
          ...pending,
          style,
          // …and the DECORATION's own, which is what abcjs puts on the element. See
          // `Note.styleMark`.
          ...(inline === null ? {} : { styleMark: inline }),
          slurStarts: pendingSlurStarts,
          ...(pendingSlurDotted ? { slurDotted: true } : {}),
          graceNotes: pendingGrace,
        }
        voice().push(attached)
      }
      voice().pendingBroken = null
      pending = noAttachments()
      pendingSlurStarts = 0
      pendingSlurDotted = false
      pendingGrace = []
      beamAfterEmit()
    }

    while (i < tokens.length) {
      const token = tokens[i] as Token
      // …**AND WHITESPACE DOES NOT END THE RUN**, because `letter_to_inline_header` opens
      // with `eatWhiteSpace` and consumes it as part of the attempt.
      if (token.kind !== 'inlineField' && token.kind !== 'whitespace') takeLineStartFonts()
      switch (token.kind) {
        case 'accidental': {
          /**
           * **A RUN OF ACCIDENTALS LONGER THAN ONE ACCIDENTAL IS A RETRY, NOT A SUM.**
           * abcjs's accidental set is bounded — `^`, `^^`, `_`, `__`, `=` — so `^^^^^^C`
           * makes `getCoreNote` FAIL, and `parseMusic`'s `if (i === startI)` warns "Unknown
           * character ignored" for the first character and retries one along. The net effect
           * is that the accidental actually used is the longest LEGAL SUFFIX of the run, and
           * every character before it warns:
           *
           *     ^^^^^^C   →  ^^C  and 4 warnings        ^_C  →  _C  and 1
           *     ^^^C      →  ^^C  and 1 warning         ==C  →  =C  and 1
           *     ____C     →  __C  and 2 warnings        ^^C  →  ^^C and none
           *
           * ⚠️ **OURS ACCUMULATED AND CLAMPED** — `combineAccidental` adds ±1 and clamps to
           * ±2 — so `^^^^^^C` was a silent double sharp and `^_C` a silent NATURAL, which is
           * neither abcjs's glyph nor its warning. Found by fuzzing malformed input.
           */
          if (pendingAccidental === null) {
            let run = 0
            while ((tokens[i + run] as Token | undefined)?.kind === 'accidental') run += 1
            const aux = (n: number): string => (tokens[i + n] as Token).aux ?? ''
            // The legal suffix is two IDENTICAL sharps or flats, else one character.
            const keep = run >= 2 && aux(run - 2) === aux(run - 1) && aux(run - 1) !== '=' ? 2 : 1
            for (let k = 0; k < run - keep; k += 1) {
              const dropped = tokens[i + k] as Token
              this.warn(
                'unknown-character',
                'unknown character ignored',
                sourceRange(dropped.start, dropped.start + 1),
              )
              builder.unreadable.push(sourceRange(dropped.start, dropped.start + 1))
            }
            if (run - keep > 0) {
              i += run - keep
              accidentalStart = null
              break
            }
          }
          if (accidentalStart === null) accidentalStart = token.start
          pendingAccidental = combineAccidental(pendingAccidental, token.aux)
          i++
          // A fraction directly after the accidental and BEFORE the note letter is a
          // microtone (`^3/2G`), not a duration — durations follow the note letter.
          if (
            (tokens[i] as Token | undefined)?.kind === 'digit' ||
            (tokens[i] as Token | undefined)?.kind === 'slash'
          ) {
            const fraction = this.readLength(tokens, i)
            const sign = Math.sign(pendingAccidental ?? 0)
            pendingMicrotone = Math.round(
              ((sign * fraction.factor.numerator) / fraction.factor.denominator) * 100,
            )
            /**
             * **abcjs READS EXACTLY ONE CHARACTER OF MICROTONE, AND A SECOND IS A PARSE
             * FAILURE.** `getCoreNote`'s `case '0' … case '/'` arm turns state `sharp2`
             * into `quartersharp` and moves to `pitch` (`abc_parse_music.js:1195-1217`);
             * a further digit or `/` then falls through to `return null`, the note is
             * abandoned, and the letter alone is re-read. Measured through abcjs, one
             * variable a rung:
             *
             *     ^3G      accidentals.halfsharp, name `^/G`   — a QUARTERSHARP
             *     ^/G      the same
             *     ^3/2G    plain `G`, NO accidental
             *     ^/2G     plain `G`
             *     ^1/2G    plain `G`
             *     _3/2G    plain `G`
             *
             * So the VALUE of the fraction never matters — only how many characters it
             * spans. `S3-note-syntax-tune1` named its notehead `^G` where abcjs names it
             * `G`. Strict only: ABC 2.1's numeric microtone is real, and reading it is
             * what every other mode is for.
             */
            const first = tokens[i] as Token
            const chars = fraction.next - i === 1 ? first.length : 2
            if (isStrict(this.mode)) {
              if (chars > 1) {
                pendingAccidental = null
                pendingMicrotone = 0
              } else {
                pendingMicrotone = sign * 50
              }
            }
            i = fraction.next
            // MODE-GATED SOURCE RANGE. abcjs starts a microtonal note's span at the note
            // LETTER, excluding the `^3/2` — while a plain `^G` starts at the accidental
            // and includes it. That is inconsistent with itself, and strict's job is to
            // reproduce abcjs rather than to improve on it, so the range is dropped back
            // to the letter here.
            //
            // Every other mode keeps the whole `^3/2G`, which is what the range is FOR:
            // these offsets drive editor cross-linking, and a caret inside `^3/2` must
            // identify the note it alters rather than nothing at all.
            if (isStrict(this.mode)) {
              // …and those characters belong to NOTHING, not to the note after them:
              // `getCoreNote` returned null and abcjs re-read the letter alone.
              if (accidentalStart !== null && chars > 1) {
                const upTo = (tokens[i] as Token | undefined)?.start ?? accidentalStart
                builder.unreadable.push(sourceRange(accidentalStart, upTo))
                /**
                 * …**AND abcjs WARNS ONCE PER CHARACTER.** The note is abandoned and the
                 * iteration re-reads from the accidental, so each of `^`, `3`, `/`, `2`
                 * reaches the `if (i === startI)` arm on its own
                 * (`abc_parse_music.js:579-581`). `S3-note-syntax` tune 1 raises four for
                 * `^3/2G` and eight for the pair of them.
                 */
                for (let at = accidentalStart; at < upTo; at += 1) {
                  const ch = this.src[at]
                  if (ch !== ' ' && ch !== '`')
                    this.warn(
                      'unknown-character',
                      'unknown character ignored',
                      sourceRange(at, at + 1),
                    )
                }
              }
              accidentalStart = null
            }
          }
          /**
           * ⚠️ **AND AN ACCIDENTAL WITH NO NOTE LETTER AFTER IT IS A FAILED ATTEMPT.**
           * `getCoreNote` leaves `state = 'pitch'` once it has read one, and `isComplete`
           * answers FALSE for that state — so anything but a pitch letter falls to the
           * arm's `else return null` (`abc_parse_music.js:1053-1056` and each accidental
           * case). The note is abandoned, the iteration re-reads from the accidental, and
           * every character of the attempt reaches `if (i === startI)` on its own.
           *
           * MEASURED on `[U:n=!accent!]nCDEF|`, which reaches this because abcjs has no
           * inline `U:` and reads the whole thing as music: its `=` is warning five of
           * seven, and ours held the natural pending and stamped it on the `C` four
           * characters later — `=C` where abcjs draws a plain `C`.
           *
           * Strict only. Every other mode keeps the accidental, which is what ABC 2.1 says
           * and what the `[U:]` split above is for.
           */
          if (isStrict(this.mode) && accidentalStart !== null) {
            const nextKind = (tokens[i] as Token | undefined)?.kind
            if (nextKind !== 'noteLetter' && nextKind !== 'accidental') {
              for (let at = accidentalStart; at < token.start + token.length; at += 1) {
                const ch = this.src[at]
                if (ch !== ' ' && ch !== '`')
                  this.warn(
                    'unknown-character',
                    'unknown character ignored',
                    sourceRange(at, at + 1),
                  )
              }
              builder.unreadable.push(
                sourceRange(accidentalStart, token.start + token.length),
              )
              pendingAccidental = null
              pendingMicrotone = 0
              accidentalStart = null
            }
          }
          break
        }
        case 'noteLetter': {
          voice().noteMeasureStart(accidentalStart ?? token.start)
          const built = this.buildNote(
            tokens,
            i,
            builder,
            pendingAccidental,
            pendingMicrotone,
            accidentalStart,
          )
          /**
           * ⚠️ **A DIGIT AFTER A NOTE'S LENGTH AND ITS TRAILING SPACE VOIDS THE WHOLE NOTE.**
           * `getCoreNote`'s digit case, reached in the `duration` state, consumes the
           * fraction, eats the whitespace and ties after it, and leaves `state =
           * 'broken_rhythm'` (`abc_parse_music.js:1194-1210`). The loop's next character is
           * then a digit again — and the digit case's `else return null` is what answers it.
           * The note is DISCARDED, and `parseMusic`'s `if (i === startI)` then warns
           * "Unknown character ignored" for every character of the failed attempt, one at a
           * time, retrying from each.
           *
           * MEASURED through abcjs on `C2 1 D2|`: ONE note group in the page — the `D` —
           * and three warnings, on the `C`, the `2` and the `1`. Ours drew both notes.
           * `C 1 D|` keeps its `C`, because with no length written the SPACE case returns
           * the note before any of this; and `C2 x1 D2|` keeps it too, because the `x` is a
           * rest letter and `isComplete('broken_rhythm')` is true.
           *
           * ⚠️ **THE RUN BETWEEN THEM TAKES TIES AS WELL AS SPACES** — the same while loop
           * eats `-` — so `C2-1` and `C2 - 1` are void for the same reason.
           */
          const voided = ((): number | null => {
            let hasLength = false
            for (let t = i + 1; t < built.next; t += 1) {
              const k = (tokens[t] as Token | undefined)?.kind
              if (k === 'digit' || k === 'slash') hasLength = true
            }
            if (!hasLength) return null
            let t = built.next
            let ate = false
            while (
              (tokens[t] as Token | undefined)?.kind === 'whitespace' ||
              (tokens[t] as Token | undefined)?.kind === 'tie'
            ) {
              ate = true
              t += 1
            }
            if (!ate) return null
            const k = (tokens[t] as Token | undefined)?.kind
            return k === 'digit' || k === 'slash' ? t : null
          })()
          if (voided !== null) {
            /**
             * ⚠️ **AND A `-` INSIDE THE VOIDED RUN STILL OPENS A TIE FOR THE NEXT NOTE.**
             * abcjs's retry re-reads the `-` as the head of a fresh attempt, so
             * `getCoreNote` writes `el.endTie = true` on the element it is building — and
             * `setIsInTie` is called from `el2.endTie` BEFORE the `core !== null` guard
             * (`abc_parse_music.js:494-496`), so the FAILED attempt leaves the flag set
             * behind it. `C2 -1 D2|` loses its C in both engines and still ties the D.
             * See `Note.tieLeading`.
             */
            for (let t = built.next; t < voided; t += 1)
              if ((tokens[t] as Token | undefined)?.kind === 'tie') voice().markLeadingTie()
            // Every character of the attempt, minus the spaces abcjs's own arm exempts.
            const stop = (tokens[voided] as Token).start
            for (let c = token.start; c < stop; c += 1) {
              const ch = this.src[c]
              if (ch === ' ' || ch === '\t' || ch === '`') continue
              this.warn('unknown-character', 'unknown character ignored', sourceRange(c, c + 1))
            }
            // …and resume ON the digit, which abcjs's retry reaches next and rejects too.
            i = voided
            pendingAccidental = null
            accidentalStart = null
            pendingMicrotone = 0
            break
          }
          emit(built.note)
          i = built.next
          pendingAccidental = null
          accidentalStart = null
          pendingMicrotone = 0
          break
        }
        case 'rest': {
          voice().noteMeasureStart(token.start)
          const built = this.buildRest(tokens, i, builder)
          emit(built.rest)
          i = built.next
          // A rest consumes pending accidental state rather than passing it to the next
          // note: `^2zA` used to give the unaltered `A` a microtone of 200 cents.
          pendingAccidental = null
          accidentalStart = null
          pendingMicrotone = 0
          break
        }
        case 'openBracket': {
          const built = this.buildChord(tokens, i, builder)
          // An empty `[…]` is not a musical event — emitting it would insert a phantom
          // zero-pitch chord into the stream.
          if (built.chord.pitches.length > 0) {
            voice().noteMeasureStart(token.start)
            // AFTER whatever was written before the `[` — abcjs pushes onto the same
            // `el.decoration` the outer ones are already on, so the order is source order.
            for (const d of built.innerDecorations) {
              pending.decorations.push(d)
              pending.decorationSourceRanges.push(sourceRange(token.start, token.start + 1))
            }
            emit(built.chord)
          }
          i = built.next
          pendingAccidental = null
          accidentalStart = null
          break
        }
        case 'brokenRhythm': {
          // `>` lengthens what came before and shortens what follows; `<` is the mirror.
          // Consecutive marks stack (`>>`), and the lexer emits one token per character.
          let arrows = 1
          while ((tokens[i + arrows] as Token | undefined)?.kind === 'brokenRhythm') arrows++
          if (arrows > MAX_BROKEN_RHYTHM_ARROWS) {
            this.warnAt(token, 'malformed-broken-rhythm', `${arrows} broken-rhythm marks; clamped`)
          }
          const { long, short } = brokenRhythmFactors(arrows)
          const lengthenFirst = token.aux === '>'
          const previous = voice().last
          if (previous) {
            voice().replaceLast(scaleEvent(previous, lengthenFirst ? long : short))
            voice().pendingBroken = lengthenFirst ? short : long
          } else {
            /**
             * ⚠️ **A MARK WITH NO NOTE BEFORE IT IS AN UNKNOWN CHARACTER, AND IT CONSUMES
             * ONE.** abcjs never reaches a broken-rhythm read without a note — `letter_to_note`
             * is what parses one — so the `>` falls to `if (i === startI)` and warns
             * "Unknown character ignored" for THAT CHARACTER, then `i++`
             * (`abc_parse_music.js:579-583`). Measured on `"<l">r"E|`, where abcjs warns at
             * the `>` and again at the `r`.
             *
             * Ours raised a `broken-rhythm-without-note` of its own — a code no formatter
             * maps, so it was silent — and swallowed the whole RUN of marks.
             */
            this.warn(
              'unknown-character',
              'unknown character ignored',
              sourceRange(token.start, token.start + 1),
            )
            i += 1
            break
          }
          i += arrows
          break
        }
        case 'chordSymbol': {
          const range = sourceRange(token.start, token.start + token.length)
          /**
           * ⚠️ **AN UNCLOSED QUOTE WARNS, AT THE OPENING QUOTE.** `getBrackettedSubstring`
           * reports whether it found the closer, and `letter_to_chord` warns
           * "Missing the closing quote while parsing the chord symbol" at `i` — the `"`
           * itself, not the end of the line (`abc_parse_music.js:598-604`). Our lexer stops
           * such a token at the newline, so the tell is simply that it does not end in a
           * quote.
           */
          if (this.src[token.start + token.length - 1] !== '"')
            this.warn(
              'chord-unterminated-quote',
              'missing the closing quote on a chord symbol',
              sourceRange(token.start, token.start + 1),
            )
          // `\n` IS A LINE BREAK AND `\"` A QUOTE, inside a quoted chord or annotation and
          // nowhere else — `substInChord`, applied by `getBrackettedSubstring` the moment
          // the substring is read (`abc_tokenizer.js:784-807`). It is NOT `translateString`,
          // which handles accent escapes and leaves an unknown `\x` alone: `\n` is not in
          // any of its char maps, so routing a chord through it kept the backslash.
          //
          // Ours dropped the backslash and kept the `n`, so `"C$1m$7\ntwo"` came out as the
          // single line `C$1m$7ntwo` — one chord lane where abcjs takes two, and a mark
          // four characters too wide. That one chord was the whole of `visual-misc-06`:
          // 16.92 of dx, 29.60 of ox and 18.52 of oy, all four axes exact once it is split.
          const text = substInChord(this.src.slice(token.start + 1, token.start + token.length - 1))
          if (isAnnotation(text)) {
            // …and a `;` is a row break in an annotation exactly as in a chord (`:198`).
            pending.annotations.push(decodeTextString(text).replace(/;/g, '\n'))
            pending.annotationSourceRanges.push(range)
          } else {
            // TWO CHORD SYMBOLS ON ONE NOTE STACK, they do not replace each other:
            // `if (el.chord[ci].position === ret[2]) el.chord[ci].name += "\n" + chordName`
            // (`abc_parse_music.js:200-205`). `"D""G"d` is one chord named `D\nG`, and the
            // engraver makes each LINE its own centred mark — so it takes two chord LANES
            // and the staff is 18.52px taller. A `;` inside one means the same thing
            // (`:198`).
            const name = prettifyChord(decodeTextString(text)).replace(/;/g, '\n')
            pending.chordSymbol =
              pending.chordSymbol === null ? name : `${pending.chordSymbol}\n${name}`
            pending.chordSymbolSourceRange = range
          }
          i++
          break
        }
        case 'decoration': {
          /**
           * **AN UNTERMINATED `!` IS A DROPPED CHARACTER AND NO WARNING AT ALL.** Its arm
           * ends `if (line[i] === '!' && (ret[0] === 1 || line[i+ret[0]-1] !== '!')) return
           * [1, null]` under abcjs's own comment — *"it is possible that ! was used as a
           * line break, so accept that"* (`abc_parse_music.js:824-826`) — so the character
           * goes and the rest of the line is MUSIC. `!trill CDEF|` is `trillh` on a C and
           * then D E F in abcjs, with four unknown-character warnings for `rill`; ours
           * warned "Unknown decoration" once and lost the line. See `budgeted`.
           *
           * ⚠️ **A TERMINATED but unknown `!zzz!` IS THE OTHER ARM** and still warns
           * "Unknown decoration", because `line[i+ret[0]-1]` IS the closing `!`.
           */
          if (token.length === 1) {
            i++
            break
          }
          // `!name!` — the LONG form. Strict drops any name abcjs does not recognise; see
          // ABCJS_LEGAL_ACCENTS. The shorthand path below is deliberately not filtered,
          // because abcjs does not filter it either.
          const name = this.src.slice(token.start + 1, token.start + token.length - 1)
          // `!class=name!` IS NOT A DECORATION — new in abcjs 6.7.0, and handled in the
          // same `if` as `!style=…!`, one arm along:
          //
          //     if (ret[1].indexOf("style=") === 0) el.style = ret[1].substring(6)
          //     else if (ret[1].indexOf("class=") === 0) el.extraClass = ret[1].substring(6)
          //     else { … el.decoration.push(ret[1]) }
          //
          // (`abc_parse_music.js:227-231`.) It is styling only: an arbitrary CSS class on
          // the element group, engraving nothing. Ours pushed it into `decorations`, where
          // it took a slot on the stacking cursor and moved the notes 3.88px — one pitch,
          // the height of a decoration lane.
          //
          // …AND IT IS CARRIED NOW, NOT DROPPED. The `ponytail:` above said the
          // `-classes` goldens were not gated; `svg-bytes-sibling` gates all 111 of them,
          // and `extra-class-classes` is the golden its own header names.
          if (name.startsWith('class=')) {
            pending.extraClass = name.slice(6)
            i++
            break
          }
          if (!isStrict(this.mode) || ABCJS_KNOWN_DECORATIONS.has(decorationLookupName(name))) {
            pending.decorations.push(name)
            pending.decorationSourceRanges.push(
              sourceRange(token.start, token.start + token.length),
            )
          } else {
            /**
             * …**AND A NAME abcjs DOES NOT KNOW IS A WARNING**, pointing at the opening
             * `!` — `warn("Unknown decoration: " + ret[1], line, i)`
             * (`abc_parse_music.js:828`). `S1-decorations` writes `!staccato!`, which is a
             * name abcjs has no entry for even though the SHORTHAND `.` is staccato.
             */
            this.warn(
              'unknown-decoration',
              `unknown decoration: ${name}`,
              sourceRange(token.start, token.start + token.length),
            )
          }
          i++
          break
        }
        case 'unknown': {
          // Decoration shorthands (`.` staccato, `T` trill, `v` downbow) lex as unknown
          // because they are not note letters. Anything else stays ignored.
          //
          // `.` is the exception: before `(` or `-` it marks a DOTTED SLUR or DOTTED TIE
          // and belongs to that, not to the note. Treating it as staccato attached a
          // decoration no renderer should draw.
          const nextKind = (tokens[i + 1] as Token | undefined)?.kind
          /**
           * ⚠️ **EXCEPT `.-` THEN A SPACE, WHICH IS A SOLID TIE IN STRICT** (`D.- D`).
           * `getCoreNote` fails on the space at the `.` and again at the `-` — the plain
           * `addTieToLastNote` wins — and `parseMusic` warns "Unknown character ignored" at
           * both, which then belong to no element. Measured on abcjs 6.7.3 (sibling
           * `dotted-tie-space`); ` .-E` after a space keeps its dotted tie. Extended keeps
           * `D.- D` dotted, as abcm2ps and abc2svg dash it.
           */
          if (
            isStrict(this.mode) &&
            token.aux === '.' &&
            nextKind === 'tie' &&
            // ` .- ` after a space is read by the note's own whitespace loop: dotted
            // (`abcjs-visual-transpose-output-03`, `D .- D`).
            !/[ \t]/.test(this.src[token.start - 1] ?? '') &&
            /^[ \t\r\n]?$/.test(this.src[token.start + 2] ?? '')
          ) {
            for (const at of [token.start, token.start + 1])
              this.warn('unknown-character', 'unknown character ignored', sourceRange(at, at + 1))
            builder.unreadable.push(sourceRange(token.start, token.start + 2))
            ignoredSinceNote = true
            i++
            break
          }
          const dotsAMark = token.aux === '.' && (nextKind === 'lparen' || nextKind === 'tie')
          // …AND THE DOT IS NOT DISCARDED, IT IS THE CURVE'S STYLE — see
          // `Note.tieDotted`. It was read here and thrown away, so `.- ` and `-` drew the
          // same filled lens where abcjs strokes a dashed one.
          if (dotsAMark) dottedCurve = true
          // User definitions WIN over the built-ins — abcjs looks in its macro table
          // first (`abc_parse_music.js:756`) and only falls through to the hard-coded
          // letters. `frere-jacques` relies on exactly that to swap `u` and `v`.
          const userSymbol = builder.userSymbols.get(token.aux)
          const shorthand = dotsAMark ? undefined : (userSymbol ?? DECORATION_SHORTHAND[token.aux])
          /**
           * ⚠️ **A `U:` THAT NAMES NO DECORATION abcjs KNOWS WARNS AND EXPANDS TO NOTHING.**
           * `letter_to_accent` tests the expansion against `legalAccents`,
           * `volumeDecorations` and `dynamicDecorations` and falls to
           * `warn("Unknown macro: " + macro)` with `return [1, '']`
           * (`abc_parse_music.js:766-782`) — at the MACRO CHARACTER, not at the `U:` line.
           * `U:T=!nil!` is the idiom for defining a shorthand AWAY, and abcjs does not know
           * `nil`: it warns and draws nothing, which is why both shapes were already
           * byte-exact and only the diagnostic was missing.
           */
          if (
            userSymbol !== undefined &&
            !dotsAMark &&
            !ABCJS_KNOWN_DECORATIONS.has(decorationLookupName(userSymbol))
          ) {
            this.warn(
              'unknown-macro',
              `unknown macro: ${userSymbol}`,
              sourceRange(token.start, token.start + token.length),
            )
            // `return [1, '']` — the macro is consumed and expands to NOTHING.
            i++
            break
          }
          if (shorthand) {
            pending.decorations.push(shorthand)
            pending.decorationSourceRanges.push(
              sourceRange(token.start, token.start + token.length),
            )
          } else {
            // abcjs's "Unknown character ignored". Ignored for CONTENT, but not inert —
            // see the whitespace case.
            ignoredSinceNote = true
            // **AND IT BELONGS TO NO ELEMENT AT ALL.** abcjs's iteration appends nothing
            // and the next one opens past it, so `tune.lines` must not tile a span back
            // over it — a bare `#` in `^c# ^d#` is the measured case.
            //
            // **EXCEPT THE DOT OF A DOTTED SLUR OR TIE, WHICH IS INSIDE THE ELEMENT.**
            // `letter_to_accent`'s `case '.'` BREAKS out of its switch when a `(` or `-`
            // follows (`abc_parse_music.js:784-787`) — it returns no decoration, but the
            // iteration goes on to read the note, so `startI` is still the dot.
            // `S3-note-syntax` tune 22 has three, and each was worth four characters.
            if (!dotsAMark) {
              builder.unreadable.push(sourceRange(token.start, token.start + token.length))
              /**
               * …**AND abcjs SAYS SO**: `if (line[i] !== ' ' && line[i] !== '`')
               * warn("Unknown character ignored", line, i)` (`abc_parse_music.js:579-581`),
               * pointing at the character itself in its own source line. The two exceptions
               * are the two characters that mean nothing and are not errors.
               */
              const ch = this.src[token.start]
              /**
               * …**EXCEPT AN UNCLOSED `+`, WHICH IS A DECORATION ATTEMPT.** `case '!': case
               * '+':` share one branch, and `getBrackettedSubstring` gives up after
               * `maxErrorChars` (5) with whatever it read, so abcjs reports
               * `Unknown decoration: :bel` where a character-by-character reader would
               * report six unknown characters. See the lexer's own note on the six.
               */
              if (ch === '+' && token.length > 1)
                this.warn(
                  'unknown-decoration',
                  `unknown decoration: ${this.src.slice(token.start + 1, token.start + token.length - 1)}`,
                  sourceRange(token.start, token.start + token.length),
                )
              /**
               * …**AND A `:` IS A BAR ATTEMPT, NOT AN UNKNOWN CHARACTER.** `letter_to_bar`
               * reaches `getBarLine`, whose `case ':'` returns `{len: 1, warn: "Unknown bar
               * symbol"}` for anything that is not `:` or `|` after it
               * (`abc_tokenizer.js:175-202`) — and the caller then finds an empty type and
               * warns AGAIN, `warn("Unknown bar type", line, i)` at the same column
               * (`abc_parse_music.js:268-269`). TWO warnings on one character.
               *
               * `[V:1]P:A` is the shape: a `P:` written on a music line rather than as a
               * field. All four tunes of `abcts-tempo-rung` carry one, and their geometry
               * was byte-exact while this row read `Unknown character ignored` once.
               */
              else if (ch === ':') {
                this.warn(
                  'unknown-bar-symbol',
                  'unknown bar symbol',
                  sourceRange(token.start, token.start + 1),
                )
                this.warn(
                  'unknown-bar-type',
                  'unknown bar type',
                  sourceRange(token.start, token.start + 1),
                )
              }
              else if (ch !== ' ' && ch !== '`')
                this.warn(
                  'unknown-character',
                  'unknown character ignored',
                  sourceRange(token.start, token.start + token.length),
                )
            }
          }
          i++
          break
        }
        case 'whitespace': {
          // A space breaks the beam, with two exceptions measured out of abcjs 6.6.3.
          //
          // This once carried a blanket exception for `note- note`, justified in a comment
          // as "the tie binds the two notes and abcjs keeps them beamed". That is false as
          // stated, and the true rule is narrower and stranger:
          //
          //                          tie + space   space alone
          //   chord                    NO break      break
          //   chord after `>` or `<`   break         break
          //   note                     break         break
          //
          // The broken-rhythm row came from `ragtime-nightingale`, whose
          // `[fa]/>[da]/- [da]/` breaks where `[fa]/[da]/- [da]/` does not.
          //
          // NO MECHANISM IS CLAIMED. abcjs's parser was read three times to explain this
          // and gave a different answer each time: it sets `end_beam` unconditionally on
          // whitespace (`abc_parse_music.js:1242`), promotes it only below a quarter
          // (`addEndBeam`), and the tie lookahead never clears it — which predicts a break
          // in EVERY row above, including the one that does not break. The table is
          // reproducible across all eight cases; the explanation is not available here.
          // Recording evidence instead of inventing a cause is the point: the original
          // version of this exception asserted a plausible reason ("the tie binds the two
          // notes") that was false, and it cost a fixture.
          //
          // A tie suppresses the break only when what was tied is a CHORD. `[Ce]- [Ce]`
          // stays in one run; `CD- DE` splits into two. Almost certainly an abcjs bug —
          // a chord tie leaves state set that swallows the break — but strict mode's job
          // is to reproduce it, so it is reproduced rather than tidied.
          //
          // The second exception is anything still WAITING to attach to the next note.
          // In `de/f/P ^c3/d/` the space sits between `P` and the note it decorates, and
          // abcjs beams straight through; the same holds for a grace group, so
          // `C/D/{=de} E/F/` is one run while `C/D/ {=de}E/F/` is two. Move the mark to
          // the far side of the space and the break comes back.
          const tiedChord =
            (tokens[i - 1] as Token | undefined)?.kind === 'tie' &&
            voice().last?.type === 'chord' &&
            // A BROKEN RHYTHM cancels the exception. Measured, not derived.
            !voice().lastBroken
          // Anything still waiting to attach to the NEXT note holds the beam open — a
          // decoration or a grace group. `de/f/P ^c` and `C/D/{=de} E/F/` both beam
          // through; move either mark past the space and it breaks again.
          const pendingAttachment = pending.decorations.length > 0 || pendingGrace.length > 0
          // The third exception, and the one that closed `frere-jacques`'s last 3 links.
          // A space breaks the beam only when it is still the NOTE's own business — when
          // nothing has come between. Let a character abcjs merely warns about intervene
          // and the break is gone, even though that character contributes nothing to the
          // music and no attachment is pending.
          //
          // Measured across all eight boundaries in the `+:` prose abcjs lexes as music,
          // where the ignored characters are the consonants of an English sentence:
          //
          //   "…respective owners"   `e` then space          BREAK
          //   "…entitled holders"    `d` then space          BREAK
          //   "belongs to their"     `g` then `s` then space  no break
          //   "their respective"     `e` then `ir` then space no break
          //   "owners, or to the"    `e` then `rs,` then space no break
          //
          // Eight of eight. A TIE does not have this effect — `CD- DE` still breaks — so
          // this is not "anything at all suppresses it": abcjs handles a tie inside the
          // note's own parse and an unknown character outside it.
          if (!tiedChord && !pendingAttachment && !ignoredSinceNote) closeBeamRun()
          i++
          break
        }
        case 'tie': {
          /**
           * **A `-` THAT NOTHING CAN CONTINUE IS AN UNKNOWN CHARACTER.** `getCoreNote`
           * starting on a `-` leaves the state at `startSlur` and reads ON, so the attempt
           * only succeeds if what follows IMMEDIATELY is something that state accepts: an
           * accidental, a note letter or a rest letter. A barline, a space, a `[`, a `"`, a
           * `{` or the end of the line fails it, and `parseMusic`'s `if (i === startI)` then
           * warns "Unknown character ignored" for the `-` and retries past it.
           *
           * MEASURED as a ladder, because the boundary is exactly one character wide:
           * `-C|`, `-c|`, `-^C|`, `-_C|`, `-=C|`, `-C,|`, `-z|` and `-x|` warn NOTHING;
           * `-`, `-|-`, `|-|`, `- |`, `- C|`, `- z|`, `-[CE]|`, `-"Am"C|` and `-{a}C|` each
           * warn once. **A SPACE IS ENOUGH TO FAIL IT** — `- C|` warns where `-C|` does not.
           *
           * ⚠️ **AND THE FAILED ATTEMPT STILL DOES NOT OPEN THE CARRY HERE**, which is the
           * opposite of the digit case (`C2 -1 D2|`, where the D closes a tie). Both are
           * measured; `Note.tieLeading` carries the difference.
           */
          {
            const next = this.src[token.start + 1] ?? ''
            /**
             * ⚠️ **AND ONLY WHERE THE `-` STARTS AN ATTEMPT AT ALL.** One that follows a note
             * is eaten by THAT note's own `getCoreNote` — its duration arm's loop takes
             * whitespace and ties alike (`abc_parse_music.js:1201-1206`) — so `C-|`, `C -|`
             * and `C--D|` fail nothing and warn nothing. `voice().last === null` is the same
             * test `tieLast` uses to decide it must reach back.
             */
            /**
             * …**AND NOT WHERE A DIGIT FOLLOWS**, which is the OTHER failed attempt: the
             * branch below already warns for every character of it, the `-` included, so
             * testing here too warned twice at the same column. `abcts-endings-tune5`'s
             * ratchet caught it in the run that added this check.
             */
            if (voice().last === null && !/[0-9A-Ga-gzxyZX^_=]/.test(next)) {
              this.warn(
                'unknown-character',
                'unknown character ignored',
                sourceRange(token.start, token.start + 1),
              )
              builder.unreadable.push(sourceRange(token.start, token.start + 1))
            }
          }
          /**
           * ⚠️ **AND A `-` THAT REACHES BACK ACROSS THE BARLINE OWNS NO CHARACTERS.**
           * abcjs retakes `startI` at the top of every `parseMusic` iteration, so one that
           * has an EFFECT but appends no element leaves its characters to nobody — the
           * `-` of `C2|[-1 D2|]` ties the C and is owned by nothing, and the `1` after it
           * is the reverted ending's own token, likewise dead. abcjs opens the D at 24;
           * ours opened it at the barline.
           *
           * Only reached where the measure has no event yet, which is the same test
           * `tieLast` uses to decide it must reach back at all — an ordinary `C2-D2` is
           * read INSIDE `getCoreNote` and never comes here.
           */
          const reachesBack = voice().last === null
          const from = token.start
          voice().tieLast(dottedCurve)
          /**
           * …**AND THE SAME ARM REACHES FORWARD.** `getCoreNote`'s `startSlur` branch runs
           * `addTieToLastNote` AND writes `el.endTie = true`
           * (`abc_parse_music.js:1221-1226`), so the note this `-` precedes closes a tie
           * even where nothing opened one — `-CDEF|` gives its C an `endTie`. Ours had
           * only the backward half. See `Note.tieLeading`.
           */
          if (reachesBack) voice().markLeadingTie()
          dottedCurve = false
          i++
          if (reachesBack) {
            /**
             * ⚠️ **AND ONLY A DIGIT AFTER IT FAILS THE ATTEMPT.** `getCoreNote` STARTING on
             * a `-` runs `addTieToLastNote`, leaves the state at `startSlur` and reads on —
             * so `-CDEF|` and `CDEF|-GABc|` go straight into the note that follows and warn
             * NOTHING. It is the digit case that has no `startSlur` arm and returns null
             * (`abc_parse_music.js:1184-1210`, `:1222-1227`).
             *
             * The first cut warned on every reached-back `-` and took two rungs of its own
             * ladder red — abcjs answers `null` for both. **The rule is the pair, not the
             * character.**
             */
            const failed = (tokens[i] as Token | undefined)?.kind === 'digit'
            while ((tokens[i] as Token | undefined)?.kind === 'digit') i += 1
            const end = (tokens[i] as Token | undefined)?.start ?? from + 1
            /**
             * ⚠️ **AND A `-` WHOSE ATTEMPT SUCCEEDS IS PART OF THE NOTE, NOT UNREADABLE.**
             * `getCoreNote` starting on a `-` ties back and reads straight on, so the
             * character belongs to the element that follows: `extractMeasures` gives
             * `-CDEF|` for abcjs's first measure where ours gave `CDEF|`. Only the FAILED
             * attempt leaves its characters to nobody.
             */
            if (!failed) break
            builder.unreadable.push(sourceRange(from, end))
            /**
             * ⚠️ **AND EVERY ONE OF THOSE CHARACTERS WARNS.** `getCoreNote`'s `-` arm runs
             * `addTieToLastNote` and leaves the state at `startSlur`, so the DIGIT after it
             * reaches the digit case in a state it has no arm for and returns null
             * (`abc_parse_music.js:1184-1210`, `:1222-1227`) — the attempt appends nothing
             * and `parseMusic`'s `if (i === startI)` warns for each character in turn.
             * The tie itself is kept, because `addTieToLastNote` has already run.
             *
             * MEASURED on `C2|[-1 D2|]`: abcjs's "Expected ']' to end the chords" — which
             * we already match — and then TWO more, on the `-` and on the `1`. The span was
             * already being marked `unreadable` for the character gate; only the diagnostic
             * was missing, which is what this row of the warnings gate has read all along.
             */
            for (let c = from; c < end; c += 1) {
              const ch = this.src[c]
              if (ch === ' ' || ch === '\t' || ch === '`') continue
              this.warn('unknown-character', 'unknown character ignored', sourceRange(c, c + 1))
            }
          }
          break
        }
        case 'rparen': {
          // **A `)` STRAIGHT AFTER A GRACE GROUP CLOSES ON THE LAST GRACE** — see
          // `GracePitch.slurEnds`. `pendingGrace` is cleared the moment a note consumes the
          // group, so its being non-empty here IS "nothing has come between".
          const lastGrace = pendingGrace[pendingGrace.length - 1]
          if (lastGrace !== undefined) {
            pendingGrace = [
              ...pendingGrace.slice(0, -1),
              { ...lastGrace, slurEnds: (lastGrace.slurEnds ?? 0) + 1 },
            ]
            i++
            break
          }
          voice().slurEndLast()
          i++
          break
        }
        case 'grace': {
          /**
           * **AN UNTERMINATED `{` IS ONE DROPPED CHARACTER AND TWO WARNINGS**, and the
           * group is abandoned entirely: `letter_to_grace` warns "Missing the closing '}'"
           * from `getBrackettedSubstring`'s failure (`abc_parse_music.js:674-676`), the
           * character then reaches `parseMusic`'s retry and warns again as an unknown one,
           * and everything after it is ORDINARY MUSIC. `{ab CDEF|` is `a b C D E F` and a
           * barline in abcjs — six notes where we drew none at all. See `budgeted`.
           *
           * ⚠️ **AND THE CHARACTER BELONGS TO NOBODY** — the same rule the failed `-`
           * attempt has: `parseMusic` retakes `startI` per iteration, so a character whose
           * construct appended nothing leaves its span to no element. Ours opened the
           * following note at the `{`.
           */
          if (token.length === 1) {
            this.warn(
              'grace-unterminated',
              "missing the closing '}' while parsing grace note",
              sourceRange(token.start, token.start + 1),
            )
            this.warn(
              'unknown-character',
              'unknown character ignored',
              sourceRange(token.start, token.start + 1),
            )
            builder.unreadable.push(sourceRange(token.start, token.start + 1))
            i++
            break
          }
          const inner = this.src.slice(token.start + 1, token.start + token.length - 1)
          /**
           * **A REST INSIDE A GRACE GROUP IS A WARNING, ONE PER REST** — `warn("Rests not
           * allowed as grace notes '" + gra[1][ii] + "' while parsing grace note", line, i)`
           * (`abc_parse_music.js:698-700`), where `i` is the group's OWN start, so all of
           * them point at the `{`. `{Azzz}e2` raises three.
           */
          for (const rest of inner.matchAll(/[zx]/g))
            this.warn(
              'grace-rest',
              `rest '${rest[0]}' in a grace group`,
              sourceRange(token.start, token.start + token.length),
            )
          const grace = parseGracePitches(inner)
          /**
           * …**AND EVERY OTHER CHARACTER IN THE GROUP IS AN ERROR, ONE WARNING EACH**, at
           * the GROUP's own start like the rests above — `warn("Unknown character '" +
           * gra[1][ii] + "' while parsing grace note", line, i)`
           * (`abc_parse_music.js:719-725`). `{[ceg][gc]}` raises four: the two brackets of
           * each chord.
           */
          for (const at of grace.unparsed)
            this.warn(
              'grace-character',
              `unknown character '${inner[at] ?? ''}' in a grace group`,
              sourceRange(token.start, token.start + token.length),
            )
          pendingGrace = grace.pitches
          i++
          break
        }
        case 'lparen': {
          // `(` alone is a slur; `(p:q:r` opens a tuplet — p notes in the time of q, over
          // the next r notes, with q and r each optional (`(3`, `(3:2`, `(3::4`).
          //
          // Read the spec straight from the source rather than from tokens: `::` lexes as
          // a double-repeat barline and a lone `:` is ambiguous, so a token walk misreads
          // exactly the forms that omit a field.
          /**
           * ⚠️ **EACH FIELD IS ONE DIGIT, AND ANY FURTHER DIGIT IS AN UNKNOWN CHARACTER.**
           * `(99999CDEF|` is a tuplet of NINE followed by four warnings in abcjs, not a
           * tuplet of 99999; `(3:22:6` warns on the second `2`, then reads the `:` as a bar
           * symbol (two more warnings) and warns on the `6`. Ours read `\d+` per field and
           * was silent. Measured on a ladder of nine.
           *
           * ⚠️ **AND `p < 2` MAKES NO TUPLET AND WARNS AT THE DIGIT** — `(0` and `(1` each
           * warn once and draw an ordinary run, which is what the `p >= 2` guard below
           * already did silently.
           */
          const spec = /^\((\d)(?::(\d?))?(?::(\d?))?/.exec(
            this.src.slice(token.start, token.start + 8),
          )
          if (!spec?.[1]) {
            pendingSlurStarts++
            if (dottedCurve) {
              pendingSlurDotted = true
              dottedCurve = false
            }
            i++
            break
          }
          const specEnd = token.start + spec[0].length
          while (i < tokens.length && (tokens[i] as Token).start < specEnd) i++

          // A nested `(3` inside an unfinished group is swallowed: `(3:2:6(3GGGA2Bc` is
          // one 6-note group, matching abcjs. The outer group keeps running.
          //
          // …**AND abcjs SAYS SO**: `if (tripletNotesLeft > 0) warn("Can't nest triplets",
          // line, i)` (`abc_parse_music.js:329-331`), pointing at the inner `(`.
          if (tupletRemaining > 0) {
            this.warn(
              'nested-triplet',
              "can't nest triplets",
              sourceRange(token.start, token.start + 1),
            )
            break
          }

          const p = Number.parseInt(spec[1], 10)
          /**
           * Every digit past the fields warns and is owned by nobody — abcjs reaches them
           * through `parseMusic`'s retry, one character at a time. `p < 2` warns at its own
           * digit for the same reason: the tuplet was never built, so the character is
           * unread.
           */
          {
            let at = specEnd
            if (p < 2) {
              this.warn(
                'unknown-character',
                'unknown character ignored',
                sourceRange(token.start + 1, token.start + 2),
              )
              builder.unreadable.push(sourceRange(token.start + 1, token.start + 2))
            }
            while (/[0-9]/.test(this.src[at] ?? '')) {
              this.warn(
                'unknown-character',
                'unknown character ignored',
                sourceRange(at, at + 1),
              )
              builder.unreadable.push(sourceRange(at, at + 1))
              at += 1
            }
            while (i < tokens.length && (tokens[i] as Token).start < at) i++
          }
          const compound = builder.meter ? isCompoundMeter(builder.meter) : false
          const q = spec[2] ? Number.parseInt(spec[2], 10) : defaultTupletQ(p, compound)
          const r = spec[3] ? Number.parseInt(spec[3], 10) : p
          // A tuplet needs at least 2 notes; `(0`/`(1` would divide by ~zero.
          if (p >= 2 && q >= 1) {
            tupletRemaining = Math.max(r, 1)
            tupletRatio = rational(q, p)
            tupletNumber = p
            tupletGroup = builder.nextTupletGroup()
            tupletOpening = true
          }
          break
        }
        case 'voiceOverlay': {
          closeBeamRun() // a beam cannot cross a layer boundary
          voice().startOverlay()
          tupletRemaining = 0 // a tuplet group cannot span an `&` layer boundary
          i++
          break
        }
        /**
         * **THE FIELD abcjs RUNS ON A MISSING `]`** — see the lexer's `brokenField`. Only
         * the five arms with no `e > 0` guard do anything: `I`, `M`, `K`, `P` and `L`, each
         * on the line UP TO ITS COLON (`abc_parse_header.js:353-381`), with an `endChar` of
         * `iChar + e + 1` — the LINE's start. `Q` and `V` test `e > 0` first and break.
         *
         * Strict only: it reproduces a `substring` argument swap, and the half that matters
         * to anyone — the line surviving — is the lexer's, in every mode.
         */
        case 'brokenField': {
          if (isStrict(this.mode) && 'IMKPL'.includes(token.aux)) {
            if ('KMP'.includes(token.aux)) closeBeamRun()
            this.applyField(
              token.aux,
              this.src.slice(start, token.start + 3),
              token.start,
              start,
              true,
              start,
            )
          }
          i++
          break
        }
        case 'inlineField': {
          // `[V:2]`, `[K:G]`, `[M:3/4]` — same fields as a header line, written inline.
          const text = this.src.slice(token.start + 1, token.start + token.length - 1)
          const colon = text.indexOf(':')
          // Beam-run indices are resolved against whatever voice is current when the run
          // closes, so a voice switch must close it first — otherwise voice 1's notes
          // went unbeamed and its indices were applied to voice 2.
          /**
           * ⚠️ **AND ANY NON-NOTE ELEMENT ENDS THE BEAM, WHICH IS EVERY INLINE FIELD THAT
           * APPENDS ONE.** `appendElement`'s else-arm is one line and abcjs's own comment
           * says it: *"It's not a note, so there definitely isn't beaming after it"* —
           * `endBeamLast(tune)` (`tune-builder.js:216-218`). A REST is `el_type: 'note'`
           * there, which is why a rest inside a run changes nothing; a `[K:]`, `[M:]`,
           * `[Q:]` or `[P:]` is not, and breaks it.
           *
           * Only `V:` closed the run here, so `CD[M:2/4]EF` came out as ONE beam over four
           * notes where abcjs draws two, and every stem of the bar ran 7.72px long.
           */
          if (colon === 1 && 'VKMQP'.includes(text[0] as string)) closeBeamRun()
          if (colon === 1) {
            // `startLine` is the line's own `start_new_line`, true on a continued line too;
            // only the `startNewLine` it gates also asks `!this.lineContinuation`.
            this.inlineFieldAtLineStart =
              !this.continueAll &&
              tokens.slice(0, i).every((t) => t.kind === 'inlineField' || t.kind === 'whitespace')
            this.inlineFieldOnContinuedLine = continued
            this.applyField(
              text[0] as string,
              text.slice(2),
              token.start,
              token.start + token.length,
              true,
            )
            this.inlineFieldAtLineStart = false
            this.inlineFieldOnContinuedLine = false
          }
          i++
          break
        }
        /**
         * ⚠️ **A STRAY `]` IS AN INVISIBLE BARLINE.** `getBarLine`'s `]` arm falls through
         * to `{len: 1, token: "bar_invisible"}` for anything that is not `|` or `[`
         * (`abc_tokenizer.js:161-173`), so the `]` left over by `[C"Am"E]` — where the
         * chord ended at the quote — is a BAR in abcjs's stream, and its own object says
         * so: `bar 559..560 bar_invisible`. Ours dropped the token, which is one element
         * of misalignment for every row after it.
         *
         * Only a `]` the CHORD and the inline-field parsers did not consume reaches here.
         */
        case 'closeBracket':
        case 'barline': {
          // GRACE NOTES WITH NO NOTE LEFT IN THE BAR hang on an invisible one: abcjs appends a
          // spacer to carry them (`abc_parse_music.js:258-266`), so they are drawn and not played.
          if (pendingGrace.length > 0) {
            emit({
              ...this.buildRest([{ ...token, aux: 'y' }], 0, builder).rest,
              duration: rational(1, 8),
              notatedDuration: rational(1, 8),
            })
          }
          closeBeamRun() // beams do not cross barlines; assign before the measure closes
          const text =
            token.kind === 'closeBracket'
              ? '['
              : this.src.slice(token.start, token.start + token.length)
          // A DECORATION STILL WAITING WHEN THE BAR ARRIVES ATTACHES TO THE BAR — abcjs
          // builds it in `createBarLine`, not on the next note (`abstract-engraver.js:1002`).
          // Held for the NEXT note instead, `CCCC!D.C.alcoda!|DDDD` put the mark over the D.
          // …AND SO DOES A CHORD SYMBOL OR AN ANNOTATION, by the two lines after it:
          // `if (el.chord !== undefined) bar.chord = el.chord`, then `el = {}` clears the
          // pending set (`abc_parse_music.js:288-289, 305`). `"D"|` centres the chord on
          // the BARLINE — golden `transpose-output-03` draws it at x 491.73 against a bar
          // at 491.734 — where we carried it to the next note, 15.8px right of abcjs.
          // A barline that OPENS a measure keeps nothing: `closeMeasure` returns false
          // there, and the chord stays pending for the next note rather than being lost.
          const closed = voice().closeMeasure(
            barlineOf(text),
            sourceRange(token.start, token.start + token.length),
            pending.decorations,
            pending.chordSymbol,
            pending.annotations,
          )
          // Cleared either way now: an OPENING barline keeps them too (see `closeMeasure`),
          // where before this the decorations were cleared into nothing and the chord was
          // left pending for the next note.
          pending.decorations = []
          pending.decorationSourceRanges = []
          pending.chordSymbol = null
          pending.chordSymbolSourceRange = null
          pending.annotations = []
          pending.annotationSourceRanges = []
          i++

          // A digit straight after the barline opens a repeat ENDING — `|1`, `:|2`. The
          // lexer already emits it as a digit token; nothing consumed it, so the number
          // was silently dropped and a reader could not tell where a repeat went.
          // `1,2` and `1-3` label one ending for several passes.
          /**
           * ⚠️ **AND THE NUMBER MAY BE BRACKETTED — `|[1` IS ONE BARLINE.** `letter_to_bar`
           * skips whitespace, absorbs ONE optional `[` into the barline's own length, and
           * only then reads the `1234567890-,` token; if that token is empty or opens with
           * a `-` the whole thing REVERTS and the `[` is not consumed
           * (`abc_parse_music.js:868-887`). So `|[1` and `| [1` are endings and `|[CEG]`
           * is a barline followed by a chord.
           *
           * Ours stopped at the bracket, so `C2|[1 D2:|[2 E2|]` came out as FIVE bar
           * elements against abcjs's three, with the endings on invisible barlines of
           * their own. `endingEnd` already had the rule on the projection side — the SPAN
           * would have been right the moment the label was.
           */
          let scan = i
          while (
            scan < tokens.length &&
            (tokens[scan] as Token | undefined)?.kind === 'whitespace'
          )
            scan += 1
          const bracket = tokens[scan] as Token | undefined
          if (
            bracket !== undefined &&
            // …**AND THE LEXER CALLS THAT `[` A BARLINE**, not an open bracket: a `[` in
            // bar position is `bar_invisible` on its own (`abc_tokenizer.js:161-173`),
            // which is exactly what ours emitted for it before this.
            (bracket.kind === 'barline' || bracket.kind === 'openBracket') &&
            this.src.slice(bracket.start, bracket.start + bracket.length) === '[' &&
            ((tokens[scan + 1] as Token | undefined)?.kind === 'digit' ||
              (tokens[scan + 1] as Token | undefined)?.kind === 'chordSymbol')
          )
            i = scan + 1
          /**
           * ⚠️ **AND `|["first"]` IS AN ENDING WHOSE LABEL IS PROSE.** The `[` having been
           * absorbed, a `"` immediately after it takes `getBrackettedSubstring` instead of
           * the digit token, and the QUOTED TEXT is the label
           * (`abc_parse_music.js:879-882`) — abcjs's own comment says it is unclear whether
           * the `[` is required and assumes it is, "otherwise it would be confused with a
           * regular chord". Its `]` is consumed with it, which is why nothing here treats
           * that bracket as a stray one — its `]` is NOT consumed, and becomes a bar of
           * its own.
           */
          const quoted = tokens[i] as Token | undefined
          if (quoted?.kind === 'chordSymbol' && i > scan) {
            const text = this.src.slice(quoted.start + 1, quoted.start + quoted.length - 1)
            i += 1
            // …**AND THE `]` IS LEFT BEHIND, WHICH IS ITS OWN INVISIBLE BARLINE.**
            // `getBrackettedSubstring` takes the quoted string and nothing after it
            // (`abc_parse_music.js:880-881`), so `|["first"]` is TWO bar elements in
            // abcjs — the labelled one and a stray `]`. Consuming it here left one.
            voice().setVolta(text, sourceRange(token.start, quoted.start))
            break
          }
          const label: string[] = []
          while (i < tokens.length) {
            const next = tokens[i]
            if (next === undefined) break
            const raw = this.src.slice(next.start, next.start + next.length)
            if (next.kind === 'digit' || (label.length > 0 && (raw === ',' || raw === '-'))) {
              label.push(raw)
              i++
            } else break
          }
          if (label.length > 0) {
            voice().setVolta(label.join(''), sourceRange(token.start, tokens[i - 1]?.start ?? 0))
          }
          break
        }
        default:
          /**
           * **A STANDALONE OCTAVE MARK IS AN UNKNOWN CHARACTER TO abcjs.** `,` and `'` are
           * read only inside `parseNote`, so one that follows no note letter reaches the
           * `if (i === startI)` arm and warns (`abc_parse_music.js:579-581`). Measured on
           * `frere-jacques`, whose prose abcjs reads as music: the comma of "owners," is
           * its warning 16 and was our only missing one.
           *
           * **DECIDED, NOT DEFERRED: the WARNING alone, not `unreadable`.** The
           * character-ownership gate is closed at 255,684 and nothing there stands on this
           * path, so moving ownership would be a change with no oracle asking for it — and
           * no output anywhere distinguishes the two.
           */
          /**
           * ⚠️ **AND SO IS EVERY OTHER CHARACTER THE LOOP CONSUMED NOTHING FOR.** abcjs's
           * arm is `if (i === startI) { if (line[i] !== ' ' && line[i] !== '`')
           * warn("Unknown character ignored", line, i); i++ }`
           * (`abc_parse_music.js:579-583`) — a COMPLEMENT, not a list, and it fires ONE
           * WARNING PER CHARACTER rather than one per token. `"<l">r"E|` is two of them,
           * on the `>` and the `r`; ours warned once.
           */
          for (let c = token.start; c < token.start + token.length; c += 1) {
            const ch = this.src[c]
            if (ch === ' ' || ch === '`') continue
            this.warn('unknown-character', 'unknown character ignored', sourceRange(c, c + 1))
            /**
             * **AND A CHARACTER THAT WARNS IS OWNED BY NOTHING** — the same fact, from the
             * other side: abcjs's iteration appends no element, so `extractMeasures` gives
             * `CDEF|` for `1CDEF|`'s first measure where ours tiled the stray digit into it.
             * `Score.unreadable` is the channel the `unknown` arm beside this already uses.
             */
            builder.unreadable.push(sourceRange(c, c + 1))
          }
          i++
          break
      }
    }
    // A line of nothing but inline headers still takes its snapshot — abcjs never reaches
    // the else arm for one either, but `takeLineFonts` has to advance once per line.
    takeLineStartFonts()
    closeBeamRun() // end of line breaks any open beam
  }

  private buildNote(
    tokens: readonly Token[],
    index: number,
    builder: ScoreBuilder,
    accidental: Accidental | null,
    microtoneCents: number,
    accidentalStart: number | null,
  ): { note: Note; next: number } {
    const token = tokens[index] as Token
    const head = this.readNoteHead(tokens, index, accidental, microtoneCents)
    const length = this.readLength(tokens, head.next)
    const last = tokens[Math.max(index, length.next - 1)] as Token
    const duration = ratMul(builder.unitNoteLength, length.factor)
    const positions = builder.stampedPositions()

    const note: Note = {
      type: 'note',
      chordFont: builder.chordFont,
      // …and the whole running set when a MID-LINE directive changed it — see
      // `MusicEvent.runningFonts`.
      ...(builder.midLineFonts === null ? {} : { runningFonts: builder.midLineFonts }),
      // …and the five POSITION directives in force, which travel the same way — see
      // `ScoreBuilder.positions`.
      ...(positions === undefined ? {} : { positioning: positions }),
      pitch: head.pitch,
      duration,
      notatedDuration: duration,
      tiedToNext: false,
      slurStarts: 0,
      slurEnds: 0,
      graceNotes: [],
      beamGroup: null,
      lyric: null,
      lyricSourceRange: null,
      lyricFont: null,
      lyricMelisma: false,
      lyricMelismaStart: false,
      extraVerses: [],
      extraVerseMelismaStarts: [],
      style: 'normal',
      microtoneCents,
      tuplet: null, // set by applyTuplet() on emit
      ...noAttachments(), // filled in by emit()
      // Includes a leading accidental.
      // A doc comment elsewhere once claimed the opposite; the code wins, and
      // including it is what editor cross-linking wants — clicking `^` selects its note.
      sourceRange: sourceRange(accidentalStart ?? token.start, last.start + last.length),
    }
    return { note, next: length.next }
  }

  /** Reads `noteLetter octave*` into a pitch. The caller supplies any preceding accidental. */
  private readNoteHead(
    tokens: readonly Token[],
    index: number,
    accidental: Accidental | null,
    /** `^/` and `_/` are their own names in abcjs — see `Pitch.writtenAccidental`. */
    microtoneCents = 0,
  ): { pitch: Pitch; next: number } {
    const letter = (tokens[index] as Token).aux
    const step = letter.toLowerCase() as DiatonicStep
    // Case sets the octave: uppercase C..B is octave 4, lowercase c..b is octave 5.
    let octave = letter >= 'a' && letter <= 'g' ? 5 : 4

    let i = index + 1
    let marks = ''
    while (i < tokens.length) {
      const next = tokens[i] as Token
      if (next.kind === 'octaveUp') {
        octave++
        marks += "'"
      } else if (next.kind === 'octaveDown') {
        octave--
        marks += ','
      } else break
      i++
    }
    // A QUARTER TONE IS ITS OWN `accMap` NAME. `_/` lexes as a flat with -50 cents and
    // `^/` as a sharp with +50; every other fraction (`^3/2`) has no entry in abcjs's table
    // and keeps the base sign.
    const quarter =
      accidental === -1 && microtoneCents === -50
        ? '_/'
        : accidental === 1 && microtoneCents === 50
          ? '^/'
          : undefined
    // The SOURCE spelling, kept because it cannot be derived — see `Pitch.written`.
    return {
      pitch: {
        step,
        octave,
        accidental,
        written: letter + marks,
        ...(quarter === undefined ? {} : { writtenAccidental: quarter }),
      },
      next: i,
    }
  }

  /**
   * `[CEG]` — notes sounding simultaneously, one event.
   *
   * Chord length follows ABC §4.18: a length after the `]` wins (`[CEG]2`), otherwise the
   * FIRST inner note's length carries the chord (`[g4d4]`). Per-notehead durations are
   * recorded only when they actually differ, so a uniform chord stays clean.
   */
  private buildChord(
    tokens: readonly Token[],
    index: number,
    builder: ScoreBuilder,
  ): { chord: Chord; next: number; innerDecorations: string[] } {
    const open = tokens[index] as Token
    const pitches: Pitch[] = []
    /** Where an abandoned chord hands the source back — see the warn arm below. */
    let abandonedAt: number | null = null
    const innerMultipliers: Rational[] = []
    let accidental: Accidental | null = null
    let i = index + 1
    /**
     * A DECORATION INSIDE A CHORD MODIFIES THE WHOLE CHORD, and its POSITION is data.
     *
     * abcjs pushes it onto `el.decoration` — the chord's own list, "if we found a
     * decoration above, it modifies the entire chord" (`abc_parse_music.js:356-363`) —
     * with only `style=` going to the individual pitch. So `[!pppp!c!ffff!D]` is one chord
     * carrying two dynamics, and the flattener then zips that list against the SORTED
     * pitches by index: decoration 0 sets the volume of the lowest note. `volume-in-chords`
     * is that tune and nothing else in either corpus writes one.
     *
     * Held back until a note actually follows, because abcjs keeps the accent only inside
     * `if (chordNote !== null && chordNote.pitch !== undefined)` — a trailing `[ce!p!]`
     * fails its `getCoreNote` and the accent is discarded.
     */
    const innerDecorations: string[] = []
    /** One flag per pitch — see `Chord.tiedPitches`. */
    const innerTies: boolean[] = []
    let pendingInner: string[] = []
    /** `!style=…!` read since the last head — see `Pitch.style`. */
    let pendingHeadStyle: NoteStyle | null = null
    /**
     * **A `(` INSIDE THE BRACKETS OPENS ON THE HEAD IT PRECEDES AND A `)` CLOSES ON THE ONE
     * BEFORE IT** — `[(CE)G]` is a slur from the chord's first pitch to its second, which
     * abcjs numbers at chord positions 1 and 2 and therefore as 101 and 201
     * (`tune-builder.js:752-770`). It reaches forward where the tie reaches back, and both
     * were being SKIPPED here: `chordDecoration` answers null for a paren, so the token was
     * consumed and the mark lost.
     */
    let pendingInnerSlurs = 0
    /** `^/` and `_/` on THIS head — see `readNoteHead`. Cleared with the accidental. */
    let microtone = 0

    while (i < tokens.length && (tokens[i] as Token).kind !== 'closeBracket') {
      const token = tokens[i] as Token
      if (token.kind === 'accidental') {
        accidental = combineAccidental(accidental, token.aux)
        i++
        /**
         * **A MICROTONE INSIDE A CHORD IS READ EXACTLY AS ONE OUTSIDE IT** — `getCoreNote`
         * is the same function on both paths (`abc_parse_music.js:357`), so `[^/CE]` is a
         * QUARTERSHARP C and an E, one chord. Ours read the `^` and left the `/`, which
         * named the head `^C` and — once an unparseable token ended the chord — split it
         * in two.
         *
         * **ONE CHARACTER, AND A SECOND IS A PARSE FAILURE**: see the note path for the
         * six-rung ladder that pins it. A longer fraction is left where it stands, and the
         * `break` below ends the chord there, which is what abcjs's own `null` does.
         */
        const fraction = tokens[i] as Token | undefined
        if (fraction?.kind === 'digit' || fraction?.kind === 'slash') {
          const read = this.readLength(tokens, i)
          const chars = read.next - i === 1 ? fraction.length : 2
          if (chars === 1) {
            microtone = Math.sign(accidental ?? 0) * 50
            i = read.next
          }
        }
        continue
      }
      if (token.kind === 'lparen') {
        pendingInnerSlurs += 1
        i++
        continue
      }
      if (token.kind === 'rparen') {
        const at = pitches.length - 1
        const target = pitches[at]
        if (target !== undefined)
          pitches[at] = { ...target, slurEnds: (target.slurEnds ?? 0) + 1 }
        i++
        continue
      }
      if (token.kind === 'noteLetter') {
        const head = this.readNoteHead(tokens, i, accidental, microtone)
        const length = this.readLength(tokens, head.next)
        /**
         * ⚠️ **AND A `!style=…!` INSIDE THE BRACKETS IS THIS HEAD'S, NOT THE CHORD'S** —
         * the one decoration that is (`abc_parse_music.js:375-379`, with abcjs's own
         * comment saying so). Every other `!…!` joins `innerDecorations`, the chord's own
         * list. See `Pitch.style`.
         */
        pitches.push({
          ...head.pitch,
          ...(pendingInnerSlurs === 0 ? {} : { slurStarts: pendingInnerSlurs }),
          ...(pendingHeadStyle === null ? {} : { style: pendingHeadStyle }),
        })
        pendingHeadStyle = null
        pendingInnerSlurs = 0
        innerTies.push(false)
        innerMultipliers.push(length.factor)
        innerDecorations.push(...pendingInner)
        pendingInner = []
        accidental = null
        microtone = 0
        i = length.next
        continue
      }
      /**
       * **A `-` INSIDE THE BRACKETS TIES THAT PITCH AND NOT THE CHORD.** `[B-eg-b-]` ties
       * three of its four heads — see `Chord.tiedPitches`. It reaches back to the pitch
       * already read, exactly as the outer `-` reaches back to the note.
       */
      /**
       * ⚠️ **AND A `-` WITH NO PITCH BEFORE IT IS NOT THE CHORD'S AT ALL.** abcjs reads a
       * chord's tie inside `getCoreNote`, which needs a pitch; a leading `-` reaches the
       * `else` and ends the chord like any other stray token (`abc_parse_music.js:352-390`).
       * `C2|[-1 D2|]` is the shape: the `[` is absorbed into the barline, `getTokenOf`
       * reads `-1`, the leading `-` REVERTS the whole ending (`:885-886`), and the music
       * parser re-reads `[-1` — where the chord abandons AT the `-`, which then ties the
       * C to the D. Swallowing it here drew no tie at all.
       */
      if (token.kind === 'tie' && innerTies.length > 0) {
        innerTies[innerTies.length - 1] = true
        i++
        continue
      }
      /**
       * ⚠️ **AND ONLY ONE `!…!` MAY STAND BEFORE A HEAD.** abcjs's loop runs
       * `letter_to_accent` ONCE per iteration and then requires a pitch
       * (`abc_parse_music.js:352-357`), so a SECOND mark falls to the arm below and ends
       * the chord where it stands. `[!>!!tenuto!CEG]2|` is three separate notes in abcjs,
       * the first carrying `!tenuto!` alone — the `!>!` was consumed by the failed
       * iteration and is LOST — and `]2` an invisible barline opening ending "2".
       *
       * Ours took any number and drew one chord. It is not a `style=` rule: the same
       * happens with two ordinary decorations, and it is why the fixture's first attempt
       * at `[!>!!style=harmonic!CEG]` measured as a defect that was nothing to do with
       * the per-pitch style it was written for.
       */
      /**
       * ⚠️ **AND A SPACE INSIDE THE BRACKETS IS RECOVERED FROM, NOT FATAL — AND IT DROPS
       * THE ACCENT.** abcjs warns "Spaces are not allowed in chords", skips the character
       * and starts the iteration over (`abc_parse_music.js:392-395`), so the `!…!` the
       * failed iteration had already read is thrown away with it: `[!>! !tenuto!CEG]` is
       * ONE chord carrying `["tenuto"]` alone. Ours reached the arm below and abandoned
       * the whole chord.
       */
      if (token.kind === 'whitespace') {
        this.warn(
          'chord-space',
          'spaces are not allowed in chords',
          sourceRange(token.start, token.start + 1),
        )
        pendingInner = []
        pendingHeadStyle = null
        i++
        continue
      }
      const tookAccent = pendingInner.length > 0 || pendingHeadStyle !== null
      // …**AND `style=` IS CAUGHT BEFORE `chordDecoration`, WHICH DELIBERATELY DROPS IT**
      // — it is not the chord's decoration, it is the next head's. See `Pitch.style`.
      if (token.kind === 'decoration' && !tookAccent) {
        const named = /^style=(.+)$/.exec(
          this.src.slice(token.start + 1, token.start + token.length - 1),
        )?.[1]
        if (named !== undefined && NOTE_STYLES.includes(named as NoteStyle)) {
          pendingHeadStyle = named as NoteStyle
          i++
          continue
        }
      }
      const decoration = tookAccent ? null : this.chordDecoration(token, builder)
      if (decoration !== null) {
        pendingInner.push(decoration)
        i++
        continue
      }
      /**
       * ⚠️ **ANYTHING ELSE ENDS THE CHORD WHERE IT STANDS, AND IS NOT CONSUMED.** abcjs's
       * loop has four arms — a decoration, a pitch, a SPACE (warned and skipped), and the
       * `]` — and its `else` warns "Expected ']' to end the chords", appends the pitches it
       * already has and stops (`abc_parse_music.js:472-489`). So `[C"Am"E]` is a CHORD OF
       * ONE followed by an annotated `E`, with the `]` left over, and abcjs's own object
       * says so: two notes, the second carrying the chord symbol.
       *
       * Ours skipped the token and kept collecting, which made it one two-note chord with
       * the symbol thrown away — invisible to every gate until `abcts-ledger-gaps` wrote
       * one, and worth 22.4px of page, because a chord symbol takes a lane.
       *
       * …**AND abcjs WARNS AS IT STOPS**, pointing at the token that ended it:
       * `warn("Expected ']' to end the chords", line, index)` (`abc_parse_music.js:487`).
       * The GEOMETRY has been right since the rule landed and only the diagnostic was
       * missing, which is what the warnings gate has read as its second row since
       * 2026-08-21.
       */
      this.warn(
        'chord-unterminated',
        "expected ']' to end the chords",
        sourceRange(token.start, token.start + 1),
      )
      /**
       * ⚠️ **AND WITH NO PITCH READ, THE CHORD IS ABANDONED AND THE SOURCE IS RE-READ FROM
       * HERE.** abcjs appends only `if (el.pitches !== undefined)` (`:475-486`) and leaves
       * `i` on the token that stopped it, so the outer loop parses the rest as ordinary
       * music — with the decoration it had already consumed thrown away.
       *
       * `letter_to_accent` runs ONCE per iteration, so `[!>!!tenuto!CEG]2|` fails on the
       * second `!`: abcjs draws THREE separate notes, gives the first `!tenuto!` alone —
       * the `!>!` is LOST — and reads `]2` as an invisible barline opening ending "2".
       * Ours built a two-`!` chord and drew one. Measured through abcjs's `parseOnly`.
       */
      if (pitches.length === 0) {
        abandonedAt = i
        /**
         * ⚠️ **AND THE CHARACTERS THE FAILED ITERATION ATE BELONG TO NOTHING.** abcjs
         * retakes `startI` at the top of every `parseMusic` iteration, so one that reads
         * something and appends NOTHING leaves its characters to nobody and the next
         * element opens PAST them (`abc_parse_music.js:342-489`). `[!>!!tenuto!CEG]2|`
         * gives abcjs a note at 22 — the surviving `!tenuto!` — where the `[` and the lost
         * `!>!` are owned by no element at all.
         *
         * `Score.unreadable` is the existing channel for exactly this, and `tile` already
         * pushes an element's opening past every range on it.
         */
        builder.unreadable.push(sourceRange(open.start, token.start))
      }
      break
    }
    if ((tokens[i] as Token | undefined)?.kind === 'closeBracket') i++

    const post = this.readLength(tokens, i)
    const postIsUnit = post.factor.numerator === 1 && post.factor.denominator === 1
    const chordMultiplier = postIsUnit ? (innerMultipliers[0] ?? rational(1)) : post.factor
    const duration = ratMul(builder.unitNoteLength, chordMultiplier)

    const headDurations = innerMultipliers.map((m) =>
      ratMul(ratMul(builder.unitNoteLength, m), post.factor),
    )
    const mixed = headDurations.some((h) => !ratEq(h, duration))

    const last = tokens[Math.max(index, post.next - 1)] as Token
    const positions = builder.stampedPositions()
    return {
      chord: {
        type: 'chord',
        chordFont: builder.chordFont,
        ...(builder.midLineFonts === null ? {} : { runningFonts: builder.midLineFonts }),
      // …and the five POSITION directives in force, which travel the same way — see
      // `ScoreBuilder.positions`.
      ...(positions === undefined ? {} : { positioning: positions }),
        pitches,
        duration,
        notatedDuration: duration,
        /**
         * **A `-` INSIDE THE BRACKET IS NEVER THE WHOLE-CHORD FORM, EVEN ON EVERY HEAD.**
         *
         * This read `innerTies.every(Boolean)` and collapsed `[C-E-]` into `tiedToNext`,
         * on the reasonable-looking rule that every head tied is the same thing as the
         * chord being tied. abcjs keeps two mechanisms apart by WHERE THE MARK IS WRITTEN,
         * not by how many heads carry one: a mark inside the bracket sets
         * `multilineVars.inTieChord[position]`, which only the chord loop reads, and one
         * after it sets `isInTie`, which the next element reads whatever it is
         * (`abc_parse_music.js:381-386` against `:529-536`).
         *
         * Measured 2026-09-09: `[C-E-]C|` sounds C 0.25, E 0.25, C 0.25 in abcjs — the
         * single note is not a chord, so neither tie closes — where `[CE]-C|` merges. We
         * sounded C 0.5. See `chordTies` in `src/audio/flatten.ts`.
         *
         * `tiedToNext` on a chord is now the after-bracket mark alone, which the tie
         * handler sets on the element after the fact.
         */
        tiedToNext: false,
        ...(innerTies.some(Boolean) ? { tiedPitches: innerTies } : {}),
        slurStarts: 0,
        slurEnds: 0,
        graceNotes: [],
          beamGroup: null,
        lyric: null,
        lyricSourceRange: null,
        lyricFont: null,
        lyricMelisma: false,
        lyricMelismaStart: false,
        extraVerses: [],
        extraVerseMelismaStarts: [],
        style: 'normal',
        headDurations: mixed ? headDurations : [],
        // ponytail: microtones inside a chord when a fixture needs it.
        // ✅ MEASURED 2026-09-08: `[^/C^/E]` is byte-identical in both engines
        // (`scripts/zzledger.mjs`) — abcjs carries no per-pitch cents either.
        microtoneCents: 0,
        tuplet: null, // set by applyTuplet() on emit

        ...noAttachments(), // filled in by emit()
        sourceRange: sourceRange(open.start, last.start + last.length),
      },
      // …**AND AN ABANDONED CHORD HANDS BACK THE TOKEN THAT STOPPED IT**, not the end of
      // what it read. The caller emits nothing, since `pitches` is empty. See the warn arm.
      next: abandonedAt ?? post.next,
      innerDecorations,
    }
  }

  /** The decoration a token inside `[…]` names, or `null` if it names none. */
  private chordDecoration(token: Token, builder: ScoreBuilder): string | null {
    if (token.kind === 'decoration') {
      const name = this.src.slice(token.start + 1, token.start + token.length - 1)
      // `style=` goes on the individual PITCH and `class=` on the element group — abcjs
      // excludes both from `el.decoration` by the same test it uses outside a chord.
      if (name.startsWith('style=') || name.startsWith('class=')) return null
      if (isStrict(this.mode) && !ABCJS_KNOWN_DECORATIONS.has(decorationLookupName(name))) {
        return null
      }
      return name
    }
    if (token.kind === 'unknown') {
      return builder.userSymbols.get(token.aux) ?? DECORATION_SHORTHAND[token.aux] ?? null
    }
    return null
  }

  private buildRest(
    tokens: readonly Token[],
    index: number,
    builder: ScoreBuilder,
  ): { rest: Rest; next: number } {
    const token = tokens[index] as Token
    const kind = REST_KINDS[token.aux] ?? 'normal'
    const length = this.readLength(tokens, index + 1)
    let last = token
    if (length.next > index + 1) last = tokens[length.next - 1] as Token
    // A MULTI-MEASURE REST'S MULTIPLIER IS A COUNT TO PRINT, NOT A DURATION.
    //
    // `abc_parse_music.js:1214` reads `el.duration = num.num * tune.getBarLength()`, which
    // predicts 24 for `Z24`. MEASURED at layout, abcjs's element carries `duration: 1`
    // whatever the count and whatever the meter — probed on `Z24` with no `M:`, `Z2` in
    // 3/4 and `Z5` in 2/4, all three a flat 1. So the spring is one whole note's worth and
    // the multiplier only reaches `rest.text`.
    //
    // Reading it as `unitNoteLength x count` gave `Z24` a duration of 6 and a spring four
    // times too long; reading the source literally gave 24 and one four times too long
    // again in the other direction. The output settled it.
    const multi = kind === 'multiMeasure' || kind === 'invisibleMultiMeasure'
    const bars = multi
      ? Math.max(1, Math.round(length.factor.numerator / length.factor.denominator))
      : 0
    let duration = multi ? rational(1, 1) : ratMul(builder.unitNoteLength, length.factor)
    // A REST OF EXACTLY ONE WHOLE NOTE TAKES THE MEASURE'S DURATION, and this is a PARSER
    // rule, not the engraver's:
    //
    //     if (el.rest && el.rest.type === 'rest' && el.duration === 1 &&
    //         durationOfMeasure(multilineVars) <= 1) {
    //       el.rest.type = 'whole';
    //       el.duration = durationOfMeasure(multilineVars);
    //     }
    //
    // (`abc_parse_music.js:549-555`.) Its test is `duration === 1`, where the engraver's
    // is `measureLength === duration` (`abstract-engraver.js:812`) — two different rules
    // that agree in 4/4 and part company everywhere else. `z4` in `M:6/8 L:1/4` is one
    // whole note in a three-quarter bar: abcjs gives it duration 0.75 and a WHOLE rest
    // glyph, and its own probe reads `dur=0.75 elemdur=0.75`. Ours sprang it as a whole
    // note, 7.35px wider than abcjs's on the one bar and carried down the system.
    //
    // `durationOfMeasure` reads `origMeter` — the HEADER `M:` — and returns 1 when there
    // is none (`:743-751`), which is `builder.meter`: a mid-tune `M:` goes to
    // `setMeterChange` and never touches it.
    const barLength = builder.meter === null ? rational(1, 1) : measureDuration(builder.meter)
    // …**AND THE TYPE IS DECIDED HERE TOO, NOT RE-DERIVED DOWNSTREAM.** The rule sets BOTH
    // `el.rest.type = 'whole'` and the duration, and once the duration has been rewritten
    // the test that chose it cannot be run again: `notatedDuration` is the MEASURE's by
    // then, so a reader asking "was this written as a whole note" gets the wrong answer in
    // any bar that is not one whole note long. `M:6/8 L:1/4 z4` is exactly that bar.
    let whole = false
    if (
      !multi &&
      kind === 'normal' &&
      ratEq(duration, rational(1, 1)) &&
      !ratLt(rational(1, 1), barLength)
    ) {
      duration = barLength
      whole = true
    }
    // `Z4` is four measures of the bar counter, not one — see `countMultiMeasureRest`.
    if (multi) builder.countMultiMeasureRest(bars)
    const restPositions = builder.stampedPositions()
    return {
      rest: {
        type: 'rest',
        // …and the five POSITION directives in force. A REST IS A `note` ELEMENT to abcjs,
        // so `addFormattingOptions(el, …, 'note')` stamps it exactly as it does a pitch
        // (`abc_parse_music.js:262`).
        ...(restPositions === undefined ? {} : { positioning: restPositions }),
        duration,
        notatedDuration: duration,
        ...(whole ? { wholeRest: true as const } : {}),
        kind,
        decorations: [], // filled in by emit()
        decorationSourceRanges: [],
        chordSymbol: null, // filled in by emit()
        chordSymbolSourceRange: null,
        chordFont: null,
        annotations: [],
        annotationSourceRanges: [],
        graceNotes: [],
          tuplet: null, // set by applyTuplet() on emit
        // `Z4` is FOUR bars' rest — the multiplier counts measures, not note lengths, and
        // a bare `Z` is one. Only a multi-measure rest carries it.
        measureCount: bars,
        sourceRange: sourceRange(token.start, last.start + last.length),
      },
      next: length.next,
    }
  }

  /** `A3` → 3/1, `A/` → 1/2, `A//` → 1/4, `A3/2` → 3/2. */
  private readLength(tokens: readonly Token[], from: number): { factor: Rational; next: number } {
    let i = from
    let numerator = 1
    let denominator = 1

    const first = tokens[i]
    if (first?.kind === 'digit') {
      // A digit run long enough to overflow parses as Infinity, which used to reach
      // rational() and hang gcd(). Zero IS valid here — `B0` is a legal zero-duration note.
      const value = Number.parseInt(this.text(first), 10)
      if (Number.isSafeInteger(value) && value >= 0) numerator = value
      else this.warnAt(first, 'malformed-length', `note length out of range: ${this.text(first)}`)
      i++
    }
    while (tokens[i]?.kind === 'slash') {
      i++
      const digits = tokens[i]
      if (digits?.kind === 'digit') {
        // `/0` is not a length. Ignore it rather than dividing by zero.
        const value = Number.parseInt(this.text(digits), 10)
        if (Number.isSafeInteger(value) && value > 0) denominator = value
        else
          this.warnAt(
            digits,
            'malformed-length',
            `note length divisor invalid: /${this.text(digits)}`,
          )
        i++
      } else {
        denominator *= 2
      }
      // `A////////…` doubles the denominator each time; stop before it overflows.
      if (!Number.isSafeInteger(denominator)) {
        this.warn('malformed-length', 'note length divisor overflowed', null)
        denominator = 1
        break
      }
    }
    return { factor: rational(numerator, denominator), next: i }
  }

  private text(token: Token): string {
    return this.src.slice(token.start, token.start + token.length)
  }
}

/**
 * Broken rhythm (`a>b`): one side is dotted, the other shortened by the same amount, so
 * the pair still fills the same time. n arrows give (2 - 2^-n) and 2^-n — `>` is 3/2 and
 * 1/2, `>>` is 7/4 and 1/4, `>>>` is 15/8 and 1/8.
 */
function brokenRhythmFactors(arrows: number): { long: Rational; short: Rational } {
  // Clamped: `2 * 2**arrows - 1` passes MAX_SAFE_INTEGER at 53 arrows and would throw in
  // rational(). Beyond about 4 the notation is meaningless anyway — `>>>>` already means
  // 31/16 against 1/16.
  const denominator = 2 ** Math.min(arrows, MAX_BROKEN_RHYTHM_ARROWS)
  return {
    long: rational(2 * denominator - 1, denominator),
    short: rational(1, denominator),
  }
}

/** Broken rhythm scales BOTH sounding and notated duration — unlike a tuplet. */
function scaleEvent(event: MusicEvent, factor: Rational): MusicEvent {
  return {
    ...event,
    duration: ratMul(event.duration, factor),
    notatedDuration: ratMul(event.notatedDuration, factor),
  }
}

/** Everything that can be written before a note and belongs to it. */
interface Attachments {
  /** `!class=name!` — see `Note.extraClass`. */
  extraClass?: string
  chordSymbol: string | null
  chordSymbolSourceRange: SourceRange | null
  decorations: string[]
  decorationSourceRanges: SourceRange[]
  annotations: string[]
  annotationSourceRanges: SourceRange[]
}

const noAttachments = (): Attachments => ({
  chordSymbol: null,
  chordSymbolSourceRange: null,
  decorations: [],
  decorationSourceRanges: [],
  annotations: [],
  annotationSourceRanges: [],
})

/**
 * A `"…"` span is an annotation when it opens with a placement char, otherwise it is a
 * chord symbol. `"^above"`, `"_below"`, `"<left"`, `">right"`, `"@x,y text"` are
 * annotations; `"Am7"` is a chord symbol.
 */
/**
 * **AN EMPTY `""` IS A CHORD, AND `includes('')` IS TRUE.**
 *
 * abcjs decides by POSITION — `isAnnotation = pos === "left" || "right" || "below" ||
 * "above" || !!rel_position` (`creation/add-chord.js:9`) — and an empty chord names no
 * position, so it is a chord symbol like any other: centred, `data-name="chord"`.
 *
 * Ours read the first character, and `''` is a substring of EVERY string, so
 * `'^_<>@'.includes(text[0] ?? '')` answered TRUE for the empty one. `""_G-_G` in
 * `visual-transpose-output-03` drew an empty `<text>` anchored `start` and named
 * `annotation` where abcjs writes one anchored `middle` and named `chord` — an element
 * with no ink at all, which only a byte comparison could see.
 */
const isAnnotation = (text: string): boolean =>
  text.length > 0 && '^_<>@'.includes(text[0] as string)

/**
 * Every `!name!` decoration abcjs accepts, as data.
 *
 * Strict drops anything not here, because abcjs does: an unrecognised name yields no
 * decoration and a warning. Reproducing that closes the `S1-decorations` strict-fidelity
 * gap, and closes it as a RULE rather than a patch for one name.
 *
 * FIVE lists, not one — `abc_parse_settings.js`. Taking only `legalAccents` (the obvious
 * one, and the one that omits `staccato`) dropped every dynamic and hairpin in the corpus
 * and cost five fixtures on the content gate:
 *
 *   legalAccents (66)             the ornaments, fingerings, repeats, `style=`
 *   volumeDecorations (11)        p, pp, f, ff, mf, mp, ppp, pppp, fff, ffff, sfz
 *   dynamicDecorations (8)        crescendo(/) diminuendo(/) glissando(/) ~( ~)
 *   accentPseudonyms (7)          aliases: < > tr plus emphasis ^ marcato
 *   accentDynamicPseudonyms (4)   <( <) >( >)
 *
 * Only the KEYS of the pseudonym tables matter here. abcjs rewrites them to canonical
 * names on the way out; we keep the source spelling, which the content gate allows for
 * because it compares decoration COUNT rather than vocabulary.
 *
 * `staccato` is the point of interest and is deliberately absent from all five. abcjs
 * simply forgot it, while its `.` shorthand hard-codes the name
 * (`abc_parse_music.js:785`). So `!staccato!F` silently loses its dot and `.F` keeps it —
 * abcjs's own bug, and strict's job is to have it too. That asymmetry is exactly why the
 * shorthand path is NOT filtered against this set.
 *
 * Non-strict modes accept any name, which is the ABC 2.1 reading: an unknown decoration
 * is one the renderer has no glyph for, not a parse error.
 */
/**
 * The two `%%MIDI` arms whose parameter SHAPE is not "whatever the whitespace split gave".
 * abcjs's own lists (`abc_parse_directive.js:480-484, 524-528`); see the `%%MIDI` handler.
 */
const MIDI_STRING_PARAM: ReadonlySet<string> = new Set(['gchord', 'ptstress', 'beatstring'])
const MIDI_FRACTION_PARAM: ReadonlySet<string> = new Set(['expand', 'grace', 'trim'])

const ABCJS_KNOWN_DECORATIONS: ReadonlySet<string> = new Set([
  // legalAccents
  'trill',
  'trillh',
  'lowermordent',
  'uppermordent',
  'mordent',
  'pralltriller',
  'irishroll',
  'accent',
  'fermata',
  'invertedfermata',
  'tenuto',
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '+',
  'wedge',
  'open',
  'thumb',
  'snap',
  'turn',
  'roll',
  'breath',
  'shortphrase',
  'mediumphrase',
  'longphrase',
  'segno',
  'coda',
  'D.S.',
  'D.C.',
  'fine',
  'beambr1',
  'beambr2',
  'slide',
  'marcato',
  'upbow',
  'downbow',
  '/',
  '//',
  '///',
  '////',
  'trem1',
  'trem2',
  'trem3',
  'trem4',
  'turnx',
  'invertedturn',
  'invertedturnx',
  'trill(',
  'trill)',
  'arpeggio',
  'xstem',
  'mark',
  'umarcato',
  'style=normal',
  'style=harmonic',
  'style=rhythm',
  'style=x',
  'style=triangle',
  'D.C.alcoda',
  'D.C.alfine',
  'D.S.alcoda',
  'D.S.alfine',
  // abcjs 6.7.3 (`abc_parse_settings.js:66-67`).
  'dacapo',
  'dacoda',
  'editorial',
  'courtesy',
  // volumeDecorations
  'p',
  'pp',
  'f',
  'ff',
  'mf',
  'mp',
  'ppp',
  'pppp',
  'fff',
  'ffff',
  'sfz',
  // dynamicDecorations
  'crescendo(',
  'crescendo)',
  'diminuendo(',
  'diminuendo)',
  'glissando(',
  'glissando)',
  '~(',
  '~)',
  // accentPseudonyms + accentDynamicPseudonyms — keys only
  '<',
  '>',
  'tr',
  'plus',
  'emphasis',
  '^',
  'marcato',
  '<(',
  '<)',
  '>(',
  '>)',
])

/**
 * abcjs strips a leading `^` or `_` before looking a decoration up — they force the mark
 * above or below the staff and are not part of its name. Only when something follows,
 * so bare `^` still resolves through `accentPseudonyms`.
 */
const decorationLookupName = (name: string): string =>
  name.length > 1 && (name[0] === '^' || name[0] === '_') ? name.slice(1) : name

/** Decoration shorthands. Safe to treat as decorations: none of these are note letters. */
/**
 * ⚠️ **A SHORTHAND AND ITS LONG FORM ARE DIFFERENT NAMES, AND abcjs KEEPS BOTH.** Its
 * oracle publishes `mordent` AND `lowermordent`, `pralltriller` AND `uppermordent`,
 * `irishroll` AND `roll` — so `M` is not `!lowermordent!` and `~` is not `!R!`. Ours
 * expanded each shorthand to the long name and erased the distinction, which the
 * element-VALUE gate saw on 26 rows.
 *
 * **AND IT IS NOT COSMETIC.** `abc_midi_flattener.js:404-419` dispatches on the name and
 * has no `irishroll` case at all, so `~` sounds PLAIN where `R` is rolled; `mordent` and
 * `lowermordent` are two different modifications. The drawing does not care — abcjs gives
 * each pair the same glyph (`decoration.js:179-188`) — which is why only a gate reading
 * the parse tree could state it.
 */
const DECORATION_SHORTHAND: Record<string, string> = {
  '.': 'staccato',
  '~': 'irishroll',
  H: 'fermata',
  J: 'slide',
  L: 'accent',
  M: 'mordent',
  O: 'coda',
  P: 'pralltriller',
  R: 'roll',
  S: 'segno',
  T: 'trill',
  // Lowercase `t` is a SEPARATE shorthand in abcjs, not a case-insensitive `T`:
  // `abc_parse_music.js:838` gives it `trillh`, the trill with a diacritical mark.
  t: 'trillh',
  u: 'upbow',
  v: 'downbow',
}

/**
 * Default q for `(p` — p notes in the time of q (ABC 2.1 §4.13). The odd sizes depend on
 * whether the meter beats in threes, so `(5` is 5-in-3 in 6/8 but 5-in-2 in 4/4.
 */
function defaultTupletQ(p: number, compound: boolean): number {
  switch (p) {
    case 2:
      return 3
    case 3:
      return 2
    case 4:
      return 3
    case 6:
      return 2
    case 8:
      return 3
    default:
      return compound ? 3 : 2
  }
}

/**
 * `{gfe}` grace pitches, or `{/g}` for an acciaccatura. Parsed from the raw inner text
 * rather than tokens — a grace group is a self-contained span with its own accidentals
 * and octave marks, and never carries durations.
 */
/**
 * `2`, `/`, `/2`, `3/2` — the same length grammar every note uses, and the same defaults:
 * a bare `/` is `/2`, a bare number is a multiplier, `1` when nothing is written.
 */
function graceLength(text: string): Rational {
  if (text === '') return rational(1)
  const m = /^(\d*)(?:(\/+)(\d*))?$/.exec(text)
  if (!m) return rational(1)
  const numerator = m[1] === '' || m[1] === undefined ? 1 : Number.parseInt(m[1], 10)
  if (m[2] === undefined) return rational(numerator)
  // `//` halves twice, as it does on a note.
  const denominator =
    m[3] === '' || m[3] === undefined ? 2 ** m[2].length : Number.parseInt(m[3], 10)
  return denominator === 0 ? rational(numerator) : rational(numerator, denominator)
}

function parseGracePitches(raw: string): {
  pitches: GracePitch[]
  /**
   * Characters inside the group that are neither a note, a rest nor a space — abcjs's
   * "We shouldn't get anything but notes or a space here, so report an error"
   * (`abc_parse_music.js:719-725`). Indices are into `raw`, so the caller can name each
   * character; a `[ceg]` chord contributes its two brackets.
   */
  unparsed: number[]
} {
  const text = raw
  const offset = 0
  /**
   * **A `/` MARKS THE NOTE AFTER IT, WHEREVER IT IS IN THE GROUP.** This stripped a LEADING
   * one and let every other fall through to the unknown-character arm, so `{A /B}` warned
   * and drew nothing where abcjs draws a slash on the `B`. See `GracePitch.acciaccatura`.
   */
  let pendingAcciaccatura = false
  const unparsed: number[] = []
  const pitches: GracePitch[] = []
  /**
   * **A SLUR INSIDE THE GROUP IS READ, NOT REPORTED.** abcjs parses each grace with
   * `getCoreNote`, which consumes a leading `(` onto the note's own `startSlur` and a
   * trailing `)` onto its `endSlur` (`abc_parse_music.js:691`) — so `{(CD)}` is a slur from
   * the first grace to the second, numbered at chord position 20 and therefore 2001. Ours
   * fell through to the "unknown character" arm and warned about both parens.
   */
  let pendingSlurs = 0
  /** `var inTie` — the group's own carry, not the tune's. See `GracePitch.startTie`. */
  let inTie = false
  let i = 0
  while (i < text.length) {
    if (text[i] === '/') {
      pendingAcciaccatura = true
      i++
      continue
    }
    if (text[i] === '(') {
      pendingSlurs += 1
      i++
      continue
    }
    if (text[i] === ')') {
      const at = pitches.length - 1
      const target = pitches[at]
      if (target !== undefined)
        pitches[at] = { ...target, slurEnds: (target.slurEnds ?? 0) + 1 }
      i++
      continue
    }
    let accidental: Accidental | null = null
    while (i < text.length && '^_='.includes(text[i] as string)) {
      accidental = combineAccidental(accidental, text[i] as string)
      i++
    }
    const letter = text[i]
    if (!letter || !/[a-gA-G]/.test(letter)) {
      // A SPACE ends a beam rather than erring, and a REST has its own message — see the
      // `grace-rest` warning at the call site.
      //
      // …**AND "ENDS A BEAM" IS A FACT THE GROUP HAS TO CARRY.** It was read here as
      // "not an error" and dropped; abcjs writes it onto the grace BEFORE the space.
      // See `GracePitch.endBeam`.
      if (letter === ' ' || letter === '\t') {
        const at = pitches.length - 1
        const target = pitches[at]
        if (target !== undefined) pitches[at] = { ...target, endBeam: true }
      } else if (letter !== undefined && !/[zx]/.test(letter)) {
        unparsed.push(offset + i)
      }
      i++
      continue
    }
    let octave = letter >= 'a' && letter <= 'g' ? 5 : 4
    i++
    while (i < text.length && (text[i] === "'" || text[i] === ',')) {
      octave += text[i] === "'" ? 1 : -1
      i++
    }
    // A GRACE'S LENGTH IS NOT DECORATIVE — it was skipped here as "lengths are ignored",
    // and it is what abcjs divides the half-note by. `{B2c/d/}` is 2, 1/2 and 1/2, and the
    // B gets four times what each of the others does; ignoring the lengths split the half
    // evenly and made it 0.041666 against abcjs's 0.083333. Only the RATIO survives, since
    // the multiplier normalises over their sum, so the unit note length never enters.
    const lengthStart = i
    while (i < text.length && /[0-9/]/.test(text[i] as string)) i++
    // …**AND THE `-` AFTER IT TIES THIS GRACE TO THE NEXT** — `getCoreNote` reads it onto
    // this note and the group's `inTie` carries it one iteration. See `GracePitch.startTie`.
    const startsTie = text[i] === '-'
    if (startsTie) i++
    pitches.push({
      step: letter.toLowerCase() as DiatonicStep,
      octave,
      accidental,
      length: graceLength(text.slice(lengthStart, i)),
      ...(pendingSlurs === 0 ? {} : { slurStarts: pendingSlurs }),
      ...(pendingAcciaccatura ? { acciaccatura: true as const } : {}),
      ...(startsTie ? { startTie: true as const } : {}),
      ...(inTie ? { endTie: true as const } : {}),
    })
    inTie = startsTie
    pendingSlurs = 0
    pendingAcciaccatura = false
  }
  return { pitches, unparsed }
}

/**
 * `Times-Roman 12`, `Times-Bold 16`, `Helvetica-BoldOblique 10` — a PostScript font name
 * and a point size, which is how `%%vocalfont` and its siblings are written.
 *
 * The name carries weight and style as suffixes after the family: `-Bold`, `-Italic`,
 * `-Oblique`, and combinations. Matched case-insensitively on the whole name rather than
 * split on `-`, because families themselves contain hyphens (`Times-Roman` is one face,
 * not a Times in Roman weight) and a split would read the family as a style.
 *
 * A missing size is not an error — `%%vocalfont Times-Bold` is legal and means "that
 * face, current size". It comes back as null and the caller keeps the size it had.
 */
/**
 * A chord symbol's TYPOGRAPHY — abcjs's six substitutions (`abc_parse_music.js:652-659`).
 *
 * `Bb` becomes `B♭` and `C#` becomes `C♯`, and a diminished/half-diminished/major mark
 * after the root becomes its own sign. It is not decoration: `♯` measures 16px in the
 * gchordfont where `#` measures 8.91, so `visual-transpose-output-01` — twenty-five chord
 * symbols, nearly all of them accidental-bearing — was 106.8px of horizontal spread.
 *
 * Only a DEFAULT-position chord: an annotation (`"^text"`, `"_text"`, …) is prose and is
 * left alone, which is abcjs's own branch. `%%freegchord` turns it all off; the directive
 * is not parsed here, so nothing reaches that switch yet.
 */
function prettifyChord(chord: string): string {
  return chord
    .replace(/([ABCDEFG0-9])b/g, '$1♭')
    .replace(/([ABCDEFG0-9])#/g, '$1♯')
    .replace(/^([ABCDEFG])([♯♭]?)o([^A-Za-z])/g, '$1$2°$3')
    .replace(/^([ABCDEFG])([♯♭]?)o$/g, '$1$2°')
    .replace(/^([ABCDEFG])([♯♭]?)0([^A-Za-z])/g, '$1$2ø$3')
    .replace(/^([ABCDEFG])([♯♭]?)\^([^A-Za-z])/g, '$1$2∆$3')
}

/**
 * `12`, `0.4cm`, `2in`, `30pt`, `30px` — a length in POINTS.
 *
 * `abc_tokenizer.js:776-781`: `pt` and `px` pass through, `cm` is `/2.54*72`, `in` is
 * `*72`, and a bare number is already points. Anything else is not a measurement.
 */
/**
 * **abcjs's OWN READING OF A MEASUREMENT — `tokenize` then `getMeasurement`**
 * (`abc_tokenizer.js:445-500`, `:752-784`), for strict mode. Differs from
 * `parseMeasurement` in three observable ways: a BARE float is `parseInt`-truncated
 * (`30.5` is 30), the unit may stand apart (`12 cm`), and a value is read off a token
 * LIST, so `%%sep` takes three in turn. `-` and a leading `.` are punctuation, so
 * `-3` reads and `.5in` does not. Each read returns null when abcjs's `used` is 0.
 */
function abcjsMeasurements(text: string): { next: () => number | null; done: () => boolean } {
  const tokens: string[] = text.match(/[A-Za-z]+|\d+(?:\.\d+)?|[^\s]/g) ?? []
  const isNumber = (t: string | undefined): t is string => t !== undefined && /^\d/.test(t)
  return {
    done: () => tokens.length === 0,
    next: () => {
      let num = ''
      if (tokens[0] === '-') {
        tokens.shift()
        // abcjs 6.7.3: a `-` with nothing after it is `used: 0` (`abc_tokenizer.js:758`).
        if (tokens.length === 0) return null
        num = '-'
      } else if (!isNumber(tokens[0])) return null
      num += tokens.shift()
      if (tokens.length === 0) return Number.parseInt(num, 10)
      let x = tokens.shift() as string
      if (x === '.') {
        if (tokens.length === 0) return Number.parseInt(num, 10)
        if (isNumber(tokens[0])) {
          num = `${num}.${tokens.shift()}`
          if (tokens.length === 0) return Number.parseFloat(num)
        }
        x = tokens.shift() as string
      }
      const value = Number.parseFloat(num)
      if (x === 'pt' || x === 'px') return value
      if (x === 'cm') return (value / 2.54) * 72
      if (x === 'in') return value * 72
      tokens.unshift(x)
      return value
    },
  }
}

/** `oneParameterMeasurement` / `getRequiredMeasurement` — ONE read that must end the text. */
function abcjsMeasurement(text: string): number | null {
  const m = abcjsMeasurements(text)
  const value = m.next()
  return value === null || !m.done() ? null : value
}

function parseMeasurement(token: string): number | null {
  const m = /^(-?\d+(?:\.\d+)?)(pt|px|cm|in)?$/.exec(token.trim())
  if (!m?.[1]) return null
  const value = Number.parseFloat(m[1])
  if (m[2] === 'cm') return (value / 2.54) * 72
  if (m[2] === 'in') return value * 72
  return value
}

/** `abc_parse_directive.js:1039-1042` — all three route to `measurefont`. */
const FONT_ALIASES: Readonly<Record<string, string>> = {
  barlabelfont: 'measurefont',
  barnumberfont: 'measurefont',
  barnumfont: 'measurefont',
}

/**
 * **A POSTSCRIPT FONT NAME CARRIES ITS WEIGHT AND STYLE, AND abcjs TRANSLATES IT.**
 *
 * `fontTranslation` maps each PostScript name to a WEB family plus a weight and a style,
 * so `%%voicefont Helvetica-Bold 10.0` draws `font-family="Helvetica" font-weight="bold"`
 * rather than naming a family no browser has (`parse/abc_parse_directive.js:62-160`).
 * Ours read the suffix for the weight — correctly — and then wrote the whole PostScript
 * name into `font-family`, which `visual-selection-01`'s golden denies in one attribute.
 *
 * Transcribed from abcjs's own switch rather than derived by splitting on `-`: a family
 * can contain a hyphen, and the table's faces are not all one word (`Bookman,serif`,
 * `"Helvetica Narrow",Helvetica`).
 */
const POSTSCRIPT_FONTS: Readonly<
  Record<string, { readonly face: string; readonly bold: boolean; readonly italic: boolean }>
> = {
  'Arial-Italic': { face: 'Arial', bold: false, italic: true },
  'Arial-Bold': { face: 'Arial', bold: true, italic: false },
  'Bookman-Demi': { face: 'Bookman,serif', bold: true, italic: false },
  'Bookman-DemiItalic': { face: 'Bookman,serif', bold: true, italic: true },
  'Bookman-Light': { face: 'Bookman,serif', bold: false, italic: false },
  'Bookman-LightItalic': { face: 'Bookman,serif', bold: false, italic: true },
  'Courier': { face: '"Courier New"', bold: false, italic: false },
  'Courier-Oblique': { face: '"Courier New"', bold: false, italic: true },
  'Courier-Bold': { face: '"Courier New"', bold: true, italic: false },
  'Courier-BoldOblique': { face: '"Courier New"', bold: true, italic: true },
  'AvantGarde-Book': { face: 'AvantGarde,Arial', bold: false, italic: false },
  'AvantGarde-BookOblique': { face: 'AvantGarde,Arial', bold: false, italic: true },
  'AvantGarde-Demi': { face: 'AvantGarde,Arial', bold: true, italic: false },
  'Avant-Garde-Demi': { face: 'AvantGarde,Arial', bold: true, italic: false },
  'AvantGarde-DemiOblique': { face: 'AvantGarde,Arial', bold: true, italic: true },
  'Helvetica-Oblique': { face: 'Helvetica', bold: false, italic: true },
  'Helvetica-Bold': { face: 'Helvetica', bold: true, italic: false },
  'Helvetica-BoldOblique': { face: 'Helvetica', bold: true, italic: true },
  'Helvetica-Narrow': { face: '"Helvetica Narrow",Helvetica', bold: false, italic: false },
  'Helvetica-Narrow-Oblique': { face: '"Helvetica Narrow",Helvetica', bold: false, italic: true },
  'Helvetica-Narrow-Bold': { face: '"Helvetica Narrow",Helvetica', bold: true, italic: false },
  'Helvetica-Narrow-BoldOblique': { face: '"Helvetica Narrow",Helvetica', bold: true, italic: true },
  'Palatino-Roman': { face: 'Palatino', bold: false, italic: false },
  'Palatino-Italic': { face: 'Palatino', bold: false, italic: true },
  'Palatino-Bold': { face: 'Palatino', bold: true, italic: false },
  'Palatino-BoldItalic': { face: 'Palatino', bold: true, italic: true },
  'NewCenturySchlbk-Roman': { face: '"New Century",serif', bold: false, italic: false },
  'NewCenturySchlbk-Italic': { face: '"New Century",serif', bold: false, italic: true },
  'NewCenturySchlbk-Bold': { face: '"New Century",serif', bold: true, italic: false },
  'NewCenturySchlbk-BoldItalic': { face: '"New Century",serif', bold: true, italic: true },
  'Times': { face: '"Times New Roman"', bold: false, italic: false },
  'Times-Roman': { face: '"Times New Roman"', bold: false, italic: false },
  'Times-Narrow': { face: '"Times New Roman"', bold: false, italic: false },
  'Times-Courier': { face: '"Times New Roman"', bold: false, italic: false },
  'Times-New-Roman': { face: '"Times New Roman"', bold: false, italic: false },
  'Times-Italic': { face: '"Times New Roman"', bold: false, italic: true },
  'Times-Italics': { face: '"Times New Roman"', bold: false, italic: true },
  'Times-Bold': { face: '"Times New Roman"', bold: true, italic: false },
  'Times-BoldItalic': { face: '"Times New Roman"', bold: true, italic: true },
  'ZapfChancery-MediumItalic': { face: '"Zapf Chancery",cursive,serif', bold: false, italic: false },
}

function parseFontSpec(
  spec: string,
  defaultPt: number = DEFAULT_VOCALFONT_PT,
  current?: LyricFont,
  /**
   * **A POSTSCRIPT FACE OVERRIDES THE MODIFIERS, IN abcjs.** `getFontParameter` returns
   * the translated font's OWN weight and style whenever `fontTranslation(face)` knows the
   * face, so `Times bold 20` draws `font-weight="normal"` while `Helvetica bold 20` draws
   * bold (`abc_parse_directive.js:288-298`). Measured 2026-12-14 against abcjs 6.7.3's SVG
   * on `%%titlefont`, `%%composerfont`, `%%gchordfont` and `%%vocalfont`. Strict only.
   */
  strict = false,
): LyricFont {
  // `box` may follow the size — `%%gchordfont Arial 10 box`. abcjs accepts it on eleven of
  // the font types (`fontTypeCanHaveBox`, `abc_parse_directive.js:60`) and it draws a frame
  // rather than changing the face.
  //
  // A BARE `box` IS A WHOLE DIRECTIVE — `%%partsfont box` names no face and no size, and
  // abcjs keeps both from the current setting (`getFontParameter`'s two `if (… === '')`
  // tails). It still costs 8px of lane, which is what that fixture is for.
  const boxed = /(^|\s)box\s*$/i.test(spec.trim())
  const trimmed = spec.trim().replace(/(^|\s)box\s*$/i, '')
  // THE MODIFIERS COME AFTER THE SIZE, NOT BEFORE IT — abcjs's format is
  // `<face> <utf8> <size> <modifiers> <box>` and `getFontParameter` leaves the `face`
  // state the moment it meets a number, reading `bold` / `italic` / `underline` as words
  // from there on (`abc_parse_directive.js:190-230`). Anchoring the size to the END of the
  // string instead meant `%%setfont-1 cursive 40 bold` found no size at all and silently
  // took the caller's default — which for a `%%setfont` is nothing, so a 40px phrase
  // measured as 2 and its row came out 12.09px short.
  const sizeMatch = /(^|\s)(\d+(?:\.\d+)?)(?=(?:\s+(?:bold|italic|oblique|underline))*\s*$)/i.exec(
    trimmed,
  )
  // `bold` / `italic` / `underline` BEFORE the size are modifiers too, never part of the
  // face — `getFontParameter`'s `face` state excludes all three.
  const faceWords = (sizeMatch ? trimmed.slice(0, sizeMatch.index) : trimmed).trim().split(/\s+/)
  const isModifier = (w: string) => /^(?:bold|italic|underline)$/i.test(w)
  const face = faceWords.filter((w) => !isModifier(w)).join(' ')
  const modifiers =
    faceWords.filter(isModifier).join(' ') + ' ' +
    (sizeMatch ? trimmed.slice(sizeMatch.index + sizeMatch[0].length) : '')
  // …AND THE FACE ITSELF IS TRANSLATED, when it is a PostScript name — see
  // `POSTSCRIPT_FONTS`. Anything not in abcjs's table passes through unchanged, which is
  // abcjs's own `default: return { face: fontFace, … }`.
  const size = sizeMatch?.[2] ? Number.parseFloat(sizeMatch[2]) : (current?.size ?? defaultPt)
  // A SIZE ALONE (`%%gchordfont 16`, or `* 16`) keeps the face AND its weight and style —
  // `processNumberOnly`. A definition with no face keeps only the face and the size.
  if (current !== undefined && face.replace(/^\*\s*/, '') === '' && modifiers.trim() === '' && sizeMatch !== null)
    return { ...current, size, box: boxed }
  const translated = POSTSCRIPT_FONTS[face === '' ? (current?.face ?? '') : face]
  if (strict && translated !== undefined)
    return {
      face: translated.face,
      size,
      bold: translated.bold === true,
      italic: translated.italic === true,
      box: boxed,
    }
  return {
    face: translated?.face ?? (face === '' ? (current?.face ?? '') : face),
    size,
    // A face may still SAY bold — `%%vocalfont Times-Bold 16` names one face — so both
    // roads are read. abcjs only honours the word, but the face spelling is what the
    // corpus's existing fixtures are gated on, and this widens rather than replaces it.
    bold: translated?.bold === true || /bold/i.test(face) || /\bbold\b/i.test(modifiers),
    italic:
      translated?.italic === true ||
      /italic|oblique/i.test(face) ||
      /\b(?:italic|oblique)\b/i.test(modifiers),
    box: boxed,
  }
}

/**
 * One syllable position in a `w:` line.
 *
 * `text` — sung on this note.
 * `skip` — `*`, nothing sung here.
 * `melisma` — `_`, the previous syllable is held through this note.
 *
 * `skip` and `melisma` both occupy a note, which is why alignment is the same either way;
 * they differ in what a renderer draws.
 */
interface Syllable {
  /**
   * `bar` is a `|` ALIGNMENT HINT, and unlike the other three it occupies no note: it
   * waits for the next BARLINE. See `alignSyllables`.
   */
  kind: 'text' | 'skip' | 'melisma' | 'bar'
  text: string | null
  range: SourceRange | null
  /**
   * The `%%vocalfont` in force WHEN THIS LINE WAS PARSED, or null for the default.
   *
   * Per syllable, and captured here rather than read later, because that is the only
   * place the answer is still available. A lyric line is parsed after the music line it
   * sits under, so the notes are already built and cannot carry it; and one lyric LINE
   * can span several fonts, since a `\` continuation may have a `%%vocalfont` between
   * its segments. Gonzato §4.1.4 is exactly that case — one line, three fonts.
   */
  font: LyricFont | null
  /**
   * **THE `_` WAS WRITTEN AGAINST THIS SYLLABLE, WITH NO SPACE BEFORE IT.** abcjs's
   * `addWord` takes `div = words[i]` — the character that ENDED the word — so `a_` gives
   * `{syllable: 'a', divider: '_'}` while `a _` gives `{syllable: 'a', divider: ' '}` and a
   * bare skip after it (`abc_parse.js:236-241`, `:260-264`). The divider is what
   * `addLyric` appends to the drawn string, so only the attached form prints an underscore.
   *
   * Ours derived the strict literal from "a melisma token follows", which is true of BOTH
   * spellings — so `w:a _ _ _` drew `a_` where abcjs draws `a`, and moved the syllable
   * 4.25px with it. See `MusicEvent.lyricMelismaStart`.
   */
  melismaDivider?: boolean
}

/**
 * **abcjs's `{syllable: "", divider: " "}`** — the entry a hint's wait pushes onto every
 * element it passes. Covered by the line, sung as nothing: it draws `&nbsp;`, where a note
 * the line never reached draws no lyric at all.
 */
const EMPTY_SYLLABLE: Syllable = { kind: 'skip', text: null, range: null, font: null }

/**
 * Split a `w:` line into per-note syllables.
 *
 * Whitespace separates notes. `|` is a barline-alignment hint and occupies no note. `*`
 * and `_` (melisma) occupy a note but carry no text. Within a token, `-` splits a word
 * across notes and each non-final piece keeps its hyphen. `~` is a hard space.
 *
 * A SPACED hyphen (`A - ve`) becomes its own syllable occupying a note, rather than
 * binding to the preceding one as `A- ve` does.
 *
 * ARBITRATED, 2026-07-19, and core diverges knowingly. The claim that "the corpus cannot
 * arbitrate this one because abcjs's .parse.json carries no lyric fields" was simply
 * wrong — the goldens carry lyrics on every fixture, and abcjs reads `A - ve,` as
 * syllable "A" with an attached hyphen, then a SKIPPED note, then "ve,". Core keeps the
 * reading. `ave-verum-corpus` is the fixture; the difference is recorded in the lyric
 * gate's divergence list rather than silently absorbed.
 */
function parseLyricSyllables(
  text: string,
  base: number,
  mode: CompatibilityMode = defaultMode,
  /** The `%%vocalfont` in force as this line is parsed; stamped on every syllable. */
  font: LyricFont | null = null,
): Syllable[] {
  const out: Syllable[] = []
  let i = 0
  while (i < text.length) {
    while (i < text.length && text[i] === ' ') i++
    if (i >= text.length) break
    const tokenStart = i
    while (i < text.length && text[i] !== ' ') i++
    const token = text.slice(tokenStart, i)
    // …and a standalone `|` is the same hint. `flush` has nothing to flush here, so this
    // pushes the entry directly rather than falling into the scan below.
    if (token === '|') {
      out.push({ kind: 'bar', text: null, range: null, font: null })
      continue
    }

    // Scan the token: `-` ends a syllable and keeps its hyphen; `_` ends one and emits a
    // hold; `*` ends one and skips a note. All three are SEPARATORS, so an attached one
    // behaves like a standalone one — the spec writes `A-_ma-zing_`, which is `A-` ·
    // hold · `ma-` · `zing` · hold.
    //
    // `*` used to be handled only as a whole token, so `Xiao* yan*` — the form every
    // real tune uses — kept the star inside the syllable AND emitted no skip, which put
    // every later syllable on the wrong note. Invisible while lyrics went unrendered and
    // ungated; abcjs's goldens have said `"Xiao", "", "yan", ""` all along.
    let buffer = ''
    let bufferStart = tokenStart
    const flush = (end: number, hyphen: boolean, melismaDivider = false): void => {
      if (buffer === '') return
      const raw = buffer.split('~').join(' ') // `~` is a hard space
      out.push({
        kind: 'text',
        text: decodeTextString(raw) + (hyphen ? '-' : ''),
        range: sourceRange(base + bufferStart, base + end),
        font,
        // abcjs's `divider`, which is the character that ENDED the word — see `Syllable`.
        ...(melismaDivider ? { melismaDivider: true } : {}),
      })
      buffer = ''
    }
    // MODE-GATED. A STANDALONE `-` (`A - ve`): abcjs binds the hyphen to the syllable
    // before it and consumes a note; here it is a syllable in its own right.
    // Arbitrated against the goldens 2026-07-19 — `ave-verum-corpus` is the fixture.
    if (isStrict(mode) && token === '-') {
      const previous = out[out.length - 1]
      if (previous?.kind === 'text' && previous.text !== null && !previous.text.endsWith('-')) {
        out[out.length - 1] = { ...previous, text: `${previous.text}-` }
      }
      out.push({ kind: 'skip', text: null, range: null, font: null })
      continue
    }

    for (let j = tokenStart; j < i; j++) {
      const ch = text[j] as string
      if (ch === '-') {
        flush(j, true)
        bufferStart = j + 1
      } else if (ch === '_') {
        flush(j, false, true)
        out.push({ kind: 'melisma', text: null, range: null, font: null })
        bufferStart = j + 1
      } else if (ch === '*') {
        flush(j, false)
        out.push({ kind: 'skip', text: null, range: null, font: null })
        bufferStart = j + 1
      } else if (ch === '|') {
        // A bar hint aligns the line to the next barline and occupies NO note. Attached as
        // often as standalone — `a |rin,` is real corpus text, and leaving it in the
        // buffer put a pipe inside the syllable.
        //
        // ✅ HONOURED SINCE 2026-09-09. It used to be DROPPED, and `scripts/zzledger.mjs`
        // measured that as a defect: `w:a b|c d e f g h` over `CDEF|GABc|` puts abcjs's
        // `c` on the FIRST NOTE OF BAR 2 and `&nbsp;` on note 3, where ours put `c` on
        // note 3 — every syllable after a hint on the wrong note. `alignSyllables` is the
        // distribution loop that reads it.
        flush(j, false)
        out.push({ kind: 'bar', text: null, range: null, font: null })
        bufferStart = j + 1
      } else {
        if (buffer === '') bufferStart = j
        buffer += ch
      }
    }
    flush(i, false)
  }
  return out
}

/** `>>>>` is already 31:1; past this the factors overflow and mean nothing musically. */
const MAX_BROKEN_RHYTHM_ARROWS = 8

const NOTE_STYLES: readonly NoteStyle[] = ['normal', 'x', 'harmonic', 'triangle', 'rhythm']

/**
 * `!style=harmonic!` sets the notehead shape; it is NOT a decoration and abcjs does not
 * record it as one. Pulls any `style=` entries out of the pending decoration list and
 * returns the resulting style.
 */
function resolveStyle(attachments: Attachments): NoteStyle | null {
  // NULL FOR ABSENT, NOT `'normal'`. An explicit `!style=normal!` is how a rhythm-notation
  // voice writes a note that keeps its real head — `U:n=!style=normal!` then `nG` — and
  // abcjs honours it per PITCH: "There is a style for the whole group of pitches, but there
  // could also be an override for a particular pitch", `c = chartable[elem.pitches[p].style]
  // [-durlog]` (`abstract-engraver.js:677-680`).
  //
  // Returning `'normal'` for both cases made the override indistinguishable from its
  // absence, so the caller's `inline === 'normal' ? voice().noteStyle : inline` handed the
  // voice's `rhythm` straight back and `nG` drew a slash. FOURTH time on this branch that a
  // representation, not a rule, was the defect.
  let style: NoteStyle | null = null
  const keep: string[] = []
  const keepRanges: SourceRange[] = []
  attachments.decorations.forEach((decoration, index) => {
    const match = /^style=(.+)$/.exec(decoration)
    const named = match?.[1] as NoteStyle | undefined
    if (named && NOTE_STYLES.includes(named)) {
      style = named
      return
    }
    keep.push(decoration)
    const range = attachments.decorationSourceRanges[index]
    if (range) keepRanges.push(range)
  })
  attachments.decorations = keep
  attachments.decorationSourceRanges = keepRanges
  return style
}

const REST_KINDS: Record<string, RestKind> = {
  z: 'normal',
  x: 'invisible',
  Z: 'multiMeasure',
  X: 'invisibleMultiMeasure',
  y: 'spacer',
}

/** `^^` is a double sharp, `__` a double flat, any `=` a natural. */
function combineAccidental(current: Accidental | null, raw: string): Accidental {
  if (raw === '=') return Accidental.natural
  const delta = raw === '^' ? 1 : -1
  const combined = (current ?? 0) + delta
  return Math.max(-2, Math.min(2, combined)) as Accidental
}

/**
 * Freeze the whole tree. `readonly` is erased at runtime, so this is the only thing that
 * makes the immutable-AST guarantee true for a JavaScript consumer.
 *
 * A `seen` set rather than an `isFrozen` short-circuit: the latter skipped the RECURSION
 * too, so anything already frozen kept mutable children. Arrays iterate by value —
 * getOwnPropertyNames allocates an index string per element, which on a large score is
 * hundreds of thousands of throwaway strings.
 *
 * Note this makes a consumer's `score.voices.push(x)` throw a TypeError under ESM's strict
 * mode. That is intended, and is the one way parse()'s output can raise.
 */
function deepFreeze<T>(value: T): T {
  // `isFrozen` doubles as the visited set: an object is frozen BEFORE its children are
  // walked, so a shared or cyclic reference stops here — the WeakSet it replaces cost 7% of
  // a headless render. ⚠️ So an object frozen ELSEWHERE is trusted to be deep already.
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item)
  } else {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

/**
 * Parse ABC source into one `Score` per tune.
 *
 * Never throws. Recovery is lenient and problems surface as
 * diagnostics rather than failure — so `ok: false` is reserved for `error`-severity
 * diagnostics, which nothing currently emits. The result is deeply frozen.
 */
export interface ParseOptions {
  /**
   * Which dialect to read. Defaults to `abcjs-strict`, which reproduces abcjs including
   * its bugs — see `CompatibilityMode`.
   */
  readonly mode?: CompatibilityMode
  /**
   * abcjs's `visualTranspose` render param — every pitch moved at parse time, key
   * signature and spelling with it. The same knob `%%visualTranspose n` turns, and the
   * DIRECTIVE wins where both are given because it is read later
   * (`abc_parse.js:529-536`).
   */
  readonly visualTranspose?: number
}

/**
 * **`\%` IS A LITERAL PERCENT, AND abcjs NEVER PUTS IT BACK.**
 *
 *     // If there is an escaped percent, then temporarily change it so it doesn't affect
 *     // the processing.
 *     strTune = strTune.replace(/\\%/g, "\u200B\uFF05")
 *
 * (`abc_parse.js:511-512`, new in **6.7.0**.) Two characters replace two characters, so
 * every source offset downstream is unmoved — which is the whole reason it is done this
 * way rather than by deleting the backslash — and the "temporarily" in its own comment is
 * wrong: nothing restores it. So `T:100\% Amazing` really does become
 * `100<ZWSP>％ Amazing` with a FULLWIDTH percent, and that is what abcjs draws.
 *
 * **THIS WAS FILED AS A DECISION AND IT WAS A STALE ONE.** `content-parity` carried a
 * paragraph saying the fixture came from 6.7.0 while our target was 6.6.3, where a `%`
 * truncates unconditionally, so "one note is the right answer for our target". The target
 * MOVED to 6.7.0 on 2026-08-08 and the note did not, so a fixture whose whole point is
 * this rule sat excluded for a week — and with it went every note after the escape, which
 * is why `escaped-percent`'s clock ran to 0.333s against abcjs's 1.667. The fifth time on
 * this branch that a note naming a cause is the reason a row stopped being read.
 */
const escapePercent = (source: string): string => source.replace(/\\%/g, '\u200B\uFF05')

/**
 * **WHATEVER LINE ENDINGS COME OUR WAY** — `strTune.replace(/\r\n?/g, '\n')`
 * (`abc_parse.js:497-498`), which is the FIRST thing abcjs does to a tune.
 *
 * A lone `\r` is one character replaced by one, so every offset downstream is unmoved and
 * the only thing that changes is where the lines are — and a classic-Mac file whose only
 * separator is `\r` was ONE line to this engine, which is a whole book rendering as an
 * empty 37.56px page.
 *
 * ⚠️ **A `\r\n` LOSES A CHARACTER, AND abcjs REPORTS THE SHORTER OFFSETS.** It normalizes
 * per TUNE, after the book was cut on the raw string, so a later tune's offsets are its RAW
 * start plus its NORMALIZED interior — a hybrid this does not reproduce. See
 * `ABCJS-DIFFERENCES.md`; the first tune of a CRLF book is exact either way.
 */
const normalizeLineEndings = (source: string): string => source.replace(/\r\n?/g, '\n')

/**
 * **A LINE THAT STARTS WITH A BACKSLASH IS A LATEX COMMAND, AND IT BECOMES SPACES.**
 *
 *     var arr = strTune.split("\n\\");
 *     … while (arr[i2][0] !== "\n") { arr[i2] = arr[i2].substr(1); arr[i2-1] += ' ' }
 *     strTune = arr.join("  ");
 *
 * (`abc_parse.js:500-510`.) Character for character, including the `\n` that preceded it —
 * the spaces are appended to the PREVIOUS line — so `\score{…}` between two music lines
 * costs nothing and moves nothing. Ours read it as music: `\latex` is an `l` decoration
 * short of a note, an `a`, a `t`, an `e`… 198.86px of page where abcjs draws 94.789 and a
 * warning where abcjs raises none.
 *
 * A backslash on the FIRST line is not one of these: `split` leaves it in the head piece,
 * and this regex needs the newline for the same reason.
 */
const blankLatexLines = (source: string): string =>
  source.replace(/\n\\[^\n]*/g, (m) => ' '.repeat(m.length))

/**
 * The three rewrites abcjs makes before it reads a single line, in its own order
 * (`abc_parse.js:497-512`) — line endings, latex commands, escaped percent. Idempotent, so
 * a caller that normalizes and then hands the result to `parse` costs nothing.
 *
 * ⚠️ **AND A HOST-FACING SURFACE THAT DERIVES ANYTHING FROM THE SOURCE MUST NORMALIZE IT
 * FIRST.** `tune.lines`'s spans are tiled per source line (`lines.ts`), and on a file whose
 * only separator is `\r` there are no lines to tile against: every element on the page
 * opened at character 0. The parser had it right and the projection was reading a different
 * string — the same class as `%%visualTranspose` reaching the layout and not the audio.
 */
export const normalizeSource = (source: string): string => normalizeBook(source).text

/**
 * **abcjs CUTS THE BOOK BEFORE IT NORMALIZES ANYTHING**, and each tune keeps its RAW start.
 * `bookParser` splits the stripped book on `"\nX:"` (`abc_parse_book.js:9-21`) and each
 * tune is then normalized on its own and parsed from its raw `startPos`
 * (`abc_tunebook.js:84`, `abc_parse.js:497-528`). So a `\r\n` book reports each tune's
 * offsets as its RAW start plus its NORMALIZED interior — tune 2 of `X:1⏎C|⏎⏎X:2⏎D|` is
 * `note15,16` — and normalizing the book whole put every later tune off by every `\r`
 * before it, an error that grew through a Windows tunebook one line at a time.
 *
 * So each chunk is normalized alone and PADDED back to its raw length — a whitespace line,
 * or an empty one, at its end, where both engines read nothing — and the next chunk opens
 * exactly where abcjs's does.
 *
 * ⚠️ **AND WHERE THE CHUNKS ARE IS abcjs's CUT, NOT THE `X:` LINES.** A classic-Mac book
 * has no `\n` for the split to find, so it is ONE tune however many `X:` lines the `\r`s
 * turn up — and a mid-tune `X:` is `case 'X': break;` (`abc_parse_header.js:557-558`).
 * `chunkStarts` is what `Parser` honours an `X:` at.
 */
export function normalizeBook(source: string): {
  text: string
  chunkStarts: ReadonlySet<number>
  /** Where a whitespace-only line ends a tune — see `blankCuts` below. */
  blankCuts: ReadonlySet<number>
} {
  const lead = /^\s*/.exec(source)?.[0].length ?? 0
  const pieces = source.slice(lead).split('\nX:')
  const chunkStarts = new Set<number>()
  /**
   * **A WHITESPACE-ONLY LINE ENDS THE TUNE, AND ONLY abcjs's RAW CUT SAYS WHICH.** abcjs
   * 6.7.3 truncates each tune at its first `/\n[ \t]*\n/` (`abc_parse_book.js:37-38`) —
   * on the RAW chunk, before line endings are normalized — so `"  \r\n"` is NOT a blank
   * line (the `\r` is neither space nor tab) and the walk carries on past it, where
   * `"  \n"` ends the tune. The empty line already ends the chunk in `processLine`; this
   * set names the NORMALIZED line start of each cut a whitespace line makes, which is the
   * one case the normalized text cannot tell apart.
   */
  const blankCuts = new Set<number>()
  const leadingChunk = pieces.length > 1 && !pieces[0]?.startsWith('X:')
  const normalizeChunk = (piece: string): string =>
    escapePercent(blankLatexLines(normalizeLineEndings(piece)))
  let text = source.slice(0, lead)
  /**
   * ⚠️ **AND A LEADING `%%` BLOCK MOVES EVERY TUNE BACK BY ITS OWN `\r`s.** Its lines are
   * kept RAW — `split('\n')` leaves each one's `\r` on it — and prepended to each tune,
   * which is parsed from `startPos - header.length` and THEN normalized
   * (`abc_parse_book.js:26-37`). The `\r`s count in the start and not in the walk, so
   * every tune's offsets land one character early per header line.
   */
  const header =
    pieces.length > 1 && !pieces[0]?.startsWith('X:')
      ? (pieces[0] ?? '').split('\n').filter((l) => l.startsWith('%%') && l.endsWith('\r')).length
      : 0
  pieces.forEach((raw, k) => {
    const piece = k === 0 ? raw : `X:${raw}`
    chunkStarts.add(text.length)
    // The leading `%%` chunk is shifted off before abcjs truncates anything.
    const cut = k === 0 && leadingChunk ? null : /\n[ \t]*\n/.exec(piece)
    if (cut !== null && cut.index > 0)
      blankCuts.add(text.length + normalizeChunk(piece.slice(0, cut.index + 1)).length)
    let norm = normalizeChunk(piece)
    let pad = piece.length - norm.length - (k === 0 ? header : 0)
    // …and where that asks for LESS than the chunk's own length, what goes is the newline
    // its last `\r` became — the split ate the `\n` after it, so it ends the chunk.
    while (pad < 0 && /\s$/.test(norm)) {
      norm = norm.slice(0, -1)
      pad += 1
    }
    text += norm + (pad > 0 ? `\n${' '.repeat(pad - 1)}` : '')
    if (k < pieces.length - 1) text += '\n'
  })
  return { text, chunkStarts, blankCuts }
}

export function parse(source: string, options: ParseOptions = {}): ParseResult {
  HOST_TRANSPOSE = options.visualTranspose ?? 0
  const mode = options.mode ?? defaultMode
  // WHICH ESCAPE TABLE THE TEXT DECODER READS — abcjs's fixed map in strict, ABC 2.1's
  // generic combining marks everywhere else. Set here rather than threaded through the
  // fourteen `decodeTextString` call sites, which is the shape `JAZZ_CHORDS` and
  // `PERC_MAP` already take in the renderer. See `setAbcjsEscapes`.
  setAbcjsEscapes(isStrict(mode))
  const book = normalizeBook(source)
  return deepFreeze(new Parser(book.text, mode, book.chunkStarts, book.blankCuts).parse())
}

/**
 * `T:Title $1bold$0 reg` → the phrases it is written in — abcjs's `parseFontChangeLine`
 * (`abc_parse_directive.js:727-748`), ported branch for branch.
 *
 * Returns the STRING unchanged when there is nothing to split, which is abcjs's own return
 * type and not a convenience: a plain row and a phrase row advance the top-text block by
 * DIFFERENT rules, so the distinction has to survive as far as the renderer. See
 * `advanceRich` in `layout.ts`.
 *
 * The branches, all of them load-bearing:
 *  - `$$` is a literal `$`, swapped out to `\x03` before the split and back after.
 *  - only the FIRST character after `$` is the font number — `$11924` is font 1 then the
 *    text `1924`, not font 11.
 *  - `$0` returns to the field's own font, so its phrase carries no font at all.
 *  - a `$N` with no `%%setfont-N` is NOT an error and NOT a font: abcjs appends
 *    `'$' + part` to the PREVIOUS phrase, so the marker stays visible as typed.
 */
/**
 * **A TRAILING ARTICLE IS MOVED TO THE FRONT** — `T:Transformed, A` is titled
 * `A Transformed`. abcjs's `theReverser` (`abc_tokenizer.js:679-720`), applied to every
 * `T:` before `setTitle` decides whether it is the title or a subtitle.
 *
 * Eleven patterns tried IN ORDER, first match wins, each anchored at the end. A leading
 * `N.` track number is lifted off first and put back in front of the result, so
 * `1. Chanter, Le` becomes `1. Le Chanter`.
 */
const ARTICLE_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/,\s*The$/, 'The '],
  [/,\s*the$/, 'the '],
  [/,\s*A$/, 'A '],
  [/,\s*a$/, 'a '],
  [/,\s*An$/, 'An '],
  [/,\s*an$/, 'an '],
  [/,\s*Da$/, 'Da '],
  [/,\s*La$/, 'La '],
  [/,\s*Le$/, 'Le '],
  [/,\s*Les$/, 'Les '],
  [/,\s*Ye$/, 'Ye '],
]

function theReverser(str: string): string {
  for (const [pattern, replace] of ARTICLE_PATTERNS) {
    const match = pattern.exec(str)
    if (match === null) continue
    const number = /^(\d+)\./.exec(str)?.[1]
    const body = number === undefined ? str : str.replace(`${number}.`, '').trim()
    const result = replace + body.substring(0, body.length - match[0].length)
    return number === undefined ? result : `${number}. ${result}`
  }
  return str
}

function parseFontChangeLine(text: string, setfont: readonly (LyricFont | undefined)[]): RichText {
  // The sentinel is abcjs's own — `\x03` is what it swaps `$$` to so the split cannot see
  // it, and using any other character would change which strings round-trip.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: abcjs's `$$` sentinel, ported
  const swapped = text.replace(/\$\$/g, '\x03')
  const parts = swapped.split('$')
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the same sentinel, restored
  const restore = (v: string): string => v.replace(/\x03/g, '$')
  if (parts.length <= 1 || setfont.length === 0) return restore(swapped)
  const phrases: { font: LyricFont | null; text: string }[] = []
  if (parts[0] !== '') phrases.push({ font: null, text: restore(parts[0] as string) })
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i] as string
    if (part[0] === '0') {
      phrases.push({ font: null, text: restore(part.substring(1)) })
      continue
    }
    const which = Number.parseInt(part[0] ?? '', 10)
    const font = Number.isNaN(which) ? undefined : setfont[which]
    if (font !== undefined) {
      phrases.push({ font, text: restore(part.substring(1)) })
    } else {
      // No such `%%setfont`: the marker is literal, glued onto whatever came before.
      const last = phrases[phrases.length - 1]
      if (last === undefined) phrases.push({ font: null, text: `$${restore(part)}` })
      else phrases[phrases.length - 1] = { ...last, text: `${last.text}$${restore(part)}` }
    }
  }
  return phrases
}

/**
 * The two escapes a QUOTED chord or annotation understands — `abc_tokenizer.js:784-788`.
 *
 * Deliberately not the accent machinery: `translateString` maps `\`a` to `à` and leaves
 * anything it does not know with its backslash intact, and `\n` is not one of its cases.
 * A chord gets this instead, and only a chord.
 */
const substInChord = (str: string): string => str.replace(/\\n/g, '\n').replace(/\\"/g, '"')

/**
 * The eleven font types abcjs lets `box` apply to — `fontTypeCanHaveBox`
 * (`abc_parse_directive.js:60`). Anywhere else the word is an extra parameter it warns
 * about and drops.
 */
const BOXABLE_FONTS: ReadonlySet<string> = new Set([
  'gchordfont',
  'measurefont',
  'partsfont',
  'annotationfont',
  'composerfont',
  'historyfont',
  'infofont',
  'subtitlefont',
  'textfont',
  'titlefont',
  'voicefont',
])
const boxable = (type: string): boolean => BOXABLE_FONTS.has(type)
