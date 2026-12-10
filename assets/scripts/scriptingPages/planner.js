/**
 * Trip Planner page — AI chatbot + persistent Supabase chat history + live itinerary panel.
 * Depends on:
 * Shared/supabase-client.js
 * Shared/data.js
 * Shared/shell.js
 * Shared/modals.js
 */

/* ─── Chatbot & Persistence State ─── */

const DEFAULT_WELCOME_TEXT =
  "Mabuhay! I can help plan a trip using attractions currently listed in our catalog. Tell me your preferred location, interests, available time, and budget.";
let plannerDestinationLocations = [];

function createWelcomeMessage() {
  return {
    sender: "bot",
    text: getPlannerWelcomeText(),
    time: "Just now",
    isWelcome: true,
  };
}

function getPlannerWelcomeText() {
  const locations = plannerDestinationLocations.map((item) => item.location);
  if (!locations.length) return DEFAULT_WELCOME_TEXT;
  return `Mabuhay! I can help plan a trip using active catalog attractions in ${locations.join(" and ")}. Tell me your interests, available time, and budget.`;
}

let chatHistory = [createWelcomeMessage()];
let chatSessions = [];
let activeSessionId = null;
let currentUserId = null;
let activeItinerary = null;
let isChatRequestPending = false;
let pendingRequestSessionId = null;
let isHistoryPanelOpen = false;
let aiRateLimitUntil = 0;

/* ─── Helpers ─── */

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    };

    return entities[char];
  });
}

