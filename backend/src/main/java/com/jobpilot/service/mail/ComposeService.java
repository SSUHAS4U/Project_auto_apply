package com.jobpilot.service.mail;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.jobpilot.config.JobPilotProperties;
import com.jobpilot.domain.Profile;
import com.jobpilot.service.ai.AiService;
import org.springframework.stereotype.Service;

import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import com.jobpilot.domain.SentMessage;
import com.jobpilot.service.documents.ResumeDocService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import com.jobpilot.service.documents.PdfUtil;
import com.jobpilot.service.ops.SettingsService;
import com.jobpilot.service.profile.ProfileService;

/**
 * Manual outreach composer: turn free-form job details into a cover letter +
 * cold email, then send to a chosen recipient with the resume attached.
 * AI-gated by the daily cap; sends gated by the mail daily limit.
 */
@Service
public class ComposeService {

    private static final Logger log = LoggerFactory.getLogger(ComposeService.class);

    /**
     * The writing brief. Shaped by what recruiters and career offices publish (2026: Yale SOM's
     * recruiter templates, JobRise, Hunter, Enhancv, CVwizard, LHH): the email is read in
     * seconds, so it is short — who you are, ONE concrete match to the post, a small ask — and
     * the links sit in a labelled signature; the cover letter is three short paragraphs that add
     * what the résumé can't say rather than repeating it.
     */
    private static final String SYSTEM = """
            You write job applications that a busy recruiter can read in under a minute.
            Write a cold email AND a cover letter for THIS role at THIS company, grounded ONLY in
            the candidate PROFILE and the JOB POST.

            FOLLOW THE CANDIDATE'S TEMPLATES for structure, order and tone. Lines in [brackets]
            are instructions — replace each with real content from the profile and the post; never
            leave a bracket. If a template line has nothing true to fill it with, drop the line.

            - subject     — "Application for <Role> – <Company> | <Candidate name>" (drop the
                            company part if unknown). Under 80 characters.
            - coldEmail   — 70 to 120 words before the sign-off. Short sentences, plain words.
                            Greeting: the recruiter's first name if the post gives one, else
                            "Hi Hiring Team,". Then who the candidate is and the role, in one or
                            two sentences. Then the ONE project or piece of work that best matches
                            what the post asks for: name it, the tech used, and the result. Then
                            say the résumé and cover letter are attached and ask for a short call.
                            End with "Best regards," and the candidate's full name on the next
                            line — NOTHING after the name: the phone, email and links are added
                            automatically below it.
            - coverLetter — 130 to 200 words, exactly three short paragraphs, then the sign-off.
                            Greeting: "Dear <name>," if the post names the hiring manager, else
                            "Dear Hiring Manager,". No letterhead, address or date — they are added
                            to the PDF. Paragraph 1: the role, the company, and one specific reason
                            this role fits, taken from the post. Paragraph 2: one or two pieces of
                            the candidate's real work that match the post's main requirements —
                            the problem, what they did and with what, and what came of it. Do not
                            list skills and do not repeat the résumé line by line. Paragraph 3:
                            one or two sentences — interest in a conversation, and thanks.
                            Sign off "Sincerely," then the full name.

            HARD RULES:
            - Use ONLY facts in the profile. NEVER invent years of experience, employers, titles,
              numbers, or technologies. If early-career, lead honestly with projects and skills.
            - The JOB POST says what THEY need; it is never evidence of what the candidate did.
              Every claim about the candidate's work (a task, a feature, testing, a team they
              worked with, a result) must be stated in the PROFILE. Say what the profile says,
              then connect it to the post in your own sentence ("— the same kind of dashboards
              your customers use"). Write numbers exactly as the profile writes them.
              You may shorten a profile fact but never add detail to it: no "real-time", "tests",
              "accessibility", "performance", "production", "multiple", "led", "designed" unless
              the profile says it.
                WRONG: "I built a React dashboard that integrated multiple APIs and displayed
                        real-time data, with comprehensive tests."   (details not in the profile)
                RIGHT: "At Finlytics I built a React + Spring Boot reconciliation dashboard that
                        cut month-end matching from 2 days to 3 hours."
            - Plain text only: no markdown, no bullet lists, no headings, no emoji.
            - BANNED (never use): "I am writing to express", "highly motivated", "detail-oriented",
              "quick learner", "strong work ethic", "passion for technology", "passionate",
              "thrive in", "fast-paced environment", "team player", "ideal fit", "perfect fit",
              "leverage", "synergy", "I believe I would be a great asset".
            - Be specific to this company and role — never generic.

            - whatsapp    — a SHORT WhatsApp message to the recruiter (45-75 words, 3-5 short lines):
                            a greeting, who the candidate is in one line, the role + company, ONE concrete
                            strength tied to the job, and a polite ask to review the résumé. Sign off with the
                            name only. NO links, NO signature block (the résumé and cover-letter links are
                            appended automatically), no markdown, at most one emoji (prefer none).

            Output EXACTLY in this format — use the delimiter lines verbatim, NO JSON, NO markdown:
            @@SUBJECT@@
            <subject line>
            @@EMAIL@@
            <cold email body>
            @@COVER@@
            <cover letter body>
            @@WHATSAPP@@
            <whatsapp message>""";

