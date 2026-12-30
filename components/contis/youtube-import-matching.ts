import type { Song } from "@/lib/types"

export function getMatchingSongsForSearch(songs: Song[], rawSearch: string) {
  const search = rawSearch.trim().toLowerCase()

  if (!search) {
    return []
  }

  const reverseMatches: Array<{ song: Song; index: number }> = []
  const existingDirectionMatches: Array<{ song: Song; index: number }> = []

  songs.forEach((song, index) => {
    const normalizedName = song.name.toLowerCase()

    if (song.name.trim() && search.includes(normalizedName)) {
      reverseMatches.push({ song, index })
    }

    if (normalizedName.includes(search)) {
      existingDirectionMatches.push({ song, index })
    }
  })

  reverseMatches.sort(
    (left, right) =>
      right.song.name.length - left.song.name.length ||
      left.index - right.index,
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
