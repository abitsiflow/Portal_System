const SUPABASE_URL = "https://fgyktjjewtcdeavhksnl.supabase.co";
const SUPABASE_KEY = "sb_publishable_DkyhB8JV0ibdsmayDrCwVw_r-hGSHZG";

window.sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const ATTRACTIONS_SUPABASE_URL = "https://fgyktjjewtcdeavhksnl.supabase.co";
const ATTRACTIONS_SUPABASE_KEY = "sb_publishable_DkyhB8JV0ibdsmayDrCwVw_r-hGSHZG";

const isAttractionsConfigured =
  ATTRACTIONS_SUPABASE_URL.startsWith("https://") &&
  !ATTRACTIONS_SUPABASE_URL.includes("YOUR-ATTRACTIONS-PROJECT") &&
  Boolean(ATTRACTIONS_SUPABASE_KEY) &&
  !ATTRACTIONS_SUPABASE_KEY.includes("YOUR_ATTRACTIONS_SUPABASE");

window.sbAttractions = isAttractionsConfigured
  ? ATTRACTIONS_SUPABASE_URL === SUPABASE_URL
    ? window.sb
    : window.supabase.createClient(
        ATTRACTIONS_SUPABASE_URL,
        ATTRACTIONS_SUPABASE_KEY,
      )
  : null;