import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const pythonExecutable = process.env.PYTHON || 'python3';

test('formats sermon title without embedded line breaks', () => {
  const script = `
import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location("pptx_api", Path("api/pptx.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

print(module.format_sermon_title_text("모든 사람에게 미치는\\n하나님의 의\\r\\n"))
`;
  const result = spawnSync(pythonExecutable, ['-c', script], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '“모든 사람에게 미치는 하나님의 의”');
});

test('injects sermon title while preserving template textbox styling', () => {
  const script = `
import importlib.util
from pathlib import Path

from lxml import etree
from pptx import Presentation
from pptx.oxml.ns import qn

spec = importlib.util.spec_from_file_location("pptx_api", Path("api/pptx.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

prs = Presentation()
slide = prs.slides.add_slide(prs.slide_layouts[6])
shape = slide.shapes.add_textbox(1111, 2222, 3333, 4444)

nv_pr = shape._element.find(qn("p:nvSpPr")).find(qn("p:nvPr"))
ph = etree.SubElement(nv_pr, qn("p:ph"))
ph.set("type", "body")
ph.set("sz", "quarter")
ph.set("idx", "21")

body_pr = shape.text_frame._txBody.find(qn("a:bodyPr"))
body_pr.set("anchor", "ctr")
body_pr.set("wrap", "none")
etree.SubElement(body_pr, qn("a:spAutoFit"))

lst_style = etree.Element(qn("a:lstStyle"))
lvl1 = etree.SubElement(lst_style, qn("a:lvl1pPr"))
lvl1.set("algn", "l")
body_pr.addnext(lst_style)

p = shape.text_frame.paragraphs[0]._p
p_pr = etree.SubElement(p, qn("a:pPr"))
p_pr.set("algn", "r")
run = shape.text_frame.paragraphs[0].add_run()
run.text = "“이전 제목”"
r_pr = run._r.find(qn("a:rPr"))
if r_pr is None:
    r_pr = etree.SubElement(run._r, qn("a:rPr"))
r_pr.set("lang", "ko-KR")
r_pr.set("dirty", "0")

module.inject_sermon_title_into_shape(shape, "모든 사람에게 미치는\\n하나님의 의")
xml = shape._element.xml

print(shape.left, shape.top, shape.width, shape.height)
print('type="body"' in xml)
print('sz="quarter"' in xml)
print('idx="21"' in xml)
print('wrap="none"' in xml)
print('anchor="ctr"' in xml)
print('spAutoFit' in xml)
print('algn="l"' in xml)
print('algn="r"' in xml)
print('lang="ko-KR"' in xml)
print(shape.text.strip().replace("\\n", " | "))
`;
  const result = spawnSync(pythonExecutable, ['-c', script], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [
    '1111 2222 3333 4444',
    'True',
    'True',
    'True',
    'True',
    'True',
    'True',
    'True',
    'True',
    'True',
    '“모든 사람에게 미치는 하나님의 의”',
  ]);
});

test('normalizes injected text to NFC so Hangul jamo do not split', () => {
  const script = `
import importlib.util
import json
import unicodedata
from pathlib import Path

from pptx import Presentation

spec = importlib.util.spec_from_file_location("pptx_api", Path("api/pptx.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

# Decomposed (NFD) Korean text, e.g. as produced by OCR / pasted macOS titles.
nfd = unicodedata.normalize("NFD", "첫째 줄 찬양\\n둘째 줄")

prs = Presentation()
slide = prs.slides.add_slide(prs.slide_layouts[6])
shape = slide.shapes.add_textbox(1000, 1000, 4000, 1000)

module.inject_text_into_shape(shape, nfd)
out = shape.text

print(json.dumps({
    "input_was_nfd": nfd != unicodedata.normalize("NFC", nfd),
    "output_is_nfc": out == unicodedata.normalize("NFC", nfd),
    "output_has_conjoining_jamo": any(0x1100 <= ord(c) <= 0x11FF for c in out),
    "output": out,
}, ensure_ascii=False))
`;
  const result = spawnSync(pythonExecutable, ['-c', script], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), {
    input_was_nfd: true,
    output_is_nfc: true,
    output_has_conjoining_jamo: false,
    output: '첫째 줄 찬양\n둘째 줄',
  });
});

