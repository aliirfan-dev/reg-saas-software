export default function Loading() {
  return (
    <main className="page" aria-busy="true">
      <p role="status">Loading workspace…</p>
      <div className="skeleton" aria-hidden="true" />
      <div className="skeleton short" aria-hidden="true" />
    </main>
  );
}
