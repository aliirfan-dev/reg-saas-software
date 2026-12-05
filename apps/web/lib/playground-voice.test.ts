import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlaygroundVoice, type Recognition, type SpeechHost } from './playground-voice';
function fixture() {
  class Engine implements Recognition {
    processLocally = false;
    lang = '';
    continuous = true;
    interimResults = true;
    onstart: Recognition['onstart'] = null;
    onend: Recognition['onend'] = null;
    onerror: Recognition['onerror'] = null;
    onresult: Recognition['onresult'] = null;
    start = vi.fn(() => {
      started.push(this);
    });
    stop = vi.fn();
    abort = vi.fn();
    static install = vi.fn(async () => true);
  }
  const started: Engine[] = [];
  class Utterance {
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public text: string) {}
  }
  const utterances: Utterance[] = [];
  const voices = [
    { localService: false, lang: 'en-US' },
    { localService: true, lang: 'en-US' }
  ];
  const synth = {
    getVoices: () => voices,
    speak: (u: Utterance) => utterances.push(u),
    cancel: vi.fn()
  };
  const host = {
    isSecureContext: true,
    SpeechRecognition: Engine,
    speechSynthesis: synth,
    SpeechSynthesisUtterance: Utterance
  } as unknown as SpeechHost;
  const report = vi.fn(),
    transcript = vi.fn(),
    voice = new PlaygroundVoice(host, 'en-US', report, transcript);
  return {
    voice,
    report,
    transcript,
    engine: () => started.at(-1)!,
    host,
    synth,
    voices,
    utterances,
    Engine
  };
}
afterEach(() => vi.useRealTimers());
describe('on-device playground voice', () => {
  it('reviews one final transcript, ignores interim and late duplicate callbacks', () => {
    const f = fixture();
    f.voice.start();
    const e = f.engine();
    expect(e.processLocally).toBe(true);
    expect(e.lang).toBe('en-US');
    e.onstart!();
    f.voice.start();
    expect(f.engine()).toBe(e);
    const deliver = e.onresult!;
    deliver({ results: [{ isFinal: false, 0: { transcript: 'draft' } }] });
    expect(f.transcript).not.toHaveBeenCalled();
    f.voice.stop();
    expect(e.stop).toHaveBeenCalledOnce();
    const result = { results: [{ isFinal: true, 0: { transcript: 'a question' } }] };
    deliver(result);
    deliver(result);
    expect(f.transcript.mock.calls).toEqual([['a question']]);
    expect(e.abort).toHaveBeenCalledOnce();
  });
  it.each(['not-allowed', 'audio-capture', 'no-speech', 'language-not-supported', 'network'])(
    'reports %s and allows explicit retry',
    (error) => {
      const f = fixture();
      f.voice.start();
      f.engine().onerror!({ error });
      expect(f.report).toHaveBeenLastCalledWith('error', expect.any(String));
      expect(f.transcript).not.toHaveBeenCalled();
      f.voice.start();
      expect(f.report).toHaveBeenLastCalledWith('permission', expect.any(String));
      f.voice.cancel();
    }
  );
  it('cancels pending permission and ignores a late result', () => {
    const f = fixture();
    f.voice.start();
    const cb = f.engine().onresult!;
    f.voice.cancel();
    cb({ results: [{ isFinal: true, 0: { transcript: 'late' } }] });
    expect(f.transcript).not.toHaveBeenCalled();
  });
  it('bounds microphone permission, active capture and finalization', () => {
    vi.useFakeTimers();
    const f = fixture();
    f.voice.start();
    vi.advanceTimersByTime(30000);
    expect(f.engine().abort).toHaveBeenCalledOnce();
    f.voice.start();
    f.engine().onstart!();
    vi.advanceTimersByTime(60000);
    expect(f.engine().stop).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(5000);
    expect(f.report).toHaveBeenLastCalledWith('error', expect.stringContaining('timed out'));
  });
  it('rejects an oversized transcript', () => {
    const f = fixture();
    f.voice.start();
    f.engine().onresult!({ results: [{ isFinal: true, 0: { transcript: 'x'.repeat(4001) } }] });
    expect(f.transcript).not.toHaveBeenCalled();
    expect(f.report).toHaveBeenLastCalledWith('error', expect.any(String));
  });
  it('rejects remote-only or insecure recognition and handles missing playback', () => {
    for (const host of [
      { isSecureContext: false, SpeechRecognition: fixture().Engine },
      { isSecureContext: true, SpeechRecognition: class {} }
    ]) {
      const update = vi.fn(),
        voice = new PlaygroundVoice(host as unknown as SpeechHost, 'en-US', update, vi.fn());
      expect(voice.canRecord).toBe(false);
      voice.start();
      expect(update).toHaveBeenLastCalledWith('error', expect.any(String));
      voice.speak('hello');
      expect(update).toHaveBeenLastCalledWith('error', expect.any(String));
    }
  });
  it('explicitly installs the requested local language pack', async () => {
    const f = fixture();
    await f.voice.install();
    expect(f.Engine.install).toHaveBeenCalledWith({ langs: ['en-US'], processLocally: true });
    expect(f.report).toHaveBeenLastCalledWith('idle', expect.any(String));
  });
  it('speaks every chunk in sequence using the local voice and blocks capture during playback', () => {
    const f = fixture(),
      text = 'A sentence. '.repeat(40);
    f.voice.speak(text);
    f.voice.start();
    expect(f.engine()).toBeUndefined();
    for (const u of f.utterances) u.onend!();
    expect(f.utterances.map((u) => u.text).join('')).toBe(text);
    expect(f.utterances[0]).toMatchObject({ voice: f.voices[1] });
    expect(f.report).toHaveBeenLastCalledWith('idle', expect.any(String));
  });
  it('rejects remote voices, reports playback failure and supports explicit replay', () => {
    const f = fixture();
    f.voice.speak('first');
    f.utterances[0]!.onerror!();
    expect(f.report).toHaveBeenLastCalledWith('error', expect.any(String));
    f.voice.speak('retry');
    expect(f.utterances).toHaveLength(2);
    f.voice.cancel();
    f.voices.pop();
    f.voice.speak('private');
    expect(f.utterances).toHaveLength(2);
  });
  it('bounds stalled playback and ignores late completion after cancellation', () => {
    vi.useFakeTimers();
    const f = fixture();
    f.voice.speak('text '.repeat(80));
    const late = f.utterances[0]!.onend!;
    vi.advanceTimersByTime(60000);
    late();
    expect(f.utterances).toHaveLength(1);
    expect(f.synth.cancel).toHaveBeenCalledOnce();
  });
});
