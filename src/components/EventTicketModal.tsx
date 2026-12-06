import React, { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { X, CheckCircle2, Download } from 'lucide-react';
import { toDataURL } from 'qrcode';

// Shown to a member or guest once they're fully paid for a QR-check-in
// event (see EliteEvent.checkInEnabled) — a plain data shape so both the
// member flow (memberClient's EventTicket) and the guest flow
// (GuestEventProgress's ticket fields) can hand this the same props
// without either needing to match the other's exact type.
export interface TicketData {
  token: string;
  name: string;
  eventTitle: string;
  tierLabel?: string | null;
  paid?: number;
  target?: number | null;
  currency?: string;
}

export default function EventTicketModal({ ticket, onClose }: { ticket: TicketData; onClose: () => void }) {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrError, setQrError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setQrDataUrl(null);
    setQrError(false);
    toDataURL(ticket.token, { width: 320, margin: 2, color: { dark: '#0a0a0a', light: '#ffffff' } })
      .then((url) => { if (!cancelled) setQrDataUrl(url); })
      .catch(() => { if (!cancelled) setQrError(true); });
    return () => { cancelled = true; };
  }, [ticket.token]);

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center p-4 bg-black/90 backdrop-blur-md"
      onClick={onClose}
    >
      <motion.div
        initial={{ opacity: 0, y: 20, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="bg-charcoal-card border border-luxury-gold/40 max-w-sm w-full rounded-lg p-6 relative shadow-[0_20px_50px_rgba(0,0,0,0.95)] text-center"
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute top-3 right-3 text-gray-500 hover:text-white transition-colors cursor-pointer"
        >
          <X className="w-5 h-5" />
        </button>

        <h3 className="font-display text-sm font-black text-luxury-gold uppercase tracking-widest mb-1 flex items-center justify-center gap-1.5">
          <CheckCircle2 className="w-4 h-4" /> Your Ticket
        </h3>
        <p className="font-sans text-white text-sm font-bold mb-5 leading-snug">{ticket.eventTitle}</p>

        <div className="bg-white rounded-lg p-4 inline-flex items-center justify-center mx-auto mb-5 w-[224px] h-[224px]">
          {qrDataUrl ? (
            <img src={qrDataUrl} alt="Your check-in QR code" className="w-full h-full" />
          ) : qrError ? (
            <span className="text-red-500 text-xs px-4">Couldn't generate your QR code — refresh and try again.</span>
          ) : (
            <span className="text-gray-400 text-xs">Generating...</span>
          )}
        </div>

        <div className="font-mono text-[10px] uppercase tracking-widest text-gray-500 space-y-1 mb-4">
          <p className="text-white text-xs font-bold normal-case">{ticket.name}</p>
          {ticket.tierLabel && <p>{ticket.tierLabel}</p>}
          {ticket.target != null && (
            <p>{ticket.currency || 'GHS'} {(ticket.paid ?? ticket.target).toFixed(2)} paid</p>
          )}
        </div>

        {qrDataUrl && (
          <a
            href={qrDataUrl}
            download={`ticket-${ticket.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.png`}
            className="inline-flex items-center justify-center gap-1.5 text-luxury-gold hover:text-luxury-gold/80 font-sans font-black tracking-widest text-[9px] uppercase transition-colors mb-4"
          >
            <Download className="w-3 h-3" /> Download QR
          </a>
        )}

        <p className="text-[9px] text-gray-600 leading-relaxed">
          Show this QR code at the door to check in — a screenshot (or this download) works fine too.
        </p>
      </motion.div>
    </div>
  );
}
