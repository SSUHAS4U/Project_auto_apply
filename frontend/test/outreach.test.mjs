// Compose & send / History rules: which résumé to suggest, which pasted values may overwrite a
// field, and when to warn "you already wrote to them". Imported directly (Node strips the types).
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { suggestResume, suggestResumeFor, resumeFromFilename, resumeLabel, mergeDetected, previousContacts, ago } from '../src/lib/outreach.ts';

const R = (id, name, role, hasPdf = true, defaultResume = false) => ({ id, name, role, hasPdf, defaultResume });

describe('suggestResume', () => {
  const lib = [
    R('fs', 'Suhas Full Stack', 'Full Stack Developer'),
    R('java', 'Suhas_Java_SpringBoot', 'Java Backend Developer', true, true),
    R('data', 'Data resume', 'Data Analyst'),
    R('draft', 'React draft', 'React Developer', false),
  ];
  test('the role tag beats the name, and words count', () => {
    assert.equal(suggestResume(lib, 'Java Developer').id, 'java');
    assert.equal(suggestResume(lib, 'Senior Data Analyst').id, 'data');
    assert.equal(suggestResume(lib, 'Full Stack Engineer').id, 'fs');
  });
  test('a résumé without a PDF is never suggested', () => {
    assert.notEqual(suggestResume(lib, 'React Developer')?.id, 'draft');
  });
  test('a tie goes to the default', () => {
    assert.equal(suggestResume(lib, 'Developer').id, 'java');
  });
  test('nothing in common, an empty role or an empty library → null (ask, don\'t guess)', () => {
    assert.equal(suggestResume(lib, 'Chartered Accountant'), null);
    assert.equal(suggestResume(lib, ''), null);
    assert.equal(suggestResume([], 'Java Developer'), null);
  });
  test('a single résumé with a shared word is suggested', () => {
    assert.equal(suggestResume([R('one', 'CV', 'Software Developer')], 'Software Developer').id, 'one');
  });
});

describe('resumeLabel', () => {
  test('name · role, default and not-compiled markers', () => {
    assert.equal(resumeLabel(R('a', 'Java', 'Backend', true, true)), 'Java · Backend (default)');
    assert.equal(resumeLabel(R('b', 'Draft', null, false)), 'Draft — not compiled yet');
  });
});

describe('mergeDetected', () => {
  const empty = { role: '', company: '', to: '', subject: '', phone: '' };
  test('fills empty fields', () => {
    assert.deepEqual(mergeDetected(empty, new Set(), { role: 'Dev', to: 'hr@x.co' }), { role: 'Dev', to: 'hr@x.co' });
  });
  test('never overwrites what the user typed', () => {
    const cur = { ...empty, role: 'Software Developer', company: 'EdHike' };
    const out = mergeDetected(cur, new Set(['role', 'company']), { role: 'Engineer', company: 'Bluechip', to: 'hr@b.co' });
    assert.deepEqual(out, { to: 'hr@b.co' });
  });
  test('a typed field the user CLEARED can be filled again', () => {
    assert.deepEqual(mergeDetected(empty, new Set(['role']), { role: 'Dev' }), { role: 'Dev' });
  });
  test('replaces a value an earlier paste filled; an empty detection clears nothing', () => {
    const cur = { ...empty, to: 'old@a.co', subject: 'Old' };
    assert.deepEqual(mergeDetected(cur, new Set(), { to: 'new@b.co', subject: '  ' }), { to: 'new@b.co' });
  });
  test('an unchanged value is not reported as a change', () => {
    assert.deepEqual(mergeDetected({ ...empty, to: 'a@b.co' }, new Set(), { to: 'a@b.co' }), {});
  });
});

describe('previousContacts', () => {
  const H = [
    { company: 'EdHike Pvt Ltd', recipient: 'hr@edhike.com', createdAt: '2026-11-01T10:00:00Z', channel: 'EMAIL', status: 'SENT' },
    { company: 'Bluechip', recipient: '+918796166228', createdAt: '2026-11-20T10:00:00Z', channel: 'WHATSAPP', status: 'OPENED' },
    { company: 'Acme', recipient: 'jobs@acme.com', createdAt: '2026-11-21T10:00:00Z', channel: 'EMAIL', status: 'FAILED' },
  ];
  test('matches by email, by phone tail, and by company with suffixes ignored', () => {
    assert.equal(previousContacts(H, { email: 'HR@edhike.com' }).length, 1);
    assert.equal(previousContacts(H, { phone: '87961 66228' })[0].company, 'Bluechip');
    assert.equal(previousContacts(H, { company: 'edhike' }).length, 1);
    assert.equal(previousContacts(H, { company: 'EdHike Technologies' }).length, 1);
  });
  test('a failed send is not a contact; nothing given matches nothing', () => {
    assert.equal(previousContacts(H, { email: 'jobs@acme.com', company: 'Acme' }).length, 0);
    assert.equal(previousContacts(H, {}).length, 0);
    assert.equal(previousContacts([], { company: 'EdHike' }).length, 0);
  });
  test('a two-letter company name is too short to match on', () => {
    assert.equal(previousContacts([{ ...H[0], company: 'HP' }], { company: 'HP' }).length, 0);
  });
  test('newest first', () => {
    const both = previousContacts(H, { company: 'EdHike', phone: '8796166228' });
    assert.deepEqual(both.map((h) => h.company), ['Bluechip', 'EdHike Pvt Ltd']);
  });
});

