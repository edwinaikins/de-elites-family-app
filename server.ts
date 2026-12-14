import express from "express";
import path from "path";
import fs from "fs";
import "dotenv/config";
import { createServer as createViteServer } from "vite";
import pg from "pg";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import multer from "multer";
import nodemailer from "nodemailer";
import { generateApplicationPdf } from "./pdf";
import { initWhatsApp, isWhatsAppConfigured, isWhatsAppReady, hasPendingQrCode, listWhatsAppGroups, sendWhatsAppDocument, sendWhatsAppText, onIncomingDirectMessage } from "./whatsapp";
import { PILLARS, LEADERSHIP, GALLERY_ITEMS, DEFAULT_SHOUTOUTS, DEFAULT_MEMBERS, DEFAULT_EVENTS, DEFAULT_HERO } from "./src/data";

const { Pool } = pg;

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Parse large JSON payloads for Base64 image uploads. Sections like Leaders,
// Pillars, Gallery, and Hero save their WHOLE array in one request (see
// /api/cms/update below) — so this limit has to cover every embedded
// profile/cover photo in that section combined, not just one image. Each
// photo can be up to 5MB raw (see ImageUpload.tsx's client-side cap), which
// is ~6.7MB once Base64-encoded; a handful of leaders each with a max-size
// photo can add up past a small limit, which is what caused a real "Request
// Entity Too Large" error on a Leaders save. 60mb leaves comfortable
// headroom for a large team/gallery without it becoming a real issue again.
//
// We also stash the raw request body on `req` (via the `verify` hook) so the
// Paystack webhook handler can compute an HMAC signature over the exact
// bytes Paystack sent — re-serializing the parsed JSON wouldn't reliably
// match byte-for-byte.
app.use(
  express.json({
    limit: "60mb",
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

// --- LEGACY GALLERY: bulk photo/video uploads ---
//
// Uploaded gallery media is written to disk (unlike other CMS images, which
// are stored as Base64 directly inside the cms_sections JSON blob) because
// event photos/videos can be tens of megabytes each, and cms_sections is
// fetched in bulk by every visitor on every page load — embedding large
// media there would make the whole site slow to load. Files live under
// UPLOADS_DIR/gallery and are served statically at /uploads/gallery/<file>;
// only the resulting small URL string is stored in a gallery item's `image`
// field (see GalleryItem.isVideo for how the frontend knows to render a
// <video> instead of an <img> for that URL).
//
// UPLOADS_DIR defaults to ./uploads (inside the app's working directory) but
// can be pointed elsewhere via the UPLOADS_DIR env var — useful if your
// deploy process ever does a clean checkout/clone that would wipe an in-repo
// uploads folder; pointing it at a directory outside the deployed app folder
// keeps previously uploaded media safe across deploys.
const UPLOADS_DIR = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.join(process.cwd(), "uploads");
const GALLERY_UPLOADS_DIR = path.join(UPLOADS_DIR, "gallery");
fs.mkdirSync(GALLERY_UPLOADS_DIR, { recursive: true });

app.use("/uploads", express.static(UPLOADS_DIR));
// If a requested upload isn't found, express.static calls next() by default
// (rather than ending the response), which would otherwise fall all the way
// through to the SPA catch-all route below and silently return index.html
// with a 200 status for a missing photo/video. That's exactly what makes a
// lost upload look like a generic "broken image" in the browser instead of
// a clear 404 — stop it here instead of letting it fall through.
app.use("/uploads", (_req, res) => {
  res.status(404).json({ success: false, error: "Upload not found." });
});

const galleryUploadStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, GALLERY_UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext =
      path.extname(file.originalname).toLowerCase() ||
      (file.mimetype.startsWith("video/") ? ".mp4" : ".jpg");
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext}`);
  },
});

const galleryUpload = multer({
  storage: galleryUploadStorage,
  limits: { fileSize: 150 * 1024 * 1024, files: 20 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/") || file.mimetype.startsWith("video/")) {
      cb(null, true);
    } else {
      cb(new Error("Only image and video files are allowed."));
    }
  },
});

// --- MEMBER AUTH / PAYMENTS CONFIG ---

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("JWT_SECRET environment variable is not set.");
  }
  return secret;
}

function getPaystackSecretKey(): string {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) {
    throw new Error("PAYSTACK_SECRET_KEY environment variable is not set.");
  }
  return key;
}

function getPaystackPublicKey(): string {
  return process.env.PAYSTACK_PUBLIC_KEY || "";
}

// Mock payment mode lets the whole "pay dues" / "pay & register for an
// event" flow be exercised end-to-end — client checkout UI, server
// initialize/verify, payment history — without a real Paystack account.
//
// - PAYSTACK_MOCK=true  forces mock mode on, even if real keys are set
//   (handy for a staging box that shouldn't move real money).
// - PAYSTACK_MOCK=false forces it off — if real keys are then missing,
//   payments correctly fall back to the "not configured" error instead of
//   silently mocking in what looks like a production environment.
// - Unset (the default): mock mode auto-enables whenever real Paystack
//   keys aren't configured, so payments "just work" for testing the moment
//   the app is deployed, and auto-switches to real Paystack the moment real
//   keys are added — no flag to remember to flip.
function isMockPaymentsEnabled(): boolean {
  const flag = process.env.PAYSTACK_MOCK;
  if (flag === "true") return true;
  if (flag === "false") return false;
  return !process.env.PAYSTACK_PUBLIC_KEY || !process.env.PAYSTACK_SECRET_KEY;
}

// Mock payment references are tagged with this prefix so verification can
// tell, per-payment, whether it was ever meant to touch the real Paystack
// API — independent of whatever isMockPaymentsEnabled() returns *now* (mode
// could change between initializing and verifying a payment).
const MOCK_REFERENCE_PREFIX = "mock-";

function getDuesCurrency(): string {
  return process.env.DUES_CURRENCY || "GHS";
}

// --- Transactional email (welcome emails, admin password resets) ---
//
// Same "mock unless configured" posture as Paystack above: with no SMTP
// credentials set, an email is simply logged to the server console instead
// of failing outright, so account creation still works end-to-end while
// testing. The moment SMTP_HOST/SMTP_USER/SMTP_PASS are set, real emails
// start sending automatically — no flag to remember to flip (MAIL_MOCK can
// still force either behavior, same as PAYSTACK_MOCK).
function getSiteUrl(): string {
  return (process.env.SITE_URL || "https://de-elitesfamily.org").replace(/\/+$/, "");
}

function getMailFrom(): string {
  return process.env.SMTP_FROM || "DE ELITES FAMILY <no-reply@de-elitesfamily.org>";
}

// Where new membership applications get emailed directly. Defaults to
// hello@de-elitesfamily.org so this works out of the box — override with
// APPLICATION_NOTIFY_EMAIL in .env if you ever want it to go elsewhere.
// Set APPLICATION_NOTIFY_EMAIL="" (empty string) to turn the email side off
// entirely.
function getApplicationNotifyEmail(): string | undefined {
  const raw = process.env.APPLICATION_NOTIFY_EMAIL;
  if (raw !== undefined) return raw.trim() || undefined;
  return "hello@de-elitesfamily.org";
}

// APPLICATION_NOTIFY_BCC: an admin address (or comma-separated list) that
// silently gets a copy of the member-application notification email
// specifically — see notifyNewApplication below. Deliberately scoped to
// just that one email; it does NOT apply to welcome emails or password
// resets. BCC (not CC) so the copy is invisible to APPLICATION_NOTIFY_EMAIL
// and nobody accidentally hits "reply all" back to this admin inbox.
function getApplicationNotifyBcc(): string | undefined {
  const raw = process.env.APPLICATION_NOTIFY_BCC?.trim();
  return raw ? raw : undefined;
}

function isMockMailEnabled(): boolean {
  const flag = process.env.MAIL_MOCK;
  if (flag === "true") return true;
  if (flag === "false") return false;
  return !process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS;
}

let cachedMailTransporter: any = null;
function getMailTransporter(): any {
  if (cachedMailTransporter) return cachedMailTransporter;
  const port = Number(process.env.SMTP_PORT) || 587;
  cachedMailTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  return cachedMailTransporter;
}

interface MailAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
}

// Returns true once the email has been sent (or, in mock mode, logged) —
// false only on an actual send failure, so callers can tell the admin to
// share the credentials with the member directly if that happens. `bcc` is
// opt-in per call (see getApplicationNotifyBcc) — most callers (welcome
// emails, password resets) leave it unset.
async function sendMail(to: string, subject: string, text: string, html: string, attachments?: MailAttachment[], bcc?: string): Promise<boolean> {
  if (isMockMailEnabled()) {
    console.log(`\n[MOCK EMAIL] To: ${to}${bcc ? `\nBcc: ${bcc}` : ""}\nSubject: ${subject}${attachments?.length ? `\nAttachments: ${attachments.map((a) => a.filename).join(", ")}` : ""}\n\n${text}\n`);
    return true;
  }
  try {
    await getMailTransporter().sendMail({ from: getMailFrom(), to, bcc, subject, text, html, attachments });
    return true;
  } catch (err) {
    console.error(`Failed to send email to ${to}:`, err);
    return false;
  }
}

function loginInstructionsHtml(fullName: string, username: string, tempPassword: string, heading: string): string {
  const url = getSiteUrl();
  return `
    <div style="font-family: sans-serif; color: #111; max-width: 480px; margin: 0 auto;">
      <h2 style="color:#b8860b;">${heading}</h2>
      <p>Hi ${fullName},</p>
      <p>Here are your DE ELITES FAMILY member portal login details:</p>
      <table style="margin: 16px 0; border-collapse: collapse;">
        <tr><td style="padding:4px 12px 4px 0; color:#555;">Username</td><td style="padding:4px 0; font-weight:bold;">${username}</td></tr>
        <tr><td style="padding:4px 12px 4px 0; color:#555;">Temporary Password</td><td style="padding:4px 0; font-weight:bold;">${tempPassword}</td></tr>
      </table>
      <p>
        <a href="${url}" style="display:inline-block; background:#b8860b; color:#fff; padding:10px 20px; border-radius:4px; text-decoration:none; font-weight:bold;">
          Log In To Your Portal
        </a>
      </p>
      <p>Open the site above, click "Member Login", and sign in with the username and temporary password shown. You'll be asked to set your own password right after you log in.</p>
      <p style="color:#888; font-size:12px; margin-top:24px;">If you weren't expecting this email, you can ignore it.</p>
    </div>
  `;
}

async function sendWelcomeEmail(fullName: string, email: string, username: string, tempPassword: string): Promise<boolean> {
  const url = getSiteUrl();
  const text = `Hi ${fullName},\n\nYour DE ELITES FAMILY member portal account is ready.\n\nUsername: ${username}\nTemporary Password: ${tempPassword}\n\nLog in at ${url} (click "Member Login") using the details above. You'll be asked to set your own password right after you log in.\n\nIf you weren't expecting this email, you can ignore it.`;
  const html = loginInstructionsHtml(fullName, username, tempPassword, "Welcome to DE ELITES FAMILY");
  return sendMail(email, "Welcome to DE ELITES FAMILY — Your Portal Login", text, html);
}

async function sendPasswordResetEmail(fullName: string, email: string, username: string, tempPassword: string): Promise<boolean> {
  const url = getSiteUrl();
  const text = `Hi ${fullName},\n\nAn admin has reset your DE ELITES FAMILY member portal password.\n\nUsername: ${username}\nNew Temporary Password: ${tempPassword}\n\nLog in at ${url} (click "Member Login") using the details above. You'll be asked to set your own password right after you log in.\n\nIf you weren't expecting this, contact an admin.`;
  const html = loginInstructionsHtml(fullName, username, tempPassword, "Your DE ELITES FAMILY Password Was Reset");
  return sendMail(email, "Your DE ELITES FAMILY Password Was Reset", text, html);
}

// Middleware: verifies the member's JWT (sent as `Authorization: Bearer <token>`)
// and attaches the decoded member id to `req.memberId`.
function requireMemberAuth(req: any, res: any, next: any) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) {
      return res.status(401).json({ success: false, error: "Not authenticated. Please log in." });
    }
    const payload = jwt.verify(token, getJwtSecret()) as { memberId: string };
    req.memberId = payload.memberId;
    next();
  } catch (err) {
    return res.status(401).json({ success: false, error: "Session expired or invalid. Please log in again." });
  }
}

// Default Admin User
const DEFAULT_USERS = [
  { id: "admin-1", username: "admin", password: "password", role: "admin" }
];

const SECTIONS = ["pillars", "leaders", "gallery", "shoutouts", "members", "events", "hero", "users"] as const;
type Section = (typeof SECTIONS)[number];

function getDefaultDataForSection(sec: string) {
  switch (sec) {
    case "pillars": return PILLARS;
    case "leaders": return LEADERSHIP;
    case "gallery": return GALLERY_ITEMS;
    case "shoutouts": return DEFAULT_SHOUTOUTS;
    case "members": return DEFAULT_MEMBERS;
    case "events": return DEFAULT_EVENTS;
    case "hero": return DEFAULT_HERO;
    case "users": return DEFAULT_USERS;
    default: return [];
  }
}

// --- POSTGRES SETUP ---
//
// We build the pool config from DATABASE_URL manually (rather than passing
// the raw connection string straight through) so that extra query params
// some managed Postgres providers add (e.g. `channel_binding=require`)
// never trip up the driver's URL parsing. SSL is force-enabled unless the
// host is local, which covers Ubicloud/managed Postgres that require TLS.
function buildPoolConfig(databaseUrl: string) {
  const url = new URL(databaseUrl);
  const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.replace(/^\//, "") || "postgres",
    ssl: isLocal ? undefined : { rejectUnauthorized: false },
  };
}

let pool: pg.Pool | null = null;

function getPool(): pg.Pool {
  if (pool) return pool;
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL environment variable is not set.");
  }
  pool = new Pool(buildPoolConfig(databaseUrl));
  pool.on("error", (err) => {
    console.error("Unexpected Postgres pool error:", err);
  });
  return pool;
}

async function initDb() {
  try {
    const db = getPool();
    await db.query(`
      CREATE TABLE IF NOT EXISTS cms_sections (
        section TEXT PRIMARY KEY,
        items JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // Prospective member applications live in their own table, deliberately
    // separate from cms_sections. cms_sections is served in bulk to every
    // site visitor via GET /api/cms/data, and applications contain personal
    // data (phone, email, DOB, etc.) that must never appear in that public
    // payload.
    await db.query(`
      CREATE TABLE IF NOT EXISTS member_applications (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        nickname TEXT,
        dob TEXT NOT NULL,
        gender TEXT NOT NULL,
        occupation TEXT NOT NULL,
        residence TEXT NOT NULL,
        phone TEXT NOT NULL,
        email TEXT NOT NULL,
        social_handles TEXT,
        referrer TEXT,
        prior_group_member BOOLEAN NOT NULL DEFAULT false,
        prior_group_detail TEXT,
        reason_for_joining TEXT NOT NULL,
        contribution_areas JSONB NOT NULL DEFAULT '[]'::jsonb,
        activity_level TEXT NOT NULL,
        willing_to_support_financially BOOLEAN NOT NULL,
        agrees_to_rules_and_discipline BOOLEAN NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        submitted_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // Requests to create a Member Portal login, submitted by a member via
    // the WhatsApp self-service bot's "JOIN" flow (see
    // handleWhatsAppDirectMessage's signup_* steps). Deliberately NOT the
    // same thing as member_applications above (that's the "Join the
    // Movement" public application form, with its own much longer set of
    // questions) — this is just "someone wants a portal login", with the
    // three essentials collected conversationally: full name, email, and
    // their own chosen username. An admin reviews these in the CMS's
    // Signup Requests tab; approving one is what actually creates the real
    // member_accounts row (see POST /api/admin/signup-requests/:id/approve)
    // — nothing here grants portal access by itself.
    await db.query(`
      CREATE TABLE IF NOT EXISTS member_signup_requests (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        username TEXT NOT NULL,
        email TEXT NOT NULL,
        phone TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        decided_at TIMESTAMPTZ
      );
    `);

    // Member portal accounts — distinct from both `member_applications`
    // (prospective applicants) and the `users` cms_section (CMS admin/
    // moderator logins). This is the login + profile a real family member
    // uses to sign into their own portal. Kept off cms_sections since it
    // carries an email + password hash that must never reach the public
    // GET /api/cms/data payload.
    await db.query(`
      CREATE TABLE IF NOT EXISTS member_accounts (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        bio TEXT NOT NULL DEFAULT '',
        image TEXT,
        chapter TEXT,
        role TEXT,
        phone TEXT,
        dues_amount NUMERIC NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'GHS',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // Recurring welfare dues payments, one row per period a member pays for.
    await db.query(`
      CREATE TABLE IF NOT EXISTS welfare_dues_payments (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL REFERENCES member_accounts(id) ON DELETE CASCADE,
        amount NUMERIC NOT NULL,
        currency TEXT NOT NULL,
        period TEXT NOT NULL,
        reference TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending',
        paid_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // Paid event registrations. member_id is nullable: a payment is either
    // made by a logged-in member (member_id set, guest_* columns null) or by
    // someone off the street buying a ticket with no account at all
    // (member_id null, guest_name/guest_email/guest_phone filled in instead
    // — see the public POST /api/payments/events/guest-initialize route).
    await db.query(`
      CREATE TABLE IF NOT EXISTS event_payments (
        id TEXT PRIMARY KEY,
        member_id TEXT REFERENCES member_accounts(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL,
        event_title TEXT NOT NULL,
        amount NUMERIC NOT NULL,
        currency TEXT NOT NULL,
        reference TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending',
        guest_name TEXT,
        guest_email TEXT,
        guest_phone TEXT,
        paid_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // Executive dues — a second, separate recurring monthly charge that only
    // members flagged as executives owe, billed ON TOP OF (not instead of)
    // their regular welfare dues. Identical shape to welfare_dues_payments
    // (period-based, partial/installment payments allowed) so it reuses the
    // exact same balance/payment logic, just against its own table and its
    // own per-member executive_dues_amount (see the member_accounts
    // migration below — 0 means "not an executive, nothing owed").
    await db.query(`
      CREATE TABLE IF NOT EXISTS executive_dues_payments (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL REFERENCES member_accounts(id) ON DELETE CASCADE,
        amount NUMERIC NOT NULL,
        currency TEXT NOT NULL,
        period TEXT NOT NULL,
        reference TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending',
        channel TEXT,
        paid_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // One-off bills — a single non-recurring charge an admin creates for a
    // member (or several members at once), e.g. an anniversary levy or a
    // one-time fine. Unlike dues/events, the row is created by the ADMIN
    // before any payment attempt exists, so `reference` starts out NULL and
    // only gets set the moment the member actually starts a checkout (see
    // /api/payments/bill/initialize) — same "nullable until used" shape as
    // member_accounts.username elsewhere in this file, and for the same
    // reason (a partial unique index still enforces no two live payment
    // attempts share a reference, while letting many bills sit with none).
    await db.query(`
      CREATE TABLE IF NOT EXISTS member_bills (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL REFERENCES member_accounts(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        amount NUMERIC NOT NULL,
        currency TEXT NOT NULL,
        reference TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        channel TEXT,
        paid_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // Money going OUT — the other half of the picture alongside dues/event/
    // bill payments (money coming in). Not tied to any member; `category`
    // is freeform text, same "freeform over fixed taxonomy" choice as
    // GalleryItem.category elsewhere in this file — admins type whatever
    // label makes sense (Events, Welfare Support, Admin, etc.) and the CMS's
    // category-breakdown report picks up whatever categories actually exist
    // rather than enforcing a fixed list. Feeds the CMS's Reports tab
    // (income-vs-expenditure summary, expenditure-by-category).
    await db.query(`
      CREATE TABLE IF NOT EXISTS expenditures (
        id TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        category TEXT NOT NULL,
        amount NUMERIC NOT NULL,
        currency TEXT NOT NULL,
        expense_date DATE NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await db.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS member_bills_reference_unique ON member_bills (reference) WHERE reference IS NOT NULL;`
    );

    // Tracks which of the month's automated welfare-dues messages have
    // already gone out to WhatsApp (obligation notice, mid-month reminder,
    // each countdown day, the final tagged report — see the "Monthly
    // welfare dues reminders + report" section below for event_key's
    // "<period>:<kind>" shape), so the scheduled check can run on an
    // interval without risking a duplicate post if it fires more than once
    // during a send window, or the service restarts partway through. Manual
    // sends via POST /api/admin/dues-report/send bypass this (see its
    // `force` param) so an admin can resend/test freely without it counting
    // as "already sent".
    await db.query(`
      CREATE TABLE IF NOT EXISTS dues_report_log (
        event_key TEXT PRIMARY KEY,
        sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    // Migration: record which channel (card, mobile_money, bank, ...) a
    // payment cleared through, for reconciliation. Added after the tables
    // above already existed in production, hence ALTER TABLE ... ADD COLUMN
    // IF NOT EXISTS rather than baking it into the CREATE TABLE statements.
    await db.query(`ALTER TABLE welfare_dues_payments ADD COLUMN IF NOT EXISTS channel TEXT;`);
    await db.query(`ALTER TABLE event_payments ADD COLUMN IF NOT EXISTS channel TEXT;`);

    // Migration: event_payments now also accepts guest (non-member) ticket
    // purchases — see the public POST /api/payments/events/guest-initialize
    // route below. member_id has to become nullable for that, and three new
    // guest_* columns hold who paid when there's no member account to
    // attach the row to.
    await db.query(`ALTER TABLE event_payments ALTER COLUMN member_id DROP NOT NULL;`);
    await db.query(`ALTER TABLE event_payments ADD COLUMN IF NOT EXISTS guest_name TEXT;`);
    await db.query(`ALTER TABLE event_payments ADD COLUMN IF NOT EXISTS guest_email TEXT;`);
    await db.query(`ALTER TABLE event_payments ADD COLUMN IF NOT EXISTS guest_phone TEXT;`);

    // Migration: events can now price themselves with category-based
    // "minimum contribution" tiers (EliteEvent.priceTiers — e.g. Executives
    // GHS 1000+, Guys GHS 500+, Ladies GHS 300+) instead of a single flat
    // price. tier_label records which tier the payer picked, purely for
    // reporting; the amount itself is still just event_payments.amount.
    await db.query(`ALTER TABLE event_payments ADD COLUMN IF NOT EXISTS tier_label TEXT;`);

    // Migration: event payments can now be made in installments — several
    // separate event_payments rows for the same person+event, each its own
    // Paystack transaction, adding up over time toward one target. This
    // column records that target (the flat price, or the minAmount of
    // whichever tier the payer first committed to) on each row so later
    // balance checks don't have to re-derive it from the event's current
    // CMS config, which could have changed since. See
    // getEventPaymentProgress/resolveEventPaymentAmount below.
    await db.query(`ALTER TABLE event_payments ADD COLUMN IF NOT EXISTS target_amount NUMERIC;`);

    // Migration: QR ticket check-in (EliteEvent.checkInEnabled/doorStaffKey).
    // ticket_token is a random opaque id, issued once (lazily, on first
    // request) to whichever row is the fully-paid "commitment" row for a
    // given event+payer — it's what gets encoded into their QR ticket, and
    // what door staff's scan looks this row up by. The unique index is a
    // belt-and-braces guard against a token ever being handed to two
    // different rows; NULL tokens (everyone who hasn't pulled up a ticket
    // yet) are explicitly excluded so they don't collide with each other.
    // checked_in_at is set the first time a scan is confirmed at the door,
    // and left alone on every scan after that (see POST /api/checkin/confirm)
    // so re-scanning a shared/duplicated ticket shows the original time
    // instead of silently updating it.
    await db.query(`ALTER TABLE event_payments ADD COLUMN IF NOT EXISTS ticket_token TEXT;`);
    await db.query(`ALTER TABLE event_payments ADD COLUMN IF NOT EXISTS checked_in_at TIMESTAMPTZ;`);
    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS event_payments_ticket_token_idx ON event_payments(ticket_token) WHERE ticket_token IS NOT NULL;`);

    // Migration: members now log in with a username instead of their email
    // (email is kept — it's still needed for Paystack checkout and admin
    // reconciliation). `username` is nullable here purely so this migration
    // doesn't break existing production rows that predate it; a partial
    // unique index (below) enforces uniqueness only among rows that HAVE a
    // username set. Any pre-existing member accounts need a username
    // assigned by an admin (Member Accounts tab) before they can log in
    // again. `must_change_password` powers a "you're using a temporary
    // password" prompt right after login — it defaults to false here so
    // existing members aren't unexpectedly forced into it, but is set to
    // true for every newly created account and every admin password reset.
    await db.query(`ALTER TABLE member_accounts ADD COLUMN IF NOT EXISTS username TEXT;`);
    await db.query(`ALTER TABLE member_accounts ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;`);
    await db.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS member_accounts_username_unique ON member_accounts (username) WHERE username IS NOT NULL;`
    );

    // Migration: Executive Dues — 0 (the default) means this member owes no
    // executive dues at all, i.e. isn't an executive; any positive amount
    // both flags them as one and sets what they owe each period, mirroring
    // how dues_amount = 0 already means "no welfare dues configured" above.
    await db.query(`ALTER TABLE member_accounts ADD COLUMN IF NOT EXISTS executive_dues_amount NUMERIC NOT NULL DEFAULT 0;`);

    // Migration: Member Data Collection & Profile Update — profession,
    // business name/description, and skills. Freeform text, self-edited by
    // the member only (via the Member Portal's profile editor or the
    // WhatsApp self-service bot), mirroring the existing `bio` field's
    // pattern exactly. Admin-only visibility for now: shown read-only in the
    // CMS's Member Accounts tab, never surfaced in any member-facing
    // directory, and deliberately NOT included in the admin-edit endpoint.
    await db.query(`ALTER TABLE member_accounts ADD COLUMN IF NOT EXISTS profession TEXT;`);
    await db.query(`ALTER TABLE member_accounts ADD COLUMN IF NOT EXISTS business_name TEXT;`);
    await db.query(`ALTER TABLE member_accounts ADD COLUMN IF NOT EXISTS business_description TEXT;`);
    await db.query(`ALTER TABLE member_accounts ADD COLUMN IF NOT EXISTS skills TEXT;`);

    // RSVPs for free (no-payment) events. `event_id` references an id inside
    // the `events` cms_sections JSONB blob rather than a real foreign key —
    // events aren't a normal table, so there's nothing to FK against. One
    // row per member+event (upserted on re-submit, so a member can change
    // their mind from Maybe to Yes etc. without piling up duplicate rows).
    await db.query(`
      CREATE TABLE IF NOT EXISTS event_rsvps (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL REFERENCES member_accounts(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL,
        event_title TEXT NOT NULL,
        response TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    await db.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS event_rsvps_member_event_unique ON event_rsvps (member_id, event_id);`
    );

    // Open-ended feedback collected for the First General Meeting — "what's
    // expected of the group next year", program suggestions, concerns, and
    // a catch-all "anything else". Submitted from a standalone public page
    // (no login required, see /general-meeting in App.tsx) so it's not tied
    // to member_accounts at all, even when a name is given — someone could
    // type their WhatsApp display name rather than their real one, and
    // that's fine, this is just free text. display_name is null whenever
    // is_anonymous is true (the submit endpoint enforces that) so an
    // anonymous submission never carries a name even if the form somehow
    // sent one.
    await db.query(`
      CREATE TABLE IF NOT EXISTS general_meeting_feedback (
        id TEXT PRIMARY KEY,
        display_name TEXT,
        is_anonymous BOOLEAN NOT NULL DEFAULT false,
        expectations TEXT,
        suggested_programs TEXT,
        concerns TEXT,
        other_notes TEXT,
        submitted_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    for (const sec of SECTIONS) {
      const existing = await db.query("SELECT 1 FROM cms_sections WHERE section = $1", [sec]);
      if (existing.rowCount === 0) {
        const defaults = getDefaultDataForSection(sec);
        await db.query(
          "INSERT INTO cms_sections (section, items) VALUES ($1, $2::jsonb)",
          [sec, JSON.stringify(defaults)]
        );
        console.log(`Seeded Postgres section '${sec}' with default data.`);
      }
    }
    console.log("Postgres CMS database ready.");
  } catch (err) {
    console.error("Failed to initialize Postgres database:", err);
  }
}

async function getCmsData() {
  const dbData: Record<string, any> = {};
  try {
    const db = getPool();
    const result = await db.query("SELECT section, items FROM cms_sections");
    const bySection = new Map(result.rows.map((r) => [r.section, r.items]));
    for (const sec of SECTIONS) {
      dbData[sec] = bySection.has(sec) ? bySection.get(sec) : getDefaultDataForSection(sec);
    }
  } catch (err) {
    console.error("Error loading CMS data from Postgres, falling back to defaults:", err);
    for (const sec of SECTIONS) {
      dbData[sec] = getDefaultDataForSection(sec);
    }
  }
  return dbData;
}

// Initialize Postgres on server start
initDb();

// Connect (or reconnect from a saved session) to WhatsApp. Only a full no-op
// if WHATSAPP_ENABLED=false — see whatsapp.ts for the full explanation of
// what this is and its tradeoffs.
initWhatsApp();

// Wires up the member self-service DM flow (reset password, update phone/
// email — see handleWhatsAppDirectMessage above) to actually incoming
// WhatsApp messages. The extra try/catch here is a second line of defense
// on top of the one inside handleWhatsAppDirectMessage itself — a bug in
// this flow must never crash the WhatsApp connection or the server, and the
// member should always get SOME reply rather than silence.
onIncomingDirectMessage(async (fromJid, text, phoneJid) => {
  try {
    return await handleWhatsAppDirectMessage(fromJid, text, phoneJid);
  } catch (err) {
    console.error("[WhatsApp Self-Service] Failed to handle incoming message:", err);
    return "Sorry, something went wrong on our end. Please try again in a moment, or contact an admin.";
  }
});

// Monthly welfare dues reminders + report — see maybeSendScheduledDuesReport
// above (day 1 obligation notice, day 15 reminder, a reminder each of the
// last 5 days of the month, the final of those 5 being the full tagged
// report). Checked every 15 minutes rather than scheduled for one exact
// instant, so a brief WhatsApp disconnect or a mid-window service restart
// doesn't cause that day's message to be missed; dues_report_log makes
// repeated checks within the same send hour safe (only the first actually
// sends).
setInterval(() => {
  maybeSendScheduledDuesReport();
}, 15 * 60 * 1000);
maybeSendScheduledDuesReport();

// --- API ROUTES ---

// Healthcheck (does not touch the DB — used for basic liveness probes)
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", time: new Date().toISOString() });
});

// Deeper healthcheck that verifies DB connectivity — useful for deploy scripts
app.get("/api/health/db", async (req, res) => {
  try {
    const db = getPool();
    await db.query("SELECT 1");
    res.json({ status: "ok", database: "connected" });
  } catch (err: any) {
    res.status(500).json({ status: "error", database: "unreachable", error: err.message });
  }
});

// Retrieve all CMS data
app.get("/api/cms/data", async (req, res) => {
  try {
    const data = await getCmsData();
    res.json({ success: true, data });
  } catch (error: any) {
    console.error("Failed to read CMS data:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to read CMS database." });
  }
});

// Update a specific section's data
app.post("/api/cms/update", async (req, res) => {
  try {
    const { type, data } = req.body;
    if (!type || !Array.isArray(data)) {
      return res.status(400).json({ success: false, error: "Invalid payload: 'type' and 'data' array are required." });
    }

    if (!SECTIONS.includes(type)) {
      return res.status(400).json({ success: false, error: `Invalid type. Allowed values: ${SECTIONS.join(", ")}` });
    }

    const db = getPool();
    await db.query(
      `INSERT INTO cms_sections (section, items, updated_at)
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (section) DO UPDATE SET items = EXCLUDED.items, updated_at = now()`,
      [type, JSON.stringify(data)]
    );

    res.json({ success: true, message: `Successfully updated section '${type}' in Postgres`, data });
  } catch (error: any) {
    console.error("Failed to update CMS data:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to save CMS database changes." });
  }
});

// Reset entire database to the original seeded copy
app.post("/api/cms/reset", async (req, res) => {
  try {
    const { database } = req.body;
    if (!database || typeof database !== "object") {
      return res.status(400).json({ success: false, error: "Full database object required for total reset." });
    }

    const db = getPool();
    for (const sec of SECTIONS) {
      if (database[sec]) {
        await db.query(
          `INSERT INTO cms_sections (section, items, updated_at)
           VALUES ($1, $2::jsonb, now())
           ON CONFLICT (section) DO UPDATE SET items = EXCLUDED.items, updated_at = now()`,
          [sec, JSON.stringify(database[sec])]
        );
      }
    }

    res.json({ success: true, message: "Database reset to default states in Postgres successfully." });
  } catch (error: any) {
    console.error("Failed to reset CMS data:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to reset database." });
  }
});

// --- Per-item CMS saves (Leadership, Legacy Gallery, Upcoming Events) ---
//
// The sections above (via /api/cms/update) are edited and saved as one
// whole array — fine for small sections, but Leaders/Gallery/Events can
// each carry several embedded Base64 photos, and resending the *entire*
// array just to change one card is both slow and the exact shape of
// request that triggered the old "Request Entity Too Large" bug. These
// routes let the CMS create/update/delete a single item by `id`, reading
// and rewriting the section's JSONB array server-side so the wire payload
// from the browser only ever carries the one item being touched.
const PER_ITEM_SECTIONS = ["leaders", "gallery", "events"];

async function readSectionItems(section: string): Promise<any[]> {
  const db = getPool();
  const result = await db.query("SELECT items FROM cms_sections WHERE section = $1", [section]);
  return result.rowCount === 0 ? getDefaultDataForSection(section) : result.rows[0].items;
}

async function writeSectionItems(section: string, items: any[]): Promise<void> {
  const db = getPool();
  await db.query(
    `INSERT INTO cms_sections (section, items, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (section) DO UPDATE SET items = EXCLUDED.items, updated_at = now()`,
    [section, JSON.stringify(items)]
  );
}

// Create-or-update a single item (upsert by `id`) within a per-item-capable
// section. Returns the full updated array so the client can just replace
// its local copy of that section.
app.post("/api/cms/:section/item", async (req, res) => {
  try {
    const { section } = req.params;
    if (!PER_ITEM_SECTIONS.includes(section)) {
      return res.status(400).json({ success: false, error: `Per-item save isn't supported for '${section}'.` });
    }
    const item = req.body;
    if (!item || typeof item !== "object" || !item.id) {
      return res.status(400).json({ success: false, error: "A valid item with an 'id' is required." });
    }

    const items = await readSectionItems(section);
    const idx = items.findIndex((it: any) => it.id === item.id);
    const updated = idx >= 0 ? items.map((it: any, i: number) => (i === idx ? item : it)) : [item, ...items];
    await writeSectionItems(section, updated);

    res.json({ success: true, data: updated });
  } catch (error: any) {
    console.error(`Failed to save item in section '${req.params.section}':`, error);
    res.status(500).json({ success: false, error: error.message || "Failed to save item." });
  }
});

// Delete a single item by id from a per-item-capable section.
app.delete("/api/cms/:section/item/:id", async (req, res) => {
  try {
    const { section, id } = req.params;
    if (!PER_ITEM_SECTIONS.includes(section)) {
      return res.status(400).json({ success: false, error: `Per-item delete isn't supported for '${section}'.` });
    }

    const items = await readSectionItems(section);
    const updated = items.filter((it: any) => it.id !== id);
    await writeSectionItems(section, updated);

    res.json({ success: true, data: updated });
  } catch (error: any) {
    console.error(`Failed to delete item from section '${req.params.section}':`, error);
    res.status(500).json({ success: false, error: error.message || "Failed to delete item." });
  }
});

// Bulk-upload photos/videos for the Legacy Gallery. Returns one
// { url, isVideo, originalName } per uploaded file — the CMS creates one
// gallery item per file client-side and the admin reviews/edits details
// (title, category, date, description) before hitting "Save All gallery".
// Multer is invoked manually (rather than as ordinary route middleware) so
// upload errors — bad file type, over the size limit — come back as a normal
// JSON error response instead of an unhandled exception.
app.post("/api/admin/gallery/upload", (req, res) => {
  galleryUpload.array("files", 20)(req, res, (err: any) => {
    if (err) {
      const message =
        err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE"
          ? "One or more files exceed the 150MB per-file limit."
          : err.message || "Upload failed.";
      return res.status(400).json({ success: false, error: message });
    }
    const files = (req.files as Express.Multer.File[]) || [];
    if (!files.length) {
      return res.status(400).json({ success: false, error: "No files were uploaded." });
    }
    const data = files.map((f) => ({
      url: `/uploads/gallery/${f.filename}`,
      isVideo: f.mimetype.startsWith("video/"),
      originalName: f.originalname,
    }));
    res.json({ success: true, data });
  });
});

// --- PROSPECTIVE MEMBER APPLICATIONS ---
// Kept on a dedicated table/endpoints (see initDb comment above) so this
// personal data is never included in the public /api/cms/data payload.

function mapApplicationRow(row: any) {
  return {
    id: row.id,
    fullName: row.full_name,
    nickname: row.nickname || undefined,
    dob: row.dob,
    gender: row.gender,
    occupation: row.occupation,
    residence: row.residence,
    phone: row.phone,
    email: row.email,
    socialHandles: row.social_handles || undefined,
    referrer: row.referrer || undefined,
    priorGroupMember: row.prior_group_member,
    priorGroupDetail: row.prior_group_detail || undefined,
    reasonForJoining: row.reason_for_joining,
    contributionAreas: row.contribution_areas || [],
    activityLevel: row.activity_level,
    willingToSupportFinancially: row.willing_to_support_financially,
    agreesToRulesAndDiscipline: row.agrees_to_rules_and_discipline,
    status: row.status,
    submittedAt: row.submitted_at,
  };
}

// Public: submit a new application (from the "Join the Movement" form)
// Best-effort: emails the application PDF to APPLICATION_NOTIFY_EMAIL (if
// set) and posts it into the WhatsApp group at WHATSAPP_GROUP_ID (if
// configured — see whatsapp.ts). Never throws — a delivery failure on
// either channel must never block an applicant's submission, and an admin
// can always re-trigger this later via POST /api/admin/applications/:id/resend.
async function notifyNewApplication(app: ReturnType<typeof mapApplicationRow>): Promise<{ emailSent: boolean; whatsappSent: boolean }> {
  let emailSent = false;
  let whatsappSent = false;
  try {
    const pdfBuffer = await generateApplicationPdf(app);
    const fileName = `application-${app.fullName.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.pdf`;

    const notifyEmail = getApplicationNotifyEmail();
    if (notifyEmail) {
      emailSent = await sendMail(
        notifyEmail,
        `New Membership Application — ${app.fullName}`,
        `A new membership application was submitted by ${app.fullName} (${app.email}, ${app.phone}). See the attached PDF for full details.`,
        `<p>A new membership application was submitted by <b>${app.fullName}</b> (${app.email}, ${app.phone}). See the attached PDF for full details.</p>`,
        [{ filename: fileName, content: pdfBuffer, contentType: "application/pdf" }],
        getApplicationNotifyBcc()
      );
    }

    const groupId = process.env.WHATSAPP_GROUP_ID;
    if (groupId) {
      whatsappSent = await sendWhatsAppDocument(groupId, pdfBuffer, fileName, `📋 New Membership Application: ${app.fullName}`);
    }
  } catch (err) {
    console.error("Failed to send application notifications:", err);
  }
  return { emailSent, whatsappSent };
}

app.post("/api/applications", async (req, res) => {
  try {
    const b = req.body || {};
    const required = ["fullName", "dob", "gender", "occupation", "residence", "phone", "email", "reasonForJoining", "activityLevel"];
    for (const field of required) {
      if (!b[field] || typeof b[field] !== "string" || !b[field].trim()) {
        return res.status(400).json({ success: false, error: `Missing required field: ${field}` });
      }
    }
    if (typeof b.willingToSupportFinancially !== "boolean" || typeof b.agreesToRulesAndDiscipline !== "boolean") {
      return res.status(400).json({ success: false, error: "willingToSupportFinancially and agreesToRulesAndDiscipline must be provided as booleans." });
    }

    const id = `app-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const db = getPool();
    const result = await db.query(
      `INSERT INTO member_applications (
        id, full_name, nickname, dob, gender, occupation, residence, phone, email,
        social_handles, referrer, prior_group_member, prior_group_detail,
        reason_for_joining, contribution_areas, activity_level,
        willing_to_support_financially, agrees_to_rules_and_discipline, status
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,'pending')
      RETURNING *`,
      [
        id,
        b.fullName.trim(),
        b.nickname?.trim() || null,
        b.dob,
        b.gender,
        b.occupation.trim(),
        b.residence.trim(),
        b.phone.trim(),
        b.email.trim(),
        b.socialHandles?.trim() || null,
        b.referrer?.trim() || null,
        Boolean(b.priorGroupMember),
        b.priorGroupDetail?.trim() || null,
        b.reasonForJoining.trim(),
        JSON.stringify(Array.isArray(b.contributionAreas) ? b.contributionAreas : []),
        b.activityLevel,
        b.willingToSupportFinancially,
        b.agreesToRulesAndDiscipline,
      ]
    );

    const created = mapApplicationRow(result.rows[0]);
    res.json({ success: true, data: created });
    // Fire-and-forget: the applicant shouldn't wait on an email/WhatsApp
    // round-trip for their submission to complete. Errors are caught and
    // logged inside notifyNewApplication itself.
    notifyNewApplication(created);
  } catch (error: any) {
    console.error("Failed to submit member application:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to submit application." });
  }
});

// Admin: list all applications, newest first
// NOTE: like the rest of this CMS, admin routes are not server-side
// authenticated yet — the CMS login gate is client-side only. This mirrors
// the existing security posture of /api/cms/update and friends.
app.get("/api/applications", async (req, res) => {
  try {
    const db = getPool();
    const result = await db.query("SELECT * FROM member_applications ORDER BY submitted_at DESC");
    res.json({ success: true, data: result.rows.map(mapApplicationRow) });
  } catch (error: any) {
    console.error("Failed to fetch member applications:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load applications." });
  }
});

// Admin: update an application's status (pending/approved/rejected)
app.patch("/api/applications/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!["pending", "approved", "rejected"].includes(status)) {
      return res.status(400).json({ success: false, error: "status must be one of pending, approved, rejected." });
    }
    const db = getPool();
    const result = await db.query(
      "UPDATE member_applications SET status = $1 WHERE id = $2 RETURNING *",
      [status, id]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: "Application not found." });
    }
    res.json({ success: true, data: mapApplicationRow(result.rows[0]) });
  } catch (error: any) {
    console.error("Failed to update member application:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to update application." });
  }
});

// Admin: delete an application
app.delete("/api/applications/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query("DELETE FROM member_applications WHERE id = $1", [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: "Application not found." });
    }
    res.json({ success: true });
  } catch (error: any) {
    console.error("Failed to delete member application:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to delete application." });
  }
});

// --- First General Meeting feedback ---
// Public (no login) submission form at /general-meeting, collecting four
// open-ended questions plus an optional name/anonymous choice. See the
// general_meeting_feedback table comment above for the anonymity rule.

function mapGeneralMeetingFeedbackRow(row: any) {
  return {
    id: row.id,
    displayName: row.display_name,
    isAnonymous: row.is_anonymous,
    expectations: row.expectations,
    suggestedPrograms: row.suggested_programs,
    concerns: row.concerns,
    otherNotes: row.other_notes,
    submittedAt: row.submitted_at,
  };
}

app.post("/api/general-meeting-feedback", async (req, res) => {
  try {
    const b = req.body || {};
    const isAnonymous = Boolean(b.isAnonymous);
    const displayName = !isAnonymous && typeof b.displayName === "string" && b.displayName.trim() ? b.displayName.trim() : null;
    const expectations = typeof b.expectations === "string" && b.expectations.trim() ? b.expectations.trim() : null;
    const suggestedPrograms = typeof b.suggestedPrograms === "string" && b.suggestedPrograms.trim() ? b.suggestedPrograms.trim() : null;
    const concerns = typeof b.concerns === "string" && b.concerns.trim() ? b.concerns.trim() : null;
    const otherNotes = typeof b.otherNotes === "string" && b.otherNotes.trim() ? b.otherNotes.trim() : null;

    if (!expectations && !suggestedPrograms && !concerns && !otherNotes) {
      return res.status(400).json({ success: false, error: "Please fill in at least one of the questions before submitting." });
    }

    const db = getPool();
    const id = `gmf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const result = await db.query(
      `INSERT INTO general_meeting_feedback (id, display_name, is_anonymous, expectations, suggested_programs, concerns, other_notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [id, displayName, isAnonymous, expectations, suggestedPrograms, concerns, otherNotes]
    );
    res.json({ success: true, data: mapGeneralMeetingFeedbackRow(result.rows[0]) });
  } catch (error: any) {
    console.error("Failed to submit general meeting feedback:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to submit feedback." });
  }
});

// Admin: list all submissions, newest first (NOTE: like the rest of this
// CMS, admin routes are not server-side authenticated yet — see the note
// above GET /api/applications).
app.get("/api/admin/general-meeting-feedback", async (req, res) => {
  try {
    const db = getPool();
    const result = await db.query("SELECT * FROM general_meeting_feedback ORDER BY submitted_at DESC");
    res.json({ success: true, data: result.rows.map(mapGeneralMeetingFeedbackRow) });
  } catch (error: any) {
    console.error("Failed to load general meeting feedback:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load feedback." });
  }
});

app.delete("/api/admin/general-meeting-feedback/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query("DELETE FROM general_meeting_feedback WHERE id = $1", [id]);
    if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Submission not found." });
    res.json({ success: true });
  } catch (error: any) {
    console.error("Failed to delete general meeting feedback:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to delete submission." });
  }
});

// Admin: re-send an existing application's PDF to email/WhatsApp on demand
// — useful the first time WHATSAPP_GROUP_ID gets configured (to backfill
// applications that came in before it was set up), or any time the
// unofficial WhatsApp connection dropped and missed one.
app.post("/api/admin/applications/:id/resend", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query("SELECT * FROM member_applications WHERE id = $1", [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: "Application not found." });
    }
    const app_ = mapApplicationRow(result.rows[0]);
    const { emailSent, whatsappSent } = await notifyNewApplication(app_);
    res.json({ success: true, emailSent, whatsappSent, emailConfigured: !!getApplicationNotifyEmail(), whatsappConfigured: isWhatsAppConfigured() });
  } catch (error: any) {
    console.error("Failed to resend application notifications:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to resend notifications." });
  }
});

// Admin: WhatsApp connection status, for a small badge in the CMS so the
// admin can tell at a glance whether the unofficial WhatsApp link is up —
// this is meaningfully more likely to silently drop than the SMTP/Paystack
// integrations, since it isn't an official, supported API.
app.get("/api/admin/whatsapp/status", async (req, res) => {
  res.json({
    success: true,
    data: {
      configured: isWhatsAppConfigured(),
      ready: isWhatsAppReady(),
      hasPendingQr: hasPendingQrCode(),
      emailConfigured: !!getApplicationNotifyEmail(),
    },
  });
});

// Admin: list every WhatsApp group the linked account currently belongs to
// — used to find a group's ID to paste into WHATSAPP_GROUP_ID. The linked
// account has to already be a member of the target group (added from a
// phone, same as any normal group membership) before it shows up here.
app.get("/api/admin/whatsapp/groups", async (req, res) => {
  try {
    const groups = await listWhatsAppGroups();
    res.json({ success: true, data: groups });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to list WhatsApp groups." });
  }
});

// Admin: manually trigger the monthly welfare dues report (see
// sendMonthlyDuesReport above) — for testing the message/WhatsApp delivery
// without waiting for the last day of the month, or to resend a period on
// demand. Defaults to the current month; pass { "period": "2026-08" } in the
// body to target a different one. Always bypasses the "already sent this
// period" dedup so it's safe to call repeatedly while testing.
app.post("/api/admin/dues-report/send", async (req, res) => {
  try {
    const bodyPeriod = typeof req.body?.period === "string" ? req.body.period : undefined;
    const period = bodyPeriod && /^\d{4}-\d{2}$/.test(bodyPeriod) ? bodyPeriod : currentDuesPeriod();
    const kind = typeof req.body?.kind === "string" ? req.body.kind : "final";
    const duesKind: DuesKind = req.body?.duesKind === "executive" ? "executive" : "welfare";

    if (kind === "obligation") {
      const result = await sendDuesObligationNotice(period, duesKind, { force: true });
      return res.json({ success: true, data: { kind, duesKind, period, ...result } });
    }
    if (kind === "mid-month") {
      const result = await sendDuesReminder(period, duesKind, "mid-month", "🔔 *Mid-Month Reminder*", { force: true });
      return res.json({ success: true, data: { kind, duesKind, period, ...result } });
    }
    if (kind === "countdown") {
      const daysLeft = [1, 2, 3, 4].includes(Number(req.body?.daysLeft)) ? Number(req.body.daysLeft) : 3;
      const heading = `⏰ *${daysLeft} day${daysLeft === 1 ? "" : "s"} left this month!*`;
      const result = await sendDuesReminder(period, duesKind, `countdown-${daysLeft}`, heading, { force: true });
      return res.json({ success: true, data: { kind, duesKind, period, daysLeft, ...result } });
    }
    // Default: the final tagged paid/unpaid report.
    const result = await sendMonthlyDuesReport(period, duesKind, { force: true });
    res.json({ success: true, data: { kind: "final", ...result } });
  } catch (error: any) {
    console.error("Failed to send dues report:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to send dues report." });
  }
});


// --- MEMBER PORTAL: ACCOUNTS, AUTH, PAYMENTS ---
//
// member_accounts is the real login + profile a family member uses to sign
// into their own portal (distinct from member_applications, and distinct
// from the CMS `users` admin/moderator accounts). Never exposed via the
// public cms_sections mechanism.

function mapMemberRow(row: any) {
  return {
    id: row.id,
    fullName: row.full_name,
    username: row.username || "",
    email: row.email,
    bio: row.bio || "",
    image: row.image || undefined,
    chapter: row.chapter || undefined,
    role: row.role || undefined,
    phone: row.phone || undefined,
    profession: row.profession || undefined,
    businessName: row.business_name || undefined,
    businessDescription: row.business_description || undefined,
    skills: row.skills || undefined,
    duesAmount: Number(row.dues_amount),
    executiveDuesAmount: Number(row.executive_dues_amount || 0),
    currency: row.currency,
    status: row.status,
    mustChangePassword: row.must_change_password === true,
    createdAt: row.created_at,
  };
}

function mapSignupRequestRow(row: any) {
  return {
    id: row.id,
    fullName: row.full_name,
    username: row.username,
    email: row.email,
    phone: row.phone,
    status: row.status,
    createdAt: row.created_at,
    decidedAt: row.decided_at || undefined,
  };
}

function mapDuesRow(row: any) {
  return {
    id: row.id,
    memberId: row.member_id,
    amount: Number(row.amount),
    currency: row.currency,
    period: row.period,
    reference: row.reference,
    status: row.status,
    channel: row.channel || undefined,
    paidAt: row.paid_at || undefined,
    createdAt: row.created_at,
  };
}

function mapEventPaymentRow(row: any) {
  return {
    id: row.id,
    memberId: row.member_id || undefined,
    eventId: row.event_id,
    eventTitle: row.event_title,
    amount: Number(row.amount),
    currency: row.currency,
    reference: row.reference,
    status: row.status,
    channel: row.channel || undefined,
    guestName: row.guest_name || undefined,
    guestEmail: row.guest_email || undefined,
    guestPhone: row.guest_phone || undefined,
    tierLabel: row.tier_label || undefined,
    targetAmount: row.target_amount != null ? Number(row.target_amount) : undefined,
    ticketToken: row.ticket_token || undefined,
    checkedInAt: row.checked_in_at || undefined,
    paidAt: row.paid_at || undefined,
    createdAt: row.created_at,
  };
}

function mapBillRow(row: any) {
  return {
    id: row.id,
    memberId: row.member_id,
    label: row.label,
    amount: Number(row.amount),
    currency: row.currency,
    reference: row.reference || undefined,
    status: row.status,
    channel: row.channel || undefined,
    paidAt: row.paid_at || undefined,
    createdAt: row.created_at,
  };
}

function mapRsvpRow(row: any) {
  return {
    id: row.id,
    memberId: row.member_id,
    eventId: row.event_id,
    eventTitle: row.event_title,
    response: row.response,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function getEventById(eventId: string) {
  const db = getPool();
  const result = await db.query("SELECT items FROM cms_sections WHERE section = 'events'");
  const items = result.rows[0]?.items || DEFAULT_EVENTS;
  return (items as any[]).find((e) => e.id === eventId) || null;
}

// How much of event's required total a member/guest has paid so far, and
// what they're actually paying toward — needed because event payments can
// now happen in installments (several separate rows over time instead of
// one). `target` is the flat price for a non-tiered event; for a tiered
// event it's null until their first SUCCESSFUL payment locks in whichever
// category they chose (so a half-finished, abandoned, or failed attempt
// never commits them to anything, and they can freely pick again). Once
// locked in, `target`/`tierLabel` come from that first successful row's
// own target_amount/tier_label rather than the event's current CMS config,
// so a later edit to the event's tiers can't retroactively change what an
// already-paying person owes.
async function getEventPaymentProgress(
  event: any,
  identity: { memberId: string } | { guestEmail: string }
): Promise<{ paid: number; target: number | null; tierLabel: string | null; commitmentRowId: string | null; guestName: string | null }> {
  const db = getPool();
  const isMember = "memberId" in identity;
  const result = await db.query(
    `SELECT id, amount, target_amount, tier_label, status, guest_name FROM event_payments
     WHERE event_id = $1 AND ${isMember ? "member_id = $2" : "member_id IS NULL AND guest_email = $2"}
     ORDER BY created_at ASC`,
    [event.id, isMember ? identity.memberId : identity.guestEmail]
  );
  const rows = result.rows;
  const paid = rows
    .filter((r: any) => r.status === "success")
    .reduce((sum: number, r: any) => sum + Number(r.amount), 0);
  const firstSuccess = rows.find((r: any) => r.status === "success");

  const tiers = Array.isArray(event.priceTiers) ? event.priceTiers : [];
  let target: number | null = null;
  let tierLabel: string | null = null;
  if (firstSuccess) {
    const storedTarget = firstSuccess.target_amount != null ? Number(firstSuccess.target_amount) : null;
    if (storedTarget != null) {
      target = storedTarget;
      tierLabel = firstSuccess.tier_label || null;
    } else if (tiers.length === 0) {
      // A successful row from before target_amount existed (or a manually
      // logged admin payment) — a flat event's target is just its own
      // price regardless.
      const price = Number(event.price) || 0;
      target = price > 0 ? price : null;
    }
  } else if (tiers.length === 0) {
    // No payment yet, but a flat-price event's target is known upfront.
    const price = Number(event.price) || 0;
    target = price > 0 ? price : null;
  }
  // else: tiered event, no successful payment yet — target stays null
  // until the payer's first payment picks a category.

  // The "commitment" row (see the big comment above) is also the one row a
  // QR ticket gets issued against — see ensureTicketToken below.
  return { paid, target, tierLabel, commitmentRowId: firstSuccess ? firstSuccess.id : null, guestName: firstSuccess?.guest_name || null };
}

// Assigns this payer's commitment row a random opaque ticket token the
// first time it's asked for (idempotent — returns the existing one on any
// later call instead of generating a new one, so a member or guest's QR
// code doesn't change out from under them between visits).
async function ensureTicketToken(commitmentRowId: string): Promise<string> {
  const db = getPool();
  const existing = await db.query("SELECT ticket_token FROM event_payments WHERE id = $1", [commitmentRowId]);
  const current = existing.rows[0]?.ticket_token;
  if (current) return current;
  const token = crypto.randomBytes(16).toString("hex");
  await db.query("UPDATE event_payments SET ticket_token = $1 WHERE id = $2", [token, commitmentRowId]);
  return token;
}

// Shared by the check-in endpoints below: an event must both have QR
// check-in turned on AND have its current doorStaffKey match the one the
// scanner page was given — anyone who regenerates the key immediately
// invalidates every previously shared door-staff link.
function checkInKeyIsValid(event: any, doorKey: unknown): boolean {
  return !!event.checkInEnabled && typeof doorKey === "string" && !!event.doorStaffKey && doorKey === event.doorStaffKey;
}

// Shared by both the member and guest event-payment initialize routes
// below. Validates + resolves ONE installment payment toward an event's
// required total (see getEventPaymentProgress above for how that total is
// determined). A flat-price event is a fixed fee — like dues — so an
// installment may not exceed what's actually still owed; a tiered
// "minimum contribution" event explicitly allows paying more than the
// minimum, so no upper bound is enforced there once a category is chosen.
function resolveEventPaymentAmount(
  event: any,
  input: { tierId?: unknown; amount?: unknown },
  progress: { paid: number; target: number | null; tierLabel: string | null }
): { amount: number; tierLabel: string | null; targetAmount: number } | { error: string } {
  const currency = event.currency || getDuesCurrency();
  const tiers = Array.isArray(event.priceTiers) ? event.priceTiers : [];
  const isTiered = tiers.length > 0;

  let targetAmount: number;
  let tierLabel: string | null;
  if (progress.target !== null) {
    // Already committed (a prior successful payment, or just the flat
    // price) — every installment from here pays toward this same target;
    // tierId is ignored once committed.
    targetAmount = progress.target;
    tierLabel = progress.tierLabel;
  } else if (isTiered) {
    const tierId = typeof input.tierId === "string" ? input.tierId : "";
    const tier = tiers.find((t: any) => t && t.id === tierId);
    if (!tier) {
      return { error: "Please choose a contribution category." };
    }
    targetAmount = Number(tier.minAmount) || 0;
    tierLabel = typeof tier.label === "string" ? tier.label : null;
  } else {
    return { error: "This event does not require payment." };
  }

  const remaining = Math.max(targetAmount - progress.paid, 0);
  if (remaining <= 0.01) {
    return { error: "This has already been paid in full." };
  }

  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { error: "Please enter a valid amount greater than zero." };
  }
  if (!isTiered && amount > remaining + 0.01) {
    return { error: `You only owe ${currency} ${remaining.toFixed(2)} for this event.` };
  }

  return { amount, tierLabel, targetAmount };
}

// --- Member login / self-service ---

app.post("/api/member/login", async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ success: false, error: "Username and password are required." });
    }
    const db = getPool();
    const result = await db.query("SELECT * FROM member_accounts WHERE username = $1", [String(username).trim().toLowerCase()]);
    const row = result.rows[0];
    if (!row) {
      return res.status(401).json({ success: false, error: "Invalid username or password." });
    }
    if (row.status !== "active") {
      return res.status(403).json({ success: false, error: "This account has been suspended. Contact an admin." });
    }
    const matches = await bcrypt.compare(password, row.password_hash);
    if (!matches) {
      return res.status(401).json({ success: false, error: "Invalid username or password." });
    }
    const token = jwt.sign({ memberId: row.id }, getJwtSecret(), { expiresIn: "30d" });
    res.json({ success: true, data: { token, member: mapMemberRow(row) } });
  } catch (error: any) {
    console.error("Member login failed:", error);
    res.status(500).json({ success: false, error: error.message || "Login failed." });
  }
});

// Public, unauthenticated by necessity — this is exactly what a member who
// can't log in needs. Deliberately returns the same generic message
// whether or not the username exists, and never a 404/409 either way, so
// nothing here can be used to enumerate which usernames are registered.
// Mirrors the existing "reset my password" option in the WhatsApp
// self-service menu (same generateTempPassword + must_change_password
// pattern) — this is just the web-login-page equivalent for a member who
// isn't messaging the bot.
app.post("/api/member/forgot-password", async (req, res) => {
  const genericMessage = "If that username exists, a new temporary password has been sent to the email and WhatsApp number on file for that account.";
  try {
    const username = typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase() : "";
    if (!username) {
      return res.status(400).json({ success: false, error: "Please enter your username." });
    }
    const db = getPool();
    const result = await db.query("SELECT * FROM member_accounts WHERE username = $1 AND status = 'active'", [username]);
    const row = result.rows[0];
    if (row) {
      const tempPassword = generateTempPassword();
      const passwordHash = await bcrypt.hash(tempPassword, 10);
      await db.query("UPDATE member_accounts SET password_hash = $2, must_change_password = true WHERE id = $1", [row.id, passwordHash]);
      await sendPasswordResetEmail(row.full_name, row.email, row.username, tempPassword);
      const jid = phoneToWhatsAppJid(row.phone);
      if (jid) {
        await sendWhatsAppText(
          jid,
          `🔑 Your DE ELITES FAMILY password was reset from the login page.\n\nUsername: *${row.username}*\nNew Temporary Password: *${tempPassword}*\n\nLog in at ${getSiteUrl()} — you'll be asked to choose your own password right away.\n\nDidn't request this? Contact an admin.`
        );
      }
      console.log(`[Member Portal] Password reset via "forgot password" for member ${row.id}.`);
    }
    // Same response either way (see comment above this handler).
    res.json({ success: true, message: genericMessage });
  } catch (error: any) {
    console.error("Failed to process forgot-password request:", error);
    // Still avoid leaking anything specific — just a generic failure.
    res.status(500).json({ success: false, error: "Something went wrong. Please try again, or contact an admin." });
  }
});

app.get("/api/member/me", requireMemberAuth, async (req: any, res) => {
  try {
    const db = getPool();
    const result = await db.query("SELECT * FROM member_accounts WHERE id = $1", [req.memberId]);
    if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Member not found." });
    res.json({ success: true, data: mapMemberRow(result.rows[0]) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load profile." });
  }
});

// Members may only edit their own bio/avatar/phone/profession/business/
// skills — email, password, dues amount, and status all require admin
// action. The profession/business/skills fields follow the exact same
// "member-edited only, admin views read-only" pattern as bio (see
// mapMemberRow and the CMS's Member Accounts tab).
app.patch("/api/member/me", requireMemberAuth, async (req: any, res) => {
  try {
    const { bio, image, phone, profession, businessName, businessDescription, skills } = req.body || {};
    const db = getPool();
    const result = await db.query(
      `UPDATE member_accounts
       SET bio = COALESCE($2, bio), image = COALESCE($3, image), phone = COALESCE($4, phone),
           profession = COALESCE($5, profession), business_name = COALESCE($6, business_name),
           business_description = COALESCE($7, business_description), skills = COALESCE($8, skills)
       WHERE id = $1 RETURNING *`,
      [
        req.memberId,
        typeof bio === "string" ? bio : null,
        typeof image === "string" ? image : null,
        typeof phone === "string" ? phone : null,
        typeof profession === "string" ? profession : null,
        typeof businessName === "string" ? businessName : null,
        typeof businessDescription === "string" ? businessDescription : null,
        typeof skills === "string" ? skills : null,
      ]
    );
    if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Member not found." });
    res.json({ success: true, data: mapMemberRow(result.rows[0]) });
  } catch (error: any) {
    console.error("Failed to update member profile:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to update profile." });
  }
});

app.post("/api/member/change-password", requireMemberAuth, async (req: any, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword || String(newPassword).length < 8) {
      return res.status(400).json({ success: false, error: "Current password and a new password (min 8 characters) are required." });
    }
    const db = getPool();
    const result = await db.query("SELECT * FROM member_accounts WHERE id = $1", [req.memberId]);
    const row = result.rows[0];
    if (!row) return res.status(404).json({ success: false, error: "Member not found." });
    const matches = await bcrypt.compare(currentPassword, row.password_hash);
    if (!matches) return res.status(401).json({ success: false, error: "Current password is incorrect." });
    const newHash = await bcrypt.hash(String(newPassword), 10);
    const updated = await db.query(
      "UPDATE member_accounts SET password_hash = $2, must_change_password = false WHERE id = $1 RETURNING *",
      [req.memberId, newHash]
    );
    res.json({ success: true, message: "Password updated.", data: mapMemberRow(updated.rows[0]) });
  } catch (error: any) {
    console.error("Failed to change member password:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to change password." });
  }
});

// --- Member self-service via WhatsApp DM ---
//
// A member can message the linked WhatsApp number directly (never the
// group) to reset their own password, or update their phone number or
// email, without needing to already be logged in — handy since a forgotten
// password is exactly the situation /api/member/change-password above can't
// help with (it requires knowing the current password).
//
// Identity is established purely by matching the sender's WhatsApp phone
// number against the phone-on-file for an active member — functionally the
// same trust level as an SMS-based "forgot password" flow: only someone who
// actually controls that real phone number's WhatsApp account can trigger
// this. If a member's phone number on file is wrong, outdated, or missing,
// this won't recognize them — they'd need an admin to fix it (CMS -> Member
// Accounts) first, or log in with their existing credentials and update it
// themselves via the portal's Profile tab.
//
// This only ever runs over a private 1-on-1 DM to the bot's own linked
// number — see the messages.upsert listener in whatsapp.ts, which never
// passes group messages here, so nothing posted in WHATSAPP_GROUP_ID (or
// any other group that account belongs to) can ever trigger an account
// change. Registered once at startup via onIncomingDirectMessage, right
// below initWhatsApp() further down this file.

// Generates a random, readable temporary password — same purpose as the
// one an admin types by hand in the CMS's member-reset flow, just generated
// automatically here since there's no admin typing it in during a WhatsApp
// conversation. Avoids visually ambiguous characters (0/O, 1/l/I) since
// it'll likely get typed back in by hand on a phone.
function generateTempPassword(): string {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(10);
  let out = "";
  for (let i = 0; i < 10; i++) out += chars[bytes[i] % chars.length];
  return out;
}

// The last 9 digits of a phone number, stripped of everything else —
// invariant whether the number is stored locally ("0244123456") or with a
// country code ("233244123456"), so this is what lets an incoming WhatsApp
// sender's number get identity-matched against a member's phone-on-file
// without caring which format either one happens to be in.
function phoneLast9Digits(phone: string | null | undefined): string | undefined {
  if (!phone) return undefined;
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 9 ? digits.slice(-9) : undefined;
}

// Finds the active member whose phone-on-file matches an incoming WhatsApp
// JID's number (e.g. "233244123456@s.whatsapp.net"). Loads every active
// member with a phone on file and compares in JS rather than in SQL — the
// member list here is small, and this sidesteps ever having to normalize
// formats inside a query.
async function findMemberByWhatsAppJid(
  jid: string
): Promise<{ id: string; fullName: string; username: string; email: string } | undefined> {
  const senderDigits = phoneLast9Digits(jid.split("@")[0]);
  if (!senderDigits) return undefined;
  const db = getPool();
  const result = await db.query(
    "SELECT id, full_name, username, email, phone FROM member_accounts WHERE status = 'active' AND phone IS NOT NULL AND phone != ''"
  );
  const match = result.rows.find((row: any) => phoneLast9Digits(row.phone) === senderDigits);
  if (!match) return undefined;
  return { id: match.id, fullName: match.full_name, username: match.username, email: match.email };
}

// Normalizes a member-typed phone number into this app's standard local
// storage format (e.g. "0244123456") — accepts the same shapes
// phoneToWhatsAppJid tolerates elsewhere in this file (local, or with
// country code), undefined for anything that doesn't clearly match either.
function normalizePhoneToLocal(input: string): string | undefined {
  const digits = input.replace(/\D/g, "");
  if (digits.length === 10 && digits.startsWith("0")) return digits;
  if (digits.length === 12 && digits.startsWith("233")) return "0" + digits.slice(3);
  if (digits.length === 9) return "0" + digits;
  return undefined;
}

type WhatsAppSelfServiceStep =
  | "menu"
  | "awaiting_phone"
  | "awaiting_email"
  | "awaiting_profession"
  | "awaiting_business_name"
  | "awaiting_business_description"
  | "awaiting_skills"
  // Self-registration sub-flow — offered instead of the menu above when no
  // existing member account matches the sender's WhatsApp number at all
  // (see the entry point below). memberId is "" (a sentinel, not a real
  // account yet) for the duration of this sub-flow — it ends in a pending
  // member_signup_requests row, not a real account; see
  // POST /api/admin/signup-requests/:id/approve for where the real account
  // actually gets created.
  | "signup_offer"
  | "signup_awaiting_name"
  | "signup_awaiting_email"
  | "signup_awaiting_username"
  // Only reached when we couldn't read a real phone number off the chat at
  // all (see signupPhoneJid below) — asks the member to type it in directly
  // rather than saving something wrong.
  | "signup_awaiting_phone";
interface WhatsAppSelfServiceState {
  step: WhatsAppSelfServiceStep;
  memberId: string;
  expiresAt: number;
  // Accumulated as the member walks through the "update my profile" sub-flow
  // (profession → business name → business description → skills) — each
  // step is skippable, so this only gets whatever they actually answered,
  // and all four are saved together once the sub-flow finishes.
  profileDraft?: {
    profession?: string;
    businessName?: string;
    businessDescription?: string;
    skills?: string;
  };
  // Hold the member's answers through the self-registration sub-flow's
  // three steps (name → email → username) until the signup request is
  // actually submitted.
  signupFullName?: string;
  signupEmail?: string;
  signupUsername?: string;
  // The real phone-number JID resolved for this chat when the sub-flow
  // started (see the `phoneJid` param on handleWhatsAppDirectMessage below).
  // Undefined means we couldn't resolve one automatically — the sub-flow
  // then falls back to signup_awaiting_phone and asks for it directly.
  signupPhoneJid?: string;
}

// In-memory only — these conversations are short-lived (a minute or two of
// back and forth), so there's no need for this to survive a restart. Keyed
// by the sender's JID.
const whatsappSelfServiceState = new Map<string, WhatsAppSelfServiceState>();
const WHATSAPP_SELF_SERVICE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes idle

function whatsappSelfServiceMenu(fullName: string): string {
  return `👋 Hi ${fullName}! I'm the DE ELITES FAMILY account assistant.\n\nWhat would you like to do?\n\n1️⃣ Reset my password\n2️⃣ Update my phone number\n3️⃣ Update my email address\n4️⃣ Update my profile (profession, business, skills)\n5️⃣ Cancel\n\nJust reply with a number (1-5).`;
}

// The main entry point — see the onIncomingDirectMessage registration below
// initWhatsApp() further down this file. Never throws (that registration
// wraps it in a try/catch too, as a second line of defense) — a bug here
// must never crash the WhatsApp connection or, worse, the server. Accepts
// loose matches ("reset", "password", "phone", "email") alongside the exact
// menu numbers, so it's forgiving of however someone naturally replies.
// Which WhatsApp number gets pinged every time a new signup request comes
// in (either path — see notifyAdminOfNewSignupRequest below), so an admin
// doesn't have to keep checking the CMS to notice one. Defaults to the
// number given when this was set up; override with ADMIN_NOTIFY_PHONE in
// .env to point it elsewhere (or set it to an empty string to turn this
// notification off entirely without touching anything else).
function getAdminNotifyPhone(): string {
  return process.env.ADMIN_NOTIFY_PHONE ?? "0546867491";
}

// Best-effort — never throws, never awaited by its callers (see
// insertSignupRequest below). A failure here must never block or fail the
// signup request itself; worst case the admin just doesn't get pinged and
// has to notice the CMS's Signup Requests badge instead.
async function notifyAdminOfNewSignupRequest(request: { fullName: string; username: string }): Promise<void> {
  try {
    const phone = getAdminNotifyPhone();
    if (!phone) return; // explicitly turned off
    const jid = phoneToWhatsAppJid(phone);
    if (!jid) return;
    await sendWhatsAppText(
      jid,
      `🔔 New member signup request waiting for your approval:\n\n*${request.fullName}* (username: ${request.username})\n\nReview it in the CMS → Signup Requests tab.`
    );
  } catch (err) {
    console.error("[Signup Requests] Failed to notify admin of new signup request:", err);
  }
}

// Shared by every entry point that ends in a pending member_signup_requests
// row — the WhatsApp JOIN chat flow (finalizeSignupRequest below) and the
// plain web-form version (POST /api/signup-requests further down this
// file). Pulled out so the two can never drift out of sync on what actually
// gets inserted.
async function insertSignupRequest(fullName: string, username: string, email: string, phone: string) {
  const db = getPool();
  const id = `signup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const result = await db.query(
    `INSERT INTO member_signup_requests (id, full_name, username, email, phone, status)
     VALUES ($1,$2,$3,$4,$5,'pending') RETURNING *`,
    [id, fullName, username, email, phone]
  );
  const created = mapSignupRequestRow(result.rows[0]);
  // Fire-and-forget — neither caller (the WhatsApp chat reply, or the HTTP
  // response for the web form) should wait on this extra send.
  notifyAdminOfNewSignupRequest(created);
  return created;
}

// Shared by both ways the self-registration sub-flow can reach a phone
// number — resolved automatically from the chat's JID, or typed in by the
// member when that resolution fails (see signup_awaiting_username and
// signup_awaiting_phone above).
async function finalizeSignupRequest(fromJid: string, fullName: string, email: string, username: string, phone: string): Promise<string> {
  const created = await insertSignupRequest(fullName, username, email, phone);
  whatsappSelfServiceState.delete(fromJid);
  console.log(`[WhatsApp Self-Service] New signup request submitted via WhatsApp DM: ${created.id} (username ${username}).`);
  return `✅ Thanks, ${fullName.split(" ")[0]}! Your request (username *${username}*) has been submitted for admin review.\n\nYou'll get a message right here with your login details as soon as it's approved. Thanks for your patience! 🙏`;
}

async function handleWhatsAppDirectMessage(fromJid: string, text: string, phoneJid?: string): Promise<string> {
  const now = Date.now();
  const existing = whatsappSelfServiceState.get(fromJid);
  if (existing && existing.expiresAt < now) whatsappSelfServiceState.delete(fromJid);
  const state = whatsappSelfServiceState.get(fromJid);
  const lower = text.toLowerCase().trim();

  // "cancel" always works, at any step.
  if (state && /\bcancel\b/.test(lower)) {
    whatsappSelfServiceState.delete(fromJid);
    return "👍 No changes made. Message me anytime if you need anything else.";
  }

  if (!state) {
    // Prefer the resolved real phone-number JID over fromJid — they're the
    // same value for almost every sender, but fromJid can be an opaque
    // "@lid" JID under WhatsApp's phone-number-privacy addressing, which
    // would never match any member's phone-on-file. See phoneJid's doc
    // comment in whatsapp.ts for why these two can diverge.
    const member = await findMemberByWhatsAppJid(phoneJid || fromJid);
    if (!member) {
      // No account's phone-on-file matches this WhatsApp number — rather
      // than a dead end, offer to create one right here (see the
      // "signup_*" steps below). A member whose account already exists but
      // under a different/missing phone number would also land here; the
      // email-uniqueness check in signup_awaiting_email is what catches
      // that case and sends them to an admin instead of creating a
      // duplicate account.
      whatsappSelfServiceState.set(fromJid, { step: "signup_offer", memberId: "", signupPhoneJid: phoneJid, expiresAt: now + WHATSAPP_SELF_SERVICE_TIMEOUT_MS });
      return "👋 Hi! I couldn't find a DE ELITES FAMILY account linked to this WhatsApp number yet.\n\nWant to set one up right now? It only takes a minute. Reply *JOIN* to get started, or ignore this message if that wasn't you.";
    }
    whatsappSelfServiceState.set(fromJid, { step: "menu", memberId: member.id, expiresAt: now + WHATSAPP_SELF_SERVICE_TIMEOUT_MS });
    return whatsappSelfServiceMenu(member.fullName);
  }

  const db = getPool();

  if (state.step === "menu") {
    const choice =
      lower === "1" || lower.includes("reset") || lower.includes("password")
        ? "1"
        : lower === "2" || lower.includes("phone")
        ? "2"
        : lower === "3" || lower.includes("email")
        ? "3"
        : lower === "4" || lower.includes("profile") || lower.includes("profession") || lower.includes("business") || lower.includes("skills")
        ? "4"
        : lower === "5" || lower.includes("cancel")
        ? "5"
        : null;

    if (choice === "1") {
      const memberRes = await db.query("SELECT full_name, username FROM member_accounts WHERE id = $1", [state.memberId]);
      const member = memberRes.rows[0];
      whatsappSelfServiceState.delete(fromJid);
      if (!member) return "Sorry, I couldn't find your account anymore. Please contact an admin.";
      const tempPassword = generateTempPassword();
      const passwordHash = await bcrypt.hash(tempPassword, 10);
      await db.query("UPDATE member_accounts SET password_hash = $2, must_change_password = true WHERE id = $1", [state.memberId, passwordHash]);
      console.log(`[WhatsApp Self-Service] Password reset for member ${state.memberId} via WhatsApp DM.`);
      return `✅ Your password has been reset!\n\nNew temporary password: *${tempPassword}*\n\nLog in at ${getSiteUrl()} with your username (*${member.username}*) and this password — you'll be asked to choose your own password right away.\n\n🔒 Save this now, I won't send it again. Message me anytime for anything else.`;
    }
    if (choice === "2") {
      whatsappSelfServiceState.set(fromJid, { ...state, step: "awaiting_phone", expiresAt: now + WHATSAPP_SELF_SERVICE_TIMEOUT_MS });
      return "📱 Sure — please send your new phone number (e.g. 0244123456), or reply 'cancel' to stop.";
    }
    if (choice === "3") {
      whatsappSelfServiceState.set(fromJid, { ...state, step: "awaiting_email", expiresAt: now + WHATSAPP_SELF_SERVICE_TIMEOUT_MS });
      return "📧 Sure — please send your new email address, or reply 'cancel' to stop.";
    }
    if (choice === "4") {
      whatsappSelfServiceState.set(fromJid, { ...state, step: "awaiting_profession", profileDraft: {}, expiresAt: now + WHATSAPP_SELF_SERVICE_TIMEOUT_MS });
      return "💼 Let's update your profile! I'll ask a few quick questions — reply 'skip' to leave any of them blank, or 'cancel' to stop.\n\nFirst: what's your profession or occupation?";
    }
    if (choice === "5") {
      whatsappSelfServiceState.delete(fromJid);
      return "👍 No changes made. Message me anytime if you need anything else.";
    }
    return "Sorry, I didn't catch that 🤔 Reply with a number:\n\n1️⃣ Reset my password\n2️⃣ Update my phone number\n3️⃣ Update my email address\n4️⃣ Update my profile (profession, business, skills)\n5️⃣ Cancel";
  }

  if (state.step === "awaiting_phone") {
    const normalized = normalizePhoneToLocal(text.trim());
    if (!normalized) {
      return "That doesn't look like a valid phone number. Please send it like 0244123456, or reply 'cancel' to stop.";
    }
    await db.query("UPDATE member_accounts SET phone = $2 WHERE id = $1", [state.memberId, normalized]);
    whatsappSelfServiceState.delete(fromJid);
    console.log(`[WhatsApp Self-Service] Phone number updated for member ${state.memberId} via WhatsApp DM.`);
    return `✅ Your phone number has been updated to ${normalized}. Message me anytime for anything else!`;
  }

  if (state.step === "awaiting_email") {
    const email = text.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return "That doesn't look like a valid email address. Please send a valid one, or reply 'cancel' to stop.";
    }
    const taken = await db.query("SELECT 1 FROM member_accounts WHERE email = $1 AND id != $2", [email, state.memberId]);
    if ((taken.rowCount ?? 0) > 0) {
      return "That email is already in use by another account. Please send a different one, or reply 'cancel' to stop.";
    }
    await db.query("UPDATE member_accounts SET email = $2 WHERE id = $1", [state.memberId, email]);
    whatsappSelfServiceState.delete(fromJid);
    console.log(`[WhatsApp Self-Service] Email updated for member ${state.memberId} via WhatsApp DM.`);
    return `✅ Your email has been updated to ${email}. This is the address used for your account notifications. Message me anytime for anything else!`;
  }

  // The four profile sub-flow steps all follow the same shape: "skip" moves
  // on without recording an answer, anything else is saved into the
  // in-progress draft, and the final step (skills) writes everything to the
  // database in one UPDATE — mirroring how the Member Portal's profile
  // editor saves profession/businessName/businessDescription/skills
  // together via PATCH /api/member/me.
  if (state.step === "awaiting_profession") {
    const draft = { ...(state.profileDraft || {}) };
    if (lower !== "skip") draft.profession = text.trim();
    whatsappSelfServiceState.set(fromJid, { ...state, step: "awaiting_business_name", profileDraft: draft, expiresAt: now + WHATSAPP_SELF_SERVICE_TIMEOUT_MS });
    return "Got it 👍 Next: do you run a business? If so, what's it called? (reply 'skip' if not)";
  }

  if (state.step === "awaiting_business_name") {
    const draft = { ...(state.profileDraft || {}) };
    if (lower !== "skip") draft.businessName = text.trim();
    whatsappSelfServiceState.set(fromJid, { ...state, step: "awaiting_business_description", profileDraft: draft, expiresAt: now + WHATSAPP_SELF_SERVICE_TIMEOUT_MS });
    return "And briefly, what does that business do? (reply 'skip' to leave blank)";
  }

  if (state.step === "awaiting_business_description") {
    const draft = { ...(state.profileDraft || {}) };
    if (lower !== "skip") draft.businessDescription = text.trim();
    whatsappSelfServiceState.set(fromJid, { ...state, step: "awaiting_skills", profileDraft: draft, expiresAt: now + WHATSAPP_SELF_SERVICE_TIMEOUT_MS });
    return "Last one: any skills you'd like the family to know about? (comma-separate a few, e.g. \"Accounting, Graphic Design\" — or reply 'skip')";
  }

  if (state.step === "awaiting_skills") {
    const draft = { ...(state.profileDraft || {}) };
    if (lower !== "skip") draft.skills = text.trim();
    await db.query(
      `UPDATE member_accounts
       SET profession = COALESCE($2, profession), business_name = COALESCE($3, business_name),
           business_description = COALESCE($4, business_description), skills = COALESCE($5, skills)
       WHERE id = $1`,
      [state.memberId, draft.profession ?? null, draft.businessName ?? null, draft.businessDescription ?? null, draft.skills ?? null]
    );
    whatsappSelfServiceState.delete(fromJid);
    console.log(`[WhatsApp Self-Service] Profile (profession/business/skills) updated for member ${state.memberId} via WhatsApp DM.`);
    return "✅ Thanks! Your profile has been updated. This helps the family know each other better and spot ways to collaborate — only admins can see it for now. Message me anytime for anything else!";
  }

  // Self-registration sub-flow — offered above when no existing account's
  // phone-on-file matches this WhatsApp number. Four short steps (confirm →
  // full name → email → desired username) and a signup REQUEST is
  // submitted — not yet a working account. An admin reviews it in the CMS's
  // Signup Requests tab and approves or rejects it; only approval actually
  // creates the member_accounts row and sends login details (see
  // POST /api/admin/signup-requests/:id/approve further down this file).
  // This deliberately trades "instant access" for "an admin always signs
  // off on who gets a portal login" — if that trade-off ever changes, this
  // is the block to revisit.
  if (state.step === "signup_offer") {
    if (lower === "join" || lower.includes("join") || lower === "yes" || lower.includes("sign") || lower.includes("start")) {
      whatsappSelfServiceState.set(fromJid, {
        step: "signup_awaiting_name",
        memberId: "",
        signupPhoneJid: state.signupPhoneJid,
        expiresAt: now + WHATSAPP_SELF_SERVICE_TIMEOUT_MS,
      });
      return "Great! Let's get you set up. What's your full name?";
    }
    whatsappSelfServiceState.delete(fromJid);
    return "No problem — message me anytime if you change your mind.";
  }

  if (state.step === "signup_awaiting_name") {
    const fullName = text.trim().replace(/\s+/g, " ");
    if (fullName.length < 2 || fullName.length > 100) {
      return "That doesn't look like a full name — please send your full name, or reply 'cancel' to stop.";
    }
    whatsappSelfServiceState.set(fromJid, {
      step: "signup_awaiting_email",
      memberId: "",
      signupFullName: fullName,
      signupPhoneJid: state.signupPhoneJid,
      expiresAt: now + WHATSAPP_SELF_SERVICE_TIMEOUT_MS,
    });
    return `Thanks, ${fullName.split(" ")[0]}! Now, what's your email address? (used for payment receipts and account recovery)`;
  }

  if (state.step === "signup_awaiting_email") {
    const email = text.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return "That doesn't look like a valid email address. Please send a valid one, or reply 'cancel' to stop.";
    }
    const taken = await db.query("SELECT 1 FROM member_accounts WHERE email = $1", [email]);
    if ((taken.rowCount ?? 0) > 0) {
      whatsappSelfServiceState.delete(fromJid);
      return "That email is already linked to an existing account. If that's you, an admin just needs to update the phone number on file for you — contact an admin, then message me again.";
    }
    const pendingEmail = await db.query("SELECT 1 FROM member_signup_requests WHERE email = $1 AND status = 'pending'", [email]);
    if ((pendingEmail.rowCount ?? 0) > 0) {
      whatsappSelfServiceState.delete(fromJid);
      return "There's already a pending request with that email, waiting on an admin to review it. No need to submit another — you'll be messaged right here once it's decided.";
    }
    whatsappSelfServiceState.set(fromJid, {
      step: "signup_awaiting_username",
      memberId: "",
      signupFullName: state.signupFullName,
      signupEmail: email,
      signupPhoneJid: state.signupPhoneJid,
      expiresAt: now + WHATSAPP_SELF_SERVICE_TIMEOUT_MS,
    });
    return "Last step — pick a username you'd like to log in with (3-32 characters: letters, numbers, dots, underscores, or hyphens only — e.g. ama.serwaa).";
  }

  if (state.step === "signup_awaiting_username") {
    const username = text.trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
      return "That doesn't quite work — usernames are 3-32 characters: letters, numbers, dots, underscores, or hyphens only (no spaces). Try another, or reply 'cancel' to stop.";
    }
    const takenAccount = await db.query("SELECT 1 FROM member_accounts WHERE username = $1", [username]);
    const takenRequest = await db.query("SELECT 1 FROM member_signup_requests WHERE username = $1 AND status = 'pending'", [username]);
    if ((takenAccount.rowCount ?? 0) > 0 || (takenRequest.rowCount ?? 0) > 0) {
      return "That username is already taken. Please try a different one, or reply 'cancel' to stop.";
    }
    const fullName = state.signupFullName || "Member";
    const email = state.signupEmail || "";
    // Prefer the phone-number JID resolved when this sub-flow started over
    // fromJid itself — see signupPhoneJid's doc comment and the "@lid"
    // explanation in whatsapp.ts. If that couldn't be resolved at all
    // (undefined), don't guess: ask the member for their number directly
    // rather than saving something wrong.
    const resolvedPhone = state.signupPhoneJid ? normalizePhoneToLocal(state.signupPhoneJid.split("@")[0]) : undefined;
    if (!resolvedPhone) {
      whatsappSelfServiceState.set(fromJid, {
        step: "signup_awaiting_phone",
        memberId: "",
        signupFullName: fullName,
        signupEmail: email,
        signupUsername: username,
        expiresAt: now + WHATSAPP_SELF_SERVICE_TIMEOUT_MS,
      });
      return "One more thing — I couldn't read a phone number off this chat automatically. What's the best phone number to reach you on? (e.g. 0244123456)";
    }
    return finalizeSignupRequest(fromJid, fullName, email, username, resolvedPhone);
  }

  if (state.step === "signup_awaiting_phone") {
    const resolvedPhone = normalizePhoneToLocal(text.trim());
    if (!resolvedPhone) {
      return "That doesn't look like a valid phone number — please send it as 10 digits starting with 0 (e.g. 0244123456), or reply 'cancel' to stop.";
    }
    return finalizeSignupRequest(fromJid, state.signupFullName || "Member", state.signupEmail || "", state.signupUsername || "", resolvedPhone);
  }

  // Shouldn't be reachable, but fall back safely rather than leaving the
  // member stuck with no response.
  whatsappSelfServiceState.delete(fromJid);
  return "Something went off track — message me again to start over.";
}


app.get("/api/member/dues-history", requireMemberAuth, async (req: any, res) => {
  try {
    const db = getPool();
    const result = await db.query("SELECT * FROM welfare_dues_payments WHERE member_id = $1 ORDER BY created_at DESC", [req.memberId]);
    res.json({ success: true, data: result.rows.map(mapDuesRow) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load dues history." });
  }
});

app.get("/api/member/event-payments", requireMemberAuth, async (req: any, res) => {
  try {
    const db = getPool();
    const result = await db.query("SELECT * FROM event_payments WHERE member_id = $1 ORDER BY created_at DESC", [req.memberId]);
    res.json({ success: true, data: result.rows.map(mapEventPaymentRow) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load event payment history." });
  }
});

// A member's one-off bills — both still-unpaid ones (to show "you owe...")
// and their full history of past ones, newest first either way.
app.get("/api/member/bills", requireMemberAuth, async (req: any, res) => {
  try {
    const db = getPool();
    const result = await db.query("SELECT * FROM member_bills WHERE member_id = $1 ORDER BY created_at DESC", [req.memberId]);
    res.json({ success: true, data: result.rows.map(mapBillRow) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load bills." });
  }
});

// --- Event RSVPs (free events only — paid events use the payment flow
// above as the registration signal instead) ---

// Every RSVP this member has ever submitted, so the UI can show "You said
// Yes" against each event without a separate per-event lookup.
app.get("/api/member/rsvps", requireMemberAuth, async (req: any, res) => {
  try {
    const db = getPool();
    const result = await db.query("SELECT * FROM event_rsvps WHERE member_id = $1 ORDER BY updated_at DESC", [req.memberId]);
    res.json({ success: true, data: result.rows.map(mapRsvpRow) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load RSVPs." });
  }
});

// Submit or change this member's RSVP for one event. Upserted on
// (member_id, event_id) so re-submitting (e.g. Maybe -> Yes) just updates
// the same row instead of piling up duplicates.
app.post("/api/events/:eventId/rsvp", requireMemberAuth, async (req: any, res) => {
  try {
    const { eventId } = req.params;
    const { response } = req.body || {};
    if (!["yes", "no", "maybe"].includes(response)) {
      return res.status(400).json({ success: false, error: "Response must be one of yes, no, maybe." });
    }
    const event = await getEventById(eventId);
    if (!event) return res.status(404).json({ success: false, error: "Event not found." });
    const db = getPool();
    const result = await db.query(
      `INSERT INTO event_rsvps (id, member_id, event_id, event_title, response)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (member_id, event_id)
       DO UPDATE SET response = $5, event_title = $4, updated_at = now()
       RETURNING *`,
      [`rsvp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, req.memberId, eventId, event.title, response]
    );
    res.json({ success: true, data: mapRsvpRow(result.rows[0]) });
  } catch (error: any) {
    console.error("Failed to submit RSVP:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to submit RSVP." });
  }
});

// --- Admin: manage member accounts ---
// NOTE: same posture as the rest of this CMS's admin routes — the CMS login
// gate is client-side only, not server-side authenticated yet.

app.get("/api/admin/members", async (req, res) => {
  try {
    const db = getPool();
    const result = await db.query("SELECT * FROM member_accounts ORDER BY created_at DESC");
    res.json({ success: true, data: result.rows.map(mapMemberRow) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load member accounts." });
  }
});

app.post("/api/admin/members", async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.fullName || !b.username || !b.email || !b.password) {
      return res.status(400).json({ success: false, error: "fullName, username, email, and password are required." });
    }
    if (String(b.password).length < 8) {
      return res.status(400).json({ success: false, error: "Password must be at least 8 characters." });
    }
    const username = String(b.username).trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
      return res.status(400).json({
        success: false,
        error: "Username must be 3-32 characters and can only contain letters, numbers, dots, underscores, and hyphens.",
      });
    }
    const email = String(b.email).trim().toLowerCase();
    const db = getPool();
    const existingUsername = await db.query("SELECT 1 FROM member_accounts WHERE username = $1", [username]);
    if ((existingUsername.rowCount ?? 0) > 0) {
      return res.status(409).json({ success: false, error: "This username is already taken." });
    }
    const existing = await db.query("SELECT 1 FROM member_accounts WHERE email = $1", [email]);
    if ((existing.rowCount ?? 0) > 0) {
      return res.status(409).json({ success: false, error: "An account with this email already exists." });
    }
    const passwordHash = await bcrypt.hash(String(b.password), 10);
    const id = `member-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const result = await db.query(
      `INSERT INTO member_accounts (id, full_name, username, email, password_hash, bio, image, chapter, role, phone, dues_amount, executive_dues_amount, currency, status, must_change_password)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'active',true) RETURNING *`,
      [
        id,
        String(b.fullName).trim(),
        username,
        email,
        passwordHash,
        typeof b.bio === "string" ? b.bio : "",
        b.image || null,
        b.chapter || null,
        b.role || null,
        b.phone || null,
        Number(b.duesAmount) || 0,
        Number(b.executiveDuesAmount) || 0,
        b.currency || getDuesCurrency(),
      ]
    );
    const created = mapMemberRow(result.rows[0]);
    // Best-effort — a failed/mocked email should never block account
    // creation itself, just get surfaced to the admin so they know to share
    // the credentials with the member some other way.
    const emailSent = await sendWelcomeEmail(created.fullName, created.email, created.username, String(b.password));
    res.json({ success: true, data: created, emailSent, mailMock: isMockMailEnabled() });
  } catch (error: any) {
    console.error("Failed to create member account:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to create member account." });
  }
});

// --- Member Portal account signup requests (WhatsApp self-registration) ---
//
// A member submits one of these via the WhatsApp bot's JOIN flow (see
// handleWhatsAppDirectMessage's signup_* steps above) — it's just a request
// at that point, not a working login. An admin reviews it here (surfaced in
// the CMS's Signup Requests tab) and either approves it, which is what
// actually creates the member_accounts row and sends login details, or
// rejects it, which just lets the member know via WhatsApp DM.

// Public: the plain web-form version of the same thing — one form with all
// four fields at once (name, username, contact, email) instead of a
// back-and-forth WhatsApp chat. Submitted from the Member Portal's login
// screen ("Request Access"), or any link shared straight to it (e.g. posted
// in the WhatsApp group). Lands in the exact same member_signup_requests
// queue and gets reviewed the exact same way — only the front door differs.
app.post("/api/signup-requests", async (req, res) => {
  try {
    const b = req.body || {};
    const fullName = typeof b.fullName === "string" ? b.fullName.trim().replace(/\s+/g, " ") : "";
    const username = typeof b.username === "string" ? b.username.trim().toLowerCase() : "";
    const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
    const phoneInput = typeof b.phone === "string" ? b.phone.trim() : "";

    if (fullName.length < 2 || fullName.length > 100) {
      return res.status(400).json({ success: false, error: "Please enter your full name." });
    }
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
      return res.status(400).json({ success: false, error: "Username must be 3-32 characters: letters, numbers, dots, underscores, or hyphens only." });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: "Please enter a valid email address." });
    }
    const phone = normalizePhoneToLocal(phoneInput);
    if (!phone) {
      return res.status(400).json({ success: false, error: "Please enter a valid phone number, e.g. 0244123456." });
    }

    const db = getPool();
    const takenUsernameAccount = await db.query("SELECT 1 FROM member_accounts WHERE username = $1", [username]);
    const takenUsernameRequest = await db.query("SELECT 1 FROM member_signup_requests WHERE username = $1 AND status = 'pending'", [username]);
    if ((takenUsernameAccount.rowCount ?? 0) > 0 || (takenUsernameRequest.rowCount ?? 0) > 0) {
      return res.status(409).json({ success: false, error: "That username is already taken. Please choose a different one." });
    }
    const takenEmailAccount = await db.query("SELECT 1 FROM member_accounts WHERE email = $1", [email]);
    if ((takenEmailAccount.rowCount ?? 0) > 0) {
      return res.status(409).json({ success: false, error: "That email is already linked to an existing account. If that's you, contact an admin to update your details." });
    }
    const takenEmailRequest = await db.query("SELECT 1 FROM member_signup_requests WHERE email = $1 AND status = 'pending'", [email]);
    if ((takenEmailRequest.rowCount ?? 0) > 0) {
      return res.status(409).json({ success: false, error: "There's already a pending request with that email, waiting on an admin to review it." });
    }

    const created = await insertSignupRequest(fullName, username, email, phone);
    console.log(`[Signup Requests] New signup request submitted via web form: ${created.id} (username ${username}).`);
    res.json({ success: true, data: created });
  } catch (error: any) {
    console.error("Failed to submit signup request:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to submit your request." });
  }
});

app.get("/api/admin/signup-requests", async (req, res) => {
  try {
    const db = getPool();
    const result = await db.query("SELECT * FROM member_signup_requests ORDER BY created_at DESC");
    res.json({ success: true, data: result.rows.map(mapSignupRequestRow) });
  } catch (error: any) {
    console.error("Failed to load signup requests:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load signup requests." });
  }
});

app.post("/api/admin/signup-requests/:id/approve", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const reqRes = await db.query("SELECT * FROM member_signup_requests WHERE id = $1", [id]);
    const request = reqRes.rows[0];
    if (!request) return res.status(404).json({ success: false, error: "Signup request not found." });
    if (request.status !== "pending") {
      return res.status(400).json({ success: false, error: `This request was already ${request.status}.` });
    }

    // Re-check for collisions at approval time too — time may have passed
    // since the request came in, and either the username or email could
    // have been claimed in the meantime by an admin manually creating an
    // account, or by another signup request already approved.
    const existingUsername = await db.query("SELECT 1 FROM member_accounts WHERE username = $1", [request.username]);
    if ((existingUsername.rowCount ?? 0) > 0) {
      return res.status(409).json({
        success: false,
        error: "That username has since been taken by another account. Reject this request and ask the member to try again with a different username.",
      });
    }
    const existingEmail = await db.query("SELECT 1 FROM member_accounts WHERE email = $1", [request.email]);
    if ((existingEmail.rowCount ?? 0) > 0) {
      return res.status(409).json({ success: false, error: "That email is already linked to another account." });
    }

    const tempPassword = generateTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 10);
    const memberId = `member-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const created = await db.query(
      `INSERT INTO member_accounts (id, full_name, username, email, password_hash, bio, phone, dues_amount, executive_dues_amount, currency, status, must_change_password)
       VALUES ($1,$2,$3,$4,$5,'',$6,0,0,$7,'active',true) RETURNING *`,
      [memberId, request.full_name, request.username, request.email, passwordHash, request.phone, getDuesCurrency()]
    );
    await db.query("UPDATE member_signup_requests SET status = 'approved', decided_at = now() WHERE id = $1", [id]);

    // Best-effort on both channels — a failed/mocked email or an
    // unreachable WhatsApp connection should never block the approval
    // itself; the CMS response below tells the admin what actually sent so
    // they know whether to share the credentials with the member some
    // other way.
    const emailSent = await sendWelcomeEmail(request.full_name, request.email, request.username, tempPassword);
    let whatsappSent = false;
    const jid = phoneToWhatsAppJid(request.phone);
    if (jid) {
      whatsappSent = await sendWhatsAppText(
        jid,
        `✅ You're approved, ${String(request.full_name).split(" ")[0]}!\n\nUsername: *${request.username}*\nTemporary Password: *${tempPassword}*\n\nLog in at ${getSiteUrl()} (tap "Member Login") — you'll be asked to set your own password right away.`
      );
    }

    res.json({ success: true, data: mapMemberRow(created.rows[0]), emailSent, mailMock: isMockMailEnabled(), whatsappSent });
  } catch (error: any) {
    console.error("Failed to approve signup request:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to approve signup request." });
  }
});

app.post("/api/admin/signup-requests/:id/reject", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query(
      "UPDATE member_signup_requests SET status = 'rejected', decided_at = now() WHERE id = $1 AND status = 'pending' RETURNING *",
      [id]
    );
    if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Pending signup request not found." });
    const request = result.rows[0];
    // Best-effort — their chat with the bot may have expired since they
    // submitted the request, but the message still goes to the right
    // WhatsApp number either way.
    const jid = phoneToWhatsAppJid(request.phone);
    if (jid) {
      await sendWhatsAppText(
        jid,
        `Hi ${String(request.full_name).split(" ")[0]}, your DE ELITES FAMILY account request wasn't approved. Please contact an admin if you have questions.`
      );
    }
    res.json({ success: true, data: mapSignupRequestRow(request) });
  } catch (error: any) {
    console.error("Failed to reject signup request:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to reject signup request." });
  }
});

app.delete("/api/admin/signup-requests/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query("DELETE FROM member_signup_requests WHERE id = $1", [id]);
    if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Signup request not found." });
    res.json({ success: true });
  } catch (error: any) {
    console.error("Failed to delete signup request:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to delete signup request." });
  }
});

app.patch("/api/admin/members/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const b = req.body || {};
    const db = getPool();

    if (typeof b.username === "string" && b.username.trim()) {
      const username = b.username.trim().toLowerCase();
      if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
        return res.status(400).json({
          success: false,
          error: "Username must be 3-32 characters and can only contain letters, numbers, dots, underscores, and hyphens.",
        });
      }
      const existingUsername = await db.query("SELECT 1 FROM member_accounts WHERE username = $1 AND id != $2", [username, id]);
      if ((existingUsername.rowCount ?? 0) > 0) {
        return res.status(409).json({ success: false, error: "This username is already taken." });
      }
      await db.query("UPDATE member_accounts SET username = $2 WHERE id = $1", [id, username]);
    }

    let passwordWasReset = false;
    if (b.resetPassword) {
      if (String(b.resetPassword).length < 8) {
        return res.status(400).json({ success: false, error: "New password must be at least 8 characters." });
      }
      // A reset password is a new temporary password — the member is
      // prompted to replace it with their own the next time they log in.
      const passwordHash = await bcrypt.hash(String(b.resetPassword), 10);
      await db.query("UPDATE member_accounts SET password_hash = $2, must_change_password = true WHERE id = $1", [id, passwordHash]);
      passwordWasReset = true;
    }

    const result = await db.query(
      `UPDATE member_accounts SET
        full_name = COALESCE($2, full_name),
        chapter = COALESCE($3, chapter),
        role = COALESCE($4, role),
        dues_amount = COALESCE($5, dues_amount),
        currency = COALESCE($6, currency),
        status = COALESCE($7, status),
        executive_dues_amount = COALESCE($8, executive_dues_amount),
        phone = COALESCE($9, phone)
       WHERE id = $1 RETURNING *`,
      [
        id,
        typeof b.fullName === "string" ? b.fullName.trim() : null,
        typeof b.chapter === "string" ? b.chapter : null,
        typeof b.role === "string" ? b.role : null,
        b.duesAmount !== undefined ? Number(b.duesAmount) : null,
        typeof b.currency === "string" ? b.currency : null,
        typeof b.status === "string" ? b.status : null,
        b.executiveDuesAmount !== undefined ? Number(b.executiveDuesAmount) : null,
        typeof b.phone === "string" ? b.phone : null,
      ]
    );
    if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Member account not found." });
    const updated = mapMemberRow(result.rows[0]);

    let emailSent: boolean | undefined;
    if (passwordWasReset) {
      emailSent = await sendPasswordResetEmail(updated.fullName, updated.email, updated.username, String(b.resetPassword));
    }
    res.json({ success: true, data: updated, emailSent, mailMock: isMockMailEnabled() });
  } catch (error: any) {
    console.error("Failed to update member account:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to update member account." });
  }
});

