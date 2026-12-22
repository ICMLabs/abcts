import { expect, it } from 'vitest'
import { flattenAudio } from '../src/audio/flatten.js'
import { parse } from '../src/parser/parser.js'

/** Each track as `program:pitches`, from the instrument its notes carry. Expected values are abcjs 6.7.3's own. */
const instruments = (abc: string) => {
  const score = parse(abc).scores[0]
  if (score === undefined) throw new Error('no tune')
  return flattenAudio(score).tracks.map((t) =>
    t.flatMap((e) => (e.cmd === 'note' ? [e.instrument] : [])),
  )
}

it('a note carries the instrument its own voice names', () => {
  const abc =
    'X:1\nM:4/4\nL:1/4\nV:1\nV:2\nK:C\nV:1\n%%MIDI program 73\nV:2\n%%MIDI program 42\n[V:1] c d e f|\n[V:2] C D {E}E F|\n'
  expect(instruments(abc)).toEqual([
    [73, 73, 73, 73],
    [42, 42, 42, 42, 42],
  ])
})

it('a mid-tune program changes the notes after it', () => {
  const abc = "X:1\nM:4/4\nL:1/4\nK:C\nc d e f|\n%%MIDI program 40\ng a b c'|\n"
  expect(instruments(abc)).toEqual([[0, 0, 0, 0, 40, 40, 40, 40]])
})
