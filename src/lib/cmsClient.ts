import { Pillar, Leader, GalleryItem, Shoutout, Member, EliteEvent, HeroConfig, CmsUser, MemberApplication, SignupRequestInput, MemberSignupRequest, PaymentInitResponse } from '../types';

export interface CmsDatabase {
  pillars: Pillar[];
  leaders: Leader[];
  gallery: GalleryItem[];
  shoutouts: Shoutout[];
  members: Member[];
  events: EliteEvent[];
  hero: HeroConfig[];
  users?: CmsUser[];
}

export async function fetchCmsData(): Promise<CmsDatabase> {
  const res = await fetch("/api/cms/data");
  if (!res.ok) {
    throw new Error(`Failed to fetch CMS data: ${res.statusText}`);
  }
  const result = await res.json();
  if (!result.success) {
    throw new Error(result.error || "Failed to parse CMS data from server");
  }
  return result.data;
}

export async function updateCmsSection<K extends keyof CmsDatabase>(
  type: K,
  data: CmsDatabase[K]
): Promise<CmsDatabase[K]> {
  const res = await fetch("/api/cms/update", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ type, data }),
  });

  if (!res.ok) {
    throw new Error(`Failed to update CMS section '${type}': ${res.statusText}`);
  }

  const result = await res.json();
  if (!result.success) {
    throw new Error(result.error || `Failed to update CMS section ${type}`);
  }

  return result.data;
}

// --- Per-item CMS saves (Leadership, Legacy Gallery, Upcoming Events) ---
// Saves/deletes a single item instead of resending the whole section array
// — see server.ts's /api/cms/:section/item comment for why. Both return
// the section's full updated array so the caller can replace its local copy.

export type PerItemSection = 'leaders' | 'gallery' | 'events';

export async function saveCmsItem<K extends PerItemSection>(
  type: K,
  item: CmsDatabase[K][number]
): Promise<CmsDatabase[K]> {
  const res = await fetch(`/api/cms/${type}/item`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(item),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || `Failed to save ${type} item`);
  }
  return result.data;
}

export async function deleteCmsItem<K extends PerItemSection>(type: K, id: string): Promise<CmsDatabase[K]> {
  const res = await fetch(`/api/cms/${type}/item/${encodeURIComponent(id)}`, { method: 'DELETE' });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || `Failed to delete ${type} item`);
  }
  return result.data;
}

export async function resetCmsDatabase(database: CmsDatabase): Promise<void> {
  const res = await fetch("/api/cms/reset", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ database }),
  });

  if (!res.ok) {
    throw new Error(`Failed to reset CMS database: ${res.statusText}`);
  }

  const result = await res.json();
  if (!result.success) {
    throw new Error(result.error || "Failed to reset CMS database on server");
  }
}

// --- Prospective Member Applications ---
// Kept as a dedicated endpoint (not part of /api/cms/data) since applications
// contain sensitive personal information that should never be exposed in the
// public, unauthenticated CMS bulk payload.

export async function submitMemberApplication(
  application: Omit<MemberApplication, 'id' | 'status' | 'submittedAt'>
): Promise<MemberApplication> {
  const res = await fetch("/api/applications", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(application),
  });

  if (!res.ok) {
    throw new Error(`Failed to submit application: ${res.statusText}`);
  }

  const result = await res.json();
  if (!result.success) {
    throw new Error(result.error || "Failed to submit application");
  }

  return result.data;
}

export async function fetchMemberApplications(): Promise<MemberApplication[]> {
  const res = await fetch("/api/applications");
  if (!res.ok) {
    throw new Error(`Failed to fetch applications: ${res.statusText}`);
  }
  const result = await res.json();
  if (!result.success) {
    throw new Error(result.error || "Failed to parse applications from server");
  }
  return result.data;
}