// Admin: resend login credentials to an existing member — generates a
// fresh temporary password (the old one is never stored anywhere retrievable,
// only its bcrypt hash) and sends it over both channels, same as approving a
// signup request. Exists for exactly the situation that prompted it: an
// approval's email went out fine but the WhatsApp DM didn't (e.g. the bot's
// WhatsApp connection was down at that moment) — this lets the admin retry
// without having to invent a password by hand via the generic PATCH above.
// whatsappAttempted tells the CMS whether a phone number was even on file to
// try, separately from whether that attempt actually succeeded.
app.post("/api/admin/members/:id/resend-credentials", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query("SELECT * FROM member_accounts WHERE id = $1", [id]);
    const row = result.rows[0];
    if (!row) return res.status(404).json({ success: false, error: "Member account not found." });

    const tempPassword = generateTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 10);
    await db.query("UPDATE member_accounts SET password_hash = $2, must_change_password = true WHERE id = $1", [id, passwordHash]);

    const emailSent = await sendPasswordResetEmail(row.full_name, row.email, row.username, tempPassword);
    const jid = phoneToWhatsAppJid(row.phone);
    let whatsappSent = false;
    if (jid) {
      whatsappSent = await sendWhatsAppText(
        jid,
        `🔑 Your DE ELITES FAMILY login details, resent:\n\nUsername: *${row.username}*\nTemporary Password: *${tempPassword}*\n\nLog in at ${getSiteUrl()} (tap "Member Login") — you'll be asked to set your own password right away.`
      );
    }

    const updated = await db.query("SELECT * FROM member_accounts WHERE id = $1", [id]);
    res.json({
      success: true,
      data: mapMemberRow(updated.rows[0]),
      emailSent,
      mailMock: isMockMailEnabled(),
      whatsappSent,
      whatsappAttempted: Boolean(jid),
    });
  } catch (error: any) {
    console.error("Failed to resend member credentials:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to resend credentials." });
  }
});

