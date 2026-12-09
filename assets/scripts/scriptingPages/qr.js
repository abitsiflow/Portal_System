/**
 * QR Tourist Pass page — Hotel QR pass + Attraction QR passes (separate Supabase).
 */

async function downloadQrPass(qrUrl, bookingReference, prefix = "Hotel-QR-Pass") {
  try {
    const response = await fetch(qrUrl);

    if (!response.ok) {
      throw new Error("Failed to download QR code.");
    }

    const blob = await response.blob();
    const downloadUrl = URL.createObjectURL(blob);

    const link = document.createElement("a");
    link.href = downloadUrl;
    link.download = `${prefix}-${bookingReference}.png`;

    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    URL.revokeObjectURL(downloadUrl);
  } catch (error) {
    console.error("QR Download Error:", error);
    alert("Unable to download QR Pass. Please try again.");
  }
}

function renderPassRow(label, value) {
  return `<div class="pass-detail-row"><span>${label}</span><strong>${value}</strong></div>`;
}

async function renderQrPass() {
  const container = document.getElementById("qrContent");
  if (!container) return;

  const reservations = await loadMyReservations();

  if (!reservations.length) {
    container.innerHTML = `
      <div class="empty-panel">
        <h3>No Hotel QR Pass Yet</h3>
        <p>Make a hotel reservation to generate your QR pass.</p>
        <a href="explore.html" class="btn btn-primary">Explore Hotels</a>
      </div>`;
    return;
  }

  const latest = reservations[0];
  const qrUrl = qrImageUrl(
    `HOTEL-RESERVATION|REF:${latest.booking_reference}|STATUS:${latest.payment_status}`,
  );
  const roomCount = latest.hotel_records?.length || 0;

  container.innerHTML = `
    <div class="qr-page-grid">
      <div class="pass-ticket-card">
        <div class="pass-ticket-header hotel-theme">
          <div>
            <strong>Hotel Reservation Pass</strong>
            <p style="margin:2px 0 0; font-size:12px;">${latest.hotel_name}</p>
          </div>
          <span class="pass-status-pill">${(latest.payment_status || "pending").toUpperCase()}</span>
        </div>

        <div class="pass-qr-area">
          <img class="pass-qr-img" src="${qrUrl}" alt="Hotel reservation QR code" width="220" height="220" />
          <span class="pass-code-label">${latest.booking_reference}</span>
          <small>Present this QR code to the hotel staff.</small>
        </div>

        <div class="pass-details-list">
          ${renderPassRow("Guest Name", latest.guest_name)}
          ${renderPassRow("Check-in", formatLongDate(latest.check_in))}
          ${renderPassRow("Check-out", formatLongDate(latest.check_out))}
          ${renderPassRow("Number of Rooms", roomCount)}
          ${renderPassRow("Total Amount", formatPeso(latest.total_amount))}
          ${renderPassRow("Downpayment", formatPeso(latest.downpayment_amount))}
        </div>

        <div class="pass-ticket-footer">
          <small>Keep this QR code for hotel reservation verification.</small>
          <button type="button" class="btn btn-primary" onclick="downloadQrPass('${qrUrl}', '${latest.booking_reference}', 'Hotel-QR-Pass')">
            <i data-lucide="download"></i> Download QR Pass
          </button>
        </div>
      </div>
    </div>`;

  if (window.lucide) lucide.createIcons();
}

async function getCurrentUserEmail() {
  if (!window.sb) return null;
  const { data, error } = await window.sb.auth.getUser();
  if (error || !data?.user?.email) return null;
  return data.user.email;
}

function getAttractionVisitorCount(pass) {
  if (pass.party_size != null) return Number(pass.party_size) || 1;
  const total =
    Number(pass.regular_visitors || 0) +
    Number(pass.student_visitors || 0) +
    Number(pass.pwd_visitors || 0);
  return total > 0 ? total : Number(pass.visitors || 1);
}

