package com.jobpilot.service.mail;

import com.jobpilot.domain.SentMessage;

import java.time.Instant;

/**
 * Compose was about to email an address — or answer a post — that it already emailed. Sent as
 * HTTP 409 with {@code code: REPEAT_SEND}, so the page can show what went out before and ask
 * "send again?" instead of a bare error. The user confirming sends it ({@code allowRepeat}).
 */
public class RepeatSendException extends IllegalStateException {

    public static final String CODE = "REPEAT_SEND";

    private static final java.time.format.DateTimeFormatter DAY =
            java.time.format.DateTimeFormatter.ofPattern("d MMM yyyy", java.util.Locale.ENGLISH).withZone(java.time.ZoneOffset.UTC);

    private final String recipient;
    private final String company;
    private final Instant sentAt;

    public RepeatSendException(SentMessage earlier) {
        super("You already emailed " + earlier.getRecipient()
                + (earlier.getCompany() == null ? "" : " (" + earlier.getCompany() + ")")
                + (earlier.getCreatedAt() == null ? "" : " on " + DAY.format(earlier.getCreatedAt())) + " — this would send the same application twice. "
                + "Nothing was sent. Choose \"Send again anyway\" in Compose if you mean to follow up.");
        this.recipient = earlier.getRecipient();
        this.company = earlier.getCompany();
        this.sentAt = earlier.getCreatedAt();
    }

    public String recipient() { return recipient; }
    public String company() { return company; }
    public Instant sentAt() { return sentAt; }
}
