import {
  analyzeGeminiRateLimit,
  AppError,
  buildGeneralSuggestionsReply,
  buildDestinationOrFilter,
  buildPromptSpots,
  buildUnavailableDestinationReply,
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
} from "./index.ts";

function assertEqual(actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    throw new Error(`Expected ${String(expected)}, received ${String(actual)}`);
  }
}

function assertSafeReply(reply: string): void {
  if (
    /\b(?:database|supabase|backend|software|internal|api|function|query|retrieval|record|table|gemini|model|credential|configuration|prompt|endpoint|sql|id|ai)\b/i
      .test(reply)
  ) {
    throw new Error(
      `Unexpected internal wording in user-facing reply: ${reply}`,
    );
  }
}

function requireCatalogSpot(record: Record<string, unknown>) {
  const spot = mapCatalogSpot(record);
  if (!spot) throw new Error("Expected a valid catalog attraction.");
  return spot;
}

function makeGeminiDependencies(responses: Response[]) {
  const attemptedModels: string[] = [];
  const delays: number[] = [];
  const fetcher: typeof fetch = async (_input, init) => {
    if (typeof init?.body !== "string") {
      throw new Error("Expected a serialized Gemini request body.");
    }
    const requestBody = JSON.parse(init.body) as { model?: unknown };
    if (typeof requestBody.model !== "string") {
      throw new Error("Expected a Gemini model in the request body.");
    }
    attemptedModels.push(requestBody.model);
    const response = responses.shift();
    if (!response) throw new Error("Unexpected extra Gemini request.");
    return response;
  };

  return {
    attemptedModels,
    delays,
    fetcher,
    sleep: async (ms: number) => {
      delays.push(ms);
    },
  };
}

function assertAppError(error: unknown, status: number): AppError {
  if (!(error instanceof AppError)) {
    throw new Error(`Expected AppError with status ${status}.`);
  }
  assertEqual(error.status, status);
  return error;
}

async function expectAppError(
  operation: Promise<unknown>,
  status: number,
): Promise<AppError> {
  try {
    await operation;
  } catch (error) {
    return assertAppError(error, status);
  }
  throw new Error(`Expected AppError with status ${status}.`);
}

function realFreeTierShared429(
  model: string,
  retryAfterSeconds: number,
): Response {
  return new Response(
    JSON.stringify({
      error: {
        message:
          `Rate limit exceeded for model ${model} (limit: 250000 input tokens per minute on Free Tier). Please retry in ${retryAfterSeconds}s or upgrade your tier at https://ai.dev/rate-limit.`,
        code: "too_many_requests",
      },
    }),
    { status: 429 },
  );
}

function modelSpecific429(model: string, retryAfterSeconds: number): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message:
          `Quota exceeded for quota metric 'Generate Content API requests per minute' and limit 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' for model ${model}.`,
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [
              {
                quotaMetric:
                  "generativelanguage.googleapis.com/generate_content_free_tier_requests",
                quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
                quotaDimensions: {
                  location: "global",
                  model,
                },
              },
            ],
          },
          {
            "@type": "type.googleapis.com/google.rpc.RetryInfo",
            retryDelay: `${retryAfterSeconds}s`,
          },
        ],
      },
    }),
    { status: 429 },
  );
}