test('inspect text template skips volatile generated section slides', () => {
  const script = `
import importlib.util
import json
import tempfile
from pathlib import Path

from lxml import etree
from pptx import Presentation

spec = importlib.util.spec_from_file_location("pptx_api", Path("api/pptx.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

prs = Presentation()
blank = prs.slide_layouts[6]

def add_text_slide(text):
    slide = prs.slides.add_slide(blank)
    shape = slide.shapes.add_textbox(1000, 1000, 4000, 1000)
    shape.text = text
    return slide

for section_name in ["봉독 말씀", "찬양 1", "기도 봉헌 광고"]:
    add_text_slide(f"{section_name} title")
    add_text_slide(f"{section_name} body")

slide_id_map = module.get_slide_id_map(prs)
slide_ids = list(slide_id_map.keys())
section_lst = etree.SubElement(prs._element, module._pn("sectionLst"))

for index, section_name in enumerate(["봉독 말씀", "찬양 1", "기도 봉헌 광고"]):
    section = etree.SubElement(section_lst, module._pn("section"))
    section.set("name", section_name)
    section.set("id", f"section-{index + 1}")
    sld_id_lst = etree.SubElement(section, module._pn("sldIdLst"))
    for slide_id in slide_ids[index * 2:index * 2 + 2]:
        sld_id = etree.SubElement(sld_id_lst, module._pn("sldId"))
        sld_id.set("id", str(slide_id))

with tempfile.NamedTemporaryFile(suffix=".pptx") as tmp:
    prs.save(tmp.name)
    data = module.inspect_text_template(tmp.name, "file-1")

counts = {section["name"]: len(section["slides"]) for section in data["sections"]}
print(json.dumps({
    "file_id": data["file_id"],
    "section_ids": [section["section_id"] for section in data["sections"]],
    "counts": counts,
}, ensure_ascii=False))
`;
  const result = spawnSync(pythonExecutable, ['-c', script], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), {
    file_id: 'file-1',
    section_ids: ['section-1', 'section-2', 'section-3'],
    counts: {
      '봉독 말씀': 1,
      '찬양 1': 1,
      '기도 봉헌 광고': 2,
    },
  });
});

test('text overrides skip malformed slide ids and apply valid edits', () => {
  const script = `
import importlib.util
import json
from pathlib import Path

from pptx import Presentation

spec = importlib.util.spec_from_file_location("pptx_api", Path("api/pptx.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

prs = Presentation()
slide = prs.slides.add_slide(prs.slide_layouts[6])
shape = slide.shapes.add_textbox(1000, 1000, 4000, 1000)
shape.text = "before"

slide_id = next(iter(module.get_slide_id_map(prs).keys()))
shape_id = module.get_shape_stable_id(shape, 0)
stats = module.apply_text_overrides(prs, [
    {"slide_id": "abc", "shape_id": shape_id, "text": "bad"},
    {"slide_id": slide_id, "shape_id": shape_id, "text": "after"},
])

print(json.dumps({
    "stats": stats,
    "text": shape.text,
}, ensure_ascii=False))
`;
  const result = spawnSync(pythonExecutable, ['-c', script], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), {
    stats: {
      text_overrides_applied: 1,
      text_overrides_skipped: 1,
    },
    text: 'after',
  });
});