app.delete("/api/admin/members/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query("DELETE FROM member_accounts WHERE id = $1", [id]);
    if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Member account not found." });
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to delete member account." });
  }
});

app.get("/api/admin/members/:id/dues", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query("SELECT * FROM welfare_dues_payments WHERE member_id = $1 ORDER BY created_at DESC", [id]);
    res.json({ success: true, data: result.rows.map(mapDuesRow) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load dues history." });
  }
});

app.get("/api/admin/members/:id/event-payments", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query("SELECT * FROM event_payments WHERE member_id = $1 ORDER BY created_at DESC", [id]);
    res.json({ success: true, data: result.rows.map(mapEventPaymentRow) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load event payment history." });
  }
});

app.get("/api/admin/members/:id/executive-dues", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query("SELECT * FROM executive_dues_payments WHERE member_id = $1 ORDER BY created_at DESC", [id]);
    res.json({ success: true, data: result.rows.map(mapDuesRow) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load executive dues history." });
  }
});

app.get("/api/admin/members/:id/bills", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query("SELECT * FROM member_bills WHERE member_id = $1 ORDER BY created_at DESC", [id]);
    res.json({ success: true, data: result.rows.map(mapBillRow) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load bills." });
  }
});

// Who RSVP'd Yes/No/Maybe for a given event, joined with each member's name
// + email so the CMS can show a readable attendee list rather than raw ids.
app.get("/api/admin/events/:eventId/rsvps", async (req, res) => {
  try {
    const { eventId } = req.params;
    const db = getPool();
    const result = await db.query(
      `SELECT r.*, m.full_name, m.email
       FROM event_rsvps r
       JOIN member_accounts m ON m.id = r.member_id
       WHERE r.event_id = $1
       ORDER BY r.updated_at DESC`,
      [eventId]
    );
    const data = result.rows.map((row) => ({
      ...mapRsvpRow(row),
      memberName: row.full_name,
      memberEmail: row.email,
    }));
    res.json({ success: true, data });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load RSVPs." });
  }
});

