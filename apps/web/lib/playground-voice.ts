type SpeechResult = { isFinal: boolean; 0?: { transcript: string } };
export interface Recognition {
  processLocally?: boolean;
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onresult: ((event: { results: ArrayLike<SpeechResult> }) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
interface RecognitionConstructor {
  new (): Recognition;
  install?(options: { langs: string[]; processLocally: true }): Promise<boolean>;
}
export type SpeechHost = {
  isSecureContext: boolean;
  SpeechRecognition?: RecognitionConstructor;
  webkitSpeechRecognition?: RecognitionConstructor;
  speechSynthesis?: SpeechSynthesis;
  SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance;
};
export type VoiceState =
  'idle' | 'permission' | 'recording' | 'finishing' | 'installing' | 'speaking' | 'error';
export class PlaygroundVoice {
  private release: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private state: VoiceState = 'idle';
  private readonly recognition: RecognitionConstructor | undefined;
  constructor(
    private host: SpeechHost,
    private language: string,
    private report: (state: VoiceState, detail: string) => void,
    private transcript: (text: string) => void
  ) {
    const ctor = host.SpeechRecognition ?? host.webkitSpeechRecognition;
    try {
      if (host.isSecureContext && ctor && 'processLocally' in new ctor()) this.recognition = ctor;
    } catch {
      /* Typed input remains available. */
    }
  }
  get canRecord() {
    return Boolean(this.recognition);
  }
  get canInstall() {
    return Boolean(this.recognition?.install);
  }
  get canSpeak() {
    return Boolean(this.host.speechSynthesis && this.host.SpeechSynthesisUtterance);
  }
  private update(state: VoiceState, detail: string) {
    this.state = state;
    this.report(state, detail);
  }
  private timeout(ms: number, callback: () => void) {
    clearTimeout(this.timer);
    this.timer = setTimeout(callback, ms);
  }
  private finish(detail = '', state: VoiceState = 'idle') {
    this.generation++;
    clearTimeout(this.timer);
    this.stopRecognition = undefined;
    const cleanup = this.release;
    this.release = undefined;
    try {
      cleanup?.();
    } finally {
      this.update(state, detail);
    }
  }
  cancel() {
    this.finish();
  }
  private get busy() {
    return !['idle', 'error'].includes(this.state);
  }
  async install() {
    if (this.busy || !this.recognition?.install) return;
    const gen = ++this.generation;
    this.update('installing', 'Installing the on-device speech language pack…');
    try {
      const installed = await this.recognition.install({
        langs: [this.language],
        processLocally: true
      });
      if (gen === this.generation)
        this.finish(
          installed ? 'Language pack ready.' : 'Language pack unavailable.',
          installed ? 'idle' : 'error'
        );
    } catch {
      if (gen === this.generation) this.finish('Language pack installation failed.', 'error');
    }
  }
  start() {
    if (this.busy) return;
    if (!this.recognition) {
      this.finish('On-device dictation is unavailable. Type your question.', 'error');
      return;
    }
    const gen = ++this.generation;
    try {
      const engine = new this.recognition();
      engine.processLocally = true;
      engine.lang = this.language;
      engine.continuous = false;
      engine.interimResults = false;
      this.release = () => {
        engine.onstart = engine.onresult = engine.onerror = engine.onend = null;
        engine.abort();
      };
      engine.onstart = () => {
        if (gen !== this.generation) return;
        this.update('recording', 'Listening…');
        this.timeout(60_000, () => this.stop());
      };
      engine.onresult = ({ results }) => {
        if (gen !== this.generation) return;
        const text = Array.from(results)
          .filter((r) => r.isFinal)
          .map((r) => r[0]?.transcript.trim())
          .filter(Boolean)
          .join(' ');
        if (!text) return;
        if (text.length > 4000) {
          this.finish('Dictation is too long. Record a shorter question.', 'error');
          return;
        }
        this.finish('Review your question, then select Ask chatbot.');
        this.transcript(text);
      };
      engine.onend = () => {
        if (gen === this.generation)
          this.finish('No speech recognized. Try again or type your question.', 'error');
      };
      engine.onerror = ({ error }) => {
        if (gen !== this.generation) return;
        const reasons: Record<string, string> = {
          'not-allowed':
            'Microphone permission denied. Allow access in browser settings or type your question.',
          'service-not-allowed': 'On-device recognition is blocked by browser policy.',
          'audio-capture': 'Microphone unavailable. Check the input device.',
          'language-not-supported':
            'Local speech language unavailable. Install a supported language pack or type your question.',
          'no-speech': 'No speech detected. Try again.'
        };
        this.finish(
          reasons[error] ?? 'Recognition failed. Try again or type your question.',
          'error'
        );
      };
      this.update('permission', 'Waiting for microphone permission…');
      this.timeout(30_000, () => this.finish('Microphone request timed out.', 'error'));
      this.stopRecognition = () => engine.stop();
      engine.start();
    } catch {
      this.finish('Could not start the microphone. Check browser permissions.', 'error');
    }
  }
  private stopRecognition: (() => void) | undefined;
  stop() {
    if (this.state !== 'recording') return;
    this.update('finishing', 'Finishing dictation…');
    this.timeout(5000, () => this.finish('Recognition timed out. Try again.', 'error'));
    try {
      this.stopRecognition?.();
    } catch {
      this.finish('Could not finish dictation. Try again.', 'error');
    }
  }
  speak(text: string) {
    if (this.busy || !text.trim()) return;
    const synth = this.host.speechSynthesis,
      U = this.host.SpeechSynthesisUtterance;
    if (!synth || !U) {
      this.finish('Speech playback unavailable. Read the answer below.', 'error');
      return;
    }
    const gen = ++this.generation;
    try {
      const voices = synth.getVoices().filter((v) => v.localService);
      const voice =
        voices.find((v) => v.lang.toLowerCase() === this.language.toLowerCase()) ??
        voices.find((v) => v.lang.split('-')[0] === this.language.split('-')[0]);
      if (!voice) {
        this.finish(
          'No matching local playback voice. Check your device speech settings and retry.',
          'error'
        );
        return;
      }
      const chunks = text.match(/[\s\S]{1,180}(?:\s|$)|[\s\S]{1,180}/gu) ?? [];
      let index = 0;
      const next = () => {
        if (gen !== this.generation) return;
        if (index === chunks.length) {
          this.finish('Playback finished.');
          return;
        }
        const u = new U(chunks[index++]!);
        u.lang = voice.lang;
        u.voice = voice;
        this.release = () => {
          u.onend = u.onerror = null;
          synth.cancel();
        };
        u.onend = next;
        u.onerror = () => {
          if (gen === this.generation)
            this.finish('Playback failed. You can replay the answer.', 'error');
        };
        this.timeout(60_000, () =>
          this.finish('Playback timed out. You can replay the answer.', 'error')
        );
        synth.speak(u);
      };
      this.update('speaking', 'Speaking answer…');
      next();
    } catch {
      this.finish('Playback unavailable. You can replay the answer.', 'error');
    }
  }
}
