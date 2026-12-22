-- not in legacy (2026-12-22, owner): the platform offers only the Andhra Pradesh and Telangana State Boards.
--
-- 1. A syllabus of any other board that is in use (library subjects, institutions, students or live classes)
--    moves to the Telangana State Board, keeping everything attached to it. Where several land on the same
--    class, year and term (or a Telangana syllabus already exists there), they merge into one: the existing
--    Telangana syllabus, else the one with the most subjects.
-- 2. Syllabi of other boards that nothing uses are deleted.
-- 3. Every board except STATE_AP and STATE_TS is deleted.
-- demo_requests.board and student_enquiries.board are what people typed in forms: left as they are.
-- Safe to run twice: the second run finds nothing to move.

CREATE TEMP TABLE syl_move AS
SELECT s.id, s.grade, s.academic_year, s.term,
       (SELECT count(*) FROM subjects x WHERE x.syllabus_id = s.id) AS subjects_n,
       (SELECT count(*) FROM school_syllabus x WHERE x.syllabus_id = s.id) AS schools_n,
       (EXISTS (SELECT 1 FROM subjects x WHERE x.syllabus_id = s.id)
        OR EXISTS (SELECT 1 FROM school_syllabus x WHERE x.syllabus_id = s.id)
        OR EXISTS (SELECT 1 FROM users x WHERE x.syllabus_id = s.id)
        OR EXISTS (SELECT 1 FROM live_classes x WHERE x.syllabus_id = s.id)) AS used
  FROM syllabi s
 WHERE s.board NOT IN ('STATE_AP', 'STATE_TS');
--> statement-breakpoint
CREATE TEMP TABLE syl_map AS
SELECT m.id AS old_id,
       COALESCE(
         (SELECT t.id FROM syllabi t
           WHERE t.board = 'STATE_TS' AND t.grade = m.grade
             AND t.academic_year IS NOT DISTINCT FROM m.academic_year
             AND t.term IS NOT DISTINCT FROM m.term
           ORDER BY t.id LIMIT 1),
         (SELECT k.id FROM syl_move k
           WHERE k.used AND k.grade = m.grade
             AND k.academic_year IS NOT DISTINCT FROM m.academic_year
             AND k.term IS NOT DISTINCT FROM m.term
           ORDER BY k.subjects_n DESC, k.schools_n DESC, k.id LIMIT 1)
       ) AS keep_id
  FROM syl_move m
 WHERE m.used;
--> statement-breakpoint
-- Merge: everything attached to a merged syllabus moves to the one kept.
UPDATE subjects x SET syllabus_id = m.keep_id
  FROM syl_map m WHERE x.syllabus_id = m.old_id AND m.old_id <> m.keep_id;
--> statement-breakpoint
UPDATE users x SET syllabus_id = m.keep_id
  FROM syl_map m WHERE x.syllabus_id = m.old_id AND m.old_id <> m.keep_id;
--> statement-breakpoint
UPDATE live_classes x SET syllabus_id = m.keep_id
  FROM syl_map m WHERE x.syllabus_id = m.old_id AND m.old_id <> m.keep_id;
--> statement-breakpoint
INSERT INTO school_syllabus (school_id, syllabus_id, created_at, updated_at)
SELECT x.school_id, m.keep_id, now(), now()
  FROM school_syllabus x JOIN syl_map m ON x.syllabus_id = m.old_id AND m.old_id <> m.keep_id
ON CONFLICT (school_id, syllabus_id) DO NOTHING;
--> statement-breakpoint
-- Merged-away and unused syllabi (their school_syllabus rows go with them: ON DELETE CASCADE).
DELETE FROM syllabi
 WHERE id IN (SELECT id FROM syl_move)
   AND id NOT IN (SELECT keep_id FROM syl_map);
--> statement-breakpoint
-- The ones kept become Telangana State Board syllabi, named and addressed like new ones from the admin.
UPDATE syllabi s
   SET board = 'STATE_TS',
       name = concat_ws(' · ', 'Telangana State Board', 'Class ' || s.grade, s.academic_year, s.term),
       slug = 'state-ts-grade-' || s.grade
              || COALESCE('-' || lower(s.academic_year), '')
              || COALESCE('-' || trim(BOTH '-' FROM regexp_replace(lower(s.term), '[^a-z0-9]+', '-', 'g')), '')
              || CASE WHEN EXISTS (
                   SELECT 1 FROM syllabi o
                    WHERE o.id <> s.id
                      AND o.slug = 'state-ts-grade-' || s.grade
                                   || COALESCE('-' || lower(s.academic_year), '')
                                   || COALESCE('-' || trim(BOTH '-' FROM regexp_replace(lower(s.term), '[^a-z0-9]+', '-', 'g')), '')
                 ) THEN '-' || s.id ELSE '' END,
       updated_at = now()
 WHERE s.board NOT IN ('STATE_AP', 'STATE_TS');
--> statement-breakpoint
DELETE FROM boards WHERE code NOT IN ('STATE_AP', 'STATE_TS');
--> statement-breakpoint
UPDATE boards SET is_active = true, sort_order = CASE code WHEN 'STATE_AP' THEN 1 ELSE 2 END, updated_at = now()
 WHERE code IN ('STATE_AP', 'STATE_TS');
--> statement-breakpoint
DROP TABLE syl_map;
--> statement-breakpoint
DROP TABLE syl_move;
