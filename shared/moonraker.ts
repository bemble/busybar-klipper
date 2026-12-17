// Moonraker (Klipper's API server) client: one small query per poll, only the fields shown.

export type PrinterState =
  | "offline" // no answer from Moonraker
  | "startup" // Klipper starting
  | "error" // Klipper shutdown/error, or the print failed
  | "standby"
  | "printing"
  | "paused"
  | "complete"
  | "cancelled";

export interface PrinterStatus {
  state: PrinterState;
  hostname?: string;
  filename?: string;
  /** 0..1 */
  progress?: number;
  /** Seconds left, estimated. */
  remainingS?: number;
  layer?: number;
  totalLayers?: number;
  nozzle?: number;
  nozzleTarget?: number;
  bed?: number;
  bedTarget?: number;
  /** Room (enclosure) temperature, when the printer has a sensor for it. */
  chamber?: number;
  /** Slicer estimate of the whole print, from the file metadata. */
  estimatedS?: number;
  /** Where the G-code starts and ends in the file (after the header, before the thumbnails), from the metadata. */
  gcodeStart?: number;
  gcodeEnd?: number;
  /** Filament colors ("#RRGGBB") per tool, from the file metadata. */
  fileColors?: string[];
  /** Filament slots (at most MAX_SLOTS), and the index of the one in use. */
  slots?: Slot[];
  activeSlot?: number;
}

export interface Slot {
  /** "#RRGGBB", or undefined when unknown. */
  color?: string;
  /** False when the printer reports no filament in the slot. */
  present: boolean;
}

export const MAX_SLOTS = 4;

const TIMEOUT_MS = 5000;

/**
 * Only the fields the app shows; Moonraker filters objects by attribute list. Objects a printer does not have
 * come back as null fields, without error: extruder1-3 (multi-tool printers) and print_task_config (Snapmaker
 * U1: color and presence of the filament in each slot).
 */
const QUERY =
  "/printer/objects/query?webhooks=state" +
  "&print_stats=state,filename,print_duration,info" +
  "&display_status=progress&virtual_sdcard=progress,file_position" +
  "&toolhead=extruder" +
  "&extruder=temperature,target&extruder1=temperature,target" +
  "&extruder2=temperature,target&extruder3=temperature,target" +
  "&heater_bed=temperature,target" +
  // Room temperature: "cavity" on the U1, "chamber" on other printers.
  "&temperature_sensor%20cavity=temperature&temperature_sensor%20chamber=temperature" +
  "&print_task_config=filament_color_rgba,filament_exist";

/**
 * The request in flight (requests are sequential), so that it can be cancelled. A pending fetch keeps the app
 * alive: without the cancel, quitting waits for an unreachable printer's request to time out.
 * AbortController may be missing in the runtime; then only the timeout below applies.
 */
let inFlight: { abort(): void } | undefined;

/** Cancels the request in flight, if the runtime supports it. */
export function cancelRequests(): void {
  inFlight?.abort();
  inFlight = undefined;
}

/** GET a JSON document and return its `result`, or throw. Gives up after TIMEOUT_MS. */
async function getResult(url: string): Promise<Record<string, unknown>> {
  const controller = typeof AbortController === "function" ? new AbortController() : undefined;
  inFlight = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(new Error(`timeout ${url}`));
    }, TIMEOUT_MS);
  });
  try {
    const res = await Promise.race([fetch(url, controller ? { signal: controller.signal } : undefined), timeout]);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
    const body = (await Promise.race([res.json(), timeout])) as { result?: Record<string, unknown> };
    if (!body || typeof body.result !== "object" || body.result === null) throw new Error(`no result ${url}`);
    return body.result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (inFlight === controller) inFlight = undefined;
  }
}

function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && isFinite(v) ? v : undefined;
}

/** A list from an array or a ";"-separated string (slicer metadata uses both). */
function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : typeof v === "string" && v ? v.split(";") : [];
}

