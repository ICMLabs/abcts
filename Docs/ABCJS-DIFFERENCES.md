# What abcts fixes — abcjs bugs and gaps, verified

abcts's default mode, `abcjs-strict`, reproduces abcjs **exactly, bugs included**. That is
the point: a drop-in replacement whose default output differs from the thing it replaces
is not a drop-in.

Opt into `abcjs-extended` and each item below is corrected. Apart from these items,
`abcjs-extended` produces the same output as `abcjs-strict`.

```js
import { renderAbc } from 'abcts/compat'   // abcjs's API, abcjs's output
import { parse, render } from 'abcts'      // render(score, { mode: 'abcjs-extended' })
```

A few items are different in both modes: where abcjs crashes, hangs, writes a corrupt file
or prints a debug message onto the score, abcts does not reproduce it. Those are marked
**both modes**.

## How this list was verified

Every entry was checked against abcjs's own output — its parse tree, its element data or
the SVG and MIDI it writes — not inferred from reading its source. Where a claim comes from
reading code rather than output, it says so. Source references are to abcjs's own files.

---

## Parsing

### `+:` field continuation is not implemented — and the text becomes music

ABC 2.1 §3.2 lets a text field continue on the next line with `+:`. abcjs has no handling
for it, so the continuation falls through to the music parser and the words are lexed as
notes. A copyright notice continued across two lines renders as noteheads made from the
letters of the text (`b`, `e`, `g`, `c`, `d`, `a`, `f` are all note letters), and the real
lyric that follows is dropped. abcjs's own warnings report "Unknown character ignored" for
the consonants.

### `I:` information fields are ignored

