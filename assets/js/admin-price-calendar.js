// Casa do Ferreiro — painel: calendário de preços (um preço por noite e por casa)
// O dono escreve o preço do Booking para 2 adultos; o painel guarda o preço do site para a ocupação base
// (Booking × (1 − desconto) convertido com a % de 2 pessoas da tabela por número de pessoas).
// Usa de admin.js: API, adminToken, adminRooms, showToast, adminMoney, shiftDateString, getPortugalDateString.

const PRICE_CAL_RANGE_DAYS = 730;
const PRICE_CAL_MONTHS = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const PRICE_SOURCE_LABELS = { NIGHT: 'Calendário', HOLIDAY: 'Feriado', SEASON: 'Época', BASE: 'Preço base' };
const PRICE_IMPORTED_LABELS = { BOOKING_COM: 'Booking.com', AIRBNB: 'Airbnb' };

let priceCalRoomId = null;
let priceCalYear = Number(getPortugalDateString().slice(0, 4));
let priceCalMonth = Number(getPortugalDateString().slice(5, 7)) - 1;
let priceCalNights = new Map();       // data → { price, source, ruleName } (ocupação base)
let priceCalOccupied = new Map();     // data → 'Website' / 'Booking.com' / 'Airbnb' / 'Bloqueado'
let priceCalRanges = [];              // [{ start, end }] inclusive
let priceCalRangeStart = null;
let priceCalDrag = null;
let priceCalSuppressClick = false;
let bookingDiscountPct = 10;

function priceCalRoom() {
  return adminRooms.find(room => room.id === priceCalRoomId) || null;
}

// % sobre o preço da noite para um número de pessoas (igual ao servidor, ver src/lib/pricing.js)
function priceCalPctFor(room, guests) {
  const table = Array.isArray(room?.occupancyPct) ? room.occupancyPct : [];
  if (table.length) {
    const position = Math.min(Math.max(guests, 1), table.length) - 1;
    const lower = Math.floor(position);
    const upper = Math.min(lower + 1, table.length - 1);
    return table[lower] + (table[upper] - table[lower]) * (position - lower);
  }
  const missing = (room?.baseOccupancy ?? room?.capacity ?? 0) - guests;
  return missing > 0 ? -Math.min(100, missing * (room?.fewerGuestDiscountPct || 0)) : 0;
}

const round2 = value => Math.round(value * 100) / 100;
const twoAdultsFactor = room => 1 + priceCalPctFor(room, 2) / 100;
// preço da ocupação base ↔ preço para 2 adultos no site ↔ preço do Booking para 2 adultos
const siteTwoFromBase = (room, base) => round2(base * twoAdultsFactor(room));
const baseFromSiteTwo = (room, siteTwo) => round2(siteTwo / twoAdultsFactor(room));
const siteTwoFromBooking = booking => round2(booking * (1 - bookingDiscountPct / 100));
const bookingFromSiteTwo = siteTwo => round2(siteTwo / (1 - bookingDiscountPct / 100));

function formatPriceCell(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace('.', ',');
}

