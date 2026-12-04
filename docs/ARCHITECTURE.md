# JobPilot — architecture

A file-by-file map of what owns what, the invariants any rewrite must keep, and the failure
modes that have actually happened. Read this before changing anything. If it is wrong, fix it in
the same commit as the change that made it wrong.

`docs/AUTOMATION.md` is the incident log — *why* things are the way they are. This file is the map —
*what things are*. Neither replaces the other.

---

## 1. The four executables

| Piece | Lives in | Runs where | Ships how |
|---|---|---|---|
| **Backend** | `backend/` (Spring Boot, Java 21) | GCP e2-micro VM, `35.212.189.37.sslip.io`, behind Caddy | push to `master` → GHCR image → compose rollout |
| **Dashboard** | `frontend/` (React + Vite + TS) | Vercel, and bundled into desktop | push to `master` (web) / `desktop-v*` tag (desktop) |
| **Worker** | `worker/` (Node + playwright-core) | the owner's machine, inside the desktop app | `desktop-v*` tag only |
| **Extension** | `extension/` (MV3, vanilla JS) | the owner's Chrome | zipped in the frontend build |

**The deploy asymmetry is the most common way a "fix" fails to reach the owner.** The backend
redeploys on push; the worker and dashboard reach desktop users **only** through a `desktop-v*`
tag. A web refresh cannot update the desktop app. See `CLAUDE.md` → Shipping.

---

## 2. Backend — `backend/src/main/java/com/jobpilot/`

| Package | Lines | Owns |
|---|---|---|
| `service/jobs/` | 2.6k | Ingest, normalise, score, scout, clean, daily curation, saved & tracked applications |
| `service/assist/` | 1.7k | The extension's question-answering brain (`AssistService`) and the chat assistant |
| `service/documents/` | 1.0k | Résumé storage, parsing, analysis, PDF rendering, the document vault |
| `service/ai/` | 1.0k | The ONLY package allowed to touch a provider client — see the invariant below |
| `service/mail/` | 1.4k | SMTP + Brevo transports, compose (+ paste extraction, WhatsApp links), sent history, digest, email-apply |
| `service/ops/` | 0.6k | Auth, admin, secrets, settings, notifications, the background runner |
| `service/profile/` | 0.2k | The profile and its derived name parts |
| `service/cover/` | 0.2k | Cover-letter generation |
| `agent/` | 4.5k | Scheduling, runs, events, contacts, fit verdicts, follow-ups |
| `engine/` | 2.8k | The apply / rank / interview / upskill / setup pipelines |
| `pilot/` | 1.7k | Draft → review → compile-verify document generation |
| `web/` | 1.4k | REST controllers only. No logic. |
| `connector/` | 1.3k | Job-board feeds (Careerjet, Jooble, IndianAPI, the keyless aggregators, …) |
| `domain/` + `repository/` | 1.2k | JPA entities and Spring Data repositories |
| `security/` | 0.5k | `AuthFilter` (JWT for users, static token for admin, worker tokens), CORS, `GoogleIdTokenVerifier` |
| `config/` | 0.4k | `JobPilotProperties` (all tunables), `WebConfig` (the one shared `RestClient`) |

### Invariant: every LLM call goes through `AiService`

`service/ai/` is the only package allowed to touch a provider client. Enforced by
`AiRoutingGuardTest`, which reads the source tree — a service that injected `GroqAiClient`
directly would keep working, keep passing its own tests, and silently ignore the user's provider
choice, the rotation, the rate-limit cooldown and the daily cap.

```
caller → AiService.complete(system, user, fast, cacheable, maxTokens)
           ├── provider rotation (auto = both free tiers take turns)
           ├── cooldown (a 429'd provider goes to the back, never out)
           ├── LRU cache (deterministic tasks only — never chat)
           └── GroqAiClient | GeminiAiClient
                 ├── RetiredModels — a known-dead name is never sent
                 └── runtime self-heal — an unknown 404 falls forward once
```

Each client runs **two** models (normal + fast). Each model name has its own free-tier quota
bucket, which is the reason the fast tier exists on both providers rather than one.

### Invariant: the model is chosen in one place

Settings → AI model. The dashboard reads the model name *from the backend*; hard-coding it there
once meant changing a model left the panel naming the old one.

---

### Compose & send, History, the résumé library (V40, 2026-11-23)

