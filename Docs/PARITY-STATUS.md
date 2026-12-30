# Parity status — abcts vs abcjs 6.7.3

**As of 2026-12-30.** abcts renders the same SVG file and writes the same MIDI file as abcjs
6.7.3, byte for byte, on every tune in its main test corpus, apart from a small set of
declared cases where abcjs itself produces broken output (listed below). One tune in a second
corpus is still open.

| Surface | What is compared | Result |
|---|---|---|
| Rendering | The SVG file, byte for byte, on 710 corpus tunes rendered headless | **0 differ** (6 declared divergences) |
| Rendering, wider corpus | The SVG file, byte for byte, on 401 tunes from a second corpus, in five output flavours (plain, with classes, print, stacked, stacked print) | **0 differ** (`dotted-tie-space` closed 2026-11-19) |
| Rendering, in a browser | abcts and abcjs in the same page, diffed live, in WebKit and in Chrome | **0 of 704** in each (6 declared) — run against abcjs 6.7.3 on 2026-12-15 |
| Rendering, under host options | The whole corpus under each of 26 renderer options a host passes (`responsive`, `scale`, `print`, `wrap`, `add_classes`, …) | **5 of 18,304** comparisons — 4 are cases abcjs itself crashes on or draws a debug marker, 1 is a last-digit difference in a page height — run against 6.7.3 on 2026-12-15 |
| Glyph placement | Notehead, ledger and stem centres to 0.05px, against abcjs's own SVGs | **0 of 151** |
| MIDI | The MIDI file, byte for byte | **0 differ** (19 declared divergences) |
| Audio events and timing | Every note's pitch, start, duration and volume; the playback clock; timing callbacks; the chord accompaniment grid | **0 differ** |
| Playback, everyday tunebooks | Every note's pitch, start and duration on 5,684 distinct tunes from session tunebooks | **0 differ** (2026-12-30); abcjs itself throws on 1 |
| Parse and tune object | Every value of every element, source spans, voices, warnings, metadata and the tune accessors | **0 differ**, apart from the rendering divergence below |
| Public API | abcjs's 64 public symbols | **0 missing** |
| Test suite | `npm test` | **3,608 of 3,608 pass** (2026-12-30) |

## Declared divergences

Where abcjs produces broken output, abcts declines to reproduce it. Each case is written up
with evidence in [`ABCJS-DIFFERENCES.md`](ABCJS-DIFFERENCES.md); nothing else is excluded from
any comparison.

- **Rendering, 6 tunes:** abcjs draws a red debug string into the music for a note longer
  than a breve (1 tune), and an unknown clef name (5 tunes), where abcts reproduces the
  warning and the undrawn clef but not abcjs's debug output.
- **MIDI, 19 tunes:** abcjs writes `NaN` into the tempo of 16 tunes (abcts writes the default
  tempo), and throws without producing a file on 3.

## What this does not prove

- Parity is only as broad as the corpus: abcjs's own test suite plus purpose-built control
  tunes. These figures mean parity on every axis measured, not on every possible tune.
- The figures are for the default `abcjs-strict` mode. `abcjs-extended` matches strict except
  where `ABCJS-DIFFERENCES.md` gives it leave to differ.
- Nothing here plays real audio. Soundfont decoding and browser `AudioContext` scheduling are
  compared through recorders, not listened to; a site should smoke-test playback itself.

## Re-running

```bash
npm test                          # most comparisons above
npm run parity                    # every parity figure in one view
npm run build && node scripts/zzlive.mjs     # live browser comparison (needs playwright-core)
npm run build && node scripts/zzopts.mjs     # host-option comparison
```
