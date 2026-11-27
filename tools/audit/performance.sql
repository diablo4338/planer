\timing on
SET statement_timeout = '5s';

INSERT INTO users (id, google_sub, email, name)
VALUES ('00000000-0000-0000-0000-000000000001', 'synthetic-owner', 'owner@example.test', 'Owner'),
       ('00000000-0000-0000-0000-000000000002', 'synthetic-other', 'other@example.test', 'Other');

CREATE FUNCTION pg_temp.seed_tasks(total integer) RETURNS void LANGUAGE sql AS $$
    INSERT INTO tasks (id, parent_id, title, author_id, assignee_id, event_date, create_fingerprint)
    SELECT md5(i::text)::uuid,
           CASE WHEN i > 1 THEN md5((i - 1)::text)::uuid END,
           'Synthetic task ' || i,
           '00000000-0000-0000-0000-000000000001'::uuid,
           CASE WHEN i < total THEN '00000000-0000-0000-0000-000000000002'::uuid END,
           DATE '2026-11-01' + (i % 30),
           repeat('0', 64)
    FROM generate_series(1, total) AS i;
$$;

CREATE FUNCTION pg_temp.measure_tasks(total integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    line text;
BEGIN
    PERFORM pg_temp.seed_tasks(total);
    ANALYZE tasks;
    RAISE NOTICE 'Chain size %', total;
    FOR line IN EXPLAIN (ANALYZE, BUFFERS)
        WITH RECURSIVE ancestors AS (
            SELECT id, parent_id FROM tasks
            WHERE assignee_id = '00000000-0000-0000-0000-000000000001'
               OR (assignee_id IS NULL AND author_id = '00000000-0000-0000-0000-000000000001')
            UNION
            SELECT tasks.id, tasks.parent_id FROM tasks JOIN ancestors ON tasks.id = ancestors.parent_id
        )
        SELECT tasks.* FROM tasks JOIN ancestors USING (id) ORDER BY created_at, id
    LOOP
        RAISE NOTICE '%', line;
    END LOOP;
    FOR line IN EXPLAIN (ANALYZE, BUFFERS)
        SELECT * FROM tasks WHERE event_date >= DATE '2026-11-15' AND event_date < DATE '2026-11-16'
        ORDER BY event_date, event_time NULLS FIRST, title, id
    LOOP
        RAISE NOTICE '%', line;
    END LOOP;
END;
$$;

BEGIN;
SELECT pg_temp.measure_tasks(100);
ROLLBACK;
BEGIN;
SELECT pg_temp.measure_tasks(1000);
ROLLBACK;
BEGIN;
SELECT pg_temp.measure_tasks(10000);
ROLLBACK;
