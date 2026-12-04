import type {
  AgentEvent, AgentRun, AgentRunInfo, AgentStatus,
  Application, ApplicationEvent, AssistantJob,
  EnginePrefill, EngineProfile, EngineStatus,
  Job, Notification, Page,
  PortalConnection, Profile, SavedJob,
} from '../types';

// Inside the desktop app the backend URL is injected at runtime (window.jobpilot.backendUrl)
// so one config drives both; in the browser it's the build-time VITE_API_BASE.
const BASE = (typeof window !== 'undefined' && (window as any).jobpilot?.backendUrl)
  || import.meta.env.VITE_API_BASE
  || 'http://localhost:8080';

const JWT_KEY = 'jobpilot_jwt';        // user auth (Bearer)
const ADMIN_KEY = 'jobpilot_admin_token'; // ops/cron admin token (X-Api-Token)

const ROLE_KEY = 'jobpilot_is_admin';   // cached UI hint only — server re-checks every admin request

export function getJwt(): string { return localStorage.getItem(JWT_KEY) ?? ''; }
export function setJwt(t: string): void { localStorage.setItem(JWT_KEY, t); }
export function clearJwt(): void { localStorage.removeItem(JWT_KEY); localStorage.removeItem(ROLE_KEY); }
export function isLoggedIn(): boolean { return !!getJwt(); }

/** UI convenience only — the backend authoritatively enforces ADMIN on every admin route. */
export function isAdminUI(): boolean { return localStorage.getItem(ROLE_KEY) === '1'; }
export function setAdminUI(v: boolean): void { localStorage.setItem(ROLE_KEY, v ? '1' : '0'); }

// NOTE: never fall back to a build-time token — that would bake the machine secret
// into the public JS bundle. Ops/admin actions are authorized by the ADMIN-role JWT.
// This only returns a token the user explicitly pasted in Settings (kept local).
export function getAdminToken(): string {
  return localStorage.getItem(ADMIN_KEY) ?? '';
}
export function setAdminToken(t: string): void { localStorage.setItem(ADMIN_KEY, t); }

/** A failed API call: the server's message, plus its status and machine-readable code (when
 *  it sends one) so a page can react to a specific failure, e.g. REPEAT_SEND. */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly body?: Record<string, unknown>;
  constructor(message: string, status: number, code?: string, body?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    ...(getJwt() ? { Authorization: `Bearer ${getJwt()}` } : {}),
    ...(getAdminToken() ? { 'X-Api-Token': getAdminToken() } : {}),
    ...(init.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
    ...(init.headers as Record<string, string> | undefined),
  };
  // A request must never hang forever — a stuck server used to leave buttons spinning with no
  // outcome (e.g. "Reset automation data"). Abort after 30s so the caller gets a real error and
  // can stop its spinner. (PDF/compile endpoints use their own fetch, so they aren't affected.)
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30_000);
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { ...init, headers, signal: ctrl.signal });
  } catch (e) {
    throw ctrl.signal.aborted
      ? new Error('The server took too long to respond. Please try again.')
      : (e as Error);
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    clearJwt();
    if (!location.pathname.startsWith('/login')) location.href = '/login';
  }
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    let body: Record<string, unknown> | undefined;
    try {
      body = await res.json();
      if (typeof body?.message === 'string' && body.message) msg = body.message;
    } catch { /* ignore */ }
    throw new ApiError(msg, res.status, typeof body?.code === 'string' ? body.code : undefined, body);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return text ? (JSON.parse(text) as T) : (undefined as T);
}

export interface AuthResult { token: string; user: { id: string; email: string; fullName: string; role?: string; isAdmin?: boolean }; }

export interface JobFilters {
  role?: string;
  location?: string;
  minScore?: number;
  applyType?: string;
  region?: string;
  postedWithin?: number;
  since?: string;
  /** entry | mid | senior — filters by seniority in the title (and stated year demands). */
  level?: string;
  /** recent = newest first; default leads with best match. */
  sort?: string;
  page?: number;
  size?: number;
}

