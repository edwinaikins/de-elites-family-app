import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  X, LogIn, LogOut, Crown, User, Wallet, Ticket, AlertCircle,
  CheckCircle2, Loader2, Save, KeyRound, Calendar, MapPin, Clock,
  CreditCard, Briefcase, UserPlus,
} from 'lucide-react';
import { useMemberAuth } from '../context/MemberAuthContext';
import { useCms } from '../context/CmsContext';
import { useEventPayments } from '../hooks/useEventPayments';
import { useEventRsvp } from '../hooks/useEventRsvp';
import { usePaymentsConfig } from '../hooks/usePaymentsConfig';
import {
  fetchMyDuesHistory, fetchMyEventPayments, fetchMyDuesBalance, initializeDuesPayment,
  fetchMyExecutiveDuesHistory, fetchMyExecutiveDuesBalance, initializeExecutiveDuesPayment,
  fetchMyBills, initializeBillPayment, fetchEventTicket,
  verifyPayment, changeMyPassword, requestMemberPasswordReset,
} from '../lib/memberClient';
import { submitSignupRequest } from '../lib/cmsClient';
import { payWithPaystack } from '../lib/paystack';
import { WelfareDuesPayment, EventPayment, MemberBill, DuesBalance, EventRsvpResponse, EliteEvent } from '../types';
import { ImageUpload } from './ImageUpload';
import EventTierCheckoutModal from './EventTierCheckoutModal';
import EventTicketModal, { TicketData } from './EventTicketModal';

const RSVP_LABEL: Record<EventRsvpResponse, string> = { yes: 'Yes, Attending', no: 'Not Attending', maybe: 'Maybe' };

type PortalTab = 'profile' | 'dues' | 'events' | 'bills';

