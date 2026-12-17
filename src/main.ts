import { device } from "@shared/device";
import {
  cancelRequests,
  formatEnd,
  formatRemaining,
  MAX_SLOTS,
  modelName,
  nextPoll,
  readPrinter,
  type PrinterStatus,
  type Slot,
} from "@shared/moonraker";
import { generateXpm2 } from "@busy-app/busy-lib";
import manifest from "./appmeta/manifest.json";

/** The name the app draws under. */
const APP = manifest.id;

type Elements = Parameters<typeof device.DisplayDraw>[0]["elements"];

interface Printer {
  /** Base URL, e.g. "http://192.168.1.104". */
  base: string;
  /** Name from the settings, or "" to use the hostname Moonraker reports. */
  name: string;
  status: PrinterStatus;
  /** Last state other than "offline": a short network loss must not hide the end of a print. */
  known: PrinterStatus["state"];
  /** False until the first answer (or failure): shown as "..." rather than "OFF". */
  polled: boolean;
  /** Date.now() of the next request. */
  dueAt: number;
}

type AlertMode = "off" | "led" | "led_sound";

interface Settings {
  printers: { base: string; name: string }[];
  cycleMs: number;
  pollMs: number;
  alert: AlertMode;
  alertMs: number;
}

const DEFAULTS: Settings = {
  printers: [],
  cycleMs: 8000,
  pollMs: 10_000,
  alert: "led_sound",
  alertMs: 2 * 60_000,
};

/** Each request to the bar gives up after this long. */
const BAR_TIMEOUT_MS = 10_000;
/** Cheap local check: rotate printers, fire alerts, send a frame when what is shown changed. */
const TICK_MS = 1000;
/** The status LEDs blink 3 times per request; ask again this often while an alert is on. */
const ALERT_REPEAT_MS = 5000;
const ALERT_SOUND = { stock_path: "shared/calendar_reminder_ends.snd" };

const WHITE = "#FFFFFFFF";
const GREY = "#A0A0A0FF";
const DARK = "#202020FF";
const BLACK = "#000000FF";
const GREEN = "#30D050FF";
const AMBER = "#FFA000FF";
const RED = "#FF3030FF";
const BLUE = "#40A0FFFF";

const report = (err: unknown) =>
  console.error(`${APP}: ${err instanceof Error ? err.message : String(err)}`);

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? Math.round(value) : NaN;
  return n >= min && n <= max ? n : fallback;
}

function group(values: Record<string, unknown>, name: string): Record<string, unknown> {
  const g = values[name];
  return typeof g === "object" && g !== null ? (g as Record<string, unknown>) : {};
}

/** "192.168.1.104", "printer.local:7125" or "http://..." → "http://host[:port]", or "" if empty. */
function baseUrl(host: unknown): string {
  if (typeof host !== "string") return "";
  const h = host.trim().replace(/\/+$/, "");
  if (!h) return "";
  return /^https?:\/\//.test(h) ? h : `http://${h}`;
}

async function loadSettings(): Promise<Settings> {
  try {
    const { values } = await device.AppsSettingsGet({ app_id: APP });
    const p = group(values, "printers");
    const d = group(values, "display");
    const n = group(values, "notify");
    const printers: Settings["printers"] = [];
    for (const i of [1, 2, 3]) {
      const base = baseUrl(p[`host${i}`]);
      const name = typeof p[`name${i}`] === "string" ? (p[`name${i}`] as string).trim() : "";
      if (base) printers.push({ base, name });
    }
    const alert = n.mode === "off" || n.mode === "led" || n.mode === "led_sound" ? n.mode : DEFAULTS.alert;
    return {
      printers,
      cycleMs: clampInt(d.cycle, 3, 120, DEFAULTS.cycleMs / 1000) * 1000,
      pollMs: clampInt(d.poll, 5, 120, DEFAULTS.pollMs / 1000) * 1000,
      alert,
      alertMs: clampInt(n.duration, 1, 30, DEFAULTS.alertMs / 60_000) * 60_000,
    };
  } catch (err) {
    report(err);
    return DEFAULTS;
  }
}