test('inspect text template and overrides include grouped text shapes', () => {
  const script = `
import importlib.util
import json
import tempfile
from pathlib import Path

from lxml import etree
from pptx import Presentation

spec = importlib.util.spec_from_file_location("pptx_api", Path("api/pptx.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

prs = Presentation()
slide = prs.slides.add_slide(prs.slide_layouts[6])
group = slide.shapes.add_group_shape()
shape = group.shapes.add_textbox(1000, 1000, 4000, 1000)
shape.name = "Grouped Notice"
shape.text = "before grouped"

slide_id = next(iter(module.get_slide_id_map(prs).keys()))
section_lst = etree.SubElement(prs._element, module._pn("sectionLst"))
section = etree.SubElement(section_lst, module._pn("section"))
section.set("name", "기도 봉헌 광고")
section.set("id", "section-1")
sld_id_lst = etree.SubElement(section, module._pn("sldIdLst"))
sld_id = etree.SubElement(sld_id_lst, module._pn("sldId"))
sld_id.set("id", str(slide_id))

with tempfile.NamedTemporaryFile(suffix=".pptx") as tmp:
    prs.save(tmp.name)
    data = module.inspect_text_template(tmp.name, "file-1")

inspected_shape = data["sections"][0]["slides"][0]["shapes"][0]
stats = module.apply_text_overrides(prs, [
    {"slide_id": slide_id, "shape_id": inspected_shape["shape_id"], "text": "after grouped"},
])

print(json.dumps({
    "shape_name": inspected_shape["shape_name"],
    "text": inspected_shape["text"],
    "stats": stats,
    "updated_text": shape.text,
}, ensure_ascii=False))
`;
  const result = spawnSync(pythonExecutable, ['-c', script], {
    cwd: repoRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), {
    shape_name: 'Grouped Notice',
    text: 'before grouped',
    stats: {
      text_overrides_applied: 1,
      text_overrides_skipped: 0,
    },
    updated_text: 'after grouped',
  });
});

const songDeckScript = `
import importlib.util
import io
import json
import os
import sys
from pathlib import Path

from lxml import etree
from pptx import Presentation

spec = importlib.util.spec_from_file_location("pptx_api", Path(os.environ.get("PPTX_MODULE", "api/pptx.py")))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

prs = Presentation()
title_layout, lyrics_layout = prs.slide_layouts[5], prs.slide_layouts[6]
ext_lst = etree.SubElement(prs._element, module._pn("extLst"))
ext = etree.SubElement(ext_lst, module._pn("ext"), uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}")
section_lst = etree.SubElement(ext, module._p14n("sectionLst"))

def add_section(name, slides):
    section = etree.SubElement(section_lst, module._p14n("section"), name=name, id="{%s}" % name)
    sld_id_lst = etree.SubElement(section, module._p14n("sldIdLst"))
    for layout, text in slides:
        slide = prs.slides.add_slide(layout)
        for placeholder in list(slide.placeholders):
            placeholder._element.getparent().remove(placeholder._element)
        slide.shapes.add_textbox(0, 0, 1000000, 1000000).text = text
        etree.SubElement(sld_id_lst, module._p14n("sldId"), id=str(slide.slide_id))

add_section("시작", [(title_layout, "start")])
for n in range(1, 5):
    add_section(f"찬양 {n}", [(title_layout, f"template title {n}"), (lyrics_layout, "base lyrics"), (lyrics_layout, "old lyrics")])
add_section("기도 봉헌 광고", [(title_layout, "prayer")])

songs = json.loads(sys.argv[1])
stats = module.process_export(prs, songs)
output = io.BytesIO()
prs.save(output)
output.seek(0)
saved = Presentation(output)
by_id = {slide.slide_id: slide for slide in saved.slides}

def describe(slide):
    notes = slide.notes_slide.notes_text_frame.text if slide.has_notes_slide else None
    texts = [shape.text_frame.text for shape in slide.shapes if shape.has_text_frame]
    return [slide.slide_layout.name, texts[0] if texts else None, notes]

sections = module.parse_sections(saved)
print(json.dumps({
    "stats": {key: stats[key] for key in ("songs_processed", "slides_generated")},
    "total": len(saved.slides),
    "sections_follow_deck_order": [sid for s in sections for sid in s["slide_ids"]] == [s.slide_id for s in saved.slides],
    "unique_section_ids": len({s["id"] for s in sections}) == len(sections),
    "sections": {s["name"]: [describe(by_id[sid]) for sid in s["slide_ids"]] for s in sections},
}, ensure_ascii=False))
`;

function regressionSong(n) {
  return {
    title: `곡 ${n}`,
    section_name: `찬양 ${n}`,
    section_order: ['Intro', 'V', 'C', '성찬'],
    lyrics: [`${n} verse a`, `${n} verse b`, `${n} chorus`],
    section_lyrics_map: { 1: [0, 1], 2: [2] },
  };
}

