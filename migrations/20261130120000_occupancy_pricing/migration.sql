-- Preço por número de pessoas, como no Booking: % sobre o preço da noite para 1, 2, 3… pessoas
ALTER TABLE "Room"
  ADD COLUMN IF NOT EXISTS "occupancyPct" DOUBLE PRECISION[] NOT NULL DEFAULT ARRAY[]::DOUBLE PRECISION[];
