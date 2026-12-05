'use client';
import { useEffect, useRef } from 'react';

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