/** What one screen shows: a title on top and a progress bar with text in it at the bottom. */
interface View {
  /** Bold, top left; scrolls when too long. */
  title: string;
  titleColor: string;
  /** Part of the bar filled, 0..1, and its horizontal gradient [left, right]. */
  fill: number;
  colors: readonly [string, string, string];
  /** Tiny texts in the bar, vertically centered. `center` is centered on the screen, `left` and `right` against the edges. */
  left: string;
  leftColor: string;
  center: string;
  centerColor: string;
  right: string;
  /** 5×4 icon left of `right`. */
  icon?: "hourglass" | "clock";
  /** The printer page: spools instead of title and bar. */
  printer?: PrinterView;
}

/** Page 3: the filament slots, the one in use blinking, and a number on the right. */
interface PrinterView {
  slots: Slot[];
  active?: number;
  /** Bold, right: current layer, or nozzle temperature. */
  big: string;
  /** Tiny, under it: "/total" layers, or "noz". */
  small: string;
  /** Bed and room temperatures in °C, without unit, bottom left after an icon ("" when unknown). */
  bed: string;
  room: string;
}

type Page = "status" | "model" | "printer";

const W = 72;
/**
 * The bar: rows BAR_Y..15, 6 px, 1 px of black under the title. The title is anchored by its bottom at
 * TITLE_BOTTOM: the bold font is 9 px tall with its descenders, so it takes rows 0-8.
 * (Anchored at the top, it starts at row 2, and a text with a width 1 px lower still.)
 */
const BAR_Y = 10;
const TITLE_BOTTOM = 9;
/** Tiny glyphs are drawn 1 px below y and are 4 px tall: y = 10 puts them on rows 11-14. */
const BAR_TEXT_Y = 10;
/**
 * Icons in the bar, 5×4 like the text (the firmware's are 5×5), drawn as bitmaps on the same rows.
 * '#' lit, '.' transparent.
 */
const ICONS = {
  hourglass: ["#####", ".###.", ".#.#.", "#####"],
  clock: [".###.", "#.#.#", "#..##", ".###."],
} as const;
const ICON_W = 5;
const ICON_Y = BAR_TEXT_Y + 1;
/**
 * Space between an icon and its text, as computed from tinyWidth; the pixels seen are 1 less (the right text
 * is 1 px narrower than computed, and the finish time's ":" 1 px more). Seen: 3 px after the hourglass,
 * 2 px after the clock.
 */
const ICON_GAP = { hourglass: 4, clock: 2 } as const;
const ICON_COLOR = "#A0A0A0";
/** Tiny font: 4 px per character, the last one without its spacing. */
const tinyWidth = (t: string) => (t ? t.length * 4 - 1 : 0);

const TRACK = "#202830FF";
const CYAN = "#40C8FFFF";
// Fill gradients, dark to light, dark enough at the light end for white text on top.
// The third color is the 1 px edge at the end of a partial fill.
const G_GREEN = ["#053818FF", "#14A048FF", "#60FF98FF"] as const;
const G_AMBER = ["#402200FF", "#B87000FF", "#FFD060FF"] as const;
const G_RED = ["#400808FF", "#C02020FF", "#FF8080FF"] as const;
const G_BLUE = ["#081C40FF", "#2060C0FF", "#80C0FFFF"] as const;
const G_GREY = ["#202020FF", "#505050FF", "#A0A0A0FF"] as const;
const G_NONE = [TRACK, TRACK, TRACK] as const;

function temp(t: number | undefined): string {
  return t === undefined ? "--" : String(Math.round(t));
}

/**
 * The pages of a printer: "status" (name, progress, time left), "model" while printing or paused (model,
 * finish time), "printer" when the slots or the layers are known (spools, layers).
 */
function pagesOf(p: Printer): Page[] {
  const s = p.status;
  if (!p.polled || s.state === "offline" || s.state === "startup") return ["status"];
  const active = s.state === "printing" || s.state === "paused";
  const pages: Page[] = active ? ["status", "model"] : ["status"];
  if ((s.slots?.length ?? 0) > 0 || (active && s.layer !== undefined)) pages.push("printer");
  return pages;
}

