/**
 * MCP tool definitions. Every tool proxies the Rentshelf REST API with the
 * merchant's stored API key. Paths and fields mirror app/routes/api.v1.*.tsx
 * and app/lib/public-api/write-requests.server.ts.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { describeApiError, type RentshelfClient } from "./api.js";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");
const id = z.string().min(1).max(100);
const limit = z.number().int().min(1).max(100).optional().describe("Page size, 1-100.");
const cursor = z.string().max(500).optional().describe("next_cursor from a previous page.");
const STATUSES = ["pending", "confirmed", "active", "returned", "cancelled"] as const;
const idempotencyKey = z
  .string()
  .regex(/^[\x21-\x7e]{1,255}$/)
  .optional()
  .describe("Optional. Reuse the same value to retry safely without duplicating; one is generated if omitted.");

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

type Json = Record<string, any>;

export function ok(text: string, structured: Json): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent: structured };
}
export function fail(error: unknown): CallToolResult {
  return { isError: true, content: [{ type: "text", text: describeApiError(error) }] };
}
async function run(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try { return await fn(); } catch (error) { return fail(error); }
}

const money = (amount: unknown, currency?: string) => (amount == null ? "—" : `${amount}${currency ? " " + currency : ""}`);

export function bookingLine(b: Json) {
  const who = b.customer?.name || b.customer?.email || "unknown customer";
  const qty = b.quantity && b.quantity > 1 ? ` ×${b.quantity}` : "";
  return `${b.id} · ${b.status} · ${b.product?.title ?? b.product?.id}${qty} · ${b.start_date} → ${b.end_date} · ${who} · ${money(b.total, b.currency)}${b.order?.name ? ` · ${b.order.name}` : ""}`;
}
export function productLine(p: Json) {
  const price = p.pricing?.price_per_day ? `${p.pricing.price_per_day}/day` : p.pricing?.fixed_price ? `${p.pricing.fixed_price} fixed` : p.pricing?.mode;
  return `${p.id} · ${p.title} · ${p.active ? "active" : "inactive"} · ${price ?? ""} ${p.currency ?? ""}`.trim();
}
function blackoutLine(b: Json) {
  return `${b.id} · ${b.start_date} → ${b.end_date} · ${b.scope === "product" ? b.product_title ?? b.product_id : "whole store"} · ${b.reason} · units blocked: ${b.units_blocked}`;
}
function listText(label: string, list: Json, line: (x: Json) => string) {
  const rows = (list.data ?? []) as Json[];
  if (!rows.length) return `No ${label} found.`;
  const more = list.has_more ? `\nMore results: pass cursor="${list.next_cursor}".` : "";
  return `${rows.length} ${label}:\n${rows.map(line).join("\n")}${more}`;
}

/** Today's date (YYYY-MM-DD) in an IANA time zone; UTC if the zone is unknown. */
export function todayIn(timeZone: string | null | undefined, now = new Date()) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const MAX_PAGES = 5;
async function allBookings(client: RentshelfClient, query: Json) {
  const rows: Json[] = [];
  let next: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await client.get<Json>("/bookings", { ...query, limit: 100, cursor: next });
    rows.push(...(res.data ?? []));
    if (!res.has_more || !res.next_cursor) return { rows, truncated: false };
    next = res.next_cursor;
  }
  return { rows, truncated: true };
}
async function shopToday(client: RentshelfClient, given?: string) {
  if (given) return given;
  const me = await client.get<Json>("/me");
  return todayIn(me?.shop?.timezone);
}

const quoteFields = {
  product_id: id.describe("Rentshelf product id (from list_products)."),
  start_date: date.describe("First rental day."),
  end_date: date.optional().describe("Last rental day. May be omitted when duration is in days."),
  variant_id: z.string().max(120).optional().describe("Shopify variant id, if the product has variants."),
  quantity: z.number().int().min(1).max(1000).optional().describe("Units, default 1."),
  duration: z.object({ value: z.number().int().min(1).max(10000), unit: z.enum(["day", "hour"]).optional() }).optional()
    .describe("Fixed duration option, for products that sell durations."),
  selected_dates: z.array(date).max(366).optional().describe("Specific non-contiguous days, for products that allow them."),
  add_ons: z.array(z.object({ id: z.string().min(1).max(100), quantity: z.number().int().min(0).max(1000).optional() })).max(50).optional(),
  location_id: z.string().max(100).optional(),
  delivery_method: z.string().max(120).optional(),
  pickup_time: z.string().max(40).optional().describe("HH:mm"),
  return_time: z.string().max(40).optional().describe("HH:mm"),
};
const QUOTE_KEYS = Object.keys(quoteFields);
const pick = (args: Json, keys: string[]) => Object.fromEntries(keys.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));