ABC 2.1 §11.4 defines `I:<directive>` as equivalent to `%%<directive>`. abcjs has no `I:`
case at all. Inside a lyric continuation the field's own text is **sung**: `I: vocalfont
Times-Bold 16` puts "vocalfont", "Times", "Bold" and "16" under four noteheads.

### There are only eight inline fields, and `[U:` is not one

`letter_to_inline_header` is a switch with exactly eight arms: `[I:`, `[M:`, `[K:`, `[P:`,
`[L:`, `[Q:`, `[V:` and `[r:` (`abc_parse_header.js`). ABC 2.1 §4.19 allows any field
inline that is legal in a tune body, which includes `U:`, `w:` and `T:`. Anything outside
the eight is read as a chord that fails, with abcjs warning its way through the characters.

`[U:n=!accent!]nCDEF|` therefore gives, in abcjs, seven warnings, an **invisible barline**
carrying the accent, and four plain notes; the macro is never defined.

| | `abcjs-strict` | `abcjs-extended` |
|---|---|---|
| `[U:n=!accent!]` | reproduced: no field, seven warnings, the accent on an invisible bar | the macro is defined and `n` is an accent |

A **header** `U:` works in both — abcjs supports that one.

### An unknown clef name prints a red `clef=x` into the page — both modes

`parseKey`'s clef arm warns `Expected clef name. Found x` and then falls through, so **the
literal name becomes the clef's type** (`abc_parse_key_voice.js`). `createClef` has no case
for it and its `default:` arm adds a debug element (`create-clef.js`), so the page gets

    <text stroke="#ff0000" text-decoration="underline" …><tspan>clef=x</tspan></text>

and the element also reserves a chord-symbol lane above the staff on a tune that has no
chord symbol. Only an explicit `clef=` reaches this: `K:C clef=x` does, `K:C x` does not.

**abcts draws no clef, no marker, and reserves no lane.** It does reproduce the rest: the
clef is not drawn, the notes keep their treble positions, and the `Expected clef name` warning
is raised at the clef token.

### `%%beginps` with a non-empty body never returns — both modes

`beginps`'s reader advances the tokenizer but never reassigns the variable it tests:

    case "beginps":
        line = tokenizer.nextLine();
        while (line && line.indexOf('%%endps') !== 0) {
            tokenizer.nextLine();          // <- the result is DISCARDED
        }

(`abc_parse_directive.js`.) Unless the very first line after `%%beginps` is `%%endps`, the
loop runs forever:

| input | abcjs |
|---|---|
| `%%beginps` then `%%endps` | renders normally |
| `%%beginps` then any other line | **never returns** |

abcts parses the block, warns `Unknown directive: beginps`, and returns. **abcts does not
reproduce a hang**: there is no output to match, and a parser that user-supplied ABC can make
spin forever is a denial of service, not a rendering difference.

### `%%staffnonote 0` over a tune of pure rests crashes `extractMeasures` — both modes

`cleanUp` removes every staff that holds no real note (`tune-builder.js`), so a tune whose
every voice is rests ends with an empty staff array — which is truthy. `extractMeasures`
then reads its first entry with a hard-coded bound of `1` (`api/abc_tunebook.js`) and throws
`TypeError: Cannot read properties of undefined (reading 'voices')`.

abcts returns the measures. The SVG for the same tunes is identical in both engines; only
this API differs.

### `!staccato!` is dropped, while `.` works

abcjs accepts a `!name!` decoration only if the name appears in one of its decoration
tables. `staccato` is in none of them — its `.` shorthand is handled separately — so the long
form silently draws nothing.

### An unclosed `+decoration+` eats six characters

abcjs's `getBrackettedSubstring` gives up after five error characters "so that a missing
end quote won't eat up the entire line", consuming the `+` and five more rather than
treating the `+` as a literal.

*From reading `abc_parse_music.js`; the six-character span is confirmed in output.*

### A spaced lyric hyphen consumes a note

`A - ve` — a hyphen with spaces around it — is read by abcjs as syllable `A` with the hyphen
attached, then a **skipped note**, then `ve`. The bare hyphen is not a syllable of its own,
so the syllables after it land one note late.

### `s:` symbol lines are read as lyrics

ABC 2.1 §8.2 defines `s:` as a line of decorations aligned under its music line, sharing
`w:`'s token grammar. abcjs reads the line with its `w:` parser and prints the tokens as
sung text: a note carrying `s: !trill!` gets the literal string `!trill!` under the staff.
If a real `w:` line is already there, the symbols become its second verse.

abcts aligns the same tokens onto the notes as decorations.

*From reading abcjs's source, not measured. Its own comment in `parse/abc_parse.js` states
the behaviour: "Currently copied from w: line. This needs to be read as symbols instead."*

### Microtonal source ranges are inconsistent with themselves

abcjs's character span for `^3/2G` starts at the `G`, excluding the accidental — while its
span for a plain `^G` starts at the `^` and includes it. An editor mapping a caret to a
note therefore finds nothing inside `^3/2`.

---

## Rendering

### Three-quarter-tone accidentals draw nothing

abcjs knows the quarter-tone pair (`^/` and `_/`) and nothing wider. `^3/2G` yields no
accidental glyph — the note is drawn with **no accidental at all**, silently changing the
pitch a reader sees.

### A note longer than a breve draws a red debug string — both modes

abcjs's notehead table has one entry past the breve, so a duration of four whole notes or
more reaches `createNoteHead` with no glyph. abcjs answers with a debug element that ships
in the released build:

    if (c === undefined)
      abselem.addFixed(new RelativeElement("pitch is undefined", 0, 0, 0, { type: "debug" }));

It draws as red underlined text, `pitch is undefined`, at the note's position, and reserves a
chord-symbol lane above the staff. The same happens at the short end, past the 128th note.

abcts reproduces everything else about the element — no notehead, no stem, the ledger lines
— but does not draw the marker or reserve its lane.

### A wrapped tune that changes a font prints `element type font` on the score — both modes

When a host passes `wrap`, abcjs merges source lines, and a line whose `vocalfont`,
`gchordfont` or `tripletfont` differs from the previous one has that font inserted as a voice
element (`data/deline-tune.js`). The engraver has no case for it, so its `default:` arm
prints the literal text `element type font` in red, underlined, and reserves a chord-symbol
lane (`write/creation/abstract-engraver.js`) — on a tune whose ABC is entirely valid.

**abcts does not draw it or reserve its lane**, as with the other debug markers above.
Everything else about the merge is reproduced.

### `%%vskip` under `wrap` throws inside abcjs's `wrapLines` — both modes

With a host `wrap`, a `%%vskip` that makes an output row non-music leaves abcjs reading a
staff on a row that has none, and it throws:

    TypeError: undefined is not an object (evaluating 'l[p]')

abcjs renders nothing for the tune. abcts renders it: the `%%vskip` applied and the staff
drawn.

### A grace note on an invisible rest is drawn at `NaN` — both modes

`{g}x2` puts abcjs's grace-note flag at `M NaN 66.87` — a literal `NaN` in the path, so the
flag is not drawn by any renderer that parses it. The grace's head and stem are placed
normally. An ordinary rest (`{g}z2`) and a note are fine.

abcts draws the flag where the head and stem imply. Reproducing it would mean writing
invalid output rather than merely different output.

### `%%vocalfont` is parsed and never used

abcjs stores the resolved font on each element at parse time and reads it nowhere when
drawing. Every lyric renders in the default font however many times the directive is set.

### A chord takes its notehead shape from the first note only

`[C4G]` is a whole note and a quarter note written together. abcjs draws **two whole-note
heads**; `[CG4]` draws two quarter-note heads. The first note's duration decides the shape
for every head in the chord.

### A melisma prints its underscore

`_` in a `w:` line means "hold the previous syllable across this note", and engraving draws
an extension line. abcjs prints the literal `_` character instead, on every verse that holds
one (`abstract-engraver.js`). abcts suppresses the literal on all verses and draws an
extender line for verse 1.

### Mid-tune `Q:` is not mid-tune

A `Q:` anywhere in a tune sets the tune-level tempo, and abcjs draws the mark at the head of
the first system — **ahead of music that precedes the field in the source**. A tempo change
partway through a tune cannot be expressed.

### `%%systemsep` and `%%linesep` are parsed and never read

Both are stored by the directive parser and consulted nowhere.

*From reading `abc_parse_directive.js`, corroborated in output.*

### A declared edge of zero is read as no edge at all

`relative-element.js` sets `if (opt.top) this.top = opt.top` and the same for `bottom`, and
**`0` is falsy**, so an element that declares an edge at the reference pitch keeps the
default instead. `K:C clef=alto2` declares a bottom of 0, abcjs ignores it, and the staff
reserves space it does not need. abcts honours the declaration.

### A held syllable reserves four pitch instead of a line of its font

The same falsy-zero pattern, one line up in `relative-element.js`: a held syllable's text is
pure whitespace, which measures as zero height, so the element takes abcjs's default of four
pitch. At small lyric font sizes (below about 10pt) that default is larger than the text, so
the lyric lane stops shrinking with the font. abcts reserves the font's own line height.

*Visible only in a browser, where text is measured for real.*

### A space stops ending a beam if anything intervenes

A space between notes normally breaks a beam. In abcjs it only does so when nothing has
come between the space and the note — and a character abcjs merely *warns* about counts as
something, despite contributing nothing to the music.

---

## MIDI and host options

### A tune with no music writes `NaN` into the MIDI tempo — both modes

A tune with no music has no tempo command, so `Math.round(60000000 / undefined)` is `NaN`,
and abcjs pads the string `"NaN"` into the tempo bytes (`abc_midi_create.js`):

    abcjs   %00%FF%51%03%00%0N%aN      ← the tempo is the characters of "NaN"
    abcts   %00%FF%51%03%05%16%15      ← 333,333 microseconds, abcjs's own 180bpm default

`%0N` and `%aN` are not hex. abcjs's own binary decoder reads them as 0 and 10, so the file
has a tempo of about 2.6 microseconds per quarter note. **abcts does not reproduce a corrupt
file** and writes the 180bpm default instead.

### `timeBasedLayout: {}` writes `NaN` into every x on the line — both modes

abcjs's time-based layout adds the option's `minPadding` to every element's width
(`layout/layout-in-grid.js`), so an absent `minPadding` makes every position after the
line's first `NaN`:

    abcjs   M 57.141 …   M NaN …   M NaN …   M NaN …
    abcts   M 57.141 …   M 58.438 …   M 59.735 …   M 61.033 …

abcjs's own type definitions declare the field optional, so `{}` is a legal call. abcts
reads the absent value as 0; `{minPadding: 0}` is identical in both engines.

### `getMidiFile` throws on some tunes, and the host gets no file — both modes

Not a wrong byte — no output at all:

- **A title with a font change** (`$1bold$0`) is an object, not a string, and abcjs's
  track-name encoder calls `charCodeAt` on it: `e.charCodeAt is not a function`.
- **`Cannot read properties of undefined (reading 'el_type')`** on some tunes with endings,
  past the first tune of a file.

abcts produces a playable file in each case. For the font-change title, the title is left out
of the track name, since a MIDI track name is a plain byte string.

---

## What abcts adds beyond fixing these

`abcjs-extended` corrects the items above and adds styled noteheads, phrase and tremolo marks,
three-quarter-tone glyphs and per-segment lyric fonts.

---

## Fairness

abcjs is a large, long-lived and genuinely useful library, and abcts derives from it —
including, with attribution and under its MIT licence, its glyph outlines. Several items
above are unimplemented corners of a wide specification rather than mistakes, and the ABC
standard is large enough that no implementation covers all of it.

The list exists because a replacement has to be specific about what it changes, and
because reproducing these faithfully in strict mode is a feature rather than an oversight.

---

## Reference

| Mode | Compared against |
|---|---|
| `abcjs-strict` | abcjs 6.7.3's own parse trees, element data, SVG and MIDI output |
| `abcjs-extended` | abcm2ps and abc2svg behaviour, observed output only, never source |
