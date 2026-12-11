const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const MINUTE_MS = 60000;

// Starter copy for the original lineup, whose published entries only contained times and titles.
const originalShows = new Map([
  ["First Light", "An easy wake-up set for the first coffee of the day."],
  ["Daylight Frequencies", "A steady morning soundtrack for settling into work or study."],
  ["The Midday Transmission", "A two-hour music break to take you through lunch."],
  ["Afternoon Frequency", "Music to keep you company through the afternoon stretch."],
  ["The Drive Home", "An end-of-shift soundtrack for the journey home."],
  ["Night Signals", "An evening session for the hours between the commute and the late shift."],
  ["The Midnight Transmission", "A set that starts late and carries you across midnight."],
  ["L8Nite", "The station’s small-hours session for night owls and late-shift listeners."],
  ["Dead Air Society", "Company for the quietest hours, right up to First Light."],
]);

export function showDescription(entry) {
  if (typeof entry.description === "string") return entry.description.trim();
  return originalShows.get(entry.title?.trim()) ?? "";
}

// Bundled artwork for shows without an uploaded picture.
const showArtwork = new Map([
  ['boot sequence', 'shows/boot-sequence.webp'],
  ['technification', 'shows/technification.webp'],
  ['nite mode', 'midnight-transmitter.jpg'],
  ['l8nite tx', 'station-cover.jpg'],
]);

export function showPictureSource(entry) {
  if (typeof entry.pictureId === 'string' && /^[a-f0-9]{64}$/.test(entry.pictureId)) {
    return new URL('../radio-artwork/shows/' + entry.pictureId + '.jpg', import.meta.url).href;
  }
  const bundled = showArtwork.get(entry.title?.trim().toLowerCase());
  return bundled ? new URL(bundled, import.meta.url).href : '';
}

function minuteOfDay(value) {
  if (typeof value !== "string" || !CLOCK_TIME.test(value)) return null;
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

function stationClock(timeZone) {
  const options = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  try {
    return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: timeZone || "UTC" });
  } catch {
    return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" });
  }
}

function containsTime(show, minute) {
  if (show.start < show.end) return show.start <= minute && minute < show.end;
  return minute >= show.start || minute < show.end;
}

export function mountSchedule(list, schedule, timeZone, caption, showChip, aboutZone) {
  const doc = list.ownerDocument;
  const shows = (Array.isArray(schedule) ? schedule : []).flatMap((entry) => {
    const title = typeof entry?.title === "string" ? entry.title.trim() : "";
    const start = minuteOfDay(entry?.start);
    const end = minuteOfDay(entry?.end);
    if (!title || start === null || end === null || start === end) return [];

    const row = doc.createElement("li");
    row.className = "schedule-row";
    const artwork = showPictureSource(entry);
    if (artwork) {
      const image = doc.createElement("img");
      image.className = "show-artwork";
      image.alt = "";
      image.width = image.height = 52;
      image.addEventListener('error', () => image.remove(), { once: true });
      image.src = artwork;
      row.append(image);
    }
    const name = doc.createElement("span");
    name.className = "schedule-name";
    name.textContent = title;
    const time = doc.createElement("span");
    time.className = "schedule-time";
    time.textContent = `${entry.start}–${entry.end}`;
    row.append(name, time);
    const description = showDescription(entry);
    if (description) {
      const subtitle = doc.createElement("span");
      subtitle.className = "schedule-description";
      subtitle.textContent = description;
      row.append(subtitle);
    }
    return [{ title, row, start, end }];
  });

  const clock = stationClock(timeZone);
  const zone = clock.resolvedOptions().timeZone;
  if (aboutZone) aboutZone.textContent = `Programme times are shown in ${zone}. `;
  caption.hidden = false;
  if (showChip) showChip.hidden = true;
  if (!shows.length) {
    const empty = doc.createElement("li");
    empty.className = "schedule-empty";
    empty.textContent = "No schedule published.";
    list.replaceChildren(empty);
  } else {
    list.replaceChildren(...shows.map(({ row }) => row));
  }
  const calendar = new Intl.DateTimeFormat("en-AU", { timeZone: zone, dateStyle: "full" });
  const showName = showChip?.querySelector("[data-show-name]");
  let lastMinute;

  return function refresh(timestamp) {
    const minuteKey = Math.floor(timestamp / MINUTE_MS);
    if (minuteKey === lastMinute) return;
    lastMinute = minuteKey;
    const parts = clock.formatToParts(timestamp);
    const hour = parts.find(({ type }) => type === "hour").value;
    const minute = parts.find(({ type }) => type === "minute").value;
    caption.textContent = `${calendar.format(timestamp)} · ${zone}`;
    caption.title = `Station time ${hour}:${minute} · ${zone.replaceAll("_", " ")}`;
    const now = Number(hour) * 60 + Number(minute);
    const current = shows.find((show) => containsTime(show, now));
    if (showChip) {
      showChip.hidden = !current;
      if (showName) showName.textContent = current?.title ?? "";
      else showChip.textContent = current ? "Scheduled · " + current.title : "";
    }
    for (const show of shows) {
      const active = show === current;
      show.row.toggleAttribute("data-active", active);
      if (active) show.row.setAttribute("aria-current", "true");
      else show.row.removeAttribute("aria-current");
    }
  };
}
