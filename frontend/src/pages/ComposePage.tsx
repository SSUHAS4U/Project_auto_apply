import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  api, ApiError, type ComposeExtract, type ComposeTemplates, type EarlierContact, type ResumeDoc, type SentMessage,
} from '../api/client';
import { useToast } from '../lib/ui';
import { Icon } from '../components/Icon';
import { NO_RESUME, PROFILE_FILE, ResumeChooser } from '../components/ResumeChooser';
import { ago, mergeDetected, previousContacts, suggestResumeFor, type Fillable } from '../lib/outreach';

/** Where the subject came from — a subject the POST asked for is never replaced by the AI's. */
type SubjectSource = '' | 'post' | 'ai' | 'user';
type Tab = 'email' | 'cover';
type Mode = 'both' | 'email' | 'cover';

/** Shorter than this is not a job post yet — nothing is read or written. */
const MIN_POST = 40;
/** How long typing must pause before the post is read. Pasting reads at once. */
const TYPING_PAUSE_MS = 900;

const EMPTY_FIELDS = { role: '', company: '', to: '', subject: '', phone: '' };

const wordCount = (s: string) => (s.trim() ? s.trim().split(/\s+/).length : 0);
const fileSafe = (s: string) => (s || 'JobPilot').replace(/[^a-z0-9]/gi, '');

/**
 * Compose & send. Paste a job post and the rest happens on its own: the role, company, recipient,
 * subject and phone are read from it, and the cold email, cover letter and WhatsApp message are
 * written — no button. The user reviews, picks the résumé (one is SUGGESTED, never chosen for
 * them) and sends.
 *
 * A post that was already answered is recognised by the server (fingerprint of its wording, the
 * recipient, the number) — nothing is generated for it until the user says so, and Send refuses
 * a repeat (HTTP 409 REPEAT_SEND) until the user confirms.
 */