export const api = {
  health: () => req<{ status: string }>('/api/health'),

  login: (email: string, password: string) =>
    req<AuthResult>('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  register: (email: string, password: string, fullName: string) =>
    req<AuthResult>('/api/auth/register', { method: 'POST', body: JSON.stringify({ email, password, fullName }) }),
  /** Sign in with the ID token the Google button returned. The server verifies it. */
  googleLogin: (credential: string) =>
    req<AuthResult>('/api/auth/google', { method: 'POST', body: JSON.stringify({ credential }) }),
  /** Public: can the Google button render (client id set) and is sign-up open. */
  authConfig: () => req<{ googleClientId: string; registrationOpen: boolean }>('/api/auth/config'),
  me: () => req<{ id: string; email: string; fullName: string; role: string; isAdmin: boolean }>('/api/auth/me'),

  jobs: (f: JobFilters = {}) => {
    const q = new URLSearchParams();
    Object.entries(f).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
    });
    return req<Page<Job>>(`/api/jobs?${q.toString()}`);
  },
  job: (id: string) => req<Job>(`/api/jobs/${id}`),
  trackJob: (id: string) => req<Application>(`/api/jobs/${id}/track`, { method: 'POST' }),

  applications: (status?: string) =>
    req<Application[]>(`/api/applications${status ? `?status=${status}` : ''}`),
  updateApplication: (id: string, body: { status?: string; notes?: string }) =>
    req<Application>(`/api/applications/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  timeline: (id: string) => req<ApplicationEvent[]>(`/api/applications/${id}/timeline`),

  profile: () => req<Profile>('/api/profile'),
  saveProfile: (p: Profile) => req<Profile>('/api/profile', { method: 'PUT', body: JSON.stringify(p) }),
  uploadResume: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return req<{ filename: string; stored: boolean }>('/api/profile/resume', { method: 'POST', body: fd });
  },
  analyzeResume: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return req<Profile>('/api/profile/resume/analyze', { method: 'POST', body: fd });
  },

  aiStatus: () => req<{
    enabled: boolean; provider: string; remainingToday: number;
    /** The order Auto will try providers in right now. */
    order: string[];
    providers: {
      provider: string; configured: boolean;
      /** The model this provider will actually use — read from the backend, never hard-coded. */
      model: string;
      /** Currently part of the chain. */
      inRotation: boolean;
      /** Seconds left resting after a rate limit; 0 when healthy. */
      restingSeconds: number;
    }[];
  }>('/api/ai/status'),
  aiSetProvider: (provider: string) => req<{ provider: string; enabled: boolean }>('/api/ai/provider', { method: 'POST', body: JSON.stringify({ provider }) }),
  aiTest: (provider: string) => req<{ provider: string; ok: boolean; ms?: number; sample?: string; error?: string }>('/api/ai/test', { method: 'POST', body: JSON.stringify({ provider }) }),
  aiSuggest: (field: string, text: string, context?: string) =>
    req<{ suggestion: string }>('/api/ai/suggest', {
      method: 'POST', body: JSON.stringify({ field, text, context: context ?? '' }),
    }),
  assistantChat: (messages: { role: string; content: string }[]) =>
    req<{ reply: string; jobs: AssistantJob[] }>('/api/assistant/chat', {
      method: 'POST', body: JSON.stringify({ messages }),
    }),

  /** Read a pasted job post: role, company, recipient, the subject it asks for, a phone. */
  composeExtract: (text: string) =>
    req<ComposeExtract>('/api/compose/extract', { method: 'POST', body: JSON.stringify({ text }) }),
  composeGenerate: (role: string, company: string, jobDetails: string) =>
    req<ComposeGenerated>('/api/compose/generate', {
      method: 'POST', body: JSON.stringify({ role, company, jobDetails }),
    }),
  composeSend: (body: {
    to: string; subject?: string; coldEmail: string; coverLetter: string; attachResume: boolean;
    /** A library résumé; omitted = the profile default. */
    resumeId?: string; company?: string; role?: string;
    /** The job post this answers — fingerprinted so a re-paste is recognised. */
    postText?: string;
    /** The user confirmed sending to someone already emailed (else 409 REPEAT_SEND). */
    allowRepeat?: boolean;
  }) =>
    req<{ sentTo: string; subject: string; resumeAttached: boolean; coverLetterAttached: boolean; resumeName?: string }>('/api/compose/send', {
      method: 'POST', body: JSON.stringify(body),
    }),
  /** Build the WhatsApp click-to-chat link (message + résumé / cover-letter links) and log it. */
  composeWhatsapp: (body: {
    phone: string; message: string; company?: string; role?: string;
    resumeId?: string; includeResume: boolean; coverLetter?: string; postText?: string;
  }) => req<{ url: string; phone: string; text: string }>('/api/compose/whatsapp', { method: 'POST', body: JSON.stringify(body) }),
  /** The email / cover-letter templates in force, and the recommended ones. */
  composeTemplates: () => req<ComposeTemplates>('/api/compose/templates'),
  history: () => req<SentMessage[]>('/api/history'),
  historyDelete: (id: string) => req<{ deleted: boolean }>(`/api/history/${id}`, { method: 'DELETE' }),
  composeRefine: (body: { coldEmail: string; coverLetter: string; instruction: string }) =>
    req<{ coldEmail: string; coverLetter: string }>('/api/compose/refine', {
      method: 'POST', body: JSON.stringify(body),
    }),
  composeCoverPdf: async (coverLetter: string): Promise<Blob> => {
    const res = await fetch(`${BASE}/api/compose/cover-pdf`, {
      method: 'POST',
      headers: { ...(getJwt() ? { Authorization: `Bearer ${getJwt()}` } : {}), 'Content-Type': 'application/json' },
      body: JSON.stringify({ coverLetter }),
    });
    if (!res.ok) throw new Error(`${res.status}`);
    return res.blob();
  },

  previewCoverLetter: (jobId: string) =>
    req<{ coverLetter: string }>('/api/cover-letter/preview', {
      method: 'POST', body: JSON.stringify({ jobId }),
    }),
  applyEmail: (jobId: string, coverLetter?: string) =>
    req<{ applicationId: string; sentTo: string; subject: string }>(`/api/apply/email/${jobId}`, {
      method: 'POST', body: JSON.stringify({ coverLetter }),
    }),

  savedJobs: () => req<SavedJob[]>('/api/saved-jobs'),
  promoteSaved: (id: string) => req<Job>(`/api/saved-jobs/${id}/promote`, { method: 'POST' }),
  updateSaved: (id: string, body: { title?: string; company?: string; location?: string; url?: string }) =>
    req<SavedJob>(`/api/saved-jobs/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteSaved: (id: string) => req<{ deleted: boolean }>(`/api/saved-jobs/${id}`, { method: 'DELETE' }),

  notifications: (unread = false) =>
    req<{ items: Notification[]; unreadCount: number }>(`/api/notifications?unread=${unread}`),
  markNotificationRead: (id: string) =>
    req<{ ok: boolean }>(`/api/notifications/${id}/read`, { method: 'POST' }),

  ingest: () => req<{ status: string; message: string }>('/api/ingest', { method: 'POST' }),
  wipeJobs: () => req<{ deleted: number }>('/api/maintenance/wipe-jobs', { method: 'POST' }),
  digest: () => req<{ count: number; sent: boolean }>('/api/digest', { method: 'POST' }),

  dailyRun: () => req<{ status: string; message: string }>('/api/daily/run', { method: 'POST' }),
  // `curated` distinguishes the AI-ranked set the daily run produced from the plain board
  // query served as a fallback. The page says which it is showing rather than claiming a
  // curation pass that never ran.
  dailyPicks: () => req<{ briefing: string; generatedAt?: string; curated?: boolean; jobs: Job[] }>('/api/daily/picks'),
  opsStatus: () => req<{ running: boolean; last: string }>('/api/ops/status'),

  // Ingest metrics — summary is for everyone (top of board); detailed is admin-only.
  ingestSummary: () => req<IngestSummary>('/api/metrics/ingest'),
  ingestMetrics: () => req<IngestMetrics>('/api/ops/ingest'),
  testEmail: (to?: string) => req<{ ok: boolean; sentTo?: string; error?: string }>('/api/ops/test-email', { method: 'POST', body: JSON.stringify({ to: to ?? '' }) }),

  // Document vault (encrypted at rest; download needs the account password).
  docList: () => req<DocItem[]>('/api/documents'),
  docUpload: (file: File, name: string, type: string) => {
    const fd = new FormData();
    fd.append('file', file); fd.append('name', name); fd.append('type', type);
    return req<DocItem>('/api/documents', { method: 'POST', body: fd });
  },
  docDelete: (id: string) => req<{ deleted: boolean }>(`/api/documents/${id}`, { method: 'DELETE' }),
  docDownload: async (id: string, password: string): Promise<Blob> => {
    const res = await fetch(`${BASE}/api/documents/${id}/download`, {
      method: 'POST',
      headers: { ...(getJwt() ? { Authorization: `Bearer ${getJwt()}` } : {}), 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    if (!res.ok) {
      let msg = res.status === 401 ? 'Incorrect password' : `${res.status}`;
      try { const b = await res.json(); if (b?.message) msg = b.message; } catch { /* ignore */ }
      throw new Error(msg);
    }
    return res.blob();
  },

  // Saved autofill answers (Q&A bank) — the extension writes these; manage them here.
  qaList: () => req<QaPair[]>('/api/assist/qa'),
  qaUpdate: (id: string, body: { question: string; answer: string }) =>
    req<QaPair>(`/api/assist/qa/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  qaDelete: (id: string) => req<{ deleted: boolean }>(`/api/assist/qa/${id}`, { method: 'DELETE' }),

  // Pilot (Auto Apply): the observed evaluate→draft→review→verify→apply pipeline.

  // Agent — the local Playwright worker (HireDue portal automation) + Watch Live.
  agentStatus: () => req<AgentStatus>('/api/agent/status'),
  agentReset: () => req<{ ok: boolean }>('/api/agent/reset', { method: 'POST' }),
  agentStartRun: (portal: string) =>
    req<AgentRun>('/api/agent/run', { method: 'POST', body: JSON.stringify({ portal }) }),
  agentStopRun: (id: string) => req<AgentRun>(`/api/agent/run/${id}/stop`, { method: 'POST' }),
  agentPause: (paused: boolean) =>
    req<{ paused: boolean }>('/api/agent/pause', { method: 'POST', body: JSON.stringify({ paused }) }),
  agentRunInfo: (portal: string) => req<AgentRunInfo>(`/api/agent/run-info?portal=${portal}`),
  /** The exact searches the next run will do, so a setting can show its real effect. */
  agentSearchPreview: (portal: string) =>
    req<{ keywords: string[]; locations: string[]; pagesPerSearch: number }>(
      `/api/agent/search-preview?portal=${portal}`),
  agentEvents: (limit = 60) => req<AgentEvent[]>(`/api/agent/events?limit=${limit}`),
  agentIssueToken: () => req<{ token: string }>('/api/agent/worker-token', { method: 'POST' }),
  agentFlows: () => req<Record<string, boolean>>('/api/agent/flows'),
  agentLimits: () => req<{ linkedinApplyCap: number; indeedApplyCap: number }>('/api/agent/limits'),
  agentSetLimits: (body: { linkedinApplyCap?: number; indeedApplyCap?: number }) =>
    req<{ linkedinApplyCap: number; indeedApplyCap: number }>('/api/agent/limits', { method: 'PUT', body: JSON.stringify(body) }),
  agentMessageTemplate: () => req<{ template: string }>('/api/agent/message-template'),
  agentSetMessageTemplate: (template: string) =>
    req<{ template: string }>('/api/agent/message-template', { method: 'PUT', body: JSON.stringify({ template }) }),
  agentSetFlows: (flows: Record<string, boolean>) =>
    req<Record<string, boolean>>('/api/agent/flows', { method: 'PUT', body: JSON.stringify(flows) }),
  agentConnections: () => req<PortalConnection[]>('/api/agent/connections'),
  agentConnect: (portal: string) => req<PortalConnection>(`/api/agent/connections/${portal}/connect`, { method: 'POST' }),
  agentDisconnect: (portal: string) => req<PortalConnection>(`/api/agent/connections/${portal}/disconnect`, { method: 'POST' }),

  // Engine — clean-room ai-job-search replica: setup → scrape → rank → apply → outcome → interview → upskill.
  engineStatus: () => req<EngineStatus>('/api/engine/status'),
  engineProfile: () => req<EngineProfile>('/api/engine/profile'),
  enginePrefill: () => req<EnginePrefill>('/api/engine/prefill'),
  engineGuided: (body: { roles: string[]; locations: string[]; careerGoal?: string; dealBreakers?: string[]; wins?: string }) =>
    req<EngineProfile>('/api/engine/guided', { method: 'POST', body: JSON.stringify(body) }),

  // Job Scout — automated resume-keyword search across LinkedIn/Naukri/Indeed/Google.
  scoutJobs: (limit = 200) => req<ScoutedJob[]>(`/api/scout/jobs?limit=${limit}`),
  scoutRun: () => req<ScoutRunResult>('/api/scout/run', { method: 'POST' }),
  scoutDelete: (id: string) => req<{ deleted: boolean }>(`/api/scout/jobs/${id}`, { method: 'DELETE' }),

  // LaTeX resume builder (Overleaf-style).
  resumeList: () => req<ResumeDoc[]>('/api/resumes'),
  resumeCreate: (body: { name?: string; latex?: string; fromId?: string; blank?: string }) =>
    req<ResumeDoc>('/api/resumes', { method: 'POST', body: JSON.stringify(body) }),
  /** Add an uploaded PDF/Word résumé to the library, tagged with the role it targets. */
  resumeUpload: (file: File, role?: string, name?: string) => {
    const fd = new FormData();
    fd.append('file', file);
    if (role) fd.append('role', role);
    if (name) fd.append('name', name);
    return req<ResumeDoc>('/api/resumes/upload', { method: 'POST', body: fd });
  },
  resumeMakeDefault: (id: string) => req<ResumeDoc>(`/api/resumes/${id}/default`, { method: 'POST' }),
  resumeUpdate: (id: string, body: { name?: string; latex?: string; role?: string }) =>
    req<ResumeDoc>(`/api/resumes/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  resumeDelete: (id: string) => req<{ deleted: boolean }>(`/api/resumes/${id}`, { method: 'DELETE' }),
  resumeSetBase: (id: string) => req<ResumeDoc>(`/api/resumes/${id}/base`, { method: 'POST' }),
  resumeTailor: (body: { name?: string; jobUrl?: string; jdText: string }) =>
    req<ResumeDoc>('/api/resumes/tailor', { method: 'POST', body: JSON.stringify(body) }),
  resumeCompile: async (id: string): Promise<Blob> => {
    const res = await fetch(`${BASE}/api/resumes/${id}/compile`, {
      method: 'POST',
      headers: { ...(getJwt() ? { Authorization: `Bearer ${getJwt()}` } : {}) },
    });
    if (!res.ok) {
      let msg = `${res.status}`;
      try { const b = await res.json(); if (b?.message) msg = b.message; } catch { /* ignore */ }
      throw new Error(msg);
    }
    return res.blob();
  },
  resumePdf: async (id: string): Promise<Blob> => {
    const res = await fetch(`${BASE}/api/resumes/${id}/pdf`, {
      headers: { ...(getJwt() ? { Authorization: `Bearer ${getJwt()}` } : {}) },
    });
    if (!res.ok) throw new Error(`${res.status}`);
    return res.blob();
  },

  // Admin (server enforces ADMIN role on these routes).
  adminUsers: (q = '') => req<AdminUser[]>(`/api/admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`),
  adminUser: (id: string) => req<AdminUserDetail>(`/api/admin/users/${id}`),
  adminDeleteUser: (id: string) => req<{ deleted: boolean }>(`/api/admin/users/${id}`, { method: 'DELETE' }),
  adminSetRole: (id: string, role: 'ADMIN' | 'USER') =>
    req<AdminUser>(`/api/admin/users/${id}/role`, { method: 'POST', body: JSON.stringify({ role }) }),

  adminSecrets: () => req<SecretStatus[]>('/api/admin/secrets'),
  adminSetSecret: (name: string, value: string) =>
    req<{ saved: boolean }>(`/api/admin/secrets/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify({ value }) }),
  adminDeleteSecret: (name: string) =>
    req<{ deleted: boolean }>(`/api/admin/secrets/${encodeURIComponent(name)}`, { method: 'DELETE' }),
};

export type SecretStatus = {
  name: string; label: string; group: string;
  configured: boolean; source: 'saved' | 'env' | 'none'; updatedAt: string | null;
};

export type LastRun = { finishedAt: string; inserted: number; updated: number; fetched: number; totalJobs: number; durationSec: number };
export type IngestSummary = { running: boolean; totalJobs: number; lastRun: LastRun | null; nextRun?: string | null };
export type IngestMetrics = {
  status: string; running: boolean; startedAt?: string; finishedAt?: string;
  fetched: number; inserted: number; updated: number; sources: number; sourcesDone: number;
  log: string[]; boards: { source: string; count: number }[]; totalJobs: number;
  memory: { usedMb: number; committedMb: number; maxMb: number; usedPct: number };
  lastRun: LastRun | null;
  nextRun?: string | null;
};

export type DocItem = { id: string; name: string; type: string; filename: string; contentType?: string; sizeBytes?: number; createdAt?: string };

export type ScoutedJob = {
  id: string; title: string; company?: string; location?: string; url: string;
  sourceSite?: string; snippet?: string; emails?: string; phones?: string;
  matchedKeywords?: string; matchScore?: number; postedHint?: string;
  fetchedAt?: string; createdAt?: string;
};
export type ScoutRunResult = {
  keywords: string[]; found: number; kept: number; purged: number; total: number;
  bySite?: Record<string, number>; channels?: Record<string, string>;
};

export type ResumeDoc = {
  id: string; name: string; latex: string; base: boolean; hasPdf: boolean;
  jobUrl?: string; tailorNotes?: string; createdAt?: string; updatedAt?: string;
  /** The role this résumé targets, e.g. "Backend Engineer". */
  role?: string | null;
  /** 'built' in the LaTeX editor, or 'uploaded' (a PDF/Word file used as-is). */
  source?: 'built' | 'uploaded';
  uploaded?: boolean;
  filename?: string | null;
  contentType?: string | null;
  /** The one the worker and the extension attach by default. */
  defaultResume?: boolean;
};

export type ComposeExtract = {
  role: string; company: string; email: string; emails: string[];
  phone: string; phones: string[];
  /** The subject line, when the post explicitly asks for one ('' otherwise). */
  subject: string; subjectRequested: boolean;
  source: 'ai' | 'rules';
  /** Fingerprint of the post's wording ('' for a text too short to identify). */
  postHash: string;
  /** Earlier messages to this post, address, number or company — newest first, at most 5. */
  earlier: EarlierContact[];
};

export type EarlierContact = {
  id: string; channel: 'EMAIL' | 'WHATSAPP'; status: 'SENT' | 'OPENED';
  recipient: string; company: string; roleTitle: string; createdAt: string;
  /** The very same post was answered — not just the same company. */
  samePost: boolean;
};

export type ComposeGenerated = {
  subject: string; coverLetter: string; coldEmail: string; whatsapp?: string;
  /** Claim words and numbers in the text that the profile never states — check before sending. */
  unsupported?: string[];
};

export type ComposeTemplates = {
  email: string; cover: string; emailIsDefault: boolean; coverIsDefault: boolean;
  defaultEmail: string; defaultCover: string;
};

/** One message sent from Compose — the History page. */
export type SentMessage = {
  id: string; channel: 'EMAIL' | 'WHATSAPP'; status: 'SENT' | 'FAILED' | 'OPENED';
  company?: string | null; roleTitle?: string | null; recipient: string;
  subject?: string | null; body?: string | null; coverLetter?: string | null;
  resumeName?: string | null; coverAttached: boolean; resumeAttached: boolean;
  error?: string | null; createdAt: string;
};

export type QaPair = {
  id: string; question: string; answer: string; source: string; updatedAt?: string;
  /** Portal the question was met on. Absent on rows recorded before portals were tracked. */
  portal?: string | null;
};
export type AdminUser = {
  id: string; email: string; fullName: string; role: string; isAdmin: boolean; owner?: boolean;
  createdAt?: string; applications: number; savedJobs: number;
};
export type AdminUserDetail = AdminUser & {
  phone?: string; location?: string; headline?: string; currentTitle?: string;
  currentCompany?: string; yearsExperience?: string; skills?: string[];
  summary?: string; resumeFilename?: string;
};
