import { TriangleAlert } from 'lucide-react';

/**
 * What a provider says a person should know before signing an account in here (`accountCopy.caution`).
 * The words are the provider's: this draws them, and draws nothing for a provider that has none.
 */
export function AccountCaution({ text, className = '' }: { text?: string | null | undefined; className?: string }) {
  if (!text?.trim()) return null;
  return (
    <div role="note" className={`alert alert-warning items-start text-xs py-2.5 font-sans ${className}`}>
      <TriangleAlert className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
      <span>{text}</span>
    </div>
  );
}