export function ComposePage() {
  const toast = useToast();

  // ---- the post, and what was read from it ----
  const [details, setDetails] = useState('');
  const [role, setRole] = useState('');
  const [company, setCompany] = useState('');
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [subjectSource, setSubjectSourceState] = useState<SubjectSource>('');
  /** Read by a generation that finishes after later edits — state in its closure would be stale. */
  const subjectSrc = useRef<SubjectSource>('');
  const setSubjectSource = (v: SubjectSource) => { subjectSrc.current = v; setSubjectSourceState(v); };
  const [phone, setPhone] = useState('');
  const [reading, setReading] = useState(false);
  const [read, setRead] = useState<ComposeExtract | null>(null);
  const [readError, setReadError] = useState('');
  const [earlier, setEarlier] = useState<EarlierContact[]>([]);
  /** Fields the user typed in — a later read never overwrites those. */
  const typed = useRef<Set<Fillable>>(new Set());
  const touch = (k: Fillable) => { typed.current.add(k); };
  /** Only the newest read may land; an older, slower one is dropped. */
  const readSeq = useRef(0);
  const typingTimer = useRef<number | undefined>(undefined);
  /** The post the current fields and text belong to (its fingerprint). */
  const postHash = useRef('');
  /** Set once text was written for this post — later reads refresh fields, not the text. */
  const generatedFor = useRef('');

  // ---- what was written ----
  const [coldEmail, setColdEmail] = useState('');
  const [coverLetter, setCoverLetter] = useState('');
  const [unsupported, setUnsupported] = useState<string[]>([]);
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState('');
  const [tab, setTab] = useState<Tab>('email');
  const [refineText, setRefineText] = useState('');
  const [refining, setRefining] = useState(false);
  const [ai, setAi] = useState<{ enabled: boolean; provider: string; remainingToday: number } | null>(null);
  const genSeq = useRef(0);

  // ---- résumé + send ----
  const [resumes, setResumes] = useState<ResumeDoc[] | null>(null);
  const [profileResume, setProfileResume] = useState('');
  const [resumeChoice, setResumeChoice] = useState('');
  const [mode, setMode] = useState<Mode>('both');
  const [sending, setSending] = useState(false);
  /** The user saw "already emailed" and chose to send again. Reset by a new post. */
  const [confirmRepeat, setConfirmRepeat] = useState(false);
  const [history, setHistory] = useState<SentMessage[]>([]);

  // ---- WhatsApp ----
  const [myWhatsapp, setMyWhatsapp] = useState('');
  const [myCountryCode, setMyCountryCode] = useState('91');
  const [waMessage, setWaMessage] = useState('');
  const [waResume, setWaResume] = useState(true);
  const [waCover, setWaCover] = useState(true);
  const [waBusy, setWaBusy] = useState(false);
  const [waOpen, setWaOpen] = useState(false);

  // ---- templates ----
  const [tpl, setTpl] = useState<ComposeTemplates | null>(null);
  const [emailTpl, setEmailTpl] = useState('');
  const [coverTpl, setCoverTpl] = useState('');
  const [savingTpl, setSavingTpl] = useState(false);
  const [tplError, setTplError] = useState(false);

  const loadTemplates = useCallback(() => api.composeTemplates().then((t) => {
    // An older backend has no /templates — leave the section in its "unavailable" state.
    if (typeof t?.email !== 'string' || typeof t?.defaultEmail !== 'string') { setTplError(true); return; }
    setTpl(t); setEmailTpl(t.email); setCoverTpl(t.cover ?? ''); setTplError(false);
  }).catch(() => setTplError(true)), []);

  useEffect(() => { api.aiStatus().then(setAi).catch(() => {}); }, []);
  useEffect(() => {
    api.profile().then((p) => {
      setProfileResume(p.resumeFilename ?? '');
      setMyWhatsapp(p.whatsappNumber || p.phone || '');
      setMyCountryCode((p.phoneCountryCode || '91').replace(/\D/g, '') || '91');
    }).catch(() => {});
    api.resumeList().then(setResumes).catch(() => setResumes([]));
    api.history().then(setHistory).catch(() => {});
    loadTemplates();
  }, [loadTemplates]);
  useEffect(() => () => window.clearTimeout(typingTimer.current), []);

  // ---- writing ----
  const generate = useCallback(async (r: string, c: string, post: string, quiet = false) => {
    if (!r.trim() && post.trim().length < MIN_POST) { if (!quiet) toast('Paste the job post first', 'info'); return; }
    const seq = ++genSeq.current;
    setGenerating(true);
    setGenError('');
    try {
      const out = await api.composeGenerate(r, c, post);
      if (seq !== genSeq.current) return;
      setColdEmail(out.coldEmail || '');
      setCoverLetter(out.coverLetter || '');
      setUnsupported(out.unsupported ?? []);
      if (out.whatsapp) setWaMessage(out.whatsapp);
      // The post's own subject and one the user typed both outrank the AI's.
      const src = subjectSrc.current;
      if (out.subject && src !== 'post' && src !== 'user') { setSubject(out.subject); setSubjectSource('ai'); }
      generatedFor.current = postHash.current || 'typed';
    } catch (e) {
      if (seq === genSeq.current) setGenError((e as Error).message);
    } finally {
      if (seq === genSeq.current) setGenerating(false);
    }
  }, [toast]);

  /** Everything that belonged to the previous post. */
  const resetForNewPost = () => {
    typed.current = new Set();
    setRole(''); setCompany(''); setTo(''); setSubject(''); setSubjectSource(''); setPhone('');
    setColdEmail(''); setCoverLetter(''); setUnsupported([]); setWaMessage(''); setGenError('');
    setRead(null); setReadError(''); setEarlier([]);
    setResumeChoice(''); setConfirmRepeat(false); setTab('email');
    postHash.current = ''; generatedFor.current = '';
    genSeq.current++; // drop a generation still in flight for the old post
  };

  // ---- reading the post ----
  const readPost = async (text: string, freshPost: boolean) => {
    if (text.trim().length < MIN_POST) return;
    const seq = ++readSeq.current;
    setReading(true);
    setReadError('');
    try {
      const r = await api.composeExtract(text);
      if (seq !== readSeq.current) return;
      // A different post (by fingerprint) is a different job: start clean.
      const isNew = freshPost || (!!postHash.current && !!r.postHash && r.postHash !== postHash.current);
      if (isNew && postHash.current) resetForNewPost();
      postHash.current = r.postHash || postHash.current;
      const base = isNew ? EMPTY_FIELDS : { role, company, to, subject, phone };
      const changes = mergeDetected(base, typed.current,
        { role: r.role, company: r.company, to: r.email, phone: r.phone, subject: r.subjectRequested ? r.subject : '' });
      const nextRole = changes.role ?? base.role;
      const nextCompany = changes.company ?? base.company;
      if (changes.role !== undefined) setRole(changes.role);
      if (changes.company !== undefined) setCompany(changes.company);
      if (changes.to !== undefined) setTo(changes.to);
      if (changes.phone !== undefined) setPhone(changes.phone);
      if (changes.subject !== undefined) { setSubject(changes.subject); setSubjectSource('post'); }
      setRead(r);
      setEarlier(r.earlier ?? []);
      if (r.phone && !r.email) setWaOpen(true);
      // Write the text once per post, unless this post was already answered — then the user
      // decides (Generate anyway), so a repeat costs neither an AI call nor a second email.
      const answered = (r.earlier ?? []).some((e) => e.samePost || (r.email && e.recipient.toLowerCase() === r.email.toLowerCase()));
      const key = r.postHash || 'typed';
      if (!answered && generatedFor.current !== key && ai?.enabled !== false) {
        generatedFor.current = key;
        generate(nextRole, nextCompany, text, true);
      }
    } catch (e) {
      if (seq === readSeq.current) setReadError((e as Error).message);
    } finally {
      if (seq === readSeq.current) setReading(false);
    }
  };

  const onPostInput = (text: string) => {
    setDetails(text);
    window.clearTimeout(typingTimer.current);
    if (!text.trim()) { readSeq.current++; setReading(false); resetForNewPost(); return; }
    typingTimer.current = window.setTimeout(() => readPost(text, false), TYPING_PAUSE_MS);
  };

  const onPostPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    const pasted = e.clipboardData.getData('text');
    const before = el.value;
    // Read AFTER the paste lands, so the whole post is read — not just the pasted fragment.
    requestAnimationFrame(() => {
      window.clearTimeout(typingTimer.current);
      // Pasting over everything (or into an empty box) is a new post, not an edit.
      const fresh = !before.trim() || pasted.trim().length >= el.value.trim().length * 0.8;
      readPost(el.value, fresh);
    });
  };

  const pasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) { toast('The clipboard is empty — copy the job post first', 'info'); return; }
      window.clearTimeout(typingTimer.current);
      setDetails(text);
      readPost(text, true);
    } catch {
      toast('This browser blocked reading the clipboard — click the box and press Ctrl+V', 'info');
    }
  };

  const clearPost = () => { window.clearTimeout(typingTimer.current); readSeq.current++; setReading(false); setDetails(''); resetForNewPost(); };

  // ---- earlier contact: the server's answer for the post, plus local History for typed fields ----
  const local = useMemo(() => previousContacts(history, { company, email: to, phone }), [history, company, to, phone]);
  const contacts = useMemo(() => {
    const seen = new Set(earlier.map((e) => e.id));
    const extra: EarlierContact[] = local.filter((h) => !seen.has(h.id)).map((h) => ({
      id: h.id, channel: h.channel, status: h.status === 'OPENED' ? 'OPENED' : 'SENT', recipient: h.recipient,
      company: h.company ?? '', roleTitle: h.roleTitle ?? '', createdAt: h.createdAt, samePost: false,
    }));
    // One send can arrive twice (the server's answer and local History, or a 409's echo) —
    // counted once, by channel + recipient + minute.
    const byKey = new Map<string, EarlierContact>();
    for (const c of [...earlier, ...extra]) {
      const k = `${c.channel}|${c.recipient.toLowerCase()}|${c.createdAt.slice(0, 16)}`;
      const had = byKey.get(k);
      byKey.set(k, had ? { ...had, samePost: had.samePost || c.samePost } : c);
    }
    return [...byKey.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [earlier, local]);
  const toLower = to.trim().toLowerCase();
  /** An EMAIL already went to this address or answered this post — Send would repeat it. */
  const repeat = contacts.find((c) => c.channel === 'EMAIL' && c.status === 'SENT' && (c.samePost || (!!toLower && c.recipient.toLowerCase() === toLower))) ?? null;
  const samePost = contacts.find((c) => c.samePost) ?? null;

  // ---- résumé ----
  const sendable = useMemo(() => (resumes ?? []).filter((r) => r.hasPdf), [resumes]);
  const suggestion = useMemo(() => suggestResumeFor(sendable, role, details), [sendable, role, details]);
  const chosenResume = (resumes ?? []).find((r) => r.id === resumeChoice) ?? null;
  const unbuilt = (resumes ?? []).filter((r) => !r.hasPdf).length;

  // ---- what the model added: only the words still in the text ----
  const flagged = useMemo(() => {
    const text = `${coldEmail}\n${coverLetter}`.toLowerCase();
    return unsupported.filter((w) => text.includes(w.toLowerCase()));
  }, [unsupported, coldEmail, coverLetter]);

  const hasContent = !!(coldEmail || coverLetter);
  const refreshHistory = () => api.history().then(setHistory).catch(() => {});

  const copy = async (text: string, label: string) => {
    if (!text) { toast('Nothing to copy yet', 'info'); return; }
    try { await navigator.clipboard.writeText(text); toast(`${label} copied`, 'success'); }
    catch { toast('Copy failed — select the text and press Ctrl+C', 'error'); }
  };

  const downloadText = (text: string, filename: string) => {
    if (!text.trim()) { toast('Nothing to download yet', 'info'); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  };

  const downloadCoverPdf = async () => {
    if (!coverLetter) { toast('Write the cover letter first', 'info'); return; }
    try {
      const blob = await api.composeCoverPdf(coverLetter);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `CoverLetter_${fileSafe(company)}.pdf`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (e) { toast(`Couldn't make the PDF: ${(e as Error).message}`, 'error'); }
  };

  const refine = async () => {
    const instruction = refineText.trim();
    if (!instruction) return;
    setRefining(true);
    try {
      const r = await api.composeRefine({ coldEmail, coverLetter, instruction });
      setColdEmail(r.coldEmail || '');
      setCoverLetter(r.coverLetter || '');
      setRefineText('');
      toast('Updated — read it through before sending', 'success');
    } catch (e) { toast((e as Error).message, 'error'); }
    finally { setRefining(false); }
  };

  // ---- send ----
  const validTo = /^[^\s@,;<>]+@[^\s@,;<>]+\.[A-Za-z]{2,}$/.test(to.trim());
  const sendEmail = mode === 'both' || mode === 'email' ? coldEmail : '';
  const sendCover = mode === 'both' || mode === 'cover' ? coverLetter : '';
  const blocker = !to.trim() ? 'Add the recipient’s email'
    : !validTo ? 'Check the recipient’s email'
      : !hasContent ? (generating ? 'Writing…' : 'Nothing written yet')
        : !sendEmail && !sendCover ? 'Nothing to send in this mode'
          : !resumeChoice ? 'Choose a résumé to send' : '';
  const needsConfirm = !!repeat && !confirmRepeat;

  const send = async () => {
    if (blocker || needsConfirm) return;
    setSending(true);
    try {
      const r = await api.composeSend({
        to: to.trim(), subject, coldEmail: sendEmail, coverLetter: sendCover,
        attachResume: resumeChoice !== NO_RESUME,
        resumeId: resumeChoice === NO_RESUME || resumeChoice === PROFILE_FILE ? undefined : resumeChoice,
        company, role, postText: details, allowRepeat: confirmRepeat,
      });
      const att = [r.coverLetterAttached && 'cover letter', r.resumeAttached && (r.resumeName ? `“${r.resumeName}”` : 'résumé')].filter(Boolean).join(' + ');
      toast(`Sent to ${r.sentTo}${att ? ` with ${att}` : ''}`, 'success');
      setConfirmRepeat(false);
      // What was just sent is now an earlier contact, so Send turns into "Send again anyway".
      setEarlier((e) => [{
        id: `sent-${Date.now()}`, channel: 'EMAIL', status: 'SENT', recipient: r.sentTo, company, roleTitle: role,
        createdAt: new Date().toISOString(), samePost: !!postHash.current,
      }, ...e]);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'REPEAT_SEND') {
        const b = e.body ?? {};
        setEarlier((prev) => [{
          id: `repeat-${Date.now()}`, channel: 'EMAIL', status: 'SENT', recipient: String(b.recipient ?? to),
          company: String(b.company ?? ''), roleTitle: '', createdAt: String(b.sentAt ?? new Date().toISOString()), samePost: true,
        }, ...prev]);
        toast('Not sent — you already emailed them. Confirm below to send again.', 'info');
      } else {
        toast((e as Error).message, 'error');
      }
    } finally { setSending(false); refreshHistory(); }
  };

  // ---- WhatsApp ----
  const waLinkResume = waResume && !!chosenResume;
  const openWhatsapp = async () => {
    if (!phone.trim()) { toast('Add the recruiter’s WhatsApp number', 'error'); return; }
    if (!waMessage.trim()) { toast('Write the message first', 'error'); return; }
    // Open the tab NOW, inside the click, or the browser blocks it as a pop-up once the request
    // returns. The desktop app has no blank window to open; it opens the final URL externally.
    const win = window.open('', '_blank');
    setWaBusy(true);
    try {
      const r = await api.composeWhatsapp({
        phone, message: waMessage, company, role, postText: details,
        includeResume: waLinkResume, resumeId: waLinkResume ? chosenResume!.id : undefined,
        coverLetter: waCover && coverLetter ? coverLetter : undefined,
      });
      if (win) win.location.href = r.url;
      else window.open(r.url, '_blank');
      toast(`WhatsApp opened for ${r.phone} — press Send there`, 'success');
    } catch (e) {
      win?.close();
      toast((e as Error).message, 'error');
    } finally { setWaBusy(false); refreshHistory(); }
  };

  /** Send the message to your own number first, to see exactly what the recruiter will get. */
  const previewOnMyPhone = () => {
    const digits = myWhatsapp.replace(/\D/g, '');
    if (digits.length < 8) { toast('Add your WhatsApp number in Profile → Personal', 'error'); return; }
    const own = myWhatsapp.trim().startsWith('+') ? digits : digits.length === 10 ? myCountryCode + digits : digits.replace(/^0/, myCountryCode);
    window.open(`https://wa.me/${own}?text=${encodeURIComponent(waMessage || 'Test from JobPilot')}`, '_blank');
  };

  // ---- templates ----
  const saveTemplates = async (email: string, cover: string) => {
    if (!tpl) return;
    setSavingTpl(true);
    try {
      const p = await api.profile();
      // Text identical to the recommended template is saved as "use the recommended one", so a
      // later improvement to it still reaches this profile.
      await api.saveProfile({
        ...p,
        emailTemplate: email.trim() === tpl.defaultEmail.trim() ? '' : email,
        coverLetterTemplate: cover.trim() === tpl.defaultCover.trim() ? '' : cover,
      });
      await loadTemplates();
      toast('Templates saved — the next email is written from them', 'success');
    } catch (e) { toast((e as Error).message, 'error'); }
    finally { setSavingTpl(false); }
  };
  const tplDirty = !!tpl && (emailTpl !== tpl.email || coverTpl !== tpl.cover);

  const found = read ? [
    read.role && 'Role', read.company && 'Company', read.email && 'Email', read.subjectRequested && 'Subject', read.phone && 'Phone',
  ].filter(Boolean) as string[] : [];
  const editorText = tab === 'email' ? coldEmail : coverLetter;
  const aiOff = ai !== null && !ai.enabled;

  return (
    <>
      <div className="page-head">
        <div>
          <h1 className="page-title">Compose &amp; send</h1>
          <div className="page-sub">Paste a job post. The details, email and cover letter fill in on their own — review, pick a résumé, send.</div>
        </div>
        <div className="page-acts">
          <Link to="/history" className="btn"><Icon name="clock" size={14} /> History</Link>
        </div>
      </div>

      <div className="cp">
        {/* 1 — The post */}
        <section className="card cp-card" aria-labelledby="cp-post-h">
          <div className="cp-card-h">
            <h2 id="cp-post-h" className="cp-h">Job post</h2>
            <div className="cp-h-acts">
              {details
                ? <button className="btn btn-sm btn-ghost" onClick={clearPost}><Icon name="x" size={13} /> Clear</button>
                : <button className="btn btn-sm" onClick={pasteFromClipboard}><Icon name="clipboard" size={13} /> Paste</button>}
            </div>
          </div>
          <textarea className="input cp-post" rows={details ? 8 : 6} value={details} aria-label="Job post"
            onChange={(e) => onPostInput(e.target.value)} onPaste={onPostPaste}
            placeholder="Paste the whole job post — including the How to apply part with the email or phone number." />
          <div className="cp-detect" aria-live="polite">
            {reading ? <><span className="spinner" /> Reading the post…</>
              : readError ? <><Icon name="alert" size={13} /> <span>Couldn't read the post: {readError}</span>
                <button className="btn btn-sm btn-ghost" onClick={() => readPost(details, false)}><Icon name="refresh" size={13} /> Try again</button></>
                : read ? (found.length > 0 ? (
                  <><Icon name="check" size={13} /><span>Read from the post:</span>
                    {found.map((k) => <span key={k} className="chip chip-neutral">{k}</span>)}
                    {!read.subjectRequested && <span className="faint">· no subject asked for — one is written for you</span>}</>
                ) : <><Icon name="alert" size={13} /> Nothing to fill was found in this post — type the details below.</>)
                  : <span className="faint">{details.trim() && details.trim().length < MIN_POST ? 'Keep going — that’s too short to be a job post.' : 'Nothing to read yet.'}</span>}
          </div>

          {contacts.length > 0 && (
            <div className={`cp-note ${repeat || samePost ? 'cp-note-warn' : 'cp-note-info'}`} role="status">
              <Icon name={repeat || samePost ? 'alert' : 'clock'} size={15} />
              <div className="cp-note-body">
                <div>
                  <b>{samePost ? 'You already answered this post' : repeat ? `You already emailed ${repeat.recipient}` : `You contacted ${contacts[0].company || contacts[0].recipient} before`}</b>
                  {' — '}{contacts[0].channel === 'EMAIL' ? 'emailed' : 'WhatsApp opened for'} {contacts[0].recipient} {ago(contacts[0].createdAt)}
                  {contacts.length > 1 ? ` (${contacts.length} times in all)` : ''}.
                </div>
                <div className="cp-note-acts">
                  {(repeat || samePost) && !hasContent && !generating && (
                    <button className="btn btn-sm" onClick={() => generate(role, company, details)} disabled={aiOff}>
                      <Icon name="sparkles" size={13} /> Write it anyway
                    </button>
                  )}
                  <Link to="/history" className="btn btn-sm btn-ghost">See History</Link>
                </div>
              </div>
            </div>
          )}
        </section>

        {/* 2 — Details */}
        <section className="card cp-card" aria-labelledby="cp-det-h">
          <div className="cp-card-h"><h2 id="cp-det-h" className="cp-h">Details</h2></div>
          <div className="cp-fields">
            <label className="field">Role
              <input className="input" value={role} onChange={(e) => { setRole(e.target.value); touch('role'); }} placeholder="Frontend Developer" />
            </label>
            <label className="field">Company
              <input className="input" value={company} onChange={(e) => { setCompany(e.target.value); touch('company'); }} placeholder="Acme" />
            </label>
            <label className="field">Recipient email
              <input className={`input ${to.trim() && !validTo ? 'is-bad' : ''}`} type="email" value={to} inputMode="email"
                onChange={(e) => { setTo(e.target.value); touch('to'); setConfirmRepeat(false); }} placeholder="recruiter@company.com"
                aria-invalid={!!to.trim() && !validTo} />
            </label>
            <label className="field"><span className="cp-label">WhatsApp number <span className="faint cp-opt">optional</span></span>
              <input className="input" inputMode="tel" value={phone} onChange={(e) => { setPhone(e.target.value); touch('phone'); }} placeholder="+91 98765 43210" />
            </label>
            <label className="field cp-wide">
              <span className="cp-label">Subject
                {subjectSource === 'post' && <span className="chip chip-neutral" title="The post asks applicants to use this subject">From the post</span>}
                {subjectSource === 'ai' && <span className="chip chip-neutral">Written for you</span>}
              </span>
              <input className="input" value={subject} onChange={(e) => { setSubject(e.target.value); setSubjectSource('user'); touch('subject'); }} placeholder="Application for …" />
            </label>
          </div>
        </section>

        {/* 3 — Email & cover letter */}
        <section className="card cp-card cp-write" aria-labelledby="cp-write-h">
          <div className="cp-card-h">
            <h2 id="cp-write-h" className="cp-h">Email &amp; cover letter</h2>
            <div className="cp-h-acts">
              <button className="btn btn-sm" onClick={() => generate(role, company, details)}
                disabled={generating || aiOff || (!role.trim() && details.trim().length < MIN_POST)}
                title={aiOff ? 'Set an AI provider and key in Settings' : 'Write both again from the post'}>
                {generating ? <span className="spinner" /> : <Icon name={hasContent ? 'refresh' : 'sparkles'} size={13} />} {hasContent ? 'Rewrite' : 'Write'}
              </button>
            </div>
          </div>
          <div className="cp-tabs" role="tablist" aria-label="Email or cover letter">
            {([['email', 'Email', coldEmail], ['cover', 'Cover letter', coverLetter]] as const).map(([k, l, t]) => (
              <button key={k} role="tab" type="button" id={`cp-tab-${k}`} aria-selected={tab === k} aria-controls="cp-tabpanel"
                className={`cp-tab ${tab === k ? 'on' : ''}`} onClick={() => setTab(k)}>
                {l}{t ? <span className="cp-tab-n">{wordCount(t)} words</span> : null}
              </button>
            ))}
          </div>
          <div id="cp-tabpanel" role="tabpanel" aria-labelledby={`cp-tab-${tab}`} className="cp-panel">
            {generating && !hasContent ? (
              <div className="cp-skel" aria-label="Writing the email and cover letter" aria-busy="true">
                {[92, 100, 76, 0, 100, 88, 95, 60, 0, 70, 40].map((w, i) => <span key={i} style={{ width: w ? `${w}%` : 0 }} />)}
              </div>
            ) : genError && !hasContent ? (
              <div className="cp-empty" role="alert">
                <Icon name="alert" size={18} />
                <div><b>Couldn't write it.</b> {genError}</div>
                <button className="btn btn-sm" onClick={() => generate(role, company, details)}><Icon name="refresh" size={13} /> Try again</button>
              </div>
            ) : !hasContent ? (
              <div className="cp-empty">
                <Icon name={aiOff ? 'alert' : 'pen'} size={18} />
                <div>{aiOff
                  ? <>Writing needs an AI provider — add one in <Link to="/settings">Settings → AI</Link>.</>
                  : repeat || samePost ? 'Not written — this post was already answered. Use “Write it anyway” above if you mean to follow up.'
                    : 'Paste a job post above — the email and cover letter are written from it and your profile.'}</div>
              </div>
            ) : (
              <>
                <textarea className="cp-editor" value={editorText} aria-label={tab === 'email' ? 'Cold email' : 'Cover letter'}
                  onChange={(e) => (tab === 'email' ? setColdEmail(e.target.value) : setCoverLetter(e.target.value))}
                  placeholder={tab === 'email' ? 'The cold email' : 'The cover letter'} />
                <div className="cp-editor-bar">
                  <span className="faint cp-editor-note">
                    {tab === 'email' ? 'Goes in the email body. Your phone, email and links are signed in below your name.' : 'Attached to the email as a PDF with your letterhead.'}
                  </span>
                  <span className="cp-editor-acts">
                    <button className="btn btn-sm btn-ghost" onClick={() => copy(editorText, tab === 'email' ? 'Email' : 'Cover letter')}><Icon name="copy" size={13} /> Copy</button>
                    {tab === 'cover' && <button className="btn btn-sm btn-ghost" onClick={downloadCoverPdf}><Icon name="download" size={13} /> PDF</button>}
                    <button className="btn btn-sm btn-ghost" onClick={() => downloadText(editorText, `${tab === 'email' ? 'ColdEmail' : 'CoverLetter'}_${fileSafe(company)}.txt`)}><Icon name="download" size={13} /> .txt</button>
                  </span>
                </div>
              </>
            )}
            {generating && hasContent && <div className="cp-detect"><span className="spinner" /> Rewriting…</div>}
          </div>
          {hasContent && flagged.length > 0 && (
            <div className="cp-note cp-note-warn">
              <Icon name="alert" size={15} />
              <div>
                <b>Check before sending</b> — your profile doesn't mention {flagged.map((w, i) => <span key={w}>{i > 0 ? ', ' : ''}<q>{w}</q></span>)}. Edit it out, or add it to your profile if it's true.
              </div>
            </div>
          )}
          {hasContent && (
            <div className="cp-refine">
              <input className="input" value={refineText} onChange={(e) => setRefineText(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') refine(); }} aria-label="Ask for a change"
                placeholder='Ask for a change — “shorter”, “mention my ShopLens project”' />
              <button className="btn" onClick={refine} disabled={refining || !refineText.trim()}>
                {refining ? <span className="spinner" /> : <Icon name="sparkles" size={13} />} Change
              </button>
            </div>
          )}
        </section>

        {/* 4 — Résumé + send */}
        <section className="card cp-card" aria-labelledby="cp-send-h">
          <div className="cp-card-h">
            <h2 id="cp-send-h" className="cp-h">Résumé</h2>
            <Link to="/profile" className="cp-group-link">Manage résumés</Link>
          </div>
          {suggestion && resumeChoice !== suggestion.resume.id && (
            <div className="cp-suggest">
              <Icon name="star" size={14} />
              <span><b>Suggested: {suggestion.resume.name}.</b> {suggestion.reason}</span>
              <button className="btn btn-sm" onClick={() => setResumeChoice(suggestion.resume.id)}>Use it</button>
            </div>
          )}
          {resumes === null
            ? <div className="rc"><div className="rc-skel" /><div className="rc-skel" /></div>
            : <ResumeChooser resumes={sendable} profileFile={profileResume} value={resumeChoice}
                suggestedId={suggestion?.resume.id} onChange={setResumeChoice} />}
          {resumes !== null && sendable.length === 0 && !profileResume && (
            <div className="field-hint cp-hint">No résumé yet — upload one in <Link to="/profile">Profile → Résumé</Link>, or send without one.</div>
          )}
          {unbuilt > 0 && (
            <div className="field-hint cp-hint">
              {unbuilt} résumé{unbuilt === 1 ? ' built in Documents isn\'t' : 's built in Documents aren\'t'} compiled yet, so {unbuilt === 1 ? "it isn't" : "they aren't"} listed — <Link to="/resumes">compile</Link> to send {unbuilt === 1 ? 'it' : 'them'}.
            </div>
          )}

          <div className="cp-send">
            <div className="seg" role="radiogroup" aria-label="What to send">
              {([['both', 'Email + cover letter'], ['email', 'Email only'], ['cover', 'Cover letter only']] as const).map(([k, l]) => (
                <button key={k} type="button" role="radio" aria-checked={mode === k} className={`seg-btn ${mode === k ? 'active' : ''}`} onClick={() => setMode(k)}>{l}</button>
              ))}
            </div>
            {needsConfirm && !blocker ? (
              <div className="cp-confirm" role="alert">
                <span><Icon name="alert" size={14} /> {repeat!.recipient} already got this {ago(repeat!.createdAt)}.</span>
                <button className="btn btn-warn" onClick={() => setConfirmRepeat(true)}>Send again anyway</button>
              </div>
            ) : (
              <button className="btn btn-primary cp-send-btn" onClick={send} disabled={sending || !!blocker}>
                {sending ? <span className="spinner" /> : <Icon name="send" size={14} />}
                <span className="cp-send-l">{blocker || `Send to ${to.trim()}`}</span>
              </button>
            )}
            <div className="field-hint">A copy is BCC'd to you and it's logged in <Link to="/history">History</Link>.</div>
          </div>
        </section>

        {/* 5 — WhatsApp */}
        <details className="card cp-card cp-more" open={waOpen} onToggle={(e) => setWaOpen((e.currentTarget as HTMLDetailsElement).open)}>
          <summary className="cp-sum">
            <span className="cp-sum-ic"><Icon name="chat" size={15} /></span>
            <span className="cp-sum-t">Send on WhatsApp{phone.trim() ? <span className="faint"> · {phone.trim()}</span> : null}</span>
            <Icon name="chevron" size={14} />
          </summary>
          <div className="cp-more-b">
            <p className="field-hint cp-wa-note">Opens WhatsApp with the message ready, addressed to the recruiter — you press Send there. Your résumé and cover letter go as links. Sending from {myWhatsapp || <Link to="/profile">your number (not set)</Link>}.</p>
            <label className="field">Message
              <textarea className="input" rows={6} value={waMessage} onChange={(e) => setWaMessage(e.target.value)}
                placeholder="Written with the email — or type your own." />
            </label>
            <div className="cp-checks">
              <label className={`check-row ${!chosenResume ? 'is-off' : ''}`}>
                <input type="checkbox" checked={waLinkResume} disabled={!chosenResume} onChange={(e) => setWaResume(e.target.checked)} />
                <span>{chosenResume ? <>Link my résumé — “{chosenResume.name}”</> : <>Link my résumé <span className="faint">(choose one above)</span></>}</span>
              </label>
              <label className={`check-row ${!coverLetter ? 'is-off' : ''}`}>
                <input type="checkbox" checked={waCover && !!coverLetter} disabled={!coverLetter} onChange={(e) => setWaCover(e.target.checked)} />
                <span>Link my cover letter {!coverLetter && <span className="faint">(write one first)</span>}</span>
              </label>
            </div>
            <div className="cp-row">
              <button className="btn" onClick={openWhatsapp} disabled={waBusy || !phone.trim() || !waMessage.trim()}>
                {waBusy ? <span className="spinner" /> : <Icon name="chat" size={14} />} Open in WhatsApp
              </button>
              <button className="btn btn-ghost" onClick={previewOnMyPhone} disabled={!waMessage.trim()} title="Opens a chat with your own number so you see the message first">
                <Icon name="phone" size={14} /> Preview on my phone
              </button>
            </div>
          </div>
        </details>

        {/* 6 — Templates */}
        <details className="card cp-card cp-more">
          <summary className="cp-sum">
            <span className="cp-sum-ic"><Icon name="file" size={15} /></span>
            <span className="cp-sum-t">Templates <span className="faint">· what every email and cover letter is written from</span></span>
            <Icon name="chevron" size={14} />
          </summary>
          <div className="cp-more-b">
            {tpl === null ? (tplError
              ? <div className="field-hint" role="alert"><Icon name="alert" size={13} /> Couldn't load your templates. <button className="btn btn-sm btn-ghost" onClick={loadTemplates}><Icon name="refresh" size={13} /> Try again</button></div>
              : <div className="field-hint"><span className="spinner" /> Loading your templates…</div>) : (
              <>
                <div className="cp-tpls">
                  {([['Email', emailTpl, setEmailTpl, tpl.defaultEmail], ['Cover letter', coverTpl, setCoverTpl, tpl.defaultCover]] as const).map(([l, v, set, def]) => (
                    <label className="field" key={l}>
                      <span className="cp-label">{l}
                        {v.trim() === def.trim() ? <span className="chip chip-neutral">Recommended</span> : <span className="chip chip-neutral">Yours</span>}
                        {v.trim() !== def.trim() && <button type="button" className="btn btn-sm btn-ghost cp-reset" onClick={() => set(def)}>Use recommended</button>}
                      </span>
                      <textarea className="input cp-tpl" rows={12} value={v} onChange={(e) => set(e.target.value)} />
                    </label>
                  ))}
                </div>
                <div className="field-hint cp-hint">Lines in [brackets] are instructions — each email fills them from the post and your profile.</div>
                <div className="cp-row">
                  <button className="btn" onClick={() => saveTemplates(emailTpl, coverTpl)} disabled={savingTpl || !tplDirty}>
                    {savingTpl ? <span className="spinner" /> : <Icon name="check" size={14} />} Save templates
                  </button>
                  {tplDirty && <button className="btn btn-ghost" onClick={() => { setEmailTpl(tpl.email); setCoverTpl(tpl.cover); }}>Discard changes</button>}
                </div>
              </>
            )}
          </div>
        </details>
      </div>
    </>
  );
}
