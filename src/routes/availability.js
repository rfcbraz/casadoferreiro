// src/routes/availability.js
const express = require('express');
const prisma = require('../lib/prisma');
const { requireAuth } = require('../middleware/auth');
const { MINIMUM_STAY_NIGHTS, getPortugalToday, stayDatesError, closedNights } = require('../lib/reservationRules');
const { normalizeParty, validateParty, calculateQuote } = require('../lib/pricing');
const { loadPricing } = require('../lib/priceRules');
const { blockedConflictWhere } = require('../lib/blockedDates');
const { publicRoom } = require('../lib/publicRoom');
const { checkCribs } = require('../lib/cribs');
const router = express.Router();

// GET /api/availability?checkIn=YYYY-MM-DD&checkOut=YYYY-MM-DD
// Devolve quartos disponíveis para um período
router.get('/', async (req, res, next) => {
  try {
    const { checkIn, checkOut } = req.query;
    if (!checkIn || !checkOut) {
      return res.status(400).json({ error: 'checkIn e checkOut são obrigatórios.' });
    }

    const datesError = stayDatesError(checkIn, checkOut);
    if (datesError) return res.status(400).json({ error: datesError, minimumStayNights: MINIMUM_STAY_NIGHTS });

    const ciDate = new Date(`${checkIn}T00:00:00Z`);
    const coDate = new Date(`${checkOut}T00:00:00Z`);
    const nights = Math.round((coDate - ciDate) / (1000 * 60 * 60 * 24));

    // Quartos com reservas que se sobrepõem ao período pedido
    const bookedRoomIds = await prisma.reservation.findMany({
      where: {
        OR: [
          { status: { in: ['CONFIRMED', 'PAID'] } },
          { status: { in: ['AWAITING_PAYMENT', 'PENDING'] }, paymentExpiresAt: { gt: new Date() } },
        ],
        AND: [
          { checkIn: { lt: coDate } },
          { checkOut: { gt: ciDate } },
        ],
      },
      select: { roomId: true, checkIn: true, checkOut: true },
    });

    const bookedIds = bookedRoomIds.map(r => r.roomId);

    // Quartos com datas bloqueadas no período
    const blockedRoomIds = await prisma.blockedDate.findMany({
      where: blockedConflictWhere(ciDate, coDate),
      select: { roomId: true, date: true },
    });

    const blockedIds = blockedRoomIds.map(r => r.roomId);

    // Noites depois da última noite reservável de cada casa (preços ainda por definir)
    const limitedRooms = await prisma.room.findMany({
      where: { isActive: true, bookableUntil: { not: null } },
      select: { id: true, bookableUntil: true },
    });
    const closed = limitedRooms
      .map(room => ({ roomId: room.id, nights: closedNights(room, ciDate, coDate) }))
      .filter(entry => entry.nights.length);
    const unavailableIds = [...new Set([...bookedIds, ...blockedIds, ...closed.map(entry => entry.roomId)])];

    // Noites ocupadas de cada unidade dentro do período (só datas, sem motivos nem hóspedes),
    // para o site dizer em que dias a unidade não está livre
    const occupied = {};
    const addNight = (roomId, day) => { (occupied[roomId] ||= new Set()).add(day.toISOString().slice(0, 10)); };
    bookedRoomIds.forEach(r => {
      const from = r.checkIn > ciDate ? r.checkIn : ciDate;
      const to = r.checkOut < coDate ? r.checkOut : coDate;
      for (let d = new Date(from); d < to; d = new Date(d.getTime() + 86400000)) addNight(r.roomId, d);
    });
    blockedRoomIds.forEach(b => addNight(b.roomId, b.date));
    closed.forEach(entry => entry.nights.forEach(day => addNight(entry.roomId, new Date(`${day}T00:00:00Z`))));
    const occupiedNights = Object.fromEntries(Object.entries(occupied).map(([id, days]) => [id, [...days].sort()]));

    const rooms = await prisma.room.findMany({
      where: {
        isActive: true,
        id: { notIn: unavailableIds },
      },
      orderBy: { pricePerNight: 'asc' },
    });

    // Total com as idades indicadas; sem idades, usa a ocupação base de cada unidade
    const hasAgeGroups = ['adults', 'teens', 'children', 'infants'].some(key => req.query[key] !== undefined);
    // Casas livres mas sem lugar para o grupo pedido (o site mostra "Até N hóspedes")
    const tooManyGuests = hasAgeGroups
      ? rooms.filter(room => validateParty(room, normalizeParty(req.query))).map(room => ({ id: room.id, capacity: room.capacity }))
      : [];
    const fittingRooms = rooms.filter(room => !tooManyGuests.some(entry => entry.id === room.id));
    const availableRooms = await Promise.all(fittingRooms.map(async room => {
      const party = hasAgeGroups
        ? normalizeParty(req.query)
        : normalizeParty({ adults: room.baseOccupancy ?? room.capacity });
      const { rules, promotions } = await loadPricing(prisma, room.id, checkIn, checkOut);
      const quote = calculateQuote(room, rules, checkIn, checkOut, party, promotions);
      return { ...publicRoom(room), totalPrice: quote.total, quote };
    }));

    res.json({
      checkIn,
      checkOut,
      nights,
      minimumStayNights: MINIMUM_STAY_NIGHTS,
      availableRooms,
      occupiedNights,
      tooManyGuests,
    });
  } catch (err) { next(err); }
});

