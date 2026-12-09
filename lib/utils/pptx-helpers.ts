import type { ScriptureSlidePage } from '@/lib/scripture/types';
import type {
  ArrangementItem,
  ContiSongWithSong,
  PptxDriveFile,
  PptxExportScriptureData,
  PptxExportSongData,
} from '@/lib/types';
import { buildArrangementItems } from '@/lib/utils/arrangement-items';

type PptxSongSource = Pick<
  ArrangementItem,
  'sectionOrder' | 'lyrics' | 'sectionLyricsMap'
> & {
  title: string;
};

/** Matches process_song_section's generated count; the existing title is retained. */
export function countPptxSongSlides(
  song: Pick<PptxExportSongData, 'section_order' | 'section_lyrics_map'>,
): number {
  return song.section_order.reduce((count, section, index) => {
    if (section.trim().toLowerCase() === 'intro') return count;
    return count + Math.max(song.section_lyrics_map[index]?.length ?? 0, 1);
  }, 1); // Final blank slide.
}

/**
 * Build PPTX export song data from conti songs.
 * Section names are auto-generated: `${prefix} ${1-based index}`.
 * Only songs with sectionOrder configured are included. There is no song cap:
 * api/pptx.py clones a section for songs beyond the template's song sections.
 */
export function buildPptxSongData(
  songs: ContiSongWithSong[],
  prefix: string,
  options: { separateMashups?: boolean } = {},
): PptxExportSongData[] {
  const sources: PptxSongSource[] = options.separateMashups
    ? songs.map((song) => ({
        title: song.song.name,
        sectionOrder: song.overrides.sectionOrder,
        lyrics: song.overrides.lyrics,
        sectionLyricsMap: song.overrides.sectionLyricsMap,
      }))
    : buildArrangementItems(songs).map((item) => ({
        title: item.displayTitle,
        sectionOrder: item.sectionOrder,
        lyrics: item.lyrics,
        sectionLyricsMap: item.sectionLyricsMap,
      }));

  return sources
    .filter((source) => source.sectionOrder.length > 0)
    .map((source, idx) => ({
      title: source.title,
      section_name: `${prefix} ${idx + 1}`,
      section_order: source.sectionOrder,
      lyrics: source.lyrics,
      section_lyrics_map: Object.fromEntries(
        Object.entries(source.sectionLyricsMap).map(
          ([k, v]) => [String(k), v]
        )
      ),
    }));
}

export function buildPptxScriptureData(
  reference: string,
  pages: ScriptureSlidePage[],
  sectionName: string,
  options: {
    sermonTitle?: string | null;
    sermonTitleSectionName?: string;
  } = {}
): PptxExportScriptureData {
  const sermonTitle = options.sermonTitle
    ?.replace(/\r?\n|\r/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();

  return {
    section_name: sectionName,
    reference,
    pages: pages.map((page) => ({
      title: page.title,
      reference: page.reference,
      text: page.text,
      verse_start: page.verseStart,
      verse_end: page.verseEnd,
    })),
    ...(sermonTitle ? { sermon_title: sermonTitle } : {}),
    ...(options.sermonTitleSectionName ? { sermon_title_section_name: options.sermonTitleSectionName } : {}),
  };
}

export function findAllowedPptxFile(
  files: PptxDriveFile[],
  fileId: string
): PptxDriveFile | null {
  return files.find((file) => file.file_id === fileId) ?? null;
}
