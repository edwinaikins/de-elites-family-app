/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

// Standalone public page for /general-meeting — collecting feedback ahead
// of the First General Meeting. Deliberately independent of CmsProvider/
// MemberAuthProvider (same reasoning as CheckInScanner: no login, no site
// content fetch, loads as fast as possible for whoever taps the link from
// WhatsApp). Submissions go to POST /api/general-meeting-feedback and are
// reviewed in the CMS's "General Meeting" tab.

import React, { useState } from 'react';
import { Crown, Loader2, Send, CheckCircle2, AlertCircle } from 'lucide-react';
import { submitGeneralMeetingFeedback } from '../lib/memberClient';

export default function GeneralMeetingFormPage() {
  const [isAnonymous, setIsAnonymous] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [expectations, setExpectations] = useState('');
  const [suggestedPrograms, setSuggestedPrograms] = useState('');
  const [concerns, setConcerns] = useState('');
  const [otherNotes, setOtherNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const resetForNewResponse = () => {
    setDisplayName('');
    setExpectations('');
    setSuggestedPrograms('');
    setConcerns('');
    setOtherNotes('');
    setIsAnonymous(false);
    setError(null);
    setSubmitted(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!expectations.trim() && !suggestedPrograms.trim() && !concerns.trim() && !otherNotes.trim()) {
      setError("Please fill in at least one of the questions below before submitting.");
      return;
    }
    setSubmitting(true);
    try {
      await submitGeneralMeetingFeedback({
        isAnonymous,
        displayName: isAnonymous ? undefined : displayName.trim() || undefined,
        expectations: expectations.trim() || undefined,
        suggestedPrograms: suggestedPrograms.trim() || undefined,
        concerns: concerns.trim() || undefined,
        otherNotes: otherNotes.trim() || undefined,
      });
      setSubmitted(true);
    } catch (err: any) {
      setError(err.message || 'Something went wrong — please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const textareaClass =
    'w-full bg-jet-black border border-gray-800 rounded-lg px-4 py-3 text-sm text-white placeholder:text-gray-600 focus:outline-none focus:border-luxury-gold transition-colors resize-none';
  const labelClass = 'font-sans text-[11px] font-black uppercase tracking-widest text-luxury-gold block mb-2';

  return (
    <div className="min-h-screen bg-jet-black text-white font-sans antialiased flex flex-col items-center px-4 py-10 sm:py-16">
      <div className="w-full max-w-xl">
        <div className="flex flex-col items-center text-center mb-8 gap-3">
          <div className="w-14 h-14 rounded-full border border-luxury-gold flex items-center justify-center bg-charcoal-card shadow-[0_0_20px_rgba(212,175,55,0.2)]">
            <Crown className="w-7 h-7 text-luxury-gold" />
          </div>
          <span className="font-display text-sm font-black text-white uppercase tracking-widest">
            De Elites Family
          </span>
          <h1 className="font-display text-2xl sm:text-3xl font-black text-white">
            First General Meeting
          </h1>
          <p className="text-gray-400 text-sm max-w-md">
            Help shape where DEF goes next. Tell us what you expect from the group next year, any
            programs you'd love to see, and anything on your mind — named or anonymous, your call.
          </p>
        </div>

        {submitted ? (
          <div className="bg-charcoal-card border border-luxury-gold/30 rounded-xl p-8 text-center flex flex-col items-center gap-4">
            <CheckCircle2 className="w-10 h-10 text-luxury-gold" />
            <h2 className="font-display text-lg font-black text-white">Thank you!</h2>
            <p className="text-gray-400 text-sm">
              Your feedback has been received and will be reviewed ahead of the meeting.
            </p>
            <button
              type="button"
              onClick={resetForNewResponse}
              className="mt-2 px-5 py-2.5 border border-gray-800 text-gray-300 font-sans font-black tracking-widest text-[10px] uppercase rounded hover:text-white hover:border-gray-700 transition-colors cursor-pointer"
            >
              Submit another response
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="bg-charcoal-card border border-gray-900 rounded-xl p-5 sm:p-7 space-y-6">
            <div className="flex items-center justify-between gap-3 bg-jet-black/60 border border-gray-900 rounded-lg px-4 py-3">
              <div>
                <span className="block text-sm font-bold text-white">Submit anonymously</span>
                <span className="block text-[11px] text-gray-500">Your name won't be collected at all.</span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={isAnonymous}
                onClick={() => setIsAnonymous((v) => !v)}
                className={`relative w-12 h-6 rounded-full shrink-0 transition-colors cursor-pointer ${
                  isAnonymous ? 'bg-luxury-gold' : 'bg-gray-800'
                }`}
              >
                <span
                  className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-black transition-transform ${
                    isAnonymous ? 'translate-x-[22px]' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>

            {!isAnonymous && (
              <div>
                <label className={labelClass}>Your name (optional)</label>
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Real name, nickname, or your WhatsApp name"
                  className="w-full bg-jet-black border border-gray-800 rounded-lg px-4 py-3 text-sm text-white placeholder:text-gray-600 focus:outline-none focus:border-luxury-gold transition-colors"
                />
              </div>
            )}

            <div>
              <label className={labelClass}>What's expected of the group next year?</label>
              <textarea
                rows={3}
                value={expectations}
                onChange={(e) => setExpectations(e.target.value)}
                placeholder="Share what you'd like to see from DEF as a group in the coming year..."
                className={textareaClass}
              />
            </div>

            <div>
              <label className={labelClass}>Suggested programs or events</label>
              <textarea
                rows={3}
                value={suggestedPrograms}
                onChange={(e) => setSuggestedPrograms(e.target.value)}
                placeholder="Any programs, events, or activities you'd love to see next year..."
                className={textareaClass}
              />
            </div>

            <div>
              <label className={labelClass}>Any concerns?</label>
              <textarea
                rows={3}
                value={concerns}
                onChange={(e) => setConcerns(e.target.value)}
                placeholder="Anything you feel should be raised or improved..."
                className={textareaClass}
              />
            </div>

            <div>
              <label className={labelClass}>Anything else?</label>
              <textarea
                rows={3}
                value={otherNotes}
                onChange={(e) => setOtherNotes(e.target.value)}
                placeholder="Anything not covered above..."
                className={textareaClass}
              />
            </div>

            {error && (
              <div className="flex items-center gap-2 text-xs text-red-500 bg-red-500/10 border border-red-500/20 p-3 rounded">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full px-5 py-3.5 bg-gradient-to-r from-luxury-gold to-luxury-gold-dark text-black font-sans font-black tracking-widest text-xs uppercase rounded-lg transition-all disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
            >
              {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              {submitting ? 'Submitting...' : 'Submit Feedback'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