// GET /api/availability/cribs?checkIn=YYYY-MM-DD&checkOut=YYYY-MM-DD — berços livres em todas as noites
// (os berços são partilhados pelas duas casas)
router.get('/cribs', async (req, res, next) => {
  try {
    const { checkIn, checkOut } = req.query;
    const datesError = stayDatesError(checkIn, checkOut);
    if (datesError) return res.status(400).json({ error: datesError });
    const { total, available } = await checkCribs(prisma, checkIn, checkOut);
    res.json({ total, available });
  } catch (err) { next(err); }
});

// GET /api/availability/room/:roomId?year=2026&month=5 — datas ocupadas/bloqueadas de um mês
// GET /api/availability/room/:roomId?from=YYYY-MM-DD&to=YYYY-MM-DD — de um período (até 2 anos),
//   usado pelo calendário do site para saber todas as noites ocupadas de uma vez
const MAX_RANGE_DAYS = 731;
router.get('/room/:roomId', async (req, res, next) => {
  try {
    const { roomId } = req.params;
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    let startOfMonth, endOfMonth, year, month;
    if (req.query.from || req.query.to) {
      const { from, to } = req.query;
      if (!datePattern.test(from || '') || !datePattern.test(to || '') || from > to) {
        return res.status(400).json({ error: 'Período inválido.' });
      }
      startOfMonth = new Date(`${from}T00:00:00Z`);
      endOfMonth = new Date(`${to}T23:59:59Z`);
      if ((endOfMonth - startOfMonth) / 86400000 > MAX_RANGE_DAYS) {
        return res.status(400).json({ error: 'O período não pode ter mais de 2 anos.' });
      }
    } else {
      year = parseInt(req.query.year || new Date().getFullYear());
      month = parseInt(req.query.month || new Date().getMonth() + 1);
      startOfMonth = new Date(Date.UTC(year, month - 1, 1));
      endOfMonth = new Date(Date.UTC(year, month, 0, 23, 59, 59));
    }

    const reservations = await prisma.reservation.findMany({
      where: {
        roomId,
        OR: [
          { status: { in: ['CONFIRMED', 'PAID'] } },
          { status: { in: ['AWAITING_PAYMENT', 'PENDING'] }, paymentExpiresAt: { gt: new Date() } },
        ],
        AND: [
          { checkIn: { lt: endOfMonth } },
          { checkOut: { gt: startOfMonth } },
        ],
      },
      select: { checkIn: true, checkOut: true },
    });

    // Sem o motivo: este pedido é público e o motivo de um bloqueio pode identificar alguém
    const blocked = await prisma.blockedDate.findMany({
      where: { roomId, date: { gte: startOfMonth, lte: endOfMonth } },
      select: { date: true, source: true },
    });

    // Expandir reservas em noites individuais (dentro do período pedido)
    const occupiedDates = new Set();
    reservations.forEach(r => {
      const cur = new Date(r.checkIn);
      while (cur < r.checkOut) {
        if (cur >= startOfMonth && cur <= endOfMonth) occupiedDates.add(cur.toISOString().split('T')[0]);
        cur.setUTCDate(cur.getUTCDate() + 1);
      }
    });

    res.json({
      roomId,
      year,
      month,
      occupiedDates: [...occupiedDates].sort(),
      blockedDates: blocked.map(b => ({
        date: b.date.toISOString().split('T')[0],
        source: b.source, // MANUAL fecha o dia inteiro; BOOKING_COM/AIRBNB só a noite
      })),
    });
  } catch (err) { next(err); }
});

// POST /api/availability/block — bloquear datas (admin)
router.post('/block', requireAuth, async (req, res, next) => {
  try {
    const { roomId, dates, reason } = req.body;
    if (!roomId || !dates || !Array.isArray(dates) || dates.length === 0) {
      return res.status(400).json({ error: 'roomId e dates[] são obrigatórios.' });
    }
    if (dates.length > 731 || dates.some(d => !/^\d{4}-\d{2}-\d{2}$/.test(String(d)))) {
      return res.status(400).json({ error: 'Datas inválidas.' });
    }
    // Só se bloqueiam datas de hoje em diante (hora de Portugal)
    const today = getPortugalToday();
    if (dates.some(d => d < today)) {
      return res.status(400).json({ error: 'Não é possível bloquear datas passadas.' });
    }

    const created = await Promise.all(
      dates.map(d =>
        prisma.blockedDate.upsert({
          where: { roomId_date: { roomId, date: new Date(d) } },
          update: { reason },
          create: { roomId, date: new Date(d), reason },
        })
      )
    );

    res.status(201).json({ message: `${created.length} data(s) bloqueada(s).`, dates: created });
  } catch (err) { next(err); }
});

// DELETE /api/availability/block — desbloquear datas (admin)
router.delete('/block', requireAuth, async (req, res, next) => {
  try {
    const { roomId, dates } = req.body || {};
    if (!roomId || !Array.isArray(dates) || dates.length === 0 || dates.length > 731
      || dates.some(d => !/^\d{4}-\d{2}-\d{2}$/.test(String(d)))) {
      return res.status(400).json({ error: 'roomId e dates[] (AAAA-MM-DD) são obrigatórios.' });
    }
    await prisma.blockedDate.deleteMany({
      where: {
        roomId,
        date: { in: dates.map(d => new Date(d)) },
      },
    });
    res.json({ message: 'Datas desbloqueadas.' });
  } catch (err) { next(err); }
});

module.exports = router;
