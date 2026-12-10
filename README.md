Deployed URL for testing purposes.
https://abitsiflow.github.io/Portal_System/public/landing-page.html

## Catalog reservations

Before using attraction bookings, apply
[`supabase/migrations/20261210170000_catalog_reservations.sql`](supabase/migrations/20261210170000_catalog_reservations.sql)
to the connected Supabase project using the SQL Editor. It adds an isolated
catalog reservation table and authenticated booking, payment-simulation,
cancellation, and timeout functions. The payment modal simulates payment; it
does not charge a payment method. The migration verifies that `catalog.id` is
`text` and preflights any existing `catalog_reservations` relation; it aborts
on incompatible columns or custom lifecycle constraints instead of replacing
or deleting existing reservation data.