function mapAdminPaymentRow(row: any) {
  return {
    id: row.id,
    type: row.type,
    memberId: row.member_id || undefined,
    memberName: row.full_name,
    memberEmail: row.email,
    isGuest: !row.member_id,
    label: row.label,
    amount: Number(row.amount),
    currency: row.currency,
    channel: row.channel || undefined,
    tierLabel: row.tier_label || undefined,
    reference: row.reference,
    status: row.status,
    paidAt: row.paid_at || undefined,
    // Set only for an 'event' row (see the main query above, which pulls in
    // NULL for every other type) — when door staff have scanned+confirmed
    // this person's QR ticket. See POST .../undo-checkin for reverting a
    // mistaken scan.
    checkedInAt: row.checked_in_at || undefined,
    createdAt: row.created_at,
  };
}

// Reconciliation: every dues + event + executive dues + one-off bill across
// every member, joined with the member's name/email, newest first — the
// "who paid what" view the CMS Payments tab renders. Combines all four
// payment tables with a UNION ALL rather than four round-trips so
// sorting/paging stays consistent.
app.get("/api/admin/payments", async (req, res) => {
  try {
    const db = getPool();
    const result = await db.query(`
      SELECT wd.id, wd.member_id, ma.full_name, ma.email, 'dues' AS type,
             wd.period AS label, wd.amount, wd.currency, wd.channel, NULL::text AS tier_label,
             wd.reference, wd.status, wd.paid_at, wd.created_at, NULL::timestamptz AS checked_in_at
      FROM welfare_dues_payments wd
      JOIN member_accounts ma ON ma.id = wd.member_id
      UNION ALL
      SELECT ep.id, ep.member_id, COALESCE(ma.full_name, ep.guest_name) AS full_name,
             COALESCE(ma.email, ep.guest_email) AS email, 'event' AS type,
             ep.event_title AS label, ep.amount, ep.currency, ep.channel, ep.tier_label,
             ep.reference, ep.status, ep.paid_at, ep.created_at, ep.checked_in_at
      FROM event_payments ep
      LEFT JOIN member_accounts ma ON ma.id = ep.member_id
      UNION ALL
      SELECT xd.id, xd.member_id, ma.full_name, ma.email, 'executive-dues' AS type,
             xd.period AS label, xd.amount, xd.currency, xd.channel, NULL::text AS tier_label,
             xd.reference, xd.status, xd.paid_at, xd.created_at, NULL::timestamptz AS checked_in_at
      FROM executive_dues_payments xd
      JOIN member_accounts ma ON ma.id = xd.member_id
      UNION ALL
      SELECT mb.id, mb.member_id, ma.full_name, ma.email, 'bill' AS type,
             mb.label AS label, mb.amount, mb.currency, mb.channel, NULL::text AS tier_label,
             mb.reference, mb.status, mb.paid_at, mb.created_at, NULL::timestamptz AS checked_in_at
      FROM member_bills mb
      JOIN member_accounts ma ON ma.id = mb.member_id
      ORDER BY created_at DESC
    `);
    res.json({ success: true, data: result.rows.map(mapAdminPaymentRow) });
  } catch (error: any) {
    console.error("Failed to load admin payments:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load payments." });
  }
});

