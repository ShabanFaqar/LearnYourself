# LearnYourself — deploy on Vercel

An academic workspace: deadlines, subjects, quizzes, mind maps, a mistake detective and an AI study assistant.

- **Accounts** with Supabase Auth (email + password, password reset by email).
- **Every chat is saved** to the user's account, along with quizzes, deadlines, documents, progress and mind maps. Signing in on another device brings it all back, and open devices update within about a second.
- **Each user brings their own Gemini API key** when they create an account. The server checks it with Google, encrypts it with AES-256-GCM, and never sends it back to any browser. The assistant uses that user's key for that user's chats only.
- **One-click demo** stays in the browser (no account, offline engine) so judges can look around without signing up.

```
index.html              the whole app (React, runs in the browser)
vendor/supabase-js.js   Supabase client, bundled locally (no CDN needed for login)
api/config.js           GET  /api/config   public Supabase URL + anon key
api/key.js              GET/POST/DELETE /api/key   the user's own Gemini key
api/ai/chat.js          POST /api/ai/chat  answers with the user's own key
api/_lib/*              shared helpers (not routes)
supabase/schema.sql     run once in Supabase
vercel.json             function timeout + security headers
```

There is no build step and no npm install. Vercel serves `index.html` and turns each file in `api/` into a serverless function.

---

## 1. Create the database (Supabase, free)

1. Go to <https://supabase.com> → **New project**. Pick a region close to your users, such as Singapore or Mumbai for Pakistan.
2. Open **SQL Editor → New query**, paste all of `supabase/schema.sql`, and press **Run**. It should end with "Success. No rows returned".
3. Open **Project Settings → API Keys** (or **API**) and copy three values:
   - **Project URL**, like `https://abcd1234.supabase.co`
   - **anon / publishable** key (safe for browsers)
   - **service_role / secret** key (**server only**; never put it in `index.html`)
4. Optional, for a smooth hackathon demo: **Authentication → Sign In / Providers → Email** → turn **off** "Confirm email". New users then go straight in. If you leave it on, users get a confirmation email first, and that works too.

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
| `GEMINI_MODEL` | optional, defaults to `gemini-2.5-flash` |

4. Click **Deploy**.

**Option B: from your terminal**
```bash
npm i -g vercel
vercel                 # first deploy, answer the prompts
vercel env add SUPABASE_URL            # repeat for each variable above
vercel --prod
```

## 4. Tell Supabase your site's address

In Supabase → **Authentication → URL Configuration**:
- **Site URL:** `https://YOUR-APP.vercel.app`
- **Redirect URLs:** add `https://YOUR-APP.vercel.app/**`

Without this, confirmation and password-reset emails would link to localhost.

## 5. Check it works

1. Open `https://YOUR-APP.vercel.app/api/config`. You should see JSON with your Supabase URL. If you see `"missing": [...]`, those env vars aren't set; add them and redeploy.
2. Open the site → **Create account**. Fill in the form and paste a Gemini key from <https://aistudio.google.com/apikey>.
3. **AI Study Assistant** → ask "Explain recursion". The answer should be tagged **Gemini**.
4. Open the site in another browser or on your phone and sign in. The chat is there.
5. Create a second account. It sees none of the first account's chats and uses its own key.
6. In Supabase → **Table Editor → user_records**, rows appear per user. Under `user_gemini_keys`, the key column is only ciphertext.

## How users' data is stored

- `user_records`: one row per app record (`tbl` = `chat_messages`, `chat_conversations`, `deadlines` …, `data` = the record as JSON). Row Level Security means each user can only read and write their own rows. A user's data is deleted if their auth user is deleted.
- `chat_history`: a view that shows a user's saved chats as plain rows (role, content, conversation title, time).
- `user_gemini_keys`: RLS on with **no policies**, so browsers can never read it, even with a valid login. Only the Vercel API, using the service role key, reads it, always filtered by the user id from a verified login. Each key is encrypted with AES-256-GCM, with the user id bound as authenticated data so a ciphertext copied to another row won't decrypt.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Sign-up/sign-in buttons say "Accounts are unavailable" | `/api/config` isn't returning config. Check the env vars and redeploy. |
| "Google rejected this API key" | Make a new key at aistudio.google.com/apikey and paste the whole thing (starts with `AIza`). |
| "Gemini free-tier quota is used up" | Wait a minute, or use a key from another Google account. |
| "Model … is not available" | Set `GEMINI_MODEL` to a current model, such as `gemini-2.5-flash` or `gemini-flash-latest`, and redeploy. |
| Confirmation email link goes to localhost | Do step 4. |
| "Your saved Gemini key could not be decrypted" | `KEY_ENCRYPTION_SECRET` changed. The user should save the key again in Settings. |
| Chats don't appear on the second device | Make sure both devices are signed in to the same account (not the demo), then use Settings → Sync → **Sync now**. |

## Run the tests locally

```bash
npm test                  # API tests: auth, key encryption, chat, errors (no network needed)
```
