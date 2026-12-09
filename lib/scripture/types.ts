export interface ScriptureBook {
  name: string;
  abbreviation: string;
  bskoreaCode: string;
  order: number;
}

export interface ScripturePoint {
  chapter: number;
  verse: number;
}

export interface ScriptureReference {
  book: ScriptureBook;
  start: ScripturePoint;
  end: ScripturePoint;
}

export interface ScriptureVerse {
  book: ScriptureBook;
  chapter: number;
  verseStart: number;
  verseEnd: number;
  text: string;
}

export interface ScriptureSlidePage {
  /** 슬라이드에 들어간 절 범위. 노트와 절 라벨용이다. */
  title: string;
  /** 이 슬라이드가 속한 본문(쉼표로 나눈 조각) 전체의 reference. 슬라이드 제목칸에 쓴다. */
  reference: string;
  text: string;
  verseStart: string;
  verseEnd: string;
}
