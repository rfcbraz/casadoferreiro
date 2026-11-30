-- Última noite que se pode reservar no site em cada casa (depois dela os preços ainda não estão definidos)
ALTER TABLE "Room" ADD COLUMN IF NOT EXISTS "bookableUntil" TIMESTAMP(3);
