package com.jobpilot.service.mail;

import com.jobpilot.config.JobPilotProperties;
import com.jobpilot.domain.Profile;
import com.jobpilot.domain.SentMessage;
import com.jobpilot.repository.SentMessageRepository;
import com.jobpilot.security.UserContext;
import com.jobpilot.service.ai.AiService;
import com.jobpilot.service.documents.ResumeDocService;
import com.jobpilot.service.ops.SettingsService;
import com.jobpilot.service.profile.ProfileService;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * Compose's send path and its writing rules. The repeat guard exists because the owner pasted
 * the same post twice and the application went out twice — so it is pinned at the service, where
 * no page state can skip it.
 */
class ComposeServiceTest {

    private static final UUID USER = UUID.randomUUID();
    private static final String POST = """
            We're hiring a Frontend Developer (React, TypeScript) at Brightline Labs.
            Build dashboards our customers use daily. 1-3 years of experience.
            Send your CV to careers@brightline.io with subject "Frontend Developer - Your Name".
            470 14:01""";

    private SentMessageRepository repo;
    private MailService mail;
    private ComposeService compose;
    private Profile profile;

    @BeforeEach
    void setUp() {
        UserContext.set(USER);
        repo = mock(SentMessageRepository.class);
        when(repo.save(any())).thenAnswer(i -> i.getArgument(0));
        mail = mock(MailService.class);
        ProfileService profiles = mock(ProfileService.class);
        profile = new Profile();
        profile.setFullName("Asha Rao");
        profile.setEmail("asha@example.org");
        profile.setPhone("+91 98765 43210");
        Map<String, String> links = new LinkedHashMap<>();
        links.put("naukri", "https://naukri.com/asha");
        links.put("github", "https://github.com/asha");
        links.put("linkedin", "https://linkedin.com/in/asha");
        profile.setLinks(links);
        when(profiles.get()).thenReturn(profile);
        SettingsService settings = mock(SettingsService.class);
        when(settings.get(anyString())).thenReturn(Optional.empty());
        compose = new ComposeService(mock(AiService.class), profiles, mail, settings, new JobPilotProperties(),
                mock(ResumeDocService.class), new SentMessageService(repo), mock(ShareLinkService.class));
    }

    @AfterEach
    void tearDown() { UserContext.clear(); }

    private static SentMessage sent(String recipient, String status, String postHash) {
        SentMessage m = new SentMessage();
        m.setChannel(SentMessage.EMAIL);
        m.setStatus(status);
        m.setRecipient(recipient);
        m.setCompany("Brightline Labs");
        m.setPostHash(postHash);
        m.setCreatedAt(Instant.parse("2026-12-01T09:00:00Z"));
        return m;
    }

    // ---- repeat guard ----

    @Test
    void aSecondEmailToTheSameAddressIsRefusedBeforeAnythingIsSent() {
        when(repo.findByUserIdAndChannelAndRecipientIgnoreCaseOrderByCreatedAtDesc(USER, "EMAIL", "careers@brightline.io"))
                .thenReturn(List.of(sent("Careers@Brightline.io", SentMessage.SENT, null)));
        RepeatSendException e = assertThrows(RepeatSendException.class, () -> compose.send(
                "careers@brightline.io", "s", "body", "", false, null, "Brightline", "FE", POST, false));
        assertTrue(e.getMessage().contains("1 Dec 2026"), e.getMessage());
        assertTrue(e.getMessage().contains("Nothing was sent"), "says what happened");
        verifyNoInteractions(mail);
        verify(repo, never()).save(any());
    }

    @Test
    void theSamePostPastedAgainIsRefusedEvenToADifferentAddress() {
        String hash = ComposeExtractor.fingerprint(POST);
        when(repo.findByUserIdAndPostHashOrderByCreatedAtDesc(USER, hash))
                .thenReturn(List.of(sent("hr@brightline.io", SentMessage.SENT, hash)));
        // Re-pasted without the chat's view count and clock, with different spacing.
        String again = POST.replace("470 14:01", "").replace("\n", "  ");
        assertThrows(RepeatSendException.class, () -> compose.send(
                "careers@brightline.io", "s", "body", "", false, null, null, null, again, false));
        verifyNoInteractions(mail);
    }

