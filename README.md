# Skilled Nursing Note API (Vercel)

A tiny serverless backend with one job: take a **de-identified** diagnosis + 12-system
ROS, build the prompt (handling the Medicare payer toggle), call the Claude API, and
return a CHAP-aligned skilled nursing note. Your iOS or web app calls this endpoint;
your API key never leaves the server.

## What's here

```
api/generate-note.ts   The function (system prompt + payer logic + Claude call)
package.json            Dependencies
tsconfig.json           TypeScript config for Vercel
.env.example            Which secrets to set
.gitignore
```

## One-time setup

1. **Install the CLI and dependencies**
   ```bash
   npm install            # installs @anthropic-ai/sdk and dev types
   npm install -g vercel  # the Vercel command-line tool
   ```
   (If the pinned versions ever fail, delete the versions in `package.json` and run
   `npm install` again to fetch the latest.)

2. **Get an Anthropic API key** from console.anthropic.com. If you sign a BAA / use a
   HIPAA-ready API organization as a backstop, use that organization's key.

3. **Deploy**
   ```bash
   vercel        # first run links/creates the project (follow the prompts)
   vercel --prod # deploy to your production URL
   ```

4. **Add the secret** in the Vercel dashboard → your project → Settings →
   Environment Variables:
   - `ANTHROPIC_API_KEY` = your key
   - `ALLOWED_ORIGIN` = your app's origin (e.g. `https://your-app.vercel.app`) once you
     know it. Leave as `*` only while testing.

   Redeploy after adding env vars (`vercel --prod`).

Your endpoint will be: `https://<your-project>.vercel.app/api/generate-note`

## Local development

```bash
cp .env.example .env.local   # then put your real key in .env.local
vercel dev                   # serves http://localhost:3000/api/generate-note
```

## API contract

`POST /api/generate-note` with JSON:

```json
{
  "diagnosis": "CHF exacerbation",
  "payer": "medicare",
  "medicareHomeboundRationale": "requires rolling walker and stand-by assist of one to ambulate; leaving home requires considerable and taxing effort",
  "ros": {
    "Cardiovascular": "BP 148/90, HR 92 irregular, +2 pitting edema bilateral lower extremities",
    "Respiratory": "fine crackles bilateral bases, mild exertional dyspnea",
    "Pain": "denies chest pain"
  }
}
```

- `diagnosis` — **required**, generic, no identifiers.
- `payer` — `"medicare"` or `"other"` (default `"other"`). Only `"medicare"` triggers
  the homebound section.
- `medicareHomeboundRationale` — optional; used only when `payer` is `"medicare"`.
- `ros` — optional object. Keys are the exact system labels **or** `"1"`..`"12"`.
  Omit a system to leave it blank.

Response:

```json
{ "note": "…generated note…", "warnings": ["…optional identifier flags…"] }
```

## Quick test

```bash
curl -X POST https://<your-project>.vercel.app/api/generate-note \
  -H "Content-Type: application/json" \
  -d '{"diagnosis":"COPD exacerbation","payer":"other","ros":{"Respiratory":"diminished breath sounds, productive cough, SpO2 91% on RA","Cardiovascular":"no edema"}}'
```

Run the three test cases we discussed: a clearly skilled visit, a borderline one, and a
deliberately **stable/maintenance** one — confirm the last returns a
"MEDICAL-NECESSITY CONCERN" line rather than an inflated note. Also run a non-Medicare
case and confirm there is **no** Homebound Status section at all.

## Privacy reminders

- The function **does not log the request body.** Don't add logging of the clinical
  input, even though it's meant to be de-identified.
- The API key is a server-side secret only.
- The BAA / HIPAA-ready API is an account-level setting and is independent of this code —
  you can switch the key to a HIPAA-ready org's key with no code changes.
