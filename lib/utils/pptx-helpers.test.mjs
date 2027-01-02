import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const ts = require('typescript');

async function loadPptxHelpersModule() {
  const dir = join(tmpdir(), `pptx-helpers-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const compile = async (inputName, outputName) => {
    const source = await readFile(new URL(inputName, import.meta.url), 'utf8');
    const rewrittenSource = source
      .replaceAll('@/lib/utils/arrangement-items', './arrangement-items.mjs')
      .replaceAll('@/lib/utils/mashup-presets', './mashup-presets.mjs');
    const compiled = ts.transpileModule(rewrittenSource, {
      compilerOptions: {
        module: ts.ModuleKind.ES2022,
        target: ts.ScriptTarget.ES2022,
      },
    });
    await writeFile(join(dir, outputName), compiled.outputText);
  };

  await mkdir(dir, { recursive: true });
  await compile('./mashup-presets.ts', 'mashup-presets.mjs');
  await compile('./arrangement-items.ts', 'arrangement-items.mjs');
  await compile('./pptx-helpers.ts', 'pptx-helpers.mjs');
  return import(`${pathToFileURL(join(dir, 'pptx-helpers.mjs')).href}?v=${Date.now()}`);
}

function contiSong(
  id,
  songId,
  name,
  sortOrder,
  overrides = {},
  mashup = null,
) {
  const now = new Date('2026-06-22T00:00:00Z');
  return {
    id,
    contiId: 'conti-1',
    songId,
    sortOrder,
    keys: null,
    tempos: null,
    sectionOrder: null,
    lyrics: null,
    sectionLyricsMap: null,
    notes: null,
    sheetMusicFileIds: null,
    presetId: overrides.presetId ?? null,
    mashupGroupId: mashup?.groupId ?? null,
    mashupPartOrder: mashup?.partOrder ?? null,
    preMashupPresetId: null,
    createdAt: now,
    updatedAt: now,
    song: { id: songId, name, createdAt: now, updatedAt: now },
    overrides: {
      keys: overrides.keys ?? [],
      tempos: overrides.tempos ?? [],
      sectionOrder: overrides.sectionOrder ?? [],
      lyrics: overrides.lyrics ?? [],
      sectionLyricsMap: overrides.sectionLyricsMap ?? {},
      notes: overrides.notes ?? null,
      sheetMusicFileIds: overrides.sheetMusicFileIds ?? null,
      presetId: overrides.presetId ?? null,
    },
    appliedPreset: mashup
      ? {
          id: overrides.presetId ?? 'preset-m',
          name: mashup.presetName ?? 'Mashup',
          displayTitle: mashup.displayTitle ?? null,
          presetType: mashup.presetType ?? 'mashup',
          youtubeReference: null,
          youtubeTitle: null,
        }
      : null,
  };
}

test('buildPptxSongData merges mashup rows by default and uses display title', async () => {
  const { buildPptxSongData } = await loadPptxHelpersModule();

  const result = buildPptxSongData(
    [
      contiSong(
        'cs-1',
        'song-a',
        'A',
        0,
        {
          presetId: 'preset-m',
          sectionOrder: ['Verse', 'Chorus'],
          lyrics: ['A verse', 'A chorus'],
          sectionLyricsMap: { 0: [0], 1: [1] },
        },
        { groupId: 'group-1', partOrder: 0, displayTitle: 'A / B' },
      ),
      contiSong(
        'cs-2',
        'song-b',
        'B',
        1,
        {
          presetId: 'preset-m',
          sectionOrder: ['Bridge'],
          lyrics: ['B bridge'],
          sectionLyricsMap: { 0: [0] },
        },
        { groupId: 'group-1', partOrder: 1, displayTitle: 'A / B' },
      ),
    ],
    '찬양',
  );

  assert.equal(result.length, 1);
  assert.equal(result[0].title, 'A / B');
  assert.equal(result[0].section_name, '찬양 1');
  assert.deepEqual(result[0].section_order, ['Verse', 'Chorus']);
  assert.deepEqual(result[0].lyrics, ['A verse', 'A chorus']);
  assert.deepEqual(result[0].section_lyrics_map, { 0: [0], 1: [1] });
});

test('buildPptxSongData can export mashup rows separately', async () => {
  const { buildPptxSongData } = await loadPptxHelpersModule();

  const result = buildPptxSongData(
    [
      contiSong(
        'cs-1',
        'song-a',
        'A',
        0,
        {
          presetId: 'preset-m',
          sectionOrder: ['Verse'],
          lyrics: ['A verse'],
          sectionLyricsMap: { 0: [0] },
        },
        { groupId: 'group-1', partOrder: 0, displayTitle: 'A / B' },
      ),
      contiSong(
        'cs-2',
        'song-b',
        'B',
        1,
        {
          presetId: 'preset-m',
          sectionOrder: ['Bridge'],
          lyrics: ['B bridge'],
          sectionLyricsMap: { 0: [0] },
        },
        { groupId: 'group-1', partOrder: 1, displayTitle: 'A / B' },
      ),
    ],
    '찬양',
    { separateMashups: true },
  );

  assert.equal(result.length, 2);
  assert.equal(result[0].title, 'A');
  assert.equal(result[0].section_name, '찬양 1');
  assert.equal(result[1].title, 'B');
  assert.equal(result[1].section_name, '찬양 2');
});

test('builds scripture data with snake_case verse bounds', async () => {
  const { buildPptxScriptureData } = await loadPptxHelpersModule();

  const result = buildPptxScriptureData(
    '요 3:16~18',
    [
      {
        title: '요 3:16-17',
        reference: '요 3:16~18',
        text: '16 하나님이 세상을 이처럼 사랑하사\n17 하나님이 그 아들을 보내신 것은',
        verseStart: '3:16',
        verseEnd: '3:17',
      },
      {
        title: '요 3:18',
        reference: '요 3:16~18',
        text: '18 그를 믿는 자는 심판을 받지 아니하는 것이요',
        verseStart: '3:18',
        verseEnd: '3:18',
      },
    ],
    '말씀',
  );

  assert.deepEqual(result, {
    section_name: '말씀',
    reference: '요 3:16~18',
    pages: [
      {
        title: '요 3:16-17',
        reference: '요 3:16~18',
        text: '16 하나님이 세상을 이처럼 사랑하사\n17 하나님이 그 아들을 보내신 것은',
        verse_start: '3:16',
        verse_end: '3:17',
      },
      {
        title: '요 3:18',
        reference: '요 3:16~18',
        text: '18 그를 믿는 자는 심판을 받지 아니하는 것이요',
        verse_start: '3:18',
        verse_end: '3:18',
      },
    ],
  });
});

test('builds scripture data with optional sermon title fields', async () => {
  const { buildPptxScriptureData } = await loadPptxHelpersModule();

  const result = buildPptxScriptureData(
    '롬 3:20~31',
    [
      {
        title: '롬 3:20-21',
        text: '20 본문\n21 본문',
        verseStart: '3:20',
        verseEnd: '3:21',
      },
    ],
    '봉독 말씀',
    {
      sermonTitle: '모든 사람에게 미치는 하나님의 의',
      sermonTitleSectionName: '말씀 제목',
    },
  );

  assert.equal(result.sermon_title, '모든 사람에게 미치는 하나님의 의');
  assert.equal(result.sermon_title_section_name, '말씀 제목');
});

test('normalizes line breaks in scripture sermon title payload', async () => {
  const { buildPptxScriptureData } = await loadPptxHelpersModule();

  const result = buildPptxScriptureData(
    '롬 3:20~31',
    [],
    '봉독 말씀',
    {
      sermonTitle: '모든 사람에게 미치는\n하나님의 의\r\n',
    },
  );

  assert.equal(result.sermon_title, '모든 사람에게 미치는 하나님의 의');
});

test('finds only explicitly listed pptx files', async () => {
  const { findAllowedPptxFile } = await loadPptxHelpersModule();
  const files = [
    { file_id: 'template-1', name: '260517예배.pptx', modified_time: '' },
    { file_id: 'template-2', name: '260524예배.pptx', modified_time: '' },
  ];

  assert.deepEqual(findAllowedPptxFile(files, 'template-2'), files[1]);
  assert.equal(findAllowedPptxFile(files, 'outside-folder'), null);
});

const slideCountCases = [
  {
    name: 'hymn 285: four two-page verses, communion blank and final blank, excluding retained title',
    section_order: ['V', 'V', '성찬', 'V', 'V'],
    section_lyrics_map: { 0: [0, 1], 1: [2, 3], 3: [4, 5], 4: [6, 7] },
    expected: 10,
  },
  {
    name: 'missing and empty maps each generate one blank',
    section_order: ['V', '성찬', 'C'],
    section_lyrics_map: { 0: [0, 1, 2], 2: [] },
    expected: 6,
  },
  {
    name: 'Intro is trimmed and case insensitive without shifting map indices',
    section_order: [' Intro ', 'V', 'INTRO', 'C'],
    section_lyrics_map: { 0: [0, 1], 1: [2, 3], 2: [4], 3: [5, 6, 7] },
    expected: 6,
  },
  {
    name: 'repeated sections and duplicate page indices count every occurrence',
    section_order: ['V', 'V'],
    section_lyrics_map: { 0: [0, 0], 1: [0, 1, 2] },
    expected: 6,
  },
  {
    name: 'only exact Intro is skipped and unused map entries are ignored',
    section_order: ['Intro (2M)', 'Inter'],
    section_lyrics_map: { 9: [0, 1, 2] },
    expected: 3,
  },
  {
    name: 'Intro-only song still generates a final blank',
    section_order: ['intro'],
    section_lyrics_map: { 0: [0, 1] },
    expected: 1,
  },
  {
    name: 'empty section order still generates a final blank',
    section_order: [],
    section_lyrics_map: {},
    expected: 1,
  },
];

for (const { name, expected, ...song } of slideCountCases) {
  test(`countPptxSongSlides: ${name}`, async () => {
    const { countPptxSongSlides } = await loadPptxHelpersModule();
    assert.equal(countPptxSongSlides(song), expected);
  });
}

test('slide estimates match Python-generated slides and exclude retained titles after saving', async () => {
  const { countPptxSongSlides } = await loadPptxHelpersModule();
  const script = `
import importlib.util
import io
import json
import sys
from lxml import etree
from pptx import Presentation

spec = importlib.util.spec_from_file_location("pptx_api", "api/pptx.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

results = []
for case in json.loads(sys.argv[1]):
    prs = Presentation()
    section_list = etree.SubElement(prs._element, module._pn("sectionLst"))
    section = etree.SubElement(section_list, module._pn("section"), name="찬양 1")
    slide_ids = etree.SubElement(section, module._pn("sldIdLst"))
    for text in ["original title", "base lyrics", "old lyrics"]:
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        slide.shapes.add_textbox(0, 0, 1000000, 1000000).text = text
        etree.SubElement(slide_ids, module._pn("sldId"), id=str(slide.slide_id))
    song = {
        "title": case["name"],
        "section_name": "찬양 1",
        "section_order": case["section_order"],
        "section_lyrics_map": case["section_lyrics_map"],
        "lyrics": [f"page {i}" for i in range(8)],
    }
    stats = module.process_all_songs(prs, [song])
    output = io.BytesIO()
    prs.save(output)
    output.seek(0)
    saved = Presentation(output)
    results.append({
        "generated": stats["slides_generated"],
        "saved_slides": len(saved.slides),
        "title": saved.slides[0].shapes[0].text,
        "last_text": saved.slides[-1].shapes[0].text,
    })
print(json.dumps(results))
`;
  const result = spawnSync(process.env.PYTHON || 'python3', ['-c', script, JSON.stringify(slideCountCases)], {
    cwd: new URL('../../', import.meta.url),
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const generated = JSON.parse(result.stdout);
  for (const [index, song] of slideCountCases.entries()) {
    const count = countPptxSongSlides(song);
    assert.deepEqual(generated[index], {
      generated: count,
      saved_slides: count + 1,
      title: song.name,
      last_text: '',
    }, song.name);
  }
});

function setlist(count) {
  const shapes = [
    { sectionOrder: ['Intro', 'V', 'C'], lyrics: ['v1', 'v2', 'c'], sectionLyricsMap: { 1: [0, 1], 2: [2] } },
    { sectionOrder: ['V', '성찬', 'V'], lyrics: ['a', 'b'], sectionLyricsMap: { 0: [0, 1], 2: [1] } },
    { sectionOrder: ['V', 'C', 'B', 'C'], lyrics: ['v', 'c1', 'c2', 'b'], sectionLyricsMap: { 0: [0], 1: [1, 2], 2: [3], 3: [1, 2] } },
  ];
  return Array.from({ length: count }, (_, i) =>
    contiSong(`cs-${i + 1}`, `song-${i + 1}`, `Song ${i + 1}`, i, shapes[i % shapes.length]),
  );
}

test('buildPptxSongData keeps every song past the fourth', async () => {
  const { buildPptxSongData } = await loadPptxHelpersModule();
  const withoutOrder = contiSong('cs-x', 'song-x', 'No order', 3);
  const songs = [...setlist(3), withoutOrder, ...setlist(6).slice(3)];

  const result = buildPptxSongData(songs, '찬양');

  assert.deepEqual(
    result.map((song) => [song.section_name, song.title]),
    [1, 2, 3, 4, 5, 6].map((n) => [`찬양 ${n}`, `Song ${n}`]),
  );
});

for (const songCount of [4, 5, 6]) {
  test(`preview slide counts match the generated deck for ${songCount} songs`, async () => {
    const { buildPptxSongData, countPptxSongSlides } = await loadPptxHelpersModule();
    const songs = buildPptxSongData(setlist(songCount), '찬양');
    const script = `
import importlib.util
import io
import json
import sys
from lxml import etree
from pptx import Presentation

spec = importlib.util.spec_from_file_location("pptx_api", "api/pptx.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

prs = Presentation()
section_list = etree.SubElement(prs._element, module._pn("sectionLst"))
for n in range(1, 5):
    section = etree.SubElement(section_list, module._pn("section"), name=f"찬양 {n}")
    slide_ids = etree.SubElement(section, module._pn("sldIdLst"))
    for text in ["title", "base lyrics", "old lyrics"]:
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        slide.shapes.add_textbox(0, 0, 1000000, 1000000).text = text
        etree.SubElement(slide_ids, module._pn("sldId"), id=str(slide.slide_id))

stats = module.process_all_songs(prs, json.loads(sys.argv[1]))
output = io.BytesIO()
prs.save(output)
output.seek(0)
saved = Presentation(output)
print(json.dumps({
    "generated": stats["slides_generated"],
    "sections": {s["name"]: len(s["slide_ids"]) for s in module.parse_sections(saved)},
}, ensure_ascii=False))
`;
    const result = spawnSync(process.env.PYTHON || 'python3', ['-c', script, JSON.stringify(songs)], {
      cwd: new URL('../../', import.meta.url),
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const deck = JSON.parse(result.stdout);
    const previewCounts = songs.map((song) => countPptxSongSlides(song));

    assert.equal(deck.generated, previewCounts.reduce((sum, count) => sum + count, 0));
    for (const [index, song] of songs.entries()) {
      assert.equal(deck.sections[song.section_name], previewCounts[index] + 1, `${song.section_name} title + preview`);
    }
  });
}

test('preview slide counts match fallback-generated song sections', async () => {
  const { countPptxSongSlides } = await loadPptxHelpersModule();
  const songs = [
    {
      title: 'Title-only template song',
      section_name: '찬양 1',
      section_order: ['V', 'C'],
      lyrics: ['v', 'c'],
      section_lyrics_map: { 0: [0], 1: [1] },
    },
    {
      title: 'Empty template section song',
      section_name: '찬양 2',
      section_order: ['V'],
      lyrics: ['v2'],
      section_lyrics_map: { 0: [0] },
    },
  ];
  const script = `
import importlib.util
import io
import json
from lxml import etree
from pptx import Presentation

spec = importlib.util.spec_from_file_location("pptx_api", "api/pptx.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
prs = Presentation()
section_lst = etree.SubElement(prs._element, module._pn("sectionLst"))
for name, texts in [("찬양 1", ["title"]), ("찬양 2", [])]:
    section = etree.SubElement(section_lst, module._pn("section"), name=name)
    ids = etree.SubElement(section, module._pn("sldIdLst"))
    for text in texts:
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        slide.shapes.add_textbox(0, 0, 1000000, 1000000).text = text
        etree.SubElement(ids, module._pn("sldId"), id=str(slide.slide_id))
stats = module.process_all_songs(prs, json.loads(__import__('sys').argv[1]))
print(json.dumps(stats))
`;
  const result = spawnSync(process.env.PYTHON || 'python3', ['-c', script, JSON.stringify(songs)], {
    cwd: new URL('../../', import.meta.url),
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const generated = JSON.parse(result.stdout);
  assert.equal(
    generated.slides_generated,
    songs.reduce((sum, song) => sum + countPptxSongSlides(song), 0),
  );
});
