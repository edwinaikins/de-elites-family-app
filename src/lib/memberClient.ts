import { MemberAccount, MemberProfileUpdate, WelfareDuesPayment, EventPayment, MemberBill, EventRsvp, EventRsvpResponse, AdminEventRsvp, PaymentInitResponse, DuesBalance, AdminPaymentRecord, ManualPaymentInput, AdminPaymentUpdate, MemberSignupRequest, Expenditure, ExpenditureInput, DefaultersReport, FinancialSummaryReport, MemberStatementReport, GeneralMeetingFeedback, GeneralMeetingFeedbackInput } from '../types';

async function handleJson<T>(res: Response): Promise<T> {
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || `Request failed: ${res.statusText}`);
  }
  return result.data as T;
}

function authHeaders(token: string): HeadersInit {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

export async function memberLogin(username: string, password: string): Promise<{ token: string; member: MemberAccount }> {
  const res = await fetch('/api/member/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  return handleJson(res);
}

export async function fetchMyProfile(token: string): Promise<MemberAccount> {
  const res = await fetch('/api/member/me', { headers: authHeaders(token) });
  return handleJson(res);
}

export async function updateMyProfile(token: string, update: MemberProfileUpdate): Promise<MemberAccount> {
  const res = await fetch('/api/member/me', {
    method: 'PATCH',
    headers: authHeaders(token),
    body: JSON.stringify(update),
  });
  return handleJson(res);
}

export async function changeMyPassword(token: string, currentPassword: string, newPassword: string): Promise<void> {
  const res = await fetch('/api/member/change-password', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  await handleJson(res);
}

export async function fetchMyDuesHistory(token: string): Promise<WelfareDuesPayment[]> {
  const res = await fetch('/api/member/dues-history', { headers: authHeaders(token) });
  return handleJson(res);
}

export async function fetchMyEventPayments(token: string): Promise<EventPayment[]> {
  const res = await fetch('/api/member/event-payments', { headers: authHeaders(token) });
  return handleJson(res);
}

// `amount` is optional — omit it (or leave undefined) to pay off the full
// remaining balance for the period; pass a smaller number to make a
// partial/installment payment. The server re-validates it against what's
// actually still owed either way.
export async function initializeDuesPayment(token: string, period: string, amount?: number): Promise<PaymentInitResponse> {
  const res = await fetch('/api/payments/dues/initialize', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ period, amount }),
  });
  return handleJson(res);
}

export async function fetchMyDuesBalance(token: string, period: string): Promise<DuesBalance> {
  const res = await fetch(`/api/member/dues-balance/${encodeURIComponent(period)}`, { headers: authHeaders(token) });
  return handleJson(res);
}

// tierId/amount are only needed for a tiered ("minimum contribution")
// event — see EliteEvent.priceTiers — where the member picks a category
// and pays any amount at or above its minimum; omit both for a flat-price
// event, where the server charges event.price as before.
export async function initializeEventPayment(
  token: string,
  eventId: string,
  tierId?: string,
  amount?: number
): Promise<PaymentInitResponse> {
  const res = await fetch('/api/payments/event/initialize', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ eventId, tierId, amount }),
  });
  return handleJson(res);
}

// QR check-in ticket for a fully-paid event (see EliteEvent.checkInEnabled)
// — generated lazily server-side the first time it's asked for, so calling
// this again later always returns the same token. Throws if the member
// isn't fully paid yet, or the event doesn't use check-in.
export interface EventTicket {
  token: string;
  name: string;
  eventTitle: string;
  tierLabel: string | null;
  paid: number;
  target: number | null;
}

export async function fetchEventTicket(token: string, eventId: string): Promise<EventTicket> {
  const res = await fetch(`/api/payments/events/${encodeURIComponent(eventId)}/ticket`, { headers: authHeaders(token) });
  return handleJson(res);
}

// --- Executive Dues ---
// A second, separate recurring dues stream billed on top of regular welfare
// dues — only members with executiveDuesAmount > 0 owe anything. Same
// balance/history/pay shape as regular dues above, just its own endpoints.

export async function fetchMyExecutiveDuesHistory(token: string): Promise<WelfareDuesPayment[]> {
  const res = await fetch('/api/member/executive-dues-history', { headers: authHeaders(token) });
  return handleJson(res);
}

export async function fetchMyExecutiveDuesBalance(token: string, period: string): Promise<DuesBalance> {
  const res = await fetch(`/api/member/executive-dues-balance/${encodeURIComponent(period)}`, { headers: authHeaders(token) });
  return handleJson(res);
}

