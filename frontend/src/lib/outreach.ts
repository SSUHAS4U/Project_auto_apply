// Pure rules behind Compose & send and History — kept out of the components so they are tested
// directly (test/outreach.test.mjs) rather than only through a render.

/** The parts of a résumé these rules read. Structural, so tests can pass plain objects. */
export type ResumeLike = {
  id: string; name: string; role?: string | null; hasPdf: boolean; defaultResume?: boolean;
};

/** The parts of a history row these rules read. */
export type SentLike = {
  company?: string | null; recipient: string; createdAt: string; channel: string; status: string;
};

const WORD = /[a-z0-9+#]+/g;
/** Words that say nothing about WHICH résumé fits ("senior", "developer" alone still counts). */
const STOP = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'for', 'in', 'at', 'to', 'with', 'resume', 'cv', 'final', 'v1', 'v2', 'v3', 'pdf', 'docx']);

function words(s: string | null | undefined): string[] {
  return ((s ?? '').toLowerCase().match(WORD) ?? []).filter((w) => !STOP.has(w));
}

/**
 * Kinds of role a résumé is aimed at, and the words that give each away — in a job title, a
 * résumé's role tag or file name, or the body of a post. A "Frontend" résumé matches a post that
 * asks for React even when the title just says "Software Engineer".
 */
const FAMILIES: Record<string, string[]> = {
  fullstack: ['full stack', 'fullstack', 'full-stack', 'mern', 'mean stack'],
  frontend: ['frontend', 'front end', 'front-end', 'ui developer', 'react', 'angular', 'vue', 'next.js', 'nextjs', 'javascript', 'typescript', 'html', 'css', 'tailwind'],
  backend: ['backend', 'back end', 'back-end', 'java', 'spring', 'spring boot', 'springboot', 'node', 'node.js', 'express', 'django', 'flask', 'golang', 'microservices', 'rest api', 'apis'],
  data: ['data analyst', 'data analytics', 'analyst', 'power bi', 'tableau', 'excel', 'sql', 'business intelligence', 'bi developer'],
  ml: ['machine learning', 'ml engineer', 'data scientist', 'data science', 'deep learning', 'nlp', 'ai engineer', 'llm', 'pytorch', 'tensorflow'],
  devops: ['devops', 'sre', 'site reliability', 'cloud engineer', 'kubernetes', 'terraform', 'ci/cd', 'aws', 'azure', 'gcp'],
  mobile: ['android', 'ios', 'flutter', 'react native', 'kotlin', 'swift', 'mobile developer', 'mobile'],
  qa: ['qa', 'quality assurance', 'test engineer', 'sdet', 'automation testing', 'selenium', 'tester', 'manual testing'],
  design: ['ui/ux', 'ux designer', 'ui designer', 'product designer', 'figma'],
};
const FAMILY_LABEL: Record<string, string> = {
  fullstack: 'full-stack', frontend: 'frontend', backend: 'backend', data: 'data', ml: 'ML / data science',
  devops: 'DevOps / cloud', mobile: 'mobile', qa: 'QA / testing', design: 'design',
};

