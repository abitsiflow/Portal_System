/* =========================================================
   EXPLORE PAGE SCRIPT (CATALOG DESTINATIONS)
   Supabase data source:
   - public.catalog
========================================================= */

document.addEventListener("DOMContentLoaded", initializeExplore);

let exploreSpots = [];
let exploreLoadError = "";

const EXPLORE_CATALOG_TITLES = [
  "Tandang Sora National Shrine",
  "Araneta City",
  "Kaida Contemporary",
  "La Mesa Ecopark",
  "Quezon Memorial Shrine",
  "Ninoy Aquino Parks and Wildlife Center",
  "Tomas Morato Avenue",
  "Maginhawa",
  "Presidential Car Museum",
  "EDSA People Power Monument",
  "MiraNila Heritage House and Library",
  "Binondo (Chinatown)",
  "Divisoria Mall",
  "Mehan Garden Manila",
  "Rizal Park",
  "Fort Santiago",
  "Baluarte de San Diego",
  "Intramuros",
  "Bahay Tsinoy",
  "Manila Central Post Office",
];

const exploreCategoryLabels = {
  "Historical Site": "Historical Site",
  "Tourist Spot": "Tourist Spot",
  "Park & Nature": "Park & Nature",
  "Museum & Gallery": "Museum & Gallery",
};

async function initializeExplore() {
  const grid = document.getElementById("exploreCardsGrid");
  const searchInput = document.getElementById("exploreSearchInput");
  const categoryFilter = document.getElementById("categoryFilter");
  const locationFilter = document.getElementById("locationFilter");
  const sortFilter = document.getElementById("sortFilter");
  const clearButton = document.getElementById("clearFiltersBtn");
  const pillsContainer = document.getElementById("explorePills");

  if (!grid) return;

  // Check URL query parameters (e.g. ?q=boracay)
  const urlParams = new URLSearchParams(window.location.search);
  const initialQuery = urlParams.get("q") || "";
  if (searchInput && initialQuery) {
    searchInput.value = initialQuery;
  }

  showExploreMessage("Loading tourist attractions...", "loading");

  await fetchExploreSpots();

  if (searchInput) {
    searchInput.addEventListener("input", renderExploreSpots);
  }

  if (categoryFilter) {
    categoryFilter.addEventListener("change", () => {
      updateActivePill(categoryFilter.value);
      renderExploreSpots();
    });
  }

  if (locationFilter) {
    locationFilter.addEventListener("change", renderExploreSpots);
  }

  if (sortFilter) {
    sortFilter.addEventListener("change", renderExploreSpots);
  }

  if (clearButton) {
    clearButton.addEventListener("click", clearExploreFilters);
  }

  if (pillsContainer) {
    pillsContainer.addEventListener("click", (event) => {
      const pill = event.target.closest(".type-pill");
      if (!pill) return;

      const selectedCategory = pill.dataset.filter || "all";

      if (categoryFilter) {
        categoryFilter.value = selectedCategory;
      }

      updateActivePill(selectedCategory);
      renderExploreSpots();
    });
  }

  updatePillCounts();
  renderExploreSpots();
}

/* =========================================================
   FETCH DATA FROM SUPABASE
========================================================= */

async function fetchExploreSpots() {
  if (!window.sb) {
    exploreLoadError =
      "Supabase connection is not initialized. Please check supabase-client.js.";
    showExploreMessage(exploreLoadError, "error");
    return;
  }

  try {
    const { data, error } = await window.sb
      .from("catalog")
      .select("*")
      .in("title", EXPLORE_CATALOG_TITLES)
      .eq("status", "active")
      .order("title", { ascending: true });

    if (error) throw error;

    const requestedTitles = new Set(EXPLORE_CATALOG_TITLES);
    const seenIds = new Set();
    const seenTitles = new Set();
    exploreSpots = (Array.isArray(data) ? data : []).filter((spot) => {
      if (
        !requestedTitles.has(spot.title) ||
        seenIds.has(String(spot.id)) ||
        seenTitles.has(spot.title)
      ) {
        return false;
      }
      seenIds.add(String(spot.id));
      seenTitles.add(spot.title);
      return true;
    });

    if (exploreSpots.length !== EXPLORE_CATALOG_TITLES.length) {
      const receivedTitles = new Set(exploreSpots.map((spot) => spot.title));
      const missingTitles = EXPLORE_CATALOG_TITLES.filter(
        (title) => !receivedTitles.has(title),
      );
      exploreLoadError =
        `Loaded ${exploreSpots.length} of ${EXPLORE_CATALOG_TITLES.length} requested destinations. Missing: ${missingTitles.join(", ")}.`;
      console.error("Some requested catalog destinations were not returned.", {
        expected: EXPLORE_CATALOG_TITLES.length,
        received: exploreSpots.length,
        missing: missingTitles,
      });
    } else {
      exploreLoadError = "";
    }
  } catch (err) {
    console.error("Supabase catalog fetch error:", err);
    exploreLoadError =
      "Unable to load tourist destinations from the catalog. Please try again later.";
    showExploreMessage(exploreLoadError, "error");
  }
}

