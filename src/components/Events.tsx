import React, { useState, useEffect } from 'react';
import { motion } from 'motion/react';
import {
  Calendar, MapPin, Clock, Crown, Tag, CreditCard, CheckCircle2, AlertCircle, Loader2,
  Images, ChevronLeft, ChevronRight, PlayCircle, X, User, Mail, Phone,
} from 'lucide-react';
import { useCms } from '../context/CmsContext';
import { useMemberAuth } from '../context/MemberAuthContext';
import { useEventPayments } from '../hooks/useEventPayments';
import { useEventRsvp } from '../hooks/useEventRsvp';
import { usePaymentsConfig } from '../hooks/usePaymentsConfig';
import { EliteEvent, EventRsvpResponse } from '../types';
import { consumeDeepLinkId } from '../lib/share';
import { initializeGuestEventPayment, verifyGuestEventPayment, fetchGuestEventProgress, GuestEventProgress } from '../lib/cmsClient';
import { fetchEventTicket } from '../lib/memberClient';
import { payWithPaystack } from '../lib/paystack';
import ShareButton from './ShareButton';
import EventTierFields from './EventTierFields';
import EventAmountField from './EventAmountField';
import EventTierCheckoutModal from './EventTierCheckoutModal';
import EventTicketModal, { TicketData } from './EventTicketModal';

const RSVP_LABEL: Record<EventRsvpResponse, string> = { yes: 'Yes, Attending', no: 'Not Attending', maybe: 'Maybe' };

// An event requires payment either via a single flat `price`, or via
// `priceTiers` — category-based minimum-contribution pricing (see
// EliteEvent.priceTiers). Either way it's a "paid" event, not a free/RSVP
// one.
const eventIsPaid = (event: EliteEvent) => (event.price && event.price > 0) || !!(event.priceTiers && event.priceTiers.length > 0);

// For a tiered event's button label / guest-form subtitle, show the lowest
// tier's minimum as a "From <currency> <amount>" figure — there's no single
// fixed price to display otherwise.
const eventDisplayAmount = (event: EliteEvent): number | null => {
  if (event.priceTiers && event.priceTiers.length > 0) {
    return Math.min(...event.priceTiers.map((t) => Number(t.minAmount) || 0));
  }
  return event.price && event.price > 0 ? event.price : null;
};

