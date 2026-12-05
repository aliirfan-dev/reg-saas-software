'use client';
export default function WorkspaceError({ reset }: { reset: () => void }) {
  return (
    <main className="state">
      <h1>Couldn’t load this page</h1>
      <p role="alert">Check your connection and try again.</p>
      <button onClick={reset}>Try again</button>
    </main>
  );
}
