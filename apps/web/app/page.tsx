import Link from 'next/link';
import { HeroVideo } from './optics/instrument';
import './optics/landing.css';

export const metadata = {
  title: 'RAG+ | Knowledge you can trace',
  description:
    'Turn private documents into a searchable knowledge base and ask questions by text or voice.'
};
function Signature() {
  return (
    <span className="signature">
      <i aria-hidden="true" />
      RAG<span>+</span>
    </span>
  );
}
export default function Page() {
  const video = process.env.RAG_HERO_VIDEO_PATH;
  return (
    <main className="folio" id="top">
      <a className="skip-link" href="#product">
        Skip to product
      </a>
      <nav className="folio-nav" aria-label="Main navigation">
        <a href="#top" aria-label="RAG+ home">
          <Signature />
        </a>
        <div>
          <a href="#product">Product</a>
          <a href="#voice">Voice</a>
          <a href="#security">Security</a>
        </div>
        <Link className="login-pill" href="/login">
          Sign in ↗
        </Link>
      </nav>
      <section className="folio-hero">
        <div aria-hidden="true" className="folio-art" />
        {video?.startsWith('/media/') && /\.(mp4|webm)$/.test(video) && (
          <HeroVideo
            sources={{
              poster: '/optics/folio.webp',
              ...(video.endsWith('.mp4') ? { mp4: video } : { webm: video })
            }}
          />
        )}
        <div className="folio-copy">
          <p className="type-label">Private knowledge workspace</p>
          <h1>
            Knowledge
            <br />
            you can <em>trace.</em>
          </h1>
          <p className="hero-deck">
            Turn the documents you trust into answers you can verify. Ask by text or voice, then
            follow the source.
          </p>
          <div className="folio-actions">
            <Link className="acid-link" href="/register">
              Create workspace <span>↗</span>
            </Link>
            <a href="#product">See how it works ↓</a>
          </div>
        </div>
      </section>
      <nav className="chapter-index" aria-label="Product chapters">
        <a href="#product">
          Source library <span>↘</span>
        </a>
        <a href="#retrieval">
          Retrieval <span>↘</span>
        </a>
        <a href="#voice">
          Voice <span>↘</span>
        </a>
      </nav>
      <section className="print-spread" id="product">
        <div>
          <p className="type-label">Source library</p>
          <h2>
            Start with
            <br />
            <em>your material.</em>
          </h2>
          <p>
            Upload documents to a private workspace. Follow extraction, chunking and indexing before
            a source becomes available to your chatbot.
          </p>
        </div>
        <dl className="format-ledger">
          {[
            ['PDF', 'Reports and manuals'],
            ['DOCX', 'Working documents'],
            ['MD', 'Technical notes'],
            ['TXT', 'Plain text']
          ].map(([format, label]) => (
            <div key={format}>
              <dt>{format}</dt>
              <dd>{label}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section className="retrieve-spread" id="retrieval">
        <div className="source-study" aria-hidden="true">
          <div />
          <div />
          <div>
            <i />
            <i />
            <b />
            <b />
            <i />
          </div>
        </div>
        <div>
          <p className="type-label">Retrieval & citations</p>
          <h2>
            Behind every answer,
            <br />
            <em>a source.</em>
          </h2>
          <p>
            Your question selects relevant passages from indexed documents. Open the source
            references alongside the answer to review its context.
          </p>
        </div>
      </section>
      <section className="voice-spread" id="voice">
        <div>
          <p className="type-label">Voice playground</p>
          <h2>
            Ask <em>out loud.</em>
          </h2>
          <p>
            Dictate on a supported device, review your question, and listen to the response. The
            answer and citations remain on screen.
          </p>
        </div>
        <div className="sound-engraving" aria-hidden="true">
          {Array.from({ length: 73 }, (_, i) => (
            <i
              key={i}
              style={{
                height:
                  Math.round(
                    8 +
                      80 *
                        Math.abs(Math.cos(i * 0.34) * Math.sin(i * 1.31)) *
                        Math.sin((i * Math.PI) / 72) ** 0.7
                  ) + '%'
              }}
            />
          ))}
        </div>
      </section>
      <section id="security" className="access-spread">
        <div>
          <p className="type-label">Workspace security</p>
          <h2>Private by design.</h2>
        </div>
        <dl>
          {[
            ['Tenant isolation', 'Retrieval stays within the workspace and chatbot boundaries.'],
            [
              'Provider control',
              'Choose chat and embedding providers separately. Credentials stay encrypted on the server.'
            ],
            ['Team permissions', 'Invite colleagues and control access through workspace roles.']
          ].map(([t, d]) => (
            <div key={t}>
              <dt>{t}</dt>
              <dd>{d}</dd>
            </div>
          ))}
        </dl>
      </section>
      <footer className="folio-footer">
        <h2>
          Open your <em>workspace.</em>
        </h2>
        <Link className="acid-link" href="/register">
          Get started ↗
        </Link>
        <div>
          <Signature />
          <a href="#top">Back to top ↑</a>
        </div>
      </footer>
    </main>
  );
}