function viewOf(p: Printer, page: number): View {
  const s = p.status;
  const kind = pagesOf(p)[page] ?? "status";
  const name = p.name || s.hostname || p.base.replace(/^https?:\/\//, "");
  const pct = `${Math.floor((s.progress ?? 0) * 100)}%`;
  const v: View = {
    title: name,
    titleColor: WHITE,
    fill: 0,
    colors: G_NONE,
    left: "",
    leftColor: GREY,
    center: "",
    centerColor: WHITE,
    right: "",
  };
  if (!p.polled) return { ...v, titleColor: GREY, center: "...", centerColor: GREY };

  if (kind === "printer") {
    const layers = (s.state === "printing" || s.state === "paused") && s.layer !== undefined;
    return {
      ...v,
      printer: {
        slots: s.slots ?? [],
        active: s.activeSlot,
        big: layers ? String(s.layer) : `${temp(s.nozzle)}C`,
        small: layers ? (s.totalLayers ? `/${s.totalLayers}` : "") : "noz",
        bed: s.bed !== undefined ? temp(s.bed) : "",
        room: s.chamber !== undefined ? temp(s.chamber) : "",
      },
    };
  }
  const second = kind === "model";
  if (second) v.title = s.filename ? modelName(s.filename) : name;
  switch (s.state) {
    case "printing": {
      const now = Date.now();
      const known = s.remainingS !== undefined;
      return {
        ...v,
        titleColor: CYAN,
        fill: s.progress ?? 0,
        colors: G_GREEN,
        left: pct,
        leftColor: WHITE,
        right: !known ? "" : second ? formatEnd(now + s.remainingS! * 1000, now) : formatRemaining(s.remainingS!),
        icon: !known ? undefined : second ? "clock" : "hourglass",
      };
    }
    case "paused":
      return {
        ...v,
        titleColor: AMBER,
        fill: s.progress ?? 0,
        colors: G_AMBER,
        left: pct,
        leftColor: WHITE,
        right: "PAUSE",
      };
    case "complete":
      return { ...v, titleColor: GREEN, fill: 1, colors: G_GREEN, center: "DONE" };
    case "cancelled":
      return { ...v, titleColor: GREY, fill: 1, colors: G_GREY, center: "CANCELLED" };
    case "error":
      return { ...v, titleColor: RED, fill: 1, colors: G_RED, center: "ERROR" };
    case "startup":
      return { ...v, titleColor: BLUE, fill: 1, colors: G_BLUE, center: "STARTING" };
    case "offline":
      return { ...v, titleColor: "#606060FF", center: "OFFLINE", centerColor: GREY };
    default: {
      // standby: temperatures, "HEAT" when a heater has a target
      const heating = Boolean(s.nozzleTarget || s.bedTarget);
      return {
        ...v,
        left: heating ? "HEAT" : "IDLE",
        leftColor: heating ? AMBER : GREY,
        right: `${temp(s.nozzle)}/${temp(s.bed)}C`,
      };
    }
  }
}

const SETUP_VIEW: View = {
  title: "Klipper",
  titleColor: AMBER,
  fill: 0,
  colors: G_NONE,
  left: "",
  leftColor: GREY,
  center: "set host: web UI",
  centerColor: WHITE,
  right: "",
};

function rect(id: string, x: number, y: number, width: number, height: number, colors: readonly [string, string], z: number, radius = 0) {
  return {
    type: "rectangle" as const, id, x, y, align: "top_left" as const, width, height, radius,
    fill: "gradient_h" as const, fill_colors: [colors[0], colors[1]], border_width: 0, z_index: z,
  };
}

function tiny(id: string, text: string, color: string, x: number, align: "top_left" | "top_mid" | "top_right", y = BAR_TEXT_Y) {
  return { type: "text" as const, id, text: text || " ", font: "tiny" as const, color, x, y, align, z_index: 4 };
}

function edgeColors(v: View, fillW: number): [string, string] {
  const c = fillW >= W ? v.colors[1] : fillW > 1 ? v.colors[2] : TRACK;
  return [c, c];
}

/** Spool seen from the side, 9×9: '#' filament, '-' core, '.' transparent (hub hole and corners). */
const SPOOL = [
  "..#####..",
  ".#######.",
  "###---###",
  "##-----##",
  "##--.--##",
  "##-----##",
  "###---###",
  ".#######.",
  "..#####..",
];
/** The active spool, blink on: the edge of the core ('*', 1 px) is white. */
const SPOOL_ACTIVE = [
  "..#####..",
  ".#######.",
  "###***###",
  "##*---*##",
  "##*-.-*##",
  "##*---*##",
  "###***###",
  ".#######.",
  "..#####..",
];
/** Spools from x = 1, one every SPOOL_PITCH px, on rows 1-9. Rows 12-15: bed and room temperatures. */
const SPOOL_PITCH = 12;
const SPOOL_Y = 1;
/** Tiny text on rows 12-15. */
const TEMPS_Y = 11;
const SPOOL_CORE = "#383838";
/** A slot the printer reports empty: a grey ring. */
const EMPTY_SLOT = "#404040";
/** Bed (heated plate) and room (house) icons, 5×4, before their temperatures. */
const TEMP_ICONS = [
  ["#.#.#", "#.#.#", ".....", "#####"],
  ["..#..", ".#.#.", "#...#", "#####"],
] as const;

/** Spool i of the printer page (transparent when there is no such slot); the active one blinks when `on`. */
function spoolElement(pv: PrinterView | undefined, i: number, on: boolean): Elements[number] {
  const slot = pv?.slots[i];
  const empty = slot !== undefined && !slot.present;
  const lit = slot !== undefined && !empty && pv?.active === i && on;
  return {
    type: "xpmbitmap", id: `spool${i}`, x: 1 + i * SPOOL_PITCH, y: SPOOL_Y, align: "top_left",
    data: generateXpm2({
      palette: {
        "#": empty ? EMPTY_SLOT : (slot?.color ?? "#808080"),
        "-": empty ? "none" : SPOOL_CORE,
        "*": "#FFFFFF",
        ".": "none",
      },
      grid: lit ? SPOOL_ACTIVE : SPOOL,
    }),
    opacity: slot ? 100 : 0, z_index: 4,
  };
}

/**
 * One screen: the status layout (title and bar) or the printer layout (spools). Every element of both is
 * always sent, the unused ones blank or transparent: the bar merges a redrawn element with the previous one,
 * and removing elements from the app was unreliable (see NOTES in night-clock).
 */
function frame(v: View, index: number, count: number, blinkOn: boolean): Elements {
  const pv = v.printer;
  const st = pv === undefined; // status layout
  const fillW = st ? Math.max(0, Math.min(W, Math.round(v.fill * W))) : 0;
  // Icon left edge: the right text ends at W - 2.
  const iconX = W - 2 - tinyWidth(v.right) + 1 - ICON_GAP[v.icon ?? "hourglass"] - ICON_W;
  // Room for "100%" on the left (x 2-16).
  const showIcon = st && v.icon !== undefined && v.right !== "" && iconX >= 20;
  const hidden: [string, string] = [BLACK, BLACK];
  const elements: Elements = [
    rect("bg", 0, 0, W, 16, [BLACK, BLACK], 0),
    {
      type: "text", id: "title", text: (st && v.title) || " ", font: "bold", color: v.titleColor, x: 1, y: TITLE_BOTTOM,
      align: "bottom_left", width: W - 1, scroll_rate: 600, scroll_start_delay: 2000, scroll_repeat_delay: 2000,
      z_index: 1,
    },
    rect("track", 0, BAR_Y, W, 16 - BAR_Y, st ? [TRACK, TRACK] : hidden, 2, 2),
    // A 1 px fill in the track's color when empty: an element cannot be 0 px wide.
    rect("fill", 0, BAR_Y, Math.max(1, fillW), 16 - BAR_Y, !st ? hidden : fillW > 0 ? [v.colors[0], v.colors[1]] : [TRACK, TRACK], 3, 2),
    // Bright edge at the end of a partial fill. Hidden when empty (track color) or full (gradient's end color).
    rect("edge", Math.max(0, fillW - 1), BAR_Y, 1, 16 - BAR_Y, st ? edgeColors(v, fillW) : hidden, 3),
    tiny("left", st ? v.left : "", v.leftColor, 2, "top_left"),
    tiny("center", st ? v.center : "", v.centerColor, W / 2, "top_mid"),
    tiny("right", st ? v.right : "", WHITE, W - 2, "top_right"),
    {
      type: "xpmbitmap", id: "icon",
      data: generateXpm2({ palette: { "#": ICON_COLOR, ".": "none" }, grid: [...ICONS[v.icon ?? "hourglass"]] }),
      x: iconX, y: ICON_Y, align: "top_left", opacity: showIcon ? 100 : 0, z_index: 4,
    },
  ];
  // Printer layout: spools, and the number on the right (bold up to 3 digits, else smaller).
  for (let i = 0; i < MAX_SLOTS; i++) elements.push(spoolElement(pv, i, blinkOn));
  elements.push(
    {
      type: "text", id: "big", text: pv?.big || " ", font: (pv?.big.length ?? 0) > 3 ? "small" : "bold", color: WHITE,
      x: W - 1, y: TITLE_BOTTOM, align: "bottom_right", z_index: 4,
    },
    tiny("small", pv?.small ?? "", GREY, W - 2, "top_right", TEMPS_Y),
  );
  // Bottom left: bed and room temperatures, each after a 5×4 icon, one after the other.
  let x = 1;
  const temps = pv ? TEMP_ICONS.map((icon, i) => ({ icon, value: i === 0 ? pv.bed : pv.room })).filter((t) => t.value) : [];
  for (let i = 0; i < TEMP_ICONS.length; i++) {
    const t = temps[i];
    elements.push({
      type: "xpmbitmap", id: `ti${i}`, x, y: TEMPS_Y + 1, align: "top_left", opacity: t ? 100 : 0, z_index: 4,
      data: generateXpm2({ palette: { "#": ICON_COLOR, ".": "none" }, grid: [...(t ? t.icon : TEMP_ICONS[0])] }),
    });
    if (t) x += ICON_W + 2;
    elements.push(tiny(`tv${i}`, t ? `${t.value}C` : "", WHITE, x, "top_left", TEMPS_Y));
    if (t) x += tinyWidth(`${t.value}C`) + 5;
  }
  // Which printer: one dot per printer on the top row, right-aligned, the shown one lit.
  for (let i = 0; i < 3; i++) {
    const on = count > 1 && i < count;
    elements.push(rect(`dot${i}`, W - 1 - (count - 1 - i) * 2, 0, 1, 1, !on ? [BLACK, BLACK] : i === index ? [WHITE, WHITE] : [DARK, DARK], 4));
  }
  return elements;
}

/** An end-of-print event that should blink the LEDs. */
interface Alert {
  color: string;
  until: number;
  lastBlink: number;
  soundPlayed: boolean;
}

function alertColor(from: PrinterStatus["state"], to: PrinterStatus["state"]): string | undefined {
  const wasActive = from === "printing" || from === "paused";
  if (from === to || (!wasActive && to !== "error")) return undefined;
  if (to === "complete") return GREEN;
  if (to === "paused") return AMBER;
  if (to === "error") return RED;
  return undefined; // cancelled by hand, or back to standby: no alert
}

function main(): void {
  let settings = DEFAULTS;
  let printers: Printer[] = [];
  let shown = 0;
  let page = 0;
  let shownSince = 0;
  let stopped = false;
  let alert: Alert | undefined;
  let lastFrame = "";
  let lastOutline = false;

  // One poll chain and one draw at a time; a stuck request is abandoned by its own timeout.
  let polling = false;
  let drawing = false;

  async function poll(): Promise<void> {
    if (polling || stopped) return;
    polling = true;
    try {
      const now = Date.now();
      for (let i = 0; i < printers.length; i++) {
        const p = printers[i];
        if (now < p.dueAt || stopped) continue;
        p.status = await readPrinter(p.base, p.status);
        p.polled = true;
        p.dueAt = Date.now() + nextPoll(p.status, settings.pollMs);
        if (p.status.state === "offline") continue;
        const color = alertColor(p.known, p.status.state);
        p.known = p.status.state;
        if (color && settings.alert !== "off") {
          alert = { color, until: Date.now() + settings.alertMs, lastBlink: 0, soundPlayed: false };
          shown = i; // show the printer that needs attention, first page
          page = 0;
          shownSince = Date.now();
        }
      }
    } catch (err) {
      report(err);
    } finally {
      polling = false;
    }
  }

  /** Next page of the printer shown, or the first page of the next printer. */
  function nextScreen(): void {
    const p = printers[shown];
    if (p && page + 1 < pagesOf(p).length) {
      page++;
    } else {
      shown = printers.length > 0 ? (shown + 1) % printers.length : 0;
      page = 0;
    }
    shownSince = Date.now();
  }

  async function draw(): Promise<void> {
    if (drawing || stopped) return;
    const now = Date.now();
    if (!alert && now - shownSince >= settings.cycleMs) nextScreen();
    if (alert && now > alert.until) alert = undefined;

    let v: View;
    let key: string;
    if (printers.length === 0) {
      v = SETUP_VIEW;
      key = "setup";
    } else {
      v = viewOf(printers[shown], page);
      key = JSON.stringify(v) + shown;
    }
    // The active spool blinks once a second; a blink alone sends only that spool.
    const outlineOn = Math.floor(now / 1000) % 2 === 0;
    const blink = alert !== undefined && now - alert.lastBlink >= ALERT_REPEAT_MS;
    let elements: Elements;
    if (key !== lastFrame || blink) {
      elements = frame(v, shown, printers.length, outlineOn);
    } else if (v.printer?.active !== undefined && v.printer.active < v.printer.slots.length && outlineOn !== lastOutline) {
      elements = [spoolElement(v.printer, v.printer.active, outlineOn)];
    } else {
      return;
    }

    drawing = true;
    try {
      await device.DisplayDraw(
        { application_name: APP, priority: 50, ...(blink && alert ? { led_notification_color: alert.color } : {}), elements },
        { timeout: BAR_TIMEOUT_MS },
      );
      lastFrame = key;
      lastOutline = outlineOn;
      if (blink && alert) {
        alert.lastBlink = now;
        if (settings.alert === "led_sound" && !alert.soundPlayed) {
          alert.soundPlayed = true;
          await device.AudioPlay({ application_name: APP, ...ALERT_SOUND }, { timeout: BAR_TIMEOUT_MS });
        }
      }
    } catch (err) {
      report(err);
    } finally {
      drawing = false;
    }
  }

  const tick = setInterval(() => {
    void poll().then(draw).catch(report);
  }, TICK_MS);

  const unbind = listen("input", (event) => {
    if (stopped) return;
    if ((event.key === "start" || event.key === "ok") && event.action === "short") {
      if (alert) {
        alert = undefined; // acknowledge
        shownSince = Date.now();
      } else {
        nextScreen();
      }
      // Refresh the shown printer now.
      if (printers[shown]) printers[shown].dueAt = 0;
      void draw();
      return;
    }
    if (event.key === "back" && event.action === "short") {
      if (alert) {
        alert = undefined;
        return;
      }
      stopped = true;
      clearInterval(tick);
      cancelRequests();
      // Unbind outside this callback: it is the last handle, the app exits once requests in flight settle.
      setTimeout(unbind, 0);
    }
  });

  void (async () => {
    settings = await loadSettings();
    printers = settings.printers.map((p) => ({
      base: p.base,
      name: p.name,
      status: { state: "offline" },
      known: "offline",
      polled: false,
      dueAt: 0,
    }));
    shownSince = Date.now();
    await draw();
  })().catch(report);
}

main();