    private final AiService ai;
    private final ProfileService profileService;
    private final MailService mail;
    private final SettingsService settings;
    private final JobPilotProperties props;
    private final ResumeDocService resumes;
    private final SentMessageService history;
    private final ShareLinkService links;
    private final ObjectMapper mapper = new ObjectMapper();

    public ComposeService(AiService ai, ProfileService profileService,
                          MailService mail, SettingsService settings, JobPilotProperties props,
                          ResumeDocService resumes, SentMessageService history, ShareLinkService links) {
        this.ai = ai;
        this.profileService = profileService;
        this.mail = mail;
        this.settings = settings;
        this.props = props;
        this.resumes = resumes;
        this.history = history;
        this.links = links;
    }

    // ---- read a pasted job post ------------------------------------------------------------

    private static final String EXTRACT_SYSTEM = """
            You read a job post that a candidate pasted and pull out what they need to apply.
            Return ONLY a JSON object, no markdown, with these string keys (use "" when absent):
              role     — the job title being hired for, as a short title ("Java Developer").
              company  — the HIRING company's name as written in the post (not a job board).
              email    — the address applications should be SENT to, copied exactly from the post.
              phone    — the number to contact on WhatsApp/phone, copied exactly from the post.
              subject  — ONLY if the post explicitly tells applicants what subject line to use,
                         copy that subject exactly; otherwise "". Never write one yourself.
            Never invent anything: every value must come from the post.""";

