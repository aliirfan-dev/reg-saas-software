'use client';
import { useEffect, useRef, type CSSProperties } from 'react';

type VideoSources = { mp4?: string; webm?: string; poster: string };
export function HeroVideo({ sources }: { sources: VideoSources }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const motion = matchMedia('(prefers-reduced-motion: no-preference) and (min-width: 761px)');
    let visible = false;
    const sync = () => {
      if (visible && motion.matches && !document.hidden) {
        void video.play().catch(() => {});
      } else video.pause();
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
      sync();
    });
    observer.observe(video);
    motion.addEventListener('change', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      observer.disconnect();
      motion.removeEventListener('change', sync);
      document.removeEventListener('visibilitychange', sync);
      video.pause();
    };
  }, []);
  return (
    <video
      ref={ref}
      className="hero-film"
      muted
      loop
      playsInline
      preload="none"
      poster={sources.poster}
      aria-hidden="true"
    >
      {sources.webm && <source src={sources.webm} type="video/webm" />}
      {sources.mp4 && <source src={sources.mp4} type="video/mp4" />}
    </video>
  );
}
export function Instrument({ video }: { video?: VideoSources }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const stage = ref.current;
    const story = stage?.parentElement;
    if (!stage || !story) return;
    const motion = matchMedia('(prefers-reduced-motion: no-preference)');
    let frame = 0;
    let visible = false;
    const draw = () => {
      frame = 0;
      const view = story.getBoundingClientRect();
      const progress = motion.matches
        ? Math.max(0, Math.min(1, -view.top / Math.max(1, view.height - innerHeight)))
        : 0;
      stage.style.setProperty('--orbit', String(progress));
    };
    const update = () => {
      if (visible && !frame) frame = requestAnimationFrame(draw);
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
      update();
    });
    observer.observe(stage);
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    motion.addEventListener('change', update);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      motion.removeEventListener('change', update);
      cancelAnimationFrame(frame);
    };
  }, []);
  return (
    <figure className="instrument" ref={ref}>
      <div className="optic-grid" aria-hidden="true" />
      <div className="reticle" aria-hidden="true" />
      <div className="bench" aria-hidden="true">
        <div className="assembly">
          <div className="board" />
          {Array.from({ length: 7 }, (_, i) => (
            <div key={i} className="slice" style={{ '--layer': i } as CSSProperties} />
          ))}
          <div className="collar" />
          <div className="iris" />
        </div>
      </div>
      <div className="voice-trace" aria-hidden="true">
        {Array.from({ length: 69 }, (_, i) => (
          <i
            key={i}
            style={{
              height:
                Math.round(
                  8 +
                    72 *
                      Math.abs(Math.sin(i * 1.73) * Math.cos(i * 0.17)) *
                      Math.sin((Math.PI * i) / 68) ** 2
                ) + '%'
            }}
          />
        ))}
      </div>
      {video && <HeroVideo sources={video} />}
      <figcaption>
        <span className="calibration" aria-hidden="true" />
        Retrieval optics <span className="caption-separator">/</span> Exploded view
      </figcaption>
    </figure>
  );
}
