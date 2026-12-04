import React from 'react';
import { PriceTier } from '../types';
import EventAmountField from './EventAmountField';

interface EventTierFieldsProps {
  tiers: PriceTier[];
  currency: string;
  selectedTierId: string;
  onSelectTier: (tierId: string) => void;
  amount: string;
  onAmountChange: (value: string) => void;
}

// Category picker + amount input for a FRESH tiered event checkout (see
// EliteEvent.priceTiers — e.g. Executives GHS 1000+, Guys GHS 500+, Ladies
// GHS 300+), before the payer has any committed category yet. The amount
// has no hard floor here — payments can be made in installments, so any
// amount toward the chosen tier's minimum is accepted; the minimum is
// shown only as guidance. Shared between the public guest checkout form
// and the member checkout modal so both stay in lockstep; the server
// re-validates regardless (see resolveEventPaymentAmount in server.ts).
export default function EventTierFields({
  tiers,
  currency,
  selectedTierId,
  onSelectTier,
  amount,
  onAmountChange,
}: EventTierFieldsProps) {
  const selectedTier = tiers.find((t) => t.id === selectedTierId);

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-1.5">
        <label className="font-sans text-[9px] font-black uppercase tracking-widest text-gray-500">
          Category
        </label>
        <select
          value={selectedTierId}
          onChange={(e) => onSelectTier(e.target.value)}
          className="w-full bg-jet-black border border-gray-800 rounded px-3 py-2.5 text-xs text-white focus:outline-none focus:border-luxury-gold cursor-pointer"
        >
          <option value="" disabled>
            Select a category…
          </option>
          {tiers.map((tier) => (
            <option key={tier.id} value={tier.id}>
              {tier.label} — {currency} {Number(tier.minAmount || 0).toFixed(2)}+
            </option>
          ))}
        </select>
      </div>
      <EventAmountField
        currency={currency}
        amount={amount}
        onAmountChange={onAmountChange}
        helperText={
          selectedTier
            ? `Pay any amount toward the ${currency} ${Number(selectedTier.minAmount || 0).toFixed(2)} minimum for ${selectedTier.label} — in full now, or in installments over time.`
            : undefined
        }
      />
    </div>
  );
}
