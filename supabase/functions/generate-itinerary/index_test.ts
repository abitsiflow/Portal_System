import {
  buildDestinationOrFilter,
  buildUnavailableDestinationReply,
  getImmediateAssistantReply,
  isSimpleGreeting,
  resolveDestinationIntent,
  resolveDestinationSpotScope,
  sanitizeBudgetBreakdown,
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
    "I can help you plan Philippine adventures, discover destinations, find places to stay, create itineraries around your budget, and customize travel plans to your interests. What kind of trip are you planning?";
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
