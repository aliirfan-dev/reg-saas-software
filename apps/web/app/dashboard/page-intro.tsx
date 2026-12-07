import { Glyph } from './glyph';
export function PageIntro({
  title,
  description,
  section,
  icon,
  scene = icon,
  cover = false
}: {
  title: string;
  description: string;
  section: string;
  icon: string;
  scene?: string;
  cover?: boolean;
}) {
  return (
    <header data-area={icon} className={'page-intro' + (cover ? ' cover-intro' : '')}>
      <div
        aria-hidden="true"
        className="area-art"
        style={{ backgroundImage: `url(/chambers/${scene}.webp)` }}
      />
      <div className="intro-copy">
        <div className="section-label">
          <Glyph name={icon} />
          {section}
        </div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
    </header>
  );
}