async function loadPriceCalendar(roomId) {
  priceCalRoomId = roomId || null;
  priceCalRanges = []; priceCalRangeStart = null; priceCalDrag = null;
  priceCalNights = new Map(); priceCalOccupied = new Map();
  const area = document.getElementById('price-cal-card');
  if (area) area.hidden = !priceCalRoomId;
  if (!priceCalRoomId) return;
  renderPriceCalendar();
  const from = getPortugalDateString();
  const to = shiftDateString(from, PRICE_CAL_RANGE_DAYS);
  const headers = { Authorization: `Bearer ${adminToken}` };
  try {
    const [pricesRes, availabilityRes] = await Promise.all([
      fetch(`${API}/rooms/${priceCalRoomId}/night-prices?from=${from}&to=${to}`, { headers }),
      fetch(`${API}/availability/room/${priceCalRoomId}?from=${from}&to=${to}`, { headers }),
    ]);
    const prices = await pricesRes.json();
    const availability = await availabilityRes.json();
    if (!pricesRes.ok) throw new Error(prices.error);
    if (roomId !== priceCalRoomId) return; // entretanto escolheu-se outra casa
    bookingDiscountPct = prices.bookingDiscountPct;
    document.getElementById('price-cal-discount').value = bookingDiscountPct;
    priceCalNights = new Map(prices.nights.map(night => [night.date, night]));
    if (availabilityRes.ok) {
      (availability.occupiedDates || []).forEach(date => priceCalOccupied.set(date, 'Website'));
      (availability.blockedDates || []).forEach(block => {
        if (!priceCalOccupied.has(block.date)) priceCalOccupied.set(block.date, PRICE_IMPORTED_LABELS[block.source] || 'Bloqueado');
      });
    }
  } catch (err) {
    console.error('Erro ao carregar o calendário de preços:', err);
    showToast('Não foi possível carregar o calendário de preços.');
  }
  renderPriceCalendar();
}

function changePriceCalMonth(dir) {
  priceCalMonth += dir;
  if (priceCalMonth > 11) { priceCalMonth = 0; priceCalYear++; }
  if (priceCalMonth < 0) { priceCalMonth = 11; priceCalYear--; }
  renderPriceCalendar();
}

function priceCalRangeDates(range) {
  const dates = [];
  for (let date = range.start; date <= range.end; date = shiftDateString(date, 1)) dates.push(date);
  return dates;
}

function priceCalSelectedDates() {
  const dates = new Set();
  priceCalRanges.forEach(range => priceCalRangeDates(range).forEach(date => dates.add(date)));
  return [...dates].sort();
}

function addPriceCalRange(a, b) {
  const [start, end] = [a, b].sort();
  priceCalRanges = priceCalRanges.filter(range => range.end < start || range.start > end);
  priceCalRanges.push({ start, end });
  priceCalRanges.sort((x, y) => (x.start < y.start ? -1 : 1));
}

// 1.º clique seleciona logo a noite; um 2.º clique noutra noite estende até lá;
// Ctrl+clique junta noites soltas; clicar numa noite já selecionada retira o seu intervalo
function clickPriceCalDate(date, separate = false) {
  const existing = priceCalRanges.findIndex(range => range.start <= date && date <= range.end);
  if (priceCalRangeStart && !separate && date !== priceCalRangeStart) {
    priceCalRanges = priceCalRanges.filter(range => !(range.start === priceCalRangeStart && range.end === priceCalRangeStart));
    addPriceCalRange(priceCalRangeStart, date);
    priceCalRangeStart = null;
  } else if (existing !== -1) {
    priceCalRanges.splice(existing, 1);
    priceCalRangeStart = null;
  } else {
    addPriceCalRange(date, date);
    priceCalRangeStart = date;
  }
  renderPriceCalendar();
}

function clearPriceCalSelection() {
  priceCalRanges = []; priceCalRangeStart = null;
  renderPriceCalendar();
}

