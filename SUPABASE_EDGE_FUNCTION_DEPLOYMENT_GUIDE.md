# Manual Planner and Edge Function Deployment

This guide covers the planner files and the `generate-itinerary` Supabase Edge Function. You do not need Node.js, npm, or the Supabase CLI for these steps.

## Files prepared in this project

| File | What to do with it |
| --- | --- |
| [pages/planner.html](./pages/planner.html) | Keep/replace this file at `Portal_System/pages/planner.html`, then redeploy the website using its existing hosting method. |
| [assets/scripts/scriptingPages/planner.js](./assets/scripts/scriptingPages/planner.js) | Keep/replace this file at `Portal_System/assets/scripts/scriptingPages/planner.js`, then redeploy the website using its existing hosting method. |
| [supabase/functions/generate-itinerary/index.ts](./supabase/functions/generate-itinerary/index.ts) | Copy the complete file into the existing `generate-itinerary` function in the Supabase Dashboard and deploy the update. |
| [supabase/functions/generate-itinerary/index_test.ts](./supabase/functions/generate-itinerary/index_test.ts) | Keep this test file in the project. **Do not paste or deploy it as the Edge Function.** |

The source files above are complete files, not snippets. Open each link in VS Code and use **Ctrl+A**, **Ctrl+C** to copy the whole file.

## 1. Back up the currently deployed function

The Supabase Dashboard editor can update an existing function, but its editor currently does not provide version history or rollback.

1. Sign in at [Supabase Dashboard](https://supabase.com/dashboard) and open the correct project.
2. Select **Edge Functions** in the project sidebar.
3. Open the existing function named **generate-itinerary**.
4. If available, use **Download** to save a copy of the currently deployed source somewhere safe.
5. Do not delete the function or create a second function with a different name.

If you cannot download it, save a copy of the currently deployed code before replacing anything.

## 2. Update the frontend files in your website project

In the local project, replace only these two files with the prepared files:

1. `Portal_System/pages/planner.html`
2. `Portal_System/assets/scripts/scriptingPages/planner.js`

Save them at those exact paths. Then publish the website with the same hosting workflow you already use. For example, if your host deploys from a connected Git repository, publish these file changes through that repository. Supabase Dashboard deployment does **not** publish these website files.

Do not replace the rest of the website folders.

## 3. Update the existing Edge Function in Supabase

1. In Supabase Dashboard, go to **Edge Functions** and open **generate-itinerary**.
2. Choose the option to edit the existing function (the Dashboard documentation describes selecting the function and editing its code).
3. In the function editor, select the existing `index.ts` contents and remove them.
4. In VS Code, open `Portal_System/supabase/functions/generate-itinerary/index.ts`, press **Ctrl+A**, then **Ctrl+C**.
5. Paste the complete file into the Dashboard editor.
6. Confirm the top of the file has the three direct `jsr:`/`npm:` imports. They are included so the function source does not depend on copying a local import-map file into the Dashboard editor.
7. Click **Deploy updates** (or the Dashboard's equivalent deploy button) and wait for the success message.

Deploy only `index.ts`. Do **not** paste `index_test.ts` into the Dashboard.

## 4. Check function settings and secrets

- Leave the function's existing authentication/JWT settings unchanged. The handler expects a signed-in user from the planner.
- This function reads `GEMINI_API_KEY` from its environment. In Dashboard, open **Edge Function Secrets** and confirm that the secret is already configured. If it is missing, add the key name `GEMINI_API_KEY` and its value there; never paste secret values into the source file or this guide.
- Supabase provides its project environment values to Edge Functions. Do not add a service-role key to frontend code.

Supabase's official guides:

- [Dashboard Edge Function quickstart](https://supabase.com/docs/guides/functions/quickstart-dashboard)
- [Managing Edge Function secrets](https://supabase.com/docs/guides/functions/secrets)

## 5. Verify the deployment

1. Open the deployed website and sign in.
2. Open **Trip Planner** and send a prompt such as: “Suggest historical site attractions in Manila using only active catalog entries.”
3. Send another prompt for Quezon City and check that the recommendations stay within the requested city.
4. Check that the suggestions use current catalog titles and details, and that unavailable details are not guessed.
5. If the function fails, inspect **Edge Functions → generate-itinerary → Logs** in Supabase Dashboard. Confirm `GEMINI_API_KEY` is present and the test request was made while signed in.

The planner frontend fetches active rows from Supabase's `catalog` table for its welcome message and quick prompts. The Edge Function independently fetches active rows from that same table for AI recommendations and validates itinerary attraction details against those rows. This update does not change hotel reservations, catalog reservations, or payment flows.