    @Test
    void aFailedEarlierSendOrAnOpenedWhatsappDoesNotBlock() {
        String hash = ComposeExtractor.fingerprint(POST);
        when(repo.findByUserIdAndChannelAndRecipientIgnoreCaseOrderByCreatedAtDesc(USER, "EMAIL", "careers@brightline.io"))
                .thenReturn(List.of(sent("careers@brightline.io", SentMessage.FAILED, null)));
        SentMessage wa = sent("+919876543210", SentMessage.OPENED, hash);
        wa.setChannel(SentMessage.WHATSAPP);
        when(repo.findByUserIdAndPostHashOrderByCreatedAtDesc(USER, hash)).thenReturn(List.of(wa));
        compose.send("careers@brightline.io", "s", "body", "", false, null, null, null, POST, false);
        verify(mail).sendWithAttachments(eq("careers@brightline.io"), any(), any(), any(), any());
    }

    @Test
    void confirmingSendsAgainAndRecordsThePost() {
        when(repo.findByUserIdAndChannelAndRecipientIgnoreCaseOrderByCreatedAtDesc(any(), any(), any()))
                .thenReturn(List.of(sent("careers@brightline.io", SentMessage.SENT, null)));
        compose.send("careers@brightline.io", "s", "body", "", false, null, "Brightline", "FE", POST, true);
        verify(mail).sendWithAttachments(eq("careers@brightline.io"), any(), any(), any(), any());
        verify(repo).save(argThat(m -> ComposeExtractor.fingerprint(POST).equals(m.getPostHash())
                && SentMessage.SENT.equals(m.getStatus())));
    }

    @Test
    void theWorkerPathKeepsItsOwnLedgerAndIsNotGuardedHere() {
        compose.send("careers@brightline.io", "s", "body", "", false);
        verify(repo, never()).findByUserIdAndChannelAndRecipientIgnoreCaseOrderByCreatedAtDesc(any(), any(), any());
        verify(mail).sendWithAttachments(any(), any(), any(), any(), any());
    }

    // ---- signature ----

    @Test
    void signatureReplacesWhateverFollowsTheSignOffWithLabelledLinks() {
        String email = """
                Hi Hiring Team,

                I'm Asha, a frontend developer. I built a React dashboard used by 40 teams.

                I've attached my résumé and cover letter. Would you be open to a short call this week?

                Best regards,
                Asha Rao
                linkedin.com/in/asha | github.com/asha""";
        String out = ComposeService.withSignature(email, profile);
        assertTrue(out.endsWith("""
                Best regards,
                Asha Rao
                +91 98765 43210 · asha@example.org
                LinkedIn: https://linkedin.com/in/asha
                GitHub: https://github.com/asha"""), out);
        assertFalse(out.contains("| github"), "the model's bare links are gone");
        assertFalse(out.contains("naukri"), "job-board profiles are not signature links");
        assertEquals(1, out.split("Asha Rao", -1).length - 1, "exactly one signature");
    }

    @Test
    void signatureIsAddedWhenTheEmailHasNoSignOff() {
        String out = ComposeService.withSignature("Hi team,\n\nPlease find my résumé attached.", profile);
        assertTrue(out.endsWith("Best regards,\nAsha Rao\n+91 98765 43210 · asha@example.org\n"
                + "LinkedIn: https://linkedin.com/in/asha\nGitHub: https://github.com/asha"), out);
    }

    @Test
    void anEarlyThanksIsNotMistakenForTheSignOff() {
        String email = "Thanks,\nfor considering this — I'd like to apply for the role.\n\nI built X.\n\nRegards,\nAsha";
        String out = ComposeService.withSignature(email, profile);
        assertTrue(out.startsWith("Thanks,\nfor considering"), out);
        assertTrue(out.contains("I built X.\n\nRegards,\nAsha Rao"), out);
    }

