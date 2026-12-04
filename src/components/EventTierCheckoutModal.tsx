import React, { useState } from 'react';
import { motion } from 'motion/react';
import { CreditCard, Loader2, AlertCircle, X } from 'lucide-react';
import { EliteEvent } from '../types';
import EventTierFields from './EventTierFields';

interface EventTierCheckoutModalProps {
  event: EliteEvent;
  submitting: boolean;
  onClose: () => void;
  onConfirm: (tierId: string, amount: number) => void;
}

// Category + custom-amount picker shown right before a logged-in member
// pays for a tiered ("minimum contribution") event — see
// EliteEvent.priceTiers. This modal only decides WHAT to charge; the
// actual Paystack checkout + verification happens via
// useEventPayments.payForEvent once onConfirm fires, exactly as it already
// does for a flat-price event. Used by both the public Events section and
// the Member Portal's own Events tab so the flow looks identical either
// way.
export default function EventTierCheckoutModal({ event, submitting, onClose, onConfirm }: EventTierCheckoutModalProps) {
  const tiers = event.priceTiers || [];
  const currency = event.currency || 'GHS';
  const [tierId, setTierId] = useState('');
  const [amount, setAmount] = useState('');
  const [error, setError] = useState('');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const tier = tiers.find((t) => t.id === tierId);
    if (!tier) {
      setError('Please choose a category.');
      return;
    }
    const value = Number(amount);
    if (!Number.isFinite(value) || value < tier.minAmount) {
      setError(`Please enter at least ${currency} ${tier.minAmount.toFixed(2)} for ${tier.label}.`);
      return;
    }
    setError('');
    onConfirm(tierId, value);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/90 backdrop-blur-md" onClick={onClose}>
      <motion.div
        initial={{ opacity: 0, y: 20, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="bg-charcoal-card border border-luxury-gold/40 max-w-sm w-full rounded-lg p-6 relative shadow-[0_20px_50px_rgba(0,0,0,0.95)]"
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute top-3 right-3 text-gray-500 hover:text-white transition-colors cursor-pointer"
        >
          <X className="w-5 h-5" />
        </button>
        <h3 className="font-display text-sm font-black text-luxury-gold uppercase tracking-widest mb-1">
          {event.payButtonText || 'Make Payments'}
        </h3>
        <p className="font-sans text-white text-sm font-bold mb-5 leading-snug">{event.title}</p>

        <form onSubmit={handleSubmit} className="space-y-3">
          <EventTierFields
            tiers={tiers}
            currency={currency}
            selectedTierId={tierId}
            onSelectTier={setTierId}
            amount={amount}
            onAmountChange={setAmount}
          />

          {error && (
            <div className="flex items-center gap-1.5 text-[10px] text-red-500 bg-red-500/10 border border-red-500/20 p-2 rounded">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-3 rounded bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase transition-all duration-300 shadow-[0_4px_15px_rgba(212,175,55,0.2)] hover:shadow-[0_0_25px_rgba(212,175,55,0.4)] cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60"
          >
            {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <CreditCard className="w-4 h-4" />}
            Continue to Payment
          </button>
        </form>
      </motion.div>
    </div>
  );
}