// Create one or more one-off bills at once — pass a single-element
// memberIds array to bill one person, or several/all member ids to bill a
// group with the same label/amount in one action (each still gets its own
// independent row, so one person's payment/deletion never touches another's).
app.post("/api/admin/bills", async (req, res) => {
  try {
    const b = req.body || {};
    const memberIds: string[] = Array.isArray(b.memberIds) ? b.memberIds.filter((x: any) => typeof x === "string" && x) : [];
    if (memberIds.length === 0) {
      return res.status(400).json({ success: false, error: "At least one recipient is required." });
    }
    const label = typeof b.label === "string" ? b.label.trim() : "";
    if (!label) {
      return res.status(400).json({ success: false, error: "A bill label/description is required." });
    }
    const amount = Number(b.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, error: "Enter a valid amount greater than zero." });
    }

    const db = getPool();
    const membersRes = await db.query("SELECT id, currency FROM member_accounts WHERE id = ANY($1::text[])", [memberIds]);
    if (membersRes.rowCount !== memberIds.length) {
      return res.status(404).json({ success: false, error: "One or more selected members could not be found." });
    }

    const created: any[] = [];
    for (const member of membersRes.rows) {
      const currency = typeof b.currency === "string" && b.currency.trim() ? b.currency.trim().toUpperCase() : member.currency;
      const id = `bill-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const result = await db.query(
        `INSERT INTO member_bills (id, member_id, label, amount, currency, status)
         VALUES ($1,$2,$3,$4,$5,'pending') RETURNING *`,
        [id, member.id, label, amount, currency]
      );
      created.push(result.rows[0]);
    }

    res.json({ success: true, data: created.map(mapBillRow) });
  } catch (error: any) {
    console.error("Failed to create bill(s):", error);
    res.status(500).json({ success: false, error: error.message || "Failed to create bill." });
  }
});

// Edit a still-pending bill's details, or mark it paid manually (a payment
// collected outside Paystack — cash, bank transfer, etc.).
app.patch("/api/admin/bills/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const b = req.body || {};
    const db = getPool();

    if (b.markPaidChannel) {
      const channel = String(b.markPaidChannel).trim() || "cash";
      const result = await db.query(
        `UPDATE member_bills SET status = 'success', paid_at = now(), channel = $2,
           reference = COALESCE(reference, $3)
         WHERE id = $1 RETURNING *`,
        [id, channel, `manual-bill-${id}-${Date.now()}`]
      );
      if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Bill not found." });
      return res.json({ success: true, data: mapBillRow(result.rows[0]) });
    }

    const result = await db.query(
      `UPDATE member_bills SET
        label = COALESCE($2, label),
        amount = COALESCE($3, amount)
       WHERE id = $1 RETURNING *`,
      [id, typeof b.label === "string" && b.label.trim() ? b.label.trim() : null, b.amount !== undefined ? Number(b.amount) : null]
    );
    if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Bill not found." });
    res.json({ success: true, data: mapBillRow(result.rows[0]) });
  } catch (error: any) {
    console.error("Failed to update bill:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to update bill." });
  }
});

app.delete("/api/admin/bills/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query("DELETE FROM member_bills WHERE id = $1", [id]);
    if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Bill not found." });
    res.json({ success: true });
  } catch (error: any) {
    console.error("Failed to delete bill:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to delete bill." });
  }
});

// --- Expenditure (money going OUT) ---
// Not tied to any member — just a description, category, amount, and the
// date the expense happened. Feeds the CMS's Reports tab alongside the
// income side (dues/event/bill payments) tracked elsewhere in this file.

function mapExpenditureRow(row: any) {
  return {
    id: row.id,
    description: row.description,
    category: row.category,
    amount: Number(row.amount),
    currency: row.currency,
    date: row.expense_date instanceof Date ? row.expense_date.toISOString().slice(0, 10) : String(row.expense_date).slice(0, 10),
    createdAt: row.created_at,
  };
}

app.get("/api/admin/expenditures", async (req, res) => {
  try {
    const db = getPool();
    const result = await db.query("SELECT * FROM expenditures ORDER BY expense_date DESC, created_at DESC");
    res.json({ success: true, data: result.rows.map(mapExpenditureRow) });
  } catch (error: any) {
    console.error("Failed to load expenditures:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load expenditures." });
  }
});

app.post("/api/admin/expenditures", async (req, res) => {
  try {
    const b = req.body || {};
    const description = typeof b.description === "string" ? b.description.trim() : "";
    const category = typeof b.category === "string" ? b.category.trim() : "";
    const amount = Number(b.amount);
    const date = typeof b.date === "string" ? b.date.trim() : "";
    if (!description) return res.status(400).json({ success: false, error: "A description is required." });
    if (!category) return res.status(400).json({ success: false, error: "A category is required." });
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, error: "Enter a valid amount greater than zero." });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ success: false, error: "A valid date (YYYY-MM-DD) is required." });
    }
    const currency = typeof b.currency === "string" && b.currency.trim() ? b.currency.trim().toUpperCase() : getDuesCurrency();
    const db = getPool();
    const id = `exp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const result = await db.query(
      `INSERT INTO expenditures (id, description, category, amount, currency, expense_date)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [id, description, category, amount, currency, date]
    );
    res.json({ success: true, data: mapExpenditureRow(result.rows[0]) });
  } catch (error: any) {
    console.error("Failed to create expenditure:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to log expenditure." });
  }
});

app.patch("/api/admin/expenditures/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const b = req.body || {};
    if (b.amount !== undefined && (!Number.isFinite(Number(b.amount)) || Number(b.amount) <= 0)) {
      return res.status(400).json({ success: false, error: "Enter a valid amount greater than zero." });
    }
    if (b.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.date).trim())) {
      return res.status(400).json({ success: false, error: "A valid date (YYYY-MM-DD) is required." });
    }
    const db = getPool();
    const result = await db.query(
      `UPDATE expenditures SET
         description = COALESCE($2, description),
         category = COALESCE($3, category),
         amount = COALESCE($4, amount),
         currency = COALESCE($5, currency),
         expense_date = COALESCE($6, expense_date)
       WHERE id = $1 RETURNING *`,
      [
        id,
        typeof b.description === "string" && b.description.trim() ? b.description.trim() : null,
        typeof b.category === "string" && b.category.trim() ? b.category.trim() : null,
        b.amount !== undefined ? Number(b.amount) : null,
        typeof b.currency === "string" && b.currency.trim() ? b.currency.trim().toUpperCase() : null,
        typeof b.date === "string" && b.date.trim() ? b.date.trim() : null,
      ]
    );
    if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Expenditure not found." });
    res.json({ success: true, data: mapExpenditureRow(result.rows[0]) });
  } catch (error: any) {
    console.error("Failed to update expenditure:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to update expenditure." });
  }
});

app.delete("/api/admin/expenditures/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query("DELETE FROM expenditures WHERE id = $1", [id]);
    if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Expenditure not found." });
    res.json({ success: true });
  } catch (error: any) {
    console.error("Failed to delete expenditure:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to delete expenditure." });
  }
});

// Shared by POST /api/admin/payments (type: 'event') and the bulk-import
// endpoint below. Unlike a self-service payment (which always resolves its
// own tier/target from the event's CURRENT price tiers — see
// resolveEventPaymentAmount), a manually-logged entry is handed its
// tierLabel/targetAmount directly by the admin (or whoever's doing the data
// entry) and just stores them as-is. Leaving both unset keeps the old,
// untiered behavior (fine for a flat-price event or plain bookkeeping); a
// tiered event's payment needs them set to ever register as "fully paid".
async function insertManualEventPayment(params: {
  eventId?: string | null;
  eventTitle: string;
  memberId?: string | null;
  guestName?: string | null;
  amount: number;
  currency?: string | null;
  channel?: string | null;
  status?: string | null;
  tierLabel?: string | null;
  targetAmount?: number | null;
}) {
  const db = getPool();
  let member: any = null;
  if (params.memberId) {
    const memberRes = await db.query("SELECT * FROM member_accounts WHERE id = $1", [params.memberId]);
    member = memberRes.rows[0];
    if (!member) throw new Error(`Member not found: ${params.memberId}`);
  }
  const guestName = !params.memberId && params.guestName ? params.guestName.trim() : "";
  if (!params.memberId && !guestName) {
    throw new Error("A member or guest name is required.");
  }
  const currency = (params.currency && params.currency.trim() ? params.currency.trim().toUpperCase() : "") || member?.currency || getDuesCurrency();
  const channel = params.channel && params.channel.trim() ? params.channel.trim() : "cash";
  const status = params.status && ["pending", "success", "failed"].includes(params.status) ? params.status : "success";
  const id = `ep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const reference = `manual-event-${params.memberId || "guest"}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const result = await db.query(
    `INSERT INTO event_payments
       (id, member_id, event_id, event_title, amount, currency, reference, status, channel, guest_name, tier_label, target_amount, paid_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, CASE WHEN $8 = 'success' THEN now() ELSE NULL END)
     RETURNING *`,
    [
      id, params.memberId || null, params.eventId || "manual", params.eventTitle, params.amount, currency,
      reference, status, channel, params.memberId ? null : guestName, params.tierLabel || null, params.targetAmount ?? null,
    ]
  );
  return {
    ...result.rows[0],
    full_name: member ? member.full_name : guestName,
    email: member ? member.email : null,
    type: "event",
    label: result.rows[0].event_title,
  };
}

// Manually log a payment collected outside Paystack (cash, bank transfer,
// cheque, etc.) so reconciliation stays complete even for offline
// collections. Defaults to status 'success' since a manual entry is
// typically logged after the money already changed hands, but an admin can
// still record 'pending' (a promise) or 'failed' (a bounced payment) for a
// full paper trail.
app.post("/api/admin/payments", async (req, res) => {
  try {
    const b = req.body || {};
    const type = ["event", "dues", "executive-dues"].includes(b.type) ? b.type : null;
    if (!type) {
      return res.status(400).json({ success: false, error: "type must be 'dues', 'executive-dues', or 'event'." });
    }
    const memberId = typeof b.memberId === "string" ? b.memberId : "";
    const guestName = typeof b.guestName === "string" ? b.guestName.trim() : "";
    // Only an 'event' payment may be logged for a guest (no member account)
    // — dues/executive-dues always belong to a member.
    if (!memberId && !(type === "event" && guestName)) {
      return res.status(400).json({ success: false, error: type === "event" ? "A member or guest name is required." : "A member is required." });
    }
    const amount = Number(b.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, error: "Enter a valid amount greater than zero." });
    }
    const status = ["pending", "success", "failed"].includes(b.status) ? b.status : "success";

    const db = getPool();
    let member: any = null;
    if (memberId) {
      const memberRes = await db.query("SELECT * FROM member_accounts WHERE id = $1", [memberId]);
      member = memberRes.rows[0];
      if (!member) return res.status(404).json({ success: false, error: "Member not found." });
    }

    const currency = typeof b.currency === "string" && b.currency.trim() ? b.currency.trim().toUpperCase() : (member?.currency || getDuesCurrency());
    const channel = typeof b.channel === "string" && b.channel.trim() ? b.channel.trim() : "cash";

    let row: any;
    if (type === "dues" || type === "executive-dues") {
      const period = typeof b.period === "string" ? b.period.trim() : "";
      if (!period) {
        return res.status(400).json({ success: false, error: "A dues period (e.g. '2026-08') is required." });
      }
      const table = type === "dues" ? "welfare_dues_payments" : "executive_dues_payments";
      const idPrefix = type === "dues" ? "dp" : "edp";
      const referencePrefix = type === "dues" ? "manual-dues" : "manual-exec-dues";
      const id = `${idPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const reference = `${referencePrefix}-${memberId}-${period}-${Date.now()}`;
      const result = await db.query(
        `INSERT INTO ${table} (id, member_id, amount, currency, period, reference, status, channel, paid_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, CASE WHEN $7 = 'success' THEN now() ELSE NULL END)
         RETURNING *`,
        [id, memberId, amount, currency, period, reference, status, channel]
      );
      row = { ...result.rows[0], full_name: member.full_name, email: member.email, type, label: result.rows[0].period };
    } else {
      let eventTitle = typeof b.eventTitle === "string" ? b.eventTitle.trim() : "";
      const eventId = typeof b.eventId === "string" ? b.eventId.trim() : "";
      if (eventId) {
        const event = await getEventById(eventId);
        if (event) eventTitle = event.title;
      }
      if (!eventTitle) {
        return res.status(400).json({ success: false, error: "An event title is required." });
      }
      const tierLabel = typeof b.tierLabel === "string" && b.tierLabel.trim() ? b.tierLabel.trim() : null;
      const targetAmount = b.targetAmount != null && Number.isFinite(Number(b.targetAmount)) ? Number(b.targetAmount) : null;
      try {
        row = await insertManualEventPayment({
          eventId: eventId || null, eventTitle, memberId: memberId || null, guestName,
          amount, currency, channel, status, tierLabel, targetAmount,
        });
      } catch (e: any) {
        return res.status(400).json({ success: false, error: e.message || "Failed to log payment." });
      }
    }

    res.json({ success: true, data: mapAdminPaymentRow(row) });
  } catch (error: any) {
    console.error("Failed to create manual payment:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to log payment." });
  }
});