function currentPeriod(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function formatPeriodLabel(period: string): string {
  const [year, month] = period.split('-').map(Number);
  if (!year || !month) return period;
  const d = new Date(year, month - 1, 1);
  return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
}

function statusBadgeClass(status: string) {
  if (status === 'success') return 'bg-green-950/40 text-green-400 border-green-900/40';
  if (status === 'failed') return 'bg-red-950/40 text-red-400 border-red-900/40';
  return 'bg-gray-800/60 text-gray-400 border-gray-700/40';
}

function formatChannel(channel?: string): string {
  if (!channel) return '';
  if (channel === 'mobile_money') return 'Mobile Money';
  if (channel === 'bank_transfer') return 'Bank Transfer';
  return channel.charAt(0).toUpperCase() + channel.slice(1);
}

export default function MemberPortalModal() {
  const {
    member, token, loading, isPortalOpen, closePortal, login, logout, updateBio, refreshProfile,
    requestAccessIntent, clearRequestAccessIntent,
  } = useMemberAuth();
  const { events } = useCms();
  const { paidEventIds, progressByEventId, payingId, errorById, payForEvent } = useEventPayments(events);
  const { rsvpByEventId, submittingId: rsvpSubmittingId, errorById: rsvpErrorById, rsvpForEvent } = useEventRsvp();
  const { mock: mockPayments } = usePaymentsConfig();

  const [activeTab, setActiveTab] = useState<PortalTab>('profile');
  const [rsvpPopupEventId, setRsvpPopupEventId] = useState<string | null>(null);
  // Tiered ("minimum contribution") event checkout — collects category +
  // amount before handing off to the same payForEvent/Paystack flow a
  // flat-price event uses. See EliteEvent.priceTiers.
  const [memberTierEvent, setMemberTierEvent] = useState<EliteEvent | null>(null);

  // QR check-in ticket (see EliteEvent.checkInEnabled) for a fully-paid event.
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

  // Login form state
  const [loginUsername, setLoginUsername] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loginSubmitting, setLoginSubmitting] = useState(false);

  // "Request Access" form state — the plain web-form version of the
  // WhatsApp JOIN flow, shown in place of the login form when the member
  // doesn't have portal credentials yet. Submits straight into the same
  // member_signup_requests queue an admin reviews from the CMS.
  const [showSignupRequest, setShowSignupRequest] = useState(false);
  const [signupFullName, setSignupFullName] = useState('');
  const [signupUsername, setSignupUsername] = useState('');
  const [signupPhone, setSignupPhone] = useState('');
  const [signupEmail, setSignupEmail] = useState('');
  const [signupError, setSignupError] = useState('');
  const [signupSubmitting, setSignupSubmitting] = useState(false);
  const [signupSuccess, setSignupSuccess] = useState(false);

  // "Forgot password?" form state — the web-login-page equivalent of the
  // WhatsApp self-service menu's "Reset my password" option, for a member
  // who isn't (or can't be) messaging the bot. Server always returns the
  // same generic message whether or not the username exists, so there's
  // no separate "not found" error state to handle here.
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [forgotUsername, setForgotUsername] = useState('');
  const [forgotSubmitting, setForgotSubmitting] = useState(false);
  const [forgotError, setForgotError] = useState('');
  const [forgotMessage, setForgotMessage] = useState('');

  const resetSignupRequestForm = () => {
    setSignupFullName('');
    setSignupUsername('');
    setSignupPhone('');
    setSignupEmail('');
    setSignupError('');
    setSignupSuccess(false);
  };

  const handleSignupRequestSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSignupError('');
    if (!signupFullName.trim() || !signupUsername.trim() || !signupPhone.trim() || !signupEmail.trim()) {
      setSignupError('Please fill in all four fields.');
      return;
    }
    setSignupSubmitting(true);
    try {
      await submitSignupRequest({
        fullName: signupFullName.trim(),
        username: signupUsername.trim(),
        phone: signupPhone.trim(),
        email: signupEmail.trim(),
      });
      setSignupSuccess(true);
    } catch (err: any) {
      setSignupError(err.message || 'Something went wrong submitting your request. Please try again.');
    } finally {
      setSignupSubmitting(false);
    }
  };

  const resetForgotPasswordForm = () => {
    setForgotUsername('');
    setForgotError('');
    setForgotMessage('');
  };

  const handleForgotPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setForgotError('');
    if (!forgotUsername.trim()) {
      setForgotError('Please enter your username.');
      return;
    }
    setForgotSubmitting(true);
    try {
      const message = await requestMemberPasswordReset(forgotUsername.trim());
      setForgotMessage(message);
    } catch (err: any) {
      setForgotError(err.message || 'Something went wrong. Please try again.');
    } finally {
      setForgotSubmitting(false);
    }
  };

  // Consumes a direct /request-access link (see MemberAuthContext) — jump
  // straight to the request form instead of the login screen, once, the
  // first time this modal is open while that intent is set.
  useEffect(() => {
    if (isPortalOpen && requestAccessIntent) {
      setShowSignupRequest(true);
      clearRequestAccessIntent();
    }
  }, [isPortalOpen, requestAccessIntent, clearRequestAccessIntent]);

  // Profile/bio editor state
  const [bioDraft, setBioDraft] = useState('');
  const [bioSaving, setBioSaving] = useState(false);
  const [bioSaved, setBioSaved] = useState(false);

  // A gentle, dismissible nudge shown across the dashboard (not just the
  // Profile tab) for a member who hasn't written a bio yet — never blocks
  // anything, just points them at the Profile tab. Dismissing just hides it
  // for the rest of this session; it's driven entirely off whether `bio` is
  // empty rather than its own saved flag, so it naturally reappears next
  // time they log in if they still haven't filled it in, and disappears for
  // good the moment they do.
  const [bioNudgeDismissed, setBioNudgeDismissed] = useState(false);

  // Profession/business/skills editor state — "Member Data Collection &
  // Profile Update". Freeform fields, saved together via one Save button,
  // mirroring the bio editor above exactly. Admin-only visibility (shown
  // read-only in the CMS's Member Accounts tab) — never surfaced in any
  // member-facing directory.
  const [professionDraft, setProfessionDraft] = useState('');
  const [businessNameDraft, setBusinessNameDraft] = useState('');
  const [businessDescriptionDraft, setBusinessDescriptionDraft] = useState('');
  const [skillsDraft, setSkillsDraft] = useState('');
  const [professionalInfoSaving, setProfessionalInfoSaving] = useState(false);
  const [professionalInfoSaved, setProfessionalInfoSaved] = useState(false);

  // Profile picture upload state
  const [imageSaving, setImageSaving] = useState(false);
  const [imageSaved, setImageSaved] = useState(false);
  const [imageError, setImageError] = useState('');

  // Change password state
  const [showPasswordForm, setShowPasswordForm] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [passwordSuccess, setPasswordSuccess] = useState(false);
  const [passwordSubmitting, setPasswordSubmitting] = useState(false);

  // Dues state
  const [duesHistory, setDuesHistory] = useState<WelfareDuesPayment[]>([]);
  const [duesLoading, setDuesLoading] = useState(false);
  const [duesPaying, setDuesPaying] = useState(false);
  const [duesError, setDuesError] = useState('');
  const [selectedPeriod, setSelectedPeriod] = useState(currentPeriod());

  // Refs for the Welfare Dues / Executive Dues "pay this period" panels —
  // each history row below has its own "Pay" button (shown for anything not
  // yet successfully paid) that jumps the shared selectedPeriod month
  // picker straight to that row's period and scrolls its panel into view,
  // instead of making the member scroll up and manually re-pick the month
  // a pending/failed entry is sitting in.
  const duesPanelRef = useRef<HTMLDivElement>(null);
  const execDuesPanelRef = useRef<HTMLDivElement>(null);
  const jumpToPeriod = (period: string, ref: React.RefObject<HTMLDivElement>) => {
    setSelectedPeriod(period);
    ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // How much of the selected period's dues has already been paid off, and
  // what the member is about to pay now — lets them pay less than the full
  // amount (installments) instead of only ever the full amount.
  const [duesBalance, setDuesBalance] = useState<DuesBalance | null>(null);
  const [duesBalanceLoading, setDuesBalanceLoading] = useState(false);
  const [payAmountDraft, setPayAmountDraft] = useState('');

  // Event payments state
  const [eventPayments, setEventPayments] = useState<EventPayment[]>([]);
  const [eventPaymentsLoading, setEventPaymentsLoading] = useState(false);

  // Executive Dues state — a second, separate recurring charge billed on
  // top of Welfare Dues, only shown at all when member.executiveDuesAmount
  // > 0. Mirrors the Welfare Dues state above exactly, sharing the same
  // `selectedPeriod` month picker since it's still just "which month".
  const [execDuesHistory, setExecDuesHistory] = useState<WelfareDuesPayment[]>([]);
  const [execDuesPaying, setExecDuesPaying] = useState(false);
  const [execDuesError, setExecDuesError] = useState('');
  const [execDuesBalance, setExecDuesBalance] = useState<DuesBalance | null>(null);
  const [execDuesBalanceLoading, setExecDuesBalanceLoading] = useState(false);
  const [execPayAmountDraft, setExecPayAmountDraft] = useState('');

  // One-off bills state (separate "Bills" tab)
  const [bills, setBills] = useState<MemberBill[]>([]);
  const [billsLoading, setBillsLoading] = useState(false);
  const [billsError, setBillsError] = useState('');
  const [payingBillId, setPayingBillId] = useState<string | null>(null);

  useEffect(() => {
    if (member) setBioDraft(member.bio || '');
  }, [member?.id]);

  useEffect(() => {
    if (!member) return;
    setProfessionDraft(member.profession || '');
    setBusinessNameDraft(member.businessName || '');
    setBusinessDescriptionDraft(member.businessDescription || '');
    setSkillsDraft(member.skills || '');
  }, [member?.id]);

  useEffect(() => {
    if (!isPortalOpen || !member || !token) return;
    if (activeTab === 'dues') {
      setDuesLoading(true);
      fetchMyDuesHistory(token)
        .then(setDuesHistory)
        .catch((err) => setDuesError(err.message || 'Failed to load dues history'))
        .finally(() => setDuesLoading(false));
      if (member.executiveDuesAmount > 0) {
        fetchMyExecutiveDuesHistory(token)
          .then(setExecDuesHistory)
          .catch((err) => setExecDuesError(err.message || 'Failed to load executive dues history'));
      }
    } else if (activeTab === 'events') {
      setEventPaymentsLoading(true);
      fetchMyEventPayments(token)
        .then(setEventPayments)
        .catch(() => {})
        .finally(() => setEventPaymentsLoading(false));
    } else if (activeTab === 'bills') {
      setBillsLoading(true);
      fetchMyBills(token)
        .then(setBills)
        .catch((err) => setBillsError(err.message || 'Failed to load bills'))
        .finally(() => setBillsLoading(false));
    }
  }, [isPortalOpen, activeTab, member, token]);

  // Separate effect (keyed on selectedPeriod too) since the balance needs
  // to refetch whenever the member switches which month they're looking at,
  // not just when the Dues tab is first opened.
  useEffect(() => {
    if (!isPortalOpen || !member || !token || activeTab !== 'dues') return;
    if (member.duesAmount > 0) {
      setDuesBalanceLoading(true);
      fetchMyDuesBalance(token, selectedPeriod)
        .then((balance) => {
          setDuesBalance(balance);
          setPayAmountDraft(balance.remaining > 0 ? balance.remaining.toFixed(2) : '');
        })
        .catch(() => {})
        .finally(() => setDuesBalanceLoading(false));
    }
    if (member.executiveDuesAmount > 0) {
      setExecDuesBalanceLoading(true);
      fetchMyExecutiveDuesBalance(token, selectedPeriod)
        .then((balance) => {
          setExecDuesBalance(balance);
          setExecPayAmountDraft(balance.remaining > 0 ? balance.remaining.toFixed(2) : '');
        })
        .catch(() => {})
        .finally(() => setExecDuesBalanceLoading(false));
    }
  }, [isPortalOpen, activeTab, member, token, selectedPeriod]);

  if (!isPortalOpen) return null;

  const handleClose = () => {
    setLoginUsername('');
    setLoginPassword('');
    setLoginError('');
    setShowPasswordForm(false);
    setCurrentPassword('');
    setNewPassword('');
    setPasswordError('');
    setPasswordSuccess(false);
    setImageError('');
    setActiveTab('profile');
    closePortal();
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError('');
    if (!loginUsername.trim() || !loginPassword.trim()) {
      setLoginError('Please enter both your username and password.');
      return;
    }
    setLoginSubmitting(true);
    try {
      await login(loginUsername.trim(), loginPassword);
      setLoginPassword('');
    } catch (err: any) {
      setLoginError(err.message || 'Login failed. Please check your credentials.');
    } finally {
      setLoginSubmitting(false);
    }
  };

  const handleSaveBio = async () => {
    setBioSaving(true);
    setBioSaved(false);
    try {
      await updateBio({ bio: bioDraft });
      setBioSaved(true);
      setTimeout(() => setBioSaved(false), 3000);
    } catch (err) {
      // swallow — updateBio already leaves prior state intact on failure
    } finally {
      setBioSaving(false);
    }
  };

  const handleSaveProfessionalInfo = async () => {
    setProfessionalInfoSaving(true);
    setProfessionalInfoSaved(false);
    try {
      await updateBio({
        profession: professionDraft,
        businessName: businessNameDraft,
        businessDescription: businessDescriptionDraft,
        skills: skillsDraft,
      });
      setProfessionalInfoSaved(true);
      setTimeout(() => setProfessionalInfoSaved(false), 3000);
    } catch (err) {
      // swallow — updateBio already leaves prior state intact on failure
    } finally {
      setProfessionalInfoSaving(false);
    }
  };

  const handleImageChange = async (base64: string) => {
    setImageError('');
    setImageSaving(true);
    setImageSaved(false);
    try {
      await updateBio({ image: base64 });
      setImageSaved(true);
      setTimeout(() => setImageSaved(false), 3000);
    } catch (err: any) {
      setImageError(err.message || 'Failed to update your photo.');
    } finally {
      setImageSaving(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordError('');
    setPasswordSuccess(false);
    if (!token) return;
    if (!currentPassword || !newPassword || newPassword.length < 8) {
      setPasswordError('Please enter your current password and a new password of at least 8 characters.');
      return;
    }
    setPasswordSubmitting(true);
    try {
      await changeMyPassword(token, currentPassword, newPassword);
      setPasswordSuccess(true);
      setCurrentPassword('');
      setNewPassword('');
      // Pulls the fresh member record (mustChangePassword now false) so the
      // mandatory "set a new password" screen below drops away automatically
      // the moment a temporary password is replaced.
      await refreshProfile();
    } catch (err: any) {
      setPasswordError(err.message || 'Failed to change password.');
    } finally {
      setPasswordSubmitting(false);
    }
  };

  const handlePayDues = async () => {
    if (!token) return;
    setDuesError('');
    const requested = payAmountDraft ? Number(payAmountDraft) : undefined;
    if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
      setDuesError('Enter a valid amount to pay.');
      return;
    }
    setDuesPaying(true);
    try {
      const init = await initializeDuesPayment(token, selectedPeriod, requested);
      const { reference, channel } = await payWithPaystack({
        publicKey: init.publicKey,
        email: init.email,
        amount: init.amount,
        currency: init.currency,
        reference: init.reference,
        metadata: { type: 'dues', period: selectedPeriod },
        mock: init.mock,
      });
      await verifyPayment(token, reference, channel);
      const [refreshedHistory, refreshedBalance] = await Promise.all([
        fetchMyDuesHistory(token),
        fetchMyDuesBalance(token, selectedPeriod),
      ]);
      setDuesHistory(refreshedHistory);
      setDuesBalance(refreshedBalance);
      setPayAmountDraft(refreshedBalance.remaining > 0 ? refreshedBalance.remaining.toFixed(2) : '');
    } catch (err: any) {
      setDuesError(err.message || 'Payment could not be completed.');
    } finally {
      setDuesPaying(false);
    }
  };

  const handlePayExecutiveDues = async () => {
    if (!token) return;
    setExecDuesError('');
    const requested = execPayAmountDraft ? Number(execPayAmountDraft) : undefined;
    if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
      setExecDuesError('Enter a valid amount to pay.');
      return;
    }
    setExecDuesPaying(true);
    try {
      const init = await initializeExecutiveDuesPayment(token, selectedPeriod, requested);
      const { reference, channel } = await payWithPaystack({
        publicKey: init.publicKey,
        email: init.email,
        amount: init.amount,
        currency: init.currency,
        reference: init.reference,
        metadata: { type: 'executive-dues', period: selectedPeriod },
        mock: init.mock,
      });
      await verifyPayment(token, reference, channel);
      const [refreshedHistory, refreshedBalance] = await Promise.all([
        fetchMyExecutiveDuesHistory(token),
        fetchMyExecutiveDuesBalance(token, selectedPeriod),
      ]);
      setExecDuesHistory(refreshedHistory);
      setExecDuesBalance(refreshedBalance);
      setExecPayAmountDraft(refreshedBalance.remaining > 0 ? refreshedBalance.remaining.toFixed(2) : '');
    } catch (err: any) {
      setExecDuesError(err.message || 'Payment could not be completed.');
    } finally {
      setExecDuesPaying(false);
    }
  };

  const handlePayBill = async (bill: MemberBill) => {
    if (!token) return;
    setBillsError('');
    setPayingBillId(bill.id);
    try {
      const init = await initializeBillPayment(token, bill.id);
      const { reference, channel } = await payWithPaystack({
        publicKey: init.publicKey,
        email: init.email,
        amount: init.amount,
        currency: init.currency,
        reference: init.reference,
        metadata: { type: 'bill', billId: bill.id },
        mock: init.mock,
      });
      await verifyPayment(token, reference, channel);
      const refreshedBills = await fetchMyBills(token);
      setBills(refreshedBills);
    } catch (err: any) {
      setBillsError(err.message || 'Payment could not be completed.');
    } finally {
      setPayingBillId(null);
    }
  };

  // Fully paid / partially paid / nothing paid yet for the currently
  // selected period, derived from the authoritative server-computed balance
  // rather than re-deriving it from duesHistory client-side.
  const duesStatusForPeriod: 'paid' | 'partial' | 'unpaid' =
    !duesBalance || duesBalance.remaining >= duesBalance.duesAmount
      ? 'unpaid'
      : duesBalance.remaining <= 0
      ? 'paid'
      : 'partial';

  const execDuesStatusForPeriod: 'paid' | 'partial' | 'unpaid' =
    !execDuesBalance || execDuesBalance.remaining >= execDuesBalance.duesAmount
      ? 'unpaid'
      : execDuesBalance.remaining <= 0
      ? 'paid'
      : 'partial';

  return (
    <AnimatePresence>
      <div className="fixed inset-0 z-[70] flex items-center justify-center p-3 sm:p-4 bg-black/95 backdrop-blur-md">
        <motion.div
          initial={{ opacity: 0, y: 30 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 20 }}
          className="bg-charcoal-card border border-luxury-gold/40 max-w-xl w-full max-h-[92vh] sm:max-h-[90vh] rounded-lg overflow-y-auto overscroll-contain relative shadow-[0_20px_50px_rgba(0,0,0,0.95)]"
        >
          <button
            onClick={handleClose}
            className="absolute top-3 right-3 sm:top-4 sm:right-4 text-white hover:text-luxury-gold p-2 transition-colors cursor-pointer z-20 bg-black/60 rounded-full w-9 h-9 sm:w-10 sm:h-10 flex items-center justify-center"
          >
            <X className="w-4 h-4" />
          </button>

          {loading ? (
            <div className="py-24 flex flex-col items-center gap-3 text-gray-500 text-xs">
              <Loader2 className="w-6 h-6 animate-spin text-luxury-gold/60" />
              Loading your portal...
            </div>
          ) : !member ? (
            // --- LOGIN VIEW ---
            <div className="p-8 sm:p-10">
              <div className="text-center mb-8">
                <div className="w-16 h-16 rounded-full border border-luxury-gold flex items-center justify-center bg-jet-black mx-auto mb-4 shadow-[0_0_20px_rgba(212,175,55,0.2)]">
                  <Crown className="w-8 h-8 text-luxury-gold animate-pulse" />
                </div>
                <h2 className="font-display text-xl font-black text-white uppercase tracking-wider">
                  Member Portal
                </h2>
                <p className="font-sans text-[9px] text-luxury-gold uppercase tracking-[0.2em] mt-1 font-bold">
                  De Elites Family
                </p>
              </div>

              {showSignupRequest ? (
                signupSuccess ? (
                  <div className="text-center flex flex-col items-center gap-4 py-2">
                    <div className="w-14 h-14 rounded-full bg-luxury-gold/10 border border-luxury-gold/30 flex items-center justify-center">
                      <CheckCircle2 className="w-7 h-7 text-luxury-gold" />
                    </div>
                    <h3 className="font-display text-base font-black text-white uppercase tracking-wide">
                      Request Submitted
                    </h3>
                    <p className="font-sans text-xs text-gray-400 max-w-xs leading-relaxed">
                      An admin will review your request. You'll get your username and a temporary password sent straight to your WhatsApp and email as soon as it's approved.
                    </p>
                    <button
                      onClick={() => { setShowSignupRequest(false); resetSignupRequestForm(); }}
                      className="mt-2 px-6 py-2.5 bg-luxury-gold hover:bg-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase rounded transition-colors cursor-pointer"
                    >
                      Back to Login
                    </button>
                  </div>
                ) : (
                  <form onSubmit={handleSignupRequestSubmit} className="space-y-4">
                    <p className="font-sans text-[11px] text-gray-500 leading-relaxed -mt-1 mb-1">
                      Request portal access — fill this in and an admin will review it, then DM you your login on WhatsApp.
                    </p>

                    <div className="flex flex-col gap-1.5">
                      <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">Full Name</label>
                      <input
                        type="text"
                        value={signupFullName}
                        onChange={(e) => setSignupFullName(e.target.value)}
                        placeholder="e.g. Ama Serwaa"
                        className="bg-jet-black border border-gray-800 rounded px-4 py-3 text-sm text-white focus:outline-none focus:border-luxury-gold placeholder:text-gray-700"
                      />
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">Username</label>
                      <input
                        type="text"
                        autoCapitalize="none"
                        autoCorrect="off"
                        value={signupUsername}
                        onChange={(e) => setSignupUsername(e.target.value.toLowerCase())}
                        placeholder="e.g. ama.serwaa"
                        className="bg-jet-black border border-gray-800 rounded px-4 py-3 text-sm text-white focus:outline-none focus:border-luxury-gold placeholder:text-gray-700"
                      />
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">Contact Number</label>
                      <input
                        type="tel"
                        value={signupPhone}
                        onChange={(e) => setSignupPhone(e.target.value)}
                        placeholder="0244123456"
                        className="bg-jet-black border border-gray-800 rounded px-4 py-3 text-sm text-white focus:outline-none focus:border-luxury-gold placeholder:text-gray-700"
                      />
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">Email</label>
                      <input
                        type="email"
                        value={signupEmail}
                        onChange={(e) => setSignupEmail(e.target.value)}
                        placeholder="you@example.com"
                        className="bg-jet-black border border-gray-800 rounded px-4 py-3 text-sm text-white focus:outline-none focus:border-luxury-gold placeholder:text-gray-700"
                      />
                    </div>

                    {signupError && (
                      <div className="flex items-center gap-2 text-xs text-red-500 bg-red-500/10 border border-red-500/20 p-3 rounded">
                        <AlertCircle className="shrink-0 w-4 h-4" />
                        <span>{signupError}</span>
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={signupSubmitting}
                      className="w-full py-3.5 bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase rounded transition-all duration-300 shadow-[0_4px_15px_rgba(212,175,55,0.2)] hover:shadow-[0_0_25px_rgba(212,175,55,0.4)] hover:scale-[1.02] active:scale-[0.98] cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60"
                    >
                      {signupSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <UserPlus className="w-4 h-4" />}
                      Submit Request
                    </button>

                    <button
                      type="button"
                      onClick={() => { setShowSignupRequest(false); resetSignupRequestForm(); }}
                      className="w-full text-center text-[10px] text-gray-500 hover:text-gray-300 uppercase tracking-widest font-bold pt-1 cursor-pointer"
                    >
                      Back to Login
                    </button>
                  </form>
                )
              ) : showForgotPassword ? (
                forgotMessage ? (
                  <div className="text-center flex flex-col items-center gap-4 py-2">
                    <div className="w-14 h-14 rounded-full bg-luxury-gold/10 border border-luxury-gold/30 flex items-center justify-center">
                      <CheckCircle2 className="w-7 h-7 text-luxury-gold" />
                    </div>
                    <h3 className="font-display text-base font-black text-white uppercase tracking-wide">
                      Check Your Messages
                    </h3>
                    <p className="font-sans text-xs text-gray-400 max-w-xs leading-relaxed">
                      {forgotMessage}
                    </p>
                    <button
                      onClick={() => { setShowForgotPassword(false); resetForgotPasswordForm(); }}
                      className="mt-2 px-6 py-2.5 bg-luxury-gold hover:bg-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase rounded transition-colors cursor-pointer"
                    >
                      Back to Login
                    </button>
                  </div>
                ) : (
                  <form onSubmit={handleForgotPasswordSubmit} className="space-y-4">
                    <p className="font-sans text-[11px] text-gray-500 leading-relaxed -mt-1 mb-1">
                      Enter your username and we'll send a new temporary password to the email and WhatsApp number on file for your account.
                    </p>

                    <div className="flex flex-col gap-1.5">
                      <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">Username</label>
                      <input
                        type="text"
                        autoCapitalize="none"
                        autoCorrect="off"
                        value={forgotUsername}
                        onChange={(e) => setForgotUsername(e.target.value)}
                        placeholder="yourusername"
                        className="bg-jet-black border border-gray-800 rounded px-4 py-3 text-sm text-white focus:outline-none focus:border-luxury-gold placeholder:text-gray-700"
                      />
                    </div>

                    {forgotError && (
                      <div className="flex items-center gap-2 text-xs text-red-500 bg-red-500/10 border border-red-500/20 p-3 rounded">
                        <AlertCircle className="shrink-0 w-4 h-4" />
                        <span>{forgotError}</span>
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={forgotSubmitting}
                      className="w-full py-3.5 bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase rounded transition-all duration-300 shadow-[0_4px_15px_rgba(212,175,55,0.2)] hover:shadow-[0_0_25px_rgba(212,175,55,0.4)] hover:scale-[1.02] active:scale-[0.98] cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60"
                    >
                      {forgotSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <KeyRound className="w-4 h-4" />}
                      Send New Password
                    </button>

                    <button
                      type="button"
                      onClick={() => { setShowForgotPassword(false); resetForgotPasswordForm(); }}
                      className="w-full text-center text-[10px] text-gray-500 hover:text-gray-300 uppercase tracking-widest font-bold pt-1 cursor-pointer"
                    >
                      Back to Login
                    </button>
                  </form>
                )
              ) : (
                <>
                  <form onSubmit={handleLoginSubmit} className="space-y-5">
                    <div className="flex flex-col gap-1.5">
                      <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">Username</label>
                      <input
                        type="text"
                        autoCapitalize="none"
                        autoCorrect="off"
                        value={loginUsername}
                        onChange={(e) => setLoginUsername(e.target.value)}
                        placeholder="yourusername"
                        className="bg-jet-black border border-gray-800 rounded px-4 py-3 text-sm text-white focus:outline-none focus:border-luxury-gold placeholder:text-gray-700"
                      />
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">Password</label>
                      <input
                        type="password"
                        value={loginPassword}
                        onChange={(e) => setLoginPassword(e.target.value)}
                        placeholder="••••••••"
                        className="bg-jet-black border border-gray-800 rounded px-4 py-3 text-sm text-white focus:outline-none focus:border-luxury-gold placeholder:text-gray-700"
                      />
                    </div>

                    {loginError && (
                      <div className="flex items-center gap-2 text-xs text-red-500 bg-red-500/10 border border-red-500/20 p-3 rounded">
                        <AlertCircle className="shrink-0 w-4 h-4" />
                        <span>{loginError}</span>
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={loginSubmitting}
                      className="w-full py-3.5 bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase rounded transition-all duration-300 shadow-[0_4px_15px_rgba(212,175,55,0.2)] hover:shadow-[0_0_25px_rgba(212,175,55,0.4)] hover:scale-[1.02] active:scale-[0.98] cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60"
                    >
                      {loginSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <LogIn className="w-4 h-4" />}
                      Sign In
                    </button>

                    <button
                      type="button"
                      onClick={() => setShowForgotPassword(true)}
                      className="w-full text-center text-[10px] text-gray-500 hover:text-gray-300 uppercase tracking-wider font-bold cursor-pointer"
                    >
                      Forgot password?
                    </button>
                  </form>

                  <button
                    type="button"
                    onClick={() => setShowSignupRequest(true)}
                    className="mt-6 w-full text-center text-[10px] text-luxury-gold hover:text-luxury-gold-dark uppercase tracking-wider font-bold leading-relaxed cursor-pointer flex items-center justify-center gap-1.5"
                  >
                    <UserPlus className="w-3 h-3" />
                    Don't have portal access yet? Request Access
                  </button>
                </>
              )}
            </div>
          ) : member.mustChangePassword ? (
            // --- MANDATORY PASSWORD CHANGE VIEW ---
            // Shown right after login whenever an admin created this account
            // or reset its password — the member is signed in but blocked
            // from the rest of the portal until they swap the temporary
            // password for one of their own choosing.
            <div className="p-8 sm:p-10">
              <div className="text-center mb-8">
                <div className="w-16 h-16 rounded-full border border-luxury-gold flex items-center justify-center bg-jet-black mx-auto mb-4 shadow-[0_0_20px_rgba(212,175,55,0.2)]">
                  <KeyRound className="w-8 h-8 text-luxury-gold animate-pulse" />
                </div>
                <h2 className="font-display text-xl font-black text-white uppercase tracking-wider">
                  Set a New Password
                </h2>
                <p className="font-sans text-[10px] text-gray-500 mt-2 leading-relaxed max-w-xs mx-auto">
                  You're signed in with a temporary password. Choose a new one to continue to your portal, {member.fullName.split(' ')[0]}.
                </p>
              </div>

              <form onSubmit={handleChangePassword} className="space-y-4 max-w-sm mx-auto">
                <div className="flex flex-col gap-1.5">
                  <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">
                    Temporary Password
                  </label>
                  <input
                    type="password"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="The password you just logged in with"
                    className="bg-jet-black border border-gray-800 rounded px-4 py-3 text-sm text-white focus:outline-none focus:border-luxury-gold placeholder:text-gray-700"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">
                    New Password
                  </label>
                  <input
                    type="password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Min. 8 characters"
                    className="bg-jet-black border border-gray-800 rounded px-4 py-3 text-sm text-white focus:outline-none focus:border-luxury-gold placeholder:text-gray-700"
                  />
                </div>

                {passwordError && (
                  <div className="flex items-center gap-2 text-xs text-red-500 bg-red-500/10 border border-red-500/20 p-3 rounded">
                    <AlertCircle className="shrink-0 w-4 h-4" />
                    <span>{passwordError}</span>
                  </div>
                )}
                {passwordSuccess && (
                  <div className="flex items-center gap-2 text-xs text-green-400 bg-green-500/10 border border-green-500/20 p-3 rounded">
                    <CheckCircle2 className="shrink-0 w-4 h-4" />
                    <span>Password updated — taking you to your portal...</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={passwordSubmitting}
                  className="w-full py-3.5 bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase rounded transition-all duration-300 shadow-[0_4px_15px_rgba(212,175,55,0.2)] hover:shadow-[0_0_25px_rgba(212,175,55,0.4)] hover:scale-[1.02] active:scale-[0.98] cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  {passwordSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <KeyRound className="w-4 h-4" />}
                  Set New Password
                </button>

                <button
                  type="button"
                  onClick={logout}
                  className="w-full text-center text-[10px] text-gray-600 hover:text-gray-400 uppercase tracking-wider font-semibold transition-colors cursor-pointer"
                >
                  Log out instead
                </button>
              </form>
            </div>
          ) : (
            // --- DASHBOARD VIEW ---
            <div>
              <div className="p-6 sm:p-8 pb-4 border-b border-gray-900/80 sticky top-0 bg-charcoal-card z-10">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-11 h-11 rounded-full bg-luxury-gold/10 border border-luxury-gold/30 flex items-center justify-center shrink-0 overflow-hidden">
                      {member.image ? (
                        <img src={member.image} alt={member.fullName} referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                      ) : (
                        <User className="w-5 h-5 text-luxury-gold" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <h2 className="font-display text-base font-black text-white uppercase tracking-wide truncate">
                        {member.fullName}
                      </h2>
                      <p className="font-sans text-[10px] text-gray-500 truncate">
                        {member.role || 'Member'} {member.chapter ? `• ${member.chapter}` : ''}
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={logout}
                    className="shrink-0 px-3 py-1.8 rounded border border-gray-800 bg-jet-black hover:bg-gray-900 text-gray-400 hover:text-white font-sans font-bold tracking-wider text-[10px] uppercase transition-colors flex items-center gap-1.5 cursor-pointer"
                  >
                    <LogOut className="w-3.5 h-3.5 text-luxury-gold" />
                    Logout
                  </button>
                </div>

                {mockPayments && (
                  <div className="mt-4">
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-yellow-500/10 border border-yellow-500/30 text-yellow-400 text-[9px] font-mono font-bold uppercase tracking-wider">
                      Test Mode — payments are simulated
                    </span>
                  </div>
                )}

                {/* Tabs */}
                <div className="flex gap-2 mt-5">
                  {[
                    { key: 'profile' as const, label: 'Profile', icon: User },
                    { key: 'dues' as const, label: 'Welfare Dues', icon: Wallet },
                    { key: 'events' as const, label: 'Events', icon: Ticket },
                    { key: 'bills' as const, label: 'Bills', icon: CreditCard },
                  ].map((tab) => (
                    <button
                      key={tab.key}
                      onClick={() => setActiveTab(tab.key)}
                      className={`flex items-center gap-1.5 px-3 py-2 rounded text-[10px] font-black uppercase tracking-wider transition-all cursor-pointer border ${
                        activeTab === tab.key
                          ? 'bg-luxury-gold/10 text-luxury-gold border-luxury-gold/30'
                          : 'text-gray-500 border-transparent hover:text-gray-300 hover:bg-gray-900/40'
                      }`}
                    >
                      <tab.icon className="w-3.5 h-3.5" />
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              {!member.bio && !bioNudgeDismissed && (
                <div className="px-6 sm:px-8 pt-5">
                  <div className="flex items-start gap-3 bg-luxury-gold/5 border border-luxury-gold/20 rounded p-3.5">
                    <User className="w-4 h-4 text-luxury-gold shrink-0 mt-0.5" />
                    <div className="flex-1 min-w-0">
                      <p className="text-xs text-gray-300 leading-relaxed">
                        You haven't added a bio yet — a couple of lines helps the rest of the family get to know you.
                      </p>
                      <div className="flex items-center gap-4 mt-2">
                        <button
                          onClick={() => setActiveTab('profile')}
                          className="text-[10px] font-black uppercase tracking-widest text-luxury-gold hover:opacity-80 transition-opacity cursor-pointer"
                        >
                          Add my bio
                        </button>
                        <button
                          onClick={() => setBioNudgeDismissed(true)}
                          className="text-[10px] font-black uppercase tracking-widest text-gray-600 hover:text-gray-400 transition-colors cursor-pointer"
                        >
                          Maybe later
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              <div className="p-6 sm:p-8">
                {activeTab === 'profile' && (
                  <div className="space-y-6">
                    <div className="flex flex-col gap-1.5">
                      <ImageUpload
                        value={member.image || ''}
                        onChange={handleImageChange}
                        label="Profile Picture"
                        description="PNG, JPG or WEBP up to 5MB. Visible to the whole family."
                        aspectRatio="avatar"
                      />
                      <div className="flex items-center justify-end min-h-[14px]">
                        {imageSaving && (
                          <span className="text-[10px] text-gray-500 flex items-center gap-1 font-bold uppercase tracking-wider">
                            <Loader2 className="w-3 h-3 animate-spin" /> Saving
                          </span>
                        )}
                        {imageSaved && (
                          <span className="text-[10px] text-green-400 flex items-center gap-1 font-bold uppercase tracking-wider">
                            <CheckCircle2 className="w-3 h-3" /> Saved
                          </span>
                        )}
                      </div>
                      {imageError && (
                        <div className="flex items-center gap-2 text-[10px] text-red-500 bg-red-500/10 border border-red-500/20 p-2.5 rounded">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>{imageError}</span>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">
                        Your Bio
                      </label>
                      <textarea
                        value={bioDraft}
                        onChange={(e) => setBioDraft(e.target.value)}
                        rows={5}
                        maxLength={500}
                        placeholder="Tell the family a bit about yourself..."
                        className="bg-jet-black border border-gray-800 rounded px-4 py-3 text-sm text-white focus:outline-none focus:border-luxury-gold transition-colors placeholder:text-gray-700 resize-none"
                      />
                      <div className="flex items-center justify-between mt-1">
                        <span className="font-mono text-[9px] text-gray-600">{bioDraft.length}/500</span>
                        {bioSaved && (
                          <span className="text-[10px] text-green-400 flex items-center gap-1 font-bold uppercase tracking-wider">
                            <CheckCircle2 className="w-3 h-3" /> Saved
                          </span>
                        )}
                      </div>
                    </div>

                    <button
                      onClick={handleSaveBio}
                      disabled={bioSaving}
                      className="px-5 py-2.5 bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-[10px] uppercase rounded transition-all shadow-[0_2px_10px_rgba(212,175,55,0.2)] hover:shadow-[0_2px_15px_rgba(212,175,55,0.4)] disabled:opacity-50 flex items-center gap-2 cursor-pointer"
                    >
                      {bioSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                      Save Bio
                    </button>

                    <div className="pt-6 border-t border-gray-900 space-y-4">
                      <div className="flex items-center gap-2">
                        <Briefcase className="w-3.5 h-3.5 text-luxury-gold" />
                        <h3 className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">
                          Profession, Business & Skills
                        </h3>
                      </div>
                      <p className="text-[11px] text-gray-600 leading-relaxed -mt-2">
                        Help the family know each other better and spot ways to collaborate. Visible to admins only — not shown in any member-facing directory.
                      </p>

                      <div className="flex flex-col gap-1.5">
                        <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">
                          Profession / Occupation
                        </label>
                        <input
                          type="text"
                          value={professionDraft}
                          onChange={(e) => setProfessionDraft(e.target.value)}
                          placeholder="e.g. Chartered Accountant"
                          className="bg-jet-black border border-gray-800 rounded px-4 py-2.5 text-sm text-white focus:outline-none focus:border-luxury-gold transition-colors placeholder:text-gray-700"
                        />
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">
                          Business Name
                        </label>
                        <input
                          type="text"
                          value={businessNameDraft}
                          onChange={(e) => setBusinessNameDraft(e.target.value)}
                          placeholder="e.g. Aikins & Co."
                          className="bg-jet-black border border-gray-800 rounded px-4 py-2.5 text-sm text-white focus:outline-none focus:border-luxury-gold transition-colors placeholder:text-gray-700"
                        />
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">
                          What Your Business Does
                        </label>
                        <textarea
                          value={businessDescriptionDraft}
                          onChange={(e) => setBusinessDescriptionDraft(e.target.value)}
                          rows={3}
                          maxLength={500}
                          placeholder="Briefly describe what your business offers..."
                          className="bg-jet-black border border-gray-800 rounded px-4 py-3 text-sm text-white focus:outline-none focus:border-luxury-gold transition-colors placeholder:text-gray-700 resize-none"
                        />
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-400">
                          Skills
                        </label>
                        <input
                          type="text"
                          value={skillsDraft}
                          onChange={(e) => setSkillsDraft(e.target.value)}
                          placeholder="Comma-separated, e.g. Accounting, Graphic Design, Event Planning"
                          className="bg-jet-black border border-gray-800 rounded px-4 py-2.5 text-sm text-white focus:outline-none focus:border-luxury-gold transition-colors placeholder:text-gray-700"
                        />
                      </div>

                      <div className="flex items-center gap-3">
                        <button
                          onClick={handleSaveProfessionalInfo}
                          disabled={professionalInfoSaving}
                          className="px-5 py-2.5 bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-[10px] uppercase rounded transition-all shadow-[0_2px_10px_rgba(212,175,55,0.2)] hover:shadow-[0_2px_15px_rgba(212,175,55,0.4)] disabled:opacity-50 flex items-center gap-2 cursor-pointer"
                        >
                          {professionalInfoSaving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                          Save
                        </button>
                        {professionalInfoSaved && (
                          <span className="text-[10px] text-green-400 flex items-center gap-1 font-bold uppercase tracking-wider">
                            <CheckCircle2 className="w-3 h-3" /> Saved
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="pt-6 border-t border-gray-900">
                      <button
                        onClick={() => setShowPasswordForm((v) => !v)}
                        className="flex items-center gap-2 text-[10px] font-black uppercase tracking-widest text-gray-400 hover:text-luxury-gold transition-colors cursor-pointer"
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                        {showPasswordForm ? 'Hide password form' : 'Change password'}
                      </button>

                      {showPasswordForm && (
                        <form onSubmit={handleChangePassword} className="mt-4 space-y-3 max-w-sm">
                          <input
                            type="password"
                            value={currentPassword}
                            onChange={(e) => setCurrentPassword(e.target.value)}
                            placeholder="Current password"
                            className="bg-jet-black border border-gray-800 rounded px-3 py-2.5 text-xs text-white focus:outline-none focus:border-luxury-gold w-full"
                          />
                          <input
                            type="password"
                            value={newPassword}
                            onChange={(e) => setNewPassword(e.target.value)}
                            placeholder="New password (min 8 characters)"
                            className="bg-jet-black border border-gray-800 rounded px-3 py-2.5 text-xs text-white focus:outline-none focus:border-luxury-gold w-full"
                          />
                          {passwordError && (
                            <div className="flex items-center gap-2 text-[10px] text-red-500 bg-red-500/10 border border-red-500/20 p-2.5 rounded">
                              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                              <span>{passwordError}</span>
                            </div>
                          )}
                          {passwordSuccess && (
                            <div className="flex items-center gap-2 text-[10px] text-green-400 bg-green-500/10 border border-green-500/20 p-2.5 rounded">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              <span>Password updated.</span>
                            </div>
                          )}
                          <button
                            type="submit"
                            disabled={passwordSubmitting}
                            className="px-4 py-2 rounded bg-jet-black border border-gray-800 hover:border-luxury-gold/50 text-white hover:text-luxury-gold font-sans font-black tracking-widest text-[10px] uppercase transition-all cursor-pointer disabled:opacity-50"
                          >
                            {passwordSubmitting ? 'Updating...' : 'Update Password'}
                          </button>
                        </form>
                      )}
                    </div>
                  </div>
                )}

                {activeTab === 'dues' && (
                  <div className="space-y-6">
                    <div ref={duesPanelRef} className="bg-jet-black border border-gray-900 rounded-lg p-5">
                      <div className="flex items-center justify-between flex-wrap gap-3">
                        <div>
                          <span className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-500 block mb-1">
                            Monthly Welfare Dues
                          </span>
                          <span className="font-display text-2xl font-black text-luxury-gold">
                            {member.duesAmount > 0 ? `${member.currency} ${member.duesAmount.toFixed(2)}` : 'Not configured'}
                          </span>
                        </div>
                        {/* Gated on EITHER dues type, not just Welfare Dues — this is the
                            one shared month picker both the Welfare Dues and Executive
                            Dues panels read `selectedPeriod` from (see the balance-fetch
                            effect above). Gating it on member.duesAmount alone meant an
                            executive with no separate Welfare Dues configured (duesAmount
                            === 0) had no way to navigate off the current month at all —
                            so if they owed Executive Dues from a prior month, there was
                            no control to select that month and no "Pay" button ever
                            appeared for it. */}
                        {(member.duesAmount > 0 || member.executiveDuesAmount > 0) && (
                          <div className="flex flex-col items-end gap-1">
                            <input
                              type="month"
                              value={selectedPeriod}
                              onChange={(e) => setSelectedPeriod(e.target.value)}
                              className="bg-charcoal-card border border-gray-800 rounded px-3 py-2 text-xs text-white focus:outline-none focus:border-luxury-gold"
                            />
                            {/* Nothing stops a member from picking a future month here and
                                paying it off right now — this just makes that discoverable,
                                since a bare native month-picker doesn't hint that jumping
                                forward is allowed (or why you'd want to). */}
                            <span className="text-[9px] text-gray-600 uppercase tracking-wider font-semibold">
                              Pick a month to pay dues for — past (owed) or future (in advance)
                            </span>
                          </div>
                        )}
                      </div>

                      {member.duesAmount > 0 && (
                        <div className="mt-4 pt-4 border-t border-gray-900/60">
                          <div className="flex items-center justify-between mb-3">
                            <span className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-500">
                              {formatPeriodLabel(selectedPeriod)}
                            </span>
                            <span
                              className={`text-[9px] font-black uppercase tracking-widest px-2 py-1 rounded border ${
                                duesStatusForPeriod === 'paid'
                                  ? 'bg-green-950/40 text-green-400 border-green-900/40'
                                  : duesStatusForPeriod === 'partial'
                                  ? 'bg-yellow-950/30 text-yellow-400 border-yellow-900/40'
                                  : 'bg-gray-800/60 text-gray-400 border-gray-700/40'
                              }`}
                            >
                              {duesStatusForPeriod}
                            </span>
                          </div>

                          {duesBalanceLoading ? (
                            <div className="text-[10px] text-gray-500 flex items-center gap-1.5">
                              <Loader2 className="w-3 h-3 animate-spin" /> Loading balance...
                            </div>
                          ) : duesBalance ? (
                            <p className="text-[10px] text-gray-400 font-mono mb-3">
                              {member.currency} {duesBalance.paid.toFixed(2)} of {member.currency} {duesBalance.duesAmount.toFixed(2)} paid
                              {duesBalance.remaining > 0 && ` — ${member.currency} ${duesBalance.remaining.toFixed(2)} remaining`}
                            </p>
                          ) : null}

                          {duesStatusForPeriod !== 'paid' && (
                            <div className="flex items-center gap-2">
                              <div className="flex-1">
                                <label className="font-sans text-[9px] font-black uppercase tracking-widest text-gray-500 block mb-1">
                                  Amount to pay ({member.currency})
                                </label>
                                <input
                                  type="number"
                                  min={0.01}
                                  step="0.01"
                                  max={duesBalance?.remaining || undefined}
                                  value={payAmountDraft}
                                  onChange={(e) => setPayAmountDraft(e.target.value)}
                                  placeholder="Full remaining balance"
                                  className="w-full bg-charcoal-card border border-gray-800 rounded px-3 py-2 text-xs text-white focus:outline-none focus:border-luxury-gold"
                                />
                                <p className="text-[9px] text-gray-600 mt-1">
                                  Leave as-is to pay the full balance, or lower it to pay in installments.
                                </p>
                              </div>
                              <button
                                onClick={handlePayDues}
                                disabled={duesPaying || duesBalanceLoading || !duesBalance || duesBalance.remaining <= 0}
                                className="px-4 py-2.5 rounded bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-[10px] uppercase transition-all shadow-[0_2px_10px_rgba(212,175,55,0.2)] disabled:opacity-50 flex items-center gap-1.5 cursor-pointer shrink-0 self-end"
                              >
                                {duesPaying ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wallet className="w-3.5 h-3.5" />}
                                Pay
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {duesError && (
                        <div className="flex items-center gap-2 text-xs text-red-500 bg-red-500/10 border border-red-500/20 p-3 rounded mt-4">
                          <AlertCircle className="w-4 h-4 shrink-0" />
                          <span>{duesError}</span>
                        </div>
                      )}
                    </div>

                    <div>
                      <h4 className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-500 mb-3">
                        Payment History
                      </h4>
                      {duesLoading ? (
                        <div className="py-10 text-center text-gray-500 text-xs flex flex-col items-center gap-2">
                          <Loader2 className="w-5 h-5 animate-spin text-luxury-gold/50" />
                          Loading...
                        </div>
                      ) : duesHistory.length === 0 ? (
                        <div className="py-10 text-center text-gray-500 text-xs">No dues payments yet.</div>
                      ) : (
                        <div className="space-y-2">
                          {duesHistory.map((d) => (
                            <div key={d.id} className="flex items-center justify-between bg-jet-black border border-gray-900 rounded p-3">
                              <div>
                                <span className="font-sans text-xs font-bold text-white block">{formatPeriodLabel(d.period)}</span>
                                <span className="font-mono text-[10px] text-gray-500">
                                  {d.currency} {d.amount.toFixed(2)}
                                  {d.channel && ` · ${formatChannel(d.channel)}`}
                                </span>
                              </div>
                              <div className="flex items-center gap-2">
                                {d.status !== 'success' && (
                                  <button
                                    type="button"
                                    onClick={() => jumpToPeriod(d.period, duesPanelRef)}
                                    className="text-[9px] font-sans font-black uppercase tracking-widest text-luxury-gold hover:text-white px-2 py-1 rounded border border-luxury-gold/30 hover:border-luxury-gold/60 transition-colors cursor-pointer"
                                  >
                                    Pay
                                  </button>
                                )}
                                <span className={`text-[9px] font-black uppercase tracking-widest px-2 py-1 rounded border ${statusBadgeClass(d.status)}`}>
                                  {d.status}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Executive Dues — a second, separate recurring charge billed on
                        top of Welfare Dues above; only shown at all to members flagged
                        as executives (executiveDuesAmount > 0). */}
                    {member.executiveDuesAmount > 0 && (
                      <>
                        <div ref={execDuesPanelRef} className="bg-jet-black border border-luxury-gold/20 rounded-lg p-5">
                          <div className="flex items-center justify-between flex-wrap gap-3">
                            <div>
                              <span className="font-sans text-[10px] font-black uppercase tracking-widest text-luxury-gold flex items-center gap-1.5 mb-1">
                                <Crown className="w-3 h-3" /> Executive Dues
                              </span>
                              <span className="font-display text-2xl font-black text-luxury-gold">
                                {member.currency} {member.executiveDuesAmount.toFixed(2)}
                              </span>
                            </div>
                          </div>

                          <div className="mt-4 pt-4 border-t border-gray-900/60">
                            <div className="flex items-center justify-between mb-3">
                              <span className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-500">
                                {formatPeriodLabel(selectedPeriod)}
                              </span>
                              <span
                                className={`text-[9px] font-black uppercase tracking-widest px-2 py-1 rounded border ${
                                  execDuesStatusForPeriod === 'paid'
                                    ? 'bg-green-950/40 text-green-400 border-green-900/40'
                                    : execDuesStatusForPeriod === 'partial'
                                    ? 'bg-yellow-950/30 text-yellow-400 border-yellow-900/40'
                                    : 'bg-gray-800/60 text-gray-400 border-gray-700/40'
                                }`}
                              >
                                {execDuesStatusForPeriod}
                              </span>
                            </div>

                            {execDuesBalanceLoading ? (
                              <div className="text-[10px] text-gray-500 flex items-center gap-1.5">
                                <Loader2 className="w-3 h-3 animate-spin" /> Loading balance...
                              </div>
                            ) : execDuesBalance ? (
                              <p className="text-[10px] text-gray-400 font-mono mb-3">
                                {member.currency} {execDuesBalance.paid.toFixed(2)} of {member.currency} {execDuesBalance.duesAmount.toFixed(2)} paid
                                {execDuesBalance.remaining > 0 && ` — ${member.currency} ${execDuesBalance.remaining.toFixed(2)} remaining`}
                              </p>
                            ) : null}

                            {execDuesStatusForPeriod !== 'paid' && (
                              <div className="flex items-center gap-2">
                                <div className="flex-1">
                                  <label className="font-sans text-[9px] font-black uppercase tracking-widest text-gray-500 block mb-1">
                                    Amount to pay ({member.currency})
                                  </label>
                                  <input
                                    type="number"
                                    min={0.01}
                                    step="0.01"
                                    max={execDuesBalance?.remaining || undefined}
                                    value={execPayAmountDraft}
                                    onChange={(e) => setExecPayAmountDraft(e.target.value)}
                                    placeholder="Full remaining balance"
                                    className="w-full bg-charcoal-card border border-gray-800 rounded px-3 py-2 text-xs text-white focus:outline-none focus:border-luxury-gold"
                                  />
                                </div>
                                <button
                                  onClick={handlePayExecutiveDues}
                                  disabled={execDuesPaying || execDuesBalanceLoading || !execDuesBalance || execDuesBalance.remaining <= 0}
                                  className="px-4 py-2.5 rounded bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-[10px] uppercase transition-all shadow-[0_2px_10px_rgba(212,175,55,0.2)] disabled:opacity-50 flex items-center gap-1.5 cursor-pointer shrink-0 self-end"
                                >
                                  {execDuesPaying ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Crown className="w-3.5 h-3.5" />}
                                  Pay
                                </button>
                              </div>
                            )}
                          </div>

                          {execDuesError && (
                            <div className="flex items-center gap-2 text-xs text-red-500 bg-red-500/10 border border-red-500/20 p-3 rounded mt-4">
                              <AlertCircle className="w-4 h-4 shrink-0" />
                              <span>{execDuesError}</span>
                            </div>
                          )}
                        </div>

                        <div>
                          <h4 className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-500 mb-3">
                            Executive Dues History
                          </h4>
                          {execDuesHistory.length === 0 ? (
                            <div className="py-10 text-center text-gray-500 text-xs">No executive dues payments yet.</div>
                          ) : (
                            <div className="space-y-2">
                              {execDuesHistory.map((d) => (
                                <div key={d.id} className="flex items-center justify-between bg-jet-black border border-gray-900 rounded p-3">
                                  <div>
                                    <span className="font-sans text-xs font-bold text-white block">{formatPeriodLabel(d.period)}</span>
                                    <span className="font-mono text-[10px] text-gray-500">
                                      {d.currency} {d.amount.toFixed(2)}
                                      {d.channel && ` · ${formatChannel(d.channel)}`}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-2">
                                    {d.status !== 'success' && (
                                      <button
                                        type="button"
                                        onClick={() => jumpToPeriod(d.period, execDuesPanelRef)}
                                        className="text-[9px] font-sans font-black uppercase tracking-widest text-luxury-gold hover:text-white px-2 py-1 rounded border border-luxury-gold/30 hover:border-luxury-gold/60 transition-colors cursor-pointer"
                                      >
                                        Pay
                                      </button>
                                    )}
                                    <span className={`text-[9px] font-black uppercase tracking-widest px-2 py-1 rounded border ${statusBadgeClass(d.status)}`}>
                                      {d.status}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                )}

                {activeTab === 'events' && (
                  <div className="space-y-8">
                    <div>
                      <h4 className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-500 mb-3">
                        Upcoming Events
                      </h4>
                      {events && events.length > 0 ? (
                        <div className="space-y-3">
                          {events.map((event) => (
                            <div key={event.id} className="bg-jet-black border border-gray-900 rounded-lg p-4">
                              <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0">
                                  <h5 className="font-sans text-sm font-black text-white truncate">{event.title}</h5>
                                  <div className="mt-1.5 space-y-1 text-[10px] text-gray-500 font-mono">
                                    <div className="flex items-center gap-1.5">
                                      <Calendar className="w-3 h-3 text-luxury-gold/70 shrink-0" />
                                      <span>{event.date}</span>
                                      {event.time && (
                                        <>
                                          <Clock className="w-3 h-3 text-luxury-gold/70 shrink-0 ml-2" />
                                          <span>{event.time}</span>
                                        </>
                                      )}
                                    </div>
                                    {event.location && (
                                      <div className="flex items-center gap-1.5">
                                        <MapPin className="w-3 h-3 text-luxury-gold/70 shrink-0" />
                                        <span className="truncate">{event.location}</span>
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </div>

                              {errorById[event.id] && (
                                <div className="flex items-center gap-1.5 text-[10px] text-red-500 bg-red-500/10 border border-red-500/20 p-2 rounded mt-3">
                                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                  <span>{errorById[event.id]}</span>
                                </div>
                              )}
                              {rsvpErrorById[event.id] && (
                                <div className="flex items-center gap-1.5 text-[10px] text-red-500 bg-red-500/10 border border-red-500/20 p-2 rounded mt-3">
                                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                  <span>{rsvpErrorById[event.id]}</span>
                                </div>
                              )}

                              <div className="mt-3">
                                {(event.price && event.price > 0) || (event.priceTiers && event.priceTiers.length > 0) ? (
                                  paidEventIds.has(event.id) ? (
                                    <div className="space-y-1.5">
                                      <div className="w-full py-2.5 rounded bg-green-950/20 border border-green-900/40 text-green-400 font-sans font-black tracking-widest text-[10px] uppercase flex items-center justify-center gap-2">
                                        <CheckCircle2 className="w-3.5 h-3.5" />
                                        Registered
                                      </div>
                                      {event.checkInEnabled && (
                                        <button
                                          onClick={() => handleViewMemberTicket(event)}
                                          disabled={ticketLoadingId === event.id}
                                          className="w-full py-2 rounded border border-luxury-gold/30 hover:border-luxury-gold/60 text-luxury-gold font-sans font-black tracking-widest text-[9px] uppercase transition-colors cursor-pointer flex items-center justify-center gap-1.5 disabled:opacity-60"
                                        >
                                          {ticketLoadingId === event.id ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
                                          View Ticket
                                        </button>
                                      )}
                                      {ticketErrorById[event.id] && (
                                        <p className="text-[9px] text-red-500 text-center">{ticketErrorById[event.id]}</p>
                                      )}
                                    </div>
                                  ) : (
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
                                        className="w-full py-2.5 rounded bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-[10px] uppercase transition-all shadow-[0_2px_10px_rgba(212,175,55,0.2)] cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60"
                                      >
                                        {payingId === event.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CreditCard className="w-3.5 h-3.5" />}
                                        {progressByEventId[event.id]?.paid > 0
                                          ? `Pay Remaining — ${event.currency || 'GHS'} ${(progressByEventId[event.id].remaining ?? 0).toFixed(2)}`
                                          : `${event.payButtonText || 'Make Payments'} — ${event.priceTiers && event.priceTiers.length > 0 ? 'From ' : ''}${event.currency || 'GHS'} ${(event.priceTiers && event.priceTiers.length > 0 ? Math.min(...event.priceTiers.map((t) => Number(t.minAmount) || 0)) : event.price || 0).toFixed(2)}`}
                                      </button>
                                    </div>
                                  )
                                ) : rsvpByEventId[event.id] ? (
                                  <div className="flex items-center gap-2">
                                    <div className={`flex-1 py-2.5 rounded border font-sans font-black tracking-widest text-[10px] uppercase flex items-center justify-center gap-2 ${
                                      rsvpByEventId[event.id] === 'yes' ? 'bg-green-950/20 border-green-900/40 text-green-400'
                                      : rsvpByEventId[event.id] === 'no' ? 'bg-red-950/20 border-red-900/40 text-red-400'
                                      : 'bg-yellow-950/20 border-yellow-900/40 text-yellow-400'
                                    }`}>
                                      <CheckCircle2 className="w-3.5 h-3.5" />
                                      {RSVP_LABEL[rsvpByEventId[event.id]]}
                                    </div>
                                    <button
                                      onClick={() => setRsvpPopupEventId(event.id)}
                                      className="shrink-0 px-3 py-2.5 rounded border border-gray-800 hover:border-luxury-gold/50 text-gray-400 hover:text-luxury-gold text-[9px] font-sans font-black uppercase tracking-widest transition-colors cursor-pointer"
                                    >
                                      Change
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    onClick={() => setRsvpPopupEventId(event.id)}
                                    disabled={rsvpSubmittingId === event.id}
                                    className="w-full py-2.5 rounded bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-[10px] uppercase transition-all shadow-[0_2px_10px_rgba(212,175,55,0.2)] cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60"
                                  >
                                    {rsvpSubmittingId === event.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                                    Confirm Attendance
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="py-10 text-center text-gray-500 text-xs flex flex-col items-center gap-2 bg-jet-black border border-gray-900 rounded-lg">
                          <Calendar className="w-8 h-8 text-luxury-gold/25" />
                          No upcoming events scheduled right now.
                        </div>
                      )}
                    </div>

                    <div>
                      <h4 className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-500 mb-3">
                        Your Paid Event Registrations
                      </h4>
                      {eventPaymentsLoading ? (
                        <div className="py-10 text-center text-gray-500 text-xs flex flex-col items-center gap-2">
                          <Loader2 className="w-5 h-5 animate-spin text-luxury-gold/50" />
                          Loading...
                        </div>
                      ) : eventPayments.length === 0 ? (
                        <div className="py-10 text-center text-gray-500 text-xs flex flex-col items-center gap-2">
                          <Calendar className="w-8 h-8 text-luxury-gold/25" />
                          No paid event registrations yet. Pay for a paid event above to see it here.
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {eventPayments.map((p) => (
                            <div key={p.id} className="flex items-center justify-between bg-jet-black border border-gray-900 rounded p-3">
                              <div className="min-w-0">
                                <span className="font-sans text-xs font-bold text-white block truncate">{p.eventTitle}</span>
                                <span className="font-mono text-[10px] text-gray-500">
                                  {p.currency} {p.amount.toFixed(2)}
                                  {p.channel && ` · ${formatChannel(p.channel)}`}
                                </span>
                              </div>
                              <span className={`text-[9px] font-black uppercase tracking-widest px-2 py-1 rounded border shrink-0 ml-3 ${statusBadgeClass(p.status)}`}>
                                {p.status}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {activeTab === 'bills' && (() => {
                  const outstanding = bills.filter((b) => b.status !== 'success');
                  const paid = bills.filter((b) => b.status === 'success');
                  return (
                    <div className="space-y-8">
                      {billsError && (
                        <div className="flex items-center gap-2 text-xs text-red-500 bg-red-500/10 border border-red-500/20 p-3 rounded">
                          <AlertCircle className="w-4 h-4 shrink-0" />
                          <span>{billsError}</span>
                        </div>
                      )}

                      <div>
                        <h4 className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-500 mb-3">
                          Outstanding Bills
                        </h4>
                        {billsLoading ? (
                          <div className="py-10 text-center text-gray-500 text-xs flex flex-col items-center gap-2">
                            <Loader2 className="w-5 h-5 animate-spin text-luxury-gold/50" />
                            Loading...
                          </div>
                        ) : outstanding.length === 0 ? (
                          <div className="py-10 text-center text-gray-500 text-xs flex flex-col items-center gap-2 bg-jet-black border border-gray-900 rounded-lg">
                            <CreditCard className="w-8 h-8 text-luxury-gold/25" />
                            You're all caught up — no outstanding bills right now.
                          </div>
                        ) : (
                          <div className="space-y-3">
                            {outstanding.map((bill) => (
                              <div key={bill.id} className="bg-jet-black border border-gray-900 rounded-lg p-4">
                                <div className="flex items-center justify-between gap-3">
                                  <div className="min-w-0">
                                    <span className="font-sans text-sm font-black text-white block truncate">{bill.label}</span>
                                    <span className="font-mono text-xs text-luxury-gold">
                                      {bill.currency} {bill.amount.toFixed(2)}
                                    </span>
                                  </div>
                                  <button
                                    onClick={() => handlePayBill(bill)}
                                    disabled={payingBillId === bill.id}
                                    className="px-4 py-2.5 rounded bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-[10px] uppercase transition-all shadow-[0_2px_10px_rgba(212,175,55,0.2)] disabled:opacity-50 flex items-center gap-1.5 cursor-pointer shrink-0"
                                  >
                                    {payingBillId === bill.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CreditCard className="w-3.5 h-3.5" />}
                                    Pay
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      <div>
                        <h4 className="font-sans text-[10px] font-black uppercase tracking-widest text-gray-500 mb-3">
                          Bill Payment History
                        </h4>
                        {paid.length === 0 ? (
                          <div className="py-10 text-center text-gray-500 text-xs">No paid bills yet.</div>
                        ) : (
                          <div className="space-y-2">
                            {paid.map((bill) => (
                              <div key={bill.id} className="flex items-center justify-between bg-jet-black border border-gray-900 rounded p-3">
                                <div className="min-w-0">
                                  <span className="font-sans text-xs font-bold text-white block truncate">{bill.label}</span>
                                  <span className="font-mono text-[10px] text-gray-500">
                                    {bill.currency} {bill.amount.toFixed(2)}
                                    {bill.channel && ` · ${formatChannel(bill.channel)}`}
                                  </span>
                                </div>
                                <span className={`text-[9px] font-black uppercase tracking-widest px-2 py-1 rounded border shrink-0 ml-3 ${statusBadgeClass(bill.status)}`}>
                                  {bill.status}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}
              </div>
            </div>
          )}
        </motion.div>

        {/* RSVP Yes/No/Maybe popup for free events */}
        {rsvpPopupEventId && (() => {
          const rsvpEvent = events.find((ev) => ev.id === rsvpPopupEventId);
          if (!rsvpEvent) return null;
          return (
            <div
              className="fixed inset-0 z-[80] flex items-center justify-center p-4 bg-black/90 backdrop-blur-md"
              onClick={() => setRsvpPopupEventId(null)}
            >
              <motion.div
                initial={{ opacity: 0, y: 20, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                onClick={(e) => e.stopPropagation()}
                className="bg-charcoal-card border border-luxury-gold/40 max-w-sm w-full rounded-lg p-6 relative shadow-[0_20px_50px_rgba(0,0,0,0.95)]"
              >
                <button
                  onClick={() => setRsvpPopupEventId(null)}
                  className="absolute top-3 right-3 text-gray-500 hover:text-white transition-colors cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
                <h3 className="font-display text-sm font-black text-luxury-gold uppercase tracking-widest mb-1">
                  Confirm Attendance
                </h3>
                <p className="font-sans text-white text-sm font-bold mb-6 leading-snug">{rsvpEvent.title}</p>
                <div className="grid grid-cols-1 gap-2.5">
                  {(['yes', 'maybe', 'no'] as EventRsvpResponse[]).map((choice) => (
                    <button
                      key={choice}
                      onClick={async () => {
                        setRsvpPopupEventId(null);
                        await rsvpForEvent(rsvpEvent.id, choice);
                      }}
                      className={`w-full py-3 rounded border font-sans font-black tracking-widest text-xs uppercase transition-colors cursor-pointer flex items-center justify-center gap-2 ${
                        choice === 'yes' ? 'bg-green-950/20 border-green-900/40 hover:border-green-500/60 text-green-400'
                        : choice === 'no' ? 'bg-red-950/20 border-red-900/40 hover:border-red-500/60 text-red-400'
                        : 'bg-yellow-950/20 border-yellow-900/40 hover:border-yellow-500/60 text-yellow-400'
                      }`}
                    >
                      {choice === 'yes' ? <CheckCircle2 className="w-4 h-4" /> : choice === 'no' ? <X className="w-4 h-4" /> : <Clock className="w-4 h-4" />}
                      {RSVP_LABEL[choice]}
                    </button>
                  ))}
                </div>
              </motion.div>
            </div>
          );
        })()}

        {/* Event payment checkout (flat price or tiered, full or installment) */}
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

        {viewingTicket && <EventTicketModal ticket={viewingTicket} onClose={() => setViewingTicket(null)} />}
      </div>
    </AnimatePresence>
  );
}
