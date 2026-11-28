import Link from 'next/link';

export type FilterInput = Record<string, string | string[] | undefined>;
export function readFilter(input: FilterInput, key: string) {
  const value = input[key];
  return typeof value === 'string' ? value : '';
}

export default function AdminPagination({
  path,
  query,
  hasNext
}: {
  path: string;
  query: URLSearchParams;
  hasNext: boolean;
}) {
  const page = Number(query.get('page') || 1);
  function href(number: number) {
    const next = new URLSearchParams(query);
    next.set('page', String(number));
    return path + '?' + next.toString();
  }
  return (
    <nav aria-label="Result pages" className="actions">
      {page > 1 && <Link href={href(page - 1)}>← Previous</Link>}
      <span>Page {page}</span>
      {hasNext && <Link href={href(page + 1)}>Next →</Link>}
    </nav>
  );
}
