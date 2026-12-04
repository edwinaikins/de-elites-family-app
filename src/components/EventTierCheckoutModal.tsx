import React, { useState } from 'react';
import { motion } from 'motion/react';
import { CreditCard, Loader2, AlertCircle, X } from 'lucide-react';
import { EliteEvent } from '../types';
import { EventPaymentProgress } from '../hooks/useEventPayments';
import EventTierFields from './EventTierFields';
import EventAmountField from './EventAmountField';

interface EventTierCheckoutModalProps {
  event: EliteEvent;
  submitting: boolean;
  // This member's payment progress on this event so far (see
  // useEventPayments.progressByEventId) — drives whether this modal shows
  // the full category picker (nothing paid yet, tiered event) or just an
  // amount field toward an already-committed target (flat event, or a
  // tiered one where an earlier installment already locked in a category).
  progress: EventPaymentProgress;
  onClose: () => void;
  onConfirm: (tierId: string | undefined, amount: number) => void;
}

// Lets a logged-in member pay all or part of what an event requires — a
// single flat price, or a tiered "minimum contribution" category — in one
// or more installments. This modal only decides WHAT to charge; the actual
// Paystack checkout + verification happens via useEventPayments.payForEvent
// once onConfirm fires. Used by both the public Events section and the
// Member Portal's own Events tab so the flow looks identical either way.
export default function EventTierCheckoutModal({ event, submitting, progress, onClose, onConfirm }: EventTierCheckoutModalProps) {
  const tiers = event.priceTiers || [];
  const isTiered = tiers.length > 0;
  const currency = event.currency || 'GHS';
  const committed = progress.target !== null;

  const [tierId, setTierId] = useState('');
  const [amount, setAmount] = useState(
    committed && progress.remaining != null ? progress.remaining.toFixed(2) : !isTiered && event.price ? event.price.toFixed(2) : ''
  );
  const [error, setError] = useState('');

  // A flat fee (or an already-committed balance) can't be overpaid past
  // what's left; a fresh tiered pick has no cap — "and above" is the point.
  const capAmount = committed ? progress.remaining : !isTiered ? event.price ?? null : null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    let chosenTierId: string | undefined;
    if (!committed && isTiered) {
      const tier = tiers.find((t) => t.id === tierId);
      if (!tier) {
        setError('Please choose a category.');
        return;
      }
      chosenTierId = tierId;
    }
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      setError('Please enter a valid amount greater than zero.');
      return;
    }
    if (capAmount != null && value > capAmount + 0.01) {
      setError(`You only owe ${currency} ${capAmount.toFixed(2)} for this event.`);
      return;
    }
    setError('');
    onConfirm(chosenTierId, value);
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
        <p className="font-sans text-white text-sm font-bold mb-1 leading-snug">{event.title}</p>
        {committed && (
          <p className="font-mono text-[10px] uppercase tracking-widest text-gray-500 mb-5">
            {progress.tierLabel ? `${progress.tierLabel} — ` : ''}
            {currency} {progress.paid.toFixed(2)} of {progress.target!.toFixed(2)} paid
          </p>
        )}
        {!committed && <div className="mb-5" />}

        <form onSubmit={handleSubmit} className="space-y-3">
          {!committed && isTiered ? (
            <EventTierFields
              tiers={tiers}
              currency={currency}
              selectedTierId={tierId}
              onSelectTier={setTierId}
              amount={amount}
              onAmountChange={setAmount}
            />
          ) : (
            <EventAmountField
              currency={currency}
              amount={amount}
              onAmountChange={setAmount}
              capAmount={capAmount}
              helperText={
                committed && !isTiered
                  ? 'Pay all or part of what\'s left — you can finish paying in installments over time.'
                  : undefined
              }
            />
          )}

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