/* =========================================================
   RENDER TOURIST SPOT CARDS
========================================================= */

function parseCapacity(value) {
  if (value === null || value === undefined) return 0;
  const cleaned = String(value).replace(/[^0-9.]/g, "");
  return Number(cleaned) || 0;
}

function renderExploreSpots() {
  const grid = document.getElementById("exploreCardsGrid");
  const searchInput = document.getElementById("exploreSearchInput");
  const categoryFilter = document.getElementById("categoryFilter");
  const locationFilter = document.getElementById("locationFilter");
  const sortFilter = document.getElementById("sortFilter");

  if (!grid) return;

  const searchTerm = (searchInput?.value || "").trim().toLowerCase();
  const selectedCategory = categoryFilter?.value || "all";
  const selectedLocation = locationFilter?.value || "all";
  const selectedSort = sortFilter?.value || "name-asc";

  const filteredSpots = exploreSpots.filter((spot) => {
    const matchesCategory =
      selectedCategory === "all" ||
      String(spot.category || "").trim().toLowerCase() ===
        selectedCategory.toLowerCase();

    const spotLocationText = [spot.location, spot.city, spot.province]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    const matchesLocation =
      selectedLocation === "all" ||
      (selectedLocation.toLowerCase() === "manila"
        ? /\bmanila\b/i.test(spotLocationText) &&
          !/quezon city/i.test(spotLocationText)
        : spotLocationText.includes(selectedLocation.toLowerCase()));

    const searchableText = [
      spot.title,
      spot.description,
      spot.location,
      spot.city,
      spot.province,
      spot.category,
      spot.tag,
      spot.badge,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    const matchesSearch = !searchTerm || searchableText.includes(searchTerm);

    return matchesCategory && matchesLocation && matchesSearch;
  });

  filteredSpots.sort((a, b) => {
    if (selectedSort === "newest") {
      const dateA = a.created_at ? new Date(a.created_at).getTime() : 0;
      const dateB = b.created_at ? new Date(b.created_at).getTime() : 0;
      if (dateB !== dateA) return dateB - dateA;
      return String(b.id || "").localeCompare(String(a.id || ""));
    }
    if (selectedSort === "capacity-desc") {
      return parseCapacity(b.capacity_per_slot) - parseCapacity(a.capacity_per_slot);
    }
    return String(a.title || "").localeCompare(String(b.title || ""));
  });

  if (!filteredSpots.length) {
    grid.innerHTML = `
      <div class="explore-message ${exploreLoadError ? "explore-message-error" : ""}">
        <h3>${exploreLoadError ? "Catalog destinations could not be fully loaded" : "No matching tourist attractions"}</h3>
        <p style="margin-top: 6px; color: var(--muted);">${escapeExploreHtml(exploreLoadError || "Try adjusting your search criteria or category filter.")}</p>
      </div>
    `;
    return;
  }

  grid.innerHTML = `
    ${exploreLoadError ? `<div class="explore-message explore-message-error">${escapeExploreHtml(exploreLoadError)}</div>` : ""}
    ${filteredSpots.map((spot) => renderSpotCard(spot)).join("")}
  `;

  attachImageFallbacks();
  if (window.lucide) {
    window.lucide.createIcons();
  }
}

/* =========================================================
   TOURIST SPOT CARD TEMPLATE
========================================================= */

function renderSpotCard(spot) {
  const category =
    exploreCategoryLabels[spot.category] || spot.category || "Attraction";

  const image = safeImageUrl(spot.image);
  const location = spot.location || "Philippines";

  const isFavorite = typeof favoritesStore !== "undefined" && favoritesStore.has(String(spot.id));
  const hotelSearchParams = new URLSearchParams({
    search: location || spot.title || "",
  });

  hotelSearchParams.set("spot_id", String(spot.id));
  const price = spot.price_label || spot.admission || formatExplorePeso(spot.price);
  const rating = Number(spot.rating);
  const ratingText = Number.isFinite(rating)
    ? `${rating.toFixed(1)} ★${spot.reviews ? ` · ${spot.reviews} reviews` : ""}`
    : spot.rating || "Not rated";

  return `
    <article class="explore-record-card">
      <div class="explore-card-image">
        ${
          image
            ? `<img src="${escapeExploreHtml(image)}" alt="${escapeExploreHtml(spot.title)}" loading="lazy">`
            : `<div class="explore-image-fallback">No image available</div>`
        }
        <span class="explore-category">${escapeExploreHtml(category)}</span>
        <button type="button" class="fav-toggle-btn ${isFavorite ? "favorited" : ""}" onclick="toggleFavorite('${escapeExploreHtml(String(spot.id))}', this)" aria-label="Save to favorites">
          <i data-lucide="heart"></i>
        </button>
      </div>

      <div class="explore-card-content">
        <div class="explore-card-heading">
          <h3>${escapeExploreHtml(spot.title)}</h3>
          <p class="explore-location">
            <i data-lucide="map-pin"></i>
            ${escapeExploreHtml(location)}
          </p>
        </div>

        <p class="explore-description">
          ${escapeExploreHtml(spot.description || "No description available.")}
        </p>

        <div class="explore-spot-details">
          <div><span>Admission</span><strong>${escapeExploreHtml(price)}</strong></div>
          <div><span>Rating</span><strong>${escapeExploreHtml(ratingText)}</strong></div>
          <div><span>Operating Hours</span><strong>${escapeExploreHtml(spot.operating_hours || "Not specified")}</strong></div>
          <div><span>Capacity</span><strong>${escapeExploreHtml(spot.capacity_per_slot || "Not specified")}</strong></div>
        </div>

        ${spot.badge ? `<span class="explore-category" style="position:static; align-self:flex-start; margin:0 0 12px;">${escapeExploreHtml(spot.badge)}</span>` : ""}

        <div class="explore-card-actions">
          <a href="hotels.html?${escapeExploreHtml(hotelSearchParams.toString())}" class="btn btn-secondary" style="flex:1; justify-content:center; text-decoration:none;">
            <i data-lucide="hotel"></i>
            Find Stays Nearby
          </a>
          <button
            type="button"
            class="btn btn-primary"
            style="flex:1; justify-content:center;"
            onclick="openSpotReservationModal('${escapeExploreHtml(String(spot.id))}')"
          >
            <i data-lucide="ticket"></i>
            Book Now
          </button>
        </div>
      </div>
    </article>
  `;
}

/* =========================================================
   FILTERS AND CATEGORY COUNTS
========================================================= */

function updateActivePill(category) {
  document.querySelectorAll(".type-pill").forEach((pill) => {
    pill.classList.toggle("active", pill.dataset.filter === category);
  });
}

function updatePillCounts() {
  const allPill = document.querySelector('.type-pill[data-filter="all"]');
  if (allPill) {
    allPill.textContent = `All (${exploreSpots.length})`;
  }

  document.querySelectorAll(".type-pill[data-filter]").forEach((pill) => {
    const category = pill.dataset.filter;
    if (category === "all") return;

    const count = exploreSpots.filter(
      (spot) =>
        String(spot.category || "").toLowerCase() === category.toLowerCase(),
    ).length;

    const originalLabel =
      exploreCategoryLabels[category] || pill.textContent.replace(/\s\(\d+\)$/, "").trim();

    pill.textContent = `${originalLabel} (${count})`;
  });
}

function clearExploreFilters() {
  const searchInput = document.getElementById("exploreSearchInput");
  const categoryFilter = document.getElementById("categoryFilter");
  const locationFilter = document.getElementById("locationFilter");
  const sortFilter = document.getElementById("sortFilter");

  if (searchInput) searchInput.value = "";
  if (categoryFilter) categoryFilter.value = "all";
  if (locationFilter) locationFilter.value = "all";
  if (sortFilter) sortFilter.value = "name-asc";

  updateActivePill("all");
  renderExploreSpots();
}

// Hook called by shell.js topbar search
function onTopbarSearch(value) {
  const searchInput = document.getElementById("exploreSearchInput");
  if (searchInput) {
    searchInput.value = value;
  }
  renderExploreSpots();
}

/* =========================================================
   UI HELPERS
========================================================= */

function showExploreMessage(message, type = "empty") {
  const grid = document.getElementById("exploreCardsGrid");
  if (!grid) return;

  grid.innerHTML = `
    <div class="explore-message explore-message-${type}">
      <p>${escapeExploreHtml(message)}</p>
    </div>
  `;
}

function attachImageFallbacks() {
  document.querySelectorAll("#exploreCardsGrid img").forEach((image) => {
    image.addEventListener(
      "error",
      () => {
        const fallback = document.createElement("div");
        fallback.className = "explore-image-fallback";
        fallback.textContent = "Image unavailable";
        image.replaceWith(fallback);
      },
      { once: true },
    );
  });
}

function safeImageUrl(url) {
  if (typeof url !== "string" || !url.trim()) return "";
  const trimmed = url.trim();
  if (/^data:image\/(png|jpe?g|webp|gif|avif|svg\+xml);base64,/i.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsedUrl = new URL(trimmed);
    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      return "";
    }
    return parsedUrl.href;
  } catch {
    return "";
  }
}

function formatExplorePeso(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return "Not specified";
  return `₱${value.toLocaleString("en-PH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function escapeExploreHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    };
    return entities[character];
  });
}