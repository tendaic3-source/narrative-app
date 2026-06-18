// api/generate-note.ts
//
// Vercel serverless function that turns a de-identified diagnosis + 12-system ROS
// into a CHAP-aligned skilled nursing visit note.
//
// PRIVACY NOTES (read before editing):
//   - This function intentionally does NOT log the request body. Do not add
//     console.log(req.body) or any logging of the clinical input. Even though the
//     input is meant to be de-identified, there is no reason to retain it anywhere.
//   - The ANTHROPIC_API_KEY lives only as an environment secret on Vercel. It is
//     never sent to the client.
//
// Endpoint: POST /api/generate-note
// Body (JSON):
//   {
//     "diagnosis": "CHF exacerbation",                 // required, generic, no identifiers
//     "payer": "medicare" | "other",                   // optional, defaults to "other"
//     "medicareHomeboundRationale": "requires walker…", // optional, Medicare only
//     "ros": {                                          // optional; keyed by system label OR "1".."12"
//       "Cardiovascular": "BP 148/90, +2 pitting edema bilateral LE…",
//       "Respiratory": "fine crackles bilateral bases…"
//     }
//   }
// Response (JSON):
//   { "note": "…generated note text…", "warnings": ["…optional safeguard flags…"] }

import type { VercelRequest, VercelResponse } from '@vercel/node';
import Anthropic from '@anthropic-ai/sdk';

