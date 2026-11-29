-- Not in legacy (2026-11-29): subject URL slugs say whose subject it is, so equal names stay readable.
-- Platform subject:    <board> class <grade> <name>        → cbse-class-10-mathematics
-- Institution subject: <institution name> class <grade> <name> → demo-public-school-class-9-mathematics
-- A subject with no class leaves "class <grade>" out. Same rules as the app (catalogue.controller subjectStore).
CREATE OR REPLACE FUNCTION bodhira_subject_slug_src(p_school_id bigint, p_syllabus_id bigint, p_grade text, p_name text) RETURNS text AS $$
  SELECT concat_ws(' ',
    coalesce((SELECT s.name::text FROM schools s WHERE s.id = p_school_id), (SELECT y.board::text FROM syllabi y WHERE y.id = p_syllabus_id)),
    CASE WHEN coalesce(p_grade, '') <> '' THEN 'class ' || p_grade END,
    p_name)
$$ LANGUAGE sql STABLE
--> statement-breakpoint
CREATE OR REPLACE FUNCTION bodhira_subject_slug_trigger() RETURNS trigger AS $$
BEGIN
  IF coalesce(NEW.url_slug::text, '') <> '' THEN RETURN NEW; END IF;
  NEW.url_slug := bodhira_unique_slug('subjects', 'url_slug',
    bodhira_subject_slug_src(NEW.school_id, NEW.syllabus_id, NEW.grade::text, NEW.name::text), 'subject');
  RETURN NEW;
END
$$ LANGUAGE plpgsql
--> statement-breakpoint
DROP TRIGGER IF EXISTS subjects_slug_fill ON subjects
--> statement-breakpoint
CREATE TRIGGER subjects_slug_fill BEFORE INSERT ON subjects FOR EACH ROW EXECUTE FUNCTION bodhira_subject_slug_trigger()
--> statement-breakpoint
-- Re-slug every subject (oldest keeps the plain slug). Old subject links by slug stop resolving; ids still work.
UPDATE subjects SET url_slug = 'reslug-' || id
--> statement-breakpoint
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT id, bodhira_subject_slug_src(school_id, syllabus_id, grade::text, name::text) AS src FROM subjects ORDER BY id LOOP
    UPDATE subjects SET url_slug = bodhira_unique_slug('subjects', 'url_slug', r.src, 'subject') WHERE id = r.id;
  END LOOP;
END
$$
