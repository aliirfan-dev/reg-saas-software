import { Glyph } from './glyph';
export function PageIntro({
  title,
  description,
  section,
  icon,
  cover = false
}: {
  title: string;
  description: string;
  section: string;
  icon: string;
  cover?: boolean;
}) {
  return (
    <header data-area={icon} className={'page-intro' + (cover ? ' cover-intro' : '')}>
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
