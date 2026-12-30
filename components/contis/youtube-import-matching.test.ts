import assert from "node:assert/strict"
import { test } from "vitest"
import type { Song } from "@/lib/types"
import { getMatchingSongsForSearch } from "./youtube-import-matching"

function song(id: string, name: string): Song {
  const now = new Date(0)
  return { id, name, createdAt: now, updatedAt: now }
}

test("matches an existing song contained in a YouTube title", () => {
  const matches = getMatchingSongsForSearch([song("123", "123")], "123123")

  assert.deepEqual(
    matches.map((entry) => entry.id),
    ["123"],
  )
})

test("shows the longest reverse-direction title first", () => {
  const matches = getMatchingSongsForSearch(
    [song("short", "123"), song("long", "1231"), song("middle", "231")],
    "123123",
  )

  assert.deepEqual(
    matches.map((entry) => entry.id),
    ["long", "short", "middle"],
  )
})

test("keeps the original order for reverse-direction ties", () => {
  const matches = getMatchingSongsForSearch(
    [song("first", "123"), song("second", "231")],
    "123123",
  )

  assert.deepEqual(
    matches.map((entry) => entry.id),
    ["first", "second"],
  )
})

test("does not include songs with an empty title in reverse-direction matches", () => {
  const matches = getMatchingSongsForSearch(
    [song("empty", ""), song("named", "123")],
    "123123",
  )

  assert.deepEqual(
    matches.map((entry) => entry.id),
    ["named"],
  )
})

test("keeps one-character song titles as selectable candidates", () => {
  const matches = getMatchingSongsForSearch(
    [song("one-character", "A")],
    "A live",
  )

  assert.deepEqual(
    matches.map((entry) => entry.id),
    ["one-character"],
  )
})

test("preserves the existing case and surrounding-whitespace normalization", () => {
  const matches = getMatchingSongsForSearch(
    [song("amazing-grace", "Amazing Grace")],
    "  amazing grace (live)  ",
  )

  assert.deepEqual(
    matches.map((entry) => entry.id),
    ["amazing-grace"],
  )
})

test("keeps existing-direction matches after new-direction matches without duplicates", () => {
  const matches = getMatchingSongsForSearch(
    [song("contained", "grace"), song("existing-direction", "Amazing Grace")],
    "grace",
  )

  assert.deepEqual(
    matches.map((entry) => entry.id),
    ["contained", "existing-direction"],
  )
})