/** "#RRGGBB" from "#RRGGBB", "RRGGBB" or "RRGGBBAA", else undefined. */
function color(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const m = /^#?([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(v.trim());
  return m ? `#${m[1].toUpperCase()}` : undefined;
}

function str(v: unknown): string {
  return typeof v === "string" && v !== "NONE" ? v : "";
}

/**
 * The slots: from the printer when it reports them (print_task_config), else one per filament of the file.
 * Empty when neither is known.
 */
function readSlots(ptc: Record<string, unknown>, fileColors?: string[]): Slot[] {
  const colors = list(ptc.filament_color_rgba);
  if (colors.length > 0) {
    const exist = list(ptc.filament_exist);
    return colors.slice(0, MAX_SLOTS).map((c, i) => ({ color: color(c), present: exist[i] !== false }));
  }
  return (fileColors ?? []).slice(0, MAX_SLOTS).map((c) => ({ color: c, present: true }));
}

function printState(klippy: unknown, print: unknown): PrinterState {
  if (klippy === "startup") return "startup";
  if (klippy === "shutdown" || klippy === "error") return "error";
  switch (print) {
    case "printing":
    case "paused":
    case "complete":
    case "cancelled":
    case "error":
      return print;
    default:
      return "standby";
  }
}

/**
 * Reads the printer at `base` ("http://host[:port]"). Never throws: an unreachable printer is "offline".
 * `prev` carries what is cached between polls (hostname, file estimate).
 */
export async function readPrinter(base: string, prev: PrinterStatus): Promise<PrinterStatus> {
  let hostname = prev.hostname;
  try {
    if (hostname === undefined) {
      const info = await getResult(`${base}/printer/info`);
      hostname = typeof info.hostname === "string" ? info.hostname : "";
    }
    const status = obj((await getResult(base + QUERY)).status);
    const webhooks = obj(status.webhooks);
    const stats = obj(status.print_stats);
    const info = obj(stats.info);
    const bed = obj(status.heater_bed);
    // The tool in use: "extruder" is slot 0, "extruderN" slot N. Its temperature is the one shown.
    const tool = str(obj(status.toolhead).extruder) || "extruder";
    const activeSlot = tool === "extruder" ? 0 : Number(tool.slice("extruder".length));
    const extruder = obj(status[tool]);

    const state = printState(webhooks.state, stats.state);
    const filename = typeof stats.filename === "string" && stats.filename ? stats.filename : undefined;

    // Slicer estimate, read once per file.
    let estimatedS = filename === prev.filename ? prev.estimatedS : undefined;
    let fileColors = filename === prev.filename ? prev.fileColors : undefined;
    let gcodeStart = filename === prev.filename ? prev.gcodeStart : undefined;
    let gcodeEnd = filename === prev.filename ? prev.gcodeEnd : undefined;
    if (filename && filename !== prev.filename) {
      try {
        const meta = await getResult(`${base}/server/files/metadata?filename=${encodeURIComponent(filename)}`);
        estimatedS = num(meta.estimated_time);
        gcodeStart = num(meta.gcode_start_byte);
        gcodeEnd = num(meta.gcode_end_byte);
        const colors = list(meta.filament_colors).length > 0 ? list(meta.filament_colors) : list(meta.filament_colour);
        fileColors = colors.map(color).filter((c): c is string => c !== undefined);
      } catch {
        estimatedS = undefined; // no metadata: fall back to the duration-based estimate
        fileColors = undefined;
        gcodeStart = undefined;
        gcodeEnd = undefined;
      }
    }

    // The progress shown is the position in the G-code, between its first and last byte (as Mainsail and the
    // printer's own screen show it), else Klipper's position in the whole file.
    const sd = obj(status.virtual_sdcard);
    const position = num(sd.file_position);
    let progress = num(sd.progress);
    if (position !== undefined && gcodeStart !== undefined && gcodeEnd !== undefined && gcodeEnd > gcodeStart) {
      progress = Math.max(0, Math.min(1, (position - gcodeStart) / (gcodeEnd - gcodeStart)));
    }
    // The time left uses the slicer's M73 progress when the file sets it: it is based on time, the file
    // position is not (a layer of small moves takes more time per byte).
    const m73 = num(obj(status.display_status).progress);
    const timeProgress = m73 !== undefined && m73 > 0 ? m73 : progress;

    const duration = num(stats.print_duration);
    let remainingS: number | undefined;
    if (timeProgress !== undefined && timeProgress > 0) {
      if (estimatedS !== undefined && estimatedS > 0) remainingS = estimatedS * (1 - timeProgress);
      else if (duration !== undefined && timeProgress > 0.01) remainingS = duration / timeProgress - duration;
    }

    return {
      state,
      hostname,
      filename,
      progress,
      remainingS,
      layer: num(info.current_layer),
      totalLayers: num(info.total_layer),
      nozzle: num(extruder.temperature),
      nozzleTarget: num(extruder.target),
      bed: num(bed.temperature),
      bedTarget: num(bed.target),
      chamber: num(obj(status["temperature_sensor cavity"]).temperature) ?? num(obj(status["temperature_sensor chamber"]).temperature),
      estimatedS,
      gcodeStart,
      gcodeEnd,
      fileColors,
      slots: readSlots(obj(status.print_task_config), fileColors),
      activeSlot: isFinite(activeSlot) ? activeSlot : undefined,
    };
  } catch (err) {
    console.error(`moonraker ${base}: ${err instanceof Error ? err.message : String(err)}`);
    return {
      state: "offline",
      hostname,
      filename: prev.filename,
      estimatedS: prev.estimatedS,
      gcodeStart: prev.gcodeStart,
      gcodeEnd: prev.gcodeEnd,
      fileColors: prev.fileColors,
    };
  }
}

