import React from 'react';

interface EventAmountFieldProps {
  currency: string;
  amount: string;
  onAmountChange: (value: string) => void;
  // Informational only — shown as "up to <capAmount>" in the label for a
  // flat-fee balance (a ticket price or what's left of one), where an
  // installment can't exceed what's still owed. Omit for a tiered
  // "minimum contribution" payment, which has no upper bound.
  capAmount?: number | null;
  helperText?: string;
}

// A bare amount input, reused everywhere an event payment needs one: a
// fresh tiered checkout (via EventTierFields), a flat-price checkout, and
// an installment toward either. Payments can now be partial, so there's no
// hard floor here beyond "more than zero" — the server is the actual
// source of truth for what's allowed (see resolveEventPaymentAmount in
// server.ts).
export default function EventAmountField({ currency, amount, onAmountChange, capAmount, helperText }: EventAmountFieldProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <label className="font-sans text-[9px] font-black uppercase tracking-widest text-gray-500">
        Amount ({currency}){capAmount != null ? ` — up to ${capAmount.toFixed(2)}` : ''}
      </label>
      <input
        type="number"
        min={0.01}
        step="0.01"
        value={amount}
        onChange={(e) => onAmountChange(e.target.value)}
        placeholder="0.00"
        className="w-full bg-jet-black border border-gray-800 rounded px-3 py-2.5 text-xs text-white focus:outline-none focus:border-luxury-gold"
      />
      {helperText && <p className="text-[9px] text-gray-500 leading-relaxed">{helperText}</p>}
    </div>
  );
}