export default function Events() {
  const { events } = useCms();
  const { member, token, openPortal } = useMemberAuth();
  const { paidEventIds, progressByEventId, payingId, errorById, payForEvent } = useEventPayments(events);
  const { rsvpByEventId, submittingId: rsvpSubmittingId, errorById: rsvpErrorById, rsvpForEvent } = useEventRsvp();
  const { mock: mockPayments } = usePaymentsConfig();
  const [galleryEvent, setGalleryEvent] = useState<EliteEvent | null>(null);
  const [activeMediaIndex, setActiveMediaIndex] = useState(0);
  const [rsvpPopupEvent, setRsvpPopupEvent] = useState<EliteEvent | null>(null);

  // Guest (non-member) ticket checkout — lets anyone pay for a priced event
  // without a member account. Separate, lightweight state from the
  // member-only useEventPayments hook above: there's no login/session to
  // track a guest's paid status across a page reload, so a successful guest
  // payment just shows a one-time confirmation message instead of a
  // persistent "Registered" badge.
  const [guestCheckoutEvent, setGuestCheckoutEvent] = useState<EliteEvent | null>(null);
  const [guestName, setGuestName] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [guestPhone, setGuestPhone] = useState('');
  const [guestTierId, setGuestTierId] = useState('');
  const [guestAmount, setGuestAmount] = useState('');
  const [guestSubmitting, setGuestSubmitting] = useState(false);
  const [guestError, setGuestError] = useState('');
  const [guestSuccessEventId, setGuestSuccessEventId] = useState<string | null>(null);
  // A guest can pay in installments too — once they type an email that's
  // already made a payment toward this event, this holds what they've paid
  // so far / what's left, so the form can lock in their category and
  // prefill the remaining amount instead of starting them over.
  const [guestProgress, setGuestProgress] = useState<GuestEventProgress | null>(null);

  // Logged-in member checkout for a paid event (flat price or tiered) —
  // collects the amount (and category, for a fresh tiered event) via
  // EventTierCheckoutModal, then hands off to the same payForEvent/Paystack
  // flow either way.
  const [memberTierEvent, setMemberTierEvent] = useState<EliteEvent | null>(null);

  // QR check-in ticket (see EliteEvent.checkInEnabled) — one shared modal
  // for both the member and guest flows below, fed from whichever one
  // fetched it.
  const [viewingTicket, setViewingTicket] = useState<TicketData | null>(null);
  const [ticketLoadingId, setTicketLoadingId] = useState<string | null>(null);
  const [ticketErrorById, setTicketErrorById] = useState<Record<string, string>>({});

  const handleViewMemberTicket = async (event: EliteEvent) => {
    if (!token) return;
    setTicketLoadingId(event.id);
    setTicketErrorById((prev) => ({ ...prev, [event.id]: '' }));
    try {
      const ticket = await fetchEventTicket(token, event.id);
      setViewingTicket({
        token: ticket.token,
        name: ticket.name,
        eventTitle: ticket.eventTitle,
        tierLabel: ticket.tierLabel,
        paid: ticket.paid,
        target: ticket.target,
        currency: event.currency,
      });
    } catch (err: any) {
      setTicketErrorById((prev) => ({ ...prev, [event.id]: err.message || 'Failed to load your ticket.' }));
    } finally {
      setTicketLoadingId(null);
    }
  };

  const openGuestCheckout = (event: EliteEvent) => {
    setGuestCheckoutEvent(event);
    // A flat-price event's full amount is known upfront — prefill it so the
    // field isn't just blank; a tiered event waits for a category pick (or
    // an email lookup) to know what to suggest.
    if (!event.priceTiers || event.priceTiers.length === 0) {
      setGuestAmount((event.price || 0).toFixed(2));
    }
  };

  const closeGuestCheckout = () => {
    setGuestCheckoutEvent(null);
    setGuestName('');
    setGuestEmail('');
    setGuestPhone('');
    setGuestTierId('');
    setGuestAmount('');
    setGuestError('');
    setGuestProgress(null);
  };

  // Looks up what this email has already paid toward the open guest
  // checkout's event, once they've typed a plausible address — lets a
  // returning installment payer see their remaining balance instead of
  // guessing. Silently does nothing on an invalid/empty email or a lookup
  // failure; this is a convenience, not a required step.
  const handleGuestEmailBlur = async () => {
    const event = guestCheckoutEvent;
    const email = guestEmail.trim();
    if (!event || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
    try {
      const prog = await fetchGuestEventProgress(event.id, email);
      setGuestProgress(prog);
      if (prog.target !== null && !prog.fullyPaid) {
        if (prog.tierLabel) {
          const tier = (event.priceTiers || []).find((t) => t.label === prog.tierLabel);
          if (tier) setGuestTierId(tier.id);
        }
        if (prog.remaining != null) setGuestAmount(prog.remaining.toFixed(2));
      }
    } catch {
      // No record for this email yet, or the lookup failed — just proceed
      // as a fresh checkout.
    }
  };

  const handleGuestPay = async (e: React.FormEvent) => {
    e.preventDefault();
    const event = guestCheckoutEvent;
    if (!event) return;
    setGuestError('');
    if (guestName.trim().length < 2) {
      setGuestError('Please enter your full name.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail.trim())) {
      setGuestError('Please enter a valid email address.');
      return;
    }
    if (!guestPhone.trim()) {
      setGuestError('Please enter your phone number.');
      return;
    }
    const tiers = event.priceTiers || [];
    // Committed = this email already has a successful payment that locked
    // in a target (and, for a tiered event, a category) — see
    // fetchGuestEventProgress. A fresh tiered checkout still needs a
    // category picked; a flat event or an already-committed one just needs
    // an amount.
    const committed = !!(guestProgress && guestProgress.target !== null);
    let chosenTierId: string | undefined;
    if (!committed && tiers.length > 0) {
      const tier = tiers.find((t) => t.id === guestTierId);
      if (!tier) {
        setGuestError('Please choose a category.');
        return;
      }
      chosenTierId = guestTierId;
    }
    const amountValue = Number(guestAmount);
    if (!Number.isFinite(amountValue) || amountValue <= 0) {
      setGuestError('Please enter a valid amount greater than zero.');
      return;
    }
    // A flat ticket price (or an already-committed balance, tiered or not)
    // can't be overpaid past what's left; a fresh tiered pick has no cap.
    const capAmount = committed ? guestProgress!.remaining : tiers.length === 0 ? event.price ?? null : null;
    if (capAmount != null && amountValue > capAmount + 0.01) {
      setGuestError(`You only owe ${event.currency || 'GHS'} ${capAmount.toFixed(2)} for this event.`);
      return;
    }
    setGuestSubmitting(true);
    try {
      const init = await initializeGuestEventPayment({
        eventId: event.id,
        fullName: guestName.trim(),
        email: guestEmail.trim(),
        phone: guestPhone.trim(),
        ...(chosenTierId ? { tierId: chosenTierId } : {}),
        amount: amountValue,
      });
      const { reference, channel } = await payWithPaystack({
        publicKey: init.publicKey,
        email: init.email,
        amount: init.amount,
        currency: init.currency,
        reference: init.reference,
        metadata: { type: 'event-guest', eventId: event.id },
        mock: init.mock,
      });
      await verifyGuestEventPayment(reference, channel);
      const paidEmail = guestEmail.trim();
      closeGuestCheckout();
      setGuestSuccessEventId(event.id);
      setTimeout(() => setGuestSuccessEventId(null), 6000);
      // If this payment finished the event off and check-in is on, pull the
      // ticket up right away instead of making them re-enter their email —
      // failing silently here just means they see the plain success banner
      // and can still fetch it later from "Already Paid In Full".
      try {
        const prog = await fetchGuestEventProgress(event.id, paidEmail);
        if (prog.ticketToken) {
          setViewingTicket({
            token: prog.ticketToken,
            name: prog.name || 'Guest',
            eventTitle: prog.eventTitle || event.title,
            tierLabel: prog.tierLabel,
            paid: prog.paid,
            target: prog.target,
            currency: prog.currency || event.currency,
          });
        }
      } catch {
        // Non-critical — see comment above.
      }
    } catch (err: any) {
      setGuestError(err.message || 'Payment could not be completed.');
    } finally {
      setGuestSubmitting(false);
    }
  };

  // A shared event link (see ShareButton below) looks like
  // ".../events/<id>" — there's no per-event detail modal to open (the
  // card itself on this grid is the full content), so landing on one of
  // these just scrolls that card into view and gives it a brief highlight
  // so it's obvious which one was linked.
  const [highlightedEventId, setHighlightedEventId] = useState<string | null>(null);

  useEffect(() => {
    if (!events || events.length === 0) return;
    const id = consumeDeepLinkId('/events');
    if (!id) return;
    const match = events.find((ev) => ev.id === id);
    if (!match) return;
    setHighlightedEventId(id);
    // Give the card a render tick to exist in the DOM before scrolling.
    requestAnimationFrame(() => {
      document.getElementById(`event-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    const timeout = setTimeout(() => setHighlightedEventId(null), 4000);
    return () => clearTimeout(timeout);
  }, [events]);

  // A payment deep link (".../pay/<id>", generated by the CMS's per-event
  // "Payment Link" button) scrolls to and highlights that event just like a
  // normal share link above, but also opens the payment flow directly —
  // logged-in members land straight on their checkout modal, everyone else
  // gets the guest checkout form — so following a link shared for an event
  // like Sunset Jams lands right on the payment form instead of making the
  // person hunt for "Buy Ticket" themselves.
  useEffect(() => {
    if (!events || events.length === 0) return;
    const id = consumeDeepLinkId('/pay');
    if (!id) return;
    const match = events.find((ev) => ev.id === id);
    if (!match) return;
    setHighlightedEventId(id);
    requestAnimationFrame(() => {
      document.getElementById(`event-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    if (eventIsPaid(match)) {
      if (member) {
        setMemberTierEvent(match);
      } else {
        openGuestCheckout(match);
      }
    }
    const timeout = setTimeout(() => setHighlightedEventId(null), 4000);
    return () => clearTimeout(timeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, member]);

  // Stagger animation container
  const containerVariants = {
    hidden: { opacity: 0 },
    visible: {
      opacity: 1,
      transition: {
        staggerChildren: 0.15,
      },
    },
  };

  const cardVariants = {
    hidden: { y: 30, opacity: 0 },
    visible: {
      y: 0,
      opacity: 1,
      transition: {
        type: 'spring',
        stiffness: 100,
        damping: 15,
      },
    },
  };

  return (
    <section id="events" className="py-24 relative overflow-hidden bg-gradient-to-b from-[#050505] to-[#0b0b0b] border-y border-gray-900">
      {/* Background ambient lighting accents */}
      <div className="absolute top-1/4 left-1/4 -translate-x-1/2 -translate-y-1/2 w-96 h-96 bg-luxury-gold/5 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute bottom-1/4 right-1/4 translate-x-1/2 translate-y-1/2 w-96 h-96 bg-luxury-gold/5 rounded-full blur-3xl pointer-events-none" />

      <div className="max-w-7xl mx-auto px-6 relative z-10">
        
        {/* Section Header */}
        <div className="text-center max-w-2xl mx-auto mb-16">
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.6 }}
            className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-luxury-gold/10 border border-luxury-gold/20 text-luxury-gold text-[10px] font-mono tracking-widest uppercase mb-4"
          >
            <Crown className="w-3.5 h-3.5 animate-pulse" />
            <span>Sovereign Assemblies</span>
          </motion.div>

          {mockPayments && (
            <div className="mb-2">
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-yellow-500/10 border border-yellow-500/30 text-yellow-400 text-[9px] font-mono font-bold uppercase tracking-wider">
                Test Mode — payments are simulated
              </span>
            </div>
          )}

          <motion.h2
            initial={{ opacity: 0, y: 15 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.6, delay: 0.1 }}
            className="font-display text-3xl md:text-5xl font-black uppercase tracking-tight text-white mb-4"
          >
            UPCOMING <span className="text-transparent bg-clip-text bg-gradient-to-r from-luxury-gold to-luxury-gold-dark">EVENTS</span>
          </motion.h2>

          <motion.p
            initial={{ opacity: 0, y: 15 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.6, delay: 0.2 }}
            className="font-sans text-gray-400 text-sm md:text-base leading-relaxed"
          >
            Join the De Elites Family across our premium activations, global leadership summits, high-energy music festivals, and community-building blueprints.
          </motion.p>
        </div>

        {/* Dynamic Grid */}
        {events && events.length > 0 ? (
          <motion.div
            variants={containerVariants}
            initial="hidden"
            whileInView="visible"
            viewport={{ once: true, margin: '-100px' }}
            className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8"
          >
            {events.map((event) => (
              <motion.div
                key={event.id}
                id={`event-${event.id}`}
                variants={cardVariants}
                className={`group bg-charcoal-card border rounded-xl overflow-hidden transition-all duration-300 flex flex-col justify-between shadow-[0_10px_30px_rgba(0,0,0,0.6)] hover:shadow-[0_15px_40px_rgba(212,175,55,0.08)] ${
                  highlightedEventId === event.id
                    ? 'border-luxury-gold shadow-[0_0_0_3px_rgba(212,175,55,0.25)]'
                    : 'border-gray-900 hover:border-luxury-gold/30'
                }`}
              >
                <div>
                  {/* Event Banner Image with Category Badge + Share */}
                  <div className="h-52 relative overflow-hidden bg-black/60">
                    <img
                      src={event.image || 'https://images.unsplash.com/photo-1511578314322-379afb476865?auto=format&fit=crop&q=80&w=800&h=500'}
                      alt={event.title}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500 opacity-80 group-hover:opacity-95"
                    />
                    <div className="absolute inset-0 bg-gradient-to-t from-[#0d0d0d] via-transparent to-transparent" />

                    {/* Category Badge */}
                    <div className="absolute top-4 left-4">
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-black/90 border border-luxury-gold/30 text-luxury-gold text-[9px] font-mono font-bold uppercase tracking-wider backdrop-blur-sm">
                        <Tag className="w-3 h-3" />
                        {event.category}
                      </span>
                    </div>

                    <div className="absolute top-4 right-4">
                      <ShareButton
                        title={event.title}
                        text={`${event.date} • ${event.location}`}
                        path={`/events/${event.id}`}
                      />
                    </div>
                  </div>

                  {/* Info details */}
                  <div className="p-6 space-y-4">
                    <h3 className="font-display text-xl font-black text-white uppercase tracking-wide group-hover:text-luxury-gold transition-colors leading-tight line-clamp-2">
                      {event.title}
                    </h3>

                    <p className="font-sans text-gray-400 text-xs leading-relaxed line-clamp-3">
                      {event.description}
                    </p>

                    {/* Metadata indicators */}
                    <div className="pt-4 border-t border-gray-900/60 space-y-2.5 text-xs text-gray-400 font-mono">
                      <div className="flex items-center gap-2">
                        <Calendar className="w-4 h-4 text-luxury-gold/80 shrink-0" />
                        <span>{event.date}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Clock className="w-4 h-4 text-luxury-gold/80 shrink-0" />
                        <span>{event.time}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <MapPin className="w-4 h-4 text-luxury-gold/80 shrink-0" />
                        <span className="truncate" title={event.location}>{event.location}</span>
                      </div>
                    </div>

                    {event.media && event.media.length > 0 && (
                      <button
                        type="button"
                        onClick={() => { setGalleryEvent(event); setActiveMediaIndex(0); }}
                        className="w-full flex items-center justify-center gap-2 py-2.5 rounded border border-gray-800 hover:border-luxury-gold/50 text-gray-400 hover:text-luxury-gold text-[10px] font-sans font-black uppercase tracking-widest transition-colors cursor-pointer"
                      >
                        <Images className="w-3.5 h-3.5" />
                        View Gallery ({event.media.length})
                      </button>
                    )}
                  </div>
                </div>

                {/* Registration / Payment */}
                <div className="px-6 pb-6 space-y-2">
                  {errorById[event.id] && (
                    <div className="flex items-center gap-1.5 text-[10px] text-red-500 bg-red-500/10 border border-red-500/20 p-2 rounded">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>{errorById[event.id]}</span>
                    </div>
                  )}
                  {rsvpErrorById[event.id] && (
                    <div className="flex items-center gap-1.5 text-[10px] text-red-500 bg-red-500/10 border border-red-500/20 p-2 rounded">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>{rsvpErrorById[event.id]}</span>
                    </div>
                  )}

                  {eventIsPaid(event) ? (
                    guestSuccessEventId === event.id ? (
                      <div className="w-full py-3 rounded bg-green-950/20 border border-green-900/40 text-green-400 font-sans font-black tracking-widest text-xs uppercase flex items-center justify-center gap-2">
                        <CheckCircle2 className="w-4 h-4" />
                        Payment Successful
                      </div>
                    ) : paidEventIds.has(event.id) ? (
                      <div className="space-y-1.5">
                        <div className="w-full py-3 rounded bg-green-950/20 border border-green-900/40 text-green-400 font-sans font-black tracking-widest text-xs uppercase flex items-center justify-center gap-2">
                          <CheckCircle2 className="w-4 h-4" />
                          Registered
                        </div>
                        {event.checkInEnabled && (
                          <button
                            type="button"
                            onClick={() => handleViewMemberTicket(event)}
                            disabled={ticketLoadingId === event.id}
                            className="w-full py-2.5 rounded border border-luxury-gold/30 hover:border-luxury-gold/60 text-luxury-gold font-sans font-black tracking-widest text-[10px] uppercase transition-colors cursor-pointer flex items-center justify-center gap-1.5 disabled:opacity-60"
                          >
                            {ticketLoadingId === event.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                            View Ticket
                          </button>
                        )}
                        {ticketErrorById[event.id] && (
                          <p className="text-[9px] text-red-500 text-center">{ticketErrorById[event.id]}</p>
                        )}
                      </div>
                    ) : member ? (
                      <div className="space-y-1.5">
                        {progressByEventId[event.id]?.paid > 0 && (
                          <p className="font-mono text-[9px] uppercase tracking-widest text-gray-500">
                            {event.currency || 'GHS'} {progressByEventId[event.id].paid.toFixed(2)}
                            {progressByEventId[event.id].target != null ? ` of ${progressByEventId[event.id].target!.toFixed(2)} paid` : ' paid'}
                          </p>
                        )}
                        <button
                          onClick={() => setMemberTierEvent(event)}
                          disabled={payingId === event.id}
                          className="w-full py-3 rounded bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase transition-all duration-300 shadow-[0_4px_15px_rgba(212,175,55,0.2)] hover:shadow-[0_0_25px_rgba(212,175,55,0.4)] cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60"
                        >
                          {payingId === event.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <CreditCard className="w-4 h-4" />}
                          {progressByEventId[event.id]?.paid > 0
                            ? `Pay Remaining — ${event.currency || 'GHS'} ${(progressByEventId[event.id].remaining ?? 0).toFixed(2)}`
                            : `${event.payButtonText || 'Make Payments'} — ${event.priceTiers && event.priceTiers.length > 0 ? 'From ' : ''}${event.currency || 'GHS'} ${(eventDisplayAmount(event) ?? 0).toFixed(2)}`}
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        <button
                          onClick={() => openGuestCheckout(event)}
                          className="w-full py-3 rounded bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase transition-all duration-300 shadow-[0_4px_15px_rgba(212,175,55,0.2)] hover:shadow-[0_0_25px_rgba(212,175,55,0.4)] cursor-pointer flex items-center justify-center gap-2"
                        >
                          <CreditCard className="w-4 h-4" />
                          {event.payButtonText || 'Buy Ticket'} — {event.priceTiers && event.priceTiers.length > 0 ? 'From ' : ''}{event.currency || 'GHS'} {(eventDisplayAmount(event) ?? 0).toFixed(2)}
                        </button>
                        <button
                          type="button"
                          onClick={() => openPortal()}
                          className="w-full text-center text-[9px] font-sans text-gray-500 hover:text-luxury-gold uppercase tracking-widest transition-colors cursor-pointer"
                        >
                          Already a member? Log in to pay from your account
                        </button>
                      </div>
                    )
                  ) : rsvpByEventId[event.id] ? (
                    <div className="flex items-center gap-2">
                      <div className={`flex-1 py-3 rounded border font-sans font-black tracking-widest text-xs uppercase flex items-center justify-center gap-2 ${
                        rsvpByEventId[event.id] === 'yes' ? 'bg-green-950/20 border-green-900/40 text-green-400'
                        : rsvpByEventId[event.id] === 'no' ? 'bg-red-950/20 border-red-900/40 text-red-400'
                        : 'bg-yellow-950/20 border-yellow-900/40 text-yellow-400'
                      }`}>
                        <CheckCircle2 className="w-4 h-4" />
                        {RSVP_LABEL[rsvpByEventId[event.id]]}
                      </div>
                      <button
                        onClick={() => setRsvpPopupEvent(event)}
                        className="shrink-0 px-3 py-3 rounded border border-gray-800 hover:border-luxury-gold/50 text-gray-400 hover:text-luxury-gold text-[10px] font-sans font-black uppercase tracking-widest transition-colors cursor-pointer"
                      >
                        Change
                      </button>
                    </div>
                  ) : (
                    <button
                      onClick={() => setRsvpPopupEvent(event)}
                      disabled={rsvpSubmittingId === event.id}
                      className="w-full py-3 rounded bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase transition-all duration-300 shadow-[0_4px_15px_rgba(212,175,55,0.2)] hover:shadow-[0_0_25px_rgba(212,175,55,0.4)] cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60"
                    >
                      {rsvpSubmittingId === event.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                      Confirm Attendance
                    </button>
                  )}
                </div>

              </motion.div>
            ))}
          </motion.div>
        ) : (
          <div className="text-center py-16 bg-charcoal-card border border-gray-900 rounded-xl max-w-md mx-auto">
            <Calendar className="w-12 h-12 text-luxury-gold/30 mx-auto mb-4" />
            <h4 className="font-display text-lg font-black text-white uppercase tracking-wide mb-2">No Active Events Scheduled</h4>
            <p className="font-sans text-xs text-gray-500 px-6">We are currently mapping the next generation of legacy assemblies. Check back soon or register as a visionary to get alerted.</p>
          </div>
        )}

      </div>

      {/* Per-event photo/video gallery lightbox */}
      {galleryEvent && (() => {
        const media = galleryEvent.media || [];
        const active = media[activeMediaIndex];
        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/95 backdrop-blur-md"
            onClick={() => setGalleryEvent(null)}
          >
            <motion.div
              initial={{ opacity: 0, y: 30 }}
              animate={{ opacity: 1, y: 0 }}
              onClick={(e) => e.stopPropagation()}
              className="bg-charcoal-card border border-luxury-gold/40 max-w-4xl w-full max-h-[92vh] rounded-lg overflow-y-auto overscroll-contain relative shadow-[0_20px_50px_rgba(0,0,0,0.95)]"
            >
              <button
                onClick={() => setGalleryEvent(null)}
                className="absolute top-3 right-3 sm:top-4 sm:right-4 text-white hover:text-luxury-gold font-sans font-bold text-lg p-2 transition-colors cursor-pointer z-20 bg-black/60 rounded-full w-9 h-9 sm:w-10 sm:h-10 flex items-center justify-center"
              >
                ✕
              </button>

              {/* Main viewer */}
              <div className="relative w-full aspect-video bg-black">
                {active && (
                  active.isVideo ? (
                    <video
                      key={active.id}
                      src={active.url}
                      controls
                      autoPlay
                      className="w-full h-full object-contain"
                    />
                  ) : (
                    <img
                      key={active.id}
                      src={active.url}
                      alt={galleryEvent.title}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-contain"
                    />
                  )
                )}

                {media.length > 1 && (
                  <>
                    <button
                      onClick={() => setActiveMediaIndex((i) => (i - 1 + media.length) % media.length)}
                      className="absolute left-2 top-1/2 -translate-y-1/2 bg-black/60 hover:bg-black/80 text-white rounded-full w-9 h-9 flex items-center justify-center cursor-pointer transition-colors"
                    >
                      <ChevronLeft className="w-5 h-5" />
                    </button>
                    <button
                      onClick={() => setActiveMediaIndex((i) => (i + 1) % media.length)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 bg-black/60 hover:bg-black/80 text-white rounded-full w-9 h-9 flex items-center justify-center cursor-pointer transition-colors"
                    >
                      <ChevronRight className="w-5 h-5" />
                    </button>
                  </>
                )}
              </div>

              {/* Header + thumbnails */}
              <div className="p-5 sm:p-6">
                <h3 className="font-display text-lg sm:text-xl font-black text-white uppercase tracking-tight mb-1">
                  {galleryEvent.title}
                </h3>
                <p className="font-mono text-[10px] uppercase tracking-widest text-gray-500 mb-4">
                  {galleryEvent.date} • {media.length} file{media.length === 1 ? '' : 's'}
                </p>

                {media.length > 1 && (
                  <div className="grid grid-cols-5 sm:grid-cols-8 gap-2">
                    {media.map((m, i) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setActiveMediaIndex(i)}
                        className={`relative aspect-square rounded overflow-hidden border-2 transition-all cursor-pointer ${
                          i === activeMediaIndex ? 'border-luxury-gold' : 'border-transparent opacity-60 hover:opacity-100'
                        }`}
                      >
                        {m.isVideo ? (
                          <div className="w-full h-full bg-black flex items-center justify-center">
                            <PlayCircle className="w-4 h-4 text-luxury-gold" />
                          </div>
                        ) : (
                          <img src={m.url} alt="" referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </motion.div>
          </div>
        );
      })()}

      {/* RSVP Yes/No/Maybe popup for free events */}
      {rsvpPopupEvent && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/90 backdrop-blur-md"
          onClick={() => setRsvpPopupEvent(null)}
        >
          <motion.div
            initial={{ opacity: 0, y: 20, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            onClick={(e) => e.stopPropagation()}
            className="bg-charcoal-card border border-luxury-gold/40 max-w-sm w-full rounded-lg p-6 relative shadow-[0_20px_50px_rgba(0,0,0,0.95)]"
          >
            <button
              onClick={() => setRsvpPopupEvent(null)}
              className="absolute top-3 right-3 text-gray-500 hover:text-white transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
            <h3 className="font-display text-sm font-black text-luxury-gold uppercase tracking-widest mb-1">
              Confirm Attendance
            </h3>
            <p className="font-sans text-white text-sm font-bold mb-6 leading-snug">{rsvpPopupEvent.title}</p>
            <div className="grid grid-cols-1 gap-2.5">
              <button
                onClick={async () => { const ev = rsvpPopupEvent; setRsvpPopupEvent(null); if (ev) await rsvpForEvent(ev.id, 'yes'); }}
                className="w-full py-3 rounded bg-green-950/20 border border-green-900/40 hover:border-green-500/60 text-green-400 font-sans font-black tracking-widest text-xs uppercase transition-colors cursor-pointer flex items-center justify-center gap-2"
              >
                <CheckCircle2 className="w-4 h-4" />
                Yes, Attending
              </button>
              <button
                onClick={async () => { const ev = rsvpPopupEvent; setRsvpPopupEvent(null); if (ev) await rsvpForEvent(ev.id, 'maybe'); }}
                className="w-full py-3 rounded bg-yellow-950/20 border border-yellow-900/40 hover:border-yellow-500/60 text-yellow-400 font-sans font-black tracking-widest text-xs uppercase transition-colors cursor-pointer flex items-center justify-center gap-2"
              >
                <Clock className="w-4 h-4" />
                Maybe
              </button>
              <button
                onClick={async () => { const ev = rsvpPopupEvent; setRsvpPopupEvent(null); if (ev) await rsvpForEvent(ev.id, 'no'); }}
                className="w-full py-3 rounded bg-red-950/20 border border-red-900/40 hover:border-red-500/60 text-red-400 font-sans font-black tracking-widest text-xs uppercase transition-colors cursor-pointer flex items-center justify-center gap-2"
              >
                <X className="w-4 h-4" />
                Not Attending
              </button>
            </div>
          </motion.div>
        </div>
      )}

      {/* Guest (non-member) ticket checkout for a paid event */}
      {guestCheckoutEvent && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/90 backdrop-blur-md"
          onClick={closeGuestCheckout}
        >
          <motion.div
            initial={{ opacity: 0, y: 20, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            onClick={(e) => e.stopPropagation()}
            className="bg-charcoal-card border border-luxury-gold/40 max-w-sm w-full rounded-lg p-6 relative shadow-[0_20px_50px_rgba(0,0,0,0.95)]"
          >
            <button
              type="button"
              onClick={closeGuestCheckout}
              className="absolute top-3 right-3 text-gray-500 hover:text-white transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
            <h3 className="font-display text-sm font-black text-luxury-gold uppercase tracking-widest mb-1">
              Buy Ticket
            </h3>
            <p className="font-sans text-white text-sm font-bold mb-1 leading-snug">{guestCheckoutEvent.title}</p>
            <p className="font-mono text-[10px] uppercase tracking-widest text-gray-500 mb-5">
              {guestProgress && guestProgress.target !== null
                ? `${guestProgress.tierLabel ? `${guestProgress.tierLabel} — ` : ''}${guestCheckoutEvent.currency || 'GHS'} ${guestProgress.paid.toFixed(2)} of ${guestProgress.target.toFixed(2)} paid`
                : guestCheckoutEvent.priceTiers && guestCheckoutEvent.priceTiers.length > 0
                ? 'Choose your category below — no account needed'
                : `${guestCheckoutEvent.currency || 'GHS'} ${guestCheckoutEvent.price?.toFixed(2)} — no account needed, pay in full or in parts`}
            </p>

            {guestProgress?.fullyPaid ? (
              <div className="space-y-1.5">
                <div className="w-full py-3 rounded bg-green-950/20 border border-green-900/40 text-green-400 font-sans font-black tracking-widest text-xs uppercase flex items-center justify-center gap-2">
                  <CheckCircle2 className="w-4 h-4" />
                  Already Paid In Full
                </div>
                {guestProgress.ticketToken && (
                  <button
                    type="button"
                    onClick={() => {
                      const prog = guestProgress;
                      const ev = guestCheckoutEvent;
                      closeGuestCheckout();
                      if (prog?.ticketToken && ev) {
                        setViewingTicket({
                          token: prog.ticketToken,
                          name: prog.name || 'Guest',
                          eventTitle: prog.eventTitle || ev.title,
                          tierLabel: prog.tierLabel,
                          paid: prog.paid,
                          target: prog.target,
                          currency: prog.currency || ev.currency,
                        });
                      }
                    }}
                    className="w-full py-2.5 rounded border border-luxury-gold/30 hover:border-luxury-gold/60 text-luxury-gold font-sans font-black tracking-widest text-[10px] uppercase transition-colors cursor-pointer"
                  >
                    View Ticket
                  </button>
                )}
              </div>
            ) : (
              <form onSubmit={handleGuestPay} className="space-y-3">
                <div className="relative">
                  <User className="w-4 h-4 text-gray-600 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={guestName}
                    onChange={(e) => setGuestName(e.target.value)}
                    placeholder="Full Name"
                    className="w-full bg-jet-black border border-gray-800 rounded pl-9 pr-3 py-2.5 text-xs text-white focus:outline-none focus:border-luxury-gold"
                  />
                </div>
                <div className="relative">
                  <Mail className="w-4 h-4 text-gray-600 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="email"
                    value={guestEmail}
                    onChange={(e) => { setGuestEmail(e.target.value); setGuestProgress(null); }}
                    onBlur={handleGuestEmailBlur}
                    placeholder="Email Address"
                    className="w-full bg-jet-black border border-gray-800 rounded pl-9 pr-3 py-2.5 text-xs text-white focus:outline-none focus:border-luxury-gold"
                  />
                </div>
                <div className="relative">
                  <Phone className="w-4 h-4 text-gray-600 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="tel"
                    value={guestPhone}
                    onChange={(e) => setGuestPhone(e.target.value)}
                    placeholder="Phone Number, e.g. 0244123456"
                    className="w-full bg-jet-black border border-gray-800 rounded pl-9 pr-3 py-2.5 text-xs text-white focus:outline-none focus:border-luxury-gold"
                  />
                </div>

                {guestCheckoutEvent.priceTiers && guestCheckoutEvent.priceTiers.length > 0 && !guestProgress?.tierLabel ? (
                  <EventTierFields
                    tiers={guestCheckoutEvent.priceTiers}
                    currency={guestCheckoutEvent.currency || 'GHS'}
                    selectedTierId={guestTierId}
                    onSelectTier={setGuestTierId}
                    amount={guestAmount}
                    onAmountChange={setGuestAmount}
                  />
                ) : (
                  <EventAmountField
                    currency={guestCheckoutEvent.currency || 'GHS'}
                    amount={guestAmount}
                    onAmountChange={setGuestAmount}
                    capAmount={
                      guestProgress
                        ? guestProgress.remaining
                        : !guestCheckoutEvent.priceTiers || guestCheckoutEvent.priceTiers.length === 0
                        ? guestCheckoutEvent.price ?? null
                        : null
                    }
                    helperText="Pay in full now, or come back later with the same email to finish paying in installments."
                  />
                )}

                {guestError && (
                  <div className="flex items-center gap-1.5 text-[10px] text-red-500 bg-red-500/10 border border-red-500/20 p-2 rounded">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>{guestError}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={guestSubmitting}
                  className="w-full py-3 rounded bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase transition-all duration-300 shadow-[0_4px_15px_rgba(212,175,55,0.2)] hover:shadow-[0_0_25px_rgba(212,175,55,0.4)] cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  {guestSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <CreditCard className="w-4 h-4" />}
                  {`Pay ${guestCheckoutEvent.currency || 'GHS'} ${guestAmount ? Number(guestAmount).toFixed(2) : '0.00'}`}
                </button>
              </form>
            )}
          </motion.div>
        </div>
      )}

      {/* Logged-in member checkout for a paid event (flat price or tiered) */}
      {memberTierEvent && (
        <EventTierCheckoutModal
          event={memberTierEvent}
          submitting={payingId === memberTierEvent.id}
          progress={progressByEventId[memberTierEvent.id] || { paid: 0, target: null, remaining: null, tierLabel: null, fullyPaid: false }}
          onClose={() => setMemberTierEvent(null)}
          onConfirm={(tierId, amount) => {
            const ev = memberTierEvent;
            setMemberTierEvent(null);
            if (ev) payForEvent(ev.id, { tierId, amount });
          }}
        />
      )}

      {/* QR check-in ticket — opened from either the member "Registered"
          state or the guest "Already Paid In Full" state above. */}
      {viewingTicket && (
        <EventTicketModal ticket={viewingTicket} onClose={() => setViewingTicket(null)} />
      )}
    </section>
  );
}
