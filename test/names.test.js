// The name on the card: first names, kept whole for pairs, titles, double first names and no-break spaces.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { firstName } from '../src/lib.js'

const CASES = [
  ['Rosa Garcia', 'Rosa'], ['Mary Ann', 'Mary Ann'], ['María José', 'María José'], ['Juan Carlos', 'Juan Carlos'],
  ['Rosa & Sam', 'Rosa & Sam'], ['Rosa and Sam Lee', 'Rosa & Sam'], ['Aunt Rosa', 'Aunt Rosa'], ['Rosa Lee', 'Rosa'],
  ['Test Rosa', 'Test'], ['Mary Ann Lee', 'Mary Ann Lee'], ['  rosa  ', 'rosa'], ['', ''],
]
for (const [typed, shown] of CASES) test(`"${typed}" shows as "${shown}"`, () => assert.equal(firstName(typed), shown))