    @Test
    void anEmptyProfileStillGetsASignOffAndNoEmptyLines() {
        Profile bare = new Profile();
        String out = ComposeService.withSignature("Hi,\n\nBody.\n\nBest regards,\nX", bare);
        assertEquals("Hi,\n\nBody.\n\nBest regards,", out);
    }

    // ---- what the model added ----

    @Test
    void claimsTheProfileNeverMakesAreFlagged() {
        profile.setExperience(List.of(Map.of("title", "Intern", "company", "Finlytics",
                "description", "Built a React dashboard; cut matching from 2 days to 3 hours for 1,200 users")));
        String post = "MedAxis serves 300+ clinics. Must know Kafka.";
        String text = "I built a React dashboard with real-time data and comprehensive tests for 1,200 users, "
                + "cutting matching to 3 hours. I'd love to help your 300+ clinics; I know Kafka and led 5000 deploys.";
        List<String> flagged = ComposeService.unsupportedClaims(text, profile, post);
        assertTrue(flagged.containsAll(List.of("real-time", "tests", "kafka", "led", "5000")), flagged.toString());
        assertFalse(flagged.contains("1,200"), "a number the profile states");
        assertFalse(flagged.contains("300"), "the employer's own number");
        assertFalse(flagged.contains("3"), "single digits are not claims");
    }

    @Test
    void aFaithfulLetterHasNothingFlagged() {
        profile.setHeadline("Full-stack developer (React, Spring Boot)");
        profile.setProjects(List.of(Map.of("name", "QueueLess", "skills", "Spring Boot, PostgreSQL, Docker",
                "description", "Clinic booking API handling 5k bookings/month")));
        String text = "I built QueueLess, a Spring Boot and PostgreSQL booking API handling 5k bookings a month.";
        assertEquals(List.of(), ComposeService.unsupportedClaims(text, profile, ""));
    }

    @Test
    void typographicCharactersBecomePlainText() {
        String in = "full" + (char) 0x2011 + "stack," + (char) 0x00A0 + "5 k bookings, 12" + (char) 0x202F + "K users";
        assertEquals("full-stack, 5k bookings, 12K users", ComposeService.plain(in));
        assertNull(ComposeService.plain(null));
    }

    // ---- templates ----

    @Test
    void aBlankSavedTemplateMeansTheRecommendedOne() {
        profile.setEmailTemplate("  ");
        profile.setCoverLetterTemplate("Dear team, my own letter");
        Map<String, Object> t = compose.templates();
        assertEquals(ComposeService.DEFAULT_EMAIL, t.get("email"));
        assertEquals(true, t.get("emailIsDefault"));
        assertEquals("Dear team, my own letter", t.get("cover"));
        assertEquals(false, t.get("coverIsDefault"));
    }

    @Test
    void theRecommendedTemplatesAreShort() {
        // Recruiters read an email in seconds (JobRise: under 150 words) and a short letter is
        // 100-200 words (Enhancv) — the templates themselves must leave room for that.
        assertTrue(ComposeService.DEFAULT_EMAIL.split("\\s+").length < 130);
        assertTrue(ComposeService.DEFAULT_COVER.split("\\s+").length < 150);
        assertTrue(ComposeService.DEFAULT_COVER.startsWith("Dear"), "no letterhead: the PDF adds it");
    }

    @Test
    void thePromptCarriesProjectsAndOnlySignatureLinks() {
        profile.setProjects(List.of(Map.of("name", "ShopLens", "skills", "React, Node", "description", "price tracker")));
        String user = ComposeService.userPrompt(profile, "Frontend Developer", "Brightline", POST);
        assertTrue(user.contains("Project: ShopLens [React, Node]: price tracker"), user);
        assertTrue(user.contains("LINKS: LinkedIn: https://linkedin.com/in/asha, GitHub: https://github.com/asha"), user);
        assertFalse(user.contains("naukri"));
    }
}
