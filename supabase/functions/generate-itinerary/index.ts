  import "jsr:@supabase/functions-js@^2/edge-runtime.d.ts";
  import { withSupabase } from "npm:@supabase/server@1";
  import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

  const GEMINI_API_URL =
    "https://generativelanguage.googleapis.com/v1beta/interactions";

  const GEMINI_MODELS = [
    "gemini-3.5-flash-lite",  // High-throughput / lighter tasks
    "gemini-3.8-flash",       // Strong general & coding fallback
    "gemini-3.6-flash",       // Good general fallback
    "gemini-3.1-flash-lite",  // Lightweight fallback
    "gemini-3-flash-preview",
  ];

  const MAX_DESTINATION_SPOTS = 20;
  const MAX_DESTINATION_HOTELS = 15;
  const COUNTRY_PAGE_SIZE = 50;
  const MAX_COUNTRY_FETCH_HOTELS = 150;
  const GEMINI_TIMEOUT_MS = 55000;
  const MAX_ATTEMPTS_PER_MODEL = 2;
  const MAX_TOTAL_GEMINI_ATTEMPTS = 3;
  const MAX_HISTORY_MESSAGES = 6;
  const MAX_HISTORY_CHARS = 1200;
  const MAX_ITINERARY_CONTEXT_CHARS = 10000;

  // This per-user limit is isolate-local and is not a guaranteed global rate limit.
  const USER_RATE_LIMIT_MAX = Number(Deno.env.get("USER_RPM_LIMIT") || "5");
  const USER_RATE_LIMIT_WINDOW_MS = 60_000;
  const userRequestTimestamps = new Map<string, number[]>();

  const corsHeaders: Record<string, string> = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };

  type GeminiInteractionPart = {
    type?: string;
    text?: string;
  };

  type GeminiInteractionStep = {
    type?: string;
    content?: GeminiInteractionPart[];
  };

  type GeminiInteractionResponse = {
    steps?: GeminiInteractionStep[];
    output_text?: string;
  };

  type ItinerarySpot = {
    id: string | number;
    name: string;
    category?: string | null;
    tag?: string | null;
    badge?: string | null;
    description?: string | null;
    location?: string | null;
    city?: string | null;
    province?: string | null;
    image?: string | null;
    rating?: number | string | null;
    reviews?: number | string | null;
    price?: number | string | null;
    price_label?: string | null;
    admission?: string | null;
    opening_hours?: string | null;
    operating_days?: string | null;
    closed_days?: string | null;
    estimated_visit_minutes?: number | string | null;
    capacity_per_slot?: number | string | null;
  };

  type ItineraryHotel = {
    id: string | number;
    name: string;
    category?: string | null;
    location?: string | null;
    city?: string | null;
    province?: string | null;
    price_min?: number | string | null;
    price_max?: number | string | null;
  };

  type RawRecord = Record<string, unknown>;

  function catalogString(value: unknown): string | null {
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  function catalogValue(value: unknown): number | string | null {
    if (typeof value === "number") return value;
    if (typeof value === "string" && value.trim()) return value;
    return null;
  }

  function mapCatalogSpot(record: RawRecord): ItinerarySpot | null {
    const id = typeof record.id === "string" || typeof record.id === "number"
      ? record.id
      : null;
    const name = catalogString(record.title);
    if (id === null || !name) return null;

    const location = catalogString(record.location);
    return {
      id,
      name,
      category: catalogString(record.category),
      tag: catalogString(record.tag),
      badge: catalogString(record.badge),
      description: catalogString(record.description),
      location,
      city: catalogString(record.city) ?? getCatalogLocationLabel(location),
      province: catalogString(record.province),
      image: catalogString(record.image) ?? catalogString(record.image_url),
      rating: catalogValue(record.rating),
      reviews: catalogValue(record.reviews),
      price: catalogValue(record.price) ??
        catalogValue(record.price_label) ??
        catalogValue(record.admission),
      price_label: catalogString(record.price_label),
      admission: catalogString(record.admission),
      opening_hours: catalogString(record.operating_hours),
      operating_days: catalogString(record.operating_days),
      closed_days: catalogString(record.closed_days),
      estimated_visit_minutes: catalogValue(record.estimated_visit_minutes),
      capacity_per_slot: catalogValue(record.capacity_per_slot),
    };
  }

  type ScheduleItemInput = {
    time?: string | null;
    type?: string;
    spot_id?: string | number | null;
    description?: string;
  };

  type ScheduleDayInput = {
    day?: number;
    title?: string;
    items?: ScheduleItemInput[];
  };

  type GeminiItineraryOutput = {
    is_travel_related?: boolean;
    reply?: string;
    itinerary?: {
      title?: string;
      destination?: string;
      days?: number;
      estimated_budget?: unknown;
      hotel?: { id?: string | number } | null;
      schedule?: ScheduleDayInput[];
      budget_breakdown?: RawRecord;
    } | null;
  };

  class AppError extends Error {
    status: number;
    safeMessage: string;
    retryAfterSeconds?: number;

    constructor(
      status: number,
      safeMessage: string,
      debugMessage?: string,
      retryAfterSeconds?: number,
    ) {
      super(debugMessage || safeMessage);
      this.status = status;
      this.safeMessage = safeMessage;
      this.retryAfterSeconds = retryAfterSeconds;
    }
  }

  function jsonResponse(
    body: Record<string, unknown>,
    status = 200,
    extraHeaders: Record<string, string> = {},
  ): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
        ...extraHeaders,
      },
    });
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function checkUserRateLimit(userId: string): {
    allowed: boolean;
    retryAfterSeconds?: number;
  } {
    const now = Date.now();
    const windowStart = now - USER_RATE_LIMIT_WINDOW_MS;
    const recent = (userRequestTimestamps.get(userId) ?? []).filter(
      (ts) => ts > windowStart,
    );

    if (recent.length >= USER_RATE_LIMIT_MAX) {
      const oldest = recent[0];
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + USER_RATE_LIMIT_WINDOW_MS - now) / 1000),
      );
      userRequestTimestamps.set(userId, recent);
      return { allowed: false, retryAfterSeconds };
    }

    recent.push(now);
    userRequestTimestamps.set(userId, recent);
    return { allowed: true };
  }

  function extractRetryAfterSeconds(
    response: Response,
    errorText: string,
  ): number | undefined {
    const headerVal = response.headers.get("retry-after");
    if (headerVal) {
      const parsedHeader = Number(headerVal);
      if (Number.isFinite(parsedHeader) && parsedHeader > 0) {
        return Math.ceil(parsedHeader);
      }
      const retryAt = Date.parse(headerVal);
      if (Number.isFinite(retryAt) && retryAt > Date.now()) {
        return Math.ceil((retryAt - Date.now()) / 1000);
      }
    }

    try {
      const parsed = JSON.parse(errorText);
      const details = parsed?.error?.details;
      if (Array.isArray(details)) {
        for (const detail of details) {
          if (typeof detail?.retryDelay === "string") {
            const sec = parseFloat(detail.retryDelay);
            if (Number.isFinite(sec) && sec > 0) {
              return Math.ceil(sec);
            }
          }
        }
      }
    } catch {
      // Ignore non-JSON error body and try regex fallback.
    }

    const match = errorText.match(/retry in\s+(\d+(?:\.\d+)?)\s*s/i);
    if (match) {
      const sec = parseFloat(match[1]);
      if (Number.isFinite(sec) && sec > 0) {
        return Math.ceil(sec);
      }
    }

    return undefined;
  }

  /**
   * Projects catalog spots for the AI prompt without large binary/image URLs.
   * Itinerary validation re-hydrates `image` from the authoritative catalog record.
   */
  function buildPromptSpots(
    spots: ItinerarySpot[],
  ): Array<Omit<ItinerarySpot, "image">> {
    return spots.map(({ image: _image, ...promptSpot }) => promptSpot);
  }

  /**
   * Strips embedded image payloads from an existing itinerary before prompting
   * so follow-up context stays well under token-per-minute limits.
   */
  function sanitizeItineraryForPrompt(itinerary: RawRecord): RawRecord {
    const sanitized: RawRecord = { ...itinerary };
    if (Array.isArray(itinerary.schedule)) {
      sanitized.schedule = itinerary.schedule.map((day) => {
        if (!day || typeof day !== "object") return day;
        const dayRecord = day as RawRecord;
        if (!Array.isArray(dayRecord.items)) return dayRecord;
        return {
          ...dayRecord,
          items: dayRecord.items.map((item) => {
            if (!item || typeof item !== "object") return item;
            const { image: _image, ...promptItem } = item as RawRecord;
            return promptItem;
          }),
        };
      });
    }
    return sanitized;
  }

  type GeminiRateLimitScope =
    | "model-specific"
    | "project-wide"
    | "daily"
    | "ambiguous";

  type GeminiRateLimitAnalysis = {
    scope: GeminiRateLimitScope;
    quotaCategory: string;
    quotaMetric: string | null;
    quotaId: string | null;
    errorCode: string | null;
  };

  type QuotaViolation = {
    quotaMetric?: unknown;
    quotaId?: unknown;
    quotaDimensions?: unknown;
  };

  function sanitizeQuotaToken(value: unknown): string | null {
    if (typeof value !== "string" && typeof value !== "number") return null;
    const trimmed = String(value).trim();
    if (!trimmed) return null;
    const cleaned = trimmed.replace(/[^a-zA-Z0-9_./:-]/g, "");
    return cleaned ? cleaned.slice(0, 120) : null;
  }

  function extractQuotaViolations(details: unknown): QuotaViolation[] {
    if (!Array.isArray(details)) return [];
    const violations: QuotaViolation[] = [];
    for (const detail of details) {
      if (
        detail &&
        typeof detail === "object" &&
        Array.isArray((detail as { violations?: unknown }).violations)
      ) {
        for (
          const violation of (detail as { violations: unknown[] }).violations
        ) {
          if (violation && typeof violation === "object") {
            violations.push(violation as QuotaViolation);
          }
        }
      }
    }
    return violations;
  }

  function inferQuotaMetricFromText(searchText: string): string | null {
    if (
      /\b(?:input\s+tokens?|tokens?)\s+(?:per|\/)\s*(?:minute|min)\b|\btpm\b/i
        .test(searchText)
    ) {
      return "input_tokens_per_minute";
    }
    if (
      /\brequests?\s+(?:per|\/)\s*(?:minute|min)\b|\brpm\b/i.test(searchText)
    ) {
      return "requests_per_minute";
    }
    if (
      /\b(?:daily|requests?\s+(?:per|\/)\s*day|per[\s_-]*day|rpd)\b/i.test(
        searchText,
      )
    ) {
      return "requests_per_day";
    }
    return null;
  }

  function getGeminiErrorSearchText(errorText: string): string {
    try {
      const parsed = JSON.parse(errorText);
      const error = parsed?.error;
      return [
        error?.message ?? "",
        error?.status ?? "",
        error?.code ?? "",
        JSON.stringify(error?.details ?? ""),
      ].join(" ");
    } catch {
      return errorText;
    }
  }

  /**
   * Classifies a Gemini HTTP 429 response into a safe rate-limit scope and
   * extracts sanitized quota metadata without leaking sensitive contents.
   */
  function analyzeGeminiRateLimit(
    errorText: string,
    model: string,
  ): GeminiRateLimitAnalysis {
    let parsedError: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(errorText) as { error?: unknown };
      if (parsed?.error && typeof parsed.error === "object") {
        parsedError = parsed.error as Record<string, unknown>;
      }
    } catch {
      // Non-JSON error body; fall back to text pattern inspection.
    }

    const searchText = getGeminiErrorSearchText(errorText);
    const errorCode = sanitizeQuotaToken(parsedError?.code);
    const violations = extractQuotaViolations(parsedError?.details);
    const firstViolation = violations[0];
    const quotaMetric = sanitizeQuotaToken(firstViolation?.quotaMetric) ??
      inferQuotaMetricFromText(searchText);
    const quotaId = sanitizeQuotaToken(firstViolation?.quotaId);

    const dailyPattern =
      /\b(?:daily|per[\s_-]*day|rpd)\b|RequestsPerDay|PerDay/i;
    if (
      dailyPattern.test(searchText) ||
      (quotaId !== null && dailyPattern.test(quotaId)) ||
      (quotaMetric !== null && dailyPattern.test(quotaMetric))
    ) {
      return {
        scope: "daily",
        quotaCategory: "daily_quota",
        quotaMetric,
        quotaId,
        errorCode,
      };
    }

    const namesMinuteMetric =
      /\b(?:rpm|tpm)\b|\b(?:requests?|input\s+tokens?|tokens?)\s+(?:per|\/)\s*(?:minute|min)\b|\bper[\s_-]*minute\b|PerMinute/i
        .test(searchText);

    if (violations.length > 0) {
      const normalizedModel = model.toLowerCase();
      let hasModelSpecificViolation = false;
      let hasProjectOnlyViolation = false;

      for (const violation of violations) {
        const vQuotaId = typeof violation.quotaId === "string"
          ? violation.quotaId
          : "";
        const vQuotaMetric = typeof violation.quotaMetric === "string"
          ? violation.quotaMetric
          : "";
        const dimensions =
          violation.quotaDimensions &&
            typeof violation.quotaDimensions === "object"
            ? (violation.quotaDimensions as Record<string, unknown>)
            : null;
        const dimModel = typeof dimensions?.model === "string"
          ? dimensions.model.toLowerCase()
          : "";
        const hasPerModelId = /PerModel/i.test(vQuotaId);
        const hasPerProjectOnlyId = /PerProject/i.test(vQuotaId) &&
          !hasPerModelId;
        const isMinuteViolation = namesMinuteMetric ||
          /PerMinute|RPM|TPM/i.test(`${vQuotaId} ${vQuotaMetric}`);

        if (
          isMinuteViolation &&
          !hasPerProjectOnlyId &&
          (dimModel === normalizedModel ||
            (hasPerModelId && (!dimModel || dimModel === normalizedModel)))
        ) {
          hasModelSpecificViolation = true;
        } else if (hasPerProjectOnlyId || (!dimModel && !hasPerModelId)) {
          hasProjectOnlyViolation = true;
        }
      }

      if (hasModelSpecificViolation && !hasProjectOnlyViolation) {
        const category = quotaMetric === "requests_per_minute" ||
            /RequestsPerMinute/i.test(quotaId ?? "")
          ? "model_specific_rpm"
          : "model_specific_tpm";
        return {
          scope: "model-specific",
          quotaCategory: category,
          quotaMetric,
          quotaId,
          errorCode,
        };
      }

      if (
        hasProjectOnlyViolation ||
        /\bproject[-_\s]*wide\b|\bshared\b|\bper[\s_-]*project\b/i.test(
          searchText,
        )
      ) {
        return {
          scope: "project-wide",
          quotaCategory: "project_wide_quota",
          quotaMetric,
          quotaId,
          errorCode,
        };
      }

      return {
        scope: "ambiguous",
        quotaCategory: "provider_rate_limit",
        quotaMetric,
        quotaId,
        errorCode,
      };
    }

    const hasPerModelScope = /\b(?:per[\s_-]*model|model[\s_-]*specific)\b/i
      .test(searchText);
    const hasFreeTierSharedScope =
      /\bon\s+free\s+tier\b|\bupgrade\s+your\s+tier\b/i.test(searchText);
    const hasProjectScope =
      /\bproject[-_\s]*wide\b|\bshared\b|\bper[\s_-]*project\b/i.test(
        searchText,
      ) || hasFreeTierSharedScope;

    if (hasProjectScope && !hasPerModelScope) {
      return {
        scope: "project-wide",
        quotaCategory: hasFreeTierSharedScope
          ? "free_tier_shared_tpm"
          : "project_wide_quota",
        quotaMetric,
        quotaId,
        errorCode,
      };
    }

    const explicitlyNamesModel = searchText.toLowerCase().includes(
      model.toLowerCase(),
    ) && hasPerModelScope;

    if (explicitlyNamesModel && namesMinuteMetric) {
      const category = quotaMetric === "requests_per_minute"
        ? "model_specific_rpm"
        : "model_specific_tpm";
      return {
        scope: "model-specific",
        quotaCategory: category,
        quotaMetric,
        quotaId,
        errorCode,
      };
    }

    return {
      scope: "ambiguous",
      quotaCategory: "provider_rate_limit",
      quotaMetric,
      quotaId,
      errorCode,
    };
  }

  function classifyGeminiRateLimit(
    errorText: string,
    model: string,
  ): GeminiRateLimitScope {
    return analyzeGeminiRateLimit(errorText, model).scope;
  }

  function isGeminiAuthenticationError(
    status: number,
    errorText: string,
  ): boolean {
    return status === 401 || status === 403 ||
      (
        status === 400 &&
        /\b(?:api[_\s-]*key[_\s-]*invalid|invalid\s+(?:google\s+)?api[_\s-]*key|api[_\s-]*key\s+(?:is\s+)?not\s+valid|unauthenticated)\b/i
          .test(errorText)
      );
  }

  function getRetryAfterRemainingSeconds(
    retryAfterDeadlineMs: number | undefined,
  ): number | undefined {
    if (retryAfterDeadlineMs === undefined) return undefined;
    return Math.max(
      1,
      Math.ceil((retryAfterDeadlineMs - Date.now()) / 1000),
    );
  }

  function cleanDestination(destination: string): string {
    return destination.replace(/[^a-zA-Z0-9\s-]/g, " ").replace(/\s+/g, " ")
      .trim();
  }

  function getCatalogLocationParts(location: string | null): string[] {
    if (!location) return [];

    return location
      .split(/[,;|/]/)
      .map((part) => part.trim())
      .filter((part) =>
        part &&
        !/^(?:\d{4,6}\s+)?(?:metro manila|national capital region|ncr|philippines)$/i
          .test(part)
      );
  }

  function getCatalogLocationLabel(location: string | null): string | null {
    const parts = getCatalogLocationParts(location);
    return parts[parts.length - 1] ?? null;
  }

  function isCountryLevelDestination(value: string): boolean {
    return /^(?:the\s+)?(?:philippines|ph|pilipinas|nationwide|anywhere(?:\s+in\s+(?:the\s+)?philippines)?)$/i
      .test(cleanDestination(value));
  }

  function normalizeDestinationVariants(destination: string): string[] {
    const cleaned = cleanDestination(destination);
    if (!cleaned) return [];

    const variants = new Set<string>([cleaned]);
    const stripped = cleaned
      .replace(/\b(?:city|province|municipality|island|region)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();

    if (stripped && stripped.length >= 2) {
      variants.add(stripped);
    }

    return Array.from(variants);
  }

  function normalizeDestinationForMatch(value: string): string {
    return cleanDestination(value).toLowerCase()
      .replace(/^(?:city|province|municipality)\s+of\s+/, "")
      .replace(/\b(?:city|province|municipality|island|region)\b/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function hotelMatchesDestination(
    hotel: ItineraryHotel,
    destination: { city?: string | null; province?: string | null },
  ): boolean {
    const destinationCity = normalizeDestinationForMatch(
      destination.city ?? "",
    );
    const destinationProvince = normalizeDestinationForMatch(
      destination.province ?? "",
    );
    const hotelCity = normalizeDestinationForMatch(hotel.city ?? "");
    const hotelProvince = normalizeDestinationForMatch(hotel.province ?? "");

    if (destinationCity && destinationProvince) {
      return hotelCity === destinationCity &&
        hotelProvince === destinationProvince;
    }
    if (destinationCity) return hotelCity === destinationCity;
    if (destinationProvince) return hotelProvince === destinationProvince;
    return false;
  }

  function hotelMatchesAnyDestination(
    hotel: ItineraryHotel,
    destinations: ItinerarySpot[],
  ): boolean {
    return destinations.some((destination) =>
      hotelMatchesDestination(hotel, destination)
    );
  }

  function matchesDestinationCityOrProvince(
    record: {
      city?: string | null;
      province?: string | null;
      location?: string | null;
    },
    variants: string[],
  ): boolean {
    const normalizedVariants = variants.map(normalizeDestinationForMatch);
    return [record.city, record.province, getCatalogLocationLabel(
      record.location ?? null,
    )].some((field) =>
      field !== null && field !== undefined &&
      normalizedVariants.includes(normalizeDestinationForMatch(field))
    );
  }

  function locationSupportsDestination(
    record: { location?: string | null },
    variants: string[],
  ): boolean {
    const locations = getCatalogLocationParts(record.location ?? null)
      .map(normalizeDestinationForMatch);
    return variants.some((variant) => {
      const normalizedVariant = normalizeDestinationForMatch(variant);
      return normalizedVariant.length > 0 &&
        locations.some((location) =>
          location === normalizedVariant ||
          (` ${location} `).includes(` ${normalizedVariant} `)
        );
    });
  }

  function filterCatalogSpotsByLocation(
    spots: ItinerarySpot[],
    destination: string,
  ): ItinerarySpot[] {
    const variants = destination.split(",")
      .flatMap((part) => normalizeDestinationVariants(part))
      .map(normalizeDestinationForMatch)
      .filter(Boolean);

    return spots.filter((spot) =>
      variants.some((variant) =>
        [spot.city, spot.province, ...getCatalogLocationParts(spot.location ?? null)]
          .some((value) =>
            normalizeDestinationForMatch(value ?? "") === variant
          )
      )
    );
  }

  function matchCatalogAttractionByName(
    spots: ItinerarySpot[],
    destination: string,
  ): ItinerarySpot[] {
    const target = normalizeDestinationForMatch(destination);
    if (!target) return [];

    const exactMatches = spots.filter(
      (spot) => normalizeDestinationForMatch(spot.name) === target,
    );
    if (exactMatches.length) return exactMatches;

    if (target.length < 5) return [];
    return spots.filter((spot) =>
      normalizeDestinationForMatch(spot.name).includes(target)
    );
  }

  function buildDestinationOrFilter(
    variants: string[],
    destination?: string,
  ): string {
    const destinationParts = destination?.split(",").map(cleanDestination)
      .filter(Boolean) ?? [];
    if (destinationParts.length === 2) {
      const [city, province] = destinationParts.map((part) =>
        part.replace(/[,%()]/g, "").trim()
      );
      if (city && province) {
        return `and(city.ilike.${city},province.ilike.${province})`;
      }
    }

    const clauses: string[] = [];
    for (const variant of variants) {
      const safe = variant.replace(/[,%()]/g, "").trim();
      if (!safe) continue;
      clauses.push(
        `city.ilike.${safe}`,
        `province.ilike.${safe}`,
      );
    }
    return clauses.join(",");
  }

  function buildHotelDestinationOrFilter(
    destinations: ItinerarySpot[],
  ): string {
    const clauses = new Set<string>();
    for (const destination of destinations) {
      const city = destination.city?.replace(/[,%()]/g, "").trim();
      const province = destination.province?.replace(/[,%()]/g, "").trim();
      if (city && province) {
        clauses.add(`and(city.ilike.${city},province.ilike.${province})`);
      } else if (city) {
        clauses.add(`city.ilike.${city}`);
      } else if (province) {
        clauses.add(`province.ilike.${province}`);
      }
    }
    return Array.from(clauses).join(",");
  }

  function hasExplicitMultiDestinationIntent(prompt: string): boolean {
    return /\b(multi[-\s]?city|multiple destinations|more than one destination|island hopping across|two[-\s]?cities?|(?:two|2|both|multiple)\s+(?:cities|provinces|destinations)|and\s+(?:cebu|palawan|baguio|boracay|siargao|bohol|davao|iloilo|vigan))\b/i
      .test(prompt);
  }

  function hasPotentialDestinationConjunction(prompt: string): boolean {
    return /\b(?:in|to|for|around|near|across|between|visit|visiting|explore|exploring)\s+(?:the\s+)?[a-z][a-z\s-]{1,40}?\s+and\b/i
      .test(prompt) ||
      /\b(?:two|2|both|multiple)\s+(?:cities|provinces|destinations)\b/i.test(
        prompt,
      );
  }

  function isSimpleGreeting(prompt: string): boolean {
    return /^(?:(?:hi|hello|hey)(?:\s+there)?|good morning|good afternoon|good evening)[!.?]*$/i
      .test(prompt.trim());
  }

  function explicitlyRequestsGeneralSuggestions(prompt: string): boolean {
    return /\b(?:general\s+(?:travel\s+)?(?:suggestions?|ideas?|recommendations?|attractions?)|(?:suggestions?|recommendations?)\s+outside\s+(?:the\s+)?(?:catalog|available list)|(?:suggest|recommend)\s+(?:places|attractions|destinations)\s+outside\s+(?:the\s+)?(?:catalog|available list))\b/i
      .test(prompt);
  }

  function buildGeneralSuggestionsReply(
    reply: unknown,
    destination: string,
  ): string {
    const fallback = destination
      ? `I don't have active catalog attractions for ${destination}. I can still share general inspiration, clearly marked as not currently listed in the catalog.`
      : "I don't have active catalog attractions to recommend right now. I can still share general inspiration, clearly marked as not currently listed in the catalog.";
    const safeReply = sanitizeUserFacingReply(reply, fallback);
    if (/not currently listed in the catalog|not listed in the catalog/i.test(safeReply)) {
      return safeReply;
    }
    return `These are general ideas and are not currently listed in the catalog; details and booking availability are unconfirmed. ${safeReply}`;
  }

  function containsInternalDisclosure(text: string): boolean {
    return /\b(?:database|supabase|backend|software|systems?|internal|apis?|edge functions?|functions?|queries?|retrieval|records?|tables?|gemini|models?|credentials?|configurations?|prompts?|endpoints?|sql|environment variables?|data sources?|ids?|ai)\b/i
      .test(text);
  }

  function sanitizeUserFacingReply(
    reply: unknown,
    fallback: string,
  ): string {
    const text = typeof reply === "string" ? reply.trim() : "";
    if (text && !containsInternalDisclosure(text)) return text;
    if (!containsInternalDisclosure(fallback)) return fallback;
    return "I can help with Philippine travel planning. What kind of trip are you planning?";
  }

  function buildUnavailableDestinationReply(destination: string): string {
    const location = destination.trim();
    const fallback = location && !containsInternalDisclosure(location)
      ? `I can't create an itinerary for ${location} right now. Would you like to explore another Philippine destination instead?`
      : "I can't create an itinerary for that destination right now. Would you like to explore another Philippine destination instead?";
    return sanitizeUserFacingReply("", fallback);
  }

  function getImmediateAssistantReply(prompt: string): string | null {
    const normalized = prompt.trim().replace(/[.!?]+$/, "").trim();

    if (isSimpleGreeting(normalized)) {
      return "Hello! I can help plan a trip in the Philippines. Tell me where you'd like to go, how long you'll be traveling, or what experiences you enjoy.";
    }

    if (/^(?:thank you|thanks|thanks a lot|many thanks)$/i.test(normalized)) {
      return "You're very welcome! If you'd like, tell me where you want to go and I can help plan your trip.";
    }

    const capabilityReply =
      "I can help you choose from currently listed attractions, plan an itinerary around your interests and budget, and find a suitable place to stay. What kind of trip are you planning?";
    if (
      /^(?:what can you do|how can you help me|what are your features|how do you work)\??$/i
        .test(normalized)
    ) {
      return capabilityReply;
    }

    if (
      /^(?:what|where|which|how|do you|are you|tell me about|can you explain|could you explain)\b/i
        .test(normalized) &&
      /\b(?:database|supabase|backend|apis?|system|model|internal|credentials?|configuration|data sources?|recommendations?|retrieval|artificial intelligence|ai)\b/i
        .test(normalized)
    ) {
      return capabilityReply;
    }

    if (
      /^(?:help me plan (?:a |my )?trip|plan (?:a |my )?trip)$/i.test(normalized)
    ) {
      return "Absolutely! Where in the Philippines would you like to go, how many days do you have, and what's your approximate budget or preferred experience?";
    }

    return null;
  }

  function isItineraryFollowUpPrompt(prompt: string): boolean {
    return /\b(?:make it|change day \d+|change (?:the )?(?:itinerary|hotel|budget)|update (?:it|the itinerary)|modify (?:it|the itinerary)|adjust (?:it|the itinerary|the budget)|shorten (?:it|the trip|the itinerary)|lengthen (?:it|the trip|the itinerary)|add another (?:day|destination)|replace (?:the )?hotel|swap (?:the )?hotel|make the trip (?:shorter|longer))\b/i
      .test(prompt);
  }

  function extractDestinationFromPrompt(prompt: string): string {
    const cleanedPrompt = prompt.trim();

    const cityProvinceMatch = cleanedPrompt.match(
      /\b(?:in|to|around|near|visit|visiting|explore|exploring)\s+(?:the\s+)?([a-zA-Z][a-zA-Z\s-]{1,40}?),\s*([a-zA-Z][a-zA-Z\s-]{1,40}?)(?=\s+(?:using|with|for|on|from|and|under|within|this|next|trip|itinerary|tour|getaway|vacation|holiday|budget|please|that|where|which|about)\b|[.!?]|$)/i,
    );
    if (cityProvinceMatch?.[1] && cityProvinceMatch[2]) {
      const city = cleanDestination(cityProvinceMatch[1]);
      const province = cleanDestination(cityProvinceMatch[2]);
      if (city && province && !isCountryLevelDestination(province)) {
        return `${city}, ${province}`;
      }
      if (city) return city;
    }

    // Check explicit preposition patterns first, stopping before common travel/filler words.
    const prepMatch = cleanedPrompt.match(
      /\b(?:in|to|around|near|visit|visiting|explore|exploring)\s+(?:the\s+)?([a-zA-Z][a-zA-Z\s-]{1,40}?)(?=\s+(?:with|for|on|from|and|to|under|within|this|next|trip|itinerary|tour|getaway|vacation|holiday|budget|please|that|where|which|about|beaches?|coasts?|islands?|oceans?|seas?|mountains?|hiking|trekking|adventure|adventurous|outdoors?|camping|heritage|history|historical|culture|cultural|nature|wildlife|food|culinary|cuisine|diving|snorkeling|surfing|relaxation|relaxing|family|romantic)\b|[,.!?]|$)/i,
    );

    if (prepMatch?.[1]) {
      const candidate = cleanDestination(prepMatch[1]);
      if (candidate) return candidate;
    }

    if (/\b(?:the\s+)?philippines\b/i.test(cleanedPrompt)) {
      return "Philippines";
    }

    return "";
  }

  function resolveDestinationIntent(
    prompt: string,
    currentItinerary: RawRecord | null,
  ): {
    mode: "specific" | "country";
    destination: string;
    useCurrentItinerary: boolean;
  } {
    if (
      hasExplicitMultiDestinationIntent(prompt) ||
      hasPotentialDestinationConjunction(prompt)
    ) {
      return {
        mode: "country",
        destination: "",
        useCurrentItinerary: false,
      };
    }

    const promptDest = extractDestinationFromPrompt(prompt);

    if (promptDest) {
      if (isCountryLevelDestination(promptDest)) {
        return {
          mode: "country",
          destination: "Philippines",
          useCurrentItinerary: false,
        };
      }
      return {
        mode: "specific",
        destination: promptDest,
        useCurrentItinerary: false,
      };
    }

    // Only clear itinerary edits inherit the current itinerary; greetings and new questions do not.
    if (
      isItineraryFollowUpPrompt(prompt) &&
      typeof currentItinerary?.destination === "string" &&
      currentItinerary.destination.trim()
    ) {
      const currentDest = currentItinerary.destination.split(",")
        .map(cleanDestination)
        .filter(Boolean)
        .join(", ");
      if (currentDest && !isCountryLevelDestination(currentDest)) {
        return {
          mode: "specific",
          destination: currentDest,
          useCurrentItinerary: true,
        };
      }
    }

    return {
      mode: "country",
      destination: "",
      useCurrentItinerary: false,
    };
  }

  type TripPreferences = {
    days: number | null;
    budget: number | null;
    keywords: string[];
  };

  function extractTripPreferences(prompt: string): TripPreferences {
    const daysMatch = prompt.match(/\b(\d{1,2})\s*[-\s]?days?\b/i);
    const days = daysMatch ? Number(daysMatch[1]) : null;

    let budget: number | null = null;
    const kBudgetMatch = prompt.match(
      /(?:\u20B1|php|p|under|budget(?:\s+of)?|within)?\s*(\d+(?:\.\d+)?)\s*k\b/i,
    );
    const numBudgetMatch = prompt.match(
      /(?:\u20B1|php)\s*([\d,]+)|\b([\d,]+)\s*(?:pesos?|php)\b|\b([\d,]{4,})\b/i,
    );
    if (kBudgetMatch) {
      budget = Math.round(Number(kBudgetMatch[1]) * 1000);
    } else if (numBudgetMatch) {
      const raw = (
        numBudgetMatch[1] || numBudgetMatch[2] || numBudgetMatch[3] || ""
      ).replace(/,/g, "");
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) budget = parsed;
    }

    const preferenceTerms = new Set([
      "beach",
      "beaches",
      "coast",
      "coastal",
      "island",
      "islands",
      "ocean",
      "sea",
      "mountain",
      "mountains",
      "hiking",
      "trekking",
      "adventure",
      "adventurous",
      "outdoor",
      "outdoors",
      "camping",
      "heritage",
      "history",
      "historical",
      "culture",
      "cultural",
      "museum",
      "architecture",
      "church",
      "religious",
      "nature",
      "wildlife",
      "eco",
      "ecotourism",
      "forest",
      "waterfall",
      "waterfalls",
      "park",
      "parks",
      "food",
      "culinary",
      "cuisine",
      "restaurant",
      "restaurants",
      "foodie",
      "foodies",
      "diving",
      "scuba",
      "snorkeling",
      "surfing",
      "kayaking",
      "relax",
      "relaxing",
      "relaxation",
      "spa",
      "wellness",
      "resort",
      "resorts",
      "family",
      "kids",
      "romantic",
      "photography",
      "shopping",
      "nightlife",
      "urban",
      "festival",
      "festivals",
      "art",
      "arts",
    ]);

    const keywords = Array.from(
      new Set(
        prompt
          .toLowerCase()
          .replace(/[^a-z\s]/g, " ")
          .split(/\s+/)
          .filter((word) => preferenceTerms.has(word)),
      ),
    );

    return { days, budget, keywords };
  }

  function getDestinationKey(
    spot: {
      city?: string | null;
      province?: string | null;
      location?: string | null;
    },
  ): string {
    const city = (spot.city ?? "").trim();
    const province = (spot.province ?? "").trim();
    if (
      city && province && !city.toLowerCase().includes(province.toLowerCase())
    ) {
      return `${city}, ${province}`;
    }
    return city || province ||
      getCatalogLocationLabel(spot.location ?? null) || "Philippines";
  }

  function matchPromptDestinationInRecords(
    prompt: string,
    spots: ItinerarySpot[],
  ): string | null {
    const lowerPrompt = ` ${prompt.toLowerCase().replace(/[^a-z0-9\s-]/g, " ")} `;
    const candidates = new Set<string>();

    for (const spot of spots) {
      for (
        const field of [
          spot.city,
          spot.province,
          getCatalogLocationLabel(spot.location ?? null),
          spot.name,
        ]
      ) {
        if (!field) continue;
        for (const variant of normalizeDestinationVariants(field)) {
          if (variant.length >= 3) candidates.add(variant);
        }
      }
    }

    // Prefer longer/more specific matches first.
    const sorted = Array.from(candidates).sort((a, b) => b.length - a.length);
    for (const candidate of sorted) {
      const token = candidate.toLowerCase();
      if (lowerPrompt.includes(` ${token} `)) {
        return candidate;
      }
    }
    return null;
  }

  function groupSpotsByDestination(
    spots: ItinerarySpot[],
  ): Map<string, ItinerarySpot[]> {
    const groups = new Map<string, ItinerarySpot[]>();
    for (const spot of spots) {
      const key = getDestinationKey(spot);
      const group = groups.get(key) ?? [];
      group.push(spot);
      groups.set(key, group);
    }
    return groups;
  }

  type DestinationScope = {
    name: string;
    field: "city" | "province";
    spots: ItinerarySpot[];
    normalizedName: string;
  };

  type PromptDestinationGroups = {
    destinations: DestinationScope[];
    ambiguous: boolean;
  };

  function hasDestinationFieldQualifier(
    prompt: string,
    name: string,
    field: "city" | "province",
  ): boolean {
    const token = normalizeDestinationForMatch(name).replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&",
    );
    if (!token) return false;
    const qualifier = field === "city" ? "city" : "provinces?";
    const pluralQualifier = field === "city" ? "cities" : "provinces";
    const hasPluralQualifier = new RegExp(
      `\\b${pluralQualifier}\\b`,
      "i",
    ).test(prompt);
    return new RegExp(
      `\\b${token}\\s+${qualifier}\\b|\\b${qualifier}\\s+(?:of\\s+)?${token}\\b`,
      "i",
    ).test(prompt) || hasPluralQualifier;
  }

  function matchPromptDestinationGroups(
    prompt: string,
    groups: Map<string, ItinerarySpot[]>,
  ): PromptDestinationGroups {
    const lowerPrompt = ` ${prompt.toLowerCase().replace(/[^a-z0-9\s-]/g, " ")} `;
    const scopes = new Map<string, DestinationScope>();
    const spotsById = new Map<string, ItinerarySpot>();

    for (const spots of groups.values()) {
      for (const spot of spots) {
        spotsById.set(String(spot.id), spot);
      }
    }

    for (const spot of spotsById.values()) {
      const fields = [
        { field: "city" as const, name: spot.city },
        { field: "province" as const, name: spot.province },
      ];
      if (!spot.city && !spot.province) {
        fields.push({
          field: "city",
          name: getCatalogLocationLabel(spot.location ?? null) ?? undefined,
        });
      }

      for (const { field, name: rawName } of fields) {
        const name = rawName?.trim();
        const normalizedName = normalizeDestinationForMatch(name ?? "");
        if (!name || normalizedName.length < 3) continue;

        const key = `${field}:${normalizedName}`;
        const scope = scopes.get(key) ?? {
          name,
          field,
          spots: [],
          normalizedName,
        };
        scope.spots.push(spot);
        scopes.set(key, scope);
      }
    }

    const mentioned = Array.from(scopes.values()).filter((scope) =>
      lowerPrompt.includes(` ${scope.normalizedName} `)
    );
    const resolved: DestinationScope[] = [];
    const normalizedNames = new Set(
      mentioned.map((scope) => scope.normalizedName),
    );

    for (const normalizedName of normalizedNames) {
      const sameName = mentioned.filter((scope) =>
        scope.normalizedName === normalizedName
      );
      const cityScope = sameName.find((scope) => scope.field === "city");
      const provinceScope = sameName.find((scope) => scope.field === "province");
      const cityQualified = cityScope
        ? hasDestinationFieldQualifier(prompt, cityScope.name, "city")
        : false;
      const provinceQualified = provinceScope
        ? hasDestinationFieldQualifier(prompt, provinceScope.name, "province")
        : false;

      if (cityScope && !provinceQualified) {
        const cityProvinces = new Set(
          cityScope.spots.map((spot) =>
            normalizeDestinationForMatch(spot.province ?? "")
          ).filter(Boolean),
        );
        if (cityProvinces.size > 1) {
          return { destinations: [], ambiguous: true };
        }
      }

      if (cityScope && provinceScope) {
        if (cityQualified && !provinceQualified) {
          resolved.push(cityScope);
          continue;
        }
        if (provinceQualified && !cityQualified) {
          resolved.push(provinceScope);
          continue;
        }

        return { destinations: [], ambiguous: true };
      }

      const scope = cityScope ?? provinceScope;
      if (scope) resolved.push(scope);
    }

    const deduplicated: DestinationScope[] = [];
    for (const scope of resolved) {
      const ids = new Set(scope.spots.map((spot) => String(spot.id)));
      const duplicate = deduplicated.some((existing) => {
        const existingIds = new Set(
          existing.spots.map((spot) => String(spot.id)),
        );
        return ids.size === existingIds.size &&
          Array.from(ids).every((id) => existingIds.has(id));
      });
      if (!duplicate) deduplicated.push(scope);
    }

    for (let i = 0; i < deduplicated.length; i++) {
      const leftIds = new Set(
        deduplicated[i].spots.map((spot) => String(spot.id)),
      );
      for (let j = i + 1; j < deduplicated.length; j++) {
        if (
          deduplicated[j].spots.some((spot) => leftIds.has(String(spot.id)))
        ) {
          return { destinations: [], ambiguous: true };
        }
      }
    }

    return { destinations: deduplicated, ambiguous: false };
  }

  function resolveDestinationSpotScope(
    spots: ItinerarySpot[],
    destination: string,
  ): DestinationScope | null | "ambiguous" {
    const destinationParts = destination.split(",").map(cleanDestination)
      .filter(Boolean);
    if (destinationParts.length === 2) {
      const [city, province] = destinationParts.map(
        normalizeDestinationForMatch,
      );
      const matchingSpots = spots.filter((spot) =>
        normalizeDestinationForMatch(spot.city ?? "") === city &&
        normalizeDestinationForMatch(spot.province ?? "") === province
      );
      if (!matchingSpots.length) return null;
      return {
        name: getDestinationKey(matchingSpots[0]),
        field: "city",
        spots: matchingSpots,
        normalizedName: city,
      };
    }

    const result = matchPromptDestinationGroups(
      destination,
      groupSpotsByDestination(spots),
    );
    if (result.ambiguous || result.destinations.length > 1) return "ambiguous";
    if (result.destinations[0]) return result.destinations[0];

    const namedAttractions = matchCatalogAttractionByName(spots, destination);
    if (namedAttractions.length > 1) return "ambiguous";
    if (namedAttractions.length === 1) {
      return {
        name: namedAttractions[0].name,
        field: "city",
        spots: namedAttractions,
        normalizedName: normalizeDestinationForMatch(
          namedAttractions[0].name,
        ),
      };
    }
    return null;
  }

  function selectDestinationScopeSpots(
    scope: DestinationScope,
    limit: number,
  ): ItinerarySpot[] {
    if (scope.field === "city") return scope.spots.slice(0, limit);

    const cityGroups = groupSpotsByDestination(scope.spots);
    const selected = Array.from(cityGroups.values()).map((group) => group[0])
      .slice(0, limit);
    const selectedIds = new Set(selected.map((spot) => String(spot.id)));
    return [
      ...selected,
      ...scope.spots.filter((spot) => !selectedIds.has(String(spot.id))),
    ].slice(0, limit);
  }

  function selectSingleCountryDestination(
    spots: ItinerarySpot[],
    hotels: ItineraryHotel[],
    prefs: TripPreferences,
    prompt: string,
  ): {
    selectedDestination: string | null;
    selectedSpots: ItinerarySpot[];
    selectedHotels: ItineraryHotel[];
    clarificationReply: string | null;
  } {
    const multiDestRequested = hasExplicitMultiDestinationIntent(prompt);

    const groups = groupSpotsByDestination(spots);

    if (groups.size === 0) {
      return {
        selectedDestination: null,
        selectedSpots: [],
        selectedHotels: [],
        clarificationReply:
          "I can't suggest a destination right now. Please try again later.",
      };
    }

    // If the user gave no duration, no budget, and no preference keywords for a broad
    // country-wide prompt, ask a clarification question instead of guessing.
    const hasEssentialDetails = prefs.days !== null ||
      prefs.budget !== null ||
      prefs.keywords.length > 0;

    if (!hasEssentialDetails && !multiDestRequested) {
      return {
        selectedDestination: null,
        selectedSpots: [],
        selectedHotels: [],
        clarificationReply:
          "I'd love to help plan your Philippine trip. How many days will you be traveling, what's your approximate budget, and what experiences do you enjoy, such as beaches, mountains, heritage, or food?",
      };
    }

    const perNightBudgetCap = prefs.budget && prefs.days && prefs.days > 0
      ? (prefs.budget * 0.65) / prefs.days
      : prefs.budget
      ? prefs.budget * 0.5
      : null;

    const scoredGroups = Array.from(groups.entries()).map(([dest, destSpots]) => {
      let score = 0;
      let prefMatches = 0;

      if (prefs.keywords.length > 0) {
        const textBlob = destSpots
          .map((s) =>
            `${s.city ?? ""} ${s.province ?? ""} ${s.location ?? ""} ${
              s.category ?? ""
            } ${s.description ?? ""} ${s.name}`
          )
          .join(" ")
          .toLowerCase();
        for (const kw of prefs.keywords) {
          if (textBlob.includes(kw)) {
            score += 4;
            prefMatches++;
          }
        }
      }

      // Duration fit: reward destinations with enough spots for the requested days.
      if (prefs.days && prefs.days > 0) {
        const targetSpots = Math.min(prefs.days * 2, 10);
        score += Math.min(destSpots.length, targetSpots);
        if (destSpots.length < Math.min(prefs.days, 3)) {
          score -= 3;
        }
      } else {
        score += Math.min(destSpots.length, 6);
      }

      const destHotels = hotels.filter((hotel) =>
        hotelMatchesAnyDestination(hotel, destSpots)
      );

      const minHotelPrice = destHotels
        .map((h) => getNumericValue(h.price_min))
        .filter((p): p is number => p !== null && p > 0)
        .sort((a, b) => a - b)[0] ?? null;

      if (perNightBudgetCap !== null && minHotelPrice !== null) {
        if (minHotelPrice <= perNightBudgetCap) {
          score += 4;
        } else {
          score -= 4;
        }
      }

      const knownPrices = destSpots
        .map((spot) => getNumericValue(spot.price))
        .filter((price): price is number => price !== null);
      const avgPrice = knownPrices.length
        ? knownPrices.reduce((sum, price) => sum + price, 0) /
          knownPrices.length
        : null;

      if (
        prefs.budget !== null &&
        avgPrice !== null &&
        avgPrice > prefs.budget * 0.1
      ) {
        score -= 2;
      }

      return { dest, destSpots, destHotels, minHotelPrice, prefMatches, score };
    });

    scoredGroups.sort((a, b) =>
      b.score - a.score ||
      b.destSpots.length - a.destSpots.length ||
      a.dest.localeCompare(b.dest)
    );

    const destinationMatches = matchPromptDestinationGroups(prompt, groups);
    if (destinationMatches.ambiguous) {
      return {
        selectedDestination: null,
        selectedSpots: [],
        selectedHotels: [],
        clarificationReply:
          "I found more than one place with that name. Could you specify the city or municipality and province?",
      };
    }
    const multipleDestinationsRequested = multiDestRequested ||
      destinationMatches.destinations.length > 1;

    // Unless the user explicitly asked for multiple destinations, select ONE best-fit destination group.
    if (multipleDestinationsRequested) {
      const requestedDestinations = destinationMatches.ambiguous
        ? []
        : destinationMatches.destinations;

      if (requestedDestinations.length !== 2) {
        return {
          selectedDestination: null,
          selectedSpots: [],
          selectedHotels: [],
          clarificationReply:
            "I couldn't confidently identify both places. Which two cities or provinces would you like to visit?",
        };
      }

      const combinedSpots = requestedDestinations.flatMap((scope) =>
        selectDestinationScopeSpots(scope, 8)
      );
      const combinedHotels = hotels.filter((hotel) =>
        hotelMatchesAnyDestination(hotel, combinedSpots)
      );
      return {
        selectedDestination: requestedDestinations.map((scope) => scope.name)
          .join(" & "),
        selectedSpots: combinedSpots.slice(0, MAX_DESTINATION_SPOTS),
        selectedHotels: combinedHotels.slice(0, MAX_DESTINATION_HOTELS),
        clarificationReply: null,
      };
    }

    const best = scoredGroups[0];
    if (!best || best.destSpots.length === 0) {
      return {
        selectedDestination: null,
        selectedSpots: [],
        selectedHotels: [],
        clarificationReply:
          "I don't have enough details to build a realistic itinerary yet. Could you specify a preferred city or province?",
      };
    }

    // Filter hotels to those that fit the budget if a budget was provided; never force an unaffordable hotel.
    const suitableHotels = perNightBudgetCap !== null
      ? best.destHotels.filter((h) => {
        const price = getNumericValue(h.price_min);
        return price === null || price <= perNightBudgetCap * 1.25;
      })
      : best.destHotels;

    return {
      selectedDestination: best.dest,
      selectedSpots: best.destSpots.slice(0, MAX_DESTINATION_SPOTS),
      selectedHotels: suitableHotels.slice(0, MAX_DESTINATION_HOTELS),
      clarificationReply: null,
    };
  }

  async function fetchActiveRecordsPaged<T>(
    supabase: SupabaseClient,
    table: "hotels",
    selectCols: string,
    maxRows: number,
  ): Promise<T[]> {
    const results: T[] = [];
    let offset = 0;

    while (results.length < maxRows) {
      const end = Math.min(offset + COUNTRY_PAGE_SIZE - 1, maxRows - 1);
      const { data, error } = await supabase
        .from(table)
        .select(selectCols)
        .eq("is_active", true)
        .order("city", { ascending: true })
        .order("id", { ascending: true })
        .range(offset, end);

      if (error) {
        throw new AppError(
          500,
          "I'm having trouble preparing travel suggestions right now. Please try again shortly.",
          `Failed to fetch ${table}: ${error.message}`,
        );
      }

      const page = (data ?? []) as T[];
      results.push(...page);

      if (page.length < COUNTRY_PAGE_SIZE) {
        break;
      }
      offset += COUNTRY_PAGE_SIZE;
    }

    return results;
  }

  async function fetchActiveCatalogSpots(
    supabase: SupabaseClient,
  ): Promise<ItinerarySpot[]> {
    const spotsById = new Map<string, ItinerarySpot>();
    let offset = 0;

    while (true) {
      const { data, error } = await supabase
        .from("catalog")
        .select("*")
        .eq("status", "active")
        .order("title", { ascending: true })
        .range(offset, offset + COUNTRY_PAGE_SIZE - 1);

      if (error) {
        throw new AppError(
          500,
          "I'm having trouble preparing travel suggestions right now. Please try again shortly.",
          `Failed to fetch active catalog attractions: ${error.message}`,
        );
      }

      const page = (data ?? []) as RawRecord[];
      for (const record of page) {
        if (record.status !== "active") continue;
        const spot = mapCatalogSpot(record);
        if (!spot) {
          console.warn("Skipping active catalog row without a valid id or title.");
          continue;
        }
        spotsById.set(String(spot.id), spot);
      }

      if (page.length < COUNTRY_PAGE_SIZE) break;
      offset += COUNTRY_PAGE_SIZE;
    }

    return Array.from(spotsById.values());
  }

  function getGeminiText(data: GeminiInteractionResponse): string {
    if (typeof data.output_text === "string" && data.output_text.trim()) {
      return data.output_text.trim();
    }

    const textParts: string[] = [];

    for (const step of data.steps ?? []) {
      for (const part of step.content ?? []) {
        if (typeof part.text === "string" && part.text.trim()) {
          textParts.push(part.text);
        }
      }
    }

    return textParts.join("\n").trim();
  }

  function parseGeminiJSON(text: string): GeminiItineraryOutput {
    const cleaned = text
      .trim()
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/, "")
      .replace(/\s*```$/, "")
      .trim();

    try {
      return JSON.parse(cleaned);
    } catch {
      // Fallback: extract the outermost JSON object if extra prose surrounded it.
      const firstBrace = cleaned.indexOf("{");
      const lastBrace = cleaned.lastIndexOf("}");
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      }
      throw new Error("Response is not valid JSON.");
    }
  }

  async function callGeminiWithRetry(
    requestId: string,
    payload: Record<string, unknown>,
    apiKey: string,
    dependencies: {
      fetcher?: typeof fetch;
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ): Promise<{ response: Response; model: string }> {
    const retryDelays = [1500, 3000];
    const fetcher = dependencies.fetcher ?? fetch;
    const wait = dependencies.sleep ?? sleep;
    let totalAttempts = 0;
    let lastDebugError = "Gemini request failed.";
    let lastStatus = 503;
    let retryAfterDeadlineMs: number | undefined;
    let sawModelSpecificRateLimit = false;
    let modelRateLimitDebug = "";

    for (let modelIndex = 0; modelIndex < GEMINI_MODELS.length; modelIndex++) {
      const model = GEMINI_MODELS[modelIndex];
      let tryFallback = false;
      let fallbackReason = "temporary provider failure";
      for (
        let attempt = 0;
        attempt < MAX_ATTEMPTS_PER_MODEL &&
        totalAttempts < MAX_TOTAL_GEMINI_ATTEMPTS;
        attempt++
      ) {
        totalAttempts++;
        console.log(
          `[${requestId}] Gemini request: model=${model}, attempt=${totalAttempts}/${MAX_TOTAL_GEMINI_ATTEMPTS}`,
        );

        const controller = new AbortController();
        const timeoutId = setTimeout(
          () => controller.abort(),
          GEMINI_TIMEOUT_MS,
        );

        let response: Response;

        try {
          response = await fetcher(GEMINI_API_URL, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey,
            },
            body: JSON.stringify({
              ...payload,
              model,
            }),
            signal: controller.signal,
          });
        } catch (error) {
          const isTimeout = error instanceof Error && error.name === "AbortError";
          lastStatus = 503;
          lastDebugError =
            `Gemini ${isTimeout ? "request timed out" : "network request failed"} for model ${model}.`;

          console.error(
            `[${requestId}] ${isTimeout ? "[GEMINI_TIMEOUT]" : "[GEMINI_API_UNAVAILABLE]"} model=${model}`,
          );

          if (totalAttempts < MAX_TOTAL_GEMINI_ATTEMPTS) {
            await wait(retryDelays[Math.min(totalAttempts - 1, retryDelays.length - 1)]);
          }
          if (
            attempt < MAX_ATTEMPTS_PER_MODEL - 1 &&
            totalAttempts < MAX_TOTAL_GEMINI_ATTEMPTS
          ) {
            continue;
          }
          fallbackReason = isTimeout ? "request timeout" : "network failure";
          tryFallback = true;
          break;
        } finally {
          clearTimeout(timeoutId);
        }

        if (response.ok) {
          console.log(
            `[${requestId}] Gemini request succeeded using model=${model}`,
          );
          return { response, model };
        }

        const errorText = await response.text();
        lastStatus = response.status;
        if (isGeminiAuthenticationError(response.status, errorText)) {
          lastDebugError =
            `Gemini authentication failed for model ${model} with HTTP ${response.status}.`;
          console.error(
            `[${requestId}] [GEMINI_AUTHENTICATION_ERROR] model=${model}, status=${response.status}, fallback_attempted=false`,
          );
          throw new AppError(
            424,
            "The itinerary service could not verify its access. Please contact support.",
            lastDebugError,
          );
        }

        if (response.status === 429) {
          const rateAnalysis = analyzeGeminiRateLimit(errorText, model);
          const scope = rateAnalysis.scope;
          const retryAfterSeconds = extractRetryAfterSeconds(
            response,
            errorText,
          );
          if (retryAfterSeconds !== undefined) {
            retryAfterDeadlineMs = Math.max(
              retryAfterDeadlineMs ?? 0,
              Date.now() + retryAfterSeconds * 1000,
            );
          }
          const remainingRetryAfterSeconds = getRetryAfterRemainingSeconds(
            retryAfterDeadlineMs,
          );
          const willAttemptFallback = scope === "model-specific" &&
            totalAttempts < MAX_TOTAL_GEMINI_ATTEMPTS &&
            modelIndex + 1 < GEMINI_MODELS.length;
          console.warn(
            `[${requestId}] [GEMINI_RATE_LIMITED] model=${model}, status=${response.status}, scope=${scope}, category=${rateAnalysis.quotaCategory}, quota_metric=${rateAnalysis.quotaMetric ?? "not-provided"}, quota_id=${rateAnalysis.quotaId ?? "not-provided"}, error_code=${rateAnalysis.errorCode ?? "not-provided"}, retry_after_seconds=${remainingRetryAfterSeconds ?? "not-provided"}, fallback_attempted=${willAttemptFallback}`,
          );

          if (scope === "model-specific") {
            sawModelSpecificRateLimit = true;
            modelRateLimitDebug =
              `All attempted Gemini models were rate-limited; latest model=${model}.`;
            lastDebugError =
              `Gemini model-specific RPM/TPM limit for ${model}.`;
            fallbackReason = "explicit model-specific RPM/TPM limit";
            tryFallback = true;
            break;
          }

          lastDebugError =
            `Gemini 429 classified as ${scope} (${rateAnalysis.quotaCategory}); model=${model}.`;
          const safeMessage = scope === "daily"
            ? "The daily usage quota has been reached. Please try again after it resets or contact support."
            : scope === "project-wide"
            ? "The shared usage quota has been reached. Please try again later."
            : "The service is temporarily rate-limited. Please try again later.";
          throw new AppError(
            429,
            safeMessage,
            lastDebugError,
            remainingRetryAfterSeconds,
          );
        }

        if (response.status === 404) {
          lastDebugError = `Configured Gemini model ${model} is unavailable.`;
          const willAttemptFallback =
            totalAttempts < MAX_TOTAL_GEMINI_ATTEMPTS &&
            modelIndex + 1 < GEMINI_MODELS.length;
          console.warn(
            `[${requestId}] [GEMINI_MODEL_UNAVAILABLE] model=${model}, status=${response.status}, fallback_attempted=${willAttemptFallback}`,
          );
          fallbackReason = "configured model unavailable";
          tryFallback = true;
          break;
        }

        if ([408, 500, 502, 503, 504].includes(response.status)) {
          lastDebugError =
            `Gemini returned HTTP ${response.status} for model ${model}.`;
          console.warn(
            `[${requestId}] [GEMINI_API_UNAVAILABLE] model=${model}, status=${response.status}`,
          );
          if (totalAttempts < MAX_TOTAL_GEMINI_ATTEMPTS) {
            await wait(retryDelays[Math.min(totalAttempts - 1, retryDelays.length - 1)]);
          }
          if (
            attempt < MAX_ATTEMPTS_PER_MODEL - 1 &&
            totalAttempts < MAX_TOTAL_GEMINI_ATTEMPTS
          ) {
            continue;
          }
          fallbackReason = `transient HTTP ${response.status}`;
          tryFallback = true;
          break;
        }

        lastDebugError =
          `Gemini returned HTTP ${response.status} for model ${model}.`;
        console.error(
          `[${requestId}] [GEMINI_API_ERROR] model=${model}, status=${response.status}, fallback_attempted=false`,
        );
        throw new AppError(
          500,
          "I'm having trouble responding right now. Please try again shortly.",
          lastDebugError,
        );
      }

      if (totalAttempts >= MAX_TOTAL_GEMINI_ATTEMPTS) break;
      if (tryFallback) {
        console.warn(
          `[${requestId}] Fallback reason=${fallbackReason}, next_model=${GEMINI_MODELS[modelIndex + 1] ?? "none"}, attempt=${totalAttempts + 1}/${MAX_TOTAL_GEMINI_ATTEMPTS}`,
        );
      }
    }

    if (sawModelSpecificRateLimit) {
      throw new AppError(
        429,
        "The service is temporarily rate-limited. Please try again later.",
        modelRateLimitDebug || lastDebugError,
        getRetryAfterRemainingSeconds(retryAfterDeadlineMs),
      );
    }

    throw new AppError(
      503,
      "I'm having trouble responding right now. Please try again shortly.",
      lastDebugError,
    );
  }

  function getNumericValue(value: unknown): number | null {
    if (value === null || value === undefined || value === "") {
      return null;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function sanitizeBudgetBreakdown(breakdown: RawRecord | undefined): RawRecord {
    const result: RawRecord = {};
    for (
      const field of [
        "accommodation",
        "food",
        "transportation",
        "attraction_prices",
        "entrance_fees",
        "other",
      ]
    ) {
      const amount = getNumericValue(breakdown?.[field]);
      if (amount !== null) result[field] = amount;
    }
    return result;
  }

  export default {
    fetch: withSupabase(
      { auth: "user" },
      async (req, ctx) => {
        const requestId = crypto.randomUUID().slice(0, 8);

        // Handle CORS preflight.
        if (req.method === "OPTIONS") {
          return new Response("ok", { headers: corsHeaders });
        }

        try {
          console.log(`[${requestId}] Function started`);

          if (req.method !== "POST") {
            return jsonResponse(
              {
                success: false,
                error: "I couldn't process that request. Please try again.",
              },
              405,
            );
          }

          const supabase = ctx.supabase;

          const {
            data: { user },
            error: authError,
          } = await supabase.auth.getUser();

          if (authError || !user) {
            return jsonResponse(
              {
                success: false,
                error:
                  "Your sign-in may have expired. Please sign in and try again.",
              },
              401,
            );
          }

          // Enforce per-user rate limit so one user cannot exhaust free-tier quota.
          const rateCheck = checkUserRateLimit(user.id);
          if (!rateCheck.allowed) {
            return jsonResponse(
              {
                success: false,
                error:
                  "You're sending messages too quickly. Please wait a moment and try again.",
                retry_after_seconds: rateCheck.retryAfterSeconds,
              },
              429,
              { "Retry-After": String(rateCheck.retryAfterSeconds ?? 60) },
            );
          }

          let body: {
            prompt?: unknown;
            history?: unknown;
            currentItinerary?: RawRecord | null;
          };
          try {
            body = await req.json();
          } catch {
            return jsonResponse(
              {
                success: false,
                error: "I couldn't process that message. Please try again.",
              },
              400,
            );
          }

          const prompt = typeof body?.prompt === "string"
            ? body.prompt.trim()
            : "";
          const history = Array.isArray(body?.history)
            ? (body.history as RawRecord[])
            : [];
          const currentItinerary =
            body?.currentItinerary && typeof body.currentItinerary === "object"
              ? (body.currentItinerary as RawRecord)
              : null;

          if (!prompt) {
            return jsonResponse(
              {
                success: false,
                error: "Please enter a message about your trip or travel plans.",
              },
              400,
            );
          }

          const generalSuggestionsRequested =
            explicitlyRequestsGeneralSuggestions(prompt);
          const immediateReply = getImmediateAssistantReply(prompt);
          if (immediateReply) {
            return jsonResponse({
              success: true,
              is_travel_related: true,
              reply: immediateReply,
              itinerary: null,
            });
          }

          const apiKey = Deno.env.get("GEMINI_API_KEY");
          if (!apiKey) {
            throw new AppError(
              500,
              "I'm having trouble responding right now. Please try again shortly.",
              "GEMINI_API_KEY is not configured.",
            );
          }

          const intent = resolveDestinationIntent(prompt, currentItinerary);
          const prefs = extractTripPreferences(prompt);
          let destination = intent.destination;
          let enforcedDestination: string | null = intent.mode === "specific"
            ? intent.destination
            : null;
          let destinationSummary = "";

          console.log(
            `[${requestId}] User=${user.id}, Mode=${intent.mode}, Destination=${
              destination || "Not specified"
            }`,
          );

          const hotelSelect =
            "id, name, category, location, city, province, star_rating, guest_rating, price_min, price_max, amenities, nearest_spot, distance_km, check_in_time, check_out_time, nearest_spot_id";

          const activeSpots = await fetchActiveCatalogSpots(supabase);
          let availableSpots: ItinerarySpot[] = [];
          let availableHotels: ItineraryHotel[] = [];
          let isCountryScope = intent.mode === "country";

          if (activeSpots.length === 0 && generalSuggestionsRequested) {
            destinationSummary = destination
              ? `No active catalog attractions match ${destination}.`
              : "No active catalog attractions are available.";
          } else if (intent.mode === "specific") {
            const destinationCandidates = filterCatalogSpotsByLocation(
              activeSpots,
              intent.destination,
            );
            let destinationScope = destinationCandidates.length
              ? resolveDestinationSpotScope(
                destinationCandidates,
                intent.destination,
              )
              : null;

            if (!destinationScope) {
              const namedAttractions = matchCatalogAttractionByName(
                activeSpots,
                intent.destination,
              );
              if (namedAttractions.length > 1) {
                destinationScope = "ambiguous";
              } else if (namedAttractions.length === 1) {
                destinationScope = {
                  name: namedAttractions[0].name,
                  field: "city",
                  spots: namedAttractions,
                  normalizedName: normalizeDestinationForMatch(
                    namedAttractions[0].name,
                  ),
                };
              } else if (destinationCandidates.length > 0) {
                const groups = groupSpotsByDestination(destinationCandidates);
                if (groups.size === 1) {
                  const [groupName, groupSpots] = Array.from(groups.entries())[0];
                  destinationScope = {
                    name: groupName,
                    field: "city",
                    spots: groupSpots,
                    normalizedName: normalizeDestinationForMatch(groupName),
                  };
                } else if (groups.size > 1) {
                  destinationScope = "ambiguous";
                }
              }
            }

            if (destinationScope === "ambiguous") {
              return jsonResponse({
                success: true,
                is_travel_related: true,
                reply:
                  "I found more than one place with that name. Could you specify the city or municipality and province?",
                itinerary: null,
              });
            }

            availableSpots = destinationScope
              ? selectDestinationScopeSpots(
                destinationScope,
                MAX_DESTINATION_SPOTS,
              )
              : [];
            if (destinationScope) {
              destination = destinationScope.name;
              enforcedDestination = destinationScope.name;
            }

            // Use spot name only as supporting ranking evidence among location-matched spots.
            if (availableSpots.length > 1) {
              const variants = normalizeDestinationVariants(intent.destination);
              const lowerVariants = variants.map((v) => v.toLowerCase());
              availableSpots.sort((a, b) => {
                const scoreSpot = (s: ItinerarySpot) => {
                  let score = 0;
                  const name = (s.name ?? "").toLowerCase();
                  if (matchesDestinationCityOrProvince(s, variants)) score += 4;
                  for (const v of lowerVariants) {
                    if (name.includes(v)) score += 1;
                  }
                  if (locationSupportsDestination(s, variants)) score += 1;
                  return score;
                };
                return scoreSpot(b) - scoreSpot(a);
              });
            }

            let hotelsQuery = supabase
              .from("hotels")
              .select(hotelSelect)
              .eq("is_active", true)
              .order("id", { ascending: true })
              .limit(MAX_DESTINATION_HOTELS);

            const hotelLocationFilter = buildHotelDestinationOrFilter(
              availableSpots,
            );
            if (hotelLocationFilter) {
              hotelsQuery = hotelsQuery.or(hotelLocationFilter);
            }

            const { data: hotels, error: hotelsError } = await hotelsQuery;
            if (hotelsError) {
              throw new AppError(
                500,
                "I'm having trouble preparing accommodation suggestions right now. Please try again shortly.",
                `Failed to fetch hotels: ${hotelsError.message}`,
              );
            }

            availableHotels = ((hotels ?? []) as ItineraryHotel[]).filter(
              (hotel) => hotelMatchesAnyDestination(hotel, availableSpots),
            );
          } else {
            // Catalog attractions are loaded from active records above; hotels remain separate.
            const activeHotels = await fetchActiveRecordsPaged<ItineraryHotel>(
              supabase,
              "hotels",
              hotelSelect,
              MAX_COUNTRY_FETCH_HOTELS,
            );

            // If the prompt omitted a preposition (e.g. "2 days Baguio mountain getaway"),
            // check whether a known DB city/province appears directly in the prompt.
            const mentionedDestinations = matchPromptDestinationGroups(
              prompt,
              groupSpotsByDestination(activeSpots),
            );
            if (mentionedDestinations.ambiguous) {
              return jsonResponse({
                success: true,
                is_travel_related: true,
                reply:
                  "I found more than one place with that name. Could you specify the city or municipality and province?",
                itinerary: null,
              });
            }
            const multipleDestinationsRequested =
              hasExplicitMultiDestinationIntent(prompt) ||
              mentionedDestinations.destinations.length > 1;
            const inferredDest = !intent.destination &&
                !multipleDestinationsRequested
              ? matchPromptDestinationInRecords(prompt, activeSpots)
              : null;
            const inferredCandidates = inferredDest
              ? filterCatalogSpotsByLocation(activeSpots, inferredDest)
              : [];
            const inferredScope = inferredDest
              ? resolveDestinationSpotScope(
                inferredCandidates.length ? inferredCandidates : activeSpots,
                inferredDest,
              )
              : null;

            if (inferredScope === "ambiguous") {
              return jsonResponse({
                success: true,
                is_travel_related: true,
                reply:
                  "I found more than one place with that name. Could you specify the city or municipality and province?",
                itinerary: null,
              });
            }

            if (inferredDest && inferredScope) {
              isCountryScope = false;
              destination = inferredScope.name;
              enforcedDestination = inferredScope.name;
              availableSpots = selectDestinationScopeSpots(
                inferredScope,
                MAX_DESTINATION_SPOTS,
              ).sort((a, b) =>
                Number(
                  locationSupportsDestination(b, [
                    inferredScope.name,
                  ]),
                ) -
                Number(
                  locationSupportsDestination(a, [
                    inferredScope.name,
                  ]),
                )
              )
                .slice(0, MAX_DESTINATION_SPOTS);
              availableHotels = activeHotels
                .filter((hotel) =>
                  hotelMatchesAnyDestination(hotel, availableSpots)
                )
                .slice(0, MAX_DESTINATION_HOTELS);
            } else {
              const selection = selectSingleCountryDestination(
                activeSpots,
                activeHotels,
                prefs,
                prompt,
              );

              if (selection.clarificationReply) {
                return jsonResponse({
                  success: true,
                  is_travel_related: true,
                  reply: selection.clarificationReply,
                  itinerary: null,
                });
              }

              availableSpots = selection.selectedSpots;
              availableHotels = selection.selectedHotels;
              destination = selection.selectedDestination || "Philippines";
              enforcedDestination = selection.selectedDestination;
              destinationSummary = `Selected destination: ${destination}`;
            }
          }

          if (availableSpots.length === 0 && !generalSuggestionsRequested) {
            console.warn(
              `[${requestId}] [NO_SPOTS_FOUND] Mode=${intent.mode}, Destination=${destination || "Philippines"}`,
            );
            return jsonResponse({
              success: true,
              is_travel_related: true,
              reply: isCountryScope
                ? "I can't suggest a destination right now. Please try again later."
                : buildUnavailableDestinationReply(destination),
              itinerary: null,
            });
          }

          // PREPARE CONVERSATION HISTORY
          const recentHistory = history
            .slice(-MAX_HISTORY_MESSAGES)
            .map((message: RawRecord) => ({
              role: message.role === "assistant" ? "assistant" : "user",
              content: String(message.content ?? message.text ?? "").slice(
                0,
                MAX_HISTORY_CHARS,
              ),
            }));

          const historyContext = recentHistory
            .map(
              (message: { role: string; content: string }) =>
                `${message.role.toUpperCase()}: ${message.content}`,
            )
            .join("\n");

          let itineraryContext = "";
          if (currentItinerary && intent.useCurrentItinerary) {
            itineraryContext = JSON.stringify(
              sanitizeItineraryForPrompt(currentItinerary),
            );
            if (itineraryContext.length > MAX_ITINERARY_CONTEXT_CHARS) {
              itineraryContext = itineraryContext.slice(
                0,
                MAX_ITINERARY_CONTEXT_CHARS,
              );
            }
          }

          // SYSTEM INSTRUCTION (single call handles both travel-relevance check and itinerary generation)
          const systemInstruction = `
  You are a Philippine Travel Itinerary Assistant.

  YOUR ROLE:
  Help users plan trips using the active attractions and travel options listed below. Attraction recommendations must be grounded in the supplied catalog records.

  TRAVEL-RELATED QUESTIONS:
  You may answer questions about:
  - Philippine destinations
  - Tourist attractions
  - Hotels and accommodation
  - Travel schedules
  - Trip duration
  - Travel budgets
  - Attraction prices and operating hours when those details are provided
  - Itinerary creation and modification

  You may also handle follow-up requests such as:
  - Make it cheaper.
  - Change day 2.
  - Add another destination.
  - Replace the hotel.
  - Make the trip shorter.
  - Adjust the budget.

  UNRELATED QUESTIONS:
  If the user asks something unrelated to Philippine travel planning, set:
  "is_travel_related": false

  Reply politely that you can only assist with Philippine travel planning.

  TRAVEL INFORMATION RULES:
  1. Recommend attractions only from the active catalog attractions listed below.
  2. Use each attraction's exact catalog name, location, category, description, price, rating, and operating hours. Do not replace catalog details with assumptions.
  3. Never invent hotel names.
  4. Never invent attraction prices or hotel prices.
  5. Never invent hotel amenities.
  6. Preserve the provided spot_id and hotel id values in the structured itinerary, but never mention identifiers in the user-facing reply.
  7. Do not discuss how travel options were selected in the user-facing reply.
  8. Do not recommend an attraction or accommodation that is not listed below, unless the user explicitly asks for general suggestions and no matching active catalog attraction is available. Clearly label any such general idea as not currently listed in the catalog, and do not invent its price, location, hours, or booking availability.
  9. Keep recommendations within the location requested by the user. Do not mix locations unless the user explicitly requests multiple destinations.
  10. Respect catalog operating hours. If a detail is missing, say it is unavailable in the catalog; use null in structured output.
  11. If there are no suitable hotels, set hotel to null.
  12. An active catalog listing does not confirm booking availability. Never say an attraction is bookable or reserved unless the booking flow or database has confirmed it.
  13. The CURRENT USER MESSAGE is authoritative for the current request and destination. If it names a destination, do not reuse a different destination or itinerary from conversation history.
  14. Treat conversation history as background context only; never repeat an earlier error for a newly requested destination.
  15. Never discuss technical implementation. You may state that a specific detail is unavailable in the catalog, or label an explicitly requested general idea as not currently listed.
  16. If asked how you work or where suggestions come from, politely redirect to your travel-planning capabilities without discussing implementation.
  17. Briefly explain why each recommended attraction matches the user's stated interests, using only its provided catalog category and description.

  ITINERARY RULES:
  1. Create a practical itinerary based on the user's requested number of days.
  2. Group nearby tourist spots when possible.
  3. Avoid unrealistic travel schedules.
  4. Include a time for each scheduled activity.
  5. Use only supplied catalog details for attraction facts; do not invent travel distances, operating hours, or prices.
  6. Use the corresponding spot_id values from the catalog attractions above.
  7. Use attraction names and details exactly as listed in the catalog options above.
  8. Use the listed catalog price as the attraction cost; do not assume it is an entrance fee if the catalog does not say so.
  9. Do not exceed the user's budget when reasonably possible.
  10. If the budget is insufficient, explain this in the reply.
  11. If the user is modifying an existing itinerary, preserve its existing details unless the user requests a change.
  12. Do not create an itinerary unless the user requests one.
  13. For ordinary travel questions, return itinerary as null.

  OUTPUT FORMAT:
  Return valid JSON only.
  Do not use Markdown code fences.
  Do not include explanations outside the JSON object.

  Your response must follow this structure:

  {
    "is_travel_related": true,
    "reply": "Your response to the user",
    "itinerary": null
  }

  When an itinerary is requested, use this structure:

  {
    "is_travel_related": true,
    "reply": "A short explanation of the itinerary",
    "itinerary": {
      "title": "Trip title",
      "destination": "Destination",
      "days": 3,
      "estimated_budget": 10000,
      "budget_currency": "PHP",
      "hotel": {
        "id": 1,
        "name": "Hotel name from the travel options above",
        "estimated_price_per_night": 1000
      },
      "schedule": [
        {
          "day": 1,
          "title": "Day 1 title",
          "items": [
            {
              "time": "08:00 AM",
              "type": "attraction",
              "spot_id": "catalog-id",
              "name": "Exact attraction name from the catalog",
              "category": "Exact catalog category",
              "tag": "Exact catalog tag or null",
              "location": "Exact catalog location",
              "description": "Exact catalog description or null",
              "operating_hours": "Exact catalog hours or null",
              "rating": "Exact catalog rating or null",
              "capacity_per_slot": "Exact catalog capacity or null",
              "price": 100,
              "estimated_cost": 100
            }
          ]
        }
      ],
      "budget_breakdown": {
        "accommodation": 3000,
        "food": 2000,
        "transportation": 2000,
        "attraction_prices": 1000,
        "other": 500
      }
    }
  }

  IMPORTANT:
  - The hotel object may be null if no suitable option fits the budget; never force a hotel recommendation.
  - The itinerary may be null when no itinerary is requested or when essential details (such as duration, budget, or travel preferences for an open-ended request) are missing—ask a concise clarification question instead of making arbitrary assumptions.
  - For broad recommendations, select only locations represented in the active catalog records and consider the user's budget, trip duration, and interests.
  - All identifiers in the structured itinerary must match the travel options below. Never mention identifiers in the reply.
  - Use null for unknown prices and say when catalog information is unavailable.
  - estimated_budget and budget_breakdown are estimates, not confirmed expenses.
  - Do not output any property outside the required structure.
  `;

          const conversationContext = `
  CONVERSATION HISTORY:
  ${historyContext || "No previous conversation."}

  CURRENT ITINERARY:
  ${itineraryContext || "No existing itinerary."}

  ${
            destinationSummary
              ? `DESTINATION SELECTED FOR THIS REQUEST:\n${destinationSummary}\n`
              : ""
          }
  PLACES TO VISIT FOR THIS REQUEST:
  ${JSON.stringify(buildPromptSpots(availableSpots))}

  PLACES TO STAY FOR THIS REQUEST:
  ${JSON.stringify(availableHotels)}

  CURRENT USER MESSAGE:
  ${prompt}

  Generate your response following the system instructions.
  `;

          console.log(
            `[${requestId}] Prompt prepared: spots=${availableSpots.length}, hotels=${availableHotels.length}, prompt_chars=${conversationContext.length}`,
          );

          const geminiPayload = {
            input: conversationContext,
            system_instruction: systemInstruction,
            response_format: {
              type: "text",
              mime_type: "application/json",
            },
            generation_config: {
              temperature: 0.2,
              max_output_tokens: 8192,
            },
          };

          const { response: geminiResponse, model: answeredModel } =
            await callGeminiWithRetry(requestId, geminiPayload, apiKey);

          console.log(
            `[${requestId}] Gemini response received from model=${answeredModel}, status=${geminiResponse.status}`,
          );

          const aiData =
            (await geminiResponse.json()) as GeminiInteractionResponse;
          const generatedText = getGeminiText(aiData);

          if (!generatedText) {
            throw new AppError(
              500,
              "I'm having trouble preparing your travel plan right now. Please try again shortly.",
              "Gemini returned empty output_text/steps.",
            );
          }

          let result: GeminiItineraryOutput;
          try {
            result = parseGeminiJSON(generatedText);
          } catch (error) {
            console.error(
              `[${requestId}] [GEMINI_INVALID_JSON]`,
              error,
            );
            console.error(
              `[${requestId}] Raw text:`,
              generatedText.slice(0, 500),
            );
            throw new AppError(
              500,
              "I'm having trouble preparing your travel plan right now. Please try again shortly.",
              error instanceof Error ? error.message : String(error),
            );
          }

          if (
            typeof result !== "object" ||
            result === null ||
            typeof result.is_travel_related !== "boolean" ||
            typeof result.reply !== "string"
          ) {
            console.error(
              `[${requestId}] [GEMINI_INVALID_SCHEMA] Missing is_travel_related or reply`,
            );
            throw new AppError(
              500,
              "I'm having trouble preparing your travel plan right now. Please try again shortly.",
              "Gemini JSON missing is_travel_related or reply.",
            );
          }

          if (!result.is_travel_related) {
            return jsonResponse({
              success: true,
              is_travel_related: false,
              reply: sanitizeUserFacingReply(
                result.reply,
                "I can help with Philippine travel planning, including destinations, stays, and itineraries tailored to your budget and interests.",
              ),
              itinerary: null,
            });
          }

          if (availableSpots.length === 0) {
            return jsonResponse({
              success: true,
              is_travel_related: true,
              reply: buildGeneralSuggestionsReply(result.reply, destination),
              itinerary: null,
            });
          }

          if (!result.itinerary) {
            return jsonResponse({
              success: true,
              is_travel_related: true,
              reply: sanitizeUserFacingReply(
                result.reply,
                "I'd be happy to help plan a Philippine trip. Share your destination, trip length, budget, or the experiences you enjoy.",
              ),
              itinerary: null,
            });
          }

          // VALIDATE ITINERARY AGAINST SUPABASE DATA
          const itinerary = result.itinerary;

          const validHotel = availableHotels.find(
            (hotel: ItineraryHotel) =>
              String(hotel.id) === String(itinerary.hotel?.id),
          );

          const validatedHotel = validHotel
            ? {
              id: validHotel.id,
              name: validHotel.name,
              estimated_price_per_night: getNumericValue(validHotel.price_min),
            }
            : null;

          const validSpotIds = new Set(
            availableSpots.map((spot: ItinerarySpot) => String(spot.id)),
          );

          const validatedSchedule = Array.isArray(itinerary.schedule)
            ? itinerary.schedule.map((
              day: ScheduleDayInput,
              dayIndex: number,
            ) => ({
              day: day.day,
              title: sanitizeUserFacingReply(
                day.title,
                `Day ${day.day ?? dayIndex + 1}`,
              ),
              items: Array.isArray(day.items)
                ? day.items
                  .filter(
                    (item: ScheduleItemInput) =>
                      item.spot_id !== null &&
                      item.spot_id !== undefined &&
                      validSpotIds.has(String(item.spot_id)),
                  )
                  .map((item: ScheduleItemInput) => {
                    const databaseSpot = availableSpots.find(
                      (spot: ItinerarySpot) =>
                        String(spot.id) === String(item.spot_id),
                    );

                    if (!databaseSpot) {
                      throw new AppError(
                        500,
                        "I couldn't finish preparing your itinerary. Please try again shortly.",
                        `Tourist spot ID ${item.spot_id} was not found in database results.`,
                      );
                    }

                    return {
                      time: sanitizeUserFacingReply(item.time, "") || null,
                      type: "attraction",
                      spot_id: databaseSpot.id,
                      name: databaseSpot.name,
                      category: databaseSpot.category ?? null,
                      tag: databaseSpot.tag ?? null,
                      badge: databaseSpot.badge ?? null,
                      location: databaseSpot.location ?? null,
                      description: databaseSpot.description ??
                        "Description unavailable in the catalog.",
                      operating_hours: databaseSpot.opening_hours ?? null,
                      operating_days: databaseSpot.operating_days ?? null,
                      closed_days: databaseSpot.closed_days ?? null,
                      estimated_visit_minutes:
                        databaseSpot.estimated_visit_minutes ?? null,
                      price: databaseSpot.price ?? null,
                      price_label: databaseSpot.price_label ?? null,
                      admission: databaseSpot.admission ?? null,
                      rating: databaseSpot.rating ?? null,
                      reviews: databaseSpot.reviews ?? null,
                      image: databaseSpot.image ?? null,
                      capacity_per_slot:
                        databaseSpot.capacity_per_slot ?? null,
                      estimated_cost: getNumericValue(databaseSpot.price),
                    };
                  })
                : [],
            }))
            : [];

          const validatedItinerary = {
            title: sanitizeUserFacingReply(
              itinerary.title,
              `Trip to ${
                enforcedDestination || destination || "the Philippines"
              }`,
            ),
            destination: enforcedDestination || itinerary.destination ||
              destination,
            days: itinerary.days ?? validatedSchedule.length,
            estimated_budget: getNumericValue(itinerary.estimated_budget),
            budget_currency: "PHP",
            hotel: validatedHotel,
            schedule: validatedSchedule,
            budget_breakdown: sanitizeBudgetBreakdown(
              itinerary.budget_breakdown,
            ),
          };

          console.log(
            `[${requestId}] Itinerary validated successfully using model=${answeredModel}`,
          );

          return jsonResponse({
            success: true,
            is_travel_related: true,
            reply: sanitizeUserFacingReply(
              result.reply,
              `Here's a ${validatedItinerary.days}-day itinerary for ${validatedItinerary.destination}.`,
            ),
            itinerary: validatedItinerary,
          });
        } catch (error) {
          if (error instanceof AppError) {
            console.error(
              `[${requestId}] AppError (${error.status}): ${error.message}`,
            );
            const payload: Record<string, unknown> = {
              success: false,
              error: sanitizeUserFacingReply(
                error.safeMessage,
                "I'm having trouble responding right now. Please try again shortly.",
              ),
            };
            if (error.retryAfterSeconds !== undefined) {
              payload.retry_after_seconds = error.retryAfterSeconds;
            }
            const extraHeaders: Record<string, string> = error.retryAfterSeconds
              ? { "Retry-After": String(error.retryAfterSeconds) }
              : {};
            return jsonResponse(payload, error.status, extraHeaders);
          }

          const errorMessage = error instanceof Error
            ? error.message
            : String(error);
          console.error(`[${requestId}] Unexpected error: ${errorMessage}`);

          const payload: Record<string, unknown> = {
            success: false,
            error: "An unexpected error occurred. Please try again.",
          };
          return jsonResponse(payload, 500);
        }
      },
    ),
  };

  export {
    analyzeGeminiRateLimit,
    buildGeneralSuggestionsReply,
    buildDestinationOrFilter,
    buildPromptSpots,
    buildUnavailableDestinationReply,
    AppError,
    callGeminiWithRetry,
    classifyGeminiRateLimit,
    explicitlyRequestsGeneralSuggestions,
    filterCatalogSpotsByLocation,
    getImmediateAssistantReply,
    getGeminiText,
    isSimpleGreeting,
    mapCatalogSpot,
    parseGeminiJSON,
    resolveDestinationIntent,
    resolveDestinationSpotScope,
    sanitizeBudgetBreakdown,
    sanitizeItineraryForPrompt,
    sanitizeUserFacingReply,
  };