async function renderAttractionQrPasses() {
  const container = document.getElementById("attractionQrContent");
  if (!container) return;

  if (!window.sbAttractions) {
    container.innerHTML = `
      <div class="empty-panel">
        <h3>Events Supabase Not Configured</h3>
        <p>Update <code>ATTRACTIONS_SUPABASE_URL</code> and <code>ATTRACTIONS_SUPABASE_KEY</code> in <code>Shared/supabase-client.js</code> to load your event passes.</p>
      </div>`;
    return;
  }

  const email = await getCurrentUserEmail();
  if (!email) {
    container.innerHTML = `
      <div class="empty-panel">
        <h3>Sign In Required</h3>
        <p>Please sign in to view your event QR passes.</p>
      </div>`;
    return;
  }

  const { data: passes, error } = await window.sbAttractions
    .from("passes")
    .select("*")
    .eq("visitor_email", email)
    .order("created_at", { ascending: false });

  if (error) {
    console.error("Failed to load event passes:", error);
    container.innerHTML = `
      <div class="empty-panel">
        <h3>Unable to Load Event Passes</h3>
        <p>Please check your Events Supabase connection and try again.</p>
      </div>`;
    return;
  }

  if (!passes || !passes.length) {
    container.innerHTML = `
      <div class="empty-panel">
        <h3>No Event QR Passes Yet</h3>
        <p>Reserve an event to receive your entry QR pass.</p>
        <a href="explore.html" class="btn btn-primary">Explore Events</a>
      </div>`;
    return;
  }

  const cards = passes
    .map((pass) => {
      const status = String(pass.status || pass.payment_status || "pending").toLowerCase();
      const isBlocked = status === "pending" || status === "cancelled";
      const ref = pass.pass_code || pass.booking_reference || "N/A";
      const title =
        pass.attraction_title ||
        pass.attraction_name ||
        pass.spot_name ||
        "Event";
      const visitDate = pass.pass_date || pass.visit_date;
      const amountPaid = pass.amount_paid ?? pass.total_amount ?? 0;
      const visitorCount = getAttractionVisitorCount(pass);
      const qrUrl = qrImageUrl(ref);

      const qrSection = isBlocked
        ? `
          <div class="pass-qr-pending">
            <i data-lucide="clock"></i>
            <strong>QR Pass ${status === "cancelled" ? "Cancelled" : "Pending Payment"}</strong>
            <small>${status === "cancelled" ? "This pass has been cancelled." : "Complete your payment to unlock your entry QR code."}</small>
          </div>`
        : `
          <div class="pass-qr-area">
            <img class="pass-qr-img" src="${qrUrl}" alt="Event QR code for ${ref}" width="220" height="220" />
            <span class="pass-code-label">${ref}</span>
            <small>Present this QR code at the event entrance.</small>
          </div>`;

      const footerAction = isBlocked
        ? `<small>Reference: <strong>${ref}</strong> &middot; Status: ${status.toUpperCase()}</small>`
        : `
          <small>Keep this QR code for event entrance verification.</small>
          <button type="button" class="btn btn-primary" onclick="downloadQrPass('${qrUrl}', '${ref}', 'Event-QR-Pass')">
            <i data-lucide="download"></i> Download QR Pass
          </button>`;

      return `
        <div class="pass-ticket-card">
          <div class="pass-ticket-header attraction-theme">
            <div>
              <strong>Event Entry Pass</strong>
              <p style="margin:2px 0 0; font-size:12px;">${title}</p>
            </div>
            <span class="pass-status-pill ${isBlocked ? "is-pending" : ""}">${status.toUpperCase()}</span>
          </div>

          ${qrSection}

          <div class="pass-details-list">
            ${renderPassRow("Visitor Name", pass.visitor_name || "Traveler")}
            ${renderPassRow("Pass Date", formatLongDate(visitDate))}
            ${renderPassRow("Visitors", `${visitorCount} Visitor${visitorCount === 1 ? "" : "s"}`)}
            ${renderPassRow("Amount Paid", formatPeso(amountPaid))}
            ${pass.downpayment_amount != null ? renderPassRow("Downpayment", formatPeso(pass.downpayment_amount)) : ""}
          </div>

          <div class="pass-ticket-footer">
            ${footerAction}
          </div>
        </div>`;
    })
    .join("");

  container.innerHTML = `<div class="qr-page-grid">${cards}</div>`;
  if (window.lucide) lucide.createIcons();
}

async function renderAllQrPasses() {
  await Promise.all([renderQrPass(), renderAttractionQrPasses()]);
}

// Called by modals.js / spot-reservation.js after a new reservation is saved.
function onReservationCreated() {
  renderAllQrPasses();
}

document.addEventListener("DOMContentLoaded", renderAllQrPasses);
