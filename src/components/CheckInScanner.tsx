import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Crown, CheckCircle2, XCircle, AlertTriangle, Loader2, Camera } from 'lucide-react';
import jsQR from 'jsqr';
import { fetchCheckInEventInfo, verifyCheckInTicket, confirmCheckIn, CheckInTicketResult } from '../lib/checkin';

// Standalone door-staff QR check-in page — rendered by App.tsx in place of
// the whole normal site whenever the URL is "/checkin/<eventId>/<doorKey>".
// Deliberately has no login and doesn't touch CmsProvider/MemberAuthContext
// at all: the doorKey in the URL IS the access control (see
// checkInKeyIsValid in server.ts), so whoever has this link can open it on
// their own phone and start scanning immediately.
export default function CheckInScanner({ eventId, doorKey }: { eventId: string; doorKey: string }) {
  const [eventTitle, setEventTitle] = useState<string | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [result, setResult] = useState<CheckInTicketResult & { token: string } | null>(null);
  const [confirming, setConfirming] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(document.createElement('canvas'));
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  // Guards against the scan loop firing again (or a stale result landing)
  // while a verify call for a just-found code is still in flight, or while
  // a result card is already on screen waiting for staff to dismiss it.
  const busyRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    fetchCheckInEventInfo(eventId, doorKey)
      .then((info) => { if (!cancelled) setEventTitle(info.eventTitle); })
      .catch((err: any) => { if (!cancelled) setLinkError(err.message || 'This check-in link is invalid or has been revoked.'); });
    return () => { cancelled = true; };
  }, [eventId, doorKey]);

  const stopCamera = useCallback(() => {
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  const tick = useCallback(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || video.readyState !== video.HAVE_ENOUGH_DATA) {
      rafRef.current = requestAnimationFrame(tick);
      return;
    }
    if (busyRef.current) {
      rafRef.current = requestAnimationFrame(tick);
      return;
    }
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      rafRef.current = requestAnimationFrame(tick);
      return;
    }
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const code = jsQR(imageData.data, imageData.width, imageData.height, { inversionAttempts: 'dontInvert' });
    if (code && code.data) {
      busyRef.current = true;
      verifyCheckInTicket(eventId, doorKey, code.data)
        .then((data) => setResult({ ...data, token: code.data }))
        .catch(() => setResult({ valid: false, token: code.data }))
        .finally(() => {
          // Stays busy (no more frames decoded) until staff dismisses the
          // result and taps "Scan Next" — see resumeScanning below.
        });
      return;
    }
    rafRef.current = requestAnimationFrame(tick);
  }, [eventId, doorKey]);

  const startCamera = useCallback(async () => {
    setCameraError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      setScanning(true);
      rafRef.current = requestAnimationFrame(tick);
    } catch (err: any) {
      setCameraError(err?.message || 'Could not access the camera. Check your browser\'s camera permission for this site.');
    }
  }, [tick]);

  useEffect(() => {
    if (eventTitle && !linkError) {
      startCamera();
    }
    return () => stopCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventTitle, linkError]);

  const resumeScanning = () => {
    setResult(null);
    busyRef.current = false;
    rafRef.current = requestAnimationFrame(tick);
  };

  const handleConfirm = async () => {
    if (!result) return;
    setConfirming(true);
    try {
      const { checkedInAt } = await confirmCheckIn(eventId, doorKey, result.token);
      setResult({ ...result, alreadyCheckedIn: true, checkedInAt });
    } catch (err: any) {
      setResult({ ...result, valid: false });
    } finally {
      setConfirming(false);
    }
  };

  if (linkError) {
    return (
      <div className="min-h-screen bg-jet-black flex flex-col items-center justify-center gap-4 p-6 text-center">
        <XCircle className="w-12 h-12 text-red-500" />
        <h1 className="font-display text-lg font-black text-white uppercase tracking-wide">Check-In Link Invalid</h1>
        <p className="text-gray-400 text-sm max-w-xs">{linkError}</p>
      </div>
    );
  }

  if (!eventTitle) {
    return (
      <div className="min-h-screen bg-jet-black flex flex-col items-center justify-center gap-3">
        <Loader2 className="w-8 h-8 text-luxury-gold animate-spin" />
        <span className="text-gray-500 text-xs uppercase tracking-widest">Loading...</span>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-jet-black flex flex-col">
      <header className="flex items-center gap-2 p-4 border-b border-gray-900">
        <Crown className="w-5 h-5 text-luxury-gold" />
        <div>
          <p className="font-display text-sm font-black text-white uppercase tracking-wide leading-tight">Door Check-In</p>
          <p className="text-[10px] text-gray-500 uppercase tracking-widest">{eventTitle}</p>
        </div>
      </header>

      <div className="flex-1 relative flex items-center justify-center bg-black">
        <video ref={videoRef} playsInline muted className="w-full h-full object-cover" />

        {cameraError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 p-6 text-center bg-jet-black">
            <Camera className="w-10 h-10 text-gray-600" />
            <p className="text-gray-400 text-sm max-w-xs">{cameraError}</p>
            <button
              type="button"
              onClick={startCamera}
              className="px-5 py-2.5 rounded bg-luxury-gold text-black font-sans font-black tracking-widest text-[10px] uppercase cursor-pointer"
            >
              Try Again
            </button>
          </div>
        )}

        {scanning && !result && !cameraError && (
          <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
            <div className="w-64 h-64 border-2 border-luxury-gold/70 rounded-lg" />
          </div>
        )}

        {result && (
          <div className="absolute inset-0 flex items-center justify-center p-4 bg-black/90 backdrop-blur-sm">
            <div className="bg-charcoal-card border border-gray-800 rounded-lg p-6 max-w-sm w-full text-center">
              {!result.valid ? (
                <>
                  <XCircle className="w-12 h-12 text-red-500 mx-auto mb-3" />
                  <h3 className="font-display text-base font-black text-red-400 uppercase tracking-wide mb-1">Ticket Not Found</h3>
                  <p className="text-gray-500 text-xs">This QR code doesn't match a valid ticket for this event.</p>
                </>
              ) : result.alreadyCheckedIn ? (
                <>
                  <AlertTriangle className="w-12 h-12 text-yellow-400 mx-auto mb-3" />
                  <h3 className="font-display text-base font-black text-yellow-400 uppercase tracking-wide mb-1">Already Checked In</h3>
                  <p className="text-white text-sm font-bold mb-1">{result.name}</p>
                  {result.checkedInAt && (
                    <p className="text-gray-500 text-[10px] font-mono uppercase tracking-widest">
                      at {new Date(result.checkedInAt).toLocaleTimeString()}
                    </p>
                  )}
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-12 h-12 text-green-400 mx-auto mb-3" />
                  <h3 className="font-display text-base font-black text-green-400 uppercase tracking-wide mb-1">Valid Ticket</h3>
                  <p className="text-white text-sm font-bold mb-1">{result.name}</p>
                  <p className="text-gray-500 text-[10px] font-mono uppercase tracking-widest mb-4">
                    {result.tierLabel ? `${result.tierLabel} — ` : ''}
                    {result.paid != null && result.target != null ? `${result.paid.toFixed(2)} of ${result.target.toFixed(2)} paid` : ''}
                  </p>
                  <button
                    type="button"
                    onClick={handleConfirm}
                    disabled={confirming}
                    className="w-full py-3 rounded bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase transition-all disabled:opacity-60 cursor-pointer flex items-center justify-center gap-2"
                  >
                    {confirming ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                    Confirm Check-In
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={resumeScanning}
                className="w-full mt-3 py-2.5 rounded border border-gray-800 hover:border-luxury-gold/50 text-gray-400 hover:text-luxury-gold font-sans font-black tracking-widest text-[10px] uppercase transition-colors cursor-pointer"
              >
                Scan Next
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="p-3 text-center">
        <p className="text-[9px] text-gray-600 uppercase tracking-widest">Point the camera at a guest's ticket QR code</p>
      </div>
    </div>
  );
}
