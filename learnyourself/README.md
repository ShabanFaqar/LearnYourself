# LearnYourself — deploy on Vercel

An academic workspace: deadlines, subjects, quizzes, mind maps, a mistake detective and an AI study assistant.

- **Device-only accounts** use a name and password. No email or Google login is required; accounts and study data stay in this browser and do not sync across devices.
- **Password recovery** uses a code shown on this device. Keep your password safe: there is no email-based recovery.
- **Offline-first AI** works without a Google account or API key. A device-only account can add a Gemini key in Settings; it is stored unencrypted in this browser and sent directly to Google, not uploaded or synced. Restrict the key to the Gemini API and the app's referrer; Google quotas and billing apply.
- **One-click demo** stays in the browser (no account, offline engine) so judges can look around without signing up.

```
index.html              the whole app (React, runs in the browser)
vendor/supabase-js.js   Supabase client, bundled locally for existing cloud sessions
vendor/gemini-client.js direct Gemini API client for device-only accounts
api/config.js           GET  /api/config   public Supabase URL + anon key
api/key.js              GET/POST/DELETE /api/key   the user's own Gemini key
api/ai/chat.js          POST /api/ai/chat  answers with the user's own key
api/_lib/*              shared helpers (not routes)
supabase/schema.sql     run once in Supabase
vercel.json             function timeout + security headers
```

There is no build step and no npm install. Vercel serves `index.html` and turns each file in `api/` into a serverless function. The Supabase-backed APIs are retained for existing hosted accounts; new accounts are device-only.

---

## Optional: hosted services for existing accounts

New accounts do not use Supabase, email confirmation, or Google sign-in. The following hosted setup is only needed to keep supporting existing cloud accounts and their Gemini keys.

## 1. Create the database (Supabase, free)

1. Go to <https://supabase.com> → **New project**. Pick a region close to your users, such as Singapore or Mumbai for Pakistan.
2. Open **SQL Editor → New query**, paste all of `supabase/schema.sql`, and press **Run**. It should end with "Success. No rows returned".
3. Open **Project Settings → API Keys** (or **API**) and copy three values:
   - **Project URL**, like `https://abcd1234.supabase.co`
   - **anon / publishable** key (safe for browsers)
   - **service_role / secret** key (**server only**; never put it in `index.html`)
4. For existing hosted accounts, **Authentication → Sign In / Providers → Email** controls whether Supabase requires email confirmation.

## 2. Make an encryption secret

Run this anywhere Node is installed, and keep the output for step 3:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Don't change it after users have saved keys. If you do, they will have to enter their keys again.

## 3. Deploy to Vercel

**Option A: from GitHub (easiest)**
1. Push this folder to a GitHub repo.
2. Go to <https://vercel.com/new> → import the repo. Use framework preset **Other**, and leave the build command and output directory empty.
3. Under **Environment Variables**, add:

| Name | Value |
|---|---|
| `SUPABASE_URL` | Project URL from step 1 |
| `SUPABASE_ANON_KEY` | anon / publishable key |
| `SUPABASE_SERVICE_ROLE_KEY` | service_role / secret key |
| `KEY_ENCRYPTION_SECRET` | the string from step 2 |
| `GEMINI_MODEL` | optional, defaults to `gemini-flash-latest` |

4. Click **Deploy**.

**Option B: from your terminal**
```bash
npm i -g vercel
vercel                 # first deploy, answer the prompts
vercel env add SUPABASE_URL            # repeat for each variable above
vercel --prod
```

## 4. Set redirect URLs for existing hosted accounts

In Supabase → **Authentication → URL Configuration**:
- **Site URL:** `https://YOUR-APP.vercel.app`
- **Redirect URLs:** add `https://YOUR-APP.vercel.app/**`

This only affects confirmation and password-reset links for existing hosted accounts.

## 5. Check it works

1. Open `https://YOUR-APP.vercel.app/api/config`. You should see JSON with your Supabase URL. If you see `"missing": [...]`, those env vars aren't set; add them and redeploy.
2. Open the site → **Create account**. Enter a name and password; the account is saved only in that browser.
3. Open **Profile → Gemini AI** (also available in Settings), paste a key from <https://aistudio.google.com/apikey>, and verify it. The key stays in this browser and is sent directly to Google.
4. **AI Study Assistant** uses Gemini when a key is saved, or the offline engine when no key is set.
5. To use the same workspace elsewhere, export your data and import it on that device; accounts and Gemini keys do not sync.

## How existing hosted accounts' data is stored

- `user_records`: one row per app record (`tbl` = `chat_messages`, `chat_conversations`, `deadlines` …, `data` = the record as JSON). Row Level Security means each user can only read and write their own rows. A user's data is deleted if their auth user is deleted.
- `chat_history`: a view that shows a user's saved chats as plain rows (role, content, conversation title, time).
- `user_gemini_keys`: RLS on with **no policies**, so browsers can never read it, even with a valid login. Only the Vercel API, using the service role key, reads it, always filtered by the user id from a verified login. Each key is encrypted with AES-256-GCM, with the user id bound as authenticated data so a ciphertext copied to another row won't decrypt.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Account created on one device is missing elsewhere | Device-only accounts do not sync. Use the app's export/import options to move data. |
| Gemini key cannot be saved from Settings | Check that the key at aistudio.google.com/apikey is active and enabled for the Gemini API. For device-only accounts, make sure the browser can reach Google. |
| "Google rejected this API key" | Make sure the key is active and restricted to the Gemini API. For cloud accounts, do not use website-referrer-only restrictions because Gemini requests come from the server. |
| "Gemini free-tier quota is used up" | Wait a minute, or use a key from another Google account. |
| "Model … is not available" | Set `GEMINI_MODEL` to a current model, such as `gemini-flash-latest`, and redeploy. |
| Existing hosted account: "Your saved Gemini key could not be decrypted" | `KEY_ENCRYPTION_SECRET` changed. The user should save the key again in Settings. |

## Run the tests locally

```bash
npm test                  # API tests: auth, key encryption, chat, errors (no network needed)
```
