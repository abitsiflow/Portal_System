/**
 * spot-reservation.js
 * Tourist-attraction reservation modal (Explore / Favorites / Home cards).
 *
 * Steps inside ONE modal:
 *   1) Form    -> visit date, number of visitors, primary guest (logged-in user),
 *                 summary: subtotal, VAT 12%, total, 15% downpayment, remaining balance
 *   2) Payment -> a 15-minute payment simulation modal
 *   3) QR pass -> shown only after the downpayment is paid
 *
 * Needs: window.sb (Supabase client) and the SQL RPCs in supabase/migrations.
 * Load AFTER modals.js:
 *   <script src="../assets/scripts/Shared/spot-reservation.js"></script>
 *
 * Public functions:
 *   openSpotReservationModal(destinationId)   -> start a new reservation
 *   openSpotPaymentByReference(bookingRef)    -> resume a pending reservation (pay now)
 *   closeSpotReservationModal()
 */
(function () {
  const VAT_RATE = 0.12;
  const DOWNPAYMENT_RATE = 0.15;

  const state = {
    spotId: null,
    spotName: "",
    location: "",
    fee: 0,
    guestName: "",
    guestEmail: "",
    reservation: null, // last row returned by the RPCs
    paymentTimer: null,
    paymentProcessing: false,
  };

  /* ---------- tiny helpers ---------- */
  const $ = (id) => document.getElementById(id);
  const toast = (msg) =>
    typeof showToast === "function" ? showToast(msg) : alert(msg);
  const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  const pad = (n) => String(n).padStart(2, "0");
  const ymd = (d) =>
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  function peso(amount) {
    return (
      "\u20B1" +
      Number(amount || 0).toLocaleString("en-PH", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })
    );
  }

  function longDate(value) {
    if (!value) return "Not specified";
    const d = new Date(`${String(value).slice(0, 10)}T00:00:00`);
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleDateString("en-PH", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  }

  function qrUrl(payload) {
    return `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(payload)}`;
  }

  /* ---------- modal markup (same classes as the hotel modal) ---------- */
  const SPOT_MODAL_HTML = `
  <div id="spotReserveModal" class="modal-overlay hidden"
       onclick="if (event.target === this) closeSpotReservationModal();">
    <div class="booking-modal-card" onclick="event.stopPropagation()">

      <div class="modal-header-banner">
        <div>
          <span class="eyebrow" id="spotModalEyebrow" style="color: var(--teal-light); margin: 0">Attraction Reservation</span>
          <h3 id="spotModalTitle">Reserve Visit</h3>
        </div>
        <button type="button" class="modal-close-icon" onclick="closeSpotReservationModal()">&times;</button>
      </div>

      <!-- STEP 1: RESERVATION FORM -->
      <form id="spotStepForm" class="booking-modal-body" onsubmit="submitSpotReservation(event)">
        <div style="background: var(--bg-app); border: 1px solid var(--line); border-radius: var(--radius-md); padding: 14px 18px;">
          <strong id="spotInfoName" style="color: var(--navy); font-size: 16px">Attraction</strong>
          <span id="spotInfoMeta" style="color: var(--muted); font-size: 13px; display: block"></span>
        </div>

        <div>
          <strong style="display: block; margin-bottom: 12px; color: var(--navy)">Primary Guest</strong>
          <div class="booking-form-grid">
            <div class="explore-field">
              <label for="spotGuestName">Full Name</label>
              <input type="text" id="spotGuestName" placeholder="Enter your full name" required />
            </div>
            <div class="explore-field">
              <label for="spotGuestEmail">Email Address</label>
              <input type="email" id="spotGuestEmail" placeholder="example@email.com" required />
            </div>
          </div>
          <small style="color: var(--muted)">This reservation is booked under your logged-in account.</small>
        </div>

        <div>
          <strong style="display: block; margin-bottom: 12px; color: var(--navy)">Visit Details</strong>
          <div class="booking-form-grid">
            <div class="explore-field">
              <label for="spotVisitDate">Visit Date</label>
              <input type="date" id="spotVisitDate" required
                     onchange="updateSpotSummary()" oninput="updateSpotSummary()" />
            </div>
            <div class="explore-field">
              <label for="spotVisitors">Number of Visitors</label>
              <input type="number" id="spotVisitors" min="1" max="50" value="1" required
                     oninput="updateSpotSummary()" onchange="updateSpotSummary()" />
            </div>
          </div>
        </div>

        <div class="booking-summary-box">
          <strong style="color: var(--navy); font-size: 14px; display: block; margin-bottom: 10px">Booking Summary</strong>

          <div class="summary-row">
            <span>Attraction Reservation</span>
            <span id="spotSumVisitors">1 Visitor</span>
          </div>
          <div class="summary-row"><span>Visit Date:</span><span id="spotSumDate">Not specified</span></div>
          <div class="summary-row"><span>Subtotal:</span><span id="spotSumSubtotal">\u20B10.00</span></div>
          <div class="summary-row"><span>VAT (12%):</span><span id="spotSumVat">\u20B10.00</span></div>
          <div class="summary-row total">
            <span>Total Amount:</span>
            <span id="spotSumTotal" style="color: var(--teal)">\u20B10.00</span>
          </div>
          <div class="summary-row"><span>15% Downpayment:</span><span id="spotSumDown">\u20B10.00</span></div>
          <div class="summary-row"><span>Remaining Balance:</span><span id="spotSumRemaining">\u20B10.00</span></div>

          <small id="spotSumNote" style="display: block; margin-top: 12px; color: var(--muted)">
            A 15% downpayment is required. Your QR pass will be issued only after the downpayment is paid.
          </small>
        </div>

        <div style="display: flex; justify-content: flex-end; gap: 12px; margin-top: 8px">
          <button type="button" class="btn btn-secondary" onclick="closeSpotReservationModal()">Cancel</button>
          <button type="submit" class="btn btn-primary" id="spotConfirmBtn">Reserve &amp; Proceed to Payment</button>
        </div>
      </form>

      <!-- STEP 3: QR PASS (only after downpayment is paid) -->
      <div id="spotStepQr" class="booking-modal-body hidden">
        <div class="pass-ticket-card" style="max-width: 420px; margin: 0 auto;">
          <div class="pass-ticket-header attraction-theme">
            <strong>Attraction Entry Pass</strong>
            <span class="pass-status-pill" id="spotQrStatus">DOWNPAYMENT PAID</span>
          </div>
          <div class="pass-qr-area">
            <img id="spotQrImg" class="pass-qr-img" src="" alt="Attraction reservation QR code" width="220" height="220" />
            <span id="spotQrCode" class="pass-code-label">TS-XXXX</span>
          </div>
          <div class="pass-details-list">
            <p><strong>Attraction:</strong> <span id="spotQrName"></span></p>
            <p><strong>Primary Guest:</strong> <span id="spotQrGuest"></span></p>
            <p><strong>Visit Date:</strong> <span id="spotQrDate"></span></p>
            <p><strong>Visitors:</strong> <span id="spotQrVisitors"></span></p>
            <p><strong>Total Amount:</strong> <span id="spotQrTotal"></span></p>
            <p id="spotQrPaymentMethodRow" hidden><strong>Payment Method:</strong> <span id="spotQrPaymentMethod"></span></p>
            <p><strong>Downpayment Paid:</strong> <span id="spotQrDown"></span></p>
            <p><strong>Balance on Visit:</strong> <span id="spotQrRemaining"></span></p>
            <p class="small subtle" style="margin-top: 10px">
              Present this QR code at the attraction entrance and pay the remaining balance there.
            </p>
          </div>
        </div>

        <div style="display: flex; justify-content: flex-end; gap: 10px; margin-top: 12px; padding-top: 16px; border-top: 1px solid var(--line)">
          <button type="button" class="btn btn-primary" onclick="closeSpotReservationModal()">Done</button>
        </div>
      </div>

    </div>
  </div>`;

  function ensureModal() {
    if (!$("spotReserveModal")) {
      document.body.insertAdjacentHTML("beforeend", SPOT_MODAL_HTML);
    }
  }

  function openModal() {
    $("spotReserveModal").classList.remove("hidden");
    document.body.style.overflow = "hidden";
  }

  function showStep(step) {
    ["Form", "Qr"].forEach((s) =>
      $("spotStep" + s).classList.toggle("hidden", s !== step),
    );

    const titles = {
      Form: [
        "Attraction Reservation",
        `Reserve Visit \u00B7 ${state.spotName}`,
      ],
      Qr: ["Reservation Confirmed", "Your Attraction QR Pass"],
    };
    $("spotModalEyebrow").textContent = titles[step][0];
    $("spotModalTitle").textContent = titles[step][1];
  }

  /* ---------- primary guest = logged-in account ---------- */
  async function getPrimaryGuest() {
    let name = "";
    let email = "";

    if (typeof appState !== "undefined" && appState && appState.currentUser) {
      const user = appState.currentUser;
      name =
        (appState.profile && appState.profile.full_name) ||
        (user.user_metadata && user.user_metadata.full_name) ||
        "";
      email = (appState.profile && appState.profile.email) || user.email || "";
    } else if (window.sb) {
      const { data } = await window.sb.auth.getUser();
      const user = data && data.user;
      if (user) {
        email = user.email || "";
        name = (user.user_metadata && user.user_metadata.full_name) || "";
        const { data: profile } = await window.sb
          .from("profiles")
          .select("full_name,email")
          .eq("id", user.id)
          .maybeSingle();
        if (profile) {
          name = profile.full_name || name;
          email = profile.email || email;
        }
      }
    }
    return { name: name || email || "Traveler", email };
  }

  /* ---------- open: new reservation ---------- */
  // spotId = catalog.id (works on any page; the destination is fetched from Supabase)
  async function openSpotReservationModal(spotId) {
    if (!window.sb) {
      toast("Supabase connection is not initialized.");
      return;
    }

    const { data: spot, error } = await window.sb
      .from("catalog")
      .select("id,title,location,price,status")
      .eq("id", spotId)
      .eq("status", "active")
      .maybeSingle();

    if (error || !spot) {
      console.error("Spot lookup failed:", error);
      toast("Attraction not found.");
      return;
    }

    ensureModal();

    state.spotId = spot.id;
    state.spotName = spot.title;
    state.location = spot.location || "";
    state.fee = Number(spot.price);
    state.paymentProcessing = false;
    if (!Number.isFinite(state.fee) || state.fee < 0) {
      toast("This destination does not have a valid booking price.");
      return;
    }
    state.reservation = null;

    $("spotInfoName").textContent = state.spotName;
    $("spotInfoMeta").textContent =
      `${state.location || "Philippines"} \u00B7 Entrance: ${state.fee > 0 ? peso(state.fee) + " / visitor" : "Free"}`;

    const guest = await getPrimaryGuest();
    state.guestName = guest.name;
    state.guestEmail = guest.email;
    $("spotGuestName").value = guest.name;
    $("spotGuestEmail").value = guest.email;

    const today = new Date();
    const defaultDate = new Date();
    defaultDate.setDate(today.getDate() + 7);
    $("spotVisitDate").min = ymd(today);
    $("spotVisitDate").value = ymd(defaultDate);
    $("spotVisitors").value = 1;

    updateSpotSummary();
    showStep("Form");
    openModal();
  }

  /* ---------- computation (same as hotel modal, but 15% downpayment) ---------- */
  function updateSpotSummary() {
    const visitors = Math.max(0, parseInt($("spotVisitors").value, 10) || 0);

    const subtotal = round2(state.fee * visitors);
    const vat = round2(subtotal * VAT_RATE);
    const total = round2(subtotal + vat);
    const down = round2(total * DOWNPAYMENT_RATE);
    const remaining = round2(total * 0.85);

    $("spotSumVisitors").textContent =
      `${visitors} Visitor${visitors === 1 ? "" : "s"} \u00D7 ${peso(state.fee)}`;
    $("spotSumDate").textContent = longDate($("spotVisitDate").value);
    $("spotSumSubtotal").textContent = peso(subtotal);
    $("spotSumVat").textContent = peso(vat);
    $("spotSumTotal").textContent = peso(total);
    $("spotSumDown").textContent = peso(down);
    $("spotSumRemaining").textContent = peso(remaining);

    // Free means the attraction itself has no fee (an empty visitors box is not "free").
    const isFree = state.fee <= 0;
    $("spotConfirmBtn").textContent = isFree
      ? "Confirm Free Reservation"
      : "Confirm Reservation";
    $("spotSumNote").textContent = isFree
      ? "This attraction has free entrance. No downpayment is needed; your QR pass is issued right away."
      : "A 15% downpayment is required. Your QR pass will be issued only after the downpayment is paid.";
  }

  /* ---------- step 1 submit: create the reservation (status = pending_payment) ---------- */
  async function submitSpotReservation(event) {
    event.preventDefault();

    if (!window.sb) {
      toast("Supabase connection is not initialized.");
      return;
    }

    const visitDate = $("spotVisitDate").value;
    const visitors = parseInt($("spotVisitors").value, 10);

    if (!visitDate || visitDate < ymd(new Date())) {
      toast("Please choose a valid visit date.");
      return;
    }
    if (!Number.isInteger(visitors) || visitors < 1 || visitors > 50) {
      toast("Number of visitors must be between 1 and 50.");
      return;
    }

    const button = $("spotConfirmBtn");
    const originalLabel = button.textContent;
    button.disabled = true;
    button.textContent = "Saving Reservation...";

    try {
      const { data, error } = await window.sb.rpc(
        "create_catalog_reservation",
        {
          p_catalog_id: state.spotId,
          p_visit_date: visitDate,
          p_visitors: visitors,
          p_visitor_name: $("spotGuestName").value.trim(),
          p_visitor_email: $("spotGuestEmail").value.trim(),
        },
      );

      if (error) throw error;
      if (!data || !data.success) {
        throw new Error(
          (data && data.message) || "Reservation could not be created.",
        );
      }

      state.guestName = $("spotGuestName").value.trim();
      state.guestEmail = $("spotGuestEmail").value.trim();
      state.reservation = data;
      notifyChanged();

      if (data.reservation_qr_code) {
        showQrStep();
      } else {
        showPaymentStep();
      }
    } catch (error) {
      console.error("Spot reservation error:", error);
      toast(
        error.message || "Something went wrong while saving your reservation.",
      );
    } finally {
      button.disabled = false;
      button.textContent = originalLabel;
    }
  }

  /* ---------- step 2: 15-minute payment simulation ---------- */
  function visitorsOf(row) {
    return Number(row.visitors || 0);
  }

  function showPaymentStep() {
    const r = state.reservation;
    closeSpotReservationModal();
    openCatalogPaymentModal(r);
  }

  function openCatalogPaymentModal(reservation) {
    if (state.paymentTimer) clearInterval(state.paymentTimer);
    document.getElementById("spotPaymentModal")?.remove();
    const overlay = document.createElement("div");
    overlay.id = "spotPaymentModal";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-labelledby", "spotPaymentTitle");
    overlay.style.cssText =
      "position:fixed;inset:0;z-index:2100;background:rgba(13,43,56,.7);display:flex;align-items:center;justify-content:center;padding:16px;";
    overlay.innerHTML = `
      <div style="background:#fff;width:100%;max-width:420px;max-height:calc(100dvh - 32px);overflow:auto;border-radius:20px;padding:28px;text-align:center;color:#0f172a;box-shadow:0 20px 60px rgba(0,0,0,.2);">
        <h3 id="spotPaymentTitle" style="margin:0 0 4px;font-family:Fraunces,serif;color:#0d2b38;">Pay Downpayment</h3>
        <p style="margin:0 0 16px;font-size:13px;color:#64748b;">Choose a payment method to confirm your reservation.</p>
        <img id="spotPaymentQr" alt="Payment QR code" width="180" height="180" style="width:180px;height:180px;object-fit:contain;margin:0 auto 12px;display:block;">
        <div class="explore-field" style="text-align:left;margin-bottom:12px;">
          <label for="spotPaymentMethod">Simulated payment method</label>
          <select id="spotPaymentMethod">
            ${PORTAL_SUPPORTED_PAYMENT_METHODS.map((method) => `<option value="${method}">${method}</option>`).join("")}
          </select>
        </div>
        <div style="font-size:22px;font-weight:700;color:#0f766e;" id="spotPaymentAmount"></div>
        <div style="font-size:12px;color:#64748b;margin:4px 0;">Payment reference: <strong id="spotPaymentReference"></strong></div>
        <div style="font-size:13px;margin:8px 0 16px;">Time left: <strong id="spotPaymentTimer">15:00</strong></div>
        <button type="button" id="spotPaymentConfirm" class="btn btn-primary" style="width:100%;margin-bottom:8px;">Simulate successful payment</button>
        <button type="button" id="spotPaymentCancel" class="btn btn-secondary" style="width:100%;">Cancel reservation</button>
      </div>`;
    document.body.appendChild(overlay);
    document.body.style.overflow = "hidden";

    const paymentAmount = Number(reservation.downpayment_amount);
    $("spotPaymentAmount").textContent = peso(paymentAmount);
    $("spotPaymentReference").textContent = reservation.booking_reference;
    const timerElement = $("spotPaymentTimer");
    const paymentMethodSelect = $("spotPaymentMethod");
    const payButton = $("spotPaymentConfirm");
    const cancelButton = $("spotPaymentCancel");
    const updatePaymentQr = () => {
      $("spotPaymentQr").src = qrUrl(
        `PAYMENT|METHOD:${paymentMethodSelect.value}|REF:${reservation.booking_reference}|AMOUNT:${paymentAmount.toFixed(2)}`,
      );
    };
    paymentMethodSelect.addEventListener("change", updatePaymentQr);
    updatePaymentQr();
    const expiresAt = reservation.expires_at
      ? new Date(reservation.expires_at).getTime()
      : Date.now() + 15 * 60 * 1000;
    let remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    let finished = false;

    const updateTimer = () => {
      const minutes = String(Math.floor(remaining / 60)).padStart(2, "0");
      const seconds = String(remaining % 60).padStart(2, "0");
      timerElement.textContent = `${minutes}:${seconds}`;
    };

    const closePayment = () => {
      if (state.paymentTimer) clearInterval(state.paymentTimer);
      state.paymentTimer = null;
      state.paymentProcessing = false;
      overlay.remove();
      document.body.style.overflow = "";
    };

    const expireReservation = async () => {
      if (finished || state.paymentProcessing) return;
      state.paymentProcessing = true;
      if (state.paymentTimer) clearInterval(state.paymentTimer);
      state.paymentTimer = null;
      payButton.disabled = true;
      cancelButton.disabled = true;
      try {
        const { error } = await window.sb.rpc("expire_catalog_reservation", {
          p_booking_reference: reservation.booking_reference,
        });
        if (error) throw error;
        finished = true;
        closePayment();
        closeSpotReservationModal();
        notifyChanged();
        toast("Payment time expired. Reservation expired.");
      } catch (error) {
        console.error("Catalog reservation expiry error:", error);
        toast(error.message || "Reservation timeout could not be saved.");
        state.paymentProcessing = false;
        cancelButton.disabled = false;
      }
    };

    const tick = () => {
      remaining = Math.max(0, remaining - 1);
      updateTimer();
      if (remaining === 0) {
        void expireReservation();
      }
    };
    updateTimer();
    if (remaining <= 0) {
      void expireReservation();
    } else {
      state.paymentTimer = setInterval(tick, 1000);
    }

    payButton.addEventListener("click", async () => {
      if (finished || state.paymentProcessing) return;
      const paymentMethod = paymentMethodSelect.value;
      if (!PORTAL_SUPPORTED_PAYMENT_METHODS.includes(paymentMethod)) {
        toast("Select a supported payment method.");
        return;
      }

      state.paymentProcessing = true;
      payButton.disabled = true;
      cancelButton.disabled = true;
      payButton.textContent = "Verifying payment...";
      try {
        const paymentReference = `SIM-${crypto.randomUUID()}`;
        const { data, error } = await window.sb.rpc(
          "confirm_catalog_downpayment",
          {
            p_booking_reference: reservation.booking_reference,
            p_payment_method: paymentMethod,
            p_payment_reference: paymentReference,
          },
        );
        if (error) throw error;
        if (!data || !data.success) {
          throw new Error(data?.message || "Payment could not be confirmed.");
        }

        finished = true;
        state.reservation = data;
        closePayment();
        notifyChanged();
        toast("Downpayment received. Your reservation is confirmed!");
        showQrStep();
        openModal();
      } catch (error) {
        console.error("Catalog payment error:", error);
        toast(error.message || "Payment could not be confirmed.");
        state.paymentProcessing = false;
        payButton.disabled = remaining <= 0;
        cancelButton.disabled = false;
        payButton.textContent =
          remaining <= 0
            ? "Payment window expired"
            : "Simulate successful payment";
      }
    });

    cancelButton.addEventListener("click", async () => {
      if (finished || state.paymentProcessing) return;
      state.paymentProcessing = true;
      payButton.disabled = true;
      cancelButton.disabled = true;
      cancelButton.textContent = "Cancelling reservation...";
      try {
        const { error } = await window.sb.rpc("cancel_catalog_reservation", {
          p_booking_reference: reservation.booking_reference,
        });
        if (error) throw error;
        finished = true;
        closePayment();
        closeSpotReservationModal();
        notifyChanged();
        toast("Reservation cancelled.");
      } catch (error) {
        console.error("Catalog reservation cancellation error:", error);
        toast(error.message || "Reservation could not be cancelled.");
        state.paymentProcessing = false;
        payButton.disabled = false;
        cancelButton.disabled = false;
        cancelButton.textContent = "Cancel reservation";
      }
    });
  }

  /* ---------- step 3: QR (only if the downpayment is paid) ---------- */
  function showQrStep() {
    const r = state.reservation;

    if (!r || !r.reservation_qr_code) {
      // Safety net: never show a QR without a paid downpayment
      showPaymentStep();
      return;
    }

    $("spotQrImg").src = qrUrl(r.reservation_qr_code);
    $("spotQrStatus").textContent =
      Number(r.downpayment_amount) === 0
        ? "RESERVATION CONFIRMED"
        : "DOWNPAYMENT PAID";
    $("spotQrCode").textContent = r.booking_reference;
    $("spotQrName").textContent = state.spotName;
    $("spotQrGuest").textContent = r.visitor_name || state.guestName;
    $("spotQrDate").textContent = longDate(r.visit_date);
    const n = visitorsOf(r);
    $("spotQrVisitors").textContent = `${n} Visitor${n === 1 ? "" : "s"}`;
    $("spotQrTotal").textContent = peso(r.total_amount);
    const paymentMethodRow = $("spotQrPaymentMethodRow");
    const paymentMethod = PORTAL_SUPPORTED_PAYMENT_METHODS.includes(r.payment_method)
      ? r.payment_method
      : "";
    $("spotQrPaymentMethod").textContent = paymentMethod;
    paymentMethodRow.hidden = !paymentMethod;
    $("spotQrDown").textContent = peso(r.downpayment_amount);
    $("spotQrRemaining").textContent = peso(r.remaining_balance);

    showStep("Qr");
  }

  /* ---------- resume a pending reservation (e.g. from Trips / QR screens) ---------- */
  async function openSpotPaymentByReference(bookingReference) {
    if (!window.sb) {
      toast("Supabase connection is not initialized.");
      return;
    }

    const { data: row, error } = await window.sb
      .from("catalog_reservations")
      .select("*")
      .eq("booking_reference", bookingReference)
      .maybeSingle();

    if (error || !row) {
      toast("Reservation not found.");
      return;
    }
    if (row.payment_status === "cancelled" || row.payment_status === "expired") {
      toast(`This reservation is ${row.payment_status}.`);
      return;
    }

    const { data: spot } = await window.sb
      .from("catalog")
      .select("title,location")
      .eq("id", row.catalog_id)
      .maybeSingle();

    ensureModal();
    state.spotId = row.catalog_id;
    state.spotName = (spot && spot.title) || row.catalog_title || "Tourist Attraction";
    state.location = (spot && spot.location) || "";
    state.guestName = row.visitor_name;
    state.guestEmail = row.visitor_email || "";
    state.reservation = row;

    if (
      row.reservation_qr_code &&
      !["pending_payment", "pending"].includes(row.payment_status)
    ) {
      showQrStep();
      openModal();
    } else {
      showPaymentStep();
    }
  }

  function closeSpotReservationModal() {
    const modal = $("spotReserveModal");
    if (modal) modal.classList.add("hidden");
    document.body.style.overflow = "";
  }

  function notifyChanged() {
    if (typeof onReservationCreated === "function") onReservationCreated();
  }

  /* ---------- expose for inline onclick/onsubmit handlers ---------- */
  window.openSpotReservationModal = openSpotReservationModal;
  window.openSpotPaymentByReference = openSpotPaymentByReference;
  window.closeSpotReservationModal = closeSpotReservationModal;
  window.updateSpotSummary = updateSpotSummary;
  window.submitSpotReservation = submitSpotReservation;
})(); 