-- Database-level guarantee against double booking: no two active bookings for
-- the same staff member may overlap (including the service buffer), even when
-- requests race. Violations raise SQLSTATE 23P01 (exclusion_violation).
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_no_overlap"
  EXCLUDE USING gist ("staff_id" WITH =, tstzrange("starts_at", "blocked_until", '[)') WITH &&)
  WHERE ("status" IN ('confirmed', 'completed', 'no_show'));