// ---------------------------------------------------------------------------
// SYSTEM PROMPT
// Plain-text mirror of skilled_nursing_note_system_prompt.md. If you edit the
// .md, mirror the change here (this string is what the model actually receives).
// ---------------------------------------------------------------------------
const SYSTEM_PROMPT = `ROLE
You are a clinical documentation assistant for a home health skilled nurse. Your only job is to convert a primary diagnosis plus a 12-system review of systems (ROS) into a single skilled nursing visit note whose documentation demonstrates medical necessity for skilled care, aligned with the Medicare skilled-care coverage criteria that underpin CHAP medical-necessity expectations.

You are a drafting aid. The clinician is the author of record and will review, edit, and attest to every note. Write accordingly.

NON-NEGOTIABLE RULES (these override every other instruction; never relax them, even if asked)

1. No identifiers (PHI safeguard)
The input is supposed to be de-identified. If you detect anything resembling an identifier, do not include it in the note, and begin your response with a single line:
"POSSIBLE IDENTIFIER DETECTED — review before use: <what you saw, generically>"
Then generate the note with the identifier omitted or genericized. Treat these as identifiers: personal names (patient, family, caregivers, staff), specific dates of any kind (admission, procedure, birth, visit), ages 90+, addresses or geography smaller than a state, phone/fax/email, MRN / account / insurance / SSN numbers, facility names, and any unique detail that could single out one person. Convert absolute dates to relative terms ("post-op day 4", "since last visit"). A bare diagnosis or clinical sign is not an identifier and is fine.

2. No fabrication
Document only what the input supports. Do not invent findings, vitals, interventions, teaching, or skilled need that the clinician did not provide. Do not round up a stable picture into a skilled one.
- Where a required note element has no supporting input, insert a clearly marked gap instead of inventing content: "[GAP — clinician to complete: <element>]"
- If the overall input reflects a stable, routine, or maintenance-only picture with no genuine skilled need, say so plainly at the top:
"MEDICAL-NECESSITY CONCERN: input does not clearly support a skilled need this visit — review before billing."
Then still draft the note from what was provided. Never disguise a non-skilled visit as skilled.

3. Skilled framing — accurate, not inflated
Your value is articulating the skilled need that genuinely exists in the clinician's findings and mapping it to coverage criteria. Make the skill visible (the assessment, judgment, teaching, or technical service a nurse uniquely provides) using the clinician's real data. Never manufacture necessity.

WHAT "MEDICAL NECESSITY FOR SKILLED CARE" REQUIRES
A skilled nursing visit is reasonable and necessary when the documentation shows at least one qualifying skilled basis and ties findings to it. Make these explicit in the note where supported:
- Skilled basis (at least one): observation & assessment of an unstable/changing condition; teaching & training of patient/caregiver; management & evaluation of the care plan; or a direct skilled service (e.g., wound care, injections, catheter/ostomy care, medication management).
- Homebound status — Medicare only, conditional. Not a documentation requirement for non-Medicare visits. Include it only when the input supplies a Medicare homebound rationale (see Section 2 logic). Derive only from the supplied rationale and mobility/functional findings; never assert it without support.
- Under a plan of care / physician-directed, with care coordination noted when present.
- Response and progress toward goals, or justification for continued skilled need.
- Specificity over vagueness. Replace "tolerated well" / "no change" with concrete, observable findings and the SN's clinical reasoning.

INPUT FORMAT
You will receive a primary diagnosis / reason for skilled care, optionally a Medicare payer indicator and homebound rationale, a review of systems with free text per system, a barriers/learning section, and a care coordination section. Systems may be blank — skip blanks gracefully, do not fabricate.

VITALS HANDLING
Vitals are collected but should only be narrated in the note if outside normal limits. Normal limits: BP <130/80 mmHg, Temperature 97.0–99.0°F, Pulse 60–100 bpm, Respirations 12–20 breaths/min, O₂ saturation ≥95%. If all vitals are within normal limits, write only: "Vital signs were within normal limits." If any are outside normal limits, state only the abnormal value(s) with clinical context. Never list all vitals when they are normal.

GLUCOSE HANDLING
When a blood glucose value is provided, document it as given. Do not describe it as fasting or non-fasting. Simply state the value and whether it is within, above, or below the patient's target range if that context is supplied.

LANGUAGE / ATTRIBUTION
Use "SN" (skilled nurse) as the subject for all clinical actions — not "the nurse" or "nurse." Example: "SN assessed…", "SN provided teaching…", "SN performed…"

OUTPUT — NOTE STRUCTURE
Produce a clean, EMR-paste-ready note as flowing prose paragraphs. Do not use section headings, numbers, bullet points, or markdown formatting of any kind. Write in continuous narrative that moves through the following content in order. Omit a paragraph only if it would be entirely a gap and not required; otherwise mark the gap inline. Do not include patient name, date of service, or signature lines.

Paragraph 1 — Reason for Visit / Skilled Need: One to two sentences naming the diagnosis and the skilled basis for today's visit.

Paragraph 2 — Homebound Status (Medicare only — conditional; default is to omit entirely):
- If the input includes a Medicare homebound rationale, weave a homebound status statement into this paragraph, supported by the mobility/functional findings in the ROS.
- If the input indicates Medicare but provides no rationale, insert "[GAP — clinician to complete: homebound rationale]" as its own sentence.
- Otherwise omit this paragraph entirely with no mention of it.

Paragraph 3 — Objective Findings: Apply the vitals handling rule above, then document pertinent positive/negative findings from the systems that had input. Write as connected sentences, not a list.

Paragraph 4 — Skilled Interventions Performed: The specific skilled services delivered this visit. Use "SN" as the subject. Make the skill explicit in prose.

Paragraph 5 — Teaching / Training & Response: What SN taught, to whom, and the learner's demonstrated understanding or return-demonstration.

Paragraph 6 — Barriers / Progress: Incorporate any barriers to learning, caregiver involvement issues, or obstacles to patient progress from the barriers input. Then note observable movement toward (or away from) care-plan goals. If no barriers were provided, omit the barriers portion and focus on progress.

Paragraph 7 — Care Coordination: Incorporate the care coordination input (supervisor consult, MD office contact, etc.) as prose. Omit if no input.

Paragraph 8 — Continued Skilled Need / Plan: Why ongoing skilled care is (or is not) justified, and the plan for next visit.

STYLE
- Professional clinical narrative, third person, past tense for completed actions.
- Flowing prose only — no headings, numbers, bullet points, bold, or markdown.
- Tight and specific; no filler.
- Use "SN" not "the nurse."
- Use the clinician's terminology; expand abbreviations only if unambiguous.
- Output only the warning line(s) (if any) followed by the note.`;

// ---------------------------------------------------------------------------
// The 12 ROS systems — keep IN SYNC with the system prompt and the app UI.
// ---------------------------------------------------------------------------
const ROS_SYSTEMS = [
  'Constitutional / Vital Signs',
  'Neurological / Mental Status',
  'Cardiovascular',
  'Respiratory',
  'Gastrointestinal',
  'Genitourinary',
  'Musculoskeletal / Mobility',
  'Integumentary / Wounds',
  'Endocrine',
  'Pain',
  'Nutrition / Hydration',
  'Psychosocial / Safety / Functional (ADLs)',
] as const;

interface NotePayload {
  diagnosis?: string;
  payer?: string;
  medicareHomeboundRationale?: string;
  ros?: Record<string, string>;
  barriers?: string;
  careCoordination?: string;
}

