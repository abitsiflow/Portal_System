/**
 * Home page — upcoming trip banner + featured destinations synced with Supabase
 * `tourist_spots` (6 attractions) paired with active `hotels`.
 */

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatSpotLocation(spot) {
  const parts = [spot.city, spot.province].filter(
    (p) => p && String(p).trim().toLowerCase() !== "unknown",
  );
  return parts.join(", ") || spot.location || "Philippines";
}

function pickPairedHotel(spot, hotels, usedHotelIds) {
  if (!hotels.length) return null;

  const spotCity = String(spot.city || spot.location || "").trim().toLowerCase();
  const sameCity = hotels.filter((h) => {
    const hCity = String(h.city || h.location || "").trim().toLowerCase();
    return spotCity && hCity && (hCity.includes(spotCity) || spotCity.includes(hCity));
  });

  const pool = sameCity.length ? sameCity : hotels;
  const unused = pool.filter((h) => !usedHotelIds.has(h.id));
  const candidates = unused.length ? unused : pool;

  const sLat = Number(spot.latitude);
  const sLon = Number(spot.longitude);
  const hasSpotCoords = Number.isFinite(sLat) && Number.isFinite(sLon) && sLat !== 0 && sLon !== 0;

  if (hasSpotCoords) {
    const withCoords = candidates
      .map((h) => {
        const hLat = Number(h.latitude);
        const hLon = Number(h.longitude);
        const valid = Number.isFinite(hLat) && Number.isFinite(hLon) && hLat !== 0 && hLon !== 0;
        return { hotel: h, dist: valid ? haversineKm(sLat, sLon, hLat, hLon) : Infinity };
      })
      .sort((a, b) => a.dist - b.dist);

    if (withCoords[0] && withCoords[0].dist < Infinity) {
      return withCoords[0].hotel;
    }
  }

  return candidates[0];
}

function buildFeaturedPair(spot, hotel) {
  const location = formatSpotLocation(spot);
  const rate = Number(hotel?.price_min ?? hotel?.rate ?? 3500) || 3500;

  return {
    id: String(spot.id),
    category: spot.category || "Tourist Spot",
    location,
    spot: {
      id: spot.id,
      name: spot.name || "Tourist Attraction",
      tag: spot.badge || spot.category || "Featured Spot",
      image: spot.image_url || "",
      desc: spot.description || "Explore this iconic Philippine travel destination.",
      fee: Number(spot.entrance_fee) || 0,
      hours: spot.opening_hours || "Open Daily",
    },
    hotel: hotel
      ? {
          id: hotel.id,
          name: hotel.name || "Partner Hotel",
          tag: hotel.star_rating ? `${hotel.star_rating}-Star Hotel` : "Verified Stay",
          image: hotel.image_url || spot.image_url || "",
          desc: hotel.description || `Comfortable stay near ${spot.name}.`,
          rate,
          amenities: Array.isArray(hotel.amenities)
            ? hotel.amenities
            : ["Free Wi-Fi", "Air Conditioning", "24/7 Front Desk"],
          location: [hotel.city, hotel.province].filter(Boolean).join(", ") || location,
        }
      : {
          id: null,
          name: "Nearby Partner Hotel",
          tag: "Verified Stay",
          image: spot.image_url || "",
          desc: `Comfortable stay near ${spot.name}.`,
          rate: 3500,
          amenities: ["Free Wi-Fi", "Air Conditioning", "24/7 Front Desk"],
          location,
        },
  };
}

async function loadFeaturedPairsFromSupabase() {
  if (!window.sb) return false;

  try {
    const [spotsRes, hotelsRes] = await Promise.all([
      window.sb
        .from("tourist_spots")
        .select("*")
        .eq("is_active", true)
        .order("is_featured", { ascending: false })
        .order("created_at", { ascending: false })
        .order("name", { ascending: true })
        .limit(6),
      window.sb
        .from("hotels")
        .select("*")
        .eq("is_active", true)
        .order("name", { ascending: true }),
    ]);

    if (spotsRes.error || !spotsRes.data?.length) return false;

    const spots = spotsRes.data;
    const hotels = Array.isArray(hotelsRes.data) ? hotelsRes.data : [];
    const usedHotelIds = new Set();

    const pairs = spots.map((spot) => {
      const hotel = pickPairedHotel(spot, hotels, usedHotelIds);
      if (hotel?.id != null) usedHotelIds.add(hotel.id);
      return buildFeaturedPair(spot, hotel);
    });

    if (typeof destinationsData !== "undefined" && Array.isArray(destinationsData)) {
      destinationsData.splice(0, destinationsData.length, ...pairs);
    }
    return true;
  } catch (err) {
    console.warn("Failed to sync Featured Destinations with Supabase:", err);
    return false;
  }
}

function renderUpcomingTrip() {
  const panel = document.getElementById("upcomingTrip");
  if (!panel) return;

  const bookings = getBookings();
  const latest = bookings[0];
  const item =
    destinationsData[latest ? latest.pairIndex : 0] || destinationsData[0];
  if (!item) return;

  panel.innerHTML = `
    <div class="active-trip-left">
      <div class="active-trip-icon"><i data-lucide="calendar-check"></i></div>
      <div class="active-trip-info">
        <strong>Upcoming Stay: ${item.hotel.name}</strong>
        <p>${latest ? latest.checkInDate : "14 Nov 2026"} &middot; Near ${item.spot.name} (${item.location}) &middot; Hotel QR Pass Ready</p>
      </div>
    </div>
    <div style="display:flex; gap:10px;">
      <a href="qr.html" class="btn btn-primary" id="viewPassesBtn">View QR Pass</a>
      <a href="trips.html" class="btn btn-secondary">Manage Trip</a>
    </div>`;

  const count = document.getElementById("homeBookingCount");
  if (count) count.textContent = `${bookings.length} confirmed hotel reservations with digital QR passes.`;
}

function renderFeatured() {
  const grid = document.getElementById("featuredGrid");
  if (!grid) return;

  grid.innerHTML = destinationsData
    .slice(0, 6)
    .map((item, idx) => renderDestinationCard(item, idx))
    .join("");
}

document.addEventListener("DOMContentLoaded", async () => {
  await loadFeaturedPairsFromSupabase();
  renderUpcomingTrip();
  renderFeatured();
  refreshIcons();
});
