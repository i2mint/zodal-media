// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { describeAudio, importAudio, NotAudioError, sniffAudio } from '../src/import.js';

const bytes = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const file = (head: string | Uint8Array, name = '', type = '', lastModified?: number) =>
  Object.assign(new Blob([typeof head === 'string' ? bytes(head) : head], { type }), { name, lastModified });
const never = { canPlayType: () => '' };

describe('sniffAudio', () => {
  it.each([
    ['\0\0\0\x20ftypM4A \0\0', 'm4a'],
    ['\0\0\0\x18ftyp3gp5', '3gp'],
    ['RIFF\0\0\0\0WAVEfmt ', 'wav'],
    ['OggS\0\x02' + '\0'.repeat(22) + 'OpusHead', 'opus'],
    ['OggS\0\x02' + '\0'.repeat(22) + '\x01vorbis', 'ogg'],
    ['\x1a\x45\xdf\xa3', 'webm'],
    ['fLaC', 'flac'],
    ['#!AMR\n', 'amr'],
    ['ID3\x04', 'mp3'],
    ['\xff\xfb\x90', 'mp3'],
    ['\xff\xf1\x50', 'aac'],
    ['caff', 'caf'],
    ['RF64\0\0\0\0WAVE', 'wav'],
    ['\x30\x26\xb2\x75', 'wma'],
    ['.snd', 'au'],
    ['\x02#!SILK_V3', 'silk'],
    ['#!AMR-WB\n', 'awb'],
    ['\x1a\x45\xdf\xa3\x42\x82\x88matroska', 'mka'],
    ['ID3\x04\0\0\0\0\0\x02xx\xff\xf1\x50', 'aac'],
    ['FORM\0\0\0\0AIFF', 'aiff'],
  ])('reads %j as %s', (head, ext) => {
    expect(sniffAudio(bytes(head))).toMatchObject({ ext });
  });

  it('does not take UTF-16 text or a lone sync byte pattern for MP3', () => {
    expect(sniffAudio(bytes('\xff\xfeh\0i\0'))).toBeNull();
    expect(sniffAudio(bytes('\xff\xfb\xf0'))).toBeNull();
  });

  it('knows a picture in the same containers, and says nothing of the unknown', () => {
    expect(sniffAudio(bytes('\0\0\0\x18ftypheic'))).toBe('not-audio');
    expect(sniffAudio(bytes('RIFF\0\0\0\0WEBPVP8 '))).toBe('not-audio');
    expect(sniffAudio(bytes('hello'))).toBeNull();
    expect(sniffAudio(new Uint8Array(0))).toBeNull();
  });
});

describe('describeAudio', () => {
  it('believes the bytes over a wrong type and name', async () => {
    const info = await describeAudio(file('OggS' + '\0'.repeat(24) + 'OpusHead', 'note.mp3', 'audio/mpeg'), never);
    expect(info).toMatchObject({ ext: 'opus', mimeType: 'audio/ogg; codecs=opus', playable: 'no', name: 'note.mp3' });
  });

  it('falls back to the declared type, then the name', async () => {
    expect(await describeAudio(file('????', 'a.bin', 'audio/x-m4a; x=1'), never)).toMatchObject({ ext: 'm4a' });
    expect(await describeAudio(file('????', 'Memo.M4A'), never)).toMatchObject({ ext: 'm4a' });
    expect(await describeAudio(file('????', 'x.gsm', 'audio/gsm'), never)).toMatchObject({ ext: 'gsm', mimeType: 'audio/gsm' });
  });

  it.each([
    ['empty', file('', 'a.m4a', 'audio/mp4')],
    ['a picture named as audio', file('\0\0\0\x18ftypavif', 'a.m4a', 'audio/mp4')],
    ['text', file('hello', 'a.txt', 'text/plain')],
    ['nothing to go on', file('????')],
    ['a name that is an object key', file('????', 'a.constructor')],
  ])('refuses %s', async (_, f) => {
    await expect(describeAudio(f, never)).rejects.toThrow(NotAudioError);
  });

  it('finds an MP3 that starts with junk, by two frames a length apart', async () => {
    const data = new Uint8Array(1000);
    // MPEG-1 layer III, 128 kbit/s at 44.1 kHz: a frame is 417 bytes.
    for (const at of [7, 424]) data.set([0xff, 0xfb, 0x90, 0x00], at);
    expect(await describeAudio(file(data), never)).toMatchObject({ ext: 'mp3' });
    await expect(describeAudio(file(data.slice(0, 400)), never)).rejects.toThrow(NotAudioError);
  });

  it('keeps a recording whose file time no date can hold', async () => {
    expect(await describeAudio(file('fLaC', 'a.flac', '', 1e20), never)).not.toHaveProperty('modifiedAt');
  });

  it('reports what can be played, and the file time', async () => {
    const f = file('fLaC', 'a.flac', '', Date.UTC(2026, 0, 2));
    expect(await describeAudio(f, { canPlayType: () => 'probably' })).toMatchObject({
      playable: 'probably',
      modifiedAt: '2026-01-02T00:00:00.000Z',
    });
    expect((await describeAudio(f)).playable).toBe('unknown');
  });
});

describe('importAudio', () => {
  it('writes the file under its real type, playable here or not', async () => {
    const sink = { setContent: vi.fn(async (id: string, field: string) => `${id}/${field}`) };
    const f = file('#!AMR\n', 'call.bin');
    const { info, ref } = await importAudio(f, { sink, id: 'n1', ...never });
    expect(ref).toBe('n1/audio');
    expect(info.playable).toBe('no');
    expect(sink.setContent).toHaveBeenCalledWith('n1', 'audio', expect.any(Blob), { mimeType: 'audio/amr' });
    const [, , content] = sink.setContent.mock.calls[0] as unknown as [string, string, Blob];
    expect([content.type, content.size]).toEqual(['audio/amr', f.size]);
  });

  it('writes nothing for a file that is not audio', async () => {
    const sink = { setContent: vi.fn() };
    await expect(importAudio(file('hello', 'a.txt'), { sink, id: 'n1' })).rejects.toThrow(NotAudioError);
    expect(sink.setContent).not.toHaveBeenCalled();
  });
});