export async function initializeExecutiveDuesPayment(token: string, period: string, amount?: number): Promise<PaymentInitResponse> {
  const res = await fetch('/api/payments/executive-dues/initialize', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ period, amount }),
  });
  return handleJson(res);
}

// --- One-off bills ---
// A single non-recurring charge an admin created for this member (see
// createBill below) — separate from any recurring dues cycle.

export async function fetchMyBills(token: string): Promise<MemberBill[]> {
  const res = await fetch('/api/member/bills', { headers: authHeaders(token) });
  return handleJson(res);
}

export async function initializeBillPayment(token: string, billId: string): Promise<PaymentInitResponse> {
  const res = await fetch('/api/payments/bill/initialize', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ billId }),
  });
  return handleJson(res);
}

// --- Event RSVPs (free events only) ---

export async function fetchMyRsvps(token: string): Promise<EventRsvp[]> {
  const res = await fetch('/api/member/rsvps', { headers: authHeaders(token) });
  return handleJson(res);
}

export async function submitRsvp(token: string, eventId: string, response: EventRsvpResponse): Promise<EventRsvp> {
  const res = await fetch(`/api/events/${encodeURIComponent(eventId)}/rsvp`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ response }),
  });
  return handleJson(res);
}

export async function fetchEventRsvpsAdmin(eventId: string): Promise<AdminEventRsvp[]> {
  const res = await fetch(`/api/admin/events/${encodeURIComponent(eventId)}/rsvps`);
  return handleJson(res);
}

// `channel` (e.g. "card" / "mobile_money") is only ever honored by the
// server for mock payments — for real payments the channel always comes
// from Paystack's own verify response, so passing it here for a real
// payment is simply ignored server-side.
export async function verifyPayment(
  token: string,
  reference: string,
  channel?: string
): Promise<{ type: 'dues' | 'event' | 'executive-dues' | 'bill' }> {
  const res = await fetch('/api/payments/verify', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ reference, channel }),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || 'Payment verification failed.');
  }
  return { type: result.type };
}

// --- Admin: member account management ---

export async function fetchAllMemberAccounts(): Promise<MemberAccount[]> {
  const res = await fetch('/api/admin/members');
  return handleJson(res);
}

// The server also attempts to email the new member their username +
// temporary password + login instructions — emailSent/mailMock report
// whether that actually went out (mailMock === true means it was only
// logged server-side, e.g. no SMTP configured yet) so the caller can tell
// the admin whether they need to share the credentials some other way.
export async function createMemberAccount(payload: {
  fullName: string;
  username: string;
  email: string;
  password: string;
  phone?: string;
  duesAmount?: number;
  executiveDuesAmount?: number;
  currency?: string;
  chapter?: string;
  role?: string;
}): Promise<{ member: MemberAccount; emailSent: boolean; mailMock: boolean }> {
  const res = await fetch('/api/admin/members', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || 'Failed to create member account');
  }
  return { member: result.data as MemberAccount, emailSent: !!result.emailSent, mailMock: !!result.mailMock };
}