/** Milliseconds until the next request: `pollMs` while printing, 3 times less often otherwise, at most 1 min. */
export function nextPoll(status: PrinterStatus, pollMs: number): number {
  if (status.state === "printing" || status.state === "paused") return pollMs;
  return Math.min(60_000, pollMs * 3);
}

/** 125 → "2m", 3720 → "1h02", 45078 → "12h31". */
export function formatRemaining(s: number): string {
  const m = Math.max(0, Math.round(s / 60));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${h}h${mm < 10 ? "0" : ""}${mm}`;
}

/**
 * The model name from a G-code file name: no folders, no extension, and none of the suffixes slicers add
 * (OrcaSlicer: "_PLA_255.9g_12h31m"). Underscores become spaces.
 * "parts/chopper_4slots_v5_PLA_255.9g_12h31m.gcode" → "chopper 4slots v5".
 */
export function modelName(filename: string): string {
  let n = filename.replace(/^.*\//, "").replace(/\.(bg)?code$|\.gco(de)?$|\.g$/i, "");
  n = n.replace(/_(\d+d)?(\d+h)?\d+m(\d+s)?$/, ""); // print time
  n = n.replace(/_[\d.]+g$/, ""); // filament weight
  n = n.replace(/_[A-Z][A-Z0-9+-]*(-CF|-GF)?$/, ""); // material, upper case (PLA, PETG, PA-CF)
  n = n.replace(/_/g, " ").trim();
  // Only printable ASCII is drawn (bitmap fonts).
  return n.replace(/[^\x20-\x7E]/g, "?") || filename;
}

/** Local "HH:MM" of a Date.now()-like time, with "+N" when it falls N days after `now`. */
export function formatEnd(endMs: number, nowMs: number): string {
  const end = new Date(endMs);
  const hh = end.getHours();
  const mm = end.getMinutes();
  const hm = `${hh < 10 ? "0" : ""}${hh}:${mm < 10 ? "0" : ""}${mm}`;
  const day = (d: Date) => Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86_400_000);
  const days = day(end) - day(new Date(nowMs));
  return days > 0 ? `${hm}+${days}` : hm;
}
