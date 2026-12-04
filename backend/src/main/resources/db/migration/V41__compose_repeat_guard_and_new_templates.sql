-- 1. Recognise a job post pasted again.
--
--    The owner cleared Compose, pasted the same post and the email went out a second time: the
--    "already contacted" note was computed in the browser from whatever History it had loaded
--    and never stopped Send. Each send now stores a fingerprint of the post it answered
--    (ComposeExtractor.fingerprint — SHA-256 of the wording with chat timestamps, view counts,
--    case and spacing removed), and the server refuses a repeat unless the user confirms it.
alter table sent_message add column if not exists post_hash varchar(64);
create index if not exists ix_sent_message_user_post on sent_message (user_id, post_hash);

-- 2. New recommended email and cover-letter templates (ComposeService.DEFAULT_EMAIL/COVER).
--
--    The owner asked for the saved templates to be replaced by short, professional ones. A
--    blank template means "use the recommended one", so clearing the saved text switches every
--    profile to the new defaults — and future improvements to the defaults reach it too. The
--    old text is kept in *_prev columns, so nothing anyone wrote is lost.
alter table profile add column if not exists email_template_prev text;
alter table profile add column if not exists cover_letter_template_prev text;
update profile
   set email_template_prev = email_template,
       cover_letter_template_prev = cover_letter_template,
       email_template = null,
       cover_letter_template = null
 where coalesce(email_template, '') <> '' or coalesce(cover_letter_template, '') <> '';