function runSongDeck(songCount, env = {}) {
  const songs = Array.from({ length: songCount }, (_, i) => regressionSong(i + 1));
  const result = spawnSync(pythonExecutable, ['-c', songDeckScript, JSON.stringify(songs)], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}

function expectedSongSection(n, titleLayout) {
  return [
    [titleLayout, `곡 ${n}`, null],
    ['Blank', `${n} verse a`, 'V-1'],
    ['Blank', `${n} verse b`, 'V-2'],
    ['Blank', `${n} chorus`, 'C'],
    ['Blank', '', '성찬'],
    ['Blank', '', null],
  ];
}

function untouchedSongSection(n) {
  return [
    ['Title Only', `template title ${n}`, null],
    ['Blank', 'base lyrics', null],
    ['Blank', 'old lyrics', null],
  ];
}

for (const songCount of [1, 2, 3, 4]) {
  test(`${songCount}-song export keeps the existing deck layout`, () => {
    const sections = { '시작': [['Title Only', 'start', null]] };
    for (let n = 1; n <= 4; n += 1) {
      sections[`찬양 ${n}`] = n <= songCount ? expectedSongSection(n, 'Title Only') : untouchedSongSection(n);
    }
    sections['기도 봉헌 광고'] = [['Title Only', 'prayer', null]];

    assert.deepEqual(runSongDeck(songCount), {
      stats: { songs_processed: songCount, slides_generated: songCount * 5 },
      total: 2 + songCount * 6 + (4 - songCount) * 3,
      sections_follow_deck_order: true,
      unique_section_ids: true,
      sections,
    });
  });
}

for (const songCount of [5, 6, 8]) {
  test(`${songCount}-song export clones song sections after 찬양 4`, () => {
    const deck = runSongDeck(songCount);
    const songSectionNames = Array.from({ length: songCount }, (_, i) => `찬양 ${i + 1}`);

    assert.deepEqual(Object.keys(deck.sections), ['시작', ...songSectionNames, '기도 봉헌 광고']);
    for (let n = 1; n <= songCount; n += 1) {
      assert.deepEqual(deck.sections[`찬양 ${n}`], expectedSongSection(n, 'Title Only'), `찬양 ${n}`);
    }
    assert.deepEqual(deck.stats, { songs_processed: songCount, slides_generated: songCount * 5 });
    assert.equal(deck.total, 2 + songCount * 6);
    assert.equal(deck.sections_follow_deck_order, true);
    assert.equal(deck.unique_section_ids, true);
  });
}

test('first song section missing from the template still fails', () => {
  const song = { ...regressionSong(1), section_name: '찬양 9' };
  const result = spawnSync(pythonExecutable, ['-c', songDeckScript, JSON.stringify([song])], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Section '찬양 9' not found in template/);
});

const fallbackSectionScript = `
import importlib.util
import io
import json
from pathlib import Path

from lxml import etree
from pptx import Presentation

spec = importlib.util.spec_from_file_location("pptx_api", Path("api/pptx.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

prs = Presentation()
layout = prs.slide_layouts[6]
section_lst = etree.SubElement(prs._element, module._pn("sectionLst"))

def add_section(name, texts):
    section = etree.SubElement(section_lst, module._pn("section"), name=name, id="{%s}" % name)
    ids = etree.SubElement(section, module._pn("sldIdLst"))
    for text in texts:
        slide = prs.slides.add_slide(layout)
        slide.shapes.add_textbox(0, 0, 1000000, 1000000).text = text
        etree.SubElement(ids, module._pn("sldId"), id=str(slide.slide_id))

payload = json.loads(__import__('sys').argv[1])
add_section("찬양 1", ["song title"])
if payload.get("song_mode") == "all-title":
    add_section("찬양 2", ["song title 2"])
else:
    add_section("찬양 2", [])
if payload["scripture_mode"] == "title":
    add_section("봉독 말씀", ["scripture title"])
elif payload["scripture_mode"] == "empty":
    add_section("봉독 말씀", [])

songs = [
    {"title": "곡 1", "section_name": "찬양 1", "section_order": ["V", "C"],
     "lyrics": ["v", "c"], "section_lyrics_map": {"0": [0], "1": [1]}},
    {"title": "곡 2", "section_name": "찬양 2", "section_order": ["V"],
     "lyrics": ["v2"], "section_lyrics_map": {"0": [0]}},
]
scripture = {"section_name": "봉독 말씀", "reference": "요 3:16",
             "pages": [{"title": "요 3:16", "reference": "요 3:16", "text": "본문"}]}
stats = module.process_export(prs, songs, scripture)
output = io.BytesIO()
prs.save(output)
output.seek(0)
saved = Presentation(output)
sections = module.parse_sections(saved)
section_by_slide = {
    sid: section["name"]
    for section in sections
    for sid in section["slide_ids"]
}
ordered_slides = [
    (section_by_slide[slide.slide_id], [shape.text for shape in slide.shapes if shape.has_text_frame])
    for slide in saved.slides
]
print(json.dumps({
    "songs_generated": stats["slides_generated"],
    "scripture_generated": stats["scripture_slides_generated"],
    "sections": {s["name"]: len(s["slide_ids"]) for s in sections},
    "ordered_slides": ordered_slides,
}, ensure_ascii=False))
`;

for (const scriptureMode of ['title', 'empty']) {
  test(`PPTX export falls back for ${scriptureMode} scripture and song sections`, () => {
    const result = spawnSync(pythonExecutable, ['-c', fallbackSectionScript, JSON.stringify({ scripture_mode: scriptureMode, song_mode: 'mixed' })], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.equal(output.songs_generated, 5);
    assert.equal(output.scripture_generated, 1);
    assert.equal(output.sections['찬양 1'], 4);
    assert.equal(output.sections['찬양 2'], 3);
    assert.equal(output.sections['봉독 말씀'], 2);
    const expectedPrefix = ['찬양 1', '찬양 1', '찬양 1', '찬양 1'];
    assert.deepEqual(output.ordered_slides.slice(0, expectedPrefix.length).map(([name]) => name), expectedPrefix);
    assert.deepEqual(output.ordered_slides.filter(([name]) => name === '찬양 1').map(([, texts]) => texts[0]), [
      '곡 1', 'v', 'c', '',
    ]);
    assert.deepEqual(output.ordered_slides.filter(([name]) => name === '찬양 2').map(([, texts]) => texts[0]), [
      '곡 2', 'v2', '',
    ]);
    assert.deepEqual(output.ordered_slides.filter(([name]) => name === '봉독 말씀').map(([, texts]) => texts[0]), [
      '요 3:16', '본문',
    ]);
  });
}

test('all title-only song sections stay in song order and retain generated text', () => {
  const result = spawnSync(pythonExecutable, ['-c', fallbackSectionScript, JSON.stringify({
    scripture_mode: 'title',
    song_mode: 'all-title',
  })], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout.trim());
  assert.deepEqual(output.ordered_slides.map(([name]) => name), [
    '찬양 1', '찬양 1', '찬양 1', '찬양 1',
    '찬양 2', '찬양 2', '찬양 2',
    '봉독 말씀', '봉독 말씀',
  ]);
  assert.deepEqual(output.ordered_slides.filter(([name]) => name === '찬양 2').map(([, texts]) => texts[0]), [
    '곡 2', 'v2', '',
  ]);
});

test('missing scripture section keeps the existing not-found error', () => {
  const result = spawnSync(pythonExecutable, ['-c', fallbackSectionScript, JSON.stringify({
    scripture_mode: 'missing',
    song_mode: 'mixed',
  })], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Section '봉독 말씀' not found in template/);
});

const songPlacementScript = `
import importlib.util
import io
import json
import sys
from lxml import etree
from pptx import Presentation

spec = importlib.util.spec_from_file_location("pptx_api", "api/pptx.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
payload = json.loads(sys.argv[1])
prs = Presentation()
section_lst = etree.SubElement(prs._element, module._pn("sectionLst"))

def add_section(name, texts):
    section = etree.SubElement(section_lst, module._pn("section"), name=name)
    ids = etree.SubElement(section, module._pn("sldIdLst"))
    for text in texts:
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        slide.shapes.add_textbox(0, 0, 1000000, 1000000).text = text
        if payload.get("markers"):
            slide.shapes.add_textbox(1000000, 0, 1000000, 1000000).text = "marker:" + text
        etree.SubElement(ids, module._pn("sldId"), id=str(slide.slide_id))

if payload["case"] == "no-song-slides":
    add_section("광고", ["advertisement"])
    add_section("찬양 1", [])
    add_section("찬양 2", [])
    songs = [
        {"title": "곡 1", "section_name": "찬양 1", "section_order": ["V"],
         "lyrics": ["song 1 lyric"], "section_lyrics_map": {"0": [0]}},
        {"title": "곡 2", "section_name": "찬양 2", "section_order": ["V"],
         "lyrics": ["song 2 lyric"], "section_lyrics_map": {"0": [0]}},
    ]
elif payload["case"] == "advertisement":
    add_section("찬양 1", ["song 1 title", "song 1 base"])
    add_section("광고", ["advertisement"])
    add_section("찬양 2", [])
    songs = [
        {"title": "곡 1", "section_name": "찬양 1", "section_order": ["V"],
         "lyrics": ["song 1 lyric"], "section_lyrics_map": {"0": [0]}},
        {"title": "곡 2", "section_name": "찬양 2", "section_order": ["V"],
         "lyrics": ["song 2 lyric"], "section_lyrics_map": {"0": [0]}},
    ]
else:
    add_section("찬양 1", [])
    add_section("찬양 2", [])
    add_section("찬양 3", ["song 3 title", "song 3 base"])
    songs = [
        {"title": "곡 1", "section_name": "찬양 1", "section_order": ["V"],
         "lyrics": ["song 1 lyric"], "section_lyrics_map": {"0": [0]}},
        {"title": "곡 2", "section_name": "찬양 2", "section_order": ["V"],
         "lyrics": ["song 2 lyric"], "section_lyrics_map": {"0": [0]}},
        {"title": "곡 3", "section_name": "찬양 3", "section_order": ["V"],
         "lyrics": ["song 3 lyric"], "section_lyrics_map": {"0": [0]}},
    ]

module.process_export(prs, songs)
output = io.BytesIO()
prs.save(output)
output.seek(0)
saved = Presentation(output)
sections = module.parse_sections(saved)
section_by_slide = {
    sid: section["name"]
    for section in sections
    for sid in section["slide_ids"]
}
print(json.dumps([
    [section_by_slide[slide.slide_id], [shape.text for shape in slide.shapes if shape.has_text_frame]]
    for slide in saved.slides
], ensure_ascii=False))
`;

test('empty song section remains after an intervening non-song section', () => {
  const result = spawnSync(pythonExecutable, ['-c', songPlacementScript, JSON.stringify({ case: 'advertisement', markers: true })], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), [
    ['찬양 1', ['곡 1', 'marker:song 1 title']],
    ['찬양 1', ['song 1 lyric', 'marker:song 1 base']],
    ['찬양 1', ['', 'marker:song 1 base']],
    ['광고', ['advertisement', 'marker:advertisement']],
    ['찬양 2', ['곡 2', 'marker:song 1 title']],
    ['찬양 2', ['song 2 lyric', 'marker:song 1 base']],
    ['찬양 2', ['', 'marker:song 1 base']],
  ]);
});

test('consecutive empty first song sections are placed before the first populated song', () => {
  const result = spawnSync(pythonExecutable, ['-c', songPlacementScript, JSON.stringify({ case: 'leading-empty', markers: true })], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const slides = JSON.parse(result.stdout.trim());
  assert.deepEqual(slides.map(([name]) => name), [
    '찬양 1', '찬양 1', '찬양 1',
    '찬양 2', '찬양 2', '찬양 2',
    '찬양 3', '찬양 3', '찬양 3',
  ]);
  assert.deepEqual(slides.filter(([name]) => name === '찬양 1').map(([, texts]) => texts[0]), [
    '곡 1', 'song 1 lyric', '',
  ]);
  assert.deepEqual(slides.filter(([name]) => name === '찬양 1').map(([, texts]) => texts[1]), [
    'marker:song 3 title', 'marker:song 3 base', 'marker:song 3 base',
  ]);
  assert.deepEqual(slides.filter(([name]) => name === '찬양 2').map(([, texts]) => texts[1]), [
    'marker:song 3 title', 'marker:song 3 base', 'marker:song 3 base',
  ]);
});

test('song export fails when no song section has any source slide', () => {
  const result = spawnSync(pythonExecutable, ['-c', songPlacementScript, JSON.stringify({ case: 'no-song-slides' })], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No song section has a slide to use as a lyric base/);
});

const scriptureDeckScript = `
import io
import json
import os
import sys
import importlib.util
from pathlib import Path
from pptx import Presentation
from pptx.util import Emu
from lxml import etree

spec = importlib.util.spec_from_file_location("pptx_api", Path(os.environ.get("PPTX_MODULE", "api/pptx.py")))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

prs = Presentation()
blank = prs.slide_layouts[6]
ext_lst = etree.SubElement(prs._element, module._pn("extLst"))
ext = etree.SubElement(ext_lst, module._pn("ext"), uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}")
section_lst = etree.SubElement(ext, module._p14n("sectionLst"))
section = etree.SubElement(section_lst, module._p14n("section"), name="봉독 말씀", id="{scripture}")
sld_id_lst = etree.SubElement(section, module._p14n("sldIdLst"))

def add_slide(shapes):
    slide = prs.slides.add_slide(blank)
    for left, top, width, height, text in shapes:
        slide.shapes.add_textbox(Emu(left), Emu(top), Emu(width), Emu(height)).text = text
    etree.SubElement(sld_id_lst, module._p14n("sldId"), id=str(slide.slide_id))

add_slide([(0, 0, 2000000, 1000000, "template cover")])
add_slide([(0, 0, 2000000, 500000, "template page title"), (0, 1000000, 8000000, 4000000, "template body")])

scripture = json.loads(sys.argv[1])
slide_id_map = module.get_slide_id_map(prs)
section_info = module.parse_sections(prs)[0]
module.process_scripture_section(prs, scripture, section_info, slide_id_map)

output = io.BytesIO()
prs.save(output)
output.seek(0)
saved = Presentation(output)
by_id = {slide.slide_id: slide for slide in saved.slides}

def describe(slide):
    shapes = sorted(
        (shape for shape in slide.shapes if shape.has_text_frame),
        key=lambda shape: int(shape.width or 0) * int(shape.height or 0),
    )
    notes = slide.notes_slide.notes_text_frame.text if slide.has_notes_slide else None
    return {"texts": [shape.text_frame.text for shape in shapes], "notes": notes}

result_section = module.parse_sections(saved)[0]
print(json.dumps([describe(by_id[sid]) for sid in result_section["slide_ids"]], ensure_ascii=False))
`;

function runScriptureDeck(scripture) {
  const result = spawnSync(pythonExecutable, ['-c', scriptureDeckScript, JSON.stringify(scripture)], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: process.env,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}

// [제목칸, 본문칸] 순서로 읽는다(작은 상자가 먼저).
const slideTitles = (slides) => slides.slice(1).map((slide) => slide.texts[0]);

test('scripture slide titles use the reference of the passage each slide belongs to', () => {
  const slides = runScriptureDeck({
    section_name: '봉독 말씀',
    reference: '막 8:14~16, 고전 5:6~7',
    pages: [
      { title: '막 8:14-15', reference: '막 8:14~16', text: 'a', verse_start: '8:14', verse_end: '8:15' },
      { title: '막 8:16', reference: '막 8:14~16', text: 'b', verse_start: '8:16', verse_end: '8:16' },
      { title: '고전 5:6-7', reference: '고전 5:6~7', text: 'c', verse_start: '5:6', verse_end: '5:7' },
    ],
  });

  // 한 본문이 여러 장으로 나뉘면 같은 제목, 본문이 다르면 각자의 제목
  assert.deepEqual(slideTitles(slides), ['막 8:14~16', '막 8:14~16', '고전 5:6~7']);
  assert.deepEqual(slides.slice(1).map((slide) => slide.texts[1]), ['a', 'b', 'c']);
  // 노트는 슬라이드에 들어간 절 범위 그대로
  assert.deepEqual(slides.slice(1).map((slide) => slide.notes), ['막 8:14-15', '막 8:16', '고전 5:6-7']);
  // 섹션 표지는 입력 전체 reference
  assert.equal(slides[0].texts[0], '막 8:14~16, 고전 5:6~7');
});

test('single-passage scripture slides all show the full reference as before', () => {
  const slides = runScriptureDeck({
    section_name: '봉독 말씀',
    reference: '요 3:16~19',
    pages: [
      { title: '요 3:16-17', reference: '요 3:16~19', text: 'a', verse_start: '3:16', verse_end: '3:17' },
      { title: '요 3:18-19', reference: '요 3:16~19', text: 'b', verse_start: '3:18', verse_end: '3:19' },
    ],
  });

  assert.deepEqual(slideTitles(slides), ['요 3:16~19', '요 3:16~19']);
  assert.equal(slides[0].texts[0], '요 3:16~19');
});

test('scripture pages without a page reference fall back to the payload reference', () => {
  const slides = runScriptureDeck({
    section_name: '봉독 말씀',
    reference: '요 3:16~19',
    pages: [{ title: '요 3:16-17', text: 'a', verse_start: '3:16', verse_end: '3:17' }],
  });

  assert.deepEqual(slideTitles(slides), ['요 3:16~19']);
});

function runPython(script) {
  return spawnSync(pythonExecutable, ['-c', `
import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location("pptx_api", Path("api/pptx.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
${script}
`], { cwd: repoRoot, encoding: 'utf8' });
}

test('parses service account JSON with raw newlines in private_key', () => {
  const result = runPython(`
import json
key = "-----BEGIN PRIVATE KEY-----\\nABC\\nDEF\\n-----END PRIVATE KEY-----\\n"
base = {"type": "service_account", "client_email": "a@b.iam", "private_key": key}

# 정상 JSON (이스케이프된 \\\\n)
assert module.parse_service_account_json(json.dumps(base))["private_key"] == key
# pretty-printed JSON
assert module.parse_service_account_json(json.dumps(base, indent=2))["private_key"] == key
# private_key 안 실제 줄바꿈 (LF)
raw_lf = json.dumps(base).replace("\\\\n", "\\n")
assert "\\n" in raw_lf and "\\\\n" not in raw_lf
assert module.parse_service_account_json(raw_lf)["private_key"] == key
# private_key 안 실제 줄바꿈 (CRLF)
raw_crlf = json.dumps(base).replace("\\\\n", "\\r\\n")
assert module.parse_service_account_json(raw_crlf)["private_key"] == key
# 이중 이스케이프된 리터럴 \\\\n
double = json.dumps(base).replace("\\\\n", "\\\\\\\\n")
assert module.parse_service_account_json(double)["private_key"] == key
print("ok")
`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'ok');
});

test('rejects invalid service account JSON with a clear error', () => {
  const result = runPython(`
for bad in ["", "   ", "{not json", "[1, 2]"]:
    try:
        module.parse_service_account_json(bad)
    except ValueError as exc:
        assert "GOOGLE_SERVICE_ACCOUNT_JSON" in str(exc), str(exc)
    else:
        raise AssertionError("expected ValueError for %r" % bad)
print("ok")
`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'ok');
});

test('strips XML-illegal characters before writing slide text and notes', () => {
  const result = runPython(`
from pptx import Presentation

prs = Presentation()
slide = prs.slides.add_slide(prs.slide_layouts[6])
shape = slide.shapes.add_textbox(0, 0, 100, 100)
module.inject_text_into_shape(shape, "가\\ufffe나\\uffff다\\ud800라")
module.set_slide_notes(slide, "메모\\ufffe\\udfff끝")
assert shape.text_frame.text == "가나다라", repr(shape.text_frame.text)
assert slide.notes_slide.notes_text_frame.text == "메모끝"
print("ok")
`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'ok');
});
