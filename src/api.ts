/**
 * Thin client for the Rentshelf public REST API (/api/v1). The API enforces
 * scopes, plan limits and the API add-on; this client only carries the key and
 * turns error envelopes into messages an assistant can act on.
 *
 * The API key is never included in errors, logs or tool output.
 */

export type FetchLike = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;

export type Query = Record<string, string | number | boolean | null | undefined>;

export interface RequestOptions {
  query?: Query;
  body?: unknown;
  /** Sent as the Idempotency-Key header (writes). */
  idempotencyKey?: string;
}

export class RentshelfApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public param?: string,
    public retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "RentshelfApiError";
  }
}

export const USER_AGENT = "rentshelf-mcp-stdio/0.1";

export class RentshelfClient {
  private readonly base: string;

  constructor(baseUrl: string, private readonly apiKey: string, private readonly fetchImpl: FetchLike = (i, init) => fetch(i, init)) {
    this.base = baseUrl.replace(/\/+$/, "");
  }

  url(path: string, query?: Query) {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null || v === "") continue;
      url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  async request<T = any>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, opts: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;

    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path, opts.query), {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
    } catch {
      throw new RentshelfApiError(0, "network_error", "Could not reach the Rentshelf API. Try again in a moment.");
    }

    const text = await res.text();
    let json: any = null;
    if (text) {
      try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    }
    if (res.ok) return json as T;

    const err = json?.error ?? {};
    const retry = Number(res.headers.get("Retry-After"));
    throw new RentshelfApiError(
      res.status,
      typeof err.code === "string" ? err.code : `http_${res.status}`,
      typeof err.message === "string" ? err.message : `Rentshelf API returned HTTP ${res.status}.`,
      typeof err.param === "string" ? err.param : undefined,
      Number.isFinite(retry) && retry > 0 ? retry : undefined,
    );
  }

  get<T = any>(path: string, query?: Query) {
    return this.request<T>("GET", path, { query });
  }
}

/** Turn an API error into guidance for the assistant (and the merchant). */
export function describeApiError(error: unknown): string {
  if (!(error instanceof RentshelfApiError)) return "Unexpected error while calling Rentshelf.";
  const at = error.param ? ` (field: ${error.param})` : "";
  switch (error.code) {
    case "unauthorized":
      return "Rentshelf rejected the API key: it is invalid or has been revoked. Disconnect and reconnect the Rentshelf connector with a new key from Rentshelf → Settings → API.";
    case "api_access_disabled":
      return "API access is not active for this shop. The merchant needs the Rentshelf API add-on (Rentshelf → Settings → API) before this connector can work.";
    case "insufficient_scope":
      return `This API key does not have the scope needed for this action. ${error.message} Create a key with the needed scope in Rentshelf → Settings → API and reconnect.`;
    case "plan_limit":
      return `Not included in the shop's Rentshelf plan: ${error.message}`;
    case "rate_limited":
      return `Rentshelf rate limit reached. Retry after ${error.retryAfterSeconds ?? 60} seconds.`;
    case "idempotency_in_progress":
      return `The same request is still being processed. Retry after ${error.retryAfterSeconds ?? 2} seconds with the same idempotency_key.`;
    case "idempotency_conflict":
      return "This idempotency_key was already used for a different request. Use a new idempotency_key.";
    case "not_found":
      return `Not found: ${error.message}`;
    case "network_error":
    case "missing_api_key":
      return error.message;
  }
  if (error.status === 401) return "Rentshelf rejected the API key. Reconnect the connector with a valid key.";
  if (error.status === 403) return `Forbidden: ${error.message} The key may lack the scope, or the API add-on may be inactive.`;
  if (error.status === 429) return `Rentshelf rate limit reached. Retry after ${error.retryAfterSeconds ?? 60} seconds.`;
  if (error.status >= 500) return "Rentshelf had a server error. Try again shortly.";
  return `${error.message}${at}`;
}