// One-off/batch version of the event branch above — logs several event
// payments (a mix of members and guests) against the same event in one
// request, e.g. reconciling a backlog of offline contributions collected
// before QR check-in existed. Each entry is independent: one bad entry is
// reported, not thrown, so the rest still go through.
app.post("/api/admin/payments/bulk-event", async (req, res) => {
  try {
    const b = req.body || {};
    const eventId = typeof b.eventId === "string" ? b.eventId.trim() : "";
    let eventTitle = typeof b.eventTitle === "string" ? b.eventTitle.trim() : "";
    if (eventId) {
      const event = await getEventById(eventId);
      if (event) eventTitle = event.title;
    }
    if (!eventTitle) return res.status(400).json({ success: false, error: "An event title (or valid eventId) is required." });
    const entries = Array.isArray(b.entries) ? b.entries : [];
    if (entries.length === 0) return res.status(400).json({ success: false, error: "entries must be a non-empty array." });

    const logged: any[] = [];
    const failed: any[] = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i] || {};
      const amount = Number(e.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        failed.push({ index: i, error: "Invalid amount.", input: e });
        continue;
      }
      try {
        const row = await insertManualEventPayment({
          eventId: eventId || null,
          eventTitle,
          memberId: typeof e.memberId === "string" ? e.memberId : null,
          guestName: typeof e.guestName === "string" ? e.guestName : null,
          amount,
          currency: typeof e.currency === "string" ? e.currency : undefined,
          channel: typeof e.channel === "string" ? e.channel : undefined,
          status: typeof e.status === "string" ? e.status : undefined,
          tierLabel: typeof e.tierLabel === "string" ? e.tierLabel : null,
          targetAmount: e.targetAmount != null ? Number(e.targetAmount) : null,
        });
        logged.push(mapAdminPaymentRow(row));
      } catch (err: any) {
        failed.push({ index: i, error: err.message || "Failed to log.", input: e });
      }
    }
    res.json({ success: true, data: { logged, failed } });
  } catch (error: any) {
    console.error("Failed to bulk-log event payments:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to log payments." });
  }
});

// Shared by the two admin ticket endpoints below. An event_payments row
// alone isn't enough to know someone's truly fully paid — a member or
// guest-with-email can have several successful rows (installments), so the
// real picture is the SAME aggregation getEventPaymentProgress uses
// everywhere else (the self-service ticket views included). A guest row
// with no email on file (every manually-logged guest payment — see
// insertManualEventPayment) has nothing to aggregate against, so it's
// judged entirely on its own amount vs. its own target_amount instead.
// Returns null when this payer isn't (yet) fully paid, so neither admin
// endpoint ever hands out a ticket ahead of the money actually being in.
async function resolvePayerTicketStatus(event: any, row: any): Promise<{
  commitmentRowId: string; name: string; tierLabel: string | null; paid: number; target: number | null; checkedInAt: string | null;
} | null> {
  const db = getPool();
  if (row.member_id || row.guest_email) {
    const identity = row.member_id ? { memberId: row.member_id as string } : { guestEmail: row.guest_email as string };
    const progress = await getEventPaymentProgress(event, identity);
    if (!progress.commitmentRowId) return null;
    const remaining = progress.target !== null ? Math.max(progress.target - progress.paid, 0) : null;
    if (remaining === null || remaining > 0.01) return null;
    let name = progress.guestName || row.guest_name || "Guest";
    if (row.member_id) {
      const m = await db.query("SELECT full_name FROM member_accounts WHERE id = $1", [row.member_id]);
      name = m.rows[0]?.full_name || "Member";
    }
    const checkedRes = await db.query("SELECT checked_in_at FROM event_payments WHERE id = $1", [progress.commitmentRowId]);
    return {
      commitmentRowId: progress.commitmentRowId, name, tierLabel: progress.tierLabel,
      paid: progress.paid, target: progress.target, checkedInAt: checkedRes.rows[0]?.checked_in_at || null,
    };
  }
  // No member/guest-email identity to aggregate against — this row stands
  // entirely on its own (true for every manually-logged guest entry).
  const paid = Number(row.amount);
  const target = row.target_amount != null ? Number(row.target_amount) : null;
  const remaining = target !== null ? Math.max(target - paid, 0) : null;
  if (remaining === null || remaining > 0.01) return null;
  return {
    commitmentRowId: row.id, name: row.guest_name || "Guest", tierLabel: row.tier_label || null,
    paid, target, checkedInAt: row.checked_in_at || null,
  };
}

// Admin convenience: pull up (and lazily issue) the QR check-in ticket for
// any FULLY PAID event-payment row by its own id — including a guest entry
// that has no email on file, which is otherwise the only identity the
// public self-service ticket views (member JWT, or a guest re-typing their
// email) have to go on. Lets an admin view/download a guest's ticket
// themselves and forward it on (e.g. over WhatsApp) ahead of the event.
app.get("/api/admin/payments/event/:id/ticket", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const rowRes = await db.query("SELECT * FROM event_payments WHERE id = $1", [id]);
    const row = rowRes.rows[0];
    if (!row) return res.status(404).json({ success: false, error: "Payment not found." });
    if (row.status !== "success") {
      return res.status(400).json({ success: false, error: "This payment isn't marked as successful yet." });
    }
    const event = row.event_id ? await getEventById(row.event_id) : null;
    if (!event || !event.checkInEnabled) {
      return res.status(400).json({ success: false, error: "This event doesn't use QR check-in." });
    }
    const status = await resolvePayerTicketStatus(event, row);
    if (!status) {
      return res.status(400).json({ success: false, error: "This person hasn't fully paid yet — no ticket to show." });
    }
    const token = await ensureTicketToken(status.commitmentRowId);
    res.json({
      success: true,
      data: {
        token,
        name: status.name,
        eventTitle: row.event_title,
        tierLabel: status.tierLabel,
        paid: status.paid,
        target: status.target,
      },
    });
  } catch (error: any) {
    console.error("Failed to load admin event ticket:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load ticket." });
  }
});

// Reverts a mistaken/accidental door-staff scan — clears checked_in_at so
// the next real scan of this ticket sets it fresh. Confirming check-in is
// deliberately idempotent (COALESCE — see POST /api/checkin/confirm) so it
// can never silently overwrite a real check-in time; undoing one is a
// separate, explicit admin action instead of just "confirm again".
app.post("/api/admin/payments/event/:id/undo-checkin", async (req, res) => {
  try {
    const { id } = req.params;
    const db = getPool();
    const result = await db.query(
      "UPDATE event_payments SET checked_in_at = NULL WHERE id = $1 RETURNING id",
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ success: false, error: "Payment not found." });
    res.json({ success: true, data: { id } });
  } catch (error: any) {
    console.error("Failed to undo check-in:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to undo check-in." });
  }
});

// Every FULLY PAID payer's QR ticket for one event in a single call — for
// bulk-downloading/distributing tickets ahead of time rather than pulling
// each one up individually from the Payments table. One entry per distinct
// payer (a member, or a guest identified by email, can have several
// successful rows from paying in installments — see
// resolvePayerTicketStatus), not one per raw event_payments row, and a
// payer who hasn't actually finished paying is left out entirely rather
// than handed a ticket early.
app.get("/api/admin/events/:eventId/tickets", async (req, res) => {
  try {
    const { eventId } = req.params;
    const event = await getEventById(eventId);
    if (!event) return res.status(404).json({ success: false, error: "Event not found." });
    const db = getPool();
    const rowsRes = await db.query(
      `SELECT * FROM event_payments WHERE event_id = $1 AND status = 'success' ORDER BY created_at ASC`,
      [eventId]
    );
    const tickets: any[] = [];
    const seenPayers = new Set<string>();
    for (const row of rowsRes.rows) {
      // Dedupe by payer identity — a member or a guest-with-email can have
      // several successful rows (installments) that all resolve to the
      // same commitment row via resolvePayerTicketStatus, so only process
      // each payer once. A guest row with no email has no identity to
      // dedupe by and is always its own standalone payer.
      const payerKey = row.member_id ? `m:${row.member_id}` : row.guest_email ? `g:${row.guest_email}` : `row:${row.id}`;
      if (seenPayers.has(payerKey)) continue;
      seenPayers.add(payerKey);
      const status = await resolvePayerTicketStatus(event, row);
      if (!status) continue; // not fully paid yet — no ticket for them
      const token = await ensureTicketToken(status.commitmentRowId);
      tickets.push({
        id: status.commitmentRowId,
        name: status.name,
        tierLabel: status.tierLabel,
        paid: status.paid,
        target: status.target,
        checkedIn: !!status.checkedInAt,
        token,
      });
    }
    res.json({ success: true, data: { eventTitle: event.title, tickets } });
  } catch (error: any) {
    console.error("Failed to load event tickets:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load tickets." });
  }
});

const PAYMENT_TYPE_TABLES: Record<string, string> = {
  dues: "welfare_dues_payments",
  event: "event_payments",
  "executive-dues": "executive_dues_payments",
  bill: "member_bills",
};

app.delete("/api/admin/payments/:type/:id", async (req, res) => {
  try {
    const { type, id } = req.params;
    const table = PAYMENT_TYPE_TABLES[type];
    if (!table) {
      return res.status(400).json({ success: false, error: "type must be 'dues', 'executive-dues', 'event', or 'bill'." });
    }
    const db = getPool();
    const result = await db.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
    if (result.rowCount === 0) return res.status(404).json({ success: false, error: "Payment record not found." });
    res.json({ success: true });
  } catch (error: any) {
    console.error("Failed to delete payment:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to delete payment." });
  }
});

// Table + the column that backs AdminPaymentRecord.label for each payment
// type — lets one generic edit endpoint (below) cover all four types
// instead of four near-identical ones. Dues/executive-dues: the period
// (e.g. "2026-08"). Event: the event's title. Bill: the bill's own label.
const PAYMENT_TYPE_INFO: Record<string, { table: string; labelColumn: string }> = {
  dues: { table: "welfare_dues_payments", labelColumn: "period" },
  "executive-dues": { table: "executive_dues_payments", labelColumn: "period" },
  event: { table: "event_payments", labelColumn: "event_title" },
  bill: { table: "member_bills", labelColumn: "label" },
};

// True for a payment logged manually by an admin (cash, bank transfer,
// etc.) rather than cleared through Paystack. Manual payments either have
// no reference yet (a bill not yet paid) or a reference explicitly
// prefixed "manual-" (see POST /api/admin/payments above, and the bills'
// markPaidChannel handling further up) — a real Paystack reference (real
// or PAYSTACK_MOCK) is always set immediately at initialize time and never
// carries that prefix (see the "dues-"/"exec-dues-"/"event-"/"bill-"
// reference prefixes elsewhere in this file). Only manual payments may be
// edited below — a real Paystack transaction stays exactly as the gateway
// recorded it.
function isManualPaymentReference(reference: string | null | undefined): boolean {
  return !reference || reference.startsWith("manual-");
}

// Edit a manually-logged payment — amount, currency, status, channel, when
// it was paid, and its period/event-title/bill-label — e.g. fixing a
// typo'd amount, correcting which month a cash payment was meant for, or
// flipping a stuck 'pending' entry to 'success' once confirmed. Real
// Paystack payments are read-only here (see isManualPaymentReference above)
// so the CMS can never make its record disagree with what the gateway
// actually processed; to "fix" one of those, delete and re-log it as a
// manual entry instead.
app.patch("/api/admin/payments/:type/:id", async (req, res) => {
  try {
    const { type, id } = req.params;
    const info = PAYMENT_TYPE_INFO[type];
    if (!info) {
      return res.status(400).json({ success: false, error: "type must be 'dues', 'executive-dues', 'event', or 'bill'." });
    }
    const db = getPool();
    const existing = await db.query(`SELECT * FROM ${info.table} WHERE id = $1`, [id]);
    if (existing.rowCount === 0) return res.status(404).json({ success: false, error: "Payment record not found." });
    const current = existing.rows[0];
    if (!isManualPaymentReference(current.reference)) {
      return res.status(403).json({
        success: false,
        error: "This payment was processed through Paystack and can't be edited here — it stays exactly as the gateway recorded it.",
      });
    }

    const b = req.body || {};
    const amount = b.amount !== undefined ? Number(b.amount) : null;
    if (amount !== null && (!Number.isFinite(amount) || amount <= 0)) {
      return res.status(400).json({ success: false, error: "Enter a valid amount greater than zero." });
    }
    const currency = typeof b.currency === "string" && b.currency.trim() ? b.currency.trim().toUpperCase() : null;
    const status = ["pending", "success", "failed"].includes(b.status) ? b.status : null;
    const channel = typeof b.channel === "string" && b.channel.trim() ? b.channel.trim() : null;
    const label = typeof b.label === "string" && b.label.trim() ? b.label.trim() : null;

    // Accepts an explicit ISO date/time, or the literal "now" as shorthand
    // for "today" (what the CMS's edit form sends for a quick "mark paid
    // today"). Moving status to 'success' without an explicit date fills in
    // "now" automatically — same default the manual-log and markPaidChannel
    // flows already use — but only if there wasn't already a paid_at
    // (don't clobber a real date just because the admin only touched the
    // status). Moving status away from 'success' with no explicit date
    // clears paid_at, since "pending"/"failed" shouldn't carry a paid date.
    let paidAt: string | null = null;
    if (typeof b.paidAt === "string" && b.paidAt.trim()) {
      paidAt = b.paidAt.trim().toLowerCase() === "now" ? new Date().toISOString() : b.paidAt.trim();
    }
    if (status === "success" && !paidAt && !current.paid_at) {
      paidAt = new Date().toISOString();
    }
    const clearPaidAt = !!status && status !== "success" && !paidAt;

    const result = await db.query(
      `UPDATE ${info.table} SET
         amount = COALESCE($2, amount),
         currency = COALESCE($3, currency),
         status = COALESCE($4, status),
         channel = COALESCE($5, channel),
         ${info.labelColumn} = COALESCE($6, ${info.labelColumn}),
         paid_at = CASE WHEN $8 THEN NULL WHEN $7::timestamptz IS NOT NULL THEN $7::timestamptz ELSE paid_at END
       WHERE id = $1 RETURNING *`,
      [id, amount, currency, status, channel, label, paidAt, clearPaidAt]
    );

    const updatedRow = result.rows[0];
    const memberRes = await db.query("SELECT full_name, email FROM member_accounts WHERE id = $1", [updatedRow.member_id]);
    const member = memberRes.rows[0];
    const updatedLabel = type === "event" ? updatedRow.event_title : type === "bill" ? updatedRow.label : updatedRow.period;
    res.json({
      success: true,
      data: mapAdminPaymentRow({ ...updatedRow, full_name: member?.full_name, email: member?.email, type, label: updatedLabel }),
    });
  } catch (error: any) {
    console.error("Failed to update payment:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to update payment." });
  }
});

// --- Reports (CMS "Reports" tab) ---
//
// Three on-demand reports, all read-only (nothing here writes anything).
// Each reuses data/queries that already exist elsewhere in this file rather
// than duplicating logic — getDuesReportRows is the same function the
// monthly WhatsApp dues report is built from.

// Who hasn't (fully) paid a given month's welfare or executive dues —
// exactly the "unpaid" half of the data the WhatsApp report already
// computes, exposed on demand instead of waiting for the end of the month.
app.get("/api/admin/reports/defaulters", async (req, res) => {
  try {
    const kind: DuesKind = req.query.kind === "executive" ? "executive" : "welfare";
    const period =
      typeof req.query.period === "string" && /^\d{4}-\d{2}$/.test(req.query.period) ? req.query.period : currentDuesPeriod();
    const allRows = await getDuesReportRows(period, kind);
    const defaulters = allRows
      .filter((r) => r.paid < r.duesAmount)
      .map((r) => ({
        memberId: r.id,
        fullName: r.fullName,
        email: r.email,
        phone: r.phone,
        duesAmount: r.duesAmount,
        paid: r.paid,
        outstanding: Math.max(0, r.duesAmount - r.paid),
        currency: r.currency,
      }));
    const totalOutstandingByCurrency: Record<string, number> = {};
    for (const d of defaulters) {
      totalOutstandingByCurrency[d.currency] = (totalOutstandingByCurrency[d.currency] || 0) + d.outstanding;
    }
    res.json({
      success: true,
      data: {
        period,
        kind,
        rows: defaulters,
        paidCount: allRows.length - defaulters.length,
        unpaidCount: defaulters.length,
        totalOutstandingByCurrency: Object.entries(totalOutstandingByCurrency).map(([currency, total]) => ({ currency, total })),
      },
    });
  } catch (error: any) {
    console.error("Failed to generate defaulters report:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to generate defaulters report." });
  }
});

// Income (every successful dues/event/bill payment) vs. expenditure, for a
// date range — defaults to the current calendar month if from/to aren't
// given. `to` is treated as inclusive of that whole day. Grouped by
// currency throughout rather than assumed to be a single currency, since
// each payment/expenditure row carries its own.
app.get("/api/admin/reports/financial-summary", async (req, res) => {
  try {
    const today = new Date();
    const defaultFrom = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-01`;
    const defaultTo = today.toISOString().slice(0, 10);
    const from = typeof req.query.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : defaultFrom;
    const to = typeof req.query.to === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? req.query.to : defaultTo;
    const toExclusiveDate = new Date(`${to}T00:00:00Z`);
    toExclusiveDate.setUTCDate(toExclusiveDate.getUTCDate() + 1);
    const toExclusive = toExclusiveDate.toISOString().slice(0, 10);

    const db = getPool();
    const incomeResult = await db.query(
      `SELECT 'dues' AS type, currency, SUM(amount) AS total FROM welfare_dues_payments
         WHERE status = 'success' AND paid_at >= $1::date AND paid_at < $2::date GROUP BY currency
       UNION ALL
       SELECT 'executive-dues', currency, SUM(amount) FROM executive_dues_payments
         WHERE status = 'success' AND paid_at >= $1::date AND paid_at < $2::date GROUP BY currency
       UNION ALL
       SELECT 'event', currency, SUM(amount) FROM event_payments
         WHERE status = 'success' AND paid_at >= $1::date AND paid_at < $2::date GROUP BY currency
       UNION ALL
       SELECT 'bill', currency, SUM(amount) FROM member_bills
         WHERE status = 'success' AND paid_at >= $1::date AND paid_at < $2::date GROUP BY currency`,
      [from, toExclusive]
    );
    const expenditureResult = await db.query(
      `SELECT category, currency, SUM(amount) AS total FROM expenditures
       WHERE expense_date >= $1::date AND expense_date < $2::date
       GROUP BY category, currency
       ORDER BY total DESC`,
      [from, toExclusive]
    );

    const incomeByType = incomeResult.rows.map((r: any) => ({ type: r.type, currency: r.currency, total: Number(r.total) }));
    const expenditureByCategory = expenditureResult.rows.map((r: any) => ({
      category: r.category,
      currency: r.currency,
      total: Number(r.total),
    }));

    const sumByCurrency = (rows: { currency: string; total: number }[]) => {
      const totals: Record<string, number> = {};
      for (const r of rows) totals[r.currency] = (totals[r.currency] || 0) + r.total;
      return Object.entries(totals).map(([currency, total]) => ({ currency, total }));
    };
    const incomeTotals = sumByCurrency(incomeByType);
    const expenditureTotals = sumByCurrency(expenditureByCategory);
    const netTotals = incomeTotals.map((i) => ({
      currency: i.currency,
      total: i.total - (expenditureTotals.find((e) => e.currency === i.currency)?.total || 0),
    }));
    for (const e of expenditureTotals) {
      if (!netTotals.find((n) => n.currency === e.currency)) netTotals.push({ currency: e.currency, total: -e.total });
    }

    res.json({ success: true, data: { from, to, incomeByType, incomeTotals, expenditureByCategory, expenditureTotals, netTotals } });
  } catch (error: any) {
    console.error("Failed to generate financial summary report:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to generate financial summary report." });
  }
});

// One member's full payment history (dues, executive dues, events, bills)
// in one place, with optional from/to date filtering (on when each row was
// created) — "how much has this person paid us, total and in detail."
// Filters in JS rather than SQL since this reuses the same four-table UNION
// as GET /api/admin/payments and the member list here is small enough that
// this is simpler than four separately-parameterized queries.
app.get("/api/admin/reports/member-statement/:memberId", async (req, res) => {
  try {
    const { memberId } = req.params;
    const db = getPool();
    const memberRes = await db.query("SELECT full_name, email FROM member_accounts WHERE id = $1", [memberId]);
    const member = memberRes.rows[0];
    if (!member) return res.status(404).json({ success: false, error: "Member not found." });

    const from = typeof req.query.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : null;
    const to = typeof req.query.to === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? req.query.to : null;
    let toExclusive: string | null = null;
    if (to) {
      const d = new Date(`${to}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + 1);
      toExclusive = d.toISOString().slice(0, 10);
    }

    const result = await db.query(
      `SELECT wd.id, wd.member_id, 'dues' AS type, wd.period AS label, wd.amount, wd.currency, wd.channel, wd.reference, wd.status, wd.paid_at, wd.created_at
       FROM welfare_dues_payments wd WHERE wd.member_id = $1
       UNION ALL
       SELECT ep.id, ep.member_id, 'event' AS type, ep.event_title AS label, ep.amount, ep.currency, ep.channel, ep.reference, ep.status, ep.paid_at, ep.created_at
       FROM event_payments ep WHERE ep.member_id = $1
       UNION ALL
       SELECT xd.id, xd.member_id, 'executive-dues' AS type, xd.period AS label, xd.amount, xd.currency, xd.channel, xd.reference, xd.status, xd.paid_at, xd.created_at
       FROM executive_dues_payments xd WHERE xd.member_id = $1
       UNION ALL
       SELECT mb.id, mb.member_id, 'bill' AS type, mb.label AS label, mb.amount, mb.currency, mb.channel, mb.reference, mb.status, mb.paid_at, mb.created_at
       FROM member_bills mb WHERE mb.member_id = $1
       ORDER BY created_at DESC`,
      [memberId]
    );

    let rows = result.rows;
    if (from) rows = rows.filter((r: any) => new Date(r.created_at) >= new Date(`${from}T00:00:00Z`));
    if (toExclusive) rows = rows.filter((r: any) => new Date(r.created_at) < new Date(`${toExclusive}T00:00:00Z`));

    const mapped = rows.map((r: any) => mapAdminPaymentRow({ ...r, full_name: member.full_name, email: member.email }));
    const totals: Record<string, number> = {};
    for (const r of mapped) {
      if (r.status !== "success") continue;
      totals[r.currency] = (totals[r.currency] || 0) + r.amount;
    }

    res.json({
      success: true,
      data: {
        memberId,
        memberName: member.full_name,
        memberEmail: member.email,
        rows: mapped,
        totalsByCurrency: Object.entries(totals).map(([currency, total]) => ({ currency, total })),
      },
    });
  } catch (error: any) {
    console.error("Failed to generate member statement report:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to generate member statement report." });
  }
});

// --- Payments (Paystack) ---
//
// We never let the client dictate an amount out of thin air. Both
// "initialize" routes look up the trustworthy ceiling server-side (the
// member's configured dues amount, or the event's configured price) and
// write a 'pending' row before telling the client anything, so a Paystack
// verify (or webhook) later has something authoritative to check the
// charge against. Dues payments additionally support paying less than the
// full amount owed for a period (see getDuesPaidSoFar below) — a member can
// make several partial payments toward one period; event registration
// payments stay all-or-nothing since a half-paid event ticket isn't a
// meaningful state.