function has(text: string, term: string): boolean {
  // Whole-term match: "java" must not match "javascript", "ui" must not match "build".
  const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${esc}(?![a-z0-9])`).test(text);
}

/** How strongly a text points at each role family: the number of its words found. */
function familyHits(text: string | null | undefined): Map<string, string[]> {
  const t = ` ${(text ?? '').toLowerCase().replace(/[_]+/g, ' ')} `;
  const out = new Map<string, string[]>();
  for (const [fam, terms] of Object.entries(FAMILIES)) {
    const found = terms.filter((w) => has(t, w));
    if (found.length) out.set(fam, found);
  }
  return out;
}

/** The family a text is MOST about (most distinct words), or null. */
function topFamily(text: string | null | undefined): string | null {
  let best: string | null = null;
  let n = 0;
  for (const [fam, found] of familyHits(text)) {
    if (found.length > n) { best = fam; n = found.length; }
  }
  return best;
}

export type Suggestion<T> = { resume: T; reason: string };

/**
 * The library résumé that best fits this job, and why — read from the job title AND the post.
 * Scores, per résumé (only those that can be sent, i.e. have a PDF):
 *   +2 per title word in its role tag, +1 per title word in its name;
 *   +3 when its role family (frontend, backend, data, …) is the title's;
 *   +2 when it is the family the post's body is mostly about;
 *   +1 for a full-stack résumé on a frontend or backend job.
 * Ties go to the default résumé, then to list order. Returns null when nothing matches at all —
 * the caller then asks rather than guesses. It only ever SUGGESTS: the user still chooses.
 */
export function suggestResumeFor<T extends ResumeLike>(resumes: T[], role: string, post = ''): Suggestion<T> | null {
  const want = new Set(words(role));
  const titleFam = topFamily(role);
  const postFam = topFamily(post);
  const postWords = postFam ? (familyHits(post).get(postFam) ?? []) : [];
  let best: Suggestion<T> | null = null;
  let bestScore = 0;
  for (const r of resumes) {
    if (!r.hasPdf) continue;
    const tag = new Set(words(r.role));
    const name = new Set(words(r.name));
    const fams = familyHits(`${r.role ?? ''} ${r.name}`);
    let score = 0;
    const shared: string[] = [];
    for (const w of want) {
      if (tag.has(w)) { score += 2; shared.push(w); }
      else if (name.has(w)) { score += 1; shared.push(w); }
    }
    let reason = '';
    if (titleFam && fams.has(titleFam)) {
      score += 3;
      reason = `It's your ${FAMILY_LABEL[titleFam]} résumé, and this is a ${FAMILY_LABEL[titleFam]} role.`;
    }
    if (postFam && fams.has(postFam)) {
      score += 2;
      if (!reason) reason = `The post asks for ${postWords.slice(0, 3).join(', ')} — this is your ${FAMILY_LABEL[postFam]} résumé.`;
    }
    const jobFam = titleFam ?? postFam;
    if (fams.has('fullstack') && (jobFam === 'frontend' || jobFam === 'backend')) {
      score += 1;
      if (!reason) reason = `A full-stack résumé covers this ${FAMILY_LABEL[jobFam]} role.`;
    }
    if (!reason && shared.length) reason = `Its role “${r.role || r.name}” shares “${shared.join(' ')}” with the job title.`;
    if (score > bestScore || (score === bestScore && score > 0 && r.defaultResume && !best?.resume.defaultResume)) {
      best = { resume: r, reason };
      bestScore = score;
    }
  }
  return best;
}

/** {@link suggestResumeFor} without the reason — the role title alone. */
export function suggestResume<T extends ResumeLike>(resumes: T[], role: string): T | null {
  return suggestResumeFor(resumes, role)?.resume ?? null;
}

/** File-name words that say nothing about the role: versions, dates, "resume", "final", "copy". */
const FILE_NOISE = new Set(['resume', 'résumé', 'cv', 'curriculum', 'vitae', 'final', 'updated', 'latest', 'new', 'copy',
  'draft', 'my', 'of', 'for', 'and', 'the', 'pdf', 'docx', 'doc', 'profile']);
/** How a role word is spelled in a title. Anything not here is capitalised. */
const SPELLING: Record<string, string> = {
  fullstack: 'Full Stack', frontend: 'Frontend', backend: 'Backend', devops: 'DevOps', springboot: 'Spring Boot',
  nodejs: 'Node.js', reactjs: 'React', javascript: 'JavaScript', typescript: 'TypeScript', sql: 'SQL', ui: 'UI', ux: 'UX',
  qa: 'QA', ml: 'ML', ai: 'AI', sde: 'SDE', sre: 'SRE', mern: 'MERN', mean: 'MEAN', ios: 'iOS', bi: 'BI', aws: 'AWS',
  gcp: 'GCP', api: 'API', apis: 'APIs', dotnet: '.NET', net: '.NET', php: 'PHP', hr: 'HR', it: 'IT', sap: 'SAP',
};

/**
 * Name and role for an uploaded résumé, from its file name: "Suhas_FullStack_Resume (2).pdf" →
 * name "Full Stack Resume", role "Full Stack". The person's own name, "resume"/"cv", versions,
 * dates and copy numbers are dropped. Separators can be _ - . spaces or camelCase. When nothing
 * role-like is left, role is null and the name is the cleaned file name, so the user is asked.
 */
