/**
 * Favorites page — renders saved destinations, catalog tourist spots, and hotels.
 */

let favoriteCatalogSpots = [];
let favoriteHotels = [];
let favoriteTouristSpots = [];
let favoritesLoaded = false;

function escapeFavHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    };
    return entities[ch];
  });
}

function escapeFavJsAttr(value) {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'");
}

function safeFavImageUrl(url) {
  if (typeof url !== "string" || !url.trim()) return "";
  const trimmed = url.trim();
  if (/^data:image\/(png|jpe?g|webp|gif|avif|svg\+xml);base64,/i.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.href : "";
  } catch {
    return "";
  }
}

function formatFavPeso(amount) {
  if (amount === null || amount === undefined || amount === "") {
    return "See details";
  }
  const value = Number(amount);
  if (!Number.isFinite(value)) return String(amount);
  if (value === 0) return "Free";
  return `\u20B1${value.toLocaleString("en-PH", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

function formatFavHotelRate(hotel) {
  const min = Number(hotel.price_min);
  const max = Number(hotel.price_max);
  if (Number.isFinite(min) && min > 0) {
    if (Number.isFinite(max) && max > min) {
      return `\u20B1${min.toLocaleString()} - \u20B1${max.toLocaleString()} / night`;
    }
    return `\u20B1${min.toLocaleString()} / night`;
  }
  return "Rate on request";
}

function hasFavoriteId(id) {
  return favoritesStore.has(String(id)) || favoritesStore.has(id);
}

function renderCatalogFavoriteCard(spot) {
  const spotId = String(spot.id);
  const category = spot.category || "Attraction";
  const image = safeFavImageUrl(spot.image);
  const location =
    spot.location ||
    [spot.city, spot.province].filter(Boolean).join(", ") ||
    "Philippines";
  const priceText =
    spot.price_label || spot.admission || formatFavPeso(spot.price);
  const hoursText = spot.operating_hours || "Open daily";
  const hotelParams = new URLSearchParams({
    search: location || spot.title || "",
    spot_id: spotId,
  });

  return `
    <article class="dest-card">
      <div class="dest-card-media">
        ${
          image
            ? `<img src="${escapeFavHtml(image)}" alt="${escapeFavHtml(spot.title)}" loading="lazy" />`
            : `<div class="fav-image-fallback">No image available</div>`
        }
        <span class="card-tag-badge">${escapeFavHtml(String(category).toUpperCase())}</span>
        <button
          type="button"
          class="fav-toggle-btn favorited"
          onclick="toggleFavorite('${escapeFavHtml(escapeFavJsAttr(spotId))}', this)"
          aria-label="Remove from favorites"
        >
          <i data-lucide="heart"></i>
        </button>
      </div>

      <div class="dest-card-body">
        <div class="dest-location-row">
          <i data-lucide="map-pin"></i>
          <span>${escapeFavHtml(location)}</span>
        </div>

        <h3 class="dest-card-title">${escapeFavHtml(spot.title)}</h3>
        <p class="dest-card-desc">${escapeFavHtml(spot.description || "Explore this tourist attraction.")}</p>

        <div class="paired-hotel-chip">
          <span>Admission: <strong>${escapeFavHtml(priceText)}</strong></span>
          <span style="font-weight: 600; color: var(--teal);">${escapeFavHtml(hoursText)}</span>
        </div>

        <div class="dest-card-actions">
          <a href="hotels.html?${escapeFavHtml(hotelParams.toString())}" class="btn btn-secondary">Find Stays</a>
          <button
            type="button"
            class="btn btn-primary"
            onclick="openSpotReservationModal('${escapeFavHtml(escapeFavJsAttr(spotId))}')"
          >
            Book Now
          </button>
        </div>
      </div>
    </article>`;
}

function renderHotelFavoriteCard(hotel) {
  const hotelId = String(hotel.id);
  const favId = hasFavoriteId(hotelId) ? hotelId : `hotel-${hotelId}`;
  const image = safeFavImageUrl(hotel.image_url);
  const location =
    [hotel.city, hotel.province].filter(Boolean).join(", ") ||
    hotel.location ||
    "Philippines";
  const badge = hotel.star_rating
    ? `${hotel.star_rating}-Star Hotel`
    : "Verified Stay";
  const searchParams = new URLSearchParams({
    search: hotel.name || location,
  });

  return `
    <article class="dest-card">
      <div class="dest-card-media">
        ${
          image
            ? `<img src="${escapeFavHtml(image)}" alt="${escapeFavHtml(hotel.name)}" loading="lazy" />`
            : `<div class="fav-image-fallback">No image available</div>`
        }
        <span class="card-tag-badge">${escapeFavHtml(badge.toUpperCase())}</span>
        <button
          type="button"
          class="fav-toggle-btn favorited"
          onclick="toggleFavorite('${escapeFavHtml(escapeFavJsAttr(favId))}', this)"
          aria-label="Remove from favorites"
        >
          <i data-lucide="heart"></i>
        </button>
      </div>

      <div class="dest-card-body">
        <div class="dest-location-row">
          <i data-lucide="map-pin"></i>
          <span>${escapeFavHtml(location)}</span>
        </div>

        <h3 class="dest-card-title">${escapeFavHtml(hotel.name)}</h3>
        <p class="dest-card-desc">${escapeFavHtml(hotel.description || "Verified accommodation providing comfortable lodging.")}</p>

        <div class="paired-hotel-chip">
          <span>${escapeFavHtml(hotel.nearest_spot ? `Near ${hotel.nearest_spot}` : "Estimated Rate")}</span>
          <span style="font-weight: 700; color: var(--teal);">${escapeFavHtml(formatFavHotelRate(hotel))}</span>
        </div>

        <div class="dest-card-actions">
          <a href="hotels.html?${escapeFavHtml(searchParams.toString())}" class="btn btn-secondary">View Hotels</a>
          <button
            type="button"
            class="btn btn-primary"
            onclick="bookFavoriteHotel('${escapeFavHtml(escapeFavJsAttr(hotelId))}')"
          >
            Book Stay
          </button>
        </div>
      </div>
    </article>`;
}

function renderTouristSpotFavoriteCard(spot) {
  const spotId = String(spot.id);
  const image = safeFavImageUrl(spot.image_url);
  const location =
    [spot.city, spot.province].filter(Boolean).join(", ") ||
    spot.location ||
    "Philippines";
  const category = spot.category || "Tourist Spot";

  return `
    <article class="dest-card">
      <div class="dest-card-media">
        ${
          image
            ? `<img src="${escapeFavHtml(image)}" alt="${escapeFavHtml(spot.name)}" loading="lazy" />`
            : `<div class="fav-image-fallback">No image available</div>`
        }
        <span class="card-tag-badge">${escapeFavHtml(String(category).toUpperCase())}</span>
        <button
          type="button"
          class="fav-toggle-btn favorited"
          onclick="toggleFavorite('${escapeFavHtml(escapeFavJsAttr(spotId))}', this)"
          aria-label="Remove from favorites"
        >
          <i data-lucide="heart"></i>
        </button>
      </div>

      <div class="dest-card-body">
        <div class="dest-location-row">
          <i data-lucide="map-pin"></i>
          <span>${escapeFavHtml(location)}</span>
        </div>

        <h3 class="dest-card-title">${escapeFavHtml(spot.name)}</h3>
        <p class="dest-card-desc">${escapeFavHtml(spot.description || "Explore this Philippine travel destination.")}</p>

        <div class="paired-hotel-chip">
          <span>Entrance: <strong>${escapeFavHtml(formatFavPeso(spot.entrance_fee))}</strong></span>
          <span style="font-weight: 600; color: var(--teal);">${escapeFavHtml(spot.opening_hours || "Open daily")}</span>
        </div>

        <div class="dest-card-actions">
          <a href="explore.html?q=${encodeURIComponent(spot.name || location)}" class="btn btn-secondary">Explore</a>
          <a href="hotels.html?search=${encodeURIComponent(location)}&spot_id=${encodeURIComponent(spotId)}" class="btn btn-primary">Find Stays</a>
        </div>
      </div>
    </article>`;
}

function bookFavoriteHotel(hotelId) {
  const hotel = favoriteHotels.find((h) => String(h.id) === String(hotelId));
  if (!hotel) {
    showToast("Hotel details are unavailable.");
    return;
  }
  if (typeof openBookingModal === "function") {
    openBookingModal(hotel, "hotel_only");
  }
}

async function loadFavoriteRecords() {
  const favIds = [...favoritesStore].map((id) => String(id));
  if (!favIds.length || !window.sb) {
    favoriteCatalogSpots = [];
    favoriteHotels = [];
    favoriteTouristSpots = [];
    favoritesLoaded = true;
    return;
  }

  const [catalogRes, hotelsRes, spotsRes] = await Promise.allSettled([
    window.sb
      .from("catalog")
      .select("*")
      .in("id", favIds)
      .eq("status", "active"),
    window.sb
      .from("hotels")
      .select("*")
      .eq("is_active", true),
    window.sb
      .from("tourist_spots")
      .select("*")
      .eq("is_active", true),
  ]);

  favoriteCatalogSpots =
    catalogRes.status === "fulfilled" && !catalogRes.value.error && Array.isArray(catalogRes.value.data)
      ? catalogRes.value.data
      : [];

  favoriteHotels =
    hotelsRes.status === "fulfilled" && !hotelsRes.value.error && Array.isArray(hotelsRes.value.data)
      ? hotelsRes.value.data
      : [];

  favoriteTouristSpots =
    spotsRes.status === "fulfilled" && !spotsRes.value.error && Array.isArray(spotsRes.value.data)
      ? spotsRes.value.data
      : [];

  favoritesLoaded = true;
}

function attachFavoriteImageFallbacks() {
  document.querySelectorAll("#favoritesContent img").forEach((img) => {
    img.addEventListener(
      "error",
      () => {
        const fallback = document.createElement("div");
        fallback.className = "fav-image-fallback";
        fallback.textContent = "Image unavailable";
        img.replaceWith(fallback);
      },
      { once: true },
    );
  });
}

function renderFavorites() {
  const container = document.getElementById("favoritesContent");
  if (!container) return;

  if (!favoritesLoaded && favoritesStore.size > 0 && window.sb) {
    container.innerHTML = `
      <div class="empty-panel">
        <h3>Loading saved favorites...</h3>
        <p>Fetching your bookmarked destinations and stays.</p>
      </div>`;
    return;
  }

  const cards = [];
  const renderedIds = new Set();

  for (const spot of favoriteCatalogSpots) {
    const id = String(spot.id);
    if (!hasFavoriteId(id) || renderedIds.has(`catalog:${id}`)) continue;
    renderedIds.add(`catalog:${id}`);
    cards.push(renderCatalogFavoriteCard(spot));
  }

  for (const hotel of favoriteHotels) {
    const id = String(hotel.id);
    if (
      (!hasFavoriteId(id) && !hasFavoriteId(`hotel-${id}`)) ||
      renderedIds.has(`hotel:${id}`)
    ) {
      continue;
    }
    renderedIds.add(`hotel:${id}`);
    cards.push(renderHotelFavoriteCard(hotel));
  }

  const staticIds = new Set(
    (typeof destinationsData !== "undefined" ? destinationsData : []).map((d) =>
      String(d.id),
    ),
  );

  for (const spot of favoriteTouristSpots) {
    const id = String(spot.id);
    if (
      !hasFavoriteId(id) ||
      staticIds.has(id) ||
      renderedIds.has(`spot:${id}`)
    ) {
      continue;
    }
    renderedIds.add(`spot:${id}`);
    cards.push(renderTouristSpotFavoriteCard(spot));
  }

  const staticFavItems = (
    typeof destinationsData !== "undefined" ? destinationsData : []
  ).filter((x) => hasFavoriteId(x.id));

  for (const item of staticFavItems) {
    cards.push(renderDestinationCard(item, destinationsData.indexOf(item)));
  }

  container.innerHTML = cards.length
    ? `<div class="cards-grid">${cards.join("")}</div>`
    : `<div class="empty-panel">
         <h3>No saved favorites yet</h3>
         <p>Click the heart icon on any destination card to bookmark it here.</p>
         <a href="explore.html" class="btn btn-primary">Explore Destinations</a>
       </div>`;

  attachFavoriteImageFallbacks();
  refreshIcons();
}

// Called by shell.js after a heart is toggled.
function onFavoritesChanged() {
  renderFavorites();
}

document.addEventListener("DOMContentLoaded", async () => {
  renderFavorites();
  await loadFavoriteRecords();
  renderFavorites();
});
