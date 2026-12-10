const paths: Record<string, string> = {
  overview: 'M3 3h7v7H3z M14 3h7v4h-7z M14 11h7v10h-7z M3 14h7v7H3z',
  workspace: 'M3 7h7l2-3h8v15H3z',
  chatbots: 'M4 5h16v12h-9l-5 4v-4H4z M8 10h2m4 0h2',
  'knowledge-base': 'M4 5l7-2v16l-7 2z M13 3l7 2v16l-7-2z',
  memory: 'M4 5h16v14H4z M8 9h8m-8 4h5m-9-7V4m14 2V4m-14 16v-2m14 2v-2',
  playground: 'M4 12h3l2-7 4 14 2-9 2 2h3',
  providers: 'M8 3v5m8-5v5 M5 8h14v2a7 7 0 0 1-14 0z M12 17v4',
  conversations: 'M3 4h15v11H8l-4 3v-3H3z M19 9h2v12l-5-3h-5',
  leads: 'M14 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M3 20v-2a7 7 0 0 1 12-5 M18 13v7m-3-3h6',
  handoffs: 'M3 7h15m-4-4 4 4-4 4 M21 17H6m4-4-4 4 4 4',
  team: 'M14 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M3 20a7 7 0 0 1 14 0 M17 5a4 4 0 0 1 0 7m2 3a6 6 0 0 1 3 5',
  billing: 'M5 3h14v18l-3-2-4 2-4-2-3 2z M8 8h8m-8 4h6',
  clients: 'M3 21V6h10v15m0-12h7v12 M6 9h3m-3 4h3m7 0h2 M2 21h20',
  audit: 'M5 4h14v16H5z M8 8h8m-8 4h8m-8 4h4',
  logout: 'M9 4H4v16h5m-1-8h13m-5-5 5 5-5 5'
};
export function Glyph({ name }: { name: string }) {
  return (
    <svg
      className="glyph"
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name] ?? paths.overview} />
    </svg>
  );
}
