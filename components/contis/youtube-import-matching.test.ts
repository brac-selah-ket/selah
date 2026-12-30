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

function matchIds(songs: Song[], search: string) {
  return getMatchingSongsForSearch(songs, search).map((entry) => entry.id)
}

test("matches a song when the YouTube title spaces out its characters", () => {
  assert.deepEqual(matchIds([song("grace", "주의 은혜")], "주 의 은 혜"), [
    "grace",
  ])
})

test("matches a song when the YouTube title drops the spaces and adds a suffix", () => {
  assert.deepEqual(matchIds([song("grace", "주의 은혜")], "주의은혜라"), [
    "grace",
  ])
})

test("matches existing-direction searches regardless of spacing", () => {
  const songs = [song("grace", "주의 은혜 갚으리")]

  assert.deepEqual(matchIds(songs, "주의은혜"), ["grace"])
  assert.deepEqual(matchIds(songs, "주 의 은 혜"), ["grace"])
  assert.deepEqual(matchIds([song("compact", "주의은혜갚으리")], "주의 은혜"), [
    "compact",
  ])
})

test("ignores every kind of whitespace in titles and searches", () => {
  const songs = [song("grace", "주의\u3000은\t혜")]

  for (const search of [
    "주\u3000의\u3000은\u3000혜",
    "주의\t은혜",
    "주의\n은혜",
    "주의\r\n은혜",
    "주의\u00A0은혜",
    "주의\u0085은혜",
    "주의\u2003은혜",
    "주의\u200B은혜",
    "\uFEFF주의은혜",
  ]) {
    assert.deepEqual(matchIds(songs, search), ["grace"], JSON.stringify(search))
  }
})

test("orders reverse-direction matches by length after normalization", () => {
  const matches = matchIds(
    [
      song("spaced-short", "a b c"),
      song("tight-long", "abcd"),
      song("spaced-longest", "a b c d e"),
    ],
    "abcde live",
  )

  assert.deepEqual(matches, ["spaced-longest", "tight-long", "spaced-short"])
})

test("keeps the original order when normalized lengths tie", () => {
  assert.deepEqual(
    matchIds([song("first", "a b c"), song("second", "abc")], "abc live"),
    ["first", "second"],
  )
})

test("excludes titles and searches that are empty after normalization", () => {
  assert.deepEqual(
    matchIds([song("blank", " \u3000\t\n"), song("named", "abc")], "abc"),
    ["named"],
  )
  assert.deepEqual(matchIds([song("named", "abc")], " \u3000\t\n"), [])
})

test("matches regardless of case", () => {
  assert.deepEqual(
    matchIds([song("grace", "Amazing GRACE")], "AMAZING grace live"),
    ["grace"],
  )
})

test("does not mutate the original songs", () => {
  const songs = [song("grace", "주의 은혜")]
  const before = JSON.stringify(songs)

  getMatchingSongsForSearch(songs, "주 의 은 혜")

  assert.equal(JSON.stringify(songs), before)
  assert.equal(songs[0].name, "주의 은혜")
})