// emailSent is only meaningful when `update.resetPassword` was set — that's
// the only case where the server attempts to send an email (a new temporary
// password the member needs to know about). It's `undefined` otherwise.
export async function updateMemberAccount(
  id: string,
  update: Partial<{
    fullName: string;
    username: string;
    chapter: string;
    role: string;
    phone: string;
    duesAmount: number;
    executiveDuesAmount: number;
    currency: string;
    status: string;
    resetPassword: string;
  }>
): Promise<{ member: MemberAccount; emailSent?: boolean; mailMock: boolean }> {
  const res = await fetch(`/api/admin/members/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(update),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || 'Failed to update member account');
  }
  return { member: result.data as MemberAccount, emailSent: result.emailSent, mailMock: !!result.mailMock };
}

export async function deleteMemberAccount(id: string): Promise<void> {
  const res = await fetch(`/api/admin/members/${encodeURIComponent(id)}`, { method: 'DELETE' });
  await handleJson(res);
}

// Resends login credentials (a fresh temporary password) to an existing
// member over both email and WhatsApp — the admin-side fix for exactly the
// "email went out but the WhatsApp DM didn't" situation (e.g. the bot's
// WhatsApp connection was down at that moment). whatsappAttempted tells the
// caller whether there was even a phone number on file to try, separately
// from whether that attempt actually succeeded (whatsappSent).
export async function resendMemberCredentials(
  id: string
): Promise<{ member: MemberAccount; emailSent: boolean; mailMock: boolean; whatsappSent: boolean; whatsappAttempted: boolean }> {
  const res = await fetch(`/api/admin/members/${encodeURIComponent(id)}/resend-credentials`, { method: 'POST' });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || 'Failed to resend credentials');
  }
  return {
    member: result.data as MemberAccount,
    emailSent: !!result.emailSent,
    mailMock: !!result.mailMock,
    whatsappSent: !!result.whatsappSent,
    whatsappAttempted: !!result.whatsappAttempted,
  };
}

// --- Member-facing: forgot password ---
// Public (no token) by necessity — this is for a member who can't log in.
// Always resolves with the same generic message whether or not the
// username exists (see the server-side comment on this endpoint for why),
// so this never throws just because the username wasn't found.
export async function requestMemberPasswordReset(username: string): Promise<string> {
  const res = await fetch('/api/member/forgot-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username }),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || 'Something went wrong. Please try again.');
  }
  return result.message as string;
}

// --- Member Portal account signup requests (WhatsApp self-registration) ---
// A member submits one of these via the WhatsApp bot's JOIN flow. Approving
// is what actually creates the real member account and sends login
// details; rejecting just lets the member know via WhatsApp DM.

export async function fetchSignupRequests(): Promise<MemberSignupRequest[]> {
  const res = await fetch('/api/admin/signup-requests');
  return handleJson(res);
}

// emailSent/mailMock/whatsappSent report which of the two delivery channels
// actually got the new member's login details to them — same "best-effort,
// tell the admin what happened" pattern as createMemberAccount above.
export async function approveSignupRequest(
  id: string
): Promise<{ member: MemberAccount; emailSent: boolean; mailMock: boolean; whatsappSent: boolean }> {
  const res = await fetch(`/api/admin/signup-requests/${encodeURIComponent(id)}/approve`, { method: 'POST' });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || 'Failed to approve signup request');
  }
  return {
    member: result.data as MemberAccount,
    emailSent: !!result.emailSent,
    mailMock: !!result.mailMock,
    whatsappSent: !!result.whatsappSent,
  };
}

export async function rejectSignupRequest(id: string): Promise<MemberSignupRequest> {
  const res = await fetch(`/api/admin/signup-requests/${encodeURIComponent(id)}/reject`, { method: 'POST' });
  return handleJson(res);
}

export async function deleteSignupRequest(id: string): Promise<void> {
  const res = await fetch(`/api/admin/signup-requests/${encodeURIComponent(id)}`, { method: 'DELETE' });
  await handleJson(res);
}

export async function fetchMemberDuesHistoryAdmin(id: string): Promise<WelfareDuesPayment[]> {
  const res = await fetch(`/api/admin/members/${encodeURIComponent(id)}/dues`);
  return handleJson(res);
}

export async function fetchMemberEventPaymentsAdmin(id: string): Promise<EventPayment[]> {
  const res = await fetch(`/api/admin/members/${encodeURIComponent(id)}/event-payments`);
  return handleJson(res);
}

export async function fetchMemberExecutiveDuesHistoryAdmin(id: string): Promise<WelfareDuesPayment[]> {
  const res = await fetch(`/api/admin/members/${encodeURIComponent(id)}/executive-dues`);
  return handleJson(res);
}

export async function fetchMemberBillsAdmin(id: string): Promise<MemberBill[]> {
  const res = await fetch(`/api/admin/members/${encodeURIComponent(id)}/bills`);
  return handleJson(res);
}

// --- Admin: reconciliation ---

export async function fetchAllPaymentsAdmin(): Promise<AdminPaymentRecord[]> {
  const res = await fetch('/api/admin/payments');
  return handleJson(res);
}

export async function createManualPayment(input: ManualPaymentInput): Promise<AdminPaymentRecord> {
  const res = await fetch('/api/admin/payments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return handleJson(res);
}

// Admin convenience: pull up (and lazily issue) the QR check-in ticket for
// any successful event payment row, including a guest entry with no email
// on file — the public self-service ticket views (fetchEventTicket /
// fetchGuestEventProgress) both need an identity the payer supplies
// themselves, which a manually-logged guest payment may not have. Lets an
// admin view/download a guest's ticket and forward it to them directly
// (e.g. over WhatsApp) instead.
export interface AdminEventTicket {
  token: string;
  name: string;
  eventTitle: string;
  tierLabel: string | null;
  paid: number;
  target: number | null;
}

export async function fetchAdminEventTicket(paymentId: string): Promise<AdminEventTicket> {
  const res = await fetch(`/api/admin/payments/event/${encodeURIComponent(paymentId)}/ticket`);
  return handleJson(res);
}

// Reverts a mistaken/accidental door-staff scan (see AdminPaymentRecord.
// checkedInAt) — clears the check-in time so the next real scan sets it
// fresh.
export async function undoAdminCheckIn(paymentId: string): Promise<void> {
  const res = await fetch(`/api/admin/payments/event/${encodeURIComponent(paymentId)}/undo-checkin`, { method: 'POST' });
  await handleJson(res);
}

// Every successful event-payment's QR ticket for one event in a single
// call — used to bulk-generate/download tickets ahead of an event rather
// than pulling each one up individually.
export interface EventTicketListItem {
  id: string;
  name: string;
  tierLabel: string | null;
  paid: number;
  target: number | null;
  checkedIn: boolean;
  token: string;
}

export async function fetchAdminEventTicketList(eventId: string): Promise<{ eventTitle: string; tickets: EventTicketListItem[] }> {
  const res = await fetch(`/api/admin/events/${encodeURIComponent(eventId)}/tickets`);
  return handleJson(res);
}

export async function deleteAdminPayment(type: 'dues' | 'event' | 'executive-dues' | 'bill', id: string): Promise<void> {
  const res = await fetch(`/api/admin/payments/${type}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  await handleJson(res);
}

// Editing a manually-logged payment (see AdminPaymentUpdate). Only offered
// in the CMS for a payment that was logged manually in the first place —
// a real Paystack payment is rejected server-side.
export async function updateAdminPayment(
  type: 'dues' | 'event' | 'executive-dues' | 'bill',
  id: string,
  update: AdminPaymentUpdate
): Promise<AdminPaymentRecord> {
  const res = await fetch(`/api/admin/payments/${type}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(update),
  });
  return handleJson(res);
}

// --- Admin: one-off bills ---
// Separate from the manual-payment-log mechanism above (which only ever
// records something that's already been paid) — a bill starts out UNPAID,
// admin-created, and the member pays it themselves from their portal (or an
// admin marks it paid manually later via updateBill's markPaidChannel).

export async function createBill(input: {
  memberIds: string[];
  label: string;
  amount: number;
  currency?: string;
}): Promise<MemberBill[]> {
  const res = await fetch('/api/admin/bills', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return handleJson(res);
}

export async function updateBill(
  id: string,
  update: Partial<{ label: string; amount: number; markPaidChannel: string }>
): Promise<MemberBill> {
  const res = await fetch(`/api/admin/bills/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(update),
  });
  return handleJson(res);
}

