'use client';
import { useState } from 'react';
export default function CustomerReference({ value }: { value: string }) {
  const [result, setResult] = useState('');
  return (
    <div>
      <label>
        Customer ID
        <input readOnly value={value} onFocus={(e) => e.currentTarget.select()} />
      </label>
      <button
        type="button"
        className="secondary"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setResult('Customer ID copied.');
          } catch {
            setResult('Select and copy the Customer ID above.');
          }
        }}
      >
        Copy ID
      </button>
      <span role="status">{result}</span>
    </div>
  );
}
