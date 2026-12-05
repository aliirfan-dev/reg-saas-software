'use client';

import Image from 'next/image';
import { useEffect, useRef, useState } from 'react';
import { Glyph } from '../dashboard/glyph';

export function CaveScene() {
  const ref = useRef<HTMLVideoElement>(null);
  const [paused, setPaused] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    const video = ref.current;
    if (!video || unavailable) return;
    const motion = matchMedia('(prefers-reduced-motion: no-preference)');
    let visible = false;
    let active = true;
    const sync = () => {
      if (!visible || !motion.matches || document.hidden || paused) {
        video.pause();
        return;
      }
      if (!video.hasAttribute('src')) {
        video.src = matchMedia('(max-width: 760px)').matches
          ? '/cave/chamber-small.mp4'
          : '/cave/chamber.mp4';
      }
      void video.play().catch((error: DOMException) => {
        if (active && error.name !== 'AbortError') setUnavailable(true);
      });
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting;
      sync();
    });
    observer.observe(video);
    motion.addEventListener('change', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      active = false;
      observer.disconnect();
      motion.removeEventListener('change', sync);
      document.removeEventListener('visibilitychange', sync);
      video.pause();
    };
  }, [paused, unavailable]);
  return (
    <div className="cave-scene" data-moving={playing && !paused}>
      <div className="cave-frame" aria-hidden="true">
        <video
          ref={ref}
          muted
          playsInline
          loop
          preload="none"
          poster="/cave/chamber.webp"
          hidden={unavailable}
          onPlaying={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onError={() => setUnavailable(true)}
        />
        <div className="cave-halo" />
        <Image
          className="cave-dragon"
          src="/cave/dragon.webp"
          width={990}
          height={660}
          alt=""
          unoptimized
          preload
        />
        <div className="cave-card source-card">
          <Glyph name="knowledge-base" />
          <span>Source library</span>
          <div className="card-lines">
            <i />
            <i />
            <i />
          </div>
        </div>
        <div className="cave-card speech-card">
          <Glyph name="playground" />
          <span>Voice playground</span>
          <div className="card-signal">
            {[4, 9, 7, 15, 22, 9, 17, 27, 13, 8, 16, 10, 5, 12, 7, 3].map((h, i) => (
              <i key={i} style={{ height: h }} />
            ))}
          </div>
        </div>
      </div>
      {!unavailable && (playing || paused) && (
        <button
          className="scene-toggle"
          type="button"
          onClick={() => setPaused(!paused)}
          aria-label={paused ? 'Play background motion' : 'Pause background motion'}
        >
          {paused ? '▷' : 'Ⅱ'}
        </button>
      )}
    </div>
  );
}
