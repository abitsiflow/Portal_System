/* =========================================================
   EXPLORE PAGE SCRIPT (TOURIST SPOTS ONLY)
   Supabase data source:
   - public.tourist_spots
========================================================= */

document.addEventListener("DOMContentLoaded", initializeExplore);

let exploreSpots = [];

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
  if (window.sb) {
    try {
      const data = await fetchAllActiveRows("tourist_spots", "*", "name");

      if (data.length > 0) {
        exploreSpots = data;
        return;
      }
    } catch (err) {
      console.warn(
        "Supabase tourist_spots fetch error, falling back to local dataset:",
        err,
      );
    }
  }

  // Graceful fallback to destinationsData spots if Supabase is offline or empty
  if (typeof destinationsData !== "undefined" && Array.isArray(destinationsData)) {
    exploreSpots = destinationsData.map((d, index) => ({
      id: d.id || `spot-${index}`,
      name: d.spot.name,
      description: d.spot.desc,
      category: d.category,
      location: d.location,
      city: d.location.split(",")[0]?.trim() || d.location,
      province: d.location.split(",")[1]?.trim() || "",
      image_url: d.spot.image,
      entrance_fee: d.spot.fee,
      opening_hours: d.spot.hours,
      tag: d.spot.tag,
      pairIndex: index,
    }));
  }
}

async function fetchAllActiveRows(table, columns, orderColumn) {
  const pageSize = 1000;
  const rows = [];
  let pageStart = 0;

  while (true) {
    let query = window.sb
      .from(table)
      .select(columns)
      .eq("is_active", true)
      .order(orderColumn, { ascending: true });

    if (orderColumn !== "id") {
      query = query.order("id", { ascending: true });
    }

    const { data, error } = await query.range(
      pageStart,
      pageStart + pageSize - 1,
    );

    if (error) throw error;

    const page = Array.isArray(data) ? data : [];
    rows.push(...page);

    if (page.length < pageSize) return rows;
    pageStart += pageSize;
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
      spot.category?.trim().toLowerCase() === selectedCategory.toLowerCase();

    const spotLocationText = [spot.city, spot.location, spot.province]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    const matchesLocation =
      selectedLocation === "all" ||
      (selectedLocation.toLowerCase() === "manila"
        ? /\bmanila\b/i.test(spot.city || "") ||
          (/\bmanila\b/i.test(spotLocationText) && !/quezon city/i.test(spotLocationText))
        : spotLocationText.includes(selectedLocation.toLowerCase()));

    const searchableText = [
      spot.name,
      spot.description,
      spot.location,
      spot.city,
      spot.province,
      spot.category,
      spot.tag,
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
      return Number(b.id || 0) - Number(a.id || 0);
    }
    if (selectedSort === "capacity-desc") {
      return parseCapacity(b.capacity_per_slot) - parseCapacity(a.capacity_per_slot);
    }
    return String(a.name || "").localeCompare(String(b.name || ""));
  });

  if (!filteredSpots.length) {
    grid.innerHTML = `
      <div class="explore-message">
        <h3>No matching tourist attractions</h3>
        <p style="margin-top: 6px; color: var(--muted);">Try adjusting your search criteria or category filter.</p>
      </div>
    `;
    return;
  }

  grid.innerHTML = filteredSpots.map((spot) => renderSpotCard(spot)).join("");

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

  const image = safeImageUrl(spot.image_url);
  const locationParts = [spot.city, spot.province].filter(
    (part) => part && part.trim().toLowerCase() !== "unknown",
  );
  const location = locationParts.join(", ") || spot.location || "Philippines";

  // Fallback (offline) spots have no real Supabase id, so they can't be booked
  const canBook =
    spot.pairIndex === undefined && spot.id !== null && spot.id !== undefined;

  const isFavorite = typeof favoritesStore !== "undefined" && favoritesStore.has(String(spot.id));
  const hotelSearchParams = new URLSearchParams({
    search: spot.city || spot.name || "",
  });

  if (spot.pairIndex === undefined && spot.id !== null && spot.id !== undefined) {
    hotelSearchParams.set("spot_id", String(spot.id));
  }

  return `
    <article class="explore-record-card">
      <div class="explore-card-image">
        ${
          image
            ? `<img src="${escapeExploreHtml(image)}" alt="${escapeExploreHtml(spot.name)}" loading="lazy">`
            : `<div class="explore-image-fallback">No image available</div>`
        }
        <span class="explore-category">${escapeExploreHtml(category)}</span>
        <button type="button" class="fav-toggle-btn ${isFavorite ? "favorited" : ""}" onclick="toggleFavorite('${escapeExploreHtml(String(spot.id))}', this)" aria-label="Save to favorites">
          <i data-lucide="heart"></i>
        </button>
      </div>

      <div class="explore-card-content">
        <div class="explore-card-heading">
          <h3>${escapeExploreHtml(spot.name)}</h3>
          <p class="explore-location">
            <i data-lucide="map-pin"></i>
            ${escapeExploreHtml(location)}
          </p>
        </div>

        <p class="explore-description">
          ${escapeExploreHtml(spot.description || "Explore this iconic Philippine travel destination.")}
        </p>

        <div class="explore-card-actions">
          <button
            type="button"
            class="btn btn-primary"
            style="flex:1; justify-content:center;"
            ${canBook ? `onclick="openSpotReservationModal('${escapeExploreHtml(String(spot.id))}')"` : "disabled title=\"Booking is unavailable while offline\""}
          >
            <i data-lucide="ticket"></i>
            Book Now
          </button>
          <a href="hotels.html?${escapeExploreHtml(hotelSearchParams.toString())}" class="btn btn-secondary" style="flex:1; justify-content:center; text-decoration:none;">
            <i data-lucide="hotel"></i>
            Find Stays Nearby
          </a>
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
      (spot) => spot.category?.toLowerCase() === category.toLowerCase(),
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
  return `₱${Number(amount).toLocaleString("en-PH", {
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