describe('ago', () => {
  const now = new Date('2026-11-23T12:00:00Z');
  test('today, yesterday, days, then a date', () => {
    assert.equal(ago('2026-11-23T01:00:00Z', now), 'today');
    assert.equal(ago('2026-11-22T12:00:00Z', now), 'yesterday');
    assert.equal(ago('2026-11-19T12:00:00Z', now), '4 days ago');
    assert.match(ago('2026-10-01T12:00:00Z', now), /1|Oct/);
    assert.equal(ago('not a date', now), '');
  });
});

describe('suggestResumeFor — reads the post, not only the title', () => {
  const lib = [
    R('fe', 'Frontend Resume', 'Frontend'),
    R('be', 'Java Backend Resume', 'Java Backend', true, true),
    R('fs', 'Full Stack Resume', 'Full Stack'),
    R('da', 'Data Analyst Resume', 'Data Analyst'),
  ];
  test('a generic title is decided by what the post asks for', () => {
    const s = suggestResumeFor(lib, 'Software Engineer', 'You will build UIs in React and TypeScript with Tailwind.');
    assert.equal(s.resume.id, 'fe');
    assert.match(s.reason, /React, TypeScript, Tailwind|react, typescript, tailwind/i);
  });
  test('a family word in the title wins, with a reason that says so', () => {
    const s = suggestResumeFor(lib, 'Backend Developer', 'Node, Postgres');
    assert.equal(s.resume.id, 'be');
    assert.match(s.reason, /backend résumé/);
  });
  test('"Java" does not match a JavaScript post', () => {
    const s = suggestResumeFor(lib, 'Developer', 'Strong JavaScript and CSS; Angular a plus.');
    assert.equal(s.resume.id, 'fe');
  });
  test('a full-stack résumé is the next best for a frontend job', () => {
    const noFe = lib.filter((r) => r.id !== 'fe');
    assert.equal(suggestResumeFor(noFe, 'Frontend Developer', 'React').resume.id, 'fs');
  });
  test('nothing related → null; an empty library or title and post → null', () => {
    assert.equal(suggestResumeFor(lib, 'Chartered Accountant', 'GST filing, audits, Tally'), null);
    assert.equal(suggestResumeFor([], 'Frontend Developer', 'React'), null);
    assert.equal(suggestResumeFor(lib, '', ''), null);
  });
  test('the single résumé in a library is suggested when it fits', () => {
    assert.equal(suggestResumeFor([R('only', 'Data Analyst Resume', 'Data Analyst')], 'Business Analyst', 'SQL, Power BI').resume.id, 'only');
  });
  test('uncompiled résumés are skipped even when they fit best', () => {
    assert.equal(suggestResumeFor([R('x', 'Frontend', 'Frontend', false), ...lib.slice(1)], 'Frontend Developer', 'React').resume.id, 'fs');
  });
});

describe('resumeFromFilename', () => {
  test('the owner\'s example: the person\'s name and "resume" are dropped', () => {
    assert.deepEqual(resumeFromFilename('Suhas_full stack resume.pdf', 'Suhas'), { name: 'Full Stack Resume', role: 'Full Stack' });
    assert.deepEqual(resumeFromFilename('Suhas_Frontend_Resume.pdf', 'S Suhas'), { name: 'Frontend Resume', role: 'Frontend' });
  });
  test('camelCase, one-word spellings and acronyms', () => {
    assert.deepEqual(resumeFromFilename('SuhasFullStackResume.pdf', 'Suhas'), { name: 'Full Stack Resume', role: 'Full Stack' });
    assert.deepEqual(resumeFromFilename('fullstack-cv.docx', ''), { name: 'Full Stack Resume', role: 'Full Stack' });
    assert.deepEqual(resumeFromFilename('Suhas_Java_SpringBoot.pdf', 'Suhas'), { name: 'Java Spring Boot Resume', role: 'Java Spring Boot' });
    assert.deepEqual(resumeFromFilename('QA_Automation_Resume.pdf', ''), { name: 'QA Automation Resume', role: 'QA Automation' });
    assert.deepEqual(resumeFromFilename('ui-ux designer.pdf', ''), { name: 'UI UX Designer Resume', role: 'UI UX Designer' });
  });
  test('versions, years and copy numbers are noise', () => {
    assert.deepEqual(resumeFromFilename('Data Analyst Resume v2 (1) 2026 FINAL.pdf', ''), { name: 'Data Analyst Resume', role: 'Data Analyst' });
  });
  test('nothing role-like left → no role, the cleaned file name, so the user is asked', () => {
    assert.deepEqual(resumeFromFilename('Suhas_Resume.pdf', 'Suhas'), { name: 'Suhas Resume', role: null });
    assert.deepEqual(resumeFromFilename('resume.pdf', ''), { name: 'resume', role: null });
    assert.deepEqual(resumeFromFilename('.pdf', ''), { name: 'Résumé', role: null });
  });
  test('a very long name keeps the role within 120 characters', () => {
    const r = resumeFromFilename(`${'Platform '.repeat(30)}.pdf`, '');
    assert.ok(r.role.length <= 120);
  });
});