function getCurrentTime() {
  return new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatCatalogPrice(value) {
  if (value === null || value === undefined || value === "") {
    return "Unavailable in the catalog";
  }

  const amount = Number(value);
  if (!Number.isFinite(amount)) return String(value);

  return `₱${amount.toLocaleString("en-PH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatMessageTime(isoString) {
  if (!isoString) return getCurrentTime();
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return getCurrentTime();
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatSessionDate(isoString) {
  if (!isoString) return "";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function generateSessionTitle(firstMessage) {
  const cleaned = String(firstMessage ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "New Travel Plan";
  if (cleaned.length <= 52) return cleaned;
  const truncated = cleaned.slice(0, 52);
  const lastSpace = truncated.lastIndexOf(" ");
  return (lastSpace > 24 ? truncated.slice(0, lastSpace) : truncated) + "...";
}

function getActiveSessionStorageKey(userId) {
  return `planner_active_session_${userId}`;
}

function saveActiveSessionToStorage(userId, sessionId) {
  if (!userId) return;
  try {
    const key = getActiveSessionStorageKey(userId);
    if (sessionId) {
      localStorage.setItem(key, sessionId);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function getSavedActiveSessionFromStorage(userId) {
  if (!userId) return null;
  try {
    return localStorage.getItem(getActiveSessionStorageKey(userId));
  } catch {
    return null;
  }
}

/* ─── Authentication Helper ─── */

async function getAuthenticatedUser() {
  if (!window.sb) {
    throw new Error("Supabase client is not initialized.");
  }

  const { data: sessionData, error: sessionError } =
    await window.sb.auth.getSession();

  if (sessionError) {
    throw new Error("Unable to verify your session. Please sign in again.");
  }

  if (!sessionData?.session) {
    throw new Error("Please log in to use the AI Itinerary Planner.");
  }

  const { data: userData, error: userError } = await window.sb.auth.getUser();
  if (userError || !userData?.user) {
    throw new Error("Your session has expired. Please log in again.");
  }

  currentUserId = userData.user.id;
  return userData.user;
}

/* ─── Supabase Chat Persistence Operations ─── */

async function fetchUserChatSessions(userId) {
  const { data, error } = await window.sb
    .from("chat_sessions")
    .select("id, user_id, title, itinerary_data, created_at, updated_at")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false });

  if (error) {
    throw new Error(`Failed to load conversations: ${error.message}`);
  }

  return data ?? [];
}

async function createChatSession(userId, title) {
  const nowIso = new Date().toISOString();
  const { data, error } = await window.sb
    .from("chat_sessions")
    .insert({
      user_id: userId,
      title: generateSessionTitle(title),
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select("id, user_id, title, itinerary_data, created_at, updated_at")
    .single();

  if (error || !data) {
    throw new Error(
      `Failed to create conversation: ${error?.message || "Unknown error"}`,
    );
  }

  return data;
}

async function saveSessionItineraryToDb(sessionId, userId, itineraryData) {
  // Never overwrite an existing itinerary with null or an empty value.
  if (
    !sessionId ||
    !userId ||
    !itineraryData ||
    typeof itineraryData !== "object" ||
    Array.isArray(itineraryData) ||
    Object.keys(itineraryData).length === 0
  ) {
    return false;
  }

  try {
    const nowIso = new Date().toISOString();
    const { error } = await window.sb
      .from("chat_sessions")
      .update({
        itinerary_data: itineraryData,
        updated_at: nowIso,
      })
      .eq("id", sessionId)
      .eq("user_id", userId);

    if (error) {
      console.error("Failed to save itinerary_data:", error);
      showToast("Itinerary generated, but failed to save it to this chat.");
      return false;
    }

    const existing = chatSessions.find((s) => s.id === sessionId);
    if (existing) {
      existing.itinerary_data = itineraryData;
      existing.updated_at = nowIso;
      chatSessions.sort(
        (a, b) => new Date(b.updated_at) - new Date(a.updated_at),
      );
    }

    return true;
  } catch (err) {
    console.error("Unexpected error saving itinerary_data:", err);
    showToast("Itinerary generated, but failed to save it to this chat.");
    return false;
  }
}

async function saveChatMessageToDb(sessionId, userId, role, content) {
  const { data, error } = await window.sb
    .from("chat_messages")
    .insert({
      session_id: sessionId,
      user_id: userId,
      role,
      content,
    })
    .select("id, session_id, role, content, created_at")
    .single();

  if (error || !data) {
    throw new Error(
      `Failed to save message: ${error?.message || "Database error"}`,
    );
  }

  const nowIso = new Date().toISOString();
  const { error: updateError } = await window.sb
    .from("chat_sessions")
    .update({ updated_at: nowIso })
    .eq("id", sessionId)
    .eq("user_id", userId);

  if (updateError) {
    console.warn("Could not update session timestamp:", updateError);
  } else {
    const existing = chatSessions.find((s) => s.id === sessionId);
    if (existing) {
      existing.updated_at = nowIso;
      chatSessions.sort(
        (a, b) => new Date(b.updated_at) - new Date(a.updated_at),
      );
    }
  }

  return data;
}

async function fetchSessionMessages(sessionId, userId) {
  const { data, error } = await window.sb
    .from("chat_messages")
    .select("id, session_id, user_id, role, content, created_at")
    .eq("session_id", sessionId)
    .eq("user_id", userId)
    .order("created_at", { ascending: true });

  if (error) {
    throw new Error(`Failed to load messages: ${error.message}`);
  }

  return data ?? [];
}

async function deleteChatSessionFromDb(sessionId, userId) {
  // Delete child messages first in case ON DELETE CASCADE is not configured,
  // then delete the session row itself (RLS enforces ownership).
  const { error: msgError } = await window.sb
    .from("chat_messages")
    .delete()
    .eq("session_id", sessionId)
    .eq("user_id", userId);

  if (msgError) {
    throw new Error(`Failed to delete messages: ${msgError.message}`);
  }

  const { error: sessionError } = await window.sb
    .from("chat_sessions")
    .delete()
    .eq("id", sessionId)
    .eq("user_id", userId);

  if (sessionError) {
    throw new Error(`Failed to delete conversation: ${sessionError.message}`);
  }
}

/* ─── Render Chat History Panel ─── */

function toggleChatHistoryPanel(forceOpen) {
  const panel = document.getElementById("chatHistoryPanel");
  const btn = document.getElementById("toggleHistoryBtn");
  if (!panel) return;

  isHistoryPanelOpen =
    typeof forceOpen === "boolean" ? forceOpen : !isHistoryPanelOpen;

  panel.classList.toggle("hidden", !isHistoryPanelOpen);
  if (btn) btn.classList.toggle("active", isHistoryPanelOpen);

  if (isHistoryPanelOpen) {
    renderChatHistoryList();
  }
}

function renderChatHistoryList(statusMessage = "") {
  const listEl = document.getElementById("chatHistoryList");
  const statusEl = document.getElementById("chatHistoryStatus");
  if (!listEl) return;

  if (statusEl) {
    statusEl.textContent =
      statusMessage ||
      `${chatSessions.length} saved ${chatSessions.length === 1 ? "chat" : "chats"}`;
  }

  if (!chatSessions.length) {
    listEl.innerHTML = `
      <div class="chat-history-empty">
        No saved conversations yet. Send a message to start one!
      </div>
    `;
    return;
  }

  listEl.innerHTML = chatSessions
    .map(
      (session) => `
        <div
          class="chat-history-item ${session.id === activeSessionId ? "active" : ""}"
          onclick="selectChatSession('${escapeHtml(session.id)}')"
          role="button"
          tabindex="0"
        >
          <div class="chat-history-item-info">
            <span class="chat-history-item-title">${escapeHtml(session.title || "Untitled Chat")}</span>
            <span class="chat-history-item-date">${escapeHtml(formatSessionDate(session.updated_at || session.created_at))}</span>
          </div>
          <button
            type="button"
            class="chat-history-delete-btn"
            onclick="deleteChatSession('${escapeHtml(session.id)}', event)"
            title="Delete conversation"
            aria-label="Delete conversation"
          >
            <i data-lucide="trash-2" style="width: 14px; height: 14px"></i>
          </button>
        </div>
      `,
    )
    .join("");

  if (window.lucide) {
    lucide.createIcons();
  }
}

/* ─── Render Chat Messages ─── */

function renderChatMessagesHtml() {
  const messages = chatHistory
    .map(
      (msg) => `
        <div class="chat-row ${msg.sender === "user" ? "user-row" : "bot-row"}">
          <div class="chat-bubble">
            ${escapeHtml(msg.text).replace(/\n/g, "<br>")}
            <span class="chat-time">${escapeHtml(msg.time)}</span>
          </div>
        </div>
      `,
    )
    .join("");

  const showTyping =
    isChatRequestPending && pendingRequestSessionId === activeSessionId;

  return `
    ${messages}

    <div id="chatTypingPlaceholder" class="${showTyping ? "" : "hidden"}">
      <div class="chat-row bot-row">
        <div class="typing-bubble">
          <span class="typing-dot"></span>
          <span class="typing-dot"></span>
          <span class="typing-dot"></span>
        </div>
      </div>
    </div>
  `;
}

function updateChatFeedDom() {
  const feed = document.getElementById("chatMessagesFeed");

  if (!feed) return;

  feed.innerHTML = renderChatMessagesHtml();
  feed.scrollTop = feed.scrollHeight;

  if (window.lucide) {
    lucide.createIcons();
  }
}

/* ─── Render Live Itinerary ─── */

function renderLiveItineraryHtml() {
  if (!activeItinerary) {
    return `
      <div class="itinerary-empty-state">
        <h3>Your itinerary will appear here</h3>
        <p>
          Tell the AI where you want to go, your travel duration,
          and your budget to generate a personalized itinerary.
        </p>
      </div>
    `;
  }

  const hotel = activeItinerary.hotel;
  const schedule = Array.isArray(activeItinerary.schedule)
    ? activeItinerary.schedule
    : [];

  const budget = Number(activeItinerary.estimated_budget ?? 0);

  return `
    <div class="itinerary-hero-header">
      <div class="itinerary-hero-overlay">
        <span class="tag tag--teal"
          style="width:fit-content; margin-bottom:4px;">
          PHILIPPINE DESTINATION
        </span>

        <h3>${escapeHtml(activeItinerary.destination)}</h3>

        <span class="small" style="color:#d4fbf4;">
          ${escapeHtml(activeItinerary.title)}
        </span>

        ${
          hotel
            ? `<p class="small" style="color:#d4fbf4;">
                Recommended Hotel: <b>${escapeHtml(hotel.name)}</b>
              </p>`
            : ""
        }
      </div>
    </div>

    <div class="itinerary-stats-row">
      <div class="itinerary-stat-item">
        <strong>${escapeHtml(activeItinerary.days)} Days</strong>
        <span>Duration</span>
      </div>

      <div class="itinerary-stat-item">
        <strong>${escapeHtml(activeItinerary.destination)}</strong>
        <span>Destination</span>
      </div>

      <div class="itinerary-stat-item">
        <strong style="color:var(--teal);">
          ₱${budget.toLocaleString("en-PH")}
        </strong>
        <span>Estimated Total</span>
      </div>
    </div>

    <div class="itinerary-timeline-feed">
      ${
        schedule.length
          ? schedule
              .map(
                (dayBlock) => `
                  <div class="timeline-day-block">
                    <div class="timeline-day-title">
                      Day ${escapeHtml(dayBlock.day)}:
                      ${escapeHtml(dayBlock.title)}
                    </div>

                    <div class="timeline-item-list">
                      ${(dayBlock.items ?? [])
                        .map(
                          (item) => `
                            <div class="timeline-item-row">
                              <b>${escapeHtml(item.time ?? "Time not specified")}</b>
                              &middot;
                              ${escapeHtml(item.name ?? item.description)}
                              ${
                                item.category || item.location
                                  ? `<p>${escapeHtml(
                                      [item.category, item.location]
                                        .filter(Boolean)
                                        .join(" · "),
                                    )}</p>`
                                  : ""
                              }
                              ${
                                item.description
                                  ? `<p>${escapeHtml(item.description)}</p>`
                                  : ""
                              }
                              <p>Operating hours: ${escapeHtml(
                                item.operating_hours ||
                                  "Unavailable in the catalog",
                              )}</p>
                              <p>Catalog price: ${escapeHtml(
                                formatCatalogPrice(
                                  item.price ??
                                    item.price_label ??
                                    item.admission,
                                ),
                              )}</p>
                              ${
                                item.rating !== null &&
                                item.rating !== undefined &&
                                item.rating !== ""
                                  ? `<p>Catalog rating: ${escapeHtml(item.rating)}</p>`
                                  : ""
                              }
                            </div>
                          `,
                        )
                        .join("")}
                    </div>
                  </div>
                `,
              )
              .join("")
          : "<p>No schedule details are available.</p>"
      }
    </div>

    <div class="itinerary-action-box">
      <p class="small">
        This is an AI-generated travel estimate. Hotel booking
        and itinerary saving will be connected separately.
      </p>
    </div>
  `;
}

function updateLiveItineraryDom() {
  const container = document.getElementById("liveItineraryContainer");

  if (!container) return;

  container.innerHTML = renderLiveItineraryHtml();

  if (window.lucide) {
    lucide.createIcons();
  }
}

/* ─── Session Switching, New Chat & Deletion ─── */

async function selectChatSession(sessionId) {
  if (!sessionId || sessionId === activeSessionId) return;

  try {
    const user = await getAuthenticatedUser();
    const rows = await fetchSessionMessages(sessionId, user.id);
    const session = chatSessions.find((s) => s.id === sessionId);

    activeSessionId = sessionId;
    saveActiveSessionToStorage(user.id, sessionId);
    activeItinerary =
      session?.itinerary_data &&
      typeof session.itinerary_data === "object" &&
      !Array.isArray(session.itinerary_data)
        ? session.itinerary_data
        : null;

    chatHistory = rows.length
      ? rows.map((row) => ({
          id: row.id,
          sender: row.role === "user" ? "user" : "bot",
          text: row.content,
          time: formatMessageTime(row.created_at),
        }))
      : [createWelcomeMessage()];

    updateChatFeedDom();
    updateLiveItineraryDom();
    renderChatHistoryList();
  } catch (error) {
    console.error("Failed to open conversation:", error);
    showToast(error.message || "Could not load the selected conversation.");
  }
}

function startNewChat() {
  activeSessionId = null;
  if (currentUserId) {
    saveActiveSessionToStorage(currentUserId, null);
  }
  activeItinerary = null;
  chatHistory = [createWelcomeMessage()];

  updateChatFeedDom();
  updateLiveItineraryDom();
  renderChatHistoryList();
}

// Keep legacy alias if anything still calls resetChatConversation
function resetChatConversation() {
  startNewChat();
}

async function deleteChatSession(sessionId, event) {
  if (event) event.stopPropagation();
  if (!sessionId) return;

  try {
    const user = await getAuthenticatedUser();
    await deleteChatSessionFromDb(sessionId, user.id);

    chatSessions = chatSessions.filter((s) => s.id !== sessionId);
    if (pendingRequestSessionId === sessionId) {
      pendingRequestSessionId = null;
    }

    if (activeSessionId === sessionId) {
      if (chatSessions.length > 0) {
        activeSessionId = null;
        await selectChatSession(chatSessions[0].id);
      } else {
        startNewChat();
      }
    } else {
      renderChatHistoryList();
    }

    showToast("Conversation deleted.");
  } catch (error) {
    console.error("Failed to delete conversation:", error);
    showToast(error.message || "Could not delete conversation.");
  }
}

/* ─── Chatbot Event Handlers ─── */

function handleChatSubmit(e) {
  if (e) e.preventDefault();

  const input = document.getElementById("chatUserInput");

  if (!input || isChatRequestPending) return;

  const text = input.value.trim();

  if (!text) return;
  if (notifyAiRateLimitCooldown()) return;

  input.value = "";
  submitChatMessage(text);
}

function sendQuickPrompt(promptText) {
  if (isChatRequestPending || notifyAiRateLimitCooldown()) return;

  submitChatMessage(promptText);
}

/* ─── Dynamic Destination Quick Prompts ─── */

const DESTINATION_QUERY_PAGE_SIZE = 500;

async function fetchActiveDestinations() {
  if (!window.sb) {
    throw new Error("Supabase client is not initialized.");
  }

  const activeAttractions = [];
  const seenIds = new Set();
  let offset = 0;

  while (true) {
    const { data, error } = await window.sb
      .from("catalog")
      .select("id, title, category, location, status")
      .eq("status", "active")
      .order("title", { ascending: true })
      .range(offset, offset + DESTINATION_QUERY_PAGE_SIZE - 1);

    if (error) {
      throw error;
    }

    if (!Array.isArray(data)) {
      throw new Error("Supabase returned an invalid catalog response.");
    }

    for (const attraction of data) {
      const id = String(attraction.id ?? "");
      if (
        !id ||
        typeof attraction.title !== "string" ||
        attraction.status !== "active" ||
        seenIds.has(id)
      ) {
        continue;
      }
      seenIds.add(id);
      activeAttractions.push(attraction);
    }

    if (data.length < DESTINATION_QUERY_PAGE_SIZE) break;
    offset += DESTINATION_QUERY_PAGE_SIZE;
  }

  const groupedDestinations = new Map();
  for (const attraction of activeAttractions) {
    const location = getCatalogLocationLabel(attraction.location);
    if (!location) continue;

    const key = location.toLocaleLowerCase();
    const destination = groupedDestinations.get(key) || {
      location,
      spotCount: 0,
      categories: new Map(),
    };
    destination.spotCount += 1;

    const category = typeof attraction.category === "string"
      ? attraction.category.trim()
      : "";
    if (category) {
      destination.categories.set(
        category,
        (destination.categories.get(category) || 0) + 1,
      );
    }

    groupedDestinations.set(key, destination);
  }

  return Array.from(groupedDestinations.values())
    .map((destination) => ({
      ...destination,
      categories: Array.from(destination.categories.entries())
        .map(([name, count]) => ({ name, count })),
    }))
    .sort((a, b) =>
      a.location.localeCompare(b.location, undefined, {
        sensitivity: "base",
      })
    );
}

function getCatalogLocationLabel(locationValue) {
  if (typeof locationValue !== "string") return "";

  const location = locationValue.trim();
  if (!location) return "";

  const parts = location
    .split(/[,;|/]/)
    .map((part) => part.trim())
    .filter((part) =>
      part &&
      !/^(?:\d{4,6}\s+)?(?:metro manila|national capital region|ncr|philippines)$/i
        .test(part)
    );

  return parts[parts.length - 1] || "";
}

function updateCatalogWelcomeMessage() {
  const welcome = chatHistory.find((message) => message.isWelcome);
  if (!welcome) return;

  welcome.text = getPlannerWelcomeText();
  updateChatFeedDom();
}

function renderDestinationQuickPrompts(destinations) {
  const container = document.querySelector(".chat-quick-prompts");
  if (!container) return;

  if (destinations.length === 0) {
    renderQuickPromptStatus(
      container,
      "No active attractions with a catalog location are available right now.",
    );
    return;
  }

  const prompts = destinations.map((destination) => ({
    label: `${destination.location} · ${destination.spotCount} attractions`,
    prompt: `Help me plan a trip in ${destination.location} using only active catalog attractions. Ask about my interests, available time, or budget if needed.`,
    ariaLabel: `Plan a trip using active catalog attractions in ${destination.location}.`,
  }));
  const categoryPrompts = destinations
    .flatMap((destination) =>
      destination.categories.map((category) => ({
        label: `${category.name} · ${destination.location}`,
        prompt: `Suggest ${category.name.toLowerCase()} attractions in ${destination.location} using only active catalog entries.`,
        ariaLabel: `Find ${category.name} attractions in ${destination.location}.`,
        count: category.count,
      }))
    )
    .sort((a, b) => b.count - a.count)
    .slice(0, 3);

  prompts.push(...categoryPrompts);
  prompts.push({
    label: "Plan around my budget",
    prompt: "Help me choose active catalog attractions based on my budget and interests. Ask me for any details you need.",
    ariaLabel: "Choose active catalog attractions based on my budget and interests.",
  });

  container.replaceChildren();

  for (const suggestion of prompts) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "prompt-pill";
    button.textContent = suggestion.label;
    button.setAttribute("aria-label", suggestion.ariaLabel);
    button.addEventListener("click", () => sendQuickPrompt(suggestion.prompt));
    container.appendChild(button);
  }
}

function renderQuickPromptStatus(container, message) {
  const status = document.createElement("span");
  status.className = "quick-prompts-status";
  status.setAttribute("role", "status");
  status.textContent = message;
  container.replaceChildren(status);
}

async function initializePlannerQuickPrompts() {
  const container = document.querySelector(".chat-quick-prompts");
  if (!container) return;

  renderQuickPromptStatus(container, "Loading active catalog attractions...");

  try {
    const destinations = await fetchActiveDestinations();
    plannerDestinationLocations = destinations;
    updateCatalogWelcomeMessage();
    renderDestinationQuickPrompts(destinations);
  } catch (error) {
    console.error("Failed to load planner catalog attractions:", error);
    renderQuickPromptStatus(
      container,
      "Catalog attractions are temporarily unavailable. Please try again later.",
    );
  }
}

/* ─── AI request helpers (retry + friendly errors) ─── */

const RETRYABLE_STATUSES = [500, 502, 503, 504];
const MAX_AI_ATTEMPTS = 3;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterSeconds(details, retryAfterHeader = "") {
  try {
    const responseBody = JSON.parse(details);
    const retryAfterSeconds = Number(responseBody?.retry_after_seconds);
    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
      return Math.ceil(retryAfterSeconds);
    }
  } catch {
    // The response body may not be JSON.
  }

  const headerSeconds = Number(retryAfterHeader);
  if (Number.isFinite(headerSeconds) && headerSeconds > 0) {
    return Math.ceil(headerSeconds);
  }

  const retryAt = Date.parse(retryAfterHeader);
  if (Number.isFinite(retryAt) && retryAt > Date.now()) {
    return Math.ceil((retryAt - Date.now()) / 1000);
  }

  return 30;
}

function getAiRateLimitRemainingSeconds() {
  return Math.max(0, Math.ceil((aiRateLimitUntil - Date.now()) / 1000));
}

function notifyAiRateLimitCooldown() {
  const remainingSeconds = getAiRateLimitRemainingSeconds();
  if (!remainingSeconds) return false;

  showToast(
    `Please wait ${remainingSeconds} seconds before sending another AI request.`,
  );
  return true;
}

// Turns any Edge Function / Gemini error into something safe to show in the chat.
function friendlyAiError(status, details, retryAfterSeconds = 0) {
  let serverError = "";
  if (details) {
    try {
      const parsed = JSON.parse(details);
      if (parsed && typeof parsed.error === "string") {
        serverError = parsed.error.trim();
      }
    } catch {
      // Ignore non-JSON details.
    }
  }

  if (status === 401) {
    return "Your session has expired. Please sign in again.";
  }
  if (status === 400 && serverError) {
    return serverError;
  }
  if (status === 429) {
    if (/daily quota/i.test(serverError)) {
      return serverError;
    }
    const waitSeconds = retryAfterSeconds ||
      parseRetryAfterSeconds(details);
    const rateLimitMessage = serverError ||
      "The AI assistant is rate-limited.";
    return `${rateLimitMessage} Please wait ${waitSeconds} seconds before trying again.`;
  }
  if (
    [500, 502, 503, 504].includes(status) ||
    /\b(503|502|high demand|unavailable|overloaded)\b/i.test(details || "")
  ) {
    return "The AI assistant is very busy right now. Please try again in a few seconds.";
  }
  return serverError || "Sorry, I couldn't process that request. Please try again.";
}

// Calls the Edge Function, retrying temporary server failures but not rate limits.
async function invokeItineraryFunction(body) {
  let last = { status: 0, details: "", retryAfterSeconds: 0 };

  for (let attempt = 1; attempt <= MAX_AI_ATTEMPTS; attempt++) {
    const { data, error } = await window.sb.functions.invoke(
      "generate-itinerary",
      { body },
    );

    if (!error) return data;

    let status = 0;
    let details = "";
    let retryAfterHeader = "";
    try {
      if (error.context instanceof Response) {
        status = error.context.status;
        retryAfterHeader = error.context.headers.get("Retry-After") || "";
        details = await error.context.clone().text();
      } else if (error.context) {
        details = JSON.stringify(error.context);
      }
    } catch (readError) {
      console.error("Could not read function error response:", readError);
    }

    console.error(
      status === 429
        ? "AI request rate-limited; automatic retry skipped:"
        : `AI attempt ${attempt}/${MAX_AI_ATTEMPTS} failed:`,
      status,
      details,
    );
    last = { status, details, retryAfterSeconds: 0 };

    if (status === 429) {
      if (!/daily quota/i.test(details)) {
        last.retryAfterSeconds = parseRetryAfterSeconds(
          details,
          retryAfterHeader,
        );
        aiRateLimitUntil = Math.max(
          aiRateLimitUntil,
          Date.now() + last.retryAfterSeconds * 1000,
        );
      }
      break;
    }

    const retryable =
      status !== 429 &&
      (RETRYABLE_STATUSES.includes(status) ||
        /high demand|unavailable|overloaded/i.test(details));
    if (!retryable || attempt === MAX_AI_ATTEMPTS) break;

    await wait(1500 * attempt); // 1.5s, then 3s
  }

  const err = new Error(
    friendlyAiError(last.status, last.details, last.retryAfterSeconds),
  );
  err.isFriendly = true;
  throw err;
}

/* ─── Actual Supabase AI Request + Persistent Save ─── */

async function submitChatMessage(userText) {
  if (isChatRequestPending || notifyAiRateLimitCooldown()) return;

  isChatRequestPending = true;
  let requestSessionId = activeSessionId;
  let user = null;
  let userMessageAddedToDom = false;

  try {
    // 1. Verify authenticated user (respects RLS & expired sessions).
    user = await getAuthenticatedUser();

    // 2. Create a new chat session in Supabase if none is active yet.
    if (!requestSessionId) {
      const newSession = await createChatSession(user.id, userText);
      requestSessionId = newSession.id;
      activeSessionId = newSession.id;
      chatSessions.unshift(newSession);
      saveActiveSessionToStorage(user.id, newSession.id);
      renderChatHistoryList();
    }

    pendingRequestSessionId = requestSessionId;

    // 3. Persist the user message to chat_messages BEFORE calling AI.
    //    Never claim saved if the database insert fails.
    const savedUserMsg = await saveChatMessageToDb(
      requestSessionId,
      user.id,
      "user",
      userText,
    );

    if (activeSessionId === requestSessionId) {
      chatHistory.push({
        id: savedUserMsg.id,
        sender: "user",
        text: userText,
        time: formatMessageTime(savedUserMsg.created_at),
      });
      userMessageAddedToDom = true;
      updateChatFeedDom();
    }

    // 4. Build recent conversation history for Edge Function context.
    const previousHistory = chatHistory
      .slice(0, -1)
      .slice(-10)
      .map((message) => ({
        sender: message.sender,
        text: message.text,
      }));

    // 5. Call Supabase Edge Function (preserves existing model/itinerary logic).
    const data = await invokeItineraryFunction({
      prompt: userText,
      history: previousHistory,
      currentItinerary: activeItinerary,
    });

    if (!data || !data.success) {
      console.error("Invalid AI response:", data);
      throw new Error(data?.error || "The AI could not process your request.");
    }

    const aiReplyText = data.reply || "Your request has been processed.";

    // 6. Persist the AI response only if the session wasn't deleted mid-flight.
    const sessionStillExists = chatSessions.some(
      (s) => s.id === requestSessionId,
    );

    if (sessionStillExists) {
      let savedBotMsg;
      try {
        savedBotMsg = await saveChatMessageToDb(
          requestSessionId,
          user.id,
          "assistant",
          aiReplyText,
        );
      } catch (saveErr) {
        console.error("Failed to save AI response:", saveErr);
        showToast("AI replied, but failed to save response to history.");
      }

      if (data.is_travel_related && data.itinerary) {
        await saveSessionItineraryToDb(
          requestSessionId,
          user.id,
          data.itinerary,
        );
      }

      if (activeSessionId === requestSessionId) {
        chatHistory.push({
          id: savedBotMsg?.id,
          sender: "bot",
          text: aiReplyText,
          time: formatMessageTime(savedBotMsg?.created_at),
        });

        if (data.is_travel_related && data.itinerary) {
          activeItinerary = data.itinerary;
          updateLiveItineraryDom();
          showToast(`Itinerary generated for ${activeItinerary.destination}!`);
        }
      } else {
        showToast(
          data.is_travel_related && data.itinerary
            ? "Itinerary & reply saved to your previous conversation."
            : "AI reply saved to your previous conversation.",
        );
      }

      renderChatHistoryList();
    }
  } catch (error) {
    console.error("Trip Planner error:", error);

    const safeMessage =
      error.isFriendly ||
      /log in|session|expired|save|create conversation/i.test(
        error.message || "",
      )
        ? error.message
        : "Something went wrong. Please try again.";

    if (!userMessageAddedToDom) {
      showToast(safeMessage);
    }

    if (activeSessionId === requestSessionId) {
      chatHistory.push({
        sender: "bot",
        text: safeMessage,
        time: getCurrentTime(),
      });
    }
  } finally {
    isChatRequestPending = false;
    pendingRequestSessionId = null;
    updateChatFeedDom();
  }
}

/* ─── Initial Load & Session Restoration ─── */

async function initializeChatHistory() {
  updateChatFeedDom();
  updateLiveItineraryDom();

  try {
    const user = await getAuthenticatedUser();
    chatSessions = await fetchUserChatSessions(user.id);
    renderChatHistoryList();

    if (chatSessions.length > 0) {
      const savedSessionId = getSavedActiveSessionFromStorage(user.id);
      const targetSession =
        chatSessions.find((s) => s.id === savedSessionId) || chatSessions[0];
      await selectChatSession(targetSession.id);
    }
  } catch (error) {
    console.warn("Chat history initialization:", error.message);
    renderChatHistoryList("Sign in to save & view history");
  }
}

/* ─── Booking & Page Initialization ─── */

function bookActiveItinerary() {
  if (!activeItinerary) {
    showToast("Generate an itinerary first, then book its hotel.");
    return;
  }

  const hotelName = activeItinerary.hotel?.name || "";
  const destination = String(activeItinerary.destination || "").toLowerCase();

  // Match the AI's hotel (or destination) to one of the bookable hotels.
  let index = destinationsData.findIndex(
    (d) => d.hotel.name.toLowerCase() === hotelName.toLowerCase(),
  );

  if (index < 0 && destination) {
    index = destinationsData.findIndex(
      (d) =>
        destination.includes(d.id) ||
        d.location.toLowerCase().includes(destination) ||
        destination.includes(d.location.toLowerCase().split(",")[0]),
    );
  }

  if (index < 0) {
    showToast("This hotel isn't bookable yet. Pick one from Explore.");
    return;
  }

  openBookingModal(index, "hotel_only");
}

document.addEventListener("DOMContentLoaded", () => {
  const bookBtn = document.getElementById("bookActiveBtn");
  if (bookBtn) bookBtn.addEventListener("click", bookActiveItinerary);

  initializePlannerQuickPrompts();
  initializeChatHistory();
});