export async function updateMemberApplicationStatus(
  id: string,
  status: MemberApplication['status']
): Promise<MemberApplication> {
  const res = await fetch(`/api/applications/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ status }),
  });

  if (!res.ok) {
    throw new Error(`Failed to update application: ${res.statusText}`);
  }

  const result = await res.json();
  if (!result.success) {
    throw new Error(result.error || "Failed to update application");
  }

  return result.data;
}

// --- Self-service signup request (web-form JOIN, no WhatsApp chat) ---
// Public, unauthenticated, same as submitMemberApplication above — anyone
// with the link can submit one. Lands in the same member_signup_requests
// queue the WhatsApp JOIN flow uses, reviewed from the CMS's Signup
// Requests tab either way.

export async function submitSignupRequest(input: SignupRequestInput): Promise<MemberSignupRequest> {
  const res = await fetch("/api/signup-requests", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input),
  });

  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || "Failed to submit your request.");
  }

  return result.data;
}

// --- Legacy Gallery: bulk media uploads ---
// Files are sent as multipart/form-data (not JSON/Base64) so large event
// videos stream to disk on the server instead of ballooning a JSON payload
// in memory. See server.ts's /api/admin/gallery/upload comment for why.

export interface UploadedMediaItem {
  url: string;
  isVideo: boolean;
  originalName: string;
}

export async function uploadGalleryMedia(files: File[]): Promise<UploadedMediaItem[]> {
  const formData = new FormData();
  files.forEach((file) => formData.append('files', file));

  const res = await fetch('/api/admin/gallery/upload', {
    method: 'POST',
    body: formData,
  });

  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || `Failed to upload media: ${res.statusText}`);
  }
  return result.data;
}

export async function deleteMemberApplication(id: string): Promise<void> {
  const res = await fetch(`/api/applications/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });

  if (!res.ok) {
    throw new Error(`Failed to delete application: ${res.statusText}`);
  }

  const result = await res.json();
  if (!result.success) {
    throw new Error(result.error || "Failed to delete application");
  }
}

// --- Application notifications (PDF -> email + WhatsApp group) ---

export interface WhatsAppStatus {
  configured: boolean;
  ready: boolean;
  hasPendingQr: boolean;
  emailConfigured: boolean;
}

export async function fetchWhatsAppStatus(): Promise<WhatsAppStatus> {
  const res = await fetch('/api/admin/whatsapp/status');
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || 'Failed to load WhatsApp status');
  }
  return result.data;
}

export async function fetchWhatsAppGroups(): Promise<{ id: string; name: string }[]> {
  const res = await fetch('/api/admin/whatsapp/groups');
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || 'Failed to load WhatsApp groups');
  }
  return result.data;
}

export async function resendApplicationNotifications(id: string): Promise<{ emailSent: boolean; whatsappSent: boolean; emailConfigured: boolean; whatsappConfigured: boolean }> {
  const res = await fetch(`/api/admin/applications/${encodeURIComponent(id)}/resend`, { method: 'POST' });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || 'Failed to resend notifications');
  }
  return result;
}

// --- Guest (non-member) event ticket payments ---
// Public, unauthenticated, same pattern as submitSignupRequest above — lets
// a visitor who isn't a member and never logs in still pay for a paid
// event. Mirrors the member-only initializeEventPayment/verifyPayment pair
// in memberClient.ts exactly, just without a bearer token and with the
// payer's own details sent along instead of read from a member account.

export interface GuestEventPaymentInput {
  eventId: string;
  fullName: string;
  email: string;
  phone: string;
  // Only needed for a tiered ("minimum contribution") event — see
  // EliteEvent.priceTiers — where the guest picks a category and pays any
  // amount at or above its minimum; omit both for a flat-price event.
  tierId?: string;
  amount?: number;
}

export async function initializeGuestEventPayment(input: GuestEventPaymentInput): Promise<PaymentInitResponse> {
  const res = await fetch('/api/payments/events/guest-initialize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || 'Failed to start payment.');
  }
  return result.data;
}

export async function verifyGuestEventPayment(reference: string, channel?: string): Promise<void> {
  const res = await fetch('/api/payments/events/guest-verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reference, channel }),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || 'Failed to verify payment.');
  }
}

// A guest can pay a paid event in installments just like a member — this
// lets them check how much they've already paid and how much is left by
// re-entering the email they paid with (there's no login/session to track
// it automatically). `target`/`remaining` are null until their first
// successful payment locks in a category (tiered events only); `tierLabel`
// is set once that happens.
export interface GuestEventProgress {
  paid: number;
  target: number | null;
  remaining: number | null;
  tierLabel: string | null;
  fullyPaid: boolean;
  currency: string;
  // Only present once fullyPaid, and only for an event with QR check-in
  // turned on — see EliteEvent.checkInEnabled.
  name?: string;
  eventTitle?: string;
  ticketToken?: string;
}

export async function fetchGuestEventProgress(eventId: string, email: string): Promise<GuestEventProgress> {
  const res = await fetch('/api/payments/events/guest-progress', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventId, email }),
  });
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || 'Failed to look up payment progress.');
  }
  return result.data;
}