// Sum of already-successful dues payments a member has made for a given
// period, so both initialize (to cap what can still be paid) and the
// member/admin UIs (to show "GHS 20 of GHS 50 paid") can compute a
// consistent remaining balance.
async function getDuesPaidSoFar(memberId: string, period: string): Promise<number> {
  const db = getPool();
  const result = await db.query(
    `SELECT COALESCE(SUM(amount), 0) AS paid FROM welfare_dues_payments WHERE member_id = $1 AND period = $2 AND status = 'success'`,
    [memberId, period]
  );
  return Number(result.rows[0]?.paid || 0);
}

// Same as getDuesPaidSoFar but against executive_dues_payments — kept as a
// separate function (rather than parameterizing the table name) since it's
// the one place a raw identifier would otherwise get interpolated into SQL.
async function getExecutiveDuesPaidSoFar(memberId: string, period: string): Promise<number> {
  const db = getPool();
  const result = await db.query(
    `SELECT COALESCE(SUM(amount), 0) AS paid FROM executive_dues_payments WHERE member_id = $1 AND period = $2 AND status = 'success'`,
    [memberId, period]
  );
  return Number(result.rows[0]?.paid || 0);
}

// --- Monthly dues reminders + report (WhatsApp) ---
//
// A month-long cadence of nudges, all posted into WhatsApp, all keyed off
// the VM's clock at DUES_REPORT_HOUR, run in parallel for TWO independent
// dues types — regular welfare dues (every active member who owes them) and
// executive dues (only members flagged as executives, on top of their
// regular welfare dues — see executive_dues_amount elsewhere in this file):
//   Day 1        — "a new month has started, dues are due" announcement.
//   Day 15       — mid-month reminder naming whoever still hasn't paid.
//   Last 5 days  — a reminder every day naming whoever still hasn't paid...
//   ...except the very last of those 5 days (the actual last day of the
//     month), which instead posts the full paid/unpaid list and @-tags
//     every member named in it, so everyone gets a direct notification.
// Welfare and executive dues are entirely separate messages (clearly
// labeled) since they're separate obligations with separate member pools —
// an executive owes both and will see both; a non-executive only ever sees
// the welfare ones. Every step is idempotent via dues_report_log (see
// hasDuesEventBeenSent/markDuesEventSent) — a distinct event_key per
// dues-kind+period+event means a service restart or the scheduler's
// periodic check firing more than once inside the send hour can never
// double-post. See maybeSendScheduledDuesReport for the scheduling side;
// POST /api/admin/dues-report/send exercises any of these on demand for
// testing, bypassing that dedup with `force`.

type DuesKind = "welfare" | "executive";

// DUES_REPORT_GROUP_ID lets welfare dues messages go to a different WhatsApp
// group than new-application notifications (e.g. a members-only or
// leadership group) — falls back to WHATSAPP_GROUP_ID so this works with
// zero extra config if you're fine with the same group getting both.
function getDuesReportGroupId(): string | undefined {
  return process.env.DUES_REPORT_GROUP_ID?.trim() || process.env.WHATSAPP_GROUP_ID?.trim() || undefined;
}

// EXEC_DUES_REPORT_GROUP_ID likewise lets executive dues messages go
// somewhere different again (e.g. a dedicated executives-only group) —
// falls back to getDuesReportGroupId() so, with nothing extra set, both
// dues kinds land in the same already-configured channel.
function getExecDuesReportGroupId(): string | undefined {
  return process.env.EXEC_DUES_REPORT_GROUP_ID?.trim() || getDuesReportGroupId();
}

const DUES_KIND_CONFIG: Record<DuesKind, { label: string; groupIdFn: () => string | undefined }> = {
  welfare: { label: "Welfare Dues", groupIdFn: getDuesReportGroupId },
  executive: { label: "Executive Dues", groupIdFn: getExecDuesReportGroupId },
};

// What hour (0-23) to send at, compared against the VM's system clock — see
// DEPLOYMENT.md for a note on checking/matching your server's timezone to
// Ghana time. Defaults to 20 (8pm). Governs every message in this section,
// both dues kinds, not just the final report.
function getDuesReportHour(): number {
  const raw = Number(process.env.DUES_REPORT_HOUR);
  return Number.isInteger(raw) && raw >= 0 && raw <= 23 ? raw : 20;
}

function currentDuesPeriod(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function formatDuesPeriodLabel(period: string): string {
  const [year, month] = period.split("-").map(Number);
  if (!year || !month) return period;
  return new Date(year, month - 1, 1).toLocaleString("en-US", { month: "long", year: "numeric" });
}

// event_key is "<kind>:<period>:<event>", e.g. "welfare:2026-08:obligation",
// "executive:2026-08:mid-month", "welfare:2026-08:countdown-3",
// "executive:2026-08:final-report" — one row per distinct message this
// section can ever send, so every kind/period/event combination is deduped
// independently of every other.
async function hasDuesEventBeenSent(eventKey: string): Promise<boolean> {
  const db = getPool();
  const result = await db.query("SELECT 1 FROM dues_report_log WHERE event_key = $1", [eventKey]);
  return (result.rowCount ?? 0) > 0;
}

async function markDuesEventSent(eventKey: string): Promise<void> {
  const db = getPool();
  await db.query("INSERT INTO dues_report_log (event_key) VALUES ($1) ON CONFLICT DO NOTHING", [eventKey]);
}

interface DuesReportRow {
  id: string;
  fullName: string;
  email?: string;
  phone?: string;
  duesAmount: number;
  currency: string;
  paid: number;
}

// One query: every active member who actually owes this kind of dues,
// alongside however much they've successfully paid toward this specific
// period. Two fully separate, hardcoded query strings rather than
// interpolating a table/column name — same caution as
// getExecutiveDuesPaidSoFar elsewhere in this file, kept deliberately safe
// against ever accidentally interpolating a raw SQL identifier.
async function getDuesReportRows(period: string, kind: DuesKind): Promise<DuesReportRow[]> {
  const db = getPool();
  const query =
    kind === "welfare"
      ? `SELECT ma.id, ma.full_name, ma.email, ma.phone, ma.dues_amount AS amount, ma.currency,
                COALESCE(paid.total, 0) AS paid
         FROM member_accounts ma
         LEFT JOIN (
           SELECT member_id, SUM(amount) AS total FROM welfare_dues_payments
           WHERE period = $1 AND status = 'success' GROUP BY member_id
         ) paid ON paid.member_id = ma.id
         WHERE ma.status = 'active' AND ma.dues_amount > 0
         ORDER BY ma.full_name ASC`
      : `SELECT ma.id, ma.full_name, ma.email, ma.phone, ma.executive_dues_amount AS amount, ma.currency,
                COALESCE(paid.total, 0) AS paid
         FROM member_accounts ma
         LEFT JOIN (
           SELECT member_id, SUM(amount) AS total FROM executive_dues_payments
           WHERE period = $1 AND status = 'success' GROUP BY member_id
         ) paid ON paid.member_id = ma.id
         WHERE ma.status = 'active' AND ma.executive_dues_amount > 0
         ORDER BY ma.full_name ASC`;
  const result = await db.query(query, [period]);
  return result.rows.map((row: any) => ({
    id: row.id,
    fullName: row.full_name,
    email: row.email || undefined,
    phone: row.phone || undefined,
    duesAmount: Number(row.amount),
    currency: row.currency,
    paid: Number(row.paid),
  }));
}

// Turns a locally-entered Ghana number (e.g. "0244123456", the format used
// throughout this app's member forms) into a WhatsApp JID for @-mentioning.
// Also tolerates a number already carrying the country code. Returns
// undefined — never throws — for anything that doesn't clearly match either
// shape, so a malformed/missing phone number just silently doesn't get
// tagged rather than breaking the whole report.
function phoneToWhatsAppJid(phone: string | undefined): string | undefined {
  if (!phone) return undefined;
  const digits = phone.replace(/\D/g, "");
  let normalized: string | undefined;
  if (digits.length === 10 && digits.startsWith("0")) normalized = "233" + digits.slice(1);
  else if (digits.length === 12 && digits.startsWith("233")) normalized = digits;
  else if (digits.length === 9) normalized = "233" + digits;
  if (!normalized) return undefined;
  return `${normalized}@s.whatsapp.net`;
}

// The final-day message: the full paid/unpaid list, with every named member
// @-mentioned (tagged) so they each get a direct WhatsApp notification, not
// just a passive line in a list. Members whose phone number doesn't resolve
// to a tag (see phoneToWhatsAppJid) still appear in the list by name, just
// without a mention.
function buildDuesReportMessage(period: string, rows: DuesReportRow[], kind: DuesKind): { text: string; mentions: string[] } {
  const label = formatDuesPeriodLabel(period);
  const duesLabel = DUES_KIND_CONFIG[kind].label;
  const paid = rows.filter((r) => r.paid >= r.duesAmount);
  const unpaid = rows.filter((r) => r.paid < r.duesAmount);
  const totalOutstanding = unpaid.reduce((sum, r) => sum + Math.max(0, r.duesAmount - r.paid), 0);
  const currency = rows[0]?.currency || getDuesCurrency();
  const mentions: string[] = [];

  const nameWithTag = (r: DuesReportRow): string => {
    const jid = phoneToWhatsAppJid(r.phone);
    if (!jid) return r.fullName;
    mentions.push(jid);
    return `${r.fullName} @${jid.split("@")[0]}`;
  };

  const lines: string[] = [];
  lines.push(`📊 *DE ELITES FAMILY — ${duesLabel} Report: ${label}*`);
  lines.push("");

  if (rows.length === 0) {
    lines.push(`No members currently have ${duesLabel.toLowerCase()} configured.`);
    return { text: lines.join("\n"), mentions };
  }

  lines.push(`✅ *Paid in full* (${paid.length})`);
  lines.push(...(paid.length ? paid.map((r, i) => `${i + 1}. ${nameWithTag(r)}`) : ["_None yet._"]));
  lines.push("");

  if (unpaid.length === 0) {
    lines.push(`🎉 Everyone has paid their ${duesLabel.toLowerCase()} in full this month!`);
  } else {
    lines.push(`⏳ *Not yet paid* (${unpaid.length})`);
    lines.push(
      ...unpaid.map((r, i) => {
        const owed = Math.max(0, r.duesAmount - r.paid);
        const partial = r.paid > 0 ? ` (${r.paid.toFixed(2)} of ${r.duesAmount.toFixed(2)} paid)` : "";
        return `${i + 1}. ${nameWithTag(r)} — owes ${currency} ${owed.toFixed(2)}${partial}`;
      })
    );
    lines.push("");
    lines.push(`💰 Total outstanding: ${currency} ${totalOutstanding.toFixed(2)}`);
  }

  lines.push("");
  lines.push(`_Automated monthly reminder — kindly settle any outstanding ${duesLabel.toLowerCase()}._`);
  return { text: lines.join("\n"), mentions };
}

// Day 1's plain announcement — no per-member list, since the point is just
// "a new month started, go check what you owe", not to call anyone out this
// early. Skipped entirely if no member currently has this kind of dues
// configured.
function buildDuesObligationMessage(period: string, kind: DuesKind): string {
  const label = formatDuesPeriodLabel(period);
  const duesLabel = DUES_KIND_CONFIG[kind].label;
  return [
    `📅 *DE ELITES FAMILY — ${label} ${duesLabel}*`,
    "",
    `A new month has begun! Kindly settle your ${duesLabel.toLowerCase()} for ${label} before month-end — check the Member Portal -> Dues tab for your exact amount and to pay.`,
    "",
    "Thank you for keeping the family strong! 🙏",
  ].join("\n");
}

// Day 15 and the countdown days (last 5 days minus the final one) share this
// shape: a heading plus a plain-name list (no @-tagging — that's reserved
// for the final report) of whoever still hasn't paid.
function buildDuesReminderMessage(period: string, unpaidRows: DuesReportRow[], heading: string, kind: DuesKind): string {
  const label = formatDuesPeriodLabel(period);
  const duesLabel = DUES_KIND_CONFIG[kind].label;
  const lines: string[] = [];
  lines.push(`${heading} — *${label} ${duesLabel}*`);
  lines.push("");
  lines.push("Still outstanding for:");
  lines.push(
    ...unpaidRows.map((r, i) => {
      const owed = Math.max(0, r.duesAmount - r.paid);
      return `${i + 1}. ${r.fullName} — ${r.currency} ${owed.toFixed(2)}`;
    })
  );
  lines.push("");
  lines.push("Kindly settle via the Member Portal -> Dues tab. Thank you! 🙏");
  return lines.join("\n");
}

type DuesSendSkipReason = "already-sent" | "no-members" | "all-paid";

// Day 1's obligation notice.
async function sendDuesObligationNotice(
  period: string,
  kind: DuesKind,
  opts: { force?: boolean } = {}
): Promise<{ sent: boolean; skipped?: DuesSendSkipReason }> {
  const eventKey = `${kind}:${period}:obligation`;
  if (!opts.force && (await hasDuesEventBeenSent(eventKey))) return { sent: false, skipped: "already-sent" };
  const rows = await getDuesReportRows(period, kind);
  if (rows.length === 0) return { sent: false, skipped: "no-members" };
  const groupId = DUES_KIND_CONFIG[kind].groupIdFn();
  const sent =
    groupId && isWhatsAppReady() ? await sendWhatsAppText(groupId, buildDuesObligationMessage(period, kind)) : false;
  if (!opts.force) await markDuesEventSent(eventKey);
  return { sent };
}

// Day 15's mid-month reminder, and each of the plain (non-final) countdown
// days — same shape, just a different heading/event key per caller.
async function sendDuesReminder(
  period: string,
  kind: DuesKind,
  eventSuffix: string,
  heading: string,
  opts: { force?: boolean } = {}
): Promise<{ sent: boolean; skipped?: DuesSendSkipReason }> {
  const eventKey = `${kind}:${period}:${eventSuffix}`;
  if (!opts.force && (await hasDuesEventBeenSent(eventKey))) return { sent: false, skipped: "already-sent" };
  const rows = await getDuesReportRows(period, kind);
  if (rows.length === 0) return { sent: false, skipped: "no-members" };
  const unpaid = rows.filter((r) => r.paid < r.duesAmount);
  if (unpaid.length === 0) {
    if (!opts.force) await markDuesEventSent(eventKey);
    return { sent: false, skipped: "all-paid" };
  }
  const groupId = DUES_KIND_CONFIG[kind].groupIdFn();
  const sent =
    groupId && isWhatsAppReady()
      ? await sendWhatsAppText(groupId, buildDuesReminderMessage(period, unpaid, heading, kind))
      : false;
  if (!opts.force) await markDuesEventSent(eventKey);
  return { sent };
}

// The last day's full report — tags everyone named in it (see
// buildDuesReportMessage). `force` skips the dues_report_log dedup check —
// used by the manual admin-trigger endpoint so testing/resending never gets
// silently swallowed by "already sent this period".
async function sendMonthlyDuesReport(
  period: string,
  kind: DuesKind,
  opts: { force?: boolean } = {}
): Promise<{
  period: string;
  kind: DuesKind;
  message: string;
  mentionedCount: number;
  paidCount: number;
  unpaidCount: number;
  totalOutstanding: number;
  whatsappSent: boolean;
  whatsappConfigured: boolean;
  skipped?: "already-sent";
}> {
  const eventKey = `${kind}:${period}:final-report`;
  const rows = await getDuesReportRows(period, kind);
  const built = buildDuesReportMessage(period, rows, kind);
  const summary = {
    paidCount: rows.filter((r) => r.paid >= r.duesAmount).length,
    unpaidCount: rows.filter((r) => r.paid < r.duesAmount).length,
    totalOutstanding: rows.reduce((sum, r) => sum + Math.max(0, r.duesAmount - r.paid), 0),
  };

  if (!opts.force && (await hasDuesEventBeenSent(eventKey))) {
    return {
      period,
      kind,
      message: built.text,
      mentionedCount: built.mentions.length,
      ...summary,
      whatsappSent: false,
      whatsappConfigured: !!DUES_KIND_CONFIG[kind].groupIdFn(),
      skipped: "already-sent",
    };
  }

  const groupId = DUES_KIND_CONFIG[kind].groupIdFn();
  let whatsappSent = false;
  if (groupId && isWhatsAppReady()) {
    whatsappSent = await sendWhatsAppText(groupId, built.text, built.mentions);
  }
  if (!opts.force) await markDuesEventSent(eventKey);
  return {
    period,
    kind,
    message: built.text,
    mentionedCount: built.mentions.length,
    ...summary,
    whatsappSent,
    whatsappConfigured: !!groupId,
  };
}

// Checked on an interval (see the setInterval near initWhatsApp() below),
// running both dues kinds every time it fires. Every failure is caught and
// logged — a dues-messaging hiccup must never crash the server.
async function maybeSendScheduledDuesReport(): Promise<void> {
  const now = new Date();
  if (now.getHours() !== getDuesReportHour()) return;

  const period = currentDuesPeriod(now);
  const day = now.getDate();
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const daysLeft = lastDay - day; // 0 on the last day of the month

  for (const kind of ["welfare", "executive"] as DuesKind[]) {
    try {
      const groupId = DUES_KIND_CONFIG[kind].groupIdFn();
      if (!groupId || !isWhatsAppReady()) continue;
      const duesLabel = DUES_KIND_CONFIG[kind].label;

      if (day === 1) {
        const r = await sendDuesObligationNotice(period, kind);
        if (!r.skipped)
          console.log(`[Dues Report] Sent ${period} ${duesLabel} obligation notice — WhatsApp ${r.sent ? "delivered" : "NOT delivered (check connection)"}.`);
      } else if (day === 15) {
        const r = await sendDuesReminder(period, kind, "mid-month", "🔔 *Mid-Month Reminder*");
        if (!r.skipped)
          console.log(`[Dues Report] Sent ${period} ${duesLabel} mid-month reminder — WhatsApp ${r.sent ? "delivered" : "NOT delivered (check connection)"}.`);
      } else if (daysLeft === 0) {
        const r = await sendMonthlyDuesReport(period, kind);
        if (!r.skipped)
          console.log(
            `[Dues Report] Sent ${period} ${duesLabel} final report (${r.paidCount} paid, ${r.unpaidCount} unpaid, ${r.mentionedCount} tagged) — WhatsApp ${r.whatsappSent ? "delivered" : "NOT delivered (check connection)"}.`
          );
      } else if (daysLeft >= 1 && daysLeft <= 4) {
        const heading = `⏰ *${daysLeft} day${daysLeft === 1 ? "" : "s"} left this month!*`;
        const r = await sendDuesReminder(period, kind, `countdown-${daysLeft}`, heading);
        if (!r.skipped)
          console.log(
            `[Dues Report] Sent ${period} ${duesLabel} countdown reminder (${daysLeft} days left) — WhatsApp ${r.sent ? "delivered" : "NOT delivered (check connection)"}.`
          );
      }
    } catch (err) {
      console.error(`[Dues Report] Failed scheduled ${kind} dues messaging:`, err);
    }
  }
}

// Lets the client show a "Test Mode" badge on payment buttons before the
// member even starts a checkout, rather than only discovering it's a mock
// payment once the initialize call comes back.
app.get("/api/payments/config", (req, res) => {
  res.json({ success: true, data: { mock: isMockPaymentsEnabled() } });
});

// Lets the member portal show "GHS 20 of GHS 50 paid" for the currently
// selected period without re-deriving it from the full payment history on
// the client.
app.get("/api/member/dues-balance/:period", requireMemberAuth, async (req: any, res) => {
  try {
    const { period } = req.params;
    const db = getPool();
    const memberRes = await db.query("SELECT dues_amount, currency FROM member_accounts WHERE id = $1", [req.memberId]);
    const member = memberRes.rows[0];
    if (!member) return res.status(404).json({ success: false, error: "Member not found." });
    const duesAmount = Number(member.dues_amount);
    const paid = await getDuesPaidSoFar(req.memberId, period);
    const remaining = Math.max(0, Math.round((duesAmount - paid) * 100) / 100);
    res.json({ success: true, data: { period, duesAmount, paid, remaining, currency: member.currency } });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load dues balance." });
  }
});

// Executive dues — same "GHS 20 of GHS 50 paid" balance concept as regular
// welfare dues, just against the member's separate executive_dues_amount
// and its own payment table.
app.get("/api/member/executive-dues-balance/:period", requireMemberAuth, async (req: any, res) => {
  try {
    const { period } = req.params;
    const db = getPool();
    const memberRes = await db.query("SELECT executive_dues_amount, currency FROM member_accounts WHERE id = $1", [req.memberId]);
    const member = memberRes.rows[0];
    if (!member) return res.status(404).json({ success: false, error: "Member not found." });
    const duesAmount = Number(member.executive_dues_amount);
    const paid = await getExecutiveDuesPaidSoFar(req.memberId, period);
    const remaining = Math.max(0, Math.round((duesAmount - paid) * 100) / 100);
    res.json({ success: true, data: { period, duesAmount, paid, remaining, currency: member.currency } });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load executive dues balance." });
  }
});

app.get("/api/member/executive-dues-history", requireMemberAuth, async (req: any, res) => {
  try {
    const db = getPool();
    const result = await db.query(
      "SELECT * FROM executive_dues_payments WHERE member_id = $1 ORDER BY created_at DESC",
      [req.memberId]
    );
    res.json({ success: true, data: result.rows.map(mapDuesRow) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || "Failed to load executive dues history." });
  }
});

app.post("/api/payments/executive-dues/initialize", requireMemberAuth, async (req: any, res) => {
  try {
    const { period, amount: requestedAmount } = req.body || {};
    if (!period || typeof period !== "string") {
      return res.status(400).json({ success: false, error: "A dues period (e.g. '2026-08') is required." });
    }
    const db = getPool();
    const memberRes = await db.query("SELECT * FROM member_accounts WHERE id = $1", [req.memberId]);
    const member = memberRes.rows[0];
    if (!member) return res.status(404).json({ success: false, error: "Member not found." });
    const duesAmount = Number(member.executive_dues_amount);
    if (!duesAmount || duesAmount <= 0) {
      return res.status(400).json({ success: false, error: "No executive dues amount has been configured for your account." });
    }

    const paidSoFar = await getExecutiveDuesPaidSoFar(req.memberId, period);
    const remaining = Math.round((duesAmount - paidSoFar) * 100) / 100;
    if (remaining <= 0) {
      return res.status(400).json({ success: false, error: `You've already fully paid your executive dues for ${period}.` });
    }

    let amount = remaining;
    if (requestedAmount !== undefined && requestedAmount !== null && requestedAmount !== "") {
      const requested = Math.round(Number(requestedAmount) * 100) / 100;
      if (!Number.isFinite(requested) || requested <= 0) {
        return res.status(400).json({ success: false, error: "Enter a valid payment amount." });
      }
      if (requested > remaining + 0.01) {
        return res.status(400).json({ success: false, error: `You only owe ${member.currency} ${remaining.toFixed(2)} for this period.` });
      }
      amount = requested;
    }

    const mock = isMockPaymentsEnabled();
    const publicKey = mock ? "mock" : getPaystackPublicKey();
    if (!mock && !publicKey) {
      return res.status(503).json({ success: false, error: "Payments are not configured yet. Contact an admin." });
    }

    const reference = `${mock ? MOCK_REFERENCE_PREFIX : ""}exec-dues-${req.memberId}-${period}-${Date.now()}`;
    await db.query(
      `INSERT INTO executive_dues_payments (id, member_id, amount, currency, period, reference, status)
       VALUES ($1,$2,$3,$4,$5,$6,'pending')`,
      [`edp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, req.memberId, amount, member.currency, period, reference]
    );

    res.json({ success: true, data: { reference, amount, currency: member.currency, email: member.email, publicKey, mock } });
  } catch (error: any) {
    console.error("Failed to initialize executive dues payment:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to start payment." });
  }
});

app.post("/api/payments/dues/initialize", requireMemberAuth, async (req: any, res) => {
  try {
    const { period, amount: requestedAmount } = req.body || {};
    if (!period || typeof period !== "string") {
      return res.status(400).json({ success: false, error: "A dues period (e.g. '2026-08') is required." });
    }
    const db = getPool();
    const memberRes = await db.query("SELECT * FROM member_accounts WHERE id = $1", [req.memberId]);
    const member = memberRes.rows[0];
    if (!member) return res.status(404).json({ success: false, error: "Member not found." });
    const duesAmount = Number(member.dues_amount);
    if (!duesAmount || duesAmount <= 0) {
      return res.status(400).json({ success: false, error: "No welfare dues amount has been configured for your account. Contact an admin." });
    }

    const paidSoFar = await getDuesPaidSoFar(req.memberId, period);
    const remaining = Math.round((duesAmount - paidSoFar) * 100) / 100;
    if (remaining <= 0) {
      return res.status(400).json({ success: false, error: `You've already fully paid your dues for ${period}.` });
    }

    // Default to paying off the full remaining balance; allow a smaller,
    // partial amount if the member specifies one (installment-style
    // payments toward one period).
    let amount = remaining;
    if (requestedAmount !== undefined && requestedAmount !== null && requestedAmount !== "") {
      const requested = Math.round(Number(requestedAmount) * 100) / 100;
      if (!Number.isFinite(requested) || requested <= 0) {
        return res.status(400).json({ success: false, error: "Enter a valid payment amount." });
      }
      // Small epsilon tolerance for floating point rounding.
      if (requested > remaining + 0.01) {
        return res.status(400).json({ success: false, error: `You only owe ${member.currency} ${remaining.toFixed(2)} for this period.` });
      }
      amount = requested;
    }

    const mock = isMockPaymentsEnabled();
    const publicKey = mock ? "mock" : getPaystackPublicKey();
    if (!mock && !publicKey) {
      return res.status(503).json({ success: false, error: "Payments are not configured yet. Contact an admin." });
    }

    const reference = `${mock ? MOCK_REFERENCE_PREFIX : ""}dues-${req.memberId}-${period}-${Date.now()}`;
    await db.query(
      `INSERT INTO welfare_dues_payments (id, member_id, amount, currency, period, reference, status)
       VALUES ($1,$2,$3,$4,$5,$6,'pending')`,
      [`dp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, req.memberId, amount, member.currency, period, reference]
    );

    res.json({ success: true, data: { reference, amount, currency: member.currency, email: member.email, publicKey, mock } });
  } catch (error: any) {
    console.error("Failed to initialize dues payment:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to start payment." });
  }
});

app.post("/api/payments/event/initialize", requireMemberAuth, async (req: any, res) => {
  try {
    const { eventId, tierId, amount: requestedAmount } = req.body || {};
    if (!eventId) {
      return res.status(400).json({ success: false, error: "eventId is required." });
    }
    const event = await getEventById(eventId);
    if (!event) return res.status(404).json({ success: false, error: "Event not found." });
    const progress = await getEventPaymentProgress(event, { memberId: req.memberId });
    const resolved = resolveEventPaymentAmount(event, { tierId, amount: requestedAmount }, progress);
    if ("error" in resolved) {
      return res.status(400).json({ success: false, error: resolved.error });
    }
    const { amount, tierLabel, targetAmount } = resolved;

    const mock = isMockPaymentsEnabled();
    const publicKey = mock ? "mock" : getPaystackPublicKey();
    if (!mock && !publicKey) {
      return res.status(503).json({ success: false, error: "Payments are not configured yet. Contact an admin." });
    }

    const db = getPool();
    const memberRes = await db.query("SELECT email FROM member_accounts WHERE id = $1", [req.memberId]);
    const member = memberRes.rows[0];
    if (!member) return res.status(404).json({ success: false, error: "Member not found." });

    const currency = event.currency || getDuesCurrency();
    const reference = `${mock ? MOCK_REFERENCE_PREFIX : ""}event-${req.memberId}-${eventId}-${Date.now()}`;
    await db.query(
      `INSERT INTO event_payments (id, member_id, event_id, event_title, amount, currency, reference, status, tier_label, target_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9)`,
      [`ep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, req.memberId, eventId, event.title, amount, currency, reference, tierLabel, targetAmount]
    );

    res.json({ success: true, data: { reference, amount, currency, email: member.email, publicKey, mock } });
  } catch (error: any) {
    console.error("Failed to initialize event payment:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to start payment." });
  }
});

// Public (no login required) version of the route above — lets anyone, not
// just a logged-in member, buy a ticket to a paid event. The payer's own
// name/email/phone are collected directly in the request instead of read
// from a member account, and the row is saved with member_id NULL plus
// guest_name/guest_email/guest_phone set instead (see the event_payments
// migration above). Everything downstream — Paystack initialize, the
// client-side verify call, the webhook, and admin reporting — is already
// generic across every event_payments row (see findPaymentByReference,
// verifyAndRecordPayment, and the LEFT JOIN in /api/admin/payments), so
// nothing else needs to change for a guest payment to behave exactly like a
// member one once it's recorded.
app.post("/api/payments/events/guest-initialize", async (req, res) => {
  try {
    const b = req.body || {};
    const eventId = typeof b.eventId === "string" ? b.eventId : "";
    const fullName = typeof b.fullName === "string" ? b.fullName.trim().replace(/\s+/g, " ") : "";
    const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
    const phoneInput = typeof b.phone === "string" ? b.phone.trim() : "";

    if (!eventId) {
      return res.status(400).json({ success: false, error: "eventId is required." });
    }
    if (fullName.length < 2 || fullName.length > 100) {
      return res.status(400).json({ success: false, error: "Please enter your full name." });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: "Please enter a valid email address." });
    }
    const phone = normalizePhoneToLocal(phoneInput);
    if (!phone) {
      return res.status(400).json({ success: false, error: "Please enter a valid phone number, e.g. 0244123456." });
    }

    const event = await getEventById(eventId);
    if (!event) return res.status(404).json({ success: false, error: "Event not found." });
    const progress = await getEventPaymentProgress(event, { guestEmail: email });
    const resolved = resolveEventPaymentAmount(event, { tierId: b.tierId, amount: b.amount }, progress);
    if ("error" in resolved) {
      return res.status(400).json({ success: false, error: resolved.error });
    }
    const { amount, tierLabel, targetAmount } = resolved;

    const mock = isMockPaymentsEnabled();
    const publicKey = mock ? "mock" : getPaystackPublicKey();
    if (!mock && !publicKey) {
      return res.status(503).json({ success: false, error: "Payments are not configured yet. Contact an admin." });
    }

    const db = getPool();
    const currency = event.currency || getDuesCurrency();
    const reference = `${mock ? MOCK_REFERENCE_PREFIX : ""}guest-event-${eventId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    await db.query(
      `INSERT INTO event_payments (id, member_id, event_id, event_title, amount, currency, reference, status, guest_name, guest_email, guest_phone, tier_label, target_amount)
       VALUES ($1,NULL,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,$11)`,
      [`ep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, eventId, event.title, amount, currency, reference, fullName, email, phone, tierLabel, targetAmount]
    );

    res.json({ success: true, data: { reference, amount, currency, email, publicKey, mock } });
  } catch (error: any) {
    console.error("Failed to initialize guest event payment:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to start payment." });
  }
});

