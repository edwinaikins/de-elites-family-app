import { useState, useEffect, useCallback, useMemo } from 'react';
import { useMemberAuth } from '../context/MemberAuthContext';
import { fetchMyEventPayments, initializeEventPayment, verifyPayment } from '../lib/memberClient';
import { payWithPaystack } from '../lib/paystack';
import { EliteEvent, EventPayment } from '../types';

export interface EventPaymentProgress {
  paid: number;
  // Null until there's enough information to know what's owed: always
  // known upfront for a flat-price event (it's just event.price), but for
  // a tiered ("minimum contribution") event it stays null until the
  // member's first successful payment locks in a category — see
  // computeEventProgress below and the matching server-side
  // getEventPaymentProgress in server.ts.
  target: number | null;
  remaining: number | null;
  tierLabel: string | null;
  fullyPaid: boolean;
}

// Works out how much of `event`'s required total this member has paid so
// far, purely from their own event_payments rows (which may now span
// several installments instead of one single payment) — mirrors the
// server's getEventPaymentProgress logic so the UI can show "Registered"
// only once fully paid, and a running balance otherwise.
function computeEventProgress(event: EliteEvent, payments: EventPayment[]): EventPaymentProgress {
  const rows = payments.filter((p) => p.eventId === event.id);
  const successRows = rows
    .filter((p) => p.status === 'success')
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  const paid = successRows.reduce((sum, p) => sum + p.amount, 0);

  const isTiered = !!(event.priceTiers && event.priceTiers.length > 0);
  const committed = successRows.find((p) => p.targetAmount != null);

  let target: number | null = null;
  let tierLabel: string | null = null;
  if (committed) {
    target = committed.targetAmount!;
    tierLabel = committed.tierLabel || null;
  } else if (!isTiered) {
    // Flat-price event (or a legacy successful row from before
    // targetAmount existed) — the target is always just the event's price.
    target = event.price && event.price > 0 ? event.price : null;
  }
  // else: tiered event with no committed (targetAmount-bearing) success yet
  // — target stays null until a payment locks in a category.

  const remaining = target !== null ? Math.max(target - paid, 0) : null;
  const fullyPaid = target !== null && remaining !== null && remaining <= 0.01;

  return { paid, target, remaining, tierLabel, fullyPaid };
}

// Shared "pay & register for an upcoming event" logic — used by the public
// Events section and the Member Portal's own Events tab so both surfaces
// stay in lockstep instead of maintaining two copies of the Paystack flow.
// `events` is the current CMS event list, needed to compute each event's
// required total (flat price or tier minimums) for the progress map below.
export function useEventPayments(events: EliteEvent[]) {
  const { member, token, openPortal } = useMemberAuth();

  const [payments, setPayments] = useState<EventPayment[]>([]);
  const [payingId, setPayingId] = useState<string | null>(null);
  const [errorById, setErrorById] = useState<Record<string, string>>({});

  const refreshPaidEvents = useCallback(() => {
    if (!token) {
      setPayments([]);
      return;
    }
    fetchMyEventPayments(token)
      .then(setPayments)
      .catch(() => {});
  }, [token]);

  useEffect(() => {
    refreshPaidEvents();
  }, [refreshPaidEvents]);

  const progressByEventId = useMemo(() => {
    const map: Record<string, EventPaymentProgress> = {};
    for (const event of events) {
      map[event.id] = computeEventProgress(event, payments);
    }
    return map;
  }, [events, payments]);

  const paidEventIds = useMemo(() => {
    const set = new Set<string>();
    for (const event of events) {
      if (progressByEventId[event.id]?.fullyPaid) set.add(event.id);
    }
    return set;
  }, [events, progressByEventId]);

  const payForEvent = useCallback(
    async (eventId: string, options?: { tierId?: string; amount?: number }) => {
      if (!member || !token) {
        openPortal();
        return;
      }
      setErrorById((prev) => ({ ...prev, [eventId]: '' }));
      setPayingId(eventId);
      try {
        const init = await initializeEventPayment(token, eventId, options?.tierId, options?.amount);
        const { reference, channel } = await payWithPaystack({
          publicKey: init.publicKey,
          email: init.email,
          amount: init.amount,
          currency: init.currency,
          reference: init.reference,
          metadata: { type: 'event', eventId },
          mock: init.mock,
        });
        await verifyPayment(token, reference, channel);
        refreshPaidEvents();
      } catch (err: any) {
        setErrorById((prev) => ({ ...prev, [eventId]: err.message || 'Payment could not be completed.' }));
      } finally {
        setPayingId(null);
      }
    },
    [member, token, openPortal, refreshPaidEvents]
  );

  return { paidEventIds, progressByEventId, payingId, errorById, payForEvent, refreshPaidEvents };
}
