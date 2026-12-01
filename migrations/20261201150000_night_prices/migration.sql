-- Calendário de preços: um preço por noite e por casa (prioridade sobre feriados, épocas e preço base)
CREATE TABLE IF NOT EXISTS "NightPrice" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "date" TIMESTAMP(3) NOT NULL,
  "price" DOUBLE PRECISION NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "roomId" TEXT NOT NULL REFERENCES "Room"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "NightPrice_roomId_date_key" ON "NightPrice"("roomId", "date");
