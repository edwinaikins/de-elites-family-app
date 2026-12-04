import React from 'react';
import { PriceTier } from '../types';

interface EventTierFieldsProps {
  tiers: PriceTier[];
  currency: string;
  selectedTierId: string;
  onSelectTier: (tierId: string) => void;
  amount: string;
  onAmountChange: (value: string) => void;
}

// Category picker + custom "minimum contribution" amount input for a
// tiered event (see EliteEvent.priceTiers — e.g. Executives GHS 1000+,
// Guys GHS 500+, Ladies GHS 300+). Shared between the public guest
// checkout form and the member checkout modal so both stay in lockstep;
// the server re-validates the chosen tier + amount regardless of what's
// typed here (see resolveEventPaymentAmount in server.ts).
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
      <div className="flex flex-col gap-1.5">
        <label className="font-sans text-[9px] font-black uppercase tracking-widest text-gray-500">
          Amount{selectedTier ? ` (min. ${currency} ${Number(selectedTier.minAmount || 0).toFixed(2)})` : ''}
        </label>
        <input
          type="number"
          min={selectedTier ? selectedTier.minAmount : 0}
          step="0.01"
          value={amount}
          onChange={(e) => onAmountChange(e.target.value)}
          placeholder={selectedTier ? Number(selectedTier.minAmount || 0).toFixed(2) : '0.00'}
          className="w-full bg-jet-black border border-gray-800 rounded px-3 py-2.5 text-xs text-white focus:outline-none focus:border-luxury-gold"
        />
      </div>
    </div>
  );
}