// A bill is created by an admin first (see POST /api/admin/bills) and only
// gets a Paystack reference once the member actually starts paying it — so
// unlike the dues/event initialize routes above, this one UPDATEs an
// existing row instead of INSERTing a new one. Safe to call again on a
// still-pending bill (e.g. the member abandoned an earlier checkout
// attempt) since it just overwrites the reference with a fresh one.
app.post("/api/payments/bill/initialize", requireMemberAuth, async (req: any, res) => {
  try {
    const { billId } = req.body || {};
    if (!billId) {
      return res.status(400).json({ success: false, error: "billId is required." });
    }
    const db = getPool();
    const billRes = await db.query("SELECT * FROM member_bills WHERE id = $1 AND member_id = $2", [billId, req.memberId]);
    const bill = billRes.rows[0];
    if (!bill) return res.status(404).json({ success: false, error: "Bill not found." });
    if (bill.status === "success") {
      return res.status(400).json({ success: false, error: "This bill has already been paid." });
    }

    const memberRes = await db.query("SELECT email FROM member_accounts WHERE id = $1", [req.memberId]);
    const member = memberRes.rows[0];
    if (!member) return res.status(404).json({ success: false, error: "Member not found." });

    const mock = isMockPaymentsEnabled();
    const publicKey = mock ? "mock" : getPaystackPublicKey();
    if (!mock && !publicKey) {
      return res.status(503).json({ success: false, error: "Payments are not configured yet. Contact an admin." });
    }

    const reference = `${mock ? MOCK_REFERENCE_PREFIX : ""}bill-${req.memberId}-${billId}-${Date.now()}`;
    await db.query("UPDATE member_bills SET reference = $2, status = 'pending' WHERE id = $1", [billId, reference]);

    res.json({
      success: true,
      data: { reference, amount: Number(bill.amount), currency: bill.currency, email: member.email, publicKey, mock },
    });
  } catch (error: any) {
    console.error("Failed to initialize bill payment:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to start payment." });
  }
});

async function findPaymentByReference(reference: string) {
  const db = getPool();
  const duesRes = await db.query("SELECT * FROM welfare_dues_payments WHERE reference = $1", [reference]);
  if ((duesRes.rowCount ?? 0) > 0) return { table: "welfare_dues_payments" as const, row: duesRes.rows[0] };
  const eventRes = await db.query("SELECT * FROM event_payments WHERE reference = $1", [reference]);
  if ((eventRes.rowCount ?? 0) > 0) return { table: "event_payments" as const, row: eventRes.rows[0] };
  const execDuesRes = await db.query("SELECT * FROM executive_dues_payments WHERE reference = $1", [reference]);
  if ((execDuesRes.rowCount ?? 0) > 0) return { table: "executive_dues_payments" as const, row: execDuesRes.rows[0] };
  const billRes = await db.query("SELECT * FROM member_bills WHERE reference = $1", [reference]);
  if ((billRes.rowCount ?? 0) > 0) return { table: "member_bills" as const, row: billRes.rows[0] };
  return null;
}

async function verifyWithPaystack(reference: string) {
  const res = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${getPaystackSecretKey()}` },
  });
  const json: any = await res.json();
  if (!res.ok || !json.status) {
    throw new Error(json.message || "Failed to verify transaction with Paystack.");
  }
  return json.data;
}

// Allowlist for the channel a mock checkout can self-report — real payments
// never reach this list; their channel always comes from Paystack's own
// verify response below, never from anything the client sends.
const MOCK_CHANNELS = new Set(["card", "mobile_money"]);

// Shared by the member-facing verify endpoint and the webhook handler.
// Re-checks status/amount/currency against what WE recorded at initialize
// time before ever marking a payment as successful.
async function verifyAndRecordPayment(reference: string, expectedMemberId?: string, clientReportedChannel?: string) {
  const found = await findPaymentByReference(reference);
  if (!found) {
    return { success: false as const, error: "Payment record not found." };
  }
  const { table, row } = found;
  if (expectedMemberId && row.member_id !== expectedMemberId) {
    return { success: false as const, error: "This payment does not belong to your account." };
  }
  if (row.status === "success") {
    return { success: true as const, table, row };
  }

  // Mock payments never touch Paystack's real API — the client-side mock
  // checkout (see MockPaystackCheckout.tsx) already simulated collecting
  // card details and confirming the charge, so we just record the result it
  // reported (rejecting the reference would mean a member "cancelled" the
  // mock checkout, which never reaches this endpoint at all). The channel
  // (card vs mobile money) is only ever trusted from the client for mock
  // references — for real payments it always comes from Paystack's verify
  // response a few lines down, never from req.body.
  const isMock = reference.startsWith(MOCK_REFERENCE_PREFIX);
  let isValid: boolean;
  let channel: string | undefined;
  if (isMock) {
    isValid = true;
    channel = clientReportedChannel && MOCK_CHANNELS.has(clientReportedChannel) ? clientReportedChannel : "card";
  } else {
    const data = await verifyWithPaystack(reference);
    const expectedSubunit = Math.round(Number(row.amount) * 100);
    isValid = data.status === "success" && data.amount === expectedSubunit && data.currency === row.currency;
    channel = data.channel || undefined;
  }

  const db = getPool();
  if (isValid) {
    const updated = await db.query(
      `UPDATE ${table} SET status = 'success', paid_at = now(), channel = $2 WHERE reference = $1 RETURNING *`,
      [reference, channel || null]
    );
    return { success: true as const, table, row: updated.rows[0] };
  } else {
    await db.query(`UPDATE ${table} SET status = 'failed' WHERE reference = $1 AND status = 'pending'`, [reference]);
    return { success: false as const, error: "Payment could not be verified with Paystack." };
  }
}

// Maps each payment table to the short `type` tag the client keys its UI
// off of, and to the row-shape mapper for that table.
const PAYMENT_TABLE_INFO = {
  welfare_dues_payments: { type: "dues", mapper: mapDuesRow },
  event_payments: { type: "event", mapper: mapEventPaymentRow },
  executive_dues_payments: { type: "executive-dues", mapper: mapDuesRow },
  member_bills: { type: "bill", mapper: mapBillRow },
} as const;

app.post("/api/payments/verify", requireMemberAuth, async (req: any, res) => {
  try {
    const { reference, channel } = req.body || {};
    if (!reference) return res.status(400).json({ success: false, error: "reference is required." });
    const result = await verifyAndRecordPayment(reference, req.memberId, typeof channel === "string" ? channel : undefined);
    if (!result.success) {
      return res.status(400).json({ success: false, error: result.error });
    }
    const info = PAYMENT_TABLE_INFO[result.table];
    res.json({ success: true, data: info.mapper(result.row), type: info.type });
  } catch (error: any) {
    console.error("Failed to verify payment:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to verify payment." });
  }
});

// Public (no login) companion to /api/payments/verify above, for guest
// ticket purchases that have no member/token to authenticate with.
// Restricted to guest references only (always start with "guest-event-",
// or "mock-guest-event-" in mock mode) — every other payment type still
// only ever verifies through the authenticated endpoint above or the
// Paystack webhook below, never through an unauthenticated route.
app.post("/api/payments/events/guest-verify", async (req, res) => {
  try {
    const { reference, channel } = req.body || {};
    if (!reference || typeof reference !== "string") {
      return res.status(400).json({ success: false, error: "reference is required." });
    }
    const bareReference = reference.startsWith(MOCK_REFERENCE_PREFIX) ? reference.slice(MOCK_REFERENCE_PREFIX.length) : reference;
    if (!bareReference.startsWith("guest-event-")) {
      return res.status(400).json({ success: false, error: "Invalid reference for this endpoint." });
    }
    const result = await verifyAndRecordPayment(reference, undefined, typeof channel === "string" ? channel : undefined);
    if (!result.success) {
      return res.status(400).json({ success: false, error: result.error });
    }
    const info = PAYMENT_TABLE_INFO[result.table];
    res.json({ success: true, data: info.mapper(result.row), type: info.type });
  } catch (error: any) {
    console.error("Failed to verify guest event payment:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to verify payment." });
  }
});

// Lets a guest who's already made one or more installment payments toward a
// paid event look up how much they still owe, by re-entering the email they
// paid with — there's no login/session to check this automatically (see
// getEventPaymentProgress above). Public/unauthenticated, same as the
// guest-initialize/guest-verify routes above; returns a result shaped
// closely enough to that lookup for the frontend to drive its checkout
// modal straight from it (prefill the remaining amount, lock in the
// category, etc).
app.post("/api/payments/events/guest-progress", async (req, res) => {
  try {
    const b = req.body || {};
    const eventId = typeof b.eventId === "string" ? b.eventId : "";
    const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
    if (!eventId || !email) {
      return res.status(400).json({ success: false, error: "eventId and email are required." });
    }
    const event = await getEventById(eventId);
    if (!event) return res.status(404).json({ success: false, error: "Event not found." });
    const progress = await getEventPaymentProgress(event, { guestEmail: email });
    const remaining = progress.target !== null ? Math.max(progress.target - progress.paid, 0) : null;
    const fullyPaid = remaining !== null && remaining <= 0.01;
    // Once fully paid, hand back this guest's QR ticket token too (issuing
    // one now if they don't have one yet) so the checkout modal can show it
    // straight away instead of needing a separate request.
    const ticketToken = fullyPaid && event.checkInEnabled && progress.commitmentRowId
      ? await ensureTicketToken(progress.commitmentRowId)
      : undefined;
    res.json({
      success: true,
      data: {
        paid: progress.paid,
        target: progress.target,
        remaining,
        tierLabel: progress.tierLabel,
        fullyPaid,
        currency: event.currency || getDuesCurrency(),
        name: progress.guestName || undefined,
        eventTitle: event.title,
        ticketToken,
      },
    });
  } catch (error: any) {
    console.error("Failed to load guest event payment progress:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load payment progress." });
  }
});

// Mirror of the guest route above for a logged-in member — returns (and
// lazily issues) their QR ticket once they're fully paid for this event.
// Separate from guest-progress since a member's identity/auth comes from
// their JWT rather than a re-typed email.
app.get("/api/payments/events/:eventId/ticket", requireMemberAuth, async (req: any, res) => {
  try {
    const { eventId } = req.params;
    const event = await getEventById(eventId);
    if (!event) return res.status(404).json({ success: false, error: "Event not found." });
    if (!event.checkInEnabled) {
      return res.status(400).json({ success: false, error: "This event doesn't use QR check-in." });
    }
    const progress = await getEventPaymentProgress(event, { memberId: req.memberId });
    const remaining = progress.target !== null ? Math.max(progress.target - progress.paid, 0) : null;
    const fullyPaid = remaining !== null && remaining <= 0.01;
    if (!fullyPaid || !progress.commitmentRowId) {
      return res.status(400).json({ success: false, error: "You need to finish paying for this event before your ticket is ready." });
    }
    const db = getPool();
    const memberRes = await db.query("SELECT full_name FROM member_accounts WHERE id = $1", [req.memberId]);
    const token = await ensureTicketToken(progress.commitmentRowId);
    res.json({
      success: true,
      data: {
        token,
        name: memberRes.rows[0]?.full_name || "Member",
        eventTitle: event.title,
        tierLabel: progress.tierLabel,
        paid: progress.paid,
        target: progress.target,
      },
    });
  } catch (error: any) {
    console.error("Failed to load member event ticket:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load your ticket." });
  }
});

// --- QR check-in (door staff) ---------------------------------------------
// Three small public endpoints behind a per-event shared secret
// (doorStaffKey) instead of a full CMS login — see EliteEvent.doorStaffKey
// and checkInKeyIsValid above. Door staff open
// "/checkin/<eventId>/<doorStaffKey>" (a link the admin copies from the
// event's editor), which calls these directly; nothing here depends on the
// CMS's own (client-side-only) admin login.

// Confirms a door-staff link is still valid and names the event, so the
// scanner page can show "Checking in for <event>" or reject a bad/revoked
// link before anyone starts scanning.
app.get("/api/checkin/event-info", async (req, res) => {
  try {
    const eventId = typeof req.query.eventId === "string" ? req.query.eventId : "";
    const doorKey = typeof req.query.doorKey === "string" ? req.query.doorKey : "";
    const event = eventId ? await getEventById(eventId) : null;
    if (!event || !checkInKeyIsValid(event, doorKey)) {
      return res.status(403).json({ success: false, error: "This check-in link is invalid or has been revoked." });
    }
    res.json({ success: true, data: { eventTitle: event.title } });
  } catch (error: any) {
    console.error("Failed to load check-in event info:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to load event info." });
  }
});

// Looks up a scanned ticket token WITHOUT marking it checked in yet — the
// scanner shows the result (name, category, already-checked-in-or-not) and
// lets staff confirm with a separate tap (POST .../confirm below), so a
// stray/duplicate scan can't silently re-trigger anything.
app.post("/api/checkin/verify", async (req, res) => {
  try {
    const b = req.body || {};
    const eventId = typeof b.eventId === "string" ? b.eventId : "";
    const doorKey = b.doorKey;
    const token = typeof b.token === "string" ? b.token : "";
    const event = eventId ? await getEventById(eventId) : null;
    if (!event || !checkInKeyIsValid(event, doorKey)) {
      return res.status(403).json({ success: false, error: "This check-in link is invalid or has been revoked." });
    }
    if (!token) return res.status(400).json({ success: false, error: "No ticket token given." });

    const db = getPool();
    const rowRes = await db.query(
      `SELECT id, member_id, guest_name, guest_email, amount, tier_label, target_amount, checked_in_at
       FROM event_payments WHERE event_id = $1 AND ticket_token = $2`,
      [eventId, token]
    );
    const row = rowRes.rows[0];
    if (!row) return res.json({ success: true, data: { valid: false } });

    // Re-derive current paid/target against this exact payer, in case
    // anything about their payment has changed since the ticket was issued
    // — this is the same computation a live page would show them. A guest
    // row with no email on file (every manually-logged guest payment — see
    // insertManualEventPayment) has no identity to aggregate against, so it
    // falls back to just this row's own amount/target instead of querying
    // with a null guestEmail (which would silently match nothing).
    const progress = row.member_id
      ? await getEventPaymentProgress(event, { memberId: row.member_id })
      : row.guest_email
      ? await getEventPaymentProgress(event, { guestEmail: row.guest_email })
      : {
          paid: Number(row.amount),
          target: row.target_amount != null ? Number(row.target_amount) : null,
          tierLabel: row.tier_label || null,
          commitmentRowId: row.id,
          guestName: row.guest_name,
        };
    let name = row.guest_name;
    if (row.member_id) {
      const memberRes = await db.query("SELECT full_name FROM member_accounts WHERE id = $1", [row.member_id]);
      name = memberRes.rows[0]?.full_name || "Member";
    }
    res.json({
      success: true,
      data: {
        valid: true,
        name,
        tierLabel: row.tier_label || null,
        paid: progress.paid,
        target: progress.target,
        alreadyCheckedIn: !!row.checked_in_at,
        checkedInAt: row.checked_in_at || null,
      },
    });
  } catch (error: any) {
    console.error("Failed to verify check-in ticket:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to verify ticket." });
  }
});

// Marks a ticket checked in — idempotent (COALESCE keeps the FIRST
// check-in time rather than overwriting it), so tapping Confirm again on an
// already-checked-in ticket is harmless and still reports the original time
// back, making a duplicated/shared QR code obvious to staff.
app.post("/api/checkin/confirm", async (req, res) => {
  try {
    const b = req.body || {};
    const eventId = typeof b.eventId === "string" ? b.eventId : "";
    const doorKey = b.doorKey;
    const token = typeof b.token === "string" ? b.token : "";
    const event = eventId ? await getEventById(eventId) : null;
    if (!event || !checkInKeyIsValid(event, doorKey)) {
      return res.status(403).json({ success: false, error: "This check-in link is invalid or has been revoked." });
    }
    if (!token) return res.status(400).json({ success: false, error: "No ticket token given." });

    const db = getPool();
    const result = await db.query(
      `UPDATE event_payments SET checked_in_at = COALESCE(checked_in_at, now())
       WHERE event_id = $1 AND ticket_token = $2 RETURNING checked_in_at`,
      [eventId, token]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: "Ticket not found." });
    }
    res.json({ success: true, data: { checkedInAt: result.rows[0].checked_in_at } });
  } catch (error: any) {
    console.error("Failed to confirm check-in:", error);
    res.status(500).json({ success: false, error: error.message || "Failed to confirm check-in." });
  }
});

// Paystack webhook — a second, server-to-server confirmation path in case
// the member closes their browser before the client-side verify call fires.
// Signature is checked over the raw request body (see the express.json
// `verify` hook above) using HMAC-SHA512 with the Paystack secret key.
app.post("/api/paystack/webhook", async (req: any, res) => {
  try {
    const signature = req.headers["x-paystack-signature"];
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret || !signature || !req.rawBody) {
      return res.sendStatus(400);
    }
    const expected = crypto.createHmac("sha512", secret).update(req.rawBody).digest("hex");
    if (expected !== signature) {
      console.warn("Rejected Paystack webhook with invalid signature.");
      return res.sendStatus(401);
    }

    const event = req.body;
    if (event?.event === "charge.success" && event.data?.reference) {
      await verifyAndRecordPayment(event.data.reference).catch((err) => {
        console.error("Webhook payment verification failed:", err);
      });
    }

    res.sendStatus(200);
  } catch (error) {
    console.error("Error handling Paystack webhook:", error);
    res.sendStatus(500);
  }
});


// --- VITE MIDDLEWARE / STATIC SERVING ---

async function setupClientServing() {
  if (process.env.NODE_ENV !== "production") {
    // Development mode
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
    console.log("Vite dev server middleware integrated.");
  } else {
    // Production mode
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
    console.log("Production static files serving integrated.");
  }
}

setupClientServing().then(() => {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`CMS Full-Stack server booted on http://0.0.0.0:${PORT}`);
  });
});
