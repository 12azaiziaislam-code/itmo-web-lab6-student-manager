package ru.itmo.studentmanager.repository;

import org.jooq.DSLContext;
import org.springframework.stereotype.Repository;

import java.util.List;

import static org.jooq.impl.DSL.field;
import static org.jooq.impl.DSL.table;

@Repository
public class OutboxRepository {

    private final DSLContext dsl;

    public OutboxRepository(DSLContext dsl) {
        this.dsl = dsl;
    }

    public record OutboxEvent(String id, String payload) {}

    public void saveEvent(String id, String payload) {
        dsl.insertInto(table("outbox_events"))
           .columns(field("id"), field("payload"))
           .values(id, payload)
           .execute();
    }

    public List<OutboxEvent> getPendingEvents() {
        return dsl.select(field("id", String.class), field("payload", String.class))
                  .from(table("outbox_events"))
                  .orderBy(field("created_at").asc())
                  .limit(50)
                  .fetch(r -> new OutboxEvent(r.get(0, String.class), r.get(1, String.class)));
    }

    public void deleteEvent(String id) {
        dsl.deleteFrom(table("outbox_events"))
           .where(field("id").eq(id))
           .execute();
    }
}