| File | Owns |
|---|---|
| `service/mail/ComposeExtractor.java` | Pure rules that read a pasted post: emails, a REQUESTED subject, phone numbers, labelled role/company, phone normalisation, and `fingerprint` — the post's wording hashed with chat clocks/view counts/case/spacing removed |
| `service/mail/ComposeService.java` | `extract` (rules, then one fast AI call, plus the earlier contacts for this post/recipient), `generate` (email + cover + WhatsApp text in one call; the signature is built here, not by the model; `unsupported` lists claims the profile doesn't make), `send` (repeat guard), `whatsapp`, `templates`. `DEFAULT_EMAIL` / `DEFAULT_COVER` are the recommended templates |
| `service/mail/RepeatSendException.java` | 409 `code: REPEAT_SEND` — an email already went to this address or answered this post |
| `frontend/src/pages/ComposePage.tsx` | One column in work order: post → details → Email \| Cover letter tabs → résumé + Send → WhatsApp → templates. Reads on paste (or a 0.9 s typing pause) and writes once per post with no button |
| `service/mail/SentMessageService.java` + `sent_message` | The History page. Every send that reaches the mail server is recorded — failures too |
| `service/mail/ShareLinkService.java` + `shared_doc` | Résumé / cover-letter links a WhatsApp message carries |
| `web/PublicDocController.java` | `GET /api/public/doc/{token}` — the ONLY unauthenticated document route |
| `service/documents/ResumeDocService.java` + `resume_doc` | The ONE résumé library: built (LaTeX) and uploaded (PDF/Word) rows, a role tag each, one default |

**Invariants**

- **A recipient is never invented.** An AI-suggested email, phone or subject is accepted only if it
  is literally in the pasted post (`ComposeExtractor.appearsIn` / the rules' own matches); a
  company only if it is in the post or the email's domain. A subject the post asks for outranks
  the AI's, and a field the user typed is never overwritten by a later paste (`lib/outreach.ts`).
- **A repeat send is refused by the server, not the page (V41).** `send` looks up an earlier
  delivered EMAIL to the same address or with the same post fingerprint and throws
  `RepeatSendException` before the mail server is touched; the page shows what went out and
  only a "Send again anyway" click sets `allowRepeat`. The page's own History check is a hint,
  never the guard — it once lost track after the post was cleared and re-pasted, and the same
  application went out twice. The worker's 5-arg `send` keeps its own ledger and skips this.
- **A post already answered is not written again on its own.** `extract` returns `earlier`
  (`samePost` when the fingerprint matches); the page skips the automatic AI call for it and
  offers "Write it anyway".
- **The résumé is suggested, never chosen.** `lib/outreach.suggestResumeFor` scores role tag,
  name and role family (frontend/backend/data/…) against the title AND the post body and gives
  a reason; Send stays disabled until the user picks.
- **Templates: blank means recommended.** A saved template identical to the recommended one is
  stored as blank, so improvements to `DEFAULT_*` reach it. V41 moved every saved template to
  `profile.*_template_prev` and cleared it (the owner asked for the new ones).
- **A history row never fails a send.** `SentMessageService.record` swallows its own errors and
  is not `@Transactional` — a delivered email reported as an error gets retried, i.e. sent twice.
- **WhatsApp is click-to-chat, not automation.** `wa.me` opens WhatsApp with the text filled
  in; the user presses Send. History records it as `OPENED`, never `SENT`. Files can't ride a
  `wa.me` link, so the message carries share links (256-bit token, 60-day expiry, `noindex`).
- **One résumé library.** `resume_doc` holds both kinds; `profile.resume_data` is a COPY of the
  default row, kept because the worker and the extension read it. Uploaded types are decided by
  the file's first bytes, never by its name. An uploaded file can't be the LaTeX base.
- **`outreach_log` is not the history.** It is the agent's anti-spam ledger: a unique key that
  refuses a repeat, lower-cased names, no text. Merging the two would block a legitimate second
  email or lose what was sent.

## 3. Extension — `extension/`

The piece the owner touches most, and the one with the least structure.

| File | Lines | Owns |
|---|---|---|
| `content/common/jpUi.js` | 68 | `JPUI` — the "J" mark, SVG icons, light/dark palette and button styles for everything drawn INSIDE other sites. Loaded first. |
| `content/common/assistEngine.js` | 1799 | The on-page pill ("J" handle → AI answer · Save), question derivation, AI answer, save-answer, plan-fill, cover letter, listing scan |
| `content/common/fieldEngine.js` | 365 | `window.JobPilot` — label derivation, synonym matching, value setting, the fill entry point |
| `content/common/smartFill.js` | 186 | Trusted-event value setting, shadow-DOM query, ATS fingerprint, typeahead driving |
| `content/sites/*.js` | 17–63 each | Per-ATS adapters; `generic.js` is the fallback |
| `background.js` | 282 | The only place that talks to the backend (`apiFetch`) |
| `sidepanel/`, `popup/`, `options/` | ~800 | UI surfaces |

### How a fill happens today

```
popup "Fill" → background → tabs.sendMessage({type:'FILL'})
  → a site adapter claims it (sets window.__jobpilotHandled), else generic.js
  → JP.fillTextInputs(profile)
      → per input: deriveLabel() → match() against a fixed SYNONYM dictionary
```

### Structural failure modes of that design

These are design consequences, not bugs to patch individually:

1. **The synonym dictionary is a closed set.** A label phrased outside it returns `no-match` and
   the field is left empty. There is no fallback to the AI for a field the dictionary misses.
2. **`fillTextInputs` selects only text-like inputs.** Selects, radios, checkboxes, comboboxes,
   date pickers and file inputs are never touched — which is most of a Workday form.
3. **`offsetParent === null` is used as "hidden".** It is also null for `position: fixed`
   elements, so visible fields get skipped.
4. **No iframe traversal.** Greenhouse and Lever embed their form in an iframe.
5. **One pass, no re-run.** An SPA that renders the next wizard step after the fill gets nothing.
6. **`deriveQuestion` step 5 scans `el.closest('div')`** and takes the first heading-ish element
   inside it. When that div wraps several fields, every one of them gets the same — wrong —
   question. This is why the AI answer "works sometimes".
7. **`/api/assist/answer` receives `{question, fieldType}` only.** `fieldContext()` exists in
   `assistEngine.js` and is sent to `/api/assist/labels`, but never to `/answer` — so when the
   derived question is wrong, the backend has no signal to recover from.
8. **`ALLOW_HOSTS` / `looksLikeApplicationForm()` gate the pill by hostname regex.** An ATS not
   on that list gets nothing unless the URL happens to contain "apply"/"career"/…

---

## 4. Worker — `worker/src/`

`linkedin.js` (2052) and `indeed.js` (1043) are the portal drivers. `browser.js` owns the
playwright session, `fill.js` the form filling, `gate.js` the fit threshold, `fault.js` the
diagnosis registry, `logfile.js` the single log at `%LOCALAPPDATA%\JobPilot\logs\`.

### Invariant: every failure carries its own diagnosis

A failure goes through `fault.js`, which forces three answers: **what** happened (user terms),
**why** (the mechanism), and **what to do** — naming a screen or a file, never "investigate".
A fault id with no registered guidance is itself reported as a bug, and the suite refuses vague
actions.

### Invariant: lint runs before tests

`npm test` is `eslint src test && node --test`. Three consecutive releases shipped code
referencing a variable from another function's scope; all were valid JavaScript, so
`node --check` passed. `no-undef` finds them in under a second. Never make lint optional.

---

## 5. Frontend — `frontend/src/`

Router in `main.tsx`, shell in `components/Layout.tsx`, one API client in `api/client.ts`, one
type barrel in `types/index.ts`.

Public pages: `pages/HomePage.tsx` (`/` signed out on the web, `/welcome` always) and
`pages/AuthPage.tsx` (`/login`, `/register`). The routing rule lives in `main.tsx`'s `Guard`.

| File | Owns |
|---|---|
| `styles.css` (top) | The token layer — every colour, type and spacing role. Legacy names are aliases. See docs/UI_SPEC.md |
| `lib/fit.ts` | The four fit bands and their thresholds — the ONLY place they live |
| `components/FitScale.tsx` | The fit scale (with its reasons) and `MiniFit` for tables |
| `lib/companyDomain.ts` | A job URL → the employer's domain, or null for job boards / ATS hosts |
| `components/CompanyLogo.tsx` | Logo by domain → by company name → initial. Never by job title |
| `components/GoogleButton.tsx` | Google Identity Services button; hands the ID token to `/api/auth/google` |
| `lib/outreach.ts` | Résumé suggestion (title + post, with a reason), role from a résumé's file name, which pasted values may fill a field, "already contacted" |
| `components/ResumeLibrary.tsx` | Profile → Résumé: upload one or many — name and role read from each file name (`lib/outreach.resumeFromFilename`: "Suhas_FullStack_Resume.pdf" → "Full Stack Resume" / "Full Stack"); default, view, delete — same rows as Documents → Resumes |
| `pages/HistoryPage.tsx` | Documents → History (`/history`) |
| `pages/ProfilePage.tsx` | Autosaves 1.2 s after the last edit (dirty keys only, overlaid on the server copy); the manual save sits under the section menu |

### Invariant: sign-in is decided by the server

The browser never tells the backend who signed in. Google's ID token is verified server-side
(`GoogleIdTokenVerifier`: signature against Google's keys, `aud`, `iss`, `exp`, `email_verified`),
and a Google account only ever gets a NEW JobPilot account under the register form's own rule —
first account, or `JOBPILOT_REGISTRATION_OPEN=true`. Google is not a side door around closed
sign-up. The desktop app never shows the Google button: it opens pop-ups in the system browser,
where Google's result can't reach it.

### Styling

Still one `styles.css`, but no longer ad hoc: a token layer at the top that every rule reads,
and pages are size containers (`.page { container-type: inline-size }`), so a component reflows
on the width it actually gets rather than the window's. Full-page layouts (home, auth) use
media queries — an element can't query its own size. Older rules still carry some one-off
breakpoints; new work uses container queries.

---

## 6. Where each decision lives

| Decision | Owner |
|---|---|
| Which AI model | Settings → AI model → `AiService` |
| Which model is dead | `service/ai/RetiredModels.java` |
| Whether to apply to a job | `agent/FitService` + `worker/src/gate.js` (one threshold: `fitMin`) |
| What a field should contain | `extension/.../fieldEngine.js` synonyms, then `/api/assist/answer` |
| When a run may start | `agent/` scheduling |
| Anti-spam limits | `agent/OutreachGuard` + `worker/src/ledger.js` |

---

## 7. The one job card

`components/JobCardV2.tsx` is the ONLY job card. It serves the board, Daily picks, Scout, the
portal panels, the Applications tracker and Saved jobs.

A surface that cannot fill it does not get its own card — it gets its data fixed at the source.
That rule exists because the tracker previously had a desktop table AND a separate mobile card,
and the two had already diverged. `responsive.test.mjs` asserts `.jc2` renders on all five job
surfaces, so a sixth bespoke card fails the build.

Every control sits in ONE bottom row at 36px (`actions`, then `extras`); the apply-method badge
goes in `tag`, beside the source. A fact the posting doesn't state is omitted — the old `sparse`
prop and "Not mentioned" cells are gone (2026-09-21), and the suite asserts no card prints it.

### What feeds it

| Surface | Source of the card's data |
|---|---|
| Board / Daily picks / Scout | `Job` rows — full |
| Applications | `ApplicationView.JobSummary` — projects `description`, `source`, `salaryText`, `postedAt`; without those four the tracker had nothing to derive facts from |
| Saved jobs | `saved_job.description` + `match_score`, captured by the extension since v0.9.26 and scored on capture |

---

## 8. Honest gaps

- The extension fill core is a keyword dictionary, not an engine. §3 lists why that fails.
- The frontend has no design-token layer; responsiveness is per-component and inconsistent.
- `docs/AUTOMATION.md` is gitignored, so the incident history is local-only.
- `engine/` exposes 24 endpoints and the dashboard calls 4. See `docs/adr/ADR-001`.
- 12% of the HTTP surface still has no caller — 17 of 141, all in the LIVE agent/worker/ops
  subsystems, which is why they were not removed with the rest. See `docs/adr/ADR-002`.
  Re-measure with `python scripts/api-reachability.py`.
- `AgentService` is 1,611 lines and `AssistService` 1,457 — the two remaining god files.
- The frontend still has no design-token layer: 14 ad-hoc breakpoints in one 2,185-line
  stylesheet.
- `service/` is 8,224 lines in one flat package defined as "everything that isn'''t a run".