export function resumeFromFilename(filename: string, personName = ''): { name: string; role: string | null } {
  const base = filename.replace(/\.[a-z0-9]{2,5}$/i, '');
  const person = new Set((personName.toLowerCase().match(/[a-z]+/g) ?? []).filter((w) => w.length >= 2));
  const tokens = base
    .replace(/([a-z])([A-Z])/g, '$1 $2')          // FullStack → Full Stack
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')    // SDEResume → SDE Resume
    .split(/[\s_\-.()[\]{},+]+/)
    .filter(Boolean);
  const kept = tokens.filter((t) => {
    const w = t.toLowerCase();
    if (person.has(w) || FILE_NOISE.has(w)) return false;
    if (/^v?\d+$/.test(w) || /^\d{1,4}([a-z]{0,2})?$/.test(w)) return false;  // v2, 2026, (1), 3rd
    return /[a-z]/.test(w);
  });
  // "Full Stack" written as two tokens and "fullstack" as one both end up "Full Stack".
  const words = kept.map((t) => SPELLING[t.toLowerCase()] ?? (t.length <= 2 && t === t.toUpperCase() ? t : t[0].toUpperCase() + t.slice(1).toLowerCase()));
  const role = words.join(' ').replace(/\bFull Stack Stack\b/, 'Full Stack').trim();
  if (!role) {
    const clean = base.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
    return { name: clean || 'Résumé', role: null };
  }
  return { name: `${role} Resume`, role: role.slice(0, 120) };
}

/** How a résumé is named in a picker: "Name · Role", with what stops it being sent. */
export function resumeLabel(r: ResumeLike): string {
  const parts = [r.name];
  if (r.role) parts.push(r.role);
  let label = parts.join(' · ');
  if (r.defaultResume) label += ' (default)';
  if (!r.hasPdf) label += ' — not compiled yet';
  return label;
}

export type Fillable = 'role' | 'company' | 'to' | 'subject' | 'phone';

/**
 * Which detected values to write into the form. A field the user typed in is theirs and is
 * never overwritten; an empty field, or one an earlier paste filled, takes the new value. An
 * empty detection never clears anything. Returns only the fields that change.
 */
export function mergeDetected(
  current: Record<Fillable, string>,
  typedByUser: ReadonlySet<Fillable>,
  detected: Partial<Record<Fillable, string>>,
): Partial<Record<Fillable, string>> {
  const out: Partial<Record<Fillable, string>> = {};
  for (const key of Object.keys(detected) as Fillable[]) {
    const v = (detected[key] ?? '').trim();
    if (!v) continue;
    if (typedByUser.has(key) && current[key].trim()) continue;
    if (current[key] === v) continue;
    out[key] = v;
  }
  return out;
}

function norm(s: string | null | undefined): string {
  return (s ?? '').toLowerCase().replace(/\b(pvt|private|ltd|limited|llp|inc|technologies|technology|solutions|india)\b/g, '')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Earlier messages to the same place — same recipient (email, or phone by its last 10 digits),
 * or the same company by name. Failed sends don't count: nothing reached them. Newest first.
 */
export function previousContacts<T extends SentLike>(
  history: T[], target: { company?: string; email?: string; phone?: string },
): T[] {
  const co = norm(target.company);
  const email = (target.email ?? '').trim().toLowerCase();
  const phone = (target.phone ?? '').replace(/\D/g, '').slice(-10);
  return history.filter((h) => {
    if (h.status === 'FAILED') return false;
    const rec = h.recipient.trim().toLowerCase();
    if (email && rec === email) return true;
    if (phone.length === 10 && rec.replace(/\D/g, '').endsWith(phone)) return true;
    return co.length >= 3 && norm(h.company) === co;
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** "today", "yesterday", "3 days ago", else the date — for "you wrote to them …". */
export function ago(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const day = (x: Date) => Date.UTC(x.getFullYear(), x.getMonth(), x.getDate());
  const days = Math.round((day(now) - day(d)) / 864e5);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}
