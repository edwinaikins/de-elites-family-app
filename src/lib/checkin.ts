// Public (unauthenticated) calls for the door-staff QR scanner page
// (src/components/CheckInScanner.tsx). There's no login here at all — every
// call carries the event's id and its doorStaffKey (both baked into the
// scanner's own URL, "/checkin/<eventId>/<doorStaffKey>"), and the server
// checks that key against the event's current one (see checkInKeyIsValid in
// server.ts) instead of a session. Regenerating the key from the CMS
// immediately invalidates every link built from the old one.

async function handleJson<T>(res: Response): Promise<T> {
  const result = await res.json().catch(() => ({}));
  if (!res.ok || !result.success) {
    throw new Error(result.error || `Request failed: ${res.statusText}`);
  }
  return result.data as T;
}

export interface CheckInEventInfo {
  eventTitle: string;
}

// Confirms the scanner's own link is still valid before anyone starts
// scanning — a revoked/mistyped link fails here with a clear message
// instead of only failing on the first scan.
export async function fetchCheckInEventInfo(eventId: string, doorKey: string): Promise<CheckInEventInfo> {
  const params = new URLSearchParams({ eventId, doorKey });
  const res = await fetch(`/api/checkin/event-info?${params.toString()}`);
  return handleJson(res);
}

export interface CheckInTicketResult {
  valid: boolean;
  name?: string;
  tierLabel?: string | null;
  paid?: number;
  target?: number | null;
  alreadyCheckedIn?: boolean;
  checkedInAt?: string | null;
}

// Looks a scanned token up WITHOUT marking it checked in — see
// verifyCheckInTicket/confirmCheckIn split in server.ts.
export async function verifyCheckInTicket(eventId: string, doorKey: string, token: string): Promise<CheckInTicketResult> {
  const res = await fetch('/api/checkin/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventId, doorKey, token }),
  });
  return handleJson(res);
}

export async function confirmCheckIn(eventId: string, doorKey: string, token: string): Promise<{ checkedInAt: string }> {
  const res = await fetch('/api/checkin/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventId, doorKey, token }),
  });
  return handleJson(res);
}