// Seleciona todos os dias da semana indicados (0 = domingo … 6 = sábado) do mês visível
function selectPriceCalWeekdays(weekdays) {
  const today = getPortugalDateString();
  const days = new Date(priceCalYear, priceCalMonth + 1, 0).getDate();
  for (let d = 1; d <= days; d++) {
    const date = `${priceCalYear}-${String(priceCalMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (date >= today && weekdays.includes(new Date(`${date}T00:00:00Z`).getUTCDay())) addPriceCalRange(date, date);
  }
  priceCalRangeStart = null;
  renderPriceCalendar();
}

function renderPriceCalendar() {
  const grid = document.getElementById('price-cal-grid');
  const title = document.getElementById('price-cal-title');
  const room = priceCalRoom();
  if (!grid || !title || !room) return;
  title.textContent = `${PRICE_CAL_MONTHS[priceCalMonth]} ${priceCalYear}`;
  grid.innerHTML = '';
  const today = getPortugalDateString();
  const lastBookable = room.bookableUntil ? room.bookableUntil.slice(0, 10) : null;
  const preview = priceCalDrag ? [priceCalDrag.start, priceCalDrag.end].sort() : null;

  const first = new Date(priceCalYear, priceCalMonth, 1).getDay();
  const days = new Date(priceCalYear, priceCalMonth + 1, 0).getDate();
  for (let i = 0; i < first; i++) grid.appendChild(document.createElement('div'));

  for (let d = 1; d <= days; d++) {
    const date = `${priceCalYear}-${String(priceCalMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const night = priceCalNights.get(date);
    const el = document.createElement('div');
    el.className = 'price-cal-day';
    const isPast = date < today;
    const closed = lastBookable && date > lastBookable;
    const occupied = priceCalOccupied.get(date);
    const siteTwo = night ? siteTwoFromBase(room, night.price) : null;
    el.innerHTML = `<span class="price-cal-num">${d}</span>${occupied ? `<span class="price-cal-dot" data-kind="${occupied}"></span>` : ''}`
      + (siteTwo != null && !isPast ? `<span class="price-cal-price">${formatPriceCell(siteTwo)}</span>` : '');
    if (isPast) el.classList.add('past');
    else {
      el.classList.add(night?.source === 'NIGHT' ? 'set' : 'fallback');
      if (closed) el.classList.add('closed');
      const selected = priceCalRanges.some(range => range.start <= date && date <= range.end)
        || date === priceCalRangeStart || (preview && preview[0] <= date && date <= preview[1]);
      if (selected) el.classList.add('selected');
      if (date === priceCalRangeStart) el.classList.add('range-start');
      el.dataset.date = date;
      el.title = [
        night ? `Site, 2 adultos: ${adminMoney(siteTwo)}` : '',
        night ? `Site, ${room.baseOccupancy ?? room.capacity} pessoas: ${adminMoney(night.price)}` : '',
        night ? `Booking, 2 adultos (equivalente): ${adminMoney(bookingFromSiteTwo(siteTwo))}` : '',
        night ? `Origem: ${PRICE_SOURCE_LABELS[night.source]}${night.ruleName ? ` «${night.ruleName}»` : ''}` : '',
        occupied ? `Ocupado: ${occupied}` : '',
        closed ? 'Fora das reservas abertas no site' : '',
      ].filter(Boolean).join('\n');
      el.addEventListener('click', e => { if (!priceCalSuppressClick) clickPriceCalDate(date, e.ctrlKey || e.metaKey); });
    }
    grid.appendChild(el);
  }
  renderPriceCalSelection();
}

function renderPriceCalSelection() {
  const el = document.getElementById('price-cal-selection');
  if (!el) return;
  const dates = priceCalSelectedDates();
  if (!dates.length) {
    el.textContent = 'Nenhuma noite selecionada. Clica numa noite; clica noutra para selecionar o intervalo entre as duas (ou arrasta). Ctrl+clique junta noites soltas.';
    return;
  }
  const room = priceCalRoom();
  const prices = dates.map(date => priceCalNights.get(date)).filter(Boolean).map(night => siteTwoFromBase(room, night.price));
  const range = prices.length ? [Math.min(...prices), Math.max(...prices)] : null;
  el.innerHTML = `<strong>${dates.length}</strong> noite(s) em ${priceCalRanges.length} intervalo(s)`
    + (range ? ` · agora ${range[0] === range[1] ? adminMoney(range[0]) : `${adminMoney(range[0])} a ${adminMoney(range[1])}`} (site, 2 adultos)` : '')
    + (priceCalRangeStart ? '<br><em>Clica noutra noite para estender a seleção até lá, ou aplica já o preço.</em>' : '');
}

// Os dois campos de preço acompanham-se: Booking (2 adultos) ↔ site (2 adultos)
function syncPriceCalInputs(changed) {
  const booking = document.getElementById('price-cal-booking');
  const site = document.getElementById('price-cal-site');
  const preview = document.getElementById('price-cal-preview');
  const room = priceCalRoom();
  if (changed === 'booking') site.value = booking.value ? siteTwoFromBooking(Number(booking.value)).toFixed(2) : '';
  else booking.value = site.value ? bookingFromSiteTwo(Number(site.value)).toFixed(2) : '';
  const siteTwo = Number(site.value);
  preview.textContent = siteTwo > 0 && room
    ? `Guarda-se ${adminMoney(baseFromSiteTwo(room, siteTwo))} para ${room.baseOccupancy ?? room.capacity} pessoas; com a tabela por pessoas, 2 adultos pagam ${adminMoney(siteTwo)}.`
    : '';
}

async function savePriceCalNights(clear = false) {
  const room = priceCalRoom();
  const dates = priceCalSelectedDates();
  if (!room || !dates.length) { showToast('Seleciona primeiro as noites no calendário.'); return; }
  const siteTwo = Number(document.getElementById('price-cal-site').value);
  if (!clear && !(siteTwo > 0)) { showToast('Indica o preço do Booking ou do site para 2 adultos.'); return; }
  if (clear && !confirm(`Remover o preço do calendário de ${dates.length} noite(s)? Passam a usar a época ou o preço base.`)) return;
  try {
    const res = await fetch(`${API}/rooms/${room.id}/night-prices`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ dates, price: clear ? null : baseFromSiteTwo(room, siteTwo) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { showToast(data.error || 'Erro ao guardar.'); return; }
    showToast(clear ? `✓ Preço removido de ${dates.length} noite(s).` : `✓ ${dates.length} noite(s) a ${adminMoney(siteTwo)} (2 adultos).`);
    priceCalRanges = []; priceCalRangeStart = null;
    await loadPriceCalendar(room.id);
  } catch (err) { showToast('Erro de ligação.'); }
}

async function saveBookingDiscount() {
  const pct = Number(document.getElementById('price-cal-discount').value);
  try {
    const res = await fetch(`${API}/rooms/booking-discount`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ pct }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { showToast(data.error || 'Erro ao guardar.'); return; }
    bookingDiscountPct = data.pct;
    syncPriceCalInputs('booking');
    renderPriceCalendar();
    showToast(`✓ Desconto face ao Booking: ${data.pct}%. Aplica-se aos preços que gravares a partir de agora.`);
  } catch (err) { showToast('Erro de ligação.'); }
}

// Arrastar entre noites cria um intervalo
document.getElementById('price-cal-grid')?.addEventListener('pointerdown', e => {
  if (e.pointerType === 'touch' || e.button !== 0) return;
  const date = e.target.closest?.('#price-cal-grid [data-date]')?.dataset.date;
  if (date) priceCalDrag = { start: date, end: date, moved: false };
});
document.getElementById('price-cal-grid')?.addEventListener('pointerover', e => {
  if (!priceCalDrag) return;
  const date = e.target.closest?.('#price-cal-grid [data-date]')?.dataset.date;
  if (!date || date === priceCalDrag.end) return;
  priceCalDrag.end = date; priceCalDrag.moved = true;
  renderPriceCalendar();
});
document.addEventListener('pointerup', () => {
  if (!priceCalDrag) return;
  const { start, end, moved } = priceCalDrag;
  priceCalDrag = null;
  if (start === end) { if (moved) renderPriceCalendar(); return; }
  priceCalRangeStart = null;
  addPriceCalRange(start, end);
  priceCalSuppressClick = true;
  setTimeout(() => { priceCalSuppressClick = false; }, 0);
  renderPriceCalendar();
});
