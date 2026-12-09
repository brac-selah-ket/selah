import { expect, test, vi } from 'vitest';

import {
  DISCORD_MESSAGE_LIMIT,
  MAX_SELECT_OPTIONS,
  splitDiscordMessage,
  toSelectOptions,
} from '@/lib/discord-sync/discord-client';

function roster(size: number) {
  return Array.from({ length: size }, (_, index) => {
    const value = `사람${index + 1}`;
    return { label: value, value };
  });
}

test('passes a normal roster through untouched', () => {
  const options = roster(12);
  expect(toSelectOptions(options)).toEqual(options);
});

test('clamps a roster that outgrew the Discord select limit', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  const clamped = toSelectOptions(roster(30));

  expect(clamped).toHaveLength(MAX_SELECT_OPTIONS);
  expect(clamped.at(-1)?.value).toBe('사람25');
  expect(warn).toHaveBeenCalled();

  warn.mockRestore();
});

test('truncates labels and values Discord would reject', () => {
  const long = 'ㄱ'.repeat(150);

  const [option] = toSelectOptions([{ label: long, value: long }]);

  expect(option.label).toHaveLength(100);
  expect(option.value).toHaveLength(100);
});

test('short messages are sent as one part', () => {
  expect(splitDiscordMessage('안녕하세요')).toEqual(['안녕하세요']);
});

test('long messages split at line ends and keep every line', () => {
  const lines = Array.from({ length: 120 }, (_, i) => `- 논의 ${i} ${'가'.repeat(30)}`);
  const content = lines.join('\n');

  const parts = splitDiscordMessage(content);

  expect(parts.length).toBeGreaterThan(1);
  for (const part of parts) expect(part.length).toBeLessThanOrEqual(DISCORD_MESSAGE_LIMIT);
  expect(parts.join('\n')).toBe(content);
});

test('a single line over the limit is cut without breaking an emoji', () => {
  const content = `${'a'.repeat(1999)}📝${'b'.repeat(10)}`;

  const parts = splitDiscordMessage(content);

  expect(parts).toEqual(['a'.repeat(1999), `📝${'b'.repeat(10)}`]);
  expect(parts.join('')).toBe(content);
});

test('whitespace-only parts are dropped because Discord rejects them', () => {
  expect(splitDiscordMessage('\n\n')).toEqual([]);
});