export interface ToolContext {
  client: () => RentshelfClient;
  newIdempotencyKey?: () => string;
}

export function registerTools(server: McpServer, ctx: ToolContext) {
  const newKey = ctx.newIdempotencyKey ?? (() => crypto.randomUUID());

  // ---------------------------------------------------------------- read
  server.registerTool("get_shop", {
    title: "Get shop",
    description: "Identify the connected Rentshelf shop (name, domain, currency, time zone) and the API key's scopes. Call first if unsure what the key can do.",
    inputSchema: {},
    annotations: READ,
  }, () => run(async () => {
    const me = await ctx.client().get<Json>("/me");
    return ok(`${me.shop?.name} (${me.shop?.domain}) · currency ${me.shop?.currency} · time zone ${me.shop?.timezone}\nKey "${me.api_key?.name}" scopes: ${(me.api_key?.scopes ?? []).join(", ") || "none"}`, me);
  }));

  server.registerTool("list_products", {
    title: "List rental products",
    description: "List rental products with ids, titles, pricing and active state. Use the id with other tools.",
    inputSchema: { active: z.boolean().optional().describe("Only active (true) or inactive (false) products."), limit, cursor },
    annotations: READ,
  }, (a) => run(async () => {
    const res = await ctx.client().get<Json>("/products", { active: a.active, limit: a.limit, cursor: a.cursor });
    return ok(listText("products", res, productLine), res);
  }));

  server.registerTool("get_product", {
    title: "Get rental product",
    description: "Full details of one rental product: pricing tiers, duration rules, add-ons, inventory, deposit.",
    inputSchema: { product_id: id },
    annotations: READ,
  }, (a) => run(async () => {
    const p = await ctx.client().get<Json>(`/products/${encodeURIComponent(a.product_id)}`);
    return ok(productLine(p), p);
  }));

  server.registerTool("check_availability", {
    title: "Check availability",
    description: "Units available per day for a product over a date range (max 93 days).",
    inputSchema: {
      product_id: id,
      from: date,
      to: date,
      variant_id: z.string().max(120).optional(),
      location_id: z.string().max(100).optional(),
    },
    annotations: READ,
  }, (a) => run(async () => {
    const res = await ctx.client().get<Json>("/availability", { product_id: a.product_id, from: a.from, to: a.to, variant_id: a.variant_id, location_id: a.location_id });
    const days = (res.days ?? []) as Json[];
    const open = days.filter((d) => d.bookable).length;
    const text = `${open}/${days.length} days bookable${res.timed_slots ? " (timed-slot product: day view only)" : ""}\n` +
      days.map((d) => `${d.date}: ${d.available_units}/${d.total_units}${d.bookable ? "" : " (unavailable)"}`).join("\n");
    return ok(text, res);
  }));

  server.registerTool("get_quote", {
    title: "Get price quote",
    description: "Price breakdown and availability for a prospective rental. Does not create anything.",
    inputSchema: quoteFields,
    annotations: READ,
  }, (a) => run(async () => {
    const q = await ctx.client().request<Json>("POST", "/quotes", { body: pick(a, QUOTE_KEYS) });
    const lines = (q.breakdown ?? []).map((l: Json) => `  ${l.label}: ${l.amount}`).join("\n");
    const avail = q.available ? "Available" : `NOT available${q.unavailable_dates?.length ? ` (blocked: ${q.unavailable_dates.join(", ")})` : ""}`;
    return ok(`${avail}. ${q.start_date} → ${q.end_date}, ${q.days} day(s), qty ${q.quantity}\nTotal ${money(q.total, q.currency)} · due today ${money(q.due_today, q.currency)} · deposit ${money(q.deposit?.amount, q.currency)}\n${lines}`, q);
  }));

  server.registerTool("list_bookings", {
    title: "List bookings",
    description: "List bookings, newest first. Date filters match bookings whose rental window overlaps [from, to].",
    inputSchema: {
      status: z.array(z.enum(STATUSES)).optional().describe("One or more statuses. active = picked up / out on rent."),
      from: date.optional(),
      to: date.optional(),
      product_id: id.optional(),
      email: z.string().max(254).optional().describe("Exact customer email."),
      updated_since: z.string().max(40).optional().describe("ISO 8601 timestamp; returns oldest change first."),
      limit,
      cursor,
    },
    annotations: READ,
  }, (a) => run(async () => {
    const res = await ctx.client().get<Json>("/bookings", {
      status: a.status?.join(","), from: a.from, to: a.to, product_id: a.product_id, email: a.email, updated_since: a.updated_since, limit: a.limit, cursor: a.cursor,
    });
    return ok(listText("bookings", res, bookingLine), res);
  }));

  server.registerTool("get_booking", {
    title: "Get booking",
    description: "Full details of one booking: customer, dates, add-ons, totals, deposit, order, return state.",
    inputSchema: { booking_id: id },
    annotations: READ,
  }, (a) => run(async () => {
    const b = await ctx.client().get<Json>(`/bookings/${encodeURIComponent(a.booking_id)}`);
    return ok(bookingLine(b), b);
  }));

  server.registerTool("list_locations", {
    title: "List locations",
    description: "Pickup/stock locations configured in Rentshelf.",
    inputSchema: {},
    annotations: READ,
  }, () => run(async () => {
    const res = await ctx.client().get<Json>("/locations");
    return ok(listText("locations", res, (l) => `${l.id} · ${l.name}${l.address ? ` · ${l.address}` : ""}${l.active ? "" : " (inactive)"}`), res);
  }));

  server.registerTool("list_blackouts", {
    title: "List blackout dates",
    description: "Blackout periods (closed dates or blocked units) overlapping a date range (max 366 days).",
    inputSchema: { from: date, to: date, product_id: id.optional().describe("Only this product (store-wide blackouts are included).") },
    annotations: READ,
  }, (a) => run(async () => {
    const res = await ctx.client().get<Json>("/blackouts", { from: a.from, to: a.to, product_id: a.product_id });
    return ok(listText("blackouts", res, blackoutLine), res);
  }));

  server.registerTool("todays_handoffs", {
    title: "Pickups and returns for a day",
    description: "Pickups (bookings starting) and returns (bookings ending) on a date. Defaults to today in the shop's time zone.",
    inputSchema: { date: date.optional() },
    annotations: READ,
  }, (a) => run(async () => {
    const client = ctx.client();
    const day = await shopToday(client, a.date);
    const { rows, truncated } = await allBookings(client, { from: day, to: day, status: "pending,confirmed,active" });
    const pickups = rows.filter((b) => b.start_date === day);
    const returns = rows.filter((b) => b.end_date === day);
    const section = (label: string, list: Json[]) => `${label} (${list.length}):${list.length ? "\n" + list.map(bookingLine).join("\n") : " none"}`;
    const note = truncated ? "\nNote: more than 500 bookings overlap this day; the list is incomplete." : "";
    return ok(`${day}\n${section("Pickups", pickups)}\n${section("Returns", returns)}${note}`, { date: day, pickups, returns, truncated });
  }));

  server.registerTool("overdue_returns", {
    title: "Overdue returns",
    description: "Bookings still out (confirmed or active) whose end date has passed, as of a date (default today in the shop's time zone).",
    inputSchema: { as_of: date.optional() },
    annotations: READ,
  }, (a) => run(async () => {
    const client = ctx.client();
    const day = await shopToday(client, a.as_of);
    const { rows, truncated } = await allBookings(client, { to: addDays(day, -1), status: "confirmed,active" });
    const overdue = rows.filter((b) => b.end_date < day).sort((x, y) => String(x.end_date).localeCompare(String(y.end_date)));
    const note = truncated ? "\nNote: result limited to 500 bookings scanned; there may be more." : "";
    const text = overdue.length ? `${overdue.length} overdue as of ${day}:\n${overdue.map(bookingLine).join("\n")}` : `No overdue returns as of ${day}.`;
    return ok(text + note, { as_of: day, overdue, truncated });
  }));

  // ---------------------------------------------------------------- write
  server.registerTool("create_booking", {
    title: "Create booking",
    description: "Create a manual booking (live data, no test mode). Checks price and stock like get_quote; confirm details with the user first. Status defaults to confirmed and a confirmation email is sent unless send_confirmation_email is false.",
    inputSchema: {
      ...quoteFields,
      customer: z.object({ name: z.string().min(1).max(200), email: z.string().max(254).optional(), phone: z.string().max(40).optional() }),
      notes: z.string().max(2000).optional(),
      status: z.enum(["pending", "confirmed"]).optional(),
      send_payment_request: z.boolean().optional().describe("Email the customer a payment request (needs customer.email)."),
      send_confirmation_email: z.boolean().optional(),
      idempotency_key: idempotencyKey,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, (a) => run(async () => {
    const body = pick(a, [...QUOTE_KEYS, "customer", "notes", "status", "send_payment_request", "send_confirmation_email"]);
    const b = await ctx.client().request<Json>("POST", "/bookings", { body, idempotencyKey: a.idempotency_key ?? newKey() });
    const extra = [b.confirmation_email ? `confirmation email: ${b.confirmation_email}` : "", b.payment_request?.url ? `payment link: ${b.payment_request.url}` : ""].filter(Boolean).join(" · ");
    return ok(`Booking created: ${bookingLine(b)}${extra ? `\n${extra}` : ""}`, b);
  }));

  server.registerTool("cancel_booking", {
    title: "Cancel booking",
    description: "Cancel a booking (frees its stock; cannot be undone through the API). Confirm with the user first.",
    inputSchema: {
      booking_id: id,
      reason: z.string().max(500).optional(),
      notify_customer: z.boolean().optional().describe("Email the customer about the cancellation. Default false."),
      idempotency_key: idempotencyKey,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, (a) => run(async () => {
    const b = await ctx.client().request<Json>("POST", `/bookings/${encodeURIComponent(a.booking_id)}/cancel`, {
      body: pick(a, ["reason", "notify_customer"]),
      idempotencyKey: a.idempotency_key ?? newKey(),
    });
    return ok(`Cancelled: ${bookingLine(b)}`, b);
  }));

  server.registerTool("create_blackout", {
    title: "Create blackout",
    description: "Block dates for one product or the whole store (omit product_id). units_blocked 0 adds a note only. Max 366 days.",
    inputSchema: {
      start_date: date,
      end_date: date.describe("Last blocked day (inclusive)."),
      product_id: id.optional(),
      reason: z.string().max(200).optional(),
      units_blocked: z.number().int().min(0).max(100000).optional().describe("Units to block per day, default 1."),
      idempotency_key: idempotencyKey,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (a) => run(async () => {
    const b = await ctx.client().request<Json>("POST", "/blackouts", {
      body: pick(a, ["product_id", "start_date", "end_date", "reason", "units_blocked"]),
      idempotencyKey: a.idempotency_key ?? newKey(),
    });
    return ok(`Blackout created: ${blackoutLine(b)}`, b);
  }));

  server.registerTool("delete_blackout", {
    title: "Delete blackout",
    description: "Delete a blackout period by id (blk_…, from list_blackouts). Reopens those dates.",
    inputSchema: { blackout_id: z.string().regex(/^blk_\w+$/, "Blackout ids look like blk_…"), idempotency_key: idempotencyKey },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, (a) => run(async () => {
    const res = await ctx.client().request<Json>("DELETE", `/blackouts/${encodeURIComponent(a.blackout_id)}`, { idempotencyKey: a.idempotency_key ?? newKey() });
    return ok(`Deleted blackout ${res.id} (${res.dates_removed} date rows removed).`, res);
  }));
}

export const TOOL_NAMES = [
  "get_shop", "list_products", "get_product", "check_availability", "get_quote", "list_bookings", "get_booking",
  "list_locations", "list_blackouts", "todays_handoffs", "overdue_returns",
  "create_booking", "cancel_booking", "create_blackout", "delete_blackout",
] as const;