export async function deleteBill(id: string): Promise<void> {
  const res = await fetch(`/api/admin/bills/${encodeURIComponent(id)}`, { method: 'DELETE' });
  await handleJson(res);
}

// --- Admin: expenditure ---

export async function fetchExpenditures(): Promise<Expenditure[]> {
  const res = await fetch('/api/admin/expenditures');
  return handleJson(res);
}

export async function createExpenditure(input: ExpenditureInput): Promise<Expenditure> {
  const res = await fetch('/api/admin/expenditures', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return handleJson(res);
}

export async function updateExpenditure(id: string, update: ExpenditureInput): Promise<Expenditure> {
  const res = await fetch(`/api/admin/expenditures/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(update),
  });
  return handleJson(res);
}

export async function deleteExpenditure(id: string): Promise<void> {
  const res = await fetch(`/api/admin/expenditures/${encodeURIComponent(id)}`, { method: 'DELETE' });
  await handleJson(res);
}

// --- First General Meeting feedback ---

export async function submitGeneralMeetingFeedback(input: GeneralMeetingFeedbackInput): Promise<GeneralMeetingFeedback> {
  const res = await fetch('/api/general-meeting-feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  return handleJson(res);
}

export async function fetchGeneralMeetingFeedback(): Promise<GeneralMeetingFeedback[]> {
  const res = await fetch('/api/admin/general-meeting-feedback');
  return handleJson(res);
}

export async function deleteGeneralMeetingFeedback(id: string): Promise<void> {
  const res = await fetch(`/api/admin/general-meeting-feedback/${encodeURIComponent(id)}`, { method: 'DELETE' });
  await handleJson(res);
}

// --- Admin: reports ---

export async function fetchDefaultersReport(period: string, kind: 'welfare' | 'executive'): Promise<DefaultersReport> {
  const res = await fetch(`/api/admin/reports/defaulters?period=${encodeURIComponent(period)}&kind=${encodeURIComponent(kind)}`);
  return handleJson(res);
}

export async function fetchFinancialSummaryReport(from: string, to: string): Promise<FinancialSummaryReport> {
  const res = await fetch(`/api/admin/reports/financial-summary?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  return handleJson(res);
}

export async function fetchMemberStatementReport(
  memberId: string,
  from?: string,
  to?: string
): Promise<MemberStatementReport> {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  const qs = params.toString();
  const res = await fetch(`/api/admin/reports/member-statement/${encodeURIComponent(memberId)}${qs ? `?${qs}` : ''}`);
  return handleJson(res);
}
