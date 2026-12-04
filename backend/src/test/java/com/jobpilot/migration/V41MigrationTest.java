package com.jobpilot.migration;

import io.zonky.test.db.postgres.embedded.EmbeddedPostgres;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.Statement;

import static org.junit.jupiter.api.Assertions.*;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/**
 * V41 rewrites saved data (it clears every profile's templates so the new recommended ones take
 * effect), so it is run for real: every migration up to V40 on an empty Postgres, a profile
 * with templates of its own, then V41. Skips where no embedded Postgres binary exists for the
 * platform (only the Windows one is bundled) — a missing binary is not a broken migration.
 */
class V41MigrationTest {

    private static EmbeddedPostgres pg;
    private static String unavailable;

    @BeforeAll
    static void start() {
        try {
            pg = EmbeddedPostgres.builder().start();
        } catch (Exception | LinkageError e) {
            unavailable = "no embedded Postgres on this platform: " + e.getMessage();
        }
    }

    @AfterAll
    static void stop() throws Exception {
        if (pg != null) pg.close();
    }

    private static Flyway flyway(DataSource ds, String target) {
        return Flyway.configure().dataSource(ds).locations("classpath:db/migration").target(target).load();
    }

    @Test
    void savedTemplatesMoveToBackupColumnsAndSendsGetAPostHash() throws Exception {
        assumeTrue(unavailable == null, unavailable);
        DataSource ds = pg.getPostgresDatabase();
        flyway(ds, "40").migrate();
        try (Connection c = ds.getConnection(); Statement s = c.createStatement()) {
            s.execute("insert into profile (full_name, email, email_template, cover_letter_template) "
                    + "values ('With templates', 'a@x.io', 'Hi [Recruiter], my old email', 'Dear team, my old letter')");
            s.execute("insert into profile (full_name, email) values ('No templates', 'b@x.io')");
        }

        flyway(ds, "41").migrate();

        try (Connection c = ds.getConnection(); Statement s = c.createStatement()) {
            try (ResultSet r = s.executeQuery("select email_template, cover_letter_template, email_template_prev, "
                    + "cover_letter_template_prev from profile where full_name = 'With templates'")) {
                assertTrue(r.next());
                assertNull(r.getString(1), "the recommended email template takes effect");
                assertNull(r.getString(2), "the recommended cover letter takes effect");
                assertEquals("Hi [Recruiter], my old email", r.getString(3), "nothing the user wrote is lost");
                assertEquals("Dear team, my old letter", r.getString(4));
            }
            try (ResultSet r = s.executeQuery("select email_template, email_template_prev from profile where full_name = 'No templates'")) {
                assertTrue(r.next());
                assertNull(r.getString(1));
                assertNull(r.getString(2));
            }
            try (ResultSet r = s.executeQuery("select data_type, character_maximum_length from information_schema.columns "
                    + "where table_name = 'sent_message' and column_name = 'post_hash'")) {
                assertTrue(r.next(), "sent_message.post_hash exists");
                assertEquals(64, r.getInt(2));
            }
            try (ResultSet r = s.executeQuery("select 1 from pg_indexes where indexname = 'ix_sent_message_user_post'")) {
                assertTrue(r.next(), "the repeat lookup is indexed");
            }
        }
    }
}