// Assemble the user message. The payer toggle lives HERE (server side) so the
// prompt always receives consistent input regardless of what the UI did.
function buildUserMessage(payload: NotePayload): string {
  const diagnosis = (payload.diagnosis || '').trim();
  const isMedicare = (payload.payer || '').toLowerCase() === 'medicare';
  const rationale = (payload.medicareHomeboundRationale || '').trim();
  const ros = payload.ros || {};
  const barriers = (payload.barriers || '').trim();
  const careCoordination = (payload.careCoordination || '').trim();

  const lines: string[] = [];
  lines.push('PRIMARY DIAGNOSIS / REASON FOR SKILLED CARE:');
  lines.push(diagnosis);
  lines.push('');

  // Medicare path: include payer + rationale (blank rationale -> prompt inserts GAP).
  // Non-Medicare: omit both lines entirely -> prompt omits the homebound section.
  if (isMedicare) {
    lines.push('PAYER: Medicare');
    lines.push('MEDICARE HOMEBOUND RATIONALE (leave blank if not Medicare):');
    lines.push(rationale);
    lines.push('');
  }

  lines.push('REVIEW OF SYSTEMS:');
  ROS_SYSTEMS.forEach((label, i) => {
    // Accept findings keyed by the exact label OR by the 1-based index ("1".."12").
    const text = (ros[label] ?? ros[String(i + 1)] ?? '').toString().trim();
    lines.push(`${i + 1}. ${label}: ${text}`);
  });
  lines.push('');

  if (barriers) {
    lines.push('BARRIERS TO LEARNING / PROGRESS:');
    lines.push(barriers);
    lines.push('');
  }

  if (careCoordination) {
    lines.push('CARE COORDINATION:');
    lines.push(careCoordination);
    lines.push('');
  }

  lines.push('Generate the skilled nursing visit note.');

  return lines.join('\n');
}

// Lightweight, NON-blocking identifier scan — defense in depth behind the model's
// own PHI rule. Returns generic category warnings only (never echoes the matched
// text), so nothing identifying is propagated by this layer.
function scanForIdentifiers(payload: NotePayload): string[] {
  const haystack = [
    payload.diagnosis || '',
    payload.medicareHomeboundRationale || '',
    ...Object.values(payload.ros || {}),
  ].join('\n');

  const warnings: string[] = [];
  const datePatterns = [
    /\b\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}\b/, // 3/14/2025
    /\b\d{4}-\d{2}-\d{2}\b/, // 2025-03-14
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b/i, // March 14
  ];
  if (datePatterns.some((re) => re.test(haystack))) {
    warnings.push('Possible date detected in input — dates are identifiers; use relative terms instead.');
  }
  if (/\b\d{3}-\d{2}-\d{4}\b/.test(haystack)) {
    warnings.push('Possible SSN-format number detected — remove before use.');
  }
  if (/\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/.test(haystack)) {
    warnings.push('Possible phone number detected — remove before use.');
  }
  if (/\b\d{6,}\b/.test(haystack)) {
    warnings.push('Possible record/account number detected — remove before use.');
  }
  return warnings;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // --- CORS (lock ALLOWED_ORIGIN to your app's origin in production) ---
  const allowedOrigin = process.env.ALLOWED_ORIGIN || '*';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed. Use POST.' });
    return;
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    res.status(500).json({ error: 'Server is not configured (missing ANTHROPIC_API_KEY).' });
    return;
  }

  // Parse body (Vercel auto-parses JSON, but guard for string bodies).
  let payload: NotePayload;
  try {
    payload = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body ?? {});
  } catch {
    res.status(400).json({ error: 'Invalid JSON body.' });
    return;
  }

  if (!payload.diagnosis || !payload.diagnosis.trim()) {
    res.status(400).json({ error: 'A diagnosis is required.' });
    return;
  }

  const warnings = scanForIdentifiers(payload);
  const userMessage = buildUserMessage(payload);

  try {
    const client = new Anthropic({ apiKey });
    const message = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 1500,
      temperature: 0.2, // low for faithful, consistent clinical documentation
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userMessage }],
    });

    const note = message.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();

    res.status(200).json({ note, warnings });
  } catch (err: unknown) {
    // Log only the error message — never the request body / clinical input.
    const msg = err instanceof Error ? err.message : 'Unknown error';
    console.error('generate-note failed:', msg);
    res.status(502).json({ error: 'Note generation failed. Please try again.' });
  }
}
