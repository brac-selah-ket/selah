import type { Song } from "@/lib/types"

// \p{White_Space} covers what \s misses (e.g. U+0085) plus U+3000, tabs and
// newlines. U+200B and U+FEFF are format characters that render as nothing but
// commonly slip into copied titles.
const WHITESPACE_PATTERN = /[\p{White_Space}\p{Z}\u200B\uFEFF]+/gu

function normalizeForMatching(value: string) {
  return value.toLowerCase().replace(WHITESPACE_PATTERN, "")
}

export function getMatchingSongsForSearch(songs: Song[], rawSearch: string) {
  const search = normalizeForMatching(rawSearch)

  if (!search) {
    return []
  }

  const reverseMatches: Array<{
    song: Song
    index: number
    length: number
  }> = []
  const existingDirectionMatches: Array<{ song: Song; index: number }> = []

  songs.forEach((song, index) => {
    const normalizedName = normalizeForMatching(song.name)

    if (!normalizedName) {
      return
    }

    if (search.includes(normalizedName)) {
      reverseMatches.push({ song, index, length: normalizedName.length })
    }

    if (normalizedName.includes(search)) {
      existingDirectionMatches.push({ song, index })
    }
  })

  reverseMatches.sort(
    (left, right) => right.length - left.length || left.index - right.index,
  )

  const matchedSongIds = new Set<string>()
  const matches: Song[] = []

  for (const { song } of [...reverseMatches, ...existingDirectionMatches]) {
    if (matchedSongIds.has(song.id)) {
      continue
    }

    matchedSongIds.add(song.id)
    matches.push(song)
  }

  return matches
}