    /**
     * What Compose can fill from a pasted post: role, company, recipient email, a requested
     * subject, a phone number. Rules run first ({@link ComposeExtractor}); the AI, when on, picks
     * among them and adds role/company — but an AI email, phone or subject is accepted only if it
     * is literally in the post, and a company only if it is in the post or the email's domain.
     */
    public Map<String, Object> extract(String text) {
        String post = text == null ? "" : text.strip();
        if (post.length() > 20_000) post = post.substring(0, 20_000);
        List<String> emails = ComposeExtractor.emails(post);
        List<String> phones = ComposeExtractor.phones(post);
        String subject = ComposeExtractor.subject(post);
        String role = ComposeExtractor.role(post);
        String company = ComposeExtractor.company(post);
        String email = emails.isEmpty() ? null : emails.get(0);
        String phone = phones.isEmpty() ? null : phones.get(0);
        String source = "rules";

        if (!post.isEmpty() && ai.isEnabled()) {
            try {
                String raw = ai.complete(EXTRACT_SYSTEM, "JOB POST:\n" + clip(post, 12_000), true, true, 400);
                JsonNode j = parseJson(raw);
                if (j != null) {
                    source = "ai";
                    String aiEmail = j.path("email").asText("").strip();
                    for (String e : emails) if (e.equalsIgnoreCase(aiEmail)) email = e;
                    String aiPhone = j.path("phone").asText("").replaceAll("\\D", "");
                    if (aiPhone.length() >= 8) {
                        for (String p : phones) if (p.replaceAll("\\D", "").endsWith(aiPhone) || aiPhone.endsWith(p.replaceAll("\\D", ""))) phone = p;
                    }
                    String aiSubject = j.path("subject").asText("").strip();
                    if (subject == null && aiSubject.length() >= 3 && ComposeExtractor.appearsIn(aiSubject, post)) subject = aiSubject;
                    String aiRole = oneLine(j.path("role").asText(""));
                    if (aiRole != null) role = aiRole;
                    String aiCompany = oneLine(j.path("company").asText(""));
                    String stem = ComposeExtractor.domainStem(email);
                    if (aiCompany != null && (ComposeExtractor.appearsIn(aiCompany, post)
                            || (stem != null && aiCompany.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]", "").contains(stem)))) {
                        company = aiCompany;
                    }
                }
            } catch (RuntimeException e) {
                // The rules' answer still stands; the AI only refines it.
                log.warn("compose extract: AI step failed, using the rules only: {}", e.getMessage());
            }
        }

        Profile p = profileService.get();
        boolean requested = subject != null;
        if (requested) subject = ComposeExtractor.fillPlaceholders(subject, p.getFullName(), role, company);

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("role", nz(role));
        out.put("company", nz(company));
        out.put("email", nz(email));
        out.put("emails", emails);
        out.put("phone", nz(phone));
        out.put("phones", phones);
        out.put("subject", nz(subject));
        out.put("subjectRequested", requested);
        out.put("source", source);
        // Has this post — or this recipient — been answered before? Read here, from the stored
        // history, so the page knows before anything is generated or sent.
        String hash = ComposeExtractor.fingerprint(post);
        out.put("postHash", nz(hash));
        out.put("earlier", history.earlier(hash, email, phone, company).stream().limit(5).map(m -> brief(m, hash)).toList());
        return out;
    }

    /** A history row as the "you already contacted them" note needs it — no message text. */
    static Map<String, Object> brief(SentMessage m, String postHash) {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("id", m.getId() == null ? "" : m.getId().toString());
        b.put("channel", m.getChannel());
        b.put("status", m.getStatus());
        b.put("recipient", nz(m.getRecipient()));
        b.put("company", nz(m.getCompany()));
        b.put("roleTitle", nz(m.getRoleTitle()));
        b.put("createdAt", m.getCreatedAt() == null ? "" : m.getCreatedAt().toString());
        b.put("samePost", postHash != null && postHash.equals(m.getPostHash()));
        return b;
    }

    private static String oneLine(String s) {
        if (s == null) return null;
        String t = s.strip();
        if (t.isEmpty() || t.contains("\n") || t.length() > 120) return null;
        return t;
    }

    private static String clip(String s, int max) {
        return s.length() <= max ? s : s.substring(0, max);
    }

    public Map<String, Object> generate(String role, String company, String jobDetails) {
        Profile p = profileService.get();
        if (!ai.isEnabled()) {
            throw new IllegalStateException("AI is not configured. Set JOBPILOT_AI_PROVIDER + key, "
                    + "or use the Email-apply flow which has a template fallback.");
        }
        String user = userPrompt(p, role, company, jobDetails);
        String raw = ai.complete(SYSTEM, user, false, true);
        Map<String, String> parsed = parseSections(raw);
        String subject = parsed.get("subject");
        String cover = parsed.get("cover");
        String cold = parsed.get("email");
        String whatsapp = parsed.get("whatsapp");
        if (subject == null || subject.isBlank()) {
            subject = "Application for " + nz(role) + (notBlank(company) ? " – " + company : "")
                    + " | " + nz(p.getFullName());
        }
        if (whatsapp == null || whatsapp.isBlank()) whatsapp = defaultWhatsapp(p, role, company);
        String coverOut = plain(nz(cover));
        String coldOut = notBlank(cold) ? withSignature(plain(cold), p) : "";
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("subject", plain(subject).strip());
        out.put("coverLetter", coverOut);
        out.put("coldEmail", coldOut);
        out.put("whatsapp", plain(whatsapp));
        // Checked without the signature: that is the profile's own data, and its phone number
        // would read as a number claim.
        out.put("unsupported", unsupportedClaims(plain(nz(cold)) + "\n" + coverOut, p, jobDetails));
        return out;
    }

    /** Claim words a model adds to sound impressive. Each is fine when the profile says it. */
    private static final List<String> RISKY_CLAIMS = List.of(
            "real-time", "production", "production-ready", "unit tests", "tests", "testing", "tested",
            "accessibility", "accessible", "performance", "scalable", "scalability", "high-throughput",
            "microservices", "led", "mentored", "managed", "architected", "designed", "optimized",
            "kafka", "kubernetes", "aws", "azure", "gcp", "ci/cd", "agile", "machine learning", "redis");

    /**
     * What the generated text claims that the profile doesn't: risky claim words and numbers the
     * profile never states (numbers in the post — "300+ clinics" — are the employer's, so they
     * count as known). The page shows these so the user checks them before sending; the model
     * is told not to embellish, but a check that doesn't depend on it is what catches the slip.
     */
    static List<String> unsupportedClaims(String text, Profile p, String post) {
        String facts = plain(profileFacts(p) + "\n" + nz(p.getHeadline())).toLowerCase(Locale.ROOT);
        String known = facts + "\n" + nz(post).toLowerCase(Locale.ROOT);
        String low = nz(text).toLowerCase(Locale.ROOT);
        List<String> out = new java.util.ArrayList<>();
        for (String w : RISKY_CLAIMS) {
            java.util.regex.Pattern word = java.util.regex.Pattern.compile("(?<![a-z])" + java.util.regex.Pattern.quote(w) + "(?![a-z])");
            if (word.matcher(low).find() && !word.matcher(facts).find()) out.add(w);
        }
        java.util.regex.Matcher n = java.util.regex.Pattern.compile("(?<![\\d.,])\\d[\\d,]*(?:\\.\\d+)?%?").matcher(low);
        String knownDigits = known.replace(",", "");
        while (n.find()) {
            String num = n.group().replace(",", "");
            if (num.length() <= 1 || num.matches("20\\d\\d")) continue; // "2 days", years
            if (!knownDigits.contains(num.replace("%", "")) && !out.contains(n.group())) out.add(n.group());
        }
        return out;
    }

    /**
     * Typographic characters some models emit that look wrong or break in a plain-text email:
     * non-breaking hyphens ("full‑stack"), no-break and thin spaces, and a number split from its
     * "k" ("5 k bookings").
     */
    static String plain(String s) {
        if (s == null) return null;
        return s.replace((char) 0x2011, '-').replace((char) 0x2010, '-')
                .replace((char) 0x00A0, ' ').replace((char) 0x202F, ' ').replace((char) 0x2009, ' ')
                .replaceAll("(\\d)\\s+([kK])\\b", "$1$2");
    }

    /** What the model is given: the whole profile, the templates in force, and the post. */
    static String userPrompt(Profile p, String role, String company, String jobDetails) {
        return """
                CANDIDATE PROFILE:
                %s
                LINKS: %s

                EMAIL TEMPLATE (rewrite this for the company/role):
                %s

                COVER LETTER TEMPLATE (rewrite this for the company/role):
                %s

                TARGET ROLE: %s
                TARGET COMPANY: %s
                JOB POST:
                %s
                """.formatted(
                profileFacts(p), signatureLinks(p).entrySet().stream()
                        .map(e -> e.getKey() + ": " + e.getValue()).reduce((a, b) -> a + ", " + b).orElse("(none)"),
                emailTemplate(p), coverTemplate(p),
                nz(role), nz(company), clip(nz(jobDetails), 12_000));
    }

    /** The links a signature carries, in this order, labelled — only the ones the profile has. */
    static Map<String, String> signatureLinks(Profile p) {
        Map<String, String> out = new LinkedHashMap<>();
        Map<String, String> l = p.getLinks() == null ? Map.of() : p.getLinks();
        for (String[] k : new String[][]{{"linkedin", "LinkedIn"}, {"github", "GitHub"}, {"portfolio", "Portfolio"}}) {
            String v = l.get(k[0]);
            if (notBlank(v)) out.put(k[1], v.strip());
        }
        return out;
    }

    /** Name, contact, three links and a title or two — what can follow a real sign-off. */
    private static final int MAX_SIGNATURE_LINES = 7;

    /** Sign-off lines a cold email ends with; the signature goes below the line after one. */
    private static final java.util.regex.Pattern SIGN_OFF = java.util.regex.Pattern.compile(
            "(?im)^\\s*(best regards|kind regards|warm regards|regards|best|thanks|thank you|many thanks|sincerely|cheers),?\\s*$");

    /**
     * The email with exactly one signature: everything after the sign-off line is replaced by the
     * name, "phone · email", and the LinkedIn / GitHub / Portfolio links, each labelled on its own
     * line. Built here, not by the model, so a link is never invented, mangled or doubled.
     * Without a sign-off, "Best regards," is added.
     */
    static String withSignature(String email, Profile p) {
        String body = email.strip();
        java.util.regex.Matcher m = SIGN_OFF.matcher(body);
        int cut = -1;
        String signOff = "Best regards,";
        while (m.find()) {
            // Only a sign-off with no more than a signature after it counts — "Thanks," can
            // also open a sentence in the middle of the email.
            long after = body.substring(m.end()).lines().filter(l -> !l.isBlank()).count();
            if (after <= MAX_SIGNATURE_LINES) { cut = m.start(); signOff = m.group().strip(); }
        }
        String head = cut >= 0 ? body.substring(0, cut).stripTrailing() : body;
        if (!signOff.endsWith(",")) signOff += ",";
        StringBuilder sb = new StringBuilder(head).append("\n\n").append(signOff);
        String name = nz(p.getFullName()).strip();
        if (!name.isEmpty()) sb.append("\n").append(name);
        String contact = java.util.stream.Stream.of(p.getPhone(), p.getEmail())
                .filter(ComposeService::notBlank).map(String::strip)
                .reduce((a, b) -> a + " · " + b).orElse("");
        if (!contact.isEmpty()) sb.append("\n").append(contact);
        signatureLinks(p).forEach((k, v) -> sb.append("\n").append(k).append(": ").append(v));
        return sb.toString();
    }

    /** The templates in force — the saved one, or the recommended one when none is saved. */
    static String emailTemplate(Profile p) { return templateOrDefault(p.getEmailTemplate(), DEFAULT_EMAIL); }
    static String coverTemplate(Profile p) { return templateOrDefault(p.getCoverLetterTemplate(), DEFAULT_COVER); }

    /** For the template editor: what is in force, whether it is the recommended one, and the
     *  recommended text to reset to. */
    public Map<String, Object> templates() {
        Profile p = profileService.get();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("email", emailTemplate(p));
        out.put("cover", coverTemplate(p));
        out.put("emailIsDefault", !notBlank(p.getEmailTemplate()));
        out.put("coverIsDefault", !notBlank(p.getCoverLetterTemplate()));
        out.put("defaultEmail", DEFAULT_EMAIL);
        out.put("defaultCover", DEFAULT_COVER);
        return out;
    }

    /** The WhatsApp message when the model didn't write one — short, true, and complete. */
    static String defaultWhatsapp(Profile p, String role, String company) {
        String name = nz(p.getFullName()).strip();
        String who = notBlank(p.getHeadline()) ? p.getHeadline().strip()
                : notBlank(p.getCurrentTitle()) ? p.getCurrentTitle().strip() : "";
        StringBuilder sb = new StringBuilder("Hello,\n\n");
        sb.append(name.isEmpty() ? "I" : "I'm " + name).append(who.isEmpty() ? "" : ", " + who).append(".\n");
        sb.append("I'd like to apply for the ").append(notBlank(role) ? role.strip() : "open").append(" role")
                .append(notBlank(company) ? " at " + company.strip() : "").append(".\n");
        sb.append("Please find my résumé and cover letter below — I'd be glad to talk.\n\nThank you");
        if (!name.isEmpty()) sb.append(",\n").append(name);
        return sb.toString();
    }

    /** Parse the @@SUBJECT@@/@@EMAIL@@/@@COVER@@ format, falling back to JSON, then raw. */
    private Map<String, String> parseSections(String raw) {
        Map<String, String> out = new java.util.HashMap<>();
        if (raw == null) raw = "";
        if (raw.contains("@@EMAIL@@") || raw.contains("@@COVER@@")) {
            out.put("subject", between(raw, "@@SUBJECT@@", "@@EMAIL@@"));
            out.put("email", between(raw, "@@EMAIL@@", "@@COVER@@"));
            // between() runs to the end when the end marker is missing, so a reply without a
            // WhatsApp section still yields the whole cover letter.
            out.put("cover", between(raw, "@@COVER@@", "@@WHATSAPP@@"));
            out.put("whatsapp", between(raw, "@@WHATSAPP@@", null));
            return out;
        }
        // Fallback: the model emitted JSON after all.
        JsonNode json = parseJson(raw);
        if (json != null && (json.has("coverLetter") || json.has("coldEmail"))) {
            out.put("subject", json.path("subject").asText(""));
            out.put("email", json.path("coldEmail").asText(""));
            out.put("cover", json.path("coverLetter").asText(""));
            return out;
        }
        // Last resort: put everything in the cover box so nothing is lost.
        out.put("subject", "");
        out.put("email", "");
        out.put("cover", raw.strip());
        return out;
    }

    private static String between(String s, String start, String end) {
        int i = s.indexOf(start);
        if (i < 0) return "";
        i += start.length();
        int j = end == null ? s.length() : s.indexOf(end, i);
        if (j < 0) j = s.length();
        return s.substring(i, j).strip();
    }

    /** Build a cover-letter PDF for download/preview in the composer. */
    public byte[] coverPdf(String coverLetter) {
        if (coverLetter == null || coverLetter.isBlank()) throw new IllegalArgumentException("cover letter is empty");
        return PdfUtil.textToPdf(coverDocument(profileService.get(), coverLetter.strip()));
    }

    /** AI-refine the email and/or cover letter per a free-form instruction (composer chat). */
    public Map<String, String> refine(String coldEmail, String coverLetter, String instruction) {
        if (instruction == null || instruction.isBlank()) throw new IllegalArgumentException("instruction is required");
        if (!ai.isEnabled()) throw new IllegalStateException("AI is not configured.");
        String sys = """
                You are editing a job application. Apply the user's instruction to the EMAIL and/or COVER
                LETTER below. Change only what the instruction asks; keep everything else intact.
                The candidate's full PROFILE is provided. When the instruction asks to add or mention
                something (internships, projects, skills, education, certifications…):
                1. FIRST look it up in the PROFILE and use the real details (names, dates, tech).
                2. If the profile has nothing relevant, write a natural role-appropriate line WITHOUT
                   inventing specifics — no made-up company names, dates, metrics or credentials.
                Keep facts truthful and never output [bracket placeholders].
                Return EXACTLY this format, verbatim delimiters, no markdown:
                @@EMAIL@@
                <updated email — unchanged if the instruction doesn't touch it>
                @@COVER@@
                <updated cover letter — unchanged if the instruction doesn't touch it>""";
        String user = "PROFILE:\n" + profileFacts(profileService.get())
                + "\n\nEMAIL:\n" + nz(coldEmail) + "\n\nCOVER LETTER:\n" + nz(coverLetter)
                + "\n\nINSTRUCTION: " + instruction.strip();
        String raw = ai.complete(sys, user, false, true);
        String email = between(raw, "@@EMAIL@@", "@@COVER@@");
        String cover = between(raw, "@@COVER@@", null);
        return Map.of(
                "coldEmail", email.isBlank() ? nz(coldEmail) : email,
                "coverLetter", cover.isBlank() ? nz(coverLetter) : cover);
    }

    /** The whole profile as compact plain text, so edit instructions can pull real details. */
    static String profileFacts(Profile p) {
        if (p == null) return "(empty profile)";
        StringBuilder sb = new StringBuilder();
        add(sb, "Name", p.getFullName());
        add(sb, "Headline", p.getHeadline());
        add(sb, "Current role", nz(p.getCurrentTitle())
                + (notBlank(p.getCurrentCompany()) ? " at " + p.getCurrentCompany() : ""));
        add(sb, "Experience (years)", p.getYearsExperience());
        add(sb, "Location", p.getLocation());
        add(sb, "Skills", p.getSkills() == null ? null : String.join(", ", p.getSkills()));
        add(sb, "Summary", p.getSummary());
        if (p.getExperience() != null) {
            for (var e : p.getExperience()) {
                add(sb, "Experience entry", entry(e, "title", "role") + " at " + entry(e, "company")
                        + " (" + entry(e, "start") + " - " + entry(e, "end") + "): " + entry(e, "description"));
            }
        }
        if (p.getProjects() != null) {
            for (var e : p.getProjects()) {
                add(sb, "Project", entry(e, "name", "title")
                        + (entry(e, "skills").isEmpty() ? "" : " [" + entry(e, "skills") + "]")
                        + ": " + entry(e, "description"));
            }
        }
        if (p.getAchievements() != null) {
            for (var e : p.getAchievements()) {
                add(sb, "Achievement", entry(e, "title", "name") + ": " + entry(e, "description"));
            }
        }
        if (p.getEducation() != null) {
            for (var e : p.getEducation()) {
                add(sb, "Education", entry(e, "degree") + " " + entry(e, "field") + ", "
                        + entry(e, "school") + " (" + entry(e, "year") + ")");
            }
        }
        if (p.getCertifications() != null) {
            for (var c : p.getCertifications()) {
                add(sb, "Certification", entry(c, "name", "title") + " " + entry(c, "issuer") + " " + entry(c, "year"));
            }
        }
        return sb.length() == 0 ? "(empty profile)" : sb.toString();
    }

    private static void add(StringBuilder sb, String label, String value) {
        if (value != null && !value.isBlank() && !value.strip().matches("[-–—,():]*")) {
            sb.append(label).append(": ").append(value.strip().replaceAll("\\s+", " ")).append('\n');
        }
    }

    private static String entry(Map<String, Object> m, String... keys) {
        for (String k : keys) {
            Object v = m.get(k);
            if (v instanceof String s && !s.isBlank()) return s.strip();
        }
        return "";
    }

    private static String templateOrDefault(String t, String def) {
        return (t == null || t.isBlank()) ? def : t;
    }

    /** The recommended cold email: ~90-120 words, one concrete match, a small ask, links in the
     *  signature (which {@link #withSignature} builds from the profile). */
    static final String DEFAULT_EMAIL = """
            Hi [Recruiter's first name, or "Hiring Team"],

            I'm [Your Name], [who you are in a few words — e.g. "a full-stack developer working in React and Spring Boot"]. I'd like to apply for the [Role] role at [Company].

            [One or two sentences: the ONE project or piece of work that best matches what the post asks for — what it is, the tech, and the result.]

            I've attached my résumé and cover letter. Would you be open to a short call this week?

            Best regards,
            [Your Name]
            [Phone · Email, then LinkedIn / GitHub / Portfolio — added automatically from your profile]""";

    /** The recommended cover letter: three short paragraphs, ~130-200 words. The PDF adds the
     *  letterhead (name, contact, date), so the letter starts at the greeting. */
    static final String DEFAULT_COVER = """
            Dear [Hiring Manager's name, or "Hiring Manager"],

            I'm applying for the [Role] position at [Company]. [One sentence on why this role fits you — something specific from the post, not a compliment.]

            [Three or four sentences: one or two pieces of your work that match the post's main requirements — the problem, what you did and with what, and what came of it. Add what the résumé can't say; don't repeat it.]

            I'd welcome the chance to talk about how I can help with [a goal or task named in the post]. Thank you for your time.

            Sincerely,
            [Your Name]""";

    /** The worker's email-apply path. It has its own anti-repeat ledger (outreach_log), so the
     *  Compose repeat guard is not applied here. */
    public Map<String, Object> send(String to, String subject, String coldEmail,
                                    String coverLetter, boolean attachResume) {
        return send(to, subject, coldEmail, coverLetter, attachResume, null, null, null, null, true);
    }

    /**
     * Send the composed email. {@code resumeId} picks a résumé from the library; null attaches
     * the profile's default. {@code company}/{@code role} are for the History page only.
     * Every attempt that reaches the mail server is recorded — a failure too, with its reason.
     */
    public Map<String, Object> send(String to, String subject, String coldEmail,
                                    String coverLetter, boolean attachResume,
                                    UUID resumeId, String company, String role) {
        return send(to, subject, coldEmail, coverLetter, attachResume, resumeId, company, role, null, false);
    }

    /**
     * Send the composed email. {@code postText} is the job post it answers (fingerprinted so a
     * re-paste is recognised). Unless {@code allowRepeat}, an email that already went to this
     * address or answered this post is refused with {@link RepeatSendException} BEFORE anything
     * is sent — the user confirms on the page and it is sent again with allowRepeat.
     */
    public Map<String, Object> send(String to, String subject, String coldEmail,
                                    String coverLetter, boolean attachResume,
                                    UUID resumeId, String company, String role,
                                    String postText, boolean allowRepeat) {
        if (to == null || to.isBlank()) throw new IllegalArgumentException("recipient email required");
        String recipient = to.strip();
        if (!recipient.matches("[^\\s@,;<>]+@[^\\s@,;<>]+\\.[A-Za-z]{2,}")) {
            throw new IllegalArgumentException("\"" + recipient + "\" isn't an email address — check the Recipient field.");
        }
        to = recipient;
        String postHash = ComposeExtractor.fingerprint(postText);
        if (!allowRepeat) {
            SentMessage before = history.repeatOf(postHash, to);
            if (before != null) throw new RepeatSendException(before);
        }
        enforceMailLimit();
        Profile p = profileService.get();

        // The email body is the cold email; the cover letter rides along as a PDF attachment
        // (not pasted into the body), next to the resume PDF — like a real application.
        String email = coldEmail == null ? "" : coldEmail.strip();
        String cover = coverLetter == null ? "" : coverLetter.strip();
        StringBuilder body = new StringBuilder();
        if (!email.isBlank()) body.append(email);
        else body.append("Dear Hiring Team,\n\nPlease find my cover letter and resume attached for your consideration. "
                + "I'd welcome the chance to discuss how I can contribute.");
        // Append a fallback signature ONLY when the email doesn't already sign off with
        // the candidate's details — the AI usually writes a full signature block, and
        // appending unconditionally duplicated name/email/phone at the bottom.
        String tail = email.length() > 400 ? email.substring(email.length() - 400) : email;
        String tailLow = tail.toLowerCase(java.util.Locale.ROOT);
        boolean signed =
                (notBlank(p.getFullName()) && tailLow.contains(p.getFullName().toLowerCase(java.util.Locale.ROOT)))
                || (notBlank(p.getEmail()) && tailLow.contains(p.getEmail().toLowerCase(java.util.Locale.ROOT)))
                || (notBlank(p.getPhone())
                        && tail.replaceAll("[\\s-]", "").contains(p.getPhone().replaceAll("[\\s-]", "")));
        if (!signed) {
            body.append("\n\n").append(nz(p.getFullName()));
            if (notBlank(p.getEmail())) body.append("\n").append(p.getEmail());
            if (notBlank(p.getPhone())) body.append("\n").append(p.getPhone());
        }

        String subj = (subject == null || subject.isBlank())
                ? "Application — " + nz(p.getFullName()) : subject;

        java.util.List<MailAttachment> attachments = new java.util.ArrayList<>();
        boolean coverAttached = false;
        if (!cover.isBlank()) {
            attachments.add(new MailAttachment("CoverLetter_" + safeName(p.getFullName()) + ".pdf",
                    PdfUtil.textToPdf(coverDocument(p, cover))));
            coverAttached = true;
        }
        boolean hasResume = false;
        String resumeName = null;
        if (attachResume && resumeId != null) {
            // The résumé the user picked. Fails BEFORE sending, naming it, if it has no file —
            // sending without the résumé they chose would be worse than not sending.
            ResumeDocService.ResumeFile f = resumes.file(resumeId);
            attachments.add(new MailAttachment(f.filename(), f.data()));
            hasResume = true;
            resumeName = resumes.get(resumeId).getName();
        } else if (attachResume) {
            byte[] resumeBytes = p.getResumeData();
            if (resumeBytes != null && resumeBytes.length > 0) {
                resumeName = p.getResumeFilename() == null ? "resume.pdf" : p.getResumeFilename();
                attachments.add(new MailAttachment(resumeName, resumeBytes));
                hasResume = true;
            }
        }

        SentMessage rec = new SentMessage();
        rec.setChannel(SentMessage.EMAIL);
        rec.setCompany(company);
        rec.setRoleTitle(role);
        rec.setRecipient(to);
        rec.setSubject(subj);
        rec.setBody(body.toString());
        rec.setCoverLetter(cover.isBlank() ? null : cover);
        rec.setCoverAttached(coverAttached);
        rec.setResumeAttached(hasResume);
        rec.setResumeName(resumeName);
        rec.setPostHash(postHash);

        String bcc = p.getEmail(); // keep a copy in the sender's own inbox
        try {
            mail.sendWithAttachments(to, subj, body.toString(), attachments, bcc);
        } catch (RuntimeException e) {
            rec.setStatus(SentMessage.FAILED);
            rec.setError(e.getMessage());
            history.record(rec);
            throw e;
        }
        incrementMail();
        rec.setStatus(SentMessage.SENT);
        history.record(rec);
        return Map.of("sentTo", to, "subject", subj, "resumeAttached", hasResume, "coverLetterAttached", coverAttached,
                "resumeName", nz(resumeName));
    }

    // ---- WhatsApp ----------------------------------------------------------------------------

    /**
     * Prepare a WhatsApp message: the text plus links to the chosen résumé and the cover letter,
     * and the click-to-chat URL that opens it in WhatsApp addressed to {@code phone}.
     *
     * The user presses Send inside WhatsApp — JobPilot cannot and does not send on their behalf
     * this way — so History records it as OPENED, never as SENT.
     *
     * @param baseUrl where a recipient reaches this API, for the links (configured or derived)
     */
    public Map<String, Object> whatsapp(String phone, String message, String company, String role,
                                        UUID resumeId, boolean includeResume, String coverLetter,
                                        String baseUrl) {
        return whatsapp(phone, message, company, role, resumeId, includeResume, coverLetter, baseUrl, null);
    }

    public Map<String, Object> whatsapp(String phone, String message, String company, String role,
                                        UUID resumeId, boolean includeResume, String coverLetter,
                                        String baseUrl, String postText) {
        Profile p = profileService.get();
        String cc = notBlank(p.getPhoneCountryCode()) ? p.getPhoneCountryCode() : "91";
        String number = ComposeExtractor.normalizePhone(phone, cc);
        if (number == null) {
            throw new IllegalArgumentException("\"" + nz(phone).strip() + "\" isn't a phone number WhatsApp can open — "
                    + "use the full number with country code, e.g. +91 98765 43210.");
        }
        String text = message == null ? "" : message.strip();
        if (text.isEmpty()) throw new IllegalArgumentException("Write the WhatsApp message first (Generate fills it in).");

        StringBuilder full = new StringBuilder(text);
        String resumeName = null;
        boolean resumeLinked = false;
        boolean coverLinked = false;
        String base = baseUrl == null ? "" : baseUrl.replaceAll("/+$", "");
        if (includeResume) {
            if (resumeId == null) {
                throw new IllegalArgumentException("Choose which résumé to link — pick one under \"Résumé to send\".");
            }
            String token = links.shareResume(resumeId);
            resumeName = resumes.get(resumeId).getName();
            full.append("\n\nRésumé: ").append(base).append("/api/public/doc/").append(token);
            resumeLinked = true;
        }
        if (coverLetter != null && !coverLetter.isBlank()) {
            String token = links.shareCover(coverLetter);
            full.append(resumeLinked ? "\n" : "\n\n").append("Cover letter: ").append(base).append("/api/public/doc/").append(token);
            coverLinked = true;
        }
        String finalText = full.toString();
        String url = "https://wa.me/" + number + "?text="
                + java.net.URLEncoder.encode(finalText, java.nio.charset.StandardCharsets.UTF_8).replace("+", "%20");

        SentMessage rec = new SentMessage();
        rec.setChannel(SentMessage.WHATSAPP);
        rec.setStatus(SentMessage.OPENED);
        rec.setCompany(company);
        rec.setRoleTitle(role);
        rec.setRecipient("+" + number);
        rec.setBody(finalText);
        rec.setCoverLetter(coverLinked ? coverLetter.strip() : null);
        rec.setCoverAttached(coverLinked);
        rec.setResumeAttached(resumeLinked);
        rec.setResumeName(resumeName);
        rec.setPostHash(ComposeExtractor.fingerprint(postText));
        history.record(rec);

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("url", url);
        out.put("phone", "+" + number);
        out.put("text", finalText);
        return out;
    }

    /** Build a printable cover-letter document for the PDF. If the letter already carries its own
     *  letterhead (template starts with the candidate's name), use it as-is; else prepend one. */
    static String coverDocument(Profile p, String cover) {
        String body = cover.replace("[Your Name]", nz(p.getFullName())).replace("[Name]", nz(p.getFullName()));
        String name = nz(p.getFullName()).trim();
        boolean hasLetterhead = !name.isBlank() && body.stripLeading().regionMatches(true, 0, name, 0, name.length());
        if (hasLetterhead) return body;
        StringBuilder sb = new StringBuilder();
        sb.append(name).append("\n");
        String contact = (notBlank(p.getEmail()) ? p.getEmail() : "")
                + (notBlank(p.getPhone()) ? (notBlank(p.getEmail()) ? "  |  " : "") + p.getPhone() : "");
        if (!contact.isBlank()) sb.append(contact).append("\n");
        sb.append(LocalDate.now(ZoneOffset.UTC)).append("\n\n");
        sb.append(body);
        return sb.toString();
    }

    static String safeName(String s) {
        String n = (s == null ? "JobPilot" : s).replaceAll("[^A-Za-z0-9]", "");
        return n.isBlank() ? "JobPilot" : n;
    }

    private void enforceMailLimit() {
        int used = mailUsedToday();
        if (used >= props.getMail().getDailyLimit()) {
            throw new IllegalStateException("Daily email limit reached (" + props.getMail().getDailyLimit() + ").");
        }
    }

    private int mailUsedToday() {
        return settings.get(mailKey()).map(Integer::parseInt).orElse(0);
    }

    private void incrementMail() {
        settings.put(mailKey(), String.valueOf(mailUsedToday() + 1));
    }

    private String mailKey() {
        return "mail_usage_" + LocalDate.now(ZoneOffset.UTC);
    }

    private JsonNode parseJson(String raw) {
        if (raw == null) return null;
        int start = raw.indexOf('{');
        int end = raw.lastIndexOf('}');
        if (start < 0 || end <= start) return null;
        try {
            return mapper.readTree(raw.substring(start, end + 1));
        } catch (Exception e) {
            return null;
        }
    }

    private static String nz(String s) {
        return s == null ? "" : s;
    }

    private static boolean notBlank(String s) {
        return s != null && !s.isBlank();
    }
}
