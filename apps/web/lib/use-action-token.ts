'use client';
import { useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';

export function useActionToken() {
  const legacy = useSearchParams().get('token') ?? '';
  const [fragment, setFragment] = useState('');
  useEffect(() => {
    setFragment(new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '');
  }, []);
  return fragment || legacy;
}
