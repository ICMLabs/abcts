# Typescript library for rendering standard music notation in a browser
## Note: Fork and port from [abcjs](https://github.com/paulrosen/abcjs) by Paul Rosen and Gregory Dyke, [MIT License](https://github.com/paulrosen/abcjs/blob/main/license.js)

### Note: API surface matches that of abcjs in order to ensure abcjs compatilility (which also means any/all bugs, gaps and behaviors that exist in abcjs will exist in abcts)

## Install

abcts is on npm: [npmjs.com/package/abcts](https://www.npmjs.com/package/abcts).

```sh
npm install abcts
```

```js
import { renderAbc } from 'abcts/compat'

renderAbc('paper', 'X:1\nT:Scale\nM:4/4\nL:1/4\nK:C\nCDEF|GABc|]')   // the id of an element on the page
```

`abcts/compat` has the abcjs API, so code written for abcjs keeps working. Without a bundler, load the script and use the `ABCTS` global:

```html
<div id="paper"></div>
<script src="https://cdn.jsdelivr.net/npm/abcts@1"></script>
<script>ABCTS.renderAbc('paper', 'X:1\nK:C\nCDEF|GABc|]')</script>
```

From a shell, `npx abcts tune.abc -o tune.svg` writes a tune as an SVG file.

abcts has its own version numbers; the abcjs version it matches is under Parity status.

## Parity status

As of 2026-11-18, abcts matches abcjs 6.7.3 (the reference moved from 6.7.1 that day: ledger-line spacing, `!dacapo!`/`!dacoda!`, whitespace-only lines ending a tune, a lone `-` measurement and `beambr` over rests) on every axis this repo has built a way to
measure — the **SVG file byte for byte** (headless, and live in WebKit and Chrome, last run 2026-12-15), the
**MIDI file byte for byte**, the audio event list and timings, the parse tree, and the whole
public API surface.

**[`Docs/PARITY-STATUS.md`](Docs/PARITY-STATUS.md)** is the dated table: every gate, what it
compares, what it does *not* prove, and the handful of cases where abcts deliberately differs
because abcjs itself produces broken output. Each of those is written up with evidence in
[`Docs/ABCJS-DIFFERENCES.md`](Docs/ABCJS-DIFFERENCES.md).
