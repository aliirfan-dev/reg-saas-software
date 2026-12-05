import Link from 'next/link';
import { Instrument } from './optics/instrument';
import './optics/landing.css';

export const metadata = {
  title: 'RAG+ | Answers grounded in your knowledge',
  description:
    'Build a private AI workspace for your documents, grounded answers and voice conversations.'
};

const chapters = [
  {
    id: 'sources',
    title: 'Give your documents a voice.',
    text: 'Bring PDFs, Word documents, Markdown and text into a private knowledge base. Follow each source from upload through indexing.'
  },
  {
    id: 'retrieval',
    title: 'Follow the answer back.',
    text: 'Ask a question. Your chatbot retrieves relevant passages and returns source references so your team can check the answer in context.'
  },
  {
    id: 'voice',
    title: 'Ask it out loud.',
    text: 'Dictate a question and listen to the answer in a supported browser. Text and citations stay in the conversation for review.'
  }
];

export default function Page() {
  return (
    <main className="launch" id="top">
      <a className="launch-skip" href="#product">
        Skip to product
      </a>
      <nav className="launch-nav" aria-label="Main navigation">
        <a className="wordmark" href="#top" aria-label="RAG+ home">
          RAG<span>+</span>
        </a>
        <div className="chapter-links">
          <a href="#product">Product</a>
          <a href="#voice">Voice</a>
          <a href="#security">Security</a>
        </div>
        <Link className="login-link" href="/login">
          Sign in <span aria-hidden="true">↗</span>
        </Link>
      </nav>
      <div className="instrument-story">
        <Instrument />
        <section className="intro">
          <div className="scope">
            <span /> Knowledge intelligence
          </div>
          <h1>
            Knowledge,
            <br />
            <em>in focus.</em>
          </h1>
          <p>
            Turn your private documents into AI conversations. Ask by text or voice, and trace each
            answer to its source.
          </p>
          <div className="launch-actions">
            <Link className="launch-cta" href="/register">
              Create workspace <span aria-hidden="true">↗</span>
            </Link>
            <a className="explore" href="#product">
              Explore the system <span aria-hidden="true">↓</span>
            </a>
          </div>
        </section>
        <div className="chapter-list" id="product">
          {chapters.map((chapter, index) => (
            <section id={chapter.id} key={chapter.id} className="optical-chapter">
              <p className="scope">
                <span />
                {['Source ingestion', 'Context retrieval', 'Voice interaction'][index]}
              </p>
              <h2>{chapter.title}</h2>
              <p>{chapter.text}</p>
            </section>
          ))}
        </div>
      </div>
      <section className="trust-panel" id="security">
        <p className="scope">
          <span /> Workspace security
        </p>
        <h2>
          Your knowledge stays
          <br />
          in your hands.
        </h2>
        <dl>
          <div>
            <dt>Tenant isolation</dt>
            <dd>
              Workspace and chatbot boundaries restrict which documents a conversation can retrieve.
            </dd>
          </div>
          <div>
            <dt>Provider control</dt>
            <dd>
              Configure chat and embedding providers independently. Credentials are encrypted on the
              server.
            </dd>
          </div>
          <div>
            <dt>Team access</dt>
            <dd>Invite colleagues and manage the roles that govern access to your workspace.</dd>
          </div>
        </dl>
      </section>
      <section className="launch-end">
        <div>
          <h2>
            Bring your knowledge
            <br />
            into focus.
          </h2>
          <p>Manage your plan, usage and invoices inside your workspace.</p>
        </div>
        <Link className="launch-cta" href="/register">
          Create workspace <span aria-hidden="true">↗</span>
        </Link>
      </section>
      <footer className="launch-foot">
        <a className="wordmark" href="#top">
          RAG<span>+</span>
        </a>
        <a href="#top">Back to top ↑</a>
      </footer>
    </main>
  );
}