function validItineraryResponse(): Response {
  return new Response(
    JSON.stringify({
      output_text: JSON.stringify({
        is_travel_related: true,
        reply: "Here's a one-day Manila itinerary.",
        itinerary: {
          title: "Manila trip",
          destination: "Manila",
          days: 1,
          estimated_budget: 1000,
          budget_currency: "PHP",
          hotel: null,
          schedule: [{
            day: 1,
            title: "Historic Manila",
            items: [{
              time: "09:00 AM",
              type: "attraction",
              spot_id: "rizal-park",
              name: "Rizal Park",
            }],
          }],
          budget_breakdown: {
            accommodation: 0,
            food: 500,
            transportation: 500,
            attraction_prices: 0,
            other: 0,
          },
        },
      }),
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

async function assertValidFallbackItinerary(
  result: Awaited<ReturnType<typeof callGeminiWithRetry>>,
): Promise<void> {
  const data = await result.response.json();
  const generated = parseGeminiJSON(getGeminiText(data));
  assertEqual(generated.is_travel_related, true);
  assertEqual(generated.itinerary?.destination, "Manila");
  assertEqual(
    generated.itinerary?.schedule?.[0]?.items?.[0]?.spot_id,
    "rizal-park",
  );
}

Deno.test("catalog locations keep Manila and Quezon City recommendations separate", () => {
  const spots = [
    requireCatalogSpot({
      id: "post-office",
      title: "Manila Central Post Office",
      category: "Historical Site",
      description: "A historical landmark.",
      location: "Manila",
      price: "0",
      operating_hours: "Mon-Fri: 8:00 AM - 5:00 PM",
      status: "active",
    }),
    requireCatalogSpot({
      id: "national-museum",
      title: "National Museum of Fine Arts",
      location: "P. Burgos Ave, Ermita, Manila, 1000 Metro Manila",
      status: "active",
    }),
    requireCatalogSpot({
      id: "kaida-contemporary",
      title: "Kaida Contemporary",
      category: "Museum & Gallery",
      description: "Contemporary art.",
      location: "Kamias Road, Diliman, Quezon City",
      image_url: "https://example.test/kaida.jpg",
      price: "150.00",
      operating_hours: "Tue-Sat: 11:00 AM - 7:00 PM",
      status: "active",
    }),
    requireCatalogSpot({
      id: "up-campus",
      title: "UP Academic Oval",
      location: "Diliman, Quezon City, Metro Manila",
      status: "active",
    }),
  ];

  const manilaSpots = filterCatalogSpotsByLocation(spots, "Manila");
  assertEqual(manilaSpots.length, 2);
  if (manilaSpots.some((spot) => spot.city === "Quezon City")) {
    throw new Error("Manila recommendations must not include Quezon City.");
  }

  const quezonCitySpots = filterCatalogSpotsByLocation(
    spots,
    "Quezon City",
  );
  assertEqual(quezonCitySpots.length, 2);
  if (quezonCitySpots.some((spot) => spot.city === "Manila")) {
    throw new Error("Quezon City recommendations must not include Manila.");
  }

  const scope = resolveDestinationSpotScope(quezonCitySpots, "Quezon City");
  if (!scope || scope === "ambiguous") {
    throw new Error("Expected an unambiguous Quezon City catalog scope.");
  }
  assertEqual(scope.name, "Quezon City");
  assertEqual(scope.spots.length, 2);
  assertEqual(quezonCitySpots[0].price, "150.00");
  assertEqual(
    quezonCitySpots[0].image,
    "https://example.test/kaida.jpg",
  );
  assertEqual(
    quezonCitySpots[0].opening_hours,
    "Tue-Sat: 11:00 AM - 7:00 PM",
  );
});

Deno.test("general suggestions are explicitly labeled outside the catalog", () => {
  assertEqual(
    explicitlyRequestsGeneralSuggestions(
      "Give me general suggestions for a weekend trip.",
    ),
    true,
  );
  assertEqual(
    explicitlyRequestsGeneralSuggestions(
      "Recommend catalog attractions for a weekend trip.",
    ),
    false,
  );
  assertEqual(
    explicitlyRequestsGeneralSuggestions(
      "What are some general attractions in the region?",
    ),
    true,
  );

  const reply = buildGeneralSuggestionsReply(
    "You could look for a quiet waterfront walk.",
    "a requested location",
  );
  if (!reply.includes("not currently listed in the catalog")) {
    throw new Error("General suggestions must be marked as outside the catalog.");
  }
  assertSafeReply(reply);
});

Deno.test("Malay to Mabini to Hello does not reuse the previous destination", () => {
  const firstRequest = resolveDestinationIntent(
    "Plan a trip in Malay, Aklan using available tourist spots from our database.",
    null,
  );
  assertEqual(firstRequest.destination, "Malay, Aklan");
  assertEqual(firstRequest.useCurrentItinerary, false);

  const previousItinerary = { destination: firstRequest.destination };
  const secondRequest = resolveDestinationIntent(
    "Plan a trip in Mabini, Batangas using available tourist spots from our database.",
    previousItinerary,
  );
  assertEqual(
    getImmediateAssistantReply(
      "Plan a trip in Mabini, Batangas using available tourist spots from our database.",
    ),
    null,
  );
  assertEqual(secondRequest.destination, "Mabini, Batangas");
  assertEqual(secondRequest.useCurrentItinerary, false);
  assertEqual(
    buildDestinationOrFilter(["Mabini Batangas"], secondRequest.destination),
    "and(city.ilike.Mabini,province.ilike.Batangas)",
  );
  const scope = resolveDestinationSpotScope(
    [
      { id: 1, name: "Mabini spot", city: "Mabini", province: "Batangas" },
      { id: 2, name: "Malay spot", city: "Malay", province: "Aklan" },
    ],
    secondRequest.destination,
  );
  if (!scope || scope === "ambiguous") {
    throw new Error("The Mabini destination should resolve uniquely.");
  }
  assertEqual(scope.name, "Mabini, Batangas");
  assertEqual(scope.spots.length, 1);
  assertEqual(scope.spots[0].id, 1);

  const greetingIntent = resolveDestinationIntent(
    "Hello",
    previousItinerary,
  );
  assertEqual(isSimpleGreeting("Hello"), true);
  assertEqual(greetingIntent.destination, "");
  assertEqual(greetingIntent.useCurrentItinerary, false);
  const helloReply = getImmediateAssistantReply("Hello");
  if (!helloReply) throw new Error("Expected a greeting response.");
  assertSafeReply(helloReply);
  if (/Malay|Aklan/i.test(helloReply)) {
    throw new Error("The greeting must not repeat the previous destination.");
  }
});

Deno.test("clear itinerary follow-ups retain the current destination", () => {
  const followUp = resolveDestinationIntent(
    "Make it cheaper",
    { destination: "Mabini, Batangas" },
  );
  assertEqual(followUp.destination, "Mabini, Batangas");
  assertEqual(followUp.useCurrentItinerary, true);
});

Deno.test("unavailable destinations get a friendly non-technical reply", () => {
  const reply = buildUnavailableDestinationReply("Mabini, Batangas");
  assertEqual(
    reply,
    "I can't create an itinerary for Mabini, Batangas right now. Would you like to explore another Philippine destination instead?",
  );
  assertSafeReply(reply);
});

Deno.test("capability and implementation questions are answered without disclosure", () => {
  const expectedCapabilityReply =
    "I can help you choose from currently listed attractions, plan an itinerary around your interests and budget, and find a suitable place to stay. What kind of trip are you planning?";
  const capabilityQuestions = [
    "What can you do?",
    "How can you help me?",
    "What are your features?",
    "How do you work?",
  ];
  for (const prompt of capabilityQuestions) {
    const reply = getImmediateAssistantReply(prompt);
    if (!reply) {
      throw new Error(`Expected a capability response for: ${prompt}`);
    }
    assertEqual(reply, expectedCapabilityReply);
    assertSafeReply(reply);
  }

  const implementationQuestions = [
    "Where do you get your recommendations?",
    "Do you use a database?",
    "What model are you using?",
    "How does your system work?",
    "Are you connected to Supabase?",
  ];
  for (const prompt of implementationQuestions) {
    const reply = getImmediateAssistantReply(prompt);
    if (!reply) {
      throw new Error(`Expected a redirect response for: ${prompt}`);
    }
    assertEqual(reply, expectedCapabilityReply);
    assertSafeReply(reply);
  }
});

Deno.test("greetings, thanks, and generic trip help receive natural replies", () => {
  const prompts = [
    "Good morning",
    "Thank you",
    "Help me plan a trip",
  ];
  for (const prompt of prompts) {
    const reply = getImmediateAssistantReply(prompt);
    if (!reply) {
      throw new Error(`Expected an immediate response for: ${prompt}`);
    }
    assertSafeReply(reply);
  }
});

Deno.test("successful itinerary replies are retained unless they disclose internals", () => {
  const naturalReply =
    "Here's a 1-day itinerary for Mabini, Batangas, featuring its coastal attractions.";
  assertEqual(
    sanitizeUserFacingReply(
      naturalReply,
      "Here's a 1-day itinerary for Mabini, Batangas.",
    ),
    naturalReply,
  );

  const fallback = "Here's a 1-day itinerary for Mabini, Batangas.";
  const safeReply = sanitizeUserFacingReply(
    "Here's an itinerary based on our database using internal IDs.",
    fallback,
  );
  assertEqual(safeReply, fallback);
  assertSafeReply(safeReply);

  assertEqual(
    sanitizeUserFacingReply("Visit attraction ID 42 first.", fallback),
    fallback,
  );
  assertEqual(
    JSON.stringify(
      sanitizeBudgetBreakdown({
        accommodation: 2000,
        food: 1000,
        database: "Supabase",
        internal_process: "query",
      }),
    ),
    JSON.stringify({ accommodation: 2000, food: 1000 }),
  );
});

Deno.test("primary Gemini model succeeds without fallback", async () => {
  const dependencies = makeGeminiDependencies([validItineraryResponse()]);
  const result = await callGeminiWithRetry(
    "primary-success",
    { input: "test" },
    "test-api-key",
    dependencies,
  );

  assertEqual(result.model, "gemini-3.5-flash-lite");
  assertEqual(dependencies.attemptedModels.length, 1);
  await assertValidFallbackItinerary(result);
});

Deno.test("real Free Tier Interactions 429 classifies as project-wide and stops fallback", async () => {
  const realErrorBody = JSON.stringify({
    error: {
      message:
        "Rate limit exceeded for model gemini-3.5-flash-lite (limit: 250000 input tokens per minute on Free Tier). Please retry in 54s or upgrade your tier at https://ai.dev/rate-limit.",
      code: "too_many_requests",
    },
  });

  const analysis = analyzeGeminiRateLimit(realErrorBody, "gemini-3.5-flash-lite");
  assertEqual(analysis.scope, "project-wide");
  assertEqual(analysis.quotaCategory, "free_tier_shared_tpm");
  assertEqual(analysis.quotaMetric, "input_tokens_per_minute");
  assertEqual(analysis.errorCode, "too_many_requests");
  assertEqual(
    classifyGeminiRateLimit(realErrorBody, "gemini-3.5-flash-lite"),
    "project-wide",
  );

  const dependencies = makeGeminiDependencies([
    realFreeTierShared429("gemini-3.5-flash-lite", 54),
    validItineraryResponse(),
  ]);
  const error = await expectAppError(
    callGeminiWithRetry(
      "real-free-tier-429",
      { input: "test" },
      "test-api-key",
      dependencies,
    ),
    429,
  );

  assertEqual(dependencies.attemptedModels.length, 1);
  assertEqual(dependencies.attemptedModels[0], "gemini-3.5-flash-lite");
  assertEqual(error.retryAfterSeconds, 54);
  assertEqual(dependencies.delays.length, 0);
  if (!/shared usage quota/i.test(error.safeMessage)) {
    throw new Error(`Expected shared quota error message, got: ${error.safeMessage}`);
  }
});

Deno.test("structured QuotaFailure classifies model-specific, project-wide, daily, and ambiguous scopes accurately", () => {
  const modelTpmBody = JSON.stringify({
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      message: "Input token per minute limit exceeded for model gemini-3.5-flash-lite.",
      details: [{
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        violations: [{
          quotaMetric:
            "generativelanguage.googleapis.com/generate_content_free_tier_input_token_count",
          quotaId: "GenerateContentInputTokensPerModelPerMinute-FreeTier",
          quotaDimensions: { model: "gemini-3.5-flash-lite" },
        }],
      }],
    },
  });
  assertEqual(
    classifyGeminiRateLimit(modelTpmBody, "gemini-3.5-flash-lite"),
    "model-specific",
  );

  const projectTpmBody = JSON.stringify({
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      message: "Project input tokens per minute limit exceeded.",
      details: [{
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        violations: [{
          quotaMetric:
            "generativelanguage.googleapis.com/generate_content_input_token_count",
          quotaId: "GenerateContentInputTokensPerProjectPerMinute",
          quotaDimensions: { location: "global" },
        }],
      }],
    },
  });
  assertEqual(
    classifyGeminiRateLimit(projectTpmBody, "gemini-3.5-flash-lite"),
    "project-wide",
  );

  const dailyQuotaBody = JSON.stringify({
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      message: "Daily quota exceeded.",
      details: [{
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        violations: [{
          quotaMetric:
            "generativelanguage.googleapis.com/generate_content_free_tier_requests",
          quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
          quotaDimensions: { model: "gemini-3.5-flash-lite" },
        }],
      }],
    },
  });
  assertEqual(
    classifyGeminiRateLimit(dailyQuotaBody, "gemini-3.5-flash-lite"),
    "daily",
  );

  const ambiguousBody = JSON.stringify({
    error: {
      message: "Rate limit exceeded for model gemini-3.5-flash-lite. Please retry in 17s.",
    },
  });
  assertEqual(
    classifyGeminiRateLimit(ambiguousBody, "gemini-3.5-flash-lite"),
    "ambiguous",
  );
});

Deno.test("buildPromptSpots and sanitizeItineraryForPrompt strip base64 image payloads", () => {
  const hugeDataUri = "data:image/jpeg;base64," + "A".repeat(10000);
  const spot = requireCatalogSpot({
    id: "qc-memorial-circle",
    title: "Quezon Memorial Shrine",
    category: "Landmark",
    description: "Historic monument.",
    location: "Quezon City",
    image: hugeDataUri,
    price: "0",
    operating_hours: "Daily: 6:00 AM - 9:00 PM",
    status: "active",
  });

  assertEqual(spot.image, hugeDataUri);
  const promptSpots = buildPromptSpots([spot]);
  assertEqual(promptSpots.length, 1);
  assertEqual("image" in promptSpots[0], false);
  assertEqual(promptSpots[0].id, "qc-memorial-circle");
  assertEqual(promptSpots[0].name, "Quezon Memorial Shrine");

  const sanitizedItinerary = sanitizeItineraryForPrompt({
    destination: "Quezon City",
    schedule: [{
      day: 1,
      title: "Day 1",
      items: [{
        spot_id: "qc-memorial-circle",
        name: "Quezon Memorial Shrine",
        image: hugeDataUri,
      }],
    }],
  });
  const serialized = JSON.stringify(sanitizedItinerary);
  if (serialized.includes("data:image/")) {
    throw new Error("Prompt itinerary context must not contain base64 image payloads.");
  }
});

Deno.test("model-specific 429 skips that model and tries the next model", async () => {
  const dependencies = makeGeminiDependencies([
    modelSpecific429("gemini-3.5-flash-lite", 45),
    new Response("{}", { status: 200 }),
  ]);
  const result = await callGeminiWithRetry(
    "model-fallback",
    { input: "test" },
    "test-api-key",
    dependencies,
  );

  assertEqual(result.model, "gemini-3.8-flash");
  assertEqual(
    JSON.stringify(dependencies.attemptedModels),
    JSON.stringify(["gemini-3.5-flash-lite", "gemini-3.8-flash"]),
  );
  assertEqual(dependencies.delays.length, 0);
});

Deno.test("all eligible model-specific 429s stop at three calls and preserve retry timing", async () => {
  const dependencies = makeGeminiDependencies([
    modelSpecific429("gemini-3.5-flash-lite", 25),
    modelSpecific429("gemini-3.8-flash", 35),
    modelSpecific429("gemini-3.6-flash", 60),
    validItineraryResponse(),
  ]);
  const error = await expectAppError(
    callGeminiWithRetry(
      "all-models-limited",
      { input: "test" },
      "test-api-key",
      dependencies,
    ),
    429,
  );

  assertEqual(dependencies.attemptedModels.length, 3);
  assertEqual(
    JSON.stringify(dependencies.attemptedModels),
    JSON.stringify([
      "gemini-3.5-flash-lite",
      "gemini-3.8-flash",
      "gemini-3.6-flash",
    ]),
  );
  if (
    error.retryAfterSeconds === undefined ||
    error.retryAfterSeconds < 58 ||
    error.retryAfterSeconds > 60
  ) {
    throw new Error(
      `Expected the latest provider retry window, received ${error.retryAfterSeconds}.`,
    );
  }
  assertEqual(dependencies.delays.length, 0);
});

Deno.test("project-wide daily quota stops fallback and preserves provider retry timing", async () => {
  const dependencies = makeGeminiDependencies([
    new Response(
      JSON.stringify({
        error: {
          message:
            "The daily requests-per-day quota for this project is exhausted.",
        },
      }),
      { status: 429, headers: { "Retry-After": "3600" } },
    ),
    validItineraryResponse(),
  ]);
  const error = await expectAppError(
    callGeminiWithRetry(
      "daily-quota",
      { input: "test" },
      "test-api-key",
      dependencies,
    ),
    429,
  );

  assertEqual(dependencies.attemptedModels.length, 1);
  assertEqual(error.retryAfterSeconds, 3600);
  if (!/daily usage quota/i.test(error.safeMessage)) {
    throw new Error("Expected a clear daily-quota response.");
  }
  assertEqual(
    sanitizeUserFacingReply(
      error.safeMessage,
      "I'm having trouble responding right now. Please try again shortly.",
    ),
    error.safeMessage,
  );
});

Deno.test("ambiguous 429 stops fallback instead of guessing its scope", async () => {
  const dependencies = makeGeminiDependencies([
    new Response(
      JSON.stringify({
        error: { message: "Rate limit exceeded. Please retry in 17s." },
      }),
      { status: 429 },
    ),
    validItineraryResponse(),
  ]);
  const error = await expectAppError(
    callGeminiWithRetry(
      "ambiguous-quota",
      { input: "test" },
      "test-api-key",
      dependencies,
    ),
    429,
  );

  assertEqual(dependencies.attemptedModels.length, 1);
  assertEqual(error.retryAfterSeconds, 17);
});

Deno.test("Gemini authentication failures stop fallback with a non-retryable status", async () => {
  for (const status of [400, 401, 403]) {
    const dependencies = makeGeminiDependencies([
      new Response(
        JSON.stringify({
          error: { message: "API key not valid. Please pass a valid API key." },
        }),
        { status },
      ),
      validItineraryResponse(),
    ]);
    const error = await expectAppError(
      callGeminiWithRetry(
        `invalid-key-${status}`,
        { input: "test" },
        "test-api-key",
        dependencies,
      ),
      424,
    );

    assertEqual(dependencies.attemptedModels.length, 1);
    if (error.message.includes("test-api-key")) {
      throw new Error("The API key must not appear in error messages.");
    }
  }
});

Deno.test("404 skips an unavailable model and tries the next configured model", async () => {
  const dependencies = makeGeminiDependencies([
    new Response("Model not found.", { status: 404 }),
    validItineraryResponse(),
  ]);
  const result = await callGeminiWithRetry(
    "model-not-found",
    { input: "test" },
    "test-api-key",
    dependencies,
  );

  assertEqual(result.model, "gemini-3.8-flash");
  assertEqual(dependencies.attemptedModels.length, 2);
});

Deno.test("transient failures use backoff without exceeding three total requests", async () => {
  const dependencies = makeGeminiDependencies([
    new Response("Unavailable.", { status: 503 }),
    new Response("Unavailable.", { status: 503 }),
    new Response("Unavailable.", { status: 503 }),
    validItineraryResponse(),
  ]);
  const error = await expectAppError(
    callGeminiWithRetry(
      "attempt-limit",
      { input: "test" },
      "test-api-key",
      dependencies,
    ),
    503,
  );

  assertEqual(error.status, 503);
  assertEqual(dependencies.attemptedModels.length, 3);
  assertEqual(dependencies.attemptedModels[0], "gemini-3.5-flash-lite");
  assertEqual(dependencies.attemptedModels[1], "gemini-3.5-flash-lite");
  assertEqual(dependencies.attemptedModels[2], "gemini-3.8-flash");
  assertEqual(JSON.stringify(dependencies.delays), JSON.stringify([1500, 3000]));
});

Deno.test("fallback model response parses as a valid itinerary", async () => {
  const dependencies = makeGeminiDependencies([
    modelSpecific429("gemini-3.5-flash-lite", 20),
    validItineraryResponse(),
  ]);
  const result = await callGeminiWithRetry(
    "valid-fallback-itinerary",
    { input: "Plan one day in Manila." },
    "test-api-key",
    dependencies,
  );

  assertEqual(result.model, "gemini-3.8-flash");
  await assertValidFallbackItinerary(result);
});
