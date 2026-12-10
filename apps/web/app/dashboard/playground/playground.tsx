'use client';
import { tenantFetch } from '../../../lib/tenant-fetch';

import { useEffect, useRef, useState } from 'react';
import { PlaygroundVoice, type VoiceState, type SpeechHost } from '../../../lib/playground-voice';
type Bot = {
  id: string;
  name: string;
  is_active: boolean;
  personal_memory_enabled?: boolean;
  auto_memory_capture_enabled?: boolean;
};
type Result = {
  status: 'answered' | 'no_context';
  answer: string | null;
  sources: { documentId: string; chunkId: string; filename: string; distance: number }[];
};
export default function Playground({
  tenantId,
  bots,
  preferredBot
}: {
  tenantId: string;
  bots: Bot[];
  preferredBot?: string;
}) {
  const [bot, setBot] = useState(
      preferredBot
        ? (bots.find((b) => b.id === preferredBot && b.is_active)?.id ?? '')
        : (bots.find((b) => b.is_active)?.id ?? '')
    ),
    [question, setQuestion] = useState(''),
    [captureMemory, setCaptureMemory] = useState(false),
    [result, setResult] = useState<Result | null>(null),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const [voiceState, setVoiceState] = useState<VoiceState>('idle');
  const [detail, setDetail] = useState('');
  const [voice, setVoice] = useState<PlaygroundVoice | null>(null);
  const [readAloud, setReadAloud] = useState(false);
  const request = useRef<AbortController | null>(null);
  const draft = useRef('');
  useEffect(() => {
    let mounted = true;
    const engine = new PlaygroundVoice(
      window as SpeechHost,
      navigator.language,
      (state, info) => {
        if (mounted) {
          setVoiceState(state);
          setDetail(info);
        }
      },
      (text) => {
        const combined = [draft.current.trim(), text].filter(Boolean).join(' ');
        if (combined.length > 4000) {
          setDetail('Dictation would exceed the question limit. Shorten the draft and try again.');
          return;
        }
        setQuestion(combined);
      }
    );
    setVoice(engine);
    setVoiceState('idle');
    setDetail('');
    const silence = () => {
      if (document.hidden) engine.cancel();
    };
    document.addEventListener('visibilitychange', silence);
    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', silence);
      engine.cancel();
      request.current?.abort();
      request.current = null;
    };
  }, [tenantId, bot]);
  const audioBusy = !['idle', 'error'].includes(voiceState);
  const selectedBot = bots.find((item) => item.id === bot);
  const captureAllowed =
    selectedBot?.personal_memory_enabled === true &&
    selectedBot.auto_memory_capture_enabled === true;
  async function ask(e: React.FormEvent) {
    e.preventDefault();
    if (!bot || !question.trim() || request.current || audioBusy) return;
    const pending = new AbortController();
    request.current = pending;
    voice?.cancel();
    setBusy(true);
    setMessage('');
    setResult(null);
    try {
      const r = await tenantFetch(`/api/tenants/${tenantId}/chatbots/${bot}/playground`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question, capturePersonalMemory: captureMemory }),
        signal: pending.signal
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error ?? 'Playground request failed');
      if (request.current !== pending) return;
      setResult(data);
      if (
        !document.hidden &&
        readAloud &&
        data.status === 'answered' &&
        typeof data.answer === 'string'
      )
        voice?.speak(data.answer);
      if (data.status === 'no_context') setMessage('No indexed knowledge matched this question.');
    } catch (error) {
      if (request.current !== pending || pending.signal.aborted) return;
      setMessage(error instanceof Error ? error.message : 'Unable to request an answer.');
    } finally {
      if (request.current === pending) {
        request.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <>
      <form className="composer stack" onSubmit={ask}>
        <label>
          Chatbot
          <select
            disabled={busy || audioBusy}
            value={bot}
            onChange={(e) => {
              setBot(e.target.value);
              setQuestion('');
              setCaptureMemory(false);
              setResult(null);
              setMessage('');
            }}
            required
          >
            <option value="">Select an active chatbot</option>
            {bots
              .filter((b) => b.is_active)
              .map((b) => (
                <option value={b.id} key={b.id}>
                  {b.name}
                </option>
              ))}
          </select>
        </label>
        <label>
          Question
          <textarea
            value={question}
            readOnly={busy || audioBusy}
            maxLength={4000}
            onChange={(e) => setQuestion(e.target.value)}
            required
            placeholder="Ask a question grounded in your indexed documents"
          />
        </label>
        <label className="memory-consent">
          <input
            type="checkbox"
            checked={captureMemory}
            disabled={!captureAllowed || busy || audioBusy}
            onChange={(event) => setCaptureMemory(event.target.checked)}
          />
          With my permission, extract durable personal facts from this message. They are used only
          by enabled chatbots, expire after 90 days, and can be reviewed or deleted in Persistent
          memory.
        </label>
        <fieldset className="voice-module stack">
          <legend>Voice</legend>
          <small>
            {voice?.canRecord
              ? 'Dictation uses this device. Review the transcript before sending.'
              : 'On-device dictation is unavailable here. You can type your question.'}
          </small>
          {voice?.canRecord && !audioBusy && (
            <button
              type="button"
              disabled={!bot || busy}
              onClick={() => {
                draft.current = question;
                voice.start();
              }}
            >
              Start dictation
            </button>
          )}
          {voiceState === 'recording' && (
            <button type="button" onClick={() => voice?.stop()}>
              Finish dictation
            </button>
          )}
          {audioBusy && (
            <button type="button" onClick={() => voice?.cancel()}>
              {voiceState === 'speaking' ? 'Stop playback' : 'Cancel'}
            </button>
          )}
          {voice?.canInstall && !busy && !audioBusy && detail.includes('language unavailable') && (
            <button type="button" onClick={() => void voice.install()}>
              Install local language pack
            </button>
          )}
          {voice?.canSpeak ? (
            <label>
              <input
                type="checkbox"
                checked={readAloud}
                disabled={busy || audioBusy}
                onChange={(e) => setReadAloud(e.target.checked)}
              />{' '}
              Read answers aloud on this device
            </label>
          ) : (
            <small>Speech playback is unavailable here.</small>
          )}
          <span role="status">{detail}</span>
        </fieldset>
        <button disabled={busy || audioBusy || !bot}>
          {busy ? 'Retrieving and generating…' : 'Ask chatbot'}
        </button>
        {busy && (
          <button
            type="button"
            onClick={() => {
              request.current?.abort();
              request.current = null;
              setBusy(false);
              setMessage('Stopped waiting. A submitted question may still be processed.');
            }}
          >
            Stop waiting
          </button>
        )}
      </form>
      {message && (
        <p className="notice" role="status">
          {message}
        </p>
      )}
      {result?.status === 'answered' && (
        <section className="panel">
          <h2>Answer</h2>
          <p>{result.answer}</p>
          {voice?.canSpeak && (
            <button
              type="button"
              disabled={audioBusy || busy}
              onClick={() => result.answer && voice.speak(result.answer)}
            >
              Read answer aloud
            </button>
          )}
          <h3>Retrieved sources</h3>
          <div className="table">
            {result.sources.map((source) => (
              <div key={source.chunkId}>
                <span>
                  <b>{source.filename}</b>
                  <small>
                    Chunk {source.chunkId} · similarity distance {source.distance.toFixed(4)}
                  </small>
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
